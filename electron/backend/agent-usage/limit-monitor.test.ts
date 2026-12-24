import { describe, expect, test, vi } from "vitest";
import type { AgentUsage, UsageWindow } from "../../shared/agent-usage.js";
import {
  createLimitMonitor,
  relevantUsageSessions,
  usageLimitNotificationText,
  type LimitMonitorSession,
} from "./limit-monitor.js";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const MINUTE = 60_000;
const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), trace: vi.fn() };

function window(usedPercent: number, extra: Partial<UsageWindow> = {}): UsageWindow {
  return { label: "5-hour", usedPercent, resetsAt: NOW + 120 * MINUTE, ...extra };
}

function claude(windows: UsageWindow[], extra: Partial<AgentUsage> = {}): AgentUsage {
  return {
    provider: "claude",
    checkedAt: NOW,
    windows,
    account: { label: "someone@example.com", key: "secret-account-key" },
    ...extra,
  };
}

function session(
  id: string,
  extra: Partial<Omit<LimitMonitorSession, "workspace" | "panel">> & {
    workspace?: Partial<LimitMonitorSession["workspace"]>;
    panel?: LimitMonitorSession["panel"];
  } = {},
): LimitMonitorSession {
  const { workspace, panel, ...rest } = extra;
  return {
    sessionId: `${id}:agent`,
    running: true,
    managed: false,
    turnActive: true,
    lastPromptAt: 0,
    ...rest,
    workspace: { id, profileId: "default", kind: "terminal", ...workspace },
    panel: panel ?? { command: "claude" },
  };
}

function setup(platform: NodeJS.Platform = "linux", writeSnapshot?: (sessionId: string) => Promise<string>) {
  const clock = { now: NOW };
  const onRaised = vi.fn();
  const onChange = vi.fn();
  const monitor = createLimitMonitor({ now: () => clock.now, platform, log, onRaised, onChange, writeSnapshot });
  const update = (
    windows: UsageWindow[],
    sessions = [session("a")],
    settings: Partial<{ warnAtPercent: number; autoSnapshot: boolean }> = {},
  ) => monitor.update([claude(windows)], sessions, { warnAtPercent: 90, autoSnapshot: false, ...settings });
  return { clock, monitor, update, onRaised, onChange };
}

describe("which tabs count", () => {
  const relevant = (item: LimitMonitorSession, platform: NodeJS.Platform = "linux") =>
    relevantUsageSessions([item], NOW, platform).length === 1;

  test("a running local claude or codex tab that is working or was prompted within the hour", () => {
    expect(relevant(session("a"))).toBe(true);
    expect(relevant(session("a", { panel: { command: "codex --model x" } }))).toBe(true);
    expect(relevant(session("a", { turnActive: false, lastPromptAt: NOW - 59 * MINUTE }))).toBe(true);
    expect(relevant(session("a", { turnActive: false, lastPromptAt: NOW - 61 * MINUTE }))).toBe(false);
    expect(relevant(session("a", { turnActive: false }))).toBe(false);
  });

  test("leaves out tabs whose sign-in is not the default one or is unknown", () => {
    expect(relevant(session("a", { running: false }))).toBe(false);
    expect(relevant(session("a", { panel: { command: "claude", launch: { kind: "ssh" } } }))).toBe(false);
    expect(relevant(session("a", { panel: { command: "claude", hostedBy: { taskWorkspaceId: "t" } } }))).toBe(false);
    expect(relevant(session("a", { panel: { command: "gemini" } }))).toBe(false);
    expect(relevant(session("a", { panel: { command: "bash" } }))).toBe(false);
    expect(relevant(session("a", { panel: { command: "CLAUDE_CONFIG_DIR=/other claude" } }))).toBe(false);
  });

  test("an isolated tab is left out on macOS and counted on Linux", () => {
    const isolated = session("a", { workspace: { sandboxEnabled: true } });
    expect(relevant(isolated, "darwin")).toBe(false);
    expect(relevant(isolated, "linux")).toBe(true);
    expect(relevant(session("a"), "darwin")).toBe(true);
  });
});

