<template>
  <section class="dashboard-section" aria-label="Usage limits" data-section="usage" tabindex="-1">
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
    <div v-if="readings.length" class="readings">
      <div v-for="{ entry, shown, others } in readings" :key="entry.provider" class="reading">
        <div class="summary">
          <strong>{{ providerName(entry.provider) }}</strong>
          <span v-if="shown" class="percent">
            {{ usageText(shown.window.usedPercent, entry.provider) }}
            <span v-if="shown.pace" class="pace" :style="{ color: toneColor(shown.tone) }">
              · {{ PACE_LABEL[shown.pace.state] }}
            </span>
          </span>
          <span v-else class="muted">Unavailable</span>
        </div>
        <template v-if="shown">
          <div class="track" role="img" :aria-label="shown.ariaLabel">
            <div
              class="fill"
              :style="{ width: clampPercent(shown.window.usedPercent) + '%', background: toneColor(shown.tone) }"
            ></div>
            <span
              v-if="shown.pace?.elapsedPercent != null"
              class="even"
              :style="{ left: clampPercent(shown.pace.elapsedPercent) + '%' }"
              title="Even pace now"
            ></span>
          </div>
          <div class="meta">
            <span>{{ shown.displayName }}</span>
            <span v-if="entry.refreshError">Last reading · {{ formatDuration(now - entry.checkedAt) }} ago</span>
            <span v-else-if="shown.window.resetsAt">Resets in {{ countdown(shown.window.resetsAt, now) }}</span>
          </div>
          <div v-if="others.length" class="meta">
            <span>{{
              others
                .map((item) => `${item.shortName} ${usageText(item.window.usedPercent, entry.provider)}`)
                .join(" · ")
            }}</span>
          </div>
        </template>
      </div>
    </div>
  </section>
</template>
<script setup lang="ts">
import { computed } from "vue";
import { Gauge, ChevronRight } from "@lucide/vue";
import { useAgentUsage } from "../../composables/useAgentUsage.js";
import { useAgentUsageSettings } from "../../composables/useAgentUsageSettings.js";
import {
  PACE_LABEL,
  clampPercent,
  countdown,
  formatDuration,
  presentProvider,
  providerName,
  toneColor,
  usageText,
} from "../../lib/usage-advice.js";

defineProps<{ now: number }>();
const emit = defineEmits<{ open: [] }>();
const settings = useAgentUsageSettings();
const { entries, loading } = useAgentUsage();
const readings = computed(() =>
  settings.value.enabled
    ? entries.value
        .filter((entry) => entry.provider !== "gemini" || entry.windows.length)
        .map((entry) => {
          const presented = entry.unavailable ? undefined : presentProvider(entry);
          return {
            entry,
            shown: presented?.selected,
            // Model-scoped windows stay in the usage panel; the account-wide ones fit on one line.
            others: presented?.secondary.filter((item) => !item.window.scope) ?? [],
          };
        })
    : [],
);
</script>
<style scoped>
.usage-link {
  margin-left: auto;
  display: flex;
  align-items: center;
  min-height: 44px;
  min-width: 44px;
  gap: 2px;
  padding: 0 4px;
  font-size: 13px;
  color: var(--muted);
}
.readings {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr));
  column-gap: 24px;
}
.reading {
  min-width: 0;
  padding: 11px 4px;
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
  color: var(--muted);
  font-size: 12px;
}
.meta + .meta {
  margin-top: 4px;
}
.percent {
  font-weight: 600;
  font-size: 13px;
}
.muted {
  color: var(--muted);
}
.track {
  position: relative;
  margin: 8px 0;
  height: 7px;
  background: rgba(var(--tint), 0.09);
  border-radius: 5px;
}
.fill {
  height: 100%;
  border-radius: inherit;
}
.even {
  position: absolute;
  top: -3px;
  bottom: -3px;
  width: 2px;
  margin-left: -1px;
  background: var(--text);
  opacity: 0.7;
}
</style>
