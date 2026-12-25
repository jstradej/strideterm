<template>
  <div class="usage-limit-actions">
    <p class="notification-item__body" :title="fallback">{{ fallback }}</p>
    <button v-if="warning?.sessions.length && canHandOver" type="button" class="quick-action" @click.stop="handOver">
      Hand over…
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useAppStore } from "../../stores/app.js";
import { useUsageWarningsStore } from "../../stores/usage-warnings.js";

const props = defineProps<{ warningId: string; fallback: string }>();
const app = useAppStore();
const store = useUsageWarningsStore();
const warning = computed(() => store.active.find((item) => item.id === props.warningId));
const canHandOver = computed(() => typeof app.getApi()?.startAgentHandoff === "function");

function handOver(): void {
  const current = warning.value;
  if (!current) return;
  app.openDialog("AgentHandoffDialog", {
    sourceSessionIds: current.sessions.map((session) => session.sessionId),
    warningId: current.id,
    onCancel: () => app.closeDialog(),
  });
}
</script>

<style scoped>
.usage-limit-actions button {
  margin-top: 6px;
}
@media (pointer: coarse) {
  .usage-limit-actions button {
    min-height: 44px;
  }
}
</style>