describe("when a window warns", () => {
  test("from the threshold on", () => {
    const fixture = setup();
    fixture.update([window(89)]);
    expect(fixture.monitor.active()).toEqual([]);
    fixture.update([window(90)]);
    expect(fixture.monitor.active()).toMatchObject([
      { provider: "claude", level: "near", windowLabel: "5-hour", usedPercent: 90 },
    ]);
  });

  test("on a forecast only when the limit is reached within the horizon", () => {
    const timed = { durationMinutes: 300, resetsAt: NOW + 240 * MINUTE };
    const outside = setup();
    // 50 % after one hour: used up in another 60 minutes.
    outside.update([window(50, timed)]);
    expect(outside.monitor.active()).toEqual([]);
    const inside = setup();
    // 70 % after one hour: used up in about 26 minutes.
    inside.update([window(70, timed)]);
    expect(inside.monitor.active()).toMatchObject([{ level: "near", usedPercent: 70 }]);
    expect(inside.monitor.active()[0]!.reachesLimitAt).toBeGreaterThan(NOW);
  });

  test("exhausted at 100 %, but not at a rounded 100 %", () => {
    const exact = setup();
    exact.update([window(100)]);
    expect(exact.monitor.active()[0]!.level).toBe("exhausted");
    const rounded = setup();
    rounded.update([window(100, { rounded: true })]);
    expect(rounded.monitor.active()[0]!.level).toBe("near");
  });

  test("ignores expired windows, unavailable readings and other accounts", () => {
    const fixture = setup();
    fixture.update([window(99, { resetsAt: NOW })]);
    fixture.monitor.update(
      [
        claude([window(99)], { unavailable: "no login" }),
        claude([], {
          provider: "claude",
          otherAccounts: [{ id: "x", label: "x", status: "separate-login", windows: [window(99)] }],
        }),
      ],
      [session("a")],
      { warnAtPercent: 90, autoSnapshot: false },
    );
    expect(fixture.monitor.active()).toEqual([]);
  });
});

describe("over time", () => {
  test("a reset time that jitters is the same cycle: same id, one notification", () => {
    const fixture = setup();
    fixture.update([window(92)]);
    const [first] = fixture.monitor.active();
    fixture.onChange.mockClear();
    fixture.update([window(92, { resetsAt: NOW + 127 * MINUTE })]);
    expect(fixture.monitor.active()).toEqual([first]);
    expect(fixture.onChange).not.toHaveBeenCalled();
    expect(fixture.onRaised).toHaveBeenCalledTimes(1);
  });

  test("a new reset cycle is a new warning", () => {
    const fixture = setup();
    fixture.update([window(92)]);
    const first = fixture.monitor.active()[0]!.id;
    fixture.update([window(91, { resetsAt: NOW + 420 * MINUTE })]);
    expect(fixture.monitor.active()[0]!.id).not.toBe(first);
    expect(fixture.onRaised).toHaveBeenCalledTimes(2);
  });

  test("stays until the usage is clearly below the threshold", () => {
    const fixture = setup();
    fixture.update([window(92)]);
    fixture.update([window(85)]);
    expect(fixture.monitor.active()).toHaveLength(1);
    fixture.update([window(84)]);
    expect(fixture.monitor.active()).toEqual([]);
    // Below the threshold it is not raised anew.
    fixture.update([window(89)]);
    expect(fixture.monitor.active()).toEqual([]);
    fixture.update([window(91)]);
    expect(fixture.monitor.active()).toHaveLength(1);
    expect(fixture.onRaised).toHaveBeenCalledTimes(1);
  });

  test("a warning raised by a forecast stays while any forecast remains", () => {
    const fixture = setup();
    const timed = { durationMinutes: 300, resetsAt: NOW + 240 * MINUTE };
    fixture.update([window(70, timed)]);
    fixture.update([window(50, timed)]);
    expect(fixture.monitor.active()).toHaveLength(1);
    fixture.update([window(10, timed)]);
    expect(fixture.monitor.active()).toEqual([]);
  });

  test("a failed reading keeps the warning until the reset", () => {
    const fixture = setup();
    fixture.update([window(92)]);
    const fail = () =>
      fixture.monitor.update([claude([], { unavailable: "timed out" })], [session("a")], {
        warnAtPercent: 90,
        autoSnapshot: false,
      });
    fail();
    expect(fixture.monitor.active()).toHaveLength(1);
    fixture.clock.now = NOW + 121 * MINUTE;
    fail();
    expect(fixture.monitor.active()).toEqual([]);
  });

  test("goes with its sessions and does not notify again when they return", () => {
    const fixture = setup();
    fixture.update([window(92)]);
    const [first] = fixture.monitor.active();
    fixture.update([window(92)], []);
    expect(fixture.monitor.active()).toEqual([]);
    fixture.update([window(92)]);
    expect(fixture.monitor.active()[0]!.id).toBe(first!.id);
    fixture.monitor.clear();
    expect(fixture.monitor.active()).toEqual([]);
    fixture.update([window(92)]);
    expect(fixture.onRaised).toHaveBeenCalledTimes(1);
  });

  test("near to exhausted is a new id and notifies again", () => {
    const fixture = setup();
    fixture.update([window(92)]);
    const near = fixture.monitor.active()[0]!;
    fixture.clock.now = NOW + MINUTE;
    fixture.update([window(100)]);
    const exhausted = fixture.monitor.active()[0]!;
    expect(exhausted.level).toBe("exhausted");
    expect(exhausted.id).not.toBe(near.id);
    expect(exhausted.since).toBe(near.since);
    expect(fixture.onRaised).toHaveBeenCalledTimes(2);
  });
});

