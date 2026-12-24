<template>
  <dialog ref="dialog" class="dashboard" aria-labelledby="dashboard-title" @cancel.prevent="back">
    <header>
      <div class="top">
        <button
          type="button"
          class="control"
          aria-label="Back to workspace"
          title="Back to workspace"
          autofocus
          @click="emit('close')"
        >
          <ArrowLeft :size="21" aria-hidden="true" />
        </button>
        <div class="identity">
          <h1 id="dashboard-title">Dashboard</h1>
          <span class="profile" :title="store.activeProfile.name"
            ><i :style="{ background: store.activeProfile.color || 'var(--accent)' }"></i
            >{{ store.activeProfile.name }}</span
          >
        </div>
        <button
          type="button"
          class="control customize"
          aria-label="Customize dashboard"
          :aria-expanded="customizing"
          @click="customizing = !customizing"
        >
          <template v-if="customizing"><Check :size="18" aria-hidden="true" />Done</template>
          <template v-else><SlidersHorizontal :size="18" aria-hidden="true" /><span>Customize</span></template>
        </button>
      </div>
    </header>
    <div ref="scroller" class="scroll">
      <div v-if="customizing" class="settings">
        <section class="dashboard-card">
          <h2><SlidersHorizontal :size="18" aria-hidden="true" />Dashboard on this device</h2>
          <label v-for="choice in choices" :key="choice.key" class="check-label">
            <input v-model="preferences[choice.key]" type="checkbox" @change="save" />{{ choice.label }}
          </label>
        </section>
        <p>Needs you always stays visible. Hiding a section leaves your alerts and running agents unchanged.</p>
        <p v-if="storageError" role="alert">
          Could not save dashboard settings on this device. Your changes apply until you close the dashboard.
        </p>
        <button type="button" class="control" @click="reset">Restore defaults</button>
      </div>
      <div v-else class="board">
        <div class="stack">
          <DashboardList class="needs" heading="Needs you" :rows="attention" empty="No requests waiting for you.">
            <CircleAlert :size="18" aria-hidden="true" />
          </DashboardList>
          <DashboardList
            v-if="preferences.review"
            class="review"
            heading="Ready to review"
            :rows="review"
            empty="No results awaiting review."
          >
            <ListChecks :size="19" aria-hidden="true" />
          </DashboardList>
          <DashboardList
            v-if="preferences.workspaces && workspaces.length"
            class="workspaces"
            heading="Workspaces"
            :rows="workspaces"
            empty=""
          >
            <Folders :size="18" aria-hidden="true" />
          </DashboardList>
        </div>
        <div v-if="preferences.running || (preferences.usage && supportsUsage)" class="stack">
          <DashboardList
            v-if="preferences.running && (tasks.length || !terminals.length)"
            class="running"
            heading="Running agents"
            :rows="tasks"
            empty="No agents running."
          >
            <Bot :size="19" aria-hidden="true" />
          </DashboardList>
          <DashboardList
            v-if="preferences.running && terminals.length"
            class="terminals"
            heading="Active terminal sessions"
            :rows="terminals"
            empty=""
          >
            <SquareTerminal :size="18" aria-hidden="true" />
          </DashboardList>
          <DashboardUsage v-if="preferences.usage && supportsUsage" class="usage" :now="now" @open="openUsage" />
        </div>
      </div>
    </div>
  </dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  ArrowLeft,
  Bot,
  Check,
  CircleAlert,
  Folders,
  ListChecks,
  SlidersHorizontal,
  SquareTerminal,
} from "@lucide/vue";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore, type NotificationInboxSession } from "../../stores/notifications.js";
import { useNotificationInbox } from "../../composables/useNotificationInbox.js";
import { questionNotificationTitle } from "../../lib/notification-question-copy.js";
import { completedResultLabel } from "../../lib/notification-result.js";
import { formatRelativeAge } from "../../app/relative-age.js";
import {
  dashboardDefaults,
  readDashboardPreferences,
  saveDashboardPreferences,
} from "../../app/dashboard-preferences.js";
import {
  collectRunningAgents,
  formatRunningAgentElapsed,
  runningAgentElapsedMs,
  type RunningAgentRow,
} from "../../app/selectors.js";
import type { WorkspaceState } from "../../../electron/shared/types/state.js";
import DashboardList from "./DashboardList.vue";
import DashboardUsage from "./DashboardUsage.vue";

