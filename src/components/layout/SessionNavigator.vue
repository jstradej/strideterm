<template>
  <div
    v-if="open"
    v-show="!confirming"
    class="navigator-backdrop project-search"
    @mousedown.self.prevent="preview ? backToList() : close()"
  >
    <SessionPreview
      v-if="preview?.sessionId"
      :key="preview.key"
      :session-id="preview.sessionId"
      :title="preview.title"
      :detail="preview.detail"
      @back="backToList"
      @open="choose(preview)"
    />
    <section
      v-show="!preview"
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
          @click="filter = option.value"
        >
          {{
            option.value === "all" || option.value === "recent"
              ? option.label
              : `${option.label} ${counts[option.value]}`
          }}
        </button>
        <button
          v-if="previous"
          class="navigator__previous"
          type="button"
          tabindex="-1"
          :title="`Previous tab · ${previous.destination} (←)`"
          :aria-label="`Previous tab · ${previous.destination}`"
          aria-keyshortcuts="ArrowLeft"
          @mousedown.prevent
          @click="choose(previous)"
        >
          <ArrowLeft :size="14" aria-hidden="true" />
          <strong>Previous</strong>
          <span>· {{ previous.destination }}</span>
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
          <strong v-if="row.section" class="navigator__section">{{ row.section }}</strong>
          <div class="navigator__item">
            <button
              :id="'session-option-' + index"
              tabindex="-1"
              type="button"
              role="option"
              :data-kind="row.kind"
              :aria-selected="index === selected"
              :class="{ 'navigator__row--selected': index === selected, 'navigator__row--no-status': !row.status }"
              @mousedown.prevent
              @mousemove="selected = index"
              @click="choose(row)"
            >
              <component :is="row.icon" class="navigator__icon" :size="16" aria-hidden="true" />
              <span class="navigator__heading" :class="{ 'navigator__heading--workspace': row.isWorkspace }">
                <span v-if="row.kind" class="navigator__kind">{{ row.kind }}</span>
                <span class="navigator__title" :title="row.fullTitle || row.title">{{ row.title }}</span>
              </span>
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
              <time
                v-if="row.activity"
                :datetime="row.activity.iso"
                :title="filter === 'recent' ? 'Viewed ' + row.activity.exact : row.activity.exact"
              >
                {{ formatRelativeAge(row.activity.iso, now, "ago") }}
              </time>
            </button>
            <button
              v-if="row.sessionId"
              class="navigator__eye"
              type="button"
              tabindex="-1"
              :aria-label="`Preview ${row.title}`"
              aria-keyshortcuts="ArrowRight"
              title="Preview terminal (→)"
              @mousedown.prevent
              @click="showPreview(index)"
            >
              <Eye :size="16" aria-hidden="true" />
            </button>
          </div>
        </template>
        <p v-if="!allRows.length">
          {{ emptyText }}
        </p>
      </div>
      <footer>
        <span v-if="hasOtherSources" class="source-hint">Shift+Tab Next source</span>
        <span>Tab Filter</span>
        <span v-if="allRows.length">↑ ↓ Navigate</span>
        <span v-if="allRows[selected]?.sessionId">→ Preview</span>
        <span v-if="allRows.length">↵ Open</span>
        <span>Esc Close</span>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, ref, watch, type Component } from "vue";
import {
  ArrowLeft,
  Bot,
  Clock3,
  Eye,
  Files,
  Folder,
  GitBranch,
  GitPullRequest,
  Globe,
  History,
  ListChecks,
  Monitor,
  Search,
  SquareTerminal,
  X,
} from "@lucide/vue";
import SearchSources from "../common/SearchSources.vue";
import SessionPreview from "./SessionPreview.vue";
import { useRecentTabs } from "./useRecentTabs.js";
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
import type { PanelState, WorkspaceState } from "../../../electron/shared/types/state.js";
import { formatRelativeAge } from "../../app/relative-age.js";
import { getWorkspaceTabs, tabSessionId, type WorkspaceTab } from "../../app/selectors.js";
import { agentResumeCommand, type AgentConversation } from "../../../electron/shared/agent-conversations.js";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [opened?: "tab" | "alerts"] }>();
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
type Filter = "all" | "running" | "action" | "recent";
const FILTERS: { value: Filter; label: string; title: string }[] = [
  { value: "all", label: "All", title: "Workspaces, tabs and recent agent conversations" },
  { value: "running", label: "Running", title: "Terminals where an agent or a command is working now" },
  {
    value: "action",
    label: "Needs action",
    title: "Tabs that ask you something, stopped on an error, or finished and wait for your review",
  },
  { value: "recent", label: "Recently viewed", title: "The last 10 tabs you viewed in this window, most recent first" },
];
const filter = ref<Filter>("all");
const selected = ref(0);
type Row = {
  key: string;
  section?: string;
  workspaceId: string;
  viewId?: string;
  sessionId?: string;
  resultId?: string;
  conversation?: AgentConversation;
  title: string;
  fullTitle?: string;
  destination?: string;
  icon: Component;
  kind?: string;
  detail: string;
  isWorkspace?: boolean;
  status?: string;
  tone?: string;
  activity?: { iso: string; exact: string };
  running?: boolean;
  action?: "review" | "attention";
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
        icon: History,
        title: `${item.liveViewId ? "Switch to open" : "Resume"} ${item.provider} · ${workspace?.name || item.cwd}`,
        detail: `${item.cwd} · ${item.sessionId}`,
        activity: activityTime(item.updatedAt),
      };
    });
});
const { recent, active } = useRecentTabs(() => opening.value);
// Keep headings out of the option indices used by the keyboard and preview.
function section(title: string, items: Row[]): Row[] {
  return items.length ? [{ ...items[0], section: title }, ...items.slice(1)] : [];
}

