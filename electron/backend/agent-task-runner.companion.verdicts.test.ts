import path from "node:path";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { AgentTaskRunner, sessionIdFor } from "./agent-task-runner.js";
import { readVerificationRecord } from "./agent-task-files.js";
import {
  CONTEXT_FILE,
  HANDOFF_FILE,
  promptFileFor,
  TASK_FILE,
  VERDICT_FILE,
  VERIFICATION_FILE,
  WORK_LOCK_FILE,
  taskDir,
} from "./agent-task-utils.js";
import {
  waitFor,
  reachRunningRoundTwo,
  writePrimaryRecord,
  setupAttached,
  readInjectedText,
  cleanup,
  readLastPrompt,
} from "../../test/helpers/agent-task-runner.companion-harness.js";

// A nudge is not delivered when `judgeNudged` flips — #injectPrompt resolves
// only after the trailing Enter, submitDelayMs later, and the verdict handler
// holds its re-entrancy guard until then. A real follow-up idle for a session
// can only arrive after delivery (it IS the agent's next turn), so tests firing
// one synthetically have to wait for the same thing.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function waitForDelivery(deps: any, sessionId: string): Promise<void> {
  await waitFor(() => {
    const last = deps.written[deps.written.length - 1];
    return last?.sessionId === sessionId && last?.data === "\r";
  });
}

// A real round-2 VERIFICATION.md the runner has actually read, then a
// round-review evaluation in flight. This is the ONLY state a reviewer/critic
// "complete" can be accepted from: the runtime completion floor checks the
// verdict's recordStatus claim against the record the runner itself handed to
// the evaluation, so a baseline (handed nothing) can never sign off.
const FRESH_VERIFICATION_ROUND_2 =
  "# Verification\n\nEvaluation target: 2\nRecorded at: now\n\n## Commands\n\n### V-1\nCommand: `npm test`\nResult: PASS\nExit code: 0\n";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function reachRoundReviewWithEvidence(): Promise<any> {
  const setup = await reachRunningRoundTwo();
  const { tmp, runner, companionWorkspace } = setup;
  const dir = taskDir(tmp, companionWorkspace.task.taskId);
  await writePrimaryRecord(dir, FRESH_VERIFICATION_ROUND_2);
  await fs.rm(path.join(dir, WORK_LOCK_FILE), { force: true });
  runner.onAgentIdle(sessionIdFor(companionWorkspace, "worker"), "test");
  await waitFor(
    () =>
      companionWorkspace.task.state === "judge-evaluating" && companionWorkspace.task.companionPhase === "round-review",
  );
  return setup;
}

