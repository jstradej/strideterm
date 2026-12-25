import path from "node:path";
import { createHash } from "node:crypto";
import { readFile as fsReadFile, realpath as fsRealpath, stat as fsStat } from "node:fs/promises";
import { ProcessCommandError } from "./process-utils.js";
import { timedGitRead } from "./git-read-progress.js";
import { getLogger, redactSecrets } from "./logger.js";
import { sharedReviewGitLocks } from "./review-git/locks.js";
import { GitCheckoutWatch, type GitInvalidationScope } from "./git-checkout-watch.js";
import { type GitReadPriority } from "./git-process-scheduler.js";
import type { GitCacheEntry } from "./git-cache-store.js";
import { enforceGitSnapshotBudget } from "./git-cache-budget.js";
import {
  DEFAULT_OPERATION_STATE,
  createUnavailableSnapshot,
  resolveGitPath,
  mergeDiffStats,
  summarizeNameStatusEntries,
  parseRevListCount,
  parsePorcelainV2,
  buildOperationState,
  extractErrorMessage,
  uniqueByPath,
  mapStatusForLegacy,
} from "./git-parsers.js";
import {
  SHARED_REF_READ_MAX_AGE_MS,
  SHARED_REF_READ_REPOSITORIES,
  describeSnapshotState,
  snapshotRevision,
  type GitExecResult,
  type CheckoutIdentity,
  type WorkspaceRef,
  workspaceSnapshotContext,
  spellCheckoutRoot,
} from "./git-manager-support.js";
import type { GitManager } from "./git-manager.js";

const log = getLogger("git");

export function invalidateSnapshotCache(
  this: GitManager,
  workspaceId: string | null = null,
  rootPath: string | null = null,
  scope: GitInvalidationScope = "all",
): void {
  if (!workspaceId) {
    for (const key of new Set([
      ...this.snapshotCache.keys(),
      ...this.snapshots.keys(),
      ...this.workspaceFlightKeys.keys(),
    ])) {
      this.inspectGenerations.set(key, (this.inspectGenerations.get(key) || 0) + 1);
      const physicalKey = this.workspacePhysicalKeys.get(key);
      if (physicalKey) this.mergeDirtyScope(physicalKey, scope);
      if (physicalKey) this.physicalGenerations.set(physicalKey, (this.physicalGenerations.get(physicalKey) || 0) + 1);
    }
    this.snapshotCache.clear();
    this.physicalSnapshotCache.clear();
    return;
  }
  if (rootPath) {
    const key = this._cacheKey(workspaceId, rootPath);
    this.inspectGenerations.set(key, (this.inspectGenerations.get(key) || 0) + 1);
    const physicalKey = this.workspacePhysicalKeys.get(key);
    if (physicalKey) this.markPhysicalDirty(physicalKey, scope);
    this.snapshotCache.delete(key);
  } else {
    // Delete all cache entries for this workspace (prefix match)
    const dirtiedPhysicalKeys = new Set<string>();
    for (const key of new Set([
      ...this.snapshotCache.keys(),
      ...this.snapshots.keys(),
      ...this.workspaceFlightKeys.keys(),
    ])) {
      if (key === workspaceId || key.startsWith(`${workspaceId}:`)) {
        this.inspectGenerations.set(key, (this.inspectGenerations.get(key) || 0) + 1);
        const physicalKey = this.workspacePhysicalKeys.get(key);
        if (physicalKey && !dirtiedPhysicalKeys.has(physicalKey)) {
          dirtiedPhysicalKeys.add(physicalKey);
          this.markPhysicalDirty(physicalKey, scope);
        }
        this.snapshotCache.delete(key);
      }
    }
    for (const key of this.snapshots.keys())
      if (key === workspaceId || key.startsWith(`${workspaceId}:`))
        this.inspectGenerations.set(key, (this.inspectGenerations.get(key) || 0) + 1);
    for (const key of this.inspectFlights.keys())
      if (key === workspaceId || key.startsWith(`${workspaceId}:`))
        this.inspectGenerations.set(key, (this.inspectGenerations.get(key) || 0) + 1);
    for (const [workspaceKey, flightKey] of this.workspaceFlightKeys)
      if (workspaceKey === workspaceId || workspaceKey.startsWith(`${workspaceId}:`))
        this.inspectGenerations.set(workspaceKey, (this.inspectGenerations.get(workspaceKey) || 0) + 1);
  }
}

export function bumpContentRevision(this: GitManager, workspaceId: string, rootPath: string): void {
  const physicalKey = this.workspacePhysicalKeys.get(this._cacheKey(workspaceId, rootPath));
  if (physicalKey)
    this.physicalContentRevisions.set(physicalKey, (this.physicalContentRevisions.get(physicalKey) || 0) + 1);
}

export function invalidatePhysicalSnapshots(this: GitManager, physicalKey: string): void {
  for (const key of this.physicalSnapshotCache.keys())
    if (key === physicalKey || key.startsWith(`${physicalKey}|`)) this.physicalSnapshotCache.delete(key);
}

export function markPhysicalDirty(this: GitManager, physicalKey: string, scope: "status" | "refs" | "all"): void {
  this.mergeDirtyScope(physicalKey, scope);
  this.physicalGenerations.set(physicalKey, (this.physicalGenerations.get(physicalKey) || 0) + 1);
  this.invalidatePhysicalSnapshots(physicalKey);
  for (const [workspaceKey, key] of this.workspacePhysicalKeys) {
    if (key === physicalKey) this.snapshotCache.delete(workspaceKey);
  }
}

export function mergeDirtyScope(this: GitManager, physicalKey: string, scope: GitInvalidationScope): void {
  const previous = this.dirtyScopes.get(physicalKey);
  this.dirtyScopes.set(physicalKey, !previous || previous === scope ? scope : "all");
  if (scope !== "status") {
    const common = this.knownBindings.get(physicalKey)?.[0]?.identity.commonDir;
    if (common) {
      this.commonMetadataReads.delete(common);
      this.refsGenerations.set(common, (this.refsGenerations.get(common) || 0) + 1);
    }
  }
}

export function bindingIsCurrent(this: GitManager, workspace: WorkspaceRef, root: string | null): boolean {
  if (this.disposed) return false;
  if (!this.registrationEnabled) return true;
  const registered = this.registeredWorkspaces.get(workspace.id);
  if (!registered) return false;
  if (registered !== workspace && workspaceSnapshotContext(registered) !== workspaceSnapshotContext(workspace))
    return false;
  const roots = registered.gitRoots?.length ? registered.gitRoots : [registered.cwd || null];
  return roots.includes(root || null);
}

