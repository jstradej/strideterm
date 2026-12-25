import {
  type Handler,
  type ConnectionStatePayload,
  UNREACHABLE_STATUSES,
  type RemoteIssueOptions,
  type RemoteError,
  type WsMessage,
} from "./transport-types.js";
import { type RemoteResponse, type RemoteTransportIo, SOCKET_OPEN } from "./transport-remote-io.js";
import type { EventHub, RemoteTransportShared } from "./transport-types.js";

/** What `fetchJson`, `browseDirectory` and `send` need from `createRemoteTransport`, which keeps the connection state. */
export interface RemoteFetchCtx {
  io: RemoteTransportIo;
  remoteClientId: string;
  mobileHost: { postMessage?: (message: string) => void } | undefined;
  listeners: EventHub;
  STATE_PROTOCOL: number;
  STATE_CAPABILITIES: string[];
  pendingWsMessages: WsMessage[];
  shared: Pick<
    RemoteTransportShared,
    "ws" | "suspended" | "selectedProfileId" | "selectedWorkspaceId" | "cancelActiveBrowse"
  >;
  emitConnectionState: (payload: ConnectionStatePayload) => void;
  createRemoteIssue: (options?: RemoteIssueOptions) => RemoteError;
  safeDispatch: <T>(handlers: Set<Handler<T>>, payload: T, label: string) => void;
  postHost: (message: Record<string, unknown>) => void;
  reportSessionLost: (reason: "unauthorized" | "temporarily-paused") => void;
}

