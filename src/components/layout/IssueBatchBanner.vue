<template>
  <div v-if="active" class="issue-batch-banner" role="status">
    <span><strong>Issue batch</strong> · {{ active.step }}</span>
    <button
      class="button button--ghost button--small"
      type="button"
      :disabled="busy"
      title="Keep started workspaces and agents running, cancel the rest"
      @click="cancel"
    >
      Stop queue
    </button>
    <span v-if="error" role="alert">{{ error }}</span>
  </div>
</template>
<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useAppStore } from "../../stores/app.js";
import { errorMessage } from "../../../electron/shared/error-message.js";
import { OPERATION_KIND_DEVELOPMENT_BATCH } from "../../../electron/shared/issue-development.js";
const app = useAppStore();
const active = computed(() =>
  app.payload?.operations?.running?.find(
    (op) => op.profileId === app.myActiveProfileId && op.kind === OPERATION_KIND_DEVELOPMENT_BATCH,
  ),
);
const busy = ref(false);
const error = ref("");
watch(
  () => active.value?.operationId,
  () => {
    error.value = "";
  },
);
async function cancel() {
  const operationId = active.value?.operationId;
  if (!operationId || busy.value) return;
  busy.value = true;
  try {
    await app.getApi().developmentBatch!({ action: "cancel", operationId });
  } catch (cause) {
    if (active.value?.operationId === operationId) error.value = errorMessage(cause);
  } finally {
    busy.value = false;
  }
}
</script>
<style scoped>
.issue-batch-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  background: var(--panel);
  border-bottom: 1px solid var(--border);
  padding: 4px 8px;
  min-width: 0;
  flex-wrap: wrap;
  font-size: 12px;
}
.issue-batch-banner [role="alert"] {
  color: var(--danger);
  overflow-wrap: anywhere;
}
</style>
<style>
.workspace:has(> .issue-batch-banner) {
  grid-template-rows: auto minmax(0, 1fr);
}
.workspace.workspace--usage-status-bar:has(> .issue-batch-banner) {
  grid-template-rows: auto minmax(0, 1fr) auto;
}
.workspace:has(> .issue-batch-banner):has(> .usage-limit-banners) {
  grid-template-rows: auto auto minmax(0, 1fr);
}
.workspace.workspace--usage-status-bar:has(> .issue-batch-banner):has(> .usage-limit-banners) {
  grid-template-rows: auto auto minmax(0, 1fr) auto;
}
</style>
