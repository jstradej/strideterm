<template>
  <div class="uh">
    <UsageHistoryHeader
      :series="series"
      :selected="selectedKey"
      :range="range"
      :zoomed="zoom !== null"
      :loading="loading"
      :recording="settings.recordHistory"
      :interval-minutes="settings.intervalMinutes"
      @update:selected="selectSeries"
      @update:range="selectRange"
      @reset-zoom="resetZoom"
      @refresh="load(true)"
    />

    <main class="uh__body" :class="{ 'is-loading': loading && points.length > 0 }">
      <p v-if="error" class="uh__error" role="alert">
        <span>{{ error }}</span>
        <button type="button" class="uh__action" @click="load(true)">Try again</button>
      </p>

      <div v-if="loading && !selection && !error" class="uh__empty" role="status">
        <Spinner size="md" label="Loading usage history" />
      </div>

      <div v-else-if="!selection && !error" class="uh__empty">
        <template v-if="!settings.recordHistory">
          <h2>Recording is off</h2>
          <p>
            Turn on “Keep local usage history” in the Usage panel and strIDEterm will start saving each quota check on
            this computer.
          </p>
        </template>
        <template v-else>
          <h2>No history yet</h2>
          <p>
            The first point appears after the next usage check, which runs every {{ settings.intervalMinutes }} min.
          </p>
        </template>
      </div>

      <template v-else-if="selection">
        <section class="uh__card" :style="{ '--c': color }">
          <div v-if="!hasPoints && !loading && !error" class="uh__empty uh__empty--inline">
            <h2>Nothing recorded in this range</h2>
            <p>There are no checks for {{ selectionLabel }} between these dates.</p>
            <button v-if="range !== 'all' || zoom" type="button" class="uh__action" @click="showAll">
              Show everything
            </button>
          </div>
          <UsageHistoryChart
            v-else-if="selected && points.length > 0"
            :points="points"
            :view="view"
            :duration-ms="durationMs"
            :gap-ms="gapMs"
            :color="color"
            :label="chartLabel"
            @zoom="zoomTo"
            @reset-zoom="resetZoom"
            @resize="plotWidth = $event"
          />
          <UsageHistoryMultiChart
            v-else-if="!selected && hasPoints"
            :series="chartSeries"
            :hidden="hidden"
            :view="view"
            :gap-ms="gapMs"
            :label="chartLabel"
            @zoom="zoomTo"
            @reset-zoom="resetZoom"
            @resize="plotWidth = $event"
            @toggle="toggleSeries"
          />
          <p v-if="hasPoints" class="uh__hint">
            Drag across the chart to zoom. Double-click or press Esc to zoom out.
            <HelpTooltip :text="selected ? USAGE_HELP.chartSingle : USAGE_HELP.chartMulti" label="About the chart" />
          </p>
        </section>

        <template v-if="hasPoints && selected">
          <UsageDailyBars :days="daily" :color="color" />
          <UsageHistorySummary :summary="summary" :cycle-stats="singleCycleStats" />
        </template>
        <template v-else-if="hasPoints">
          <UsageHistoryCompare v-if="selection.kind === 'all'" :items="compareItems" />
          <UsageHistoryStatsTable :rows="statsRows" />
          <UsageDailyGroupedBars :series="dailySeries" />
        </template>
      </template>
    </main>
    <PersistentToastStack />
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import type { UsageHistoryPoint, UsageHistorySeries } from "../electron/shared/agent-usage.js";
import PersistentToastStack from "./components/layout/PersistentToastStack.vue";
import HelpTooltip from "./components/common/HelpTooltip.vue";
import Spinner from "./components/common/Spinner.vue";
import UsageDailyBars from "./components/usage-history/UsageDailyBars.vue";
import UsageDailyGroupedBars from "./components/usage-history/UsageDailyGroupedBars.vue";
import UsageHistoryChart from "./components/usage-history/UsageHistoryChart.vue";
import UsageHistoryCompare from "./components/usage-history/UsageHistoryCompare.vue";
import UsageHistoryHeader from "./components/usage-history/UsageHistoryHeader.vue";
import UsageHistoryMultiChart from "./components/usage-history/UsageHistoryMultiChart.vue";
import UsageHistoryStatsTable from "./components/usage-history/UsageHistoryStatsTable.vue";
import UsageHistorySummary from "./components/usage-history/UsageHistorySummary.vue";
import { useAgentUsageSettings } from "./composables/useAgentUsageSettings.js";
import { userFacingMessage } from "./lib/error-message.js";
import { providerName } from "./lib/usage-advice.js";
import {
  analyzeSeries,
  cycleStats,
  dailyConsumption,
  defaultSelectionKey,
  gapThresholdMs,
  groupByAccount,
  HISTORY_RANGES,
  primaryWindow,
  resolveSelection,
  seriesKey,
  seriesLabel as windowText,
  sortSeries,
  splitCycles,
  summarize,
  USAGE_HELP,
  type HistoryRangeId,
  type Span,
} from "./lib/usage-history.js";
import type { CompareItem } from "./components/usage-history/UsageHistoryCompare.vue";
import type { StatsRow } from "./components/usage-history/UsageHistoryStatsTable.vue";
import { useNotificationStore } from "./stores/notifications.js";
import { apiKey } from "./types/keys.js";

