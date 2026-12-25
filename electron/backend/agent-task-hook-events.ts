import type { RateLimitMatch } from "./runtime-utils.js";
import { buildInitialWorkerPrompt } from "./agent-task-prompts.js";
import type { CompanionRole } from "../shared/types/task.js";
import {
  log,
  COMPANION_ROLE_DISPLAY_NAMES,
  DIALOG_IDLE_SOURCES,
  RUNNER_OWNED_TURN_STATES,
  sessionIdFor,
} from "./agent-task-runner-support.js";
import type { TaskWorkspaceState } from "./agent-task-runner-support.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";

// ---------------------------------------------------------------------------
// Idle detection entry point — called from runtime.js
// ---------------------------------------------------------------------------

/**
 * Called when an agent session goes idle (hook, OSC 133, or silence fallback).
 * Returns true if this session belongs to a task workspace and was handled.
 */
export function onAgentIdle(this: AgentTaskRunner, sessionId: string, source = "unknown"): boolean {
  const binding = this._resolveTaskBinding(sessionId);
  if (!binding) {
    log.trace("onAgentIdle: not a task workspace", { sessionId });
    return false;
  }
  const { workspace, task, role } = binding;
  const workspaceId = workspace.id;
  const isWorker = role === "worker";
  const isJudge = role === "judge";
  // Before any state branch: the turn ended whatever the task does with it.
  this._noteAgentSignal(sessionId, source);
  // A dialog is the agent asking the user something in the middle of its
  // turn — not an idle. Nothing here may treat it as one: no nudge (Claude
  // delivers a message typed mid-turn into the running turn), no evaluation,
  // no round. Not consumed either, so the runtime raises the user's own
  // alert for it — in a task panel nothing else would tell them.
  if (DIALOG_IDLE_SOURCES.has(source)) {
    // Permissions and manual quota resumes are urgent, so the runtime alert
    // reaches the user. Any other dialog (an MCP elicitation, a session
    // needing input) is a normal-urgency question, which raiseAlert in
    // runtime-attention.ts holds back while the runner owns the turn — and
    // with no runner write waiting, no long-wait warning would follow
    // either. Then the task tells the user itself, at once.
    const runtimeHoldsBack =
      source !== "hook:permission_prompt" &&
      source !== "hook:quota_auto_resume_stale" &&
      this._runtimeHoldsBackQuestions(task, role);
    log.info("onAgentIdle: a dialog waits for the user in a task panel — not the task's idle", {
      sessionId,
      source,
      workspaceId,
      role,
      taskState: task.state,
      runnerAlerts: runtimeHoldsBack,
    });
    if (runtimeHoldsBack) this._tellUserTaskWaits(sessionId, "dialog-open");
    return false;
  }
  // A runner write is still waiting for the user here, so this idle ends a
  // turn of theirs (or one from before it) — not the agent's answer to the
  // write the task is waiting on. Driving the task with it would start an
  // evaluation, a nudge or the same prompt again ahead of that write.
  if ((this._politeWaits.get(sessionId) ?? 0) > 0) {
    log.debug("onAgentIdle: a runner write waits for the user in this session — not the task's idle", {
      sessionId,
      source,
      ...this._politeLogContext(sessionId),
    });
    return true;
  }
  log.debug("onAgentIdle: task workspace found", {
    sessionId,
    workspaceId,
    role,
    taskState: task.state,
    workerPanelId: task.workerPanelId,
    judgePanelId: task.judgePanelId,
    promptSent: task.promptSent,
    currentRound: task.currentRound,
  });

  // Attached (Companion loop) tasks have a materially different lifecycle
  // (no built-in project checks, a Companion-specific verdict schema,
  // externally-owned Primary session) — dispatch entirely to the
  // attached-mode handler so every branch below stays byte-for-byte
  // unchanged for standard tasks.
  if (task.mode === "attached") {
    return this._onAttachedAgentIdle(workspace, role, sessionId, source);
  }

  // Paused: user might be hands-on (reviewing, resuming, asking questions
  // in the worker/judge panel). Fall through so they can be alerted.
  // See plan § 3.2.d rule 4.
  if (task.state === "paused") {
    log.debug("onAgentIdle: paused task, falling through to user pipeline", { sessionId, taskState: task.state });
    return false;
  }

  // Rate-limit hold: if the worker hit its quota and we're waiting for the
  // reset, don't try to evaluate or re-prompt — the worker can't act yet.
  // The scheduled timer in _scheduleRateLimitResume nudges it when the
  // window expires; if the marker is stale, clear it and proceed normally.
  //
  // Safety net: if the worker actually finished while the hold was set
  // (false-positive rate-limit detection that was confirmed by the silence
  // window — e.g. agent fell quiet right after emitting a code mention of
  // "rate-limited"), the WORK_LOCK file is gone. Schedule an async check;
  // if WORK_LOCK is missing, override the hold and run evaluation so the
  // judge can finally see the finished work. Without this, a misfire
  // silently blocks the judge from ever running.
  if (task.rateLimitedUntil) {
    const until = Date.parse(task.rateLimitedUntil);
    if (Number.isFinite(until) && until > Date.now()) {
      log.debug("onAgentIdle: worker is rate-limited, suppressing", {
        sessionId,
        rateLimitedUntil: task.rateLimitedUntil,
      });
      this._scheduleWorkLockOverrideCheck(workspaceId, sessionId);
      return true;
    }
    task.rateLimitedUntil = null;
  }

  if (isWorker && task.state === "running") {
    // First idle after start: agent is ready — send the task prompt
    // (like codex-runner's send_keys after detecting idle)
    if (!task.promptSent) {
      // After a shower, use the resume prompt (with handoff context); otherwise initial prompt
      const isResume = !!task.showerResumePrompt;
      const prompt = task.showerResumePrompt || buildInitialWorkerPrompt(task);
      log.info("worker ready, injecting prompt", { workspaceId, sessionId, isResume });
      // Ensure a "running" round chip exists for this iteration — covers
      // description-empty initial inject (idempotent vs. startTask) and the
      // post-shower case where the previous round ended as "shower".
      this._ensureRunningRound(task);
      this._injectPrompt(`${workspaceId}:${task.workerPanelId}`, prompt, workspace).catch((err: unknown) => {
        log.error("failed to inject prompt", { workspaceId, err: (err as Error)?.message });
      });
      task.promptSent = true;
      task.showerResumePrompt = ""; // Clear after use
      this._broadcastState!();
      return true;
    }

    // Dropout guard: the "idle" might actually be the agent CLI having exited
    // back to the shell (forced update / crash). Re-prompting now would type
    // the instruction into a bare shell. Restart the agent instead.
    if (this._isAgentDroppedToShell?.(sessionId)) {
      this._handleAgentDropout(workspace, sessionId, "worker").catch((err: unknown) => {
        log.error("handleAgentDropout (worker) error", { workspaceId, err: (err as Error)?.message });
      });
      return true;
    }
    // Reached a normal agent idle (not a shell prompt) → the agent is back to
    // working, so clear any dropout restart tally. Counting only consecutive
    // dropouts that never recover is what makes a flapping CLI hit the cap.
    this._dropoutCtx.delete(sessionId);

    const elapsedMs = task.startedAt ? Date.now() - (task.startedAt as unknown as number) : 0;
    log.info("worker idle detected, starting evaluation", {
      workspaceId,
      sessionId,
      round: task.currentRound,
      elapsedMs,
      source,
    });
    void this._logTaskEvent(
      workspace,
      "worker-idle-detected",
      `Worker went idle via ${source} (${(elapsedMs / 1000).toFixed(1)}s since start). Starting checks…`,
    );
    this._trackShortWorkerTurn(workspace);
    this._evaluateWorker(workspace).catch((err: unknown) => {
      log.error("evaluateWorker error", { workspaceId, err: (err as Error)?.message });
    });
    return true;
  }

  if (isJudge && task.state === "judge-evaluating") {
    if (this._programmaticJudges.has(workspaceId)) {
      log.debug("judge idle ignored while programmatic judge is running", { workspaceId, sessionId, source });
      return true;
    }
    // Recovery path: if a recovery prompt is pending, inject it before reading verdict.
    // showerResumePrompt is reused here for judge sessions spawned via resolveTaskRecovery.
    if (task.showerResumePrompt) {
      const prompt = task.showerResumePrompt;
      task.showerResumePrompt = "";
      log.info("judge recovery: injecting recovery prompt on first idle", { workspaceId, sessionId });
      this._injectPrompt(sessionId, prompt, workspace).catch((err: unknown) => {
        log.error("judge recovery prompt injection failed", { workspaceId, err: (err as Error)?.message });
      });
      this._broadcastState!();
      return true; // Wait for next idle to read verdict
    }
    // Dropout guard (judge side): a "verdict missing" that's really the judge
    // CLI having exited back to the shell. Restart instead of nudging a shell.
    if (this._isAgentDroppedToShell?.(sessionId)) {
      this._handleAgentDropout(workspace, sessionId, "judge").catch((err: unknown) => {
        log.error("handleAgentDropout (judge) error", { workspaceId, err: (err as Error)?.message });
      });
      return true;
    }
    // Normal judge idle (not a shell prompt) → clear any dropout restart tally.
    this._dropoutCtx.delete(sessionId);

    log.info("judge idle detected, reading verdict", { workspaceId, sessionId, source });
    void this._logTaskEvent(workspace, "judge-idle-detected", `Judge went idle via ${source}. Reading verdict…`);
    this._handleJudgeVerdict(workspace, source).catch((err: unknown) => {
      log.error("handleJudgeVerdict error", { workspaceId, err: (err as Error)?.message });
    });
    return true;
  }

  // Worker/judge panel in a non-actionable state: idle/completed/failed
  // (task never started or already finished) or evaluating/refreshing
  // (task is between phases, driven by the runner itself). In all these
  // cases the user hasn't asked for attention on this panel, so we
  // consume the hook event to prevent spurious "waiting for input"
  // notifications from auto-spawned Claude sessions.
  log.debug("onAgentIdle: worker/judge panel in non-actionable state, consuming", {
    sessionId,
    taskState: task.state,
    isWorker,
    isJudge,
  });
  return true;
}

