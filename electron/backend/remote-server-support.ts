import type { IncomingMessage, ServerResponse } from "node:http";
import { RELAY_HTTP_REQUEST_TIMEOUT_MS } from "./mobile/mobile-relay-protocol.js";
import type { AgentUsage } from "../shared/agent-usage.js";
import type { RemoteBrowserSession, RemoteSessionRevoke } from "../shared/remote-access.js";
import { parseRemoteViewerId, remoteViewerId } from "./viewer-id.js";
import type { SshFileErrorCode } from "../shared/ssh-file-error-codes.js";

/**
 * Cookie carrying a per-session ID. Once the user has bootstrapped via the
 * token-bearing share URL, the cookie is what every subsequent request
 * authenticates with — the master token is never sent again from a normal
 * browser session, so it stops appearing in URL bars, browser history,
 * proxy logs, screen shares, or accidental "copy this link" leaks.
 *
 * The cookie value is a fresh 256-bit random per session, *not* the
 * master token, so even if the cookie store is somehow exfiltrated we
 * don't lose the long-lived token. It survives only in this process —
 * regenerating the token (or restarting the server, which happens on
 * any settings change) tears down all sessions.
 *
 * Attributes:
 *   - HttpOnly: JS can't read it (mitigates XSS-driven session theft).
 *   - SameSite=Strict: browser only sends it on first-party requests,
 *     so even if a leaked URL is opened in another tab the cookie won't
 *     ride a cross-origin form post.
 *   - Path=/: applies to every endpoint on this origin.
 *   - Secure: appended only when `X-Forwarded-Proto: https` indicates the
 *     browser ↔ proxy hop was TLS (Cloudflare tunnel, reverse proxy). For
 *     bare HTTP LAN we omit it — `Secure` would forbid the browser from
 *     ever sending the cookie back, breaking the LAN bootstrap. See
 *     `buildSessionCookieAttrs` below.
 */
/**
 * Header the managed relay's connector presents on every request and upgrade it forwards into the
 * loopback origin. See `startRemoteServer`'s `loopbackOrigin.guardToken` for what it does and — just
 * as importantly — what it does not: it says "this is the connector", never "this caller is
 * authorized", which is still the WebView ticket's and the session cookie's job.
 */
export const RELAY_ORIGIN_GUARD_HEADER = "x-strideterm-relay-origin";

export const SESSION_COOKIE_NAME = "strideterm_session";

const SESSION_COOKIE_ATTRS_BASE = "HttpOnly; SameSite=Strict; Path=/";

/**
 * Decide whether the cookie should carry the `Secure` attribute. When the
 * client reaches us through Cloudflare tunnel (or any other HTTPS reverse
 * proxy) the request socket is plain HTTP from the proxy → us, but the
 * browser ↔ proxy hop is TLS. The proxy advertises that via
 * `X-Forwarded-Proto: https`, and the browser will only consent to send a
 * `Secure` cookie back over the same scheme. Skipping `Secure` for the bare
 * LAN-HTTP case (no proxy) keeps the LAN bootstrap working — browsers scope
 * cookies by origin so an HTTP and HTTPS deployment never see each other's
 * cookies anyway, but adding `Secure` to an HTTPS-fronted deployment closes
 * the door on accidental insecure-channel echoes (e.g. tooling that strips
 * TLS for debugging).
 */
export function buildSessionCookieAttrs(headers: IncomingMessage["headers"], maxAgeSeconds?: number): string {
  const proto = String(headers["x-forwarded-proto"] || "")
    .toLowerCase()
    .split(",")[0]
    .trim();
  const attrs = proto === "https" ? `${SESSION_COOKIE_ATTRS_BASE}; Secure` : SESSION_COOKIE_ATTRS_BASE;
  return Number.isFinite(maxAgeSeconds) ? `${attrs}; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds!))}` : attrs;
}

/** All Jira requests of one remote Jira write call, leaving the relay round trip room within its cut-off. */
export const REMOTE_JIRA_CALL_BUDGET_MS = RELAY_HTTP_REQUEST_TIMEOUT_MS - 5_000;

// Live-backlog watermark above which a filtered socket is considered
// "backlogged" and the stall clock starts. This is deliberately NOT a hard cap
// on any single frame: a one-shot frame (the bootstrap state, a replay burst)
// on an empty/draining socket is always allowed to queue. Only a backlog that
// FAILS TO DRAIN past this line for SOCKET_STALL_GRACE_MS trips a close — the
// 2.4.11 regression was caused by treating one large frame as proof of
// congestion. See socketStallDecision.
export const SOCKET_STALL_THRESHOLD_BYTES = 2 * 1024 * 1024;

