import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { GitManager } from "./git-manager.js";
import { cleanupPathKey, createWorktreeCleanup } from "./worktree-cleanup.js";
import { gitWorktreeCleanupSchema } from "./ipc-schemas.js";
import { newWorktreeTaskPath, writeWorktreeTask } from "./worktree-task-file.js";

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
      blocked: (cwd) => (active && cleanupPathKey(active) === cleanupPathKey(cwd) ? "Active workspace" : ""),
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
  test.each(["/.strideterm/task/", ".strideterm/"])(
    "removes a worktree whose only ignored files are the agents' own tasks (ignored by %s)",
    async (rule) => {
      writeFileSync(path.join(root, ".git", "info", "exclude"), `${rule}\n`);
      const task = newWorktreeTaskPath();
      writeWorktreeTask(one, task, "do it");
      writeWorktreeTask(one, newWorktreeTaskPath(), "and this later");
      const blocked = async () => (await preview()).rows.find((r) => r.branch === "topic/one")!.blocked;
      expect(await blocked()).toBe("");

      // Any other ignored file still blocks: elsewhere, beside the task, or the task after somebody changed it.
      for (const other of [".env", ".strideterm/task/notes.md", ".strideterm/task/task-00000000.md"]) {
        writeFileSync(path.join(one, other), "keep me");
        expect(await blocked()).toBe("Ignored files or local changes");
        rmSync(path.join(one, other));
      }
      const original = readFileSync(path.join(one, task), "utf8");
      writeFileSync(path.join(one, task), `${original}added by hand\n`);
      expect(await blocked()).toBe("Ignored files or local changes");

      writeFileSync(path.join(one, task), original);
      // An ignored folder beside it is decided from the status rows alone.
      writeFileSync(path.join(root, ".git", "info", "exclude"), `${rule}\nnode_modules/\n`);
      mkdirSync(path.join(one, "node_modules"));
      writeFileSync(path.join(one, "node_modules", "a"), "x");
      expect(await blocked()).toBe("Ignored files or local changes");
      rmSync(path.join(one, "node_modules"), { recursive: true });
      const plan = await preview();
      const { results } = await service.execute({ ...request(plan.token), branches: ["topic/one"] }, "win");
      expect(results[0]).toMatchObject({ removed: true, error: "" });
    },
  );
  test("never replaces a file it did not write", () => {
    const task = newWorktreeTaskPath();
    writeWorktreeTask(one, task, "do it");
    writeWorktreeTask(one, task, "do it");
    expect(() => writeWorktreeTask(one, task, "something else")).toThrow("EEXIST");
    expect(readFileSync(path.join(one, task), "utf8")).toContain("do it");

    const tracked = newWorktreeTaskPath();
    commit(one, tracked, "tracked content");
    expect(() => writeWorktreeTask(one, tracked, "do it")).toThrow("EEXIST");
    expect(readFileSync(path.join(one, tracked), "utf8")).toBe("tracked content");
  });
  test("blocks stale branches and active sessions after confirmation", async () => {
    const p = await preview();
    active = two;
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
