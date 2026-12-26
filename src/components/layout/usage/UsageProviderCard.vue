<template>
  <li class="usage-card">
    <div class="usage-card__head">
      <h3 class="usage-card__name">{{ providerName(entry.provider) }}</h3>
      <span v-if="entry.account" class="usage-card__acct" :title="`${entry.account.label} (default CLI)`">
        {{ entry.account.label }} (default CLI)
      </span>
      <span v-if="!entry.unavailable && entry.windows.length && entry.provider === 'gemini'" class="usage-card__acct"
        >Observed {{ formatTime(entry.checkedAt) }}</span
      >
      <UsageStatusTooltip
        class="usage-card__pill"
        :style="{ '--c': toneColor(pill.tone) }"
        :tabindex="pill.help ? 0 : undefined"
        :help="pill.help"
        :now="now"
        >{{ pill.text }}</UsageStatusTooltip
      >
    </div>

    <p v-if="entry.refreshError" class="usage-card__stale" role="status">
      Showing the last reading, from {{ formatDuration(now - entry.checkedAt) }} ago ({{
        formatMoment(entry.checkedAt, now)
      }}). {{ entry.refreshError }}
    </p>
    <p v-if="entry.unavailable" class="usage-card__note" role="status">{{ entry.unavailable }}</p>
    <p v-else-if="!selected" class="usage-card__note" role="status">No usage windows were returned.</p>
    <template v-else>
      <div v-if="items.length > 1" class="usage-switch" role="group" aria-label="Usage window shown below">
        <button
          v-for="item in items"
          :key="item.displayName"
          type="button"
          class="usage-switch__btn"
          :class="{ 'usage-switch__btn--on': item === selected }"
          :style="{ '--c': toneColor(item.tone) }"
          :aria-pressed="item === selected"
          @click="pinned = item.displayName"
        >
          <i class="usage-switch__dot" aria-hidden="true" />
          <span class="usage-switch__name">{{ item.displayName }}</span>
          <span class="usage-switch__v">{{ approx }}{{ formatQuotaPercent(item.window.usedPercent) }}</span>
        </button>
      </div>
      <div class="usage-card__stats">
        <UsageStatusTooltip class="usage-stat" tabindex="0" :help="statHelp.used" :now="now">
          <span class="usage-stat__v"
            >{{ approx }}{{ percentNumber(selected.window.usedPercent) }}<small>%</small></span
          >
          <span class="usage-stat__l">{{ selected.displayName }} used</span>
        </UsageStatusTooltip>
        <UsageStatusTooltip class="usage-stat" tabindex="0" :help="statHelp.left" :now="now">
          <span class="usage-stat__v"
            >{{ approx }}{{ percentNumber(Math.max(0, 100 - selected.window.usedPercent)) }}<small>%</small></span
          >
          <span class="usage-stat__l">Left</span>
        </UsageStatusTooltip>
        <UsageStatusTooltip class="usage-stat" tabindex="0" :help="statHelp.reset" :now="now">
          <span class="usage-stat__v">{{
            selected.window.resetsAt ? countdown(selected.window.resetsAt, now) : "—"
          }}</span>
          <span class="usage-stat__l">Until reset</span>
          <span v-if="selected.window.resetsAt" class="usage-stat__sub">{{
            formatMoment(selected.window.resetsAt, now)
          }}</span>
        </UsageStatusTooltip>
      </div>

      <template v-if="showChart && selected.pace">
        <UsageStatusTooltip class="usage-card__chart" tabindex="0" :help="chartHelp" :now="now">
          <UsageBurnChart
            :window="selected.window"
            :pace="selected.pace"
            :tone="selected.tone"
            :label="chartLabel"
            :reset-credits="entry.resetCredits"
          />
        </UsageStatusTooltip>
        <div class="usage-legend" :style="{ '--c': toneColor(selected.tone) }">
          <span><i />used</span>
          <span v-if="hasProjection"><i class="usage-legend__dash" />projected</span>
          <span class="usage-legend__even"><i class="usage-legend__dash" />even pace</span>
        </div>
      </template>
      <UsageMeter
        v-else
        large
        :used="selected.window.usedPercent"
        :tick="selected.pace?.elapsedPercent"
        :tone="selected.tone"
        :label="selected.ariaLabel"
      />

      <p v-if="entry.provider === 'gemini'" class="usage-card__note">{{ geminiSourceText }}</p>
      <p v-else class="usage-card__advice">{{ advice }}</p>

      <UsageResetCredits
        v-if="entry.resetCredits?.available && selected.pace && entry.provider !== 'gemini'"
        :window="selected.window"
        :pace="selected.pace"
        :credits="entry.resetCredits"
        :checked-at="entry.checkedAt"
        :now="now"
      />

      <details v-if="secondary.length" class="disclosure usage-card__more" open>
        <summary>Other windows ({{ secondary.length }})</summary>
        <UsageStatusTooltip
          v-for="item in secondary"
          :key="`${entry.provider}-${item.displayName}`"
          class="usage-row"
          tabindex="0"
          role="button"
          :style="{ '--c': toneColor(item.tone) }"
          :info="rowInfo(item)"
          :now="now"
          foot=""
          @click="pinned = item.displayName"
          @keydown.enter.prevent="pinned = item.displayName"
          @keydown.space.prevent="pinned = item.displayName"
        >
          <span class="usage-row__name">{{ item.displayName }}</span>
          <UsageMeter
            :used="item.window.usedPercent"
            :tick="item.pace?.elapsedPercent"
            :tone="item.tone"
            :label="item.ariaLabel"
          />
          <span class="usage-row__v">{{ approx }}{{ formatQuotaPercent(item.window.usedPercent) }}</span>
          <span class="usage-row__rs">{{ item.window.resetsAt ? countdown(item.window.resetsAt, now) : "" }}</span>
        </UsageStatusTooltip>
      </details>
    </template>

    <UsageAccounts :entry="entry" />
  </li>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import type { ShownAgentUsage } from "../../../composables/useAgentUsage.js";
