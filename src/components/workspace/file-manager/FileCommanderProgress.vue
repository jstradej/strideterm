<template>
  <div v-if="batch" class="fc-progress" @keydown.stop>
    <div class="fc-progress__line">
      <button
        type="button"
        :aria-expanded="expanded"
        title="Show or hide destination names, skipped items and errors"
        @click="expanded = !expanded"
      >
        <span :class="['disclosure-chevron', expanded && 'disclosure-chevron--open']" aria-hidden="true" />
        {{ batch.op === "copy" ? "Copy" : "Move" }} {{ batch.completed }}/{{ batch.items.length }}
      </button>
      <span role="status" class="fc-progress__message">{{ summary }}</span>
      <button
        v-if="batch.running"
        type="button"
        :disabled="batch.stop || batch.completed >= batch.items.length - 1"
        title="Finish the current item and leave the remaining items untouched"
        @click="batch.stop = true"
      >
        {{ batch.stop ? "Stopping…" : "Stop after this item" }}
      </button>
      <button
        v-else
        type="button"
        aria-label="Dismiss transfer results"
        title="Hide this report. Completed transfers stay on disk."
        @click="store.transfer = null"
      >
        ×
      </button>
    </div>
    <progress v-if="batch.running" :value="batch.completed" :max="batch.items.length" aria-label="Transfer progress" />
    <ul v-if="expanded">
      <li v-for="item in batch.items" :key="item.source" :class="{ 'fc-progress__error': item.error }">
        {{ item.source }} →
        {{
          item.skipped
            ? "Skipped"
            : item.error || (item.finished ? item.target || "Done" : batch.running ? "Pending" : "Not started")
        }}
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useFileManagerStore } from "../../../stores/file-manager.js";
const store = useFileManagerStore();
const batch = computed(() => store.transfer);
const expanded = ref(false);
const summary = computed(() => {
  const b = batch.value;
  if (!b) return "";
  if (b.running) return b.items.find((item) => !item.finished)?.source ?? "Refreshing…";
  const skipped = b.items.filter((item) => item.skipped).length;
  const failed = b.items.filter((item) => item.error).length;
  const stopped = b.items.length - b.completed;
  if (failed || stopped || skipped)
    return [failed && failed + " failed", skipped && skipped + " skipped", stopped && stopped + " not started"]
      .filter(Boolean)
      .join(" · ");
  if (b.items.length === 1 && b.items[0].target) return "Done → " + b.items[0].target;
  return "Done";
});
</script>

<style scoped>
.fc-progress {
  font-size: 12px;
  color: var(--text);
  border-top: 1px solid var(--border);
  background: var(--panel);
  min-height: 0;
  overflow: auto;
  max-height: 30%;
}
.fc-progress__line {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 6px;
}
.fc-progress__message {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
}
button {
  background: transparent;
  color: var(--accent);
  border: 0;
  font: inherit;
  cursor: pointer;
  padding: 4px;
}
button:disabled {
  opacity: 0.55;
}
progress {
  display: block;
  width: 100%;
  height: 4px;
  accent-color: var(--accent);
}
ul {
  margin: 0;
  padding: 4px 12px;
  list-style: none;
  overflow-wrap: anywhere;
}
li {
  padding: 3px 0;
}
.fc-progress__error {
  color: var(--danger);
}
</style>
