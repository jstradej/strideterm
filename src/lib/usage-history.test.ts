import { describe, expect, it } from "vitest";
import type { UsageHistoryPoint, UsageHistorySeries } from "../../electron/shared/agent-usage.js";
import {
  ALL_APPS_KEY,
  accountOverviewKey,
  buildSegments,
  cycleStats,
  defaultSelectionKey,
  overviewOptions,
  primaryWindow,
  resolveSelection,
  valueAtTime,
  changeSincePrevious,
  clampSpan,
  dailyConsumption,
  DAY,
  gapThresholdMs,
  localDayStart,
  nearestPointIndex,
  paceLine,
  seriesKey,
  sortSeries,
  splitCycles,
  summarize,
  timeTicks,
  Y_TICKS,
} from "./usage-history.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (day: number, hour = 0, minute = 0) => new Date(2026, 0, day, hour, minute).getTime();

function point(t: number, used: number, resetsAt: number | null, until = t): UsageHistoryPoint {
  return { t, until, used, resetsAt, credits: null };
}

const WEEK = 7 * DAY;
const GAP = gapThresholdMs(5);

describe("splitCycles", () => {
  it("returns no cycles for no points", () => {
    expect(splitCycles([])).toEqual([]);
  });

  it("groups consecutive readings that share resetsAt", () => {
    const reset = at(10);
    const cycles = splitCycles([point(at(5), 10, reset), point(at(6), 20, reset)]);
    expect(cycles).toHaveLength(1);
    expect(cycles[0]!.points).toHaveLength(2);
  });

  it("starts a new cycle when resetsAt changes", () => {
    const cycles = splitCycles([point(at(5), 80, at(10)), point(at(10, 1), 2, at(17))]);
    expect(cycles.map((c) => c.resetsAt)).toEqual([at(10), at(17)]);
    expect(cycles.map((c) => c.index)).toEqual([0, 1]);
  });

  it("ignores resetsAt jitter below a minute", () => {
    const cycles = splitCycles([point(at(5), 10, at(10)), point(at(6), 12, at(10) + 20_000)]);
    expect(cycles).toHaveLength(1);
  });

  it("keeps readings without resetsAt together and apart from dated ones", () => {
    const cycles = splitCycles([point(1, 1, null), point(2, 2, null), point(3, 3, at(10))]);
    expect(cycles.map((c) => c.points.length)).toEqual([2, 1]);
  });
});

describe("buildSegments", () => {
  const options = { gapMs: GAP, mode: "linear" as const };

  it("draws a held reading flat from t to until", () => {
    const segments = buildSegments(splitCycles([point(at(5), 40, at(10), at(5, 3))]), options);
    expect(segments).toHaveLength(1);
    expect(segments[0]!.points).toEqual([
      { t: at(5), used: 40 },
      { t: at(5, 3), used: 40 },
    ]);
  });

  it("joins readings of a cycle with a straight line in linear mode", () => {
    const a = point(at(5), 10, at(10));
    const b = point(at(5, 0, 5), 20, at(10));
    const [segment] = buildSegments(splitCycles([a, b]), options);
    expect(segment!.points).toEqual([
      { t: a.t, used: 10 },
      { t: b.t, used: 20 },
    ]);
  });

  it("holds the earlier reading until the next one in step mode", () => {
    const a = point(at(5), 10, at(10));
    const b = point(at(5, 0, 5), 20, at(10));
    const [segment] = buildSegments(splitCycles([a, b]), { gapMs: GAP, mode: "step" });
    expect(segment!.points).toEqual([
      { t: a.t, used: 10 },
      { t: b.t, used: 10 },
      { t: b.t, used: 20 },
    ]);
  });

  it("breaks the line on a gap longer than three intervals, never across it", () => {
    const reset = at(10);
    const a = point(at(5), 10, reset);
    const b = point(at(5) + GAP + MIN, 12, reset);
    expect(buildSegments(splitCycles([a, b]), options)).toHaveLength(2);
  });

  it("keeps the line through a gap exactly at the threshold", () => {
    const reset = at(10);
    const a = point(at(5), 10, reset);
    const b = point(at(5) + GAP, 12, reset);
    expect(buildSegments(splitCycles([a, b]), options)).toHaveLength(1);
  });

  it("measures the gap from the end of a held reading, not its start", () => {
    const reset = at(10);
    const a = point(at(5), 10, reset, at(5, 20));
    const b = point(at(5, 20, 5), 12, reset);
    expect(buildSegments(splitCycles([a, b]), options)).toHaveLength(1);
  });

  it("never connects across a reset and starts the new cycle from 0 at the reset instant", () => {
    const reset = at(10);
    const a = point(at(9, 23, 50), 90, reset);
    const b = point(at(10, 0, 10), 3, at(17));
    const segments = buildSegments(splitCycles([a, b]), options);
    expect(segments).toHaveLength(2);
    expect(segments[0]!.points.at(-1)).toEqual({ t: a.t, used: 90 });
    expect(segments[1]!.cycleIndex).toBe(1);
    expect(segments[1]!.points).toEqual([
      { t: reset, used: 0 },
      { t: b.t, used: 3 },
    ]);
  });

  it("starts the new cycle at its first reading when the reset was long before it", () => {
    const reset = at(10);
    const a = point(at(9, 23, 50), 90, reset);
    const b = point(at(12), 3, at(17));
    const segments = buildSegments(splitCycles([a, b]), options);
    expect(segments[1]!.points).toEqual([{ t: b.t, used: 3 }]);
  });

  it("starts at the first reading when the reset instant is not between the readings", () => {
    const a = point(at(9), 90, at(20));
    const b = point(at(9, 0, 5), 3, at(30));
    const segments = buildSegments(splitCycles([a, b]), options);
    expect(segments[1]!.points).toEqual([{ t: b.t, used: 3 }]);
  });

  it("returns nothing for no cycles", () => {
    expect(buildSegments([], options)).toEqual([]);
  });
});

