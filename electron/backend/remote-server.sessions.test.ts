import type { RemoteClientRegistry } from "./remote-client-registry.js";
import { describe, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import { startRemoteServer } from "./remote-server.js";
import { getFreePort, readAuditLog } from "../../test/helpers/remote-server-harness.js";
import { listSourceFamily, readSourceFamily } from "../../test/helpers/source-family.js";

/** The `ipc-` family without the schemas: they name every channel, so they would satisfy "the desktop has it" alone. */
function readIpcHandlerSources(): string {
  return listSourceFamily("electron/backend/ipc.ts", "ipc-", 14)
    .filter((source) => !/ipc-schemas[^/\\]*$/.test(source.file))
    .map((source) => source.text)
    .join("\n");
}

describe("GET /api/approvals/audit-log", () => {
  /** Minimal runtime exposing just the approval-log reads plus the fields the
   *  server needs to bind and compose responses. */
  function makeApprovalRuntime(port: number, token: string) {
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token } },
        profiles: [{ id: "default", name: "Default", color: "#fff", workspaceIds: [] }],
        workspaces: [],
        windowSlots: [{ id: "win-1", profileId: "default", activeWorkspaceId: "" }],
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const queryCalls: any[] = [];
    return {
      queryCalls,
      runtime: {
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
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        queryApprovalAuditLog: (filters: any) => {
          queryCalls.push(filters);
          return {
            total: 1,
            entries: [
              {
                id: 1,
                timestamp: "2026-09-03T10:00:00.000Z",
                operation: "auto-approve",
                toolName: "Bash",
                summary: "Bash: chmod +x deploy.sh",
                workspaceId: "backend",
              },
            ],
          };
        },
        getApprovalAuditStats: () => ({ total: 1, writeCount: 1 }),
      },
    };
  }

  test("returns entries to an authorized caller and forwards its query filters", async () => {
    const port = await getFreePort();
    const token = "test-token";
    const { runtime, queryCalls } = makeApprovalRuntime(port, token);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/approvals/audit-log?limit=50&search=chmod`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { total?: number; entries?: unknown[] };
      expect(body.total).toBe(1);
      expect(body.entries).toHaveLength(1);
      expect(queryCalls[0]).toMatchObject({ limit: 50, search: "chmod" });
    } finally {
      await server.close();
    }
  });

  test("forwards the keyset cursors a remote back-fill pages with, and ignores junk ones", async () => {
    // The Notification Center on a phone pages its history with these; the
    // route is the only way they reach the store. Anything non-positive is no
    // cursor at all rather than a bound the store would have to defend
    // against — and neither one is a scope, so they cannot widen a read.
    const port = await getFreePort();
    const token = "test-token";
    const { runtime, queryCalls } = makeApprovalRuntime(port, token);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const good = await fetch(`http://127.0.0.1:${port}/api/approvals/audit-log?afterId=7&beforeId=42`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(good.status).toBe(200);
      expect(queryCalls.at(-1)).toMatchObject({ afterId: 7, beforeId: 42 });

      const junk = await fetch(`http://127.0.0.1:${port}/api/approvals/audit-log?afterId=nope&beforeId=-3`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(junk.status).toBe(200);
      expect(queryCalls.at(-1)?.afterId).toBeUndefined();
      expect(queryCalls.at(-1)?.beforeId).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  test("a master-token caller with no bound session reads the whole installation's trail", async () => {
    // Deliberate and documented: that token already grants every mutation on
    // every profile, so there is nothing left for scoping to protect, and a
    // machine-to-machine reader needs the complete view.
    const port = await getFreePort();
    const token = "test-token";
    const { runtime, queryCalls } = makeApprovalRuntime(port, token);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/approvals/audit-log`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      expect(queryCalls[0].profileId).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  test("a browser session's read is scoped to the profile it is bound to", async () => {
    // The leak this closes: a client open in profile B could read the
    // workspace, session, tool and command of every approval in profile A.
    // The live `approval:recorded` event was already scoped; the GET was not.
    const port = await getFreePort();
    const token = "test-token";
    const { runtime, queryCalls } = makeApprovalRuntime(port, token);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      // Bootstrap a real session the way a browser does, then read the cookie
      // back out and use it — that binding is what carries the profile.
      const bootstrap = await fetch(`http://127.0.0.1:${port}/?token=${token}`, { redirect: "manual" });
      const cookie = (bootstrap.headers.get("set-cookie") || "").split(";")[0];
      expect(cookie).toBeTruthy();

      const response = await fetch(`http://127.0.0.1:${port}/api/approvals/audit-log`, { headers: { cookie } });
      expect(response.status).toBe(200);
      // The server decides the scope from its own registry — never from a
      // query parameter, which a client could simply edit.
      expect(queryCalls.at(-1)?.profileId).toBe("default");

      const forged = await fetch(`http://127.0.0.1:${port}/api/approvals/audit-log?profileId=other`, {
        headers: { cookie },
      });
      expect(forged.status).toBe(200);
      expect(queryCalls.at(-1)?.profileId).toBe("default");
    } finally {
      await server.close();
    }
  });

  test("the stats endpoint answers an authorized caller", async () => {
    const port = await getFreePort();
    const token = "test-token";
    const { runtime } = makeApprovalRuntime(port, token);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/approvals/audit-log/stats`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ total: 1 });
    } finally {
      await server.close();
    }
  });

  test("there is no remote route that deletes from the trail", async () => {
    // Reading the record of an unattended bypass from a phone is fine.
    // ERASING it is not: the bypass runs on the desktop, its consequences land
    // there, and `autoApprovePermissions` itself is already blocked from
    // /api/settings/update for that reason. A source check rather than a
    // request, so a route added later fails here even before it is reachable.
    const src = readSourceFamily("electron/backend/remote-server.ts", "remote-", 16);
    expect(src).not.toContain("approvals/audit-log/delete");
    expect(src).not.toContain("deleteApprovalAuditEntries");

    // ...and the desktop DOES have one, so the assertion above is about where
    // the capability lives, not about it being missing everywhere.
    const ipc = readIpcHandlerSources();
    expect(ipc).toContain("approvals:audit-log:delete");
  });

  test("no remote route reaches the account surface at all", async () => {
    // Plan §8.2. Signing in, paying, revoking and deleting are acts whose consequences land at the
    // DESKTOP, and a password crossing a remote HTTP hop is a password in one more place than it
    // needs to be. A source check rather than a request, so a route added later fails here even
    // before it is reachable — the same discipline as the trail-delete assertion above.
    const src = readSourceFamily("electron/backend/remote-server.ts", "remote-", 16);
    for (const forbidden of [
      "account:sign-in:start",
      "account:sign-in:confirm",
      "account:sign-in:link",
      "account:checkout",
      "account:portal",
      "account:delete",
      "account:revoke",
      "accountBeginSignIn",
      "accountConfirmSignIn",
      "accountSubmitSignInLink",
      "accountOpenCheckout",
      "accountDelete",
      // Diagnostics too: what a remote caller could send from this machine, in this machine's name,
      // is this machine's own log.
      "account:diagnostics",
      "accountSubmitDiagnostics",
      "accountExportDiagnostics",
      "api/account",
    ]) {
      expect(src).not.toContain(forbidden);
    }

    // ...and the DESKTOP does have them, so the assertion above is about where the capability lives
    // rather than about it being missing everywhere.
    const ipc = readIpcHandlerSources();
    expect(ipc).toContain("account:sign-in:start");
    // The manual link paste is the sharpest of these: its payload is a live sign-in code. It exists
    // as ONE desktop IPC channel and has no remote counterpart at all.
    expect(ipc).toContain("account:sign-in:link");
    expect(ipc).toContain("account:checkout");
    expect(ipc).toContain("account:delete");
    expect(ipc).toContain("account:diagnostics:submit");
  });

  test("a POST to the read endpoint's path is not a delete in disguise", async () => {
    const port = await getFreePort();
    const token = "test-token";
    const { runtime } = makeApprovalRuntime(port, token);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/approvals/audit-log`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ all: true }),
      });
      expect(response.status).toBe(404);
    } finally {
      await server.close();
    }
  });

  test("requires a token — reading the approval trail is not public", async () => {
    const port = await getFreePort();
    const token = "test-token";
    const { runtime, queryCalls } = makeApprovalRuntime(port, token);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const noAuth = await fetch(`http://127.0.0.1:${port}/api/approvals/audit-log`);
      expect(noAuth.status).toBe(401);

      const wrongAuth = await fetch(`http://127.0.0.1:${port}/api/approvals/audit-log`, {
        headers: { Authorization: "Bearer wrong" },
      });
      expect(wrongAuth.status).toBe(401);

      expect(queryCalls).toHaveLength(0);
    } finally {
      await server.close();
    }
  });
});

