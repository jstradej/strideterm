import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import pty, { type IPty } from "node-pty";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AgentTaskRunner } from "./agent-task-runner.js";
import { RemoteClientRegistry } from "./remote-client-registry.js";
import { SessionManager } from "./session-manager.js";
import { projectMobileWorkspaces } from "./mobile/mobile-workspace-projection.js";
import {
  captureLogCalls,
  logCallCapture,
  classifyHookEventOverride,
  ensureNotifyScriptOverride,
} from "../../test/helpers/runtime-mocks.js";
import {
  registerRuntimeCleanup,
  makeProfileSwitchState,
  createFixture,
  fixtures,
  makeTaskWorkspace,
  watchOperation,
  tempPaths,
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

// ---------------------------------------------------------------------------
// Shared terminal input
// ---------------------------------------------------------------------------

describe("shared terminal input", () => {
  test("different authorized viewers can alternate terminal input", async () => {
    const base = makeProfileSwitchState();
    const fixture = await createFixture({ initialState: base });
    fixtures.push(fixture);
    expect(fixture.runtime.writeToSession("ws-a1:shell", "a", "win-1")).toEqual({ ok: true });
    expect(fixture.runtime.writeToSession("ws-a1:shell", "b", "win-2")).toEqual({ ok: true });
    const written = fixture.sessionManager.writeCalls.filter(
      (w: { sessionId: string }) => w.sessionId === "ws-a1:shell",
    );
    expect(written.map((w: { data: string }) => w.data)).toEqual(["a", "b"]);
  });

  test("submit records viewer activity and preserves the workspace origin, including bare Enter", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    expect(fixture.runtime.submitToSession("ws-a1:shell", "draft", "win-2", "ws-a1")).toEqual({ ok: true });
    expect(fixture.sessionManager.writeCalls.at(-1)).toEqual({ sessionId: "ws-a1:shell", data: "draft" });
    await fixture.store.flush();
    expect(fixture.store.getState().projects.find((workspace) => workspace.id === "ws-a1")?.lastWorkedAt).toBeDefined();

    const emptyFixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(emptyFixture);
    expect(emptyFixture.runtime.submitToSession("ws-a1:shell", "", "win-2", "ws-a1")).toEqual({ ok: true });
    expect(emptyFixture.sessionManager.writeCalls.at(-1)).toEqual({ sessionId: "ws-a1:shell", data: "" });
  });
});
// ---------------------------------------------------------------------------
// Profile delete with running task agents — explicit decision required
// ---------------------------------------------------------------------------

describe("deleteProfile with running tasks", () => {
  function makeTaskProfileState() {
    return {
      activeProjectId: "ws-keep",
      profiles: [
        { id: "default", name: "Default", color: "#fff" },
        { id: "profile-tasks", name: "Tasks", color: "#aaa" },
      ],
      projects: [
        {
          id: "ws-keep",
          name: "Keep",
          kind: "terminal",
          profileId: "default",
          cwd: "/tmp/keep",
          activePanelId: "shell",
          panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
        },
        {
          id: "ws-task",
          name: "Task agent",
          kind: "task",
          profileId: "profile-tasks",
          cwd: "/tmp/task",
          activePanelId: "dashboard",
          panels: [{ id: "dashboard", title: "Dashboard", command: "__task-dashboard__", startup: "none" }],
          task: {
            taskId: "t1",
            description: "Do work",
            state: "running",
            parentWorkspaceId: "",
            workerPanelId: "worker",
            judgePanelId: "judge",
          },
        },
      ],
      // profile-tasks is NOT open in any window (deletable at all).
      windowSlots: [
        {
          id: "win-1",
          profileId: "default",
          activeWorkspaceId: "ws-keep",
          activeSessionId: "",
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          lastFocusedAt: 1000,
        },
      ],
    };
  }

  // Startup recovery flips active task states to "paused" when the runtime
  // boots (crash-recovery semantics), so re-mark the task as running AFTER
  // fixture startup — the way a live runner would.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function markTaskRunning(fixture: any) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await fixture.store.mutate((draft: any) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ws = draft.workspaces.find((w: any) => w.id === "ws-task");
      if (ws?.task) ws.task.state = "running";
    });
  }

  test("refuses without an explicit taskAction", async () => {
    const fixture = await createFixture({ initialState: makeTaskProfileState() });
    fixtures.push(fixture);
    await markTaskRunning(fixture);

    await expect(fixture.runtime.deleteProfile("profile-tasks")).rejects.toThrow(/running task agent/i);
    // Profile untouched.
    expect(fixture.store.getState().profiles.some((p) => p.id === "profile-tasks")).toBe(true);
  });

  test("taskAction 'pause' pauses the tasks and deletes the profile", async () => {
    const fixture = await createFixture({ initialState: makeTaskProfileState() });
    fixtures.push(fixture);
    await markTaskRunning(fixture);

    await fixture.runtime.deleteProfile("profile-tasks", { taskAction: "pause" });

    const state = fixture.store.getState();
    expect(state.profiles.some((p) => p.id === "profile-tasks")).toBe(false);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const taskWs = state.workspaces.find((w) => w.id === "ws-task") as any;
    // The runner pauses the agent (or it was already not running in this
    // fixture environment); it must NOT be left in an active state.
    expect(["paused", "stopped", "idle", "running"]).toContain(taskWs?.task?.state || "idle");
    expect(taskWs?.task?.state === "running").toBe(false);
  });

  test("profile without running tasks deletes without options as before", async () => {
    const base = makeTaskProfileState();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (base.projects[1] as any).task.state = "completed";
    const fixture = await createFixture({ initialState: base });
    fixtures.push(fixture);

    await fixture.runtime.deleteProfile("profile-tasks");
    expect(fixture.store.getState().profiles.some((p) => p.id === "profile-tasks")).toBe(false);
  });
});

