<template>
  <div ref="wrap" class="uh-chart" :style="{ '--c': color }">
    <svg
      class="uh-chart__svg"
      :width="width"
      :height="height"
      :viewBox="`0 0 ${width} ${height}`"
      role="img"
      :aria-label="label"
      tabindex="0"
    >
      <defs>
        <clipPath :id="clipId">
          <rect :x="M.left" :y="M.top" :width="plotW" :height="plotH" />
        </clipPath>
        <linearGradient :id="fillId" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="var(--c)" stop-opacity="0.34" />
          <stop offset="1" stop-color="var(--c)" stop-opacity="0.04" />
        </linearGradient>
      </defs>

      <g :clip-path="`url(#${clipId})`">
        <rect
          v-for="band in bands"
          :key="band.key"
          class="uh-chart__band"
          :x="band.x"
          :y="M.top"
          :width="band.w"
          :height="plotH"
        />
      </g>

      <g class="uh-chart__grid">
        <template v-for="tick in Y_TICKS" :key="tick">
          <line :x1="M.left" :x2="M.left + plotW" :y1="y(tick)" :y2="y(tick)" :class="{ 'is-edge': tick === 0 }" />
          <text class="uh-chart__axis" :x="M.left - 8" :y="y(tick) + 3.5" text-anchor="end">{{ tick }}%</text>
        </template>
        <template v-for="tick in xTicks" :key="tick.t">
          <line
            class="uh-chart__xgrid"
            :class="{ 'is-major': tick.major }"
            :x1="x(tick.t)"
            :x2="x(tick.t)"
            :y1="M.top"
            :y2="M.top + plotH"
          />
          <text
            class="uh-chart__axis"
            :class="{ 'is-major': tick.major }"
            :x="x(tick.t)"
            :y="M.top + plotH + 17"
            text-anchor="middle"
          >
            {{ tick.label }}
          </text>
        </template>
      </g>

      <g :clip-path="`url(#${clipId})`">
        <line
          v-for="line in paceLines"
          :key="`p${line.key}`"
          class="uh-chart__pace"
          :x1="x(line.t0)"
          :y1="y(line.y0)"
          :x2="x(line.t1)"
          :y2="y(line.y1)"
        />
        <template v-for="segment in drawn" :key="segment.key">
          <path v-if="segment.area" class="uh-chart__area" :d="segment.area" :fill="`url(#${fillId})`" />
          <path v-if="segment.line" class="uh-chart__line" :d="segment.line" />
          <circle v-if="segment.dot" class="uh-chart__dot" :cx="segment.dot.x" :cy="segment.dot.y" r="2.6" />
        </template>
      </g>

      <g v-for="reset in resetMarks" :key="`r${reset.at}`" class="uh-chart__reset">
        <line :x1="reset.x" :x2="reset.x" :y1="M.top" :y2="M.top + plotH" />
        <text :x="reset.x + 4" :y="M.top + 10">reset</text>
      </g>

      <g v-if="hover" class="uh-chart__hover" pointer-events="none">
        <line :x1="hover.x" :x2="hover.x" :y1="M.top" :y2="M.top + plotH" />
        <circle :cx="hover.x" :cy="hover.y" r="4.5" />
      </g>

      <rect
        v-if="selection"
        class="uh-chart__selection"
        :x="selection.x"
        :y="M.top"
        :width="selection.w"
        :height="plotH"
      />

      <rect
        class="uh-chart__overlay"
        :class="{ 'is-zoomable': !dragging }"
        :x="M.left"
        :y="M.top"
        :width="plotW"
        :height="plotH"
        @pointerdown="onDown"
        @pointermove="onMove"
        @pointerup="onUp"
        @pointercancel="cancelDrag"
        @pointerleave="onLeave"
        @dblclick="emit('reset-zoom')"
      />
    </svg>

    <div v-if="hover && !dragging" class="uh-chart__tip" :style="tipStyle" role="presentation">
      <div class="uh-chart__tip-time">{{ formatTime(hover.at) }}</div>
      <div class="uh-chart__tip-used">{{ pct(hover.point.used) }} used</div>
      <div v-if="hover.change !== null" class="uh-chart__tip-row">
        <span>Since previous check</span>
        <b :class="{ 'is-up': hover.change > 0 }">{{ signed(hover.change) }}</b>
      </div>
      <div v-if="hover.point.resetsAt !== null" class="uh-chart__tip-row">
        <span>Cycle resets</span>
        <b>{{ formatMoment(hover.point.resetsAt, hover.at) }}</b>
      </div>
      <div v-if="hover.point.credits" class="uh-chart__tip-row">
        <span>Reset credits</span>
        <b>{{ hover.point.credits }}</b>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type { UsageHistoryPoint } from "../../../electron/shared/agent-usage.js";
