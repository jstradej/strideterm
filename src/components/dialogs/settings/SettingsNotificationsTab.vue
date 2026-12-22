<template>
  <div class="settings-fields">
    <div>
      <h2 class="settings-section-heading">Sources</h2>
      <p
        class="notifications-hooks-hint"
        :class="{ 'notifications-hooks-hint--warn': hooksOff || attention.length }"
        data-testid="notifications-hooks-hint"
      >
        <strong v-if="hint.title">{{ hint.title }}</strong>
        {{ hint.body }}
        <button type="button" class="notifications-hooks-hint__link" @click="emit('openAgentHooks')">
          Open Agent hooks
        </button>
      </p>
      <div class="settings-check">
        <label class="settings-check__row">
          <input v-model="form.notifications.programStatus" type="checkbox" aria-describedby="program-status-help" />
          <span>Show program status (OSC 7501)</span>
        </label>
        <small id="program-status-help" class="settings-check__help">
          Tabs and the workspace list show when a program is working or waiting for approval, an answer or sign-in. This
          is separate from agent hooks and does not send notifications.
        </small>
      </div>

      <div class="settings-check">
        <label class="settings-check__row">
          <input v-model="form.notifications.agentTopic" type="checkbox" aria-describedby="agent-topic-help" />
          <span>Show the agent's topic in tab names and notifications</span>
        </label>
        <small id="agent-topic-help" class="settings-check__help">
          Claude Code, Codex and OpenCode announce what the conversation is about. Tabs you named yourself keep their
          name and show the topic in brackets. Topics also appear in Telegram messages and phone notifications.
        </small>
      </div>

      <div class="settings-check">
        <label class="settings-check__row">
          <input v-model="form.notifications.agentsOnly" type="checkbox" />
          <span>Notify only from AI agents</span>
        </label>
        <small class="settings-check__help">
          Mute alerts for ordinary shell commands. You can still enable them for a specific shell tab.
        </small>
      </div>

      <div class="settings-check">
        <label class="settings-check__row">
          <input v-model="form.notifications.subagentCompletion" type="checkbox" />
          <span>Notify on sub-agent completion</span>
        </label>
        <small class="settings-check__help">
          Get a separate alert each time a sub-agent finishes, even while the main agent is still working.
        </small>
      </div>

      <div class="settings-check">
        <label class="settings-check__row">
          <input v-model="form.notifications.shellIntegration" type="checkbox" />
          <span>Shell integration (OSC 133)</span>
        </label>
        <small class="settings-check__help">Let Bash, Zsh and PowerShell signal when a command finishes.</small>
      </div>
    </div>

    <div>
      <h2 class="settings-section-heading">Desktop and browser notifications</h2>
      <div v-if="browserPermission" class="settings-check">
        <button
          v-if="browserPermission === 'default'"
          type="button"
          class="button button--ghost button--small"
          :disabled="requestingPermission"
          @click="enableBrowserNotifications"
        >
          Enable browser notifications
        </button>
        <small class="settings-check__help" role="status">{{ browserPermissionMessage }}</small>
      </div>
      <div class="settings-check">
        <label class="settings-check__row">
          <input
            v-model="form.notifications.notifyOnActivity"
            type="checkbox"
            aria-describedby="notify-activity-help"
          />
          <span>Also notify me about background activity</span>
        </label>
        <small id="notify-activity-help" class="settings-check__help">
          Needs you and Ready to review already send alerts. Turn this on for routine activity such as pull request
          updates and successful checks.
        </small>
      </div>
    </div>

    <div>
      <h2 class="settings-section-heading">Timing</h2>
      <div class="settings-grid">
        <div v-for="timer in notificationTimers" :key="timer.key" class="settings-grid__field">
          <div class="settings-grid__label">
            <label :for="timer.key">{{ timer.label }} (ms)</label>
            <span
              v-if="Number.isInteger(form.notifications[timer.key]) && form.notifications[timer.key] >= timer.minimum"
            >
              {{ form.notifications[timer.key] / 1000 }} s
            </span>
          </div>
          <input
            :id="timer.key"
            v-model.number="form.notifications[timer.key]"
            type="number"
            :min="timer.minimum"
            step="1"
            class="settings-input"
            :aria-describedby="timer.key + '-help'"
          />
          <small :id="timer.key + '-help'" class="help-text">{{ timer.help }}</small>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { rlog } from "../../../lib/renderer-log.js";
import { notificationTimers, useSettingsForm } from "./settings-form.js";
import { hookNeedsAttention, type AgentHookSettings } from "./useAgentHookSettings.js";

const props = defineProps<{ hookSettings?: Pick<AgentHookSettings, "providers"> }>();
const emit = defineEmits<{ openAgentHooks: [] }>();
const browserPermission = ref<NotificationPermission | null>(
  !window.strideterm?.showSystemNotification && typeof window.Notification?.requestPermission === "function"
    ? window.Notification.permission
    : null,
);
const requestingPermission = ref(false);
const permissionError = ref(false);
const browserPermissionMessage = computed(() => {
  if (permissionError.value || browserPermission.value === "denied")
    return "To allow notifications, open this site's permissions in your browser.";
  if (browserPermission.value === "granted") return "This browser can show notifications while you work elsewhere.";
  return "Allow this browser to show notifications when the tab is in the background.";
});
async function enableBrowserNotifications() {
  if (requestingPermission.value) return;
  requestingPermission.value = true;
  permissionError.value = false;
  try {
    browserPermission.value = await window.Notification.requestPermission();
  } catch {
    rlog("warn", "Browser notification permission request failed");
    permissionError.value = true;
  } finally {
    requestingPermission.value = false;
  }
}

const form = useSettingsForm();
const hooksOff = computed(() => !form.notifications.agentHook);
const attention = computed(() =>
  (props.hookSettings?.providers ?? []).filter((p) => hookNeedsAttention(p.status)).map((p) => p.title),
);
const hint = computed(() => {
  if (hooksOff.value)
    return { title: "Agent hooks are off.", body: "strIDEterm isn't told when an agent finishes or needs input." };
  if (attention.value.length)
    return {
      title: `Hooks need attention: ${attention.value.join(", ")}.`,
      body: "Some agent events don't reach strIDEterm yet.",
    };
  return { title: "", body: "Agent alerts come from hooks you set up for each agent CLI." };
});
</script>

<style scoped>
.notifications-hooks-hint {
  margin: 12px 0 0;
  padding: 8px 10px;
  border-left: 3px solid color-mix(in srgb, var(--accent) 60%, var(--border));
  border-radius: 4px;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.4;
}
.notifications-hooks-hint--warn {
  border: 1px solid color-mix(in srgb, var(--warning, #fbbf24), transparent 55%);
  border-left: 3px solid var(--warning, #fbbf24);
  background: color-mix(in srgb, var(--warning, #fbbf24), transparent 92%);
  color: var(--text);
}
.notifications-hooks-hint__link {
  margin-left: 4px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  cursor: pointer;
}
.notifications-hooks-hint__link:hover {
  text-decoration: underline;
}
.settings-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr));
  gap: 16px;
}

.settings-grid__field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.settings-grid__label {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--muted);
}
</style>
