import { createAccessToken } from "./default-state.js";
import { REMOTE_ACCESS_TOKEN_REF } from "./shared/connection-secret.js";
import { resolveRemoteBindHost, resolveRemoteAccessPort } from "../../config/app-config.js";
import type { RemoteClientRegistry } from "./remote-client-registry.js";
import {
  type RemoteBrowserSession,
  type RemoteSessionRevoke,
  type RemoteAuthFailures,
  REMOTE_AUTH_FAILURES_CHANNEL,
} from "../shared/remote-access.js";
import type { AppState } from "../shared/types/state.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import type { createRemoteBrowserTicketStore } from "./remote-browser-ticket-store.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

export async function adoptRemoteAccessToken(ctx: { store: Untyped; credentialStore: Untyped }): Promise<void> {
  const { store, credentialStore } = ctx;
  const stored = credentialStore.getSecret(REMOTE_ACCESS_TOKEN_REF);
  const inMemory = store.getState().settings.remoteAccess.token;
  const setInMemory = (token: string) =>
    store.mutate("remote-access:adopt-token", (draft: AppState) => {
      draft.settings.remoteAccess.token = token;
    });
  try {
    if (stored) {
      if (inMemory && inMemory !== stored) {
        log.warn("remote-access token in the state file differs from the credential store; the stored one wins");
      }
      // Also the persist that rewrites a state file still holding a superseded token.
      await setInMemory(stored);
    } else if (inMemory) {
      await credentialStore.setSecret(REMOTE_ACCESS_TOKEN_REF, inMemory);
      // Re-persist so strideterm-state.json drops the token now, not at the next unrelated write.
      await setInMemory(inMemory);
      log.info("remote-access token migrated to the credential store");
    } else {
      const token = createAccessToken();
      await credentialStore.setSecret(REMOTE_ACCESS_TOKEN_REF, token);
      await setInMemory(token);
      log.info("remote-access token generated and stored in the credential store");
    }
  } catch (error) {
    // Remote access must still work this run with whatever token is in memory; the next start
    // retries the adoption.
    log.error("could not store the remote-access token in the credential store", {
      err: (error as Error).message,
    });
  }
}

/**
 * The loopback URL of the remote server this process is running: what the tunnel publishes and what
 * the reachability probe checks.
 *
 * Exported for its own test. The PORT goes through `resolveRemoteAccessPort`, and that is not
 * cosmetic: with `STRIDETERM_REMOTE_PORT` set, the port in settings and the port actually bound are
 * different numbers, and a tunnel built from the stored one publishes SOMEBODY ELSE'S SERVER.
 * Observed end to end — a dev build bound 43124, built its tunnel for 127.0.0.1:43123, and 43123 was
 * the production install; the paired phone therefore opened a remote session against a server that
 * had never issued its cookie, and every session ended the instant it opened ("This session has
 * ended", ST-RMT-04). Fixed here rather than at the two call sites so a third one cannot get it
 * wrong.
 */