import { formatMoment, formatTime } from "../../lib/usage-advice.js";
import {
  buildSegments,
  changeSincePrevious,
  clampSpan,
  cycleEnd,
  cycleStart,
  nearestPointIndex,
  paceLine,
  splitCycles,
  timeTicks,
  Y_TICKS,
  type PathPoint,
  type Span,
} from "../../lib/usage-history.js";

const props = defineProps<{
  points: UsageHistoryPoint[];
  view: Span;
  durationMs?: number;
  gapMs: number;
  color: string;
  label: string;
}>();
const emit = defineEmits<{
  (e: "zoom", span: Span): void;
  (e: "reset-zoom"): void;
  (e: "resize", width: number): void;
}>();

const M = { left: 42, right: 16, top: 14, bottom: 28 };
const MIN_ZOOM_MS = 5 * 60_000;
const DRAG_THRESHOLD_PX = 6;

const id = `uh-${Math.random().toString(36).slice(2, 7)}`;
const clipId = `${id}-clip`;
const fillId = `${id}-fill`;

const wrap = ref<HTMLElement | null>(null);
const width = ref(900);
const height = ref(300);
const plotW = computed(() => Math.max(40, width.value - M.left - M.right));
const plotH = computed(() => Math.max(60, height.value - M.top - M.bottom));

let observer: ResizeObserver | undefined;
function measure(rect?: DOMRectReadOnly): void {
  const w = Math.floor(rect?.width ?? wrap.value?.clientWidth ?? 0);
  const h = Math.floor(rect?.height ?? wrap.value?.clientHeight ?? 0);
  if (h > 0) height.value = h;
  if (w > 0 && w !== width.value) {
    width.value = w;
    emit("resize", plotW.value);
  }
}
onMounted(() => {
  measure();
  emit("resize", plotW.value);
  if (typeof ResizeObserver !== "undefined" && wrap.value) {
    observer = new ResizeObserver((entries) => measure(entries[0]?.contentRect));
    observer.observe(wrap.value);
  }
});
onBeforeUnmount(() => observer?.disconnect());

const span = computed(() => Math.max(1, props.view.to - props.view.from));
const x = (t: number) => M.left + ((t - props.view.from) / span.value) * plotW.value;
const y = (used: number) => M.top + plotH.value * (1 - Math.max(0, Math.min(100, used)) / 100);
const timeAt = (px: number) => props.view.from + ((px - M.left) / plotW.value) * span.value;

const cycles = computed(() => splitCycles(props.points));
const xTicks = computed(() => timeTicks(props.view, Math.max(2, Math.floor(plotW.value / 90))));

const bands = computed(() =>
  cycles.value
    .filter((cycle) => cycle.index % 2 === 1)
    .map((cycle) => {
      const from = Math.max(cycleStart(cycle, props.durationMs), props.view.from);
      const to = Math.min(cycleEnd(cycle), props.view.to);
      return { key: cycle.index, x: x(from), w: Math.max(0, x(to) - x(from)), ok: to > from };
    })
    .filter((band) => band.ok),
);

const paceLines = computed(() =>
  cycles.value.flatMap((cycle) => {
    const line = paceLine(cycle, props.durationMs, props.view);
    return line ? [{ key: cycle.index, ...line }] : [];
  }),
);

const resetMarks = computed(() =>
  cycles.value
    .filter((cycle) => cycle.resetsAt !== null && cycle.resetsAt > props.view.from && cycle.resetsAt < props.view.to)
    .map((cycle) => ({ at: cycle.resetsAt!, x: x(cycle.resetsAt!) })),
);

