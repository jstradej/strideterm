import path from "node:path";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { readFile as fsReadFile, realpath as fsRealpath, stat as fsStat } from "node:fs/promises";
import { execFileText, quotePosixArg } from "./process-utils.js";
import { APP_CONFIG } from "../../config/app-config.js";
import { getLogger, redactSecrets } from "./logger.js";
import { canonicalLockKey } from "./review-git/locks.js";
import {
  DEFAULT_DIFF_STAT,
  DEFAULT_OPERATION_STATE,
  createUnavailableSnapshot,
  toWslPath,
  normalizeBranchName,
  parseIntSafe,
  resolveGitPath,
  parseDiffStatLine,
  mergeDiffStats,
  summarizeNameStatusEntries,
  parseGitLog,
  parseNameStatus,
  parseGitRemotes,
  parseRevListCount,
  parsePorcelainV2,
  parseWorktreeList,
  readBranchList,
  buildOperationState,
  extractErrorMessage,
  inspectWorktreeDirtyState,
  uniqueByPath,
  mapStatusForLegacy,
  getFetchTimestamp,
} from "./git-parsers.js";
import type { OperationProgress, OperationSides, OperationCurrentCommit } from "./git-parsers.js";
import {
  WORKTREE_DIRTY_CACHE_TTL_MS,
  type WorkspaceRef,
  workspaceComparisonBase,
  omitHeavySnapshotFields,
  spellCheckoutRoot,
} from "./git-manager-support.js";
import type { GitManager } from "./git-manager.js";

const log = getLogger("git");

export function getWorkspaceMap(this: GitManager): Record<string, unknown> {
  // Build { [workspaceId]: { primaryRoot, roots: { [rootPath]: snapshot } } }
  // Also duplicate primary snapshot fields at top level for back-compat.
  const snapshotsByWorkspace = new Map<string, Array<Record<string, unknown>>>();
  for (const [key, snapshot] of this.snapshots.entries()) {
    const colonIdx = key.indexOf(":");
    const workspaceId = colonIdx >= 0 ? key.slice(0, colonIdx) : key;
    const entries = snapshotsByWorkspace.get(workspaceId);
    if (entries) entries.push(snapshot);
    else snapshotsByWorkspace.set(workspaceId, [snapshot]);
  }

  const result: Record<string, unknown> = {};
  for (const [workspaceId, snapshotEntries] of snapshotsByWorkspace) {
    const primarySnapshot = snapshotEntries[0];
    if (snapshotEntries.length === 1 && !snapshotEntries[0]?.rootPath) {
      // Single-root back-compat: emit flat snapshot (no roots map)
      result[workspaceId] = primarySnapshot;
    } else {
      // Multi-root: emit structured object
      const roots: Record<string, unknown> = {};
      let primaryRoot = "";
      for (const snap of snapshotEntries) {
        const rp = String(snap?.rootPath || snap?.cwd || "");
        if (rp) {
          roots[rp] = snap;
          if (!primaryRoot) primaryRoot = rp;
        }
      }
      // Back-compat: expose the primary root's fields at the top level, but
      // NOT its heavy per-root arrays (log, diffs, worktree lists…). Those are
      // only ever read through the resolved root (`roots[activeRoot]`), so
      // duplicating them here doubled the primary snapshot's size for every
      // multi-root workspace. Keep the scalar/summary fields for any incidental
      // top-level access; the heavy data lives once, in `roots[primaryRoot]`.
      result[workspaceId] = {
        ...omitHeavySnapshotFields(primarySnapshot),
        primaryRoot,
        roots,
      };
    }
  }
  return result;
}

export function getProjectMap(this: GitManager): Record<string, unknown> {
  return this.getWorkspaceMap();
}

export function getSnapshot(
  this: GitManager,
  workspaceId: string,
  rootPath: string | null = null,
): Record<string, unknown> | null {
  if (rootPath) {
    return this.snapshots.get(this._cacheKey(workspaceId, rootPath)) || null;
  }
  return this.snapshots.get(workspaceId) || this.getSnapshots(workspaceId)[0] || null;
}

export function getSnapshots(this: GitManager, workspaceId: string): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  for (const [key, value] of this.snapshots.entries()) {
    if (key === workspaceId || key.startsWith(`${workspaceId}:`)) {
      result.push(value);
    }
  }
  return result;
}