/** Every write to the published `snapshots` map, logged when the state the UI shows changes. */
export function publishSnapshot(
  this: GitManager,
  key: string,
  snapshot: Record<string, unknown>,
  source: string,
): void {
  const from = describeSnapshotState(this.snapshots.get(key));
  const to = describeSnapshotState(snapshot);
  this.snapshots.set(key, snapshot);
  if (from !== to)
    log.debug("git snapshot state", {
      workspaceId: snapshot.workspaceId,
      rootPath: snapshot.rootPath || snapshot.cwd || null,
      source,
      from,
      to,
      branch: snapshot.branch || "",
      dirtyCount: snapshot.dirtyCount ?? null,
    });
}

export function snapshotFromCacheEntry(
  this: GitManager,
  workspace: WorkspaceRef,
  root: string | null,
  entry: GitCacheEntry,
): Record<string, unknown> {
  const summary = entry.summary;
  // The disk row is shared by the checkout. Its file status is common to all
  // workspaces, while comparisons can belong to a different PR or quickfix.
  const detail = entry.detail?.workspaceContext === workspaceSnapshotContext(workspace) ? entry.detail : undefined;
  const stored =
    entry.status && typeof entry.status === "object" && !Array.isArray(entry.status)
      ? (entry.status as Record<"staged" | "unstaged" | "untracked" | "conflicts", unknown[] | undefined>)
      : null;
  const files = stored
    ? {
        staged: (stored.staged || []) as ReturnType<typeof parsePorcelainV2>["staged"],
        unstaged: (stored.unstaged || []) as ReturnType<typeof parsePorcelainV2>["unstaged"],
        untracked: (stored.untracked || []) as ReturnType<typeof parsePorcelainV2>["untracked"],
        conflicts: (stored.conflicts || []) as ReturnType<typeof parsePorcelainV2>["conflicts"],
      }
    : null;
  const snapshot: Record<string, unknown> = {
    ...detail,
    workspaceId: workspace.id,
    projectId: workspace.id,
    cwd: root,
    rootPath: root,
    available: true,
    branch: summary.branch || "",
    upstream: summary.upstream || "",
    upstreamGone: summary.upstreamGone === true,
    aheadCount: summary.ahead || 0,
    behindCount: summary.behind || 0,
    dirtyCount: summary.dirtyCount || 0,
    dirty: (summary.dirtyCount || 0) > 0,
    headOid: summary.headOid || "",
    ...(files
      ? {
          ...files,
          status: mapStatusForLegacy(files.staged, files.unstaged, files.untracked),
          ...(detail?.changes
            ? {}
            : {
                changes: {
                  staged: { name: "Staged", files: files.staged },
                  unstaged: { name: "Unstaged", files: [...files.unstaged, ...files.conflicts] },
                  untracked: { name: "Untracked", files: files.untracked },
                },
              }),
        }
      : {}),
    stale: true,
    verified: false,
    cached: true,
    summaryOnly: !detail,
    refreshing: false,
    error: "",
    lastUpdatedAt: new Date(entry.validatedAt).toISOString(),
  };
  snapshot.dataRevision = snapshotRevision(snapshot);
  return snapshot;
}