import {
  PACE_LABEL,
  adviceText,
  clampPercent,
  countdown,
  formatDuration,
  formatMoment,
  formatTime,
  paceHelp,
  presentProvider,
  providerName,
  toneColor,
  type PresentedWindow,
  type UsageHelp,
  type UsageTone,
  type UsageTooltipInfo,
} from "../../../lib/usage-advice.js";
import { formatQuotaPercent } from "../../../lib/usage-pace.js";
import UsageAccounts from "./UsageAccounts.vue";
import UsageBurnChart from "./UsageBurnChart.vue";
import UsageMeter from "./UsageMeter.vue";
import UsageResetCredits from "./UsageResetCredits.vue";
import UsageStatusTooltip from "./UsageStatusTooltip.vue";

const props = defineProps<{ entry: ShownAgentUsage; now: number; geminiSourceText: string }>();

const presentation = computed(() => presentProvider(props.entry));
/** The window the user clicked; the automatic pick applies until then, or once that window is gone. */
const pinned = ref<string>();
const items = computed(() => presentation.value.items);
const selected = computed(
  () => items.value.find((item) => item.displayName === pinned.value) ?? presentation.value.selected,
);
const secondary = computed(() => items.value.filter((item) => item !== selected.value));
const approx = computed(() => (props.entry.provider === "gemini" ? "≈" : ""));
const showChart = computed(() => props.entry.provider !== "gemini" && selected.value?.pace?.elapsedPercent != null);
const hasProjection = computed(() => selected.value?.pace?.projectedUsedPercent != null);
const advice = computed(() => (selected.value ? adviceText(selected.value, props.entry.checkedAt) : ""));
const chartLabel = computed(() => {
  const item = selected.value;
  const pace = item?.pace;
  if (!item || !pace) return "";
  const runout =
    pace.state === "slow-down" && pace.reachesLimitAt != null
      ? ` Projected to reach the limit around ${formatMoment(pace.reachesLimitAt, props.entry.checkedAt)}.`
      : "";
  return `${item.ariaLabel}${runout}`;
});
const GEMINI_NOTE = "Rounded usage from the selected Gemini terminal. Gemini has no pace forecast.";
const pill = computed<{ text: string; tone: UsageTone; help?: UsageHelp }>(() => {
  if (props.entry.unavailable) return { text: "Unavailable", tone: "neutral" };
  const item = selected.value;
  if (!item) return { text: "No data", tone: "neutral" };
  if (props.entry.provider === "gemini")
    return { text: "Approximate", tone: "neutral", help: { title: "Approximate usage", lines: [GEMINI_NOTE] } };
  const state = item.pace?.state ?? "unknown";
  return {
    text: PACE_LABEL[state],
    tone: item.tone,
    help: paceHelp(props.entry.provider, state, item.window.scope, item.tone),
  };
});
const statHelp = computed(() => {
  const item = selected.value;
  const resetsAt = item?.window.resetsAt;
  return {
    used: {
      title: `${item?.displayName ?? ""} used`,
      lines: ["The share of this window's quota used so far, as of the last check."],
    },
    left: { title: "Left", lines: ["What remains of this window's quota: 100% minus the share used."] },
    reset: {
      title: "Until reset",
      lines:
        resetsAt == null
          ? ["This window has no known reset time."]
          : [`The window resets ${formatTime(resetsAt)}.`, "Usage drops back to 0% then."],
    },
  } satisfies Record<string, UsageHelp>;
});
const creditExpiresInWindow = computed(() => {
  const resetsAt = selected.value?.window.resetsAt;
  return (
    resetsAt != null &&
    (props.entry.resetCredits?.expiresAt ?? []).some((at) => at > props.entry.checkedAt && at < resetsAt)
  );
});
const chartHelp = computed<UsageHelp>(() => {
  const pace = selected.value?.pace;
  const runsOut = pace?.state === "slow-down" && pace.reachesLimitAt != null;
  return {
    title: "How to read the chart",
    ...(selected.value ? { tone: selected.value.tone } : {}),
    items: [
      {
        mark: "used",
        text: "Used so far. With local history it follows the recorded checks, otherwise it is a straight line from the window start.",
      },
      ...(hasProjection.value
        ? [{ mark: "projected" as const, text: "Projected use until the reset if you keep the current pace." }]
        : []),
      { mark: "even", text: "Even pace: the line that would use the whole quota exactly at the reset." },
      ...(runsOut
        ? [{ mark: "limit" as const, text: "Red zone and dot: where the quota is projected to run out." }]
        : []),
      ...(creditExpiresInWindow.value
        ? [{ mark: "credit" as const, text: "A reset credit expires at this point." }]
        : []),
    ],
  };
});
function rowInfo(item: PresentedWindow): UsageTooltipInfo {
  const { window, pace } = item;
  const projectedEnd = pace?.projectedUsedPercent !== undefined ? clampPercent(pace.projectedUsedPercent) : undefined;
  return {
    title: `${providerName(props.entry.provider)} · ${item.displayName}`,
    tone: item.tone,
    used: window.usedPercent,
    ...(projectedEnd !== undefined ? { projectedEnd } : {}),
    ...(pace?.elapsedPercent !== undefined ? { pace: pace.elapsedPercent } : {}),
    ...(pace ? { state: pace.state, statusLabel: PACE_LABEL[pace.state] } : { note: GEMINI_NOTE }),
    ...(window.resetsAt !== undefined ? { resetsAt: window.resetsAt } : {}),
  };
}

