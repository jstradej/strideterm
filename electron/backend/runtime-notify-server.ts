import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { createNotifyUrlRegistry } from "./notify-url-registry.js";
import { parseSessionId } from "./default-state.js";
import { findWorkspace } from "./runtime-utils.js";
import type { WorkspaceState, AppState } from "../shared/types/state.js";
import { buildNotifyUrl, generateNotifySecret, startNotifyServer } from "./notify-server.js";
import { getLogger } from "./logger.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeNotifyServerLate {
  readonly sessions: Untyped;
  readonly handleAgentHookNotification: (event: {
    sessionId?: string;
    hook?: string;
    subtype?: string;
    notificationType?: string;
    payload?: Record<string, unknown>;
  }) => void;
}

export interface RuntimeNotifyServerCtx {
  late: RuntimeNotifyServerLate;
  shared: RuntimeSharedState;
  userDataPath: string;
  getState: () => AppState;
  offerPermissionDecision: (event: {
    sessionId?: string;
    payload?: Record<string, unknown>;
  }) => { requestId: string } | null;
  commitPermissionDecision: (
    event: { sessionId?: string; payload?: Record<string, unknown> },
    requestId: string,
  ) => Record<string, unknown> | null;
}

export function createRuntimeNotifyServer(ctx: RuntimeNotifyServerCtx) {
  const { late, shared, userDataPath, getState, offerPermissionDecision, commitPermissionDecision } = ctx;
  // ---------------------------------------------------------------------------
  // Notify URL registration.
  //
  // A command hook DOES inherit the environment of the shell it was started
  // from, but that environment is frozen at spawn time: it cannot describe a
  // notify server that later restarted on a different port, and an agent the
  // user launched outside a strIDEterm PTY has none of it. The registry is the
  // live map — notify.mjs prefers the env URL, which names one panel exactly,
  // and falls back here when nothing could be delivered over it.
  //
  // Several installations (exe + dev) share the registry directory, so each
  // one writes only its OWN file; see notify-url-registry.ts for why a single
  // shared document could not be written safely.
  // ---------------------------------------------------------------------------
  const notifyUrlsPath = path.join(userDataPath, "hooks", "notify-urls.json");
  // `STRIDETERM_HOOKS_DIR` relocates the shared registry. It exists so a test
  // (and a sandboxed run) can point both sides of the hook at a scratch
  // directory instead of the developer's real home; nothing in production
  // sets it, and notify.mjs honours the same variable.
  const sharedNotifyHooksDir = process.env.STRIDETERM_HOOKS_DIR || path.join(os.homedir(), ".strideterm-hooks");
  // Stable identity of THIS installation, derived from its data dir. It names
  // the registry file this instance owns, so an instance replaces its own
  // entries on restart without ever touching another installation's — `sid`
  // alone cannot tell two installations apart.
  const instanceId = createHash("sha256").update(userDataPath).digest("hex").slice(0, 12);
  const notifyUrlRegistry = createNotifyUrlRegistry({
    sharedDir: sharedNotifyHooksDir,
    localPath: notifyUrlsPath,
    instanceId,
  });
  const NOTIFY_LEASE_RENEWAL_MS = 6 * 60 * 60_000;
  let notifyLeaseTimer: ReturnType<typeof setInterval> | null = null;

  function start(): void {
    // Sweep shards left behind by installations that are gone — a crashed run, a
    // deleted dev data dir, an uninstalled portable copy. Nobody but their owner
    // ever writes them, so without this every hook keeps POSTing at their dead
    // ports for the rest of the machine's life.
    notifyUrlRegistry.pruneExpiredShards();
    // …and keep our own lease current. Writes renew it, but an instance can run
    // for weeks without opening or closing a panel, and a live installation must
    // never look abandoned. Well under the lease TTL, unref'd so it cannot hold
    // the process open.
    notifyLeaseTimer = setInterval(() => {
      notifyUrlRegistry.renewLease();
    }, NOTIFY_LEASE_RENEWAL_MS);
    notifyLeaseTimer.unref?.();
  }

  function stopLease(): void {
    if (notifyLeaseTimer) {
      clearInterval(notifyLeaseTimer);
      notifyLeaseTimer = null;
    }
  }

  // The registry stores URLs alongside cwd for lifecycle bookkeeping.
  // notify.mjs resolves stale URLs by exact session id across the registry,
  // and HTTP ingress verifies the per-PTY token before dispatch.
  function registerNotifyUrl(cwd: string, url: string): void {
    notifyUrlRegistry.register(cwd, url);
  }

  /**
   * Drop this instance's registry entry for one session.
   *
   * Without this a closed panel's URL lives on until the whole app stops, and
   * a hook arriving over it would create a fresh signal — and, with
   * auto-approve armed, offer to answer — for a panel the user already
   * removed. Called wherever a session ends: closed panel, deleted workspace,
   * PTY exit.
   */
  function unregisterNotifyUrl(sessionId: string): void {
    notifyUrlRegistry.unregister(sessionId);
  }

  /**
   * Re-register notify URLs for every live PTY session. Called right after
   * the notify server starts: entries are otherwise only written at session
   * spawn (getSessionEnv), so a server (re)start — app restart with a new
   * port, or the agentHook setting toggled off/on — would leave hooks
   * POSTing to a dead port until each session happened to respawn. Claude
   * Code's notify.mjs reads the registry per event and merges it with the
   * (now stale) env URL, so refreshing here heals those sessions immediately,
   * without restarting the terminal.
   */
  function refreshNotifyUrls(): void {
    const port = shared.notifyServerHandle?.port;
    if (!port) return;
    const state = getState();
    let count = 0;
    for (const sessionId of late.sessions.sessions.keys()) {
      const descriptor = parseSessionId(sessionId);
      if (!descriptor) continue;
      const workspace = findWorkspace(state, descriptor.workspaceId) as WorkspaceState | null;
      if (!workspace?.cwd) continue;
      registerNotifyUrl(workspace.cwd, buildNotifyUrl(port, sessionId, notifySecret));
      count += 1;
    }
    if (count > 0) {
      log.info("notify-urls refreshed for live sessions", { count, port });
    }
  }

  /** Remove all URLs belonging to our notify server port (called on shutdown). */
  function cleanupNotifyUrls(port: number): void {
    notifyUrlRegistry.cleanupPort(port);
  }

  // --- Agent notification hook server ---
  const notifySecret = generateNotifySecret();

  let notifyServerStarting = false;

  async function startAgentNotifyServer() {
    const state = getState();
    const enabled = state.settings?.notifications?.agentHook !== false;
    if (!enabled) {
      log.debug("notify server disabled by settings");
      return;
    }
    if (shared.notifyServerHandle || notifyServerStarting) {
      log.trace("notify server already running/starting");
      return;
    }
    notifyServerStarting = true;
    try {
      shared.notifyServerHandle = await startNotifyServer({
        secret: notifySecret,
        onNotification: late.handleAgentHookNotification,
        authorizeNotification: (event) => {
          const sessionId = event.sessionId;
          const payload = event.payload || {};
          const probeId = typeof payload.probe_id === "string" ? payload.probe_id : "";
          if (probeId && shared.hookProbeListeners.has(probeId) && sessionId === `probe:${probeId}`) return true;
          const expectedToken = sessionId ? shared.sessionOwnershipTokens.get(sessionId) || "" : "";
          const presentedToken =
            typeof payload.strideterm_session_token === "string" ? payload.strideterm_session_token : "";
          if (!expectedToken || presentedToken !== expectedToken) return false;
          const descriptor = parseSessionId(sessionId);
          if (!descriptor) return false;
          const workspace = findWorkspace(getState(), descriptor.workspaceId) as WorkspaceState | null;
          const panel = workspace?.panels.find((item) => item.id === descriptor.panelId);
          const session = late.sessions.sessions.get(sessionId);
          return Boolean(
            session &&
            session.status === "running" &&
            workspace &&
            panel &&
            panel.command !== "__files__" &&
            panel.command !== "__sftp__" &&
            panel.command !== "__task-dashboard__" &&
            panel.command !== "__automation-dashboard__" &&
            !/^https?:\/\//i.test(panel.command),
          );
        },
        onPermissionOffer: (event) => {
          try {
            return offerPermissionDecision(event);
          } catch (err) {
            // Never let a decision failure become a hung hook: silence means
            // "show the prompt", which is always a safe answer.
            log.warn("permission request handling failed", {
              sessionId: event.sessionId,
              err: (err as Error)?.message || String(err),
            });
            return null;
          }
        },
        onPermissionCommit: (event, requestId) => {
          try {
            return commitPermissionDecision(event, requestId);
          } catch (err) {
            log.warn("permission commit failed", {
              sessionId: event.sessionId,
              requestId,
              err: (err as Error)?.message || String(err),
            });
            return null;
          }
        },
      });
      log.info("notify server started", { port: shared.notifyServerHandle.port });
      // Purge leftovers claiming our port (previous run that crashed without
      // cleanup — the port is ours now, so anything else on it is stale),
      // then re-point every live session at the fresh server.
      cleanupNotifyUrls(shared.notifyServerHandle.port);
      refreshNotifyUrls();
    } catch (error) {
      log.warn("notify server failed to start (silence detection still active)", {
        err: (error as Error).message,
        stack: (error as Error).stack,
      });
      shared.notifyServerHandle = null;
    } finally {
      notifyServerStarting = false;
    }
  }

  async function stopAgentNotifyServer() {
    if (shared.notifyServerHandle) {
      const port = shared.notifyServerHandle.port;
      log.info("stopping notify server", { port });
      cleanupNotifyUrls(port);
      try {
        await shared.notifyServerHandle.close();
      } catch (error) {
        log.warn("notify server close error", { err: (error as Error).message });
      }
      shared.notifyServerHandle = null;
    }
  }

  return {
    start,
    stopLease,
    notifySecret,
    registerNotifyUrl,
    unregisterNotifyUrl,
    startAgentNotifyServer,
    stopAgentNotifyServer,
    api: {
      /**
       * Agent-notify HTTP hook status. Previously surfaced as
       * `payload.agentNotifyHook`, which no renderer consumed — dropped from the
       * broadcast to save bytes. Kept as an explicit accessor so the notify-server
       * lifecycle stays observable (used by tests and any future diagnostics).
       */
      getNotifyServerInfo(): { enabled: boolean; port: number | null } {
        return { enabled: shared.notifyServerHandle != null, port: shared.notifyServerHandle?.port || null };
      },
      /** Test hook: this instance's own notify-URL registry file. */
      _notifyUrlRegistryForTest() {
        return notifyUrlRegistry;
      },
    },
  };
}
