import { writeFile } from "node:fs/promises";
import path from "node:path";
import { Effect } from "effect";
import { runEffect } from "./effect/runtime.js";
import {
  VERDICT_FILE,
  MAX_OUTPUT_TAIL,
  DEFAULT_SHOWER_INTERVAL,
  taskDir,
  taskDirRel,
  tailLines,
} from "./agent-task-utils.js";
import { buildRePrompt, buildJudgePrompt, buildJudgeFeedbackPrompt } from "./agent-task-prompts.js";
import { execCommand } from "./agent-task-exec.js";
import type { ExecResult } from "./agent-task-exec.js";
import {
  cleanupTaskFiles as cleanupTaskFilesImpl,
  clearVerdict,
  readVerdict,
  runBuiltInChecks,
} from "./agent-task-files.js";
import { captureGitHead, getGitContext } from "./agent-task-git.js";
import {
  log,
  COPILOT_PROGRAMMATIC_JUDGE_PROMPT_FILE,
  COPILOT_PROGRAMMATIC_JUDGE_TIMEOUT_MS,
  TASK_ADVANCED_CHECKS,
  shouldUseProgrammaticCopilotJudge,
  buildProgrammaticCopilotJudgeCommand,
} from "./agent-task-runner-support.js";
import type {
  RuntimeTaskState,
  TaskWorkspaceState,
  TaskOperationContext,
  TaskRound,
  CheckResult,
} from "./agent-task-runner-support.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";

// ---------------------------------------------------------------------------
// Worker evaluation
// ---------------------------------------------------------------------------

export async function _evaluateWorker(this: AgentTaskRunner, initialWorkspace: TaskWorkspaceState): Promise<void> {
  const workspace = this._findTaskWorkspace(initialWorkspace.id);
  if (!workspace || workspace.task.taskId !== initialWorkspace.task.taskId) return;
  const task = workspace.task;
  const workspaceId = workspace.id;

  // Attached (Companion loop) tasks never run project checks or the legacy
  // judge — route to the attached round gate instead (plan §6.2/§8.4). This
  // guard is the single dispatch point for every call site, including the
  // periodic WORK_LOCK probe (_performWorkLockOverrideCheck), which fires on
  // its own timer and isn't gated by onAgentIdle's earlier attached dispatch.
  if (task.mode === "attached") {
    await this._evaluateCompanionRound(workspace);
    return;
  }

  // Re-entrance guard
  if (this._evaluating.has(workspaceId)) {
    log.debug("evaluation already in progress", { workspaceId });
    return;
  }

  // Reaching evaluation means the worker produced output — the rate-limit
  // cycle (if any) is over. Clear the retry counter so the next limit hit
  // starts fresh, not accumulating retries from earlier rounds.
  this._clearRateLimitCtx(workspaceId);

  const generation = this._beginStandardEvaluation(workspaceId);
  const operation = this._captureTaskOperation(workspace, "standard-worker-evaluation", { round: true });

  // Effect.acquireRelease ensures _evaluating is always cleared even on
  // unexpected errors — replaces the manual try/finally pattern.
  await runEffect(
    Effect.scoped(
      Effect.acquireRelease(
        Effect.sync(() => {
          if (
            !this._currentTaskOperation(operation) ||
            this._standardTaskRunGeneration.get(workspaceId) !== generation ||
            this._evaluating.has(workspaceId)
          )
            return null;
          this._evaluating.add(workspaceId);
          this._evaluationOwners.set(workspaceId, operation.id);
          return operation.id;
        }),
        (owner) =>
          Effect.sync(() => {
            if (owner !== null && this._evaluationOwners.get(workspaceId) === owner) {
              this._evaluationOwners.delete(workspaceId);
              this._evaluating.delete(workspaceId);
              this._programmaticJudges.delete(workspaceId);
            }
          }),
      ).pipe(
        Effect.flatMap((owner) =>
          owner === null
            ? Effect.succeed(undefined)
            : Effect.promise(() => this._evaluateWorkerBody(workspace, generation, operation)),
        ),
      ),
    ),
    (error) => error,
  ).catch((err: unknown) => {
    log.error("evaluateWorker failed", { workspaceId, err: (err as Error)?.message });
    // Krok 4 — capture the state we fell from (evaluating/judge-evaluating) so
    // a later Continue resumes to the right place.
    const current = this._getCurrentStandardTask(
      workspaceId,
      operation.taskId,
      operation.round ?? 0,
      generation,
      new Set(["evaluating", "judge-evaluating"]),
      operation,
    );
    if (!current) return;
    current.task.pausedFromState = current.task.state;
    this._setTaskState(current.task, "paused");
    void this._logTaskEvent(current, "evaluation-error", `Evaluation failed: ${(err as Error)?.message || "unknown"}`);
    this._broadcastState!();
  });
}

