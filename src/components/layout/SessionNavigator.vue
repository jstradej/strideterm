<template>
  <div v-if="open" v-show="!confirming" class="navigator-backdrop project-search" @mousedown.self.prevent="close">
    <section
      class="navigator"
      role="dialog"
      aria-modal="true"
      aria-label="Session navigator"
      @keydown.esc.stop.prevent="close"
      @keydown.tab.prevent="input?.focus()"
    >
      <SearchSources ref="searchSources" active="sessions" :disabled="opening" @choose="switchSource" />
      <header>
        <Search :size="17" aria-hidden="true" />
        <input
          ref="input"
          v-model="query"
          role="combobox"
          aria-controls="session-navigator-results"
          aria-expanded="true"
          :aria-activedescendant="allRows.length ? 'session-option-' + selected : undefined"
          aria-label="Search workspaces and tabs"
          placeholder="Workspace, tab, branch, agent…"
          autocomplete="off"
          spellcheck="false"
          @keydown="onKeydown"
        />
        <button type="button" aria-label="Close" @click="close"><X :size="16" aria-hidden="true" /></button>
      </header>
      <div class="navigator__filters" role="group" aria-label="Show sessions">
        <button
          v-for="option in FILTERS"
          :key="option.value"
          type="button"
          tabindex="-1"
          :title="option.title"
          :aria-pressed="filter === option.value"
          @mousedown.prevent
          @click="selectedFilter = option.value"
        >
          {{ option.value === "all" ? option.label : `${option.label} ${counts[option.value]}` }}
        </button>
      </div>
      <div
        id="session-navigator-results"
        ref="resultsEl"
        class="navigator__results"
        role="listbox"
        aria-label="Search results"
      >
        <template v-for="(row, index) in allRows" :key="row.key">
          <strong v-if="index === rows.length" class="navigator__section">Recent agent conversations</strong>
          <button
            :id="'session-option-' + index"
            tabindex="-1"
            type="button"
            role="option"
            :aria-selected="index === selected"
            :class="{ 'navigator__row--selected': index === selected, 'navigator__row--no-status': !row.status }"
            @mouseenter="selected = index"
            @click="choose(row)"
          >
            <Folder v-if="row.isWorkspace" class="navigator__folder" :size="16" aria-hidden="true" />
            <span class="navigator__title" :title="row.title">{{ row.title }}</span>
            <small class="navigator__detail" :title="row.detail">{{ row.detail }}</small>
            <span
              v-if="row.status"
              class="navigator__status"
              :data-tone="row.tone"
              :data-status="row.status"
              :title="row.status"
            >
              {{ row.status }}
            </span>
            <time v-if="row.activity" :datetime="row.activity.iso" :title="row.activity.exact">
              {{ formatRelativeAge(row.activity.iso, now, "ago") }}
            </time>
          </button>
        </template>
        <p v-if="!allRows.length">
          {{ emptyText }}
        </p>
      </div>
      <footer>
        <span v-if="hasOtherSources" class="source-hint">Shift+Tab Next source</span>
        <span>Tab Filter</span>
        <span v-if="allRows.length">↑ ↓ Navigate</span>
        <span v-if="allRows.length">↵ Open</span>
        <span>Esc Close</span>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, ref, watch } from "vue";
import { Folder, Search, X } from "@lucide/vue";
import SearchSources from "../common/SearchSources.vue";
import { quickOpenKey, searchSourcesKey } from "../../app/quick-open.js";
import { isPeerWindow } from "../../window-backend.js";
import { useAppStore } from "../../stores/app.js";
import { completedTaskForAlert } from "../../app/completed-task.js";
import {
  isPendingNotificationQuestion,
  needsNotificationReview,
  useNotificationStore,
} from "../../stores/notifications.js";
import { useNotificationInbox } from "../../composables/useNotificationInbox.js";
import type { WorkspaceState } from "../../../electron/shared/types/state.js";
import { detectSandboxAgent } from "../../../electron/shared/sandbox-eligibility.js";
import { formatRelativeAge } from "../../app/relative-age.js";
import { getWorkspaceTabs } from "../../app/selectors.js";
import { agentResumeCommand, type AgentConversation } from "../../../electron/shared/agent-conversations.js";

