<template>
  <div
    ref="paneBodyRef"
    class="workspace-pane__body workspace-pane__body--terminal"
    :class="{ 'terminal-image-hover': overImage }"
    @mousemove.capture="hoverImage"
    @mouseleave="overImage = false"
    @mousedown.capture="openImage"
    @terminaltap="openImage"
    @click.capture="notifications.reviewResult(sessionId)"
  >
    <TerminalImageDialog v-if="preview" :gallery="preview" @close="closeImage" />
    <TerminalAppScroll v-if="canScrollApp" :key="sessionId" @scroll-app="scrollApp" />
    <TerminalSearchOverlay :session-id="sessionId" />
    <div v-if="showStarting" class="term-starting" data-role="terminal-starting" role="status">
      <span class="tab__spinner" aria-hidden="true" />
      Starting…
    </div>
    <button
      v-if="canJumpToBottom"
      type="button"
      class="term-jump-btn"
      title="Jump to bottom"
      aria-label="Jump to bottom"
      @mousedown.prevent
      @click="jumpToBottom"
    >
      ↓
    </button>
    <button
      v-if="hasCoarsePointer && !textSelectionInMenu"
      type="button"
      class="term-select-btn"
      data-role="terminal-select-text"
      title="Select text — opens a snapshot of this screen you can select and copy with the phone's own handles. Long-pressing the terminal does the same."
      aria-label="Select text from this terminal"
      @mousedown.prevent
      @click="openTextSelection"
    >
      ⿴
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from "vue";
import { terminalGallery, type TerminalGallery } from "../../app/terminal-gallery.js";
import { useTerminal } from "../../composables/useTerminal.js";
import { useIsNarrow } from "../../composables/useIsNarrow.js";
import { useTerminalPathDrop } from "../../composables/useTerminalPathDrop.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useTerminalStore } from "../../stores/terminal.js";
import TerminalAppScroll from "./TerminalAppScroll.vue";
import TerminalImageDialog from "./TerminalImageDialog.vue";
import TerminalSearchOverlay from "./TerminalSearchOverlay.vue";

const props = defineProps<{ sessionId: string; startingAllowed?: boolean; textSelectionInMenu?: boolean }>();

const paneBodyRef = ref<HTMLDivElement | null>(null);
const { canJumpToBottom, jumpToBottom, canScrollApp, scrollApp } = useTerminal(() => props.sessionId, paneBodyRef);
useTerminalPathDrop(() => props.sessionId, paneBodyRef);

const { hasCoarsePointer } = useIsNarrow();
const termStore = useTerminalStore();
const notifications = useNotificationStore();
const showStarting = computed(() => props.startingAllowed === true && !termStore.hasTerminalOutput(props.sessionId));

const preview = shallowRef<TerminalGallery>();
const overImage = ref(false);
watch(
  () => props.sessionId,
  () => {
    preview.value = undefined;
    overImage.value = false;
  },
);

function imageAt(event: MouseEvent) {
  if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
  const view = termStore.views.get(props.sessionId);
  if (!view || !(event.target instanceof Element) || !view.mount.contains(event.target)) return;
  const { clientX, clientY } = event;
  const png = view.kitty?.imageAt(clientX, clientY);
  if (!png && !view.sixel) return;
  const rect = view.term.element?.querySelector(".xterm-screen")?.getBoundingClientRect();
  if (!rect || clientX < rect.left || clientX >= rect.right || clientY < rect.top || clientY >= rect.bottom) return;
  if (png) return png;
  const col = Math.floor(((clientX - rect.left) * view.term.cols) / rect.width);
  const row = Math.floor(((clientY - rect.top) * view.term.rows) / rect.height);
  return view.sixel?.getImageAtBufferCell(col, view.term.buffer.active.viewportY + row);
}

function hoverImage(event: MouseEvent) {
  overImage.value = !event.buttons && !!imageAt(event);
}

function openImage(event: MouseEvent) {
  if (event.button !== 0 || preview.value) return;
  const source = imageAt(event);
  const view = termStore.views.get(props.sessionId);
  if (!source || !view) return;
  event.preventDefault();
  event.stopPropagation();
  preview.value = terminalGallery(view, source);
}

async function closeImage() {
  preview.value = undefined;
  overImage.value = false;
  await nextTick();
  termStore.focusActiveTerminal();
}

function openTextSelection(): void {
  termStore.requestTextSelection(props.sessionId);
}
</script>

<style scoped>
.terminal-image-hover :deep(.xterm .xterm-screen),
.terminal-image-hover :deep(.xterm .xterm-screen *) {
  cursor: zoom-in;
}

.term-starting {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  z-index: 3;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--panel-elevated), transparent 15%);
  color: var(--muted);
  font-size: 12px;
  pointer-events: none;
}

.term-jump-btn,
.term-select-btn {
  position: absolute;
  z-index: 4;
  /* 44 x 44 touch target, but visually quiet so it doesn't sit on top of the
     output it exists to help copy. */
  width: 44px;
  height: 44px;
  display: grid;
  place-items: center;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: color-mix(in srgb, var(--panel-elevated), transparent 25%);
  color: var(--muted);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
}

.term-jump-btn {
  bottom: calc(10px + var(--terminal-bottom-inset, 0px));
  right: 16px;
  border-radius: 50%;
  color: var(--text);
}

@media (pointer: fine) {
  .term-jump-btn {
    width: 32px;
    height: 32px;
  }
}

.term-select-btn {
  top: 6px;
  left: 6px;
  opacity: 0.55;
}

.term-jump-btn:hover,
.term-jump-btn:active,
.term-select-btn:hover,
.term-select-btn:active {
  opacity: 1;
  color: var(--text);
  background: var(--panel-elevated);
}
</style>
