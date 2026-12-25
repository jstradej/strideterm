/**
 * Verifies that the remote transport routes profile/workspace/session
 * activations to the correct /api/remote-client/* endpoints.
 */
/**
 * Shared set-up for the `transport*.test.ts` files: the mock WebSocket, transport factory and common hooks.
 */
import { vi, beforeEach, afterEach } from "vitest";
import { createRemoteTransport } from "../../src/transport.js";

export interface MockWebSocketEvent {
  code?: number;
  reason?: string;
  data?: string;
}

export class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  private handlers = new Map<string, Set<(event: MockWebSocketEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  static instances: MockWebSocket[] = [];

  addEventListener(type: string, handler: (event: MockWebSocketEvent) => void) {
    const handlers = this.handlers.get(type) || new Set<(event: MockWebSocketEvent) => void>();
    handlers.add(handler);
    this.handlers.set(type, handlers);
  }

  send(data: string) {
    this.sent.push(data);
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.emit("open", {});
  }

  close(code = 1006, reason = "") {
    this.readyState = MockWebSocket.CLOSED;
    this.emit("close", { code, reason });
  }

  message(payload: unknown) {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  rawMessage(data: string) {
    this.emit("message", { data });
  }

  private emit(type: string, event: MockWebSocketEvent) {
    for (const handler of this.handlers.get(type) || []) handler(event);
  }
}

export const createdRemoteBridges: Array<{ suspend?: () => void }> = [];

export function makeRemoteTransport() {
  const transport = createRemoteTransport();
  const bridge = (window as unknown as { __stridetermRemote?: { suspend?: () => void } }).__stridetermRemote;
  if (bridge) createdRemoteBridges.push(bridge);
  return transport;
}

/** Call once at the top level of every test file of this suite. */
export function registerTransportHooks(): void {
  afterEach(() => {
    // Every transport test shares this module's jsdom window. Keep transports created in every
    // describe from reacting to later tests' mocked visibility/focus events or fake timers.
    for (const bridge of createdRemoteBridges) bridge.suspend?.();
    createdRemoteBridges.length = 0;
  });
}
let originalFetch: typeof globalThis.fetch;
let originalWebSocket: typeof globalThis.WebSocket;
export const capturedUrls: string[] = [];
export const capturedBodies: unknown[] = [];

/** Call first inside the suite of every test file of this suite. */
export function registerTransportSuiteHooks(): void {
  beforeEach(() => {
    capturedUrls.length = 0;
    capturedBodies.length = 0;
    MockWebSocket.instances.length = 0;
    originalFetch = globalThis.fetch;
    originalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrls.push(String(url));
      try {
        capturedBodies.push(JSON.parse(String(init?.body || "{}")));
      } catch {
        capturedBodies.push({});
      }
      return {
        ok: true,
        json: async () => ({}),
      } as Response;
    });
  });

  afterEach(() => {
    // A transport is never disposed: it keeps its visibilitychange/pageshow/focus listeners for the
    // life of the page, and in a test file that is ONE page. So a transport left awake with an open
    // socket answers the events a LATER test dispatches — using that test's fetch mock. That is how
    // one test's 401 became another test's second `session-lost` report, and it made the file's
    // outcome depend on which tests happened to leave a socket open. Suspending is the closest thing
    // to disposal the bridge offers, and it is enough: a suspended transport ignores all three events.
    for (const bridge of createdRemoteBridges) bridge.suspend?.();
    createdRemoteBridges.length = 0;
    delete (window as unknown as Record<string, unknown>).StridetermHost;
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
    vi.useRealTimers();
  });
}
