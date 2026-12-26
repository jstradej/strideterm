import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { describe, expect, test, vi } from "vitest";
import { AgentTaskRunner } from "./agent-task-runner.js";
import {
  HANDOFF_FILE,
  TASK_FILE,
  TODO_FILE,
  VERDICT_FILE,
  WORK_LOCK_FILE,
  extractTaskDescription,
  taskDir,
} from "./agent-task-utils.js";
import type { WorkspaceState } from "../shared/types/state.js";
import {
  createMockDeps,
  waitFor,
  createTaskWorkspace,
  readTaskLogEvents,
} from "../../test/helpers/agent-task-runner-harness.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("Plan 3 — reliability (verified inject, judge cycle, judge rate-limit)", () => {
  // Krok 1 — verified injection.
  test("hook-capable inject sends one Enter and no retry when UserPromptSubmit confirms", async () => {
    const runner = new AgentTaskRunner();
    const ws = runner.createTaskWorkspace({
      state: {},
      description: "",
      cwd: "/tmp/test",
      parentWorkspaceId: "",
      maxRounds: 3,
    });
    const deps = createMockDeps([ws]);
    deps.isSessionHookCapable = () => true;
    runner.init(deps);
    ws.task.state = "paused";
    ws.task.promptSent = false;
    deps.written.length = 0;

    const workerSessionId = `${ws.id}:${ws.task.workerPanelId}`;
    runner.resumeTask(ws.id);
    // First text + Enter go out, then the inject waits for confirmation.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await waitFor(() => deps.written.some((w: any) => w.sessionId === workerSessionId && w.data === "\r"));
    // Provider confirms by firing its UserPromptSubmit hook.
    runner.onUserPromptSubmit(workerSessionId);
    await waitFor(() => ws.task.promptSent === true);

    const enters = deps.written // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((w: any) => w.sessionId === workerSessionId && w.data === "\r");
    expect(enters.length).toBe(1); // confirmed → no re-send
  });

  // Krok 2 — idle_prompt is not a turn boundary.
  test("judge idle_prompt with no verdict does NOT nudge or pause", async () => {
    const runner = new AgentTaskRunner();
    const ws = runner.createTaskWorkspace({
      state: {},
      description: "",
      cwd: "/tmp/test",
      parentWorkspaceId: "",
      maxRounds: 3,
    });
    const deps = createMockDeps([ws]);
    runner.init(deps);
    ws.task.state = "judge-evaluating";
    ws.task.judgeNudged = false;
    ws.task.promptSent = true;
    deps.written.length = 0;

    const judgeSessionId = `${ws.id}:${ws.task.judgePanelId}`;
    runner.onAgentIdle(judgeSessionId, "hook:idle_prompt");
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(ws.task.judgeNudged).toBe(false);
    expect(ws.task.state).toBe("judge-evaluating");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(deps.written.filter((w: any) => w.sessionId === judgeSessionId).length).toBe(0);
  });

  test("judge Stop with no verdict nudges once (real turn end)", async () => {
    const runner = new AgentTaskRunner();
    const ws = runner.createTaskWorkspace({
      state: {},
      description: "",
      cwd: "/tmp/test",
      parentWorkspaceId: "",
      maxRounds: 3,
    });
    const deps = createMockDeps([ws]);
    runner.init(deps);
    ws.task.state = "judge-evaluating";
    ws.task.judgeNudged = false;
    ws.task.promptSent = true;
    deps.written.length = 0;

    const judgeSessionId = `${ws.id}:${ws.task.judgePanelId}`;
    runner.onAgentIdle(judgeSessionId, "hook:stop");
    await waitFor(() => ws.task.judgeNudged === true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(deps.written.some((w: any) => w.sessionId === judgeSessionId)).toBe(true);
  });

  test("worker evaluation keeps judge phase and processes Stop after the task snapshot is cloned during injection", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-task-clone-judge-"));
    let restoreReadFile: (() => void) | undefined;
    try {
      const runner = new AgentTaskRunner();
      const ws = createTaskWorkspace(runner, { cwd: tmp });
      const dir = taskDir(tmp, ws.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, TODO_FILE),
        "# TODO\n\n## To Do\n\n## In Progress\n\n## Blocked\n\n## Done\n",
        "utf8",
      );

      const deps = createMockDeps([ws]);
      const judgeSessionId = `${ws.id}:${ws.task.judgePanelId}`;
      const originalWrite = deps.writeToSession;
      let cloned = false;
      deps.writeToSession = vi.fn((sessionId: string, data: string, signal?: AbortSignal) => {
        const result = originalWrite(sessionId, data, signal);
        if (sessionId === judgeSessionId && data !== "/clear" && data !== "\r" && !cloned) {
          cloned = true;
          deps.replaceStateSnapshot();
        }
        return result;
      });
      runner.init(deps);
      ws.task.state = "running";
      ws.task.promptSent = true;
      ws.task.currentRound = 1;

      runner.onAgentIdle(`${ws.id}:${ws.task.workerPanelId}`, "hook:stop");
      await waitFor(() => deps.workspaces[0].task.state === "judge-evaluating", { timeoutMs: 8000 });
      expect(deps.workspaces[0].task.rounds.at(-1).action).toBe("judge-requested");
      await fs.writeFile(
        path.join(dir, VERDICT_FILE),
        JSON.stringify({ verdict: "complete", reason: "Verified" }),
        "utf8",
      );
      const originalReadFile = fs.readFile.bind(fs);
      const readSpy = vi.spyOn(fs, "readFile");
      let verdictReadCloned = false;
      restoreReadFile = () => readSpy.mockRestore();
      readSpy.mockImplementation((...args) =>
        originalReadFile(...args).then((contents) => {
          if (String(args[0]).endsWith(VERDICT_FILE)) {
            verdictReadCloned = true;
            deps.replaceStateSnapshot();
          }
          return contents;
        }),
      );
      syncBuiltinESMExports();
      runner.onAgentIdle(judgeSessionId, "hook:stop");
      await waitFor(() => deps.workspaces[0].task.state === "completed");
      restoreReadFile();
      restoreReadFile = undefined;
      syncBuiltinESMExports();

      expect(cloned).toBe(true);
      expect(verdictReadCloned).toBe(true);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(deps.alerts.some((alert: any) => alert.kind === "completed")).toBe(true);
    } finally {
      restoreReadFile?.();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 15_000);

  test("worker evaluation does not inject a judge prompt after pause while judge clear is pending", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-task-pause-judge-"));
    try {
      const runner = new AgentTaskRunner();
      const ws = createTaskWorkspace(runner, { cwd: tmp });
      const dir = taskDir(tmp, ws.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, TODO_FILE),
        "# TODO\n\n## To Do\n\n## In Progress\n\n## Blocked\n\n## Done\n",
        "utf8",
      );
      const deps = createMockDeps([ws]);
      const judgeSessionId = `${ws.id}:${ws.task.judgePanelId}`;
      const pendingWrites: Array<{ sessionId: string; data: string }> = [];
      deps.writeToSession = vi.fn((sessionId: string, data: string) => {
        pendingWrites.push({ sessionId, data });
        if (sessionId === judgeSessionId && data === "/clear") {
          deps.replaceStateSnapshot();
          runner.pauseTask(ws.id);
        }
      });
      runner.init(deps);
      ws.task.state = "running";
      ws.task.promptSent = true;
      ws.task.currentRound = 1;
      runner.onAgentIdle(`${ws.id}:${ws.task.workerPanelId}`, "hook:stop");
      await waitFor(() => pendingWrites.some((w) => w.sessionId === judgeSessionId && w.data === "/clear"));
      await new Promise((resolve) => setTimeout(resolve, 1200));

      expect(deps.workspaces[0].task.state).toBe("paused");
      expect(pendingWrites.some((w) => w.sessionId === judgeSessionId && w.data !== "/clear")).toBe(false);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test("a stale evaluation finalizer cannot release a newer evaluation owner", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-task-evaluation-owner-"));
    const gates = [deferred(), deferred()];
    const readSpyOriginal = fs.readFile.bind(fs);
    const readSpy = vi.spyOn(fs, "readFile");
    let runner: AgentTaskRunner | undefined;
    let restoreReadFile: (() => void) | undefined;
    let todoReads = 0;
    try {
      runner = new AgentTaskRunner();
      const ws = createTaskWorkspace(runner, { cwd: tmp });
      const dir = taskDir(tmp, ws.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, TODO_FILE),
        "# TODO\n\n## To Do\n\n## In Progress\n\n## Blocked\n\n## Done\n",
        "utf8",
      );
      const deps = createMockDeps([ws]);
      runner.init(deps);
      ws.task.state = "running";
      ws.task.promptSent = true;
      ws.task.currentRound = 1;
      readSpy.mockImplementation((...args) =>
        readSpyOriginal(...args).then(async (contents) => {
          if (String(args[0]).endsWith(TODO_FILE)) {
            todoReads += 1;
            if (todoReads <= gates.length) await gates[todoReads - 1].promise;
          }
          return contents;
        }),
      );
      restoreReadFile = () => readSpy.mockRestore();
      syncBuiltinESMExports();

      const workerSessionId = `${ws.id}:${ws.task.workerPanelId}`;
      runner.onAgentIdle(workerSessionId, "hook:stop");
      await waitFor(() => todoReads === 1);

      expect(runner.pauseTask(ws.id)).toBe(true);
      ws.task.state = "running";
      ws.task.promptSent = true;
      runner.onAgentIdle(workerSessionId, "hook:stop");
      await waitFor(() => todoReads === 2);
      gates[0].resolve();
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      ws.task.state = "running";
      runner.onAgentIdle(workerSessionId, "hook:stop");
      ws.task.state = "evaluating";
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(todoReads).toBe(2);

      gates[1].resolve();
    } finally {
      gates.forEach((gate) => gate.resolve());
      restoreReadFile?.();
      syncBuiltinESMExports();
      runner?.dispose();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test("worker evaluation does not continue into a reset task after an awaited judge clear", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-task-reset-judge-"));
    try {
      const runner = new AgentTaskRunner();
      const ws = createTaskWorkspace(runner, { cwd: tmp });
      const dir = taskDir(tmp, ws.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, TODO_FILE),
        "# TODO\n\n## To Do\n\n## In Progress\n\n## Blocked\n\n## Done\n",
        "utf8",
      );
      const deps = createMockDeps([ws]);
      const judgeSessionId = `${ws.id}:${ws.task.judgePanelId}`;
      const pendingWrites: Array<{ sessionId: string; data: string }> = [];
      let resetPromise: Promise<boolean> | undefined;
      deps.writeToSession = vi.fn((sessionId: string, data: string) => {
        pendingWrites.push({ sessionId, data });
        if (sessionId === judgeSessionId && data === "/clear") {
          deps.replaceStateSnapshot();
          runner.pauseTask(ws.id);
          resetPromise = runner.resetTask(ws.id);
        }
      });
      runner.init(deps);
      ws.task.state = "running";
      ws.task.promptSent = true;
      ws.task.currentRound = 1;
      runner.onAgentIdle(`${ws.id}:${ws.task.workerPanelId}`, "hook:stop");
      await waitFor(() => !!resetPromise);
      expect(await resetPromise).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 1200));

      expect(deps.workspaces[0].task.state).toBe("idle");
      expect(deps.workspaces[0].task.rounds).toEqual([]);
      expect(pendingWrites.some((w) => w.sessionId === judgeSessionId && w.data !== "/clear")).toBe(false);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test("disposed runner ignores a judge verdict read that completes later", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-task-dispose-verdict-"));
    const readGate = deferred();
    const readEntered = deferred();
    const originalReadFile = fs.readFile.bind(fs);
    const readSpy = vi.spyOn(fs, "readFile");
    let runner: AgentTaskRunner | undefined;
    let restoreReadFile: (() => void) | undefined;
    try {
      runner = new AgentTaskRunner();
      const ws = createTaskWorkspace(runner, { cwd: tmp });
      await fs.mkdir(taskDir(tmp, ws.task.taskId), { recursive: true });
      await fs.writeFile(
        path.join(taskDir(tmp, ws.task.taskId), VERDICT_FILE),
        JSON.stringify({ verdict: "complete" }),
        "utf8",
      );
      const deps = createMockDeps([ws]);
      runner.init(deps);
      ws.task.state = "judge-evaluating";
      ws.task.currentRound = 1;
      readSpy.mockImplementation((...args) =>
        originalReadFile(...args).then(async (contents) => {
          if (String(args[0]).endsWith(VERDICT_FILE)) {
            readEntered.resolve();
            await readGate.promise;
          }
          return contents;
        }),
      );
      restoreReadFile = () => readSpy.mockRestore();
      syncBuiltinESMExports();

      const judgeSessionId = `${ws.id}:${ws.task.judgePanelId}`;
      runner.onAgentIdle(judgeSessionId, "hook:stop");
      await readEntered.promise;
      runner.dispose();
      readGate.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(deps.workspaces[0].task.state).toBe("judge-evaluating");
      expect(deps.alerts).toHaveLength(0);
      expect(deps.written).toHaveLength(0);
    } finally {
      readGate.resolve();
      restoreReadFile?.();
      syncBuiltinESMExports();
      runner?.dispose();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test("duplicate Stop hooks serialize handling of the same standard verdict", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-task-verdict-coalesce-"));
    const readGate = deferred();
    const readEntered = deferred();
    const originalReadFile = fs.readFile.bind(fs);
    const readSpy = vi.spyOn(fs, "readFile");
    let runner: AgentTaskRunner | undefined;
    let restoreReadFile: (() => void) | undefined;
    let verdictReads = 0;
    try {
      runner = new AgentTaskRunner();
      const ws = createTaskWorkspace(runner, { cwd: tmp });
      const dir = taskDir(tmp, ws.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, TODO_FILE),
        "# TODO\n\n## To Do\n\n## In Progress\n\n## Blocked\n\n## Done\n",
        "utf8",
      );
      const deps = createMockDeps([ws]);
      runner.init(deps);
      ws.task.state = "running";
      ws.task.promptSent = true;
      ws.task.currentRound = 1;
      runner.onAgentIdle(`${ws.id}:${ws.task.workerPanelId}`, "hook:stop");
      await waitFor(() => deps.workspaces[0].task.state === "judge-evaluating", { timeoutMs: 8000 });

      readSpy.mockImplementation((...args) =>
        originalReadFile(...args).then(async (contents) => {
          if (String(args[0]).endsWith(VERDICT_FILE)) {
            verdictReads += 1;
            if (verdictReads === 1) {
              readEntered.resolve();
              await readGate.promise;
            }
          }
          return contents;
        }),
      );
      restoreReadFile = () => readSpy.mockRestore();
      syncBuiltinESMExports();

      await fs.writeFile(
        path.join(dir, VERDICT_FILE),
        JSON.stringify({ verdict: "continue", reason: "Add a regression test" }),
        "utf8",
      );
      const judgeSessionId = `${ws.id}:${ws.task.judgePanelId}`;
      runner.onAgentIdle(judgeSessionId, "hook:stop");
      await readEntered.promise;
      runner.onAgentIdle(judgeSessionId, "hook:stop");
      await Promise.resolve();
      expect(verdictReads).toBe(1);
      readGate.resolve();
      await waitFor(() => deps.workspaces[0].task.currentRound === 2, { timeoutMs: 5000 });

      expect(deps.workspaces[0].task.state).toBe("running");
      expect(
        deps.written.filter(
          (write: { sessionId: string; data: string }) =>
            write.sessionId === `${ws.id}:${ws.task.workerPanelId}` && write.data !== "/clear",
        ),
      ).toHaveLength(3);
    } finally {
      readGate.resolve();
      restoreReadFile?.();
      syncBuiltinESMExports();
      runner?.dispose();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 15_000);

  // Krok 9 — judge rate-limit handling.
  test("judge rate-limit presses Enter on the dialog and holds verdict reading", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-judge-rl-"));
    const runner = new AgentTaskRunner();
    const ws = runner.createTaskWorkspace({
      state: {},
      description: "",
      cwd: tmp,
      parentWorkspaceId: "",
      maxRounds: 3,
    });
    await fs.mkdir(taskDir(tmp, ws.task.taskId), { recursive: true });
    const deps = createMockDeps([ws]);
    runner.init(deps);
    ws.task.state = "judge-evaluating";
    ws.task.judgeNudged = false;
    ws.task.promptSent = true;
    const judgeSessionId = `${ws.id}:${ws.task.judgePanelId}`;
    deps.written.length = 0;

    const handled = runner.onAgentRateLimited(
      judgeSessionId,
      { resetAt: new Date(Date.now() + 3_600_000), needsConfirm: true, providerHint: "claude" },
      "test",
    );
    expect(handled).toBe(true);
    // Enter pressed so the dialog turn ends.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(deps.written.some((w: any) => w.sessionId === judgeSessionId && w.data === "\r")).toBe(true);

    // Verdict still missing + hold active → a Stop must NOT nudge.
    deps.written.length = 0;
    runner.onAgentIdle(judgeSessionId, "hook:stop");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(ws.task.judgeNudged).toBe(false);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(deps.written.filter((w: any) => w.sessionId === judgeSessionId).length).toBe(0);
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  test("judge rate-limit with a verdict already on disk processes it immediately", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-judge-rl-verdict-"));
    const runner = new AgentTaskRunner();
    const ws = runner.createTaskWorkspace({
      state: {},
      description: "",
      cwd: tmp,
      parentWorkspaceId: "",
      maxRounds: 3,
    });
    await fs.mkdir(taskDir(tmp, ws.task.taskId), { recursive: true });
    await fs.writeFile(
      path.join(taskDir(tmp, ws.task.taskId), VERDICT_FILE),
      JSON.stringify({ verdict: "complete", reason: "Looks done." }),
    );
    const deps = createMockDeps([ws]);
    runner.init(deps);
    ws.task.state = "judge-evaluating";
    ws.task.promptSent = true;
    ws.task.currentRound = 1;
    ws.task.rounds = [
      { round: 1, startedAt: "", checks: [], judgeVerdict: null, judgeReason: "", action: "judge-requested" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ] as any;
    const judgeSessionId = `${ws.id}:${ws.task.judgePanelId}`;

    runner.onAgentRateLimited(
      judgeSessionId,
      { resetAt: new Date(Date.now() + 3_600_000), needsConfirm: true, providerHint: "claude" },
      "test",
    );
    // A verdict is on disk — the next Stop processes it regardless of the hold.
    runner.onAgentIdle(judgeSessionId, "hook:stop");
    await waitFor(() => ws.task.state === "completed");
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // Krok 1 — the missing-confirmation → retry path (complements the confirm test above).
  test("hook-capable inject re-sends Enter and logs unconfirmed when no UserPromptSubmit arrives", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-inject-retry-"));
    const prevTimeout = AgentTaskRunner.SUBMIT_CONFIRM_TIMEOUT_MS;
    AgentTaskRunner.SUBMIT_CONFIRM_TIMEOUT_MS = 50; // keep the 3-attempt path fast
    const runner = new AgentTaskRunner();
    try {
      const ws = runner.createTaskWorkspace({
        state: {},
        description: "Short task",
        cwd: tmp,
        parentWorkspaceId: "",
        maxRounds: 3,
        workerProvider: { providerId: "claude", model: "sonnet" }, // paste style
      });
      await fs.mkdir(taskDir(tmp, ws.task.taskId), { recursive: true });

      const deps = createMockDeps([ws]);
      deps.isSessionHookCapable = () => true; // hook-capable → verified-inject path
      runner.init(deps);
      ws.task.state = "paused";
      ws.task.promptSent = false;
      deps.written.length = 0;

      const workerSessionId = `${ws.id}:${ws.task.workerPanelId}`;
      runner.resumeTask(ws.id);

      // Confirmation never arrives → the inject re-sends Enter MAX_RESUBMITS times,
      // then records prompt-submit-unconfirmed.
      await waitFor(async () => {
        const events = await readTaskLogEvents(tmp, ws.task.taskId);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return events.some((e: any) => e.event === "prompt-submit-unconfirmed");
      });

      // Initial submit Enter (attempt 0) + MAX_RESUBMITS re-sends, none confirmed.
      const enters = deps.written // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((w: any) => w.sessionId === workerSessionId && w.data === "\r");
      expect(enters.length).toBe(1 + AgentTaskRunner.MAX_RESUBMITS);
      expect(ws.task.promptSent).toBe(true);
    } finally {
      AgentTaskRunner.SUBMIT_CONFIRM_TIMEOUT_MS = prevTimeout;
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // Krok 5 — an unconsumed verdict is logged (verdict-discarded), not blind-cleared.
  test("evaluateWorkerBody logs verdict-discarded for an unconsumed verdict before a fresh judge run", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-verdict-discard-"));
    const runner = new AgentTaskRunner();
    try {
      const ws = runner.createTaskWorkspace({
        state: {},
        description: "Real task",
        cwd: tmp,
        parentWorkspaceId: "",
        maxRounds: 3,
      });
      const dir = taskDir(tmp, ws.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      // Checks pass: no WORK_LOCK, TODO sections empty.
      await fs.writeFile(
        path.join(dir, TODO_FILE),
        "# TODO\n\n## To Do\n\n## In Progress\n\n## Blocked\n\n## Done\n",
        "utf8",
      );
      // A judge wrote a verdict that was never consumed (e.g. it landed during a pause).
      await fs.writeFile(
        path.join(dir, VERDICT_FILE),
        JSON.stringify({ verdict: "continue", reason: "leftover from a previous round" }),
        "utf8",
      );

      const deps = createMockDeps([ws]);
      runner.init(deps);
      ws.task.state = "running";
      ws.task.promptSent = true;
      ws.task.currentRound = 1;

      const workerSessionId = `${ws.id}:${ws.task.workerPanelId}`;
      runner.onAgentIdle(workerSessionId, "hook:stop");

      // The discard is logged (so an hour of judge work isn't lost silently)…
      await waitFor(async () => {
        const events = await readTaskLogEvents(tmp, ws.task.taskId);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return events.some((e: any) => e.event === "verdict-discarded");
      });
      const events = await readTaskLogEvents(tmp, ws.task.taskId);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const discarded = events.find((e: any) => e.event === "verdict-discarded");
      expect(discarded.detail).toContain("continue");
      // …and the stale verdict is then cleared so the fresh judge run starts clean.
      await waitFor(() =>
        fs
          .access(path.join(dir, VERDICT_FILE))
          .then(() => false)
          .catch(() => true),
      );
      // Let the judge phase settle so teardown doesn't race the eval flow.
      await waitFor(() => ws.task.state === "judge-evaluating", { timeoutMs: 8000 });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // Krok 8 — fs.watch backstop processes a verdict written without an idle hook.
  test("watcher backstop processes a verdict.json written with no judge idle hook", async () => {
    const prevGrace = AgentTaskRunner.WATCH_VERDICT_GRACE_MS;
    AgentTaskRunner.WATCH_VERDICT_GRACE_MS = 50; // short grace for the test
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-watch-verdict-"));
    const runner = new AgentTaskRunner();
    try {
      const ws = runner.createTaskWorkspace({
        state: {},
        description: "Real task",
        cwd: tmp,
        parentWorkspaceId: "",
        maxRounds: 3,
      });
      const dir = taskDir(tmp, ws.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      // Checks pass → judge gets invoked → state becomes judge-evaluating and the
      // watcher arms over the task dir.
      await fs.writeFile(
        path.join(dir, TODO_FILE),
        "# TODO\n\n## To Do\n\n## In Progress\n\n## Blocked\n\n## Done\n",
        "utf8",
      );

      const deps = createMockDeps([ws]);
      runner.init(deps);
      ws.task.state = "running";
      ws.task.promptSent = true;
      ws.task.currentRound = 1;

      const workerSessionId = `${ws.id}:${ws.task.workerPanelId}`;
      runner.onAgentIdle(workerSessionId, "hook:stop");
      await waitFor(() => ws.task.state === "judge-evaluating");

      // The judge writes a verdict but NO idle hook fires (incident C: judge stuck
      // at a rate-limit dialog). Only the watcher can rescue it.
      await fs.writeFile(
        path.join(dir, VERDICT_FILE),
        JSON.stringify({ verdict: "complete", reason: "All good." }),
        "utf8",
      );

      await waitFor(() => ws.task.state === "completed", { timeoutMs: 8000 });
      const events = await readTaskLogEvents(tmp, ws.task.taskId);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(events.some((e: any) => e.event === "watcher-verdict")).toBe(true);
    } finally {
      AgentTaskRunner.WATCH_VERDICT_GRACE_MS = prevGrace;
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // Krok 8 — when the idle hook arrives first, the watcher must NOT double-process.
  test("watcher backstop does not duplicate a verdict already handled by an idle hook", async () => {
    const prevGrace = AgentTaskRunner.WATCH_VERDICT_GRACE_MS;
    AgentTaskRunner.WATCH_VERDICT_GRACE_MS = 50;
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-watch-dup-"));
    const runner = new AgentTaskRunner();
    try {
      const ws = runner.createTaskWorkspace({
        state: {},
        description: "Real task",
        cwd: tmp,
        parentWorkspaceId: "",
        maxRounds: 3,
      });
      const dir = taskDir(tmp, ws.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, TODO_FILE),
        "# TODO\n\n## To Do\n\n## In Progress\n\n## Blocked\n\n## Done\n",
        "utf8",
      );

      const deps = createMockDeps([ws]);
      runner.init(deps);
      ws.task.state = "running";
      ws.task.promptSent = true;
      ws.task.currentRound = 1;

      const workerSessionId = `${ws.id}:${ws.task.workerPanelId}`;
      runner.onAgentIdle(workerSessionId, "hook:stop");
      await waitFor(() => ws.task.state === "judge-evaluating");

      // Verdict written AND the idle hook fires immediately → the hook processes it.
      await fs.writeFile(
        path.join(dir, VERDICT_FILE),
        JSON.stringify({ verdict: "complete", reason: "All good." }),
        "utf8",
      );
      const judgeSessionId = `${ws.id}:${ws.task.judgePanelId}`;
      runner.onAgentIdle(judgeSessionId, "hook:stop");
      await waitFor(() => ws.task.state === "completed");

      // Let the (debounced 500ms + 50ms grace) watcher window elapse; it must
      // re-check disk/state and no-op since the round is already judged.
      await new Promise((resolve) => setTimeout(resolve, 800));
      const events = await readTaskLogEvents(tmp, ws.task.taskId);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const verdictEvents = events.filter((e: any) => e.event === "judge-verdict");
      expect(verdictEvents.length).toBe(1); // processed exactly once
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(events.some((e: any) => e.event === "watcher-verdict")).toBe(false);
    } finally {
      AgentTaskRunner.WATCH_VERDICT_GRACE_MS = prevGrace;
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // Krok 11 — the shower directive goes through #injectPrompt, so it respects the
  // per-provider injection strategy (Copilot = type style, char-by-char).
  test("shower directive is injected via #injectPrompt with the per-provider strategy", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-shower-inject-"));
    const runner = new AgentTaskRunner();
    try {
      const ws = runner.createTaskWorkspace({
        state: {},
        description: "Real task",
        cwd: tmp,
        parentWorkspaceId: "",
        maxRounds: 5,
        workerProvider: { providerId: "copilot", model: "gpt-5.4" }, // type style
      });
      const dir = taskDir(tmp, ws.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      // WORK_LOCK present → checks fail → re-prompt branch; showerInterval forces
      // a shower this round. Pre-write the handoff so the shower wait resolves.
      await fs.writeFile(path.join(dir, WORK_LOCK_FILE), "work remains", "utf8");
      await fs.writeFile(path.join(dir, HANDOFF_FILE), "## Handoff\nProgress so far.", "utf8");

      const deps = createMockDeps([ws]);
      runner.init(deps);
      ws.task.state = "running";
      ws.task.promptSent = true;
      ws.task.currentRound = 1;
      ws.task.showerInterval = 1; // shower every round
      ws.task.lastShowerRound = 0;
      deps.written.length = 0;

      const workerSessionId = `${ws.id}:${ws.task.workerPanelId}`;
      runner.onAgentIdle(workerSessionId, "hook:stop");

      // The directive is streamed character-by-character (type style). Wait
      // until enough has been typed to spell out the SHOWER_REQUEST reference.
      await waitFor(
        () => {
          const reconstructed = deps.written // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .filter((w: any) => w.sessionId === workerSessionId)
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .map((w: any) => w.data)
            .join("");
          return reconstructed.includes("SHOWER_REQUEST");
        },
        { timeoutMs: 10000 },
      );
      const writes = deps.written // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((w: any) => w.sessionId === workerSessionId);
      // Many single-char writes, never one bulk write — proves type style was
      // used. The old raw write would have been one bulk write regardless of
      // provider, so this is what distinguishes "via #injectPrompt" from before.
      expect(writes.length).toBeGreaterThan(12);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const bulk = writes.find((w: any) => typeof w.data === "string" && w.data.length > 5);
      expect(bulk).toBeUndefined();

      // lastShowerRound advances before the request file is removed and the
      // completion event is appended. Teardown must wait for that final write.
      await waitFor(
        async () => {
          if (ws.task.lastShowerRound !== ws.task.currentRound || ws.task.state !== "running") return false;
          const events = await readTaskLogEvents(tmp, ws.task.taskId);
          return events.some((entry) => entry.event === "shower-completed" && entry.round === ws.task.currentRound);
        },
        { timeoutMs: 20000 },
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 25000);

  // showerInterval: 0 must truly disable shower mode. `0 || DEFAULT_SHOWER_INTERVAL`
  // silently falls back to the default (0 is falsy), so a round count that clears
  // the default threshold would wrongly trigger a shower even though the task
  // explicitly disabled it (this is what attached/Companion tasks rely on).
  test("showerInterval: 0 disables shower mode even past the default threshold", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-shower-disabled-"));
    const runner = new AgentTaskRunner();
    try {
      const ws = runner.createTaskWorkspace({
        state: {},
        description: "Real task",
        cwd: tmp,
        parentWorkspaceId: "",
        maxRounds: 99,
      });
      const dir = taskDir(tmp, ws.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      // WORK_LOCK present → checks fail → re-prompt branch, which is where
      // #shouldShower is consulted.
      await fs.writeFile(path.join(dir, WORK_LOCK_FILE), "work remains", "utf8");

      const deps = createMockDeps([ws]);
      runner.init(deps);
      ws.task.state = "running";
      ws.task.promptSent = true;
      // Default shower interval is 5; round 5 with lastShowerRound 0 would
      // trigger a shower under the falsy-0 bug even though it's disabled here.
      ws.task.currentRound = 5;
      ws.task.showerInterval = 0;
      ws.task.lastShowerRound = 0;

      const workerSessionId = `${ws.id}:${ws.task.workerPanelId}`;
      runner.onAgentIdle(workerSessionId, "hook:stop");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await waitFor(() => ws.task.state === "running" && (ws.task.rounds[0] as any)?.action === "running");

      expect(ws.task.lastShowerRound || 0).toBe(0);
      const events = await readTaskLogEvents(tmp, ws.task.taskId);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(events.some((e: any) => e.event === "shower-started")).toBe(false);
      const reprompt = deps.written // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((w: any) => w.sessionId === workerSessionId)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .map((w: any) => w.data)
        .join("");
      expect(reprompt).not.toContain("SHOWER_REQUEST");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // Krok 12 — judge-requested → pause → resume must reactivate the same-round chip,
  // not push a duplicate (the "ROUNDS 1 1" bug).
  test("ensureRunningRound reactivates the same-round chip after pause/resume (no duplicate)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-round-dup-"));
    const runner = new AgentTaskRunner();
    try {
      const ws = runner.createTaskWorkspace({
        state: {},
        description: "Real task",
        cwd: tmp,
        parentWorkspaceId: "",
        maxRounds: 3,
      });
      const dir = taskDir(tmp, ws.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      // WORK_LOCK present → re-prompt branch (fast, no judge/clear); no shower.
      await fs.writeFile(path.join(dir, WORK_LOCK_FILE), "work remains", "utf8");

      const deps = createMockDeps([ws]);
      runner.init(deps);
      // Round 1 ended judge-requested; the task was then paused (incident A).
      ws.task.currentRound = 1;
      ws.task.showerInterval = 0; // disable shower
      ws.task.promptSent = true;
      ws.task.state = "paused";
      ws.task.pausedFromState = "judge-evaluating";
      ws.task.rounds = [
        {
          round: 1,
          startedAt: new Date().toISOString(),
          checks: [],
          judgeVerdict: null,
          judgeReason: "",
          action: "judge-requested",
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any;
      deps.written.length = 0;

      const workerSessionId = `${ws.id}:${ws.task.workerPanelId}`;
      runner.resumeTask(ws.id); // → re-run evaluation → ensureRunningRound

      // Wait until eval finishes re-prompting the worker: the round settles back
      // to "running" (set right after the re-prompt inject) with state "running".
      await waitFor(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        () => ws.task.state === "running" && (ws.task.rounds[0] as any)?.action === "running",
      );
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(deps.written.some((w: any) => w.sessionId === workerSessionId)).toBe(true);

      // Exactly one chip for round 1 — reactivated, not duplicated.
      expect(ws.task.rounds.length).toBe(1);
      expect(ws.task.rounds[0].round).toBe(1);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // Krok 2 / Test 3 — once nudged, a real Stop while the judge is provably busy
  // must NOT give up and pause (premature pause was incident A).
  test("judge busy at verdict-missing give-up does NOT pause", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-judge-busy-"));
    const runner = new AgentTaskRunner();
    try {
      const ws = runner.createTaskWorkspace({
        state: {},
        description: "Real task",
        cwd: tmp,
        parentWorkspaceId: "",
        maxRounds: 3,
      });
      await fs.mkdir(taskDir(tmp, ws.task.taskId), { recursive: true });
      const deps = createMockDeps([ws]);
      const judgeSessionId = `${ws.id}:${ws.task.judgePanelId}`;
      deps.isSessionBusy = (sid: string) => sid === judgeSessionId; // judge still working
      runner.init(deps);
      ws.task.state = "judge-evaluating";
      ws.task.judgeNudged = true; // already nudged; this is the give-up gate
      ws.task.promptSent = true;

      // Real Stop, verdict still missing, but judge is busy → keep waiting.
      runner.onAgentIdle(judgeSessionId, "hook:stop");
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(ws.task.state).toBe("judge-evaluating"); // not paused
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // Krok 3 / Test 5 — resume from paused(judge-evaluating) with no verdict re-runs
  // the evaluation and injects a fresh, self-contained JUDGE prompt (not a nudge,
  // not a worker re-prompt) because the checks pass (WORK_LOCK is gone).
  test("resume from judge-evaluating with no verdict re-injects a fresh judge prompt", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-resume-judge-prompt-"));
    const runner = new AgentTaskRunner();
    try {
      const ws = runner.createTaskWorkspace({
        state: {},
        description: "Real task",
        cwd: tmp,
        parentWorkspaceId: "",
        maxRounds: 3,
      });
      const dir = taskDir(tmp, ws.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      // Checks pass: no WORK_LOCK, empty TODO sections. No verdict on disk.
      await fs.writeFile(
        path.join(dir, TODO_FILE),
        "# TODO\n\n## To Do\n\n## In Progress\n\n## Blocked\n\n## Done\n",
        "utf8",
      );

      const deps = createMockDeps([ws]);
      runner.init(deps);
      ws.task.currentRound = 1;
      ws.task.promptSent = true;
      ws.task.state = "paused";
      ws.task.pausedFromState = "judge-evaluating";
      ws.task.rounds = [
        {
          round: 1,
          startedAt: new Date().toISOString(),
          checks: [],
          judgeVerdict: null,
          judgeReason: "",
          action: "judge-requested",
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any;
      deps.written.length = 0;

      const workerSessionId = `${ws.id}:${ws.task.workerPanelId}`;
      const judgeSessionId = `${ws.id}:${ws.task.judgePanelId}`;
      runner.resumeTask(ws.id);

      // The judge session receives a fresh prompt and the task lands in
      // judge-evaluating — i.e. the evaluation was re-run, not a context-less nudge.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await waitFor(() => deps.written.some((w: any) => w.sessionId === judgeSessionId), { timeoutMs: 8000 });
      await waitFor(() => ws.task.state === "judge-evaluating", { timeoutMs: 8000 });
      // The worker is NOT re-prompted (checks passed → judge, not worker).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(deps.written.some((w: any) => w.sessionId === workerSessionId)).toBe(false);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // Krok 9b / Test 12b — when the judge rate-limit hold expires and the verdict is
  // still missing, the judge is re-prompted to continue its evaluation.
  test("judge rate-limit resume re-injects a continue-evaluation prompt when the verdict is missing", async () => {
    const prevMargin = AgentTaskRunner.RATE_LIMIT_RESUME_MARGIN_MS;
    AgentTaskRunner.RATE_LIMIT_RESUME_MARGIN_MS = 30; // fire the scheduled resume fast
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-judge-rl-resume-"));
    const runner = new AgentTaskRunner();
    try {
      const ws = runner.createTaskWorkspace({
        state: {},
        description: "Real task",
        cwd: tmp,
        parentWorkspaceId: "",
        maxRounds: 3,
      });
      await fs.mkdir(taskDir(tmp, ws.task.taskId), { recursive: true });
      const deps = createMockDeps([ws]);
      runner.init(deps);
      ws.task.state = "judge-evaluating";
      ws.task.promptSent = true;
      const judgeSessionId = `${ws.id}:${ws.task.judgePanelId}`;

      runner.onAgentRateLimited(
        judgeSessionId,
        { resetAt: new Date(Date.now() + 10), needsConfirm: true, providerHint: "claude" },
        "test",
      );
      deps.written.length = 0; // drop the Enter press; watch only the resume inject

      // Hold expires (margin shortened) → no verdict on disk → continue-eval re-inject.
      await waitFor(
        () =>
          deps.written.some(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (w: any) =>
              w.sessionId === judgeSessionId &&
              typeof w.data === "string" &&
              w.data.includes("Continue your evaluation"),
          ),
        { timeoutMs: 4000 },
      );
      expect(ws.task.state).toBe("judge-evaluating");
    } finally {
      AgentTaskRunner.RATE_LIMIT_RESUME_MARGIN_MS = prevMargin;
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // Krok 9b — the judge shares the worker's retry cap + hard-stop via a per-role
  // #rateLimitCtx. After MAX_RATE_LIMIT_RETRIES consecutive judge limit hits the
  // task pauses from judge-evaluating with an urgent alert (no infinite re-prompt).
  test("judge rate-limit retry cap pauses the task after MAX consecutive hits", async () => {
    const prevMargin = AgentTaskRunner.RATE_LIMIT_RESUME_MARGIN_MS;
    AgentTaskRunner.RATE_LIMIT_RESUME_MARGIN_MS = 20; // fire each scheduled resume fast
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-judge-rl-cap-"));
    const runner = new AgentTaskRunner();
    try {
      const ws = runner.createTaskWorkspace({
        state: {},
        description: "Real task",
        cwd: tmp,
        parentWorkspaceId: "",
        maxRounds: 3,
      });
      await fs.mkdir(taskDir(tmp, ws.task.taskId), { recursive: true }); // verdict stays missing
      const deps = createMockDeps([ws]);
      runner.init(deps);
      ws.task.state = "judge-evaluating";
      ws.task.promptSent = true;
      const judgeSessionId = `${ws.id}:${ws.task.judgePanelId}`;

      // Each hit increments the judge retry counter; the scheduled resume between
      // hits clears the judge timer so the next hit counts as a fresh retry. The
      // (MAX+1)th hit trips the cap.
      for (let i = 1; i <= AgentTaskRunner.MAX_RATE_LIMIT_RETRIES + 1; i++) {
        runner.onAgentRateLimited(
          judgeSessionId,
          { resetAt: new Date(Date.now() + 10), needsConfirm: true, providerHint: "claude" },
          "test",
        );
        if (ws.task.state === "paused") break;
        await new Promise((r) => setTimeout(r, 200));
      }

      expect(ws.task.state).toBe("paused");
      // Krok 4 — paused from judge-evaluating so a Continue reads the verdict.
      expect(ws.task.pausedFromState).toBe("judge-evaluating");
      // raiseTaskAlert maps failed → urgent alert with detail "task-failed: ...".
      const failed = deps.alerts.find(
        (a: { detail: string; urgency: string }) =>
          a.urgency === "urgent" && typeof a.detail === "string" && a.detail.startsWith("task-failed"),
      );
      expect(failed).toBeDefined();
    } finally {
      AgentTaskRunner.RATE_LIMIT_RESUME_MARGIN_MS = prevMargin;
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // Regression test for the worker/judge rate-limit unification: both paths now
  // share one #rateLimitTimers map and go through the same #handleRateLimited
  // core, keyed throughout via #rlKey(workspaceId, role). This proves the two
  // roles still accumulate retries independently — a worker hit must not eat
  // into the judge's retry budget (or vice versa), which is exactly the kind of
  // bug a careless "just merge the maps" refactor could introduce.
  test("worker and judge rate-limit retry counters stay independent under the unified per-role timer map", async () => {
    const prevMargin = AgentTaskRunner.RATE_LIMIT_RESUME_MARGIN_MS;
    AgentTaskRunner.RATE_LIMIT_RESUME_MARGIN_MS = 20; // fire each scheduled resume fast
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-rl-independent-"));
    const runner = new AgentTaskRunner();
    try {
      const ws = runner.createTaskWorkspace({
        state: {},
        description: "Real task",
        cwd: tmp,
        parentWorkspaceId: "",
        maxRounds: 3,
      });
      await fs.mkdir(taskDir(tmp, ws.task.taskId), { recursive: true }); // verdict stays missing
      const deps = createMockDeps([ws]);
      runner.init(deps);
      ws.task.state = "running";
      ws.task.promptSent = true;
      const workerSessionId = `${ws.id}:${ws.task.workerPanelId}`;
      const judgeSessionId = `${ws.id}:${ws.task.judgePanelId}`;

      // Drive the WORKER to exactly MAX_RATE_LIMIT_RETRIES hits — right up to,
      // but not over, its cap.
      for (let i = 1; i <= AgentTaskRunner.MAX_RATE_LIMIT_RETRIES; i++) {
        runner.onWorkerRateLimited(workerSessionId, {
          resetAt: new Date(Date.now() + 10),
          needsConfirm: true,
          providerHint: "claude" as const,
        });
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(ws.task.state).toBe("running");

      // Now drive the JUDGE, in the SAME workspace, to exactly MAX hits too. If
      // the unification had accidentally shared one ctx/timer key between
      // roles, the judge's first hit here would already read the worker's
      // exhausted retry count and trip the cap early.
      for (let i = 1; i <= AgentTaskRunner.MAX_RATE_LIMIT_RETRIES; i++) {
        runner.onAgentRateLimited(
          judgeSessionId,
          { resetAt: new Date(Date.now() + 10), needsConfirm: true, providerHint: "claude" },
          "test",
        );
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(ws.task.state).toBe("running");

      // One more worker hit trips ONLY the worker's cap.
      runner.onWorkerRateLimited(workerSessionId, {
        resetAt: new Date(Date.now() + 10),
        needsConfirm: true,
        providerHint: "claude" as const,
      });
      expect(ws.task.state).toBe("paused");
      expect(ws.task.pausedFromState).toBe("running");

      // One more judge hit (its own (MAX+1)th) independently trips the judge's
      // cap too, overwriting pausedFromState to "judge-evaluating" — proving
      // the judge's retry count kept accumulating on its own key the whole
      // time and was untouched by the worker's cap trip above.
      const handled = runner.onAgentRateLimited(
        judgeSessionId,
        { resetAt: new Date(Date.now() + 10), needsConfirm: true, providerHint: "claude" },
        "test",
      );
      expect(handled).toBe(true);
      expect(ws.task.pausedFromState).toBe("judge-evaluating");
    } finally {
      AgentTaskRunner.RATE_LIMIT_RESUME_MARGIN_MS = prevMargin;
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // Krok 9c — detection-independent backstop: a run of near-instant worker turns
  // ("Cogitated/Worked for 0s") logs a heuristic warning even without detection.
  test("worker short-turn streak logs a heuristic rate-limit warning", async () => {
    const prevMs = AgentTaskRunner.SHORT_WORKER_TURN_MS;
    AgentTaskRunner.SHORT_WORKER_TURN_MS = 60_000; // any quick test turn counts as "short"
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-short-turns-"));
    const runner = new AgentTaskRunner();
    try {
      const ws = runner.createTaskWorkspace({
        state: {},
        description: "Real task",
        cwd: tmp,
        parentWorkspaceId: "",
        maxRounds: 99,
      });
      const dir = taskDir(tmp, ws.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      // WORK_LOCK present → checks fail → worker re-prompt loop (no judge, no shower).
      await fs.writeFile(path.join(dir, WORK_LOCK_FILE), "work remains", "utf8");
      const deps = createMockDeps([ws]);
      runner.init(deps);
      ws.task.state = "running";
      ws.task.promptSent = true;
      ws.task.currentRound = 1;
      ws.task.showerInterval = 0;
      const workerSessionId = `${ws.id}:${ws.task.workerPanelId}`;

      // Drive several quick worker turns; each idle → eval → re-prompt → next idle.
      // Wait for the full cycle (re-prompt written, then state back to "running")
      // so the next idle isn't swallowed mid-evaluation.
      for (let i = 0; i < 6; i++) {
        const before = deps.written // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .filter((w: any) => w.sessionId === workerSessionId).length;
        runner.onAgentIdle(workerSessionId, "hook:stop");
        await waitFor(
          () =>
            deps.written // eslint-disable-next-line @typescript-eslint/no-explicit-any
              .filter((w: any) => w.sessionId === workerSessionId).length > before,
          { timeoutMs: 5000 },
        );
        await waitFor(() => ws.task.state === "running", { timeoutMs: 5000 });
        await new Promise((resolve) => setTimeout(resolve, 30)); // let #evaluating release
      }

      const events = await readTaskLogEvents(tmp, ws.task.taskId);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(events.some((e: any) => e.event === "worker-short-turns")).toBe(true);
    } finally {
      AgentTaskRunner.SHORT_WORKER_TURN_MS = prevMs;
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 20000);
});

describe("attached capture readiness", () => {
  test("nudges once when capture files are still missing", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-capture-nudge-"));
    const runner = new AgentTaskRunner();
    try {
      const primary = {
        id: "primary",
        kind: "terminal",
        cwd: tmp,
        profileId: "default",
        panels: [{ id: "primary-panel", cwd: tmp, command: "claude" }],
      } as unknown as WorkspaceState;
      const ws = runner.createCompanionTaskWorkspace({
        state: { workspaces: [primary] },
        workerWorkspaceId: primary.id,
        workerPanelId: "primary-panel",
        companionRole: "reviewer",
        companionProvider: { providerId: "claude", model: "sonnet" },
      });
      ws.task.state = "paused";
      ws.task.pausedFromState = "capturing-context";
      ws.task.captureStartedAt = new Date().toISOString();
      const deps = createMockDeps([primary, ws]);
      const written = deps.written as Array<{ sessionId: string; data: string }>;
      runner.init(deps);

      const sessionId = `${primary.id}:${ws.task.workerPanelId}`;
      expect(runner.resumeTask(ws.id)).toBe(true);
      await waitFor(() => written.some((w) => w.sessionId === sessionId && w.data.includes("CONTEXT.md/HANDOFF.md")));
      expect(ws.task.captureNudged).toBe(true);
      expect(ws.task.state).toBe("capturing-context");
      expect(written.filter((w) => w.sessionId === sessionId && w.data.includes("CONTEXT.md/HANDOFF.md"))).toHaveLength(
        1,
      );
    } finally {
      runner.dispose();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("resetTask", () => {
  /** A task workspace whose on-disk task directory really exists — reset
   *  recreates WORK_LOCK there BEFORE it touches the task record, so a reset
   *  against a directory that isn't there is refused (see the transactional
   *  test at the end of this block). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function createTaskWorkspaceOnDisk(runner: any): Promise<{ ws: any; tmp: string }> {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-reset-"));
    const ws = createTaskWorkspace(runner, { cwd: tmp });
    await fs.mkdir(taskDir(tmp, ws.task.taskId), { recursive: true });
    return { ws, tmp };
  }

  test("resets a failed task to idle", async () => {
    const runner = new AgentTaskRunner();
    const { ws, tmp } = await createTaskWorkspaceOnDisk(runner);
    const deps = createMockDeps([ws]);
    runner.init(deps);

    try {
      ws.task.state = "failed";
      ws.task.currentRound = 5;
      ws.task.rounds = [{ round: 1 }, { round: 2 }];
      ws.task.pausedFromState = "evaluating";

      const result = await runner.resetTask(ws.id);
      expect(result).toBe(true);
      expect(ws.task.state).toBe("idle");
      expect(ws.task.currentRound).toBe(0);
      expect(ws.task.rounds).toEqual([]);
      expect(ws.task.promptSent).toBe(false);
      expect(ws.task.pausedFromState).toBe("");
      await expect(fs.readFile(path.join(taskDir(tmp, ws.task.taskId), WORK_LOCK_FILE), "utf8")).resolves.toContain(
        "Work remains",
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test("returns false for running task", async () => {
    const runner = new AgentTaskRunner();
    const ws = createTaskWorkspace(runner);
    const deps = createMockDeps([ws]);
    runner.init(deps);

    ws.task.state = "running";
    const result = await runner.resetTask(ws.id);
    expect(result).toBe(false);
  });

  test("flags the task to clear Worker + Judge context on next start", async () => {
    // Reset by itself doesn't kill agent sessions (we keep them warm to avoid
    // a slow restart), so we mark the task and let startTask emit /clear once
    // — otherwise the agents would re-run with stale memory of the previous
    // attempt, which is confusing especially if the user edited the brief.
    const runner = new AgentTaskRunner();
    const { ws, tmp } = await createTaskWorkspaceOnDisk(runner);
    const deps = createMockDeps([ws]);
    runner.init(deps);

    try {
      ws.task.state = "completed";
      expect(ws.task.needsContextClear).toBeFalsy();

      const result = await runner.resetTask(ws.id);
      expect(result).toBe(true);
      expect(ws.task.needsContextClear).toBe(true);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // V5 review, §"P1", oprava "fresh musí být transakční": the WORK_LOCK write
  // used to run LAST, after the task record had already been emptied, and its
  // failure was swallowed. That left a task that was neither reset nor
  // resettable — `idle` is not in `resettable`, so the retry was refused.
  test("a reset whose WORK_LOCK cannot be written is refused and changes nothing", async () => {
    const runner = new AgentTaskRunner();
    // No directory on disk at all, so the WORK_LOCK write fails.
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-reset-fail-"));
    const ws = createTaskWorkspace(runner, { cwd: path.join(tmp, "not-created") });
    const deps = createMockDeps([ws]);
    runner.init(deps);

    try {
      ws.task.state = "paused";
      ws.task.currentRound = 4;
      ws.task.rounds = [{ round: 1 }, { round: 2 }];
      ws.task.promptSent = true;

      expect(await runner.resetTask(ws.id)).toBe(false);
      expect(ws.task.state).toBe("paused");
      expect(ws.task.currentRound).toBe(4);
      expect(ws.task.rounds).toHaveLength(2);
      expect(ws.task.promptSent).toBe(true);

      // Still resettable, so the retry is a real retry.
      await fs.mkdir(taskDir(path.join(tmp, "not-created"), ws.task.taskId), { recursive: true });
      expect(await runner.resetTask(ws.id)).toBe(true);
      expect(ws.task.state).toBe("idle");
      expect(ws.task.rounds).toEqual([]);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("startTask after reset — context clearing", () => {
  test("emits /clear to both Worker and Judge sessions before injecting the initial prompt, then unsets the flag", async () => {
    const runner = new AgentTaskRunner();
    const ws = createTaskWorkspace(runner);
    // Simulate post-reset state: idle, no rounds, flag set.
    ws.task.state = "idle";
    ws.task.rounds = [];
    ws.task.promptSent = false;
    ws.task.needsContextClear = true;

    const deps = createMockDeps([ws]);
    runner.init(deps);

    await runner.startTask(ws.id);

    const workerSessionId = `${ws.id}:${ws.task.workerPanelId}`;
    const judgeSessionId = `${ws.id}:${ws.task.judgePanelId}`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const workerWrites = deps.written.filter((w: any) => w.sessionId === workerSessionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const judgeWrites = deps.written.filter((w: any) => w.sessionId === judgeSessionId);

    // Both sessions saw `/clear` before any other content.
    expect(workerWrites[0]?.data).toContain("/clear");
    expect(judgeWrites[0]?.data).toContain("/clear");
    // Flag was consumed so a follow-up start (e.g. user runs another task or
    // resumes mid-flight) doesn't double-clear and wipe in-flight context.
    expect(ws.task.needsContextClear).toBe(false);
  });

  test("does NOT clear context on a fresh start (flag never set)", async () => {
    const runner = new AgentTaskRunner();
    const ws = createTaskWorkspace(runner);
    const deps = createMockDeps([ws]);
    runner.init(deps);

    expect(ws.task.needsContextClear).toBeFalsy();
    await runner.startTask(ws.id);

    const workerSessionId = `${ws.id}:${ws.task.workerPanelId}`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const workerWrites = deps.written.filter((w: any) => w.sessionId === workerSessionId);
    // First write should be the prompt itself (or its file-injection
    // directive), not a `/clear`.
    expect(workerWrites[0]?.data ?? "").not.toContain("/clear");
  });
});

describe("reconcileOnStartup", () => {
  test("pauses tasks left in running state from previous session", () => {
    const runner = new AgentTaskRunner();
    const ws = createTaskWorkspace(runner);
    ws.task.state = "running";
    ws.task.promptSent = true;

    const deps = createMockDeps([ws]);
    runner.init(deps); // reconcile runs inside init

    expect(ws.task.state).toBe("paused");
    // No broadcastState during init — runtime isn't fully initialized yet
    expect(deps.broadcastState).not.toHaveBeenCalled();
  });

  test("pauses tasks left in evaluating state", () => {
    const runner = new AgentTaskRunner();
    const ws = createTaskWorkspace(runner);
    ws.task.state = "evaluating";

    const deps = createMockDeps([ws]);
    runner.init(deps);

    expect(ws.task.state).toBe("paused");
  });

  test("pauses tasks left in judge-evaluating state", () => {
    const runner = new AgentTaskRunner();
    const ws = createTaskWorkspace(runner);
    ws.task.state = "judge-evaluating";

    const deps = createMockDeps([ws]);
    runner.init(deps);

    expect(ws.task.state).toBe("paused");
  });

  test("does not touch idle, paused, completed, or failed tasks", () => {
    const runner = new AgentTaskRunner();
    const idle = createTaskWorkspace(runner);
    const paused = createTaskWorkspace(runner);
    const completed = createTaskWorkspace(runner);
    const failed = createTaskWorkspace(runner);

    idle.task.state = "idle";
    paused.task.state = "paused";
    completed.task.state = "completed";
    failed.task.state = "failed";

    const deps = createMockDeps([idle, paused, completed, failed]);
    runner.init(deps);

    expect(idle.task.state).toBe("idle");
    expect(paused.task.state).toBe("paused");
    expect(completed.task.state).toBe("completed");
    expect(failed.task.state).toBe("failed");
    expect(deps.broadcastState).not.toHaveBeenCalled();
  });

  test("pauses tasks left in refreshing state", () => {
    const runner = new AgentTaskRunner();
    const ws = createTaskWorkspace(runner);
    ws.task.state = "refreshing";

    const deps = createMockDeps([ws]);
    runner.init(deps);

    expect(ws.task.state).toBe("paused");
  });

  test("records pausedFromState so resume returns to the right phase", () => {
    const runner = new AgentTaskRunner();
    const judgeWs = createTaskWorkspace(runner);
    const workerWs = createTaskWorkspace(runner);
    judgeWs.task.state = "judge-evaluating";
    workerWs.task.state = "running";

    const deps = createMockDeps([judgeWs, workerWs]);
    runner.init(deps);

    // Both are paused, but pausedFromState lets resumeTask drop back into the
    // correct phase — judge resumes to judge-evaluating, worker to running.
    expect(judgeWs.task.pausedFromState).toBe("judge-evaluating");
    expect(workerWs.task.pausedFromState).toBe("running");
  });

  test("getStartupRecoveryCandidates returns one record per recovered task", () => {
    const runner = new AgentTaskRunner();
    const a = createTaskWorkspace(runner);
    const b = createTaskWorkspace(runner);
    const inert = createTaskWorkspace(runner);
    a.task.state = "running";
    a.task.currentRound = 2;
    a.task.maxRounds = 7;
    b.task.state = "judge-evaluating";
    b.task.currentRound = 5;
    b.task.maxRounds = 8;
    inert.task.state = "completed";

    const deps = createMockDeps([a, b, inert]);
    runner.init(deps);

    const candidates = runner.getStartupRecoveryCandidates();
    expect(candidates).toHaveLength(2);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const byWs = new Map<string, any>(candidates.map((c: any) => [c.workspaceId, c]));
    const ca = byWs.get(a.id);
    expect(ca).toBeDefined();
    expect(ca.taskId).toBe(a.task.taskId);
    expect(ca.previousState).toBe("running");
    expect(ca.currentRound).toBe(2);
    expect(ca.maxRounds).toBe(7);
    expect(ca.profileId).toBe("default");

    const cb = byWs.get(b.id);
    expect(cb.previousState).toBe("judge-evaluating");
    expect(cb.currentRound).toBe(5);
  });
});

describe("extractTaskDescription", () => {
  test("extracts description between header and Verification section", () => {
    const md = `# Task

> Created: 2026-04-26 12:00:00 | Project: /tmp/x

Build the user login form.

Make sure errors are inline.

## Verification before completion

> Auto-detected from your project.

- [ ] Run \`npm test\` — must pass

## Rules

- Commit your work
`;
    expect(extractTaskDescription(md)).toBe("Build the user login form.\n\nMake sure errors are inline.");
  });

  test("returns empty string for the no-description placeholder", () => {
    const md = `# Task

> Created: 2026-04-26 12:00:00 | Project: /tmp/x

> No task description provided. Instruct the Worker directly in the terminal,
> or write your task here and press Start.

## Verification before completion

> ...
`;
    expect(extractTaskDescription(md)).toBe("");
  });

  test("falls back to Rules marker when Verification section is removed", () => {
    const md = `# Task

> Created: 2026-04-26 12:00:00 | Project: /tmp/x

Direct task body without verification section.

## Rules

- Commit your work
`;
    expect(extractTaskDescription(md)).toBe("Direct task body without verification section.");
  });

  test("returns full body when no system markers are present", () => {
    const md = `# Task

> Created: 2026-04-26 12:00:00 | Project: /tmp/x

Just the description, nothing else.`;
    expect(extractTaskDescription(md)).toBe("Just the description, nothing else.");
  });

  test("returns empty string for empty input", () => {
    expect(extractTaskDescription("")).toBe("");
  });
});

describe("startTask refreshes description from TASK.md", () => {
  test("uses the on-disk description when the user edits TASK.md after Reset", async () => {
    // Regression: pressing Reset → editing the Assignment tab → pressing Start
    // sent the worker the ORIGINAL description because task.description in
    // memory never picked up the file edit. The fix re-reads TASK.md and
    // updates task.description before building the prompt.
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-start-refresh-"));
    try {
      // Pre-create .git so ensureGitRepo skips real git operations
      await fs.mkdir(path.join(tmp, ".git"), { recursive: true });

      const localRunner = new AgentTaskRunner();
      const ws = createTaskWorkspace(localRunner, { cwd: tmp, description: "Original task description" });

      const dir = taskDir(tmp, ws.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      // Simulate the user rewriting TASK.md via the Assignment tab.
      const newTaskMd = `# Task

> Created: 2026-04-26 12:00:00 | Project: ${tmp}

Brand new task — implement feature Y instead.

## Verification before completion

- [ ] Run \`npm test\` — must pass

## Rules

- Commit your work
`;
      await fs.writeFile(path.join(dir, TASK_FILE), newTaskMd, "utf8");

      const localDeps = createMockDeps([ws]);
      localRunner.init(localDeps);

      // Idle → start
      ws.task.state = "idle";

      const result = await localRunner.startTask(ws.id);
      expect(result).toBe(true);
      expect(ws.task.description).toBe("Brand new task — implement feature Y instead.");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test("keeps in-memory description when TASK.md is missing", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-start-no-task-"));
    try {
      await fs.mkdir(path.join(tmp, ".git"), { recursive: true });

      const localRunner = new AgentTaskRunner();
      const ws = createTaskWorkspace(localRunner, { cwd: tmp, description: "Original task description" });

      // No task dir, no TASK.md
      const localDeps = createMockDeps([ws]);
      localRunner.init(localDeps);

      ws.task.state = "idle";
      const result = await localRunner.startTask(ws.id);
      expect(result).toBe(true);
      // Stale description preserved — better than wiping it to empty.
      expect(ws.task.description).toBe("Original task description");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("WORK_LOCK lifecycle across rounds", () => {
  test("recreates WORK_LOCK before re-prompting worker on judge 'continue' verdict", async () => {
    // Regression: when judge says "continue", the runtime re-prompts the
    // worker for round 2 — but the worker had removed WORK_LOCK at the end of
    // round 1 (that's how it signaled completion). Without recreating it,
    // the worker reads an absent lock at round 2 start and concludes the task
    // is already done. Runtime owns the lock between rounds.
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-worklock-continue-"));
    try {
      await fs.mkdir(path.join(tmp, ".git"), { recursive: true });

      const localRunner = new AgentTaskRunner();
      const ws = createTaskWorkspace(localRunner, { cwd: tmp });

      const dir = taskDir(tmp, ws.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      // Worker finished round 1: WORK_LOCK removed.
      // Judge wrote a "continue" verdict.
      await fs.writeFile(
        path.join(dir, "verdict.json"),
        JSON.stringify({ verdict: "continue", reason: "Missing test for edge case" }),
        "utf8",
      );

      const localDeps = createMockDeps([ws]);
      localRunner.init(localDeps);

      // Set up state as if worker just stopped and judge just finished writing verdict.
      ws.task.state = "paused";
      ws.task.pausedFromState = "judge-evaluating";
      ws.task.currentRound = 1;
      ws.task.promptSent = true;
      ws.task.rounds = [
        { round: 1, startedAt: new Date().toISOString(), checks: [], judgeVerdict: null, judgeReason: "", action: "" },
      ];

      // resumeTask transitions to judge-evaluating and proactively reads the
      // verdict — which routes through #handleJudgeVerdict's continue path.
      const result = localRunner.resumeTask(ws.id);
      expect(result).toBe(true);

      // #handleJudgeVerdict is fire-and-forget; poll until round 2 has started.
      await waitFor(() => ws.task.currentRound === 2);

      // WORK_LOCK must exist — round 2's worker reads it as the "work remains" signal.
      const lockExists = await fs
        .access(path.join(dir, WORK_LOCK_FILE))
        .then(() => true)
        .catch(() => false);
      expect(lockExists).toBe(true);

      expect(ws.task.currentRound).toBe(2);
      expect(ws.task.state).toBe("running");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test("does NOT recreate WORK_LOCK on judge 'complete' verdict", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-worklock-complete-"));
    try {
      await fs.mkdir(path.join(tmp, ".git"), { recursive: true });

      const localRunner = new AgentTaskRunner();
      const ws = createTaskWorkspace(localRunner, { cwd: tmp });

      const dir = taskDir(tmp, ws.task.taskId);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, "verdict.json"),
        JSON.stringify({ verdict: "complete", reason: "All requirements met" }),
        "utf8",
      );

      const localDeps = createMockDeps([ws]);
      localRunner.init(localDeps);

      ws.task.state = "paused";
      ws.task.pausedFromState = "judge-evaluating";
      ws.task.currentRound = 1;
      ws.task.promptSent = true;
      ws.task.rounds = [
        { round: 1, startedAt: new Date().toISOString(), checks: [], judgeVerdict: null, judgeReason: "", action: "" },
      ];

      localRunner.resumeTask(ws.id);
      await waitFor(() => ws.task.state === "completed");

      const lockExists = await fs
        .access(path.join(dir, WORK_LOCK_FILE))
        .then(() => true)
        .catch(() => false);
      expect(lockExists).toBe(false);
      expect(ws.task.state).toBe("completed");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
