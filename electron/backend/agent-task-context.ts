import { log, LIFECYCLE_EXPLAINED_CHECKS, TASK_ADVANCED_CHECKS, sessionIdFor } from "./agent-task-runner-support.js";
import type {
  TaskWorkspaceState,
  TaskOperationContext,
  TaskOperationCheckFailure,
  ExpectedTaskOperationRefusal,
  TaskRound,
} from "./agent-task-runner-support.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";

export function _advanceTaskLifecycle(this: AgentTaskRunner, workspaceId: string, reason: string): number {
  const epoch = (this._taskLifecycleEpoch.get(workspaceId) || 0) + 1;
  this._taskLifecycleEpoch.set(workspaceId, epoch);
  this._standardTaskRunGeneration.set(workspaceId, (this._standardTaskRunGeneration.get(workspaceId) || 0) + 1);
  this._evaluating.delete(workspaceId);
  this._evaluationOwners.delete(workspaceId);
  this._programmaticJudges.delete(workspaceId);
  this._handlingStandardVerdict.delete(workspaceId);
  this._pendingStandardVerdict.delete(workspaceId);
  this._handlingCompanionVerdict.delete(workspaceId);
  this._companionVerdictOwners.delete(workspaceId);
  this._pendingCompanionVerdict.delete(workspaceId);
  this._judgeRateLimitResumeOwners.delete(workspaceId);
  this._rejectingVerdict.delete(workspaceId);
  this._rejectOwners.delete(workspaceId);
  log.debug("task lifecycle advanced", { workspaceId, lifecycleEpoch: epoch, reason });
  return epoch;
}

export function _beginStandardEvaluation(this: AgentTaskRunner, workspaceId: string): number {
  const generation = (this._standardTaskRunGeneration.get(workspaceId) || 0) + 1;
  this._standardTaskRunGeneration.set(workspaceId, generation);
  return generation;
}

export function _captureTaskOperation(
  this: AgentTaskRunner,
  workspace: TaskWorkspaceState,
  label: string,
  {
    round = false,
    evaluationAttempt = false,
    expectedRefusal,
  }: { round?: boolean; evaluationAttempt?: boolean; expectedRefusal?: ExpectedTaskOperationRefusal } = {},
): TaskOperationContext {
  const task = workspace.task;
  const workerSessionId = sessionIdFor(workspace, "worker");
  const judgeSessionId = sessionIdFor(workspace, "judge");
  return {
    id: this._nextOperationId(),
    label,
    workspaceId: workspace.id,
    taskId: task.taskId,
    mode: task.mode || "standard",
    lifecycleEpoch: this._taskLifecycleEpoch.get(workspace.id) || 0,
    cwd: workspace.cwd,
    workerPanelId: task.workerPanelId,
    judgePanelId: task.judgePanelId,
    workerWorkspaceId: task.workerWorkspaceId || "",
    ...(round ? { round: task.currentRound } : {}),
    checksRound: round,
    ...(evaluationAttempt ? { evaluationAttempt: task.companionEvaluationAttempt } : {}),
    checksEvaluationAttempt: evaluationAttempt,
    sessionEpochs: {
      [workerSessionId]: this._sessionIncarnations.get(workerSessionId) || 0,
      [judgeSessionId]: this._sessionIncarnations.get(judgeSessionId) || 0,
    },
    sessionRoles: { [workerSessionId]: "worker", [judgeSessionId]: "judge" },
    capturedAt: Date.now(),
    ...(expectedRefusal ? { expectedRefusal } : {}),
    rejectedLogged: false,
  };
}

/**
 * Re-validate a captured operation after an await. Returns the current
 * workspace, or null when any identity check fails — the step must stop.
 * `extraFailures` are checks the caller evaluated itself (the standard run
 * generation); `expectedRefusal` marks a call site whose refusal is the
 * normal answer (a probe) rather than a step being stopped.
 */
export function _currentTaskOperation(
  this: AgentTaskRunner,
  operation: TaskOperationContext,
  expectedStates?: ReadonlySet<string>,
  {
    extraFailures = [],
    expectedRefusal,
  }: {
    extraFailures?: readonly TaskOperationCheckFailure[];
    expectedRefusal?: ExpectedTaskOperationRefusal;
  } = {},
): TaskWorkspaceState | null {
  const workspace = this._findTaskWorkspace(operation.workspaceId);
  const failures = [...this._staleTaskOperationChecks(operation, workspace, expectedStates), ...extraFailures];
  if (failures.length === 0) return workspace;
  this._reportStaleTaskOperation(operation, workspace, expectedStates, failures, expectedRefusal);
  return null;
}

