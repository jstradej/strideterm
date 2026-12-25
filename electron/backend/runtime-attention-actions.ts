import {
  recentTerminalExcerpt,
  buildMobileNotificationContent,
  mobileNotificationTitle,
} from "./notifications/notification-context.js";
import { formatWorkspaceDisplayName } from "../shared/workspace-display.js";
import { buildExternalNotificationEvent } from "./notifications/external-notification-event.js";
import { randomUUID } from "node:crypto";
import { isPassiveTerminalWait } from "../shared/attention-kinds.js";
import { parseSessionId } from "./default-state.js";
import {
  recordDismissed as adaptiveRecordDismissed,
  recordInteraction as adaptiveRecordInteraction,
} from "./notifications/adaptive.js";
import { recordDismissedWithoutInteraction as metricsRecordDismissed } from "./notifications/metrics.js";
import { ATTENTION_MIN_DISPLAY_MS, type createSessionSignal } from "./runtime-utils.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { TerminalReplayStore } from "./terminal-replay-buffer.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import type { TelegramManager } from "./telegram-manager.js";
import type { createRuntimeAttentionManager } from "./runtime-attention.js";
import type { AppState } from "../shared/types/state.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeAttentionActionsLate {
  readonly raiseAlertBase: ReturnType<typeof createRuntimeAttentionManager>["raiseAlert"];
  readonly sessionSignals: Map<string, ReturnType<typeof createSessionSignal>>;
  readonly displayTabTitle: (sessionId: string | null | undefined, title: string) => string;
  readonly projectAlerts: ReturnType<typeof createRuntimeAttentionManager>["projectAlerts"];
  readonly clearProjectAlerts: (projectId: string, panelId?: string | null) => void;
  readonly resetSessionSignal: (sessionId: string) => void;
  readonly cancelPromptTimer: (signal: ReturnType<typeof createSessionSignal>) => void;
  readonly dropViewerVisibility: (viewerKey: string) => void;
  readonly updateVisibleSessions: (nextIds: string[], viewerKey?: string, viewerFocused?: boolean) => void;
}

export interface RuntimeAttentionActionsCtx {
  late: RuntimeAttentionActionsLate;
  getState: () => AppState;
  terminalReplay: TerminalReplayStore;
  telegramManager: TelegramManager;
  shared: RuntimeSharedState;
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
  getWindowProfileId: (windowId: string | undefined) => string | null;
  broadcastState: () => void;
  dropViewerFocus: (viewerKey: string) => void;
  attentionContext: {
    visibleSessionIds: Set<string>;
    recentlyVisibleUntil: Map<string, number>;
    visibleByViewer: Map<string, Set<string>>;
    focusedByViewer: Map<string, Set<string>>;
  };
}