/**
 * Called when worker output matches a known rate-limit pattern (Claude
 * Code's `/rate-limit-options` dialog, Codex/Gemini/Copilot exit messages,
 * or a generic keyword). Behaviour:
 *
 *   - Claude Code prompt-limit (`needsConfirm: true`): session is alive and
 *     waiting at the dialog. We press Enter to accept the highlighted
 *     "Stop and wait" default. Native quota hooks supersede the fallback
 *     retry, including when Claude asks the user to resume manually.
 *   - CLI-exit providers (`needsConfirm: false`): the worker process is
 *     dead. We schedule a `restartSession()` at resume time and let
 *     `onAgentIdle` re-inject the task prompt fresh.
 *
 * Retry safety: per-task counter capped at MAX_RETRIES; over the cap we
 * pause the task instead of looping. Each event sends `continue` exactly
 * once — if Claude is still rate-limited after that send, the detector
 * fires again and the cycle reschedules naturally (no separate poll loop,
 * no exponential spam — claude-code#22758 cautions against retry storms).
 *
 * Same-window dedup: redrawn dialogs (UI repaints) won't restack timers.
 */
/**
 * Krok 9 — role-aware rate-limit entry point. Routes to the worker path or
 * the judge path by panel id. The judge path was previously dropped entirely
 * (incident C: judge stuck at the dialog, verdict never read for 2h+).
 */
