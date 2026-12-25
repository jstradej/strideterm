<template>
  <section
    ref="page"
    class="dashboard"
    aria-labelledby="dashboard-title"
    tabindex="-1"
    @scroll.passive="rememberScroll"
  >
    <div ref="inner" class="dashboard__inner">
      <div ref="top" class="dashboard__top">
        <header>
          <button type="button" class="mobile-hamburger" title="Open the sidebar" @click="emit('open-sidebar')">
            ☰
            <span class="mobile-hamburger__badge" :class="{ 'mobile-hamburger__badge--visible': inboxCount > 0 }">{{
              inboxCount || ""
            }}</span>
          </button>
          <div class="identity">
            <h1 id="dashboard-title">Dashboard</h1>
            <p>
              <span class="profile" :title="store.activeProfile.name"
                ><i :style="{ background: store.activeProfile.color || 'var(--accent)' }"></i
                >{{ store.activeProfile.name }}</span
              >
              <span class="description">What needs you, what runs and what is not merged yet.</span>
            </p>
          </div>
          <button type="button" class="customize" aria-label="Customize dashboard" @click="customize">
            <SlidersHorizontal :size="18" aria-hidden="true" /><span>Customize</span>
          </button>
        </header>
        <div class="strip" role="group" aria-label="Status">
          <button
            v-for="tile in tiles"
            :key="tile.section"
            type="button"
            class="tile"
            :data-tile="tile.section"
            :data-zero="!tile.value"
            :aria-label="`${tile.label}: ${tile.value ?? tile.unknown}`"
            :aria-busy="tile.busy || undefined"
            @click="reveal(tile.section)"
          >
            <span class="tile__value">
              <component :is="tile.icon" :size="16" aria-hidden="true" />{{ tile.value ?? "–" }}
            </span>
            <span class="tile__label">{{ tile.label }}</span>
          </button>
        </div>
      </div>

      <div class="board">
        <div class="column">
          <DashboardList
            class="needs"
            section="needs"
            heading="Needs you"
            empty="No requests waiting for you."
            :count="attention.length"
            :groups="[{ key: 'all', rows: attention }]"
          >
            <CircleAlert :size="18" aria-hidden="true" />
          </DashboardList>
          <DashboardList
            v-if="preferences.review"
            class="review"
            section="review"
            heading="Ready to review"
            empty="No results awaiting review."
            :count="review.length"
            :groups="[{ key: 'all', rows: review }]"
          >
            <ListChecks :size="19" aria-hidden="true" />
          </DashboardList>
          <DashboardList
            v-if="preferences.running"
            class="running"
            section="running"
            heading="Running now"
            empty="Nothing is running."
            :count="tasks.length + terminals.length"
            :groups="[
              { key: 'tasks', title: 'Tasks', rows: tasks },
              { key: 'terminals', title: 'Active terminal sessions', rows: terminals },
              { key: 'halted', title: 'Paused or failed', rows: halted },
            ]"
          >
            <Bot :size="19" aria-hidden="true" />
          </DashboardList>
        </div>
        <div class="column">
          <DashboardList
            v-if="preferences.unmerged"
            class="unmerged"
            section="unmerged"
            heading="Unmerged worktrees"
            :empty="unmergedEmpty"
            :limit="6"
            :count="unmergedCount"
            :groups="[{ key: 'all', rows: unmergedRows }]"
          >
            <GitBranch :size="18" aria-hidden="true" />
            <template #note>
              <p v-if="unmerged.unavailable.value" class="empty">Not available on this host.</p>
              <div v-else-if="unmerged.failed.value" class="empty error">
                <span role="status">Could not check worktrees.</span>
                <button type="button" class="retry" :disabled="unmerged.busy.value" @click="unmerged.refresh(true)">
                  Retry
                </button>
              </div>
              <p v-else-if="unmerged.result.value?.failed" class="empty">
                Could not check {{ unmerged.result.value.failed }}
                {{ unmerged.result.value.failed === 1 ? "checkout" : "checkouts" }}.
              </p>
            </template>
          </DashboardList>
          <DashboardUsage v-if="showUsage" class="usage" :now="now" @open="openUsage" />
          <DashboardList
            v-if="preferences.workspaces"
            class="continue"
            section="continue"
            heading="Continue"
            empty="No recently used workspaces."
            :groups="[{ key: 'all', rows: recent }]"
          >
            <History :size="18" aria-hidden="true" />
          </DashboardList>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Bot, CircleAlert, GitBranch, History, ListChecks, SlidersHorizontal } from "@lucide/vue";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore, type NotificationInboxSession } from "../../stores/notifications.js";
