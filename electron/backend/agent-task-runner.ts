/// <reference types="node" />
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { getProvider } from "./providers/provider-registry.js";
import type { ParsedProviderConfig } from "./providers/provider-registry.js";
import type { RateLimitMatch } from "./runtime-utils.js";
import { TASK_LOG_FILE, taskDir } from "./agent-task-utils.js";
import type { CompanionVerdict } from "./agent-task-utils.js";
import type { ExecResult } from "./agent-task-exec.js";
import type { VerificationRecord } from "./agent-task-files.js";
import type { AppState, RecoveryCandidate } from "../shared/types/state.js";
import type { CompanionRole, TaskState } from "../shared/types/task.js";
import { formatWorkspaceDisplayName } from "../shared/workspace-display.js";
import type { TaskBindingRole } from "../shared/task-states.js";
import {
  log,
  COMPANION_ROLE_DISPLAY_NAMES,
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
import * as taskShower from "./agent-task-shower.js";
import * as taskInjection from "./agent-task-injection.js";
import * as taskPoliteInput from "./agent-task-polite-input.js";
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

  _performShower(workspace: TaskWorkspaceState): Promise<boolean> {
    return taskShower._performShower.call(this, workspace);
  }

  _buildShowerResumePrompt(task: RuntimeTaskState, handoffContent: string): string {
    return taskShower._buildShowerResumePrompt.call(this, task, handoffContent);
  }

  _findTaskWorkspace(workspaceId: string): TaskWorkspaceState | null {
    return taskShower._findTaskWorkspace.call(this, workspaceId);
  }

  _resolveTaskBinding(sessionId: string): TaskBinding | null {
    return taskInjection._resolveTaskBinding.call(this, sessionId);
  }

  _clearSessionContext(sessionId: string, workspace: TaskWorkspaceState): Promise<boolean> {
    return taskInjection._clearSessionContext.call(this, sessionId, workspace);
  }

  _clearSessionContextNow(sessionId: string, workspace: TaskWorkspaceState): Promise<boolean> {
    return taskInjection._clearSessionContextNow.call(this, sessionId, workspace);
  }

  _injectPrompt(
    sessionId: string,
    text: string,
    workspace: TaskWorkspaceState | null,
    quota = false,
  ): Promise<boolean> {
    return taskInjection._injectPrompt.call(this, sessionId, text, workspace, quota);
  }

  _injectPromptNow(
    sessionId: string,
    text: string,
    workspace: TaskWorkspaceState | null,
    quota: boolean,
  ): Promise<boolean> {
    return taskInjection._injectPromptNow.call(this, sessionId, text, workspace, quota);
  }

  _awaitSubmitConfirmation(
    sessionId: string,
    generation: AbortController,
    firstConfirmation: Promise<boolean>,
    injection: string,
    strategy: InjectionStrategy,
  ): Promise<"confirmed" | "unconfirmed" | "rewrite" | "stopped"> {
    return taskInjection._awaitSubmitConfirmation.call(
      this,
      sessionId,
      generation,
      firstConfirmation,
      injection,
      strategy,
    );
  }

  _settleUnconfirmedSubmit(
    sessionId: string,
    generation: AbortController,
    enterAt: number,
    attempt: number,
  ): Promise<"confirmed" | "rewrite" | "stopped"> {
    return taskInjection._settleUnconfirmedSubmit.call(this, sessionId, generation, enterAt, attempt);
  }

  _confirmedInjection(
    sessionId: string,
    generation: AbortController,
    confirmed: Promise<boolean>,
    attempt: number,
    injection: string,
    strategy: InjectionStrategy,
  ): Promise<boolean> {
    return taskInjection._confirmedInjection.call(this, sessionId, generation, confirmed, attempt, injection, strategy);
  }

  _waitForSubmitConfirmation(sessionId: string, timeoutMs: number): Promise<boolean> {
    return taskInjection._waitForSubmitConfirmation.call(this, sessionId, timeoutMs);
  }

  _startSubmitConfirmation(sessionId: string, timeoutMs: number): { promise: Promise<boolean>; cancel: () => void } {
    return taskInjection._startSubmitConfirmation.call(this, sessionId, timeoutMs);
  }

  _resolveSubmitWaiters(sessionId: string): void {
    return taskInjection._resolveSubmitWaiters.call(this, sessionId);
  }

  _beginSessionInjection(
    sessionId: string,
    expectedWorkspace: TaskWorkspaceState | null = null,
    quota = false,
  ): AbortController | null {
    return taskInjection._beginSessionInjection.call(this, sessionId, expectedWorkspace, quota);
  }

  _staleInjectionBindingChecks(binding: TaskBinding | null, expected: TaskWorkspaceState): TaskOperationCheckFailure[] {
    return taskInjection._staleInjectionBindingChecks.call(this, binding, expected);
  }

  _logStaleInjectionBinding(
    sessionId: string,
    expected: TaskWorkspaceState,
    failures: readonly TaskOperationCheckFailure[],
  ): void {
    return taskInjection._logStaleInjectionBinding.call(this, sessionId, expected, failures);
  }

  _isCurrentInjection(
    sessionId: string,
    controller: AbortController,
    expectedRefusal?: ExpectedTaskOperationRefusal,
  ): boolean {
    return taskInjection._isCurrentInjection.call(this, sessionId, controller, expectedRefusal);
  }

  _reportCancelledInjection(sessionId: string, controller: AbortController): void {
    return taskInjection._reportCancelledInjection.call(this, sessionId, controller);
  }

  _cancelSessionInjection(sessionId: string, reason: InjectionCancelReason): void {
    return taskInjection._cancelSessionInjection.call(this, sessionId, reason);
  }

  cancelPendingInput(sessionId: string, reason: "session-exit" | "session-reset" = "session-reset"): void {
    return taskInjection.cancelPendingInput.call(this, sessionId, reason);
  }

  _restartTaskSession(sessionId: string): Promise<void> {
    return taskInjection._restartTaskSession.call(this, sessionId);
  }

  _waitForInjectionDelay(sessionId: string, controller: AbortController, delayMs: number): Promise<boolean> {
    return taskInjection._waitForInjectionDelay.call(this, sessionId, controller, delayMs);
  }

  _cancelTaskInjections(workspace: TaskWorkspaceState): void {
    return taskInjection._cancelTaskInjections.call(this, workspace);
  }

  dispose(): void {
    return taskInjection.dispose.call(this);
  }

  _typeAndSubmit(
    sessionId: string,
    text: string,
    options: { typingGapMs: number; submitDelayMs: number },
    generation: AbortController,
    signal: AbortSignal,
    inputMark: number,
    beforeWrite?: () => void,
  ): Promise<RunnerWriteOutcome> {
    return taskInjection._typeAndSubmit.call(
      this,
      sessionId,
      text,
      options,
      generation,
      signal,
      inputMark,
      beforeWrite,
    );
  }

  _injectionCancels = new Map<string, Set<() => void>>();

  _writeAndSubmit(
    sessionId: string,
    text: string,
    strategy: InjectionStrategy,
    generation = this._beginSessionInjection(sessionId) ?? new AbortController(),
    signal = generation.signal,
    options: { reclear?: boolean; startsTurn?: boolean; beforeWrite?: () => void } = {},
  ): Promise<void> {
    return taskInjection._writeAndSubmit.call(this, sessionId, text, strategy, generation, signal, options);
  }

  _deliverRunnerText(
    sessionId: string,
    text: string,
    strategy: InjectionStrategy,
    generation: AbortController,
    signal: AbortSignal,
    startsTurn: boolean,
    beforeWrite?: () => void,
  ): Promise<RunnerWriteOutcome> {
    return taskInjection._deliverRunnerText.call(
      this,
      sessionId,
      text,
      strategy,
      generation,
      signal,
      startsTurn,
      beforeWrite,
    );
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
    return taskInjection._pasteAndSubmit.call(
      this,
      sessionId,
      text,
      strategy,
      generation,
      signal,
      inputMark,
      beforeWrite,
    );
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

  _awaitUnlessUserDefers<T>(
    workspaceId: string,
    step: Promise<T>,
  ): Promise<{ done: true; value: T } | { done: false }> {
    return (taskInjection._awaitUnlessUserDefers<T>).call(this, workspaceId, step);
  }

  _releaseUserActionWaiters(sessionId: string): void {
    return taskInjection._releaseUserActionWaiters.call(this, sessionId);
  }

  _runUserAction(
    workspaceId: string,
    label: string,
    action: Promise<boolean>,
    lateFailure: (_state: string) => string,
  ): Promise<boolean> {
    return taskPoliteInput._runUserAction.call(this, workspaceId, label, action, lateFailure);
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
    return taskPoliteInput._activityFor.call(this, sessionId);
  }

  _screenNotAtPrompt(sessionId: string): boolean {
    return taskPoliteInput._screenNotAtPrompt.call(this, sessionId);
  }

  _promptSubmitProviderKey(sessionId: string): string | null {
    return taskPoliteInput._promptSubmitProviderKey.call(this, sessionId);
  }

  _reportsPromptSubmit(sessionId: string): boolean {
    return taskPoliteInput._reportsPromptSubmit.call(this, sessionId);
  }

  _onlySessionsChanged(operation: TaskOperationContext, expectedStates?: ReadonlySet<string>): boolean {
    return taskPoliteInput._onlySessionsChanged.call(this, operation, expectedStates);
  }

  _userTypedSince(sessionId: string, mark: number): boolean {
    return taskPoliteInput._userTypedSince.call(this, sessionId, mark);
  }

  _userInterjected(sessionId: string): boolean {
    return taskPoliteInput._userInterjected.call(this, sessionId);
  }

  _noteRunnerSubmit(sessionId: string, startsTurn: boolean): void {
    return taskPoliteInput._noteRunnerSubmit.call(this, sessionId, startsTurn);
  }

  _agentTurnEnded(sessionId: string, activity: SessionUserActivity, now: number): boolean {
    return taskPoliteInput._agentTurnEnded.call(this, sessionId, activity, now);
  }

  _politeWaitReason(sessionId: string, options: { quietOnly?: boolean } = {}): PoliteWaitReason | null {
    return taskPoliteInput._politeWaitReason.call(this, sessionId, options);
  }

  _needsReclear(sessionId: string, generation: AbortController): boolean {
    return taskPoliteInput._needsReclear.call(this, sessionId, generation);
  }

  _runnerWriteNeedsPreparation(sessionId: string, generation: AbortController, reclear: boolean): boolean {
    return taskPoliteInput._runnerWriteNeedsPreparation.call(this, sessionId, generation, reclear);
  }

  _prepareRunnerWrite(
    sessionId: string,
    generation: AbortController,
    strategy: InjectionStrategy,
    signal: AbortSignal,
    reclear: boolean,
  ): Promise<boolean> {
    return taskPoliteInput._prepareRunnerWrite.call(this, sessionId, generation, strategy, signal, reclear);
  }

  _awaitPoliteWindow(
    sessionId: string,
    controller: AbortController,
    options: { quietOnly?: boolean } = {},
  ): Promise<boolean> {
    return taskPoliteInput._awaitPoliteWindow.call(this, sessionId, controller, options);
  }

  _politeWaitLoop(sessionId: string, controller: AbortController, quietOnly: boolean): Promise<boolean> {
    return taskPoliteInput._politeWaitLoop.call(this, sessionId, controller, quietOnly);
  }

  _reportLongPoliteWait(sessionId: string, reason: PoliteWaitReason): void {
    return taskPoliteInput._reportLongPoliteWait.call(this, sessionId, reason);
  }

  _tellUserTaskWaits(sessionId: string, reason: PoliteWaitReason): void {
    return taskPoliteInput._tellUserTaskWaits.call(this, sessionId, reason);
  }

  _runtimeHoldsBackQuestions(task: RuntimeTaskState, role: "worker" | "judge"): boolean {
    return taskPoliteInput._runtimeHoldsBackQuestions.call(this, task, role);
  }

  _panelPhrase(task: RuntimeTaskState, role: "worker" | "judge"): string {
    return taskPoliteInput._panelPhrase.call(this, task, role);
  }

  _resendButtonLabel(task: RuntimeTaskState, role: "worker" | "judge"): string {
    return taskPoliteInput._resendButtonLabel.call(this, task, role);
  }

  _submitPendingInputForUser(sessionId: string, controller: AbortController, waitedMs: number): void {
    return taskPoliteInput._submitPendingInputForUser.call(this, sessionId, controller, waitedMs);
  }

  _politeLogContext(sessionId: string): Record<string, unknown> {
    return taskPoliteInput._politeLogContext.call(this, sessionId);
  }

  _markPromptReady(sessionId: string, activity: SessionUserActivity): void {
    return taskPoliteInput._markPromptReady.call(this, sessionId, activity);
  }

  _recordUserInput(sessionId: string, data: string | Buffer | undefined): void {
    return taskPoliteInput._recordUserInput.call(this, sessionId, data);
  }

  _noteAgentSignal(sessionId: string, source: string): void {
    return taskPoliteInput._noteAgentSignal.call(this, sessionId, source);
  }

  _forgetUserActivity(workspace: TaskWorkspaceState): void {
    return taskPoliteInput._forgetUserActivity.call(this, workspace);
  }

  _takeUserWordForScreens(workspace: TaskWorkspaceState, roles: Array<"worker" | "judge">, action: string): boolean {
    return taskPoliteInput._takeUserWordForScreens.call(this, workspace, roles, action);
  }

  _resolveInjectionStrategy(sessionId: string, workspace: TaskWorkspaceState | null): InjectionStrategy {
    return taskPoliteInput._resolveInjectionStrategy.call(this, sessionId, workspace);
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
