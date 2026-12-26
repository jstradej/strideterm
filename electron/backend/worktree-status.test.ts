import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GitManager } from "./git-manager.js";
import { readWorktreeStatuses } from "./worktree-status.js";

function run(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function commit(cwd: string, name: string) {
  writeFileSync(path.join(cwd, name), name);
  run(cwd, "add", "--", name);
  run(cwd, "commit", "-qm", name);
  return run(cwd, "rev-parse", "HEAD");
}

describe("worktree status against local Git", () => {
  let parent: string, root: string;
  let git: GitManager;
  beforeEach(() => {
    parent = mkdtempSync(path.join(os.tmpdir(), "stride status "));
    root = path.join(parent, "repo");
    run(parent, "init", "-b", "main", root);
    run(root, "config", "user.name", "Test");
    run(root, "config", "user.email", "test@example.invalid");
    run(root, "config", "commit.gpgsign", "false");
    commit(root, "baseline");
    git = new GitManager();
  });
  afterEach(() => {
    rmSync(parent, { recursive: true, force: true });
  });

  function add(branch: string, ...options: string[]) {
    const dir = path.join(parent, branch);
    run(root, ...options, "worktree", "add", "-b", branch, dir);
    return dir;
  }
  function addOrigin() {
    const origin = path.join(parent, "origin.git");
    run(parent, "init", "--bare", "-b", "main", origin);
    run(root, "remote", "add", "origin", origin);
    run(root, "push", "-qu", "origin", "main");
    run(root, "remote", "set-head", "origin", "main");
  }
  const read = async () => {
    const report = await readWorktreeStatuses(git, root);
    return { ...report, byBranch: Object.fromEntries(report.rows.map((row) => [row.branch, row])) };
  };
  const cherryCalls = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.filter((call) => (call[1] as string[])[0] === "cherry").length;

  test("tells merged, empty and unmerged branches apart", async () => {
    add("untouched");
    const forwarded = add("forwarded");
    commit(add("merged"), "merged-work");
    run(root, "merge", "-q", "--ff-only", "merged");
    commit(add("open"), "open-work");
    commit(root, "later");
    run(forwarded, "merge", "-q", "--ff-only", "main");

    const { targetBranch, byBranch } = await read();

    expect(targetBranch).toBe("main");
    expect(byBranch.untouched).toMatchObject({ state: "empty", ahead: 0, behind: 2 });
    expect(byBranch.forwarded).toMatchObject({ state: "empty", ahead: 0, behind: 0 });
    expect(byBranch.merged).toMatchObject({ state: "merged", ahead: 0, behind: 1, inLocalTarget: true });
    expect(byBranch.open).toMatchObject({ state: "unmerged", ahead: 1, behind: 1 });
    expect(byBranch.open.lastCommitAt).toBe(Number(run(root, "log", "-1", "--format=%ct", "open")) * 1000);
  });

  test("recognises cherry-picked work once and counts only what is missing", async () => {
    const picked = add("picked");
    const first = commit(picked, "first");
    const second = commit(picked, "second");
    const partial = add("partial");
    run(partial, "merge", "-q", "--ff-only", "picked");
    commit(partial, "third");
    commit(root, "diverge");
    run(root, "cherry-pick", first, second);
    const spy = vi.spyOn(git, "execGit");

    const { byBranch } = await read();
    expect(byBranch.picked).toMatchObject({ state: "integrated", ahead: 2 });
    expect(byBranch.partial).toMatchObject({ state: "unmerged", ahead: 1 });
    const calls = cherryCalls(spy);
    expect(calls).toBeGreaterThan(0);

    expect((await read()).byBranch).toEqual(byBranch);
    expect(cherryCalls(spy)).toBe(calls);
  });

  test("counts the main checkout's uncommitted files, which has no row", async () => {
    writeFileSync(path.join(root, "one"), "1");
    writeFileSync(path.join(root, "two"), "2");
    expect(await read()).toMatchObject({ mainDirtyCount: 2, rows: [] });
  });

  test("judges a branch with only a merge commit ahead by what that commit adds", async () => {
    const side = add("side");
    const changed = add("changed");
    commit(root, "main-work");
    run(side, "merge", "-q", "--no-ff", "-m", "merge main", "main");
    run(changed, "merge", "-q", "--no-ff", "--no-commit", "main");
    commit(changed, "made-while-merging");

    const { byBranch } = await read();

    expect(byBranch.side).toMatchObject({ state: "integrated", ahead: 1 });
    expect(byBranch.changed).toMatchObject({ state: "unmerged", ahead: 1 });
  });

  test("recognises a squash merge by content, until the target changes the same lines", async () => {
    const squashed = add("squashed");
    commit(squashed, "one");
    commit(squashed, "two");
    run(root, "merge", "-q", "--squash", "squashed");
    run(root, "commit", "-qm", "squashed");

    expect((await read()).byBranch.squashed).toMatchObject({ state: "integrated", ahead: 2 });

    writeFileSync(path.join(root, "one"), "changed later");
    run(root, "commit", "-qam", "changed later");

    expect((await read()).byBranch.squashed.state).toBe("unmerged");
  });

  test("never lets the merge checks fetch from the network", async () => {
    commit(add("open"), "open-work");
    commit(root, "later");
    const spy = vi.spyOn(git, "execGit");

    await read();

    const checks = spy.mock.calls.filter(([, args]) => args[0] === "cherry" || args[0] === "merge-tree");
    expect(checks.map(([, args]) => args[0]).sort()).toEqual(["cherry", "merge-tree"]);
    for (const [, , options] of checks) expect(options?.extraEnv).toEqual({ GIT_NO_LAZY_FETCH: "1" });
  });

  test("counts a branch merged only in the remote-tracking target", async () => {
    addOrigin();
    commit(add("remote-only"), "remote-work");
    run(root, "push", "-q", "origin", "remote-only:main");
    add("fresh");

    const { byBranch } = await read();

    expect(byBranch["remote-only"]).toMatchObject({ state: "merged", ahead: 0, inLocalTarget: false });
    expect(byBranch.fresh.state).toBe("empty");
  });

  test("targets the remote's default branch, not the main checkout or a backup at the same commit", async () => {
    addOrigin();
    commit(add("feature"), "feature-work");
    run(root, "branch", "backup", "feature");
    run(root, "switch", "-qc", "elsewhere");
    run(root, "worktree", "add", "-q", path.join(parent, "main-copy"), "main");

    const { targetBranch, rows } = await read();

    expect(targetBranch).toBe("main");
    expect(rows).toMatchObject([
      { branch: "feature", state: "unmerged", ahead: 1 },
      { branch: "main", state: "unknown", reason: "target", dirtyCount: 0 },
    ]);
  });

  test("keeps the remote default without a local branch, and offers no fast-forward to it", async () => {
    addOrigin();
    run(root, "switch", "-qc", "trunk");
    run(root, "branch", "-qD", "main");
    add("fresh");
    commit(add("open"), "open-work");

    const { targetBranch, byBranch } = await read();

    expect(targetBranch).toBe("main");
    expect(byBranch.fresh.state).toBe("empty");
    expect(byBranch.open).toMatchObject({ state: "unmerged", behind: 0, fastForward: false });
  });

  test("prefers main, master or develop to a feature branch in the main checkout", async () => {
    commit(add("open"), "open-work");
    run(root, "switch", "-qc", "elsewhere");
    run(root, "merge", "-q", "--ff-only", "open");

    const { targetBranch, byBranch } = await read();

    expect(targetBranch).toBe("main");
    expect(byBranch.open.state).toBe("unmerged");
  });

  test("does not take a cherry-picked branch for integrated when a merge commit adds something", async () => {
    const clean = add("clean-merge");
    const evil = add("evil-merge");
    const picks = [commit(clean, "clean-pick"), commit(evil, "evil-pick")];
    commit(root, "main-work");
    run(clean, "merge", "-q", "--no-ff", "-m", "merge main", "main");
    run(evil, "merge", "-q", "--no-ff", "--no-commit", "main");
    commit(evil, "evil");
    run(root, "cherry-pick", ...picks);
    for (const branch of ["clean-merge", "evil-merge"]) expect(run(root, "cherry", "main", branch)).toMatch(/^- \w+$/);

    const { byBranch } = await read();

    expect(byBranch["clean-merge"].state).toBe("integrated");
    expect(byBranch["evil-merge"].state).toBe("unmerged");
  });

  test("does not trust the patches under an octopus merge, whose changes git does not show", async () => {
    const octopus = add("octopus");
    for (const side of ["one", "two"]) {
      run(root, "switch", "-qc", side, "main");
      commit(root, side);
      run(root, "switch", "-q", "main");
    }
    const picked = commit(octopus, "picked");
    commit(root, "main-work");
    run(root, "cherry-pick", picked);
    run(root, "merge", "-q", "--no-ff", "-m", "one", "one");
    run(root, "merge", "-q", "--no-ff", "-m", "two", "two");
    run(octopus, "merge", "-q", "--no-ff", "--no-commit", "one", "two");
    commit(octopus, "evil");
    expect(run(root, "cherry", "main", "octopus")).toMatch(/^- \w+$/);
    // Git 2.56 prints its "Skipping remerge-diff" warning to stdout; the check must not rest on that.
    const real = git.execGit.bind(git);
    vi.spyOn(git, "execGit").mockImplementation(async (cwd, args, options) => {
      const result = await real(cwd, args, options);
      return { ...result, stdout: result.stdout.replace(/^diff: warning: .*$/m, "") };
    });

    expect((await read()).byBranch.octopus.state).toBe("unmerged");
  });

  test("leaves a picked branch to the content check while its merge commits cannot be read", async () => {
    const picked = add("picked");
    const first = commit(picked, "first");
    commit(root, "diverge");
    run(root, "cherry-pick", first);
    // Only `git cherry` still recognises it: merging the branch would now conflict.
    writeFileSync(path.join(root, "first"), "changed after the cherry-pick");
    run(root, "commit", "-qam", "changed later");
    const real = git.execGit.bind(git);
    const spy = vi.spyOn(git, "execGit").mockImplementation(async (cwd, args, options) => {
      if (args.includes("--remerge-diff")) throw new Error("unrecognized argument");
      return real(cwd, args, options);
    });

    expect((await read()).byBranch.picked.state).toBe("unknown");
    spy.mockRestore();
    expect((await read()).byBranch.picked.state).toBe("integrated");
  });

  test("does not call a branch merged whose own commits were undone", async () => {
    const undone = add("undone");
    commit(undone, "wip");
    run(undone, "reset", "-q", "--hard", "HEAD~1");
    commit(root, "later");

    expect((await read()).byBranch.undone).toMatchObject({ state: "unknown", reason: "undone" });
  });

  test("does not count an own commit git cannot resolve as one that reached the target", async () => {
    add("gone");
    commit(root, "later");
    const real = git.execGit.bind(git);
    vi.spyOn(git, "execGit").mockImplementation(async (cwd, args, options) => {
      const result = await real(cwd, args, options);
      return args[0] === "reflog" ? { ...result, stdout: `${"1".repeat(40)} commit: lost\n${result.stdout}` } : result;
    });

    expect((await read()).byBranch.gone.state).toBe("unknown");
  });

  // Rule of thumb, not a wish: once main's first-parent history runs through another branch, an untouched worktree
  // created from the old tip can no longer be told from one holding work made elsewhere.
  test("keeps saying empty for an untouched worktree once a branch that merged main is integrated", async () => {
    const work = add("work");
    commit(work, "work");
    commit(root, "main-work");
    add("fresh");
    run(work, "merge", "-q", "--no-ff", "-m", "merge main", "main");
    run(root, "merge", "-q", "--ff-only", "work");

    const { byBranch } = await read();

    expect(byBranch.fresh.state).toBe("empty");
    expect(byBranch.work.state).toBe("merged");
  });

  test("follows own commits through a rebase, a pull --rebase and an amend", async () => {
    addOrigin();
    const rebased = add("rebased");
    commit(rebased, "rebased-work");
    const pulled = add("pulled");
    commit(pulled, "pulled-work");
    run(pulled, "branch", "-q", "--set-upstream-to=origin/main");
    const amended = add("amended");
    commit(amended, "amended-work");
    run(amended, "commit", "-q", "--amend", "-m", "amended again");
    const untouched = add("untouched");
    commit(root, "later");
    run(root, "push", "-q", "origin", "main");
    run(rebased, "rebase", "-q", "main");
    run(pulled, "pull", "-q", "--rebase");
    run(untouched, "rebase", "-q", "main");
    for (const branch of ["rebased", "pulled", "amended"]) run(root, "merge", "-q", "--no-ff", "-m", branch, branch);

    const { byBranch } = await read();

    expect(byBranch.rebased.state).toBe("merged");
    expect(byBranch.pulled.state).toBe("merged");
    expect(byBranch.amended.state).toBe("merged");
    expect(byBranch.untouched.state).toBe("empty");
  });

  test("says neither merged nor empty for a branch holding only commits made elsewhere", async () => {
    addOrigin();
    run(root, "switch", "-qc", "colleague");
    commit(root, "colleague-work");
    run(root, "push", "-q", "origin", "colleague");
    run(root, "switch", "-q", "main");
    run(root, "worktree", "add", "-q", "-b", "theirs", path.join(parent, "theirs"), "origin/colleague");
    run(root, "merge", "-q", "--no-ff", "-m", "merge colleague", "origin/colleague");
    // Started from work that was already merged: just as little its own.
    run(root, "worktree", "add", "-q", "-b", "later", path.join(parent, "later"), "colleague");

    const { byBranch } = await read();

    for (const branch of ["theirs", "later"])
      expect(byBranch[branch]).toMatchObject({ state: "unknown", reason: "no-own-commits" });
  });

  test("reports unknown without a reflog, on a detached worktree and without a target", async () => {
    add("no-reflog", "-c", "core.logAllRefUpdates=false");
    run(root, "worktree", "add", "--detach", path.join(parent, "detached"));
    add("ok");

    const { byBranch } = await read();
    expect(byBranch["no-reflog"]).toMatchObject({ state: "unknown", reason: "no-history" });
    expect(byBranch[""]).toMatchObject({
      state: "unknown",
      reason: "detached",
      lastCommitAt: null,
      head: run(root, "rev-parse", "HEAD"),
    });
    expect(byBranch.ok.state).toBe("empty");

    run(root, "checkout", "-q", "--detach");
    // Without main, master, develop or a branch in the main checkout there is nothing to compare with.
    run(root, "branch", "-qm", "main", "elsewhere");
    const detached = await read();
    expect(detached.targetBranch).toBe("");
    expect(detached.rows.map((row) => row.state)).toEqual(["unknown", "unknown", "unknown"]);
  });

  test("falls back to rev-list on older Git and keeps a failing row to itself", async () => {
    commit(add("broken"), "broken-work");
    commit(add("open"), "open-work");
    commit(root, "later");
    commit(root, "even-later");
    const real = git.execGit.bind(git);
    const broken = run(root, "rev-parse", "broken");
    vi.spyOn(git, "execGit").mockImplementation(async (cwd, args, options) => {
      if (args[1]?.includes("ahead-behind")) throw new Error("unknown field name: ahead-behind");
      if (args[0] === "cherry" && args[2] === broken) throw new Error("boom");
      return real(cwd, args, options);
    });

    const { byBranch } = await read();

    expect(byBranch.broken.state).toBe("unknown");
    expect(byBranch.open).toMatchObject({ state: "unmerged", ahead: 1, behind: 2 });
  });

  test("counts uncommitted files per worktree as the snapshot does, detached and without a target too", async () => {
    const dirty = add("dirty");
    writeFileSync(path.join(dirty, "baseline"), "staged");
    run(dirty, "add", "baseline");
    writeFileSync(path.join(dirty, "baseline"), "and modified");
    mkdirSync(path.join(dirty, "new"));
    writeFileSync(path.join(dirty, "new", "one"), "1");
    writeFileSync(path.join(dirty, "new", "two"), "2");
    const detached = path.join(parent, "loose");
    run(root, "worktree", "add", "--detach", detached);
    writeFileSync(path.join(detached, "scratch"), "x");
    add("clean");
    const gone = add("gone");
    rmSync(gone, { recursive: true, force: true });
    const spy = vi.spyOn(git, "execGit");

    const { byBranch } = await read();
    expect(byBranch.dirty.dirtyCount).toBe(3);
    expect(byBranch[""].dirtyCount).toBe(1);
    expect(byBranch.clean.dirtyCount).toBe(0);
    expect(byBranch.gone.dirtyCount).toBeNull();
    const statusReads = spy.mock.calls.filter((call) => call[1].includes("status"));
    // The three worktrees that exist, and the main checkout.
    expect(statusReads).toHaveLength(4);
    for (const [, args, options] of statusReads) {
      expect(args[0]).toBe("--no-optional-locks");
      expect(options).toEqual({ timeoutMs: 15_000 });
    }

    run(root, "checkout", "-q", "--detach");
    run(root, "branch", "-qm", "main", "elsewhere");
    expect((await read()).byBranch.dirty).toMatchObject({ state: "unknown", dirtyCount: 3 });
  });

  test("keeps the merge state of a worktree whose status read fails, and the other counts", async () => {
    const broken = add("broken");
    commit(broken, "broken-work");
    add("clean");
    const real = git.execGit.bind(git);
    vi.spyOn(git, "execGit").mockImplementation(async (cwd, args, options) => {
      if (args.includes("status") && path.basename(cwd) === "broken") throw new Error("timed out");
      return real(cwd, args, options);
    });

    const { byBranch } = await read();

    expect(byBranch.broken).toMatchObject({ state: "unmerged", ahead: 1, dirtyCount: null, fastForward: true });
    expect(byBranch.clean).toMatchObject({ state: "empty", dirtyCount: 0, fastForward: false });
  });

  test("offers a fast-forward by the local target even when behind is counted from origin", async () => {
    addOrigin();
    commit(root, "upstream-only");
    run(root, "push", "-q", "origin", "main");
    commit(add("feature"), "feature-work");
    run(root, "reset", "-q", "--hard", "HEAD~1");

    expect((await read()).byBranch.feature).toMatchObject({ state: "unmerged", fastForward: true });

    commit(root, "local-only");
    expect((await read()).byBranch.feature).toMatchObject({
      state: "unmerged",
      ahead: 1,
      behind: 0,
      fastForward: false,
    });
  });
});