import { useNotificationInbox } from "../../composables/useNotificationInbox.js";
import { useWorkspaceCards } from "../../composables/useWorkspaceCards.js";
import { useUnmergedWorktrees } from "../../composables/useUnmergedWorktrees.js";
import { questionNotificationTitle } from "../../lib/notification-question-copy.js";
import { completedResultLabel } from "../../lib/notification-result.js";
import { formatRelativeAge } from "../../app/relative-age.js";
import { dashboardPreferences as preferences } from "../../app/dashboard-preferences.js";
import { dashboardView } from "../../app/dashboard-view-state.js";
import {
  collectRunningAgents,
  formatRunningAgentElapsed,
  runningAgentElapsedMs,
  type RunningAgentRow,
} from "../../app/selectors.js";
import type { WorkspaceState } from "../../../electron/shared/types/state.js";
import DashboardList, { type DashboardRow } from "./DashboardList.vue";
import DashboardUsage from "./DashboardUsage.vue";

const STALE_AFTER_MS = 14 * 24 * 60 * 60_000;
const HALTED_STATES: ReadonlySet<string> = new Set(["paused", "stopped", "failed", "awaiting-user"]);
const CHECK_CHIPS = {
  failed: { text: "CI failed", tone: "danger" },
  pending: { text: "CI running", tone: undefined },
  passed: { text: "CI passed", tone: undefined },
} as const;

const emit = defineEmits<{ "open-sidebar": [] }>();
const store = useAppStore();
const notifications = useNotificationStore();
const { attentionSessions, reviewSessions, pendingSessions } = useNotificationInbox();
const { workspaceCards, workspaceStatusCues } = useWorkspaceCards();
const unmerged = useUnmergedWorktrees(() => preferences.unmerged);
const inboxCount = computed(() => pendingSessions.value.length);
const showUsage = computed(() => preferences.usage && typeof store.getApi()?.readAgentUsage === "function");
const now = ref(Date.now());
const age = (ms: number) => (ms ? formatRelativeAge(new Date(ms).toISOString(), now.value) : "");

function alertRow(session: NotificationInboxSession): DashboardRow {
  const event = session.events[0];
  const title =
    event?.kind === "question"
      ? questionNotificationTitle(event.title, event.body)
      : completedResultLabel(event, session.category, session.meta) || event?.title;
  const context = [session.workspaceName, session.tabName].filter(Boolean).join(" · ");
  const heading = context || title || "Alert";
  const detail = context ? title || event?.body : event?.body;
  return {
    id: session.id,
    title: heading,
    detail,
    tooltip: [heading, detail].filter(Boolean).join(" · "),
    age: formatRelativeAge(session.latestAt, now.value),
    // The dock opens beside the dashboard; answering or jumping from there is what leaves it.
    open: () => notifications.openPanelOnSession(session.id),
  };
}
const attention = computed(() => attentionSessions.value.map(alertRow));
const review = computed(() => reviewSessions.value.map(alertRow));

const profileWorkspaces = computed(() =>
  (store.filteredWorkspaces as WorkspaceState[]).filter((ws) => ws.kind !== "group"),
);
type LiveTask = { state?: string; currentRound?: number; maxRounds?: number };
const liveTasks = computed(() => (store.payload?.taskRunner || {}) as Record<string, LiveTask | undefined>);