describe("syncAttentionContext — per-viewer visibility union (mobile flip-flop regression)", () => {
  // Two viewers (e.g. a desktop window + a mobile/web client) used to share a
  // single global visible-session set, so whichever synced last won. A mobile
  // client on a non-terminal Azure "Review" tab reports [] visible terminals;
  // that [] wiped the desktop's visible terminal out of the global set, and the
  // two viewers flip-flopped it on every sync — re-rendering the mobile and
  // spamming terminal resizes. Visibility is now tracked per viewer and
  // unioned: a session visible in ANY viewer counts as visible.
  //
  // backend:tests deliberately lives in a workspace that is NOT active in any
  // window slot, so nothing but the explicit syncs below marks it visible.
  // The exit alert is gated by !isSessionVisible, so "alert raised" is the
  // observable proxy for "the runtime thinks the session is hidden".
  async function createTwoViewerFixture() {
    return createFixture({
      initialState: {
        activeProjectId: "frontend",
        profiles: [{ id: "default", name: "Default" }],
        projects: [
          {
            id: "frontend",
            name: "Frontend",
            kind: "terminal",
            profileId: "default",
            cwd: "/tmp/frontend",
            activePanelId: "claude",
            panels: [{ id: "claude", title: "Claude", command: "", shell: true, startup: "default" }],
          },
          {
            id: "backend",
            name: "Backend",
            kind: "terminal",
            profileId: "default",
            cwd: "/tmp/backend",
            activePanelId: "tests",
            panels: [
              {
                id: "tests",
                title: "Tests",
                command: "npm test",
                shell: true,
                startup: "manual",
                // Opt back in to shell-exit alerts (globally off via agentsOnly).
                alertsForceOn: true,
              },
            ],
          },
        ],
        windowSlots: [
          {
            id: "win-a",
            profileId: "default",
            activeWorkspaceId: "frontend",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 1000,
          },
          {
            id: "win-b",
            profileId: "default",
            activeWorkspaceId: "frontend",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 2000,
          },
        ],
      },
    });
  }

  // Drive backend:tests to a non-zero exit after marking it user-interactive.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function runToFailingExit(fixture: any) {
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:tests", data: "$ " });
    fixture.runtime.writeToSession("backend:tests", "npm test\r");
    fixture.sessionManager.emit("terminal:exit", { sessionId: "backend:tests", exitCode: 2, intentional: false });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function prepareAgentHookSession(fixture: any) {
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:tests", data: "$ " });
    await vi.advanceTimersByTimeAsync(16_000);
    fixture.runtime.writeToSession("backend:tests", "claude\r");
    await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["backend:tests"], windowId: "win-a" });
  }

  test("a second viewer reporting [] does not wipe the first viewer's visible session", async () => {
    const fixture = await createTwoViewerFixture();
    fixtures.push(fixture);

    // Desktop (win-a) is looking at backend:tests; mobile (win-b) is on a
    // non-terminal review tab and reports nothing visible.
    await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["backend:tests"], windowId: "win-a" });
    await fixture.runtime.syncAttentionContext({ visibleSessionIds: [], windowId: "win-b" });

    runToFailingExit(fixture);

    // Still visible via win-a → no alert. Pre-fix, win-b's [] clobbered the
    // global set and this raised an alert.
    expect(fixture.runtime.getPayload().attention.byProject.backend).toBeUndefined();
  });

  test("order does not matter: the [] viewer syncing last still does not clobber", async () => {
    const fixture = await createTwoViewerFixture();
    fixtures.push(fixture);

    // Reverse order from the previous test: the empty sync arrives last, which
    // under the old last-writer-wins global set was the worst case.
    await fixture.runtime.syncAttentionContext({ visibleSessionIds: [], windowId: "win-b" });
    await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["backend:tests"], windowId: "win-a" });
    await fixture.runtime.syncAttentionContext({ visibleSessionIds: [], windowId: "win-b" });

    runToFailingExit(fixture);

    expect(fixture.runtime.getPayload().attention.byProject.backend).toBeUndefined();
  });

  test("once the only viewer that saw the session drops, it is no longer visible", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoViewerFixture();
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["backend:tests"], windowId: "win-a" });
      await fixture.runtime.syncAttentionContext({ visibleSessionIds: [], windowId: "win-b" });

      // The viewer that had it visible goes away (window closed / socket dropped).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.runtime as any).dropViewerVisibility("win-a");
      // Advance past the 5s visibility grace window so the session is fully hidden.
      await vi.advanceTimersByTimeAsync(6_000);

      runToFailingExit(fixture);

      expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("recent-visibility grace still suppresses an ordinary same-turn completion", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoViewerFixture();
      fixtures.push(fixture);
      await prepareAgentHookSession(fixture);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.runtime as any).dropViewerVisibility("win-a");
      await vi.advanceTimersByTimeAsync(1_000);
      fixture.runtime.notifyAgentHook("backend:tests", "", "Stop");

      expect(fixture.runtime.getPayload().attention.byProject.backend).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("urgent hooks bypass recent-visibility grace after the viewer drops", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoViewerFixture();
      fixtures.push(fixture);
      await prepareAgentHookSession(fixture);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.runtime as any).dropViewerVisibility("win-a");
      await vi.advanceTimersByTimeAsync(1_000);
      fixture.runtime.notifyAgentHook("backend:tests", "permission_prompt");

      expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a completion from a newer submitted turn bypasses recent-visibility grace", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoViewerFixture();
      fixtures.push(fixture);
      await prepareAgentHookSession(fixture);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.runtime as any).dropViewerVisibility("win-a");
      await vi.advanceTimersByTimeAsync(1_000);
      fixture.runtime.notifyAgentHook("backend:tests", "", "UserPromptSubmit");
      fixture.runtime.notifyAgentHook("backend:tests", "", "Stop");

      expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a selected tab in a blurred window still captures urgent hooks", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoViewerFixture();
      fixtures.push(fixture);
      await prepareAgentHookSession(fixture);
      await fixture.runtime.syncAttentionContext({
        visibleSessionIds: ["backend:tests"],
        windowId: "win-a",
        windowFocused: false,
      });

      fixture.runtime.notifyAgentHook("backend:tests", "permission_prompt");

      expect(fixture.runtime.getPayload().attention.byProject.backend?.alerts[0]?.kind).toBe("question");
    } finally {
      vi.useRealTimers();
    }
  });

  test("terminal keypresses keep a real question and a submitted turn supersedes it", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoViewerFixture();
      fixtures.push(fixture);
      await prepareAgentHookSession(fixture);
      await fixture.runtime.syncAttentionContext({
        visibleSessionIds: ["backend:tests"],
        windowId: "win-a",
        windowFocused: false,
      });
      fixture.runtime.notifyAgentHook("backend:tests", "permission_prompt");
      expect(fixture.runtime.getPayload().attention.byProject.backend?.alerts[0]?.kind).toBe("question");
      fixture.runtime.notifyAgentHook("backend:tests", "elicitation_dialog");
      await Promise.resolve();
      await Promise.resolve();
      expect(fixture.runtime.getPayload().attention.byProject.backend?.alerts[0]?.detail).toBe(
        "hook:Notification:elicitation_dialog",
      );

      await vi.advanceTimersByTimeAsync(10_000);
      fixture.runtime.writeToSession("backend:tests", "\x1b[B");
      fixture.runtime.writeToSession("backend:tests", "draft answer");
      expect(fixture.runtime.getPayload().attention.byProject.backend?.alerts[0]?.kind).toBe("question");

      fixture.runtime.notifyAgentHook("backend:tests", "", "UserPromptSubmit");
      await Promise.resolve();
      await Promise.resolve();
      expect(fixture.runtime.getPayload().attention.byProject.backend).toBeUndefined();
      fixture.runtime.notifyAgentHook("backend:tests", "", "Stop");
      await Promise.resolve();
      await Promise.resolve();
      expect(fixture.runtime.getPayload().attention.byProject.backend?.alerts[0]).toMatchObject({
        kind: "completed",
        detail: "hook:Stop",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("removeWindowSlot drops the closed window's visible-session contribution", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoViewerFixture();
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["backend:tests"], windowId: "win-a" });

      // Closing the window must remove its visibility contribution, not leave
      // backend:tests pinned "visible" forever (which would suppress its alerts).
      await fixture.runtime.removeWindowSlot("win-a");
      await vi.advanceTimersByTimeAsync(6_000);

      runToFailingExit(fixture);

      expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a real viewer sync supersedes the viewer-less activation primer", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createTwoViewerFixture();
      fixtures.push(fixture);

      // Viewer-less path (legacy/internal activateWorkspace with no windowId)
      // primes the default bucket with backend:tests visible.
      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["backend:tests"] });
      // A real viewer (win-a) then reports it is looking at something else.
      // This must drop the primer so backend:tests stops counting as visible
      // — otherwise the primer would suppress its alerts indefinitely.
      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"], windowId: "win-a" });
      await vi.advanceTimersByTimeAsync(6_000);

      runToFailingExit(fixture);

      expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// Regression tests: review-code-quality-2026-07.md — fire-and-forget /
