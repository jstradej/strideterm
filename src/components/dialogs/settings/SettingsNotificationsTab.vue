<template>
  <div class="settings-fields">
    <div>
      <h2 class="settings-section-heading">Sources</h2>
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
import { notificationTimers, useSettingsForm } from "./settings-form.js";
const form = useSettingsForm();
</script>

<style scoped>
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