function taskProgress(workspace: WorkspaceState | undefined, state: string): string {
  if (!workspace?.task) return state.replaceAll("-", " ");
  const live = liveTasks.value[workspace.id];
  const round = live?.currentRound ?? workspace.task.currentRound;
  const max = live?.maxRounds ?? workspace.task.maxRounds;
  return [state.replaceAll("-", " "), round ? `R${round}/${max ?? 10}` : ""].filter(Boolean).join(" · ");
}

const agents = computed(() =>
  collectRunningAgents({
    workspaces: profileWorkspaces.value,
    taskRunnerSnapshot: liveTasks.value,
    sessionActivities: store.payload?.attention?.sessions,
    workspaceGrid: store.workspaceGrid,
  }),
);

async function openTab(workspaceId: string, viewId: string): Promise<void> {
  const opened = await notifications.runWithToast("Open workspace failed", () =>
    store.activateWorkspaceInGrid(workspaceId),
  );
  if (opened && viewId && store.myActiveWorkspaceId === workspaceId) {
    await notifications.runWithToast("Open agent failed", () => store.activateView(viewId));
  }
}
function openWorkspace(workspaceId: string): void {
  void notifications.runWithToast("Open workspace failed", () =>
    notifications.visitWorkspace(workspaceId, store.activateWorkspaceInGrid),
  );
}

function agentRow(row: RunningAgentRow): DashboardRow {
  const workspace = profileWorkspaces.value.find((ws) => ws.id === row.hostWorkspaceId);
  const detail = row.source === "task" ? `${row.label} · ${taskProgress(workspace, row.state)}` : row.label;
  return {
    id: row.key,
    title: row.workspaceName,
    detail,
    tooltip: `${row.workspaceName} · ${detail}`,
    cue: workspaceStatusCues.value.get(row.hostWorkspaceId) ?? null,
    age: row.startedAtMs ? formatRunningAgentElapsed(runningAgentElapsedMs(row, now.value)) : "",
    ageTitle: "Running time",
    open: () => void openTab(row.hostWorkspaceId, row.viewId),
  };
}
const tasks = computed(() => agents.value.filter((row) => row.source === "task").map(agentRow));
const terminals = computed(() => agents.value.filter((row) => row.source === "session").map(agentRow));

/** Task timestamps arrive as epoch numbers behind a string type. */
const toMs = (value: unknown) => Number(value) || Date.parse(String(value || "")) || 0;
const halted = computed(() =>
  profileWorkspaces.value
    .flatMap((ws) => {
      const state = String(liveTasks.value[ws.id]?.state || ws.task?.state || "");
      if (!ws.task || !HALTED_STATES.has(state)) return [];
      const task = ws.task as { finishedAt?: unknown; pausedAt?: unknown; startedAt?: unknown };
      const at = toMs(task.finishedAt) || toMs(task.pausedAt) || toMs(task.startedAt) || toMs(ws.lastWorkedAt);
      return [{ ws, state, at }];
    })
    .sort((a, b) => b.at - a.at)
    .map(({ ws, state, at }): DashboardRow => {
      const detail = taskProgress(ws, state);
      return {
        id: ws.id,
        title: ws.name,
        detail,
        tooltip: `${ws.name} · ${detail}`,
        cue: workspaceStatusCues.value.get(ws.id) ?? null,
        age: age(at),
        open: () => openWorkspace(ws.id),
      };
    }),
);

const cards = computed(() => new Map(workspaceCards.value.map((card) => [card.id, card])));

