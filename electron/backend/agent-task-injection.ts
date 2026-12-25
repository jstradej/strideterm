import { writeFile } from "node:fs/promises";
import path from "node:path";
import { promptFileFor, FILE_PROMPT_THRESHOLD, taskDir, taskDirRel } from "./agent-task-utils.js";
import {
  log,
  LIFECYCLE_EXPLAINED_CHECKS,
  EXPLAINED_INJECTION_CANCELS,
  isTaskWorkspace,
  sessionIdFor,
} from "./agent-task-runner-support.js";
import type {
  TaskWorkspaceState,
  TaskOperationCheckFailure,
  ExpectedTaskOperationRefusal,
  InjectionCancelReason,
  RunnerWriteOutcome,
  InjectionStrategy,
  TaskBinding,
} from "./agent-task-runner-support.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";

/**
 * Resolve a raw `${workspaceId}:${panelId}` session id to the task
 * workspace/role that owns it. Every hook/lifecycle entry point that only
 * receives a bare sessionId (onAgentIdle, onUserInput, onSessionExit,
 * getIdleTimeout, rate-limit handlers) must go through this instead of
 * re-deriving `_findTaskWorkspace(workspaceId)` + inline panelId
 * comparisons — see plan §8.2 "Binding resolver".
 *
 * Standard tasks: identical fast path to the old inline logic (the session
 * lives IN the task workspace it names). Attached tasks: the worker/
 * "Primary" role lives in a DIFFERENT workspace than the one that owns the
 * Companion loop, so a miss on the fast path falls back to scanning active
 * attached task workspaces bound to this exact external session.
 */
export function _resolveTaskBinding(this: AgentTaskRunner, sessionId: string): TaskBinding | null {
  const parts = sessionId.split(":");
  if (parts.length < 2) return null;
  const workspaceId = parts.slice(0, -1).join(":");
  const panelId = parts[parts.length - 1];

  const direct = this._findTaskWorkspace(workspaceId);
  if (direct) {
    const task = direct.task;
    if (panelId === task.judgePanelId) return { workspace: direct, task, role: "judge" };
    if (task.mode !== "attached" && panelId === task.workerPanelId) {
      return { workspace: direct, task, role: "worker" };
    }
    return null;
  }

  const state = this._getState?.();
  if (!state) return null;
  const candidates: TaskWorkspaceState[] = [];
  for (const w of state.workspaces) {
    if (!isTaskWorkspace(w)) continue;
    if (w.task.mode !== "attached") continue;
    if (w.task.workerWorkspaceId !== workspaceId) continue;
    if (w.task.workerPanelId !== panelId) continue;
    candidates.push(w);
  }
  if (candidates.length === 0) return null;
  // Creation-time guard (createCompanionTask) prevents more than one active
  // binding per source session; if a stale/terminal duplicate still exists
  // on disk, prefer the most recently created active one so a lookup never
  // silently picks an already-finished companion loop.
  const active = candidates.filter((w) => w.task.state !== "completed" && w.task.state !== "failed");
  const pool = active.length > 0 ? active : candidates;
  pool.sort((a, b) => (b.task.createdAt || "").localeCompare(a.task.createdAt || ""));
  const chosen = pool[0]!;
  return { workspace: chosen, task: chosen.task, role: "worker" };
}

/**
 * Send /clear to an agent session to reset its conversation context.
 * Returns a promise that resolves after a short delay to allow the
 * command to be processed before injecting the next prompt.
 *
 * Like every runner write it waits for the user (see _awaitPoliteWindow).
 * The prompt that follows in the same injection re-sends /clear when the
 * user talks to the agent in between (see _needsReclear), so a Judge still
 * evaluates from a clean context after the user's own Q&A.
 */
export async function _clearSessionContext(
  this: AgentTaskRunner,
  sessionId: string,
  workspace: TaskWorkspaceState,
): Promise<boolean> {
  this._deliveriesInFlight.set(sessionId, (this._deliveriesInFlight.get(sessionId) ?? 0) + 1);
  try {
    return await this._clearSessionContextNow(sessionId, workspace);
  } finally {
    const remaining = (this._deliveriesInFlight.get(sessionId) ?? 1) - 1;
    if (remaining > 0) this._deliveriesInFlight.set(sessionId, remaining);
    else this._deliveriesInFlight.delete(sessionId);
  }
}

