/// <reference types="node" />
/**
 * Shared set-up for the `electron/backend/git-manager*.test.ts` files: the git availability gate, the temp-folder fixture and the git mock.
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { afterEach, vi } from "vitest";

// Real-git availability gate for the fixture round-trip suite (Phase 1 §5).
// Mirrors merge3.test.ts's golden-test guard: skip gracefully where git is absent.
export const GIT_AVAILABLE = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

export const tempPaths: string[] = [];

/** Call once at the top level of every test file of this suite. */
export function registerGitManagerCleanup(): void {
  afterEach(async () => {
    await Promise.all(tempPaths.splice(0).map((targetPath) => fs.rm(targetPath, { recursive: true, force: true })));
  });
}

export async function createGitFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-git-"));
  const sibling = path.join(root, ".strideterm", "tree", "feature-y");
  await fs.mkdir(path.join(root, ".git"), { recursive: true });
  await fs.mkdir(sibling, { recursive: true });
  await fs.writeFile(path.join(root, ".git", "FETCH_HEAD"), "origin/main\n", "utf8");
  tempPaths.push(root);
  return { root, sibling };
}

export function createExecMock(responses: Record<string, { stdout: string; stderr: string } | Error>) {
  return vi.fn(async (cwd: string, args: string[]) => {
    const key = `${cwd}::${args.join(" ")}`;
    if (args.join(" ") === "config --includes --null --show-origin --name-only --list")
      return { stdout: "", stderr: "" };
    const legacyStatusKey =
      args[0] === "--no-optional-locks" && args[1] === "status"
        ? `${cwd}::status --porcelain=v2 --branch --untracked-files=all`
        : "";
    const responseKey =
      key in responses ? key : legacyStatusKey && legacyStatusKey in responses ? legacyStatusKey : key;
    if (!(responseKey in responses)) throw { stderr: `Unexpected git call: ${key}`, stdout: "" };
    const value = responses[responseKey];
    if (value instanceof Error) {
      throw { stderr: value.message, stdout: "" };
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (value && (value as any).__reject) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      throw (value as any).__reject;
    }
    return value;
  });
}
