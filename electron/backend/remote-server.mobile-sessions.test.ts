import { describe, expect, test, vi } from "vitest";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { WebSocket } from "ws";
import { ClientRequestError } from "./shared/client-request-error.js";
import { SshFileError } from "./ssh/ssh-file-error.js";
import * as fm from "./file-manager.js";
import { MOBILE_FOREGROUND_PRESENCE_FRESH_MS } from "../shared/mobile-session-events.js";
import { startRemoteServer } from "./remote-server.js";
import { getFreePort, readAuditLog } from "../../test/helpers/remote-server-harness.js";

describe("a mobile session is finite", () => {
  /**
   * The same fake as the revoke block above, plus a switch for the device's current authorization.
   *
   * `isMobileSessionStillAuthorized` is what the server asks on every request, and it is the only way
   * a capability or profile-allowlist change reaches a live session — neither is a revoke, so nothing
   * pushes it.
   */
  function makeFiniteSessionRuntime(port: number) {
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: "unused-master-token" } },
        profiles: [{ id: "default", name: "Default", color: "#fff", workspaceIds: [] }],
        workspaces: [],
        windowSlots: [],
      },
    };
    const tickets = new Map<
      string,
      { deviceId: string; pairId: string; profileId: string; sessionIdleTtlMs?: number }
    >();
    const authorized = new Set<string>();
    return {
      /** [sessionIdleTtlMs] is the value the ticket store would have BOUND at issuance (ADR 0041). */
      seedTicket(ticketId: string, secret: string, deviceId: string, sessionIdleTtlMs?: number) {
        tickets.set(`${ticketId}:${secret}`, {
          deviceId,
          pairId: "pair-1",
          profileId: "default",
          ...(sessionIdleTtlMs !== undefined ? { sessionIdleTtlMs } : {}),
        });
        authorized.add(deviceId);
      },
      deauthorize(deviceId: string) {
        authorized.delete(deviceId);
      },
      runtime: {
        getPayload: () => payload,
        getInitialState: async () => payload,
        setRemoteInfo: () => undefined,
        listRemoteUrls: () => [],
        listMobileTicketOrigins: () => ["https://example.trycloudflare.com"],
        on: () => () => undefined,
        writeToSession: () => undefined,
        submitToSession: () => undefined,
        resizeSession: () => undefined,
        setRemoteClientRegistry: () => undefined,
        jiraRemoteEnsureWorkspace: async (_profileId: string): Promise<unknown> => null,
        isMobileSessionStillAuthorized: (deviceId: string) => authorized.has(deviceId),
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
      },
    };
  }

  async function bootstrap(baseUrl: string, ticketId: string, secret: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticketId, secret }),
      redirect: "manual",
    });
    return (res.headers.get("set-cookie") || "").split(";")[0]!;
  }

  test("the absolute deadline closes a live WebSocket with no traffic at all, and the cookie then 401s", async () => {
    // The case a request-path check cannot reach: an open terminal socket that nobody is typing on.
    // Before the sweep existed, this session lived until the process restarted.
    const port = await getFreePort();
    const { seedTicket, runtime } = makeFiniteSessionRuntime(port);
    seedTicket("t1", "s1", "dev-1");
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
      mobileSessionAbsoluteTtlMs: 400,
      mobileSessionIdleTtlMs: 60_000,
      mobileSessionSweepMs: 50,
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const cookie = await bootstrap(baseUrl, "t1", "s1");
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } })).status).toBe(200);

      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } });
      let closeCode: number | null = null;
      await new Promise<void>((resolve, reject) => {
        ws.on("open", () => resolve());
        ws.on("error", reject);
      });
      const closed = new Promise<void>((resolve) => {
        ws.on("close", (code: number) => {
          closeCode = code;
          resolve();
        });
      });

      // Nothing is sent on the socket, and nothing is requested over HTTP. The sweep is the only
      // thing that can end this.
      await closed;
      expect(closeCode).toBe(1008);
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } })).status).toBe(401);
    } finally {
      await server.close();
    }
  });

  test("the idle deadline ends a session that stops being used, and real activity postpones it", async () => {
    const port = await getFreePort();
    const { seedTicket, runtime } = makeFiniteSessionRuntime(port);
    seedTicket("t1", "s1", "dev-1");
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
      mobileSessionAbsoluteTtlMs: 60_000,
      mobileSessionIdleTtlMs: 300,
      mobileSessionSweepMs: 50,
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const cookie = await bootstrap(baseUrl, "t1", "s1");

      // Three requests inside the idle window keep it alive well past one window's worth of time.
      for (let i = 0; i < 3; i++) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } })).status).toBe(200);
      }

      // Then nothing, for longer than the window.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } })).status).toBe(401);
    } finally {
      await server.close();
    }
  });

  test("a keep-alive message does not postpone the idle deadline; typing does", async () => {
    // Production hardening §5 "Session" 7. `state:sync` is the client telling the server its socket is
    // open; `terminal:input` is the user doing something. A session that a keep-alive could hold open
    // forever has no idle deadline at all.
    const port = await getFreePort();
    const { seedTicket, runtime } = makeFiniteSessionRuntime(port);
    seedTicket("t1", "s1", "dev-1");
    seedTicket("t2", "s2", "dev-2");
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
      mobileSessionAbsoluteTtlMs: 60_000,
      mobileSessionIdleTtlMs: 400,
      mobileSessionSweepMs: 1_000_000, // the sweep is out of the way: this is about the message path
    });
    const baseUrl = `http://127.0.0.1:${port}`;

    async function pump(cookie: string, message: unknown, rounds: number): Promise<void> {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } });
      await new Promise<void>((resolve, reject) => {
        ws.on("open", () => resolve());
        ws.on("error", reject);
      });
      for (let i = 0; i < rounds; i++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        ws.send(JSON.stringify(message));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      ws.close();
    }

    try {
      // Four keep-alives at 200ms — 800ms of wall clock against a 400ms idle window.
      const keepAliveCookie = await bootstrap(baseUrl, "t1", "s1");
      await pump(keepAliveCookie, { type: "state:sync", rev: 1 }, 4);
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: keepAliveCookie } })).status).toBe(401);

      // The same rhythm, with typing instead. Bootstrapped here rather than above, so its own idle
      // window starts when its pump does — otherwise this would be measuring the first pump's runtime.
      const typingCookie = await bootstrap(baseUrl, "t2", "s2");
      await pump(typingCookie, { type: "terminal:input", sessionId: "s", data: "x" }, 4);
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: typingCookie } })).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  test("the foreground presence message postpones the idle deadline, so watching a terminal is not idle", async () => {
    // 2026-10-05: a phone that only watched output was logged out after the idle window, because only
    // typing, resizing and subscribing counted. The page now sends `client:presence` while visible.
    const port = await getFreePort();
    const { seedTicket, runtime } = makeFiniteSessionRuntime(port);
    seedTicket("t1", "s1", "dev-1");
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
      mobileSessionAbsoluteTtlMs: 60_000,
      mobileSessionIdleTtlMs: 400,
      mobileSessionSweepMs: 1_000_000,
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const cookie = await bootstrap(baseUrl, "t1", "s1");
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } });
      await new Promise<void>((resolve, reject) => {
        ws.on("open", () => resolve());
        ws.on("error", reject);
      });
      for (let i = 0; i < 4; i++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        ws.send(JSON.stringify({ type: "client:presence" }));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      ws.close();
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } })).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  test("a phone controls only its own review setup in the current profile over HTTP and WebSocket", async () => {
    const port = await getFreePort();
    const { seedTicket, runtime } = makeFiniteSessionRuntime(port);
    seedTicket("review-ticket", "review-secret", "dev-review");
    const sessionId = "review-agent-setup-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:agent";
    let owner = "remote:another-session";
    let profile = "default";
    const write = vi.fn();
    const resize = vi.fn();
    const stop = vi.fn(async () => ({ ok: true }));
    Object.assign(runtime, {
      isReviewAgentPreparationSessionId: (id: unknown) =>
        typeof id === "string" && id.startsWith("review-agent-setup-") && id.endsWith(":agent"),
      reviewAgentPreparationSessionOwner: () => owner,
      reviewAgentPreparationSessionProfile: () => profile,
      getTerminalReplay: () => ({ sessionId, data: "PRIVATE-SETUP", throughSeq: 1 }),
      getTerminalReplaySnapshot: () => ({ data: "PRIVATE-SETUP", throughSeq: 1 }),
      reviewAgentPreparationWrite: write,
      reviewAgentPreparationResize: resize,
      stopReviewAgentPreparation: stop,
    });
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    let ws: WebSocket | undefined;
    try {
      const cookie = await bootstrap(baseUrl, "review-ticket", "review-secret");
      const mobileSessionId = cookie.split("=")[1]!;
      const viewer = `remote:${mobileSessionId}`;

      const deniedStop = await fetch(`${baseUrl}/api/review/agent-prepare/stop`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({
          operationId: "review-agent-setup-operation",
          sessionId,
          ownerWindowId: viewer,
        }),
      });
      expect(deniedStop.status).toBe(400);
      expect(stop).not.toHaveBeenCalled();

      const replay = () =>
        fetch(`${baseUrl}/api/terminal/replay`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ sessionId }),
        });
      expect((await replay()).status).toBe(403);

      ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } });
      const messages: { type: string; payload?: unknown }[] = [];
      ws.on("message", (raw: Buffer) => messages.push(JSON.parse(raw.toString())));
      await new Promise<void>((resolve, reject) => {
        ws!.once("open", resolve);
        ws!.once("error", reject);
      });
      ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: [sessionId] }));
      ws.send(JSON.stringify({ type: "terminal:input", sessionId, data: "approve" }));
      ws.send(JSON.stringify({ type: "terminal:resize", sessionId, cols: 100, rows: 30 }));
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(messages.some((message) => JSON.stringify(message).includes("PRIVATE-SETUP"))).toBe(false);
      expect(messages.some((message) => message.type === "terminal:replay")).toBe(false);
      expect(write).not.toHaveBeenCalled();
      expect(resize).not.toHaveBeenCalled();

      owner = viewer;
      profile = "another-profile";
      expect((await replay()).status).toBe(403);
      profile = "default";
      expect((await replay()).status).toBe(200);
      ws.send(JSON.stringify({ type: "terminal:subscribe", sessionIds: [sessionId] }));
      await vi.waitFor(() => expect(messages.some((message) => message.type === "terminal:replay")).toBe(true));
      expect(JSON.stringify(messages)).toContain("PRIVATE-SETUP");
      ws.send(JSON.stringify({ type: "terminal:input", sessionId, data: "input" }));
      ws.send(JSON.stringify({ type: "terminal:resize", sessionId, cols: 80, rows: 24 }));
      await vi.waitFor(() => expect(resize).toHaveBeenCalledOnce());
      expect(write).toHaveBeenCalledExactlyOnceWith(sessionId, "input", viewer);
      expect(resize).toHaveBeenCalledExactlyOnceWith(sessionId, 80, 24, viewer);
      const stopped = await fetch(`${baseUrl}/api/review/agent-prepare/stop`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ operationId: "review-agent-setup-operation" }),
      });
      expect(stopped.status).toBe(200);
      expect(stop).toHaveBeenCalledExactlyOnceWith({ operationId: "review-agent-setup-operation" }, viewer);
    } finally {
      ws?.close();
      await server.close();
    }
  });

  test("a capability or profile change ends the session at its next request, without a revoke", async () => {
    const port = await getFreePort();
    const { seedTicket, deauthorize, runtime } = makeFiniteSessionRuntime(port);
    seedTicket("t1", "s1", "dev-1");
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
      mobileSessionAbsoluteTtlMs: 60_000,
      mobileSessionIdleTtlMs: 60_000,
      mobileSessionSweepMs: 50,
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const cookie = await bootstrap(baseUrl, "t1", "s1");
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } })).status).toBe(200);

      // Not a revoke: the device is still paired, it just no longer holds what this session needs.
      deauthorize("dev-1");
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } })).status).toBe(401);
    } finally {
      await server.close();
    }
  });

  test("a browser session with the master token is NOT bounded by these deadlines", async () => {
    // The regression this could easily have been: the deadlines are for ticket-bootstrapped mobile
    // sessions, and the ordinary `?token=` browser/Telegram flow has to be untouched.
    const port = await getFreePort();
    const { runtime } = makeFiniteSessionRuntime(port);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
      mobileSessionAbsoluteTtlMs: 100,
      mobileSessionIdleTtlMs: 100,
      mobileSessionSweepMs: 50,
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      // The HTML entry point is where a browser session cookie is minted, which is the flow a person
      // opening the share URL actually takes.
      const first = await fetch(`${baseUrl}/?token=unused-master-token`, { redirect: "manual" });
      expect([200, 302, 304]).toContain(first.status);
      const cookie = (first.headers.get("set-cookie") || "").split(";")[0]!;
      expect(cookie).toContain("strideterm_session=");

      // Well past both deadlines, and several sweeps later.
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } })).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  // ADR 0041. The idle TTL a session gets is the one its ticket was ISSUED with — the control plane's
  // policy for a relay session — and the server's own (production: 30 min) fallback only when the
  // ticket bound nothing. These run at the shipped magnitudes, with `Date.now` moved instead of
  // waited for: the point is that ninety minutes means ninety minutes, not that a small number works.
  describe("the idle TTL bound to the ticket", () => {
    const MINUTE = 60_000;
    const NINETY_MINUTES = 90 * MINUTE;
    const THIRTY_MINUTES = 30 * MINUTE;

    async function serve(port: number, runtime: ReturnType<typeof makeFiniteSessionRuntime>["runtime"]) {
      return startRemoteServer({
        runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
        staticRoot: process.cwd(),
        // The shipped absolute deadline and idle fallback. The sweep is fast so a test that relies
        // on it does not wait; the ones that use the request path are unaffected by it.
        mobileSessionAbsoluteTtlMs: 8 * 60 * MINUTE,
        mobileSessionIdleTtlMs: THIRTY_MINUTES,
        mobileSessionSweepMs: 25,
      });
    }

    /** Runs [body] with `Date.now` reading [offsetMs] past the real time at which it was called. */
    async function at<T>(origin: number, offsetMs: number, body: () => Promise<T>): Promise<T> {
      const spy = vi.spyOn(Date, "now").mockReturnValue(origin + offsetMs);
      try {
        return await body();
      } finally {
        spy.mockRestore();
      }
    }

    test("a session bound to 90 minutes is still alive after 60 idle minutes", async () => {
      const port = await getFreePort();
      const { seedTicket, runtime } = makeFiniteSessionRuntime(port);
      seedTicket("t1", "s1", "dev-1", NINETY_MINUTES);
      const server = await serve(port, runtime);
      const baseUrl = `http://127.0.0.1:${port}`;
      try {
        const origin = Date.now();
        const cookie = await bootstrap(baseUrl, "t1", "s1");
        const status = await at(origin, 60 * MINUTE, async () => {
          // Several sweep intervals at the moved clock: the sweep must not end it either.
          await new Promise((resolve) => setTimeout(resolve, 120));
          return (await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } })).status;
        });
        expect(status).toBe(200);
      } finally {
        await server.close();
      }
    });

    test("a session bound to 90 minutes is idle-expired by the sweep once 90 minutes have passed", async () => {
      const port = await getFreePort();
      const { seedTicket, runtime } = makeFiniteSessionRuntime(port);
      seedTicket("t1", "s1", "dev-1", NINETY_MINUTES);
      const server = await serve(port, runtime);
      const baseUrl = `http://127.0.0.1:${port}`;
      try {
        const origin = Date.now();
        const cookie = await bootstrap(baseUrl, "t1", "s1");
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } });
        await new Promise<void>((resolve, reject) => {
          ws.on("open", () => resolve());
          ws.on("error", reject);
        });
        const closeCode = await at(origin, NINETY_MINUTES + 1_000, async () => {
          // No request and no message: only the sweep can end this, and it must.
          return await new Promise<number>((resolve) => ws.on("close", (code: number) => resolve(code)));
        });
        expect(closeCode).toBe(1008);
        expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } })).status).toBe(401);
      } finally {
        await server.close();
      }
    });

    test("a ticket that bound nothing gets the 30-minute fallback: gone after 31 idle minutes", async () => {
      const port = await getFreePort();
      const { seedTicket, runtime } = makeFiniteSessionRuntime(port);
      seedTicket("t1", "s1", "dev-1");
      seedTicket("t2", "s2", "dev-2");
      const server = await serve(port, runtime);
      const baseUrl = `http://127.0.0.1:${port}`;
      try {
        const origin = Date.now();
        const early = await bootstrap(baseUrl, "t1", "s1");
        const late = await bootstrap(baseUrl, "t2", "s2");
        expect(
          await at(origin, 29 * MINUTE, async () => {
            return (await fetch(`${baseUrl}/api/state`, { headers: { Cookie: early } })).status;
          }),
        ).toBe(200);
        expect(
          await at(origin, 31 * MINUTE, async () => {
            return (await fetch(`${baseUrl}/api/state`, { headers: { Cookie: late } })).status;
          }),
        ).toBe(401);
      } finally {
        await server.close();
      }
    });

    test("activity extends by the session's OWN bound TTL, not by the server fallback", async () => {
      // The trap this guards: `touchMobileSession` extending a 90-minute session by the 30-minute
      // fallback after its first request, which would quietly undo the policy.
      const port = await getFreePort();
      const { seedTicket, runtime } = makeFiniteSessionRuntime(port);
      seedTicket("t1", "s1", "dev-1", NINETY_MINUTES);
      const server = await serve(port, runtime);
      const baseUrl = `http://127.0.0.1:${port}`;
      try {
        const origin = Date.now();
        const cookie = await bootstrap(baseUrl, "t1", "s1");
        const touched = await at(origin, 10 * MINUTE, async () => {
          return (await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } })).status;
        });
        expect(touched).toBe(200);
        // 10 + 80 minutes: past a 30-minute extension, inside the session's own 90.
        const later = await at(origin, 90 * MINUTE, async () => {
          return (await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } })).status;
        });
        expect(later).toBe(200);
      } finally {
        await server.close();
      }
    });

    test("two live sessions keep their own bound values side by side", async () => {
      // A policy change between two issuances shows up here as two tickets with different values.
      const port = await getFreePort();
      const { seedTicket, runtime } = makeFiniteSessionRuntime(port);
      seedTicket("t1", "s1", "dev-1", NINETY_MINUTES);
      seedTicket("t2", "s2", "dev-2", 45 * MINUTE);
      const server = await serve(port, runtime);
      const baseUrl = `http://127.0.0.1:${port}`;
      try {
        const origin = Date.now();
        const ninety = await bootstrap(baseUrl, "t1", "s1");
        const fortyFive = await bootstrap(baseUrl, "t2", "s2");
        const statuses = await at(origin, 60 * MINUTE, async () => ({
          ninety: (await fetch(`${baseUrl}/api/state`, { headers: { Cookie: ninety } })).status,
          fortyFive: (await fetch(`${baseUrl}/api/state`, { headers: { Cookie: fortyFive } })).status,
        }));
        expect(statuses).toEqual({ ninety: 200, fortyFive: 401 });
      } finally {
        await server.close();
      }
    });

    test("the bound TTL never outlives the absolute deadline", async () => {
      const port = await getFreePort();
      const { seedTicket, runtime } = makeFiniteSessionRuntime(port);
      seedTicket("t1", "s1", "dev-1", NINETY_MINUTES);
      const server = await startRemoteServer({
        runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
        staticRoot: process.cwd(),
        mobileSessionAbsoluteTtlMs: 60 * MINUTE,
        mobileSessionIdleTtlMs: THIRTY_MINUTES,
        mobileSessionSweepMs: 1_000_000,
      });
      const baseUrl = `http://127.0.0.1:${port}`;
      try {
        const origin = Date.now();
        const cookie = await bootstrap(baseUrl, "t1", "s1");
        const status = await at(origin, 61 * MINUTE, async () => {
          return (await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } })).status;
        });
        expect(status).toBe(401);
      } finally {
        await server.close();
      }
    });
  });
});