export async function _clearSessionContextNow(
  this: AgentTaskRunner,
  sessionId: string,
  workspace: TaskWorkspaceState,
): Promise<boolean> {
  if (!this._writeToSession) return true;
  if (this._disposed) return false;
  const generation = this._beginSessionInjection(sessionId, workspace);
  if (!generation) return false;
  const signal = generation.signal;
  const strategy = this._resolveInjectionStrategy(sessionId, workspace);
  log.debug("clearing session context", {
    sessionId,
    style: strategy.style,
    clearSettleMs: strategy.clearSettleMs,
  });
  await this._writeAndSubmit(sessionId, "/clear", strategy, generation, signal, { startsTurn: false });
  if (!this._isCurrentInjection(sessionId, generation)) return false;
  const activity = this._activityFor(sessionId);
  activity.clearGeneration = generation;
  activity.clearedAt = Date.now();
  if (strategy.clearSettleMs > 0) {
    if (!(await this._waitForInjectionDelay(sessionId, generation, strategy.clearSettleMs))) return false;
  }
  return true;
}

/**
 * Inject a prompt into a PTY session. For short prompts (< FILE_PROMPT_THRESHOLD
 * chars) paste directly. For longer prompts, write to a file and send a short
 * directive — more reliable and avoids PTY paste issues with large text.
 *
 * Inspired by codex-runner's pattern of writing prompts to files and injecting
 * "Read {file} and follow it now" directives via tmux send_keys.
 */
export async function _injectPrompt(
  this: AgentTaskRunner,
  sessionId: string,
  text: string,
  workspace: TaskWorkspaceState | null,
  quota = false,
): Promise<boolean> {
  this._deliveriesInFlight.set(sessionId, (this._deliveriesInFlight.get(sessionId) ?? 0) + 1);
  try {
    return await this._injectPromptNow(sessionId, text, workspace, quota);
  } finally {
    const remaining = (this._deliveriesInFlight.get(sessionId) ?? 1) - 1;
    if (remaining > 0) this._deliveriesInFlight.set(sessionId, remaining);
    else this._deliveriesInFlight.delete(sessionId);
  }
}

export async function _injectPromptNow(
  this: AgentTaskRunner,
  sessionId: string,
  text: string,
  workspace: TaskWorkspaceState | null,
  quota: boolean,
): Promise<boolean> {
  if (!this._writeToSession || this._disposed) {
    log.warn("injectPrompt: writeToSession not available", { sessionId });
    return false;
  }

  const generation = this._beginSessionInjection(sessionId, workspace, quota);
  if (!generation) return false;
  const injectionSignal = generation.signal;

  // Remember the last thing we told this session so the manual "Resend"
  // buttons and the dropout auto-restart can re-send it verbatim.
  this._lastInjected.set(sessionId, text);

  // Krok 9c — stamp the worker inject time so onAgentIdle can measure how long
  // the next worker turn lasts (the short-turn rate-limit heuristic).
  if (workspace?.task && sessionId === sessionIdFor(workspace, "worker")) {
    this._workerInjectAt.set(workspace.id, Date.now());
  }

  let injection = text;

  // File-based injection for long prompts. The file is per role — see
  // promptFileFor: the agent reads it on its own schedule, so a shared one
  // could be replaced by the other role's prompt before the read landed.
  if (text.length > FILE_PROMPT_THRESHOLD && workspace?.cwd && workspace?.task?.taskId) {
    const promptFile = promptFileFor(sessionId === sessionIdFor(workspace, "judge") ? "judge" : "worker");
    const promptPath = path.join(taskDir(workspace.cwd, workspace.task.taskId), promptFile);
    const relPromptPath = `${taskDirRel(workspace.task.taskId)}/${promptFile}`;
    try {
      await writeFile(promptPath, text, { encoding: "utf8", signal: injectionSignal });
      if (!this._isCurrentInjection(sessionId, generation)) return false;
      injection = `Read ${relPromptPath} and follow the instructions in it now.`;
      log.info("prompt written to file for injection", {
        sessionId,
        promptPath: relPromptPath,
        originalLength: text.length,
      });
    } catch (err: unknown) {
      if (!this._isCurrentInjection(sessionId, generation)) return false;
      // Fall back to direct paste if file write fails
      log.warn("failed to write prompt file, falling back to direct paste", {
        sessionId,
        promptPath,
        err: (err as Error)?.message,
      });
    }
  }

  // Look up per-provider injection style and timings. Ink-based TUIs
  // (GitHub Copilot) need "type" style — streaming chars one at a time
  // bypasses paste detection that would otherwise swallow the trailing \r.
  const strategy = this._resolveInjectionStrategy(sessionId, workspace);
  log.trace("injectPrompt: writing to PTY", {
    sessionId,
    length: injection.length,
    fileBased: injection !== text,
    style: strategy.style,
    submitDelayMs: strategy.submitDelayMs,
    typingGapMs: strategy.typingGapMs,
  });
  const writeOptions = { reclear: true, startsTurn: true };

  // Krok 1 — verified injection. Hook-capable providers (Claude Code) confirm
  // a submitted prompt by firing UserPromptSubmit; we wait for it and re-send
  // Enter if it doesn't arrive (the "Enter sat in the composer unsubmitted"
  // failure from incident A). Providers without hooks keep today's
  // fire-and-forget behaviour (no wait, no retry).
  const hookCapable = this._isSessionHookCapable?.(sessionId) ?? false;
  if (!hookCapable) {
    await this._writeAndSubmit(sessionId, injection, strategy, generation, injectionSignal, writeOptions);
    if (!this._isCurrentInjection(sessionId, generation)) return false;
    log.debug("prompt injected (unverified — no hooks)", {
      sessionId,
      length: injection.length,
      originalLength: text.length,
      style: strategy.style,
    });
    return true;
  }

  let rewrites = 0;
  for (;;) {
    // The confirmation clock starts when the text actually goes in — after any
    // polite wait, and afresh for a restarted write — so waiting for the user
    // never reads as a lost Enter.
    let confirmation: { promise: Promise<boolean>; cancel: () => void } | null = null;
    await this._writeAndSubmit(sessionId, injection, strategy, generation, injectionSignal, {
      ...writeOptions,
      beforeWrite: () => {
        confirmation?.cancel();
        confirmation = this._startSubmitConfirmation(sessionId, this.limits.SUBMIT_CONFIRM_TIMEOUT_MS);
      },
    });
    const firstConfirmation = confirmation as { promise: Promise<boolean> } | null;
    if (!this._isCurrentInjection(sessionId, generation) || !firstConfirmation) return false;
    const outcome = await this._awaitSubmitConfirmation(
      sessionId,
      generation,
      firstConfirmation.promise,
      injection,
      strategy,
    );
    if (outcome === "rewrite") {
      rewrites += 1;
      if (rewrites <= this.limits.MAX_UNCONFIRMED_REWRITES) continue;
      log.warn("injectPrompt: still unconfirmed after rewriting the prompt — assuming it went in", {
        sessionId,
        rewrites,
        ...this._politeLogContext(sessionId),
      });
      return true;
    }
    if (outcome !== "unconfirmed") return outcome === "confirmed";
    break;
  }
  const MAX_RESUBMITS = this.limits.MAX_RESUBMITS;
  log.warn("injectPrompt: submit unconfirmed after retries", { sessionId });
  if (workspace) {
    void this._logTaskEvent(
      workspace,
      "prompt-submit-unconfirmed",
      `Provider did not confirm prompt submission for ${sessionId.split(":").pop()} after ${MAX_RESUBMITS} re-sends.`,
    );
  }
  return true;
}

