<template>
  <div class="search-header">
    <div class="search-sources" role="group" aria-label="Search in" @keydown="move">
      <button
        v-for="source in sources"
        :key="source.value"
        type="button"
        :disabled="disabled"
        :tabindex="active === source.value ? 0 : -1"
        :aria-pressed="active === source.value"
        @click="emit('choose', source.value)"
      >
        {{ source.label }}
      </button>
    </div>
    <!-- Keep Close after the query controls in the keyboard tab order. -->
    <div class="search-header__query"><slot /></div>
    <button
      type="button"
      class="search-header__close"
      :aria-label="closeLabel ?? 'Close'"
      :disabled="closeDisabled"
      @click="emit('close')"
    >
      <X :size="16" aria-hidden="true" />
    </button>
  </div>
</template>
<script setup lang="ts">
import { computed, inject } from "vue";
import { X } from "@lucide/vue";
import { searchSourcesKey } from "../../app/quick-open.js";
const props = defineProps<{ active: string; disabled?: boolean; closeLabel?: string; closeDisabled?: boolean }>();
const emit = defineEmits<{ choose: [source: string]; close: [] }>();
const injected = inject(searchSourcesKey, null);
const sources = computed(() => injected?.value ?? []);
function cycle(event: KeyboardEvent) {
  if (
    event.key !== "Tab" ||
    !event.shiftKey ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    event.isComposing ||
    props.disabled ||
    sources.value.length < 2
  )
    return false;
  event.preventDefault();
  event.stopPropagation();
  const index = sources.value.findIndex((source) => source.value === props.active);
  emit("choose", sources.value[(index + 1) % sources.value.length].value);
  return true;
}
defineExpose({ cycle });
function move(event: KeyboardEvent) {
  if (cycle(event)) return;
  if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
  const buttons = Array.from((event.currentTarget as HTMLElement).querySelectorAll("button"));
  const i = buttons.indexOf(event.target as HTMLButtonElement);
  if (i < 0) return;
  event.preventDefault();
  buttons[(i + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
}
</script>
<style scoped>
.search-header {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: start;
  flex: none;
  padding-top: 8px;
  --control-size: 30px;
}
.search-header__query {
  grid-area: 2 / 1 / 3 / -1;
}
.search-header__close {
  grid-area: 1 / 2;
  display: grid;
  place-items: center;
  width: var(--control-size);
  height: var(--control-size);
  margin-right: 10px;
}
.search-sources {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-wrap: wrap;
  padding: 0 5px 0 10px;
}
.search-header button {
  min-height: var(--control-size);
  font: inherit;
  font-size: 13px;
  border: 0;
  border-radius: 6px;
  padding: 0;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.search-sources button {
  padding: 6px 11px;
}
.search-header button:enabled:hover {
  background: rgba(var(--tint), 0.07);
  color: var(--text);
}
.search-sources button[aria-pressed="true"] {
  background: color-mix(in srgb, var(--accent) 15%, transparent);
  color: var(--text);
  font-weight: 600;
}
.search-header button:focus-visible {
  outline: 2px solid var(--accent);
}
@media (max-width: 540px), (pointer: coarse) {
  .search-header {
    padding-top: 4px;
    --control-size: 40px;
  }
  .search-header__close {
    margin-right: 5px;
  }
  .search-sources {
    padding-inline: 5px;
    gap: 1px;
  }
  .search-sources button {
    font-size: 12px;
    padding: 4px 7px;
  }
}
</style>