function overview(items: Row[]): Row[] {
  const running: Row[] = [];
  const finished: Row[] = [];
  const waiting: Row[] = [];
  const other: Row[] = [];
  for (const row of items) {
    if (row.action === "review") finished.push(row);
    else if (row.action) waiting.push(row);
    else if (row.running) running.push(row);
    else other.push(row);
  }
  if (other.length === items.length) return items;
  return [
    ...section("Running", running),
    ...section("Finished · Needs review", finished),
    ...section("Needs action", waiting),
    ...section("Other sessions", other),
  ];
}

const allRows = computed<Row[]>(() => {
  const mode = filter.value;
  if (mode === "all") {
    const matches = query.value.trim() ? found.value : overview(found.value);
    return [...matches, ...section("Recent agent conversations", agentRows.value)];
  }
  if (mode === "recent") {
    return recent.value.flatMap(({ key, viewedAt }) => {
      const row = found.value.find((candidate) => candidate.key === key);
      return row ? [{ ...row, activity: activityTime(viewedAt) }] : [];
    });
  }
  return found.value.filter((row) => row[mode]);
});
const counts = computed(() => ({
  running: found.value.filter((row) => row.running).length,
  action: found.value.filter((row) => row.action).length,
}));
const emptyText = computed(() => {
  if (filter.value === "recent")
    return query.value.trim() ? "No matching recently viewed tabs" : "No recently viewed tabs";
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

function tabKind(
  ws: WorkspaceState,
  tab: WorkspaceTab,
  panel: PanelState | undefined,
  automated: boolean,
  agent: boolean,
) {
  if (tab.type === "automation-dashboard") return { icon: Clock3, kind: "Automation" };
  if (tab.type === "task-dashboard") return { icon: ListChecks, kind: automated ? "Automation" : "Task" };
  if (tab.type === "review") return { icon: GitPullRequest, kind: automated ? "Automation" : undefined };
  if (tab.type === "git") return { icon: GitBranch };
  if (tab.type === "files" || tab.type === "sftp") return { icon: Files };
  if (tab.type === "browser") return { icon: Globe };
  if (tab.type !== "terminal" && tab.type !== "headless-judge") return { icon: Monitor };
  if (tab.borrowed) return { icon: ListChecks, kind: "Task · Primary" };
  const task = ws.task;
  if (task && panel && (panel.id === task.workerPanelId || panel.id === task.judgePanelId)) {
    const worker = panel.id === task.workerPanelId;
    const role = worker ? "Worker" : task.mode === "attached" ? "Companion" : "Judge";
    return {
      icon: automated ? Clock3 : ListChecks,
      kind: `${automated ? "Automation" : "Task"} · ${role}`,
      taskRole: worker ? task.workerProviderConfig : task.judgeProviderConfig,
    };
  }
  if (automated) return { icon: Clock3, kind: "Automation" };
  if (panel?.launch?.kind === "ssh") return { icon: SquareTerminal, kind: agent ? "SSH · Agent" : "SSH" };
  return agent ? { icon: Bot, kind: "Agent" } : { icon: SquareTerminal, kind: "Terminal" };
}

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
  const workspaces = new Map((store.filteredWorkspaces as WorkspaceState[]).map((ws) => [ws.id, ws]));
  for (const ws of workspaces.values()) {
    if (ws.kind === "group") continue;
    const branch = store.getGitSummary(ws.id)?.branch || ws.task?.worktreeBranch || "";
    const title = ws.name || ws.cwd || "Workspace";
    const parentId = ws.automation?.parentWorkspaceId || ws.task?.parentWorkspaceId;
    const parent = parentId ? workspaces.get(parentId) : undefined;
    const automated = ws.kind === "automation" || !!ws.review?.automationRun || parent?.kind === "automation";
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
        icon: Folder,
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
        icon: ListChecks,
        title: "Review task result",
        detail: [title, branch, alert.tabName].filter(Boolean).join(" · "),
        activity: activityTime(alert.latestAt),
        action: "review",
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
      // The attached Primary replaces its source tab. Activity and notifications
      // still use the real session id, while navigation uses the visible view id.
      const sessionId = tabSessionId(tab);
      const signal = payload?.attention?.sessions?.[sessionId];
      const agent = tab.agentProvider;
      const { icon, kind, taskRole } = tabKind(
        ws,
        tab,
        panel,
        automated,
        !!(agent || signal?.agentLike || signal?.tabTitle),
      );
      const terminal = tab.type === "terminal" || tab.type === "headless-judge";
      const running = terminal && tab.busy === true;
      const blocked =
        terminal && (BLOCKED.includes(signal?.programStatus || "") || (!running && signal?.alertKind === "question"));
      const pendingThread = waiting.get(sessionId);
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
      // The automation name is more useful than an agent topic containing a run id and PROMPT.md.
      const automationTab = terminal && ws.kind === "automation";
      const executor = ws.automation?.executor;
      const model = automationTab && executor?.type === "agent" ? executor.agent.model : taskRole?.model;
      const managed = automationTab || !!taskRole;
      const context = managed ? parent?.name : title;
      const provider = [agent, model].filter(Boolean).join(" ");
      if (!matches(text([base, tab.title, provider, status, tab.type, kind, context, folder]))) continue;
      results.push({
        key: `tab:${ws.id}:${tab.id}`,
        workspaceId: ws.id,
        destination: automationTab ? title : `${title} / ${tab.title}`,
        viewId: tab.id,
        sessionId: tab.type === "terminal" ? sessionId : undefined,
        icon,
        kind,
        title: managed ? title : tab.title,
        fullTitle: tab.title,
        detail: [context, provider, branch].filter(Boolean).join(" · "),
        status,
        tone: reason ? "warning" : tab.tone,
        activity: activityTime(signal?.lastActivity || ws.lastWorkedAt),
        running,
        action: action ? (review && !blocked ? "review" : "attention") : undefined,
      });
    }
    (named ? byName : byFolder).push(...results);
  }
  return [...byName, ...byFolder];
});

