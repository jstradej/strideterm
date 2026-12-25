import { getLogger, createAuditLogger } from "./logger.js";
import { type Runtime, type MobileSessionRecord, RELAY_ORIGIN_GUARD_HEADER } from "./remote-server-support.js";
import type { RemoteClientRegistry } from "./remote-client-registry.js";
import type { startRemoteServer } from "./remote-server.js";
import type { IncomingMessage } from "node:http";
import {
  tokensEqual,
  getTokenFromRequest,
  getSessionFromRequest,
  MOBILE_AUDIT_VALUE_MAX,
  remoteSessionRef,
  getClientIdFromRequest,
  remoteSessionManagementRef,
} from "./remote-http-io.js";
import { PEER_SESSION_HEADER } from "./peer-origin.js";
import { randomBytes } from "node:crypto";
import { MOBILE_FOREGROUND_PRESENCE_FRESH_MS } from "../shared/mobile-session-events.js";
import { remoteViewerId } from "./viewer-id.js";

const log = getLogger("remote-server");

export interface RemoteSessionRegistryCtx {
  runtime: Runtime;
  audit: ReturnType<typeof createAuditLogger>;
  registry: RemoteClientRegistry;
  activeSessions: Map<string, MobileSessionRecord>;
  sockets: Set<import("ws").WebSocket>;
  socketSession: WeakMap<import("ws").WebSocket, string>;
  closeSessionSockets: (sessionId: string, reason?: string) => void;
  sessionAuthFailures: Map<string, { windowStart: number; count: number }>;
  rememberTemporaryPause: (sessionId: string) => void;
  token: string;
  isLoopbackOrigin: boolean;
  isPeerOrigin: boolean;
  isAuxiliaryOrigin: boolean;
  loopbackOrigin: Parameters<typeof startRemoteServer>[0]["loopbackOrigin"];
  mobileSessionAbsoluteTtlMs: number;
  mobileSessionIdleTtlMs: number;
  mobileSessionSweepMs: number;
  mobileTerminalInputFlushMs: number;
}