export function onAgentRateLimited(
  this: AgentTaskRunner,
  sessionId: string,
  match: RateLimitMatch,
  source = "unknown",
): boolean {
  const binding = this._resolveTaskBinding(sessionId);
  if (!binding) return false;
  if (binding.role === "judge") {
    return this._handleJudgeRateLimited(binding.workspace, sessionId, match, source);
  }
  return this.onWorkerRateLimited(sessionId, match, source);
}

export function onWorkerRateLimited(
  this: AgentTaskRunner,
  sessionId: string,
  match: RateLimitMatch,
  source = "unknown",
): boolean {
  const binding = this._resolveTaskBinding(sessionId);
  if (!binding || binding.role !== "worker") return false;
  return this._handleRateLimited(binding.workspace, sessionId, match, source, "worker");
}

export function _fallbackRateLimitReset(this: AgentTaskRunner, retriesSoFar: number): Date {
  const ladder = this.limits.RATE_LIMIT_FALLBACK_DELAYS_MS;
  const idx = Math.min(Math.max(retriesSoFar, 0), ladder.length - 1);
  return new Date(Date.now() + ladder[idx]!);
}

/**
 * Called when a session exits — if it's a worker session, pause the task.
 */
export function onSessionExit(this: AgentTaskRunner, sessionId: string, intentional = false): void {
  const managedRestart = (this._managedSessionRestarts.get(sessionId) || 0) > 0;
  if (intentional && managedRestart) {
    this._cancelSessionInjection(sessionId, "managed-session-restart");
    log.debug("managed task restart exited its previous session generation", { sessionId });
    return;
  }
  this.cancelPendingInput(sessionId, "session-exit");
  if (managedRestart) {
    this._sessionIncarnations.set(sessionId, (this._sessionIncarnations.get(sessionId) || 0) + 1);
  }
  const binding = this._resolveTaskBinding(sessionId);
  if (!binding) return;
  const { workspace, task, role } = binding;
  const workspaceId = workspace.id;

  log.trace("onSessionExit: task session exited", { sessionId, role, taskState: task.state });

  // Note: this fires only when the whole PTY (the shell hosting the agent)
  // dies. The common dropout — the agent CLI exits back to a still-alive
  // shell after a forced update — produces NO process exit and is handled by
  // the shell-prompt guard in onAgentIdle (_handleAgentDropout) instead.
  const ACTIVE = new Set(["running", "evaluating", "judge-evaluating", "refreshing", "capturing-context"]);
  if (role === "worker" && ACTIVE.has(task.state)) {
    // Worker crash → resume to running (re-inject). Krok 3's resume reconcile
    // still processes any verdict left on disk regardless of this value.
    const isAttached = task.mode === "attached";
    task.pausedFromState = "";
    this._setTaskState(task, "paused");
    this._evaluating.delete(workspaceId);
    log.warn("worker session exited, task paused", { workspaceId, sessionId, isAttached });
    void this._logTaskEvent(
      workspace,
      "worker-crashed",
      isAttached
        ? "Primary session exited unexpectedly, task paused"
        : "Worker session exited unexpectedly, task paused",
    );
    this._raiseTaskAlert(
      workspace,
      "failed",
      isAttached
        ? "Primary conversation exited — task paused. Open Primary to check."
        : "Worker session exited — task paused",
    );
    this._broadcastState!();
  }
}