// silently-swallowed catches in the runtime now log instead of vanishing.
//
// Several of these spy on the real winston logger rather than mocking
// "./logger.js" wholesale (which would affect every test above). getLogger()
// returns a proxy that dispatches to the CURRENT singleton at call time
// (see logger.ts), so calling reconfigureLogger() here hands back a fresh
// winston.Logger instance that every existing `log = getLogger(...)` proxy
// (including the runtime modules' own module-level `log`) will use for its next
// call — spying on that instance's methods captures the runtime's log calls
// without touching how any other test in this file logs.
// ---------------------------------------------------------------------------

describe("ensureSessionSafe — fire-and-forget ensureSession failures are logged, not unhandled", () => {
  test("activateSession: a rejecting ensureSession is caught and logged via log.error", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    fixture.sessionManager.ensureSession = vi.fn().mockRejectedValue(new Error("boom: ensureSession"));

    const calls = captureLogCalls();
    try {
      // No workspace named "proj" needs to exist in state — ensureSessionSafe
      // fires unconditionally regardless of whether the store.mutate lookup
      // found a matching workspace.
      await fixture.runtime.activateSession("proj:shell");
      // Let the fire-and-forget .catch() microtask run.
      await new Promise((r) => setImmediate(r));

      expect(calls).toContainEqual(
        expect.objectContaining({
          level: "error",
          message: "ensureSession failed",
          meta: expect.objectContaining({ sessionId: "proj:shell", err: "boom: ensureSession" }),
        }),
      );
    } finally {
      logCallCapture.current = null;
    }
  });
});

describe("runtime forwards pre-spawn terminal dimensions", () => {
  test("a resize before workspace activation determines the real PTY spawn dimensions", async () => {
    const ptyHandle = {
      onData: vi.fn(),
      onExit: vi.fn(),
      resize: vi.fn(),
      write: vi.fn(),
      kill: vi.fn(),
    };
    const spawnPty = vi.spyOn(pty, "spawn").mockReturnValue(ptyHandle as unknown as IPty);

    const fixture = await createFixture({
      initialState: {
        activeWorkspaceId: "home-workspace",
        profiles: [{ id: "default", name: "Default", workspaceIds: [] }],
        workspaces: [
          {
            id: "home-workspace",
            name: "Home",
            kind: "terminal",
            cwd: os.tmpdir(),
            profileId: "default",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", startup: "manual" }],
          },
          {
            id: "review-workspace",
            name: "PR #28328",
            kind: "terminal",
            cwd: os.tmpdir(),
            profileId: "default",
            activePanelId: "agent",
            panels: [{ id: "agent", title: "Claude Code", command: "", startup: "default" }],
          },
        ],
      },
      dependencies: { SessionManager },
    });
    fixtures.push(fixture);

    const sessionId = "review-workspace:agent";
    try {
      fixture.runtime.resizeSession(sessionId, { cols: 176, rows: 56 });
      await fixture.runtime.activateSession(sessionId);

      expect(spawnPty).toHaveBeenCalledOnce();
      expect(spawnPty.mock.calls[0]?.[2]).toMatchObject({ cols: 176, rows: 56 });
    } finally {
      spawnPty.mockRestore();
    }
  });
});

