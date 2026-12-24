<template>
  <section class="dashboard-card" aria-label="Usage limits">
    <h2>
      <Gauge :size="18" aria-hidden="true" />Usage limits
      <button type="button" class="usage-link" aria-label="Open usage details" @click="emit('open')">
        Details <ChevronRight :size="15" aria-hidden="true" />
      </button>
    </h2>
    <p v-if="!settings.enabled" class="empty">Usage tracking is off.</p>
    <p v-else-if="!readings.length" class="empty" role="status">
      {{ loading ? "Reading limits…" : "No usage data available." }}
    </p>
    <div v-for="{ entry, quota } in readings" :key="entry.provider" class="reading">
      <div class="summary">
        <strong>{{ providerName(entry.provider) }}</strong>
        <span v-if="quota" class="percent">{{ usageText(quota.usedPercent, entry.provider) }}</span>
        <span v-else>Unavailable</span>
      </div>
      <template v-if="quota">
        <div class="track" aria-hidden="true">
          <div
            :style="{
              width: clampPercent(quota.usedPercent) + '%',
              background:
                quota.usedPercent >= 100
                  ? 'var(--danger)'
                  : quota.usedPercent >= 80
                    ? 'var(--accent)'
                    : 'var(--status-success)',
            }"
          ></div>
        </div>
        <div class="meta">
          <span>{{ quota.label }}{{ quota.scope ? " · " + quota.scope : "" }}</span>
          <span v-if="entry.refreshError">Last reading · {{ formatDuration(now - entry.checkedAt) }} ago</span>
          <span v-else-if="quota.resetsAt">Resets in {{ countdown(quota.resetsAt, now) }}</span>
        </div>
      </template>
    </div>
  </section>
</template>
<script setup lang="ts">
import { computed } from "vue";
import { Gauge, ChevronRight } from "@lucide/vue";
import { useAgentUsage } from "../../composables/useAgentUsage.js";
import { useAgentUsageSettings } from "../../composables/useAgentUsageSettings.js";
import { clampPercent, countdown, formatDuration, providerName, usageText } from "../../lib/usage-advice.js";
import { selectPacingWindow } from "../../lib/usage-pace.js";

defineProps<{ now: number }>();
const emit = defineEmits<{ open: [] }>();
const settings = useAgentUsageSettings();
const { entries, loading } = useAgentUsage();
const readings = computed(() =>
  settings.value.enabled
    ? entries.value
        .filter((entry) => entry.provider !== "gemini" || entry.windows.length)
        .map((entry) => ({
          entry,
          quota: entry.unavailable ? undefined : selectPacingWindow(entry.windows, entry.checkedAt)?.window,
        }))
    : [],
);
</script>
<style scoped>
.usage-link {
  margin-left: auto;
  display: flex;
  align-items: center;
  min-height: 44px;
  border: 0;
  gap: 2px;
  padding: 0 4px;
  font-size: 13px;
  color: var(--secondary);
}
.reading {
  padding: 13px var(--inset);
  border-top: 1px solid var(--border);
}
.summary,
.meta {
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 12px;
  overflow-wrap: anywhere;
}
.meta {
  color: var(--secondary);
  font-size: 12px;
}
.percent {
  font-weight: 600;
  font-size: 13px;
}
.track {
  margin: 8px 0;
  height: 7px;
  background: rgba(var(--tint), 0.09);
  border-radius: 5px;
}
.track div {
  height: 100%;
  border-radius: inherit;
}
</style>
