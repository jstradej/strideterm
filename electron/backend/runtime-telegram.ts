import { storedSecretOfSavedConnection, connectionSecretRef, findOwnedConnection } from "./shared/connection-secret.js";
import { type ReviewProviderId, REVIEW_PROVIDERS, REVIEW_PROVIDER_IDS } from "../shared/review-providers.js";
import {
  findReviewNotificationWorkspace,
  buildExternalNotificationEvent,
} from "./notifications/external-notification-event.js";
import type { WorkspaceState, AppState } from "../shared/types/state.js";
import { APP_CONFIG } from "../../config/app-config.js";
import { canReconnectTunnel } from "./tunnel-manager.js";
import { randomUUID } from "node:crypto";
import { ClientRequestError } from "./shared/client-request-error.js";
import type { TelegramPreferences } from "./ipc-schemas.js";
import type { TelegramManager } from "./telegram-manager.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeTelegramLate {
  readonly mobileManager: Untyped;
  readonly pipelineCheckStartedAt: number;
  readonly remoteBrowserTicketStore: Untyped;
  readonly dispatchTelegramCommand: (cmd: Untyped) => Promise<void>;
}

export interface RuntimeTelegramCtx {
  late: RuntimeTelegramLate;
  getState: () => AppState;
  credentialStore: Untyped;
  getWindowProfileId: (windowId: string | undefined) => string | null;
  telegramManager: TelegramManager;
  resolveProfileDisplayName: (profileId: string | undefined) => string;
  shared: RuntimeSharedState;
  managerForProvider: (provider: unknown) => Untyped;
  tunnel: Untyped;
  store: Untyped;
  broadcastState: () => void;
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
}

