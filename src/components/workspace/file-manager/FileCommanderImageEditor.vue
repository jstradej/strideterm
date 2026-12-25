<template>
  <section ref="editor" class="fcie" tabindex="-1" aria-label="Image annotation editor" @keydown="onKeyDown">
    <header class="fcie__title">
      <span class="fcie__name" :title="name">
        Annotate {{ name }}<span v-if="dirty" aria-label="Unsaved changes"> ●</span>
      </span>
      <button
        type="button"
        aria-label="Close image editor"
        :title="isMobileViewport ? 'Close' : 'Close (F4)'"
        @click="$emit('close')"
      >
        ×
      </button>
    </header>

    <div class="fcie__tools" role="group" aria-label="Annotation tools">
      <button
        v-for="tool in tools"
        :key="tool.id"
        type="button"
        :aria-pressed="activeTool === tool.id"
        :title="`${tool.hint} (${tool.key.toUpperCase()})`"
        :aria-keyshortcuts="tool.key.toUpperCase()"
        @click="selectTool(tool.id)"
      >
        <component :is="tool.icon" :size="14" aria-hidden="true" />
        {{ tool.label }}
      </button>
    </div>

    <div class="fcie__tools" role="group" aria-label="Annotation options">
      <label>Color <input v-model="color" title="Choose the color for new annotations" type="color" /></label>
      <label>
        Size
        <CustomSelect
          v-model="size"
          aria-label="Size"
          title="Set stroke width or text size for the next annotation"
          :options="[
            { value: 2, label: 'Small' },
            { value: 4, label: 'Medium' },
            { value: 8, label: 'Large' },
            { value: 14, label: 'Extra large' },
          ]"
        />
      </label>
      <button
        type="button"
        :disabled="!cursor"
        :title="`Undo the last annotation (${fileShortcut('Z')})`"
        @click="undo"
      >
        Undo
      </button>
      <button
        type="button"
        :disabled="cursor >= history.length"
        :title="`Restore the last undone annotation (${fileShortcut('Shift+Z')})`"
        @click="redo"
      >
        Redo
      </button>
      <label v-if="activeTool === 'text'" class="fcie__text">
        Text
        <input
          ref="textInput"
          v-model="annotationText"
          title="Type a note, then click where it should appear"
          type="text"
          placeholder="Type text, then click the image"
        />
      </label>
      <label>
        Zoom
        <CustomSelect
          v-model="zoom"
          aria-label="Zoom"
          :options="[
            { value: 'fit', label: 'Fit' },
            { value: 'actual', label: '100%' },
          ]"
          title="Fit the image in the window or view it at its original size"
          :disabled="status !== 'ready'"
        />
      </label>
    </div>

    <div class="fcie__stage" :class="{ 'fcie__stage--actual': zoom === 'actual' }">
      <canvas
        v-show="status === 'ready'"
        ref="canvas"
        :width="previewWidth"
        :height="previewHeight"
        :style="zoom === 'actual' ? { width: `${source?.naturalWidth}px` } : undefined"
        tabindex="0"
        aria-label="Annotation canvas"
        @pointerdown="startStroke"
        @pointermove="moveStroke"
        @pointerup="finishStroke"
        @pointercancel="cancelStroke"
        @lostpointercapture="cancelStroke"
      />
      <p v-if="status === 'loading'" role="status">Loading image…</p>
      <p v-else-if="status === 'error'" role="alert">This image could not be opened.</p>
    </div>

    <footer class="fcie__tools fcie__export">
      <label class="fcie__filename"
        >Filename
        <input
          v-model="filename"
          title="Choose a new PNG filename. Existing files are never overwritten."
          type="text"
          :disabled="busy || exporting"
      /></label>
      <button
        type="button"
        :disabled="!canExport || !filename.trim()"
        :title="`Save a full-resolution PNG alongside the original (${fileShortcut('S')})`"
        @click="requestSave"
      >
        <Save :size="14" aria-hidden="true" /> Save PNG file
      </button>
      <button
        type="button"
        :disabled="!canExport"
        :title="`Copy the annotated PNG to the clipboard (${fileShortcut('C')})`"
        @click="exportImage('copy')"
      >
        <ClipboardCopy :size="14" aria-hidden="true" /> Copy to clipboard
      </button>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { isMobileViewport } from "../../../composables/useIsNarrow.js";