export async function getCachedWorktreeDirtyState(
  this: GitManager,
  worktreePath: string,
  fallbackDirty = false,
): Promise<{ dirty: boolean; dirtyCount: number }> {
  const cacheKey = path.resolve(worktreePath);
  const cached = this.worktreeDirtyCache.get(cacheKey);
  const now = this.now().getTime();

  if (cached && now - cached.at < WORKTREE_DIRTY_CACHE_TTL_MS) {
    return cached.value;
  }

  const value = await inspectWorktreeDirtyState(this.execGit.bind(this), worktreePath, fallbackDirty);
  this.worktreeDirtyCache.set(cacheKey, { at: now, value });
  return value;
}

/**
 * Resolve "last activity" for a worktree as a Unix timestamp (ms).
 *
 * We don't want a per-worktree subprocess on every snapshot, so we use the
 * mtime of the worktree's HEAD pointer file. Git updates HEAD on commit,
 * checkout, reset and friends — close enough to "last user activity" for
 * the worktree picker without burning a `git log -1` per row.
 *
 * Falls back to the worktree directory's own mtime, then to 0 (unknown).
 */
export async function getWorktreeLastActivity(
  this: GitManager,
  worktreePath: string,
  gitCommonDir: string,
  isMain: boolean,
): Promise<number> {
  const candidates: string[] = [];
  const safePath = String(worktreePath || "");
  if (!safePath) return 0;

  if (isMain) {
    if (gitCommonDir) candidates.push(path.join(gitCommonDir, "HEAD"));
    candidates.push(path.join(safePath, ".git", "HEAD"));
  } else {
    // Linked worktrees keep their HEAD inside <commonDir>/worktrees/<name>/HEAD.
    const wtName = path.basename(safePath);
    if (gitCommonDir && wtName) candidates.push(path.join(gitCommonDir, "worktrees", wtName, "HEAD"));
    // Some setups use a plain .git file pointing into the common dir; if that
    // exists, its mtime is a reasonable proxy too.
    candidates.push(path.join(safePath, ".git"));
  }
  candidates.push(safePath);

  const { stat } = await import("node:fs/promises");
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (info.mtimeMs) return Math.floor(info.mtimeMs);
    } catch {
      // try next
    }
  }
  return 0;
}

/**
 * Newest write to the worktree as an ISO string (or null). Combines the
 * HEAD/worktree mtime already gathered for the current worktree (commits,
 * checkouts, top-level add/remove) with the mtimes of uncommitted dirty
 * files, so a plain edit to an existing tracked file still counts as a
 * "change". Stats are capped so a massively dirty tree can't stall the
 * snapshot. Feeds the relative "last change" chip on the sidebar card.
 */
export async function computeLastChangeAt(
  this: GitManager,
  root: string,
  baseMs: number,
  dirtyEntries: Array<{ path?: string }>,
): Promise<string | null> {
  let bestMs = baseMs > 0 ? baseMs : 0;
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const entry of dirtyEntries) {
    const rel = entry?.path;
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    paths.push(rel);
    if (paths.length >= 500) break;
  }
  if (paths.length) {
    const { stat } = await import("node:fs/promises");
    await Promise.all(
      paths.map(async (rel) => {
        try {
          const info = await stat(path.join(root, rel));
          if (info.mtimeMs > bestMs) bestMs = Math.floor(info.mtimeMs);
        } catch {
          // file vanished mid-snapshot or unreadable — skip
        }
      }),
    );
  }
  return bestMs > 0 ? new Date(bestMs).toISOString() : null;
}

export async function detectLazygit(
  this: GitManager,
  workspace: WorkspaceRef,
  rootPath: string | null = null,
): Promise<Record<string, unknown>> {
  const cwd = rootPath || workspace.cwd;
  const hostBinary = this.resolveLazygitBinary();
  try {
    await execFileText(hostBinary, ["--version"], { cwd, timeout: 5000 });
    return {
      available: true,
      backend: "host",
      error: "",
      launch: {
        file: hostBinary,
        args: [],
      },
    };
  } catch {
    // Fall through to WSL detection.
  }

  const wslCwd = toWslPath(cwd || "");
  if (!wslCwd) {
    return {
      available: false,
      backend: null,
      error: "Lazygit was not found on Windows PATH.",
      launch: null,
    };
  }

  try {
    await execFileText("wsl.exe", ["-e", "sh", "-lc", "command -v lazygit >/dev/null 2>&1 && lazygit --version"], {
      timeout: 5000,
    });
    return {
      available: true,
      backend: "wsl",
      error: "",
      launch: {
        file: "wsl.exe",
        args: ["-e", "sh", "-lc", `cd ${quotePosixArg(wslCwd)} && exec lazygit`],
      },
    };
  } catch {
    return {
      available: false,
      backend: null,
      error: "Lazygit was not found on Windows PATH or inside WSL.",
      launch: null,
    };
  }
}

