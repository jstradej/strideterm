<template>
  <div
    ref="stripRef"
    class="tab-strip"
    :class="{ 'tab-strip--compact': compact }"
    data-role="tab-strip"
    @dragover="!compact && onTabDragover($event)"
    @dragleave="!compact && dragDrop.onDragleave($event)"
    @drop="!compact && onTabDrop($event)"
    @dragend="!compact && onTabDragend()"
  >
    <button
      v-for="tab in tabModels"
      :key="tab.id"
      type="button"
      class="tab"
      :class="{
        'tab--active': tab.active,
        'tab--grouped': tab.grouped,
        'tab--attention': tab.attention,
        'tab--attention-fresh': tab.attentionFresh,
        [`tab--${tab.tone}`]: true,
      }"
      :data-view-id="tab.id"
      :data-persistent="tab.persistent ? 'true' : 'false'"
      :title="tab.titleTooltip"
      :draggable="!compact && (tab.persistent || tab.jiraSavedView)"
      @click="activateTab(tab.id)"
      @dblclick="!compact && (tab.persistent || tab.jiraSavedView) && $emit('edit-tab', tab.id)"
      @dragenter="onFileHover($event, tab)"
      @dragleave="leaveFileHover"
      @drop="cancelFileHover"
      @dragstart="!compact && onTabDragstart($event, tab)"
      @contextmenu.prevent="
        !compact &&
        $emit('contextmenu-tab', {
          x: $event.clientX,
          y: $event.clientY,
          viewId: tab.id,
          anchor: $event.currentTarget as HTMLElement,
        })
      "
    >
      <span>
        <span v-if="tab.agentIcon" :data-agent-icon="tab.agentIcon" aria-hidden="true" />{{
          tab.titleParts?.primary ?? tab.title
        }}<span v-if="tab.titleParts" class="tab__title-suffix"> ({{ tab.titleParts.suffix }})</span>
      </span>
      <small class="tab__status">
        <span v-if="tab.tmuxLabel" class="tab__tmux" :title="tab.tmuxLabel" :aria-label="tab.tmuxLabel">tmux</span>
        <TabIsolationBadge :isolation="tab.isolation" />
        <span
          v-if="tab.taskBadge && tab.companionWorkspaceId"
          class="tab__status-text tab__task-badge tab__task-badge--linked"
          :title="tab.taskTooltip"
          @click.stop="goToCompanionLoop(tab.companionWorkspaceId)"
          >{{ tab.taskBadge }}</span
        >
        <span v-else-if="tab.taskBadge" class="tab__status-text tab__task-badge" :title="tab.taskTooltip">{{
          tab.taskBadge
        }}</span>
        <span
          v-else-if="tab.type === 'jira'"
          class="tab__status-text"
          :title="tab.refreshing ? tab.refreshTooltip : undefined"
          ><span
            class="tab__spinner"
            :class="{ 'tab__spinner--idle': !tab.refreshing }"
            :aria-hidden="tab.refreshing ? undefined : 'true'"
            :aria-label="tab.refreshing ? (tab.loading ? 'Loading' : 'Refreshing') : undefined"
          />{{ tab.status }}</span
        >
        <span v-else-if="tab.refreshing" class="tab__status-text" :title="tab.refreshTooltip"
          ><span class="tab__spinner" :aria-label="tab.loading ? 'Loading' : 'Refreshing'" />{{ tab.status }}</span
        >
        <span v-else class="tab__status-text">{{ tab.status }}</span>
      </small>
      <span v-if="tab.attention" class="tab__attention" :title="tab.attentionTooltip">🔔</span>
      <TabNoteMarker v-if="tab.notes" :notes="tab.notes" @edit="store.openTabNotesDialog(tab.id)" />
      <span
        v-if="!compact"
        class="tab__menu"
        title="Open the actions available for this tab, such as rename, refresh, move, split, or close."
        @click.stop="onMenuClick($event, tab.id)"
        >☰</span
      >
    </button>

    <button
      v-if="compact"
      ref="compactPickerBtnRef"
      type="button"
      class="tab-strip-compact-picker__trigger"
      :title="`Switch tab — current: ${compactPickerLabel}`"
      @click.stop="toggleCompactPicker"
    >
      <span class="tab-strip-compact-picker__label">
        <span v-if="activeTabModel?.agentIcon" :data-agent-icon="activeTabModel.agentIcon" aria-hidden="true" />
        {{ compactPickerLabel }}
      </span>
      <span class="tab-strip-compact-picker__icon" aria-hidden="true">☰</span>
    </button>

    <Teleport v-if="compact" to="body">
      <div v-if="compactPickerOpen" class="tab-strip-compact-picker__backdrop" @click="closeCompactPicker"></div>
      <div v-if="compactPickerOpen" class="tab-strip-compact-picker__dropdown" :style="compactPickerStyle">
        <button
          v-for="tab in tabModels"
          :key="tab.id"
          type="button"
          class="tab-strip-compact-picker__item"
          :class="{
            'tab-strip-compact-picker__item--active': tab.active,
            'tab-strip-compact-picker__item--menu-target': compactContextMenuViewId === tab.id,
          }"
          :title="tab.titleTooltip"
          @click="activateTabFromCompactPicker(tab.id)"
        >
          <span class="tab-strip-compact-picker__item-title">
            <span v-if="tab.agentIcon" :data-agent-icon="tab.agentIcon" aria-hidden="true" />
            {{ tab.titleParts?.primary ?? tab.title
            }}<span v-if="tab.titleParts" class="tab__title-suffix"> ({{ tab.titleParts.suffix }})</span>
            <small v-if="tab.tmuxLabel" :title="tab.tmuxLabel" :aria-label="tab.tmuxLabel">tmux</small>
          </span>
          <small
            v-if="tab.taskBadge && tab.companionWorkspaceId"
            class="tab-strip-compact-picker__item-status tab__task-badge--linked"
            :title="tab.taskTooltip"
            @click.stop="goToCompanionLoop(tab.companionWorkspaceId)"
            >{{ tab.taskBadge }}</small
          >
          <small v-else-if="tab.taskBadge" class="tab-strip-compact-picker__item-status">{{ tab.taskBadge }}</small>
          <small
            v-else
            :class="['tab-strip-compact-picker__item-status', `tab-strip-compact-picker__item-status--${tab.tone}`]"
            >{{ tab.status }}</small
          >
          <TabNoteMarker v-if="tab.notes" :notes="tab.notes" picker @edit="store.openTabNotesDialog(tab.id)" />
          <span
            class="tab-strip-compact-picker__item-menu"
            title="Open the actions available for this tab."
            @click.stop="openCompactTabMenu($event, tab.id)"
            >☰</span
          >
        </button>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { PATHS_MIME } from "../../lib/terminal-path-drop.js";
