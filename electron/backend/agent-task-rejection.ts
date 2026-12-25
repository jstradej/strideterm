import { VERIFICATION_FILE } from "./agent-task-utils.js";
import { buildUserFeedbackPrompt, buildCompanionUserFeedbackPrompt } from "./agent-task-prompts.js";
import { writeVerificationTemplateReversibly } from "./agent-task-files.js";
import { log, sessionIdFor } from "./agent-task-runner-support.js";
import type { TaskWorkspaceState, TaskStateKind, TaskRound } from "./agent-task-runner-support.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";

export async function _rejectTaskVerdict(
  this: AgentTaskRunner,
  initialWorkspace: TaskWorkspaceState,
  feedback: string,
  rejectOwner: number,
): Promise<boolean> {
  let workspace = this._findTaskWorkspace(initialWorkspace.id);
  if (!workspace || workspace.task.taskId !== initialWorkspace.task.taskId) return false;
  const workspaceId = workspace.id;
  let task = workspace.task;
  const reopenable = new Set(["completed", "failed"]);
  if (!reopenable.has(task.state)) {
    log.warn("rejectTaskVerdict: task not in reopenable state", { workspaceId, state: task.state });
    return false;
  }
  // Send back re-opens a round and injects into the Primary before it can
  // discover the session is gone — same gate as Start/Continue/answer.
  if (!this._assertAttachedPrimaryAvailable(workspace, "Send back")) return false;
  const trimmed = String(feedback || "").trim();
  if (!trimmed) {
    log.warn("rejectTaskVerdict: empty feedback", { workspaceId });
    return false;
  }

  const previousState = task.state;
  this._advanceTaskLifecycle(workspaceId, "reject-verdict");
  this._rejectingVerdict.add(workspaceId);
  this._rejectOwners.set(workspaceId, rejectOwner);
  workspace = this._findTaskWorkspace(workspaceId);
  if (!workspace || workspace.task.taskId !== task.taskId) return false;
  task = workspace.task;
  let operation = this._captureTaskOperation(workspace, "reject-task-verdict", { round: true });
  let expectedStates: ReadonlySet<string> = new Set([previousState]);
  const refresh = (): boolean => {
    const fresh = this._currentTaskOperation(operation, expectedStates);
    if (!fresh) return false;
    workspace = fresh;
    task = fresh.task;
    return true;
  };

  // Everything below the prompt build mutates the round bookkeeping the
  // prompt itself quotes ("Round N/M"), so the mutation has to come first —
  // and be fully undoable. Restoring only `state` (all this used to do) left
  // the round consumed and the chip pushed, so a retry after a failed
  // injection silently skipped a round and stacked up phantom chips.
  const rounds = task.rounds as unknown as TaskRound[];
  const lastRound = rounds?.[rounds.length - 1];
  const snapshot = {
    currentRound: task.currentRound,
    maxRounds: task.maxRounds,
    lastJudgeInstructions: task.lastJudgeInstructions,
    lastRoundAction: lastRound?.action ?? "",
    roundCount: rounds?.length || 0,
    totalPausedMs: task.totalPausedMs,
    pausedAt: task.pausedAt,
    finishedAt: task.finishedAt,
    companionLastFeedbackAt: task.companionLastFeedbackAt,
  };

  // Single undo path for everything this method touches, disk included —
  // both failure points below (staging the verification artifacts and
  // injecting the prompt) leave the task exactly as they found it.
  let restoreVerification: (() => Promise<void>) | null = null;
  // Returns whether the on-disk evidence made it back. A disk failure there
  // must not cost the in-memory undo as well, so the bookkeeping restore is
  // attempted after the disk operation either way, and the caller tells the
  // user which of the two happened.
  const rollback = async (): Promise<{ verificationRestored: boolean }> => {
    let verificationRestored = true;
    if (!refresh()) return { verificationRestored };
    try {
      if (restoreVerification) {
        await restoreVerification();
        restoreVerification = null;
      }
    } catch (err: unknown) {
      verificationRestored = false;
      restoreVerification = null;
      log.error("rejectTaskVerdict: verification rollback failed", {
        workspaceId,
        err: (err as Error)?.message,
      });
    }
    if (refresh()) {
      task.currentRound = snapshot.currentRound;
      task.maxRounds = snapshot.maxRounds;
      task.lastJudgeInstructions = snapshot.lastJudgeInstructions;
      task.companionLastFeedbackAt = snapshot.companionLastFeedbackAt;
      const currentRounds = task.rounds as unknown as TaskRound[];
      if (currentRounds && currentRounds.length > snapshot.roundCount) currentRounds.length = snapshot.roundCount;
      const currentLastRound = currentRounds?.at(-1);
      if (currentLastRound) currentLastRound.action = snapshot.lastRoundAction;
      this._setTaskState(task, previousState as TaskStateKind);
      // _setTaskState re-stamps the terminal timing on the way back — restore
      // the original values so the Dashboard's "ended HH:MM" doesn't jump.
      task.totalPausedMs = snapshot.totalPausedMs;
      task.pausedAt = snapshot.pausedAt;
      task.finishedAt = snapshot.finishedAt;
    }
    return { verificationRestored };
  };

  // Idempotent, and the lock is what tells the runner this round is still in
  // progress — a rollback deliberately leaves it in place rather than
  // re-signalling "done" for work the Primary was never asked to redo.
  if (!refresh()) return false;
  const workLockReady = await this._recreateWorkLock(workspace, "rejectVerdict");
  if (!refresh()) return false;
  if (!workLockReady) {
    const { verificationRestored } = await rollback();
    void this._logTaskEvent(
      workspace,
      "verdict-reject-failed",
      verificationRestored
        ? "Could not prepare the re-opened round — the verdict stands, try again."
        : `Could not prepare the re-opened round — ${VERIFICATION_FILE} could not be restored. Check it before sending back again.`,
    );
    return false;
  }
  const currentLastRound = (task.rounds as unknown as TaskRound[]).at(-1);
  if (currentLastRound) currentLastRound.action = "re-prompted";

  // User override starts a fresh round. Increment currentRound so the new
  // chip (pushed by ensureRunningRound below) gets the next number. If we
  // hit the max-rounds ceiling (task was failed or completed at the limit),
  // grant one more round's worth so the next eval doesn't immediately fail
  // again — user can Send Back repeatedly.
  task.currentRound = (task.currentRound || 0) + 1;
  if ((task.maxRounds || 0) < task.currentRound) {
    task.maxRounds = task.currentRound;
  }
  task.lastJudgeInstructions = `User override: ${trimmed}`;

  this._setTaskState(task, "running");
  expectedStates = new Set(["running"]);
  this._ensureRunningRound(task);
  operation = this._captureTaskOperation(workspace, "reject-task-verdict", { round: true });

  const useWorkerFile = await this._ensureFormatFlag(task, workspace);
  if (!refresh()) return false;
  task.useWorkerFile ??= useWorkerFile;
  const prompt =
    task.mode === "attached" ? buildCompanionUserFeedbackPrompt(task, trimmed) : buildUserFeedbackPrompt(task, trimmed);
  const workerSessionId = sessionIdFor(workspace, "worker");

  if (task.mode === "attached") {
    // Same two artifacts the Companion's own "continue" path hands the
    // Primary: a VERIFICATION.md template tagged for the round it is now
    // working on, and a freshness baseline the next record has to beat.
    // Without them the next round-review would gate on a record still tagged
    // for the round the user just re-opened and burn a nudge cycle.
    //
    // Staged BEFORE the injection, because the Primary may start recording
    // the moment the prompt lands and a template arriving behind it would
    // wipe that record. The template also overwrites the record this round
    // was signed off against, so it is staged reversibly and rolled back
    // together with the round bookkeeping if the send back never lands.
    try {
      if (!refresh()) return false;
      restoreVerification = await writeVerificationTemplateReversibly(
        workspace.cwd,
        task.taskId,
        task.currentRound,
        log,
      );
      if (!refresh()) return false;
    } catch (err: unknown) {
      if (!refresh()) return false;
      log.error("rejectTaskVerdict: verification template write failed", {
        workspaceId,
        err: (err as Error)?.message,
      });
      await rollback();
      void this._logTaskEvent(
        workspace,
        "verdict-reject-failed",
        "Could not prepare the verification record for the re-opened round — the verdict stands, try again.",
      );
      this._broadcastState!();
      return false;
    }
    // Template first, baseline second: a baseline older than the template it
    // guards would let the empty template pass as this round's evidence.
    task.companionLastFeedbackAt = new Date().toISOString();
  }

  const target = task.mode === "attached" ? "Primary conversation" : "Worker";
  // A delivery that fails undoes the round, says so on the task log, and —
  // once the user's action has already returned — raises an alert, so the
  // failure reaches them either way.
  const failDelivery = async (err: unknown, afterReturn: boolean): Promise<void> => {
    log.error("rejectTaskVerdict: failed to inject prompt", {
      workspaceId,
      afterReturn,
      err: err instanceof Error ? err.message : err === null ? "not delivered" : String(err),
    });
    const { verificationRestored } = await rollback();
    const message = verificationRestored
      ? `Could not deliver your feedback to the ${target} — the verdict stands, try again.`
      : `Could not deliver your feedback to the ${target} — the verdict stands, but ${VERIFICATION_FILE} could NOT be put back and now holds an empty template. Check it before sending back again.`;
    const current = workspace;
    if (!current) return;
    void this._logTaskEvent(current, "verdict-reject-failed", message);
    if (afterReturn) this._raiseTaskAlert(current, "failed", message);
    this._broadcastState!();
  };

  if (!refresh()) return false;
  // The prompt waits for the user if they are working in the panel — that
  // can take minutes, and the user's own Send back must not: a request with
  // no answer for 30 s is dropped by the mobile relay. Whatever is still
  // undecided once the delivery has to wait goes on in the background, like
  // Resend.
  const settled = this._injectPrompt(workerSessionId, prompt, workspace).then(
    (delivered) => ({ delivered, err: null as unknown }),
    (err: unknown) => ({ delivered: false, err }),
  );
  const outcome = await this._awaitUnlessUserDefers(workspaceId, settled);
  if (!outcome.done) {
    log.info("rejectTaskVerdict: feedback queued until the user is done in the panel", {
      workspaceId,
      round: task.currentRound,
      ...this._politeLogContext(workerSessionId),
    });
    void settled.then(async ({ delivered, err }) => {
      if (delivered) return;
      if (err || refresh() || this._onlySessionsChanged(operation, expectedStates)) {
        // The task still stands where Send back left it (at most its session
        // was replaced): undo the round and say so.
        const current = this._findTaskWorkspace(workspaceId);
        if (current && !refresh())
          operation = this._captureTaskOperation(current, "reject-task-verdict", { round: true });
        await failDelivery(err, true);
        return;
      }
      // The task moved on before the feedback went in (Pause, the session
      // exiting, Reset). Nothing to undo — but the user must know it never
      // arrived; it stays the last instruction, so Resend can deliver it.
      const current = this._findTaskWorkspace(workspaceId);
      if (!current || current.task.taskId !== operation.taskId) return;
      const message = `Your feedback did not reach the ${target} (the task is now ${current.task.state}). It is kept as the last instruction — use Resend once the ${target} is working again.`;
      log.error("rejectTaskVerdict: feedback was not delivered", {
        workspaceId,
        state: current.task.state,
        ...this._politeLogContext(workerSessionId),
      });
      void this._logTaskEvent(current, "verdict-reject-undelivered", message);
      this._raiseTaskAlert(current, "failed", message);
      this._broadcastState!();
    });
  } else if (!outcome.value.delivered) {
    if (!refresh()) return false;
    await failDelivery(outcome.value.err, false);
    return false;
  } else if (!refresh()) {
    return false;
  }

  log.info("task verdict rejected by user", { workspaceId, previousState, round: task.currentRound });
  void this._logTaskEvent(workspace, "verdict-rejected", `User feedback: ${trimmed}`);
  this._broadcastState!();
  return true;
}
