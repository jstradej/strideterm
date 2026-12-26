import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { runEffect } from "./effect/runtime.js";
import { TaskFileError } from "./effect/errors/task-errors.js";
import { getProvider, parseProviderFromCommand } from "./providers/provider-registry.js";
import type { ParsedProviderConfig } from "./providers/provider-registry.js";
import { DEFAULT_JUDGE_PROVIDER, DEFAULT_WORKER_PROVIDER } from "../shared/agent-provider-catalog.js";
import { DEFAULT_SHOWER_INTERVAL } from "./agent-task-utils.js";
import { buildInitialWorkerPrompt, buildRecoveryPrompt } from "./agent-task-prompts.js";
import { execCommand } from "./agent-task-exec.js";
import { ensureGitIgnore, readTaskDescription, readVerdict, writeTaskFiles } from "./agent-task-files.js";
import { captureGitHead, ensureGitRepo } from "./agent-task-git.js";
import type { AppState } from "../shared/types/state.js";
import { cloneSandboxHostCommands } from "../shared/sandbox.js";
import { log, isTaskWorkspace, sessionIdFor } from "./agent-task-runner-support.js";
import type {
  RuntimeTaskState,
  TaskWorkspaceState,
  TaskOperationContext,
  TaskStateKind,
  TaskRound,
} from "./agent-task-runner-support.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";

// ---------------------------------------------------------------------------
// Task workspace creation
// ---------------------------------------------------------------------------

/**
 * Build a task workspace object (not yet persisted — caller saves via runtime.saveWorkspace).
 */
