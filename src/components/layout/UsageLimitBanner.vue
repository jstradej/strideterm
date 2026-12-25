<template>
  <div v-if="warnings.length" class="usage-limit-banners" role="region" aria-label="Usage limit warnings">
    <div
      v-for="warning in warnings"
      :key="warning.id"
      class="usage-limit-banner"
      :class="`usage-limit-banner--${warning.level}`"
      role="status"
      data-testid="usage-limit-banner"
    >
      <p class="usage-limit-banner__text">
        <strong>{{ limitHeadline(warning) }}</strong>
        <span>{{ details(warning) }}</span>
        <span v-if="!warning.sessions.length">{{ MANAGED_WAIT_TEXT }}</span>
      </p>
      <button
        v-if="warning.sessions.length && canHandOver"
        type="button"
        class="usage-limit-banner__action"
        @click="handOver(warning)"
      >
        Hand over…
      </button>
      <button
        type="button"
        class="usage-limit-banner__close"
        :aria-label="`Dismiss: ${limitHeadline(warning)}`"
        title="Hide this warning. It returns if the limit is used up."
        @click="dismiss(warning.id)"
      >
        ✕
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import type { UsageLimitWarning } from "../../../electron/shared/usage-limit-warning.js";
import { MANAGED_WAIT_TEXT, limitAgents, limitHeadline, limitNextTime } from "../../lib/usage-warning-text.js";
import { useAppStore } from "../../stores/app.js";
import { useUsageWarningsStore } from "../../stores/usage-warnings.js";

const DISMISSED_KEY = "strideterm.usageBannerDismissed";
const DISMISSED_MAX = 50;

const app = useAppStore();
const store = useUsageWarningsStore();
const dismissed = ref(readDismissed());
const warnings = computed(() => store.active.filter((warning) => !dismissed.value.includes(warning.id)));
const canHandOver = computed(() => typeof app.getApi()?.startAgentHandoff === "function");

function readDismissed(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(DISMISSED_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function dismiss(id: string): void {
  // Capped by count only: an id missing from the list may be a profile switch or a reconnect, not the end of it.
  dismissed.value = [...dismissed.value.filter((item) => item !== id), id].slice(-DISMISSED_MAX);
  try {
    window.localStorage.setItem(DISMISSED_KEY, JSON.stringify(dismissed.value));
  } catch {
    // Storage unavailable: the dismissal holds until the page reloads.
  }
}

function details(warning: UsageLimitWarning): string {
  return [limitNextTime(warning), limitAgents(warning)].filter(Boolean).join(" · ");
}

function handOver(warning: UsageLimitWarning): void {
  app.openDialog("AgentHandoffDialog", {
    sourceSessionIds: warning.sessions.map((session) => session.sessionId),
    warningId: warning.id,
    onCancel: () => app.closeDialog(),
  });
}
</script>

<style>
/* The banner takes a row of its own above the workspace. */
.workspace:has(> .usage-limit-banners) {
  grid-template-rows: auto minmax(0, 1fr);
}
.workspace.workspace--usage-status-bar:has(> .usage-limit-banners) {
  grid-template-rows: auto minmax(0, 1fr) auto;
}
</style>

<style scoped>
.usage-limit-banners {
  display: grid;
  gap: 4px;
  max-height: 30vh;
  margin-bottom: 6px;
  overflow-y: auto;
}
.usage-limit-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 4px 6px 4px 10px;
  border: 1px solid color-mix(in srgb, var(--status-paused) 50%, var(--border));
  border-left: 3px solid var(--status-paused);
  border-radius: 4px;
  background: color-mix(in srgb, var(--status-paused) 10%, transparent);
  font-size: 12px;
}
.usage-limit-banner--exhausted {
  border-color: color-mix(in srgb, var(--danger) 50%, var(--border));
  border-left-color: var(--danger);
  background: color-mix(in srgb, var(--danger) 10%, transparent);
}
.usage-limit-banner__text {
  display: flex;
  flex: 1 1 auto;
  flex-wrap: wrap;
  gap: 2px 10px;
  min-width: 0;
  margin: 0;
  overflow-wrap: anywhere;
}
.usage-limit-banner__action,
.usage-limit-banner__close {
  flex: none;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: rgba(var(--tint), 0.06);
  color: var(--text);
  font: inherit;
  cursor: pointer;
}
.usage-limit-banner__action {
  padding: 3px 10px;
  font-weight: 600;
}
.usage-limit-banner__close {
  padding: 3px 8px;
  border-color: transparent;
  background: transparent;
}
.usage-limit-banner__action:focus-visible,
.usage-limit-banner__close:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
/* Windows and Linux draw their caption buttons over the top right corner. */
:global(body.platform-win32 .usage-limit-banners),
:global(body.platform-linux .usage-limit-banners) {
  padding-right: 140px;
}
@media (pointer: coarse) {
  .usage-limit-banner__action,
  .usage-limit-banner__close {
    min-width: 44px;
    min-height: 44px;
  }
}
@media (max-width: 768px) {
  .usage-limit-banner {
    gap: 4px;
    padding-left: 8px;
  }
  .usage-limit-banners {
    margin-bottom: 0;
    padding: env(safe-area-inset-top, 0px) max(4px, env(safe-area-inset-right, 0px)) 4px
      max(4px, env(safe-area-inset-left, 0px));
  }
}
</style>