describe("suspectRateLimit — confirm-timer failures are caught, not unhandled", () => {
  test("a throw from taskRunner.onAgentRateLimited inside the confirm timer is caught and logged via log.warn", async () => {
    const onAgentRateLimitedSpy = vi.spyOn(AgentTaskRunner.prototype, "onAgentRateLimited").mockImplementation(() => {
      throw new Error("boom: onAgentRateLimited");
    });
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({
        initialState: {
          activeWorkspaceId: "ws",
          workspaces: [
            {
              id: "ws",
              name: "WS",
              kind: "terminal",
              cwd: "/tmp/ws",
              activePanelId: "shell",
              panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
            },
          ],
        },
      });
      fixtures.push(fixture);

      const calls = captureLogCalls();

      // "HTTP 429" matches the generic-fallback rate-limit detector without
      // any clock-parsing, keeping the trigger deterministic.
      fixture.sessionManager.emit("terminal:data", {
        sessionId: "ws:shell",
        data: "Error: HTTP 429 Too Many Requests\r\n",
      });

      // Advance past the confirm window; the async IIFE body runs on this timer.
      await vi.advanceTimersByTimeAsync(60_000);

      expect(calls).toContainEqual(
        expect.objectContaining({
          level: "warn",
          message: "rate-limit confirm-timer failed",
          meta: expect.objectContaining({ sessionId: "ws:shell", workspaceId: "ws", panelId: "shell" }),
        }),
      );
    } finally {
      logCallCapture.current = null;
      onAgentRateLimitedSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  test("does not deliver a pending confirmation to a replacement task after WORK_LOCK probe", async () => {
    const fixture = await createFixture({
      initialState: { workspaces: [makeTaskWorkspace({ id: "ws-rate", taskId: "task-old", state: "running" })] },
    });
    fixtures.push(fixture);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await fixture.store.mutate((draft: any) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const workspace = draft.workspaces.find((item: any) => item.id === "ws-rate");
      workspace.task.state = "running";
    });

    vi.useFakeTimers();
    let finishWorkLockProbe!: (completed: boolean) => void;
    const isWorkerCompletedSpy = vi.spyOn(AgentTaskRunner.prototype, "isWorkerCompleted").mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finishWorkLockProbe = resolve;
        }),
    );
    const onAgentRateLimitedSpy = vi.spyOn(AgentTaskRunner.prototype, "onAgentRateLimited");
    try {
      fixture.sessionManager.emit("terminal:data", {
        sessionId: "ws-rate:panel-worker",
        data: "Error: HTTP 429 Too Many Requests\r\n",
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(finishWorkLockProbe).toBeTypeOf("function");

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await fixture.store.mutate((draft: any) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const workspace = draft.workspaces.find((item: any) => item.id === "ws-rate");
        workspace.task.taskId = "task-replacement";
      });
      finishWorkLockProbe(false);
      await Promise.resolve();
      await Promise.resolve();

      expect(onAgentRateLimitedSpy).not.toHaveBeenCalled();
      expect(fixture.runtime.getPayload().attention.byWorkspace["ws-rate"]?.alerts || []).toHaveLength(0);
    } finally {
      isWorkerCompletedSpy.mockRestore();
      onAgentRateLimitedSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("dispatchAgentHookEvent call sites — an async rejection is logged via log.warn, not unhandled", () => {
  afterEach(() => {
    classifyHookEventOverride.current = null;
  });

  test("notifyAgentHook (IPC call site): a rejecting dispatch is caught and logged, doesn't crash the caller", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    classifyHookEventOverride.current = () => {
      throw new Error("boom: classifyHookEvent");
    };

    const calls = captureLogCalls();
    try {
      // notifyAgentHook is synchronous (fire-and-forget) — must not throw
      // even though the underlying dispatch rejects.
      expect(() => fixture.runtime.notifyAgentHook("proj:panel", "idle_prompt", "Notification")).not.toThrow();
      await new Promise((r) => setImmediate(r));

      expect(calls).toContainEqual(
        expect.objectContaining({
          level: "warn",
          message: "hook dispatch failed",
          meta: expect.objectContaining({ sessionId: "proj:panel", hook: "Notification" }),
        }),
      );
    } finally {
      logCallCapture.current = null;
    }
  });
});

describe("runShellGitRefresh — a rejecting refreshGit is logged via log.debug", () => {
  test("scheduleGitRefreshFromShell → runShellGitRefresh: a rejecting git.refreshWorkspaces is caught and logged", async () => {
    const fixture = await createFixture({
      initialState: {
        activeWorkspaceId: "ws-a",
        workspaces: [
          {
            id: "ws-a",
            name: "Shell ws-a",
            kind: "terminal",
            cwd: "/repo/ws-a",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    // Drain the background init refresh before rigging the rejection.
    await new Promise((r) => setTimeout(r, 50));

    fixture.git.refreshWorkspaces = vi.fn().mockRejectedValue(new Error("boom: refreshWorkspaces"));

    const calls = captureLogCalls();
    vi.useFakeTimers();
    try {
      fixture.runtime.scheduleGitRefreshFromShell("ws-a");
      await vi.advanceTimersByTimeAsync(1_000);

      expect(calls).toContainEqual(
        expect.objectContaining({
          level: "debug",
          message: "shell git refresh failed",
          meta: expect.objectContaining({ workspaceId: "ws-a", err: "boom: refreshWorkspaces" }),
        }),
      );
    } finally {
      vi.useRealTimers();
      logCallCapture.current = null;
    }
  });
});

describe("low-severity silent-catch batch — each now logs on failure", () => {
  test("ensureNotifyScript resolving { ok: false } (it never rejects) is logged via log.error", async () => {
    ensureNotifyScriptOverride.current = async () => ({
      ok: false,
      path: "/fake/notify.mjs",
      error: "EACCES: permission denied",
    });

    const calls = captureLogCalls();
    try {
      const fixture = await createFixture();
      fixtures.push(fixture);

      expect(calls).toContainEqual(
        expect.objectContaining({
          level: "error",
          message: "ensureNotifyScript failed — agent hooks may not work",
          meta: expect.objectContaining({ err: "EACCES: permission denied" }),
        }),
      );
    } finally {
      ensureNotifyScriptOverride.current = null;
      logCallCapture.current = null;
    }
  });

  test("broadcastState microtask: a throw from getPayload() (via sessions.getWorkspace) is caught and logged via log.error", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    const calls = captureLogCalls();
    try {
      fixture.sessionManager.getWorkspace = () => {
        throw new Error("boom: getWorkspace");
      };
      // git's "updated" listener calls broadcastState() with nothing else
      // running synchronously afterward — a clean trigger for the queued
      // microtask's own internal getPayload() call, isolated from any other
      // code path that might also call getPayload().
      fixture.git.emit("updated");
      // Let the queued microtask run.
      await new Promise((r) => setImmediate(r));

      expect(calls).toContainEqual(
        expect.objectContaining({
          level: "error",
          message: "broadcastState tick failed",
          meta: expect.objectContaining({ err: expect.stringContaining("boom: getWorkspace") }),
        }),
      );
    } finally {
      logCallCapture.current = null;
    }
  });
});

// ---------------------------------------------------------------------------
// workspace.lastWorkedAt — stamped only by confirmed user WORK
//
// V2 plan, Fáze 3. The predecessor (`lastUsedAt`) was stamped by every
// activation, so merely clicking through workspaces reordered the sidebar's
// recent view. The contract is now a closed positive allowlist: navigation
// never stamps, and an action stamps only once it has succeeded.
// ---------------------------------------------------------------------------

describe("workspace lastWorkedAt — the work allowlist", () => {
  function recentIso(iso: string | undefined): boolean {
    if (!iso) return false;
    const age = Date.now() - Date.parse(iso);
    return Number.isFinite(age) && age >= 0 && age < 10_000;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function workedAt(fixture: any, workspaceId: string): string | undefined {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return fixture.store.getState().workspaces.find((w: any) => w.id === workspaceId)?.lastWorkedAt;
  }

  // --- Navigation is not work -------------------------------------------

  test("desktop activateWorkspaceInWindow stamps nothing", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    await fixture.runtime.activateWorkspaceInWindow("ws-a1", "win-1");

    expect(workedAt(fixture, "ws-a1")).toBeUndefined();
  });

  test("desktop activateSessionInWindow (tab switch) stamps nothing", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    await fixture.runtime.activateSessionInWindow("ws-a1:shell", "win-1");

    expect(workedAt(fixture, "ws-a1")).toBeUndefined();
  });

  test("legacy activateWorkspace / activateSession stamp nothing", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    await fixture.runtime.activateWorkspace("ws-a1");
    await fixture.runtime.activateSession("ws-a1:shell");

    expect(workedAt(fixture, "ws-a1")).toBeUndefined();
  });

  test("remote activate workspace/session stamp nothing", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    const registry = new RemoteClientRegistry();
    fixture.runtime.setRemoteClientRegistry(registry);
    registry.getOrCreate("mobile-1", fixture.store.getState(), "profile-a");

    await fixture.runtime.activateWorkspaceForRemoteClient("mobile-1", "ws-a1");
    await fixture.runtime.activateSessionForRemoteClient("mobile-1", "ws-a1", "ws-a1:shell");

    expect(workedAt(fixture, "ws-a1")).toBeUndefined();
    // The desktop window's own slot still never follows a remote activation.
    expect(fixture.store.getState().windowSlots!.find((s) => s.id === "win-1")?.activeWorkspaceId).toBe("ws-a1");
  });

  // The renderer restores a workspace's tab from its stored activeViewId /
  // activePanelId. The phone's terminal-tab switches never wrote them (only its
  // non-terminal views did), so switching away and back landed on a stale view.
  test("remote tab switch is remembered per workspace — and still stamps nothing", async () => {
    const state = makeProfileSwitchState();
    state.projects[0].panels.push({ id: "logs", title: "Logs", command: "", shell: true, startup: "default" });
    (state.projects[0] as Record<string, unknown>).activeViewId = "git:ws-a1";
    state.projects.push({ ...state.projects[0], id: "ws-a2", name: "A2", activePanelId: "shell" });
    const fixture = await createFixture({ initialState: state });
    fixtures.push(fixture);
    const registry = new RemoteClientRegistry();
    fixture.runtime.setRemoteClientRegistry(registry);
    registry.getOrCreate("mobile-1", fixture.store.getState(), "profile-a");

    await fixture.runtime.activateWorkspaceForRemoteClient("mobile-1", "ws-a1");
    await fixture.runtime.activateSessionForRemoteClient("mobile-1", "ws-a1", "ws-a1:logs");
    await fixture.runtime.activateWorkspaceForRemoteClient("mobile-1", "ws-a2");
    await fixture.runtime.activateWorkspaceForRemoteClient("mobile-1", "ws-a1");

    const ws = fixture.store.getState().workspaces.find((w) => w.id === "ws-a1")!;
    expect(ws.activeViewId).toBe("ws-a1:logs");
    expect(ws.activePanelId).toBe("logs");
    expect(workedAt(fixture, "ws-a1")).toBeUndefined();
    // Remembering the phone's tab never moves the desktop's own selection.
    expect(fixture.store.getState().activeWorkspaceId).toBe("ws-a1");
    expect(fixture.store.getState().windowSlots!.find((s) => s.id === "win-1")?.activeSessionId).toBe("ws-a1:shell");
  });

  test("putting a workspace in the grid and focusing it stamps nothing", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    // The grid + a cell activation is also the "reveal from RUNNING" path —
    // both are pure navigation.
    await fixture.runtime.enableWorkspaceGrid("grid", ["ws-a1", null, null, null], "win-1");
    await fixture.runtime.activateWorkspaceInWindow("ws-a1", "win-1");

    expect(workedAt(fixture, "ws-a1")).toBeUndefined();
  });

  test("a background git refresh stamps nothing (same principle covers PR polling and attention)", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    await fixture.runtime.refreshGitState("ws-a1");

    expect(workedAt(fixture, "ws-a1")).toBeUndefined();
  });

  // --- Terminal input ----------------------------------------------------

  test("a viewer typing into a session stamps its workspace", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    fixture.runtime.writeToSession("ws-a1:shell", "ls\r", "win-1");
    await fixture.store.flush();

    expect(recentIso(workedAt(fixture, "ws-a1"))).toBe(true);
  });

  test("an internal writer (task runner injecting a prompt) stamps nothing", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    fixture.runtime.writeToSession("ws-a1:shell", "ls\r");
    await fixture.store.flush();

    expect(workedAt(fixture, "ws-a1")).toBeUndefined();
  });

  test("clicking into a pane to watch it (mouse escapes only) stamps nothing", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    fixture.runtime.writeToSession("ws-a1:shell", "\x1b[<0;10;5M", "win-1");
    await fixture.store.flush();

    expect(workedAt(fixture, "ws-a1")).toBeUndefined();
  });

  test("keystrokes within the throttle window cost a single persist", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    fixture.runtime.writeToSession("ws-a1:shell", "l", "win-1");
    await fixture.store.flush();
    const firstStamp = workedAt(fixture, "ws-a1");
    expect(firstStamp).toBeDefined();

    for (const char of "s -la") fixture.runtime.writeToSession("ws-a1:shell", char, "win-1");
    fixture.runtime.writeToSession("ws-a1:shell", "ls\r", "win-1");
    await fixture.store.flush();

    expect(workedAt(fixture, "ws-a1")).toBe(firstStamp);
  });

  test("typing from another viewer remains accepted and respects the stamp throttle", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    // The first viewer types and stamps the workspace.
    fixture.runtime.writeToSession("ws-a1:shell", "ls\r", "win-1");
    await fixture.store.flush();
    const stampedAt = workedAt(fixture, "ws-a1");

    // A second viewer's keystroke is accepted; the existing throttle avoids
    // another persist for the same workspace.
    expect(fixture.runtime.writeToSession("ws-a1:shell", "x", "win-2")).toMatchObject({ ok: true });
    await fixture.store.flush();

    expect(workedAt(fixture, "ws-a1")).toBe(stampedAt);
  });

  // --- Attached task ownership -------------------------------------------

  /**
   * An attached (Companion loop) task presents the SOURCE workspace's Primary
   * tab inside the task workspace. The physical session id still names the
   * source workspace, so without an origin claim the user's typing would bump
   * the wrong workspace's recency.
   */
  function makeAttachedTaskState() {
    const state = makeProfileSwitchState();
    state.projects.push({
      id: "ws-task",
      name: "Companion loop",
      kind: "task",
      profileId: "profile-a",
      cwd: "/tmp/a1",
      activePanelId: "panel-dashboard",
      panels: [
        { id: "panel-dashboard", title: "Dashboard", command: "__task-dashboard__", shell: false, startup: "none" },
        { id: "panel-judge", title: "Companion", command: "echo judge", shell: true, startup: "default" },
      ],
      task: {
        taskId: "task-1",
        description: "review",
        parentWorkspaceId: "ws-a1",
        worktreeBase: "",
        worktreeBranch: "",
        workerPanelId: "shell",
        judgePanelId: "panel-judge",
        maxRounds: 5,
        state: "running",
        mode: "attached",
        workerWorkspaceId: "ws-a1",
        companionRole: "reviewer",
        rounds: [],
        currentRound: 1,
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return state;
  }

  test("typing into an attached Primary credits the TASK workspace, not the source", async () => {
    const fixture = await createFixture({ initialState: makeAttachedTaskState() });
    fixtures.push(fixture);

    // The session id is the source workspace's; the viewer typed in the task card.
    fixture.runtime.writeToSession("ws-a1:shell", "ls\r", "win-1", "ws-task");
    await fixture.store.flush();

    expect(recentIso(workedAt(fixture, "ws-task"))).toBe(true);
    expect(workedAt(fixture, "ws-a1")).toBeUndefined();
  });

  test("typing into the same session from the source workspace credits the source", async () => {
    const fixture = await createFixture({ initialState: makeAttachedTaskState() });
    fixtures.push(fixture);

    fixture.runtime.writeToSession("ws-a1:shell", "ls\r", "win-1", "ws-a1");
    await fixture.store.flush();

    expect(recentIso(workedAt(fixture, "ws-a1"))).toBe(true);
    expect(workedAt(fixture, "ws-task")).toBeUndefined();
  });

  test("an unvalidated origin claim is ignored and the session's own workspace is credited", async () => {
    const fixture = await createFixture({ initialState: makeAttachedTaskState() });
    fixtures.push(fixture);

    // ws-b1 neither owns the session nor binds it as a task role.
    fixture.runtime.writeToSession("ws-a1:shell", "ls\r", "win-1", "ws-b1");
    await fixture.store.flush();

    expect(workedAt(fixture, "ws-b1")).toBeUndefined();
    expect(recentIso(workedAt(fixture, "ws-a1"))).toBe(true);
  });

  test("a cross-profile task workspace cannot claim another profile's session", async () => {
    const state = makeAttachedTaskState();
    // Same attached binding, but the task workspace now lives in the OTHER
    // profile — the claim must be refused even though the binding matches.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (state.projects.find((project: any) => project.id === "ws-task") as any).profileId = "profile-b";
    const fixture = await createFixture({ initialState: state });
    fixtures.push(fixture);

    fixture.runtime.writeToSession("ws-a1:shell", "ls\r", "win-1", "ws-task");
    await fixture.store.flush();

    expect(workedAt(fixture, "ws-task")).toBeUndefined();
    expect(recentIso(workedAt(fixture, "ws-a1"))).toBe(true);
  });

  // --- Creation, tasks, git ----------------------------------------------

  test("creating a workspace stamps it; a later edit does not, and never erases the stamp", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    await fixture.runtime.saveWorkspace({
      id: "ws-new",
      name: "Fresh",
      kind: "terminal",
      profileId: "profile-a",
      cwd: "/tmp/new",
      panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
    });
    const created = workedAt(fixture, "ws-new");
    expect(recentIso(created)).toBe(true);

    // A rename round-trips the workspace object WITHOUT lastWorkedAt (the
    // editor never sends it) — the stamp must survive, unchanged.
    await fixture.runtime.saveWorkspace({
      id: "ws-new",
      name: "Renamed",
      kind: "terminal",
      profileId: "profile-a",
      cwd: "/tmp/new",
      panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
    });
    expect(workedAt(fixture, "ws-new")).toBe(created);
  });

  test("a git mutation stamps the workspace, a read-only git call does not", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).logPage = vi.fn(async () => ({ entries: [], hasMore: false }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).commitAll = vi.fn(async () => ({ ok: true }));

    // Reading the log is looking, not working.
    await fixture.runtime.gitLogPage({ workspaceId: "ws-a1" });
    expect(workedAt(fixture, "ws-a1")).toBeUndefined();

    await fixture.runtime.gitCommitAll({ workspaceId: "ws-a1", message: "wip" });
    await fixture.store.flush();
    expect(recentIso(workedAt(fixture, "ws-a1"))).toBe(true);
  });

  test("a git mutation that resolves with { ok: false } stamps nothing", async () => {
    // V3 review, §4 P1. The manager reports a refused operation as a RESOLVED
    // structured failure, so "the promise resolved" was never a success test.
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).push = vi.fn(async () => ({ ok: false, summary: "remote rejected the push" }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).checkoutBranch = vi.fn(async () => ({ ok: false, summary: "Invalid branch name." }));

    const waitForGitOperation = watchOperation(fixture);
    const pushed = await fixture.runtime.gitPush({ workspaceId: "ws-a1" });
    await waitForGitOperation(pushed.operationId);
    const checked = await fixture.runtime.gitCheckoutBranch({ workspaceId: "ws-a1", branch: "-oops" });
    await fixture.store.flush();

    // The long action is accepted immediately; its structured refusal remains
    // available through the generic operation outcome.
    expect(pushed).toMatchObject({ started: true, operationId: expect.any(String) });
    expect(checked.result.ok).toBe(false);
    expect(workedAt(fixture, "ws-a1")).toBeUndefined();
  });

  test("long Git failures retain warnings, hook diagnostics, and conflict context", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).pull = vi.fn(async () => ({
      ok: false,
      summary: "Pull stopped because Git reported conflicts or requires manual resolution.",
      warnings: ["Saved local changes were restored."],
      conflicts: ["src/conflicted.ts"],
      operationState: { kind: "merge", inProgress: true, conflicts: ["src/conflicted.ts"] },
      rawOutput: "pre-pull check: generated client is out of date",
    }));
    const waitForGitOperation = watchOperation(fixture);

    const started = await fixture.runtime.gitPull({ workspaceId: "ws-a1" });
    const outcome = await waitForGitOperation(started.operationId);

    expect(outcome).toMatchObject({
      kind: "git.pull",
      profileId: "profile-a",
      workspaceId: "ws-a1",
      rootPath: "",
    });
    expect("error" in outcome).toBe(true);
    if ("error" in outcome) {
      expect(outcome.error).toMatchObject({
        code: "git_operation_failed",
        warnings: ["Saved local changes were restored."],
        conflicts: ["src/conflicted.ts"],
        rawOutput: "pre-pull check: generated client is out of date",
      });
      expect(outcome.error.message).toContain("pre-pull check: generated client is out of date");
      expect(outcome.error.message).toContain("Saved local changes were restored.");
      expect(outcome.error.message).toContain("src/conflicted.ts");
      expect(outcome.error.message).toContain("manual resolution");
    }
  });

  test.each([
    ["fetch", "gitFetch", "fetch", {}],
    ["push", "gitPush", "push", {}],
    ["force push", "gitForcePushWithLease", "forcePushWithLease", {}],
    ["remote branch deletion", "gitDeleteRemoteBranch", "deleteRemoteBranch", { branch: "feature/topic" }],
    ["tag push", "gitPushTag", "pushTag", { tagName: "v1.2.3" }],
    ["push all tags", "gitPushAllTags", "pushAllTags", {}],
    ["remote tag deletion", "gitDeleteRemoteTag", "deleteRemoteTag", { tagName: "v1.2.3" }],
    ["merge", "gitMergeIntoCurrent", "mergeIntoCurrent", { baseBranch: "origin/main" }],
    ["rebase", "gitRebaseOnto", "rebaseOnto", { baseBranch: "origin/main" }],
  ] as const)(
    "preserves structured diagnostics for long Git %s failures",
    async (_label, runtimeMethod, gitMethod, input) => {
      const fixture = await createFixture({ initialState: makeProfileSwitchState() });
      fixtures.push(fixture);
      const failedAction = vi.fn(async () => ({
        ok: false,
        summary: "Remote operation was rejected.",
        warnings: ["The pre-operation check failed."],
        conflicts: ["src/conflicted.ts"],
        operationState: { kind: "merge", inProgress: true, conflicts: ["src/conflicted.ts"] },
        rawOutput: "hook: generated code is stale",
      }));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.git as any)[gitMethod] = failedAction;
      const waitForGitOperation = watchOperation(fixture);

      const started = await fixture.runtime[runtimeMethod]({ workspaceId: "ws-a1", ...input });
      const outcome = await waitForGitOperation(started.operationId);

      expect(failedAction).toHaveBeenCalledTimes(1);
      expect("error" in outcome).toBe(true);
      if ("error" in outcome) {
        expect(outcome.error).toMatchObject({
          code: "git_operation_failed",
          warnings: ["The pre-operation check failed."],
          conflicts: ["src/conflicted.ts"],
          rawOutput: "hook: generated code is stale",
        });
        expect(outcome.error.message).toContain("Remote operation was rejected.");
        expect(outcome.error.message).toContain("src/conflicted.ts");
        expect(outcome.error.message).toContain("generated code is stale");
      }
    },
  );

  test("a successful git mutation stamps the persisted state AND the returned payload", async () => {
    // V3 review, §4 P2. `runGitWorkspaceAction` built the response payload
    // before the stamp, so a renderer adopting it overwrote the fresh
    // broadcast with a pre-stamp snapshot.
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).commitAll = vi.fn(async () => ({ ok: true, summary: "1 file committed." }));

    const response = await fixture.runtime.gitCommitAll({ workspaceId: "ws-a1", message: "wip" });
    await fixture.store.flush();

    expect(recentIso(workedAt(fixture, "ws-a1"))).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const inPayload = (response.payload as any).appState.workspaces.find((w: any) => w.id === "ws-a1")?.lastWorkedAt;
    expect(inPayload).toBe(workedAt(fixture, "ws-a1"));
  });

  test.each([
    ["succeeds", { ok: true, summary: "1 file committed." }],
    ["stops on a conflict", { ok: false, summary: "Commit stopped on a conflict.", conflicts: ["a.ts"] }],
  ])("a git mutation that %s answers with the snapshot read after it, not before it", async (_label, outcome) => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).commitAll = vi.fn(async () => outcome);
    const refreshWorkspaces = fixture.git.refreshWorkspaces.bind(fixture.git);
    fixture.git.refreshWorkspaces = async (projects, options) => {
      await Promise.resolve();
      await Promise.resolve();
      await refreshWorkspaces(projects, options);
      for (const snapshot of fixture.git.snapshots.values()) snapshot.lastUpdatedAt = "after-mutation";
    };

    const response = await fixture.runtime.gitCommitAll({ workspaceId: "ws-a1", message: "wip" });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((response.payload as any).git.workspaces["ws-a1"]?.lastUpdatedAt).toBe("after-mutation");
  });

  test("a git mutation with no structured status still stamps on resolve", async () => {
    // A few mutations resolve with a plain payload and no `ok` field at all;
    // for those the resolution IS the success signal.
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).commitAll = vi.fn(async () => ({ summary: "done" }));

    await fixture.runtime.gitCommitAll({ workspaceId: "ws-a1", message: "wip" });
    await fixture.store.flush();

    expect(recentIso(workedAt(fixture, "ws-a1"))).toBe(true);
  });

  test("a workspace edit can never move lastWorkedAt — the field is backend-owned", async () => {
    // V3 review, §4 P2. A long-open editor round-trips whatever stamp it
    // loaded; an older-but-truthy value used to overwrite newer work.
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).commitAll = vi.fn(async () => ({ ok: true }));

    await fixture.runtime.gitCommitAll({ workspaceId: "ws-a1", message: "wip" });
    await fixture.store.flush();
    const stamped = workedAt(fixture, "ws-a1");
    expect(recentIso(stamped)).toBe(true);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const current = fixture.store.getState().workspaces.find((w: any) => w.id === "ws-a1") as any;

    // A stale editor payload carrying an OLD timestamp.
    await fixture.runtime.saveWorkspace({ ...current, name: "Renamed", lastWorkedAt: "2020-01-01T00:00:00.000Z" });
    expect(workedAt(fixture, "ws-a1")).toBe(stamped);

    // …and a NEWER one is refused just as flatly: no client owns this field.
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await fixture.runtime.saveWorkspace({ ...current, name: "Renamed twice", lastWorkedAt: future });
    expect(workedAt(fixture, "ws-a1")).toBe(stamped);
  });

  test("editing a never-worked workspace cannot invent a lastWorkedAt", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const current = fixture.store.getState().workspaces.find((w: any) => w.id === "ws-a1") as any;
    expect(current.lastWorkedAt).toBeUndefined();

    await fixture.runtime.saveWorkspace({ ...current, name: "Renamed", lastWorkedAt: "2026-08-30T09:00:00.000Z" });

    expect(workedAt(fixture, "ws-a1")).toBeUndefined();
  });

  test("a FAILED git mutation stamps nothing", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).push = vi.fn(() => Promise.reject(new Error("remote rejected")));

    const waitForGitOperation = watchOperation(fixture);
    const push = await fixture.runtime.gitPush({ workspaceId: "ws-a1" });
    expect(push).toMatchObject({ started: true, operationId: expect.any(String) });
    const outcome = await waitForGitOperation(push.operationId);
    expect(outcome).toHaveProperty("error");
    await fixture.store.flush();

    expect(workedAt(fixture, "ws-a1")).toBeUndefined();
  });

  test("creating a task workspace stamps it, and editing its brief stamps it again", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-task-work-"));
    tempPaths.push(cwd);
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    const created = await fixture.runtime.createTaskWorkspace({
      cwd,
      description: "First brief",
      activate: false,
    });
    const taskWorkspaceId = created.workspaceId;
    const createdStamp = workedAt(fixture, taskWorkspaceId);
    expect(recentIso(createdStamp)).toBe(true);

    // Roll the stamp back so a second, later stamp is observable.
    await fixture.store.mutate((draft: { workspaces: Array<{ id: string; lastWorkedAt?: string }> }) => {
      const ws = draft.workspaces.find((w) => w.id === taskWorkspaceId);
      if (ws) ws.lastWorkedAt = "2020-01-01T00:00:00.000Z";
    });

    const edited = await fixture.runtime.updateTaskDescription(taskWorkspaceId, "Second brief");
    expect(edited.ok).toBe(true);
    expect(recentIso(workedAt(fixture, taskWorkspaceId))).toBe(true);
  });

  test("editing the brief of a workspace that is not a task stamps nothing", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    const result = await fixture.runtime.updateTaskDescription("ws-a1", "not a task");

    expect(result.ok).toBe(false);
    expect(workedAt(fixture, "ws-a1")).toBeUndefined();
  });
});