describe("gapThresholdMs", () => {
  it("is three intervals but at least half an hour", () => {
    expect(gapThresholdMs(5)).toBe(30 * MIN);
    expect(gapThresholdMs(15)).toBe(45 * MIN);
    expect(gapThresholdMs(60)).toBe(3 * HOUR);
  });
});

describe("paceLine", () => {
  const cycle = splitCycles([point(at(10), 5, at(17))])[0]!;

  it("runs from 0 at the cycle start to 100 at the reset", () => {
    expect(paceLine(cycle, WEEK, { from: at(1), to: at(30) })).toEqual({
      t0: at(10),
      y0: 0,
      t1: at(17),
      y1: 100,
    });
  });

  it("is clipped to the visible span with matching heights", () => {
    const line = paceLine(cycle, WEEK, { from: at(10) + 3.5 * DAY, to: at(30) })!;
    expect(line.t0).toBe(at(10) + 3.5 * DAY);
    expect(line.y0).toBeCloseTo(50);
    expect(line.y1).toBe(100);
  });

  it("is absent when the cycle is outside the view or its length is unknown", () => {
    expect(paceLine(cycle, WEEK, { from: at(20), to: at(25) })).toBeNull();
    expect(paceLine(cycle, undefined, { from: at(1), to: at(30) })).toBeNull();
    expect(paceLine(splitCycles([point(1, 1, null)])[0]!, WEEK, { from: 0, to: at(30) })).toBeNull();
  });
});

describe("dailyConsumption", () => {
  const range = { from: at(5), to: at(8) - 1 };
  const options = { durationMs: WEEK, gapMs: GAP };
  const byDay = (points: UsageHistoryPoint[], r = range) =>
    dailyConsumption(splitCycles(points), r, options).map((d) => d.used);

  it("lists every local day of the range, zero when nothing was used", () => {
    expect(byDay([])).toEqual([0, 0, 0]);
  });

  it("credits positive deltas to the day of the later reading", () => {
    const reset = at(30);
    expect(byDay([point(at(5, 8), 10, reset), point(at(5, 9), 14, reset), point(at(6, 9), 20, reset)])).toEqual([
      4, 6, 0,
    ]);
  });

  it("does not count a fall inside a cycle as negative use", () => {
    const reset = at(30);
    expect(byDay([point(at(5, 8), 20, reset), point(at(5, 9), 10, reset), point(at(5, 10), 15, reset)])).toEqual([
      5, 0, 0,
    ]);
  });

  it("does not count a reset as use and starts the next cycle fresh", () => {
    const first = point(at(5, 23), 90, at(6));
    const second = point(at(6, 1), 4, at(13));
    const third = point(at(6, 2), 9, at(13));
    expect(byDay([first, second, third])).toEqual([0, 5, 0]);
  });

  it("counts the first reading of a cycle as use only when the cycle starts inside the range, near that reading", () => {
    const reset = at(12);
    const startsInside = point(at(5, 0, 10), 6, reset);
    expect(byDay([startsInside])).toEqual([6, 0, 0]);
  });

  it("ignores the first reading when the cycle started before the range", () => {
    expect(byDay([point(at(5, 10), 30, at(10))])).toEqual([0, 0, 0]);
  });

  it("ignores the first reading when recording began long after the cycle start", () => {
    const reset = at(12);
    expect(byDay([point(at(5, 12), 30, reset)])).toEqual([0, 0, 0]);
  });

  it("never counts the first reading without a known cycle length", () => {
    const result = dailyConsumption(splitCycles([point(at(5, 0, 5), 8, at(12))]), range, { gapMs: GAP });
    expect(result.map((d) => d.used)).toEqual([0, 0, 0]);
  });

  it("ignores readings outside the range", () => {
    const reset = at(30);
    expect(byDay([point(at(4, 8), 10, reset), point(at(4, 9), 20, reset), point(at(9, 1), 50, reset)])).toEqual([
      0, 0, 0,
    ]);
  });
});

