import { beforeEach, describe, expect, test, vi } from "vitest";

const handles: FakePtyHandle[] = [];
const spawnCalls: Array<{ file: string; args: string[]; options: Record<string, unknown> }> = [];
let spawnError: Error | null = null;

class FakePtyHandle {
  dataHandlers: Array<(data: string) => void> = [];
  exitHandlers: Array<(info: { exitCode: number }) => void> = [];
  writes: string[] = [];

  onData(handler: (data: string) => void): void {
    this.dataHandlers.push(handler);
  }

  onExit(handler: (info: { exitCode: number }) => void): void {
    this.exitHandlers.push(handler);
  }

  resize(): void {}

  write(data: string): void {
    this.writes.push(data);
  }

  kill(exitCode = 0): void {
    queueMicrotask(() => {
      this.exitHandlers.forEach((handler) => handler({ exitCode }));
    });
  }
}

vi.mock("node-pty", () => ({
  default: {
    spawn: vi.fn((file: string, args: string[], options: Record<string, unknown>) => {
      if (spawnError) {
        throw spawnError;
      }
      const handle = new FakePtyHandle();
      handles.push(handle);
      spawnCalls.push({ file, args, options });
      return handle;
    }),
  },
}));

import { SessionManager, shellInForeground, shellIntegrationEnv, viaLoginShell } from "./session-manager.js";
import { APP_CONFIG } from "../../config/app-config.js";

function createState() {
  return {
    activeWorkspaceId: "workspace-a",
    workspaces: [
      {
        id: "workspace-a",
        cwd: "/home/user/workspace",
        activePanelId: "shell",
        panels: [
          {
            id: "shell",
            title: "Shell",
            command: "",
            startup: "default",
          },
        ],
      },
    ],
  };
}

