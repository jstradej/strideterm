import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { SANDBOX_GATEWAY_HOST } from "../../shared/sandbox.js";
import { SandboxGateway, type HostExecSink, type SandboxGatewayOptions } from "./gateway.js";
import type { RegistryAudit } from "./registry-audit.js";
import { WSL_NODE_SHIM } from "./windows-path-shim.js";
import { HOST_EXEC_CLIENT_SOURCE, HOST_EXEC_URL_ENV, hostExecShim } from "./host-exec-client.js";

// The client runs inside the Linux (WSL) or macOS sandbox, never as a Windows process: Windows pipes are
// neither a FIFO nor a socket to fstat, and Windows has no SIGTERM, so those cases run only off Windows.
const offWindows = it.skipIf(process.platform === "win32");

describe("host-exec client", () => {
  let dir: string;
  let client: string;
  let gateway: SandboxGateway;
  let port: number;
  let capability: string;
  let run: Mock<NonNullable<SandboxGatewayOptions["runHostCommand"]>>;
  let aborted: boolean;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hostexec-client-"));
    client = path.join(dir, "host-exec-client.mjs");
    writeFileSync(client, HOST_EXEC_CLIENT_SOURCE);
    aborted = false;
    run = vi.fn();
    const audit = {
      begin: vi.fn(),
      end: vi.fn(),
      flush: vi.fn(),
      beginOperation: vi.fn(() => vi.fn()),
    } as unknown as RegistryAudit;
    gateway = new SandboxGateway({ audit, resolveRegistry: () => null, runHostCommand: (...args) => run(...args) });
    capability = gateway.registerSession({ sessionId: "s1", profileId: "default", workspaceId: "w1", brokers: {} });
    port = await gateway.listenTcp("127.0.0.1");
  });
  afterEach(async () => {
    await gateway.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // The gateway reads absolute-form targets, so it can stand in for the sandbox proxy that forwards to it.
  function exec(args: string[], options: { env?: Record<string, string>; stdin?: string | null } = {}) {
    const url = `http://${SANDBOX_GATEWAY_HOST}/broker/${capability}/host-exec`;
    const child = spawn(process.execPath, [client, "admin", ...args], {
      env: {
        PATH: process.env.PATH ?? "",
        [HOST_EXEC_URL_ENV]: url,
        HTTP_PROXY: `http://127.0.0.1:${port}`,
        ...options.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    if (options.stdin === undefined) child.stdin.end();
    else if (options.stdin !== null) child.stdin.end(options.stdin);
    const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
      (resolve) => child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr })),
    );
    return { child, done };
  }

  offWindows(
    "sends the name, arguments, folder and piped input, prints the output and exits with the command's code",
    async () => {
      let received: Record<string, unknown> = {};
      run.mockImplementation(async (_s, body: unknown, _sig, sink: HostExecSink) => {
        received = body as Record<string, unknown>;
        sink.write({ o: Buffer.from("out\n").toString("base64") });
        sink.write({ e: Buffer.from("err\n").toString("base64") });
        sink.write({ exit: 7 });
        return { outcome: "exited", exitCode: 7, bytes: 8 };
      });
      const result = await exec(["get", "-x"], { stdin: "piped" }).done;
      expect(result).toMatchObject({ code: 7, stdout: "out\n", stderr: "err\n" });
      expect(received).toMatchObject({ name: "admin", args: ["get", "-x"], cwd: process.cwd() });
      expect(Buffer.from(received.stdin as string, "base64").toString()).toBe("piped");
    },
  );

  it("sends no input field when nothing is piped", async () => {
    let received: Record<string, unknown> = {};
    run.mockImplementation(async (_s, body: unknown, _sig, sink: HostExecSink) => {
      received = body as Record<string, unknown>;
      sink.write({ exit: 0 });
      return { outcome: "exited", exitCode: 0, bytes: 0 };
    });
    expect((await exec([]).done).code).toBe(0);
    expect("stdin" in received).toBe(false);
  });

  it("does not wait for a pipe that stays open and silent (an agent's shell tool)", async () => {
    let received: Record<string, unknown> = {};
    run.mockImplementation(async (_s, body: unknown, _sig, sink: HostExecSink) => {
      received = body as Record<string, unknown>;
      sink.write({ exit: 0 });
      return { outcome: "exited", exitCode: 0, bytes: 0 };
    });
    const { child, done } = exec([], { stdin: null });
    try {
      expect((await done).code).toBe(0);
    } finally {
      child.stdin.destroy();
    }
    expect("stdin" in received).toBe(false);
  }, 10_000);

  it.skipIf(process.platform === "win32")(
    "reads a FIFO (a shell pipeline) to its end however late it writes",
    async () => {
      let received: Record<string, unknown> = {};
      run.mockImplementation(async (_s, body: unknown, _sig, sink: HostExecSink) => {
        received = body as Record<string, unknown>;
        sink.write({ exit: 0 });
        return { outcome: "exited", exitCode: 0, bytes: 0 };
      });
      const fifo = path.join(dir, "in.fifo");
      execFileSync("mkfifo", [fifo]);
      const url = `http://${SANDBOX_GATEWAY_HOST}/broker/${capability}/host-exec`;
      const writer = spawn("/bin/sh", ["-c", `(sleep 0.7; printf late) > "$1"`, "sh", fifo]);
      const reader = spawn("/bin/sh", ["-c", `exec "$1" "$2" admin < "$3"`, "sh", process.execPath, client, fifo], {
        env: { PATH: process.env.PATH ?? "", [HOST_EXEC_URL_ENV]: url, HTTP_PROXY: `http://127.0.0.1:${port}` },
      });
      const code = await new Promise((resolve) => reader.on("close", resolve));
      writer.kill();
      expect(code).toBe(0);
      expect(Buffer.from(received.stdin as string, "base64").toString()).toBe("late");
    },
    10_000,
  );

  it("exits 126 with the message prefixed on stderr for a refusal", async () => {
    run.mockImplementation(async (_s, _b, _sig, sink: HostExecSink) => {
      sink.write({ error: "not allowed" });
      return { outcome: "refused", exitCode: null, bytes: 0 };
    });
    const result = await exec([]).done;
    expect(result.code).toBe(126);
    expect(result.stderr).toBe("strIDEterm: not allowed\n");
  });

  it("exits 128 plus the signal number when the command was killed by a signal", async () => {
    run.mockImplementation(async (_s, _b, _sig, sink: HostExecSink) => {
      sink.write({ exit: null, signal: "SIGKILL" });
      return { outcome: "exited", exitCode: null, bytes: 0 };
    });
    expect((await exec([]).done).code).toBe(128 + 9);
  });

  it("passes large output through intact", async () => {
    const chunk = Buffer.alloc(64 * 1024, "x");
    run.mockImplementation(async (_s, _b, _sig, sink: HostExecSink) => {
      for (let index = 0; index < 40; index += 1) sink.write({ o: chunk.toString("base64") });
      sink.write({ exit: 0 });
      return { outcome: "exited", exitCode: 0, bytes: chunk.length * 40 };
    });
    const result = await exec([]).done;
    expect(result.code).toBe(0);
    expect(result.stdout.length).toBe(chunk.length * 40);
  });

  offWindows("refuses standard input over 8 MiB", async () => {
    const result = await exec([], { stdin: "a".repeat(8 * 1024 * 1024 + 1) }).done;
    expect(result.code).toBe(126);
    expect(result.stderr).toMatch(/strIDEterm: standard input is larger than 8 MiB/u);
    expect(run).not.toHaveBeenCalled();
  });

  offWindows(
    "closes the connection and exits 143 on SIGTERM, which the host sees as the client going away",
    async () => {
      run.mockImplementation(async (_s, _b, signal: AbortSignal, sink: HostExecSink) => {
        sink.write({ o: Buffer.from("started").toString("base64") });
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        aborted = true;
        return { outcome: "failed", exitCode: null, bytes: 7 };
      });
      const { child, done } = exec([]);
      await vi.waitFor(() => expect(run).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 100));
      child.kill("SIGTERM");
      expect((await done).code).toBe(143);
      await vi.waitFor(() => expect(aborted).toBe(true));
    },
  );

  it("says why when it cannot reach a gateway", async () => {
    const noUrl = await exec([], { env: { [HOST_EXEC_URL_ENV]: "" } }).done;
    expect(noUrl.code).toBe(126);
    expect(noUrl.stderr).toMatch(/strIDEterm: host commands are not available/u);
    const noProxy = await exec([], { env: { HTTP_PROXY: "" } }).done;
    expect(noProxy.code).toBe(126);
    expect(noProxy.stderr).toMatch(/proxy is not available/u);
  });
});

