<template>
  <section class="uh-gdaily" aria-labelledby="uh-gdaily-title">
    <header class="uh-gdaily__head">
      <h2 id="uh-gdaily-title">
        Consumption per day
        <HelpTooltip :text="USAGE_HELP.daily" label="About consumption per day" />
      </h2>
      <span class="uh-gdaily__readout" role="status">{{ readout }}</span>
    </header>
    <div v-if="days.length" class="uh-gdaily__plot" @mouseleave="active = null">
      <div
        v-for="(day, i) in days"
        :key="day.dayStart"
        class="uh-gdaily__col"
        tabindex="0"
        :aria-label="describe(i)"
        @mouseenter="active = i"
        @focus="active = i"
        @blur="active = null"
      >
        <span
          v-for="bar in day.bars"
          :key="bar.key"
          class="uh-gdaily__bar"
          :class="{ 'is-active': active === i }"
          :style="{ height: `${barHeight(bar.used)}%`, background: bar.color }"
        />
      </div>
    </div>
    <div v-if="days.length" ref="axis" class="uh-gdaily__axis" aria-hidden="true">
      <span
        v-for="(tick, i) in ticks"
        :key="days[i]?.dayStart ?? i"
        class="uh-gdaily__tick"
        :class="tick.pin && `is-pin-${tick.pin}`"
      >
        <span v-if="tick.label">{{ tick.label }}</span>
      </span>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { USAGE_HELP, type DailyConsumption } from "../../lib/usage-history.js";
import HelpTooltip from "../common/HelpTooltip.vue";
import { useDayAxis } from "./day-axis.js";

export interface DailyBarSeries {
  key: string;
  label: string;
  color: string;
  daily: DailyConsumption[];
}

const props = defineProps<{ series: DailyBarSeries[] }>();
const active = ref<number | null>(null);

const days = computed(() => {
  const starts = [...new Set(props.series.flatMap((item) => item.daily.map((day) => day.dayStart)))].sort(
    (a, b) => a - b,
  );
  const lookup = props.series.map((item) => new Map(item.daily.map((day) => [day.dayStart, day.used])));
  return starts.map((dayStart) => ({
    dayStart,
    bars: props.series.map((item, i) => ({
      key: item.key,
      label: item.label,
      color: item.color,
      used: lookup[i]!.get(dayStart) ?? 0,
    })),
  }));
});

const ceiling = computed(() => Math.max(10, ...days.value.flatMap((day) => day.bars.map((bar) => bar.used))));
const barHeight = (used: number) => (used <= 0 ? 0 : Math.max(3, (used / ceiling.value) * 100));
const fmt = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });
const dayLabelFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const { axis, ticks } = useDayAxis(computed(() => days.value.map((day) => dayLabelFmt.format(day.dayStart))));
const pct = (value: number) => `${Math.round(value)}%`;
function describe(index: number): string {
  const day = days.value[index];
  if (!day) return "";
  return `${fmt.format(day.dayStart)}: ${day.bars.map((bar) => `${bar.label} ${pct(bar.used)}`).join(", ")}`;
}
const readout = computed(() => (active.value === null ? "Quota used on each day" : describe(active.value)));
</script>

<style scoped>
.uh-gdaily {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  font-family: var(--usage-mono, monospace);
}
.uh-gdaily__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}
.uh-gdaily__head h2 {
  margin: 0;
  flex: none;
  color: var(--text);
  font-family: Inter, "Segoe UI", system-ui, sans-serif;
  font-size: 13px;
  font-weight: 600;
}
.uh-gdaily__readout {
  min-width: 0;
  overflow: hidden;
  color: var(--muted);
  font-size: 11px;
  text-align: right;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.uh-gdaily__plot {
  display: flex;
  align-items: stretch;
  gap: 2px;
  height: clamp(120px, 14vh, 200px);
  border-bottom: 1px solid rgba(var(--tint), 0.22);
}
.uh-gdaily__col {
  display: flex;
  flex: 1 1 0;
  align-items: flex-end;
  justify-content: center;
  gap: 1px;
  min-width: 0;
  border-radius: 3px 3px 0 0;
  outline-offset: 1px;
}
.uh-gdaily__col:hover,
.uh-gdaily__col:focus-visible {
  background: rgba(var(--tint), 0.05);
}
.uh-gdaily__col:focus-visible {
  outline: 2px solid var(--accent);
}
.uh-gdaily__bar {
  display: block;
  flex: 1 1 0;
  max-width: 10px;
  border-radius: 2px 2px 0 0;
  opacity: 0.62;
}
.uh-gdaily__bar.is-active {
  opacity: 1;
}
.uh-gdaily__axis {
  display: flex;
  gap: 2px;
  color: var(--muted);
  font-size: 10px;
}
/* Same flex track as the plot, so each label sits under its own column. */
.uh-gdaily__tick {
  display: flex;
  flex: 1 1 0;
  justify-content: center;
  min-width: 0;
  white-space: nowrap;
}
/* `safe` keeps a label that is wider than its column inside the chart edge. */
.uh-gdaily__tick.is-pin-start {
  justify-content: safe center;
}
.uh-gdaily__tick.is-pin-end {
  direction: rtl;
  justify-content: safe center;
}
.uh-gdaily__tick.is-pin-end > span {
  direction: ltr;
}
</style>