/**
 * Hook-capable providers: wait for UserPromptSubmit after our Enter, and
 * re-send Enter if it does not come — unless the user has typed into the
 * session since, because that Enter would submit THEIR text. Then the
 * outcome is settled with them (see _settleUnconfirmedSubmit), never just
 * assumed: a lost Enter left our prompt unsubmitted while the task waited
 * for a Stop that could not come.
 */
export async function _awaitSubmitConfirmation(
  this: AgentTaskRunner,
  sessionId: string,
  generation: AbortController,
  firstConfirmation: Promise<boolean>,
  injection: string,
  strategy: InjectionStrategy,
): Promise<"confirmed" | "unconfirmed" | "rewrite" | "stopped"> {
  if (await this._confirmedInjection(sessionId, generation, firstConfirmation, 0, injection, strategy)) {
    return "confirmed";
  }
  for (let attempt = 1; attempt <= this.limits.MAX_RESUBMITS; attempt++) {
    if (!this._isCurrentInjection(sessionId, generation)) return "stopped";
    const enterAt = this._activityFor(sessionId).lastRunnerSubmitAt;
    // The user typed since our Enter (that Enter would submit THEIR text), or
    // the screen is no longer a prompt (it would answer what is on it).
    if (this._userTypedSince(sessionId, enterAt) || this._politeWaitReason(sessionId) !== null) {
      if (!this._reportsPromptSubmit(sessionId)) {
        // No UserPromptSubmit ever arrived from this provider: a missing one
        // proves nothing, so the prompt may well be in — never write it twice.
        log.info("injectPrompt: submit unconfirmed, but this provider never reports submits — not rewriting", {
          sessionId,
          attempt,
          ...this._politeLogContext(sessionId),
        });
        // Let the user finish: text they leave behind — ours with it, if our
        // Enter was the one that got lost — is sent for them once the agent
        // is at its prompt.
        if (!(await this._awaitPoliteWindow(sessionId, generation))) return "stopped";
        return "unconfirmed";
      }
      return this._settleUnconfirmedSubmit(sessionId, generation, enterAt, attempt);
    }
    const confirmed = this._waitForSubmitConfirmation(sessionId, this.limits.SUBMIT_CONFIRM_TIMEOUT_MS);
    log.warn("injectPrompt: submit not confirmed, re-sending Enter", { sessionId, attempt });
    this._writeToSession!(sessionId, "\r", generation.signal);
    this._noteRunnerSubmit(sessionId, true);
    if (await this._confirmedInjection(sessionId, generation, confirmed, attempt, injection, strategy)) {
      return "confirmed";
    }
  }
  return this._isCurrentInjection(sessionId, generation) ? "unconfirmed" : "stopped";
}

