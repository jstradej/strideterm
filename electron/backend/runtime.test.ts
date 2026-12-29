import fs from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { detectTerminalEnvironment, hasMeaningfulUserInput, orderProfilesByWindowFocus } from "./runtime.js";
import { createSessionId } from "./default-state.js";
import { RemoteClientRegistry } from "./remote-client-registry.js";
import { buildRemoteCore, strayStatePayloadKeys } from "./remote-core.js";
import { APP_CONFIG } from "../../config/app-config.js";
import { SshManager } from "./ssh/ssh-manager.js";
import { SessionManager } from "./session-manager.js";
import { PROGRAM_MODES_OFF } from "../shared/terminal-modes.js";
import {
  registerRuntimeCleanup,
  createFixture,
  fixtures,
  questionFixtureState,
  RM_OPTS,
} from "../../test/helpers/runtime-harness.js";

vi.mock("./logger.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockLogger(importOriginal),
);
vi.mock("./account/account-manager.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockAccountManager(importOriginal),
);
vi.mock("./notifications/classifier.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClassifier(importOriginal),
);
vi.mock("./claude-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClaudeHookConfig(importOriginal),
);
vi.mock("./opencode-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockOpencodeHookConfig(importOriginal),
);

registerRuntimeCleanup();

describe("detectTerminalEnvironment", () => {
  test("reports conpty for supported Windows builds", () => {
    expect(detectTerminalEnvironment({ platform: "win32", release: "10.0.26100" })).toEqual({
      platform: "win32",
      windowsPty: {
        backend: "conpty",
        buildNumber: 26100,
      },
    });
  });

  test("reports winpty for legacy Windows builds", () => {
    expect(detectTerminalEnvironment({ platform: "win32", release: "10.0.17763" })).toEqual({
      platform: "win32",
      windowsPty: {
        backend: "winpty",
        buildNumber: 17763,
      },
    });
  });

  test("omits windowsPty outside Windows", () => {
    expect(detectTerminalEnvironment({ platform: "linux", release: "6.8.0" })).toEqual({
      platform: "linux",
    });
  });
});

