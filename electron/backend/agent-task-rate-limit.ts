import type { RateLimitMatch } from "./runtime-utils.js";
import { VERDICT_FILE, taskDirRel } from "./agent-task-utils.js";
import { readCompanionVerdict, readVerdict } from "./agent-task-files.js";
import { log, sessionIdFor } from "./agent-task-runner-support.js";
import type { TaskWorkspaceState } from "./agent-task-runner-support.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";

/**
 * Krok 9b unification — shared dedup/retry-cap/schedule core for both the
 * worker and judge rate-limit paths, keyed throughout via _rlKey(workspaceId,
 * role). The two paths differ in a few respects that are intentionally kept
 * distinct rather than normalized away (see call sites of `role ===`
 * below): where the hold-until value is stored (task.rateLimitedUntil,
 * persisted, for the worker vs. the transient _judgeRateLimitedUntil map for
 * the judge), whether a resume should respawn a CLI-exit session
 * (worker-only — the judge never sets ctx.needsRestart), and the worker-only
 * WORK_LOCK probe/override subsystem (the judge produces no WORK_LOCK).
 * Log/TASK_LOG text is preserved verbatim per role rather than merged.
 */
export function _handleRateLimited(
  this: AgentTaskRunner,
  workspace: TaskWorkspaceState,
  sessionId: string,
  match: RateLimitMatch,
  source: string,
  role: "worker" | "judge",
): boolean {
  const workspaceId = workspace.id;
  const task = workspace.task;
  const ctxKey = this._rlKey(workspaceId, role);
  const ctx = this._rateLimitCtx.get(ctxKey) ?? { needsRestart: false, retries: 0 };
  const isFirstHit = !this._rateLimitTimers.has(ctxKey);

  // Resolve resetAt: provider-supplied, or exponential fallback by retry
  // count (30 → 60 → 120 min). Hard ceiling protects against parsing typos
  // ("83 hours") and runaway loops.
  const resetAt = match.resetAt ?? this._fallbackRateLimitReset(ctx.retries);
  const waitMs = resetAt.getTime() - Date.now();
  if (waitMs > this.limits.RATE_LIMIT_HARD_STOP_MS) {
    if (role === "worker") {
      log.error("rate-limit reset > hard stop, pausing task", { workspaceId, waitMs });
      void this._logTaskEvent(
        workspace,
        "worker-rate-limit-failed",
        `Rate-limit reset is ${(waitMs / 3_600_000).toFixed(1)}h away (over 12h limit). Pausing task.`,
      );
    } else {
      log.error("judge rate-limit reset > hard stop, pausing task", { workspaceId, waitMs });
      void this._logTaskEvent(
        workspace,
        "judge-rate-limit-failed",
        `Judge rate-limit reset is ${(waitMs / 3_600_000).toFixed(1)}h away (over 12h limit). Pausing.`,
      );
    }
    this._pauseFromRateLimit(workspace, role, "reset > 12h");
    return true;
  }

  // Same-window dedup: existing hold for this exact reset → keep it. Worker
  // hold lives in the persisted task.rateLimitedUntil (ISO string, parsed);
  // judge hold lives in the transient _judgeRateLimitedUntil map (already a
  // number) — Number.isFinite is a no-op guard for the judge branch (always
  // finite) and the real guard for the worker's Date.parse result.
  const existing =
    role === "worker"
      ? task.rateLimitedUntil
        ? Date.parse(task.rateLimitedUntil)
        : 0
      : (this._judgeRateLimitedUntil.get(workspaceId) ?? 0);
  if (
    this._rateLimitTimers.has(ctxKey) &&
    Number.isFinite(existing) &&
    Math.abs(existing - resetAt.getTime()) < 60_000
  ) {
    log.trace(
      role === "worker"
        ? "onWorkerRateLimited: already scheduled for this window"
        : "handleJudgeRateLimited: already scheduled for this window",
      { workspaceId, source },
    );
    return true;
  }

  if (isFirstHit) ctx.retries += 1;
  if (role === "worker") ctx.needsRestart = !match.needsConfirm;
  if (ctx.retries > this.limits.MAX_RATE_LIMIT_RETRIES) {
    if (role === "worker") {
      log.error("rate-limit retry cap exceeded, pausing task", { workspaceId, retries: ctx.retries });
      void this._logTaskEvent(
        workspace,
        "worker-rate-limit-failed",
        `Worker rate-limited ${ctx.retries} times in a row — pausing task. Resume manually when usage frees up.`,
      );
    } else {
      log.error("judge rate-limit retry cap exceeded, pausing task", { workspaceId, retries: ctx.retries });
      void this._logTaskEvent(
        workspace,
        "judge-rate-limit-failed",
        `Judge rate-limited ${ctx.retries} times in a row — pausing task. Resume manually when usage frees up.`,
      );
    }
    this._pauseFromRateLimit(workspace, role, "retry cap");
    return true;
  }
  this._rateLimitCtx.set(ctxKey, ctx);

  if (role === "worker") {
    log.warn("worker rate-limited, scheduling resume", {
      workspaceId,
      sessionId,
      source,
      providerHint: match.providerHint,
      needsConfirm: match.needsConfirm,
      retries: ctx.retries,
      resetAt: resetAt.toISOString(),
      waitMs,
    });
    task.rateLimitedUntil = resetAt.toISOString();
    void this._logTaskEvent(
      workspace,
      "worker-rate-limited",
      `Worker hit its rate limit (${match.providerHint}, retry ${ctx.retries}/${this.limits.MAX_RATE_LIMIT_RETRIES}). Resuming after ${resetAt.toLocaleTimeString()}.`,
    );
    // Periodic WORK_LOCK probe: if this hold is a false positive (worker's
    // own output happened to mention rate-limit terms) and the worker
    // actually finishes during the hold window, the probe will notice
    // WORK_LOCK is gone and unblock the judge — even if no idle hook lands.
    this._startPeriodicWorkLockProbe(workspaceId);
  } else {
    this._judgeRateLimitedUntil.set(workspaceId, resetAt.getTime());
    log.warn("judge rate-limited, scheduling resume", {
      workspaceId,
      source,
      providerHint: match.providerHint,
      retries: ctx.retries,
      resetAt: resetAt.toISOString(),
    });
    void this._logTaskEvent(
      workspace,
      "judge-rate-limited",
      `Judge hit its rate limit (${match.providerHint}, retry ${ctx.retries}/${this.limits.MAX_RATE_LIMIT_RETRIES}). Resuming after ${resetAt.toLocaleTimeString()}.`,
    );
  }
  this._broadcastState!();

  // Confirm prompt (Claude Code only): Enter selects the highlighted default
  // option ("1. Stop and wait for limit to reset"). Worker-only here — the
  // judge dismisses the dialog unconditionally up front, in
  // _handleJudgeRateLimited, before any of the checks above run (see that
  // method's comment for why this divergence is preserved rather than
  // unified: it's an intentional Krok 9b fix for a judge-specific hang).
  if (role === "worker" && match.needsConfirm && this._writeToSession) {
    this._pressDialogEnter(workspace, sessionId);
  }

  this._scheduleRateLimitResume(workspaceId, resetAt, role);
  return true;
}