export async function inspectCached(
  this: GitManager,
  workspace: WorkspaceRef,
  key: string,
  root: string | null,
  now: number,
  retry = 0,
): Promise<Record<string, unknown>> {
  if (!this.bindingIsCurrent(workspace, root)) return createUnavailableSnapshot(workspace);
  const context = workspaceSnapshotContext(workspace);
  const cached = this.snapshotCache.get(key);
  if (
    cached &&
    cached.snapshot.workspaceContext === context &&
    !cached.snapshot.stale &&
    now - cached.at < this.snapshotCacheTtlMs
  ) {
    this.cacheMetrics.hits++;
    return cached.snapshot;
  }
  this.cacheMetrics.misses++;
  const generation = this.inspectGenerations.get(key) || 0;
  let previous = this.snapshots.get(key) || cached?.snapshot;
  if (previous?.workspaceContext !== undefined && previous.workspaceContext !== context) previous = undefined;
  if (!previous && this.bindingIsCurrent(workspace, root)) {
    const loading: Record<string, unknown> = {
      ...createUnavailableSnapshot(workspace),
      rootPath: root,
      refreshing: true,
      stale: true,
      error: "",
    };
    loading.dataRevision = snapshotRevision(loading);
    this.publishSnapshot(key, loading, "cold-refresh");
    this.emit("freshness", { workspaceId: workspace.id, rootPath: root, stale: true, refreshing: true });
  }
  let identity = null as Awaited<ReturnType<GitManager["physicalIdentity"]>> | null;
  if (root) {
    try {
      identity = await this.physicalIdentity(root);
    } catch (error) {
      const message = extractErrorMessage(error);
      if (previous) {
        this.emit("freshness", { workspaceId: workspace.id, rootPath: root, stale: true, error: message });
        return { ...previous, stale: true, refreshError: message };
      }
      log.warn("git identity resolution failed", {
        workspaceId: workspace.id,
        rootPath: root,
        err: redactSecrets(message),
      });
    }
  }
  if (!this.bindingIsCurrent(workspace, root)) return previous || createUnavailableSnapshot(workspace);
  if (identity && previous?.physicalIdentityToken && previous.physicalIdentityToken !== identity.token) {
    const oldPhysicalKey = this.workspacePhysicalKeys.get(key);
    if (oldPhysicalKey)
      this.physicalGenerations.set(oldPhysicalKey, (this.physicalGenerations.get(oldPhysicalKey) || 0) + 1);
    if (oldPhysicalKey) this.invalidatePhysicalSnapshots(oldPhysicalKey);
    this.inspectGenerations.set(key, (this.inspectGenerations.get(key) || 0) + 1);
    this.snapshotCache.delete(key);
    this.snapshots.delete(key);
    previous = undefined;
  }
  if (identity) this.workspacePhysicalKeys.set(key, identity.key);
  if (identity && this.cacheStore && (!previous || previous.verified === false)) {
    const entry = await this.cacheStore
      .read({ checkoutRoot: identity.root, gitDir: identity.gitDir, commonDir: identity.commonDir })
      .catch(() => null);
    if (entry) {
      previous = this.snapshotFromCacheEntry(workspace, root, entry);
      // The inspect usually starts before `hydrateRegisteredWorkspaces` has read the store, and
      // its placeholder then blocks the hydration: list the last-known state now instead of a
      // spinner for the whole verification.
      const published = this.snapshots.get(key);
      if (this.bindingIsCurrent(workspace, root) && (!published || (published.refreshing && !published.available))) {
        this.publishSnapshot(key, previous, "cache-restore");
        this.snapshotCache.set(key, { at: 0, snapshot: previous });
        this.emit("updated", this.getWorkspaceMap());
      }
    } else if (previous?.verified === false) {
      previous = undefined;
      this.snapshots.delete(key);
      this.snapshotCache.delete(key);
    }
  }
  const physicalGeneration = identity ? this.physicalGenerations.get(identity.key) || 0 : 0;
  if (identity && root) {
    const bindings = this.knownBindings.get(identity.key) || [];
    if (!bindings.some((binding) => binding.workspace.id === workspace.id && binding.root === root))
      bindings.push({ workspace, root, identity });
    this.knownBindings.set(identity.key, bindings);
    if (
      this.gitReadPriority.getStore() === "background" &&
      (sharedReviewGitLocks.isCommonHeld(identity.commonDir) ||
        sharedReviewGitLocks.isWorktreeHeld(identity.root) ||
        sharedReviewGitLocks.isWorktreeHeld(identity.checkoutRoot))
    ) {
      return previous
        ? { ...previous, stale: true }
        : { workspaceId: workspace.id, rootPath: root, available: false, stale: true };
    }
  }
  if (
    retry === 0 &&
    ((this.inspectGenerations.get(key) || 0) !== generation ||
      (identity && (this.physicalGenerations.get(identity.key) || 0) !== physicalGeneration))
  )
    return this.inspectCached(workspace, key, root, this.now().getTime(), 1);
  const flightKey = identity ? `${identity.key}|${context}` : key;
  this.workspaceFlightKeys.set(key, flightKey);
  const physicalCached = identity ? this.physicalSnapshotCache.get(flightKey) : null;
  if (
    physicalCached &&
    !physicalCached.snapshot.stale &&
    !physicalCached.snapshot.error &&
    !physicalCached.snapshot.refreshError &&
    now - physicalCached.at < this.snapshotCacheTtlMs
  ) {
    const snapshot = {
      ...physicalCached.snapshot,
      workspaceId: workspace.id,
      projectId: workspace.id,
      cwd: root,
      rootPath: root,
    };
    this.snapshotGenerations.set(snapshot, {
      workspace: generation,
      physicalKey: identity?.key,
      physical: physicalGeneration,
    });
    this.snapshotCache.set(key, { at: physicalCached.at, snapshot });
    if (identity) this.writePersistentSnapshot(identity, snapshot);
    return snapshot;
  }
  const flight = this.inspectFlights.get(flightKey);
  if (flight) this.cacheMetrics.joinedReads++;
  if (flight)
    return flight.then((snapshot) => {
      const currentGeneration = identity ? this.physicalGenerations.get(identity.key) || 0 : 0;
      const invalidated = Boolean(identity) && currentGeneration !== physicalGeneration;
      const projected: Record<string, unknown> = {
        ...snapshot,
        workspaceId: workspace.id,
        projectId: workspace.id,
        cwd: root,
        rootPath: root,
        ...(invalidated ? { stale: true } : {}),
      };
      this.snapshotGenerations.set(projected, {
        workspace: generation,
        physicalKey: identity?.key,
        physical: physicalGeneration,
      });
      if (this.bindingIsCurrent(workspace, root)) {
        this.snapshotCache.set(key, { at: this.now().getTime(), snapshot: projected });
        if (invalidated) {
          if (identity && this.watchedBindings.has(identity.key)) this.scheduleMutationRefresh(identity.key);
        } else if (identity && !projected.error && !projected.refreshError) {
          this.writePersistentSnapshot(identity, projected);
        }
      }
      return projected;
    });
  let consumedScope: GitInvalidationScope | undefined;
  const task = timedGitRead(async () => {
    const scope = identity ? this.dirtyScopes.get(identity.key) : undefined;
    consumedScope = scope;
    if (identity) this.dirtyScopes.delete(identity.key);
    const logMode = (mode: "metadata" | "status" | "full") =>
      log.debug("git refresh mode", {
        workspaceId: workspace.id,
        rootPath: root,
        reason: this.refreshReason.getStore() || "ensure",
        scope: scope || null,
        hasStateToken: Boolean(previous?.stateToken),
        mode,
      });
    if (root && previous?.stateToken && scope === "refs") {
      logMode("metadata");
      return this.refreshMetadata(workspace, root, previous);
    }
    const statusOnly =
      root && previous?.stateToken && !previous.error && scope !== "all"
        ? await this.refreshStatusOnly(workspace, root, previous, identity?.root || root)
        : null;
    logMode(statusOnly ? "status" : "full");
    return statusOnly || this._inspectRoot(workspace, root);
  }, "Git refresh timed out. The repository may be unavailable.")
    .then(async (snapshot) => {
      if (!this.bindingIsCurrent(workspace, root)) return snapshot;
      const invalidated =
        (this.inspectGenerations.get(key) || 0) !== generation ||
        Boolean(identity && (this.physicalGenerations.get(identity.key) || 0) !== physicalGeneration);
      if (invalidated)
        this.emit("freshness", {
          workspaceId: workspace.id,
          rootPath: root,
          stale: true,
          reason: "invalidated-during-refresh",
        });
      const previous = this.snapshots.get(key) || cached?.snapshot;
      const failed = Boolean(snapshot.error) && previous?.available === true && !previous.error;
      const result = failed ? { ...previous, refreshError: snapshot.error, stale: true } : snapshot;
      if (failed)
        this.emit("freshness", { workspaceId: workspace.id, rootPath: root, stale: true, error: snapshot.error });
      const stable: Record<string, unknown> = {
        ...result,
        ...(invalidated ? { stale: true } : {}),
        workspaceContext: context,
        physicalIdentityToken: identity?.token || result.physicalIdentityToken,
        refreshing: false,
        contentRevision: identity ? this.physicalContentRevisions.get(identity.key) || 0 : 0,
      };
      stable.dataRevision = snapshotRevision(stable);
      this.snapshotGenerations.set(stable, {
        workspace: generation,
        physicalKey: identity?.key,
        physical: physicalGeneration,
      });
      this.snapshotCache.set(key, { at: this.now().getTime(), snapshot: stable });
      if (identity && !stable.stale && !stable.error && !stable.refreshError)
        this.physicalSnapshotCache.set(flightKey, {
          at: this.now().getTime(),
          snapshot: stable,
          physicalKey: identity.key,
        });
      if (identity && snapshot.error && consumedScope) this.mergeDirtyScope(identity.key, consumedScope);
      if (identity && invalidated && this.watchedBindings.has(identity.key)) this.scheduleMutationRefresh(identity.key);
      if (identity && !stable.error && !stable.refreshError) this.writePersistentSnapshot(identity, stable);
      return stable;
    })
    .catch((error: unknown) => {
      const message = redactSecrets(extractErrorMessage(error));
      log.warn("git refresh failed", { workspaceId: workspace.id, rootPath: root, err: message });
      if (identity && consumedScope) this.mergeDirtyScope(identity.key, consumedScope);
      return previous
        ? { ...previous, stale: true, refreshError: message }
        : createUnavailableSnapshot(workspace, message);
    })
    .finally(() => {
      if (this.inspectFlights.get(flightKey) === task) this.inspectFlights.delete(flightKey);
      if (this.workspaceFlightKeys.get(key) === flightKey) this.workspaceFlightKeys.delete(key);
    });
  this.inspectFlights.set(flightKey, task);
  return task;
}

