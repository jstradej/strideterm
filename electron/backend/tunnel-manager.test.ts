import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: mocks.spawn,
}));
vi.mock("./process-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./process-utils.js")>()),
  execFileText: vi.fn().mockResolvedValue({ stdout: "cloudflared version test", stderr: "" }),
}));
vi.mock("./logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./logger.js")>()),
  getLogger: () => mocks.log,
}));

import {
  CloudflareTunnelManager,
  TUNNEL_DEGRADED_MESSAGE,
  canReconnectTunnel,
  extractQuickTunnelUrl,
} from "./tunnel-manager.js";
import { APP_CONFIG } from "../../config/app-config.js";

class FakeProcess extends EventEmitter {
  pid = 4242;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill = vi.fn(() => {
    queueMicrotask(() => this.emit("exit", null, "SIGTERM"));
    return true;
  });
  say(...lines: string[]): void {
    this.stderr.emit("data", Buffer.from(lines.map((line) => `${line}\n`).join("")));
  }
}

const RETRY_BLOCK = [
  "INF Tunnel connection curve preferences: [X25519] connIndex=0 event=0 ip=198.41.200.1",
  'ERR failed to run the datagram handler error="context canceled" connIndex=0',
  'ERR failed to serve tunnel connection error="control stream encountered a failure while serving" connIndex=0',
  'ERR Serve tunnel error error="control stream encountered a failure while serving" connIndex=0',
  "INF Retrying connection in up to 1m4s connIndex=0",
];
const REGISTERED = "INF Registered tunnel connection connIndex=0 connection=abc location=fra01 protocol=quic";

