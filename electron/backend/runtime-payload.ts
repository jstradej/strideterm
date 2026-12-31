import { packageVersion } from "./runtime-context.js";
import { APP_CONFIG, resolveRemoteAccessPort } from "../../config/app-config.js";
import { clone, findWorkspace } from "./runtime-utils.js";
import { filterConnectionsByOpenProfiles } from "./shared/runtime-provider-guards.js";
import { stripJiraPrivatePayload } from "./jira/jira-payload.js";
import { getLogger } from "./logger.js";
import type { AppDistribution } from "../shared/app-distribution.js";
import type {
  AppState,
  AzureConnection,
  GitHubConnection,
  GitLabConnection,
  GiteaConnection,
} from "../shared/types/state.js";
import type { UsageLimitWarning } from "../shared/usage-limit-warning.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { AzureClosedPrCleanupFinished } from "../shared/azure-closed-pr-cleanup-events.js";
import type { ClosedPrCleanupFinished } from "../shared/closed-pr-cleanup-events.js";
import type { GiteaManager } from "./gitea-manager.js";
import type { TelegramManager } from "./telegram-manager.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";
import type { ReviewTrustWatcher } from "./review-folder-trust.js";
import type { createRuntimeAttentionManager } from "./runtime-attention.js";
import type { createUpdateCheckerForDistribution } from "./version-checker.js";
import type { createOperationRegistry } from "./operation-registry.js";
import type { createReviewGitService } from "./review-git/service.js";
import type { createSshFileHandlers } from "./ssh/runtime-ssh-file-handlers.js";
import type { createRuntimePeers } from "./runtime-peers.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimePayloadLate {
  readonly versionChecker: ReturnType<typeof createUpdateCheckerForDistribution>;
  readonly sessionSignals: ReturnType<typeof createRuntimeAttentionManager>["sessionSignals"];
  readonly getAttentionSnapshot: ReturnType<typeof createRuntimeAttentionManager>["getAttentionSnapshot"];
  readonly ensureVisibleSession: ReturnType<typeof createRuntimeAttentionManager>["ensureVisibleSession"];
  readonly sessions: Untyped;
  readonly docker: Untyped;
  readonly git: Untyped;
  readonly tunnel: Untyped;
  readonly azure: Untyped;
  readonly github: Untyped;
  readonly gitlab: Untyped;
  readonly gitea: GiteaManager;
  readonly telegramManager: TelegramManager;
  readonly terminalEnvironment: Untyped;
  readonly mobileManager: Untyped;
  readonly taskRunner: AgentTaskRunner;
  readonly operations: ReturnType<typeof createOperationRegistry>;
  readonly reviewGitService: ReturnType<typeof createReviewGitService>;
  readonly sshFileService: ReturnType<typeof createSshFileHandlers>["service"];
  readonly runtimePeers: ReturnType<typeof createRuntimePeers>;
  readonly reviewTrust: ReviewTrustWatcher;
  readonly azureClosedPrCleanupInFlight: Set<string>;
  readonly azureClosedPrCleanupLastRuns: Map<string, AzureClosedPrCleanupFinished | ClosedPrCleanupFinished>;
  readonly AZURE_CLOSED_PR_CLEANUP_LAST_RUN_TTL_MS: number;
}

