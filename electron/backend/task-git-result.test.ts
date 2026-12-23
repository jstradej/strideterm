import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { readTaskGitResult } from "./task-git-result.js";
import type { TaskState } from "../shared/types/task.js";

const roots: string[] = [];
async function repo(): Promise<{ cwd: string; baseline: string }> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "strideterm-task-git-"));
  roots.push(cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
  git("init");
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
  it("returns baseline changes and includes untracked files in the dirty warning", async () => {
    const { cwd, baseline } = await repo();
    await writeFile(path.join(cwd, "file.txt"), "after\n");
    await writeFile(path.join(cwd, "new.txt"), "new file\n");
    const task = { taskId: "task-1", baselineHead: baseline, verifiedHead: baseline } as TaskState;
    const result = await readTaskGitResult(cwd, task);
    expect(result.files).toEqual(expect.arrayContaining([
      { path: "file.txt", status: "M" },
      { path: "new.txt", status: "untracked" },
    ]));
    expect(result.diff).toContain("after");
    expect(result.dirty).toBe(true);
    expect(result.currentHead).toBe(baseline);
  });

  it("returns an explicit error when no baseline was captured", async () => {
    const { cwd } = await repo();
    const result = await readTaskGitResult(cwd, { taskId: "old-task" } as TaskState);
    expect(result.error).toContain("No Git baseline");
  });
});