const previous = computed(() => {
  if (!props.open || query.value) return null;
  // Look up a live tab before applying Running/Needs action. Skip closed and hidden tabs.
  for (const { key } of recent.value) {
    if (key === active.value) continue;
    const row = found.value.find((candidate) => candidate.key === key);
    if (row) return row;
  }
  return null;
});

const previewKey = ref("");
const preview = computed(() =>
  previewKey.value ? found.value.find((row) => row.key === previewKey.value) : undefined,
);
function showPreview(index: number) {
  const row = allRows.value[index];
  if (!row?.sessionId || opening.value) return;
  selected.value = index;
  previewKey.value = row.key;
}
async function backToList() {
  previewKey.value = "";
  await nextTick();
  input.value?.focus({ preventScroll: true });
  resultsEl.value?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
}
watch(preview, (row) => {
  if (!row && previewKey.value) void backToList();
});

watch(
  () => [props.open, store.myActiveProfileId] as const,
  async ([open], _, onCleanup) => {
    generation++;
    previewKey.value = "";
    if (open) {
      now.value = Date.now();
      const timer = setInterval(() => (now.value = Date.now()), 30_000);
      onCleanup(() => clearInterval(timer));
      query.value = "";
      filter.value = "all";
      selected.value = 0;
      void loadAgentConversations();
      await nextTick();
      input.value?.focus();
    }
  },
  { immediate: true },
);
watch([allRows, query, filter], ([next, text, mode], [before, oldText, oldMode]) => {
  if (text !== oldText || mode !== oldMode) {
    selected.value = 0;
    if (resultsEl.value) resultsEl.value.scrollTop = 0;
    return;
  }
  // An agent can finish while the user is about to press Enter.
  const key = before[selected.value]?.key;
  const index = next.findIndex((row) => row.key === key);
  selected.value = index >= 0 ? index : Math.min(selected.value, Math.max(0, next.length - 1));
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
    emit("close", "alerts");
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
      emit("close", "tab");
      return;
    }
    if (row.workspaceId !== store.myActiveWorkspaceId) await store.activateWorkspaceInGrid(row.workspaceId);
    if (row.viewId) await store.activateView(row.viewId);
    emit("close", "tab");
  } catch (error) {
    notifications.showError("Could not open session", error, { workspaceId: row.workspaceId });
  } finally {
    confirming.value = false;
    opening.value = false;
  }
}
async function onKeydown(event: KeyboardEvent) {
  if (event.isComposing || opening.value) return;
  if (searchSources.value?.cycle(event)) return;
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  if (event.key === "Tab") {
    const index = FILTERS.findIndex((option) => option.value === filter.value);
    filter.value = FILTERS[(index + 1) % FILTERS.length].value;
    return;
  }
  if (event.key === "ArrowLeft" && previous.value && !event.repeat) {
    event.preventDefault();
    event.stopPropagation();
    await choose(previous.value);
    return;
  }
  if (!allRows.value.length) return;
  if (
    event.key === "ArrowRight" &&
    allRows.value[selected.value]?.sessionId &&
    event.target === input.value &&
    input.value?.selectionStart === query.value.length &&
    !event.repeat
  ) {
    event.preventDefault();
    event.stopPropagation();
    showPreview(selected.value);
    return;
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    event.stopPropagation();
    selected.value =
      (selected.value + (event.key === "ArrowDown" ? 1 : -1) + allRows.value.length) % allRows.value.length;
  } else if (event.key === "Enter" && allRows.value[selected.value]) {
    event.preventDefault();
    event.stopPropagation();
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
  white-space: nowrap;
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
.navigator__filters .navigator__previous {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  margin-left: auto;
  color: var(--text);
}
.navigator__previous strong {
  font-weight: inherit;
}
.navigator__previous svg {
  flex: none;
}
.navigator__previous span {
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.navigator__results {
  min-height: 0;
  max-height: 52dvh;
  overflow: auto;
  padding: 5px 6px 0;
  --secondary: color-mix(in srgb, var(--muted) 75%, var(--text));
}
.navigator__item {
  display: flex;
  align-items: stretch;
  border-radius: 6px;
}
.navigator__eye {
  display: grid;
  place-items: center;
  flex: 0 0 40px;
  min-height: 40px;
  border: 0;
  border-radius: 6px;
  cursor: pointer;
  background: transparent;
  color: var(--secondary);
}
.navigator__eye:hover {
  background: color-mix(in srgb, var(--accent) 15%, transparent);
  color: var(--text);
}
.navigator__results [role="option"] {
  flex: 1;
  min-width: 0;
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
.navigator__item:nth-of-type(even) {
  background: color-mix(in srgb, var(--text) 4%, transparent);
}
.navigator__item:has(.navigator__row--selected) {
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  box-shadow: inset 3px 0 var(--accent);
}
.navigator__icon {
  grid-area: icon;
  color: var(--kind-color, var(--secondary));
}
.navigator__results button[data-kind^="Automation"] {
  --kind-color: var(--status-merged);
}
.navigator__results button[data-kind^="Task"] {
  --kind-color: var(--success-fg);
}
.navigator__results button[data-kind="Agent"] {
  --kind-color: var(--status-review);
}
.navigator__heading {
  grid-area: title;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.navigator__kind {
  flex-shrink: 0;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 600;
  color: color-mix(in srgb, var(--kind-color, var(--secondary)) 60%, var(--text));
  background: color-mix(in srgb, var(--kind-color, var(--secondary)) 13%, transparent);
}
.navigator__title,
.navigator__detail,
.navigator__status {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.navigator__title {
  font-size: var(--font-size-body);
  font-weight: 500;
  line-height: 18px;
}
.navigator__heading--workspace .navigator__title {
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
  gap: 12px;
  min-height: 32px;
  margin-top: 6px;
  border-top: 1px solid var(--border);
  color: var(--muted);
  font-size: 12px;
}
@media (max-width: 590px) {
  .navigator__previous span,
  .navigator__previous strong {
    display: none;
  }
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
  .navigator__filters {
    flex-wrap: wrap;
    padding-inline: 5px;
  }
  .navigator__filters button {
    font-size: 11px;
    padding-inline: 5px;
  }
  .navigator__heading {
    gap: 4px;
  }
  .navigator__kind {
    padding-inline: 3px;
    font-size: 10px;
  }
  .navigator__results [role="option"] {
    grid-template-columns: 14px minmax(0, 1fr) 72px;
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