const MINUTE = 60_000;
const PROVIDER_COLOR = { claude: "var(--accent)", codex: "var(--status-review)" } as const;
const SERIES_COLORS = [
  "var(--accent)",
  "var(--status-review)",
  "var(--success)",
  "var(--status-merged)",
  "var(--danger)",
  "var(--status-paused)",
];

interface MemberData {
  series: UsageHistorySeries;
  points: UsageHistoryPoint[];
}

const api = inject(apiKey);
const notifications = useNotificationStore();
const settings = useAgentUsageSettings();

const series = shallowRef<UsageHistorySeries[]>([]);
const selectedKey = ref("");
const range = ref<HistoryRangeId>("7d");
const zoom = ref<Span | null>(null);
const points = shallowRef<UsageHistoryPoint[]>([]);
const memberData = shallowRef<MemberData[]>([]);
const hidden = ref<string[]>([]);
const view = ref<Span>({ from: 0, to: 1 });
const loading = ref(true);
const error = ref("");
const plotWidth = ref(900);

const selection = computed(() => resolveSelection(series.value, selectedKey.value));
const selected = computed(() => (selection.value?.kind === "series" ? selection.value.members[0] : null));
const hasPoints = computed(() =>
  selected.value ? points.value.length > 0 : memberData.value.some((member) => member.points.length > 0),
);
const color = computed(() => PROVIDER_COLOR[selected.value?.provider ?? "claude"]);
const durationMs = computed(() =>
  selected.value?.durationMinutes ? selected.value.durationMinutes * MINUTE : undefined,
);
const gapMs = computed(() => gapThresholdMs(settings.value.intervalMinutes));
const maxPoints = computed(() => Math.min(2000, Math.max(100, Math.round((plotWidth.value * 2) / 100) * 100)));

const seriesLabel = computed(() => {
  const item = selected.value;
  if (!item) return "";
  return `${providerName(item.provider)} · ${item.accountLabel} · ${windowText(item)}`;
});
const selectionLabel = computed(() => {
  const current = selection.value;
  if (!current) return "";
  if (current.kind === "series") return seriesLabel.value;
  if (current.kind === "all") return "any app";
  return groupByAccount(current.members)[0]!.heading;
});

const cycles = computed(() => splitCycles(points.value));
const daily = computed(() =>
  dailyConsumption(cycles.value, view.value, { durationMs: durationMs.value, gapMs: gapMs.value }),
);
const summary = computed(() => summarize(points.value, cycles.value, daily.value));

const singleCycleStats = computed(() => cycleStats(cycles.value, view.value));

