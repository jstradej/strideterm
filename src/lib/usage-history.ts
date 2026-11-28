import type { UsageHistoryPoint, UsageHistorySeries } from "../../electron/shared/agent-usage.js";
import { providerName } from "./usage-advice.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** `resets_at` drifts by seconds between checks of the same cycle; a change beyond this starts a new one. */
export const RESET_TOLERANCE_MS = MINUTE;

export const HISTORY_RANGES = [
  { id: "24h", label: "24 h", ms: DAY },
  { id: "7d", label: "7 d", ms: 7 * DAY },
  { id: "30d", label: "30 d", ms: 30 * DAY },
  { id: "90d", label: "90 d", ms: 90 * DAY },
  { id: "all", label: "All", ms: null },
] as const;
export type HistoryRangeId = (typeof HISTORY_RANGES)[number]["id"];

export interface Span {
  from: number;
  to: number;
}

export interface Cycle {
  index: number;
  /** Where this cycle ends (the last reading's), null when the provider did not say. */
  resetsAt: number | null;
  points: UsageHistoryPoint[];
}

export interface PathPoint {
  t: number;
  used: number;
}

export interface Segment {
  cycleIndex: number;
  points: PathPoint[];
}

/** Readings of one cycle are consecutive points with the same `resetsAt`; a reset never joins two cycles. */
export function splitCycles(points: readonly UsageHistoryPoint[]): Cycle[] {
  const cycles: Cycle[] = [];
  let previous: UsageHistoryPoint | undefined;
  for (const point of points) {
    const continues =
      previous !== undefined &&
      (previous.resetsAt === null
        ? point.resetsAt === null
        : point.resetsAt !== null && Math.abs(point.resetsAt - previous.resetsAt) <= RESET_TOLERANCE_MS);
    if (!continues) cycles.push({ index: cycles.length, resetsAt: point.resetsAt, points: [] });
    const cycle = cycles[cycles.length - 1]!;
    cycle.points.push(point);
    cycle.resetsAt = point.resetsAt;
    previous = point;
  }
  return cycles;
}

/** A gap in the data is a stretch with no check at all: three missed checks, but at least half an hour. */
export function gapThresholdMs(intervalMinutes: number): number {
  return Math.max(3 * intervalMinutes * MINUTE, 30 * MINUTE);
}

export function cycleStart(cycle: Cycle, durationMs?: number): number {
  if (cycle.resetsAt !== null && durationMs) return cycle.resetsAt - durationMs;
  return cycle.points[0]?.t ?? 0;
}

export function cycleEnd(cycle: Cycle): number {
  return cycle.resetsAt ?? cycle.points[cycle.points.length - 1]?.until ?? 0;
}

export interface SegmentOptions {
  gapMs: number;
  /** "step" holds a reading until the next one; "linear" joins readings with a straight line. */
  mode: "step" | "linear";
}

/**
 * Drawable polylines. A reading is drawn flat from `t` to `until`. The line breaks on a gap, and never crosses a
 * reset: the next cycle starts a new segment, from 0 at the reset instant when that instant is known and close
 * enough to the first reading, otherwise from the first reading itself.
 */
export function buildSegments(cycles: readonly Cycle[], options: SegmentOptions): Segment[] {
  const segments: Segment[] = [];
  for (const cycle of cycles) {
    let current: Segment | null = null;
    const start = (point: UsageHistoryPoint, first: boolean): Segment => {
      const segment: Segment = { cycleIndex: cycle.index, points: [] };
      segments.push(segment);
      if (first && cycle.index > 0) {
        const previousCycle = cycles[cycle.index - 1]!;
        const last = previousCycle.points[previousCycle.points.length - 1]!;
        const reset = previousCycle.resetsAt;
        if (reset !== null && reset > last.until && reset < point.t && point.t - reset <= options.gapMs) {
          segment.points.push({ t: reset, used: 0 });
        }
      }
      return segment;
    };
    cycle.points.forEach((point, i) => {
      if (!current) current = start(point, i === 0);
      current.points.push({ t: point.t, used: point.used });
      if (point.until > point.t) current.points.push({ t: point.until, used: point.used });
      const next = cycle.points[i + 1];
      if (!next) return;
      if (next.t - point.until > options.gapMs) {
        current = null;
        return;
      }
      if (options.mode === "step") current.points.push({ t: next.t, used: point.used });
    });
  }
  return segments;
}

