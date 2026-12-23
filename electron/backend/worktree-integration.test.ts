import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { GitManager } from "./git-manager.js";
import { planWorktrees } from "./worktree-integration.js";
import { gitWorktreeIntegrateSchema } from "./ipc-schemas.js";

function run(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function commit(cwd: string, name: string, value: string) {
  writeFileSync(path.join(cwd, name), value);
  run(cwd, "add", "--", name);
  run(cwd, "commit", "-qm", value);
  return run(cwd, "rev-parse", "HEAD");
}

describe("worktree integration against local Git", () => {
  let parent: string, root: string, one: string, two: string, base: string, first: string, second: string;
  let git: GitManager;
  beforeEach(() => {
    parent = mkdtempSync(path.join(os.tmpdir(), "stride worktrees "));
    root = path.join(parent, "repo");
    one = path.join(parent, "první větev");
    two = path.join(parent, "two");
    run(parent, "init", "-b", "main", root);
    run(root, "config", "user.name", "Test");
    run(root, "config", "user.email", "test@example.invalid");
    run(root, "config", "commit.gpgsign", "false");
    base = commit(root, "shared file", "baseline");
    run(root, "worktree", "add", "-b", "topic/one", one);
    first = commit(one, "shared file", "first");
    run(root, "worktree", "add", "-b", "two", two, first);
    second = commit(two, "two.txt", "second");
    git = new GitManager();
  });
  afterEach(() => {
    rmSync(parent, { recursive: true, force: true });
  });
  function integrate() {
    return git.integrateBranches(
      { id: "ws", cwd: root },
      {
        workspaceId: "ws",
        targetBranch: "main",
        targetHead: base,
        sources: [
          { branch: "topic/one", head: first },
          { branch: "two", head: second },
        ],
      },
    );
  }
  test("finds overlaps and advances only the chosen local branch along a chain", async () => {
    const plan = await planWorktrees(git, one);
    expect(plan.targetBranch).toBe("main");
    expect(plan.rows.map((row) => row.overlap)).toEqual([["shared file"], ["shared file"]]);
    expect(plan.rows.map((row) => row.ahead).sort()).toEqual([1, 2]);
    expect(await integrate()).toMatchObject({ ok: true });
    expect(run(root, "rev-parse", "HEAD")).toBe(second);
    expect(run(one, "rev-parse", "HEAD")).toBe(first);
    expect((await planWorktrees(git, root)).rows.every((row) => row.merged)).toBe(true);
  });
  test("stops on independent histories with earlier fast-forwards preserved", async () => {
    run(two, "reset", "--hard", base);
    second = commit(two, "other", "diverged");
    const result = await integrate();
    expect(result.ok).toBe(false);
    expect(result.summary).toContain("topic/one");
    expect(result.summary).toContain("Cannot fast-forward");
    expect(run(root, "rev-parse", "HEAD")).toBe(first);
    expect(run(two, "rev-parse", "HEAD")).toBe(second);
  });
  test("detects dirty and untracked overlaps and refuses a dirty target", async () => {
    writeFileSync(path.join(root, "local"), "local");
    writeFileSync(path.join(one, "two.txt"), "untracked");
    const plan = await planWorktrees(git, root);
    expect(plan.targetBlocked).toContain("Uncommitted");
    expect(plan.rows.find((row) => row.branch === "topic/one")?.overlap).toContain("two.txt");
    rmSync(path.join(one, "two.txt"));
    expect(await integrate()).toMatchObject({ ok: false });
    expect(run(root, "rev-parse", "HEAD")).toBe(base);
  });
  test("rejects a changed source or target after preview", async () => {
    commit(one, "next", "later");
    expect(await integrate()).toMatchObject({ ok: false });
    expect(run(root, "rev-parse", "HEAD")).toBe(base);
    commit(root, "new", "updated");
    await expect(integrate()).rejects.toThrow("Target changed");
  });
  test("rejects client checkout paths or non-SHA revisions", () => {
    const input = {
      workspaceId: "ws",
      targetHead: base,
      targetBranch: "main",
      sources: [{ branch: "two", head: second }],
    };
    expect(gitWorktreeIntegrateSchema.safeParse(input).success).toBe(true);
    expect(gitWorktreeIntegrateSchema.safeParse({ ...input, targetPath: two }).success).toBe(false);
    expect(gitWorktreeIntegrateSchema.safeParse({ ...input, targetHead: "HEAD" }).success).toBe(false);
  });
});