describe("mobile session bootstrap (POST /api/mobile/session/bootstrap)", () => {
  function makeMobileRuntime(
    port: number,
    // The ticket record the fake answers with, or null. Deliberately the record shape rather than
    // `any`: these tests are about what the bootstrap route reads out of a consumed ticket, so the
    // fake has to be held to the same fields the real store returns.
    consumeMobileWebSessionTicket: (
      ticketId: string,
      secret: string,
      context: { transport: "relay" | "legacy"; origins: readonly string[] },
    ) => {
      deviceId: string;
      pairId: string;
      profileId: string;
      allowedOrigin: string;
      transport: "relay" | "legacy";
      requiredCapability: "remote.webSession";
      expiresAt: number;
    } | null,
  ) {
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: "unused-master-token" } },
        profiles: [
          { id: "default", name: "Default", color: "#fff", workspaceIds: [] },
          { id: "other", name: "Other", color: "#000", workspaceIds: [] },
        ],
        workspaces: [] as Array<Record<string, unknown>>,
        windowSlots: [],
      },
    };
    let activateProfileForRemoteClientCalls = 0;
    let registry: RemoteClientRegistry;
    return {
      getPayload: () => payload,
      getInitialState: async () => payload,
      setRemoteInfo: () => undefined,
      listRemoteUrls: () => [],
      listMobileTicketOrigins: () => ["https://example.trycloudflare.com"],
      on: () => () => undefined,
      writeToSession: () => undefined,
      submitToSession: () => undefined,
      resizeSession: () => undefined,
      setRemoteClientRegistry: (value: RemoteClientRegistry) => {
        registry = value;
      },
      consumeMobileWebSessionTicket,
      // Would succeed unconditionally if reached — used to prove the profile-switch block below
      // stops the request BEFORE this ever runs, not just because the stub happens to be absent.
      activateProfileForRemoteClient: async (clientId: string, profileId: string) => {
        activateProfileForRemoteClientCalls++;
        registry.activateProfile(clientId, profileId, payload.appState);
      },
      getActivateProfileForRemoteClientCalls: () => activateProfileForRemoteClientCalls,
    };
  }

  test("seeds an optional preferred panel only inside the ticket-bound workspace", async () => {
    const port = await getFreePort();
    const runtime = makeMobileRuntime(port, () => ({
      deviceId: "dev-1",
      pairId: "pair-1",
      profileId: "default",
      workspaceId: "workspace-1",
      allowedOrigin: "https://example.trycloudflare.com",
      transport: "legacy" as const,
      requiredCapability: "remote.webSession" as const,
      expiresAt: Date.now() + 60_000,
    }));
    runtime.getPayload().appState.workspaces.push(
      {
        id: "workspace-1",
        profileId: "default",
        panels: [
          { id: "shell-ž", command: "" },
          { id: "hosted", hostedBy: "files:files" },
        ],
      },
      { id: "another-workspace", profileId: "default", panels: [{ id: "another-tab" }] },
      { id: "another-profile", profileId: "other", panels: [{ id: "private-tab" }] },
    );
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const base = `http://127.0.0.1:${port}`;
      const forgedPeer = await fetch(`${base}/api/desktop-activity?profileId=default`, {
        method: "POST",
        headers: {
          "X-Strideterm-Peer-Session": "peer:forged-device:forged-client",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ at: Date.now(), ageMs: 0, phones: ["a".repeat(43)] }),
      });
      expect(forgedPeer.status).toBe(404);
      for (const [panelId, expectedSessionId] of [
        ["shell-ž", "workspace-1:shell-ž"],
        ["hosted", ""],
        ["another-tab", ""],
        ["private-tab", ""],
      ] as const) {
        const boot = await fetch(`${base}/api/mobile/session/bootstrap`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Strideterm-Preferred-Panel-Id": encodeURIComponent(panelId),
          },
          body: JSON.stringify({ ticketId: "ticket", secret: "secret" }),
        });
        expect(boot.status).toBe(204);
        const cookie = (boot.headers.get("set-cookie") || "").split(";")[0]!;
        const res = await fetch(`${base}/api/state`, { headers: { Cookie: cookie } });
        expect(res.status).toBe(200);
        expect((await res.json()).remoteClient).toMatchObject({
          activeWorkspaceId: "workspace-1",
          activeSessionId: expectedSessionId,
        });
      }
    } finally {
      await server.close();
    }
  });

  test("passes mobile provenance only from an authenticated mobile session", async () => {
    const port = await getFreePort();
    const runtime = makeMobileRuntime(port, () => ({
      deviceId: "dev-1",
      pairId: "pair-1",
      profileId: "default",
      allowedOrigin: "https://example.trycloudflare.com",
      transport: "legacy" as const,
      requiredCapability: "remote.webSession" as const,
      expiresAt: Date.now() + 60_000,
    }));
    const createAutomation = vi.fn(async () => ({ workspaceId: "created" }));
    const deleteAutomationRuns = vi.fn(async () => ({ deleted: 1 }));
    Object.assign(runtime, { createAutomation, deleteAutomationRuns });
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const base = `http://127.0.0.1:${port}`;
    try {
      const bootstrap = await fetch(`${base}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticketId: "ticket", secret: "secret" }),
      });
      expect(bootstrap.status).toBe(204);
      const cookie = (bootstrap.headers.get("set-cookie") || "").split(";")[0]!;
      const response = await fetch(`${base}/api/automation/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({
          parentWorkspaceId: "parent",
          name: "Job",
          definition: {
            enabled: true,
            trigger: { type: "schedule", kind: "interval", everyMinutes: 5, anchor: "2026-01-01T00:00:00Z" },
            executor: { type: "agent", agent: { providerId: "claude", model: "", skipPermissions: false } },
            prompt: "hello",
            location: "automation",
            policy: { maxRunMinutes: 60, catchUp: "skip", maxRunsPerHour: 6, subjectCooldownMinutes: 10 },
          },
        }),
      });
      expect(response.status).toBe(200);
      expect(createAutomation).toHaveBeenCalledWith(expect.anything(), expect.any(String), undefined, "mobile");
      const deleteInput = { workspaceId: "ws", runIds: ["d10a3220-1505-4c4c-a19a-92aa6726e911"] };
      const removed = await fetch(`${base}/api/automation/delete-runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify(deleteInput),
      });
      expect(removed.status).toBe(200);
      expect(deleteAutomationRuns).toHaveBeenCalledWith(deleteInput, expect.stringMatching(/^remote:/u));
    } finally {
      await server.close();
    }
  });

  test("paired phones read a sanitized multi-account usage projection", async () => {
    const port = await getFreePort();
    const runtime = makeMobileRuntime(port, () => ({
      deviceId: "dev-usage",
      pairId: "pair-usage",
      profileId: "default",
      allowedOrigin: "https://example.trycloudflare.com",
      transport: "legacy" as const,
      requiredCapability: "remote.webSession" as const,
      expiresAt: Date.now() + 60_000,
    }));
    runtime
      .getPayload()
      .appState.workspaces.push({ id: "ws-default", profileId: "default" }, { id: "ws-other", profileId: "other" });
    const readAgentUsage = vi.fn(async () => [
      {
        provider: "claude",
        checkedAt: 1000,
        account: { label: "active@example.test", key: "host-secret-account-key" },
        windows: [{ label: "5-hour", usedPercent: 30, durationMinutes: 300 }],
        otherAccounts: [
          { id: "profile-internal-id", label: "other@example.test", status: "separate-login", windows: [] },
          {
            id: "unknown-profile-id",
            label: `${"C:\\private\\"}${"x".repeat(100)} · account identity unknown`,
            status: "separate-login",
            identityUnknown: true,
          },
          { id: "candidate-internal-id", label: "C:\\private\\candidate", status: "candidate" },
          { id: "default-duplicate-id", label: "active@example.test", status: "separate-login", sameAsDefault: true },
        ],
      },
      {
        provider: "gemini",
        checkedAt: 2000,
        windows: [],
        unavailable: "host detail with an internal path",
        otherAccounts: [{ id: "gemini-internal-id", label: "gemini@example.test", status: "listed" }],
      },
    ]);
    Object.assign(runtime, {
      readAgentUsage,
      isMobileSessionStillAuthorized: () => true,
      getMobileAttachmentContext: () => ({
        desktopDeviceId: "desktop",
        privateKey: {} as never,
        device: {
          publicKey: "",
          pairId: "pair-usage",
          sessionKeyVersion: 1,
          capabilities: ["remote.webSession", "status.read"],
          profileAllowlist: ["default"],
        },
      }),
    });
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const base = `http://127.0.0.1:${port}`;
    try {
      const bootstrap = await fetch(`${base}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticketId: "ticket", secret: "secret" }),
      });
      const cookie = (bootstrap.headers.get("set-cookie") || "").split(";")[0]!;
      const response = await fetch(`${base}/api/agent-usage/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ sessionId: "ws-default:panel-1" }),
      });
      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(payload).toMatchObject([
        {
          provider: "claude",
          account: { label: "active@example.test", key: "mobile-claude-active" },
          otherAccounts: [{ id: "claude-other-0", label: "other@example.test", status: "separate-login" }],
        },
        {
          provider: "gemini",
          unavailable: "Open /model or /stats model in Gemini CLI to check quota for this account.",
          otherAccounts: [{ id: "gemini-other-0", label: "gemini@example.test", status: "listed" }],
        },
      ]);
      const serialized = JSON.stringify(payload);
      for (const forbidden of [
        "host-secret-account-key",
        "profile-internal-id",
        "candidate-internal-id",
        "unknown-profile-id",
        "default-duplicate-id",
        "gemini-internal-id",
        "C:\\private\\",
        "identity unknown",
        "removable",
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
      expect(readAgentUsage).toHaveBeenCalledWith("ws-default:panel-1", false);
    } finally {
      await server.close();
    }
  });

  test("provider usage route denies another profile and a phone whose authorization changed", async () => {
    const port = await getFreePort();
    const runtime = makeMobileRuntime(port, () => ({
      deviceId: "dev-usage",
      pairId: "pair-usage",
      profileId: "default",
      allowedOrigin: "https://example.trycloudflare.com",
      transport: "legacy" as const,
      requiredCapability: "remote.webSession" as const,
      expiresAt: Date.now() + 60_000,
    }));
    runtime
      .getPayload()
      .appState.workspaces.push({ id: "ws-default", profileId: "default" }, { id: "ws-other", profileId: "other" });
    const readAgentUsage = vi.fn(async () => []);
    let authorized = true;
    Object.assign(runtime, {
      readAgentUsage,
      isMobileSessionStillAuthorized: () => authorized,
      getMobileAttachmentContext: () => ({
        desktopDeviceId: "desktop",
        privateKey: {} as never,
        device: {
          publicKey: "",
          pairId: "pair-usage",
          sessionKeyVersion: 1,
          capabilities: ["remote.webSession", "status.read"],
          profileAllowlist: ["default"],
        },
      }),
    });
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const base = `http://127.0.0.1:${port}`;
    try {
      const bootstrap = await fetch(`${base}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticketId: "ticket", secret: "secret" }),
      });
      const cookie = (bootstrap.headers.get("set-cookie") || "").split(";")[0]!;
      const malformed = await fetch(`${base}/api/agent-usage/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: "null",
      });
      expect(malformed.status).toBe(400);

      const outsideProfile = await fetch(`${base}/api/agent-usage/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ sessionId: "ws-other:panel-1" }),
      });
      expect(outsideProfile.status).toBe(403);
      expect(await outsideProfile.json()).toMatchObject({ reason: "target-outside-profile" });
      expect(readAgentUsage).not.toHaveBeenCalled();

      readAgentUsage.mockImplementationOnce(async () => {
        authorized = false;
        return [];
      });
      const revokedDuringRead = await fetch(`${base}/api/agent-usage/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({}),
      });
      expect(revokedDuringRead.status).toBe(403);
      expect(await revokedDuringRead.json()).toMatchObject({ reason: "profile-authorization-changed" });
    } finally {
      await server.close();
    }
  });

  test("a valid ticket mints a session cookie with a clean no-content response", async () => {
    const port = await getFreePort();
    const runtime = makeMobileRuntime(port, (ticketId, secret) => {
      if (ticketId === "ticket-1" && secret === "secret-1") {
        return {
          deviceId: "dev-1",
          pairId: "pair-1",
          profileId: "default",
          allowedOrigin: "https://example.trycloudflare.com",
          transport: "legacy" as const,
          requiredCapability: "remote.webSession" as const,
          expiresAt: Date.now() + 60_000,
        };
      }
      return null;
    });
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const res = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticketId: "ticket-1", secret: "secret-1" }),
        redirect: "manual",
      });
      expect(res.status).toBe(204);
      expect(res.headers.get("location")).toBeNull();
      const setCookie = res.headers.get("set-cookie") || "";
      expect(setCookie).toContain("strideterm_session=");
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Strict");

      // The minted cookie authenticates subsequent requests — no master token needed.
      const cookieValue = setCookie.split(";")[0];
      const stateRes = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookieValue } });
      expect(stateRes.status).toBe(200);
      expect(stateRes.headers.get("cache-control")).toBe("no-store");
    } finally {
      await server.close();
    }
  });

  test("an unknown/expired/wrong-secret ticket gets a generic 401 with no cookie set", async () => {
    const port = await getFreePort();
    const runtime = makeMobileRuntime(port, () => null);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const res = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticketId: "nope", secret: "nope" }),
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("set-cookie")).toBeNull();
    } finally {
      await server.close();
    }
  });

  test("rejects a malformed body with 400 (missing ticketId/secret)", async () => {
    const previousAudit = await readAuditLog("remote-api-audit");
    const port = await getFreePort();
    const runtime = makeMobileRuntime(port, () => null);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const res = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fixtureSecret: "do-not-log-schema-marker" }),
      });
      expect(res.status).toBe(400);
    } finally {
      await server.close();
    }
    await vi.waitFor(async () => {
      const audit = (await readAuditLog("remote-api-audit")).slice(previousAudit.length);
      expect(audit).toContain('"routeCategory":"mobile-session-bootstrap"');
      expect(audit).toContain('"statusCode":400');
      expect(audit).toContain('"reason":"invalid-schema"');
      expect(audit).not.toContain("do-not-log-schema-marker");
    });
  });

  test("logs a body parse failure without including request content", async () => {
    const previousAudit = await readAuditLog("remote-api-audit");
    const port = await getFreePort();
    const runtime = makeMobileRuntime(port, () => null);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const res = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: '{"fixtureSecret":"do-not-log-body-marker"',
      });
      expect(res.status).toBe(400);
    } finally {
      await server.close();
    }
    await vi.waitFor(async () => {
      const audit = (await readAuditLog("remote-api-audit")).slice(previousAudit.length);
      expect(audit).toContain('"routeCategory":"mobile-session-bootstrap"');
      expect(audit).toContain('"statusCode":400');
      expect(audit).toContain('"reason":"body-read"');
      expect(audit).not.toContain("do-not-log-body-marker");
    });
  });

  test("this route requires no master token or existing session — it is reachable with no Authorization/cookie at all", async () => {
    // Implicitly proven by every request above (none carry Authorization or
    // a Cookie header) — asserted explicitly here so a future accidental
    // insertion before the generic isAuthorized() gate is caught immediately.
    const port = await getFreePort();
    const runtime = makeMobileRuntime(port, () => null);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const res = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticketId: "x", secret: "y" }),
      });
      // Reached the route logic (401 from the ticket store, not 401 from the
      // generic isAuthorized() gate that guards every other /api/* route).
      expect(res.status).toBe(401);
    } finally {
      await server.close();
    }
  });

  test("rate-limits repeated bootstrap attempts from the same client", async () => {
    const port = await getFreePort();
    const runtime = makeMobileRuntime(port, () => null);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 25; i++) {
        const res = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ticketId: `t-${i}`, secret: "x" }),
        });
        statuses.push(res.status);
      }
      expect(statuses.filter((s) => s === 401).length).toBeGreaterThan(0);
      expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
      // Once tripped, it stays tripped for the remainder of the window.
      expect(statuses[statuses.length - 1]).toBe(429);
    } finally {
      await server.close();
    }
  });

  test("a mobile session cannot pivot to a different profile via /api/remote-client/profile/activate", async () => {
    // Found via an adversarial security review: activateProfile (remote-client-registry.ts) only
    // checks the TARGET profile exists, never that the caller is authorized to switch to it — so
    // without this block, a mobile session bootstrapped for its one allowlisted profile ("default")
    // could call profile/activate to pivot to any other profile ("other"), bypassing the device's
    // profileAllowlist entirely.
    const port = await getFreePort();
    const runtime = makeMobileRuntime(port, (ticketId, secret) => {
      if (ticketId === "ticket-1" && secret === "secret-1") {
        return {
          deviceId: "dev-1",
          pairId: "pair-1",
          profileId: "default",
          allowedOrigin: "https://example.trycloudflare.com",
          transport: "legacy" as const,
          requiredCapability: "remote.webSession" as const,
          expiresAt: Date.now() + 60_000,
        };
      }
      return null;
    });
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const bootstrapRes = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticketId: "ticket-1", secret: "secret-1" }),
        redirect: "manual",
      });
      const cookieValue = (bootstrapRes.headers.get("set-cookie") || "").split(";")[0];

      const activateRes = await fetch(`${baseUrl}/api/remote-client/profile/activate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieValue },
        body: JSON.stringify({ profileId: "other" }),
      });
      expect(activateRes.status).toBe(403);
      expect(runtime.getActivateProfileForRemoteClientCalls()).toBe(0);
    } finally {
      await server.close();
    }
  });

  test("an authorized profile switch keeps the mobile cookie and follows target revocation", async () => {
    const port = await getFreePort();
    const runtime = makeMobileRuntime(port, (ticketId, secret) => {
      if (ticketId === "ticket-1" && secret === "secret-1") {
        return {
          deviceId: "dev-1",
          pairId: "pair-1",
          profileId: "default",
          allowedOrigin: "https://example.trycloudflare.com",
          transport: "legacy" as const,
          requiredCapability: "remote.webSession" as const,
          expiresAt: Date.now() + 60_000,
        };
      }
      return null;
    });
    let allowOther = true;
    const isMobileSessionStillAuthorized = vi.fn(
      (_deviceId: string, profileId: string) => profileId === "default" || (profileId === "other" && allowOther),
    );
    const server = await startRemoteServer({
      runtime: { ...runtime, isMobileSessionStillAuthorized } as unknown as Parameters<
        typeof startRemoteServer
      >[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const bootstrapRes = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticketId: "ticket-1", secret: "secret-1" }),
        redirect: "manual",
      });
      const cookieValue = (bootstrapRes.headers.get("set-cookie") || "").split(";")[0];

      const activateRes = await fetch(`${baseUrl}/api/remote-client/profile/activate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieValue },
        body: JSON.stringify({ profileId: "other" }),
      });
      expect(activateRes.status).toBe(200);
      expect(activateRes.headers.get("set-cookie")).toBeNull();
      expect(runtime.getActivateProfileForRemoteClientCalls()).toBe(1);
      expect(isMobileSessionStillAuthorized).toHaveBeenCalledWith("dev-1", "other");
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookieValue } })).status).toBe(200);
      allowOther = false;
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookieValue } })).status).toBe(401);
    } finally {
      await server.close();
    }
  });

  test("the session is scoped by the ticket record, not by profile/capabilities/deviceId in the request body", async () => {
    // Review §6 ("wrong origin/device/profile/secret is rejected") and plan §10.6: "Ticket endpoint
    // nesmí přijímat profile/capabilities z klienta jako autoritativní; načte je z ticket recordu."
    // handleMobileSessionBootstrap says so in a doc comment and the request schema happens to drop
    // unknown keys — both of which a later edit could undo silently, because a session scoped to a
    // client-declared profile/device behaves identically on the happy path.
    //
    // deviceId is the field with an observable consequence here, so it is the one asserted: it is
    // what revocation matches on, and mintMobileSession builds the whole session record from that
    // same one ticket object, so a body that cannot reach deviceId cannot reach profileId or
    // capabilities either.
    const port = await getFreePort();
    const runtime = makeMobileRuntime(port, (ticketId, secret) => {
      if (ticketId === "ticket-1" && secret === "secret-1") {
        return {
          deviceId: "dev-1",
          pairId: "pair-1",
          profileId: "default",
          allowedOrigin: "https://example.trycloudflare.com",
          transport: "legacy" as const,
          requiredCapability: "remote.webSession" as const,
          expiresAt: Date.now() + 60_000,
        };
      }
      return null;
    });
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const bootstrapRes = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Everything after `secret` is the attack: a client declaring the profile, capabilities and
        // device it would rather the session had.
        body: JSON.stringify({
          ticketId: "ticket-1",
          secret: "secret-1",
          profileId: "other",
          capabilities: ["remote.request", "remote.admin"],
          deviceId: "some-other-device",
          allowedOrigin: "https://attacker.example",
        }),
        redirect: "manual",
      });
      // The extra keys are ignored, not a 400 — the point is that they carry no authority, and a
      // session is still minted from the ticket record alone.
      expect(bootstrapRes.status).toBe(204);
      const cookieValue = (bootstrapRes.headers.get("set-cookie") || "").split(";")[0];
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookieValue } })).status).toBe(200);

      // The session is bound to the ticket record's device, not the one the body named: revoking
      // the body's claim leaves it alive, revoking the record's kills it.
      server.revokeMobileSessionsForDevice!("some-other-device");
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookieValue } })).status).toBe(200);
      server.revokeMobileSessionsForDevice!("dev-1");
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookieValue } })).status).toBe(401);
    } finally {
      await server.close();
    }
  });
});

