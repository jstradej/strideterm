import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createUsageHistoryStore, type UsageHistoryEntry } from "./history-store.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = 1_800_000_000_000;

const entry = (
  checkedAt: number,
  usedPercent: number,
  resetsAt: number | undefined,
  extra: Partial<UsageHistoryEntry> = {},
): UsageHistoryEntry => ({
  provider: "claude",
  account: { key: "acct-a", label: "a@example.test" },
  windows: [
    {
      label: "7-day",
      usedPercent,
      durationMinutes: 7 * 24 * 60,
      ...(resetsAt === undefined ? {} : { resetsAt }),
    },
  ],
  checkedAt,
  ...extra,
});

const series = { provider: "claude" as const, accountKey: "acct-a", windowLabel: "7-day", scope: "" };

describe("usage history store", () => {
  let dir: string;
  let file: string;
  let clock: number;
  const open = () => createUsageHistoryStore(file, { now: () => clock });

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "usage-history-"));
    file = path.join(dir, "usage-history.sqlite");
    clock = T0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  it("reads without creating a database file", () => {
    const store = open();
    expect(store.listSeries()).toEqual([]);
    expect(store.query({ ...series, from: 0, to: T0, maxPoints: 10 })).toEqual([]);
    expect(existsSync(file)).toBe(false);
    store.close();
  });

  it("records readings and lists their series with the latest account label", () => {
    const store = open();
    store.record([entry(T0, 10, T0 + 7 * DAY)]);
    store.record([entry(T0 + HOUR, 12, T0 + 7 * DAY, { account: { key: "acct-a", label: "renamed@example.test" } })]);
    expect(store.listSeries()).toEqual([
      {
        provider: "claude",
        accountKey: "acct-a",
        accountLabel: "renamed@example.test",
        windowLabel: "7-day",
        scope: "",
        durationMinutes: 7 * 24 * 60,
        firstCheckedAt: T0,
        lastCheckedAt: T0 + HOUR,
        count: 2,
      },
    ]);
    store.close();
  });

  it("does not store account labels per sample", () => {
    const store = open();
    store.record([entry(T0, 10, T0 + DAY)]);
    store.close();
    const db = new DatabaseSync(file);
    const columns = (db.prepare("PRAGMA table_info(usage_samples)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
    db.close();
    expect(columns).not.toContain("account_label");
  });

  it("extends one row while the reading is unchanged and inserts when it changes", () => {
    const store = open();
    const resetsAt = T0 + 7 * DAY;
    store.record([entry(T0, 10, resetsAt, { resetCredits: 2 })]);
    store.record([entry(T0 + 20 * MINUTE, 10, resetsAt + 20_000, { resetCredits: 2 })]);
    store.record([entry(T0 + 40 * MINUTE, 10, resetsAt, { resetCredits: 1 })]);
    store.record([entry(T0 + HOUR, 11, resetsAt, { resetCredits: 1 })]);
    const points = store.query({ ...series, from: T0 - HOUR, to: T0 + DAY, maxPoints: 100 });
    expect(points.map((p) => [p.t, p.until, p.used, p.credits])).toEqual([
      [T0, T0 + 20 * MINUTE, 10, 2],
      [T0 + 40 * MINUTE, T0 + 40 * MINUTE, 10, 1],
      [T0 + HOUR, T0 + HOUR, 11, 1],
    ]);
    store.close();
  });

  it("starts a new row after a silence instead of stretching the last one over it", () => {
    let within = 30 * MINUTE;
    const store = createUsageHistoryStore(file, { now: () => clock, extendWithinMs: () => within });
    const resetsAt = T0 + 7 * DAY;
    store.record([entry(T0, 40, resetsAt)]);
    store.record([entry(T0 + 10 * HOUR, 40, resetsAt)]);
    within = 12 * HOUR;
    store.record([entry(T0 + 20 * HOUR, 40, resetsAt)]);
    const points = store.query({ ...series, from: T0 - HOUR, to: T0 + DAY, maxPoints: 100 });
    expect(points.map((p) => [p.t, p.until])).toEqual([
      [T0, T0],
      [T0 + 10 * HOUR, T0 + 20 * HOUR],
    ]);
    store.close();
  });

  it("places a downsampled point at its bucket's last check, where its peak was read", () => {
    const store = open();
    const resetsAt = T0 + 7 * DAY;
    for (let i = 0; i < 48; i++) store.record([entry(T0 + i * HOUR, i, resetsAt)]);
    const points = store.query({ ...series, from: T0, to: T0 + 48 * HOUR, maxPoints: 8 });
    expect(points.length).toBeLessThanOrEqual(8);
    for (const point of points) expect(point.t).toBe(T0 + point.used * HOUR);
    store.close();
  });

  it("keeps the newest readings when there are more cycles than points", () => {
    const store = open();
    for (let i = 0; i < 60; i++) store.record([entry(T0 + i * HOUR, 50, T0 + (i + 1) * HOUR)]);
    const points = store.query({ ...series, from: T0, to: T0 + 60 * HOUR, maxPoints: 10 });
    expect(points.length).toBeLessThanOrEqual(10);
    expect(points.at(-1)!.t).toBeGreaterThanOrEqual(T0 + 54 * HOUR);
    store.close();
  });

  it("keeps series for scopes and accounts apart and skips windows that cannot be stored", () => {
    const store = open();
    store.record([
      {
        ...entry(T0, 5, undefined),
        windows: [
          { label: "Weekly", usedPercent: 5, scope: "Opus" },
          { label: "Weekly", usedPercent: 9 },
          { label: "Weekly", usedPercent: Number.NaN, scope: "Bad" },
        ],
      },
      { ...entry(T0, 7, undefined), account: { key: "acct-b", label: "b@example.test" } },
    ]);
    expect(store.listSeries().map((s) => [s.accountKey, s.windowLabel, s.scope])).toEqual([
      ["acct-a", "Weekly", ""],
      ["acct-a", "Weekly", "Opus"],
      ["acct-b", "7-day", ""],
    ]);
    store.close();
  });

  it("clamps used percent and only returns rows overlapping the range", () => {
    const store = open();
    store.record([entry(T0, 140, T0 + DAY)]);
    store.record([entry(T0 + 10 * HOUR, 5, T0 + 2 * DAY)]);
    expect(store.query({ ...series, from: T0 - HOUR, to: T0 + HOUR, maxPoints: 10 }).map((p) => p.used)).toEqual([100]);
    expect(store.query({ ...series, from: T0 + 20 * HOUR, to: T0 + 30 * HOUR, maxPoints: 10 })).toEqual([]);
    store.close();
  });

  it("downsamples in time buckets, keeps the peak, and never merges across a reset", () => {
    const store = open();
    const cycleLength = 2 * DAY;
    for (let i = 0; i < 240; i++) {
      const at = T0 + i * HOUR;
      const cycle = Math.floor((at - T0) / cycleLength);
      const used = Math.floor(((at - T0) % cycleLength) / HOUR);
      store.record([entry(at, used, T0 + (cycle + 1) * cycleLength)]);
    }
    const points = store.query({ ...series, from: T0, to: T0 + 240 * HOUR, maxPoints: 20 });
    expect(points.length).toBeLessThanOrEqual(20);
    expect(points.length).toBeGreaterThan(5);
    for (const point of points) {
      const cycle = Math.floor((point.t - T0) / cycleLength);
      expect(point.resetsAt).toBe(T0 + (cycle + 1) * cycleLength);
      expect(point.until).toBeGreaterThanOrEqual(point.t);
      expect(Math.floor((point.until - T0) / cycleLength)).toBe(cycle);
    }
    expect(new Set(points.map((p) => p.resetsAt)).size).toBe(5);
    expect(points.some((p) => p.used === 47)).toBe(true);
    expect(points.map((p) => p.t)).toEqual([...points.map((p) => p.t)].sort((a, b) => a - b));
    store.close();
  });

  it("returns the current cycle's samples only, at most 120", () => {
    const store = open();
    const resetsAt = T0 + DAY;
    store.record([entry(T0 - 8 * DAY, 90, T0 - DAY)]);
    store.record([entry(T0 - 6 * DAY, 3, resetsAt - 20_000)]);
    store.record([entry(T0 - 5 * DAY, 3, resetsAt + 15_000)]);
    store.record([entry(T0 - 4 * DAY, 8, resetsAt)]);
    const window = { label: "7-day", usedPercent: 8, durationMinutes: 7 * 24 * 60, resetsAt };
    expect(store.samplesForWindow("claude", "acct-a", window)).toEqual([
      { t: T0 - 6 * DAY, used: 3 },
      { t: T0 - 5 * DAY, used: 3 },
      { t: T0 - 4 * DAY, used: 8 },
    ]);
    expect(store.samplesForWindow("claude", "acct-a", { ...window, durationMinutes: undefined })).toEqual([]);
    expect(store.samplesForWindow("claude", "acct-a", { label: "7-day", usedPercent: 1 })).toEqual([]);

    for (let i = 0; i < 280; i++) store.record([entry(T0 - 5 * DAY + i * 30 * 60_000, 10 + (i % 50), resetsAt)]);
    const samples = store.samplesForWindow("claude", "acct-a", window);
    expect(samples.length).toBeLessThanOrEqual(120);
    expect(samples.length).toBeGreaterThan(20);
    store.close();
  });

  it("prunes rows older than 180 days on open and at most once a day", () => {
    const first = open();
    first.record([entry(T0 - 200 * DAY, 10, T0 - 193 * DAY)]);
    first.record([entry(T0 - 100 * DAY, 20, T0 - 93 * DAY)]);
    first.close();
    const store = open();
    expect(store.listSeries()[0]?.count).toBe(1);

    const db = new DatabaseSync(file);
    db.exec(
      `INSERT INTO usage_samples (checked_at, last_checked_at, provider, account_key, window_label, scope, used_percent)
       VALUES (${T0 - 300 * DAY}, ${T0 - 300 * DAY}, 'claude', 'acct-a', '7-day', '', 1)`,
    );
    db.close();
    clock = T0 + HOUR;
    store.record([entry(clock, 30, clock + DAY)]);
    expect(store.listSeries()[0]?.count).toBe(3);
    clock = T0 + 2 * DAY;
    store.record([entry(clock, 31, clock + DAY)]);
    expect(store.listSeries()[0]?.count).toBe(3);
    expect(store.listSeries()[0]?.firstCheckedAt).toBe(T0 - 100 * DAY);
    store.close();
  });

  it("goes quiet after a database failure without throwing", () => {
    const store = open();
    store.record([entry(T0, 10, T0 + DAY)]);
    store.close();
    expect(() => store.record([entry(T0 + HOUR, 11, T0 + DAY)])).not.toThrow();
    expect(store.listSeries()).toEqual([]);

    const broken = createUsageHistoryStore(path.join(dir, "bad\0name.sqlite"));
    expect(() => broken.record([entry(T0, 10, T0 + DAY)])).not.toThrow();
    expect(broken.samplesForWindow("claude", "acct-a", { label: "x", usedPercent: 1 })).toEqual([]);
  });
});