export function createTunnelOriginUrl(
  remoteConfig: { host?: string; port?: number; networkAccess?: boolean } = {},
): string {
  // The address actually bound (see `resolveRemoteBindHost`), so an env override or a loopback-only
  // bind is where the tunnel points too.
  const rawHost = resolveRemoteBindHost(remoteConfig);
  const host =
    !rawHost || rawHost === "0.0.0.0" ? "127.0.0.1" : rawHost === "::" || rawHost === "[::]" ? "::1" : rawHost;
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${formattedHost}:${resolveRemoteAccessPort(remoteConfig.port)}`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeRemoteAccessLate {
  readonly remoteBrowserTicketStore: ReturnType<typeof createRemoteBrowserTicketStore>;
}

export interface RuntimeRemoteAccessCtx {
  late: RuntimeRemoteAccessLate;
  shared: RuntimeSharedState;
  checkRemoteOriginImpl: (
    originUrl: string,
    { attempts, delayMs, timeoutMs }?: { attempts?: number; delayMs?: number; timeoutMs?: number },
  ) => Promise<string>;
  broadcastState: () => void;
  getState: () => AppState;
  tunnel: Untyped;
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
  store: Untyped;
}

export function createRuntimeRemoteAccess(ctx: RuntimeRemoteAccessCtx) {
  const { late, shared, checkRemoteOriginImpl, broadcastState, getState, tunnel, getPayload, store } = ctx;
  // Injected by startRemoteServer after the HTTP server starts.
  //
  // There can be MORE THAN ONE, and that is the whole reason this is a set rather than a reference.
  // The user's LAN/tunnel listener and the managed relay's internal loopback origin are two
  // instances of the same server on one runtime, and each keeps its OWN RemoteClientRegistry —
  // which is what gives a mobile viewer its own profile/workspace/tab state (relay plan §4). So
  // every per-client operation has to be routed to the registry that actually holds that client:
  // resolving it through one global reference sent a relay viewer's activation to the browser's
  // registry, or — with no LAN listener enabled, which is the ordinary case for a relay user — to
  // nothing at all, and `getWindowProfileId` then answered "unknown viewer", which every
  // `assertWorkspaceInViewerProfile` reads as "no guard to apply".

  /** The primary (LAN/tunnel) server's registry, replaced rather than accumulated when it restarts. */
  let _primaryRemoteClientRegistry: RemoteClientRegistry | null = null;
  /** The registry holding `clientId`, or null when no live remote client has that id. */
  function registryOwning(clientId: string | undefined | null): RemoteClientRegistry | null {
    if (!clientId) return null;
    for (const registry of shared._remoteClientRegistries) {
      if (registry.get(clientId)) return registry;
    }
    return null;
  }
  /**
   * Same, for the operations that cannot proceed without one. The message names the SESSION rather
   * than the registry: with more than one server, "no registry" is never the interesting case — an
   * id no live registry knows is a client that has expired or never existed.
   */
  function requireRemoteClientRegistry(clientId: string, preferred?: RemoteClientRegistry): RemoteClientRegistry {
    if (preferred) {
      if (!shared._remoteClientRegistries.has(preferred) || !preferred.get(clientId)) {
        throw new Error("Remote client session not found");
      }
      return preferred;
    }
    const registry = registryOwning(clientId);
    if (!registry) throw new Error("Remote client session not found");
    return registry;
  }
  let _remoteBrowserSessionController: {
    list(): RemoteBrowserSession[];
    revoke(payload: RemoteSessionRevoke): { revoked: number };
  } | null = null;
  async function ensureRemoteOriginReady(remoteConfig: {
    host?: string;
    port?: number;
    networkAccess?: boolean;
  }): Promise<string> {
    const originUrl = createTunnelOriginUrl(remoteConfig);
    await checkRemoteOriginImpl(originUrl);
    return originUrl;
  }

  return {
    registryOwning,
    requireRemoteClientRegistry,
    ensureRemoteOriginReady,
    api: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      setRemoteInfo(nextRemoteInfo: any) {
        shared.remoteInfo = nextRemoteInfo;
        broadcastState();

        // Boot-time auto-tunnel: re-establish a Cloudflare quick-tunnel if
        // the user had one running before the last shutdown. Gated on the
        // remote-access server reporting its bind result so we never start
        // cloudflared while THIS instance's server is dead (which would
        // either probe-fail or — worse — quietly tunnel into a competing
        // process that owns the port, e.g. a dev build running alongside).
        if (shared.autoTunnelBootstrapped) {
          return;
        }
        shared.autoTunnelBootstrapped = true;

        const remoteConfig = getState().settings.remoteAccess;
        if (!remoteConfig.enabled || !remoteConfig.autoTunnel || remoteConfig.paused) {
          log.debug("autoTunnel: skipped — disabled or not requested", {
            remoteEnabled: !!remoteConfig.enabled,
            autoTunnel: !!remoteConfig.autoTunnel,
          });
          return;
        }

        const serverBound = nextRemoteInfo?.enabled === true;
        if (!serverBound) {
          const bindError =
            typeof nextRemoteInfo?.error === "string" && nextRemoteInfo.error
              ? nextRemoteInfo.error
              : "Remote access server is not running";
          const msg = `Cloudflare auto-tunnel skipped — ${bindError}. Stop the conflicting process (commonly a dev build of strideterm) or change STRIDETERM_REMOTE_PORT, then restart.`;
          log.warn("autoTunnel: server did not bind, refusing to start cloudflared", {
            bindError,
            port: remoteConfig.port,
            host: remoteConfig.host,
          });
          tunnel.applyExternalError(msg);
          return;
        }

        log.info("autoTunnel: server bound, restoring tunnel", {
          host: remoteConfig.host,
          port: remoteConfig.port,
        });
        tunnel.applyExternalConnecting();
        ensureRemoteOriginReady(remoteConfig)
          .then((origin) => tunnel.startQuickTunnel(origin))
          .then(() => {
            log.info("autoTunnel: tunnel restored", { publicUrl: tunnel.getSnapshot().publicUrl });
            broadcastState();
          })
          .catch((err: unknown) => {
            const message = (err as Error)?.message || String(err);
            log.warn("autoTunnel: failed to re-establish tunnel on startup", { err: message });
            tunnel.applyExternalError(message);
          });
      },
      /**
       * Called by the PRIMARY (LAN/tunnel) server to hand its registry handle to the runtime.
       *
       * Replaces the previous primary rather than accumulating: that server is stopped and restarted
       * whenever the user changes the remote settings, and each start brings a new registry.
       */
      setRemoteClientRegistry(registry: RemoteClientRegistry): void {
        if (_primaryRemoteClientRegistry) shared._remoteClientRegistries.delete(_primaryRemoteClientRegistry);
        _primaryRemoteClientRegistry = registry;
        shared._remoteClientRegistries.add(registry);
      },
      /**
       * Called by a SECONDARY server — today only the managed relay's internal loopback origin — to
       * add its own registry without displacing the primary's, and returns the handle that removes it
       * again when that server closes.
       *
       * Without this, a relay viewer's `remote:<sessionId>` resolves to no client, and every
       * per-viewer operation either fails ("registry not initialised") or, worse, silently skips a
       * profile guard that reads an unresolvable viewer as "not a viewer".
       */
      addRemoteClientRegistry(registry: RemoteClientRegistry): () => void {
        shared._remoteClientRegistries.add(registry);
        return () => {
          shared._remoteClientRegistries.delete(registry);
        };
      },
      setRemoteBrowserSessionController(controller: typeof _remoteBrowserSessionController): void {
        _remoteBrowserSessionController = controller;
      },
      listRemoteSessions(): RemoteBrowserSession[] {
        return _remoteBrowserSessionController?.list() ?? [];
      },
      revokeRemoteSessions(payload: RemoteSessionRevoke): { revoked: number } {
        if (!_remoteBrowserSessionController) return { revoked: 0 };
        return _remoteBrowserSessionController.revoke(payload);
      },
      issueRemoteBrowserTicket(profileId: string, origin: string): string {
        return late.remoteBrowserTicketStore.issue(profileId, origin);
      },
      consumeRemoteBrowserTicket(ticket: string, origin: string): { profileId: string } | null {
        return late.remoteBrowserTicketStore.consume(ticket, origin);
      },
      clearRemoteBrowserTickets(): void {
        late.remoteBrowserTicketStore.clear();
      },
      isCloudflareTunnelConnected(): boolean {
        const status = tunnel.getSnapshot().status;
        return status === "connected" || status === "degraded";
      },
      reportRemoteAuthFailures(payload: RemoteAuthFailures): void {
        shared.events.emit(REMOTE_AUTH_FAILURES_CHANNEL, payload);
      },
      // Docker handlers provided by dockerHandlers (spread above)
      // Git handlers provided by gitHandlers (spread above)

      async refreshTunnelState() {
        await tunnel.refreshAvailability();
        return getPayload();
      },
      async createCloudflareTunnel() {
        const remoteConfig = getState().settings.remoteAccess;
        if (remoteConfig.paused) throw new Error("Remote access is paused. Resume it from Remote Access first.");
        const originUrl = createTunnelOriginUrl(remoteConfig);
        log.info("createCloudflareTunnel: requested", {
          enabled: !!remoteConfig.enabled,
          host: remoteConfig.host,
          port: remoteConfig.port,
          originUrl,
        });

        if (!remoteConfig.enabled) {
          const msg = "Enable LAN remote access before creating a Cloudflare tunnel.";
          log.warn("createCloudflareTunnel: aborted — remote access disabled");
          tunnel.applyExternalError(msg);
          throw new Error(msg);
        }

        // If the remote-access server failed to bind its port (typical cause:
        // another strideterm instance — usually a dev build — already owns
        // the port), don't pretend the tunnel can work. The origin probe
        // would either time out, or worse, succeed against the competing
        // process and silently route traffic into the wrong instance.
        if (shared.remoteInfo && shared.remoteInfo.enabled === false) {
          const bindError =
            typeof shared.remoteInfo.error === "string" && shared.remoteInfo.error
              ? shared.remoteInfo.error
              : "Remote access server is not running on this instance";
          const msg = `Cannot create Cloudflare tunnel — ${bindError}. Stop the conflicting process (commonly a dev build of strideterm) or change STRIDETERM_REMOTE_PORT, then restart.`;
          log.warn("createCloudflareTunnel: aborted — remote-access server not bound", {
            bindError,
            port: remoteConfig.port,
            host: remoteConfig.host,
          });
          tunnel.applyExternalError(msg);
          throw new Error(msg);
        }

        // Flip the UI chip to "connecting" before the ~4s origin probe so
        // the user sees progress immediately. The renderer also tracks its
        // own `creating` ref for the spinner; this covers concurrent UIs.
        tunnel.applyExternalConnecting();

        try {
          log.info("createCloudflareTunnel: probing local origin", { originUrl });
          const resolvedOrigin = await ensureRemoteOriginReady(remoteConfig);
          log.info("createCloudflareTunnel: origin reachable, starting cloudflared", { originUrl: resolvedOrigin });
          await tunnel.startQuickTunnel(resolvedOrigin);
          await store.mutate((draft: AppState) => {
            draft.settings.remoteAccess.autoTunnel = true;
          });
          const snap = tunnel.getSnapshot();
          log.info("createCloudflareTunnel: success", { publicUrl: snap.publicUrl, localUrl: snap.localUrl });
          return getPayload();
        } catch (err) {
          const message = (err as Error)?.message || String(err);
          log.error("createCloudflareTunnel: failed", { err: message, originUrl });
          tunnel.applyExternalError(message);
          throw err instanceof Error ? err : new Error(message);
        }
      },
      async stopCloudflareTunnel() {
        await tunnel.stop({ preserveAvailability: true });
        // Clear auto-start preference — user explicitly stopped the tunnel.
        await store.mutate((draft: AppState) => {
          draft.settings.remoteAccess.autoTunnel = false;
        });
        return getPayload();
      },
      listRemoteUrls() {
        return shared.remoteInfo?.urls || [];
      },
      /**
       * Every origin a mobile WebView ticket may be redeemed at on the LAN/tunnel server right now.
       *
       * Three sources, because a desktop can be reachable through all three at once: the URLs the
       * server actually bound, the live quick-tunnel URL, and the operator's configured custom public
       * URL. Only the ORIGIN of each is kept — a ticket is bound to an origin, not to a path or a
       * `?token=` query — and the list is recomputed per call, which is the property that matters: a
       * quick tunnel that has been replaced drops out of it, so a ticket minted for the old one stops
       * being redeemable instead of working against the new one (production hardening §5 "Ticket" 4).
       */
      listMobileTicketOrigins() {
        const remoteAccess = getState().settings.remoteAccess;
        // `remoteInfo` is the loosely-typed bag `setRemoteInfo` last wrote, so the URL list is narrowed
        // here rather than assumed — a bag that lost its shape must produce no origins, not a crash.
        const bound = Array.isArray(shared.remoteInfo?.["urls"]) ? (shared.remoteInfo["urls"] as unknown[]) : [];
        const candidates = [
          ...bound.filter((entry): entry is string => typeof entry === "string"),
          tunnel.getSnapshot().publicUrl || "",
          remoteAccess.customPublicUrl || "",
        ];
        const origins = new Set<string>();
        for (const candidate of candidates) {
          if (!candidate) continue;
          try {
            origins.add(new URL(candidate).origin);
          } catch {
            // Not a URL: it cannot be an origin a browser reached, so it cannot match one either.
          }
        }
        return [...origins];
      },
    },
  };
}