describe("summarize", () => {
  it("reports peak, average daily burn, cycle count and the highest-burn day", () => {
    const points = [
      point(at(5), 10, at(8)),
      point(at(6), 40, at(8)),
      point(at(6, 12), 60, at(8)),
      point(at(8, 1), 5, at(15)),
    ];
    const cycles = splitCycles(points);
    const daily = [
      { dayStart: at(5), used: 0 },
      { dayStart: at(6), used: 50 },
      { dayStart: at(7), used: 0 },
    ];
    const summary = summarize(points, cycles, daily);
    expect(summary.peak).toBe(60);
    expect(summary.cycles).toBe(2);
    expect(summary.topDay).toEqual({ dayStart: at(6), used: 50 });
    expect(summary.averageDailyBurn).toBeCloseTo(50 / (3 + 1 / 24));
  });

  it("uses at least one day as the divisor and reports no top day without use", () => {
    const points = [point(at(5), 10, at(8), at(5, 6))];
    const summary = summarize(points, splitCycles(points), [{ dayStart: at(5), used: 0 }]);
    expect(summary.averageDailyBurn).toBe(0);
    expect(summary.topDay).toBeNull();
    expect(summarize([], [], []).peak).toBe(0);
  });
});

describe("timeTicks", () => {
  it("uses hour ticks for a day and labels midnight with the weekday", () => {
    const ticks = timeTicks({ from: at(5, 3), to: at(6, 3) }, 12);
    expect(ticks.length).toBeGreaterThan(3);
    expect(ticks.length).toBeLessThanOrEqual(12);
    expect(ticks.every((tick) => tick.t >= at(5, 3) && tick.t <= at(6, 3))).toBe(true);
    const midnight = ticks.find((tick) => tick.t === at(6))!;
    expect(midnight.major).toBe(true);
    expect(ticks.filter((tick) => tick.major)).toHaveLength(1);
  });

  it("uses day ticks aligned to local midnight for a month", () => {
    const ticks = timeTicks({ from: at(1, 5), to: at(31, 5) }, 10);
    expect(ticks.length).toBeLessThanOrEqual(10);
    expect(ticks.every((tick) => localDayStart(tick.t) === tick.t)).toBe(true);
  });

  it("aligns weekly ticks to Mondays", () => {
    const ticks = timeTicks({ from: at(1), to: new Date(2026, 3, 1).getTime() }, 14);
    expect(ticks.length).toBeGreaterThan(2);
    for (const tick of ticks) expect(new Date(tick.t).getDay()).toBe(1);
  });

  it("uses month ticks for a long range", () => {
    const ticks = timeTicks({ from: new Date(2025, 5, 3).getTime(), to: new Date(2026, 5, 3).getTime() }, 6);
    expect(ticks.length).toBeGreaterThan(1);
    expect(ticks.length).toBeLessThanOrEqual(6);
    for (const tick of ticks) expect(new Date(tick.t).getDate()).toBe(1);
  });

  it("returns nothing for an empty span", () => {
    expect(timeTicks({ from: 5, to: 5 }, 5)).toEqual([]);
  });

  it("has fixed y ticks", () => {
    expect([...Y_TICKS]).toEqual([0, 25, 50, 75, 100]);
  });
});