export async function _evaluateWorkerBody(
  this: AgentTaskRunner,
  initialWorkspace: TaskWorkspaceState,
  generation: number,
  operation: TaskOperationContext,
): Promise<void> {
  let workspace = initialWorkspace;
  let task = workspace.task;
  const workspaceId = workspace.id;
  const taskId = task.taskId;
  const runRound = task.currentRound;
  const roundNumber = runRound || 1;
  let round: TaskRound;
  const refresh = (states: ReadonlySet<string>): boolean => {
    const fresh = this._getCurrentStandardTask(workspaceId, taskId, runRound, generation, states, operation);
    if (!fresh) return false;
    const freshRound = [...(fresh.task.rounds as unknown as TaskRound[])]
      .reverse()
      .find((candidate) => candidate.round === roundNumber);
    if (!freshRound) return false;
    workspace = fresh;
    task = fresh.task;
    round = freshRound;
    return true;
  };

  const evalStart = Date.now();
  const initial = this._getCurrentStandardTask(
    workspaceId,
    taskId,
    runRound,
    generation,
    new Set([task.state]),
    operation,
  );
  if (!initial) return;
  workspace = initial;
  task = initial.task;
  this._setTaskState(task, "evaluating");
  this._broadcastState!();

  // A "running" round was pushed when the worker iteration began (by
  // startTask / onAgentIdle first inject / re-prompt / shower). Reuse it
  // so the chip's identity doesn't change between "currently working" and
  // "being evaluated" — only the action label updates.
  round = this._ensureRunningRound(task);
  round.action = "evaluating";
  round.checks = [];
  round.judgeVerdict = null;
  round.judgeReason = "";

  // Built-in checks: WORK_LOCK + TODO.md sections (always run, cheap)
  const [builtInChecks, verificationHead] = await Promise.all([
    runBuiltInChecks(workspace.cwd, task.taskId, { execCommand, log }),
    captureGitHead(workspace.cwd),
  ]);
  if (!refresh(new Set(["evaluating"]))) return;
  task.verificationHead = verificationHead || undefined;
  round.action = "evaluating";
  round.checks = [];
  round.judgeVerdict = null;
  round.judgeReason = "";
  round.checks.push(...(builtInChecks as CheckResult[]));
  this._broadcastState!(); // Stream built-in results to UI
  for (const c of builtInChecks) {
    log.debug("built-in check", { workspaceId, check: c.label, passed: c.passed });
  }

  // Bail out if user paused/reset during built-in checks
  if (!refresh(new Set(["evaluating"]))) {
    log.info("evaluation interrupted after built-in checks", { workspaceId });
    return;
  }

  // If built-in checks fail (WORK_LOCK present, active TODO items),
  // re-prompt the worker immediately — no need to invoke the judge.
  const allPassed = builtInChecks.every((c) => c.passed);
  if (!allPassed) {
    log.info("built-in checks failed, skipping judge (short-circuit)", {
      workspaceId,
      round: round.round,
      failedChecks: builtInChecks.filter((c) => !c.passed).map((c) => c.label),
    });
  }

  const passedCount = round.checks.filter((c) => c.passed).length;
  const failedCount = round.checks.filter((c) => !c.passed).length;
  const evalMs = Date.now() - evalStart;
  log.info("evaluation round complete", {
    workspaceId,
    round: round.round,
    totalChecks: round.checks.length,
    passed: passedCount,
    failed: failedCount,
    allPassed,
    evalMs,
  });
  const checkSummary = round.checks.map((c) => `${c.passed ? "PASS" : "FAIL"} ${c.label}`).join(", ");
  void this._logTaskEvent(
    workspace,
    "evaluation-complete",
    `${passedCount}/${round.checks.length} passed (${evalMs}ms). ${checkSummary}`,
  );

  // Final interruption check before acting on results
  if (!refresh(new Set(["evaluating"]))) {
    log.info("evaluation interrupted before acting on results", { workspaceId });
    return;
  }

  if (!allPassed) {
    // Re-prompt worker with failure details — stays WITHIN the same round.
    // A round only advances when the judge sends the worker back; check
    // failures are just another worker attempt in the current round, so we
    // keep the same chip (action flips back to "running" so subsequent
    // _ensureRunningRound calls reuse this entry).
    if (this._shouldShower(task)) {
      log.info("shower mode triggered before re-prompt", {
        workspaceId,
        round: task.currentRound,
        lastShower: task.lastShowerRound || 0,
      });
      round.action = "shower";
      this._setTaskState(task, "refreshing");
      void this._logTaskEvent(
        workspace,
        "shower-started",
        "Refreshing Worker context (killing session, writing handoff)",
      );
      this._broadcastState!();
      const showerOk = await this._performShower(workspace);
      if (!refresh(new Set(["refreshing"]))) return;
      if (showerOk) {
        this._setTaskState(task, "running");
        round.action = "running";
        log.info("shower completed, waiting for refreshed worker", { workspaceId });
        void this._logTaskEvent(workspace, "shower-completed", "Worker session restarted with fresh context");
      } else {
        log.warn("shower failed, falling back to normal re-prompt", { workspaceId });
        void this._logTaskEvent(workspace, "shower-failed", "Handoff not written in time, falling back to re-prompt");
        const useWorkerFile = await this._ensureFormatFlag(task, workspace);
        if (!refresh(new Set(["refreshing"]))) return;
        task.useWorkerFile ??= useWorkerFile;
        const prompt = buildRePrompt(task, round);
        const workerSessionId = `${workspaceId}:${task.workerPanelId}`;
        if (!(await this._injectPrompt(workerSessionId, prompt, workspace))) return;
        if (!refresh(new Set(["refreshing"]))) return;
        this._setTaskState(task, "running");
        round.action = "running";
      }
    } else {
      const useWorkerFile = await this._ensureFormatFlag(task, workspace);
      if (!refresh(new Set(["evaluating"]))) return;
      task.useWorkerFile ??= useWorkerFile;
      const prompt = buildRePrompt(task, round);
      const workerSessionId = `${workspaceId}:${task.workerPanelId}`;
      if (!(await this._injectPrompt(workerSessionId, prompt, workspace))) return;
      if (!refresh(new Set(["evaluating"]))) return;
      this._setTaskState(task, "running");
      round.action = "running";
      log.info("worker re-prompted", { workspaceId, round: task.currentRound });
      void this._logTaskEvent(workspace, "worker-reprompted", "Checks failed, Worker re-prompted with failure details");
    }
  } else {
    // All checks passed — invoke judge (still within the current round;
    // currentRound only advances when the judge says "continue").
    round.action = "judge-requested";

    const judgeSetupStart = Date.now();

    // Krok 5 — don't clear blindly. A verdict file still on disk here was
    // never consumed (a judge wrote it but it wasn't read — e.g. during a
    // pause). Krok 3's resume reconcile handles the common case proactively;
    // as a backstop, log the discarded verdict's reason so an hour of judge
    // work doesn't vanish silently (incident A step 6).
    const staleVerdict = await readVerdict(workspace.cwd, task.taskId, log);
    if (!refresh(new Set(["evaluating"]))) return;
    round.action = "judge-requested";
    if (staleVerdict.reason !== "Judge did not produce a verdict file.") {
      log.warn("evaluateWorkerBody: discarding unconsumed verdict before fresh judge run", {
        workspaceId,
        verdict: staleVerdict.verdict,
      });
      void this._logTaskEvent(
        workspace,
        "verdict-discarded",
        `Discarded an unconsumed judge verdict (${staleVerdict.verdict}): ${staleVerdict.reason || ""}`,
      );
    }
    // Clear old verdict and nudge flag for fresh judge evaluation
    await clearVerdict(workspace.cwd, task.taskId);
    if (!refresh(new Set(["evaluating"]))) return;
    task.judgeNudged = false;

    // Gather git context so the judge can see actual repo changes
    const gitContext = await getGitContext(workspace.cwd, { execCommand, log });
    if (!refresh(new Set(["evaluating"]))) return;
    const gitContextMs = Date.now() - judgeSetupStart;

    const judgeSessionId = `${workspaceId}:${task.judgePanelId}`;
    const useWorkerFile = await this._ensureFormatFlag(task, workspace);
    if (!refresh(new Set(["evaluating"]))) return;
    task.useWorkerFile ??= useWorkerFile;
    const judgePrompt = await buildJudgePrompt(task, round, gitContext, workspace.cwd);
    if (!refresh(new Set(["evaluating"]))) return;
    if (
      shouldUseProgrammaticCopilotJudge(task.judgeProviderConfig, process.platform, workspace.sandboxEnabled === true)
    ) {
      this._setTaskState(task, "judge-evaluating");
      this._programmaticJudges.add(workspaceId);
      this._broadcastState!();
      void this._logTaskEvent(
        workspace,
        "judge-requested",
        `All checks passed. Running Copilot judge in programmatic mode on Windows (git: ${gitContextMs}ms)`,
      );
      const judgeResult = await this._runProgrammaticCopilotJudge(workspace, judgePrompt);
      if (!refresh(new Set(["judge-evaluating"]))) return;
      const totalJudgeMs = Date.now() - judgeSetupStart;
      const judgeSummaryTail = tailLines(judgeResult.stderr || judgeResult.stdout, MAX_OUTPUT_TAIL);
      if (judgeResult.exitCode !== 0) {
        log.warn("programmatic Copilot judge exited non-zero", {
          workspaceId,
          exitCode: judgeResult.exitCode,
          stderr: judgeSummaryTail,
        });
      } else {
        log.info("programmatic Copilot judge completed", { workspaceId, round: task.currentRound, totalJudgeMs });
      }
      void this._logTaskEvent(
        workspace,
        "judge-programmatic-finished",
        `Copilot judge finished in programmatic mode (${totalJudgeMs}ms, exit ${judgeResult.exitCode})${
          judgeResult.exitCode !== 0 && judgeSummaryTail ? ` — ${judgeSummaryTail}` : ""
        }`,
      );
      task.judgeNudged = true;
      await this._handleJudgeVerdict(workspace, "programmatic");
      return;
    }

    // Clear judge context for independent evaluation, then inject prompt
    if (!(await this._clearSessionContext(judgeSessionId, workspace))) return;
    if (!refresh(new Set(["evaluating"]))) return;
    if (!(await this._injectPrompt(judgeSessionId, judgePrompt, workspace))) return;
    if (!refresh(new Set(["evaluating"]))) return;
    round.action = "judge-requested";
    const totalSetupMs = Date.now() - judgeSetupStart;
    this._setTaskState(task, "judge-evaluating");
    log.info("judge evaluation requested", { workspaceId, round: task.currentRound, gitContextMs, totalSetupMs });
    void this._logTaskEvent(
      workspace,
      "judge-requested",
      `All checks passed. Judge prompt injected (git: ${gitContextMs}ms, total setup: ${totalSetupMs}ms)`,
    );
  }

  this._broadcastState!();
}