/** Every identity check `operation` fails against `workspace`, not just the first. */
export function _staleTaskOperationChecks(
  this: AgentTaskRunner,
  operation: TaskOperationContext,
  workspace: TaskWorkspaceState | null,
  expectedStates?: ReadonlySet<string>,
): TaskOperationCheckFailure[] {
  const failures: TaskOperationCheckFailure[] = [];
  const fail = (check: string, expected: unknown, actual: unknown): void => {
    failures.push({ check, expected, actual });
  };
  if (this._disposed) fail("disposed", false, true);
  const lifecycleEpoch = this._taskLifecycleEpoch.get(operation.workspaceId) || 0;
  if (lifecycleEpoch !== operation.lifecycleEpoch) fail("lifecycleEpoch", operation.lifecycleEpoch, lifecycleEpoch);
  if (!workspace) {
    // _findTaskWorkspace folds "workspace deleted" and "no longer a task
    // workspace" into one null — tell them apart for the log.
    const exists = !!this._getState?.()?.workspaces.some((candidate) => candidate.id === operation.workspaceId);
    if (exists) fail("task", "present", "missing");
    else fail("workspace", "present", "missing");
    return failures;
  }
  const task = workspace.task;
  if (task.taskId !== operation.taskId) fail("taskId", operation.taskId, task.taskId);
  const mode = task.mode || "standard";
  if (mode !== operation.mode) fail("mode", operation.mode, mode);
  // Paths are logged only here, where they are the failed check itself.
  if (workspace.cwd !== operation.cwd) fail("cwd", operation.cwd, workspace.cwd);
  if (task.workerPanelId !== operation.workerPanelId) {
    fail("workerPanelId", operation.workerPanelId, task.workerPanelId);
  }
  if (task.judgePanelId !== operation.judgePanelId) fail("judgePanelId", operation.judgePanelId, task.judgePanelId);
  const workerWorkspaceId = task.workerWorkspaceId || "";
  if (workerWorkspaceId !== operation.workerWorkspaceId) {
    fail("workerWorkspaceId", operation.workerWorkspaceId, workerWorkspaceId);
  }
  if (operation.checksRound && task.currentRound !== operation.round) {
    fail("round", operation.round, task.currentRound);
  }
  if (operation.checksEvaluationAttempt && task.companionEvaluationAttempt !== operation.evaluationAttempt) {
    fail("evaluationAttempt", operation.evaluationAttempt, task.companionEvaluationAttempt);
  }
  for (const [sessionId, incarnation] of Object.entries(operation.sessionEpochs)) {
    const current = this._sessionIncarnations.get(sessionId) || 0;
    if (current === incarnation) continue;
    failures.push({
      check: "sessionIncarnation",
      expected: incarnation,
      actual: current,
      sessionId,
      role: operation.sessionRoles[sessionId],
    });
  }
  if (expectedStates && !expectedStates.has(task.state)) fail("state", [...expectedStates], task.state);
  return failures;
}

/**
 * Log a refused operation once (`rejectedLogged`), with everything needed to
 * tell from strideterm.log alone which check stopped which step: debug when
 * the refusal is explained — the lifecycle moved on, or the operation / call
 * site declared this refusal normal — and warn otherwise. Ids, states and
 * counters only; paths only for a failed cwd check.
 */
export function _reportStaleTaskOperation(
  this: AgentTaskRunner,
  operation: TaskOperationContext,
  workspace: TaskWorkspaceState | null,
  expectedStates: ReadonlySet<string> | undefined,
  failures: readonly TaskOperationCheckFailure[],
  callSiteExpectedRefusal?: ExpectedTaskOperationRefusal,
  extraExplanation?: string,
): void {
  if (operation.rejectedLogged) return;
  operation.rejectedLogged = true;
  const task = workspace?.task;
  const expectedRefusal = callSiteExpectedRefusal ?? operation.expectedRefusal;
  let explainedBy = failures
    .filter((failure) => LIFECYCLE_EXPLAINED_CHECKS.has(failure.check))
    .map((failure) => failure.check);
  if (explainedBy.length === 0 && extraExplanation) explainedBy = [extraExplanation];
  if (
    explainedBy.length === 0 &&
    expectedRefusal &&
    failures.every((failure) => !expectedRefusal.checks || expectedRefusal.checks.has(failure.check))
  ) {
    explainedBy = [expectedRefusal.reason];
  }
  const details = {
    operation: operation.label,
    operationId: operation.id,
    ageMs: Date.now() - operation.capturedAt,
    workspaceId: operation.workspaceId,
    taskId: operation.taskId,
    mode: operation.mode,
    state: task?.state ?? null,
    pausedFromState: task?.pausedFromState || null,
    expectedStates: expectedStates ? [...expectedStates] : null,
    round: { checked: operation.checksRound, expected: operation.round ?? null, current: task?.currentRound ?? null },
    evaluationAttempt: {
      checked: operation.checksEvaluationAttempt,
      expected: operation.evaluationAttempt ?? null,
      current: task?.companionEvaluationAttempt ?? null,
    },
    lifecycleEpoch: {
      expected: operation.lifecycleEpoch,
      current: this._taskLifecycleEpoch.get(operation.workspaceId) || 0,
    },
    failedChecks: failures,
    explainedBy,
    sessions: Object.entries(operation.sessionEpochs).map(([sessionId, incarnation]) => ({
      sessionId,
      role: operation.sessionRoles[sessionId] ?? null,
      expectedIncarnation: incarnation,
      currentIncarnation: this._sessionIncarnations.get(sessionId) || 0,
    })),
  };
  if (explainedBy.length > 0) {
    log.debug("task operation rejected as stale", details);
    return;
  }
  // Nothing says the task moved on, yet this step stops here — and nothing
  // else may be left to drive the task out of its current state.
  log.warn("task operation rejected as stale without a lifecycle change", details);
}

