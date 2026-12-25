import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import {
  registerRuntimeCleanup,
  tempPaths,
  createFixture,
  fixtures,
  makeTaskWorkspace,
} from "../../test/helpers/runtime-harness.js";

vi.mock("./logger.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockLogger(importOriginal),
);
vi.mock("./account/account-manager.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockAccountManager(importOriginal),
);
vi.mock("./notifications/classifier.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClassifier(importOriginal),
);
vi.mock("./claude-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClaudeHookConfig(importOriginal),
);
vi.mock("./opencode-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockOpencodeHookConfig(importOriginal),
);

registerRuntimeCleanup();

describe("Companion loop — close/delete dependency guards", () => {
  // An attached companion task never owns its Primary — it only references
  // it via workerWorkspaceId/workerPanelId. Deleting that source workspace,
  // or removing the panel that hosts it, must never silently orphan an
  // active loop (plan §8.6).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function makeSourceWorkspace(cwd: string, overrides: Record<string, unknown> = {}): any {
    return {
      id: "workspace-source",
      name: "Source workspace",
      kind: "terminal",
      cwd,
      profileId: "default",
      activePanelId: "panel-source",
      panels: [
        { id: "panel-source", title: "Claude", command: "claude", shell: true, startup: "default" },
        { id: "panel-other", title: "Shell", command: "", shell: true, startup: "default" },
      ],
      ...overrides,
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function makeCompanionWorkspace(cwd: string, taskState: string, overrides: Record<string, unknown> = {}): any {
    return {
      id: "workspace-companion",
      name: "Reviewer: Source workspace",
      kind: "task",
      cwd,
      profileId: "default",
      activePanelId: "panel-dashboard",
      panels: [
        { id: "panel-dashboard", title: "Dashboard", command: "__task-dashboard__" },
        { id: "panel-judge", title: "Reviewer", command: "codex", shell: true, startup: "default" },
      ],
      task: {
        taskId: "companion-task-1",
        mode: "attached",
        workerWorkspaceId: "workspace-source",
        workerPanelId: "panel-source",
        judgePanelId: "panel-judge",
        companionRole: "reviewer",
        state: taskState,
        currentRound: taskState === "running" ? 1 : 0,
      },
      ...overrides,
    };
  }

  // AgentTaskRunner#reconcileOnStartup flips active task states to "paused"
  // on runtime init (see makeTaskWorkspace's comment above) — flip the
  // companion task back through the store after fixture setup to exercise
  // the "active" guard branch.
  async function setCompanionStateAfterInit(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fixture: any,
    state: string,
  ): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await fixture.store.mutate((draft: any) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ws = draft.workspaces.find((w: any) => w.id === "workspace-companion");
      if (ws?.task) ws.task.state = state;
    });
  }

  test("deleteWorkspace refuses to delete the source workspace of an active attached companion task", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-companion-src-"));
    tempPaths.push(cwd);

    const fixture = await createFixture({
      initialState: { workspaces: [makeSourceWorkspace(cwd), makeCompanionWorkspace(cwd, "running")] },
    });
    fixtures.push(fixture);
    await setCompanionStateAfterInit(fixture, "running");

    await expect(fixture.runtime.deleteWorkspace("workspace-source")).rejects.toThrow(
      /Primary conversation is currently shown in the Reviewer loop/i,
    );

    const after = fixture.runtime.getPayload().appState.workspaces!;
    expect(after.find((w) => w.id === "workspace-source")).toBeDefined();
  });

  // The guard is the shared hosting predicate, not an "is the runner busy"
  // check: every state that keeps the Primary tab inside the task workspace
  // refuses the delete, including the ones where nothing is executing.
  for (const hostedState of ["idle", "brief-ready", "awaiting-user", "paused"]) {
    test(`deleteWorkspace refuses to delete the source workspace while the companion is ${hostedState}`, async () => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), `strideterm-companion-hosted-${hostedState}-`));
      tempPaths.push(cwd);

      const fixture = await createFixture({
        initialState: { workspaces: [makeSourceWorkspace(cwd), makeCompanionWorkspace(cwd, hostedState)] },
      });
      fixtures.push(fixture);
      await setCompanionStateAfterInit(fixture, hostedState);

      await expect(fixture.runtime.deleteWorkspace("workspace-source")).rejects.toThrow(
        /Primary conversation is currently shown in the Reviewer loop/i,
      );

      const after = fixture.runtime.getPayload().appState.workspaces!;
      expect(after.find((w) => w.id === "workspace-source")).toBeDefined();
    });
  }

  for (const terminalState of ["completed", "failed"]) {
    test(`deleteWorkspace allows deleting the source workspace once the companion task is ${terminalState}`, async () => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), `strideterm-companion-src-${terminalState}-`));
      tempPaths.push(cwd);

      const fixture = await createFixture({
        initialState: { workspaces: [makeSourceWorkspace(cwd), makeCompanionWorkspace(cwd, terminalState)] },
      });
      fixtures.push(fixture);
      await setCompanionStateAfterInit(fixture, terminalState);

      await fixture.runtime.deleteWorkspace("workspace-source");

      const after = fixture.runtime.getPayload().appState.workspaces!;
      expect(after.find((w) => w.id === "workspace-source")).toBeUndefined();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((after.find((w) => w.id === "workspace-companion") as any).task.primaryMissing).toBe(true);
    });
  }

  test("deleteWorkspace of the companion task workspace itself never touches the Primary source workspace", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-companion-del-"));
    tempPaths.push(cwd);

    const fixture = await createFixture({
      initialState: { workspaces: [makeSourceWorkspace(cwd), makeCompanionWorkspace(cwd, "running")] },
    });
    fixtures.push(fixture);
    await setCompanionStateAfterInit(fixture, "running");

    await fixture.runtime.deleteWorkspace("workspace-companion");

    const after = fixture.runtime.getPayload().appState.workspaces!;
    expect(after.find((w) => w.id === "workspace-companion")).toBeUndefined();
    expect(after.find((w) => w.id === "workspace-source")).toBeDefined();
    // The Primary session lives under the SOURCE workspace's id prefix, so the
    // task workspace's prefix-scoped cleanup must not reach it: the live
    // conversation (and its replay/hook bindings) outlives the loop, it only
    // stops being presented inside the task workspace.
    expect(fixture.sessionManager.removedProjects).not.toContain("workspace-source");
    expect(fixture.sessionManager.closedSessions).not.toContain("workspace-source:panel-source");
  });

  test("saveWorkspace refuses removing the panel bound as an active companion's Primary", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-companion-tab-"));
    tempPaths.push(cwd);

    const fixture = await createFixture({
      initialState: { workspaces: [makeSourceWorkspace(cwd), makeCompanionWorkspace(cwd, "running")] },
    });
    fixtures.push(fixture);
    await setCompanionStateAfterInit(fixture, "running");

    const source = fixture.runtime.getPayload().appState.workspaces!.find((w) => w.id === "workspace-source")!;
    const nextWorkspace = { ...source, panels: source.panels!.filter((p) => p.id !== "panel-source") };

    await expect(fixture.runtime.saveWorkspace(nextWorkspace)).rejects.toThrow(
      /Primary conversation is currently shown in the Reviewer loop/i,
    );

    const after = fixture.runtime.getPayload().appState.workspaces!.find((w) => w.id === "workspace-source")!;
    expect(after.panels!.some((p) => p.id === "panel-source")).toBe(true);
  });

  test("saveWorkspace allows removing an unrelated panel from the source workspace while the companion is active", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-companion-tab-other-"));
    tempPaths.push(cwd);

    const fixture = await createFixture({
      initialState: { workspaces: [makeSourceWorkspace(cwd), makeCompanionWorkspace(cwd, "running")] },
    });
    fixtures.push(fixture);
    await setCompanionStateAfterInit(fixture, "running");

    const source = fixture.runtime.getPayload().appState.workspaces!.find((w) => w.id === "workspace-source")!;
    const nextWorkspace = { ...source, panels: source.panels!.filter((p) => p.id !== "panel-other") };

    await fixture.runtime.saveWorkspace(nextWorkspace);

    const after = fixture.runtime.getPayload().appState.workspaces!.find((w) => w.id === "workspace-source")!;
    expect(after.panels!.some((p) => p.id === "panel-other")).toBe(false);
    expect(after.panels!.some((p) => p.id === "panel-source")).toBe(true);
  });

  test("saveWorkspace allows removing the Primary panel once the companion task has completed", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-companion-tab-completed-"));
    tempPaths.push(cwd);

    const fixture = await createFixture({
      initialState: { workspaces: [makeSourceWorkspace(cwd), makeCompanionWorkspace(cwd, "completed")] },
    });
    fixtures.push(fixture);
    await setCompanionStateAfterInit(fixture, "completed");

    const source = fixture.runtime.getPayload().appState.workspaces!.find((w) => w.id === "workspace-source")!;
    const nextWorkspace = { ...source, panels: source.panels!.filter((p) => p.id !== "panel-source") };

    await fixture.runtime.saveWorkspace(nextWorkspace);

    const after = fixture.runtime.getPayload().appState.workspaces!.find((w) => w.id === "workspace-source")!;
    expect(after.panels!.some((p) => p.id === "panel-source")).toBe(false);
  });
});

