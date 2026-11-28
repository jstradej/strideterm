<template>
  <header class="uh-head">
    <div class="uh-head__top">
      <h1>Usage history</h1>
      <span class="uh-head__statusline">
        <p class="uh-head__status" :class="{ 'is-off': !recording }" role="status">{{ statusText }}</p>
        <HelpTooltip :text="USAGE_HELP.status" label="About recording" />
      </span>
    </div>
    <div class="uh-head__controls">
      <CustomSelect
        class="uh-head__field"
        aria-label="Quota window"
        :model-value="selected"
        :options="options"
        :disabled="!options.length"
        placeholder="No recorded windows"
        @update:model-value="emit('update:selected', String($event))"
      />
      <div class="uh-head__chips" role="group" aria-label="Time range">
        <button
          v-for="option in HISTORY_RANGES"
          :key="option.id"
          type="button"
          class="uh-head__chip"
          :class="{ 'is-active': range === option.id }"
          :aria-pressed="range === option.id"
          @click="emit('update:range', option.id)"
        >
          {{ option.label }}
        </button>
      </div>
      <button v-if="zoomed" type="button" class="uh-head__btn" @click="emit('reset-zoom')">Reset zoom</button>
      <button type="button" class="uh-head__btn" :disabled="loading" @click="emit('refresh')">
        <Spinner v-if="loading" size="sm" label="Loading usage history" />
        <span>Refresh</span>
      </button>
    </div>
  </header>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { UsageHistorySeries } from "../../../electron/shared/agent-usage.js";
import { providerName } from "../../lib/usage-advice.js";
import {
  USAGE_HELP,
  HISTORY_RANGES,
  overviewOptions,
  seriesKey,
  seriesLabel,
  type HistoryRangeId,
} from "../../lib/usage-history.js";
import CustomSelect from "../common/CustomSelect.vue";
import HelpTooltip from "../common/HelpTooltip.vue";
import Spinner from "../common/Spinner.vue";

const props = defineProps<{
  series: UsageHistorySeries[];
  selected: string;
  range: HistoryRangeId;
  zoomed: boolean;
  loading: boolean;
  recording: boolean;
  intervalMinutes: number;
}>();
const emit = defineEmits<{
  (e: "update:selected", key: string): void;
  (e: "update:range", id: HistoryRangeId): void;
  (e: "reset-zoom"): void;
  (e: "refresh"): void;
}>();

const options = computed(() => [
  ...overviewOptions(props.series),
  ...props.series.map((item) => ({
    value: seriesKey(item),
    label: `${providerName(item.provider)} · ${item.accountLabel} · ${seriesLabel(item)}`,
  })),
]);

const statusText = computed(() =>
  props.recording
    ? `Recording every ${props.intervalMinutes} min`
    : "Recording is off — turn on 'Keep local usage history' in the Usage panel",
);
</script>

<style scoped>
.uh-head {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 20px 12px;
  border-bottom: 1px solid var(--border);
}
.uh-head__top {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px 16px;
}
.uh-head h1 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}
.uh-head__statusline {
  display: flex;
  align-items: center;
  gap: 8px;
}
.uh-head__status {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0;
  color: var(--muted);
  font-size: 12px;
}
.uh-head__status::before {
  content: "";
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--success);
}
.uh-head__status.is-off::before {
  background: var(--muted);
}
.uh-head__controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.uh-head__field {
  flex: 1 1 260px;
  min-width: 0;
  max-width: 420px;
}
.uh-head__btn,
.uh-head__chip {
  height: 28px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface-control);
  color: var(--text);
  font: inherit;
  font-size: 12px;
}
.uh-head__btn:disabled {
  opacity: 0.55;
}
.uh-head__chips {
  display: flex;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 6px;
}
.uh-head__chip {
  min-width: 44px;
  padding: 0 10px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.uh-head__chip + .uh-head__chip {
  border-left: 1px solid var(--border);
}
.uh-head__chip:hover {
  color: var(--text);
}
.uh-head__chip.is-active {
  background: rgba(var(--tint), 0.1);
  color: var(--text);
  font-weight: 600;
}
.uh-head__btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 11px;
  cursor: pointer;
}
.uh-head__btn:hover:not(:disabled) {
  border-color: var(--accent);
}
.uh-head__btn:focus-visible,
.uh-head__chip:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
</style>