/**
 * An agent (worker or judge) dropped out of agent mode mid-task: it exited
 * back to the shell (forced auto-update / crash / stray `exit`) while its PTY
 * stayed alive, so there's no process exit — only the shell prompt reappears.
 * Detected by the shell-prompt guard in onAgentIdle.
 * Restart the session and re-inject the last instruction, capped at
 * MAX_DROPOUT_RESTARTS consecutive attempts; over the cap, pause + alert so a
 * CLI stuck in a forced-update loop can't spin forever. The counter resets
 * when the agent next accepts a prompt (onUserPromptSubmit).
 *
 * Re-injection reuses the shower/recovery "inject on next idle" path: the last
 * instruction is stashed in showerResumePrompt and onAgentIdle injects it once
 * the freshly-spawned agent settles (mirrors _resumeFromRateLimit's restart).
 */
export async function _handleAgentDropout(
  this: AgentTaskRunner,
  workspace: TaskWorkspaceState,
  sessionId: string,
  role: "worker" | "judge",
): Promise<void> {
  const workspaceId = workspace.id;
  const expectedState = role === "worker" ? "running" : "judge-evaluating";
  const operation = this._captureTaskOperation(workspace, `${role}-agent-dropout`, { round: true });
  const currentWorkspace = this._currentTaskOperation(operation, new Set([expectedState]));
  if (!currentWorkspace || sessionId !== sessionIdFor(currentWorkspace, role)) return;
  workspace = currentWorkspace;
  const task = workspace.task;
  const attempt = (this._dropoutCtx.get(sessionId) ?? 0) + 1;
  this._dropoutCtx.set(sessionId, attempt);

  log.warn("agent dropped out of agent mode", { workspaceId, sessionId, role, attempt });
  void this._logTaskEvent(
    workspace,
    "agent-dropout",
    `${role[0].toUpperCase()}${role.slice(1)} CLI dropped back to the shell (forced update / crash). Restart attempt ${attempt}/${this.limits.MAX_DROPOUT_RESTARTS}.`,
  );

  if (attempt > this.limits.MAX_DROPOUT_RESTARTS) {
    this._dropoutCtx.delete(sessionId);
    task.pausedFromState = task.state;
    this._setTaskState(task, "paused");
    this._evaluating.delete(workspaceId);
    this._raiseTaskAlert(
      workspace,
      "failed",
      `${role} CLI kept dropping out of agent mode (${this.limits.MAX_DROPOUT_RESTARTS}× ) — task paused. Fix the CLI, then Continue or use Resend.`,
    );
    this._broadcastState!();
    return;
  }

  if (!this._restartSession) {
    log.warn("cannot restart dropped-out agent: no restartSession dep", { workspaceId, role });
    return;
  }

  // Stash the last instruction so onAgentIdle re-injects it when the new
  // session settles. Worker: promptSent=false routes the worker idle branch
  // back through injection. Judge: the judge idle branch injects
  // showerResumePrompt before reading the verdict.
  const last = this._lastInjected.get(sessionId) ?? "";
  task.showerResumePrompt = last;
  if (role === "worker") task.promptSent = false;
  this._broadcastState!();

  try {
    await this._restartTaskSession(sessionId);
  } catch (err) {
    if (!this._currentTaskOperation(operation, new Set([expectedState]))) return;
    log.error("failed to restart dropped-out agent", { workspaceId, sessionId, role, err: (err as Error)?.message });
  }
}