describe("SessionManager", () => {
  beforeEach(() => {
    handles.length = 0;
    spawnCalls.length = 0;
    spawnError = null;
  });

  test("opening an exited automation agent preserves its terminal until an explicit restart", async () => {
    const manager = new SessionManager();
    const state = createState() as unknown as Parameters<SessionManager["ensureSession"]>[0];
    state.workspaces[0]!.kind = "automation";
    const first = await manager.ensureSession(state, "workspace-a:shell");
    handles[0]!.kill(17);
    await Promise.resolve();
    expect(first?.status).toBe("exited");
    expect(await manager.ensureSession(state, "workspace-a:shell")).toBe(first);
    expect(spawnCalls).toHaveLength(1);
    expect((await manager.restartSession(() => state, "workspace-a:shell"))?.status).toBe("running");
    expect(spawnCalls).toHaveLength(2);
  });

  test("strips parent hook identity from ordinary PTYs when the notify listener is off", async () => {
    const prior = { ...process.env };
    process.env.STRIDETERM_NOTIFY_URL = "http://old/notify?sid=parent";
    process.env.STRIDETERM_SESSION_ID = "parent";
    process.env.STRIDETERM_SESSION_TOKEN = "parent-token";
    try {
      const manager = new SessionManager({
        getSessionEnv: () => ({
          STRIDETERM_SESSION_ID: "workspace-a:shell",
          STRIDETERM_SESSION_TOKEN: "fresh-token",
        }),
      });
      await manager.ensureSession(createState() as Parameters<SessionManager["ensureSession"]>[0], "workspace-a:shell");
      const env = spawnCalls[0].options.env as Record<string, string>;
      expect(env.STRIDETERM_NOTIFY_URL).toBeUndefined();
      expect(env.STRIDETERM_SESSION_ID).toBe("workspace-a:shell");
      expect(env.STRIDETERM_SESSION_TOKEN).toBe("fresh-token");
    } finally {
      for (const key of ["STRIDETERM_NOTIFY_URL", "STRIDETERM_SESSION_ID", "STRIDETERM_SESSION_TOKEN"]) {
        if (prior[key] === undefined) delete process.env[key];
        else process.env[key] = prior[key];
      }
    }
  });

  test("runtime session identity overrides stale custom shell environment values", async () => {
    const prior = { ...process.env };
    process.env.STRIDETERM_NOTIFY_URL = "http://parent/notify?sid=parent";
    process.env.STRIDETERM_SESSION_ID = "parent";
    process.env.STRIDETERM_SESSION_TOKEN = "parent-token";
    try {
      const manager = new SessionManager({
        getSessionEnv: () => ({
          STRIDETERM_NOTIFY_URL: "http://runtime/notify?sid=workspace-a%3Ashell",
          STRIDETERM_SESSION_ID: "workspace-a:shell",
          STRIDETERM_SESSION_TOKEN: "fresh-token",
        }),
        getSessionLaunch: () => ({
          file: "custom-shell.exe",
          env: {
            STRIDETERM_NOTIFY_URL: "http://stale/notify?sid=other",
            STRIDETERM_SESSION_ID: "other",
            STRIDETERM_SESSION_TOKEN: "other-token",
            STRIDETERM_SESSION_EXTRA: "stale-extra",
            ...(process.platform === "win32"
              ? { strideterm_notify_url: "http://stale/notify?sid=lower", strideterm_session_id: "lower" }
              : {}),
          },
        }),
      });
      await manager.ensureSession(createState() as Parameters<SessionManager["ensureSession"]>[0], "workspace-a:shell");
      const env = spawnCalls[0].options.env as Record<string, string>;
      expect(env.STRIDETERM_NOTIFY_URL).toBe("http://runtime/notify?sid=workspace-a%3Ashell");
      expect(env.STRIDETERM_SESSION_ID).toBe("workspace-a:shell");
      expect(env.STRIDETERM_SESSION_TOKEN).toBe("fresh-token");
      expect(env.STRIDETERM_SESSION_EXTRA).toBeUndefined();
      if (process.platform === "win32") {
        expect(env.strideterm_notify_url).toBeUndefined();
        expect(env.strideterm_session_id).toBeUndefined();
      }
    } finally {
      for (const key of ["STRIDETERM_NOTIFY_URL", "STRIDETERM_SESSION_ID", "STRIDETERM_SESSION_TOKEN"]) {
        if (prior[key] === undefined) delete process.env[key];
        else process.env[key] = prior[key];
      }
    }
  });

  test("hard restart spawns a fresh session and marks old exit as intentional", async () => {
    const manager = new SessionManager();
    const exits: unknown[] = [];
    manager.on("terminal:exit", (payload) => exits.push(payload));

    manager.ensureSession(createState() as Parameters<typeof manager.ensureSession>[0], "workspace-a:shell");
    const restarted = await manager.restartSession(
      () => createState() as Parameters<typeof manager.ensureSession>[0],
      "workspace-a:shell",
    );

    expect(exits).toHaveLength(1);
    expect(exits[0]).toMatchObject({
      sessionId: "workspace-a:shell",
      intentional: true,
    });
    expect(handles).toHaveLength(2);
    expect(restarted?.status).toBe("running");
    expect(manager.sessions.get("workspace-a:shell")?.status).toBe("running");
  });

  test("late exit from a timed-out PTY restart cannot affect the replacement", async () => {
    vi.useFakeTimers();
    try {
      const manager = new SessionManager();
      const state = createState() as Parameters<typeof manager.ensureSession>[0];
      const exits: unknown[] = [];
      const output: unknown[] = [];
      manager.on("terminal:exit", (payload) => exits.push(payload));
      manager.on("terminal:data", (payload) => output.push(payload));
      manager.ensureSession(state, "workspace-a:shell");
      const oldHandle = handles[0]!;
      oldHandle.kill = () => {};

      const restart = manager.restartSession(() => state, "workspace-a:shell");
      await vi.advanceTimersByTimeAsync(5000);
      const replacement = await restart;
      expect(replacement).toBe(manager.sessions.get("workspace-a:shell"));
      output.length = 0;

      oldHandle.exitHandlers.forEach((handler) => handler({ exitCode: 0 }));
      oldHandle.dataHandlers.forEach((handler) => handler("stale"));
      expect(exits).toEqual([]);
      expect(output).toEqual([]);
      expect(replacement?.status).toBe("running");

      handles[1]!.dataHandlers.forEach((handler) => handler("current"));
      expect(output).toEqual([{ sessionId: "workspace-a:shell", data: "current" }]);
      handles[1]!.exitHandlers.forEach((handler) => handler({ exitCode: 7 }));
      expect(exits).toEqual([{ sessionId: "workspace-a:shell", exitCode: 7, intentional: false }]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("stale registered PTY exit still cleans its resources without emitting events", async () => {
    const manager = new SessionManager();
    const state = createState() as Parameters<typeof manager.ensureSession>[0];
    const workspace = state.workspaces[0]!;
    const panel = workspace.panels[0]!;
    const exits: unknown[] = [];
    const connectionStates: unknown[] = [];
    const cleanup = vi.fn(async () => {});
    const oldHandle = new FakePtyHandle();
    manager.on("terminal:exit", (payload) => exits.push(payload));
    manager.on("ssh:connection-state", (payload) => connectionStates.push(payload));

    await manager.registerProcessSession("workspace-a:shell", workspace, panel, oldHandle as never, {
      kind: "ssh-system",
      sshHostId: "host-a",
      cleanupFn: cleanup,
    });
    manager.sessions.delete("workspace-a:shell");
    manager.ensureSession(state, "workspace-a:shell");
    connectionStates.length = 0;

    oldHandle.exitHandlers.forEach((handler) => handler({ exitCode: 1 }));
    await Promise.resolve();

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(exits).toEqual([]);
    expect(connectionStates).toEqual([]);
    expect(manager.sessions.get("workspace-a:shell")?.status).toBe("running");
  });

  test("ordinary PTY exits remain unexpected", () => {
    const manager = new SessionManager();
    const exits: unknown[] = [];
    manager.on("terminal:exit", (payload) => exits.push(payload));
    manager.ensureSession(createState() as Parameters<typeof manager.ensureSession>[0], "workspace-a:shell");

    handles[0]!.exitHandlers.forEach((handler) => handler({ exitCode: 3 }));

    expect(exits).toEqual([{ sessionId: "workspace-a:shell", exitCode: 3, intentional: false }]);
  });

  test("submit batches text and Enter ahead of queued raw writes and cancels on restart", async () => {
    vi.useFakeTimers();
    try {
      const manager = new SessionManager();
      const state = createState() as Parameters<typeof manager.ensureSession>[0];
      manager.ensureSession(state, "workspace-a:shell");
      manager.submitToSession("workspace-a:shell", "prompt");
      manager.writeToSession("workspace-a:shell", "manual");
      expect(handles[0]!.writes).toEqual(["prompt"]);
      await vi.advanceTimersByTimeAsync(199);
      expect(handles[0]!.writes).toEqual(["prompt"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(handles[0]!.writes).toEqual(["prompt", "\r", "manual"]);

      manager.submitToSession("workspace-a:shell", "stale");
      await manager.restartSession(() => state, "workspace-a:shell");
      await vi.advanceTimersByTimeAsync(200);
      expect(handles[1]!.writes).not.toContain("\r");
    } finally {
      vi.useRealTimers();
    }
  });

  test("a write sequence holds each pause, keeps later writes behind it, and dies with a restart", async () => {
    vi.useFakeTimers();
    try {
      const manager = new SessionManager();
      const state = createState() as Parameters<typeof manager.ensureSession>[0];
      manager.ensureSession(state, "workspace-a:shell");
      manager.writeSequenceToSession("workspace-a:shell", [
        { data: "focus", pauseAfterMs: 500 },
        { data: "arrive", pauseAfterMs: 100 },
        { data: "click" },
      ]);
      manager.writeToSession("workspace-a:shell", "typed");
      expect(handles[0]!.writes).toEqual(["focus"]);
      await vi.advanceTimersByTimeAsync(499);
      expect(handles[0]!.writes).toEqual(["focus"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(handles[0]!.writes).toEqual(["focus", "arrive"]);
      await vi.advanceTimersByTimeAsync(100);
      expect(handles[0]!.writes).toEqual(["focus", "arrive", "click", "typed"]);

      manager.writeSequenceToSession("workspace-a:shell", [{ data: "arrive", pauseAfterMs: 100 }, { data: "stale" }]);
      await manager.restartSession(() => state, "workspace-a:shell");
      await vi.advanceTimersByTimeAsync(100);
      expect(handles[1]!.writes).not.toContain("stale");
    } finally {
      vi.useRealTimers();
    }
  });

  test("submits bracketed paste as one Paste event followed by one separate Enter", async () => {
    vi.useFakeTimers();
    try {
      const state = createState() as Parameters<typeof SessionManager.prototype.ensureSession>[0];
      const manager = new SessionManager({ isBracketedPasteEnabled: () => true });
      manager.ensureSession(state, "workspace-a:shell");
      manager.submitToSession("workspace-a:shell", "first\r\nsecond\u001b[201~\t\u0085\u0001");
      manager.writeToSession("workspace-a:shell", "later");

      expect(handles[0]!.writes).toEqual(["\u001b[200~first\rsecond␛[201~\t\u0085\u001b[201~"]);
      await vi.advanceTimersByTimeAsync(200);
      expect(handles[0]!.writes).toEqual(["\u001b[200~first\rsecond␛[201~\t\u0085\u001b[201~", "\r", "later"]);
      const wire = handles[0]!.writes.join("");
      const pasteEnd = wire.indexOf("\u001b[201~", "\u001b[200~".length);
      expect(wire.slice(0, "\u001b[200~".length)).toBe("\u001b[200~");
      expect(wire.slice(pasteEnd + "\u001b[201~".length)).toBe("\rlater");

      manager.submitToSession("workspace-a:shell", "stale");
      await manager.restartSession(() => state, "workspace-a:shell");
      await vi.advanceTimersByTimeAsync(200);
      expect(handles[0]!.writes.slice(-1)).toEqual(["\u001b[200~stale\u001b[201~"]);
      expect(handles[1]!.writes).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("uses raw text for sessions without bracketed paste mode", async () => {
    vi.useFakeTimers();
    try {
      const manager = new SessionManager({ isBracketedPasteEnabled: () => false });
      manager.ensureSession(createState() as Parameters<typeof manager.ensureSession>[0], "workspace-a:shell");
      manager.submitToSession("workspace-a:shell", "first\nsecond\u001b[201~");
      expect(handles[0]!.writes).toEqual(["first\nsecond\u001b[201~"]);
      await vi.advanceTimersByTimeAsync(200);
      expect(handles[0]!.writes).toEqual(["first\nsecond\u001b[201~", "\r"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("samples bracketed-paste mode when queued submits reach the PTY", async () => {
    vi.useFakeTimers();
    try {
      let bracketedPasteEnabled = false;
      const manager = new SessionManager({
        isBracketedPasteEnabled: () => bracketedPasteEnabled,
      });
      manager.ensureSession(createState() as Parameters<typeof manager.ensureSession>[0], "workspace-a:shell");

      manager.submitToSession("workspace-a:shell", "already written raw");
      manager.submitToSession("workspace-a:shell", "enable before write");
      bracketedPasteEnabled = true;
      await vi.advanceTimersByTimeAsync(200);
      expect(handles[0]!.writes).toEqual(["already written raw", "\r", "\u001b[200~enable before write\u001b[201~"]);

      manager.submitToSession("workspace-a:shell", "disable before write");
      bracketedPasteEnabled = false;
      await vi.advanceTimersByTimeAsync(400);
      expect(handles[0]!.writes.slice(-3)).toEqual(["\r", "disable before write", "\r"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("bare Enter is immediate and independent sessions do not wait", () => {
    vi.useFakeTimers();
    try {
      const manager = new SessionManager();
      const state = createState() as Parameters<typeof manager.ensureSession>[0];
      state.workspaces[0]!.panels.push({ id: "second", title: "Second", command: "", startup: "default" });
      manager.ensureSession(state, "workspace-a:shell");
      manager.ensureSession(state, "workspace-a:second");
      manager.submitToSession("workspace-a:shell", "busy");
      manager.writeToSession("workspace-a:second", "free");
      manager.submitToSession("workspace-a:second", "");
      expect(handles[0]!.writes).toEqual(["busy"]);
      expect(handles[1]!.writes).toEqual(["free", "\r"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("aborted automated writes queued behind manual submission are skipped", async () => {
    vi.useFakeTimers();
    try {
      const manager = new SessionManager();
      manager.ensureSession(createState() as Parameters<typeof manager.ensureSession>[0], "workspace-a:shell");
      const controller = new AbortController();
      manager.submitToSession("workspace-a:shell", "manual");
      manager.writeToSession("workspace-a:shell", "ghost", controller.signal);
      controller.abort();
      await vi.advanceTimersByTimeAsync(200);
      expect(handles[0]!.writes).toEqual(["manual", "\r"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("multiple submits stay atomic and teardown cancels pending Enter timers", async () => {
    vi.useFakeTimers();
    try {
      const state = createState() as Parameters<SessionManager["ensureSession"]>[0];
      const manager = new SessionManager();
      manager.ensureSession(state, "workspace-a:shell");
      manager.submitToSession("workspace-a:shell", "one");
      manager.submitToSession("workspace-a:shell", "two");
      await vi.advanceTimersByTimeAsync(200);
      expect(handles[0]!.writes).toEqual(["one", "\r", "two"]);
      await vi.advanceTimersByTimeAsync(200);
      expect(handles[0]!.writes).toEqual(["one", "\r", "two", "\r"]);

      manager.submitToSession("workspace-a:shell", "natural-exit");
      handles[0]!.exitHandlers.forEach((handler) => handler({ exitCode: 0 }));
      await vi.advanceTimersByTimeAsync(200);
      expect(handles[0]!.writes).toEqual(["one", "\r", "two", "\r", "natural-exit"]);

      const second = new SessionManager();
      second.ensureSession(state, "workspace-a:shell");
      second.submitToSession("workspace-a:shell", "removed");
      second.removeSession("workspace-a:shell");
      await vi.advanceTimersByTimeAsync(200);
      expect(handles[1]!.writes).toEqual(["removed"]);

      const third = new SessionManager();
      third.ensureSession(state, "workspace-a:shell");
      third.submitToSession("workspace-a:shell", "shutdown");
      third.stopAll();
      await vi.advanceTimersByTimeAsync(200);
      expect(handles[2]!.writes).toEqual(["shutdown"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("emits terminal:spawned on every new process generation, incl. implicit respawn", async () => {
    // Review F6: an exited session respawned via ensureSession (NOT the
    // restart button) is a new generation — the runtime clears the previous
    // generation's replay on this event.
    const manager = new SessionManager();
    const spawns: unknown[] = [];
    manager.on("terminal:spawned", (payload) => spawns.push(payload));

    const state = createState() as Parameters<typeof manager.ensureSession>[0];
    manager.ensureSession(state, "workspace-a:shell");
    expect(spawns).toEqual([{ sessionId: "workspace-a:shell" }]);

    // A running session is returned as-is — no spurious generation boundary.
    manager.ensureSession(state, "workspace-a:shell");
    expect(spawns).toHaveLength(1);

    // Kill it, then ensureSession again → implicit respawn → second spawn event.
    handles[0].kill(1);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    manager.ensureSession(state, "workspace-a:shell");
    expect(spawns).toHaveLength(2);
    expect(handles).toHaveLength(2);
  });

  test.skipIf(process.platform === "win32")(
    "Codex receives pixel dimensions even when only cell size changes",
    async () => {
      const manager = new SessionManager();
      const state = createState();
      state.workspaces[0].panels[0].command = "codex";
      const app = state as Parameters<typeof manager.ensureSession>[0];
      const id = "workspace-a:shell";
      manager.resizeSession(id, 120, 40, app, { width: 8, height: 16 });
      const session = await manager.ensureSession(app, id);
      if (!process.env.STRIDETERM_TERM_NAME && !process.env.STRIDETERM_TERM_PROGRAM) {
        expect(spawnCalls[0].options.name).toBe(APP_CONFIG.session.termName);
        expect(spawnCalls[0].options.env).toHaveProperty("TERM_PROGRAM", "strideterm-kitty");
      }
      expect(session).toMatchObject({ cell: { width: 8, height: 16 } });
      const resize = vi.spyOn(handles[0], "resize");
      manager.resizeSession(id, 120, 40, app, { width: 9, height: 18 });
      manager.resizeSession(id, 120, 40, app, { width: 9, height: 18 });
      expect(resize).toHaveBeenCalledTimes(1);
      expect(resize).toHaveBeenCalledWith(120, 40, { width: 1080, height: 720 });
      manager.resizeSession(id, 100, 30, app);
      expect(resize).toHaveBeenLastCalledWith(100, 30, { width: 900, height: 540 });
    },
  );

  test("respawned PTY starts at its cached size so a same-size resize is not lost", async () => {
    const manager = new SessionManager();
    const state = createState() as Parameters<typeof manager.ensureSession>[0];
    const sessionId = "workspace-a:shell";

    await manager.ensureSession(state, sessionId);
    expect(spawnCalls[0].options).toMatchObject({
      cols: APP_CONFIG.session.defaultCols,
      rows: APP_CONFIG.session.defaultRows,
    });
    manager.resizeSession(sessionId, 190, 54);
    handles[0].kill();
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    await manager.ensureSession(state, sessionId);
    const secondResize = vi.spyOn(handles[1], "resize");

    manager.resizeSession(sessionId, 190, 54);

    expect(spawnCalls[1].options).toMatchObject({ cols: 190, rows: 54 });
    expect(secondResize).not.toHaveBeenCalled();
  });

  test("uses the latest validated resize that arrived before the first PTY spawn", async () => {
    const manager = new SessionManager();
    const state = createState() as Parameters<typeof manager.ensureSession>[0];
    const sessionId = "workspace-a:shell";

    manager.syncWithState(state);
    manager.resizeSession(sessionId, 180, 62, state);
    manager.resizeSession(sessionId, 176, 56, state);

    const session = await manager.ensureSession(state, sessionId);

    expect(spawnCalls[0].options).toMatchObject({ cols: 176, rows: 56 });
    expect(session).toMatchObject({ cols: 176, rows: 56 });
    const nativeResize = vi.spyOn(handles[0], "resize");
    manager.resizeSession(sessionId, 176, 56, state);
    expect(nativeResize).not.toHaveBeenCalled();

    manager.resizeSession(sessionId, 190, 54, state);
    handles[0].kill();
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await manager.ensureSession(state, sessionId);
    expect(spawnCalls[1].options).toMatchObject({ cols: 190, rows: 54 });
  });

  test("starts a session no view has measured at the size of the last resized terminal", async () => {
    const manager = new SessionManager();
    const state = createState() as Parameters<typeof manager.ensureSession>[0];
    state.workspaces[0].panels.push({ id: "agent", title: "Agent", command: "", startup: "manual" });

    await manager.ensureSession(state, "workspace-a:shell");
    manager.resizeSession("workspace-a:shell", 212, 64, state);
    await manager.ensureSession(state, "workspace-a:agent");

    expect(spawnCalls[1].options).toMatchObject({ cols: 212, rows: 64 });
  });

  test("clamps a pending initial size to the configured terminal minimum", async () => {
    const manager = new SessionManager();
    const state = createState() as Parameters<typeof manager.ensureSession>[0];
    const sessionId = "workspace-a:shell";

    manager.resizeSession(sessionId, 1, 1, state);
    await manager.ensureSession(state, sessionId);

    expect(spawnCalls[0].options).toMatchObject({
      cols: APP_CONFIG.session.minCols,
      rows: APP_CONFIG.session.minRows,
    });
  });

  test("retains pending initial geometry when the first PTY spawn fails", async () => {
    const manager = new SessionManager();
    const state = createState() as Parameters<typeof manager.ensureSession>[0];
    const sessionId = "workspace-a:shell";

    manager.resizeSession(sessionId, 176, 56, state);
    spawnError = new Error("spawn unavailable");
    await expect(manager.ensureSession(state, sessionId)).resolves.toBeNull();

    spawnError = null;
    await manager.ensureSession(state, sessionId);

    expect(spawnCalls[0].options).toMatchObject({ cols: 176, rows: 56 });
  });

  test("does not retain pre-spawn sizes for missing or browser panels", async () => {
    const manager = new SessionManager();
    const state = createState() as Parameters<typeof manager.ensureSession>[0];
    const sessionId = "workspace-a:shell";

    manager.syncWithState(state);
    manager.resizeSession("workspace-a:missing", 190, 54, state);
    state.workspaces[0].panels.push({
      id: "missing",
      title: "Missing",
      command: "",
      startup: "default",
    });
    await manager.ensureSession(state, "workspace-a:missing");
    expect(spawnCalls[0].options).toMatchObject({
      cols: APP_CONFIG.session.defaultCols,
      rows: APP_CONFIG.session.defaultRows,
    });

    state.workspaces[0].panels.pop();
    state.workspaces[0].panels[0].command = "https://example.test";
    manager.resizeSession(sessionId, 190, 54, state);
    state.workspaces[0].panels[0].command = "";

    await manager.ensureSession(state, sessionId);

    expect(spawnCalls[1].options).toMatchObject({
      cols: APP_CONFIG.session.defaultCols,
      rows: APP_CONFIG.session.defaultRows,
    });
  });

  test("clears pending initial sizes when the panel is pruned, workspace removed, or manager stopped", async () => {
    const sessionId = "workspace-a:shell";
    const state = createState() as Parameters<SessionManager["ensureSession"]>[0];

    const prunedManager = new SessionManager();
    prunedManager.resizeSession(sessionId, 190, 54, state);
    prunedManager.syncWithState({ ...state, workspaces: [] });
    await prunedManager.ensureSession(state, sessionId);
    expect(spawnCalls[0].options).toMatchObject({
      cols: APP_CONFIG.session.defaultCols,
      rows: APP_CONFIG.session.defaultRows,
    });

    const removedManager = new SessionManager();
    removedManager.resizeSession(sessionId, 190, 54, state);
    await removedManager.removeWorkspaceSessions("workspace-a");
    await removedManager.ensureSession(state, sessionId);
    expect(spawnCalls[1].options).toMatchObject({
      cols: APP_CONFIG.session.defaultCols,
      rows: APP_CONFIG.session.defaultRows,
    });

    const stoppedManager = new SessionManager();
    stoppedManager.resizeSession(sessionId, 190, 54, state);
    stoppedManager.stopAll();
    await stoppedManager.ensureSession(state, sessionId);
    expect(spawnCalls[2].options).toMatchObject({
      cols: APP_CONFIG.session.defaultCols,
      rows: APP_CONFIG.session.defaultRows,
    });
  });

  test("syncWithState emits terminal:removed for a panel that no longer exists in state", async () => {
    // Review F4: a panel removed via saveWorkspace → syncWithState kills the PTY
    // but the runtime also needs to drop its replay. syncWithState signals that
    // permanent removal so the replay store doesn't leak (and can't be
    // re-served) for a pane that is gone.
    const manager = new SessionManager();
    const removed: unknown[] = [];
    manager.on("terminal:removed", (payload) => removed.push(payload));

    const state = createState() as Parameters<typeof manager.ensureSession>[0];
    manager.ensureSession(state, "workspace-a:shell");

    // New state where workspace-a has no panels → the session is orphaned.
    // Spread the full (already AppState-typed) `state` so this stays a complete,
    // assignable AppState rather than an incomplete object literal that needs an
    // unsafe cast.
    const pruned = { ...state, workspaces: [{ ...state.workspaces[0], panels: [] }] };
    manager.syncWithState(pruned);
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    expect(removed).toEqual([{ sessionId: "workspace-a:shell" }]);
    expect(manager.sessions.get("workspace-a:shell")).toBeUndefined();
  });

  test("retained temporary setup sessions survive persisted-state synchronization", async () => {
    const manager = new SessionManager();
    const state = createState() as Parameters<typeof manager.ensureSession>[0];
    const workspace = {
      ...state.workspaces[0],
      id: "review-agent-setup-test",
      cwd: "/tmp/review-cache/repo",
      activePanelId: "agent",
      panels: [{ id: "agent", title: "Claude", command: "claude", startup: "default" as const }],
    };
    const launchState = { ...state, workspaces: [...state.workspaces, workspace] };
    const sessionId = "review-agent-setup-test:agent";
    manager.retainTemporarySession(sessionId);
    expect(await manager.ensureSession(launchState, sessionId)).not.toBeNull();

    manager.syncWithState(state);
    expect(manager.sessions.has(sessionId)).toBe(true);

    manager.releaseTemporarySession(sessionId);
    manager.syncWithState(state);
    expect(manager.sessions.has(sessionId)).toBe(false);
  });

  test("syncWithState emits terminal:removed for a FAILED-spawn panel once its panel is gone", async () => {
    // Review F3: a PTY spawn failure surfaces as terminal:data + null and is
    // never inserted into `sessions`, yet the runtime still records the error in
    // its replay store. syncWithState must still emit terminal:removed for it
    // when the panel disappears, or that replay entry leaks for a pane that no
    // longer exists — `sessions` alone can't reach a session that never existed.
    const manager = new SessionManager();
    const removed: unknown[] = [];
    manager.on("terminal:removed", (payload) => removed.push(payload));

    spawnError = new Error("boom");
    const state = createState() as Parameters<typeof manager.ensureSession>[0];
    expect(await manager.ensureSession(state, "workspace-a:shell")).toBeNull();
    expect(manager.sessions.get("workspace-a:shell")).toBeUndefined();

    // Panel still present → the failed spawn is not a removal yet.
    manager.syncWithState(state);
    expect(removed).toEqual([]);

    // Panel removed from state → the failed-spawn id is pruned too.
    const pruned = { ...state, workspaces: [{ ...state.workspaces[0], panels: [] }] };
    manager.syncWithState(pruned);
    expect(removed).toEqual([{ sessionId: "workspace-a:shell" }]);
  });

  test("an ssh2 connection failure joins failedSpawns so its replay is cleaned up", async () => {
    // Like the local PTY case above, an ssh2 failure emits terminal:spawned and
    // (via SshManager) an inline error banner — both leave a replay entry with
    // NO session inserted. Only failedSpawns can drive its terminal:removed
    // cleanup when the panel is later removed.
    const sshManager = { createSession: vi.fn().mockRejectedValue(new Error("connection refused")) };
    const manager = new SessionManager({ sshManager: sshManager as never });
    const removed: unknown[] = [];
    manager.on("terminal:removed", (payload) => removed.push(payload));

    const workspace = { id: "ws-ssh", panels: [{ id: "remote" }] };
    const panel = { id: "remote", title: "Remote", command: "ssh", launch: { sshHostId: "h1" } };
    const result = await manager.ensureSshSession(
      {} as never,
      workspace as never,
      panel as never,
      "ws-ssh:remote",
      {} as never,
    );
    expect(result).toBeNull();
    expect(manager.sessions.get("ws-ssh:remote")).toBeUndefined();
    expect(manager.failedSpawns.has("ws-ssh:remote")).toBe(true);

    // Panel still present → the failed spawn is not a removal yet.
    manager.syncWithState({ activeWorkspaceId: "ws-ssh", workspaces: [workspace] } as never);
    expect(removed).toEqual([]);

    // Panel removed from state → the failed-spawn id is pruned via failedSpawns.
    manager.syncWithState({ activeWorkspaceId: "ws-ssh", workspaces: [{ id: "ws-ssh", panels: [] }] } as never);
    expect(removed).toEqual([{ sessionId: "ws-ssh:remote" }]);
  });

  test("a WSL launch on a non-Windows host joins failedSpawns so its replay is cleaned up", async () => {
    // ensureWslSshSession short-circuits off-Windows: no session is inserted, but
    // it emits an error banner that lands in the runtime's replay store. Like the
    // system-ssh/ssh2 paths, only failedSpawns can drive its terminal:removed
    // cleanup once the panel is gone. Force non-win32 so this is deterministic on
    // a Windows dev box too.
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    try {
      const manager = new SessionManager();
      const removed: unknown[] = [];
      manager.on("terminal:removed", (payload) => removed.push(payload));

      const workspace = { id: "ws-wsl", panels: [{ id: "remote" }] };
      const panel = { id: "remote", title: "Remote", launch: { sshHostId: "h1" } };
      const result = await manager.ensureWslSshSession(
        {} as never,
        workspace as never,
        panel as never,
        "ws-wsl:remote",
        {} as never,
      );
      expect(result).toBeNull();
      expect(manager.sessions.get("ws-wsl:remote")).toBeUndefined();
      expect(manager.failedSpawns.has("ws-wsl:remote")).toBe(true);

      // Panel removed from state → the failed-spawn id is pruned via failedSpawns.
      manager.syncWithState({ activeWorkspaceId: "ws-wsl", workspaces: [{ id: "ws-wsl", panels: [] }] } as never);
      expect(removed).toEqual([{ sessionId: "ws-wsl:remote" }]);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    }
  });

  test.each([
    ["win32", "ssh.exe"],
    ["linux", "ssh"],
    ["darwin", "ssh"],
  ])("system-ssh on %s spawns %s by default", async (platform, expected) => {
    // node-pty does not apply PATHEXT when resolving a relative file on Windows,
    // so a bare "ssh" fails there with "File not found" although ssh.exe is on PATH.
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    try {
      const manager = new SessionManager({ sshManager: { credentialStore: {} } as never });
      const workspace = { id: "ws-sys", panels: [{ id: "remote" }] };
      const panel = { id: "remote", title: "Remote", launch: { sshHostId: "h1" } };
      await manager.ensureSystemSshSession({} as never, workspace as never, panel as never, "ws-sys:remote", {
        id: "h1",
        host: "mini.local",
        username: "js",
      } as never);
      expect(spawnCalls[0]?.file).toBe(expected);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    }
  });

  test("removeWorkspaceSessions prunes the deleted workspace's failed spawns", async () => {
    // deleteWorkspace/pruneOrphanedWorkspaces go through removeWorkspaceSessions
    // (not syncWithState), so a failed spawn's id would otherwise leak in the set
    // until an unrelated future sync. Prune it here, and only for THIS workspace.
    const manager = new SessionManager();

    spawnError = new Error("boom");
    const state = createState() as Parameters<typeof manager.ensureSession>[0];
    expect(await manager.ensureSession(state, "workspace-a:shell")).toBeNull();
    expect(manager.failedSpawns.has("workspace-a:shell")).toBe(true);

    // A failed spawn belonging to a DIFFERENT workspace must survive the prune.
    manager.failedSpawns.add("workspace-b:shell");

    await manager.removeWorkspaceSessions("workspace-a");

    expect(manager.failedSpawns.has("workspace-a:shell")).toBe(false);
    expect(manager.failedSpawns.has("workspace-b:shell")).toBe(true);
  });

  test("marks unexpected exits as non-intentional", () => {
    const manager = new SessionManager();
    const exits: unknown[] = [];
    manager.on("terminal:exit", (payload) => exits.push(payload));

    manager.ensureSession(createState() as Parameters<typeof manager.ensureSession>[0], "workspace-a:shell");
    handles[0].kill(7);
    return new Promise<void>((resolve) => queueMicrotask(resolve)).then(() => {
      expect(exits).toHaveLength(1);
      expect(exits[0]).toMatchObject({
        sessionId: "workspace-a:shell",
        exitCode: 7,
        intentional: false,
      });
    });
  });

  test("merges session-specific environment variables into the shell", () => {
    const manager = new SessionManager({
      getSessionEnv: ({ workspace, panel, sessionId }) => ({
        STRIDETERM_REVIEW_PR_KEY: `${workspace.id}:${panel.id}:${sessionId}`,
        STRIDETERM_REVIEW_BRIEF_MD: "/tmp/review/agent-brief.md",
      }),
    });

    manager.ensureSession(createState() as Parameters<typeof manager.ensureSession>[0], "workspace-a:shell");

    expect(spawnCalls).toHaveLength(1);
    expect((spawnCalls[0].options.env as Record<string, string>).STRIDETERM_REVIEW_PR_KEY).toBe(
      "workspace-a:shell:workspace-a:shell",
    );
    expect((spawnCalls[0].options.env as Record<string, string>).STRIDETERM_REVIEW_BRIEF_MD).toBe(
      "/tmp/review/agent-brief.md",
    );
  });

  test("strips inherited SSH MCP capabilities unless this panel launch explicitly supplies them", () => {
    const priorUrl = process.env.STRIDETERM_SSH_MCP_URL;
    const priorCapability = process.env.STRIDETERM_SSH_MCP_CAPABILITY;
    process.env.STRIDETERM_SSH_MCP_URL = "http://127.0.0.1:1/ssh-mcp";
    process.env.STRIDETERM_SSH_MCP_CAPABILITY = "inherited-secret-value";
    try {
      const state = createState() as Parameters<SessionManager["ensureSession"]>[0];
      state.workspaces[0].panels[0].sshMcpEnabled = true;
      const manager = new SessionManager({
        getSessionLaunch: () => ({
          file: "claude",
          args: ["--mcp-config", "{}"],
          cwd: process.cwd(),
          env: {
            STRIDETERM_SSH_MCP_URL: "http://127.0.0.1:43129/ssh-mcp",
            STRIDETERM_SSH_MCP_CAPABILITY: "this-panel-capability",
          },
          skipCommandInjection: true,
        }),
      });
      manager.ensureSession(state, "workspace-a:shell");

      const env = spawnCalls[0].options.env as Record<string, string>;
      expect(env.STRIDETERM_SSH_MCP_URL).toBe("http://127.0.0.1:43129/ssh-mcp");
      expect(env.STRIDETERM_SSH_MCP_CAPABILITY).toBe("this-panel-capability");
      expect(spawnCalls[0].args.join(" ")).not.toContain("this-panel-capability");
    } finally {
      if (priorUrl === undefined) delete process.env.STRIDETERM_SSH_MCP_URL;
      else process.env.STRIDETERM_SSH_MCP_URL = priorUrl;
      if (priorCapability === undefined) delete process.env.STRIDETERM_SSH_MCP_CAPABILITY;
      else process.env.STRIDETERM_SSH_MCP_CAPABILITY = priorCapability;
    }
  });

  test("strips an inherited internal MCP grant unless this panel launch supplies its own", () => {
    const prior = { ...process.env };
    process.env.STRIDETERM_INTERNAL_MCP_URL = "http://127.0.0.1:1/internal-mcp";
    process.env.STRIDETERM_INTERNAL_MCP_CAPABILITY = "inherited-internal-secret";
    try {
      const state = createState() as Parameters<SessionManager["ensureSession"]>[0];
      new SessionManager().ensureSession(state, "workspace-a:shell");
      const plain = spawnCalls[0].options.env as Record<string, string>;
      expect(plain.STRIDETERM_INTERNAL_MCP_URL).toBeUndefined();
      expect(plain.STRIDETERM_INTERNAL_MCP_CAPABILITY).toBeUndefined();

      spawnCalls.length = 0;
      const own = new SessionManager({
        getSessionLaunch: () => ({
          file: "claude",
          args: [],
          cwd: process.cwd(),
          env: {
            STRIDETERM_INTERNAL_MCP_URL: "http://127.0.0.1:43129/internal-mcp",
            STRIDETERM_INTERNAL_MCP_CAPABILITY: "this-panel-internal-capability",
          },
          skipCommandInjection: true,
        }),
      });
      own.ensureSession(createState() as Parameters<SessionManager["ensureSession"]>[0], "workspace-a:shell");
      const granted = spawnCalls[0].options.env as Record<string, string>;
      expect(granted.STRIDETERM_INTERNAL_MCP_CAPABILITY).toBe("this-panel-internal-capability");
      expect(spawnCalls[0].args.join(" ")).not.toContain("this-panel-internal-capability");
    } finally {
      for (const key of ["STRIDETERM_INTERNAL_MCP_URL", "STRIDETERM_INTERNAL_MCP_CAPABILITY"]) {
        if (prior[key] === undefined) delete process.env[key];
        else process.env[key] = prior[key];
      }
    }
  });

  test("does not pass this launch's STRIDETERM_ENV to the shell", () => {
    const prior = process.env.STRIDETERM_ENV;
    process.env.STRIDETERM_ENV = "prod";
    try {
      const state = createState() as Parameters<SessionManager["ensureSession"]>[0];
      new SessionManager().ensureSession(state, "workspace-a:shell");
      expect((spawnCalls[0].options.env as Record<string, string>).STRIDETERM_ENV).toBeUndefined();
    } finally {
      if (prior === undefined) delete process.env.STRIDETERM_ENV;
      else process.env.STRIDETERM_ENV = prior;
    }
  });

  test("does not pass the launching terminal's COLORFGBG to the shell", () => {
    const prior = process.env.COLORFGBG;
    process.env.COLORFGBG = "15;0";
    try {
      const state = createState() as Parameters<SessionManager["ensureSession"]>[0];
      new SessionManager().ensureSession(state, "workspace-a:shell");
      expect((spawnCalls[0].options.env as Record<string, string>).COLORFGBG).toBeUndefined();
    } finally {
      if (prior === undefined) delete process.env.COLORFGBG;
      else process.env.COLORFGBG = prior;
    }
  });

  // What electron-builder's portable launcher (templates/nsis/portable.nsi) and the AppImage runtime
  // set for this launch. A strIDEterm started from the shell must not inherit them, or it would
  // detect itself as portable / AppImage (electron/shared/app-distribution.ts).
  test("does not pass this launch's portable or AppImage launcher variables to the shell", () => {
    const launcherEnv: Record<string, string> = {
      PORTABLE_EXECUTABLE_DIR: "D:\\Tools",
      PORTABLE_EXECUTABLE_FILE: "D:\\Tools\\strIDEterm-3.0.6-win-x64.exe",
      PORTABLE_EXECUTABLE_APP_FILENAME: "strIDEterm",
      APPIMAGE: "/home/me/Apps/strIDEterm-3.0.6.AppImage",
      APPDIR: "/tmp/.mount_strIDEabc123",
    };
    const prior = Object.fromEntries(Object.keys(launcherEnv).map((name) => [name, process.env[name]]));
    Object.assign(process.env, launcherEnv);
    try {
      const state = createState() as Parameters<SessionManager["ensureSession"]>[0];
      new SessionManager().ensureSession(state, "workspace-a:shell");
      const env = spawnCalls[0].options.env as Record<string, string>;
      expect(env.PORTABLE_EXECUTABLE_DIR).toBeUndefined();
      expect(env.PORTABLE_EXECUTABLE_FILE).toBeUndefined();
      expect(env.PORTABLE_EXECUTABLE_APP_FILENAME).toBeUndefined();
      expect(env.APPIMAGE).toBeUndefined();
      // Only those: the rest of the environment is inherited as before.
      expect(env.APPDIR).toBe(launcherEnv.APPDIR);
    } finally {
      for (const [name, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("shows a visible error and does not spawn when opt-in launch setup fails", async () => {
    const state = createState() as Parameters<SessionManager["ensureSession"]>[0];
    state.workspaces[0].panels[0].sshMcpEnabled = true;
    const manager = new SessionManager({
      getSessionLaunch: () => {
        throw new Error("SSH MCP is unavailable for this command.");
      },
    });
    const dataEvents: Array<{ sessionId: string; data: string }> = [];
    manager.on("terminal:data", (payload) => dataEvents.push(payload));

    expect(await manager.ensureSession(state, "workspace-a:shell")).toBeNull();
    expect(spawnCalls).toHaveLength(0);
    expect(manager.failedSpawns.has("workspace-a:shell")).toBe(true);
    expect(dataEvents[0]?.data).toContain("SSH tools could not be enabled for this tab");
    expect(dataEvents[0]?.data).toContain("SSH MCP is unavailable for this command.");

    const removals: unknown[] = [];
    manager.on("terminal:removed", (payload) => removals.push(payload));
    const removedState = structuredClone(state);
    removedState.workspaces[0].panels = [];
    manager.syncWithState(removedState);
    expect(removals).toEqual([{ sessionId: "workspace-a:shell" }]);
    expect(manager.failedSpawns.has("workspace-a:shell")).toBe(false);
  });

  test("shows a visible error and does not spawn when the workspace-wide SSH tools launch setup fails", async () => {
    const state = createState() as Parameters<SessionManager["ensureSession"]>[0];
    state.workspaces[0].sshMcpEnabled = true;
    const manager = new SessionManager({
      getSessionLaunch: () => {
        throw new Error("The tab profile is no longer available for SSH tools.");
      },
    });
    const dataEvents: Array<{ sessionId: string; data: string }> = [];
    manager.on("terminal:data", (payload) => dataEvents.push(payload));

    expect(await manager.ensureSession(state, "workspace-a:shell")).toBeNull();
    expect(spawnCalls).toHaveLength(0);
    expect(manager.failedSpawns.has("workspace-a:shell")).toBe(true);
    expect(dataEvents[0]?.data).toContain("could not be enabled for this tab");
    expect(dataEvents[0]?.data).toContain("The tab profile is no longer available for SSH tools.");
  });

  test("shows a visible error and does not spawn when the internal MCP launch setup fails", async () => {
    const state = createState() as Parameters<SessionManager["ensureSession"]>[0];
    state.workspaces[0].internalMcpEnabled = true;
    const manager = new SessionManager({
      getSessionLaunch: () => {
        throw new Error("MCP tools could not be enabled for this tab's agent command.");
      },
    });
    const dataEvents: Array<{ sessionId: string; data: string }> = [];
    manager.on("terminal:data", (payload) => dataEvents.push(payload));

    expect(await manager.ensureSession(state, "workspace-a:shell")).toBeNull();
    expect(spawnCalls).toHaveLength(0);
    expect(manager.failedSpawns.has("workspace-a:shell")).toBe(true);
    expect(dataEvents[0]?.data).toContain("MCP tools could not be enabled for this tab");
    expect(dataEvents[0]?.data).not.toContain("SSH tools");
  });

  test("still rethrows a launch failure for a tab with no opt-in", async () => {
    const state = createState() as Parameters<SessionManager["ensureSession"]>[0];
    const manager = new SessionManager({
      getSessionLaunch: () => {
        throw new Error("unrelated failure");
      },
    });
    await expect(Promise.resolve().then(() => manager.ensureSession(state, "workspace-a:shell"))).rejects.toThrow(
      "unrelated failure",
    );
  });

  test("strips an inherited review Git grant from the shell", () => {
    const prior = { ...process.env };
    process.env.STRIDETERM_REVIEW_GIT_URL = "http://127.0.0.1:1/review-git";
    process.env.STRIDETERM_REVIEW_GIT_CAPABILITY = "inherited-review-git-secret";
    try {
      const state = createState() as Parameters<SessionManager["ensureSession"]>[0];
      new SessionManager().ensureSession(state, "workspace-a:shell");
      const env = spawnCalls[0].options.env as Record<string, string>;
      expect(env.STRIDETERM_REVIEW_GIT_URL).toBeUndefined();
      expect(env.STRIDETERM_REVIEW_GIT_CAPABILITY).toBeUndefined();
    } finally {
      for (const key of ["STRIDETERM_REVIEW_GIT_URL", "STRIDETERM_REVIEW_GIT_CAPABILITY"]) {
        if (prior[key] === undefined) delete process.env[key];
        else process.env[key] = prior[key];
      }
    }
  });

  test("uses session launch overrides for review-aware agent sessions", () => {
    // Use os.tmpdir() so the cwd actually exists on disk — SessionManager
    // now validates cwd before pty.spawn and falls back to $HOME when the
    // directory is missing, which would otherwise mask the override here.
    const reviewCwd = (() => {
      const os = require("node:os") as typeof import("node:os");
      return os.tmpdir();
    })();
    const manager = new SessionManager({
      // The launch override itself is under test here, not the login-shell start.
      loginShell: null,
      getSessionLaunch: () => ({
        file: "claude",
        args: ["--mcp-config", '{"mcpServers":{}}'],
        cwd: reviewCwd,
        env: {
          STRIDETERM_REVIEW_MCP: "1",
        },
        skipCommandInjection: true,
      }),
    });

    manager.ensureSession(createState() as Parameters<typeof manager.ensureSession>[0], "workspace-a:shell");

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].file).toBe("claude");
    expect(spawnCalls[0].args).toEqual(["--mcp-config", '{"mcpServers":{}}']);
    expect(spawnCalls[0].options.cwd).toBe(reviewCwd);
    expect((spawnCalls[0].options.env as Record<string, string>).STRIDETERM_REVIEW_MCP).toBe("1");
  });

  test.each([
    ["the tab's command typed into the shell", { command: "claude" }, undefined, true],
    ["a launch that replaces the typed command", { command: "claude" }, { command: "claude --no-daemon" }, true],
    ["a program launched directly", { command: "claude" }, { file: "claude", skipCommandInjection: true }, undefined],
    ["a plain shell", { command: "" }, undefined, undefined],
  ])("%s: says whether a shell stays behind the program", async (_name, panel, launch, expected) => {
    const manager = new SessionManager({ getSessionLaunch: () => launch ?? null });
    const state = createState();
    Object.assign(state.workspaces[0]!.panels[0]!, panel);
    const session = await manager.ensureSession(
      state as Parameters<typeof manager.ensureSession>[0],
      "workspace-a:shell",
    );
    expect((session as { commandTypedIntoShell?: boolean }).commandTypedIntoShell).toBe(expected);
    manager.stopAll();
  });

  test("the foreground program of a PTY says whether the shell has the terminal", () => {
    for (const shell of ["zsh", "-zsh", "/usr/bin/fish"])
      expect(shellInForeground({ process: shell }, "linux")).toBe(true);
    for (const program of ["node", "claude", "2.1.3"])
      expect(shellInForeground({ process: program }, "darwin")).toBe(false);
    // There node-pty answers with a fixed name.
    expect(shellInForeground({ process: "cmd.exe" }, "win32")).toBeUndefined();
    expect(shellInForeground(null, "darwin")).toBeUndefined();
  });

  describe("program tabs start through the login shell", () => {
    const launch = { file: "claude", args: ["--mcp-config", '{"a":"b c"}', "; echo INJECTED", "$HOME"] };

    test.skipIf(process.platform === "win32")(
      "an agent launch runs as `exec` in the login shell, with its arguments passed verbatim",
      async () => {
        const manager = new SessionManager({
          loginShell: () => "/bin/zsh",
          getSessionLaunch: () => ({ ...launch, skipCommandInjection: true }),
        });

        await manager.ensureSession(createState() as Parameters<typeof manager.ensureSession>[0], "workspace-a:shell");

        expect(spawnCalls[0].file).toBe("/bin/zsh");
        expect(spawnCalls[0].args).toEqual(["-ilc", 'exec "$0" "$@"', ...[launch.file, ...launch.args]]);
        // Nothing is typed into the PTY: the program is the shell's `exec`.
        expect(handles[0].writes).toEqual([]);
      },
    );

    test.skipIf(process.platform === "win32")("the tab's own shell is started as it is", async () => {
      const manager = new SessionManager({ loginShell: () => "/bin/zsh" });

      await manager.ensureSession(createState() as Parameters<typeof manager.ensureSession>[0], "workspace-a:shell");

      expect(spawnCalls[0].args).not.toContain('exec "$0" "$@"');
    });

    test.skipIf(process.platform === "win32")(
      "the shell's 127 (command not found) reaches the tab as its exit code",
      async () => {
        const manager = new SessionManager({
          loginShell: () => "/bin/zsh",
          getSessionLaunch: () => ({ ...launch, skipCommandInjection: true }),
        });
        const exits: unknown[] = [];
        manager.on("terminal:exit", (payload) => exits.push(payload));

        await manager.ensureSession(createState() as Parameters<typeof manager.ensureSession>[0], "workspace-a:shell");
        handles[0].kill(127);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(exits).toEqual([{ sessionId: "workspace-a:shell", exitCode: 127, intentional: false }]);
      },
    );

    test("viaLoginShell wraps a program, never a shell, and only in a POSIX login shell", () => {
      const program = { file: "codex", args: ["--no-daemon"] };
      expect(viaLoginShell(program, "/bin/zsh", "darwin")).toEqual({
        file: "/bin/zsh",
        args: ["-ilc", 'exec "$0" "$@"', "codex", "--no-daemon"],
      });
      expect(viaLoginShell(program, "/usr/bin/bash", "linux")?.file).toBe("/usr/bin/bash");
      expect(viaLoginShell({ file: "/opt/tools/agent", args: [] }, "/bin/sh", "linux")?.args.slice(2)).toEqual([
        "/opt/tools/agent",
      ]);
      // Not wrapped: Windows, a non-POSIX or relative login shell, a launch that is itself a shell.
      expect(viaLoginShell(program, "/bin/zsh", "win32")).toBeNull();
      expect(viaLoginShell(program, "/opt/homebrew/bin/fish", "darwin")).toBeNull();
      expect(viaLoginShell(program, "/usr/bin/nu", "linux")).toBeNull();
      expect(viaLoginShell(program, "zsh", "darwin")).toBeNull();
      for (const shell of ["bash", "/bin/zsh", "fish", "pwsh", "tmux-not-a-shell"]) {
        const wrapped = viaLoginShell({ file: shell, args: [] }, "/bin/zsh", "darwin");
        if (shell === "tmux-not-a-shell") expect(wrapped).not.toBeNull();
        else expect(wrapped).toBeNull();
      }
    });
  });

  test("falls back to $HOME when workspace cwd is missing on disk", async () => {
    const os = require("node:os") as typeof import("node:os");
    const manager = new SessionManager();
    const dataEvents: Array<{ sessionId: string; data: string }> = [];
    manager.on("terminal:data", (payload) => dataEvents.push(payload));

    // createState's cwd /home/user/workspace doesn't exist on the CI box —
    // SessionManager should swap it for os.homedir() and emit a banner so the
    // user knows their shell didn't open where they expected.
    manager.ensureSession(createState() as Parameters<typeof manager.ensureSession>[0], "workspace-a:shell");

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].options.cwd).toBe(os.homedir());
    // The warning banner is emitted via setTimeout — give it a tick to fire.
    await new Promise((r) => setTimeout(r, 250));
    const banner = dataEvents.find((e) => e.data.includes("does not exist"));
    expect(banner?.data).toContain("/home/user/workspace");
  });

  test("ignores resize errors after a pty has already exited", () => {
    const manager = new SessionManager();

    manager.ensureSession(createState() as Parameters<typeof manager.ensureSession>[0], "workspace-a:shell");
    handles[0].resize = vi.fn(() => {
      throw new Error("Cannot resize a pty that has already exited");
    });

    expect(() => manager.resizeSession("workspace-a:shell", 120, 40)).not.toThrow();
  });

  test("skips native resize when effective pty size is unchanged", () => {
    const manager = new SessionManager();

    manager.ensureSession(createState() as Parameters<typeof manager.ensureSession>[0], "workspace-a:shell");
    handles[0].resize = vi.fn();

    manager.resizeSession("workspace-a:shell", 120, 40);
    manager.resizeSession("workspace-a:shell", 120, 40);

    expect(handles[0].resize).toHaveBeenCalledTimes(1);
    expect(handles[0].resize).toHaveBeenCalledWith(120, 40);
  });

  test("injects shell integration env vars when enabled", () => {
    const manager = new SessionManager();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const state: any = createState();
    state.settings = { notifications: { shellIntegration: true } };
    // Use an explicit launch config with a recognized shell
    state.workspaces[0].panels[0].launch = { file: "pwsh.exe", args: ["-NoLogo"] };

    manager.ensureSession(state, "workspace-a:shell");

    const env = spawnCalls[0].options.env as Record<string, string>;
    expect(env.STRIDETERM_SHELL_INTEGRATION).toBe("1");
    expect(env.STRIDETERM_SHELL_INTEGRATION_SCRIPT).toMatch(/pwsh\.ps1$/);
  });

  test("skips shell integration env when disabled in settings", () => {
    const manager = new SessionManager();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const state: any = createState();
    state.settings = { notifications: { shellIntegration: false } };
    state.workspaces[0].panels[0].launch = { file: "pwsh.exe", args: ["-NoLogo"] };

    manager.ensureSession(state, "workspace-a:shell");

    const env = spawnCalls[0].options.env as Record<string, string>;
    expect(env.STRIDETERM_SHELL_INTEGRATION).toBeUndefined();
  });

  test("returns null and emits terminal data when pty spawn fails", async () => {
    const manager = new SessionManager();
    const terminalData: unknown[] = [];
    spawnError = new Error("bad cwd");
    manager.on("terminal:data", (payload) => terminalData.push(payload));

    const result = await manager.ensureSession(
      createState() as Parameters<typeof manager.ensureSession>[0],
      "workspace-a:shell",
    );

    expect(result).toBeNull();
    expect(manager.sessions.has("workspace-a:shell")).toBe(false);
    expect(terminalData).toHaveLength(1);
    expect(terminalData[0]).toMatchObject({
      sessionId: "workspace-a:shell",
      data: expect.stringContaining("bad cwd"),
    });
  });

  describe("tab command on an SSH tab", () => {
    function sshState(tabCommand: string, launchVia: string, hostCommand?: string) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const state: any = createState();
      state.workspaces[0].activePanelId = "ssh";
      state.workspaces[0].panels[0] = {
        id: "ssh",
        title: "SSH",
        command: tabCommand,
        startup: "default",
        launch: { kind: "ssh", sshHostId: "host-a" },
      };
      const sshManager = {
        credentialStore: {},
        getHost: vi.fn(() => ({
          id: "host-a",
          host: "example.test",
          advanced: { launchVia, ...(hostCommand ? { command: hostCommand } : {}) },
        })),
        createSession: vi.fn().mockResolvedValue(undefined),
      };
      return { state, sshManager };
    }

    test("ssh2 receives the tab command as startupCommand", async () => {
      const { state, sshManager } = sshState("  claude  ", "ssh2", "tmux attach");
      const manager = new SessionManager({ sshManager: sshManager as never });
      await manager.ensureSession(state, "workspace-a:ssh");
      expect(sshManager.createSession).toHaveBeenCalledWith(expect.objectContaining({ startupCommand: "claude" }));
    });

    test("ssh2 passes no startupCommand when the tab has none", async () => {
      const { state, sshManager } = sshState("", "ssh2", "tmux attach");
      const manager = new SessionManager({ sshManager: sshManager as never });
      await manager.ensureSession(state, "workspace-a:ssh");
      expect(sshManager.createSession.mock.calls[0][0]).not.toHaveProperty("startupCommand");
    });

    test("system-ssh asks for a terminal and the tab command wins over the host's", async () => {
      const { state, sshManager } = sshState("claude", "system-ssh", "tmux attach");
      const manager = new SessionManager({ sshManager: sshManager as never });
      await manager.ensureSession(state, "workspace-a:ssh");
      const args = spawnCalls[0].args;
      const dashDash = args.indexOf("--");
      expect(args.slice(dashDash)).toEqual(["--", "example.test", "claude"]);
      expect(args.indexOf("-t")).toBeGreaterThanOrEqual(0);
      expect(args.indexOf("-t")).toBeLessThan(dashDash);
      expect(args).not.toContain("tmux attach");
    });

    test("system-ssh falls back to the host's startup command, still with a terminal", async () => {
      const { state, sshManager } = sshState("", "system-ssh", "tmux attach");
      const manager = new SessionManager({ sshManager: sshManager as never });
      await manager.ensureSession(state, "workspace-a:ssh");
      const args = spawnCalls[0].args;
      expect(args.slice(args.indexOf("--"))).toEqual(["--", "example.test", "tmux attach"]);
      expect(args).toContain("-t");
    });

    test("system-ssh requests no terminal when there is no command", async () => {
      const { state, sshManager } = sshState("", "system-ssh");
      const manager = new SessionManager({ sshManager: sshManager as never });
      await manager.ensureSession(state, "workspace-a:ssh");
      const args = spawnCalls[0].args;
      expect(args).not.toContain("-t");
      expect(args.slice(args.indexOf("--"))).toEqual(["--", "example.test"]);
    });
  });

  describe("remote directory on an SSH tab", () => {
    function cwdState(launchVia: string, tabCommand: string, hostCommand?: string) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const state: any = createState();
      state.workspaces[0].activePanelId = "ssh";
      state.workspaces[0].panels[0] = {
        id: "ssh",
        title: "SSH",
        command: tabCommand,
        startup: "default",
        launch: { kind: "ssh", sshHostId: "host-a", remoteCwd: "~/my app" },
      };
      const sshManager = {
        credentialStore: {},
        getHost: vi.fn(() => ({
          id: "host-a",
          host: "example.test",
          advanced: { launchVia, ...(hostCommand ? { command: hostCommand } : {}) },
        })),
        createSession: vi.fn().mockResolvedValue(undefined),
      };
      return { state, sshManager };
    }

    test("ssh2 types the directory change before the tab command", async () => {
      const { state, sshManager } = cwdState("ssh2", "claude");
      const manager = new SessionManager({ sshManager: sshManager as never });
      await manager.ensureSession(state, "workspace-a:ssh");
      expect(sshManager.createSession.mock.calls[0][0].startupCommand).toBe("cd ~/'my app' && claude");
    });

    test("ssh2 changes directory before the host's own command when the tab has none", async () => {
      const { state, sshManager } = cwdState("ssh2", "", "tmux attach");
      const manager = new SessionManager({ sshManager: sshManager as never });
      await manager.ensureSession(state, "workspace-a:ssh");
      expect(sshManager.createSession.mock.calls[0][0].startupCommand).toBe("cd ~/'my app' && tmux attach");
    });

    test("system-ssh keeps an interactive shell in the directory when there is no command", async () => {
      const { state, sshManager } = cwdState("system-ssh", "");
      const manager = new SessionManager({ sshManager: sshManager as never });
      await manager.ensureSession(state, "workspace-a:ssh");
      const args = spawnCalls[0].args;
      expect(args.slice(args.indexOf("--"))).toEqual(["--", "example.test", `cd ~/'my app' && exec "$SHELL" -l`]);
      expect(args).toContain("-t");
    });
  });

  describe("terminal size of an SSH tab", () => {
    function sizeState(launchVia: string) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const state: any = createState();
      state.workspaces[0].activePanelId = "ssh";
      state.workspaces[0].panels[0] = {
        id: "ssh",
        title: "SSH",
        command: "claude",
        startup: "default",
        launch: { kind: "ssh", sshHostId: "host-a" },
      };
      const sshManager = {
        credentialStore: {},
        getHost: vi.fn(() => ({ id: "host-a", host: "example.test", advanced: { launchVia } })),
        createSession: vi.fn().mockResolvedValue(undefined),
        resize: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
      };
      return { state, sshManager };
    }

    test("system-ssh starts at the size the pane reported before it started", async () => {
      const { state, sshManager } = sizeState("system-ssh");
      const manager = new SessionManager({ sshManager: sshManager as never });
      manager.resizeSession("workspace-a:ssh", 210, 61, state);
      await manager.ensureSession(state, "workspace-a:ssh");
      expect(spawnCalls[0].options).toMatchObject({ cols: 210, rows: 61 });
      expect(manager.sessions.get("workspace-a:ssh")).toMatchObject({ cols: 210, rows: 61 });
    });

    test("Built-in SSH opens the shell at the pane's size, also when it was measured during the connect", async () => {
      const { state, sshManager } = sizeState("ssh2");
      const manager = new SessionManager({ sshManager: sshManager as never });
      manager.resizeSession("workspace-a:ssh", 180, 50, state);
      sshManager.createSession.mockImplementation(async () => {
        // The pane is measured again while the handshake or a password prompt is still pending.
        manager.resizeSession("workspace-a:ssh", 211, 62, state);
      });
      await manager.ensureSession(state, "workspace-a:ssh");

      expect(sshManager.createSession.mock.calls[0][0]).toMatchObject({ cols: 180, rows: 50 });
      expect(sshManager.resize).toHaveBeenCalledWith("workspace-a:ssh", 211, 62);
      expect(manager.sessions.get("workspace-a:ssh")).toMatchObject({ cols: 211, rows: 62 });
    });

    test("a reconnect keeps the size the tab already had", async () => {
      const { state, sshManager } = sizeState("ssh2");
      const manager = new SessionManager({ sshManager: sshManager as never });
      manager.resizeSession("workspace-a:ssh", 180, 50, state);
      await manager.ensureSession(state, "workspace-a:ssh");
      manager.resizeSession("workspace-a:ssh", 200, 55, state);
      // Another pane measured last must not win over this tab's own size.
      (manager as unknown as { lastReportedSize: { cols: number; rows: number } }).lastReportedSize = {
        cols: 90,
        rows: 20,
      };

      await manager.restartSession(() => state, "workspace-a:ssh");

      expect(sshManager.createSession.mock.calls[1][0]).toMatchObject({ cols: 200, rows: 55 });
    });
  });

  describe("one-time password sign-in on an SSH tab", () => {
    function keyHostState(launchVia: string) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const state: any = createState();
      state.workspaces[0].activePanelId = "ssh";
      state.workspaces[0].panels[0] = {
        id: "ssh",
        title: "SSH",
        command: "",
        startup: "default",
        launch: { kind: "ssh", sshHostId: "host-a" },
      };
      const host = {
        id: "host-a",
        host: "mac.test",
        auth: { methods: ["publickey", "agent"], keyRef: "key-1", agent: "auto", passwordRef: "pw-1" },
        advanced: { launchVia },
      };
      const sshManager = {
        credentialStore: { getSecret: vi.fn(() => null) },
        getHost: vi.fn(() => host),
        createSession: vi.fn().mockResolvedValue(undefined),
      };
      return { state, sshManager, host };
    }

    test("ssh2 overrides the auth with password methods for this connect only", async () => {
      const { state, sshManager, host } = keyHostState("ssh2");
      const manager = new SessionManager({ sshManager: sshManager as never });
      await manager.ensureSession(state, "workspace-a:ssh", { sshPasswordSignIn: true });
      const args = sshManager.createSession.mock.calls[0][0];
      expect(args.hostId).toBe("host-a");
      expect(args.authOverride.methods).toEqual(["password", "keyboard-interactive"]);
      expect(args.authOverride.keyRef).toBeUndefined();
      expect(args.authOverride.passwordRef).toBe("pw-1");
      expect(host.auth.methods).toEqual(["publickey", "agent"]);
    });

    test("ssh2 keeps the host's auth on a normal connect", async () => {
      const { state, sshManager } = keyHostState("ssh2");
      const manager = new SessionManager({ sshManager: sshManager as never });
      await manager.ensureSession(state, "workspace-a:ssh");
      expect(sshManager.createSession.mock.calls[0][0]).not.toHaveProperty("authOverride");
    });

    test("system-ssh turns off key sign-in and passes no managed key", async () => {
      const { state, sshManager } = keyHostState("system-ssh");
      const manager = new SessionManager({ sshManager: sshManager as never });
      await manager.ensureSession(state, "workspace-a:ssh", { sshPasswordSignIn: true });
      const args = spawnCalls[0].args;
      const dashDash = args.indexOf("--");
      const pubkey = args.indexOf("PubkeyAuthentication=no");
      expect(pubkey).toBeGreaterThan(0);
      expect(pubkey).toBeLessThan(dashDash);
      expect(args).toContain("PreferredAuthentications=keyboard-interactive,password");
      expect(args).not.toContain("-i");
      expect(sshManager.credentialStore.getSecret).not.toHaveBeenCalled();
    });

    test("system-ssh never reads a key ref that is not an SSH key", async () => {
      const { state, sshManager, host } = keyHostState("system-ssh");
      host.auth.keyRef = "cred:token";
      const manager = new SessionManager({ sshManager: sshManager as never });
      await manager.ensureSession(state, "workspace-a:ssh");
      expect(spawnCalls[0].args).not.toContain("-i");
      expect(sshManager.credentialStore.getSecret).not.toHaveBeenCalled();
    });

    test("restartSession forwards the option to the new connect", async () => {
      const { state, sshManager } = keyHostState("ssh2");
      const manager = new SessionManager({ sshManager: sshManager as never });
      await manager.restartSession(() => state, "workspace-a:ssh", { sshPasswordSignIn: true });
      expect(sshManager.createSession.mock.calls[0][0].authOverride.methods).toEqual([
        "password",
        "keyboard-interactive",
      ]);
    });
  });

  test("coalesces concurrent ssh session starts for the same session id", async () => {
    let resolveStart: (() => void) | undefined;
    const sshManager = {
      getHost: vi.fn(() => ({
        id: "host-a",
        host: "example.test",
        advanced: { launchVia: "ssh2" },
      })),
      createSession: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveStart = resolve;
          }),
      ),
    };
    const manager = new SessionManager({ sshManager: sshManager as never });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const state: any = createState();
    state.workspaces[0].activePanelId = "ssh";
    state.workspaces[0].panels[0] = {
      id: "ssh",
      title: "SSH",
      command: "ssh",
      startup: "default",
      launch: { kind: "ssh", sshHostId: "host-a" },
    };

    const first = manager.ensureSession(state, "workspace-a:ssh");
    const second = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();

    expect(sshManager.createSession).toHaveBeenCalledTimes(1);
    expect(resolveStart).toBeTypeOf("function");
    (resolveStart as () => void)();
    const [firstSession, secondSession] = await Promise.all([first, second]);

    expect(firstSession).toBe(secondSession);
    expect(manager.sessions.get("workspace-a:ssh")).toBe(firstSession);
  });

  function makeSshRaceSetup() {
    const settles: { resolve: () => void; reject: (_err: Error) => void }[] = [];
    const sshManager = {
      getHost: vi.fn(() => ({
        id: "host-a",
        host: "example.test",
        advanced: { launchVia: "ssh2" },
      })),
      createSession: vi.fn(
        () =>
          new Promise<void>((resolve, reject) => {
            settles.push({ resolve, reject });
          }),
      ),
      stop: vi.fn(() => Promise.resolve()),
    };
    const manager = new SessionManager({ sshManager: sshManager as never });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const state: any = createState();
    state.workspaces[0].activePanelId = "ssh";
    state.workspaces[0].panels[0] = {
      id: "ssh",
      title: "SSH",
      command: "ssh",
      startup: "default",
      launch: { kind: "ssh", sshHostId: "host-a" },
    };
    // getSettle returns the most-recent in-flight connect (backward compatible
    // with the single-connect tests); getSettles exposes all of them for the case
    // where two connects for the same id overlap (disconnect + fast reconnect).
    return {
      manager,
      sshManager,
      state,
      getSettle: () => settles[settles.length - 1],
      getSettles: () => settles,
    };
  }

  test("discards an SSH start that connects AFTER its workspace was removed", async () => {
    // Race: a slow SSH connect is in flight (not yet in `sessions`), the
    // workspace is deleted (removeWorkspaceSessions iterates `sessions`, so it
    // can't see the pending start), then the connect succeeds. Without the
    // cancellation tombstone the start would insert an orphan session for a
    // workspace that no longer exists.
    const { manager, sshManager, state, getSettle } = makeSshRaceSetup();
    const removed: unknown[] = [];
    manager.on("terminal:removed", (payload) => removed.push(payload));

    const startPromise = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();
    expect(sshManager.createSession).toHaveBeenCalledTimes(1);

    await manager.removeWorkspaceSessions("workspace-a");

    getSettle()!.resolve();
    const result = await startPromise;

    expect(result).toBeNull();
    expect(manager.sessions.has("workspace-a:ssh")).toBe(false);
    expect(manager.failedSpawns.has("workspace-a:ssh")).toBe(false);
    // The connection that slipped through was torn down, and its replay dropped.
    expect(sshManager.stop).toHaveBeenCalledWith("workspace-a:ssh");
    expect(removed).toContainEqual({ sessionId: "workspace-a:ssh" });
  });

  test("discards a FAILED SSH start whose panel was pruned mid-connect (no failedSpawns leak)", async () => {
    // Same race on the failure branch: syncWithState prunes the panel while the
    // connect is pending, then the connect fails. ensureSshSession's catch would
    // re-add the id to failedSpawns (plus its error replay) AFTER the prune — a
    // resurrected orphan. The tombstone makes the late failure drop it again.
    const { manager, state, getSettle } = makeSshRaceSetup();
    const removed: unknown[] = [];
    manager.on("terminal:removed", (payload) => removed.push(payload));

    const startPromise = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();

    manager.syncWithState({
      activeWorkspaceId: "workspace-a",
      workspaces: [{ id: "workspace-a", panels: [] }],
    } as never);
    expect(removed).toEqual([]); // nothing known to cleanup yet — the start is still pending

    getSettle()!.reject(new Error("connection refused"));
    const result = await startPromise;

    expect(result).toBeNull();
    expect(manager.failedSpawns.has("workspace-a:ssh")).toBe(false);
    expect(removed).toContainEqual({ sessionId: "workspace-a:ssh" });
  });

  test("a normal SSH start after an unrelated prune is NOT discarded", async () => {
    // Guard against over-eager tombstoning: syncWithState pruning a DIFFERENT
    // panel must not cancel this workspace's in-flight start.
    const { manager, state, getSettle } = makeSshRaceSetup();

    const startPromise = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();

    // Prune keeps workspace-a:ssh valid — only an unrelated id is gone.
    manager.syncWithState(state);

    getSettle()!.resolve();
    const result = await startPromise;

    expect(result).not.toBeNull();
    expect(manager.sessions.get("workspace-a:ssh")).toBe(result);
  });

  test("Disconnect SSH during a pending connect keeps the panel subscribed for reconnect", async () => {
    // closeSession → removeSession while the connect is still in flight must
    // tear the session down WITHOUT emitting terminal:removed: the panel stays
    // visible, so terminal:removed would unsubscribe the id on the remote server
    // and freeze a later reconnect (subscription IDs don't change, so the client
    // never re-subscribes). A fresh start of the same id must still stream.
    const { manager, sshManager, state, getSettle } = makeSshRaceSetup();
    const removed: unknown[] = [];
    manager.on("terminal:removed", (payload) => removed.push(payload));

    // 1. Connect in flight.
    const first = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();

    // 2. User disconnects (panel stays) while still connecting.
    manager.removeSession("workspace-a:ssh");

    // 3. The connect resolves after the disconnect → the session is discarded.
    getSettle()!.resolve();
    expect(await first).toBeNull();
    expect(manager.sessions.has("workspace-a:ssh")).toBe(false);
    expect(sshManager.stop).toHaveBeenCalledWith("workspace-a:ssh");
    // Crucially: NO terminal:removed — the id stays subscribed on the server.
    expect(removed).toEqual([]);

    // 4. Reconnect: a fresh start of the same id is not discarded and streams.
    const second = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();
    getSettle()!.resolve();
    const session = await second;

    expect(session).not.toBeNull();
    expect(manager.sessions.get("workspace-a:ssh")).toBe(session);
    // The successful reconnect clears the orphan-replay marker left by the discard.
    expect(manager.failedSpawns.has("workspace-a:ssh")).toBe(false);
  });

  test("Reconnect during a disconnected pending connect CHAINS a fresh connect (no concurrency)", async () => {
    // Variant A + serialization: Disconnect aborts the in-flight connect but keeps
    // it tracked in startingSessions. A reconnect that races the still-pending
    // connect must NOT coalesce into the dying one AND must NOT spawn a second
    // concurrent connect — for system-ssh / WSL a duplicate PTY would be orphaned
    // and a late-succeeding stale start could overwrite the live session. Instead
    // it chains a FRESH connect that begins only after the aborted one is discarded.
    const { manager, sshManager, state, getSettles } = makeSshRaceSetup();
    const removed: unknown[] = [];
    manager.on("terminal:removed", (payload) => removed.push(payload));

    // 1. Connect in flight.
    const first = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();
    expect(sshManager.createSession).toHaveBeenCalledTimes(1);

    // 2. Disconnect while still connecting → aborts, but keeps the start tracked.
    manager.removeSession("workspace-a:ssh");
    expect(sshManager.stop).toHaveBeenCalledWith("workspace-a:ssh");

    // 3. Reconnect BEFORE the original settles → chained, NOT a second concurrent
    //    connect. No new createSession runs yet.
    const second = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();
    expect(sshManager.createSession).toHaveBeenCalledTimes(1);

    // 4. The aborted connect settles (even a SUCCESS) → discarded, panel stays
    //    subscribed (disconnected, not removed). Only THEN does the chained fresh
    //    connect begin — proving the two never ran concurrently.
    getSettles()[0]!.resolve();
    expect(await first).toBeNull();
    expect(removed).toEqual([]);
    expect(manager.sessions.has("workspace-a:ssh")).toBe(false);
    for (let i = 0; i < 10 && getSettles().length < 2; i++) await Promise.resolve();
    expect(sshManager.createSession).toHaveBeenCalledTimes(2);

    // 5. The fresh reconnect settles → it owns the session and streams.
    getSettles()[1]!.resolve();
    const session = await second;
    expect(session).not.toBeNull();
    expect(manager.sessions.get("workspace-a:ssh")).toBe(session);
    // The discarded start's orphan-replay marker is cleared by the successful reconnect.
    expect(manager.failedSpawns.has("workspace-a:ssh")).toBe(false);
  });

  test("a queued reconnect is discarded when a shutdown lands mid-chain (finding 2)", async () => {
    // Interleaves the two scenarios the prior tests cover separately: Disconnect
    // aborts start A and a reconnect chains start B behind it, THEN a shutdown
    // (stopAll) lands while A is still settling. When A finally resolves it is
    // discarded — and must NOT consume the "removed" intent recorded against B.
    // The old shared per-id tombstone was deleted by A's discard, so B saw no
    // reason and spawned a fresh session AFTER shutdown. With a per-generation
    // record, B keeps its own "removed" reason and correctly bails.
    const { manager, sshManager, state, getSettles } = makeSshRaceSetup();

    // 1. Connect A in flight.
    const first = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();
    expect(sshManager.createSession).toHaveBeenCalledTimes(1);

    // 2. Disconnect aborts A but keeps it tracked.
    manager.removeSession("workspace-a:ssh");

    // 3. Reconnect BEFORE A settles → chained start B (no new connect yet).
    const second = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();
    expect(sshManager.createSession).toHaveBeenCalledTimes(1);

    // 4. Shutdown while A is still settling and B is queued → tombstones the
    //    CURRENT generation (B) as "removed".
    manager.stopAll();

    // 5. A resolves late → discarded. B must honor its OWN "removed" reason and
    //    bail without opening a second connect after shutdown.
    getSettles()[0]!.resolve();
    expect(await first).toBeNull();
    expect(await second).toBeNull();
    expect(sshManager.createSession).toHaveBeenCalledTimes(1);
    expect(manager.sessions.has("workspace-a:ssh")).toBe(false);
    expect(manager.startingSessions.has("workspace-a:ssh")).toBe(false);
  });

  test("a second Disconnect on a QUEUED reconnect cancels it (finding 1)", async () => {
    // Connect A → Disconnect (aborts A, keeps it tracked) → Reconnect chains B
    // behind A → a SECOND Disconnect lands on the queued B. When A finally
    // settles, B must honor the second Disconnect and bail instead of opening a
    // fresh connect the user just asked to tear down. The old continuation
    // treated "disconnected" as "this IS the reconnect, start fresh", so B ran
    // anyway; it must bail on ANY non-null reason, not only "removed".
    const { manager, sshManager, state, getSettles } = makeSshRaceSetup();
    const removed: unknown[] = [];
    manager.on("terminal:removed", (payload) => removed.push(payload));

    // 1. Connect A in flight.
    const first = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();
    expect(sshManager.createSession).toHaveBeenCalledTimes(1);

    // 2. Disconnect aborts A but keeps it tracked.
    manager.removeSession("workspace-a:ssh");

    // 3. Reconnect BEFORE A settles → chained start B (no new connect yet).
    const second = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();
    expect(sshManager.createSession).toHaveBeenCalledTimes(1);

    // 4. A SECOND Disconnect lands on the queued B.
    manager.removeSession("workspace-a:ssh");

    // 5. A resolves late → discarded. B must honor the second Disconnect and bail
    //    without opening a fresh connect, and drop the record entirely.
    getSettles()[0]!.resolve();
    expect(await first).toBeNull();
    expect(await second).toBeNull();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(sshManager.createSession).toHaveBeenCalledTimes(1);
    expect(manager.sessions.has("workspace-a:ssh")).toBe(false);
    expect(manager.startingSessions.has("workspace-a:ssh")).toBe(false);
    // Disconnect, not removal → the panel stays, so no terminal:removed fires.
    expect(removed).toEqual([]);
  });

  test("restartSession during an in-flight SSH connect aborts it and starts fresh (finding 3)", async () => {
    // A Restart issued while the connect is still parked (handshake / password /
    // MFA / host-key prompt) has no live session to stop, so the old code just
    // coalesced ensureSession into the SAME pending connect — a silent no-op. The
    // restart must abort the in-flight connect and serialize a fresh one.
    const { manager, sshManager, state, getSettles } = makeSshRaceSetup();

    // 1. Connect in flight (parked, not yet in `sessions`).
    const first = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();
    expect(sshManager.createSession).toHaveBeenCalledTimes(1);

    // 2. Restart while still connecting → aborts the in-flight connect.
    const restarted = manager.restartSession(() => state, "workspace-a:ssh");
    expect(sshManager.stop).toHaveBeenCalledWith("workspace-a:ssh");

    // 3. The aborted connect settles → a FRESH connect begins (proving the
    //    restart was not a no-op).
    getSettles()[0]!.resolve();
    expect(await first).toBeNull();
    for (let i = 0; i < 10 && getSettles().length < 2; i++) await Promise.resolve();
    expect(sshManager.createSession).toHaveBeenCalledTimes(2);

    // 4. The fresh connect owns the session.
    getSettles()[1]!.resolve();
    const session = await restarted;
    expect(session).not.toBeNull();
    expect(manager.sessions.get("workspace-a:ssh")).toBe(session);
  });

  test("a stale Disconnect must not downgrade a 'removed' cancellation to 'disconnected'", async () => {
    // Multi-client race: syncWithState prunes the panel (tombstone "removed" →
    // the late connect emits terminal:removed so the runtime drops the replay
    // AND the remote server unsubscribes the gone id). A stale Disconnect for the
    // same in-flight start must NOT degrade that to "disconnected", or the late
    // connect would keep the id subscribed and leak an orphan replay for a pane
    // that no longer exists. The invariant is removed > disconnected.
    const { manager, sshManager, state, getSettle } = makeSshRaceSetup();
    const removed: unknown[] = [];
    manager.on("terminal:removed", (payload) => removed.push(payload));

    const startPromise = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();

    // Panel pruned from state → "removed".
    manager.syncWithState({
      activeWorkspaceId: "workspace-a",
      workspaces: [{ id: "workspace-a", panels: [] }],
    } as never);
    // Stale Disconnect racing the prune must leave "removed" intact.
    manager.removeSession("workspace-a:ssh");

    getSettle()!.resolve();
    const result = await startPromise;

    expect(result).toBeNull();
    expect(sshManager.stop).toHaveBeenCalledWith("workspace-a:ssh");
    // "removed" survived → terminal:removed fired, replay + subscription dropped,
    // and no orphan failed-spawn marker is left behind (that is the "disconnected"
    // path's behavior, which must NOT run here).
    expect(removed).toContainEqual({ sessionId: "workspace-a:ssh" });
    expect(manager.failedSpawns.has("workspace-a:ssh")).toBe(false);
  });

  test("removing a workspace cancels a still-connecting SSH start", async () => {
    // A connect parked on a prompt / handshake never settles on its own, so the
    // "removed" tombstone (which is only consulted on resolve) never fires.
    // Removing the workspace must ACTIVELY cancel it, or the hung connect and
    // its prompt leak past the deletion.
    const { manager, sshManager, state, getSettle } = makeSshRaceSetup();

    const start = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();
    expect(sshManager.createSession).toHaveBeenCalledTimes(1);

    await manager.removeWorkspaceSessions("workspace-a");

    // Cancelled at removal time — before the connect ever settled.
    expect(sshManager.stop).toHaveBeenCalledWith("workspace-a:ssh");

    // Let the mock connect resolve so no promise dangles; it is discarded.
    getSettle()!.resolve();
    expect(await start).toBeNull();
  });

  test("pruning a panel via syncWithState cancels a still-connecting SSH start", async () => {
    const { manager, sshManager, state, getSettle } = makeSshRaceSetup();

    const start = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();

    manager.syncWithState({
      activeWorkspaceId: "workspace-a",
      workspaces: [{ id: "workspace-a", panels: [] }],
    } as never);

    // Same as workspace removal: the prune actively cancels the hung connect.
    expect(sshManager.stop).toHaveBeenCalledWith("workspace-a:ssh");

    getSettle()!.resolve();
    expect(await start).toBeNull();
  });

  test("stopAll cancels a still-connecting SSH start (shutdown mid-connect)", async () => {
    // At shutdown a connect may still be in flight (parked on a prompt / handshake).
    // It lives in startingSessions, not `sessions`, so the live-session loop misses
    // it — stopAll must ACTIVELY cancel it, or the unfinished socket survives
    // shutdown and holds the Node process open (or emits a late event).
    const { manager, sshManager, state, getSettle } = makeSshRaceSetup();
    const removed: unknown[] = [];
    manager.on("terminal:removed", (payload) => removed.push(payload));

    const start = manager.ensureSession(state, "workspace-a:ssh");
    await Promise.resolve();
    expect(sshManager.createSession).toHaveBeenCalledTimes(1);

    manager.stopAll();

    // Cancelled at shutdown — before the connect ever settled.
    expect(sshManager.stop).toHaveBeenCalledWith("workspace-a:ssh");

    // A late resolve is discarded (tombstoned "removed"), not re-inserted into the
    // cleared session map.
    getSettle()!.resolve();
    expect(await start).toBeNull();
    expect(manager.sessions.has("workspace-a:ssh")).toBe(false);
    expect(removed).toContainEqual({ sessionId: "workspace-a:ssh" });
  });

  function makeSshExitSetup() {
    let capturedOnExit: ((_e: { exitCode: number }) => void) | undefined;
    const sshManager = {
      getHost: vi.fn(() => ({
        id: "host-a",
        host: "example.test",
        advanced: { launchVia: "ssh2" },
      })),
      createSession: vi.fn((args: { onExit: (_e: { exitCode: number }) => void }) => {
        capturedOnExit = args.onExit;
        return Promise.resolve();
      }),
      // Mirror the real SshManager: stopping a live connection fires its onExit
      // (via the ssh2 stream/client close events).
      stop: vi.fn(() => {
        capturedOnExit?.({ exitCode: 0 });
        return Promise.resolve();
      }),
    };
    const manager = new SessionManager({ sshManager: sshManager as never });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const state: any = createState();
    state.workspaces[0].activePanelId = "ssh";
    state.workspaces[0].panels[0] = {
      id: "ssh",
      title: "SSH",
      command: "ssh",
      startup: "default",
      launch: { kind: "ssh", sshHostId: "host-a" },
    };
    return { manager, sshManager, state, getOnExit: () => capturedOnExit };
  }

  test("an intentional SSH teardown reports intentional:true (no unexpected-exit noise)", async () => {
    // A pure ssh2 session has no PTY handle and is torn down via
    // sshManager.stop(), which fires its onExit. Unlike the PTY path there is no
    // suppressNextExit arming, so without marking the session the exit would be
    // reported intentional:false — the runtime would then fold a spurious
    // "[process exited]" into the replay and could raise an unexpected-exit
    // alert for a user-driven disconnect.
    const { manager, sshManager, state } = makeSshExitSetup();
    const exits: unknown[] = [];
    manager.on("terminal:exit", (payload) => exits.push(payload));

    const session = await manager.ensureSession(state, "workspace-a:ssh");
    expect(session).not.toBeNull();

    manager.removeSession("workspace-a:ssh");

    expect(sshManager.stop).toHaveBeenCalledWith("workspace-a:ssh");
    expect(exits).toEqual([{ sessionId: "workspace-a:ssh", exitCode: 0, intentional: true }]);
  });

  test("an unmarked SSH exit (server dropped the connection) stays intentional:false", async () => {
    // Guard the other direction: an exit that arrives WITHOUT an intentional
    // teardown (the remote side closed the connection) must still be reported as
    // unexpected so the runtime keeps the replay and can alert.
    const { manager, state, getOnExit } = makeSshExitSetup();
    const exits: unknown[] = [];
    manager.on("terminal:exit", (payload) => exits.push(payload));

    await manager.ensureSession(state, "workspace-a:ssh");
    getOnExit()!({ exitCode: 1 });

    expect(exits).toEqual([{ sessionId: "workspace-a:ssh", exitCode: 1, intentional: false }]);
  });
});

describe("shellIntegrationEnv", () => {
  test("returns PROMPT_COMMAND for bash", () => {
    const env = shellIntegrationEnv("/bin/bash", true);
    expect(env.STRIDETERM_SHELL_INTEGRATION).toBe("1");
    expect(env.BASH_ENV).toMatch(/bash\.sh$/);
    expect(env.PROMPT_COMMAND).toMatch(/source/);
  });

  test("returns integration script path for zsh", () => {
    const env = shellIntegrationEnv("/usr/bin/zsh", true);
    expect(env.STRIDETERM_SHELL_INTEGRATION).toBe("1");
    expect(env.STRIDETERM_SHELL_INTEGRATION_SCRIPT).toMatch(/zsh\.sh$/);
  });

  test("returns integration script path for pwsh", () => {
    const env = shellIntegrationEnv("pwsh.exe", true);
    expect(env.STRIDETERM_SHELL_INTEGRATION).toBe("1");
    expect(env.STRIDETERM_SHELL_INTEGRATION_SCRIPT).toMatch(/pwsh\.ps1$/);
  });

  test("returns empty object when disabled", () => {
    const env = shellIntegrationEnv("/bin/bash", false);
    expect(env).toEqual({});
  });

  test("returns empty object for unrecognized shells", () => {
    const env = shellIntegrationEnv("/usr/bin/fish", true);
    expect(env).toEqual({});
  });
});
