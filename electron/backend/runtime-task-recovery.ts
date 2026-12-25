import { findWorkspace } from "./runtime-utils.js";
import {
  buildRecoveryPrompt,
  buildAttachedPrimaryRecoveryPrompt,
  buildAttachedCompanionRecoveryPrompt,
} from "./agent-task-prompts.js";
import { sessionIdFor } from "./agent-task-runner.js";
import { TASK_ACTIVE_STATES } from "../shared/task-states.js";
import { createRecoveryQueue } from "./shared/recovery-queue.js";
import type { Logger } from "./logger.js";
import type {
  AppState,
  RecoveryCandidate,
  RecoveryOrigin,
  RecoveryOutcome,
  RecoveryResult,
} from "../shared/types/state.js";

/** What the recovery half of the task handlers needs from the runtime. */
interface TaskRecoveryCtx<Payload> {
  log: Logger;
  getState: () => AppState;
  getPayload: () => Payload;
  broadcastState: () => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  store: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  taskRunner: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sessions: any;
  /** Stamp `lastWorkedAt` after an allowlisted user action succeeded. */
  recordWorkspaceWork: (workspaceId: string, viewerId?: string) => Promise<void>;
  resolveCallerProfileId: (state: AppState, windowId: string | undefined, parentWorkspaceId?: string) => string;
  getRecoveryCandidates: () => RecoveryCandidate[];
  setRecoveryCandidates: (next: RecoveryCandidate[]) => void;
}

/** One expectation a recovery step found broken — ids, states and markers only, never prompt text. */
interface RecoveryCheckFailure {
  check: string;
  expected: unknown;
  actual: unknown;
}

/**
 * Compare a recovery's expectations with the task as it is now. `stagedPrompt`
 * reports only whether the staged prompt is still the one this recovery put
 * there — its text never reaches the log.
 */
function recoveryCheckFailures(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  workspace: any,
  expected: { taskId: string; state?: string; stagedPrompt?: string; promptSent?: boolean },
): RecoveryCheckFailure[] {
  const task = workspace?.task;
  if (!workspace) return [{ check: "workspace", expected: "present", actual: "missing" }];
  if (!task) return [{ check: "task", expected: "present", actual: "missing" }];
  if (task.taskId !== expected.taskId) return [{ check: "taskId", expected: expected.taskId, actual: task.taskId }];
  const failures: RecoveryCheckFailure[] = [];
  if (expected.state !== undefined && task.state !== expected.state) {
    failures.push({ check: "state", expected: expected.state, actual: task.state });
  }
  if (expected.stagedPrompt !== undefined && task.showerResumePrompt !== expected.stagedPrompt) {
    failures.push({
      check: "stagedPrompt",
      expected: "staged",
      actual: task.showerResumePrompt ? "replaced" : "consumed",
    });
  }
  if (expected.promptSent !== undefined && task.promptSent !== expected.promptSent) {
    failures.push({ check: "promptSent", expected: expected.promptSent, actual: task.promptSent ?? null });
  }
  return failures;
}

/** The task is gone or is a different task — the recovery has nothing left to act on. */
function recoveryTaskReplaced(failures: readonly RecoveryCheckFailure[]): boolean {
  return failures.some((failure) => ["workspace", "task", "taskId"].includes(failure.check));
}

/**
 * Startup-recovery decisions for task workspaces: the per-workspace queue, the executor behind it and the response
 * built from a batch of outcomes. Used by the handlers in runtime-task-handlers.ts.
 */