/**
 * Superset hook-event entry point — dispatcher (notifications/dispatcher.js)
 * calls this FIRST for every hook event. Task runner has first dibs:
 *
 *   Returns true  → consumed, dispatcher SHALL NOT raise a user alert
 *   Returns false → not a task session (or not actionable) — fall through
 *                   to the normal user notification pipeline
 *
 * Delegates to onAgentIdle / onSubagentStop / onUserPromptSubmit based on
 * the hook name.  Unknown hooks are passed through (returns false).
 */
export function onHookEvent(
  this: AgentTaskRunner,
  { sessionId, hook, subtype }: { sessionId?: string; hook?: string; subtype?: string },
): boolean {
  if (!sessionId || !hook) return false;

  switch (hook) {
    case "Notification":
      // Recorded before the attached-judge branch below can consume it: an
      // open dialog must block the runner from pressing Enter for the user.
      // A dialog is not consumed (onAgentIdle returns false for it): the
      // user's own alert has to go out for it.
      this._noteAgentSignal(sessionId, subtype ? `hook:${subtype}` : "hook:notification");
      if (
        subtype === "quota_auto_resume_fired" ||
        subtype === "quota_auto_resume_stale" ||
        subtype === "quota_auto_resume_disabled"
      )
        return this._handleQuotaAutoResume(sessionId, subtype);
      // A newly introduced status notification must never cause the
      // runner to press Enter or start evaluating the current turn.
      if (subtype && subtype !== "idle_prompt" && !DIALOG_IDLE_SOURCES.has(`hook:${subtype}`)) return false;
      if (subtype === "permission_prompt" && this._handleJudgePermissionPrompt(sessionId)) return true;
      return this.onAgentIdle(sessionId, subtype ? `hook:${subtype}` : "hook:notification");
    case "Stop":
      // Treat assistant-turn end as an idle signal. Task runner checks
      // state/panel and either proceeds with verification or returns false.
      return this.onAgentIdle(sessionId, "hook:stop");
    case "SubagentStop":
      return this.onSubagentStop(sessionId);
    case "UserPromptSubmit":
      return this.onUserPromptSubmit(sessionId);
    case "CodexPermissionRequest":
      this._noteAgentSignal(sessionId, "hook:permission_prompt");
      if (this._handleJudgePermissionPrompt(sessionId)) return true;
      return this.onAgentIdle(sessionId, "hook:permission_prompt");
    case "Interrupt":
    case "StopFailure":
    case "SessionEnd":
      return this._handleInterruptedTurn(sessionId, hook);
    default:
      return false;
  }
}