import { computed, ref, nextTick, watch, onBeforeUnmount } from "vue";
import { useAppStore } from "../../stores/app.js";
import { useTerminalStore } from "../../stores/terminal.js";
import { needsNotificationReview, useNotificationStore } from "../../stores/notifications.js";
import { useNotificationInbox } from "../../composables/useNotificationInbox.js";
import { useGitUiStore } from "../../stores/git-ui.js";
import { useTabDragDrop } from "../../composables/useDragDrop.js";
import { isFreshAlert, isGitViewId, tabAttentionTitle } from "../../app/helpers.js";
import { hostedPanelIds, tabSessionId, type TabIsolation } from "../../app/selectors.js";
import { joinTabTitle, type TabTitleParts } from "../../../electron/shared/agent-topic.js";
import { tabAgent } from "../../app/tab-templates.js";
import TabIsolationBadge from "./TabIsolationBadge.vue";
import TabNoteMarker from "./TabNoteMarker.vue";
import type { PanelLaunch } from "../../../electron/shared/types/state.js";
import {
  companionPrimaryHostedPanelIds,
  resolveCompanionPrimaryBinding,
} from "../../../electron/shared/companion-primary.js";

interface TaskRunnerState {
  workerPanelId?: string;
  judgePanelId?: string;
  state?: string;
  currentRound?: number;
  maxRounds?: number;
  mode?: string;
  workerWorkspaceId?: string;
  companionRole?: string;
}