function linePath(points: PathPoint[]): string {
  return points.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.used).toFixed(1)}`).join("");
}

const drawn = computed(() => {
  const base = y(0);
  return buildSegments(cycles.value, { gapMs: props.gapMs, mode: "linear" }).map((segment, i) => {
    const pts = segment.points;
    if (pts.length === 1) return { key: i, dot: { x: x(pts[0]!.t), y: y(pts[0]!.used) } };
    const line = linePath(pts);
    const area = `${line}L${x(pts[pts.length - 1]!.t).toFixed(1)},${base}L${x(pts[0]!.t).toFixed(1)},${base}Z`;
    return { key: i, line, area };
  });
});

const hoverTime = ref<number | null>(null);
const hover = computed(() => {
  if (hoverTime.value === null) return null;
  const index = nearestPointIndex(props.points, hoverTime.value);
  if (index < 0) return null;
  const point = props.points[index]!;
  const at = Math.max(point.t, Math.min(point.until, hoverTime.value));
  return {
    point,
    at,
    x: x(at),
    y: y(point.used),
    change: changeSincePrevious(cycles.value, point),
  };
});

const tipStyle = computed(() => {
  const h = hover.value;
  if (!h) return {};
  const flip = h.x > width.value * 0.62;
  return {
    top: `${M.top + 6}px`,
    ...(flip ? { right: `${width.value - h.x + 14}px` } : { left: `${h.x + 14}px` }),
  };
});

let dragStartX: number | null = null;
const dragX = ref<number | null>(null);
const dragging = computed(() => dragX.value !== null && dragStartX !== null && Math.abs(dragX.value - dragStartX) > 2);
const selection = computed(() => {
  if (!dragging.value || dragStartX === null || dragX.value === null) return null;
  const a = Math.min(dragStartX, dragX.value);
  return { x: a, w: Math.abs(dragX.value - dragStartX) };
});

function localX(event: PointerEvent): number {
  const rect = (event.currentTarget as SVGElement).ownerSVGElement?.getBoundingClientRect();
  const px = event.clientX - (rect?.left ?? 0);
  return Math.max(M.left, Math.min(M.left + plotW.value, px));
}

function onDown(event: PointerEvent): void {
  if (event.button !== 0) return;
  dragStartX = localX(event);
  dragX.value = dragStartX;
  (event.currentTarget as Element).setPointerCapture?.(event.pointerId);
}
function onMove(event: PointerEvent): void {
  const px = localX(event);
  if (dragStartX !== null) dragX.value = px;
  hoverTime.value = timeAt(px);
}
function onUp(event: PointerEvent): void {
  const start = dragStartX;
  const end = localX(event);
  cancelDrag();
  if (start === null || Math.abs(end - start) < DRAG_THRESHOLD_PX) return;
  const a = timeAt(Math.min(start, end));
  const b = timeAt(Math.max(start, end));
  emit("zoom", clampSpan({ from: a, to: b }, props.view, MIN_ZOOM_MS));
}
function cancelDrag(): void {
  dragStartX = null;
  dragX.value = null;
}
function onLeave(): void {
  if (dragStartX === null) hoverTime.value = null;
}

const pct = (value: number) => `${Math.round(value)}%`;
const signed = (value: number) => `${Math.round(value) > 0 ? "+" : ""}${Math.round(value)}%`;
</script>

<style scoped>
.uh-chart {
  position: relative;
  flex: 1 1 0;
  width: 100%;
  min-width: 0;
  min-height: 220px;
  font-family: var(--usage-mono, monospace);
  user-select: none;
}
.uh-chart__svg {
  position: absolute;
  inset: 0;
  display: block;
  overflow: visible;
}
.uh-chart__svg:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: 4px;
}
.uh-chart__band {
  fill: rgba(var(--tint), 0.04);
}
.uh-chart__grid line {
  stroke: var(--border);
  stroke-width: 1;
}
.uh-chart__grid line.is-edge {
  stroke: rgba(var(--tint), 0.22);
}
.uh-chart__grid .uh-chart__xgrid {
  stroke: rgba(var(--tint), 0.05);
}
.uh-chart__grid .uh-chart__xgrid.is-major {
  stroke: rgba(var(--tint), 0.12);
}
.uh-chart__axis {
  fill: var(--muted);
  font-size: 10px;
}
.uh-chart__axis.is-major {
  fill: var(--text);
}
.uh-chart__pace {
  stroke: var(--muted);
  stroke-width: 1;
  stroke-dasharray: 1 4;
  stroke-linecap: round;
  opacity: 0.7;
}
.uh-chart__area {
  stroke: none;
}
.uh-chart__line {
  fill: none;
  stroke: var(--c);
  stroke-width: 1.8;
  stroke-linejoin: round;
  stroke-linecap: round;
}
.uh-chart__dot {
  fill: var(--c);
}
.uh-chart__reset line {
  stroke: var(--muted);
  stroke-width: 1;
  stroke-dasharray: 4 3;
}
.uh-chart__reset text {
  fill: var(--muted);
  font-size: 10px;
}
.uh-chart__hover line {
  stroke: var(--text);
  stroke-width: 1;
  opacity: 0.45;
}
.uh-chart__hover circle {
  fill: var(--surface-pane);
  stroke: var(--c);
  stroke-width: 2;
}
.uh-chart__selection {
  fill: var(--c);
  fill-opacity: 0.14;
  stroke: var(--c);
  stroke-opacity: 0.6;
  pointer-events: none;
}
.uh-chart__overlay {
  fill: transparent;
  touch-action: none;
}
.uh-chart__overlay.is-zoomable {
  cursor: crosshair;
}
.uh-chart__tip {
  position: absolute;
  z-index: 2;
  min-width: 190px;
  max-width: 280px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--menu-bg, var(--surface-pane-raised));
  box-shadow: var(--shadow);
  color: var(--text);
  font-size: 11px;
  pointer-events: none;
}
.uh-chart__tip-time {
  color: var(--muted);
}
.uh-chart__tip-used {
  margin: 2px 0 5px;
  color: var(--c);
  font-size: 15px;
  font-weight: 600;
}
.uh-chart__tip-row {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  color: var(--muted);
  line-height: 1.6;
}
.uh-chart__tip-row b {
  color: var(--text);
  font-weight: 500;
}
.uh-chart__tip-row b.is-up {
  color: var(--status-paused);
}
</style>