describe("CloudflareTunnelManager health tracking", () => {
  let proc: FakeProcess;
  let manager: CloudflareTunnelManager;
  let updates: string[];

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    Object.values(mocks.log).forEach((fn) => fn.mockClear());
    proc = new FakeProcess();
    mocks.spawn.mockReset();
    mocks.spawn.mockReturnValue(proc);
    manager = new CloudflareTunnelManager();
    const started = manager.startQuickTunnel("http://127.0.0.1:43123");
    await vi.advanceTimersByTimeAsync(0);
    proc.say("INF |  https://violet-moon-fire.trycloudflare.com  |", REGISTERED);
    await started;
    updates = [];
    manager.on("updated", (snapshot: { status: string }) => updates.push(snapshot.status));
    mocks.log.debug.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("stays connected below the failure threshold or before the time threshold", async () => {
    proc.say(...RETRY_BLOCK, ...RETRY_BLOCK, ...RETRY_BLOCK);
    expect(manager.getSnapshot().status).toBe("connected");

    await vi.advanceTimersByTimeAsync(APP_CONFIG.tunnel.degradedAfterMs - 1000);
    proc.say(...RETRY_BLOCK);
    expect(manager.getSnapshot().status).toBe("connected");
    expect(updates).toEqual([]);
  });

  test("goes degraded once, notifies via one update, recovers on registration, never restarts", async () => {
    proc.say(...RETRY_BLOCK, ...RETRY_BLOCK);
    await vi.advanceTimersByTimeAsync(APP_CONFIG.tunnel.degradedAfterMs + 1000);
    proc.say(...RETRY_BLOCK);

    const degraded = manager.getSnapshot();
    expect(degraded.status).toBe("degraded");
    expect(degraded.error).toBe(TUNNEL_DEGRADED_MESSAGE);
    expect(degraded.publicUrl).toBe("https://violet-moon-fire.trycloudflare.com");
    expect(updates).toEqual(["degraded"]);

    await vi.advanceTimersByTimeAsync(15_000);
    proc.say(...RETRY_BLOCK);
    expect(updates).toEqual(["degraded"]);
    expect(
      mocks.log.warn.mock.calls.filter(([message]) => message === "cloudflared tunnel lost its connection"),
    ).toHaveLength(1);

    proc.say(REGISTERED);
    const healthy = manager.getSnapshot();
    expect(healthy.status).toBe("connected");
    expect(healthy.error).toBe("");
    expect(updates).toEqual(["degraded", "connected"]);

    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(proc.kill).not.toHaveBeenCalled();
  });

  test("a connection that is still registered keeps the tunnel connected", async () => {
    proc.say("INF Registered tunnel connection connIndex=1 connection=def location=fra02 protocol=quic");
    await vi.advanceTimersByTimeAsync(APP_CONFIG.tunnel.degradedAfterMs + 1000);
    proc.say(...RETRY_BLOCK, ...RETRY_BLOCK, ...RETRY_BLOCK, ...RETRY_BLOCK);
    expect(manager.getSnapshot().status).toBe("connected");
  });

  test("retry lines are not logged one by one; a fatal line still is; a summary is periodic", async () => {
    proc.say(...RETRY_BLOCK);
    expect(mocks.log.debug).not.toHaveBeenCalled();

    proc.say("FTL Failed to start tunnel error=boom");
    expect(mocks.log.warn).toHaveBeenCalledWith(
      "cloudflared stderr",
      expect.objectContaining({ line: expect.stringContaining("FTL") }),
    );

    await vi.advanceTimersByTimeAsync(APP_CONFIG.tunnel.degradedAfterMs + 1000);
    proc.say(...RETRY_BLOCK, ...RETRY_BLOCK);
    expect(manager.getSnapshot().status).toBe("degraded");
    mocks.log.warn.mockClear();
    proc.say(...RETRY_BLOCK);
    expect(mocks.log.warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(APP_CONFIG.tunnel.degradedLogSummaryMs);
    proc.say(...RETRY_BLOCK);
    expect(mocks.log.warn).toHaveBeenCalledWith(
      "cloudflared tunnel is still disconnected",
      expect.objectContaining({ attempts: expect.any(Number) }),
    );
  });

  test("a line split across chunks is still recognised", async () => {
    proc.say(...RETRY_BLOCK);
    await vi.advanceTimersByTimeAsync(APP_CONFIG.tunnel.degradedAfterMs + 1000);
    const lines = RETRY_BLOCK.join("\n") + "\n";
    const all = lines.repeat(2);
    proc.stderr.emit("data", Buffer.from(all.slice(0, 77)));
    proc.stderr.emit("data", Buffer.from(all.slice(77)));
    expect(manager.getSnapshot().status).toBe("degraded");
  });
});

describe("CloudflareTunnelManager helpers", () => {
  test("extractQuickTunnelUrl reads the public trycloudflare URL from log output", () => {
    const url = extractQuickTunnelUrl(
      "INF +--------------------------------------------------------------------------------------------+\nINF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |\nINF |  https://violet-moon-fire.trycloudflare.com                                               |\nINF +--------------------------------------------------------------------------------------------+",
    );

    expect(url).toBe("https://violet-moon-fire.trycloudflare.com");
  });

  test("extractQuickTunnelUrl returns empty string when no public URL is present", () => {
    expect(extractQuickTunnelUrl("INF starting metrics server")).toBe("");
  });
});

describe("canReconnectTunnel (Telegram + mobile shared safety gate)", () => {
  test("pause prevents reconnection without clearing the configured tunnel", () => {
    expect(canReconnectTunnel({ enabled: true, autoTunnel: true, paused: true })).toBe(false);
  });
  test("allows reconnect only when remote access is enabled AND a tunnel was already auto-started", () => {
    expect(canReconnectTunnel({ enabled: true, autoTunnel: true })).toBe(true);
  });

  test("refuses when remote access is disabled, even if autoTunnel was persisted true", () => {
    expect(canReconnectTunnel({ enabled: false, autoTunnel: true })).toBe(false);
  });

  test("refuses when no tunnel was ever auto-started, even with remote access enabled (no new exposure)", () => {
    expect(canReconnectTunnel({ enabled: true, autoTunnel: false })).toBe(false);
  });

  test("refuses when both are unset (e.g. a partially-loaded settings object)", () => {
    expect(canReconnectTunnel({})).toBe(false);
  });
});