describe("hostExecShim", () => {
  it("execs the node with the client and the name, quoting everything", () => {
    expect(hostExecShim({ node: "node", asElectron: false, client: "/t o/c.mjs", name: "admin" })).toContain(
      `exec "$real" '/t o/c.mjs' 'admin' "$@"\n`,
    );
    const electron = hostExecShim({ node: "/Apps/it's/Electron", asElectron: true, client: "/t/c.mjs", name: "a" });
    expect(electron).toContain("ELECTRON_RUN_AS_NODE=1\nexport ELECTRON_RUN_AS_NODE\n");
    expect(electron).toContain(`exec '/Apps/it'\\''s/Electron' '/t/c.mjs' 'a' "$@"`);
  });

  it.skipIf(process.platform === "win32")(
    "on macOS drops only Electron's code-signing line from stderr and keeps stdout, other stderr and the exit code",
    async () => {
      const base = mkdtempSync(path.join(os.tmpdir(), "hostexec-codesign-"));
      const fake = path.join(base, "Electron");
      writeFileSync(
        fake,
        [
          "#!/bin/sh",
          "echo '[1211/2024:ERROR:electron/shell/common/mac/codesign_util.cc:79] task_name_for_pid: (os/kern) failure (5)' >&2",
          'echo "out:$1:$2:$3"',
          "echo 'real error' >&2",
          "exit 7",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const shimPath = path.join(base, "admin");
      const shim = hostExecShim({
        node: fake,
        asElectron: true,
        client: "/client.mjs",
        name: "admin",
        dropElectronCodesignLine: true,
      });
      writeFileSync(shimPath, shim, { mode: 0o755 });
      const result = await new Promise<{ out: string; err: string; code: number | null }>((resolve) => {
        const child = spawn("/bin/sh", [shimPath, "a b"], { env: { PATH: "/usr/bin:/bin" } });
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk) => (out += chunk));
        child.stderr.on("data", (chunk) => (err += chunk));
        child.on("close", (code) => resolve({ out, err, code }));
      });
      rmSync(base, { recursive: true, force: true });
      expect(result).toEqual({ out: "out:/client.mjs:admin:a b\n", err: "real error\n", code: 7 });
      expect(hostExecShim({ node: fake, asElectron: true, client: "/c", name: "a" })).not.toContain("grep");
    },
  );

  it.skipIf(process.platform === "win32")(
    "looks for a bare node on PATH without its own folder, so the WSL node shim does not rewrite arguments",
    async () => {
      const base = mkdtempSync(path.join(os.tmpdir(), "hostexec-shim-"));
      const bin = path.join(base, "bin");
      const real = path.join(base, "real");
      mkdirSync(bin);
      mkdirSync(real);
      const shim = hostExecShim({ node: "node", asElectron: false, client: "/client.mjs", name: "admin" });
      writeFileSync(path.join(bin, "admin"), shim, { mode: 0o755 });
      writeFileSync(path.join(bin, "node"), WSL_NODE_SHIM, { mode: 0o755 });
      writeFileSync(path.join(real, "node"), '#!/bin/sh\nfor a in "$@"; do echo "$a"; done\n', { mode: 0o755 });
      const out = await new Promise<string>((resolve) => {
        const child = spawn("/bin/sh", [path.join(bin, "admin"), "C:\\x\\y"], {
          env: { PATH: `${bin}:${real}:/usr/bin:/bin` },
        });
        let text = "";
        child.stdout.on("data", (chunk) => (text += chunk));
        child.on("close", () => resolve(text));
      });
      rmSync(base, { recursive: true, force: true });
      expect(out.split("\n")).toEqual(["/client.mjs", "admin", "C:\\x\\y", ""]);
    },
  );
});