export interface PaceLine {
  t0: number;
  y0: number;
  t1: number;
  y1: number;
}

/** The even-pace diagonal of a cycle, 0 % at its start and 100 % at its reset, clipped to the visible span. */
export function paceLine(cycle: Cycle, durationMs: number | undefined, view: Span): PaceLine | null {
  if (!durationMs || cycle.resetsAt === null) return null;
  const start = cycle.resetsAt - durationMs;
  const end = cycle.resetsAt;
  const t0 = Math.max(start, view.from);
  const t1 = Math.min(end, view.to);
  if (t1 <= t0) return null;
  const at = (t: number) => ((t - start) / durationMs) * 100;
  return { t0, y0: at(t0), t1, y1: at(t1) };
}

export function localDayStart(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function nextLocalDay(dayStart: number, days = 1): number {
  const d = new Date(dayStart);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime();
}

export interface DailyConsumption {
  dayStart: number;
  used: number;
}

export interface ConsumptionOptions {
  durationMs?: number;
  gapMs: number;
}

/**
 * Quota used per local day. Within a cycle every rise between two readings is use, credited to the day of the later
 * reading; a fall is never negative use. A reset is not use. The first reading of a cycle counts as its own value
 * only when the cycle started inside the range and that reading was taken within one gap of the start, so a
 * recording that began mid-cycle does not turn the whole balance into one day's spike.
 */
export function dailyConsumption(
  cycles: readonly Cycle[],
  range: Span,
  options: ConsumptionOptions,
): DailyConsumption[] {
  const days = new Map<number, number>();
  for (let day = localDayStart(range.from); day <= range.to; day = nextLocalDay(day)) days.set(day, 0);
  const credit = (t: number, amount: number) => {
    if (amount <= 0 || t < range.from || t > range.to) return;
    const day = localDayStart(t);
    days.set(day, (days.get(day) ?? 0) + amount);
  };
  for (const cycle of cycles) {
    const first = cycle.points[0];
    if (!first) continue;
    const start = cycleStart(cycle, options.durationMs);
    const sinceStart = first.t - start;
    if (options.durationMs && start >= range.from && sinceStart >= 0 && sinceStart <= options.gapMs)
      credit(first.t, first.used);
    for (let i = 1; i < cycle.points.length; i++) {
      credit(cycle.points[i]!.t, cycle.points[i]!.used - cycle.points[i - 1]!.used);
    }
  }
  return [...days].map(([dayStart, used]) => ({ dayStart, used }));
}

export interface HistorySummary {
  peak: number;
  /** Total use divided by the days between the first and last reading, at least one. */
  averageDailyBurn: number;
  cycles: number;
  topDay: DailyConsumption | null;
}

export function summarize(
  points: readonly UsageHistoryPoint[],
  cycles: readonly Cycle[],
  daily: readonly DailyConsumption[],
): HistorySummary {
  const first = points[0];
  const last = points[points.length - 1];
  const total = daily.reduce((sum, day) => sum + day.used, 0);
  const days = first && last ? Math.max(1, (last.until - first.t) / DAY) : 1;
  let topDay: DailyConsumption | null = null;
  for (const day of daily) if (day.used > 0 && (!topDay || day.used > topDay.used)) topDay = day;
  return {
    peak: points.reduce((max, point) => Math.max(max, point.used), 0),
    averageDailyBurn: total / days,
    cycles: cycles.length,
    topDay,
  };
}

export const USAGE_HELP = {
  now: "The latest reading in the range.",
  peak: "The highest reading in the range.",
  averageDaily: "Quota used per day, averaged over the time between the first and the last check.",
  cycles: "How many quota windows, each from one reset to the next, the range touches.",
  usedAtReset: "The average final reading of finished cycles: how much of the quota you actually use before it resets.",
  limitHit: "Cycles in which the reading reached 99.5% or more.",
  busiestDay: "The day with the most quota used.",
  daily:
    "Every rise between two checks of the same cycle counts as use, on the day of the later check. A reset is not use.",
  compare:
    "Each app's main window: the account-wide one with the longest period. Average used at reset and limit hits cover finished cycles in the range.",
  status: "How often strIDEterm checks the quota and saves a point on this computer.",
  chartSingle:
    "Shaded bands alternate with each quota cycle. Dashed vertical lines mark resets. The faint diagonal is an even pace: 0% at the start of a cycle, 100% at its reset.",
  chartMulti:
    "One line per window; a line breaks at gaps in the data and at resets. Click a legend entry to hide or show a line.",
} as const;

export const Y_TICKS = [0, 25, 50, 75, 100] as const;

export interface TimeTick {
  t: number;
  label: string;
  /** A day boundary, drawn heavier. */
  major: boolean;
}

type TickStep = { minutes: number } | { days: number } | { months: number };

const TICK_STEPS: TickStep[] = [
  { minutes: 5 },
  { minutes: 10 },
  { minutes: 15 },
  { minutes: 30 },
  { minutes: 60 },
  { minutes: 120 },
  { minutes: 180 },
  { minutes: 360 },
  { minutes: 720 },
  { days: 1 },
  { days: 2 },
  { days: 7 },
  { days: 14 },
  { months: 1 },
  { months: 3 },
];

function tickMoments(step: TickStep, span: Span): number[] {
  const out: number[] = [];
  const dayStart = localDayStart(span.from);
  if ("minutes" in step) {
    for (let day = dayStart; day <= span.to; day = nextLocalDay(day)) {
      const d = new Date(day);
      for (let m = 0; m < 1440; m += step.minutes) {
        const t = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, m).getTime();
        if (t >= span.from && t <= span.to) out.push(t);
      }
    }
  } else if ("days" in step) {
    let day = dayStart;
    if (step.days === 7) day = nextLocalDay(dayStart, -((new Date(dayStart).getDay() + 6) % 7));
    for (; day <= span.to; day = nextLocalDay(day, step.days)) if (day >= span.from) out.push(day);
  } else {
    const d = new Date(span.from);
    const monthIndex = d.getFullYear() * 12 + d.getMonth();
    const aligned = monthIndex - (monthIndex % step.months);
    for (let m = aligned; ; m += step.months) {
      const t = new Date(Math.floor(m / 12), m % 12, 1).getTime();
      if (t > span.to) break;
      if (t >= span.from) out.push(t);
    }
  }
  return out;
}

