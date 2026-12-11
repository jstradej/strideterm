import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { registrySecretRef, type RegistryConnection } from "../shared/registry.js";
import { SANDBOX_SRT_VERSION } from "../shared/sandbox.js";
import { SANDBOX_DENIED_CHANNEL, SANDBOX_DENIED_SETTLED_CHANNEL } from "../shared/sandbox-events.js";
import { createRuntimeSandbox, SANDBOX_PROXY_ENV_NAMES, type RuntimeSandbox } from "./runtime-sandbox.js";

const READY = `home=/home/dev
node=/usr/bin/node
agent_claude=/usr/bin/claude
agent_codex=/usr/bin/codex
agent_copilot=/usr/bin/copilot
agent_opencode=/usr/bin/opencode
agent_gemini=/usr/bin/gemini
bwrap=/usr/bin/bwrap
socat=/usr/bin/socat
rg=/usr/bin/rg
srt_module=/usr/lib/node_modules/@anthropic-ai/sandbox-runtime/dist/index.js
srt_version=${SANDBOX_SRT_VERSION}
`;

interface FakeState {
  workspaces: Array<{
    id: string;
    profileId: string;
    cwd: string;
    sandboxAllowedDomains?: string[];
    sandboxBlockedDomains?: string[];
    sandboxEnabled?: boolean;
    sandboxHostCommands?: Array<{ name: string; program: string; fixedArgs: string[]; blockedArgs: string[] }>;
    kind?: string;
    task?: { parentWorkspaceId: string };
    review?: { parentWorkspaceId: string };
    quickfix?: { parentWorkspaceId: string };
  }>;
  settings: { integrations: { registry?: { connections: RegistryConnection[] } } };
}

