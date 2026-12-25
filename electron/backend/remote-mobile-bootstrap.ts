import type { createRemoteSessionRegistry } from "./remote-session-registry.js";
import {
  type Runtime,
  type MobileSessionRecord,
  writeHead,
  SESSION_COOKIE_NAME,
  buildSessionCookieAttrs,
} from "./remote-server-support.js";
import { createAuditLogger } from "./logger.js";
import type { startRemoteServer } from "./remote-server.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readRequestBody, remoteSessionRef } from "./remote-http-io.js";
import { validateIpc, mobileSessionBootstrapSchema } from "./ipc-schemas.js";

type Sessions = ReturnType<typeof createRemoteSessionRegistry>;

export interface RemoteMobileBootstrapCtx {
  runtime: Runtime;
  audit: ReturnType<typeof createAuditLogger>;
  activeSessions: Map<string, MobileSessionRecord>;
  loopbackOrigin: Parameters<typeof startRemoteServer>[0]["loopbackOrigin"];
  endMobileSession: Sessions["endMobileSession"];
  mintMobileSession: Sessions["mintMobileSession"];
  recordMobileSessionAudit: Sessions["recordMobileSessionAudit"];
}

export function createRemoteMobileBootstrap(ctx: RemoteMobileBootstrapCtx) {
  const {
    runtime,
    audit,
    activeSessions,
    loopbackOrigin,
    endMobileSession,
    mintMobileSession,
    recordMobileSessionAudit,
  } = ctx;
  // Derived here, as in startRemoteServer, so that the check still narrows `loopbackOrigin`.
  const isLoopbackOrigin = loopbackOrigin !== undefined;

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

  return { handleMobileSessionBootstrap };
}
