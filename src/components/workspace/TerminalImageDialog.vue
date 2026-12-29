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
        <!-- Keep focus in the dialog when the clicked control becomes unavailable.
             A disabled button drops focus and Firefox sends the next arrows to the page. -->
        <div v-if="gallery.images.length > 1" class="navigation">
          <button
            type="button"
            aria-label="Previous image"
            title="Previous image (←)"
            :aria-disabled="index === 0"
            @click="show(index - 1)"
          >
            <ChevronLeft :size="18" />
          </button>
          <span aria-live="polite">{{ index + 1 }} / {{ gallery.images.length }}</span>
          <button
            type="button"
            aria-label="Next image"
            title="Next image (→)"
            :aria-disabled="index === gallery.images.length - 1"
            @click="show(index + 1)"
          >
            <ChevronRight :size="18" />
          </button>
        </div>
        <span class="dimensions">{{ width }} × {{ height }}</span>
        <div class="zoom">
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
        </div>
        <div class="actions">
          <button
            v-if="canCopy"
            type="button"
            aria-label="Copy image"
            title="Copy image (Ctrl/Cmd+C)"
            :aria-disabled="loading || exporting"
            @click="exportPng('copy')"
          >
            <Copy :size="17" />
          </button>
          <button
            v-if="canDownload"
            type="button"
            aria-label="Save PNG"
            title="Save PNG (Ctrl/Cmd+S)"
            :aria-disabled="loading || exporting"
            @click="exportPng('save')"
          >
            <Download :size="17" />
          </button>
          <button
            v-if="shareFile"
            type="button"
            aria-label="Share PNG"
            title="Share PNG"
            :aria-disabled="exporting"
            @click="exportPng('share')"
          >
            <Share2 :size="17" />
          </button>
          <button type="button" aria-label="Close image" title="Close (Esc)" autofocus @click="emit('close')">
            <X :size="18" />
          </button>
        </div>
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
          v-show="!loading"
          ref="canvas"
          :style="{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px) scale(${scale})` }"
        />
      </div>
      <span v-if="message" class="feedback" role="status">{{ message }}</span>
    </dialog>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { ChevronLeft, ChevronRight, Copy, Download, Minus, Plus, Share2, X } from "@lucide/vue";
import type { TerminalGallery } from "../../app/terminal-gallery.js";
import { saveBlobAsDownload } from "../../lib/attachment-download.js";
import { isTextEntryTarget } from "../../lib/text-entry.js";
import { useNotificationStore } from "../../stores/notifications.js";

const props = defineProps<{ gallery: TerminalGallery }>();
const emit = defineEmits<{ close: [] }>();
const notifications = useNotificationStore();
const dialog = ref<HTMLDialogElement>();
const stage = ref<HTMLDivElement>();
const canvas = ref<HTMLCanvasElement>();
const index = ref(props.gallery.index);
const loading = ref(true);
const width = ref(1);
const height = ref(1);
const MAX_SCALE = 16;
const scale = ref(1);
const fitted = ref(true);
const x = ref(0);
const y = ref(0);
const availableWidth = ref(0);
const availableHeight = ref(0);
const fitScale = computed(() => Math.min(availableWidth.value / width.value, availableHeight.value / height.value, 8));
const minimum = computed(() => Math.min(0.125, fitScale.value));
const limitX = computed(() => Math.max(0, (width.value * scale.value - availableWidth.value) / 2));
const limitY = computed(() => Math.max(0, (height.value * scale.value - availableHeight.value) / 2));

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

// main.ts installs a text-only clipboard shim on insecure HTTP clients. It
// silently ignores PNGs, so require a real clipboard before offering Copy.
const canCopy =
  window.isSecureContext &&
  typeof Clipboard !== "undefined" &&
  navigator.clipboard instanceof Clipboard &&
  typeof navigator.clipboard.write === "function" &&
  typeof ClipboardItem !== "undefined" &&
  (!ClipboardItem.supports || ClipboardItem.supports("image/png"));
const canDownload =
  typeof window.StridetermHost?.postMessage !== "function" && "download" in document.createElement("a");
const shareFile = ref<File>();
const exporting = ref(false);
const message = ref("");
let messageTimer: ReturnType<typeof setTimeout> | undefined;

function feedback(text: string) {
  clearTimeout(messageTimer);
  message.value = text;
  if (text) messageTimer = setTimeout(() => (message.value = ""), 3000);
}

function png(source: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    source.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Could not encode the image as PNG."))),
      "image/png",
    );
  });
}

