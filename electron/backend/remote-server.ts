import { DESKTOP_ACTIVITY_TTL_MS, PEER_DESKTOP_ACTIVITY_PATH } from "./mobile/mobile-continuity.js";
import { automationCreateSchema, automationUpdateSchema } from "../shared/automation-api.js";
/// <reference types="node" />
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { WebSocketServer } from "ws";
import * as attachments from "./attachments.js";
import { type AttachmentReadRequest, type AttachmentReadResult } from "../shared/attachment-upload.js";
import { projectMobileAgentUsage } from "./agent-usage/mobile-projection.js";
import {
  remoteClientTargetActivateSchema,
  mobileAttachmentEnvelopeSchema,
  gitlabJobLogSchema,
  validateIpc,
} from "./ipc-schemas.js";
import { resolveRemoteAccessPort, resolveRemoteBindHost } from "../../config/app-config.js";
import { getLogger, createAuditLogger } from "./logger.js";
import { RemoteClientRegistry } from "./remote-client-registry.js";
import { remoteViewerId } from "./viewer-id.js";
import { createPeerFrontDoor, type PeerOriginHost } from "./peer-origin.js";
import type { PeerAttachmentList, PeerAttentionSummary, PeerDirectoryListing, PeerHello } from "../shared/peers.js";
import type { InstallationNote, SaveInstallationNote, UndoInstallationNote } from "../shared/sidebar-notes.js";
import { errorMessage } from "../shared/error-message.js";
import { classifyMobileRoute, evaluateMobileRoute } from "./mobile-session-route-policy.js";
import {
  buildResourceDetail,
  isKnownResourceKey,
  resourceProfileAuthorized,
  REMOTE_STATE_PROTOCOL,
  selectCapabilities,
} from "./remote-core.js";
import {
  SESSION_COOKIE_NAME,
  buildSessionCookieAttrs,
  type Runtime,
  writeHead,
  type MobileSessionRecord,
} from "./remote-server-support.js";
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
import { ACK_MUTATION_ROUTES, requestProtocol, requestCapabilities } from "./remote-response-adapter.js";
import {
  MOBILE_SESSION_ABSOLUTE_TTL_MS,
  MOBILE_SESSION_IDLE_TTL_MS,
  MOBILE_SESSION_SWEEP_MS,
  MOBILE_TERMINAL_INPUT_FLUSH_MS,
  type ResponseWithCtx,
  json,
  readRequestBody,
  readRequestBodyOnce,
  getTokenFromRequest,
  getSessionFromRequest,
  getClientIdFromRequest,
  remoteSessionRef,
  tokensEqual,
  listRemoteUrls,
  serveStatic,
} from "./remote-http-io.js";
import {
  resolveAttachmentRoot,
  ATTACHMENT_TRANSFER_ROUTES,
  targetBelongsToCaller,
  handleMobileAttachmentRequest,
} from "./remote-attachment-routes.js";
import { loggedPath, refusalStatus, refusalBody, handleApiRequest } from "./remote-api-routes.js";
import { createRemoteSessionRegistry } from "./remote-session-registry.js";
import { createRemoteSlotRoutes } from "./remote-slot-routes.js";
import { createRemoteMobileBootstrap } from "./remote-mobile-bootstrap.js";
import { createRemoteSocketHub } from "./remote-socket-hub.js";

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
  const registry = new RemoteClientRegistry((windowId) => runtime.getWindowFocusedAt?.(windowId));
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

  // http.createServer's listener type is (req, res) => void — Node itself
  // never awaits it, so an async listener passed directly is a floating
  // promise (a synchronous throw before the first await would be an
  // unhandled rejection with the client left hanging). Named + wrapped in
  // try/catch here instead, matching how every route handler further down
  // (handleApiRequest, the slot-aware dispatch) already guards its own body.
  /**
   * Judge one POST from a mobile session. Returns null when it may proceed, or
   * the refusal to answer with. The body is read through the per-request cache,
   * so the route that runs afterwards still sees it.
   */
  async function evaluateMobileSessionRequest(
    request: IncomingMessage,
    sessionId: string,
    pathname: string,
  ): Promise<{ status: number; error: string; reason: string; detail?: string } | null> {
    if (classifyMobileRoute(pathname) === "own-check") return null;
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await readRequestBody(request);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { status: 400, error: "invalid request body", reason: "invalid-body" };
      }
      body = parsed as Record<string, unknown>;
    } catch (err) {
      return { status: 400, error: (err as Error).message || "invalid request body", reason: "invalid-body" };
    }
    const profileId = registry.get(sessionId)?.profileId || activeSessions.get(sessionId)?.profileId || "";
    if (!profileId) {
      return { status: 403, error: "Not available to a mobile session", reason: "session-has-no-profile" };
    }
    const mobileDeviceId = activeSessions.get(sessionId)?.deviceId;
    const decision = evaluateMobileRoute({
      pathname,
      body,
      profileId,
      capabilities: mobileDeviceId
        ? runtime.getMobileAttachmentContext?.(mobileDeviceId)?.device?.capabilities || []
        : undefined,
      workspaceProfile: (workspaceId) => serverState.cachedWorkspaceProfiles.get(workspaceId),
      connectionProfile: (connectionId) => {
        const integrations = ((runtime.getPayload() as { appState?: { settings?: { integrations?: unknown } } })
          ?.appState?.settings?.integrations || {}) as Record<string, { connections?: Array<Record<string, unknown>> }>;
        const jiraConnections =
          (integrations.jira as unknown as { connections?: Array<Record<string, unknown>> })?.connections || [];
        const all = [
          ...(integrations.azureDevops?.connections || []),
          ...(integrations.github?.connections || []),
          ...(integrations.gitlab?.connections || []),
          ...(integrations.gitea?.connections || []),
          ...jiraConnections,
        ];
        const found = all.find((c) => c.id === connectionId);
        return found ? String(found.profileId || "default") : undefined;
      },
    });
    if (decision.allow) return null;
    return {
      status: 403,
      error: "Not available to a mobile session",
      reason: decision.reason,
      ...(decision.detail ? { detail: decision.detail } : {}),
    };
  }

  const peerActivityRate = new Map<string, { startedAt: number; count: number }>();

  async function handleHttpRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      // The relay origin answers only its own connector. This runs before routing, before the
      // session lookup and before the unauthenticated bootstrap route, so no part of this server is
      // reachable from another local process that merely learned the port.
      if (isLoopbackOrigin && !relayGuardPassed(request.headers)) {
        audit.warn("relay origin request rejected", {
          surface: "http",
          routeCategory: "pre-routing",
          statusCode: 403,
          reason: "loopback-guard",
        });
        writeHead(response, 403, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Forbidden");
        return;
      }
      const requestUrl = request.url || "/";
      const url = new URL(requestUrl, "http://localhost");
      const isApiRoute = url.pathname.startsWith("/api/");

      if (request.method === "POST" && url.pathname === PEER_DESKTOP_ACTIVITY_PATH) {
        auditApiRequest(request, response, PEER_DESKTOP_ACTIVITY_PATH, true);
        const sessionId = peerSessionFromHeaders(request.headers);
        const view = registry.get(sessionId);
        const deviceId = sessionId.split(":")[1];
        if (!isPeerOrigin || !deviceId || !view || !activeSessions.has(sessionId)) {
          writeHead(response, 404, { "Cache-Control": "no-store" });
          response.end();
          return;
        }
        const now = Date.now();
        for (const [id, window] of peerActivityRate) {
          if (now - window.startedAt >= 1_000) peerActivityRate.delete(id);
        }
        const window = peerActivityRate.get(deviceId) ?? { startedAt: now, count: 0 };
        peerActivityRate.set(deviceId, window);
        if (++window.count > 10) {
          writeHead(response, 429, { "Cache-Control": "no-store" });
          response.end();
          return;
        }
        const body = await readRequestBodyOnce(request, 2_048).catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          if (!response.destroyed) {
            writeHead(response, 400, { "Cache-Control": "no-store" });
            response.end();
          }
          return;
        }
        const { at, ageMs, locked, phones } = body;
        if (typeof at === "number" && Number.isSafeInteger(at)) {
          if (locked === true && Math.abs(now - at) <= 5_000) runtime.lockPeerDesktopActivity?.(deviceId, at);
          else if (
            locked !== true &&
            typeof ageMs === "number" &&
            Number.isSafeInteger(ageMs) &&
            ageMs >= 0 &&
            ageMs < DESKTOP_ACTIVITY_TTL_MS &&
            Math.abs(now - (at + ageMs)) <= 5_000 &&
            url.searchParams.get("profileId") === view.profileId &&
            Array.isArray(phones) &&
            phones.length > 0 &&
            phones.length <= 20 &&
            phones.every((phone): phone is string => typeof phone === "string" && /^[A-Za-z0-9_-]{43}$/.test(phone))
          ) {
            runtime.recordPeerDesktopInput?.(deviceId, view, at, phones);
          }
        }
        writeHead(response, 204, { "Cache-Control": "no-store" });
        response.end();
        return;
      }

      // Unauthenticated-by-design (the ticket itself is the auth) — must be
      // handled before the generic isAuthorized() gate below, which would
      // otherwise 401 it since it carries no token/cookie. See plan §9.2.
      if (request.method === "POST" && url.pathname === "/api/mobile/session/bootstrap") {
        await handleMobileSessionBootstrap(request, response);
        return;
      }

      if (request.method === "GET" && url.pathname === "/" && url.searchParams.has("ticket")) {
        const { address, scope } = authOrigin(request);
        const rateLimited =
          !hasLiveCookieSession(request.headers) &&
          ((authFailureGlobalWindows.get(scope)?.blockedUntil ?? 0) > Date.now() ||
            (authFailureEntries.get(address)?.blockedUntil ?? 0) > Date.now());
        if (rateLimited) {
          audit.warn("auth failed", { kind: "ticket", addr: address });
          writeHead(response, 429, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
          response.end("Too many failed authentication attempts");
          return;
        }
        const proto = String(request.headers["x-forwarded-proto"] || "http")
          .split(",")[0]!
          .trim()
          .toLowerCase();
        const hostHeader = String(request.headers.host || "");
        const origin = hostHeader ? `${proto}://${hostHeader}` : "";
        const ticketValue = url.searchParams.get("ticket") || "";
        const record = !isLoopbackOrigin ? runtime.consumeRemoteBrowserTicket?.(ticketValue, origin) : null;
        const appState = (runtime.getPayload() as Record<string, unknown>).appState as
          Record<string, unknown> | undefined;
        const profiles = Array.isArray(appState?.profiles) ? appState.profiles : [];
        const profileExists = Boolean(
          record?.profileId &&
          profiles.some(
            (profile) =>
              typeof profile === "object" && profile !== null && "id" in profile && profile.id === record.profileId,
          ),
        );
        if (!record || !profileExists) {
          const blocked = failedAuthentication(request, "ticket");
          writeHead(response, blocked ? 429 : 401, {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
          });
          response.end(
            blocked
              ? "Too many failed authentication attempts"
              : "This link has expired. Request a new one with /tunnel.",
          );
          return;
        }
        const sessionId = mintSession(record.profileId, {
          origin: "ticket",
          remoteAddress: authAddress(request),
          absoluteTtlMs: 12 * 60 * 60 * 1000,
        });
        const session = activeSessions.get(sessionId)!;
        audit.info("browser ticket redeemed", {
          sessionRef: remoteSessionRef(sessionId),
          ticketRef: createHash("sha256").update(ticketValue).digest("hex").slice(0, 16),
          remoteAddress: authAddress(request),
        });
        writeHead(response, 302, {
          "Set-Cookie": `${SESSION_COOKIE_NAME}=${sessionId}; ${buildSessionCookieAttrs(
            request.headers,
            ((session.expiresAt ?? Date.now()) - Date.now()) / 1000,
          )}`,
          Location: "/",
          "Cache-Control": "no-store",
        });
        response.end();
        return;
      }

      if (isApiRoute && !isAuthorized(requestUrl, request.headers)) {
        const rejectedCookie = getSessionFromRequest(request.headers);
        const temporarilyPaused = isTemporarilyPausedSession(rejectedCookie);
        const blocked = temporarilyPaused ? false : failedAuthentication(request, "api", url.pathname);
        const statusCode = blocked ? 429 : temporarilyPaused ? 423 : 401;
        writeHead(response, statusCode, {
          "Content-Type": "text/plain; charset=utf-8",
          ...(temporarilyPaused
            ? { "Set-Cookie": `${SESSION_COOKIE_NAME}=; ${buildSessionCookieAttrs(request.headers, 0)}` }
            : {}),
        });
        response.end(
          blocked
            ? "Too many failed authentication attempts"
            : temporarilyPaused
              ? "Remote UI access is temporarily paused on the desktop."
              : "Unauthorized",
        );
        // WHY it was rejected, not just that it was. Three booleans separate three very different
        // failures that all look like this line: a client that sent no credential at all, one whose
        // session cookie names a session this server does not have (restarted, or swept), and one
        // whose session exists but has run out of time. Diagnosing a mobile viewer that authenticated
        // successfully and then got 401 on every call took a packet-level guess without them.
        audit.warn("api request rejected", {
          method: request.method,
          path: loggedPath(url.pathname),
          statusCode,
          remoteAddress: request.socket?.remoteAddress,
          hasCookie: Boolean(rejectedCookie),
          cookieKnown: Boolean(rejectedCookie && activeSessions.has(rejectedCookie)),
          hasToken: Boolean(getTokenFromRequest(requestUrl, request.headers)),
        });
        return;
      }

      if (isApiRoute) {
        auditApiRequest(request, response, url.pathname);
        response.on("finish", () => {
          if (response.statusCode >= 400) {
            logFailedApiRequest({
              method: request.method,
              path: url.pathname,
              statusCode: response.statusCode,
              error: (response as ResponseWithCtx).__errorMessage,
              // Resolved just below, before any route runs; `finish` is always later.
              sessionId: apiSessionId,
            });
          }
        });

        // Bump TTL and get session for per-client endpoints.
        const apiSessionId = sessionIdForRequest(requestUrl, request.headers);
        if (apiSessionId && activeSessions.has(apiSessionId)) {
          registry.bumpLastSeen(apiSessionId);
          const sessionRecord = activeSessions.get(apiSessionId);
          if (sessionRecord) sessionRecord.lastSeenAt = Date.now();
        }

        // Attach the remote-response context ONCE. From here every json() writer —
        // in the intercepts below AND in handleApiRequest — composes the response
        // per-client and (for a protocol-2 client) slims it to the RemoteStateV2
        // core. This is the single adapter the plan requires: no per-route
        // compose calls, and no runtime method can leak a raw desktop StatePayload.
        // The old /api/state, azure|github/refresh and pull-request/seen intercepts
        // existed only to compose those payloads; the adapter now does it uniformly,
        // so they are gone.
        // A mobile session is ALWAYS served the profile-scoped v2 core with the full
        // capability set, whatever the client advertised: protocol 1 answers with the
        // whole composed appState (every profile's workspaces), and a capability list
        // without `remote-core-v2` falls back to it. Only the profile scoping in
        // buildRemoteCore keeps another profile's state off the phone.
        const apiIsMobile = Boolean(apiSessionId && activeSessions.get(apiSessionId)?.deviceId);
        const apiForcesCore = apiIsMobile || isPeerOrigin;
        const httpProtocol = apiForcesCore ? REMOTE_STATE_PROTOCOL : requestProtocol(requestUrl, request.headers);
        // Response contract for a v2 client (see adaptRemoteResponse):
        //  - A route whose renderer handler ADOPTS the response (bootstrap,
        //    navigation: save / activate / reorder / settings / create-worktree /
        //    profile) delivers the full slim v2 core — the ~10 KiB "targeted
        //    result" the client applies synchronously (some inside a suppressed-
        //    broadcast window, so it cannot wait for the async push).
        //  - A route whose renderer handler DISCARDS the response (the frequent
        //    refresh buttons + provider / review-bridge domain mutations, which are
        //    a no-op on the remote transport) returns a small `{ ok, revision }`
        //    ack — never serializing / transferring a core "after every button
        //    click" — and the authoritative core rides the WS broadcast.
        // Default is core: a misrouted core is harmless (adopted), a misrouted ack
        // would wipe the client's state, so only PROVABLY-discarded routes ack.
        const deliversCore = !(request.method === "POST" && ACK_MUTATION_ROUTES.has(url.pathname));
        (response as ResponseWithCtx).__remoteCtx = {
          protocol: httpProtocol,
          capabilities: selectCapabilities(
            apiForcesCore ? [] : requestCapabilities(requestUrl, request.headers),
            httpProtocol,
          ),
          coreRevision: serverState.coreRevision,
          deliverCore: deliversCore,
          sessionId: apiSessionId,
          registry,
          route: url.pathname,
          method: request.method,
          acceptEncoding: Array.isArray(request.headers["accept-encoding"])
            ? request.headers["accept-encoding"][0]
            : request.headers["accept-encoding"],
          ifNoneMatch: Array.isArray(request.headers["if-none-match"])
            ? request.headers["if-none-match"][0]
            : request.headers["if-none-match"],
          stripShareUrls: isAuxiliaryOrigin || apiIsMobile,
          noStore: isAuxiliaryOrigin || apiIsMobile,
          confinedPhone: apiIsMobile,
        };

        if (request.method === "POST" && url.pathname === "/api/mobile/attachments") {
          const session = apiSessionId ? activeSessions.get(apiSessionId) : undefined;
          if (!session?.deviceId || !session.pairId) {
            json(response, 401, { error: "No active mobile session" });
            return;
          }
          let body: Record<string, unknown>;
          try {
            body = validateIpc(
              mobileAttachmentEnvelopeSchema,
              await readRequestBody(request),
              "POST /api/mobile/attachments",
            );
            json(
              response,
              200,
              await handleMobileAttachmentRequest(
                runtime,
                session,
                session.profileId || registry.get(apiSessionId)?.profileId || "",
                body,
              ),
            );
          } catch (error) {
            json(response, 403, { error: (error as Error).message || "Attachment request refused" });
          }
          return;
        }

        if (
          request.method === "POST" &&
          (url.pathname === "/api/attachment/list" || url.pathname === "/api/attachment/delete")
        ) {
          const session = apiSessionId ? activeSessions.get(apiSessionId) : undefined;
          const profileId = apiSessionId ? session?.profileId || registry.get(apiSessionId)?.profileId || "" : "";
          if (
            !apiSessionId ||
            (session?.deviceId && !runtime.isMobileSessionStillAuthorized?.(session.deviceId, profileId))
          ) {
            json(response, 401, { error: "No authorized mobile session" });
            return;
          }
          try {
            const body = await readRequestBody(request);
            const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : "";
            const root = resolveAttachmentRoot(runtime, workspaceId, profileId);
            if (url.pathname === "/api/attachment/list") {
              json(
                response,
                200,
                await attachments.listWithUsage(
                  root,
                  session?.deviceId ? attachments.PHONE_LIMITS : attachments.DESKTOP_LIMITS,
                ),
              );
            } else {
              const transferId = typeof body.transferId === "string" ? body.transferId : "";
              const name = typeof body.name === "string" ? body.name : "";
              json(response, 200, await attachments.remove(root, transferId, name));
            }
          } catch (error) {
            json(response, 400, { error: (error as Error).message || "Attachment request refused" });
          }
          return;
        }

        // THE MOBILE ROUTE GATE — the one place a mobile session's HTTP call is
        // judged, before the slot-aware dispatch and before API_ROUTES. See
        // mobile-session-route-policy.ts for what it refuses and why.
        if (request.method === "POST" && apiSessionId && activeSessions.get(apiSessionId)?.deviceId) {
          const refusal = await evaluateMobileSessionRequest(request, apiSessionId, url.pathname);
          if (refusal) {
            audit.warn("mobile route denied", {
              sessionRef: remoteSessionRef(apiSessionId),
              path: url.pathname,
              reason: refusal.reason,
              detail: refusal.detail,
            });
            json(response, refusal.status, { error: refusal.error, reason: refusal.reason });
            return;
          }
        }

        if (request.method === "POST" && url.pathname === "/api/agent-usage/read") {
          response.setHeader("Cache-Control", "no-store");
          const mobileSession = apiSessionId ? activeSessions.get(apiSessionId) : undefined;
          let body: Record<string, unknown>;
          try {
            body = await readRequestBody(request);
          } catch {
            json(response, 400, { error: "Invalid provider usage request." });
            return;
          }
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            json(response, 400, { error: "Invalid provider usage request." });
            return;
          }
          if (
            Object.keys(body).some((key) => key !== "sessionId") ||
            (Object.hasOwn(body, "sessionId") &&
              (typeof body.sessionId !== "string" || !body.sessionId.trim() || body.sessionId.length > 512))
          ) {
            json(response, 400, { error: "Invalid provider usage request." });
            return;
          }
          const requestedSessionId = typeof body.sessionId === "string" ? body.sessionId : undefined;
          const isPhone = Boolean(mobileSession?.deviceId);
          const profileId = (apiSessionId && registry.get(apiSessionId)?.profileId) || mobileSession?.profileId || "";

          const accessRefusal = (): { error: string; reason: string } | undefined => {
            let currentProfileId = profileId;
            if (isPhone) {
              const currentSession = apiSessionId ? activeSessions.get(apiSessionId) : undefined;
              if (
                !currentSession?.deviceId ||
                !currentSession.pairId ||
                currentSession.deviceId !== mobileSession?.deviceId ||
                currentSession.pairId !== mobileSession?.pairId
              ) {
                return { error: "This paired phone session is no longer active.", reason: "paired-session-ended" };
              }
              currentProfileId = (apiSessionId && registry.get(apiSessionId)?.profileId) || currentSession.profileId;
              if (
                currentProfileId !== profileId ||
                runtime.isMobileSessionStillAuthorized?.(currentSession.deviceId, currentProfileId) !== true
              ) {
                return {
                  error: "This phone is no longer authorized for the active profile.",
                  reason: "profile-authorization-changed",
                };
              }
              const device = runtime.getMobileAttachmentContext?.(currentSession.deviceId)?.device;
              if (!device || device.pairId !== currentSession.pairId || device.revoked) {
                return { error: "This paired phone is no longer available.", reason: "paired-device-unavailable" };
              }
              if (!device.capabilities.includes("status.read")) {
                return {
                  error: "Provider usage requires the status.read permission for this phone.",
                  reason: "capability-missing",
                };
              }
            }
            if (requestedSessionId && !targetBelongsToCaller(runtime, requestedSessionId, currentProfileId, true)) {
              return {
                error: "That Gemini session is outside the profile this client is using.",
                reason: "target-outside-profile",
              };
            }
            return undefined;
          };

          const initialRefusal = accessRefusal();
          if (initialRefusal) {
            json(response, 403, initialRefusal);
            return;
          }
          if (!runtime.readAgentUsage) {
            json(response, 503, { error: "Provider usage is unavailable on this host." });
            return;
          }
          try {
            const rows = await runtime.readAgentUsage(requestedSessionId, false);
            const finalRefusal = accessRefusal();
            if (finalRefusal) {
              json(response, 403, finalRefusal);
              return;
            }
            json(response, 200, projectMobileAgentUsage(Array.isArray(rows) ? rows : []));
          } catch {
            json(response, 500, { error: "Could not read provider usage." });
          }
          return;
        }

        // Upload and read for desktop-class callers. After the mobile gate on purpose: a phone has its own sealed
        // path with its own limits, and these routes would hand it the desktop ones.
        const attachmentTransferRoute =
          request.method === "POST" ? ATTACHMENT_TRANSFER_ROUTES[url.pathname] : undefined;
        if (attachmentTransferRoute) {
          const session = apiSessionId ? activeSessions.get(apiSessionId) : undefined;
          if (!apiSessionId || !session) {
            json(response, 400, {
              error:
                "Attachment transfer requires a bound session — include the strideterm cookie or X-Strideterm-Client-Id header.",
            });
            return;
          }
          if (session.deviceId) {
            json(response, 403, { error: "Attachment transfer is not available to a mobile session" });
            return;
          }
          try {
            const profileId = session.profileId || registry.get(apiSessionId)?.profileId || "";
            const body = await readRequestBody(request);
            const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : "";
            const root = resolveAttachmentRoot(runtime, workspaceId, profileId);
            json(response, 200, await attachmentTransferRoute(url.pathname, root, body, remoteViewerId(apiSessionId)));
          } catch (error) {
            json(response, 400, { error: (error as Error).message || "Attachment request refused" });
          }
          return;
        }

        const detailRoute = request.method === "GET" ? DETAIL_ROUTES[url.pathname] : undefined;
        if (detailRoute) {
          const resourceKey = detailRoute(url);
          if (!resourceKey || !isKnownResourceKey(resourceKey)) {
            json(response, 400, { error: "Missing or invalid resource id" });
            return;
          }
          const rawPayload = runtime.getPayload() as Record<string, unknown>;
          // A detail request is ALWAYS profile-scoped: the session's profile, or —
          // for an unbound caller — the server's default profile. Never null (which
          // resourceProfileAuthorized now denies), so an unbound client is confined
          // to one profile's resources rather than authorized for everything.
          const boundProfile = apiSessionId ? registry.get(apiSessionId)?.profileId : undefined;
          const profileId = boundProfile ?? registry.resolveFallbackProfileId(rawPayload.appState) ?? null;
          if (!resourceProfileAuthorized(rawPayload, profileId, resourceKey)) {
            json(response, 403, { error: "Resource is not in your active profile" });
            return;
          }
          if (url.pathname === "/api/gitlab/job-log") {
            // Authorised above (prKey in the caller's profile). The log is read on demand and answered as-is:
            // never cached in the payload, never broadcast, and the body carries only the stripped tail.
            try {
              const parsedLog = validateIpc(
                gitlabJobLogSchema,
                {
                  prKey: url.searchParams.get("prKey"),
                  jobId: Number(url.searchParams.get("jobId")),
                  ...(url.searchParams.get("projectId")
                    ? { projectId: Number(url.searchParams.get("projectId")) }
                    : {}),
                  ...(url.searchParams.get("maxBytes") ? { maxBytes: Number(url.searchParams.get("maxBytes")) } : {}),
                },
                "GET /api/gitlab/job-log",
              );
              const logViewerId = apiSessionId && registry.get(apiSessionId) ? remoteViewerId(apiSessionId) : undefined;
              json(response, 200, await runtime.readGitLabJobLog(parsedLog, logViewerId));
            } catch (error) {
              const msg = errorMessage(error, "Job log is not available");
              json(response, refusalStatus(error, msg), refusalBody(error, msg));
            }
            return;
          }
          const detail = buildResourceDetail(rawPayload, profileId, resourceKey);
          if (!detail) {
            json(response, 404, { error: "Resource not available yet" });
            return;
          }
          json(response, 200, detail);
          return;
        }

        // Remote-client-scoped activation endpoints — derive clientId from cookie or token client id.
        if (url.pathname.startsWith("/api/remote-client/")) {
          if (!apiSessionId || !activeSessions.has(apiSessionId)) {
            json(response, 401, { error: "No active session" });
            return;
          }
          let body: Record<string, unknown>;
          try {
            body = await readRequestBody(request);
          } catch (err) {
            json(response, 400, { error: (err as Error).message || "invalid request body" });
            return;
          }
          try {
            // Diagnostic for the mobile workspace flip-flop: compare this sessionRef
            // against the one logged at "WebSocket session resolution" — if HTTP
            // activations and the WS socket resolve to DIFFERENT sessionRefs for the
            // same client, the active-workspace selection is split across two registry
            // contexts (HTTP writes one, WS broadcasts read the other).
            log.debug("remote-client activation request", {
              method: request.method,
              path: url.pathname,
              sessionRef: remoteSessionRef(apiSessionId),
            });
            // The remote client is an independent viewer: activation mutates
            // ONLY its own RemoteClientContext (profile/workspace/session) and
            // never touches a desktop windowSlot. The runtime methods spawn
            // PTYs for the newly viewed workspace and broadcast state — every
            // socket gets a per-client composed payload with its own view.
            if (request.method === "POST" && url.pathname === "/api/remote-client/target/activate") {
              const parsed = validateIpc(
                remoteClientTargetActivateSchema,
                body,
                "POST /api/remote-client/target/activate",
              );
              const mobileSession = activeSessions.get(apiSessionId);
              if (
                mobileSession?.deviceId &&
                !runtime.isMobileSessionStillAuthorized?.(mobileSession.deviceId, parsed.profileId)
              ) {
                json(response, 403, { error: "This phone cannot access that profile" });
                return;
              }
              await runtime.activateTargetForRemoteClient(apiSessionId, parsed.profileId, parsed.workspaceId, registry);
              if (mobileSession?.deviceId) mobileSession.profileId = parsed.profileId;
            } else if (request.method === "POST" && url.pathname === "/api/remote-client/profile/activate") {
              const profileId = String(body.profileId ?? "");
              const mobileSession = activeSessions.get(apiSessionId);
              if (
                mobileSession?.deviceId &&
                !runtime.isMobileSessionStillAuthorized?.(mobileSession.deviceId, profileId)
              ) {
                json(response, 403, { error: "This phone cannot access that profile" });
                return;
              }
              await runtime.activateProfileForRemoteClient(apiSessionId, profileId, registry);
              if (mobileSession?.deviceId) mobileSession.profileId = profileId;
            } else if (request.method === "POST" && url.pathname === "/api/remote-client/workspace/activate") {
              await runtime.activateWorkspaceForRemoteClient(apiSessionId, String(body.workspaceId ?? ""), registry);
            } else if (request.method === "POST" && url.pathname === "/api/remote-client/session/activate") {
              await runtime.activateSessionForRemoteClient(
                apiSessionId,
                String(body.workspaceId ?? ""),
                String(body.sessionId ?? ""),
                registry,
              );
            } else {
              json(response, 404, { error: "Not found" });
              return;
            }
            // The central adapter (attached __remoteCtx) composes per-client and
            // slims to the v2 core; just hand it the raw payload.
            json(response, 200, runtime.getPayload());
          } catch (err) {
            json(response, 400, { error: (err as Error).message || "Activation failed" });
          }
          return;
        }

        const slotAwareHandler = request.method === "POST" ? slotAwareRoute[url.pathname] : undefined;
        if (slotAwareHandler) {
          let body: Record<string, unknown>;
          try {
            body = await readRequestBody(request);
          } catch (err) {
            json(response, 400, { error: (err as Error).message || "invalid request body" });
            return;
          }
          // Let the response adapter's mutation ack name the resources this route
          // changed (from prKey/workspaceId in the body).
          const slotAckCtx = (response as ResponseWithCtx).__remoteCtx;
          if (slotAckCtx) slotAckCtx.body = body as Record<string, unknown>;
          // Viewer-aware routes mutate state in the context of the caller's
          // profile. The remote client IS the viewer: pass its viewer id
          // (`remote:<sessionId>`) — the runtime resolves the profile through
          // the registry, so these operations work even when the client's
          // profile is not open in any desktop window, and per-viewer
          // mutations (grid, activation mirror) land on the remote context
          // instead of a desktop slot. A token-only caller that skipped the
          // session/client-id binding must NOT get to mutate.
          const viewerId = apiSessionId && registry.get(apiSessionId) ? remoteViewerId(apiSessionId) : "";
          if (!viewerId) {
            json(response, 400, {
              error:
                "Slot-aware operation requires a bound session — include the strideterm cookie or X-Strideterm-Client-Id header so the server can resolve which profile to act on.",
            });
            return;
          }
          const automationOperation = (
            {
              "/api/automation/create": "create",
              "/api/automation/update": "update",
              "/api/automation/set-enabled": body.enabled === true ? "enable" : "disable",
              "/api/automation/run-now": "run",
              "/api/automation/stop-run": "stop",
              "/api/automation/delete-runs": "delete-history",
            } as Record<string, string>
          )[url.pathname];
          const auditedSession = apiSessionId ? activeSessions.get(apiSessionId) : undefined;
          const auditAutomation = (status: "success" | "failure", result?: unknown) => {
            if (!automationOperation) return;
            const createdId =
              result && typeof result === "object" ? (result as { workspaceId?: unknown }).workspaceId : undefined;
            const target = createdId || body.workspaceId || body.parentWorkspaceId || "";
            recordMobileSessionAudit(
              auditedSession,
              "session.automation",
              status,
              `op=${automationOperation} workspace=${auditDetailValue(target)}`,
            );
          };
          const controller = new AbortController();
          const onResponseClose = () => controller.abort();
          response.once("close", onResponseClose);
          try {
            const mobile = auditedSession?.origin === "mobile";
            const result =
              mobile && url.pathname === "/api/automation/create"
                ? await runtime.createAutomation(
                    validateIpc(automationCreateSchema, body, "POST /api/automation/create"),
                    viewerId,
                    undefined,
                    "mobile",
                  )
                : mobile && url.pathname === "/api/automation/update"
                  ? await runtime.updateAutomation(
                      validateIpc(automationUpdateSchema, body, "POST /api/automation/update"),
                      viewerId,
                      "mobile",
                    )
                  : await slotAwareHandler(
                      body,
                      viewerId,
                      controller.signal,
                      requestCapabilities(request.url || "/", request.headers),
                    );
            auditAutomation("success", result);
            json(response, 200, result);
          } catch (err) {
            auditAutomation("failure");
            const msg = errorMessage(err, "Slot operation failed");
            json(response, refusalStatus(err, msg), refusalBody(err, msg));
          } finally {
            response.removeListener("close", onResponseClose);
          }
          return;
        }

        await handleApiRequest(
          runtime,
          request,
          response,
          broadcast,
          (apiSessionId && registry.get(apiSessionId)?.profileId) || "",
          Boolean(apiSessionId && activeSessions.get(apiSessionId)?.deviceId),
          apiSessionId,
        );
        return;
      }

      // First-hit bootstrap: a freshly-shared QR/URL arrives as
      // `GET /?token=<master>`. Validate the token, mint a fresh session,
      // and 302 the browser to a clean URL. Net effect: the master token
      // appears in network logs / browser history exactly once (the
      // initial HTTP request) and never again — the cookie carries every
      // subsequent request, including the WebSocket upgrade.
      if (request.method === "GET" && url.pathname === "/" && url.searchParams.has("token")) {
        if (!tokensEqual(url.searchParams.get("token") || "", token)) {
          const blocked = failedAuthentication(request, "token");
          writeHead(response, blocked ? 429 : 401, { "Content-Type": "text/plain; charset=utf-8" });
          response.end(blocked ? "Too many failed authentication attempts" : "Unauthorized");
          return;
        }
        const sessionId = mintSession(url.searchParams.get("profileId") || "", {
          origin: "token",
          remoteAddress: authAddress(request),
        });
        const record = activeSessions.get(sessionId)!;
        writeHead(response, 302, {
          "Set-Cookie": `${SESSION_COOKIE_NAME}=${sessionId}; ${buildSessionCookieAttrs(
            request.headers,
            ((record.expiresAt ?? Date.now()) - Date.now()) / 1000,
          )}`,
          Location: "/",
        });
        response.end();
        return;
      }

      // Static asset fetches don't gate on auth (they're harmless JS/CSS
      // bundles served to any LAN peer who guesses the URL), but the
      // renderer's API + WS calls do. Keeping static open avoids a
      // brittle dependency on every asset path also having auth headers.
      await serveStatic(staticRoot, requestUrl, request.headers, response);
    } catch (err) {
      log.error("unhandled HTTP request error", { err: (err as Error)?.message || String(err) });
      if (!response.headersSent) {
        try {
          writeHead(response, 500, { "Content-Type": "text/plain; charset=utf-8" });
          response.end("Internal server error");
        } catch {
          // response is in a bad state (socket gone, etc.) — nothing more we can do
        }
      }
    }
  }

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

  const { handleMobileSessionBootstrap } = createRemoteMobileBootstrap({
    runtime,
    audit,
    activeSessions,
    loopbackOrigin,
    endMobileSession,
    mintMobileSession,
    recordMobileSessionAudit,
  });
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
