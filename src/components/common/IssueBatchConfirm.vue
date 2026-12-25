<template>
  <div class="batch">
    <strong>{{ items.length }} issues · separate worktrees</strong>
    <ul>
      <li v-for="item in items" :key="developmentKey(item)">
        <span>{{ developmentLabel(item) }}</span>
        <code>{{ item.target.newBranchName }}</code>
      </li>
    </ul>
    <div class="batch-actions">
      <label
        >Parallel issues
        <CustomSelect
          class="batch-limit"
          aria-label="Parallel issues"
          :model-value="limit"
          :options="limitOptions"
          :disabled="busy || disabled"
          @update:model-value="limit = Number($event)"
        />
      </label>
      <button type="button" class="button" :disabled="busy || disabled || !valid" @click="submit">
        {{ busy ? "Submitting…" : "Start " + items.length + " issues" }}
      </button>
    </div>
    <p>
      The host starts the next issue after the agent’s first turn or the full Worker and Judge review. Without a
      completion signal, close the finished tab to free a slot.
    </p>
    <p v-if="error" role="alert">{{ error }}</p>
  </div>
</template>
<script setup lang="ts">
import { computed, ref, watch } from "vue";
import CustomSelect from "./CustomSelect.vue";
import { useAppStore } from "../../stores/app.js";
import { errorMessage } from "../../../electron/shared/error-message.js";
import {
  developmentBatchSchema,
  developmentKey,
  developmentLabel,
  MAX_CONCURRENCY,
  type DevelopmentRequest,
} from "../../../electron/shared/issue-development.js";

const props = defineProps<{ items: readonly DevelopmentRequest[]; disabled?: boolean }>();
const emit = defineEmits<{ started: [operationId: string]; "busy-change": [busy: boolean] }>();
const app = useAppStore();
const max = computed(() => Math.min(MAX_CONCURRENCY, props.items.length));
const limitOptions = computed(() => Array.from({ length: max.value }, (_, i) => ({ value: i + 1, label: `${i + 1}` })));
const limit = ref(2);
watch(max, (value) => {
  limit.value = Math.min(value || 1, limit.value);
});
const busy = ref(false);
const error = ref("");
const valid = computed(() => props.items.length > 0 && props.items.every((item) => item.agent));
const initialProfile = app.myActiveProfileId;
let previous: { signature: string; id: string } | undefined;
async function submit() {
  if (busy.value || props.disabled || !valid.value) return;
  busy.value = true;
  emit("busy-change", true);
  error.value = "";
  let operationId: string;
  try {
    const api = app.getApi();
    if (!api.developmentBatch || initialProfile !== app.myActiveProfileId)
      throw new Error("Open the issue list again in the connected profile.");
    const concurrency = Math.min(limit.value, max.value);
    const signature = JSON.stringify([concurrency, props.items.map(({ idempotencyKey: _key, ...item }) => item)]);
    if (previous?.signature !== signature) previous = { signature, id: crypto.randomUUID() };
    const idempotencyKey = previous.id;
    const input = developmentBatchSchema.parse({
      action: "start",
      concurrency,
      idempotencyKey,
      items: props.items.map((item, index) => ({ ...item, idempotencyKey: idempotencyKey + "-" + index })),
    });
    const result = await api.developmentBatch(input);
    operationId = result.operationId;
  } catch (cause) {
    error.value = errorMessage(cause);
    return;
  } finally {
    busy.value = false;
    emit("busy-change", false);
  }
  emit("started", operationId);
}
</script>
<style scoped>
.batch {
  display: grid;
  gap: 8px;
  min-width: 0;
  width: 100%;
  font-size: 13px;
  text-align: left;
}
.batch ul {
  margin: 0;
  padding: 0;
  max-height: min(20vh, 170px);
  overflow: auto;
}
.batch li,
.batch-actions,
.batch label {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.batch li,
.batch-actions {
  justify-content: space-between;
}
.batch li {
  border-bottom: 1px solid var(--border);
  padding: 5px 0;
  overflow-wrap: anywhere;
}
.batch-limit {
  --cs-width: 70px;
}
.batch code,
.batch p {
  color: var(--muted);
  font-size: 12px;
  margin: 0;
}
.batch [role="alert"] {
  color: var(--danger);
  overflow-wrap: anywhere;
}
</style>