// Last-resort absolute memory ceiling. An already-queued live backlog above
// this is closed immediately, independent of drain timing — pure memory safety
// if a socket wedges hard between stall samples. Sized far above any legitimate
// frame (bootstrap state, replay) so it can never recreate the single-frame
// disconnect loop.
export const SOCKET_HARD_CEILING_BYTES = 48 * 1024 * 1024;

// Upper bound on the session ids one subscribe request may carry — a defence
// against a buggy/hostile client, sized well above any real visible grid.
export const MAX_SUBSCRIBED_SESSIONS = 64;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => any;

/**
 * Minimal Runtime interface covering the methods used in the remote server.
 * The actual runtime object returned by createRuntime() satisfies this shape.
 */
export interface Runtime {
  /** Shared quota snapshot; sessionId scopes terminal-observed Gemini data. */
  readAgentUsage?(sessionId?: string, forceRefresh?: boolean): Promise<AgentUsage[]>;
  getWorkspaceProfileId?: (workspaceId: string) => string | null;
  getIssueConnectionsForRemote?: import("./remote-client-registry.js").ReadRemoteIssueConnections;
  getWindowFocusedAt?: (windowId: string) => number | undefined;
  isPrivateSshOperationSessionId?: (sessionId: unknown) => boolean;
  isSshTestSessionId?: (sessionId: unknown) => boolean;
  listWorkspaceDirectories?: (
    profileId: string,
    requestedPath?: string,
    options?: { query?: string; sort?: "nameAsc" | "nameDesc" },
  ) => Promise<unknown>;
  createWorkspaceDirectory?: (profileId: string, parentPath: string, name: string) => Promise<unknown>;
  createWorkspaceFromDirectory?: (profileId: string, cwd: string, name?: string, viewerId?: string) => Promise<unknown>;
  listScratchpadWorkspaces?: (profileId: string) => Promise<unknown>;
  createScratchpadWorkspace?: (profileId: string, viewerId?: string) => Promise<unknown>;
  keepScratchpadWorkspace?: (
    profileId: string,
    workspaceId: string,
    options?: Record<string, unknown>,
  ) => Promise<unknown>;
  discardScratchpadWorkspace?: (profileId: string, workspaceId: string, confirmed: boolean) => Promise<unknown>;
  getPayload(): {
    appState: {
      settings: {
        remoteAccess: {
          enabled: boolean;
          paused?: boolean;
          host: string;
          port: number;
          token: string;
          sessionIdleTtlMinutes?: number;
          sessionAbsoluteTtlMinutes?: number;
        };
      };
    };
  };
  getInitialState(): Promise<unknown>;
  setRemoteInfo(info: { enabled: boolean; urls?: string[]; port?: number; host?: string; error?: string }): void;
  listRemoteUrls(): string[];
  /**
   * Every origin a mobile WebView ticket may currently be redeemed at on the LEGACY server.
   *
   * The runtime owns it because the runtime is the only party that sees all three sources at once —
   * the bound LAN URLs, the live quick-tunnel URL and the operator's custom public URL — and because
   * "which origins is this desktop reachable at right now" changes while the server runs. A ticket
   * naming an origin that has dropped off this list is no longer redeemable, which is what stops one
   * minted for a dead quick tunnel from working against its replacement (production hardening §5
   * "Ticket" 4).
   */
  listMobileTicketOrigins?(): string[];
  on(channel: string, handler: AnyFn): () => void;
  setGitInterest?(
    ownerId: string,
    workspaceId: string,
    rootPath: string,
    scope: "summary" | "detail",
    active: boolean,
    windowId?: string,
    generation?: number,
  ): void;
  clearGitInterestOwners?(prefix: string): void;
  /** Wires this server's session-revoke function back into the runtime (see MobileManager.revokeDevice). */
  addMobileRemoteSessionRevoker?(fn: (deviceId: string, reason?: string) => void): () => void;
  setRemoteBrowserSessionController?(
    controller: {
      list(): RemoteBrowserSession[];
      revoke(payload: RemoteSessionRevoke): { revoked: number };
    } | null,
  ): void;
  clearRemoteBrowserTickets?(): void;
  recordPeerDesktopInput?(
    deviceId: string,
    view: { profileId: string; activeWorkspaceId: string; activeSessionId: string },
    at: number,
    phones: string[],
  ): void;
  lockPeerDesktopActivity?(deviceId: string, at?: number): void;
  issueRemoteBrowserTicket?(profileId: string, origin: string): string;
  consumeRemoteBrowserTicket?(ticket: string, origin: string): { profileId: string } | null;
  isCloudflareTunnelConnected?(): boolean;
  reportRemoteAuthFailures?(payload: { address: string; count: number; blockedUntil: number }): void;
  /** Single-use WebView session ticket exchange (plan §9.2) — null on any failure, reason undisclosed. */
  consumeMobileWebSessionTicket?(
    ticketId: string,
    secret: string,
    context: { transport: "relay" | "legacy"; origins: readonly string[] },
  ): {
    deviceId: string;
    pairId: string;
    profileId: string;
    workspaceId?: string;
    allowedOrigin: string;
    transport: "relay" | "legacy";
    requiredCapability: "remote.webSession";
    expiresAt: number;
    /** Last 8 characters of the command that issued the ticket; audit correlation only. */
    commandRef?: string;
    /** The idle TTL bound at issuance (ADR 0041); absent = this server's `mobileSessionIdleTtlMs`. */
    sessionIdleTtlMs?: number;
  } | null;
  /**
   * Whether [deviceId] may still hold a mobile session on [profileId], right now.
   *
   * Asked on every request a mobile session makes, because the two things that can change under a
   * live session are not revokes and so nothing pushes them: the device's capability list and its
   * profile allowlist (production hardening §5 "Session" 2/4). The runtime answers from the same
   * device store every other authorization reads.
   */
  isMobileSessionStillAuthorized?(deviceId: string, profileId: string): boolean;
  /** True when a paired session is blocked by a reversible desktop pause. */
  isMobileSessionPaused?(deviceId: string): boolean;
  /**
   * Appends a `session.*` row to the local mobile audit log (and its `mobile-audit.log` mirror) for
   * a session minted from a mobile ticket. Metadata only — callers never pass typed bytes or file
   * contents. Sessions with no device (browser, master token, Telegram) are not recorded.
   */
  recordMobileSessionAudit?(entry: {
    deviceId: string;
    pairId: string;
    action: string;
    status: "success" | "failure";
    detail?: string;
  }): void;
  /**
   * The CURRENT set of live mobile sessions, pushed every time it changes (a session minted, ended,
   * revoked, or the server stopping — then the list is empty). The desktop shows it as "a phone is
   * connected now". Deliberately carries no `sessionId` (the bearer credential) and no `pairId`.
   *
   * `source` names which server reports, because the direct and the relay-origin servers each hold
   * their own sessions: the receiver merges per source rather than letting one overwrite the other.
   */
  onMobileSessionsChanged?(
    sessions: ReadonlyArray<{
      deviceId: string;
      profileId: string;
      startedAt: number;
      remoteUiConnected: boolean;
      lastForegroundAt: number | null;
    }>,
    source?: string,
  ): void;
  getMobileAttachmentContext?(deviceId: string): {
    desktopDeviceId: string;
    privateKey: import("node:crypto").KeyObject;
    device: {
      publicKey: string;
      pairId: string;
      sessionKeyVersion: number;
      capabilities: string[];
      profileAllowlist: string[];
      revoked?: boolean;
      state?: string;
    } | null;
  };
  dropViewerVisibility?(viewerKey: string): void;
  registerTerminalReplySource?(viewer: string, receives: (sessionId: string, seq?: number) => boolean): () => void;
  writeToSession(
    sessionId: string,
    data: string,
    viewerId?: string,
    originWorkspaceId?: string,
    pointerArrival?: string,
    reply?: { source: string; seq?: number; replayThrough?: number },
  ): unknown;
  submitToSession(sessionId: string, text: string, viewerId?: string, originWorkspaceId?: string): unknown;
  resizeSession(sessionId: string, size: import("../shared/ipc-bridge.js").TerminalSize, viewerId?: string): void;
  jiraRemoteEnsureWorkspace(profileId: string): Promise<unknown>;
  jiraMobileEnsureWorkspace?(profileId: string, sessionId: string): Promise<{ workspaceId: string }>;
  // getTerminalReplaySnapshot / getTerminalReplay and all other methods are
  // accessed dynamically via the string index signature below.
  // All other methods accessed dynamically via string keys
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
}

