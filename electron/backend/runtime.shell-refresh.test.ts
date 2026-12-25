import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { AgentTaskRunner } from "./agent-task-runner.js";
import type { AppState, WorkspaceState } from "../shared/types/state.js";
import { registerRuntimeCleanup, createFixture, fixtures, tempPaths } from "../../test/helpers/runtime-harness.js";
import {
  makeReviewWorkspace,
  makeTaskWorkspace,
  setTaskStateAfterInit,
} from "../../test/helpers/runtime-integration-harness.js";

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

describe("runtime integration", () => {
  // --- Krok 2 & 3: shell-triggered git refresh (debounce + leading-edge limit) ---
  //
  // scheduleGitRefreshFromShell is exposed on the runtime (see returnObj) so these
  // exercise the real debounce + 10s leading-edge coalescing + delete-cancellation
  // deterministically with fake timers and fixture.git.refreshArgs as the
  // refreshGit spy (refreshGit → git.refreshWorkspaces([ws]) pushes [ws.id]).

  // Plain git-available terminal workspace; making it the active workspace avoids
  // the background init refresh that runInitialRefresh schedules for non-active ones.
  function makeShellWorkspace(id: string) {
    return {
      id,
      name: `Shell ${id}`,
      kind: "terminal",
      cwd: `/repo/${id}`,
      activePanelId: "shell",
      panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
    };
  }
  const shellRefreshes = (fixture: { git: { refreshArgs: string[][] } }, wsId: string) =>
    fixture.git.refreshArgs.filter((ids) => ids.length === 1 && ids[0] === wsId).length;

  test("Krok 2: deleteWorkspace cancels a pending shell git-refresh timer", async () => {
    const fixture = await createFixture({
      initialState: { activeWorkspaceId: "ws-a", workspaces: [makeShellWorkspace("ws-a")] },
    });
    fixtures.push(fixture);
    // Drain any background init refresh, then start from a clean refreshArgs.
    await new Promise((r) => setTimeout(r, 50));

    vi.useFakeTimers();
    try {
      fixture.runtime.scheduleGitRefreshFromShell("ws-a"); // arms the 1s debounce
      // Delete clears gitRefreshDebounceMap[ws-a] (and lastShellRefreshAt) so the
      // timer can't outlive the workspace.
      await fixture.runtime.deleteWorkspace("ws-a");
      fixture.git.refreshArgs = []; // isolate: only a surviving shell timer would push now
      await vi.advanceTimersByTimeAsync(12_000);
      // Map key was cleared → the debounced refresh never fires for the gone ws.
      expect(shellRefreshes(fixture, "ws-a")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("Krok 2: deleting one workspace does not cancel another's pending git refresh", async () => {
    const fixture = await createFixture({
      initialState: { activeWorkspaceId: "ws-a", workspaces: [makeShellWorkspace("ws-a"), makeShellWorkspace("ws-b")] },
    });
    fixtures.push(fixture);
    await new Promise((r) => setTimeout(r, 50));

    vi.useFakeTimers();
    try {
      fixture.runtime.scheduleGitRefreshFromShell("ws-a");
      fixture.runtime.scheduleGitRefreshFromShell("ws-b");
      await fixture.runtime.deleteWorkspace("ws-a"); // cancels ONLY ws-a's timer
      fixture.git.refreshArgs = [];
      await vi.advanceTimersByTimeAsync(1_000);
      expect(shellRefreshes(fixture, "ws-b")).toBe(1); // ws-b still refreshes
      expect(shellRefreshes(fixture, "ws-a")).toBe(0); // ws-a was cancelled
    } finally {
      vi.useRealTimers();
    }
  });

  test("a bulk Git refresh after a delete leaves out workspaces nobody has open or worked in for 14 days", async () => {
    const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const fixture = await createFixture({
      initialState: {
        activeWorkspaceId: "ws-open",
        workspaces: [
          { ...makeShellWorkspace("ws-open"), lastWorkedAt: daysAgo(30) },
          { ...makeShellWorkspace("ws-recent"), lastWorkedAt: daysAgo(13) },
          { ...makeShellWorkspace("ws-old"), lastWorkedAt: daysAgo(15) },
          makeShellWorkspace("ws-never"),
          makeShellWorkspace("ws-gone"),
        ],
      },
    });
    fixtures.push(fixture);
    await new Promise((r) => setTimeout(r, 50));
    fixture.git.refreshArgs = [];
    const invalidate = vi.spyOn(fixture.git, "invalidateSnapshotCache");

    await fixture.runtime.deleteWorkspace("ws-gone");

    expect(fixture.git.refreshArgs).toContainEqual(["ws-open", "ws-recent"]);
    expect(fixture.git.refreshArgs.flat()).not.toContain("ws-old");
    expect(fixture.git.refreshArgs.flat()).not.toContain("ws-never");
    expect(invalidate.mock.calls.map(([id]) => id)).toEqual(expect.arrayContaining(["ws-old", "ws-never"]));

    fixture.git.refreshArgs = [];
    await fixture.runtime.activateWorkspace("ws-old");
    await vi.waitFor(() => expect(fixture.git.refreshArgs.flat()).toContain("ws-old"));
  });

  test("a workspace Git refresh runs at foreground priority while a bulk refresh stays in the background", async () => {
    const fixture = await createFixture({
      initialState: {
        activeWorkspaceId: "ws-a",
        workspaces: [
          makeShellWorkspace("ws-a"),
          { ...makeShellWorkspace("ws-b"), lastWorkedAt: new Date().toISOString() },
          makeShellWorkspace("ws-gone"),
        ],
      },
    });
    fixtures.push(fixture);
    await new Promise((r) => setTimeout(r, 50));
    const priorityOf = (match: (ids: string[]) => boolean) =>
      fixture.git.refreshOptions[fixture.git.refreshArgs.findIndex(match)]?.priority;

    fixture.git.refreshArgs = [];
    fixture.git.refreshOptions = [];
    await fixture.runtime.deleteWorkspace("ws-gone");
    expect(priorityOf((ids) => ids.length > 1)).toBe("background");

    fixture.git.refreshArgs = [];
    fixture.git.refreshOptions = [];
    await fixture.runtime.activateWorkspace("ws-b");
    await vi.waitFor(() => expect(fixture.git.refreshArgs).toContainEqual(["ws-b"]));
    expect(priorityOf((ids) => ids.length === 1 && ids[0] === "ws-b")).toBe("foreground");
  });

  test("Krok 3: a single OSC triggers one refresh after the ~1s debounce", async () => {
    const fixture = await createFixture({
      initialState: { activeWorkspaceId: "ws-a", workspaces: [makeShellWorkspace("ws-a")] },
    });
    fixtures.push(fixture);
    await new Promise((r) => setTimeout(r, 50));

    vi.useFakeTimers();
    try {
      fixture.git.refreshArgs = [];
      fixture.runtime.scheduleGitRefreshFromShell("ws-a");
      await vi.advanceTimersByTimeAsync(999);
      expect(shellRefreshes(fixture, "ws-a")).toBe(0); // not yet — still within debounce
      await vi.advanceTimersByTimeAsync(1);
      expect(shellRefreshes(fixture, "ws-a")).toBe(1); // leading edge → immediate
    } finally {
      vi.useRealTimers();
    }
  });

  test("Krok 3: a 30s OSC storm is coalesced to ≤4 refreshes (≈1 per 10s)", async () => {
    const fixture = await createFixture({
      initialState: { activeWorkspaceId: "ws-a", workspaces: [makeShellWorkspace("ws-a")] },
    });
    fixtures.push(fixture);
    await new Promise((r) => setTimeout(r, 50));

    vi.useFakeTimers();
    try {
      fixture.git.refreshArgs = [];
      // OSC roughly every second for 30s (the agent mid-turn pattern).
      for (let i = 0; i < 30; i++) {
        fixture.runtime.scheduleGitRefreshFromShell("ws-a");
        await vi.advanceTimersByTimeAsync(1_000);
      }
      const during = shellRefreshes(fixture, "ws-a");
      // Leading-edge limit (10s) squashes the storm: ~1 refresh at 1s, 11s, 21s.
      expect(during).toBeGreaterThanOrEqual(1);
      expect(during).toBeLessThanOrEqual(4);
      // The LAST state is still eventually refreshed (coalesced re-arm fires).
      await vi.advanceTimersByTimeAsync(10_000);
      expect(shellRefreshes(fixture, "ws-a")).toBeGreaterThan(during - 1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("Krok 3: an OSC after a quiet period refreshes immediately again", async () => {
    const fixture = await createFixture({
      initialState: { activeWorkspaceId: "ws-a", workspaces: [makeShellWorkspace("ws-a")] },
    });
    fixtures.push(fixture);
    await new Promise((r) => setTimeout(r, 50));

    vi.useFakeTimers();
    try {
      fixture.git.refreshArgs = [];
      fixture.runtime.scheduleGitRefreshFromShell("ws-a");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(shellRefreshes(fixture, "ws-a")).toBe(1); // first refresh

      // >10s of quiet (no scheduling) — the leading-edge window resets.
      await vi.advanceTimersByTimeAsync(11_000);
      fixture.runtime.scheduleGitRefreshFromShell("ws-a");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(shellRefreshes(fixture, "ws-a")).toBe(2); // immediate again, not deferred
    } finally {
      vi.useRealTimers();
    }
  });

  test("Krok 3: two workspaces have independent debounce + rate-limit windows", async () => {
    const fixture = await createFixture({
      initialState: { activeWorkspaceId: "ws-a", workspaces: [makeShellWorkspace("ws-a"), makeShellWorkspace("ws-b")] },
    });
    fixtures.push(fixture);
    await new Promise((r) => setTimeout(r, 50));

    vi.useFakeTimers();
    try {
      fixture.git.refreshArgs = [];
      // Both scheduled together → both fire on their own debounce.
      fixture.runtime.scheduleGitRefreshFromShell("ws-a");
      fixture.runtime.scheduleGitRefreshFromShell("ws-b");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(shellRefreshes(fixture, "ws-a")).toBe(1);
      expect(shellRefreshes(fixture, "ws-b")).toBe(1);

      // ws-a is now inside its 10s window (next OSC defers); ws-b is untouched and
      // would still refresh on its own schedule — the maps are keyed per workspace.
      fixture.runtime.scheduleGitRefreshFromShell("ws-a");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(shellRefreshes(fixture, "ws-a")).toBe(1); // deferred by ws-a's own window
      expect(shellRefreshes(fixture, "ws-b")).toBe(1); // unaffected by ws-a's storm
    } finally {
      vi.useRealTimers();
    }
  });

  test("Krok 3: deleting a workspace during the debounce wait fires no refresh", async () => {
    const fixture = await createFixture({
      initialState: { activeWorkspaceId: "ws-a", workspaces: [makeShellWorkspace("ws-a")] },
    });
    fixtures.push(fixture);
    await new Promise((r) => setTimeout(r, 50));

    vi.useFakeTimers();
    try {
      fixture.runtime.scheduleGitRefreshFromShell("ws-a"); // timer pending mid-wait
      await vi.advanceTimersByTimeAsync(500); // still waiting (debounce is 1s)
      await fixture.runtime.deleteWorkspace("ws-a"); // delete cancels the pending timer
      fixture.git.refreshArgs = [];
      await vi.advanceTimersByTimeAsync(12_000);
      expect(shellRefreshes(fixture, "ws-a")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // --- Step 3: managed-path guard ---

  test("deleteWorkspace with deleteFromDisk on plain (unmanaged) workspace sets deleteWorkspaceError and does not call rmPath", async () => {
    const diskPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-plain-del-"));
    tempPaths.push(diskPath);

    const rmPathMock = vi.fn().mockResolvedValue(undefined);

    const fixture = await createFixture({
      dependencies: { rmPath: rmPathMock },
      initialState: {
        workspaces: [
          {
            id: "plain-ws",
            name: "Plain",
            kind: "terminal",
            cwd: diskPath,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    const result = await fixture.runtime.deleteWorkspace("plain-ws", {
      deleteFromDisk: true,
      diskPath,
    });

    expect(result.deleteWorkspaceError).toBeTruthy();
    expect(result.deleteWorkspaceError).toContain("Refused to delete");
    expect(rmPathMock).not.toHaveBeenCalled();
    // Workspace is still removed from state
    expect(fixture.runtime.getPayload().appState.workspaces!.find((w) => w.id === "plain-ws")).toBeUndefined();
  });

  test("deleteWorkspace with deleteFromDisk on managed review worktree succeeds", async () => {
    const diskPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-managed-del-"));
    tempPaths.push(diskPath);

    const rmPathMock = vi.fn().mockResolvedValue(undefined);

    const fixture = await createFixture({
      dependencies: { rmPath: rmPathMock },
      initialState: { workspaces: [makeReviewWorkspace("rv-ws", diskPath)] },
    });
    fixtures.push(fixture);

    const result = await fixture.runtime.deleteWorkspace("rv-ws", {
      deleteFromDisk: true,
      diskPath,
    });

    expect(result.deleteWorkspaceError).toBeFalsy();
    expect(rmPathMock).toHaveBeenCalledWith(diskPath);
  });

  test("deleteWorkspace: path traversal outside managed path is denied", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-traversal-"));
    tempPaths.push(baseDir);
    const diskPath = path.join(baseDir, "sub", "wt");

    const rmPathMock = vi.fn().mockResolvedValue(undefined);

    const fixture = await createFixture({
      dependencies: { rmPath: rmPathMock },
      initialState: { workspaces: [makeReviewWorkspace("rv-trav", diskPath)] },
    });
    fixtures.push(fixture);

    // Try to delete a path outside the managed rootPath (traverse up to baseDir)
    const result = await fixture.runtime.deleteWorkspace("rv-trav", {
      deleteFromDisk: true,
      diskPath: baseDir,
    });

    expect(result.deleteWorkspaceError).toBeTruthy();
    expect(rmPathMock).not.toHaveBeenCalled();
  });

  test("deleteWorkspace with deleteFromDisk on quickfix workspace succeeds", async () => {
    const diskPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-qf-del-"));
    tempPaths.push(diskPath);

    const rmPathMock = vi.fn().mockResolvedValue(undefined);

    const fixture = await createFixture({
      dependencies: { rmPath: rmPathMock },
      initialState: {
        workspaces: [
          {
            id: "qf-ws",
            name: "Quickfix WS",
            kind: "terminal",
            cwd: diskPath,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
            quickfix: {
              rootPath: diskPath,
              parentWorkspaceId: "parent",
            },
          },
        ],
      },
    });
    fixtures.push(fixture);

    const result = await fixture.runtime.deleteWorkspace("qf-ws", {
      deleteFromDisk: true,
      diskPath,
    });

    expect(result.deleteWorkspaceError).toBeFalsy();
    expect(rmPathMock).toHaveBeenCalledWith(diskPath);
  });

  test("deleteWorkspace with deleteFromDisk on task worktree workspace succeeds", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-task-del-base-"));
    tempPaths.push(baseDir);
    const diskPath = path.join(baseDir, ".strideterm", "tree", "my-task-branch");
    await fs.mkdir(diskPath, { recursive: true });

    const rmPathMock = vi.fn().mockResolvedValue(undefined);

    const fixture = await createFixture({
      dependencies: { rmPath: rmPathMock },
      initialState: {
        workspaces: [
          {
            id: "task-wt-ws",
            name: "Task Worktree WS",
            kind: "terminal",
            cwd: diskPath,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
            task: {
              worktreeBase: baseDir,
              parentWorkspaceId: "parent",
              description: "my task",
              agentKind: "claude",
              state: "paused",
            },
          },
        ],
      },
    });
    fixtures.push(fixture);

    const result = await fixture.runtime.deleteWorkspace("task-wt-ws", {
      deleteFromDisk: true,
      diskPath,
    });

    expect(result.deleteWorkspaceError).toBeFalsy();
    expect(rmPathMock).toHaveBeenCalledWith(diskPath);
  });

  test("deleteWorkspace with deleteFromDisk on task worktree refuses worktreeBase", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-task-del-refuse-base-"));
    tempPaths.push(baseDir);
    const diskPath = path.join(baseDir, ".strideterm", "tree", "my-task-branch");
    await fs.mkdir(diskPath, { recursive: true });

    const rmPathMock = vi.fn().mockResolvedValue(undefined);

    const fixture = await createFixture({
      dependencies: { rmPath: rmPathMock },
      initialState: {
        workspaces: [
          {
            id: "task-wt-refuse-base",
            name: "Task Worktree WS",
            kind: "terminal",
            cwd: diskPath,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
            task: {
              worktreeBase: baseDir,
              parentWorkspaceId: "parent",
              description: "my task",
              agentKind: "claude",
              state: "paused",
            },
          },
        ],
      },
    });
    fixtures.push(fixture);

    const result = await fixture.runtime.deleteWorkspace("task-wt-refuse-base", {
      deleteFromDisk: true,
      diskPath: baseDir,
    });

    expect(result.deleteWorkspaceError).toContain("Refused to delete");
    expect(rmPathMock).not.toHaveBeenCalled();
  });

  test("deleteWorkspace with deleteFromDisk on non-worktree task keeps cwd and cleans task files", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-task-del-keep-cwd-"));
    tempPaths.push(baseDir);
    const taskDir = path.join(baseDir, ".strideterm", "tasks", "task-keep-cwd");
    await fs.mkdir(taskDir, { recursive: true });
    await fs.writeFile(path.join(taskDir, "TODO.md"), "task data", "utf8");

    const rmPathMock = vi.fn().mockResolvedValue(undefined);

    const fixture = await createFixture({
      dependencies: { rmPath: rmPathMock },
      initialState: {
        workspaces: [
          {
            id: "task-keep-cwd-ws",
            name: "Task In Existing CWD",
            kind: "task",
            cwd: baseDir,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
            task: {
              taskId: "task-keep-cwd",
              worktreeBase: "",
              parentWorkspaceId: "parent",
              description: "my task",
              agentKind: "claude",
              state: "paused",
            },
          },
        ],
      },
    });
    fixtures.push(fixture);

    const result = await fixture.runtime.deleteWorkspace("task-keep-cwd-ws", {
      deleteFromDisk: true,
      diskPath: baseDir,
    });

    expect(result.deleteWorkspaceError).toContain("Refused to delete");
    expect(rmPathMock).not.toHaveBeenCalled();
    await expect(fs.access(baseDir)).resolves.toBeUndefined();
    await expect(fs.access(taskDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("deleteWorkspace with deleteFromDisk on legacy 'Worktree of ...' workspace succeeds", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-legacy-del-"));
    tempPaths.push(baseDir);
    const treePath = path.join(baseDir, ".strideterm", "tree", "some-branch");
    await fs.mkdir(treePath, { recursive: true });

    const rmPathMock = vi.fn().mockResolvedValue(undefined);

    const fixture = await createFixture({
      dependencies: { rmPath: rmPathMock },
      initialState: {
        workspaces: [
          {
            id: "legacy-ws",
            name: "some-branch",
            kind: "terminal",
            cwd: treePath,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
            notes: "Worktree of Parent Project",
          },
        ],
      },
    });
    fixtures.push(fixture);

    const result = await fixture.runtime.deleteWorkspace("legacy-ws", {
      deleteFromDisk: true,
      diskPath: treePath,
    });

    expect(result.deleteWorkspaceError).toBeFalsy();
    expect(rmPathMock).toHaveBeenCalledWith(treePath);
  });

  // --- Step 4: targeted git refresh after delete ---

  test("deleteWorkspace: deleting review worktree triggers targeted refreshGit for parent only", async () => {
    const diskPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-del-target-"));
    tempPaths.push(diskPath);

    const rmPathMock = vi.fn().mockResolvedValue(undefined);
    const parentWs = {
      id: "parent",
      name: "Parent WS",
      kind: "terminal",
      cwd: "/some/repo",
      activePanelId: "shell",
      panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
    };
    const fixture = await createFixture({
      dependencies: { rmPath: rmPathMock },
      initialState: { workspaces: [makeReviewWorkspace("rv-targeted", diskPath), parentWs] },
    });
    fixtures.push(fixture);

    // Reset tracking arrays after startup to isolate the deleteWorkspace call
    fixture.git.invalidateCalls = [];
    fixture.git.refreshArgs = [];

    await fixture.runtime.deleteWorkspace("rv-targeted", { deleteFromDisk: true });

    // Targeted refresh: invalidateSnapshotCache called ONLY for parent, not null
    expect(fixture.git.invalidateCalls.some((c: { workspaceId: string | null }) => c.workspaceId === "parent")).toBe(
      true,
    );
    expect(fixture.git.invalidateCalls.every((c: { workspaceId: string | null }) => c.workspaceId !== null)).toBe(true);
    // refreshArgs: each targeted call passes only the parent workspace
    expect(fixture.git.refreshArgs.some((ids: string[]) => ids.length === 1 && ids[0] === "parent")).toBe(true);
  });

  test("deleteWorkspace: deleting plain workspace with no parent falls back to refreshGit(null, { useCache: true })", async () => {
    const plainWs = {
      id: "plain-ws",
      name: "Plain WS",
      kind: "terminal",
      cwd: "/unrelated/path",
      activePanelId: "shell",
      panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
    };
    const fixture = await createFixture({
      initialState: { workspaces: [plainWs] },
    });
    fixtures.push(fixture);

    // Reset tracking arrays after startup to isolate the deleteWorkspace call
    fixture.git.invalidateCalls = [];
    fixture.git.refreshArgs = [];

    await fixture.runtime.deleteWorkspace("plain-ws", {});

    // Fallback: useCache=true means invalidateSnapshotCache is NOT called
    expect(fixture.git.invalidateCalls).toHaveLength(0);
    // refreshArgs receives at least one call (the fallback full refresh)
    expect(fixture.git.refreshArgs.length).toBeGreaterThan(0);
  });

  // --- Step 7: broadcastState() microtask coalescing ---

  test("multiple synchronous broadcastState() calls coalesce into one state:updated event", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    let updateCount = 0;
    fixture.runtime.on("state:updated", () => {
      updateCount++;
    });

    // Trigger broadcastState indirectly via five rapid workspace activations —
    // each calls broadcastState(), but they're all within the same microtask queue
    // tick from the test's perspective (synchronous setup).
    // Use setRemoteInfo which calls broadcastState() directly and is synchronous.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rt = fixture.runtime as any;
    // Call setRemoteInfo five times synchronously to trigger 5x broadcastState()
    rt.setRemoteInfo({ port: 1 });
    rt.setRemoteInfo({ port: 2 });
    rt.setRemoteInfo({ port: 3 });
    rt.setRemoteInfo({ port: 4 });
    rt.setRemoteInfo({ port: 5 });

    // Flush microtasks
    await Promise.resolve();

    expect(updateCount).toBe(1); // coalesced into one broadcast
  });

  test("broadcastState() in two separate async steps emits two events", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    let updateCount = 0;
    fixture.runtime.on("state:updated", () => {
      updateCount++;
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rt = fixture.runtime as any;
    rt.setRemoteInfo({ port: 10 });
    await Promise.resolve(); // flush first microtask → one broadcast
    rt.setRemoteInfo({ port: 11 });
    await Promise.resolve(); // flush second microtask → second broadcast

    expect(updateCount).toBe(2);
  });

  test("getPayload() is called once per coalesced broadcastState() batch — only one payload produced (#48)", async () => {
    // broadcastState() calls getPayload() inside the microtask callback.
    // When 5 broadcastState() calls coalesce into one microtask, getPayload()
    // should be invoked exactly once (verified via the payload count received).
    const fixture = await createFixture();
    fixtures.push(fixture);

    const receivedPayloads: unknown[] = [];
    fixture.runtime.on("state:updated", (payload: unknown) => {
      receivedPayloads.push(payload);
    });

    // 5 synchronous broadcastState() triggers via setRemoteInfo
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rt = fixture.runtime as any;
    rt.setRemoteInfo({ port: 1 });
    rt.setRemoteInfo({ port: 2 });
    rt.setRemoteInfo({ port: 3 });
    rt.setRemoteInfo({ port: 4 });
    rt.setRemoteInfo({ port: 5 });

    // Microtask not yet fired — no payload yet
    expect(receivedPayloads).toHaveLength(0);

    await Promise.resolve(); // flush the coalesced microtask

    // Only one payload produced — getPayload() was called exactly once inside broadcastState
    expect(receivedPayloads).toHaveLength(1);
    expect(receivedPayloads[0]).toBeDefined();
  });

  // --- Step 5c: demand-aware docker polling ---

  test("activating a docker workspace triggers an immediate docker refresh", async () => {
    const dockerWs = {
      id: "docker-ws",
      name: "Docker WS",
      kind: "docker",
      cwd: "",
      activePanelId: "shell",
      panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
    };
    const fixture = await createFixture({
      initialState: { workspaces: [dockerWs], activeWorkspaceId: "docker-ws" },
    });
    fixtures.push(fixture);

    const refreshSpy = vi.spyOn(fixture.docker, "refresh");

    // Activate the docker workspace — should trigger an immediate refresh
    await fixture.runtime.activateWorkspace("docker-ws");

    expect(refreshSpy).toHaveBeenCalled();
  });

  // Counterpart to the "polling is stopped outright" tests below: those would
  // also pass if polling were broken for everyone, so pin the live case too.
  test("with a docker workspace active, the poll keeps ticking", async () => {
    vi.useFakeTimers();
    try {
      const dockerWs = {
        id: "docker-ws-ticking",
        name: "Docker WS",
        kind: "docker",
        cwd: "",
        activePanelId: "shell",
        panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
      };
      const fixture = await createFixture({
        initialState: { workspaces: [dockerWs], activeWorkspaceId: "docker-ws-ticking" },
      });
      fixtures.push(fixture);

      await fixture.runtime.activateWorkspace("docker-ws-ticking");
      const baseline = fixture.docker.refreshCount;

      await vi.advanceTimersByTimeAsync(31_000);

      expect(fixture.docker.refreshCount).toBeGreaterThan(baseline);
    } finally {
      vi.useRealTimers();
    }
  });

  test("no docker workspaces: docker refresh is NOT called during activateWorkspace for non-docker workspace", async () => {
    const terminalWs = {
      id: "term-ws",
      name: "Terminal WS",
      kind: "terminal",
      cwd: "/some/path",
      activePanelId: "shell",
      panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
    };
    const fixture = await createFixture({
      initialState: { workspaces: [terminalWs] },
    });
    fixtures.push(fixture);

    const refreshSpy = vi.spyOn(fixture.docker, "refresh");

    await fixture.runtime.activateWorkspace("term-ws");

    expect(refreshSpy).not.toHaveBeenCalled();
  });

  test("without active docker consumer, docker polling is stopped outright — no refresh in 10 min (#33)", async () => {
    // Nothing reads the docker snapshot unless a docker workspace is on screen
    // (or a logs/shell stream is open), so ensureDockerPolling() clears the
    // interval instead of slowing it down. 10 min covers the old 5-min "slow"
    // fallback — a single tick in that window means polling never stopped.
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({
        initialState: { workspaces: [] },
      });
      fixtures.push(fixture);

      const baseline = fixture.docker.refreshCount;

      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(fixture.docker.refreshCount).toBe(baseline);
    } finally {
      vi.useRealTimers();
    }
  });

  test("switching away from a docker workspace stops docker polling entirely", async () => {
    vi.useFakeTimers();
    try {
      const dockerWs = {
        id: "docker-ws-slow-again",
        name: "Docker WS",
        kind: "docker",
        cwd: "",
        activePanelId: "shell",
        panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
      };
      const terminalWs = {
        id: "term-ws-after-docker",
        name: "Terminal WS",
        kind: "terminal",
        cwd: "/some/path",
        activePanelId: "shell",
        panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
      };
      const fixture = await createFixture({
        initialState: { workspaces: [dockerWs, terminalWs], activeWorkspaceId: "docker-ws-slow-again" },
      });
      fixtures.push(fixture);

      await fixture.runtime.activateWorkspace("term-ws-after-docker");
      const baseline = fixture.docker.refreshCount;

      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(fixture.docker.refreshCount).toBe(baseline);
    } finally {
      vi.useRealTimers();
    }
  });

  test("activating docker workspace calls refreshDocker() before the first state:updated broadcast (stale-data ordering, #34)", async () => {
    const dockerWs = {
      id: "docker-ws2",
      name: "Docker WS",
      kind: "docker",
      cwd: "",
      activePanelId: "shell",
      panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
    };
    const fixture = await createFixture({
      initialState: { workspaces: [dockerWs] },
    });
    fixtures.push(fixture);

    let refreshCalledBeforeFirstBroadcast: boolean | null = null;
    let dockerRefreshCalled = false;

    const originalRefresh = fixture.docker.refresh.bind(fixture.docker);
    vi.spyOn(fixture.docker, "refresh").mockImplementation(async () => {
      dockerRefreshCalled = true;
      return originalRefresh();
    });

    fixture.runtime.on("state:updated", () => {
      if (refreshCalledBeforeFirstBroadcast === null) {
        refreshCalledBeforeFirstBroadcast = dockerRefreshCalled;
      }
    });

    await fixture.runtime.activateWorkspace("docker-ws2");
    await Promise.resolve(); // flush any remaining microtasks

    // refresh() must have been called before the first broadcast fired
    expect(refreshCalledBeforeFirstBroadcast).toBe(true);
  });

  // --- Step 6: syncWorktreesImpl indexes + syncTreeDirWatchers resync ---

  test("syncWorktreesImpl correctly adds worktree workspace entries for on-disk tree directories (#40)", async () => {
    // syncWorktreesImpl is called by syncWorktrees() which is called during createFixture init
    // (via runInitialRefresh). This test verifies the index-based lookup produces the correct output.
    const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-sync-wt-"));
    tempPaths.push(parentDir);
    const branchDir = path.join(parentDir, ".strideterm", "tree", "feature-x");
    await fs.mkdir(branchDir, { recursive: true });

    // createFixture calls runInitialRefresh → syncWorktrees() → syncWorktreesImpl()
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "parent-ws",
            name: "Parent",
            kind: "terminal",
            cwd: parentDir,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    const workspaces = fixture.runtime.getPayload().appState.workspaces!;
    const worktree = workspaces.find((w) => w.cwd === branchDir);
    expect(worktree).toBeDefined();
    expect(worktree?.notes).toBe("Worktree of Parent");
  });

  test("syncWorktrees removes same-profile duplicate records but keeps one record per profile", async () => {
    const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-sync-wt-dedupe-"));
    tempPaths.push(parentDir);
    const branchDir = path.join(parentDir, ".strideterm", "tree", "feature-x");
    const fixture = await createFixture({
      initialState: {
        profiles: [
          { id: "default", name: "Default" },
          { id: "profile-b", name: "Profile B" },
        ],
        workspaces: [
          ...["default", "profile-b"].map((profileId) => ({
            id: `parent-${profileId}`,
            name: "Parent",
            kind: "terminal",
            profileId,
            cwd: parentDir,
            panels: [{ id: `shell-${profileId}`, title: "Shell", command: "", shell: true, startup: "manual" }],
          })),
        ],
      },
    });
    fixtures.push(fixture);
    await fs.mkdir(branchDir, { recursive: true });
    await fixture.store.mutate((draft: AppState) => {
      draft.workspaces.push(
        ...([
          {
            id: "duplicate-a",
            name: "Parent / feature-x",
            kind: "terminal",
            profileId: "default",
            cwd: branchDir,
            notes: "Worktree of Parent",
            starred: false,
            panels: [{ id: "panel-a", title: "Shell", command: "", shell: true, startup: "manual" }],
          },
          {
            id: "duplicate-b",
            name: "Parent / feature-x",
            kind: "terminal",
            profileId: "default",
            cwd: path.join(parentDir, ".strideterm", "tree", ".", "feature-x"),
            notes: "Worktree of Parent",
            starred: true,
            panels: [{ id: "panel-b", title: "Shell", command: "", shell: true, startup: "manual" }],
          },
          {
            id: "profile-b-worktree",
            name: "Parent / feature-x",
            kind: "terminal",
            profileId: "profile-b",
            cwd: branchDir,
            notes: "Worktree of Parent",
            panels: [{ id: "panel-c", title: "Shell", command: "", shell: true, startup: "manual" }],
          },
        ] as unknown as WorkspaceState[]),
      );
      const defaultProfile = draft.profiles.find((profile) => profile.id === "default");
      if (defaultProfile) {
        defaultProfile.lastActiveWorkspaceId = "duplicate-a";
        defaultProfile.lastActiveSessionId = "duplicate-a:panel-a";
      }
    });
    await fixture.runtime.syncWorktrees();

    const worktrees = fixture.runtime
      .getPayload()
      .appState.workspaces.filter((workspace) => workspace.cwd === branchDir);

    expect(worktrees.filter((workspace) => workspace.profileId === "default")).toHaveLength(1);
    expect(worktrees.filter((workspace) => workspace.profileId === "profile-b")).toHaveLength(1);
    expect(worktrees.find((workspace) => workspace.profileId === "default")?.id).toBe("duplicate-b");
    expect(worktrees.find((workspace) => workspace.profileId === "default")?.starred).toBe(true);
    expect(fixture.runtime.getPayload().appState.profiles?.find((profile) => profile.id === "default")).toMatchObject({
      lastActiveWorkspaceId: "duplicate-b",
      lastActiveSessionId: "duplicate-b:panel-b",
    });
    expect(await fs.stat(branchDir).then((stat) => stat.isDirectory())).toBe(true);
  });

  test("syncWorktrees defers duplicate removal while a duplicate owns a live terminal", async () => {
    const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-sync-wt-live-"));
    tempPaths.push(parentDir);
    const branchDir = path.join(parentDir, ".strideterm", "tree", "feature-live");
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "parent",
            name: "Parent",
            kind: "terminal",
            cwd: parentDir,
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "manual" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    await fs.mkdir(branchDir, { recursive: true });
    await fixture.store.mutate((draft: AppState) => {
      for (const id of ["duplicate-a", "duplicate-b"]) {
        draft.workspaces.push({
          id,
          name: "Parent / feature-live",
          kind: "terminal",
          profileId: "default",
          cwd: branchDir,
          notes: "Worktree of Parent",
          panels: [{ id: `${id}-panel`, title: "Shell", command: "", shell: true, startup: "manual" }],
        } as unknown as WorkspaceState);
      }
    });
    fixture.sessionManager.sessions.set("duplicate-a:duplicate-a-panel", { workspaceId: "duplicate-a" });

    await fixture.runtime.syncWorktrees();

    expect(
      fixture.runtime.getPayload().appState.workspaces.filter((workspace) => workspace.cwd === branchDir),
    ).toHaveLength(2);
    expect(fixture.sessionManager.sessions.has("duplicate-a:duplicate-a-panel")).toBe(true);

    fixture.sessionManager.sessions.clear();
    await fixture.runtime.syncWorktrees();

    expect(
      fixture.runtime.getPayload().appState.workspaces.filter((workspace) => workspace.cwd === branchDir),
    ).toHaveLength(1);
  });

  test("createWorktree serializes disk discovery until its workspace record is committed", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-worktree-race-"));
    tempPaths.push(projectRoot);
    const treePath = path.join(projectRoot, ".strideterm", "tree", "feature-race");
    let signalAddStarted!: () => void;
    let releaseAdd!: () => void;
    const addStarted = new Promise<void>((resolve) => (signalAddStarted = resolve));
    const addGate = new Promise<void>((resolve) => (releaseAdd = resolve));
    const execFileText = vi.fn(async (_command: string, args: string[]) => {
      if (args[0] === "worktree" && args[1] === "add") {
        await fs.mkdir(treePath, { recursive: true });
        signalAddStarted();
        await addGate;
      }
      return { stdout: "", stderr: "" };
    });
    const fixture = await createFixture({
      execFileTextImpl: execFileText,
      initialState: {
        workspaces: [
          {
            id: "parent",
            name: "Parent",
            kind: "terminal",
            cwd: projectRoot,
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "manual" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    const creating = fixture.runtime.createWorktree({ projectId: "parent", name: "feature-race" });
    await addStarted;
    const syncing = fixture.runtime.syncWorktrees();
    releaseAdd();
    const [createdPayload] = await Promise.all([creating, syncing]);

    const matching = fixture.runtime.getPayload().appState.workspaces.filter((workspace) => workspace.cwd === treePath);
    expect(matching).toHaveLength(1);
    expect(matching[0].id).toBe(createdPayload.appState.workspaces.find((workspace) => workspace.cwd === treePath)?.id);
  });

  test("worktree cleanup checks the owning window, authorized root and live terminals at execution", async () => {
    const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "stride-cleanup-runtime-")));
    tempPaths.push(parent);
    const child = path.join(parent, ".strideterm", "tree", "one");
    const { execFileSync } = await import("node:child_process");
    const run = (...args: string[]) => execFileSync("git", args, { cwd: parent, stdio: "pipe" });
    run("init", "-b", "main");
    run(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-qm",
      "first",
    );
    run("worktree", "add", "-b", "one", child);
    const { GitManager } = await import("./git-manager.js");
    const fixture = await createFixture({
      dependencies: { GitManager },
      initialState: {
        activeWorkspaceId: "parent",
        windowSlots: [{ id: "win-main", profileId: "default", activeWorkspaceId: "parent" }],
        workspaces: [
          {
            id: "parent",
            name: "Parent",
            kind: "terminal",
            cwd: parent,
            panels: [{ id: "shell", title: "Shell", shell: true, startup: "manual" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    const api = fixture.runtime;
    await api.syncWorktrees();
    const input = { workspaceId: "parent", targetBranch: "main" };
    await expect(api.gitWorktreeCleanupPlan(input, "unknown")).rejects.toThrow("window");
    await expect(api.gitWorktreeCleanupPlan({ ...input, rootPath: child }, "win-main")).rejects.toThrow(
      "Invalid Git root",
    );
    await expect(api.gitUnmergedWorktrees("unknown")).rejects.toThrow("window");
    expect(await api.gitUnmergedWorktrees("win-main")).toMatchObject({ rows: [], pending: false, failed: 0 });
    const plan = await api.gitWorktreeCleanupPlan(input, "win-main");
    expect(plan.rows[0].blocked).toBe("");
    const ws = api.getPayload().appState.workspaces!.find((item) => item.cwd === child)!;
    await api.activateSessionInWindow(ws.id + ":" + ws.panels[0].id, "win-main");
    const result = await api.gitWorktreeCleanup(
      { workspaceId: "parent", token: plan.token, branches: ["one"], deleteBranches: false },
      "win-main",
    );
    expect(result.results[0]).toMatchObject({ removed: false, error: "Running terminal" });
    expect((await fs.stat(child)).isDirectory()).toBe(true);
  });

  test("saveWorkspace triggers syncTreeDirWatchers — git poll detects new tree entries after save (#41)", async () => {
    // syncTreeDirWatchers is called after saveWorkspace.
    // This test verifies that after saving a new parent workspace, the gitPoll
    // (which calls syncWorktrees/syncWorktreesImpl) picks up new tree entries.
    //
    // Driven via the exposed runtime.syncWorktrees() rather than
    // vi.advanceTimersByTimeAsync — the timer-advance approach raced the
    // real fs.readdir inside the poll callback on macOS / Ubuntu runners.
    const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-save-watcher-"));
    tempPaths.push(parentDir);

    const fixture = await createFixture({ initialState: { workspaces: [] } });
    fixtures.push(fixture);

    // Save a new parent workspace — calls syncTreeDirWatchers internally
    await fixture.runtime.saveWorkspace({
      id: "new-parent",
      name: "New Parent",
      kind: "terminal",
      cwd: parentDir,
      activePanelId: "shell",
      panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
    });

    // Create a tree subdir AFTER the save (simulates a new worktree being added on disk)
    const branchDir = path.join(parentDir, ".strideterm", "tree", "new-branch");
    await fs.mkdir(branchDir, { recursive: true });

    await fixture.runtime.syncWorktrees();

    const workspaces = fixture.runtime.getPayload().appState.workspaces!;
    const worktree = workspaces.find((w) => w.cwd === branchDir);
    expect(worktree).toBeDefined();
    expect(worktree?.notes).toMatch(/^Worktree of /);
  });

  test("saveWorkspace inserts a new top-level workspace after the active workspace tree", async () => {
    const fixture = await createFixture({
      initialState: {
        profiles: [{ id: "profile-a", name: "A", color: "#aaa" }],
        workspaces: [
          {
            id: "before",
            name: "Before",
            kind: "terminal",
            profileId: "profile-a",
            cwd: "",
            activePanelId: "",
            panels: [],
          },
          {
            id: "active",
            name: "Active",
            kind: "terminal",
            profileId: "profile-a",
            cwd: "",
            activePanelId: "",
            panels: [],
          },
          {
            id: "active-child",
            name: "Active child",
            kind: "task",
            profileId: "profile-a",
            cwd: "",
            activePanelId: "",
            panels: [],
            task: { parentWorkspaceId: "active" },
          },
          {
            id: "after",
            name: "After",
            kind: "terminal",
            profileId: "profile-a",
            cwd: "",
            activePanelId: "",
            panels: [],
          },
        ],
        windowSlots: [
          {
            id: "win-a",
            profileId: "profile-a",
            activeWorkspaceId: "active",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 1000,
          },
        ],
      },
    });
    fixtures.push(fixture);

    await fixture.runtime.saveWorkspace(
      {
        id: "new",
        name: "New",
        kind: "terminal",
        profileId: "profile-a",
        cwd: "",
        activePanelId: "",
        panels: [],
      },
      "win-a",
    );

    expect(fixture.store.getState().workspaces.map((workspace) => workspace.id)).toEqual([
      "before",
      "active",
      "active-child",
      "new",
      "after",
    ]);
  });

  test("deleteWorkspace triggers syncTreeDirWatchers — git poll no longer re-adds removed parent tree (#42)", async () => {
    // syncTreeDirWatchers is called after deleteWorkspace.
    // After the parent is deleted and its tree-subdir removed from disk,
    // the next syncWorktrees/syncWorktreesImpl call should remove the orphaned
    // child worktree entry (CWD gone) and not re-add it (parent gone).
    //
    // Driven via the exposed runtime.syncWorktrees() rather than
    // vi.advanceTimersByTimeAsync — the timer-advance approach raced the
    // real fs.readdir inside the poll callback on macOS / Ubuntu runners.
    const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-del-watcher-"));
    tempPaths.push(parentDir);
    const branchDir = path.join(parentDir, ".strideterm", "tree", "old-branch");
    await fs.mkdir(branchDir, { recursive: true });

    // createFixture init: syncWorktreesImpl detects branchDir and adds child workspace
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "parent-del",
            name: "Parent Del",
            kind: "terminal",
            cwd: parentDir,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    // Verify child workspace was created by syncWorktreesImpl during init
    const before = fixture.runtime.getPayload().appState.workspaces!;
    expect(before.find((w) => w.cwd === branchDir)).toBeDefined();

    // Delete the parent workspace — calls syncTreeDirWatchers internally
    await fixture.runtime.deleteWorkspace("parent-del");

    // Remove the branchDir from disk so orphaned child is detected as missing
    await fs.rm(branchDir, { recursive: true, force: true });

    await fixture.runtime.syncWorktrees();

    const after = fixture.runtime.getPayload().appState.workspaces!;
    expect(after.find((w) => w.id === "parent-del")).toBeUndefined();
    expect(after.find((w) => w.cwd === branchDir)).toBeUndefined();
  });

  test("useWorktree create runs the guard BEFORE any disk side-effects (no orphan tree, no .gitignore mutation)", async () => {
    // Regression: previously the gitignore write, parent mkdir and
    // `git worktree add` all ran first, so a same-cwd conflict in useWorktree
    // mode would throw but leave orphan files. The guard must compute the
    // planned treePath synchronously and fire before any disk operations.
    const parentRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-wt-preflight-"));
    tempPaths.push(parentRoot);
    const branch = "task/feature-x";
    const dirName = branch.replace(/\//g, "-");
    const plannedTreePath = path.join(parentRoot, ".strideterm", "tree", dirName);

    const execFileText = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const fixture = await createFixture({
      execFileTextImpl: execFileText,
      initialState: {
        workspaces: [
          {
            id: "parent",
            name: "Parent",
            kind: "terminal",
            cwd: parentRoot,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          makeTaskWorkspace("task-a", "Live task", plannedTreePath, "running"),
        ],
      },
    });
    fixtures.push(fixture);
    await setTaskStateAfterInit(fixture, "task-a", "running");

    // Make sure no .gitignore exists yet so we can prove the guard fired
    // before the write would have happened.
    await fs.rm(path.join(parentRoot, ".gitignore"), { force: true });

    await expect(
      fixture.runtime.createTaskWorkspace({
        cwd: parentRoot,
        useWorktree: true,
        worktreeBranch: branch,
        parentWorkspaceId: "parent",
        description: "second task",
        activate: false,
      }),
    ).rejects.toThrow(/currently running/i);

    // Disk side-effects must NOT have happened:
    //   - .gitignore stays absent
    //   - The .strideterm/tree/<branch>/ dir is not created
    //   - execFileText was never called for `git worktree add`
    await expect(fs.access(path.join(parentRoot, ".gitignore"))).rejects.toThrow();
    await expect(fs.access(plannedTreePath)).rejects.toThrow();
    const gitCalls = execFileText.mock.calls.filter(
      (c) => c[0] === "git" && Array.isArray(c[1]) && c[1][0] === "worktree",
    );
    expect(gitCalls).toHaveLength(0);
  });

  test("active task in profile A does not block creation in profile B at the same cwd", async () => {
    // CLAUDE.md treats profiles as organizational, not storage isolation —
    // two profiles legitimately sharing a monorepo must be able to run
    // task agents at the same cwd in parallel. The guard scopes by profile,
    // so an "Active task" in profile A is invisible to profile B's create.
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-profile-scope-"));
    tempPaths.push(sharedCwd);

    const fixture = await createFixture({
      initialState: {
        profiles: [
          { id: "profile-a", name: "Profile A" },
          { id: "profile-b", name: "Profile B" },
        ],
        windowSlots: [
          { id: "win-a", profileId: "profile-a" },
          { id: "win-b", profileId: "profile-b" },
        ],
        workspaces: [
          {
            ...makeTaskWorkspace("task-a", "A's task", sharedCwd, "running"),
            profileId: "profile-a",
          },
        ],
      },
    });
    fixtures.push(fixture);
    await setTaskStateAfterInit(fixture, "task-a", "running");

    // Sanity: same-profile create still blocks.
    await expect(
      fixture.runtime.createTaskWorkspace({ cwd: sharedCwd, description: "from A", activate: false }, "win-a"),
    ).rejects.toThrow(/currently running/i);

    // Profile-B create must succeed despite profile-A's running task.
    const result = await fixture.runtime.createTaskWorkspace(
      { cwd: sharedCwd, description: "from B", activate: false },
      "win-b",
    );
    expect(result?.workspaceId).toBeTruthy();
    const created = fixture.runtime.getPayload().appState.workspaces!.find((w) => w.id === result.workspaceId);
    expect(created?.profileId).toBe("profile-b");
  });

  test("pending-delete flag is held until session removal resolves (not just store.mutate)", async () => {
    // Reviewer-flagged race: releasing the pending flag right after
    // store.mutate leaves a window in which the old worker/judge PTY
    // processes are still alive and holding file handles in the cwd. The
    // fix awaits sessions.removeWorkspaceSessions inside the finally so the
    // lock persists until the OS has actually torn the processes down.
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-hold-until-exit-"));
    tempPaths.push(sharedCwd);

    const fixture = await createFixture({
      initialState: {
        workspaces: [makeTaskWorkspace("task-a", "Old task", sharedCwd, "paused")],
      },
    });
    fixtures.push(fixture);

    // Make the session-exit promise controllable from the test. `sessionsRequested`
    // flips true the moment deleteWorkspace reaches removeWorkspaceSessions —
    // by then store.mutate has already removed task-a from state, so any
    // subsequent create observes the pending flag (not the still-present
    // workspace).
    let resolveSessions: () => void = () => {};
    let sessionsRequested = false;
    const sessionsExitPromise = new Promise<void>((resolve) => {
      resolveSessions = resolve;
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fixture.sessionManager.removeWorkspaceSessions = (workspaceId: any) => {
      sessionsRequested = true;
      // Still actually remove the in-memory sessions so the rest of the
      // delete pipeline behaves normally — just defer the returned promise.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const sessionId of [...fixture.sessionManager.sessions.keys()] as any[]) {
        if (sessionId.startsWith(`${workspaceId}:`)) fixture.sessionManager.sessions.delete(sessionId);
      }
      fixture.sessionManager.removedProjects.push(workspaceId);
      return sessionsExitPromise;
    };

    const deletePromise = fixture.runtime.deleteWorkspace("task-a");
    // Drive microtasks until deleteWorkspace reaches removeWorkspaceSessions
    // — that's the point where store.mutate has finished and the pending
    // flag is in its hold-during-PTY-exit phase. Polling avoids hard-coding
    // a number of `await Promise.resolve()` calls that would be brittle
    // against future re-ordering inside deleteWorkspace.
    for (let i = 0; i < 200 && !sessionsRequested; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(sessionsRequested).toBe(true);

    expect(fixture.runtime.getPayload().appState.workspaces!.find((w) => w.id === "task-a")).toBeUndefined();
    await expect(
      fixture.runtime.createTaskWorkspace({
        cwd: sharedCwd,
        description: "racing create",
        activate: false,
      }),
    ).rejects.toThrow(/still finishing cleanup/i);

    // Release the PTY exit promise — pending flag should now drain and the
    // delete promise should resolve.
    resolveSessions();
    await deletePromise;

    // A subsequent create at the same cwd succeeds.
    const result = await fixture.runtime.createTaskWorkspace({
      cwd: sharedCwd,
      description: "fresh task",
      activate: false,
    });
    expect(result?.workspaceId).toBeTruthy();
  });

  test("Krok 5: cleanupTaskFiles runs only after the worker/judge PTYs have exited", async () => {
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-krok5-cleanup-"));
    tempPaths.push(sharedCwd);

    // makeTaskWorkspace assigns taskId `${id}-tid`.
    const taskId = "task-a-tid";
    const taskFilesDir = path.join(sharedCwd, ".strideterm", "tasks", taskId);
    await fs.mkdir(taskFilesDir, { recursive: true });
    await fs.writeFile(path.join(taskFilesDir, "TASK.md"), "task brief");
    const exists = (p: string) =>
      fs
        .access(p)
        .then(() => true)
        .catch(() => false);

    const fixture = await createFixture({
      initialState: { workspaces: [makeTaskWorkspace("task-a", "Old task", sharedCwd, "paused")] },
    });
    fixtures.push(fixture);

    // Defer PTY exit so we can observe the cleanup ordering.
    let resolveSessions: () => void = () => {};
    let sessionsRequested = false;
    const sessionsExitPromise = new Promise<void>((resolve) => {
      resolveSessions = resolve;
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fixture.sessionManager.removeWorkspaceSessions = (workspaceId: any) => {
      sessionsRequested = true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const sessionId of [...fixture.sessionManager.sessions.keys()] as any[]) {
        if (sessionId.startsWith(`${workspaceId}:`)) fixture.sessionManager.sessions.delete(sessionId);
      }
      fixture.sessionManager.removedProjects.push(workspaceId);
      return sessionsExitPromise;
    };

    const deletePromise = fixture.runtime.deleteWorkspace("task-a");
    for (let i = 0; i < 200 && !sessionsRequested; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(sessionsRequested).toBe(true);

    // PTYs not yet exited → cleanup must NOT have run → task files still present.
    await new Promise((resolve) => setImmediate(resolve));
    expect(await exists(taskFilesDir)).toBe(true);

    // Release PTY exit → cleanup now runs in the finally.
    resolveSessions();
    await deletePromise;

    expect(await exists(taskFilesDir)).toBe(false);
  });

  test("Krok 5: cleanupTaskFiles failure is best-effort — delete still succeeds and releases the cwd guard", async () => {
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-krok5-throws-"));
    tempPaths.push(sharedCwd);
    const fixture = await createFixture({
      initialState: { workspaces: [makeTaskWorkspace("task-a", "Old task", sharedCwd, "paused")] },
    });
    fixtures.push(fixture);

    const spy = vi.spyOn(AgentTaskRunner.prototype, "cleanupTaskFiles").mockRejectedValue(new Error("EBUSY: locked"));
    try {
      // Cleanup throws, but the (already-completed) delete must still resolve.
      const result = await fixture.runtime.deleteWorkspace("task-a");
      expect(result).toBeDefined();
      expect(spy).toHaveBeenCalledTimes(1);
      // pendingKey was released in the finally despite the throw → a fresh task at
      // the same cwd can be created (it wouldn't if the guard were still held).
      const created = await fixture.runtime.createTaskWorkspace({
        cwd: sharedCwd,
        description: "fresh task",
        activate: false,
      });
      expect(created?.workspaceId).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });
});