export function _clearRateLimitResumeTimer(this: AgentTaskRunner, workspaceId: string, role: "worker" | "judge"): void {
  const key = this._rlKey(workspaceId, role);
  const timer = this._rateLimitTimers.get(key);
  if (timer) clearTimeout(timer);
  this._rateLimitTimers.delete(key);
}

export function _scheduleRateLimitResume(
  this: AgentTaskRunner,
  workspaceId: string,
  resetAt: Date,
  role: "worker" | "judge",
): void {
  this._clearRateLimitResumeTimer(workspaceId, role);
  // Wait until the reset wall-clock plus margin; never less than the
  // margin even if parsing put the target in the past.
  const margin = this.limits.RATE_LIMIT_RESUME_MARGIN_MS;
  const waitMs = Math.max(margin, resetAt.getTime() - Date.now() + margin);
  const key = this._rlKey(workspaceId, role);
  const timer = setTimeout(() => {
    this._rateLimitTimers.delete(key);
    const resume =
      role === "worker" ? this._resumeFromRateLimit(workspaceId) : this._resumeJudgeFromRateLimit(workspaceId);
    resume.catch((err: unknown) => {
      log.error(role === "worker" ? "rate-limit resume failed" : "judge rate-limit resume failed", {
        workspaceId,
        err: (err as Error)?.message,
      });
    });
  }, waitMs);
  if (typeof timer.unref === "function") timer.unref();
  this._rateLimitTimers.set(key, timer);
}