function tickLabel(t: number, step: TickStep): string {
  const date = new Date(t);
  if ("minutes" in step) {
    if (date.getHours() === 0 && date.getMinutes() === 0) {
      return new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric" }).format(t);
    }
    return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(t);
  }
  if ("days" in step) return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(t);
  return new Intl.DateTimeFormat(undefined, { month: "short", year: "2-digit" }).format(t);
}

/** Calendar-aligned ticks (local time): the finest step that leaves at most `maxTicks` of them. */
export function timeTicks(span: Span, maxTicks: number): TimeTick[] {
  if (!(span.to > span.from) || maxTicks < 1) return [];
  let chosen = TICK_STEPS[TICK_STEPS.length - 1]!;
  let moments: number[] = [];
  for (const step of TICK_STEPS) {
    const candidate = tickMoments(step, span);
    if (candidate.length <= maxTicks) {
      chosen = step;
      moments = candidate;
      break;
    }
  }
  if (moments.length === 0 && chosen === TICK_STEPS[TICK_STEPS.length - 1]) moments = tickMoments(chosen, span);
  return moments.map((t) => ({
    t,
    label: tickLabel(t, chosen),
    major: localDayStart(t) === t,
  }));
}

/** Keep `span` inside `bounds`, shifting rather than shrinking, and never narrower than `minSpanMs`. */
export function clampSpan(span: Span, bounds: Span, minSpanMs: number): Span {
  const total = bounds.to - bounds.from;
  const width = Math.min(Math.max(span.to - span.from, Math.min(minSpanMs, total)), total);
  let from = span.from;
  if (from < bounds.from) from = bounds.from;
  if (from + width > bounds.to) from = bounds.to - width;
  return { from, to: from + width };
}

