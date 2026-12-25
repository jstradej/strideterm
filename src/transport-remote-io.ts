import type { PeerDirectoryListing } from "../electron/shared/peers.js";
import { createRemoteClientId } from "./transport-electron.js";

export interface RemoteRequestInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface RemoteResponse {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
  /** The relay answered with its HTML bootstrap page instead of the API (an expired viewer cookie). */
  relayBootstrapRedirect?: boolean;
}

export interface RemoteSocketEventMap {
  open: unknown;
  message: { data: unknown };
  close: { code: number; reason: string };
  error: unknown;
}

export interface RemoteSocket {
  /** WebSocket numbering: 0 connecting, 1 open, 2 closing, 3 closed. */
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener<K extends keyof RemoteSocketEventMap>(
    type: K,
    handler: (event: RemoteSocketEventMap[K]) => void,
  ): void;
}

/** Everything `createRemoteTransport` needs from the environment it runs in. */
export interface RemoteTransportIo {
  /** Sent as `X-Strideterm-Client-Id` and as the socket's `clientId`. */
  clientId: string;
  getToken(): string;
  setToken(token: string): void;
  /** `pathname` includes the query string. A rejection is a network failure; a non-2xx status is a response. */
  request(pathname: string, init: RemoteRequestInit): Promise<RemoteResponse>;
  /** `params` are the socket's query parameters, in the order they are to appear. */
  openSocket(params: Record<string, string>): RemoteSocket;
  reload(): void;
}

export const SOCKET_CONNECTING = 0;

export const SOCKET_OPEN = 1;

export const SOCKET_CLOSING = 2;

export const SOCKET_CLOSED = 3;

export function createWebRemoteIo(): RemoteTransportIo {
  const query = new URLSearchParams(window.location.search);
  let token = query.get("token") || window.sessionStorage.getItem("strideterm-token") || "";
  const clientIdStorageKey = "strideterm-remote-client-id";
  let clientId = window.sessionStorage.getItem(clientIdStorageKey) || "";
  if (!clientId) {
    clientId = createRemoteClientId();
    window.sessionStorage.setItem(clientIdStorageKey, clientId);
  }

  function setToken(nextToken: string): void {
    token = String(nextToken || "").trim();
    if (token) {
      window.sessionStorage.setItem("strideterm-token", token);
      query.set("token", token);
      window.history.replaceState({}, "", `${window.location.pathname}?${query.toString()}`);
      return;
    }

    window.sessionStorage.removeItem("strideterm-token");
    query.delete("token");
    window.history.replaceState({}, "", window.location.pathname);
  }

  if (token) {
    setToken(token);
  }

  function isRelayBootstrapRedirect(response: Response): boolean {
    if (!response.redirected || !response.url) return false;
    try {
      const target = new URL(response.url, window.location.href);
      return target.origin === window.location.origin && target.pathname === "/__relay/bootstrap";
    } catch {
      return false;
    }
  }

  return {
    clientId,
    getToken: () => token,
    setToken,
    async request(pathname, init) {
      // Without a token we fall through to the cookie-based path: the
      // bootstrap redirect set `strideterm_session=…; HttpOnly` and the
      // browser attaches it to every same-origin fetch. The server's
      // `isAuthorized` accepts either, so dropping the Authorization
      // header is correct here. If both are missing the server will
      // 401 and the existing error path surfaces it.
      const headers = token ? { ...init.headers, Authorization: `Bearer ${token}` } : init.headers;
      const response = await fetch(pathname, { ...init, headers });
      return {
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        text: () => response.text(),
        json: () => response.json() as Promise<unknown>,
        relayBootstrapRedirect: isRelayBootstrapRedirect(response),
      };
    },
    openSocket(params) {
      // After the share-URL bootstrap, the token is gone from the URL and a
      // session cookie has taken over (server: SESSION_COOKIE_NAME). The
      // browser attaches that cookie to WS upgrade requests automatically,
      // so dropping the `?token=` segment is enough to keep working without
      // re-emitting the master token. External callers that still hold the
      // token (e.g. API clients) keep the old `?token=` form.
      const wsQuery = new URLSearchParams();
      if (token) wsQuery.set("token", token);
      for (const [key, value] of Object.entries(params)) wsQuery.set(key, value);
      const wsSuffix = wsQuery.toString();
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      return new WebSocket(
        `${protocol}//${window.location.host}/ws${wsSuffix ? `?${wsSuffix}` : ""}`,
      ) as unknown as RemoteSocket;
    },
    reload: () => window.location.reload(),
  };
}

