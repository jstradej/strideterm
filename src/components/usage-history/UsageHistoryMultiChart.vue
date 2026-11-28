<template>
  <div class="uh-multi">
    <div ref="wrap" class="uh-multi__wrap">
      <svg
        class="uh-multi__svg"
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
        </defs>

        <g class="uh-multi__grid">
          <template v-for="tick in Y_TICKS" :key="tick">
            <line :x1="M.left" :x2="M.left + plotW" :y1="y(tick)" :y2="y(tick)" :class="{ 'is-edge': tick === 0 }" />
            <text class="uh-multi__axis" :x="M.left - 8" :y="y(tick) + 3.5" text-anchor="end">{{ tick }}%</text>
          </template>
          <template v-for="tick in xTicks" :key="tick.t">
            <line
              class="uh-multi__xgrid"
              :class="{ 'is-major': tick.major }"
              :x1="x(tick.t)"
              :x2="x(tick.t)"
              :y1="M.top"
              :y2="M.top + plotH"
            />
            <text
              class="uh-multi__axis"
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
          <g v-for="line in drawn" :key="line.key" class="uh-multi__series" :style="{ '--c': line.color }">
            <template v-for="(segment, i) in line.segments" :key="i">
              <path v-if="segment.line" class="uh-multi__line" :d="segment.line" :data-series="line.key" />
              <circle v-if="segment.dot" class="uh-multi__dot" :cx="segment.dot.x" :cy="segment.dot.y" r="2.6" />
            </template>
          </g>
        </g>

        <g v-if="hover" class="uh-multi__hover" pointer-events="none">
          <line :x1="hover.x" :x2="hover.x" :y1="M.top" :y2="M.top + plotH" />
          <template v-for="row in hover.rows" :key="row.key">
            <circle v-if="row.used !== null" :cx="hover.x" :cy="y(row.used)" r="4" :style="{ '--c': row.color }" />
          </template>
        </g>

        <rect
          v-if="selection"
          class="uh-multi__selection"
          :x="selection.x"
          :y="M.top"
          :width="selection.w"
          :height="plotH"
        />

        <rect
          class="uh-multi__overlay"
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

      <div v-if="hover && !dragging" class="uh-multi__tip" :style="tipStyle" role="presentation">
        <div class="uh-multi__tip-time">{{ formatTime(hover.at) }}</div>
        <div v-for="row in hover.rows" :key="row.key" class="uh-multi__tip-row">
          <span class="uh-multi__swatch" :style="{ background: row.color }" />
          <span class="uh-multi__tip-name">{{ row.label }}</span>
          <b>{{ row.used === null ? "—" : pct(row.used) }}</b>
        </div>
      </div>
    </div>

    <ul class="uh-multi__legend" aria-label="Series shown">
      <li v-for="item in series" :key="item.key">
        <button
          type="button"
          class="uh-multi__toggle"
          :class="{ 'is-off': hidden.includes(item.key) }"
          :aria-pressed="!hidden.includes(item.key)"
          @click="emit('toggle', item.key)"
        >
          <span class="uh-multi__swatch" :style="{ background: item.color }" />
          <span>{{ item.label }}</span>
        </button>
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type { UsageHistoryPoint } from "../../../electron/shared/agent-usage.js";
import { formatTime } from "../../lib/usage-advice.js";
import {
  buildSegments,
  clampSpan,
  splitCycles,
  timeTicks,
  valueAtTime,
  Y_TICKS,
  type PathPoint,
  type Span,
} from "../../lib/usage-history.js";

export interface MultiChartSeries {
  key: string;
  label: string;
  color: string;
  points: UsageHistoryPoint[];
}

const props = defineProps<{
  series: MultiChartSeries[];
  hidden: string[];
  view: Span;
  gapMs: number;
  label: string;
}>();
const emit = defineEmits<{
  (e: "zoom", span: Span): void;
  (e: "reset-zoom"): void;
  (e: "resize", width: number): void;
  (e: "toggle", key: string): void;
}>();

const M = { left: 42, right: 16, top: 14, bottom: 28 };
const MIN_ZOOM_MS = 5 * 60_000;
const DRAG_THRESHOLD_PX = 6;

const clipId = `uh-${Math.random().toString(36).slice(2, 7)}-clip`;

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

