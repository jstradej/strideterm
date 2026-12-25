<template>
  <div v-if="open" v-show="!confirming" class="navigator-backdrop project-search" @mousedown.self.prevent="close">
    <section
      class="navigator"
      @keydown.esc.stop.prevent="close"
      @keydown.tab.prevent="input?.focus()"
      role="dialog"
      aria-modal="true"
      aria-label="Session navigator"
    >
      <SearchSources ref="searchSources" active="sessions" :disabled="opening" @choose="switchSource" />
      <header>
        <Search :size="17" aria-hidden="true" />
        <input
          ref="input"
          role="combobox"
          aria-controls="session-navigator-results"
          aria-expanded="true"
          :aria-activedescendant="allRows.length ? 'session-option-' + selected : undefined"
          v-model="query"
          aria-label="Search workspaces and tabs"
          placeholder="Workspace, tab, branch, agent…"
          autocomplete="off"
          spellcheck="false"
          @keydown="onKeydown"
        />
        <button type="button" aria-label="Close" @click="close"><X :size="16" aria-hidden="true" /></button>
      </header>
      <div
        id="session-navigator-results"
        ref="resultsEl"
        class="navigator__results"
        role="listbox"
        aria-label="Search results"
      >
        <button
          v-for="(row, index) in rows"
          :key="row.key"
          :id="'session-option-' + index"
          tabindex="-1"
          type="button"
          role="option"
          :aria-selected="index === selected"
          :class="{ 'navigator__row--selected': index === selected }"
          @mouseenter="selected = index"
          @click="choose(row)"
        >
          <span>{{ row.title }}</span><small>{{ row.detail }}</small>
        </button>
        <template v-if="agentRows.length">
          <strong class="navigator__section">Recent agent conversations</strong>
          <button
            v-for="(row, index) in agentRows"
            :key="row.key"
            :id="'session-option-' + (rows.length + index)"
            tabindex="-1"
            type="button"
            role="option"
            :aria-selected="rows.length + index === selected"
            :class="{ 'navigator__row--selected': rows.length + index === selected }"
            @mouseenter="selected = rows.length + index"
            @click="choose(row)"
          >
            <span>{{ row.title }}</span><small>{{ row.detail }}</small>
          </button>
        </template>
        <p v-if="!allRows.length">
          {{ agentLoading ? "Loading recent agent conversations…" : "No matching sessions" }}
        </p>
      </div>
      <footer>
        <span v-if="hasOtherSources" class="source-hint">Shift+Tab Next source</span>
        <span v-if="allRows.length">↑ ↓ Navigate</span>
        <span v-if="allRows.length">↵ Open</span>
        <span>Esc Close</span>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, ref, watch } from "vue";
import { Search, X } from "@lucide/vue";
import SearchSources from "../common/SearchSources.vue";
import { quickOpenKey, searchSourcesKey } from "../../app/quick-open.js";
import { isPeerWindow } from "../../window-backend.js";
import { useAppStore } from "../../stores/app.js";
import { completedTaskForAlert } from "../../app/completed-task.js";
import { needsNotificationReview, useNotificationStore } from "../../stores/notifications.js";
import type { WorkspaceState } from "../../../electron/shared/types/state.js";
import { detectSandboxAgent } from "../../../electron/shared/sandbox-eligibility.js";
import { getWorkspaceTabs } from "../../app/selectors.js";
import { agentResumeCommand, type AgentConversation } from "../../../electron/shared/agent-conversations.js";

const props = defineProps<{ open: boolean }>();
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
const selected = ref(0);
type Row = {
  key: string;
  workspaceId: string;
  viewId?: string;
  resultId?: string;
  conversation?: AgentConversation;
  title: string;
  detail: string;
};
const resultsEl = ref<HTMLElement | null>(null);
const opening = ref(false);
const confirming = ref(false);
const notifications = useNotificationStore();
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
        detail: `${item.cwd} · ${activityLabel(item.updatedAt)} · ${item.sessionId}`,
      };
    });
});
const allRows = computed(() => [...rows.value, ...agentRows.value]);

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

function activityLabel(value?: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return "";
  return `Active ${new Date(value).toLocaleString()}`;
}

const rows = computed<Row[]>(() => {
  if (!props.open) return [];
  const words = query.value.trim().toLowerCase().split(/\s+/);
  const matches = (text: string) => words.every((word) => text.includes(word));
  const results: Row[] = [];
  const payload = store.payload;
  const pending = new Map(
    notifications.sessions
      .filter((session) => needsNotificationReview(session) && completedTaskForAlert(session, payload?.taskRunner))
      .map((session) => [session.workspaceId, session]),
  );
  for (const ws of store.filteredWorkspaces as WorkspaceState[]) {
    if (ws.kind === "group") continue;
    const branch = store.getGitSummary(ws.id)?.branch || ws.task?.worktreeBranch || "";
    const title = ws.name || ws.cwd || "Workspace";
    const base = [title, ws.cwd, branch].join(" ").toLowerCase();
    if (matches(base))
      results.push({
        key: "ws:" + ws.id,
        workspaceId: ws.id,
        title,
        detail: [ws.cwd, branch, activityLabel(ws.lastWorkedAt)].filter(Boolean).join(" · ") || "Workspace",
      });
    const alert = pending.get(ws.id);
    if (alert && matches([base, alert.tabName, "review task result", alert.events[0].body].join(" ").toLowerCase())) {
      results.push({
        key: "result:" + alert.id,
        workspaceId: ws.id,
        resultId: alert.id,
        title: "Review task result",
        detail: [title, branch, alert.tabName, activityLabel(alert.latestAt)].filter(Boolean).join(" · "),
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
      const status = signal?.programStatus || signal?.activity || tab.status || tab.type;
      if (!matches([base, tab.title, agent, status, tab.type, panel?.cwd].join(" ").toLowerCase())) continue;
      const activity = activityLabel(signal?.lastActivity || ws.lastWorkedAt);
      results.push({
        key: `tab:${ws.id}:${tab.id}`,
        workspaceId: ws.id,
        viewId: tab.id,
        title: tab.title,
        detail: [title, branch, agent, status, activity].filter(Boolean).join(" · "),
      });
    }
  }
  return results;
});
watch(
  () => [props.open, store.myActiveProfileId] as const,
  async ([open]) => {
    generation++;
    if (open) {
      query.value = "";
      selected.value = 0;
      void loadAgentConversations();
      await nextTick();
      input.value?.focus();
    }
  },
  { immediate: true },
);
watch(query, () => {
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
.navigator__results {
  min-height: 0;
  max-height: 52dvh;
  overflow: auto;
  padding: 0 6px;
}
.navigator__results button {
  display: flex;
  width: 100%;
  min-height: 34px;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 6px 9px;
  border: 0;
  border-radius: 5px;
  color: inherit;
  background: transparent;
  font: inherit;
  font-size: 14px;
  text-align: left;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.navigator__results button.navigator__row--selected {
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  box-shadow: inset 2px 0 var(--accent);
}
.navigator__results small {
  color: var(--muted);
  font-size: 12px;
}
.navigator__section {
  display: block;
  padding: 8px 9px 2px;
  font-size: 12px;
  color: var(--muted);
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
  .navigator__results button {
    min-height: 40px;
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