export function isDesktopPrivateSshSession(runtime: Runtime, sessionId: unknown): boolean {
  if (runtime.isPrivateSshOperationSessionId?.(sessionId)) return true;
  if (runtime.isSshTestSessionId?.(sessionId)) return true;
  return typeof sessionId === "string" && /^(ssh-test:|ssh-transfer:|ssh-file:|ssh-tmux:)/.test(sessionId);
}

/** Viewer id answering the prompts of an own SFTP connection owned by a remote client; null for every other session. */
export function remoteSshFilePromptOwner(runtime: Runtime, sessionId: unknown): string | null {
  if (typeof sessionId !== "string" || !sessionId.startsWith("ssh-file:")) return null;
  const owner = runtime.sshFileSessionOwner?.(sessionId);
  return typeof owner === "string" && parseRemoteViewerId(owner) ? owner : null;
}

/** True when this caller may NOT answer or cancel a prompt of `sessionId`. */
export function isSshPromptRefused(runtime: Runtime, sessionId: unknown, callerSessionId: string | undefined): boolean {
  const owner = remoteSshFilePromptOwner(runtime, sessionId);
  if (owner) return !callerSessionId || owner !== remoteViewerId(callerSessionId);
  return isDesktopPrivateSshSession(runtime, sessionId);
}