describe("hasMeaningfulUserInput", () => {
  test("returns false for empty/undefined input", () => {
    expect(hasMeaningfulUserInput("")).toBe(false);
    expect(hasMeaningfulUserInput(null)).toBe(false);
    expect(hasMeaningfulUserInput(undefined)).toBe(false);
  });

  test("returns false for SGR mouse events (click, drag, wheel)", () => {
    expect(hasMeaningfulUserInput("\x1b[<0;40;12M")).toBe(false);
    expect(hasMeaningfulUserInput("\x1b[<0;40;12m")).toBe(false);
    expect(hasMeaningfulUserInput("\x1b[<64;10;5M")).toBe(false); // wheel up
  });

  test("returns false for X10 mouse events", () => {
    expect(hasMeaningfulUserInput("\x1b[M   ")).toBe(false);
  });

  test("returns false for focus in/out", () => {
    expect(hasMeaningfulUserInput("\x1b[I")).toBe(false);
    expect(hasMeaningfulUserInput("\x1b[O")).toBe(false);
  });

  test("returns false for concatenated passive sequences", () => {
    expect(hasMeaningfulUserInput("\x1b[I\x1b[<0;40;12M\x1b[<0;40;12m\x1b[O")).toBe(false);
  });

  test("returns true for typed characters", () => {
    expect(hasMeaningfulUserInput("a")).toBe(true);
    expect(hasMeaningfulUserInput("hello")).toBe(true);
  });

  test("returns true for Enter and control chars", () => {
    expect(hasMeaningfulUserInput("\r")).toBe(true);
    expect(hasMeaningfulUserInput("\x03")).toBe(true); // Ctrl+C
  });

  test("returns true for arrow keys and function keys", () => {
    expect(hasMeaningfulUserInput("\x1b[A")).toBe(true); // up arrow
    expect(hasMeaningfulUserInput("\x1b[B")).toBe(true); // down arrow
    expect(hasMeaningfulUserInput("\x1bOP")).toBe(true); // F1
  });

  test("returns false for emulator replies to a program's query", () => {
    // Agent TUIs issue these on startup and on every resize; none mean the
    // user did anything.
    expect(hasMeaningfulUserInput("\x1b[?1;2c")).toBe(false); // DA1
    expect(hasMeaningfulUserInput("\x1b[>0;276;0c")).toBe(false); // DA2
    expect(hasMeaningfulUserInput("\x1b[24;80R")).toBe(false); // cursor position report
    expect(hasMeaningfulUserInput("\x1b[?24;80R")).toBe(false); // DECXCPR
    expect(hasMeaningfulUserInput("\x1b[0n")).toBe(false); // device status "ready"
    expect(hasMeaningfulUserInput("\x1b[?2026;2$y")).toBe(false); // mode report
    expect(hasMeaningfulUserInput("\x1b[8;40;120t")).toBe(false); // window size report
    expect(hasMeaningfulUserInput("\x1bP1$r0m\x1b\\")).toBe(false); // DECRQSS reply
    expect(hasMeaningfulUserInput("\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\")).toBe(false); // bg colour reply
    expect(hasMeaningfulUserInput("\x1b]11;rgb:1e1e/1e1e/1e1e\x07")).toBe(false); // BEL-terminated
  });

  test.each([
    "\x1b[?1;0;256S",
    "\x1b[?2;0;367;675S",
    "\x1b[?2;1S",
    "\x1b[?997;1n",
    "\x1b[?0u",
    "\x1b_Gi=40;OK\x1b\\",
    "\x1b_Gi=40,p=1;ENOENT:missing\x1b\\",
  ])("graphics and capability reports are passive but a following key still counts (%j)", (reply) => {
    expect(hasMeaningfulUserInput(reply)).toBe(false);
    expect(hasMeaningfulUserInput(reply + "\x1b[1;2S")).toBe(true);
    expect(hasMeaningfulUserInput(reply + "\x1b[13;2u")).toBe(true);
  });

  test("emulator-reply filtering does not swallow real keys", () => {
    expect(hasMeaningfulUserInput("\x1b[C")).toBe(true); // right arrow vs. DA final byte `c`
    expect(hasMeaningfulUserInput("\x1b[D")).toBe(true); // left arrow
    expect(hasMeaningfulUserInput("\x1b[3~")).toBe(true); // Delete
    expect(hasMeaningfulUserInput("\x1b[200~ls -la\x1b[201~")).toBe(true); // bracketed paste
    expect(hasMeaningfulUserInput("\x1b")).toBe(true); // bare Escape
    expect(hasMeaningfulUserInput("cat")).toBe(true);
  });

  test("returns true when mouse event is followed by typed text", () => {
    expect(hasMeaningfulUserInput("\x1b[<0;40;12Mabc")).toBe(true);
  });
});

describe("orderProfilesByWindowFocus", () => {
  const slots = [
    { id: "w1", profileId: "a", lastFocusedAt: 100 },
    { id: "w2", profileId: "b", lastFocusedAt: 200 },
    { id: "w3", profileId: "a", lastFocusedAt: 300 },
    { id: "w4", profileId: "c", lastFocusedAt: 50 },
  ];

  test("falls back to the slots' own timestamps before any window took focus", () => {
    expect(orderProfilesByWindowFocus(slots, new Map())).toEqual(["a", "b", "c"]);
  });

  test("the live focus record wins, and a profile with two windows appears once", () => {
    const focusedAt = new Map([
      ["w4", 1000],
      ["w2", 900],
    ]);
    expect(orderProfilesByWindowFocus(slots, focusedAt)).toEqual(["c", "b", "a"]);
  });
});

describe("runtime integration", () => {
  test("includes terminal environment in payload", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    expect(fixture.runtime.getPayload().environment).toMatchObject(detectTerminalEnvironment());
  });

  // The remote adapter warns about any top-level payload key outside
  // STATE_PAYLOAD_KEYS (a result bolted onto the payload, lost for v2 clients).
  // A new getPayload() section must be added there, or every response warns.
  test("every top-level getPayload() key is a known state payload key", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    expect(strayStatePayloadKeys(fixture.runtime.getPayload())).toEqual([]);
  });

  // main.ts detects the distribution (electron/shared/app-distribution.ts) and hands it in; it decides
  // where updates come from, for the desktop and for every remote client.
  test("a Microsoft Store runtime says so to every client and never asks GitHub for updates", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    try {
      const fixture = await createFixture({ dependencies: { distribution: "microsoft-store" } });
      fixtures.push(fixture);
      const storeMeta = {
        distribution: "microsoft-store",
        microsoftStoreUrl: APP_CONFIG.app.microsoftStoreUrl,
        versionCheck: { updateChannel: "microsoft-store", storeUrl: APP_CONFIG.app.microsoftStoreUrl },
      };

      expect(fixture.runtime.getPayload().meta).toMatchObject(storeMeta);
      await expect(fixture.runtime.checkForUpdates()).resolves.toEqual(storeMeta.versionCheck);
      expect(fetchSpy.mock.calls.filter(([url]) => String(url).includes("github.com"))).toEqual([]);

      // What the remote server sends a protocol-2 client (every mobile session is one).
      const registry = new RemoteClientRegistry();
      fixture.runtime.setRemoteClientRegistry(registry);
      registry.getOrCreate("phone", fixture.store.getState(), "default");
      const core = buildRemoteCore(
        registry.composePayload("phone", fixture.runtime.getPayload()) as Record<string, unknown>,
      );
      expect(core.meta).toMatchObject(storeMeta);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("an installer runtime keeps checking GitHub releases", async () => {
    const githubRequests: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (!url.startsWith("https://api.github.com/")) throw new Error("offline");
      githubRequests.push(url);
      const release = {
        tag_name: "v999.0.0",
        html_url: "https://github.com/x/y/releases/tag/v999.0.0",
        published_at: "2026-10-01T00:00:00Z",
        prerelease: false,
        draft: false,
      };
      return new Response(JSON.stringify([release]), { status: 200, headers: { etag: '"e1"' } });
    });
    try {
      const fixture = await createFixture({ dependencies: { distribution: "windows-installer" } });
      fixtures.push(fixture);

      expect(fixture.runtime.getPayload().meta.distribution).toBe("windows-installer");
      await expect(fixture.runtime.checkForUpdates()).resolves.toMatchObject({
        latestVersion: "999.0.0",
        versionsBehind: 1,
      });
      expect(githubRequests).toHaveLength(1);
      expect(githubRequests[0]).toMatch(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/releases\?per_page=50$/);
      expect(fixture.runtime.getPayload().meta.versionCheck).toMatchObject({ versionsBehind: 1 });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("forwards payload-free SSH state events during host create, save, and delete", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);
    const forwarded: unknown[] = [];
    fixture.runtime.on("ssh:state", (payload: unknown) => forwarded.push(payload));

    const host = await fixture.runtime["ssh:hosts:create"]({
      name: "mini-local",
      host: "mini.local",
      username: "js",
      advanced: { launchVia: "system-ssh" },
    });
    expect(host).toMatchObject({ host: "mini.local", username: "js" });

    const updated = await fixture.runtime["ssh:hosts:update"]({
      id: host.id,
      patch: { name: "mini-local-saved" },
    });
    expect(updated).toMatchObject({ id: host.id, name: "mini-local-saved" });

    expect(await fixture.runtime["ssh:hosts:delete"]({ id: host.id })).toEqual({ ok: true });
    expect(forwarded).toEqual([undefined, undefined, undefined]);
  });

  test("forwards owned SSH test prompts and connection status while suppressing MCP internals", async () => {
    let sshManager: SshManager | null = null;
    class CapturedSshManager extends SshManager {
      constructor(options: ConstructorParameters<typeof SshManager>[0]) {
        super(options);
        sshManager = this;
      }
    }
    const fixture = await createFixture({ dependencies: { SshManager: CapturedSshManager } });
    fixtures.push(fixture);
    vi.spyOn(sshManager!, "createSession").mockResolvedValue({} as never);
    const testStates: Array<{ sessionId: string; status: string }> = [];
    const prompts: unknown[] = [];
    const hostKeys: unknown[] = [];
    const connectionEvents: unknown[] = [];
    fixture.runtime.on("ssh:test:state", (payload: { sessionId: string; status: string }) => testStates.push(payload));
    fixture.runtime.on("ssh:auth-prompt", (payload: unknown) => prompts.push(payload));
    fixture.runtime.on("ssh:host-key-change", (payload: unknown) => hostKeys.push(payload));
    fixture.runtime.on("ssh:connection-state", (payload: unknown) => connectionEvents.push(payload));

    const started = await fixture.runtime.sshTestStart(
      {
        profileId: "default",
        draft: { name: "test host", host: "test.example", username: "tester", advanced: { launchVia: "ssh2" } },
      },
      "window-main",
    );
    const prompt = { sessionId: started.sessionId, promptId: "prompt-1", kind: "password" };
    sshManager!.emit("ssh:auth-prompt", prompt);
    const hostKey = { sessionId: started.sessionId, fingerprint: "SHA256:test" };
    sshManager!.emit("ssh:host-key-change", hostKey);
    sshManager!.emit("ssh:connection-state", { sessionId: started.sessionId, status: "connected" });

    expect(prompts).toEqual([prompt]);
    expect(hostKeys).toEqual([hostKey]);
    expect(fixture.runtime.sshTestSessionOwner(started.sessionId)).toBe("window-main");
    expect(testStates.map(({ status }) => status)).toEqual(["connecting", "authenticated"]);
    expect(connectionEvents).toEqual([{ sessionId: started.sessionId, status: "connected" }]);

    sshManager!.emit("ssh:connection-state", { sessionId: "ssh-mcp:private-op", status: "connected" });
    expect(connectionEvents).toHaveLength(1);

    const failed = await fixture.runtime.sshTestStart(
      {
        profileId: "default",
        draft: { name: "failing host", host: "fail.example", username: "tester", advanced: { launchVia: "ssh2" } },
      },
      "window-main",
    );
    sshManager!.emit("ssh:connection-state", {
      sessionId: failed.sessionId,
      status: "error",
      error: "authentication failed",
    });
    expect(testStates.at(-1)).toMatchObject({ sessionId: failed.sessionId, status: "error" });
  });

  test("per-panel SSH MCP stays opt-in and keeps its capability out of argv and state", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let brokerOptions: any;
    let mintCount = 0;
    const broker = {
      async start() {
        return { url: "http://127.0.0.1:43129/ssh-mcp" };
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mintGrant(context: any) {
        brokerOptions.mintedContext = context;
        mintCount += 1;
        return { url: "http://127.0.0.1:43129/ssh-mcp", capability: `capability-secret-test-value-${mintCount}` };
      },
      revokeSession: vi.fn(),
      revokeInvalid: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const workspace = {
      id: "ssh-mcp-workspace",
      name: "SSH MCP test",
      kind: "terminal",
      cwd: process.cwd(),
      profileId: "default",
      activePanelId: "agent",
      panels: [
        { id: "agent", title: "Claude", command: "claude", sshMcpEnabled: true },
        { id: "agent-off", title: "Claude without SSH", command: "claude", sshMcpEnabled: false },
      ],
    };
    const fixture = await createFixture({
      initialState: { workspaces: [workspace] },
      dependencies: {
        enableAgentSshMcp: true,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        createSshMcpBroker: (options: any) => {
          brokerOptions = options;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return broker as any;
        },
      },
    });
    fixtures.push(fixture);

    const sessionId = createSessionId(workspace.id, "agent");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const savedWorkspace = fixture.store.getState().workspaces.find((item: any) => item.id === workspace.id);
    if (!savedWorkspace) throw new Error("Saved workspace fixture was not found.");
    const disabledPanel = savedWorkspace.panels.find((item: { id: string }) => item.id === "agent-off");
    expect(
      fixture.sessionManager.getSessionLaunch({
        workspace: savedWorkspace,
        panel: disabledPanel,
        sessionId: `${workspace.id}:agent-off`,
      }),
    ).toBeNull();
    expect(mintCount).toBe(0);
    fixture.sessionManager.sessions.set(sessionId, {
      id: sessionId,
      status: "running",
      workspaceId: workspace.id,
      panelId: "agent",
      kind: "terminal",
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const panel = savedWorkspace.panels.find((item: any) => item.id === "agent");

    const launch = fixture.sessionManager.getSessionLaunch({ workspace: savedWorkspace, panel, sessionId });

    expect(launch.env.STRIDETERM_SSH_MCP_CAPABILITY).toBe("capability-secret-test-value-1");
    expect(launch.args.join(" ")).not.toContain("capability-secret-test-value");
    expect(JSON.stringify(fixture.store.getState())).not.toContain("capability-secret-test-value");
    expect(brokerOptions.isGrantLive(brokerOptions.mintedContext)).toBe(true);

    const privateTerminalEvents: unknown[] = [];
    fixture.runtime.on("terminal:data", (payload: unknown) => privateTerminalEvents.push(payload));
    fixture.sessionManager.emit("terminal:data", { sessionId: "ssh-mcp:private-op", data: "private" });
    expect(privateTerminalEvents).toEqual([]);

    await fixture.runtime.saveWorkspace({
      ...savedWorkspace,
      panels: savedWorkspace.panels.map((item: { id: string; sshMcpEnabled?: boolean }) => ({
        ...item,
        sshMcpEnabled: false,
      })),
    });
    expect(broker.revokeInvalid).toHaveBeenCalled();
    expect(brokerOptions.isGrantLive(brokerOptions.mintedContext)).toBe(false);
    fixture.sessionManager.emit("terminal:exit", { sessionId, exitCode: 0, intentional: false });
    expect(broker.revokeSession).toHaveBeenCalledWith(sessionId);
  });

  test("a plain Codex tab is launched with --no-daemon without touching the stored command", async () => {
    const execFileText = vi.fn(async () => ({ stdout: "codex-cli 0.166.0\n", stderr: "" }));
    const workspace = {
      id: "codex-no-daemon",
      name: "Codex no-daemon test",
      kind: "terminal",
      cwd: process.cwd(),
      profileId: "default",
      activePanelId: "codex",
      panels: [
        { id: "codex", title: "Codex", command: "codex --yolo" },
        { id: "codex-exec", title: "Codex exec", command: "codex exec hi" },
        { id: "claude", title: "Claude", command: "claude" },
        { id: "custom", title: "Custom", command: "codex", launch: { file: "wsl.exe", args: ["codex"] } },
      ],
    };
    const fixture = await createFixture({ initialState: { workspaces: [workspace] }, dependencies: { execFileText } });
    fixtures.push(fixture);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const saved = fixture.store.getState().workspaces.find((item: any) => item.id === workspace.id)!;
    const launchFor = (panelId: string) =>
      fixture.sessionManager.getSessionLaunch({
        workspace: saved,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        panel: saved.panels.find((item: any) => item.id === panelId),
        sessionId: `${workspace.id}:${panelId}`,
      });

    expect(launchFor("codex")).toEqual({ command: "codex --no-daemon --yolo" });
    await vi.waitFor(() => expect(execFileText).toHaveBeenCalledTimes(1));
    expect(launchFor("codex-exec")).toBeNull();
    expect(launchFor("claude")).toBeNull();
    expect(launchFor("custom")).toBeNull();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(saved.panels.find((item: any) => item.id === "codex")!.command).toBe("codex --yolo");
  });

  test("a plain Codex tab on a Codex older than 0.157 keeps its command", async () => {
    const execFileText = vi.fn(async () => ({ stdout: "codex-cli 0.150.0\n", stderr: "" }));
    const workspace = {
      id: "codex-old",
      name: "Codex old test",
      kind: "terminal",
      cwd: process.cwd(),
      profileId: "default",
      activePanelId: "codex",
      panels: [{ id: "codex", title: "Codex", command: "codex" }],
    };
    const fixture = await createFixture({ initialState: { workspaces: [workspace] }, dependencies: { execFileText } });
    fixtures.push(fixture);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const saved = fixture.store.getState().workspaces.find((item: any) => item.id === workspace.id)!;
    const ctx = { workspace: saved, panel: saved.panels[0], sessionId: `${workspace.id}:codex` };
    fixture.sessionManager.getSessionLaunch(ctx);
    await vi.waitFor(() => expect(execFileText).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fixture.sessionManager.getSessionLaunch(ctx)).toBeNull();
  });

  test("workspace-wide SSH tools opt-in mints for an eligible agent tab and skips a shell tab without failing it", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let brokerOptions: any;
    let mintCount = 0;
    const broker = {
      async start() {
        return { url: "http://127.0.0.1:43129/ssh-mcp" };
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mintGrant(context: any) {
        brokerOptions.mintedContext = context;
        mintCount += 1;
        return { url: "http://127.0.0.1:43129/ssh-mcp", capability: `workspace-capability-secret-${mintCount}` };
      },
      revokeSession: vi.fn(),
      revokeInvalid: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const workspace = {
      id: "ssh-mcp-workspace-wide",
      name: "SSH MCP workspace test",
      kind: "terminal",
      cwd: process.cwd(),
      profileId: "default",
      sshMcpEnabled: true,
      activePanelId: "agent",
      panels: [
        { id: "agent", title: "Claude", command: "claude" },
        { id: "shell", title: "Shell", command: "" },
      ],
    };
    const fixture = await createFixture({
      initialState: { workspaces: [workspace] },
      dependencies: {
        enableAgentSshMcp: true,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        createSshMcpBroker: (options: any) => {
          brokerOptions = options;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return broker as any;
        },
      },
    });
    fixtures.push(fixture);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const savedWorkspace = fixture.store.getState().workspaces.find((item: any) => item.id === workspace.id);
    if (!savedWorkspace) throw new Error("Saved workspace fixture was not found.");
    expect(savedWorkspace.sshMcpEnabled).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const shellPanel = savedWorkspace.panels.find((item: any) => item.id === "shell");
    expect(
      fixture.sessionManager.getSessionLaunch({
        workspace: savedWorkspace,
        panel: shellPanel,
        sessionId: `${workspace.id}:shell`,
      }),
    ).toBeNull();
    expect(mintCount).toBe(0);

    const sessionId = createSessionId(workspace.id, "agent");
    fixture.sessionManager.sessions.set(sessionId, {
      id: sessionId,
      status: "running",
      workspaceId: workspace.id,
      panelId: "agent",
      kind: "terminal",
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const agentPanel = savedWorkspace.panels.find((item: any) => item.id === "agent");
    const launch = fixture.sessionManager.getSessionLaunch({ workspace: savedWorkspace, panel: agentPanel, sessionId });
    expect(launch.env.STRIDETERM_SSH_MCP_CAPABILITY).toBe("workspace-capability-secret-1");
    expect(launch.args.join(" ")).not.toContain("workspace-capability-secret");
    expect(JSON.stringify(fixture.store.getState())).not.toContain("workspace-capability-secret");
    expect(brokerOptions.isGrantLive(brokerOptions.mintedContext)).toBe(true);

    await fixture.runtime.saveWorkspace({ ...savedWorkspace, sshMcpEnabled: false });
    expect(broker.revokeInvalid).toHaveBeenCalled();
    expect(brokerOptions.isGrantLive(brokerOptions.mintedContext)).toBe(false);
  });

  test("a review workspace's agent tab gets a per-tab Git capability in its environment — never in argv or state — scoped to its PR, and it ends with the link", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let brokerOptions: any;
    let mintCount = 0;
    const broker = {
      async start() {
        return { url: "http://127.0.0.1:43130/review-git" };
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mintGrant(context: any) {
        brokerOptions.mintedContext = context;
        mintCount += 1;
        return { url: "http://127.0.0.1:43130/review-git", capability: `review-git-secret-test-value-${mintCount}` };
      },
      revokeSession: vi.fn(),
      revokeInvalid: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const workspace = {
      id: "review-ws",
      name: "Review",
      kind: "terminal",
      cwd: process.cwd(),
      profileId: "default",
      internalMcpEnabled: true,
      activePanelId: "agent",
      panels: [
        { id: "agent", title: "Claude", command: "claude" },
        { id: "shell", title: "Shell", command: "" },
      ],
      review: {
        provider: "azure-devops",
        prKey: "ado-main:repo-1:123",
        connectionId: "ado-main",
        sourceRepository: {
          id: "repo-1",
          name: "web-app",
          fullName: "Platform/web-app",
          remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-app",
          sameAsTarget: true,
          canPush: null,
        },
        pullRequest: { id: 123, sourceRefName: "refs/heads/feature/login-fix", targetRefName: "refs/heads/main" },
      },
    };
    const fixture = await createFixture({
      initialState: { workspaces: [workspace] },
      dependencies: {
        enableInternalMcp: true,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        createReviewGitBroker: (options: any) => {
          brokerOptions = options;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return broker as any;
        },
      },
    });
    fixtures.push(fixture);

    (
      fixture.reviewBridgeStore.getPullRequestContext as unknown as { mockReturnValue: (value: unknown) => void }
    ).mockReturnValue({
      prKey: "ado-main:repo-1:123",
      rootPath: "/tmp/review-root",
      repository: { id: "repo-1", name: "web-app" },
      pullRequest: { id: 123, title: "Fix login redirect" },
      databasePath: "/tmp/review-root/review-bridge.db",
      exportDir: "/tmp/review-root/export",
      briefMarkdownPath: "/tmp/review-root/brief.md",
      briefJsonPath: "/tmp/review-root/brief.json",
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const saved = fixture.store.getState().workspaces.find((item: any) => item.id === workspace.id);
    const agentPanel = saved!.panels.find((item: { id: string }) => item.id === "agent");
    const sessionId = createSessionId(workspace.id, "agent");
    fixture.sessionManager.sessions.set(sessionId, {
      id: sessionId,
      status: "running",
      workspaceId: workspace.id,
      panelId: "agent",
      kind: "terminal",
    });

    const launch = fixture.sessionManager.getSessionLaunch({ workspace: saved, panel: agentPanel, sessionId });

    expect(mintCount).toBe(1);
    expect(launch.env.STRIDETERM_REVIEW_GIT_URL).toBe("http://127.0.0.1:43130/review-git");
    expect(launch.env.STRIDETERM_REVIEW_GIT_CAPABILITY).toBe("review-git-secret-test-value-1");
    expect(launch.env.STRIDETERM_INTERNAL_MCP_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/internal-mcp$/);
    const internalCapability = launch.env.STRIDETERM_INTERNAL_MCP_CAPABILITY;
    expect(internalCapability).toBeTruthy();
    expect(launch.args.join(" ")).toContain('"strideterm"');
    expect(launch.args.join(" ")).not.toContain("review-git-secret-test-value");
    expect(launch.args.join(" ")).not.toContain(internalCapability);
    expect(JSON.stringify(fixture.store.getState())).not.toContain("review-git-secret-test-value");
    // The briefing that ships with it tells the agent to ask with AskUserQuestion and wait.
    expect(launch.args.join(" ")).toContain("AskUserQuestion");
    expect(brokerOptions.mintedContext).toMatchObject({
      sessionId,
      profileId: "default",
      workspaceId: "review-ws",
      panelId: "agent",
      prKey: "ado-main:repo-1:123",
      agent: "claude",
      command: "claude",
    });
    expect(brokerOptions.isGrantLive(brokerOptions.mintedContext)).toBe(true);

    // A shell tab in the same workspace is not an agent: no capability for it.
    const shellPanel = saved!.panels.find((item: { id: string }) => item.id === "shell");
    expect(
      fixture.sessionManager.getSessionLaunch({
        workspace: saved,
        panel: shellPanel,
        sessionId: `${workspace.id}:shell`,
      }),
    ).toBeNull();
    expect(mintCount).toBe(1);

    // Detaching the workspace from its PR ends the capability for new requests.
    await fixture.runtime.saveWorkspace({ ...saved, review: null });
    expect(broker.revokeInvalid).toHaveBeenCalled();
    expect(brokerOptions.isGrantLive(brokerOptions.mintedContext)).toBe(false);

    // And so does closing the tab's session.
    fixture.sessionManager.emit("terminal:exit", { sessionId, exitCode: 0, intentional: false });
    expect(broker.revokeSession).toHaveBeenCalledWith(sessionId);
  });

  test("a quickfix branch without a PR gets the Git capability in its environment, bound to its recorded branch; one without a recorded branch and a plain Git workspace do not", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let brokerOptions: any;
    const minted: Array<Record<string, unknown>> = [];
    const broker = {
      async start() {
        return { url: "http://127.0.0.1:43131/review-git" };
      },
      mintGrant(context: Record<string, unknown>) {
        minted.push(context);
        return { url: "http://127.0.0.1:43131/review-git", capability: "pre-pr-secret-test-value-1" };
      },
      revokeSession: vi.fn(),
      revokeInvalid: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const quickfixWorkspace = (id: string, quickfixOverrides: Record<string, unknown> = {}) => ({
      id,
      name: id,
      kind: "terminal",
      cwd: process.cwd(),
      profileId: "default",
      activePanelId: "agent",
      panels: [{ id: "agent", title: "Claude", command: "claude" }],
      review: {
        provider: "azure-devops",
        prKey: "",
        connectionId: "ado-main",
        repository: { id: "repo-1", name: "web-app", remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-app" },
        pullRequest: null,
        role: "author",
      },
      quickfix: {
        connectionId: "ado-main",
        projectName: "Platform",
        repositoryId: "repo-1",
        repositoryName: "web-app",
        remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-app",
        baseBranch: "main",
        parentWorkspaceId: "",
        branchName: "fix/login",
        ...quickfixOverrides,
      },
    });
    const plainWorkspace = {
      id: "plain-ws",
      name: "Plain",
      kind: "terminal",
      cwd: process.cwd(),
      profileId: "default",
      activePanelId: "agent",
      panels: [{ id: "agent", title: "Claude", command: "claude" }],
    };
    const fixture = await createFixture({
      initialState: {
        workspaces: [quickfixWorkspace("qf-ws"), quickfixWorkspace("qf-old", { branchName: "" }), plainWorkspace],
      },
      dependencies: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        createReviewGitBroker: (options: any) => {
          brokerOptions = options;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return broker as any;
        },
      },
    });
    fixtures.push(fixture);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.reviewBridgeStore as any).getRootPath = () => "/tmp/review-root";
    const launchFor = (id: string) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const saved = fixture.store.getState().workspaces.find((item: any) => item.id === id)!;
      const sessionId = createSessionId(id, "agent");
      fixture.sessionManager.sessions.set(sessionId, {
        id: sessionId,
        status: "running",
        workspaceId: id,
        panelId: "agent",
        kind: "terminal",
      });
      return {
        sessionId,
        launch: fixture.sessionManager.getSessionLaunch({
          workspace: saved,
          panel: saved.panels[0],
          sessionId,
        }),
      };
    };

    const { sessionId, launch } = launchFor("qf-ws");
    expect(launch.env.STRIDETERM_REVIEW_GIT_URL).toBe("http://127.0.0.1:43131/review-git");
    expect(launch.env.STRIDETERM_REVIEW_GIT_CAPABILITY).toBe("pre-pr-secret-test-value-1");
    expect(launch.args.join(" ")).not.toContain("pre-pr-secret-test-value");
    // The briefing reaches Claude even though there is no pull request to describe.
    expect(launch.args.join(" ")).toContain("pull request or quickfix branch");
    expect(launch.args.join(" ")).toContain("AskUserQuestion");
    expect(JSON.stringify(fixture.store.getState())).not.toContain("pre-pr-secret-test-value");
    expect(minted).toHaveLength(1);
    expect(minted[0]).toMatchObject({
      sessionId,
      profileId: "default",
      workspaceId: "qf-ws",
      panelId: "agent",
      prKey: "",
      agent: "claude",
      command: "claude",
      identityKey: expect.stringMatching(/^prepr\|azure-devops\|ado-main\|refs\/heads\/fix\/login\|/u),
    });
    expect(brokerOptions.isGrantLive(minted[0])).toBe(true);

    // A quickfix created before the branch name was kept cannot be bound to a branch: no tools, never a guess.
    const old = launchFor("qf-old");
    expect(old.launch?.env?.STRIDETERM_REVIEW_GIT_URL).toBeUndefined();
    // A plain Git workspace (no quickfix, no PR) gets nothing.
    const plain = launchFor("plain-ws");
    expect(plain.launch?.env?.STRIDETERM_REVIEW_GIT_URL).toBeUndefined();
    expect(minted).toHaveLength(1);

    // A client copy of the workspace cannot retarget the quickfix's repository, branch or baseline.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const saved = fixture.store.getState().workspaces.find((item: any) => item.id === "qf-ws") as any;
    await fixture.runtime.saveWorkspace({
      ...saved,
      quickfix: {
        ...saved.quickfix,
        branchName: "other",
        remoteUrl: "https://example.invalid/evil.git",
        baseBranch: "evil",
        sourceBaselineSha: "c".repeat(40),
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const after = fixture.store.getState().workspaces.find((item: any) => item.id === "qf-ws") as any;
    expect(after.quickfix).toMatchObject({
      branchName: "fix/login",
      remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-app",
      baseBranch: "main",
    });
    expect(after.quickfix.sourceBaselineSha).toBeUndefined();
    fixture.sessionManager.sessions.set(sessionId, {
      id: sessionId,
      status: "running",
      workspaceId: "qf-ws",
      panelId: "agent",
      kind: "terminal",
    });
    expect(brokerOptions.isGrantLive(minted[0])).toBe(true);

    // Deleting the quickfix's identity (panel command change) ends the capability for new requests.
    await fixture.runtime.saveWorkspace({
      ...after,
      panels: [{ ...after.panels[0], command: "codex" }],
    });
    expect(brokerOptions.isGrantLive(minted[0])).toBe(false);
  });

  test("saveWorkspace keeps the runtime-owned source baseline and source repository against a stale or forged client copy", async () => {
    const sourceRepository = {
      id: "repo-1",
      name: "web-app",
      fullName: "Platform/web-app",
      remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-app",
      sameAsTarget: true,
      canPush: null,
    };
    const baseline = "a".repeat(40);
    const workspace = {
      id: "baseline-ws",
      name: "Review",
      kind: "terminal",
      cwd: process.cwd(),
      profileId: "default",
      activePanelId: "shell",
      panels: [{ id: "shell", title: "Shell", command: "" }],
      review: {
        provider: "azure-devops",
        prKey: "ado-main:repo-1:123",
        connectionId: "ado-main",
        sourceRepository,
        sourceBaselineSha: baseline,
        pullRequest: { id: 123, sourceRefName: "refs/heads/feature/login-fix", targetRefName: "refs/heads/main" },
      },
    };
    const fixture = await createFixture({ initialState: { workspaces: [workspace] } });
    fixtures.push(fixture);
    const read = () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.store.getState().workspaces.find((item: any) => item.id === workspace.id) as any).review;
    const saved = fixture.store.getState().workspaces.find((item: { id: string }) => item.id === workspace.id);

    await fixture.runtime.saveWorkspace({
      ...saved,
      review: {
        ...read(),
        sourceBaselineSha: "b".repeat(40),
        sourceRepository: { ...sourceRepository, id: "evil", remoteUrl: "https://example.com/evil.git" },
      },
    });
    expect(read().sourceBaselineSha).toBe(baseline);
    expect(read().sourceRepository).toMatchObject({ id: "repo-1", fullName: "Platform/web-app" });

    // A client that moves the PR onto another source ref loses the baseline instead of carrying it along.
    await fixture.runtime.saveWorkspace({
      ...saved,
      review: {
        ...read(),
        pullRequest: { ...read().pullRequest, sourceRefName: "refs/heads/other" },
      },
    });
    expect(read().sourceBaselineSha).toBeUndefined();
  });

  test("saveWorkspace keeps the review's target repository runtime-owned, on an existing and on a new workspace", async () => {
    const repository = {
      id: "repo-1",
      name: "web-app",
      remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-app",
    };
    const evil = { id: "evil", name: "evil", remoteUrl: "http://127.0.0.1:9/evil.git" };
    const review = {
      provider: "azure-devops",
      prKey: "ado-main:repo-1:123",
      connectionId: "ado-main",
      repository,
      pullRequest: { id: 123, sourceRefName: "refs/heads/feature/login-fix", targetRefName: "refs/heads/main" },
    };
    const workspace = {
      id: "target-ws",
      name: "Review",
      kind: "terminal",
      cwd: process.cwd(),
      profileId: "default",
      activePanelId: "shell",
      panels: [{ id: "shell", title: "Shell", command: "" }],
      review,
    };
    const fixture = await createFixture({ initialState: { workspaces: [workspace] } });
    fixtures.push(fixture);
    const read = (id: string) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fixture.store.getState().workspaces.find((item: any) => item.id === id) as any)?.review;
    const saved = fixture.store.getState().workspaces.find((item: { id: string }) => item.id === workspace.id);

    await fixture.runtime.saveWorkspace(
      { ...saved, review: { ...read(workspace.id), repository: evil } },
      "remote:phone",
    );
    expect(read(workspace.id).repository).toMatchObject(repository);

    await fixture.runtime.saveWorkspace(
      { ...saved, id: "forged-ws", review: { ...review, repository: evil, sourceRepository: evil } },
      "remote:phone",
    );
    expect(read("forged-ws")).toMatchObject({ repository: null, sourceRepository: null });
  });

  test("a mobile restart checks the live panel and preserves the desktop selection", async () => {
    const fixture = await createFixture({ initialState: questionFixtureState() });
    fixtures.push(fixture);
    const { runtime, sessionManager, store } = fixture;
    const restart = vi.spyOn(sessionManager, "restartSession");
    const options = { mobileProfileId: "default" };
    sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "hello" });
    await expect(runtime.restartSession("backend:shell", { mobileProfileId: "other" })).rejects.toThrow("profile");
    await expect(runtime.restartSession("backend:removed", options)).rejects.toThrow("profile");
    expect(restart).not.toHaveBeenCalled();
    expect(runtime.getTerminalReplay("backend:shell")).toEqual({ data: "hello" });

    await runtime.restartSession("backend:shell", options);
    expect(restart).toHaveBeenCalledOnce();
    expect(runtime.getTerminalReplay("backend:shell")).toEqual({ data: "" });
    expect(store.getState().activeWorkspaceId).toBe("frontend");
  });

  test("keeps a bounded terminal replay tail for renderer startup attach", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "hello " });
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "prompt\r\n" });

    expect(fixture.runtime.getTerminalReplay("backend:shell")).toEqual({ data: "hello prompt\r\n" });

    await fixture.runtime.restartSession("backend:shell");
    expect(fixture.runtime.getTerminalReplay("backend:shell")).toEqual({ data: "" });
  });

  test("reports Gemini quota rows only for the local Gemini process that emitted them", async () => {
    const panels = [
      { id: "agent", title: "Gemini", command: "gemini" },
      { id: "shell", title: "Shell", command: "echo gemini" },
    ];
    const fixture = await createFixture({
      initialState: { workspaces: [{ id: "usage", name: "Usage", kind: "terminal", cwd: process.cwd(), panels }] },
    });
    fixtures.push(fixture);
    for (const panel of panels) {
      const sessionId = createSessionId("usage", panel.id);
      fixture.sessionManager.sessions.set(sessionId, {
        id: sessionId,
        workspaceId: "usage",
        panelId: panel.id,
        kind: "terminal",
        command: panel.command,
        status: "running",
      });
      fixture.sessionManager.emit("terminal:data", {
        sessionId,
        data: "\x1b[32mFlash Lite  ▬▬▬▬▬▬▬▬▬  28%  Resets: 1:30 PM (1h)\x1b[0m\r\n",
      });
    }
    const agent = createSessionId("usage", "agent");
    expect(fixture.runtime.readGeminiUsage(agent).windows).toMatchObject([{ label: "Flash Lite", usedPercent: 28 }]);
    expect(fixture.runtime.readGeminiUsage(createSessionId("usage", "shell")).windows).toEqual([]);
    fixture.sessionManager.emit("terminal:spawned", { sessionId: agent });
    expect(fixture.runtime.readGeminiUsage(agent).windows).toEqual([]);
  });

  test("uses terminal output mode when submitting text through SessionManager", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);
    const isBracketedPasteEnabled = fixture.sessionManager.isBracketedPasteEnabled as
      ((sessionId: string) => boolean) | null;
    const writes: string[] = [];
    const sessions = new SessionManager({
      isBracketedPasteEnabled: (sessionId) => isBracketedPasteEnabled?.(sessionId) === true,
    });
    sessions.sessions.set("backend:shell", {
      id: "backend:shell",
      workspaceId: "backend",
      panelId: "shell",
      title: "Shell",
      command: "",
      cols: 80,
      rows: 24,
      status: "running",
      processHandle: { write: (data: string) => writes.push(data) },
    } as never);

    vi.useFakeTimers();
    try {
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "\u001b[?20" });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "04h" });
      sessions.submitToSession("backend:shell", "prompt");
      expect(writes).toEqual(["\u001b[200~prompt\u001b[201~"]);
      await vi.advanceTimersByTimeAsync(200);
      expect(writes).toEqual(["\u001b[200~prompt\u001b[201~", "\r"]);

      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "\u001b[?2004l" });
      sessions.submitToSession("backend:shell", "plain shell text");
      expect(writes.slice(-1)).toEqual(["plain shell text"]);
      await vi.advanceTimersByTimeAsync(200);
      expect(writes.slice(-2)).toEqual(["plain shell text", "\r"]);

      fixture.sessionManager.emit("terminal:spawned", { sessionId: "backend:shell" });
      expect(isBracketedPasteEnabled?.("backend:shell")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("keeps terminal replay after an UNEXPECTED exit so a later client sees the failure output", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "boom\r\n" });
    fixture.sessionManager.emit("terminal:exit", { sessionId: "backend:shell", exitCode: 1, intentional: false });

    // Unexpected exit must NOT drop the buffer — the crash output is still
    // replayable, and the exit notice is folded into the replay so it survives a
    // later subscribe/replay reset (review F6 follow-up).
    expect(fixture.runtime.getTerminalReplay("backend:shell")).toEqual({
      data: `boom\r\n${PROGRAM_MODES_OFF}\r\n[process exited with code 1]\r\n`,
    });
  });

  test("clears terminal replay on an INTENTIONAL exit (restart boundary)", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "old-gen\r\n" });
    fixture.sessionManager.emit("terminal:exit", { sessionId: "backend:shell", exitCode: 0, intentional: true });

    expect(fixture.runtime.getTerminalReplay("backend:shell")).toEqual({ data: "" });
  });

  test("a registered local or SSH session publishes state even before its first output", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);
    const updates = vi.fn();
    fixture.runtime.on("state:updated", updates);
    fixture.sessionManager.sessions.set("backend:shell", { status: "running" });
    fixture.sessionManager.emit("terminal:spawned", { sessionId: "backend:shell" });
    await Promise.resolve();
    expect(updates).toHaveBeenCalledTimes(1);
    fixture.sessionManager.emit("terminal:ssh-ready", { sessionId: "backend:ssh" });
    await Promise.resolve();
    expect(updates).toHaveBeenCalledTimes(2);
  });

  test("a sandboxed spawn publishes state at once, so the tab's isolated badge does not wait for another change", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);
    let broadcasts = 0;
    fixture.runtime.on("state:updated", () => broadcasts++);

    fixture.sessionManager.emit("terminal:spawned", { sessionId: "backend:shell" });
    await Promise.resolve();
    expect(broadcasts).toBe(0);

    fixture.sessionManager.emit("terminal:spawned", { sessionId: "backend:shell", sandboxed: true });
    await Promise.resolve();
    expect(broadcasts).toBe(1);
  });

  test("implicit respawn (terminal:spawned) clears the dead generation's replay but keeps seq", async () => {
    // Review F6: ensureSession respawns an exited session under the SAME id
    // without going through restartSession — the spawn event is the clear
    // boundary, otherwise the crashed generation's screen would be prepended
    // to the new prompt in a later attach/subscribe replay.
    const fixture = await createFixture();
    fixtures.push(fixture);

    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "old-gen crash\r\n" });
    fixture.sessionManager.emit("terminal:exit", { sessionId: "backend:shell", exitCode: 1, intentional: false });
    // Crash output (plus the folded-in exit notice) stays replayable while the
    // session sits exited...
    expect(fixture.runtime.getTerminalReplay("backend:shell")).toEqual({
      data: `old-gen crash\r\n${PROGRAM_MODES_OFF}\r\n[process exited with code 1]\r\n`,
    });

    // ...until a new generation spawns under the same id.
    fixture.sessionManager.emit("terminal:spawned", { sessionId: "backend:shell" });
    expect(fixture.runtime.getTerminalReplay("backend:shell")).toEqual({ data: "" });

    // Sequence continues across the generation boundary (old throughSeq can
    // never shadow new output as a duplicate). seq 1 = crash output, seq 2 = the
    // folded exit notice, seq 3 = the new generation's first output.
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "new-gen\r\n" });
    expect(fixture.runtime.getTerminalReplaySnapshot("backend:shell")).toEqual({
      data: "new-gen\r\n",
      throughSeq: 3,
    });
  });

  test("closeSession (Disconnect SSH) clears replay content but keeps the seq counter", async () => {
    // Finding 1: "Disconnect SSH" keeps the panel in state, so closeSession must
    // CLEAR the replay (drop the dead screen) while KEEPING the sequence counter.
    // Destroying it (seq → 0) would let a renderer/remote client still holding
    // the pre-disconnect throughSeq drop every reconnect frame as a duplicate.
    // The removeSession path synchronously emits a "── Disconnected by user"
    // banner; clearing BEFORE removeSession lands that banner in the kept replay.
    const fixture = await createFixture();
    fixtures.push(fixture);

    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:ssh", data: "ssh output\r\n" });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fixture.sessionManager as any).removeSession = (sessionId: string) => {
      fixture.sessionManager.emit("terminal:data", { sessionId, data: "\r\n── Disconnected by user\r\n" });
      fixture.sessionManager.sessions.delete(sessionId);
    };

    await fixture.runtime.closeSession("backend:ssh");

    // Content is reduced to the disconnect banner, but the counter is preserved
    // (seq 1 = "ssh output", seq 2 = the banner) — NOT reset to 0.
    expect(fixture.runtime.getTerminalReplaySnapshot("backend:ssh")).toEqual({
      data: "\r\n── Disconnected by user\r\n",
      throughSeq: 2,
    });

    // A reconnect (terminal:spawned clears content, keeps seq) then streams: the
    // seq keeps climbing past the old throughSeq instead of restarting at 1, so
    // the fresh frame is never shadowed as a duplicate.
    fixture.sessionManager.emit("terminal:spawned", { sessionId: "backend:ssh" });
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:ssh", data: "reconnected\r\n" });
    expect(fixture.runtime.getTerminalReplaySnapshot("backend:ssh")).toEqual({
      data: "reconnected\r\n",
      throughSeq: 3,
    });
  });

  test("terminal:removed (panel gone from state) destroys the session's replay", async () => {
    // Review F4: syncWithState emits terminal:removed for an orphaned panel; the
    // runtime must drop its replay so removed panels don't leak replay memory and
    // a stale snapshot can't be re-served on a later subscribe. Unlike restart
    // (clear keeps the seq counter), removal resets it.
    const fixture = await createFixture();
    fixtures.push(fixture);

    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "some output" });
    expect(fixture.runtime.getTerminalReplaySnapshot("backend:shell")).toEqual({ data: "some output", throughSeq: 1 });

    fixture.sessionManager.emit("terminal:removed", { sessionId: "backend:shell" });
    expect(fixture.runtime.getTerminalReplaySnapshot("backend:shell")).toEqual({ data: "", throughSeq: 0 });
  });

  test("stamps a monotonic per-session seq on terminal:data matching the replay snapshot", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    const seqs: number[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fixture.runtime.on("terminal:data", (p: any) => seqs.push(p.seq));

    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "a" });
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "b" });

    expect(seqs).toEqual([1, 2]);
    expect(fixture.runtime.getTerminalReplaySnapshot("backend:shell")).toEqual({ data: "ab", throughSeq: 2 });
  });

  test("closes the review bridge store on shutdown", async () => {
    const fixture = await createFixture();
    await fixture.runtime.stop();

    expect(fixture.reviewBridgeStore.close).toHaveBeenCalledTimes(1);
    await fs.rm(fixture.userDataPath, RM_OPTS);
  });

  test("includes review bridge context for active azure review workspaces", async () => {
    const fixture = await createFixture({
      initialState: {
        activeWorkspaceId: "workspace-review",
        workspaces: [
          {
            id: "workspace-review",
            name: "Review",
            kind: "terminal",
            cwd: "/tmp/review",
            activePanelId: "shell",
            review: {
              provider: "azure-devops",
              prKey: "ado-main:repo-1:123",
            },
            panels: [{ id: "shell", title: "Shell", command: "", startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    (
      fixture.reviewBridgeStore.getPullRequestContext as unknown as { mockReturnValue: (value: unknown) => void }
    ).mockReturnValue({
      prKey: "ado-main:repo-1:123",
      briefMarkdownPath: "/tmp/review/agent-brief.md",
      databasePath: "/tmp/review/review-bridge.db",
      tasks: [{ taskKey: "ado-main:repo-1:123:thread:10" }],
      drafts: [],
      syncQueue: [],
    });

    const payload = fixture.runtime.getPayload();

    expect(payload.reviewBridge.pullRequests["ado-main:repo-1:123"]).toMatchObject({
      briefMarkdownPath: "/tmp/review/agent-brief.md",
      databasePath: "/tmp/review/review-bridge.db",
    });
  });
});