/**
 * Our Enter went unconfirmed and the user has typed since. Let them finish
 * (the polite window also sends text they leave behind, and waits for the
 * answer). Anything submitted after our Enter carried our prompt with it —
 * alone, or together with their keys — so the write is done. Nothing
 * submitted means our text never went in or the user cleared it: write it
 * again.
 */
export async function _settleUnconfirmedSubmit(
  this: AgentTaskRunner,
  sessionId: string,
  generation: AbortController,
  enterAt: number,
  attempt: number,
): Promise<"confirmed" | "rewrite" | "stopped"> {
  log.info("injectPrompt: submit unconfirmed and the user is typing — waiting for them before deciding", {
    sessionId,
    attempt,
    ...this._politeLogContext(sessionId),
  });
  const submittedSinceEnter = () => this._activityFor(sessionId).lastPromptSubmitAt >= enterAt;
  if (submittedSinceEnter()) return "confirmed";
  if (!(await this._awaitPoliteWindow(sessionId, generation))) return "stopped";
  if (submittedSinceEnter()) return "confirmed";
  log.info("injectPrompt: the runner's prompt never went in — writing it again", {
    sessionId,
    ...this._politeLogContext(sessionId),
  });
  return "rewrite";
}

export async function _confirmedInjection(
  this: AgentTaskRunner,
  sessionId: string,
  generation: AbortController,
  confirmed: Promise<boolean>,
  attempt: number,
  injection: string,
  strategy: InjectionStrategy,
): Promise<boolean> {
  const didConfirm = await confirmed;
  if (!this._isCurrentInjection(sessionId, generation)) return false;
  if (!didConfirm) return false;
  log.debug("prompt injected (submit confirmed)", {
    sessionId,
    attempt,
    length: injection.length,
    style: strategy.style,
  });
  return true;
}

/**
 * Krok 1 — register a one-shot waiter that resolves when the session's next
 * UserPromptSubmit hook arrives (via onUserPromptSubmit), or false on timeout.
 */
export function _waitForSubmitConfirmation(
  this: AgentTaskRunner,
  sessionId: string,
  timeoutMs: number,
): Promise<boolean> {
  return this._startSubmitConfirmation(sessionId, timeoutMs).promise;
}

/** Same waiter, with a way to withdraw it (a restarted write starts a fresh one). */
export function _startSubmitConfirmation(
  this: AgentTaskRunner,
  sessionId: string,
  timeoutMs: number,
): { promise: Promise<boolean>; cancel: () => void } {
  let cancel: () => void = () => {};
  const promise = new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (confirmed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const list = this._submitWaiters.get(sessionId);
      if (list) {
        const idx = list.indexOf(waiter);
        if (idx >= 0) list.splice(idx, 1);
        if (!list.length) this._submitWaiters.delete(sessionId);
      }
      resolve(confirmed);
    };
    const waiter = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    const list = this._submitWaiters.get(sessionId) ?? [];
    list.push(waiter);
    this._submitWaiters.set(sessionId, list);
    cancel = () => finish(false);
  });
  return { promise, cancel };
}

/** Krok 1 — resolve all submit waiters for a session (called on UserPromptSubmit). */
export function _resolveSubmitWaiters(this: AgentTaskRunner, sessionId: string): void {
  const list = this._submitWaiters.get(sessionId);
  if (!list?.length) return;
  this._submitWaiters.delete(sessionId);
  for (const waiter of list) waiter();
}

export function _beginSessionInjection(
  this: AgentTaskRunner,
  sessionId: string,
  expectedWorkspace: TaskWorkspaceState | null = null,
  quota = false,
): AbortController | null {
  const binding = this._resolveTaskBinding(sessionId);
  if (expectedWorkspace) {
    const bindingFailures = this._staleInjectionBindingChecks(binding, expectedWorkspace);
    if (bindingFailures.length > 0) {
      this._logStaleInjectionBinding(sessionId, expectedWorkspace, bindingFailures);
      return null;
    }
  }

  const nextOperation = binding
    ? {
        operation: this._captureTaskOperation(binding.workspace, `session-injection:${sessionId}`, {
          round: true,
          evaluationAttempt: binding.task.mode === "attached",
        }),
        expectedState: binding.task.state,
        quota,
      }
    : null;
  const existing = this._injectionAbortControllers.get(sessionId);
  // A probe, not a step: may the session's previous injection be reused?
  // Usually it finished in an earlier state or round, so it is refused and
  // replaced below — that refusal stops nothing.
  if (
    existing &&
    !existing.signal.aborted &&
    (this._injectionOperations.get(sessionId)?.quota ?? false) === quota &&
    this._isCurrentInjection(sessionId, existing, { reason: "replaced-by-new-injection" })
  )
    return existing;
  if (existing) this._cancelSessionInjection(sessionId, "superseded-by-new-injection");
  const controller = new AbortController();
  this._injectionAbortControllers.set(sessionId, controller);
  this._injectionOperations.set(sessionId, nextOperation);
  return controller;
}