describe("clearAllAttention — profile scoping", () => {
  test("with a windowId, only clears alerts whose workspace lives in that window's profile", async () => {
    vi.useFakeTimers();
    try {
      // Two profiles, each with a workspace owning a live attention alert.
      // A "Clear all" issued by profile-b's window must NOT wipe the
      // default-profile alert — without this scoping, the bell on the
      // default-profile window would silently fall to zero.
      const fixture = await createFixture({
        initialState: {
          activeProjectId: "ws-default",
          profiles: [
            { id: "default", name: "Default" },
            { id: "profile-b", name: "Profile B" },
          ],
          projects: [
            {
              id: "ws-default",
              name: "Default WS",
              kind: "terminal",
              profileId: "default",
              cwd: "/tmp/wsd",
              activePanelId: "shell",
              panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
            },
            {
              id: "ws-b",
              name: "Profile B WS",
              kind: "terminal",
              profileId: "profile-b",
              cwd: "/tmp/wsb",
              activePanelId: "shell",
              panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
            },
          ],
          windowSlots: [
            {
              id: "win-default",
              profileId: "default",
              activeWorkspaceId: "ws-default",
              activeSessionId: "",
              bounds: { x: 0, y: 0, width: 1280, height: 800 },
              lastFocusedAt: 1000,
            },
            {
              id: "win-b",
              profileId: "profile-b",
              activeWorkspaceId: "ws-b",
              activeSessionId: "",
              bounds: { x: 0, y: 0, width: 1280, height: 800 },
              lastFocusedAt: 2000,
            },
          ],
        },
      });
      fixtures.push(fixture);

      // Raise an alert on each workspace.
      await fixture.runtime.syncAttentionContext({ visibleSessionIds: [] });
      for (const sessionId of ["ws-default:shell", "ws-b:shell"]) {
        fixture.sessionManager.emit("terminal:data", { sessionId, data: "$ " });
      }
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("ws-default:shell", "claude\r");
      fixture.runtime.writeToSession("ws-b:shell", "claude\r");
      fixture.runtime.notifyAgentHook("ws-default:shell", "idle_prompt");
      fixture.runtime.notifyAgentHook("ws-b:shell", "idle_prompt");
      expect(fixture.runtime.getPayload().attention.byWorkspace["ws-default"]).toBeDefined();
      expect(fixture.runtime.getPayload().attention.byWorkspace["ws-b"]).toBeDefined();

      // Profile-b's window clicks "Clear all".
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.runtime as any).clearAllAttention("win-b");
      const after = fixture.runtime.getPayload().attention.byWorkspace;
      // Default-profile alert survives.
      expect(after["ws-default"]).toBeDefined();
      // Profile-b alert is gone.
      expect(after["ws-b"]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("without a windowId, falls back to the legacy global clear", async () => {
    vi.useFakeTimers();
    try {
      // Back-compat: callers that pre-date the windowId argument (and any
      // path the harness can't bind to a window) should still get the old
      // global wipe rather than a silent no-op.
      const fixture = await createFixture({
        initialState: {
          activeProjectId: "ws-default",
          projects: [
            {
              id: "ws-default",
              name: "Default WS",
              kind: "terminal",
              profileId: "default",
              cwd: "/tmp/wsd",
              activePanelId: "shell",
              panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
            },
          ],
        },
      });
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: [] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "ws-default:shell", data: "$ " });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("ws-default:shell", "claude\r");
      fixture.runtime.notifyAgentHook("ws-default:shell", "idle_prompt");
      expect(fixture.runtime.getPayload().attention.byWorkspace["ws-default"]).toBeDefined();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.runtime as any).clearAllAttention();
      expect(fixture.runtime.getPayload().attention.byWorkspace["ws-default"]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("clearAlertForSession + syncAttentionContext — profile scoping", () => {
  // Same shape as clearAllAttention's tests: two profiles, two windows, two
  // workspaces with raised alerts. The bug we're regression-testing is a
  // remote/IPC caller on profile B passing any sessionId or visibleSessionIds
  // and silencing profile A's bells.
  async function createTwoProfileFixture() {
    return createFixture({
      initialState: {
        activeProjectId: "ws-default",
        profiles: [
          { id: "default", name: "Default" },
          { id: "profile-b", name: "Profile B" },
        ],
        projects: [
          {
            id: "ws-default",
            name: "Default WS",
            kind: "terminal",
            profileId: "default",
            cwd: "/tmp/wsd",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "ws-b",
            name: "Profile B WS",
            kind: "terminal",
            profileId: "profile-b",
            cwd: "/tmp/wsb",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
        windowSlots: [
          {
            id: "win-default",
            profileId: "default",
            activeWorkspaceId: "ws-default",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 1000,
          },
          {
            id: "win-b",
            profileId: "profile-b",
            activeWorkspaceId: "ws-b",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 2000,
          },
        ],
      },
    });
  }

  // Raise an attention alert on each of the two workspaces.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function raiseAlertsOnBoth(fixture: any): Promise<void> {
    await fixture.runtime.syncAttentionContext({ visibleSessionIds: [] });
    for (const sessionId of ["ws-default:shell", "ws-b:shell"]) {
      fixture.sessionManager.emit("terminal:data", { sessionId, data: "$ " });
    }
    await vi.advanceTimersByTimeAsync(16_000);
    fixture.runtime.writeToSession("ws-default:shell", "claude\r");
    fixture.runtime.writeToSession("ws-b:shell", "claude\r");
    fixture.runtime.notifyAgentHook("ws-default:shell", "idle_prompt");
    fixture.runtime.notifyAgentHook("ws-b:shell", "idle_prompt");
  }

  test("clearAlertForSession refuses a cross-profile sessionId", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoProfileFixture();
      fixtures.push(fixture);
      await raiseAlertsOnBoth(fixture);

      // Profile-b's window asks to clear profile-default's session — must
      // refuse rather than wipe the default-profile alert.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.runtime as any).clearAlertForSession("ws-default:shell", { windowId: "win-b" });
      const after = fixture.runtime.getPayload().attention.byWorkspace;
      expect(after["ws-default"]).toBeDefined();
      expect(after["ws-b"]).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("clearAlertForSession allows same-profile sessionIds", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoProfileFixture();
      fixtures.push(fixture);
      await raiseAlertsOnBoth(fixture);

      // Profile-b's window clears its own session — must work normally.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.runtime as any).clearAlertForSession("ws-b:shell", { windowId: "win-b" });
      const after = fixture.runtime.getPayload().attention.byWorkspace;
      expect(after["ws-default"]).toBeDefined();
      expect(after["ws-b"]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("Telegram dismiss clears only the alert attached to the original message", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoProfileFixture();
      fixtures.push(fixture);
      await raiseAlertsOnBoth(fixture);
      const { runtime } = fixture;
      const command = { type: "dismiss", workspaceId: "ws-b", panelId: "shell" };
      const currentId = () => runtime.getPayload().attention.byWorkspace["ws-b"]?.alerts[0]?.alertId;
      const oldId = currentId();
      runtime.notifyAgentHook("ws-b:shell", "permission_prompt");
      const newId = currentId();
      expect(newId).toBeTruthy();
      expect(newId).not.toBe(oldId);
      await runtime._dispatchTelegramCommandForTest(command);
      await runtime._dispatchTelegramCommandForTest({ ...command, alertId: oldId });
      expect(currentId()).toBe(newId);
      await runtime._dispatchTelegramCommandForTest({ ...command, alertId: newId });
      expect(currentId()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("a delayed clear for an older alert preserves the newer question and adaptive state", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoProfileFixture();
      fixtures.push(fixture);
      await raiseAlertsOnBoth(fixture);
      const originalId = fixture.runtime.getPayload().attention.byWorkspace["ws-b"]?.alerts[0]?.alertId;
      expect(originalId).toBeTruthy();

      await vi.advanceTimersByTimeAsync(4_000);
      fixture.runtime.notifyAgentHook("ws-b:shell", "permission_prompt");
      const newer = fixture.runtime.getPayload().attention.byWorkspace["ws-b"]?.alerts[0];
      expect(newer?.alertId).toBeTruthy();
      expect(newer?.alertId).not.toBe(originalId);
      const signal = fixture.runtime._sessionSignalsForTest().get("ws-b:shell");
      if (!signal) throw new Error("Missing session signals for the new question");
      const signalBefore = { lastAlertAt: signal.lastAlertAt, waitingRaised: signal.waitingRaised, busy: signal.busy };
      const dismissalsBefore = fixture.runtime.getNotificationMetrics().dismissedWithoutInteraction;

      fixture.runtime.clearAlertForSession("ws-b:shell", {
        dismissed: true,
        expectedAlertId: originalId!,
        windowId: "win-b",
      });

      expect(fixture.runtime.getPayload().attention.byWorkspace["ws-b"]?.alerts[0]?.alertId).toBe(newer?.alertId);
      expect(fixture.runtime._sessionSignalsForTest().get("ws-b:shell")).toMatchObject(signalBefore);
      expect(fixture.runtime.getNotificationMetrics().dismissedWithoutInteraction).toBe(dismissalsBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  test("clearAlertForSession without windowId preserves legacy unscoped behavior", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoProfileFixture();
      fixtures.push(fixture);
      await raiseAlertsOnBoth(fixture);

      // No windowId → in-process / legacy caller, no scope check.
      fixture.runtime.clearAlertForSession("ws-default:shell");
      expect(fixture.runtime.getPayload().attention.byWorkspace["ws-default"]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("syncAttentionContext ignores visibleSessionIds outside the caller's profile", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoProfileFixture();
      fixtures.push(fixture);
      await raiseAlertsOnBoth(fixture);

      // Profile-b's window claims profile-default's session is visible.
      // After ATTENTION_MIN_DISPLAY_MS (~6s) the unscoped code path would
      // clear the default alert — the scoped path must not.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.runtime as any).syncAttentionContext({
        visibleSessionIds: ["ws-default:shell"],
        windowId: "win-b",
      });
      await vi.advanceTimersByTimeAsync(10_000);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.runtime as any).syncAttentionContext({
        visibleSessionIds: ["ws-default:shell"],
        windowId: "win-b",
      });
      expect(fixture.runtime.getPayload().attention.byWorkspace["ws-default"]).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("syncAttentionContext does not clear a waiting question when it is visible", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoProfileFixture();
      fixtures.push(fixture);
      await raiseAlertsOnBoth(fixture);

      // Profile-b's window correctly reports its own session visible.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.runtime as any).syncAttentionContext({
        visibleSessionIds: ["ws-b:shell"],
        windowId: "win-b",
      });
      await vi.advanceTimersByTimeAsync(10_000);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.runtime as any).syncAttentionContext({
        visibleSessionIds: ["ws-b:shell"],
        windowId: "win-b",
      });
      const after = fixture.runtime.getPayload().attention.byWorkspace;
      expect(after["ws-default"]).toBeDefined();
      expect(after["ws-b"]?.alerts[0]?.kind).toBe("waiting");
    } finally {
      vi.useRealTimers();
    }
  });

  test("passive completion visibility still clears after it has been shown", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({
        initialState: {
          profiles: [{ id: "default", name: "Default" }],
          projects: [
            {
              id: "ws-b",
              name: "Backend",
              kind: "terminal",
              profileId: "default",
              cwd: "/tmp/backend",
              activePanelId: "shell",
              panels: [
                {
                  id: "shell",
                  title: "Shell",
                  command: "npm test",
                  shell: true,
                  startup: "manual",
                  alertsForceOn: true,
                },
              ],
            },
          ],
          windowSlots: [
            {
              id: "win-b",
              profileId: "default",
              activeWorkspaceId: "ws-b",
              activeSessionId: "",
              bounds: { x: 0, y: 0, width: 1280, height: 800 },
              lastFocusedAt: 1000,
            },
          ],
        },
      });
      fixtures.push(fixture);
      fixture.sessionManager.emit("terminal:data", { sessionId: "ws-b:shell", data: "$ " });
      const signal = fixture.runtime._sessionSignalsForTest().get("ws-b:shell");
      if (!signal) throw new Error("Missing session signals after terminal output");
      signal.hasUserInput = true;
      signal.agentLike = true;
      fixture.sessionManager.emit("terminal:exit", {
        sessionId: "ws-b:shell",
        exitCode: 0,
        intentional: false,
      });
      expect(fixture.runtime.getPayload().attention.byWorkspace["ws-b"]?.alerts[0]?.kind).toBe("completed");

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["ws-b:shell"], windowId: "win-b" });
      await vi.advanceTimersByTimeAsync(10_000);
      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["ws-b:shell"], windowId: "win-b" });

      expect(fixture.runtime.getPayload().attention.byWorkspace["ws-b"]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("focus/control writes do not clear a waiting alert, but meaningful viewer input does", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoProfileFixture();
      fixtures.push(fixture);
      await raiseAlertsOnBoth(fixture);
      await vi.advanceTimersByTimeAsync(10_000);

      fixture.runtime.writeToSession("ws-b:shell", "\u001b[I", "win-b", "ws-b");
      fixture.runtime.writeToSession("ws-b:shell", "\x1b[?2;0;367;675S", "win-b", "ws-b");
      expect(fixture.runtime.getPayload().attention.byWorkspace["ws-b"]?.alerts[0]?.kind).toBe("waiting");

      fixture.runtime.writeToSession("ws-b:shell", "y", "win-b", "ws-b");
      expect(fixture.runtime.getPayload().attention.byWorkspace["ws-b"]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // V2 plan, Fáze 2 — an alert INSTANCE has a stable identity. Every renderer
  // copy of the same alert carries the same `alertId`, so the notification
  // capture can be exactly-once; a genuinely new alert on the same panel gets
  // a new id so it still counts as a second event.
  test("addProjectAlert mints one stable alertId per alert instance", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoProfileFixture();
      fixtures.push(fixture);
      await raiseAlertsOnBoth(fixture);

      const first = fixture.runtime.getPayload().attention.byWorkspace["ws-default"].alerts[0];
      expect(typeof first.alertId).toBe("string");
      expect(first.alertId).toBeTruthy();

      // Rebroadcast: the very same alert, read again from a fresh payload.
      const rebroadcast = fixture.runtime.getPayload().attention.byWorkspace["ws-default"].alerts[0];
      expect(rebroadcast.alertId).toBe(first.alertId);
      expect(rebroadcast.at).toBe(first.at);

      // Two workspaces alerting at the same time never share an id.
      const otherProfile = fixture.runtime.getPayload().attention.byWorkspace["ws-b"].alerts[0];
      expect(otherProfile.alertId).not.toBe(first.alertId);

      // Clear it, then raise a genuinely new alert on the same panel.
      fixture.runtime.clearAlertForSession("ws-default:shell");
      expect(fixture.runtime.getPayload().attention.byWorkspace["ws-default"]).toBeUndefined();
      fixture.sessionManager.emit("terminal:data", { sessionId: "ws-default:shell", data: "$ " });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("ws-default:shell", "claude\r");
      fixture.runtime.notifyAgentHook("ws-default:shell", "idle_prompt");

      const second = fixture.runtime.getPayload().attention.byWorkspace["ws-default"].alerts[0];
      expect(second.alertId).toBeTruthy();
      expect(second.alertId).not.toBe(first.alertId);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// Task-agent crash recovery
// ---------------------------------------------------------------------------

describe("task recovery: resolveTaskRecovery", () => {
  test("'continue' decision sets a recovery prompt and re-spawns PTY sessions", async () => {
    const ws = makeTaskWorkspace({ id: "ws-cont", state: "running", currentRound: 3 });
    const fixture = await createFixture({
      initialState: {
        workspaces: [ws],
        activeWorkspaceId: "",
      },
    });
    fixtures.push(fixture);

    // After init, the task should already be paused with a candidate ready
    const meta = fixture.runtime.getPayload().meta;
    expect(meta.recoveryCandidates).toHaveLength(1);
    expect(meta.recoveryCandidates[0].workspaceId).toBe("ws-cont");
    expect(meta.recoveryCandidates[0].previousState).toBe("running");

    const result = await fixture.runtime.resolveTaskRecovery({ "ws-cont": "continue" });
    expect(result.ok).toBe(true);

    // showerResumePrompt now carries the orientation prompt for the worker
    const wsAfter = fixture.runtime.getPayload().appState.workspaces.find((w: { id: string }) => w.id === "ws-cont");
    expect(wsAfter?.task?.showerResumePrompt).toBeTruthy();
    expect(wsAfter?.task?.showerResumePrompt).toContain("WORKER");
    expect(wsAfter?.task?.showerResumePrompt).toContain("round 3");
    expect(wsAfter?.task?.promptSent).toBe(false);

    // Both worker and judge PTYs were spawned (we don't know which idle's
    // first, so resolveTaskRecovery prepares both)
    expect(fixture.sessionManager.sessions.has("ws-cont:panel-worker")).toBe(true);
    expect(fixture.sessionManager.sessions.has("ws-cont:panel-judge")).toBe(true);

    // Candidate list cleared — a redrive can't double-spawn
    expect(fixture.runtime.getPayload().meta.recoveryCandidates).toHaveLength(0);
  });

  test("'continue' with previousState=judge-evaluating builds a JUDGE recovery prompt", async () => {
    const ws = makeTaskWorkspace({ id: "ws-judge", state: "judge-evaluating", currentRound: 4 });
    const fixture = await createFixture({ initialState: { workspaces: [ws] } });
    fixtures.push(fixture);

    await fixture.runtime.resolveTaskRecovery({ "ws-judge": "continue" });

    const wsAfter = fixture.runtime.getPayload().appState.workspaces.find((w: { id: string }) => w.id === "ws-judge");
    expect(wsAfter?.task?.showerResumePrompt).toContain("JUDGE");
    // resumeTask should have flipped state back to judge-evaluating
    expect(wsAfter?.task?.state).toBe("judge-evaluating");
  });

  test("'skip' leaves task paused without spawning sessions", async () => {
    const ws = makeTaskWorkspace({ id: "ws-skip", state: "running" });
    const fixture = await createFixture({ initialState: { workspaces: [ws] } });
    fixtures.push(fixture);

    await fixture.runtime.resolveTaskRecovery({ "ws-skip": "skip" });

    const wsAfter = fixture.runtime.getPayload().appState.workspaces.find((w: { id: string }) => w.id === "ws-skip");
    // Task remains paused (the reconcile sweep already paused it)
    expect(wsAfter?.task?.state).toBe("paused");
    // No recovery prompt
    expect(wsAfter?.task?.showerResumePrompt).toBe("");
    // No PTY spawned
    expect(fixture.sessionManager.sessions.has("ws-skip:panel-worker")).toBe(false);
  });

  test("'fresh' decision resets the round counter", async () => {
    // A reset recreates WORK_LOCK BEFORE it empties the task record, so it
    // needs a real task directory on disk — a failed write is now a refused
    // reset rather than a half-reset task (V5 review, Fáze 0).
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-fresh-"));
    const ws = makeTaskWorkspace({ id: "ws-fresh", state: "running", currentRound: 7, cwd });
    await fs.mkdir(path.join(cwd, ".strideterm", "tasks", ws.task.taskId), { recursive: true });
    const fixture = await createFixture({ initialState: { workspaces: [ws] } });
    fixtures.push(fixture);

    await fixture.runtime.resolveTaskRecovery({ "ws-fresh": "fresh" });

    const wsAfter = fixture.runtime.getPayload().appState.workspaces.find((w: { id: string }) => w.id === "ws-fresh");
    expect(wsAfter?.task?.currentRound).toBe(0);
    expect(wsAfter?.task?.rounds).toHaveLength(0);
    expect(wsAfter?.task?.state).toBe("idle");
    await fs.rm(cwd, { recursive: true, force: true });
  });

  test("ignores decisions for workspaces that aren't recovery candidates", async () => {
    // This task is "completed" — not a recovery candidate. A stray decision
    // for it must not crash and must not flip its state.
    const completed = makeTaskWorkspace({ id: "ws-done", state: "completed", currentRound: 5 });
    const fixture = await createFixture({ initialState: { workspaces: [completed] } });
    fixtures.push(fixture);

    expect(fixture.runtime.getPayload().meta.recoveryCandidates).toHaveLength(0);

    const result = await fixture.runtime.resolveTaskRecovery({ "ws-done": "continue" });
    expect(result.ok).toBe(true);

    const wsAfter = fixture.runtime.getPayload().appState.workspaces.find((w: { id: string }) => w.id === "ws-done");
    expect(wsAfter?.task?.state).toBe("completed");
    expect(wsAfter?.task?.showerResumePrompt).toBe("");
  });
});

describe("task recovery: resumeTask delegates candidates (Krok 6 / Test 10)", () => {
  test("resumeTask on a startup recovery candidate runs the full recovery path", async () => {
    // Incident B: a plain Dashboard/Sidebar "Continue" goes through resumeTask,
    // which alone only flips state and can't respawn the dead PTYs. It must
    // delegate to resolveTaskRecovery for a startup recovery candidate.
    const ws = makeTaskWorkspace({ id: "ws-redrive", state: "running", currentRound: 2 });
    const fixture = await createFixture({ initialState: { workspaces: [ws] } });
    fixtures.push(fixture);

    // Startup reconcile paused it and registered a recovery candidate.
    expect(fixture.runtime.getPayload().meta.recoveryCandidates).toHaveLength(1);

    const result = await fixture.runtime.resumeTask("ws-redrive");
    expect(result.ok).toBe(true);

    const wsAfter = fixture.runtime.getPayload().appState.workspaces.find((w: { id: string }) => w.id === "ws-redrive");
    // Recovery prompt staged + promptSent reset (the resolveTaskRecovery path),
    // and BOTH PTYs respawned — proof the delegation ran, not bare resumeTask.
    expect(wsAfter?.task?.showerResumePrompt).toBeTruthy();
    expect(wsAfter?.task?.promptSent).toBe(false);
    expect(fixture.sessionManager.sessions.has("ws-redrive:panel-worker")).toBe(true);
    expect(fixture.sessionManager.sessions.has("ws-redrive:panel-judge")).toBe(true);
    // Candidate consumed so a second Continue can't double-spawn.
    expect(fixture.runtime.getPayload().meta.recoveryCandidates).toHaveLength(0);
  });
});

describe("task recovery: dialog is the only resume path", () => {
  test("startup leaves candidates pending — no silent auto-resume", async () => {
    const ws = makeTaskWorkspace({ id: "ws-default", state: "running" });
    const fixture = await createFixture({
      initialState: {
        workspaces: [ws],
      },
    });
    fixtures.push(fixture);

    await new Promise((r) => setImmediate(r));

    const meta = fixture.runtime.getPayload().meta;
    expect(meta.recoveryCandidates).toHaveLength(1);
    expect(meta.recoveryCandidates[0].workspaceId).toBe("ws-default");
    // Worker session NOT spawned — that happens when the user picks "continue"
    expect(fixture.sessionManager.sessions.has("ws-default:panel-worker")).toBe(false);
  });
});

describe("task recovery: sequential resolve", () => {
  test("processing decisions one at a time leaves remaining candidates available", async () => {
    const wsA = makeTaskWorkspace({ id: "ws-a", state: "running" });
    const wsB = makeTaskWorkspace({ id: "ws-b", state: "running" });
    const fixture = await createFixture({
      initialState: {
        workspaces: [wsA, wsB],
      },
    });
    fixtures.push(fixture);

    // Both candidates present after startup
    expect(fixture.runtime.getPayload().meta.recoveryCandidates).toHaveLength(2);

    // Resolve only ws-a — ws-b must still be a candidate so the dialog can
    // advance to it. Previously this branch wiped the whole list.
    await fixture.runtime.resolveTaskRecovery({ "ws-a": "skip" });

    const meta = fixture.runtime.getPayload().meta;
    expect(meta.recoveryCandidates).toHaveLength(1);
    expect(meta.recoveryCandidates[0].workspaceId).toBe("ws-b");

    // Then resolve the second one — list drains
    await fixture.runtime.resolveTaskRecovery({ "ws-b": "skip" });
    expect(fixture.runtime.getPayload().meta.recoveryCandidates).toHaveLength(0);
  });
});

// Drain queueMicrotask + setImmediate yields enough times to let the startup
// background refresh loop walk every queued workspace.
async function drainBackgroundLoop(iterations = 30): Promise<void> {
  for (let i = 0; i < iterations; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("startup git refresh — scoping + cache reuse", () => {
  test("startup refresh only targets the active workspace, not sleeping siblings", async () => {
    const fixture = await createFixture({
      initialState: {
        activeWorkspaceId: "ws-a-1",
        profiles: [
          { id: "profile-a", name: "Profile A" },
          { id: "profile-b", name: "Profile B" },
        ],
        workspaces: [
          {
            id: "ws-a-1",
            name: "A1",
            kind: "terminal",
            profileId: "profile-a",
            cwd: "/tmp/a1",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "ws-a-2",
            name: "A2",
            kind: "terminal",
            profileId: "profile-a",
            cwd: "/tmp/a2",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "ws-b-1",
            name: "B1",
            kind: "terminal",
            profileId: "profile-b",
            cwd: "/tmp/b1",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "ws-b-2",
            name: "B2",
            kind: "terminal",
            profileId: "profile-b",
            cwd: "/tmp/b2",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    await drainBackgroundLoop();

    const refreshedIds = fixture.git.refreshArgs.flat();
    expect(refreshedIds).toContain("ws-a-1"); // foreground refresh for active
    expect(refreshedIds).not.toContain("ws-a-2"); // sleeping sibling is not scanned at startup
    expect(refreshedIds).not.toContain("ws-b-1"); // different profile — skipped
    expect(refreshedIds).not.toContain("ws-b-2");
  });

  test("startup ensure does not invalidate the active workspace cache", async () => {
    const fixture = await createFixture({
      initialState: {
        activeWorkspaceId: "ws-a-1",
        profiles: [{ id: "profile-a", name: "Profile A" }],
        workspaces: [
          {
            id: "ws-a-1",
            name: "A1",
            kind: "terminal",
            profileId: "profile-a",
            cwd: "/tmp/a1",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "ws-a-2",
            name: "A2",
            kind: "terminal",
            profileId: "profile-a",
            cwd: "/tmp/a2",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    await drainBackgroundLoop();

    const invalidatedIds = fixture.git.invalidateCalls.map((call: { workspaceId: string | null }) => call.workspaceId);
    expect(invalidatedIds).not.toContain("ws-a-1");
    expect(invalidatedIds).not.toContain("ws-a-2");
  });
});
