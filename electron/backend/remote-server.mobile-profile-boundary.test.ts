import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { startRemoteServer } from "./remote-server.js";
import { setAllowedRootsResolver } from "./file-manager.js";
import type { RemoteClientRegistry } from "./remote-client-registry.js";

/**
 * A mobile session's profile is a boundary, not a filter on what the UI draws.
 * Two profiles ("home", "work") share one desktop; a phone is bound to "home".
 * Everything here goes through the real remote server with a real mobile cookie
 * minted by the ticket bootstrap, against a runtime whose every method records
 * its call — so "refused" means the runtime was never reached.
 */

const MASTER = "master-token-for-boundary-tests";
const ORIGIN = "https://example.trycloudflare.com";

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

interface Call {
  name: string;
  args: unknown[];
}

function makeRuntime(port: number, allowedMobileProfiles: string[] = ["home"]) {
  const payload = {
    meta: { appVersion: "test", capabilities: { telegramPreferencesAutosave: true } },
    appState: {
      settings: {
        remoteAccess: { enabled: true, host: "127.0.0.1", port, token: MASTER },
        integrations: {
          telegram: {
            connections: [
              { id: "tg-work", profileId: "work", enabled: true, botTokenRef: "cred:tg-work", chatId: "12345" },
            ],
          },
          jira: {
            connections: [
              { id: "jira-home", profileId: "home" },
              { id: "jira-work", profileId: "work" },
            ],
          },
          github: {
            connections: [
              { id: "gh-home", profileId: "home" },
              { id: "gh-work", profileId: "work" },
            ],
          },
          gitlab: {
            connections: [
              { id: "gl-home", profileId: "home", hostUrl: "https://gitlab.example", token: { scopes: ["api"] } },
              { id: "gl-work", profileId: "work", hostUrl: "https://gitlab.example", token: { scopes: ["api"] } },
            ],
          },
          gitea: {
            connections: [
              { id: "gt-home", profileId: "home" },
              { id: "gt-work", profileId: "work" },
            ],
          },
        },
      },
      profiles: [
        { id: "home", name: "Home", color: "#fff", workspaceIds: ["ws-home"] },
        { id: "work", name: "Work Secret Profile", color: "#000", workspaceIds: ["ws-work"] },
      ],
      workspaces: [
        { id: "ws-home", name: "Home repo", profileId: "home", cwd: "/home-root", panels: [{ id: "a" }] },
        { id: "ws-work", name: "Work repo", profileId: "work", cwd: "/work-root", panels: [{ id: "a" }] },
      ],
      windowSlots: [
        { id: "win-home", profileId: "home", activeWorkspaceId: "ws-home" },
        { id: "win-work", profileId: "work", activeWorkspaceId: "ws-work" },
      ],
    },
  };
  const gitlabSnapshot = {
    connections: payload.appState.settings.integrations.gitlab.connections.map(({ token: _token, ...c }) => c),
    inbox: { needsMyReview: [], myPullRequests: [], needsAttention: [] },
    pullRequests: {
      "gl-home:1:1": { prKey: "gl-home:1:1", connectionId: "gl-home", profileId: "home" },
      "gl-work:2:2": { prKey: "gl-work:2:2", connectionId: "gl-work", profileId: "work" },
    },
    reviewActivity: [],
    sync: {},
  };
  Object.assign(payload, { gitlab: gitlabSnapshot });
  const calls: Call[] = [];
  const handlers: Record<string, ((p: unknown) => void)[]> = {};
  let registry: RemoteClientRegistry | null = null;
  const base: Record<string, unknown> = {
    getPayload: () => payload,
    getInitialState: async () => payload,
    setRemoteInfo: () => undefined,
    listRemoteUrls: () => [],
    listMobileTicketOrigins: () => [ORIGIN],
    on: (channel: string, handler: (p: unknown) => void) => {
      (handlers[channel] ||= []).push(handler);
      return () => undefined;
    },
    setRemoteClientRegistry: (value: RemoteClientRegistry) => {
      registry = value;
    },
    isSshTestSessionId: (sessionId: unknown) => typeof sessionId === "string" && sessionId.startsWith("ssh-test:"),
    isPrivateSshOperationSessionId: (sessionId: unknown) =>
      typeof sessionId === "string" && /^(ssh-test:|ssh-transfer:)/.test(sessionId),
    isReviewAgentPreparationSessionId: (sessionId: unknown) =>
      typeof sessionId === "string" && sessionId.startsWith("review-agent-setup-") && sessionId.endsWith(":agent"),
    isMobileSessionStillAuthorized: (_deviceId: string, profileId: string) => allowedMobileProfiles.includes(profileId),
    isMobileSessionPaused: () => false,
    addMobileRemoteSessionRevoker: () => () => undefined,
    registerTerminalReplySource: () => () => undefined,
    consumeMobileWebSessionTicket: (ticketId: string, secret: string) =>
      ticketId === "ticket-home" && secret === "secret"
        ? {
            deviceId: "device-1",
            pairId: "pair-1",
            profileId: "home",
            allowedOrigin: ORIGIN,
            transport: "legacy" as const,
            requiredCapability: "remote.webSession" as const,
            expiresAt: Date.now() + 60_000,
          }
        : null,
  };
  // Routes that hand back `result.payload` need that shape, not the bare payload.
  base.updateSettings = (...args: unknown[]) => {
    calls.push({ name: "updateSettings", args });
    return { payload };
  };
  base.updateTelegramPreferences = (...args: unknown[]) => {
    calls.push({ name: "updateTelegramPreferences", args });
    return { payload };
  };
  base.activateTargetForRemoteClient = (clientId: string, profileId: string, workspaceId: string) => {
    calls.push({ name: "activateTargetForRemoteClient", args: [clientId, profileId, workspaceId] });
    if (!registry) throw new Error("Remote client registry is not initialized");
    registry.activateTarget(clientId, profileId, workspaceId, payload.appState);
  };
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push({ name, args });
      return undefined;
    };
  // Every method the test does not define itself is a recording no-op that answers with the
  // state payload — enough for a route that reaches it to answer 200.
  const runtime = new Proxy(base, {
    get(target, prop) {
      if (typeof prop !== "string" || prop === "then") return undefined;
      if (prop in target) return target[prop];
      const fn = record(prop);
      return (...args: unknown[]) => {
        fn(...args);
        return payload;
      };
    },
  });
  return { runtime, calls, payload, handlers, called: (name: string) => calls.filter((c) => c.name === name) };
}

type Fixture = ReturnType<typeof makeRuntime> & {
  port: number;
  base: string;
  close: () => Promise<void>;
  mobileCookie: () => Promise<string>;
};

const open: Fixture[] = [];

async function startFixture(allowedMobileProfiles?: string[]): Promise<Fixture> {
  const port = await getFreePort();
  const rt = makeRuntime(port, allowedMobileProfiles);
  const server = await startRemoteServer({
    runtime: rt.runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
    staticRoot: process.cwd(),
  });
  const fixture: Fixture = {
    ...rt,
    port,
    base: `http://127.0.0.1:${port}`,
    close: () => server.close(),
    mobileCookie: async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticketId: "ticket-home", secret: "secret" }),
        redirect: "manual",
      });
      expect(res.status).toBe(204);
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.get("cache-control")).toBe("no-store");
      return (res.headers.get("set-cookie") || "").split(";")[0];
    },
  };
  open.push(fixture);
  return fixture;
}

afterEach(async () => {
  while (open.length) await open.pop()!.close();
  setAllowedRootsResolver(() => []);
});

const post = (f: Fixture, route: string, cookie: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${f.base}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, ...headers },
    body: JSON.stringify(body),
  });

