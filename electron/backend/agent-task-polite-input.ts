import { getProvider } from "./providers/provider-registry.js";
import type { CompanionRole } from "../shared/types/task.js";
import { formatWorkspaceDisplayName } from "../shared/workspace-display.js";
import {
  log,
  COMPANION_ROLE_DISPLAY_NAMES,
  DIALOG_IDLE_SOURCES,
  RUNNER_OWNED_TURN_STATES,
  DIALOG_CLOSING_IDLE_SOURCES,
  TURN_END_IDLE_SOURCES,
  foldTerminalInput,
  sessionIdFor,
} from "./agent-task-runner-support.js";
import type {
  RuntimeTaskState,
  TaskWorkspaceState,
  TaskOperationContext,
  PoliteWaitReason,
  SessionUserActivity,
  InjectionStrategy,
} from "./agent-task-runner-support.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";

/**
 * Run a user action whose runner writes may have to wait for the user. It
 * answers with its own result when that comes quickly; once a write waits,
 * it answers "accepted" and the rest goes on in the background, where a
 * failure is still logged and raised as a task alert.
 */
export async function _runUserAction(
  this: AgentTaskRunner,
  workspaceId: string,
  label: string,
  action: Promise<boolean>,
  lateFailure: (_state: string) => string,
): Promise<boolean> {
  const settled = action.then(
    (ok) => ({ ok, err: null as unknown }),
    (err: unknown) => ({ ok: false, err }),
  );
  const outcome = await this._awaitUnlessUserDefers(workspaceId, settled);
  if (outcome.done) {
    if (outcome.value.err) throw outcome.value.err;
    return outcome.value.ok;
  }
  log.info(`${label}: continuing in the background — a write waits for the user in the panel`, { workspaceId });
  void settled.then(({ ok, err }) => {
    if (ok) return;
    // The user's action already answered "accepted": a failure now must
    // still reach them, not only the log (CLAUDE.md, failed user actions).
    const workspace = this._findTaskWorkspace(workspaceId);
    log.error(`${label}: did not complete in the background`, {
      workspaceId,
      state: workspace?.task.state ?? null,
      err: err === null ? null : ((err as Error)?.message ?? String(err)),
    });
    if (!workspace) return;
    const message = lateFailure(workspace.task.state);
    void this._logTaskEvent(workspace, "user-action-failed", message);
    this._raiseTaskAlert(workspace, "failed", message);
    this._broadcastState!();
  });
  return true;
}

export function _activityFor(this: AgentTaskRunner, sessionId: string): SessionUserActivity {
  let activity = this._sessionActivity.get(sessionId);
  if (!activity) {
    activity = {
      lastInputAt: 0,
      pending: false,
      lastChar: "",
      turnActive: false,
      userTurn: false,
      turnStartedAt: 0,
      uiState: "prompt",
      escRun: 0,
      sawPromptSubmit: false,
      lastRunnerSubmitAt: 0,
      lastPromptSubmitAt: 0,
      clearGeneration: null,
      clearedAt: 0,
    };
    this._sessionActivity.set(sessionId, activity);
  }
  return activity;
}

/** A dialog or an uncertain screen appeared — no Enter may follow (see the rule). */
export function _screenNotAtPrompt(this: AgentTaskRunner, sessionId: string): boolean {
  return (this._sessionActivity.get(sessionId)?.uiState ?? "prompt") !== "prompt";
}

/** Which provider a session runs, for "does its UserPromptSubmit hook work?" — null when unknown. */
export function _promptSubmitProviderKey(this: AgentTaskRunner, sessionId: string): string | null {
  const binding = this._resolveTaskBinding(sessionId);
  if (!binding || binding.task.mode === "attached") return null;
  const config = binding.role === "worker" ? binding.task.workerProviderConfig : binding.task.judgeProviderConfig;
  return config?.providerId || "claude";
}

/** UserPromptSubmit is known to reach the runner for this session (or its provider). */
export function _reportsPromptSubmit(this: AgentTaskRunner, sessionId: string): boolean {
  if (this._sessionActivity.get(sessionId)?.sawPromptSubmit) return true;
  const providerKey = this._promptSubmitProviderKey(sessionId);
  return !!providerKey && this._promptSubmitProviders.has(providerKey);
}

/** The operation is stale only because a session was replaced (respawn, exit). */
export function _onlySessionsChanged(
  this: AgentTaskRunner,
  operation: TaskOperationContext,
  expectedStates?: ReadonlySet<string>,
): boolean {
  const failures = this._staleTaskOperationChecks(
    operation,
    this._findTaskWorkspace(operation.workspaceId),
    expectedStates,
  );
  return failures.length > 0 && failures.every((failure) => failure.check === "sessionIncarnation");
}