export function createRuntimeAttentionActions(ctx: RuntimeAttentionActionsCtx) {
  const {
    late,
    getState,
    terminalReplay,
    telegramManager,
    shared,
    getPayload,
    getWindowProfileId,
    broadcastState,
    dropViewerFocus,
    attentionContext,
  } = ctx;
  /**
   * Resolve a profile's display name from its id. Returns the id as fallback
   * so the Telegram alert text always shows *something* — even for profile
   * records that have lost their `name` (e.g. stale state from a renamed
   * profile). The "default" profile gets a capitalised label so the alert
   * doesn't display the raw string "default".
   */
  function resolveProfileDisplayName(profileId: string | undefined): string {
    const id = profileId || "default";
    const state = getState();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const profile = (state.profiles || []).find((p: any) => p.id === id);
    if (profile?.name) return profile.name;
    if (id === "default") return "Default";
    return id;
  }
  // Wrap raiseAlert to forward to Telegram and route §4.2 alert navigation.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function raiseAlert(opts: any): boolean {
    const acceptedAlertId = late.raiseAlertBase(opts);
    if (acceptedAlertId) {
      const state = getState();
      const workspace = state.workspaces.find((w) => w.id === opts.projectId);
      const panel = workspace?.panels.find((p) => p.id === opts.panelId);
      const profileId = (workspace as { profileId?: string } | undefined)?.profileId || "default";
      const signal = opts.sessionId ? late.sessionSignals.get(opts.sessionId) : undefined;
      const message = String(opts.message || "").trim();
      const kind = String(opts.kind || "info");
      // The terminal excerpt is only worth reading when the agent is asking something; it is
      // reduced to the question and sent as `prompt`, never as the body.
      const excerpt =
        opts.sessionId &&
        (kind === "waiting" || kind === "question") &&
        opts.detail !== "hook:CodexPermissionRequest" &&
        opts.detail !== "hook:Notification:quota_auto_resume_stale"
          ? recentTerminalExcerpt(terminalReplay.snapshot(String(opts.sessionId)).data)
          : "";
      const content = buildMobileNotificationContent({
        kind,
        detail: String(opts.detail || ""),
        message,
        exitCode: opts.exitCode,
        recentOutput: excerpt,
      });
      const activity = String(signal?.currentCommand || "").trim();
      const taskId = workspace?.kind === "task" ? workspace.task?.taskId : undefined;
      const durationMs = signal?.activityStartedAt ? Math.max(0, Date.now() - signal.activityStartedAt) : undefined;
      const workspaceName = formatWorkspaceDisplayName(workspace) || "";
      const tab = panel?.title ? late.displayTabTitle(opts.sessionId, panel.title) : undefined;
      const title = mobileNotificationTitle({
        workspaceName,
        tab,
        profileLabel: resolveProfileDisplayName(profileId),
      });
      telegramManager
        .forwardAlert({
          alertId: acceptedAlertId,
          workspaceId: opts.projectId || "",
          panelId: opts.panelId || "",
          workspaceName: formatWorkspaceDisplayName(workspace) || undefined,
          panelTitle: tab || opts.panelId || "",
          kind: opts.kind || "info",
          urgency: opts.urgency || "normal",
          title: late.displayTabTitle(opts.sessionId, opts.title || ""),
          detail: opts.detail || "",
          message: opts.message || "",
          workspaceProfileId: profileId,
          workspaceProfileName: resolveProfileDisplayName(profileId),
        })
        .catch((err) => {
          log.warn("telegram forwardAlert from raiseAlert failed", {
            kind: opts.kind,
            workspaceId: opts.projectId,
            err: (err as Error).message,
          });
        });
      // Transport-neutral event (plan §10.1) — same local data as the
      // Telegram payload above, built exactly once. MobileManager is the
      // only current second subscriber; Telegram's own send above is
      // untouched by this emit (no listeners attached when mobile is
      // disabled, so this is a no-op EventEmitter#emit in that case).
      shared.externalNotificationEvents.emit(
        "event",
        buildExternalNotificationEvent({
          eventId: randomUUID(),
          alertId: acceptedAlertId,
          profileId,
          workspaceId: opts.projectId || "",
          sessionId: opts.sessionId || null,
          panelId: opts.panelId || null,
          kind: opts.kind || "info",
          urgency: opts.urgency === "urgent" ? "urgent" : "normal",
          timeCritical: opts.timeCritical === true,
          passiveTerminalWait: isPassiveTerminalWait({ kind, detail: opts.detail, tier: opts.tier }),
          title,
          detail: content.lead,
          prompt: content.prompt,
          workspaceName,
          taskId,
          tab,
          activity: activity || undefined,
          exitCode: typeof opts.exitCode === "number" ? opts.exitCode : undefined,
          durationMs,
        }),
      );
    }
    return acceptedAlertId !== null;
  }

  return {
    resolveProfileDisplayName,
    raiseAlert,
    api: {
      /**
       * Clear a single session's alert entry. Called from the notification
       * center when the user clicks Jump or Dismiss — without this, the tab
       * badge stays lit after the UI-side notification is removed.
       * Plan § 3.3.3.
       *
       * @param {string} sessionId
       * @param {Object} [options]
       * @param {boolean} [options.dismissed=false]
       *   true  → user clicked "Dismiss" (no engagement). Feeds adaptive
       *           suppression (§ 3.2.6) so a session that keeps getting
       *           dismissed without interaction goes quieter on its own.
       *   false → user clicked "Jump" or alert auto-cleared. Treated as
       *           engagement — resets the adaptive dismiss counter.
       */
      clearAlertForSession(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        sessionId: any,
        {
          dismissed = false,
          windowId = null,
          expectedAlertId,
        }: { dismissed?: boolean; windowId?: string | null; expectedAlertId?: string } = {},
      ) {
        if (!sessionId) return getPayload();
        const descriptor = parseSessionId(sessionId);
        if (!descriptor) return getPayload();
        // Refuse cross-profile clears. Without this, a remote client bound to
        // profile B could clear alerts on a workspace in profile A by sending
        // any sessionId — same class of leak as the (now scoped) clear-all.
        // windowId === null preserves the legacy unscoped path for in-process
        // callers that don't carry a window context.
        if (windowId !== null) {
          const state = getState();
          // Viewer-aware: resolves desktop slot ids AND remote viewer ids.
          const scopeProfileId: string = getWindowProfileId(windowId || undefined) || "default";
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const workspace = (state.workspaces || []).find((w: any) => w.id === descriptor.workspaceId);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const owning = workspace ? (workspace as any).profileId || "default" : null;
          // Workspace deleted (owning === null) is allowed — the alert can't
          // surface in any profile anyway.
          if (owning !== null && owning !== scopeProfileId) {
            log.debug("clearAlertForSession refused (cross-profile)", { sessionId, scopeProfileId, owning });
            return getPayload();
          }
        }
        if (typeof expectedAlertId === "string" && expectedAlertId) {
          const currentAlert = late.projectAlerts
            .get(descriptor.workspaceId)
            ?.alerts.find((alert) => alert.panelId === descriptor.panelId);
          // A delayed renderer clear must not consume a newer decision on the
          // same terminal or update the adaptive signal for the older one.
          // Missing backend identity is also a mismatch when the caller supplied
          // a real id: there is no safe way to prove this is still that alert.
          if (!currentAlert || currentAlert.alertId !== expectedAlertId) {
            log.debug("clearAlertForSession refused (stale alert id)", {
              sessionId,
              expectedAlertId,
              currentAlertId: currentAlert?.alertId || "",
            });
            return getPayload();
          }
        }
        log.debug("clearAlertForSession", { sessionId, dismissed });
        late.clearProjectAlerts(descriptor.workspaceId, descriptor.panelId);
        late.resetSessionSignal(sessionId);
        if (dismissed) {
          adaptiveRecordDismissed(sessionId);
          metricsRecordDismissed();
        } else {
          adaptiveRecordInteraction(sessionId);
        }
        broadcastState();
        return getPayload();
      },
      clearAllAttention(windowId: string | null = null) {
        // Resolve the caller's profile from windowId. When supplied, only
        // alerts whose workspace lives in that profile are cleared — without
        // this scoping, "Clear all" from a window viewing profile B would
        // wipe profile A's attention alerts too (the per-profile bell badges
        // on other open windows would silently fall to zero). When windowId
        // is null (legacy / no-context callers) the old global behavior is
        // preserved.
        const state = getState();

        // Viewer-aware: resolves desktop slot ids AND remote viewer ids.
        const scopeProfileId: string | null = windowId ? getWindowProfileId(windowId) : null;

        log.debug("clearing all attention alerts", { windowId, scopeProfileId });

        if (scopeProfileId !== null) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const workspaces = (state.workspaces || []) as any[];
          const profileByWs = new Map<string, string>();
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          for (const ws of workspaces) profileByWs.set(ws.id, (ws as any).profileId || "default");

          // Drop alerts whose workspace belongs to the caller's profile (or
          // whose workspace was already deleted — those have no owner and
          // can't show in any profile, so they're safe to clear from the
          // caller's "Clear all" without leaking).
          for (const wsId of Array.from(late.projectAlerts.keys())) {
            const owning = profileByWs.get(wsId);
            if (owning === undefined || owning === scopeProfileId) {
              late.clearProjectAlerts(wsId);
            }
          }

          const now = Date.now();
          for (const [sessionId, signal] of late.sessionSignals) {
            const descriptor = parseSessionId(sessionId);
            const owning = descriptor ? profileByWs.get(descriptor.workspaceId) : undefined;
            if (owning !== undefined && owning !== scopeProfileId) continue;
            late.cancelPromptTimer(signal);
            const wasActive = signal.waitingRaised || signal.everAlerted;
            signal.busy = false;
            signal.waitingRaised = false;
            signal.lastOutputAt = 0;
            if (wasActive) signal.lastAlertAt = now;
          }
        } else {
          for (const wsId of late.projectAlerts.keys()) late.clearProjectAlerts(wsId);
          const now = Date.now();
          for (const [, signal] of late.sessionSignals) {
            late.cancelPromptTimer(signal);
            // Only carry the post-clear cooldown on signals that were actually
            // alerting — otherwise a stale buffer replay could re-alert. Fresh
            // signals (never alerted, not waiting) have nothing to suppress, so
            // applying lastAlertAt to them just silences valid future hooks for
            // the next ~15s. Use `everAlerted` (not `lastAlertAt > 0`) because
            // signals are seeded with lastAlertAt=createTime for warmup.
            const wasActive = signal.waitingRaised || signal.everAlerted;
            signal.busy = false;
            signal.waitingRaised = false;
            signal.lastOutputAt = 0;
            if (wasActive) signal.lastAlertAt = now;
          }
        }
        broadcastState();
        return getPayload();
      },
      // Drop a viewer's visible-session contribution when its transport goes
      // away (remote socket fully closed). Desktop windows are cleaned up via
      // removeWindowSlot; the remote server calls this on WebSocket close.
      dropViewerVisibility(viewerKey: string) {
        late.dropViewerVisibility(viewerKey);
        dropViewerFocus(viewerKey);
      },
      syncAttentionContext({
        visibleSessionIds = [],
        windowFocused = true,
        windowId = null,
      }: { visibleSessionIds?: string[]; windowFocused?: boolean; windowId?: string | null } = {}) {
        // When called with a windowId, drop any session that doesn't belong
        // to the caller's profile before doing anything else — otherwise a
        // remote client on profile B could mark profile A's sessions as
        // visible/interacted and after ATTENTION_MIN_DISPLAY_MS even clear
        // their alerts. Workspace deleted → no profile, no scope leak: keep
        // as a legacy/cleanup case (the alert can't surface anywhere).
        const state = getState();
        // Viewer-aware: resolves desktop slot ids AND remote viewer ids.
        const scopeProfileId: string | null = windowId ? getWindowProfileId(windowId) : null;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const wsList = (state.workspaces || []) as any[];
        const profileByWs = new Map<string, string>();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        for (const ws of wsList) profileByWs.set(ws.id, (ws as any).profileId || "default");

        const sessionInScope = (sid: string): boolean => {
          if (scopeProfileId === null) return true;
          const descriptor = parseSessionId(sid);
          if (!descriptor) return false;
          const owning = profileByWs.get(descriptor.workspaceId);
          if (owning === undefined) return true; // workspace deleted — harmless
          return owning === scopeProfileId;
        };

        const nextIds = (Array.isArray(visibleSessionIds) ? visibleSessionIds : [])
          .map((sessionId) => String(sessionId || "").trim())
          .filter(Boolean)
          .filter(sessionInScope);
        // Key by the caller's viewer (desktop slot id or remote viewer id) so
        // each viewer's visible set is tracked independently and unioned — two
        // concurrent viewers no longer overwrite one another (the mobile
        // workspace/tab flip-flop). Anonymous callers fall back to the default
        // bucket inside updateVisibleSessions.
        late.updateVisibleSessions(nextIds, windowId || undefined, windowFocused);

        // Phase 2 § 3.2.5: if the window is focused, a visible session counts
        // as active user interaction — updates lastUserInteractionAt so
        // silence timers for other (also visible) sessions don't fire as the
        // user scrolls between tabs.
        if (windowFocused) {
          const now = Date.now();
          for (const sid of nextIds) {
            const signal = late.sessionSignals.get(sid);
            if (signal) signal.lastUserInteractionAt = now;
          }
        }

        // Clear only passive completion alerts once they have been visible long
        // enough. Reading a waiting/question notification does not answer it.
        const now = Date.now();
        let changed = false;
        for (const sessionId of attentionContext.visibleSessionIds) {
          const descriptor = parseSessionId(sessionId);
          if (!descriptor) continue;
          // updateVisibleSessions may have retained sessions from previous
          // syncs that belonged to a different profile; double-check here.
          if (!sessionInScope(sessionId)) continue;
          const current = late.projectAlerts.get(descriptor.workspaceId);
          const alert = current?.alerts?.find((a) => a.panelId === descriptor.panelId);
          // Reading a request is not an answer. Keep blocked/question and
          // explicit failure alerts until meaningful terminal input or a source
          // outcome clears them; passive completion notices retain their
          // existing visibility-based fade.
          const passiveCompletion = alert && ["completed", "info", "subagent_done", "jira"].includes(alert.kind);
          if (passiveCompletion && now - new Date(alert.at).getTime() >= ATTENTION_MIN_DISPLAY_MS) {
            late.clearProjectAlerts(descriptor.workspaceId, descriptor.panelId);
            late.resetSessionSignal(sessionId);
            changed = true;
          }
        }
        if (changed) broadcastState();

        return getPayload();
      },
    },
  };
}