const tokenClient = (clientId: string, profileId?: string): Record<string, string> => ({
  Authorization: `Bearer ${MASTER}`,
  "X-Strideterm-Client-Id": clientId,
  ...(profileId ? { "X-Strideterm-Profile-Id": profileId } : {}),
});

describe("a mobile session is always served the profile-scoped v2 core", () => {
  test("GET /api/state with no protocol header omits the other profile", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    const res = await fetch(`${f.base}/api/state`, { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const text = await res.text();
    const core = JSON.parse(text) as { stateProtocol: number; appState: { workspaces: Array<{ id: string }> } };
    expect(core.stateProtocol).toBe(2);
    expect(core.appState.workspaces.map((w) => w.id)).toEqual(["ws-home"]);
    expect(text).not.toContain("Work repo");
    expect(text).not.toContain("/work-root");
  });

  test("a client-sent protocol 1, and a capability list without remote-core-v2, are ignored", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    const variants: Array<Record<string, string>> = [
      { "X-Strideterm-State-Protocol": "1" },
      { "X-Strideterm-Capabilities": "resource-details-v1" },
    ];
    for (const headers of variants) {
      const res = await fetch(`${f.base}/api/state?sp=1`, { headers: { Cookie: cookie, ...headers } });
      const core = (await res.json()) as { stateProtocol: number; appState: { workspaces: Array<{ id: string }> } };
      expect(core.stateProtocol, JSON.stringify(headers)).toBe(2);
      expect(core.appState.workspaces.map((w) => w.id)).toEqual(["ws-home"]);
    }
  });

  test("a master-token client with no protocol header still gets the legacy full payload (control)", async () => {
    const f = await startFixture();
    const res = await fetch(`${f.base}/api/state`, { headers: { Authorization: `Bearer ${MASTER}` } });
    const legacy = (await res.json()) as { appState: { workspaces: Array<{ id: string }> } };
    expect(legacy.appState.workspaces.map((w) => w.id)).toEqual(["ws-home", "ws-work"]);
  });

  test("the WebSocket of a mobile session gets no other profile either, with no ?sp=", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    const ws = new WebSocket(`ws://127.0.0.1:${f.port}/ws?rev=999`, { headers: { Cookie: cookie } });
    const frames: string[] = [];
    ws.on("message", (raw: Buffer) => frames.push(raw.toString()));
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });
    await new Promise((r) => setTimeout(r, 300));
    ws.close();
    const all = frames.join("\n");
    // `rev` differing from the server's makes the open handoff send one catch-up core.
    expect(all).toContain('"stateProtocol":2');
    expect(all).toContain("ws-home");
    expect(all).not.toContain("Work repo");
    expect(all).not.toContain("/work-root");
  });
});

describe("a mobile session and another profile's recovery candidates and audit rows", () => {
  const candidates = [
    { workspaceId: "ws-home", profileId: "home" },
    { workspaceId: "ws-work", profileId: "work" },
  ];
  async function fixtureWithCandidates() {
    const f = await startFixture();
    Object.assign(f.payload.meta, { recoveryCandidates: candidates });
    return f;
  }
  const listed = async (res: Response) =>
    (
      (await res.json()) as { meta: { recoveryCandidates: Array<{ workspaceId: string }> } }
    ).meta.recoveryCandidates.map((c) => c.workspaceId);

  test("the phone is sent only its own candidates; another viewer still gets all", async () => {
    const f = await fixtureWithCandidates();
    const cookie = await f.mobileCookie();
    const phone = await fetch(`${f.base}/api/state`, { headers: { Cookie: cookie } });
    expect(await listed(phone)).toEqual(["ws-home"]);
    const other = await fetch(`${f.base}/api/state`, { headers: tokenClient("home-tab", "home") });
    expect(await listed(other)).toEqual(["ws-home", "ws-work"]);
    expect(f.payload.meta).toHaveProperty("recoveryCandidates", candidates);
  });

  test("the phone cannot decide on another profile's candidate", async () => {
    const f = await fixtureWithCandidates();
    const cookie = await f.mobileCookie();
    const refused = await post(f, "/api/task-recovery/resolve", cookie, {
      decisions: { "ws-home": "skip", "ws-work": "skip" },
    });
    expect(refused.status).toBe(403);
    expect(f.called("resolveTaskRecovery")).toEqual([]);
    const own = await post(f, "/api/task-recovery/resolve", cookie, { decisions: { "ws-home": "skip" } });
    expect(own.status).toBe(200);
    expect(f.called("resolveTaskRecovery")).toHaveLength(1);
  });

  test("an unconfined viewer still decides across profiles", async () => {
    const f = await fixtureWithCandidates();
    const res = await fetch(`${f.base}/api/task-recovery/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...tokenClient("home-tab", "home") },
      body: JSON.stringify({ decisions: { "ws-work": "skip" } }),
    });
    expect(res.status).toBe(200);
    expect(f.called("resolveTaskRecovery")).toHaveLength(1);
  });

  test.each([
    ["/api/azure/audit-log/query", "queryAzureAuditLog"],
    ["/api/azure/audit-log/stats", "getAzureAuditStats"],
    ["/api/github/audit-log/query", "queryGitHubAuditLog"],
    ["/api/github/audit-log/stats", "getGitHubAuditStats"],
  ])("%s is scoped for the phone only", async (route, method) => {
    const f = await startFixture();
    await post(f, route, await f.mobileCookie(), {});
    await fetch(`${f.base}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...tokenClient("home-tab", "home") },
      body: "{}",
    });
    const [phone, other] = f.called(method);
    expect(phone.args[1]).toMatch(/^remote:/);
    expect(other.args[1]).toBeUndefined();
  });
});

describe("mobile remote target activation", () => {
  test("uses the mobile allowlist and remote-client registry without selecting a desktop window", async () => {
    const f = await startFixture(["home", "work"]);
    const cookie = await f.mobileCookie();
    const slotsBefore = JSON.stringify(f.payload.appState.windowSlots);
    const activate = (body: unknown) => post(f, "/api/remote-client/target/activate", cookie, body);

    const allowed = await activate({ profileId: "work", workspaceId: "ws-work" });
    expect(allowed.status).toBe(200);
    expect(f.called("activateTargetForRemoteClient")).toHaveLength(1);
    expect(f.called("activateTargetForRemoteClient")[0].args.slice(1)).toEqual(["work", "ws-work"]);
    const selected = await fetch(`${f.base}/api/state`, { headers: { Cookie: cookie } });
    expect((await selected.json()).remoteClient).toMatchObject({
      profileId: "work",
      activeWorkspaceId: "ws-work",
    });

    const callsBeforeInvalidRequests = f.called("activateTargetForRemoteClient").length;
    expect((await activate({ profileId: "work", workspaceId: 42 })).status).toBe(400);
    expect((await activate({ profileId: "home", workspaceId: "ws-work" })).status).toBe(400);
    expect(f.called("activateTargetForRemoteClient")).toHaveLength(callsBeforeInvalidRequests + 1);

    const selectedAfterFailures = await fetch(`${f.base}/api/state`, { headers: { Cookie: cookie } });
    expect((await selectedAfterFailures.json()).remoteClient).toMatchObject({
      profileId: "work",
      activeWorkspaceId: "ws-work",
    });
    expect(JSON.stringify(f.payload.appState.windowSlots)).toBe(slotsBefore);
  });

  test("rejects a profile outside the paired device's allowlist before runtime mutation", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    const denied = await post(f, "/api/remote-client/target/activate", cookie, {
      profileId: "work",
      workspaceId: "ws-work",
    });
    expect(denied.status).toBe(403);
    expect(f.called("activateTargetForRemoteClient")).toEqual([]);
    const state = await fetch(`${f.base}/api/state`, { headers: { Cookie: cookie } });
    expect((await state.json()).remoteClient).toMatchObject({
      profileId: "home",
      activeWorkspaceId: "ws-home",
    });
  });
});