export function _userTypedSince(this: AgentTaskRunner, sessionId: string, mark: number): boolean {
  const lastInputAt = this._sessionActivity.get(sessionId)?.lastInputAt ?? 0;
  return lastInputAt > mark;
}

/** The user typed into this session after the runner's last write to it — an
 * idle that follows may answer them, not us, so it must not spend a nudge. */
export function _userInterjected(this: AgentTaskRunner, sessionId: string): boolean {
  const activity = this._sessionActivity.get(sessionId);
  return !!activity && activity.lastInputAt > activity.lastRunnerSubmitAt;
}

export function _noteRunnerSubmit(this: AgentTaskRunner, sessionId: string, startsTurn: boolean): void {
  const activity = this._activityFor(sessionId);
  const now = Date.now();
  activity.lastRunnerSubmitAt = now;
  activity.pending = false;
  activity.lastChar = "\r";
  activity.escRun = 0; // our keys came between: an Esc after them starts a new run
  // A slash command (/clear) is handled by the CLI itself: no agent turn, no Stop.
  if (startsTurn) {
    activity.turnActive = true;
    activity.userTurn = false;
    activity.turnStartedAt = now;
  }
}

/** The agent's current turn is over: its idle signal arrived, or it has shown
 * no busy output for TURN_QUIET_FALLBACK_MS (a turn the user interrupted ends
 * without a Stop hook; providers without hooks only ever end this way). */
export function _agentTurnEnded(
  this: AgentTaskRunner,
  sessionId: string,
  activity: SessionUserActivity,
  now: number,
): boolean {
  if (!activity.turnActive) return true;
  // A dialog is silent: "no output for 30 s" proves nothing then — only the
  // agent's own signals end that turn.
  if (activity.uiState !== "prompt") return false;
  return (
    now - activity.turnStartedAt >= this.limits.TURN_QUIET_FALLBACK_MS && !(this._isSessionBusy?.(sessionId) ?? false)
  );
}

/**
 * What the runner's next write into `sessionId` has to wait for, if anything.
 *
 * THE RULE: the runner never answers, accepts, selects or confirms anything
 * on the user's behalf. Every key it sends — its own text, the Enter after
 * it, an Enter for text the user left behind, a key that dismisses a
 * rate-limit dialog — lands on whatever the agent shows. So while a dialog
 * is up, or the screen is uncertain (two Escs in a row: a selector may have
 * opened), nothing is written at all. The wait ends only on a positive
 * signal that the agent is at its prompt (see _noteAgentSignal /
 * _recordUserInput; for an uncertain screen only a submitted prompt) or —
 * for an uncertain screen, never for a dialog — the user's own word for it,
 * a Continue / Resend / Start on the dashboard (_takeUserWordForScreens). It is never given up, warns every
 * POLITE_WAIT_WARN_MS (the first time also on the task's dashboard, see
 * _reportLongPoliteWait), and Pause / Stop / Reset end it at once.
 *
 * The single exception, by design: Claude Code's rate-limit menu, which the
 * runner answers with Enter to take its default choice, "wait for the limit
 * to reset" (_pressDialogEnter). The runner sees that menu in the output —
 * no dialog hook reports it — and a task left on it would never resume.
 */
export function _politeWaitReason(
  this: AgentTaskRunner,
  sessionId: string,
  { quietOnly = false }: { quietOnly?: boolean } = {},
): PoliteWaitReason | null {
  const activity = this._sessionActivity.get(sessionId);
  if (!activity) return null;
  if (activity.uiState === "dialog") return "dialog-open";
  if (activity.uiState === "uncertain") return "ui-uncertain";
  if (activity.lastInputAt === 0) return null; // the user never typed here
  const now = Date.now();
  if (now - activity.lastInputAt < this.limits.USER_QUIET_MS) return "user-typing";
  if (quietOnly) return null;
  if (activity.pending) {
    if (!this._agentTurnEnded(sessionId, activity, now)) return "agent-turn";
    return "submit-pending";
  }
  if (activity.turnActive && activity.userTurn && !this._agentTurnEnded(sessionId, activity, now)) {
    return "agent-answer";
  }
  return null;
}