// ---------------------------------------------------------------------------
// Judge verdict handling
// ---------------------------------------------------------------------------

export async function _handleJudgeVerdict(
  this: AgentTaskRunner,
  initialWorkspace: TaskWorkspaceState,
  source = "manual",
  operation?: TaskOperationContext,
): Promise<void> {
  let workspace = initialWorkspace;
  let task = workspace.task;
  const workspaceId = workspace.id;
  const taskId = task.taskId;
  const currentRound = task.currentRound;
  const taskOperation = operation ?? this._captureTaskOperation(workspace, `judge-verdict:${source}`, { round: true });
  const initial = this._currentTaskOperation(taskOperation, new Set(["judge-evaluating"]));
  if (!initial) return;
  workspace = initial;
  task = workspace.task;
  const generation = this._standardTaskRunGeneration.get(workspaceId) ?? 0;
  const judgeSessionId = `${workspaceId}:${task.judgePanelId}`;
  // Krok 2 — an idle_prompt Notification (Claude's 60s "waiting for input")
  // is NOT proof the turn ended: our prompt may just be sitting unsubmitted in
  // the composer. Treat it as "keep waiting", never as a turn boundary.
  const isIdlePromptOnly = source.includes("idle_prompt") || source.includes("notification");
  const activeVerdict = this._handlingStandardVerdict.get(workspaceId);
  if (activeVerdict) {
    if (activeVerdict.idleOnly && !isIdlePromptOnly) this._pendingStandardVerdict.set(workspaceId, source);
    return;
  }
  this._handlingStandardVerdict.set(workspaceId, { owner: taskOperation.id, idleOnly: isIdlePromptOnly });

  try {
    const verdict = await readVerdict(workspace.cwd, task.taskId, log);
    if (!this._currentTaskOperation(taskOperation, new Set(["judge-evaluating"]))) return;
    let current = this._getCurrentStandardTask(
      workspaceId,
      taskId,
      currentRound,
      generation,
      new Set(["judge-evaluating"]),
      taskOperation,
    );
    if (!current) return;
    const verdictMissing = verdict.reason === "Judge did not produce a verdict file.";

    if (verdictMissing) {
      // Krok 9c — under a judge rate-limit hold, the judge can't act until the
      // window resets; wait for the scheduled resume rather than nudging or
      // giving up. (An existing verdict is handled below, regardless of hold.)
      const judgeHold = this._judgeRateLimitedUntil.get(workspaceId);
      if (judgeHold && judgeHold > Date.now()) {
        log.info("judge verdict missing under rate-limit hold — waiting for resume", { workspaceId });
        return;
      }
      // Don't escalate on a mere idle_prompt — wait for a real Stop. Krok 1's
      // verified submit usually fixes the lost-Enter case the nudge targeted.
      if (isIdlePromptOnly) {
        log.info("judge verdict missing on idle_prompt — waiting for a real Stop", { workspaceId, source });
        return;
      }

      // First real idle without a verdict: nudge once. LLMs sometimes print
      // the verdict as text instead of writing the file. An idle after the
      // user talked to the Judge may answer THEM, not the evaluation — it
      // must not spend the nudge (and then the task) on their Q&A.
      const userInterjected = this._userInterjected(judgeSessionId);
      if (!current.task.judgeNudged || userInterjected) {
        if (current.task.judgeNudged) {
          log.info("judge verdict missing after the user's own turn — reminding the Judge again", {
            workspaceId,
            source,
            ...this._politeLogContext(judgeSessionId),
          });
        }
        current.task.judgeNudged = true;
        const dir = taskDirRel(task.taskId);
        // Krok 10 — the example shows "continue", not "complete": a fresh judge
        // with no context tends to copy the example verbatim, and "bias toward
        // continue" (JUDGE_PROMPT.md) means an unsure judge must NOT
        // rubber-stamp unevaluated work as complete.
        const nudge = `You MUST write your verdict to ${dir}/${VERDICT_FILE} as a JSON file now. Use the Write tool or cat/heredoc. Example:\n\n{"verdict": "continue", "reason": "Describe what still needs work."}\n\nWrite the file now.`;
        log.info("judge verdict file missing, sending nudge", { workspaceId });
        void this._logTaskEvent(workspace, "judge-nudged", "Verdict file missing — reminded Judge to write it");
        current = this._getCurrentStandardTask(
          workspaceId,
          taskId,
          currentRound,
          generation,
          new Set(["judge-evaluating"]),
          taskOperation,
        );
        if (!current) return;
        if (!(await this._injectPrompt(judgeSessionId, nudge, current))) return;
        current = this._getCurrentStandardTask(
          workspaceId,
          taskId,
          currentRound,
          generation,
          new Set(["judge-evaluating"]),
          taskOperation,
        );
        if (!current) return;
        this._broadcastState!();
        return; // Wait for next judge idle — will re-enter _handleJudgeVerdict
      }

      // Already nudged. Before giving up, check the judge isn't provably still
      // working (subagents running, output in the last 30s). "Judge idle" ≠
      // "judge done" — a premature pause here is incident A.
      if (this._isSessionBusy?.(judgeSessionId)) {
        log.info("judge verdict still missing but judge is busy — waiting", { workspaceId, source });
        return;
      }

      // Nudged + a real Stop + not busy + still no verdict → give up.
      log.warn("judge verdict file missing after nudge", { workspaceId, round: current.task.currentRound });
      current.task.pausedFromState = "judge-evaluating"; // Krok 4 — resume reads the verdict
      this._setTaskState(current.task, "paused");
      void this._logTaskEvent(
        current,
        "judge-give-up",
        "Judge produced no verdict after nudge + Stop (not busy) — pausing.",
      ); // Krok 2/7
      this._broadcastState!();
      this._raiseTaskAlert(current, "failed", "Judge did not produce a verdict file");
      return;
    }

    // A real verdict supersedes any judge rate-limit hold (incident C). The
    // judge cycle succeeded → reset its per-role retry counter too.
    this._judgeRateLimitedUntil.delete(workspaceId);
    this._clearRateLimitResumeTimer(workspaceId, "judge");
    this._rateLimitCtx.delete(this._rlKey(workspaceId, "judge"));

    log.info("judge verdict", { workspaceId, verdict: verdict.verdict, reason: verdict.reason });
    void this._logTaskEvent(workspace, "judge-verdict", `Verdict: ${verdict.verdict}. ${verdict.reason || ""}`);

    // Bail out if user paused/reset while reading verdict.
    current = this._getCurrentStandardTask(
      workspaceId,
      taskId,
      currentRound,
      generation,
      new Set(["judge-evaluating"]),
      taskOperation,
    );
    if (!current) return;
    const liveTask = current.task;
    const liveWorkspace = current;

    const rounds = liveTask.rounds as unknown as TaskRound[];
    const lastRound = rounds[rounds.length - 1];
    if (lastRound) {
      lastRound.judgeVerdict = verdict.verdict;
      lastRound.judgeReason = verdict.reason || "";
    }

    if (verdict.verdict === "complete") {
      liveTask.verifiedHead = liveTask.verificationHead;
      this._setTaskState(liveTask, "completed");
      if (lastRound) lastRound.action = "completed";
      log.info("task completed by judge verdict", { workspaceId, rounds: task.currentRound });
      void this._logTaskEvent(liveWorkspace, "task-completed", verdict.reason || "Judge approved");
      this._raiseTaskAlert(liveWorkspace, "completed", verdict.reason ? `Judge: ${verdict.reason}` : undefined);
      // Tell the Worker to stop — otherwise Claude Code continues autonomously
      this._notifyWorkerTaskEnded(liveWorkspace, "completed");
    } else {
      // "continue" — re-prompt worker with judge feedback
      // Preserve judge instructions for shower mode (survives session restart)
      if (verdict.reason) {
        liveTask.lastJudgeInstructions = verdict.reason;
        log.debug("stored judge instructions for potential shower", {
          workspaceId,
          reasonLength: verdict.reason.length,
        });
      }

      if (liveTask.currentRound >= liveTask.maxRounds) {
        this._setTaskState(liveTask, "failed");
        if (lastRound) lastRound.action = "failed";
        log.info("task failed: max rounds after judge", { workspaceId, rounds: task.currentRound });
        void this._logTaskEvent(liveWorkspace, "task-failed", `Max rounds after judge. ${verdict.reason || ""}`);
        this._raiseTaskAlert(liveWorkspace, "failed", `Max rounds reached. Judge: ${verdict.reason || "incomplete"}`);
        this._notifyWorkerTaskEnded(liveWorkspace, "failed");
      } else {
        // Judge sent the worker back — this starts a new round. The worker
        // removed WORK_LOCK at the end of the previous round (that's how it
        // signaled completion), so put it back BEFORE injecting the prompt.
        // Otherwise the worker reads an absent lock and mistakes the next
        // round for "task already done", refusing to do further work.
        await this._recreateWorkLock(current, "judgeVerdict-continue");
        current = this._getCurrentStandardTask(
          workspaceId,
          taskId,
          currentRound,
          generation,
          new Set(["judge-evaluating"]),
          taskOperation,
        );
        if (!current) return;

        const useWorkerFile = await this._ensureFormatFlag(current.task, current);
        current = this._getCurrentStandardTask(
          workspaceId,
          taskId,
          currentRound,
          generation,
          new Set(["judge-evaluating"]),
          taskOperation,
        );
        if (!current) return;
        current.task.useWorkerFile ??= useWorkerFile;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const prompt = buildJudgeFeedbackPrompt(current.task, verdict as any);
        const workerSessionId = `${workspaceId}:${task.workerPanelId}`;
        // Clear worker context before each new round so the agent starts fresh
        // without accumulating stale context from prior rounds.
        try {
          if (!(await this._clearSessionContext(workerSessionId, current))) return;
          current = this._getCurrentStandardTask(
            workspaceId,
            taskId,
            currentRound,
            generation,
            new Set(["judge-evaluating"]),
            taskOperation,
          );
          if (!current) return;
        } catch (err: unknown) {
          log.warn("worker context clear before new round failed (proceeding)", {
            workspaceId,
            err: (err as Error)?.message,
          });
        }
        current = this._getCurrentStandardTask(
          workspaceId,
          taskId,
          currentRound,
          generation,
          new Set(["judge-evaluating"]),
          taskOperation,
        );
        if (!current) return;
        if (!(await this._injectPrompt(workerSessionId, prompt, current))) return;
        current = this._getCurrentStandardTask(
          workspaceId,
          taskId,
          currentRound,
          generation,
          new Set(["judge-evaluating"]),
          taskOperation,
        );
        if (!current) return;
        this._setTaskState(current.task, "running");
        const currentLastRound = (current.task.rounds as unknown as TaskRound[]).at(-1);
        if (currentLastRound) currentLastRound.action = "re-prompted";
        current.task.currentRound += 1;
        this._ensureRunningRound(current.task);
        log.info("worker re-prompted with judge feedback", { workspaceId, round: current.task.currentRound });
        void this._logTaskEvent(
          current,
          "worker-reprompted",
          `Judge feedback: ${verdict.reason || "continue working"}`,
        );
      }
    }

    this._broadcastState!();
  } catch (err: unknown) {
    log.error("handleJudgeVerdict failed", { workspaceId, err: (err as Error)?.message });
    const current = this._getCurrentStandardTask(
      workspaceId,
      taskId,
      currentRound,
      generation,
      new Set(["judge-evaluating"]),
      taskOperation,
    );
    if (!current) return;
    // Krok 4 — resume should re-read the verdict, so record judge-evaluating.
    current.task.pausedFromState = "judge-evaluating";
    this._setTaskState(current.task, "paused");
    void this._logTaskEvent(current, "judge-error", `Verdict handling failed: ${(err as Error)?.message || "unknown"}`);
    this._broadcastState!();
  } finally {
    if (this._handlingStandardVerdict.get(workspaceId)?.owner === taskOperation.id) {
      this._handlingStandardVerdict.delete(workspaceId);
      const pending = this._pendingStandardVerdict.get(workspaceId);
      this._pendingStandardVerdict.delete(workspaceId);
      // Asked only when a signal was queued — this pass usually just moved
      // the task on itself (judge-evaluating → running, next round). This
      // pass held the verdict guard throughout, so a task that advanced was
      // advanced by it, and the queued signal is moot.
      const current = pending
        ? this._currentTaskOperation(taskOperation, new Set(["judge-evaluating"]), {
            expectedRefusal: { reason: "verdict-pass-advanced-task", checks: TASK_ADVANCED_CHECKS },
          })
        : null;
      if (pending && current) {
        void this._handleJudgeVerdict(current, pending).catch((err: unknown) => {
          log.error("queued judge verdict handling failed", { workspaceId, err: (err as Error)?.message });
        });
      }
    }
  }
}