export function physicalIdentity(this: GitManager, root: string): Promise<CheckoutIdentity> {
  return timedGitRead(() => this.resolvePhysicalIdentity(root), "Git checkout discovery timed out.", 15_000);
}

export async function resolvePhysicalIdentity(this: GitManager, root: string): Promise<CheckoutIdentity> {
  let cached = this.physicalIdentityCache.get(root);
  if (cached) {
    const identity = await cached;
    const token = await this.identityFilesystemToken(identity.root, identity.gitDir, identity.commonDir);
    if (token === identity.token && !(await this.hasCloserCheckout(root, identity.root))) return identity;
    this.physicalIdentityCache.delete(root);
  }
  cached = this.physicalIdentityCache.get(root);
  if (!cached) {
    cached = (async () => {
      const resolvedRoot = await fsRealpath(root).catch(() => path.resolve(root));
      const [topResult, gitDirResult, commonDirResult] = await Promise.all([
        this.execGit(resolvedRoot, ["rev-parse", "--show-toplevel"]),
        this.execGit(resolvedRoot, ["rev-parse", "--absolute-git-dir"]),
        this.execGit(resolvedRoot, ["rev-parse", "--git-common-dir"]),
      ]);
      if (!topResult?.stdout || !gitDirResult?.stdout || !commonDirResult?.stdout) {
        if (this.execGitImpl)
          return {
            key: resolvedRoot,
            root: resolvedRoot,
            checkoutRoot: path.resolve(root),
            gitDir: path.join(resolvedRoot, ".git"),
            commonDir: path.join(resolvedRoot, ".git"),
            token: resolvedRoot,
          };
        throw new Error("Unable to resolve Git checkout identity.");
      }
      const resolveCanonicalPath = async (value: string): Promise<string> =>
        fsRealpath(value).catch((error) => {
          if (this.execGitImpl) return path.resolve(value);
          throw error;
        });
      const realRoot = await resolveCanonicalPath(topResult.stdout.trim());
      const gitDirValue = gitDirResult?.stdout || ".git";
      const commonDirValue = commonDirResult?.stdout || ".git";
      const gitDir = await resolveCanonicalPath(resolveGitPath(realRoot, gitDirValue));
      const commonDir = await resolveCanonicalPath(resolveGitPath(resolvedRoot, commonDirValue));
      const token = await this.identityFilesystemToken(realRoot, gitDir, commonDir);
      const canonical = [realRoot, gitDir, commonDir, token].join("\0");
      const checkoutRoot = await spellCheckoutRoot(root, resolvedRoot, realRoot);
      return { key: canonical, root: realRoot, checkoutRoot, gitDir, commonDir, token };
    })();
    this.physicalIdentityCache.set(root, cached!);
    if (this.physicalIdentityCache.size > 256)
      this.physicalIdentityCache.delete(this.physicalIdentityCache.keys().next().value!);
    void cached!.catch(() => {
      if (this.physicalIdentityCache.get(root) === cached) this.physicalIdentityCache.delete(root);
    });
  }
  return cached!;
}

export async function hasCloserCheckout(this: GitManager, requested: string, checkout: string): Promise<boolean> {
  let current = await fsRealpath(requested).catch(() => path.resolve(requested));
  const expected = path.resolve(checkout);
  while (path.resolve(current) !== expected) {
    const relative = path.relative(expected, current);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return true;
    try {
      await fsStat(path.join(current, ".git"));
      return true;
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code || "")) throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return true;
    current = parent;
  }
  return false;
}

/** @internal */
export async function workingDirectory(this: GitManager, cwd: string): Promise<string> {
  if (!cwd) return cwd;
  if (this.execGitImpl && !this.physicalIdentityCache.has(cwd)) {
    const realCwd = await fsRealpath(cwd).catch(() => "");
    if (!realCwd) return cwd;
    let current = realCwd;
    while (current) {
      try {
        await fsStat(path.join(current, ".git"));
        return spellCheckoutRoot(cwd, realCwd, current);
      } catch (error) {
        if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code || "")) throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) return cwd;
      current = parent;
    }
  }
  try {
    return (await this.physicalIdentity(cwd)).checkoutRoot;
  } catch (error) {
    if (this.execGitImpl) return cwd;
    throw error;
  }
}

export async function identityFilesystemToken(
  this: GitManager,
  root: string,
  gitDir: string,
  commonDir: string,
): Promise<string> {
  const stamp = async (target: string) => {
    const info = await fsStat(target);
    return `${info.dev}:${info.ino}:${info.birthtimeMs}`;
  };
  const dotGitPath = path.join(root, ".git");
  try {
    const dotGitInfo = await fsStat(dotGitPath);
    let pointer = "";
    if (dotGitInfo.isFile()) pointer = await fsReadFile(dotGitPath, "utf8");
    const [gitStamp, commonStamp] = await Promise.all([stamp(gitDir), stamp(commonDir)]);
    return createHash("sha256")
      .update(`${dotGitInfo.dev}:${dotGitInfo.ino}:${dotGitInfo.birthtimeMs}\0${pointer}\0${gitStamp}\0${commonStamp}`)
      .digest("hex");
  } catch (error) {
    if (this.execGitImpl) return createHash("sha256").update(`${root}\0${gitDir}\0${commonDir}`).digest("hex");
    throw error;
  }
}

export async function hydrateRegisteredWorkspaces(
  this: GitManager,
  workspaces: WorkspaceRef[],
  generation: number,
): Promise<void> {
  if (!this.cacheStore) return;
  const pending: Promise<void>[] = [];
  let changed = false;
  for (const workspace of workspaces) {
    const roots = (workspace.gitRoots?.length ? workspace.gitRoots : [workspace.cwd]).filter(Boolean) as string[];
    for (const root of roots) {
      const key = this._cacheKey(workspace.id, root);
      if (this.snapshots.has(key)) continue;
      pending.push(
        Promise.resolve()
          .then(() => this.cacheStore!.readByRoot(path.resolve(root)))
          .then((entry) => {
            if (
              !entry ||
              generation !== this.registrationGeneration ||
              !this.bindingIsCurrent(workspace, root) ||
              this.snapshots.has(key)
            )
              return;
            const snapshot = this.snapshotFromCacheEntry(workspace, root, entry);
            this.publishSnapshot(key, snapshot, "hydrate");
            this.snapshotCache.set(key, { at: 0, snapshot });
            changed = true;
          })
          .catch(() => {}),
      );
    }
  }
  await Promise.all(pending);
  if (changed && generation === this.registrationGeneration && !this.disposed)
    this.emit("updated", this.getWorkspaceMap());
}

