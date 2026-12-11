import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxHostCommand } from "../../shared/sandbox.js";
import type { AppState } from "../../shared/types/state.js";
import type { GatewaySession, HostExecFrame, HostExecSink } from "./gateway.js";
import { createHostCommandRunner, hostCommandEnv, resolveHostProgram } from "./host-commands.js";

const logged = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("../logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logger.js")>();
  const record = (_message: string, meta?: Record<string, unknown>) => void logged.push(meta ?? {});
  return { ...actual, getLogger: () => ({ debug: record, info: record, warn: record, error: record }) };
});

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  pid = 4242;
  written: Buffer[] = [];
  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer) => this.written.push(chunk));
  }
  finish(code: number | null, signal: NodeJS.Signals | null = null) {
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }
}

function makeSink() {
  const frames: HostExecFrame[] = [];
  const drain: Array<() => void> = [];
  let accept = true;
  const sink: HostExecSink = {
    write: (frame) => {
      frames.push(frame);
      return accept;
    },
    onDrain: (callback) => {
      drain.push(callback);
    },
  };
  return {
    sink,
    frames,
    drain,
    setAccept: (value: boolean) => {
      accept = value;
    },
  };
}

const decode = (frames: HostExecFrame[], key: "o" | "e") =>
  frames
    .filter((frame): frame is Extract<HostExecFrame, { o: string }> & Record<string, string> => key in frame)
    .map((frame) => Buffer.from(frame[key], "base64").toString())
    .join("");