function percentNumber(value: number): string {
  return formatQuotaPercent(value).slice(0, -1);
}
</script>

<style scoped>
.usage-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: rgba(var(--tint), 0.03);
  list-style: none;
}
.usage-card__head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.usage-card__name {
  flex: none;
  margin: 0;
  font-size: 12px;
  font-weight: 600;
}
.usage-card__acct {
  min-width: 0;
  overflow: hidden;
  color: var(--muted);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.usage-card__pill {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 5px;
  margin-left: auto;
  padding: 2px 7px;
  border-radius: 99px;
  background: color-mix(in srgb, var(--c) 14%, transparent);
  color: var(--text);
  font-size: 9.5px;
  font-weight: 600;
  letter-spacing: 0.5px;
  text-transform: uppercase;
  white-space: nowrap;
}
.usage-card__pill::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--c);
}
.usage-switch {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.usage-switch__btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-size: 10.5px;
  cursor: pointer;
}
.usage-switch__btn:hover {
  color: var(--text);
}
.usage-switch__btn--on {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  color: var(--text);
  font-weight: 600;
}
.usage-switch__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--c);
}
.usage-switch__v {
  font-family: var(--usage-mono, monospace);
  font-variant-numeric: tabular-nums;
}
.usage-card__stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
}
.usage-stat {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.usage-stat__v {
  font-family: var(--usage-mono, monospace);
  font-size: 18px;
  font-variant-numeric: tabular-nums;
  line-height: 1.15;
  white-space: nowrap;
}
.usage-stat__v small {
  margin-left: 2px;
  color: var(--muted);
  font-size: 11px;
}
.usage-stat__l {
  overflow: hidden;
  color: var(--muted);
  font-size: 9.5px;
  font-weight: 600;
  letter-spacing: 0.5px;
  text-overflow: ellipsis;
  text-transform: uppercase;
  white-space: nowrap;
}
.usage-stat__sub {
  overflow: hidden;
  color: var(--muted);
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.usage-card__chart {
  display: block;
}
.usage-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  color: var(--muted);
  font-size: 10px;
}
.usage-legend i {
  display: inline-block;
  width: 14px;
  height: 0;
  margin-right: 4px;
  border-top: 2px solid var(--c);
  vertical-align: middle;
}
.usage-legend .usage-legend__dash {
  border-top-style: dashed;
}
.usage-legend__even i {
  border-top-color: var(--muted);
}
.usage-card__stale {
  margin: 0;
  padding: 5px 8px;
  border-left: 2px solid var(--status-paused);
  background: color-mix(in srgb, var(--status-paused) 10%, transparent);
  font-size: 11px;
  line-height: 1.45;
}
.usage-card__advice,
.usage-card__note {
  margin: 0;
  font-size: 11px;
  line-height: 1.45;
}
.usage-card__note {
  color: var(--muted);
}
.usage-card__more {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 7px;
  border-top: 1px solid var(--border);
  color: var(--muted);
  font-size: 10.5px;
}
.usage-card__more summary {
  margin-bottom: 6px;
  cursor: pointer;
}
.usage-row {
  cursor: pointer;
  display: grid;
  grid-template-columns: minmax(56px, 84px) minmax(0, 1fr) 42px 52px;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.usage-row__name {
  overflow: hidden;
  color: var(--text);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.usage-row__v,
.usage-row__rs {
  font-family: var(--usage-mono, monospace);
  text-align: right;
  white-space: nowrap;
}
.usage-row__v {
  color: var(--text);
}
@media (pointer: coarse) {
  .usage-switch__btn {
    min-height: 44px;
  }
  .usage-card__more summary {
    display: flex;
    align-items: center;
    min-height: 44px;
  }
}
</style>