describe("AgentTaskRunner — attached mode (Companion loop)", () => {
  describe("companion verdict handling", () => {
    async function startBaseline(overrides: Record<string, unknown> = {}) {
      const setup = await setupAttached(overrides);
      const { tmp, runner, companionWorkspace } = setup;
      const dir = taskDir(tmp, companionWorkspace.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      const ctx =
        "# Objective\nX\n\n# Confirmed requirements\nX\n\n# Acceptance criteria\nX\n\n# Constraints\nX\n\n# Decisions already made\nX\n\n# Explicit non-goals\nX\n\n# Open questions or ambiguities\nX\n";
      const handoff =
        "# Current state\nX\n\n# Work already completed\nX\n\n# Work in progress\nX\n\n# Files and commits touched\nX\n\n# Verification already run\nX\n\n# External or destructive side effects already performed\nX\n\n# Known blockers\nX\n\n# Recommended next step\nX\n";
      await fs.writeFile(path.join(dir, CONTEXT_FILE), ctx, "utf8");
      await fs.writeFile(path.join(dir, HANDOFF_FILE), handoff, "utf8");
      companionWorkspace.task.state = "brief-ready";
      await runner.startTask(companionWorkspace.id);
      return setup;
    }

    // A verdict only counts as the answer to the evaluation in flight if it
    // echoes the evaluationAttempt the runner handed out — phase+round repeat
    // within a round, so that number is the actual identity. Stamped from live
    // task state here; a test that wants a deliberately stale verdict passes
    // its own evaluationAttempt.
    function writeVerdict(dir: string, task: Record<string, unknown>, verdict: Record<string, unknown>) {
      const body =
        "evaluationAttempt" in verdict ? verdict : { ...verdict, evaluationAttempt: task.companionEvaluationAttempt };
      return fs.writeFile(path.join(dir, VERDICT_FILE), JSON.stringify(body), "utf8");
    }

    const baseReviewerVerdict = {
      schemaVersion: 1,
      role: "reviewer",
      phase: "baseline",
      round: 1,
      verificationReview: { recordStatus: "not-required", evidenceReviewed: [], workerActionsRequired: [] },
      roleAnalysis: {
        type: "reviewer",
        requirementAudit: [{ requirement: "R1", status: "verified", evidence: ["file.ts:1"] }],
      },
      advisories: [],
    };

    // A "complete" the runner can actually back: round-review over a
    // VERIFICATION.md the runner itself read as fresh.
    const completeRoundTwoVerdict = {
      ...baseReviewerVerdict,
      phase: "round-review",
      round: 2,
      verificationReview: { recordStatus: "fresh", evidenceReviewed: ["npm test"], workerActionsRequired: [] },
      verdict: "complete",
      reason: "All good.",
      blockingFindings: [],
      questions: [],
    };

    // Completion floor, runtime half. The schema only constrains what the
    // Companion CLAIMS in verificationReview.recordStatus — at baseline the
    // runner hands it no record at all, so "fresh" there is pure assertion and
    // the task used to complete on it.
    describe("completion floor — claimed evidence is checked against what the runner provided", () => {
      test("a baseline reviewer 'complete' claiming fresh evidence does not complete the task", async () => {
        const { tmp, source, runner, deps, companionWorkspace } = await startBaseline();
        try {
          const dir = taskDir(tmp, companionWorkspace.task.taskId);
          await writeVerdict(dir, companionWorkspace.task, {
            ...baseReviewerVerdict,
            verificationReview: { recordStatus: "fresh", evidenceReviewed: ["npm test"], workerActionsRequired: [] },
            verdict: "complete",
            reason: "All good.",
            blockingFindings: [],
            questions: [],
          });

          const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
          runner.onAgentIdle(judgeSessionId, "test");
          await waitFor(() => companionWorkspace.task.state === "running");

          expect(companionWorkspace.task.state).not.toBe("completed");
          // Not a review finding: the round is not consumed and WORK_LOCK is
          // back, with a template tagged for the round we stayed in.
          expect(companionWorkspace.task.currentRound).toBe(1);
          await expect(fs.access(path.join(dir, WORK_LOCK_FILE))).resolves.toBeUndefined();
          expect(await fs.readFile(path.join(dir, VERIFICATION_FILE), "utf8")).toContain("Evaluation target: 1");

          const sourceSessionId = `${source.id}:${source.panels[0].id}`;
          const injected = await readInjectedText(deps, sourceSessionId, tmp, companionWorkspace.task.taskId);
          expect(injected).toContain(VERIFICATION_FILE);
          expect(injected).toContain("Evaluation target: 1");
        } finally {
          await cleanup(tmp);
        }
      });

      test("the Primary's record then lets the very same 'complete' through on round-review", async () => {
        const { tmp, runner, companionWorkspace } = await reachRoundReviewWithEvidence();
        try {
          const dir = taskDir(tmp, companionWorkspace.task.taskId);
          expect(companionWorkspace.task.companionEvidence?.status).toBe("fresh");
          await writeVerdict(dir, companionWorkspace.task, completeRoundTwoVerdict);
          runner.onAgentIdle(sessionIdFor(companionWorkspace, "judge"), "test");
          await waitFor(() => companionWorkspace.task.state === "completed");
        } finally {
          await cleanup(tmp);
        }
      });

      test("planner is exempt — it completes over the plan document with no record at all", async () => {
        const { tmp, runner, companionWorkspace } = await startBaseline({ role: "planner" });
        try {
          const dir = taskDir(tmp, companionWorkspace.task.taskId);
          await writeVerdict(dir, companionWorkspace.task, {
            schemaVersion: 1,
            role: "planner",
            phase: "baseline",
            round: 1,
            verdict: "complete",
            reason: "The plan is implementable.",
            verificationReview: { recordStatus: "not-required", evidenceReviewed: [], workerActionsRequired: [] },
            roleAnalysis: {
              type: "planner",
              planDocument: "plan.md",
              problemFrame: "x",
              userBenefitAssessment: "x",
              assumptions: [],
              decisions: [],
              coverageAudit: [{ area: "scope", status: "complete", evidence: "x" }],
              openQuestions: [],
            },
            blockingFindings: [],
            advisories: [],
            questions: [],
          });

          runner.onAgentIdle(sessionIdFor(companionWorkspace, "judge"), "test");
          await waitFor(() => companionWorkspace.task.state === "completed");
        } finally {
          await cleanup(tmp);
        }
      });
    });

    test("complete verdict marks the task completed and never sends a stop signal to Primary", async () => {
      const { tmp, source, runner, deps, companionWorkspace } = await reachRoundReviewWithEvidence();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await writeVerdict(dir, companionWorkspace.task, completeRoundTwoVerdict);

        const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
        runner.onAgentIdle(judgeSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "completed");

        const sourceSessionId = `${source.id}:${source.panels[0].id}`;
        // No Ctrl+C / "task has ended" message ever gets sent to the
        // externally-owned Primary — that would be an unwanted intrusion.
        expect(
          deps.written.some(
            (w: { sessionId: string; data: string }) => w.sessionId === sourceSessionId && w.data === "\x03",
          ),
        ).toBe(false);
      } finally {
        await cleanup(tmp);
      }
    });

    // Judge round-4 finding (item 69): the Dashboard "Send back" control had
    // no attached branch and injected the standard buildUserFeedbackPrompt
    // (Worker/judge vocabulary, no VERIFICATION.md mention) into the
    // externally-owned Primary.
    test("rejectTaskVerdict on a completed attached task sends companion-aware feedback to the Primary", async () => {
      const { tmp, source, runner, deps, companionWorkspace } = await reachRoundReviewWithEvidence();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await writeVerdict(dir, companionWorkspace.task, completeRoundTwoVerdict);

        const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
        runner.onAgentIdle(judgeSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "completed");

        const roundBefore = companionWorkspace.task.currentRound;
        const ok = await runner.rejectTaskVerdict(companionWorkspace.id, "The retry logic still isn't idempotent.");
        expect(ok).toBe(true);
        expect(companionWorkspace.task.state).toBe("running");
        expect(companionWorkspace.task.currentRound).toBe(roundBefore + 1);

        const sourceSessionId = `${source.id}:${source.panels[0].id}`;
        const injected = await readInjectedText(deps, sourceSessionId, tmp, companionWorkspace.task.taskId);
        expect(injected).toContain("The retry logic still isn't idempotent.");
        expect(injected).toContain("Reviewer companion");
        expect(injected).toContain(VERIFICATION_FILE);
        expect(injected).not.toContain("Worker");
      } finally {
        await cleanup(tmp);
      }
    });

    // Send back mutates round bookkeeping (round number, max-round ceiling, a
    // fresh chip, the stored instructions) BEFORE it can know the injection
    // reached the Primary — the prompt quotes "Round N/M". A failed delivery
    // used to restore only `state`, so the round stayed consumed and the retry
    // skipped one.
    test("a failed Send back leaves the verdict exactly as it stood, and the retry consumes only one round", async () => {
      const { tmp, runner, deps, companionWorkspace } = await reachRoundReviewWithEvidence();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await writeVerdict(dir, companionWorkspace.task, completeRoundTwoVerdict);
        runner.onAgentIdle(sessionIdFor(companionWorkspace, "judge"), "test");
        await waitFor(() => companionWorkspace.task.state === "completed");

        const task = companionWorkspace.task;
        const before = {
          round: task.currentRound,
          maxRounds: task.maxRounds,
          instructions: task.lastJudgeInstructions,
          finishedAt: task.finishedAt,
          feedbackAt: task.companionLastFeedbackAt,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          chips: (task.rounds as any[]).length,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          lastChipAction: (task.rounds as any[])[(task.rounds as any[]).length - 1].action,
        };

        deps.writeToSession.mockImplementationOnce(() => {
          throw new Error("PTY is gone");
        });
        expect(await runner.rejectTaskVerdict(companionWorkspace.id, "Retry logic still isn't idempotent.")).toBe(
          false,
        );

        expect(task.state).toBe("completed");
        expect(task.currentRound).toBe(before.round);
        expect(task.maxRounds).toBe(before.maxRounds);
        expect(task.lastJudgeInstructions).toBe(before.instructions);
        expect(task.finishedAt).toBe(before.finishedAt);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((task.rounds as any[]).length).toBe(before.chips);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((task.rounds as any[])[before.chips - 1].action).toBe(before.lastChipAction);
        // The round-2 evidence the completion was signed off against is still
        // there — a send-back that never landed must not blank it with a
        // template for a round the Primary was never asked to work on.
        expect(await fs.readFile(path.join(dir, VERIFICATION_FILE), "utf8")).toContain("npm test");
        expect(task.companionLastFeedbackAt).toBe(before.feedbackAt);

        // Retrying goes through and advances exactly one round.
        expect(await runner.rejectTaskVerdict(companionWorkspace.id, "Retry logic still isn't idempotent.")).toBe(true);
        expect(task.state).toBe("running");
        expect(task.currentRound).toBe(before.round + 1);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((task.rounds as any[]).length).toBe(before.chips + 1);
      } finally {
        await cleanup(tmp);
      }
    });

    // Send back re-opens a round exactly like a companion "continue" does, so
    // it owes Primary the same two artifacts — without them the next
    // round-review gates on a record still tagged for the round the user just
    // re-opened, and burns a nudge cycle before any review happens.
    test("Send back on an attached task hands Primary a VERIFICATION.md template for the new round and a fresh freshness baseline", async () => {
      const { tmp, runner, companionWorkspace } = await reachRoundReviewWithEvidence();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await writeVerdict(dir, companionWorkspace.task, completeRoundTwoVerdict);
        runner.onAgentIdle(sessionIdFor(companionWorkspace, "judge"), "test");
        await waitFor(() => companionWorkspace.task.state === "completed");
        const feedbackBefore = companionWorkspace.task.companionLastFeedbackAt;

        expect(await runner.rejectTaskVerdict(companionWorkspace.id, "Add the missing rollback test.")).toBe(true);
        expect(companionWorkspace.task.currentRound).toBe(3);

        const verification = await fs.readFile(path.join(dir, VERIFICATION_FILE), "utf8");
        expect(verification).toContain("Evaluation target: 3");
        expect(companionWorkspace.task.companionLastFeedbackAt).not.toBe(feedbackBefore);

        // The template itself must not pass as round 3's evidence — asserted on
        // the reader's actual verdict, not on the timestamps it derives it from.
        const templateOnly = await readVerificationRecord(tmp, companionWorkspace.task.taskId, {
          expectedRound: 3,
          sinceIso: companionWorkspace.task.companionLastFeedbackAt,
        });
        expect(templateOnly.status).not.toBe("fresh");

        // What Primary writes over it afterwards does.
        await writePrimaryRecord(
          dir,
          "# Verification\n\nEvaluation target: 3\nRecorded at: now\n\n## Commands\n\n### V-1\nCommand: `npm test`\nResult: PASS\nExit code: 0\n",
        );
        const realRecord = await readVerificationRecord(tmp, companionWorkspace.task.taskId, {
          expectedRound: 3,
          sinceIso: companionWorkspace.task.companionLastFeedbackAt,
        });
        expect(realRecord.status).toBe("fresh");
      } finally {
        await cleanup(tmp);
      }
    });

    // The template overwrites whatever record is on disk, so it has to be there
    // before the Primary can start writing the next one — a template landing
    // behind the prompt would silently erase the record it just asked for.
    test("Send back stages the VERIFICATION.md template BEFORE the prompt reaches the Primary", async () => {
      const { tmp, runner, deps, companionWorkspace } = await reachRoundReviewWithEvidence();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await writeVerdict(dir, companionWorkspace.task, completeRoundTwoVerdict);
        runner.onAgentIdle(sessionIdFor(companionWorkspace, "judge"), "test");
        await waitFor(() => companionWorkspace.task.state === "completed");

        let verificationAtInjection = "";
        const passthrough = deps.writeToSession.getMockImplementation();
        deps.writeToSession.mockImplementationOnce((sessionId: string, data: string) => {
          verificationAtInjection = readFileSync(path.join(dir, VERIFICATION_FILE), "utf8");
          return passthrough?.(sessionId, data);
        });

        expect(await runner.rejectTaskVerdict(companionWorkspace.id, "Add the missing rollback test.")).toBe(true);
        expect(verificationAtInjection).toContain("Evaluation target: 3");
      } finally {
        await cleanup(tmp);
      }
    });

    // The dialog leaves its "Send back" button live for the whole request, so a
    // double click delivers two calls in the same tick. The reopenable-state
    // check does not serialize them — `state` only flips to "running" after the
    // work-lock recreate awaits — so both used to start a round, both stage a
    // template, and a rollback of one could land on top of the other's
    // successfully delivered send.
    test("two concurrent Send backs open exactly one round and inject the Primary once", async () => {
      const { tmp, runner, deps, companionWorkspace } = await reachRoundReviewWithEvidence();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await writeVerdict(dir, companionWorkspace.task, completeRoundTwoVerdict);
        runner.onAgentIdle(sessionIdFor(companionWorkspace, "judge"), "test");
        await waitFor(() => companionWorkspace.task.state === "completed");

        const task = companionWorkspace.task;
        const roundBefore = task.currentRound;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const chipsBefore = (task.rounds as any[]).length;
        const sourceSessionId = sessionIdFor(companionWorkspace, "worker");
        // One trailing Enter per delivered injection.
        const submits = () =>
          deps.written.filter(
            (w: { sessionId: string; data: string }) => w.sessionId === sourceSessionId && w.data === "\r",
          ).length;
        const submitsBefore = submits();

        const results = await Promise.all([
          runner.rejectTaskVerdict(companionWorkspace.id, "Retry logic still isn't idempotent."),
          runner.rejectTaskVerdict(companionWorkspace.id, "Retry logic still isn't idempotent."),
        ]);

        expect(results.filter(Boolean)).toHaveLength(1);
        expect(task.state).toBe("running");
        expect(task.currentRound).toBe(roundBefore + 1);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((task.rounds as any[]).length).toBe(chipsBefore + 1);
        expect(submits() - submitsBefore).toBe(1);
        expect(await fs.readFile(path.join(dir, VERIFICATION_FILE), "utf8")).toContain("Evaluation target: 3");
      } finally {
        await cleanup(tmp);
      }
    });

    test("continue verdict recreates WORK_LOCK, writes a VERIFICATION.md template for the next round, and feeds back into the SAME external session", async () => {
      const { tmp, source, runner, deps, companionWorkspace } = await startBaseline();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await writeVerdict(dir, companionWorkspace.task, {
          ...baseReviewerVerdict,
          verdict: "continue",
          reason: "Missing tests.",
          blockingFindings: [
            {
              id: "REQ-1",
              title: "No tests",
              category: "tests",
              evidence: ["grep found nothing"],
              impact: "risk",
              requiredAction: "add tests",
            },
          ],
          questions: [],
        });

        const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
        runner.onAgentIdle(judgeSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "running");

        expect(companionWorkspace.task.currentRound).toBe(2);
        await expect(fs.access(path.join(dir, WORK_LOCK_FILE))).resolves.toBeUndefined();
        const verificationContent = await fs.readFile(path.join(dir, VERIFICATION_FILE), "utf8");
        expect(verificationContent).toContain("Evaluation target: 2");

        const sourceSessionId = `${source.id}:${source.panels[0].id}`;
        expect(deps.written.some((w: { sessionId: string }) => w.sessionId === sourceSessionId)).toBe(true);
        const promptContent = await readLastPrompt(tmp, companionWorkspace.task.taskId, "worker");
        expect(promptContent).toContain("REQUIRED BLOCKING FINDINGS");
        expect(promptContent).toContain("REQ-1");
      } finally {
        await cleanup(tmp);
      }
    });

    // Two idle signals for the same verdict (hook + OSC 133, or hook + the
    // watcher backstop) used to both pass the `state === "judge-evaluating"`
    // check, because the state only changes several awaits into the handler —
    // so the same round got injected into the Primary twice and the round
    // counter jumped by two.
    test("two idle signals over one continue verdict advance exactly one round and inject once", async () => {
      const { tmp, source, runner, deps, companionWorkspace } = await startBaseline();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await writeVerdict(dir, companionWorkspace.task, {
          ...baseReviewerVerdict,
          verdict: "continue",
          reason: "Missing tests.",
          blockingFindings: [
            {
              id: "REQ-1",
              title: "No tests",
              category: "tests",
              evidence: ["grep found nothing"],
              impact: "risk",
              requiredAction: "add tests",
            },
          ],
          questions: [],
        });

        const sourceSessionId = `${source.id}:${source.panels[0].id}`;
        const primaryPrompts = () =>
          deps.written.filter(
            (w: { sessionId: string; data: string }) => w.sessionId === sourceSessionId && w.data !== "\r",
          ).length;
        const injectedBefore = primaryPrompts();

        const judgeSessionId = sessionIdFor(companionWorkspace, "judge");
        runner.onAgentIdle(judgeSessionId, "test");
        runner.onAgentIdle(judgeSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "running");
        // Let a second handler, if one ever started, run to completion.
        await new Promise((r) => setTimeout(r, 50));

        expect(companionWorkspace.task.currentRound).toBe(2);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const chips = companionWorkspace.task.rounds as any[];
        expect(chips).toHaveLength(2);
        expect(primaryPrompts() - injectedBefore).toBe(1);
      } finally {
        await cleanup(tmp);
      }
    });

    test("continue verdict never sends /clear to the externally-owned Primary session (plan §8.6)", async () => {
      const { tmp, source, runner, deps, companionWorkspace } = await startBaseline();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await writeVerdict(dir, companionWorkspace.task, {
          ...baseReviewerVerdict,
          verdict: "continue",
          reason: "Missing tests.",
          blockingFindings: [
            {
              id: "REQ-1",
              title: "No tests",
              category: "tests",
              evidence: ["grep found nothing"],
              impact: "risk",
              requiredAction: "add tests",
            },
          ],
          questions: [],
        });

        const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
        runner.onAgentIdle(judgeSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "running");

        const sourceSessionId = `${source.id}:${source.panels[0].id}`;
        expect(
          deps.written.some(
            (w: { sessionId: string; data: string }) => w.sessionId === sourceSessionId && w.data === "/clear",
          ),
        ).toBe(false);
      } finally {
        await cleanup(tmp);
      }
    });

    test("a blocking finding ID seen in 3 rounds is flagged for the Dashboard's 'Pause and review' hint, without the runner changing the verdict (plan §4.15)", async () => {
      const { tmp, runner, companionWorkspace } = await startBaseline();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        const task = companionWorkspace.task;

        // Simulate two already-finished rounds that both saw the same
        // unresolved blocker, then let a real round-3 verdict (same ID) land.
        task.rounds = [
          {
            round: 1,
            startedAt: "",
            checks: [],
            judgeVerdict: "continue",
            judgeReason: "",
            action: "completed",
            companionFindingIds: ["REQ-1"],
          },
          {
            round: 2,
            startedAt: "",
            checks: [],
            judgeVerdict: "continue",
            judgeReason: "",
            action: "completed",
            companionFindingIds: ["REQ-1"],
          },
          { round: 3, startedAt: "", checks: [], judgeVerdict: null, judgeReason: "", action: "running" },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ] as any;
        task.currentRound = 3;
        task.companionPhase = "round-review";

        await writeVerdict(dir, companionWorkspace.task, {
          ...baseReviewerVerdict,
          phase: "round-review",
          round: 3,
          verdict: "continue",
          reason: "Still missing tests.",
          blockingFindings: [
            {
              id: "REQ-1",
              title: "No tests",
              category: "tests",
              evidence: ["still nothing"],
              impact: "risk",
              requiredAction: "add tests",
            },
          ],
          questions: [],
        });

        const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
        runner.onAgentIdle(judgeSessionId, "test");
        await waitFor(() => companionWorkspace.task.currentRound === 4);

        // Advisory hint only — the verdict itself is still "continue" as written.
        expect(companionWorkspace.task.repeatedBlockingFindingIds).toEqual(["REQ-1"]);
      } finally {
        await cleanup(tmp);
      }
    });

    test("needs-input verdict pauses at awaiting-user without consuming a round, and answerCompanionTask resumes the same round", async () => {
      const { tmp, source, runner, deps, companionWorkspace } = await startBaseline();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await writeVerdict(dir, companionWorkspace.task, {
          ...baseReviewerVerdict,
          verdict: "needs-input",
          reason: "Need a product decision.",
          blockingFindings: [],
          questions: [{ id: "Q-1", question: "Which option?", whyNeeded: "Two valid designs." }],
        });

        const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
        runner.onAgentIdle(judgeSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "awaiting-user");
        expect(companionWorkspace.task.currentRound).toBe(1);
        expect(companionWorkspace.task.pendingQuestions).toHaveLength(1);
        expect(deps.raiseAlert).toHaveBeenLastCalledWith(
          expect.objectContaining({
            kind: "question",
            urgency: "urgent",
            detail: "companion:awaiting-user",
            message: expect.stringContaining("Which option?"),
          }),
        );

        const ok = await runner.answerCompanionTask(companionWorkspace.id, ["Q-1"], "Go with option B.");
        expect(ok).toBe(true);
        expect(companionWorkspace.task.state).toBe("running");
        expect(companionWorkspace.task.currentRound).toBe(1); // same round, not consumed

        const taskMd = await fs.readFile(path.join(dir, TASK_FILE), "utf8");
        expect(taskMd).toContain("User clarification");
        expect(taskMd).toContain("Go with option B.");

        const sourceSessionId = `${source.id}:${source.panels[0].id}`;
        expect(deps.written.some((w: { sessionId: string }) => w.sessionId === sourceSessionId)).toBe(true);
        const promptContent = await readLastPrompt(tmp, companionWorkspace.task.taskId, "worker");
        expect(promptContent).toContain("Go with option B.");
      } finally {
        await cleanup(tmp);
      }
    });

    test("answering writes a VERIFICATION.md template for the SAME round and marks the round user-answered", async () => {
      const { tmp, runner, companionWorkspace } = await startBaseline();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await writeVerdict(dir, companionWorkspace.task, {
          ...baseReviewerVerdict,
          verdict: "needs-input",
          reason: "Need a product decision.",
          blockingFindings: [],
          questions: [{ id: "Q-1", question: "Which option?", whyNeeded: "Two valid designs." }],
        });
        const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
        runner.onAgentIdle(judgeSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "awaiting-user");

        expect(await runner.answerCompanionTask(companionWorkspace.id, ["Q-1"], "Go with option B.")).toBe(true);

        // The "continue" path hands Primary a template for round+1; the answer
        // path stays in the same round, so its template must say round 1 — or
        // the freshness gate rejects whatever Primary writes.
        const verification = await fs.readFile(path.join(dir, VERIFICATION_FILE), "utf8");
        expect(verification).toContain("Evaluation target: 1");
        const promptContent = await readLastPrompt(tmp, companionWorkspace.task.taskId, "worker");
        expect(promptContent).toContain("Evaluation target: 1");

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const rounds = companionWorkspace.task.rounds as any[];
        expect(rounds[rounds.length - 1].action).toBe("user-answered");
      } finally {
        await cleanup(tmp);
      }
    });

    // Answering resumes the round, and the Dashboard only renders questions in
    // "awaiting-user" — so a partial answer used to leave Q-2 pending with no
    // surface left to answer it on. It must be refused outright instead.
    test("a partial answer is refused; the round stays awaiting-user with every question intact", async () => {
      const { tmp, source, runner, deps, companionWorkspace } = await startBaseline();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await writeVerdict(dir, companionWorkspace.task, {
          ...baseReviewerVerdict,
          verdict: "needs-input",
          reason: "Two open decisions.",
          blockingFindings: [],
          questions: [
            { id: "Q-1", question: "Which option?", whyNeeded: "Two valid designs." },
            { id: "Q-2", question: "Which default?", whyNeeded: "Affects migration." },
          ],
        });
        const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
        runner.onAgentIdle(judgeSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "awaiting-user");
        expect(companionWorkspace.task.pendingQuestions).toHaveLength(2);

        const sourceSessionId = `${source.id}:${source.panels[0].id}`;
        const writesBefore = deps.written.filter((w: { sessionId: string }) => w.sessionId === sourceSessionId).length;

        expect(await runner.answerCompanionTask(companionWorkspace.id, ["Q-1"], "Go with option B.")).toBe(false);

        expect(companionWorkspace.task.state).toBe("awaiting-user");
        expect(companionWorkspace.task.pendingQuestions).toHaveLength(2);
        // Nothing reached the Primary and TASK.md was not touched.
        expect(deps.written.filter((w: { sessionId: string }) => w.sessionId === sourceSessionId).length).toBe(
          writesBefore,
        );
        const taskMd = await fs.readFile(path.join(dir, TASK_FILE), "utf8");
        expect(taskMd).not.toContain("User clarification");

        // Covering both IDs is accepted and clears the queue.
        expect(
          await runner.answerCompanionTask(companionWorkspace.id, ["Q-1", "Q-2"], "B, and keep the default."),
        ).toBe(true);
        expect(companionWorkspace.task.state).toBe("running");
        expect(companionWorkspace.task.pendingQuestions).toHaveLength(0);
      } finally {
        await cleanup(tmp);
      }
    });

    test("a failed answer injection leaves the question answerable instead of stranding awaiting-user", async () => {
      const { tmp, runner, deps, companionWorkspace } = await startBaseline();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await writeVerdict(dir, companionWorkspace.task, {
          ...baseReviewerVerdict,
          verdict: "needs-input",
          reason: "Need a product decision.",
          blockingFindings: [],
          questions: [{ id: "Q-1", question: "Which option?", whyNeeded: "Two valid designs." }],
        });
        const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
        runner.onAgentIdle(judgeSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "awaiting-user");

        deps.writeToSession.mockImplementationOnce(() => {
          throw new Error("PTY is gone");
        });
        expect(await runner.answerCompanionTask(companionWorkspace.id, ["Q-1"], "Go with option B.")).toBe(false);

        // Still answerable: the question is intact and the state is unchanged.
        expect(companionWorkspace.task.state).toBe("awaiting-user");
        expect(companionWorkspace.task.pendingQuestions).toHaveLength(1);

        // Retrying succeeds and does not duplicate the clarification section.
        expect(await runner.answerCompanionTask(companionWorkspace.id, ["Q-1"], "Go with option B.")).toBe(true);
        expect(companionWorkspace.task.state).toBe("running");
        const taskMd = await fs.readFile(path.join(dir, TASK_FILE), "utf8");
        expect(taskMd.match(/## User clarification/g)).toHaveLength(1);
      } finally {
        await cleanup(tmp);
      }
    });

    test("planner verdict can never be needs-input at the schema level (rejected as invalid, nudged for repair)", async () => {
      const { tmp, runner, companionWorkspace } = await startBaseline({ role: "planner" });
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await writeVerdict(dir, companionWorkspace.task, {
          schemaVersion: 1,
          role: "planner",
          phase: "baseline",
          round: 1,
          verdict: "needs-input",
          reason: "x",
          verificationReview: { recordStatus: "not-required", evidenceReviewed: [], workerActionsRequired: [] },
          roleAnalysis: {
            type: "planner",
            planDocument: "plan.md",
            problemFrame: "x",
            userBenefitAssessment: "x",
            assumptions: [],
            decisions: [],
            coverageAudit: [{ area: "scope", status: "complete", evidence: "x" }],
            openQuestions: [],
          },
          blockingFindings: [],
          advisories: [],
          questions: [{ id: "Q-1", question: "x", whyNeeded: "x" }],
        });

        const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
        runner.onAgentIdle(judgeSessionId, "test");
        // Invalid per the cross-field schema (planner + needs-input) -> a
        // repair nudge is sent, the task must NOT silently complete/continue.
        await waitFor(() => companionWorkspace.task.judgeNudged === true);
        expect(companionWorkspace.task.state).toBe("judge-evaluating");
      } finally {
        await cleanup(tmp);
      }
    });

    // One rejection used to be the whole budget: `judgeNudged` is a single
    // boolean shared with the "no verdict file at all" branch, so a Companion
    // that rewrote a malformed verdict and got one nested field wrong again was
    // paused instead of corrected. With the schema now in the repair nudge, a
    // second try is usually the one that lands.
    describe("malformed verdict repair budget", () => {
      const malformed = (reason: string) => ({
        schemaVersion: 1,
        role: "reviewer",
        phase: "baseline",
        round: 1,
        verdict: "continue",
        reason,
        // workerActionsRequired as bare strings and no requirementAudit — the
        // exact shape a Companion produced when the prompt named neither.
        verificationReview: { recordStatus: "missing", evidenceReviewed: [], workerActionsRequired: ["npm test"] },
        roleAnalysis: { type: "reviewer" },
        blockingFindings: [
          { id: "REQ-1", title: "x", category: "tests", evidence: ["x"], impact: "x", requiredAction: "x" },
        ],
        advisories: [],
        questions: [],
      });

      // A synthetic idle fired while the previous pass still holds its
      // re-entrancy guard is coalesced away (#injectPrompt resolves only after
      // the trailing Enter), and under load that window is wider than any fixed
      // sleep. A real Companion's next Stop is its next turn, so re-firing until
      // the runner acts is the faithful equivalent. Safe to repeat because these
      // tests keep the session "busy": a re-fire that lands on the unchanged
      // file waits instead of giving up.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async function idleUntilAttempt(runner: any, sessionId: string, task: any, attempt: number): Promise<void> {
        await waitFor(
          async () => {
            if (task.companionRepairAttempts === attempt) return true;
            runner.onAgentIdle(sessionId, "test");
            await new Promise((r) => setTimeout(r, 25));
            return task.companionRepairAttempts === attempt;
          },
          { timeoutMs: 15000 },
        );
      }

      test("a rewritten-but-still-malformed verdict gets another try instead of pausing", async () => {
        const { tmp, runner, deps, companionWorkspace } = await startBaseline();
        const task = companionWorkspace.task;
        try {
          const dir = taskDir(tmp, task.taskId);
          const judgeSessionId = sessionIdFor(companionWorkspace, "judge");
          deps.isSessionBusy.mockReturnValue(true);

          await writeVerdict(dir, task, malformed("first try"));
          await idleUntilAttempt(runner, judgeSessionId, task, 1);
          await waitForDelivery(deps, judgeSessionId);

          // The repair request must carry the shape, not just the zod errors —
          // "expected array, received undefined" names the type, not the field.
          const nudge = await readInjectedText(deps, judgeSessionId, tmp, task.taskId);
          expect(nudge).toContain("requirementAudit");
          expect(nudge).toContain("commandOrCheck");

          // The Companion tries again and still gets it wrong.
          await writeVerdict(dir, task, malformed("second try"));
          await idleUntilAttempt(runner, judgeSessionId, task, 2);
          expect(task.state).toBe("judge-evaluating");
          await waitForDelivery(deps, judgeSessionId);

          // And the third one is correct.
          await writeVerdict(dir, task, {
            ...baseReviewerVerdict,
            verdict: "continue",
            reason: "Missing the rollback test.",
            blockingFindings: [
              { id: "REQ-1", title: "x", category: "tests", evidence: ["x"], impact: "x", requiredAction: "x" },
            ],
            questions: [],
          });
          await waitFor(
            async () => {
              if (task.state === "running") return true;
              runner.onAgentIdle(judgeSessionId, "test");
              await new Promise((r) => setTimeout(r, 25));
              return task.state === "running";
            },
            { timeoutMs: 15000 },
          );
          expect(task.companionRepairAttempts).toBe(0);
        } finally {
          await cleanup(tmp);
        }
      });

      // Several idle signals arrive per Companion turn. Each re-reads the same
      // rejected file, and counting those as failed tries would spend the whole
      // budget on a single rejection.
      test("re-reading the same rejected verdict does not spend the budget", async () => {
        const { tmp, runner, deps, companionWorkspace } = await startBaseline();
        const task = companionWorkspace.task;
        try {
          const dir = taskDir(tmp, task.taskId);
          const judgeSessionId = sessionIdFor(companionWorkspace, "judge");
          // Mutate the mock the runner already captured at init — reassigning
          // deps.isSessionBusy here would leave the runner on the old fn.
          deps.isSessionBusy.mockReturnValue(true); // still working on the rewrite

          await writeVerdict(dir, task, malformed("only try"));
          await idleUntilAttempt(runner, judgeSessionId, task, 1);
          await waitForDelivery(deps, judgeSessionId);

          // Ten more reads of the same rejected bytes must all be free.
          for (let i = 0; i < 10; i++) {
            runner.onAgentIdle(judgeSessionId, "test");
            await new Promise((r) => setTimeout(r, 15));
          }
          expect(task.companionRepairAttempts).toBe(1);
          expect(task.state).toBe("judge-evaluating");
        } finally {
          await cleanup(tmp);
        }
      });

      test("an exhausted budget still pauses rather than nudging forever", async () => {
        const { tmp, runner, deps, companionWorkspace } = await startBaseline();
        const task = companionWorkspace.task;
        try {
          const dir = taskDir(tmp, task.taskId);
          const judgeSessionId = sessionIdFor(companionWorkspace, "judge");
          deps.isSessionBusy.mockReturnValue(true);

          for (let i = 1; i <= AgentTaskRunner.MAX_COMPANION_VERDICT_REPAIRS; i++) {
            await writeVerdict(dir, task, malformed(`try ${i}`));
            await idleUntilAttempt(runner, judgeSessionId, task, i);
            await waitForDelivery(deps, judgeSessionId);
          }

          // Budget gone. The Companion stops without fixing it, so it is no
          // longer busy — that is the give-up signal.
          await writeVerdict(dir, task, malformed("one too many"));
          deps.isSessionBusy.mockReturnValue(false);
          await waitFor(
            async () => {
              if (task.state === "paused") return true;
              runner.onAgentIdle(judgeSessionId, "test");
              await new Promise((r) => setTimeout(r, 25));
              return task.state === "paused";
            },
            { timeoutMs: 15000 },
          );
          expect(task.pausedFromState).toBe("judge-evaluating");
        } finally {
          await cleanup(tmp);
        }
      });
    });

    // A long prompt is not pasted — the agent is told to go read a file, and
    // it reads whenever it gets there. With one shared PROMPT.md, a prompt
    // written for the other role in that window silently replaced it, and the
    // agent followed the wrong role's instructions with no error anywhere.
    test("each role's prompt lands in its own file", async () => {
      const { tmp, runner, deps, companionWorkspace } = await startBaseline();
      const task = companionWorkspace.task;
      try {
        const dir = taskDir(tmp, task.taskId);

        // The baseline evaluation prompt went to the Companion.
        const judgePrompt = await fs.readFile(path.join(dir, promptFileFor("judge")), "utf8");
        expect(judgePrompt).toContain("PHASE: baseline");

        // Send the Primary something, then re-read the Companion's file: it
        // must still hold the evaluation prompt, not the Primary's.
        await writeVerdict(dir, task, {
          ...baseReviewerVerdict,
          verdict: "continue",
          reason: "Missing the rollback test.",
          blockingFindings: [
            { id: "REQ-1", title: "x", category: "tests", evidence: ["x"], impact: "x", requiredAction: "x" },
          ],
          questions: [],
        });
        runner.onAgentIdle(sessionIdFor(companionWorkspace, "judge"), "test");
        await waitFor(() => task.state === "running");
        await waitForDelivery(deps, sessionIdFor(companionWorkspace, "worker"));

        const workerPrompt = await fs.readFile(path.join(dir, promptFileFor("worker")), "utf8");
        expect(workerPrompt).toContain("REQUIRED BLOCKING FINDINGS");
        expect(await fs.readFile(path.join(dir, promptFileFor("judge")), "utf8")).toBe(judgePrompt);
      } finally {
        await cleanup(tmp);
      }
    });

    // A clean baseline used to be unreachable for the code-accepting roles:
    // the schema rejected `complete` without a fresh VERIFICATION.md, and
    // baseline is handed none by design, so the only schema-valid honest
    // answer was a `continue` carrying an invented "record the evidence"
    // blocker — a consumed round and an adversarial message to Primary for
    // something that is not a defect.
    describe("clean baseline", () => {
      test("asks Primary for the evidence without consuming a round or inventing a finding", async () => {
        const { tmp, runner, deps, companionWorkspace } = await startBaseline();
        const task = companionWorkspace.task;
        try {
          const dir = taskDir(tmp, task.taskId);
          expect(task.currentRound).toBe(1);

          await writeVerdict(dir, task, {
            ...baseReviewerVerdict,
            verdict: "complete",
            reason: "All 3 requirements verified implemented: ...",
            verificationReview: { recordStatus: "missing", evidenceReviewed: [], workerActionsRequired: [] },
            blockingFindings: [],
            questions: [],
          });
          runner.onAgentIdle(sessionIdFor(companionWorkspace, "judge"), "test");

          // The sign-off is withheld, not the review: Primary is sent back to
          // record evidence for the SAME round.
          await waitFor(() => task.state === "running");
          expect(task.currentRound).toBe(1);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const rounds = task.rounds as any[];
          expect(rounds[rounds.length - 1].action).toBe("verification-required");

          const sent = await readInjectedText(deps, sessionIdFor(companionWorkspace, "worker"), tmp, task.taskId);
          expect(sent).toContain("found no blocking");
          expect(sent).toContain(VERIFICATION_FILE);
          expect(sent).toContain("does not consume an evaluation round");

          // Primary records it and the same round can then genuinely complete.
          await writePrimaryRecord(
            dir,
            "# Verification\n\nEvaluation target: 1\nRecorded at: now\n\n## Commands\n\n### V-1\nCommand: `npm test`\nResult: PASS\nExit code: 0\n",
          );
          await fs.rm(path.join(dir, WORK_LOCK_FILE), { force: true });
          runner.onAgentIdle(sessionIdFor(companionWorkspace, "worker"), "test");
          await waitFor(() => task.state === "judge-evaluating" && task.companionPhase === "round-review");
          expect(task.currentRound).toBe(1);

          await writeVerdict(dir, task, {
            ...baseReviewerVerdict,
            phase: "round-review",
            verdict: "complete",
            reason: "All 3 requirements verified implemented: ...",
            verificationReview: { recordStatus: "fresh", evidenceReviewed: ["npm test"], workerActionsRequired: [] },
            blockingFindings: [],
            questions: [],
          });
          runner.onAgentIdle(sessionIdFor(companionWorkspace, "judge"), "test");
          await waitFor(() => task.state === "completed");
          expect(task.currentRound).toBe(1);
        } finally {
          await cleanup(tmp);
        }
      });

      // The floor is unchanged where it bites: the runtime half never trusted
      // the Companion's claim, so a baseline that asserts "fresh" over a record
      // the runner never handed it is still withheld.
      test("a baseline claiming fresh evidence is still withheld", async () => {
        const { tmp, runner, companionWorkspace } = await startBaseline();
        const task = companionWorkspace.task;
        try {
          await writeVerdict(taskDir(tmp, task.taskId), task, {
            ...baseReviewerVerdict,
            verdict: "complete",
            reason: "All good.",
            verificationReview: { recordStatus: "fresh", evidenceReviewed: ["npm test"], workerActionsRequired: [] },
            blockingFindings: [],
            questions: [],
          });
          runner.onAgentIdle(sessionIdFor(companionWorkspace, "judge"), "test");
          await waitFor(() => task.state === "running");
          expect(task.currentRound).toBe(1);
        } finally {
          await cleanup(tmp);
        }
      });
    });

    // role+phase+round do NOT identify an evaluation: a needs-input answer and
    // a withheld completion both re-evaluate the same phase and round. The
    // runner therefore hands out a monotonic evaluationAttempt and requires it
    // back.
    describe("evaluation identity — the same phase+round evaluated twice", () => {
      // needs-input on the baseline, answered, Primary records evidence, and the
      // SECOND evaluation of round 1 is now in flight. The round chip still
      // carries the first evaluation's "needs-input" verdict.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async function reachSecondEvaluationOfRoundOne(): Promise<any> {
        const setup = await startBaseline();
        const { tmp, runner, companionWorkspace } = setup;
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await writeVerdict(dir, companionWorkspace.task, {
          ...baseReviewerVerdict,
          verdict: "needs-input",
          reason: "Need a product decision.",
          blockingFindings: [],
          questions: [{ id: "Q-1", question: "Which option?", whyNeeded: "Two valid designs." }],
        });
        runner.onAgentIdle(sessionIdFor(companionWorkspace, "judge"), "test");
        await waitFor(() => companionWorkspace.task.state === "awaiting-user");
        const firstAttempt = companionWorkspace.task.companionEvaluationAttempt as number;
        expect(await runner.answerCompanionTask(companionWorkspace.id, ["Q-1"], "Go with option B.")).toBe(true);

        // Primary answers the question, records round-1 evidence and signals done.
        await writePrimaryRecord(
          dir,
          "# Verification\n\nEvaluation target: 1\nRecorded at: now\n\n## Commands\n\n### V-1\nCommand: `npm test`\nResult: PASS\nExit code: 0\n",
        );
        await fs.rm(path.join(dir, WORK_LOCK_FILE), { force: true });
        runner.onAgentIdle(sessionIdFor(companionWorkspace, "worker"), "test");
        await waitFor(
          () =>
            companionWorkspace.task.state === "judge-evaluating" &&
            companionWorkspace.task.companionPhase === "round-review",
        );
        // Same round, new evaluation — and the chip still says "needs-input".
        expect(companionWorkspace.task.currentRound).toBe(1);
        expect(companionWorkspace.task.companionEvaluationAttempt).toBe(firstAttempt + 1);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const chips = companionWorkspace.task.rounds as any[];
        expect(chips[chips.length - 1].judgeVerdict).toBe("needs-input");
        return setup;
      }

      // The watcher backstop used to treat the chip's leftover judgeVerdict as
      // "already processed", so a missed idle hook on the second evaluation of a
      // round left the task stuck in judge-evaluating with nothing to rescue it.
      test("the watcher backstop still handles the verdict when the idle hook never arrives", async () => {
        const prevGrace = AgentTaskRunner.WATCH_VERDICT_GRACE_MS;
        AgentTaskRunner.WATCH_VERDICT_GRACE_MS = 50;
        const { tmp, runner, companionWorkspace } = await reachSecondEvaluationOfRoundOne();
        try {
          const dir = taskDir(tmp, companionWorkspace.task.taskId);
          // No onAgentIdle for the Companion at all — only fs.watch can move this.
          await writeVerdict(dir, companionWorkspace.task, {
            ...baseReviewerVerdict,
            phase: "round-review",
            verdict: "continue",
            reason: "Still missing the rollback test.",
            blockingFindings: [
              {
                id: "REQ-2",
                title: "No rollback test",
                category: "tests",
                evidence: ["x"],
                impact: "x",
                requiredAction: "x",
              },
            ],
            questions: [],
          });

          await waitFor(
            () => companionWorkspace.task.state === "running" && companionWorkspace.task.currentRound === 2,
            { timeoutMs: 8000 },
          );
          expect(runner).toBeDefined();
        } finally {
          AgentTaskRunner.WATCH_VERDICT_GRACE_MS = prevGrace;
          await cleanup(tmp);
        }
      });

      // The dangerous half: the previous attempt's turn writes its verdict late,
      // after the runner already cleared the file and asked for a new
      // evaluation. Every other identity field matches, so without the attempt
      // this "complete" was processed as the answer to the new request — signing
      // the task off on a review that never saw the new evidence.
      test("a verdict from the previous attempt is rejected as stale, not processed", async () => {
        const { tmp, runner, deps, companionWorkspace } = await reachSecondEvaluationOfRoundOne();
        try {
          const dir = taskDir(tmp, companionWorkspace.task.taskId);
          const currentAttempt = companionWorkspace.task.companionEvaluationAttempt;
          expect(companionWorkspace.task.companionEvidence?.status).toBe("fresh");
          await writeVerdict(dir, companionWorkspace.task, {
            ...baseReviewerVerdict,
            phase: "round-review",
            evaluationAttempt: currentAttempt - 1,
            verificationReview: { recordStatus: "fresh", evidenceReviewed: ["npm test"], workerActionsRequired: [] },
            verdict: "complete",
            reason: "All good.",
            blockingFindings: [],
            questions: [],
          });

          runner.onAgentIdle(sessionIdFor(companionWorkspace, "judge"), "test");
          await waitFor(() => companionWorkspace.task.judgeNudged === true);
          await waitForDelivery(deps, sessionIdFor(companionWorkspace, "judge"));
          expect(companionWorkspace.task.state).toBe("judge-evaluating");

          const nudge = await readInjectedText(
            deps,
            sessionIdFor(companionWorkspace, "judge"),
            tmp,
            companionWorkspace.task.taskId,
          );
          expect(nudge).toContain(`evaluationAttempt ${currentAttempt}`);

          // Rewriting it for the evaluation actually in flight is accepted.
          await writeVerdict(dir, companionWorkspace.task, {
            ...baseReviewerVerdict,
            phase: "round-review",
            verificationReview: { recordStatus: "fresh", evidenceReviewed: ["npm test"], workerActionsRequired: [] },
            verdict: "complete",
            reason: "All good.",
            blockingFindings: [],
            questions: [],
          });
          runner.onAgentIdle(sessionIdFor(companionWorkspace, "judge"), "test");
          await waitFor(() => companionWorkspace.task.state === "completed");
        } finally {
          await cleanup(tmp);
        }
      });

      test("Reset keeps the attempt counter so the previous run's verdict cannot answer the new one", async () => {
        const { tmp, runner, companionWorkspace } = await reachSecondEvaluationOfRoundOne();
        try {
          const attemptBefore = companionWorkspace.task.companionEvaluationAttempt;
          companionWorkspace.task.state = "paused";
          expect(await runner.resetTask(companionWorkspace.id)).toBe(true);
          expect(companionWorkspace.task.companionEvaluationAttempt).toBe(attemptBefore);
          expect(companionWorkspace.task.companionVerdictHandledAttempt).toBeUndefined();
        } finally {
          await cleanup(tmp);
        }
      });
    });

    test("missing verdict nudges once, then pauses without ever synthesizing feedback to Primary", async () => {
      const { tmp, source, runner, deps, companionWorkspace } = await startBaseline();
      try {
        const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
        runner.onAgentIdle(judgeSessionId, "test");
        await waitFor(() => companionWorkspace.task.judgeNudged === true);
        await waitForDelivery(deps, judgeSessionId);
        expect(companionWorkspace.task.state).toBe("judge-evaluating");

        runner.onAgentIdle(judgeSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "paused");

        const sourceSessionId = `${source.id}:${source.panels[0].id}`;
        expect(deps.written.some((w: { sessionId: string }) => w.sessionId === sourceSessionId)).toBe(false);
      } finally {
        await cleanup(tmp);
      }
    });

    // idle_prompt and notification are not turn boundaries: a pass started by
    // one reads the verdict and returns without nudging when it isn't there.
    // The hook:stop landing behind it — the signal that WOULD act — used to be
    // discarded by the re-entrancy guard, leaving the task in judge-evaluating
    // with no event left to come.
    test("a hook:stop arriving during an idle_prompt pass is replayed, not dropped", async () => {
      const { tmp, runner, deps, companionWorkspace } = await startBaseline();
      try {
        const judgeSessionId = sessionIdFor(companionWorkspace, "judge");
        runner.onAgentIdle(judgeSessionId, "hook:idle_prompt");
        runner.onAgentIdle(judgeSessionId, "hook:stop");

        await waitFor(() => companionWorkspace.task.judgeNudged === true);
        await waitForDelivery(deps, judgeSessionId);
        expect(companionWorkspace.task.state).toBe("judge-evaluating");
      } finally {
        await cleanup(tmp);
      }
    });

    // Coalescing only upgrades — it must not replay a signal of equal
    // authority. A second hook:stop behind the nudge the first one just sent
    // would read as "still nothing after the nudge" and pause the task on its
    // own duplicate.
    test("a duplicate hook:stop during the same pass is still dropped and does not pause the task", async () => {
      const { tmp, runner, deps, companionWorkspace } = await startBaseline();
      try {
        const judgeSessionId = sessionIdFor(companionWorkspace, "judge");
        runner.onAgentIdle(judgeSessionId, "hook:stop");
        runner.onAgentIdle(judgeSessionId, "hook:stop");

        await waitFor(() => companionWorkspace.task.judgeNudged === true);
        await waitForDelivery(deps, judgeSessionId);
        // Long enough for a replay to have read the (still missing) verdict.
        await new Promise((r) => setTimeout(r, 50));
        expect(companionWorkspace.task.state).toBe("judge-evaluating");
      } finally {
        await cleanup(tmp);
      }
    });

    describe("judge permission-prompt -> policy violation", () => {
      test("a permission_prompt notification while the Companion evaluates pauses the task as a policy violation", async () => {
        const { tmp, runner, companionWorkspace } = await startBaseline();
        try {
          const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
          const consumed = runner.onHookEvent({
            sessionId: judgeSessionId,
            hook: "Notification",
            subtype: "permission_prompt",
          });

          expect(consumed).toBe(true);
          expect(companionWorkspace.task.state).toBe("paused");
          expect(companionWorkspace.task.pausedFromState).toBe("judge-evaluating");
          expect(companionWorkspace.task.judgePolicyViolation).toBe(true);
        } finally {
          await cleanup(tmp);
        }
      });

      test("CodexPermissionRequest while the Companion evaluates pauses as a policy violation", async () => {
        const { tmp, deps, runner, companionWorkspace } = await startBaseline();
        try {
          const judgeSessionId = sessionIdFor(companionWorkspace, "judge");
          const writesBefore = deps.written.length;
          expect(runner.onHookEvent({ sessionId: judgeSessionId, hook: "CodexPermissionRequest" })).toBe(true);
          expect(companionWorkspace.task.state).toBe("paused");
          expect(companionWorkspace.task.pausedFromState).toBe("judge-evaluating");
          expect(companionWorkspace.task.judgePolicyViolation).toBe(true);
          expect(deps.written.length).toBe(writesBefore);
        } finally {
          await cleanup(tmp);
        }
      });

      test("does not read verdict.json or nudge/inject anything — it pauses instead of proceeding", async () => {
        const { tmp, deps, runner, companionWorkspace } = await startBaseline();
        try {
          const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
          const writesBefore = deps.written.length;

          runner.onHookEvent({ sessionId: judgeSessionId, hook: "Notification", subtype: "permission_prompt" });

          expect(companionWorkspace.task.state).toBe("paused");
          expect(deps.written.length).toBe(writesBefore);
          expect(deps.alerts.length).toBeGreaterThan(0);
          expect(deps.alerts[deps.alerts.length - 1].detail).toContain("permission prompt");
        } finally {
          await cleanup(tmp);
        }
      });

      test("resuming clears judgePolicyViolation and goes back to judge-evaluating", async () => {
        const { tmp, runner, companionWorkspace } = await startBaseline();
        try {
          const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
          runner.onHookEvent({ sessionId: judgeSessionId, hook: "Notification", subtype: "permission_prompt" });
          expect(companionWorkspace.task.state).toBe("paused");

          const resumed = runner.resumeTask(companionWorkspace.id);

          expect(resumed).toBe(true);
          expect(companionWorkspace.task.state).toBe("judge-evaluating");
          expect(companionWorkspace.task.judgePolicyViolation).toBe(false);
        } finally {
          await cleanup(tmp);
        }
      });

      test("a permission_prompt on the Primary (worker role) session is not treated as a judge policy violation", async () => {
        const { tmp, source, runner, companionWorkspace } = await startBaseline();
        try {
          const primarySessionId = `${source.id}:${source.panels[0].id}`;
          const consumed = runner.onHookEvent({
            sessionId: primarySessionId,
            hook: "Notification",
            subtype: "permission_prompt",
          });

          // The Primary keeps its own permission mode (plan §10); only the
          // inspect-only Judge/Companion is held to the violation contract.
          // Its dialog is not an idle of the loop either: not consumed, so
          // the user's own permission alert goes out for it.
          expect(consumed).toBe(false);
          expect(companionWorkspace.task.judgePolicyViolation).toBeFalsy();
          expect(companionWorkspace.task.state).toBe("judge-evaluating");
        } finally {
          await cleanup(tmp);
        }
      });
    });
  });
});
