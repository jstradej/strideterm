<template>
  <section class="usage-settings" aria-label="Usage settings">
    <div class="usage-settings__bar">
      <button
        type="button"
        class="usage-settings__toggle"
        :aria-expanded="open ? 'true' : 'false'"
        aria-controls="usage-settings-body"
        @click="toggle"
      >
        <ChevronRight :size="14" class="usage-settings__chevron" :class="{ 'is-open': open }" aria-hidden="true" />
        <span class="usage-settings__title">Settings</span>
        <span class="usage-settings__summary">{{ summary }}</span>
      </button>
      <button v-if="!readOnly" type="button" class="usage-settings__view" @click="emit('open-history')">
        View history
      </button>
    </div>
    <div v-show="open" id="usage-settings-body" class="usage-settings__body">
      <template v-if="!readOnly">
        <label class="notification-center__usage-pin">
          <input
            class="usage-settings__enabled"
            type="checkbox"
            :checked="settings.enabled"
            @change="update({ enabled: checked($event) }, $event)"
          />
          Check usage
        </label>
        <div class="usage-settings__row" :class="{ 'usage-settings__row--off': !settings.enabled }">
          Check every
          <CustomSelect
            class="usage-settings__interval"
            aria-label="Check usage every"
            :model-value="settings.intervalMinutes"
            :options="intervalChoices"
            :disabled="!settings.enabled"
            @update:model-value="update({ intervalMinutes: Number($event) })"
          />
          <HelpTooltip
            label="About check interval"
            text="How often strIDEterm asks the Claude and Codex CLIs for their current usage. A shorter interval keeps the numbers fresher but queries the CLIs more often."
          />
        </div>
      </template>
      <p v-else class="usage-settings__readonly">
        {{
          settings.enabled
            ? `Usage is checked every ${intervalLabel(settings.intervalMinutes)} on the desktop.`
            : "Usage checks are off on the desktop."
        }}
        Change this in strIDEterm on that computer.
      </p>
      <label class="notification-center__usage-pin" :class="{ 'usage-settings__row--off': !settings.enabled }">
        <input
          class="notification-center__usage-pin-checkbox"
          type="checkbox"
          :checked="usageStatusBarVisible"
          :disabled="!settings.enabled"
          @change="emit('usage-status-bar-visibility', checked($event))"
        />
        Pin usage to bottom bar
      </label>
      <template v-if="!readOnly">
        <div class="notification-center__usage-pin usage-settings__history">
          <label class="usage-settings__history-toggle">
            <input
              class="usage-settings__record"
              type="checkbox"
              :checked="settings.recordHistory"
              @change="update({ recordHistory: checked($event) }, $event)"
            />
            Keep local usage history
          </label>
          <HelpTooltip
            label="About local usage history"
            text="Each usage check is saved in a local SQLite database on this computer and kept for 180 days. It feeds the history window and lets the chart follow the recorded usage instead of a straight line."
          />
        </div>
        <p class="usage-settings__hint">
          Stored on this computer only. Checks keep running in the background while strIDEterm is open, even when Usage
          isn't shown.
        </p>
        <label class="notification-center__usage-pin" :class="{ 'usage-settings__row--off': !settings.enabled }">
          <input
            class="usage-settings__warnings"
            type="checkbox"
            :checked="settings.limitWarnings"
            :disabled="!settings.enabled"
            @change="update({ limitWarnings: checked($event) }, $event)"
          />
          Warn before a usage limit runs out
        </label>
        <div class="usage-settings__row" :class="{ 'usage-settings__row--off': !warningsOn }">
          Warn at
          <CustomSelect
            class="usage-settings__warn-at"
            aria-label="Warn at this share of a usage limit"
            :model-value="settings.warnAtPercent"
            :options="percentChoices"
            :disabled="!warningsOn"
            @update:model-value="update({ warnAtPercent: Number($event) })"
          />
          used
        </div>
        <label class="notification-center__usage-pin" :class="{ 'usage-settings__row--off': !warningsOn }">
          <input
            class="usage-settings__snapshot"
            type="checkbox"
            :checked="settings.autoSnapshot"
            :disabled="!warningsOn"
            @change="update({ autoSnapshot: checked($event) }, $event)"
          />
          Save handoff files when a warning appears
        </label>
        <p class="usage-settings__hint">
          Warnings cover the default Claude and Codex sign-ins while agents run on them, also when the limit is forecast
          to run out within 30 minutes. Saving only writes files into the tab's folder; it never writes to an agent.
        </p>
      </template>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, inject, ref } from "vue";
