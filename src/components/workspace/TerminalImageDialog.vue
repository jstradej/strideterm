<template>
  <Teleport to="body">
    <dialog
      ref="dialog"
      class="terminal-image"
      aria-label="Terminal image"
      aria-modal="true"
      @cancel.prevent="emit('close')"
      @keydown.stop="keydown"
      @wheel.prevent.stop="wheel"
    >
      <header>
        <span class="dimensions">{{ width }} × {{ height }}</span>
        <button
          type="button"
          aria-label="Zoom out"
          title="Zoom out (−)"
          :disabled="scale <= minimum"
          @click="zoom(scale / 1.25)"
        >
          <Minus :size="17" />
        </button>
        <output>{{ Math.round(scale * 100) }}%</output>
        <button
          type="button"
          aria-label="Zoom in"
          title="Zoom in (+)"
          :disabled="scale >= MAX_SCALE"
          @click="zoom(scale * 1.25)"
        >
          <Plus :size="17" />
        </button>
        <button type="button" title="Fit to window (0)" :aria-pressed="fitted" @click="fit">Fit</button>
        <button type="button" title="Actual size (1)" :aria-pressed="!fitted && scale === 1" @click="actual">
          1:1
        </button>
        <button type="button" aria-label="Close image" title="Close (Esc)" autofocus @click="emit('close')">
          <X :size="18" />
        </button>
      </header>
      <div
        ref="stage"
        class="viewport"
        :class="{ pannable: limitX || limitY }"
        @pointerdown="start"
        @pointermove="move"
        @lostpointercapture="pointers.delete($event.pointerId)"
        @dblclick.prevent="toggleZoom"
      >
        <canvas
          ref="canvas"
          :width="width"
          :height="height"
          :style="{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px) scale(${scale})` }"
        />
      </div>
    </dialog>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { Minus, Plus, X } from "@lucide/vue";
import { isTextEntryTarget } from "../../lib/text-entry.js";
import { useNotificationStore } from "../../stores/notifications.js";

const props = defineProps<{ source: HTMLImageElement | HTMLCanvasElement }>();
const emit = defineEmits<{ close: [] }>();
const notifications = useNotificationStore();
const dialog = ref<HTMLDialogElement>();
const stage = ref<HTMLDivElement>();
const canvas = ref<HTMLCanvasElement>();
const width = props.source instanceof HTMLImageElement ? props.source.naturalWidth : props.source.width;
const height = props.source instanceof HTMLImageElement ? props.source.naturalHeight : props.source.height;
const MAX_SCALE = 16;
const scale = ref(1);
const fitted = ref(true);
const x = ref(0);
const y = ref(0);
const availableWidth = ref(0);
const availableHeight = ref(0);
const fitScale = computed(() => Math.min(availableWidth.value / width, availableHeight.value / height, 8));
const minimum = computed(() => Math.min(0.125, fitScale.value));
const limitX = computed(() => Math.max(0, (width * scale.value - availableWidth.value) / 2));
const limitY = computed(() => Math.max(0, (height * scale.value - availableHeight.value) / 2));

function pan(left: number, top: number) {
  x.value = Math.max(-limitX.value, Math.min(left, limitX.value));
  y.value = Math.max(-limitY.value, Math.min(top, limitY.value));
}

function fit() {
  fitted.value = true;
  scale.value = fitScale.value;
  pan(0, 0);
}

function actual() {
  zoom(1);
  pan(0, 0);
}

type Point = { x: number; y: number };
function relative(event: MouseEvent): Point {
  const box = stage.value!.getBoundingClientRect();
  return { x: event.clientX - box.left - box.width / 2, y: event.clientY - box.top - box.height / 2 };
}

// Keep the image point under the pointer (or the midpoint of a pinch) stationary.
function zoom(next: number, anchor: Point = { x: 0, y: 0 }, target = anchor) {
  const before = scale.value;
  scale.value = Math.max(minimum.value, Math.min(next, MAX_SCALE));
  fitted.value = false;
  const ratio = scale.value / before;
  pan(target.x + (x.value - anchor.x) * ratio, target.y + (y.value - anchor.y) * ratio);
}

function wheel(event: WheelEvent) {
  if (!event.deltaY) return;
  const delta = event.deltaY * (event.deltaMode ? 30 : 1);
  const factor = Math.exp(Math.max(-0.5, Math.min(0.5, -delta * (event.ctrlKey ? 0.01 : 0.0025))));
  zoom(scale.value * factor, relative(event));
}