const emit = defineEmits<{ close: [] }>();
const store = useAppStore();
const notifications = useNotificationStore();
const { attentionSessions, reviewSessions } = useNotificationInbox();
const dialog = ref<HTMLDialogElement>();
const scroller = ref<HTMLElement>();
const customizing = ref(false);
const storageError = ref(false);
const now = ref(Date.now());
const preferences = ref(readDashboardPreferences());
const supportsUsage = typeof store.getApi()?.readAgentUsage === "function";
const choices = (
  [
    { key: "startup", label: "Open dashboard on startup" },
    { key: "review", label: "Ready to review" },
    { key: "running", label: "Running agents and active terminals" },
    { key: "usage", label: "Usage limits" },
    { key: "workspaces", label: "Workspaces" },
  ] as const
).filter((choice) => choice.key !== "usage" || supportsUsage);

function save() {
  try {
    saveDashboardPreferences(preferences.value);
    storageError.value = false;
  } catch (error) {
    storageError.value = true;
    notifications.showError("Could not save dashboard settings", error);
  }
}
function reset() {
  preferences.value = { ...dashboardDefaults };
  save();
}
function back() {
  if (customizing.value) customizing.value = false;
  else emit("close");
}

const refreshClock = () => {
  now.value = Date.now();
};
let timer: ReturnType<typeof setInterval>;
onMounted(() => {
  dialog.value?.showModal();
  timer = setInterval(refreshClock, 30_000);
  document.addEventListener("visibilitychange", refreshClock);
});
onBeforeUnmount(() => {
  clearInterval(timer);
  document.removeEventListener("visibilitychange", refreshClock);
  dialog.value?.close();
});
watch(customizing, () => scroller.value?.scrollTo(0, 0), { flush: "post" });

function alertRow(session: NotificationInboxSession) {
  const event = session.events[0];
  const title =
    event?.kind === "question"
      ? questionNotificationTitle(event.title, event.body)
      : completedResultLabel(event, session.category, session.meta) || event?.title;
  const context = [session.workspaceName, session.tabName].filter(Boolean).join(" · ");
  return {
    id: session.id,
    title: context || title || "Alert",
    detail: context ? title || event?.body : event?.body,
    age: formatRelativeAge(session.latestAt, now.value),
    open() {
      emit("close");
      notifications.openPanelOnSession(session.id);
    },
  };
}

const attention = computed(() => attentionSessions.value.map(alertRow));
const review = computed(() => reviewSessions.value.map(alertRow));

const profileWorkspaces = computed(() =>
  (store.filteredWorkspaces as WorkspaceState[]).filter((ws) => ws.kind !== "group"),
);
const agents = computed(() =>
  collectRunningAgents({
    workspaces: profileWorkspaces.value,
    taskRunnerSnapshot: store.payload?.taskRunner as Record<string, { state?: string }>,
    sessionActivities: store.payload?.attention?.sessions,
    workspaceGrid: store.workspaceGrid,
  }),
);

function agentRow(row: RunningAgentRow) {
  return {
    id: row.key,
    title: row.workspaceName,
    detail: row.source === "task" ? [row.label, row.state.replaceAll("-", " ")].join(" · ") : row.label,
    age: row.startedAtMs ? formatRunningAgentElapsed(runningAgentElapsedMs(row, now.value)) : "",
    async open() {
      emit("close");
      const opened = await notifications.runWithToast("Open workspace failed", () =>
        store.activateWorkspaceInGrid(row.hostWorkspaceId),
      );
      if (opened && row.viewId && store.myActiveWorkspaceId === row.hostWorkspaceId) {
        await notifications.runWithToast("Open agent failed", () => store.activateView(row.viewId));
      }
    },
  };
}

const tasks = computed(() => agents.value.filter((row) => row.source === "task").map(agentRow));
const terminals = computed(() => agents.value.filter((row) => row.source === "session").map(agentRow));
const workspaces = computed(() =>
  profileWorkspaces.value
    .map((ws) => ({
      id: ws.id,
      title: ws.name,
      age: formatRelativeAge(ws.lastWorkedAt, now.value),
      timestamp: Date.parse(ws.lastWorkedAt || "") || 0,
      async open() {
        emit("close");
        await notifications.runWithToast("Open workspace failed", () =>
          notifications.visitWorkspace(ws.id, store.activateWorkspaceInGrid),
        );
      },
    }))
    .sort((a, b) => b.timestamp - a.timestamp),
);
function openUsage() {
  emit("close");
  notifications.openPanelOnTab("usage");
  notifications.requestFocus();
}
</script>