/** Index of the point a time belongs to: the one holding it, else the nearest. -1 when there are none. */
export function nearestPointIndex(points: readonly UsageHistoryPoint[], t: number): number {
  if (points.length === 0) return -1;
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (points[mid]!.t <= t) lo = mid;
    else hi = mid - 1;
  }
  const held = points[lo]!;
  const after = points[lo + 1];
  if (t <= held.until || !after) return lo;
  return t - held.until <= after.t - t ? lo : lo + 1;
}

/** Change of `used` since the previous reading of the same cycle; null for the first one. */
export function changeSincePrevious(cycles: readonly Cycle[], point: UsageHistoryPoint): number | null {
  for (const cycle of cycles) {
    const i = cycle.points.indexOf(point);
    if (i < 0) continue;
    return i === 0 ? null : point.used - cycle.points[i - 1]!.used;
  }
  return null;
}

export function seriesKey(
  series: Pick<UsageHistorySeries, "provider" | "accountKey" | "windowLabel" | "scope">,
): string {
  return [series.provider, series.accountKey, series.windowLabel, series.scope].join("\u0000");
}

/** Provider, then account, then the longest window first. */
export function sortSeries(series: readonly UsageHistorySeries[]): UsageHistorySeries[] {
  return [...series].sort(
    (a, b) =>
      a.provider.localeCompare(b.provider) ||
      a.accountLabel.localeCompare(b.accountLabel) ||
      a.accountKey.localeCompare(b.accountKey) ||
      (b.durationMinutes ?? 0) - (a.durationMinutes ?? 0) ||
      a.windowLabel.localeCompare(b.windowLabel) ||
      a.scope.localeCompare(b.scope),
  );
}

/** A reading this high counts as having hit the limit; the provider's own figure can stop just short of 100. */
export const LIMIT_HIT_PERCENT = 99.5;

export interface CycleStats {
  /** Mean of the final reading of every completed cycle; null when no cycle has completed in range. */
  averageUsedAtReset: number | null;
  completedCycles: number;
  limitHits: number;
}

/**
 * A cycle is completed when it is not the last one and its reset instant has passed within the range; the last
 * cycle is still open even if its reset time is known. A hit is any cycle, open or not, that reached the limit.
 */
export function cycleStats(cycles: readonly Cycle[], range: Span): CycleStats {
  let total = 0;
  let completed = 0;
  let limitHits = 0;
  cycles.forEach((cycle, i) => {
    const last = cycle.points[cycle.points.length - 1];
    if (!last) return;
    if (cycle.points.some((point) => point.used >= LIMIT_HIT_PERCENT)) limitHits++;
    if (i < cycles.length - 1 && cycle.resetsAt !== null && cycle.resetsAt <= range.to) {
      total += last.used;
      completed++;
    }
  });
  return { averageUsedAtReset: completed ? total / completed : null, completedCycles: completed, limitHits };
}

/**
 * The reading in force at `t`: the point holding it, or the one before it when the next check followed within
 * `gapMs` in the same cycle. Null before the first check, inside a gap, and across a reset.
 */
export function valueAtTime(points: readonly UsageHistoryPoint[], t: number, gapMs: number): number | null {
  let lo = 0;
  let hi = points.length - 1;
  if (hi < 0 || points[0]!.t > t) return null;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (points[mid]!.t <= t) lo = mid;
    else hi = mid - 1;
  }
  const held = points[lo]!;
  if (t <= held.until) return held.used;
  const next = points[lo + 1];
  if (!next) return t - held.until <= gapMs ? held.used : null;
  if (next.t - held.until > gapMs) return null;
  const sameCycle =
    held.resetsAt === null
      ? next.resetsAt === null
      : next.resetsAt !== null && Math.abs(next.resetsAt - held.resetsAt) <= RESET_TOLERANCE_MS;
  return sameCycle ? held.used : null;
}