describe("Telegram preference route", () => {
  test("passes the bound slot to runtime and returns a sanitized remote payload", async () => {
    const f = await startFixture();
    const response = await fetch(`${f.base}/api/telegram/preferences`, {
      method: "POST",
      headers: { ...tokenClient("work-browser", "work"), "Content-Type": "application/json" },
      body: JSON.stringify({ id: "tg-work", notificationsEnabled: false }),
    });
    expect(response.status).toBe(200);
    expect(f.called("updateTelegramPreferences")).toEqual([
      {
        name: "updateTelegramPreferences",
        args: [{ id: "tg-work", notificationsEnabled: false }, "remote:token-client:work-browser"],
      },
    ]);
    const result = await response.json();
    expect(result.appState.settings.remoteAccess.token).toBe("");
    expect(result.meta.capabilities.telegramPreferencesAutosave).toBe(true);
    expect(result.appState.settings.integrations.telegram.connections).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("tg-work");

    const v2Response = await fetch(`${f.base}/api/telegram/preferences`, {
      method: "POST",
      headers: {
        ...tokenClient("work-browser", "work"),
        "X-Strideterm-State-Protocol": "2",
        "X-Strideterm-Capabilities": "remote-core-v2",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: "tg-work", enabled: false }),
    });
    expect(v2Response.status).toBe(200);
    const v2Result = await v2Response.json();
    expect(v2Result.stateProtocol).toBe(2);
    expect(v2Result.appState.settings.integrations.telegram.connections).toEqual([]);
    expect(JSON.stringify(v2Result)).not.toContain("tg-work");
  });
});

test("Jira inbox creation takes a live grant and the authenticated phone's profile", async () => {
  const f = await startFixture();
  const cookie = await f.mobileCookie();
  const capabilities: string[] = [];
  f.runtime.getMobileAttachmentContext = () => ({ device: { capabilities } });
  const route = "/api/jira/ensure-workspace";
  const slots = structuredClone(f.payload.appState.windowSlots);
  expect((await post(f, route, cookie, {})).status).toBe(403);
  capabilities.push("remote.webSession");
  expect((await post(f, route, cookie, { profileId: "work" })).status).toBe(403);
  expect((await post(f, route, cookie, { profileId: "home" })).status).toBe(400);
  expect((await post(f, route, cookie, { cwd: "unexpected" })).status).toBe(400);
  expect((await post(f, route, cookie, {}, { "X-Strideterm-Profile-Id": "work" })).status).toBe(200);
  expect(f.called("jiraMobileEnsureWorkspace").map((call) => call.args)).toEqual([["home", cookie.split("=")[1]]]);
  expect(f.called("jiraRemoteEnsureWorkspace")).toEqual([]);
  expect(f.payload.appState.windowSlots).toEqual(slots);
});

test("a phone can restart a terminal only in its current profile, even when paired for both", async () => {
  const f = await startFixture(["home", "work"]);
  const cookie = await f.mobileCookie();
  const route = "/api/terminal/restart";
  for (const sessionId of ["ws-work:a", "unknown:a", "ssh-test:a", "review-agent-setup-1:agent"]) {
    expect((await post(f, route, cookie, { sessionId })).status).toBe(403);
  }
  expect(f.called("restartSession")).toEqual([]);
  expect((await post(f, route, cookie, { sessionId: "ws-home:a", agentSignIn: true })).status).toBe(200);
  expect(f.called("restartSession").map((call) => call.args)).toEqual([
    ["ws-home:a", { mobileProfileId: "home", sshPasswordSignIn: false }],
  ]);
});

test("a phone can send feedback and resend instructions only for its own tasks with task.control", async () => {
  const f = await startFixture();
  const cookie = await f.mobileCookie();
  const capabilities: string[] = [];
  f.runtime.getMobileAttachmentContext = () => ({ device: { capabilities } });
  for (const [route, method, params] of [
    ["/api/task/reject-verdict", "rejectTaskVerdict", { feedback: "Try again" }],
    ["/api/task/resend-instruction", "resendTaskInstruction", { role: "judge" }],
  ] as const) {
    const body = { workspaceId: "ws-home", ...params };
    expect((await post(f, route, cookie, body)).status).toBe(403);
    capabilities.push("task.control");
    expect((await post(f, route, cookie, { ...body, workspaceId: "ws-work" })).status).toBe(403);
    expect((await post(f, route, cookie, { ...body, workspaceId: ["ws-work"] })).status).toBe(400);
    expect((await post(f, route, cookie, body)).status).toBe(200);
    expect(f.called(method).map((call) => call.args)).toEqual([
      ["ws-home", Object.values(params)[0], `remote:${cookie.split("=")[1]}`],
    ]);
    capabilities.pop();
  }
});

test("only a paired phone with task control can edit its own idle task settings", async () => {
  const f = await startFixture();
  const cookie = await f.mobileCookie();
  const route = "/api/task/update-settings";
  const workerProvider = { providerId: "codex", model: "" };
  const body = { workspaceId: "ws-home", workerProvider, maxRounds: 6 };
  const capabilities: string[] = [];
  f.runtime.getMobileAttachmentContext = () => ({ device: { capabilities } });
  expect((await post(f, route, cookie, body)).status).toBe(403);
  capabilities.push("task.control");
  expect((await post(f, route, "", body, tokenClient("tasks-browser", "home"))).status).toBe(403);
  expect((await post(f, route, cookie, { ...body, workspaceId: "ws-work" })).status).toBe(403);
  for (const extra of [{ skipPermissions: true }, { extra: { flag: true } }]) {
    expect((await post(f, route, cookie, { ...body, workerProvider: { ...workerProvider, ...extra } })).status).toBe(
      400,
    );
  }
  expect((await post(f, route, cookie, { ...body, maxRounds: 0 })).status).toBe(400);
  expect(f.called("updateTaskSettings")).toHaveLength(0);
  expect((await post(f, route, cookie, body)).status).toBe(200);
  expect(f.called("updateTaskSettings")[0].args).toEqual(["ws-home", body, `remote:${cookie.split("=")[1]}`]);
});

test("mobile GitHub job logs and check details use the phone's viewer", async () => {
  const f = await startFixture();
  const cookie = await f.mobileCookie();
  const job = {
    connectionId: "gh-home",
    repository: "acme/widgets",
    runId: 50,
    attempt: 1,
    jobId: 55,
    headSha: "a".repeat(40),
  };
  const check = { prKey: "gh-home:acme/widgets:1", checkRunId: 55, expectedHeadSha: job.headSha, includeLog: true };
  const logRoute = "/api/github/actions-job-log";
  expect((await post(f, logRoute, cookie, { ...job, connectionId: "gh-work" })).status).toBe(403);
  expect((await post(f, logRoute, cookie, job)).status).toBe(200);
  expect((await post(f, "/api/github/check-detail", cookie, check)).status).toBe(200);
  const viewerId = `remote:${cookie.split("=")[1]}`;
  expect(f.called("getGitHubActionsJobLog").map((call) => call.args.slice(0, 2))).toEqual([[job, viewerId]]);
  expect(f.called("getGitHubCheckDetail").map((call) => call.args.slice(0, 2))).toEqual([[check, viewerId]]);
});

