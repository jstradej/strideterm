<template>
  <div v-if="data" class="ssh-host-key-warning" @keydown.esc.stop.prevent="reject">
    <div
      class="dialog"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="host-key-title"
      aria-describedby="host-key-description"
    >
      <header class="dialog__header">
        <h2 id="host-key-title" class="danger-title" tabindex="-1">
          {{ data.previous ? "Server key changed" : "Verify server key" }}
          <HelpTooltip
            text="An SSH host key identifies the server. Compare this fingerprint with one published by your administrator over a trusted channel before accepting it. If it changed unexpectedly, cancel and verify before reconnecting."
            label="Host key verification help"
          />
        </h2>
      </header>

      <div id="host-key-description" class="warning-content">
        <p>
          <strong v-if="data.host?.name">{{ data.host.name }} · </strong>
          <bdi>{{ data.host?.host }}:{{ data.host?.port || 22 }}</bdi>
        </p>

        <div v-if="data.previous" class="fingerprint-box fingerprint-box--previous">
          <p class="muted">Previously trusted ({{ data.previous.keyType || "unknown type" }}):</p>
          <code>{{ data.previous.fingerprint }}</code>
        </div>

        <div class="fingerprint-box">
          <p class="muted">Now presented ({{ data.keyType || "unknown type" }}):</p>
          <code>{{ data.fingerprint }}</code>
        </div>

        <p v-if="data.previous" class="warning-text">
          A server update or an attack could explain this change. Cancel unless you have verified the new fingerprint
          with the administrator through a trusted channel.
        </p>
        <p v-else class="warning-text">
          No key is saved for this server. Verify the fingerprint with the administrator through a trusted channel
          before accepting it.
        </p>
      </div>

      <footer class="dialog__footer">
        <button
          type="button"
          class="button button--ghost"
          ref="cancelButton"
          autofocus
          title="Cancel the connection and do not trust this fingerprint. Verify it with your server administrator before trying again."
          :disabled="busy"
          @click="reject"
        >
          Cancel
        </button>
        <button
          type="button"
          class="button"
          title="Continue for this connection only. The saved keys will stay unchanged."
          :disabled="busy"
          @click="acceptOnce"
        >
          Accept once
        </button>
        <button
          type="button"
          class="button button--danger"
          :title="
            data.previous
              ? 'Replace the saved fingerprint and trust this new one on future connections. Do this only after verifying the change with your server administrator.'
              : 'Save this fingerprint and trust it on future connections. Do this only after verifying it with your server administrator.'
          "
          :disabled="busy"
          @click="acceptPermanent"
        >
          {{ data.previous ? "Replace saved key" : "Trust permanently" }}
        </button>
      </footer>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useSshStore } from "../../stores/ssh.js";
import HelpTooltip from "../common/HelpTooltip.vue";

interface HostKeyWarning {
  sessionId: string;
  promptId: string;
  host?: { name?: string; host?: string; port?: number };
  previous?: { keyType?: string; fingerprint?: string };
  keyType?: string;
  fingerprint?: string;
}

const props = withDefaults(
  defineProps<{
    warning?: HostKeyWarning | null;
  }>(),
  {
    warning: null,
  },
);

const sshStore = useSshStore();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const data = computed(() => props.warning || (sshStore.hostKeyWarning as any as HostKeyWarning | null));
const busy = ref(false);
const cancelButton = ref<HTMLButtonElement>();

watch(
  () => data.value?.promptId,
  () => {
    busy.value = false;
    nextTick(() => cancelButton.value?.focus({ preventScroll: true }));
  },
  { immediate: true },
);

async function reject() {
  if (!data.value?.sessionId || busy.value) return;
  const promptId = data.value.promptId;
  busy.value = true;
  await sshStore.rejectHostKey(data.value.sessionId, promptId);
  if (data.value?.promptId === promptId) busy.value = false;
}

async function acceptOnce() {
  if (!data.value?.sessionId || busy.value) return;
  const promptId = data.value.promptId;
  busy.value = true;
  await sshStore.acceptHostKey(data.value.sessionId, "once", promptId);
  if (data.value?.promptId === promptId) busy.value = false;
}

async function acceptPermanent() {
  if (!data.value?.sessionId || busy.value) return;
  const promptId = data.value.promptId;
  busy.value = true;
  await sshStore.acceptHostKey(data.value.sessionId, "permanent", promptId);
  if (data.value?.promptId === promptId) busy.value = false;
}
</script>

<style scoped>
.ssh-host-key-warning {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: auto;
  padding: 12px;
  box-sizing: border-box;
}
.dialog {
  width: 540px;
  max-width: 95vw;
  max-height: 95%;
  overflow-y: auto;
  box-sizing: border-box;
  background: #1e1e20;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 20px;
}
.danger-title {
  color: var(--danger, #ff6b6b);
  margin: 0;
}
.warning-content {
  overflow-wrap: anywhere;
  margin: 20px 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.fingerprint-box {
  background: rgba(0, 0, 0, 0.3);
  padding: 12px;
  border-radius: 4px;
  border: 1px solid rgba(var(--tint), 0.1);
}
.fingerprint-box--previous {
  border-left: 3px solid #f59e0b;
}
.fingerprint-box code {
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 13px;
  word-break: break-all;
}
.muted {
  color: var(--muted);
  font-size: 12px;
  margin: 0 0 4px 0;
}
.warning-text {
  color: var(--warning, #fbbf24);
  font-size: 13px;
  margin: 0;
}
.dialog__footer {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: flex-end;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}
.dialog__footer .button {
  min-height: 40px;
}
.button--danger {
  background: #b91c1c;
  color: #fff;
}
@media (max-width: 520px) {
  .dialog {
    width: 100%;
    max-width: 100%;
    padding: 16px;
  }
  .dialog__footer {
    display: grid;
    grid-template-columns: 1fr;
  }
}
</style>
