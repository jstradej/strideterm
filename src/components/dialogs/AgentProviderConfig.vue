<template>
  <div class="agent-config-section">
    <div class="agent-config-section__header">
      <span class="agent-config-section__label">{{ sectionLabel }}</span>
      <button
        v-if="!compact"
        type="button"
        class="button button--ghost agent-config-section__advanced-btn"
        @click="toggleOverride"
      >
        {{ commandOverride ? "Use provider picker" : "Advanced: custom command" }}
      </button>
    </div>
    <template v-if="!commandOverride">
      <div class="grid" :class="effortOptions.length ? 'grid--3col' : 'grid--2col'">
        <label>
          <span>Provider</span>
          <CustomSelect v-model="providerId" :options="providerOptions" />
        </label>
        <label
          title="Leave empty for the CLI's own default, pick from the suggestion list, or type any model ID your CLI version supports — Codex and Gemini change their model catalog often and we don't want a rebuild every time."
        >
          <span>Model</span>
          <ModelCombobox v-model="model" :options="modelOptions" @commit="emit('commit')" />
        </label>
        <label
          v-if="effortOptions.length"
          title="Reasoning effort passed to the CLI. Default leaves it to the CLI's own setting."
        >
          <span>Effort</span>
          <CustomSelect v-model="effort" :options="effortOptions" />
        </label>
      </div>
      <label v-if="!lockPermissions" class="checkbox-inline" :title="skipPermissionsTitle">
        <input v-model="skipPermissions" type="checkbox" />
        <span>Skip permission prompts (dangerous)</span>
      </label>
    </template>
    <label v-else title="Enter the full command to launch this CLI, including any flags or arguments.">
      <span>{{ commandLabel }}</span>
      <input v-model="panelCommandModel" :placeholder="commandPlaceholder" maxlength="500" />
    </label>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import CustomSelect from "../common/CustomSelect.vue";
import ModelCombobox from "../common/ModelCombobox.vue";
import { PROVIDER_CHOICES, buildProviderCommand, type ProviderConfig } from "../../lib/agent-providers.js";

interface Props {
  role: "worker" | "judge";
  provider: ProviderConfig;
  panelCommand: string;
  commandOverride: boolean;
  /** No "Advanced: custom command" switch: the provider picker is the only way to set the agent. */
  compact?: boolean;
  lockPermissions?: boolean;
  providerOptions: Array<{ value: string; label: string; disabled?: boolean }>;
}

const props = defineProps<Props>();
const emit = defineEmits<{
  "update:provider": [provider: ProviderConfig];
  "update:panelCommand": [command: string];
  "update:commandOverride": [value: boolean];
  /** The user finished a change (picked, toggled, or left the model field), so the parent may save it. */
  commit: [];
}>();

const sectionLabel = computed(() => (props.role === "worker" ? "Worker agent" : "Judge agent"));
// Says what the flag actually changes. For the judge it also names what still
// holds it back, so unchecked isn't mistaken for the only thing keeping the
// evaluator out of your source tree.
const skipPermissionsTitle = computed(() =>
  props.role === "worker"
    ? "Launch with the provider's permission-bypass flag: the agent edits files and runs commands without stopping to ask. Required for an unattended loop."
    : "Launch with the provider's permission-bypass flag so the evaluation runs unattended — nothing can answer a prompt on the loop's behalf, and hitting one pauses the task. Its prompt still restricts it to read-only inspection plus its own verdict files.",
);
const commandLabel = computed(() => (props.role === "worker" ? "Worker command" : "Judge command"));
const commandPlaceholder = computed(() =>
  props.role === "worker"
    ? "claude --dangerously-skip-permissions --model sonnet"
    : "claude --dangerously-skip-permissions --model opus",
);
const modelOptions = computed(() => {
  const p = PROVIDER_CHOICES.find((c) => c.id === props.provider.providerId);
  return (p?.models || []).map((m) => ({
    id: m.id,
    name: m.name + (m.suggestedRole === props.role ? " (suggested)" : ""),
  }));
});

const effortOptions = computed(() => {
  const levels = PROVIDER_CHOICES.find((c) => c.id === props.provider.providerId)?.effortLevels ?? [];
  return levels.length ? [{ value: "", label: "Default" }, ...levels.map((l) => ({ value: l, label: l }))] : [];
});

// Per-field writable computeds so CustomSelect/input v-model bindings can
// stay simple, without mutating the `provider` prop object directly
// (vue/no-mutating-props) — each emits a merged copy via update:provider.
// Switching provider auto-selects the suggested model (and its effort) for this
// role and resets skipPermissions to the provider default — all in ONE emit.
// A separate @change handler can't do it: the prop still holds the old
// providerId until the parent re-renders, so its emit reverted the switch.
const providerId = computed({
  get: () => props.provider.providerId,
  set: (v: string) => {
    const p = PROVIDER_CHOICES.find((c) => c.id === v);
    const suggested = p?.models?.find((m) => m.suggestedRole === props.role) || p?.models?.[0];
    emit("update:provider", {
      ...props.provider,
      providerId: v,
      model: suggested ? suggested.id : props.provider.model,
      effort: suggested?.suggestedEffort ?? "",
      skipPermissions:
        p && !props.lockPermissions ? (p.defaultSkipPermissions ?? false) : props.provider.skipPermissions,
    });
    emit("commit");
  },
});
const model = computed({
  get: () => props.provider.model,
  set: (v: string) => emit("update:provider", { ...props.provider, model: v }),
});
const effort = computed({
  get: () => props.provider.effort ?? "",
  set: (v: string) => {
    emit("update:provider", { ...props.provider, effort: v });
    emit("commit");
  },
});
const skipPermissions = computed({
  get: () => props.provider.skipPermissions,
  set: (v: boolean) => {
    emit("update:provider", { ...props.provider, skipPermissions: v });
    emit("commit");
  },
});
const panelCommandModel = computed({
  get: () => props.panelCommand,
  set: (v: string) => emit("update:panelCommand", v),
});

function toggleOverride() {
  // When enabling advanced custom command, prefill with current picker state
  if (!props.commandOverride) {
    emit(
      "update:panelCommand",
      buildProviderCommand({
        providerId: props.provider.providerId,
        model: props.provider.model,
        effort: props.provider.effort,
        skipPermissions: props.provider.skipPermissions,
      }),
    );
  }
  emit("update:commandOverride", !props.commandOverride);
}
</script>

<style scoped>
.agent-config-section {
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 10px 12px;
  margin-bottom: 0;
}
.agent-config-section__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}
.agent-config-section__label {
  font-size: 12px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  opacity: 0.7;
}
.agent-config-section__advanced-btn {
  font-size: 11px;
  padding: 2px 8px;
  opacity: 0.7;
}
.agent-config-section__advanced-btn:hover {
  opacity: 1;
}
.grid--2col {
  grid-template-columns: 1fr 1fr;
}
.grid--3col {
  grid-template-columns: 1fr 1fr minmax(90px, 0.6fr);
}
/* Force matching height for the Provider select and the Model input next to it
   — browser defaults render native select / input at slightly different heights
   which looked ragged in the agent config grid. */
.agent-config-section input[type="text"],
.agent-config-section input:not([type]),
.agent-config-section select {
  box-sizing: border-box;
  height: 32px;
  padding: 4px 8px;
  line-height: 20px;
}
.checkbox-inline {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  cursor: pointer;
  font-size: 12px;
  opacity: 0.85;
}
.checkbox-inline input {
  width: auto;
  margin: 0;
}
.agent-config-section__isolation-note {
  margin: 8px 0 0;
  font-size: 11px;
  opacity: 0.75;
}
</style>
