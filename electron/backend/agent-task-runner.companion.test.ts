import path from "node:path";
import fs from "node:fs/promises";
import { describe, expect, test } from "vitest";
import { AgentTaskRunner, sessionIdFor } from "./agent-task-runner.js";
import { readVerificationRecord } from "./agent-task-files.js";
import {
  CONTEXT_FILE,
  HANDOFF_FILE,
  TASK_FILE,
  VERDICT_FILE,
  VERIFICATION_FILE,
  WORK_LOCK_FILE,
  taskDir,
} from "./agent-task-utils.js";
import {
  setupAttached,
  cleanup,
  createSourceWorkspace,
  readLastPrompt,
  waitFor,
  reachRunningRoundTwo,
  readInjectedText,
  writePrimaryRecord,
  createMockDeps,
} from "../../test/helpers/agent-task-runner.companion-harness.js";

describe("AgentTaskRunner — attached mode (Companion loop)", () => {
  describe("sessionIdFor", () => {
    test("standard task: worker and judge both resolve within the task workspace", () => {
      const runner = new AgentTaskRunner();
      const ws = runner.createTaskWorkspace({
        state: {},
        description: "x",
        cwd: "/tmp/p",
        parentWorkspaceId: "",
      });
      expect(sessionIdFor(ws, "worker")).toBe(`${ws.id}:${ws.task.workerPanelId}`);
      expect(sessionIdFor(ws, "judge")).toBe(`${ws.id}:${ws.task.judgePanelId}`);
    });

    test("attached task: worker resolves to the EXTERNAL source session, judge stays local", async () => {
      const { tmp, source, companionWorkspace } = await setupAttached();
      try {
        expect(sessionIdFor(companionWorkspace, "worker")).toBe(`${source.id}:${source.panels[0].id}`);
        expect(sessionIdFor(companionWorkspace, "judge")).toBe(
          `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`,
        );
      } finally {
        await cleanup(tmp);
      }
    });
  });

  describe("createCompanionTaskWorkspace", () => {
    test("has only Dashboard + Companion panels, no Worker panel", async () => {
      const { tmp, companionWorkspace } = await setupAttached();
      try {
        expect(companionWorkspace.panels).toHaveLength(2);
        expect(companionWorkspace.panels[0].command).toBe("__task-dashboard__");
        expect(companionWorkspace.panels[1].id).toBe(companionWorkspace.task.judgePanelId);
        expect(companionWorkspace.task.mode).toBe("attached");
        expect(companionWorkspace.task.state).toBe("idle");
        expect(companionWorkspace.task.showerInterval).toBe(0);
      } finally {
        await cleanup(tmp);
      }
    });

    test("effective cwd prefers the source PANEL's cwd over the workspace cwd", () => {
      const runner = new AgentTaskRunner();
      const source = createSourceWorkspace({ cwd: "/tmp/workspace-cwd", panelCwd: "/tmp/panel-cwd" });
      const companionWorkspace = runner.createCompanionTaskWorkspace({
        state: { workspaces: [source] },
        workerWorkspaceId: source.id,
        workerPanelId: source.panels[0].id,
        companionRole: "reviewer",
        companionProvider: { providerId: "codex", model: "x" },
      });
      expect(companionWorkspace.cwd).toBe("/tmp/panel-cwd");
    });

    // Whether the companion bypasses permission prompts is the user's choice —
    // an evaluator that stops to ask before reading a file can't run its loop
    // unattended. The built command and the persisted config must agree, so a
    // reload or a Continue rebuilds the same agent.
    test("launches the companion with the permission bypass the caller asked for, and persists it", async () => {
      const { tmp, companionWorkspace } = await setupAttached({
        companionProvider: { providerId: "codex", model: "gpt-5.6-terra", skipPermissions: true },
      });
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((companionWorkspace.task.judgeProviderConfig as any).skipPermissions).toBe(true);
        expect(companionWorkspace.panels[1].command).toContain("dangerously-bypass-approvals-and-sandbox");
      } finally {
        await cleanup(tmp);
      }
    });

    test("launches a custom command verbatim instead of building one from the provider", async () => {
      const { tmp, companionWorkspace } = await setupAttached({
        companionProvider: { providerId: "codex", model: "gpt-5.6-terra" },
        companionCommand: "codex --my-own-flag --model gpt-5.6-luna",
      });
      try {
        expect(companionWorkspace.panels[1].command).toBe("codex --my-own-flag --model gpt-5.6-luna");
      } finally {
        await cleanup(tmp);
      }
    });

    test("keeps prompts on when the caller declines the bypass", async () => {
      const { tmp, companionWorkspace } = await setupAttached({
        companionProvider: { providerId: "codex", model: "gpt-5.6-terra", skipPermissions: false },
      });
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((companionWorkspace.task.judgeProviderConfig as any).skipPermissions).toBe(false);
        expect(companionWorkspace.panels[1].command).not.toContain("dangerously-bypass-approvals-and-sandbox");
      } finally {
        await cleanup(tmp);
      }
    });

    test("throws a readable error when the source workspace/panel doesn't exist", () => {
      const runner = new AgentTaskRunner();
      expect(() =>
        runner.createCompanionTaskWorkspace({
          state: { workspaces: [] },
          workerWorkspaceId: "missing-ws",
          workerPanelId: "missing-panel",
          companionRole: "reviewer",
          companionProvider: { providerId: "codex", model: "x" },
        }),
      ).toThrow(/source workspace not found/i);
    });

    test("stores the optional focus and companion role", async () => {
      const { tmp, companionWorkspace } = await setupAttached({ role: "critic", focus: "Watch for data loss." });
      try {
        expect(companionWorkspace.task.companionRole).toBe("critic");
        expect(companionWorkspace.task.companionFocus).toBe("Watch for data loss.");
      } finally {
        await cleanup(tmp);
      }
    });
  });

  describe("resolveTaskBinding (via onAgentIdle/onUserInput routing)", () => {
    test("routes the external Primary session's idle event to the attached task, not the normal user pipeline", async () => {
      const { tmp, source, runner, deps, companionWorkspace } = await setupAttached();
      try {
        await runner.startTask(companionWorkspace.id); // idle -> capturing-context
        const sourceSessionId = `${source.id}:${source.panels[0].id}`;
        const handled = runner.onAgentIdle(sourceSessionId, "test");
        expect(handled).toBe(true);
        expect(deps.written.some((w: { sessionId: string }) => w.sessionId === sourceSessionId)).toBe(true);
      } finally {
        await cleanup(tmp);
      }
    });

    test("an unrelated session id is not claimed by the attached task", async () => {
      const { tmp, runner } = await setupAttached();
      try {
        const handled = runner.onAgentIdle("workspace-unrelated:panel-unrelated", "test");
        expect(handled).toBe(false);
      } finally {
        await cleanup(tmp);
      }
    });

    test("routes the external Primary session's UserPromptSubmit through the binding resolver too — not just onAgentIdle", async () => {
      // Regression: onUserPromptSubmit used to re-derive workspaceId inline
      // via #findTaskWorkspace instead of #resolveTaskBinding, so it always
      // missed the attached fallback (the Primary's workspaceId is the
      // SOURCE workspace, never a task workspace). That meant
      // #resolveSubmitWaiters(sessionId) was never reached for the Primary,
      // so every verified prompt injection into it would burn through its
      // full retry budget (extra "\r" keystrokes into the live conversation)
      // before timing out, even though the prompt was submitted correctly.
      const { tmp, source, runner } = await setupAttached();
      try {
        const sourceSessionId = `${source.id}:${source.panels[0].id}`;
        const handled = runner.onUserPromptSubmit(sourceSessionId);
        expect(handled).toBe(true);
      } finally {
        await cleanup(tmp);
      }
    });
  });

  describe("capture (capturing-context -> brief-ready)", () => {
    test("Start on idle injects the capture prompt into the EXTERNAL Primary session, never the Companion panel", async () => {
      const { tmp, source, runner, deps, companionWorkspace } = await setupAttached();
      try {
        const ok = await runner.startTask(companionWorkspace.id);
        expect(ok).toBe(true);
        expect(companionWorkspace.task.state).toBe("capturing-context");
        const sourceSessionId = `${source.id}:${source.panels[0].id}`;
        expect(deps.written.some((w: { sessionId: string }) => w.sessionId === sourceSessionId)).toBe(true);
        const promptContent = await readLastPrompt(tmp, companionWorkspace.task.taskId, "worker");
        expect(promptContent).toContain("CONTEXT CAPTURE ONLY");
        expect(promptContent).not.toContain("/clear");
      } finally {
        await cleanup(tmp);
      }
    });

    test("incomplete capture nudges once, then pauses with an actionable alert on the next incomplete idle", async () => {
      const { tmp, source, runner, deps, companionWorkspace } = await setupAttached();
      try {
        await runner.startTask(companionWorkspace.id);
        const sourceSessionId = `${source.id}:${source.panels[0].id}`;

        // First idle: capture files don't exist yet -> nudge, stay capturing.
        runner.onAgentIdle(sourceSessionId, "test");
        await waitFor(() => deps.written.length >= 2);
        expect(companionWorkspace.task.state).toBe("capturing-context");

        // Second idle, still incomplete -> pause.
        runner.onAgentIdle(sourceSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "paused");
        expect(deps.alerts.some((a: { kind: string }) => a.kind !== "completed")).toBe(true);
      } finally {
        await cleanup(tmp);
      }
    });

    const validContext = `# Objective\nDo the thing.\n\n# Confirmed requirements\nReq 1.\n\n# Acceptance criteria\nCriteria.\n\n# Constraints\nNone.\n\n# Decisions already made\nNone.\n\n# Explicit non-goals\nNone.\n\n# Open questions or ambiguities\nNone.\n`;
    const validHandoff = `# Current state\nIn progress.\n\n# Work already completed\nSome work.\n\n# Work in progress\nMore work.\n\n# Files and commits touched\nfile.ts\n\n# Verification already run\nnpm test\n\n# External or destructive side effects already performed\nNone.\n\n# Known blockers\nNone.\n\n# Recommended next step\nKeep going.\n`;

    test("valid CONTEXT.md + HANDOFF.md moves the task to brief-ready", async () => {
      const { tmp, source, runner, companionWorkspace } = await setupAttached();
      try {
        await runner.startTask(companionWorkspace.id);
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await fs.writeFile(path.join(dir, CONTEXT_FILE), validContext, "utf8");
        await fs.writeFile(path.join(dir, HANDOFF_FILE), validHandoff, "utf8");

        const sourceSessionId = `${source.id}:${source.panels[0].id}`;
        runner.onAgentIdle(sourceSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "brief-ready");
      } finally {
        await cleanup(tmp);
      }
    });

    test("without autoStartAfterCapture the capture stops at brief-ready with nothing approved", async () => {
      const { tmp, source, runner, companionWorkspace } = await setupAttached();
      try {
        await runner.startTask(companionWorkspace.id);
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await fs.writeFile(path.join(dir, CONTEXT_FILE), validContext, "utf8");
        await fs.writeFile(path.join(dir, HANDOFF_FILE), validHandoff, "utf8");

        runner.onAgentIdle(`${source.id}:${source.panels[0].id}`, "test");
        await waitFor(() => companionWorkspace.task.state === "brief-ready");
        expect(companionWorkspace.task.contextApprovedAt).toBeUndefined();
        expect(companionWorkspace.task.currentRound).toBe(0);
      } finally {
        await cleanup(tmp);
      }
    });

    test("autoStartAfterCapture runs the round-1 baseline on the capture idle, with no Start press", async () => {
      const { tmp, source, deps, runner, companionWorkspace } = await setupAttached({ autoStartAfterCapture: true });
      try {
        await runner.startTask(companionWorkspace.id);
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await fs.writeFile(path.join(dir, CONTEXT_FILE), validContext, "utf8");
        await fs.writeFile(path.join(dir, HANDOFF_FILE), validHandoff, "utf8");

        runner.onAgentIdle(`${source.id}:${source.panels[0].id}`, "test");
        await waitFor(() => companionWorkspace.task.state === "judge-evaluating");
        expect(companionWorkspace.task.contextApprovedAt).toBeTruthy();
        expect(companionWorkspace.task.currentRound).toBe(1);
        expect(companionWorkspace.task.companionPhase).toBe("baseline");

        const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
        expect(deps.written.some((w: { sessionId: string }) => w.sessionId === judgeSessionId)).toBe(true);
      } finally {
        await cleanup(tmp);
      }
    });

    // A Primary that disappears during capture pauses the active task; a later
    // idle signal must not approve the captured context or start the loop.
    test("autoStartAfterCapture pauses when the Primary disappears during capture", async () => {
      const { tmp, source, deps, runner, companionWorkspace } = await setupAttached({ autoStartAfterCapture: true });
      try {
        await runner.startTask(companionWorkspace.id);
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await fs.writeFile(path.join(dir, CONTEXT_FILE), validContext, "utf8");
        await fs.writeFile(path.join(dir, HANDOFF_FILE), validHandoff, "utf8");
        runner.markAttachedSourceMissing(companionWorkspace.id);

        const writesBefore = deps.written.length;
        runner.onAgentIdle(`${source.id}:${source.panels[0].id}`, "test");
        await waitFor(() => companionWorkspace.task.state === "paused");
        expect(companionWorkspace.task.contextApprovedAt).toBeUndefined();
        expect(companionWorkspace.task.primaryMissing).toBe(true);
        expect(companionWorkspace.task.pausedFromState).toBe("capturing-context");
        expect(deps.written.length).toBe(writesBefore);
      } finally {
        await cleanup(tmp);
      }
    });

    // Nothing deletes CONTEXT.md/HANDOFF.md, so before captureStartedAt existed
    // a Reset & Retry re-accepted the previous attempt's capture on the very
    // first Primary idle — the user reviewed a "fresh" brief that was actually
    // the stale one.
    test("after Reset, the previous attempt's capture files are not accepted as a new capture", async () => {
      const { tmp, source, runner, deps, companionWorkspace } = await setupAttached();
      try {
        await runner.startTask(companionWorkspace.id);
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await fs.writeFile(path.join(dir, CONTEXT_FILE), validContext, "utf8");
        await fs.writeFile(path.join(dir, HANDOFF_FILE), validHandoff, "utf8");
        const sourceSessionId = `${source.id}:${source.panels[0].id}`;
        runner.onAgentIdle(sourceSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "brief-ready");

        // Reset & Retry, then Start again — the old capture is still on disk.
        expect(await runner.resetTask(companionWorkspace.id)).toBe(true);
        expect(companionWorkspace.task.captureStartedAt).toBeUndefined();
        // Guarantee clock separation between the old files' mtime and the new
        // captureStartedAt — the comparison is millisecond-granular.
        await new Promise((r) => setTimeout(r, 20));
        await runner.startTask(companionWorkspace.id);
        expect(companionWorkspace.task.state).toBe("capturing-context");
        expect(companionWorkspace.task.captureStartedAt).toBeTruthy();

        // The Primary goes idle without rewriting anything: the leftover files
        // must be treated as an unfinished capture (nudge), not a finished one.
        const writesBefore = deps.written.length;
        runner.onAgentIdle(sourceSessionId, "test");
        await waitFor(() => companionWorkspace.task.captureNudged === true);
        expect(companionWorkspace.task.state).toBe("capturing-context");
        // Injection writes the text and the Enter keystroke separately.
        const nudge = deps.written
          .slice(writesBefore)
          .map((w: { data: string }) => w.data)
          .join("");
        expect(nudge).toContain("left over from an earlier capture");

        // Once the Primary actually rewrites them, capture completes normally.
        await fs.writeFile(path.join(dir, CONTEXT_FILE), validContext, "utf8");
        await fs.writeFile(path.join(dir, HANDOFF_FILE), validHandoff, "utf8");
        runner.onAgentIdle(sourceSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "brief-ready");
      } finally {
        await cleanup(tmp);
      }
    });

    test("watcher backstop moves capturing-context to brief-ready with no idle hook at all (plan §8.3)", async () => {
      const prevGrace = AgentTaskRunner.WATCH_VERDICT_GRACE_MS;
      AgentTaskRunner.WATCH_VERDICT_GRACE_MS = 50; // short grace for the test
      const { tmp, runner, companionWorkspace } = await setupAttached();
      try {
        await runner.startTask(companionWorkspace.id);
        expect(companionWorkspace.task.state).toBe("capturing-context");
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        // Write both files but never fire onAgentIdle — only the fs.watch
        // backstop (not a hook) can rescue this, exactly like the missed
        // idle-hook scenario the existing verdict.json watcher test covers.
        await fs.writeFile(path.join(dir, CONTEXT_FILE), validContext, "utf8");
        await fs.writeFile(path.join(dir, HANDOFF_FILE), validHandoff, "utf8");

        await waitFor(() => companionWorkspace.task.state === "brief-ready", { timeoutMs: 8000 });
      } finally {
        AgentTaskRunner.WATCH_VERDICT_GRACE_MS = prevGrace;
        await cleanup(tmp);
      }
    });
  });

  describe("baseline evaluation", () => {
    const validContext =
      "# Objective\nX\n\n# Confirmed requirements\nX\n\n# Acceptance criteria\nX\n\n# Constraints\nX\n\n# Decisions already made\nX\n\n# Explicit non-goals\nX\n\n# Open questions or ambiguities\nX\n";
    const validHandoff =
      "# Current state\nX\n\n# Work already completed\nX\n\n# Work in progress\nX\n\n# Files and commits touched\nX\n\n# Verification already run\nX\n\n# External or destructive side effects already performed\nX\n\n# Known blockers\nX\n\n# Recommended next step\nX\n";

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async function reachBriefReady(runner: any, tmp: string, task: any) {
      const dir = taskDir(tmp, task.taskId);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, CONTEXT_FILE), validContext, "utf8");
      await fs.writeFile(path.join(dir, HANDOFF_FILE), validHandoff, "utf8");
    }

    test("Start from brief-ready ignores WORK_LOCK/TODO gating and requests round-1 baseline review", async () => {
      const { tmp, deps, runner, companionWorkspace } = await setupAttached();
      try {
        await runner.startTask(companionWorkspace.id);
        await reachBriefReady(runner, tmp, companionWorkspace.task);
        companionWorkspace.task.state = "brief-ready";

        const ok = await runner.startTask(companionWorkspace.id);
        expect(ok).toBe(true);
        expect(companionWorkspace.task.currentRound).toBe(1);
        expect(companionWorkspace.task.state).toBe("judge-evaluating");
        expect(companionWorkspace.task.companionPhase).toBe("baseline");

        const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
        expect(deps.written.some((w: { sessionId: string }) => w.sessionId === judgeSessionId)).toBe(true);
        const promptContent = await readLastPrompt(tmp, companionWorkspace.task.taskId, "judge");
        expect(promptContent).toContain("PHASE: baseline");
        expect(promptContent).toContain("ROLE POLICY — REVIEWER");
      } finally {
        await cleanup(tmp);
      }
    });

    // An attached task's in-memory description is always empty, and manual brief
    // edits / appended clarifications only ever land on disk — so a cached copy
    // quoted an EMPTY brief to the evaluator.
    test("the evaluation prompt quotes TASK.md as it is on disk right now, not a cached description", async () => {
      const { tmp, runner, companionWorkspace } = await setupAttached();
      try {
        await runner.startTask(companionWorkspace.id);
        await reachBriefReady(runner, tmp, companionWorkspace.task);
        companionWorkspace.task.state = "brief-ready";

        // Stand in for a manual brief edit / an appended user clarification.
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await fs.writeFile(
          path.join(dir, TASK_FILE),
          "# Companion focus\n\nOriginal focus.\n\n## User clarification (2026-01-01T00:00:00.000Z)\n\nAnswers Q-1:\n\nShip the smaller variant.\n",
          "utf8",
        );
        expect(companionWorkspace.task.description).toBe("");

        await runner.startTask(companionWorkspace.id);
        const promptContent = await readLastPrompt(tmp, companionWorkspace.task.taskId, "judge");
        expect(promptContent).toContain("Ship the smaller variant.");
        expect(promptContent).toContain("Original focus.");
        expect(promptContent).not.toContain("(empty)");
      } finally {
        await cleanup(tmp);
      }
    });
  });

  describe("round-review verification gate", () => {
    test("WORK_LOCK still present: stays running, no Companion request", async () => {
      const { tmp, runner, companionWorkspace } = await reachRunningRoundTwo();
      try {
        const sourceSessionId = sessionIdFor(companionWorkspace, "worker");
        runner.onAgentIdle(sourceSessionId, "test");
        // Goes running -> evaluating -> (WORK_LOCK present) -> running; give
        // the async WORK_LOCK check time to settle before asserting.
        await new Promise((r) => setTimeout(r, 100));
        expect(companionWorkspace.task.state).toBe("running");
        expect(companionWorkspace.task.companionPhase).not.toBe("round-review");
      } finally {
        await cleanup(tmp);
      }
    });

    test("WORK_LOCK absent but VERIFICATION.md missing: nudges Primary directly, never spawns the Companion", async () => {
      const { tmp, runner, deps, companionWorkspace } = await reachRunningRoundTwo();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await fs.rm(path.join(dir, WORK_LOCK_FILE), { force: true });
        // A "continue" verdict always leaves a freshly-templated
        // VERIFICATION.md behind for the next round — remove it too so this
        // test actually exercises the "missing" branch of the gate.
        await fs.rm(path.join(dir, VERIFICATION_FILE), { force: true });

        const sourceSessionId = sessionIdFor(companionWorkspace, "worker");
        runner.onAgentIdle(sourceSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "running");

        // WORK_LOCK must have been recreated (protocol issue, not done yet).
        await expect(fs.access(path.join(dir, WORK_LOCK_FILE))).resolves.toBeUndefined();
        const nudgeText = await readInjectedText(deps, sourceSessionId, tmp, companionWorkspace.task.taskId);
        expect(nudgeText).toContain(VERIFICATION_FILE);
        expect(companionWorkspace.task.companionPhase).not.toBe("round-review"); // Companion never requested
      } finally {
        await cleanup(tmp);
      }
    });

    // The template the "continue" path leaves behind satisfies every structural
    // rule the reader checks, so if it also beat the freshness baseline it would
    // sail through as this round's evidence and hand the completion floor an
    // empty record to sign off against.
    test("WORK_LOCK absent with only the runner's own template left behind: nudges Primary, never spawns the Companion", async () => {
      const { tmp, runner, deps, companionWorkspace } = await reachRunningRoundTwo();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        // Untouched — exactly what the "continue" verdict wrote for round 2.
        const template = await fs.readFile(path.join(dir, VERIFICATION_FILE), "utf8");
        expect(template).toContain("Evaluation target: 2");

        const record = await readVerificationRecord(tmp, companionWorkspace.task.taskId, {
          expectedRound: 2,
          sinceIso: companionWorkspace.task.companionLastFeedbackAt,
        });
        expect(record.status).not.toBe("fresh");

        await fs.rm(path.join(dir, WORK_LOCK_FILE), { force: true });
        const sourceSessionId = sessionIdFor(companionWorkspace, "worker");
        runner.onAgentIdle(sourceSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "running");

        await expect(fs.access(path.join(dir, WORK_LOCK_FILE))).resolves.toBeUndefined();
        expect(await readInjectedText(deps, sourceSessionId, tmp, companionWorkspace.task.taskId)).toContain(
          VERIFICATION_FILE,
        );
        expect(companionWorkspace.task.companionPhase).not.toBe("round-review");
      } finally {
        await cleanup(tmp);
      }
    });

    test("WORK_LOCK absent and VERIFICATION.md fresh: requests a round-review Companion evaluation", async () => {
      const { tmp, runner, deps, companionWorkspace } = await reachRunningRoundTwo();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await fs.rm(path.join(dir, WORK_LOCK_FILE), { force: true });
        await writePrimaryRecord(
          dir,
          "# Verification\n\nEvaluation target: 2\nRecorded at: now\n\n## Commands\n\n### V-1\nCommand: `npm test`\nResult: PASS\n",
        );

        const sourceSessionId = sessionIdFor(companionWorkspace, "worker");
        runner.onAgentIdle(sourceSessionId, "test");
        await waitFor(() => companionWorkspace.task.state === "judge-evaluating");
        expect(companionWorkspace.task.companionPhase).toBe("round-review");

        const judgeSessionId = sessionIdFor(companionWorkspace, "judge");
        expect(deps.written.some((w: { sessionId: string }) => w.sessionId === judgeSessionId)).toBe(true);
        const promptContent = await readLastPrompt(tmp, companionWorkspace.task.taskId, "judge");
        expect(promptContent).toContain("PHASE: round-review");
      } finally {
        await cleanup(tmp);
      }
    });
  });

  // Judge round 2 findings 64/65: the rate-limit lifecycle paths (judge resume,
  // Primary WORK_LOCK override) were not mode-aware and could drive an attached
  // task through the legacy verdict parser / standard project-check pipeline.
  describe("rate-limit lifecycle paths (attached mode, plan §6/§8.4)", () => {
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

    test("judge rate-limit resume with a valid needs-input verdict on disk goes through the companion handler, not the legacy judge parser", async () => {
      const prevMargin = AgentTaskRunner.RATE_LIMIT_RESUME_MARGIN_MS;
      AgentTaskRunner.RATE_LIMIT_RESUME_MARGIN_MS = 30; // fire the scheduled resume fast
      const { tmp, runner, companionWorkspace } = await startBaseline();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        await fs.writeFile(
          path.join(dir, VERDICT_FILE),
          JSON.stringify({
            schemaVersion: 1,
            role: "reviewer",
            phase: "baseline",
            round: 1,
            evaluationAttempt: companionWorkspace.task.companionEvaluationAttempt,
            verdict: "needs-input",
            reason: "Need a product decision.",
            verificationReview: { recordStatus: "not-required", evidenceReviewed: [], workerActionsRequired: [] },
            roleAnalysis: {
              type: "reviewer",
              requirementAudit: [{ requirement: "R1", status: "unclear", evidence: [] }],
            },
            blockingFindings: [],
            advisories: [],
            questions: [{ id: "Q-1", question: "Which option?", whyNeeded: "Two valid designs." }],
          }),
          "utf8",
        );

        const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
        runner.onAgentRateLimited(
          judgeSessionId,
          { resetAt: new Date(Date.now() + 10), needsConfirm: true, providerHint: "claude" },
          "test",
        );

        // The legacy verdictSchema rejects "needs-input" and would synthesize
        // a fake "continue", driving #handleJudgeVerdict's continue branch:
        // recreate WORK_LOCK, bump the round, re-prompt the Primary with
        // buildJudgeFeedbackPrompt. None of that may happen for an attached
        // task — it must reach awaiting-user with the round untouched instead.
        await waitFor(() => companionWorkspace.task.state === "awaiting-user", { timeoutMs: 4000 });
        expect(companionWorkspace.task.currentRound).toBe(1);
        expect(companionWorkspace.task.pendingQuestions).toHaveLength(1);
        await expect(fs.access(path.join(dir, WORK_LOCK_FILE))).rejects.toThrow();
      } finally {
        AgentTaskRunner.RATE_LIMIT_RESUME_MARGIN_MS = prevMargin;
        await cleanup(tmp);
      }
    });

    test("Primary rate-limit WORK_LOCK override runs the companion round-review gate, not the standard judge pipeline", async () => {
      const prevProbe = AgentTaskRunner.PERIODIC_WORK_LOCK_PROBE_MS;
      AgentTaskRunner.PERIODIC_WORK_LOCK_PROBE_MS = 30; // fire the periodic probe fast
      const { tmp, runner, deps, companionWorkspace } = await reachRunningRoundTwo();
      try {
        const dir = taskDir(tmp, companionWorkspace.task.taskId);
        // Reset the write log: reaching round 2 already exercised the round-1
        // baseline companion evaluation, which legitimately wrote into the
        // judge session — only writes from this test's rate-limit sequence
        // matter for the assertions below.
        deps.written.length = 0;
        // Primary finished (WORK_LOCK gone) and hasn't recorded VERIFICATION.md
        // yet — but this happens WHILE the Primary is rate-limited, so no
        // onAgentIdle ever fires; only the periodic WORK_LOCK probe can notice.
        await fs.rm(path.join(dir, WORK_LOCK_FILE), { force: true });
        await fs.rm(path.join(dir, VERIFICATION_FILE), { force: true });

        const sourceSessionId = sessionIdFor(companionWorkspace, "worker");
        runner.onWorkerRateLimited(
          sourceSessionId,
          { resetAt: new Date(Date.now() + 10 * 60_000), needsConfirm: true, providerHint: "claude" },
          "test",
        );
        expect(companionWorkspace.task.rateLimitedUntil).toBeTruthy();

        // Standard-path #evaluateWorkerBody would run project checks, clear
        // the companion verdict, /clear the Companion session, and inject the
        // legacy buildJudgePrompt — landing in "judge-evaluating". The
        // attached-safe gate instead nudges the Primary about VERIFICATION.md
        // and stays "running", exactly like the round-review gate tests above.
        await waitFor(() => !companionWorkspace.task.rateLimitedUntil, { timeoutMs: 4000 });
        await waitFor(() => companionWorkspace.task.state === "running", { timeoutMs: 4000 });
        expect(companionWorkspace.task.companionPhase).not.toBe("round-review");

        await expect(fs.access(path.join(dir, WORK_LOCK_FILE))).resolves.toBeUndefined();
        const nudgeText = await readInjectedText(deps, sourceSessionId, tmp, companionWorkspace.task.taskId);
        expect(nudgeText).toContain(VERIFICATION_FILE);

        const judgeSessionId = sessionIdFor(companionWorkspace, "judge");
        expect(deps.written.some((w: { sessionId: string }) => w.sessionId === judgeSessionId)).toBe(false);
      } finally {
        AgentTaskRunner.PERIODIC_WORK_LOCK_PROBE_MS = prevProbe;
        await cleanup(tmp);
      }
    });

    // Judge round 3 finding, item 67 (blocker): #resumeFromRateLimit had no
    // task.mode === "attached" branch, so a CLI-exit rate limit on the
    // Primary (Codex/Gemini/Copilot — needsConfirm:false) would call
    // #restartSession on the externally-owned session once the reset window
    // expired, killing the user's live conversation (plan §8.6).
    test("CLI-exit rate-limit resume on the Primary never restarts the externally-owned session — pauses with an Open Primary alert instead", async () => {
      const prevMargin = AgentTaskRunner.RATE_LIMIT_RESUME_MARGIN_MS;
      AgentTaskRunner.RATE_LIMIT_RESUME_MARGIN_MS = 30; // fire the scheduled resume fast
      const { tmp, runner, deps, companionWorkspace } = await reachRunningRoundTwo();
      try {
        const sourceSessionId = sessionIdFor(companionWorkspace, "worker");
        runner.onWorkerRateLimited(
          sourceSessionId,
          { resetAt: new Date(Date.now() + 10), needsConfirm: false, providerHint: "codex" },
          "test",
        );
        expect(companionWorkspace.task.rateLimitedUntil).toBeTruthy();

        await waitFor(() => companionWorkspace.task.state === "paused", { timeoutMs: 4000 });
        expect(companionWorkspace.task.pausedFromState).toBe("running");
        expect(deps.restartSession).not.toHaveBeenCalledWith(sourceSessionId);
        expect(deps.alerts.length).toBeGreaterThan(0);
        expect(deps.alerts[deps.alerts.length - 1].detail).toContain("Open Primary");
      } finally {
        AgentTaskRunner.RATE_LIMIT_RESUME_MARGIN_MS = prevMargin;
        await cleanup(tmp);
      }
    });
  });

  describe("reset / resend / pause invariants", () => {
    test("Reset never sends /clear to the externally-owned Primary session", async () => {
      const { tmp, source, runner, deps, companionWorkspace } = await setupAttached();
      try {
        await runner.startTask(companionWorkspace.id);
        companionWorkspace.task.pausedFromState = "capturing-context";
        companionWorkspace.task.state = "paused";

        const ok = await runner.resetTask(companionWorkspace.id);
        expect(ok).toBe(true);
        expect(companionWorkspace.task.needsContextClear).toBeFalsy();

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

    test("resendLastInstruction('worker') targets the external Primary session, not the Companion panel", async () => {
      const { tmp, source, runner, companionWorkspace } = await setupAttached();
      try {
        await runner.startTask(companionWorkspace.id);
        const sourceSessionId = `${source.id}:${source.panels[0].id}`;
        const ok = await runner.resendLastInstruction(companionWorkspace.id, "worker");
        expect(ok).toBe(true);
        // resendLastInstruction resolves via the same #lastInjected map keyed
        // by sessionIdFor — proving it targets the source session id.
        expect(sessionIdFor(companionWorkspace, "worker")).toBe(sourceSessionId);
      } finally {
        await cleanup(tmp);
      }
    });

    test("Pause is accepted while capturing-context", async () => {
      const { tmp, runner, companionWorkspace } = await setupAttached();
      try {
        await runner.startTask(companionWorkspace.id);
        expect(companionWorkspace.task.state).toBe("capturing-context");
        const ok = runner.pauseTask(companionWorkspace.id);
        expect(ok).toBe(true);
        expect(companionWorkspace.task.state).toBe("paused");
        expect(companionWorkspace.task.pausedFromState).toBe("capturing-context");
      } finally {
        await cleanup(tmp);
      }
    });
  });

  // Judge round-5 note (§13 backend matrix item 30, not counted as a finding
  // since the behavior is already implemented mode-aware — but flagged as
  // untested): the Primary's PTY exiting mid-loop must pause the task with
  // Primary-specific wording, the same guard standard tasks already have a
  // dedicated onSessionExit test for.
  describe("onSessionExit (attached mode — Primary PTY exit)", () => {
    test("Primary session exit pauses the task with Primary-specific alert text, not the standard Worker wording", async () => {
      const { tmp, source, runner, deps, companionWorkspace } = await setupAttached();
      try {
        await runner.startTask(companionWorkspace.id);
        expect(companionWorkspace.task.state).toBe("capturing-context");
        companionWorkspace.task.pausedFromState = "judge-evaluating"; // stale value from before

        const sourceSessionId = `${source.id}:${source.panels[0].id}`;
        runner.onSessionExit(sourceSessionId);

        expect(companionWorkspace.task.state).toBe("paused");
        expect(companionWorkspace.task.pausedFromState).toBe("");
        const alert = deps.alerts[deps.alerts.length - 1];
        expect(alert.detail).toContain("Primary conversation exited");
        expect(alert.detail).not.toContain("Worker session exited");
      } finally {
        await cleanup(tmp);
      }
    });

    test("Companion panel exit never pauses the task", async () => {
      const { tmp, runner, companionWorkspace } = await setupAttached();
      try {
        await runner.startTask(companionWorkspace.id);
        const judgeSessionId = `${companionWorkspace.id}:${companionWorkspace.task.judgePanelId}`;
        runner.onSessionExit(judgeSessionId);
        expect(companionWorkspace.task.state).toBe("capturing-context");
      } finally {
        await cleanup(tmp);
      }
    });
  });

  describe("markAttachedSourceMissing (recovery: dangling Primary source, plan §8.7 step 5)", () => {
    test("flags the task and raises a truthful, visible alert instead of a silent pause", async () => {
      const { tmp, deps, runner, companionWorkspace } = await setupAttached();
      try {
        companionWorkspace.task.pausedFromState = "judge-evaluating";
        companionWorkspace.task.state = "paused";

        runner.markAttachedSourceMissing(companionWorkspace.id);

        expect(companionWorkspace.task.primaryMissing).toBe(true);
        expect(deps.alerts.length).toBeGreaterThan(0);
        expect(deps.alerts[deps.alerts.length - 1].detail).toContain("Primary conversation no longer exists");
      } finally {
        await cleanup(tmp);
      }
    });

    // Continue used to be a blind branch: resumeTask flipped the badge to
    // running/judge-evaluating and the reconcile injected into a session that no
    // longer existed — fire-and-forget, so the failure only showed up in the log.
    test("Continue is refused once the Primary is known to be gone", async () => {
      const { tmp, deps, runner, companionWorkspace } = await setupAttached();
      try {
        companionWorkspace.task.pausedFromState = "judge-evaluating";
        companionWorkspace.task.state = "paused";
        runner.markAttachedSourceMissing(companionWorkspace.id);

        const writesBefore = deps.written.length;
        expect(runner.resumeTask(companionWorkspace.id)).toBe(false);
        // No state change, and nothing injected into the dead session.
        expect(companionWorkspace.task.state).toBe("paused");
        expect(deps.written.length).toBe(writesBefore);
      } finally {
        await cleanup(tmp);
      }
    });

    // Reset used to clear the flag, which only made a dead binding LOOK
    // continuable — nothing in Reset re-attaches a Primary that no longer
    // exists. Recovery is delete-and-recreate (plan §8.7 step 5).
    test("Reset does not clear the flag, and the following Start is still refused", async () => {
      const { tmp, deps, runner, companionWorkspace } = await setupAttached();
      try {
        companionWorkspace.task.state = "paused";
        runner.markAttachedSourceMissing(companionWorkspace.id);
        expect(companionWorkspace.task.primaryMissing).toBe(true);

        expect(await runner.resetTask(companionWorkspace.id)).toBe(true);
        expect(companionWorkspace.task.primaryMissing).toBe(true);
        expect(companionWorkspace.task.state).toBe("idle");

        const writesBefore = deps.written.length;
        expect(await runner.startTask(companionWorkspace.id)).toBe(false);
        expect(companionWorkspace.task.state).toBe("idle");
        expect(deps.written.length).toBe(writesBefore);
      } finally {
        await cleanup(tmp);
      }
    });

    test("the baseline Start from brief-ready is refused too, instead of spawning a Companion for a dead Primary", async () => {
      const { tmp, deps, runner, companionWorkspace } = await setupAttached();
      try {
        companionWorkspace.task.state = "paused";
        runner.markAttachedSourceMissing(companionWorkspace.id);
        companionWorkspace.task.state = "brief-ready";

        const writesBefore = deps.written.length;
        expect(await runner.startTask(companionWorkspace.id)).toBe(false);
        expect(companionWorkspace.task.state).toBe("brief-ready");
        expect(deps.written.length).toBe(writesBefore);
      } finally {
        await cleanup(tmp);
      }
    });

    test("answering a question is refused once the Primary is gone", async () => {
      const { tmp, deps, runner, companionWorkspace } = await setupAttached();
      try {
        companionWorkspace.task.state = "paused";
        runner.markAttachedSourceMissing(companionWorkspace.id);
        companionWorkspace.task.state = "awaiting-user";
        companionWorkspace.task.pendingQuestions = [{ id: "Q-1", question: "Which option?", whyNeeded: "x" }];

        const writesBefore = deps.written.length;
        expect(await runner.answerCompanionTask(companionWorkspace.id, ["Q-1"], "Option B.")).toBe(false);
        expect(companionWorkspace.task.state).toBe("awaiting-user");
        expect(companionWorkspace.task.pendingQuestions).toHaveLength(1);
        expect(deps.written.length).toBe(writesBefore);
      } finally {
        await cleanup(tmp);
      }
    });

    test("is a no-op for a standard (non-attached) task workspace", async () => {
      const runner = new AgentTaskRunner();
      const deps = createMockDeps([]);
      runner.init(deps);
      const workspace = {
        id: "task-standard",
        kind: "task",
        cwd: "/tmp/standard",
        task: { taskId: "t1", mode: "standard", workerPanelId: "worker", judgePanelId: "judge", state: "paused" },
        panels: [],
      };
      deps.getState = () => ({ workspaces: [workspace], activeProfileId: "default" });

      runner.markAttachedSourceMissing("task-standard");

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((workspace.task as any).primaryMissing).toBeUndefined();
      expect(deps.alerts.length).toBe(0);
    });
  });

  describe("standard task regression", () => {
    test("a standard (non-attached) task workspace is completely unaffected by attached-mode wiring", () => {
      const runner = new AgentTaskRunner();
      const ws = runner.createTaskWorkspace({ state: {}, description: "x", cwd: "/tmp/p", parentWorkspaceId: "" });
      expect(ws.panels).toHaveLength(3);
      expect(ws.task.mode).toBe(undefined);
      const deps = createMockDeps([ws]);
      runner.init(deps);
      // onAgentIdle for the standard worker panel must still take the
      // ORIGINAL (non-attached) branch — verified by the full pre-existing
      // agent-task-runner.test.ts suite; this is a smoke check that the new
      // resolveTaskBinding fast path still identifies it correctly.
      const handled = runner.onAgentIdle(`${ws.id}:${ws.task.workerPanelId}`, "test");
      expect(handled).toBe(true);
    });
  });
});