/** The prompt of an injection whose /clear the user talked over gets a fresh /clear first. */
export function _needsReclear(this: AgentTaskRunner, sessionId: string, generation: AbortController): boolean {
  const activity = this._sessionActivity.get(sessionId);
  return !!activity && activity.clearGeneration === generation && activity.lastInputAt > activity.clearedAt;
}

export function _runnerWriteNeedsPreparation(
  this: AgentTaskRunner,
  sessionId: string,
  generation: AbortController,
  reclear: boolean,
): boolean {
  return this._politeWaitReason(sessionId) !== null || (reclear && this._needsReclear(sessionId, generation));
}

/** (a)–(c) above, plus the repeated /clear. False when the injection stopped being current. */
export async function _prepareRunnerWrite(
  this: AgentTaskRunner,
  sessionId: string,
  generation: AbortController,
  strategy: InjectionStrategy,
  signal: AbortSignal,
  reclear: boolean,
): Promise<boolean> {
  for (;;) {
    if (!(await this._awaitPoliteWindow(sessionId, generation))) return false;
    if (!reclear || !this._needsReclear(sessionId, generation)) return true;
    log.info("task injection: the user talked to the agent after the runner's /clear — clearing again", {
      sessionId,
      ...this._politeLogContext(sessionId),
    });
    const outcome = await this._deliverRunnerText(sessionId, "/clear", strategy, generation, signal, false);
    if (outcome === "stopped") return false;
    if (outcome === "submitted") {
      this._activityFor(sessionId).clearedAt = Date.now();
      if (strategy.clearSettleMs > 0) {
        if (!(await this._waitForInjectionDelay(sessionId, generation, strategy.clearSettleMs))) return false;
      }
    }
  }
}

/**
 * Wait until the runner may write into `sessionId` (steps a–c). Resolves true
 * at once when nothing is in the way; false as soon as the injection stops
 * being current (Pause, Stop, Reset, completion, a retired session).
 * `quietOnly` is for a key that answers an on-screen dialog: it needs only
 * the user's hands off the keyboard, not an idle agent.
 */
export async function _awaitPoliteWindow(
  this: AgentTaskRunner,
  sessionId: string,
  controller: AbortController,
  { quietOnly = false }: { quietOnly?: boolean } = {},
): Promise<boolean> {
  this._politeWaits.set(sessionId, (this._politeWaits.get(sessionId) ?? 0) + 1);
  try {
    return await this._politeWaitLoop(sessionId, controller, quietOnly);
  } finally {
    const remaining = (this._politeWaits.get(sessionId) ?? 1) - 1;
    if (remaining > 0) this._politeWaits.set(sessionId, remaining);
    else this._politeWaits.delete(sessionId);
  }
}

export async function _politeWaitLoop(
  this: AgentTaskRunner,
  sessionId: string,
  controller: AbortController,
  quietOnly: boolean,
): Promise<boolean> {
  const startedAt = Date.now();
  let deferredFor: PoliteWaitReason | null = null;
  let nextWarnAt = this.limits.POLITE_WAIT_WARN_MS;
  for (;;) {
    if (!this._isCurrentInjection(sessionId, controller)) return false;
    const reason = this._politeWaitReason(sessionId, { quietOnly });
    if (reason === null) {
      if (deferredFor) {
        log.info("task injection resumed: the user left the session", {
          sessionId,
          waitedMs: Date.now() - startedAt,
          ...this._politeLogContext(sessionId),
        });
      }
      return true;
    }
    if (reason === "submit-pending") {
      this._submitPendingInputForUser(sessionId, controller, Date.now() - startedAt);
      continue;
    }
    if (reason !== deferredFor) {
      log.info("task injection deferred: the user is active in the session", {
        sessionId,
        waitingFor: reason,
        ...this._politeLogContext(sessionId),
      });
      if (deferredFor === null) this._releaseUserActionWaiters(sessionId);
      deferredFor = reason;
    }
    const waitedMs = Date.now() - startedAt;
    if (waitedMs >= nextWarnAt) {
      log.warn("task injection still waiting for the user", {
        sessionId,
        waitingFor: reason,
        waitedMs,
        ...this._politeLogContext(sessionId),
      });
      if (nextWarnAt === this.limits.POLITE_WAIT_WARN_MS) this._reportLongPoliteWait(sessionId, reason);
      nextWarnAt += this.limits.POLITE_WAIT_WARN_MS;
    }
    const activity = this._activityFor(sessionId);
    const delay =
      reason === "user-typing"
        ? this.limits.USER_QUIET_MS - (Date.now() - activity.lastInputAt)
        : this.limits.POLITE_POLL_MS;
    if (!(await this._waitForInjectionDelay(sessionId, controller, Math.max(1, delay)))) return false;
  }
}

