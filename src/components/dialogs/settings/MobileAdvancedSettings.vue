<template>
  <details ref="advancedSettings" class="mobile-tab__advanced">
    <summary>Advanced</summary>

    <fieldset class="mobile-tab__mutation-group" :disabled="paused">
      <label
        class="form-label form-label--inline"
        title="Turns the whole Mobile feature on or off. Disabling stops the Firebase connection and any paired device stops receiving pushes/commands immediately (devices themselves stay paired)."
      >
        <input
          type="checkbox"
          :checked="mobileEnabled"
          :disabled="enableBusy || (secureStorageMissing && !mobileEnabled)"
          @change="emit('toggle-enabled', $event)"
        />
        <span>Enable Mobile</span>
      </label>
      <p v-if="secureStorageMissing" class="mobile-tab__error" role="alert">
        {{ secureStorageRequiredCopy }}
      </p>
      <p v-if="enableError" class="mobile-tab__error">{{ enableError }}</p>

      <template v-if="mobileEnabled">
        <!-- Connection health -->
        <div class="status-row">
          <span class="status-badge" :class="healthBadgeClass" :title="healthTitle">
            {{ healthLabel }}
          </span>
          <button
            type="button"
            class="button button--ghost"
            :disabled="healthBusy"
            title="Re-check the Firebase connection and, if disconnected, attempt to reconnect."
            @click="emit('refresh-health')"
          >
            {{ healthBusy ? "Refreshing…" : "Refresh" }}
          </button>
        </div>
        <p v-if="mobileConnectionHealth?.lastError" class="mobile-tab__error" :title="mobileConnectionHealth.lastError">
          {{ describeNetworkErrorCode(mobileConnectionHealth.lastError) ?? mobileConnectionHealth.lastError }}
        </p>

        <!-- Quota -->
        <div v-if="mobileQuota" class="quota-row" :title="quotaTitle">
          <div class="quota-bar"><div class="quota-bar__fill" :style="{ width: quotaPercent + '%' }" /></div>
          <span class="quota-label">
            {{ mobileQuota.used }} / {{ mobileQuota.limit }} pushes today ·
            {{ mobileQuota.reservedHighPriorityRemaining }} reserved for high-priority · resets
            {{ formatResetTime(mobileQuota.resetAt) }}
            <template v-if="mobileQuota.suppressedToday > 0">
              · {{ mobileQuota.suppressedToday }} suppressed by quota today
            </template>
          </span>
        </div>

        <!-- Relay can be disabled here after automatic setup during account registration. -->
        <div class="relay-block">
          <label
            class="form-label form-label--inline"
            title="Lets a paired phone open a terminal through the hosted relay when this desktop is not reachable on the network. Off means no connector and no socket exist at all."
          >
            <input
              type="checkbox"
              :checked="mobileRelayEnabled"
              :disabled="relayBusy"
              @change="emit('toggle-relay-enabled', $event)"
            />
            <span>Managed relay</span>
          </label>
          <p class="mobile-tab__intro relay-block__hint">
            Enabled automatically when you register this computer. Turn it off here any time. When connected, paired
            phones can open terminals from outside your network.
          </p>
          <p class="mobile-tab__intro relay-block__hint">
            Without it, a phone can only reach this desktop on your own network. With it, this desktop connects out to
            the relay and the phone reaches it through that — nothing on this machine is exposed to the internet.
          </p>
          <p class="mobile-tab__intro relay-block__hint">
            A relay session is end-to-end encrypted between this desktop and the phone; the relay forwards ciphertext it
            cannot read. Notifications and commands are end-to-end encrypted as well.
          </p>
          <label
            class="form-label form-label--inline"
            title="When on, this desktop refuses a relay session from a phone app that does not offer end-to-end encryption, instead of carrying that terminal in a form the relay could read."
          >
            <input
              type="checkbox"
              data-testid="relay-require-e2e"
              :checked="mobileRelayRequireE2e"
              :disabled="requireE2eBusy"
              @change="emit('toggle-require-e2e', $event)"
            />
            <span>Require end-to-end encryption over the relay</span>
          </label>
          <p class="mobile-tab__intro relay-block__hint">
            A phone that cannot encrypt end-to-end gets no relay session. Turn this off only for an older phone app.
          </p>
          <p v-if="requireE2eError" class="mobile-tab__error" role="alert">{{ requireE2eError }}</p>
          <p v-if="relayError" class="mobile-tab__error">{{ relayError }}</p>
          <div v-if="mobileRelayEnabled" class="status-row">
            <span class="status-badge" :class="relayBadgeClass" :title="relayTitle">{{ relayLabel }}</span>
            <button
              type="button"
              class="button button--ghost"
              :disabled="relayStatusBusy"
              title="Re-read the relay's own state."
              @click="emit('refresh-relay-status')"
            >
              {{ relayStatusBusy ? "Refreshing…" : "Refresh" }}
            </button>
          </div>
          <p
            v-if="mobileRelayEnabled && relayNetworkErrorText"
            class="mobile-tab__error"
            data-testid="relay-network-error"
            :title="mobileRelayStatus?.lastError"
          >
            {{ relayNetworkErrorText }}
          </p>
        </div>
      </template>
    </fieldset>
  </details>