const xTicks = computed(() => timeTicks(props.view, Math.max(2, Math.floor(plotW.value / 90))));
const visible = computed(() => props.series.filter((item) => !props.hidden.includes(item.key)));

function linePath(points: PathPoint[]): string {
  return points.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.used).toFixed(1)}`).join("");
}

const drawn = computed(() =>
  visible.value.map((item) => ({
    key: item.key,
    color: item.color,
    segments: buildSegments(splitCycles(item.points), { gapMs: props.gapMs, mode: "step" }).map((segment) =>
      segment.points.length === 1
        ? { dot: { x: x(segment.points[0]!.t), y: y(segment.points[0]!.used) } }
        : { line: linePath(segment.points) },
    ),
  })),
);

const hoverTime = ref<number | null>(null);
const hover = computed(() => {
  const at = hoverTime.value;
  if (at === null) return null;
  return {
    at,
    x: x(at),
    rows: visible.value.map((item) => ({
      key: item.key,
      label: item.label,
      color: item.color,
      used: valueAtTime(item.points, at, props.gapMs),
    })),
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
  return { x: Math.min(dragStartX, dragX.value), w: Math.abs(dragX.value - dragStartX) };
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
</script>

<style scoped>
.uh-multi {
  display: flex;
  flex: 1 0 auto;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.uh-multi__svg,
.uh-multi__tip {
  font-family: var(--usage-mono, monospace);
}
.uh-multi__wrap {
  position: relative;
  flex: 1 1 0;
  width: 100%;
  min-width: 0;
  min-height: 220px;
  user-select: none;
}
.uh-multi__svg {
  position: absolute;
  inset: 0;
  display: block;
  overflow: visible;
}
.uh-multi__svg:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: 4px;
}
.uh-multi__grid line {
  stroke: var(--border);
  stroke-width: 1;
}
.uh-multi__grid line.is-edge {
  stroke: rgba(var(--tint), 0.22);
}
.uh-multi__grid .uh-multi__xgrid {
  stroke: rgba(var(--tint), 0.05);
}
.uh-multi__grid .uh-multi__xgrid.is-major {
  stroke: rgba(var(--tint), 0.12);
}
.uh-multi__axis {
  fill: var(--muted);
  font-size: 10px;
}
.uh-multi__axis.is-major {
  fill: var(--text);
}
.uh-multi__line {
  fill: none;
  stroke: var(--c);
  stroke-width: 1.8;
  stroke-linejoin: round;
  stroke-linecap: round;
}
.uh-multi__dot {
  fill: var(--c);
}
.uh-multi__hover line {
  stroke: var(--text);
  stroke-width: 1;
  opacity: 0.45;
}
.uh-multi__hover circle {
  fill: var(--surface-pane);
  stroke: var(--c);
  stroke-width: 2;
}
.uh-multi__selection {
  fill: var(--accent);
  fill-opacity: 0.14;
  stroke: var(--accent);
  stroke-opacity: 0.6;
  pointer-events: none;
}
.uh-multi__overlay {
  fill: transparent;
  touch-action: none;
}
.uh-multi__overlay.is-zoomable {
  cursor: crosshair;
}
.uh-multi__tip {
  position: absolute;
  z-index: 2;
  min-width: 200px;
  max-width: 320px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--menu-bg, var(--surface-pane-raised));
  box-shadow: var(--shadow);
  color: var(--text);
  font-size: 11px;
  pointer-events: none;
}
.uh-multi__tip-time {
  margin-bottom: 4px;
  color: var(--muted);
}
.uh-multi__tip-row {
  display: flex;
  align-items: center;
  gap: 7px;
  line-height: 1.7;
}
.uh-multi__tip-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--muted);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.uh-multi__tip-row b {
  color: var(--text);
  font-weight: 600;
}
.uh-multi__swatch {
  flex: none;
  width: 10px;
  height: 10px;
  border-radius: 3px;
}
.uh-multi__legend {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.uh-multi__toggle {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 13px;
  background: var(--surface-control);
  color: var(--text);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.uh-multi__toggle:hover {
  border-color: var(--accent);
}
.uh-multi__toggle:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
.uh-multi__toggle.is-off {
  color: var(--muted);
  text-decoration: line-through;
}
.uh-multi__toggle.is-off .uh-multi__swatch {
  opacity: 0.3;
}
</style>