export async function registerWorkspaces(this: GitManager, workspaces: WorkspaceRef[] = []): Promise<void> {
  if (this.disposed) return;
  const generation = ++this.registrationGeneration;
  this.registrationEnabled = true;
  for (const workspace of workspaces) {
    const previous = this.registeredWorkspaces.get(workspace.id);
    if (
      previous &&
      JSON.stringify([previous.cwd, previous.gitRoots, workspaceSnapshotContext(previous)]) !==
        JSON.stringify([workspace.cwd, workspace.gitRoots, workspaceSnapshotContext(workspace)])
    )
      this.invalidateSnapshotCache(workspace.id);
  }
  this.registeredWorkspaces = new Map(
    workspaces.filter((workspace) => workspace?.id).map((workspace) => [workspace.id, workspace]),
  );
  const wanted = new Set<string>();
  const wantedRoots = new Set<string>();
  for (const workspace of workspaces) {
    const roots = workspace.gitRoots?.length ? workspace.gitRoots : [workspace.cwd || null];
    for (const root of roots) {
      wanted.add(this._cacheKey(workspace.id, root));
      if (root) wantedRoots.add(root);
    }
  }
  for (const key of new Set([
    ...this.snapshots.keys(),
    ...this.snapshotCache.keys(),
    ...this.workspacePhysicalKeys.keys(),
  ])) {
    if (wanted.has(key)) continue;
    this.inspectGenerations.set(key, (this.inspectGenerations.get(key) || 0) + 1);
    this.snapshots.delete(key);
    this.snapshotCache.delete(key);
    this.workspacePhysicalKeys.delete(key);
  }
  for (const [key, bindings] of this.knownBindings) {
    const current = bindings.filter(({ workspace, root }) => wanted.has(this._cacheKey(workspace.id, root)));
    if (current.length) this.knownBindings.set(key, current);
    else {
      this.knownBindings.delete(key);
      this.invalidatePhysicalSnapshots(key);
      this.statusReads.delete(key);
    }
  }
  for (const root of this.physicalIdentityCache.keys())
    if (!wantedRoots.has(root)) this.physicalIdentityCache.delete(root);
  const configuredRoots = new Set([...wantedRoots].map((root) => path.resolve(root)));
  for (const bindings of this.knownBindings.values()) configuredRoots.add(path.resolve(bindings[0].identity.root));
  for (const root of this.configurationFiles.keys())
    if (!configuredRoots.has(root)) this.configurationFiles.delete(root);
  for (const key of this.inspectGenerations.keys())
    if (!wanted.has(key) && !this.workspaceFlightKeys.has(key)) this.inspectGenerations.delete(key);
  await this.hydrateRegisteredWorkspaces(workspaces, generation);
}

export async function setInterestedWorkspaces(this: GitManager, workspaces: WorkspaceRef[] = []): Promise<void> {
  if (this.disposed) return;
  const generation = ++this.interestedGeneration;
  this.interestedWorkspaces = workspaces;
  if (!workspaces.length) {
    this.watchedBindings.clear();
    this.checkoutWatch?.setTargets([]);
    return;
  }
  const targets = new Map<
    string,
    { key: string; root: string; gitDir: string; commonDir: string; notRepository?: boolean }
  >();
  const watchedBindings = new Map<string, Array<{ workspace: WorkspaceRef; root: string }>>();
  for (const workspace of workspaces) {
    if (!workspace || workspace.kind === "docker") continue;
    const roots = (workspace.gitRoots?.length ? workspace.gitRoots : [workspace.cwd]).filter(Boolean) as string[];
    for (const root of roots) {
      try {
        const identity = await this.physicalIdentity(root);
        targets.set(identity.key, identity);
        const previous = this.getSnapshot(workspace.id, root);
        if (previous?.physicalIdentityToken && previous.physicalIdentityToken !== identity.token)
          this.invalidateSnapshotCache(workspace.id, root);
        const bindings = watchedBindings.get(identity.key) || [];
        bindings.push({ workspace, root });
        watchedBindings.set(identity.key, bindings);
      } catch {
        const key = `unavailable:${path.resolve(root)}`;
        const hasMetadata = await fsStat(path.join(root, ".git")).then(
          () => true,
          () => false,
        );
        targets.set(key, {
          key,
          root,
          gitDir: path.join(root, ".git"),
          commonDir: path.join(root, ".git"),
          notRepository: !hasMetadata,
        });
        watchedBindings.set(key, [{ workspace, root }]);
      }
    }
  }
  if (generation !== this.interestedGeneration || this.disposed) return;
  this.watchedBindings = watchedBindings;
  this.notRepositoryKeys = new Set(
    [...targets.values()].filter((target) => target.notRepository).map(({ key }) => key),
  );
  this.checkoutWatch ??= new GitCheckoutWatch({
    onInvalidate: (key, scope, paths, reason) => {
      this.logInvalidation(key, scope, paths, reason);
      this.watchReasons.set(key, reason);
      this.markPhysicalDirty(key, scope);
      if ((reason === "watch" || reason === "recovery") && paths.length > 0)
        this.physicalContentRevisions.set(key, (this.physicalContentRevisions.get(key) || 0) + 1);
      for (const { workspace, root } of this.watchedBindings.get(key) || []) {
        this.emit("invalidated", { workspaceId: workspace.id, rootPath: root, scope, paths, reason });
      }
    },
    onRefresh: async (key) => {
      const bindings = this.watchedBindings.get(key) || [];
      if (bindings.length) {
        await this.refreshWorkspaces(
          bindings.map(({ workspace, root }) => ({ ...workspace, cwd: root, gitRoots: [root] })),
          { reason: this.watchReasons.get(key) || "watch" },
        );
        this.watchReasons.delete(key);
        if (this.notRepositoryKeys.has(key))
          void this.setInterestedWorkspaces(this.interestedWorkspaces).catch(() => {});
        for (const { workspace, root } of bindings) {
          const snapshot = this.getSnapshot(workspace.id, root);
          if (snapshot?.refreshError || snapshot?.error)
            throw new Error(String(snapshot.refreshError || snapshot.error));
        }
      }
    },
    classifyIgnored: (target, directories) =>
      this.refreshReason.run("ignore-check", () =>
        this.gitReadPriority.run("background", () => this.ignoredDirectories(target.root, directories)),
      ),
  });
  this.checkoutWatch.setTargets([...targets.values()].map((target) => ({ ...target, key: target.key })));
}

export async function ignoredDirectories(this: GitManager, root: string, directories: string[]): Promise<string[]> {
  const ignored = await this.execGit(root, [
    "-c",
    "core.quotePath=false",
    "check-ignore",
    "--",
    ...directories.map((directory) => `${directory}/`),
  ]).then(
    ({ stdout }) =>
      stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((entry) => entry.replace(/\/$/, "")),
    (error: unknown) => {
      if (error instanceof ProcessCommandError && error.exitCode === 1) return [];
      throw error;
    },
  );
  if (!ignored.length) return [];
  // A force-added file inside an ignored directory is still tracked, and its edits still count.
  const { stdout } = await this.execGit(root, ["ls-files", "-z", "--", ...ignored.map((directory) => `${directory}/`)]);
  const tracked = stdout.split("\0").filter(Boolean);
  return ignored.filter((directory) => !tracked.some((file) => file.startsWith(`${directory}/`)));
}