/** The renderer-side view of the IPC the main process exposes for a profile that lives in another instance. */
export interface PeerBridge {
  /** Stable per-window id, already in the format the server accepts for X-Strideterm-Client-Id (/^[a-zA-Z0-9_-]{8,80}$/). */
  clientId: string;
  /** `pathname` includes the query string. A rejection is a network failure; any HTTP status is a resolved reply. */
  http(request: {
    method: string;
    pathname: string;
    headers: Record<string, string>;
    body?: string;
  }): Promise<{ status: number; headers: Record<string, string>; body: string }>;
  /** Opens the one logical socket, replacing any earlier one; events of a replaced socket must not be reported. */
  wsOpen(query: Record<string, string>): void;
  wsSend(data: string): void;
  wsClose(code?: number, reason?: string): void;
  onWsState(
    handler: (state: { state: "open" } | { state: "closed"; code: number; reason: string }) => void,
  ): () => void;
  onWsMessage(handler: (data: string) => void): () => void;
}

export function createPeerRemoteIo(bridge: PeerBridge): RemoteTransportIo {
  interface PeerSocket extends RemoteSocket {
    reportOpen(): void;
    reportClosed(code: number, reason: string): void;
    reportMessage(data: string): void;
  }
  let current: PeerSocket | null = null;
  let subscribed = false;

  function createPeerSocket(): PeerSocket {
    let readyState = SOCKET_CONNECTING;
    const handlers: { [K in keyof RemoteSocketEventMap]: Array<(event: RemoteSocketEventMap[K]) => void> } = {
      open: [],
      message: [],
      close: [],
      error: [],
    };
    const socket: PeerSocket = {
      get readyState() {
        return readyState;
      },
      send(data) {
        if (readyState !== SOCKET_OPEN) throw new Error("WebSocket is not open");
        bridge.wsSend(data);
      },
      close(code, reason) {
        if (readyState === SOCKET_CLOSING || readyState === SOCKET_CLOSED) return;
        readyState = SOCKET_CLOSING;
        if (current === socket) bridge.wsClose(code, reason);
      },
      addEventListener(type, handler) {
        (handlers[type] as Array<typeof handler>).push(handler);
      },
      reportOpen() {
        if (readyState !== SOCKET_CONNECTING) return;
        readyState = SOCKET_OPEN;
        handlers.open.forEach((handler) => handler(undefined));
      },
      reportClosed(code, reason) {
        if (readyState === SOCKET_CLOSED) return;
        readyState = SOCKET_CLOSED;
        if (current === socket) current = null;
        handlers.close.forEach((handler) => handler({ code, reason }));
      },
      reportMessage(data) {
        if (readyState !== SOCKET_OPEN && readyState !== SOCKET_CLOSING) return;
        handlers.message.forEach((handler) => handler({ data }));
      },
    };
    return socket;
  }

  function subscribe(): void {
    if (subscribed) return;
    subscribed = true;
    bridge.onWsState((state) => {
      if (state.state === "open") current?.reportOpen();
      else current?.reportClosed(state.code, state.reason);
    });
    bridge.onWsMessage((data) => current?.reportMessage(data));
  }

  return {
    clientId: bridge.clientId,
    getToken: () => "",
    setToken: () => {},
    async request(pathname, init) {
      const { signal } = init;
      const abortError = () => Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
      if (signal?.aborted) throw abortError();
      const pending = bridge.http({
        method: init.method,
        pathname,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
      });
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<never>((_, reject) => {
        if (!signal) return;
        onAbort = () => reject(abortError());
        signal.addEventListener("abort", onAbort, { once: true });
      });
      aborted.catch(() => {});
      let reply: Awaited<typeof pending>;
      try {
        reply = await Promise.race([pending, aborted]);
      } finally {
        if (onAbort) signal?.removeEventListener("abort", onAbort);
      }
      const headers = new Map(Object.entries(reply.headers).map(([name, value]) => [name.toLowerCase(), value]));
      return {
        status: reply.status,
        ok: reply.status >= 200 && reply.status < 300,
        headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
        text: async () => reply.body,
        json: async () => JSON.parse(reply.body) as unknown,
      };
    },
    openSocket(params) {
      subscribe();
      const socket = createPeerSocket();
      current = socket;
      bridge.wsOpen(params);
      return socket;
    },
    reload: () => window.location.reload(),
  };
}

export function parsePeerDirectoryListing(value: unknown): PeerDirectoryListing {
  const listing = value as Partial<PeerDirectoryListing> | null;
  if (
    !listing ||
    typeof listing.path !== "string" ||
    (listing.parent !== null && typeof listing.parent !== "string") ||
    (listing.separator !== "/" && listing.separator !== "\\") ||
    !Array.isArray(listing.entries) ||
    !listing.entries.every((entry) => typeof entry?.name === "string") ||
    !Array.isArray(listing.roots) ||
    !listing.roots.every((root) => typeof root === "string") ||
    typeof listing.truncated !== "boolean"
  ) {
    throw new Error("The other desktop sent a folder list this version cannot read.");
  }
  return listing as PeerDirectoryListing;
}
