/// <reference types="node" />
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { WebSocketServer } from "ws";
import { type AttachmentReadRequest, type AttachmentReadResult } from "../shared/attachment-upload.js";
import { resolveRemoteAccessPort, resolveRemoteBindHost } from "../../config/app-config.js";
import { getLogger, createAuditLogger } from "./logger.js";
import { RemoteClientRegistry } from "./remote-client-registry.js";
import { createPeerFrontDoor, type PeerOriginHost } from "./peer-origin.js";
import type { PeerAttachmentList, PeerAttentionSummary, PeerDirectoryListing, PeerHello } from "../shared/peers.js";
import type { InstallationNote, SaveInstallationNote, UndoInstallationNote } from "../shared/sidebar-notes.js";
import { type Runtime, type MobileSessionRecord } from "./remote-server-support.js";
export { buildSessionCookieAttrs } from "./remote-server-support.js";
import { createRemoteTelemetry } from "./remote-telemetry.js";
export {
  terminalBackpressureDecision,
  socketStallDecision,
  drainTelemetryTransition,
  makeStateCoalescer,
  createRemoteTelemetry,
} from "./remote-telemetry.js";
export {
  REMOTE_BLOCKED_REMOTE_ACCESS_FIELDS,
  REMOTE_BLOCKED_NOTIFICATION_FIELDS,
  REMOTE_BLOCKED_TOP_LEVEL_FIELDS,
  sanitizeSettingsFromRemote,
  stripSecretsForRemote,
  type StripSecretsOptions,
} from "./remote-settings-sanitizer.js";
import {
  MOBILE_SESSION_ABSOLUTE_TTL_MS,
  MOBILE_SESSION_IDLE_TTL_MS,
  MOBILE_SESSION_SWEEP_MS,
  MOBILE_TERMINAL_INPUT_FLUSH_MS,
  getClientIdFromRequest,
  remoteSessionRef,
  listRemoteUrls,
} from "./remote-http-io.js";
import { loggedPath } from "./remote-api-routes.js";
import { createRemoteSessionRegistry } from "./remote-session-registry.js";
import { createRemoteSlotRoutes } from "./remote-slot-routes.js";
import { createRemoteMobileBootstrap } from "./remote-mobile-bootstrap.js";
import { createRemoteSocketHub } from "./remote-socket-hub.js";
import { createRemoteHttpHandler } from "./remote-http-handler.js";

const log = getLogger("remote-server");

/**
 * Heartbeat interval for remote WebSocket clients. Each tick we send a
 * ping; we only terminate a client after WS_HEARTBEAT_MAX_MISSED consecutive
 * ticks with no pong, not on the first miss.
 *
 * 20s is short enough to keep most NAT mappings (typical home-router UDP/TCP
 * keepalive is 30–60s) and long enough to be a rounding error on traffic.
 * The previous 30s "one strike and you're out" config evicted mobile clients
 * on a single sub-second network blip — a phone briefly losing 4G on a
 * subway stop reliably tripped a termination, then the client reconnected,
 * which spammed `WebSocket heartbeat timeout` warnings every few minutes
 * and silently lost any in-flight push notifications during the gap.
 *
 * MAX_MISSED=3 means a client must be unreachable for ~60s before we drop
 * it — still bounded so leaked tokens / kernel-dead sockets clean up, but
 * forgiving enough that flaky mobile networks don't get into reconnect
 * loops.
 */
const WS_HEARTBEAT_INTERVAL_MS = 20_000;
const WS_HEARTBEAT_MAX_MISSED = 3;
// A backlogged socket that makes no drain progress for this long is a genuinely
// stalled consumer and is closed (1013) so it can reconnect and recover via
// bounded replay. Any shrinking of the backlog resets the clock. Injectable so
// tests don't wait the full window.
const SOCKET_STALL_GRACE_MS = 15_000;
// How often the stall sweep samples each filtered socket's live backlog.
const SOCKET_STALL_SWEEP_MS = 1_000;
// Grace period after a 1013 close handshake before we terminate() the socket to
// release its queued memory even if the client never completes the close.
const CONGESTION_CLOSE_GRACE_MS = 5_000;

