import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GitManager } from "./git-manager.js";
import { createRuntimeGitRefresh, type RuntimeGitRefreshCtx } from "./runtime-git-refresh.js";

describe("refreshGit for a workspace added after startup", () => {
  let repo: string;
  let git: GitManager;
  const run = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), "strideterm-git-refresh-")));
    run("init", "-b", "main");
    run("config", "user.email", "test@example.com");
    run("config", "user.name", "Test");
    writeFileSync(path.join(repo, "a.txt"), "a\n");
    run("add", ".");
    run("commit", "-m", "first");
    git = new GitManager();
  });

  afterEach(async () => {
    await git.dispose();
    rmSync(repo, { recursive: true, force: true, maxRetries: 5 });
  });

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
