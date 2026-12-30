import type { PanelState, WorkspaceState, AppState, NotificationSettings } from "../shared/types/state.js";
import { parseAgentCommand } from "../shared/agent-ssh.js";
import { LocalDevServers } from "./local-dev-port-listener.js";
import {
  createIntervalGate,
  findWorkspace,
  createSessionSignal,
  stripAnsi,
  detectRateLimit,
  lastNonEmptyLine,
  AGENT_OUTPUT_RE,
  matchesShellPromptStrict,
  OSC133_COMMAND_START_RE,
  OSC133_COMMAND_FINISHED_RE,
  HOOK_FALLBACK_SILENCE_MS,
  AGENT_OUTPUT_BURST_THRESHOLD,
  matchesAgentIdle,
  matchesWaitingPattern,
  matchesPrompt,
} from "./runtime-utils.js";
import { parseSessionId } from "./default-state.js";
import { TerminalTitleStream } from "./notifications/terminal-title.js";
import { parseAgentTopic } from "../shared/agent-topic.js";
import { ProgramStatusStream } from "./notifications/terminal-program-status.js";
import { CodexTerminalNotifications, isCodexApproval } from "./notifications/codex-terminal-notifications.js";
import { hasRecentAnimation } from "./notifications/detector-signals.js";
import { adaptiveMultiplier, isT3Disabled } from "./notifications/adaptive.js";
import { allowT3ForCommandClass, allowExitAlertForCommandClass } from "./notifications/command-classifier.js";
import { PROGRAM_MODES_OFF } from "../shared/terminal-modes.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimeAttentionManager } from "./runtime-attention.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";
import type { createAgentLivePrompts } from "./agent-live-prompt.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