/** Krok 9b unification — shared pause path for both roles (previously
 *  _pauseFromRateLimit / #pauseJudgeFromRateLimit). Worker-only: clears the
 *  WORK_LOCK probe/override subsystem and the persisted task.rateLimitedUntil
 *  field, and captures the CURRENT task.state as pausedFromState. Judge-only:
 *  clears the transient _judgeRateLimitedUntil hold and hardcodes
 *  pausedFromState to "judge-evaluating" (matches the same hardcode used by
 *  the other judge give-up paths in _handleJudgeVerdict, so Continue always
 *  re-reads the verdict). */
export function _pauseFromRateLimit(
  this: AgentTaskRunner,
  workspace: TaskWorkspaceState,
  role: "worker" | "judge",
  reason: string,
): void {
  const workspaceId = workspace.id;
  this._clearRateLimitResumeTimer(workspaceId, role);
  this._rateLimitCtx.delete(this._rlKey(workspaceId, role));
  if (role === "worker") {
    this._clearWorkLockOverrideTimer(workspaceId);
    this._stopPeriodicWorkLockProbe(workspaceId);
    workspace.task.rateLimitedUntil = null;
    workspace.task.pausedFromState = workspace.task.state;
  } else {
    this._judgeRateLimitedUntil.delete(workspaceId);
    workspace.task.pausedFromState = "judge-evaluating";
  }
  this._setTaskState(workspace.task, "paused");
  const message =
    role === "worker"
      ? `Rate-limit handling gave up (${reason}) — task paused.`
      : `Judge rate-limit handling gave up (${reason}) — task paused.`;
  this._raiseTaskAlert(workspace, "failed", message);
  this._broadcastState!();
}

export async function _resumeFromRateLimit(this: AgentTaskRunner, workspaceId: string): Promise<void> {
  const workspace = this._findTaskWorkspace(workspaceId);
  if (!workspace) return;
  const task = workspace.task;
  if (!task.rateLimitedUntil) return;
  const operation = this._captureTaskOperation(workspace, "worker-rate-limit-resume", { round: true });

  const ctx = this._rateLimitCtx.get(this._rlKey(workspaceId, "worker"));
  task.rateLimitedUntil = null;
  this._clearWorkLockOverrideTimer(workspaceId);
  this._stopPeriodicWorkLockProbe(workspaceId);
  log.info("rate-limit window expired, resuming worker", {
    workspaceId,
    taskState: task.state,
    needsRestart: ctx?.needsRestart,
    retries: ctx?.retries,
  });
  void this._logTaskEvent(workspace, "worker-rate-limit-resumed", "Rate-limit window expired. Resuming worker…");
  this._broadcastState!();

  if (task.state !== "running") return;
  const sessionId = sessionIdFor(workspace, "worker");

  if (ctx?.needsRestart) {
    if (task.mode === "attached") {
      // Primary is an EXTERNALLY OWNED session (plan §8.6): a CLI-exit
      // rate-limit means the provider process likely already exited, but
      // the runner must never restart it just to move the task state
      // machine forward — that would destroy the user's live conversation.
      // Treat this exactly like a Primary dropout: pause with an
      // actionable "Open Primary" alert (mirrors _onAttachedAgentIdle's
      // dropout guard) and let the user restart the session themselves if
      // needed; Continue will reorient it from the task files.
      task.pausedFromState = "running";
      this._setTaskState(task, "paused");
      this._evaluating.delete(workspaceId);
      void this._logTaskEvent(
        workspace,
        "primary-dropout",
        "Primary conversation appears to have exited (rate limit) — task paused.",
      );
      this._raiseTaskAlert(
        workspace,
        "failed",
        "Primary conversation appears to have exited. Open Primary to check, then Continue.",
      );
      this._broadcastState!();
      return;
    }
    // CLI-exit providers (Codex / Gemini / Copilot): respawn the worker
    // and let onAgentIdle re-inject the initial task prompt when the new
    // session settles.
    if (!this._restartSession) {
      log.warn("cannot restart session: no restartSession dep", { workspaceId });
      return;
    }
    try {
      await this._restartTaskSession(sessionId);
      const fresh = this._currentTaskOperation(operation, new Set(["running"]));
      if (!fresh) return;
      fresh.task.promptSent = false;
      this._broadcastState!();
    } catch (err) {
      if (!this._currentTaskOperation(operation, new Set(["running"]))) return;
      log.error("failed to restart worker session after rate-limit", {
        workspaceId,
        err: (err as Error)?.message,
      });
    }
    return;
  }

  // Claude prompt-limit: session is alive, idle at the post-dialog prompt.
  // Send a `continue` resume message (matches autoclaude /
  // claude-auto-retry behaviour; one-shot — if Claude is still rate-limited
  // the detector re-fires and we reschedule).
  const resumePrompt = "continue where you left off. The previous attempt was rate limited.";
  try {
    const fresh = this._currentTaskOperation(operation, new Set(["running"]));
    if (!fresh) return;
    await this._injectPrompt(sessionId, resumePrompt, fresh, true);
  } catch (err) {
    if (!this._currentTaskOperation(operation, new Set(["running"]))) return;
    log.error("failed to inject continue prompt after rate-limit", {
      workspaceId,
      err: (err as Error)?.message,
    });
  }
}

