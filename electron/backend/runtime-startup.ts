import type { AppState } from "../shared/types/state.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

interface RuntimeStartupCtx {
  deferInitialRefresh: boolean;
  getState: () => AppState;
  hasActiveDockerConsumer: (state: AppState) => boolean;
  refreshDocker: () => Promise<unknown>;
  refreshGit: (workspaceId: string) => Promise<unknown>;
  syncInterestedGitWorkspaces: () => void;
  refreshAzure: () => Promise<unknown>;
  scheduleAzurePolling: () => void;
  refreshGitHub: () => Promise<unknown>;
  scheduleGitHubPolling: () => void;
  refreshGitLab: () => Promise<unknown>;
  scheduleGitLabPolling: () => void;
  refreshGitea: () => Promise<unknown>;
  scheduleGiteaPolling: () => void;
  syncWorktrees: () => Promise<unknown>;
  tunnel: { refreshAvailability: () => Promise<unknown> };
  ensureVisibleSession: () => void;
  broadcastState: () => void;
  versionChecker: { checkForUpdates: () => Promise<unknown> };
  pruneOrphanedWorkspaces: () => Promise<unknown>;
}

/** The first refresh of a launch and the checks deferred behind it. createRuntime calls each at its place. */
export function createRuntimeStartup(ctx: RuntimeStartupCtx) {
  const {
    deferInitialRefresh,
    getState,
    hasActiveDockerConsumer,
    refreshDocker,
    refreshGit,
    syncInterestedGitWorkspaces,
    refreshAzure,
    scheduleAzurePolling,
    refreshGitHub,
    scheduleGitHubPolling,
    refreshGitLab,
    scheduleGitLabPolling,
    refreshGitea,
    scheduleGiteaPolling,
    syncWorktrees,
    tunnel,
    ensureVisibleSession,
    broadcastState,
    versionChecker,
    pruneOrphanedWorkspaces,
  } = ctx;

  async function runInitialRefresh() {
    // Same demand predicate as the poll: probing docker on a launch that never
    // opens a docker workspace costs a cold `wsl.exe` spawn (seconds of blocked
    // main thread) for a snapshot nothing reads. activateWorkspace refreshes on
    // its own when the user does open one.
    if (hasActiveDockerConsumer(getState())) {
      await refreshDocker();
    }
    // perf-1: eager refresh only the active workspace; background-refresh the rest
    const activeId = getState().activeWorkspaceId;
    if (activeId) {
      await refreshGit(activeId);
    }
    syncInterestedGitWorkspaces();
    await refreshAzure();
    scheduleAzurePolling();
    await refreshGitHub();
    scheduleGitHubPolling();
    await refreshGitLab();
    scheduleGitLabPolling();
    await refreshGitea();
    scheduleGiteaPolling();
    await syncWorktrees();
    await tunnel.refreshAvailability();

    // Auto-tunnel restoration was here previously, but it ran BEFORE the
    // remote-access server had reported back via setRemoteInfo whether it
    // actually bound its port. When another strideterm instance (commonly
    // dev running alongside prod) was already holding port 43123, the
    // probe would silently succeed against THAT process, cloudflared
    // would tunnel into the wrong instance, and the user would only
    // notice once the other instance shut down. Auto-tunnel now fires
    // from setRemoteInfo on the first reported state — see the one-shot
    // guard `autoTunnelBootstrapped` below.
  }

  function startDeferredRefresh() {
    scheduleAzurePolling();
    scheduleGitHubPolling();
    scheduleGitLabPolling();
    // Spawn PTYs for the active workspace BEFORE the slow refreshes so the
    // first paint doesn't sit at "0 running" while Docker/Git/Azure/GitHub
    // refresh — and so a hang in one of those refreshes doesn't strand
    // the user with empty panes for the whole session.
    ensureVisibleSession();
    broadcastState();
    runInitialRefresh()
      .then(() => broadcastState())
      .catch((error) => {
        log.warn("initial refresh error", { err: error.message });
        broadcastState();
      });
  }

  function scheduleVersionCheck() {
    // Deferred version check — runs 10s after startup, non-blocking.
    setTimeout(() => {
      versionChecker
        .checkForUpdates()
        .then(() => broadcastState())
        .catch((err: unknown) => {
          // A permanently-failing check would otherwise be invisible forever —
          // it silently retries in the background with no diagnostic trail.
          log.debug("startup version check failed", { err: (err as Error)?.message || String(err) });
        });
    }, 10_000);
  }

  function scheduleOrphanPrune() {
    // Deferred orphan prune — runs ~5s after startup, non-blocking. Removes
    // workspaces whose cwd is gone (e.g. worktree dirs the user nuked
    // externally, or a previous deleteFromDisk that bailed mid-way and left
    // a state entry pointing at nothing). Delayed so external drives /
    // network mounts have a chance to come up first; skipped while a task
    // recovery dialog is still pending.
    //
    // Gated behind deferInitialRefresh so it only fires in production (Electron
    // main passes deferInitialRefresh: true). Tests run with fake timers and
    // would otherwise advance past the 5s deadline mid-test, prune workspaces
    // whose fixture cwd doesn't exist on disk (e.g. `/tmp/idletask`), and
    // throw off attention/runtime assertions.
    if (deferInitialRefresh) {
      setTimeout(() => {
        pruneOrphanedWorkspaces().catch((err) => {
          log.warn("pruneOrphanedWorkspaces failed", { err: (err as Error)?.message });
        });
      }, 5_000);
    }
  }

  return { runInitialRefresh, startDeferredRefresh, scheduleVersionCheck, scheduleOrphanPrune };
}
