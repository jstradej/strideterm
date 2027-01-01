import { APP_CONFIG } from "../../config/app-config.js";
import type { DockerLogManager } from "./docker-log-streamer.js";
import type { DockerShellManager } from "./docker-shell-streamer.js";
import { shouldRefreshNow, findWorkspace } from "./runtime-utils.js";
import { type FSWatcher, watch } from "node:fs";
import { writeFile } from "node:fs/promises";
import { isProviderInboxKind } from "../shared/review-providers.js";
import type { AppState, WorkspaceState } from "../shared/types/state.js";
import path from "node:path";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

const BULK_GIT_REFRESH_MAX_IDLE_MS = 14 * 24 * 60 * 60 * 1000;

export interface RuntimeGitRefreshCtx {
  shared: RuntimeSharedState;
  broadcastState: () => void;
  reviewBridgeStore: Untyped;
  getState: () => AppState;
  git: Untyped;
  assertWorkspaceInViewerProfile: (workspaceId: string, windowId: string | undefined) => void;
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
  dockerLogManager: DockerLogManager;
  dockerShellManager: DockerShellManager;
  refreshDocker: () => Promise<Untyped>;
  syncWorktrees: () => Promise<boolean>;
  sessions: Untyped;
}

export function createRuntimeGitRefresh(ctx: RuntimeGitRefreshCtx) {
  const {
    shared,
    broadcastState,
    reviewBridgeStore,
    getState,
    git,
    assertWorkspaceInViewerProfile,
    getPayload,
    dockerLogManager,
    dockerShellManager,
    refreshDocker,
    syncWorktrees,
    sessions,
  } = ctx;
  let dockerPoll: ReturnType<typeof setInterval> | null = null;
  let gitPoll: ReturnType<typeof setInterval> | null = null;
  const SHELL_GIT_REFRESH_MIN_INTERVAL_MS = Math.max(0, APP_CONFIG.git.shellRefreshMinIntervalMs || 0);
  function runShellGitRefresh(workspaceId: string) {
    shared.gitRefreshDebounceMap.delete(workspaceId);
    shared.lastShellRefreshAt.set(workspaceId, Date.now());
    refreshGit(workspaceId).catch((err: unknown) => {
      log.debug("shell git refresh failed", { workspaceId, err: (err as Error)?.message || String(err) });
    });
    broadcastState();
  }
  function scheduleGitRefreshFromShell(workspaceId: string) {
    const existing = shared.gitRefreshDebounceMap.get(workspaceId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      shared.gitRefreshDebounceMap.delete(workspaceId);
      const decision = shouldRefreshNow(
        Date.now(),
        shared.lastShellRefreshAt.get(workspaceId) ?? -Infinity,
        SHELL_GIT_REFRESH_MIN_INTERVAL_MS,
      );
      if (decision.refresh) {
        runShellGitRefresh(workspaceId);
      } else {
        // Within the min interval: coalesce — re-arm a timer for the remaining
        // time so the LAST state is always eventually refreshed (an OSC arriving
        // before it fires just resets the 1s debounce again, deferring further).
        const reTimer = setTimeout(() => runShellGitRefresh(workspaceId), decision.deferMs);
        shared.gitRefreshDebounceMap.set(workspaceId, reTimer);
      }
    }, 1000);
    shared.gitRefreshDebounceMap.set(workspaceId, timer);
  }
  // Detect external review bridge changes (MCP agents writing drafts).
  // Uses fs.watch for instant notification + PRAGMA data_version polling as reliable fallback.
  let reviewBridgeWatcher: FSWatcher | null = null;
  let reviewBridgeDebounce: ReturnType<typeof setTimeout> | null = null;
  let reviewBridgeDataVersion = 0;
  function onReviewBridgeChange() {
    if (reviewBridgeDebounce) clearTimeout(reviewBridgeDebounce);
    reviewBridgeDebounce = setTimeout(() => {
      reviewBridgeDebounce = null;
      reviewBridgeDataVersion = reviewBridgeStore.getDataVersion?.() || 0;
      broadcastState();
    }, 100);
  }
  let reviewBridgePoll: ReturnType<typeof setInterval> | null = null;
  function startReviewBridgeWatch(): void {
    reviewBridgeDataVersion = reviewBridgeStore.getDataVersion?.() || 0;

    // 1. fs.watch on signal file — instant but unreliable on Windows
    const reviewBridgeSignalPath = reviewBridgeStore.getSignalPath?.() || "";
    if (reviewBridgeSignalPath) {
      writeFile(reviewBridgeSignalPath, "0").catch(() => {});
      try {
        reviewBridgeWatcher = watch(reviewBridgeSignalPath, () => onReviewBridgeChange());
        reviewBridgeWatcher.on("error", (err: unknown) => {
          // Degrades to the PRAGMA data_version polling backstop below —
          // silent otherwise, so log to leave a trace of the degradation.
          log.debug("review bridge signal watcher error", {
            reviewBridgeSignalPath,
            err: (err as Error)?.message || String(err),
          });
        });
      } catch {
        // fs.watch not available
      }
    }

    // 2. PRAGMA data_version polling — reliable fallback, catches anything the watcher misses.
    // 15 s is plenty for a backstop; the fs.watch above covers real-time updates.
    reviewBridgePoll = setInterval(() => {
      const currentVersion = reviewBridgeStore.getDataVersion?.() || 0;
      if (currentVersion !== reviewBridgeDataVersion) {
        onReviewBridgeChange();
      }
    }, 15000);
  }
  function stopGitPolls(): void {
    if (dockerPoll) {
      clearInterval(dockerPoll);
      dockerPoll = null;
    }
    if (gitPoll) {
      clearInterval(gitPoll);
      gitPoll = null;
    }
  }
  function stopGitTimers(): void {
    // Krok 2/3: cancel pending shell-triggered git refresh timers too.
    for (const timer of shared.gitRefreshDebounceMap.values()) clearTimeout(timer);
    shared.gitRefreshDebounceMap.clear();
    for (const treeDir of treeDirWatchers.keys()) stopTreeDirWatcher(treeDir);
    if (reviewBridgeWatcher) {
      reviewBridgeWatcher.close();
      reviewBridgeWatcher = null;
    }
    if (reviewBridgePoll) {
      clearInterval(reviewBridgePoll);
      reviewBridgePoll = null;
    }
  }
  async function refreshGit(
    projectId: string | null = null,
    options: { useCache?: boolean; force?: boolean; rootPath?: string } = {},
  ) {
    // useCache=true skips invalidation so refreshWorkspaces' internal
    // snapshotCache (8 s TTL by default) can short-circuit when a recent
    // snapshot already exists. Used by the startup background warmup so a
    // first-time refresh populates the cache and re-entries within the TTL
    // are essentially free — without this the loop blindly re-spawned ~14
    // git processes per workspace even though the data hadn't changed.
    const state = getState();
    let workspaces = state.workspaces.filter(
      (workspace) => (!projectId || workspace.id === projectId) && !isProviderInboxKind(workspace.kind),
    );
    if (!projectId) {
      // A bulk refresh leaves out what nobody has open and nobody has worked in recently:
      // those are re-read when they are opened, not after every cleanup.
      const interested = interestedGitWorkspaceIds(state);
      const workedSince = Date.now() - BULK_GIT_REFRESH_MAX_IDLE_MS;
      const deferred = new Set(
        workspaces
          .filter(
            (workspace) => !interested.has(workspace.id) && !(Date.parse(workspace.lastWorkedAt || "") >= workedSince),
          )
          .map((workspace) => workspace.id),
      );
      for (const id of deferred) git.invalidateSnapshotCache?.(id);
      workspaces = workspaces.filter((workspace) => !deferred.has(workspace.id));
    }
    if (options.rootPath) {
      if (!projectId) throw new Error("A workspace is required for a root-specific Git refresh.");
      const workspace = workspaces.find((item) => item.id === projectId);
      const root = workspace && resolveGitRootPath(workspace, options.rootPath);
      if (!workspace || !root) throw new Error("Git root is not part of this workspace.");
      if (options.force && !options.useCache) git.invalidateSnapshotCache?.(projectId, root);
      workspaces = [{ ...workspace, cwd: root, gitRoots: [root] }];
    } else if (options.force && !options.useCache) {
      git.invalidateSnapshotCache?.(projectId || null);
    }
    // The Git manager drops a read for a workspace it does not know. One created since the last sync would then have
    // no snapshot, and its Git tab would show "loading", until the next activation or poll about a minute later.
    if (workspaces.some((workspace) => git.isWorkspaceRegistered?.(workspace.id) === false))
      syncInterestedGitWorkspaces();
    return git.refreshWorkspaces(workspaces, {
      reason: options.force ? "manual" : "ensure",
      priority: options.force || projectId ? "foreground" : "background",
    });
  }
  const gitInterestOwners = new Map<
    string,
    { workspaceId: string; rootPath: string; scope: "summary" | "detail"; generation: number }
  >();
  const gitInterestGenerations = new Map<string, number>();
  const maxGitInterestGenerationRecords = 4096;
  let gitInterestSyncGeneration = 0;
  function interestedGitWorkspaceIds(state: AppState): Set<string> {
    const ids = new Set<string>();
    for (const slot of state.windowSlots || []) if (slot.activeWorkspaceId) ids.add(slot.activeWorkspaceId);
    for (const owner of gitInterestOwners.values()) ids.add(owner.workspaceId);
    return ids;
  }
  let watchedSummaryRoots = new Map<string, string>();
  function syncInterestedGitWorkspaces() {
    if (typeof git.setInterestedWorkspaces !== "function") return;
    const syncGeneration = ++gitInterestSyncGeneration;
    const state = getState();
    void Promise.resolve(git.registerWorkspaces?.(state.workspaces))
      .then(async () => {
        if (syncGeneration !== gitInterestSyncGeneration) return;
        const activeIds = interestedGitWorkspaceIds(state);
        const summaryRoots = new Map<string, string>();
        const targets = state.workspaces
          .filter((workspace) => activeIds.has(workspace.id) && workspace.kind !== "docker")
          .map((workspace) => {
            const owners = [...gitInterestOwners.values()].filter((owner) => owner.workspaceId === workspace.id);
            if (!owners.length) return workspace;
            const configured = workspace.gitRoots || [];
            const details = owners.filter((owner) => owner.scope === "detail");
            const roots = new Set(owners.map((owner) => owner.rootPath).filter(Boolean));
            if (details.length && !details.some((owner) => owner.rootPath)) {
              const preferred = workspace.activeRootPath || workspace.cwd;
              const selected =
                (preferred && resolveGitRootPath(workspace, preferred)) || configured[0] || workspace.cwd;
              if (selected) roots.add(selected);
            }
            if (owners.some((owner) => owner.scope === "summary" && !owner.rootPath)) {
              // The header shows the primary snapshot, which can differ from a pane's selected root.
              // Resolve it after registration has restored any persisted snapshots.
              const primary = git.getSnapshot?.(workspace.id)?.rootPath;
              const root = (primary && resolveGitRootPath(workspace, primary)) || configured[0] || workspace.cwd;
              if (root) {
                roots.add(root);
                summaryRoots.set(workspace.id, root);
              }
              // A phone joining a desktop workspace must not narrow the desktop's watch set.
              if (!details.length && state.windowSlots?.some((slot) => slot.activeWorkspaceId === workspace.id))
                return workspace;
            }
            const gitRoots = [...roots];
            return gitRoots.length
              ? { ...workspace, cwd: gitRoots.length === 1 ? gitRoots[0] : workspace.cwd, gitRoots }
              : workspace;
          });
        await git.setInterestedWorkspaces(targets);
        if (syncGeneration !== gitInterestSyncGeneration) return;

        // A watch only sees future writes. Close the gap since the last viewer left,
        // even on a quick reconnect inside the cache TTL. Share the read across viewers.
        const added = targets.flatMap((workspace) => {
          const root = summaryRoots.get(workspace.id);
          if (!root || watchedSummaryRoots.get(workspace.id) === root) return [];
          git.invalidateSnapshotCache?.(workspace.id, root, "status");
          return [{ ...workspace, cwd: root, gitRoots: [root] }];
        });
        watchedSummaryRoots = summaryRoots;
        if (added.length) await git.refreshWorkspaces(added, { reason: "interest", priority: "background" });
      })
      .catch((err: unknown) => {
        log.warn("git interest update failed", { err: (err as Error)?.message || String(err) });
      });
  }
  function rememberGitInterestGeneration(ownerKey: string, generation: number) {
    // Keep all live owners and a generous LRU window of recent removals so
    // delayed false/true updates remain ordered without unbounded UUID tombstones.
    gitInterestGenerations.delete(ownerKey);
    gitInterestGenerations.set(ownerKey, generation);
    while (gitInterestGenerations.size > maxGitInterestGenerationRecords) {
      const removable = [...gitInterestGenerations.keys()].find((key) => !gitInterestOwners.has(key));
      if (!removable) break;
      gitInterestGenerations.delete(removable);
    }
  }
  function setGitInterest(
    ownerId: string,
    workspaceId: string,
    rootPath: string,
    scope: "summary" | "detail",
    active: boolean,
    windowId?: string,
    generation = 0,
  ) {
    if (!ownerId) throw new Error("Git interest owner is required.");
    const ownerKey = `${windowId || "runtime"}:${ownerId}`;
    if (active && !gitInterestOwners.has(ownerKey) && gitInterestOwners.size >= 500)
      throw new Error("Too many Git interest owners.");
    const previousGeneration = gitInterestGenerations.get(ownerKey) ?? -1;
    if (generation < previousGeneration) return;
    if (!active) {
      gitInterestOwners.delete(ownerKey);
      rememberGitInterestGeneration(ownerKey, generation);
    } else {
      const workspace = resolveGitWorkspace(workspaceId, undefined, windowId);
      const validRoot = rootPath ? resolveGitRootPath(workspace, rootPath) : "";
      if (rootPath && !validRoot) throw new Error("Git root is not part of this workspace.");
      gitInterestOwners.set(ownerKey, { workspaceId: workspace.id, rootPath: validRoot || "", scope, generation });
      rememberGitInterestGeneration(ownerKey, generation);
    }
    syncInterestedGitWorkspaces();
  }
  function clearGitInterestOwners(prefix: string) {
    const matchesOwner = (key: string) =>
      key.startsWith(`runtime:${prefix}`) || key.startsWith(`${prefix}:`) || key.includes(`:${prefix}`);
    for (const key of gitInterestOwners.keys()) if (matchesOwner(key)) gitInterestOwners.delete(key);
    for (const key of gitInterestGenerations.keys()) if (matchesOwner(key)) gitInterestGenerations.delete(key);
    syncInterestedGitWorkspaces();
  }
  function resolveGitWorkspace(
    workspaceId: string | null = null,
    projectId: string | null = null,
    windowId?: string,
  ): WorkspaceState {
    const targetWorkspaceId = workspaceId || projectId || getState().activeWorkspaceId || getState().activeProjectId;
    const workspace = findWorkspace(getState(), targetWorkspaceId as string) as WorkspaceState | null;
    if (!workspace?.cwd) {
      throw new Error("Workspace not found or has no working directory.");
    }
    // When the caller's window is known, refuse cross-profile git ops.
    // A remote client on profile B passing workspaceId from profile A would
    // otherwise drive git fetch/push/checkout on a repo it has no
    // visibility of (and possibly using profile-A's credentials).
    assertWorkspaceInViewerProfile(workspace.id, windowId);
    return workspace;
  }
  function resolveGitRootPath(workspace: WorkspaceState, rootPath: string): string | null {
    const roots = workspace.gitRoots || [];
    const normalize = (value: string) => {
      let resolved = path.resolve(value);
      const root = path.parse(resolved).root;
      while (resolved.length > root.length && resolved.endsWith(path.sep)) resolved = resolved.slice(0, -1);
      return resolved;
    };
    if (!rootPath) {
      return roots[0] || "";
    }
    if (!roots.length) {
      const singleRoot = workspace.cwd || "";
      if (!singleRoot) return null;
      return normalize(rootPath) === normalize(singleRoot) ? singleRoot : null;
    }
    const normalized = normalize(rootPath);
    const match = roots.find((r: string) => normalize(r) === normalized);
    if (match) return match;
    return null; // rootPath not in gitRoots — reject
  }
  async function runGitWorkspaceAction(
    workspace: WorkspaceState,
    actionPromise: Promise<Record<string, unknown>>,
    context: { cacheScope?: "status" | "refs" | "all"; rootPath?: string; awaitRefresh?: boolean } = {},
  ) {
    const cacheScope = context.cacheScope || "all";
    const rootPath = context.rootPath || null;
    git.invalidateSnapshotCache?.(workspace.id, rootPath, cacheScope);
    let result: Record<string, unknown>;
    try {
      result = await actionPromise;
    } finally {
      git.invalidateSnapshotCache?.(workspace.id, rootPath, cacheScope);
      const refresh = refreshGit(workspace.id, { useCache: true, ...(rootPath ? { rootPath } : {}) }).catch(
        (err: unknown) => {
          log.warn("runGitWorkspaceAction: refresh failed", {
            workspaceId: workspace.id,
            err: (err as Error)?.message,
          });
        },
      );
      if (context.awaitRefresh) await refresh;
    }
    return { payload: getPayload(), result };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function hasActiveDockerConsumer(state: any): boolean {
    // Predicate 1: a docker workspace is the active workspace (globally or in any window slot).

    const dockerIds = new Set<string>(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (state.workspaces ?? []).filter((w: any) => w.kind === "docker").map((w: any) => w.id),
    );
    if (dockerIds.size === 0) return false;
    if (dockerIds.has(state.activeWorkspaceId)) return true;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((state.windowSlots ?? []).some((s: any) => dockerIds.has(s.activeWorkspaceId))) return true;
    // Predicate 2: an active docker log or shell stream exists.
    return dockerLogManager.hasAnySessions() || dockerShellManager.hasAnySessions();
  }
  // Docker data has exactly one consumer — the "Docker" tab chip built in
  // selectors.ts for an active docker workspace (plus open logs/shell streams,
  // which pin the same predicate). With nobody looking there is nothing to
  // keep fresh, so we stop polling outright rather than falling back to a
  // slower interval: every probe pays a `wsl.exe`/`docker version` spawn that
  // blocks the main thread for seconds when the backend is cold.
  // Restart is covered by the call sites — startup, both directions of
  // activateWorkspace, window-slot removal, and log/shell open+close — and
  // activateWorkspace additionally fires an immediate refresh, so opening the
  // tab never shows stale data while waiting for the first tick.
  function ensureDockerPolling() {
    const wanted = hasActiveDockerConsumer(getState());
    if (wanted === (dockerPoll !== null)) return;

    if (!wanted) {
      clearInterval(dockerPoll!);
      dockerPoll = null;
      return;
    }
    dockerPoll = setInterval(() => {
      refreshDocker().catch((error: Error) => {
        log.warn("docker poll error", { err: error.message });
      });
    }, APP_CONFIG.runtime.dockerPollMs);
  }
  function ensureGitPolling() {
    if (gitPoll) {
      return;
    }

    gitPoll = setInterval(() => {
      void (async () => {
        try {
          if (await syncWorktrees()) {
            sessions.syncWithState(getState());
            broadcastState();
          }
        } catch (error) {
          log.warn("worktree sync error", { err: (error as Error).message });
        }
      })();
    }, APP_CONFIG.runtime.gitPollMs);
  }
  // perf-4: fs.watch on .strideterm/tree/ per parent workspace
  // Debounced watcher map: treeDir → { watcher, debounceTimer }
  const treeDirWatchers = new Map();
  const TREE_WATCH_DEBOUNCE_MS = 500;
  function startTreeDirWatcher(treeDir: string) {
    if (treeDirWatchers.has(treeDir)) return;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const watcher = watch(treeDir, { persistent: false }, () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          void (async () => {
            try {
              if (await syncWorktrees()) {
                sessions.syncWithState(getState());
                broadcastState();
              }
            } catch {
              // Non-fatal
            }
          })();
        }, TREE_WATCH_DEBOUNCE_MS);
      });
      watcher.on("error", (err: unknown) => {
        // Degrades to the gitPoll interval backstop — silent otherwise, so
        // log to leave a trace of the degradation.
        log.debug("tree dir watcher error", { treeDir, err: (err as Error)?.message || String(err) });
        treeDirWatchers.delete(treeDir);
      });
      treeDirWatchers.set(treeDir, {
        watcher,
        get debounceTimer() {
          return debounceTimer;
        },
      });
    } catch {
      // treeDir may not exist yet — polling backstop will catch it
    }
  }
  function stopTreeDirWatcher(treeDir: string) {
    const entry = treeDirWatchers.get(treeDir);
    if (entry) {
      clearTimeout(entry.debounceTimer);
      try {
        entry.watcher.close();
      } catch {
        /* ignore */
      }
      treeDirWatchers.delete(treeDir);
    }
  }
  function syncTreeDirWatchers() {
    const state = getState();
    const parents = state.workspaces.filter(
      (ws) =>
        !(ws.notes || "").startsWith("Worktree of ") &&
        !isProviderInboxKind(ws.kind) &&
        ws.review?.provider !== "azure-devops" &&
        ws.cwd,
    );
    const activeDirs = new Set(parents.map((ws) => path.join(ws.cwd, ".strideterm", "tree")));
    // Stop watchers for removed parents
    for (const dir of treeDirWatchers.keys()) {
      if (!activeDirs.has(dir)) stopTreeDirWatcher(dir);
    }
    // Start watchers for new parents
    for (const dir of activeDirs) {
      if (!treeDirWatchers.has(dir)) startTreeDirWatcher(dir);
    }
  }

  function start(): void {
    startReviewBridgeWatch();
  }

  return {
    refreshGit,
    syncInterestedGitWorkspaces,
    clearGitInterestOwners,
    ensureDockerPolling,
    scheduleGitRefreshFromShell,
    hasActiveDockerConsumer,
    ensureGitPolling,
    syncTreeDirWatchers,
    resolveGitWorkspace,
    resolveGitRootPath,
    runGitWorkspaceAction,
    setGitInterest,
    stopGitPolls,
    stopGitTimers,
    start,
    api: {
      _gitInterestGenerationCountForTest: () => gitInterestGenerations.size,
      /**
       * perf-3 / Krok 2-3 — arm the debounced, leading-edge-rate-limited git
       * refresh that an OSC 133;D command-finished marker triggers. Normally
       * driven from the `terminal:data` handler; exposed so tests can exercise
       * the debounce + 10s leading-edge coalescing + delete-cancellation
       * deterministically with fake timers and a `refreshWorkspaces` spy, instead
       * of decoding raw OSC byte streams through the whole data pipeline.
       */
      scheduleGitRefreshFromShell: (workspaceId: string): void => {
        scheduleGitRefreshFromShell(workspaceId);
      },
    },
  };
}
