<template>
  <input
    class="term-app-scroll"
    type="range"
    min="-100"
    max="100"
    :value="speed"
    aria-label="Scroll full-screen app"
    aria-orientation="vertical"
    :aria-valuetext="speed === 0 ? 'Stopped' : (speed > 0 ? 'Up ' : 'Down ') + Math.abs(speed) + '%'"
    title="Drag up or down to scroll. Move farther from the center to scroll faster. Release to stop."
    @pointerdown="rememberFocus"
    @pointerup="restoreFocus"
    @input="changeSpeed"
    @change="stop"
    @pointercancel="stop"
    @lostpointercapture="stop"
    @wheel.prevent="wheel"
  />
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref } from "vue";
import { createAppWheelTicks, MAX_APP_SCROLL_TICKS } from "../../app/terminal-wheel.js";

// An alternate screen exposes no history length or offset. The handle
// controls speed and springs back to the middle when released.
const emit = defineEmits<{ scrollApp: [ticks: number] }>();
const wheelTicks = createAppWheelTicks();
const speed = ref(0);
let timer: number | undefined;
let previousFocus: HTMLElement | null = null;

function rememberFocus() {
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

function restoreFocus(event: PointerEvent) {
  stop();
  // A mouse drag should leave typing in the terminal or its composer.
  if (document.activeElement === event.currentTarget) previousFocus?.focus({ preventScroll: true });
  previousFocus = null;
}

function scroll() {
  // Keep the first 15% precise, reach six ticks halfway and sixteen at the edge.
  const ticks = Math.ceil(MAX_APP_SCROLL_TICKS * (Math.abs(speed.value) / 100) ** 1.5);
  emit("scrollApp", -Math.sign(speed.value) * ticks);
}

function changeSpeed(event: Event) {
  speed.value = (event.target as HTMLInputElement).valueAsNumber;
  if (!speed.value) return stop();
  if (timer !== undefined) return;
  scroll();
  timer = window.setInterval(scroll, 50);
  window.addEventListener("blur", stop);
}

function wheel(event: WheelEvent) {
  if (event.ctrlKey || event.metaKey) return;
  const ticks = wheelTicks(event);
  if (ticks) emit("scrollApp", ticks);
}

function stop() {
  window.clearInterval(timer);
  timer = undefined;
  speed.value = 0;
  window.removeEventListener("blur", stop);
}

onBeforeUnmount(stop);
</script>

<style scoped>
/* Fit the gutter xterm reserves for its normal scrollbar. */
.term-app-scroll {
  position: absolute;
  z-index: 3;
  right: 2px;
  top: 6px;
  width: 14px;
  height: calc(100% - 12px);
  margin: 0;
  padding: 0;
  border: 0;
  appearance: none;
  writing-mode: vertical-lr;
  direction: rtl;
  cursor: ns-resize;
  background: linear-gradient(var(--border), var(--border)) center / 2px 100% no-repeat;
  color: var(--muted);
  --grip:
    linear-gradient(var(--surface-term), var(--surface-term)) center / 6px 2px no-repeat,
    linear-gradient(var(--surface-term), var(--surface-term)) center calc(50% - 4px) / 6px 2px no-repeat,
    linear-gradient(var(--surface-term), var(--surface-term)) center calc(50% + 4px) / 6px 2px no-repeat;
  touch-action: none;
}

.term-app-scroll:hover,
.term-app-scroll:active,
.term-app-scroll:focus-visible {
  color: var(--accent);
}

.term-app-scroll::-webkit-slider-thumb {
  appearance: none;
  border-radius: 6px;
  width: 10px;
  height: 44px;
  background: var(--grip), currentColor;
}

.term-app-scroll::-moz-range-thumb {
  border: 0;
  border-radius: 6px;
  width: 10px;
  height: 44px;
  background: var(--grip), currentColor;
}

@media not (any-pointer: fine) {
  .term-app-scroll {
    display: none;
  }
}
</style>