// Short badge labels for a companion loop attached to a tab in a DIFFERENT
// (source) workspace — plan §3.5/§9.1 "role-aware badge (Review R2, Plan R2,
// Consult R2, Critique R2)".
const COMPANION_BADGE_LABELS: Record<string, string> = {
  reviewer: "Review",
  planner: "Plan",
  consultant: "Consult",
  critic: "Critique",
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

interface TabStripTabModel {
  id: string;
  title: string;
  titleParts?: TabTitleParts;
  agentIcon?: string;
  status: string;
  sessionId?: string;
  tone?: string;
  active?: boolean;
  grouped?: boolean;
  persistent?: boolean;
  closable?: boolean;
  loading?: boolean;
  refreshing?: boolean;
  refreshTooltip?: string;
  borrowed?: boolean;
  attention?: boolean;
  attentionFresh?: boolean;
  attentionTooltip?: string;
  taskBadge?: string;
  taskTooltip?: string;
  companionWorkspaceId?: string;
  companionRoleLabel?: string;
  notes?: string;
  titleTooltip?: string;
  type?: string;
  jiraViewId?: string;
  jiraSavedView?: boolean;
  isolation?: TabIsolation;
  tmuxLabel?: string;
}

function describeTmuxLaunch(launch?: PanelLaunch): string {
  const target = launch?.kind === "ssh" ? launch.tmux : undefined;
  return target ? `tmux session: ${target.name} · ${target.readOnly ? "Read-only" : "Interactive"} on connect` : "";
}

const props = withDefaults(
  defineProps<{
    compact?: boolean;
    workspaceId?: string;
  }>(),
  { compact: false, workspaceId: undefined },
);

const store = useAppStore();
const termStore = useTerminalStore();
const notifications = useNotificationStore();
const { pendingByWorkspace } = useNotificationInbox();
const gitUiStore = useGitUiStore();

function isGitTabRefreshing(viewId: string): boolean {
  if (!isGitViewId(viewId)) return false;
  const workspaceId = viewId.slice("git:".length);
  const busyAction = String(gitUiStore.get(workspaceId).busyAction || "");
  return store.isGitActivationRefreshing(workspaceId) || busyAction === "refresh" || busyAction.startsWith("refresh:");
}
const stripRef = ref<HTMLElement | null>(null);
const compactPickerBtnRef = ref<HTMLButtonElement | null>(null);
const compactPickerOpen = ref(false);
const compactContextMenuViewId = ref<string | null>(null);
const compactPickerAnchor = ref<{
  left: number;
  right: number;
  bottom: number;
  width: number;
} | null>(null);
const dragDrop = useTabDragDrop(stripRef);
const jiraDraggingTabId = ref("");

// In compact mode for a non-active workspace, derive minimal tab models from persisted panels.
//
// Tab IDs MUST be the full `${wsId}:${panelId}` session-id form, not the bare
// panelId. The id is the value passed to `store.activateView(...)` on click,
// and activateView routes it to backend `activateSession`, which calls
// parseSessionId — that helper requires the workspace prefix. A bare panelId
// is rejected, the backend returns the unchanged payload, and the cell's
// pane never switches. (Also makes the `active` flag work at all: the
// persisted `wsEntry.activeViewId` is itself the full session-id form, so
// comparing it against the bare panelId always returned false.)
const compactTabModels = computed(() => {
  if (!props.compact || !props.workspaceId) return null;
  const wsId = props.workspaceId;
  const activeWsId = store.myActiveWorkspaceId;
  // If this cell is the active workspace, the normal tabModels computation handles it.
  if (wsId === activeWsId) return null;
  const workspaces = (store.payload as AnyApi)?.appState?.workspaces || [];
  const taskRunner = (store.payload as AnyApi)?.taskRunner || null;
  const wsEntry = workspaces.find((w: AnyApi) => w.id === wsId);
  if (!wsEntry) return [];
  const activeViewId = wsEntry.activeViewId || null;
  const panels: AnyApi[] = wsEntry.panels || [];
  // Same Companion Primary projection as the main strip — without it a grid
  // cell would keep showing the source tab that has moved, and would omit the
  // borrowed Primary from the cell it moved into.
  const hostedElsewhere = companionPrimaryHostedPanelIds(workspaces, taskRunner, wsId);
  const commanderHosted = hostedPanelIds(panels);
  const models = panels
    .filter((p: AnyApi) => !hostedElsewhere.has(p.id) && !commanderHosted.has(p.id))
    .sort((a: AnyApi, b: AnyApi) =>
      wsEntry.kind === "automation"
        ? Number(b.command === "__automation-dashboard__") - Number(a.command === "__automation-dashboard__")
        : 0,
    )
    .map((p: AnyApi) => {
      const automationDashboard = p.command === "__automation-dashboard__";
      const viewId = automationDashboard ? `automation-dashboard:${p.id}` : `${wsId}:${p.id}`;
      const tmuxLabel = describeTmuxLaunch(p.launch);
      const signal = store.payload?.attention?.sessions?.[viewId];
      const titleParts = signal?.tabTitle;
      const title = titleParts ? joinTabTitle(titleParts) : p.title || p.id;
      return {
        id: viewId,
        sessionId: automationDashboard ? undefined : viewId,
        type: automationDashboard ? "automation-dashboard" : "terminal",
        title,
        ...tabAgent(wsEntry, p, title, signal?.topicAgent, store.payload?.appState?.tabTemplates),
        ...(titleParts && { titleParts }),
        status: "",
        tone: "idle",
        loading: false,
        refreshing: false,
        refreshTooltip: "",
        active: viewId === activeViewId,
        grouped: false,
        persistent: true,
        closable: !automationDashboard,
        borrowed: false,
        attention: false,
        attentionFresh: false,
        attentionTooltip: "",
        taskBadge: "",
        taskTooltip: "",
        companionWorkspaceId: "",
        companionRoleLabel: "",
        notes: (p.notes as string) || "",
        tmuxLabel,
        titleTooltip: titleParts
          ? `${joinTabTitle(titleParts)}${tmuxLabel ? `\n${tmuxLabel}` : ""}`
          : tmuxLabel || p.title || p.id,
      };
    });

  const binding = resolveCompanionPrimaryBinding(workspaces, taskRunner, wsId);
  if (binding) {
    models.splice(panels[0]?.command === "__task-dashboard__" ? 1 : 0, 0, {
      id: binding.viewId,
      sessionId: binding.sourceSessionId,
      type: "terminal",
      title: "Primary",
      status: "",
      tone: "idle",
      loading: false,
      refreshing: false,
      refreshTooltip: "",
      active: binding.viewId === activeViewId,
      grouped: false,
      persistent: false,
      closable: false,
      borrowed: true,
      attention: false,
      attentionFresh: false,
      attentionTooltip: "",
      taskBadge: "",
      taskTooltip: "",
      companionWorkspaceId: "",
      companionRoleLabel: "",
      notes: "",
      titleTooltip: `Primary conversation — ${binding.sourcePanelTitle} in ${binding.sourceWorkspaceName}.`,
      tmuxLabel: "",
    });
  }
  return models;
});

const tabModels = computed<TabStripTabModel[]>(() => {
  if (compactTabModels.value !== null) return compactTabModels.value;

  const tabs = store.workspaceTabs;
  const activeViewId = store.activeViewId;
  const splitGroup = store.splitGroup;
  const splitVisible = store.visibleTabs.length > 1;

  const workspace = store.activeWorkspace;
  const taskState = store.payload?.taskRunner?.[workspace?.id] as TaskRunnerState | undefined;

  return tabs.map((tab) => {
    // Attention stays owned by the SOURCE session even when the tab is drawn
    // in another workspace — look it up by owner workspace + real session id.
    const sessionId = tabSessionId(tab);
    const ownerId = tab.ownerWorkspaceId || workspace?.id || "";
    const pending = pendingByWorkspace.value.get(ownerId)?.find((session) => session.viewId === sessionId);
    const hasResult = pending && needsNotificationReview(pending);
    const exitCode = pending?.meta?.exitCode;
    const tabAttention = pending ? { kind: pending.events[0]?.kind, at: pending.latestAt, title: tab.title } : null;
    const attentionTooltip = hasResult
      ? `${tab.title} has a result ready to review${Number.isInteger(exitCode) ? ` (exit ${exitCode})` : ""}.`
      : tabAttentionTitle(tabAttention);

    // Task runner badge for worker/judge panels
    let taskBadge = "";
    let taskTooltip = "";
    if (taskState && workspace?.task && !tab.borrowed) {
      const panelId = tab.id.includes(":") ? tab.id.split(":").pop() : tab.id;
      if (panelId === taskState.workerPanelId || panelId === taskState.judgePanelId) {
        const role = panelId === taskState.workerPanelId ? "Worker" : "Judge";
        const s = taskState.state;
        if (s === "running") taskBadge = `R${taskState.currentRound}`;
        else if (s === "evaluating") taskBadge = "...";
        else if (s === "judge-evaluating")
          taskBadge = panelId === taskState.judgePanelId ? "..." : `R${taskState.currentRound}`;
        else if (s === "refreshing") taskBadge = "\u21BB";
        else if (s === "completed") taskBadge = "\u2713";
        else if (s === "failed") taskBadge = "\u2717";
        else if (s === "paused") taskBadge = "||";
        taskTooltip = `${role} \u2014 ${s} (round ${taskState.currentRound}/${taskState.maxRounds})`;
      }
    }

    // Companion loop attached to THIS tab from a different (task) workspace:
    // the source Primary tab gets a small linked badge so it's obvious the
    // tab is being driven by an attached Reviewer/Planner/Consultant/Critic
    // loop elsewhere (plan section 3.5/9.1).
    let companionWorkspaceId = "";
    let companionRoleLabel = "";
    // A borrowed Primary is ALREADY inside its companion task workspace — the
    // "back to the loop" badge would point at the workspace it is drawn in.
    if (!taskBadge && workspace && !tab.borrowed) {
      const panelId = tab.id.includes(":") ? tab.id.split(":").pop() : tab.id;
      const allWorkspaces = store.payload?.appState?.workspaces || [];
      const companionWs = allWorkspaces.find(
        (w) =>
          w.kind === "task" &&
          w.task?.mode === "attached" &&
          w.task.workerWorkspaceId === workspace.id &&
          w.task.workerPanelId === panelId,
      );
      if (companionWs) {
        const companionState = store.payload?.taskRunner?.[companionWs.id] as TaskRunnerState | undefined;
        const s = companionState?.state || companionWs.task?.state || "idle";
        const round = companionState?.currentRound ?? companionWs.task?.currentRound ?? 0;
        const roleLabel = COMPANION_BADGE_LABELS[companionWs.task?.companionRole || "reviewer"];
        if (s === "awaiting-user") taskBadge = "Waiting for you";
        else if (s === "capturing-context") taskBadge = "Capturing\u2026";
        else if (s === "brief-ready") taskBadge = "Brief ready";
        else if (s === "completed") taskBadge = `${roleLabel} \u2713`;
        else if (s === "failed") taskBadge = `${roleLabel} \u2717`;
        else if (s === "paused") taskBadge = `${roleLabel} ||`;
        else taskBadge = `${roleLabel} R${round}`;
        taskTooltip = `Back to ${roleLabel} loop \u2014 ${s}`;
        // Mobile has no automatic split, so this badge doubles as the only
        // return path back to the loop besides browser Back (plan \u00a79.1).
        companionWorkspaceId = companionWs.id;
        companionRoleLabel = roleLabel;
      }
    }

    // When the tab has an attention alert, the bell already conveys
    // "agent needs input". Keeping the activity chip visible ("running")
    // contradicts that — suppress the chip so the bell speaks alone.
    const suppressStatus = !!tabAttention && !hasResult;
    const jiraViewId = String((tab as AnyApi).jiraViewId || "");
    const panel = (store.getPanelByViewId(tab.id) as { panel?: { notes?: string; launch?: PanelLaunch } } | undefined)
      ?.panel;
    const tmuxLabel = describeTmuxLaunch(panel?.launch);
    const hint =
      taskTooltip ||
      attentionTooltip ||
      tmuxLabel ||
      tab.tooltip ||
      (tab.persistent || (tab.type === "jira" && workspace?.kind === "jira" && jiraViewId !== "issues")
        ? "Double click to edit. Drag to reorder."
        : `${tab.title}${tab.status ? `\n${tab.status}` : ""}`);
    return {
      id: tab.id,
      sessionId,
      type: tab.type,
      title: tab.title,
      agentIcon: tab.agentIcon,
      titleParts: tab.titleParts,
      status: suppressStatus ? "" : tab.status,
      tone: suppressStatus ? "idle" : tab.tone,
      loading: !!tab.loading,
      refreshing: !!tab.loading || !!tab.revalidating || isGitTabRefreshing(tab.id),
      refreshTooltip: tab.loading
        ? "Loading…"
        : tab.revalidating
          ? "Showing last known Git data while this checkout is revalidated."
          : "Refreshing…",
      active: tab.id === activeViewId,
      grouped: splitVisible && tab.id !== activeViewId && (splitGroup?.viewIds.includes(tab.id) || false),
      persistent: !!tab.persistent,
      jiraViewId,
      isolation: tab.isolation,
      jiraSavedView: tab.type === "jira" && workspace?.kind === "jira" && !!jiraViewId && jiraViewId !== "issues",
      closable: tab.closable !== false,
      borrowed: !!tab.borrowed,
      attention: !!tabAttention,
      attentionFresh: isFreshAlert(tabAttention),
      attentionTooltip,
      taskBadge,
      taskTooltip,
      companionWorkspaceId,
      companionRoleLabel,
      // Free-text scratchpad from the tab's context menu. Surfaced as a notes icon
      // marker so a workspace full of tabs shows which ones carry a note
      // without opening each one.
      notes: panel?.notes || "",
      tmuxLabel,
      // The strip cuts a long name, so the full one leads the tooltip.
      titleTooltip: tab.titleParts && tab.persistent ? `${tab.title}\n${hint}` : hint,
    };
  });
});

const activeTabModel = computed(() => tabModels.value.find((tab) => tab.active) || tabModels.value[0] || null);
const compactPickerLabel = computed(() => activeTabModel.value?.title || "Tabs");
const compactPickerStyle = computed(() => {
  const anchor = compactPickerAnchor.value;
  if (!anchor) return {};
  const viewportWidth = typeof window === "undefined" ? 320 : window.innerWidth;
  const viewportHeight = typeof window === "undefined" ? 480 : window.innerHeight;
  const width = Math.min(Math.max(anchor.width, 180), Math.max(180, viewportWidth - 8));
  const left = Math.min(Math.max(4, anchor.right - width), Math.max(4, viewportWidth - width - 4));
  const top = Math.min(anchor.bottom + 4, Math.max(4, viewportHeight - 8));
  return {
    left: `${left}px`,
    top: `${top}px`,
    width: `${width}px`,
    maxHeight: `${Math.max(120, viewportHeight - top - 8)}px`,
  };
});

const emit = defineEmits<{
  (e: "edit-tab", viewId: string): void;
  (e: "contextmenu-tab", payload: { x: number; y: number; viewId: string; anchor: HTMLElement }): void;
  (e: "menu-tab", payload: { x: number; y: number; viewId: string; anchor: HTMLElement }): void;
}>();

watch(
  () => store.contextMenu?.viewId || "",
  (viewId) => {
    if (!compactContextMenuViewId.value) return;
    if (viewId === compactContextMenuViewId.value) return;
    compactContextMenuViewId.value = null;
    compactPickerOpen.value = false;
  },
);

function onMenuClick(event: MouseEvent, viewId: string): void {
  const btn = (event.currentTarget || event.target) as Element;
  const rect = btn.getBoundingClientRect();
  emit("menu-tab", { x: rect.left, y: rect.bottom + 4, viewId, anchor: btn as HTMLElement });
}

// Hover opens a terminal, but only a drop in its actual input area inserts paths.
let hoverTimer: ReturnType<typeof setTimeout> | undefined;
function cancelFileHover() {
  clearTimeout(hoverTimer);
  hoverTimer = undefined;
}
function leaveFileHover(event: DragEvent) {
  if (event.relatedTarget instanceof Node && (event.currentTarget as HTMLElement).contains(event.relatedTarget)) return;
  cancelFileHover();
}
function onFileHover(event: DragEvent, tab: (typeof tabModels.value)[number]) {
  if (hoverTimer || tab.active || !tab.sessionId || !event.dataTransfer?.types.includes(PATHS_MIME)) return;
  hoverTimer = setTimeout(() => {
    cancelFileHover();
    if (tabModels.value.some((item) => item.id === tab.id && !item.active)) activateTab(tab.id);
  }, 350);
}
onBeforeUnmount(cancelFileHover);

function onTabDragstart(event: DragEvent, tab: (typeof tabModels.value)[number]): void {
  if (tab.jiraSavedView) {
    const element = (event.target as Element | null)?.closest<HTMLElement>(".tab");
    if (!element || !event.dataTransfer) return;
    jiraDraggingTabId.value = tab.id;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", tab.id);
    requestAnimationFrame(() => element.classList.add("tab--dragging"));
    return;
  }
  dragDrop.onDragstart(event);
}

function onTabDragover(event: DragEvent): void {
  if (!jiraDraggingTabId.value) {
    dragDrop.onDragover(event);
    return;
  }

  event.preventDefault();
  const target = (event.target as Element | null)?.closest<HTMLElement>(".tab");
  const targetModel = target ? tabModels.value.find((tab) => tab.id === target.dataset.viewId) : null;
  const acceptsJiraDrop = !target || targetModel?.type === "jira";
  if (event.dataTransfer) event.dataTransfer.dropEffect = acceptsJiraDrop ? "move" : "none";

  stripRef.value
    ?.querySelectorAll(".tab--drag-before, .tab--drag-after")
    .forEach((element) => element.classList.remove("tab--drag-before", "tab--drag-after"));
  if (!acceptsJiraDrop) return;

  if (target && !target.classList.contains("tab--dragging")) {
    const rect = target.getBoundingClientRect();
    target.classList.add(event.clientX < rect.left + rect.width / 2 ? "tab--drag-before" : "tab--drag-after");
    return;
  }

  const tabs = Array.from(stripRef.value?.querySelectorAll<HTMLElement>(".tab:not(.tab--dragging)") || []);
  if (tabs.length) tabs[tabs.length - 1].classList.add("tab--drag-after");
}

async function onTabDrop(event: DragEvent): Promise<void> {
  if (!jiraDraggingTabId.value) {
    await dragDrop.onDrop(event);
    return;
  }
  event.preventDefault();
  const draggedTabId = jiraDraggingTabId.value;
  jiraDraggingTabId.value = "";
  const tabs = tabModels.value.filter((tab) => tab.jiraSavedView);
  const orderedIds = tabs.map((tab) => tab.jiraViewId).filter((id): id is string => !!id);
  const sourceIndex = orderedIds.indexOf(jiraViewIdFromTabId(draggedTabId));
  if (sourceIndex < 0) return;
  const target = (event.target as Element | null)?.closest<HTMLElement>(".tab");
  const targetAny = target ? tabModels.value.find((tab) => tab.id === target.dataset.viewId) : null;
  let insertionIndex = orderedIds.length;
  if (target && targetAny?.type === "jira") {
    if (targetAny.jiraViewId === "issues") insertionIndex = 0;
    else if (targetAny.jiraSavedView) {
      const targetIndex = orderedIds.indexOf(targetAny.jiraViewId || "");
      const rect = target.getBoundingClientRect();
      insertionIndex = targetIndex + (event.clientX >= rect.left + rect.width / 2 ? 1 : 0);
    }
  }
  const [moved] = orderedIds.splice(sourceIndex, 1);
  if (sourceIndex < insertionIndex) insertionIndex -= 1;
  orderedIds.splice(Math.max(0, Math.min(insertionIndex, orderedIds.length)), 0, moved);
  if (orderedIds.every((id, index) => id === tabs[index]?.jiraViewId)) return;
  try {
    await store.reorderJiraWorkspaceViews(orderedIds);
  } catch (error) {
    notifications.showError("Couldn't reorder Jira views", error);
  }
}

function jiraViewIdFromTabId(tabId: string): string {
  return String(store.workspaceTabs.find((tab) => tab.id === tabId)?.jiraViewId || "");
}

function onTabDragend(): void {
  jiraDraggingTabId.value = "";
  dragDrop.onDragend();
}

async function ensureCompactWorkspaceActive(): Promise<void> {
  if (!props.compact || !props.workspaceId) return;
  const activeWsId = store.myActiveWorkspaceId;
  if (activeWsId !== props.workspaceId) {
    await store.activateWorkspace(props.workspaceId);
  }
}

function activateTab(viewId: string): void {
  void notifications.runWithToast("Switch tab failed", async () => {
    await ensureCompactWorkspaceActive();
    await store.activateView(viewId);
    await nextTick();
    termStore.focusActiveTerminal();
  });
}

// The linked companion badge doubles as the "Back to <Role> loop" action
// (plan §9.1) — mobile has no automatic split, so this is the return path
// besides browser Back. Jumps straight to the companion task workspace
// instead of just activating this tab.
function goToCompanionLoop(workspaceId: string): void {
  void notifications.runWithToast("Couldn't open the companion loop", async () => {
    await store.activateWorkspace(workspaceId);
  });
}

function updateCompactPickerAnchor(): void {
  const rect = compactPickerBtnRef.value?.getBoundingClientRect();
  compactPickerAnchor.value = rect
    ? {
        left: rect.left,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
      }
    : null;
}

function toggleCompactPicker(): void {
  if (compactPickerOpen.value) {
    closeCompactPicker();
    return;
  }
  updateCompactPickerAnchor();
  compactPickerOpen.value = true;
}

function closeCompactPicker(): void {
  if (compactContextMenuViewId.value && store.contextMenu?.viewId === compactContextMenuViewId.value) {
    store.hideContextMenu();
  }
  compactContextMenuViewId.value = null;
  compactPickerOpen.value = false;
}

async function activateTabFromCompactPicker(viewId: string): Promise<void> {
  compactPickerOpen.value = false;
  await ensureCompactWorkspaceActive();
  activateTab(viewId);
}

async function openCompactTabMenu(event: MouseEvent, viewId: string): Promise<void> {
  const btn = (event.currentTarget || event.target) as Element;
  const rect = btn.getBoundingClientRect();
  await ensureCompactWorkspaceActive();
  compactContextMenuViewId.value = viewId;
  store.showContextMenu(rect.left, rect.bottom + 4, viewId, btn as HTMLElement);
}
</script>