describe("a mobile session's activity is audited (metadata only)", () => {
  type AuditRow = { deviceId: string; pairId: string; action: string; status: string; detail?: string };

  /**
   * A mobile-ticket runtime that also records what `recordMobileSessionAudit` is handed. The one
   * workspace ("ws1", in the ticket's profile) gives terminal ids of the form `ws1:<n>` a profile to
   * belong to, and `cwd` is the root the file routes are allowed to name.
   */
  function makeAuditedRuntime(
    port: number,
    cwd: string,
    options: { auditThrows?: boolean; publishThrows?: boolean } = {},
  ) {
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: "unused-master-token" } },
        profiles: [{ id: "default", name: "Default", color: "#fff", workspaceIds: ["ws1"] }],
        workspaces: [{ id: "ws1", profileId: "default", cwd }],
        windowSlots: [],
      },
    };
    const rows: AuditRow[] = [];
    const lists: { sessions: unknown[]; source?: string }[] = [];
    const written: { sessionId: string; data: string; pointerArrival?: string }[] = [];
    const tickets = new Map<string, { deviceId: string; pairId: string; profileId: string }>();
    const sshFileCalls: { op: string; body: unknown; mobile: boolean | undefined }[] = [];
    let installationNote = {
      note: { id: "global", text: "", revision: 0, canUndo: false },
      installationName: "test-host",
    };
    type SshFileCallOptions = { mobile?: boolean; onResolved?: (info: { hostLabel: string }) => void };
    return {
      rows,
      lists,
      written,
      sshFileCalls,
      seedTicket(ticketId: string, secret: string, deviceId: string) {
        tickets.set(`${ticketId}:${secret}`, { deviceId, pairId: `pair-${deviceId}`, profileId: "default" });
      },
      runtime: {
        getPayload: () => payload,
        getInitialState: async () => payload,
        setRemoteInfo: () => undefined,
        listRemoteUrls: () => [],
        listMobileTicketOrigins: () => ["https://example.trycloudflare.com"],
        on: () => () => undefined,
        getInstallationNote: () => installationNote,
        saveInstallationNote: async (input: { text: string; expectedRevision: number }) => {
          if (input.expectedRevision !== installationNote.note.revision) {
            throw new ClientRequestError("This note has changed. Reload it before trying again.", 409);
          }
          installationNote = {
            ...installationNote,
            note: { id: "global", text: input.text, revision: input.expectedRevision + 1, canUndo: true },
          };
          return installationNote;
        },
        undoInstallationNote: async () => installationNote,
        sshFileList: async (body: unknown, _viewerId: string, options: SshFileCallOptions) => {
          options.onResolved?.({ hostLabel: "Test host" });
          sshFileCalls.push({ op: "list", body, mobile: options.mobile });
          return { path: "/docs", entries: [], truncated: false };
        },
        sshFileDownload: async (body: unknown, _viewerId: string, options: SshFileCallOptions) => {
          sshFileCalls.push({ op: "download", body, mobile: options.mobile });
          return { started: true, transferId: "t-1" };
        },
        sshFileUpload: async (body: unknown, _viewerId: string, options: SshFileCallOptions) => {
          options.onResolved?.({ hostLabel: "Test host" });
          sshFileCalls.push({ op: "upload", body, mobile: options.mobile });
          throw new SshFileError("conflict", "1 item already exists.", ["/docs/a.txt"]);
        },
        writeToSession: (
          sessionId: string,
          data: string,
          _viewerId?: string,
          _originWorkspaceId?: string,
          pointerArrival?: string,
        ) => {
          written.push({ sessionId, data, ...(pointerArrival !== undefined ? { pointerArrival } : {}) });
        },
        submitToSession: () => undefined,
        resizeSession: () => undefined,
        setRemoteClientRegistry: () => undefined,
        jiraRemoteEnsureWorkspace: async (_profileId: string): Promise<unknown> => null,
        isMobileSessionStillAuthorized: () => true,
        recordMobileSessionAudit: (entry: AuditRow) => {
          if (options.auditThrows) throw new Error("audit store is down");
          rows.push(entry);
        },
        onMobileSessionsChanged: (sessions: unknown[], source?: string) => {
          lists.push({ sessions, source });
          if (options.publishThrows) throw new Error("runtime is down");
        },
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
      },
    };
  }

  async function bootstrap(baseUrl: string, ticketId: string, secret: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticketId, secret }),
      redirect: "manual",
    });
    return (res.headers.get("set-cookie") || "").split(";")[0]!;
  }

  async function openSocket(url: string, headers: Record<string, string> = {}): Promise<WebSocket> {
    const ws = new WebSocket(url, { headers });
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });
    return ws;
  }

  async function withAuditedServer(
    options: {
      auditThrows?: boolean;
      publishThrows?: boolean;
      server?: Partial<Parameters<typeof startRemoteServer>[0]>;
    },
    body: (ctx: {
      baseUrl: string;
      port: number;
      dir: string;
      rows: AuditRow[];
      lists: { sessions: unknown[]; source?: string }[];
      written: { sessionId: string; data: string }[];
      sshFileCalls: { op: string; body: unknown; mobile: boolean | undefined }[];
      seedTicket: (ticketId: string, secret: string, deviceId: string) => void;
      server: Awaited<ReturnType<typeof startRemoteServer>>;
    }) => Promise<void>,
  ): Promise<void> {
    // realpath: on macOS os.tmpdir() is under /var, which the file manager refuses as a system path.
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-mobile-audit-")));
    const port = await getFreePort();
    const { runtime, rows, lists, written, seedTicket, sshFileCalls } = makeAuditedRuntime(port, dir, options);
    fm.setAllowedRootsResolver(() => [dir]);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
      ...options.server,
    });
    try {
      await body({
        baseUrl: `http://127.0.0.1:${port}`,
        port,
        dir,
        rows,
        lists,
        written,
        sshFileCalls,
        seedTicket,
        server,
      });
    } finally {
      await server.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  test("bootstrap records session.started with the profile and transport", async () => {
    await withAuditedServer({}, async ({ baseUrl, rows, seedTicket }) => {
      seedTicket("t1", "s1", "dev-1");
      expect(await bootstrap(baseUrl, "t1", "s1")).toContain("strideterm_session=");
      expect(rows).toEqual([
        {
          deviceId: "dev-1",
          pairId: "pair-dev-1",
          action: "session.started",
          status: "success",
          detail: expect.stringMatching(/^profile=default transport=legacy sessionRef=cookie:[0-9a-f]{12}$/),
        },
      ]);
    });
  });

  describe("the live mobile session list is published to the runtime", () => {
    test("bootstrap publishes the device with its profile and start time, and never the session or pair id", async () => {
      await withAuditedServer({}, async ({ baseUrl, lists, seedTicket }) => {
        seedTicket("t1", "s1", "dev-1");
        const cookie = await bootstrap(baseUrl, "t1", "s1");
        const sessionId = decodeURIComponent(cookie.split("=")[1]!);
        expect(lists).toHaveLength(1);
        expect(lists[0]!.source).toBe("direct");
        expect(lists[0]!.sessions).toEqual([
          {
            deviceId: "dev-1",
            profileId: "default",
            startedAt: expect.any(Number),
            remoteUiConnected: false,
            lastForegroundAt: null,
          },
        ]);
        const serialized = JSON.stringify(lists);
        expect(serialized).not.toContain(sessionId);
        expect(serialized).not.toContain("pair-dev-1");
        expect(serialized).not.toContain("sessionId");
        expect(serialized).not.toContain("pairId");
      });
    });

    test("only an authenticated open mobile WebSocket counts as connected and foreground-active", async () => {
      await withAuditedServer({}, async ({ baseUrl, lists, seedTicket }) => {
        seedTicket("t1", "s1", "dev-1");
        const cookie = await bootstrap(baseUrl, "t1", "s1");
        expect(lists.at(-1)!.sessions).toMatchObject([{ remoteUiConnected: false, lastForegroundAt: null }]);

        const ws = new WebSocket(`ws://127.0.0.1:${new URL(baseUrl).port}/ws`, {
          headers: { Cookie: cookie },
        });
        await new Promise<void>((resolve, reject) => {
          ws.on("open", () => resolve());
          ws.on("error", reject);
        });
        await vi.waitFor(() => {
          expect(lists.at(-1)!.sessions).toMatchObject([{ remoteUiConnected: true, lastForegroundAt: null }]);
        });

        ws.send(JSON.stringify({ type: "client:presence" }));
        await vi.waitFor(() => {
          expect(lists.at(-1)!.sessions).toMatchObject([
            { remoteUiConnected: true, lastForegroundAt: expect.any(Number) },
          ]);
        });
        const heartbeat = (lists.at(-1)!.sessions[0] as { lastForegroundAt: number }).lastForegroundAt;
        expect(Date.now() - heartbeat).toBeLessThan(5_000);

        ws.close();
        await vi.waitFor(() => {
          expect(lists.at(-1)!.sessions).toMatchObject([
            { remoteUiConnected: false, lastForegroundAt: expect.any(Number) },
          ]);
        });
      });
    });

    test("foreground activity expires through the existing mobile session sweep", async () => {
      await withAuditedServer(
        { server: { mobileSessionAbsoluteTtlMs: 600_000, mobileSessionIdleTtlMs: 600_000, mobileSessionSweepMs: 25 } },
        async ({ baseUrl, lists, seedTicket, server }) => {
          seedTicket("t1", "s1", "dev-1");
          const cookie = await bootstrap(baseUrl, "t1", "s1");
          const ws = new WebSocket(`ws://127.0.0.1:${new URL(baseUrl).port}/ws`, { headers: { Cookie: cookie } });
          await new Promise<void>((resolve, reject) => {
            ws.on("open", () => resolve());
            ws.on("error", reject);
          });
          ws.send(JSON.stringify({ type: "client:presence" }));
          await vi.waitFor(() =>
            expect(lists.at(-1)!.sessions).toMatchObject([{ lastForegroundAt: expect.any(Number) }]),
          );

          const latest = (lists.at(-1)!.sessions[0] as { lastForegroundAt: number }).lastForegroundAt;
          const now = vi.spyOn(Date, "now").mockReturnValue(latest + MOBILE_FOREGROUND_PRESENCE_FRESH_MS + 1);
          try {
            await vi.waitFor(() =>
              expect(lists.at(-1)!.sessions).toMatchObject([{ remoteUiConnected: true, lastForegroundAt: null }]),
            );
          } finally {
            now.mockRestore();
            ws.close();
          }
        },
      );
    });

    test("a second phone is added to the list; ending one leaves the other", async () => {
      await withAuditedServer({}, async ({ baseUrl, lists, seedTicket, server }) => {
        seedTicket("t1", "s1", "dev-1");
        seedTicket("t2", "s2", "dev-2");
        await bootstrap(baseUrl, "t1", "s1");
        await bootstrap(baseUrl, "t2", "s2");
        expect((lists.at(-1)!.sessions as { deviceId: string }[]).map((s) => s.deviceId)).toEqual(["dev-1", "dev-2"]);
        server.revokeMobileSessionsForDevice!("dev-1");
        expect((lists.at(-1)!.sessions as { deviceId: string }[]).map((s) => s.deviceId)).toEqual(["dev-2"]);
      });
    });

    test("a revoke publishes an empty list, and revoking a device with no session publishes nothing", async () => {
      await withAuditedServer({}, async ({ baseUrl, lists, seedTicket, server }) => {
        seedTicket("t1", "s1", "dev-1");
        await bootstrap(baseUrl, "t1", "s1");
        server.revokeMobileSessionsForDevice!("someone-else");
        expect(lists).toHaveLength(1);
        server.revokeMobileSessionsForDevice!("dev-1");
        expect(lists).toHaveLength(2);
        expect(lists[1]!.sessions).toEqual([]);
      });
    });

    test("an expired session publishes an empty list", async () => {
      await withAuditedServer(
        { server: { mobileSessionAbsoluteTtlMs: 300, mobileSessionIdleTtlMs: 60_000, mobileSessionSweepMs: 50 } },
        async ({ baseUrl, lists, seedTicket }) => {
          seedTicket("t1", "s1", "dev-1");
          await bootstrap(baseUrl, "t1", "s1");
          await vi.waitFor(() => expect(lists.at(-1)?.sessions).toEqual([]));
          expect(lists).toHaveLength(2);
        },
      );
    });

    test("a master-token browser session never appears, and ending it publishes nothing", async () => {
      await withAuditedServer({}, async ({ baseUrl, lists }) => {
        const first = await fetch(`${baseUrl}/?token=unused-master-token`, { redirect: "manual" });
        expect((first.headers.get("set-cookie") || "").split(";")[0]).toContain("strideterm_session=");
        expect(lists).toEqual([]);
      });
    });

    test("stopping the server publishes an empty list", async () => {
      const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-mobile-audit-")));
      const port = await getFreePort();
      const { runtime, lists, seedTicket } = makeAuditedRuntime(port, dir);
      const server = await startRemoteServer({
        runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
        staticRoot: process.cwd(),
      });
      try {
        seedTicket("t1", "s1", "dev-1");
        await bootstrap(`http://127.0.0.1:${port}`, "t1", "s1");
        expect(lists.at(-1)!.sessions).toHaveLength(1);
      } finally {
        await server.close();
        await fs.rm(dir, { recursive: true, force: true });
      }
      expect(lists.at(-1)!.sessions).toEqual([]);
    });

    test("a publisher that throws does not break the bootstrap", async () => {
      await withAuditedServer({ publishThrows: true }, async ({ baseUrl, seedTicket }) => {
        seedTicket("t1", "s1", "dev-1");
        expect(await bootstrap(baseUrl, "t1", "s1")).toContain("strideterm_session=");
      });
    });
  });

  test("a browser session with the master token records nothing", async () => {
    await withAuditedServer({}, async ({ baseUrl, rows }) => {
      const first = await fetch(`${baseUrl}/?token=unused-master-token`, { redirect: "manual" });
      expect((first.headers.get("set-cookie") || "").split(";")[0]).toContain("strideterm_session=");
      expect(rows).toEqual([]);
    });
  });

  test("the absolute deadline records session.ended with its reason", async () => {
    await withAuditedServer(
      { server: { mobileSessionAbsoluteTtlMs: 300, mobileSessionIdleTtlMs: 60_000, mobileSessionSweepMs: 50 } },
      async ({ baseUrl, rows, seedTicket }) => {
        seedTicket("t1", "s1", "dev-1");
        await bootstrap(baseUrl, "t1", "s1");
        await vi.waitFor(() => expect(rows.map((r) => r.action)).toEqual(["session.started", "session.ended"]));
        expect(rows[1]).toMatchObject({ deviceId: "dev-1", status: "success", detail: "reason=absolute-expired" });
      },
    );
  });

  test("the idle deadline records session.ended with reason=idle-expired", async () => {
    const previousAudit = await readAuditLog("remote-api-audit");
    await withAuditedServer(
      { server: { mobileSessionAbsoluteTtlMs: 60_000, mobileSessionIdleTtlMs: 200, mobileSessionSweepMs: 50 } },
      async ({ baseUrl, rows, seedTicket }) => {
        seedTicket("t1", "s1", "dev-1");
        seedTicket("t2", "s2", "dev-2"); // a DIFFERENT device: the same one would supersede the first
        const firstCookie = await bootstrap(baseUrl, "t1", "s1");
        const secondCookie = await bootstrap(baseUrl, "t2", "s2");
        await vi.waitFor(() => expect(rows.filter((row) => row.action === "session.ended")).toHaveLength(2));
        expect(
          rows.filter((row) => row.action === "session.ended").every((row) => row.detail === "reason=idle-expired"),
        ).toBe(true);
        await vi.waitFor(async () => {
          const audit = (await readAuditLog("remote-api-audit")).slice(previousAudit.length);
          const sessionRefs = (message: string) =>
            audit
              .split("\n")
              .filter((line) => line.includes(message))
              .map((line) => line.match(/"sessionRef":"(cookie:[a-f0-9]{12})"/)?.[1]);
          const started = sessionRefs("mobile session bootstrap succeeded");
          const ended = sessionRefs("mobile session ended");
          expect(started).toHaveLength(2);
          expect(new Set(started).size).toBe(2);
          expect(started.every((ref) => ref !== undefined)).toBe(true);
          expect(ended.sort()).toEqual(started.sort());
          expect(audit).not.toContain(firstCookie.split("=")[1]);
          expect(audit).not.toContain(secondCookie.split("=")[1]);
        });
      },
    );
  });

  test("a new bootstrap by the same device ends the previous session as superseded and closes its sockets", async () => {
    // 2026-10-05: the replaced session used to linger until its 30 minute idle deadline.
    await withAuditedServer({}, async ({ baseUrl, port, rows, seedTicket }) => {
      seedTicket("t1", "s1", "dev-1");
      seedTicket("t2", "s2", "dev-1");
      const first = await bootstrap(baseUrl, "t1", "s1");
      const ws = await openSocket(`ws://127.0.0.1:${port}/ws`, { Cookie: first });
      const closed = new Promise<{ code: number; reason: string }>((resolve) =>
        ws.on("close", (code: number, reason: Buffer) => resolve({ code, reason: reason.toString("utf8") })),
      );
      const second = await bootstrap(baseUrl, "t2", "s2");
      expect(await closed).toEqual({ code: 1008, reason: "superseded" });
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: first } })).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: second } })).status).toBe(200);
      expect(rows.filter((r) => r.action === "session.ended").map((r) => r.detail)).toEqual(["reason=superseded"]);
    });
  });

  test("a revoke records session.ended with reason=revoked, once, after flushing pending terminal input", async () => {
    await withAuditedServer({}, async ({ baseUrl, port, rows, written, seedTicket, server }) => {
      seedTicket("t1", "s1", "dev-1");
      const cookie = await bootstrap(baseUrl, "t1", "s1");
      const ws = await openSocket(`ws://127.0.0.1:${port}/ws`, { Cookie: cookie });
      ws.send(JSON.stringify({ type: "terminal:input", sessionId: "ws1:1", data: "abc" }));
      await vi.waitFor(() => expect(written).toHaveLength(1));
      server.revokeMobileSessionsForDevice!("dev-1");
      server.revokeMobileSessionsForDevice!("dev-1");
      expect(rows.map((r) => `${r.action} ${r.detail}`)).toEqual([
        expect.stringMatching(/^session.started profile=default transport=legacy sessionRef=cookie:[0-9a-f]{12}$/),
        "session.terminal-input terminal=ws1:1 bytes=3 lines=0",
        "session.ended reason=revoked",
      ]);
    });
  });

  test("a tap's click travels with its pointer arrival; an oversized arrival is refused", async () => {
    await withAuditedServer({}, async ({ baseUrl, port, written, seedTicket }) => {
      seedTicket("t1", "s1", "dev-1");
      const cookie = await bootstrap(baseUrl, "t1", "s1");
      const ws = await openSocket(`ws://127.0.0.1:${port}/ws`, { Cookie: cookie });
      ws.send(
        JSON.stringify({
          type: "terminal:input",
          sessionId: "ws1:1",
          data: "\x1b[<0;5;4M",
          pointerArrival: "x".repeat(257),
        }),
      );
      ws.send(
        JSON.stringify({
          type: "terminal:input",
          sessionId: "ws1:1",
          data: "\x1b[<0;5;4M\x1b[<0;5;4m",
          pointerArrival: "\x1b[<35;5;4M",
        }),
      );
      await vi.waitFor(() => expect(written).toHaveLength(1));
      expect(written).toEqual([
        { sessionId: "ws1:1", data: "\x1b[<0;5;4M\x1b[<0;5;4m", pointerArrival: "\x1b[<35;5;4M" },
      ]);
    });
  });

  test("stopping the server records session.ended with reason=server-stopped for each live mobile session", async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-mobile-audit-")));
    const port = await getFreePort();
    const { runtime, rows, seedTicket } = makeAuditedRuntime(port, dir);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      seedTicket("t1", "s1", "dev-1");
      await bootstrap(`http://127.0.0.1:${port}`, "t1", "s1");
    } finally {
      await server.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
    expect(rows.map((r) => `${r.action} ${r.detail}`)).toEqual([
      expect.stringMatching(/^session.started profile=default transport=legacy sessionRef=cookie:[0-9a-f]{12}$/),
      "session.ended reason=server-stopped",
    ]);
  });

  test("terminal input is aggregated into one row per submitted command, with counts and never the text", async () => {
    await withAuditedServer({}, async ({ baseUrl, port, rows, written, seedTicket }) => {
      seedTicket("t1", "s1", "dev-1");
      const cookie = await bootstrap(baseUrl, "t1", "s1");
      const ws = await openSocket(`ws://127.0.0.1:${port}/ws`, { Cookie: cookie });
      const send = (data: string) => ws.send(JSON.stringify({ type: "terminal:input", sessionId: "ws1:1", data }));
      send("hunter");
      send("2-secret");
      send("\r");
      await vi.waitFor(() => expect(written).toHaveLength(3));
      ws.close();

      const inputRows = rows.filter((r) => r.action === "session.terminal-input");
      expect(inputRows).toHaveLength(1);
      expect(inputRows[0]).toMatchObject({
        deviceId: "dev-1",
        pairId: "pair-dev-1",
        status: "success",
        detail: "terminal=ws1:1 bytes=15 lines=1",
      });
      expect(JSON.stringify(rows)).not.toContain("hunter");
      expect(JSON.stringify(rows)).not.toContain("secret");
    });
  });

  test("input for two terminals is aggregated separately, and CRLF counts as one line", async () => {
    await withAuditedServer({}, async ({ baseUrl, port, rows, written, seedTicket }) => {
      seedTicket("t1", "s1", "dev-1");
      const cookie = await bootstrap(baseUrl, "t1", "s1");
      const ws = await openSocket(`ws://127.0.0.1:${port}/ws`, { Cookie: cookie });
      const send = (sessionId: string, data: string) =>
        ws.send(JSON.stringify({ type: "terminal:input", sessionId, data }));
      send("ws1:1", "ls");
      send("ws1:2", "pwd\r\n");
      send("ws1:1", "\n");
      await vi.waitFor(() => expect(written).toHaveLength(3));
      ws.close();
      expect(rows.filter((r) => r.action === "session.terminal-input").map((r) => r.detail)).toEqual([
        "terminal=ws1:2 bytes=5 lines=1",
        "terminal=ws1:1 bytes=3 lines=1",
      ]);
    });
  });

  test("input with no newline is flushed after the quiet period", async () => {
    await withAuditedServer(
      { server: { mobileTerminalInputFlushMs: 100 } },
      async ({ baseUrl, port, rows, seedTicket }) => {
        seedTicket("t1", "s1", "dev-1");
        const cookie = await bootstrap(baseUrl, "t1", "s1");
        const ws = await openSocket(`ws://127.0.0.1:${port}/ws`, { Cookie: cookie });
        ws.send(JSON.stringify({ type: "terminal:input", sessionId: "ws1:1", data: "ab" }));
        ws.send(JSON.stringify({ type: "terminal:input", sessionId: "ws1:1", data: "cd" }));
        await vi.waitFor(() =>
          expect(rows.filter((r) => r.action === "session.terminal-input").map((r) => r.detail)).toEqual([
            "terminal=ws1:1 bytes=4 lines=0",
          ]),
        );
        ws.close();
      },
    );
  });

  test("the same input from a master-token client (bound or unbound) records nothing", async () => {
    await withAuditedServer({ server: { mobileTerminalInputFlushMs: 50 } }, async ({ port, rows, written }) => {
      const unbound = await openSocket(`ws://127.0.0.1:${port}/ws?token=unused-master-token`);
      const bound = await openSocket(`ws://127.0.0.1:${port}/ws?token=unused-master-token&clientId=client-abcdef12`);
      for (const ws of [unbound, bound]) {
        ws.send(JSON.stringify({ type: "terminal:input", sessionId: "ws1:1", data: "ls\r" }));
        ws.send(JSON.stringify({ type: "terminal:input", sessionId: "ws1:1", data: "pw" }));
      }
      await vi.waitFor(() => expect(written).toHaveLength(4));
      await new Promise((resolve) => setTimeout(resolve, 200)); // past the flush period
      unbound.close();
      bound.close();
      expect(rows).toEqual([]);
    });
  });

  test("file reads are recorded with the path and outcome, listings are not", async () => {
    await withAuditedServer({}, async ({ baseUrl, dir, rows, seedTicket }) => {
      await fs.writeFile(path.join(dir, "a.txt"), "file-body-must-not-be-logged");
      seedTicket("t1", "s1", "dev-1");
      const cookie = await bootstrap(baseUrl, "t1", "s1");
      const post = (route: string, body: unknown) =>
        fetch(`${baseUrl}${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify(body),
        });

      const search = { rootPath: dir, session: "test", query: "a.txt", action: "start" };
      let response = await post("/api/file/search", search);
      expect(response.status).toBe(200);
      let result = (await response.json()) as { done: boolean };
      while (!result.done) {
        response = await post("/api/file/search", { ...search, action: "next" });
        result = (await response.json()) as { done: boolean };
      }
      expect(result).toMatchObject({ matches: [{ path: "a.txt" }] });
      expect((await post("/api/file/search", { ...search, action: "cancel" })).status).toBe(200);
      expect((await post("/api/file/search", { ...search, rootPath: path.dirname(dir) })).status).toBe(403);
      expect((await post("/api/file/list", { rootPath: dir, relativePath: "" })).status).toBe(200);
      expect((await post("/api/file/read", { rootPath: dir, relativePath: "a.txt" })).status).toBe(200);
      expect((await post("/api/file/read", { rootPath: dir, relativePath: "missing.txt" })).status).not.toBe(200);

      const fileRows = rows.filter((r) => r.action === "session.file");
      expect(fileRows.map((r) => ({ status: r.status, detail: r.detail }))).toEqual([
        { status: "success", detail: `op=read root=${JSON.stringify(dir)} path="a.txt"` },
        { status: "failure", detail: `op=read root=${JSON.stringify(dir)} path="missing.txt"` },
      ]);
      expect(fileRows[0]).toMatchObject({ deviceId: "dev-1", pairId: "pair-dev-1" });
      expect(JSON.stringify(rows)).not.toContain("file-body-must-not-be-logged");
    });
  });

  test("SSH file actions of a mobile session are audited with the host and the path, never content", async () => {
    await withAuditedServer({}, async ({ baseUrl, rows, sshFileCalls, seedTicket }) => {
      seedTicket("t1", "s1", "dev-1");
      const cookie = await bootstrap(baseUrl, "t1", "s1");
      const post = (route: string, body: unknown) =>
        fetch(`${baseUrl}${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify(body),
        });

      const listed = await post("/api/ssh-file/list", { workspaceId: "ws1", panelId: "tab", path: "/docs" });
      expect(listed.status).toBe(200);
      expect(sshFileCalls).toEqual([{ op: "list", body: expect.anything(), mobile: true }]);
      expect(
        rows.filter((r) => r.action === "session.file").map((r) => ({ status: r.status, detail: r.detail })),
      ).toEqual([{ status: "success", detail: 'op=sftp-list root="Test host" path="/docs"' }]);
    });
  });

  test("a mobile session cannot download over SSH: refused before the runtime, nothing recorded as done", async () => {
    await withAuditedServer({}, async ({ baseUrl, sshFileCalls, seedTicket }) => {
      seedTicket("t1", "s1", "dev-1");
      const cookie = await bootstrap(baseUrl, "t1", "s1");
      const res = await fetch(`${baseUrl}/api/ssh-file/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ workspaceId: "ws1", panelId: "tab", remotePaths: ["/a"], localDir: "/tmp" }),
      });
      expect(res.status).toBe(403);
      expect(sshFileCalls).toEqual([]);
    });
  });

  test("an SSH file failure keeps its code and conflicts, and is never a 401", async () => {
    await withAuditedServer({}, async ({ baseUrl, rows, seedTicket }) => {
      seedTicket("t1", "s1", "dev-1");
      const cookie = await bootstrap(baseUrl, "t1", "s1");
      const res = await fetch(`${baseUrl}/api/ssh-file/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ workspaceId: "ws1", panelId: "tab", localPaths: ["/x"], remoteDir: "/docs" }),
      });
      expect(res.status, await res.clone().text()).toBe(409);
      expect(await res.json()).toEqual({
        error: "1 item already exists.",
        sshFileError: { code: "conflict", conflicts: ["/docs/a.txt"] },
      });
      expect(rows.filter((r) => r.action === "session.file").map((r) => r.status)).toEqual(["failure"]);
    });
  });

  test("a phone writes the installation note and the audit row holds the operation and byte count, never the text", async () => {
    await withAuditedServer({}, async ({ baseUrl, rows, seedTicket }) => {
      seedTicket("t1", "s1", "dev-1");
      const cookie = await bootstrap(baseUrl, "t1", "s1");
      const post = (route: string, body: unknown) =>
        fetch(`${baseUrl}${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify(body),
        });

      const read = await post("/api/sidebar-notes/installation/get", {});
      expect(read.status).toBe(200);
      expect(await read.json()).toMatchObject({ installationName: "test-host" });

      const saved = await post("/api/sidebar-notes/installation/save", {
        text: "h\u00e9llo secret",
        expectedRevision: 0,
      });
      expect(saved.status).toBe(200);
      expect((await post("/api/sidebar-notes/installation/save", { text: "stale", expectedRevision: 0 })).status).toBe(
        409,
      );
      expect((await post("/api/sidebar-notes/installation/undo", { expectedRevision: 1 })).status).toBe(200);

      expect(
        rows.filter((r) => r.action === "session.note").map((r) => ({ status: r.status, detail: r.detail })),
      ).toEqual([
        { status: "success", detail: "op=save scope=installation bytes=13" },
        { status: "failure", detail: "op=save scope=installation bytes=5" },
        { status: "success", detail: "op=undo scope=installation bytes=13" },
      ]);
      expect(JSON.stringify(rows)).not.toContain("secret");
    });
  });

  test("a JSON body split inside a multibyte character arrives intact", async () => {
    await withAuditedServer({}, async ({ baseUrl }) => {
      const text = "Příliš žluťoučký kůň";
      const bytes = Buffer.from(JSON.stringify({ text, expectedRevision: 0 }));
      const cut = bytes.indexOf(Buffer.from("ž")) + 1;
      const reply = await new Promise<string>((resolve, reject) => {
        const req = http.request(
          `${baseUrl}/api/sidebar-notes/installation/save?token=unused-master-token`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Strideterm-Client-Id": "client-abcdef12" },
          },
          (res) => {
            let out = "";
            res.setEncoding("utf8");
            res.on("data", (d: string) => (out += d));
            res.on("end", () => resolve(out));
          },
        );
        req.on("error", reject);
        req.write(bytes.subarray(0, cut));
        setTimeout(() => req.end(bytes.subarray(cut)), 50);
      });
      expect(JSON.parse(reply).note.text).toBe(text);
    });
  });

  test("an installation note save by a master-token client records nothing, and an audit failure does not break the save", async () => {
    await withAuditedServer({}, async ({ baseUrl, rows }) => {
      const res = await fetch(`${baseUrl}/api/sidebar-notes/installation/save?token=unused-master-token`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Strideterm-Client-Id": "client-abcdef12" },
        body: JSON.stringify({ text: "x", expectedRevision: 0 }),
      });
      expect(res.status, await res.clone().text()).toBe(200);
      expect(rows).toEqual([]);
    });
    await withAuditedServer({ auditThrows: true }, async ({ baseUrl, seedTicket }) => {
      seedTicket("t1", "s1", "dev-1");
      const cookie = await bootstrap(baseUrl, "t1", "s1");
      const res = await fetch(`${baseUrl}/api/sidebar-notes/installation/save`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ text: "x", expectedRevision: 0 }),
      });
      expect(res.status).toBe(200);
    });
  });

  test("a master-token client (not a phone) reaches the SSH download route and leaves no audit row", async () => {
    await withAuditedServer({}, async ({ baseUrl, rows, sshFileCalls }) => {
      const res = await fetch(`${baseUrl}/api/ssh-file/download?token=unused-master-token`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Strideterm-Client-Id": "client-abcdef12" },
        body: JSON.stringify({ workspaceId: "ws1", panelId: "tab", remotePaths: ["/a"], localDir: "/tmp" }),
      });
      expect(res.status).toBe(200);
      expect(sshFileCalls).toEqual([{ op: "download", body: expect.anything(), mobile: false }]);
      expect(rows).toEqual([]);
    });
  });

  test("a file read with the master token records nothing", async () => {
    await withAuditedServer({}, async ({ baseUrl, dir, rows }) => {
      await fs.writeFile(path.join(dir, "a.txt"), "x");
      const res = await fetch(`${baseUrl}/api/file/read?token=unused-master-token`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Strideterm-Client-Id": "client-abcdef12" },
        body: JSON.stringify({ rootPath: dir, relativePath: "a.txt" }),
      });
      expect(res.status).toBe(200);
      expect(rows).toEqual([]);
    });
  });

  test("a remote quick image preview returns image bytes instead of a host URL", async () => {
    await withAuditedServer({}, async ({ baseUrl, dir }) => {
      await fs.writeFile(path.join(dir, "a.avif"), Buffer.from([0, 1, 2]));
      const response = await fetch(`${baseUrl}/api/file/preview?token=unused-master-token`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Strideterm-Client-Id": "client-abcdef12" },
        body: JSON.stringify({ rootPath: dir, relativePath: "a.avif", quickView: true }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        kind: "image",
        mimeType: "image/avif",
        imageSrc: "data:image/avif;base64,AAEC",
      });
    });
  });

  test("a profile-bound desktop client can upload a binary file in chunks", async () => {
    await withAuditedServer({}, async ({ baseUrl, dir }) => {
      const post = (body: Record<string, unknown>, rootPath = dir) =>
        fetch(`${baseUrl}/api/file/upload?token=unused-master-token`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Strideterm-Client-Id": "client-abcdef12" },
          body: JSON.stringify({ ...body, rootPath }),
        });
      const begin = { action: "begin", parentPath: "", name: "upload.bin", size: 2 };
      expect((await post(begin, path.dirname(dir))).status).toBe(403);
      const started = await post(begin);
      expect(started.status).toBe(200);
      const { transferId } = (await started.json()) as { transferId: string };
      expect((await post({ action: "chunk", transferId, offset: 0, data: "AP8=" })).status).toBe(200);
      expect((await post({ action: "finish", transferId })).status).toBe(200);
      expect(await fs.readFile(path.join(dir, "upload.bin"))).toEqual(Buffer.from([0, 255]));
    });
  });

  test("a file write against a stale expectedMtimeMs is a 409, a fresh one succeeds", async () => {
    await withAuditedServer({}, async ({ baseUrl, dir }) => {
      await fs.writeFile(path.join(dir, "a.txt"), "x");
      const post = (route: string, body: unknown) =>
        fetch(`${baseUrl}${route}?token=unused-master-token`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Strideterm-Client-Id": "client-abcdef12" },
          body: JSON.stringify(body),
        });
      const read = (await (await post("/api/file/read", { rootPath: dir, relativePath: "a.txt" })).json()) as {
        mtimeMs: number;
      };
      const stale = await post("/api/file/write", {
        rootPath: dir,
        relativePath: "a.txt",
        content: "mine",
        expectedMtimeMs: read.mtimeMs - 1000,
      });
      expect(stale.status).toBe(409);
      expect(JSON.stringify(await stale.json())).toContain("FILE_CHANGED_ON_DISK");
      expect(await fs.readFile(path.join(dir, "a.txt"), "utf-8")).toBe("x");
      const fresh = await post("/api/file/write", {
        rootPath: dir,
        relativePath: "a.txt",
        content: "mine",
        expectedMtimeMs: read.mtimeMs,
      });
      expect(fresh.status).toBe(200);
      expect(typeof ((await fresh.json()) as { mtimeMs: number }).mtimeMs).toBe("number");
    });
  });

  test("a failing audit sink never breaks the session or the request", async () => {
    await withAuditedServer({ auditThrows: true }, async ({ baseUrl, port, dir, seedTicket }) => {
      await fs.writeFile(path.join(dir, "a.txt"), "x");
      seedTicket("t1", "s1", "dev-1");
      const cookie = await bootstrap(baseUrl, "t1", "s1");
      expect(cookie).toContain("strideterm_session=");
      const res = await fetch(`${baseUrl}/api/file/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ rootPath: dir, relativePath: "a.txt" }),
      });
      expect(res.status).toBe(200);
      const ws = await openSocket(`ws://127.0.0.1:${port}/ws`, { Cookie: cookie });
      ws.send(JSON.stringify({ type: "terminal:input", sessionId: "ws1:1", data: "x\r" }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(ws.readyState).toBe(WebSocket.OPEN);
      ws.close();
    });
  });
});