test("GitHub issue comments are scoped to a paired phone and cannot edit or close issues", async () => {
  const f = await startFixture();
  const cookie = await f.mobileCookie();
  const route = "/api/github/issues/comment";
  const target = {
    connectionId: "gh-home",
    repository: "acme/widgets",
    number: 42,
    issueId: "100",
    expectedUpdatedAt: "2026-03-03T09:00:00Z",
  };
  const request = { ...target, action: "comment", body: "Reviewed the report.", expectedCommentCount: 2 };
  expect((await post(f, route, "", request, tokenClient("gh-browser", "home"))).status).toBe(403);
  expect((await post(f, route, cookie, { ...request, connectionId: "gh-work" })).status).toBe(403);
  expect((await post(f, route, cookie, { ...target, action: "close", reason: "completed" })).status).toBe(400);
  expect((await post(f, route, cookie, request)).status).toBe(200);
  const viewerId = `remote:${cookie.split("=")[1]}`;
  expect(f.called("updateGitHubIssue").map((call) => call.args)).toEqual([[request, viewerId, "mobile"]]);
});

test.each([
  ["/api/github/issues/create", "createGitHubIssue", "gh", { connectionId: "gh-home", repository: "acme/widgets" }],
  ["/api/gitlab/issues/create", "createGitLabIssue", "gl", { connectionId: "gl-home", projectId: 42 }],
])("%s is open to a paired phone only, for its own profile", async (route, method, prefix, target) => {
  const f = await startFixture();
  const cookie = await f.mobileCookie();
  const request = { ...target, title: "A new issue", ...(prefix === "gh" ? { body: "" } : {}) };
  expect((await post(f, route, "", request, tokenClient("new-issue-browser", "home"))).status).toBe(403);
  expect((await post(f, route, cookie, { ...request, connectionId: `${prefix}-work` })).status).toBe(403);
  expect(f.called(method)).toEqual([]);
  expect((await post(f, route, cookie, request)).status).toBe(200);
  const viewerId = `remote:${cookie.split("=")[1]}`;
  expect(f.called(method).map((call) => call.args)).toEqual([[request, viewerId, "mobile"]]);
});

test("a phone creates a Gitea issue only on its own profile's connection", async () => {
  const f = await startFixture();
  const cookie = await f.mobileCookie();
  const request = { operation: "create-issue", repository: "acme/widgets", title: "A new issue", body: "" };
  const route = "/api/gitea/request";
  expect((await post(f, route, cookie, { ...request, connectionId: "gt-work" })).status).toBe(403);
  expect((await post(f, route, cookie, { ...request, connectionId: "gt-home" })).status).toBe(200);
  expect(f.called("giteaRequest")).toHaveLength(1);
});

test("review setup requires review.start and a parent and connection in the phone's profile", async () => {
  const f = await startFixture();
  const cookie = await f.mobileCookie();
  const capabilities: string[] = [];
  f.runtime.getMobileAttachmentContext = () => ({ device: { capabilities } });
  const route = "/api/review/agent-prepare";
  const request = {
    parentWorkspaceId: "ws-home",
    provider: "github",
    connectionId: "gh-home",
    owner: "acme",
    repo: "widgets",
    panelId: "a",
    idempotencyKey: "prepare-1",
  };
  expect((await post(f, route, cookie, request)).status).toBe(403);
  capabilities.push("review.start");
  expect((await post(f, route, cookie, { ...request, parentWorkspaceId: "ws-work" })).status).toBe(403);
  expect((await post(f, route, cookie, { ...request, connectionId: "gh-work" })).status).toBe(403);
  expect((await post(f, route, cookie, request)).status).toBe(200);
  expect(f.called("startReviewAgentPreparation").map((call) => call.args)).toEqual([
    [request, `remote:${cookie.split("=")[1]}`],
  ]);
});