/**
 * Defence-in-depth response headers applied to every HTTP response.
 *
 *  - `Content-Security-Policy` — restricts what the browser may load or
 *    execute. `default-src 'none'` blocks everything not explicitly listed.
 *    Allow same-origin scripts and WebAssembly for the Sixel decoder.
 *    `style-src 'self' 'unsafe-inline'` allows same-origin CSS plus inline
 *    styles that xterm.js and Monaco inject at runtime.
 *    `connect-src 'self' ws: wss:` allows WebSocket back to the server.
 *    `worker-src 'self' blob:` allows Monaco's web workers (created via
 *    blob: URLs from the same origin).
 *    `img-src 'self' data: blob: http: https:` allows inline exports and sanitized remote Markdown images.
 *    `font-src 'self' data:` allows the embedded terminal font.
 *    `frame-ancestors 'none'` is a stronger X-Frame-Options equivalent.
 *    `base-uri 'self'` prevents <base href="..."> injection.
 *    `form-action 'none'` — the remote UI has no forms.
 *  - `X-Content-Type-Options: nosniff` — browser must trust our explicit
 *    Content-Type and not MIME-sniff a `.json` blob into HTML.
 *  - `X-Frame-Options: DENY` — strideterm never renders inside a frame;
 *    block clickjacking attempts that would embed the remote UI.
 *  - `Referrer-Policy: no-referrer` — prevents the access token (which
 *    rides in `?token=...`) from leaking to third-party origins via
 *    Referer when the user clicks an external link.
 *  - `Cache-Control: no-store` — JSON state and HTML responses include
 *    workspace metadata; do not let a shared HTTP cache (or the browser
 *    history) hold onto it.
 *  - `Permissions-Policy` — disables browser features that the remote UI
 *    never uses (camera, microphone, geolocation, payment).
 */
const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "connect-src 'self' ws: wss:",
    "worker-src 'self' blob:",
    "img-src 'self' data: blob: http: https:",
    "font-src 'self' data:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'none'",
  ].join("; "),
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

