import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { runEffect } from "./effect/runtime.js";
import { TaskFileError } from "./effect/errors/task-errors.js";
import { getProvider } from "./providers/provider-registry.js";
import type { ParsedProviderConfig } from "./providers/provider-registry.js";
import {
  VERDICT_FILE,
  HANDOFF_FILE,
  CONTEXT_FILE,
  taskDirRel,
  companionVerdictContract,
  COMPLETION_REQUIRES_FRESH_VERIFICATION,
} from "./agent-task-utils.js";
import type { CompanionVerdict } from "./agent-task-utils.js";
import {
  buildContextCapturePrompt,
  buildCompanionPrompt,
  buildCompanionFeedbackPrompt,
  buildVerificationNudgePrompt,
  buildCompletionEvidencePrompt,
  buildCompanionAnswerPrompt,
  buildAttachedCompanionRecoveryPrompt,
} from "./agent-task-prompts.js";
import { execCommand } from "./agent-task-exec.js";
import {
  appendUserClarification,
  clearVerdict,
  ensureGitIgnore,
  readCaptureFiles,
  readCompanionVerdict,
  readTaskMd,
  readVerificationRecord,
  validateCaptureFiles,
  writeCompanionInitialFiles,
  writeVerificationTemplate,
} from "./agent-task-files.js";
import type { VerificationRecord } from "./agent-task-files.js";
import { captureGitHead, getGitContext } from "./agent-task-git.js";
import type { AppState } from "../shared/types/state.js";
import type { CompanionRole } from "../shared/types/task.js";
import { formatWorkspaceDisplayName } from "../shared/workspace-display.js";
import { cloneSandboxHostCommands } from "../shared/sandbox.js";
import type { TaskBindingRole } from "../shared/task-states.js";
import { log, COMPANION_ROLE_DISPLAY_NAMES, TASK_ADVANCED_CHECKS, sessionIdFor } from "./agent-task-runner-support.js";
import type {
  RuntimeTaskState,
  TaskWorkspaceState,
  TaskOperationContext,
  ExpectedTaskOperationRefusal,
  TaskRound,
} from "./agent-task-runner-support.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";

// ---------------------------------------------------------------------------
// Attached mode (Companion loop). These
// methods are deliberately PARALLEL to the Worker/Judge methods above
// rather than branching inside them: every entry point that can receive an
// attached task dispatches here as its very first action, so standard
// tasks execute the exact same code they always did (plan §14 "Běžné task
// workspaces se chovají beze změny").
// ---------------------------------------------------------------------------

/**
 * Build an attached task workspace object (not yet persisted — caller
 * saves via runtime.saveWorkspace, mirroring createTaskWorkspace). Only
 * Dashboard + Companion panels: there is no Worker panel because the
 * Worker/"Primary" role is an existing, externally-owned session that
 * keeps living in its own workspace (plan §6).
 */
export function createCompanionTaskWorkspace(
  this: AgentTaskRunner,
  {
    state,
    workerWorkspaceId,
    workerPanelId,
    primaryProvider,
    companionRole,
    companionProvider,
    companionCommand,
    focus,
    maxRounds,
    autoStartAfterCapture,
    callerProfileId = "",
  }: {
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
  },
): TaskWorkspaceState {
  const sourceWorkspace = state.workspaces?.find((w) => w.id === workerWorkspaceId);
  if (!sourceWorkspace) {
    throw new Error(`createCompanionTaskWorkspace: source workspace not found: ${workerWorkspaceId}`);
  }
  const sourcePanel = sourceWorkspace.panels?.find((p) => p.id === workerPanelId);
  if (!sourcePanel) {
    throw new Error(`createCompanionTaskWorkspace: source panel not found: ${workerPanelId}`);
  }

  const workspaceId = `workspace-${randomUUID()}`;
  const dashboardPanelId = `panel-${randomUUID()}`;
  const judgePanelId = `panel-${randomUUID()}`;

  const roleLabel = COMPANION_ROLE_DISPLAY_NAMES[companionRole];
  const autoName = `${roleLabel}: ${formatWorkspaceDisplayName(sourceWorkspace)}`;

  // Same stable per-parent ordinal scheme as createTaskWorkspace, scoped by
  // the SOURCE workspace id (companion loops are children of the source,
  // not of each other).
  const siblings = (state.workspaces || []).filter(
    (w) => w.kind === "task" && (w.task?.parentWorkspaceId || "") === workerWorkspaceId,
  );
  const maxSeq = siblings.reduce((max, w) => Math.max(max, w.task?.sequenceNumber || 0), 0);
  const sequenceNumber = Math.max(maxSeq, siblings.length) + 1;

  const jp = getProvider(companionProvider.providerId);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const jpCtor = jp.constructor as any;
  // Same precedence as a standard task's worker/judge: an explicit command
  // wins, otherwise build one from the picked provider. Whether to bypass
  // permission prompts is the user's choice — a companion that has to ask
  // before reading a file cannot run its loop unattended.
  const resolvedJudgeCmd =
    companionCommand?.trim() ||
    jp.buildCommand({
      model: companionProvider.model,
      effort: companionProvider.effort,
      role: "judge",
      skipPermissions: companionProvider.skipPermissions === true,
    });
  const judgeTitle = `${roleLabel} (${jpCtor.displayName} ${companionProvider.model})`;

  return {
    id: workspaceId,
    name: autoName,
    icon: "\u{1F916}", // 🤖
    color: sourceWorkspace.color || "#7C4DFF",
    kind: "task",
    source: "manual",
    pluginId: "",
    // Effective cwd = the source PANEL's cwd if set, else the source
    // workspace's cwd (plan §7) — a live conversation's cwd may differ
    // from its workspace's nominal cwd (e.g. a manually-cd'd shell tab).
    cwd: sourcePanel.cwd || sourceWorkspace.cwd,
    gitRoots: [],
    activeRootPath: "",
    notes: "",
    profileId: sourceWorkspace.profileId || callerProfileId || "default",
    connectionId: "",
    activePanelId: dashboardPanelId,
    activeViewId: null,
    splitLayout: null,
    splitViewIds: [],
    starred: false,
    // A Companion reads the same checkout as its Primary, so it runs inside the same sandbox.
    sandboxEnabled: sourceWorkspace.sandboxEnabled === true,
    sandboxAllowedDomains: [...(sourceWorkspace.sandboxAllowedDomains ?? [])],
    sandboxBlockedDomains: [...(sourceWorkspace.sandboxBlockedDomains ?? [])],
    sandboxKeychainRead: sourceWorkspace.sandboxKeychainRead === true,
    sandboxHostCommands: cloneSandboxHostCommands(sourceWorkspace.sandboxHostCommands),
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
        id: judgePanelId,
        title: judgeTitle,
        command: resolvedJudgeCmd,
        shell: true,
        startup: "default",
      },
    ],
    task: {
      taskId: randomUUID(),
      description: "",
      parentWorkspaceId: workerWorkspaceId,
      worktreeBase: "",
      worktreeBranch: "",
      workerPanelId,
      judgePanelId,
      maxRounds: maxRounds || 10,
      showerInterval: 0, // Shower is disabled for attached tasks (plan §8.6).
      state: "idle",
      currentRound: 0,
      rounds: [],
      lastShowerRound: 0,
      lastJudgeInstructions: "",
      workerProviderConfig: primaryProvider || null,
      // Stored config must agree with the command actually built above, so
      // that a reload or a Continue rebuilds the same agent.
      judgeProviderConfig: { ...companionProvider, skipPermissions: companionProvider.skipPermissions === true },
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
      mode: "attached",
      workerWorkspaceId,
      companionRole,
      companionFocus: focus?.trim() || "",
      autoStartAfterCapture: autoStartAfterCapture === true,
    } as RuntimeTaskState,
  };
}