describe("routes a mobile session may not call", () => {
  const DENIED: Array<[string, string, Record<string, unknown>]> = [
    ["/api/remote/token/regenerate", "regenerateRemoteToken", {}],
    ["/api/tunnel/create", "createCloudflareTunnel", {}],
    ["/api/tunnel/stop", "stopCloudflareTunnel", {}],
    ["/api/telegram/preferences", "updateTelegramPreferences", { id: "tg", enabled: true }],
    ["/api/telegram/save-connection", "saveTelegramConnection", { connection: { chatId: "1", botToken: "x" } }],
    ["/api/profile/delete", "deleteProfile", { profileId: "work" }],
    ["/api/profile/save", "saveProfile", { profile: { id: "x" } }],
    ["/api/claude-hook/configure", "configureClaudeHook", {}],
    ["/api/docker/action", "dockerAction", { containerId: "c" }],
    ["/api/docker/image/remove", "removeDockerImage", {}],
    [
      "/api/docker/shell/open",
      "dockerShellOpen",
      { sessionId: "s", containerId: "c", backendId: "b", contextName: "x" },
    ],
    ["/api/azure/save-connection", "saveAzureConnection", { connection: { id: "a" } }],
    ["/api/github/delete-connection", "deleteGitHubConnection", { connectionId: "g" }],
    ["/api/gitlab/save-connection", "saveGitLabConnection", { connection: { hostUrl: "https://gitlab.example" } }],
    ["/api/gitlab/delete-connection", "deleteGitLabConnection", { connectionId: "gl-home" }],
    ["/api/gitlab/verify-connection", "verifyGitLabConnection", { connection: { hostUrl: "https://gitlab.example" } }],
    ["/api/session/activate", "activateSession", { sessionId: "ws-home:a" }],
  ];

  test.each(DENIED)("POST %s answers 403 and never reaches the runtime", async (route, method) => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    const res = await post(f, route, cookie, DENIED.find(([r]) => r === route)![2]);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { reason?: string }).reason).toBe("route-not-available-to-mobile");
    if (method) expect(f.called(method)).toEqual([]);
  });

  test("the same route is still available to a master-token client (control)", async () => {
    const f = await startFixture();
    const res = await fetch(`${f.base}/api/remote/token/regenerate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(f.called("regenerateRemoteToken")).toHaveLength(1);
  });

  test("settings/update without a web session grant allows only terminal zoom", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    const allowed = await post(f, "/api/settings/update", cookie, {
      settings: { terminalFontSizeRemote: 14 },
    });
    expect(allowed.status).toBe(200);
    expect(f.called("updateSettings").map((call) => call.args[0])).toEqual([{ terminalFontSizeRemote: 14 }]);

    for (const body of [
      { settings: { terminalFontSizeLocal: 14 } },
      { settings: { externalEditor: "x" } },
      { settings: { terminalFontSizeRemote: 14, externalEditor: "x" } },
      { settings: { terminalFontSizeRemote: 7 } },
      { settings: { terminalFontSizeRemote: 14 }, workspaceId: "ws-home" },
    ]) {
      expect((await post(f, "/api/settings/update", cookie, body)).status).toBe(403);
    }
    expect(f.called("updateSettings")).toHaveLength(1);
  });

  test("a phone can start, stop and restart containers and Compose groups with the web session grant", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    f.runtime.getMobileAttachmentContext = () => ({ device: { capabilities: ["remote.webSession"] } });
    const target = { backendId: "local", contextName: "default" };
    for (const action of ["start", "stop", "restart", "remove"]) {
      const expected = action === "remove" ? 403 : 200;
      expect((await post(f, "/api/docker/action", cookie, { ...target, action, containerId: "web" })).status).toBe(
        expected,
      );
      expect(
        (await post(f, "/api/docker/compose-action", cookie, { ...target, action, projectName: "project" })).status,
      ).toBe(expected);
    }
    for (const method of ["dockerAction", "dockerComposeAction"]) {
      expect(f.called(method).map((call) => call.args[0])).toEqual(["start", "stop", "restart"]);
    }
  });

  test("a paired phone can update the exposed host settings and see hook status", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    f.runtime.getMobileAttachmentContext = () => ({ device: { capabilities: ["remote.webSession"] } });
    const settings = {
      git: { ui: { showAllActions: true } },
      notifications: { agentTopic: false },
      tabTemplates: [{ id: "shell", title: "Shell", command: "sh", icon: "s" }],
      tabTemplatesBase: [],
    };
    expect((await post(f, "/api/settings/update", cookie, { settings })).status).toBe(200);
    expect(f.called("updateSettings")[0].args[0]).toEqual(settings);
    expect(
      (
        await post(f, "/api/settings/update", cookie, {
          settings: { ...settings, notifications: { autoApprovePermissions: true } },
        })
      ).status,
    ).toBe(403);
    expect((await post(f, "/api/claude-hook/status", cookie, {})).status).toBe(200);
    expect(f.called("getClaudeHookStatus")).toHaveLength(1);
    expect((await post(f, "/api/claude-hook/configure", cookie, {})).status).toBe(403);
  });

  test("a target of another profile is refused on routes that are otherwise allowed", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    const foreign = await post(f, "/api/task/stop", cookie, { workspaceId: "ws-work" });
    expect(foreign.status).toBe(403);
    expect(((await foreign.json()) as { reason?: string }).reason).toBe("target-outside-profile");
    expect(f.called("stopTask")).toEqual([]);
    const foreignGit = await post(f, "/api/git/refresh", cookie, { projectId: "ws-work" });
    expect(foreignGit.status).toBe(403);
    expect(f.called("refreshGitState")).toEqual([]);

    const own = await post(f, "/api/task/stop", cookie, { workspaceId: "ws-home" });
    expect(own.status).toBe(200);
    expect(f.called("stopTask")).toHaveLength(1);
    // The body was read by the gate, then again by the route: the cache hands it over intact.
    expect(f.called("stopTask")[0].args[0]).toBe("ws-home");
  });

  test("creating a workspace with a client-generated id still works and runs as the phone's viewer", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    const res = await post(f, "/api/workspace/save", cookie, {
      workspace: { id: "workspace-brand-new", name: "New", cwd: "/somewhere/new" },
    });
    expect(res.status).toBe(200);
    const [call] = f.called("saveWorkspace");
    expect(call.args[1]).toMatch(/^remote:/);
  });
});

describe("file roots follow the caller's profile", () => {
  async function withRoots() {
    // realpath: on macOS os.tmpdir() is under /var, which the file manager refuses as a system path.
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "boundary-files-")));
    const homeRoot = path.join(dir, "home");
    const workRoot = path.join(dir, "work");
    await fs.mkdir(homeRoot);
    await fs.mkdir(workRoot);
    await fs.writeFile(path.join(homeRoot, "note.txt"), "home note");
    await fs.writeFile(path.join(workRoot, "secret.txt"), "work secret");
    const byProfile: Record<string, string[]> = { home: [homeRoot], work: [workRoot] };
    setAllowedRootsResolver((profile) => (profile ? byProfile[profile] || [] : [homeRoot, workRoot]));
    return { dir, homeRoot, workRoot };
  }

  test("a mobile session reads its own profile's files and is refused another's", async () => {
    const { dir, homeRoot, workRoot } = await withRoots();
    try {
      const f = await startFixture();
      const cookie = await f.mobileCookie();
      const own = await post(f, "/api/file/read", cookie, { rootPath: homeRoot, relativePath: "note.txt" });
      expect(own.status).toBe(200);
      expect(JSON.stringify(await own.json())).toContain("home note");
      const foreign = await post(f, "/api/file/read", cookie, { rootPath: workRoot, relativePath: "secret.txt" });
      expect(foreign.status).toBe(403);
      expect(await foreign.text()).not.toContain("work secret");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("a paired phone can create one folder under an existing directory in its profile", async () => {
    const { dir, homeRoot, workRoot } = await withRoots();
    try {
      const f = await startFixture();
      const cookie = await f.mobileCookie();
      const capabilities: string[] = [];
      f.runtime.getMobileAttachmentContext = () => ({ device: { capabilities } });
      const create = (rootPath: string, parentPath: string, name: string) =>
        post(f, "/api/file/create-dir", cookie, { rootPath, parentPath, name });
      expect((await create(homeRoot, "", "docs")).status).toBe(403);
      capabilities.push("remote.webSession");
      expect((await create(homeRoot, "", "docs")).status).toBe(200);
      const nested = await create(homeRoot, "docs", "Nová složka");
      expect(nested.status).toBe(200);
      expect(await nested.json()).toMatchObject({ entry: { kind: "directory", relativePath: "docs/Nová složka" } });
      expect(await fs.readdir(path.join(homeRoot, "docs", "Nová složka"))).toEqual([]);
      expect((await create(homeRoot, "docs", "Nová složka")).status).toBe(409);
      const attempts = f.called("recordMobileSessionAudit").map((call) => call.args[0]);
      const detail = `op=create-dir root=${JSON.stringify(homeRoot)} path="docs" name="Nová složka"`;
      for (const status of ["success", "failure"]) {
        expect(attempts).toContainEqual(expect.objectContaining({ action: "session.file", status, detail }));
      }
      expect((await create(homeRoot, "", "note.txt")).status).toBe(409);
      expect(await fs.readFile(path.join(homeRoot, "note.txt"), "utf8")).toBe("home note");
      for (const name of ["", ".", "..", "a/b", "a\\b", "../work/other"]) {
        expect((await create(homeRoot, "", name)).status, name).toBe(400);
      }
      expect((await create(homeRoot, "missing", "child")).ok).toBe(false);
      expect((await create(workRoot, "", "other")).status).toBe(403);
      expect((await create(homeRoot, "../work", "other")).ok).toBe(false);
      const link = path.join(homeRoot, "link");
      await fs.symlink(workRoot, link, "junction");
      expect((await create(homeRoot, "link", "other")).ok).toBe(false);
      expect((await create(link, "", "other")).ok).toBe(false);
      expect(await fs.readdir(workRoot)).toEqual(["secret.txt"]);
      expect((await fs.readdir(homeRoot)).sort()).toEqual(["docs", "link", "note.txt"]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("a paired phone can manage files only within the granted profile", async () => {
    const { dir, homeRoot, workRoot } = await withRoots();
    try {
      const f = await startFixture();
      const cookie = await f.mobileCookie();
      const capabilities: string[] = [];
      f.runtime.getMobileAttachmentContext = () => ({ device: { capabilities } });
      const file = (op: string, body: Record<string, unknown>) =>
        post(f, "/api/file/" + op, cookie, { rootPath: homeRoot, ...body });
      const note = { relativePath: "note.txt", content: "changed" };
      expect((await file("write", note)).status).toBe(403);
      capabilities.push("remote.webSession");
      expect((await file("write", { ...note, expectedMtimeMs: 1 })).status).toBe(409);
      expect((await file("write", note)).status).toBe(200);
      expect(await fs.readFile(path.join(homeRoot, "note.txt"), "utf8")).toBe("changed");
      expect((await file("create-file", { parentPath: "", name: "bad/name" })).status).toBe(400);
      expect((await file("create-file", { parentPath: "", name: "empty.txt" })).status).toBe(200);
      expect((await file("rename", { relativePath: "empty.txt", newName: "new.txt" })).status).toBe(200);
      expect((await file("copy", { fromPath: "note.txt", toPath: "copy.txt" })).status).toBe(200);
      expect((await file("move", { fromPath: "copy.txt", toPath: "moved.txt" })).status).toBe(200);
      expect((await file("git-ignore", { relativePath: "moved.txt" })).status).toBe(200);
      expect(await fs.readFile(path.join(homeRoot, ".gitignore"), "utf8")).toBe("/moved.txt\n");
      expect((await file("delete", { relativePath: "new.txt" })).status).toBe(200);
      await fs.mkdir(path.join(homeRoot, "folder"));
      const begin = await file("upload", { action: "begin", parentPath: "folder", name: "mobile.txt", size: 5 });
      expect(begin.status).toBe(200);
      const { transferId } = (await begin.json()) as { transferId: string };
      expect((await file("upload", { action: "chunk", transferId, offset: 0, data: "aGVsbG8=" })).status).toBe(200);
      expect((await file("upload", { action: "finish", transferId })).status).toBe(200);
      expect(await fs.readFile(path.join(homeRoot, "folder", "mobile.txt"), "utf8")).toBe("hello");
      expect(JSON.stringify(f.called("recordMobileSessionAudit"))).not.toContain("aGVsbG8=");
      expect((await file("delete", { relativePath: "." })).ok).toBe(false);
      expect((await file("delete", { rootPath: workRoot, relativePath: "secret.txt" })).status).toBe(403);
      expect((await file("write", { ...note, relativePath: "../work/secret.txt" })).ok).toBe(false);
      const link = path.join(homeRoot, "link");
      await fs.symlink(workRoot, link, "junction");
      expect((await file("write", { ...note, rootPath: link, relativePath: "secret.txt" })).ok).toBe(false);
      expect((await file("delete", { relativePath: "link/secret.txt" })).ok).toBe(false);
      if (process.platform !== "win32") {
        await fs.unlink(path.join(homeRoot, ".gitignore"));
        await fs.symlink(path.join(workRoot, "secret.txt"), path.join(homeRoot, ".gitignore"));
        expect((await file("git-ignore", { relativePath: "note.txt" })).ok).toBe(false);
        await fs.symlink(path.join(workRoot, "new.txt"), path.join(homeRoot, "missing.txt"));
        expect((await file("write", { ...note, relativePath: "missing.txt" })).ok).toBe(false);
        expect(await fs.readdir(workRoot)).toEqual(["secret.txt"]);
      }
      expect(await fs.readFile(path.join(workRoot, "secret.txt"), "utf8")).toBe("work secret");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("a bound remote client of another profile is scoped the same way", async () => {
    const { dir, homeRoot, workRoot } = await withRoots();
    try {
      const f = await startFixture();
      const headers = { ...tokenClient("work-browser", "work"), "Content-Type": "application/json" };
      const call = (rootPath: string, relativePath: string) =>
        fetch(`${f.base}/api/file/read?profileId=work`, {
          method: "POST",
          headers,
          body: JSON.stringify({ rootPath, relativePath }),
        });
      expect((await call(workRoot, "secret.txt")).status).toBe(200);
      expect((await call(homeRoot, "note.txt")).status).toBe(403);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("WebSocket writes are held to the caller's profile", () => {
  async function connect(f: Fixture, opts: { cookie?: string; clientId?: string; profileId?: string }) {
    const q = new URLSearchParams({ token: MASTER });
    if (opts.clientId) q.set("clientId", opts.clientId);
    if (opts.profileId) q.set("profileId", opts.profileId);
    const url = opts.cookie ? `ws://127.0.0.1:${f.port}/ws` : `ws://127.0.0.1:${f.port}/ws?${q.toString()}`;
    const ws = new WebSocket(url, opts.cookie ? { headers: { Cookie: opts.cookie } } : undefined);
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });
    return ws;
  }
  const settle = () => new Promise((r) => setTimeout(r, 250));
  const send = (ws: WebSocket, message: unknown) => ws.send(JSON.stringify(message));

  test("a bound client's terminal writes and resize for another profile's session are dropped", async () => {
    const f = await startFixture();
    const ws = await connect(f, { clientId: "home-tab", profileId: "home" });
    send(ws, { type: "terminal:input", sessionId: "ws-work:a", data: "rm -rf ~\n" });
    send(ws, { type: "terminal:submit", sessionId: "ws-work:a", text: "rm -rf ~" });
    send(ws, { type: "terminal:resize", sessionId: "ws-work:a", cols: 80, rows: 24 });
    await settle();
    expect(f.called("writeToSession")).toEqual([]);
    expect(f.called("submitToSession")).toEqual([]);
    expect(f.called("resizeSession")).toEqual([]);
    ws.close();
  });

  test("the same client's own profile still types and resizes (regression)", async () => {
    const f = await startFixture();
    const ws = await connect(f, { clientId: "home-tab", profileId: "home" });
    send(ws, { type: "terminal:input", sessionId: "ws-home:a", data: "ls\n" });
    send(ws, { type: "terminal:submit", sessionId: "ws-home:a", text: "echo hi" });
    send(ws, { type: "terminal:resize", sessionId: "ws-home:a", cols: 100, rows: 30 });
    await settle();
    expect(f.called("writeToSession")).toHaveLength(1);
    expect(f.called("submitToSession")).toHaveLength(1);
    expect(f.called("resizeSession")).toHaveLength(1);
    ws.close();
  });

  async function framesAfterEmit(f: Fixture, ws: WebSocket): Promise<string[]> {
    const seen: string[] = [];
    ws.on("message", (raw: Buffer) => {
      const frame = JSON.parse(raw.toString()) as { type: string; payload?: { sessionId?: string } };
      if (frame.type === "terminal:data" || frame.type === "terminal:exit") {
        seen.push(`${frame.type} ${frame.payload?.sessionId}`);
      }
    });
    await settle();
    for (const type of ["terminal:data", "terminal:exit"]) {
      for (const handler of f.handlers[type]) {
        handler({ sessionId: "ws-work:a", data: "w" });
        handler({ sessionId: "ws-home:a", data: "h" });
      }
    }
    await settle();
    return seen;
  }

  test("a phone socket that never subscribes gets only its own profile's terminal frames", async () => {
    const f = await startFixture();
    const ws = await connect(f, { cookie: await f.mobileCookie() });
    expect(await framesAfterEmit(f, ws)).toEqual(["terminal:data ws-home:a", "terminal:exit ws-home:a"]);
    ws.close();
  });

  test("an unconfined socket that never subscribes still gets every profile's terminal frames", async () => {
    const f = await startFixture();
    const ws = await connect(f, { clientId: "home-tab", profileId: "home" });
    expect(await framesAfterEmit(f, ws)).toEqual([
      "terminal:data ws-work:a",
      "terminal:data ws-home:a",
      "terminal:exit ws-work:a",
      "terminal:exit ws-home:a",
    ]);
    ws.close();
  });

  test("a message arriving after the server started closing is not dispatched", async () => {
    const f = await startFixture();
    const ws = await connect(f, { clientId: "home-tab", profileId: "home" });
    await settle();
    // A client that never reads the close frame keeps the server's socket in CLOSING.
    const transport = (ws as unknown as { _socket: net.Socket })._socket;
    transport.pause();
    const closed = f.close();
    send(ws, { type: "terminal:input", sessionId: "ws-home:a", data: "ls\n" });
    await settle();
    expect(f.called("writeToSession")).toEqual([]);
    ws.terminate();
    await closed;
    open.splice(open.indexOf(f), 1);
  });

  test("remote clients cannot write to ephemeral SSH test sessions", async () => {
    const f = await startFixture();
    const ws = await connect(f, {});
    send(ws, { type: "terminal:input", sessionId: "ssh-test:private", data: "whoami\n" });
    send(ws, { type: "terminal:submit", sessionId: "ssh-test:private", text: "whoami" });
    send(ws, { type: "terminal:resize", sessionId: "ssh-test:private", cols: 80, rows: 24 });
    await settle();
    expect(f.called("writeToSession")).toEqual([]);
    expect(f.called("submitToSession")).toEqual([]);
    expect(f.called("resizeSession")).toEqual([]);
    ws.close();
  });

  test("terminal:submit drops invalid payloads", async () => {
    const f = await startFixture();
    const ws = await connect(f, {});
    send(ws, { type: "terminal:submit", sessionId: "ws-home:a", text: 7 });
    await settle();
    expect(f.called("submitToSession")).toEqual([]);
    ws.close();
  });

  test("a mobile session cannot type into or resize another profile's session", async () => {
    const f = await startFixture();
    const ws = await connect(f, { cookie: await f.mobileCookie() });
    send(ws, { type: "terminal:input", sessionId: "ws-work:a", data: "\u0003" });
    send(ws, { type: "terminal:submit", sessionId: "ws-work:a", text: "blocked" });
    send(ws, { type: "terminal:resize", sessionId: "ws-work:a", cols: 80, rows: 24 });
    send(ws, { type: "terminal:input", sessionId: "ws-home:a", data: "pwd\n" });
    send(ws, { type: "terminal:submit", sessionId: "ws-home:a", text: "allowed" });
    await settle();
    expect(f.called("writeToSession").map((c) => c.args[0])).toEqual(["ws-home:a"]);
    expect(f.called("submitToSession").map((c) => c.args[0])).toEqual(["ws-home:a"]);
    expect(f.called("resizeSession")).toEqual([]);
    ws.close();
  });

  test("an unbound socket (master token, no client id) keeps reaching every session", async () => {
    const f = await startFixture();
    const ws = await connect(f, {});
    send(ws, { type: "terminal:input", sessionId: "ws-work:a", data: "echo\n" });
    await settle();
    expect(f.called("writeToSession").map((c) => c.args[0])).toEqual(["ws-work:a"]);
    ws.close();
  });

  test("docker shell write/resize: refused for a mobile session, unchanged for other clients", async () => {
    const f = await startFixture();
    const phone = await connect(f, { cookie: await f.mobileCookie() });
    send(phone, { type: "docker:shell:write", sessionId: "shell-1", data: "id\n" });
    send(phone, { type: "docker:shell:resize", sessionId: "shell-1", cols: 80, rows: 24 });
    await settle();
    expect(f.called("dockerShellWrite")).toEqual([]);
    expect(f.called("dockerShellResize")).toEqual([]);
    phone.close();

    const browser = await connect(f, { clientId: "home-tab", profileId: "home" });
    send(browser, { type: "docker:shell:write", sessionId: "shell-1", data: "id\n" });
    send(browser, { type: "docker:shell:resize", sessionId: "shell-1", cols: 80, rows: 24 });
    await settle();
    expect(f.called("dockerShellWrite")).toHaveLength(1);
    expect(f.called("dockerShellResize")).toHaveLength(1);
    browser.close();
  });
});