export function createTaskWorkspace(
  this: AgentTaskRunner,
  {
    state,
    description,
    cwd,
    parentWorkspaceId,
    maxRounds,
    name,
    icon,
    color,
    notes,
    workerCommand,
    judgeCommand,
    workerProvider,
    judgeProvider,
    callerProfileId = "",
    jiraMcpEnabled = false,
    githubMcpEnabled = false,
    gitlabMcpEnabled = false,
    isolated = false,
    reservedIds,
  }: {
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
  },
): TaskWorkspaceState {
  const workspaceId = reservedIds?.workspaceId ?? `workspace-${randomUUID()}`;
  const dashboardPanelId = `panel-${randomUUID()}`;
  const workerPanelId = `panel-${randomUUID()}`;
  const judgePanelId = `panel-${randomUUID()}`;

  const autoName = description
    ? description.length > 50
      ? description.slice(0, 47) + "..."
      : description
    : "Task workspace";

  // Stable per-parent ordinal: max sibling sequence + 1. "Siblings" are task
  // workspaces with the same parentWorkspaceId (empty string buckets all
  // parentless tasks together — fine, that's not a normal flow). Deletions
  // don't renumber the survivors, which is the whole point — once you've
  // referred to "orders #3", deleting #2 must not silently turn #3 into #2.
  //
  // We also count *unnumbered* legacy siblings (created before this field
  // existed) so the new task doesn't claim "#1" when there are already
  // three unnumbered "orders" siblings around — that would read as "the
  // first one" rather than "the newest one". Taking max(numbered max,
  // sibling count) handles both pure-legacy and post-feature populations
  // and any mix of the two.
  //
  // Known limitation: two concurrent createTaskWorkspace calls that read
  // the same state snapshot will both compute the same next ordinal —
  // they'd race and produce two siblings with the same number. We accept
  // this for now (rare; benign visual collision; not data loss); moving
  // the assignment into store.mutate would close the race but expands the
  // diff materially.
  const parentWorkspace = parentWorkspaceId
    ? (state.workspaces || []).find((w) => w.id === parentWorkspaceId)
    : undefined;
  const siblings = (state.workspaces || []).filter(
    (w) => w.kind === "task" && (w.task?.parentWorkspaceId || "") === (parentWorkspaceId || ""),
  );
  const maxSeq = siblings.reduce((max, w) => Math.max(max, w.task?.sequenceNumber || 0), 0);
  const sequenceNumber = Math.max(maxSeq, siblings.length) + 1;

  // Resolve worker provider config: explicit workerProvider > parse workerCommand > Claude default
  const workerProviderConfig: ParsedProviderConfig =
    workerProvider || (workerCommand ? parseProviderFromCommand(workerCommand) : { ...DEFAULT_WORKER_PROVIDER });
  const judgeProviderConfig: ParsedProviderConfig =
    judgeProvider || (judgeCommand ? parseProviderFromCommand(judgeCommand) : { ...DEFAULT_JUDGE_PROVIDER });

  // Build panel commands from provider config, or use explicit command override
  const wp = getProvider(workerProviderConfig.providerId);
  const jp = getProvider(judgeProviderConfig.providerId);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wpCtor = wp.constructor as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const jpCtor = jp.constructor as any;

  const resolvedWorkerCmd =
    workerCommand?.trim() ||
    wp.buildCommand({
      model: workerProviderConfig.model,
      effort: workerProviderConfig.effort,
      role: "worker",
      extra: (workerProviderConfig as unknown as Record<string, unknown>).extra as Record<string, unknown>,
      skipPermissions:
        ((workerProviderConfig as unknown as Record<string, unknown>).skipPermissions as boolean | undefined) ??
        wpCtor.defaultSkipPermissions ??
        false,
    });
  const resolvedJudgeCmd =
    judgeCommand?.trim() ||
    jp.buildCommand({
      model: judgeProviderConfig.model,
      effort: judgeProviderConfig.effort,
      role: "judge",
      extra: (judgeProviderConfig as unknown as Record<string, unknown>).extra as Record<string, unknown>,
      skipPermissions:
        ((judgeProviderConfig as unknown as Record<string, unknown>).skipPermissions as boolean | undefined) ??
        jpCtor.defaultSkipPermissions ??
        false,
    });

  // Panel titles include provider/model so the user can see at a glance
  const workerTitle = `Worker (${wpCtor.displayName} ${workerProviderConfig.model})`;
  const judgeTitle = `Judge (${jpCtor.displayName} ${judgeProviderConfig.model})`;

  return {
    id: workspaceId,
    name: name?.trim() || autoName,
    icon: icon?.trim() || "\u{1F916}", // 🤖
    // Inherit the parent workspace's accent so task entries visually
    // belong to their parent in the sidebar. Same lookup pattern as
    // profileId below.
    color:
      color || (parentWorkspaceId && state.workspaces?.find((w) => w.id === parentWorkspaceId)?.color) || "#7C4DFF",
    kind: "task",
    source: "manual",
    pluginId: "",
    cwd,
    gitRoots: [],
    activeRootPath: "",
    notes: notes?.trim() || "",
    // Inherit the parent workspace's profile when one is provided —
    // otherwise use the calling viewer's profile. Never windowSlots[0]:
    // with multiple windows (possibly several per profile) the first slot
    // is arbitrary and silently lands the task on the wrong profile. A
    // context-less programmatic create deterministically lands in
    // "default".
    profileId:
      (parentWorkspaceId && state.workspaces?.find((w) => w.id === parentWorkspaceId)?.profileId) ||
      callerProfileId ||
      "default",
    connectionId: "",
    activePanelId: dashboardPanelId,
    activeViewId: null,
    splitLayout: null,
    splitViewIds: [],
    starred: false,
    jiraMcpEnabled: jiraMcpEnabled === true,
    githubMcpEnabled: githubMcpEnabled === true,
    gitlabMcpEnabled: gitlabMcpEnabled === true,
    // The Worker and Judge run isolated when the workspace the task came from is, or when the creator asked for it.
    sandboxEnabled: parentWorkspace?.sandboxEnabled === true || isolated === true,
    sandboxAllowedDomains: [...(parentWorkspace?.sandboxAllowedDomains ?? [])],
    sandboxBlockedDomains: [...(parentWorkspace?.sandboxBlockedDomains ?? [])],
    sandboxKeychainRead: parentWorkspace?.sandboxKeychainRead === true,
    sandboxHostCommands: cloneSandboxHostCommands(parentWorkspace?.sandboxHostCommands),
    review: null,
    quickfix: null,

    panels: [
      {
        id: dashboardPanelId,
        title: "Dashboard",
        command: "__task-dashboard__",
        shell: false,
        startup: "none",
      },
      {
        id: workerPanelId,
        title: workerTitle,
        command: resolvedWorkerCmd,
        shell: true,
        startup: "default",
      },
      {
        id: judgePanelId,
        title: judgeTitle,
        command: resolvedJudgeCmd,
        shell: true,
        startup: "default",
      },
    ],
    task: {
      taskId: reservedIds?.taskId ?? randomUUID(),
      description,
      parentWorkspaceId: parentWorkspaceId || "",
      worktreeBase: "",
      worktreeBranch: "",
      workerPanelId,
      judgePanelId,
      maxRounds: maxRounds || 10,
      showerInterval: DEFAULT_SHOWER_INTERVAL,
      state: "idle",
      currentRound: 0,
      rounds: [],
      lastShowerRound: 0,
      lastJudgeInstructions: "",
      workerProviderConfig,
      judgeProviderConfig,
      startedAt: null,
      totalPausedMs: 0,
      pausedAt: null,
      finishedAt: null,
      rateLimitedUntil: null,
      promptSent: false,
      pausedFromState: "",
      showerResumePrompt: "",
      createdAt: new Date().toISOString(),
      sequenceNumber,
    } as RuntimeTaskState,
  };
}

/**
 * Write task control files to disk. Called at workspace creation time
 * so files are immediately available in the Dashboard/Files tab.
 */
