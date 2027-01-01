import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GitManager } from "./git-manager.js";
import { createRuntimeGitRefresh, type RuntimeGitRefreshCtx } from "./runtime-git-refresh.js";

describe("Git refresh for newly visible workspaces", () => {
  let repo: string;
  let git: GitManager;
  const run = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });

  const writeTrackedFile = (content: string) => writeFileSync(path.join(repo, "a.txt"), content);

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), "strideterm-git-refresh-")));
    run("init", "-b", "main");
    run("config", "user.email", "test@example.com");
    run("config", "user.name", "Test");
    writeTrackedFile("a\n");
    run("add", ".");
    run("commit", "-m", "first");
    git = new GitManager();
  });

  afterEach(async () => {
    await git.dispose();
    rmSync(repo, { recursive: true, force: true, maxRetries: 5 });
  });

  test("headers share one validation of the displayed root and coexist with a different Git pane", async () => {
    const other = path.join(repo, "other");
    const workspace = { id: "ws", kind: "terminal", cwd: repo, gitRoots: [repo, other], activeRootPath: repo };
    const manager = {
      getSnapshot: () => ({ rootPath: other }),
      setInterestedWorkspaces: vi.fn(),
      invalidateSnapshotCache: vi.fn(),
      refreshWorkspaces: vi.fn(),
    };
    const refresh = createRuntimeGitRefresh({
      git: manager,
      getState: () => ({ workspaces: [workspace], windowSlots: [] }),
      assertWorkspaceInViewerProfile: vi.fn(),
    } as unknown as RuntimeGitRefreshCtx);
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    refresh.setGitInterest("first", "ws", "", "summary", true);
    await settle();
    expect(manager.setInterestedWorkspaces.mock.calls.at(-1)?.[0]).toMatchObject([{ gitRoots: [other] }]);
    expect(manager.invalidateSnapshotCache).toHaveBeenCalledWith("ws", other, "status");
    expect(manager.refreshWorkspaces.mock.calls[0][0]).toMatchObject([{ cwd: other, gitRoots: [other] }]);
    refresh.setGitInterest("second", "ws", "", "summary", true);
    refresh.setGitInterest("pane", "ws", repo, "detail", true);
    await settle();
    expect(manager.setInterestedWorkspaces.mock.calls.at(-1)?.[0]).toMatchObject([{ gitRoots: [repo, other] }]);
    refresh.setGitInterest("first", "ws", "", "summary", false);
    await settle();
    expect(manager.refreshWorkspaces).toHaveBeenCalledTimes(1);
    refresh.setGitInterest("second", "ws", "", "summary", false);
    await settle();
    expect(manager.setInterestedWorkspaces.mock.calls.at(-1)?.[0]).toMatchObject([{ gitRoots: [repo] }]);
    refresh.setGitInterest("first", "ws", "", "summary", true);
    await settle();
    expect(manager.refreshWorkspaces).toHaveBeenCalledTimes(2);
  });

  test("a remote terminal catches a commit made while unwatched and then follows external edits", async () => {
    const workspace = { id: "phone", kind: "terminal", cwd: repo };
    const refresh = createRuntimeGitRefresh({
      git,
      getState: () => ({ workspaces: [workspace], windowSlots: [] }),
      assertWorkspaceInViewerProfile: vi.fn(),
    } as unknown as RuntimeGitRefreshCtx);
    await git.registerWorkspaces([workspace]);
    writeTrackedFile("staged\n");
    run("add", "a.txt");
    await git.refreshWorkspaces([workspace]);
    expect(git.getSnapshot(workspace.id)?.dirtyCount).toBe(1);

    // Nothing was watching the checkout when HEAD moved. Even the in-memory
    // status and snapshot caches are still within their normal lifetime.
    run("commit", "-m", "from the terminal");
    const head = run("rev-parse", "HEAD").toString().trim();
    refresh.setGitInterest("remote-ws:one:header", workspace.id, "", "summary", true);
    await vi.waitFor(
      () => expect(git.getSnapshot(workspace.id)).toMatchObject({ headOid: head, dirtyCount: 0, dirty: false }),
      { timeout: 5000 },
    );
    expect(git.getProcessStats().watches.targets).toBe(1);

    writeTrackedFile("external edit\n");
    await vi.waitFor(() => expect(git.getSnapshot(workspace.id)?.dirtyCount).toBe(1), { timeout: 5000 });
    run("commit", "-am", "another terminal commit");
    await vi.waitFor(() => expect(git.getSnapshot(workspace.id)?.dirtyCount).toBe(0), { timeout: 5000 });
    refresh.clearGitInterestOwners("remote-ws:one:");
    await vi.waitFor(() => expect(git.getProcessStats().watches.targets).toBe(0));
  }, 20_000);

  test("reads and publishes its Git state at once instead of leaving it to the next poll", async () => {
    const parent = { id: "parent", kind: "terminal", cwd: repo };
    const state = { workspaces: [parent], windowSlots: [{ id: "win-1", activeWorkspaceId: "parent" }] };
    const refresh = createRuntimeGitRefresh({
      git,
      shared: { gitRefreshDebounceMap: new Map(), lastShellRefreshAt: new Map() },
      getState: () => state,
      broadcastState: vi.fn(),
    } as unknown as RuntimeGitRefreshCtx);
    refresh.syncInterestedGitWorkspaces();
    await refresh.refreshGit("parent");

    const cwd = path.join(repo, "tree");
    run("worktree", "add", "-b", "feature", cwd);
    state.workspaces = [parent, { id: "child", kind: "terminal", cwd }];
    state.windowSlots = [{ id: "win-1", activeWorkspaceId: "child" }];
    await refresh.refreshGit("child");

    expect(git.getSnapshot("child", cwd)).toMatchObject({ available: true, branch: "feature" });
    await vi.waitFor(() =>
      expect([...git.watchedBindings.values()].flat().map((b) => b.workspace.id)).toEqual(["child"]),
    );
  });
});