describe("Jira issue writes over the remote API", () => {
  const ref = (connectionId: string) => ({ connectionId, issueId: "10001", issueKey: "OPS-1" });
  const confirmation = { token: "t", intent: "User confirmed note", preview: "Hello" };
  const previewBody = (connectionId: string) => ({
    action: "comment",
    ref: ref(connectionId),
    body: "Hello",
    intent: "User confirmed note",
  });
  const executeBody = (connectionId: string) => ({
    action: "comment",
    ref: ref(connectionId),
    body: "Hello",
    confirmation,
  });

  test("a phone previews and executes in its own profile, as its own viewer", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    expect((await post(f, "/api/jira/write/preview", cookie, previewBody("jira-home"))).status).toBe(200);
    expect((await post(f, "/api/jira/write/execute", cookie, executeBody("jira-home"))).status).toBe(200);
    expect((await post(f, "/api/jira/transitions", cookie, { ref: ref("jira-home") })).status).toBe(200);
    expect((await post(f, "/api/jira/write/history", cookie, { connectionId: "jira-home" })).status).toBe(200);
    expect((await post(f, "/api/jira/write/reconcile", cookie, { journalId: "j-1" })).status).toBe(200);
    for (const name of [
      "jiraPreviewComment",
      "jiraExecuteComment",
      "jiraListTransitions",
      "jiraGetWriteHistory",
      "jiraReconcileWrite",
    ]) {
      const calls = f.called(name);
      expect(calls, name).toHaveLength(1);
      expect(String(calls[0].args[calls[0].args.length - 1]), name).toMatch(/^remote:/);
    }
  });

  test("a phone is refused another profile's connection before the runtime is reached", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    const refused = [
      await post(f, "/api/jira/write/preview", cookie, previewBody("jira-work")),
      await post(f, "/api/jira/write/execute", cookie, executeBody("jira-work")),
      await post(f, "/api/jira/transitions", cookie, { ref: ref("jira-work") }),
      await post(f, "/api/jira/write/history", cookie, { connectionId: "jira-work" }),
    ];
    expect(refused.map((res) => res.status)).toEqual([403, 403, 403, 403]);
    expect(f.calls.filter((c) => c.name.startsWith("jira"))).toEqual([]);
  });

  test("a malformed write is a 400 and never reaches the runtime", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    const bad = [
      await post(f, "/api/jira/write/preview", cookie, { ...previewBody("jira-home"), intent: "short" }),
      await post(f, "/api/jira/write/preview", cookie, { ...previewBody("jira-home"), action: "delete-issue" }),
      await post(f, "/api/jira/write/execute", cookie, { ...executeBody("jira-home"), confirmation: {} }),
      await post(f, "/api/jira/write/reconcile", cookie, { journalId: "j-1", extra: true }),
    ];
    expect(bad.map((res) => res.status)).toEqual([400, 400, 400, 400]);
    expect(f.calls.filter((c) => c.name.startsWith("jira"))).toEqual([]);
  });

  test("a caller without a bound session gets no viewer-less write", async () => {
    const f = await startFixture();
    const res = await fetch(`${f.base}/api/jira/write/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${MASTER}` },
      body: JSON.stringify(previewBody("jira-home")),
    });
    expect(res.status).toBe(400);
    expect(f.calls.filter((c) => c.name.startsWith("jira"))).toEqual([]);
  });
});

