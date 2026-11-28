<template>
  <div v-if="advice" class="usage-resets">
    <UsageStatusTooltip class="usage-resets__head" tabindex="0" :help="creditHelp" :now="now">
      <span class="usage-resets__tokens" aria-hidden="true">
        <span
          v-for="(token, index) in tokens"
          :key="index"
          class="usage-resets__token"
          :class="{ 'usage-resets__token--soon': token.soon }"
          >↻</span
        >
      </span>
      <strong>{{ resetCreditHeadline(advice.available) }}</strong>
    </UsageStatusTooltip>
    <p class="usage-resets__tip">{{ resetAdviceText(advice, window, pace, now) }}</p>
    <ul v-if="expiries.length" class="usage-resets__list" aria-label="Reset credit expiry">
      <li v-for="item in expiries" :key="item.at" :class="{ 'usage-resets__item--soon': item.soon }">
        Expires {{ formatMoment(item.at, now) }} · in {{ countdown(item.at, now) }}
        <UsageStatusTooltip v-if="item.soon" class="usage-resets__badge" tabindex="0" :help="beforeResetHelp" :now="now"
          >before reset</UsageStatusTooltip
        >
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { UsageResetCredits, UsageWindow } from "../../../../electron/shared/agent-usage.js";
import {
  countdown,
  formatMoment,
  resetAdviceText,
  resetCreditHeadline,
  type UsageHelp,
} from "../../../lib/usage-advice.js";
import { adviseResetCredit, type UsagePace } from "../../../lib/usage-pace.js";
import UsageStatusTooltip from "./UsageStatusTooltip.vue";

const MAX_TOKENS = 8;
const creditHelp: UsageHelp = {
  title: "Reset credits",
  lines: [
    "Using a reset credit clears this account's used quota once, instead of waiting for the window to reset.",
    "Credits expire, so an unused one is lost at its expiry time.",
  ],
};
const beforeResetHelp: UsageHelp = {
  title: "Expires before reset",
  lines: ["This credit expires earlier than this window resets on its own, so use it before then or lose it."],
};
const props = defineProps<{
  window: UsageWindow;
  pace: UsagePace;
  credits: UsageResetCredits;
  checkedAt: number;
  now: number;
}>();

const advice = computed(() => adviseResetCredit(props.window, props.pace, props.credits, props.checkedAt));
const expiries = computed(() => {
  const resetsAt = props.window.resetsAt;
  return props.credits.expiresAt
    .filter((at) => Number.isFinite(at) && at > props.now)
    .sort((a, b) => a - b)
    .slice(0, MAX_TOKENS)
    .map((at) => ({ at, soon: resetsAt != null && at < resetsAt }));
});
const tokens = computed(() => {
  const resetsAt = props.window.resetsAt;
  const total = Math.min(MAX_TOKENS, props.credits.available);
  return Array.from({ length: total }, (_, index) => {
    const expiresAt = props.credits.expiresAt[index];
    return { soon: expiresAt != null && resetsAt != null && expiresAt > props.checkedAt && expiresAt < resetsAt };
  });
});
</script>

<style scoped>
.usage-resets {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 6px;
  background: rgba(var(--tint), 0.04);
}
.usage-resets__head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
}
.usage-resets__tokens {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.usage-resets__token {
  display: grid;
  place-items: center;
  width: 16px;
  height: 16px;
  border: 1.5px solid var(--accent);
  border-radius: 50%;
  color: var(--accent);
  font-size: 10px;
  line-height: 1;
}
.usage-resets__token--soon {
  background: color-mix(in srgb, var(--accent) 22%, transparent);
}
.usage-resets__list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  color: var(--muted);
  font-size: 10.5px;
  list-style: none;
}
.usage-resets__item--soon {
  color: var(--text);
}
.usage-resets__badge {
  margin-left: 4px;
  padding: 0 5px;
  border-radius: 99px;
  background: color-mix(in srgb, var(--accent) 22%, transparent);
  font-size: 9.5px;
}
.usage-resets__tip {
  margin: 0;
  color: var(--muted);
  font-size: 10.5px;
  line-height: 1.4;
}
</style>
