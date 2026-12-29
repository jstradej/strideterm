import type { AttentionState, AppState, WorkspaceState, PanelState } from "../shared/types/state.js";
import type { Logger } from "./logger.js";
import { isInputBlockingKind, isPassiveTerminalWait } from "../shared/attention-kinds.js";
import { isProviderInboxKind } from "../shared/review-providers.js";
import { agentTabTitle, joinTabTitle, type TabTitleParts } from "../shared/agent-topic.js";

// Type returned by createSessionSignal in runtime-utils.ts
type SessionSignal = ReturnType<typeof import("./runtime-utils.js").createSessionSignal>;

interface ProjectAlertEntry {
  /**
   * Stable identity of this alert INSTANCE. Minted exactly once, here in
   * `addProjectAlert()`, and carried unchanged through every rebroadcast,
   * reconnect and payload copy. Replacing a panel's alert with a genuinely new
   * one mints a new id, so the renderer can distinguish "same alert seen
   * again" (idempotent) from "second real alert on the same panel" (a new
   * notification event that may reopen a resolved thread). V2 plan, Fáze 2.
   */
  alertId: string;
  projectId: string;
  panelId: string;
  sessionId: string;
  title: string;
  exitCode: number | null;
  kind: string;
  tier: number;
  urgency: string;
  detail: string;
  /** Human-readable context (see AttentionAlert.message). Empty when none. */
  message: string;
  at: string;
}

interface ProjectAlertBucket {
  count: number;
  latestAt: string | null;
  alerts: ProjectAlertEntry[];
}

interface AttentionContext {
  // Effective visible set — the UNION of visibleByViewer. Read by
  // isSessionVisible; never assigned directly except via recomputeVisibleUnion.
  visibleSessionIds: Set<string>;
  recentlyVisibleUntil: Map<string, number>;
  // Per-viewer visible sets keyed by windowId / remote viewer id. See
  // createAttentionContext for why a single global set was insufficient.
  visibleByViewer: Map<string, Set<string>>;
  focusedByViewer: Map<string, Set<string>>;
}

interface SessionsManager {
  ensureSession(state: AppState, sessionId: string): Promise<unknown>;
  resolveDefaultSessionId(state: AppState, workspaceId: string): string | null;
}

interface AppConfigShape {
  runtime: { projectAlertLimit: number };
  ui: { defaultPanelStartup: string };
}

interface RaiseAlertOptions {
  sessionId: string;
  projectId: string;
  panelId: string;
  title: string;
  kind?: string;
  tier?: number;
  urgency?: string;
  detail?: string;
  message?: string;
  exitCode?: number | null;
  jiraIssueRef?: { provider: "jira"; connectionId: string; issueId: string; issueKey: string };
}

interface AddProjectAlertOptions {
  projectId: string;
  panelId: string;
  sessionId: string;
  title: string;
  exitCode?: number | null;
  kind?: string;
  detail?: string;
  message?: string;
  tier?: number;
  urgency?: string;
  jiraIssueRef?: { provider: "jira"; connectionId: string; issueId: string; issueKey: string };
}

interface CreateRuntimeAttentionManagerOptions {
  log: Logger;
  getState: () => AppState;
  sessions: SessionsManager;
  createSessionId: (workspaceId: string, panelId: string) => string;
  parseSessionId: (sessionId: string) => { workspaceId: string; panelId: string } | null;
  getNotificationConfig: () => { debug?: boolean };
  createSessionSignal: (sessionId: string) => SessionSignal;
  adaptiveForget: (sessionId: string) => void;
  metricsRecordAlert: (opts: { tier: number; kind: string; urgency: string; commandClass: string }) => void;
  APP_CONFIG: AppConfigShape;
  AGENT_NAME_RE: RegExp;
  ATTENTION_VISIBILITY_GRACE_MS: number;
  attentionContext: AttentionContext;
  broadcastState: () => void;
  isKnownPluginProject: (project: WorkspaceState) => boolean;
  // Task workspaces flagged as recovery candidates must NOT auto-spawn their
  // worker/judge PTYs — the user picks resume/skip from the recovery dialog
  // and the runner handles the spawn itself. Returns an empty set when no
  // candidates are pending (the common case).
  getRecoveryCandidateIds?: () => Set<string>;
  onAlertResolved?: (alertId: string) => void;
}

