/**
 * Editing a task's agents and round limit from the idle Dashboard (`updateTaskSettings`), and the restart of
 * changed agents on the next Start.
 */
import { describe, expect, test, vi } from "vitest";

vi.mock("./providers/provider-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./providers/provider-registry.js")>();
  return {
    ...actual,
    getProvider: (id: string) => {
      const provider = actual.getProvider(id);
      provider.checkAvailability = async () =>
        id === "gemini" ? { available: false, error: "not installed" } : { available: true };
      return provider;
    },
  };
});

import { createTaskHandlers } from "./runtime-task-handlers.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

function taskWorkspace(overrides: AnyApi = {}, taskOverrides: AnyApi = {}) {
  return {
    id: "ws-task",
    name: "Task",
    kind: "task",
    cwd: "/tmp/task",
    profileId: "default",
    panels: [
      { id: "panel-dash", title: "Dashboard", command: "__task-dashboard__", shell: false },
      { id: "panel-worker", title: "Worker (Claude Code sonnet)", command: "claude --model sonnet", shell: true },
      { id: "panel-judge", title: "Judge (Claude Code opus)", command: "claude --model opus", shell: true },
    ],
    task: {
      taskId: "t1",
      state: "idle",
      description: "brief",
      parentWorkspaceId: "",
      workerPanelId: "panel-worker",
      judgePanelId: "panel-judge",
      maxRounds: 10,
      workerProviderConfig: { providerId: "claude", model: "sonnet", skipPermissions: true },
      judgeProviderConfig: { providerId: "claude", model: "opus", skipPermissions: true },
      ...taskOverrides,
    },
    ...overrides,
  };
}

function makeHandlers(workspaces: AnyApi[] = [taskWorkspace()], extraCtx: AnyApi = {}) {
  const state = { workspaces, profiles: [{ id: "default" }] };
  const taskRunner = { startTask: vi.fn(async () => true) };
  const assertWorkspaceInViewerProfile = vi.fn();
  const broadcastState = vi.fn();
  const handlers = createTaskHandlers({
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn() } as AnyApi,
    getState: (() => state) as AnyApi,
    getPayload: () => ({ appState: state }),
    broadcastState,
    store: { mutate: vi.fn(async (fn: (draft: AnyApi) => void) => fn(state)) },
    taskRunner,
    sessions: { hasSession: vi.fn(() => true), ensureSession: vi.fn(async () => null) },
    execFileTextImpl: vi.fn(async () => ({ stdout: "", stderr: "" })),
    recheckClaudeAvailability: vi.fn(async () => true),
    assertWorkspaceInViewerProfile,
    resolveCallerProfileId: vi.fn(() => "default"),
    assertNoConflictingActiveTask: vi.fn(),
    worktreeTreePath: vi.fn(() => ""),
    ensureWorktree: vi.fn(async () => ""),
    getRecoveryCandidates: () => [],
    setRecoveryCandidates: vi.fn(),
    recordWorkspaceWork: vi.fn(async () => {}),
    ...extraCtx,
  } as AnyApi);
  return { handlers, state, taskRunner, assertWorkspaceInViewerProfile, broadcastState };
}

