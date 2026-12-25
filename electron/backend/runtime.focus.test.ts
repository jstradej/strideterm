import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import pty, { type IPty } from "node-pty";
import { once } from "node:events";
import { describe, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import { AgentTaskRunner } from "./agent-task-runner.js";
import { startRemoteServer } from "./remote-server.js";
import type { WorkspaceState } from "../shared/types/state.js";
import { SessionManager } from "./session-manager.js";
import {
  registerRuntimeCleanup,
  createFixture,
  fixtures,
  getFreePort,
  tempPaths,
  questionFixtureState,
  armQuestionSession,
  pendingPermissionOf,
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

describe("runtime integration", () => {
  // Several viewers share one PTY. A viewer's ESC[I / ESC[O is its own state:
  // the app hears the combination, and a report is never "the user acted" —
  // merely connecting a phone produces one.
  async function createFocusFixture() {
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "backend",
        projects: [
          {
            id: "backend",
            name: "Backend",
            kind: "terminal",
            cwd: "/tmp/backend",
            activePanelId: "tests",
            panels: [
              { id: "tests", title: "Tests", command: "npm test", shell: true, startup: "manual", alertsForceOn: true },
            ],
          },
        ],
      },
    });
    fixtures.push(fixture);
    const writes = () =>
      fixture.sessionManager.writeCalls.filter((call) => call.sessionId === "backend:tests").map((call) => call.data);
    const askForFocusReports = () =>
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:tests", data: "\x1b[?1004h" });
    return { fixture, writes, askForFocusReports };
  }

  test("one visible viewer answers live terminal queries while normal input passes from both", async () => {
    const { fixture, writes } = await createFocusFixture();
    const { runtime, sessionManager } = fixture;
    const id = "backend:tests";
    sessionManager.sessions.set(id, { status: "running" });
    await runtime.syncAttentionContext({ windowId: "desktop", visibleSessionIds: [id], windowFocused: true });
    await runtime.syncAttentionContext({ windowId: "phone", visibleSessionIds: [id], windowFocused: false });
    const desktop = "\x1b[?2;0;991;615S",
      phone = "\x1b[?2;0;367;675S";
    function answer() {
      runtime.writeToSession(id, phone, "phone");
      runtime.writeToSession(id, desktop, "desktop");
    }
    answer();
    expect(writes()).toEqual([desktop]);
    runtime.resizeSession(id, { cols: 40, rows: 30 }, "phone");
    answer();
    expect(writes()).toEqual([desktop, phone]);
    runtime.writeToSession(id, "x", "desktop");
    runtime.writeToSession(id, "y", "phone");
    runtime.dropViewerVisibility("phone");
    runtime.writeToSession(id, desktop, "desktop");
    expect(writes()).toEqual([desktop, phone, "x", "y", desktop]);
  });

  test("switching focus between replies cannot reject both viewers or pass stale frames to a restarted PTY", async () => {
    const { fixture, writes } = await createFocusFixture();
    const { runtime, sessionManager } = fixture;
    const sessionId = "backend:tests";
    const emitQuery = () => {
      sessionManager.emit("terminal:data", { sessionId, data: "\x1b[6n" });
      return runtime.getTerminalReplaySnapshot(sessionId).throughSeq;
    };
    sessionManager.sessions.set(sessionId, { status: "running" });
    await runtime.syncAttentionContext({ windowId: "desktop", visibleSessionIds: [sessionId], windowFocused: true });
    const seq = emitQuery();
    const reply = (source: string, frame: number) =>
      runtime.writeToSession(sessionId, "\x1b[1;1R", source, undefined, undefined, { source, seq: frame });
    reply("phone", seq);
    await runtime.syncAttentionContext({ windowId: "desktop", visibleSessionIds: [sessionId], windowFocused: false });
    await runtime.syncAttentionContext({ windowId: "phone", visibleSessionIds: [sessionId], windowFocused: true });
    reply("desktop", seq);
    expect(writes()).toEqual(["\x1b[1;1R"]);
    sessionManager.sessions.set(sessionId, { status: "running" });
    reply("phone", seq);
    const next = emitQuery();
    reply("phone", seq);
    reply("phone", next + 1);
    expect(writes()).toHaveLength(1);
    reply("phone", next);
    expect(writes()).toHaveLength(2);
  });

  test.each(["unsubscribe", "synced removal", "same viewer", "sync", "resize", "delay", "legacy replay"])(
    "one WebSocket connection answers each live PTY frame across %s",
    async (scenario) => {
      const port = await getFreePort();
      const token = "terminal-replies-test-token";
      const sessionId = "terminal-workspace:shell";
      const ptyHandle = {
        onData: vi.fn<(handler: (data: string) => void) => void>(),
        onExit: vi.fn(),
        write: vi.fn<(data: string) => void>(),
        resize: vi.fn(),
        kill: vi.fn(),
      };
      const spawnPty = vi.spyOn(pty, "spawn").mockReturnValue(ptyHandle as unknown as IPty);
      const sockets: WebSocket[] = [];
      let server: Awaited<ReturnType<typeof startRemoteServer>> | undefined;
      try {
        const fixture = await createFixture({
          initialState: {
            activeWorkspaceId: "terminal-workspace",
            workspaces: [
              {
                id: "terminal-workspace",
                name: "Terminal workspace",
                kind: "terminal",
                cwd: os.tmpdir(),
                profileId: "default",
                activePanelId: "shell",
                panels: [{ id: "shell", title: "Shell", command: "", startup: "manual" }],
              },
            ],
            settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token } },
          },
          dependencies: { SessionManager },
        });
        fixtures.push(fixture);
        await fixture.runtime.activateSession(sessionId);
        await vi.waitFor(() => expect(ptyHandle.onData).toHaveBeenCalledOnce());
        const [[emitPtyData]] = ptyHandle.onData.mock.calls;
        const history = "\x1b[3;4H\x1b[6n\x1b[?2;1S";
        emitPtyData(history);

        server = await startRemoteServer({
          runtime: fixture.runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
          staticRoot: process.cwd(),
        });
        expect(server.address?.port).toBe(port);

        async function openViewer(clientId: string, windowFocused?: boolean) {
          const query = new URLSearchParams({ clientId, token });
          const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`);
          sockets.push(socket);
          const messages: unknown[] = [];
          socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
          await once(socket, "open");
          const send = (message: object) => socket.send(JSON.stringify(message));
          send({ type: "terminal:subscribe", sessionIds: [sessionId] });
          await vi.waitFor(() => {
            expect(messages).toContainEqual({
              type: "terminal:replay",
              payload: { sessionId, data: history, throughSeq: 1 },
            });
          });
          if (windowFocused !== undefined) await syncViewer(clientId, windowFocused);
          return { socket, messages, send };
        }

        async function syncViewer(clientId: string, windowFocused: boolean) {
          const response = await fetch(`http://127.0.0.1:${port}/api/attention/sync`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              "X-Strideterm-Client-Id": clientId,
            },
            body: JSON.stringify({ visibleSessionIds: [sessionId], windowFocused }),
          });
          expect(response.status).toBe(200);
          await response.arrayBuffer();
        }

        async function sendInput(viewer: Awaited<ReturnType<typeof openViewer>>, data: string, replyToSeq?: number) {
          viewer.send({ type: "terminal:input", sessionId, data, replyToSeq });
          // The pong confirms the preceding input frame reached this server.
          const pong = once(viewer.socket, "pong");
          viewer.socket.ping();
          await pong;
        }

        async function query(data: string, ...viewers: Awaited<ReturnType<typeof openViewer>>[]) {
          emitPtyData(data);
          await vi.waitFor(() => {
            for (const { messages } of viewers) {
              expect(messages).toContainEqual({
                type: "terminal:data",
                payload: expect.objectContaining({ sessionId, data }),
              });
            }
          });
          return fixture.runtime.getTerminalReplaySnapshot(sessionId).throughSeq;
        }

        const desktopReply = "\x1b[?2;0;991;615S";
        const phoneReply = "\x1b[?2;0;367;675S";
        if (scenario === "legacy replay") {
          // Older renderers answer queries found in replay, without a sequence.
          const legacy = await openViewer("legacy-client", true);
          await sendInput(legacy, "\x1b[3;4R");
          await sendInput(legacy, "x");
          expect(ptyHandle.write.mock.calls).toEqual([["x"]]);
          await query("\x1b[6n", legacy);
          await sendInput(legacy, "\x1b[3;4R");
          await query("later output", legacy);
          legacy.send({ type: "terminal:subscribe", sessionIds: [sessionId], replay: [sessionId] });
          await sendInput(legacy, "\x1b[3;4R");
          expect(ptyHandle.write.mock.calls).toEqual([["x"], ["\x1b[3;4R"]]);
          await query("\x1b[6n", legacy);
          await sendInput(legacy, "\x1b[3;4R");
          expect(ptyHandle.write.mock.calls).toEqual([["x"], ["\x1b[3;4R"], ["\x1b[3;4R"]]);
          return;
        }
        if (scenario !== "resize") {
          const same = scenario === "same viewer";
          const named = scenario === "synced removal";
          const unsubscribe = named || scenario === "unsubscribe";
          const a = await openViewer(
            same ? "shared-client" : named ? "visible-client" : "",
            same || named ? true : undefined,
          );
          const b = await openViewer(same ? "shared-client" : "another-client");
          const seq = await query("\x1b[3;4H\x1b[6n", a, b);
          // Old clients omit replyToSeq. They still need a single answer.
          const tag = scenario === "delay" ? seq : undefined;
          await sendInput(a, "\x1b[3;4R", tag);
          if (scenario === "sync" || scenario === "delay") {
            await syncViewer("another-client", true);
          }
          if (scenario === "delay") await query("\x1b[32mlater output\x1b[0m", a, b);
          await sendInput(b, "\x1b[3;4R", tag);
          // The same delayed answer from a renderer without replyToSeq must
          // not claim the intervening plain text as a fresh query.
          if (scenario === "delay") await sendInput(b, "\x1b[3;4R");
          expect(ptyHandle.write.mock.calls).toEqual([["\x1b[3;4R"]]);
          if (unsubscribe) {
            a.send({ type: "terminal:subscribe", sessionIds: [] });
            const pong = once(a.socket, "pong");
            a.socket.ping();
            await pong;
          }
          // A new block may ask the very same question twice.
          const next = await query("\x1b[5;6H\x1b[6n\x1b[6n", b);
          if (unsubscribe) await sendInput(a, "\x1b[7;8R");
          await sendInput(b, "\x1b[5;6R", next);
          await sendInput(b, "\x1b[5;6R", next);
          await sendInput(a, "\x1b[5;6R", next);
          expect(ptyHandle.write.mock.calls).toEqual([["\x1b[3;4R"], ["\x1b[5;6R"], ["\x1b[5;6R"]]);
          return;
        }

        const legacy = await openViewer("");
        const desktop = await openViewer("desktop-client", true);
        const phone = await openViewer("phone-client", false);
        async function askForDimensions(data: string) {
          const seq = await query(data, desktop, phone);
          await sendInput(legacy, "\x1b[?2;0;320;400S");
          await sendInput(phone, phoneReply, seq);
          await sendInput(desktop, desktopReply, seq);
        }

        await askForDimensions("\x1b[4;5H\x1b[?2;1S");
        expect(ptyHandle.write.mock.calls).toEqual([[desktopReply]]);

        phone.send({ type: "terminal:resize", sessionId, cols: 40, rows: 30 });
        await vi.waitFor(() => expect(ptyHandle.resize).toHaveBeenCalledWith(40, 30));
        await askForDimensions("\x1b[5;6H\x1b[?2;1S");
        expect(ptyHandle.write.mock.calls).toEqual([[desktopReply], [phoneReply]]);

        await sendInput(desktop, `${desktopReply}x`);
        await sendInput(phone, "y");
        expect(ptyHandle.write.mock.calls).toEqual([[desktopReply], [phoneReply], [`${desktopReply}x`], ["y"]]);
      } finally {
        for (const socket of sockets) socket.terminate();
        await server?.close();
        spawnPty.mockRestore();
      }
    },
  );

  test("viewers' focus reports reach the app combined, and only once it asked for them", async () => {
    const { fixture, writes, askForFocusReports } = await createFocusFixture();

    fixture.runtime.writeToSession("backend:tests", "\x1b[I", "window-main");
    expect(writes()).toEqual([]);

    askForFocusReports();
    fixture.runtime.writeToSession("backend:tests", "\x1b[I", "window-main");
    // A phone connects; its unfocused report changes nothing.
    fixture.runtime.writeToSession("backend:tests", "\x1b[O", "remote:phone");
    expect(writes()).toEqual(["\x1b[I"]);

    // The desktop window loses focus while the phone shows the terminal.
    fixture.runtime.writeToSession("backend:tests", "\x1b[I", "remote:phone");
    fixture.runtime.writeToSession("backend:tests", "\x1b[O", "window-main");
    expect(writes()).toEqual(["\x1b[I"]);

    // The phone disconnects: nobody has the terminal focused any more.
    fixture.runtime.dropViewerVisibility("remote:phone");
    expect(writes()).toEqual(["\x1b[I", "\x1b[O"]);
  });

  test("a focus report is not user input: it does not clear an alert", async () => {
    const { fixture, askForFocusReports } = await createFocusFixture();
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:tests", data: "$ " });
    fixture.runtime.writeToSession("backend:tests", "npm test\r");
    askForFocusReports();
    fixture.sessionManager.emit("terminal:exit", { sessionId: "backend:tests", exitCode: 2, intentional: false });
    expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });

    const originalNow = Date.now;
    Date.now = () => originalNow() + 16_000;
    try {
      fixture.runtime.writeToSession("backend:tests", "\x1b[O", "remote:phone");
      expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });
    } finally {
      Date.now = originalNow;
    }
  });

  test("a tap's click reaches the app focused, the pointer there first", async () => {
    const { fixture, askForFocusReports } = await createFocusFixture();
    askForFocusReports();
    // The app was last told nobody has the terminal focused.
    fixture.runtime.writeToSession("backend:tests", "\x1b[O", "window-main");

    fixture.runtime.writeToSession("backend:tests", "<down><up>", "remote:phone", undefined, "<move>");
    // Focused now: the next tap goes straight to the pointer.
    fixture.runtime.writeToSession("backend:tests", "<down><up>", "remote:phone", undefined, "<move>");
    // An app that tracks no motion gets no arrival step.
    fixture.runtime.writeToSession("backend:tests", "<down><up>", "remote:phone", undefined, "");

    expect(fixture.sessionManager.sequenceCalls).toEqual([
      {
        sessionId: "backend:tests",
        steps: [{ data: "\x1b[I", pauseAfterMs: 500 }, { data: "<move>", pauseAfterMs: 100 }, { data: "<down><up>" }],
      },
      { sessionId: "backend:tests", steps: [{ data: "<move>", pauseAfterMs: 100 }, { data: "<down><up>" }] },
      { sessionId: "backend:tests", steps: [{ data: "<down><up>" }] },
    ]);
  });

  test("agentsOnly suppresses shell-exit alert (default behaviour)", async () => {
    // No alertsForceOn on the panel; default settings have agentsOnly=true.
    // A non-agent shell session that exits should NOT raise a project alert.
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "frontend",
        projects: [
          {
            id: "backend",
            name: "Backend",
            kind: "terminal",
            cwd: "/tmp/backend",
            activePanelId: "tests",
            panels: [{ id: "tests", title: "Tests", command: "npm test", shell: true, startup: "manual" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    await fixture.runtime.syncAttentionContext({ visibleSessionIds: [] });

    // Mark session as user-interactive (alerts only fire for sessions the user touched).
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:tests", data: "$ " });
    fixture.runtime.writeToSession("backend:tests", "npm test\r");
    fixture.sessionManager.emit("terminal:exit", { sessionId: "backend:tests", exitCode: 1, intentional: false });

    expect(fixture.runtime.getPayload().attention.byProject.backend).toBeUndefined();
  });

  test("agentsOnly=false (legacy) still raises shell-exit alert", async () => {
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "frontend",
        settings: { notifications: { agentsOnly: false } },
        projects: [
          {
            id: "backend",
            name: "Backend",
            kind: "terminal",
            cwd: "/tmp/backend",
            activePanelId: "tests",
            panels: [{ id: "tests", title: "Tests", command: "npm test", shell: true, startup: "manual" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    await fixture.runtime.syncAttentionContext({ visibleSessionIds: [] });

    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:tests", data: "$ " });
    fixture.runtime.writeToSession("backend:tests", "npm test\r");
    fixture.sessionManager.emit("terminal:exit", { sessionId: "backend:tests", exitCode: 1, intentional: false });

    expect(fixture.runtime.getPayload().attention.byProject.backend).toMatchObject({ count: 1 });
  });

  test("does not raise exit alerts for sessions without user input", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });

    // Shell produces output but user never types
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:tests", data: "$ " });

    fixture.sessionManager.emit("terminal:exit", {
      sessionId: "backend:tests",
      exitCode: 0,
      intentional: false,
    });

    expect(fixture.runtime.getPayload().attention.byProject.backend).toBeUndefined();
  });

  test("does not raise alerts for terminals that are currently visible", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["backend:tests"] });
    fixture.sessionManager.emit("terminal:exit", {
      sessionId: "backend:tests",
      exitCode: 2,
      intentional: false,
    });

    expect(fixture.runtime.getPayload().attention.byProject.backend).toBeUndefined();
  });

  test("does not raise alerts for plugin-backed terminal projects", async () => {
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "frontend",
        projects: [
          {
            id: "frontend",
            name: "Frontend",
            icon: "FE",
            color: "#ffa424",
            kind: "terminal",
            source: "manual",
            pluginId: "",
            cwd: "/tmp/frontend",
            activePanelId: "dev",
            panels: [{ id: "dev", title: "Dev", command: "npm run dev", shell: true, startup: "default" }],
          },
          {
            id: "system-monitor",
            name: "System Monitor",
            icon: "SM",
            color: "#e0a040",
            kind: "terminal",
            source: "plugin",
            pluginId: "system-monitor",
            cwd: "/tmp/system-monitor",
            activePanelId: "monitor",
            panels: [{ id: "monitor", title: "Monitor", command: "btm", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    fixture.sessionManager.emit("terminal:exit", {
      sessionId: "system-monitor:monitor",
      exitCode: 2,
      intentional: false,
    });

    expect(fixture.runtime.getPayload().attention.byProject["system-monitor"]).toBeUndefined();
  });

  test("raises waiting alerts when an agent terminal returns to prompt after work", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({
        initialState: {
          activeProjectId: "frontend",
          projects: [
            {
              id: "frontend",
              name: "Frontend",
              icon: "FE",
              color: "#ffa424",
              kind: "terminal",
              source: "manual",
              pluginId: "",
              cwd: "/tmp/frontend",
              activePanelId: "codex",
              panels: [{ id: "codex", title: "Codex", command: "codex", shell: true, startup: "default" }],
            },
          ],
          settings: {
            notifications: { agentHook: false },
          },
        },
      });
      fixtures.push(fixture);

      // Advance past the per-session cooldown (15s) — the signal is created
      // with lastAlertAt=Date.now() to suppress alerts from buffer replay.
      // Send a dummy event first to create the signal, then advance time.
      fixture.sessionManager.emit("terminal:data", { sessionId: "frontend:codex", data: "" });
      await vi.advanceTimersByTimeAsync(16_000);

      // Simulate user input so hasUserInput gate is satisfied
      fixture.runtime.writeToSession("frontend:codex", "fix the bug\r");

      // Agent output must contain a keyword from AGENT_OUTPUT_RE to set agentLike=true
      fixture.sessionManager.emit("terminal:data", {
        sessionId: "frontend:codex",
        data: "Codex is planning changes\r\nApplying patch\r\n",
      });
      fixture.sessionManager.emit("terminal:data", {
        sessionId: "frontend:codex",
        data: "PS C:\\repo> ",
      });

      // Agent sessions use a longer quiet period before raising prompt-returned
      // alerts. Default after Phase 1 is 45s. Advance past it.
      await vi.advanceTimersByTimeAsync(46_000);

      expect(fixture.runtime.getPayload().attention.byProject.frontend).toMatchObject({
        count: 1,
      });
      expect(fixture.runtime.getPayload().attention.byProject.frontend.alerts[0]).toMatchObject({
        panelId: "codex",
        kind: "waiting",
        detail: "prompt-returned",
        tier: 3,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("does not raise waiting alerts for plugin-backed terminal projects", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({
        initialState: {
          activeProjectId: "system-monitor",
          projects: [
            {
              id: "system-monitor",
              name: "System Monitor",
              icon: "SM",
              color: "#e0a040",
              kind: "terminal",
              source: "plugin",
              pluginId: "system-monitor",
              cwd: "/tmp/system-monitor",
              activePanelId: "monitor",
              panels: [{ id: "monitor", title: "Monitor", command: "codex", shell: true, startup: "default" }],
            },
          ],
        },
      });
      fixtures.push(fixture);

      fixture.sessionManager.emit("terminal:data", {
        sessionId: "system-monitor:monitor",
        data: "Working...\r\n",
      });
      fixture.sessionManager.emit("terminal:data", {
        sessionId: "system-monitor:monitor",
        data: "PS C:\\repo> ",
      });

      await vi.advanceTimersByTimeAsync(950);

      expect(fixture.runtime.getPayload().attention.byProject["system-monitor"]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("respects custom agentQuietMs from notification settings", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({
        initialState: {
          activeProjectId: "frontend",
          projects: [
            {
              id: "frontend",
              name: "Frontend",
              kind: "terminal",
              cwd: "/tmp/frontend",
              activePanelId: "claude",
              panels: [{ id: "claude", title: "Claude Code", command: "claude", shell: true, startup: "default" }],
            },
          ],
          settings: {
            notifications: {
              agentHook: false,
              agentQuietMs: 30_000,
              agentQuietFastMs: 15_000,
              alertCooldownMs: 15_000,
            },
          },
        },
      });
      fixtures.push(fixture);

      fixture.sessionManager.emit("terminal:data", { sessionId: "frontend:claude", data: "" });
      await vi.advanceTimersByTimeAsync(16_000);

      fixture.runtime.writeToSession("frontend:claude", "fix the bug\r");
      fixture.sessionManager.emit("terminal:data", {
        sessionId: "frontend:claude",
        data: "Claude is working\r\n",
      });
      fixture.sessionManager.emit("terminal:data", {
        sessionId: "frontend:claude",
        data: "> ",
      });

      // Default 20s would have fired — but custom setting is 30s
      await vi.advanceTimersByTimeAsync(21_000);
      expect(fixture.runtime.getPayload().attention.byProject.frontend).toBeUndefined();

      // After 30s total silence, alert should fire
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fixture.runtime.getPayload().attention.byProject.frontend).toMatchObject({ count: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("agent silence timeout requires idle-looking last line to raise alert", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({
        initialState: {
          activeProjectId: "frontend",
          projects: [
            {
              id: "frontend",
              name: "Frontend",
              kind: "terminal",
              cwd: "/tmp/frontend",
              activePanelId: "claude",
              panels: [{ id: "claude", title: "Claude Code", command: "claude", shell: true, startup: "default" }],
            },
          ],
        },
      });
      fixtures.push(fixture);

      fixture.sessionManager.emit("terminal:data", { sessionId: "frontend:claude", data: "" });
      await vi.advanceTimersByTimeAsync(16_000);

      fixture.runtime.writeToSession("frontend:claude", "fix the bug\r");
      fixture.sessionManager.emit("terminal:data", {
        sessionId: "frontend:claude",
        data: "Claude is working on something complex\r\n",
      });
      // Last line looks like mid-stream output, not an idle prompt
      fixture.sessionManager.emit("terminal:data", {
        sessionId: "frontend:claude",
        data: "Processing file src/app.js...\r\n",
      });

      await vi.advanceTimersByTimeAsync(21_000);
      // Should NOT raise alert because last line doesn't look like idle prompt
      expect(fixture.runtime.getPayload().attention.byProject.frontend).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("notification settings are included in default state", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    const state = fixture.store.getState();
    expect(state.settings.notifications).toBeDefined();
    // Phase 1 raised defaults — 900→2500 and 20s→45s.
    expect(state.settings.notifications.promptQuietMs).toBe(2500);
    expect(state.settings.notifications.agentQuietMs).toBe(45_000);
    expect(state.settings.notifications.agentQuietFastMs).toBe(25_000);
    expect(state.settings.notifications.alertCooldownMs).toBe(15_000);
    expect(state.settings.notifications.shellIntegration).toBe(true);
    expect(state.settings.notifications.agentHook).toBe(true);
    expect(state.settings.notifications.userInteractionGraceMs).toBe(10_000);
    expect(state.settings.notifications.debug).toBe(false);
  });

  test("notify server info is exposed via getNotifyServerInfo()", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);

    const info = fixture.runtime.getNotifyServerInfo();
    expect(info).toBeDefined();
    expect(info.enabled).toBe(true);
    expect(info.port).toBeGreaterThan(0);
  });

  test("notify server is not started when agentHook is disabled", async () => {
    const fixture = await createFixture({
      initialState: {
        settings: {
          notifications: { agentHook: false },
        },
      },
    });
    fixtures.push(fixture);

    const info = fixture.runtime.getNotifyServerInfo();
    expect(info.enabled).toBe(false);
    expect(info.port).toBeNull();
  });

  test("HTTP hook ownership keeps same-cwd sibling terminals isolated", async () => {
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "proj",
        projects: [
          {
            id: "proj",
            name: "Project",
            kind: "terminal",
            cwd: "/tmp/shared-project",
            activePanelId: "sibling",
            panels: [
              { id: "owner", title: "Owner agent", command: "", shell: true, startup: "default" },
              { id: "sibling", title: "Sibling agent", command: "claude", shell: true, startup: "default" },
              { id: "files", title: "Files", command: "__files__", shell: false, startup: "none" },
              // Manual start: an auto-start tab is re-spawned by the deferred spawner, which on a slow machine
              // ran after the session was deleted below and made the hook answer 200.
              { id: "closed", title: "Closed agent", command: "claude", shell: true, startup: "manual" },
            ],
          },
        ],
      },
    });
    fixtures.push(fixture);

    const sessionIds = ["proj:owner", "proj:sibling", "proj:files", "proj:closed"];
    for (const sessionId of sessionIds) await fixture.runtime.activateSession(sessionId);
    await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["proj:sibling", "proj:files"] });

    const workspace = fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === "proj");
    expect(workspace).toBeDefined();
    const getSessionEnv = (sessionId: string) => fixture.sessionManager.getSessionEnv({ workspace, sessionId });
    const ownerEnv = getSessionEnv("proj:owner");
    const siblingEnv = getSessionEnv("proj:sibling");
    const filesEnv = getSessionEnv("proj:files");
    const closedEnv = getSessionEnv("proj:closed");
    const ownerUrl = ownerEnv.STRIDETERM_NOTIFY_URL;
    const siblingUrl = siblingEnv.STRIDETERM_NOTIFY_URL;
    const filesUrl = filesEnv.STRIDETERM_NOTIFY_URL;
    const closedUrl = closedEnv.STRIDETERM_NOTIFY_URL;
    expect(ownerUrl).toBeTruthy();
    expect(siblingUrl).toBeTruthy();
    expect(filesUrl).toBeTruthy();
    expect(closedUrl).toBeTruthy();

    const postHook = async (url: string, hook: string, token?: string, notificationType?: string) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hook,
          ...(notificationType ? { notification_type: notificationType } : {}),
          ...(token ? { strideterm_session_token: token } : {}),
        }),
      });
      return response.status;
    };
    const flushHookDispatch = () => new Promise<void>((resolve) => setImmediate(resolve));

    expect(await postHook(ownerUrl, "UserPromptSubmit", ownerEnv.STRIDETERM_SESSION_TOKEN)).toBe(200);
    expect(await postHook(siblingUrl, "UserPromptSubmit", siblingEnv.STRIDETERM_SESSION_TOKEN)).toBe(200);
    await flushHookDispatch();

    const originalNow = Date.now;
    Date.now = () => originalNow() + 20_000;
    try {
      expect(await postHook(ownerUrl, "Notification", ownerEnv.STRIDETERM_SESSION_TOKEN, "permission_prompt")).toBe(
        200,
      );
      expect(await postHook(ownerUrl, "Stop", ownerEnv.STRIDETERM_SESSION_TOKEN)).toBe(200);
    } finally {
      Date.now = originalNow;
    }
    expect(await postHook(siblingUrl, "Stop", ownerEnv.STRIDETERM_SESSION_TOKEN)).toBe(403);
    expect(await postHook(siblingUrl, "Stop")).toBe(403);
    expect(await postHook(filesUrl, "UserPromptSubmit", filesEnv.STRIDETERM_SESSION_TOKEN)).toBe(403);

    fixture.sessionManager.sessions.delete("proj:closed");
    expect(await postHook(closedUrl, "UserPromptSubmit", closedEnv.STRIDETERM_SESSION_TOKEN)).toBe(403);
    await flushHookDispatch();

    const attention = fixture.runtime.getPayload().attention;
    expect(attention.sessions["proj:owner"]).toMatchObject({ activity: "done", hasUserInput: true });
    expect(attention.sessions["proj:sibling"]).toMatchObject({ activity: "running", hasUserInput: true });
    expect(attention.sessions["proj:files"]).toBeUndefined();
    expect(attention.sessions["proj:closed"]).toBeUndefined();
    expect(
      attention.byWorkspace.proj?.alerts.map((alert: { panelId: string }) => alert.panelId) ?? [],
      JSON.stringify(attention),
    ).toEqual(["owner"]);
  });

  test("same session IDs in separate runtimes are isolated by ownership tokens", async () => {
    const initialState = {
      activeProjectId: "proj",
      projects: [
        {
          id: "proj",
          name: "Project",
          kind: "terminal",
          cwd: "/tmp/shared-project",
          activePanelId: "owner",
          panels: [{ id: "owner", title: "Owner agent", command: "claude", shell: true, startup: "default" }],
        },
      ],
    };
    const createOwnerSession = async () => {
      const fixture = await createFixture({ initialState });
      fixtures.push(fixture);
      await fixture.runtime.activateSession("proj:owner");
      const workspace = fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === "proj");
      const env = fixture.sessionManager.getSessionEnv({ workspace, sessionId: "proj:owner" });
      return { fixture, env };
    };
    const first = await createOwnerSession();
    const second = await createOwnerSession();
    const firstUrl = first.env.STRIDETERM_NOTIFY_URL;
    const secondUrl = second.env.STRIDETERM_NOTIFY_URL;
    const firstToken = first.env.STRIDETERM_SESSION_TOKEN;
    const secondToken = second.env.STRIDETERM_SESSION_TOKEN;
    expect(firstUrl).toBeTruthy();
    expect(secondUrl).toBeTruthy();
    expect(firstToken).not.toBe(secondToken);

    const postPrompt = async (url: string, token: string) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hook: "UserPromptSubmit", strideterm_session_token: token }),
      });
      return response.status;
    };

    expect(await postPrompt(secondUrl, firstToken)).toBe(403);
    expect(second.fixture.runtime.getPayload().attention.sessions["proj:owner"]).toBeUndefined();
    expect(await postPrompt(firstUrl, firstToken)).toBe(200);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(first.fixture.runtime.getPayload().attention.sessions["proj:owner"]).toMatchObject({
      activity: "running",
      hasUserInput: true,
    });
    expect(second.fixture.runtime.getPayload().attention.sessions["proj:owner"]).toBeUndefined();
  });

  test("local server announcements follow the PTY, profile and terminal lifetime", async () => {
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "backend",
        windowSlots: [{ id: "win-main", profileId: "default", activeWorkspaceId: "backend" }],
        projects: [
          {
            id: "backend",
            name: "Backend",
            kind: "terminal",
            cwd: os.tmpdir(),
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Vite", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    const { runtime, sessionManager } = fixture;
    const sessionId = "backend:shell";
    await runtime.activateSessionInWindow(sessionId, "win-main");
    const session = sessionManager.sessions.get(sessionId)!;
    Object.assign(session, { workspaceId: "backend", processHandle: {}, sshHostId: "remote" });
    const emit = () => sessionManager.emit("terminal:data", { sessionId, data: "Port 5173 is already in use\r\n" });
    emit();
    expect(await runtime.listLocalDevServers("win-main")).toEqual([]);
    Object.assign(session, { sshHostId: undefined });
    emit();
    expect(await runtime.listLocalDevServers("unknown")).toEqual([]);
    expect(await runtime.listLocalDevServers("win-main")).toMatchObject([
      { sessionId, workspaceId: "backend", title: "Vite", port: 5173, conflict: true },
    ]);
    sessionManager.emit("terminal:exit", { sessionId, exitCode: 0, intentional: true });
    expect(await runtime.listLocalDevServers("win-main")).toEqual([]);
  });

  test("agent conversation history follows native hooks, caller profile and live PTY generation", async () => {
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "backend",
        windowSlots: [{ id: "win-main", profileId: "default", activeWorkspaceId: "backend" }],
        projects: [
          {
            id: "backend",
            name: "Backend",
            kind: "terminal",
            cwd: os.tmpdir(),
            activePanelId: "agent",
            panels: [{ id: "agent", title: "Codex", command: "codex", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    const api = fixture.runtime;
    await api.activateSessionInWindow("backend:agent", "win-main");
    const id = "12345678-1234-1234-1234-123456789abc";
    const second = "12345678-1234-1234-1234-123456789def";
    const send = (hook: string, session_id: string, agent_id?: string) =>
      api.notifyAgentHook("backend:agent", "", hook, { session_id, agent_id, prompt: "do not store" });
    send("SessionStart", id);
    send("SessionStart", second, "subagent");
    expect(await api.listAgentConversations("win-main")).toMatchObject([
      { sessionId: id, liveViewId: "backend:agent" },
    ]);
    send("UserPromptSubmit", second);
    send("SessionEnd", id);
    const rows = await api.listAgentConversations("win-main");
    expect(rows.map((row) => row.sessionId)).toEqual([second, id]);
    expect(rows.map((row) => row.liveViewId)).toEqual(["backend:agent", undefined]);
    send("SessionEnd", second);
    expect((await api.listAgentConversations("win-main"))[0].liveViewId).toBeUndefined();
    await expect(api.listAgentConversations("missing")).rejects.toThrow("profile");
  });

  test("UserPromptSubmit marks agent session activity in attention snapshot", async () => {
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "backend",
        projects: [
          {
            id: "backend",
            name: "Backend",
            kind: "terminal",
            cwd: "/tmp/backend",
            activePanelId: "codex",
            panels: [{ id: "codex", title: "Codex", command: "codex", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    fixture.runtime.notifyAgentHook("backend:codex", "", "UserPromptSubmit");

    expect(fixture.runtime.getPayload().attention.sessions["backend:codex"]).toMatchObject({
      workspaceId: "backend",
      panelId: "codex",
      activity: "running",
      agentLike: true,
      hasUserInput: true,
    });
  });

  test("SubagentStop does not mark the main agent session done", async () => {
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "backend",
        projects: [
          {
            id: "backend",
            name: "Backend",
            kind: "terminal",
            cwd: "/tmp/backend",
            activePanelId: "claude",
            panels: [{ id: "claude", title: "Claude", command: "claude", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    fixture.runtime.notifyAgentHook("backend:claude", "", "UserPromptSubmit");
    fixture.runtime.notifyAgentHook("backend:claude", "", "SubagentStop");

    expect(fixture.runtime.getPayload().attention.sessions["backend:claude"]).toMatchObject({
      activity: "running",
      agentLike: true,
      hasUserInput: true,
    });
  });

  test("PreToolUse(Agent) keeps the session running while a background subagent outlives Stop", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({
        initialState: {
          activeProjectId: "backend",
          projects: [
            {
              id: "backend",
              name: "Backend",
              kind: "terminal",
              cwd: "/tmp/backend",
              activePanelId: "claude",
              panels: [{ id: "claude", title: "Claude", command: "claude", shell: true, startup: "default" }],
            },
          ],
        },
      });
      fixtures.push(fixture);

      // A subagent is launched (PreToolUse scoped to the Agent tool), then the
      // main turn ends (Stop) while the background agent is still running.
      fixture.runtime.notifyAgentHook("backend:claude", "", "UserPromptSubmit");
      fixture.runtime.notifyAgentHook("backend:claude", "", "PreToolUse");
      fixture.runtime.notifyAgentHook("backend:claude", "", "Stop");

      // Stop would normally flash "done", but background work continues — the
      // chip/dot must stay "running" (this is the reported bug).
      expect(fixture.runtime.getPayload().attention.sessions["backend:claude"]).toMatchObject({
        activity: "running",
      });

      // The background subagent finishes — now the turn is genuinely idle.
      fixture.runtime.notifyAgentHook("backend:claude", "", "SubagentStop");
      expect(fixture.runtime.getPayload().attention.sessions["backend:claude"]).toMatchObject({
        activity: "done",
      });

      // ...and fades back to idle after the chip-fade window.
      await vi.advanceTimersByTimeAsync(4000);
      expect(fixture.runtime.getPayload().attention.sessions["backend:claude"]).toMatchObject({
        activity: "idle",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a subagent finishing mid-turn does not flash a premature done", async () => {
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "backend",
        projects: [
          {
            id: "backend",
            name: "Backend",
            kind: "terminal",
            cwd: "/tmp/backend",
            activePanelId: "claude",
            panels: [{ id: "claude", title: "Claude", command: "claude", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    // Synchronous subagent: launched and finished while the turn is still open.
    fixture.runtime.notifyAgentHook("backend:claude", "", "UserPromptSubmit");
    fixture.runtime.notifyAgentHook("backend:claude", "", "PreToolUse");
    fixture.runtime.notifyAgentHook("backend:claude", "", "SubagentStop");

    // The turn hasn't ended (no Stop yet), so the chip stays "running" — a
    // mid-turn subagent finishing is not a turn boundary.
    expect(fixture.runtime.getPayload().attention.sessions["backend:claude"]).toMatchObject({
      activity: "running",
    });

    // The turn actually ends now, with no subagents left — "done".
    fixture.runtime.notifyAgentHook("backend:claude", "", "Stop");
    expect(fixture.runtime.getPayload().attention.sessions["backend:claude"]).toMatchObject({
      activity: "done",
    });
  });

  test("SubagentStop does not raise a user alert by default (only the turn-end Stop does)", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({
        initialState: {
          activeProjectId: "frontend",
          projects: [
            {
              id: "frontend",
              name: "Frontend",
              kind: "terminal",
              cwd: "/tmp/frontend",
              activePanelId: "claude",
              panels: [{ id: "claude", title: "Claude Code", command: "claude", shell: true, startup: "default" }],
            },
            {
              id: "backend",
              name: "Backend",
              kind: "terminal",
              cwd: "/tmp/backend",
              activePanelId: "shell",
              panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
            },
          ],
        },
      });
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "$ " });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "claude\r");

      // A sub-agent finishing mid-turn is internal noise — no alert.
      fixture.runtime.notifyAgentHook("backend:shell", "", "SubagentStop");
      expect(fixture.runtime.getPayload().attention.byProject.backend).toBeUndefined();

      // The eventual turn-end Stop still alerts as before.
      fixture.runtime.notifyAgentHook("backend:shell", "", "Stop");
      const payload = fixture.runtime.getPayload();
      expect(payload.attention.byProject.backend).toMatchObject({ count: 1 });
      expect(payload.attention.byProject.backend.alerts[0]).toMatchObject({
        panelId: "shell",
        kind: "completed",
        detail: "hook:Stop",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("SubagentStop raises a subagent_done alert when notifications.subagentCompletion is enabled", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({
        initialState: {
          activeProjectId: "frontend",
          settings: {
            notifications: { subagentCompletion: true },
          },
          projects: [
            {
              id: "frontend",
              name: "Frontend",
              kind: "terminal",
              cwd: "/tmp/frontend",
              activePanelId: "claude",
              panels: [{ id: "claude", title: "Claude Code", command: "claude", shell: true, startup: "default" }],
            },
            {
              id: "backend",
              name: "Backend",
              kind: "terminal",
              cwd: "/tmp/backend",
              activePanelId: "shell",
              panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
            },
          ],
        },
      });
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "$ " });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "claude\r");

      fixture.runtime.notifyAgentHook("backend:shell", "", "SubagentStop");
      const payload = fixture.runtime.getPayload();
      expect(payload.attention.byProject.backend).toMatchObject({ count: 1 });
      expect(payload.attention.byProject.backend.alerts[0]).toMatchObject({
        panelId: "shell",
        kind: "subagent_done",
        detail: "hook:SubagentStop",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("notifyAgentHook raises instant alert for idle_prompt", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({
        initialState: {
          activeProjectId: "frontend",
          projects: [
            {
              id: "frontend",
              name: "Frontend",
              kind: "terminal",
              cwd: "/tmp/frontend",
              activePanelId: "claude",
              panels: [{ id: "claude", title: "Claude Code", command: "claude", shell: true, startup: "default" }],
            },
            {
              id: "backend",
              name: "Backend",
              kind: "terminal",
              cwd: "/tmp/backend",
              activePanelId: "shell",
              panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
            },
          ],
        },
      });
      fixtures.push(fixture);

      // Make the backend tab NOT visible, frontend IS visible
      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });

      // Create signal for backend:shell, advance past initial cooldown
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "$ " });
      await vi.advanceTimersByTimeAsync(16_000);

      // User input arms the alert system
      fixture.runtime.writeToSession("backend:shell", "claude\r");

      // Simulate Claude Code finishing — calls the hook
      fixture.runtime.notifyAgentHook("backend:shell", "idle_prompt");

      const payload = fixture.runtime.getPayload();
      expect(payload.attention.byProject.backend).toMatchObject({ count: 1 });
      expect(payload.attention.byProject.backend.alerts[0]).toMatchObject({
        panelId: "shell",
        kind: "waiting",
        detail: "hook:Notification:idle_prompt",
        tier: 1,
        urgency: "normal",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("notifyAgentHook raises alert with permission detail for permission_prompt", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({
        initialState: {
          activeProjectId: "frontend",
          projects: [
            {
              id: "frontend",
              name: "Frontend",
              kind: "terminal",
              cwd: "/tmp/frontend",
              activePanelId: "claude",
              panels: [{ id: "claude", title: "Claude Code", command: "claude", shell: true, startup: "default" }],
            },
            {
              id: "backend",
              name: "Backend",
              kind: "terminal",
              cwd: "/tmp/backend",
              activePanelId: "shell",
              panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
            },
          ],
        },
      });
      fixtures.push(fixture);

      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "$ " });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("backend:shell", "claude\r");

      fixture.runtime.notifyAgentHook("backend:shell", "permission_prompt");

      expect(fixture.runtime.getPayload().attention.byProject.backend.alerts[0]).toMatchObject({
        detail: "hook:Notification:permission_prompt",
        tier: 1,
        urgency: "urgent",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a permission_prompt in a running task's Worker panel still reaches the user — the task runner does not take it as an idle", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-task-permission-"));
    tempPaths.push(cwd);
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({
        initialState: {
          activeProjectId: "frontend",
          projects: [
            {
              id: "frontend",
              name: "Frontend",
              kind: "terminal",
              cwd: "/tmp/frontend",
              activePanelId: "claude",
              panels: [{ id: "claude", title: "Claude Code", command: "claude", shell: true, startup: "default" }],
            },
            {
              id: "task-ws",
              name: "Task",
              kind: "task",
              cwd,
              activePanelId: "worker",
              panels: [
                { id: "worker", title: "Worker", command: "claude", shell: true, startup: "default" },
                { id: "judge", title: "Judge", command: "claude", shell: true, startup: "default" },
              ],
              task: {
                taskId: "task-ws-tid",
                state: "running",
                workerPanelId: "worker",
                judgePanelId: "judge",
                currentRound: 1,
                promptSent: true,
                description: "Implement the parser.",
              },
            },
          ],
        },
      });
      fixtures.push(fixture);
      // reconcileOnStartup parks an active task as "paused"; this one is running.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await fixture.store.mutate((draft: any) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const ws = draft.workspaces.find((w: any) => w.id === "task-ws");
        ws.task.state = "running";
      });
      await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
      fixture.sessionManager.emit("terminal:data", { sessionId: "task-ws:worker", data: "working…" });
      await vi.advanceTimersByTimeAsync(16_000);
      fixture.runtime.writeToSession("task-ws:worker", "y");

      fixture.runtime.notifyAgentHook("task-ws:worker", "permission_prompt");

      expect(fixture.runtime.getPayload().attention.byProject["task-ws"]?.alerts[0]).toMatchObject({
        detail: "hook:Notification:permission_prompt",
        urgency: "urgent",
      });
      const task = fixture.runtime.getPayload().appState.workspaces!.find((w) => w.id === "task-ws")!.task!;
      expect(task.state).toBe("running");
    } finally {
      vi.useRealTimers();
    }
  });

  test("Codex OSC questions reach attention, Telegram and mobile even in a visible terminal", async () => {
    const fixture = await createFixture({ initialState: questionFixtureState() });
    fixtures.push(fixture);
    await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["backend:shell"] });
    const telegram = vi.spyOn(fixture.runtime._telegramManagerForTest(), "forwardAlert").mockResolvedValue(undefined);
    const mobile = vi.fn();
    fixture.runtime._externalNotificationEventsForTest().on("event", mobile);
    const data = "\u001b]9;Plan mode prompt: Which device?\u0007";
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: data.slice(0, 8) });
    expect(telegram).not.toHaveBeenCalled();
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: data.slice(8) });
    expect(fixture.runtime.getPayload().attention.byWorkspace.backend.alerts[0]).toMatchObject({
      kind: "question",
      message: "Plan mode prompt: Which device?",
    });
    expect(telegram).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "question", message: "Plan mode prompt: Which device?" }),
    );
    expect(mobile).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "question", priority: "high", workspaceId: "backend" }),
    );
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data });
    expect(telegram).toHaveBeenCalledTimes(1);
    expect(mobile).toHaveBeenCalledTimes(1);
    fixture.sessionManager.emit("terminal:spawned", { sessionId: "backend:shell" });
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data });
    expect(telegram).toHaveBeenCalledTimes(2);
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "\u001b]9;Question" });
    fixture.sessionManager.emit("terminal:removed", { sessionId: "backend:shell" });
    fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: " requested\u0007" });
    expect(telegram).toHaveBeenCalledTimes(2);
  });

  test("task attention preserves the Companion question and retires only settled decisions and failures", async () => {
    const init = vi.spyOn(AgentTaskRunner.prototype, "init");
    try {
      const fixture = await createFixture({ initialState: questionFixtureState() });
      fixtures.push(fixture);
      const runner = init.mock.calls.at(-1)![0];
      const alert = {
        projectId: "backend",
        panelId: "shell",
        sessionId: "backend:shell",
        title: "Agent",
        kind: "question",
        tier: 1,
        urgency: "normal",
        detail: "companion:awaiting-user",
        message: "Run the slow tests?",
      };
      const current = () => fixture.runtime.getPayload().attention.byWorkspace.backend?.alerts[0];
      runner.raiseAlert(alert);
      expect(current()).toMatchObject({ kind: "question", message: alert.message });
      fixture.runtime.notifyAgentHook(alert.sessionId, "", "UserPromptSubmit");
      expect(current()?.detail).toBe(alert.detail);
      fixture.runtime.notifyAgentHook(alert.sessionId, "", "CodexPermissionRequest");
      fixture.sessionManager.emit("terminal:data", {
        sessionId: alert.sessionId,
        data: "\x1b]7501;state=done:app=codex\x1b\\\x1b]9;Approval requested: run tool\x07",
      });
      expect(current()?.detail).toBe(alert.detail);
      runner.onTaskStateChanged!("backend", "running");
      expect(current()).toBeUndefined();

      runner.raiseAlert({ ...alert, kind: "waiting", urgency: "urgent", detail: "task-failed: Max rounds" });
      fixture.runtime.notifyAgentHook(alert.sessionId, "", "UserPromptSubmit");
      expect(current()?.detail).toBe("task-failed: Max rounds");
      runner.onTaskStateChanged!("backend", "idle");
      expect(current()).toBeUndefined();

      runner.raiseAlert({ ...alert, kind: "waiting", urgency: "urgent", detail: "task-waiting: Close the selector" });
      runner.onTaskWaitResolved!("backend", "backend:other");
      expect(current()?.kind).toBe("waiting");
      runner.onTaskWaitResolved!("backend", alert.sessionId);
      expect(current()).toBeUndefined();

      runner.raiseAlert({ ...alert, detail: "hook:Notification:permission_prompt", urgency: "urgent" });
      runner.onTaskWaitResolved!("backend", alert.sessionId);
      runner.onTaskStateChanged!("backend", "running");
      expect(current()?.detail).toBe("hook:Notification:permission_prompt");
    } finally {
      init.mockRestore();
    }
  });

  test("permission_prompt is a question alert and carries the hook message", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({ initialState: questionFixtureState() });
      fixtures.push(fixture);
      await armQuestionSession(fixture);

      fixture.runtime.notifyAgentHook("backend:shell", "permission_prompt", "Notification", {
        message: "Claude needs your permission to use Bash",
      });

      expect(fixture.runtime.getPayload().attention.byWorkspace.backend.alerts[0]).toMatchObject({
        kind: "question",
        urgency: "urgent",
        detail: "hook:Notification:permission_prompt",
        message: "Claude needs your permission to use Bash",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a tool that finishes before its permission notification leaves no stale summary", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture({ initialState: questionFixtureState() });
      fixtures.push(fixture);
      await armQuestionSession(fixture);
      const { runtime } = fixture;
      const sessionId = "backend:shell";
      const payload = { tool_name: "Bash", tool_input: { command: "npm test" } };
      runtime._handlePermissionRequestForTest({ sessionId, payload });
      const fingerprint = pendingPermissionOf(fixture)?.fingerprint;
      runtime.notifyAgentHook(sessionId, "", "PostToolUse", {
        tool_name: "Bash",
        strideterm_tool_fingerprint: fingerprint,
      });
      expect(pendingPermissionOf(fixture)).toBeNull();
      runtime.notifyAgentHook(sessionId, "permission_prompt", "Notification", { message: "Another permission" });
      expect(runtime.getPayload().attention.byWorkspace.backend.alerts[0].message).toBe("Another permission");
    } finally {
      vi.useRealTimers();
    }
  });
});
