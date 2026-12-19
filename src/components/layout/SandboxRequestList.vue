<template>
  <div v-if="rows.length" class="sandbox-requests">
    <div
      v-for="record in rows"
      :key="record.key"
      class="sandbox-request"
      data-testid="sandbox-request"
      :data-outcome="record.outcome"
    >
      <p class="sandbox-request__source">{{ record.label }}</p>
      <p class="sandbox-request__destination" data-testid="sandbox-destination">
        <strong class="sandbox-request__domain">{{ split(record).domain }}</strong>
        <small v-if="record.destination !== split(record).domain" class="sandbox-request__host">{{
          record.destination
        }}</small>
      </p>
      <template v-if="record.outcome === 'pending'">
        <p v-if="record.deadlines.size" class="sandbox-request__hint">
          Answer by {{ deadlineLabel(record) }} or the connection will be refused.
        </p>
        <p v-else class="sandbox-request__hint">Waiting for your answer — it is refused if you do not give one.</p>
        <div class="notification-item__quick-actions">
          <button
            type="button"
            class="quick-action"
            data-testid="sandbox-allow-workspace"
            :disabled="record.busy"
            @click.stop="store.decide(api!, record.key, 'workspace')"
          >
            Always allow
          </button>
          <button
            type="button"
            class="quick-action"
            data-testid="sandbox-allow-once"
            :disabled="record.busy"
            @click.stop="store.decide(api!, record.key, 'once')"
          >
            Allow now
          </button>
          <button
            type="button"
            class="quick-action"
            data-testid="sandbox-deny"
            :disabled="record.busy"
            @click.stop="store.decide(api!, record.key, 'deny')"
          >
            Deny now
          </button>
          <button
            type="button"
            class="quick-action"
            data-testid="sandbox-deny-workspace"
            :disabled="record.busy"
            @click.stop="store.decide(api!, record.key, 'block')"
          >
            Always deny
          </button>
        </div>
        <p class="sandbox-request__hint">“Now” holds until this tab restarts.</p>
      </template>
      <template v-else>
        <p class="sandbox-request__outcome" data-testid="sandbox-outcome">{{ SANDBOX_OUTCOME_TEXT[record.outcome] }}</p>
        <div
          v-if="record.outcome === 'refused' || record.outcome === 'expired'"
          class="notification-item__quick-actions"
        >
          <button
            type="button"
            class="quick-action"
            data-testid="sandbox-allow-later"
            :disabled="record.busy"
            @click.stop="store.allowForWorkspace(api!, record.key)"
          >
            Always allow
          </button>
          <button
            type="button"
            class="quick-action"
            data-testid="sandbox-deny-later"
            :disabled="record.busy"
            @click.stop="store.blockForWorkspace(api!, record.key)"
          >
            Always deny
          </button>
        </div>
      </template>
    </div>
  </div>
  <p v-else class="notification-item__body" :title="fallback">{{ fallback }}</p>
</template>

<script setup lang="ts">
import { computed, inject } from "vue";
import { apiKey } from "../../types/keys.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { SANDBOX_OUTCOME_TEXT, useSandboxRequestsStore } from "../../stores/sandbox-requests.js";
import type { SandboxRequestRecord } from "../../stores/sandbox-requests.js";
import { splitRegistrableDomain } from "../../lib/sandbox-request-text.js";
import type { Transport } from "../../transport.js";

const props = defineProps<{ workspaceId: string; fallback: string }>();

const api = inject<Transport>(apiKey);
const store = useSandboxRequestsStore();
const notifStore = useNotificationStore();

// An entry the user removed from the history (or the caps dropped) takes its request with it.
const rows = computed(() =>
  store.records.filter(
    (record) => record.workspaceId === props.workspaceId && notifStore.findEventBySourceAlertId(record.alertId),
  ),
);

function split(record: SandboxRequestRecord): { prefix: string; domain: string } {
  return splitRegistrableDomain(record.host);
}

function deadlineLabel(record: SandboxRequestRecord): string {
  return new Date(Math.min(...record.deadlines.values())).toLocaleTimeString();
}
</script>

<style scoped>
.sandbox-requests {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  gap: 8px;
}
.sandbox-request {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 2px;
}
.sandbox-request p {
  margin: 0;
  overflow-wrap: anywhere;
}
.sandbox-request .notification-item__quick-actions {
  flex-wrap: wrap;
}
.sandbox-request__source,
.sandbox-request__hint {
  color: var(--muted);
  font-size: 11px;
}
.sandbox-request__domain {
  font-size: 13px;
}
.sandbox-request__host {
  margin-left: 6px;
  color: var(--muted);
  font-size: 11px;
}
.sandbox-request__outcome {
  font-size: 12px;
}
</style>