export async function _runProgrammaticCopilotJudge(
  this: AgentTaskRunner,
  workspace: TaskWorkspaceState,
  prompt: string,
): Promise<ExecResult> {
  const task = workspace.task;
  if (workspace.sandboxEnabled === true) {
    log.error("refused to run the programmatic Copilot judge outside the sandbox", { workspaceId: workspace.id });
    return {
      exitCode: -1,
      stdout: "",
      stderr: "This workspace works in isolation; the programmatic judge would run outside it.",
    };
  }
  const operation = this._captureTaskOperation(workspace, "programmatic-copilot-judge", { round: true });
  const promptPath = path.join(taskDir(workspace.cwd, task.taskId), COPILOT_PROGRAMMATIC_JUDGE_PROMPT_FILE);
  await writeFile(promptPath, prompt, "utf8");
  const fresh = this._currentTaskOperation(operation, new Set(["judge-evaluating"]));
  if (!fresh) return { exitCode: -1, stdout: "", stderr: "" };
  const command = buildProgrammaticCopilotJudgeCommand({
    promptPath,
    cwd: fresh.cwd,
    model: fresh.task.judgeProviderConfig?.model,
  });
  log.info("running programmatic Copilot judge", {
    workspaceId: fresh.id,
    taskId: fresh.task.taskId,
    promptPath: COPILOT_PROGRAMMATIC_JUDGE_PROMPT_FILE,
    model: fresh.task.judgeProviderConfig?.model || "",
  });
  return execCommand(command, fresh.cwd, COPILOT_PROGRAMMATIC_JUDGE_TIMEOUT_MS);
}

/**
 * Remove task files for a workspace. Called when a task workspace is deleted.
 */
export async function cleanupTaskFiles(this: AgentTaskRunner, cwd: string, taskId: string): Promise<void> {
  await cleanupTaskFilesImpl(cwd, taskId, log);
}

// ---------------------------------------------------------------------------
// Shower mode — periodic worker context refresh
// ---------------------------------------------------------------------------

/**
 * Check if the worker is due for a shower (context refresh).
 * Returns true when enough rounds have elapsed since last shower.
 */
export function _shouldShower(this: AgentTaskRunner, task: RuntimeTaskState): boolean {
  const interval = task.showerInterval ?? DEFAULT_SHOWER_INTERVAL;
  if (interval <= 0) return false; // Disabled
  const roundsSinceShower = task.currentRound - (task.lastShowerRound || 0);
  return roundsSinceShower >= interval;
}