<style scoped>
.dashboard {
  --secondary: color-mix(in srgb, var(--text) 68%, var(--muted));
  --inset: clamp(14px, 2vw, 20px);
  --gap: clamp(12px, 2vw, 22px);
  margin: 0;
  padding: 0;
  width: 100%;
  max-width: none;
  height: 100%;
  max-height: 100dvh;
  border: 0;
  color: var(--text);
  background: var(--bg);
  font-size: 14px;
  font-variant-numeric: tabular-nums;
  overflow: hidden;
}
.dashboard[open] {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
}
.dashboard :deep(button) {
  border-radius: 0;
  border-inline: 0;
  border-bottom: 0;
  background: none;
  font-family: inherit;
  color: inherit;
  cursor: pointer;
  -webkit-app-region: no-drag;
}
.dashboard :deep(button:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: -3px;
}
.dashboard :deep(button:active) {
  background: rgba(var(--tint), 0.09);
}
@media (hover: hover) {
  .dashboard :deep(button:hover) {
    background: rgba(var(--tint), 0.055);
  }
}
header {
  background: var(--panel);
  border-bottom: 1px solid var(--border);
  padding-top: env(safe-area-inset-top, 0px);
  -webkit-app-region: drag;
}
.top,
.board,
.settings {
  width: 100%;
  max-width: 1100px;
  margin-inline: auto;
  padding-inline: max(var(--gap), env(safe-area-inset-left, 0px)) max(var(--gap), env(safe-area-inset-right, 0px));
}
.top {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 64px;
  padding-block: 6px;
}
.control {
  border: 0;
  min-width: 44px;
  min-height: 44px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 0 10px;
  font-size: 14px;
  font-weight: 550;
}
.dashboard .control {
  border-radius: 9px;
}
.identity {
  min-width: 0;
  flex: 1;
  display: flex;
  align-items: center;
  gap: 16px;
}
.identity h1 {
  font-size: 22px;
  font-weight: 700;
  letter-spacing: -0.03em;
  margin: 0;
}
.profile {
  display: block;
  min-width: 0;
  text-overflow: ellipsis;
  overflow: hidden;
  white-space: nowrap;
  font-size: 13px;
  color: var(--secondary);
}
.profile i {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  margin-right: 6px;
}
.scroll {
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding-block: var(--gap) calc(var(--gap) + env(safe-area-inset-bottom, 0px));
}
.board {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--gap);
}
.stack {
  min-width: 0;
  display: grid;
  align-content: start;
  gap: var(--gap);
}
.stack:only-child {
  grid-column: 1/-1;
}
.dashboard :deep(.dashboard-card:not(:has(.item)) .count) {
  color: var(--secondary);
  background: rgba(var(--tint), 0.06);
}
.needs {
  --tone: var(--danger-fg);
}
.review {
  --tone: var(--success-fg);
}
.running,
.terminals {
  --tone: var(--accent);
}
.usage {
  --tone: var(--status-review);
}
.workspaces {
  --tone: var(--secondary);
}
.dashboard :deep(.dashboard-card) {
  min-width: 0;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 14px;
  overflow: hidden;
}
.dashboard :deep(h2) {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 0 var(--inset);
  min-height: 48px;
  margin: 0;
  letter-spacing: -0.01em;
  font-size: 15px;
  font-weight: 650;
}
.dashboard :deep(h2 > svg) {
  flex-shrink: 0;
  color: var(--tone, var(--accent));
}
.dashboard :deep(.empty) {
  padding: 0 var(--inset) 16px;
  margin: 0;
  font-size: 13px;
  color: var(--secondary);
}
.settings {
  max-width: 620px;
  display: grid;
  gap: 14px;
  color: var(--secondary);
}
.settings h2 {
  color: var(--text);
}
.settings label {
  padding: 10px var(--inset);
  min-height: 48px;
  gap: 12px;
  border-top: 1px solid var(--border);
  font-size: 14px;
  cursor: pointer;
}
.settings input {
  accent-color: var(--accent);
  width: 17px;
  height: 17px;
}
.settings p {
  line-height: 1.5;
  margin: 0;
}
.settings [role="alert"] {
  color: var(--danger-fg);
}
.settings button {
  justify-self: start;
}
body.platform-darwin .dashboard header {
  padding-top: 30px;
}
@media (max-width: 679px) {
  .board {
    display: flex;
    flex-direction: column;
  }
  .stack {
    display: contents;
  }
  .needs {
    order: 1;
  }
  .running {
    order: 2;
  }
  .terminals {
    order: 3;
  }
  .review {
    order: 4;
  }
  .usage {
    order: 5;
  }
  .workspaces {
    order: 6;
  }
}
@media (max-width: 520px) {
  .top {
    gap: 6px;
    padding-block: 4px;
    min-height: 60px;
  }
  .identity {
    display: grid;
    gap: 1px;
  }
  .identity h1 {
    font-size: 19px;
  }
  .profile {
    font-size: 12px;
  }
  .customize span {
    display: none;
  }
}
@media (max-height: 500px) {
  .dashboard {
    --gap: 10px;
  }
  .top {
    min-height: 46px;
    padding-block: 1px;
  }
  .dashboard :deep(h2) {
    min-height: 44px;
  }
}
</style>