describe("session activityStartedAt — run-start stamp for elapsed", () => {
  function agentState() {
    return {
      activeProjectId: "backend",
      projects: [
        {
          id: "backend",
          name: "Backend",
          kind: "terminal",
          cwd: "/tmp/backend",
          activePanelId: "claude",
          panels: [{ id: "claude", title: "Claude", command: "claude", shell: true, startup: "default" }],
        },
      ],
    };
  }

  function stampOf(fixture: { runtime: { getPayload: () => { attention: { sessions: Record<string, unknown> } } } }) {
    const session = fixture.runtime.getPayload().attention.sessions["backend:claude"] as
      { activity?: string; activityStartedAt?: number } | undefined;
    return session;
  }

  test("idle → running stamps a start; a repeated running → running never re-stamps", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({ initialState: agentState() });
      fixtures.push(fixture);

      // Not running yet: no start.
      fixture.runtime.notifyAgentHook("backend:claude", "", "Notification");
      expect(stampOf(fixture)?.activityStartedAt || 0).toBe(0);

      fixture.runtime.notifyAgentHook("backend:claude", "", "UserPromptSubmit");
      const first = stampOf(fixture)!;
      expect(first.activity).toBe("running");
      expect(first.activityStartedAt).toBeGreaterThan(0);

      // Six hours later the same turn is still running — a second
      // UserPromptSubmit-driven "running" must not move the start, otherwise a
      // long run would read as seconds. The clock is jumped with setSystemTime
      // rather than advanceTimersByTime so six hours of the runtime's periodic
      // timers don't have to actually run.
      vi.setSystemTime(new Date(Date.now() + 6 * 60 * 60 * 1000));
      fixture.runtime.notifyAgentHook("backend:claude", "", "UserPromptSubmit");
      expect(stampOf(fixture)?.activityStartedAt).toBe(first.activityStartedAt);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a successful agent turn survives idle, stale edits and restart without changing lastWorkedAt", async () => {
    const fixture = await createFixture({ initialState: agentState() });
    fixtures.push(fixture);
    const [before] = fixture.store.getState().workspaces;
    const hook = (event: string) => fixture.runtime.notifyAgentHook("backend:claude", "", event);
    hook("UserPromptSubmit");
    hook("Stop");
    await fixture.store.flush();
    const at = fixture.store.getState().workspaces[0].lastAgentFinishedAt;
    expect(Date.parse(at ?? "")).toBeGreaterThan(0);
    expect(fixture.store.getState().workspaces[0].lastWorkedAt).toBe(before.lastWorkedAt);
    await fixture.runtime.saveWorkspace({ ...before, name: "Renamed", lastAgentFinishedAt: "2001-01-01T00:00:00Z" });
    const restarted = await createFixture({ initialState: JSON.parse(JSON.stringify(fixture.store.getState())) });
    fixtures.push(restarted);
    const payload = restarted.runtime.getPayload();
    expect(projectMobileWorkspaces(payload.appState.workspaces, { attention: payload.attention })[0]).toMatchObject({
      name: "Renamed",
      lastFinishedAt: at,
    });
  });

  test("a stale editor, failed turn, interruption or late stop cannot manufacture a completion", async () => {
    const fixture = await createFixture({ initialState: agentState() });
    fixtures.push(fixture);
    const [workspace] = fixture.store.getState().workspaces;
    await fixture.runtime.saveWorkspace({ ...workspace, lastAgentFinishedAt: new Date().toISOString() });
    for (const end of ["StopFailure", "Interrupt", "SessionEnd"]) {
      fixture.runtime.notifyAgentHook("backend:claude", "", "UserPromptSubmit");
      fixture.runtime.notifyAgentHook("backend:claude", "", end);
      fixture.runtime.notifyAgentHook("backend:claude", "", "Stop");
      await fixture.store.flush();
      expect(fixture.store.getState().workspaces[0].lastAgentFinishedAt).toBeUndefined();
    }
  });

  test("a replacement terminal cannot finish its predecessor's turn", async () => {
    const fixture = await createFixture({ initialState: agentState() });
    fixtures.push(fixture);
    const sessionId = "backend:claude";
    fixture.runtime.notifyAgentHook(sessionId, "", "UserPromptSubmit");
    fixture.sessionManager.emit("terminal:spawned", { sessionId });
    fixture.runtime.notifyAgentHook(sessionId, "", "Stop");
    await fixture.store.flush();
    expect(fixture.store.getState().workspaces[0].lastAgentFinishedAt).toBeUndefined();
    const payload = fixture.runtime.getPayload();
    const [row] = projectMobileWorkspaces(payload.appState.workspaces, { attention: payload.attention });
    expect(row).not.toHaveProperty("agentActivityState");
    expect(row.attentionCount ?? 0).toBe(0);
    fixture.runtime.notifyAgentHook(sessionId, "", "UserPromptSubmit");
    fixture.runtime.notifyAgentHook(sessionId, "", "Stop");
    await fixture.store.flush();
    expect(fixture.store.getState().workspaces[0].lastAgentFinishedAt).toBeDefined();
  });

  test("running → done clears the start, and the fade to idle keeps it cleared", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({ initialState: agentState() });
      fixtures.push(fixture);

      fixture.runtime.notifyAgentHook("backend:claude", "", "UserPromptSubmit");
      expect(stampOf(fixture)?.activityStartedAt).toBeGreaterThan(0);

      fixture.runtime.notifyAgentHook("backend:claude", "", "Stop");
      expect(stampOf(fixture)?.activity).toBe("done");
      expect(stampOf(fixture)?.activityStartedAt).toBe(0);
      const finishedAt = new Date().toISOString();

      // scheduleActivityFade writes signal.activity directly, outside
      // setSessionActivity — it has to clear the stamp itself.
      await vi.advanceTimersByTimeAsync(4000);
      expect(stampOf(fixture)?.activity).toBe("idle");
      expect(stampOf(fixture)?.activityStartedAt).toBe(0);
      const payload = fixture.runtime.getPayload();
      expect(
        projectMobileWorkspaces(payload.appState.workspaces, { attention: payload.attention })[0].lastFinishedAt,
      ).toBe(finishedAt);
      // Neither a duplicate Stop nor a detached child represents another successful main turn.
      fixture.runtime.notifyAgentHook("backend:claude", "", "Stop");
      fixture.runtime.notifyAgentHook("backend:claude", "", "SubagentStart", { agent_id: "late" });
      fixture.runtime.notifyAgentHook("backend:claude", "", "SubagentStop", { agent_id: "late" });
      await fixture.store.flush();
      expect(fixture.store.getState().workspaces[0].lastAgentFinishedAt).toBe(finishedAt);
    } finally {
      vi.useRealTimers();
    }
  });

  test("the fade to idle clears a start that was still set (done reached via a subagent turn)", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({ initialState: agentState() });
      fixtures.push(fixture);

      // Background subagent keeps the session running past Stop…
      fixture.runtime.notifyAgentHook("backend:claude", "", "UserPromptSubmit");
      const started = stampOf(fixture)?.activityStartedAt;
      fixture.runtime.notifyAgentHook("backend:claude", "", "PreToolUse");
      fixture.runtime.notifyAgentHook("backend:claude", "", "Stop");
      expect(stampOf(fixture)?.activity).toBe("running");
      expect(stampOf(fixture)?.activityStartedAt).toBe(started);
      await fixture.store.flush();
      expect(fixture.store.getState().workspaces[0].lastAgentFinishedAt).toBeUndefined();

      // …then finishes, and the chip fades out.
      vi.setSystemTime(new Date(Date.now() + 5000));
      fixture.runtime.notifyAgentHook("backend:claude", "", "SubagentStop");
      await fixture.store.flush();
      expect(fixture.store.getState().workspaces[0].lastAgentFinishedAt).toBe(new Date().toISOString());
      await vi.advanceTimersByTimeAsync(4000);
      expect(stampOf(fixture)?.activity).toBe("idle");
      expect(stampOf(fixture)?.activityStartedAt).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("output during the run does not move the start (the regression that ruled out lastActivity)", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({ initialState: agentState() });
      fixtures.push(fixture);

      fixture.runtime.notifyAgentHook("backend:claude", "", "UserPromptSubmit");
      const started = stampOf(fixture)?.activityStartedAt;
      const lastActivityAtStart = (
        fixture.runtime.getPayload().attention.sessions["backend:claude"] as { lastActivity?: string }
      ).lastActivity;

      // Mid-turn traffic: a subagent starts, a minute passes, the user sends
      // another prompt into the same still-running turn.
      vi.setSystemTime(new Date(Date.now() + 60_000));
      fixture.runtime.notifyAgentHook("backend:claude", "", "PreToolUse");
      vi.setSystemTime(new Date(Date.now() + 60_000));
      fixture.runtime.notifyAgentHook("backend:claude", "", "UserPromptSubmit");

      const after = fixture.runtime.getPayload().attention.sessions["backend:claude"] as {
        activityStartedAt?: number;
        lastActivity?: string;
      };
      expect(after.activityStartedAt).toBe(started);
      // lastActivity DID move — which is exactly why it cannot stand in for a
      // run start.
      expect(after.lastActivity).not.toBe(lastActivityAtStart);
    } finally {
      vi.useRealTimers();
    }
  });

  test("the snapshot publishes epoch ms as a number, 0 when the session is not running", async () => {
    const fixture = await createFixture({ initialState: agentState() });
    fixtures.push(fixture);

    fixture.runtime.notifyAgentHook("backend:claude", "", "UserPromptSubmit");
    const running = stampOf(fixture)!;
    expect(typeof running.activityStartedAt).toBe("number");
    expect(running.activityStartedAt).toBeGreaterThan(1_600_000_000_000);

    fixture.runtime.notifyAgentHook("backend:claude", "", "Stop");
    const done = stampOf(fixture)!;
    expect(typeof done.activityStartedAt).toBe("number");
    expect(done.activityStartedAt).toBe(0);
  });
});