export async function startRemoteServer({
  runtime,
  staticRoot,
  congestionCloseGraceMs = CONGESTION_CLOSE_GRACE_MS,
  socketStallGraceMs = SOCKET_STALL_GRACE_MS,
  socketStallSweepMs = SOCKET_STALL_SWEEP_MS,
  socketBufferedAmount = (socket) => socket.bufferedAmount,
  mobileSessionAbsoluteTtlMs = MOBILE_SESSION_ABSOLUTE_TTL_MS,
  mobileSessionIdleTtlMs = MOBILE_SESSION_IDLE_TTL_MS,
  mobileSessionSweepMs = MOBILE_SESSION_SWEEP_MS,
  mobileTerminalInputFlushMs = MOBILE_TERMINAL_INPUT_FLUSH_MS,
  wsHeartbeatIntervalMs = WS_HEARTBEAT_INTERVAL_MS,
  wsHeartbeatMaxMissed = WS_HEARTBEAT_MAX_MISSED,
  loopbackOrigin,
  peerOrigin,
}: {
  runtime: Runtime;
  staticRoot: string;
  /** Grace period between a backpressure 1013 close and the terminate()
   *  fallback. Injectable so tests can exercise the fallback without a 5s wait. */
  congestionCloseGraceMs?: number;
  /** No-drain-progress window before a backlogged socket is closed. Injectable
   *  so tests don't wait the full 15s. */
  socketStallGraceMs?: number;
  /** Stall-sweep sample interval. Injectable so tests can drive it fast. */
  socketStallSweepMs?: number;
  /**
   * The two mobile-session deadlines and the sweep interval, injectable for the same reason as
   * everything above: eight hours and thirty minutes are the product's numbers, and a test that
   * proves a deadline closes a live WebSocket cannot wait for either. The idle one is the FALLBACK: a
   * ticket that carries a bound `sessionIdleTtlMs` (ADR 0041) uses that instead.
   */
  mobileSessionAbsoluteTtlMs?: number;
  mobileSessionIdleTtlMs?: number;
  mobileSessionSweepMs?: number;
  /** Quiet period after which a mobile session's aggregated terminal-input audit row is written. */
  mobileTerminalInputFlushMs?: number;
  /**
   * The keep-alive tick and how many of them a silent client survives, injectable for the same
   * reason: the shipped tolerance is a minute of unreachability and no test can wait for it. What
   * they buy is the TOLERANCE ITSELF being provable — the difference between three strikes and one
   * is invisible on a desk and is the whole difference on a phone.
   */
  wsHeartbeatIntervalMs?: number;
  wsHeartbeatMaxMissed?: number;
  /** Reader for a socket's outbound buffered bytes. Defaults to the real
   *  `socket.bufferedAmount`. Injectable ONLY for tests: loopback kernel buffers
   *  absorb multi-MB queues so `bufferedAmount` never reflects a real backlog
   *  over 127.0.0.1, making the backlog/stall path impossible to exercise
   *  deterministically otherwise. Never overridden in production. */
  socketBufferedAmount?: (socket: import("ws").WebSocket) => number;
  /**
   * Starts this same server as the managed relay's INTERNAL ORIGIN instead of the user's
   * configured LAN/tunnel listener (relay plan §5.4).
   *
   * The relay connector needs the real remote handlers, the real registry and the real runtime —
   * "share the same handlers and runtime, but expose the connector a loopback-only origin" is what
   * the plan asks for, and a second instance of this function is the smallest way to get exactly
   * that. What it must NOT do is behave like the user's remote access: so when this is present the
   * server
   *
   *   - starts regardless of `remoteAccess.enabled`, because the relay is a different feature with
   *     its own flag, and turning the relay on must never open the LAN listener the user did not
   *     ask for (nor turning it off close one they did);
   *   - binds only the loopback address it is given, on a port the caller obtained from the OS;
   *   - authenticates with a per-process random token only the connector holds — never the user's
   *     master remote token, which is what a browser bookmark and a Telegram `/tunnel` message
   *     carry;
   *   - publishes nothing: no `setRemoteInfo` (which would overwrite the URLs the settings UI
   *     shows), no `setRemoteClientRegistry` and no `setMobileRemoteSessionRevoker` (both are the
   *     primary server's to own). The revoke hook is returned instead, for the relay manager to
   *     wire up itself. It does ADD its own remote-client registry to the runtime
   *     (`addRemoteClientRegistry`) and remove it again on close — without that the runtime cannot
   *     resolve a relay viewer at all, and a per-viewer operation either fails or, worse, skips a
   *     profile guard that reads an unresolvable viewer as "not a viewer".
   */
  loopbackOrigin?: {
    /** `127.0.0.1` or `::1`. Rejected otherwise — this listener must never be reachable off-box. */
    host: string;
    /** A port the caller has already obtained from the OS, or 0 to let the OS pick one now. */
    port: number;
    /**
     * Per-process random secret the connector presents on every request and upgrade, in the
     * `X-Strideterm-Relay-Origin` header.
     *
     * It is a TRANSPORT guard, not an authorization: it answers "is this the connector talking",
     * and nothing more. A viewer's own request still authenticates the ordinary way, with the
     * one-time WebView ticket it exchanges for the session cookie — otherwise the relay would be
     * handing every viewer the authority of a master token and letting it reach the API before the
     * bootstrap it is supposed to go through.
     *
     * The master token of a loopback-origin server is a fresh random this process never emits
     * anywhere, so that door is closed rather than merely unused (plan §5.4 "no publicly shared
     * master token").
     */
    guardToken: string;
    /**
     * The PUBLIC origin viewers reach this relay at — e.g. `https://relay.strideterm.dev`.
     *
     * Supplied by `MobileRelayManager`, which learned it from the grant issuer's own answer, and never
     * derived from a `Host`, `Origin` or `X-Forwarded-*` header on an incoming request. That is the
     * whole point: the loopback listener sees only the connector's rewritten headers, so anything it
     * inferred from a request would be a value a viewer could influence (production hardening §5
     * "Ticket" 3). It is what a relay-minted ticket's `allowedOrigin` is compared against.
     */
    publicOrigin: string;
  };
  /**
   * Starts this same server as the listener for PAIRED DESKTOPS (attaching profiles over the LAN).
   * Like `loopbackOrigin` it is not the user's remote access: it starts regardless of
   * `remoteAccess.enabled`, its master token is a fresh random nobody is given, and it publishes
   * nothing (only its own registry is added). Unlike it, it is meant to be reachable from the LAN.
   *
   * The connection is TLS-PSK and the TLS identity is the ONLY credential: a bearer token, a cookie
   * or a ticket has no effect here, and there are no static files. A paired device is served as an
   * ordinary remote client (session `peer:<deviceId>:<clientId>`, never a mobile one) minus
   * `peer-session-route-policy.ts`. Mutually exclusive with `loopbackOrigin`.
   */
  peerOrigin?: {
    /** Bind address; "0.0.0.0" and "::" are fine. */
    host: string;
    /** 0 lets the OS pick. */
    port: number;
    peerHost: PeerOriginHost;
    hello(): PeerHello;
    listDirectories(path: string): Promise<PeerDirectoryListing>;
    attention(): PeerAttentionSummary;
    listAttachments(): Promise<PeerAttachmentList>;
    readAttachment(request: AttachmentReadRequest): Promise<AttachmentReadResult>;
    getGlobalNote(): InstallationNote;
    saveGlobalNote(input: SaveInstallationNote): Promise<InstallationNote>;
    undoGlobalNote(input: UndoInstallationNote): Promise<InstallationNote>;
  };
}): Promise<{
  close: () => Promise<void>;
  /** Present for a `loopbackOrigin` or `peerOrigin` server: the address it actually bound. */
  address?: { host: string; port: number };
  /** Present only for a `peerOrigin` server: ends a removed device's sessions, sockets and connections. */
  revokePeerDevice?: (deviceId: string) => void;
  _debugRouting?: () => { congested: boolean; hasCloseTimer: boolean }[];
  _debugCongestionTerminates?: () => number;
  _debugTelemetry?: () => ReturnType<ReturnType<typeof createRemoteTelemetry>["snapshot"]>;
  /** Test-only: reference identity of the two per-request route lookup tables
   *  (DETAIL_ROUTES, slotAwareRoute). Both are built once per server instance,
   *  not rebuilt inside the request handler — this hook exists only so a test
   *  can prove that by comparing references across two live requests. */
  _debugRouteMapsIdentity?: () => { detailRoutes: unknown; slotAwareRoute: unknown };
  /** Test/production hook: close a revoked device's active remote HTTP/WS session(s) (plan §9.2/§10.6). */
  revokeMobileSessionsForDevice?: (deviceId: string) => void;
}> {
  const configured = runtime.getPayload().appState.settings.remoteAccess;
  // A loopback-origin server is the relay's internal origin, not the user's remote access: it never
  // consults `remoteAccess.enabled`, never uses the master token, and never reports URLs.
  const isLoopbackOrigin = loopbackOrigin !== undefined;
  const isPeerOrigin = peerOrigin !== undefined;
  if (isLoopbackOrigin && isPeerOrigin) {
    throw new Error("loopbackOrigin and peerOrigin are mutually exclusive");
  }
  // Either one is a second listener next to the user's own remote access, not that access itself.
  const isAuxiliaryOrigin = isLoopbackOrigin || isPeerOrigin;
  if (isLoopbackOrigin && loopbackOrigin.host !== "127.0.0.1" && loopbackOrigin.host !== "::1") {
    throw new Error(`loopbackOrigin.host must be 127.0.0.1 or ::1 (got ${loopbackOrigin.host})`);
  }
  const host = isLoopbackOrigin
    ? loopbackOrigin.host
    : isPeerOrigin
      ? peerOrigin.host
      : resolveRemoteBindHost(configured);
  // The configured port goes through the resolver, not straight off the settings object:
  // `STRIDETERM_REMOTE_PORT` has to be able to move a build that already HAS a settings file,
  // which is the only situation anybody sets it in (a dev build beside a production install,
  // both wanting 43123). A loopbackOrigin port is an explicit internal argument and is left
  // alone — overriding that would move the relay's own origin, which nobody asked for.
  const port = isLoopbackOrigin
    ? loopbackOrigin.port
    : isPeerOrigin
      ? peerOrigin.port
      : resolveRemoteAccessPort(configured.port);
  // A loopback-origin server has no usable master token: this value is never logged, never listed
  // and never handed to anyone, so the `?token=`/`Authorization: Bearer` path simply has no key.
  const token = isAuxiliaryOrigin ? randomBytes(32).toString("base64url") : configured.token;
  if (!isAuxiliaryOrigin && (!configured.enabled || configured.paused)) {
    runtime.setRemoteInfo({ enabled: false, urls: [], port, host });
    return { close: async () => {} };
  }
  if (!isAuxiliaryOrigin && !token) {
    // The runtime adopts the token from the credential store at startup, so this is not expected.
    // Never start a server whose bearer secret is empty: treat remote access as disabled instead.
    log.error("remote access has no token; the remote server is not started");
    runtime.setRemoteInfo({ enabled: false, urls: [], port, host });
    return { close: async () => {} };
  }

  const audit = createAuditLogger(
    isLoopbackOrigin ? "relay-origin-api-audit" : isPeerOrigin ? "peer-origin-api-audit" : "remote-api-audit",
  );
  const authFailureWindowMs = 5 * 60_000;
  const authFailureBlockMs = 15 * 60_000;
  const authFailureEntries = new Map<
    string,
    { windowStart: number; count: number; blockedUntil: number; notifiedUntil: number }
  >();
  // One global window per request scope, so an attacker behind the Cloudflare tunnel cannot lock out
  // direct (LAN) logins by exhausting the shared budget.
  const authFailureGlobalWindows = new Map<
    "tunnel" | "direct",
    { windowStart: number; count: number; blockedUntil: number }
  >();
  // Failures from a live cookie session are counted against that session, never the address.
  const sessionAuthFailures = new Map<string, { windowStart: number; count: number }>();
  const temporaryPauseDenials = new Map<string, number>();
  const temporaryPauseDenialTtlMs = 15 * 60_000;

  function rememberTemporaryPause(sessionId: string): void {
    const now = Date.now();
    for (const [id, expiresAt] of temporaryPauseDenials) {
      if (expiresAt <= now) temporaryPauseDenials.delete(id);
    }
    while (temporaryPauseDenials.size >= 512) {
      temporaryPauseDenials.delete(temporaryPauseDenials.keys().next().value as string);
    }
    temporaryPauseDenials.set(sessionId, now + temporaryPauseDenialTtlMs);
  }

  function isTemporarilyPausedSession(sessionId: string | null | undefined): boolean {
    if (!sessionId) return false;
    const expiresAt = temporaryPauseDenials.get(sessionId);
    if (!expiresAt) return false;
    if (expiresAt <= Date.now()) {
      temporaryPauseDenials.delete(sessionId);
      return false;
    }
    return true;
  }

  function authOrigin(request: IncomingMessage): { address: string; scope: "tunnel" | "direct" } {
    const socketAddress = request.socket?.remoteAddress || "unknown";
    const loopback = socketAddress === "127.0.0.1" || socketAddress === "::1" || socketAddress === "::ffff:127.0.0.1";
    if (!loopback || !runtime.isCloudflareTunnelConnected?.()) return { address: socketAddress, scope: "direct" };
    const forwarded = String(request.headers["cf-connecting-ip"] || "").trim();
    return isIP(forwarded) ? { address: forwarded, scope: "tunnel" } : { address: socketAddress, scope: "direct" };
  }

  function authAddress(request: IncomingMessage): string {
    return authOrigin(request).address;
  }

  function failedAuthentication(request: IncomingMessage, kind: "token" | "ticket" | "api" | "ws", path = ""): boolean {
    const now = Date.now();
    const { address, scope } = authOrigin(request);
    const entryKey = address;
    audit.warn("auth failed", { kind, addr: address, ...(path ? { path: loggedPath(path) } : {}) });
    const liveSessionId = liveCookieSessionId(request.headers);
    if (liveSessionId) {
      let sessionEntry = sessionAuthFailures.get(liveSessionId);
      if (!sessionEntry || now - sessionEntry.windowStart >= authFailureWindowMs) {
        sessionEntry = { windowStart: now, count: 0 };
      }
      sessionEntry.count += 1;
      if (sessionEntry.count > 10) {
        endMobileSession(liveSessionId, "auth-failures");
        return true;
      }
      sessionAuthFailures.set(liveSessionId, sessionEntry);
      return false;
    }
    let entry = authFailureEntries.get(entryKey);
    if (entry?.blockedUntil && entry.blockedUntil > now) return true;
    let globalWindow = authFailureGlobalWindows.get(scope);
    if (globalWindow && globalWindow.blockedUntil > now) return true;
    for (const [key, existing] of authFailureEntries) {
      if (existing.blockedUntil <= now && now - existing.windowStart >= authFailureWindowMs)
        authFailureEntries.delete(key);
    }
    if (!globalWindow || now - globalWindow.windowStart >= authFailureWindowMs) {
      globalWindow = { windowStart: now, count: 0, blockedUntil: 0 };
      authFailureGlobalWindows.set(scope, globalWindow);
    }
    if (!entry || now - entry.windowStart >= authFailureWindowMs) {
      entry = { windowStart: now, count: 0, blockedUntil: 0, notifiedUntil: 0 };
    }
    entry.count += 1;
    globalWindow.count += 1;
    if (authFailureEntries.size >= 512 && !authFailureEntries.has(entryKey)) {
      const oldest = [...authFailureEntries].sort((a, b) => a[1].windowStart - b[1].windowStart)[0];
      if (oldest) authFailureEntries.delete(oldest[0]);
    }
    const localLimit = entry.count > 10;
    const globalLimit = globalWindow.count > 200;
    const overLimit = localLimit || globalLimit;
    if (overLimit) {
      entry.blockedUntil = now + authFailureBlockMs;
      if (globalLimit) globalWindow.blockedUntil = now + authFailureBlockMs;
      if (localLimit && entry.notifiedUntil <= now) {
        entry.notifiedUntil = entry.blockedUntil;
        runtime.reportRemoteAuthFailures?.({ address, count: entry.count, blockedUntil: entry.blockedUntil });
      }
    }
    authFailureEntries.set(entryKey, entry);
    return overLimit;
  }

  // Active sessions, keyed by session id (cookie value or `token-client:*`).
  // Lives only in process memory; restarts (settings change, token
  // regenerate, app quit) wipe it, by design — that's how clients lose
  // access when the user revokes the token. See SESSION_COOKIE_NAME for the
  // threat model. `.has(id)` is still the authorization check everywhere —
  // widening Set -> Map does not change what counts as authorized.
  const activeSessions = new Map<string, MobileSessionRecord>();

  // Per-session remote client contexts — profile / workspace / session the
  // browser is currently looking at.  Never persisted; wiped on restart.
  const registry = new RemoteClientRegistry(
    (windowId) => runtime.getWindowFocusedAt?.(windowId),
    runtime.getIssueConnectionsForRemote,
  );
  registry.startCleanupSweep();
  // Expose the registry so runtime can call fallback helpers when profiles /
  // workspaces are deleted (runtime.setRemoteClientRegistry).
  // The primary server owns the runtime-facing handles. A relay-origin instance has its own
  // registry (that is what gives the mobile viewer its own profile/workspace/tab state) but must
  // not replace the one the desktop windows and the LAN browser are using — so it is ADDED
  // alongside, and the runtime routes each per-client operation to whichever registry holds that
  // client. A relay viewer whose registry the runtime cannot see is a viewer whose workspace switch
  // fails and whose profile guard silently does not apply.
  let releaseRegistry: () => void = () => {};
  if (isAuxiliaryOrigin) {
    releaseRegistry = runtime.addRemoteClientRegistry?.(registry) ?? releaseRegistry;
  } else {
    runtime.setRemoteClientRegistry?.(registry);
  }

  /**
   * A remote request the desktop refused or failed, in strideterm.log.
   *
   * A remote page cannot write strideterm.log itself (`rlog` is a no-op there), and a refused request
   * is a failed user action as often as not — inside the native app its toast is the only other trace.
   * The API audit log records every request, but it is not the log anyone reads first. Once a minute
   * per method + route + status, the same throttle the IPC wrapper uses, so a background route that
   * keeps being refused cannot flood it.
   */
  const failedApiRequestLoggedAt = new Map<string, number>();
  function logFailedApiRequest({
    method,
    path: pathname,
    statusCode,
    error,
    sessionId,
  }: {
    method: string | undefined;
    path: string;
    statusCode: number;
    error: string | undefined;
    sessionId: string;
  }): void {
    const key = `${method} ${pathname} ${statusCode}`;
    const now = Date.now();
    if (now - (failedApiRequestLoggedAt.get(key) ?? -Infinity) < 60_000) return;
    if (failedApiRequestLoggedAt.size >= 500) failedApiRequestLoggedAt.clear();
    failedApiRequestLoggedAt.set(key, now);
    log.warn("remote API request failed", {
      method,
      path: pathname,
      statusCode,
      ...(error ? { error } : {}),
      ...(sessionId ? { sessionRef: remoteSessionRef(sessionId) } : {}),
    });
  }

  function auditApiRequest(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    reportAborted = false,
  ): void {
    const startedAt = Date.now();
    const remoteAddress = request.socket?.remoteAddress;
    response.once(reportAborted ? "close" : "finish", () => {
      audit.info("api request", {
        method: request.method,
        path: pathname,
        statusCode: response.writableFinished ? response.statusCode : 499,
        durationMs: Date.now() - startedAt,
        remoteAddress,
      });
    });
  }

  // Mutable state that several of the server's modules read and write.
  const serverState = {
    // Set by close(): a CLOSING socket still delivers messages until the peer answers the close frame.
    closing: false,
    // Monotonic revision bumped once per state:updated broadcast and stamped onto
    // every core (HTTP bootstrap + WS). The client applies a snapshot only when its
    // revision is newer than the last one it applied, so the post-bootstrap WS
    // stream provably delivers only newer state (bootstrap→WS handoff).
    coreRevision: 0,
    // Test-only: how many times a congestion close-timer actually fired terminate().
    // A graceful close must clearTimeout the armed timer, so this stays 0 for a
    // client that acks the 1013 in time — lets a test prove the timer was cleared,
    // which the routing snapshot alone cannot (routing is gone the moment it closes).
    congestionTerminateCount: 0,
    // Cheap workspace→profile map for per-frame authz re-checks in
    // routeTerminalFrame (rebuilt on every state:updated, not per frame — getPayload
    // is a deep clone). A remote client that switches profile must stop receiving
    // its old profile's sessions immediately, before the renderer resubscribes.
    cachedWorkspaceProfiles: new Map<string, string>(),
  };
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<import("ws").WebSocket>();
  // Maps each WS socket to its cookie session ID so per-client payloads can
  // be composed on every state:updated event.
  const socketSession = new WeakMap<import("ws").WebSocket, string>();
  // Includes token-client identities that are not composed through activeSessions.
  // Used only to detect other sockets for the same auth session during cleanup.
  const socketIdentitySession = new WeakMap<import("ws").WebSocket, string>();
  // Sockets of profile-confined paired phones; kept per socket so an ended session cannot widen one.
  const phoneSockets = new WeakSet<import("ws").WebSocket>();

  const sessions = createRemoteSessionRegistry({
    runtime,
    audit,
    registry,
    activeSessions,
    sockets,
    socketSession,
    closeSessionSockets,
    sessionAuthFailures,
    rememberTemporaryPause,
    token,
    isLoopbackOrigin,
    isPeerOrigin,
    isAuxiliaryOrigin,
    loopbackOrigin,
    mobileSessionAbsoluteTtlMs,
    mobileSessionIdleTtlMs,
    mobileSessionSweepMs,
    mobileTerminalInputFlushMs,
  });
  const {
    relayGuardPassed,
    peerSessionFromHeaders,
    isAuthorized,
    liveCookieSessionId,
    hasLiveCookieSession,
    mintSession,
    recordMobileSessionAudit,
    publishMobileSessions,
    auditDetailValue,
    recordMobileTerminalInput,
    auditMobileSessionEnded,
    mintMobileSession,
    endMobileSession,
    touchMobileSession,
    sessionIdForRequest,
  } = sessions;
  sessions.startBrowserSessionController();
  const mobileSessionSweep = sessions.startMobileSessionSweep();
  mobileSessionSweep.unref?.();

  const { DETAIL_ROUTES, slotAwareRoute } = createRemoteSlotRoutes({
    runtime,
    registry,
    activeSessions,
    serverState,
    auditDetailValue,
    recordMobileSessionAudit,
  });

  const hub = createRemoteSocketHub({
    runtime,
    audit,
    registry,
    activeSessions,
    serverState,
    wss,
    sockets,
    socketSession,
    socketIdentitySession,
    phoneSockets,
    isLoopbackOrigin,
    isPeerOrigin,
    isAuxiliaryOrigin,
    relayGuardPassed,
    isAuthorized,
    sessionIdForRequest,
    publishMobileSessions,
    touchMobileSession,
    recordMobileTerminalInput,
    isTemporarilyPausedSession,
    failedAuthentication,
    congestionCloseGraceMs,
    socketStallGraceMs,
    socketStallSweepMs,
    socketBufferedAmount,
    wsHeartbeatIntervalMs,
    wsHeartbeatMaxMissed,
  });
  const { telemetry, socketRouting, broadcast, rebuildWorkspaceProfiles, handleWebSocketUpgradeRequest } = hub;

  const { handleMobileSessionBootstrap } = createRemoteMobileBootstrap({
    runtime,
    audit,
    activeSessions,
    loopbackOrigin,
    endMobileSession,
    mintMobileSession,
    recordMobileSessionAudit,
  });

  const { handleHttpRequest } = createRemoteHttpHandler({
    runtime,
    audit,
    registry,
    activeSessions,
    serverState,
    staticRoot,
    token,
    isLoopbackOrigin,
    isPeerOrigin,
    isAuxiliaryOrigin,
    relayGuardPassed,
    peerSessionFromHeaders,
    isAuthorized,
    hasLiveCookieSession,
    mintSession,
    sessionIdForRequest,
    recordMobileSessionAudit,
    auditDetailValue,
    handleMobileSessionBootstrap,
    DETAIL_ROUTES,
    slotAwareRoute,
    broadcast,
    authOrigin,
    authAddress,
    authFailureEntries,
    authFailureGlobalWindows,
    failedAuthentication,
    isTemporarilyPausedSession,
    logFailedApiRequest,
    auditApiRequest,
  });

  const peerFront = isPeerOrigin
    ? createPeerFrontDoor({
        peerHost: peerOrigin.peerHost,
        hello: () => peerOrigin.hello(),
        listDirectories: (requested) => peerOrigin.listDirectories(requested),
        attention: () => peerOrigin.attention(),
        listAttachments: () => peerOrigin.listAttachments(),
        readAttachment: (request) => peerOrigin.readAttachment(request),
        getGlobalNote: () => peerOrigin.getGlobalNote(),
        saveGlobalNote: (input) => peerOrigin.saveGlobalNote(input),
        undoGlobalNote: (input) => peerOrigin.undoGlobalNote(input),
        audit: (message, meta) => audit.info(message, meta),
        clientIdOf: getClientIdFromRequest,
        serve: handleHttpRequest,
        upgrade: handleWebSocketUpgradeRequest,
      })
    : null;
  const server: http.Server =
    peerFront?.server ??
    http.createServer((request, response) => {
      void handleHttpRequest(request, response);
    });

  /**
   * Closes every open WebSocket tagged with `sessionId` (plan §9.2/§10.6 device revoke, and now also
   * the session deadlines).
   *
   * The reason travels to the client so the app can tell "you were revoked" from "your session ran
   * out" — the first is final, the second is something a fresh ticket fixes.
   */
  function closeSessionSockets(sessionId: string, reason = "device revoked"): void {
    for (const ws of sockets) {
      if (socketSession.get(ws) === sessionId) {
        try {
          ws.close(1008, reason);
        } catch {
          // already closing/closed
        }
      }
    }
  }

  /**
   * Called when a mobile device is revoked (MobileManager.revokeDevice, via
   * runtime.addMobileRemoteSessionRevoker below): removes every session this
   * device bootstrapped so the next request bearing its cookie is treated as
   * unauthenticated, and closes any of its open WebSocket(s).
   */
  function revokeMobileSessionsForDevice(deviceId: string, reason = "revoked"): void {
    for (const [sessionId, record] of activeSessions) {
      if (record.deviceId === deviceId) {
        endMobileSession(sessionId, reason);
      }
    }
  }
  const unregisterMobileRemoteSessionRevoker = isPeerOrigin
    ? undefined
    : runtime.addMobileRemoteSessionRevoker?.(revokeMobileSessionsForDevice);

  function revokePeerDevice(deviceId: string): void {
    runtime.lockPeerDesktopActivity?.(deviceId);
    for (const [sessionId, record] of [...activeSessions]) {
      if (record.peerDeviceId === deviceId) endMobileSession(sessionId, "revoked");
    }
    peerFront?.destroyDeviceConnections(deviceId);
  }

  rebuildWorkspaceProfiles();

  const unsubscribe = hub.subscribeRuntime();

  if (!isPeerOrigin) {
    server.on("upgrade", (request, socket, head) => {
      try {
        handleWebSocketUpgradeRequest(request, socket, head);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        log.error("WebSocket upgrade failed", {
          error: { name: error.name, message: error.message, stack: error.stack },
          remoteAddress: request.socket?.remoteAddress,
        });
        socket.destroy();
      }
    });
  }

  const heartbeat = hub.startHeartbeat();
  // Ensure the heartbeat doesn't keep the event loop alive on shutdown.
  heartbeat.unref?.();

  const stallSweep = hub.startStallSweep();
  stallSweep.unref?.();

  const telemetryLog = hub.startTelemetryLog();
  telemetryLog.unref?.();

  const listenResult = await new Promise<{ ok: boolean; error?: Error }>((resolve) => {
    server.once("error", (error: Error) => {
      const isPortBusy = (error as NodeJS.ErrnoException).code === "EADDRINUSE" || /EADDRINUSE/.test(error.message);
      if (isPortBusy) {
        if (isPeerOrigin) {
          log.warn("desktops hosting port already in use", {
            port,
            host,
            hint: "Choose a different port in Remote Access → Desktops, or stop the program that holds it.",
          });
        } else {
          log.warn("remote access port already in use — disabled until restart", {
            port,
            host,
            hint: "Set STRIDETERM_REMOTE_PORT to pick a different port, or stop the other strideterm instance.",
          });
        }
      } else {
        log.warn("remote access server failed", { err: error.message, port, host });
      }
      resolve({ ok: false, error });
    });
    // Keep idle keep-alive connections open longer than the upstream
    // (cloudflared) reuses them. cloudflared pools TCP connections to the
    // origin; with Node's 5s default the origin closes a pooled connection
    // just as cloudflared sends the next request on it → the proxy reads a
    // reset ("An existing connection was forcibly closed by the remote host")
    // and returns 502 for whatever endpoint happened to land on that socket
    // (terminal/replay, attention/sync, azure/refresh). A failed replay then
    // surfaces as "Remote workspace is temporarily unavailable" and remounts
    // the pane. cloudflared's default proxy keepalive is 90s, so sit above it.
    server.keepAliveTimeout = 100_000;
    server.headersTimeout = 101_000;
    server.listen(port, host, () => resolve({ ok: true }));
  });

  if (!listenResult.ok) {
    clearInterval(heartbeat);
    clearInterval(stallSweep);
    clearInterval(telemetryLog);
    clearInterval(mobileSessionSweep);
    if (!isAuxiliaryOrigin) runtime.setRemoteBrowserSessionController?.(null);
    if (!isAuxiliaryOrigin) runtime.clearRemoteBrowserTickets?.();
    audit.close();
    unsubscribe.forEach((dispose) => dispose());
    wss.close();
    server.close();
    if (isPeerOrigin) {
      registry.stopCleanupSweep();
      releaseRegistry();
    }
    if (!isAuxiliaryOrigin) {
      runtime.setRemoteInfo({ enabled: false, urls: [], port, host, error: listenResult.error!.message });
      return { close: async () => {} };
    }
    // A relay or peer origin that cannot bind is a failure its manager has to see, not a silent
    // no-op: without it the connector would attach to the relay and then answer nothing.
    throw listenResult.error!;
  }

  const bound = server.address();
  const boundPort = typeof bound === "object" && bound !== null ? bound.port : port;
  if (isLoopbackOrigin) {
    // Deliberately no URL and no token in this line: the relay origin's address is not something a
    // human ever types, and its token is a credential.
    log.info("relay internal origin ready", { host, port: boundPort });
  } else if (isPeerOrigin) {
    log.info("peer origin ready", { host, port: boundPort });
  } else {
    runtime.setRemoteInfo({
      enabled: true,
      host,
      port,
      urls: listRemoteUrls(host, port, token),
    });
    const urls = runtime.listRemoteUrls();
    if (urls.length > 0) {
      log.info("remote access ready", { url: urls[0] });
    }
  }

  return {
    address: { host, port: boundPort },
    ...(isPeerOrigin ? { revokePeerDevice } : {}),
    async close() {
      serverState.closing = true;
      unregisterMobileRemoteSessionRevoker?.();
      clearInterval(heartbeat);
      clearInterval(stallSweep);
      clearInterval(telemetryLog);
      clearInterval(mobileSessionSweep);
      if (!isAuxiliaryOrigin) runtime.setRemoteBrowserSessionController?.(null);
      if (!isAuxiliaryOrigin) runtime.clearRemoteBrowserTickets?.();
      if (telemetry.hasActivity()) log.debug("remote state delivery telemetry (final)", telemetry.snapshot());
      registry.stopCleanupSweep();
      releaseRegistry();
      // Sessions live only in this process: stopping the server drops every one of them.
      for (const record of [...activeSessions.values()]) {
        auditMobileSessionEnded(record, "server-stopped");
        if (record.origin === "token" || record.origin === "ticket") {
          audit.info("session ended", { sessionRef: remoteSessionRef(record.sessionId), reason: "server-stopped" });
        }
      }
      // Sessions die with the process; the desktop's "connected" indicator must not outlive them.
      publishMobileSessions(true);
      audit.close();
      unsubscribe.forEach((dispose) => dispose());
      for (const socket of sockets) {
        socket.close();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      // `server.close()` waits for every open connection, and a keep-alive pool holds them open
      // indefinitely. Idle ones are ended in both cases; for the relay origin — whose only client is
      // the connector that has already been stopped — every connection is ended, because "the relay
      // is off" has to mean the listener is gone rather than waiting on a socket nobody will use
      // again. This was observed for real: turning the relay off left `close()` pending on one
      // pooled connection, so it could never be turned back on.
      server.closeIdleConnections?.();
      if (isAuxiliaryOrigin) server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    // Test-only: snapshot each live socket's congestion + close-timer state so
    // tests can assert the backpressure close→terminate handshake and its cleanup
    // without reaching into module internals. Iterates `sockets` because routing
    // is a WeakMap; a socket drops from `sockets` (and its routing) on close.
    _debugRouting: () => {
      const out: { congested: boolean; hasCloseTimer: boolean }[] = [];
      for (const s of sockets) {
        const r = socketRouting.get(s);
        if (r) out.push({ congested: r.congested, hasCloseTimer: r.closeTimer !== null });
      }
      return out;
    },
    // Test-only: total congestion close-timers that fired terminate() over this
    // server's lifetime. Stays 0 when every congested client acks its 1013 in
    // time (the close handler clears the armed timer).
    _debugCongestionTerminates: () => serverState.congestionTerminateCount,
    // Test-only: current telemetry snapshot (frame sizes, coalescing counts,
    // backlog high-water, drain times).
    _debugTelemetry: () => telemetry.snapshot(),
    // Test-only: see the interface comment above — proves DETAIL_ROUTES and
    // slotAwareRoute are built once (module/closure scope) rather than
    // rebuilt on every request.
    _debugRouteMapsIdentity: () => ({ detailRoutes: DETAIL_ROUTES, slotAwareRoute }),
    // Exposed directly (in addition to runtime.addMobileRemoteSessionRevoker
    // above) so tests can drive a device revoke without needing a real
    // MobileManager/runtime wired up.
    revokeMobileSessionsForDevice,
  };
}