/** Attached counterpart to writeInitialFiles — TASK.md + WORKER.md +
 * JUDGE_PROMPT.md only (no TODO.md/WORK_LOCK; see writeCompanionInitialFiles). */
export async function writeCompanionFiles(this: AgentTaskRunner, cwd: string, task: RuntimeTaskState): Promise<void> {
  log.info("writing companion initial files", { cwd, taskId: task.taskId, role: task.companionRole });
  await runEffect(
    Effect.all(
      [
        Effect.tryPromise({
          try: () => writeCompanionInitialFiles(cwd, task, log),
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
}

/** Attached counterpart to startTask's body — dispatches by current state
 * instead of always injecting the initial worker prompt. */
export async function _startAttachedTask(
  this: AgentTaskRunner,
  initialWorkspace: TaskWorkspaceState,
  inheritedOperation?: TaskOperationContext,
): Promise<boolean> {
  let workspace = initialWorkspace;
  const actionableState = workspace.task.state;
  if (actionableState !== "idle" && actionableState !== "brief-ready") return false;
  if (!this._assertAttachedPrimaryAvailable(workspace, "Start")) return false;
  if (!inheritedOperation) {
    this._advanceTaskLifecycle(workspace.id, "attached-start");
    const fresh = this._findTaskWorkspace(workspace.id);
    if (!fresh || fresh.task.taskId !== workspace.task.taskId) return false;
    workspace = fresh;
  }
  const operation =
    inheritedOperation ??
    this._captureTaskOperation(workspace, "attached-start", {
      round: workspace.task.state === "brief-ready",
    });
  let task = workspace.task;
  const refresh = (states?: ReadonlySet<string>): boolean => {
    const fresh = this._currentTaskOperation(operation, states);
    if (!fresh) return false;
    workspace = fresh;
    task = fresh.task;
    return true;
  };
  const workspaceId = workspace.id;

  if (task.state === "idle") {
    const baselineHead = await captureGitHead(workspace.cwd);
    if (!refresh(new Set(["idle"]))) return false;
    task.baselineHead = baselineHead || undefined;
    task.verificationHead = undefined;
    task.verifiedHead = undefined;
    const sessionId = sessionIdFor(workspace, "worker");
    this._setTaskState(task, "capturing-context");
    // Stamped BEFORE the prompt goes out: nothing ever deletes CONTEXT.md /
    // HANDOFF.md, so this is the only thing separating "the Primary just
    // wrote a capture" from "a capture from before the last Reset is still
    // lying on disk".
    task.captureStartedAt = new Date().toISOString();
    const prompt = buildContextCapturePrompt(task);
    try {
      if (!(await this._injectPrompt(sessionId, prompt, workspace))) return false;
      if (!refresh(new Set(["capturing-context"]))) return false;
    } catch (err: unknown) {
      if (!refresh(new Set(["capturing-context"]))) return false;
      log.error("startAttachedTask: failed to inject capture prompt", {
        workspaceId,
        err: (err as Error)?.message,
      });
      this._setTaskState(task, "idle");
      task.captureStartedAt = undefined;
      this._broadcastState!();
      return false;
    }
    log.info("attached task: capture prompt sent to Primary", { workspaceId });
    void this._logTaskEvent(workspace, "capture-started", "Capture prompt sent to the Primary conversation.");
    this._broadcastState!();
    return true;
  }

  if (task.state === "brief-ready") {
    task.contextApprovedAt = new Date().toISOString();
    task.currentRound = 1;
    task.rounds = [];
    this._ensureRunningRound(task);
    this._setTaskState(task, "evaluating");
    void this._logTaskEvent(workspace, "baseline-started", "Baseline companion evaluation requested.");
    this._broadcastState!();
    const evaluationOperation = this._captureTaskOperation(workspace, "attached-baseline", {
      round: true,
    });
    try {
      await this._requestCompanionEvaluation(workspace, "baseline", null, evaluationOperation);
    } catch (err: unknown) {
      if (refresh(new Set(["evaluating"]))) {
        this._setTaskState(task, "brief-ready");
        log.error("startAttachedTask: baseline evaluation failed", {
          workspaceId,
          err: (err as Error)?.message,
        });
        this._broadcastState!();
      }
      return false;
    }
    return true;
  }

  log.debug("startAttachedTask: no-op for current state", { workspaceId, state: task.state });
  return false;
}

/** Attached counterpart to onAgentIdle's dispatch body. */
export function _onAttachedAgentIdle(
  this: AgentTaskRunner,
  workspace: TaskWorkspaceState,
  role: TaskBindingRole,
  sessionId: string,
  source: string,
): boolean {
  const task = workspace.task;
  const workspaceId = workspace.id;

  if (task.state === "paused") {
    log.debug("onAttachedAgentIdle: paused task, falling through to user pipeline", {
      sessionId,
      taskState: task.state,
    });
    return false;
  }

  if (role === "worker") {
    if (task.state === "capturing-context") {
      this._checkCaptureReadiness(workspace, sessionId).catch((err: unknown) => {
        log.error("checkCaptureReadiness error", { workspaceId, err: (err as Error)?.message });
      });
      return true;
    }
    if (task.state === "running") {
      // App-restart recovery (resolveTaskRecovery) stashes a re-orientation
      // prompt here for the freshly re-spawned Primary panel, the same
      // "inject on first idle" pattern the judge branch below uses.
      if (task.showerResumePrompt) {
        const prompt = task.showerResumePrompt;
        task.showerResumePrompt = "";
        this._injectPrompt(sessionId, prompt, workspace).catch((err: unknown) => {
          log.error("primary recovery prompt injection failed", { workspaceId, err: (err as Error)?.message });
        });
        this._broadcastState!();
        return true;
      }
      // Dropout guard: the Primary is an EXTERNALLY OWNED session. Unlike
      // the standard worker, the runner never restarts it — that would be
      // touching a conversation the user owns. Pause with an actionable
      // alert instead (plan §8.6).
      if (this._isAgentDroppedToShell?.(sessionId)) {
        task.pausedFromState = "running";
        this._setTaskState(task, "paused");
        this._evaluating.delete(workspaceId);
        void this._logTaskEvent(
          workspace,
          "primary-dropout",
          "Primary conversation appears to have exited — task paused.",
        );
        this._raiseTaskAlert(
          workspace,
          "failed",
          "Primary conversation appears to have exited. Open Primary to check, then Continue.",
        );
        this._broadcastState!();
        return true;
      }
      this._dropoutCtx.delete(sessionId);
      void this._logTaskEvent(
        workspace,
        "primary-idle-detected",
        `Primary went idle via ${source}. Checking verification…`,
      );
      this._evaluateCompanionRound(workspace).catch((err: unknown) => {
        log.error("evaluateCompanionRound error", { workspaceId, err: (err as Error)?.message });
      });
      return true;
    }
    log.debug("onAttachedAgentIdle: primary idle in non-actionable state, consuming", {
      sessionId,
      taskState: task.state,
    });
    return true;
  }

  // role === "judge" (Companion)
  if (task.state === "judge-evaluating") {
    if (this._programmaticJudges.has(workspaceId)) return true;
    if (task.showerResumePrompt) {
      const prompt = task.showerResumePrompt;
      task.showerResumePrompt = "";
      this._injectPrompt(sessionId, prompt, workspace).catch((err: unknown) => {
        log.error("companion recovery prompt injection failed", { workspaceId, err: (err as Error)?.message });
      });
      this._broadcastState!();
      return true;
    }
    if (this._isAgentDroppedToShell?.(sessionId)) {
      this._handleAgentDropout(workspace, sessionId, "judge").catch((err: unknown) => {
        log.error("handleAgentDropout (companion) error", { workspaceId, err: (err as Error)?.message });
      });
      return true;
    }
    this._dropoutCtx.delete(sessionId);
    void this._logTaskEvent(
      workspace,
      "companion-idle-detected",
      `Companion went idle via ${source}. Reading verdict…`,
    );
    this._handleCompanionVerdict(workspace, source).catch((err: unknown) => {
      log.error("handleCompanionVerdict error", { workspaceId, err: (err as Error)?.message });
    });
    return true;
  }
  log.debug("onAttachedAgentIdle: companion idle in non-actionable state, consuming", {
    sessionId,
    taskState: task.state,
  });
  return true;
}

/**
 * Check whether CONTEXT.md/HANDOFF.md are structurally ready. Nudges once
 * if incomplete; a second incomplete idle pauses with an actionable alert
 * rather than nudging forever (plan §8.3).
 */
export async function _checkCaptureReadiness(
  this: AgentTaskRunner,
  initialWorkspace: TaskWorkspaceState,
  sessionId: string,
  inheritedOperation?: TaskOperationContext,
): Promise<void> {
  let workspace = initialWorkspace;
  const operation = inheritedOperation ?? this._captureTaskOperation(workspace, "capture-readiness");
  let task = workspace.task;
  const refresh = (states: ReadonlySet<string>): boolean => {
    const fresh = this._currentTaskOperation(operation, states);
    if (!fresh) return false;
    workspace = fresh;
    task = fresh.task;
    return true;
  };
  if (task.state !== "capturing-context") return;
  const validation = await validateCaptureFiles(workspace.cwd, task.taskId, {
    sinceIso: task.captureStartedAt || null,
  });
  // Re-check after the async read: a pause/reset may have landed while we
  // were reading the capture files from disk.
  if (!refresh(new Set(["capturing-context"]))) return;

  if (validation.ok) {
    this._setTaskState(task, "brief-ready");
    log.info("attached task: capture complete", {
      workspaceId: workspace.id,
      autoStart: task.autoStartAfterCapture === true,
    });
    void this._logTaskEvent(
      workspace,
      "context-captured",
      task.autoStartAfterCapture
        ? "CONTEXT.md and HANDOFF.md captured — starting the loop without waiting for confirmation."
        : "CONTEXT.md and HANDOFF.md captured — brief ready for review.",
    );
    this._broadcastState!();
    if (task.autoStartAfterCapture) {
      // Deliberately the very same brief-ready branch the Start button
      // drives: approval timestamp, round bookkeeping and the
      // Primary-availability refusal all stay in one place. brief-ready is
      // set BEFORE this await, so the several idle signals that arrive per
      // Primary turn (hook, notification, watcher backstop) can't each
      // launch a baseline — they all early-return on the state check above.
      // A refusal here leaves the task sitting in brief-ready, which is
      // exactly the manual gate, so nothing is ever stranded.
      const started = await this._startAttachedTask(workspace);
      if (!this._currentTaskOperation(operation)) return;
      if (!started) {
        log.warn("attached task: auto-start after capture did not run — brief-ready stands", {
          workspaceId: workspace.id,
        });
      }
    }
    return;
  }

  // A reminder already waiting for the user: this idle has nothing to add.
  if ((this._politeWaits.get(sessionId) ?? 0) > 0) return;
  // An idle after the user's own turn with the Primary is not the capture
  // turn ending incomplete — remind again instead of pausing on their Q&A.
  if (!task.captureNudged || this._userInterjected(sessionId)) {
    task.captureNudged = true;
    const staleFiles = [
      validation.contextStale ? CONTEXT_FILE : "",
      validation.handoffStale ? HANDOFF_FILE : "",
    ].filter(Boolean);
    const nudge = `${CONTEXT_FILE}/${HANDOFF_FILE} capture is not complete yet. ${
      validation.contextExists ? "" : `${CONTEXT_FILE} is missing. `
    }${validation.handoffExists ? "" : `${HANDOFF_FILE} is missing. `}${
      staleFiles.length
        ? `${staleFiles.join(" and ")} ${staleFiles.length > 1 ? "are" : "is"} left over from an earlier capture — rewrite ${staleFiles.length > 1 ? "them" : "it"} from your current context. `
        : ""
    }Finish writing both files with every required section (see your capture instructions), then stop.`;
    if (!refresh(new Set(["capturing-context"]))) return;
    try {
      if (!(await this._injectPrompt(sessionId, nudge, workspace))) return;
    } catch (err: unknown) {
      log.warn("checkCaptureReadiness: nudge injection failed", {
        workspaceId: workspace.id,
        err: (err as Error)?.message,
      });
    }
    if (!this._currentTaskOperation(operation, new Set(["capturing-context"]))) return;
    void this._logTaskEvent(workspace, "capture-nudged", "Reminded Primary to finish CONTEXT.md/HANDOFF.md.");
    this._broadcastState!();
    return;
  }

  task.pausedFromState = "capturing-context";
  this._setTaskState(task, "paused");
  void this._logTaskEvent(workspace, "capture-incomplete", "Capture did not complete after a reminder — task paused.");
  this._raiseTaskAlert(
    workspace,
    "failed",
    "Context capture did not complete. Open Primary, finish CONTEXT.md/HANDOFF.md, then Continue.",
  );
  this._broadcastState!();
}

/**
 * Round-review gate for attached tasks: waits for WORK_LOCK absence (same
 * completion signal as the standard flow), then checks VERIFICATION.md
 * structurally/freshness — NEVER runs a project command (plan §8.4). A
 * missing/invalid/stale record is a Primary-side protocol issue and is
 * nudged directly; the Companion is never spawned for it.
 */
export async function _evaluateCompanionRound(
  this: AgentTaskRunner,
  initialWorkspace: TaskWorkspaceState,
  inheritedOperation?: TaskOperationContext,
): Promise<void> {
  let workspace = initialWorkspace;
  const operation =
    inheritedOperation ?? this._captureTaskOperation(workspace, "attached-round-evaluation", { round: true });
  let task = workspace.task;
  const refresh = (states: ReadonlySet<string>): boolean => {
    const fresh = this._currentTaskOperation(operation, states);
    if (!fresh) return false;
    workspace = fresh;
    task = fresh.task;
    return true;
  };
  const workspaceId = operation.workspaceId;
  if (!refresh(new Set(["running"]))) return;
  if (this._evaluating.has(workspaceId)) return;
  this._clearRateLimitCtx(workspaceId);
  this._evaluating.add(workspaceId);
  this._evaluationOwners.set(workspaceId, operation.id);
  try {
    this._setTaskState(task, "evaluating");
    this._broadcastState!();

    const workLockGone = await this.isWorkerCompleted(workspaceId);
    if (!refresh(new Set(["evaluating"]))) return;
    if (!workLockGone) {
      // Primary hasn't signalled done yet — nothing to evaluate.
      this._setTaskState(task, "running");
      this._broadcastState!();
      return;
    }

    const verification = await readVerificationRecord(workspace.cwd, task.taskId, {
      expectedRound: task.currentRound,
      sinceIso: task.companionLastFeedbackAt || null,
    });
    if (!refresh(new Set(["evaluating"]))) return;

    const structurallyBad =
      verification.status === "missing" || verification.status === "invalid" || verification.status === "stale";
    if (structurallyBad && !task.verificationNotRequired) {
      if (!refresh(new Set(["evaluating"]))) return;
      await this._recreateWorkLock(workspace, "verification-gate");
      if (!refresh(new Set(["evaluating"]))) return;
      const nudge = buildVerificationNudgePrompt(task, verification);
      if (!(await this._injectPrompt(sessionIdFor(workspace, "worker"), nudge, workspace))) return;
      if (!refresh(new Set(["evaluating"]))) return;
      this._setTaskState(task, "running");
      log.info("attached task: verification record not ready, nudged Primary", {
        workspaceId,
        status: verification.status,
      });
      void this._logTaskEvent(
        workspace,
        "verification-missing",
        `VERIFICATION.md is ${verification.status} — asked Primary to record it before the next companion review.`,
      );
      this._broadcastState!();
      return;
    }

    await this._requestCompanionEvaluation(workspace, "round-review", structurallyBad ? null : verification, operation);
  } catch (err: unknown) {
    if (refresh(new Set(["evaluating"]))) {
      task.pausedFromState = "evaluating";
      this._setTaskState(task, "paused");
      log.error("evaluateCompanionRound: evaluation request failed", {
        workspaceId,
        err: (err as Error)?.message,
      });
      this._broadcastState!();
    }
    throw err;
  } finally {
    if (this._evaluationOwners.get(workspaceId) === operation.id) {
      this._evaluationOwners.delete(workspaceId);
      this._evaluating.delete(workspaceId);
    }
  }
}

/** IDs of every blocking finding ever raised for this task, across rounds —
 * used so the Companion prompt can require RESOLVED/STILL OPEN/REOPENED
 * tracking rather than losing history each round (plan §4.15). */
export function _collectPreviousCompanionFindingIds(this: AgentTaskRunner, task: RuntimeTaskState): string[] {
  const rounds = (task.rounds as unknown as TaskRound[]) || [];
  const ids = new Set<string>();
  for (const r of rounds) {
    const list = r.companionFindingIds as string[] | undefined;
    if (Array.isArray(list)) for (const id of list) ids.add(id);
  }
  return [...ids];
}

/**
 * The identity a verdict on disk must carry to count as the answer to the
 * evaluation currently in flight. role/phase/round are not enough on their
 * own — a `needs-input` answer and a withheld completion both re-evaluate the
 * same phase and round — so the attempt counter is part of it. Every
 * readCompanionVerdict call site goes through here so they can never disagree.
 */
export function _companionVerdictExpectation(
  this: AgentTaskRunner,
  task: RuntimeTaskState,
): {
  role: string;
  phase: string;
  round: number;
  evaluationAttempt?: number;
} {
  return {
    role: task.companionRole || "reviewer",
    phase: task.companionPhase || "baseline",
    round: task.currentRound || 1,
    evaluationAttempt: task.companionEvaluationAttempt,
  };
}

/**
 * Has the verdict for the evaluation currently in flight already been
 * processed? Used by the watcher backstop to decide whether a verdict file it
 * found still needs handling.
 */
export function _companionVerdictAlreadyHandled(this: AgentTaskRunner, task: RuntimeTaskState): boolean {
  const attempt = task.companionEvaluationAttempt;
  if (attempt === undefined) {
    // Mid-evaluation when the task was upgraded: no attempt was ever handed
    // out, so the round chip's verdict is the only marker that exists.
    const rounds = task.rounds as unknown as TaskRound[];
    return Boolean(rounds?.[rounds.length - 1]?.judgeVerdict);
  }
  return task.companionVerdictHandledAttempt === attempt;
}

/** Build + inject the Companion evaluation prompt and move to judge-evaluating. */
export async function _requestCompanionEvaluation(
  this: AgentTaskRunner,
  workspace: TaskWorkspaceState,
  phase: "baseline" | "round-review" | "recovery",
  verification: VerificationRecord | null,
  inheritedOperation?: TaskOperationContext,
): Promise<void> {
  if (inheritedOperation) {
    const inheritedWorkspace = this._currentTaskOperation(inheritedOperation);
    if (!inheritedWorkspace) return;
    workspace = inheritedWorkspace;
  }
  let current = workspace;
  const operation = this._captureTaskOperation(workspace, `companion-evaluation:${phase}`, { round: true });
  let task = current.task;
  const refresh = (states?: ReadonlySet<string>): boolean => {
    const fresh = this._currentTaskOperation(operation, states);
    if (!fresh) return false;
    current = fresh;
    task = fresh.task;
    return true;
  };
  const workspaceId = operation.workspaceId;
  if (!refresh()) return;
  const initialState = task.state;
  const allowedStartStates = phase === "recovery" ? new Set(["running", "evaluating"]) : new Set(["evaluating"]);
  if (!allowedStartStates.has(initialState)) return;
  const round = task.currentRound || 1;
  // New evaluation identity. Bumped before the prompt is built so the number
  // the Companion is told to echo is the one every later read expects, and
  // the previous attempt's handled marker no longer matches.
  const evaluationAttempt = (task.companionEvaluationAttempt || 0) + 1;
  task.companionEvaluationAttempt = evaluationAttempt;
  const refreshEvaluation = (): boolean =>
    refresh(new Set([initialState])) && task.companionEvaluationAttempt === evaluationAttempt;

  // TASK.md is re-read on EVERY evaluation: an attached task's in-memory
  // description is always empty, and manual brief edits / appended user
  // clarifications only ever land on disk. A cached copy would quote an
  // empty brief to the evaluator.
  const [verificationHead, gitContext, captured, taskMd] = await Promise.all([
    captureGitHead(current.cwd),
    getGitContext(current.cwd, { execCommand, log }),
    readCaptureFiles(current.cwd, task.taskId),
    readTaskMd(current.cwd, task.taskId),
  ]);
  if (!refreshEvaluation()) return;
  task.verificationHead = verificationHead || undefined;
  const previousFindingIds = this._collectPreviousCompanionFindingIds(task);

  const prompt = await buildCompanionPrompt({
    task,
    phase,
    round,
    evaluationAttempt,
    taskMd,
    contextMd: captured.contextMd,
    handoffMd: captured.handoffMd,
    gitContext,
    cwd: current.cwd,
    verification,
    previousFindingIds,
  });
  if (!refreshEvaluation()) return;

  // Evidence ledger for the completion floor: record what this evaluation was
  // actually given, so the verdict's verificationReview can be checked against
  // reality instead of taken at its word (see _handleCompanionVerdict).
  task.companionEvidence = verification
    ? { status: verification.status, mtimeIso: verification.mtimeIso, round: verification.round }
    : { status: "not-provided", mtimeIso: null, round: null };

  const judgeSessionId = sessionIdFor(current, "judge");
  task.judgeNudged = false;
  // A fresh evaluation gets a fresh repair budget — a rejection carried over
  // from the previous one must not pause this evaluation on its first slip.
  task.companionRepairAttempts = 0;
  task.companionRepairFingerprint = undefined;
  task.companionPhase = phase;
  task.companionVerdictHandledAttempt = undefined;
  await clearVerdict(current.cwd, task.taskId);
  if (!refreshEvaluation()) return;
  if (!(await this._clearSessionContext(judgeSessionId, current))) return;
  if (!refreshEvaluation()) return;
  if (!(await this._injectPrompt(judgeSessionId, prompt, current))) return;
  if (!refreshEvaluation()) return;
  this._setTaskState(task, "judge-evaluating");
  log.info("companion evaluation requested", { workspaceId, phase, round, evaluationAttempt });
  void this._logTaskEvent(
    current,
    "companion-requested",
    `${phase} evaluation requested (round ${round}, attempt ${evaluationAttempt}).`,
  );
  this._broadcastState!();
}

/** Attached counterpart to _handleJudgeVerdict — mode-aware parser, third
 * "needs-input" outcome, and Companion-specific feedback prompt. */
export async function _handleCompanionVerdict(
  this: AgentTaskRunner,
  initialWorkspace: TaskWorkspaceState,
  source = "manual",
  operation?: TaskOperationContext,
): Promise<void> {
  let workspace = initialWorkspace;
  const parentOperation = operation;
  const taskOperation = this._captureTaskOperation(workspace, `companion-verdict:${source}`, {
    round: true,
    evaluationAttempt: true,
  });
  let task = workspace.task;
  const refresh = (states?: ReadonlySet<string>, expectedRefusal?: ExpectedTaskOperationRefusal): boolean => {
    const fresh = this._currentTaskOperation(taskOperation, states, { expectedRefusal });
    if (!fresh || (parentOperation && !this._currentTaskOperation(parentOperation, states, { expectedRefusal }))) {
      return false;
    }
    workspace = fresh;
    task = fresh.task;
    return true;
  };
  if (!refresh(new Set(["judge-evaluating"]))) return;
  const workspaceId = taskOperation.workspaceId;
  const judgeSessionId = sessionIdFor(workspace, "judge");
  const isIdlePromptOnly = source.includes("idle_prompt") || source.includes("notification");
  const round = task.currentRound || 1;
  const phase = task.companionPhase || "baseline";
  const role = task.companionRole || "reviewer";
  const expected = this._companionVerdictExpectation(task);
  // Only mentioned to the Companion when the runner actually tracks one, so a
  // task upgraded mid-evaluation never asks for a number it never handed out.
  const identity =
    expected.evaluationAttempt === undefined
      ? `role "${role}", phase "${phase}", round ${round}`
      : `role "${role}", phase "${phase}", round ${round}, evaluationAttempt ${expected.evaluationAttempt}`;

  // Concurrency guard. The `task.state !== "judge-evaluating"` check below
  // only rejects a SECOND handler that starts after the first one finished —
  // one that starts while the first is still awaiting disk sees the state
  // unchanged, and both go on to inject feedback and bump currentRound.
  //
  // Re-entry that UPGRADES the signal is coalesced rather than dropped: a
  // pass started by idle_prompt/notification is not a turn boundary and
  // returns without nudging, so discarding the hook:stop behind it leaves
  // the task in judge-evaluating with no event left to come. A re-entry of
  // equal authority is still dropped — replaying a second hook:stop behind
  // the nudge the first one just sent reads as "still nothing after the
  // nudge" and would pause the task on its own duplicate.
  const inFlightIdleOnly = this._handlingCompanionVerdict.get(workspaceId);
  if (inFlightIdleOnly !== undefined) {
    const upgrade = inFlightIdleOnly && !isIdlePromptOnly;
    if (upgrade) this._pendingCompanionVerdict.set(workspaceId, source);
    log.debug("handleCompanionVerdict already in flight — coalescing re-entry", {
      workspaceId,
      source,
      queued: upgrade,
    });
    return;
  }
  this._handlingCompanionVerdict.set(workspaceId, isIdlePromptOnly);
  this._companionVerdictOwners.set(workspaceId, taskOperation.id);

  try {
    const result = await readCompanionVerdict(workspace.cwd, task.taskId, expected, log);
    if (!refresh(new Set(["judge-evaluating"]))) return;

    if (result.status === "missing") {
      if (isIdlePromptOnly) return;
      // As in the standard loop: an idle after the user's own turn with the
      // Companion does not spend the nudge.
      if (!task.judgeNudged || this._userInterjected(judgeSessionId)) {
        task.judgeNudged = true;
        const dir = taskDirRel(task.taskId);
        const nudge = `You MUST write your verdict to ${dir}/${VERDICT_FILE} now — a schemaVersion 1 JSON object with ${identity}. Write the file now.`;
        if (!(await this._injectPrompt(judgeSessionId, nudge, workspace))) return;
        if (!refresh(new Set(["judge-evaluating"]))) return;
        void this._logTaskEvent(
          workspace,
          "companion-nudged",
          "Verdict file missing — reminded Companion to write it.",
        );
        this._broadcastState!();
        return;
      }
      if (this._isSessionBusy?.(judgeSessionId)) return;
      log.warn("companion verdict file missing after nudge", { workspaceId, round });
      task.pausedFromState = "judge-evaluating";
      this._setTaskState(task, "paused");
      void this._logTaskEvent(
        workspace,
        "companion-give-up",
        "Companion produced no verdict after nudge + Stop — pausing.",
      );
      this._raiseTaskAlert(workspace, "failed", "Companion did not produce a verdict file");
      this._broadcastState!();
      return;
    }

    if (result.status === "invalid" || result.status === "stale") {
      if (isIdlePromptOnly) return;
      // Only a verdict the Companion actually rewrote costs an attempt. The
      // same rejected bytes coming back means this is another idle signal for
      // the turn we already answered, not a second failed try.
      const fingerprint = result.raw ?? "";
      const attempts = task.companionRepairAttempts ?? 0;
      const alreadyAsked = task.companionRepairFingerprint === fingerprint;
      // The user talked to the Companion since our last request: this idle
      // may answer them, so ask again without charging an attempt.
      const userInterjected = this._userInterjected(judgeSessionId);
      if (userInterjected || (!alreadyAsked && attempts < this.limits.MAX_COMPANION_VERDICT_REPAIRS)) {
        task.judgeNudged = true;
        if (!userInterjected) task.companionRepairAttempts = attempts + 1;
        task.companionRepairFingerprint = fingerprint;
        const dir = taskDirRel(task.taskId);
        // A malformed verdict gets the field-level contract back. Bare zod
        // messages name the type but not the shape ("expected array, received
        // undefined"), which leaves rewriting it a second guess — the failure
        // that sent one Companion reading strideterm's own sources for the
        // schema. Staleness is a different problem: the shape was fine and
        // only the identity was wrong, so repeating the schema there is noise.
        const detail =
          result.status === "invalid"
            ? `Your verdict file is malformed: ${result.errors.join("; ") || "schema validation failed"}.

Rewrite ${dir}/${VERDICT_FILE} as a single JSON object matching this schema exactly — it is the contract the runner validates against, so do not go looking for it elsewhere:

--- BEGIN VERDICT SCHEMA (JSON Schema, role "${role}") ---
${companionVerdictContract(role)}
--- END VERDICT SCHEMA ---

Cross-field rules the schema above cannot express: "complete" needs empty blockingFindings, empty questions and empty verificationReview.workerActionsRequired; "continue" needs at least one blockingFinding and no questions; "needs-input" needs at least one question; role "planner" must never use "needs-input" and keeps "questions" empty (unresolved items go in roleAnalysis.openQuestions).`
            : `Your verdict file is for a different evaluation than the one requested. Its shape was fine — only the identity is wrong. Rewrite ${dir}/${VERDICT_FILE} with the same content and exactly ${identity}.`;
        // The stale variant is deliberately kept short. Anything over
        // FILE_PROMPT_THRESHOLD is injected as a "read PROMPT.md" pointer,
        // which writes into the watched task dir — needless churn for a nudge
        // whose whole content is four identity fields. The invalid variant
        // carries the schema and is worth that cost.
        const nudge = `${detail}

Write the corrected file, then stop.`;
        if (!(await this._injectPrompt(judgeSessionId, nudge, workspace))) return;
        if (!refresh(new Set(["judge-evaluating"]))) return;
        void this._logTaskEvent(
          workspace,
          "companion-verdict-repair",
          `Verdict ${result.status} — asked Companion to rewrite it (attempt ${task.companionRepairAttempts ?? 0}/${this.limits.MAX_COMPANION_VERDICT_REPAIRS}).`,
        );
        this._broadcastState!();
        return;
      }
      if (this._isSessionBusy?.(judgeSessionId)) return;
      // Unchanged file + an idle Companion means it stopped without fixing
      // anything; an exhausted budget means it kept trying and kept failing.
      // Both are the end of the road for this evaluation.
      log.warn("companion verdict remained invalid/stale after repair request", {
        workspaceId,
        status: result.status,
        attempts,
        errors: result.errors.slice(0, 10),
      });
      task.pausedFromState = "judge-evaluating";
      this._setTaskState(task, "paused");
      void this._logTaskEvent(
        workspace,
        "companion-give-up",
        `Companion verdict remained ${result.status} after ${attempts} repair request(s) — pausing.`,
      );
      this._raiseTaskAlert(workspace, "failed", `Companion verdict file is ${result.status}`);
      this._broadcastState!();
      return;
    }

    // result.status === "valid"
    const verdict = result.data as CompanionVerdict;
    task.judgeNudged = false;
    task.companionRepairAttempts = 0;
    task.companionRepairFingerprint = undefined;
    if (task.state !== "judge-evaluating") {
      log.info("handleCompanionVerdict interrupted (state changed)", { workspaceId, taskState: task.state });
      return;
    }

    // Handled marker for the watcher backstop. Set here, where the verdict is
    // committed to, and NOT derived from lastRound.judgeVerdict below: that
    // field survives from the previous evaluation of the same round, so it
    // cannot distinguish "already processed" from "second evaluation of this
    // round, verdict still unread".
    task.companionVerdictHandledAttempt = task.companionEvaluationAttempt;

    const rounds = task.rounds as unknown as TaskRound[];
    const lastRound = rounds[rounds.length - 1];
    if (lastRound) {
      lastRound.judgeVerdict = verdict.verdict;
      lastRound.judgeReason = verdict.reason;
      lastRound.companionFindingIds = verdict.blockingFindings.map((f) => f.id);
    }
    // Anti-loop UX signal (plan §4.15): a blocker ID showing up in 3+ rounds
    // without being fixed gets a "Pause and review" hint on the Dashboard.
    // Purely advisory — the runner itself never auto-pauses or changes the
    // verdict because of this.
    const repeatCounts = new Map<string, number>();
    for (const r of rounds) {
      for (const id of new Set((r.companionFindingIds as string[] | undefined) || [])) {
        repeatCounts.set(id, (repeatCounts.get(id) || 0) + 1);
      }
    }
    task.repeatedBlockingFindingIds = [...repeatCounts.entries()].filter(([, count]) => count >= 3).map(([id]) => id);
    // Kept purely for Dashboard rendering (structured report, verification
    // card, role-specific summary) — never consulted by control flow, which
    // always re-reads verdict.json from disk.
    task.lastCompanionVerdict = verdict;
    log.info("companion verdict", { workspaceId, verdict: verdict.verdict, role, round });
    void this._logTaskEvent(workspace, "companion-verdict", `Verdict: ${verdict.verdict}. ${verdict.reason}`);

    // Scoped to the NEXT round only (see the field's doc comment): re-derived
    // from every verdict rather than latched. Latching it on "not-required"
    // and clearing it only on "fresh" meant one such verdict disabled the
    // verification gate for the rest of the task — and because the gate is
    // what nudges Primary to produce a record, nothing could ever flip it
    // back to "fresh" on its own.
    task.verificationNotRequired = verdict.verificationReview.recordStatus === "not-required";

    const roleLabel = COMPANION_ROLE_DISPLAY_NAMES[role];

    // Completion floor, runtime half. The schema half only constrains what
    // the Companion *claims* in verificationReview.recordStatus — a baseline
    // is handed no record at all, so "fresh" there could be pure assertion.
    // Sign-off has to match the record the runner actually read from disk.
    const observedEvidence = task.companionEvidence?.status || "not-provided";
    if (
      verdict.verdict === "complete" &&
      COMPLETION_REQUIRES_FRESH_VERIFICATION.has(role) &&
      observedEvidence !== "fresh"
    ) {
      await this._demandCompletionEvidence(workspace, verdict, observedEvidence);
      return;
    }

    if (verdict.verdict === "complete") {
      task.verifiedHead = task.verificationHead;
      this._setTaskState(task, "completed");
      if (lastRound) lastRound.action = "completed";
      log.info("attached task completed by companion verdict", { workspaceId, rounds: task.currentRound });
      void this._logTaskEvent(workspace, "task-completed", verdict.reason);
      this._raiseTaskAlert(workspace, "completed", `${roleLabel}: ${verdict.reason}`);
      this._broadcastState!();
      return;
    }

    if (verdict.verdict === "needs-input") {
      task.pendingQuestions = verdict.questions.map((q) => ({
        id: q.id,
        question: q.question,
        whyNeeded: q.whyNeeded,
        options: q.options,
      }));
      this._setTaskState(task, "awaiting-user");
      if (lastRound) lastRound.action = "needs-input";
      void this._logTaskEvent(workspace, "companion-needs-input", verdict.reason);
      const questions = task.pendingQuestions;
      this._raiseAlert?.({
        projectId: workspace.id,
        panelId: task.workerPanelId,
        sessionId: sessionIdFor(workspace, "worker"),
        title: formatWorkspaceDisplayName(workspace),
        kind: "question",
        tier: 1,
        urgency: "urgent",
        detail: "companion:awaiting-user",
        message: questions
          .map((question) => `${question.question}${question.whyNeeded ? ` — ${question.whyNeeded}` : ""}`)
          .join("\n"),
      });
      this._broadcastState!();
      return;
    }

    // "continue"
    if (verdict.reason) task.lastJudgeInstructions = verdict.reason;
    if (task.currentRound >= task.maxRounds) {
      this._setTaskState(task, "failed");
      if (lastRound) lastRound.action = "failed";
      log.info("attached task failed: max rounds after companion review", { workspaceId, rounds: task.currentRound });
      void this._logTaskEvent(workspace, "task-failed", `Max rounds after companion review. ${verdict.reason}`);
      this._raiseTaskAlert(workspace, "failed", `Max rounds reached. ${roleLabel}: ${verdict.reason || "incomplete"}`);
      this._broadcastState!();
      return;
    }

    await this._recreateWorkLock(workspace, "companionVerdict-continue");
    if (!refresh(new Set(["judge-evaluating"]))) return;
    // Template first, baseline second: the baseline is what the next
    // round-review compares the record's mtime against, and a template
    // written after it would beat it and pass as this round's evidence.
    await writeVerificationTemplate(workspace.cwd, task.taskId, task.currentRound + 1, log);
    if (!refresh(new Set(["judge-evaluating"]))) return;
    task.companionLastFeedbackAt = new Date().toISOString();
    const feedbackPrompt = buildCompanionFeedbackPrompt(task, verdict);
    const workerSessionId = sessionIdFor(workspace, "worker");
    // The Primary session is externally owned (plan §8.6) — unlike the
    // standard worker path, it is NEVER cleared between rounds. Clearing it
    // would wipe the user's live conversation, which the whole feature
    // exists to preserve.
    if (!(await this._injectPrompt(workerSessionId, feedbackPrompt, workspace))) return;
    if (!refresh(new Set(["judge-evaluating"]))) return;
    this._setTaskState(task, "running");
    const currentRound = this._currentTaskRound(taskOperation, new Set(["running"]));
    if (currentRound) currentRound.round.action = "re-prompted";
    task.currentRound += 1;
    this._ensureRunningRound(task);
    log.info("primary re-prompted with companion feedback", { workspaceId, round: task.currentRound });
    void this._logTaskEvent(workspace, "primary-reprompted", `Companion feedback: ${verdict.reason}`);
    this._broadcastState!();
  } catch (err: unknown) {
    if (!refresh(new Set(["judge-evaluating"]))) return;
    log.error("handleCompanionVerdict failed", { workspaceId, err: (err as Error)?.message });
    task.pausedFromState = "judge-evaluating";
    this._setTaskState(task, "paused");
    // The handled marker may already be set for this attempt (it is stamped
    // before the mutations that can throw). Clear it so resuming re-runs the
    // verdict instead of the watcher backstop reading it as done.
    task.companionVerdictHandledAttempt = undefined;
    void this._logTaskEvent(
      workspace,
      "companion-error",
      `Verdict handling failed: ${(err as Error)?.message || "unknown"}`,
    );
    this._broadcastState!();
  } finally {
    const ownsVerdict = this._companionVerdictOwners.get(workspaceId) === taskOperation.id;
    if (ownsVerdict) {
      this._companionVerdictOwners.delete(workspaceId);
      this._handlingCompanionVerdict.delete(workspaceId);
    }
    const pending = ownsVerdict ? this._pendingCompanionVerdict.get(workspaceId) : undefined;
    // Consumed unconditionally — a signal that is no longer relevant (the
    // pass that just finished moved the task on) must not be replayed later.
    if (pending && ownsVerdict) this._pendingCompanionVerdict.delete(workspaceId);
    // Same as the standard verdict's queued replay: this pass held the guard,
    // so if the task left judge-evaluating (or opened a new attempt) this
    // pass moved it there and the queued signal is moot.
    if (
      pending &&
      ownsVerdict &&
      refresh(new Set(["judge-evaluating"]), {
        reason: "verdict-pass-advanced-task",
        checks: TASK_ADVANCED_CHECKS,
      })
    ) {
      log.debug("replaying coalesced companion idle signal", { workspaceId, source: pending });
      // Caught here rather than left to the caller: this runs inside the
      // finally of a pass that already reported its own outcome.
      await this._handleCompanionVerdict(workspace, pending, parentOperation).catch((err: unknown) => {
        log.error("coalesced handleCompanionVerdict replay failed", {
          workspaceId,
          err: (err as Error)?.message,
        });
      });
    }
  }
}

/**
 * A code-accepting role returned "complete", but the runner never handed
 * that evaluation a fresh VERIFICATION.md — typically a baseline (no record
 * exists yet) or a round the previous verdict declared "not-required".
 *
 * The review itself is kept: no blocking findings are invented and the round
 * is NOT consumed, because this is a missing-evidence gap, not a defect. The
 * Primary is asked to record the evidence for the CURRENT round; the next
 * round-review then evaluates it and can legitimately complete.
 */
export async function _demandCompletionEvidence(
  this: AgentTaskRunner,
  initialWorkspace: TaskWorkspaceState,
  verdict: CompanionVerdict,
  observedEvidence: string,
  inheritedOperation?: TaskOperationContext,
): Promise<void> {
  let workspace = initialWorkspace;
  const operation = inheritedOperation ?? this._captureTaskOperation(workspace, "completion-evidence", { round: true });
  let task = workspace.task;
  const refresh = (): boolean => {
    const fresh = this._currentTaskOperation(operation, new Set(["judge-evaluating"]));
    if (!fresh) return false;
    workspace = fresh;
    task = fresh.task;
    return true;
  };
  if (!refresh()) return;
  const round = task.currentRound || 1;
  const roundRef = this._currentTaskRound(operation, new Set(["judge-evaluating"]));
  if (roundRef) roundRef.round.action = "verification-required";

  await this._recreateWorkLock(workspace, "completion-floor");
  if (!refresh()) return;
  // Same round resumes, so the template must be tagged for the round we are
  // staying in — same reasoning as the answerCompanionTask path. Written
  // before the baseline is stamped so the template can never clear the very
  // freshness gate this method exists to enforce.
  await writeVerificationTemplate(workspace.cwd, task.taskId, round, log);
  if (!refresh()) return;
  task.companionLastFeedbackAt = new Date().toISOString();
  if (
    !(await this._injectPrompt(
      sessionIdFor(workspace, "worker"),
      buildCompletionEvidencePrompt(task, verdict),
      workspace,
    ))
  )
    return;
  if (!refresh()) return;
  this._setTaskState(task, "running");

  log.info("companion completion withheld: no fresh verification evidence", {
    workspaceId: workspace.id,
    role: verdict.role,
    round,
    observedEvidence,
    claimedRecordStatus: verdict.verificationReview.recordStatus,
  });
  void this._logTaskEvent(
    workspace,
    "completion-evidence-required",
    `${COMPANION_ROLE_DISPLAY_NAMES[verdict.role]} returned "complete" claiming recordStatus "${verdict.verificationReview.recordStatus}", but the evaluation was given ${observedEvidence === "not-provided" ? "no verification record" : `a ${observedEvidence} verification record`}. Asked Primary to record evidence for round ${round}; the round was not consumed.`,
  );
  this._broadcastState!();
}

/**
 * Attached counterpart to _reconcileAfterResume — same priority ladder,
 * adapted for the Companion verdict schema and the externally-owned
 * Primary (no late-initial-prompt branch: the "initial prompt" for an
 * attached task is the one-time capture prompt, handled by
 * _startAttachedTask, not a resumable per-round send).
 */
export async function _reconcileAttachedAfterResume(
  this: AgentTaskRunner,
  initialWorkspace: TaskWorkspaceState,
  { previousState, pausedFromState, resumeTo }: { previousState: string; pausedFromState: string; resumeTo: string },
  operation: TaskOperationContext,
): Promise<void> {
  let workspace = initialWorkspace;
  let task = workspace.task;
  const workspaceId = operation.workspaceId;
  const evaluationAttempt = task.companionEvaluationAttempt;
  let expectedStates: ReadonlySet<string> = new Set([resumeTo]);
  const refresh = (): boolean => {
    const fresh = this._currentTaskOperation(operation, expectedStates);
    if (!fresh || fresh.task.companionEvaluationAttempt !== evaluationAttempt) return false;
    workspace = fresh;
    task = fresh.task;
    return true;
  };

  if (task.showerResumePrompt) {
    void this._logTaskEvent(
      workspace,
      "task-resumed-reconcile",
      "Recovery prompt pending — deferring to recovery idle path.",
    );
    return;
  }

  const round = task.currentRound || 1;
  if (task.state === "judge-evaluating" || resumeTo === "judge-evaluating" || pausedFromState === "judge-evaluating") {
    const result = await readCompanionVerdict(workspace.cwd, task.taskId, this._companionVerdictExpectation(task), log);
    if (!refresh()) return;
    if (result.status === "valid") {
      if (task.state !== "judge-evaluating") this._setTaskState(task, "judge-evaluating");
      expectedStates = new Set(["judge-evaluating"]);
      this._broadcastState!();
      await this._handleCompanionVerdict(workspace, "resume-reconcile", operation);
      return;
    }
    task.judgeNudged = false;
    if (task.state !== "judge-evaluating") this._setTaskState(task, "judge-evaluating");
    expectedStates = new Set(["judge-evaluating"]);
    this._broadcastState!();
    const prompt = buildAttachedCompanionRecoveryPrompt(task, round);
    if (!refresh()) return;
    await this._injectPrompt(sessionIdFor(workspace, "judge"), prompt, workspace);
    if (!refresh()) return;
    return;
  }

  if (previousState === "completed" || previousState === "failed" || previousState === "awaiting-user") {
    void this._logTaskEvent(workspace, "task-resumed-reconcile", `Resumed ${previousState}; awaiting user.`);
    return;
  }

  if (task.state === "capturing-context") {
    if (!refresh()) return;
    await this._checkCaptureReadiness(workspace, sessionIdFor(workspace, "worker"), operation);
    return;
  }

  if (task.state === "running") {
    if (!refresh()) return;
    await this._evaluateCompanionRound(workspace, operation);
    return;
  }
  void this._logTaskEvent(workspace, "task-resumed-reconcile", `Resumed to ${resumeTo}; nothing to reconcile.`);
}

/** An answer to this task is still being delivered — answerCompanionTask refuses another. */
export function isCompanionAnswerInFlight(this: AgentTaskRunner, workspaceId: string): boolean {
  return this._answersInFlight.has(workspaceId);
}

/**
 * Explicit answer action for an attached task in `awaiting-user`
 * (plan §8.5). Appends the clarification to TASK.md as authoritative
 * scope BEFORE injecting anything into Primary, then resumes the SAME
 * round — a needs-input pause never consumes a round.
 */
export async function answerCompanionTask(
  this: AgentTaskRunner,
  workspaceId: string,
  questionIds: string[],
  answer: string,
): Promise<boolean> {
  // One answer at a time: a second one would supersede the first delivery
  // and append a second clarification to TASK.md.
  if (this._answersInFlight.has(workspaceId)) {
    log.warn("answerCompanionTask: an answer is already being delivered", { workspaceId });
    const workspace = this._findTaskWorkspace(workspaceId);
    if (workspace) {
      void this._logTaskEvent(
        workspace,
        "companion-answer-rejected",
        "Your previous answer is still on its way to the Primary conversation — it goes in as soon as the panel is free.",
      );
    }
    return false;
  }
  this._answersInFlight.add(workspaceId);
  const answering = this._answerCompanionTask(workspaceId, questionIds, answer).finally(() =>
    this._answersInFlight.delete(workspaceId),
  );
  return this._runUserAction(
    workspaceId,
    "answerCompanionTask",
    answering,
    (state) =>
      `Your answer did not reach the Primary conversation (the task is now ${state}). The questions stay open — answer again.`,
  );
}

export async function _answerCompanionTask(
  this: AgentTaskRunner,
  workspaceId: string,
  questionIds: string[],
  answer: string,
): Promise<boolean> {
  let workspace = this._findTaskWorkspace(workspaceId);
  if (!workspace) return false;
  const task = workspace.task;
  const taskId = task.taskId;
  if (task.mode !== "attached" || task.state !== "awaiting-user") {
    log.warn("answerCompanionTask: task not awaiting-user", { workspaceId, state: task.state, mode: task.mode });
    return false;
  }
  if (!this._assertAttachedPrimaryAvailable(workspace, "Send decision")) return false;
  const pending = task.pendingQuestions || [];
  // All-or-nothing: answering resumes the round, and the Dashboard only ever
  // renders questions in "awaiting-user", so a partially answered round would
  // leave the rest pending with no surface left to answer them on. One answer
  // covers the whole round's questions (which is also all the UI can send).
  const answeredIds = new Set(questionIds);
  const coversAll = pending.length > 0 && pending.every((q) => answeredIds.has(q.id));
  if (!coversAll) {
    log.warn("answerCompanionTask: answer does not cover every pending question", {
      workspaceId,
      questionIds,
      pendingIds: pending.map((q) => q.id),
    });
    void this._logTaskEvent(
      workspace,
      "companion-answer-rejected",
      `An answer must address every open question of this round (${pending.map((q) => q.id).join(", ") || "none pending"}).`,
    );
    return false;
  }
  const trimmed = String(answer || "").trim();
  if (!trimmed) return false;

  this._advanceTaskLifecycle(workspaceId, "companion-answer");
  workspace = this._findTaskWorkspace(workspaceId);
  if (!workspace || workspace.task.taskId !== taskId || workspace.task.state !== "awaiting-user") return false;
  const operation = this._captureTaskOperation(workspace, "companion-answer", { round: true });
  const roundNumber = workspace.task.currentRound || 1;
  const answeredPending = (workspace.task.pendingQuestions || []).map((question) => ({ ...question }));
  const refresh = (): boolean => {
    const fresh = this._currentTaskOperation(operation, new Set(["awaiting-user"]));
    if (!fresh) return false;
    workspace = fresh;
    return true;
  };
  const now = new Date().toISOString();
  try {
    await appendUserClarification(
      workspace.cwd,
      operation.taskId,
      { timestamp: now, questionIds: answeredPending.map((q) => q.id), answer: trimmed },
      log,
    );
    if (!refresh()) return false;
  } catch (err: unknown) {
    if (!refresh()) return false;
    log.error("answerCompanionTask: failed to append clarification to TASK.md", {
      workspaceId,
      err: (err as Error)?.message,
    });
    return false;
  }

  // Same round resumes, so the Primary owes a verification record tagged for
  // the CURRENT round — the "continue" path hands it a template for round+1,
  // this one has to hand it a template for the round we're staying in, or the
  // freshness gate would reject whatever is on disk and burn a nudge cycle.
  // Template before baseline, so the template itself stays older than the
  // baseline and can't pass as the record. Re-stamped here rather than reusing
  // `now` (taken before the clarification was appended) for the same reason —
  // a baseline older than the template it guards gates nothing.
  if (!refresh()) return false;
  await writeVerificationTemplate(workspace.cwd, operation.taskId, roundNumber, log);
  if (!refresh()) return false;
  const currentTask = workspace.task;
  currentTask.companionLastFeedbackAt = new Date().toISOString();
  await this._recreateWorkLock(workspace, "companion-answer");
  if (!refresh()) return false;
  const prompt = buildCompanionAnswerPrompt(workspace.task, answeredPending, trimmed);
  const workerSessionId = sessionIdFor(workspace, "worker");
  try {
    if (!(await this._injectPrompt(workerSessionId, prompt, workspace))) {
      if (this._onlySessionsChanged(operation, new Set(["awaiting-user"]))) {
        // The Primary's session went away under the delivery; the task is
        // still waiting for this answer.
        log.error("answerCompanionTask: the Primary session ended before the answer went in", { workspaceId });
        const current = this._findTaskWorkspace(workspaceId);
        if (current) {
          void this._logTaskEvent(
            current,
            "companion-answer-failed",
            "Could not deliver the answer — the Primary conversation's session ended. The question is still open, answer again.",
          );
        }
      }
      return false;
    }
    if (!refresh()) return false;
  } catch (err: unknown) {
    if (!refresh()) return false;
    // Everything that would strand the user is deferred until the Primary has
    // actually received the answer: the questions stay pending and the task
    // stays awaiting-user, so the Dashboard can retry. Re-answering is safe —
    // appendUserClarification and _recreateWorkLock are both idempotent.
    log.error("answerCompanionTask: failed to inject answer prompt", { workspaceId, err: (err as Error)?.message });
    void this._logTaskEvent(
      workspace,
      "companion-answer-failed",
      "Could not deliver the answer to the Primary conversation — the question is still open, try again.",
    );
    this._broadcastState!();
    return false;
  }
  // Every question of this round was covered (checked above), so the queue is
  // empty — cleared only after the Primary actually received the answer.
  workspace.task.pendingQuestions = [];
  const roundRef = this._currentTaskRound(operation, new Set(["awaiting-user"]));
  if (roundRef) roundRef.round.action = "user-answered";
  this._setTaskState(workspace.task, "running");
  log.info("answerCompanionTask: answer injected, resuming same round", {
    workspaceId,
    round: workspace.task.currentRound,
    answered: questionIds.length,
  });
  void this._logTaskEvent(workspace, "user-clarification", `Answered: ${trimmed}`);
  this._broadcastState!();
  return true;
}
