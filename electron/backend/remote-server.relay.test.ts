import { describe, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import {
  AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL,
  azureClosedPrCleanupFinishedSchema,
} from "../shared/azure-closed-pr-cleanup-events.js";
import { REMOTE_BLOCKED_TOP_LEVEL_FIELDS, sanitizeSettingsFromRemote, startRemoteServer } from "./remote-server.js";
import { readAuditLog, getFreePort } from "../../test/helpers/remote-server-harness.js";

describe("the managed relay's loopback-only internal origin", () => {
  const MASTER_TOKEN = "the-users-own-remote-token";
  const GUARD = "guard-secret-for-this-test";
  /** The public origin the relay manager tells a loopback instance it is reachable at. */
  const RELAY_PUBLIC_ORIGIN = "https://relay.strideterm.test";

  /**
   * A payload with remote access DISABLED, on purpose.
   *
   * The relay origin is a different feature with a different flag: turning the relay on must serve
   * the connector even when the user has never enabled remote access, and must not open the LAN
   * listener they did not ask for.
   */
  function makePayload(): Record<string, unknown> {
    return {
      appState: {
        settings: {
          remoteAccess: { enabled: false, host: "0.0.0.0", port: 43123, token: MASTER_TOKEN },
        },
        profiles: [{ id: "p1", name: "P1", color: "#fff", workspaceIds: [] }],
        workspaces: [{ id: "ws1", name: "WS1", profileId: "p1", panels: [{ id: "a" }] }],
        windowSlots: [{ id: "win-1", profileId: "p1", activeWorkspaceId: "ws1" }],
      },
    };
  }

  function makeRuntime(payload: Record<string, unknown>) {
    const calls = {
      setRemoteInfo: 0,
      setRemoteClientRegistry: 0,
      addMobileRemoteSessionRevoker: 0,
      releasedMobileRemoteSessionRevoker: 0,
      addRemoteClientRegistry: 0,
      releasedRemoteClientRegistry: 0,
    };
    const runtime = {
      getPayload: () => payload,
      getInitialState: async () => payload,
      setRemoteInfo: () => {
        calls.setRemoteInfo += 1;
      },
      listRemoteUrls: () => [],
      on: () => () => undefined,
      writeToSession: () => undefined,
      submitToSession: () => undefined,
      resizeSession: () => undefined,
      setRemoteClientRegistry: () => {
        calls.setRemoteClientRegistry += 1;
      },
      addRemoteClientRegistry: () => {
        calls.addRemoteClientRegistry += 1;
        return () => {
          calls.releasedRemoteClientRegistry += 1;
        };
      },
      addMobileRemoteSessionRevoker: () => {
        calls.addMobileRemoteSessionRevoker += 1;
        return () => {
          calls.releasedMobileRemoteSessionRevoker += 1;
        };
      },
    };
    return { runtime, calls };
  }

  test("starts although remote access is disabled, binds loopback, and publishes nothing", async () => {
    const { runtime, calls } = makeRuntime(makePayload());
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
      loopbackOrigin: { host: "127.0.0.1", port: 0, guardToken: GUARD, publicOrigin: RELAY_PUBLIC_ORIGIN },
    });
    try {
      expect(server.address?.host).toBe("127.0.0.1");
      expect(server.address!.port).toBeGreaterThan(0);
      // Nothing the PRIMARY server owns: not the URLs the settings UI shows, not the registry the
      // desktop windows and the LAN browser use. It registers its own revoke hook and adds its own
      // registry alongside — without that the runtime cannot resolve a relay viewer at all, so its
      // workspace switch fails and its profile guard silently does not apply.
      expect(calls).toEqual({
        setRemoteInfo: 0,
        setRemoteClientRegistry: 0,
        addMobileRemoteSessionRevoker: 1,
        releasedMobileRemoteSessionRevoker: 0,
        addRemoteClientRegistry: 1,
        releasedRemoteClientRegistry: 0,
      });
      // Its own hook remains directly callable for relay-specific cleanup.
      expect(typeof server.revokeMobileSessionsForDevice).toBe("function");
    } finally {
      await server.close();
    }
    // And closing it takes the registry back out, so a stopped relay leaves no viewer behind.
    expect(calls.releasedRemoteClientRegistry).toBe(1);
    expect(calls.releasedMobileRemoteSessionRevoker).toBe(1);
  });

  test("answers only a caller presenting the guard, on HTTP and on the WebSocket upgrade alike", async () => {
    const previousAudit = await readAuditLog("relay-origin-api-audit");
    const { runtime } = makeRuntime(makePayload());
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
      loopbackOrigin: { host: "127.0.0.1", port: 0, guardToken: GUARD, publicOrigin: RELAY_PUBLIC_ORIGIN },
    });
    const base = `http://127.0.0.1:${server.address!.port}`;
    try {
      // Another local process that merely learned the port gets nothing — not even the
      // unauthenticated static route or the unauthenticated mobile bootstrap.
      expect((await fetch(`${base}/`)).status).toBe(403);
      expect((await fetch(`${base}/api/state`)).status).toBe(403);
      expect(
        (
          await fetch(`${base}/api/mobile/session/bootstrap`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ticketId: "x", secret: "y" }),
          })
        ).status,
      ).toBe(403);

      // With the guard, the ordinary rules apply again: `/api/*` still needs a session or a token.
      expect((await fetch(`${base}/api/state`, { headers: { "X-Strideterm-Relay-Origin": GUARD } })).status).toBe(401);

      // The user's own master token is NOT this server's token. A leaked LAN token must not become
      // a way into the relay origin.
      expect(
        (
          await fetch(`${base}/api/state`, {
            headers: { "X-Strideterm-Relay-Origin": GUARD, Authorization: `Bearer ${MASTER_TOKEN}` },
          })
        ).status,
      ).toBe(401);

      const rejected = await new Promise<string>((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${server.address!.port}/ws`);
        socket.on("error", (error: Error) => resolve(error.message));
        socket.on("open", () => resolve("opened"));
      });
      expect(rejected).toMatch(/403/);
    } finally {
      await server.close();
    }
    await vi.waitFor(async () => {
      const audit = (await readAuditLog("relay-origin-api-audit")).slice(previousAudit.length);
      expect(audit).toContain('"surface":"http"');
      expect(audit).toContain('"surface":"websocket"');
      expect(audit).toContain('"routeCategory":"pre-routing"');
      expect(audit).toContain('"statusCode":403');
      expect(audit).toContain('"reason":"loopback-guard"');
      expect(audit).not.toContain(GUARD);
      expect(audit).not.toContain(MASTER_TOKEN);
    });
  });

  test("refuses to bind anything that is not loopback", async () => {
    const { runtime } = makeRuntime(makePayload());
    await expect(
      startRemoteServer({
        runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
        staticRoot: process.cwd(),
        loopbackOrigin: { host: "0.0.0.0", port: 0, guardToken: GUARD, publicOrigin: RELAY_PUBLIC_ORIGIN },
      }),
    ).rejects.toThrow(/127\.0\.0\.1 or ::1/);
  });

  test("a disabled remote access still returns an inert primary server, unchanged by any of this", async () => {
    const { runtime, calls } = makeRuntime(makePayload());
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    // The pre-existing contract: `enabled: false` reports that and binds nothing.
    expect(calls.setRemoteInfo).toBe(1);
    expect(server.address).toBeUndefined();
    await server.close();
  });
});

describe("the WebSocket keep-alive is tolerant, and still reaps", () => {
  // WHAT THIS GUARDS. The heartbeat used to be one strike: a socket that had not answered by the
  // next tick was terminated. On a desk that is invisible. On a phone it fired constantly — a
  // sub-second blip at a subway stop, a handover between cells, a radio the OS parked for a moment
  // — and every one of them cost the user a terminated socket, a reconnect, a `WebSocket heartbeat
  // timeout` warning, and any push that was in flight during the gap. The tolerance (a counter, not
  // a flag) is what fixed it, and it is exactly the kind of constant a later refactor "simplifies"
  // back to a boolean, because nothing on a developer's machine notices.
  //
  // WHY IT STILL REAPS. NAT boxes drop idle mappings without telling either end, and a leaked token
  // reusing an idle channel would otherwise sit there until the process restarted. So the property
  // is two-sided, and this test asserts both halves against one server.

  function heartbeatRuntime(port: number, token: string) {
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token } },
        profiles: [{ id: "default", name: "Default" }],
        workspaces: [],
        windowSlots: [],
      },
    };
    return {
      getPayload: () => payload,
      getInitialState: async () => payload,
      setRemoteInfo: () => undefined,
      listRemoteUrls: () => [],
      on: () => () => undefined,
      writeToSession: () => undefined,
      submitToSession: () => undefined,
      resizeSession: () => undefined,
      setRemoteClientRegistry: () => undefined,
      jiraRemoteEnsureWorkspace: async (_profileId: string): Promise<unknown> => null,
    };
  }

  test("a client that misses one tick keeps its socket; one that answers nothing loses it", async () => {
    const port = await getFreePort();
    const auth = "test-token-heartbeat";
    const intervalMs = 60;
    const server = await startRemoteServer({
      runtime: heartbeatRuntime(port, auth) as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
      wsHeartbeatIntervalMs: intervalMs,
      wsHeartbeatMaxMissed: 3,
    });
    const url = `ws://127.0.0.1:${port}/ws?${new URLSearchParams({ token: auth }).toString()}`;
    // `autoPong: false` is the point of the whole test: it is the only way to make a `ws` client
    // behave like a phone whose radio is gone — the handshake completed, the socket looks open from
    // both ends, and nothing comes back. Everything else about the two clients is identical.
    const answering = new WebSocket(url);
    const silent = new WebSocket(url, { autoPong: false });
    try {
      await Promise.all(
        [answering, silent].map(
          (ws) =>
            new Promise<void>((resolve, reject) => {
              ws.on("open", () => resolve());
              ws.on("error", reject);
            }),
        ),
      );
      const openedAt = Date.now();
      const silentClosed = new Promise<number>((resolve) => silent.on("close", () => resolve(Date.now() - openedAt)));

      // One and a half ticks in: the silent client has already missed a ping and is still connected.
      await new Promise((r) => setTimeout(r, intervalMs * 1.5));
      expect(silent.readyState).toBe(WebSocket.OPEN);

      // Left alone it is still reaped — the fourth tick is the one that finds three consecutive
      // misses. Awaiting the close rather than sleeping past it keeps the test off a timing cliff.
      const survivedMs = await silentClosed;

      // AND IT LASTED. This is the half the old one-strike heartbeat failed: a lower bound on how
      // long a silent socket keeps living, not merely a check that it eventually dies. Timers fire
      // late, never early, so only this direction is safe to assert — and a tolerance quietly
      // reduced back to a flag lands here rather than on a phone.
      expect(survivedMs).toBeGreaterThan(intervalMs * 2.5);

      // And the client that answered every ping sat through all four ticks untouched — a pong on any
      // tick resets its counter, so a healthy socket is never on a clock at all.
      expect(answering.readyState).toBe(WebSocket.OPEN);
    } finally {
      answering.close();
      silent.close();
      await server.close();
    }
  });
});