export interface SeriesAnalysis {
  cycles: Cycle[];
  daily: DailyConsumption[];
  summary: HistorySummary;
  cycleStats: CycleStats;
  /** The latest reading in range, null without points. */
  current: number | null;
}

export function analyzeSeries(
  points: readonly UsageHistoryPoint[],
  view: Span,
  options: ConsumptionOptions,
): SeriesAnalysis {
  const cycles = splitCycles(points);
  const daily = dailyConsumption(cycles, view, options);
  return {
    cycles,
    daily,
    summary: summarize(points, cycles, daily),
    cycleStats: cycleStats(cycles, view),
    current: points[points.length - 1]?.used ?? null,
  };
}

const OVERVIEW_PREFIX = "overview";
export const ALL_APPS_KEY = `${OVERVIEW_PREFIX}\u0000all`;

/** Starts with "overview", which no provider id does, so it never equals a `seriesKey`. */
export function accountOverviewKey(series: Pick<UsageHistorySeries, "provider" | "accountKey">): string {
  return [OVERVIEW_PREFIX, series.provider, series.accountKey].join("\u0000");
}

export interface SeriesGroup {
  key: string;
  provider: UsageHistorySeries["provider"];
  accountLabel: string;
  heading: string;
  members: UsageHistorySeries[];
}

/** One group per provider and account, in the order of `series` (use `sortSeries` first). */
export function groupByAccount(series: readonly UsageHistorySeries[]): SeriesGroup[] {
  const groups = new Map<string, SeriesGroup>();
  for (const item of series) {
    const key = accountOverviewKey(item);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        provider: item.provider,
        accountLabel: item.accountLabel,
        heading: `${providerName(item.provider)} · ${item.accountLabel}`,
        members: [],
      };
      groups.set(key, group);
    }
    group.members.push(item);
  }
  return [...groups.values()];
}

export function seriesLabel(item: UsageHistorySeries): string {
  return item.scope ? `${item.windowLabel} · ${item.scope}` : item.windowLabel;
}

export interface OverviewOption {
  value: string;
  label: string;
}

/** The overview picker entries: all apps (when there is more than one account) above one per account. */
export function overviewOptions(series: readonly UsageHistorySeries[]): OverviewOption[] {
  const groups = groupByAccount(series);
  const options: OverviewOption[] = groups
    .filter((group) => group.members.length >= 2)
    .map((group) => ({ value: group.key, label: `${group.heading} — all windows` }));
  if (groups.length >= 2) options.unshift({ value: ALL_APPS_KEY, label: "All apps — overview" });
  return options;
}

export type Selection =
  { kind: "series"; members: [UsageHistorySeries] } | { kind: "account" | "all"; members: UsageHistorySeries[] };

export function resolveSelection(series: readonly UsageHistorySeries[], key: string): Selection | null {
  if (key === ALL_APPS_KEY) return series.length ? { kind: "all", members: [...series] } : null;
  const single = series.find((item) => seriesKey(item) === key);
  if (single) return { kind: "series", members: [single] };
  const group = groupByAccount(series).find((entry) => entry.key === key);
  return group ? { kind: "account", members: group.members } : null;
}

export function defaultSelectionKey(series: readonly UsageHistorySeries[]): string {
  const first = series[0];
  if (!first) return "";
  if (new Set(series.map((item) => item.provider)).size >= 2) return ALL_APPS_KEY;
  const group = groupByAccount(series)[0]!;
  return group.members.length >= 2 ? group.key : seriesKey(first);
}

/** The account-wide window with the longest duration; ties go to the first. */
export function primaryWindow(members: readonly UsageHistorySeries[]): UsageHistorySeries | null {
  let best: UsageHistorySeries | null = null;
  for (const item of members) {
    if (item.scope !== "") continue;
    if (!best || (item.durationMinutes ?? 0) > (best.durationMinutes ?? 0)) best = item;
  }
  return best;
}
