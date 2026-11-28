<template>
  <section class="uh-stats" aria-labelledby="uh-stats-title">
    <h2 id="uh-stats-title">Statistics per window</h2>
    <div class="uh-stats__scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">Window</th>
            <th scope="col" class="num">Now <HelpTooltip :text="USAGE_HELP.now" label="About Now" /></th>
            <th scope="col" class="num">Peak <HelpTooltip :text="USAGE_HELP.peak" label="About Peak" /></th>
            <th scope="col" class="num">
              Avg. per day <HelpTooltip :text="USAGE_HELP.averageDaily" label="About Avg. per day" />
            </th>
            <th scope="col" class="num">
              Avg. used at reset <HelpTooltip :text="USAGE_HELP.usedAtReset" label="About Avg. used at reset" />
            </th>
            <th scope="col" class="num">
              Limit hit <HelpTooltip :text="USAGE_HELP.limitHit" label="About Limit hit" />
            </th>
            <th scope="col">Busiest day <HelpTooltip :text="USAGE_HELP.busiestDay" label="About Busiest day" /></th>
          </tr>
        </thead>
        <tbody v-for="group in groups" :key="group.heading">
          <tr v-if="group.heading" class="uh-stats__group">
            <th scope="rowgroup" colspan="7">{{ group.heading }}</th>
          </tr>
          <tr v-for="row in group.rows" :key="row.key" class="uh-stats__row">
            <th scope="row">
              <span class="uh-stats__swatch" :style="{ background: row.color }" />
              {{ row.label }}
            </th>
            <td class="num">{{ pct(row.current) }}</td>
            <td class="num">{{ pct(row.peak) }}</td>
            <td class="num">{{ pct(row.averageDailyBurn) }}</td>
            <td class="num">{{ pct(row.averageUsedAtReset) }}</td>
            <td class="num">{{ row.limitHits === null ? "—" : `${row.limitHits}×` }}</td>
            <td>{{ row.busiestDay ? `${pct(row.busiestDay.used)} · ${day(row.busiestDay.dayStart)}` : "—" }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { USAGE_HELP, type DailyConsumption } from "../../lib/usage-history.js";
import HelpTooltip from "../common/HelpTooltip.vue";

export interface StatsRow {
  key: string;
  label: string;
  /** Heading the row is listed under; rows without one are listed first, unlabelled. */
  group?: string;
  color: string;
  current: number | null;
  peak: number | null;
  averageDailyBurn: number | null;
  averageUsedAtReset: number | null;
  limitHits: number | null;
  busiestDay: DailyConsumption | null;
}

const props = defineProps<{ rows: StatsRow[] }>();

const pct = (value: number | null) => (value === null ? "—" : `${Math.round(value)}%`);
const day = (t: number) => new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(t);

const groups = computed(() => {
  const map = new Map<string, StatsRow[]>();
  for (const row of props.rows) {
    const heading = row.group ?? "";
    map.set(heading, [...(map.get(heading) ?? []), row]);
  }
  return [...map].map(([heading, rows]) => ({ heading, rows }));
});
</script>

<style scoped>
.uh-stats {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.uh-stats h2 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}
.uh-stats__scroll {
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: 8px;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
th,
td {
  padding: 7px 12px;
  text-align: left;
  white-space: nowrap;
}
thead th {
  border-bottom: 1px solid var(--border);
  color: var(--muted);
  font-weight: 500;
}
.num {
  text-align: right;
}
td.num {
  font-family: var(--usage-mono, monospace);
}
td {
  color: var(--text);
}
tbody th[scope="row"] {
  font-weight: 500;
}
.uh-stats__swatch {
  display: inline-block;
  width: 10px;
  height: 10px;
  margin-right: 8px;
  border-radius: 3px;
}
tbody tr + tr th,
tbody tr + tr td {
  border-top: 1px solid var(--border);
}
.uh-stats__group th {
  background: rgba(var(--tint), 0.04);
  color: var(--muted);
  font-size: 11px;
  font-weight: 600;
}
</style>
