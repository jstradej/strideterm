<template>
  <section class="agent-attachments" data-testid="jira-agent-attachments">
    <h2 class="settings-section-heading">Agent attachment folder</h2>
    <div class="agent-attachments__row">
      <label class="agent-attachments__field">
        <span>Max files</span>
        <input
          v-model.number="draft.maxFiles"
          type="number"
          data-testid="jira-agent-attachments-files"
          :min="1"
          :max="JIRA_AGENT_ATTACHMENT_MAX_FILES_LIMIT"
          :disabled="isRemote"
          @change="normalizeDraft"
        />
      </label>
      <label class="agent-attachments__field">
        <span>Max size (MB)</span>
        <input
          v-model.number="draft.maxMegabytes"
          type="number"
          data-testid="jira-agent-attachments-megabytes"
          :min="1"
          :max="JIRA_AGENT_ATTACHMENT_MAX_MEGABYTES_LIMIT"
          :disabled="isRemote"
          @change="normalizeDraft"
        />
      </label>
    </div>
    <small class="agent-attachments__hint">
      These limits apply separately to the Jira and GitHub attachment folders in each workspace. When a download would
      exceed either limit, the oldest files are deleted to make room. Removing the workspace deletes its folders.
    </small>
    <small v-if="isRemote" class="agent-attachments__hint agent-attachments__hint--warn">
      Desktop only — change this on the machine that runs strIDEterm.
    </small>
  </section>
</template>

<script setup lang="ts">
import { computed, inject, reactive, watch } from "vue";
import { apiKey } from "../../../types/keys.js";
import type { Transport } from "../../../transport.js";
import { changedSettingsFields, useSettingsAutosave } from "../../../composables/useSettingsAutosave.js";
import {
  DEFAULT_JIRA_AGENT_ATTACHMENT_LIMITS,
  JIRA_AGENT_ATTACHMENT_MAX_FILES_LIMIT,
  JIRA_AGENT_ATTACHMENT_MAX_MEGABYTES_LIMIT,
  normalizeJiraAgentAttachmentLimits,
  type JiraAgentAttachmentLimits,
} from "../../../../electron/shared/jira-agent-attachments.js";

const props = defineProps<{ value?: Partial<JiraAgentAttachmentLimits> }>();
const api = inject<Transport>(apiKey);

const isRemote = computed(() => Boolean(api?.isRemote));
const draft = reactive<JiraAgentAttachmentLimits>({ ...DEFAULT_JIRA_AGENT_ATTACHMENT_LIMITS });

function adoptProps() {
  Object.assign(draft, normalizeJiraAgentAttachmentLimits(props.value));
}
adoptProps();
const autosave = useSettingsAutosave(
  () => ({ maxFiles: draft.maxFiles, maxMegabytes: draft.maxMegabytes }),
  async (next, previous) => {
    if (isRemote.value) return;
    if (!api?.setJiraAgentAttachmentLimits) throw new Error("Agent attachment limits are unavailable on this machine.");
    await api.setJiraAgentAttachmentLimits(changedSettingsFields(next, previous));
  },
  {
    validate: (next) =>
      !Number.isInteger(next.maxFiles) || next.maxFiles < 1 || next.maxFiles > JIRA_AGENT_ATTACHMENT_MAX_FILES_LIMIT
        ? `Max files must be between 1 and ${JIRA_AGENT_ATTACHMENT_MAX_FILES_LIMIT}.`
        : !Number.isInteger(next.maxMegabytes) ||
            next.maxMegabytes < 1 ||
            next.maxMegabytes > JIRA_AGENT_ATTACHMENT_MAX_MEGABYTES_LIMIT
          ? `Max size must be between 1 and ${JIRA_AGENT_ATTACHMENT_MAX_MEGABYTES_LIMIT} MB.`
          : undefined,
  },
);
watch(
  () => props.value,
  () => autosave.adopt(adoptProps),
  { deep: true },
);

function normalizeDraft() {
  const next = normalizeJiraAgentAttachmentLimits(draft);
  Object.assign(draft, next);
}
</script>

<style scoped>
.agent-attachments {
  display: grid;
  gap: 8px;
  margin-bottom: 20px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--border);
}
.agent-attachments__row {
  display: flex;
  gap: 12px;
}
.agent-attachments__field {
  display: grid;
  gap: 4px;
  font-size: 12px;
  color: var(--muted);
}
.agent-attachments__field input {
  width: 110px;
  font: inherit;
  font-size: 13px;
}
.agent-attachments__hint {
  color: var(--muted);
  font-size: 12px;
  line-height: 1.4;
}
.agent-attachments__hint--warn {
  color: var(--warning, var(--muted));
}
</style>