const labelAll = computed(() => selection.value?.kind === "all");
const accountsPerProvider = computed(() => {
  const accounts = new Map<string, Set<string>>();
  for (const { series: item } of memberData.value) {
    accounts.set(item.provider, (accounts.get(item.provider) ?? new Set()).add(item.accountKey));
  }
  return new Map([...accounts].map(([provider, keys]) => [provider, keys.size]));
});
const analyzed = computed(() =>
  memberData.value.map((member, index) => {
    const durationMinutes = member.series.durationMinutes;
    return {
      key: seriesKey(member.series),
      member,
      color: SERIES_COLORS[index % SERIES_COLORS.length]!,
      label: labelAll.value
        ? `${providerName(member.series.provider)}${
            accountsPerProvider.value.get(member.series.provider)! > 1 ? ` · ${member.series.accountLabel}` : ""
          } · ${windowText(member.series)}`
        : windowText(member.series),
      analysis: analyzeSeries(member.points, view.value, {
        durationMs: durationMinutes ? durationMinutes * MINUTE : undefined,
        gapMs: gapMs.value,
      }),
    };
  }),
);
const chartSeries = computed(() =>
  analyzed.value.map(({ key, label, color, member }) => ({ key, label, color, points: member.points })),
);
const dailySeries = computed(() =>
  analyzed.value
    .filter((row) => !hidden.value.includes(row.key))
    .map(({ key, label, color, analysis }) => ({ key, label, color, daily: analysis.daily })),
);
const statsRows = computed<StatsRow[]>(() =>
  analyzed.value.map(({ key, member, color, analysis }) => {
    const any = member.points.length > 0;
    return {
      key,
      label: windowText(member.series),
      group: labelAll.value ? `${providerName(member.series.provider)} · ${member.series.accountLabel}` : undefined,
      color,
      current: analysis.current,
      peak: any ? analysis.summary.peak : null,
      averageDailyBurn: any ? analysis.summary.averageDailyBurn : null,
      averageUsedAtReset: analysis.cycleStats.averageUsedAtReset,
      limitHits: any ? analysis.cycleStats.limitHits : null,
      busiestDay: analysis.summary.topDay,
    };
  }),
);
const compareItems = computed<CompareItem[]>(() =>
  groupByAccount(memberData.value.map((member) => member.series)).flatMap((group) => {
    const primary = primaryWindow(group.members);
    const row = primary ? analyzed.value.find((entry) => entry.key === seriesKey(primary)) : undefined;
    if (!primary || !row) return [];
    return [
      {
        key: group.key,
        heading: group.heading,
        windowLabel: primary.windowLabel,
        color: row.color,
        averageUsedAtReset: row.analysis.cycleStats.averageUsedAtReset,
        limitHits: row.member.points.length ? row.analysis.cycleStats.limitHits : null,
      },
    ];
  }),
);

const chartLabel = computed(() => {
  const dates = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
  if (!selected.value) {
    return `${selectionLabel.value}: quota used per window from ${dates.format(view.value.from)} to ${dates.format(view.value.to)}.`;
  }
  return (
    `${seriesLabel.value}: quota used from ${dates.format(view.value.from)} to ${dates.format(view.value.to)}. ` +
    `Peak ${Math.round(summary.value.peak)}%, ${summary.value.cycles} quota ${summary.value.cycles === 1 ? "cycle" : "cycles"}.`
  );
});

let generation = 0;

function baseSpan(items: readonly UsageHistorySeries[], now: number): Span {
  const option = HISTORY_RANGES.find((entry) => entry.id === range.value);
  if (option?.ms) return { from: now - option.ms, to: now };
  return {
    from: Math.min(...items.map((item) => item.firstCheckedAt)),
    to: Math.max(now, ...items.map((item) => item.lastCheckedAt)),
  };
}