export async function writeInitialFiles(this: AgentTaskRunner, cwd: string, task: RuntimeTaskState): Promise<void> {
  log.info("writing initial task files", {
    cwd,
    taskId: task.taskId,
    hasDescription: !!task.description,
    descriptionLength: (task.description || "").length,
  });
  // Run task file writes and .gitignore setup in parallel using Effect.all.
  await runEffect(
    Effect.all(
      [
        Effect.tryPromise({
          try: () => writeTaskFiles(cwd, task, log),
          catch: (e) => new TaskFileError({ workspaceId: task.taskId, path: cwd, cause: e }),
        }),
        Effect.tryPromise({
          try: () => ensureGitIgnore(cwd, log),
          catch: (e) => new TaskFileError({ workspaceId: task.taskId, path: cwd, cause: e }),
        }),
      ],
      { concurrency: "unbounded" },
    ),
    (error) => error,
  );
  // Tasks created from now on use the new split format (TASK.md + WORKER.md).
  // Setting the flag here means downstream prompt builders skip the disk
  // probe — and the flag persists with task state across pause/resume.
  task.useWorkerFile = true;
}

// ---------------------------------------------------------------------------
// Task lifecycle
// ---------------------------------------------------------------------------

/**
 * Start (or resume) the task — inject initial prompt into worker.
 */
export async function startTask(this: AgentTaskRunner, workspaceId: string): Promise<boolean> {
  const workspace = this._findTaskWorkspace(workspaceId);
  if (workspace) this._takeUserWordForScreens(workspace, ["worker", "judge"], "start");
  return this._runUserAction(
    workspaceId,
    "startTask",
    this._startTask(workspaceId),
    (state) =>
      `The task prompt did not reach the agent (the task is now ${state}). Continue sends it on the agent's next idle, or use Resend.`,
  );
}

export async function _startTask(this: AgentTaskRunner, workspaceId: string): Promise<boolean> {
  const state = this._getState?.();
  const candidate = state?.workspaces.find((w) => w.id === workspaceId);
  if (!candidate || !isTaskWorkspace(candidate)) {
    log.warn("startTask: workspace not found or not a task workspace", { workspaceId });
    return false;
  }
  let workspace: TaskWorkspaceState = candidate;

  if (workspace.task.mode === "attached") {
    return this._startAttachedTask(workspace);
  }

  let task = workspace.task;
  if (task.state === "running" || task.state === "evaluating" || task.state === "judge-evaluating") {
    log.debug("startTask: already running", { workspaceId, state: task.state });
    return false;
  }

  this._advanceTaskLifecycle(workspaceId, "start");
  const initialWorkspace = this._findTaskWorkspace(workspaceId);
  if (!initialWorkspace || initialWorkspace.task.taskId !== task.taskId) return false;
  workspace = initialWorkspace;
  task = workspace.task;
  const operation = this._captureTaskOperation(workspace, "start-task");
  let expectedStates: ReadonlySet<string> = new Set([task.state]);
  const refresh = (): boolean => {
    const fresh = this._currentTaskOperation(operation, expectedStates);
    if (!fresh) return false;
    workspace = fresh;
    task = fresh.task;
    return true;
  };

  // Ensure a git repo exists so the judge can see diffs/status.
  // If the directory has no .git, we run `git init` + initial commit.
  // This is read-only from the perspective of the user's work — we never push.
  await ensureGitRepo(workspace.cwd, { execCommand, gitInitLocks: this._gitInitLocks, log });
  if (!refresh()) return false;
  const baselineHead = await captureGitHead(workspace.cwd);
  if (!refresh()) return false;
  task.baselineHead = baselineHead || undefined;
  task.verificationHead = undefined;
  task.verifiedHead = undefined;

  // Provider-specific setup (e.g. Gemini writes yolo policy file)
  try {
    const workerProviderConfig = task.workerProviderConfig || { ...DEFAULT_WORKER_PROVIDER };
    const judgeProviderConfig = task.judgeProviderConfig || { ...DEFAULT_JUDGE_PROVIDER };
    const workerProv = getProvider(workerProviderConfig.providerId);
    await workerProv.beforeStart(workspace.cwd);
    if (!refresh()) return false;
    if (judgeProviderConfig.providerId !== workerProviderConfig.providerId) {
      const judgeProv = getProvider(judgeProviderConfig.providerId);
      await judgeProv.beforeStart(workspace.cwd);
      if (!refresh()) return false;
    }
  } catch (err: unknown) {
    log.warn("startTask: provider beforeStart failed (non-fatal)", {
      workspaceId,
      err: (err as Error)?.message,
    });
  }

  if (!refresh()) return false;
  this._setTaskState(task, "running");
  expectedStates = new Set(["running"]);
  task.currentRound = 1;
  task.rounds = [];
  this._ensureRunningRound(task);

  // Refresh task.description from TASK.md so manual edits via the Assignment
  // tab take effect on the next Start. Without this, the user can press
  // Reset, rewrite the brief, press Start — and the worker still gets the
  // original description because the in-memory copy never updates.
  try {
    const fresh = await readTaskDescription(workspace.cwd, task.taskId);
    if (!refresh()) return false;
    if (fresh !== null && fresh !== task.description) {
      log.info("startTask: refreshed description from TASK.md", {
        workspaceId,
        previousLength: (task.description || "").length,
        newLength: fresh.length,
      });
      task.description = fresh;
    }
  } catch (err: unknown) {
    log.warn("startTask: failed to refresh description from disk (using stale)", {
      workspaceId,
      err: (err as Error)?.message,
    });
  }

  // Claude Code is already running (started with the workspace).
  // Send the task prompt now — agent is ready and waiting for input.
  //
  // We always send even when task.description is empty: the prompt template
  // already falls back to "Read the task from <taskDir>/TASK.md" in that case,
  // which is exactly what users expect after they edit TASK.md in the Files
  // tab and press Start. Gating on description meant Start was a silent no-op
  // for that workflow, and only typing directly into the terminal worked.
  if (!refresh()) return false;
  const workerSessionId = `${workspaceId}:${task.workerPanelId}`;
  const useWorkerFile = await this._ensureFormatFlag(task, workspace);
  if (!refresh()) return false;
  task.useWorkerFile ??= useWorkerFile;

  // After a Reset (or any other path that flips needsContextClear), wipe
  // the Worker and Judge conversational context before we inject the new
  // prompt. This keeps a re-run on a tweaked brief from being shadowed by
  // the agent's memory of the previous attempt. Best-effort — providers
  // that don't recognize `/clear` (none today, but tolerated) just see the
  // command as a stray line and ignore it.
  if (task.needsContextClear) {
    const judgeSessionId = `${workspaceId}:${task.judgePanelId}`;
    try {
      const workerClear = this._clearSessionContext(workerSessionId, workspace);
      const workerClearController = this._injectionAbortControllers.get(workerSessionId);
      const judgeClear = this._clearSessionContext(judgeSessionId, workspace);
      const judgeClearController = this._injectionAbortControllers.get(judgeSessionId);
      const cleared = await Promise.all([workerClear, judgeClear]);
      if (!refresh()) return false;
      if (
        cleared.some((result) => !result) ||
        (workerClearController && !this._isCurrentInjection(workerSessionId, workerClearController)) ||
        (judgeClearController && !this._isCurrentInjection(judgeSessionId, judgeClearController))
      )
        return false;
      log.info("task start: cleared Worker + Judge context after reset", { workspaceId });
      void this._logTaskEvent(workspace, "context-cleared", "Sent /clear to Worker and Judge before initial prompt");
    } catch (err: unknown) {
      log.warn("task start: context clear failed (proceeding anyway)", {
        workspaceId,
        err: (err as Error)?.message,
      });
    }
    if (!refresh()) return false;
    task.needsContextClear = false;
  }

  if (!refresh()) return false;
  const prompt = buildInitialWorkerPrompt(task);
  if (!(await this._injectPrompt(workerSessionId, prompt, workspace))) return false;
  if (!refresh()) return false;
  task.promptSent = true;
  const detail = task.description ? "Prompt sent to Worker" : "Prompt sent to Worker (task in TASK.md)";
  log.info("task started, prompt sent to worker", {
    workspaceId,
    taskId: task.taskId,
    hasDescription: !!task.description,
  });
  void this._logTaskEvent(workspace, "task-started", detail);

  this._broadcastState!();
  return true;
}

