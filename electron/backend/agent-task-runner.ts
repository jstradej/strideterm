/// <reference types="node" />
import { readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { getProvider } from "./providers/provider-registry.js";
import type { ParsedProviderConfig } from "./providers/provider-registry.js";
import type { RateLimitMatch } from "./runtime-utils.js";
import {
  TASK_FILE,
  TODO_FILE,
  JUDGE_TODO_FILE,
  WORK_LOCK_FILE,
  TASK_LOG_FILE,
  promptFileFor,
  HANDOFF_FILE,
  FILE_PROMPT_THRESHOLD,
  taskDir,
  taskDirRel,
  fenceUserInput,
} from "./agent-task-utils.js";
import type { CompanionVerdict } from "./agent-task-utils.js";
import type { ExecResult } from "./agent-task-exec.js";
import { waitForFile } from "./agent-task-files.js";
import type { VerificationRecord } from "./agent-task-files.js";
import type { AppState, RecoveryCandidate } from "../shared/types/state.js";
import type { CompanionRole, TaskState } from "../shared/types/task.js";
import { formatWorkspaceDisplayName } from "../shared/workspace-display.js";
import type { TaskBindingRole } from "../shared/task-states.js";
import {
  log,
  COMPANION_ROLE_DISPLAY_NAMES,
  LIFECYCLE_EXPLAINED_CHECKS,
  EXPLAINED_INJECTION_CANCELS,
  DIALOG_IDLE_SOURCES,
  RUNNER_OWNED_TURN_STATES,
  DIALOG_CLOSING_IDLE_SOURCES,
  TURN_END_IDLE_SOURCES,
  foldTerminalInput,
  shouldUseProgrammaticCopilotJudge,
  buildProgrammaticCopilotJudgeCommand,
  isTaskWorkspace,
  sessionIdFor,
} from "./agent-task-runner-support.js";
import type {
  RuntimeTaskState,
  TaskWorkspaceState,
  TaskOperationContext,
  TaskOperationCheckFailure,
  ExpectedTaskOperationRefusal,
  InjectionCancelReason,
  RunnerWriteOutcome,
  PoliteWaitReason,
  SessionUserActivity,
  TaskStateKind,
  TaskRound,
  RaiseAlertArgs,
  InjectionStrategy,
  TaskBinding,
} from "./agent-task-runner-support.js";
import * as taskContext from "./agent-task-context.js";
import * as taskLifecycle from "./agent-task-lifecycle.js";
import * as taskRejection from "./agent-task-rejection.js";
import * as taskRateLimit from "./agent-task-rate-limit.js";
import * as taskWatcher from "./agent-task-watcher.js";
import * as taskHookEvents from "./agent-task-hook-events.js";
import * as taskJudge from "./agent-task-judge.js";
import * as taskCompanion from "./agent-task-companion.js";
export {
  COMPANION_ROLE_DISPLAY_NAMES,
  foldTerminalInput,
  shouldUseProgrammaticCopilotJudge,
  buildProgrammaticCopilotJudgeCommand,
  sessionIdFor,
} from "./agent-task-runner-support.js";

interface RuntimeDeps {
  writeToSession: (sessionId: string, data: string, signal?: AbortSignal) => void;
  getState: () => AppState | null;
  broadcastState: () => void;
  raiseAlert: (alert: RaiseAlertArgs) => void;
  restartSession: (sessionId: string) => Promise<void>;
  /** Persist current in-memory state to disk. Optional — older callers without
   * a save hook fall back to opportunistic persistence via unrelated mutations.
   * Used by setTaskState so a task that flips to "running" actually survives a
   * crash; without this, recovery on next startup wouldn't see the active
   * state because nothing wrote it to disk. */
  saveState?: () => void;
  /** Whether a session is currently producing output / has a sub-agent active.
   * Used by the judge cycle (Krok 2) to avoid giving up while the judge is
   * provably still working. Optional — absent means "unknown", treated as not
   * busy so behaviour matches the pre-feature runner. */
  isSessionBusy?: (sessionId: string) => boolean;
  /** Whether a session has proven it emits completion/UserPromptSubmit hooks.
   * Gates the verified-injection retry loop (Krok 1): only hook-capable
   * providers can confirm a submit, so non-hook providers keep today's
   * fire-and-forget behaviour. Optional — absent means "not hook-capable". */
  isSessionHookCapable?: (sessionId: string) => boolean;
  /** Whether the session's last output looks like a bare shell prompt — i.e.
   * the agent CLI exited back to its parent shell (forced update / crash /
   * stray `exit`) without the PTY itself dying. Used to detect a mid-task
   * dropout and restart the agent. Optional — absent means "can't tell". */
  isAgentDroppedToShell?: (sessionId: string) => boolean;
  onTaskStateChanged?: (workspaceId: string, state: TaskStateKind) => void;
  onTaskWaitResolved?: (workspaceId: string, sessionId: string) => void;
}

/**
 * Agent Task Runner — orchestrates a worker + judge evaluation loop.
 *
 * Integrates with strideterm's hook-based idle detection: when a worker or
 * judge agent goes idle, runtime calls `onAgentIdle(sessionId)` instead of
 * raising a normal user alert. The task runner then runs verification checks
 * and coordinates the worker–judge cycle.
 */
export class AgentTaskRunner {
  /** workspaceIds currently being evaluated (re-entrance guard) */
  _evaluating = new Set<string>();
  /** Standard evaluation ownership remains distinct from lifecycle epochs. */
  _standardTaskRunGeneration = new Map<string, number>();
  _evaluationOwners = new Map<string, number>();
  /** Lifecycle identity is independent from nested evaluation operation ownership. */
  _taskLifecycleEpoch = new Map<string, number>();
  _sessionIncarnations = new Map<string, number>();
  _managedSessionRestarts = new Map<string, number>();
  _operationSequence = 0;
  /** workspaceIds whose companion verdict is being handled right now — the
   *  attached-mode counterpart of _evaluating. _handleCompanionVerdict awaits
   *  a disk read and (on "continue") a work-lock recreate and a template write
   *  before it moves the task out of judge-evaluating, so two idle signals
   *  arriving back to back would otherwise both pass the state check and each
   *  inject a round into the Primary. */
  _handlingCompanionVerdict = new Map<string, boolean>();
  _companionVerdictOwners = new Map<string, number>();
  /** Turn-boundary idle signals (hook:stop and friends) that arrived while a
   *  NON-boundary pass — idle_prompt / notification, which return without
   *  nudging — held the guard above. Keyed by workspaceId, replayed once that
   *  pass finishes: dropping them leaves the task in judge-evaluating with no
   *  event left to come. Only such upgrades are queued; see the guard. */
  _pendingCompanionVerdict = new Map<string, string>();
  /** workspaceIds with a Send back in flight. rejectTaskVerdict's own state
   *  check can't serialize it: `state` only flips to "running" after the
   *  work-lock recreate awaits, so two fast clicks both pass it, both start a
   *  round, and one's rollback can undo the other's completed send. */
  _rejectingVerdict = new Set<string>();
  _rejectOwners = new Map<string, number>();
  /** per-cwd git init locks to prevent concurrent init */
  _gitInitLocks = new Map<string, Promise<boolean>>();
  /** workspaceIds with a headless programmatic judge in flight */
  _programmaticJudges = new Set<string>();
  _handlingStandardVerdict = new Map<string, { owner: number; idleOnly: boolean }>();
  _pendingStandardVerdict = new Map<string, string>();
  /** scheduled wakeup timers for workspaces in rate-limit hold. Keyed via
   *  _rlKey(workspaceId, role) so the worker and judge schedule/cancel their
   *  resume independently (unifies the former separate worker/judge maps). */
  _rateLimitTimers = new Map<string, NodeJS.Timeout>();
  /** per-(role, workspace) runtime context for the active rate-limit cycle.
   *  Keyed via _rlKey so the worker and judge each get their own retry counter,
   *  sharing the same cap (MAX_RATE_LIMIT_RETRIES) and >12h hard-stop. */
  _rateLimitCtx = new Map<string, { needsRestart: boolean; retries: number }>();
  /** deferred WORK_LOCK-absence checks that override a possibly-false rate-limit hold */
  _workLockOverrideTimers = new Map<string, NodeJS.Timeout>();
  /** recurring WORK_LOCK probes — fire every 30 s while a hold is in effect so a
   * worker that finished after a false-positive detection gets unblocked even if
   * no idle hook ever lands (some Claude versions are unreliable about emitting
   * Stop after the last action). */
  _periodicWorkLockProbeTimers = new Map<string, NodeJS.Timeout>();
  /** Tasks that were in an active state when reconcileOnStartup ran — offered to user for recovery. */
  _startupRecoveryCandidates: RecoveryCandidate[] = [];

  // Injected dependencies (set via init())
  _writeToSession: RuntimeDeps["writeToSession"] | null = null;
  _getState: RuntimeDeps["getState"] | null = null;
  _broadcastState: RuntimeDeps["broadcastState"] | null = null;
  _raiseAlert: RuntimeDeps["raiseAlert"] | null = null;
  _restartSession: RuntimeDeps["restartSession"] | null = null;
  _saveState: RuntimeDeps["saveState"] | null = null;
  _isSessionBusy: RuntimeDeps["isSessionBusy"] | null = null;
  _isSessionHookCapable: RuntimeDeps["isSessionHookCapable"] | null = null;
  _isAgentDroppedToShell: RuntimeDeps["isAgentDroppedToShell"] | null = null;
  _onTaskStateChanged: RuntimeDeps["onTaskStateChanged"] | null = null;
  _onTaskWaitResolved?: RuntimeDeps["onTaskWaitResolved"];

  /** Last prompt text injected into each session (keyed by sessionId), captured
   * by _injectPrompt. Powers the manual "Resend" buttons and the auto-restart
   * re-injection after a dropout. Holds the ORIGINAL full text (not the
   * file-pointer rewrite), so re-injecting reconstructs PROMPT.md as needed. */
  _lastInjected = new Map<string, string>();
  /** Consecutive auto-restart attempts after a detected agent dropout, keyed by
   * sessionId. Reset to 0 once the agent accepts a prompt again
   * (onUserPromptSubmit). Over MAX_DROPOUT_RESTARTS the task is paused. */
  _dropoutCtx = new Map<string, number>();
  /** Restart-then-re-inject cap for an agent that keeps dropping out of agent
   * mode (e.g. a CLI stuck in a forced-update loop). */
  static MAX_DROPOUT_RESTARTS = 3;

  /** Krok 1 — sessions awaiting a UserPromptSubmit confirmation after an inject.
   * onUserPromptSubmit resolves the waiters for the session. */
  _submitWaiters = new Map<string, Array<() => void>>();
  _injectionAbortControllers = new Map<string, AbortController>();
  _injectionOperations = new Map<
    string,
    { operation: TaskOperationContext; expectedState: string; quota: boolean } | null
  >();
  /** Why each cancelled injection was cancelled — see _reportCancelledInjection. */
  _cancelledInjections = new WeakMap<
    AbortController,
    {
      reason: InjectionCancelReason;
      injection: { operation: TaskOperationContext; expectedState: string } | null;
    }
  >();
  _disposed = false;
  /** Krok 8 — fs.watch fallback watchers on task dirs, keyed by workspaceId. */
  _taskDirWatchers = new Map<string, { close: () => void }>();
  /** Krok 9 — per-role rate-limit hold expiry for the judge (worker hold is
   * task.rateLimitedUntil). Keyed by workspaceId. */
  _judgeRateLimitedUntil = new Map<string, number>();
  _judgeRateLimitResumeOwners = new Map<string, number>();
  /** Krok 9c — detection-independent backstop: timestamp of the last prompt
   * injected into the worker session, and the count of consecutive turns that
   * ended almost instantly after it. A run of these is the "Cogitated/Worked
   * for 0s" signature of a rate-limited account that detection missed. */
  _workerInjectAt = new Map<string, number>();
  _shortWorkerTurns = new Map<string, number>();
  static SHORT_WORKER_TURN_MS = 2000;
  static SHORT_WORKER_TURN_THRESHOLD = 3;

  /** The static limits, read through the instance by the extracted modules. */
  get limits(): typeof AgentTaskRunner {
    return AgentTaskRunner;
  }

  /**
   * Late-init with runtime dependencies (avoids circular refs).
   * Called once from runtime.js after all closures are available.
   */
  init({
    writeToSession,
    getState,
    broadcastState,
    raiseAlert,
    restartSession,
    saveState,
    isSessionBusy,
    isSessionHookCapable,
    isAgentDroppedToShell,
    onTaskStateChanged,
    onTaskWaitResolved,
  }: RuntimeDeps): void {
    this._writeToSession = writeToSession;
    this._getState = getState;
    this._broadcastState = broadcastState;
    this._raiseAlert = raiseAlert;
    this._restartSession = restartSession;
    this._saveState = saveState ?? null;
    this._isSessionBusy = isSessionBusy ?? null;
    this._isSessionHookCapable = isSessionHookCapable ?? null;
    this._isAgentDroppedToShell = isAgentDroppedToShell ?? null;
    this._onTaskStateChanged = onTaskStateChanged ?? null;
    this._onTaskWaitResolved = onTaskWaitResolved;

    // Crash-recovery sweep on startup. See _reconcileOnStartup for the full
    // story; the short version is: tasks whose state on disk says they were
    // running when the app last closed get paused and added to a candidate
    // list, which the UI surfaces (or the runtime auto-resolves) so the user
    // can choose whether to re-spawn the agent.
    this._reconcileOnStartup();
  }

  // ---------------------------------------------------------------------------
  // Crash-recovery sweep
  // ---------------------------------------------------------------------------
  //
  // Why this exists:
  //   When the app closes (Quit / window close / OS reboot / power loss),
  //   every PTY process for a running task agent dies with it. The persisted
  //   AppState on disk, however, still says state="running" (or
  //   "judge-evaluating", etc.) because that flag only flips on explicit
  //   lifecycle events, not on process death.
  //
  //   On the next startup we therefore have a contradiction: state says the
  //   task is mid-flight, but no process exists to drive it forward. If we
  //   leave the contradiction in place, two things break:
  //     1. The task never makes progress — there is no agent to do work.
  //     2. UI shows a misleading "running" badge that never resolves.
  //
  //   _reconcileOnStartup flips every such task to "paused" (recording where
  //   it was) and surfaces the list to the user so they can decide whether
  //   to resume. Resume means: re-spawn the PTY and inject a pure-text
  //   recovery prompt. We do NOT use --continue / --resume / any provider
  //   "context restore" flag — the agent re-orients from the artifacts the
  //   previous round wrote to disk (HANDOFF.md, TODO.md, WORK_LOCK,
  //   verdict.json, git history). See buildRecoveryPrompt for the prompt
  //   text for the full protocol.
  // ---------------------------------------------------------------------------

  _reconcileOnStartup(): void {
    const state = this._getState?.();
    if (!state?.workspaces) return;

    // Which task states qualify as "was running when the app closed"?
    //   running           — worker actively coding
    //   evaluating        — between rounds, runner about to spawn judge
    //   judge-evaluating  — judge actively reviewing
    //   refreshing        — worker after periodic context refresh ("shower")
    //
    // Deliberately EXCLUDED:
    //   paused            — user explicitly paused, don't second-guess them
    //   completed/failed  — terminal verdict already issued; reopening should
    //                       go through "Send Back" with explicit feedback,
    //                       not a silent restart that may overwrite verdict.json
    //   idle              — task never started; nothing to recover
    //   brief-ready/awaiting-user — attached-only, user-facing wait states;
    //                       not mid-flight work, so not swept into recovery.
    const ACTIVE = new Set(["running", "evaluating", "judge-evaluating", "refreshing", "capturing-context"]);

    for (const workspace of state.workspaces) {
      if (!isTaskWorkspace(workspace)) continue;
      if (!ACTIVE.has(workspace.task.state)) continue;

      const previousState = workspace.task.state;
      log.info("reconcileOnStartup: pausing task left in active state", {
        workspaceId: workspace.id,
        previousState,
      });
      workspace.task.pausedFromState = previousState;
      this._setTaskState(workspace.task, "paused");
      void this._logTaskEvent(workspace, "task-paused", `Paused on startup (was ${previousState})`);

      this._startupRecoveryCandidates.push({
        taskId: workspace.task.taskId,
        workspaceId: workspace.id,
        workspaceName: workspace.name ?? "",
        profileId: workspace.profileId ?? "default",
        currentRound: workspace.task.currentRound,
        maxRounds: workspace.task.maxRounds,
        previousState,
      });
    }

    // No broadcastState() here — runtime isn't fully initialized yet
    // (getPayload depends on pluginManager etc.). The corrected state
    // will be included in the first natural broadcast after startup.
  }

  /** Returns tasks that were active when the app was last closed, collected at startup. */
  getStartupRecoveryCandidates(): RecoveryCandidate[] {
    return [...this._startupRecoveryCandidates];
  }

  createTaskWorkspace(options: {
    state: Partial<Pick<AppState, "workspaces" | "windowSlots">>;
    description: string;
    cwd: string;
    parentWorkspaceId: string;
    maxRounds?: number;
    name?: string;
    icon?: string;
    color?: string;
    notes?: string;
    workerCommand?: string;
    judgeCommand?: string;
    workerProvider?: ParsedProviderConfig;
    judgeProvider?: ParsedProviderConfig;
    /** Profile of the window that initiated creation. Used when no parent
     * is provided — picking windowSlots[0] instead silently puts the task
     * on the wrong profile in multi-window setups. */
    callerProfileId?: string;
    jiraMcpEnabled?: boolean;
    githubMcpEnabled?: boolean;
    gitlabMcpEnabled?: boolean;
    /** Isolation can only be asked for: the parent workspace's own isolation always applies. */
    isolated?: boolean;
    /** Ids an orchestrator reserved (and persisted) before creating anything, so a restart can
     * find what a half-finished run made. Never accepted from a client. */
    reservedIds?: { workspaceId: string; taskId: string };
  }): TaskWorkspaceState {
    return taskLifecycle.createTaskWorkspace.call(this, options);
  }

  writeInitialFiles(cwd: string, task: RuntimeTaskState): Promise<void> {
    return taskLifecycle.writeInitialFiles.call(this, cwd, task);
  }

  startTask(workspaceId: string): Promise<boolean> {
    return taskLifecycle.startTask.call(this, workspaceId);
  }

  _startTask(workspaceId: string): Promise<boolean> {
    return taskLifecycle._startTask.call(this, workspaceId);
  }

  stopTask(workspaceId: string): boolean {
    return taskLifecycle.stopTask.call(this, workspaceId);
  }

  pauseTask(workspaceId: string): boolean {
    return taskLifecycle.pauseTask.call(this, workspaceId);
  }

  _nextOperationId(): number {
    return taskLifecycle._nextOperationId.call(this);
  }

  _advanceTaskLifecycle(workspaceId: string, reason: string): number {
    return taskContext._advanceTaskLifecycle.call(this, workspaceId, reason);
  }

  _beginStandardEvaluation(workspaceId: string): number {
    return taskContext._beginStandardEvaluation.call(this, workspaceId);
  }

  _captureTaskOperation(
    workspace: TaskWorkspaceState,
    label: string,
    options: { round?: boolean; evaluationAttempt?: boolean; expectedRefusal?: ExpectedTaskOperationRefusal } = {},
  ): TaskOperationContext {
    return taskContext._captureTaskOperation.call(this, workspace, label, options);
  }

  _currentTaskOperation(
    operation: TaskOperationContext,
    expectedStates?: ReadonlySet<string>,
    options: {
      extraFailures?: readonly TaskOperationCheckFailure[];
      expectedRefusal?: ExpectedTaskOperationRefusal;
    } = {},
  ): TaskWorkspaceState | null {
    return taskContext._currentTaskOperation.call(this, operation, expectedStates, options);
  }

  _staleTaskOperationChecks(
    operation: TaskOperationContext,
    workspace: TaskWorkspaceState | null,
    expectedStates?: ReadonlySet<string>,
  ): TaskOperationCheckFailure[] {
    return taskContext._staleTaskOperationChecks.call(this, operation, workspace, expectedStates);
  }

  _reportStaleTaskOperation(
    operation: TaskOperationContext,
    workspace: TaskWorkspaceState | null,
    expectedStates: ReadonlySet<string> | undefined,
    failures: readonly TaskOperationCheckFailure[],
    callSiteExpectedRefusal?: ExpectedTaskOperationRefusal,
    extraExplanation?: string,
  ): void {
    return taskContext._reportStaleTaskOperation.call(
      this,
      operation,
      workspace,
      expectedStates,
      failures,
      callSiteExpectedRefusal,
      extraExplanation,
    );
  }

  captureSessionTaskOperation(sessionId: string, label: string): (() => boolean) | null {
    return taskContext.captureSessionTaskOperation.call(this, sessionId, label);
  }

  _currentTaskRound(
    operation: TaskOperationContext,
    expectedStates?: ReadonlySet<string>,
  ): { workspace: TaskWorkspaceState; round: TaskRound } | null {
    return taskContext._currentTaskRound.call(this, operation, expectedStates);
  }

  _getCurrentStandardTask(
    workspaceId: string,
    taskId: string,
    currentRound: number,
    generation: number,
    expectedStates: ReadonlySet<string>,
    operation?: TaskOperationContext,
  ): TaskWorkspaceState | null {
    return taskContext._getCurrentStandardTask.call(
      this,
      workspaceId,
      taskId,
      currentRound,
      generation,
      expectedStates,
      operation,
    );
  }

  markAttachedSourceMissing(workspaceId: string): void {
    return taskContext.markAttachedSourceMissing.call(this, workspaceId);
  }

  _assertAttachedPrimaryAvailable(workspace: TaskWorkspaceState, action: string): boolean {
    return taskLifecycle._assertAttachedPrimaryAvailable.call(this, workspace, action);
  }

  resumeTask(workspaceId: string): boolean {
    return taskLifecycle.resumeTask.call(this, workspaceId);
  }

  _reconcileAfterResume(
    initialWorkspace: TaskWorkspaceState,
    options: { previousState: string; pausedFromState: string; resumeTo: string },
    operation: TaskOperationContext,
  ): Promise<void> {
    return taskLifecycle._reconcileAfterResume.call(this, initialWorkspace, options, operation);
  }

  resetTask(workspaceId: string, options: { includeIdle?: boolean } = {}): Promise<boolean> {
    return taskLifecycle.resetTask.call(this, workspaceId, options);
  }

  resendLastInstruction(workspaceId: string, role: "worker" | "judge"): Promise<boolean> {
    return taskLifecycle.resendLastInstruction.call(this, workspaceId, role);
  }

  rejectTaskVerdict(workspaceId: string, feedback: string): Promise<boolean> {
    return taskLifecycle.rejectTaskVerdict.call(this, workspaceId, feedback);
  }

  _rejectTaskVerdict(initialWorkspace: TaskWorkspaceState, feedback: string, rejectOwner: number): Promise<boolean> {
    return taskRejection._rejectTaskVerdict.call(this, initialWorkspace, feedback, rejectOwner);
  }

  onAgentIdle(sessionId: string, source = "unknown"): boolean {
    return taskHookEvents.onAgentIdle.call(this, sessionId, source);
  }

  onAgentRateLimited(sessionId: string, match: RateLimitMatch, source = "unknown"): boolean {
    return taskHookEvents.onAgentRateLimited.call(this, sessionId, match, source);
  }

  onWorkerRateLimited(sessionId: string, match: RateLimitMatch, source = "unknown"): boolean {
    return taskHookEvents.onWorkerRateLimited.call(this, sessionId, match, source);
  }

  /** Attached mode — how many rewrites of a malformed/stale companion verdict
   * the runner asks for before pausing. Only a verdict the Companion actually
   * changed costs an attempt (see companionRepairFingerprint), so this is a
   * budget of genuine tries, not of idle signals. */
  static MAX_COMPANION_VERDICT_REPAIRS = 3;

  /** Static-ish constants attached to the class for easy override in tests. */
  static MAX_RATE_LIMIT_RETRIES = 5;
  static RATE_LIMIT_HARD_STOP_MS = 12 * 60 * 60_000;
  static RATE_LIMIT_RESUME_MARGIN_MS = 60_000;
  static RATE_LIMIT_FALLBACK_DELAYS_MS = [30 * 60_000, 60 * 60_000, 120 * 60_000];

  _fallbackRateLimitReset(retriesSoFar: number): Date {
    return taskHookEvents._fallbackRateLimitReset.call(this, retriesSoFar);
  }

  _handleRateLimited(
    workspace: TaskWorkspaceState,
    sessionId: string,
    match: RateLimitMatch,
    source: string,
    role: "worker" | "judge",
  ): boolean {
    return taskRateLimit._handleRateLimited.call(this, workspace, sessionId, match, source, role);
  }

  _clearRateLimitResumeTimer(workspaceId: string, role: "worker" | "judge"): void {
    return taskRateLimit._clearRateLimitResumeTimer.call(this, workspaceId, role);
  }

  _scheduleRateLimitResume(workspaceId: string, resetAt: Date, role: "worker" | "judge"): void {
    return taskRateLimit._scheduleRateLimitResume.call(this, workspaceId, resetAt, role);
  }

  _pauseFromRateLimit(workspace: TaskWorkspaceState, role: "worker" | "judge", reason: string): void {
    return taskRateLimit._pauseFromRateLimit.call(this, workspace, role, reason);
  }

  _resumeFromRateLimit(workspaceId: string): Promise<void> {
    return taskRateLimit._resumeFromRateLimit.call(this, workspaceId);
  }

  _rlKey(workspaceId: string, role: "worker" | "judge"): string {
    return taskRateLimit._rlKey.call(this, workspaceId, role);
  }

  _clearRateLimitCtx(workspaceId: string): void {
    return taskRateLimit._clearRateLimitCtx.call(this, workspaceId);
  }

  _trackShortWorkerTurn(workspace: TaskWorkspaceState): void {
    return taskRateLimit._trackShortWorkerTurn.call(this, workspace);
  }

  _handleJudgeRateLimited(
    workspace: TaskWorkspaceState,
    sessionId: string,
    match: RateLimitMatch,
    source: string,
  ): boolean {
    return taskRateLimit._handleJudgeRateLimited.call(this, workspace, sessionId, match, source);
  }

  _resumeJudgeFromRateLimit(workspaceId: string): Promise<void> {
    return taskRateLimit._resumeJudgeFromRateLimit.call(this, workspaceId);
  }

  // ---------------------------------------------------------------------------
  // Krok 8 — fs.watch backstop (NOT a replacement for hooks)
  // ---------------------------------------------------------------------------
  // Hooks stay the primary signal. This watcher only covers the case where a
  // hook never arrives (incident C: judge stuck → no Stop) or arrives in the
  // wrong state. It watches the FLAT taskDir non-recursively (recursive fs.watch
  // isn't supported on Linux), debounces the unreliable/duplicated events, and
  // ALWAYS re-verifies real disk state before acting. On a path where events
  // aren't delivered (network shares, \\wsl$), fs.watch errors out and we fall
  // back to a slow poll. Everything is unref()'d so it can't hold the process.

  static WATCH_VERDICT_GRACE_MS = 30_000;
  static WATCH_WORKLOCK_GRACE_MS = 120_000;
  static WATCH_POLL_INTERVAL_MS = 10_000;

  /** Krok 1 — how long to wait for a UserPromptSubmit confirmation before
   *  re-sending Enter, and how many times to re-send. Static so tests can
   *  override the timeout without waiting the full 8s × 3 in real time. */
  static SUBMIT_CONFIRM_TIMEOUT_MS = 8000;
  static MAX_RESUBMITS = 2;

  _startTaskDirWatcher(workspace: TaskWorkspaceState): Promise<void> {
    return taskWatcher._startTaskDirWatcher.call(this, workspace);
  }

  _stopTaskDirWatcher(workspaceId: string): void {
    return taskWatcher._stopTaskDirWatcher.call(this, workspaceId);
  }

  _reconcileFromWatcher(
    operation: TaskOperationContext,
    armGrace: (delayMs: number, fire: () => Promise<void>) => void,
    isCurrentWatcher: () => boolean,
  ): Promise<void> {
    return taskWatcher._reconcileFromWatcher.call(this, operation, armGrace, isCurrentWatcher);
  }

  isWorkerCompleted(workspaceId: string): Promise<boolean> {
    return taskWatcher.isWorkerCompleted.call(this, workspaceId);
  }

  _ensureFormatFlag(task: TaskState, workspace: TaskWorkspaceState): Promise<boolean> {
    return taskWatcher._ensureFormatFlag.call(this, task, workspace);
  }

  _recreateWorkLock(workspace: TaskWorkspaceState, context: string): Promise<boolean> {
    return taskWatcher._recreateWorkLock.call(this, workspace, context);
  }

  _clearWorkLockOverrideTimer(workspaceId: string): void {
    return taskWatcher._clearWorkLockOverrideTimer.call(this, workspaceId);
  }

  // Frequency of the periodic WORK_LOCK probe while a hold is active. Set
  // generously — there's no need to react quickly here; a real rate-limit
  // window is hours, and a false-positive hold just means the user waits up
  // to one probe cycle before the judge starts. 5 min is the sweet spot:
  // far enough apart that fs.access calls don't show up in load, close
  // enough that a finished worker is unblocked within a coffee break.
  static PERIODIC_WORK_LOCK_PROBE_MS = 5 * 60_000;

  _startPeriodicWorkLockProbe(workspaceId: string): void {
    return taskWatcher._startPeriodicWorkLockProbe.call(this, workspaceId);
  }

  _stopPeriodicWorkLockProbe(workspaceId: string): void {
    return taskWatcher._stopPeriodicWorkLockProbe.call(this, workspaceId);
  }

  _scheduleWorkLockOverrideCheck(workspaceId: string, sessionId: string): void {
    return taskWatcher._scheduleWorkLockOverrideCheck.call(this, workspaceId, sessionId);
  }

  _performWorkLockOverrideCheck(workspaceId: string, sessionId: string): Promise<void> {
    return taskWatcher._performWorkLockOverrideCheck.call(this, workspaceId, sessionId);
  }

  onSessionExit(sessionId: string, intentional = false): void {
    return taskHookEvents.onSessionExit.call(this, sessionId, intentional);
  }

  _handleAgentDropout(workspace: TaskWorkspaceState, sessionId: string, role: "worker" | "judge"): Promise<void> {
    return taskHookEvents._handleAgentDropout.call(this, workspace, sessionId, role);
  }

  onHookEvent(options: { sessionId?: string; hook?: string; subtype?: string }): boolean {
    return taskHookEvents.onHookEvent.call(this, options);
  }

  _handleQuotaAutoResume(sessionId: string, subtype: string): boolean {
    return taskHookEvents._handleQuotaAutoResume.call(this, sessionId, subtype);
  }

  _handleInterruptedTurn(sessionId: string, hook: string): boolean {
    return taskHookEvents._handleInterruptedTurn.call(this, sessionId, hook);
  }

  _handleJudgePermissionPrompt(sessionId: string): boolean {
    return taskHookEvents._handleJudgePermissionPrompt.call(this, sessionId);
  }

  onSubagentStop(sessionId: string): boolean {
    return taskHookEvents.onSubagentStop.call(this, sessionId);
  }

  onUserPromptSubmit(sessionId: string): boolean {
    return taskHookEvents.onUserPromptSubmit.call(this, sessionId);
  }

  onUserInput(sessionId: string, data?: string | Buffer): void {
    return taskHookEvents.onUserInput.call(this, sessionId, data);
  }

  // ---------------------------------------------------------------------------
  // State management — timing-aware
  // ---------------------------------------------------------------------------

  /**
   * Set task state with automatic timing tracking.
   * Tracks startedAt, pausedAt, totalPausedMs, finishedAt across all transitions.
   */
  _setTaskState(task: RuntimeTaskState, newState: TaskStateKind): void {
    // "capturing-context" is attached-only and counts as active for elapsed
    // timing (plan §6.1); "brief-ready"/"awaiting-user" deliberately do not.
    const ACTIVE = new Set(["running", "evaluating", "judge-evaluating", "refreshing", "capturing-context"]);
    const prev = task.state;
    if (prev !== newState && (newState === "paused" || newState === "completed" || newState === "failed")) {
      const workspaceId = this._workspaceIdForTask(task);
      if (workspaceId) this._advanceTaskLifecycle(workspaceId, `state:${newState}`);
    }
    if (!ACTIVE.has(newState)) {
      const workspace = this._findTaskWorkspace(this._workspaceIdForTask(task) ?? "");
      if (workspace) this._cancelTaskInjections(workspace);
    }
    const now = Date.now();

    // Fresh start from idle
    if (prev === "idle" && ACTIVE.has(newState)) {
      task.startedAt = now as unknown as string;
      task.totalPausedMs = 0;
      task.pausedAt = null;
      task.finishedAt = null;
    }

    // Active → non-active (paused/completed/failed): record pause start
    if (ACTIVE.has(prev) && !ACTIVE.has(newState) && newState !== "idle") {
      task.pausedAt = now as unknown as string;
      if (newState === "completed" || newState === "failed") {
        task.finishedAt = now as unknown as string;
      }
    }

    // Non-active → active (resume): accumulate paused time
    if (!ACTIVE.has(prev) && prev !== "idle" && ACTIVE.has(newState) && task.pausedAt) {
      task.totalPausedMs = (task.totalPausedMs || 0) + (now - (task.pausedAt as unknown as number));
      task.pausedAt = null;
      task.finishedAt = null;
    }

    // Reset to idle: clear timing
    if (newState === "idle") {
      task.startedAt = null;
      task.totalPausedMs = 0;
      task.pausedAt = null;
      task.finishedAt = null;
    }

    task.state = newState;

    // Krok 8 — keep the fs.watch backstop armed only while the task is active.
    const wsId = this._workspaceIdForTask(task);
    if (wsId) {
      if (ACTIVE.has(newState)) {
        const ws = this._findTaskWorkspace(wsId);
        if (ws) void this._startTaskDirWatcher(ws);
      } else {
        this._stopTaskDirWatcher(wsId);
      }
    }

    if (wsId && prev !== newState) {
      try {
        this._onTaskStateChanged?.(wsId, newState);
      } catch (error) {
        log.warn("task state listener failed", { workspaceId: wsId, error: (error as Error)?.name });
      }
    }

    // Persist immediately on lifecycle transitions so a hard kill (Force-quit,
    // power loss) doesn't leave the on-disk state stale. Without this, the
    // crash-recovery sweep on next startup wouldn't see the task as ACTIVE
    // because the in-memory "running" flag never reached disk.
    this._saveState?.();
  }

  /** Resolve the workspaceId owning a given task object (reference equality). */
  _workspaceIdForTask(task: RuntimeTaskState): string | null {
    const state = this._getState?.();
    const ws = state?.workspaces.find((w) => isTaskWorkspace(w) && w.task === task);
    return ws?.id ?? null;
  }

  /**
   * Ensure a "running" round chip exists for the current worker iteration.
   * Idempotent: if the last round is already "running", returns it; otherwise
   * pushes a fresh round {round: currentRound, action: "running"}. A "round"
   * is one full worker → checks → judge cycle; it only advances when the
   * judge sends the worker back (or the user rejects the verdict). Check
   * failures re-prompt within the same round, so no new chip is pushed.
   */
  _ensureRunningRound(task: RuntimeTaskState): TaskRound {
    const rounds = task.rounds as unknown as TaskRound[];
    const last = rounds?.[rounds.length - 1];
    if (last && last.action === "running") return last;
    const targetRound = task.currentRound || 1;
    // Krok 12 — after a judge-requested → pause → resume sequence the runner
    // can re-enter this for the SAME round number; pushing a fresh chip then
    // renders as a duplicate (ROUNDS "1 1"). Reactivate the existing chip
    // instead. currentRound is always incremented BEFORE ensureRunningRound on
    // a genuine new round, so a real round advance still pushes a new chip.
    if (last && last.round === targetRound) {
      last.action = "running";
      return last;
    }
    const round: TaskRound = {
      round: targetRound,
      startedAt: new Date().toISOString(),
      checks: [],
      judgeVerdict: null,
      judgeReason: "",
      action: "running",
    };
    if (!Array.isArray(task.rounds)) task.rounds = [];
    (task.rounds as unknown as TaskRound[]).push(round);
    return round;
  }

  // ---------------------------------------------------------------------------
  // State queries
  // ---------------------------------------------------------------------------

  getTaskState(workspaceId: string): RuntimeTaskState | null {
    const workspace = this._findTaskWorkspace(workspaceId);
    return workspace?.task || null;
  }

  /**
   * The roles whose terminal is sitting on a dialog (typically the agent's
   * directory-trust prompt) that only the user can answer. Read from the
   * runner's own per-session screen state, never from terminal text.
   */
  getAwaitingUserRoles(workspaceId: string): Array<"worker" | "judge"> {
    const workspace = this._findTaskWorkspace(workspaceId);
    if (!workspace || workspace.task.mode === "attached") return [];
    const roles: Array<"worker" | "judge"> = [];
    for (const role of ["worker", "judge"] as const) {
      if (this._sessionActivity.get(sessionIdFor(workspace, role))?.uiState === "dialog") roles.push(role);
    }
    return roles;
  }

  /**
   * Return the idle timeout (ms) for a given task session, based on the
   * provider configured for that panel (worker or judge).
   */
  getIdleTimeout(sessionId: string): number | null {
    const binding = this._resolveTaskBinding(sessionId);
    if (!binding) return null;
    const { task, role } = binding;
    // Attached tasks never set workerProviderConfig (the Primary's provider
    // is not ours to manage) — this correctly falls back to null, letting
    // the caller use its generic default idle detection for that session.
    const config = role === "worker" ? task.workerProviderConfig : task.judgeProviderConfig;
    if (!config?.providerId) return null;
    try {
      return getProvider(config.providerId).idleTimeoutMs;
    } catch {
      return null;
    }
  }

  /**
   * Returns serializable snapshot of all task workspaces for payload broadcast.
   */
  getTaskSnapshot(): Record<string, unknown> {
    const state = this._getState?.();
    const result: Record<string, unknown> = {};
    if (!state) return result;
    for (const workspace of state.workspaces) {
      if (!isTaskWorkspace(workspace)) continue;
      const task = workspace.task;
      result[workspace.id] = {
        taskId: task.taskId,
        description: task.description,
        verifiedHead: task.verifiedHead,
        state: task.state,
        currentRound: task.currentRound,
        maxRounds: task.maxRounds,
        showerInterval: task.showerInterval,
        workerPanelId: task.workerPanelId,
        judgePanelId: task.judgePanelId,
        rounds: task.rounds,
        lastShowerRound: task.lastShowerRound || 0,
        workerProviderConfig: task.workerProviderConfig || null,
        judgeProviderConfig: task.judgeProviderConfig || null,
        judgeExecutionMode: shouldUseProgrammaticCopilotJudge(
          task.judgeProviderConfig,
          process.platform,
          workspace.sandboxEnabled === true,
        )
          ? "headless-copilot"
          : "interactive",
        judgeProgrammaticRunning: this._programmaticJudges.has(workspace.id),
        startedAt: task.startedAt || null,
        totalPausedMs: task.totalPausedMs || 0,
        pausedAt: task.pausedAt || null,
        finishedAt: task.finishedAt || null,
        // Attached mode (Companion loop) — undefined/"standard" for every
        // pre-existing task, so this is purely additive for the renderer.
        mode: task.mode || "standard",
        workerWorkspaceId: task.workerWorkspaceId || "",
        companionRole: task.companionRole || null,
        companionFocus: task.companionFocus || "",
        contextApprovedAt: task.contextApprovedAt || null,
        companionPhase: task.companionPhase || null,
        pendingQuestions: task.pendingQuestions || [],
        lastCompanionVerdict: task.lastCompanionVerdict || null,
      };
    }
    return result;
  }

  _evaluateWorker(initialWorkspace: TaskWorkspaceState): Promise<void> {
    return taskJudge._evaluateWorker.call(this, initialWorkspace);
  }

  _evaluateWorkerBody(
    initialWorkspace: TaskWorkspaceState,
    generation: number,
    operation: TaskOperationContext,
  ): Promise<void> {
    return taskJudge._evaluateWorkerBody.call(this, initialWorkspace, generation, operation);
  }

  _handleJudgeVerdict(
    initialWorkspace: TaskWorkspaceState,
    source = "manual",
    operation?: TaskOperationContext,
  ): Promise<void> {
    return taskJudge._handleJudgeVerdict.call(this, initialWorkspace, source, operation);
  }

  createCompanionTaskWorkspace(options: {
    state: Partial<Pick<AppState, "workspaces" | "windowSlots">>;
    workerWorkspaceId: string;
    workerPanelId: string;
    /** Informational only (plan §7) — used for injection-strategy/idle-timeout
     * lookups on the existing Primary session. Never used to build a command. */
    primaryProvider?: ParsedProviderConfig | null;
    companionRole: CompanionRole;
    companionProvider: ParsedProviderConfig;
    /** Full CLI command that replaces the one built from companionProvider. */
    companionCommand?: string;
    focus?: string;
    maxRounds?: number;
    /** Skip the "Brief ready" gate — see TaskState.autoStartAfterCapture. */
    autoStartAfterCapture?: boolean;
    callerProfileId?: string;
  }): TaskWorkspaceState {
    return taskCompanion.createCompanionTaskWorkspace.call(this, options);
  }

  writeCompanionFiles(cwd: string, task: RuntimeTaskState): Promise<void> {
    return taskCompanion.writeCompanionFiles.call(this, cwd, task);
  }

  _startAttachedTask(
    initialWorkspace: TaskWorkspaceState,
    inheritedOperation?: TaskOperationContext,
  ): Promise<boolean> {
    return taskCompanion._startAttachedTask.call(this, initialWorkspace, inheritedOperation);
  }

  _onAttachedAgentIdle(
    workspace: TaskWorkspaceState,
    role: TaskBindingRole,
    sessionId: string,
    source: string,
  ): boolean {
    return taskCompanion._onAttachedAgentIdle.call(this, workspace, role, sessionId, source);
  }

  _checkCaptureReadiness(
    initialWorkspace: TaskWorkspaceState,
    sessionId: string,
    inheritedOperation?: TaskOperationContext,
  ): Promise<void> {
    return taskCompanion._checkCaptureReadiness.call(this, initialWorkspace, sessionId, inheritedOperation);
  }

  _evaluateCompanionRound(
    initialWorkspace: TaskWorkspaceState,
    inheritedOperation?: TaskOperationContext,
  ): Promise<void> {
    return taskCompanion._evaluateCompanionRound.call(this, initialWorkspace, inheritedOperation);
  }

  _collectPreviousCompanionFindingIds(task: RuntimeTaskState): string[] {
    return taskCompanion._collectPreviousCompanionFindingIds.call(this, task);
  }

  _companionVerdictExpectation(task: RuntimeTaskState): {
    role: string;
    phase: string;
    round: number;
    evaluationAttempt?: number;
  } {
    return taskCompanion._companionVerdictExpectation.call(this, task);
  }

  _companionVerdictAlreadyHandled(task: RuntimeTaskState): boolean {
    return taskCompanion._companionVerdictAlreadyHandled.call(this, task);
  }

  _requestCompanionEvaluation(
    workspace: TaskWorkspaceState,
    phase: "baseline" | "round-review" | "recovery",
    verification: VerificationRecord | null,
    inheritedOperation?: TaskOperationContext,
  ): Promise<void> {
    return taskCompanion._requestCompanionEvaluation.call(this, workspace, phase, verification, inheritedOperation);
  }

  _handleCompanionVerdict(
    initialWorkspace: TaskWorkspaceState,
    source = "manual",
    operation?: TaskOperationContext,
  ): Promise<void> {
    return taskCompanion._handleCompanionVerdict.call(this, initialWorkspace, source, operation);
  }

  _demandCompletionEvidence(
    initialWorkspace: TaskWorkspaceState,
    verdict: CompanionVerdict,
    observedEvidence: string,
    inheritedOperation?: TaskOperationContext,
  ): Promise<void> {
    return taskCompanion._demandCompletionEvidence.call(
      this,
      initialWorkspace,
      verdict,
      observedEvidence,
      inheritedOperation,
    );
  }

  _reconcileAttachedAfterResume(
    initialWorkspace: TaskWorkspaceState,
    options: { previousState: string; pausedFromState: string; resumeTo: string },
    operation: TaskOperationContext,
  ): Promise<void> {
    return taskCompanion._reconcileAttachedAfterResume.call(this, initialWorkspace, options, operation);
  }

  isCompanionAnswerInFlight(workspaceId: string): boolean {
    return taskCompanion.isCompanionAnswerInFlight.call(this, workspaceId);
  }

  answerCompanionTask(workspaceId: string, questionIds: string[], answer: string): Promise<boolean> {
    return taskCompanion.answerCompanionTask.call(this, workspaceId, questionIds, answer);
  }

  _answerCompanionTask(workspaceId: string, questionIds: string[], answer: string): Promise<boolean> {
    return taskCompanion._answerCompanionTask.call(this, workspaceId, questionIds, answer);
  }

  _runProgrammaticCopilotJudge(workspace: TaskWorkspaceState, prompt: string): Promise<ExecResult> {
    return taskJudge._runProgrammaticCopilotJudge.call(this, workspace, prompt);
  }

  cleanupTaskFiles(cwd: string, taskId: string): Promise<void> {
    return taskJudge.cleanupTaskFiles.call(this, cwd, taskId);
  }

  _shouldShower(task: RuntimeTaskState): boolean {
    return taskJudge._shouldShower.call(this, task);
  }

  /**
   * Perform a shower: ask worker to write handoff summary, restart session
   * with fresh context seeded from the handoff file.
   *
   * Inspired by codex-runner's shower mode — prevents context degradation
   * in long-running agent sessions.
   *
   * Flow:
   *  1. Write handoff request to file
   *  2. Inject short directive: "write handoff summary"
   *  3. Wait for handoff file (with timeout)
   *  4. Kill worker session, restart fresh
   *  5. Inject resume prompt with handoff context + last judge instructions
   */
  async _performShower(workspace: TaskWorkspaceState): Promise<boolean> {
    const operation = this._captureTaskOperation(workspace, "worker-shower", { round: true });
    const initialWorkspace = this._currentTaskOperation(operation, new Set(["refreshing"]));
    if (!initialWorkspace) return false;
    let task = initialWorkspace.task;
    const workspaceId = initialWorkspace.id;
    const workerSessionId = sessionIdFor(initialWorkspace, "worker");
    const dir = taskDir(initialWorkspace.cwd, task.taskId);
    const relDir = taskDirRel(task.taskId);

    log.info("shower mode: starting worker context refresh", {
      workspaceId,
      round: task.currentRound,
      lastShower: task.lastShowerRound || 0,
    });

    // Step 1: Write handoff request instructions to file
    const handoffRequestPath = path.join(dir, "SHOWER_REQUEST.md");
    const handoffPath = path.join(dir, HANDOFF_FILE);
    const handoffRequest = `# Handoff Request

Write a concise handoff summary to \`${relDir}/${HANDOFF_FILE}\` now.

Include:
1. What you have accomplished so far
2. What remains to be done (reference ${relDir}/TODO.md)
3. Key decisions or context a fresh session would need
4. Any blockers or issues encountered

Use \`cat > ${relDir}/${HANDOFF_FILE} <<'HANDOFF_EOF'\` to write the file.
After writing the file, stop and wait.

Do NOT continue working on the task — only write the handoff summary.`;

    try {
      await writeFile(handoffRequestPath, handoffRequest, "utf8");
    } catch (err: unknown) {
      log.error("shower mode: failed to write handoff request", { workspaceId, err: (err as Error)?.message });
      return false;
    }
    const afterRequestWrite = this._currentTaskOperation(operation, new Set(["refreshing"]));
    if (!afterRequestWrite) return false;

    // Step 2: Inject short directive to worker.
    // Krok 11 — route through _injectPrompt so the directive uses the
    // per-provider injection strategy and the verified submit + retry (Krok 1),
    // instead of a raw write + fixed 200ms Enter that can drop the Enter.
    const directive = `Read ${relDir}/SHOWER_REQUEST.md and follow it now. Write the handoff summary to ${relDir}/${HANDOFF_FILE}. After the file is written, stop and wait.`;
    if (!(await this._injectPrompt(workerSessionId, directive, afterRequestWrite))) return false;
    if (!this._currentTaskOperation(operation, new Set(["refreshing"]))) return false;

    log.debug("shower mode: handoff directive sent, waiting for handoff file", { workspaceId });

    // Step 3: Wait for handoff file (poll with timeout)
    const injection = this._injectionAbortControllers.get(workerSessionId);
    const handoffWritten = await waitForFile(handoffPath, 120_000); // 2 min timeout
    const afterHandoffWait = this._currentTaskOperation(operation, new Set(["refreshing"]));
    if (!afterHandoffWait || !injection || !this._isCurrentInjection(workerSessionId, injection)) {
      return false;
    }
    if (!handoffWritten) {
      log.warn("shower mode: handoff file not written within timeout, skipping shower", { workspaceId });
      // Clean up request file
      await rm(handoffRequestPath, { force: true }).catch(() => {});
      return false;
    }

    log.info("shower mode: handoff file detected, restarting worker session", { workspaceId });

    // Step 4: Restart worker session
    if (!this._restartSession) {
      log.warn("shower mode: restartSession not available, skipping", { workspaceId });
      return false;
    }
    // The user may be talking to the Worker: the restart would cut them off
    // mid-turn. Let them finish (and get their answer) first — never a pause.
    if (
      this._politeWaitReason(workerSessionId) !== null &&
      !(await this._awaitPoliteWindow(workerSessionId, injection))
    ) {
      return false;
    }

    try {
      await this._restartTaskSession(workerSessionId);
      if (!this._currentTaskOperation(operation, new Set(["refreshing"]))) return false;
      log.info("shower mode: worker session restarted", { workspaceId });
    } catch (err: unknown) {
      if (!this._currentTaskOperation(operation, new Set(["refreshing"]))) return false;
      log.error("shower mode: failed to restart worker session", { workspaceId, err: (err as Error)?.message });
      return false;
    }

    // Step 5: Build and inject resume prompt with handoff context
    let handoffContent = "";
    try {
      handoffContent = await readFile(handoffPath, "utf8");
    } catch (err: unknown) {
      if (!this._currentTaskOperation(operation, new Set(["refreshing"]))) return false;
      log.warn("shower mode: could not read handoff file after restart", { workspaceId, err: (err as Error)?.message });
    }
    const afterHandoffRead = this._currentTaskOperation(operation, new Set(["refreshing"]));
    if (!afterHandoffRead) return false;
    task = afterHandoffRead.task;

    const resumePrompt = this._buildShowerResumePrompt(task, handoffContent);

    // Write the resume prompt to the worker's prompt file — it will be
    // injected via file-based prompt when the new session goes idle
    // (promptSent is reset below). Shower only ever refreshes the worker.
    const promptFilePath = path.join(dir, promptFileFor("worker"));
    try {
      await writeFile(promptFilePath, resumePrompt, "utf8");
      log.debug("shower mode: resume prompt written to file", { workspaceId, promptLength: resumePrompt.length });
    } catch (err: unknown) {
      if (!this._currentTaskOperation(operation, new Set(["refreshing"]))) return false;
      log.warn("shower mode: failed to write resume prompt file", { workspaceId, err: (err as Error)?.message });
    }
    if (!this._currentTaskOperation(operation, new Set(["refreshing"]))) return false;

    // Wait briefly for the new session to be ready before injecting
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const beforeCommit = this._currentTaskOperation(operation, new Set(["refreshing"]));
    if (!beforeCommit) return false;
    task = beforeCommit.task;

    // Store the resume prompt so the next onAgentIdle sends it instead of the initial prompt
    task.showerResumePrompt = resumePrompt;
    task.lastShowerRound = task.currentRound;
    task.promptSent = false; // Reset — triggers prompt injection on next idle

    // Clean up ephemeral shower files
    if (!this._currentTaskOperation(operation, new Set(["refreshing"]))) return false;
    await rm(handoffRequestPath, { force: true }).catch(() => {});

    const completed = this._currentTaskOperation(operation, new Set(["refreshing"]));
    if (!completed) return false;
    log.info("shower mode: context refresh complete", {
      workspaceId,
      round: completed.task.currentRound,
      handoffLength: handoffContent.length,
    });

    return true;
  }

  /**
   * Build the prompt for a worker session that was just restarted via shower mode.
   * Includes task description, handoff context, and last judge instructions.
   */
  _buildShowerResumePrompt(task: RuntimeTaskState, handoffContent: string): string {
    const dir = taskDirRel(task.taskId);
    const parts = [
      `You are the worker in a supervised coding loop (session refreshed for context clarity).`,
      "",
      `Task:\n${task.description ? fenceUserInput(task.description) : "(See " + dir + "/" + TASK_FILE + ")"}`,
      "",
      "## Handoff from previous session",
      "",
      handoffContent || "(No handoff summary available — read the task files to catch up.)",
      "",
    ];

    if (task.lastJudgeInstructions) {
      parts.push("## Last judge feedback", "", task.lastJudgeInstructions, "");
    }

    parts.push(
      "## Rules",
      `- **Commit your changes** regularly with clear commit messages. The judge reviews git diffs. Do NOT push.`,
      `- Read and obey \`${dir}/${TODO_FILE}\` and \`${dir}/${WORK_LOCK_FILE}\`.`,
      `- Ignore \`${dir}/${JUDGE_TODO_FILE}\` — that file belongs to the judge.`,
      `- Continue working from where the previous session left off.`,
      `- Update \`${dir}/${TODO_FILE}\` as you make progress.`,
      `- Before finishing, complete the verification checklist in \`${dir}/${TASK_FILE}\`.`,
      `- Remove \`${dir}/${WORK_LOCK_FILE}\` only when you have verified everything passes.`,
      `- Do not ask the human whether you should continue. The judge decides that.`,
      `- When you are done, simply stop. A judge will independently verify your work.`,
    );

    return parts.join("\n");
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  _findTaskWorkspace(workspaceId: string): TaskWorkspaceState | null {
    const state = this._getState?.();
    if (!state) return null;
    const workspace = state.workspaces.find((w) => w.id === workspaceId);
    if (!workspace || !isTaskWorkspace(workspace)) return null;
    return workspace;
  }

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
  _resolveTaskBinding(sessionId: string): TaskBinding | null {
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
  async _clearSessionContext(sessionId: string, workspace: TaskWorkspaceState): Promise<boolean> {
    this._deliveriesInFlight.set(sessionId, (this._deliveriesInFlight.get(sessionId) ?? 0) + 1);
    try {
      return await this._clearSessionContextNow(sessionId, workspace);
    } finally {
      const remaining = (this._deliveriesInFlight.get(sessionId) ?? 1) - 1;
      if (remaining > 0) this._deliveriesInFlight.set(sessionId, remaining);
      else this._deliveriesInFlight.delete(sessionId);
    }
  }

  async _clearSessionContextNow(sessionId: string, workspace: TaskWorkspaceState): Promise<boolean> {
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
  async _injectPrompt(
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

  async _injectPromptNow(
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
          confirmation = this._startSubmitConfirmation(sessionId, AgentTaskRunner.SUBMIT_CONFIRM_TIMEOUT_MS);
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
        if (rewrites <= AgentTaskRunner.MAX_UNCONFIRMED_REWRITES) continue;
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
    const MAX_RESUBMITS = AgentTaskRunner.MAX_RESUBMITS;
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
  async _awaitSubmitConfirmation(
    sessionId: string,
    generation: AbortController,
    firstConfirmation: Promise<boolean>,
    injection: string,
    strategy: InjectionStrategy,
  ): Promise<"confirmed" | "unconfirmed" | "rewrite" | "stopped"> {
    if (await this._confirmedInjection(sessionId, generation, firstConfirmation, 0, injection, strategy)) {
      return "confirmed";
    }
    for (let attempt = 1; attempt <= AgentTaskRunner.MAX_RESUBMITS; attempt++) {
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
      const confirmed = this._waitForSubmitConfirmation(sessionId, AgentTaskRunner.SUBMIT_CONFIRM_TIMEOUT_MS);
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
  async _settleUnconfirmedSubmit(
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

  async _confirmedInjection(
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
  _waitForSubmitConfirmation(sessionId: string, timeoutMs: number): Promise<boolean> {
    return this._startSubmitConfirmation(sessionId, timeoutMs).promise;
  }

  /** Same waiter, with a way to withdraw it (a restarted write starts a fresh one). */
  _startSubmitConfirmation(sessionId: string, timeoutMs: number): { promise: Promise<boolean>; cancel: () => void } {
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
  _resolveSubmitWaiters(sessionId: string): void {
    const list = this._submitWaiters.get(sessionId);
    if (!list?.length) return;
    this._submitWaiters.delete(sessionId);
    for (const waiter of list) waiter();
  }

  _beginSessionInjection(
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
  _staleInjectionBindingChecks(binding: TaskBinding | null, expected: TaskWorkspaceState): TaskOperationCheckFailure[] {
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

  _logStaleInjectionBinding(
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

  _isCurrentInjection(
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
  _reportCancelledInjection(sessionId: string, controller: AbortController): void {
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

  _cancelSessionInjection(sessionId: string, reason: InjectionCancelReason): void {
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
  cancelPendingInput(sessionId: string, reason: "session-exit" | "session-reset" = "session-reset"): void {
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

  async _restartTaskSession(sessionId: string): Promise<void> {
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

  _waitForInjectionDelay(sessionId: string, controller: AbortController, delayMs: number): Promise<boolean> {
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

  _cancelTaskInjections(workspace: TaskWorkspaceState): void {
    this._cancelSessionInjection(sessionIdFor(workspace, "worker"), "task-left-active-state");
    this._cancelSessionInjection(sessionIdFor(workspace, "judge"), "task-left-active-state");
  }

  dispose(): void {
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
  _typeAndSubmit(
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

  _injectionCancels = new Map<string, Set<() => void>>();

  /**
   * Send text to a PTY using the provider's preferred strategy and resolve only
   * after the final Enter has been written.
   *
   * Polite: before writing it waits for the user (_prepareRunnerWrite), and if
   * the user types while the text is going in, the Enter is withheld and the
   * whole write starts over from that wait — never given up, never a pause.
   */
  async _writeAndSubmit(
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
  _deliverRunnerText(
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

  _pasteAndSubmit(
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

  // ---------------------------------------------------------------------------
  // Polite injection — the user's keystrokes never pause or stall a task
  // ---------------------------------------------------------------------------
  //
  // Typing into a task panel used to pause the task, and (since 3.0.6) to
  // cross the session's incarnation, which silently killed whatever step was in
  // flight. Now a keystroke only (1) defers the runner's next write into that
  // session and (2) withholds the Enter of a write that is going in at that very
  // moment. Before every runner write into a task session:
  //   a. wait until the user has left the session alone for USER_QUIET_MS;
  //   b. if they left text in the composer, submit it for them — only once the
  //      agent's turn is over and never while a dialog is open;
  //   c. wait until the agent has answered that message;
  //   d. write — and start over from (a) if the user types during the write.
  // Every wait ends at once on a lifecycle change: it sleeps on the injection's
  // cancel list, which Pause / Stop / Reset / completion / a retired session
  // all trigger, and re-validates the injection's operation on every tick.

  /** How long the user must have left a session alone before the runner writes into it. */
  static USER_QUIET_MS = 10_000;
  /** How often a polite wait re-checks a session while it waits on the agent or a dialog. */
  static POLITE_POLL_MS = 500;
  /** A turn with no busy output for this long counts as over even without its idle signal. */
  static TURN_QUIET_FALLBACK_MS = 30_000;
  /** A polite wait this long is logged at warn (and again every interval) — never a silent stall. */
  static POLITE_WAIT_WARN_MS = 5 * 60_000;

  _sessionActivity = new Map<string, SessionUserActivity>();
  /** User actions (Start, Send back, answer) waiting on their own runner write, per task workspace. */
  _userActionWaiters = new Map<string, Set<() => void>>();

  /**
   * Await `step` on behalf of a user action — unless one of the task's runner
   * writes starts waiting for the user first: then stop waiting (`done:
   * false`) and let the step finish in the background. A user's click must
   * not hang for as long as they keep typing in a panel; over the mobile relay
   * a request with no answer after 30 s is dropped.
   */
  async _awaitUnlessUserDefers<T>(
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
  _releaseUserActionWaiters(sessionId: string): void {
    const workspaceId = this._resolveTaskBinding(sessionId)?.workspace.id;
    const waiters = workspaceId ? this._userActionWaiters.get(workspaceId) : undefined;
    if (!waiters) return;
    for (const release of [...waiters]) release();
  }

  /**
   * Run a user action whose runner writes may have to wait for the user. It
   * answers with its own result when that comes quickly; once a write waits,
   * it answers "accepted" and the rest goes on in the background, where a
   * failure is still logged and raised as a task alert.
   */
  async _runUserAction(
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
  /** Sessions with a runner write currently waiting for the user (count per session). */
  _politeWaits = new Map<string, number>();
  /** Providers whose UserPromptSubmit hook has been seen working (see _reportsPromptSubmit). */
  _promptSubmitProviders = new Set<string>();
  /** Prompt / clear deliveries in flight per session — a Resend must not run beside one. */
  _deliveriesInFlight = new Map<string, number>();
  /** Task workspaces whose Companion answer is being delivered. */
  _answersInFlight = new Set<string>();
  /** A rewritten prompt is retried at most this often when its submit stays unconfirmed. */
  static MAX_UNCONFIRMED_REWRITES = 2;

  _activityFor(sessionId: string): SessionUserActivity {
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
  _screenNotAtPrompt(sessionId: string): boolean {
    return (this._sessionActivity.get(sessionId)?.uiState ?? "prompt") !== "prompt";
  }

  /** Which provider a session runs, for "does its UserPromptSubmit hook work?" — null when unknown. */
  _promptSubmitProviderKey(sessionId: string): string | null {
    const binding = this._resolveTaskBinding(sessionId);
    if (!binding || binding.task.mode === "attached") return null;
    const config = binding.role === "worker" ? binding.task.workerProviderConfig : binding.task.judgeProviderConfig;
    return config?.providerId || "claude";
  }

  /** UserPromptSubmit is known to reach the runner for this session (or its provider). */
  _reportsPromptSubmit(sessionId: string): boolean {
    if (this._sessionActivity.get(sessionId)?.sawPromptSubmit) return true;
    const providerKey = this._promptSubmitProviderKey(sessionId);
    return !!providerKey && this._promptSubmitProviders.has(providerKey);
  }

  /** The operation is stale only because a session was replaced (respawn, exit). */
  _onlySessionsChanged(operation: TaskOperationContext, expectedStates?: ReadonlySet<string>): boolean {
    const failures = this._staleTaskOperationChecks(
      operation,
      this._findTaskWorkspace(operation.workspaceId),
      expectedStates,
    );
    return failures.length > 0 && failures.every((failure) => failure.check === "sessionIncarnation");
  }

  _userTypedSince(sessionId: string, mark: number): boolean {
    const lastInputAt = this._sessionActivity.get(sessionId)?.lastInputAt ?? 0;
    return lastInputAt > mark;
  }

  /** The user typed into this session after the runner's last write to it — an
   * idle that follows may answer them, not us, so it must not spend a nudge. */
  _userInterjected(sessionId: string): boolean {
    const activity = this._sessionActivity.get(sessionId);
    return !!activity && activity.lastInputAt > activity.lastRunnerSubmitAt;
  }

  _noteRunnerSubmit(sessionId: string, startsTurn: boolean): void {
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
  _agentTurnEnded(sessionId: string, activity: SessionUserActivity, now: number): boolean {
    if (!activity.turnActive) return true;
    // A dialog is silent: "no output for 30 s" proves nothing then — only the
    // agent's own signals end that turn.
    if (activity.uiState !== "prompt") return false;
    return (
      now - activity.turnStartedAt >= AgentTaskRunner.TURN_QUIET_FALLBACK_MS &&
      !(this._isSessionBusy?.(sessionId) ?? false)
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
  _politeWaitReason(sessionId: string, { quietOnly = false }: { quietOnly?: boolean } = {}): PoliteWaitReason | null {
    const activity = this._sessionActivity.get(sessionId);
    if (!activity) return null;
    if (activity.uiState === "dialog") return "dialog-open";
    if (activity.uiState === "uncertain") return "ui-uncertain";
    if (activity.lastInputAt === 0) return null; // the user never typed here
    const now = Date.now();
    if (now - activity.lastInputAt < AgentTaskRunner.USER_QUIET_MS) return "user-typing";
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
  _needsReclear(sessionId: string, generation: AbortController): boolean {
    const activity = this._sessionActivity.get(sessionId);
    return !!activity && activity.clearGeneration === generation && activity.lastInputAt > activity.clearedAt;
  }

  _runnerWriteNeedsPreparation(sessionId: string, generation: AbortController, reclear: boolean): boolean {
    return this._politeWaitReason(sessionId) !== null || (reclear && this._needsReclear(sessionId, generation));
  }

  /** (a)–(c) above, plus the repeated /clear. False when the injection stopped being current. */
  async _prepareRunnerWrite(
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
  async _awaitPoliteWindow(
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

  async _politeWaitLoop(sessionId: string, controller: AbortController, quietOnly: boolean): Promise<boolean> {
    const startedAt = Date.now();
    let deferredFor: PoliteWaitReason | null = null;
    let nextWarnAt = AgentTaskRunner.POLITE_WAIT_WARN_MS;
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
        if (nextWarnAt === AgentTaskRunner.POLITE_WAIT_WARN_MS) this._reportLongPoliteWait(sessionId, reason);
        nextWarnAt += AgentTaskRunner.POLITE_WAIT_WARN_MS;
      }
      const activity = this._activityFor(sessionId);
      const delay =
        reason === "user-typing"
          ? AgentTaskRunner.USER_QUIET_MS - (Date.now() - activity.lastInputAt)
          : AgentTaskRunner.POLITE_POLL_MS;
      if (!(await this._waitForInjectionDelay(sessionId, controller, Math.max(1, delay)))) return false;
    }
  }

  /**
   * A runner write has waited POLITE_WAIT_WARN_MS: say so where the user looks,
   * not only in strideterm.log — the task's Activity log says what it waits for
   * and what ends the wait, and when only the user can end it (a dialog, a
   * possible selector) an alert points at the panel.
   */
  _reportLongPoliteWait(sessionId: string, reason: PoliteWaitReason): void {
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
  _tellUserTaskWaits(sessionId: string, reason: PoliteWaitReason): void {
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
        message = `The task's next step for ${where} waits while you type there — it goes in once you leave the panel alone for ${AgentTaskRunner.USER_QUIET_MS / 1000} s.`;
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
  _runtimeHoldsBackQuestions(task: RuntimeTaskState, role: "worker" | "judge"): boolean {
    if (task.mode === "attached" && role === "worker") return false;
    return RUNNER_OWNED_TURN_STATES.has(task.state);
  }

  /** The panel of a role, as the user knows it: "the Worker panel", "the Primary conversation"… */
  _panelPhrase(task: RuntimeTaskState, role: "worker" | "judge"): string {
    if (task.mode === "attached") {
      return role === "worker"
        ? "the Primary conversation"
        : `the ${COMPANION_ROLE_DISPLAY_NAMES[task.companionRole as CompanionRole]} panel`;
    }
    return role === "worker" ? "the Worker panel" : "the Judge panel";
  }

  /** The dashboard's Resend button for a role, as TaskDashboardPane labels it. */
  _resendButtonLabel(task: RuntimeTaskState, role: "worker" | "judge"): string {
    if (task.mode === "attached") {
      return role === "worker" ? "↻ Primary" : `↻ ${COMPANION_ROLE_DISPLAY_NAMES[task.companionRole as CompanionRole]}`;
    }
    return role === "worker" ? "↻ Worker" : "↻ Judge";
  }

  /** Step (b): press Enter on the text the user left behind — their message, sent for them. */
  _submitPendingInputForUser(sessionId: string, controller: AbortController, waitedMs: number): void {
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
  _politeLogContext(sessionId: string): Record<string, unknown> {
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
  _markPromptReady(sessionId: string, activity: SessionUserActivity): void {
    if (activity.uiState === "prompt") return;
    activity.uiState = "prompt";
    const binding = this._resolveTaskBinding(sessionId);
    if (binding) this._onTaskWaitResolved?.(binding.workspace.id, sessionId);
  }

  /** Real keystrokes or a paste the user sent into a task session (see onUserInput). */
  _recordUserInput(sessionId: string, data: string | Buffer | undefined): void {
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
  _noteAgentSignal(sessionId: string, source: string): void {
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
  _forgetUserActivity(workspace: TaskWorkspaceState): void {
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
  _takeUserWordForScreens(workspace: TaskWorkspaceState, roles: Array<"worker" | "judge">, action: string): boolean {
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
  _resolveInjectionStrategy(sessionId: string, workspace: TaskWorkspaceState | null): InjectionStrategy {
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

  /**
   * Stop the Worker's current activity when the task ends (completed or failed).
   *
   * Sends Ctrl+C to interrupt, then a clear stop message. The conversation
   * context is preserved so the user can still ask the Worker questions
   * about what it did. Background/scheduled tasks are prevented by
   * CLAUDE_CODE_DISABLE_BACKGROUND_TASKS env var set at session startup.
   */
  _notifyWorkerTaskEnded(workspace: TaskWorkspaceState, kind: "completed" | "failed"): void {
    if (!this._writeToSession) return;
    const operation = this._captureTaskOperation(workspace, `worker-task-${kind}-notice`, {
      // Best-effort courtesy to a task that has already ended: any refusal
      // (Resume, the user typing into the Worker) makes it moot, and a task in
      // a terminal state has nothing left to be stranded.
      expectedRefusal: { reason: "task-already-ended" },
    });
    const expectedState = new Set([kind]);
    const workerSessionId = sessionIdFor(workspace, "worker");
    if (!this._currentTaskOperation(operation, expectedState)) return;

    const reason =
      kind === "completed"
        ? "The Judge has approved your work. The task is complete."
        : "The task runner has stopped (max rounds or error).";
    const message = `\nThe task has ended: ${reason} Do not start new work or continue the previous task. Wait for the user.`;
    // The user is working in the Worker panel: no Ctrl+C under their hands —
    // the notice goes in like any other runner write, once they are done.
    if (this._politeWaitReason(workerSessionId) !== null) {
      void this._deliverTaskEndedNoticePolitely(workspace, workerSessionId, message);
      return;
    }

    log.info("sending stop signal to Worker", { workspaceId: workspace.id, kind });

    // 1. Ctrl+C to interrupt any running tool/command
    this._writeToSession(workerSessionId, "\x03");

    // 2. After pause (agent needs time to cancel and return to prompt), write the stop message
    setTimeout(() => {
      if (!this._currentTaskOperation(operation, expectedState)) return;
      if (this._politeWaitReason(workerSessionId) !== null) {
        void this._deliverTaskEndedNoticePolitely(workspace, workerSessionId, message);
        return;
      }
      const inputMark = this._sessionActivity.get(workerSessionId)?.lastInputAt ?? 0;
      this._writeToSession!(workerSessionId, message);
      // Send Enter separately after text is written (same pattern as _injectPrompt)
      setTimeout(() => {
        if (!this._currentTaskOperation(operation, expectedState)) return;
        // The user typed into our half-written notice, or a dialog came up
        // that the Enter would answer: start over politely.
        if (this._userTypedSince(workerSessionId, inputMark) || this._screenNotAtPrompt(workerSessionId)) {
          this._activityFor(workerSessionId).pending = true;
          log.info("task injection restarted: the user typed during the runner's write", {
            sessionId: workerSessionId,
            restarts: 1,
            ...this._politeLogContext(workerSessionId),
          });
          void this._deliverTaskEndedNoticePolitely(workspace, workerSessionId, message);
          return;
        }
        this._writeToSession!(workerSessionId, "\r");
        log.debug("stop message sent to Worker", { workspaceId: workspace.id });
      }, 200);
    }, 2000);
  }

  async _deliverTaskEndedNoticePolitely(
    workspace: TaskWorkspaceState,
    sessionId: string,
    message: string,
  ): Promise<void> {
    const current = this._findTaskWorkspace(workspace.id);
    if (!current) return;
    const generation = this._beginSessionInjection(sessionId, current);
    if (!generation) return;
    const strategy = this._resolveInjectionStrategy(sessionId, current);
    await this._writeAndSubmit(sessionId, message, strategy, generation, generation.signal);
    if (this._isCurrentInjection(sessionId, generation)) {
      log.debug("stop message sent to Worker", { workspaceId: workspace.id });
    }
  }

  /**
   * Answer an on-screen dialog with Enter (Claude's rate-limit options, whose
   * default is "wait for the limit to reset") — the one deliberate exception
   * to the rule in _politeWaitReason. Only the user's hands have to be off
   * the keyboard (step a): the agent is not idle while the dialog is up, so
   * waiting for its turn to end would wait forever. A dialog the agent
   * reported, or an uncertain screen, still holds it back.
   */
  _pressDialogEnter(workspace: TaskWorkspaceState, sessionId: string): void {
    if (!this._writeToSession) return;
    if (this._politeWaitReason(sessionId, { quietOnly: true }) === null) {
      this._writeToSession(sessionId, "\r");
      return;
    }
    const generation = this._beginSessionInjection(sessionId, workspace, true);
    if (!generation) return;
    void this._awaitPoliteWindow(sessionId, generation, { quietOnly: true }).then((ready) => {
      if (ready && this._isCurrentInjection(sessionId, generation)) {
        this._writeToSession!(sessionId, "\r", generation.signal);
      }
    });
  }

  _formatElapsed(ms: number): string {
    const totalSeconds = Math.round(ms / 1000);
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    const s = totalSeconds % 60;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  }

  /**
   * Raise a user-visible alert for a task event.
   */
  _raiseTaskAlert(workspace: TaskWorkspaceState, kind: "completed" | "failed", reason?: string): void {
    if (!this._raiseAlert) return;
    const task = workspace.task;
    const rounds = task.currentRound || 0;
    const roundLabel = rounds ? `${rounds} round${rounds !== 1 ? "s" : ""}` : "";
    const endTime = task.finishedAt ? (task.finishedAt as unknown as number) : Date.now();
    const elapsedMs = task.startedAt
      ? Math.max(0, endTime - (task.startedAt as unknown as number) - (task.totalPausedMs || 0))
      : 0;
    const elapsedLabel = elapsedMs ? this._formatElapsed(elapsedMs) : "";
    const statsInfo = [roundLabel, elapsedLabel].filter(Boolean).join(", ");
    const base = reason ? `task-${kind}: ${reason}` : `task-${kind}`;
    const detail = statsInfo ? `${base} — ${statsInfo}` : base;
    // Task completed = normal urgency (you can check it later).
    // Task failed/crashed = urgent — otherwise a broken task sits silent
    // and defeats the point of running it unattended.
    const urgency = kind === "completed" ? "normal" : "urgent";
    log.info("raising task alert", { workspaceId: workspace.id, kind, detail, urgency });
    this._raiseAlert({
      projectId: workspace.id,
      panelId: task.workerPanelId,
      // Attached-aware: the alert must point at wherever the Primary
      // session actually lives, not always this task workspace's own id.
      sessionId: sessionIdFor(workspace, "worker"),
      title: formatWorkspaceDisplayName(workspace),
      kind: kind === "completed" ? "completed" : "waiting",
      tier: 1,
      urgency,
      detail,
    });
  }

  /**
   * Append a user-facing event to TASK_LOG.jsonl in the task directory.
   * This is NOT the system log (winston) — it's a human-readable audit trail
   * that the user can review in the Dashboard Files tab.
   *
   * Each line is a JSON object: { ts, event, round?, detail? }
   */
  async _logTaskEvent(workspace: TaskWorkspaceState, event: string, detail?: string): Promise<void> {
    const task = workspace?.task;
    if (!workspace?.cwd || !task?.taskId) return;

    const entry: Record<string, unknown> = {
      ts: new Date().toISOString(),
      event,
      round: task.currentRound || 0,
      ...(detail ? { detail } : {}),
    };

    const logPath = path.join(taskDir(workspace.cwd, task.taskId), TASK_LOG_FILE);
    try {
      await writeFile(logPath, JSON.stringify(entry) + "\n", { encoding: "utf8", flag: "a" });
    } catch (err: unknown) {
      log.debug("failed to write task event log", { logPath, err: (err as Error)?.message });
    }
  }
}