describe("runtime sandbox", () => {
  const dirs: string[] = [];
  let state: FakeState;
  let secrets: Map<string, string>;
  let setSecret: Mock<(ref: string, value: string, opts?: { requireEncryptedStorage?: boolean }) => Promise<void>>;
  let events: Array<{ channel: string; payload: unknown }>;
  let broadcasts: number;
  let sandbox: RuntimeSandbox;
  let fetchImpl: ReturnType<typeof vi.fn>;

  const temp = (name: string) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), `rt-sbx-${name}-`));
    dirs.push(dir);
    return dir;
  };

  beforeEach(() => {
    const workspaceDir = temp("ws");
    state = {
      workspaces: [{ id: "w1", profileId: "p1", cwd: workspaceDir, sandboxEnabled: true }],
      settings: { integrations: {} },
    };
    secrets = new Map();
    setSecret = vi.fn(async (ref: string, value: string) => void secrets.set(ref, value));
    events = [];
    broadcasts = 0;
    fetchImpl = vi.fn(async () => new Response("ok", { status: 200 }));
    sandbox = createRuntimeSandbox({
      dataDir: temp("data"),
      auditDir: temp("audit"),
      getState: () => state as never,
      mutate: async (fn) => fn(state as never),
      credentialStore: {
        setSecret,
        getSecret: (ref: string) => secrets.get(ref) ?? "",
        deleteSecret: async (ref: string) => void secrets.delete(ref),
      },
      getWindowProfileId: (windowId) => (windowId === "win-p2" ? "p2" : "p1"),
      emit: (channel, payload) => events.push({ channel, payload }),
      broadcastState: () => void (broadcasts += 1),
      platform: "linux",
      run: async () => ({ code: 0, stdout: READY, stderr: "" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      tmpDir: temp("tmp"),
    });
  });

  afterEach(async () => {
    await sandbox.shutdown();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const input = (overrides: Record<string, unknown> = {}) => ({
    id: "r1",
    label: "Corp",
    kind: "maven",
    url: "https://repo.corp.example/maven/",
    mode: "mirror",
    authKind: "basic",
    username: "svc",
    npmScope: "",
    secret: "token",
    ...overrides,
  });

  describe("registry connections", () => {
    it("stores the connection in the settings and its secret under a reference derived from the id", async () => {
      await sandbox.saveRegistry(input(), "win-p1");
      expect(state.settings.integrations.registry?.connections).toEqual([
        expect.objectContaining({
          id: "r1",
          profileId: "p1",
          url: "https://repo.corp.example/maven",
          authKind: "basic",
        }),
      ]);
      expect(JSON.stringify(state)).not.toContain("token");
      expect(setSecret).toHaveBeenCalledWith(registrySecretRef("r1"), "token", { requireEncryptedStorage: true });
      expect(broadcasts).toBe(1);
    });

    it("keeps the stored secret when an edit leaves it empty, and demands one for a new sign-in", async () => {
      await sandbox.saveRegistry(input(), "win-p1");
      await sandbox.saveRegistry(input({ secret: undefined, label: "Renamed" }), "win-p1");
      expect(secrets.get(registrySecretRef("r1"))).toBe("token");
      await expect(sandbox.saveRegistry(input({ id: "r2", secret: undefined }), "win-p1")).rejects.toThrow(
        /token or password/,
      );
    });

    it("refuses a URL the host would not send a credential to", async () => {
      for (const url of ["http://repo.corp.example", "https://u:p@repo.corp.example", "not a url"]) {
        await expect(sandbox.saveRegistry(input({ url }), "win-p1")).rejects.toThrow();
      }
      expect(state.settings.integrations.registry?.connections ?? []).toHaveLength(0);
    });

    it("keeps no secret for a registry that needs none", async () => {
      await sandbox.saveRegistry(input({ authKind: "none", secret: undefined, username: "" }), "win-p1");
      expect(secrets.has(registrySecretRef("r1"))).toBe(false);
    });

    it("does not let another profile edit, delete or test a registry", async () => {
      await sandbox.saveRegistry(input(), "win-p1");
      await expect(sandbox.saveRegistry(input({ label: "Hijacked" }), "win-p2")).rejects.toThrow(/another profile/);
      await expect(sandbox.deleteRegistry("r1", "win-p2")).rejects.toThrow(/another profile/);
      await expect(sandbox.testRegistry({ connectionId: "r1" }, "win-p2")).rejects.toThrow(/Unknown registry/);
      expect(state.settings.integrations.registry?.connections[0].label).toBe("Corp");
    });

    it("deletes the connection and its secret", async () => {
      await sandbox.saveRegistry(input(), "win-p1");
      await sandbox.deleteRegistry("r1", "win-p1");
      expect(state.settings.integrations.registry?.connections).toEqual([]);
      expect(secrets.has(registrySecretRef("r1"))).toBe(false);
    });

    it("tests a registry the way the gateway reads it: the stored sign-in, from the host, no redirects followed", async () => {
      await sandbox.saveRegistry(input(), "win-p1");
      expect(await sandbox.testRegistry({ connectionId: "r1", probePath: "/org/a.pom" }, "win-p1")).toMatchObject({
        ok: true,
        status: 200,
      });
      const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://repo.corp.example/maven/org/a.pom");
      expect((init.headers as Record<string, string>).authorization).toBe(
        `Basic ${Buffer.from("svc:token").toString("base64")}`,
      );
      expect(init.redirect).toBe("manual");
      fetchImpl.mockResolvedValueOnce(new Response("no", { status: 401 }));
      expect(await sandbox.testRegistry({ connectionId: "r1" }, "win-p1")).toMatchObject({ ok: false, status: 401 });
      fetchImpl.mockRejectedValueOnce(new Error("ECONNREFUSED"));
      expect(await sandbox.testRegistry({ connectionId: "r1" }, "win-p1")).toMatchObject({ ok: false, status: 0 });
    });
  });

  describe("destinations a sandbox waits on", () => {
    const sessionId = "w1:p1";

    async function startSession() {
      const workspace = state.workspaces[0];
      const panel = { id: "p1", command: "claude" };
      expect(
        await sandbox.hooks.prepare({
          state: state as never,
          workspace: workspace as never,
          panel: panel as never,
          sessionId,
        }),
      ).toBe(true);
      sandbox.hooks.wrap({
        state: state as never,
        workspace: workspace as never,
        panel: panel as never,
        sessionId,
        launcher: { file: "/bin/bash", args: [] },
        cwd: workspace.cwd,
        env: { PATH: "/usr/bin" },
      });
      return path.join(sandbox.service.listPending().length ? "" : "", "");
    }

    function raise(id: string, host: string, port = 443) {
      const files = sessionFiles();
      writeFileSync(files, `${JSON.stringify({ id, host, port, at: Date.now() })}\n`, { flag: "a" });
      sandbox.service.pollDenials();
    }
    function decisionFile(id: string): string {
      return path.join(path.dirname(sessionFiles()), "decisions", `${id}.json`);
    }
    function sessionFiles(): string {
      const base = (sandbox.service as unknown as { options: { dataDir: string } }).options.dataDir;
      return path.join(base, "sandbox", "sessions", "w1_p1", "denials.jsonl");
    }

    it("tells the desktop window about it and nobody else", async () => {
      await startSession();
      raise("d1", "example.org");
      expect(events).toEqual([
        {
          channel: SANDBOX_DENIED_CHANNEL,
          payload: expect.objectContaining({ host: "example.org", workspaceId: "w1" }),
        },
      ]);
    });

    it("allows for the workspace: remembers the destination and answers the waiting sandbox", async () => {
      await startSession();
      raise("d2", "api.example.org");
      const result = await sandbox.decide({ requestId: "d2", allow: true, remember: true });
      expect(result).toEqual({ ok: true, remembered: "api.example.org" });
      expect(state.workspaces[0].sandboxAllowedDomains).toEqual(["api.example.org"]);
      expect(events.at(-1)?.channel).toBe(SANDBOX_DENIED_SETTLED_CHANNEL);
      expect(broadcasts).toBe(1);
    });

    it("keeps a non-default port in what it remembers", async () => {
      await startSession();
      raise("d3", "api.example.org", 8443);
      expect((await sandbox.decide({ requestId: "d3", allow: true, remember: true })).remembered).toBe(
        "api.example.org:8443",
      );
    });

    it("answers for this session only without touching the workspace's lists", async () => {
      await startSession();
      raise("d4", "once.example.org");
      await sandbox.decide({ requestId: "d4", allow: true });
      raise("d5", "no.example.org");
      await sandbox.decide({ requestId: "d5", allow: false });
      expect(state.workspaces[0].sandboxAllowedDomains ?? []).toEqual([]);
      expect(state.workspaces[0].sandboxBlockedDomains ?? []).toEqual([]);
    });

    it("denies for the workspace: the destination joins the blocked list and the tab is refused", async () => {
      state.workspaces[0].sandboxAllowedDomains = ["keep.example.org"];
      await startSession();
      raise("d5", "no.example.org", 8443);
      expect(await sandbox.decide({ requestId: "d5", allow: false, remember: true })).toEqual({
        ok: true,
        remembered: "no.example.org:8443",
      });
      expect(state.workspaces[0].sandboxBlockedDomains).toEqual(["no.example.org:8443"]);
      expect(state.workspaces[0].sandboxAllowedDomains).toEqual(["keep.example.org"]);
      expect(readFileSync(decisionFile("d5"), "utf8")).toBe(JSON.stringify({ allow: false }));
      expect(broadcasts).toBe(1);
    });

    it("moves a destination from the blocked to the allowed list when the user allows it for the workspace", async () => {
      state.workspaces[0].sandboxBlockedDomains = ["a.example.org", "b.example.org"];
      await startSession();
      raise("d1", "a.example.org");
      // A blocked destination is never asked about, so ask the way a late answer does: after the fact.
      expect(sandbox.listPending()).toHaveLength(0);
      await sandbox.setDestinationRule({ workspaceId: "w1", destination: "a.example.org", rule: "allow" });
      expect(state.workspaces[0].sandboxAllowedDomains).toEqual(["a.example.org"]);
      expect(state.workspaces[0].sandboxBlockedDomains).toEqual(["b.example.org"]);
    });

    it("refuses a blocked destination at once, without a notification, and still counts the attempt", async () => {
      state.workspaces[0].sandboxBlockedDomains = ["*.blocked.example.org"];
      await startSession();
      raise("b1", "api.blocked.example.org");
      raise("b2", "api.blocked.example.org");
      expect(events).toEqual([]);
      expect(sandbox.listPending()).toHaveLength(0);
      expect(readFileSync(decisionFile("b1"), "utf8")).toBe(JSON.stringify({ allow: false }));
      expect(sandbox.listDestinations({ workspaceId: "w1" })).toEqual([
        expect.objectContaining({ destination: "*.blocked.example.org", rule: "block", count: 2, pending: false }),
      ]);
    });

    it("checks the allowed list before the blocked one", async () => {
      state.workspaces[0].sandboxAllowedDomains = ["both.example.org"];
      state.workspaces[0].sandboxBlockedDomains = ["both.example.org"];
      await startSession();
      raise("c1", "both.example.org");
      expect(readFileSync(decisionFile("c1"), "utf8")).toBe(JSON.stringify({ allow: true }));
    });

    it("will not remember an IP address, and leaves the request waiting", async () => {
      await startSession();
      raise("d6", "10.0.0.7");
      await expect(sandbox.decide({ requestId: "d6", allow: true, remember: true })).rejects.toThrow(/named host/);
      expect(sandbox.listPending()).toHaveLength(1);
    });

    it("says a request has expired instead of pretending to answer it", async () => {
      await expect(sandbox.decide({ requestId: "missing", allow: true })).rejects.toThrow(/expired/);
    });

    it("remembers a refused destination afterwards, but answers nothing else for it", async () => {
      await startSession();
      raise("d7", "late.example.org");
      await sandbox.decide({ requestId: "d7", allow: false });
      await expect(sandbox.decide({ requestId: "d7", allow: true })).rejects.toThrow(/expired/);
      expect(state.workspaces[0].sandboxAllowedDomains ?? []).toEqual([]);
      expect(await sandbox.decide({ requestId: "d7", allow: true, remember: true })).toEqual({
        ok: true,
        remembered: "late.example.org",
        late: true,
      });
      expect(state.workspaces[0].sandboxAllowedDomains).toEqual(["late.example.org"]);
    });

    it("can also deny a refused destination afterwards, for the workspace", async () => {
      await startSession();
      raise("d8", "late.example.org");
      await sandbox.decide({ requestId: "d8", allow: false });
      expect(await sandbox.decide({ requestId: "d8", allow: false, remember: true })).toEqual({
        ok: true,
        remembered: "late.example.org",
        late: true,
      });
      expect(state.workspaces[0].sandboxBlockedDomains).toEqual(["late.example.org"]);
      expect(state.workspaces[0].sandboxAllowedDomains ?? []).toEqual([]);
    });

    describe("rules and the list of destinations", () => {
      it("lists the allowed and blocked entries with an unknown count, and what tabs asked about with theirs", async () => {
        state.workspaces[0].sandboxAllowedDomains = ["ok.example.org"];
        state.workspaces[0].sandboxBlockedDomains = ["no.example.org"];
        await startSession();
        raise("a1", "ask.example.org");
        raise("a2", "ask.example.org");
        const list = sandbox.listDestinations({ workspaceId: "w1" });
        expect(list[0]).toMatchObject({ destination: "ask.example.org", rule: "ask", count: 2, pending: true });
        expect(typeof list[0]!.lastAt).toBe("number");
        expect(list.slice(1)).toEqual([
          { destination: "no.example.org", rule: "block", count: null, lastAt: null, pending: false },
          { destination: "ok.example.org", rule: "allow", count: null, lastAt: null, pending: false },
        ]);
      });

      it("folds a host a wildcard entry covers into that entry, and counts the attempts after an answer", async () => {
        state.workspaces[0].sandboxAllowedDomains = ["*.ok.example.org"];
        await startSession();
        raise("w1a", "x.ok.example.org");
        raise("p1", "once.example.org");
        await sandbox.decide({ requestId: "p1", allow: true });
        const list = sandbox.listDestinations({ workspaceId: "w1" });
        expect(list).toHaveLength(2);
        expect(list).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ destination: "once.example.org", rule: "ask", count: 1, pending: false }),
            expect.objectContaining({ destination: "*.ok.example.org", rule: "allow", count: 1 }),
          ]),
        );
      });

      it("rejects an unknown workspace", () => {
        expect(() => sandbox.listDestinations({ workspaceId: "nope" })).toThrow(/no longer exists/);
      });

      it("keeps the two lists exclusive in both directions and clears both for ask", async () => {
        const rule = (destination: string, r: "allow" | "block" | "ask") =>
          sandbox.setDestinationRule({ workspaceId: "w1", destination, rule: r });
        await rule("Api.Example.org", "allow");
        expect(state.workspaces[0].sandboxAllowedDomains).toEqual(["api.example.org"]);
        await rule("api.example.org", "block");
        expect(state.workspaces[0].sandboxAllowedDomains).toEqual([]);
        expect(state.workspaces[0].sandboxBlockedDomains).toEqual(["api.example.org"]);
        await rule("api.example.org", "allow");
        expect(state.workspaces[0].sandboxBlockedDomains).toEqual([]);
        expect(state.workspaces[0].sandboxAllowedDomains).toEqual(["api.example.org"]);
        await rule("api.example.org", "ask");
        expect(state.workspaces[0].sandboxAllowedDomains).toEqual([]);
        expect(state.workspaces[0].sandboxBlockedDomains).toEqual([]);
        expect(broadcasts).toBe(4);
      });

      it("refuses anything but a named host, and a full list, with an error the user can read", async () => {
        for (const destination of ["10.0.0.7", "*", "not a host"]) {
          await expect(sandbox.setDestinationRule({ workspaceId: "w1", destination, rule: "block" })).rejects.toThrow(
            /named host/,
          );
        }
        state.workspaces[0].sandboxBlockedDomains = Array.from({ length: 100 }, (_, i) => `h${i}.example.org`);
        await expect(
          sandbox.setDestinationRule({ workspaceId: "w1", destination: "new.example.org", rule: "block" }),
        ).rejects.toThrow(/at most 100/);
        // Moving an entry that is already on the full list is not growing it.
        await sandbox.setDestinationRule({ workspaceId: "w1", destination: "h1.example.org", rule: "block" });
        expect(state.workspaces[0].sandboxBlockedDomains).toHaveLength(100);
        await expect(
          sandbox.setDestinationRule({ workspaceId: "nope", destination: "a.example.org", rule: "allow" }),
        ).rejects.toThrow(/no longer exists/);
      });

      it("answers the tabs that wait on the destination to match the rule, and leaves them waiting for ask", async () => {
        await startSession();
        raise("s1", "go.example.org");
        raise("s2", "stop.example.org");
        raise("s3", "other.example.org");
        await sandbox.setDestinationRule({ workspaceId: "w1", destination: "other.example.org", rule: "ask" });
        expect(sandbox.listPending()).toHaveLength(3);
        await sandbox.setDestinationRule({ workspaceId: "w1", destination: "go.example.org", rule: "allow" });
        await sandbox.setDestinationRule({ workspaceId: "w1", destination: "stop.example.org", rule: "block" });
        expect(readFileSync(decisionFile("s1"), "utf8")).toBe(JSON.stringify({ allow: true }));
        expect(readFileSync(decisionFile("s2"), "utf8")).toBe(JSON.stringify({ allow: false }));
        expect(sandbox.listPending().map((request) => request.id)).toEqual(["s3"]);
      });

      it("applies a rule to the isolated tasks below the workspace, without overwriting their own entries", async () => {
        state.workspaces.push(
          {
            id: "t1",
            profileId: "p1",
            cwd: "/x",
            sandboxEnabled: true,
            kind: "task",
            task: { parentWorkspaceId: "w1" },
            sandboxAllowedDomains: ["own.example.org"],
          },
          { id: "other", profileId: "p1", cwd: "/x", sandboxEnabled: true },
        );
        await sandbox.setDestinationRule({ workspaceId: "w1", destination: "a.example.org", rule: "block" });
        expect(state.workspaces[1].sandboxBlockedDomains).toEqual(["a.example.org"]);
        expect(state.workspaces[1].sandboxAllowedDomains).toEqual(["own.example.org"]);
        expect(state.workspaces[2].sandboxBlockedDomains).toBeUndefined();
      });

      it("refuses an always-deny under an allowed wildcard, and a pending request stays open for another answer", async () => {
        await startSession();
        raise("w1", "api.example.org");
        state.workspaces[0].sandboxAllowedDomains = ["*.example.org"];
        await expect(sandbox.decide({ requestId: "w1", allow: false, remember: true })).rejects.toThrow(
          '"api.example.org" is allowed by "*.example.org". Remove that rule first, or deny it only for now.',
        );
        expect(sandbox.service.getRequest("w1")?.state).toBe("pending");
        expect(state.workspaces[0].sandboxBlockedDomains).toBeUndefined();
        await expect(
          sandbox.setDestinationRule({ workspaceId: "w1", destination: "api.example.org", rule: "block" }),
        ).rejects.toThrow(/is allowed by "\*\.example\.org"/u);
        // Deny for now still works, and so does a block the wildcard does not cover.
        expect(await sandbox.decide({ requestId: "w1", allow: false })).toEqual({ ok: true, remembered: "" });
        await sandbox.setDestinationRule({ workspaceId: "w1", destination: "other.test.org", rule: "block" });
        expect(state.workspaces[0].sandboxBlockedDomains).toEqual(["other.test.org"]);
      });

      it("walks review and new-branch workspaces too, but only those of the same profile", async () => {
        state.workspaces.push(
          {
            id: "rev",
            profileId: "p1",
            cwd: "/x",
            sandboxEnabled: true,
            review: { parentWorkspaceId: "w1" },
          },
          {
            id: "rev-child",
            profileId: "p1",
            cwd: "/x",
            sandboxEnabled: true,
            kind: "task",
            task: { parentWorkspaceId: "rev" },
          },
          {
            id: "foreign",
            profileId: "p2",
            cwd: "/x",
            sandboxEnabled: true,
            kind: "task",
            task: { parentWorkspaceId: "w1" },
          },
          {
            id: "foreign-child",
            profileId: "p1",
            cwd: "/x",
            sandboxEnabled: true,
            quickfix: { parentWorkspaceId: "foreign" },
          },
        );
        await sandbox.setDestinationRule({ workspaceId: "w1", destination: "a.example.org", rule: "block" });
        const blocked = (id: string) => state.workspaces.find((item) => item.id === id)!.sandboxBlockedDomains;
        expect(blocked("rev")).toEqual(["a.example.org"]);
        expect(blocked("rev-child")).toEqual(["a.example.org"]);
        expect(blocked("foreign")).toBeUndefined();
        expect(blocked("foreign-child")).toBeUndefined();
      });
    });
  });

  describe("host commands through the gateway", () => {
    const onPosix = process.platform === "win32" ? it.skip : it;
    const callHostExec = async (capability: string, port: number, body: unknown) => {
      const response = await fetch(`http://127.0.0.1:${port}/broker/${capability}/host-exec`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      const text = await response.text();
      return {
        status: response.status,
        frames: text
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      };
    };
    const open = async () => {
      state.workspaces[0].sandboxHostCommands = [
        { name: "say", program: "/bin/echo", fixedArgs: ["hi"], blockedArgs: ["boom"] },
        { name: "nap", program: "/bin/sleep", fixedArgs: ["30"], blockedArgs: [] },
      ];
      const capability = sandbox.gateway.registerSession({
        sessionId: "w1:p1",
        profileId: "p1",
        workspaceId: "w1",
        brokers: {},
      });
      const port = await sandbox.gateway.listenTcp("127.0.0.1");
      return { capability, port, cwd: state.workspaces[0].cwd };
    };

    onPosix("runs a listed command on the host with its fixed arguments and streams what it prints", async () => {
      const { capability, port, cwd } = await open();
      const { status, frames } = await callHostExec(capability, port, { name: "say", args: ["there"], cwd });
      expect(status).toBe(200);
      const out = frames
        .filter((frame) => "o" in frame)
        .map((frame) => Buffer.from(frame.o, "base64").toString())
        .join("");
      expect(out).toBe("hi there\n");
      expect(frames.at(-1)).toEqual({ exit: 0 });
    });

    onPosix(
      "refuses what the workspace did not list, blocked arguments, and a folder outside the workspace",
      async () => {
        const { capability, port, cwd } = await open();
        expect((await callHostExec(capability, port, { name: "nope", args: [], cwd })).frames[0].error).toMatch(
          /not a host command/u,
        );
        expect((await callHostExec(capability, port, { name: "say", args: ["boom"], cwd })).frames[0].error).toMatch(
          /blocked/u,
        );
        expect(
          (await callHostExec(capability, port, { name: "say", args: [], cwd: os.tmpdir() })).frames[0].error,
        ).toMatch(/not inside/u);
        state.workspaces[0].sandboxEnabled = false;
        expect((await callHostExec(capability, port, { name: "say", args: [], cwd })).frames[0].error).toMatch(
          /not isolated/u,
        );
      },
    );

    onPosix("stops a running command when its session is released", async () => {
      const { capability, port, cwd } = await open();
      const pending = callHostExec(capability, port, { name: "nap", args: [], cwd });
      await vi.waitFor(() => expect(sandbox.hostCommands.activeCount("w1:p1")).toBe(1));
      sandbox.service.release("w1:p1");
      const { frames } = await pending;
      expect(frames.at(-1).error).toMatch(/stopped/u);
      expect(sandbox.hostCommands.activeCount("w1:p1")).toBe(0);
    });
  });

  describe("MCP bridges inside the sandbox", () => {
    it("leaves an ordinary tab's process description alone", () => {
      const base = { execPath: "/app/electron" };
      expect(sandbox.processInfoFor("not-a-sandbox-session", base)).toBe(base);
    });

    it("keeps the app's own executable as node on a native host, reads an asar, and forwards the proxy by name", async () => {
      const workspace = state.workspaces[0];
      await sandbox.hooks.prepare({
        state: state as never,
        workspace: workspace as never,
        panel: { id: "p1", command: "codex" } as never,
        sessionId: "w1:p1",
      });
      const appRoot = temp("app");
      mkdirSync(path.join(appRoot, "dist"), { recursive: true });
      writeFileSync(path.join(appRoot, "package.json"), "{}");
      const entry = path.join(appRoot, "dist", "bridge.js");
      writeFileSync(entry, "");
      const granted = vi.spyOn(sandbox.service, "addReadPaths");
      const info = sandbox.processInfoFor("w1:p1", { execPath: "/app/electron" });
      expect(info.sandbox?.nodePath).toBeNull();
      expect(info.sandbox?.forwardEnv).toEqual(SANDBOX_PROXY_ENV_NAMES);
      expect(info.sandbox?.mapPath(entry)).toBe(entry);
      // The build output, the dependencies and the package.json Node reads for the module type; never the whole package.
      expect(granted).toHaveBeenLastCalledWith("w1:p1", [
        path.join(appRoot, "dist"),
        path.join(appRoot, "node_modules"),
        path.join(appRoot, "package.json"),
      ]);
      expect(info.sandbox?.mapPath("/opt/app/resources/app.asar/dist/bridge.js")).toBe(
        "/opt/app/resources/app.asar/dist/bridge.js",
      );
      expect(info.execPath).toBe("/app/electron");
    });
  });
});
