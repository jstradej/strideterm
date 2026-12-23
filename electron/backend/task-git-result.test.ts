import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { captureGitHead } from "./agent-task-git.js";
import { readTaskGitResult } from "./task-git-result.js";
import type { TaskState } from "../shared/types/task.js";

const roots: string[] = [];
async function repo(): Promise<{ cwd: string; baseline: string }> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "strideterm-task-git-"));
  roots.push(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "-b", "main");
  git("config", "commit.gpgsign", "false");
  git("config", "user.name", "Task Test");
  git("config", "user.email", "task@example.test");
  await writeFile(path.join(cwd, "file.txt"), "before\n");
  git("add", ".");
  git("commit", "-m", "baseline");
  return { cwd, baseline: git("rev-parse", "HEAD").toString().trim() };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((cwd) => rm(cwd, { recursive: true, force: true })));
});

describe("readTaskGitResult", () => {
  it("never reports a parent checkout when a task lacks its own repository", async () => {
    const { cwd, baseline } = await repo();
    const child = path.join(cwd, "child");
    await mkdir(child);
    await writeFile(path.join(cwd, "file.txt"), "not part of this task");
    expect(await captureGitHead(child)).toBe("");
    const result = await readTaskGitResult(child, { taskId: "child", baselineHead: baseline } as TaskState);
    expect(result.error).toContain("repository");
    expect(result.files).toEqual([]);
    expect(result.diff).toBe("");
  });

  it("returns baseline changes and includes untracked files in the dirty warning", async () => {
    const { cwd, baseline } = await repo();
    await writeFile(path.join(cwd, "file.txt"), "after\n");
    await writeFile(path.join(cwd, "new.txt"), "new file\n");
    const task = { taskId: "task-1", baselineHead: baseline, verifiedHead: baseline } as TaskState;
    const result = await readTaskGitResult(cwd, task);
    expect(result.files).toEqual(
      expect.arrayContaining([
        { path: "file.txt", status: "M" },
        { path: "new.txt", status: "untracked" },
      ]),
    );
    expect(result.diff).toContain("after");
    expect(result.dirty).toBe(true);
    expect(result.currentHead).toBe(baseline);
  });

  it("keeps the task baseline and the evaluated commit distinct from later work", async () => {
    const { cwd, baseline } = await repo();
    expect(await captureGitHead(cwd)).toBe(baseline);
    await writeFile(path.join(cwd, "file.txt"), "verified\n");
    execFileSync("git", ["commit", "-am", "first"], { cwd });
    const verifiedHead = await captureGitHead(cwd);
    execFileSync("git", ["mv", "file.txt", "renamed file.txt"], { cwd });
    execFileSync("git", ["commit", "-m", "later"], { cwd });
    const result = await readTaskGitResult(cwd, { taskId: "t", baselineHead: baseline, verifiedHead } as TaskState);
    expect(result.dirty).toBe(false);
    expect(result.currentHead).not.toBe(verifiedHead);
    expect(result.verifiedHead).toBe(verifiedHead);
    expect(result.files.map((file) => file.path).sort()).toEqual(["file.txt", "renamed file.txt"]);
    expect(result.diff).toContain("verified");
  });

  it("returns an explicit error when no baseline was captured", async () => {
    const { cwd } = await repo();
    const result = await readTaskGitResult(cwd, { taskId: "old-task" } as TaskState);
    expect(result.error).toContain("No Git baseline");
  });
});