export function captureSessionTaskOperation(
  this: AgentTaskRunner,
  sessionId: string,
  label: string,
): (() => boolean) | null {
  const binding = this._resolveTaskBinding(sessionId);
  if (!binding) return null;
  const workspace = binding.workspace;
  const task = workspace.task;
  const operation = this._captureTaskOperation(workspace, label, {
    round: true,
    evaluationAttempt: task.mode === "attached",
    // The caller (the runtime's rate-limit confirm window, 60 s) only asks
    // whether a deferred hand-off still applies. An agent that printed the
    // limit text and then ended its turn moves the task on through the
    // ordinary idle path inside that window — the hand-off is moot then,
    // and the step that advanced the task drives it.
    expectedRefusal: { reason: "task-advanced-before-deferred-action", checks: TASK_ADVANCED_CHECKS },
  });
  const expectedState = task.state;
  return () => this._currentTaskOperation(operation, new Set([expectedState])) !== null;
}

export function _currentTaskRound(
  this: AgentTaskRunner,
  operation: TaskOperationContext,
  expectedStates?: ReadonlySet<string>,
): { workspace: TaskWorkspaceState; round: TaskRound } | null {
  const workspace = this._currentTaskOperation(operation, expectedStates);
  if (!workspace || !operation.checksRound) return null;
  const rounds = workspace.task.rounds as unknown as TaskRound[];
  const targetRound = operation.round || 1;
  const round = [...(rounds || [])].reverse().find((candidate) => candidate.round === targetRound);
  return round ? { workspace, round } : null;
}

export function _getCurrentStandardTask(
  this: AgentTaskRunner,
  workspaceId: string,
  taskId: string,
  currentRound: number,
  generation: number,
  expectedStates: ReadonlySet<string>,
  operation?: TaskOperationContext,
): TaskWorkspaceState | null {
  const currentGeneration = this._standardTaskRunGeneration.get(workspaceId) || 0;
  const workspace = this._findTaskWorkspace(workspaceId);
  const standardCurrent =
    !this._disposed &&
    currentGeneration === generation &&
    !!workspace &&
    workspace.task.mode !== "attached" &&
    workspace.task.taskId === taskId &&
    workspace.task.currentRound === currentRound &&
    expectedStates.has(workspace.task.state);
  if (!operation) return standardCurrent ? workspace : null;
  // Run the operation's checks even when the standard ones already failed,
  // so the refusal is logged. Most standard checks repeat the operation's
  // own; pass on only those it cannot see.
  const extraFailures: TaskOperationCheckFailure[] = [];
  if (currentGeneration !== generation) {
    extraFailures.push({ check: "standardRunGeneration", expected: generation, actual: currentGeneration });
  }
  if (workspace) {
    const task = workspace.task;
    if (task.mode === "attached" && operation.mode === "attached") {
      extraFailures.push({ check: "mode", expected: "standard", actual: task.mode });
    }
    if (task.taskId !== taskId && taskId !== operation.taskId) {
      extraFailures.push({ check: "taskId", expected: taskId, actual: task.taskId });
    }
    if (task.currentRound !== currentRound && !(operation.checksRound && operation.round === currentRound)) {
      extraFailures.push({ check: "round", expected: currentRound, actual: task.currentRound });
    }
  }
  const current = this._currentTaskOperation(operation, expectedStates, { extraFailures });
  return standardCurrent && current === workspace ? workspace : null;
}

/**
 * Invalidate pending work and pause active attached tasks when their Primary
 * source disappears; preserve already-paused recovery state and mark the
 * missing source visibly.
 */
export function markAttachedSourceMissing(this: AgentTaskRunner, workspaceId: string): void {
  const workspace = this._findTaskWorkspace(workspaceId);
  if (!workspace || workspace.task.mode !== "attached") return;
  const activeStates = new Set(["running", "evaluating", "judge-evaluating", "refreshing", "capturing-context"]);
  if (activeStates.has(workspace.task.state)) {
    workspace.task.pausedFromState = workspace.task.state;
    this._setTaskState(workspace.task, "paused");
  } else {
    this._advanceTaskLifecycle(workspaceId, "attached-source-missing");
    this._cancelTaskInjections(workspace);
  }
  workspace.task.primaryMissing = true;
  void this._logTaskEvent(
    workspace,
    "primary-missing",
    "The Primary conversation's workspace or tab no longer exists — recovery could not re-attach it.",
  );
  this._raiseTaskAlert(
    workspace,
    "failed",
    "Primary conversation no longer exists. Its workspace or tab was closed — this companion task can't continue.",
  );
  this._broadcastState!();
}