export function createRemoteSessionRegistry(ctx: RemoteSessionRegistryCtx) {
  const {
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
  } = ctx;

  /** Constant-time compare of the connector guard header against this server's own secret. */
  function relayGuardPassed(headers: IncomingMessage["headers"]): boolean {
    const presented = headers[RELAY_ORIGIN_GUARD_HEADER];
    return typeof presented === "string" && tokensEqual(presented, loopbackOrigin?.guardToken || "");
  }

  /** The session a peer request was admitted under; set by the TLS front door, never by the client. */
  function peerSessionFromHeaders(headers: IncomingMessage["headers"]): string {
    if (!isPeerOrigin) return "";
    const value = headers[PEER_SESSION_HEADER];
    return typeof value === "string" && /^peer:[A-Za-z0-9_-]{8,64}:[A-Za-z0-9_-]{8,80}$/.test(value) ? value : "";
  }

  function isAuthorized(requestUrl: string, headers: IncomingMessage["headers"]): boolean {
    // The TLS identity is the only credential on a peer origin: no token, cookie or ticket counts.
    if (isPeerOrigin) return peerSessionFromHeaders(headers) !== "";
    // Master token (URL `?token=` or `Authorization: Bearer …`) — used
    // by the renderer's fetch path and by external callers like the
    // mobile inbox / agent tooling.
    if (tokensEqual(getTokenFromRequest(requestUrl, headers), token)) return true;
    // Session cookie — minted on first HTML hit, used for every
    // subsequent navigation and WebSocket upgrade from the same
    // browser. Avoids re-emitting the long-lived token on every
    // request.
    const sessionId = getSessionFromRequest(headers);
    // `touchMobileSession` is the whole enforcement point for a mobile session: it ends one that is
    // past either deadline or whose device is no longer authorized, and returns false — so the answer
    // to "is this request authorized" and "is this session still alive" cannot disagree.
    if (sessionId && !sessionId.startsWith("token-client:") && activeSessions.has(sessionId)) {
      return touchMobileSession(sessionId);
    }
    return false;
  }

  /** The id of the live cookie session the request carries, or "" when it has none. */
  function liveCookieSessionId(headers: IncomingMessage["headers"]): string {
    const sessionId = getSessionFromRequest(headers);
    return sessionId &&
      !sessionId.startsWith("token-client:") &&
      activeSessions.has(sessionId) &&
      touchMobileSession(sessionId, false)
      ? sessionId
      : "";
  }

  function hasLiveCookieSession(headers: IncomingMessage["headers"]): boolean {
    return liveCookieSessionId(headers) !== "";
  }

  function mintSession(
    requestedProfileId = "",
    options: { origin?: "token" | "ticket"; remoteAddress?: string; absoluteTtlMs?: number } = {},
  ): string {
    const id = randomBytes(32).toString("base64url");
    // Bootstrap default profile / workspace context for this new session.
    const client = registry.getOrCreate(
      id,
      (runtime.getPayload() as Record<string, unknown>).appState,
      requestedProfileId,
    );
    const now = Date.now();
    const absoluteTtlMs = Math.min(options.absoluteTtlMs ?? browserAbsoluteTtlMs(), browserAbsoluteTtlMs());
    const idleTtlMs = Math.min(browserIdleTtlMs(), absoluteTtlMs);
    activeSessions.set(id, {
      sessionId: id,
      deviceId: null,
      pairId: null,
      profileId: client.profileId,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + absoluteTtlMs,
      idleExpiresAt: now + idleTtlMs,
      origin: options.origin ?? "token",
      remoteAddress: options.remoteAddress ?? "",
      idleTtlMs,
    });
    return id;
  }

  function browserAbsoluteTtlMs(): number {
    const minutes = runtime.getPayload().appState.settings.remoteAccess.sessionAbsoluteTtlMinutes;
    const ttl =
      typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 60 && minutes <= 129600 ? minutes : 10080;
    return ttl * 60_000;
  }

  function browserIdleTtlMs(): number {
    const settings = runtime.getPayload().appState.settings.remoteAccess;
    const absoluteMinutes = settings.sessionAbsoluteTtlMinutes;
    const idleMinutes = settings.sessionIdleTtlMinutes;
    const absolute =
      typeof absoluteMinutes === "number" && Number.isInteger(absoluteMinutes) && absoluteMinutes >= 60
        ? absoluteMinutes
        : 10080;
    const idle =
      typeof idleMinutes === "number" && Number.isInteger(idleMinutes) && idleMinutes >= 15 ? idleMinutes : 1440;
    return Math.min(idle, absolute) * 60_000;
  }

  /**
   * Records one `session.*` row for a MOBILE session (a record with a device id); a no-op for every
   * other kind of session. An audit failure must never break the request it describes.
   */
  function recordMobileSessionAudit(
    record: { deviceId: string | null; pairId: string | null } | undefined,
    action: string,
    status: "success" | "failure",
    detail?: string,
  ): void {
    if (!record?.deviceId) return;
    try {
      runtime.recordMobileSessionAudit?.({
        deviceId: record.deviceId,
        pairId: record.pairId ?? "",
        action,
        status,
        detail,
      });
    } catch (err) {
      log.warn("mobile session audit write failed", { err: (err as Error)?.message || String(err) });
    }
  }

  /**
   * Pushes the live mobile sessions (records with a device id) to the runtime. Metadata only: the
   * session id and pair id never leave this function. A failure here must never break the request
   * or shutdown that changed the set.
   */
  function publishMobileSessions(stopping = false): void {
    if (isPeerOrigin) return;
    try {
      const sessions = stopping
        ? []
        : [...activeSessions.values()]
            .filter((record) => record.deviceId)
            .map((record) => ({
              deviceId: record.deviceId as string,
              profileId: record.profileId,
              startedAt: record.createdAt,
              remoteUiConnected: [...sockets].some(
                (socket) => socket.readyState === socket.OPEN && socketSession.get(socket) === record.sessionId,
              ),
              lastForegroundAt:
                record.lastForegroundAt !== undefined &&
                Date.now() - record.lastForegroundAt <= MOBILE_FOREGROUND_PRESENCE_FRESH_MS
                  ? record.lastForegroundAt
                  : null,
            }));
      runtime.onMobileSessionsChanged?.(sessions, isLoopbackOrigin ? "relay" : "direct");
    } catch (err) {
      log.warn("mobile session list publish failed", { err: (err as Error)?.message || String(err) });
    }
  }

  /** Quotes a client-named value (a path) for an audit `detail`: no control characters, bounded length. */
  function auditDetailValue(value: unknown): string {
    const text = typeof value === "string" ? value : "";
    return JSON.stringify(text.length > MOBILE_AUDIT_VALUE_MAX ? text.slice(0, MOBILE_AUDIT_VALUE_MAX) : text);
  }

  /**
   * Terminal input of a mobile session, aggregated per (mobile session, terminal). One row per
   * submitted command or per quiet period — never one per keystroke, and never the typed bytes
   * (they may be a password): only how many bytes and how many line breaks went through.
   */
  interface MobileTerminalInputAccumulator {
    deviceId: string;
    pairId: string | null;
    sessionId: string;
    terminalSessionId: string;
    bytes: number;
    lines: number;
    timer: NodeJS.Timeout | null;
  }

  const mobileTerminalInput = new Map<string, MobileTerminalInputAccumulator>();

  function flushMobileTerminalInput(key: string): void {
    const acc = mobileTerminalInput.get(key);
    if (!acc) return;
    mobileTerminalInput.delete(key);
    if (acc.timer) clearTimeout(acc.timer);
    recordMobileSessionAudit(
      acc,
      "session.terminal-input",
      "success",
      `terminal=${acc.terminalSessionId} bytes=${acc.bytes} lines=${acc.lines}`,
    );
  }

  function flushMobileTerminalInputForSession(sessionId: string): void {
    for (const [key, acc] of [...mobileTerminalInput]) {
      if (acc.sessionId === sessionId) flushMobileTerminalInput(key);
    }
  }

  function recordMobileTerminalInput(sessionId: string, terminalSessionId: string, data: string): void {
    const record = activeSessions.get(sessionId);
    if (!record?.deviceId) return;
    const key = `${sessionId}\u0000${terminalSessionId}`;
    let acc = mobileTerminalInput.get(key);
    if (!acc) {
      acc = {
        deviceId: record.deviceId,
        pairId: record.pairId,
        sessionId,
        terminalSessionId,
        bytes: 0,
        lines: 0,
        timer: null,
      };
      mobileTerminalInput.set(key, acc);
    }
    acc.bytes += Buffer.byteLength(data, "utf8");
    // A CRLF pair is one submitted line, not two.
    const lineBreaks = data.match(/\r\n|\r|\n/g)?.length ?? 0;
    acc.lines += lineBreaks;
    if (acc.timer) clearTimeout(acc.timer);
    if (lineBreaks > 0) {
      flushMobileTerminalInput(key);
      return;
    }
    acc.timer = setTimeout(() => flushMobileTerminalInput(key), mobileTerminalInputFlushMs);
    acc.timer.unref?.();
  }

  /** Audit side of a mobile session going away: pending input first, then the `session.ended` row. */
  function auditMobileSessionEnded(record: MobileSessionRecord | undefined, reason: string): void {
    if (!record?.deviceId) return;
    flushMobileTerminalInputForSession(record.sessionId);
    recordMobileSessionAudit(record, "session.ended", "success", `reason=${reason}`);
  }

  /** Mints a session bound to a mobile device, from an already-consumed WebView ticket record (never from client-supplied fields). */
  function mintMobileSession(
    ticket: {
      deviceId: string;
      pairId: string;
      profileId: string;
      workspaceId?: string;
      sessionIdleTtlMs?: number;
    },
    preferredPanelId?: string,
  ): string {
    const id = randomBytes(32).toString("base64url");
    const appState = (runtime.getPayload() as Record<string, unknown>).appState;
    try {
      registry.getOrCreate(id, appState, ticket.profileId);
      if (ticket.workspaceId) {
        registry.activateWorkspace(id, ticket.workspaceId, appState);
        if (preferredPanelId) registry.seedPreferredPanel(id, ticket.workspaceId, preferredPanelId, appState);
      }
    } catch (error) {
      registry.remove(id);
      throw error;
    }
    const now = Date.now();
    const expiresAt = now + mobileSessionAbsoluteTtlMs;
    // The idle TTL the ticket was issued with (ADR 0041: the control plane's policy for a relay
    // session, bound when the ticket was minted and already range-checked there), else this server's
    // fallback. Stored on the record, so every later `touchMobileSession` extends by the same amount
    // the phone was told rather than by whatever the policy has become since.
    const idleTtlMs = ticket.sessionIdleTtlMs ?? mobileSessionIdleTtlMs;
    activeSessions.set(id, {
      sessionId: id,
      deviceId: ticket.deviceId,
      pairId: ticket.pairId,
      profileId: ticket.profileId,
      createdAt: now,
      lastSeenAt: now,
      // Both deadlines start here, and the absolute one is never moved again.
      expiresAt,
      idleExpiresAt: Math.min(now + idleTtlMs, expiresAt),
      idleTtlMs,
      origin: "mobile",
    });
    publishMobileSessions();
    return id;
  }

  /**
   * Whether [record] is past either of its deadlines, or belongs to a device that may no longer use it.
   *
   * One function for all three questions, called from every door: the HTTP authorization gate, the
   * WebSocket upgrade, and the sweep that runs without traffic. A session that fails it is removed and
   * its sockets closed — the plan's "mobile session past expiry answers 401 and the registry holds no
   * stale state for it".
   */
  function mobileSessionExpiry(
    record: MobileSessionRecord,
    now: number,
  ): "live" | "absolute-expired" | "idle-expired" | "unauthorized" | "temporarily-paused" {
    if (record.expiresAt === null) return "live";
    if (record.expiresAt <= now) return "absolute-expired";
    if (record.idleExpiresAt !== null && record.idleExpiresAt <= now) return "idle-expired";
    if (record.deviceId && runtime.isMobileSessionPaused?.(record.deviceId)) return "temporarily-paused";
    // The device's CURRENT authorization, not the one that produced the ticket. A capability or
    // profile change is not a revoke, so nothing pushes it; asking here is what makes it take effect.
    if (record.deviceId && runtime.isMobileSessionStillAuthorized) {
      const profileId = registry.get(record.sessionId)?.profileId ?? record.profileId;
      if (!runtime.isMobileSessionStillAuthorized(record.deviceId, profileId)) return "unauthorized";
    }
    return "live";
  }

  /**
   * Ends [sessionId] and everything holding it: the record, its sockets, and its registry client.
   *
   * The registry entry matters as much as the record: a remote client left behind resolves for
   * per-viewer operations and makes a dead session look like a live viewer to the runtime.
   */
  function endMobileSession(sessionId: string, reason: string): void {
    const record = activeSessions.get(sessionId);
    activeSessions.delete(sessionId);
    sessionAuthFailures.delete(sessionId);
    if (reason === "temporarily-paused") rememberTemporaryPause(sessionId);
    auditMobileSessionEnded(record, reason);
    closeSessionSockets(sessionId, reason);
    registry.remove(sessionId);
    runtime.sshFileCloseViewer?.(remoteViewerId(sessionId));
    if (record?.deviceId) publishMobileSessions();
    audit.info(
      record?.origin === "token" || record?.origin === "ticket" || record?.origin === "peer"
        ? "session ended"
        : "mobile session ended",
      {
        sessionRef: remoteSessionRef(sessionId),
        reason,
      },
    );
  }

  /**
   * Evaluates a session on the request path: ends it if it is over, and otherwise records activity.
   *
   * `activity` is false for the things that must NOT hold a session open — a heartbeat, a ping, a
   * keep-alive. The absolute deadline is untouched either way, because that is what "absolute" means.
   */
  function touchMobileSession(sessionId: string, activity = true): boolean {
    const record = activeSessions.get(sessionId);
    if (!record) return false;
    const now = Date.now();
    const verdict = mobileSessionExpiry(record, now);
    if (verdict !== "live") {
      endMobileSession(sessionId, verdict);
      return false;
    }
    if (activity && record.expiresAt !== null) {
      const idleTtlMs = record.idleTtlMs ?? mobileSessionIdleTtlMs;
      activeSessions.set(sessionId, {
        ...record,
        lastSeenAt: now,
        idleExpiresAt: Math.min(now + idleTtlMs, record.expiresAt),
      });
    }
    return true;
  }

  function sessionIdForRequest(requestUrl: string, headers: IncomingMessage["headers"]): string {
    const url = new URL(requestUrl, "http://localhost");
    if (isPeerOrigin) {
      const peerSessionId = peerSessionFromHeaders(headers);
      if (!peerSessionId) return "";
      const existing = activeSessions.get(peerSessionId);
      const client = registry.getOrCreate(
        peerSessionId,
        (runtime.getPayload() as Record<string, unknown>).appState,
        url.searchParams.get("profileId") || "",
      );
      const now = Date.now();
      activeSessions.set(peerSessionId, {
        sessionId: peerSessionId,
        deviceId: null,
        pairId: null,
        peerDeviceId: peerSessionId.split(":")[1],
        profileId: client.profileId,
        createdAt: existing?.createdAt ?? now,
        lastSeenAt: now,
        expiresAt: null,
        idleExpiresAt: null,
        origin: "peer",
      });
      return peerSessionId;
    }
    const cookieSessionId = getSessionFromRequest(headers);
    if (cookieSessionId && !cookieSessionId.startsWith("token-client:") && activeSessions.has(cookieSessionId)) {
      // Same check as `isAuthorized`, because this function is reached on paths that did not go
      // through it — and a session id handed out here would otherwise outlive its own deadline.
      return touchMobileSession(cookieSessionId) ? cookieSessionId : "";
    }
    if (!tokensEqual(getTokenFromRequest(requestUrl, headers), token)) return "";
    const clientId = getClientIdFromRequest(requestUrl, headers);
    if (!clientId) return "";
    const tokenSessionId = `token-client:${clientId}`;
    const existing = activeSessions.get(tokenSessionId);
    const client = registry.getOrCreate(
      tokenSessionId,
      (runtime.getPayload() as Record<string, unknown>).appState,
      url.searchParams.get("profileId") || "",
    );
    const now = Date.now();
    activeSessions.set(tokenSessionId, {
      sessionId: tokenSessionId,
      deviceId: null,
      pairId: null,
      profileId: client.profileId,
      createdAt: existing?.createdAt ?? now,
      lastSeenAt: now,
      expiresAt: null,
      idleExpiresAt: null,
      origin: "token-client",
    });
    return tokenSessionId;
  }

  function startBrowserSessionController() {
    if (!isAuxiliaryOrigin)
      runtime.setRemoteBrowserSessionController?.({
        list: () => {
          const now = Date.now();
          for (const record of [...activeSessions.values()]) {
            if (record.origin !== "token" && record.origin !== "ticket") continue;
            const expiry = mobileSessionExpiry(record, now);
            if (expiry !== "live") endMobileSession(record.sessionId, expiry);
          }
          return [...activeSessions.values()]
            .filter((record) => record.origin === "token" || record.origin === "ticket")
            .map((record) => ({
              sessionRef: remoteSessionManagementRef(record.sessionId),
              origin: record.origin as "token" | "ticket",
              remoteAddress: record.remoteAddress ?? "",
              createdAt: record.createdAt,
              lastSeenAt: record.lastSeenAt,
              expiresAt: record.expiresAt ?? 0,
              idleExpiresAt: record.idleExpiresAt ?? 0,
            }));
        },
        revoke: (payload) => {
          const matching = [...activeSessions.values()].filter(
            (record) =>
              (record.origin === "token" || record.origin === "ticket") &&
              (payload.all === true || remoteSessionManagementRef(record.sessionId) === payload.sessionRef),
          );
          for (const record of matching) endMobileSession(record.sessionId, "revoked");
          return { revoked: matching.length };
        },
      });
  }

  function startMobileSessionSweep() {
    /**
     * The deadline sweep: ends what has run out of time whether or not anything is still talking.
     *
     * Without it an idle WebSocket would sit open past both deadlines until the next request that never
     * comes — which is exactly the shape of session the deadlines exist to end (production hardening §5
     * "Session" 3). One interval for the whole server, unref'd so it never holds the process open.
     */
    const mobileSessionSweep = setInterval(() => {
      let mobileStatusChanged = false;
      for (const [sessionId, record] of [...activeSessions]) {
        if (record.expiresAt === null) continue;
        const verdict = mobileSessionExpiry(record, Date.now());
        if (verdict !== "live") endMobileSession(sessionId, verdict);
        else if (
          record.deviceId &&
          record.lastForegroundAt !== undefined &&
          Date.now() - record.lastForegroundAt > MOBILE_FOREGROUND_PRESENCE_FRESH_MS
        ) {
          const { lastForegroundAt: _expiredForegroundAt, ...withoutForeground } = record;
          activeSessions.set(sessionId, withoutForeground);
          mobileStatusChanged = true;
        }
      }
      if (mobileStatusChanged) publishMobileSessions();
    }, mobileSessionSweepMs);
    return mobileSessionSweep;
  }

  return {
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
    startBrowserSessionController,
    startMobileSessionSweep,
  };
}