export function dispose(this: GitManager): void {
  this.disposed = true;
  this.interestedGeneration++;
  this.registrationGeneration++;
  if (this.mutationRefreshTimer) clearTimeout(this.mutationRefreshTimer);
  this.mutationRefreshTimer = null;
  this.mutationRefreshKeys.clear();
  this.checkoutWatch?.dispose();
  this.checkoutWatch = null;
  this.unsubscribeGitLocks?.();
  this.unsubscribeGitLocks = null;
  this.gitProcessScheduler.stopBackground();
  this.watchedBindings.clear();
  this.statusReads.clear();
  this.commonMetadataReads.clear();
  this.sharedRefReads.clear();
  this.configurationFiles.clear();
}

export function getProcessStats(this: GitManager) {
  this.trimRawReadCaches();
  return {
    ...this.gitProcessScheduler.getStats(),
    cache: { ...this.cacheMetrics },
    memory: {
      retainedBytes: this.memoryBudget.retainedBytes,
      rawReadBytes: this.rawReadBytes,
      overBudget: this.memoryBudget.overBudget,
    },
    watches: this.checkoutWatch?.getStats() || { targets: 0, watchers: 0, refreshing: 0 },
  };
}

/** @internal */
export function readStatus(this: GitManager, root: string): Promise<GitExecResult> {
  const background = this.gitReadPriority.getStore() === "background";
  const physical = [...this.knownBindings.entries()].find(([, bindings]) =>
    bindings.some((binding) => path.resolve(binding.root) === path.resolve(root)),
  );
  const key = physical?.[0] || path.resolve(root);
  const generation = this.physicalGenerations.get(key) || 0;
  const cached = this.statusReads.get(key);
  if (
    background &&
    cached &&
    cached.generation === generation &&
    this.now().getTime() - cached.at < this.snapshotCacheTtlMs
  )
    return cached.task;
  const task = this.execGit(root, [
    "--no-optional-locks",
    "status",
    "--porcelain=v2",
    "--branch",
    "-z",
    "--untracked-files=all",
  ]);
  if (background) {
    const entry: { at: number; generation: number; task: Promise<GitExecResult>; bytes?: number } = {
      at: this.now().getTime(),
      generation,
      task,
    };
    this.statusReads.set(key, entry);
    void task.then(
      (result) => {
        entry.bytes = Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr);
        this.trimRawReadCaches();
      },
      () => {},
    );
    void task.catch(() => {
      if (this.statusReads.get(key) === entry) this.statusReads.delete(key);
    });
    if (this.statusReads.size > 128) this.statusReads.delete(this.statusReads.keys().next().value!);
  }
  return task;
}

/** @internal */
export function readConfigurationToken(this: GitManager, root: string, discover: boolean): Promise<string> {
  const key = path.resolve(root);
  const flight = this.configurationFlights.get(key);
  if (flight) return flight;
  const task = (async () => {
    let files = this.configurationFiles.get(key);
    if (!files || discover) {
      const result = await this.execGit(root, [
        "config",
        "--includes",
        "--null",
        "--show-origin",
        "--name-only",
        "--list",
      ]);
      files = [
        ...new Set(
          result.stdout
            .split("\0")
            .filter((part) => part.startsWith("file:"))
            .map((part) => path.resolve(root, part.slice(5))),
        ),
      ].sort();
      this.configurationFiles.set(key, files);
      if (this.configurationFiles.size > 256)
        this.configurationFiles.delete(this.configurationFiles.keys().next().value!);
    }
    const stamps = await Promise.all(
      files.map(async (filename) => {
        try {
          const info = await fsStat(filename);
          return [filename, info.dev, info.ino, info.size, info.mtimeMs];
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [filename, "missing"];
          throw error;
        }
      }),
    );
    return createHash("sha256").update(JSON.stringify(stamps)).digest("hex");
  })().finally(() => {
    if (this.configurationFlights.get(key) === task) this.configurationFlights.delete(key);
  });
  this.configurationFlights.set(key, task);
  return task;
}

/** @internal */
export function readCommonMetadata(
  this: GitManager,
  root: string,
  kind: "branches" | "worktrees" | "stash",
  args: string[],
): Promise<GitExecResult> {
  if (this.gitReadPriority.getStore() !== "background") return this.execGit(root, args);
  const binding = [...this.knownBindings.values()]
    .flat()
    .find((entry) => path.resolve(entry.root) === path.resolve(root));
  if (!binding) return this.execGit(root, args);
  const key = binding.identity.commonDir;
  let reads = this.commonMetadataReads.get(key);
  if (!reads) {
    reads = new Map();
    this.commonMetadataReads.set(key, reads);
  }
  const cached = reads.get(kind);
  if (cached && this.now().getTime() - cached.at < this.snapshotCacheTtlMs) return cached.task;
  const task = this.execGit(root, args);
  const entry: { at: number; task: Promise<GitExecResult>; bytes?: number } = { at: this.now().getTime(), task };
  reads.set(kind, entry);
  void task.then(
    (result) => {
      entry.bytes = Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr);
      this.trimRawReadCaches();
    },
    () => {},
  );
  const owner = reads;
  void task.catch(() => {
    if (owner.get(kind) === entry) owner.delete(kind);
  });
  if (this.commonMetadataReads.size > 256)
    this.commonMetadataReads.delete(this.commonMetadataReads.keys().next().value!);
  return task;
}

/** @internal */
export function sharedCommonDir(this: GitManager, cwd: string): Promise<string | null> {
  return this.physicalIdentity(cwd).then(
    (identity) => identity.commonDir,
    () => null,
  );
}

export function isCommonDirWatched(this: GitManager, commonDir: string): boolean {
  for (const key of this.watchedBindings.keys())
    if (this.knownBindings.get(key)?.[0]?.identity.commonDir === commonDir) return true;
  return false;
}

/**
 * Refs, tags and the worktree list live in the repository's common dir, so every worktree reads the
 * same output. Output that names the worktree the command ran in (`%(HEAD)`, `@{upstream}`) must
 * not be read through here. `worktrees` is reused for the TTL only: a sibling checkout switching
 * branch changes it without any event the watcher of another worktree reports.
 */