async function load(refreshSeries: boolean): Promise<void> {
  const mine = ++generation;
  loading.value = true;
  error.value = "";
  try {
    if (!api || typeof api.listUsageHistorySeries !== "function" || typeof api.queryUsageHistory !== "function") {
      throw new Error("Usage history is only available in the desktop app.");
    }
    if (refreshSeries || series.value.length === 0) {
      const listed = sortSeries(await api.listUsageHistorySeries());
      if (mine !== generation) return;
      series.value = listed;
      if (!resolveSelection(listed, selectedKey.value)) selectedKey.value = defaultSelectionKey(listed);
    }
    const current = selection.value;
    if (!current) {
      points.value = [];
      memberData.value = [];
      return;
    }
    const span = zoom.value ?? baseSpan(current.members, Date.now());
    const query = api.queryUsageHistory.bind(api);
    const results = await Promise.all(
      current.members.map((item) =>
        query({
          provider: item.provider,
          accountKey: item.accountKey,
          windowLabel: item.windowLabel,
          scope: item.scope,
          from: Math.floor(span.from),
          to: Math.ceil(span.to),
          maxPoints: maxPoints.value,
        }),
      ),
    );
    if (mine !== generation) return;
    if (current.kind === "series") {
      points.value = results[0] ?? [];
      memberData.value = [];
    } else {
      points.value = [];
      memberData.value = current.members.map((item, i) => ({ series: item, points: results[i] ?? [] }));
    }
    view.value = span;
  } catch (cause) {
    if (mine !== generation) return;
    error.value = userFacingMessage(cause);
    notifications.showError("Could not load usage history", cause);
  } finally {
    if (mine === generation) loading.value = false;
  }
}

function toggleSeries(key: string): void {
  hidden.value = hidden.value.includes(key) ? hidden.value.filter((item) => item !== key) : [...hidden.value, key];
}
function selectSeries(key: string): void {
  zoom.value = null;
  hidden.value = [];
  selectedKey.value = key;
}
function selectRange(id: HistoryRangeId): void {
  zoom.value = null;
  range.value = id;
}
function zoomTo(span: Span): void {
  zoom.value = span;
}
function resetZoom(): void {
  zoom.value = null;
}
function showAll(): void {
  zoom.value = null;
  range.value = "all";
}

const loadKey = computed(
  () => `${selectedKey.value}|${range.value}|${zoom.value?.from ?? ""}|${zoom.value?.to ?? ""}|${maxPoints.value}`,
);
let started = false;
watch(loadKey, () => {
  if (started) void load(false);
});

function onKey(event: KeyboardEvent): void {
  if (event.key === "Escape" && zoom.value) {
    event.preventDefault();
    zoom.value = null;
  }
}

onMounted(async () => {
  window.addEventListener("keydown", onKey);
  await load(true);
  started = true;
});
onBeforeUnmount(() => window.removeEventListener("keydown", onKey));
</script>

<style scoped>
.uh {
  --usage-mono: "JetBrainsMono NFM", "CaskaydiaCove NFM", "Fira Code", "Consolas", monospace;
  display: flex;
  flex-direction: column;
  width: 100vw;
  height: 100vh;
  background: var(--surface-pane);
  color: var(--text);
  font-size: var(--font-size-body, 13px);
}
.uh__body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 20px;
  min-height: 0;
  padding: 16px 20px 24px;
  overflow-y: auto;
  transition: opacity 0.15s;
}
.uh__body.is-loading {
  opacity: 0.6;
}
.uh__card {
  display: flex;
  flex: 1 0 auto;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.uh__body > :not(.uh__card):not(.uh__error):not(.uh__empty) {
  flex: none;
}
.uh__hint {
  margin: 0;
  color: var(--muted);
  font-size: 11px;
}
.uh__empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  max-width: 440px;
  margin: 12vh auto 0;
  text-align: center;
}
.uh__empty--inline {
  margin: 40px auto;
}
.uh__empty h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}
.uh__empty p {
  margin: 0;
  color: var(--muted);
  line-height: 1.5;
}
.uh__error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 0;
  padding: 9px 12px;
  border: 1px solid color-mix(in srgb, var(--danger) 45%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  color: var(--danger-fg);
}
.uh__action {
  flex: none;
  height: 28px;
  margin-top: 6px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface-control);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.uh__error .uh__action {
  margin-top: 0;
}
.uh__action:hover {
  border-color: var(--accent);
}
.uh__action:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
</style>