export function _handleQuotaAutoResume(this: AgentTaskRunner, sessionId: string, subtype: string): boolean {
  const binding = this._resolveTaskBinding(sessionId);
  if (!binding) return false;
  const { workspace, role } = binding;
  const workspaceId = workspace.id;
  this._clearRateLimitResumeTimer(workspaceId, role);
  this._rateLimitCtx.delete(this._rlKey(workspaceId, role));
  if (role === "worker") {
    workspace.task.rateLimitedUntil = null;
    this._clearWorkLockOverrideTimer(workspaceId);
    this._stopPeriodicWorkLockProbe(workspaceId);
  } else {
    this._judgeRateLimitedUntil.delete(workspaceId);
    this._judgeRateLimitResumeOwners.delete(workspaceId);
  }
  // Cancel only a rate-limit retry injection already in flight; this hook
  // does not imply the PTY was replaced, so preserve its user/dialog state.
  const injection = this._injectionOperations.get(sessionId);
  if (injection?.quota) {
    this._cancelSessionInjection(sessionId, "quota-auto-resume");
  }
  log.info("quota auto-resume lifecycle received; cleared task retry state", { workspaceId, role, subtype });
  this._broadcastState!();
  return false;
}

export function _handleInterruptedTurn(this: AgentTaskRunner, sessionId: string, hook: string): boolean {
  const binding = this._resolveTaskBinding(sessionId);
  if (!binding) return false;
  const { workspace, task, role } = binding;
  if (!RUNNER_OWNED_TURN_STATES.has(task.state) && task.state !== "capturing-context") return true;
  if ((this._managedSessionRestarts.get(sessionId) || 0) > 0) return true;
  const activeRole = ["evaluating", "judge-evaluating"].includes(task.state) ? "judge" : "worker";
  if (role !== activeRole) return true;
  const hasRateLimitHold =
    role === "worker" ? Boolean(task.rateLimitedUntil) : this._judgeRateLimitedUntil.has(workspace.id);
  if (hasRateLimitHold) {
    // Exit-based providers rely on the scheduled restart after their CLI has
    // exited for a quota. Their session lifecycle hook is expected here.
    const rateLimitCtx = this._rateLimitCtx.get(this._rlKey(workspace.id, role));
    if (hook === "SessionEnd" && rateLimitCtx?.needsRestart) return true;
    this._pauseFromRateLimit(workspace, role, `agent ${hook.toLowerCase()} during rate-limit hold`);
    return true;
  }
  // Pausing cancels both outstanding injections. The PTY may still be alive.
  this._sessionActivity.delete(sessionId);
  task.pausedFromState = "";
  this._setTaskState(task, "paused");
  this._evaluating.delete(workspace.id);
  const reason = hook === "Interrupt" ? "interrupted" : hook === "StopFailure" ? "stop-failure" : "session-ended";
  const outcome = hook === "Interrupt" ? "turn interrupted" : hook === "StopFailure" ? "turn failed" : "session ended";
  const message = `${role === "worker" ? "Worker" : "Judge"} ${outcome} — task paused.`;
  void this._logTaskEvent(workspace, `agent-${reason}`, message);
  this._raiseTaskAlert(workspace, "failed", message);
  this._broadcastState!();
  return true;
}

/**
 * A permission prompt can only reach the Companion when the user chose NOT to
 * bypass prompts for it in the companion dialog. Nothing can answer that
 * prompt on the loop's behalf, so the evaluation would sit there forever —
 * pause and say so instead of nudging, retrying, or waiting silently. With
 * the bypass enabled (the default for most providers) this never fires.
 */