/** Clear the per-workspace retry counter once the worker makes progress. */
/** Krok 9b — per-role key for _rateLimitCtx so the worker and judge accumulate
 *  retries independently while sharing one cap + hard-stop. */
export function _rlKey(this: AgentTaskRunner, workspaceId: string, role: "worker" | "judge"): string {
  return `${role}:${workspaceId}`;
}

export function _clearRateLimitCtx(this: AgentTaskRunner, workspaceId: string): void {
  this._rateLimitCtx.delete(this._rlKey(workspaceId, "worker"));
}

/**
 * Krok 9c — detection-independent rate-limit backstop. A worker that ends its
 * turn in under ~2s right after each re-prompt is almost certainly hitting an
 * undetected rate limit ("Cogitated/Worked for 0s"); the loop keeps mashing
 * re-prompts blindly (incident C, worker side). We can't safely auto-pause on
 * a heuristic, but we surface a TASK_LOG warning after a run of short turns so
 * the pattern is visible in the audit even when string detection misses it.
 */
export function _trackShortWorkerTurn(this: AgentTaskRunner, workspace: TaskWorkspaceState): void {
  const workspaceId = workspace.id;
  const injectAt = this._workerInjectAt.get(workspaceId);
  if (injectAt && Date.now() - injectAt < this.limits.SHORT_WORKER_TURN_MS) {
    const n = (this._shortWorkerTurns.get(workspaceId) || 0) + 1;
    this._shortWorkerTurns.set(workspaceId, n);
    // ">3 re-prompts" → warn once when the streak first exceeds the threshold.
    if (n === this.limits.SHORT_WORKER_TURN_THRESHOLD + 1) {
      log.warn("worker short-turn streak — possible undetected rate limit", { workspaceId, streak: n });
      void this._logTaskEvent(
        workspace,
        "worker-short-turns",
        `Worker ended ${n} consecutive turns in under ${this.limits.SHORT_WORKER_TURN_MS}ms ("Cogitated/Worked for 0s") — possible undetected rate limit.`,
      );
    }
  } else {
    this._shortWorkerTurns.delete(workspaceId);
  }
}