export function createRuntimeTaskRecovery<Payload>(ctx: TaskRecoveryCtx<Payload>) {
  const {
    log,
    getState,
    getPayload,
    broadcastState,
    store,
    taskRunner,
    sessions,
    recordWorkspaceWork,
    resolveCallerProfileId,
    getRecoveryCandidates,
    setRecoveryCandidates,
  } = ctx;

  /**
   * Bring up one PTY session for a recovery candidate.
   *
   * `required` separates the session the recovery IS from the one it merely
   * pre-warms: the deferred idle fires on the ROLE's own session, so without
   * it there is nothing for the orientation prompt to be injected into and the
   * candidate has genuinely failed. The other role's PTY is spawned only so
   * the loop can hand over later without a cold start — losing it is a warning
   * and nothing more (V4 review, §"P1", oprava 3).
   */
  async function ensureRecoverySession(
    state: AppState,
    sessionId: string,
    context: { workspaceId: string; role: string; required: boolean },
  ): Promise<boolean> {
    try {
      await sessions.ensureSession(state, sessionId);
      return true;
    } catch (err) {
      log.warn("resolveTaskRecovery: ensureSession failed", {
        ...context,
        sessionId,
        err: (err as Error).message,
      });
      return false;
    }
  }

  /**
   * Commit the two halves of a "continue" — the staged orientation prompt and
   * the paused → active transition — as ONE step, and undo the first half if
   * the second is refused.
   *
   * The prompt MUST be staged before the state flip: `#reconcileAfterResume`
   * branches on `showerResumePrompt` to decide that recovery owns the next
   * injection, so a resume that happened first would take a different branch
   * and inject the wrong thing. But `resumeTask` can still refuse (a state
   * that is not resumable, a missing attached Primary), and leaving the staged
   * prompt behind meant a paused task carried a recovery prompt that would be
   * injected later, during some unrelated action (V5 review, §"P1", oprava 3
   * and 4). So on a refusal the previous `promptSent` / `showerResumePrompt`
   * are put back and the task is exactly where it started.
   *
   * A THROWN `resumeTask` is handled like a refusal, with one exception the
   * response must not lie about: the runner can throw AFTER it has already
   * flipped the task to an active state. Rolling the staged prompt back and
   * reporting `failed` would then leave the dialog claiming a paused,
   * retryable task while the agent is genuinely running (V6 review, §"P1 —
   * recovery `stale`", oprava 7). So the committed state is re-read, and only
   * a task that really is still paused is rolled back.
   *
   * Returns what actually happened:
   *   - `"resumed"`            the runner accepted; the task is running;
   *   - `"active-after-throw"` the runner threw but had already committed the
   *                            active state — the staged prompt belongs to
   *                            the running task and stays;
   *   - `"refused"`            nothing happened; the staging is rolled back.
   */
  async function commitRecoveryResume(
    workspaceId: string,
    expectedTaskId: string,
    staged: { promptSent?: boolean; showerResumePrompt: string },
  ): Promise<"resumed" | "active-after-throw" | "refused" | "stale"> {
    // Every early answer below says why: the user only sees `stale` or
    // `failed` in the dialog.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const notCommitted = <T extends "refused" | "stale">(outcome: T, stage: string, workspace: any): T => {
      // The staged fields are an expectation only once they were written.
      const stagedFields =
        stage === "after-staging" || stage === "after-refused-resume"
          ? {
              stagedPrompt: staged.showerResumePrompt,
              ...(staged.promptSent !== undefined ? { promptSent: staged.promptSent } : {}),
            }
          : {};
      const expected = { taskId: expectedTaskId, state: "paused", ...stagedFields };
      const failures = recoveryCheckFailures(workspace, expected);
      const details = {
        workspaceId,
        taskId: expectedTaskId,
        stage,
        outcome,
        state: workspace?.task?.state ?? null,
        failedChecks: failures,
      };
      // `stale` because the task was replaced or left `paused`: another action
      // (Resume, Reset, a second window) settled it first. `refused` reaches
      // the user as a failed decision, and a still-paused task whose staged
      // recovery prompt changed under it has no explanation — both warn.
      if (
        outcome === "stale" &&
        (recoveryTaskReplaced(failures) || failures.some((failure) => failure.check === "state"))
      ) {
        log.info("resolveTaskRecovery: recovery resume not committed", details);
      } else {
        log.warn("resolveTaskRecovery: recovery resume not committed", details);
      }
      return outcome;
    };
    // Read the fields to restore BEFORE the mutation rather than inside it —
    // there is nothing to roll back to once the draft has been applied.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const before = findWorkspace(getState(), workspaceId) as any;
    if (before?.task?.taskId !== expectedTaskId) return notCommitted("stale", "before-staging", before);
    if (before.task.state !== "paused") return notCommitted("refused", "before-staging", before);
    const previousPromptSent = !!before.task.promptSent;
    const previousResumePrompt = String(before.task.showerResumePrompt || "");
    let stagedOnExpectedTask = false;

    await store.mutate((draft: AppState) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const dws = draft.workspaces.find((w: any) => w.id === workspaceId);
      if (dws?.task?.taskId !== expectedTaskId || dws.task.state !== "paused") return;
      if (staged.promptSent !== undefined) dws.task.promptSent = staged.promptSent;
      dws.task.showerResumePrompt = staged.showerResumePrompt;
      stagedOnExpectedTask = true;
    });
    if (!stagedOnExpectedTask) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const current = findWorkspace(getState(), workspaceId) as any;
      return current?.task?.taskId === expectedTaskId
        ? notCommitted("refused", "staging", current)
        : notCommitted("stale", "staging", current);
    }

    // Persistence inside mutate can yield. Do not let a decision that was
    // staged for one paused task resume a replacement or a task another
    // action has already activated.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stagedWorkspace = findWorkspace(getState(), workspaceId) as any;
    if (
      stagedWorkspace?.task?.taskId !== expectedTaskId ||
      stagedWorkspace.task.state !== "paused" ||
      stagedWorkspace.task.showerResumePrompt !== staged.showerResumePrompt ||
      (staged.promptSent !== undefined && stagedWorkspace.task.promptSent !== staged.promptSent)
    ) {
      return notCommitted("stale", "after-staging", stagedWorkspace);
    }

    let thrown: Error | null = null;
    try {
      if (taskRunner.resumeTask(workspaceId)) return "resumed";
    } catch (err) {
      thrown = err as Error;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const after = findWorkspace(getState(), workspaceId) as any;
    if (after?.task?.taskId === expectedTaskId && TASK_ACTIVE_STATES.has(String(after.task.state || ""))) {
      log.warn("resolveTaskRecovery: resumeTask failed but the task is already active — keeping the staged prompt", {
        workspaceId,
        state: String(after?.task?.state || ""),
        err: thrown?.message,
      });
      return "active-after-throw";
    }

    log.warn("resolveTaskRecovery: resumeTask refused — rolling the staged recovery prompt back", {
      workspaceId,
      err: thrown?.message,
    });
    if (
      after?.task?.taskId !== expectedTaskId ||
      after.task.state !== "paused" ||
      after.task.showerResumePrompt !== staged.showerResumePrompt ||
      (staged.promptSent !== undefined && after.task.promptSent !== staged.promptSent)
    )
      return notCommitted("stale", "after-refused-resume", after);
    await store.mutate((draft: AppState) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const dws = draft.workspaces.find((w: any) => w.id === workspaceId);
      if (
        dws?.task?.taskId !== expectedTaskId ||
        dws.task.state !== "paused" ||
        dws.task.showerResumePrompt !== staged.showerResumePrompt ||
        (staged.promptSent !== undefined && dws.task.promptSent !== staged.promptSent)
      )
        return;
      dws.task.promptSent = previousPromptSent;
      dws.task.showerResumePrompt = previousResumePrompt;
    });
    return "refused";
  }

  /**
   * Force-trigger onAgentIdle a few seconds after the resume instead of
   * waiting for hook-fallback silence (HOOK_FALLBACK_SILENCE_MS = 2 min).
   *
   * Why this is necessary: a freshly-spawned Claude Code session doesn't fire
   * its Stop hook until *after* it processes a turn — there's nothing to stop
   * yet. The runtime treats hook-capable sessions as hook-primary and gates
   * silence detection behind a 2-minute fallback. Without this nudge, the user
   * clicks Resume and sees the agent sit at an empty prompt for two full
   * minutes before the recovery prompt finally gets pasted in.
   *
   * The session is now spawned BEFORE the resume (see the preflight in
   * `resolveTaskRecovery`), so the agent's own banner-then-idle may well fire
   * while the task is still paused. That is harmless: both idle handlers fall
   * straight through for a paused task without consuming anything, and this
   * nudge — scheduled only once the resume has actually committed — is what
   * drives the injection.
   *
   * `expectedState` is the state the resume committed, read right after it —
   * not one derived from the role. `resumeTask` restores an attached task
   * paused mid-capture to `capturing-context`, where the nudge is what
   * re-checks capture readiness; a role-derived `running` dropped it as stale.
   */
  function scheduleDeferredIdleNudge(
    workspaceId: string,
    taskId: string,
    idleSessionId: string,
    role: "worker" | "judge",
    expectedState: string,
    expectedPrompt: string,
  ): void {
    log.info("resolveTaskRecovery: scheduling deferred idle nudge", {
      workspaceId,
      role,
      idleSessionId,
      expectedState,
      delayMs: 5000,
    });
    setTimeout(() => {
      // The recovery queue is already released by the time this timer fires.
      // Its idle signal is only useful while the exact staged prompt still
      // belongs to the same task, role session and the state the resume
      // committed.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const workspace = findWorkspace(getState(), workspaceId) as any;
      const failures = recoveryCheckFailures(workspace, { taskId, state: expectedState, stagedPrompt: expectedPrompt });
      if (!recoveryTaskReplaced(failures)) {
        const currentSessionId = sessionIdFor(workspace, role);
        if (currentSessionId !== idleSessionId) {
          failures.push({ check: "sessionId", expected: idleSessionId, actual: currentSessionId });
        }
      }
      if (failures.length > 0) {
        const state = workspace?.task?.state ?? null;
        const details = {
          workspaceId,
          taskId,
          role,
          idleSessionId,
          expectedState,
          state,
          pausedFromState: workspace?.task?.pausedFromState || null,
          failedChecks: failures,
        };
        // Expected: the task is gone or replaced; the staged prompt was
        // consumed (the role's own idle delivered it first — what this nudge
        // is only a fallback for) or re-staged by a newer recovery; or the task
        // left the active states (paused, reset, finished). Otherwise the
        // recovery prompt is still waiting and nothing will deliver it.
        const explained =
          recoveryTaskReplaced(failures) ||
          failures.some((failure) => failure.check === "stagedPrompt") ||
          !TASK_ACTIVE_STATES.has(String(state || ""));
        if (explained) log.info("resolveTaskRecovery: deferred idle nudge is stale", details);
        else log.warn("resolveTaskRecovery: deferred idle nudge is stale", details);
        return;
      }
      log.info("resolveTaskRecovery: firing deferred onAgentIdle", { workspaceId, idleSessionId });
      try {
        const handled = taskRunner.onAgentIdle(idleSessionId, "recovery-deferred");
        log.info("resolveTaskRecovery: deferred onAgentIdle returned", { workspaceId, idleSessionId, handled });
      } catch (err) {
        log.warn("resolveTaskRecovery: deferred onAgentIdle threw", {
          workspaceId,
          err: (err as Error).message,
        });
      }
    }, 5000);
  }

  /**
   * PER-WORKSPACE recovery serialization.
   *
   * `applyTaskRecovery` used to read `recoveryCandidates` once, before the
   * loop, and then await `ensureSession()` / `resetTask()` — so two windows
   * holding the same dialog could both find the same candidate, both act on
   * it, and the loser would finally write a candidate list derived from its
   * own stale snapshot, re-inserting a candidate the winner had already
   * settled or resuming a task the winner had just reset (V6 review, §"P1 —
   * recovery `stale` řeší jen sekvenční, ne skutečný multi-window race").
   * `stale` only ever appeared when the second request STARTED after the first
   * had finished, which is precisely the case that was never the problem.
   *
   * So every decision path for one workspace id — the dialog's
   * Continue / Start fresh / Skip, the Dashboard's Resume, and Reset — passes
   * through this queue. Requests run in arrival order and never overlap, and
   * the candidate is re-read INSIDE the lock, so the second one sees the
   * world the first one left: settled → `stale`, still failed → a genuine
   * retry.
   *
   * Two different workspace ids never wait on each other — the map is keyed
   * per workspace, and an entry is dropped as soon as nothing is queued behind
   * it, so the map is empty again once the sidebar is idle.
   */
  const recoveryQueue = createRecoveryQueue();

  /**
   * Execute ONE recovery decision. The caller MUST already hold this
   * workspace's lock, and `candidate` MUST have been read inside it.
   *
   * Settling removes the candidate from the CURRENT list rather than from a
   * pre-await copy, so a decision made on a neighbouring workspace while this
   * one was awaiting a PTY is never undone.
   */
  async function settleRecoveryDecision(
    workspaceId: string,
    decision: string,
    candidate: RecoveryCandidate | undefined,
  ): Promise<RecoveryOutcome> {
    const outcome = await runRecoveryDecision(workspaceId, decision, candidate);
    // A FAILED candidate deliberately stays: a half-recovered task that
    // silently vanishes from the dialog is exactly the state the user cannot
    // diagnose, and leaving it is what makes the retry in the matrix possible.
    if (outcome !== "failed" && outcome !== "stale") {
      setRecoveryCandidates(getRecoveryCandidates().filter((c) => c.workspaceId !== workspaceId));
    }
    return outcome;
  }

  async function runRecoveryDecision(
    workspaceId: string,
    decision: string,
    candidate: RecoveryCandidate | undefined,
  ): Promise<RecoveryOutcome> {
    if (!candidate) {
      // Already settled — by this window's own earlier call, or by another
      // window that got there first, possibly while this request was waiting
      // on the lock. Not an error and not work: the renderer may drop it from
      // its list, and nothing is stamped.
      log.info("applyTaskRecovery: no candidate for this workspace (already settled)", { workspaceId, decision });
      return "stale";
    }

    if (decision === "skip") return "skipped";

    try {
      if (decision === "fresh") {
        const reset = await taskRunner.resetTask(workspaceId);
        // The runner refuses a state it cannot reset. That is a real
        // failure, not a quiet no-op that leaves the task where it was.
        if (reset === false) {
          log.warn("resolveTaskRecovery: resetTask refused the task", { workspaceId });
          return "failed";
        }
        return "fresh";
      }

      // "continue" — build an orientation prompt and resume the agent.
      // pausedFromState was set by #reconcileOnStartup, so resumeTask
      // resumes to the correct role (worker or judge-evaluating).
      const role = candidate.previousState === "judge-evaluating" ? "judge" : "worker";

      const state = getState();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ws = state.workspaces.find((w: any) => w.id === workspaceId) as any;
      if (!ws?.task) {
        // The workspace (or its task) disappeared between the reconcile
        // sweep and this decision — there is nothing left to resume.
        log.warn("resolveTaskRecovery: task workspace no longer exists", { workspaceId, hasWs: !!ws });
        return "failed";
      }
      if (ws.task.taskId !== candidate.taskId) {
        log.info("resolveTaskRecovery: candidate no longer matches the task", {
          workspaceId,
          candidateTaskId: candidate.taskId,
          currentTaskId: ws.task.taskId,
        });
        return "stale";
      }

      if (ws.task.mode === "attached") {
        const attachedTask = ws.task;
        // Attached tasks never blindly respawn the externally-owned
        // Primary as if it were a fresh/unrelated panel (plan §8.7 step
        // 5) — they re-spawn the SAME existing source panel only after
        // confirming it (and its workspace) still exist.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const sourceWs = state.workspaces.find((w: any) => w.id === attachedTask.workerWorkspaceId);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const sourcePanelExists = (sourceWs?.panels || []).some((p: any) => p.id === attachedTask.workerPanelId);
        if (!sourceWs || !sourcePanelExists) {
          log.warn("resolveTaskRecovery: attached task's source panel no longer exists", { workspaceId });
          await store.mutate((draft: AppState) => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const dws = draft.workspaces.find((w: any) => w.id === workspaceId);
            if (dws?.task) dws.task.pausedFromState = candidate.previousState;
          });
          // Leave it paused with an actionable, truthful error instead of
          // guessing — "Primary conversation no longer exists".
          taskRunner.markAttachedSourceMissing(workspaceId);
          return "failed";
        }

        // PREFLIGHT, still paused. Only the role that was actually
        // mid-flight needs a fresh PTY: the Companion panel belongs to
        // this task workspace and is always safe to re-spawn; the Primary
        // panel is re-spawned only because it's the SAME pre-existing
        // source panel, not a new one. Its failure fails the candidate —
        // and failing here leaves the task paused and retryable, which is
        // the whole point of doing it before the state flip.
        const idleSessionId = sessionIdFor(ws, role);
        if (!(await ensureRecoverySession(state, idleSessionId, { workspaceId, role, required: true }))) {
          return "failed";
        }

        const attachedPrompt =
          role === "worker"
            ? buildAttachedPrimaryRecoveryPrompt(attachedTask, candidate.currentRound)
            : buildAttachedCompanionRecoveryPrompt(attachedTask, candidate.currentRound);

        const committed = await commitRecoveryResume(workspaceId, candidate.taskId, {
          showerResumePrompt: attachedPrompt,
        });
        if (committed === "stale") return "stale";
        if (committed === "refused") return "failed";

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const resumedState = String((findWorkspace(getState(), workspaceId) as any)?.task?.state || "");
        scheduleDeferredIdleNudge(workspaceId, candidate.taskId, idleSessionId, role, resumedState, attachedPrompt);
        return "continued";
      }

      // PREFLIGHT, in this order, all of it while the task is still
      // PAUSED (V5 review, §"P1 — failed recovery může zanechat task jako
      // running bez session"): the panel to re-orient in, then the PTY it
      // needs. Both used to run after `resumeTask()` had already flipped
      // the task to running and cleared `pausedFromState`, so a failure
      // reported `failed` while leaving an active task with no session —
      // un-retryable (resume refuses an active task), un-skippable without
      // a RUNNING ghost, and carrying a staged prompt that would be
      // injected into some later, unrelated action.
      //
      // Re-spawning is necessary at all because after an app restart the
      // prior PTYs are gone with the parent process. The REQUIRED one is
      // the role's own session — the deferred idle fires on it and the
      // orientation prompt is injected there — so its failure fails the
      // candidate; the other role's panel is only pre-warmed for the later
      // handover, and is therefore left until after the commit.
      const workerPanelId = String(ws.task.workerPanelId || "");
      const judgePanelId = String(ws.task.judgePanelId || "");
      const requiredPanelId = role === "judge" && judgePanelId ? judgePanelId : workerPanelId;
      if (!requiredPanelId) {
        log.warn("resolveTaskRecovery: no panel to re-orient in — cannot recover", {
          workspaceId,
          role,
          workerPanelId,
          judgePanelId,
        });
        return "failed";
      }
      const idleSessionId = `${workspaceId}:${requiredPanelId}`;
      if (!(await ensureRecoverySession(state, idleSessionId, { workspaceId, role, required: true }))) {
        return "failed";
      }

      // COMMIT. `showerResumePrompt` is reused for the orientation text
      // (it was originally the periodic "fresh-context shower" field —
      // both flows want the same thing: replace the next idle's prompt),
      // and `promptSent = false` is what selects the injection path in
      // onAgentIdle. Staging and the state flip go in together so a
      // refused resume cannot leave the prompt behind.
      const recoveryPrompt = buildRecoveryPrompt({
        role,
        round: candidate.currentRound,
        taskId: candidate.taskId,
      });
      const committed = await commitRecoveryResume(workspaceId, candidate.taskId, {
        promptSent: false,
        showerResumePrompt: recoveryPrompt,
      });
      if (committed === "stale") return "stale";
      if (committed === "refused") return "failed";
      // Read before the pre-warm await below, so it is the state the resume
      // committed and not whatever the task moved on to meanwhile.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resumedState = String((findWorkspace(getState(), workspaceId) as any)?.task?.state || "");

      // Best-effort pre-warm of the other role's PTY, after the commit:
      // losing it costs a cold start at the next handover, nothing more.
      const helperPanelId = requiredPanelId === workerPanelId ? judgePanelId : workerPanelId;
      if (helperPanelId) {
        await ensureRecoverySession(state, `${workspaceId}:${helperPanelId}`, {
          workspaceId,
          role,
          required: false,
        });
      }

      scheduleDeferredIdleNudge(workspaceId, candidate.taskId, idleSessionId, role, resumedState, recoveryPrompt);
      return "continued";
    } catch (err) {
      // A candidate that threw used to be logged and then counted as part
      // of a successful batch. It is a failure like any other.
      log.warn("resolveTaskRecovery: failed for workspace", { workspaceId, err: (err as Error).message });
      return "failed";
    }
  }

  /**
   * Turn a set of settled outcomes into the response, stamping the work an
   * INTERACTIVE decision represents exactly once.
   *
   * An explicit decision the user made in the recovery dialog is work in the
   * same sense a Dashboard Continue is: `continued` brought the agent back,
   * `fresh` reset the task to a clean, startable state, and both are on the V2
   * work allowlist. `skipped`, `stale` and `failed` changed nothing the user
   * could call working somewhere, so they stamp nothing.
   */
  async function finalizeRecovery(
    outcomes: Record<string, RecoveryOutcome>,
    profileByWorkspace: Map<string, string>,
    options?: { origin?: RecoveryOrigin; viewerId?: string },
  ): Promise<RecoveryResult<Payload>> {
    if (options?.origin === "interactive") {
      const viewerProfileId = options.viewerId ? resolveCallerProfileId(getState(), options.viewerId) : "";
      for (const [workspaceId, outcome] of Object.entries(outcomes)) {
        if (outcome !== "continued" && outcome !== "fresh") continue;
        // The dialog triages candidates from EVERY profile on purpose — that
        // is what its profile badge is for — so a decision on a candidate
        // outside the deciding window's profile is legitimate and must still
        // be credited. Handing `recordWorkspaceWork` the viewer in that case
        // would make it skip the stamp as a cross-profile write, and the
        // work would silently disappear from the owning profile's recent
        // list. Ownership comes from the candidate, so the viewer is passed
        // only when the two agree.
        const candidateProfileId = profileByWorkspace.get(workspaceId) || "";
        const sameProfile = !viewerProfileId || !candidateProfileId || candidateProfileId === viewerProfileId;
        await recordWorkspaceWork(workspaceId, sameProfile ? options.viewerId : undefined);
      }
    }

    broadcastState();
    return {
      ok: Object.values(outcomes).every((outcome) => outcome !== "failed"),
      outcomes,
      payload: getPayload(),
    };
  }

  return { recoveryQueue, settleRecoveryDecision, finalizeRecovery };
}