const props = defineProps<{ open: boolean; preferRunning?: boolean }>();
const emit = defineEmits<{ close: [opened?: boolean] }>();
const store = useAppStore();
const input = ref<HTMLInputElement | null>(null);
const openSearch = inject(quickOpenKey, null);
const sources = inject(searchSourcesKey, null);
const hasOtherSources = computed(() => (sources?.value.length ?? 0) > 1);
const searchSources = ref<InstanceType<typeof SearchSources> | null>(null);
function switchSource(source: string) {
  if (source === "sessions") input.value?.focus();
  // The opener closes this panel. Emitting close here would send focus back behind the next one.
  else openSearch?.(source);
}
const query = ref("");
type Filter = "all" | "running" | "action";
const FILTERS: { value: Filter; label: string; title: string }[] = [
  { value: "all", label: "All", title: "Workspaces, tabs and recent agent conversations" },
  { value: "running", label: "Running", title: "Terminals where an agent or a command is working now" },
  {
    value: "action",
    label: "Needs action",
    title: "Tabs that ask you something, stopped on an error, or finished and wait for your review",
  },
];
const initialFilter = ref<Filter>("all");
const selectedFilter = ref<Filter>();
const filter = computed(() => selectedFilter.value ?? (query.value.trim() ? "all" : initialFilter.value));
const selected = ref(0);
type Row = {
  key: string;
  workspaceId: string;
  viewId?: string;
  resultId?: string;
  conversation?: AgentConversation;
  title: string;
  detail: string;
  isWorkspace?: boolean;
  status?: string;
  tone?: string;
  activity?: { iso: string; exact: string };
  running?: boolean;
  action?: boolean;
};
const resultsEl = ref<HTMLElement | null>(null);
const opening = ref(false);
const confirming = ref(false);
const notifications = useNotificationStore();
const { pendingSessions } = useNotificationInbox();
const agentConversations = ref<AgentConversation[]>([]);
const agentLoading = ref(false);
let generation = 0;
const profileAtLoad = ref("");
const agentRows = computed<Row[]>(() => {
  if (!props.open || store.getApi()?.isRemote || profileAtLoad.value !== (store.myActiveProfileId || "default"))
    return [];
  const words = query.value.trim().toLowerCase().split(/\s+/);
  return agentConversations.value
    .filter((item) => {
      const workspace = store.filteredWorkspaces.find((ws) => ws.id === item.workspaceId);
      if (!workspace) return false;
      const text = [
        "recent agent conversations",
        item.liveViewId ? "switch to open" : "resume",
        item.provider,
        item.cwd,
        item.sessionId,
        workspace?.name,
        item.updatedAt,
      ]
        .join(" ")
        .toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .map((item) => {
      const workspace = store.filteredWorkspaces.find((ws) => ws.id === item.workspaceId);
      return {
        key: `agent:${item.provider}:${item.workspaceId}:${item.sessionId}`,
        workspaceId: item.workspaceId,
        conversation: item,
        title: `${item.liveViewId ? "Switch to open" : "Resume"} ${item.provider} · ${workspace?.name || item.cwd}`,
        detail: `${item.cwd} · ${item.sessionId}`,
        activity: activityTime(item.updatedAt),
      };
    });
});
const rows = computed(() =>
  filter.value === "all" ? found.value : found.value.filter((row) => row[filter.value as "running" | "action"]),
);
const allRows = computed(() => (filter.value === "all" ? [...rows.value, ...agentRows.value] : rows.value));
const counts = computed(() => ({
  running: found.value.filter((row) => row.running).length,
  action: found.value.filter((row) => row.action).length,
}));
function openingFilter(): Filter {
  if (!props.preferRunning) return "all";
  if (counts.value.running) return "running";
  return counts.value.action ? "action" : "all";
}
const emptyText = computed(() => {
  if (filter.value === "all")
    return agentLoading.value ? "Loading recent agent conversations…" : "No matching sessions";
  const what = filter.value === "running" ? "is running" : "needs your action";
  return query.value.trim() ? `No matching session ${what}` : `Nothing ${what}`;
});

async function loadAgentConversations() {
  const current = ++generation;
  agentLoading.value = false;
  const api = store.getApi();
  const list = api?.listAgentConversations;
  agentConversations.value = [];
  profileAtLoad.value = store.myActiveProfileId || "default";
  if (!list || api?.isRemote || isPeerWindow()) return;
  agentLoading.value = true;
  try {
    const recent = await list();
    if (generation === current) agentConversations.value = recent;
  } catch (error) {
    notifications.showError("Could not load recent agent conversations", error);
  } finally {
    if (generation === current) agentLoading.value = false;
  }
}

const now = ref(Date.now());
const exactTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
function activityTime(iso?: string) {
  if (!iso) return;
  const timestamp = Date.parse(iso);
  if (Number.isFinite(timestamp)) return { iso, exact: exactTime.format(timestamp) };
}

/** Program states that stop a terminal until the user does something. */
const BLOCKED = ["permission", "question", "auth", "blocked", "error"];

const found = computed<Row[]>(() => {
  if (!props.open) return [];
  const words = query.value.trim().toLowerCase().split(/\s+/);
  const includesAll = (text: string) => words.every((word) => text.includes(word));
  const text = (parts: unknown[]) => parts.join(" ").toLowerCase();
  const byName: Row[] = [];
  const byFolder: Row[] = [];
  const payload = store.payload;
  const pending = new Map(
    notifications.sessions
      .filter((session) => needsNotificationReview(session) && completedTaskForAlert(session, payload?.taskRunner))
      .map((session) => [session.workspaceId, session]),
  );
  // The same threads as the count on a workspace card.
  const waiting = new Map(pendingSessions.value.map((session) => [session.viewId, session]));
  for (const ws of store.filteredWorkspaces as WorkspaceState[]) {
    if (ws.kind === "group") continue;
    const branch = store.getGitSummary(ws.id)?.branch || ws.task?.worktreeBranch || "";
    const title = ws.name || ws.cwd || "Workspace";
    const results: Row[] = [];
    let named = false;
    // Many workspaces can share a folder, and a tab row does not show it: the folder only helps to narrow a match.
    const matches = (own: string) => {
      named ||= includesAll(own);
      return includesAll(own + " " + text([ws.cwd])) && words.some((word) => own.includes(word));
    };
    const base = text([title, branch]);
    if (matches(base) || includesAll(base + " " + text([ws.cwd])))
      results.push({
        key: "ws:" + ws.id,
        workspaceId: ws.id,
        title,
        isWorkspace: true,
        detail: [ws.cwd, branch].filter(Boolean).join(" · ") || "Workspace",
        activity: activityTime(ws.lastWorkedAt),
      });
    const alert = pending.get(ws.id);
    if (alert && matches(text([base, alert.tabName, "review task result", alert.events[0].body]))) {
      results.push({
        key: "result:" + alert.id,
        workspaceId: ws.id,
        resultId: alert.id,
        title: "Review task result",
        detail: [title, branch, alert.tabName].filter(Boolean).join(" · "),
        activity: activityTime(alert.latestAt),
        action: true,
      });
    }
    const panels = ws.panels || [];
    const sessions = panels.map((panel) => ({
      sessionId: ws.id + ":" + panel.id,
      panelId: panel.id,
      title: panel.title || "Terminal",
      status: "",
    }));
    const tabs = getWorkspaceTabs({
      workspace: { workspace: ws, sessions },
      payload,
      hiddenViewIds: store.hiddenViewIds,
      isContainerRunning: (container) => container?.state === "running",
      accessors: { gitSummary: store.getGitSummary },
    });
    for (const tab of tabs) {
      const panel = panels.find((item) => tab.id === ws.id + ":" + item.id);
      const signal = payload?.attention?.sessions?.[tab.id];
      const task = ws.task;
      const agent =
        (panel && task && panel.id === task.workerPanelId
          ? task.workerProviderConfig?.providerId
          : panel && task && panel.id === task.judgePanelId
            ? task.judgeProviderConfig?.providerId
            : "") ||
        detectSandboxAgent(panel?.launch?.command) ||
        detectSandboxAgent(panel?.command) ||
        "";
      // A borrowed tab shows a terminal that is listed under its own workspace.
      const terminal = !tab.borrowed && (tab.type === "terminal" || tab.type === "headless-judge");
      const running = terminal && tab.busy === true;
      const blocked =
        terminal && (BLOCKED.includes(signal?.programStatus || "") || (!running && signal?.alertKind === "question"));
      const pendingThread = tab.borrowed ? undefined : waiting.get(tab.id);
      // A task result already has the "Review task result" row.
      const thread = pendingThread?.id === alert?.id ? undefined : pendingThread;
      // A new turn is already running, so the previous result no longer waits.
      const review = !!thread && needsNotificationReview(thread);
      const action = blocked || (!!thread && !(running && review));
      const reason = !action
        ? ""
        : BLOCKED.includes(signal?.programStatus || "")
          ? ""
          : blocked || (thread && isPendingNotificationQuestion(thread))
            ? "question"
            : review
              ? "finished"
              : "waiting";
      const status = reason || signal?.programStatus || signal?.activity || tab.status || tab.type;
      const folder = panel?.cwd?.startsWith(ws.cwd || "") ? panel.cwd.slice((ws.cwd || "").length) : panel?.cwd;
      if (!matches(text([base, tab.title, agent, status, tab.type, folder]))) continue;
      results.push({
        key: `tab:${ws.id}:${tab.id}`,
        workspaceId: ws.id,
        viewId: tab.id,
        title: tab.title,
        detail: [title, agent, branch].filter(Boolean).join(" · "),
        status,
        tone: reason ? "warning" : tab.tone,
        activity: activityTime(signal?.lastActivity || ws.lastWorkedAt),
        running,
        action,
      });
    }
    (named ? byName : byFolder).push(...results);
  }
  return [...byName, ...byFolder];
});
watch(
  () => [props.open, store.myActiveProfileId] as const,
  async ([open], _, onCleanup) => {
    generation++;
    if (open) {
      now.value = Date.now();
      const timer = setInterval(() => (now.value = Date.now()), 30_000);
      onCleanup(() => clearInterval(timer));
      query.value = "";
      // Pick once so a status update cannot switch filters while the user is navigating.
      initialFilter.value = openingFilter();
      selectedFilter.value = undefined;
      selected.value = 0;
      void loadAgentConversations();
      await nextTick();
      input.value?.focus();
    }
  },
  { immediate: true },
);
watch([query, filter], () => {
  selected.value = 0;
  if (resultsEl.value) resultsEl.value.scrollTop = 0;
});
watch(allRows, () => {
  selected.value = Math.min(selected.value, Math.max(0, allRows.value.length - 1));
});
watch(selected, async () => {
  await nextTick();
  resultsEl.value?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
});
function close() {
  emit("close");
}
async function choose(row: Row) {
  if (opening.value) return;
  if (row.resultId) {
    notifications.openPanelOnSession(row.resultId);
    emit("close", true);
    return;
  }
  opening.value = true;
  try {
    if (row.conversation) {
      const profile = store.myActiveProfileId || "default";
      const api = store.getApi();
      const original = row.conversation;
      const current = generation;
      const lookup = async () => {
        const list = await api?.listAgentConversations?.();
        if (!props.open || current !== generation || profile !== (store.myActiveProfileId || "default") || api.isRemote)
          return;
        return list?.find(
          (entry) =>
            entry.workspaceId === original.workspaceId &&
            entry.provider === original.provider &&
            entry.sessionId === original.sessionId &&
            entry.cwd === original.cwd &&
            store.filteredWorkspaces.some((ws) => ws.id === entry.workspaceId),
        );
      };
      let item = await lookup();
      if (!item) {
        void loadAgentConversations();
        return;
      }
      if (!item.liveViewId) {
        confirming.value = true;
        const confirmed = await store.confirmInApp({
          title: `Resume ${item.provider} conversation?`,
          message: `Open ${item.sessionId} in ${item.cwd} in a new terminal tab?`,
          confirmLabel: "Resume",
        });
        confirming.value = false;
        if (!confirmed) {
          await nextTick();
          input.value?.focus();
          return;
        }
        item = await lookup();
        if (!item) {
          void loadAgentConversations();
          return;
        }
      }
      if (item.workspaceId !== store.myActiveWorkspaceId) await store.activateWorkspaceInGrid(item.workspaceId);
      if (current !== generation || !props.open || profile !== (store.myActiveProfileId || "default")) return;
      if (item.liveViewId) await store.activateView(item.liveViewId);
      else
        await store.quickAddTemplateTab(agentResumeCommand(item), `Resume ${item.provider}`, item.cwd, {
          workspaceId: item.workspaceId,
          agentResume: true,
        });
      emit("close", true);
      return;
    }
    if (row.workspaceId !== store.myActiveWorkspaceId) await store.activateWorkspaceInGrid(row.workspaceId);
    if (row.viewId) await store.activateView(row.viewId);
    emit("close", true);
  } catch (error) {
    notifications.showError("Could not open session", error, { workspaceId: row.workspaceId });
  } finally {
    confirming.value = false;
    opening.value = false;
  }
}
async function onKeydown(event: KeyboardEvent) {
  if (searchSources.value?.cycle(event)) return;
  if (event.key === "Tab" && !event.shiftKey && !event.isComposing) {
    const index = FILTERS.findIndex((option) => option.value === filter.value);
    selectedFilter.value = FILTERS[(index + 1) % FILTERS.length].value;
    return;
  }
  if (event.isComposing || !allRows.value.length) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    selected.value =
      (selected.value + (event.key === "ArrowDown" ? 1 : -1) + allRows.value.length) % allRows.value.length;
  } else if (event.key === "Enter" && allRows.value[selected.value]) {
    event.preventDefault();
    await choose(allRows.value[selected.value]);
  }
}
</script>

<style scoped>
/* The same place and look as the Files and issue panels, so switching sources does not move anything. */
.navigator-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: grid;
  justify-items: center;
  align-content: start;
  padding-top: var(--search-top);
  background: #080b124d;
}
.navigator {
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: min(660px, 94vw);
  max-height: var(--search-space);
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel-elevated, var(--bg));
  color: var(--text);
  box-shadow: 0 18px 70px #0006;
}
.navigator header,
.navigator footer {
  display: flex;
  align-items: center;
  padding: 0 14px;
}
.navigator header {
  gap: 10px;
  min-height: 48px;
  border-bottom: 1px solid var(--border);
}
.navigator header svg {
  flex-shrink: 0;
}
.navigator header button {
  display: grid;
  place-items: center;
  padding: 6px;
  border: 0;
  border-radius: 4px;
  background: none;
  color: var(--muted);
  cursor: pointer;
}
.navigator header button:hover {
  background: var(--border);
}
.navigator input {
  flex: 1;
  min-width: 0;
  border: 0;
  color: inherit;
  background: transparent;
  font: inherit;
  font-size: 15px;
  outline: none;
}
.navigator__filters {
  display: flex;
  flex-shrink: 0;
  gap: 3px;
  padding: 6px 10px 2px;
}
.navigator__filters button {
  padding: 4px 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-size: var(--font-size-caption);
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}
.navigator__filters button:hover {
  background: rgba(var(--tint), 0.07);
  color: var(--text);
}
.navigator__filters button[aria-pressed="true"] {
  background: color-mix(in srgb, var(--accent) 15%, transparent);
  color: var(--text);
  font-weight: 600;
}
.navigator__results {
  min-height: 0;
  max-height: 52dvh;
  overflow: auto;
  padding: 5px 6px 0;
  --secondary: color-mix(in srgb, var(--muted) 75%, var(--text));
}
.navigator__results button {
  display: grid;
  grid-template-columns: 14px minmax(0, 1fr) 116px 70px;
  grid-template-areas:
    "icon title status time"
    "icon detail status time";
  align-items: center;
  gap: 1px 9px;
  width: 100%;
  padding: 6px 11px;
  border: 0;
  border-radius: 6px;
  color: inherit;
  background: transparent;
  font: inherit;
  font-size: var(--font-size-caption);
  line-height: 16px;
  text-align: left;
  cursor: pointer;
}
@media (min-width: 481px) {
  .navigator__results button.navigator__row--no-status {
    grid-template-areas:
      "icon title title time"
      "icon detail detail time";
  }
}
.navigator__results button:nth-of-type(even) {
  background: color-mix(in srgb, var(--text) 4%, transparent);
}
.navigator__results button.navigator__row--selected {
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  box-shadow: inset 3px 0 var(--accent);
}
.navigator__folder {
  grid-area: icon;
  color: var(--accent);
}
.navigator__title,
.navigator__detail,
.navigator__status {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.navigator__title {
  grid-area: title;
  font-size: var(--font-size-body);
  font-weight: 500;
  line-height: 18px;
}
.navigator__folder + .navigator__title {
  font-weight: 650;
}
.navigator__detail {
  grid-area: detail;
  font-size: inherit;
  color: var(--secondary);
}
.navigator__status {
  grid-area: status;
  color: var(--secondary);
  font-weight: 500;
}
.navigator__status::before {
  content: "";
  display: inline-block;
  vertical-align: 1px;
  margin-right: 7px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dot, color-mix(in srgb, var(--muted) 60%, transparent));
}
.navigator__status[data-status="running"],
.navigator__status[data-status="working"] {
  --dot: var(--status-running);
  color: var(--text);
}
.navigator__status[data-status="done"],
.navigator__status[data-status="clean"] {
  --dot: var(--status-success);
}
.navigator__status[data-tone="warning"] {
  --dot: var(--status-paused);
}
.navigator__status[data-tone="error"] {
  --dot: var(--status-failed);
}
.navigator__results time {
  grid-area: time;
  text-align: right;
  font-variant-numeric: tabular-nums;
  color: var(--secondary);
  white-space: nowrap;
}
.navigator__section {
  display: block;
  padding: 8px 9px 2px;
  font-size: 12px;
  color: var(--secondary);
}
.navigator__results p {
  padding: 10px 10px;
  color: var(--muted);
  font-size: 14px;
}
.navigator footer {
  flex-wrap: wrap;
  gap: 18px;
  min-height: 32px;
  margin-top: 6px;
  border-top: 1px solid var(--border);
  color: var(--muted);
  font-size: 12px;
}
@media (max-width: 540px) {
  .source-hint {
    display: none;
  }
  .navigator input {
    font-size: 16px;
  }
  .navigator header button,
  .navigator__filters button,
  .navigator__results button {
    min-height: 40px;
  }
}
@media (max-width: 480px) {
  .navigator__results button {
    grid-template-columns: 14px minmax(0, 1fr) 92px;
    grid-template-areas:
      "icon title status"
      "icon detail time";
    gap: 1px 7px;
    padding-inline: 8px;
  }
  .navigator__status {
    text-align: right;
  }
}
@media (pointer: coarse), (max-height: 440px) {
  .navigator footer {
    display: none;
  }
  .navigator input {
    font-size: 16px;
  }
  .navigator__results button {
    min-height: 44px;
  }
}
@media (max-height: 440px) {
  .navigator header {
    min-height: 40px;
  }
}
</style>