export interface RuntimePayloadCtx {
  late: RuntimePayloadLate;
  shared: RuntimeSharedState;
  store: Untyped;
  credentialStore: Untyped;
  distribution: AppDistribution;
  getState: () => AppState;
  getAzureConnections: (state?: AppState) => AzureConnection[];
  getGitHubConnections: (state?: AppState) => GitHubConnection[];
  getGitLabConnections: (state?: AppState) => GitLabConnection[];
  getGiteaSettings: (state?: AppState) => AppState["settings"]["integrations"]["gitea"];
  getAllProviderConnections: (
    state?: AppState,
  ) => Array<
    | (AzureConnection & { provider: "azure-devops" })
    | (GitHubConnection & { provider: "github" })
    | (GitLabConnection & { provider: "gitlab" })
    | (GiteaConnection & { provider: "gitea" })
  >;
  getReviewBridgeSnapshot: (state?: AppState) => {
    rootPath: Untyped;
    databasePath: Untyped;
    pullRequests: Record<string, unknown>;
    agentPrompts: Untyped;
  };
  usageLimitWarnings: (state: AppState) => UsageLimitWarning[];
  checkAndForwardPrNotificationsToTelegram: () => void;
  checkAndForwardPipelineNotificationsToTelegram: () => void;
  refreshDocker: () => Promise<Untyped>;
  refreshGit: (projectId?: string | null) => Promise<Untyped>;
  syncWorktrees: () => Promise<boolean>;
}
export function createRuntimePayload(ctx: RuntimePayloadCtx) {
  const {
    late,
    shared,
    store,
    credentialStore,
    distribution,
    getState,
    getAzureConnections,
    getGitHubConnections,
    getGitLabConnections,
    getGiteaSettings,
    getAllProviderConnections,
    getReviewBridgeSnapshot,
    usageLimitWarnings,
    checkAndForwardPrNotificationsToTelegram,
    checkAndForwardPipelineNotificationsToTelegram,
    refreshDocker,
    refreshGit,
    syncWorktrees,
  } = ctx;
  // --- Broadcast coalescing ---
  let broadcastScheduled = false;

  function getPayload() {
    const state = getState();
    return {
      meta: {
        appVersion: packageVersion,
        capabilities: {
          telegramPreferencesAutosave: true,
          mobileGitLabProjectJobLogs: true,
          mobileGitLabIssueNotes: true,
          mobileGitLabIssueCreate: true,
          mobileGitHubIssueCreate: true,
          mobileRepositoryActions: true,
          mobileCiDispatch: true,
          mobileTaskSettings: true,
          issueDevelopment: true,
          worktreeAgent: true,
          mobileGitHubIssueComments: true,
          mobileJiraInboxCreation: true,
        },
        repositoryUrl: APP_CONFIG.app.repositoryUrl,
        distribution,
        microsoftStoreUrl: APP_CONFIG.app.microsoftStoreUrl,
        versionCheck: late.versionChecker.getCachedResult(),
        platform: process.platform,
        recoveryCandidates: shared._recoveryCandidates,
      },
      appState: (() => {
        const publicState = { ...state };
        delete publicState.sidebarNotes;
        const cloned = clone(publicState);
        // Filter connections to active profile only
        if (cloned.settings?.integrations?.azureDevops) {
          cloned.settings.integrations.azureDevops.connections = getAzureConnections(state);
        }
        if (cloned.settings?.integrations?.github) {
          cloned.settings.integrations.github.connections = getGitHubConnections(state);
        }
        if (cloned.settings?.integrations?.gitea) {
          cloned.settings.integrations.gitea.connections = getGiteaSettings(state).connections;
        }
        if (cloned.settings?.integrations?.gitlab) {
          cloned.settings.integrations.gitlab.connections = getGitLabConnections(state);
        }
        if (cloned.settings?.integrations?.jira) {
          cloned.settings.integrations.jira.connections = filterConnectionsByOpenProfiles(
            cloned.settings.integrations.jira.connections || [],
            state.windowSlots,
          ).map((connection) => ({ ...connection, auth: { kind: connection.auth.kind } }));
        }
        stripJiraPrivatePayload(cloned);
        // Drop the legacy `projects` alias — it duplicates the entire
        // `workspaces` array in every broadcast (≈131 KB in a 59-workspace
        // install) and no renderer reads it. `workspaces` is the single source
        // of truth; the persisted-state alias (default-state) stays for
        // downgrade compatibility, this only strips it from the payload.
        delete cloned.projects;
        return cloned;
      })(),
      workspace: (() => {
        const ws = late.sessions.getWorkspace(state);
        if (ws?.sessions) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ws.sessions = ws.sessions.map((s: any) => {
            const signal = late.sessionSignals.get(s.sessionId);
            if (!signal) return s;
            return {
              ...s,
              ...(signal.programStatus && { programStatus: signal.programStatus }),
              activity: signal.activity || "idle",
              lastExitCode: signal.lastExitCode,
              lastCommandFinishedAt: signal.lastCommandFinishedAt || 0,
            };
          });
        }
        return ws;
      })(),
      // A session manager test double may not know about isolation; the real one always does.
      attention: {
        ...late.getAttentionSnapshot(),
        processStatus: late.sessions.getProcessStatusMap?.(),
        isolation: typeof late.sessions.getIsolationMap === "function" ? late.sessions.getIsolationMap() : {},
      },
      jiraWorkspaceViews: shared.jiraWorkspaceViewsSnapshot(),
      docker: late.docker.getSnapshot(),
      git: {
        // `projects` (alias of `workspaces`, ≈2.2 MB in a 59-workspace install)
        // and `activeProject` (alias of `activeWorkspace`) were byte-identical
        // duplicates that no renderer reads — renderer fallbacks like
        // `git?.projects?.[id]` simply fall through to `workspaces`. Dropped to
        // shrink every broadcast; the desktop UI is unchanged.
        workspaces: late.git.getProjectMap(),
        activeWorkspace: late.git.getSnapshot(state.activeWorkspaceId),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        connections: getAllProviderConnections(state).map((c: any) => ({
          id: c.id,
          label: c.label || c.id,
          provider: c.provider,
          enabled: c.enabled !== false,
          // profileId is required so the renderer can scope the connection
          // picker to the window's own profile — without it, every window
          // sees the same flat list and a user in profile B could pick a
          // profile-A connection that then fails to resolve at op time.
          profileId: String(c.profileId || "default"),
        })),
      },
      azureDevops: late.azure.getSnapshot(),
      github: {
        ...late.github.getSnapshot(),
      },
      gitlab: late.gitlab.getSnapshot(),
      gitea: late.gitea.getSnapshot(),
      telegram: late.telegramManager.getSnapshot(),
      reviewBridge: getReviewBridgeSnapshot(state),
      plugins: shared.pluginManager ? shared.pluginManager.getPlugins() : [],
      environment: { ...late.terminalEnvironment, claudeAvailable: shared.claudeAvailableCache },
      remoteAccess: {
        ...(shared.remoteInfo || {
          enabled: false,
          host: state.settings.remoteAccess.host,
          port: resolveRemoteAccessPort(state.settings.remoteAccess.port),
          urls: [],
        }),
        tunnel: late.tunnel.getSnapshot(),
      },
      taskRunner: late.taskRunner.getTaskSnapshot(),
      automations: shared.automationsSnapshot(),
      operations: (() => {
        const snapshot = late.operations.snapshot();
        const privatePrOperation = (kind: string) =>
          kind === "review-pr-inspect" || kind === "review-pr-action-proposal";
        return {
          running: snapshot.running.filter((operation) => !privatePrOperation(operation.kind)),
          lastResults: snapshot.lastResults.filter((operation) => !privatePrOperation(operation.kind)),
        };
      })(),
      reviewGit: late.reviewGitService.stateFor(),
      sidebarNotesRevisions: Object.fromEntries(shared.sidebarNotesRevisions),
      installationNoteRevision: shared.installationNoteRevision,
      sshFileTransfers: late.sshFileService.transfers.getPayload(),
      peerAttachmentCopies: late.runtimePeers.getAttachmentCopiesPayload(),
      reviewTrust: { waiting: late.reviewTrust.waiting() },
      usageWarnings: { active: usageLimitWarnings(state) },
      reviewPrActions: shared.reviewPrActionService?.stateFor() || { pending: [] },
      azureClosedPrCleanup: {
        parentWorkspaceIds: [...late.azureClosedPrCleanupInFlight],
        lastRuns: [...late.azureClosedPrCleanupLastRuns.values()].filter(
          (run) => Date.now() - Date.parse(run.finishedAt) < late.AZURE_CLOSED_PR_CLEANUP_LAST_RUN_TTL_MS,
        ),
      },
      // Surface OS-keychain availability so Settings can show a banner when
      // we're falling back to base64-on-disk for credentials. The user
      // needs to *see* the downgrade — a one-shot log warning isn't enough,
      // because most users never tail strideterm.log.
      secureStorage: {
        available:
          typeof credentialStore.isEncryptionAvailable === "function" ? credentialStore.isEncryptionAvailable() : true,
      },
    };
  }

  function broadcastState() {
    if (broadcastScheduled) return;
    broadcastScheduled = true;
    queueMicrotask(() => {
      broadcastScheduled = false;
      // A throw here (e.g. from getPayload()) has no promise/caller to reject
      // into — it becomes an uncaughtException (worse than an unhandled
      // rejection) and silently drops this broadcast tick. Catch and log.
      try {
        shared.reportAutomationDisableTransitions();
        const payload = getPayload();
        shared.events.emit("state:updated", payload);
        void late.mobileManager.syncProfileAccess().catch((err: unknown) => {
          log.warn("profile access sync failed", { code: (err as Error)?.name });
        });
        checkAndForwardPrNotificationsToTelegram();
        checkAndForwardPipelineNotificationsToTelegram();
      } catch (err) {
        log.error("broadcastState tick failed", { err: (err as Error)?.message || String(err) });
      }
    });
  }

  // Debounced persistence — coalesces a burst of in-memory mutations (mostly
  // from agent-task-runner.setTaskState) into a single store.save() so the
  // disk file isn't rewritten dozens of times per second. Used to make task
  // lifecycle transitions durable without paying for atomic writes on every
  // hook event.
  let persistTimer: ReturnType<typeof setTimeout> | null = null;

  function schedulePersist(): void {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      store.save().catch((err: unknown) => {
        log.warn("schedulePersist: save failed", { err: (err as Error)?.message });
      });
    }, 250);
  }

  return {
    getPayload,
    broadcastState,
    schedulePersist,
    api: {
      getWorkspaceProfileId(workspaceId: string): string | null {
        const workspace = findWorkspace(getState(), workspaceId);
        return workspace ? String(workspace.profileId || "default") : null;
      },
      getRemoteInfo() {
        return shared.remoteInfo;
      },
      async getInitialState() {
        try {
          // Spawn PTYs first so the renderer can paint live terminals while the
          // heavier refreshes (docker, git, worktrees) run. Without this, the
          // panes sit empty for the seconds it takes those refreshes to finish
          // — or forever if one of them hangs (network, broken git repo).
          late.ensureVisibleSession();
          // Return the current core IMMEDIATELY (plan §11 / Phase 4): a bootstrap
          // or reconnect must not block on git/docker/worktree refreshes. Fire
          // them in the background — git and docker emit "updated" → broadcastState
          // on their own, and we broadcast once more after worktrees settle — so
          // the client receives the fresher revisions as WS deltas / resource
          // invalidations rather than waiting for them here.
          const activeWorkspaceId = getState().activeWorkspaceId;
          void (async () => {
            try {
              if (findWorkspace(getState(), activeWorkspaceId)?.kind === "docker") {
                await refreshDocker();
              }
              await refreshGit(activeWorkspaceId);
              await syncWorktrees();
              broadcastState();
            } catch (err) {
              log.warn("getInitialState: background refresh failed", { err: (err as Error)?.message });
            }
          })();
          const payload = getPayload();
          log.info("initial state ready (core immediate, refreshes async)", {
            workspaceCount: payload.appState?.workspaces?.length ?? 0,
          });
          return payload;
        } catch (error) {
          log.error("getInitialState failed", { err: (error as Error).message });
          throw error;
        }
      },
    },
  };
}
