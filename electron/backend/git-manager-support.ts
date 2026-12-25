import path from "node:path";
import { createHash } from "node:crypto";
import { realpath as fsRealpath } from "node:fs/promises";
import { createIntervalGate } from "./runtime-utils.js";
import { canonicalLockKey } from "./review-git/locks.js";
import { type GitInvalidationScope } from "./git-checkout-watch.js";
import { isManagedReviewBranch } from "../shared/review-source-identity.js";

export const STASH_NOT_OURS_WARNING =
  "Stashed local changes were not restored automatically: stash@{0} is not the entry this action created. Check `git stash list`.";

export const WORKTREE_DIRTY_CACHE_TTL_MS = 1500;
// Upper bound for a shared ref read that is reused because the repository is watched, and the
// lifetime of the remote tag list (a watcher event never reflects the remote).
export const SHARED_REF_READ_MAX_AGE_MS = 5 * 60_000;
export const SHARED_REF_READ_REPOSITORIES = 64;
export const REMOTE_TAG_WRITE_TYPES = new Set(["push-tag", "push-all-tags", "delete-remote-tag"]);
export const BASE_BRANCH_CHECK_CONCURRENCY = 4;

// stderr patterns that indicate a transient/network failure worth retrying
// (used by execAuthGitEffect's retry policy). Deterministic failures — merge/
// rebase conflicts, bad refs, etc. — never match this and fail on first try.
export const TRANSIENT_GIT_ERROR_RE =
  /could not resolve host|connection refused|connection timed out|early eof|rpc failed|\b502\b|\b503\b/i;

// _logGitAudit is called on every git operation; if the audit DB is
// permanently broken (locked/corrupt), gate the warning to ≤1 / minute so a
// failing store doesn't spam the log while still leaving a trace it's broken.
export const auditLogFailureGate = createIntervalGate(60_000);

/** The flags the UI decides a Git tab / pane state from, as one word per flag for the log. */
export function describeSnapshotState(snapshot: Record<string, unknown> | undefined): string {
  if (!snapshot) return "none";
  return [
    snapshot.available ? "available" : "unavailable",
    snapshot.refreshing ? "refreshing" : "",
    snapshot.stale ? "stale" : "",
    snapshot.cached ? "cached" : "",
    snapshot.verified === false ? "unverified" : "",
    snapshot.summaryOnly ? "summary-only" : "",
    snapshot.refreshError ? "refresh-error" : "",
    snapshot.error ? "error" : "",
  ]
    .filter(Boolean)
    .join("+");
}

export function snapshotRevision(snapshot: Record<string, unknown>): string {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(
          ([key]) =>
            ![
              "workspaceId",
              "projectId",
              "cwd",
              "rootPath",
              "lastUpdatedAt",
              "lastChangeAt",
              "lastFetchAt",
              "relativeDate",
              "refreshError",
              "stale",
              "verified",
              "cached",
              "summaryOnly",
              "refreshing",
              "dataRevision",
            ].includes(key),
        )
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, normalize(item)]),
    );
  };
  return createHash("sha256")
    .update(JSON.stringify(normalize(snapshot)))
    .digest("hex");
}

// Hex-only commit hashes (short or full) — also rules out option injection
// ("-x") since execGit passes args verbatim.
export const COMMIT_HASH_RE = /^[0-9a-f]{4,40}$/i;

export function normalizeStagePath(value: string): string {
  const candidate = process.platform === "win32" ? String(value || "").replace(/\\/g, "/") : String(value || "");
  if (!candidate || candidate.startsWith("-") || candidate.startsWith("/") || candidate.includes("\0")) return "";
  const normalized = path.posix.normalize(candidate);
  return normalized === ".." || normalized.startsWith("../") || normalized === "." ? "" : normalized;
}

export function normalizeCommitHashes(hashes: unknown): string[] {
  return (Array.isArray(hashes) ? hashes : []).map((hash) => String(hash || "").trim()).filter(Boolean);
}

export function literalFileArgs(args: string[], filename: string): string[] {
  return ["\\", "*", "?", "[", ":"].some((character) => filename.includes(character))
    ? ["--literal-pathspecs", ...args]
    : args;
}

export function writeInvalidationScope(type: string): GitInvalidationScope {
  if (["stage-file", "unstage-file", "stage-hunk", "unstage-hunk"].includes(type)) return "status";
  if (["fetch", "create-tag", "delete-tag", "push-tag", "push-all-tags", "delete-remote-tag"].includes(type))
    return "refs";
  return "all";
}

export interface GitExecResult {
  stdout: string;
  stderr: string;
}

export type GitEnv = Record<string, string | undefined>;

export interface Connection {
  id?: string;
  tokenRef?: string;
  login?: string;
  currentUserLogin?: string;
  orgUrl?: string;
  baseUrl?: string;
  label?: string;
  provider?: string;
  [key: string]: unknown;
}