/**
 * A runner write has waited POLITE_WAIT_WARN_MS: say so where the user looks,
 * not only in strideterm.log — the task's Activity log says what it waits for
 * and what ends the wait, and when only the user can end it (a dialog, a
 * possible selector) an alert points at the panel.
 */
export function _reportLongPoliteWait(this: AgentTaskRunner, sessionId: string, reason: PoliteWaitReason): void {
  log.info("task injection: told the user about a long wait", {
    sessionId,
    waitingFor: reason,
    ...this._politeLogContext(sessionId),
  });
  this._tellUserTaskWaits(sessionId, reason);
}

/**
 * Tell the user that the task waits on them in a panel: the task's Activity
 * log says what for and what ends the wait, and when only they can end it
 * (a dialog, a possible selector) an urgent alert points at the panel.
 */
export function _tellUserTaskWaits(this: AgentTaskRunner, sessionId: string, reason: PoliteWaitReason): void {
  const binding = this._resolveTaskBinding(sessionId);
  if (!binding) return;
  const { workspace, task, role } = binding;
  const where = this._panelPhrase(task, role);
  const resend = this._resendButtonLabel(task, role);
  let message: string;
  switch (reason) {
    case "dialog-open":
      message = `The task is waiting for you: a dialog is open in ${where}, and the runner never answers one for you. Answer it there and the task goes on.`;
      break;
    case "ui-uncertain":
      message = `The task is waiting for you: Esc was pressed twice in ${where}, which may have opened a selector, so the runner types nothing into it. Close it there, then press ${resend} on the dashboard (or send a message in that panel) and the task goes on.`;
      break;
    case "user-typing":
      message = `The task's next step for ${where} waits while you type there — it goes in once you leave the panel alone for ${this.limits.USER_QUIET_MS / 1000} s.`;
      break;
    case "agent-turn":
      message = `The task's next step for ${where} waits for the agent's current turn there to end; then the text you left in its composer is sent for you, and the task goes on.`;
      break;
    default:
      message = `The task's next step for ${where} waits until the agent there has answered your message.`;
  }
  void this._logTaskEvent(workspace, "waiting-for-user", message);
  if (reason === "dialog-open" || reason === "ui-uncertain") {
    this._raiseAlert?.({
      projectId: workspace.id,
      panelId: role === "worker" ? task.workerPanelId : task.judgePanelId,
      sessionId,
      title: formatWorkspaceDisplayName(workspace),
      kind: "waiting",
      tier: 1,
      // A task stalled on the user: urgent, like a failed task (a normal
      // "waiting" alert is suppressed while the runner owns the turn).
      urgency: "urgent",
      detail: `task-waiting: ${message}`,
    });
  }
  this._broadcastState?.();
}

/**
 * Mirrors the task-panel rule in runtime-attention.ts raiseAlert: a
 * normal-urgency question from the Worker or Judge panel of a task
 * workspace is not shown while the runner owns the turn. An attached
 * task's Primary lives in an ordinary workspace, which the rule never
 * covers.
 */
export function _runtimeHoldsBackQuestions(
  this: AgentTaskRunner,
  task: RuntimeTaskState,
  role: "worker" | "judge",
): boolean {
  if (task.mode === "attached" && role === "worker") return false;
  return RUNNER_OWNED_TURN_STATES.has(task.state);
}

/** The panel of a role, as the user knows it: "the Worker panel", "the Primary conversation"… */
export function _panelPhrase(this: AgentTaskRunner, task: RuntimeTaskState, role: "worker" | "judge"): string {
  if (task.mode === "attached") {
    return role === "worker"
      ? "the Primary conversation"
      : `the ${COMPANION_ROLE_DISPLAY_NAMES[task.companionRole as CompanionRole]} panel`;
  }
  return role === "worker" ? "the Worker panel" : "the Judge panel";
}

/** The dashboard's Resend button for a role, as TaskDashboardPane labels it. */
export function _resendButtonLabel(this: AgentTaskRunner, task: RuntimeTaskState, role: "worker" | "judge"): string {
  if (task.mode === "attached") {
    return role === "worker" ? "↻ Primary" : `↻ ${COMPANION_ROLE_DISPLAY_NAMES[task.companionRole as CompanionRole]}`;
  }
  return role === "worker" ? "↻ Worker" : "↻ Judge";
}