/**
 * The file operations recorded as `session.file` for a mobile session, each with the `detail` tail it
 * writes: the path(s) the client named (quoted), never content. fileRoute prefixes `root=<rootPath>` to every one. Anything not listed here is a pure
 * metadata listing and leaves no row.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MobileFileAuditDescriber = (body: any, q: (value: unknown) => string) => string;

export const MOBILE_AUDITED_FILE_OPS: Record<string, MobileFileAuditDescriber> = {
  preview: (b, q) => `path=${q(b.relativePath)}`,
  read: (b, q) => `path=${q(b.relativePath)}`,
  // One row per block; the offset tells a whole download from a single block.
  "read-chunk": (b, q) => `path=${q(b.relativePath)} offset=${Number.isSafeInteger(b.offset) ? b.offset : "?"}`,
  upload: (b, q) => `action=${q(b.action)} path=${q(b.parentPath)} name=${q(b.name)}`,
  write: (b, q) => `path=${q(b.relativePath)}`,
  "create-file": (b, q) => `path=${q(b.parentPath)} name=${q(b.name)}`,
  "create-dir": (b, q) => `path=${q(b.parentPath)} name=${q(b.name)}`,
  rename: (b, q) => `path=${q(b.relativePath)} target=${q(b.newName)}`,
  delete: (b, q) => `path=${q(b.relativePath)}`,
  move: (b, q) => `path=${q(b.fromPath)} target=${q(b.toPath)}`,
  copy: (b, q) => `path=${q(b.fromPath)} target=${q(b.toPath)}`,
  "git-ignore": (b, q) => `path=${q(b.relativePath)}`,
  "git-diff": (b, q) => `path=${q(b.relativePath)}`,
  "commit-diff": (b, q) => `path=${q(b.relativePath)} hash=${q(b.hash)}`,
  "commit-files": (b, q) => `hash=${q(b.hash)}`,
};

export function writeHead(response: ServerResponse, statusCode: number, headers: Record<string, string>): void {
  response.writeHead(statusCode, { ...SECURITY_HEADERS, ...headers });
}

/**
 * One entry per active session (plan §9.2/§10.6 — this replaces the bare
 * `activeSessions: Set<string>`). `deviceId`/`pairId` are non-null only for
 * a session minted by the mobile ticket-bootstrap route; every existing
 * browser/token-client/Telegram-`/tunnel` session keeps getting `null` here.
 *
 * A MOBILE SESSION IS FINITE NOW, and that is a change in behaviour rather than a refactor
 * (production hardening §5 "Session"). It used to carry `expiresAt: null` — the ticket that created
 * it had a sixty-second TTL, and the session it produced then lasted until the process restarted, so
 * the shortest-lived credential in the system minted the longest-lived one. Three deadlines replace
 * that:
 *
 *   - `expiresAt`: the ABSOLUTE end, eight hours from the bootstrap. Nothing moves it.
 *   - `idleExpiresAt`: `idleTtlMs` of no meaningful activity — the control plane's policy for a relay
 *     session, bound when its ticket was issued (ADR 0041; ninety minutes by default, between five
 *     minutes and four hours), else thirty minutes. Moved forward by real requests and
 *     real client messages, and deliberately NOT by a heartbeat or a ping — a keep-alive frame is the
 *     client saying its socket is open, not the user doing anything, and letting it hold a session
 *     open forever would make the idle deadline decorative.
 *   - and the device's own authorization, re-read on every request: a revoke, a capability change or
 *     a profile-allowlist change ends the session at the next thing it tries to do, in addition to
 *     the revoke path closing it immediately.
 *
 * Browser cookie sessions also have idle and absolute deadlines. `token-client:*` entries are
 * registry contexts only and are never accepted as cookie sessions.
 */
export interface MobileSessionRecord {
  sessionId: string;
  deviceId: string | null;
  pairId: string | null;
  profileId: string;
  createdAt: number;
  lastSeenAt: number;
  /** Absolute deadline. Null only for token-client registry contexts. */
  expiresAt: number | null;
  /** Idle deadline, moved forward by meaningful activity only. */
  idleExpiresAt: number | null;
  origin?: "token" | "ticket" | "mobile" | "token-client" | "peer";
  /** The paired desktop a `peer` session belongs to; null for every other kind. */
  peerDeviceId?: string;
  remoteAddress?: string;
  idleTtlMs?: number;
  /** Latest authenticated foreground heartbeat observed from this session's native-host UI. */
  lastForegroundAt?: number;
}

/**
 * HTTP status for an error thrown out of a route handler: a refused request is the caller's (4xx), anything else is ours (500).
 * A Jira failure is never answered with Jira's own status: a 401 from Jira would end the caller's strIDEterm session.
 */
export const JIRA_UPSTREAM_FAILURE_STATUS = 424;

/** An SSH file failure is the caller's to fix, never a 401 (which would end the session) and never a gateway status. */
export const SSH_FILE_ERROR_STATUS: Record<SshFileErrorCode, number> = {
  "auth-required": 409,
  "unsupported-host": 422,
  "not-connected": 409,
  conflict: 409,
  "not-found": 404,
  "permission-denied": 403,
  "outside-roots": 403,
  "denied-for-mobile": 403,
  cancelled: 409,
  "limit-exceeded": 413,
  io: 400,
};