/** @internal */
export function readSharedRef(
  this: GitManager,
  commonDir: string | null,
  kind: "heads" | "remotes" | "tags" | "worktrees" | "remote-tags",
  read: () => Promise<GitExecResult>,
  variant = "",
): Promise<GitExecResult> {
  if (!commonDir) return read();
  const key = variant ? `${kind}:${variant}` : kind;
  const now = this.now().getTime();
  const generation = this.refsGenerations.get(commonDir) || 0;
  let reads = this.sharedRefReads.get(commonDir);
  const cached = reads?.get(key);
  if (cached) {
    const age = now - cached.at;
    const reusable =
      kind === "remote-tags"
        ? age < SHARED_REF_READ_MAX_AGE_MS
        : cached.generation === generation &&
          (age < this.snapshotCacheTtlMs ||
            (kind !== "worktrees" && age < SHARED_REF_READ_MAX_AGE_MS && this.isCommonDirWatched(commonDir)));
    if (reusable) return cached.task;
  }
  if (!reads) {
    reads = new Map();
    this.sharedRefReads.set(commonDir, reads);
    if (this.sharedRefReads.size > SHARED_REF_READ_REPOSITORIES)
      this.sharedRefReads.delete(this.sharedRefReads.keys().next().value!);
  }
  const task = read();
  const entry = { generation, at: now, task };
  reads.set(key, entry);
  const owner = reads;
  void task.catch(() => {
    if (owner.get(key) === entry) owner.delete(key);
  });
  return task;
}

/** @internal */
export function dropRemoteTagReads(this: GitManager): void {
  for (const reads of this.sharedRefReads.values())
    for (const key of reads.keys()) if (key.startsWith("remote-tags")) reads.delete(key);
}

export function trimRawReadCaches(this: GitManager): void {
  const entries: Array<{ at: number; bytes: number; remove: () => void }> = [];
  for (const [key, entry] of this.statusReads)
    if (entry.bytes !== undefined)
      entries.push({ at: entry.at, bytes: entry.bytes, remove: () => this.statusReads.delete(key) });
  for (const reads of this.commonMetadataReads.values())
    for (const [kind, entry] of reads)
      if (entry.bytes !== undefined)
        entries.push({ at: entry.at, bytes: entry.bytes, remove: () => reads.delete(kind) });
  let bytes = entries.reduce((total, entry) => total + entry.bytes, 0);
  for (const entry of entries.sort((a, b) => a.at - b.at)) {
    if (bytes <= 8 * 1024 * 1024) break;
    entry.remove();
    bytes -= entry.bytes;
  }
  this.rawReadBytes = bytes;
}

export async function refreshMetadata(
  this: GitManager,
  workspace: WorkspaceRef,
  root: string,
  previous: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  this.cacheMetrics.metadataReads++;
  const headAndBranch = await this.execGit(root, ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"]).catch(() => ({
    stdout: "",
    stderr: "",
  }));
  const [headOid = "", branch = ""] = headAndBranch.stdout.trim().split(/\r?\n/);
  if (headOid !== String(previous.headOid || "") || branch !== String(previous.branch || "")) {
    if (branch !== String(previous.branch || "") && previous.gitCommonDir)
      this.commonMetadataReads.delete(path.resolve(String(previous.gitCommonDir)));
    return this._inspectRoot(workspace, root);
  }
  const snapshot = await this._inspectRoot(workspace, root, previous);
  if (snapshot.upstream && !snapshot.upstreamGone && snapshot.available) {
    const result = await this.execGit(root, ["rev-list", "--left-right", "--count", `HEAD...${snapshot.upstream}`]);
    const counts = parseRevListCount(result.stdout);
    snapshot.aheadCount = counts.left;
    snapshot.behindCount = counts.right;
  }
  return snapshot;
}

export async function refreshStatusOnly(
  this: GitManager,
  workspace: WorkspaceRef,
  root: string,
  previous: Record<string, unknown>,
  configurationRoot: string,
): Promise<Record<string, unknown> | null> {
  this.cacheMetrics.statusReads++;
  try {
    const configurationToken = await this.readConfigurationToken(
      configurationRoot,
      this.refreshReason.getStore() === "poll",
    );
    if (previous.configurationToken && previous.configurationToken !== configurationToken) return null;
    const [head, refs, statusResult, stagedDiffStat, unstagedDiffStat] = await Promise.all([
      this.execGit(root, ["rev-parse", "--verify", "HEAD"]).catch(() => ({ stdout: "", stderr: "" })),
      this.execGit(root, ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs"]).catch(() => ({
        stdout: "",
        stderr: "",
      })),
      this.readStatus(root),
      this.readDiffStat(root, ["--no-optional-locks", "diff", "--cached", "--shortstat"]),
      this.readDiffStat(root, ["--no-optional-locks", "diff", "--shortstat"]),
    ]);
    const stateToken = createHash("sha256").update(`${head.stdout.trim()}\0${refs.stdout}`).digest("hex");
    const parsed = parsePorcelainV2(statusResult.stdout);
    const currentBranch = parsed.branch === "(detached)" ? "HEAD" : parsed.branch;
    if (stateToken !== previous.stateToken || (currentBranch && currentBranch !== previous.branch)) {
      const commonDir = String(previous.gitCommonDir || "");
      if (commonDir) this.commonMetadataReads.delete(path.resolve(commonDir));
      return null;
    }
    const staged = parsed.staged;
    const unstaged = parsed.unstaged;
    const untracked = parsed.untracked;
    const conflicts = parsed.conflicts;
    const untrackedDiffStat = summarizeNameStatusEntries(untracked.map((entry) => ({ code: "?", path: entry.path })));
    const operation = await this.inspectOperationState(root, {
      gitDir: String(previous.gitDir || ""),
      gitCommonDir: String(previous.gitCommonDir || ""),
      conflicts: conflicts.map((entry) => entry.path),
    });
    const dirtyCount = uniqueByPath([...staged, ...unstaged, ...untracked, ...conflicts]).length;
    const previousChanges = (previous.changes || {}) as Record<string, Record<string, unknown>>;
    this.worktreeDirtyCache.set(path.resolve(root), {
      at: this.now().getTime(),
      value: { dirty: dirtyCount > 0, dirtyCount },
    });
    const snapshot: Record<string, unknown> = {
      ...previous,
      branch: parsed.branch && parsed.branch !== "(detached)" ? parsed.branch : previous.branch,
      upstream: parsed.upstream || "",
      upstreamGone: parsed.upstreamGone,
      aheadCount: parsed.aheadCount,
      behindCount: parsed.behindCount,
      dirty: dirtyCount > 0,
      dirtyCount,
      status: mapStatusForLegacy(staged, unstaged, untracked),
      staged,
      unstaged,
      untracked,
      conflicts,
      operationState: operation.inProgress
        ? buildOperationState(operation)
        : { ...DEFAULT_OPERATION_STATE, canSkip: false, progress: null, currentCommit: null, sides: null },
      stale: false,
      verified: true,
      cached: false,
      refreshError: "",
      changes: {
        ...previousChanges,
        staged: { ...(previousChanges.staged || {}), files: staged, diffStat: stagedDiffStat },
        unstaged: {
          ...(previousChanges.unstaged || {}),
          files: [...unstaged, ...conflicts],
          diffStat: unstagedDiffStat,
        },
        untracked: { ...(previousChanges.untracked || {}), files: untracked, diffStat: untrackedDiffStat },
      },
      diffStat: mergeDiffStats(stagedDiffStat, unstagedDiffStat, untrackedDiffStat),
      lastUpdatedAt: this.now().toISOString(),
      contentRevision: this.workspacePhysicalKeys.get(this._cacheKey(workspace.id, root))
        ? this.physicalContentRevisions.get(this.workspacePhysicalKeys.get(this._cacheKey(workspace.id, root))!) || 0
        : 0,
    };
    return snapshot;
  } catch {
    return null;
  }
}

