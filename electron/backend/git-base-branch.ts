import path from "node:path";
import { existsSync } from "node:fs";
import { rm as fsRm, realpath as fsRealpath } from "node:fs/promises";
import { execFileText, ProcessCommandError } from "./process-utils.js";
import {
  normalizeBranchName,
  parseWorktreeList,
  preferBaseBranch,
  createStructuredResult,
  joinRawOutput,
} from "./git-parsers.js";
import { BASE_BRANCH_CHECK_CONCURRENCY, type WorkspaceRef } from "./git-manager-support.js";
import type { GitManager } from "./git-manager.js";

export async function removeWorktree(
  this: GitManager,
  workspace: WorkspaceRef | null,
  {
    worktreePath,
    deleteBranch = false,
    rootPath = "",
  }: { worktreePath?: string; deleteBranch?: boolean; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const effectiveCwd = rootPath || workspace?.cwd;
  if (!effectiveCwd || !worktreePath) {
    return createStructuredResult({ ok: false, summary: "Worktree path is required." });
  }

  const resolvedPath = path.resolve(worktreePath);
  const mainPath = path.resolve(effectiveCwd);
  if (resolvedPath === mainPath) {
    return createStructuredResult({ ok: false, summary: "Cannot remove the main worktree." });
  }

  return this.runAuditedGitMutation(workspace, effectiveCwd, "remove-worktree", async (effectiveCwd) => {
    // The directory is deleted below, so it must be a linked worktree git knows about. The first
    // entry is the main worktree; a prunable entry has no real path left, so compare resolved ones.
    const realOrResolved = async (value: string) => (await fsRealpath(value).catch(() => "")) || path.resolve(value);
    const targetRealPath = await realOrResolved(resolvedPath);
    const listed = parseWorktreeList((await this.execGit(effectiveCwd, ["worktree", "list", "--porcelain"])).stdout);
    let branchName: string | undefined;
    for (const entry of listed.slice(1)) {
      if ((await realOrResolved(entry.path)) === targetRealPath) {
        branchName = entry.branch || "";
        break;
      }
    }
    if (branchName === undefined) {
      throw new Error(`Not a linked worktree of this repository: ${resolvedPath}`);
    }

    // Fast path: delete the worktree directory ourselves, then ask git to
    // prune the metadata. `git worktree remove --force` walks the tree with
    // per-file stat calls and is markedly slower than the platform-native
    // recursive remove. On Windows we shell out to `rd /s /q` (filesystem
    // driver level — one or two orders of magnitude faster than fs.rm on NTFS
    // with deep node_modules trees). Other platforms use fs.rm directly,
    // which is already a thin syscall wrapper there. fs.rm fallback with
    // retries handles antivirus / lock interference on Windows when rd fails.
    let rawOutput: string;
    let removalError: { stdout?: string; stderr?: string; message?: string } | null = null;
    if (existsSync(resolvedPath)) {
      let removed = false;
      if (process.platform === "win32") {
        try {
          await execFileText("cmd.exe", ["/c", "rd", "/s", "/q", resolvedPath], { timeout: 30_000 });
          removed = true;
        } catch {
          // fall through to fs.rm with retries — gives proper EBUSY/EPERM
          // error codes that the maxRetries loop can back off on.
        }
      }
      if (!removed) {
        try {
          await fsRm(resolvedPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch (error) {
          removalError = error as { stdout?: string; stderr?: string; message?: string };
        }
      }
    }

    // Tell git to drop the worktree entry. `prune` cleans stale entries when
    // we already removed the directory; if the directory still exists (e.g.
    // fs.rm hit a locked file), fall back to `git worktree remove --force`.
    try {
      if (removalError || existsSync(resolvedPath)) {
        const result = await this.execGit(effectiveCwd, ["worktree", "remove", "--force", resolvedPath]);
        rawOutput = joinRawOutput(result.stdout, result.stderr);
      } else {
        const pruneResult = await this.execGit(effectiveCwd, ["worktree", "prune"]);
        rawOutput = joinRawOutput(pruneResult.stdout, pruneResult.stderr);
      }
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; message?: string };
      return createStructuredResult({
        ok: false,
        summary: `Failed to remove worktree at ${resolvedPath}.`,
        rawOutput: joinRawOutput(err.stdout || (removalError?.message ?? ""), err.stderr),
      });
    }

    let branchOutput = "";
    if (deleteBranch && branchName) {
      try {
        const result = await this.execGit(effectiveCwd, ["branch", "-d", branchName]);
        branchOutput = joinRawOutput(result.stdout, result.stderr);
      } catch (error) {
        const err = error as { stdout?: string; stderr?: string };
        branchOutput = `Branch ${branchName} could not be deleted (may not be fully merged): ${joinRawOutput(err.stdout, err.stderr)}`;
      }
    }

    return createStructuredResult({
      ok: true,
      summary: `Worktree removed.${branchName && deleteBranch ? ` Branch ${branchName} deleted.` : ""}`,
      rawOutput: joinRawOutput(rawOutput, branchOutput),
    });
  });
}

/**
 * Find the symbolic default branch of the most-relevant remote. Returns
 * the full short-name including remote prefix (e.g. "origin/master"), or
 * "" if no remote has `refs/remotes/<remote>/HEAD` configured.
 *
 * Local-only read (no fetch). Origin wins, then remaining remotes
 * alphabetically — same precedence as listBranches uses.
 */
export async function readSymbolicDefaultRemoteBranch(
  this: GitManager,
  cwd: string,
  remotes: Record<string, string> = {},
): Promise<string> {
  const names = Object.keys(remotes || {}).filter((n) => n && !n.includes(":"));
  if (!names.length) return "";
  const ordered = names.includes("origin")
    ? ["origin", ...names.filter((n) => n !== "origin").sort()]
    : [...names].sort();
  for (const remote of ordered) {
    try {
      const result = await this.execGit(cwd, ["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`]);
      const value = result.stdout.trim();
      if (value) return value;
    } catch {
      // No symbolic HEAD set for this remote — try the next one.
    }
  }
  return "";
}

/**
 * Pick the best base branch for the current HEAD.
 *
 * Strategy:
 *   1. Build candidates from ALL local + remote branches (cap top-50 by
 *      committerdate on huge repos so this stays bounded).
 *   2. For each candidate, measure `rev-list --count <merge-base>..HEAD` —
 *      the number of commits HEAD has past the fork point. The candidate
 *      with the smallest distance is the closest ancestor.
 *   3. Ties are broken by: symbolic default remote > hardcoded
 *      main/master/develop list > upstream > alphabetical. This means a
 *      brand-new branch (distance 0 to several refs) lands on the most
 *      "canonical" one instead of an arbitrary alphabetical pick.
 *   4. If no candidate has a reachable merge-base (rare — empty repo,
 *      orphan branch), fall back to the symbolic default, then the legacy
 *      hardcoded preferBaseBranch heuristic.
 *
 * This replaces the old hardcoded-candidates approach which silently
 * skipped any branch outside ["main", "master", "develop"], so creating a
 * feature off another feature picked the wrong base.
 */
export async function detectBestBaseBranch(
  this: GitManager,
  cwd: string,
  currentBranch: string,
  upstream: string,
  branchNames: string[] = [],
  remotes: Record<string, string> = {},
  precomputedSymbolicDefault?: string,
): Promise<string> {
  // Allow callers (inspectWorkspace) that already resolved the symbolic
  // default to pass it in — avoids a duplicate `git symbolic-ref` call
  // every inspect tick. Pass `""` to opt out without re-running.
  const symbolicDefault =
    precomputedSymbolicDefault !== undefined
      ? precomputedSymbolicDefault
      : await this.readSymbolicDefaultRemoteBranch(cwd, remotes);
  const candidates = await this.buildExpandedBaseBranchCandidates(cwd, currentBranch, upstream, branchNames);
  if (!candidates.length) {
    return symbolicDefault || preferBaseBranch(currentBranch, upstream, branchNames);
  }

  const batched = await this.readBaseBranchDistances(cwd, candidates);
  const distances: Array<{ candidate: string; distance: number }> = batched ?? new Array(candidates.length);
  let nextCandidateIndex = batched ? candidates.length : 0;
  const checkCandidate = async (): Promise<void> => {
    while (nextCandidateIndex < candidates.length) {
      const index = nextCandidateIndex++;
      const candidate = candidates[index];
      try {
        const distance = await this.withBaseBranchCheck(async () => {
          const result = await this.execGit(cwd, ["merge-base", "HEAD", candidate]);
          const mergeBase = result.stdout.trim();
          if (!mergeBase) return Infinity;
          const countResult = await this.execGit(cwd, ["rev-list", "--count", `${mergeBase}..HEAD`]);
          const parsed = parseInt(countResult.stdout.trim(), 10);
          return Number.isFinite(parsed) ? parsed : Infinity;
        });
        distances[index] = { candidate, distance };
      } catch {
        distances[index] = { candidate, distance: Infinity };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(BASE_BRANCH_CHECK_CONCURRENCY, candidates.length) }, () => checkCandidate()),
  );

  const reachable = distances.filter((d) => d.distance < Infinity);
  if (!reachable.length) {
    return symbolicDefault || preferBaseBranch(currentBranch, upstream, branchNames);
  }

  const HARDCODED_PRIORITY = ["main", "origin/main", "master", "origin/master", "develop", "origin/develop"];
  const tieBreakRank = (name: string): number => {
    if (symbolicDefault && name === symbolicDefault) return 0;
    const idx = HARDCODED_PRIORITY.indexOf(name);
    if (idx >= 0) return 1 + idx; // 1..6
    if (upstream && name === upstream) return 100;
    return 1000;
  };

  reachable.sort((a, b) => {
    if (a.distance !== b.distance) return a.distance - b.distance;
    const ta = tieBreakRank(a.candidate);
    const tb = tieBreakRank(b.candidate);
    if (ta !== tb) return ta - tb;
    return a.candidate.localeCompare(b.candidate);
  });

  return reachable[0].candidate;
}

/**
 * Every candidate's distance in one process (`%(ahead-behind:HEAD)`, Git 2.41+): "behind" is
 * the commits HEAD has past its fork from the candidate, what merge-base + rev-list --count
 * gave per candidate. Null sends the caller to that per-candidate path.
 */
export async function readBaseBranchDistances(
  this: GitManager,
  cwd: string,
  candidates: string[],
): Promise<Array<{ candidate: string; distance: number }> | null> {
  const counts = await this.readAheadBehindHead(cwd, ["refs/heads", "refs/remotes"]);
  if (!counts || !candidates.some((candidate) => counts.has(candidate))) return null;
  const nearest = Math.min(...candidates.map((candidate) => counts.get(candidate)?.behind ?? Infinity));
  // A candidate with no shared history leaves every HEAD commit "behind"; the old path had no merge-base for it.
  let headCommits = Infinity;
  if (nearest > 0 && Number.isFinite(nearest)) {
    const count = await this.execGit(cwd, ["rev-list", "--count", "HEAD"]).then(
      ({ stdout: total }) => Number(total.trim()),
      () => NaN,
    );
    if (Number.isInteger(count)) headCommits = count;
  }
  return candidates.map((candidate) => {
    const distance = counts.get(candidate)?.behind;
    return { candidate, distance: distance === undefined || distance >= headCommits ? Infinity : distance };
  });
}

/**
 * `ahead` (commits only the ref has) and `behind` (commits only HEAD has) for every ref under
 * `patterns`, keyed by short name, in one process (`%(ahead-behind:HEAD)`, Git 2.41+). Null
 * when that is unavailable, so the caller falls back to one `rev-list` per ref.
 */
/** @internal */
export async function readAheadBehindHead(
  this: GitManager,
  cwd: string,
  patterns: string[],
): Promise<Map<string, { ahead: number; behind: number }> | null> {
  if (!this.aheadBehindSupported) return null;
  let stdout: string;
  try {
    ({ stdout } = await this.execGit(cwd, [
      "for-each-ref",
      "--format=%(refname:short)%09%(ahead-behind:HEAD)",
      ...patterns,
    ]));
  } catch (error) {
    if (error instanceof ProcessCommandError && /unknown field name/i.test(error.stderr))
      this.aheadBehindSupported = false;
    return null;
  }
  const counts = new Map<string, { ahead: number; behind: number }>();
  for (const line of stdout.split(/\r?\n/)) {
    const [name, pair] = line.split("\t");
    const [ahead, behind] = (pair || "").trim().split(/\s+/).map(Number);
    if (name && Number.isInteger(ahead) && Number.isInteger(behind)) counts.set(name, { ahead, behind });
  }
  return counts;
}

export async function withBaseBranchCheck<T>(this: GitManager, operation: () => Promise<T>): Promise<T> {
  if (this.activeBaseBranchChecks >= BASE_BRANCH_CHECK_CONCURRENCY) {
    await new Promise<void>((resolve) => this.baseBranchCheckWaiters.push(resolve));
  } else {
    this.activeBaseBranchChecks += 1;
  }
  try {
    return await operation();
  } finally {
    const next = this.baseBranchCheckWaiters.shift();
    if (next) next();
    else this.activeBaseBranchChecks -= 1;
  }
}

/**
 * Build candidate base branches. Unlike the legacy hardcoded helper this
 * considers ALL refs so a feature branched off another feature can win.
 *
 * On repos with many branches we cap to the 50 most-recently-active ones
 * (sorted by committerdate). Bounded cost is more important than
 * exhaustive coverage — old stale branches are extremely unlikely to be
 * the right base, and we still cover the common cases plus current
 * upstream.
 */
export async function buildExpandedBaseBranchCandidates(
  this: GitManager,
  cwd: string,
  currentBranch: string,
  upstream: string,
  branchNames: string[],
): Promise<string[]> {
  const normalizedCurrent = normalizeBranchName(currentBranch);
  let pool: string[] = (branchNames || []).filter(Boolean);

  if (pool.length > 50) {
    try {
      const result = await this.execGit(cwd, [
        "for-each-ref",
        "--format=%(refname:short)",
        "--sort=-committerdate",
        "--count=50",
        "refs/heads",
        "refs/remotes",
      ]);
      pool = String(result.stdout || "")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      pool = pool.slice(0, 50);
    }
  }

  const seen = new Set<string>();
  const result: string[] = [];
  const add = (name: string): void => {
    if (!name || name.endsWith("/HEAD")) return;
    const norm = normalizeBranchName(name);
    if (!norm || norm === normalizedCurrent || seen.has(norm)) return;
    seen.add(norm);
    result.push(name);
  };

  if (upstream) add(upstream);
  for (const name of pool) add(name);
  return result;
}

export async function getStashCount(this: GitManager, cwd: string): Promise<number> {
  try {
    const result = await this.readCommonMetadata(cwd, "stash", ["stash", "list"]);
    const lines = String(result.stdout || "")
      .split(/\r?\n/)
      .filter(Boolean);
    return lines.length;
  } catch {
    return 0;
  }
}
