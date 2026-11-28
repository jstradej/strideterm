import type { UsageResetCredits, UsageWindow } from "../../electron/shared/agent-usage.js";
import { clampPercent } from "./usage-advice.js";
import type { UsagePace } from "./usage-pace.js";

const EDGE_PERCENT = 14;
const FLAG_MIN_PERCENT = 16;
const FLAG_MAX_PERCENT = 74;

export interface ChartPoint {
  x: number;
  y: number;
}

export interface CreditMarker {
  x: number;
  at: number;
}

export interface BurnChartLayout {
  /** Window start to reset, 0 to 100. */
  nowX: number;
  /** Percent from the top of the plot, so 100 % used is 0. */
  usedY: number;
  /** Used line from the window start to now: the recorded readings when there are enough, else a straight line. */
  curve: ChartPoint[];
  /** Reset credits that expire between now and the window's reset. */
  creditMarkers: CreditMarker[];
  startAt: number;
  nowAt: number;
  resetAt: number;
  projection?: { x: number; y: number; hitsLimit: boolean };
  runoutX?: number;
  runoutAt?: number;
  flagX?: number;
  labelPlacement: "above" | "right" | "left";
  showNowAxisLabel: boolean;
}

function labelPlacement(nowX: number, used: number): BurnChartLayout["labelPlacement"] {
  if (used > 86 && nowX >= EDGE_PERCENT) return "left";
  if (nowX < EDGE_PERCENT || used < EDGE_PERCENT) return nowX > 100 - 2 * EDGE_PERCENT ? "left" : "right";
  return "above";
}

function usedCurve(
  window: UsageWindow,
  startAt: number,
  durationMs: number,
  nowX: number,
  usedY: number,
): ChartPoint[] {
  const nowAt = startAt + (nowX / 100) * durationMs;
  const inside = (window.samples ?? [])
    .filter((sample) => Number.isFinite(sample.t) && Number.isFinite(sample.used))
    .filter((sample) => sample.t >= startAt && sample.t <= nowAt)
    .sort((a, b) => a.t - b.t)
    .map((sample) => ({
      x: clampPercent(((sample.t - startAt) / durationMs) * 100),
      y: 100 - clampPercent(sample.used),
    }));
  return inside.length >= 2
    ? [{ x: 0, y: 100 }, ...inside, { x: nowX, y: usedY }]
    : [
        { x: 0, y: 100 },
        { x: nowX, y: usedY },
      ];
}

/**
 * The window start and the current reading are always drawn. Locally recorded readings, when there are at least two
 * inside the window, bend the used line through them; otherwise nothing between the two is known.
 */
export function burnChartLayout(
  window: UsageWindow,
  pace: UsagePace,
  resetCredits?: UsageResetCredits,
): BurnChartLayout | undefined {
  if (pace.elapsedPercent == null || window.durationMinutes == null || window.resetsAt == null) return undefined;
  const durationMs = window.durationMinutes * 60_000;
  const startAt = window.resetsAt - durationMs;
  const nowX = clampPercent(pace.elapsedPercent);
  const used = clampPercent(window.usedPercent);
  let projection: BurnChartLayout["projection"];
  let runoutX: number | undefined;
  if (pace.state === "slow-down" && pace.reachesLimitAt != null) {
    runoutX = clampPercent(((pace.reachesLimitAt - startAt) / durationMs) * 100);
    projection = { x: runoutX, y: 0, hitsLimit: true };
  } else if (pace.projectedUsedPercent != null) {
    projection = { x: 100, y: 100 - clampPercent(pace.projectedUsedPercent), hitsLimit: false };
  }
  const nowAt = startAt + (nowX / 100) * durationMs;
  const creditMarkers = [...new Set(resetCredits?.expiresAt ?? [])]
    .filter((at) => Number.isFinite(at) && at > nowAt && at <= window.resetsAt!)
    .sort((a, b) => a - b)
    .map((at) => ({ x: clampPercent(((at - startAt) / durationMs) * 100), at }));
  return {
    nowX,
    usedY: 100 - used,
    curve: usedCurve(window, startAt, durationMs, nowX, 100 - used),
    creditMarkers,
    startAt,
    nowAt,
    resetAt: window.resetsAt,
    ...(projection ? { projection } : {}),
    ...(runoutX != null && pace.reachesLimitAt != null
      ? {
          runoutX,
          runoutAt: pace.reachesLimitAt,
          flagX: Math.min(FLAG_MAX_PERCENT, Math.max(FLAG_MIN_PERCENT, runoutX)),
        }
      : {}),
    labelPlacement: labelPlacement(nowX, used),
    showNowAxisLabel: nowX > EDGE_PERCENT && nowX < 100 - EDGE_PERCENT,
  };
}