import { ChevronRight } from "@lucide/vue";
import {
  USAGE_INTERVAL_OPTIONS,
  USAGE_WARN_PERCENT_OPTIONS,
  type AgentUsageSettings,
} from "../../../../electron/shared/agent-usage.js";
import CustomSelect from "../../common/CustomSelect.vue";
import HelpTooltip from "../../common/HelpTooltip.vue";
import { useAgentUsageSettings } from "../../../composables/useAgentUsageSettings.js";
import { useAppStore } from "../../../stores/app.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { apiKey } from "../../../types/keys.js";
import { isPeerWindow } from "../../../window-backend.js";

defineProps<{ usageStatusBarVisible: boolean }>();
const emit = defineEmits<{ "usage-status-bar-visibility": [value: boolean]; "open-history": [] }>();

const appStore = useAppStore();
const notifStore = useNotificationStore();
const injectedApi = inject(apiKey, null);
const settings = useAgentUsageSettings();
const intervalChoices = USAGE_INTERVAL_OPTIONS.map((minutes) => ({ value: minutes, label: intervalLabel(minutes) }));
const percentChoices = USAGE_WARN_PERCENT_OPTIONS.map((percent) => ({ value: percent, label: `${percent}%` }));
const warningsOn = computed(() => settings.value.enabled && settings.value.limitWarnings);
const readOnly = computed(() => Boolean((injectedApi ?? appStore.getApi())?.isRemote) || isPeerWindow());

const OPEN_KEY = "strideterm.usageSettingsOpen";
const open = ref(readOpen());
const summary = computed(() => {
  if (!settings.value.enabled) return "Checks off";
  const every = `Every ${intervalLabel(settings.value.intervalMinutes)}`;
  return settings.value.recordHistory ? `${every} · history on` : every;
});

function readOpen(): boolean {
  try {
    return window.localStorage.getItem(OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

function toggle(): void {
  open.value = !open.value;
  try {
    window.localStorage.setItem(OPEN_KEY, open.value ? "1" : "0");
  } catch {
    // Remembering the section state is a convenience only.
  }
}

function intervalLabel(minutes: number): string {
  return minutes >= 60 ? `${minutes / 60} hour` : `${minutes} min`;
}

function checked(event: Event): boolean {
  return (event.target as HTMLInputElement).checked;
}

async function update(patch: Partial<AgentUsageSettings>, event?: Event): Promise<void> {
  const api = injectedApi ?? appStore.getApi();
  try {
    if (typeof api?.updateAgentUsageSettings !== "function") {
      throw new Error("Usage settings can only be changed in the desktop app.");
    }
    await api.updateAgentUsageSettings(patch);
  } catch (cause) {
    notifStore.showError("Could not update usage settings", cause);
    if (event?.target instanceof HTMLInputElement) event.target.checked = !event.target.checked;
  }
}
</script>

<style scoped>
.usage-settings {
  display: flex;
  flex: 0 0 auto;
  flex-direction: column;
}
.usage-settings__bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 12px 4px 6px;
  border-bottom: 1px solid var(--border);
}
.usage-settings__toggle {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 4px 6px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--muted);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.usage-settings__toggle:hover {
  background: rgba(var(--tint), 0.06);
  color: var(--text);
}
.usage-settings__toggle:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.usage-settings__chevron {
  flex: none;
  transition: transform 0.15s ease;
}
.usage-settings__chevron.is-open {
  transform: rotate(90deg);
}
.usage-settings__title {
  flex: none;
  color: var(--text);
  font-weight: 600;
}
.usage-settings__summary {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.usage-settings__body {
  display: flex;
  flex-direction: column;
  background: rgba(var(--tint), 0.02);
}
.usage-settings__row {
  display: flex;
  align-items: center;
  gap: 7px;
  white-space: nowrap;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border);
  color: var(--muted);
  font-size: 12px;
}
.usage-settings__row--off {
  opacity: 0.55;
}
.usage-settings__interval,
.usage-settings__warn-at {
  --cs-width: 104px;
  flex: none;
}
.usage-settings__view:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
.usage-settings__history-toggle {
  display: flex;
  align-items: center;
  gap: 7px;
}
.usage-settings__history-toggle input {
  width: 16px;
  height: 16px;
  flex: 0 0 16px;
  margin: 0;
  accent-color: var(--accent);
}
.usage-settings__view {
  flex: none;
  padding: 3px 9px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: rgba(var(--tint), 0.06);
  color: var(--text);
  font-size: 11px;
  cursor: pointer;
}
.usage-settings__view:hover {
  border-color: var(--accent);
}
.usage-settings__hint,
.usage-settings__readonly {
  margin: 0;
  padding: 6px 12px 8px;
  border-bottom: 1px solid var(--border);
  color: var(--muted);
  font-size: 11px;
  line-height: 1.4;
}
@media (pointer: coarse) {
  .usage-settings__toggle,
  .usage-settings__view {
    min-height: 44px;
  }
}
</style>