export function stopTask(this: AgentTaskRunner, workspaceId: string): boolean {
  const workspace = this._findTaskWorkspace(workspaceId);
  if (!workspace) return false;
  this._cancelTaskInjections(workspace);
  this._forgetUserActivity(workspace);

  // Krok 4 — record where we paused from so Continue resumes to the right
  // state (e.g. judge-evaluating, so the verdict gets read) rather than
  // always falling back to "running".
  workspace.task.pausedFromState = workspace.task.state;
  this._setTaskState(workspace.task, "paused");
  this._evaluating.delete(workspaceId);
  log.info("task stopped (paused)", { workspaceId });
  void this._logTaskEvent(workspace, "task-stopped");
  this._broadcastState!();
  return true;
}

export function pauseTask(this: AgentTaskRunner, workspaceId: string): boolean {
  const workspace = this._findTaskWorkspace(workspaceId);
  if (!workspace) return false;
  // "capturing-context" is attached-only (never produced for standard
  // tasks) — pausing mid-capture is a valid user action (plan §6.1).
  if (
    workspace.task.state !== "running" &&
    workspace.task.state !== "evaluating" &&
    workspace.task.state !== "judge-evaluating" &&
    workspace.task.state !== "refreshing" &&
    workspace.task.state !== "capturing-context"
  )
    return false;

  this._cancelTaskInjections(workspace);
  this._forgetUserActivity(workspace);

  // Krok 4 — capture the pre-pause state for a correct Continue.
  workspace.task.pausedFromState = workspace.task.state;
  this._setTaskState(workspace.task, "paused");
  this._evaluating.delete(workspaceId);
  log.info("task paused", { workspaceId });
  void this._logTaskEvent(workspace, "task-paused");
  this._broadcastState!();
  return true;
}

export function _nextOperationId(this: AgentTaskRunner): number {
  this._operationSequence += 1;
  return this._operationSequence;
}