export function resolveLazygitBinary(this: GitManager): string {
  const wingetRoot = path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Packages");
  if (wingetRoot && existsSync(wingetRoot)) {
    const packageDir = readdirSync(wingetRoot, { withFileTypes: true }).find(
      (entry) => entry.isDirectory() && entry.name.startsWith(APP_CONFIG.git.lazygitWingetPackagePrefix),
    );
    if (packageDir) {
      const binaryPath = path.join(wingetRoot, packageDir.name, "lazygit.exe");
      if (existsSync(binaryPath)) {
        return binaryPath;
      }
    }
  }

  return "lazygit";
}

export async function _inspectRoot(
  this: GitManager,
  workspace: WorkspaceRef,
  rootPath: string | null,
  reuseStatus?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  this.cacheMetrics.fullReads++;
  if (!workspace || workspace.kind === "docker" || !rootPath) {
    return createUnavailableSnapshot(
      workspace || { id: "", cwd: "" },
      "Git metadata is available only for file-backed workspaces.",
    );
  }

  try {
    const rootResult = await this.execGit(rootPath, ["rev-parse", "--show-toplevel"]);
    const root = rootResult.stdout.trim();
    const [realRequested, realRoot] = await Promise.all(
      [rootPath, root].map((value) => fsRealpath(value).catch(() => "")),
    );
    const spelled = realRequested && realRoot ? await spellCheckoutRoot(rootPath, realRequested, realRoot) : root;
    const checkoutRoot = canonicalLockKey(spelled) === canonicalLockKey(realRoot || root) ? root : spelled;
    // Git reports relative config origins against the checkout root, including for a subdirectory workspace.
    const configurationToken = await this.readConfigurationToken(realRoot || root || rootPath, true);
    // Batch every independent read into one Promise.all. Previously
    // getStashCount and the two readDiffStat calls ran sequentially after
    // this block — they don't depend on parsed status, so moving them up
    // shortens the per-workspace inspect chain by three awaits per
    // refreshGit cycle.
    const [
      branchResult,
      remoteResult,
      commitCountResult,
      statusV2Result,
      logResult,
      lazygit,
      gitDirResult,
      gitCommonDirResult,
      worktreeListResult,
      branchListResult,
      headOidResult,
      refsTokenResult,
      stashCount,
      stagedDiffStat,
      unstagedDiffStat,
    ] = await Promise.all([
      this.execGit(rootPath, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => ({
        stdout: "HEAD",
        stderr: "",
      })),
      this.execGit(rootPath, ["remote", "-v"]).catch(() => ({ stdout: "", stderr: "" })),
      this.execGit(rootPath, ["rev-list", "--count", "HEAD"]).catch(() => ({ stdout: "0", stderr: "" })),
      // -uall: without it a new directory is one `?? dir/` entry that the
      // Changes tree renders as an empty file instead of listing its files.
      reuseStatus ? Promise.resolve({ stdout: "", stderr: "" }) : this.readStatus(rootPath),
      this.execGit(rootPath, [
        "log",
        "--date=relative",
        "--pretty=format:%h%x09%ad%x09%an%x09%d%x09%s",
        "-n",
        String(APP_CONFIG.git.recentLogLimit),
      ]).catch(() => ({ stdout: "", stderr: "" })),
      this.detectLazygit(workspace, rootPath),
      this.execGit(rootPath, ["rev-parse", "--git-dir"]).catch(() => ({ stdout: ".git", stderr: "" })),
      this.execGit(rootPath, ["rev-parse", "--git-common-dir"]).catch(() => ({ stdout: ".git", stderr: "" })),
      this.readCommonMetadata(rootPath, "worktrees", ["worktree", "list", "--porcelain"]).catch(() => ({
        stdout: "",
        stderr: "",
      })),
      this.readCommonMetadata(rootPath, "branches", [
        "for-each-ref",
        "--format=%(refname:short)",
        "refs/heads",
        "refs/remotes",
      ]).catch(() => ({ stdout: "", stderr: "" })),
      this.execGit(rootPath, ["rev-parse", "--verify", "HEAD"]).catch(() => ({ stdout: "", stderr: "" })),
      this.execGit(rootPath, ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs"]).catch(() => ({
        stdout: "",
        stderr: "",
      })),
      this.getStashCount(rootPath),
      reuseStatus
        ? Promise.resolve(
            (reuseStatus.changes as Record<string, { diffStat: typeof DEFAULT_DIFF_STAT }>)?.staged?.diffStat || {
              ...DEFAULT_DIFF_STAT,
            },
          )
        : this.readDiffStat(rootPath, ["diff", "--cached", "--shortstat"]),
      reuseStatus
        ? Promise.resolve(
            (reuseStatus.changes as Record<string, { diffStat: typeof DEFAULT_DIFF_STAT }>)?.unstaged?.diffStat || {
              ...DEFAULT_DIFF_STAT,
            },
          )
        : this.readDiffStat(rootPath, ["diff", "--shortstat"]),
    ]);

    const gitDir = resolveGitPath(rootPath, gitDirResult.stdout);
    const gitCommonDir = resolveGitPath(rootPath, gitCommonDirResult.stdout);
    const parsedStatus = reuseStatus
      ? {
          ...parsePorcelainV2(""),
          branch: String(reuseStatus.branch || ""),
          upstream: String(reuseStatus.upstream || ""),
          upstreamGone: reuseStatus.upstreamGone === true,
          aheadCount: Number(reuseStatus.aheadCount || 0),
          behindCount: Number(reuseStatus.behindCount || 0),
          staged: (reuseStatus.staged || []) as ReturnType<typeof parsePorcelainV2>["staged"],
          unstaged: (reuseStatus.unstaged || []) as ReturnType<typeof parsePorcelainV2>["unstaged"],
          untracked: (reuseStatus.untracked || []) as ReturnType<typeof parsePorcelainV2>["untracked"],
          conflicts: (reuseStatus.conflicts || []) as ReturnType<typeof parsePorcelainV2>["conflicts"],
        }
      : parsePorcelainV2(statusV2Result.stdout);
    const staged = parsedStatus.staged;
    const unstaged = parsedStatus.unstaged;
    const untracked = parsedStatus.untracked;
    const conflicts = parsedStatus.conflicts;
    const dirtyCount = uniqueByPath([...staged, ...unstaged, ...untracked, ...conflicts]).length;
    const status = mapStatusForLegacy(staged, unstaged, untracked);
    const worktrees = parseWorktreeList(worktreeListResult.stdout);
    const mainWorktree = worktrees[0] || null;
    const branchNames = readBranchList(branchListResult.stdout);
    const branch =
      parsedStatus.branch && parsedStatus.branch !== "(detached)"
        ? parsedStatus.branch
        : branchResult.stdout.trim() || "HEAD";
    const upstream = parsedStatus.upstream || (await this.readUpstream(rootPath));
    // Only the parser knows the upstream ref is missing; the readUpstream fallback never reports it.
    const upstreamGone = Boolean(parsedStatus.upstream) && parsedStatus.upstreamGone;
    const reviewBaseRef = workspaceComparisonBase(workspace);
    const parsedRemotes = Object.fromEntries(
      Object.entries(parseGitRemotes(remoteResult.stdout)).map(([name, value]) => {
        let safe = value;
        try {
          const url = new URL(value);
          if (url.username || url.password) {
            url.username = "";
            url.password = "";
            safe = url.toString();
          }
        } catch {
          /* scp-style Git URLs have no embedded HTTP credentials */
        }
        return [name, redactSecrets(safe)];
      }),
    );
    // Surface the symbolic default branch on the snapshot — every consumer
    // (History, MergeBack, Compare picker on every tab) should be able to
    // read it without first running listBranches.
    const symbolicDefaultFull = await this.readSymbolicDefaultRemoteBranch(rootPath, parsedRemotes);
    let defaultRemoteName = "";
    let defaultBranchShort = "";
    if (symbolicDefaultFull) {
      // Split "origin/master" → ("origin", "master"). The remote name is
      // the prefix that matches an actual remote — handles remotes whose
      // names contain a slash by checking longest-prefix-first.
      const remoteKeys = Object.keys(parsedRemotes || {}).filter((k) => k && !k.includes(":"));
      remoteKeys.sort((a, b) => b.length - a.length);
      for (const r of remoteKeys) {
        if (symbolicDefaultFull.startsWith(`${r}/`)) {
          defaultRemoteName = r;
          defaultBranchShort = symbolicDefaultFull.slice(r.length + 1);
          break;
        }
      }
    }
    const baseBranch = reviewBaseRef
      ? `origin/${reviewBaseRef}`
      : await this.detectBestBaseBranch(
          rootPath,
          branch,
          upstream,
          branchNames,
          parsedRemotes,
          symbolicDefaultFull, // already resolved above; thread through to skip duplicate symbolic-ref calls
        );
    // readBaseComparison depends on baseBranch (resolved just above) so it
    // can't fold into the batched Promise.all up top; stashCount + diffStat
    // already happened there.
    const compareWithBase = await this.readBaseComparison(rootPath, baseBranch, branch);
    const operationState = await this.inspectOperationState(rootPath, {
      gitDir,
      gitCommonDir,
      conflicts: conflicts.map((entry) => entry.path),
    });
    const untrackedDiffStat = summarizeNameStatusEntries(untracked.map((entry) => ({ code: "?", path: entry.path })));
    // Check if this worktree's branch has been merged into the base branch.
    // Only mark as merged if: not the main worktree, not dirty, HEAD is ancestor of baseBranch,
    // and the branch actually had commits (behindCount > 0 means baseBranch moved ahead, e.g. via merge).
    const isMainWorktree =
      worktrees.length > 1 && worktrees[0]?.path && path.resolve(worktrees[0].path) === path.resolve(root);
    let branchMerged = false;
    if (worktrees.length > 1 && !isMainWorktree && baseBranch && branch !== baseBranch && dirtyCount === 0) {
      try {
        await this.execGit(root, ["merge-base", "--is-ancestor", "HEAD", baseBranch]);
        // HEAD is in baseBranch — mark merged if baseBranch is ahead (non-fast-forward merge)
        // or if the workspace was explicitly marked as merged (fast-forward merge case where
        // HEAD and baseBranch point to the same commit, making behindCount === 0)
        const countResult = await this.execGit(root, ["rev-list", "--count", `HEAD..${baseBranch}`]);
        const behindCount = parseInt(countResult.stdout.trim(), 10) || 0;
        branchMerged = behindCount > 0 || !!workspace.branchMerged;
      } catch {
        // exit code 1 = not merged, or command failed — also clears any stale workspace flag
      }
    }

    // Per-sibling branchMerged detection: `git branch --merged <baseBranch>` lists
    // local branches whose tip is reachable from baseBranch (i.e. already merged in).
    // One extra subprocess per snapshot, covered by the 8 s cache.
    let mergedBranchesSet = new Set<string>();
    if (baseBranch && worktrees.length > 1) {
      try {
        const mergedResult = await this.execGit(root, ["branch", "--merged", baseBranch, "--format=%(refname:short)"]);
        mergedBranchesSet = new Set(
          mergedResult.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean),
        );
      } catch {
        // baseBranch not resolvable locally — leave set empty
      }
    }

    const siblingWorktrees = await Promise.all(
      worktrees.map(async (entry, index) => {
        const isCurrent = path.resolve(entry.path) === path.resolve(root);
        const cachedDirty = this.worktreeDirtyCache.get(path.resolve(entry.path));
        const dirtyState = isCurrent
          ? { dirty: dirtyCount > 0, dirtyCount }
          : cachedDirty?.value || { dirty: false, dirtyCount: 0 };
        const lastActivity = isCurrent ? await this.getWorktreeLastActivity(entry.path, gitCommonDir, index === 0) : 0;
        const entryBranch = entry.branch || "";
        return {
          path: entry.path,
          branch: entryBranch || (entry.detached ? "detached" : ""),
          head: entry.head || "",
          isCurrent,
          isMainWorktree: index === 0,
          dirty: dirtyState.dirty,
          dirtyCount: dirtyState.dirtyCount,
          dirtyKnown: isCurrent || Boolean(cachedDirty),
          dirtyStale:
            !isCurrent && (!cachedDirty || this.now().getTime() - cachedDirty.at >= WORKTREE_DIRTY_CACHE_TTL_MS),
          detached: entry.detached,
          bare: entry.bare,
          locked: entry.locked,
          prunable: entry.prunable,
          branchMerged:
            !!entryBranch && !entry.detached && entryBranch !== baseBranch && mergedBranchesSet.has(entryBranch),
          lastActivityMs: lastActivity,
        };
      }),
    );

    this.worktreeDirtyCache.set(path.resolve(root), {
      at: this.now().getTime(),
      value: { dirty: dirtyCount > 0, dirtyCount },
    });

    return {
      workspaceId: workspace.id,
      projectId: workspace.id,
      cwd: rootPath,
      rootPath,
      available: true,
      root: checkoutRoot,
      repository: path.basename(checkoutRoot),
      branch,
      remotes: parsedRemotes,
      commitCount: parseIntSafe(commitCountResult.stdout),
      dirty: dirtyCount > 0,
      dirtyCount,
      status,
      staged,
      unstaged,
      untracked,
      conflicts,
      changes: {
        staged: { name: "Staged", files: staged, diffStat: stagedDiffStat },
        unstaged: { name: "Unstaged", files: [...unstaged, ...conflicts], diffStat: unstagedDiffStat },
        untracked: { name: "Untracked", files: untracked, diffStat: untrackedDiffStat },
      },
      diffStat: mergeDiffStats(stagedDiffStat, unstagedDiffStat, untrackedDiffStat),
      log: parseGitLog(logResult.stdout),
      lazygit,
      gitDir,
      gitCommonDir,
      headOid: headOidResult.stdout.trim(),
      configurationToken,
      stateToken: createHash("sha256")
        .update(`${headOidResult.stdout.trim()}\0${refsTokenResult.stdout}`)
        .digest("hex"),
      isWorktree: worktrees.length > 1,
      isMainWorktree: siblingWorktrees.find((entry) => entry.isCurrent)?.isMainWorktree || false,
      branchMerged,
      worktreePath: checkoutRoot,
      mainWorktreePath: mainWorktree?.path || checkoutRoot,
      siblingWorktrees,
      upstream,
      upstreamGone,
      baseBranch,
      defaultBranch: defaultBranchShort,
      defaultRemote: defaultRemoteName,
      branchNames,
      stashCount,
      aheadCount: parsedStatus.aheadCount,
      behindCount: parsedStatus.behindCount,
      compareWithBase,
      lastFetchAt: getFetchTimestamp(gitCommonDir),
      operationState: operationState.inProgress
        ? buildOperationState({
            kind: operationState.kind,
            conflicts: operationState.conflicts,
            progress: operationState.progress,
            currentCommit: operationState.currentCommit,
            sides: operationState.sides,
          })
        : { ...DEFAULT_OPERATION_STATE, canSkip: false, progress: null, currentCommit: null, sides: null },
      error: "",
      lastUpdatedAt: this.now().toISOString(),
      lastChangeAt: await this.computeLastChangeAt(
        root,
        siblingWorktrees.find((entry) => entry.isCurrent)?.lastActivityMs || 0,
        [...staged, ...unstaged, ...untracked, ...conflicts],
      ),
    };
  } catch (error) {
    const message = extractErrorMessage(error);
    log.warn("git inspect failed", { workspaceId: workspace.id, rootPath, err: redactSecrets(message) });
    return createUnavailableSnapshot(workspace, redactSecrets(message));
  }
}