</template>

<script setup lang="ts">
import { ref } from "vue";
import type { useAppStore } from "../../../stores/app.js";
import { describeNetworkErrorCode } from "../../../lib/network-error-copy.js";

defineProps<{
  paused: boolean;
  mobileEnabled: boolean;
  enableBusy: boolean;
  enableError: string;
  secureStorageMissing: boolean;
  secureStorageRequiredCopy: string;
  healthBadgeClass: string;
  healthTitle: string;
  healthLabel: string;
  healthBusy: boolean;
  mobileConnectionHealth: ReturnType<typeof useAppStore>["mobileConnectionHealth"];
  mobileQuota: ReturnType<typeof useAppStore>["mobileQuota"];
  quotaTitle: string;
  quotaPercent: number;
  mobileRelayEnabled: boolean;
  mobileRelayStatus: ReturnType<typeof useAppStore>["mobileRelayStatus"];
  mobileRelayRequireE2e: boolean;
  relayBusy: boolean;
  relayStatusBusy: boolean;
  relayError: string;
  relayBadgeClass: string;
  relayTitle: string;
  relayLabel: string;
  relayNetworkErrorText: string | null | undefined;
  requireE2eBusy: boolean;
  requireE2eError: string;
}>();
const emit = defineEmits<{
  "toggle-enabled": [event: Event];
  "refresh-health": [];
  "toggle-relay-enabled": [event: Event];
  "toggle-require-e2e": [event: Event];
  "refresh-relay-status": [];
}>();

const advancedSettings = ref<HTMLDetailsElement | null>(null);

function formatResetTime(ts: number): string {
  if (!ts) return "";
  return new Date(ts).toLocaleString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    day: "2-digit",
    month: "2-digit",
  });
}
</script>

<style scoped src="./mobile-connection-panel.css"></style>

<style scoped>
/* The collapsed tail of the tab. `display: grid` only once open, so the closed state is just the
   summary line and not a grid with a hidden row's gap under it. */
.mobile-tab__advanced {
  padding-top: 8px;
  border-top: 1px solid var(--border, #333);
}

.mobile-tab__advanced[open] {
  display: grid;
  gap: 10px;
}

.relay-block {
  display: grid;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: rgba(var(--tint), 0.03);
}

.relay-block__hint {
  margin: 0;
}

.form-label--inline {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  font-size: 13px;
}

.form-label--inline input[type="checkbox"] {
  width: auto;
  accent-color: var(--accent);
  margin: 0;
}

.status-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.status-badge {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 10px;
}

.badge--ok {
  background: rgba(0, 200, 100, 0.15);
  color: #0c6;
}

.badge--off {
  background: rgba(var(--tint), 0.06);
  color: var(--muted);
}

.badge--warn {
  background: rgba(255, 180, 0, 0.18);
  color: #b07a00;
}

.quota-row {
  display: grid;
  gap: 4px;
}

.quota-bar {
  height: 6px;
  border-radius: 3px;
  background: rgba(var(--tint), 0.08);
  overflow: hidden;
}

.quota-bar__fill {
  height: 100%;
  background: var(--accent);
  transition: width 0.2s ease;
}

.quota-label {
  font-size: 11px;
  color: var(--muted);
}
</style>