export function createRemoteFetch(ctx: RemoteFetchCtx) {
  const {
    io,
    remoteClientId,
    mobileHost,
    listeners,
    STATE_PROTOCOL,
    STATE_CAPABILITIES,
    pendingWsMessages,
    shared,
    emitConnectionState,
    createRemoteIssue,
    safeDispatch,
    postHost,
    reportSessionLost,
  } = ctx;

  // Per-path ETag cache for GET revalidation (bootstrap /api/state + detail
  // refetches). We send If-None-Match and, on a 304, reuse the cached body — the
  // server skips re-serializing/re-sending an unchanged resource. Supplementary:
  // correctness never depends on it (a cache miss just refetches in full).
  const etagCache = new Map<string, { etag: string; body: unknown }>();

  /**
   * A successful HTTP reply proves the server answered, not that this page is connected: once the
   * transport is suspended there is no socket, and a reply that lands after the suspend made the host
   * believe the page was connected while backgrounded — which then produced false "resume stalled"
   * re-bootstraps on the phone (2026-10-05).
   */
  function emitFetchConnected(): void {
    if (shared.suspended) return;
    emitConnectionState({ connected: true, message: "" });
  }

  /**
   * The server answered, and refused or failed THIS request. That says nothing about the connection:
   * the socket is still up and still streaming. Reporting it as `connected:false` (as every non-OK
   * reply once was) told the native host the transport had dropped, cleared the terminal's readiness
   * proof — which the server never re-sends on a socket that stays subscribed — and so turned one
   * refused route into a phone stuck on "connecting". The banner still shows it: same message, same
   * hint, through a channel that does not claim a disconnect.
   */
  function reportRequestIssue(error: RemoteError): void {
    safeDispatch(
      listeners.requestIssue,
      { message: error.message, hint: error.hint, code: error.statusCode },
      "requestIssue",
    );
  }

  async function fetchJson(
    pathname: string,
    payload?: unknown,
    options: {
      signal?: AbortSignal;
      emitConnectionState?: boolean;
      capabilities?: string[];
      backgroundDetail?: boolean;
    } = {},
  ): Promise<unknown> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    headers["X-Strideterm-Client-Id"] = remoteClientId;
    headers["X-Strideterm-State-Protocol"] = String(STATE_PROTOCOL);
    headers["X-Strideterm-Capabilities"] = [...STATE_CAPABILITIES, ...(options.capabilities || [])].join(",");
    // GET revalidation: offer the ETag we last saw for this path so the server
    // can answer 304 (see json()/ETag in remote-server.ts). Never for POSTs.
    const isGet = !payload;
    const cachedEntry = isGet ? etagCache.get(pathname) : undefined;
    if (cachedEntry) headers["If-None-Match"] = cachedEntry.etag;

    let response: RemoteResponse;
    try {
      response = await io.request(pathname, {
        method: payload ? "POST" : "GET",
        headers,
        body: payload ? JSON.stringify(payload) : undefined,
        signal: options.signal,
      });
    } catch (cause) {
      const error = createRemoteIssue({
        kind: "network",
        rawMessage: (cause as { message?: string })?.message || "",
      });
      if (options.emitConnectionState !== false && !options.signal?.aborted) {
        emitConnectionState({ connected: false, message: error.message, hint: error.hint, code: 0 });
      }
      throw error;
    }

    if (options.signal?.aborted) {
      throw createRemoteIssue({ kind: "cancelled", recoverable: false });
    }

    // A relay with an expired viewer cookie historically answered API requests with a redirect to
    // its HTML bootstrap page. Fetch follows that redirect, so the renderer sees 200 rather than
    // the original 302. Treat only the relay's same-origin bootstrap destination as the equivalent
    // of a 401; unrelated redirects and HTML responses remain ordinary malformed API responses.
    if (response.relayBootstrapRedirect) {
      const error = createRemoteIssue({ kind: "http", statusCode: 401 });
      reportSessionLost("unauthorized");
      throw error;
    }

    // 304 Not Modified — the resource is unchanged; reuse the cached body.
    if (response.status === 304 && cachedEntry) {
      if (options.emitConnectionState !== false) emitFetchConnected();
      return cachedEntry.body;
    }

    if (!response.ok) {
      const rawMessage = await response.text();
      if (options.signal?.aborted) {
        throw createRemoteIssue({ kind: "cancelled", recoverable: false });
      }
      if (rawMessage.includes('"jiraError"')) {
        try {
          const parsed = JSON.parse(rawMessage) as {
            error?: unknown;
            jiraError?: { code?: unknown; retryAfterMs?: unknown };
          };
          if (parsed.jiraError && typeof parsed.jiraError.code === "string") {
            const jiraError = Object.assign(
              new Error(typeof parsed.error === "string" ? parsed.error : "Jira request failed."),
              {
                code: parsed.jiraError.code,
                jiraError: {
                  code: parsed.jiraError.code,
                  ...(typeof parsed.jiraError.retryAfterMs === "number"
                    ? { retryAfterMs: parsed.jiraError.retryAfterMs }
                    : {}),
                },
              },
            );
            throw jiraError;
          }
        } catch (error) {
          if (error instanceof Error && "jiraError" in error) throw error;
        }
      }
      if (rawMessage.includes('"sshFileError"')) {
        try {
          const parsed = JSON.parse(rawMessage) as {
            error?: unknown;
            sshFileError?: { code?: unknown; conflicts?: unknown };
          };
          if (parsed.sshFileError && typeof parsed.sshFileError.code === "string") {
            const code = parsed.sshFileError.code;
            const conflicts = Array.isArray(parsed.sshFileError.conflicts)
              ? parsed.sshFileError.conflicts.filter((item): item is string => typeof item === "string")
              : undefined;
            throw Object.assign(
              new Error(typeof parsed.error === "string" ? parsed.error : "SSH file request failed."),
              {
                code,
                sshFileError: { code, ...(conflicts?.length ? { conflicts } : {}) },
              },
            );
          }
        } catch (error) {
          if (error instanceof Error && "sshFileError" in error) throw error;
        }
      }
      const error = createRemoteIssue({
        kind: "http",
        statusCode: response.status,
        rawMessage,
      });
      // The first snapshot may still be building when the renderer declares interest.
      // Keep the rejection for the detail store's bounded retry, without an alert on
      // desktop or a refusal toast on mobile. Older servers use the same error text.
      if (options.backgroundDetail && response.status === 404 && error.rawMessage === "Resource not available yet") {
        throw error;
      }
      // 401 is the session ending, not a request failing. Everything else falls through to the
      // ordinary banner-and-throw below.
      if (response.status === 401) {
        reportSessionLost("unauthorized");
        throw error;
      }
      if (response.status === 423 && /temporarily paused/i.test(rawMessage)) {
        const pausedError = createRemoteIssue({
          kind: "http",
          statusCode: response.status,
          rawMessage,
          recoverable: false,
        });
        reportSessionLost("temporarily-paused");
        throw pausedError;
      }
      if (options.emitConnectionState !== false) {
        // Only a gateway answering for an unreachable desktop is a lost connection; any other status
        // is the desktop itself answering this one request (see `reportRequestIssue`).
        if (UNREACHABLE_STATUSES.has(response.status)) {
          emitConnectionState({
            connected: false,
            message: error.message,
            hint: error.hint,
            code: response.status,
          });
        } else {
          reportRequestIssue(error);
        }
      }
      throw error;
    }

    let body: unknown;
    try {
      body = (await response.json()) as unknown;
    } catch {
      if (options.signal?.aborted) {
        throw createRemoteIssue({ kind: "cancelled", recoverable: false });
      }
      const error = createRemoteIssue({
        kind: "invalid-response",
        rawMessage: "The remote server returned an invalid JSON response.",
      });
      // Not the desktop's API answering: in practice a proxy or captive-portal page stood in for it,
      // so this request did not reach the desktop at all.
      if (options.emitConnectionState !== false) {
        emitConnectionState({ connected: false, message: error.message, hint: error.hint, code: response.status });
      }
      throw error;
    }
    if (options.signal?.aborted) {
      throw createRemoteIssue({ kind: "cancelled", recoverable: false });
    }
    if (options.emitConnectionState !== false) emitFetchConnected();
    // Remember the ETag so the next GET of this path can revalidate. Optional
    // chaining guards environments/mocks whose Response omits `headers`.
    const etag = isGet ? (response.headers?.get?.("ETag") ?? null) : null;
    if (etag) etagCache.set(pathname, { etag, body });
    return body;
  }

  async function browseDirectory(initialPath = ""): Promise<string | null> {
    if (!mobileHost || typeof mobileHost.postMessage !== "function" || !shared.selectedProfileId) return null;
    const requestId =
      typeof crypto?.randomUUID === "function"
        ? crypto.randomUUID()
        : `workspace-browse-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const profileId = shared.selectedProfileId;
    const workspaceId = shared.selectedWorkspaceId;
    return new Promise<string | null>((resolve) => {
      let settled = false;
      let timeout = 0;
      const cancel = () => finish(null, false);
      const cleanup = () => {
        window.removeEventListener("strideterm:workspace-browse-result", onResult);
        window.removeEventListener("strideterm:workspace-browse-cancel", onCancel);
        window.clearTimeout(timeout);
        if (shared.cancelActiveBrowse === cancel) shared.cancelActiveBrowse = null;
      };
      const finish = (value: string | null, ok: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        postHost({ type: "workspace-browse-ack", requestId, ok });
        resolve(value);
      };
      const onResult = (event: Event) => {
        const detail = (event as CustomEvent<unknown>).detail;
        if (!detail || typeof detail !== "object") return;
        const candidate = detail as Record<string, unknown>;
        if (
          candidate.requestId !== requestId ||
          candidate.profileId !== profileId ||
          (candidate.workspaceId ?? null) !== workspaceId ||
          shared.selectedProfileId !== profileId ||
          shared.selectedWorkspaceId !== workspaceId ||
          typeof candidate.path !== "string" ||
          !candidate.path.trim() ||
          candidate.path.length > 4096 ||
          candidate.path.includes("\0")
        ) {
          return;
        }
        finish(candidate.path, true);
      };
      const onCancel = (event: Event) => {
        const detail = (event as CustomEvent<unknown>).detail;
        if (!detail || typeof detail !== "object" || (detail as Record<string, unknown>).requestId !== requestId)
          return;
        finish(null, false);
      };
      timeout = window.setTimeout(() => finish(null, false), 10 * 60_000);
      shared.cancelActiveBrowse = cancel;
      window.addEventListener("strideterm:workspace-browse-result", onResult);
      window.addEventListener("strideterm:workspace-browse-cancel", onCancel);
      postHost({
        type: "workspace-browse",
        requestId,
        profileId,
        workspaceId,
        initialPath: String(initialPath || ""),
      });
    });
  }

  function send(message: WsMessage): void {
    const current = shared.ws;
    if (current?.readyState === SOCKET_OPEN) {
      current.send(JSON.stringify(message));
      return;
    }
    pendingWsMessages.push(message);
  }

  return { fetchJson, browseDirectory, send };
}
