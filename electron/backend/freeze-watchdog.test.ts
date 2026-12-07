import { describe, expect, test, vi } from "vitest";

let terminate: () => Promise<void> = () => Promise.resolve();

vi.mock("node:worker_threads", () => ({
  Worker: class {
    unref = vi.fn();
    on = vi.fn();
    terminate = () => terminate();
  },
}));
vi.mock("./logger.js", () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn() }),
  getLogDir: () => "/tmp/logs",
}));

import { startFreezeWatchdog } from "./freeze-watchdog.js";

describe("startFreezeWatchdog", () => {
  test("stop resolves only after the worker is terminated", async () => {
    let finish: () => void = () => {};
    terminate = () => new Promise<void>((resolve) => (finish = resolve));
    const stop = startFreezeWatchdog();
    let stopped = false;
    void stop().then(() => (stopped = true));
    await Promise.resolve();
    expect(stopped).toBe(false);
    finish();
    await vi.waitFor(() => expect(stopped).toBe(true));
  });

  test("stop swallows a terminate failure", async () => {
    terminate = () => Promise.reject(new Error("gone"));
    await expect(startFreezeWatchdog()()).resolves.toBeUndefined();
  });
});
