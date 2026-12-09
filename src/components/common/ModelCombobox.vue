<template>
  <div class="model-combobox">
    <Combobox
      ref="comboboxRef"
      :model-value="modelValue"
      :options="rows"
      :placeholder="emptyLabel"
      :aria-label="ariaLabel"
      toggle-label="Show models"
      toggle-class="model-combobox__toggle"
      :disabled="disabled"
      :invalid="!!error"
      :filter-options="filterRows"
      :custom-label="customLabel"
      :maxlength="MODEL_ID_MAX_LENGTH"
      @update:model-value="onUpdate"
      @commit="onCommit"
    />
    <p v-if="error" class="model-combobox__error" role="alert">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch } from "vue";
import Combobox from "./Combobox.vue";
import type { ComboboxOption } from "./combobox-options.js";
import { MODEL_ID_MAX_LENGTH, MODEL_ID_RULE, isValidModelId } from "../../lib/agent-providers.js";

interface ModelOption {
  id: string;
  name: string;
}

interface Props {
  modelValue?: string;
  options?: ModelOption[];
  /** Label of the explicit empty option. */
  emptyLabel?: string;
  disabled?: boolean;
  ariaLabel?: string;
}

const props = withDefaults(defineProps<Props>(), {
  modelValue: "",
  options: () => [],
  emptyLabel: "Default (the CLI picks the model)",
  disabled: false,
  ariaLabel: "",
});

const emit = defineEmits<{
  "update:modelValue": [value: string];
  /** The user finished choosing: picked a row, pressed Enter, or left the field. */
  commit: [value: string];
}>();

const comboboxRef = ref<InstanceType<typeof Combobox> | null>(null);
// The typed text; the error follows it even before the parent echoes the value back.
const text = ref(props.modelValue);
watch(
  () => props.modelValue,
  (value) => {
    text.value = value;
  },
);

const error = computed(() => (isValidModelId(text.value) ? "" : MODEL_ID_RULE));

const rows = computed<ComboboxOption[]>(() => [
  { value: "", label: props.emptyLabel },
  ...props.options
    .filter((o) => o.id !== "")
    .map((o) => ({ value: o.id, label: o.name === o.id ? o.id : `${o.name} (${o.id})` })),
]);

function filterRows(all: ComboboxOption[], query: string): ComboboxOption[] {
  const q = query.toLowerCase();
  return q
    ? all.filter((r) => r.value !== "" && (r.value.toLowerCase().includes(q) || r.label.toLowerCase().includes(q)))
    : all;
}

function customLabel(typed: string): string {
  const known = props.options.some((o) => o.id === typed);
  return !known && isValidModelId(typed) ? `Use "${typed}"` : "";
}

// Only a picked row commits: typed text reaches the parent through v-model, as before the
// shared Combobox existed.
function onCommit(value: string, reason: "pick" | "text") {
  if (reason === "pick") emit("commit", value);
}

function onUpdate(value: string) {
  text.value = value;
  emit("update:modelValue", value);
}

defineExpose({ focus: () => comboboxRef.value?.focus() });
</script>

<style scoped>
.model-combobox {
  position: relative;
  width: 100%;
}
.model-combobox__error {
  margin: 4px 0 0;
  font-size: 11px;
  color: var(--danger, #e5534b);
  text-transform: none;
  letter-spacing: normal;
}
</style>