describe("clampSpan", () => {
  const bounds = { from: 1000, to: 2000 };

  it("leaves a span inside the bounds alone", () => {
    expect(clampSpan({ from: 1200, to: 1500 }, bounds, 50)).toEqual({ from: 1200, to: 1500 });
  });

  it("shifts a span past an edge instead of shrinking it", () => {
    expect(clampSpan({ from: 900, to: 1200 }, bounds, 50)).toEqual({ from: 1000, to: 1300 });
    expect(clampSpan({ from: 1800, to: 2100 }, bounds, 50)).toEqual({ from: 1700, to: 2000 });
  });

  it("widens a span below the minimum", () => {
    expect(clampSpan({ from: 1500, to: 1510 }, bounds, 50)).toEqual({ from: 1500, to: 1550 });
  });

  it("never exceeds the bounds", () => {
    expect(clampSpan({ from: 0, to: 5000 }, bounds, 50)).toEqual(bounds);
  });
});

describe("nearestPointIndex and changeSincePrevious", () => {
  const reset = at(10);
  const a = point(at(5), 10, reset, at(5, 2));
  const b = point(at(5, 6), 30, reset);
  const c = point(at(11), 4, at(17));
  const points = [a, b, c];

  it("returns -1 without points", () => {
    expect(nearestPointIndex([], 5)).toBe(-1);
  });

  it("picks the reading that holds the time", () => {
    expect(nearestPointIndex(points, at(5, 1))).toBe(0);
    expect(nearestPointIndex(points, at(5, 6))).toBe(1);
  });

  it("picks the nearer reading between two", () => {
    expect(nearestPointIndex(points, at(5, 3))).toBe(0);
    expect(nearestPointIndex(points, at(5, 5))).toBe(1);
  });

  it("clamps to the first and last reading", () => {
    expect(nearestPointIndex(points, at(1))).toBe(0);
    expect(nearestPointIndex(points, at(30))).toBe(2);
  });

  it("gives the change since the previous reading of the same cycle", () => {
    const cycles = splitCycles(points);
    expect(changeSincePrevious(cycles, a)).toBeNull();
    expect(changeSincePrevious(cycles, b)).toBe(20);
    expect(changeSincePrevious(cycles, c)).toBeNull();
  });
});

describe("sortSeries and seriesKey", () => {
  const series = (over: Partial<UsageHistorySeries>): UsageHistorySeries => ({
    provider: "claude",
    accountKey: "a",
    accountLabel: "Account A",
    windowLabel: "7-day",
    scope: "",
    durationMinutes: 10080,
    firstCheckedAt: 0,
    lastCheckedAt: 0,
    count: 1,
    ...over,
  });

  it("orders by provider, account, then longest window first", () => {
    const sorted = sortSeries([
      series({ provider: "codex", accountKey: "c", accountLabel: "C" }),
      series({ windowLabel: "5-hour", durationMinutes: 300 }),
      series({}),
      series({ accountKey: "b", accountLabel: "Account B" }),
    ]);
    expect(sorted.map((s) => `${s.provider}/${s.accountKey}/${s.windowLabel}`)).toEqual([
      "claude/a/7-day",
      "claude/a/5-hour",
      "claude/b/7-day",
      "codex/c/7-day",
    ]);
  });

  it("keeps the scope in the key", () => {
    expect(seriesKey(series({ scope: "Opus" }))).not.toBe(seriesKey(series({})));
  });
});

describe("cycleStats", () => {
  const range = { from: at(1), to: at(20) };

  it("averages the final reading of completed cycles only", () => {
    const cycles = splitCycles([
      point(at(2), 40, at(5)),
      point(at(4), 60, at(5)),
      point(at(6), 10, at(10)),
      point(at(9), 100, at(10)),
      point(at(11), 5, at(17)),
    ]);
    const stats = cycleStats(cycles, range);
    expect(stats.completedCycles).toBe(2);
    expect(stats.averageUsedAtReset).toBe(80);
    expect(stats.limitHits).toBe(1);
  });

  it("does not count a cycle whose reset is after the range end", () => {
    const cycles = splitCycles([point(at(2), 50, at(5)), point(at(6), 20, at(30))]);
    expect(cycleStats(cycles, { from: at(1), to: at(4) }).completedCycles).toBe(0);
    expect(cycleStats(cycles, range).completedCycles).toBe(1);
  });

  it("is not computable without a completed cycle", () => {
    const stats = cycleStats(splitCycles([point(at(2), 99.5, at(5))]), range);
    expect(stats.averageUsedAtReset).toBeNull();
    expect(stats.limitHits).toBe(1);
    expect(cycleStats([], range)).toEqual({ averageUsedAtReset: null, completedCycles: 0, limitHits: 0 });
  });
});

