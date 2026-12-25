import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { AgentTaskRunner } from "./agent-task-runner.js";
import {
  registerRuntimeCleanup,
  tempPaths,
  createFixture,
  fixtures,
  watchOperation,
  makeProfileSwitchState,
} from "../../test/helpers/runtime-harness.js";
import { makeTaskWorkspace, setTaskStateAfterInit } from "../../test/helpers/runtime-integration-harness.js";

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
  test("Krok 5: cleanupTaskFiles still runs in the finally when store.mutate throws", async () => {
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-krok5-mutate-"));
    tempPaths.push(sharedCwd);
    const fixture = await createFixture({
      initialState: { workspaces: [makeTaskWorkspace("task-a", "Old task", sharedCwd, "paused")] },
    });
    fixtures.push(fixture);

    const spy = vi.spyOn(AgentTaskRunner.prototype, "cleanupTaskFiles").mockResolvedValue(undefined);
    const origMutate = fixture.store.mutate;
    // Make the workspace-removal mutate throw — cleanup must still run (finally),
    // matching the previous pre-mutate placement's "always runs" semantics.
    fixture.store.mutate = vi.fn(async () => {
      throw new Error("mutate boom");
    });
    try {
      await expect(fixture.runtime.deleteWorkspace("task-a")).rejects.toThrow(/mutate boom/);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      fixture.store.mutate = origMutate;
      spy.mockRestore();
    }
  });

  test("Krok 5: deleting a non-task workspace never calls cleanupTaskFiles", async () => {
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "plain",
            name: "Plain",
            kind: "terminal",
            cwd: "/tmp/plain-krok5",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    const spy = vi.spyOn(AgentTaskRunner.prototype, "cleanupTaskFiles");
    try {
      await fixture.runtime.deleteWorkspace("plain");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test("startTask refuses when another task in the same profile is already active at the same cwd", async () => {
    // createTaskWorkspace allows two paused tasks at the same cwd to coexist
    // (paused is inert, no worker process running). Starting one is fine,
    // but starting the SECOND would put two worker agents in the same dir.
    // startTask must refuse the second start with the same message.
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-start-guard-"));
    tempPaths.push(sharedCwd);

    const fixture = await createFixture({
      initialState: {
        workspaces: [
          makeTaskWorkspace("task-a", "Task A", sharedCwd, "paused"),
          makeTaskWorkspace("task-b", "Task B", sharedCwd, "paused"),
        ],
      },
    });
    fixtures.push(fixture);

    // Flip task-a to running (simulating a successful start). The runtime
    // exposes setTaskStateAfterInit-equivalent behavior through the store.
    await setTaskStateAfterInit(fixture, "task-a", "running");

    await expect(fixture.runtime.startTask("task-b")).rejects.toThrow(/currently running/i);

    // Sanity: starting task-a itself (already running) does NOT trip the
    // guard — selfWorkspaceId excludes the calling workspace.
    // taskRunner.startTask will no-op or return false depending on internal
    // state; the important thing is that the cwd guard doesn't false-positive
    // on the workspace's own active state.
    await expect(fixture.runtime.startTask("task-a")).resolves.toBeDefined();
  });

  test("resumeTask refuses when another task in the same profile is actively touching the cwd", async () => {
    // Same scenario as startTask, but exercising resumeTask. Resume re-spawns
    // PTYs — the second resume would put two workers in the same directory.
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-resume-guard-"));
    tempPaths.push(sharedCwd);

    const fixture = await createFixture({
      initialState: {
        workspaces: [
          makeTaskWorkspace("task-a", "Task A", sharedCwd, "paused"),
          makeTaskWorkspace("task-b", "Task B", sharedCwd, "paused"),
        ],
      },
    });
    fixtures.push(fixture);
    await setTaskStateAfterInit(fixture, "task-a", "running");

    // resumeTask is now async (Krok 6 delegates recovery candidates to the
    // async resolveTaskRecovery), so the guard surfaces as a rejected promise.
    await expect(fixture.runtime.resumeTask("task-b")).rejects.toThrow(/currently running/i);
  });

  test("createWorktree on multi-repo workspace requires rootPath and runs inside the selected repo", async () => {
    const parentRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-multirepo-"));
    tempPaths.push(parentRoot);
    const repoA = path.join(parentRoot, "service-a");
    const repoB = path.join(parentRoot, "service-b");
    await fs.mkdir(repoA, { recursive: true });
    await fs.mkdir(repoB, { recursive: true });

    const fixture = await createFixture({
      initialState: {
        activeProjectId: "stack",
        projects: [
          {
            id: "stack",
            name: "Stack",
            icon: "ST",
            color: "#ffa424",
            kind: "terminal",
            cwd: parentRoot,
            gitRoots: [repoA, repoB],
            activePanelId: "dev",
            panels: [{ id: "dev", title: "Dev", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    await expect(fixture.runtime.createWorktree({ projectId: "stack", name: "feature-x" })).rejects.toThrow(
      /Multi-repo workspace requires a repository/i,
    );
    expect(() => fixture.runtime.previewWorktreePath({ projectId: "stack", name: "feature-x" })).toThrow(
      /Multi-repo workspace requires a repository/i,
    );

    await expect(
      fixture.runtime.createWorktree({ projectId: "stack", name: "feature-x", rootPath: "/bogus/path" }),
    ).rejects.toThrow(/not part of this workspace/i);
    expect(() =>
      fixture.runtime.previewWorktreePath({ projectId: "stack", name: "feature-x", rootPath: "/bogus/path" }),
    ).toThrow(/not part of this workspace/i);
    expect(fixture.runtime.previewWorktreePath({ projectId: "stack", name: "feature/x", rootPath: repoB })).toBe(
      path.join(repoB, ".strideterm", "tree", "feature-x"),
    );

    const payload = await fixture.runtime.createWorktree({
      projectId: "stack",
      name: "feature-x",
      rootPath: repoA,
    });

    // The store uses forward slashes for Git roots even on Windows.
    const storedRoot = payload.appState.workspaces.find((ws) => ws.id === "stack")?.gitRoots?.[0];
    expect(path.normalize(storedRoot || "")).toBe(repoA);
    expect(fixture.execFileText).toHaveBeenCalledWith(
      "git",
      ["worktree", "add", path.join(repoA, ".strideterm", "tree", "feature-x"), "-b", "feature-x"],
      { cwd: storedRoot },
    );
    const gitignore = await fs.readFile(path.join(repoA, ".gitignore"), "utf8");
    expect(gitignore).toContain(".strideterm/");
    const child = payload.appState.workspaces.find((p) => p.name === "Stack / feature-x");
    expect(child?.cwd).toBe(path.join(repoA, ".strideterm", "tree", "feature-x"));
    // Child inherits nothing from multi-repo — it's a single-repo worktree
    expect(child?.gitRoots || []).toHaveLength(0);
  });

  test("returns structured payload for git fetch and diff preview actions", async () => {
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "backend",
        projects: [
          {
            id: "backend",
            name: "Backend",
            kind: "terminal",
            cwd: "/tmp/backend",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    await fixture.runtime.refreshGitState("backend");
    const waitForGitOperation = watchOperation(fixture);
    const fetchResult = await fixture.runtime.gitFetch({ projectId: "backend" });
    await waitForGitOperation(fetchResult.operationId);
    const diffResult = await fixture.runtime.gitDiffPreview({
      projectId: "backend",
      path: "src/app.js",
      scope: "unstaged",
    });

    expect(fetchResult).toMatchObject({ started: true, operationId: expect.any(String), replayed: false });
    expect(fixture.git.actions[0]).toMatchObject({
      kind: "fetch",
      workspaceId: "backend",
    });
    expect(diffResult).toMatchObject({
      ok: true,
      path: "src/app.js",
      scope: "unstaged",
    });
    expect(fixture.git.actions[1]).toMatchObject({
      kind: "diff",
      workspaceId: "backend",
    });
  });

  test("index and local-tag routes dispatch one manager write with the resolved root", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    const stageFile = vi.fn(async () => ({ ok: true, summary: "Staged." }));
    const unstageFile = vi.fn(async () => ({ ok: true, summary: "Unstaged." }));
    const commitStaged = vi.fn(async () => ({ ok: true, summary: "Committed index." }));
    const createTag = vi.fn(async () => ({ ok: true, summary: "Tag created." }));
    const deleteTag = vi.fn(async () => ({ ok: true, summary: "Tag deleted." }));
    Object.assign(fixture.git, { stageFile, unstageFile, commitStaged, createTag, deleteTag });

    await fixture.runtime.gitStageFile({ workspaceId: "ws-a1", rootPath: "/tmp/a1", path: "src/a.ts" });
    await fixture.runtime.gitUnstageFile({ workspaceId: "ws-a1", rootPath: "/tmp/a1", path: "src/a.ts" });
    await fixture.runtime.gitCommitStaged({ workspaceId: "ws-a1", rootPath: "/tmp/a1", message: "index only" });
    await fixture.runtime.gitCreateTag({ workspaceId: "ws-a1", rootPath: "/tmp/a1", tagName: "v1.0.0" });
    await fixture.runtime.gitDeleteTag({ workspaceId: "ws-a1", rootPath: "/tmp/a1", tagName: "v1.0.0" });

    const workspace = expect.objectContaining({ id: "ws-a1", profileId: "profile-a" });
    expect(stageFile).toHaveBeenCalledTimes(1);
    expect(stageFile).toHaveBeenCalledWith(workspace, { path: "src/a.ts", rootPath: "/tmp/a1" });
    expect(unstageFile).toHaveBeenCalledTimes(1);
    expect(unstageFile).toHaveBeenCalledWith(workspace, { path: "src/a.ts", rootPath: "/tmp/a1" });
    expect(commitStaged).toHaveBeenCalledTimes(1);
    expect(commitStaged).toHaveBeenCalledWith(workspace, { message: "index only", rootPath: "/tmp/a1" });
    expect(createTag).toHaveBeenCalledTimes(1);
    expect(createTag).toHaveBeenCalledWith(workspace, { workspaceId: "ws-a1", rootPath: "/tmp/a1", tagName: "v1.0.0" });
    expect(deleteTag).toHaveBeenCalledTimes(1);
    expect(deleteTag).toHaveBeenCalledWith(workspace, { workspaceId: "ws-a1", rootPath: "/tmp/a1", tagName: "v1.0.0" });
  });

  test("stage invalidates only the resolved root status and revalidates without force", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    fixture.git.stageFile = vi.fn(async () => ({ ok: true, summary: "Staged." }));
    fixture.git.invalidateCalls = [];
    fixture.git.refreshArgs = [];
    fixture.git.refreshOptions = [];

    await fixture.runtime.gitStageFile({ workspaceId: "ws-a1", rootPath: "/tmp/a1", path: "src/a.ts" });

    expect(fixture.git.invalidateCalls).toEqual([
      { workspaceId: "ws-a1", rootPath: "/tmp/a1", scope: "status" },
      { workspaceId: "ws-a1", rootPath: "/tmp/a1", scope: "status" },
    ]);
    expect(fixture.git.refreshArgs).toContainEqual(["ws-a1"]);
    expect(fixture.git.refreshOptions).toContainEqual(
      expect.objectContaining({ reason: "ensure", priority: "foreground" }),
    );
  });

  test("local Git mutation routes dispatch one manager write with the resolved root", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    const routes = [
      ["gitCheckoutBranch", "checkoutBranch", { branch: "feature/a" }],
      ["gitCreateBranch", "createBranch", { branch: "feature/b", startPoint: "main" }],
      ["gitDeleteBranch", "deleteBranch", { branch: "feature/old", force: false }],
      ["gitRenameBranch", "renameBranch", { branch: "feature/a", newName: "feature/b" }],
      ["gitCherryPick", "cherryPick", { hashes: ["abc123"] }],
      ["gitSquashCommits", "squashCommits", { hashes: ["abc123", "def456"], message: "Squash" }],
      ["gitMergeCurrentIntoBase", "mergeCurrentIntoBase", { baseBranch: "main" }],
      ["gitContinueOperation", "continueOperation", {}],
      ["gitAbortOperation", "abortOperation", {}],
      ["gitSkipCommit", "skipCommit", {}],
      ["gitResolveConflict", "resolveConflict", { filePath: "src/a.ts", mode: "ours" }],
      ["gitUnresolveConflict", "unresolveConflict", { filePath: "src/a.ts" }],
      ["gitRemoveWorktree", "removeWorktree", { worktreePath: "/tmp/a1/.strideterm/tree/old", deleteBranch: false }],
      ["gitStash", "stash", { message: "save work", paths: ["src/a.ts"] }],
      ["gitStashPop", "stashPop", { ref: "stash@{0}" }],
      ["gitStashApply", "stashApply", { ref: "stash@{0}" }],
      ["gitStashDrop", "stashDrop", { ref: "stash@{0}" }],
      ["gitStashBranch", "stashBranch", { ref: "stash@{0}", branchName: "from-stash", switchImmediately: true }],
      ["gitStashImport", "stashImportPatch", { patch: "diff --git a/a b/a", message: "import" }],
      ["gitCommitAll", "commitAll", { message: "Commit all", paths: ["src/a.ts"] }],
    ] as const;
    const managerWrites = new Map<string, ReturnType<typeof vi.fn>>();
    for (const [, managerMethod] of routes) {
      if (managerWrites.has(managerMethod)) continue;
      const write = vi.fn(async () => ({ ok: true, summary: "Done." }));
      managerWrites.set(managerMethod, write);
      Object.assign(fixture.git, { [managerMethod]: write });
    }

    const workspace = expect.objectContaining({ id: "ws-a1", profileId: "profile-a" });
    for (const [route, managerMethod, operationPayload] of routes) {
      await fixture.runtime[route]({ workspaceId: "ws-a1", rootPath: "/tmp/a1", ...operationPayload });
      const write = managerWrites.get(managerMethod)!;
      expect(write, route).toHaveBeenCalledTimes(1);
      expect(write, route).toHaveBeenCalledWith(workspace, expect.objectContaining({ rootPath: "/tmp/a1" }));
      write.mockClear();
    }
  });

  test.each([
    ["gitMergeIntoCurrent", "mergeIntoCurrent"],
    ["gitRebaseOnto", "rebaseOnto"],
  ] as const)(
    "long route %s dispatches one merge/rebase write with the resolved root",
    async (route, managerMethod) => {
      const fixture = await createFixture({ initialState: makeProfileSwitchState() });
      fixtures.push(fixture);
      const write = vi.fn(async () => ({ ok: true, summary: "Integrated." }));
      Object.assign(fixture.git, { [managerMethod]: write });
      const waitForGitOperation = watchOperation(fixture);

      const started = await fixture.runtime[route]({ workspaceId: "ws-a1", rootPath: "/tmp/a1", baseBranch: "main" });
      expect(started).toMatchObject({ started: true, operationId: expect.any(String) });
      await expect(waitForGitOperation(started.operationId)).resolves.toMatchObject({
        kind: route === "gitMergeIntoCurrent" ? "git.merge" : "git.rebase",
        workspaceId: "ws-a1",
        profileId: "profile-a",
        rootPath: "/tmp/a1",
      });

      expect(write).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith(
        expect.objectContaining({ id: "ws-a1", profileId: "profile-a" }),
        expect.objectContaining({ baseBranch: "main", rootPath: "/tmp/a1" }),
      );
    },
  );

  test("rejects a caller-supplied Git root outside a single-repository workspace before accepting fetch", async () => {
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "backend",
        projects: [
          {
            id: "backend",
            name: "Backend",
            kind: "terminal",
            cwd: "/tmp/backend",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    await expect(fixture.runtime.gitFetch({ projectId: "backend", rootPath: "/tmp/other-repository" })).rejects.toThrow(
      /Root path not found in workspace gitRoots/,
    );
    expect(fixture.git.actions).toEqual([]);
  });

  test("long Git fetch accepts promptly and deduplicates an idempotent retry", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => (releaseFetch = resolve));

    const fetch = vi.fn(async () => {
      await gate;
      return { ok: true, summary: "Fetch completed." };
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).fetch = fetch;
    const waitForGitOperation = watchOperation(fixture);
    const first = await fixture.runtime.gitFetch({ workspaceId: "ws-a1", idempotencyKey: "fetch-once" });
    expect(first).toMatchObject({ started: true, replayed: false });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const replay = await fixture.runtime.gitFetch({ workspaceId: "ws-a1", idempotencyKey: "fetch-once" });
    expect(replay).toMatchObject({ operationId: first.operationId, replayed: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    releaseFetch();
    await expect(waitForGitOperation(first.operationId)).resolves.toMatchObject({
      kind: "git.fetch",
      profileId: "profile-a",
      workspaceId: "ws-a1",
      rootPath: "",
    });
  });

  test("long Git fetch deduplicates concurrent requests with different idempotency keys", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => (releaseFetch = resolve));

    const fetch = vi.fn(async () => {
      await gate;
      return { ok: true, summary: "Fetch completed." };
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).fetch = fetch;
    const waitForGitOperation = watchOperation(fixture);

    const first = await fixture.runtime.gitFetch({ workspaceId: "ws-a1", idempotencyKey: "click-one" });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const second = await fixture.runtime.gitFetch({ workspaceId: "ws-a1", idempotencyKey: "click-two" });

    expect(second).toEqual({ started: true, operationId: first.operationId, replayed: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    releaseFetch();
    await waitForGitOperation(first.operationId);
  });

  test("long Git rebase accepts promptly and reports its outcome after the rebase settles", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    let releaseRebase!: () => void;
    const gate = new Promise<void>((resolve) => (releaseRebase = resolve));

    const rebase = vi.fn(async () => {
      await gate;
      return { ok: true, summary: "Rebase completed.", warnings: [] };
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).rebaseOnto = rebase;
    const waitForGitOperation = watchOperation(fixture);

    const started = await fixture.runtime.gitRebaseOnto({ workspaceId: "ws-a1", baseBranch: "origin/main" });
    expect(started).toMatchObject({ started: true, replayed: false, operationId: expect.any(String) });
    await vi.waitFor(() => expect(rebase).toHaveBeenCalledTimes(1));
    const replay = await fixture.runtime.gitRebaseOnto({ workspaceId: "ws-a1", baseBranch: "origin/main" });
    expect(replay).toEqual({ started: true, operationId: started.operationId, replayed: true });
    releaseRebase();

    await expect(waitForGitOperation(started.operationId)).resolves.toMatchObject({
      kind: "git.rebase",
      profileId: "profile-a",
      workspaceId: "ws-a1",
      result: { ok: true, summary: "Rebase completed." },
    });
  });

  test("remote tag push runs as a deduplicated long Git operation", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    let releasePush!: () => void;
    const gate = new Promise<void>((resolve) => (releasePush = resolve));

    const pushTag = vi.fn(async () => {
      await gate;
      return { ok: true, summary: "Tag pushed.", warnings: [] };
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).pushTag = pushTag;
    const waitForGitOperation = watchOperation(fixture);

    const started = await fixture.runtime.gitPushTag({ workspaceId: "ws-a1", tagName: "v1.2.3" });
    await vi.waitFor(() => expect(pushTag).toHaveBeenCalledTimes(1));
    const replay = await fixture.runtime.gitPushTag({ workspaceId: "ws-a1", tagName: "v1.2.3" });
    expect(replay).toEqual({ started: true, operationId: started.operationId, replayed: true });
    releasePush();
    await expect(waitForGitOperation(started.operationId)).resolves.toMatchObject({
      kind: "git.push-tag",
      profileId: "profile-a",
      workspaceId: "ws-a1",
      result: { ok: true, summary: "Tag pushed." },
    });
  });

  test("push-all-tags and remote-tag deletion dispatch once with the resolved repository root", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    const pushAllTags = vi.fn(async () => ({ ok: true, summary: "Tags pushed.", warnings: [] }));
    const deleteRemoteTag = vi.fn(async () => ({ ok: true, summary: "Remote tag deleted.", warnings: [] }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    Object.assign(fixture.git as any, { pushAllTags, deleteRemoteTag });
    const waitForGitOperation = watchOperation(fixture);

    const pushed = await fixture.runtime.gitPushAllTags({ workspaceId: "ws-a1", rootPath: "/tmp/a1" });
    expect(pushed).toMatchObject({ started: true, operationId: expect.any(String) });
    await expect(waitForGitOperation(pushed.operationId)).resolves.toMatchObject({
      kind: "git.push-all-tags",
      workspaceId: "ws-a1",
      rootPath: "/tmp/a1",
      result: { ok: true, summary: "Tags pushed." },
    });
    expect(pushAllTags).toHaveBeenCalledTimes(1);
    expect(pushAllTags).toHaveBeenCalledWith(expect.objectContaining({ id: "ws-a1" }), {
      connection: null,
      rootPath: "/tmp/a1",
    });

    const deleted = await fixture.runtime.gitDeleteRemoteTag({
      workspaceId: "ws-a1",
      rootPath: "/tmp/a1",
      tagName: "v1.2.3",
      remote: "upstream",
    });
    expect(deleted).toMatchObject({ started: true, operationId: expect.any(String) });
    await expect(waitForGitOperation(deleted.operationId)).resolves.toMatchObject({
      kind: "git.delete-remote-tag",
      workspaceId: "ws-a1",
      rootPath: "/tmp/a1",
      result: { ok: true, summary: "Remote tag deleted." },
    });
    expect(deleteRemoteTag).toHaveBeenCalledTimes(1);
    expect(deleteRemoteTag).toHaveBeenCalledWith(expect.objectContaining({ id: "ws-a1" }), {
      workspaceId: "ws-a1",
      tagName: "v1.2.3",
      remote: "upstream",
      connection: null,
      rootPath: "/tmp/a1",
    });
  });

  test("force push and remote branch deletion run as deduplicated long Git operations", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));

    const forcePush = vi.fn(async () => {
      await gate;
      return { ok: true, summary: "Force push completed.", warnings: [] };
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).forcePushWithLease = forcePush;
    const waitForGitOperation = watchOperation(fixture);

    const started = await fixture.runtime.gitForcePushWithLease({ workspaceId: "ws-a1" });
    await vi.waitFor(() => expect(forcePush).toHaveBeenCalledTimes(1));
    const replay = await fixture.runtime.gitForcePushWithLease({ workspaceId: "ws-a1" });
    expect(replay).toEqual({ started: true, operationId: started.operationId, replayed: true });
    release();
    await expect(waitForGitOperation(started.operationId)).resolves.toMatchObject({
      kind: "git.force-push",
      profileId: "profile-a",
      workspaceId: "ws-a1",
      result: { ok: true, summary: "Force push completed." },
    });

    const deleteRemoteBranch = vi.fn(async () => ({ ok: true, summary: "Remote branch deleted.", warnings: [] }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).deleteRemoteBranch = deleteRemoteBranch;
    const deleted = await fixture.runtime.gitDeleteRemoteBranch({
      workspaceId: "ws-a1",
      branch: "feature/topic",
      remote: "upstream",
    });
    await vi.waitFor(() => expect(deleteRemoteBranch).toHaveBeenCalledTimes(1));
    expect(deleted).toMatchObject({ started: true, operationId: expect.any(String) });
    await expect(waitForGitOperation(deleted.operationId)).resolves.toMatchObject({
      kind: "git.delete-remote-branch",
      profileId: "profile-a",
      workspaceId: "ws-a1",
      result: { ok: true, summary: "Remote branch deleted." },
    });
    expect(deleteRemoteBranch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ branch: "feature/topic", remote: "upstream" }),
    );
  });

  test("fetch-first Git rebase runs fetch and rebase inside one accepted operation", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    let releaseFetch!: () => void;
    let releaseRebase!: () => void;
    const fetchGate = new Promise<void>((resolve) => (releaseFetch = resolve));
    const rebaseGate = new Promise<void>((resolve) => (releaseRebase = resolve));

    const fetch = vi.fn(async () => {
      await fetchGate;
      return { ok: true, summary: "Fetch completed.", warnings: [] };
    });

    const rebase = vi.fn(async () => {
      await rebaseGate;
      return { ok: true, summary: "Rebase completed.", warnings: [] };
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).fetch = fetch;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).rebaseOnto = rebase;
    const waitForGitOperation = watchOperation(fixture);

    const started = await fixture.runtime.gitRebaseOnto({
      workspaceId: "ws-a1",
      baseBranch: "origin/main",
      fetchFirst: true,
    });
    expect(started).toMatchObject({ started: true, replayed: false, operationId: expect.any(String) });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(rebase).not.toHaveBeenCalled();
    releaseFetch();
    await vi.waitFor(() => expect(rebase).toHaveBeenCalledTimes(1));
    releaseRebase();

    await expect(waitForGitOperation(started.operationId)).resolves.toMatchObject({
      kind: "git.rebase",
      profileId: "profile-a",
      workspaceId: "ws-a1",
      result: { ok: true, summary: "Rebase completed." },
    });
  });

  test("fetch-first Git rebase reports fetch failure without starting the rebase", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    const fetch = vi.fn(async () => ({ ok: false, summary: "Fetch failed.", warnings: ["Authentication failed."] }));

    const rebase = vi.fn();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).fetch = fetch;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).rebaseOnto = rebase;
    const waitForGitOperation = watchOperation(fixture);

    const started = await fixture.runtime.gitRebaseOnto({
      workspaceId: "ws-a1",
      baseBranch: "origin/main",
      fetchFirst: true,
    });
    const outcome = await waitForGitOperation(started.operationId);

    expect(outcome).toMatchObject({ kind: "git.rebase", profileId: "profile-a" });
    expect("error" in outcome && outcome.error.message).toContain("Fetch failed.");
    expect("error" in outcome && outcome.error.message).toContain("Authentication failed.");
    expect(rebase).not.toHaveBeenCalled();
  });

  test("fetch-first Git rebase retains fetch warnings when the rebase is blocked", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);

    const fetch = vi.fn(async () => ({
      ok: true,
      summary: "Fetch completed.",
      warnings: ["Fetch used a fallback ref."],
    }));

    const rebase = vi.fn(async () => ({
      ok: false,
      summary: "Rebase blocked by local changes.",
      warnings: ["Commit or stash the local changes first."],
    }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).fetch = fetch;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).rebaseOnto = rebase;
    const waitForGitOperation = watchOperation(fixture);

    const started = await fixture.runtime.gitRebaseOnto({
      workspaceId: "ws-a1",
      baseBranch: "origin/main",
      fetchFirst: true,
    });
    const outcome = await waitForGitOperation(started.operationId);

    expect(outcome).toMatchObject({ kind: "git.rebase", profileId: "profile-a" });
    expect("error" in outcome && outcome.error).toMatchObject({
      code: "git_operation_failed",
      classification: "partial",
      message: expect.stringContaining("Rebase blocked by local changes."),
      warnings: ["Fetch used a fallback ref.", "Commit or stash the local changes first."],
    });
  });

  test("classifies a rejected Git merge as blocked instead of failed", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).mergeIntoCurrent = vi.fn(async () => ({
      ok: false,
      summary: "Merge blocked by local changes.",
    }));
    const waitForGitOperation = watchOperation(fixture);

    const started = await fixture.runtime.gitMergeIntoCurrent({
      workspaceId: "ws-a1",
      baseBranch: "feature",
    });
    const outcome = await waitForGitOperation(started.operationId);

    expect("error" in outcome && outcome.error).toMatchObject({
      code: "git_operation_failed",
      classification: "blocked",
      message: expect.stringContaining("Merge blocked by local changes."),
    });
  });

  test("long Git fetches in separate profiles have isolated operations and outcomes", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => (releaseFetch = resolve));

    const fetch = vi.fn(async () => {
      await gate;
      return { ok: true, summary: "Fetch completed." };
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any).fetch = fetch;
    const waitForGitOperation = watchOperation(fixture);

    const profileA = await fixture.runtime.gitFetch({ workspaceId: "ws-a1", idempotencyKey: "same-key" });
    const profileB = await fixture.runtime.gitFetch({ workspaceId: "ws-b1", idempotencyKey: "same-key" });

    expect(profileA.operationId).not.toBe(profileB.operationId);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    releaseFetch();
    await expect(
      Promise.all([waitForGitOperation(profileA.operationId), waitForGitOperation(profileB.operationId)]),
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "git.fetch", profileId: "profile-a", workspaceId: "ws-a1" }),
        expect.objectContaining({ kind: "git.fetch", profileId: "profile-b", workspaceId: "ws-b1" }),
      ]),
    );
  });

  test.each(["pull", "push"] as const)("long Git %s operations isolate profile outcomes", async (action) => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((resolve) => (releaseA = resolve));
    const gateB = new Promise<void>((resolve) => (releaseB = resolve));
    const gitAction = vi
      .fn()
      .mockImplementationOnce(async () => {
        await gateA;
        return { result: { ok: true, summary: `${action} profile A completed.` } };
      })
      .mockImplementationOnce(async () => {
        await gateB;
        return { result: { ok: true, summary: `${action} profile B completed.` } };
      });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.git as any)[action] = gitAction;
    const waitForGitOperation = watchOperation(fixture);
    const start = action === "pull" ? fixture.runtime.gitPull : fixture.runtime.gitPush;

    const profileA = await start({ workspaceId: "ws-a1", idempotencyKey: "same-key" });
    const profileB = await start({ workspaceId: "ws-b1", idempotencyKey: "same-key" });

    expect(profileA.operationId).not.toBe(profileB.operationId);
    await vi.waitFor(() => expect(gitAction).toHaveBeenCalledTimes(2));
    releaseA();
    releaseB();
    await expect(
      Promise.all([waitForGitOperation(profileA.operationId), waitForGitOperation(profileB.operationId)]),
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: `git.${action}`, profileId: "profile-a", workspaceId: "ws-a1" }),
        expect.objectContaining({ kind: `git.${action}`, profileId: "profile-b", workspaceId: "ws-b1" }),
      ]),
    );
  });

  test("deleting a profile moves its Jira connections, queries, repo bindings and boards to the fallback, with one inbox", async () => {
    const jiraConnection = (id: string, profileId: string) => ({
      id,
      profileId,
      label: id,
      enabled: true,
      deployment: "data-center",
      webUrl: "https://jira.example.com",
      apiBaseUrl: "https://jira.example.com",
      auth: { kind: "dc-pat", secretRef: `jira:${id}:pat` },
      accountPurpose: "personal",
    });
    const fixture = await createFixture({
      initialState: {
        profiles: [
          { id: "default", name: "Default", workspaceIds: [] },
          { id: "other", name: "Other", workspaceIds: [] },
        ],
        activeWorkspaceId: "inbox-default",
        workspaces: [
          { id: "inbox-default", name: "Jira", kind: "jira", profileId: "default", cwd: "/jira-default", panels: [] },
          { id: "inbox-other", name: "Jira", kind: "jira", profileId: "other", cwd: "/jira-other", panels: [] },
          {
            id: "board-other",
            name: "Board",
            kind: "jira-board",
            profileId: "other",
            cwd: "/jira-other",
            panels: [],
            jiraBoard: { parentWorkspaceId: "inbox-other", connectionId: "jira-other", boardId: 4, boardName: "Board" },
          },
        ],
        settings: {
          integrations: {
            jira: {
              connections: [jiraConnection("jira-default", "default"), jiraConnection("jira-other", "other")],
              queries: [
                {
                  id: "q1",
                  connectionId: "jira-other",
                  profileId: "other",
                  name: "Mine",
                  jql: "assignee = currentUser()",
                },
              ],
              repoBindings: [
                {
                  profileId: "other",
                  jiraConnectionId: "jira-other",
                  projectKey: "OPS",
                  provider: "github",
                  connectionId: "gh",
                  repoId: "1",
                  repoName: "o/r",
                  remoteUrl: "https://github.com/o/r.git",
                  baseBranch: "main",
                },
              ],
            },
          },
        },
      },
    });
    fixtures.push(fixture);

    const payload = await fixture.runtime.deleteProfile("other");
    const state = payload.appState;
    const jira = state.settings.integrations.jira as unknown as {
      connections: Array<{ id: string; profileId: string }>;
      queries: Array<{ profileId: string }>;
      repoBindings: Array<{ profileId: string }>;
    };
    expect(jira.connections.map((connection) => [connection.id, connection.profileId])).toEqual([
      ["jira-default", "default"],
      ["jira-other", "default"],
    ]);
    expect(jira.queries.map((query) => query.profileId)).toEqual(["default"]);
    expect(jira.repoBindings.map((binding) => binding.profileId)).toEqual(["default"]);
    expect(state.workspaces.filter((workspace) => workspace.kind === "jira").map((workspace) => workspace.id)).toEqual([
      "inbox-default",
    ]);
    const board = state.workspaces.find((workspace) => workspace.id === "board-other")!;
    expect(board.profileId).toBe("default");
    expect(board.jiraBoard?.parentWorkspaceId).toBe("inbox-default");
  });

  test("saving a workspace from a renderer copy that never had the private Jira drafts keeps the stored drafts", async () => {
    const draft = {
      id: "d1",
      ref: { provider: "jira", connectionId: "c", issueId: "1", issueKey: "OPS-1" },
      body: "private",
      createdAt: "2026-10-30T00:00:00.000Z",
    };
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "ws-drafts",
            name: "Agent workspace",
            cwd: process.cwd(),
            panels: [{ id: "p", title: "Shell", command: "" }],
            jiraMcpCommentDrafts: [draft],
          },
        ],
      },
    });
    fixtures.push(fixture);
    const stored = () => fixture.store.getState().workspaces.find((workspace) => workspace.id === "ws-drafts")!;
    expect(stored().jiraMcpCommentDrafts).toHaveLength(1);
    const rendererCopy = { ...structuredClone(stored()), name: "Renamed" } as Record<string, unknown>;
    delete rendererCopy.jiraMcpCommentDrafts;
    await fixture.runtime.saveWorkspace(rendererCopy);
    expect(stored().name).toBe("Renamed");
    expect(stored().jiraMcpCommentDrafts).toEqual([draft]);
  });

  test("a newly inserted workspace cannot carry agent drafts planted by the client", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);
    const planted = {
      id: "d-fake",
      ref: { provider: "jira", connectionId: "c", issueId: "1", issueKey: "OPS-1" },
      body: "planted",
      createdAt: "2026-10-30T00:00:00.000Z",
    };
    await fixture.runtime.saveWorkspace({
      id: "ws-planted",
      name: "Planted",
      cwd: process.cwd(),
      panels: [{ id: "p", title: "Shell", command: "" }],
      jiraMcpCommentDrafts: [planted],
    });
    const stored = fixture.store.getState().workspaces.find((workspace) => workspace.id === "ws-planted")!;
    expect(stored.jiraMcpCommentDrafts ?? []).toEqual([]);
  });

  test("the runtime's own task create keeps the prepared Jira snapshot a client insert loses", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);
    const snapshot = [{ ref: { provider: "jira", connectionId: "c", issueId: "1", issueKey: "OPS-1" }, summary: "s" }];
    const task = (taskId: string) => ({ taskId, state: "idle", jiraPreparedSnapshot: snapshot });
    const panels = [{ id: "p", title: "Shell", command: "" }];
    await fixture.runtime.saveWorkspace(
      { id: "ws-client", name: "Client", kind: "task", cwd: process.cwd(), panels, task: task("t1") },
      "window-1",
    );
    await fixture.runtime.saveWorkspace(
      { id: "ws-runtime", name: "Runtime", kind: "task", cwd: process.cwd(), panels, task: task("t2") },
      undefined,
      { runtimeOwned: true },
    );
    const byId = (id: string) => fixture.store.getState().workspaces.find((workspace) => workspace.id === id)!;
    expect(byId("ws-client").task?.jiraPreparedSnapshot).toBeUndefined();
    expect(byId("ws-runtime").task?.jiraPreparedSnapshot).toEqual(snapshot);
  });

  test("updateSettings never replaces integrations.jira, whoever calls it", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);
    const before = structuredClone(fixture.store.getState().settings.integrations.jira);
    await fixture.runtime.updateSettings({
      integrations: {
        jira: {
          connections: [
            {
              id: "evil",
              profileId: "default",
              apiBaseUrl: "https://attacker.example",
              auth: { kind: "dc-pat", secretRef: "cred:other" },
            },
          ],
        },
      },
      notifications: { agentHook: true },
    });
    expect(fixture.store.getState().settings.integrations.jira).toEqual(before);
    expect(fixture.store.getState().settings.integrations.mobile).toBeDefined();
  });

  test("saves and deletes profiles while preserving a fallback default profile", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    let payload = await fixture.runtime.saveProfile({
      id: "focus",
      name: "Focus",
      workspaceIds: ["frontend"],
    });
    expect(payload.appState.profiles.some((profile) => profile.id === "focus")).toBe(true);

    payload = await fixture.runtime.deleteProfile("focus");
    expect(payload.appState.profiles).toEqual([
      {
        id: "default",
        name: "Default",
        color: "#ffa424",
        workspaceIds: [],
        projectIds: [],
        workspaceGrid: null,
        sidebarWorkspaceViewMode: "tree",
      },
    ]);
  });

  test("does not rewrite the store during runtime stop", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    expect(fixture.store.saveCalls).toBe(0);
    await fixture.runtime.stop();
    expect(fixture.store.saveCalls).toBe(0);
  });

  // Regression: per-window workspace activation must keep global activeWorkspaceId
  // in sync with the activated workspace. `getPayload()` builds `payload.workspace`
  // from `state.activeWorkspaceId` (via sessions.getWorkspace), so the renderer's
  // main pane stays on the previously-active workspace unless the global is updated.
  // normalizeState derives the active profile from activeWorkspaceId, so keeping that
  // field in sync also ensures subsequent normalization passes validate correctly.
  test("activateWorkspaceInWindow mirrors slot updates into global activeWorkspaceId", async () => {
    const fixture = await createFixture({
      initialState: {
        activeWorkspaceId: "frontend",
        profiles: [{ id: "default", name: "Default", color: "#fff", workspaceIds: [], workspaceGrid: null }],
        workspaces: [
          {
            id: "frontend",
            name: "Frontend",
            kind: "terminal",
            cwd: "/tmp/frontend",
            profileId: "default",
            panels: [{ id: "p1", title: "Shell", command: "", shell: true, startup: "default" }],
            activePanelId: "p1",
          },
          {
            id: "backend",
            name: "Backend",
            kind: "terminal",
            cwd: "/tmp/backend",
            profileId: "default",
            panels: [{ id: "p2", title: "Shell", command: "", shell: true, startup: "default" }],
            activePanelId: "p2",
          },
        ],
        windowSlots: [
          {
            id: "win-1",
            profileId: "default",
            activeWorkspaceId: "frontend",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: Date.now(),
          },
        ],
      },
    });
    fixtures.push(fixture);

    const payload = await fixture.runtime.activateWorkspaceInWindow("backend", "win-1");

    // Slot updated as before.
    expect(payload.appState.windowSlots?.find((s) => s.id === "win-1")?.activeWorkspaceId).toBe("backend");
    // Global mirrored — guards against the bug where `payload.workspace` (built
    // from sessions.getWorkspace(state.activeWorkspaceId)) stays on the previous
    // workspace and the renderer main pane never visually switches.
    expect(payload.appState.activeWorkspaceId).toBe("backend");
  });

  test("activateProfileInWindow keeps global activeWorkspaceId in sync with the new profile", async () => {
    // activateProfileInWindow writes draft.activeWorkspaceId = firstWorkspaceInNewProfile.
    // normalizeState derives the active profile from that workspace's profileId,
    // so subsequent workspace activations are validated against the correct profile
    // and do not get silently reverted by normalizeState.
    const fixture = await createFixture({
      initialState: {
        activeProfileId: "profile-a",
        activeWorkspaceId: "ws-a1",
        profiles: [
          { id: "profile-a", name: "A", color: "#fff", workspaceIds: [], workspaceGrid: null },
          { id: "profile-b", name: "B", color: "#fff", workspaceIds: [], workspaceGrid: null },
        ],
        workspaces: [
          {
            id: "ws-a1",
            name: "A1",
            kind: "terminal",
            cwd: "/tmp/a1",
            profileId: "profile-a",
            panels: [{ id: "p1", title: "Shell", command: "", shell: true, startup: "default" }],
            activePanelId: "p1",
          },
          {
            id: "ws-b1",
            name: "B1",
            kind: "terminal",
            cwd: "/tmp/b1",
            profileId: "profile-b",
            panels: [{ id: "p2", title: "Shell", command: "", shell: true, startup: "default" }],
            activePanelId: "p2",
          },
          {
            id: "ws-b2",
            name: "B2",
            kind: "terminal",
            cwd: "/tmp/b2",
            profileId: "profile-b",
            panels: [{ id: "p3", title: "Shell", command: "", shell: true, startup: "default" }],
            activePanelId: "p3",
          },
        ],
        windowSlots: [
          {
            id: "win-1",
            profileId: "profile-a",
            activeWorkspaceId: "ws-a1",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: Date.now(),
          },
        ],
      },
    });
    fixtures.push(fixture);

    const payload = await fixture.runtime.activateProfileInWindow("profile-b", "win-1");

    expect(payload.appState.windowSlots?.find((s) => s.id === "win-1")?.profileId).toBe("profile-b");
    expect(payload.appState.windowSlots?.find((s) => s.id === "win-1")?.activeWorkspaceId).toBe("ws-b1");
    expect(payload.appState.activeWorkspaceId).toBe("ws-b1");
  });

  test("activateProfileInWindow spawns PTYs for the new active workspace's default-startup panels", async () => {
    // After profile switch the window shows the new profile's first workspace.
    // Its default-startup panels must already be running by the time the IPC
    // call returns — otherwise the renderer paints empty panes with "0 running"
    // while it waits for the user to interact with each tab.
    const fixture = await createFixture({
      initialState: {
        activeProfileId: "profile-a",
        activeWorkspaceId: "ws-a1",
        profiles: [
          { id: "profile-a", name: "A", color: "#fff", workspaceIds: [], workspaceGrid: null },
          { id: "profile-b", name: "B", color: "#fff", workspaceIds: [], workspaceGrid: null },
        ],
        workspaces: [
          {
            id: "ws-a1",
            name: "A1",
            kind: "terminal",
            cwd: "/tmp/a1",
            profileId: "profile-a",
            panels: [{ id: "p-a1", title: "Shell", command: "", shell: true, startup: "default" }],
            activePanelId: "p-a1",
          },
          {
            id: "ws-b1",
            name: "B1",
            kind: "terminal",
            cwd: "/tmp/b1",
            profileId: "profile-b",
            panels: [
              { id: "p-b1-shell", title: "Shell", command: "", shell: true, startup: "default" },
              { id: "p-b1-claude", title: "Claude", command: "claude", shell: true, startup: "default" },
            ],
            activePanelId: "p-b1-shell",
          },
        ],
        windowSlots: [
          {
            id: "win-1",
            profileId: "profile-a",
            activeWorkspaceId: "ws-a1",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: Date.now(),
          },
        ],
      },
    });
    fixtures.push(fixture);

    const payload = await fixture.runtime.activateProfileInWindow("profile-b", "win-1");

    expect(payload.appState.activeWorkspaceId).toBe("ws-b1");
    expect(fixture.sessionManager.sessions.get("ws-b1:p-b1-shell")?.status).toBe("running");
    const wsSessions = payload.workspace?.sessions || [];
    const running = wsSessions.filter((s: { status: string }) => s.status === "running");
    expect(running).toHaveLength(1);
    await vi.waitFor(() => expect(fixture.sessionManager.sessions.get("ws-b1:p-b1-claude")?.status).toBe("running"));
  });

  test("createWindowSlot spawns PTYs for the new window's first workspace", async () => {
    // Opening a new window for another profile from the sidebar lands the
    // user on that profile's first workspace. Without spawning here the
    // window paints empty panes with "0 running" until the user clicks away
    // and back — the per-window flow has no other trigger that calls
    // ensureSession on the freshly chosen active workspace.
    const fixture = await createFixture({
      initialState: {
        activeProfileId: "profile-a",
        activeWorkspaceId: "ws-a1",
        profiles: [
          { id: "profile-a", name: "A", color: "#fff", workspaceIds: [], workspaceGrid: null },
          { id: "profile-b", name: "B", color: "#fff", workspaceIds: [], workspaceGrid: null },
        ],
        workspaces: [
          {
            id: "ws-a1",
            name: "A1",
            kind: "terminal",
            cwd: "/tmp/a1",
            profileId: "profile-a",
            panels: [{ id: "p-a1", title: "Shell", command: "", shell: true, startup: "default" }],
            activePanelId: "p-a1",
          },
          {
            id: "ws-b1",
            name: "B1",
            kind: "terminal",
            cwd: "/tmp/b1",
            profileId: "profile-b",
            panels: [
              { id: "p-b1-shell", title: "Shell", command: "", shell: true, startup: "default" },
              { id: "p-b1-claude", title: "Claude", command: "claude", shell: true, startup: "default" },
            ],
            activePanelId: "p-b1-shell",
          },
        ],
        windowSlots: [
          {
            id: "win-1",
            profileId: "profile-a",
            activeWorkspaceId: "ws-a1",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: Date.now(),
          },
        ],
      },
    });
    fixtures.push(fixture);

    await fixture.runtime.createWindowSlot("profile-b");

    expect(fixture.sessionManager.sessions.get("ws-b1:p-b1-shell")?.status).toBe("running");
    await vi.waitFor(() => expect(fixture.sessionManager.sessions.get("ws-b1:p-b1-claude")?.status).toBe("running"));
  });

  test("activateWorkspaceInWindow on cross-profile target does not revert activeWorkspaceId", async () => {
    // Activating a workspace in profile A writes draft.activeWorkspaceId = ws-a2;
    // normalizeState then derives the active profile from ws-a2's profileId,
    // so subsequent normalization passes validate activeWorkspaceId against A's
    // workspaces and do not silently revert the click.
    const fixture = await createFixture({
      initialState: {
        activeProfileId: "profile-b",
        activeWorkspaceId: "ws-b1",
        profiles: [
          { id: "profile-a", name: "A", color: "#fff", workspaceIds: [], workspaceGrid: null },
          { id: "profile-b", name: "B", color: "#fff", workspaceIds: [], workspaceGrid: null },
        ],
        workspaces: [
          {
            id: "ws-a1",
            name: "A1",
            kind: "terminal",
            cwd: "/tmp/a1",
            profileId: "profile-a",
            panels: [{ id: "p1", title: "Shell", command: "", shell: true, startup: "default" }],
            activePanelId: "p1",
          },
          {
            id: "ws-a2",
            name: "A2",
            kind: "terminal",
            cwd: "/tmp/a2",
            profileId: "profile-a",
            panels: [{ id: "p2", title: "Shell", command: "", shell: true, startup: "default" }],
            activePanelId: "p2",
          },
          {
            id: "ws-b1",
            name: "B1",
            kind: "terminal",
            cwd: "/tmp/b1",
            profileId: "profile-b",
            panels: [{ id: "p3", title: "Shell", command: "", shell: true, startup: "default" }],
            activePanelId: "p3",
          },
        ],
        windowSlots: [
          {
            id: "win-1",
            profileId: "profile-a",
            activeWorkspaceId: "ws-a1",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: Date.now(),
          },
        ],
      },
    });
    fixtures.push(fixture);

    // Sanity: win-1 slot is on profile A
    const before = fixture.store.getState();
    expect(before.windowSlots?.[0].profileId).toBe("profile-a");

    const payload = await fixture.runtime.activateWorkspaceInWindow("ws-a2", "win-1");

    expect(payload.appState.windowSlots?.find((s) => s.id === "win-1")?.activeWorkspaceId).toBe("ws-a2");
    expect(payload.appState.activeWorkspaceId).toBe("ws-a2");
  });

  test("workspace grid operations without windowId target the first slot (legacy path)", async () => {
    // The grid is viewer-owned: mutations land on the window slot, never on
    // the profile (the profile grid stays a legacy/default seed). Payloads
    // without a windowId (old clients) fall back to the first slot.
    const fixture = await createFixture({
      initialState: {
        activeProfileId: "profile-b",
        activeWorkspaceId: "ws-b1",
        workspaceGrid: null,
        profiles: [
          { id: "profile-a", name: "A", color: "#fff", workspaceIds: [], workspaceGrid: null },
          { id: "profile-b", name: "B", color: "#fff", workspaceIds: [], workspaceGrid: null },
        ],
        workspaces: [
          {
            id: "ws-a1",
            name: "A1",
            kind: "terminal",
            cwd: "/tmp/a1",
            profileId: "profile-a",
            panels: [{ id: "p1", title: "Shell", command: "", shell: true, startup: "default" }],
            activePanelId: "p1",
          },
          {
            id: "ws-b1",
            name: "B1",
            kind: "terminal",
            cwd: "/tmp/b1",
            profileId: "profile-b",
            panels: [{ id: "p2", title: "Shell", command: "", shell: true, startup: "default" }],
            activePanelId: "p2",
          },
          {
            id: "ws-b2",
            name: "B2",
            kind: "terminal",
            cwd: "/tmp/b2",
            profileId: "profile-b",
            panels: [{ id: "p3", title: "Shell", command: "", shell: true, startup: "default" }],
            activePanelId: "p3",
          },
        ],
      },
    });
    fixtures.push(fixture);

    const firstSlotGrid = (payload: Awaited<ReturnType<typeof fixture.runtime.getPayload>>) =>
      payload.appState.windowSlots?.[0]?.workspaceGrid;

    let payload = await fixture.runtime.enableWorkspaceGrid("cols", ["ws-b1", "ws-b2"]);
    expect(firstSlotGrid(payload)).toEqual({
      layout: "cols",
      cellWorkspaceIds: ["ws-b1", "ws-b2"],
    });
    // Profiles stay untouched — the grid is viewer state, not profile state.
    expect(payload.appState.profiles.find((p) => p.id === "profile-a")?.workspaceGrid).toBeNull();
    expect(payload.appState.profiles.find((p) => p.id === "profile-b")?.workspaceGrid).toBeNull();

    payload = await fixture.runtime.setGridCell(1, null);
    expect(firstSlotGrid(payload)).toEqual({
      layout: "cols",
      cellWorkspaceIds: ["ws-b1", null],
    });

    payload = await fixture.runtime.setGridLayout("grid");
    expect(firstSlotGrid(payload)).toEqual({
      layout: "grid",
      cellWorkspaceIds: ["ws-b1", null, null, null],
    });

    await fixture.runtime.setGridCell(2, "ws-b2");
    payload = await fixture.runtime.swapGridCells(0, 2);
    expect(firstSlotGrid(payload)).toEqual({
      layout: "grid",
      cellWorkspaceIds: ["ws-b2", null, "ws-b1", null],
    });

    payload = await fixture.runtime.disableWorkspaceGrid();
    expect(firstSlotGrid(payload)).toBeNull();
  });
});