/** Why the session no longer binds to the workspace an injection was made for. */
export function _staleInjectionBindingChecks(
  this: AgentTaskRunner,
  binding: TaskBinding | null,
  expected: TaskWorkspaceState,
): TaskOperationCheckFailure[] {
  const failures: TaskOperationCheckFailure[] = [];
  const fail = (check: string, expectedValue: unknown, actual: unknown): void => {
    failures.push({ check, expected: expectedValue, actual });
  };
  const current = this._findTaskWorkspace(expected.id);
  if (!current) {
    const exists = !!this._getState?.()?.workspaces.some((candidate) => candidate.id === expected.id);
    fail(exists ? "task" : "workspace", "present", "missing");
  }
  if (!binding) fail("sessionBinding", expected.id, null);
  else if (binding.workspace.id !== expected.id) fail("sessionBinding", expected.id, binding.workspace.id);
  // What the session resolves to now — or, when it resolves to nothing, the
  // task's own current identity, which shows what moved.
  const subject = binding?.workspace ?? current;
  if (!subject) return failures;
  if (subject.task.taskId !== expected.task.taskId) fail("taskId", expected.task.taskId, subject.task.taskId);
  const mode = subject.task.mode || "standard";
  if (mode !== (expected.task.mode || "standard")) fail("mode", expected.task.mode || "standard", mode);
  if (subject.cwd !== expected.cwd) fail("cwd", expected.cwd, subject.cwd);
  if (subject.task.workerPanelId !== expected.task.workerPanelId) {
    fail("workerPanelId", expected.task.workerPanelId, subject.task.workerPanelId);
  }
  if (subject.task.judgePanelId !== expected.task.judgePanelId) {
    fail("judgePanelId", expected.task.judgePanelId, subject.task.judgePanelId);
  }
  if ((subject.task.workerWorkspaceId || "") !== (expected.task.workerWorkspaceId || "")) {
    fail("workerWorkspaceId", expected.task.workerWorkspaceId || "", subject.task.workerWorkspaceId || "");
  }
  return failures;
}

export function _logStaleInjectionBinding(
  this: AgentTaskRunner,
  sessionId: string,
  expected: TaskWorkspaceState,
  failures: readonly TaskOperationCheckFailure[],
): void {
  const current = this._findTaskWorkspace(expected.id);
  const explainedBy = failures
    .filter((failure) => LIFECYCLE_EXPLAINED_CHECKS.has(failure.check))
    .map((failure) => failure.check);
  const details = {
    sessionId,
    workspaceId: expected.id,
    taskId: expected.task.taskId,
    mode: expected.task.mode || "standard",
    state: current?.task.state ?? null,
    pausedFromState: current?.task.pausedFromState || null,
    round: { expected: expected.task.currentRound ?? null, current: current?.task.currentRound ?? null },
    lifecycleEpoch: this._taskLifecycleEpoch.get(expected.id) || 0,
    failedChecks: failures,
    explainedBy,
  };
  if (explainedBy.length > 0) {
    log.debug("task injection rejected for stale workspace binding", details);
    return;
  }
  // The task is still there but the session no longer belongs to it the way
  // the step expected (a moved panel, cwd or Primary): the injection — and
  // the step that wanted it — stops here.
  log.warn("task injection rejected for stale workspace binding", details);
}

export function _isCurrentInjection(
  this: AgentTaskRunner,
  sessionId: string,
  controller: AbortController,
  expectedRefusal?: ExpectedTaskOperationRefusal,
): boolean {
  if (this._disposed || this._injectionAbortControllers.get(sessionId) !== controller || controller.signal.aborted) {
    this._reportCancelledInjection(sessionId, controller);
    return false;
  }
  const operation = this._injectionOperations.get(sessionId);
  return (
    !operation ||
    this._currentTaskOperation(operation.operation, new Set([operation.expectedState]), { expectedRefusal }) !== null
  );
}

/**
 * An in-flight injection found its controller cancelled. Recorded at
 * cancellation (_cancelSessionInjection) and reported only here, by the step
 * that observes it — a finished injection's leftover controller is cancelled
 * on every keystroke and must not log anything.
 */
