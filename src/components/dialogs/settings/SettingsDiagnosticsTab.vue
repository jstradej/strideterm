<template>
  <div class="settings-fields">
    <div>
      <h2 class="settings-section-heading">Application log level</h2>
      <CustomSelect
        v-model="form.logLevel"
        aria-label="Application log level"
        class="settings-select"
        :options="logLevelOptions"
      />
      <small class="help-text"
        >Logs are in <code>~/.strideterm/logs/</code> by default. Choose <strong>debug</strong> or
        <strong>trace</strong> for more detail while investigating a problem.</small
      >
    </div>
    <div>
      <h2 class="settings-section-heading">Notification diagnostics</h2>
      <div
        class="settings-check"
        title="Verbose logging of detection decisions for diagnosing false positives / missed alerts. Writes to ~/.strideterm/logs/strideterm.log — paste excerpts into bug reports."
      >
        <label class="settings-check__row">
          <input v-model="form.notifications.debug" type="checkbox" />
          <span>Debug logging</span>
        </label>
        <small class="settings-check__help">
          Record why alerts were sent or skipped. Set the application log level to <strong>info</strong>,
          <strong>debug</strong> or <strong>trace</strong> to see these entries.
        </small>
      </div>

      <details v-if="hookSettings.metricsSnapshot" class="disclosure metrics-details">
        <summary class="metrics-summary">Notification metrics</summary>
        <div class="metrics-grid">
          <div class="metrics-cell">
            <span class="metrics-label">Uptime</span>
            <span class="metrics-value">{{
              hookSettings.formatMetricsUptime(hookSettings.metricsSnapshot.uptimeMs)
            }}</span>
          </div>
          <div class="metrics-cell">
            <span class="metrics-label">Hooks received</span>
            <span class="metrics-value">{{ hookSettings.metricsSnapshot.hooksReceived }}</span>
          </div>
          <div class="metrics-cell">
            <span class="metrics-label">Alerts total</span>
            <span class="metrics-value">{{ hookSettings.metricsSnapshot.alertsTotal }}</span>
          </div>
          <div class="metrics-cell">
            <span class="metrics-label">T1 / T2 / T3</span>
            <span class="metrics-value">
              {{ hookSettings.metricsSnapshot.alertsByTier[1] || 0 }} /
              {{ hookSettings.metricsSnapshot.alertsByTier[2] || 0 }} /
              {{ hookSettings.metricsSnapshot.alertsByTier[3] || 0 }}
            </span>
          </div>
          <div class="metrics-cell">
            <span class="metrics-label">Urgent / Normal</span>
            <span class="metrics-value">
              {{ hookSettings.metricsSnapshot.alertsByUrgency.urgent || 0 }} /
              {{ hookSettings.metricsSnapshot.alertsByUrgency.normal || 0 }}
            </span>
          </div>
          <div class="metrics-cell">
            <span class="metrics-label">Dismissed without interaction</span>
            <span class="metrics-value">{{ hookSettings.metricsSnapshot.dismissedWithoutInteraction }}</span>
          </div>
          <template v-if="hookSettings.metricsSnapshot.codexRequests">
            <div class="metrics-cell">
              <span class="metrics-label">Codex attempts</span>
              <span class="metrics-value">{{ hookSettings.metricsSnapshot.codexRequests.started }}</span>
            </div>
            <div class="metrics-cell">
              <span class="metrics-label">Completed / Failed / Cancelled</span>
              <span class="metrics-value">
                {{ hookSettings.metricsSnapshot.codexRequests.completed }} /
                {{ hookSettings.metricsSnapshot.codexRequests.failed }} /
                {{ hookSettings.metricsSnapshot.codexRequests.cancelled }}
              </span>
            </div>
          </template>
        </div>
        <small v-if="hookSettings.metricsSnapshot.codexRequests" class="help-text">
          Each Codex model request counts separately, including retries. A failed attempt can still lead to a successful
          turn.
        </small>
        <button
          type="button"
          class="button button--ghost button--small"
          title="Re-poll the notification metrics counters (hooks received, alerts emitted by tier and urgency, dismissals without interaction). Counters are kept in memory and reset when strIDEterm restarts."
          @click="hookSettings.refreshMetrics"
        >
          Refresh
        </button>
      </details>
    </div>
  </div>
</template>

<script setup lang="ts">
import CustomSelect from "../../common/CustomSelect.vue";
import type { AgentHookSettings } from "./useAgentHookSettings.js";
defineProps<{ hookSettings: Pick<AgentHookSettings, "metricsSnapshot" | "formatMetricsUptime" | "refreshMetrics"> }>();
const logLevelOptions = ["error", "warn", "info", "debug", "trace"].map((level) => ({ value: level, label: level }));
import { useSettingsForm } from "./settings-form.js";
const form = useSettingsForm();
</script>

<style scoped>
.settings-select {
  appearance: auto;
  max-width: 180px;
  cursor: pointer;
}
.metrics-details {
  margin-top: 10px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: rgba(var(--tint), 0.02);
}

.metrics-summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--muted);
  user-select: none;
}

.metrics-grid {
  margin-top: 8px;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px 16px;
}

.metrics-cell {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  padding: 3px 0;
}

.metrics-label {
  color: var(--muted);
}

.metrics-value {
  font-variant-numeric: tabular-nums;
  color: inherit;
}

.button--small {
  padding: 4px 10px;
  font-size: 12px;
}
</style>