function filename(position: number) {
  return `terminal-image-${position + 1}.png`;
}

// The phone app's WebView cannot download a blob URL. Prepare a file there
// so the share sheet can open synchronously from the next tap.
async function prepareShare(source: HTMLCanvasElement, position: number) {
  if (canDownload || !navigator.share || !navigator.canShare) return;
  try {
    const file = new File([await png(source)], filename(position), { type: "image/png" });
    if (canvas.value && index.value === position && navigator.canShare({ files: [file] })) shareFile.value = file;
  } catch {
    // Background capability check. Leave Share hidden if the WebView cannot handle this file.
  }
}

async function exportPng(action: "copy" | "save" | "share") {
  const source = canvas.value;
  if (!source || loading.value || exporting.value) return;
  const position = index.value;
  exporting.value = true;
  feedback("");
  try {
    if (action === "copy") {
      // WebKit requires write() in the user gesture, before PNG encoding completes.
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png(source) })]);
      if (canvas.value && index.value === position) feedback("Image copied");
    } else if (action === "save") {
      saveBlobAsDownload(await png(source), filename(position));
    } else if (shareFile.value) {
      await navigator.share({ files: [shareFile.value] });
    }
  } catch (error) {
    if (action === "share" && error instanceof DOMException && error.name === "AbortError") return;
    const failure = `Could not ${action} the image`;
    if (canvas.value) feedback(failure);
    notifications.showError(failure, error);
  } finally {
    exporting.value = false;
  }
}

function keydown(event: KeyboardEvent) {
  if (event.altKey || event.isComposing || isTextEntryTarget(event.target)) return;
  if (event.ctrlKey || event.metaKey) {
    const key = event.key.toLowerCase();
    if (event.shiftKey || (key !== "c" && key !== "s")) return;
    event.preventDefault();
    if (event.repeat) return;
    if (key === "c" && canCopy) void exportPng("copy");
    else if (key === "s" && canDownload) void exportPng("save");
    else if (key === "s" && shareFile.value) void exportPng("share");
    else feedback(key === "c" ? "Image clipboard unavailable" : "Saving unavailable on this device");
    return;
  }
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
    case "ArrowRight": {
      const direction = event.key === "ArrowLeft" ? -1 : 1;
      if (props.gallery.images.length > 1 && !event.shiftKey) void show(index.value + direction);
      else pan(x.value - direction * 60, y.value);
      break;
    }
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

async function show(position: number) {
  const source = props.gallery.images[position];
  if (!source) return;
  index.value = position;
  shareFile.value = undefined;
  feedback("");
  pointers.clear();
  loading.value = true;
  try {
    if (source instanceof HTMLImageElement && !source.naturalWidth) await source.decode();
    // A rapid key repeat can select a different image during decoding.
    if (!canvas.value || index.value !== position) return;
    width.value = canvas.value.width = source instanceof HTMLImageElement ? source.naturalWidth : source.width;
    height.value = canvas.value.height = source instanceof HTMLImageElement ? source.naturalHeight : source.height;
    const context = canvas.value.getContext("2d");
    if (!context) throw new Error("Canvas unavailable.");
    context.drawImage(source, 0, 0);
    fit();
    loading.value = false;
    void prepareShare(canvas.value, position);
  } catch (error) {
    if (!canvas.value || index.value !== position) return;
    emit("close");
    notifications.showError("Could not display the terminal image", error);
  }
}

const observer = new ResizeObserver(resize);
onMounted(() => {
  dialog.value!.showModal();
  resize();
  observer.observe(stage.value!);
  void show(index.value);
});

onBeforeUnmount(() => {
  clearTimeout(messageTimer);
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
header,
.navigation,
.zoom,
.actions {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
}
header {
  flex-wrap: wrap;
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
.actions {
  margin-left: auto;
}
button[aria-pressed="true"],
button:hover {
  background: color-mix(in srgb, var(--accent) 15%, var(--panel));
  border-color: var(--accent);
}
button:disabled,
button[aria-disabled="true"] {
  opacity: 0.5;
  cursor: default;
}
.feedback {
  position: absolute;
  bottom: max(16px, env(safe-area-inset-bottom));
  left: 50%;
  transform: translateX(-50%);
  background: var(--panel-elevated);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 14px;
  font-size: 13px;
  text-align: center;
  pointer-events: none;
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
@media (max-width: 740px) {
  .dimensions {
    display: none;
  }
}
@media (max-width: 620px) {
  .zoom {
    order: 1;
    flex-basis: 100%;
  }
}
</style>
