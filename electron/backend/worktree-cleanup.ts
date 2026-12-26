import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import type { GitManager } from "./git-manager.js";
import type { GitWorktreeCleanupPayload, GitWorktreeCleanupPlanPayload } from "./ipc-schemas.js";
import type { WorktreeCleanupPlan, WorktreeCleanupResult } from "../shared/worktree-integration.js";
import { checkouts, inspect, repository, uniqueBranch, type Checkout } from "./worktree-integration.js";
import { canonicalLockKey, sharedReviewGitLocks } from "./review-git/locks.js";
import { holdsOnlyWorktreeTask } from "./worktree-task-file.js";

// Git lists the long path even when a workspace was opened through an 8.3
// alias. Expand those aliases for the live workspace check before removal.
export function cleanupPathKey(dir: string): string {
  if (process.platform === "win32" && /~\d/u.test(dir)) {
    try {
      return canonicalLockKey(realpathSync.native(dir));
    } catch (error) {
      // Stale workspace entries can outlive their directories. Other lookup
      // errors must block deletion if we cannot establish the path identity.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return canonicalLockKey(dir);
}

interface Context {
  root: string;
  profileId: string;
}
interface Dependencies {
  git: GitManager;
  resolve: (workspaceId: string, windowId: string, rootPath?: string) => Context;
  blocked: (cwd: string, profileId: string) => string;
  pending: Set<string>;
  refresh: (workspaceId: string) => Promise<void>;
}
interface Preview extends Context {
  workspaceId: string;
  windowId: string;
  expires: number;
  repo: string;
  target: Checkout;
  eligible: Map<string, Checkout>;
}

// Cap the cost of the estimate. Never follow links out of the checkout.
async function estimate(root: string) {
  const dirs = [root];
  let remaining = 20000;
  let bytes = 0;
  const until = Date.now() + 1000;
  while (dirs.length) {
    const dir = dirs.pop()!;
    for await (const entry of await opendir(dir)) {
      if (--remaining < 0 || Date.now() > until) return null;
      const file = path.join(dir, entry.name);
      const info = await lstat(file);
      if (info.isDirectory()) dirs.push(file);
      else bytes += info.size;
    }
  }
  return bytes;
}

function unchanged(entries: Checkout[], expected: Checkout) {
  const current = uniqueBranch(entries, expected.branch);
  if (current.head !== expected.head || current.path !== expected.path)
    throw new Error("Checkout changed. Refresh the plan.");
  return current;
}

export function createWorktreeCleanup({ git, resolve, blocked, pending, refresh }: Dependencies) {
  const previews = new Map<string, Preview>();
  function verifyContext(p: Preview) {
    const current = resolve(p.workspaceId, p.windowId, p.root);
    if (current.root !== p.root || current.profileId !== p.profileId)
      throw new Error("Workspace changed. Refresh the plan.");
  }
  async function reason(p: Preview, entry: Checkout) {
    if (entry.locked) return "Locked worktree";
    if (entry.path === p.target.path || canonicalLockKey(entry.path) === canonicalLockKey(p.root))
      return "Current worktree";
    const busy = blocked(entry.path, p.profileId);
    if (busy) return busy;
    const dir = await realpath((await git.execGit(entry.path, ["rev-parse", "--absolute-git-dir"])).stdout.trimEnd());
    if (path.dirname(dir) !== path.join(p.repo, "worktrees") || !(await lstat(path.join(entry.path, ".git"))).isFile())
      return "Main or unmanaged checkout";
    if (canonicalLockKey(await realpath(entry.path)) !== canonicalLockKey(entry.path)) return "Checkout path changed";
    try {
      await git.execGit(p.root, ["--no-replace-objects", "merge-base", "--is-ancestor", entry.head, p.target.head]);
    } catch {
      return "Not merged into " + p.target.branch;
    }
    const state = await inspect(git, entry, p.repo);
    if (state.blocked) return state.blocked;
    // Git's ordinary remove permits ignored files, including local .env files.
    const ignored = await git.execGit(entry.path, [
      "--no-optional-locks",
      "status",
      "--porcelain=v1",
      "-z",
      "--ignored=matching",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ]);
    const runGit = async (args: string[]) => (await git.execGit(entry.path, args)).stdout;
    if (ignored.stdout && !(await holdsOnlyWorktreeTask(entry.path, ignored.stdout, runGit)))
      return "Ignored files or local changes";
    const tracked = await git.execGit(entry.path, ["ls-files", "-v", "-z"]);
    if (tracked.stdout.split("\0").some((row) => row && !row.startsWith("H ")))
      return "Index contains skipped or hidden changes";
    return "";
  }
  async function plan(input: GitWorktreeCleanupPlanPayload, windowId: string): Promise<WorktreeCleanupPlan> {
    const { workspaceId, targetBranch } = input;
    const context = resolve(workspaceId, windowId, input.rootPath);
    const repo = await repository(git, context.root);
    const entries = await checkouts(git, context.root);
    const target = uniqueBranch(entries, targetBranch);
    if ((await repository(git, target.path)) !== repo) throw new Error("Invalid target worktree.");
    const p: Preview = { ...context, repo, workspaceId, windowId, target, eligible: new Map(), expires: 0 };
    const rows: WorktreeCleanupPlan["rows"] = [];
    for (const entry of entries) {
      if (entry === target) continue;
      const row: WorktreeCleanupPlan["rows"][number] = { ...entry, blocked: "", bytes: null, lastActivityMs: null };
      rows.push(row);
      try {
        uniqueBranch(entries, entry.branch);
        row.blocked = await reason(p, entry);
        if (!row.blocked) {
          row.lastActivityMs = (await git.getWorktreeLastActivity(entry.path, repo, false)) || null;
          row.bytes = await estimate(entry.path).catch(() => null);
          p.eligible.set(entry.branch, entry);
        }
      } catch {
        row.blocked = "Could not verify this checkout";
      }
    }
    verifyContext(p);
    const token = randomUUID();
    p.expires = Date.now() + 300000;
    for (const [key, value] of previews) if (value.expires <= Date.now() || previews.size >= 32) previews.delete(key);
    previews.set(token, p);
    return { token, targetBranch, targetHead: target.head, rows };
  }
  async function execute(input: GitWorktreeCleanupPayload, windowId: string): Promise<WorktreeCleanupResult> {
    const p = previews.get(input.token);
    if (!p || p.expires <= Date.now() || p.workspaceId !== input.workspaceId || p.windowId !== windowId)
      throw new Error("Invalid or expired cleanup plan. Refresh the plan.");
    verifyContext(p);
    if (input.branches.some((b) => !p.eligible.has(b))) throw new Error("Branch is not eligible for cleanup.");
    previews.delete(input.token);
    const results: WorktreeCleanupResult["results"] = [];
    for (const branch of input.branches) {
      const source = p.eligible.get(branch)!;
      const result = { branch, removed: false, branchDeleted: false, error: "" };
      results.push(result);
      try {
        await sharedReviewGitLocks.withCommon(p.repo, async () => {
          const mutation = await git.runWorktreeCleanup({ id: p.workspaceId, cwd: p.root }, source.path, async () => {
            verifyContext(p);
            if ((await repository(git, p.root)) !== p.repo) throw new Error("Repository changed.");
            const entries = await checkouts(git, p.root);
            unchanged(entries, p.target);
            const current = unchanged(entries, source);
            const skip = await reason(p, current);
            if (skip) throw new Error(skip);
            const latest = await checkouts(git, p.root);
            unchanged(latest, p.target);
            if (unchanged(latest, source).locked) throw new Error("Locked worktree");
            verifyContext(p);
            const busy = blocked(source.path, p.profileId);
            if (busy) throw new Error(busy);
            const key = path.resolve(source.path);
            if (pending.has(key)) throw new Error("Cleanup already in progress");
            pending.add(key);
            try {
              await git.execGit(p.root, ["worktree", "remove", "--", source.path]);
              result.removed = true;
              if (input.deleteBranches) {
                unchanged(await checkouts(git, p.root), p.target);
                if (
                  (await repository(git, p.target.path)) !== p.repo ||
                  (await git.execGit(p.root, ["rev-parse", "--verify", "refs/heads/" + branch])).stdout.trim() !==
                    source.head
                )
                  throw new Error("Branch changed. Local branch kept.");
                verifyContext(p);
                await git.execGit(p.target.path, ["branch", "-d", "--", branch]);
                result.branchDeleted = true;
              }
            } finally {
              pending.delete(key);
            }
          });
          if (!mutation.ok) throw new Error(String(mutation.summary || "Cleanup failed."));
        });
      } catch (error) {
        result.error = error instanceof Error ? error.message : "Cleanup failed.";
      }
    }
    if (results.some((item) => item.removed)) await refresh(p.workspaceId);
    return { results };
  }
  return { plan, execute };
}
