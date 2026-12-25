import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { registerRuntimeCleanup, tempPaths, createFixture, fixtures } from "../../test/helpers/runtime-harness.js";
import { makeReviewWorkspace } from "../../test/helpers/runtime-integration-harness.js";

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
  test("deleteWorkspace sets deleteWorkspaceError when rmPath AND git worktree remove --force both fail", async () => {
    const diskPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-del-both-fail-"));
    tempPaths.push(diskPath);

    const execFileText = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    // Make git worktree remove --force throw
    execFileText.mockImplementation(async (cmd: string, args: string[]) => {
      if (Array.isArray(args) && args[0] === "worktree" && args[1] === "remove") {
        throw new Error("git worktree remove failed");
      }
      return { stdout: "", stderr: "" };
    });

    const rmPathMock = vi.fn().mockRejectedValue(new Error("rmPath failed"));

    const fixture = await createFixture({
      execFileTextImpl: execFileText,
      dependencies: { rmPath: rmPathMock },
      initialState: { workspaces: [makeReviewWorkspace("ws-del", diskPath)] },
    });
    fixtures.push(fixture);

    const result = await fixture.runtime.deleteWorkspace("ws-del", {
      deleteFromDisk: true,
      diskPath,
    });

    expect(result.deleteWorkspaceError).toBeTruthy();
    expect(result.deleteWorkspaceError).toContain(diskPath);
    // Workspace removed from state even on disk-delete failure
    expect(fixture.runtime.getPayload().appState.workspaces!.find((w) => w.id === "ws-del")).toBeUndefined();
  });

  test("deleteWorkspace does NOT set deleteWorkspaceError when rmPath fails but git worktree remove --force succeeds", async () => {
    const diskPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-del-git-ok-"));
    tempPaths.push(diskPath);

    const execFileText = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const rmPathMock = vi.fn().mockRejectedValue(new Error("rmPath failed, git will rescue"));

    const fixture = await createFixture({
      execFileTextImpl: execFileText,
      dependencies: { rmPath: rmPathMock },
      initialState: { workspaces: [makeReviewWorkspace("ws-del2", diskPath)] },
    });
    fixtures.push(fixture);

    const result = await fixture.runtime.deleteWorkspace("ws-del2", {
      deleteFromDisk: true,
      diskPath,
    });

    expect(result.deleteWorkspaceError).toBeFalsy();
    expect(fixture.runtime.getPayload().appState.workspaces!.find((w) => w.id === "ws-del2")).toBeUndefined();
  });

  test("deleteWorkspace happy path: rmPath succeeds and git worktree remove --force is never called", async () => {
    const diskPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-del-happy-"));
    tempPaths.push(diskPath);

    const execFileText = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const rmPathMock = vi.fn().mockResolvedValue(undefined);

    const fixture = await createFixture({
      execFileTextImpl: execFileText,
      dependencies: { rmPath: rmPathMock },
      initialState: { workspaces: [makeReviewWorkspace("ws-del3", diskPath)] },
    });
    fixtures.push(fixture);

    const result = await fixture.runtime.deleteWorkspace("ws-del3", {
      deleteFromDisk: true,
      diskPath,
    });

    expect(result.deleteWorkspaceError).toBeFalsy();

    const worktreeRemoveCalls = execFileText.mock.calls.filter(
      (c) => Array.isArray(c[1]) && c[1][0] === "worktree" && c[1][1] === "remove",
    );
    expect(worktreeRemoveCalls).toHaveLength(0);
  });

  test.each(["stderr", "nested error", "native error"] as const)(
    "deleteWorkspace reports wrapped Git %s when both disk removal methods fail",
    async (failureKind) => {
      const diskPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-del-git-error-"));
      tempPaths.push(diskPath);

      const diagnostic = `fatal: not a working tree (${failureKind})`;
      const execFileText = vi.fn(async (_cmd: string, args: string[]) => {
        if (args[0] === "worktree" && args[1] === "remove") {
          if (failureKind === "stderr") {
            throw { error: new Error("Command failed: git"), stdout: "", stderr: diagnostic };
          }
          if (failureKind === "nested error") throw { error: new Error(diagnostic), stderr: " \n" };
          throw new Error(diagnostic);
        }
        return { stdout: "", stderr: "" };
      });
      const rmPathMock = vi.fn().mockRejectedValue(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));

      const fixture = await createFixture({
        execFileTextImpl: execFileText,
        dependencies: { rmPath: rmPathMock },
        initialState: { workspaces: [makeReviewWorkspace("ws-del-git-error", diskPath)] },
      });
      fixtures.push(fixture);

      const result = await fixture.runtime.deleteWorkspace("ws-del-git-error", {
        deleteFromDisk: true,
        diskPath,
      });

      expect(result.deleteWorkspaceError).toContain(diagnostic);
      expect(result.deleteWorkspaceError).not.toContain("[object Object]");
    },
  );

  // --- Krok 6: background retry after a failed disk delete ---

  // execFileText that fails `git worktree remove --force` (so the foreground
  // delete gives up) but lets `git worktree prune` through.
  function execFileTextRemoveFails() {
    return vi.fn(async (_cmd: string, args: string[]) => {
      if (Array.isArray(args) && args[0] === "worktree" && args[1] === "remove") {
        throw new Error("git worktree remove failed");
      }
      return { stdout: "", stderr: "" };
    });
  }

  test("Krok 6: background retry removes the worktree after the foreground delete gives up", async () => {
    const diskPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-bg-retry-ok-"));
    tempPaths.push(diskPath);

    let rmCalls = 0;
    const rmPathMock = vi.fn(async () => {
      rmCalls++;
      if (rmCalls === 1) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      // Background retry (call 2) succeeds.
    });

    const fixture = await createFixture({
      execFileTextImpl: execFileTextRemoveFails(),
      dependencies: { rmPath: rmPathMock },
      initialState: { workspaces: [makeReviewWorkspace("ws-bg", diskPath)] },
    });
    fixtures.push(fixture);

    vi.useFakeTimers();
    try {
      const result = await fixture.runtime.deleteWorkspace("ws-bg", { deleteFromDisk: true, diskPath });
      // User is informed immediately (unchanged UX contract).
      expect(result.deleteWorkspaceError).toBeTruthy();
      expect(rmPathMock).toHaveBeenCalledTimes(1);

      // First retry fires at 10s and succeeds.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(rmPathMock).toHaveBeenCalledTimes(2);

      // No further retries once it succeeded.
      await vi.advanceTimersByTimeAsync(200_000);
      expect(rmPathMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("Krok 6: background retry runs all 4 backoff attempts then gives up", async () => {
    const diskPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-bg-retry-fail-"));
    tempPaths.push(diskPath);

    const rmPathMock = vi.fn().mockRejectedValue(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));

    const fixture = await createFixture({
      execFileTextImpl: execFileTextRemoveFails(),
      dependencies: { rmPath: rmPathMock },
      initialState: { workspaces: [makeReviewWorkspace("ws-bg2", diskPath)] },
    });
    fixtures.push(fixture);

    vi.useFakeTimers();
    try {
      await fixture.runtime.deleteWorkspace("ws-bg2", { deleteFromDisk: true, diskPath });
      expect(rmPathMock).toHaveBeenCalledTimes(1); // foreground

      // Backoff schedule: 10s, 30s, 60s, 120s → 4 background attempts.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(rmPathMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(rmPathMock).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(rmPathMock).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(rmPathMock).toHaveBeenCalledTimes(5);

      // Exhausted — no further attempts.
      await vi.advanceTimersByTimeAsync(500_000);
      expect(rmPathMock).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  test("Krok 6: background retry treats ENOENT as success (someone cleaned up manually)", async () => {
    const diskPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-bg-retry-enoent-"));
    tempPaths.push(diskPath);

    let rmCalls = 0;
    const rmPathMock = vi.fn(async () => {
      rmCalls++;
      if (rmCalls === 1) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); // retry: already gone
    });

    const fixture = await createFixture({
      execFileTextImpl: execFileTextRemoveFails(),
      dependencies: { rmPath: rmPathMock },
      initialState: { workspaces: [makeReviewWorkspace("ws-bg3", diskPath)] },
    });
    fixtures.push(fixture);

    vi.useFakeTimers();
    try {
      await fixture.runtime.deleteWorkspace("ws-bg3", { deleteFromDisk: true, diskPath });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(rmPathMock).toHaveBeenCalledTimes(2);
      // ENOENT ends the sequence — no 30s attempt.
      await vi.advanceTimersByTimeAsync(200_000);
      expect(rmPathMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("Krok 6: a fresh delete on the same path cancels the armed retry (single sequence)", async () => {
    const diskPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-bg-retry-cancel-"));
    tempPaths.push(diskPath);

    // rmPath always fails → every delete arms a retry; cancellation is what keeps
    // exactly one sequence alive.
    const rmPathMock = vi.fn().mockRejectedValue(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));

    const fixture = await createFixture({
      execFileTextImpl: execFileTextRemoveFails(),
      dependencies: { rmPath: rmPathMock },
      // Two workspaces sharing the same managed worktree path.
      initialState: { workspaces: [makeReviewWorkspace("ws-r1", diskPath), makeReviewWorkspace("ws-r2", diskPath)] },
    });
    fixtures.push(fixture);

    vi.useFakeTimers();
    try {
      await fixture.runtime.deleteWorkspace("ws-r1", { deleteFromDisk: true, diskPath });
      expect(rmPathMock).toHaveBeenCalledTimes(1); // foreground r1; retry A armed

      // A fresh delete on the SAME path supersedes retry A (cancels it) and takes
      // the synchronous path, then arms retry B.
      await fixture.runtime.deleteWorkspace("ws-r2", { deleteFromDisk: true, diskPath });
      expect(rmPathMock).toHaveBeenCalledTimes(2); // foreground r2

      // Only ONE retry sequence is live: advancing 10s fires exactly one retry.
      // If retry A had survived, we'd see two retries (call count 4) here.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(rmPathMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  test("Krok 6: syncWorktrees skips a path with an active background delete retry", async () => {
    // When a worktree disk-delete fails, the path stays in pendingWorktreeDeletions
    // while the background retry owns it. syncWorktrees must NOT resurrect the
    // still-on-disk directory as a fresh "Worktree of" workspace in the meantime
    // (regression on the pendingWorktreeDeletions.has guard).
    const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-bg-retry-sync-"));
    tempPaths.push(parentDir);
    const branchDir = path.join(parentDir, ".strideterm", "tree", "locked-branch");
    await fs.mkdir(branchDir, { recursive: true });

    // rmPath always fails → foreground delete gives up → background retry armed,
    // holding branchDir. git worktree remove also fails (execFileTextRemoveFails).
    const rmPathMock = vi.fn().mockRejectedValue(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));
    const fixture = await createFixture({
      execFileTextImpl: execFileTextRemoveFails(),
      dependencies: { rmPath: rmPathMock },
      initialState: {
        workspaces: [
          {
            id: "parent-sync",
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

    // Init syncWorktrees auto-created the child worktree at branchDir.
    const child = fixture.runtime.getPayload().appState.workspaces!.find((w) => w.cwd === branchDir);
    expect(child).toBeDefined();

    // Delete it from disk; rmPath fails → background retry armed (path held).
    const result = await fixture.runtime.deleteWorkspace(child!.id, { deleteFromDisk: true, diskPath: branchDir });
    expect(result.deleteWorkspaceError).toBeTruthy();
    expect(rmPathMock).toHaveBeenCalledTimes(1); // foreground only — retry still pending

    // branchDir is STILL on disk (rmPath failed). Without the guard, syncWorktrees
    // would re-add it as a fresh worktree workspace; the guard makes it skip.
    await fixture.runtime.syncWorktrees();

    const after = fixture.runtime.getPayload().appState.workspaces!;
    expect(after.some((w) => w.cwd === branchDir)).toBe(false);
  });
});