describe("valueAtTime", () => {
  const reset = at(10);
  const points = [
    point(at(2, 0), 10, reset, at(2, 1)),
    point(at(2, 1, 20), 20, reset, at(2, 2)),
    point(at(11), 5, at(17)),
  ];

  it("returns the point holding the time", () => {
    expect(valueAtTime(points, at(2, 0, 30), GAP)).toBe(10);
  });

  it("holds the previous reading across a short stretch of the same cycle", () => {
    expect(valueAtTime(points, at(2, 1, 10), GAP)).toBe(10);
  });

  it("is null before the first check, in a gap and across a reset", () => {
    expect(valueAtTime(points, at(1), GAP)).toBeNull();
    expect(valueAtTime(points, at(5), GAP)).toBeNull();
    const across = [point(at(2), 90, at(2, 1), at(2)), point(at(2, 0, 10), 1, at(9))];
    expect(valueAtTime(across, at(2, 0, 5), GAP)).toBeNull();
  });

  it("holds the last reading for one gap, then stops", () => {
    expect(valueAtTime(points, at(11, 0, 20), GAP)).toBe(5);
    expect(valueAtTime(points, at(12), GAP)).toBeNull();
    expect(valueAtTime([], at(1), GAP)).toBeNull();
  });
});

describe("overview selection", () => {
  const s = (over: Partial<UsageHistorySeries>): UsageHistorySeries => ({
    provider: "claude",
    accountKey: "a",
    accountLabel: "me@x",
    windowLabel: "7-day",
    scope: "",
    durationMinutes: 10080,
    firstCheckedAt: 0,
    lastCheckedAt: 0,
    count: 1,
    ...over,
  });
  const claude7 = s({});
  const claude5 = s({ windowLabel: "5-hour", durationMinutes: 300 });
  const claudeScoped = s({ windowLabel: "Fable weekly", scope: "Fable", durationMinutes: 20000 });
  const codex = s({ provider: "codex", accountKey: "c", accountLabel: "me@y", windowLabel: "Weekly" });
  const all = sortSeries([claude5, claudeScoped, claude7, codex]);

  it("offers all apps above one entry per multi-window account, never colliding with a series key", () => {
    const options = overviewOptions(all);
    expect(options.map((o) => o.label)).toEqual(["All apps — overview", "Claude Code · me@x — all windows"]);
    const keys = new Set(all.map(seriesKey));
    expect(options.every((o) => !keys.has(o.value))).toBe(true);
    expect(new Set(options.map((o) => o.value)).size).toBe(2);
  });

  it("omits all apps when there is a single account", () => {
    expect(overviewOptions([claude7, claude5]).map((o) => o.value)).toEqual([accountOverviewKey(claude7)]);
  });

  it("resolves series, account and all-apps keys", () => {
    expect(resolveSelection(all, ALL_APPS_KEY)?.members).toHaveLength(4);
    expect(resolveSelection(all, accountOverviewKey(codex))).toMatchObject({ kind: "account", members: [codex] });
    expect(resolveSelection(all, seriesKey(claude7))).toMatchObject({ kind: "series" });
    expect(resolveSelection(all, "nope")).toBeNull();
  });

  it("defaults to all apps, else the account overview, else the single series", () => {
    expect(defaultSelectionKey(all)).toBe(ALL_APPS_KEY);
    expect(defaultSelectionKey([claude7, claude5])).toBe(accountOverviewKey(claude7));
    expect(defaultSelectionKey([claude7])).toBe(seriesKey(claude7));
    expect(defaultSelectionKey([])).toBe("");
  });

  it("picks the longest account-wide window as primary, ties to the first", () => {
    expect(primaryWindow(sortSeries([claude5, claudeScoped, claude7]))).toBe(claude7);
    const tie = s({ windowLabel: "Other", durationMinutes: 10080 });
    expect(primaryWindow([claude7, tie])).toBe(claude7);
    expect(primaryWindow([claudeScoped])).toBeNull();
  });
});
