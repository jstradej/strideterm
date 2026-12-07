import type { ChildProcess } from "node:child_process";
import { spawn, spawnSync } from "node:child_process";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  armExitBackstop,
  buildExitBackstopCommand,
  EXIT_BACKSTOP_TIMEOUT_MS,
  resetExitBackstopForTests,
} from "./exit-backstop.js";

describe("buildExitBackstopCommand", () => {
  test("runs the Electron binary as Node and passes only the pid and timeout", () => {
    const cmd = buildExitBackstopCommand(4242, 15000, "/app/strideterm", { PATH: "/bin" });
    expect(cmd.command).toBe("/app/strideterm");
    expect(cmd.args[0]).toBe("-e");
    expect(cmd.env).toMatchObject({
      PATH: "/bin",
      ELECTRON_RUN_AS_NODE: "1",
      STRIDETERM_BACKSTOP_PID: "4242",
      STRIDETERM_BACKSTOP_TIMEOUT_MS: "15000",
    });
    expect(cmd.args.join(" ")).not.toContain("4242");
  });

  test("the script is valid JS and exits at once for an invalid pid", () => {
    const { args, env } = buildExitBackstopCommand(Number.NaN, 15000, process.execPath, process.env);
    const result = spawnSync(process.execPath, args, { env: { ...env, ELECTRON_RUN_AS_NODE: "" }, timeout: 10000 });
    expect(result.status).toBe(0);
  });

  test("the script exits as soon as the watched pid is gone", () => {
    const gone = spawnSync(process.execPath, ["-e", ""]);
    const { args, env } = buildExitBackstopCommand(gone.pid ?? 0, 60000, process.execPath, process.env);
    const started = Date.now();
    const result = spawnSync(process.execPath, args, { env, timeout: 10000 });
    expect(result.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("the script kills a live pid once the timeout passes", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const { args, env } = buildExitBackstopCommand(child.pid ?? 0, 600, process.execPath, process.env);
    const result = spawnSync(process.execPath, args, { env, timeout: 10000 });
    expect(result.status).toBe(0);
    await exited;
  });
});

describe("armExitBackstop", () => {
  beforeEach(() => resetExitBackstopForTests());

  test("spawns detached once and reports the watcher pid", () => {
    const unref = vi.fn();
    const spawnFn = vi.fn(() => ({ pid: 77, on: vi.fn(), unref }) as unknown as ChildProcess);
    expect(armExitBackstop(spawnFn)).toBe(77);
    expect(armExitBackstop(spawnFn)).toBeNull();
    expect(spawnFn).toHaveBeenCalledTimes(1);
    const options = (spawnFn.mock.calls[0] as unknown[])[2] as Record<string, unknown>;
    expect(options).toMatchObject({ detached: true, stdio: "ignore", windowsHide: true });
    expect((options.env as Record<string, string>).STRIDETERM_BACKSTOP_TIMEOUT_MS).toBe(
      String(EXIT_BACKSTOP_TIMEOUT_MS),
    );
    expect(unref).toHaveBeenCalled();
  });
});
