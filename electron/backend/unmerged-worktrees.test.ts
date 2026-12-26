import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AppState } from "../shared/types/state.js";
import { GitManager } from "./git-manager.js";
import { createUnmergedWorktrees } from "./unmerged-worktrees.js";
import { readWorktreeStatuses } from "./worktree-status.js";

function run(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function identity(repo: string) {
  run(repo, "config", "user.name", "Test");
  run(repo, "config", "user.email", "test@example.invalid");
  run(repo, "config", "commit.gpgsign", "false");
  // A commit starts maintenance in the background, and a clone of this folder can trip over its short-lived lock file.
  run(repo, "config", "maintenance.auto", "false");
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

  test("lists work on a detached HEAD, but gives its workspace no branch status", async () => {
    const dir = worktree("moved");
    run(dir, "checkout", "-q", "--detach");
    commit(dir, "loose", "loose work");
    const other = worktree("clean");
    run(other, "checkout", "-q", "--detach");
    workspaces.push({ id: "loose", cwd: dir });
    const result = await service().read("win");
    expect(result.failed).toBe(0);
    expect(result.rows).toMatchObject([
      { workspaceId: "loose", branch: `detached ${run(dir, "rev-parse", "--short=7", "HEAD").trim()}`, commits: 1 },
    ]);
    expect(result.statuses?.map((status) => status.workspaceId)).not.toContain("loose");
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

  test("gives every workspace's checkout the state Git > Worktrees gives it", async () => {
    const picked = worktree("picked", ["p"]);
    const squashed = worktree("squashed", ["s1", "s2"]);
    const merged = worktree("merged", ["m"]);
    const open = worktree("open", ["o1", "o2"]);
    const empty = worktree("empty");
    run(root, "merge", "-q", "--ff-only", "merged");
    run(root, "cherry-pick", "picked");
    // Only `git cherry` still recognises it: merging the branch would now conflict.
    commit(root, "p", "changed after the cherry-pick");
    run(root, "merge", "-q", "--squash", "squashed");
    run(root, "commit", "-qm", "squash");
    writeFileSync(path.join(empty, "untracked"), "x");
    for (const [id, cwd] of Object.entries({ picked, squashed, merged, open, empty })) workspaces.push({ id, cwd });

    const result = await service().read("win");
    const statuses = Object.fromEntries(result.statuses!.map((status) => [status.workspaceId, status]));

    expect(statuses).toMatchObject({
      picked: { state: "integrated", commits: 0, dirtyCount: 0, baseBranch: "main", branch: "picked", linked: true },
      squashed: { state: "integrated", commits: 0 },
      merged: { state: "merged", commits: 0 },
      open: { state: "unmerged", commits: 2 },
      empty: { state: "empty", commits: 0, dirtyCount: 1 },
    });
    // The main checkout sits on the default branch, so it has nothing to report.
    expect(statuses.parent).toBeUndefined();
    // Integrated work is no longer listed; uncommitted files still are.
    expect(result.rows.map((row) => [row.branch, row.commits]).sort()).toEqual([
      ["empty", 0],
      ["open", 2],
    ]);
    const tab = await readWorktreeStatuses(new GitManager(), root);
    expect(Object.fromEntries(tab.rows.map((row) => [row.branch, row.state]))).toEqual(
      Object.fromEntries(Object.values(statuses).map((status) => [status.branch, status.state])),
    );
  });

  test("counts commits as Git > Worktrees does: no merge commits and nothing already picked", async () => {
    const dir = worktree("feature", ["picked", "open"]);
    commit(root, "elsewhere", "elsewhere");
    const picked = run(dir, "rev-parse", "HEAD~1");
    run(dir, "merge", "-q", "--no-ff", "-m", "merge main", "main");
    run(root, "cherry-pick", picked);

    const [row] = (await readWorktreeStatuses(new GitManager(), root)).rows;
    expect(row).toMatchObject({ state: "unmerged", ahead: 1 });
    expect((await byBranch()).feature.commits).toBe(row.ahead);
  });

  test.each([
    ["main", "main"],
    ["trunk", "trunk-work"],
  ])("compares with the same branch as Git > Worktrees without origin/HEAD (%s)", async (base, checkedOut) => {
    run(root, "remote", "remove", "origin");
    if (base !== "main") run(root, "branch", "-qm", "main", checkedOut);
    const work = worktree("work", ["a"]);
    // The main checkout sits on a branch that already has the work.
    if (base === "main") {
      run(root, "switch", "-qc", "elsewhere");
      run(root, "merge", "-q", "--ff-only", "work");
    }
    workspaces.push({ id: "work", cwd: work });

    const result = await service().read("win");
    const tab = await readWorktreeStatuses(new GitManager(), root);
    const status = result.statuses!.find((item) => item.workspaceId === "work");

    const expected = base === "main" ? "main" : checkedOut;
    expect(tab.targetBranch).toBe(expected);
    expect(status).toMatchObject({ baseBranch: expected, state: "unmerged" });
    expect(tab.rows.find((row) => row.branch === "work")!.state).toBe("unmerged");
  });

  test("names the newest five commits, each subject cut at 200 characters", async () => {
    const dir = worktree("long", ["1", "2", "3", "4", "5", "6"]);
    commit(dir, "7", "x".repeat(250));

    const found = (await byBranch()).long;

    expect(found.commits).toBe(7);
    expect(found.latestCommits).toEqual(["x".repeat(200), "long 6", "long 5", "long 4", "long 3"]);
  });

  test("names only counted commits: no merge commits and nothing already picked", async () => {
    const dir = worktree("feature", ["picked", "open"]);
    commit(root, "elsewhere", "elsewhere");
    const picked = run(dir, "rev-parse", "HEAD~1");
    run(dir, "merge", "-q", "--no-ff", "-m", "merge main", "main");
    run(root, "cherry-pick", picked);

    const found = (await byBranch()).feature;

    expect(found.commits).toBe(1);
    expect(found.latestCommits).toEqual(["feature open"]);
  });

  test("keeps the row when its commit subjects cannot be read", async () => {
    worktree("work", ["a"]);
    const git = new GitManager();
    const execGit = git.execGit.bind(git);
    vi.spyOn(git, "execGit").mockImplementation((cwd, args, options) =>
      args[0] === "log" && args.includes("--format=%s")
        ? Promise.reject(new Error("no log"))
        : execGit(cwd, args, options),
    );

    const result = await service({ git }).read("win");

    expect(result.failed).toBe(0);
    expect(result.rows[0]).toMatchObject({ branch: "work", commits: 1 });
    expect(result.rows[0]).not.toHaveProperty("latestCommits");
  });

  test("a row with uncommitted changes only has no commit list", async () => {
    writeFileSync(path.join(worktree("dirty"), "untracked"), "x");

    expect((await byBranch()).dirty).not.toHaveProperty("latestCommits");
  });

  test("marks the main checkout on a feature branch as not linked", async () => {
    run(root, "switch", "-qc", "feature");
    commit(root, "f", "f");
    expect((await service().read("win")).statuses).toMatchObject([
      { workspaceId: "parent", state: "unmerged", commits: 1, linked: false },
    ]);
  });

  test("never gives a status to another profile's workspace, also one moved after the read", async () => {
    const mine = worktree("mine", ["a"]);
    const theirs = worktree("theirs", ["b"]);
    workspaces.push(
      { id: "m", cwd: mine },
      { id: "t", cwd: theirs, profileId: "p2" },
      { id: "shared", cwd: mine, profileId: "p2" },
    );
    const checker = service();
    const ids = async () => (await checker.read("win")).statuses!.map((status) => status.workspaceId);
    expect(await ids()).toEqual(["m"]);
    workspaces = workspaces.map((ws) => (ws.id === "m" ? { ...ws, profileId: "p2" } : ws));
    expect(await ids()).toEqual([]);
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