/** Step (b): press Enter on the text the user left behind — their message, sent for them. */
export function _submitPendingInputForUser(
  this: AgentTaskRunner,
  sessionId: string,
  controller: AbortController,
  waitedMs: number,
): void {
  const activity = this._activityFor(sessionId);
  log.info("task injection: submitted the user's pending input for them", {
    sessionId,
    waitedMs,
    ...this._politeLogContext(sessionId),
  });
  this._writeToSession!(sessionId, "\r", controller.signal);
  const now = Date.now();
  activity.pending = false;
  activity.lastChar = "\r";
  activity.escRun = 0;
  activity.turnActive = true;
  activity.userTurn = true;
  activity.turnStartedAt = now;
}

/** Ids, states and timings for the polite-injection log lines — never typed or prompt text. */
export function _politeLogContext(this: AgentTaskRunner, sessionId: string): Record<string, unknown> {
  const binding = this._resolveTaskBinding(sessionId);
  const activity = this._sessionActivity.get(sessionId);
  const now = Date.now();
  return {
    workspaceId: binding?.workspace.id ?? null,
    taskId: binding?.task.taskId ?? null,
    role: binding?.role ?? null,
    state: binding?.task.state ?? null,
    msSinceUserInput: activity?.lastInputAt ? now - activity.lastInputAt : null,
    pendingInput: activity?.pending ?? false,
    turnActive: activity?.turnActive ?? false,
    userTurn: activity?.userTurn ?? false,
    uiState: activity?.uiState ?? "prompt",
  };
}

// The runner already knows which gestures confirm a dialog or selector.
// Report that transition so the inbox never has to guess from raw input.
export function _markPromptReady(this: AgentTaskRunner, sessionId: string, activity: SessionUserActivity): void {
  if (activity.uiState === "prompt") return;
  activity.uiState = "prompt";
  const binding = this._resolveTaskBinding(sessionId);
  if (binding) this._onTaskWaitResolved?.(binding.workspace.id, sessionId);
}

/** Real keystrokes or a paste the user sent into a task session (see onUserInput). */
export function _recordUserInput(this: AgentTaskRunner, sessionId: string, data: string | Buffer | undefined): void {
  const activity = this._activityFor(sessionId);
  activity.lastInputAt = Date.now();
  const text = data === undefined ? undefined : typeof data === "string" ? data : data.toString("binary");
  if (text === undefined) {
    // No bytes to look at: assume they typed something.
    activity.pending = true;
    return;
  }
  const folded = foldTerminalInput(
    { pending: activity.pending, lastChar: activity.lastChar, escRun: activity.escRun },
    text,
  );
  const uiBefore = activity.uiState;
  activity.pending = folded.pending;
  activity.lastChar = folded.lastChar;
  activity.escRun = folded.escRun;
  if (folded.interrupted) {
    // An interrupted turn ends without a Stop hook.
    //
    // Known limitation: Claude Code may put the message whose turn an Esc
    // interrupted back into its composer. The runner sees only the keys,
    // not the screen, so that text is invisible to it: the runner's next
    // write (after the usual quiet) is appended to it and both go in as one
    // message. No agent signal reports a restored composer.
    activity.turnActive = false;
    activity.userTurn = false;
  }
  if (folded.doubleEscaped) {
    // Two Escs in a row may have opened a selector (Claude's rewind picker,
    // Codex's backtrack). Only the agent — or the user's own word — can say
    // it did not (see the rule).
    activity.uiState = "uncertain";
  } else if (folded.dismissed && uiBefore === "dialog") {
    // A single Esc or Ctrl+C rejects the dialog and leaves the agent at its
    // prompt; neither opens anything. (A single Esc on an uncertain screen
    // settles nothing: in Codex's backtrack it steps further back.)
    this._markPromptReady(sessionId, activity);
  } else if (folded.entered && uiBefore === "dialog") {
    // Enter answered the dialog — the user's own answer. The agent carries
    // on with the turn, which still has to end before the runner writes.
    this._markPromptReady(sessionId, activity);
    return;
  }
  if (folded.submitted) {
    // The user sent text from where they were. For an agent that reports
    // nothing back (no hooks) that is the only proof there is that the
    // screen was a prompt; one with hooks confirms it with UserPromptSubmit.
    if (uiBefore === "uncertain" && !(this._isSessionHookCapable?.(sessionId) ?? false)) {
      this._markPromptReady(sessionId, activity);
    }
    activity.turnActive = true;
    activity.userTurn = true;
    activity.turnStartedAt = activity.lastInputAt;
  }
}