import CustomSelect from "../../common/CustomSelect.vue";
import { fileShortcut } from "./file-shortcuts.js";
import { ArrowUpRight, Circle, ClipboardCopy, Highlighter, Minus, Pencil, Save, Square, Type } from "@lucide/vue";
import { computed, nextTick, onMounted, ref, shallowRef, watch, watchEffect } from "vue";
import { isTextEntryTarget } from "../../../lib/text-entry.js";
import { paintAnnotation, type Annotation, type AnnotationTool, type Point } from "./image-annotations.js";

const props = defineProps<{ src: string; name: string; busy: boolean }>();
const emit = defineEmits<{
  save: [file: File];
  copy: [blob: Blob];
  close: [];
  dirty: [dirty: boolean];
  error: [message: string];
}>();

const tools = [
  { id: "rectangle", label: "Rectangle", hint: "Drag a frame around an area", key: "r", icon: Square },
  { id: "ellipse", label: "Ellipse", hint: "Drag to circle an area", key: "e", icon: Circle },
  { id: "highlight", label: "Highlight", hint: "Drag a translucent stroke over details", key: "h", icon: Highlighter },
  { id: "line", label: "Line", hint: "Drag between two points", key: "l", icon: Minus },
  { id: "arrow", label: "Arrow", hint: "Drag toward the point you want to call out", key: "a", icon: ArrowUpRight },
  { id: "pen", label: "Pen", hint: "Draw freehand", key: "p", icon: Pencil },
  { id: "text", label: "Text", hint: "Type a note and click the image to place it", key: "t", icon: Type },
] as const;

const editor = ref<HTMLElement>();
onMounted(() => editor.value?.focus());

const status = ref<"loading" | "ready" | "error">("loading");
const source = shallowRef<HTMLImageElement>();
const canvas = ref<HTMLCanvasElement>();
const textInput = ref<HTMLInputElement>();
const activeTool = ref<AnnotationTool>("rectangle");
const color = ref("#ff4949");
const size = ref(4);
const zoom = ref<"fit" | "actual">("fit");
const annotationText = ref("");
const filename = ref("");
const history = shallowRef<Annotation[]>([]);
const cursor = ref(0);
const savedAnnotation = shallowRef<Annotation>();
const pendingSave = shallowRef<Annotation>();
const draft = shallowRef<Annotation>();
const exporting = ref(false);
let pointerId: number | undefined;
let animationFrame: number | undefined;

const dirty = computed(() => history.value[cursor.value - 1] !== savedAnnotation.value);
const canExport = computed(() => status.value === "ready" && !props.busy && !exporting.value && !draft.value);
const previewScale = computed(() => {
  const image = source.value;
  return image ? Math.min(1, 2000 / Math.max(image.naturalWidth, image.naturalHeight)) : 1;
});
const previewWidth = computed(() => Math.max(1, Math.round((source.value?.naturalWidth ?? 1) * previewScale.value)));
const previewHeight = computed(() => Math.max(1, Math.round((source.value?.naturalHeight ?? 1) * previewScale.value)));

watch(dirty, (value) => emit("dirty", value));
watch(
  () => props.name,
  (name) => {
    filename.value = `${name.replace(/\.[^.]+$/, "") || name}-marked.png`;
  },
  { immediate: true },
);

watch(
  () => props.src,
  (url, _, onCleanup) => {
    status.value = "loading";
    zoom.value = "fit";
    source.value = undefined;
    history.value = [];
    cursor.value = 0;
    draft.value = undefined;
    savedAnnotation.value = undefined;
    pendingSave.value = undefined;
    pointerId = undefined;
    const image = new Image();
    image.onload = () => {
      source.value = image;
      status.value = "ready";
    };
    image.onerror = () => {
      status.value = "error";
      emit("error", "This image could not be opened.");
    };
    image.src = url;
    onCleanup(() => {
      image.onload = null;
      image.onerror = null;
    });
  },
  { immediate: true },
);