describe("GitLab over a mobile session", () => {
  test("a phone on profile home is refused profile work's connection, an unknown one and a foreign prKey (403)", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    const refused = [
      await post(f, "/api/gitlab/quickfix/list-repos", cookie, { connectionId: "gl-work" }),
      await post(f, "/api/gitlab/quickfix/list-repos", cookie, { connectionId: "gl-nobody" }),
      await post(f, "/api/gitlab/pull-request/seen", cookie, { prKey: "gl-work:2:2" }),
      await post(f, "/api/gitlab/rerun-check", cookie, { prKey: "gl-work:2:2", checkItem: { kind: "job" } }),
    ];
    expect(refused.map((res) => res.status)).toEqual([403, 403, 403, 403]);
    for (const res of refused) {
      expect(((await res.json()) as { reason?: string }).reason).toBe("target-outside-profile");
    }
    expect(f.calls.filter((c) => /GitLab|gitlab/.test(c.name))).toEqual([]);
  });

  test("its own profile's connection and PR still work, as its own viewer", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    expect((await post(f, "/api/gitlab/quickfix/list-repos", cookie, { connectionId: "gl-home" })).status).toBe(200);
    expect((await post(f, "/api/gitlab/pull-request/seen", cookie, { prKey: "gl-home:1:1" })).status).toBe(200);
    const [seen] = f.called("markGitLabPullRequestSeen");
    expect(String(seen.args[1])).toMatch(/^remote:/);
  });

  test("the job log and PR detail follow the PR's profile", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    const get = (route: string) => fetch(`${f.base}${route}`, { headers: { Cookie: cookie } });
    expect((await get("/api/gitlab/pull-request-detail?prKey=gl-home%3A1%3A1")).status).toBe(200);
    expect((await get("/api/gitlab/pull-request-detail?prKey=gl-work%3A2%3A2")).status).toBe(403);
    expect((await get("/api/gitlab/job-log?prKey=gl-home%3A1%3A1&jobId=9")).status).toBe(200);
    expect(f.called("readGitLabJobLog")).toHaveLength(1);
    // The job log is read as the caller's viewer, so the runtime re-checks the MR against that profile.
    expect(String(f.called("readGitLabJobLog")[0].args[1])).toMatch(/^remote:/);
    expect((await get("/api/gitlab/job-log?prKey=gl-work%3A2%3A2&jobId=9")).status).toBe(403);
    expect(f.called("readGitLabJobLog")).toHaveLength(1);
  });

  test("project pipeline logs are available through an existing profile connection", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    const route = "/api/gitlab/project-pipelines/job-log";
    const request = { connectionId: "gl-home", projectId: 7, pipelineId: 50, jobId: 55 };
    for (const connectionId of ["gl-work", "gl-unknown"]) {
      expect((await post(f, route, cookie, { ...request, connectionId })).status).toBe(403);
    }
    expect((await post(f, route, cookie, { ...request, maxBytes: 4 * 1024 * 1024 + 1 })).status).toBe(400);
    expect((await post(f, route, cookie, request)).status).toBe(200);
    const viewerId = `remote:${cookie.split("=")[1]}`;
    expect(f.called("readGitLabProjectJobLog").map((call) => call.args.slice(0, 2))).toEqual([[request, viewerId]]);
  });

  test("issue notes require a paired session and the phone's own profile connection", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    const route = "/api/gitlab/issues/comment";
    const request = { connectionId: "gl-home", projectId: 7, iid: 10, body: "Reviewed the report." };
    expect((await post(f, route, "", request, tokenClient("gl-browser", "home"))).status).toBe(403);
    expect((await post(f, route, cookie, { ...request, connectionId: "gl-work" })).status).toBe(403);
    expect((await post(f, route, cookie, { ...request, connectionId: "gl-unknown" })).status).toBe(403);
    expect((await post(f, route, cookie, { ...request, body: "" })).status).toBe(400);
    expect((await post(f, route, cookie, request)).status).toBe(200);
    const viewerId = `remote:${cookie.split("=")[1]}`;
    expect(f.called("commentGitLabIssue").map((call) => call.args)).toEqual([[request, viewerId, "mobile"]]);
  });

  test("the remote core a phone receives scopes the GitLab summary to its profile and carries no token", async () => {
    const f = await startFixture();
    const cookie = await f.mobileCookie();
    const res = await fetch(`${f.base}/api/state`, { headers: { Cookie: cookie } });
    const text = await res.text();
    const core = JSON.parse(text) as {
      gitlab: { connections: Array<{ id: string }> };
      appState: { settings: { integrations: { gitlab?: { connections: Array<Record<string, unknown>> } } } };
    };
    expect(core.gitlab.connections.map((c) => c.id)).toEqual(["gl-home"]);
    const settingsConnections = core.appState.settings.integrations.gitlab?.connections ?? [];
    expect(settingsConnections.every((c) => !("token" in c) && !("pat" in c))).toBe(true);
    // Settings connections are filtered per open profile by runtime.getPayload (this stub does not), so only the
    // provider summary is asserted for the profile here.
    expect(JSON.stringify(core.gitlab)).not.toContain("gl-work");
  });
});