const unmergedRows = computed((): DashboardRow[] =>
  (unmerged.result.value?.rows ?? []).map((row) => {
    const workspace = profileWorkspaces.value.find((ws) => ws.id === row.workspaceId);
    const owner = profileWorkspaces.value.find((ws) => ws.id === row.ownerWorkspaceId);
    const card = cards.value.get(row.workspaceId);
    const title = workspace?.name || row.branch;
    const chips: NonNullable<DashboardRow["chips"]> = [];
    if (row.commits)
      chips.push({ text: `${row.commits} ${row.commits === 1 ? "commit" : "commits"} not in ${row.baseBranch}` });
    if (row.dirtyCount) chips.push({ text: `${row.dirtyCount} uncommitted`, tone: "warning" });
    const link = card?.githubPullRequestLink;
    if (card?.checksState === "failed" || link?.checks?.failed) chips.push({ ...CHECK_CHIPS.failed });
    if (card?.prStatus === "active" || link?.state === "open") chips.push({ text: "PR open" });
    const detail = [title !== row.branch ? row.branch : "", title !== row.repository ? row.repository : ""]
      .filter(Boolean)
      .join(" · ");
    return {
      id: row.id,
      title,
      detail,
      chips,
      tooltip: workspace
        ? [title, detail].filter(Boolean).join(" · ")
        : `No workspace, opens ${owner?.name ?? "its repository"}`,
      cue: workspaceStatusCues.value.get(row.workspaceId) ?? null,
      age: age(row.lastActivityMs ?? 0),
      ageTitle: row.lastActivityMs ? `Last activity ${new Date(row.lastActivityMs).toLocaleString()}` : undefined,
      stale: !!row.lastActivityMs && now.value - row.lastActivityMs >= STALE_AFTER_MS,
      open: () => openWorkspace(row.workspaceId || row.ownerWorkspaceId),
    };
  }),
);
const unmergedChecked = computed(() => !unmerged.unavailable.value && unmerged.result.value?.checkedAt != null);
const unmergedCount = computed(() => (unmergedChecked.value ? unmergedRows.value.length : "–"));
const unmergedEmpty = computed(() => {
  if (unmerged.unavailable.value || unmerged.failed.value) return "";
  if (!unmergedChecked.value) return "Checking worktrees…";
  return unmerged.result.value?.failed ? "" : "Everything is merged.";
});

const recent = computed((): DashboardRow[] =>
  profileWorkspaces.value
    .map((ws) => ({ ws, at: toMs(ws.lastWorkedAt) }))
    .filter((entry) => entry.at)
    .sort((a, b) => b.at - a.at)
    .slice(0, 4)
    .map(({ ws, at }) => {
      const card = cards.value.get(ws.id);
      const detail = String(card?.summary || "");
      const checks = card?.checksState as keyof typeof CHECK_CHIPS | null | undefined;
      return {
        id: ws.id,
        title: ws.name,
        detail,
        chips: checks ? [{ ...CHECK_CHIPS[checks] }] : [],
        tooltip: [ws.name, detail].filter(Boolean).join(" · "),
        cue: workspaceStatusCues.value.get(ws.id) ?? null,
        age: age(at),
        ageTitle: `Last worked ${new Date(at).toLocaleString()}`,
        open: () => openWorkspace(ws.id),
      };
    }),
);

const tiles = computed(() =>
  [
    { section: "needs", label: "Needs you", icon: CircleAlert, value: attention.value.length, shown: true },
    { section: "review", label: "To review", icon: ListChecks, value: review.value.length, shown: preferences.review },
    {
      section: "running",
      label: "Running",
      icon: Bot,
      value: tasks.value.length + terminals.value.length,
      shown: preferences.running,
    },
    {
      section: "unmerged",
      label: "Unmerged",
      icon: GitBranch,
      value: unmergedChecked.value ? unmergedRows.value.length : null,
      unknown: unmerged.unavailable.value ? "unavailable on this host" : "not checked yet",
      busy: !unmergedChecked.value && unmerged.busy.value,
      shown: preferences.unmerged,
    },
  ].filter((tile) => tile.shown),
);

function customize(): void {
  dashboardView.revealSettings = true;
  store.openSettingsDialog({ initialTab: "general" });
}
function openUsage(): void {
  notifications.openPanelOnTab("usage");
  notifications.requestFocus();
}

const page = ref<HTMLElement>();
const inner = ref<HTMLElement>();
const top = ref<HTMLElement>();

