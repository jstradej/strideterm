<template>
  <fieldset class="issue-agent" :disabled="disabled">
    <legend>Agent</legend>
    <CustomSelect
      :model-value="choices.agent"
      :options="[{ value: '', label: 'Create without an agent' }, ...agentOptions]"
      :disabled="disabled"
      aria-label="Agent"
      @update:model-value="selectAgent"
    />
    <template v-if="choices.agent">
      <div class="issue-agent__grid">
        <label>
          <span>Mode</span>
          <CustomSelect
            :model-value="choices.mode"
            :options="modeOptions"
            :disabled="disabled"
            aria-label="Development mode"
            @update:model-value="update({ mode: $event === 'implement' ? 'implement' : 'analyze' })"
          />
        </label>
        <label v-if="choices.mode === 'implement'">
          <span>Judge</span>
          <CustomSelect
            :model-value="choices.judge"
            :options="[{ value: '', label: 'No judge' }, ...agentOptions]"
            :disabled="disabled"
            aria-label="Judge"
            @update:model-value="update({ judge: $event as IssueDevelopmentChoices['judge'] })"
          />
        </label>
        <label>
          <span>Model</span>
          <ModelCombobox
            :model-value="choices.model"
            :options="modelOptions"
            :disabled="disabled"
            empty-label="Template default"
            aria-label="Model"
            @update:model-value="update({ model: $event })"
          />
        </label>
        <label v-if="effortOptions.length">
          <span>Effort</span>
          <CustomSelect
            :model-value="choices.effort"
            :options="[{ value: '', label: 'Template default' }, ...effortOptions]"
            :disabled="disabled"
            aria-label="Effort"
            @update:model-value="update({ effort: $event as IssueDevelopmentChoices['effort'] })"
          />
        </label>
      </div>
      <p v-if="choices.mode === 'implement' && choices.judge" class="issue-agent__notice">
        The Worker and Judge share the checkout. The task runner may create local commits.
      </p>
      <label class="issue-agent__instructions">
        <span>Extra instructions</span>
        <textarea
          :value="choices.task"
          rows="3"
          maxlength="32000"
          @input="update({ task: ($event.target as HTMLTextAreaElement).value })"
        />
      </label>
    </template>
  </fieldset>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { PROVIDER_CHOICES } from "../../../electron/shared/agent-provider-catalog.js";
import {
  issueDevelopmentAgentOptions,
  type IssueDevelopmentChoices,
  type IssueDevelopmentTemplate,
} from "../../lib/issue-development.js";
import CustomSelect from "./CustomSelect.vue";
import ModelCombobox from "./ModelCombobox.vue";

const props = defineProps<{ templates?: readonly IssueDevelopmentTemplate[]; disabled?: boolean }>();
const choices = defineModel<IssueDevelopmentChoices>({ required: true });

const agentOptions = computed(() => issueDevelopmentAgentOptions(props.templates));
const modeOptions = [
  { value: "analyze", label: "Analyze" },
  { value: "implement", label: "Implement" },
];
const provider = computed(() => PROVIDER_CHOICES.find(({ id }) => id === choices.value.agent));
const modelOptions = computed(() => (provider.value?.models ?? []).filter(({ id }) => id && id !== "default"));
const effortOptions = computed(() => (provider.value?.effortLevels ?? []).map((value) => ({ value, label: value })));

function update(patch: Partial<IssueDevelopmentChoices>) {
  choices.value = { ...choices.value, ...patch };
}

function selectAgent(value: unknown) {
  const agent = agentOptions.value.find((option) => option.value === value)?.value || "";
  if (agent !== choices.value.agent) update({ agent, model: "", effort: "" });
}
</script>

<style scoped>
.issue-agent {
  display: grid;
  min-width: 0;
  gap: 10px;
  margin: 14px 0 0;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
}

.issue-agent legend,
.issue-agent label > span,
.issue-agent__notice {
  color: var(--muted);
  font-size: 12px;
}

.issue-agent__notice {
  margin: 0;
}

.issue-agent__grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr));
  gap: 10px;
}

.issue-agent__grid label,
.issue-agent__instructions {
  display: grid;
  min-width: 0;
  gap: 4px;
}

.issue-agent__instructions textarea {
  min-width: 0;
  resize: vertical;
}
</style>