test("Gitea Actions logs and issue notes use the phone's profile viewer", async () => {
  const f = await startFixture();
  const cookie = await f.mobileCookie();
  const route = "/api/gitea/request";
  const connectionId = "gt-home";
  const repository = "acme/widgets";
  const requests = [
    { operation: "job-log", connectionId, repository, runId: 50, jobId: 55 },
    { operation: "issue-comment", connectionId, repository, number: 10, body: "Reviewed the report." },
  ];
  for (const request of requests) {
    expect((await post(f, route, cookie, { ...request, connectionId: "gt-work" })).status).toBe(403);
    expect((await post(f, route, cookie, request)).status).toBe(200);
  }
  const viewerId = `remote:${cookie.split("=")[1]}`;
  expect(f.called("giteaRequest").map((call) => call.args)).toEqual(requests.map((request) => [request, viewerId]));
});

const issueTarget = {
  connectionId: "gh-home",
  repository: "acme/widgets",
  number: 42,
  issueId: "100",
  expectedUpdatedAt: "2026-03-03T09:00:00Z",
};
const gitLabIssue = { connectionId: "gl-home", projectId: 42, iid: 7, expectedUpdatedAt: "2026-03-03T09:00:00Z" };
const gitLabPipeline = {
  connectionId: "gl-home",
  projectId: 42,
  pipelineId: 9,
  expectedRef: "main",
  expectedSha: "a".repeat(40),
};
const pullRequestTarget = {
  workspaceId: "ws-new",
  connectionId: "gh-home",
  pullRequestUrl: "https://github.com/acme/widgets/pull/1",
};

test.each<[string, string, Record<string, unknown>]>([
  ["/api/github/issues/update", "updateGitHubIssue", { ...issueTarget, action: "close", reason: "completed" }],
  ["/api/github/issues/status", "setGitHubIssueStatus", { ...issueTarget, statusId: "done" }],
  [
    "/api/github/actions-command",
    "runGitHubActionsCommand",
    {
      connectionId: "gh-home",
      repository: "acme/widgets",
      runId: 50,
      attempt: 1,
      headSha: "a".repeat(40),
      action: "rerun-failed-jobs",
    },
  ],
  ["/api/github/pull-requests/labels", "githubUpdatePullRequestLabels", { ...pullRequestTarget, labels: ["bug"] }],
  [
    "/api/github/pull-requests/assignees",
    "githubUpdatePullRequestAssignees",
    { ...pullRequestTarget, assignees: ["octocat"] },
  ],
  [
    "/api/github/pull-requests/request-reviewer",
    "githubRequestPullRequestReviewer",
    { ...pullRequestTarget, reviewer: "octocat" },
  ],
  [
    "/api/github/pull-requests/follow",
    "setGitHubPullRequestFollow",
    { connectionId: "gh-home", reference: "acme/widgets#1", follow: true },
  ],
  ["/api/gitlab/issues/update", "updateGitLabIssue", { ...gitLabIssue, title: "Changed" }],
  ["/api/gitlab/issues/status", "setGitLabIssueStatus", { ...gitLabIssue, action: "close" }],
  [
    "/api/github/actions-command",
    "runGitHubActionsCommand",
    { connectionId: "gh-home", repository: "acme/widgets", action: "dispatch", workflowId: 5, ref: "main", inputs: {} },
  ],
  [
    "/api/gitlab/project-pipelines/run",
    "runGitLabProjectPipeline",
    { connectionId: "gl-home", projectId: 42, ref: "main", refKind: "branch", expectedSha: "a".repeat(40) },
  ],
  ["/api/gitlab/project-pipelines/retry", "retryGitLabProjectPipeline", gitLabPipeline],
  ["/api/gitlab/project-pipelines/cancel", "cancelGitLabProjectPipeline", gitLabPipeline],
  [
    "/api/gitlab/merge-requests/follow",
    "setGitLabMergeRequestFollow",
    { connectionId: "gl-home", reference: "group/project!7", follow: true },
  ],
])("%s is open to a paired phone only, for its own profile and exact fields", async (route, method, request) => {
  const f = await startFixture();
  const cookie = await f.mobileCookie();
  const otherProfile = String(request.connectionId).replace("-home", "-work");
  expect((await post(f, route, "", request, tokenClient("actions-browser", "home"))).status).toBe(403);
  expect((await post(f, route, cookie, { ...request, connectionId: otherProfile })).status).toBe(403);
  expect((await post(f, route, cookie, { ...request, unexpected: true })).status).toBe(400);
  expect(f.called(method)).toEqual([]);
  expect((await post(f, route, cookie, request)).status).toBe(200);
  const viewerId = `remote:${cookie.split("=")[1]}`;
  expect(f.called(method).map((call) => call.args.slice(1))).toEqual([[viewerId, "mobile"]]);
});