describe("mobile device revoke closes remote sessions", () => {
  function makeMobileRuntime(port: number) {
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: "unused-master-token" } },
        profiles: [{ id: "default", name: "Default", color: "#fff", workspaceIds: [] }],
        workspaces: [],
        windowSlots: [],
      },
    };
    const tickets = new Map<string, { deviceId: string; pairId: string; profileId: string }>();
    let paused = false;
    let authorized = true;
    let registry: { get(sessionId: string): unknown } | null = null;
    let revokeSessions: ((deviceId: string, reason?: string) => void) | null = null;
    return {
      payload,
      seedTicket(ticketId: string, secret: string, deviceId: string) {
        tickets.set(`${ticketId}:${secret}`, { deviceId, pairId: "pair-1", profileId: "default" });
      },
      setPaused(value: boolean) {
        paused = value;
      },
      setAuthorized(value: boolean) {
        authorized = value;
      },
      registry: () => registry,
      revoke: (deviceId: string, reason?: string) => revokeSessions?.(deviceId, reason),
      runtime: {
        getPayload: () => payload,
        getInitialState: async () => payload,
        setRemoteInfo: () => undefined,
        listRemoteUrls: () => [],
        on: () => () => undefined,
        writeToSession: () => undefined,
        submitToSession: () => undefined,
        resizeSession: () => undefined,
        setRemoteClientRegistry: (value: { get(sessionId: string): unknown }) => {
          registry = value;
        },
        addRemoteClientRegistry: (value: { get(sessionId: string): unknown }) => {
          registry = value;
          return () => {
            registry = null;
          };
        },
        addMobileRemoteSessionRevoker: (fn: (deviceId: string, reason?: string) => void) => {
          revokeSessions = fn;
          return () => {
            revokeSessions = null;
          };
        },
        isMobileSessionPaused: () => paused,
        isMobileSessionStillAuthorized: () => authorized && !paused,
        // The origins this server answers on. A ticket is bound to one of them, so a server that
        // reports none can redeem nothing — which is the new invariant, not an artefact of the fake.
        listMobileTicketOrigins: () => ["https://example.trycloudflare.com"],
        consumeMobileWebSessionTicket: (
          ticketId: string,
          secret: string,
          context: { transport: "relay" | "legacy"; origins: readonly string[] },
        ) => {
          const record = tickets.get(`${ticketId}:${secret}`);
          if (!record) return null;
          tickets.delete(`${ticketId}:${secret}`); // single-use, mirrors the real store
          // The real store compares the transport and the origin; this double records that it was
          // ASKED, so a caller that stopped passing a context would fail here rather than silently.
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

  async function bootstrapSession(baseUrl: string, ticketId: string, secret: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticketId, secret }),
      redirect: "manual",
    });
    const setCookie = res.headers.get("set-cookie") || "";
    return setCookie.split(";")[0];
  }

  test("revoking a device removes its session and closes its open WebSocket; a subsequent request with the old cookie is unauthorized", async () => {
    const port = await getFreePort();
    const { seedTicket, runtime, setPaused, registry, revoke } = makeMobileRuntime(port);
    seedTicket("t1", "s1", "dev-1");
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const cookieValue = await bootstrapSession(baseUrl, "t1", "s1");
      expect(cookieValue).toContain("strideterm_session=");

      // Confirm the session works before revoke.
      const beforeRevoke = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookieValue } });
      expect(beforeRevoke.status).toBe(200);

      // Open a WS bound to this cookie session (the ws upgrade request carries
      // the Cookie header, same as a browser would).
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookieValue } });
      let closeCode: number | null = null;
      let closeReason = "";
      const opened = new Promise<void>((resolve, reject) => {
        ws.on("open", () => resolve());
        ws.on("error", reject);
      });
      const closed = new Promise<void>((resolve) => {
        ws.on("close", (code: number, reason: Buffer) => {
          closeCode = code;
          closeReason = reason.toString();
          resolve();
        });
      });
      await opened;

      expect(server.revokeMobileSessionsForDevice).toBeDefined();
      setPaused(true);
      seedTicket("t2", "s2", "dev-1");
      revoke("dev-1", "temporarily-paused");
      await closed;
      expect(closeCode).toBe(1008);
      expect(closeReason).toBe("temporarily-paused");
      expect(registry()?.get(cookieValue.split("=")[1])).toBeUndefined();

      const afterRevoke = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookieValue } });
      expect(afterRevoke.status).toBe(423);
      expect(await afterRevoke.text()).toMatch(/temporarily paused/i);

      const freshTicketDenied = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticketId: "t2", secret: "s2" }),
      });
      expect(freshTicketDenied.status).toBe(423);
    } finally {
      await server.close();
    }
  });

  test("restoring a device grant requires a fresh ticket and bootstrap after the old session is denied", async () => {
    const port = await getFreePort();
    const { seedTicket, runtime, setAuthorized } = makeMobileRuntime(port);
    seedTicket("t1", "s1", "dev-1");
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const oldCookie = await bootstrapSession(baseUrl, "t1", "s1");
      expect(oldCookie).toContain("strideterm_session=");
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: oldCookie } })).status).toBe(200);

      setAuthorized(false);
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: oldCookie } })).status).toBe(401);

      setAuthorized(true);
      // Restoring rights does not resurrect the session that was deleted on denial.
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: oldCookie } })).status).toBe(401);

      seedTicket("t2", "s2", "dev-1");
      const freshCookie = await bootstrapSession(baseUrl, "t2", "s2");
      expect(freshCookie).toContain("strideterm_session=");
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: freshCookie } })).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  test("revoking one device does not affect another device's active session", async () => {
    const port = await getFreePort();
    const { seedTicket, runtime } = makeMobileRuntime(port);
    seedTicket("t1", "s1", "dev-1");
    seedTicket("t2", "s2", "dev-2");
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const cookie1 = await bootstrapSession(baseUrl, "t1", "s1");
      const cookie2 = await bootstrapSession(baseUrl, "t2", "s2");

      server.revokeMobileSessionsForDevice!("dev-1");

      const dev1Res = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie1 } });
      expect(dev1Res.status).toBe(401);

      const dev2Res = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie2 } });
      expect(dev2Res.status).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe("the ticket-bootstrap limiter on the relay's loopback origin", () => {
  // Production hardening §5 "Session" 8. Every request the relay forwards arrives from `127.0.0.1`,
  // because the connector is the only client — so a per-address bucket was ONE bucket shared by every
  // paired phone, and one malicious device could exhaust it for all of them. The relay states which
  // device it verified in a header this instance accepts only alongside the connector's guard secret,
  // and the bucket is keyed on that.
  const GUARD_TOKEN = "guard-secret-for-the-bootstrap-limiter-test";

  function makeLoopbackRuntime(port: number) {
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: false, host: "0.0.0.0", port, token: "unused-master-token" } },
        profiles: [{ id: "default", name: "Default", color: "#fff", workspaceIds: [] }],
        workspaces: [],
        windowSlots: [],
      },
    };
    return {
      runtime: {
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
        // Every attempt below carries a secret that matches nothing, so the store answers null and the
        // route answers 401 — which is what makes the RATE the only thing under test. A double that
        // succeeded would conflate "the limiter let this through" with "the ticket was good".
        consumeMobileWebSessionTicket: () => null,
      },
    };
  }

  async function attempt(baseUrl: string, deviceId: string): Promise<number> {
    const response = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Strideterm-Relay-Origin": GUARD_TOKEN,
        // What the Durable Object stamps on a forwarded viewer request. A browser cannot set it: the
        // relay strips both of its own prefixes from whatever arrived before it adds its own.
        "X-Strideterm-Relay-Device": deviceId,
      },
      body: JSON.stringify({ ticketId: "t", secret: "s" }),
      redirect: "manual",
    });
    return response.status;
  }

  test("one device exhausting its own bucket does not lock out another device", async () => {
    const port = await getFreePort();
    const { runtime } = makeLoopbackRuntime(port);
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
      loopbackOrigin: {
        host: "127.0.0.1",
        port: 0,
        guardToken: GUARD_TOKEN,
        publicOrigin: "https://relay.strideterm.test",
      },
    });
    const baseUrl = `http://127.0.0.1:${server.address!.port}`;
    try {
      // The limiter's window allows twenty per key per minute. Twenty-five from one device.
      const noisy: number[] = [];
      for (let i = 0; i < 25; i++) noisy.push(await attempt(baseUrl, "mobile-noisy"));
      expect(noisy.filter((status) => status === 429).length).toBeGreaterThan(0);

      // The other phone is untouched: it gets the ordinary refusal for a bad ticket, not a 429.
      // Before the header existed, both devices shared `127.0.0.1` and this was a 429.
      expect(await attempt(baseUrl, "mobile-quiet")).toBe(401);
    } finally {
      await server.close();
    }
  });

  test("the device header is ignored on the LAN server, where nothing upstream verified it", async () => {
    // On the legacy instance the header is a claim by the caller, and believing it would hand every
    // caller a fresh bucket per made-up device id — the sharding the plan warns about, in the one
    // place where the relay is not there to have verified anything.
    const port = await getFreePort();
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: "unused-master-token" } },
        profiles: [{ id: "default", name: "Default", color: "#fff", workspaceIds: [] }],
        workspaces: [],
        windowSlots: [],
      },
    };
    const server = await startRemoteServer({
      runtime: {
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
        consumeMobileWebSessionTicket: () => null,
      } as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 25; i++) {
        const response = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            // A different claimed device every time. If the LAN server believed it, every request
            // would land in its own bucket and none of them would ever be limited.
            "X-Strideterm-Relay-Device": `mobile-claimed-${i}`,
          },
          body: JSON.stringify({ ticketId: "t", secret: "s" }),
          redirect: "manual",
        });
        statuses.push(response.status);
      }
      expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });
});