describe("host command runner", () => {
  let root: string;
  let child: FakeChild;
  let spawnCalls: Array<{ file: string; args: string[]; options: SpawnOptions }>;
  let killed: number;
  let commands: SandboxHostCommand[];
  let isolated: boolean;
  const session: GatewaySession = { sessionId: "s1", profileId: "default", workspaceId: "w1", brokers: {} };

  const state = (): AppState =>
    ({
      workspaces: [
        { id: "w1", profileId: "default", cwd: root, sandboxEnabled: isolated, sandboxHostCommands: commands },
      ],
    }) as unknown as AppState;

  const runner = (extra: Partial<Parameters<typeof createHostCommandRunner>[0]> = {}) =>
    createHostCommandRunner({
      getState: state,
      platform: process.platform === "win32" ? "linux" : process.platform,
      env: () => ({ PATH: "/usr/bin", HOME: "/home/me", STRIDETERM_SESSION_ID: "x", STRIDETERM_NOTIFY_URL: "y" }),
      isExecutable: (file) => file === "/usr/bin/admin" || file === "/opt/admin",
      spawnImpl: (file, args, options) => {
        spawnCalls.push({ file, args, options });
        return child as unknown as ChildProcess;
      },
      killTree: () => {
        killed += 1;
        child.finish(null, "SIGKILL");
      },
      limits: { closeGraceMs: 20 },
      ...extra,
    });

  const body = (over: Record<string, unknown> = {}) => ({ name: "admin", args: ["get"], cwd: root, ...over });

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hostcmd-")));
    mkdirSync(path.join(root, "sub"));
    child = new FakeChild();
    spawnCalls = [];
    killed = 0;
    isolated = true;
    commands = [
      { name: "admin", program: "admin", fixedArgs: ["--profile", "x"], blockedArgs: ["secret", "config show"] },
    ];
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function refused(request: unknown, runnerInstance = runner()) {
    const out = makeSink();
    const before = spawnCalls.length;
    const result = await runnerInstance.run(session, request, new AbortController().signal, out.sink);
    expect(result.outcome).toBe("refused");
    expect(spawnCalls).toHaveLength(before);
    return (out.frames[0] as { error: string }).error;
  }

  it("refuses an unknown command", async () => {
    expect(await refused(body({ name: "other" }))).toMatch(/not a host command/u);
  });

  it("refuses when the workspace is not isolated, or is gone", async () => {
    isolated = false;
    expect(await refused(body())).toMatch(/not isolated/u);
    isolated = true;
    expect(await refused(body(), runner({ getState: () => ({ workspaces: [] }) as unknown as AppState }))).toMatch(
      /no longer exists/u,
    );
  });

  it("refuses another profile's session", async () => {
    const out = makeSink();
    const result = await runner().run(
      { ...session, profileId: "other" },
      body(),
      new AbortController().signal,
      out.sink,
    );
    expect(result.outcome).toBe("refused");
  });

  it("refuses blocked arguments anywhere in the list, naming the sequence", async () => {
    expect(await refused(body({ args: ["secret"] }))).toMatch(/"secret"/u);
    expect(await refused(body({ args: ["x", "config", "show"] }))).toMatch(/"config show"/u);
  });

  it("refuses a huge name with a fixed message, and never logs it", async () => {
    logged.length = 0;
    const reason = await refused(body({ name: "x".repeat(1024 * 1024) }));
    expect(reason.length).toBeLessThan(100);
    expect(reason).not.toContain("xxxx");
    const warning = logged.find((entry) => "reason" in entry);
    expect(String(warning?.reason).length).toBeLessThan(100);
    expect(JSON.stringify(logged).length).toBeLessThan(2000);
    // Not even a short name that is not a valid one is echoed.
    expect(await refused(body({ name: "a b" }))).not.toContain("a b");
  });

  it("refuses an interpreter whose script is relative or is not an existing file", async () => {
    commands = [{ name: "admin", program: "/opt/admin", fixedArgs: ["/opt/nope.js"], blockedArgs: [] }];
    // `/opt/admin` is not an interpreter: no script check.
    const plain = runner();
    const pendingPlain = plain.run(session, body(), new AbortController().signal, makeSink().sink);
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    child.finish(0);
    await pendingPlain;
    spawnCalls = [];
    commands = [{ name: "admin", program: "node", fixedArgs: ["/does/not/exist.js"], blockedArgs: [] }];
    const interpreter = (extra: Partial<Parameters<typeof createHostCommandRunner>[0]> = {}) =>
      runner({ isExecutable: (file) => file === "/usr/bin/node", ...extra });
    expect(await refused(body(), interpreter())).toMatch(/does not exist/u);
    commands = [{ name: "admin", program: "node", fixedArgs: ["tool.js"], blockedArgs: [] }];
    expect(await refused(body(), interpreter({ isFile: () => true }))).toMatch(/absolute path/u);
    commands = [{ name: "admin", program: "node", fixedArgs: ["/opt/tool.js"], blockedArgs: [] }];
    const out = makeSink();
    const pending = interpreter({ isFile: (file) => file === "/opt/tool.js" }).run(
      session,
      body(),
      new AbortController().signal,
      out.sink,
    );
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    expect(spawnCalls[0].args).toEqual(["/opt/tool.js", "get"]);
    child.finish(0);
    await pending;
  });

  it("matches blocked sequences across the fixed and the agent's arguments", async () => {
    commands = [{ name: "admin", program: "admin", fixedArgs: ["--profile"], blockedArgs: ["--profile prod"] }];
    expect(await refused(body({ args: ["prod"] }))).toMatch(/--profile prod/u);
    // A blocked entry entirely inside the fixed arguments would refuse every run: the stored entry is refused.
    commands = [{ name: "admin", program: "admin", fixedArgs: ["--profile", "x"], blockedArgs: ["--profile x"] }];
    expect(await refused(body())).toMatch(/every run/u);
  });

  it("kills the tree when a run ends normally, so background processes do not outlive it", async () => {
    const out = makeSink();
    const pending = runner().run(session, body(), new AbortController().signal, out.sink);
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    child.finish(0);
    expect((await pending).outcome).toBe("exited");
    expect(killed).toBe(1);
    expect(out.frames.at(-1)).toEqual({ exit: 0 });
  });

  it("does not report the exit while output is still held back for a slow client, and sends it once drained", async () => {
    const out = makeSink();
    out.setAccept(false);
    let settledResult: string | null = null;
    const pending = runner().run(session, body(), new AbortController().signal, out.sink);
    void pending.then((result) => (settledResult = result.outcome));
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    child.stdout.write("buffered");
    await vi.waitFor(() => expect(out.drain).toHaveLength(1));
    child.emit("exit", 0, null);
    // Several grace periods (20 ms) pass with the output still paused.
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(settledResult).toBeNull();
    expect(out.frames.some((frame) => "exit" in frame)).toBe(false);
    out.setAccept(true);
    out.drain[0]();
    child.finish(0);
    expect((await pending).outcome).toBe("exited");
    expect(out.frames.at(-1)).toEqual({ exit: 0 });
  });

  it("reports a failure, never a clean exit, when a paused run is cut by the runtime limit", async () => {
    const out = makeSink();
    out.setAccept(false);
    const pending = runner({ limits: { closeGraceMs: 20, maxRuntimeMs: 100 } }).run(
      session,
      body(),
      new AbortController().signal,
      out.sink,
    );
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    child.stdout.write("buffered");
    await vi.waitFor(() => expect(out.drain).toHaveLength(1));
    child.emit("exit", 0, null);
    const result = await pending;
    expect(result.outcome).toBe("failed");
    expect(out.frames.some((frame) => "exit" in frame)).toBe(false);
    expect((out.frames.at(-1) as { error: string }).error).toMatch(/longer than/u);
  });

  it("refuses malformed requests", async () => {
    for (const bad of [
      null,
      [],
      body({ name: 5 }),
      body({ args: "x" }),
      body({ args: [1] }),
      body({ args: ["a\0b"] }),
      body({ args: Array(1001).fill("a") }),
      body({ cwd: "" }),
      body({ stdin: "***" }),
    ]) {
      await refused(bad);
    }
  });

  it("refuses a folder outside the workspace, a missing one, a relative one and a symlink that leaves it", async () => {
    const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hostcmd-out-")));
    try {
      symlinkSync(outside, path.join(root, "escape"));
      expect(await refused(body({ cwd: outside }))).toMatch(/not inside/u);
      expect(await refused(body({ cwd: path.join(root, "escape") }))).toMatch(/not inside/u);
      expect(await refused(body({ cwd: `${root}/../${path.basename(outside)}` }))).toMatch(/not inside/u);
      expect(await refused(body({ cwd: path.join(root, "missing") }))).toMatch(/does not exist/u);
      expect(await refused(body({ cwd: "sub" }))).toMatch(/not inside/u);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses when the program is not found", async () => {
    commands = [{ ...commands[0], program: "missing-tool" }];
    expect(await refused(body())).toMatch(/not found/u);
  });

  it("re-validates the stored entry: an interpreter without a script is refused", async () => {
    commands = [{ name: "admin", program: "/usr/bin/node", fixedArgs: [], blockedArgs: [] }];
    expect(await refused(body())).toMatch(/script/u);
  });

  it("spawns without a shell, fixed arguments first, in the host folder, with the host environment minus strIDEterm's", async () => {
    const out = makeSink();
    const pending = runner().run(
      session,
      body({
        cwd: path.join(root, "sub"),
        args: ["get", "x"],
        env: { STOLEN: "1" },
        extra: true,
        stdin: Buffer.from("in").toString("base64"),
      }),
      new AbortController().signal,
      out.sink,
    );
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    const [call] = spawnCalls;
    expect(call.file).toBe("/usr/bin/admin");
    expect(call.args).toEqual(["--profile", "x", "get", "x"]);
    expect(call.options.shell).toBe(false);
    expect(call.options.cwd).toBe(path.join(root, "sub"));
    expect(call.options.windowsHide).toBe(true);
    expect(call.options.env).toEqual({ PATH: "/usr/bin", HOME: "/home/me" });
    expect(Buffer.concat(child.written).toString()).toBe("in");
    child.finish(0);
    expect((await pending).outcome).toBe("exited");
  });

  it("frames output and the exit code", async () => {
    const out = makeSink();
    const pending = runner().run(session, body(), new AbortController().signal, out.sink);
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    child.stdout.write("hello ");
    child.stdout.write("world");
    child.stderr.write("oops");
    await vi.waitFor(() => expect(decode(out.frames, "o")).toBe("hello world"));
    child.finish(3);
    const result = await pending;
    expect(decode(out.frames, "e")).toBe("oops");
    expect(out.frames.at(-1)).toEqual({ exit: 3 });
    expect(result).toMatchObject({ outcome: "exited", exitCode: 3, bytes: 15 });
  });

  it("reports a signal", async () => {
    const out = makeSink();
    const pending = runner().run(session, body(), new AbortController().signal, out.sink);
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    child.finish(null, "SIGSEGV");
    await pending;
    expect(out.frames.at(-1)).toEqual({ exit: null, signal: "SIGSEGV" });
  });

  it("pauses the child while the client is slow and resumes on drain", async () => {
    const out = makeSink();
    out.setAccept(false);
    const pending = runner().run(session, body(), new AbortController().signal, out.sink);
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    child.stdout.write("a");
    await vi.waitFor(() => expect(out.drain).toHaveLength(1));
    expect(child.stdout.isPaused()).toBe(true);
    out.setAccept(true);
    out.drain[0]();
    expect(child.stdout.isPaused()).toBe(false);
    child.finish(0);
    await pending;
  });

  it("stops a command that runs too long, with an error frame", async () => {
    const out = makeSink();
    const result = await runner({ limits: { closeGraceMs: 20, maxRuntimeMs: 30 } }).run(
      session,
      body(),
      new AbortController().signal,
      out.sink,
    );
    expect(killed).toBe(1);
    expect(result.outcome).toBe("failed");
    expect((out.frames.at(-1) as { error: string }).error).toMatch(/longer than/u);
  });

  it("stops a command that prints too much", async () => {
    const out = makeSink();
    const pending = runner({ limits: { closeGraceMs: 20, maxOutputBytes: 10 } }).run(
      session,
      body(),
      new AbortController().signal,
      out.sink,
    );
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    child.stdout.write("0123456789ab");
    const result = await pending;
    expect(killed).toBe(1);
    expect(result.outcome).toBe("failed");
    expect(decode(out.frames, "o")).toBe("");
    expect((out.frames.at(-1) as { error: string }).error).toMatch(/printed more than/u);
  });

  it("kills the process tree when the client goes away", async () => {
    const out = makeSink();
    const abort = new AbortController();
    const pending = runner().run(session, body(), abort.signal, out.sink);
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    abort.abort();
    expect((await pending).outcome).toBe("failed");
    expect(killed).toBe(1);
  });

  it("kills a session's commands when it is released, and only that session's", async () => {
    const r = runner();
    const mine = makeSink();
    const pending = r.run(session, body(), new AbortController().signal, mine.sink);
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    expect(r.activeCount("s1")).toBe(1);
    r.release("other");
    expect(killed).toBe(0);
    r.release("s1");
    expect((await pending).outcome).toBe("failed");
    expect(killed).toBe(1);
    expect(r.activeCount("s1")).toBe(0);
  });

  it("kills everything on shutdown", async () => {
    const r = runner();
    const pending = r.run(session, body(), new AbortController().signal, makeSink().sink);
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    r.shutdown();
    await pending;
    expect(killed).toBe(1);
  });

  it("allows at most four commands at once per session", async () => {
    const children: FakeChild[] = [];
    const r = runner({
      spawnImpl: (file, args, options) => {
        spawnCalls.push({ file, args, options });
        const next = new FakeChild();
        children.push(next);
        return next as unknown as ChildProcess;
      },
    });
    const pending = Array.from({ length: 4 }, () =>
      r.run(session, body(), new AbortController().signal, makeSink().sink),
    );
    await vi.waitFor(() => expect(children).toHaveLength(4));
    expect(await refused(body(), r)).toMatch(/At most 4/u);
    children.forEach((item) => item.finish(0));
    await Promise.all(pending);
  });

  it("reports a program that cannot start without naming paths", async () => {
    const out = makeSink();
    const pending = runner().run(session, body(), new AbortController().signal, out.sink);
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    child.emit("error", Object.assign(new Error("spawn /usr/bin/admin ENOENT"), { code: "ENOENT" }));
    expect((await pending).outcome).toBe("failed");
    expect(out.frames).toEqual([{ error: "The program could not be started." }]);
  });

  it("maps a WSL folder to Windows and checks it against the roots (Windows)", async () => {
    commands = [{ name: "admin", program: "C:\\tools\\admin.exe", fixedArgs: [], blockedArgs: [] }];
    const winState = (): AppState =>
      ({
        workspaces: [
          {
            id: "w1",
            profileId: "default",
            cwd: "\\\\wsl.localhost\\Ubuntu\\home\\me\\proj",
            sandboxEnabled: true,
            sandboxHostCommands: commands,
          },
        ],
      }) as unknown as AppState;
    const win = runner({
      platform: "win32",
      getState: winState,
      env: () => ({ Path: "C:\\Windows", STRIDETERM_X: "1" }),
      isExecutable: (file) => file === "C:\\tools\\admin.exe",
      realpath: (target) => target,
      isDirectory: () => true,
    });
    const pending = win.run(session, body({ cwd: "/home/me/proj/sub" }), new AbortController().signal, makeSink().sink);
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    expect(spawnCalls[0].options.cwd).toBe("\\\\wsl.localhost\\Ubuntu\\home\\me\\proj\\sub");
    expect(spawnCalls[0].options.env).toEqual({ Path: "C:\\Windows" });
    expect(spawnCalls[0].options.detached).toBe(false);
    child.finish(0);
    await pending;
    expect(await refused(body({ cwd: "/home/me/other" }), win)).toMatch(/not inside/u);
    expect(await refused(body({ cwd: "/mnt/c/Users" }), win)).toMatch(/not inside/u);
  });

  it("refuses a .cmd program on Windows", async () => {
    commands = [{ name: "admin", program: "C:\\tools\\admin.cmd", fixedArgs: [], blockedArgs: [] }];
    const win = runner({ platform: "win32", realpath: (t) => t, isDirectory: () => true });
    expect(await refused(body({ cwd: "/mnt/c/x" }), win)).toMatch(/real \.exe/u);
  });
});

describe("hostCommandEnv", () => {
  it("drops strIDEterm's variables and Electron's node switch, keeps the rest", () => {
    expect(
      hostCommandEnv({
        PATH: "/bin",
        stRIDEterm_lower: "x",
        STRIDETERM_NOTIFY_URL: "u",
        ELECTRON_RUN_AS_NODE: "1",
        A: "b",
        U: undefined,
      }),
    ).toEqual({ PATH: "/bin", A: "b" });
  });
});

describe("resolveHostProgram", () => {
  const exec =
    (...files: string[]) =>
    (file: string) =>
      files.includes(file);
  it("takes an absolute path as it is, only when it is executable", () => {
    expect(resolveHostProgram("/opt/admin", {}, "linux", exec("/opt/admin"))).toBe("/opt/admin");
    expect(resolveHostProgram("/opt/other", {}, "linux", exec("/opt/admin"))).toBeNull();
  });
  it("searches absolute PATH entries only, in order", () => {
    const env = { PATH: "rel:/a:/b" };
    expect(resolveHostProgram("t", env, "linux", exec("/b/t", "/a/t"))).toBe("/a/t");
    expect(resolveHostProgram("t", env, "linux", exec("rel/t"))).toBeNull();
  });
  it("refuses a relative path with a separator", () => {
    expect(resolveHostProgram("./t", { PATH: "/a" }, "linux", () => true)).toBeNull();
  });
  it("on Windows finds .exe and .com, never .cmd or .bat", () => {
    const env = { Path: "C:\\bin" };
    expect(resolveHostProgram("t", env, "win32", exec("C:\\bin\\t.exe"))).toBe("C:\\bin\\t.exe");
    expect(resolveHostProgram("t", env, "win32", exec("C:\\bin\\t.cmd", "C:\\bin\\t.bat"))).toBeNull();
  });
});