watchEffect(
  (onCleanup) => {
    const target = canvas.value;
    const image = source.value;
    const annotations = history.value;
    const count = cursor.value;
    const pending = draft.value;
    if (!target || !image) return;
    animationFrame = requestAnimationFrame(() => {
      animationFrame = undefined;
      try {
        paint(target, image, annotations, count, pending);
      } catch {
        source.value = undefined;
        status.value = "error";
        emit("error", "This image could not be displayed on the canvas.");
      }
    });
    onCleanup(() => {
      if (animationFrame !== undefined) cancelAnimationFrame(animationFrame);
    });
  },
  { flush: "post" },
);

function paint(
  target: HTMLCanvasElement,
  image: HTMLImageElement,
  annotations: Annotation[],
  count: number,
  pending?: Annotation,
) {
  const context = target.getContext("2d");
  if (!context) throw new Error("The image canvas is unavailable.");
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, target.width, target.height);
  context.drawImage(image, 0, 0, target.width, target.height);
  context.setTransform(target.width / image.naturalWidth, 0, 0, target.height / image.naturalHeight, 0, 0);
  for (const annotation of annotations.slice(0, count)) paintAnnotation(context, annotation);
  if (pending) paintAnnotation(context, pending);
}

function selectTool(tool: AnnotationTool) {
  activeTool.value = tool;
  if (tool === "text") void nextTick(() => textInput.value?.focus());
}

function point(event: PointerEvent, target: HTMLCanvasElement, image: HTMLImageElement): Point {
  const bounds = target.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(image.naturalWidth, ((event.clientX - bounds.left) / bounds.width) * image.naturalWidth)),
    y: Math.max(0, Math.min(image.naturalHeight, ((event.clientY - bounds.top) / bounds.height) * image.naturalHeight)),
  };
}

function addAnnotation(annotation: Annotation) {
  history.value = [...history.value.slice(0, cursor.value), annotation];
  cursor.value = history.value.length;
}

function startStroke(event: PointerEvent) {
  if (event.button !== 0 || !canExport.value || !canvas.value || !source.value) return;
  const target = canvas.value;
  const bounds = target.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  const start = point(event, target, source.value);
  const width = (size.value * source.value.naturalWidth) / bounds.width;
  const tool = activeTool.value;
  if (tool === "text") {
    const value = annotationText.value.trim();
    if (value) {
      // Text is placed above the click near the bottom edge so its last line remains visible.
      const fontSize = Math.max(width * 5, (16 * source.value.naturalWidth) / bounds.width);
      start.y = Math.min(start.y, Math.max(0, source.value.naturalHeight - fontSize * 1.2));
      addAnnotation({ tool, color: color.value, width: fontSize, start, text: value });
      annotationText.value = "";
      target.focus();
    } else {
      textInput.value?.focus();
    }
    return;
  }
  target.focus();
  pointerId = event.pointerId;
  target.setPointerCapture(pointerId);
  draft.value =
    tool === "pen" || tool === "highlight"
      ? { tool, color: color.value, width, points: [start] }
      : { tool, color: color.value, width, start, end: start };
}

function moveStroke(event: PointerEvent) {
  const current = draft.value;
  if (!current || event.pointerId !== pointerId || !canvas.value || !source.value) return;
  const end = point(event, canvas.value, source.value);
  if ("points" in current) {
    current.points.push(end);
    draft.value = { ...current };
  } else if ("end" in current) {
    draft.value = { ...current, end };
  }
}

function finishStroke(event: PointerEvent) {
  if (event.pointerId !== pointerId) return;
  moveStroke(event);
  const annotation = draft.value;
  if (
    annotation &&
    (!("end" in annotation) || annotation.start.x !== annotation.end.x || annotation.start.y !== annotation.end.y)
  ) {
    addAnnotation(annotation);
  }
  cancelStroke(event);
}

function cancelStroke(event: PointerEvent) {
  if (event.pointerId !== pointerId) return;
  pointerId = undefined;
  draft.value = undefined;
}

function undo() {
  if (cursor.value > 0) cursor.value--;
}

