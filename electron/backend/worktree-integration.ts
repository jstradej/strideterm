import path from "node:path";
import { realpath, stat } from "node:fs/promises";
import type { GitManager } from "./git-manager.js";
import type { WorktreePlan, WorktreeRow } from "../shared/worktree-integration.js";
import type { GitWorktreeIntegratePayload } from "./ipc-schemas.js";

type Runner = Pick<GitManager, "execGit">;
export type Checkout = Pick<WorktreeRow, "branch" | "head" | "path"> & { locked?: boolean };
const text = async (git: Runner, cwd: string, ...args: string[]) => (await git.execGit(cwd, args)).stdout;

/** Checkouts of a branch; with `detached` also those on a bare commit, whose `branch` is empty. */
export async function checkouts(git: Runner, root: string, detached = false): Promise<Checkout[]> {
  const list = await text(git, root, "worktree", "list", "--porcelain", "-z");
  const rows: Checkout[] = [];
  for (const record of list.split("\0\0")) {
    const fields = record.split("\0");
    const branch = fields.find((f) => f.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length);
    const head = fields.find((f) => f.startsWith("HEAD "))?.slice(5);
    const cwd = fields[0]?.slice("worktree ".length);
    if (
      (branch || (detached && fields.includes("detached"))) &&
      head &&
      /^(?:[\da-f]{40}|[\da-f]{64})$/.test(head) &&
      cwd &&
      !fields.some((f) => f.startsWith("prunable"))
    ) {
      rows.push({
        branch: branch || "",
        head,
        path: cwd,
        ...(fields.some((f) => f === "locked" || f.startsWith("locked ")) ? { locked: true } : {}),
      });
    }
  }
  return rows;
}

export function uniqueBranch(rows: Checkout[], branch: string) {
  const found = rows.filter((row) => row.branch === branch);
  if (found.length !== 1) throw new Error(`Expected one checkout of ${branch}. Refresh the worktree list.`);
  return found[0];
}

export async function repository(git: Runner, cwd: string) {
  return realpath(path.resolve(cwd, (await text(git, cwd, "rev-parse", "--git-common-dir")).trimEnd()));
}

// Never take a checkout path from the renderer. Revalidate after confirmation.
export async function inspect(git: Runner, checkout: Checkout, repo: string) {
  const cwd = checkout.path;
  if ((await repository(git, cwd)) !== repo) throw new Error("Checkout no longer belongs to this repository.");
  const dir = (await text(git, cwd, "rev-parse", "--absolute-git-dir")).trimEnd();
  const markers = [
    "rebase-apply",
    "rebase-merge",
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "sequencer",
    "index.lock",
  ];
  const active = await Promise.all(
    markers.map(async (marker) => {
      try {
        await stat(path.join(dir, marker));
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return false;
      }
    }),
  );
  const status = await text(
    git,
    cwd,
    "--no-optional-locks",
    "status",
    "--porcelain=v1",
    "--no-renames",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=none",
  );
  const dirty = status
    .split("\0")
    .filter(Boolean)
    .map((s) => s.slice(3));
  const branch = (await text(git, cwd, "symbolic-ref", "HEAD")).trim();
  const head = (await text(git, cwd, "rev-parse", "HEAD")).trim();
  if (branch !== "refs/heads/" + checkout.branch || checkout.head !== head)
    throw new Error(`${checkout.branch} changed. Refresh the plan.`);
  return {
    dirty,
    blocked: active.some(Boolean) ? "Git operation in progress" : dirty.length ? "Uncommitted changes" : "",
  };
}

export async function planWorktrees(git: Runner, root: string, branch?: string): Promise<WorktreePlan> {
  const entries = await checkouts(git, root);
  if (!entries.length) throw new Error("No local branches are checked out.");
  const target = uniqueBranch(entries, branch || entries[0].branch);
  const repo = await repository(git, root);
  const targetState = await inspect(git, target, repo);
  const rows: WorktreeRow[] = [];
  const counts = new Map<string, number>();
  for (const entry of entries) {
    if (entry === target) continue;
    const row: WorktreeRow = { ...entry, files: [], overlap: [], ahead: 0, behind: 0, blocked: "", merged: false };
    rows.push(row);
    try {
      const state = await inspect(git, entry, repo);
      const range = `${target.head}...${entry.head}`;
      const numbers = (await text(git, root, "rev-list", "--left-right", "--count", range))
        .trim()
        .split(/\s+/)
        .map(Number);
      [row.behind, row.ahead] = numbers;
      row.merged = row.ahead === 0;
      row.blocked = state.blocked || (row.merged ? "" : row.behind ? "Diverged · fast-forward unavailable" : "");
      const diff = await text(git, root, "diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", range, "--");
      row.files = [...new Set([...diff.split("\0").filter(Boolean), ...state.dirty])];
      for (const file of row.files) counts.set(file, (counts.get(file) || 0) + 1);
    } catch (error) {
      row.blocked = error instanceof Error ? error.message : "Cannot inspect this worktree.";
    }
  }
  for (const row of rows) row.overlap = row.files.filter((file) => (counts.get(file) || 0) > 1);
  return {
    targetBranch: target.branch,
    targetPath: target.path,
    targetHead: target.head,
    targetBlocked: targetState.blocked,
    rows,
  };
}

export async function resolveIntegrationTarget(git: Runner, root: string, request: GitWorktreeIntegratePayload) {
  const target = uniqueBranch(await checkouts(git, root), request.targetBranch);
  if (target.head !== request.targetHead) throw new Error("Target changed. Refresh the plan.");
  return target;
}

// Caller holds the destination worktree lock. Compare the next source to
// the last successful HEAD, not just to the initial target of the batch.
export async function integrateWorktrees(
  git: Runner,
  root: string,
  target: Checkout,
  request: GitWorktreeIntegratePayload,
) {
  const merged: string[] = [];
  const repo = await repository(git, root);
  let head = target.head;
  for (const expected of request.sources) {
    try {
      const entries = await checkouts(git, root);
      const source = uniqueBranch(entries, expected.branch);
      const current = uniqueBranch(entries, target.branch);
      if (
        source.branch === target.branch ||
        source.head !== expected.head ||
        current.head !== head ||
        current.path !== target.path
      ) {
        throw new Error("Checkout changed. Refresh the plan.");
      }
      const state = await inspect(git, source, repo);
      if (state.blocked) throw new Error(state.blocked);
      const base = (await text(git, root, "merge-base", head, source.head)).trim();
      if (base !== head || head === source.head)
        throw new Error(`Cannot fast-forward ${target.branch} to this commit.`);
      const destination = await inspect(git, current, repo);
      if (destination.blocked) throw new Error(`${target.branch}: ${destination.blocked}`);
      await text(
        git,
        current.path,
        "merge",
        "--ff-only",
        "--no-edit",
        "--no-autostash",
        "--no-overwrite-ignore",
        "--no-squash",
        source.head,
      );
      head = source.head;
      if ((await text(git, current.path, "rev-parse", "HEAD")).trim() !== head)
        throw new Error("Unexpected target HEAD. Inspect the worktree.");
      merged.push(source.branch);
    } catch (error) {
      return { merged, error: `${expected.branch}: ${error instanceof Error ? error.message : "Integration failed."}` };
    }
  }
  return { merged, error: "" };
}