/**
 * Krok 9b — handle a rate limit hit on the JUDGE session.
 *
 *  - Press Enter on the Claude "/rate-limit-options" dialog so the turn ends
 *    instead of hanging forever (observed 2h+). This happens unconditionally,
 *    before the dedup/hard-stop/cap checks in _handleRateLimited run — unlike
 *    the worker path, where the Enter press only happens on the eventual
 *    normal-schedule branch. That's an intentional Krok 9b divergence (the
 *    judge dialog is the thing that was observed to hang for 2h+), preserved
 *    here rather than folded into the shared core.
 *  - If a verdict is already on disk, the limit is irrelevant — process it
 *    immediately (exactly incident C: verdict written, then limit hit).
 *  - Otherwise set a judge-specific hold (kept separate from the worker hold)
 *    and schedule a resume; reading the verdict stays blocked only while the
 *    verdict is MISSING (see _handleJudgeVerdict).
 */
export function _handleJudgeRateLimited(
  this: AgentTaskRunner,
  workspace: TaskWorkspaceState,
  sessionId: string,
  match: RateLimitMatch,
  source: string,
): boolean {
  if (match.needsConfirm && this._writeToSession) {
    this._pressDialogEnter(workspace, sessionId);
  }
  return this._handleRateLimited(workspace, sessionId, match, source, "judge");
}

/** Krok 9b/9c — judge hold expired: process a verdict if present, else nudge
 * the judge to continue its evaluation and write the verdict. */
export async function _resumeJudgeFromRateLimit(this: AgentTaskRunner, workspaceId: string): Promise<void> {
  const workspace = this._findTaskWorkspace(workspaceId);
  if (!workspace) return;
  const task = workspace.task;
  const operation = this._captureTaskOperation(workspace, "judge-rate-limit-resume", {
    round: true,
    evaluationAttempt: task.mode === "attached",
  });
  this._judgeRateLimitResumeOwners.set(workspaceId, operation.id);
  this._judgeRateLimitedUntil.delete(workspaceId);
  void this._logTaskEvent(workspace, "judge-rate-limit-resumed", "Judge rate-limit window expired.");
  this._broadcastState!();
  if (task.state !== "judge-evaluating") return;

  const judgeSessionId = sessionIdFor(workspace, "judge");
  const resumePrompt = `Continue your evaluation — the previous attempt was rate-limited. When you reach a decision, write your verdict JSON to ${taskDirRel(
    task.taskId,
  )}/${VERDICT_FILE}.`;

  // Attached (Companion loop) tasks must never fall through to the legacy
  // verdict parser/_handleJudgeVerdict (plan §6/§8.4) — the legacy parser
  // accepts a companion "continue" verdict and rejects "needs-input" as
  // invalid, which would drive standard-path re-prompting into a session
  // that doesn't exist for attached tasks.
  if (task.mode === "attached") {
    const result = await readCompanionVerdict(workspace.cwd, task.taskId, this._companionVerdictExpectation(task), log);
    const fresh = this._currentTaskOperation(operation, new Set(["judge-evaluating"]));
    if (!fresh) return;
    if (!this._judgeRateLimitResumeOwners.has(workspaceId)) return;
    if (result.status === "valid") {
      // Verdict already on disk — process it regardless of the (now-expired) hold.
      await this._handleCompanionVerdict(fresh, "judge-rate-limit-resume");
      return;
    }
    if (
      this._judgeRateLimitResumeOwners.get(workspaceId) !== operation.id ||
      this._judgeRateLimitedUntil.has(workspaceId)
    )
      return;
    await this._injectPrompt(judgeSessionId, resumePrompt, fresh, true);
    return;
  }

  const verdict = await readVerdict(workspace.cwd, task.taskId, log);
  const fresh = this._currentTaskOperation(operation, new Set(["judge-evaluating"]));
  if (!fresh) return;
  if (!this._judgeRateLimitResumeOwners.has(workspaceId)) return;
  if (verdict.reason !== "Judge did not produce a verdict file.") {
    // Verdict already on disk — process it regardless of the (now-expired) hold.
    await this._handleJudgeVerdict(fresh, "judge-rate-limit-resume");
    return;
  }
  if (
    this._judgeRateLimitResumeOwners.get(workspaceId) !== operation.id ||
    this._judgeRateLimitedUntil.has(workspaceId)
  )
    return;
  await this._injectPrompt(judgeSessionId, resumePrompt, fresh, true);
}
