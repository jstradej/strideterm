import type { TaskState } from "../shared/types/task.js";
import { execFileText } from "./process-utils.js";
import { sanitizeGitEnvironment } from "./shared/git-auth-utils.js";

const TIMEOUT_MS = 15_000;
const MAX_DIFF_CHARS = 200_000;

export interface TaskGitResult {
  files: Array<{ path: string; status: string }>;
  diff: string;
  baselineHead: string;
  currentHead: string;
  verifiedHead: string;
  dirty: boolean;
  truncated: boolean;
  error?: string;
}

export async function readTaskGitResult(cwd: string, task: TaskState): Promise<TaskGitResult> {
  const baselineHead = task.baselineHead || "";
  const empty = { files: [], diff: "", baselineHead, currentHead: "", verifiedHead: task.verifiedHead || "", dirty: false, truncated: false };
  if (!baselineHead) return { ...empty, error: "No Git baseline was captured for this task run." };
  const options = { cwd, timeout: TIMEOUT_MS, encoding: "utf8" as const, env: sanitizeGitEnvironment() };
  try {
    const currentHead = (await execFileText("git", ["rev-parse", "HEAD"], options)).stdout.trim();
    const [names, status, diff] = await Promise.all([
      execFileText("git", ["diff", "--name-status", "-z", baselineHead, "--"], options),
      execFileText("git", ["status", "--porcelain=v1", "-z"], options),
      execFileText("git", ["diff", "--no-ext-diff", "--no-color", baselineHead, "--"], options),
    ]);
    const nameParts = names.stdout.split("\0").filter(Boolean);
    const files: Array<{ path: string; status: string }> = [];
    for (let i = 0; i < nameParts.length;) {
      const code = nameParts[i++];
      const path = nameParts[i++];
      if (path) files.push({ path, status: code });
    }
    let dirty = false;
    const statusParts = status.stdout.split("\0").filter(Boolean);
    for (const entry of statusParts) {
      dirty = true;
      const rawCode = entry.slice(0, 2).trim();
      const code = rawCode === "??" || !rawCode ? "untracked" : rawCode;
      const filePath = entry.slice(3);
      if (filePath && !files.some((file) => file.path === filePath)) files.push({ path: filePath, status: code });
    }
    const fullDiff = diff.stdout;
    return {
      files,
      diff: fullDiff.slice(0, MAX_DIFF_CHARS),
      baselineHead,
      currentHead,
      verifiedHead: task.verifiedHead || "",
      dirty,
      truncated: fullDiff.length > MAX_DIFF_CHARS,
    };
  } catch (error) {
    return { ...empty, error: `Could not read task Git changes: ${(error as Error).message}` };
  }
}