export interface CheckoutIdentity {
  key: string;
  root: string;
  // `root` as the caller reached it. A workspace opened through a symlink or a junction
  // (macOS `/var` → `/private/var`, a Windows 8.3 name) runs Git, takes the review-Git locks
  // and writes audit rows under its own spelling, like the review Git engine does.
  checkoutRoot: string;
  gitDir: string;
  commonDir: string;
  token: string;
}

export interface WriteActionOptions {
  type: string;
  label: string;
  baseBranch?: string;
  stashDirty?: boolean;
  allowDirty?: boolean;
  skipPreflight?: boolean;
  run: (cwd: string, resolvedBaseBranch: string) => Promise<GitExecResult>;
  connection?: Connection | null;
  extraAudit?: Record<string, unknown>;
  rootPath?: string;
  // Optional pre-computed pre-write snapshot. Several call sites already
  // inspect the workspace before deciding what write to run (to pick a
  // branch/remote, resolve operationState.kind, etc.) — passing it through
  // lets runWriteAction skip its own redundant inspect instead of redoing
  // the same dozen+ subprocess calls a moment later.
  snapshot?: Record<string, unknown>;
}

export interface LogGitAuditOptions {
  type: string;
  connection: Connection | null | undefined;
  success: boolean;
  durationMs?: number;
  errorMessage?: string;
  workspaceId: string;
  remoteUrl: string;
  extra?: Record<string, unknown>;
}

export interface WorkspaceRef {
  id: string;
  cwd?: string;
  kind?: string;
  gitRoots?: string[];
  review?: {
    provider?: string;
    role?: string;
    pullRequest?: {
      id?: string | number;
      sourceRefName?: string;
      targetRefName?: string;
    } | null;
  } | null;
  branchMerged?: boolean;
  [key: string]: unknown;
}

// A reviewer compares against the source, an author against the target, and a pre-PR
// quickfix against the branch it was created from.
export function workspaceComparisonBase(workspace: WorkspaceRef): string {
  const branchName = (value: unknown) =>
    String(value || "")
      .replace(/^refs\/heads\//, "")
      .trim();
  const pr = workspace.review?.pullRequest;
  if (!pr) return branchName((workspace.quickfix as { baseBranch?: unknown } | undefined)?.baseBranch);
  const source = branchName(pr.sourceRefName);
  return workspace.review?.role === "author" ? branchName(pr.targetRefName) || source : source;
}

export function workspaceSnapshotContext(workspace: WorkspaceRef): string {
  return JSON.stringify([workspaceComparisonBase(workspace), Boolean(workspace.branchMerged)]);
}

/**
 * Heavy per-root git snapshot fields that a multi-root workspace map must NOT
 * duplicate at the entry top level — they are always read through the resolved
 * root (`roots[activeRoot]`), never off the top level of a multi-root entry.
 * Stripping them here avoids carrying the primary root's log/diffs/worktree
 * lists twice.
 */
export const HEAVY_SNAPSHOT_FIELDS = [
  "log",
  "compareWithBase",
  "status",
  "staged",
  "unstaged",
  "untracked",
  "changes",
  "siblingWorktrees",
  "branchNames",
] as const;

export function omitHeavySnapshotFields(snapshot: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(snapshot)) {
    if ((HEAVY_SNAPSHOT_FIELDS as readonly string[]).includes(key)) continue;
    out[key] = value;
  }
  return out;
}

/** The PR source branch a push from `branch` must target: only the managed pr-<id>-<source> alias (or its isolated `-review-<uuid>` variant) is remapped. */
export function managedReviewSourceBranch(workspace: WorkspaceRef, branch: string): string {
  const pullRequest = workspace.review?.pullRequest;
  const source = String(pullRequest?.sourceRefName || "")
    .replace(/^refs\/heads\//, "")
    .trim();
  if (!source || source === branch) return "";
  return isManagedReviewBranch(branch, pullRequest?.id ?? "", source, workspace.review?.provider) ? source : "";
}

/** GitLab's review checkout can track the target project's MR ref even when the source is a fork. */
export function requiresGitLabReviewPush(workspace: WorkspaceRef, branch: string): boolean {
  const review = workspace.review;
  const source = String(review?.pullRequest?.sourceRefName || "").replace(/^refs\/heads\//, "");
  return review?.provider === "gitlab" && (branch === source || Boolean(managedReviewSourceBranch(workspace, branch)));
}

/**
 * The real checkout root `realRoot` spelled the way `requested` reached it: as many levels up
 * from `requested` as `realRequested` sits below `realRoot`. Falls back to the real path when
 * the link lies below the checkout root, so walking up the requested spelling leaves it.
 */
export async function spellCheckoutRoot(requested: string, realRequested: string, realRoot: string): Promise<string> {
  const relative = path.relative(realRoot, realRequested);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return realRoot;
  const candidate = path.resolve(requested, ...(relative ? relative.split(path.sep).map(() => "..") : []));
  if (!relative) return candidate;
  const realCandidate = await fsRealpath(candidate).catch(() => "");
  return realCandidate && canonicalLockKey(realCandidate) === canonicalLockKey(realRoot) ? candidate : realRoot;
}