export function _reportCancelledInjection(this: AgentTaskRunner, sessionId: string, controller: AbortController): void {
  const cancelled = this._cancelledInjections.get(controller);
  if (!cancelled) return;
  this._cancelledInjections.delete(controller);
  const { reason, injection } = cancelled;
  if (!injection) {
    log.debug("task injection cancelled", { sessionId, reason });
    return;
  }
  const workspace = this._findTaskWorkspace(injection.operation.workspaceId);
  const expectedStates = new Set([injection.expectedState]);
  const failures = [
    ...this._staleTaskOperationChecks(injection.operation, workspace, expectedStates),
    { check: "injection", expected: "current", actual: reason },
  ];
  this._reportStaleTaskOperation(
    injection.operation,
    workspace,
    expectedStates,
    failures,
    undefined,
    EXPLAINED_INJECTION_CANCELS.has(reason) ? `injection-${reason}` : undefined,
  );
}

export function _cancelSessionInjection(this: AgentTaskRunner, sessionId: string, reason: InjectionCancelReason): void {
  if (
    !this._injectionAbortControllers.has(sessionId) &&
    !this._injectionOperations.has(sessionId) &&
    !this._injectionCancels.has(sessionId) &&
    !this._submitWaiters.has(sessionId)
  )
    return;
  const controller = this._injectionAbortControllers.get(sessionId);
  if (controller) {
    this._cancelledInjections.set(controller, {
      reason,
      injection: this._injectionOperations.get(sessionId) ?? null,
    });
  }
  this._injectionAbortControllers.delete(sessionId);
  this._injectionOperations.delete(sessionId);
  controller?.abort();
  const cancels = this._injectionCancels.get(sessionId);
  if (cancels) for (const cancel of [...cancels]) cancel();
  const waiters = this._submitWaiters.get(sessionId);
  if (waiters) {
    this._submitWaiters.delete(sessionId);
    for (const waiter of waiters) waiter();
  }
}

/**
 * The session's process was replaced or went away (respawn, restart, retired
 * panel, exit): cancel whatever the runner was typing into it and cross its
 * incarnation. User input never comes through here — see onUserInput.
 * `reason` is diagnostics only: runtime callers leave the default.
 */
export function cancelPendingInput(
  this: AgentTaskRunner,
  sessionId: string,
  reason: "session-exit" | "session-reset" = "session-reset",
): void {
  const managedRestart = (this._managedSessionRestarts.get(sessionId) || 0) > 0;
  // A new process: an empty composer, no turn, no dialog.
  this._sessionActivity.delete(sessionId);
  // The runner's own restart calls back in here; only input or an exit that
  // arrives during it is something else.
  this._cancelSessionInjection(
    sessionId,
    managedRestart && reason === "session-reset" ? "managed-session-restart" : reason,
  );
  if (!managedRestart) {
    this._sessionIncarnations.set(sessionId, (this._sessionIncarnations.get(sessionId) || 0) + 1);
  }
}

export async function _restartTaskSession(this: AgentTaskRunner, sessionId: string): Promise<void> {
  if (!this._restartSession) throw new Error("Session restart is unavailable");
  this._managedSessionRestarts.set(sessionId, (this._managedSessionRestarts.get(sessionId) || 0) + 1);
  try {
    await this._restartSession(sessionId);
  } finally {
    const remaining = (this._managedSessionRestarts.get(sessionId) || 1) - 1;
    if (remaining > 0) this._managedSessionRestarts.set(sessionId, remaining);
    else this._managedSessionRestarts.delete(sessionId);
  }
}

export function _waitForInjectionDelay(
  this: AgentTaskRunner,
  sessionId: string,
  controller: AbortController,
  delayMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (completed: boolean) => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      const list = this._injectionCancels.get(sessionId);
      list?.delete(cancel);
      if (list?.size === 0) this._injectionCancels.delete(sessionId);
      resolve(completed && this._isCurrentInjection(sessionId, controller));
    };
    const cancel = () => {
      finish(false);
      // finish(false) never asks _isCurrentInjection, so the step waiting
      // here would stop without a word. Report once the cancelling call has
      // finished (a pause or an incarnation crossing lands after the cancel).
      queueMicrotask(() => this._reportCancelledInjection(sessionId, controller));
    };
    const cancels = this._injectionCancels.get(sessionId) ?? new Set<() => void>();
    cancels.add(cancel);
    this._injectionCancels.set(sessionId, cancels);
    timer = setTimeout(() => finish(true), delayMs);
  });
}

export function _cancelTaskInjections(this: AgentTaskRunner, workspace: TaskWorkspaceState): void {
  this._cancelSessionInjection(sessionIdFor(workspace, "worker"), "task-left-active-state");
  this._cancelSessionInjection(sessionIdFor(workspace, "judge"), "task-left-active-state");
}