export async function inspectWorkspaceRoots(
  this: GitManager,
  workspace: WorkspaceRef,
): Promise<{ roots: Array<Record<string, unknown>>; primaryRoot: string }> {
  if (!workspace || workspace.kind === "docker") {
    return { roots: [], primaryRoot: "" };
  }
  const roots = (workspace.gitRoots?.length ? workspace.gitRoots : [workspace.cwd]).filter(Boolean) as string[];
  if (!roots.length) return { roots: [], primaryRoot: "" };
  const snapshots = await Promise.all(roots.map((root) => this._inspectRoot(workspace, root)));
  return { roots: snapshots, primaryRoot: roots[0] };
}

export async function inspectWorkspace(this: GitManager, workspace: WorkspaceRef): Promise<Record<string, unknown>> {
  if (!workspace || workspace.kind === "docker" || !workspace.cwd) {
    return createUnavailableSnapshot(
      workspace || { id: "", cwd: "" },
      "Git metadata is available only for file-backed workspaces.",
    );
  }
  const { roots } = await this.inspectWorkspaceRoots(workspace);
  return roots[0] || createUnavailableSnapshot(workspace, "No git roots detected.");
}

export async function readUpstream(this: GitManager, cwd: string): Promise<string> {
  try {
    const result = await this.execGit(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
    return result.stdout.trim();
  } catch {
    return "";
  }
}

export async function readDiffStat(
  this: GitManager,
  cwd: string,
  args: string[],
): Promise<ReturnType<typeof parseDiffStatLine>> {
  try {
    const result = await this.execGit(cwd, args);
    return parseDiffStatLine(result.stdout.trim());
  } catch {
    return { ...DEFAULT_DIFF_STAT };
  }
}

export async function compareWithBranch(
  this: GitManager,
  workspace: WorkspaceRef | null,
  { baseBranch = "", rootPath = "" }: { baseBranch?: string; rootPath?: string } = {},
): Promise<{ ok: boolean; baseBranch: string; aheadCount: number; behindCount: number; error?: string }> {
  const effectiveCwd = rootPath || workspace?.cwd || "";
  if (!effectiveCwd || !baseBranch) {
    return {
      ok: false,
      baseBranch,
      aheadCount: 0,
      behindCount: 0,
      error: "Working directory or base branch missing",
    };
  }
  try {
    const branchResult = await this.execGit(effectiveCwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const currentBranch = branchResult.stdout.trim();
    if (!currentBranch || currentBranch === "HEAD") {
      return { ok: false, baseBranch, aheadCount: 0, behindCount: 0, error: "Detached HEAD" };
    }
    if (normalizeBranchName(baseBranch) === normalizeBranchName(currentBranch)) {
      return { ok: true, baseBranch, aheadCount: 0, behindCount: 0 };
    }
    const result = await this.execGit(effectiveCwd, ["rev-list", "--left-right", "--count", `HEAD...${baseBranch}`]);
    const counts = parseRevListCount(result.stdout);
    return {
      ok: true,
      baseBranch,
      aheadCount: counts.left || 0,
      behindCount: counts.right || 0,
    };
  } catch (error) {
    return {
      ok: false,
      baseBranch,
      aheadCount: 0,
      behindCount: 0,
      error: extractErrorMessage(error),
    };
  }
}

export async function readBaseComparison(
  this: GitManager,
  cwd: string,
  baseBranch: string,
  currentBranch: string,
): Promise<Record<string, unknown>> {
  if (!baseBranch) {
    return {
      baseBranch: "",
      aheadCount: 0,
      behindCount: 0,
      commits: [],
      files: [],
      diffStat: { ...DEFAULT_DIFF_STAT },
      potentialConflicts: [],
      baseChangedFiles: [],
    };
  }

  if (normalizeBranchName(baseBranch) === normalizeBranchName(currentBranch)) {
    return {
      baseBranch,
      aheadCount: 0,
      behindCount: 0,
      commits: [],
      files: [],
      diffStat: { ...DEFAULT_DIFF_STAT },
      potentialConflicts: [],
      baseChangedFiles: [],
    };
  }

  const compareTarget = baseBranch;
  const [countResult, logResult, filesResult, diffStatResult] = await Promise.all([
    this.execGit(cwd, ["rev-list", "--left-right", "--count", `HEAD...${compareTarget}`]).catch(() => ({
      stdout: "0\t0",
      stderr: "",
    })),
    this.execGit(cwd, [
      "log",
      "--date=relative",
      "--pretty=format:%h%x09%ad%x09%an%x09%d%x09%s",
      "-n",
      String(APP_CONFIG.git.recentLogLimit),
      `${compareTarget}..HEAD`,
    ]).catch(() => ({ stdout: "", stderr: "" })),
    this.execGit(cwd, ["diff", "--name-status", `${compareTarget}...HEAD`]).catch(() => ({ stdout: "", stderr: "" })),
    this.execGit(cwd, ["diff", "--shortstat", `${compareTarget}...HEAD`]).catch(() => ({ stdout: "", stderr: "" })),
  ]);

  const counts = parseRevListCount(countResult.stdout);
  const files = parseNameStatus(filesResult.stdout);
  const diffStatSummary = parseDiffStatLine(diffStatResult.stdout.trim());
  const fileSummary = summarizeNameStatusEntries(files);

  const branchFilePaths = new Set(files.map((entry) => entry.path));
  let potentialConflicts: string[] = [];
  let baseChangedFiles: string[] = [];
  try {
    const baseChangesResult = await this.execGit(cwd, ["diff", "--name-only", `HEAD...${compareTarget}`]);
    const baseFiles = String(baseChangesResult.stdout || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    baseChangedFiles = baseFiles;
    potentialConflicts = baseFiles.filter((filePath) => branchFilePaths.has(filePath));
  } catch {
    // base comparison failed, skip conflict detection
  }

  return {
    baseBranch,
    aheadCount: counts.left,
    behindCount: counts.right,
    commits: parseGitLog(logResult.stdout),
    files,
    diffStat: {
      ...fileSummary,
      insertions: diffStatSummary.insertions,
      deletions: diffStatSummary.deletions,
    },
    potentialConflicts,
    baseChangedFiles,
  };
}

export async function inspectOperationState(
  this: GitManager,
  cwd: string,
  {
    gitDir,
    gitCommonDir,
    conflicts: suppliedConflicts,
  }: { gitDir: string; gitCommonDir: string; conflicts?: string[] },
): Promise<{
  kind: string;
  inProgress: boolean;
  conflicts: string[];
  progress: OperationProgress | null;
  currentCommit: OperationCurrentCommit | null;
  sides: OperationSides | null;
}> {
  const mergeHeadPath = path.join(gitDir, "MERGE_HEAD");
  const cherryPickHeadPath = path.join(gitDir, "CHERRY_PICK_HEAD");
  const rebaseMergePath = path.join(gitDir, "rebase-merge");
  const rebaseApplyPath = path.join(gitDir, "rebase-apply");
  const bisectPath = path.join(gitDir || gitCommonDir, "BISECT_LOG");
  const conflicts = suppliedConflicts ?? (await this.readConflicts(cwd));
  const [merging, cherryPicking, rebasingMerge, rebasingApply, bisecting] = await Promise.all(
    [mergeHeadPath, cherryPickHeadPath, rebaseMergePath, rebaseApplyPath, bisectPath].map((filename) =>
      fsStat(filename).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
          throw error;
        },
      ),
    ),
  );

  const readGitFile = async (filePath: string): Promise<string> => {
    try {
      return (await fsReadFile(filePath, "utf-8")).trim();
    } catch {
      return "";
    }
  };

  if (merging) {
    const mergeHead = await readGitFile(mergeHeadPath);
    const mergeMsg = await readGitFile(path.join(gitDir, "MERGE_MSG"));
    let branch = "";
    try {
      const r = await this.execGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
      branch = r.stdout.trim();
    } catch {
      /* empty */
    }
    let mergeBranch = "";
    try {
      const r = await this.execGit(cwd, ["name-rev", "--name-only", mergeHead]);
      mergeBranch = r.stdout.trim().replace(/~\d+$/, "");
    } catch {
      /* empty */
    }
    const subject =
      mergeMsg
        .split(/\r?\n/)[0]
        ?.replace(/^Merge.*?into\s+\S+/, "")
        .trim() || mergeHead.slice(0, 7);
    return {
      kind: "merge",
      inProgress: true,
      conflicts,
      progress: null,
      currentCommit: mergeHead ? { sha: mergeHead.slice(0, 7), subject } : null,
      sides: { ours: branch || "HEAD", theirs: mergeBranch || mergeHead.slice(0, 7) },
    };
  }

  if (rebasingMerge || rebasingApply) {
    const rmDir = rebasingMerge ? rebaseMergePath : rebaseApplyPath;
    const [msgnumStr, endStr, stoppedSha, msgContent, headName, ontoName] = await Promise.all([
      readGitFile(path.join(rmDir, "msgnum")),
      readGitFile(path.join(rmDir, "end")),
      readGitFile(path.join(rmDir, "stopped-sha")),
      readGitFile(path.join(rmDir, "message")),
      readGitFile(path.join(rmDir, "head-name")),
      readGitFile(path.join(rmDir, "onto_name")),
    ]);
    const current = parseInt(msgnumStr, 10) || 0;
    const total = parseInt(endStr, 10) || 0;
    const sha = stoppedSha.slice(0, 7);
    const subject = msgContent.split(/\r?\n/)[0] || sha;
    // rebase semantics: HEAD=new base (ours), replayed commit=theirs
    const oursLabel = headName.replace(/^refs\/heads\//, "") || "HEAD";
    const theirsLabel = ontoName || sha || "commit";
    return {
      kind: "rebase",
      inProgress: true,
      conflicts,
      progress: current && total ? { current, total } : null,
      currentCommit: sha ? { sha, subject } : null,
      sides: { ours: oursLabel, theirs: theirsLabel },
    };
  }

  if (cherryPicking) {
    const cpHead = await readGitFile(cherryPickHeadPath);
    let subject = "";
    try {
      const r = await this.execGit(cwd, ["log", "-1", "--format=%s", cpHead]);
      subject = r.stdout.trim();
    } catch {
      /* empty */
    }
    let branch = "";
    try {
      const r = await this.execGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
      branch = r.stdout.trim();
    } catch {
      /* empty */
    }
    return {
      kind: "cherry-pick",
      inProgress: true,
      conflicts,
      progress: null,
      currentCommit: cpHead ? { sha: cpHead.slice(0, 7), subject: subject || cpHead.slice(0, 7) } : null,
      sides: { ours: branch || "HEAD", theirs: cpHead.slice(0, 7) },
    };
  }

  if (bisecting) {
    return { kind: "bisect", inProgress: true, conflicts, progress: null, currentCommit: null, sides: null };
  }

  return { kind: "idle", inProgress: false, conflicts: [], progress: null, currentCommit: null, sides: null };
}

export async function readConflicts(this: GitManager, cwd: string): Promise<string[]> {
  try {
    const result = await this.execGit(cwd, ["diff", "--name-only", "--diff-filter=U"]);
    return String(result.stdout || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function createLazygitLaunch(
  this: GitManager,
  workspaceId: string,
  rootPath: string | null = null,
): { file: string; args: string[] } | null {
  const snapshot = this.getSnapshot(workspaceId, rootPath);
  const lazygit = snapshot?.lazygit as { launch?: { file: string; args: string[] } } | undefined;
  return lazygit?.launch ? { file: lazygit.launch.file, args: [...lazygit.launch.args] } : null;
}