describe("what an entry says", () => {
  test("one entry per profile with its own tabs and id", () => {
    const fixture = setup();
    fixture.update([window(92)], [session("a"), session("b", { workspace: { profileId: "work" } })]);
    const entries = fixture.monitor.active();
    expect(entries.map((entry) => [entry.profileId, entry.sessions])).toEqual([
      ["default", [{ sessionId: "a:agent", workspaceId: "a" }]],
      ["work", [{ sessionId: "b:agent", workspaceId: "b" }]],
    ]);
    expect(entries[0]!.id).not.toBe(entries[1]!.id);
    expect(fixture.onRaised).toHaveBeenCalledTimes(2);
  });

  test("a task or automation tab is only counted", () => {
    const fixture = setup();
    fixture.update([window(92)], [session("task", { managed: true })]);
    expect(fixture.monitor.active()).toMatchObject([{ sessions: [], managedSessions: 1 }]);
  });

  test("never names the account", () => {
    const fixture = setup();
    fixture.update([window(92)]);
    const text = JSON.stringify(fixture.monitor.active());
    expect(text).not.toContain("example.com");
    expect(text).not.toContain("secret-account-key");
  });

  test("offers the other provider only while its account-wide limits have room", () => {
    const fixture = setup();
    const codex = (usedPercent: number): AgentUsage => ({
      provider: "codex",
      checkedAt: NOW,
      windows: [window(usedPercent), window(99, { label: "Weekly (spark)", scope: "spark" })],
    });
    const read = (usedPercent: number) =>
      fixture.monitor.update([claude([window(92)]), codex(usedPercent)], [session("a")], {
        warnAtPercent: 90,
        autoSnapshot: false,
      });
    read(20);
    expect(fixture.monitor.active()[0]!.alternatives).toEqual([{ provider: "codex", usedPercent: 20 }]);
    read(95);
    expect(fixture.monitor.active()[0]!.alternatives).toEqual([]);
  });
});

test("the notification text names the limit, the agents and the reset", () => {
  const fixture = setup();
  fixture.update([window(92)], [session("a"), session("t", { managed: true })]);
  const text = usageLimitNotificationText(fixture.monitor.active()[0]!, NOW);
  expect(text.title).toBe("Claude 5-hour limit 92% used");
  expect(text.detail).toMatch(/^2 agents are running\. Resets at .*\d\d:\d\d\.$/);
});

describe("automatic snapshots", () => {
  test("are written once for a new id when the setting is on, and kept on the entry", async () => {
    const writeSnapshot = vi.fn(async () => ".strideterm/handoffs/x");
    const fixture = setup("linux", writeSnapshot);
    fixture.update([window(92)], [session("a"), session("t", { managed: true })], { autoSnapshot: true });
    await vi.waitFor(() => expect(fixture.monitor.active()[0]!.sessions[0]!.snapshot).toBe(".strideterm/handoffs/x"));
    fixture.update([window(93)], undefined, { autoSnapshot: true });
    expect(fixture.monitor.active()[0]!.sessions[0]!.snapshot).toBe(".strideterm/handoffs/x");
    expect(writeSnapshot.mock.calls).toEqual([["a:agent"]]);
  });

  test("are not written when the setting is off, and a failure is only logged", async () => {
    const writeSnapshot = vi.fn().mockRejectedValue(new Error("disk full"));
    const off = setup("linux", writeSnapshot);
    off.update([window(92)]);
    expect(writeSnapshot).not.toHaveBeenCalled();
    const on = setup("linux", writeSnapshot);
    on.update([window(92)], undefined, { autoSnapshot: true });
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalled());
    expect(on.monitor.active()).toHaveLength(1);
  });
});
