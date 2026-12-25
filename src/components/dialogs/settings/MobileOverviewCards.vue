<template>
  <section class="mobile-tab__overview-grid" aria-label="Mobile connection summary">
    <article v-if="hostedAccessBlocked" class="mobile-tab__summary-card mobile-tab__summary-card--wide">
      <span class="mobile-tab__summary-label">Mobile access</span>
      <strong>A plan is required</strong>
      <span class="mobile-tab__summary-note">Choose a plan to connect phones and use the managed relay.</span>
      <button type="button" class="button button--ghost mobile-tab__card-action" @click="activeView = 'account'">
        Review plans
      </button>
    </article>
    <article
      v-if="!hostedAccessBlocked"
      class="mobile-tab__summary-card"
      :class="{ 'mobile-tab__summary-card--ready': overviewConnectionLabel === 'Connected' }"
    >
      <span class="mobile-tab__summary-label">Desktop connection</span>
      <div class="mobile-tab__summary-status" role="status" aria-live="polite">
        <span
          class="mobile-tab__state-icon"
          :class="
            overviewConnectionLabel === 'Connected' ? 'mobile-tab__state-icon--ready' : 'mobile-tab__state-icon--idle'
          "
          aria-hidden="true"
        >
          <svg v-if="overviewConnectionLabel === 'Connected'" viewBox="0 0 20 20" fill="none">
            <path
              d="m4 10 4 4 8-8"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
          <svg v-else viewBox="0 0 20 20" fill="none">
            <path d="M5 10h10" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
          </svg>
        </span>
        <strong>{{ overviewConnectionLabel }}</strong>
      </div>
      <div v-if="activePhones.length" class="mobile-tab__paired-phones">
        <span v-for="device in activePhones" :key="device.deviceId" class="mobile-tab__phone-name">
          Paired: {{ device.label?.trim() || device.platform || "Unnamed phone" }}
        </span>
      </div>
      <span v-else class="mobile-tab__summary-note">No phones paired yet.</span>
      <button
        v-if="activePhones.length"
        type="button"
        class="button button--ghost mobile-tab__card-action"
        @click="activeView = 'phones'"
      >
        <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path
            d="M4 10h11m-4-4 4 4-4 4"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        {{ activePhoneCount === 1 ? "View phone details" : "View phones" }}
      </button>
    </article>
    <article
      v-if="!hostedAccessBlocked"
      class="mobile-tab__summary-card"
      :class="{ 'mobile-tab__summary-card--ready': relayReady }"
    >
      <span class="mobile-tab__summary-label">Managed relay</span>
      <div class="mobile-tab__summary-status" role="status" aria-live="polite">
        <span
          class="mobile-tab__state-icon"
          :class="relayReady ? 'mobile-tab__state-icon--ready' : 'mobile-tab__state-icon--idle'"
          aria-hidden="true"
        >
          <svg v-if="relayReady" viewBox="0 0 20 20" fill="none">
            <path
              d="m4 10 4 4 8-8"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
          <svg v-else viewBox="0 0 20 20" fill="none">
            <path d="M5 10h10" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
          </svg>
        </span>
        <strong>{{ paused ? "Paused" : mobileRelayEnabled ? `Enabled · ${relayLabel}` : "Off" }}</strong>
      </div>
      <span class="mobile-tab__summary-note">{{ overviewRelayNote }}</span>
      <div
        v-if="mobileRelayEnabled && relayTraffic"
        class="mobile-tab__relay-traffic"
        title="Relayed payload bytes since this connector started. The counts reset when the connector restarts."
      >
        <span>Relay data this run</span>
        <strong :aria-label="`Received ${relayTraffic.received}, sent ${relayTraffic.sent}`"
          >↓ {{ relayTraffic.received }} · ↑ {{ relayTraffic.sent }}</strong
        >
      </div>
      <button
        type="button"
        class="button mobile-tab__card-action"
        :class="{ 'button--ghost': mobileRelayEnabled, 'mobile-tab__relay-action--stop': mobileRelayEnabled }"
        :disabled="paused || relayBusy"
        :title="
          mobileRelayEnabled
            ? 'Disconnects the relay and ends active remote sessions. Phones remain paired.'
            : 'Connects the managed relay for paired phones.'
        "
        @click="emit('set-relay-enabled', !mobileRelayEnabled)"
      >
        <svg v-if="mobileRelayEnabled" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <rect x="5" y="5" width="10" height="10" rx="1" fill="currentColor" />
        </svg>
        <svg v-else viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path d="M10 3v7m-4.5-5a7 7 0 1 0 9 0" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
        </svg>
        {{ relayBusy ? "Updating…" : mobileRelayEnabled ? "Disconnect relay" : "Enable relay" }}
      </button>
      <p v-if="activeView === 'overview' && relayError" class="mobile-tab__error" role="alert">
        {{ relayError }}
      </p>
      <p v-if="relayStatusError" class="mobile-tab__error" role="status">{{ relayStatusError }}</p>
    </article>
  </section>
