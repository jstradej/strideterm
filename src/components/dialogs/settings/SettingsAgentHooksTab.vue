<template>
  <div class="settings-fields">
    <div>
      <div
        class="settings-check"
        title="Enable the local HTTP listener that receives notification events from Claude Code, Gemini CLI, Codex CLI, and GitHub Copilot hooks. Required before you can Configure any provider below."
      >
        <label class="settings-check__row">
          <input v-model="form.notifications.agentHook" type="checkbox" />
          <span>Agent notification hook</span>
        </label>
        <small class="settings-check__help">
          Turn this on, then configure each agent you use below. Hooks tell strIDEterm when an agent finishes or needs
          input.
        </small>
      </div>

      <div
        class="settings-check"
        title="Let strIDEterm answer Claude Code permission prompts for you. Equivalent to running the agent without permission prompts — every approval is recorded in the notification panel's Approvals tab. Questions (AskUserQuestion), plan approval (ExitPlanMode) and sandboxed network requests are never auto-approved."
      >
        <label class="settings-check__row" :class="{ 'settings-check__row--disabled': autoApproveLocked }">
          <input v-model="form.notifications.autoApprovePermissions" type="checkbox" :disabled="autoApproveLocked" />
          <span>Auto-approve permission prompts (Claude Code)</span>
        </label>
        <small class="settings-check__help">
          <strong>Equivalent to running without permission prompts.</strong> Your deny rules still apply. Questions
          (AskUserQuestion), plan approval (ExitPlanMode) and blocked network requests still need your input.
        </small>
        <small v-if="isRemote" class="settings-check__help settings-check__help--warn">
          Desktop only. Change this on the computer running the agent. You can review approvals here.
        </small>
        <small
          v-else-if="autoApproveOn && !autoApproveAvailable"
          class="settings-check__help settings-check__help--warn"
        >
          Auto-approval is on. Clear this checkbox to turn it off while you check the hook configuration.
        </small>
        <small v-else-if="!form.notifications.agentHook" class="settings-check__help settings-check__help--warn">
          Needs <strong>Agent notification hook</strong> above.
        </small>
        <small v-else-if="claudeHookStatus !== 'configured'" class="settings-check__help settings-check__help--warn">
          Needs the Claude Code hooks configured — use <strong>Configure Claude Code</strong> below (status:
          {{ claudeHookStatusLabel }}).
        </small>
        <small class="settings-check__help">
          Review each decision and its command in <strong>Notification Center → Approvals</strong> for 30 days.
        </small>
      </div>

      <div v-if="form.notifications.agentHook" class="hook-setup-section">
        <SettingsHookProviderSection
          v-for="(provider, index) in hookSettings.providers"
          :key="provider.id"
          :provider="provider"
          :status-labels="hookSettings.statusLabels"
          :hook-test-fail-label="hookSettings.hookTestFailLabel"
          :api="api"
          :spaced="index > 0"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { Transport } from "../../../transport.js";
import SettingsHookProviderSection from "./SettingsHookProviderSection.vue";
import type { AgentHookSettings } from "./useAgentHookSettings.js";
import { useSettingsForm } from "./settings-form.js";
const form = useSettingsForm();

const props = defineProps<{
  api?: Transport;
  hookSettings: Pick<AgentHookSettings, "providers" | "hookTestFailLabel"> & { statusLabels: Record<string, string> };
}>();
const claudeHookStatus = computed(
  () => props.hookSettings.providers.find((p) => p.id === "claude")?.status || "unknown",
);
const claudeHookStatusLabel = computed(
  () => props.hookSettings.statusLabels[claudeHookStatus.value] || claudeHookStatus.value,
);
const isRemote = computed(() => Boolean(props.api?.isRemote));
const autoApproveAvailable = computed(
  () => !isRemote.value && Boolean(form.notifications?.agentHook) && claudeHookStatus.value === "configured",
);
const autoApproveOn = computed(() => Boolean(form.notifications?.autoApprovePermissions));
// Missing prerequisites must never prevent the user from disabling an armed hook locally.
const autoApproveLocked = computed(() => isRemote.value || (!autoApproveAvailable.value && !autoApproveOn.value));
</script>

<style scoped>
.hook-setup-section {
  margin-top: 8px;
  display: grid;
  gap: 8px;
}
</style>