type LocalUsageSession = { kind?: string; wslDistro?: string | null; sshHostId?: string | null };
function isVerifiedLocalGeminiPanel(panel: PanelState | null, session: LocalUsageSession | undefined): boolean {
  if (!panel || !session || session.kind === "ssh" || session.wslDistro || session.sshHostId) return false;
  const launch = panel.launch;
  if (launch?.kind === "ssh" || launch?.sshHostId || launch?.sshInline || launch?.remoteCwd) return false;
  if (parseAgentCommand(panel.command)?.provider === "gemini") return true;
  if (!launch || typeof launch.file !== "string") return false;
  return parseAgentCommand(launch.file)?.provider === "gemini";
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeTerminalEventsLate {
  readonly sessionSignals: ReturnType<typeof createRuntimeAttentionManager>["sessionSignals"];
  readonly taskRunner: AgentTaskRunner;
  readonly getSessionSignal: ReturnType<typeof createRuntimeAttentionManager>["getSessionSignal"];
  readonly clearAlertSession: ReturnType<typeof createRuntimeAttentionManager>["clearAlertSession"];
  readonly cancelPromptTimer: ReturnType<typeof createRuntimeAttentionManager>["cancelPromptTimer"];
  readonly projectAlerts: ReturnType<typeof createRuntimeAttentionManager>["projectAlerts"];
  readonly shouldTrackProjectAlert: ReturnType<typeof createRuntimeAttentionManager>["shouldTrackProjectAlert"];
  readonly reportAutomationError: (workspaceId: string, error: unknown) => void;
  readonly isSessionVisible: ReturnType<typeof createRuntimeAttentionManager>["isSessionVisible"];
  readonly resetSessionSignal: ReturnType<typeof createRuntimeAttentionManager>["resetSessionSignal"];
  readonly raiseWaitingAlert: ReturnType<typeof createRuntimeAttentionManager>["raiseWaitingAlert"];
}

export interface RuntimeTerminalEventsCtx {
  late: RuntimeTerminalEventsLate;
  broadcastState: () => void;
  shared: RuntimeSharedState;
  sessions: Untyped;
  getState: () => AppState;
  geminiUsage: Untyped;
  raiseAlert: (opts: Untyped) => boolean;
  usageTurns: Map<string, { promptAt: number; turnActive: boolean }>;
  agentLivePrompts: ReturnType<typeof createAgentLivePrompts>;
  shellMarkTails: Map<string, string>;
  isSshMcpSessionId: (sessionId: unknown) => sessionId is string;
  clearTerminalReplay: (sessionId: string) => void;
  retireSession: (sessionId: string) => void;
  destroyTerminalReplay: (sessionId: string) => void;
  isSshTestSessionId: (sessionId: unknown) => sessionId is string;
  isSshKeyTransferSessionId: (sessionId: unknown) => sessionId is string;
  appendTerminalReplay: (sessionId: string, data: string) => number;
  replyFrames: WeakMap<
    object,
    { first: number; latest: number; owners: Map<number, { viewer: string; source?: string }> }
  >;
  trackShellMarks: (sessionId: string, data: string) => void;
  getNotificationConfig: (state?: AppState) => NotificationSettings;
  isShellAlertAllowed: (
    signal: { agentLike?: boolean } | null | undefined,
    panel: { alertsForceOn?: boolean } | null | undefined,
    state?: AppState,
  ) => boolean;
  git: Untyped;
  scheduleGitRefreshFromShell: (workspaceId: string) => void;
  isInInteractionGrace: (signal: Untyped, notifConfig: Untyped) => boolean;
  getWindowProfileId: (windowId: string | undefined) => string | null;
}

export function createRuntimeTerminalEvents(ctx: RuntimeTerminalEventsCtx) {
  const {
    late,
    broadcastState,
    shared,
    sessions,
    getState,
    geminiUsage,
    raiseAlert,
    usageTurns,
    agentLivePrompts,
    shellMarkTails,
    isSshMcpSessionId,
    clearTerminalReplay,
    retireSession,
    destroyTerminalReplay,
    isSshTestSessionId,
    isSshKeyTransferSessionId,
    appendTerminalReplay,
    replyFrames,
    trackShellMarks,
    getNotificationConfig,
    isShellAlertAllowed,
    git,
    scheduleGitRefreshFromShell,
    isInInteractionGrace,
    getWindowProfileId,
  } = ctx;
  const localDevServers = new LocalDevServers();
  // --- Tab activity chip state ----------------------------------------
  // Drives the small status label on each tab. Independent from signal.busy
  // (which governs notifications). Transitions:
  //   idle  --OSC133;C / UserPromptSubmit-->   running
  //   running --OSC133;D / Stop-->              done (+exit code)
  //   done  --after ACTIVITY_FADE_MS-->         idle
  // Sessions without shell integration and no hooks simply stay "idle" —
  // showing no chip is preferable to a misleading permanent "running" label.
  const ACTIVITY_FADE_MS = 3000;
  const activityFadeTimers = new Map();
  function scheduleActivityFade(sessionId: string): void {
    const prior = activityFadeTimers.get(sessionId);
    if (prior) clearTimeout(prior);
    const timer = setTimeout(() => {
      activityFadeTimers.delete(sessionId);
      const signal = late.sessionSignals.get(sessionId);
      if (!signal) return;
      if (signal.activity === "done") {
        signal.activity = "idle";
        // Writes `activity` directly, bypassing setSessionActivity — so the
        // run-start stamp has to be cleared here too, otherwise a faded-out
        // session would keep a non-zero start and show a growing elapsed.
        signal.activityStartedAt = 0;
        broadcastState();
      }
    }, ACTIVITY_FADE_MS);
    activityFadeTimers.set(sessionId, timer);
  }
  function clearActivityFade(sessionId: string): void {
    const prior = activityFadeTimers.get(sessionId);
    if (prior) {
      clearTimeout(prior);
      activityFadeTimers.delete(sessionId);
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function setSessionActivity(signal: any, activity: string, { exitCode = null as number | null } = {}): void {
    if (!signal) return;
    if (signal.activity === activity && activity !== "done") return;
    signal.activity = activity;
    // Run-start stamp for elapsed. The early return above means a repeated
    // running → running never re-stamps, so a long run keeps its original
    // start; every non-running state clears it.
    signal.activityStartedAt = activity === "running" ? Date.now() : 0;
    if (activity === "done") {
      signal.lastExitCode = exitCode;
      signal.lastCommandFinishedAt = Date.now();
      scheduleActivityFade(signal.sessionId);
    } else {
      clearActivityFade(signal.sessionId);
    }
    broadcastState();
  }
  // Per-session dedup for rate-limit alerts. The same banner can scroll
  // multiple times in the agent's output and we only want one alert per
  // window. Also covers redrawn TUIs (Claude's prompt-limit dialog repaints).
  const RATE_LIMIT_ALERT_DEDUP_MS = 60_000;
  // Krok 7: throttle the per-PTY-chunk bell/trace log lines. An agent emitting
  // BEL on every chunk produced ~17.5k log lines/day in dev (trace+debug per
  // chunk), drowning the log. Gate to ≤1 line / 10s / session; the bell
  // detection itself is unchanged.
  const bellLogGate = createIntervalGate(10_000);
  /**
   * Raise an urgent waiting-alert when ANY agent (task worker or plain
   * terminal) hits its provider's rate limit. The detail string format
   * `rate-limited:<provider>[, resumes <time>]` is what the frontend
   * notification capture parses to render the user-facing message.
   */
  function raiseRateLimitAlert(
    sessionId: string,
    workspaceId: string,
    panelId: string,
    panelTitle: string,
    match: import("./runtime-utils.js").RateLimitMatch,
  ): void {
    const now = Date.now();
    const last = shared.lastRateLimitAlertAt.get(sessionId) || 0;
    if (now - last < RATE_LIMIT_ALERT_DEDUP_MS) return;
    shared.lastRateLimitAlertAt.set(sessionId, now);

    if (match.providerHint === "gemini") {
      const session = sessions.sessions.get(sessionId);
      const descriptor = parseSessionId(sessionId);
      const state = getState();
      const workspace = descriptor ? findWorkspace(state, descriptor.workspaceId) : null;
      const panel = workspace?.panels?.find((item: PanelState) => item.id === descriptor?.panelId) || null;
      if (isVerifiedLocalGeminiPanel(panel, session)) {
        geminiUsage.observeGeminiRateLimit(sessionId, now, match.resetAt?.getTime());
      }
    }

    const resetSuffix = match.resetAt ? `, resumes ${match.resetAt.toLocaleTimeString()}` : "";
    const detail = `rate-limited:${match.providerHint}${resetSuffix}`;

    log.warn("rate-limit alert raised", {
      sessionId,
      workspaceId,
      providerHint: match.providerHint,
      needsConfirm: match.needsConfirm,
      resetAt: match.resetAt?.toISOString() || null,
    });

    raiseAlert({
      sessionId,
      projectId: workspaceId,
      panelId,
      title: panelTitle,
      kind: "waiting",
      tier: 1,
      urgency: "urgent",
      detail,
      exitCode: null,
    });
  }
  // Two-stage rate-limit confirmation. Regex matching against agent output
  // is inherently fragile — the worker editing rate-limit-related code emits
  // diff lines, comments, and test output that contain the exact phrases the
  // detectors look for. Stage 1 marks the session as "suspected" without
  // raising any alert or setting task.rateLimitedUntil. Stage 2 fires after
  // a confirmation window and checks whether the agent actually went quiet
  // (real rate limit) or kept producing output (false positive).
  //
  // The alternative — firing immediately on first match — locked up a real
  // task run when the worker's own diff scrolled "the runner was rate-limited"
  // through stdout. The user explicitly chose latency over premature action.
  interface RateLimitSuspicion {
    match: import("./runtime-utils.js").RateLimitMatch;
    workspaceId: string;
    panelId: string;
    panelTitle: string;
    suspectedAt: number;
    lastOutputAt: number;
    isTaskOperationCurrent: (() => boolean) | null;
    timer: ReturnType<typeof setTimeout>;
  }
  const rateLimitSuspicions = new Map<string, RateLimitSuspicion>();
  // Window after a match during which the session is observed before the
  // alert fires. 60 s outlasts even long extended-thinking pauses (Claude's
  // deeper reasoning modes routinely sit silent 30–45 s mid-turn) — anything
  // shorter false-confirmed when the worker happened to pause right after
  // emitting code that mentioned rate-limit terms. Latency cost on a real
  // rate-limit (which lasts hours) is negligible.
  const RATE_LIMIT_CONFIRM_WINDOW_MS = 60_000;
  // Output is allowed to trail the match for this long (TUI repaint, the
  // tail end of the same buffer) without flipping to "agent kept working".
  const RATE_LIMIT_TRAILING_TOLERANCE_MS = 5_000;
  function trackRateLimitOutput(sessionId: string, now: number): void {
    const suspicion = rateLimitSuspicions.get(sessionId);
    if (suspicion) suspicion.lastOutputAt = now;
  }
  function clearRateLimitSuspicion(sessionId: string): void {
    const suspicion = rateLimitSuspicions.get(sessionId);
    if (!suspicion) return;
    clearTimeout(suspicion.timer);
    rateLimitSuspicions.delete(sessionId);
  }
  function suspectRateLimit(
    sessionId: string,
    workspaceId: string,
    panelId: string,
    panelTitle: string,
    match: import("./runtime-utils.js").RateLimitMatch,
  ): void {
    if (rateLimitSuspicions.has(sessionId)) return; // already observing this session
    const now = Date.now();
    const timer = setTimeout(() => {
      void (async () => {
        // Whole body wrapped in try/catch (mirrors scheduleBackgroundDeleteRetry):
        // without it, a throw from raiseRateLimitAlert/onAgentRateLimited (or
        // anything else below) is an unhandled rejection and the rate-limit
        // handoff silently vanishes with no diagnostic trail.
        try {
          const s = rateLimitSuspicions.get(sessionId);
          if (!s) return;
          rateLimitSuspicions.delete(sessionId);
          const taskOperationIsCurrent = () => !s.isTaskOperationCurrent || s.isTaskOperationCurrent();
          if (!taskOperationIsCurrent()) {
            log.debug("rate-limit suspicion dropped: task operation is stale", {
              sessionId,
              workspaceId: s.workspaceId,
            });
            return;
          }
          const trailingMs = s.lastOutputAt - s.suspectedAt;
          if (trailingMs > RATE_LIMIT_TRAILING_TOLERANCE_MS) {
            log.debug("rate-limit suspicion dropped: agent kept working past silence window", {
              sessionId,
              trailingMs,
              providerHint: s.match.providerHint,
            });
            return;
          }

          // Silence detected — but verify with WORK_LOCK before declaring it
          // a rate-limit. If the worker has already deleted WORK_LOCK, the
          // silence is "task finished", not "quota hit", and we must not
          // raise an alert or set rateLimitedUntil (which would block the
          // judge from running). Run the existing idle pipeline instead.
          try {
            // The WORK_LOCK-absence override only makes sense for the WORKER:
            // for a judge session, WORK_LOCK is absent by definition (the worker
            // finished — that's why the judge is running), so applying it there
            // would mistake a real judge rate-limit for "task finished" (incident
            // C). Only short-circuit for the worker panel.
            const taskState = late.taskRunner.getTaskState(s.workspaceId);
            const isWorkerPanel = !taskState || s.panelId === taskState.workerPanelId;
            if (isWorkerPanel && (await late.taskRunner.isWorkerCompleted(s.workspaceId))) {
              if (!taskOperationIsCurrent()) {
                log.debug("rate-limit suspicion dropped: task operation is stale after WORK_LOCK probe", {
                  sessionId,
                  workspaceId: s.workspaceId,
                });
                return;
              }
              log.warn("rate-limit suspicion overridden by WORK_LOCK absence on confirm", {
                sessionId,
                providerHint: s.match.providerHint,
              });
              late.taskRunner.onAgentIdle(sessionId, "rate-limit-override-on-confirm");
              return;
            }
          } catch (err) {
            // isWorkerCompleted is best-effort; on error fall through to the
            // original alert path so we don't silently lose a real rate-limit.
            log.debug("isWorkerCompleted threw on confirm — proceeding with alert", {
              sessionId,
              err: (err as Error)?.message,
            });
          }

          if (!taskOperationIsCurrent()) {
            log.debug("rate-limit suspicion dropped: task operation is stale after WORK_LOCK probe", {
              sessionId,
              workspaceId: s.workspaceId,
            });
            return;
          }

          log.warn("rate-limit confirmed after silence window", {
            sessionId,
            trailingMs,
            providerHint: s.match.providerHint,
          });
          raiseRateLimitAlert(sessionId, s.workspaceId, s.panelId, s.panelTitle, s.match);
          // Hand off to the task runner only AFTER confirmation. For non-task
          // sessions this is a no-op; for task workers it sets rateLimitedUntil
          // and schedules the auto-resume timer; for the judge it presses Enter on
          // the dialog and sets a judge-specific hold. Deferring this is the whole
          // point of the two-stage check — premature handoff is what blocks
          // the judge when the original match was a false positive.
          if (taskOperationIsCurrent())
            late.taskRunner.onAgentRateLimited(sessionId, s.match, "output-detect-confirmed");
        } catch (err) {
          log.warn("rate-limit confirm-timer failed", {
            sessionId,
            workspaceId,
            panelId,
            err: (err as Error)?.message,
          });
        }
      })();
    }, RATE_LIMIT_CONFIRM_WINDOW_MS);
    rateLimitSuspicions.set(sessionId, {
      match,
      workspaceId,
      panelId,
      panelTitle,
      suspectedAt: now,
      lastOutputAt: now,
      isTaskOperationCurrent: late.taskRunner.captureSessionTaskOperation(sessionId, "rate-limit-suspicion-confirm"),
      timer,
    });
    log.debug("rate-limit suspected, waiting for confirmation", {
      sessionId,
      providerHint: match.providerHint,
      windowMs: RATE_LIMIT_CONFIRM_WINDOW_MS,
    });
  }
  const terminalTitles = new Map<string, TerminalTitleStream>();
  type LiveSignal = ReturnType<typeof createSessionSignal>;
  function clearAgentTopic(signal: LiveSignal): void {
    if (signal.agentTopic) {
      signal.agentTopic = undefined;
      broadcastState();
    }
  }
  // Parsed whatever the setting says; runtime-attention gates the output.
  function readAgentTopic(sessionId: string, project: WorkspaceState, panel: PanelState, chunk: string): void {
    let stream = terminalTitles.get(sessionId);
    if (!stream) {
      stream = new TerminalTitleStream();
      terminalTitles.set(sessionId, stream);
    }
    const title = stream.feed(chunk);
    if (title === undefined) return;
    const previous = late.sessionSignals.get(sessionId)?.agentTopic;
    const topic =
      parseAgentTopic(title, { previous, codexPanel: parseAgentCommand(panel.command)?.provider === "codex" }) ??
      undefined;
    const signal = topic ? late.getSessionSignal(sessionId, project, panel) : late.sessionSignals.get(sessionId);
    if (!signal) return;
    signal.agentTopic = topic;
    // Spinner frames repeat the same topic many times a second.
    if (topic?.agent !== previous?.agent || topic?.text !== previous?.text) broadcastState();
  }
  function clearProgramStatus(signal: LiveSignal): void {
    signal.programStatusStream?.forget();
    if (signal.programStatus) {
      signal.programStatus = undefined;
      broadcastState();
    }
  }
  function readProgramStatus(signal: LiveSignal, chunk: string, enabled: boolean): string {
    const stream = (signal.programStatusStream ??= new ProgramStatusStream());
    const output = stream.feed(chunk, enabled);
    let status = stream.status;
    // A live hook turn may be waiting for a dialog, but an intermediate
    // PTY redraw must never present the turn or its subagents as finished.
    if (signal.interruptedTurn || (signal.completionHookCapable && signal.activity === "done" && !signal.turnActive)) {
      status = undefined;
    } else if (
      (signal.turnActive || signal.activeSubagents > 0) &&
      (status === "idle" || status === "done" || status === "error")
    ) {
      status = undefined;
    }
    if (!status && stream.status) stream.forget();
    if (signal.programStatus !== status) {
      signal.programStatus = status;
      broadcastState();
    }
    return output;
  }

  function subscribe(): void {
    // New process generation under an existing sessionId (fresh spawn, implicit
    // ensureSession respawn, or SSH reconnect). Clear the previous generation's
    // replay so a later attach/subscribe doesn't prepend a dead process's screen
    // to the new prompt. clearTerminalReplay keeps the sequence counter, so a
    // client still holding the old throughSeq can't mistake new output for
    // duplicates. Fires before the new generation's first output (data events
    // dispatch async after the spawn).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sessions.on("terminal:spawned", (payload: any) => {
      // The new agent can send hooks before restartSession resolves.
      shared.automationRestartingSessions.delete(payload.sessionId);
      shared.liveConversations.delete(payload.sessionId);
      usageTurns.delete(payload.sessionId);
      agentLivePrompts.reset(payload.sessionId);
      shellMarkTails.delete(payload.sessionId);
      if (isSshMcpSessionId(payload.sessionId)) return;
      const sessionId = String(payload.sessionId || "");
      late.taskRunner.cancelPendingInput(sessionId);
      geminiUsage.clearGeminiUsageObservation(sessionId);
      shared.codexTerminalNotifications.delete(sessionId);
      terminalTitles.delete(sessionId);
      const signal = late.sessionSignals.get(sessionId);
      if (signal) {
        clearAgentTopic(signal);
        clearProgramStatus(signal);
        signal.programStatusStream?.dispose();
        signal.programStatusStream = undefined;
        signal.hookSessionId = undefined;
        signal.hookTurnId = undefined;
        signal.interruptedTurn = false;
        // A late Stop must not finish the old turn or send its completion to the new process's inbox.
        signal.hasUserInput = false;
        signal.turnActive = false;
        signal.pendingAgentFinish = false;
        signal.elicitation = undefined;
        signal.permissionPrompt = undefined;
        signal.subagentIds?.clear();
        signal.activeSubagents = 0;
      }
      clearTerminalReplay(sessionId);
      // Deferred spawns can happen after the workspace broadcast. Even a silent
      // terminal needs to publish the new process and its isolation state.
      if (payload.sandboxed === true || sessions.sessions.get(sessionId)?.status === "running") broadcastState();
    });
    sessions.on("terminal:ssh-ready", ({ sessionId }: { sessionId: string }) => {
      if (!isSshMcpSessionId(sessionId) && !isSshTestSessionId(sessionId) && !isSshKeyTransferSessionId(sessionId))
        broadcastState();
    });
    // A panel removed from state (e.g. saveWorkspace → sessions.syncWithState)
    // permanently drops its session. Destroy its replay so removed panels don't
    // leak replay memory and their stale output can't be re-served on a later
    // subscribe. (Restart uses clearTerminalReplay above, which keeps the counter;
    // destroy drops it entirely.)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sessions.on("terminal:removed", (payload: any) => {
      localDevServers.remove(payload.sessionId);
      shared.liveConversations.delete(payload.sessionId);
      usageTurns.delete(payload.sessionId);
      agentLivePrompts.reset(payload.sessionId);
      shellMarkTails.delete(payload.sessionId);
      const sessionId = String(payload.sessionId || "");
      if (isSshMcpSessionId(sessionId)) return;
      retireSession(sessionId);
      geminiUsage.clearGeminiUsageObservation(sessionId);
      shared.codexTerminalNotifications.delete(sessionId);
      terminalTitles.delete(sessionId);
      destroyTerminalReplay(sessionId);
      // A removed panel's attention alert has nothing left to point at. Workspace
      // deletion clears alerts wholesale via cleanupWorkspaceRuntimeState, but a
      // panel removed on its own only reached syncSessionSignalsWithState, which
      // drops the signal and leaves the raised alert behind.
      if (sessionId) late.clearAlertSession(sessionId);
      // Forward to remote clients so the remote-server can prune the id from every
      // socket's live subscription set. Without this a socket keeps the removed id
      // subscribed: a recreated same-id panel would stream live frames with no
      // fresh replay handshake, and a resubscribe would skip replay entirely.
      shared.events.emit("terminal:removed", payload);
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sessions.on("terminal:data", (payload: any) => {
      if (isSshMcpSessionId(payload.sessionId)) return;
      if (isSshTestSessionId(payload.sessionId)) {
        const record = shared.sshTestSessions.get(payload.sessionId);
        if (record?.probeCapture && !record.probeCapture.matched && typeof payload.data === "string") {
          record.probeCapture.append(stripAnsi(payload.data));
        }
        shared.events.emit("terminal:data", payload);
        return;
      }
      if (isSshKeyTransferSessionId(payload.sessionId)) {
        shared.events.emit("terminal:data", payload);
        return;
      }
      const descriptor = parseSessionId(payload.sessionId);
      const state = getState();
      const project = descriptor ? (findWorkspace(state, descriptor.workspaceId) as WorkspaceState | null) : null;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const panel = (project as any)?.panels?.find((item: any) => item.id === descriptor?.panelId) || null;
      const original = String(payload.data || "");
      // Preserve the live bytes and replay exactly. Consume status frames only
      // in the detector path, before BEL, idle, quota and automation tracking.
      payload.seq = appendTerminalReplay(String(payload.sessionId || ""), original);
      const emittingSession = sessions.sessions.get(payload.sessionId);
      if (emittingSession) {
        const frames = replyFrames.get(emittingSession);
        if (frames) frames.latest = payload.seq;
        else replyFrames.set(emittingSession, { first: payload.seq, latest: payload.seq, owners: new Map() });
      }
      trackShellMarks(String(payload.sessionId || ""), original);
      // Before the status parser, which may consume the whole chunk and return early.
      if (descriptor && project && panel) readAgentTopic(payload.sessionId, project, panel, original);
      let rawText = original;
      if (
        descriptor &&
        project &&
        panel &&
        (late.sessionSignals.get(payload.sessionId)?.programStatusStream || ProgramStatusStream.mayStart(original))
      ) {
        rawText = readProgramStatus(
          late.getSessionSignal(payload.sessionId, project, panel),
          original,
          state.settings?.notifications?.programStatus !== false,
        );
        if (!rawText) {
          shared.events.emit("terminal:data", payload);
          return;
        }
      }
      const cleanText = rawText ? stripAnsi(rawText) : "";
      if (
        emittingSession?.processHandle &&
        !emittingSession.sshHostId &&
        !emittingSession.wslDistro &&
        !emittingSession.sandboxed &&
        !project?.sandboxEnabled &&
        panel &&
        panel.launch?.kind !== "ssh" &&
        project?.kind === "terminal"
      ) {
        localDevServers.append(payload.sessionId, cleanText);
      }
      if (
        cleanText.includes("Resets:") &&
        cleanText.includes("▬") &&
        isVerifiedLocalGeminiPanel(panel, sessions.sessions.get(payload.sessionId))
      ) {
        geminiUsage.observeGeminiTerminalOutput(payload.sessionId, cleanText);
      }
      if (rawText) shared.automationRunner?.onOutput(payload.sessionId);

      if (descriptor && project && panel && state.settings?.notifications?.agentHook !== false) {
        let parser = shared.codexTerminalNotifications.get(payload.sessionId);
        if (!parser) {
          parser = new CodexTerminalNotifications();
          shared.codexTerminalNotifications.set(payload.sessionId, parser);
        }
        for (const message of parser.feed(rawText)) {
          const signal = late.getSessionSignal(payload.sessionId, project, panel);
          late.cancelPromptTimer(signal);
          const activeDetail = late.projectAlerts
            .get(descriptor.workspaceId)
            ?.alerts.find((a) => a.panelId === descriptor.panelId)?.detail;
          if (activeDetail === "companion:awaiting-user") continue;
          if (isCodexApproval(message) && signal.permissionPrompt && activeDetail === "hook:CodexPermissionRequest")
            continue;
          // OSC questions can be hidden behind the TUI's queued-input overlay even in a visible tab.
          raiseAlert({
            sessionId: payload.sessionId,
            projectId: descriptor.workspaceId,
            panelId: descriptor.panelId,
            title: panel.title || descriptor.panelId,
            kind: "question",
            tier: 1,
            urgency: "urgent",
            detail: "terminal:codex:question",
            message,
          });
        }
      }

      // Rate-limit detection runs for ANY agent in ANY tab — Docker shells,
      // plugin panels, plain terminals, task workers. Hitting a provider limit
      // is a user-visible event regardless of where the agent is running, and
      // the existing `shouldTrackProjectAlert` gate (further down) excludes
      // some of those panel kinds. Detection happens before the gate so all
      // sessions are covered. A match here is only a SUSPICION — confirmation
      // happens after a silence window so a banner scrolled through during
      // unrelated work doesn't fire an alert and lock up the task runner.
      trackRateLimitOutput(payload.sessionId, Date.now());
      if (descriptor && project && panel && cleanText) {
        const rateLimitMatch = detectRateLimit(cleanText);
        if (rateLimitMatch) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const panelTitle = ((panel as any).title as string) || descriptor.panelId;
          suspectRateLimit(payload.sessionId, descriptor.workspaceId, descriptor.panelId, panelTitle, rateLimitMatch);
        }
      }

      if (descriptor && late.shouldTrackProjectAlert(project, panel)) {
        const signal = late.getSessionSignal(payload.sessionId, project, panel);
        const notifConfig = getNotificationConfig(state);
        const lastLine = lastNonEmptyLine(cleanText);

        if (AGENT_OUTPUT_RE.test(cleanText)) {
          signal.agentLike = true;
        }

        // Phase 2 § 3.2.7 bullet 1: if the session has been genuinely silent
        // for longer than 5× agentQuietMs, reset the busy latch. The next burst
        // starts fresh, so a stale "busy" from hours ago can't piggy-back a
        // false positive onto a small, unrelated output blip.
        if (signal.busy && signal.lastOutputAt > 0) {
          const idleFor = Date.now() - signal.lastOutputAt;
          const staleThreshold = 5 * notifConfig.agentQuietMs;
          if (idleFor > staleThreshold) {
            log.debug("resetting stale busy latch after long silence", {
              sessionId: payload.sessionId,
              idleMs: idleFor,
              thresholdMs: staleThreshold,
            });
            late.cancelPromptTimer(signal);
            signal.busy = false;
            signal.outputBursts = 0;
            signal.waitingRaised = false;
          }
        }

        // Phase 3 § 3.2.2: track animation activity for T3 suppression
        if (hasRecentAnimation(rawText)) {
          signal.lastAnimationAt = Date.now();
        }

        // --- OSC 133;C: command submitted (shell-integration) ---
        // Mark the tab as "running". No alert semantics, no interaction with
        // signal.busy — this is purely the UI chip.
        // TUI redraws can contain shell marks inside one live hook turn.
        // Only a definite return to the host shell can supersede that turn.
        const shellPrompt = lastLine && matchesShellPromptStrict(lastLine);
        const hookOwnsActivity = (signal.turnActive || signal.activeSubagents > 0) && !shellPrompt;
        if (!hookOwnsActivity && OSC133_COMMAND_START_RE.test(rawText)) {
          setSessionActivity(signal, "running");
        }

        // --- OSC 133;D: shell integration command-finished signal ---
        // When a shell with integration (bash/zsh/PowerShell) emits OSC 133;D,
        // the previous command has finished and the shell prompt has returned.
        // This gives us instant, reliable detection for shell-hosted agents.
        const osc133FinishedMatch = hookOwnsActivity ? null : rawText.match(OSC133_COMMAND_FINISHED_RE);
        if (osc133FinishedMatch) {
          const exitCode = osc133FinishedMatch[1] != null ? Number(osc133FinishedMatch[1]) : 0;
          setSessionActivity(signal, "done", { exitCode });
          log.debug("OSC 133;D detected", {
            sessionId: payload.sessionId,
            busy: signal.busy,
            hasUserInput: signal.hasUserInput,
          });
          // Refresh lastOutputLine before the task-runner intercept: OSC chunks
          // skip the agent branches below that normally update it (see comment at
          // the end of this branch), but the task runner's dropout guard reads
          // lastOutputLine right now to tell "agent idle" from "agent exited to a
          // shell prompt". Without this it would see the pre-exit line and miss
          // the dropout. Only touches freshness on this path; the alert/silence
          // consumers run on non-OSC chunks.
          if (lastLine) signal.lastOutputLine = lastLine;
          // Agent exited back to its host shell? agentLike is otherwise sticky,
          // which would leave the shell without completion alerts forever (the
          // agent branches below swallow everything). OSC 133;D plus an
          // unambiguous shell prompt (PS / drive / $ / # — NOT ❯/›/➜, which
          // agent TUI status lines also use) is reliable evidence the shell
          // owns the terminal again. AGENT_OUTPUT_RE re-promotes on the next
          // agent launch, and getSessionSignal re-promotes panels whose command
          // itself is an agent.
          if (shellPrompt) {
            clearProgramStatus(signal);
            clearAgentTopic(signal);
          }
          if (signal.agentLike && shellPrompt) {
            log.debug("agent session demoted to shell (shell prompt after OSC 133;D)", {
              sessionId: payload.sessionId,
              lastLine,
            });
            signal.turnActive = false;
            signal.pendingAgentFinish = false;
            signal.activeSubagents = 0;
            signal.subagentIds?.clear();
            signal.agentLike = false;
            signal.hookCapable = false;
            signal.completionHookCapable = false;
          }
          // Task runner intercept FIRST — bypass hasUserInput/cooldown guards
          if (late.taskRunner.onAgentIdle(payload.sessionId, "osc133")) {
            log.debug("OSC 133;D: task runner handled idle", { sessionId: payload.sessionId });
            late.cancelPromptTimer(signal);
          } else if (shared.automationRunner?.ownsSession(payload.sessionId) && !signal.completionHookCapable) {
            void shared.automationRunner
              .idle(payload.sessionId, "fallback")
              .catch((error) => late.reportAutomationError(descriptor.workspaceId, error));
            late.cancelPromptTimer(signal);
          } else if (signal.hasUserInput && !signal.agentLike) {
            // OSC 133;D as an alert source is reliable ONLY for real shells
            // (bash / zsh / pwsh / cmd with shell-integration), where the
            // sequence marks a true command-finished boundary. Agent TUIs
            // (Claude Code, Codex, Gemini) emit OSC 133;D multiple times
            // within a single turn — once per UI prompt, tool-permission ask,
            // or status update between tool uses — so treating it as
            // "command finished" produced false-positive "waiting for input"
            // alerts whenever the user briefly looked away mid-turn (the 5s
            // visibility grace expired before the next OSC arrived, then the
            // next OSC fired the alert from the not-visible branch below).
            //
            // For agent sessions, end-of-turn detection flows through hooks
            // (Stop event → classifier → raiseAlert) and the 2-min silence
            // fallback in the agent branches further down. The same long-turn
            // false-positive reasoning the original author already applied to
            // silence detection (see comment in the completion-hook branch below)
            // applies equally to OSC 133;D — extending the guard here closes
            // that gap.
            const now = Date.now();
            const inCooldown = signal.lastAlertAt > 0 && now - signal.lastAlertAt < notifConfig.alertCooldownMs;
            if (signal.busy && !inCooldown) {
              late.cancelPromptTimer(signal);
              if (late.isSessionVisible(payload.sessionId)) {
                log.trace("OSC 133;D: session visible, resetting", { sessionId: payload.sessionId });
                late.resetSessionSignal(payload.sessionId);
              } else if (!isShellAlertAllowed(signal, panel, state)) {
                log.trace("OSC 133;D: shell-only alert suppressed by agentsOnly setting", {
                  sessionId: payload.sessionId,
                });
                late.cancelPromptTimer(signal);
              } else {
                log.debug("OSC 133;D triggering alert", { sessionId: payload.sessionId });
                late.raiseWaitingAlert({
                  sessionId: payload.sessionId,
                  projectId: descriptor.workspaceId,
                  panelId: descriptor.panelId,
                  title: panel?.title || descriptor.panelId,
                  detail: "osc133-finished",
                });
              }
            } else if (inCooldown) {
              log.trace("OSC 133;D: cooldown active, skipping", {
                sessionId: payload.sessionId,
                remainingMs: notifConfig.alertCooldownMs - (now - signal.lastAlertAt),
              });
            }
          }
          // For shells, OSC 133;D is authoritative — the agent branches below
          // are skipped via the `else if` chain. For agents we entered this
          // block too (status update, task-runner intercept, git refresh) but
          // skipped the alert path above; the `else if` chain still skips the
          // agent branches for OSC chunks, which means busy/output tracking
          // misses chunks that contain OSC. That matches pre-existing behavior
          // and is acceptable because the next non-OSC chunk catches up; if
          // that ever turns out to be observable, refactor to run the agent
          // branches independently of OSC.
          // perf-3: schedule a debounced git refresh if this session is in a git workspace
          if (descriptor?.workspaceId) {
            const wsSnapshot = git.getSnapshot?.(descriptor.workspaceId);
            if (wsSnapshot?.available) {
              scheduleGitRefreshFromShell(descriptor.workspaceId);
            }
          }
        } else if (signal.agentLike && signal.completionHookCapable) {
          // --- Agent sessions with proven hooks: trust them exclusively ---
          // Phase 0 § 3.2.d — a session that has fired a completion/waiting hook
          // uses hooks as its ONLY alert source. Silence-based fallback is
          // off — it's the primary source of false positives during long
          // Claude Code turns. OSC 133;D is no longer an alert source for
          // agents either (see guard in the OSC block above), and BEL is only
          // tracked for diagnostics because agent TUIs can emit it while still
          // working.
          const hasBell = rawText.includes("\u0007");

          // Still track busy so task runner sees activity; still update
          // lastOutputLine so any future hook-fallback logic has context.
          if (cleanText.trim()) {
            signal.busy = true;
            signal.outputBursts += 1;
          }
          if (lastLine) {
            signal.lastOutputLine = lastLine;
          }
          signal.lastOutputAt = Date.now();

          if (hasBell) {
            const gate = bellLogGate.allow(`bell:${payload.sessionId}`);
            if (gate.allow)
              log.trace("agent hook-capable bell ignored", {
                sessionId: payload.sessionId,
                suppressed: gate.suppressed,
              });
          }
          // No notification silence timer here. The automation runner independently checks RESULT.md
          // after output goes quiet, so a lost final Stop hook does not leave a finished run active.
        } else if (signal.agentLike) {
          // --- Agent sessions without proven hooks: fallback path ---
          // Either hooks haven't fired yet (first turn) or config is broken.
          // We keep bell + silence detection as safety net.
          const now = Date.now();
          const inCooldown = signal.lastAlertAt > 0 && now - signal.lastAlertAt < notifConfig.alertCooldownMs;
          const hasBell = rawText.includes("\u0007");
          const hooksEnabled = shared.notifyServerHandle != null;

          if (hasBell) {
            const gate = bellLogGate.allow(`bell:${payload.sessionId}`);
            if (gate.allow)
              log.debug("bell character detected in agent session", {
                sessionId: payload.sessionId,
                hooksEnabled,
                suppressed: gate.suppressed,
              });
          }

          // Track output activity regardless of detection mode.
          if (cleanText.trim()) {
            signal.busy = true;
            signal.outputBursts += 1;
          }
          if (lastLine) {
            signal.lastOutputLine = lastLine;
          }

          // Log a one-shot warning if an agent session has been busy for a long
          // time with no hook ever arriving — almost always a config issue.
          // Anchored on lastUserInteractionAt (PTY input, hook-independent):
          // the previous anchor was lastAlertAt, which never gets set now that
          // hook-primary mode raises no fallback alerts — the warning would be
          // dead exactly when it matters (broken hook delivery). The 5-minute
          // threshold keeps it quiet during ordinary long agent turns.
          if (
            signal.busy &&
            !signal.completionHookCapable &&
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            !(signal as any)._hookMissingWarned &&
            signal.lastOutputAt > 0 &&
            Date.now() - signal.lastOutputAt < 30_000 &&
            signal.lastUserInteractionAt > 0 &&
            Date.now() - signal.lastUserInteractionAt > 300_000
          ) {
            log.warn(
              "agent session active >5min since last input with no completion hook event — hook may be misconfigured",
              {
                sessionId: payload.sessionId,
                agentLike: signal.agentLike,
              },
            );
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (signal as any)._hookMissingWarned = true;
          }

          if (hooksEnabled) {
            // --- Hook-primary mode: hooks are the only user-facing alert source ---
            // The 2-min silence timer no longer raises a fallback "waiting"
            // alert. When the user runs with the notify server on, a session
            // whose hooks don't deliver stays silent instead of producing false
            // positives — e.g. Claude Code sitting at an idle prompt while a
            // background agent is still working looked exactly like "waiting
            // for input" to the silence heuristic. Hook delivery problems are
            // visible in hook.log and the one-shot misconfig warning above.
            // Record output time; the self-rescheduling timer checks this lazily
            // instead of cancel+restart on every PTY chunk.
            signal.lastOutputAt = Date.now();

            // Task sessions still need the silence timer: the runner has its
            // own state machine and must get the idle tick even if nothing has
            // been typed into the PTY yet (e.g. task started with no
            // description, waiting for the first idle so we can inject
            // "read TASK.md").
            const isTaskSession = late.taskRunner.getIdleTimeout(payload.sessionId) != null;
            if (
              signal.busy &&
              !inCooldown &&
              (isTaskSession || shared.automationRunner?.ownsSession(payload.sessionId)) &&
              !signal.promptTimer
            ) {
              const sid = payload.sessionId;
              signal.promptTimer = setTimeout(function hookFallbackCheck() {
                const silentFor = Date.now() - (signal.lastOutputAt || 0);
                if (silentFor < HOOK_FALLBACK_SILENCE_MS) {
                  // Output arrived recently — reschedule for the remaining silence window
                  signal.promptTimer = setTimeout(hookFallbackCheck, HOOK_FALLBACK_SILENCE_MS - silentFor);
                  return;
                }
                signal.promptTimer = null;
                // Task workspaces have their own validation (WORK_LOCK, TODO
                // checks) so they don't need the idle-pattern guard.  Claude
                // Code's statusbar line doesn't match AGENT_IDLE_PATTERNS,
                // which would block task detection otherwise.
                if (late.taskRunner.onAgentIdle(sid, "hook-fallback")) {
                  log.info("hook-fallback silence: task runner handled idle", { sessionId: sid });
                } else if (shared.automationRunner?.ownsSession(sid)) {
                  void shared.automationRunner
                    .idle(sid, "fallback")
                    .catch((error) => late.reportAutomationError(descriptor.workspaceId, error));
                }
              }, HOOK_FALLBACK_SILENCE_MS);
            }
          } else {
            // --- No-hook fallback: bell + silence detection (original behavior) ---
            if (hasBell && !inCooldown && signal.hasUserInput) {
              late.cancelPromptTimer(signal);
              if (late.isSessionVisible(payload.sessionId)) {
                log.trace("bell: session visible, resetting", { sessionId: payload.sessionId });
                late.resetSessionSignal(payload.sessionId);
              } else {
                late.raiseWaitingAlert({
                  sessionId: payload.sessionId,
                  projectId: descriptor.workspaceId,
                  panelId: descriptor.panelId,
                  title: panel?.title || descriptor.panelId,
                  detail: "explicit-input",
                });
              }
            } else {
              // Record output time; the self-rescheduling timer checks this lazily
              // instead of cancel+restart on every PTY chunk.
              signal.lastOutputAt = Date.now();

              const hookActive = signal.lastHookAlertAt > 0 && Date.now() - signal.lastHookAlertAt < 60_000;

              // Task sessions bypass hasUserInput — runner needs the idle tick
              // even without prior PTY input (e.g. description-less task waiting
              // for first idle to inject "read TASK.md").
              const providerIdleMs = late.taskRunner.getIdleTimeout(payload.sessionId);
              const isTaskSession = providerIdleMs != null;
              if (
                signal.busy &&
                !inCooldown &&
                (signal.hasUserInput || isTaskSession || shared.automationRunner?.ownsSession(payload.sessionId)) &&
                !hookActive &&
                !signal.promptTimer
              ) {
                // Phase 3 § 3.2.6: adaptive multiplier reduces noise for
                // sessions the user keeps dismissing.
                // For task sessions, use the provider's idleTimeoutMs (e.g. 8s for
                // Codex/Gemini vs the global 20s agentQuietMs).
                const baseQuietMs =
                  providerIdleMs != null
                    ? providerIdleMs
                    : signal.outputBursts >= AGENT_OUTPUT_BURST_THRESHOLD
                      ? notifConfig.agentQuietFastMs
                      : notifConfig.agentQuietMs;
                const quietMs = baseQuietMs * adaptiveMultiplier(payload.sessionId);
                const sid = payload.sessionId;
                signal.promptTimer = setTimeout(function silenceCheck() {
                  const silentFor = Date.now() - (signal.lastOutputAt || 0);
                  if (silentFor < quietMs) {
                    // Output arrived recently — reschedule for the remaining silence window
                    signal.promptTimer = setTimeout(silenceCheck, quietMs - silentFor);
                    return;
                  }
                  signal.promptTimer = null;
                  // Task runner intercept FIRST (same rationale as hook-fallback path)
                  if (late.taskRunner.onAgentIdle(sid, "silence")) {
                    log.info("agent silence: task runner handled idle", { sessionId: sid });
                    return;
                  }
                  if (shared.automationRunner?.ownsSession(sid)) {
                    void shared.automationRunner
                      .idle(sid, "fallback")
                      .catch((error) => late.reportAutomationError(descriptor.workspaceId, error));
                    return;
                  }
                  if (signal.lastOutputLine && !matchesAgentIdle(signal.lastOutputLine)) {
                    log.trace("agent silence expired but last line not idle", {
                      sessionId: sid,
                      lastOutputLine: signal.lastOutputLine,
                    });
                    return;
                  }
                  if (late.isSessionVisible(sid)) {
                    log.trace("agent silence: session visible, resetting", { sessionId: sid });
                    late.resetSessionSignal(sid);
                    return;
                  }
                  if (isInInteractionGrace(signal, notifConfig)) {
                    log.trace("agent silence: user interacted recently, suppressing T3", { sessionId: sid });
                    return;
                  }
                  if (!allowT3ForCommandClass(signal.commandClass)) {
                    log.trace("agent silence: command class suppresses T3", {
                      sessionId: sid,
                      commandClass: signal.commandClass,
                    });
                    return;
                  }
                  if (isT3Disabled(sid)) {
                    log.trace("agent silence: T3 disabled by adaptive suppression", { sessionId: sid });
                    return;
                  }
                  // Phase 3 § 3.2.2: program was animating recently — not idle
                  if (signal.lastAnimationAt > 0 && Date.now() - signal.lastAnimationAt < 2_000) {
                    log.trace("agent silence: animation still active, suppressing T3", { sessionId: sid });
                    return;
                  }
                  log.debug("agent silence timer triggering T3 alert", {
                    sessionId: sid,
                    quietMs,
                    lastOutputLine: signal.lastOutputLine,
                  });
                  raiseAlert({
                    sessionId: sid,
                    projectId: descriptor.workspaceId,
                    panelId: descriptor.panelId,
                    title: panel?.title || descriptor.panelId,
                    kind: "waiting",
                    tier: 3,
                    urgency: "normal",
                    detail: "prompt-returned",
                  });
                }, quietMs);
              }
            }
          }
        } else if (!isShellAlertAllowed(signal, panel, state)) {
          // --- Non-agent shell session, agentsOnly suppresses ---
          // Skip prompt-pattern / WAITING_PATTERNS detection entirely. The user
          // doesn't want shell-completion pings on this panel. Still track
          // busy/output bookkeeping so exit-alert gating works correctly —
          // only alert raising is gated.
          if (cleanText.trim()) {
            signal.busy = true;
            late.cancelPromptTimer(signal);
          }
        } else {
          // --- Non-agent sessions: prompt-pattern detection ---
          // Plan Phase 1 § 4.1: end-of-line anchored WAITING_PATTERNS only.
          // Use the raw lastLine (with case) — patterns are /i anyway, and
          // lowercasing was belt-and-braces that hid nothing useful.
          const explicitWaiting = rawText.includes("\u0007") || matchesWaitingPattern(lastLine);
          const promptLike = matchesPrompt(lastLine);
          const onlyPrompt = promptLike && cleanText.trim() === lastLine.trim();

          if (cleanText.trim() && !onlyPrompt) {
            signal.busy = true;
            late.cancelPromptTimer(signal);
          }

          const now = Date.now();
          const inCooldown = signal.lastAlertAt > 0 && now - signal.lastAlertAt < notifConfig.alertCooldownMs;

          if (explicitWaiting && !inCooldown && signal.hasUserInput) {
            log.debug("explicit waiting pattern detected", { sessionId: payload.sessionId, lastLine });
            late.cancelPromptTimer(signal);
            if (late.isSessionVisible(payload.sessionId)) {
              late.resetSessionSignal(payload.sessionId);
            } else {
              // T2: pattern confirmation, not a silence heuristic.
              raiseAlert({
                sessionId: payload.sessionId,
                projectId: descriptor.workspaceId,
                panelId: descriptor.panelId,
                title: panel?.title || descriptor.panelId,
                kind: "waiting",
                tier: 2,
                urgency: "normal",
                detail: "explicit-input",
              });
            }
          } else if (promptLike && signal.busy && !inCooldown && signal.hasUserInput) {
            log.trace("prompt-like pattern detected, starting quiet timer", {
              sessionId: payload.sessionId,
              promptQuietMs: notifConfig.promptQuietMs,
              lastLine,
            });
            late.cancelPromptTimer(signal);
            const sid = payload.sessionId;
            signal.promptTimer = setTimeout(() => {
              signal.promptTimer = null;
              if (late.isSessionVisible(sid)) {
                log.trace("prompt quiet expired: session visible, resetting", { sessionId: sid });
                late.resetSessionSignal(sid);
                return;
              }
              if (isInInteractionGrace(signal, notifConfig)) {
                log.trace("prompt quiet: user interacted recently, suppressing T3", { sessionId: sid });
                return;
              }
              if (!allowT3ForCommandClass(signal.commandClass)) {
                log.trace("prompt quiet: command class suppresses T3", {
                  sessionId: sid,
                  commandClass: signal.commandClass,
                });
                return;
              }
              if (isT3Disabled(sid)) {
                log.trace("prompt quiet: T3 disabled by adaptive suppression", { sessionId: sid });
                return;
              }
              if (signal.lastAnimationAt > 0 && Date.now() - signal.lastAnimationAt < 2_000) {
                log.trace("prompt quiet: animation still active, suppressing T3", { sessionId: sid });
                return;
              }
              log.debug("prompt quiet timer triggering T3 alert", { sessionId: sid });
              raiseAlert({
                sessionId: sid,
                projectId: descriptor.workspaceId,
                panelId: descriptor.panelId,
                title: panel?.title || descriptor.panelId,
                kind: "waiting",
                tier: 3,
                urgency: "normal",
                detail: "prompt-returned",
              });
            }, notifConfig.promptQuietMs);
          }
        }
      }

      shared.events.emit("terminal:data", payload);
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sessions.on("terminal:exit", (payload: any) => {
      localDevServers.remove(payload.sessionId);
      shared.liveConversations.delete(payload.sessionId);
      if (isSshMcpSessionId(payload.sessionId)) return;
      if (isSshTestSessionId(payload.sessionId)) {
        shared.events.emit("terminal:exit", payload);
        shared.sshTestSessions.delete(payload.sessionId);
        return;
      }
      if (isSshKeyTransferSessionId(payload.sessionId)) {
        shared.events.emit("terminal:exit", payload);
        return;
      }
      log.debug("terminal:exit", {
        sessionId: payload.sessionId,
        exitCode: payload.exitCode,
        intentional: payload.intentional,
      });
      // Notify task runner of session exit
      late.taskRunner.onSessionExit(payload.sessionId, payload.intentional === true);
      const automationOwnedSession = shared.automationRunner?.ownsSession(payload.sessionId) === true;
      if (
        automationOwnedSession &&
        !(payload.intentional === true && shared.automationRestartingSessions.has(payload.sessionId))
      ) {
        const owner = parseSessionId(payload.sessionId)?.workspaceId || "";
        void shared
          .automationRunner!.exit(
            payload.sessionId,
            typeof payload.exitCode === "number" ? payload.exitCode : undefined,
          )
          .catch((error) => late.reportAutomationError(owner, error));
      }
      const descriptor = parseSessionId(payload.sessionId);
      const state = getState();
      const project = descriptor ? (findWorkspace(state, descriptor.workspaceId) as WorkspaceState | null) : null;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const panel = (project as any)?.panels?.find((item: any) => item.id === descriptor?.panelId) || null;
      const signal = descriptor ? late.sessionSignals.get(payload.sessionId) : null;
      // Phase 2 § 3.2.4: exit alerts suppressed for shell class — shells exit
      // when the user types `exit` themselves; alerting is noise.
      const classAllowsExit = allowExitAlertForCommandClass(signal?.commandClass || "");
      const shouldRaiseAlert =
        !payload.intentional &&
        !automationOwnedSession &&
        descriptor &&
        late.shouldTrackProjectAlert(project, panel) &&
        signal?.hasUserInput &&
        !late.isSessionVisible(payload.sessionId) &&
        classAllowsExit &&
        isShellAlertAllowed(signal, panel, state);
      if (shouldRaiseAlert) {
        raiseAlert({
          projectId: descriptor.workspaceId,
          panelId: descriptor.panelId,
          sessionId: payload.sessionId,
          title: panel?.title || descriptor.panelId,
          exitCode: payload.exitCode,
          kind: "completed",
          tier: 1,
          urgency: "normal",
          detail: `exit:${signal?.commandClass || "shell"}`,
        });
      }
      clearActivityFade(payload.sessionId);
      retireSession(payload.sessionId);
      // Keep replay after an UNEXPECTED exit so a client that connects afterwards
      // can still see why the process died. Only an intentional exit (a restart)
      // clears it — and clearTerminalReplay keeps the sequence counter so the new
      // generation's frames can't be mistaken for duplicates. Destroying the
      // session/panel drops the buffer via destroyTerminalReplay elsewhere.
      if (payload.intentional) {
        clearTerminalReplay(payload.sessionId);
      } else {
        // Fold the exit notice INTO the replay so it survives a later
        // subscribe/replay (which resets the xterm buffer). Without this the
        // renderer's live-synthesized "[process exited]" line is wiped by the next
        // term.reset() and a crashed background pane looks alive again. Text and
        // format must match the renderer's handleTerminalExit banner.
        // The modes the dead program left on are turned off first, as the renderer does (PROGRAM_MODES_OFF).
        appendTerminalReplay(
          String(payload.sessionId || ""),
          `${PROGRAM_MODES_OFF}\r\n[process exited with code ${payload.exitCode}]\r\n`,
        );
      }
      shared.lastRateLimitAlertAt.delete(payload.sessionId);
      clearRateLimitSuspicion(payload.sessionId);
      shared.events.emit("terminal:exit", payload);
      broadcastState();
    });
  }

  function clearTracking(): void {
    shared.codexTerminalNotifications.clear();
    terminalTitles.clear();
  }

  return {
    clearActivityFade,
    clearRateLimitSuspicion,
    clearProgramStatus,
    setSessionActivity,
    subscribe,
    clearTracking,
    api: {
      async listLocalDevServers(windowId: string) {
        const profileId = getWindowProfileId(windowId);
        if (!profileId) return [];
        return localDevServers.list((id) => {
          const session = sessions.sessions.get(id);
          if (!session?.processHandle || session.status !== "running" || getWindowProfileId(windowId) !== profileId)
            return null;
          const ws = getState().workspaces.find((item) => item.id === session.workspaceId);
          if (!ws || ws.sandboxEnabled || (ws.profileId || "default") !== profileId) return null;
          const panel = ws.panels.find((item) => item.id === session.panelId);
          return panel ? { workspaceId: ws.id, title: panel.title || "Terminal" } : null;
        });
      },
    },
  };
}