export function _handleJudgePermissionPrompt(this: AgentTaskRunner, sessionId: string): boolean {
  const binding = this._resolveTaskBinding(sessionId);
  if (!binding || binding.role !== "judge") return false;
  const { workspace, task } = binding;
  if (task.mode !== "attached" || task.state !== "judge-evaluating") return false;

  task.pausedFromState = task.state;
  task.judgePolicyViolation = true;
  this._setTaskState(task, "paused");
  this._evaluating.delete(workspace.id);
  const roleLabel = COMPANION_ROLE_DISPLAY_NAMES[task.companionRole as CompanionRole];
  log.warn("attached judge hit a permission prompt during evaluation — paused, nothing can answer it", {
    workspaceId: workspace.id,
    sessionId,
    companionRole: task.companionRole,
  });
  void this._logTaskEvent(
    workspace,
    "judge-permission-prompt",
    `${roleLabel} is waiting on a permission prompt during evaluation — paused.`,
  );
  this._raiseTaskAlert(
    workspace,
    "failed",
    `${roleLabel} paused on a permission prompt. Answer it in its panel, then Continue — or recreate the loop with permission prompts bypassed.`,
  );
  this._broadcastState!();
  return true;
}

/**
 * Sub-agent finished — log for the task audit trail. Task runner does
 * not act on this (sub-agent outputs are already aggregated by the parent).
 * Returns true for task workspaces so the dispatcher skips the user alert
 * (SubagentStop is classified system-only anyway, but this keeps the
 * task-workspace branch explicit).
 */
export function onSubagentStop(this: AgentTaskRunner, sessionId: string): boolean {
  const parts = sessionId.split(":");
  if (parts.length < 2) return false;
  const workspaceId = parts.slice(0, -1).join(":");
  const workspace = this._findTaskWorkspace(workspaceId);
  if (!workspace) return false;

  log.trace("onSubagentStop: task session sub-agent stopped", { sessionId });
  void this._logTaskEvent(workspace, "subagent-stop", "A sub-agent finished");
  return true;
}

/**
 * User submitted a new prompt — cancel any pending judge-reprompt work
 * (user is steering the conversation themselves).  Returns true for task
 * workspaces so the dispatcher skips the user alert (UserPromptSubmit is
 * classified system-only; this is belt-and-braces).
 */
export function onUserPromptSubmit(this: AgentTaskRunner, sessionId: string): boolean {
  const binding = this._resolveTaskBinding(sessionId);
  if (!binding) return false;
  const { workspace } = binding;

  log.trace("onUserPromptSubmit: user sent prompt in task workspace", { sessionId });
  // A new turn starts. With no runner write waiting for this confirmation it
  // is the user's own message (submitted in some way the input fold did not
  // recognise as Enter): the composer is empty and the agent answers them.
  const activity = this._activityFor(sessionId);
  const runnerWaiting = (this._submitWaiters.get(sessionId)?.length ?? 0) > 0;
  activity.turnActive = true;
  activity.turnStartedAt = Date.now();
  activity.lastPromptSubmitAt = activity.turnStartedAt;
  this._markPromptReady(sessionId, activity);
  activity.sawPromptSubmit = true;
  const providerKey = this._promptSubmitProviderKey(sessionId);
  if (providerKey) this._promptSubmitProviders.add(providerKey);
  if (!runnerWaiting) {
    activity.userTurn = true;
    activity.pending = false;
  }
  // Krok 1 — this hook also fires for prompts WE inject, so it doubles as the
  // submit-confirmation signal: release any waiter parked by _injectPrompt.
  this._resolveSubmitWaiters(sessionId);
  // If task is paused and user is taking over, leave it paused — don't
  // resume automatically.  The user can click Continue when ready.
  void this._logTaskEvent(workspace, "user-prompt-submit", "User submitted a prompt");
  return true;
}

/**
 * Called from runtime's terminal-input path when the user types or pastes
 * into a task panel (`data` is what they sent; passive terminal reports are
 * filtered out before this).
 *
 * Typing never pauses or stalls a task: it does not touch the task state, the
 * session's incarnation, or any operation in flight. It only records the
 * user's activity, which makes the runner's next write into this session
 * wait politely (see _awaitPoliteWindow) and withholds the Enter of a write
 * that is going in at this very moment.
 */
export function onUserInput(this: AgentTaskRunner, sessionId: string, data?: string | Buffer): void {
  if (!this._resolveTaskBinding(sessionId)) return;
  this._recordUserInput(sessionId, data);
}