// Usage and worktree rows can arrive after the page, so the saved position is re-applied for a moment.
let restoring = false;
let restoreTimer: ReturnType<typeof setTimeout> | undefined;
let observer: ResizeObserver | undefined;
let applied = 0;
function applyScroll(): void {
  const el = page.value;
  if (!restoring || !el) return;
  // A position we did not set is the user's own scroll, even before its event arrives.
  if (el.scrollTop !== applied) {
    restoring = false;
    return;
  }
  el.scrollTop = dashboardView.scrollTop;
  applied = el.scrollTop;
}
function restoreScroll(): void {
  restoring = true;
  clearTimeout(restoreTimer);
  restoreTimer = setTimeout(() => (restoring = false), 2_000);
  applied = page.value?.scrollTop ?? 0;
  applyScroll();
}
function rememberScroll(): void {
  const el = page.value;
  // A page hidden behind Settings reports no size and no position.
  if (!el?.clientHeight) return;
  // While rows are still missing the browser clamps to the bottom; that is not where the user was.
  const clamped =
    restoring && el.scrollTop < dashboardView.scrollTop && el.scrollTop >= el.scrollHeight - el.clientHeight - 1;
  if (!clamped) dashboardView.scrollTop = el.scrollTop;
}
watch(
  () => store.dialogLayers.some((layer) => layer.name === "SettingsDialog"),
  async (open) => {
    if (open) return;
    await nextTick();
    restoreScroll();
  },
);

function reveal(section: string): void {
  restoring = false;
  const target = page.value?.querySelector<HTMLElement>(`[data-section="${section}"]`);
  if (!target || !page.value) return;
  const pinned = top.value && getComputedStyle(top.value).position === "sticky" ? top.value.offsetHeight : 0;
  const offset = target.getBoundingClientRect().top - page.value.getBoundingClientRect().top - pinned;
  target.focus({ preventScroll: true });
  page.value.scrollTo?.({
    top: page.value.scrollTop + offset,
    behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
  });
}

const refreshClock = () => {
  now.value = Date.now();
};
let clock: ReturnType<typeof setInterval>;
onMounted(() => {
  // Focus leaves the hidden terminal, so typing cannot reach it.
  page.value?.focus({ preventScroll: true });
  restoreScroll();
  if (typeof ResizeObserver !== "undefined" && inner.value) {
    observer = new ResizeObserver(applyScroll);
    observer.observe(inner.value);
  }
  clock = setInterval(refreshClock, 30_000);
  document.addEventListener("visibilitychange", refreshClock);
});
onBeforeUnmount(() => {
  observer?.disconnect();
  clearTimeout(restoreTimer);
  clearInterval(clock);
  document.removeEventListener("visibilitychange", refreshClock);
});
</script>