export function createRuntimeTelegram(ctx: RuntimeTelegramCtx) {
  const {
    late,
    getState,
    credentialStore,
    getWindowProfileId,
    telegramManager,
    resolveProfileDisplayName,
    shared,
    managerForProvider,
    tunnel,
    store,
    broadcastState,
    getPayload,
  } = ctx;
  function getTelegramSettings(state = getState()) {
    return (
      state.settings?.integrations?.telegram || {
        enabled: true,
        defaultPollSeconds: 5,
        connections: [],
      }
    );
  }
  function getTelegramConnections(state = getState()) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (getTelegramSettings(state).connections || []) as any[];
  }
  function storedTelegramBotToken(connection: { id?: string }, windowId?: string): string {
    return storedSecretOfSavedConnection(
      getTelegramConnections(),
      connection.id,
      credentialStore,
      getWindowProfileId(windowId) || "",
      true,
    );
  }
  function reconfigureTelegram(state = getState()) {
    const settings = getTelegramSettings(state);
    telegramManager.stop();
    if (!settings.enabled) {
      telegramManager.configure([]);
      return;
    }
    telegramManager.configure(getTelegramConnections(state));
    telegramManager.start();
  }
  // Review activity is already baselined/deduped by provider managers. Keep a
  // runtime delivery cursor so events produced before a mobile adapter starts
  // are replayed once from the rolling snapshot rather than blanket-dropped.
  const forwardedReviewActivityEventIds = new Map<string, number>();
  function markReviewActivityForwarded(eventId: string): void {
    forwardedReviewActivityEventIds.set(eventId, Date.now());
    if (forwardedReviewActivityEventIds.size > 1000) {
      const first = forwardedReviewActivityEventIds.keys().next().value;
      if (first !== undefined) forwardedReviewActivityEventIds.delete(first);
    }
  }
  function checkAndForwardPrNotificationsToTelegram(): void {
    // Telegram is never a precondition for Mobile (plan §1/§10.1): only skip
    // this scan when NEITHER adapter has anyone to forward to.
    if (telegramManager.getSnapshot().connections.length === 0 && !late.mobileManager.isRunning()) return;
    const state = getState();

    function forwardReviewActivity(provider: ReviewProviderId, events: unknown[]): void {
      if (!Array.isArray(events) || events.length === 0) return;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const ev of events as any[]) {
        const eventId = String(ev?.id || "");
        if (!eventId) continue;
        if (ev?.kind === "connection-error") continue;
        if (!ev?.prKey) continue;

        if (forwardedReviewActivityEventIds.has(eventId)) continue;
        markReviewActivityForwarded(eventId);

        const profileId = String(ev.profileId || "");
        if (!profileId) continue;
        const providerKind = REVIEW_PROVIDERS[provider].workspaceKind;
        const providerLabel = REVIEW_PROVIDERS[provider].label;
        const workspaceId = String(ev.reviewWorkspaceId || ev.existingWorkspaceId || "");
        const commentWorkspace = findReviewNotificationWorkspace(state.workspaces, {
          profileId,
          provider,
          connectionId: String(ev.connectionId || ""),
          prKey: String(ev.prKey || ""),
          preferredId: workspaceId,
        });
        const commentTarget = ev.kind === "pr-new-comment" ? ev.commentTarget : undefined;
        const workspace =
          (workspaceId ? state.workspaces.find((w) => w.id === workspaceId) : undefined) ||
          state.workspaces.find(
            (w: WorkspaceState) => w.kind === providerKind && (w.profileId || "default") === profileId,
          );
        const targetWorkspaceId = workspaceId || workspace?.id || providerKind;

        log.info("telegram: forwarding review activity notification", {
          eventId,
          prKey: ev.prKey,
          provider,
          connectionId: ev.connectionId,
        });
        telegramManager
          .forwardAlert({
            alertId: eventId,
            workspaceId: targetWorkspaceId,
            panelId: "inbox",
            workspaceName: workspace?.name || providerLabel,
            panelTitle: "Inbox",
            kind: "review",
            urgency: ev.urgency === "urgent" ? "urgent" : "normal",
            title: String(ev.title || "Pull request update"),
            detail: String(ev.body || ev.pullRequestTitle || ""),
            prKey: String(ev.prKey || ""),
            provider,
            connectionId: String(ev.connectionId || ""),
            workspaceProfileId: profileId,
            workspaceProfileName: resolveProfileDisplayName(profileId),
          })
          .catch((err) => {
            log.warn("telegram: review activity forward failed", {
              eventId,
              prKey: ev.prKey,
              err: (err as Error).message,
            });
          });
        shared.externalNotificationEvents.emit(
          "event",
          buildExternalNotificationEvent({
            eventId,
            profileId,
            workspaceId: targetWorkspaceId,
            kind: "review",
            urgency: ev.urgency === "urgent" ? "urgent" : "normal",
            title: String(ev.title || "Pull request update"),
            detail: String(ev.body || ev.pullRequestTitle || ""),
            provider,
            prKey: String(ev.prKey || ""),
            ...(commentWorkspace
              ? {
                  connectionId: String(ev.connectionId || ""),
                  reviewWorkspaceId: commentWorkspace.id,
                  ...(commentTarget ? { commentTarget } : {}),
                }
              : {}),
            draftState: ev.draftState === "draft" ? "draft" : "ready",
            pullRequestTitle: String(ev.pullRequestTitle || ""),
            pullRequestNumber:
              Number.isInteger(ev.pullRequestNumber) && ev.pullRequestNumber > 0 ? ev.pullRequestNumber : undefined,
            repositoryName: String(ev.repositoryName || ""),
          }),
        );
      }
    }

    for (const provider of REVIEW_PROVIDER_IDS) {
      forwardReviewActivity(provider, managerForProvider(provider).getSnapshot()?.reviewActivity || []);
    }
  }
  // Track check states per PR for pipeline completion forwarding to Telegram
  const forwardedPipelineChecks = new Map<string, string>(); // prKey:checkId → last forwarded state
  const PIPELINE_CHECK_SEED_MS = 10_000; // don't forward checks that complete in the first 10s (startup)
  function checkAndForwardPipelineNotificationsToTelegram(): void {
    // Telegram is never a precondition for Mobile (plan §1/§10.1): only skip
    // this scan when NEITHER adapter has anyone to forward to.
    if (telegramManager.getSnapshot().connections.length === 0 && !late.mobileManager.isRunning()) return;
    const inStartupGrace = Date.now() - late.pipelineCheckStartedAt < PIPELINE_CHECK_SEED_MS;

    function processPrChecks(
      prs: Record<string, unknown>,
      provider: ReviewProviderId,
      workspaceFinder: () => WorkspaceState | undefined,
    ) {
      const state = getState();
      const inboxKind = REVIEW_PROVIDERS[provider].workspaceKind;
      for (const [prKey, summary] of Object.entries(prs)) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const pr = summary as any;
        const checks: Array<{ id?: string; state?: string; name?: string }> = pr?.checks?.items || [];
        const prTitle: string = pr?.pullRequest?.title || prKey;
        // Mirror the PR-attention dispatch: prefer the connection's profile
        // (now carried on the summary as pr.profileId) over the first-match
        // inbox lookup. When the PR has no review/existing workspace yet,
        // the old fallback to workspaceFinder() returned whichever inbox
        // sorted first in state.workspaces — silently routing pipeline
        // alerts under the wrong profile.
        const prProfileIdHint = (pr?.profileId as string | undefined) || "";
        const inboxForProfile = prProfileIdHint
          ? state.workspaces.find(
              (w: WorkspaceState) => w.kind === inboxKind && (w.profileId || "default") === prProfileIdHint,
            )
          : undefined;
        const fallbackInbox = workspaceFinder();
        const prWorkspaceId: string =
          pr?.reviewWorkspaceId || pr?.existingWorkspaceId || inboxForProfile?.id || fallbackInbox?.id || provider;
        const prWs = state.workspaces.find((w) => w.id === prWorkspaceId);
        const prProfileId =
          prProfileIdHint ||
          (prWs as { profileId?: string } | undefined)?.profileId ||
          (inboxForProfile as { profileId?: string } | undefined)?.profileId ||
          (fallbackInbox as { profileId?: string } | undefined)?.profileId ||
          "default";

        for (const check of checks) {
          if (!check?.id) continue;
          const key = `${provider}:${prKey}:${check.id}`;
          const prevState = forwardedPipelineChecks.get(key);
          // GitLab check items carry `success` / `failure`; Azure DevOps and GitHub `succeeded` / `failed`.
          const rawCheckState = check.state || "";
          const curState =
            rawCheckState === "success" ? "succeeded" : rawCheckState === "failure" ? "failed" : rawCheckState;
          forwardedPipelineChecks.set(key, curState);

          if (inStartupGrace) continue;
          if (prevState === undefined) continue; // first time seeing this check
          const wasRunning = prevState === "pending" || prevState === "";
          const isTerminal = curState === "succeeded" || curState === "failed";
          if (!wasRunning || !isTerminal) continue;

          const checkName = (check as { name?: string; displayName?: string }).name || "Check";
          const icon = curState === "succeeded" ? "✅" : "❌";
          const detail = curState === "succeeded" ? "Passed" : "Failed";
          log.info("telegram: forwarding pipeline check completion", {
            prKey,
            checkName,
            state: curState,
            provider,
          });
          telegramManager
            .forwardAlert({
              alertId: `pipeline:${prKey}:${check.id}`,
              workspaceId: prWorkspaceId,
              panelId: "pipelines",
              workspaceName: prTitle,
              panelTitle: "Pipelines",
              kind: "pipeline",
              urgency: curState === "failed" ? "urgent" : "normal",
              title: `${icon} ${checkName} — ${prTitle}`,
              detail,
              workspaceProfileName: resolveProfileDisplayName(prProfileId),
              prKey,
              provider,
              connectionId: pr?.connectionId || "",
              workspaceProfileId: prProfileId,
            })
            .catch((err) => {
              log.warn("telegram: pipeline check forward failed", { prKey, err: (err as Error).message });
            });
          shared.externalNotificationEvents.emit(
            "event",
            buildExternalNotificationEvent({
              eventId: key,
              profileId: prProfileId,
              workspaceId: prWorkspaceId,
              kind: "pipeline",
              urgency: curState === "failed" ? "urgent" : "normal",
              title: `${icon} ${checkName} — ${prTitle}`,
              detail,
            }),
          );
        }
      }
    }

    for (const provider of REVIEW_PROVIDER_IDS) {
      processPrChecks(managerForProvider(provider).getSnapshot()?.pullRequests || {}, provider, () =>
        getState().workspaces.find((w: WorkspaceState) => w.kind === REVIEW_PROVIDERS[provider].workspaceKind),
      );
    }
  }

  function start(): void {
    telegramManager.setWorkspacesGetter(() =>
      getState().workspaces.map((ws: WorkspaceState) => {
        // Worktree children (created via "Open as worktree") look top-level in
        // the state model — they have no parentWorkspaceId and a kind that's
        // not "task"/"review" — but they are semantically children of their
        // base workspace and live inside its `.strideterm/tree/<branch>` dir.
        // For Telegram /task purposes we treat them like other children so
        // they don't show up as task parent candidates (worktree-of-worktree
        // nesting is confusing and almost never desired).
        const isWorktreeChild = (ws.notes || "").startsWith("Worktree of ");
        return {
          id: ws.id,
          name: ws.name,
          cwd: ws.cwd || "",
          kind: ws.kind || "workspace",
          profileId: ws.profileId || "default",
          notes: ws.notes || "",
          parentWorkspaceId:
            ws.task?.parentWorkspaceId ||
            ws.review?.parentWorkspaceId ||
            ws.quickfix?.parentWorkspaceId ||
            (isWorktreeChild ? "__worktree__" : ""),
          panels: (ws.panels || []).map((p) => ({ id: p.id, title: p.title || p.id })),
          task: ws.task ? { state: ws.task.state || "unknown", description: ws.task.description || "" } : null,
          starred: !!ws.starred,
        };
      }),
    );
    // Last-resort default profile for unbound chats: the most recently focused
    // window's profile (NOT blindly windowSlots[0] — slot order is creation
    // order, while the user's "current" profile is the focused window's),
    // falling back to the first existing profile.
    telegramManager.setActiveProfileGetter(() => {
      const slots = getState().windowSlots || [];
      const lastFocused = [...slots].sort((a, b) => (b.lastFocusedAt || 0) - (a.lastFocusedAt || 0))[0];
      return lastFocused?.profileId || (getState().profiles || [])[0]?.id || "default";
    });
    telegramManager.setProfilesGetter(() =>
      (getState().profiles || []).map((p) => ({ id: p.id, name: p.name, color: p.color })),
    );
    telegramManager.setWindowSlotsGetter(() =>
      (getState().windowSlots || []).map((s) => ({
        id: s.id,
        profileId: s.profileId,
        activeWorkspaceId: s.activeWorkspaceId,
        lastFocusedAt: s.lastFocusedAt,
      })),
    );
    telegramManager.setPrInfosGetter(() => {
      const state = getState();
      const resolveProviderPrWorkspace = (
        workspaceKind: string,
        pr: { profileId?: string; reviewWorkspaceId?: string; existingWorkspaceId?: string },
      ) => {
        const explicitWorkspaceId = pr.reviewWorkspaceId || pr.existingWorkspaceId || "";
        const explicitWorkspace = explicitWorkspaceId
          ? state.workspaces.find((w: WorkspaceState) => w.id === explicitWorkspaceId)
          : undefined;
        const profileId = pr.profileId || explicitWorkspace?.profileId || "";
        const providerWorkspace = profileId
          ? state.workspaces.find(
              (w: WorkspaceState) => w.kind === workspaceKind && (w.profileId || "default") === profileId,
            )
          : undefined;
        return {
          profileId,
          workspaceId: explicitWorkspaceId || providerWorkspace?.id || "",
        };
      };
      return REVIEW_PROVIDER_IDS.flatMap((provider) =>
        Object.entries(managerForProvider(provider).getSnapshot()?.pullRequests || {}).map(
          ([prKey, summary]: [string, unknown]) => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const pr = summary as any;
            const target = resolveProviderPrWorkspace(REVIEW_PROVIDERS[provider].workspaceKind, pr || {});
            return {
              prKey,
              provider,
              connectionId: pr?.connectionId || "",
              profileId: target.profileId,
              workspaceId: target.workspaceId,
              title: pr?.pullRequest?.title || prKey,
              hasAttention: !!pr?.hasAttention,
              attentionReason: pr?.attentionReason || "",
              checksFailedCount: pr?.checks?.failedCount || 0,
              checksPendingCount: pr?.checks?.pendingCount || 0,
              // Which field holds the browser URL is a registry fact (Azure DevOps: `url`; GitHub and GitLab: `webUrl`).
              webUrl: pr?.pullRequest?.[REVIEW_PROVIDERS[provider].prWebUrlField] || "",
            };
          },
        ),
      );
    });
    // Expose the live LAN/Cloudflare URLs to the Telegram /tunnel command. The
    // remote server pushes URL snapshots via setRemoteInfo as it (re)binds, and
    // tunnel.getSnapshot() carries the current Cloudflare quick-tunnel state.
    // Both are read on demand so /tunnel always reports the latest state.
    telegramManager.setTunnelInfoGetter(() => {
      const state = getState();
      const remote = state.settings?.remoteAccess || {};
      const tunnelSnap = tunnel.getSnapshot();
      const remoteUrls: string[] = Array.isArray(shared.remoteInfo?.urls) ? (shared.remoteInfo!.urls as string[]) : [];
      return {
        remoteEnabled: !!remote.enabled,
        lanUrls: remoteUrls.filter((u) => typeof u === "string" && u.length > 0),
        cloudflareUrl: tunnelSnap?.publicUrl || "",
        createBrowserTicket: (profileId: string, origin: string, chatId?: string) => {
          void chatId;
          return late.remoteBrowserTicketStore.issue(profileId, origin);
        },
        cloudflareStatus: tunnelSnap?.status || "idle",
        tunnelMode: APP_CONFIG.tunnel?.mode || "off",
        // Telegram may only re-establish a tunnel the user already configured
        // (remote access on + autoTunnel persisted) — never create new exposure.
        // Same gate MobileCommandDispatcher reuses for remote.endpoint.request /
        // remote.tunnel.reconnect — see tunnel-manager.ts's canReconnectTunnel().
        canReconnect: canReconnectTunnel(remote),
      };
    });
  }

  return {
    checkAndForwardPrNotificationsToTelegram,
    checkAndForwardPipelineNotificationsToTelegram,
    reconfigureTelegram,
    start,
    api: {
      /** Test hook: dispatch a Telegram command and await its full handling. */
      _dispatchTelegramCommandForTest(cmd: unknown): Promise<void> {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return late.dispatchTelegramCommand(cmd as any);
      },
      /** Test hook: the internal Telegram manager (for spying on prompts). */
      _telegramManagerForTest() {
        return telegramManager;
      },
      // --- Telegram integration handlers ---

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async verifyTelegramConnection(connection: any, windowId?: string) {
        const chatId = String(connection.chatId || "").trim();
        if (!chatId) {
          throw new Error("Chat ID is required.");
        }
        // Edit mode: an empty botToken means "keep the existing one" — the stored
        // credential of a connection that already exists, under the reference
        // derived from its id. A reference named by the request is never read.
        const botToken = String(connection.botToken || "").trim() || storedTelegramBotToken(connection, windowId);
        if (!botToken) {
          throw new Error("Bot token is required.");
        }
        return telegramManager.verifyConnection({ botToken, chatId });
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async detectTelegramChats(connection: any, windowId?: string) {
        // Same edit-mode token fallback as verify.
        const botToken = String(connection.botToken || "").trim() || storedTelegramBotToken(connection, windowId);
        if (!botToken) {
          throw new Error("Bot token is required.");
        }
        return telegramManager.detectChats({ botToken });
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async saveTelegramConnection(connection: any, windowId?: string) {
        log.info("telegram saveTelegramConnection called", {
          id: connection?.id,
          chatId: connection?.chatId,
          hasBotToken: Boolean(connection?.botToken),
          forwardKindsType: Object.prototype.toString.call(connection?.forwardKinds),
        });
        const connectionId = connection.id || `tg-${randomUUID()}`;
        const botTokenRef = connectionSecretRef(connectionId);
        // Refuses (400) a saved connection of another profile, with or without a token.
        const callerProfileId = getWindowProfileId(windowId) || "";
        const existingConnections = getTelegramConnections();
        const existingConnection = existingConnections.find((saved) => saved.id === connectionId);
        findOwnedConnection(existingConnections, connectionId, callerProfileId, true);
        const botToken = connection.botToken || storedTelegramBotToken({ ...connection, id: connectionId }, windowId);
        const chatId = String(connection.chatId || "").trim();

        if (!chatId) throw new Error("Chat ID is required.");
        if (!botToken) {
          throw new ClientRequestError("Bot token is required.");
        }

        // Verify the connection works
        const verification = await telegramManager.verifyConnection({ botToken, chatId });

        if (botToken) {
          await credentialStore.setSecret(botTokenRef, botToken);
        }

        const normalizedConnection = {
          id: connectionId,
          label: String(connection.label || `Telegram ${connectionId}`).trim(),
          botTokenRef,
          chatId,
          enabled: connection.enabled !== false,
          notificationsEnabled:
            typeof connection.notificationsEnabled === "boolean"
              ? connection.notificationsEnabled
              : existingConnection?.notificationsEnabled !== false,
          pollSeconds: Number(connection.pollSeconds) || getTelegramSettings().defaultPollSeconds || 5,
          profileId: typeof connection.profileId === "string" ? connection.profileId.trim() : "",
          forwardKinds: Array.isArray(connection.forwardKinds)
            ? [...connection.forwardKinds]
            : existingConnection
              ? Array.isArray(existingConnection.forwardKinds)
                ? [...existingConnection.forwardKinds]
                : []
              : ["*", "automation"],
        };

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await store.mutate((draft: any) => {
          if (!draft.settings.integrations.telegram) {
            draft.settings.integrations.telegram = { enabled: true, defaultPollSeconds: 5, connections: [] };
          }
          const connections = draft.settings.integrations.telegram.connections;
          const index = connections.findIndex((c: any) => c.id === connectionId); // eslint-disable-line @typescript-eslint/no-explicit-any
          if (index >= 0) {
            connections[index] = normalizedConnection;
          } else {
            connections.push(normalizedConnection);
          }
        });

        reconfigureTelegram(getState());
        broadcastState();

        // Preflight: structured-clone the response we hand back to IPC. If
        // something is non-cloneable (Vue Proxy, Map, function, etc.), this
        // throws here with a stack we can log instead of the renderer's
        // opaque "An object could not be cloned." error.
        const response = { payload: getPayload(), verification };
        try {
          structuredClone(response);
        } catch (err) {
          log.warn("telegram saveTelegramConnection: response not cloneable", {
            err: (err as Error).message,
            verificationKeys: Object.keys(verification ?? {}),
          });
          // Fall through with a defensively-cloned response (drops anything
          // structuredClone can't handle by serialising via JSON).
          return JSON.parse(JSON.stringify(response));
        }
        return response;
      },
      async updateTelegramPreferences({ id, ...preferences }: TelegramPreferences, windowId?: string) {
        const mutablePreferences = new Set([
          "label",
          "enabled",
          "notificationsEnabled",
          "pollSeconds",
          "profileId",
          "forwardKinds",
        ]);
        if (Object.keys(preferences).some((key) => !mutablePreferences.has(key))) {
          throw new ClientRequestError("Telegram connection identity and credentials cannot be changed here.", 400);
        }
        await store.mutate((draft: AppState) => {
          const connections = draft.settings.integrations?.telegram?.connections || [];
          const connection = findOwnedConnection(connections, id, getWindowProfileId(windowId) || "", true);
          if (!connection) throw new ClientRequestError("This Telegram connection no longer exists.");
          Object.assign(connection, preferences);
        });
        reconfigureTelegram(getState());
        broadcastState();
        return { payload: getPayload() };
      },
      async deleteTelegramConnection(connectionId: string) {
        const conn = getTelegramConnections().find((c: any) => c.id === connectionId); // eslint-disable-line @typescript-eslint/no-explicit-any
        if (conn?.botTokenRef) {
          await credentialStore.deleteSecret(conn.botTokenRef).catch(() => {});
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await store.mutate((draft: any) => {
          if (!draft.settings.integrations.telegram) return;
          draft.settings.integrations.telegram.connections =
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            draft.settings.integrations.telegram.connections.filter((c: any) => c.id !== connectionId);
        });
        reconfigureTelegram(getState());
        broadcastState();
        return getPayload();
      },
      async refreshTelegramState() {
        reconfigureTelegram(getState());
        broadcastState();
        return getPayload();
      },
    },
  };
}