/** Turn and dialog bookkeeping from the idle / hook signals the runner already receives. */
export function _noteAgentSignal(this: AgentTaskRunner, sessionId: string, source: string): void {
  if (DIALOG_IDLE_SOURCES.has(source)) {
    // Recorded even for a session the user never typed in: the runner's own
    // next write must not land in the dialog either.
    this._activityFor(sessionId).uiState = "dialog";
    return;
  }
  const activity = this._sessionActivity.get(sessionId);
  if (!activity) return;
  // A turn end the agent itself reports (Stop, idle_prompt, a shell prompt)
  // closes a dialog; the runtime's silence timers do not — a dialog left
  // open is silent too. Neither settles an uncertain screen: nothing proves
  // an agent says nothing while its selector is open (Claude's rewind
  // picker, Codex's backtrack), and an Enter there picks an old message.
  // Only UserPromptSubmit or the user's own word does (onUserPromptSubmit,
  // _recordUserInput, _takeUserWordForScreens).
  if (DIALOG_CLOSING_IDLE_SOURCES.has(source) && activity.uiState === "dialog")
    this._markPromptReady(sessionId, activity);
  if (!TURN_END_IDLE_SOURCES.has(source) || activity.uiState === "dialog") return;
  activity.turnActive = false;
  activity.userTurn = false;
}

/**
 * A user action on the task (Pause, Stop, Reset, Continue) forgets the turn
 * the runner believed was running — a lost Stop must not hold the next write
 * back for ever. Never what is on the screen or in the composer: a dialog
 * still open after Continue is still the user's to answer (see the rule).
 */
export function _forgetUserActivity(this: AgentTaskRunner, workspace: TaskWorkspaceState): void {
  for (const sessionId of [sessionIdFor(workspace, "worker"), sessionIdFor(workspace, "judge")]) {
    const activity = this._sessionActivity.get(sessionId);
    if (!activity) continue;
    activity.turnActive = false;
    activity.userTurn = false;
    activity.turnStartedAt = 0;
  }
}

/**
 * An explicit dashboard action (Continue, Resend, Start) is the user's word
 * that these panels are at their prompt — it settles an uncertain screen
 * (two Escs: maybe a selector), which no agent signal may ever settle for an
 * agent that reports nothing back. Never a dialog: one the agent reported
 * is still waiting for the user's answer in the panel (see the rule).
 */
export function _takeUserWordForScreens(
  this: AgentTaskRunner,
  workspace: TaskWorkspaceState,
  roles: Array<"worker" | "judge">,
  action: string,
): boolean {
  let settled = false;
  for (const role of roles) {
    const sessionId = sessionIdFor(workspace, role);
    const activity = this._sessionActivity.get(sessionId);
    if (!activity || activity.uiState !== "uncertain") continue;
    this._markPromptReady(sessionId, activity);
    activity.escRun = 0;
    settled = true;
    log.info("task injection: the user's dashboard action vouches the panel is at its prompt", {
      sessionId,
      action,
      ...this._politeLogContext(sessionId),
    });
  }
  return settled;
}

/**
 * Resolve the injection strategy for a given panel session: look up the
 * provider config by panel id and return its style + timings. Falls back
 * to sensible defaults for ad-hoc injections or unknown providers.
 */
export function _resolveInjectionStrategy(
  this: AgentTaskRunner,
  sessionId: string,
  workspace: TaskWorkspaceState | null,
): InjectionStrategy {
  const fallback: InjectionStrategy = { style: "paste", submitDelayMs: 200, typingGapMs: 8, clearSettleMs: 800 };
  if (!workspace?.task) return fallback;
  const panelId = sessionId.split(":").slice(1).join(":");
  let providerConfig: { providerId: string } | null = null;
  if (panelId === workspace.task.workerPanelId) providerConfig = workspace.task.workerProviderConfig;
  else if (panelId === workspace.task.judgePanelId) providerConfig = workspace.task.judgeProviderConfig;
  if (!providerConfig?.providerId) return fallback;
  try {
    const provider = getProvider(providerConfig.providerId);
    return {
      style: provider.promptInjectionStyle ?? fallback.style,
      submitDelayMs: provider.promptSubmitDelayMs ?? fallback.submitDelayMs,
      typingGapMs: provider.promptTypingGapMs ?? fallback.typingGapMs,
      clearSettleMs: provider.clearCommandSettleMs ?? fallback.clearSettleMs,
    };
  } catch {
    return fallback;
  }
}