/**
 * Single gate in front of every action that drives an attached task forward
 * by injecting into the Primary (Start/Continue/answer). Each of those would
 * otherwise flip the badge to a working state and then write into a session
 * that no longer exists — the injections are fire-and-forget, so the failure
 * would only ever surface in the log.
 *
 * Returns true when the action may proceed. Recovery from a missing Primary
 * is delete-and-recreate (plan §8.7 step 5), so nothing here clears the flag;
 * only a task workspace bound to a live conversation ever gets past it.
 */
export function _assertAttachedPrimaryAvailable(
  this: AgentTaskRunner,
  workspace: TaskWorkspaceState,
  action: string,
): boolean {
  const task = workspace.task;
  if (task.mode !== "attached" || !task.primaryMissing) return true;
  log.warn("attached action refused: Primary is gone", { workspaceId: workspace.id, action });
  void this._logTaskEvent(
    workspace,
    "attached-action-refused",
    `${action} refused — the Primary conversation no longer exists. Delete this companion task and create a new one against a live conversation.`,
  );
  return false;
}

export function resumeTask(this: AgentTaskRunner, workspaceId: string): boolean {
  const workspace = this._findTaskWorkspace(workspaceId);
  if (!workspace) return false;
  const resumable = new Set(["paused", "completed", "failed"]);
  if (!resumable.has(workspace.task.state)) return false;
  if (!this._assertAttachedPrimaryAvailable(workspace, "Continue")) return false;

  const task = workspace.task;
  const previousState = task.state;
  this._forgetUserActivity(workspace);
  this._takeUserWordForScreens(workspace, ["worker", "judge"], "continue");
  this._advanceTaskLifecycle(workspaceId, "resume");
  // Restore to the state we were in before pausing, not always "running".
  // If paused during judge-evaluating, resume to judge-evaluating so the
  // verdict can be read. If paused from capturing-context (attached only),
  // resume there so capture readiness gets re-checked. If paused from
  // evaluating/refreshing, fall back to running (the evaluation was
  // interrupted and needs to restart from the next worker idle).
  const pausedFromState = task.pausedFromState;
  const attachedPauseOrigins = new Set(["judge-evaluating", "capturing-context", "awaiting-user", "brief-ready"]);
  const resumeTo: TaskStateKind = attachedPauseOrigins.has(task.pausedFromState)
    ? (task.pausedFromState as TaskStateKind)
    : "running";
  task.pausedFromState = "";
  task.judgePolicyViolation = false;

  this._setTaskState(task, resumeTo);
  log.info("task resumed", { workspaceId, previousState, resumeTo });
  void this._logTaskEvent(workspace, "task-resumed", `Resumed to ${resumeTo}`);
  this._broadcastState!();
  const resumedWorkspace = this._findTaskWorkspace(workspaceId);
  if (!resumedWorkspace || resumedWorkspace.task.taskId !== task.taskId) return true;
  const operation = this._captureTaskOperation(resumedWorkspace, "resume-reconcile", { round: true });

  // Krok 3 — resume actively reconciles against on-disk state instead of
  // passively flipping the badge and waiting for an idle hook that may never
  // arrive (incident A: "nothing happened"). All the disk reads are async, so
  // run it fire-and-forget; resumeTask stays synchronous for its callers.
  this._reconcileAfterResume(resumedWorkspace, { previousState, pausedFromState, resumeTo }, operation).catch(
    (err: unknown) => {
      log.error("reconcileAfterResume failed", { workspaceId, err: (err as Error)?.message });
    },
  );

  return true;
}

/**
 * Krok 3 — drive the loop forward on resume based on what's actually on disk,
 * rather than waiting for an idle hook. Branches (first match wins):
 *
 *   0. showerResumePrompt set → recovery owns injection (deferred idle). Skip.
 *   1. verdict.json present AND the last round has no judgeVerdict → an unread
 *      verdict (possibly written during the pause) → process it, regardless of
 *      where we paused from. (Incident A step 4→6.)
 *   2. resumed to judge-evaluating, no verdict → re-run the full evaluation so
 *      the "all passed" branch rebuilds and injects a self-contained judge
 *      prompt — far better than a context-less nudge to a fresh judge.
 *   3. resumed to running, promptSent:
 *        - WORK_LOCK absent → worker signalled done → evaluate.
 *        - WORK_LOCK present, worker idle → inject a continuation prompt.
 *        - WORK_LOCK present, worker busy → let it run (its hook drives the loop).
 *   4. promptSent === false → late-deliver the initial prompt (old behaviour).
 *
 * Resuming a terminal task (completed/failed) only reconciles an unread
 * verdict; otherwise it leaves the task running for the user (Send Back / Reset
 * are the explicit terminal-task flows).
 */