export function writePersistentSnapshot(
  this: GitManager,
  identity: { root: string; gitDir: string; commonDir: string },
  snapshot: Record<string, unknown>,
): void {
  if (!this.cacheStore || snapshot.stale) return;
  const entry: GitCacheEntry = {
    checkoutRoot: identity.root,
    gitDir: identity.gitDir,
    commonDir: identity.commonDir,
    rootAliases: [path.resolve(String(snapshot.rootPath || snapshot.cwd || identity.root))],
    validatedAt: this.now().getTime(),
    revision: String(snapshot.dataRevision || ""),
    summary: {
      branch: String(snapshot.branch || ""),
      upstream: String(snapshot.upstream || ""),
      upstreamGone: snapshot.upstreamGone === true,
      ahead: Number(snapshot.aheadCount || 0),
      behind: Number(snapshot.behindCount || 0),
      dirtyCount: Number(snapshot.dirtyCount || 0),
      headOid: String(snapshot.headOid || ""),
    },
    status: {
      staged: snapshot.staged || [],
      unstaged: snapshot.unstaged || [],
      untracked: snapshot.untracked || [],
      conflicts: snapshot.conflicts || [],
    },
    detail: snapshot,
  };
  entry.revision = createHash("sha256")
    .update(
      JSON.stringify({
        summary: entry.summary,
        status: entry.status,
        stateToken: snapshot.stateToken,
        workspaceContext: snapshot.workspaceContext,
        configurationToken: snapshot.configurationToken,
      }),
    )
    .digest("hex");
  const key = JSON.stringify([identity.root, identity.gitDir, identity.commonDir, entry.rootAliases]);
  const previous = this.persistedRevisions.get(key);
  if (previous?.revision === entry.revision) {
    if (entry.validatedAt - previous.at < 60_000) return;
    delete entry.status;
    delete entry.detail;
  }
  try {
    this.cacheStore.write(entry);
    this.persistedRevisions.set(key, { revision: entry.revision, at: entry.validatedAt });
  } catch (error) {
    if (this.now().getTime() - this.persistenceWarningAt >= 60_000) {
      this.persistenceWarningAt = this.now().getTime();
      log.warn("git cache persistence failed; keeping live data", { err: redactSecrets(extractErrorMessage(error)) });
    }
  }
}

export async function refreshWorkspaces(
  this: GitManager,
  workspaces: WorkspaceRef[] = [],
  options: { reason?: string; priority?: GitReadPriority } = {},
): Promise<Record<string, unknown>> {
  if (this.disposed) return this.getWorkspaceMap();
  return this.refreshReason.run(options.reason || "ensure", () =>
    this.gitReadPriority.run(options.priority || "background", () => this.refreshWorkspacesInternal(workspaces)),
  );
}

export async function refreshWorkspacesInternal(
  this: GitManager,
  workspaces: WorkspaceRef[] = [],
): Promise<Record<string, unknown>> {
  const now = this.now().getTime();
  const nextSnapshots = new Map<
    string,
    { workspace: WorkspaceRef; root: string | null; snapshot: Record<string, unknown> }
  >();

  await Promise.all(
    workspaces.map(async (workspace) => {
      const roots = (workspace.gitRoots?.length ? workspace.gitRoots : [workspace.cwd]).filter(Boolean) as string[];
      if (!roots.length) {
        // Docker or cwd-less workspace
        const cacheKey = workspace.id;
        const root = workspace.cwd || null;
        const snapshot = await this.inspectCached(workspace, cacheKey, root, now);
        nextSnapshots.set(cacheKey, { workspace, root, snapshot });
        return;
      }

      await Promise.all(
        roots.map(async (rootPath) => {
          const cacheKey = this._cacheKey(workspace.id, rootPath);
          const snapshot = await this.inspectCached(workspace, cacheKey, rootPath, now);
          nextSnapshots.set(cacheKey, { workspace, root: rootPath, snapshot });
        }),
      );
    }),
  );

  let changed = false;
  for (const [key, { workspace, root, snapshot: incoming }] of nextSnapshots) {
    let snapshot = incoming;
    if (this.disposed) break;
    if (!this.bindingIsCurrent(workspace, root)) continue;
    const version = this.snapshotGenerations.get(snapshot);
    if (
      version &&
      ((this.inspectGenerations.get(key) || 0) !== version.workspace ||
        (version.physicalKey && (this.physicalGenerations.get(version.physicalKey) || 0) !== version.physical))
    ) {
      const newer = this.snapshots.get(key);
      const newerVersion = newer && this.snapshotGenerations.get(newer);
      if (
        newer &&
        newerVersion &&
        !newer.stale &&
        newerVersion.workspace === (this.inspectGenerations.get(key) || 0) &&
        (!newerVersion.physicalKey ||
          newerVersion.physical === (this.physicalGenerations.get(newerVersion.physicalKey) || 0))
      )
        continue;
      snapshot = { ...snapshot, stale: true };
      if (version.physicalKey && this.watchedBindings.has(version.physicalKey))
        this.scheduleMutationRefresh(version.physicalKey);
    }
    const oldRevision = this.snapshots.get(key)?.dataRevision;
    if (oldRevision !== snapshot.dataRevision) changed = true;
    if (
      Boolean(this.snapshots.get(key)?.stale) !== Boolean(snapshot.stale) ||
      Boolean(this.snapshots.get(key)?.refreshing) !== Boolean(snapshot.refreshing) ||
      String(this.snapshots.get(key)?.refreshError || "") !== String(snapshot.refreshError || "")
    )
      changed = true;
    this.publishSnapshot(key, snapshot, this.refreshReason.getStore() || "ensure");
  }
  if (changed) {
    const protectedWorkspaceKeys = new Set(
      [...this.watchedBindings.values()].flat().map(({ workspace, root }) => this._cacheKey(workspace.id, root)),
    );
    for (const workspace of workspaces) {
      for (const root of workspace.gitRoots?.length ? workspace.gitRoots : [workspace.cwd || null])
        protectedWorkspaceKeys.add(this._cacheKey(workspace.id, root));
    }
    this.memoryBudget = enforceGitSnapshotBudget({
      snapshots: this.snapshots,
      workspaceSnapshotCache: this.snapshotCache,
      physicalSnapshotCache: this.physicalSnapshotCache,
      protectedWorkspaceKeys,
      workspacePhysicalKeys: this.workspacePhysicalKeys,
    });
    this.cacheMetrics.broadcasts++;
    this.emit("updated", this.getWorkspaceMap());
  }
  return this.getWorkspaceMap();
}
