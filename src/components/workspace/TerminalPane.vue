<template>
  <div
    ref="paneBodyRef"
    class="workspace-pane__body workspace-pane__body--terminal"
    @click.capture="notifications.reviewResult(sessionId)"
  >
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
import { computed, ref } from "vue";
import { useTerminal } from "../../composables/useTerminal.js";
import { useIsNarrow } from "../../composables/useIsNarrow.js";
import { useTerminalPathDrop } from "../../composables/useTerminalPathDrop.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useTerminalStore } from "../../stores/terminal.js";
import TerminalAppScroll from "./TerminalAppScroll.vue";
import TerminalSearchOverlay from "./TerminalSearchOverlay.vue";

const props = defineProps<{ sessionId: string; startingAllowed?: boolean; textSelectionInMenu?: boolean }>();

const paneBodyRef = ref<HTMLDivElement | null>(null);
const { canJumpToBottom, jumpToBottom, canScrollApp, scrollApp } = useTerminal(() => props.sessionId, paneBodyRef);
useTerminalPathDrop(() => props.sessionId, paneBodyRef);

const { hasCoarsePointer } = useIsNarrow();
const termStore = useTerminalStore();
const notifications = useNotificationStore();
const showStarting = computed(() => props.startingAllowed === true && !termStore.hasTerminalOutput(props.sessionId));

function openTextSelection(): void {
  termStore.requestTextSelection(props.sessionId);
}
</script>

<style scoped>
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
