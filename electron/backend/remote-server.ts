import { DESKTOP_ACTIVITY_TTL_MS, PEER_DESKTOP_ACTIVITY_PATH } from "./mobile/mobile-continuity.js";
import { cancelFileSearch } from "./file-search.js";
import { AUTOMATION_RUN_FINISHED_CHANNEL } from "../shared/automation-events-channel.js";
import { automationCreateSchema, automationUpdateSchema } from "../shared/automation-api.js";
/// <reference types="node" />
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { WebSocketServer } from "ws";
import { isTerminalReply } from "../shared/terminal-input.js";
import * as attachments from "./attachments.js";
import { type AttachmentReadRequest, type AttachmentReadResult } from "../shared/attachment-upload.js";
import { projectMobileAgentUsage } from "./agent-usage/mobile-projection.js";
import {
  mobileSessionBootstrapSchema,
  remoteClientTargetActivateSchema,
  mobileAttachmentEnvelopeSchema,
  gitlabJobLogSchema,
  validateIpc,
  wsDockerShellResizeSchema,
  wsDockerShellWriteSchema,
  wsResourceInterestSchema,
  wsGitInterestSchema,
  wsTerminalInputSchema,
  wsTerminalSubmitSchema,
  wsTerminalResizeSchema,
  wsTerminalSubscribeSchema,
  wsClientTerminalTimingSchema,
} from "./ipc-schemas.js";
import type { TerminalReplayUpdate } from "./terminal-replay-buffer.js";
import { resolveRemoteAccessPort, resolveRemoteBindHost } from "../../config/app-config.js";
import { getLogger, createAuditLogger } from "./logger.js";
import { RemoteClientRegistry } from "./remote-client-registry.js";
import { remoteViewerId } from "./viewer-id.js";
import { createPeerFrontDoor, type PeerOriginHost } from "./peer-origin.js";
import type { PeerAttachmentList, PeerAttentionSummary, PeerDirectoryListing, PeerHello } from "../shared/peers.js";
import type { InstallationNote, SaveInstallationNote, UndoInstallationNote } from "../shared/sidebar-notes.js";
import { errorMessage } from "../shared/error-message.js";
import { classifyMobileRoute, evaluateMobileRoute } from "./mobile-session-route-policy.js";
import { NOTIFICATION_TARGET_REMOVED_CHANNEL } from "../shared/notification-lifecycle.js";
import { APPROVAL_RECORDED_CHANNEL } from "../shared/approval-events.js";
import { AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL } from "../shared/azure-closed-pr-cleanup-events.js";
import { CLOSED_PR_CLEANUP_FINISHED_CHANNEL } from "../shared/closed-pr-cleanup-events.js";
import { OPERATION_FINISHED_CHANNEL } from "../shared/operation-events.js";
import { SSH_FILE_TRANSFER_FINISHED_CHANNEL, SSH_FILE_TRANSFER_PROGRESS_CHANNEL } from "../shared/ssh-file-events.js";
import { REVIEW_GIT_OPERATION_CHANNEL } from "../shared/review-git-events.js";
import {
  buildResourceDetail,
  isKnownResourceKey,
  resourceProfileAuthorized,
  resourceRevision,
  REMOTE_STATE_PROTOCOL,
  selectCapabilities,
  servesRemoteCore,
} from "./remote-core.js";
import {
  SESSION_COOKIE_NAME,
  buildSessionCookieAttrs,
  SOCKET_STALL_THRESHOLD_BYTES,
  SOCKET_HARD_CEILING_BYTES,
  MAX_SUBSCRIBED_SESSIONS,
  type Runtime,
  isDesktopPrivateSshSession,
  remoteSshFilePromptOwner,
  writeHead,
  type MobileSessionRecord,
} from "./remote-server-support.js";
export { buildSessionCookieAttrs } from "./remote-server-support.js";
import {
  terminalBackpressureDecision,
  socketStallDecision,
  drainTelemetryTransition,
  makeStateCoalescer,
  createRemoteTelemetry,
} from "./remote-telemetry.js";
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
  ACK_MUTATION_ROUTES,
  adaptRemoteResponse,
  requestProtocol,
  requestCapabilities,
  requestBootstrapRevision,
} from "./remote-response-adapter.js";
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
  // Sockets we've already debug-logged a raw (uncomposed) broadcast for, so the
  // diagnostic below fires at most once per socket instead of once per broadcast.
  const rawBroadcastLogged = new WeakSet<import("ws").WebSocket>();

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

  // Minimal in-memory rate limiter scoped to the mobile ticket-bootstrap
  // route only (no general rate-limiting middleware exists elsewhere in this
  // file to reuse). The route is unauthenticated by design — the ticket IS
  // the auth — so it must not become a brute-force oracle even though the
  // ticket secret's 256 bits already make brute force computationally
  // infeasible within the 60s TTL; this is defense in depth against request
  // flooding, not the primary defense.
  //
  // WHAT IT IS KEYED ON, AND WHY THAT CHANGED (production hardening §5 "Session" 8). On the RELAY
  // instance every request arrives from `127.0.0.1`, because the connector is the only client — so a
  // per-address bucket was ONE bucket shared by every paired phone, and one malicious device could
  // exhaust it for all of them. The relay states which device it verified in a header the desktop
  // accepts only alongside the connector's guard secret (which every request to this instance must
  // carry), so the bucket is now per device there. The LEGACY instance keeps the network principal,
  // because that is genuinely all it knows about an unauthenticated caller, plus a global ceiling so
  // a rotating source address cannot turn many small buckets into an unbounded one.
  //
  // NEITHER IS A DURABLE SECURITY BOUND, and the distinction matters (production hardening §9): both
  // live in process memory and both reset on restart. The security bound on this route is the
  // single-use 60-second ticket with a 256-bit secret; these are load shedding.
  const MOBILE_BOOTSTRAP_RATE_LIMIT_WINDOW_MS = 60_000;
  const MOBILE_BOOTSTRAP_RATE_LIMIT_MAX = 20;
  /** The whole route, across every key. Bounds a caller that varies its key to get many buckets. */
  const MOBILE_BOOTSTRAP_GLOBAL_MAX = 200;
  const mobileBootstrapAttempts = new Map<string, { count: number; windowStart: number }>();
  let mobileBootstrapGlobal = { count: 0, windowStart: 0 };

  function countedInWindow(
    entry: { count: number; windowStart: number },
    now: number,
  ): { count: number; windowStart: number } {
    if (now - entry.windowStart >= MOBILE_BOOTSTRAP_RATE_LIMIT_WINDOW_MS) return { count: 1, windowStart: now };
    return { count: entry.count + 1, windowStart: entry.windowStart };
  }

  function mobileBootstrapRateLimited(principal: string): boolean {
    const now = Date.now();
    // The global ceiling first, so a caller shopping for fresh keys is bounded even before its own
    // bucket is. Deliberately an order of magnitude above the per-key limit: it is a backstop, not
    // the limit.
    mobileBootstrapGlobal = countedInWindow(mobileBootstrapGlobal, now);
    if (mobileBootstrapGlobal.count > MOBILE_BOOTSTRAP_GLOBAL_MAX) return true;

    const key = principal || "unknown";
    const entry = mobileBootstrapAttempts.get(key);
    if (!entry) {
      // One entry per key per window, and stale ones are swept whenever the map grows past a small
      // ceiling — the map itself must not become the unbounded thing.
      if (mobileBootstrapAttempts.size > 512) {
        for (const [existingKey, existing] of mobileBootstrapAttempts) {
          if (now - existing.windowStart >= MOBILE_BOOTSTRAP_RATE_LIMIT_WINDOW_MS) {
            mobileBootstrapAttempts.delete(existingKey);
          }
        }
      }
      mobileBootstrapAttempts.set(key, { count: 1, windowStart: now });
      return false;
    }
    const next = countedInWindow(entry, now);
    mobileBootstrapAttempts.set(key, next);
    return next.count > MOBILE_BOOTSTRAP_RATE_LIMIT_MAX;
  }

  /**
   * The device the RELAY says is presenting this request, or "".
   *
   * Only ever read on a loopback-origin instance, and only because every request to that instance has
   * already passed the connector guard — so the header is the relay's statement rather than a client's
   * claim. The connector is what makes that true on BOTH paths: it passes through the Worker's own stamp
   * on a plaintext stream and sets it from the relay-stamped `d` on an e2e-wrapped one, dropping
   * whatever the inner frame (the phone's) carried. On the legacy instance it is ignored entirely:
   * nothing upstream there verifies a device, so believing the header would be believing the caller.
   */
  function relayVerifiedDeviceId(headers: IncomingMessage["headers"]): string {
    if (!isLoopbackOrigin) return "";
    const value = headers["x-strideterm-relay-device"];
    return typeof value === "string" ? value : "";
  }

  /**
   * The origins THIS server currently answers on, for the ticket's origin binding.
   *
   * The relay instance has exactly one and it was given to it by the relay manager. The legacy
   * instance's list is whatever the runtime is publishing right now, which is the point: a ticket
   * minted for a quick tunnel that has since been replaced names an origin that is no longer in the
   * list, so it stops being redeemable rather than working against the new tunnel (production
   * hardening §5 "Ticket" 4).
   */
  function ticketRedemptionContext(): { transport: "relay" | "legacy"; origins: string[] } {
    if (isLoopbackOrigin) return { transport: "relay", origins: [loopbackOrigin.publicOrigin] };
    // The authoritative list, from the runtime. Falling back to the bound URLs keeps an older host
    // (or a test double) working rather than refusing every ticket.
    const urls = runtime.listMobileTicketOrigins?.() ?? runtime.listRemoteUrls?.() ?? [];
    const origins = new Set<string>();
    for (const url of urls) {
      try {
        origins.add(new URL(url).origin);
      } catch {
        // A malformed entry cannot match a normalized origin anyway; skipping it is the same answer.
      }
    }
    return { transport: "legacy", origins: [...origins] };
  }

  /**
   * `POST /api/mobile/session/bootstrap` (plan §9.2 steps 5-6): unauthenticated
   * but ticket-authenticated exchange of a single-use WebView session ticket
   * for the same HttpOnly session cookie the `?token=` bootstrap mints below.
   * Never trusts profile/capabilities/deviceId from the request body — only
   * from the consumed ticket record (plan §10.6).
   */
  async function handleMobileSessionBootstrap(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const remoteAddress = request.socket?.remoteAddress || "";
    const relayDeviceId = relayVerifiedDeviceId(request.headers);
    // A ticket redeemed on the relay instance was presented by SOME device the relay verified, and the
    // connector says which. A request with no device header did not come through that path intact, so
    // it is refused rather than treated as a caller with no identity: skipping the ticket↔device
    // binding and pooling every phone into one rate-limit bucket is the failure this closes.
    if (isLoopbackOrigin && !relayDeviceId) {
      audit.warn("mobile session bootstrap rejected: relay did not name the presenting device", { remoteAddress });
      writeHead(response, 401, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Unauthorized");
      return;
    }
    // On the relay instance the principal is the device the relay verified; on the legacy one it is
    // the network address, which is all there is.
    if (mobileBootstrapRateLimited(relayDeviceId ? `device:${relayDeviceId}` : `addr:${remoteAddress}`)) {
      audit.warn("mobile session bootstrap rate-limited", { remoteAddress });
      writeHead(response, 429, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Too Many Requests");
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await readRequestBody(request);
    } catch {
      audit.warn("mobile session bootstrap rejected", {
        routeCategory: "mobile-session-bootstrap",
        statusCode: 400,
        reason: "body-read",
      });
      writeHead(response, 400, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Bad Request");
      return;
    }

    let parsed: { ticketId: string; secret: string };
    try {
      parsed = validateIpc(mobileSessionBootstrapSchema, body, "POST /api/mobile/session/bootstrap");
    } catch {
      audit.warn("mobile session bootstrap rejected", {
        routeCategory: "mobile-session-bootstrap",
        statusCode: 400,
        reason: "invalid-schema",
      });
      writeHead(response, 400, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Bad Request");
      return;
    }

    const ticket =
      runtime.consumeMobileWebSessionTicket?.(parsed.ticketId, parsed.secret, ticketRedemptionContext()) ?? null;
    if (!ticket) {
      // Generic failure — don't disclose unknown vs. expired vs. wrong secret vs. wrong server vs. an
      // origin this server no longer answers on. The store spends the ticket in the cases where the
      // secret was right, so none of them is a retryable probe.
      audit.warn("mobile session bootstrap rejected", { remoteAddress });
      writeHead(response, 401, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Unauthorized");
      return;
    }
    if (runtime.isMobileSessionPaused?.(ticket.deviceId)) {
      audit.warn("mobile session bootstrap rejected", {
        remoteAddress,
        deviceRef: remoteSessionRef(ticket.deviceId),
        reason: "temporarily-paused",
      });
      writeHead(response, 423, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Remote UI access is temporarily paused on the desktop.");
      return;
    }
    // AND THE PRESENTER HAS TO BE THE DEVICE THE TICKET NAMES, when the relay is in a position to say
    // who is presenting it. Without this, a viewer session belonging to device A could redeem a ticket
    // minted for device B if it ever obtained one — the ticket is single-use and short-lived, but "who
    // is holding it" is a check the relay can make for free and the desktop cannot make otherwise.
    if (relayDeviceId && relayDeviceId !== ticket.deviceId) {
      audit.warn("mobile session bootstrap rejected: relay device does not match the ticket", { remoteAddress });
      writeHead(response, 401, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Unauthorized");
      return;
    }

    const appState = (runtime.getPayload() as Record<string, unknown>).appState as
      | {
          profiles?: Array<{ id?: string }>;
          workspaces?: Array<{ id?: string; profileId?: string }>;
        }
      | undefined;
    const targetExists =
      Boolean(appState?.profiles?.some((profile) => profile.id === ticket.profileId)) &&
      (!ticket.workspaceId ||
        appState?.workspaces?.some(
          (workspace) => workspace.id === ticket.workspaceId && (workspace.profileId || "default") === ticket.profileId,
        ));
    if (!targetExists) {
      audit.warn("mobile session bootstrap target unavailable", {
        remoteAddress,
        deviceRef: remoteSessionRef(ticket.deviceId),
        reason: "ticket-target-unavailable",
      });
      writeHead(response, 409, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      response.end(
        "The requested profile or workspace is no longer available. Choose a workspace and request a new session.",
      );
      return;
    }

    // ONE LIVE SESSION PER DEVICE ON THIS SERVER. A device that bootstraps again has abandoned the page
    // the old session served, but the old one used to linger until its idle deadline (30 minutes then) with
    // its sockets open (2026-10-05). Ending it here, with the reason the page maps to `superseded`,
    // closes those sockets and keeps a stale cookie from outliving the one that replaced it.
    for (const [existingId, existing] of [...activeSessions]) {
      if (existing.deviceId === ticket.deviceId) endMobileSession(existingId, "superseded");
    }
    const encodedPanelId = request.headers["x-strideterm-preferred-panel-id"];
    let preferredPanelId: string | undefined;
    if (typeof encodedPanelId === "string" && encodedPanelId.length <= 2_400) {
      try {
        preferredPanelId = decodeURIComponent(encodedPanelId);
      } catch {
        // Ignore malformed optional navigation preferences.
      }
    }
    let sessionId: string;
    try {
      sessionId = mintMobileSession(ticket, preferredPanelId);
    } catch {
      writeHead(response, 409, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      response.end("The requested workspace is no longer available. Choose a workspace and request a new session.");
      return;
    }
    const sessionRef = remoteSessionRef(sessionId);
    recordMobileSessionAudit(
      activeSessions.get(sessionId),
      "session.started",
      "success",
      `profile=${ticket.profileId} transport=${ticket.transport} sessionRef=${sessionRef}${
        ticket.commandRef ? ` cmd=${ticket.commandRef}` : ""
      }`,
    );
    audit.info("mobile session bootstrap succeeded", {
      remoteAddress,
      sessionRef,
      deviceRef: remoteSessionRef(ticket.deviceId),
    });
    writeHead(response, 204, {
      "Set-Cookie": `${SESSION_COOKIE_NAME}=${sessionId}; ${buildSessionCookieAttrs(request.headers)}`,
      "Cache-Control": "no-store",
    });
    response.end();
  }

  // Per-socket terminal-stream routing + backpressure state.
  //  - mode: "legacy" until the client sends its first terminal:subscribe, then
  //    "filtered". A legacy socket (e.g. a page loaded before this rollout)
  //    keeps receiving the full terminal broadcast so it never blanks out.
  //  - sessions: subscribed ids mapped to the last sequence replayed to this
  //    socket. Older renderers can answer queries found in the history.
  //  - congested: once tripped, every send to this socket is suppressed while
  //    the 1013 close handshake drains (the "whole-socket gate").
  type SocketRouting = {
    mode: "legacy" | "filtered";
    sessions: Map<string, number>;
    congested: boolean;
    closeTimer: ReturnType<typeof setTimeout> | null;
    /**
     * Bytes of replay frames still queued on this socket. Replay is a bounded,
     * expected burst — it must not make the next live frame trip the bound, or a
     * reconnect into a grid becomes a 1013 loop. Maintained precisely: bumped
     * when a replay is enqueued and decremented by that replay's send-drain
     * callback when it flushes, so it only ever counts replay actually in the
     * queue — never already-drained replay or any live/state byte.
     */
    exemptBytes: number;
    /**
     * Client session id resolved at subscribe time, used to re-validate profile
     * access on every routed frame (a profile switch must stop old-profile
     * sessions immediately). Same identity subscribe authz used, so the two can
     * never disagree.
     */
    clientSessionId: string;
    /**
     * Latest-wins coalescer for this socket's state:updated frames. Created on
     * the first state send. Keeps at most one state frame in flight and one
     * newest pending, so a mutation burst never queues N historical snapshots.
     */
    stateCoalescer: ReturnType<typeof makeStateCoalescer> | null;
    /**
     * When the live backlog first crossed SOCKET_STALL_THRESHOLD_BYTES without
     * since draining below it, or null while healthy. Drives socketStallDecision
     * in the periodic sweep — the socket is closed only if this timestamp ages
     * past the grace window with no drain progress.
     */
    backlogSince: number | null;
    /**
     * When the live backlog FIRST crossed the watermark, and unlike backlogSince
     * NOT reset when it shrinks — so the telemetry can record total end-to-end
     * time-to-drain (first-crossing → cleared), not just the final drain step.
     * backlogSince drives the stall/close grace (must reset on progress);
     * backlogEnteredAt drives the drain-time metric (must not). Null while healthy.
     */
    backlogEnteredAt: number | null;
    /** Previous live-backlog sample, so the sweep can detect drain progress. */
    lastLiveBacklog: number;
    /** Server-minted isolation boundary for Git interests owned by this socket. */
    interestOwnerPrefix: string;
    /**
     * Detail resources this socket has declared interest in (mounted panes /
     * visible grid cells), analogous to the terminal subscription set. Only
     * known + profile-authorized keys are stored; recomputed on every
     * resource:interest message and resent by the client on reconnect.
     */
    interests: Set<string>;
    /**
     * Last revision token pushed to this socket per interested resource, so a
     * state:updated only emits a resource:invalidate when the resource actually
     * changed (no pointless refetch of an unchanged detail).
     */
    sentRevisions: Map<string, string>;
  };
  const socketRouting = new WeakMap<import("ws").WebSocket, SocketRouting>();
  // Maps each WS socket to its advertised state-protocol version (2 for a slim
  // client, 1/absent for a legacy tab that must keep receiving full payloads).
  const socketProtocol = new WeakMap<import("ws").WebSocket, number>();
  // Maps each WS socket to its negotiated capability set (see selectCapabilities).
  const socketCapabilities = new WeakMap<import("ws").WebSocket, string[]>();
  // Upper bound on resource-interest keys one message may carry — a defence
  // against a buggy/hostile client, sized well above any real visible grid.
  const MAX_INTERESTS = 128;

  // Diagnostics only — frame sizes, coalescing counts, backlog high-water and
  // drain times. Never a hard pass/fail limit (see the backpressure policy in
  // plan-remote-payload-slim.md). Logged periodically and on close.
  const telemetry = createRemoteTelemetry();
  function rebuildWorkspaceProfiles(): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appState = ((runtime.getPayload() as any)?.appState || {}) as any;
    serverState.cachedWorkspaceProfiles = new Map<string, string>(
      ((appState.workspaces as { id?: string; profileId?: string }[]) || [])
        .filter((ws) => ws?.id)
        .map((ws) => [String(ws.id), String(ws.profileId || "default")]),
    );
  }
  rebuildWorkspaceProfiles();

  function routingFor(socket: import("ws").WebSocket): SocketRouting {
    let routing = socketRouting.get(socket);
    if (!routing) {
      routing = {
        mode: "legacy",
        sessions: new Map(),
        congested: false,
        closeTimer: null,
        exemptBytes: 0,
        clientSessionId: "",
        stateCoalescer: null,
        backlogSince: null,
        backlogEnteredAt: null,
        lastLiveBacklog: 0,
        interestOwnerPrefix: randomUUID(),
        interests: new Set(),
        sentRevisions: new Map(),
      };
      socketRouting.set(socket, routing);
    }
    return routing;
  }

  /**
   * Mark a socket congested and start a bounded close→terminate sequence. Once
   * congested, checkedSend suppresses ALL further sends to it, so queued memory
   * can actually drain instead of being re-grown by state/docker/ssh messages.
   */
  function markCongested(socket: import("ws").WebSocket, bufferedBytes: number, frameBytes: number): void {
    const routing = routingFor(socket);
    if (routing.congested) return;
    routing.congested = true;
    log.warn("WebSocket backpressure limit exceeded — closing client", {
      sessionRef: remoteSessionRef(socketSession.get(socket) || ""),
      bufferedBytes,
      frameBytes,
      subscriptions: routing.sessions.size,
    });
    try {
      socket.close(1013, "backpressure");
    } catch {
      // already closing/closed
    }
    routing.closeTimer = setTimeout(() => {
      serverState.congestionTerminateCount++;
      try {
        socket.terminate();
      } catch {
        // noop
      }
    }, congestionCloseGraceMs);
    routing.closeTimer.unref?.();
  }

  /**
   * Single checked send for every outbound WS message. Respects the congestion
   * gate and skips non-open sockets. A FILTERED socket is bounded on EVERY
   * non-replay send (terminal, state:updated, docker, ssh) — any of them can push
   * it into congestion, so the queue is bounded across all message types.
   * LEGACY (pre-rollout) sockets are never tripped: they have no resubscribe/
   * replay path to heal a 1013-induced gap, so unbounded-but-eventually-delivered
   * is the lesser evil (dead sockets are still reaped by the heartbeat).
   * Replay (`exempt: true`) is excluded from the bound — a bounded one-shot
   * payload per session — and its bytes are credited as exempt only while they
   * sit in the queue: the send-drain callback uncredits them the moment they
   * flush, so a later live frame is measured against the real backlog.
   */
  function checkedSend(socket: import("ws").WebSocket, data: string, opts?: { exempt?: boolean }): void {
    if (socket.readyState !== socket.OPEN) return;
    const routing = socketRouting.get(socket);
    if (routing?.congested) return;
    const bytes = Buffer.byteLength(data);
    if (routing?.mode === "filtered" && !opts?.exempt) {
      const buffered = socketBufferedAmount(socket);
      telemetry.recordFrame(bytes);
      telemetry.recordBacklog(Math.max(0, buffered - (routing.exemptBytes || 0)));
      // Memory-safety ceiling ONLY, evaluated on the existing backlog — a single
      // large frame is never treated as congestion (that was the 2.4.11 loop).
      // A genuinely stalled socket is caught by the time-based stall sweep.
      const decision = terminalBackpressureDecision(routing.exemptBytes || 0, buffered, SOCKET_HARD_CEILING_BYTES);
      if (decision.trip) {
        markCongested(socket, buffered, bytes);
        return;
      }
    }
    if (opts?.exempt && routing) {
      routing.exemptBytes += bytes;
      socket.send(data, () => {
        routing.exemptBytes = Math.max(0, routing.exemptBytes - bytes);
      });
    } else {
      socket.send(data);
    }
  }

  /**
   * Send a state:updated frame through the socket's latest-wins coalescer:
   * exactly one state frame in flight per socket, and if more state arrives
   * while it is sending, only the newest is kept and sent next. This is the
   * primary protection against a mutation burst queuing obsolete snapshots.
   * Unlike ordered streams (terminal/docker/ssh) state has no ordering to
   * preserve — only the latest revision matters.
   */
  function sendStateFrame(socket: import("ws").WebSocket, msg: string): void {
    if (socket.readyState !== socket.OPEN) return;
    const routing = routingFor(socket);
    if (routing.congested) return;
    if (!routing.stateCoalescer) {
      routing.stateCoalescer = makeStateCoalescer((data, onDrain) => {
        // The socket may have congested/closed between enqueue and this
        // dispatch; drop silently (the coalescer dies with the socket).
        if (socket.readyState !== socket.OPEN || routing.congested) return;
        const frameBytes = Buffer.byteLength(data);
        const buffered = socketBufferedAmount(socket);
        telemetry.recordFrame(frameBytes);
        telemetry.recordBacklog(Math.max(0, buffered - (routing.exemptBytes || 0)));
        if (routing.mode === "filtered") {
          const decision = terminalBackpressureDecision(routing.exemptBytes || 0, buffered, SOCKET_HARD_CEILING_BYTES);
          if (decision.trip) {
            markCongested(socket, buffered, frameBytes);
            return;
          }
        }
        socket.send(data, () => {
          telemetry.recordStateSent();
          onDrain();
        });
      });
    }
    telemetry.recordStateProduced();
    if (routing.stateCoalescer.enqueue(msg) === "coalesced") telemetry.recordStateCoalesced();
  }

  /**
   * Send ONE catch-up state:updated frame to a single socket, composed + slimmed
   * for its protocol/capabilities/session. Used by the WS open handoff (stale
   * `?rev=`) and the `state:sync` message (first-connect [bootstrap, open] gap).
   */
  async function sendCoreCatchUp(socket: import("ws").WebSocket, wsSessionId: string): Promise<void> {
    // Both call sites either fire this without awaiting (the state:sync
    // message handler) or await it from an async callback with no enclosing
    // try/catch (the connection handler) — a rejection from getInitialState()
    // (git/docker refreshes can throw) would otherwise be an unhandled
    // rejection, and the client would silently never receive its catch-up
    // core with no log tying the failure to this socket.
    try {
      const baseInitial = await runtime.getInitialState();
      if (socket.readyState !== socket.OPEN) return;
      const socketProto = socketProtocol.get(socket) || 1;
      const payload = adaptRemoteResponse(baseInitial, {
        protocol: socketProto,
        capabilities: socketCapabilities.get(socket) ?? selectCapabilities(null, socketProto),
        coreRevision: serverState.coreRevision,
        deliverCore: true, // a catch-up frame IS a core push, not a mutation ack
        sessionId: wsSessionId || "",
        registry,
        stripShareUrls: isAuxiliaryOrigin || Boolean(wsSessionId && activeSessions.get(wsSessionId)?.deviceId),
        confinedPhone: phoneSockets.has(socket),
      });
      sendStateFrame(socket, JSON.stringify({ type: "state:updated", payload }));
    } catch (err) {
      log.warn("WebSocket catch-up failed", {
        sessionRef: remoteSessionRef(wsSessionId),
        err: (err as Error)?.message || String(err),
      });
    }
  }

  function broadcast(message: unknown): void {
    const payload = JSON.stringify(message);
    for (const socket of sockets) checkedSend(socket, payload);
  }

  /**
   * Route a live terminal frame (`terminal:data` or `terminal:exit`). Legacy
   * sockets get every frame AND are never tripped by the backpressure bound — a
   * pre-rollout page has no subscribe/replay mechanism to heal a 1013-induced
   * gap, so for it the old unbounded-but-eventually-delivered behaviour is the
   * lesser evil (dead sockets are still reaped by the heartbeat). Filtered
   * sockets get only their subscribed sessions and are subject to the bound;
   * they heal via resubscribe + replay after a 1013.
   *
   * `terminal:exit` is filtered exactly like data: the runtime folds the exit
   * notice into replay for an unexpected exit (see runtime.ts), so a hidden pane
   * still sees "[process exited]" when it later subscribes and replays. A
   * separate broadcast would only duplicate that, and would leak exit metadata
   * (plus grow a renderer buffer) on sockets that don't render the session.
   */
  /**
   * An SSH prompt event is broadcast, except for a private session: an `ssh-file:` session owned by a remote
   * client goes to the sockets of THAT client's session only, every other private session to nobody.
   */
  function routeSshPromptEvent(type: string, payload: unknown): void {
    const sessionId = (payload as { sessionId?: unknown })?.sessionId;
    const owner = remoteSshFilePromptOwner(runtime, sessionId);
    if (owner) {
      const serialized = JSON.stringify({ type, payload });
      for (const socket of sockets) {
        const clientSessionId = socketSession.get(socket);
        if (clientSessionId && remoteViewerId(clientSessionId) === owner) checkedSend(socket, serialized);
      }
      return;
    }
    if (!isDesktopPrivateSshSession(runtime, sessionId)) broadcast({ type, payload });
  }

  function routeTerminalFrame(type: "terminal:data" | "terminal:exit", payload: unknown): void {
    const sessionId = String((payload as { sessionId?: unknown })?.sessionId || "");
    if (isDesktopPrivateSshSession(runtime, sessionId)) return;
    const serialized = JSON.stringify({ type, payload });
    for (const socket of sockets) {
      const routing = socketRouting.get(socket);
      if (routing?.mode === "filtered") {
        if (!routing.sessions.has(sessionId)) continue;
        // Re-validate on every frame against the CURRENT profile binding: if the
        // client switched profile, its old sessions must stop immediately even
        // if the resubscribe is delayed, lost, or rejected. Drop the stale
        // subscription so it can't route again until a fresh subscribe re-adds it.
        const client = routing.clientSessionId ? registry.get(routing.clientSessionId) : undefined;
        if (
          runtime.isReviewAgentPreparationSessionId?.(sessionId)
            ? !viewerMayTouchReviewSetup(routing.clientSessionId || "", sessionId)
            : !canAccessTerminalSession(client, serverState.cachedWorkspaceProfiles, sessionId)
        ) {
          routing.sessions.delete(sessionId);
          continue;
        }
        checkedSend(socket, serialized);
      } else if (!runtime.isReviewAgentPreparationSessionId?.(sessionId)) {
        // A phone is held to its profile here too; every other legacy viewer keeps the full broadcast.
        if (phoneSockets.has(socket)) {
          const client = registry.get(socketSession.get(socket) || "");
          if (!client || !canAccessTerminalSession(client, serverState.cachedWorkspaceProfiles, sessionId)) continue;
        }
        checkedSend(socket, serialized);
      }
    }
  }

  /**
   * Whether a WS client may stream a terminal session, given a workspace→
   * profile map computed ONCE per subscribe request (runtime.getPayload() is a
   * deep state clone — never call it per session id). Mirrors the profile/
   * workspace binding used by per-client state composition: a composed client
   * may only reach sessions whose workspace is in its active profile; an
   * uncomposed/token socket sees the raw (unfiltered) state and so may reach
   * any session.
   */
  function canAccessTerminalSession(
    client: { profileId: string } | undefined,
    workspaceProfiles: Map<string, string>,
    terminalSessionId: string,
  ): boolean {
    const workspaceId = terminalSessionId.split(":")[0];
    if (!workspaceId) return false;
    const profileId = workspaceProfiles.get(workspaceId);
    if (profileId === undefined) return false;
    if (!client) return true; // uncomposed socket sees raw state → all workspaces
    return profileId === client.profileId;
  }

  /**
   * Whether a WS client may WRITE to a terminal session: the same profile binding
   * a subscribe is held to, applied to keystrokes and resizes. A socket that is
   * bound (cookie session, or a token client that sent a client id) may only reach
   * sessions of its own profile; an unbound socket (master token, no client id, so
   * no registry record) keeps reaching every session, exactly as it does for reads.
   * Reading the session from the registry per message is a map lookup — the
   * workspace→profile map is the cached one, never a getPayload() per keystroke.
   */
  function viewerMayTouchTerminal(clientSessionId: string, terminalSessionId: string): boolean {
    const client = clientSessionId ? registry.get(clientSessionId) : undefined;
    return canAccessTerminalSession(client, serverState.cachedWorkspaceProfiles, terminalSessionId);
  }

  function viewerMayTouchReviewSetup(clientSessionId: string, terminalSessionId: string): boolean {
    if (!runtime.isReviewAgentPreparationSessionId?.(terminalSessionId)) return false;
    const client = clientSessionId ? registry.get(clientSessionId) : undefined;
    if (!client) return false;
    return (
      runtime.reviewAgentPreparationSessionOwner?.(terminalSessionId) === remoteViewerId(clientSessionId) &&
      runtime.reviewAgentPreparationSessionProfile?.(terminalSessionId) === client.profileId
    );
  }

  /**
   * Handle a terminal:subscribe. The client sends its COMPLETE desired set.
   *
   * Ordering invariant (see plan v2): after validation there is NO `await`
   * between snapshotting a session's replay and adding it to the live set, so a
   * live frame emitted synchronously right after can never slip in ahead of the
   * replay or fall into a gap. Validation/authz happens BEFORE that section.
   */
  function handleTerminalSubscribe(
    socket: import("ws").WebSocket,
    clientSessionId: string,
    requestedRaw: string[],
    replayRaw: string[] = [],
    haveRaw?: { sessionId: string; epoch: string; seq: number }[],
  ): void {
    // A well-formed subscribe means a capable client → filtered mode, even if
    // the request is ultimately rejected, so it never falls back to broadcast.
    const routing = routingFor(socket);
    routing.mode = "filtered";
    // Remember the resolved client identity so routeTerminalFrame can re-validate
    // profile access per frame with the SAME identity used for subscribe authz.
    routing.clientSessionId = clientSessionId;

    const requested = Array.from(new Set(requestedRaw));
    // Over the cap → reject the WHOLE request rather than silently subscribing to
    // a truncated 64-id subset (a partial set is exactly what the plan forbids).
    // The cap sits well above any real visible grid, so this only fires for a
    // buggy/hostile client.
    if (requested.length > MAX_SUBSCRIBED_SESSIONS) {
      log.warn("WebSocket terminal subscribe rejected: over id cap", {
        sessionRef: remoteSessionRef(clientSessionId),
        requested: requested.length,
        cap: MAX_SUBSCRIBED_SESSIONS,
      });
      return;
    }

    // One payload snapshot per request (deep clone — see canAccessTerminalSession).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appState = ((runtime.getPayload() as any)?.appState || {}) as any;
    const workspaceProfiles = new Map<string, string>(
      ((appState.workspaces as { id?: string; profileId?: string }[]) || [])
        .filter((ws) => ws?.id)
        .map((ws) => [String(ws.id), String(ws.profileId || "default")]),
    );
    // Set of session ids that map to a currently-existing panel. A removed
    // panel's session id must be rejected so a client can't re-request (and be
    // re-served) the stale replay of a pane that no longer exists.
    const validSessionIds = new Set<string>();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const ws of (appState.workspaces as any[]) || []) {
      if (!ws?.id) continue;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const panel of (ws.panels as any[]) || []) {
        if (panel?.id) validSessionIds.add(`${ws.id}:${panel.id}`);
      }
    }
    const client = clientSessionId ? registry.get(clientSessionId) : undefined;

    // Refuse each id that is inaccessible OR names a non-existent panel, and
    // accept the rest. Refusing the whole request used to let ONE stale id — a
    // panel removed while the client's set was in flight — leave every visible
    // terminal of that client unstreamed and unreplayed. Per-id refusal keeps
    // the profile confinement exactly as strict: a refused id never enters the
    // live set, so no replay and no frame of it ever reaches this socket.
    const accepted: string[] = [];
    let unknown = 0;
    let outsideProfile = 0;
    for (const id of requested) {
      if (runtime.isReviewAgentPreparationSessionId?.(id)) {
        if (viewerMayTouchReviewSetup(clientSessionId, id)) accepted.push(id);
        else outsideProfile += 1;
      } else if (!validSessionIds.has(id)) unknown += 1;
      else if (!canAccessTerminalSession(client, workspaceProfiles, id)) outsideProfile += 1;
      else accepted.push(id);
    }
    if (unknown || outsideProfile) {
      log.warn("WebSocket terminal subscribe: refused inaccessible or unknown sessions", {
        sessionRef: remoteSessionRef(clientSessionId),
        accepted: accepted.length,
        unknown,
        outsideProfile,
      });
    }
    // An explicit replay request re-sends the snapshot of an id this socket
    // already streams: the client lost its proof of having rendered it (it was
    // told the connection dropped) while the socket itself stayed up, and an
    // already-subscribed id is otherwise never replayed again.
    const replayRequested = new Set(replayRaw);

    // Only a client that sent `have` can append a delta. A forced replay ignores its claim.
    const claims = haveRaw && new Map(haveRaw.map((claim) => [claim.sessionId, claim]));

    // --- critical section: no await between snapshot and set-add ---
    const nextSessions: SocketRouting["sessions"] = new Map();
    for (const id of accepted) {
      const current = routing.sessions.get(id);
      if (current !== undefined && !replayRequested.has(id)) {
        nextSessions.set(id, current);
        continue;
      }
      const snapshot: TerminalReplayUpdate = claims
        ? runtime.getTerminalReplayUpdate(id, replayRequested.has(id) ? undefined : claims.get(id))
        : runtime.getTerminalReplaySnapshot(id);
      nextSessions.set(id, snapshot.throughSeq);
      checkedSend(
        socket,
        JSON.stringify({
          type: "terminal:replay",
          payload: {
            sessionId: id,
            data: snapshot.data,
            throughSeq: snapshot.throughSeq,
            ...(snapshot.epoch ? { epoch: snapshot.epoch } : {}),
            ...(snapshot.delta ? { delta: true, fromSeq: snapshot.fromSeq } : {}),
          },
        }),
        // Replay bytes are excluded from the backpressure bound the next live
        // frame is checked against — see SocketRouting.exemptBytes.
        { exempt: true },
      );
    }
    routing.sessions = nextSessions;
  }

  /**
   * Handle a resource:interest message. The client sends its COMPLETE set of
   * mounted/visible detail-resource keys (git panes, docker pane, inbox/review
   * panes across every visible grid cell). We keep only the keys that are known
   * AND authorized for the client's profile, then push an immediate
   * resource:invalidate for each NEWLY-interested key so the client fetches it.
   * Ongoing changes are pushed from the state:updated loop. Dropped resources
   * stop receiving invalidations. Mirrors terminal:subscribe (idempotent,
   * client resends on reconnect).
   */
  function handleResourceInterest(
    socket: import("ws").WebSocket,
    clientSessionId: string,
    requestedRaw: string[],
  ): void {
    const routing = routingFor(socket);
    const previousInterests = routing.interests;
    const requested = Array.from(new Set(requestedRaw));
    if (requested.length > MAX_INTERESTS) {
      log.warn("WebSocket resource interest rejected: over cap", {
        sessionRef: remoteSessionRef(clientSessionId),
        requested: requested.length,
        cap: MAX_INTERESTS,
      });
      return;
    }
    const raw = runtime.getPayload() as Record<string, unknown>;
    const profileId = clientSessionId ? (registry.get(clientSessionId)?.profileId ?? null) : null;
    const next = new Set<string>();
    for (const key of requested) {
      if (!isKnownResourceKey(key)) continue;
      if (!resourceProfileAuthorized(raw, profileId, key)) continue;
      next.add(key);
    }
    // Forget revisions for resources no longer of interest.
    for (const key of [...routing.sentRevisions.keys()]) {
      if (!next.has(key)) routing.sentRevisions.delete(key);
    }
    // For newly-interested resources, prime the revision and push an immediate
    // invalidate so the client fetches the current detail once.
    for (const key of next) {
      if (routing.interests.has(key)) continue;
      const rev = resourceRevision(raw, key);
      routing.sentRevisions.set(key, rev);
      checkedSend(socket, JSON.stringify({ type: "resource:invalidate", payload: { resource: key, revision: rev } }));
      if (key.startsWith("git:")) {
        runtime.setGitInterest?.(
          `remote-ws:${routing.interestOwnerPrefix}:resource:${key}`,
          key.slice("git:".length),
          "",
          "detail",
          true,
          clientSessionId ? remoteViewerId(clientSessionId) : undefined,
        );
      }
    }
    routing.interests = next;
    const priorGit = Array.from(previousInterests).filter((key) => key.startsWith("git:"));
    const activeGit = new Set(Array.from(next).filter((key) => key.startsWith("git:")));
    for (const key of priorGit) {
      if (!activeGit.has(key)) {
        const workspaceId = key.slice("git:".length);
        runtime.setGitInterest?.(
          `remote-ws:${routing.interestOwnerPrefix}:resource:${key}`,
          workspaceId,
          "",
          "detail",
          false,
          clientSessionId ? remoteViewerId(clientSessionId) : undefined,
        );
      }
    }
  }

  function handleGitInterest(
    socket: import("ws").WebSocket,
    clientSessionId: string,
    interest: ReturnType<typeof wsGitInterestSchema.parse>,
  ): void {
    const routing = routingFor(socket);
    const raw = runtime.getPayload() as Record<string, unknown>;
    const profileId = clientSessionId ? (registry.get(clientSessionId)?.profileId ?? null) : null;
    if (interest.active && !resourceProfileAuthorized(raw, profileId, `git:${interest.workspaceId}`)) {
      log.warn("WebSocket Git interest rejected: workspace outside caller profile", {
        sessionRef: remoteSessionRef(clientSessionId),
      });
      return;
    }
    const ownerId = `remote-ws:${routing.interestOwnerPrefix}:view:${interest.viewId}`;
    try {
      runtime.setGitInterest?.(
        ownerId,
        interest.workspaceId,
        interest.rootPath,
        interest.scope,
        interest.active,
        clientSessionId ? remoteViewerId(clientSessionId) : undefined,
        interest.generation,
      );
    } catch (error) {
      log.warn("WebSocket Git interest rejected", {
        sessionRef: remoteSessionRef(clientSessionId),
        error: (error as Error)?.message || String(error),
      });
    }
  }

  /**
   * After a state change, tell each socket which of its interested resources
   * actually changed (revision differs from the last one we sent it). The client
   * refetches only those — hidden resources get nothing, unchanged resources get
   * nothing. `rawPayload` is the full (unslimmed) payload so revisions read the
   * real git/provider/docker fields.
   */
  function pushResourceInvalidations(socket: import("ws").WebSocket, rawPayload: Record<string, unknown>): void {
    const routing = socketRouting.get(socket);
    if (!routing || routing.interests.size === 0) return;
    for (const key of routing.interests) {
      const rev = resourceRevision(rawPayload, key);
      if (routing.sentRevisions.get(key) === rev) continue;
      routing.sentRevisions.set(key, rev);
      checkedSend(socket, JSON.stringify({ type: "resource:invalidate", payload: { resource: key, revision: rev } }));
    }
  }

  const unsubscribe = [
    // state:updated — compose per-client (and slim to the v2 core for protocol-2
    // sockets) so each browser sees only its own profile context and no heavy
    // detail. Then push targeted resource invalidations for interested details.
    runtime.on("state:updated", (payload: unknown) => {
      // Keep the per-frame authz cache fresh: a profile switch broadcasts state,
      // so routeTerminalFrame's re-check sees the new workspace→profile binding.
      rebuildWorkspaceProfiles();
      const rawPayload = payload as Record<string, unknown>;
      // One revision per broadcast — every socket's core this frame carries the
      // same coreRevision, and the next broadcast is strictly newer.
      serverState.coreRevision += 1;
      for (const socket of sockets) {
        if (socket.readyState !== socket.OPEN) continue;
        const sessionId = socketSession.get(socket);
        if (!sessionId && !rawBroadcastLogged.has(socket)) {
          // No session bound to this socket → it receives the RAW (uncomposed)
          // payload, which forces the renderer's workspace fallback. Log once so a
          // repro shows whether the affected socket ever lost its session binding.
          rawBroadcastLogged.add(socket);
          log.debug("state:updated sent without per-client composition (socket has no session)", {
            openSockets: sockets.size,
          });
        }
        const socketProto = socketProtocol.get(socket) || 1;
        const adapted = adaptRemoteResponse(payload, {
          protocol: socketProto,
          capabilities: socketCapabilities.get(socket) ?? selectCapabilities(null, socketProto),
          coreRevision: serverState.coreRevision,
          deliverCore: true, // a WS state:updated frame IS the authoritative core push
          sessionId: sessionId || "",
          registry,
          stripShareUrls: isAuxiliaryOrigin || Boolean(sessionId && activeSessions.get(sessionId)?.deviceId),
          confinedPhone: phoneSockets.has(socket),
        });
        sendStateFrame(socket, JSON.stringify({ type: "state:updated", payload: adapted }));
        // Only protocol-2 sockets fetch details; a legacy socket carries the full
        // payload and never registers interests, so this is a no-op for it.
        pushResourceInvalidations(socket, rawPayload);
      }
    }),
    runtime.on("terminal:data", (payload: unknown) => routeTerminalFrame("terminal:data", payload)),
    // terminal:exit is filtered exactly like terminal:data — the runtime folds
    // the exit notice into replay so an unsubscribed/hidden pane still sees it on
    // a later subscribe. See routeTerminalFrame.
    runtime.on("terminal:exit", (payload: unknown) => routeTerminalFrame("terminal:exit", payload)),
    // A removed panel (destroy, or a never-created failed spawn) must be pruned
    // from every socket's live set. Otherwise the id lingers subscribed: a
    // recreated same-id panel would stream live with no fresh replay, and a
    // resubscribe would skip replay because the id is still present.
    runtime.on("terminal:removed", (payload: unknown) => {
      const sessionId = String((payload as { sessionId?: unknown })?.sessionId || "");
      if (!sessionId) return;
      for (const socket of sockets) {
        const routing = socketRouting.get(socket);
        // Only touch (and notify) sockets that actually had it subscribed.
        if (!routing?.sessions.delete(sessionId)) continue;
        // Tell the client we dropped the id from its live routing set. Without
        // this the client keeps the id in its own subscription memory, so a
        // debounced remove+recreate of the SAME id computes an unchanged desired
        // set and never re-subscribes — the recreated pane's stream would stay
        // frozen. On receipt the client forgets the id and re-subscribes if it
        // still renders it (harmless if the pane is truly gone: the resubscribe
        // is rejected server-side and the next sync unsubscribes it).
        if (socket.readyState === socket.OPEN) {
          checkedSend(socket, JSON.stringify({ type: "terminal:removed", payload: { sessionId } }));
        }
      }
    }),
    // Live push progress (streamed git output, incl. pre-push hook). Broadcast
    // to all authed sockets like ssh:*/docker:* — the git state it mirrors is
    // already pushed to every client via state:updated.
    runtime.on("git:push-progress", (payload: unknown) => broadcast({ type: "git:push-progress", payload })),
    runtime.on("ssh:auth-prompt", (payload: unknown) => routeSshPromptEvent("ssh:auth-prompt", payload)),
    runtime.on("ssh:auth-prompt-cancel", (payload: unknown) => routeSshPromptEvent("ssh:auth-prompt-cancel", payload)),
    runtime.on("ssh:host-key-change", (payload: unknown) => routeSshPromptEvent("ssh:host-key-change", payload)),
    runtime.on("ssh:state", (payload: unknown) => broadcast({ type: "ssh:state", payload })),
    runtime.on("ssh:connection-state", (payload: unknown) => {
      if (!isDesktopPrivateSshSession(runtime, (payload as { sessionId?: unknown })?.sessionId))
        broadcast({ type: "ssh:connection-state", payload });
    }),
    // Notification history is per-viewer, so this is deliberately NOT a
    // broadcast: a client bound to another profile never saw the removed
    // workspace and its own history must not be touched. Unauthenticated /
    // unbound sockets have no resolvable profile and are skipped.
    runtime.on(NOTIFICATION_TARGET_REMOVED_CHANNEL, (payload: unknown) => {
      const eventProfileId = String((payload as { profileId?: unknown })?.profileId || "");
      if (!eventProfileId) return;
      const serialized = JSON.stringify({ type: NOTIFICATION_TARGET_REMOVED_CHANNEL, payload });
      for (const socket of sockets) {
        const clientSessionId = socketSession.get(socket);
        if (!clientSessionId) continue;
        if (registry.get(clientSessionId)?.profileId !== eventProfileId) continue;
        checkedSend(socket, serialized);
      }
    }),
    // Profile-scoped for the same reason: a client bound to another profile
    // never saw the workspace whose agent was approved, so the entry would be
    // noise in its history.
    runtime.on(APPROVAL_RECORDED_CHANNEL, (payload: unknown) => {
      const eventProfileId = String((payload as { profileId?: unknown })?.profileId || "");
      if (!eventProfileId) return;
      const serialized = JSON.stringify({ type: APPROVAL_RECORDED_CHANNEL, payload });
      for (const socket of sockets) {
        const clientSessionId = socketSession.get(socket);
        if (!clientSessionId) continue;
        if (registry.get(clientSessionId)?.profileId !== eventProfileId) continue;
        checkedSend(socket, serialized);
      }
    }),
    // The result of a background closed-PR cleanup: to every client bound to the
    // profile that owns the Azure workspace — the phone that started it may not
    // be the one still watching — and to no other. A mobile session is confined
    // to its profile, so it never learns another profile's workspace names.
    runtime.on(AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL, (payload: unknown) => {
      const eventProfileId = String((payload as { profileId?: unknown })?.profileId || "");
      if (!eventProfileId) return;
      const serialized = JSON.stringify({ type: AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL, payload });
      for (const socket of sockets) {
        const clientSessionId = socketSession.get(socket);
        if (!clientSessionId) continue;
        if (registry.get(clientSessionId)?.profileId !== eventProfileId) continue;
        checkedSend(socket, serialized);
      }
    }),
    runtime.on(CLOSED_PR_CLEANUP_FINISHED_CHANNEL, (payload: unknown) => {
      const eventProfileId = String((payload as { profileId?: unknown })?.profileId || "");
      if (!eventProfileId) return;
      const serialized = JSON.stringify({ type: CLOSED_PR_CLEANUP_FINISHED_CHANNEL, payload });
      for (const socket of sockets) {
        const clientSessionId = socketSession.get(socket);
        if (!clientSessionId) continue;
        if (registry.get(clientSessionId)?.profileId !== eventProfileId) continue;
        checkedSend(socket, serialized);
      }
    }),
    // The result of a long runtime operation: to every client bound to the profile it was accepted
    // in and to no other, so a mobile session never learns another profile's task.
    runtime.on(AUTOMATION_RUN_FINISHED_CHANNEL, (payload: unknown) => {
      const profileId = String((payload as { profileId?: unknown })?.profileId || "");
      if (!profileId) return;
      const serialized = JSON.stringify({ type: AUTOMATION_RUN_FINISHED_CHANNEL, payload });
      for (const socket of sockets) {
        const clientSessionId = socketSession.get(socket);
        if (clientSessionId && registry.get(clientSessionId)?.profileId === profileId) checkedSend(socket, serialized);
      }
    }),
    runtime.on(OPERATION_FINISHED_CHANNEL, (payload: unknown) => {
      const eventProfileId = String((payload as { profileId?: unknown })?.profileId || "");
      if (!eventProfileId) return;
      const serialized = JSON.stringify({ type: OPERATION_FINISHED_CHANNEL, payload });
      for (const socket of sockets) {
        const clientSessionId = socketSession.get(socket);
        if (!clientSessionId) continue;
        if (registry.get(clientSessionId)?.profileId !== eventProfileId) continue;
        checkedSend(socket, serialized);
      }
    }),
    // The outcome of a review Git operation: to every client bound to the
    // profile that owns the workspace, and to no other — the phone that started
    // it may not be the one still watching, and a mobile session never learns
    // another profile's workspaces or commits.
    runtime.on(REVIEW_GIT_OPERATION_CHANNEL, (payload: unknown) => {
      const eventProfileId = String((payload as { profileId?: unknown })?.profileId || "");
      if (!eventProfileId) return;
      const serialized = JSON.stringify({ type: REVIEW_GIT_OPERATION_CHANNEL, payload });
      for (const socket of sockets) {
        const clientSessionId = socketSession.get(socket);
        if (!clientSessionId) continue;
        if (registry.get(clientSessionId)?.profileId !== eventProfileId) continue;
        checkedSend(socket, serialized);
      }
    }),
    // SSH file transfer progress and outcome: only to clients bound to the profile the transfer belongs to.
    ...[SSH_FILE_TRANSFER_PROGRESS_CHANNEL, SSH_FILE_TRANSFER_FINISHED_CHANNEL].map((channel) =>
      runtime.on(channel, (payload: unknown) => {
        const eventProfileId = String((payload as { profileId?: unknown })?.profileId || "");
        if (!eventProfileId) return;
        const serialized = JSON.stringify({ type: channel, payload });
        for (const socket of sockets) {
          const clientSessionId = socketSession.get(socket);
          if (!clientSessionId) continue;
          if (registry.get(clientSessionId)?.profileId !== eventProfileId) continue;
          checkedSend(socket, serialized);
        }
      }),
    ),
  ];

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

  function handleWebSocketUpgradeRequest(
    request: IncomingMessage,
    socket: import("node:stream").Duplex,
    head: Buffer,
  ): void {
    if (isLoopbackOrigin && !relayGuardPassed(request.headers)) {
      audit.warn("relay origin request rejected", {
        surface: "websocket",
        routeCategory: "pre-routing",
        statusCode: 403,
        reason: "loopback-guard",
      });
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url || "/", "http://localhost");
    } catch (err) {
      log.error("WebSocket upgrade rejected: malformed request target", {
        errorName: err instanceof Error ? err.name : "Error",
        errorCode: typeof err === "object" && err !== null && "code" in err ? String(err.code) : undefined,
        remoteAddress: request.socket?.remoteAddress,
      });
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n", () => socket.destroy());
      return;
    }
    // WS upgrade accepts either the master token (Bearer header or
    // ?token= URL — useful for non-browser clients that don't carry
    // cookies) or the session cookie set during bootstrap. Browsers
    // attach cookies to WS upgrade requests automatically, so the
    // renderer's `new WebSocket(url)` call no longer needs the token
    // in the URL once the user has bootstrapped.
    if (url.pathname !== "/ws" || !isAuthorized(request.url || "/", request.headers)) {
      const rejectedCookie = getSessionFromRequest(request.headers);
      const temporarilyPaused = url.pathname === "/ws" && isTemporarilyPausedSession(rejectedCookie);
      const blocked = url.pathname === "/ws" && !temporarilyPaused ? failedAuthentication(request, "ws") : false;
      log.warn("WebSocket upgrade rejected: unauthorized", {
        path: loggedPath(url.pathname),
        remoteAddress: request.socket?.remoteAddress,
        ...(temporarilyPaused ? { reason: "temporarily-paused" } : {}),
      });
      socket.write(
        `HTTP/1.1 ${blocked ? "429 Too Many Requests" : temporarilyPaused ? "423 Locked" : "401 Unauthorized"}\r\n${
          temporarilyPaused
            ? `Set-Cookie: ${SESSION_COOKIE_NAME}=; ${buildSessionCookieAttrs(request.headers, 0)}\r\n`
            : ""
        }\r\n`,
      );
      socket.destroy();
      return;
    }
    // CSRF guard for the WebSocket: a malicious page in the user's browser
    // could open ws://host:port/ws?token=<leaked> and (since browsers send
    // cookies/auth headers cross-origin for WS) ride the user's session.
    // Refuse upgrades whose Origin doesn't match the Host the user is
    // connecting to. Same-origin and tooling without an Origin header (curl,
    // websocat, the Electron renderer) still pass.
    const origin = (request.headers.origin || "").toString();
    if (origin) {
      try {
        const originUrl = new URL(origin);
        const host = (request.headers.host || "").toString().toLowerCase();
        const expected =
          `${originUrl.hostname}:${originUrl.port || (originUrl.protocol === "https:" ? "443" : "80")}`.toLowerCase();
        if (host && host !== expected && host !== originUrl.hostname.toLowerCase()) {
          log.warn("WebSocket upgrade rejected: origin/host mismatch", { origin, host });
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return;
        }
      } catch {
        log.warn("WebSocket upgrade rejected: malformed Origin", { origin });
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      void handleWsUpgrade(request, ws);
    });
  }

  // wss.handleUpgrade's callback type is (ws) => void — same reasoning as
  // handleHttpRequest above: an async listener passed directly is a
  // floating promise from Node's perspective. Named + wrapped in try/catch
  // so a synchronous throw anywhere in the (long) connection-setup body
  // can't become an unhandled rejection that silently drops the socket.
  async function handleWsUpgrade(request: IncomingMessage, ws: import("ws").WebSocket): Promise<void> {
    try {
      sockets.add(ws);
      // Start in legacy mode: the socket receives the full terminal broadcast
      // until it sends its first terminal:subscribe (see handleTerminalSubscribe).
      // Use the physical socket for replies only. Authorization, visibility
      // and user actions continue to use the logical session identity.
      const replyRouting = routingFor(ws);
      const replySource = `remote-ws:${replyRouting.interestOwnerPrefix}`;
      const receivesTerminal = (id: string, seq?: number) => {
        if (replyRouting.mode === "legacy") return true;
        const replayThrough = replyRouting.sessions.get(id);
        return replayThrough !== undefined && (seq === undefined || seq > replayThrough);
      };
      // Record the state-protocol the client advertised (?sp=2). Absent → 1
      // (legacy tab): it keeps receiving the full composed payload and never
      // gets slimmed, so an old open page never silently consumes the v2 shape.
      // A mobile session is always v2 with the full capability set — see the HTTP
      // equivalent (apiIsMobile) for why a client-chosen protocol 1 must not apply.
      const wsSessionId = sessionIdForRequest(request.url || "/", request.headers);
      if (wsSessionId) {
        socketIdentitySession.set(ws, wsSessionId);
        const unregister = runtime.registerTerminalReplySource?.(remoteViewerId(wsSessionId), receivesTerminal);
        if (unregister) ws.once("close", unregister);
      }
      const wsIsMobile = Boolean(wsSessionId && activeSessions.get(wsSessionId)?.deviceId);
      if (wsIsMobile) phoneSockets.add(ws);
      const wsForcesCore = wsIsMobile || isPeerOrigin;
      const wsAdvertisedProtocol = wsForcesCore
        ? REMOTE_STATE_PROTOCOL
        : requestProtocol(request.url || "/", request.headers);
      socketProtocol.set(ws, wsAdvertisedProtocol);
      // Negotiate + record capabilities (?caps=). The intersection with what the
      // server supports selects the response contract and is echoed to the client.
      const wsCapabilities = selectCapabilities(
        wsForcesCore ? [] : requestCapabilities(request.url || "/", request.headers),
        wsAdvertisedProtocol,
      );
      socketCapabilities.set(ws, wsCapabilities);
      // Tolerant heartbeat: count consecutive missed pongs instead of the
      // binary alive/dead flag. A pong on any tick resets the counter.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- missedPongs is the heartbeat counter attached to the ws instance
      (ws as any).missedPongs = 0;
      ws.on("pong", () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (ws as any).missedPongs = 0;
      });
      // Tag the socket with its session so per-client state can be composed on broadcast.
      const wsComposed = Boolean(wsSessionId && activeSessions.has(wsSessionId));
      if (wsComposed) {
        socketSession.set(ws, wsSessionId);
        registry.bumpLastSeen(wsSessionId);
        if (activeSessions.get(wsSessionId)?.deviceId) publishMobileSessions();
      }
      // Diagnostic for the mobile workspace flip-flop: `composed=false` means this
      // socket will get RAW broadcasts (no remoteClient) and the renderer will fall
      // back; `hadCookie` with a token-client sessionRef means the cookie session was
      // present but stale (e.g. after a server restart), so HTTP and WS can resolve to
      // different identities. sessionRef encodes cookie-vs-token-client + a digest.
      log.debug("WebSocket session resolution", {
        sessionRef: remoteSessionRef(wsSessionId),
        composed: wsComposed,
        hadCookie: Boolean(getSessionFromRequest(request.headers)),
      });
      log.info("WebSocket client connected", {
        remoteAddress: request.socket?.remoteAddress,
        sessionRef: remoteSessionRef(wsSessionId),
        total: sockets.size,
      });
      let timingLogged = false;
      // Opt-ins of a page that can take delta replays (see `buildWsParams` in src/transport.ts).
      const wsQuery = new URL(request.url || "/", "http://localhost").searchParams;
      // `trd`: this page re-sends its subscription as soon as the socket opens. Broadcasting live frames
      // to it before that would leave a hole in front of the delta it is about to ask for.
      if (wsQuery.get("trd") === "1") {
        replyRouting.mode = "filtered";
        replyRouting.clientSessionId = wsSessionId;
      }
      // `trp`: a fresh document wants its selected terminal without waiting for its own subscribe. It
      // takes the subscribe path itself, so authorization, routing and backpressure are identical.
      const selectedSessionId = wsQuery.get("trp") === "1" ? registry.get(wsSessionId)?.activeSessionId : "";
      if (selectedSessionId) {
        try {
          handleTerminalSubscribe(ws, wsSessionId, [selectedSessionId], [], []);
        } catch (err) {
          log.warn("WebSocket early terminal replay failed", {
            sessionRef: remoteSessionRef(wsSessionId),
            errorName: err instanceof Error ? err.name : "Error",
          });
        }
      }
      // NOTE: every ws.on(...) handler is registered BEFORE the awaited
      // initial-state send below. getInitialState() can take hundreds of ms
      // (git/docker refreshes); a reconnecting client sends terminal:subscribe
      // immediately in its open handler, and `ws` emits "message" with no
      // listener during that await — the subscribe would be silently dropped
      // and the socket stuck in legacy mode with no replay.
      ws.on("message", (raw: Buffer) => {
        if (serverState.closing) return;
        // Every incoming message counts as activity — bump TTL.
        if (wsSessionId) registry.bumpLastSeen(wsSessionId);
        try {
          const message = JSON.parse(raw.toString()) as { type: string };
          // THE IDLE DEADLINE MOVES FOR MEANINGFUL TRAFFIC ONLY (production hardening §5 "Session" 7).
          // Typing, resizing, subscribing and asking for state are the user doing something; a
          // `state:sync` catch-up or a protocol keep-alive is the client saying its socket is open,
          // and a session that could be held open forever by a keep-alive has no idle deadline at
          // all. The absolute deadline is never moved by either — and a session already past a
          // deadline is closed HERE rather than at the next HTTP request, which for an open terminal
          // socket may be hours away.
          const meaningful =
            message.type === "terminal:input" ||
            message.type === "terminal:submit" ||
            message.type === "terminal:resize" ||
            message.type === "terminal:subscribe" ||
            message.type === "docker:shell:write" ||
            message.type === "docker:shell:resize" ||
            message.type === "resource:interest" ||
            message.type === "git:interest" ||
            // The mobile page's foreground heartbeat: sent only while the page is visible, not
            // suspended and holding an open socket, i.e. while somebody is watching. Unlike a bare
            // keep-alive it is gated on that presence on the client, and the absolute deadline still
            // bounds it. Without it a phone watching output was logged out after the idle window.
            (message.type === "client:presence" && Boolean(activeSessions.get(wsSessionId)?.deviceId));
          if (wsSessionId && !touchMobileSession(wsSessionId, meaningful)) {
            try {
              ws.close(1008, "session expired");
            } catch {
              // Already closing.
            }
            return;
          }
          if (message.type === "client:presence" && wsSessionId && activeSessions.get(wsSessionId)?.deviceId) {
            const record = activeSessions.get(wsSessionId);
            if (record) {
              record.lastForegroundAt = Date.now();
              publishMobileSessions();
            }
          }
          if (message.type === "terminal:input") {
            const parsed = wsTerminalInputSchema.safeParse(message);
            if (parsed.success && isDesktopPrivateSshSession(runtime, parsed.data.sessionId)) {
              log.warn("WebSocket terminal input rejected: desktop SSH test sessions are private", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            } else if (
              parsed.success &&
              (runtime.isReviewAgentPreparationSessionId?.(parsed.data.sessionId)
                ? !viewerMayTouchReviewSetup(wsSessionId, parsed.data.sessionId)
                : !viewerMayTouchTerminal(wsSessionId, parsed.data.sessionId))
            ) {
              log.warn("WebSocket terminal input rejected: session outside caller profile", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            } else if (parsed.success) {
              const reply = isTerminalReply(parsed.data.data);
              if (reply && !receivesTerminal(parsed.data.sessionId)) return;
              log.debug("WebSocket terminal input", {
                sessionRef: remoteSessionRef(wsSessionId),
                terminalSessionId: parsed.data.sessionId,
                bytes: Buffer.byteLength(parsed.data.data || "", "utf8"),
              });
              // A mobile session's typing is audited as counts only (never the bytes). Nothing is
              // recorded for a master-token or browser session — it has no device id.
              if (wsSessionId) recordMobileTerminalInput(wsSessionId, parsed.data.sessionId, parsed.data.data || "");
              const viewerId = wsSessionId ? remoteViewerId(wsSessionId) : undefined;
              if (runtime.isReviewAgentPreparationSessionId?.(parsed.data.sessionId))
                runtime.reviewAgentPreparationWrite(parsed.data.sessionId, parsed.data.data, viewerId || "");
              else
                runtime.writeToSession(
                  parsed.data.sessionId,
                  parsed.data.data,
                  viewerId,
                  parsed.data.originWorkspaceId,
                  parsed.data.pointerArrival,
                  reply
                    ? {
                        source: replySource,
                        seq: parsed.data.replyToSeq,
                        replayThrough: replyRouting.sessions.get(parsed.data.sessionId),
                      }
                    : undefined,
                );
            } else {
              log.warn("WebSocket terminal input rejected: invalid payload", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            }
          } else if (message.type === "terminal:submit") {
            const parsed = wsTerminalSubmitSchema.safeParse(message);
            if (parsed.success && isDesktopPrivateSshSession(runtime, parsed.data.sessionId)) {
              log.warn("WebSocket terminal submit rejected: desktop SSH test sessions are private", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            } else if (
              parsed.success &&
              (runtime.isReviewAgentPreparationSessionId?.(parsed.data.sessionId)
                ? !viewerMayTouchReviewSetup(wsSessionId, parsed.data.sessionId)
                : !viewerMayTouchTerminal(wsSessionId, parsed.data.sessionId))
            ) {
              log.warn("WebSocket terminal submit rejected: session outside caller profile", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            } else if (parsed.success) {
              const input = `${parsed.data.text}\r`;
              if (wsSessionId) recordMobileTerminalInput(wsSessionId, parsed.data.sessionId, input);
              const viewerId = wsSessionId ? remoteViewerId(wsSessionId) : undefined;
              if (runtime.isReviewAgentPreparationSessionId?.(parsed.data.sessionId))
                runtime.reviewAgentPreparationSubmit(parsed.data.sessionId, parsed.data.text, viewerId || "");
              else
                runtime.submitToSession(
                  parsed.data.sessionId,
                  parsed.data.text,
                  viewerId,
                  parsed.data.originWorkspaceId,
                );
            } else {
              log.warn("WebSocket terminal submit rejected: invalid payload", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            }
          } else if (message.type === "terminal:resize") {
            const parsed = wsTerminalResizeSchema.safeParse(message);
            if (parsed.success && isDesktopPrivateSshSession(runtime, parsed.data.sessionId)) {
              log.warn("WebSocket terminal resize rejected: desktop SSH test sessions are private", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            } else if (
              parsed.success &&
              (runtime.isReviewAgentPreparationSessionId?.(parsed.data.sessionId)
                ? !viewerMayTouchReviewSetup(wsSessionId, parsed.data.sessionId)
                : !viewerMayTouchTerminal(wsSessionId, parsed.data.sessionId))
            ) {
              log.warn("WebSocket terminal resize rejected: session outside caller profile", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            } else if (parsed.success) {
              log.debug("WebSocket terminal resize", {
                sessionRef: remoteSessionRef(wsSessionId),
                terminalSessionId: parsed.data.sessionId,
                cols: parsed.data.cols,
                rows: parsed.data.rows,
              });
              if (runtime.isReviewAgentPreparationSessionId?.(parsed.data.sessionId))
                runtime.reviewAgentPreparationResize(
                  parsed.data.sessionId,
                  parsed.data.cols,
                  parsed.data.rows,
                  remoteViewerId(wsSessionId),
                );
              else
                runtime.resizeSession(
                  parsed.data.sessionId,
                  {
                    cols: parsed.data.cols,
                    rows: parsed.data.rows,
                    cell: parsed.data.cell,
                  },
                  wsSessionId ? remoteViewerId(wsSessionId) : undefined,
                );
            } else {
              log.warn("WebSocket terminal resize rejected: invalid payload", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            }
          } else if (message.type === "docker:shell:write") {
            const parsed = wsDockerShellWriteSchema.safeParse(message);
            if (parsed.success && wsIsMobile) {
              // A docker shell is not bound to a workspace, so there is no profile to
              // compare — and it is a shell on the host. Refused for a mobile session.
              log.warn("WebSocket docker shell write rejected: mobile session", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            } else if (parsed.success) {
              runtime.dockerShellWrite(parsed.data.sessionId, parsed.data.data);
            } else {
              log.warn("WebSocket docker shell write rejected: invalid payload", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            }
          } else if (message.type === "docker:shell:resize") {
            const parsed = wsDockerShellResizeSchema.safeParse(message);
            if (parsed.success && wsIsMobile) {
              log.warn("WebSocket docker shell resize rejected: mobile session", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            } else if (parsed.success) {
              runtime.dockerShellResize(parsed.data.sessionId, parsed.data.cols, parsed.data.rows);
            } else {
              log.warn("WebSocket docker shell resize rejected: invalid payload", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            }
          } else if (message.type === "terminal:subscribe") {
            const parsed = wsTerminalSubscribeSchema.safeParse(message);
            if (parsed.success) {
              log.debug("WebSocket terminal subscribe", {
                sessionRef: remoteSessionRef(wsSessionId),
                count: parsed.data.sessionIds.length,
                ...(parsed.data.replay?.length ? { replay: parsed.data.replay.length } : {}),
              });
              handleTerminalSubscribe(ws, wsSessionId, parsed.data.sessionIds, parsed.data.replay, parsed.data.have);
            } else {
              log.warn("WebSocket terminal subscribe rejected: invalid payload", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            }
          } else if (message.type === "client:terminal-timing") {
            const parsed = wsClientTerminalTimingSchema.safeParse(message);
            // Once per socket, so a client cannot use it to fill the log.
            if (parsed.success && !timingLogged) {
              timingLogged = true;
              log.info("Remote terminal timing", { sessionRef: remoteSessionRef(wsSessionId), ...parsed.data });
            }
          } else if (message.type === "resource:interest") {
            const parsed = wsResourceInterestSchema.safeParse(message);
            if (parsed.success) {
              log.debug("WebSocket resource interest", {
                sessionRef: remoteSessionRef(wsSessionId),
                count: parsed.data.resources.length,
              });
              handleResourceInterest(ws, wsSessionId, parsed.data.resources);
            } else {
              log.warn("WebSocket resource interest rejected: invalid payload", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            }
          } else if (message.type === "git:interest") {
            const parsed = wsGitInterestSchema.safeParse(message);
            if (parsed.success) {
              handleGitInterest(ws, wsSessionId, parsed.data);
            } else {
              log.warn("WebSocket Git interest rejected: invalid payload", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            }
          } else if (message.type === "state:sync") {
            // First-connect bootstrap handoff: the very first WS URL is built
            // before the HTTP bootstrap records a revision, so it cannot carry
            // `?rev=`. The client sends its bootstrap revision here once it has
            // one; if state moved in the [bootstrap, open] window we send ONE
            // catch-up core so no update is missed. Reconnects carry `?rev=` in
            // the URL and are handled by the open handoff instead.
            const rev = Number((message as { rev?: unknown }).rev);
            if (servesRemoteCore(wsCapabilities) && Number.isFinite(rev) && rev < serverState.coreRevision) {
              log.debug("WebSocket state:sync catch-up", { sessionRef: remoteSessionRef(wsSessionId), rev });
              void sendCoreCatchUp(ws, wsSessionId);
            }
          }
        } catch (err) {
          log.warn("WebSocket message ignored: malformed JSON", {
            sessionRef: remoteSessionRef(wsSessionId),
            err: (err as Error)?.message || String(err),
          });
        }
      });

      ws.on("error", (err) => {
        log.warn("WebSocket client error", {
          sessionRef: remoteSessionRef(wsSessionId),
          err: (err as Error)?.message || String(err),
        });
      });

      ws.on("close", (code, reason) => {
        sockets.delete(ws);
        // Release routing + congestion state (and any pending terminate timer)
        // so a closed socket doesn't leak its subscription set or a live timer.
        const routing = socketRouting.get(ws);
        if (routing?.closeTimer) clearTimeout(routing.closeTimer);
        if (routing) runtime.clearGitInterestOwners?.(`remote-ws:${routing.interestOwnerPrefix}:`);
        socketRouting.delete(ws);
        if (wsSessionId && activeSessions.get(wsSessionId)?.deviceId) publishMobileSessions();
        // If this was the LAST live socket for the session, the viewer is gone
        // — drop its visible-session contribution so its panels stop counting
        // as visible, and its terminal focus. A session can hold more than one socket (reconnect race,
        // a second tab), so only drop when none remain; otherwise a transient
        // reconnect would wrongly clear a still-watching viewer.
        if (wsSessionId) {
          let stillConnected = false;
          for (const other of sockets) {
            if (socketIdentitySession.get(other) === wsSessionId) {
              stillConnected = true;
              break;
            }
          }
          if (!stillConnected) {
            cancelFileSearch("remote:" + remoteViewerId(wsSessionId));
            runtime.clearGitInterestOwners?.(`remote:${wsSessionId}:`);
            void runtime.reviewAgentPreparationStopOwner?.(remoteViewerId(wsSessionId));
            runtime.dropViewerVisibility?.(remoteViewerId(wsSessionId));
          }
        }
        const meta = {
          sessionRef: remoteSessionRef(wsSessionId),
          code,
          reason: reason?.toString("utf8") || "",
          remaining: sockets.size,
        };
        if (code === 1000 || code === 1001) {
          log.info("WebSocket client disconnected", meta);
        } else {
          log.warn("WebSocket client disconnected unexpectedly", meta);
        }
      });

      // Bootstrap→WS handoff (plan §11). A slim (remote-core-v2) client
      // bootstraps its state over HTTP `GET /api/state` (cacheable, compressible)
      // and passes the revision it received back on the WS as `?rev=`:
      //   - rev absent  → first connect, still bootstrapping over HTTP → send
      //     nothing HERE (bootstrap-once: no redundant second full transfer). The
      //     client instead sends a `state:sync` message carrying its bootstrap
      //     revision once it has one, which catches it up on any change in the
      //     [bootstrap, WS-open] window (see the message handler) — closing the
      //     race where the first socket's URL was frozen before the revision
      //     existed;
      //   - rev present and DIFFERENT from the current coreRevision → resync with
      //     ONE catch-up core. This is the single authoritative reconnect path
      //     (the client no longer also re-fetches `/api/state`). It covers two
      //     cases: (a) rev < coreRevision — a change slipped in between bootstrap
      //     and this connect, or during a reconnect gap; (b) rev > coreRevision —
      //     the server RESTARTED and its monotonic coreRevision reset below the
      //     value this client still holds, so a `<` test would wrongly send
      //     nothing and strand the client on state from the dead process. Either
      //     way the client's revision gate drops the frame if it is not newer, and
      //     after a restart the fresh core always parses as authoritative;
      //   - rev present and equal → send nothing (a no-change reconnect transfers
      //     zero state bytes).
      // A legacy socket has no HTTP bootstrap guarantee in its old renderer, so it
      // always gets the initial composed payload. Registered LAST (see the NOTE
      // above the message handler) so the await never opens a window with no
      // message listener.
      const wsServesCore = servesRemoteCore(wsCapabilities);
      const wsBootstrapRev = requestBootstrapRevision(request.url || "/");
      const needsCatchUp = wsServesCore ? wsBootstrapRev !== null && wsBootstrapRev !== serverState.coreRevision : true;
      if (needsCatchUp) await sendCoreCatchUp(ws, wsSessionId);
    } catch (err) {
      log.error("unhandled WebSocket upgrade error", { err: (err as Error)?.message || String(err) });
      try {
        ws.close(1011, "internal error");
      } catch {
        // socket may already be gone
      }
    }
  }

  // Drop dead WebSocket clients: each tick we ping every connection and bump
  // its missed-pong counter. Pong handlers reset it. Only after
  // WS_HEARTBEAT_MAX_MISSED consecutive ticks with no pong do we terminate —
  // that handles NAT boxes silently dropping the connection (the counter
  // climbs) without punishing real clients for a single 20s network blip.
  // Without this, a leaked-token attacker reusing an idle channel would
  // never be evicted by token regeneration alone.
  const heartbeat = setInterval(() => {
    for (const ws of sockets) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const missed = (ws as any).missedPongs ?? 0;
      if (missed >= wsHeartbeatMaxMissed) {
        log.warn("WebSocket heartbeat timeout — terminating client", {
          sessionRef: remoteSessionRef(socketSession.get(ws) || ""),
          missedPongs: missed,
          remaining: Math.max(0, sockets.size - 1),
        });
        sockets.delete(ws);
        ws.terminate();
        continue;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (ws as any).missedPongs = missed + 1;
      try {
        ws.ping();
      } catch {
        // Ping on a half-closed socket throws; the next tick will reap it
        // once missedPongs crosses the threshold.
      }
    }
  }, wsHeartbeatIntervalMs);
  // Ensure the heartbeat doesn't keep the event loop alive on shutdown.
  heartbeat.unref?.();

  // Stall sweep: the ONLY place a healthy socket's backlog is turned into a
  // close. A filtered socket whose live backlog sits above the watermark
  // without draining for the grace window is a genuinely stalled consumer —
  // close it (1013) so it reconnects and recovers via bounded replay. Any
  // shrinking backlog resets the clock. A single large frame never lands here:
  // it drains and the backlog returns below the watermark. Drain times are
  // recorded as telemetry when a backlogged socket clears.
  const stallSweep = setInterval(() => {
    const now = Date.now();
    for (const ws of sockets) {
      const routing = socketRouting.get(ws);
      if (!routing || routing.mode !== "filtered" || routing.congested) continue;
      const liveBacklog = Math.max(0, socketBufferedAmount(ws) - (routing.exemptBytes || 0));
      telemetry.recordBacklog(liveBacklog);
      const decision = socketStallDecision({
        liveBacklog,
        prevLiveBacklog: routing.lastLiveBacklog,
        backlogSince: routing.backlogSince,
        now,
        thresholdBytes: SOCKET_STALL_THRESHOLD_BYTES,
        graceMs: socketStallGraceMs,
      });
      // Total time-to-drain telemetry rides backlogEnteredAt (see
      // drainTelemetryTransition) — stamped once on the first crossing, never
      // reset on a mere shrink, so a stepwise drain reports the full span.
      const drain = drainTelemetryTransition({
        backlogEnteredAt: routing.backlogEnteredAt,
        backloggedNow: decision.backlogSince !== null,
        now,
      });
      if (drain.drainMs !== null) telemetry.recordDrainMs(drain.drainMs);
      routing.backlogEnteredAt = drain.backlogEnteredAt;
      routing.backlogSince = decision.backlogSince;
      routing.lastLiveBacklog = liveBacklog;
      if (decision.trip) {
        log.warn("WebSocket stalled — no drain progress over grace window", {
          sessionRef: remoteSessionRef(socketSession.get(ws) || ""),
          liveBacklog,
          graceMs: socketStallGraceMs,
        });
        markCongested(ws, liveBacklog, 0);
      }
    }
  }, socketStallSweepMs);
  stallSweep.unref?.();

  // Periodic telemetry summary — trends, never a gate. Emitted only when there
  // has been state-delivery activity so an idle server stays quiet.
  const telemetryLog = setInterval(() => {
    if (!telemetry.hasActivity()) return;
    log.debug("remote state delivery telemetry", telemetry.snapshot());
  }, 60_000);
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
