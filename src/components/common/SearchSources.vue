<template>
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
</template>
<script setup lang="ts">
import { computed } from "vue";
import type { IssueSource } from "../../app/quick-open.js";
const props = defineProps<{ active: string; issues: readonly IssueSource[]; disabled?: boolean }>();
const emit = defineEmits<{ choose: [source: string] }>();
const sources = computed(() => [{ value: "files", label: "Files" }, ...props.issues]);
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
.search-sources {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-wrap: wrap;
  padding: 8px 10px 0;
}
.search-sources button {
  font: inherit;
  font-size: 13px;
  border: 0;
  border-radius: 6px;
  padding: 6px 11px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.search-sources button:hover {
  background: rgba(var(--tint), 0.07);
  color: var(--text);
}
.search-sources button[aria-pressed="true"] {
  background: color-mix(in srgb, var(--accent) 15%, transparent);
  color: var(--text);
  font-weight: 600;
}
.search-sources button:focus-visible {
  outline: 2px solid var(--accent);
}
@media (max-width: 540px) {
  .search-sources {
    padding: 4px 5px 0;
    gap: 1px;
  }
  .search-sources button {
    font-size: 12px;
    padding: 4px 7px;
    min-height: 40px;
  }
}
</style>
