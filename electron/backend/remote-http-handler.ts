import * as attachments from "./attachments.js";
import { getLogger, createAuditLogger } from "./logger.js";
import type { createRemoteSessionRegistry } from "./remote-session-registry.js";
import type { createRemoteSlotRoutes } from "./remote-slot-routes.js";
import {
  type Runtime,
  type MobileSessionRecord,
  writeHead,
  SESSION_COOKIE_NAME,
  buildSessionCookieAttrs,
} from "./remote-server-support.js";
import type { RemoteClientRegistry } from "./remote-client-registry.js";
import type { createRemoteMobileBootstrap } from "./remote-mobile-bootstrap.js";
import type { createRemoteSocketHub } from "./remote-socket-hub.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { classifyMobileRoute, evaluateMobileRoute } from "./mobile-session-route-policy.js";
import {
  readRequestBody,
  readRequestBodyOnce,
  remoteSessionRef,
  getSessionFromRequest,
  getTokenFromRequest,
  type ResponseWithCtx,
  json,
  tokensEqual,
  serveStatic,
} from "./remote-http-io.js";
import { PEER_DESKTOP_ACTIVITY_PATH, DESKTOP_ACTIVITY_TTL_MS } from "./mobile/mobile-continuity.js";
import { createHash } from "node:crypto";
import { loggedPath, refusalStatus, refusalBody, handleApiRequest } from "./remote-api-routes.js";
import {
  REMOTE_STATE_PROTOCOL,
  selectCapabilities,
  isKnownResourceKey,
  resourceProfileAuthorized,
  buildResourceDetail,
} from "./remote-core.js";
import { requestProtocol, ACK_MUTATION_ROUTES, requestCapabilities } from "./remote-response-adapter.js";
import {
  validateIpc,
  mobileAttachmentEnvelopeSchema,
  gitlabJobLogSchema,
  remoteClientTargetActivateSchema,
} from "./ipc-schemas.js";
import {
  handleMobileAttachmentRequest,
  resolveAttachmentRoot,
  targetBelongsToCaller,
  ATTACHMENT_TRANSFER_ROUTES,
} from "./remote-attachment-routes.js";
import { projectMobileAgentUsage } from "./agent-usage/mobile-projection.js";
import { remoteViewerId } from "./viewer-id.js";
import { errorMessage } from "../shared/error-message.js";
import { automationCreateSchema, automationUpdateSchema } from "../shared/automation-api.js";

const log = getLogger("remote-server");

type Sessions = ReturnType<typeof createRemoteSessionRegistry>;
type SlotRoutes = ReturnType<typeof createRemoteSlotRoutes>;

export interface RemoteHttpHandlerCtx {
  runtime: Runtime;
  audit: ReturnType<typeof createAuditLogger>;
  registry: RemoteClientRegistry;
  activeSessions: Map<string, MobileSessionRecord>;
  serverState: { coreRevision: number; cachedWorkspaceProfiles: Map<string, string> };
  staticRoot: string;
  token: string;
  isLoopbackOrigin: boolean;
  isPeerOrigin: boolean;
  isAuxiliaryOrigin: boolean;
  relayGuardPassed: Sessions["relayGuardPassed"];
  peerSessionFromHeaders: Sessions["peerSessionFromHeaders"];
  isAuthorized: Sessions["isAuthorized"];
  hasLiveCookieSession: Sessions["hasLiveCookieSession"];
  mintSession: Sessions["mintSession"];
  sessionIdForRequest: Sessions["sessionIdForRequest"];
  recordMobileSessionAudit: Sessions["recordMobileSessionAudit"];
  auditDetailValue: Sessions["auditDetailValue"];
  handleMobileSessionBootstrap: ReturnType<typeof createRemoteMobileBootstrap>["handleMobileSessionBootstrap"];
  DETAIL_ROUTES: SlotRoutes["DETAIL_ROUTES"];
  slotAwareRoute: SlotRoutes["slotAwareRoute"];
  broadcast: ReturnType<typeof createRemoteSocketHub>["broadcast"];
  authOrigin: (request: IncomingMessage) => { address: string; scope: "tunnel" | "direct" };
  authAddress: (request: IncomingMessage) => string;
  authFailureEntries: Map<string, { windowStart: number; count: number; blockedUntil: number; notifiedUntil: number }>;
  authFailureGlobalWindows: Map<"tunnel" | "direct", { windowStart: number; count: number; blockedUntil: number }>;
  failedAuthentication: (request: IncomingMessage, kind: "token" | "ticket" | "api" | "ws", path?: string) => boolean;
  isTemporarilyPausedSession: (sessionId: string | null | undefined) => boolean;
  logFailedApiRequest: (entry: {
    method: string | undefined;
    path: string;
    statusCode: number;
    error: string | undefined;
    sessionId: string;
  }) => void;
  auditApiRequest: (
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    reportAborted?: boolean,
  ) => void;
}

export function createRemoteHttpHandler(ctx: RemoteHttpHandlerCtx) {
  const {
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
  } = ctx;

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

  return { handleHttpRequest };
}