function redo() {
  if (cursor.value < history.value.length) cursor.value++;
}

function onKeyDown(event: KeyboardEvent) {
  const target = event.target;
  const editing = isTextEntryTarget(target);
  const key = event.key.toLowerCase();
  if (key === "escape" || key === "f4") {
    event.preventDefault();
    event.stopPropagation();
    if (target === textInput.value) canvas.value?.focus();
    else emit("close");
    return;
  }

  if (event.altKey) return;
  if (!event.metaKey && !event.ctrlKey) {
    if (editing) return;
    const tool = tools.find((candidate) => candidate.key === key);
    if (tool) {
      event.preventDefault();
      selectTool(tool.id);
    }
    return;
  }

  if (key === "s") {
    event.preventDefault();
    event.stopPropagation();
    requestSave();
  } else if (!editing && (key === "z" || key === "y" || key === "c")) {
    event.preventDefault();
    event.stopPropagation();
    if (key === "c") void exportImage("copy");
    else if (key === "y" || event.shiftKey) redo();
    else undo();
  }
}

function requestSave() {
  if (filename.value.trim()) void exportImage("save");
}

function markSaved() {
  savedAnnotation.value = pendingSave.value;
}

async function exportImage(intent: "save" | "copy") {
  const image = source.value;
  if (!image || !canExport.value) return;
  exporting.value = true;
  const output = document.createElement("canvas");
  const count = cursor.value;
  const annotations = history.value;
  const name = filename.value.trim();
  try {
    output.width = image.naturalWidth;
    output.height = image.naturalHeight;
    paint(output, image, annotations, count);
    const blob = await new Promise<Blob>((resolve, reject) => {
      output.toBlob((result) => {
        if (result) resolve(result);
        else reject(new Error("Could not encode the annotated image as PNG."));
      }, "image/png");
    });
    if (source.value !== image) return;
    if (intent === "copy") emit("copy", blob);
    else {
      pendingSave.value = annotations[count - 1];
      emit("save", new File([blob], /\.png$/i.test(name) ? name : `${name}.png`, { type: "image/png" }));
    }
  } catch (error) {
    emit("error", error instanceof Error ? error.message : "Could not export the annotated image.");
  } finally {
    output.width = 0;
    output.height = 0;
    exporting.value = false;
  }
}

defineExpose({ requestSave, markSaved });
</script>

<style scoped>
.fcie {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  min-height: 0;
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
}

.fcie__title,
.fcie__tools {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 5px 8px;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
}

.fcie__tools {
  flex-wrap: wrap;
}

.fcie__name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fcie__name span {
  color: var(--accent);
}

button,
input {
  box-sizing: border-box;
  min-height: 24px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg);
  color: inherit;
  font: inherit;
}

button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  cursor: pointer;
}

button:hover:not(:disabled) {
  background: var(--border);
}

button[aria-pressed="true"] {
  border-color: var(--accent);
  background: var(--border);
}

button:disabled {
  opacity: 0.45;
  cursor: default;
}

label {
  display: inline-flex;
  min-width: 0;
  align-items: center;
  gap: 5px;
}

input[type="color"] {
  width: 30px;
  padding: 2px;
}

input[type="text"] {
  width: 100%;
  min-width: 0;
  padding: 2px 5px;
}

.fcie__text {
  flex: 1 1 100%;
}

.fcie__stage {
  display: grid;
  flex: 1 1 auto;
  min-height: 0;
  padding: 8px;
  overflow: hidden;
  place-items: center;
  grid-template: minmax(0, 1fr) / minmax(0, 1fr);
}

canvas {
  display: block;
  width: auto;
  height: auto;
  max-width: 100%;
  max-height: 100%;
  background: var(--panel);
  cursor: crosshair;
  touch-action: none;
}

.fcie__stage--actual {
  display: block;
  overflow: auto;
}

.fcie__stage--actual canvas {
  max-width: none;
  max-height: none;
}

.fcie__export {
  border-top: 1px solid var(--border);
  border-bottom: 0;
}

.fcie__filename {
  flex: 1 1 135px;
}
</style>