<style scoped>
.dashboard {
  container: dashboard / inline-size;
  min-width: 0;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  background: var(--surface-pane);
  color: var(--text);
  font-size: 14px;
  font-variant-numeric: tabular-nums;
}
.dashboard:focus {
  outline: none;
}
.dashboard__inner {
  --pad: clamp(12px, 3cqi, 40px);
  padding: 0 max(var(--pad), env(safe-area-inset-right, 0px)) calc(var(--pad) + env(safe-area-inset-bottom, 0px))
    max(var(--pad), env(safe-area-inset-left, 0px));
}
.dashboard__top,
.board {
  width: 100%;
  max-width: 1100px;
  margin-inline: auto;
}
.dashboard__top {
  position: sticky;
  top: 0;
  z-index: 2;
  padding-block: env(safe-area-inset-top, 0px) 10px;
  background: var(--surface-pane);
}
.dashboard :deep(button) {
  border: 0;
  border-radius: 0;
  background: none;
  font-family: inherit;
  color: inherit;
  cursor: pointer;
  -webkit-app-region: no-drag;
}
.dashboard :deep(button:disabled) {
  cursor: default;
  opacity: 0.6;
}
.dashboard :deep(button:focus-visible),
.dashboard :deep(.dashboard-section:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
@media (hover: hover) {
  .dashboard :deep(button:hover:not(:disabled)) {
    background: rgba(var(--tint), 0.055);
  }
}
header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-block: 10px;
  -webkit-app-region: drag;
}
header .mobile-hamburger {
  margin: 0;
}
.identity {
  min-width: 0;
  flex: 1;
}
h1 {
  margin: 0;
  font-size: clamp(22px, 3vw, 30px);
  font-weight: 700;
  line-height: 1.2;
}
.identity p {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 10px;
  margin: 2px 0 0;
  font-size: 13px;
  color: var(--muted);
}
.profile {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.profile i {
  display: inline-block;
  width: 8px;
  height: 8px;
  margin-right: 6px;
  border-radius: 50%;
}
.dashboard .customize {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-width: 44px;
  min-height: 36px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: 13px;
  font-weight: 600;
}
.strip {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  border-block: 1px solid var(--border);
}
.dashboard .tile {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  min-width: 0;
  min-height: 64px;
  padding: 8px 2px;
  color: var(--tone);
}
.dashboard .tile + .tile {
  border-left: 1px solid var(--border);
}
.tile[data-tile="needs"] {
  --tone: var(--danger-fg);
}
.tile[data-tile="review"] {
  --tone: var(--success-fg);
}
.tile[data-tile="running"] {
  --tone: var(--accent);
}
.tile[data-tile="unmerged"] {
  --tone: var(--status-paused);
}
.dashboard .tile[data-zero="true"] {
  color: var(--muted);
}
.tile__value {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 24px;
  font-weight: 700;
  line-height: 1.1;
}
.tile__value svg {
  flex: none;
}
.tile__label {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--muted);
}
.board {
  display: flex;
  flex-direction: column;
  gap: 22px;
  padding-top: 8px;
}
/* One column: both halves dissolve into one list in a fixed order. */
.column {
  display: contents;
}
.needs {
  order: 1;
}
.review {
  order: 2;
}
.running {
  order: 3;
}
.unmerged {
  order: 4;
}
.continue {
  order: 5;
}
.usage {
  order: 6;
}
@container dashboard (min-width: 700px) {
  .board {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    align-items: start;
    column-gap: 32px;
  }
  .column {
    display: flex;
    flex-direction: column;
    gap: 22px;
    min-width: 0;
  }
  .column > * {
    order: 0;
  }
}
.needs {
  --tone: var(--danger-fg);
}
.review {
  --tone: var(--success-fg);
}
.running {
  --tone: var(--accent);
}
.unmerged {
  --tone: var(--status-paused);
}
.usage,
.continue {
  --tone: var(--muted);
}
.dashboard :deep(.dashboard-section) {
  min-width: 0;
}
.dashboard :deep(.dashboard-section h2) {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 40px;
  margin: 0;
  padding: 0 4px;
  border-bottom: 1px solid var(--border);
  font-size: 14px;
  font-weight: 650;
}
.dashboard :deep(.dashboard-section h2 > svg) {
  flex: none;
  color: var(--tone, var(--accent));
}
.dashboard :deep(.empty) {
  margin: 0;
  padding: 12px 4px;
  font-size: 13px;
  color: var(--muted);
}
.dashboard .error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-block: 4px;
}
.dashboard .retry {
  min-width: 64px;
  min-height: 36px;
  border: 1px solid var(--border);
  border-radius: 6px;
}
@media (pointer: coarse) {
  .dashboard .customize,
  .dashboard .retry,
  .dashboard header .mobile-hamburger {
    min-width: 44px;
    min-height: 44px;
    height: auto;
  }
}
@media (max-width: 520px) {
  .customize span,
  .description {
    display: none;
  }
  .tile__value {
    font-size: 21px;
  }
  .tile__label {
    font-size: 11px;
  }
}
@media (max-height: 500px) {
  .dashboard__top {
    position: static;
  }
  .dashboard .tile {
    min-height: 52px;
  }
}
</style>

<style>
/* Electron draws its window buttons over the page: caption buttons top right on Windows and Linux, and on
   macOS the traffic lights reach past a collapsed sidebar. */
body.platform-win32 .dashboard header,
body.platform-linux .dashboard header {
  padding-right: 140px;
}
body.platform-darwin .frame--sidebar-collapsed .dashboard header {
  padding-left: 36px;
}
</style>
