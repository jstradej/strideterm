<template>
  <section class="uh-daily" :style="{ '--c': color }" aria-labelledby="uh-daily-title">
    <header class="uh-daily__head">
      <h2 id="uh-daily-title">
        Consumption per day
        <HelpTooltip :text="USAGE_HELP.daily" label="About consumption per day" />
      </h2>
      <span class="uh-daily__readout" role="status">{{ readout }}</span>
    </header>
    <div v-if="days.length" class="uh-daily__plot" @mouseleave="active = null">
      <div
        v-for="(day, i) in days"
        :key="day.dayStart"
        class="uh-daily__col"
        tabindex="0"
        :aria-label="describe(day)"
        @mouseenter="active = i"
        @focus="active = i"
        @blur="active = null"
      >
        <span
          class="uh-daily__bar"
          :class="{ 'is-active': active === i, 'is-empty': day.used <= 0 }"
          :style="{ height: `${barHeight(day.used)}%` }"
        />
      </div>
    </div>
    <div v-if="days.length" ref="axis" class="uh-daily__axis" aria-hidden="true">
      <span
        v-for="(tick, i) in ticks"
        :key="days[i]?.dayStart ?? i"
        class="uh-daily__tick"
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

const props = defineProps<{ days: DailyConsumption[]; color: string }>();
const active = ref<number | null>(null);

const ceiling = computed(() => Math.max(10, ...props.days.map((day) => day.used)));
const barHeight = (used: number) => (used <= 0 ? 0 : Math.max(3, (used / ceiling.value) * 100));
const fmt = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });
const dayLabelFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const { axis, ticks } = useDayAxis(computed(() => props.days.map((day) => dayLabelFmt.format(day.dayStart))));
const pct = (value: number) => `${Math.round(value)}%`;
const describe = (day: DailyConsumption) => `${fmt.format(day.dayStart)}: ${pct(day.used)} of quota used`;
const readout = computed(() => {
  const day = active.value === null ? null : props.days[active.value];
  return day ? describe(day) : "Quota used on each day";
});
</script>

<style scoped>
.uh-daily {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  font-family: var(--usage-mono, monospace);
}
.uh-daily__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}
.uh-daily__head h2 {
  margin: 0;
  color: var(--text);
  font-family: Inter, "Segoe UI", system-ui, sans-serif;
  font-size: 13px;
  font-weight: 600;
}
.uh-daily__readout {
  color: var(--muted);
  font-size: 11px;
}
.uh-daily__plot {
  display: flex;
  align-items: stretch;
  gap: 2px;
  height: clamp(120px, 14vh, 200px);
  border-bottom: 1px solid rgba(var(--tint), 0.22);
}
.uh-daily__col {
  display: flex;
  flex: 1 1 0;
  align-items: flex-end;
  min-width: 0;
  border-radius: 3px 3px 0 0;
  outline-offset: 1px;
}
.uh-daily__col:hover,
.uh-daily__col:focus-visible {
  background: rgba(var(--tint), 0.05);
}
.uh-daily__col:focus-visible {
  outline: 2px solid var(--accent);
}
.uh-daily__bar {
  display: block;
  width: 100%;
  border-radius: 2px 2px 0 0;
  background: var(--c);
  opacity: 0.62;
}
.uh-daily__bar.is-active {
  opacity: 1;
}
.uh-daily__axis {
  display: flex;
  gap: 2px;
  color: var(--muted);
  font-size: 10px;
}
/* Same flex track as the plot, so each label sits under its own column. */
.uh-daily__tick {
  display: flex;
  flex: 1 1 0;
  justify-content: center;
  min-width: 0;
  white-space: nowrap;
}
/* `safe` keeps a label that is wider than its column inside the chart edge. */
.uh-daily__tick.is-pin-start {
  justify-content: safe center;
}
.uh-daily__tick.is-pin-end {
  direction: rtl;
  justify-content: safe center;
}
.uh-daily__tick.is-pin-end > span {
  direction: ltr;
}
</style>