describe("the master token in payload.remoteAccess.urls, per transport", () => {
  // Residual R1 accepts that `payload.remoteAccess.urls[*]` keeps `?token=<master>` in the string,
  // because "Copy share URL" is a real hand-off and the URL travels desktop → the OWNER's own
  // browser. The managed relay breaks that premise: a hosted Worker terminates TLS and forwards
  // decrypted frames, so the same response would hand a full-privilege, long-lived credential to
  // the relay operator — one that keeps working over the LAN after the relay session is gone.
  //
  // These two tests are a matched pair on purpose. The same payload, the same route, two transports,
  // two answers. Either one alone would pass under a wrong global rule; only together do they pin
  // "blank it on the relay, keep it on the user's own listener".
  const MASTER = "the-users-own-master-token";
  const GUARD = "relay-origin-guard-secret";
  const RELAY_ORIGIN = "https://relay.strideterm.test";

  function makeRuntime(port: number, transport: "relay" | "legacy") {
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: MASTER } },
        profiles: [{ id: "default", name: "Default", color: "#fff", workspaceIds: ["ws1"] }],
        workspaces: [{ id: "ws1", name: "WS1", profileId: "default", panels: [{ id: "a" }] }],
        windowSlots: [{ id: "win-1", profileId: "default", activeWorkspaceId: "ws1" }],
      },
      // What runtime-payload.ts's getPayload spreads out of `remoteInfo` once the LAN listener is up. Note
      // this is the payload-level remoteAccess, NOT appState.settings.remoteAccess — the token strip
      // (invariant A1) only ever touched the latter.
      remoteAccess: {
        enabled: true,
        host: "127.0.0.1",
        port,
        urls: [`http://192.168.1.50:${port}/?token=${MASTER}`],
        tunnel: { status: "idle", mode: "off", publicUrl: "" },
      },
    };
    return {
      getPayload: () => payload,
      getInitialState: async () => payload,
      setRemoteInfo: () => undefined,
      listRemoteUrls: () => payload.remoteAccess.urls,
      listMobileTicketOrigins: () => [RELAY_ORIGIN],
      on: () => () => undefined,
      writeToSession: () => undefined,
      submitToSession: () => undefined,
      resizeSession: () => undefined,
      setRemoteClientRegistry: () => undefined,
      jiraRemoteEnsureWorkspace: async (_profileId: string): Promise<unknown> => null,
      addRemoteClientRegistry: () => () => undefined,
      addMobileRemoteSessionRevoker: () => () => undefined,
      isMobileSessionStillAuthorized: () => true,
      consumeMobileWebSessionTicket: (ticketId: string, secret: string) =>
        ticketId === "t1" && secret === "s1"
          ? {
              deviceId: "dev-1",
              pairId: "pair-1",
              profileId: "default",
              allowedOrigin: transport === "relay" ? RELAY_ORIGIN : "https://example.trycloudflare.com",
              transport,
              requiredCapability: "remote.webSession" as const,
              expiresAt: Date.now() + 60_000,
            }
          : null,
    };
  }

  test("a relay session's /api/state carries no copy of the master token, on v1 or v2", async () => {
    const server = await startRemoteServer({
      runtime: makeRuntime(43123, "relay") as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
      loopbackOrigin: { host: "127.0.0.1", port: 0, guardToken: GUARD, publicOrigin: RELAY_ORIGIN },
    });
    const baseUrl = `http://127.0.0.1:${server.address!.port}`;
    // Every request on this server carries the connector's guard and the relay's verified device id,
    // exactly as the Durable Object stamps them.
    const relayHeaders = {
      "X-Strideterm-Relay-Origin": GUARD,
      "X-Strideterm-Relay-Device": "dev-1",
      "X-Forwarded-Proto": "https",
    };
    try {
      const boot = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: { ...relayHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ ticketId: "t1", secret: "s1" }),
        redirect: "manual",
      });
      expect(boot.status).toBe(204);
      const cookie = (boot.headers.get("set-cookie") || "").split(";")[0]!;
      expect(cookie).toContain("strideterm_session=");

      // Both response contracts: the legacy full payload and the v2 slim core, whose
      // reduceRemoteAccess in remote-core.ts passes `urls` straight through.
      for (const query of ["", "?sp=2"]) {
        const res = await fetch(`${baseUrl}/api/state${query}`, { headers: { ...relayHeaders, Cookie: cookie } });
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("no-store");
        const body = await res.text();
        expect(body).not.toContain(MASTER);
        // And specifically that the URL list is empty rather than merely token-free — a rewritten
        // URL that still pointed at the LAN listener would be a different bug, not a fix.
        const parsed = JSON.parse(body) as { remoteAccess?: { urls?: unknown } };
        expect(parsed.remoteAccess?.urls).toEqual([]);
      }
    } finally {
      await server.close();
    }
  });

  test("the user's own LAN listener still serves the share URLs — R1 is unchanged there", async () => {
    const port = await getFreePort();
    const server = await startRemoteServer({
      runtime: makeRuntime(port, "legacy") as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      for (const query of ["", "?sp=2"]) {
        const res = await fetch(`${baseUrl}/api/state${query}`, {
          headers: { Authorization: `Bearer ${MASTER}` },
        });
        expect(res.status).toBe(200);
        const parsed = JSON.parse(await res.text()) as { remoteAccess?: { urls?: string[] } };
        expect(parsed.remoteAccess?.urls).toEqual([`http://192.168.1.50:${port}/?token=${MASTER}`]);
      }
    } finally {
      await server.close();
    }
  });
});