export async function _reconcileAfterResume(
  this: AgentTaskRunner,
  initialWorkspace: TaskWorkspaceState,
  { previousState, pausedFromState, resumeTo }: { previousState: string; pausedFromState: string; resumeTo: string },
  operation: TaskOperationContext,
): Promise<void> {
  let workspace = initialWorkspace;
  let task = workspace.task;
  const workspaceId = operation.workspaceId;
  let expectedStates: ReadonlySet<string> = new Set([resumeTo]);
  const refresh = (): boolean => {
    const fresh = this._currentTaskOperation(operation, expectedStates);
    if (!fresh) return false;
    workspace = fresh;
    task = fresh.task;
    return true;
  };

  if (task.mode === "attached") {
    return this._reconcileAttachedAfterResume(workspace, { previousState, pausedFromState, resumeTo }, operation);
  }

  const workerSessionId = `${workspaceId}:${task.workerPanelId}`;

  // 0. Recovery (resolveTaskRecovery) injects via the deferred-idle path — do
  // not double-drive it.
  if (task.showerResumePrompt) {
    void this._logTaskEvent(
      workspace,
      "task-resumed-reconcile",
      "Recovery prompt pending — deferring to recovery idle path",
    );
    return;
  }

  // 1. Unread verdict on disk — highest priority, independent of pausedFromState.
  const verdict = await readVerdict(workspace.cwd, task.taskId, log);
  if (!refresh()) return;
  const verdictPresent = verdict.reason !== "Judge did not produce a verdict file.";
  const rounds = task.rounds as unknown as TaskRound[];
  const lastRound = rounds?.[rounds.length - 1];
  const lastRoundUnjudged = !lastRound || !lastRound.judgeVerdict;
  if (verdictPresent && lastRoundUnjudged) {
    log.info("reconcileAfterResume: unread verdict on disk — processing", { workspaceId, verdict: verdict.verdict });
    if (task.state !== "judge-evaluating") this._setTaskState(task, "judge-evaluating");
    expectedStates = new Set(["judge-evaluating"]);
    void this._logTaskEvent(
      workspace,
      "task-resumed-reconcile",
      `Unread verdict on disk (${verdict.verdict}) — processing it.`,
    );
    this._broadcastState!();
    await this._handleJudgeVerdict(workspace, "resume-reconcile", operation);
    return;
  }

  // 2. Was judge-evaluating, no verdict → re-run evaluation to rebuild a
  // self-contained judge prompt (checks pass: WORK_LOCK is gone).
  if (resumeTo === "judge-evaluating" || pausedFromState === "judge-evaluating") {
    log.info("reconcileAfterResume: judge-evaluating with no verdict — re-running evaluation", { workspaceId });
    task.judgeNudged = false;
    if (task.state !== "running") this._setTaskState(task, "running");
    expectedStates = new Set(["running"]);
    void this._logTaskEvent(
      workspace,
      "task-resumed-reconcile",
      "No verdict — re-running evaluation to rebuild judge prompt.",
    );
    this._broadcastState!();
    await this._evaluateWorker(workspace);
    return;
  }

  // 4. Initial prompt never delivered → send it now (old late-delivery path).
  if (!task.promptSent) {
    log.info("reconcileAfterResume: initial prompt never delivered — injecting", { workspaceId });
    void this._logTaskEvent(workspace, "task-resumed-reconcile", "Initial prompt was never delivered — injecting now.");
    const prompt = buildInitialWorkerPrompt(task);
    if (!refresh()) return;
    if (!(await this._injectPrompt(workerSessionId, prompt, workspace))) return;
    if (!refresh()) return;
    task.promptSent = true;
    this._broadcastState!();
    return;
  }

  // Terminal tasks (completed/failed) with a judged last round: leave running
  // for the user — don't silently re-evaluate. Send Back / Reset are explicit.
  if (previousState === "completed" || previousState === "failed") {
    void this._logTaskEvent(
      workspace,
      "task-resumed-reconcile",
      `Resumed terminal task (${previousState}); awaiting user.`,
    );
    return;
  }

  // 3. Resumed to running with a prompt already sent — decide by WORK_LOCK.
  const workerDone = await this.isWorkerCompleted(workspaceId);
  if (!refresh()) return;
  if (workerDone) {
    log.info("reconcileAfterResume: WORK_LOCK absent — running evaluation", { workspaceId });
    void this._logTaskEvent(
      workspace,
      "task-resumed-reconcile",
      "WORK_LOCK absent — worker signalled done; evaluating.",
    );
    await this._evaluateWorker(workspace);
    return;
  }

  // Work remains. If the worker is provably busy, let its own hook drive the
  // loop; otherwise it's idle and stuck — inject a continuation prompt.
  if (this._isSessionBusy?.(workerSessionId)) {
    log.info("reconcileAfterResume: worker busy — letting it run", { workspaceId });
    void this._logTaskEvent(workspace, "task-resumed-reconcile", "Worker busy — letting it continue.");
    return;
  }
  const continuation = task.lastJudgeInstructions
    ? `Continue the task. Outstanding judge feedback to address:\n\n${task.lastJudgeInstructions}`
    : buildRecoveryPrompt({ role: "worker", round: task.currentRound, taskId: task.taskId });
  log.info("reconcileAfterResume: worker idle with work remaining — injecting continuation", { workspaceId });
  void this._logTaskEvent(
    workspace,
    "task-resumed-reconcile",
    "Worker idle with work remaining — injecting continuation prompt.",
  );
  if (!refresh()) return;
  await this._injectPrompt(workerSessionId, continuation, workspace);
  if (!refresh()) return;
}