function toggleZoom(event: MouseEvent) {
  if (!fitted.value) fit();
  else zoom(Math.max(1, scale.value * 2), relative(event));
}

const pointers = new Map<number, Point>();
function start(event: PointerEvent) {
  if (event.button !== 0 || pointers.size >= 2) return;
  stage.value!.setPointerCapture(event.pointerId);
  pointers.set(event.pointerId, relative(event));
}

function move(event: PointerEvent) {
  const previous = pointers.get(event.pointerId);
  if (!previous) return;
  const current = relative(event);
  pointers.set(event.pointerId, current);
  if (pointers.size === 1) {
    pan(x.value + current.x - previous.x, y.value + current.y - previous.y);
    return;
  }
  const other = [...pointers.values()].find((point) => point !== current)!;
  const distance = (point: Point) => Math.hypot(point.x - other.x, point.y - other.y);
  const middle = (point: Point) => ({ x: (point.x + other.x) / 2, y: (point.y + other.y) / 2 });
  if (distance(previous) > 1)
    zoom((scale.value * distance(current)) / distance(previous), middle(previous), middle(current));
}

function keydown(event: KeyboardEvent) {
  if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing || isTextEntryTarget(event.target)) return;
  switch (event.key) {
    case "+":
    case "=":
      zoom(scale.value * 1.25);
      break;
    case "-":
      zoom(scale.value / 1.25);
      break;
    case "0":
      fit();
      break;
    case "1":
      actual();
      break;
    case "ArrowLeft":
      pan(x.value + 60, y.value);
      break;
    case "ArrowRight":
      pan(x.value - 60, y.value);
      break;
    case "ArrowUp":
      pan(x.value, y.value + 60);
      break;
    case "ArrowDown":
      pan(x.value, y.value - 60);
      break;
    default:
      return;
  }
  event.preventDefault();
}

function resize() {
  availableWidth.value = Math.max(1, stage.value!.clientWidth - 24);
  availableHeight.value = Math.max(1, stage.value!.clientHeight - 24);
  if (fitted.value) fit();
  else pan(x.value, y.value);
}

const observer = new ResizeObserver(resize);
onMounted(() => {
  // Snapshot once. The terminal may redraw, evict or move its image while the dialog is open.
  try {
    const context = canvas.value!.getContext("2d");
    if (!context) throw new Error("Canvas unavailable.");
    context.drawImage(props.source, 0, 0);
    dialog.value!.showModal();
    resize();
    observer.observe(stage.value!);
  } catch (error) {
    emit("close");
    notifications.showError("Could not display the terminal image", error);
  }
});

onBeforeUnmount(() => {
  observer.disconnect();
  dialog.value?.close();
});
</script>

<style scoped>
.terminal-image {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100dvh;
  max-width: none;
  max-height: none;
  padding: 0;
  margin: 0;
  border: 0;
  background: var(--bg);
  color: var(--text);
  overflow: hidden;
  overscroll-behavior: contain;
  user-select: none;
}
.terminal-image[open] {
  display: flex;
  flex-direction: column;
}
header {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: max(6px, env(safe-area-inset-top)) 8px 6px;
  border-bottom: 1px solid var(--border);
  background: var(--panel-elevated);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.dimensions {
  margin-right: auto;
  margin-left: 8px;
  color: var(--muted);
}
output {
  min-width: 6ch;
  text-align: center;
}
button {
  display: grid;
  place-items: center;
  min-width: 40px;
  min-height: 40px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  font: inherit;
  color: inherit;
  background: var(--panel);
  cursor: pointer;
}
button:last-child {
  margin-left: auto;
}
button[aria-pressed="true"],
button:hover {
  background: color-mix(in srgb, var(--accent) 15%, var(--panel));
  border-color: var(--accent);
}
button:disabled {
  opacity: 0.5;
  cursor: default;
}
.viewport {
  flex: 1;
  min-height: 0;
  position: relative;
  overflow: hidden;
  touch-action: none;
  cursor: zoom-in;
}
.viewport.pannable {
  cursor: grab;
}
.viewport.pannable:active {
  cursor: grabbing;
}
canvas {
  position: absolute;
  left: 50%;
  top: 50%;
  max-width: none;
  max-height: none;
  box-shadow: 0 3px 20px #0002;
}
@media (max-width: 480px) {
  .dimensions {
    display: none;
  }
}
</style>