describe("updateTaskSettings", () => {
  test("rewrites the worker panel and config and marks the role for a restart", async () => {
    const { handlers, state, assertWorkspaceInViewerProfile, broadcastState } = makeHandlers();

    await handlers.updateTaskSettings(
      "ws-task",
      { workerProvider: { providerId: "claude", model: "opus", effort: "high", skipPermissions: false }, maxRounds: 4 },
      "win-1",
    );

    const ws = state.workspaces[0];
    expect(assertWorkspaceInViewerProfile).toHaveBeenCalledWith("ws-task", "win-1");
    expect(ws.task.maxRounds).toBe(4);
    expect(ws.task.workerProviderConfig).toMatchObject({ providerId: "claude", model: "opus", effort: "high" });
    expect(ws.panels[1].command).toBe("claude --model opus --effort high");
    expect(ws.panels[1].title).toBe("Worker (Claude Code opus)");
    expect(ws.panels[1].shell).toBe(true);
    expect(ws.panels[1].launch).toBeNull();
    expect(ws.panels[2].command).toBe("claude --model opus");
    expect(ws.task.agentsChanged).toEqual(["worker"]);
    expect(broadcastState).toHaveBeenCalled();
  });

  test("a phone changes model and rounds without changing either agent's permissions", async () => {
    const { handlers, state } = makeHandlers([
      taskWorkspace(
        {},
        {
          judgeProviderConfig: { providerId: "claude", model: "opus", skipPermissions: false },
        },
      ),
    ]);
    await handlers.updateTaskSettings(
      "ws-task",
      {
        workerProvider: { providerId: "claude", model: "opus" },
        judgeProvider: { providerId: "claude", model: "sonnet" },
        maxRounds: 8,
      },
      "remote:phone",
    );
    expect(state.workspaces[0].task).toMatchObject({
      workerProviderConfig: { model: "opus", skipPermissions: true },
      judgeProviderConfig: { model: "sonnet", skipPermissions: false },
      maxRounds: 8,
    });
  });

  test("changing only the round limit leaves the panels and the restart marker alone", async () => {
    const { handlers, state } = makeHandlers();
    await handlers.updateTaskSettings("ws-task", { maxRounds: 25 });
    expect(state.workspaces[0].task.maxRounds).toBe(25);
    expect(state.workspaces[0].panels[1].command).toBe("claude --model sonnet");
    expect(state.workspaces[0].task.agentsChanged).toBeUndefined();
  });

  test("keeps the extra of the stored config", async () => {
    const ws = taskWorkspace();
    (ws.task.workerProviderConfig as AnyApi).extra = { mcpConfig: "/tmp/mcp.json" };
    const { handlers, state } = makeHandlers([ws]);
    await handlers.updateTaskSettings("ws-task", {
      workerProvider: { providerId: "claude", model: "haiku", skipPermissions: true },
    });
    expect(state.workspaces[0].panels[1].command).toContain("--mcp-config /tmp/mcp.json");
  });

  test.each([
    ["a task that already started", taskWorkspace({}, { state: "paused" }), "before the task starts"],
    ["an attached task", taskWorkspace({}, { mode: "attached" }), "attached"],
    ["a task owned by an automation", taskWorkspace({}, { parentWorkspaceId: "ws-auto" }), "run by an automation"],
  ])("refuses %s", async (_label, ws, message) => {
    const workspaces = [ws, { id: "ws-auto", kind: "automation", profileId: "default", panels: [], task: null }];
    const { handlers, state } = makeHandlers(workspaces);
    await expect(handlers.updateTaskSettings("ws-task", { maxRounds: 3 })).rejects.toThrow(message);
    expect(state.workspaces[0].task.maxRounds).toBe(10);
  });

  test("refuses a workspace that is not a task", async () => {
    const { handlers } = makeHandlers([
      { id: "ws-task", kind: "terminal", profileId: "default", panels: [], task: null },
    ]);
    await expect(handlers.updateTaskSettings("ws-task", { maxRounds: 3 })).rejects.toThrow("Not a task workspace");
  });

  test("a profile mismatch from the viewer check stops it before anything changes", async () => {
    const { handlers, state, assertWorkspaceInViewerProfile } = makeHandlers();
    assertWorkspaceInViewerProfile.mockImplementation(() => {
      throw new Error("Workspace not found");
    });
    await expect(handlers.updateTaskSettings("ws-task", { maxRounds: 3 }, "win-1")).rejects.toThrow("not found");
    expect(state.workspaces[0].task.maxRounds).toBe(10);
  });

  test("refuses an effort the provider does not list", async () => {
    const { handlers } = makeHandlers();
    await expect(
      handlers.updateTaskSettings("ws-task", {
        workerProvider: { providerId: "gemini", model: "", effort: "high", skipPermissions: false },
      }),
    ).rejects.toThrow("does not support the effort level");
  });

  test("refuses a newly chosen agent that is not installed", async () => {
    const { handlers, state } = makeHandlers();
    await expect(
      handlers.updateTaskSettings("ws-task", {
        judgeProvider: { providerId: "gemini", model: "", skipPermissions: false },
      }),
    ).rejects.toThrow("not installed");
    expect(state.workspaces[0].panels[2].command).toBe("claude --model opus");
  });

  test("a task that changed during the availability check is not overwritten", async () => {
    const { handlers, state } = makeHandlers();
    const pending = handlers.updateTaskSettings("ws-task", {
      workerProvider: { providerId: "codex", model: "", skipPermissions: true },
    });
    state.workspaces[0].task.state = "running";
    await expect(pending).rejects.toThrow("before the task starts");
    expect(state.workspaces[0].panels[1].command).toBe("claude --model sonnet");
  });
});

describe("startTask with changed agents", () => {
  test("restarts the changed agents before the runner sends the first prompt", async () => {
    const order: string[] = [];
    const restartChangedTaskAgents = vi.fn(async () => {
      order.push("restart");
    });
    const { handlers, taskRunner } = makeHandlers([taskWorkspace({}, { agentsChanged: ["worker"] })], {
      restartChangedTaskAgents,
    });
    taskRunner.startTask.mockImplementation(async () => {
      order.push("start");
      return true;
    });

    await handlers.startTask("ws-task", "win-1");

    expect(restartChangedTaskAgents).toHaveBeenCalledWith("ws-task");
    expect(order).toEqual(["restart", "start"]);
  });

  test("a failed restart stops the start", async () => {
    const { handlers, taskRunner } = makeHandlers([taskWorkspace({}, { agentsChanged: ["judge"] })], {
      restartChangedTaskAgents: vi.fn(async () => {
        throw new Error("The new agent could not start.");
      }),
    });
    await expect(handlers.startTask("ws-task", "win-1")).rejects.toThrow("could not start");
    expect(taskRunner.startTask).not.toHaveBeenCalled();
  });

  test("an unchanged task starts without a restart", async () => {
    const restartChangedTaskAgents = vi.fn(async () => {});
    const { handlers } = makeHandlers([taskWorkspace()], { restartChangedTaskAgents });
    await handlers.startTask("ws-task", "win-1");
    expect(restartChangedTaskAgents).not.toHaveBeenCalled();
  });
});