</template>

<script setup lang="ts">
import type { useAppStore } from "../../../stores/app.js";

defineProps<{
  paused: boolean;
  hostedAccessBlocked: boolean;
  overviewConnectionLabel: string;
  activePhones: ReturnType<typeof useAppStore>["mobileDevices"];
  activePhoneCount: number;
  relayReady: boolean;
  mobileRelayEnabled: boolean;
  relayLabel: string;
  overviewRelayNote: string;
  relayTraffic: { received: string; sent: string } | null;
  relayBusy: boolean;
  relayError: string;
  relayStatusError: string;
}>();
const emit = defineEmits<{ "set-relay-enabled": [enabled: boolean] }>();
const activeView = defineModel<"overview" | "phones" | "account">("activeView", { required: true });
</script>

<style scoped src="./mobile-connection-panel.css"></style>

<style scoped>
.mobile-tab__overview-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.mobile-tab__summary-card {
  display: grid;
  gap: 5px;
  min-width: 0;
  padding: 13px;
  border: 1px solid var(--border, #333);
  border-radius: 8px;
  background: rgba(var(--tint), 0.025);
}

.mobile-tab__summary-card--ready {
  border-color: color-mix(in srgb, #34d399 34%, var(--border, #333));
}

.mobile-tab__summary-card--wide {
  grid-column: 1 / -1;
}

.mobile-tab__summary-label {
  color: var(--muted);
  font-size: 11px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

.mobile-tab__summary-note {
  color: var(--muted);
  font-size: 12px;
}

.mobile-tab__summary-status {
  display: flex;
  align-items: center;
  gap: 9px;
  min-height: 24px;
}

.mobile-tab__state-icon {
  display: grid;
  place-items: center;
  width: 23px;
  height: 23px;
  flex: none;
  border-radius: 50%;
}

.mobile-tab__state-icon svg {
  width: 15px;
  height: 15px;
}

.mobile-tab__state-icon--ready {
  color: #34d399;
  background: rgba(52, 211, 153, 0.12);
}

.mobile-tab__state-icon--idle {
  color: var(--muted);
  background: rgba(var(--tint), 0.07);
}

.mobile-tab__paired-phones {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 3px;
}

.mobile-tab__phone-name {
  max-width: 100%;
  padding: 3px 7px;
  border: 1px solid var(--border, #333);
  border-radius: 5px;
  color: var(--text);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.mobile-tab__relay-traffic {
  display: grid;
  gap: 2px;
  margin-top: 3px;
  padding-top: 8px;
  border-top: 1px solid var(--border, #333);
  font-size: 11px;
}

.mobile-tab__relay-traffic span {
  color: var(--muted);
}

.mobile-tab__relay-traffic strong {
  font-size: 12px;
}

.mobile-tab__relay-action--stop {
  color: var(--text);
}

.mobile-tab__relay-action--stop svg {
  color: #ff8ca4;
}

.mobile-tab__relay-action--stop:hover:not(:disabled) {
  background: rgba(255, 111, 141, 0.11);
}

@media (max-width: 520px) {
  .mobile-tab__overview-grid {
    grid-template-columns: 1fr;
  }
}
</style>