/**
 * Reset a task to idle state — clears round history, recreates WORK_LOCK,
 * and returns to a clean starting point. Used for "Reset & Retry".
 */
export async function resetTask(
  this: AgentTaskRunner,
  workspaceId: string,
  { includeIdle = false }: { includeIdle?: boolean } = {},
): Promise<boolean> {
  let workspace = this._findTaskWorkspace(workspaceId);
  if (!workspace) return false;
  // "brief-ready" is attached-only (never produced for standard tasks) —
  // plan §4.13 allows resetting+recreating from that paused-equivalent state.
  const resettable = new Set(["paused", "completed", "failed", "brief-ready"]);
  if (includeIdle) resettable.add("idle");
  if (!resettable.has(workspace.task.state)) return false;

  let task = workspace.task;
  this._cancelTaskInjections(workspace);
  this._forgetUserActivity(workspace);
  const previousState = task.state;
  const isAttached = task.mode === "attached";
  this._advanceTaskLifecycle(workspaceId, "reset");
  const operation = this._captureTaskOperation(workspace, "reset-task");
  const refresh = (): boolean => {
    const fresh = this._currentTaskOperation(operation, new Set([previousState]));
    if (!fresh) return false;
    workspace = fresh;
    task = fresh.task;
    return true;
  };

  // The ONE step of a reset that can fail is the filesystem one, and it used
  // to run last — after the state had already been flipped to `idle` and the
  // round history wiped. A failure there left a task that was neither reset
  // nor retryable: `idle` is not in `resettable`, so a second Reset was
  // refused outright, and recovery reported `failed` on a task it had
  // already destroyed (V5 review, §"P1 — failed recovery může zanechat task
  // jako running", oprava "fresh musí být transakční").
  //
  // So the file is written FIRST and the destructive mutation is committed
  // only once it is on disk. A failure is then a true no-op: the task keeps
  // its state, its rounds and its resettability, and the caller's `false`
  // means "nothing happened", not "half of it happened".
  if (!isAttached && !(await this._recreateWorkLock(workspace, "reset"))) {
    log.warn("task reset refused: WORK_LOCK could not be recreated", { workspaceId, previousState });
    void this._logTaskEvent(
      workspace,
      "task-reset-failed",
      "Reset did not run — WORK_LOCK could not be written. The task is unchanged and can be reset again.",
    );
    return false;
  }

  if (!refresh()) return false;

  this._setTaskState(task, "idle");
  task.baselineHead = undefined;
  task.verificationHead = undefined;
  task.verifiedHead = undefined;
  task.currentRound = 0;
  task.rounds = [];
  task.promptSent = false;
  task.pausedFromState = "";
  task.showerResumePrompt = "";
  task.lastShowerRound = 0;
  task.rateLimitedUntil = null;
  if (isAttached) {
    // Attached Primary is externally owned — Reset must NEVER send /clear
    // to it (plan §8.6). Also clear attached-only round bookkeeping so a
    // fresh capture starts from a clean slate.
    task.captureStartedAt = undefined;
    task.contextApprovedAt = undefined;
    task.companionPhase = undefined;
    task.pendingQuestions = [];
    task.verificationNotRequired = false;
    task.companionEvidence = undefined;
    task.companionLastFeedbackAt = undefined;
    // companionEvaluationAttempt is deliberately NOT reset — it is what makes
    // the previous run's verdict.json (same role, same baseline phase, same
    // round 1) detectable as stale instead of being read as the answer to the
    // first evaluation of the new run. Only the handled marker is dropped.
    task.companionVerdictHandledAttempt = undefined;
    task.captureNudged = false;
    task.judgePolicyViolation = false;
    // primaryMissing is deliberately NOT cleared: Reset re-runs the capture
    // against the same binding, and nothing here re-attaches a Primary that
    // no longer exists. Clearing it only made the task look continuable
    // again — the next Start would inject into a dead session.
    task.repeatedBlockingFindingIds = [];
  } else {
    // Tell the next Start to wipe Worker + Judge conversational context so
    // they don't run on stale memory of the previous attempt — particularly
    // important if the user edits the brief between Reset and Start.
    task.needsContextClear = true;
  }
  // Preserve lastJudgeInstructions — might be useful for next run
  this._evaluating.delete(workspaceId);
  this._clearWorkLockOverrideTimer(workspaceId);
  this._stopPeriodicWorkLockProbe(workspaceId);
  this._clearRateLimitResumeTimer(workspaceId, "worker");
  this._rateLimitCtx.delete(this._rlKey(workspaceId, "worker"));
  // Krok 9 — clear any judge rate-limit hold/timer/retry-ctx too.
  this._rateLimitCtx.delete(this._rlKey(workspaceId, "judge"));
  this._judgeRateLimitedUntil.delete(workspaceId);
  this._clearRateLimitResumeTimer(workspaceId, "judge");
  // Krok 9c — reset the short-turn heuristic for the fresh attempt.
  this._workerInjectAt.delete(workspaceId);
  this._shortWorkerTurns.delete(workspaceId);
  // Drop the per-session last-instruction cache and dropout counters so a
  // fresh run never resends a stale prompt or carries an old restart tally.
  for (const sid of [sessionIdFor(workspace, "worker"), sessionIdFor(workspace, "judge")]) {
    this._lastInjected.delete(sid);
    this._dropoutCtx.delete(sid);
  }

  log.info("task reset", { workspaceId, previousState });
  void this._logTaskEvent(workspace, "task-reset", `Previous state: ${previousState}`);
  this._broadcastState!();
  return true;
}

