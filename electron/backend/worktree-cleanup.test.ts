import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { GitManager } from "./git-manager.js";
import { createWorktreeCleanup } from "./worktree-cleanup.js";
import { canonicalLockKey } from "./review-git/locks.js";
import { gitWorktreeCleanupSchema } from "./ipc-schemas.js";

function run(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function commit(cwd: string, name: string, value: string) {
  writeFileSync(path.join(cwd, name), value);
  run(cwd, "add", "--", name);
  run(cwd, "commit", "-qm", value);
  return run(cwd, "rev-parse", "HEAD");
}

describe("worktree cleanup against local Git", () => {
  let parent: string, root: string, one: string, two: string, base: string;
  let service: ReturnType<typeof createWorktreeCleanup>;
  let active: string, profileId: string;
  beforeEach(() => {
    parent = realpathSync(mkdtempSync(path.join(os.tmpdir(), "stride worktrees ")));
    root = path.join(parent, "repo");
    one = path.join(parent, "první větev");
    two = path.join(parent, "two");
    run(parent, "init", "-b", "main", root);
    run(root, "config", "user.name", "Test");
    run(root, "config", "user.email", "test@example.invalid");
    run(root, "config", "commit.gpgsign", "false");
    base = commit(root, "shared file", "baseline");
    run(root, "worktree", "add", "-b", "topic/one", one);
    commit(root, ".gitignore", ".env");
    run(one, "merge", "--ff-only", "main");
    run(root, "worktree", "add", "-b", "two", two);
    active = "";
    profileId = "default";
    service = createWorktreeCleanup({
      git: new GitManager(),
      resolve: () => ({ root, profileId }),
      pending: new Set(),
      blocked: (cwd) => (active && canonicalLockKey(active) === canonicalLockKey(cwd) ? "Active workspace" : ""),
      refresh: async () => {},
    });
  });
  const preview = () => service.plan({ workspaceId: "ws", targetBranch: "main" }, "win");
  const request = (token: string) => ({
    workspaceId: "ws",
    token,
    branches: ["topic/one", "two"],
    deleteBranches: false,
  });
  afterEach(() => rmSync(parent, { recursive: true, force: true }));
  test("removes merged checkouts, keeps refs by default, consumes a preview once", async () => {
    run(root, "commit", "--allow-empty", "-qm", "later");
    const plan = await preview();
    expect(plan.rows.map((r) => r.blocked)).toEqual(["", ""]);
    expect(plan.rows[0].bytes).toBeGreaterThan(0);
    expect(plan.rows[0].lastActivityMs).toBeGreaterThan(0);
    const payload = request(plan.token);
    const { results } = await service.execute(payload, "win");
    expect(results).toEqual(
      payload.branches.map((branch) => ({ branch, removed: true, branchDeleted: false, error: "" })),
    );
    expect(existsSync(one) || existsSync(two)).toBe(false);
    expect(run(root, "branch", "--list")).toContain("topic/one");
    await expect(service.execute(payload, "win")).rejects.toThrow("expired");
  });
  test("rechecks dirty paths after preview, removes only the clean checkout and its branch", async () => {
    const p = await preview();
    writeFileSync(path.join(one, "local"), "save me");
    const { results } = await service.execute({ ...request(p.token), deleteBranches: true }, "win");
    expect(results[0]).toMatchObject({ removed: false, error: "Uncommitted changes" });
    expect(results[1]).toMatchObject({ removed: true, branchDeleted: true });
    expect(existsSync(path.join(one, "local"))).toBe(true);
    expect(run(root, "branch", "--list")).not.toContain("two");
  });
  test("does not remove ignored files, locked worktrees, or unmerged commits", async () => {
    writeFileSync(path.join(one, ".env"), "local");
    run(root, "worktree", "lock", two);
    const p = await preview();
    expect(p.rows.map((r) => r.blocked).sort()).toEqual(["Ignored files or local changes", "Locked worktree"]);
    await expect(service.execute(request(p.token), "win")).rejects.toThrow("eligible");
    run(root, "worktree", "unlock", two);
    run(two, "commit", "--allow-empty", "-qm", "new");
    expect((await preview()).rows.find((r) => r.branch === "two")?.blocked).toContain("Not merged");
    expect(existsSync(path.join(one, ".env"))).toBe(true);
  });
  test("blocks stale branches and active sessions after confirmation", async () => {
    const p = await preview();
    active = two;
    for (const dir of [active, p.rows.find((row) => row.branch === "two")!.path]) {
      console.warn("checkout identity", dir, realpathSync.native(dir), canonicalLockKey(dir), canonicalLockKey(realpathSync.native(dir)));
    }
    run(one, "reset", "--hard", base);
    const { results } = await service.execute(request(p.token), "win");
    expect(results[0].error).toMatch(/changed/);
    expect(results[1].error).toBe("Active workspace");
    expect(existsSync(one) && existsSync(two)).toBe(true);
  });
  test("rejects window, workspace and profile changes, forged paths and a changed target", async () => {
    const payload = request((await preview()).token);
    expect(gitWorktreeCleanupSchema.safeParse({ ...payload, path: root }).success).toBe(false);
    expect(gitWorktreeCleanupSchema.safeParse({ ...payload, branches: ["two", "two"] }).success).toBe(false);
    await expect(service.execute(payload, "other")).rejects.toThrow("Invalid");
    await expect(service.execute({ ...payload, workspaceId: "other" }, "win")).rejects.toThrow("Invalid");
    profileId = "other";
    await expect(service.execute(payload, "win")).rejects.toThrow("Workspace changed");
    profileId = "default";
    run(root, "commit", "--allow-empty", "-qm", "later");
    const { results } = await service.execute(payload, "win");
    expect(results.every((r) => !r.removed && r.error.includes("changed"))).toBe(true);
  });
});