export function dispose(this: AgentTaskRunner): void {
  this._disposed = true;
  for (const watcher of this._taskDirWatchers.values()) watcher.close();
  this._taskDirWatchers.clear();
  for (const timer of this._rateLimitTimers.values()) clearTimeout(timer);
  this._rateLimitTimers.clear();
  for (const timer of this._workLockOverrideTimers.values()) clearTimeout(timer);
  this._workLockOverrideTimers.clear();
  for (const timer of this._periodicWorkLockProbeTimers.values()) clearInterval(timer);
  this._periodicWorkLockProbeTimers.clear();
  this._rateLimitCtx.clear();
  this._judgeRateLimitedUntil.clear();
  this._judgeRateLimitResumeOwners.clear();
  this._dropoutCtx.clear();
  this._standardTaskRunGeneration.clear();
  this._taskLifecycleEpoch.clear();
  this._sessionIncarnations.clear();
  this._managedSessionRestarts.clear();
  this._sessionActivity.clear();
  this._evaluationOwners.clear();
  this._companionVerdictOwners.clear();
  this._rejectOwners.clear();
  const sessionIds = new Set([
    ...this._injectionAbortControllers.keys(),
    ...this._injectionOperations.keys(),
    ...this._injectionCancels.keys(),
    ...this._submitWaiters.keys(),
  ]);
  for (const sessionId of sessionIds) this._cancelSessionInjection(sessionId, "disposed");
}

/**
 * Stream a prompt character-by-character, then send Enter. Used for TUIs
 * that misclassify fast bulk writes as a paste event (Copilot).
 */
export function _typeAndSubmit(
  this: AgentTaskRunner,
  sessionId: string,
  text: string,
  { typingGapMs, submitDelayMs }: { typingGapMs: number; submitDelayMs: number },
  generation: AbortController,
  signal: AbortSignal,
  inputMark: number,
  beforeWrite?: () => void,
): Promise<RunnerWriteOutcome> {
  return new Promise((resolve) => {
    let index = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (outcome: RunnerWriteOutcome) => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      const list = this._injectionCancels.get(sessionId);
      list?.delete(cancel);
      if (list?.size === 0) this._injectionCancels.delete(sessionId);
      resolve(outcome);
    };
    const cancel = () => finish("stopped");
    const cancels = this._injectionCancels.get(sessionId) ?? new Set<() => void>();
    cancels.add(cancel);
    this._injectionCancels.set(sessionId, cancels);
    const typeNext = () => {
      if (!this._isCurrentInjection(sessionId, generation)) {
        finish("stopped");
        return;
      }
      // The user typed between two of our characters, or a dialog came up
      // that our next character would answer: stop at this boundary.
      if (this._userTypedSince(sessionId, inputMark) || this._screenNotAtPrompt(sessionId)) {
        finish("interrupted");
        return;
      }
      if (index >= text.length) {
        timer = setTimeout(() => {
          timer = null;
          if (!this._isCurrentInjection(sessionId, generation)) {
            finish("stopped");
            return;
          }
          if (this._userTypedSince(sessionId, inputMark) || this._screenNotAtPrompt(sessionId)) {
            finish("interrupted");
            return;
          }
          log.trace("typeAndSubmit: sending Enter after type complete", { sessionId });
          this._writeToSession!(sessionId, "\r", signal);
          finish("submitted");
        }, submitDelayMs);
        return;
      }
      if (index === 0) beforeWrite?.();
      this._writeToSession!(sessionId, text[index], signal);
      index += 1;
      timer = setTimeout(() => {
        timer = null;
        typeNext();
      }, typingGapMs);
    };
    typeNext();
  });
}

/**
 * Send text to a PTY using the provider's preferred strategy and resolve only
 * after the final Enter has been written.
 *
 * Polite: before writing it waits for the user (_prepareRunnerWrite), and if
 * the user types while the text is going in, the Enter is withheld and the
 * whole write starts over from that wait — never given up, never a pause.
 */
export async function _writeAndSubmit(
  this: AgentTaskRunner,
  sessionId: string,
  text: string,
  strategy: InjectionStrategy,
  generation = this._beginSessionInjection(sessionId) ?? new AbortController(),
  signal = generation.signal,
  {
    reclear = false,
    startsTurn = true,
    beforeWrite,
  }: { reclear?: boolean; startsTurn?: boolean; beforeWrite?: () => void } = {},
): Promise<void> {
  for (let restarts = 0; ; restarts += 1) {
    // Checked synchronously so a session nobody is typing in is written to in
    // the same tick, exactly as before polite injection existed.
    if (
      this._runnerWriteNeedsPreparation(sessionId, generation, reclear) &&
      !(await this._prepareRunnerWrite(sessionId, generation, strategy, signal, reclear))
    )
      return;
    if (!this._isCurrentInjection(sessionId, generation)) return;
    const outcome = await this._deliverRunnerText(
      sessionId,
      text,
      strategy,
      generation,
      signal,
      startsTurn,
      beforeWrite,
    );
    if (outcome !== "interrupted") {
      // The prompt this injection's /clear was waiting for is in: nothing left to re-clear for.
      const activity = this._activityFor(sessionId);
      if (outcome === "submitted" && startsTurn && activity.clearGeneration === generation) {
        activity.clearGeneration = null;
      }
      return;
    }
    log.info("task injection restarted: the user typed during the runner's write", {
      sessionId,
      restarts: restarts + 1,
      ...this._politeLogContext(sessionId),
    });
  }
}