describe("the mobile session cookie's attributes", () => {
  // Production hardening §9's last row: assert `HttpOnly`, `Secure`, `SameSite=Strict`, the path and
  // the clearing attributes explicitly rather than trusting the string that builds them.
  //
  // WHY THE FORWARDED HEADER IS THE INTERESTING CASE. Over the relay the socket this server sees is
  // plain HTTP on loopback — the connector is the client — while the browser's own hop to the relay
  // is TLS. `Secure` is therefore decided by `X-Forwarded-Proto`, which the connector sets, and that
  // is exactly the decision worth testing: without it a phone reaching the desktop over HTTPS would
  // be handed a cookie it also sends over plain HTTP, and with it wrong in the other direction the
  // LAN bootstrap would hand out a cookie the browser refuses to return.
  function makeCookieRuntime(port: number) {
    const payload = {
      appState: {
        settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: "unused-master-token" } },
        profiles: [
          { id: "default", name: "Default", color: "#fff", workspaceIds: ["ws-target"] },
          { id: "other", name: "Other", color: "#000", workspaceIds: [] },
        ],
        workspaces: [{ id: "ws-target", name: "Target", cwd: "C:/target", profileId: "default" }],
        windowSlots: [],
      },
    };
    const tickets = new Map<string, { deviceId: string; pairId: string; profileId: string; workspaceId?: string }>();
    return {
      seedTicket(ticketId: string, secret: string, workspaceId?: string) {
        tickets.set(`${ticketId}:${secret}`, {
          deviceId: "dev-1",
          pairId: "pair-1",
          profileId: "default",
          workspaceId,
        });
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
        isMobileSessionStillAuthorized: () => true,
        consumeMobileWebSessionTicket: (ticketId: string, secret: string) => {
          const record = tickets.get(`${ticketId}:${secret}`);
          if (!record) return null;
          tickets.delete(`${ticketId}:${secret}`);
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

  async function bootstrapCookieHeader(baseUrl: string, headers: Record<string, string>): Promise<string> {
    const res = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ ticketId: "t1", secret: "s1" }),
      redirect: "manual",
    });
    expect(res.status).toBe(204);
    return res.headers.get("set-cookie") || "";
  }

  test("a workspace removed after ticket issue returns 409 and preserves the current session", async () => {
    const port = await getFreePort();
    const { seedTicket, runtime } = makeCookieRuntime(port);
    seedTicket("t1", "s1");
    seedTicket("stale-target", "s2", "ws-target");
    seedTicket("moved-target", "s3", "ws-target");
    const getPayload = (
      runtime as { getPayload: () => { appState: { workspaces: { id: string; profileId: string }[] } } }
    ).getPayload;
    const appState = getPayload().appState;
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const originalCookie = await bootstrapCookieHeader(baseUrl, {});
      appState.workspaces = [];
      const stale = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticketId: "stale-target", secret: "s2" }),
        redirect: "manual",
      });
      expect(stale.status).toBe(409);
      expect(stale.headers.get("set-cookie")).toBeNull();
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: originalCookie.split(";")[0] } })).status).toBe(
        200,
      );
      appState.workspaces = [{ id: "ws-target", profileId: "other" }];
      const moved = await fetch(`${baseUrl}/api/mobile/session/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticketId: "moved-target", secret: "s3" }),
        redirect: "manual",
      });
      expect(moved.status).toBe(409);
      expect((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: originalCookie.split(";")[0] } })).status).toBe(
        200,
      );
    } finally {
      await server.close();
    }
  });

  test("a session reached over HTTPS gets HttpOnly, Secure, SameSite=Strict and Path=/", async () => {
    const port = await getFreePort();
    const { seedTicket, runtime } = makeCookieRuntime(port);
    seedTicket("t1", "s1");
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      // What the relay connector forwards: the browser's hop was TLS even though this one was not.
      const cookie = await bootstrapCookieHeader(`http://127.0.0.1:${port}`, { "X-Forwarded-Proto": "https" });

      expect(cookie).toMatch(/^strideterm_session=[A-Za-z0-9_-]+;/);
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Strict");
      expect(cookie).toContain("Path=/");
      expect(cookie).toContain("Secure");
      // No `Domain`: a cookie scoped to a parent domain is one a sibling host can shadow, and the
      // relay's own session verifier refuses a request carrying two of them for exactly that reason.
      expect(cookie).not.toMatch(/Domain=/i);
      // And no `Max-Age`/`Expires`: the desktop's session record is what bounds it, and a browser
      // cookie that outlived the record would be a credential the server has already forgotten.
      expect(cookie).not.toMatch(/Max-Age=|Expires=/i);
    } finally {
      await server.close();
    }
  });

  test("the same cookie over plain LAN HTTP is not marked Secure, so the LAN bootstrap still works", async () => {
    // The other half of the same decision. A `Secure` cookie is never returned over http://, so
    // marking it unconditionally would break the LAN path — and browsers scope cookies by origin, so
    // an HTTP and an HTTPS deployment never see each other's anyway.
    const port = await getFreePort();
    const { seedTicket, runtime } = makeCookieRuntime(port);
    seedTicket("t1", "s1");
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const cookie = await bootstrapCookieHeader(`http://127.0.0.1:${port}`, {});
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Strict");
      expect(cookie).toContain("Path=/");
      expect(cookie).not.toContain("Secure");
    } finally {
      await server.close();
    }
  });

  test("a forged X-Forwarded-Proto cannot make a LAN cookie insecure, because it can only ADD Secure", async () => {
    // The direction that matters: the header is attacker-influenceable on a LAN deployment, so the
    // only thing it may do is make the cookie stricter. `http` — or anything unrecognised — must not
    // strip `Secure` from a deployment that is genuinely behind TLS, and the way that is guaranteed is
    // that the header's only effect is additive.
    const port = await getFreePort();
    const { seedTicket, runtime } = makeCookieRuntime(port);
    seedTicket("t1", "s1");
    const server = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: process.cwd(),
    });
    try {
      const cookie = await bootstrapCookieHeader(`http://127.0.0.1:${port}`, {
        "X-Forwarded-Proto": "gopher, https",
      });
      // First value wins and it is not https, so no Secure — and nothing else about the cookie moved.
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Strict");
      expect(cookie).not.toContain("Secure");
    } finally {
      await server.close();
    }
  });
});
