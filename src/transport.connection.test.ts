/**
 * Verifies that the remote transport routes profile/workspace/session
 * activations to the correct /api/remote-client/* endpoints.
 */
import { describe, it, expect, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
import { useAppStore } from "./stores/app.js";
import { useGitUiStore } from "./stores/git-ui.js";
import {
  registerTransportHooks,
  registerTransportSuiteHooks,
  makeRemoteTransport,
  MockWebSocket,
  capturedUrls,
  capturedBodies,
} from "../test/helpers/transport-harness.js";

registerTransportHooks();

function redirectedResponse(body: BodyInit, url: string, init: ResponseInit = {}): Response {
  const response = new Response(body, init);
  Object.defineProperties(response, {
    redirected: { value: true },
    url: { value: url },
  });
  return response;
}

describe("remote transport endpoint routing", () => {
  registerTransportSuiteHooks();

  it("a resume that lands on a live session re-syncs the state it missed", async () => {
    // The other half of the same call: the request is not only a liveness check. A page that was away
    // has stale state and a socket catch-up it cannot be sure arrived, so what comes back is handed
    // to the ordinary state listeners.
    vi.useFakeTimers();
    const states: unknown[] = [];
    const transport = makeRemoteTransport();
    transport.onStateUpdated((payload) => states.push(payload));
    MockWebSocket.instances[0].open();

    const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void }>).__stridetermRemote;
    bridge.suspend();
    const before = states.length;
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ coreRevision: 42 }) }) as Response);

    bridge.resume();
    await vi.advanceTimersByTimeAsync(0);

    expect(states.length).toBe(before + 1);
    expect(states.at(-1)).toEqual({ coreRevision: 42 });
    // And the revision it carried is now the one the NEXT socket asks its catch-up from.
    bridge.suspend();
    bridge.resume();
    expect(MockWebSocket.instances.at(-1)!.url).toContain("rev=42");
  });

  it("recovers a resumed session from transient probe failures without showing them", async () => {
    vi.useFakeTimers();
    globalThis.fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("network waking up"))
      .mockResolvedValueOnce({ ok: false, status: 502, text: async () => "" } as Response)
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ coreRevision: 43 }) } as Response);
    const connections: Array<{ connected: boolean; message?: string }> = [];
    const states: unknown[] = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => connections.push(state));
    transport.onStateUpdated((state) => states.push(state));
    MockWebSocket.instances[0].open();
    const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void }>).__stridetermRemote;
    bridge.suspend();
    const connectionCount = connections.length;

    bridge.resume();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    expect(states.at(-1)).toEqual({ coreRevision: 43 });
    expect(connections.slice(connectionCount).filter((state) => !state.connected)).toEqual([]);
  });

  it.each([
    [403, "not approved"],
    [530, "origin has been unregistered from Argo Tunnel"],
    [502, "origin has been unregistered from Argo Tunnel"],
  ])("does not retry terminal wake probe failure %i", async (status, body) => {
    vi.useFakeTimers();
    globalThis.fetch = vi.fn(async () => ({ ok: false, status, text: async () => body }) as unknown as Response);
    const connections: Array<{ connected: boolean; code?: number }> = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => connections.push(state));
    MockWebSocket.instances[0].open();
    const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void }>).__stridetermRemote;
    bridge.suspend();
    const connectionCount = connections.length;

    bridge.resume();
    await vi.advanceTimersByTimeAsync(0);

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(connections.slice(connectionCount).filter((state) => !state.connected)).toEqual([
      expect.objectContaining({ code: status }),
    ]);
  });

  it("shows one failure after bounded wake recovery is exhausted", async () => {
    vi.useFakeTimers();
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 503, text: async () => "" }) as unknown as Response);
    const connections: Array<{ connected: boolean; code?: number }> = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => connections.push(state));
    MockWebSocket.instances[0].open();
    const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void }>).__stridetermRemote;
    bridge.suspend();
    const connectionCount = connections.length;

    bridge.resume();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    expect(connections.slice(connectionCount).filter((state) => !state.connected)).toEqual([
      expect.objectContaining({ code: 503 }),
    ]);
  });

  it.each(["fetch", "body"] as const)(
    "retries a wake timeout during %s and stops after three finite attempts",
    async (phase) => {
      vi.useFakeTimers();
      globalThis.fetch = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal as AbortSignal;
        const aborts = new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
        if (phase === "fetch") return aborts;
        return Promise.resolve({ ok: false, status: 503, text: () => aborts } as unknown as Response);
      });
      const connections: Array<{ connected: boolean; code?: number }> = [];
      const transport = makeRemoteTransport();
      transport.onConnectionState((state) => connections.push(state));
      MockWebSocket.instances[0].open();
      const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void }>).__stridetermRemote;
      bridge.suspend();
      const connectionCount = connections.length;

      bridge.resume();
      await vi.advanceTimersByTimeAsync(2_499);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(connections.slice(connectionCount).filter((state) => !state.connected)).toEqual([]);
      await vi.advanceTimersByTimeAsync(6_000);

      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      expect(connections.slice(connectionCount).filter((state) => !state.connected)).toHaveLength(1);
    },
  );

  it("drops an old wake result after suspend and a newer resume", async () => {
    vi.useFakeTimers();
    let resolveOldJson!: (body: unknown) => void;
    const oldJson = new Promise<unknown>((resolve) => {
      resolveOldJson = resolve;
    });
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => oldJson } as Response)
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ coreRevision: 45 }) } as Response);
    const states: unknown[] = [];
    const transport = makeRemoteTransport();
    transport.onStateUpdated((state) => states.push(state));
    MockWebSocket.instances[0].open();
    const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void }>).__stridetermRemote;

    bridge.suspend();
    bridge.resume();
    await vi.advanceTimersByTimeAsync(0);
    bridge.suspend();
    bridge.resume();
    await vi.advanceTimersByTimeAsync(0);
    resolveOldJson({ coreRevision: 44 });
    await vi.runAllTimersAsync();

    expect(states).toEqual([{ coreRevision: 45 }]);
  });

  it("ignores a stale 401 whose body completes after a newer resume", async () => {
    vi.useFakeTimers();
    let resolveOldBody!: (body: string) => void;
    const oldBody = new Promise<string>((resolve) => {
      resolveOldBody = resolve;
    });
    const posted: string[] = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(message),
    };
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401, text: () => oldBody } as Response)
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ coreRevision: 46 }) } as Response);
    const states: unknown[] = [];
    const transport = makeRemoteTransport();
    transport.onStateUpdated((state) => states.push(state));
    MockWebSocket.instances[0].open();
    const bridge = (
      window as unknown as Record<
        string,
        { suspend(): void; resume(): void; isSessionLost(): boolean; isSuspended(): boolean }
      >
    ).__stridetermRemote;

    bridge.suspend();
    bridge.resume();
    await vi.advanceTimersByTimeAsync(0);
    bridge.suspend();
    bridge.resume();
    await vi.advanceTimersByTimeAsync(0);
    resolveOldBody("no session");
    await vi.advanceTimersByTimeAsync(30_000);

    expect(states).toEqual([{ coreRevision: 46 }]);
    expect(bridge.isSessionLost()).toBe(false);
    expect(bridge.isSuspended()).toBe(false);
    expect(posted.map((message) => JSON.parse(message)).filter((message) => message.type === "session-lost")).toEqual(
      [],
    );
  });

  it("accepts a live resumed socket as recovery and cancels probe retries", async () => {
    vi.useFakeTimers();
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 503, text: async () => "" }) as unknown as Response);
    const connections: Array<{ connected: boolean; message?: string }> = [];
    const states: unknown[] = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => connections.push(state));
    transport.onStateUpdated((state) => states.push(state));
    const first = MockWebSocket.instances[0];
    first.open();
    first.message({ type: "state:updated", payload: { coreRevision: 46 } });
    transport.subscribeTerminals(["ws1:a"]);
    const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void }>).__stridetermRemote;
    bridge.suspend();
    const connectionCount = connections.length;

    bridge.resume();
    await vi.advanceTimersByTimeAsync(0);
    const resumed = MockWebSocket.instances.at(-1)!;
    expect(resumed.url).toContain("rev=46");
    transport.writeTerminal("ws1:a", "draft");
    transport.submitTerminal("ws1:a", "draft", "ws1");
    resumed.open();
    resumed.message({ type: "state:updated", payload: { coreRevision: 47 } });
    await vi.runAllTimersAsync();

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(connections.slice(connectionCount).filter((state) => !state.connected)).toEqual([]);
    expect(states.at(-1)).toEqual({ coreRevision: 47 });
    expect(resumed.sent.map((message) => JSON.parse(message))).toEqual(
      expect.arrayContaining([
        { type: "terminal:subscribe", sessionIds: ["ws1:a"] },
        { type: "terminal:input", sessionId: "ws1:a", data: "draft" },
        { type: "terminal:submit", sessionId: "ws1:a", text: "draft", originWorkspaceId: "ws1" },
      ]),
    );
  });

  it("a resume asks for the state once, not once per foreground event", async () => {
    // A foreground fires visibilitychange, pageshow and focus within milliseconds of the host's
    // resume(), and `probeAfterResume` answers each of them with the same /api/state the resume
    // itself sends. The 2s throttle is what collapses those into one — and a resume has to claim
    // that window, or every return from the background costs two identical requests on a phone's
    // mobile data.
    vi.useFakeTimers();
    const transport = makeRemoteTransport();
    transport.onStateUpdated(() => {});
    MockWebSocket.instances[0].open();

    const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void }>).__stridetermRemote;
    bridge.suspend();
    const before = capturedUrls.filter((u) => u.includes("/api/state")).length;

    bridge.resume();
    // The resumed socket reaches OPEN, which is what makes the probe take its fetch path rather than
    // its reconnect path — the ordering a real foreground produces.
    MockWebSocket.instances.at(-1)!.open();
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(100);

    expect(capturedUrls.filter((u) => u.includes("/api/state")).length).toBe(before + 1);
  });

  it("a 401 ends the session once: the transport goes quiet and the native host is told", async () => {
    // THE BUG THIS CLOSES. A phone returning from the background re-bootstraps, which takes a
    // control-plane round trip or two. Meanwhile the OLD page still had a cookie the host had just
    // cleared, and it kept polling: /api/state, /api/attention/sync, a reconnecting socket. Every one
    // came back 401, every 401 reached the host as an HTTP error, and the host tore down the
    // re-bootstrap that was in flight. Six tickets were minted for one open; one was ever redeemed.
    vi.useFakeTimers();
    const posted: string[] = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(message),
    };
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 401, text: async () => "" }) as Response);

    const connections: { connected: boolean; reconnecting?: boolean; message?: string }[] = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((payload) => connections.push(payload));
    MockWebSocket.instances[0].open();

    await expect(transport.getState()).rejects.toThrow();

    const bridge = (
      window as unknown as Record<string, { resume(): void; isSuspended(): boolean; isSessionLost(): boolean }>
    ).__stridetermRemote;
    expect(bridge.isSessionLost()).toBe(true);
    // Quiet: socket closed, and no reconnect however long we wait or however many resume probes fire.
    expect(bridge.isSuspended()).toBe(true);
    const socketsAfter401 = MockWebSocket.instances.length;
    await vi.advanceTimersByTimeAsync(60_000);
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(MockWebSocket.instances.length).toBe(socketsAfter401);

    // Nor does pull-to-refresh punch through. That gesture is what a person does at a screen that
    // has gone quiet, and after a 401 that is every screen — so it is the one path most likely to
    // reopen the storm by hand.
    await transport.refresh!();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(MockWebSocket.instances.length).toBe(socketsAfter401);

    // The host hears it exactly once, however many requests were already in flight.
    await expect(transport.getState()).rejects.toThrow();
    expect(posted.map((message) => JSON.parse(message)).filter((message) => message.type === "session-lost")).toEqual([
      { type: "session-lost", reason: "unauthorized" },
    ]);

    // And the banner says the session ended rather than "reconnecting" — the page is not coming back
    // on its own, the host is what brings it back, and with a host listening the banner may say so.
    const ended = connections.at(-1)!;
    expect(ended.connected).toBe(false);
    expect(ended.reconnecting).toBe(false);
    expect(ended.message).toMatch(/session ended/i);
    expect(ended.message).toMatch(/from the app/i);

    // A host that re-bootstraps onto this same document resumes it, and that un-latches the verdict.
    bridge.resume();
    expect(bridge.isSessionLost()).toBe(false);
    expect(MockWebSocket.instances.length).toBe(socketsAfter401 + 1);
    delete (window as unknown as Record<string, unknown>).StridetermHost;
  });

  it("a wake probe redirected to the same-origin relay bootstrap reports the session lost", async () => {
    vi.useFakeTimers();
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    globalThis.fetch = vi.fn(async () =>
      redirectedResponse(
        "<!doctype html><title>Relay bootstrap</title>",
        `${window.location.origin}/__relay/bootstrap`,
        {
          status: 200,
          headers: { "Content-Type": "text/html" },
        },
      ),
    );
    const transport = makeRemoteTransport();
    transport.onConnectionState(() => {});
    MockWebSocket.instances[0].open();
    const bridge = (
      window as unknown as Record<
        string,
        { suspend(): void; resume(): void; isSessionLost(): boolean; isSuspended(): boolean }
      >
    ).__stridetermRemote;

    bridge.suspend();
    bridge.resume();
    await vi.advanceTimersByTimeAsync(0);

    expect(bridge.isSessionLost()).toBe(true);
    expect(bridge.isSuspended()).toBe(true);
    expect(
      postMessage.mock.calls
        .map(([message]) => JSON.parse(message as string))
        .filter(({ type }) => type === "session-lost"),
    ).toEqual([{ type: "session-lost", reason: "unauthorized" }]);
  });

  it("a Jira failure on any route throws the typed jiraError and never reports the session lost", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const body = JSON.stringify({
      error: "Jira rejected this connection. Sign in again.",
      jiraError: { code: "auth-expired", retryAfterMs: 1500 },
    });
    // 424 is what the server answers; a 401 carrying the same body must not end the session either.
    for (const status of [424, 401]) {
      globalThis.fetch = vi.fn(async () => ({ ok: false, status, text: async () => body }) as Response);
      const transport = makeRemoteTransport();
      const error = await transport.startTask!({ workspaceId: "ws-1" }).then(
        () => undefined,
        (cause: unknown) => cause as Error & { jiraError?: { code: string; retryAfterMs?: number } },
      );
      expect(error?.message).toBe("Jira rejected this connection. Sign in again.");
      expect(error?.jiraError).toEqual({ code: "auth-expired", retryAfterMs: 1500 });
    }
    expect(
      postMessage.mock.calls
        .map(([message]) => JSON.parse(message as string))
        .filter(({ type }) => type === "session-lost"),
    ).toEqual([]);
  });

  it("a burst of relay bootstrap redirects reports the session lost exactly once", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    globalThis.fetch = vi.fn(async () =>
      redirectedResponse("<html>expired</html>", `${window.location.origin}/__relay/bootstrap?return=%2Fapi%2Fstate`, {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );
    const transport = makeRemoteTransport();

    await Promise.allSettled([transport.getState(), transport.getState(), transport.getState()]);

    expect(
      postMessage.mock.calls
        .map(([message]) => JSON.parse(message as string))
        .filter(({ type }) => type === "session-lost"),
    ).toEqual([{ type: "session-lost", reason: "unauthorized" }]);
  });

  it("does not report an unrelated redirected HTML response as connected or session loss", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    globalThis.fetch = vi.fn(async () =>
      redirectedResponse("<!doctype html><title>Proxy page</title>", "https://login.example.test/sign-in", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );
    const connections: Array<{ connected: boolean }> = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => connections.push(state));
    const before = connections.length;

    await expect(transport.getState()).rejects.toThrow(/invalid JSON response/i);

    expect(connections.slice(before)).toEqual([expect.objectContaining({ connected: false })]);
    expect(
      postMessage.mock.calls
        .map(([message]) => JSON.parse(message as string))
        .filter(({ type }) => type === "session-lost"),
    ).toEqual([]);
  });

  it("with no native host the banner asks the person to reload, and promises no app", async () => {
    // The same 401, in a browser tab opened from a share URL. Nothing is going to re-bootstrap this
    // page: the reader IS the recovery mechanism, so a banner saying the app is reopening it would be
    // a promise with nobody behind it.
    expect((window as unknown as Record<string, unknown>).StridetermHost).toBeUndefined();
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 401, text: async () => "" }) as Response);

    const connections: { connected: boolean; message?: string }[] = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((payload) => connections.push(payload));
    MockWebSocket.instances[0].open();

    await expect(transport.getState()).rejects.toThrow();

    // Quiet all the same — the protection of the desktop does not depend on anyone listening.
    const bridge = (window as unknown as Record<string, { isSessionLost(): boolean; isSuspended(): boolean }>)
      .__stridetermRemote;
    expect(bridge.isSessionLost()).toBe(true);
    expect(bridge.isSuspended()).toBe(true);

    const ended = connections.at(-1)!;
    expect(ended.message).toMatch(/session ended/i);
    expect(ended.message).toMatch(/reload/i);
    expect(ended.message).not.toMatch(/from the app/i);
  });

  it("a close that arrives while suspended does not start a reconnect loop", async () => {
    // The ordering that actually happens on a phone: the socket is closing when the host suspends,
    // and the close event lands afterwards. Before the suspend flag existed, that close scheduled a
    // reconnect and the transport came back up behind a screen nobody was looking at.
    vi.useFakeTimers();
    const transport = makeRemoteTransport();
    transport.onConnectionState(() => undefined);
    const first = MockWebSocket.instances[0];
    first.open();

    const bridge = (window as unknown as Record<string, { suspend(): void; isSuspended(): boolean }>)
      .__stridetermRemote;
    bridge.suspend();
    const socketsAfterSuspend = MockWebSocket.instances.length;
    // The late close, delivered on the socket the suspend already abandoned.
    first.close(1006, "network went away");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(MockWebSocket.instances.length).toBe(socketsAfterSuspend);
  });

  it("reconnect resync is single-path: WS ?rev= catch-up, never a duplicate /api/state fetch", async () => {
    vi.useFakeTimers();
    const states: unknown[] = [];
    const connections: unknown[] = [];
    const transport = makeRemoteTransport();
    transport.onStateUpdated((payload) => states.push(payload));
    transport.onConnectionState((payload) => connections.push(payload));

    // First connect + a bootstrap revision handed over the WS (records rev=5).
    const first = MockWebSocket.instances[0];
    first.open();
    first.message({ type: "state:updated", payload: { coreRevision: 5 } });
    expect(states).toHaveLength(1);

    // Drop the socket → schedule a reconnect.
    first.close(1006);
    expect(connections).toContainEqual(expect.objectContaining({ connected: false, reconnecting: true, attempt: 1 }));

    vi.advanceTimersByTime(500);
    const second = MockWebSocket.instances[1];
    // The reconnect URL carries our last known revision — this is the ONE channel
    // the server uses to decide whether we still need a catch-up core.
    expect(second.url).toContain("rev=5");
    second.open();
    // Let any (unwanted) async HTTP settle.
    for (let i = 0; i < 5; i += 1) {
      await Promise.resolve();
    }

    expect(connections).toContainEqual(expect.objectContaining({ connected: true, reconnected: true }));
    // Single-path: the reconnect must NOT ALSO fetch state over HTTP. The old
    // behaviour issued GET /api/state on every reconnect, so a stale reconnect
    // transferred the core twice (WS catch-up + HTTP). That path is gone.
    expect(capturedUrls).not.toContain("/api/state");
    // The server pushes exactly one catch-up core over the WS — that single body
    // is the only state transfer on resync.
    second.message({ type: "state:updated", payload: { coreRevision: 6 } });
    expect(states).toHaveLength(2);
  });

  it.each([
    ["fetch", "/api/git/fetch", "gitFetch", "git.fetch"],
    ["pull", "/api/git/pull", "gitPull", "git.pull"],
    ["push", "/api/git/push", "gitPush", "git.push"],
  ] as const)(
    "resolves a pending Git %s from its scoped result after reconnect and profile switching",
    async (action, endpoint, storeMethod, operationKind) => {
      vi.useFakeTimers();
      setActivePinia(createPinia());
      const workspace = (id: string, profileId: string) => ({
        id,
        name: id,
        profileId,
        kind: "terminal",
        cwd: "/repo",
        gitRoots: ["/repo"],
        activePanelId: `${id}:panel`,
        panels: [{ id: `${id}:panel`, title: "Terminal", command: "" }],
      });
      const payload = (profileId: string, workspaceId: string, coreRevision: number, lastResults: unknown[] = []) => {
        const activeWorkspace = workspace(workspaceId, profileId);
        return {
          coreRevision,
          meta: { appVersion: "test", platform: "test", repositoryUrl: "", versionCheck: {}, recoveryCandidates: [] },
          appState: {
            activeWorkspaceId: workspaceId,
            profiles: [
              { id: "p1", name: "Profile 1", color: "#fff", workspaceIds: ["ws1"] },
              { id: "p2", name: "Profile 2", color: "#fff", workspaceIds: ["ws2"] },
            ],
            workspaces: [workspace("ws1", "p1"), workspace("ws2", "p2")],
            windowSlots: [],
            settings: {},
            tabTemplates: [],
            ssh: { hosts: [], keys: [], certificates: [], knownHosts: {}, settings: {} },
          },
          remoteClient: { id: "remote-test", profileId, activeWorkspaceId: workspaceId, activeSessionId: "" },
          workspace: { workspace: activeWorkspace, project: activeWorkspace, sessions: [] },
          git: { workspaces: {}, activeWorkspace: null, connections: [] },
          attention: { sessions: {}, alerts: [] },
          operations: { running: [], lastResults },
        };
      };
      const initial = payload("p1", "ws1", 9);
      const outcome = {
        operationId: `op-${action}-profile-switch`,
        kind: operationKind,
        profileId: "p1",
        workspaceId: "ws1",
        rootPath: "/repo",
        finishedAt: new Date().toISOString(),
        error: { code: "git_operation_failed", message: `${action} failed while disconnected.` },
      };
      const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
      globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const pathname = String(url);
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        requests.push({ url: pathname, body });
        const responseBody =
          pathname === endpoint
            ? { started: true, operationId: `op-${action}-profile-switch` }
            : pathname === "/api/remote-client/profile/activate" && body.profileId === "p2"
              ? payload("p2", "ws2", 10)
              : pathname === "/api/remote-client/profile/activate"
                ? payload("p1", "ws1", 11, [outcome])
                : pathname === "/api/state"
                  ? initial
                  : {};
        return { ok: true, json: async () => responseBody } as Response;
      });

      const transport = makeRemoteTransport();
      const appStore = useAppStore();
      const gitUi = useGitUiStore();
      appStore.init(transport);
      gitUi.init(transport);
      const first = MockWebSocket.instances[0];
      first.open();
      first.message({ type: "state:updated", payload: initial });
      await vi.waitFor(() => expect(appStore.myActiveProfileId).toBe("p1"));
      gitUi.setActiveRoot("ws1", "/repo");
      gitUi.setStagedCommitMessage("ws1", "/repo", "Keep the staged commit draft after reconnect.");

      let settled = false;
      const pending = gitUi[storeMethod]("ws1").finally(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(requests.map((request) => request.url)).toContain(endpoint));
      await vi.waitFor(() => expect(gitUi.get("ws1").busyAction).toBe(action));

      first.close(1006);
      await vi.advanceTimersByTimeAsync(500);
      const second = MockWebSocket.instances[1];
      second.open();
      await appStore.activateProfile("p2");
      await nextTick();

      expect(appStore.myActiveProfileId).toBe("p2");
      expect(settled).toBe(false);
      expect(gitUi.get("ws1").busyAction).toBe(action);

      await appStore.activateProfile("p1");
      await pending;
      expect(appStore.myActiveProfileId).toBe("p1");
      expect(gitUi.get("ws1").busyAction).toBe("");
      expect(gitUi.get("ws1").lastResult).toMatchObject({
        ok: false,
        summary: `${action} failed while disconnected.`,
      });
      expect(gitUi.getStagedCommitMessage("ws1", "/repo")).toBe("Keep the staged commit draft after reconnect.");
      expect(requests.filter((request) => request.url === endpoint)).toHaveLength(1);
      expect(requests.find((request) => request.url === endpoint)?.body).toEqual(
        expect.objectContaining({ workspaceId: "ws1", rootPath: "/repo", idempotencyKey: expect.any(String) }),
      );
    },
  );

  it("stops a WebSocket handshake that stays CONNECTING instead of leaving the reconnect banner forever", async () => {
    vi.useFakeTimers();
    const connections: Array<{ connected: boolean; reconnecting?: boolean; attempt?: number }> = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => connections.push(state));
    const first = MockWebSocket.instances[0];
    first.open();

    first.close(1006);
    await vi.advanceTimersByTimeAsync(500);
    expect(MockWebSocket.instances.at(-1)!.readyState).toBe(MockWebSocket.CONNECTING);

    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(MockWebSocket.instances.at(-1)!.readyState).toBe(MockWebSocket.CONNECTING);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(MockWebSocket.instances.at(-1)!.readyState).toBe(MockWebSocket.CONNECTING);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(connections.at(-1)).toEqual(expect.objectContaining({ connected: false, reconnecting: false, attempt: 3 }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("puts a deadline on the initial WebSocket handshake too", async () => {
    vi.useFakeTimers();
    const connections: Array<{ connected: boolean; reconnecting?: boolean; attempt?: number }> = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => connections.push(state));

    await vi.advanceTimersByTimeAsync(10_000);

    expect(MockWebSocket.instances[0].readyState).toBe(MockWebSocket.CLOSED);
    expect(connections.at(-1)).toEqual(expect.objectContaining({ connected: false, reconnecting: true, attempt: 1 }));
  });

  it("counts handshake timeouts separately from ordinary close retries", async () => {
    vi.useFakeTimers();
    const connections: Array<{ connected: boolean; reconnecting?: boolean; attempt?: number }> = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => connections.push(state));
    MockWebSocket.instances[0].open();

    MockWebSocket.instances[0].close(1006);
    await vi.advanceTimersByTimeAsync(500);
    MockWebSocket.instances.at(-1)!.close(1006);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(connections.at(-1)).toEqual(expect.objectContaining({ connected: false, reconnecting: true }));
    expect(MockWebSocket.instances.at(-1)!.readyState).toBe(MockWebSocket.CLOSED);
  });

  describe("a WebSocket the server keeps refusing", () => {
    function startTransport() {
      vi.useFakeTimers();
      const posted: string[] = [];
      (window as unknown as Record<string, unknown>).StridetermHost = {
        postMessage: (message: string) => posted.push(message),
      };
      const connections: Array<{ connected: boolean; reconnecting?: boolean; attempt?: number; message?: string }> = [];
      const transport = makeRemoteTransport();
      transport.onConnectionState((state) => connections.push(state));
      const sessionLost = () =>
        posted.map((message) => JSON.parse(message)).filter((message) => message.type === "session-lost");
      return { connections, sessionLost };
    }

    it("stops after three open-then-close('unauthorized') cycles and reports the session as lost", async () => {
      // Behind the phone's e2e proxy every upgrade is accepted locally and closed afterwards, so the
      // page sees OPEN then CLOSE(1011, "unauthorized") forever.
      const { connections, sessionLost } = startTransport();
      const bridge = (window as unknown as Record<string, { isSessionLost(): boolean }>).__stridetermRemote;

      for (let i = 0; i < 3; i += 1) {
        const socket = MockWebSocket.instances.at(-1)!;
        socket.open();
        socket.close(1011, "unauthorized");
        if (i < 2) {
          expect(bridge.isSessionLost()).toBe(false);
          await vi.advanceTimersByTimeAsync(10_000);
        }
      }

      expect(bridge.isSessionLost()).toBe(true);
      expect(sessionLost()).toEqual([{ type: "session-lost", reason: "unauthorized" }]);
      expect(connections.at(-1)).toEqual(expect.objectContaining({ connected: false, reconnecting: false }));
      const sockets = MockWebSocket.instances.length;
      expect(sockets).toBe(3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(MockWebSocket.instances.length).toBe(sockets);
    });

    it("treats a server-initiated 1008 close as the session ending, immediately", async () => {
      const { sessionLost } = startTransport();
      const socket = MockWebSocket.instances[0];
      socket.open();
      socket.close(1008, "session expired");

      expect(sessionLost()).toEqual([{ type: "session-lost", reason: "expired" }]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(MockWebSocket.instances.length).toBe(1);
    });

    it("does not count unauthorized closes that were separated by a healthy connection", async () => {
      const { sessionLost } = startTransport();
      for (let i = 0; i < 2; i += 1) {
        const socket = MockWebSocket.instances.at(-1)!;
        socket.open();
        socket.close(1011, "unauthorized");
        await vi.advanceTimersByTimeAsync(10_000);
      }
      const healthy = MockWebSocket.instances.at(-1)!;
      healthy.open();
      healthy.message({ type: "state:updated", payload: { coreRevision: 1 } });
      healthy.close(1006);
      await vi.advanceTimersByTimeAsync(10_000);
      const next = MockWebSocket.instances.at(-1)!;
      next.open();
      next.close(1011, "unauthorized");

      expect(sessionLost()).toEqual([]);
    });

    it("grows the backoff across open-then-immediate-close cycles instead of resetting it on every open", async () => {
      const { connections } = startTransport();
      const delays: number[] = [];
      for (let i = 0; i < 4; i += 1) {
        const socket = MockWebSocket.instances.at(-1)!;
        socket.open();
        socket.close(1006);
        const state = connections.at(-1)! as { reconnectAt?: number; attempt?: number };
        expect(state.attempt).toBe(i + 1);
        delays.push(Number(state.reconnectAt) - Date.now());
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(delays).toEqual([500, 1_000, 2_000, 4_000]);
    });

    it("resets the backoff once the connection proved healthy", async () => {
      const { connections } = startTransport();
      for (let i = 0; i < 2; i += 1) {
        const socket = MockWebSocket.instances.at(-1)!;
        socket.open();
        socket.close(1006);
        await vi.advanceTimersByTimeAsync(10_000);
      }
      // Stays up past the stability window with no message at all.
      const stable = MockWebSocket.instances.at(-1)!;
      stable.open();
      await vi.advanceTimersByTimeAsync(5_000);
      stable.close(1006);
      expect(connections.at(-1)).toEqual(expect.objectContaining({ reconnecting: true, attempt: 1 }));
    });

    it("still reconnects after an ordinary 1006 drop, however many times", async () => {
      const { connections, sessionLost } = startTransport();
      for (let i = 0; i < 6; i += 1) {
        const socket = MockWebSocket.instances.at(-1)!;
        socket.open();
        socket.close(1006);
        expect(connections.at(-1)).toEqual(expect.objectContaining({ connected: false, reconnecting: true }));
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(MockWebSocket.instances.length).toBe(7);
      expect(sessionLost()).toEqual([]);
    });
  });

  it("reports deduplicated redacted connection-state diagnostics to the native host", () => {
    const posted: string[] = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(message),
    };
    makeRemoteTransport();
    const socket = MockWebSocket.instances[0];

    socket.open();
    socket.open();
    socket.close(1006, "secret reason must not cross the host boundary");

    expect(posted.map((message) => JSON.parse(message))).toEqual([
      { type: "bridge-ready", terminalReadyProtocol: 1, dashboardBack: true },
      { type: "connection-state", connected: true, reconnecting: false, connectionGeneration: 1 },
      {
        type: "connection-state",
        connected: false,
        reconnecting: true,
        connectionGeneration: 1,
        attempt: 1,
        code: 1006,
      },
    ]);
  });

  it("increments connectionGeneration on every reconnect socket attempt", async () => {
    vi.useFakeTimers();
    const posted: Array<Record<string, unknown>> = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(JSON.parse(message)),
    };
    makeRemoteTransport();
    MockWebSocket.instances[0].open();
    MockWebSocket.instances[0].close(1006);
    await vi.advanceTimersByTimeAsync(500);
    expect(MockWebSocket.instances).toHaveLength(2);
    MockWebSocket.instances[1].open();
    const generations = posted
      .filter((message) => message.type === "connection-state" && message.connected === true)
      .map((message) => message.connectionGeneration);
    expect(generations).toEqual([1, 2]);
  });

  it("retries terminal readiness until the renderer listener is ready, then validates the target", async () => {
    vi.useFakeTimers();
    const posted: Array<Record<string, unknown>> = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(JSON.parse(message)),
    };
    makeRemoteTransport();
    const socket = MockWebSocket.instances[0];
    socket.open();
    socket.message({
      type: "state:updated",
      payload: {
        remoteClient: {
          id: "client-1",
          profileId: "p1",
          activeWorkspaceId: "ws1",
          activeSessionId: "ws1:panel1",
          workspaceGrid: null,
        },
        appState: { workspaces: [{ id: "ws1", panels: [{ id: "panel1" }] }] },
      },
    });
    const request = (window as unknown as { __stridetermRemote: { requestTerminalReady(value: unknown): void } })
      .__stridetermRemote.requestTerminalReady;
    let dispatched = false;
    const readyRequestListener = vi.fn();
    const onReadyRequest = (event: Event) => {
      const detail = (event as CustomEvent<{ respond: (ready: boolean, kind: string) => void }>).detail;
      dispatched = true;
      readyRequestListener();
      detail.respond(true, "terminal");
    };
    request({
      requestId: 11,
      documentEpoch: 3,
      openAttempt: 2,
      target: { profileId: "p1", workspaceId: "ws1", panelId: "panel1" },
      connectionGeneration: 1,
    });
    expect(dispatched).toBe(false);
    expect(posted.some((message) => message.type === "terminal-ready")).toBe(false);
    window.addEventListener("strideterm:remote-terminal-ready-request", onReadyRequest, { once: true });
    await vi.advanceTimersByTimeAsync(300);
    expect(dispatched).toBe(true);
    expect(readyRequestListener).toHaveBeenCalledTimes(1);
    expect(posted.at(-1)).toEqual({
      type: "terminal-ready",
      requestId: 11,
      documentEpoch: 3,
      openAttempt: 2,
      target: { profileId: "p1", workspaceId: "ws1", panelId: "panel1" },
      connectionGeneration: 1,
      ready: true,
      viewKind: "terminal",
    });
    request({
      requestId: 12,
      documentEpoch: 3,
      openAttempt: 2,
      target: { profileId: "other", workspaceId: "ws1", panelId: "panel1" },
      connectionGeneration: 1,
    });
    expect(posted.at(-1)).toMatchObject({ type: "terminal-ready", requestId: 12, ready: false });
  });

  it("reports a bounded terminal readiness timeout once with safe metadata", async () => {
    vi.useFakeTimers();
    const posted: Array<Record<string, unknown>> = [];
    const logRenderer = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(JSON.parse(message)),
    };
    (window as unknown as Record<string, unknown>).strideterm = { logRenderer };
    makeRemoteTransport();
    const socket = MockWebSocket.instances[0];
    socket.open();
    socket.message({
      type: "state:updated",
      payload: {
        remoteClient: {
          id: "client-1",
          profileId: "p1",
          activeWorkspaceId: "ws1",
          activeSessionId: "ws1:panel1",
          workspaceGrid: null,
        },
        appState: { workspaces: [{ id: "ws1", panels: [{ id: "panel1" }] }] },
      },
    });
    const request = (window as unknown as { __stridetermRemote: { requestTerminalReady(value: unknown): void } })
      .__stridetermRemote.requestTerminalReady;
    request({
      requestId: 21,
      documentEpoch: 3,
      openAttempt: 2,
      target: { profileId: "p1", workspaceId: "ws1", panelId: "panel1" },
      connectionGeneration: 1,
    });

    await vi.advanceTimersByTimeAsync(25_000);

    expect(posted.filter((message) => message.type === "terminal-ready" && message.requestId === 21)).toEqual([
      expect.objectContaining({ ready: false, viewKind: "empty-state", reason: "timeout" }),
    ]);
    expect(logRenderer).toHaveBeenCalledTimes(1);
    expect(logRenderer).toHaveBeenCalledWith("warn", "remote terminal readiness timed out", {
      requestId: 21,
      connectionGeneration: 1,
      attempts: 83,
      reason: "timeout",
    });
  });

  it.each(["target-change", "disconnect"] as const)("invalidates pending readiness on %s", (invalidation) => {
    vi.useFakeTimers();
    const posted: Array<Record<string, unknown>> = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(JSON.parse(message)),
    };
    makeRemoteTransport();
    const socket = MockWebSocket.instances[0];
    socket.open();
    socket.message({
      type: "state:updated",
      payload: {
        remoteClient: {
          id: "client-1",
          profileId: "p1",
          activeWorkspaceId: "ws1",
          activeSessionId: "ws1:panel1",
          workspaceGrid: null,
        },
        appState: { workspaces: [{ id: "ws1", panels: [{ id: "panel1" }] }] },
      },
    });
    const request = (window as unknown as { __stridetermRemote: { requestTerminalReady(value: unknown): void } })
      .__stridetermRemote.requestTerminalReady;
    request({
      requestId: 22,
      documentEpoch: 3,
      openAttempt: 2,
      target: { profileId: "p1", workspaceId: "ws1", panelId: "panel1" },
      connectionGeneration: 1,
    });

    if (invalidation === "target-change") {
      socket.message({
        type: "state:updated",
        payload: {
          remoteClient: {
            id: "client-1",
            profileId: "p1",
            activeWorkspaceId: "ws1",
            activeSessionId: "ws1:panel2",
            workspaceGrid: null,
          },
          appState: { workspaces: [{ id: "ws1", panels: [{ id: "panel1" }, { id: "panel2" }] }] },
        },
      });
    } else {
      socket.close(1006);
    }

    expect(posted.filter((message) => message.type === "terminal-ready" && message.requestId === 22)).toEqual([
      expect.objectContaining({ ready: false, viewKind: "empty-state" }),
    ]);
    return vi.advanceTimersByTimeAsync(300).then(() => {
      expect(posted.filter((message) => message.type === "terminal-ready" && message.requestId === 22)).toHaveLength(1);
    });
  });

  it("invalidates the old request before rejecting a same-ID replacement", async () => {
    vi.useFakeTimers();
    const posted: Array<Record<string, unknown>> = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(JSON.parse(message)),
    };
    makeRemoteTransport();
    const socket = MockWebSocket.instances[0];
    socket.open();
    socket.message({
      type: "state:updated",
      payload: {
        remoteClient: {
          id: "client-1",
          profileId: "p1",
          activeWorkspaceId: "ws1",
          activeSessionId: "ws1:panel1",
          workspaceGrid: null,
        },
        appState: { workspaces: [{ id: "ws1", panels: [{ id: "panel1" }] }] },
      },
    });
    const request = (window as unknown as { __stridetermRemote: { requestTerminalReady(value: unknown): void } })
      .__stridetermRemote.requestTerminalReady;
    let respondToOld: ((ready: boolean, kind: string) => void) | undefined;
    window.addEventListener(
      "strideterm:remote-terminal-ready-request",
      (event) => {
        respondToOld = (event as CustomEvent<{ respond: (ready: boolean, kind: string) => void }>).detail.respond;
      },
      { once: true },
    );
    const original = {
      requestId: 20,
      documentEpoch: 3,
      openAttempt: 2,
      target: { profileId: "p1", workspaceId: "ws1", panelId: "panel1" },
      connectionGeneration: 1,
    };
    request(original);
    request({ ...original, target: { ...original.target, profileId: "other" } });
    expect(posted.at(-1)).toMatchObject({ type: "terminal-ready", requestId: 20, ready: false });

    respondToOld?.(true, "terminal");
    await vi.advanceTimersByTimeAsync(300);
    expect(
      posted.filter((message) => message.type === "terminal-ready" && message.requestId === 20 && message.ready),
    ).toHaveLength(0);
  });

  // `remoteClient` exactly as composePayload (electron/backend/remote-client-registry.ts) sends it: no
  // activeViewId, and activeSessionId is the server's record — "" after a workspace switch, and still
  // the closed panel's id after that tab is closed.
  function serverState(activeSessionId: string, panelIds: string[]) {
    return {
      remoteClient: { id: "client-1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId, workspaceGrid: null },
      appState: { workspaces: [{ id: "ws1", profileId: "p1", panels: panelIds.map((id) => ({ id })) }] },
    };
  }

  it.each([
    ["a workspace switch cleared the server's session", ""],
    ["the server still names a closed panel", "ws1:closed"],
  ])("tells the host no panel is selected when %s", (_case, activeSessionId) => {
    const posted: Array<Record<string, unknown>> = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(JSON.parse(message)),
    };
    makeRemoteTransport();
    const socket = MockWebSocket.instances[0];
    socket.open();
    socket.message({ type: "state:updated", payload: serverState(activeSessionId, ["panel1", "panel2"]) });
    expect(posted.filter((message) => message.type === "selection-changed").at(-1)).toEqual({
      type: "selection-changed",
      profileId: "p1",
      workspaceId: "ws1",
    });
  });

  it("tells the host the socket opened after refusing readiness while it was still connecting", async () => {
    vi.useFakeTimers();
    const posted: Array<Record<string, unknown>> = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(JSON.parse(message)),
    };
    globalThis.fetch = vi.fn(
      async () => ({ ok: true, json: async () => serverState("ws1:panel1", ["panel1"]) }) as Response,
    );
    const transport = makeRemoteTransport();
    const socket = MockWebSocket.instances[0];
    const connectedReports = () =>
      posted.filter((message) => message.type === "connection-state" && message.connected === true);
    // The HTTP bootstrap answers before the socket opens: the host hears "connected" for this generation.
    await transport.getState();
    expect(connectedReports()).toHaveLength(1);
    const request = (window as unknown as { __stridetermRemote: { requestTerminalReady(value: unknown): void } })
      .__stridetermRemote.requestTerminalReady;
    const challenge = {
      requestId: 31,
      documentEpoch: 1,
      openAttempt: 1,
      target: { profileId: "p1", workspaceId: "ws1", panelId: "panel1" },
      connectionGeneration: 1,
    };
    request(challenge);
    expect(posted.at(-1)).toMatchObject({ type: "terminal-ready", requestId: 31, ready: false });

    socket.open();
    // Without a second report the host never asks again: the refusal above stays the last word.
    expect(connectedReports()).toHaveLength(2);
    window.addEventListener(
      "strideterm:remote-terminal-ready-request",
      (event) =>
        (event as CustomEvent<{ respond: (ready: boolean, kind: string) => void }>).detail.respond(true, "terminal"),
      { once: true },
    );
    request({ ...challenge, requestId: 32 });
    expect(posted.at(-1)).toMatchObject({ type: "terminal-ready", requestId: 32, ready: true, viewKind: "terminal" });
  });

  it("sends state:sync with the bootstrap revision on first-connect open (closes the [bootstrap, open] window)", async () => {
    // The first WS is created synchronously at construction, before any bootstrap
    // — so its URL carries NO ?rev=. Bootstrap then records a revision; on the
    // first socket's open the client hands that revision off via state:sync so
    // the server catches it up on anything that changed in between.
    globalThis.fetch = vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          json: async () => ({ coreRevision: 7 }),
          headers: { get: () => null },
        }) as unknown as Response,
    ) as unknown as typeof fetch;

    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    // First socket URL was frozen before the revision existed → no ?rev=.
    expect(first.url).not.toContain("rev=");

    await transport.getState(); // records lastCoreRevision = 7 (socket still CONNECTING)
    // Nothing sent yet — the socket isn't open.
    expect(first.sent.map((r) => JSON.parse(r)).some((m) => m.type === "state:sync")).toBe(false);

    first.open();
    const sync = first.sent.map((r) => JSON.parse(r)).find((m) => m.type === "state:sync");
    expect(sync).toEqual({ type: "state:sync", rev: 7 });
  });

  it("revalidates GETs with If-None-Match and reuses the cached body on 304", async () => {
    let call = 0;
    const sentIfNoneMatch: (string | null)[] = [];
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers || {}) as Record<string, string>;
      sentIfNoneMatch.push(headers["If-None-Match"] ?? null);
      call += 1;
      if (call === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ hello: "world", coreRevision: 1 }),
          headers: { get: (k: string) => (k.toLowerCase() === "etag" ? '"v1"' : null) },
        } as unknown as Response;
      }
      // Second GET carries If-None-Match — respond 304 (no body).
      return {
        ok: false,
        status: 304,
        json: async () => ({}),
        headers: { get: () => null },
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const transport = makeRemoteTransport();
    const first = await transport.getState();
    const second = await transport.getState();

    expect(sentIfNoneMatch[0]).toBeNull(); // first request has nothing to revalidate
    expect(sentIfNoneMatch[1]).toBe('"v1"'); // second request offers the stored ETag
    expect(second).toEqual(first); // 304 → the cached body is reused
  });

  it("queues terminal messages while reconnecting and flushes them on open", () => {
    vi.useFakeTimers();
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.close(1006);

    transport.resizeTerminal("ws:pane", { cols: 100, rows: 30 });
    transport.writeTerminal("ws:pane", "x");
    vi.advanceTimersByTime(500);
    const second = MockWebSocket.instances[1];
    second.open();

    expect(second.sent.map((raw) => JSON.parse(raw).type)).toEqual(["terminal:resize", "terminal:input"]);
  });

  it("subscribeTerminals sends the complete set over the socket when open", () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    transport.subscribeTerminals(["ws1:a", "ws1:b"]);
    const sub = first.sent.map((raw) => JSON.parse(raw)).find((m) => m.type === "terminal:subscribe");
    expect(sub).toEqual({ type: "terminal:subscribe", sessionIds: ["ws1:a", "ws1:b"] });
  });

  it("defers a subscription sent before open, then delivers it once on open", () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    // Socket is still CONNECTING here.
    transport.subscribeTerminals(["ws1:a"]);
    expect(first.sent.filter((raw) => JSON.parse(raw).type === "terminal:subscribe")).toHaveLength(0);
    first.open();
    const subs = first.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === "terminal:subscribe");
    expect(subs).toEqual([{ type: "terminal:subscribe", sessionIds: ["ws1:a"] }]);
  });

  it("re-sends the terminal subscription verbatim after a reconnect", () => {
    vi.useFakeTimers();
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    transport.subscribeTerminals(["ws1:a"]);
    first.close(1006);
    vi.advanceTimersByTime(500);
    const second = MockWebSocket.instances[1];
    second.open();
    const subs = second.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === "terminal:subscribe");
    expect(subs).toContainEqual({ type: "terminal:subscribe", sessionIds: ["ws1:a"] });
  });

  it("re-sends the resource-interest set verbatim after a reconnect (server drops per-socket interests)", () => {
    vi.useFakeTimers();
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    transport.subscribeResources!(["git:ws1", "docker"]);
    expect(first.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: "resource:interest",
      resources: ["git:ws1", "docker"],
    });
    first.close(1006);
    vi.advanceTimersByTime(500);
    const second = MockWebSocket.instances[1];
    second.open();
    // The fresh socket has no interests server-side — the open handler must
    // re-declare the remembered set so invalidations are re-primed.
    const interests = second.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === "resource:interest");
    expect(interests).toEqual([{ type: "resource:interest", resources: ["git:ws1", "docker"] }]);
  });

  it("sends typed Git view interest over WS and restores the desired root on reconnect", async () => {
    vi.useFakeTimers();
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    await transport.gitInterest!({
      viewId: "pane-uuid-1",
      workspaceId: "ws-root-a",
      rootPath: "/repo/a",
      scope: "detail",
      active: true,
      generation: 1,
    });
    first.open();
    expect(first.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: "git:interest",
      viewId: "pane-uuid-1",
      workspaceId: "ws-root-a",
      rootPath: "/repo/a",
      scope: "detail",
      active: true,
      generation: 1,
    });
    expect(capturedUrls).toEqual([]); // web interest is no longer sent over HTTP

    first.close(1006);
    vi.advanceTimersByTime(500);
    const second = MockWebSocket.instances[1];
    second.open();
    expect(second.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: "git:interest",
      viewId: "pane-uuid-1",
      workspaceId: "ws-root-a",
      rootPath: "/repo/a",
      scope: "detail",
      active: true,
      generation: 1,
    });
  });

  it("sends no resource-interest on connect until a pane declares one", () => {
    const transport = makeRemoteTransport();
    void transport;
    const first = MockWebSocket.instances[0];
    first.open();
    expect(first.sent.filter((raw) => JSON.parse(raw).type === "resource:interest")).toHaveLength(0);
  });

  it("does not send any subscription on connect until the client subscribes (legacy mode)", () => {
    const transport = makeRemoteTransport();
    void transport;
    const first = MockWebSocket.instances[0];
    first.open();
    expect(first.sent.filter((raw) => JSON.parse(raw).type === "terminal:subscribe")).toHaveLength(0);
  });

  it("skips re-sending an identical subscription (review F10 — attention-sync noise)", () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    transport.subscribeTerminals(["ws1:a", "ws1:b"]);
    transport.subscribeTerminals(["ws1:a", "ws1:b"]); // identical → no wire traffic
    transport.subscribeTerminals(["ws1:a", "ws1:b"]);
    const subs = first.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === "terminal:subscribe");
    expect(subs).toHaveLength(1);
    // A genuinely different set still goes out.
    transport.subscribeTerminals(["ws1:a"]);
    const after = first.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === "terminal:subscribe");
    expect(after).toHaveLength(2);
    expect(after[1]).toEqual({ type: "terminal:subscribe", sessionIds: ["ws1:a"] });
  });

  it("terminal:removed forgets the id so an otherwise-identical re-subscribe is re-sent (finding 4)", () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    transport.subscribeTerminals(["ws1:a", "ws1:b"]);

    const removed: unknown[] = [];
    transport.onTerminalRemoved?.((payload) => removed.push(payload));

    // Server prunes ws1:a from this socket's routing and notifies. The client
    // must forget it AND fire the listener so the attention-sync layer resyncs.
    first.message({ type: "terminal:removed", payload: { sessionId: "ws1:a" } });
    expect(removed).toContainEqual({ sessionId: "ws1:a" });

    // Re-subscribing the SAME rendered set is no longer suppressed as identical:
    // the id was forgotten, so a recreated same-id pane streams again instead of
    // staying frozen behind the idempotence guard.
    transport.subscribeTerminals(["ws1:a", "ws1:b"]);
    const subs = first.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === "terminal:subscribe");
    expect(subs).toEqual([
      { type: "terminal:subscribe", sessionIds: ["ws1:a", "ws1:b"] },
      { type: "terminal:subscribe", sessionIds: ["ws1:a", "ws1:b"] },
    ]);
  });

  it("dispatches terminal:replay messages to onTerminalReplay listeners", () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    const replays: unknown[] = [];
    transport.onTerminalReplay((payload) => replays.push(payload));
    first.message({ type: "terminal:replay", payload: { sessionId: "ws1:a", data: "R", throughSeq: 3 } });
    expect(replays).toContainEqual({ sessionId: "ws1:a", data: "R", throughSeq: 3, connectionGeneration: 1 });
  });

  // review-code-quality-2026-07.md finding §2.2 (src/transport.ts:417-418):
  // handleWsMessage's JSON.parse had no try/catch, so a tunnel/proxy injecting
  // a non-JSON frame (an HTML error body) crashed the message handler and
  // silently dropped that frame's state/terminal update with no log.
  it("a malformed (non-JSON) WS frame is dropped without throwing, and does not affect later valid frames", () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    const states: unknown[] = [];
    transport.onStateUpdated((payload) => states.push(payload));

    expect(() => first.rawMessage("{not valid json")).not.toThrow();
    expect(states).toHaveLength(0);

    // A subsequent, well-formed frame on the SAME socket still gets through.
    first.message({ type: "state:updated", payload: { coreRevision: 1 } });
    expect(states).toHaveLength(1);
  });

  // The forEach-based dispatch used to abort the rest of a listener set the
  // moment one listener threw. A throwing listener must not silence its
  // siblings registered for the same event.
  it("one throwing terminal:data listener does not prevent sibling listeners from firing", () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    const seenBySecond: unknown[] = [];
    transport.onTerminalData(() => {
      throw new Error("listener boom");
    });
    transport.onTerminalData((payload) => seenBySecond.push(payload));

    expect(() => first.message({ type: "terminal:data", payload: { sessionId: "ws1:a", data: "hi" } })).not.toThrow();
    expect(seenBySecond).toContainEqual({ sessionId: "ws1:a", data: "hi" });
  });

  // Docker interactive shell: open/close are infrequent (once per tab) so they
  // POST like the log-stream methods; write/resize are per-keystroke frequent
  // so they ride the WS socket exactly like writeTerminal/resizeTerminal do.
  it("dockerShellOpen calls /api/docker/shell/open with the session/container payload", async () => {
    const transport = makeRemoteTransport();
    await transport.dockerShellOpen!({
      sessionId: "shell-1",
      containerId: "cnt-1",
      backendId: "host",
      contextName: "default",
      cols: 80,
      rows: 24,
    }).catch(() => {});
    expect(capturedUrls.some((u) => u.includes("/api/docker/shell/open"))).toBe(true);
    expect(capturedBodies).toContainEqual({
      sessionId: "shell-1",
      containerId: "cnt-1",
      backendId: "host",
      contextName: "default",
      cols: 80,
      rows: 24,
    });
  });

  it("dockerShellClose calls /api/docker/shell/close with the sessionId", async () => {
    const transport = makeRemoteTransport();
    await transport.dockerShellClose!({ sessionId: "shell-2" }).catch(() => {});
    expect(capturedUrls.some((u) => u.includes("/api/docker/shell/close"))).toBe(true);
    expect(capturedBodies).toContainEqual({ sessionId: "shell-2" });
  });

  it("dockerShellWrite sends docker:shell:write over the WS socket instead of an HTTP POST", async () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    await transport.dockerShellWrite!({ sessionId: "shell-3", data: "ls\n" });
    expect(first.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: "docker:shell:write",
      sessionId: "shell-3",
      data: "ls\n",
    });
    expect(capturedUrls.some((u) => u.includes("/api/docker/shell"))).toBe(false);
  });

  it("dockerShellResize sends docker:shell:resize over the WS socket", async () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    await transport.dockerShellResize!({ sessionId: "shell-4", cols: 100, rows: 30 });
    expect(first.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: "docker:shell:resize",
      sessionId: "shell-4",
      cols: 100,
      rows: 30,
    });
  });

  it("dispatches docker:shell:data and docker:shell:close messages to their listeners", () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    const dataEvents: unknown[] = [];
    const closeEvents: unknown[] = [];
    transport.onDockerShellData!((payload) => dataEvents.push(payload));
    transport.onDockerShellClose!((payload) => closeEvents.push(payload));

    first.message({ type: "docker:shell:data", payload: { sessionId: "shell-5", data: "$ " } });
    expect(dataEvents).toContainEqual({ sessionId: "shell-5", data: "$ " });

    first.message({ type: "docker:shell:close", payload: { sessionId: "shell-5", code: 0 } });
    expect(closeEvents).toContainEqual({ sessionId: "shell-5", code: 0 });
  });
});