export function createRuntimeAttentionManager({
  log,
  getState,
  sessions,
  createSessionId,
  parseSessionId,
  getNotificationConfig,
  createSessionSignal,
  adaptiveForget,
  metricsRecordAlert,
  APP_CONFIG,
  AGENT_NAME_RE,
  ATTENTION_VISIBILITY_GRACE_MS,
  attentionContext,
  broadcastState,
  isKnownPluginProject,
  getRecoveryCandidateIds,
  onAlertResolved,
}: CreateRuntimeAttentionManagerOptions) {
  const projectAlerts = new Map<string, ProjectAlertBucket>();
  const sessionSignals = new Map<string, SessionSignal>();

  // Monotonic per-process counter behind the alert id. `randomUUID` would do
  // just as well, but a counter keeps the id greppable in the logs and makes
  // ordering obvious when reading a captured payload by hand. The process
  // start time keeps ids distinct across restarts, which matters because the
  // renderer persists `sourceAlertId` into localStorage.
  const alertIdPrefix = `alert-${Date.now().toString(36)}`;
  let alertIdCounter = 0;
  function newAlertId(): string {
    alertIdCounter += 1;
    return `${alertIdPrefix}-${alertIdCounter}`;
  }

  // Gated here, on output, so that toggling the setting takes effect at once.
  function tabTitleParts(sessionId: string): TabTitleParts | null {
    const topic = sessionSignals.get(sessionId)?.agentTopic;
    if (!topic) return null;
    const state = getState();
    if (state.settings?.notifications?.agentTopic === false) return null;
    const descriptor = parseSessionId(sessionId);
    const workspace = state.workspaces.find((item) => item.id === descriptor?.workspaceId);
    const panel = workspace?.panels.find((item) => item.id === descriptor?.panelId);
    if (!panel?.title) return null;
    // The task runner's own tabs are named by their role.
    if (panel.id === workspace?.task?.workerPanelId || panel.id === workspace?.task?.judgePanelId) return null;
    return agentTabTitle(panel.title, topic, state.tabTemplates || []);
  }

  /** `title` with the topic, only when it is the tab's own name: an alert with its own headline stays as it is. */
  function displayTabTitle(sessionId: string | null | undefined, title: string): string {
    if (!sessionId) return title;
    const parts = tabTitleParts(sessionId);
    if (!parts) return title;
    const descriptor = parseSessionId(sessionId);
    const workspace = getState().workspaces.find((item) => item.id === descriptor?.workspaceId);
    const panel = workspace?.panels.find((item) => item.id === descriptor?.panelId);
    return panel?.title === title ? joinTabTitle(parts) : title;
  }

  function getAttentionSnapshot() {
    const sessionsSnapshot: AttentionState["sessions"] = {};
    for (const [sessionId, signal] of sessionSignals) {
      const descriptor = parseSessionId(sessionId);
      if (!descriptor) continue;
      const workspaceAlerts = projectAlerts.get(descriptor.workspaceId)?.alerts || [];
      const panelAlert = workspaceAlerts.find((alert) => alert.panelId === descriptor.panelId);
      const lastActivityMs = Math.max(
        signal.lastOutputAt || 0,
        signal.lastPromptAt || 0,
        signal.lastCommandFinishedAt || 0,
        signal.lastUserInteractionAt || 0,
      );
      const parts = tabTitleParts(sessionId);
      sessionsSnapshot[sessionId] = {
        sessionId,
        workspaceId: descriptor.workspaceId,
        panelId: descriptor.panelId,
        lastActivity: lastActivityMs ? new Date(lastActivityMs).toISOString() : "",
        alertKind: panelAlert?.kind ?? null,
        alertedAt: panelAlert?.at ?? null,
        ...(signal.programStatus && { programStatus: signal.programStatus }),
        ...(parts && { tabTitle: parts, topicAgent: signal.agentTopic?.agent }),
        activity: signal.activity || "idle",
        // Epoch ms, 0 when not running — same numeric shape as
        // lastCommandFinishedAt below. Runtime-only, never persisted.
        activityStartedAt: signal.activityStartedAt || 0,
        agentLike: Boolean(signal.agentLike),
        hasUserInput: Boolean(signal.hasUserInput),
        lastExitCode: signal.lastExitCode,
        lastCommandFinishedAt: signal.lastCommandFinishedAt || 0,
      };
    }
    const byWorkspace = Object.fromEntries(projectAlerts.entries());
    return {
      sessions: sessionsSnapshot,
      byWorkspace,
      // Wire-compat alias: older clients still read byProject.
      byProject: byWorkspace,
    };
  }

  function cancelPromptTimer(signal: SessionSignal | undefined): void {
    if (!signal?.promptTimer) {
      return;
    }
    clearTimeout(signal.promptTimer);
    signal.promptTimer = null;
  }

  function resetSessionSignal(sessionId: string): void {
    const signal = sessionSignals.get(sessionId);
    if (!signal) {
      return;
    }
    const wasBusy = signal.busy;
    const wasWaiting = signal.waitingRaised;
    cancelPromptTimer(signal);
    signal.busy = false;
    signal.waitingRaised = false;
    signal.outputBursts = 0;
    signal.lastOutputAt = 0;
    signal.lastHookAlertAt = 0;
    if (wasBusy || wasWaiting) {
      log.trace("session signal reset", { sessionId, wasBusy, wasWaiting });
    }
  }

  function deleteSessionSignal(sessionId: string): void {
    const signal = sessionSignals.get(sessionId);
    cancelPromptTimer(signal);
    signal?.programStatusStream?.dispose();
    sessionSignals.delete(sessionId);
    adaptiveForget(sessionId);
  }

  function addProjectAlert({
    projectId,
    panelId,
    sessionId,
    title,
    exitCode = null,
    kind = "completed",
    detail = "",
    message = "",
    tier = 1,
    urgency = "normal",
    jiraIssueRef,
  }: AddProjectAlertOptions): string | null {
    const current = projectAlerts.get(projectId) || {
      count: 0,
      latestAt: null,
      alerts: [],
    };
    const currentPanelAlert = current.alerts.find((alert) => alert.panelId === panelId);
    if (
      isPassiveTerminalWait({ kind, detail, tier }) &&
      currentPanelAlert &&
      !isPassiveTerminalWait(currentPanelAlert)
    ) {
      log.debug("passive terminal wait did not replace a stronger alert", {
        projectId,
        panelId,
        incomingDetail: detail,
        currentDetail: currentPanelAlert.detail,
      });
      return null;
    }
    const updated = [
      {
        alertId: newAlertId(),
        projectId,
        panelId,
        sessionId,
        // The logs below keep the raw title: the topic is conversation content.
        title: displayTabTitle(sessionId, title),
        exitCode,
        kind,
        tier,
        urgency,
        detail,
        message,
        ...(jiraIssueRef ? { jiraIssueRef } : {}),
        at: new Date().toISOString(),
      },
      ...current.alerts.filter((alert) => alert.panelId !== panelId),
    ];
    // Keep newest-first ordering for the snapshot and latestAt. All pending
    // decisions survive the cap. Even a full inbox needs a slot for a new result.
    const blocking = new Set(
      updated.filter((alert) => isInputBlockingKind(alert.kind) && !isPassiveTerminalWait(alert)),
    );
    let historySlots = Math.max(1, APP_CONFIG.runtime.projectAlertLimit - blocking.size);
    const nextAlerts = updated.filter((alert) => blocking.has(alert) || historySlots-- > 0);

    projectAlerts.set(projectId, {
      count: nextAlerts.length,
      latestAt: nextAlerts[0]?.at || null,
      alerts: nextAlerts,
    });
    if (onAlertResolved) {
      const retained = new Set(nextAlerts);
      for (const alert of current.alerts) {
        if (!retained.has(alert)) onAlertResolved(alert.alertId);
      }
    }
    log.debug("addProjectAlert", {
      alertId: nextAlerts[0]?.alertId,
      projectId,
      panelId,
      sessionId,
      title,
      kind,
      tier,
      urgency,
      detail,
      exitCode,
    });
    return updated[0].alertId;
  }

  function clearProjectAlerts(projectId: string, panelId: string | null = null): void {
    if (!projectId || !projectAlerts.has(projectId)) {
      return;
    }

    const current = projectAlerts.get(projectId)!;
    for (const alert of current.alerts) {
      if (!panelId || alert.panelId === panelId) onAlertResolved?.(alert.alertId);
    }
    if (!panelId) {
      log.trace("clearing all alerts for project", { projectId });
      projectAlerts.delete(projectId);
      return;
    }
    log.trace("clearing alert", { projectId, panelId });

    const nextAlerts = current.alerts.filter((alert) => alert.panelId !== panelId);
    if (!nextAlerts.length) {
      projectAlerts.delete(projectId);
      return;
    }

    projectAlerts.set(projectId, {
      ...current,
      count: nextAlerts.length,
      latestAt: nextAlerts[0].at,
      alerts: nextAlerts,
    });
  }

  function clearAlertSession(sessionId: string, expectedAlertId?: string): boolean {
    const descriptor = parseSessionId(sessionId);
    if (!descriptor) {
      return false;
    }

    const current = projectAlerts.get(descriptor.workspaceId);
    const alert = current?.alerts?.find((item) => item.panelId === descriptor.panelId);
    if (!alert || (expectedAlertId !== undefined && alert.alertId !== expectedAlertId)) {
      return false;
    }

    clearProjectAlerts(descriptor.workspaceId, descriptor.panelId);
    resetSessionSignal(sessionId);
    return true;
  }

  function getSessionSignal(
    sessionId: string,
    project: WorkspaceState | null,
    panel: PanelState | null,
  ): SessionSignal {
    const isNew = !sessionSignals.has(sessionId);
    const current = sessionSignals.get(sessionId) || createSessionSignal(sessionId);
    if (!current.agentLike) {
      const wasAgent = current.agentLike;
      current.agentLike = AGENT_NAME_RE.test(panel?.command || "") || AGENT_NAME_RE.test(panel?.title || "");
      if (!wasAgent && current.agentLike) {
        log.debug("session classified as agent-like", { sessionId, command: panel?.command, title: panel?.title });
      }
    }
    if (isNew) {
      log.trace("session signal created", { sessionId, agentLike: current.agentLike });
    }
    sessionSignals.set(sessionId, current);
    return current;
  }

  function raiseAlert({
    sessionId,
    projectId,
    panelId,
    title,
    kind = "waiting",
    tier = 1,
    urgency = "normal",
    detail = "",
    message = "",
    exitCode = null,
    jiraIssueRef,
  }: RaiseAlertOptions): string | null {
    const signal = sessionSignals.get(sessionId);

    if (kind === "waiting" && urgency !== "urgent" && signal?.waitingRaised) {
      log.trace("raiseAlert skipped: waiting already raised", { sessionId, detail });
      return null;
    }

    // Belt-and-suspenders: even if some upstream path forgets to ask the
    // task runner first (or a race lets a stale silence timer fire after
    // task state changed), suppress "waiting for input" and "agent asks a
    // question" alerts for the worker/judge panels of task workspaces while
    // the runner owns the turn. The runner explicitly drives prompts,
    // evaluations, re-prompts and verdicts — such a toast there is always
    // wrong. Urgent (e.g. permission_prompt) bypasses since those genuinely
    // need user attention.
    if ((kind === "waiting" || kind === "question") && urgency !== "urgent") {
      const state = getState();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ws = state.workspaces.find((w: any) => w.id === projectId);
      if (ws?.kind === "task" && ws.task) {
        const taskState = ws.task.state || "";
        const isWorker = panelId === ws.task.workerPanelId;
        const isJudge = panelId === ws.task.judgePanelId;
        const runnerOwnsTurn =
          taskState === "running" ||
          taskState === "evaluating" ||
          taskState === "judge-evaluating" ||
          taskState === "refreshing";
        if ((isWorker || isJudge) && runnerOwnsTurn) {
          log.debug("raiseAlert suppressed: task runner owns this turn", {
            sessionId,
            taskState,
            panelRole: isWorker ? "worker" : "judge",
          });
          return null;
        }
      }
    }

    const alertId = addProjectAlert({
      projectId,
      panelId,
      sessionId,
      title,
      kind,
      tier,
      urgency,
      detail,
      message,
      exitCode,
      jiraIssueRef,
    });
    if (!alertId) return null;
    log.info("ALERT raised", { sessionId, projectId, panelId, title, kind, tier, urgency, detail, message, exitCode });
    if (getNotificationConfig().debug) {
      log.info("[notif-debug] alert-raised", {
        sessionId,
        tier,
        urgency,
        kind,
        detail,
        commandClass: signal?.commandClass || "",
        hookCapable: signal?.hookCapable || false,
        completionHookCapable: signal?.completionHookCapable || false,
        outputBursts: signal?.outputBursts || 0,
        lastHookType: signal?.lastHookType || "",
      });
    }
    metricsRecordAlert({ tier, kind, urgency, commandClass: signal?.commandClass || "" });
    if (signal) {
      // `question` arms the same dedupe latch as `waiting`: once the agent has
      // asked something, an `idle_prompt` a minute later must not overwrite the
      // specific question with the generic "waiting for input" text.
      if (kind === "waiting" || kind === "question") {
        signal.waitingRaised = true;
      }
      signal.busy = false;
      signal.lastAlertAt = Date.now();
      signal.decisionSettled = false;
      signal.permissionPrompt = undefined;
      signal.elicitation = undefined;
      signal.everAlerted = true;
      signal.outputBursts = 0;
    }
    broadcastState();
    return alertId;
  }

  function raiseWaitingAlert({
    sessionId,
    projectId,
    panelId,
    title,
    detail,
    urgency = "normal",
  }: {
    sessionId: string;
    projectId: string;
    panelId: string;
    title: string;
    detail?: string;
    urgency?: string;
  }): boolean {
    return !!raiseAlert({
      sessionId,
      projectId,
      panelId,
      title,
      kind: "waiting",
      tier: 1,
      urgency,
      detail,
    });
  }

  function ensureVisibleSession(workspaceId = getState().activeWorkspaceId): string | null {
    const state = getState();
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace || isProviderInboxKind(workspace.kind)) return null;
    const recoveryIds = getRecoveryCandidateIds?.() || new Set<string>();
    if (recoveryIds.has(workspace.id)) {
      // Task workspace pending recovery: the dialog owns the spawn decision.
      return sessions.resolveDefaultSessionId(state, workspaceId);
    }
    const defaultSessionId = sessions.resolveDefaultSessionId(state, workspaceId);
    const autoStartIds = workspace.panels.filter(isAutoStartPanel).map((panel) => `${workspace.id}:${panel.id}`);
    // The selected tab spawns now; the rest wait their turn, one per macrotask,
    // because every PTY spawn blocks the event loop (100-300 ms on Windows) and
    // the response carrying the selected tab must not queue behind them.
    if (defaultSessionId && autoStartIds.includes(defaultSessionId)) {
      spawnSession(state, defaultSessionId);
    }
    for (const sessionId of autoStartIds) {
      if (sessionId !== defaultSessionId) deferredSessionIds.add(sessionId);
    }
    scheduleDeferredSpawn();
    return defaultSessionId;
  }

  function isAutoStartPanel(panel: PanelState): boolean {
    return (
      panel.startup === APP_CONFIG.ui.defaultPanelStartup &&
      panel.command !== "__sftp__" &&
      !/^https?:\/\//i.test(panel.command || "")
    );
  }

  function spawnSession(state: AppState, sessionId: string): void {
    // ensureSession is fire-and-forget here. If it rejects synchronously
    // wrapped in an async, the unhandled rejection vanishes — and the
    // user sees "0 running" with no clue why. Surface it at error level
    // so it shows up even on a "error"-only log level.
    sessions.ensureSession(state, sessionId).catch((err: unknown) => {
      log.error("ensureVisibleSession: ensureSession failed", {
        sessionId,
        err: (err as Error)?.message || String(err),
      });
    });
  }

  const DEFERRED_SPAWN_DELAY_MS = 20;
  const deferredSessionIds = new Set<string>();
  let deferredSpawnTimer: ReturnType<typeof setTimeout> | null = null;

  function scheduleDeferredSpawn(): void {
    if (deferredSpawnTimer || deferredSessionIds.size === 0) return;
    deferredSpawnTimer = setTimeout(() => {
      deferredSpawnTimer = null;
      const sessionId = deferredSessionIds.values().next().value as string | undefined;
      if (sessionId === undefined) return;
      deferredSessionIds.delete(sessionId);
      const state = getState();
      const descriptor = parseSessionId(sessionId);
      const workspace = descriptor ? state.workspaces.find((item) => item.id === descriptor.workspaceId) : null;
      const panel = workspace?.panels.find((item) => item.id === descriptor?.panelId);
      if (
        workspace &&
        panel &&
        !isProviderInboxKind(workspace.kind) &&
        isAutoStartPanel(panel) &&
        !(getRecoveryCandidateIds?.() || new Set<string>()).has(workspace.id)
      ) {
        spawnSession(state, sessionId);
      }
      scheduleDeferredSpawn();
    }, DEFERRED_SPAWN_DELAY_MS);
    deferredSpawnTimer.unref?.();
  }

  function dispose(): void {
    if (deferredSpawnTimer) clearTimeout(deferredSpawnTimer);
    deferredSpawnTimer = null;
    deferredSessionIds.clear();
  }

  function syncSessionSignalsWithState(): void {
    const validSessionIds = new Set(
      getState().workspaces.flatMap((workspace) =>
        workspace.panels.map((panel) => createSessionId(workspace.id, panel.id)),
      ),
    );
    for (const sessionId of [...sessionSignals.keys()]) {
      if (!validSessionIds.has(sessionId)) {
        deleteSessionSignal(sessionId);
      }
    }
  }

  function shouldTrackProjectAlert(project: WorkspaceState | null, panel: PanelState | null): boolean {
    return Boolean(
      project &&
      panel &&
      (project.kind === "terminal" || project.kind === "task" || project.kind === "automation") &&
      !isKnownPluginProject(project) &&
      !panel.launch?.file &&
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ((panel as any).shell !== false ||
        (project.kind === "automation" && panel.command !== "__automation-dashboard__")),
    );
  }

  // Bucket for callers that don't identify a viewer: tests, and the
  // viewer-less activation "primer" (activateWorkspace with no windowId, used
  // by a legacy remote endpoint and a few internal restore paths). The primer
  // marks a freshly-activated workspace's panels visible so PTY startup output
  // doesn't false-alert before a renderer reports visibility. Real desktop
  // windows and remote clients always pass their own key — and the moment any
  // of them syncs, this primer is dropped (see updateVisibleSessions) so a
  // viewer-less activation can't pin its panels "visible" forever.
  const DEFAULT_VIEWER_KEY = "__default__";

  // Recompute the effective visible set (union of all viewers) and roll the
  // grace window for any session that just dropped OUT of the union. Sessions
  // that leave the union get ATTENTION_VISIBILITY_GRACE_MS of lingering
  // "recently visible" so brief tab switches don't immediately re-arm alerts.
  function recomputeVisibleUnion(): void {
    const prev = attentionContext.visibleSessionIds;
    const next = new Set<string>();
    for (const ids of attentionContext.visibleByViewer.values()) {
      for (const id of ids) next.add(id);
    }
    const now = Date.now();
    for (const sessionId of prev) {
      if (!next.has(sessionId)) {
        attentionContext.recentlyVisibleUntil.set(sessionId, now + ATTENTION_VISIBILITY_GRACE_MS);
      }
    }
    for (const sessionId of next) {
      attentionContext.recentlyVisibleUntil.delete(sessionId);
    }
    for (const [sessionId, until] of attentionContext.recentlyVisibleUntil) {
      if (now >= until) attentionContext.recentlyVisibleUntil.delete(sessionId);
    }
    attentionContext.visibleSessionIds = next;
  }

  // Record one viewer's currently-visible sessions. The effective visible set
  // is the UNION across all viewers, so a panel visible in ANY viewer counts
  // as visible — two concurrent viewers no longer overwrite each other.
  function updateVisibleSessions(
    nextIds: string[],
    viewerKey: string = DEFAULT_VIEWER_KEY,
    viewerFocused = true,
  ): void {
    const next = new Set(nextIds);
    if (next.size === 0) {
      // Viewer is showing no tracked sessions (e.g. an Azure/GitHub review
      // pane). Drop its bucket so it contributes nothing — but DON'T let that
      // wipe other viewers' visible sessions from the union.
      attentionContext.visibleByViewer.delete(viewerKey);
    } else {
      attentionContext.visibleByViewer.set(viewerKey, next);
    }
    if (viewerFocused && next.size > 0) attentionContext.focusedByViewer.set(viewerKey, next);
    else attentionContext.focusedByViewer.delete(viewerKey);
    // An identified viewer reporting its real visibility supersedes the
    // viewer-less activation primer — drop it so a legacy/internal
    // activateWorkspace() with no windowId can't keep its workspace's panels
    // counted visible after a real viewer has reported otherwise.
    if (viewerKey !== DEFAULT_VIEWER_KEY) {
      attentionContext.visibleByViewer.delete(DEFAULT_VIEWER_KEY);
      attentionContext.focusedByViewer.delete(DEFAULT_VIEWER_KEY);
    }
    log.trace("updateVisibleSessions", {
      viewerKey,
      next: [...next],
      union: [...attentionContext.visibleSessionIds],
      viewers: attentionContext.visibleByViewer.size,
    });
    recomputeVisibleUnion();
  }

  // A viewer went away (desktop window closed, remote socket fully dropped).
  // Remove its contribution so its sessions stop counting as visible — without
  // this a disconnected client would suppress alerts on its panels forever.
  function dropViewerVisibility(viewerKey: string): void {
    if (!attentionContext.visibleByViewer.has(viewerKey) && !attentionContext.focusedByViewer.has(viewerKey)) return;
    attentionContext.visibleByViewer.delete(viewerKey);
    attentionContext.focusedByViewer.delete(viewerKey);
    log.trace("dropViewerVisibility", { viewerKey, viewers: attentionContext.visibleByViewer.size });
    recomputeVisibleUnion();
  }

  function isSessionVisible(sessionId: string): boolean {
    if (attentionContext.visibleSessionIds.has(sessionId)) return true;
    const until = attentionContext.recentlyVisibleUntil.get(sessionId);
    return until != null && Date.now() < until;
  }

  function isSessionCurrentlyVisible(sessionId: string): boolean {
    for (const ids of attentionContext.focusedByViewer.values()) {
      if (ids.has(sessionId)) return true;
    }
    return false;
  }

  function markSessionPromptInjected(sessionId: string): void {
    const signal = sessionSignals.get(sessionId);
    if (!signal) {
      return;
    }
    signal.busy = true;
    signal.hasUserInput = true;
    signal.waitingRaised = false;
  }

  return {
    projectAlerts,
    sessionSignals,
    getAttentionSnapshot,
    tabTitleParts,
    displayTabTitle,
    cancelPromptTimer,
    resetSessionSignal,
    deleteSessionSignal,
    addProjectAlert,
    clearProjectAlerts,
    clearAlertSession,
    getSessionSignal,
    raiseAlert,
    raiseWaitingAlert,
    ensureVisibleSession,
    disposeDeferredSpawns: dispose,
    syncSessionSignalsWithState,
    shouldTrackProjectAlert,
    updateVisibleSessions,
    dropViewerVisibility,
    isSessionVisible,
    isSessionCurrentlyVisible,
    markSessionPromptInjected,
  };
}