/**
 * Write `text` and its Enter once. "interrupted" when the user typed while it
 * went in — the Enter is then withheld, because it would submit the user's
 * keys glued to ours. Our text stays in their composer and counts as their
 * pending input from here on.
 */
export function _deliverRunnerText(
  this: AgentTaskRunner,
  sessionId: string,
  text: string,
  strategy: InjectionStrategy,
  generation: AbortController,
  signal: AbortSignal,
  startsTurn: boolean,
  beforeWrite?: () => void,
): Promise<RunnerWriteOutcome> {
  const inputMark = this._sessionActivity.get(sessionId)?.lastInputAt ?? 0;
  const delivered =
    strategy.style === "type"
      ? this._typeAndSubmit(sessionId, text, strategy, generation, signal, inputMark, beforeWrite)
      : this._pasteAndSubmit(sessionId, text, strategy, generation, signal, inputMark, beforeWrite);
  return delivered.then((outcome) => {
    if (outcome === "submitted") this._noteRunnerSubmit(sessionId, startsTurn);
    else if (outcome === "interrupted") this._activityFor(sessionId).pending = true;
    return outcome;
  });
}

export function _pasteAndSubmit(
  this: AgentTaskRunner,
  sessionId: string,
  text: string,
  strategy: InjectionStrategy,
  generation: AbortController,
  signal: AbortSignal,
  inputMark: number,
  beforeWrite?: () => void,
): Promise<RunnerWriteOutcome> {
  if (!this._isCurrentInjection(sessionId, generation)) return Promise.resolve("stopped");
  beforeWrite?.();
  this._writeToSession!(sessionId, text, signal);
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (outcome: RunnerWriteOutcome) => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      const list = this._injectionCancels.get(sessionId);
      list?.delete(cancel);
      if (list?.size === 0) this._injectionCancels.delete(sessionId);
      resolve(outcome);
    };
    const cancel = () => finish("stopped");
    const cancels = this._injectionCancels.get(sessionId) ?? new Set<() => void>();
    cancels.add(cancel);
    this._injectionCancels.set(sessionId, cancels);
    timer = setTimeout(() => {
      timer = null;
      if (!this._isCurrentInjection(sessionId, generation)) {
        finish("stopped");
        return;
      }
      if (this._userTypedSince(sessionId, inputMark) || this._screenNotAtPrompt(sessionId)) {
        finish("interrupted");
        return;
      }
      log.trace("writeAndSubmit: sending Enter", { sessionId, submitDelay: strategy.submitDelayMs });
      this._writeToSession!(sessionId, "\r", signal);
      finish("submitted");
    }, strategy.submitDelayMs);
  });
}

/**
 * Await `step` on behalf of a user action — unless one of the task's runner
 * writes starts waiting for the user first: then stop waiting (`done:
 * false`) and let the step finish in the background. A user's click must
 * not hang for as long as they keep typing in a panel; over the mobile relay
 * a request with no answer after 30 s is dropped.
 */
export async function _awaitUnlessUserDefers<T>(
  this: AgentTaskRunner,
  workspaceId: string,
  step: Promise<T>,
): Promise<{ done: true; value: T } | { done: false }> {
  let release!: () => void;
  const deferred = new Promise<{ done: false }>((resolve) => (release = () => resolve({ done: false })));
  const waiters = this._userActionWaiters.get(workspaceId) ?? new Set<() => void>();
  waiters.add(release);
  this._userActionWaiters.set(workspaceId, waiters);
  try {
    return await Promise.race([step.then((value) => ({ done: true as const, value })), deferred]);
  } finally {
    waiters.delete(release);
    if (waiters.size === 0) this._userActionWaiters.delete(workspaceId);
  }
}

/** A runner write for this session's task started waiting for the user. */
export function _releaseUserActionWaiters(this: AgentTaskRunner, sessionId: string): void {
  const workspaceId = this._resolveTaskBinding(sessionId)?.workspace.id;
  const waiters = workspaceId ? this._userActionWaiters.get(workspaceId) : undefined;
  if (!waiters) return;
  for (const release of [...waiters]) release();
}
