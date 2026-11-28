<template>
  <section class="uh-compare" aria-labelledby="uh-compare-title">
    <header class="uh-compare__head">
      <h2 id="uh-compare-title">Compare apps <HelpTooltip :text="USAGE_HELP.compare" label="About Compare apps" /></h2>
      <p>Each app has its own quota, so values are compared, not added.</p>
    </header>
    <ul class="uh-compare__list">
      <li v-for="item in items" :key="item.key" class="uh-compare__item" :style="{ '--c': item.color }">
        <div class="uh-compare__name">{{ item.heading }}</div>
        <div class="uh-compare__window">{{ item.windowLabel }}</div>
        <div v-if="item.averageUsedAtReset !== null" class="uh-compare__value">{{ pct(item.averageUsedAtReset) }}</div>
        <div v-else class="uh-compare__value uh-compare__value--pending">No completed cycle yet</div>
        <div class="uh-compare__bar" aria-hidden="true">
          <span :style="{ width: `${Math.max(0, Math.min(100, item.averageUsedAtReset ?? 0))}%` }" />
        </div>
        <div class="uh-compare__note">
          avg. used at reset · limit hit {{ item.limitHits === null ? "—" : `${item.limitHits}×` }}
        </div>
      </li>
    </ul>
  </section>
</template>

<script setup lang="ts">
import HelpTooltip from "../common/HelpTooltip.vue";
import { USAGE_HELP } from "../../lib/usage-history.js";

export interface CompareItem {
  key: string;
  heading: string;
  windowLabel: string;
  color: string;
  averageUsedAtReset: number | null;
  limitHits: number | null;
}

defineProps<{ items: CompareItem[] }>();

const pct = (value: number) => `${Math.round(value)}%`;
</script>

<style scoped>
.uh-compare {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.uh-compare__head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px 12px;
}
.uh-compare__head h2 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}
.uh-compare__head p {
  margin: 0;
  color: var(--muted);
  font-size: 11px;
}
.uh-compare__list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 1px;
  margin: 0;
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--border);
  list-style: none;
}
.uh-compare__item {
  min-width: 0;
  padding: 10px 14px;
  background: var(--surface-pane);
}
.uh-compare__name {
  overflow: hidden;
  font-size: 12px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.uh-compare__window,
.uh-compare__note {
  color: var(--muted);
  font-size: 11px;
}
.uh-compare__value {
  margin-top: 4px;
  font-family: var(--usage-mono, monospace);
  font-size: 20px;
  font-weight: 600;
}
.uh-compare__value--pending {
  color: var(--muted);
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
}
.uh-compare__bar {
  height: 4px;
  margin: 4px 0;
  overflow: hidden;
  border-radius: 2px;
  background: rgba(var(--tint), 0.1);
}
.uh-compare__bar span {
  display: block;
  height: 100%;
  background: var(--c);
}
</style>