/**
 * Manually re-send the last instruction we injected into the worker or judge
 * session. Escape hatch for when an agent dropped out of agent mode and the
 * auto-restart didn't (or couldn't) recover — e.g. a CLI sitting at a forced
 * update / login prompt the runner can't drive. Re-injects verbatim via the
 * normal injection path (rebuilding PROMPT.md for long prompts).
 */
export async function resendLastInstruction(
  this: AgentTaskRunner,
  workspaceId: string,
  role: "worker" | "judge",
): Promise<boolean> {
  const workspace = this._findTaskWorkspace(workspaceId);
  if (!workspace) return false;
  const sessionId = sessionIdFor(workspace, role);
  const vouched = this._takeUserWordForScreens(workspace, [role], "resend");
  // A write into this session is already on its way (waiting for the user,
  // or going in) — possibly before any instruction was sent, like the /clear
  // ahead of the first one: a second write beside it would glue the two
  // together in the composer, and it carries the latest instruction anyway.
  if ((this._deliveriesInFlight.get(sessionId) ?? 0) > 0 || (this._politeWaits.get(sessionId) ?? 0) > 0) {
    log.info("resendLastInstruction: a delivery to this session is already in progress — not starting another", {
      workspaceId,
      role,
      vouched,
      ...this._politeLogContext(sessionId),
    });
    const where = this._panelPhrase(workspace.task, role);
    void this._logTaskEvent(
      workspace,
      "resend-skipped",
      this._politeWaitReason(sessionId) === "dialog-open"
        ? `The ${role}'s next write is already waiting — behind a dialog open in ${where}. Answer the dialog there and it goes in.`
        : vouched
          ? `Taken as your word that ${where} is at its prompt: the ${role}'s next write goes in as soon as the panel is free.`
          : `The ${role}'s next write is already on its way — it goes in as soon as the panel is free.`,
    );
    this._broadcastState!();
    return true;
  }
  const text = this._lastInjected.get(sessionId);
  if (!text) {
    log.warn("resendLastInstruction: nothing to resend", { workspaceId, role });
    void this._logTaskEvent(workspace, "resend-skipped", `No previous ${role} instruction to resend yet.`);
    return false;
  }
  log.info("resendLastInstruction: re-injecting last instruction", { workspaceId, role, length: text.length });
  void this._logTaskEvent(workspace, "resend-instruction", `Manually re-sent the last instruction to the ${role}.`);
  this._injectPrompt(sessionId, text, workspace).catch((err: unknown) => {
    log.error("resendLastInstruction: inject failed", { workspaceId, role, err: (err as Error)?.message });
  });
  this._broadcastState!();
  return true;
}

/**
 * User rejects the judge's "complete" (or max-rounds "failed") verdict and
 * sends the worker back to the loop with their own feedback. Treated as an
 * override of the last verdict: recreates WORK_LOCK, starts a new round, and
 * injects a user-feedback prompt that tells the worker to re-run the full
 * self-audit and address the feedback plus any additional gaps.
 */
export async function rejectTaskVerdict(
  this: AgentTaskRunner,
  workspaceId: string,
  feedback: string,
): Promise<boolean> {
  const workspace = this._findTaskWorkspace(workspaceId);
  if (!workspace) return false;
  // Taken synchronously, before the first await below — the dialog leaves its
  // "Send back" button live for the whole request, so a double click delivers
  // two calls in the same tick and the reopenable-state check alone lets both
  // through (see _rejectingVerdict).
  if (this._rejectingVerdict.has(workspaceId)) {
    log.warn("rejectTaskVerdict: already in flight for this workspace", { workspaceId });
    return false;
  }
  const owner = this._nextOperationId();
  this._rejectingVerdict.add(workspaceId);
  this._rejectOwners.set(workspaceId, owner);
  try {
    return await this._rejectTaskVerdict(workspace, feedback, owner);
  } finally {
    if (this._rejectOwners.get(workspaceId) === owner) {
      this._rejectOwners.delete(workspaceId);
      this._rejectingVerdict.delete(workspaceId);
    }
  }
}
