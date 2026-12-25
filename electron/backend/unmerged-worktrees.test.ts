import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { AppState } from "../shared/types/state.js";
import { GitManager } from "./git-manager.js";
import { createUnmergedWorktrees } from "./unmerged-worktrees.js";

function run(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function identity(repo: string) {
  run(repo, "config", "user.name", "Test");
  run(repo, "config", "user.email", "test@example.invalid");
  run(repo, "config", "commit.gpgsign", "false");
}
function commit(cwd: string, name: string, value: string) {
  writeFileSync(path.join(cwd, name), value);
  run(cwd, "add", "--", name);
  run(cwd, "commit", "-qm", value);
}

interface TestWorkspace {
  id: string;
  cwd: string;
  profileId?: string;
  kind?: string;
  gitRoots?: string[];
  review?: { pullRequest: object | null };
}

describe("unmerged worktrees against local Git", () => {
  let parent: string, root: string;
  let workspaces: TestWorkspace[];
  let profileId: string;
  let clock: number;

  const service = (options: { git?: GitManager; waitMs?: number } = {}) =>
    createUnmergedWorktrees({
      git: options.git || new GitManager(),
      getState: () => ({ workspaces }) as unknown as AppState,
      resolveProfileId: (windowId) => (windowId === "win" ? profileId : null),
      now: () => clock,
      waitMs: options.waitMs ?? 60_000,
    });
  const rows = async () => (await service().read("win")).rows;
  const byBranch = async () => Object.fromEntries((await rows()).map((row) => [row.branch, row]));

  /** A linked worktree inside the main checkout, where the app puts them. */
  function worktree(branch: string, files: string[] = []) {
    const dir = path.join(root, ".strideterm", "tree", branch);
    run(root, "worktree", "add", "-q", "-b", branch, dir);
    for (const file of files) commit(dir, file, `${branch} ${file}`);
    return dir;
  }

  beforeEach(() => {
    parent = realpathSync(mkdtempSync(path.join(os.tmpdir(), "stride unmerged ")));
    const origin = path.join(parent, "origin.git");
    const seed = path.join(parent, "seed");
    run(parent, "init", "-q", "-b", "main", seed);
    identity(seed);
    commit(seed, ".gitignore", ".strideterm/\n");
    run(parent, "clone", "-q", "--bare", seed, origin);
    root = path.join(parent, "repo");
    run(parent, "clone", "-q", origin, root);
    identity(root);
    workspaces = [{ id: "parent", cwd: root }];
    profileId = "default";
    clock = 1_000;
  });
  afterEach(() => rmSync(parent, { recursive: true, force: true }));

  test("lists unmerged commits and uncommitted changes, and leaves a fresh worktree out", async () => {
    const work = worktree("feature/work", ["a", "b"]);
    const dirty = worktree("dirty");
    worktree("fresh");
    writeFileSync(path.join(dirty, "untracked"), "x");
    run(dirty, "mv", ".gitignore", "ignore-renamed");
    writeFileSync(path.join(dirty, ".gitignore"), ".strideterm/\n");
    workspaces.push({ id: "work", cwd: work });

    const result = await service().read("win");
    expect(result).toMatchObject({ pending: false, failed: 0, checkedAt: 1_000 });
    const found = Object.fromEntries(result.rows.map((row) => [row.branch, row]));
    expect(Object.keys(found).sort()).toEqual(["dirty", "feature/work"]);
    expect(found["feature/work"]).toMatchObject({
      workspaceId: "work",
      ownerWorkspaceId: "parent",
      repository: "repo",
      baseBranch: "main",
      commits: 2,
      dirtyCount: 0,
    });
    expect(found["feature/work"].lastActivityMs).toBeGreaterThan(0);
    expect(found["feature/work"].id).not.toContain(path.sep);
    // A rename, the recreated file and the untracked one; the workspace-less checkout opens nothing of its own.
    expect(found.dirty).toMatchObject({ workspaceId: "", ownerWorkspaceId: "parent", commits: 0, dirtyCount: 3 });
  });

  test("work ff-merged into the local default branch counts as merged before it is pushed", async () => {
    worktree("done", ["a"]);
    run(root, "merge", "-q", "--ff-only", "done");
    expect(await rows()).toEqual([]);
  });

  test("work merged on the remote counts as merged before the local branch follows", async () => {
    worktree("done", ["a"]);
    run(root, "push", "-q", "origin", "done:main");
    run(root, "fetch", "-q", "origin");
    expect(await rows()).toEqual([]);
  });

  test("a squash merge leaves nothing to show", async () => {
    worktree("squashed", ["a", "b"]);
    run(root, "merge", "-q", "--squash", "squashed");
    run(root, "commit", "-qm", "squashed");
    commit(root, "later", "later");
    expect(await rows()).toEqual([]);
  });

  test("a conflicting branch stays", async () => {
    worktree("conflict", ["same"]);
    commit(root, "same", "other");
    expect((await byBranch()).conflict.commits).toBe(1);
  });

  test("shows every branch of a stack, each with its own commit count", async () => {
    worktree("lower", ["a"]);
    const upper = path.join(root, ".strideterm", "tree", "upper");
    run(root, "worktree", "add", "-q", "-b", "upper", upper, "lower");
    commit(upper, "b", "upper b");
    const found = await byBranch();
    expect(found.lower).toMatchObject({ commits: 1 });
    expect(found.upper).toMatchObject({ commits: 2 });
  });

  test("leaves out another profile's checkouts and pull request reviews", async () => {
    const other = worktree("other", ["a"]);
    const review = worktree("review", ["b"]);
    worktree("orphan", ["c"]);
    workspaces.push(
      { id: "theirs", cwd: other, profileId: "p2" },
      { id: "pr", cwd: review, review: { pullRequest: {} } },
    );
    expect(Object.keys(await byBranch())).toEqual(["orphan"]);
  });

  test("a repository reached only through a review workspace shows no checkout without one", async () => {
    const mine = worktree("mine", ["a"]);
    worktree("orphan", ["b"]);
    workspaces = [{ id: "reviewer", cwd: mine, review: { pullRequest: null } }];
    expect((await rows()).map((row) => [row.branch, row.workspaceId])).toEqual([["mine", "reviewer"]]);
  });

  test("a workspace in a subfolder or listing the repository as a git root opens the row", async () => {
    const sub = worktree("sub", ["a"]);
    const listed = worktree("listed", ["b"]);
    mkdirSync(path.join(sub, "dir"));
    workspaces = [
      { id: "multi", cwd: parent, gitRoots: [root] },
      { id: "nested", cwd: path.join(sub, "dir") },
      { id: "root-of-listed", cwd: listed },
    ];
    const found = await byBranch();
    expect(found.sub.workspaceId).toBe("nested");
    expect(found.listed.workspaceId).toBe("root-of-listed");
  });

  // Creating a directory symlink needs a privilege on Windows.
  test.skipIf(process.platform === "win32")("matches a workspace opened through a symlink", async () => {
    const link = path.join(parent, "link");
    symlinkSync(worktree("linked", ["a"]), link);
    workspaces.push({ id: "via-link", cwd: link });
    expect((await byBranch()).linked.workspaceId).toBe("via-link");
  });

  test("folders outside Git are not counted as failures; a broken checkout is", async () => {
    const plain = path.join(parent, "plain");
    mkdirSync(plain);
    const broken = path.join(parent, "broken");
    mkdirSync(path.join(broken, ".git"), { recursive: true });
    worktree("work", ["a"]);
    workspaces.push({ id: "plain", cwd: plain }, { id: "gone", cwd: path.join(parent, "gone") });
    expect((await service().read("win")).failed).toBe(0);
    workspaces.push({ id: "broken", cwd: broken });
    const result = await service().read("win");
    expect(result.failed).toBe(1);
    expect(result.rows).toHaveLength(1);
  });

  test("answers pending while the check runs, then with the result, reused for a while", async () => {
    worktree("work", ["a"]);
    const git = new GitManager();
    const exec = git.execGit.bind(git);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let commands = 0;
    git.execGit = async (cwd, args, opts) => {
      commands++;
      await gate;
      return exec(cwd, args, opts);
    };
    const checker = service({ git, waitMs: 10 });
    const first = await checker.read("win");
    expect(first).toEqual({ rows: [], checkedAt: null, pending: true, failed: 0 });
    expect((await checker.read("win")).pending).toBe(true);
    release();
    let done = await checker.read("win");
    while (done.pending) done = await checker.read("win");
    expect(done.rows.map((row) => row.branch)).toEqual(["work"]);

    const after = commands;
    clock += 29_000;
    expect((await checker.read("win")).checkedAt).toBe(1_000);
    expect(commands).toBe(after);
    clock += 1_000;
    let next = await checker.read("win");
    while (next.pending) next = await checker.read("win");
    expect(next.checkedAt).toBe(31_000);
    expect(commands).toBeGreaterThan(after);
  });

  test("does not return workspaces that left the profile after they were read", async () => {
    const mine = worktree("mine", ["a"]);
    const moved = worktree("moved", ["b"]);
    const deleted = worktree("deleted", ["c"]);
    workspaces.push({ id: "m", cwd: mine }, { id: "v", cwd: moved }, { id: "d", cwd: deleted });
    const checker = service();
    expect((await checker.read("win")).rows).toHaveLength(3);
    workspaces = [workspaces[0], workspaces[1], { ...workspaces[2], profileId: "p2" }];
    expect((await checker.read("win")).rows.map((row) => [row.branch, row.workspaceId]).sort()).toEqual([
      ["deleted", ""],
      ["mine", "m"],
    ]);
    workspaces = [{ ...workspaces[0], profileId: "p2" }];
    expect((await checker.read("win")).rows).toEqual([]);
  });

  test("rejects an unknown window and a window that changed profile during the check", async () => {
    worktree("work", ["a"]);
    await expect(service().read("nope")).rejects.toThrow("window");
    const git = new GitManager();
    const exec = git.execGit.bind(git);
    git.execGit = async (cwd, args, opts) => {
      profileId = "p2";
      return exec(cwd, args, opts);
    };
    await expect(service({ git }).read("win")).rejects.toThrow("profile changed");
  });
});