describe("the relay's loopback origin requires the device the relay verified (E2E 3.1)", () => {
  // The connector sets x-strideterm-relay-device on BOTH relay paths: from the Worker's own stamp on a
  // plaintext stream, from the relay-stamped `d` on an e2e-wrapped one. A request that reaches this
  // instance without it did not come through that path intact — it must not be treated as a caller
  // with no identity, which would skip the ticket↔device binding and pool every phone into one
  // rate-limit bucket.
  const GUARD_TOKEN = "guard-secret-for-the-required-device-test";

  function makeRuntime(port: number, consumed: string[]) {
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: false, host: "0.0.0.0", port, token: "unused-master-token" } },
        profiles: [{ id: "default", name: "Default", color: "#fff", workspaceIds: [] }],
        workspaces: [],
        windowSlots: [],
      },
    };
    return {
      getPayload: () => payload,
      getInitialState: async () => payload,
      setRemoteInfo: () => undefined,
      listRemoteUrls: () => [],
      on: () => () => undefined,
      writeToSession: () => undefined,
      submitToSession: () => undefined,
      resizeSession: () => undefined,
      addRemoteClientRegistry: () => () => undefined,
      isMobileSessionStillAuthorized: () => true,
      consumeMobileWebSessionTicket: (ticketId: string) => {
        consumed.push(ticketId);
        return {
          deviceId: "phone-1",
          pairId: "pair-1",
          profileId: "default",
          allowedOrigin: "https://relay.strideterm.test",
          transport: "relay" as const,
          requiredCapability: "remote.webSession" as const,
          expiresAt: Date.now() + 60_000,
        };
      },
    };
  }

  async function bootstrap(deviceHeader: string | undefined, consumed: string[]) {
    const port = await getFreePort();
    const server = await startRemoteServer({
      runtime: makeRuntime(port, consumed) as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
      loopbackOrigin: {
        host: "127.0.0.1",
        port: 0,
        guardToken: GUARD_TOKEN,
        publicOrigin: "https://relay.strideterm.test",
      },
    });
    try {
      const response = await fetch(`http://127.0.0.1:${server.address!.port}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Strideterm-Relay-Origin": GUARD_TOKEN,
          ...(deviceHeader === undefined ? {} : { "X-Strideterm-Relay-Device": deviceHeader }),
        },
        body: JSON.stringify({ ticketId: "t", secret: "s" }),
        redirect: "manual",
      });
      return response.status;
    } finally {
      await server.close();
    }
  }

  test("a bootstrap with the guard but NO device header is refused before the ticket is even looked at", async () => {
    const consumed: string[] = [];
    expect(await bootstrap(undefined, consumed)).toBe(401);
    expect(consumed).toEqual([]);
  });

  test("a bootstrap naming a device other than the ticket's is still refused, and one naming it succeeds", async () => {
    const consumed: string[] = [];
    expect(await bootstrap("some-other-phone", consumed)).toBe(401);
    expect(await bootstrap("phone-1", consumed)).toBe(204);
  });
});

describe("closed-PR cleanup over the remote server", () => {
  /**
   * A runtime with an Azure workspace in each of two profiles, mobile tickets for either profile,
   * and the cleanup's start contract: record the call and answer `{ started: true }`. The run and its
   * result belong to the runtime — runtime.pr-cleanup.test.ts proves the real one answers before the run ends.
   */
  function makeCleanupRuntime(port: number, token: string, lastRuns: unknown[] = []) {
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token } },
        profiles: [
          { id: "p1", name: "P1", color: "#fff", workspaceIds: [] },
          { id: "p2", name: "P2", color: "#000", workspaceIds: [] },
        ],
        workspaces: [
          { id: "azure-p1", name: "Azure DevOps", kind: "azure", profileId: "p1", panels: [] },
          { id: "azure-p2", name: "Azure DevOps", kind: "azure", profileId: "p2", panels: [] },
        ],
        windowSlots: [{ id: "win-1", profileId: "p1", activeWorkspaceId: "azure-p1" }],
      },
      // runtime.ts getPayload()'s runtime-only field: both parents running, one finished run each.
      azureClosedPrCleanup: { parentWorkspaceIds: ["azure-p1", "azure-p2"], lastRuns },
    };
    const handlers: Record<string, ((p: unknown) => void)[]> = {};
    const tickets = new Map<string, { deviceId: string; pairId: string; profileId: string }>();
    const starts: { parentWorkspaceId: string; windowId?: string }[] = [];
    return {
      starts,
      seedTicket(ticketId: string, secret: string, deviceId: string, profileId: string) {
        tickets.set(`${ticketId}:${secret}`, { deviceId, pairId: `pair-${deviceId}`, profileId });
      },
      emit: (channel: string, p: unknown) => (handlers[channel] || []).forEach((h) => h(p)),
      runtime: {
        getPayload: () => payload,
        getInitialState: async () => payload,
        setRemoteInfo: () => undefined,
        listRemoteUrls: () => [],
        listMobileTicketOrigins: () => ["https://example.trycloudflare.com"],
        on: (channel: string, handler: (p: unknown) => void) => {
          (handlers[channel] ||= []).push(handler);
          return () => undefined;
        },
        writeToSession: () => undefined,
        submitToSession: () => undefined,
        resizeSession: () => undefined,
        setRemoteClientRegistry: () => undefined,
        jiraRemoteEnsureWorkspace: async (_profileId: string): Promise<unknown> => null,
        isMobileSessionStillAuthorized: () => true,
        consumeMobileWebSessionTicket: (
          ticketId: string,
          secret: string,
          context: { transport: "relay" | "legacy"; origins: readonly string[] },
        ) => {
          const record = tickets.get(`${ticketId}:${secret}`);
          if (!record) return null;
          tickets.delete(`${ticketId}:${secret}`);
          if (context.transport !== "legacy" || context.origins.length === 0) return null;
          return {
            ...record,
            allowedOrigin: "https://example.trycloudflare.com",
            transport: "legacy" as const,
            requiredCapability: "remote.webSession" as const,
            expiresAt: Date.now() + 60_000,
          };
        },
        cleanupAzureClosedPullRequests: async (parentWorkspaceId: string, windowId?: string) => {
          starts.push({ parentWorkspaceId, windowId });
          return { started: true };
        },
      },
    };
  }

  type Client = { ws: WebSocket; messages: { type: string; payload?: unknown }[] };

  async function openClient(url: string, headers: Record<string, string> = {}): Promise<Client> {
    const ws = new WebSocket(url, { headers });
    const messages: Client["messages"] = [];
    ws.on("message", (raw: Buffer) => {
      try {
        messages.push(JSON.parse(raw.toString()));
      } catch {
        // ignore non-JSON
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });
    return { ws, messages };
  }

  async function bootstrapPhone(baseUrl: string, ticketId: string, secret: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticketId, secret }),
      redirect: "manual",
    });
    return (res.headers.get("set-cookie") || "").split(";")[0]!;
  }

  const finishedEvents = (client: Client) =>
    client.messages.filter((m) => m.type === AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL).map((m) => m.payload);

  test("a phone's start is answered at once, and the summary reaches its profile's clients and no other", async () => {
    const port = await getFreePort();
    const token = "tok-cleanup";
    const { runtime, starts, seedTicket, emit } = makeCleanupRuntime(port, token);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    const clients: Client[] = [];
    try {
      seedTicket("t1", "s1", "phone-p1", "p1");
      seedTicket("t2", "s2", "phone-p2", "p2");
      const phoneP1Cookie = await bootstrapPhone(baseUrl, "t1", "s1");
      const phoneP2Cookie = await bootstrapPhone(baseUrl, "t2", "s2");
      const phoneP1 = await openClient(`ws://127.0.0.1:${port}/ws`, { Cookie: phoneP1Cookie });
      const phoneP2 = await openClient(`ws://127.0.0.1:${port}/ws`, { Cookie: phoneP2Cookie });
      const browserP1 = await openClient(
        `ws://127.0.0.1:${port}/ws?${new URLSearchParams({ token, clientId: "browser-p1", profileId: "p1" })}`,
      );
      clients.push(phoneP1, phoneP2, browserP1);

      const response = await fetch(`${baseUrl}/api/azure/workspace/cleanup-closed-prs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: phoneP1Cookie },
        body: JSON.stringify({ parentWorkspaceId: "azure-p1" }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ started: true });
      expect(starts).toEqual([{ parentWorkspaceId: "azure-p1", windowId: expect.stringMatching(/^remote:/) }]);

      // The finished event in the runtime's shape, held to the schema both transports validate with.
      const finished = azureClosedPrCleanupFinishedSchema.parse({
        runId: "run-p1",
        parentWorkspaceId: "azure-p1",
        profileId: "p1",
        finishedAt: "2026-10-14T10:00:00.000Z",
        result: {
          deleted: 1,
          skipped: [{ workspaceId: "pr-7", name: "PR 7", reason: "PR is still active." }],
          errors: [],
        },
      });
      emit(AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL, finished);

      await vi.waitFor(() => {
        expect(finishedEvents(phoneP1)).toEqual([finished]);
        expect(finishedEvents(browserP1)).toEqual([finished]);
      });

      // The other profile's phone gets its own profile's outcome, and only that.
      const otherProfile = azureClosedPrCleanupFinishedSchema.parse({
        runId: "run-p2",
        parentWorkspaceId: "azure-p2",
        profileId: "p2",
        finishedAt: "2026-10-14T10:00:01.000Z",
        error: "boom",
      });
      emit(AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL, otherProfile);
      await vi.waitFor(() => expect(finishedEvents(phoneP2)).toEqual([otherProfile]));
      expect(finishedEvents(phoneP1)).toEqual([finished]);
      expect(finishedEvents(browserP1)).toEqual([finished]);
    } finally {
      for (const client of clients) client.ws.close();
      await server.close();
    }
  });

  test("a phone that connects after a run finished gets its own profile's outcome in the state, and no other", async () => {
    const port = await getFreePort();
    const runP1 = azureClosedPrCleanupFinishedSchema.parse({
      runId: "run-p1",
      parentWorkspaceId: "azure-p1",
      profileId: "p1",
      finishedAt: "2026-10-14T10:00:00.000Z",
      result: { deleted: 2, skipped: [], errors: [] },
    });
    const runP2 = azureClosedPrCleanupFinishedSchema.parse({
      runId: "run-p2",
      parentWorkspaceId: "azure-p2",
      profileId: "p2",
      finishedAt: "2026-10-14T10:00:01.000Z",
      error: "boom",
    });
    const { runtime, seedTicket } = makeCleanupRuntime(port, "tok-cleanup-late", [runP1, runP2]);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      seedTicket("t1", "s1", "phone-p1", "p1");
      const cookie = await bootstrapPhone(baseUrl, "t1", "s1");
      const state = (await (await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } })).json()) as {
        azureClosedPrCleanup?: unknown;
      };
      expect(state.azureClosedPrCleanup).toEqual({ parentWorkspaceIds: ["azure-p1"], lastRuns: [runP1] });
    } finally {
      await server.close();
    }
  });

  test("a phone cannot start the cleanup of another profile's Azure workspace", async () => {
    const port = await getFreePort();
    const { runtime, starts, seedTicket } = makeCleanupRuntime(port, "tok-cleanup-guard");
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      seedTicket("t1", "s1", "phone-p1", "p1");
      const cookie = await bootstrapPhone(baseUrl, "t1", "s1");
      const response = await fetch(`${baseUrl}/api/azure/workspace/cleanup-closed-prs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ parentWorkspaceId: "azure-p2" }),
      });
      expect(response.status).toBe(403);
      expect(starts).toEqual([]);
    } finally {
      await server.close();
    }
  });

  describe("agent usage settings from a remote viewer", () => {
    test("sanitizeSettingsFromRemote drops agentUsage and keeps sibling settings", () => {
      const settings = { agentUsage: { enabled: false, recordHistory: true }, terminalFontSizeRemote: 14 };
      const removed = sanitizeSettingsFromRemote(settings as unknown as Record<string, unknown>);
      expect(removed).toContain("agentUsage");
      expect(settings).toEqual({ terminalFontSizeRemote: 14 });
      expect(REMOTE_BLOCKED_TOP_LEVEL_FIELDS).toContain("agentUsage");
    });
  });
});
