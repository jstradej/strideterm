<template>
  <dl class="uh-summary">
    <div v-for="tile in tiles" :key="tile.label" class="uh-summary__tile">
      <dt>
        {{ tile.label }}
        <HelpTooltip :text="tile.help" :label="`About ${tile.label}`" />
      </dt>
      <dd>{{ tile.value }}</dd>
      <dd v-if="tile.note" class="uh-summary__note">{{ tile.note }}</dd>
    </div>
  </dl>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { USAGE_HELP, type CycleStats, type HistorySummary } from "../../lib/usage-history.js";
import HelpTooltip from "../common/HelpTooltip.vue";

const props = defineProps<{ summary: HistorySummary; cycleStats: CycleStats }>();

const pct = (value: number) => `${Math.round(value)}%`;
const day = (t: number) =>
  new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" }).format(t);

const tiles = computed(() => [
  { label: "Peak", value: pct(props.summary.peak), note: "highest reading in range", help: USAGE_HELP.peak },
  {
    label: "Average per day",
    value: pct(props.summary.averageDailyBurn),
    note: "of the quota used",
    help: USAGE_HELP.averageDaily,
  },
  { label: "Cycles", value: String(props.summary.cycles), note: "quota windows seen", help: USAGE_HELP.cycles },
  {
    label: "Avg. used at reset",
    value: props.cycleStats.averageUsedAtReset === null ? "—" : pct(props.cycleStats.averageUsedAtReset),
    note: props.cycleStats.completedCycles
      ? `of the quota, over ${props.cycleStats.completedCycles} finished ${props.cycleStats.completedCycles === 1 ? "cycle" : "cycles"}`
      : "no cycle has finished yet",
    help: USAGE_HELP.usedAtReset,
  },
  {
    label: "Limit hit",
    value: `${props.cycleStats.limitHits}×`,
    note: "cycles that reached the limit",
    help: USAGE_HELP.limitHit,
  },
  {
    label: "Busiest day",
    value: props.summary.topDay ? pct(props.summary.topDay.used) : "None",
    note: props.summary.topDay ? day(props.summary.topDay.dayStart) : "no use recorded",
    help: USAGE_HELP.busiestDay,
  },
]);
</script>

<style scoped>
.uh-summary {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 1px;
  margin: 0;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--border);
}
.uh-summary__tile {
  min-width: 0;
  padding: 10px 14px;
  background: var(--surface-pane);
}
.uh-summary dt {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--muted);
  font-size: 12px;
}
.uh-summary dd {
  margin: 0;
}
.uh-summary dd:not(.uh-summary__note) {
  margin-top: 3px;
  color: var(--text);
  font-family: var(--usage-mono, monospace);
  font-size: 20px;
  font-weight: 600;
}
.uh-summary__note {
  margin-top: 2px;
  color: var(--muted);
  font-size: 11px;
}
</style>
