<template>
  <header class="notification-center__header">
    <div class="notification-center__tabs">
      <button
        type="button"
        class="notification-center__tab"
        :class="{ 'notification-center__tab--active': activeTab === 'alerts' }"
        title="Alerts — pending requests, results and activity for this profile."
        @click="activeTab = 'alerts'"
      >
        <span class="notification-center__tab-icon" aria-hidden="true">🔔</span>
        <span class="notification-center__tab-label">Alerts</span>
        <span
          v-if="decisionQueue.length > 0"
          class="notification-center__title-badge"
          :title="`Pending requests and results: ${decisionQueue.length}`"
          >{{ decisionQueue.length > 99 ? "99+" : decisionQueue.length }}</span
        >
      </button>
      <button
        type="button"
        class="notification-center__tab"
        :class="{ 'notification-center__tab--active': activeTab === 'attachments' }"
        title="Attachments — files shared by every tab in the active workspace."
        @click="activeTab = 'attachments'"
      >
        <span class="notification-center__tab-icon" aria-hidden="true"><Paperclip :size="15" /></span>
        <span class="notification-center__tab-label">Attachments</span>
      </button>
      <button
        type="button"
        class="notification-center__tab"
        :class="{ 'notification-center__tab--active': activeTab === 'telegram' }"
        title="Telegram and paired phone connections, including access and session status."
        @click="activeTab = 'telegram'"
      >
        <span class="notification-center__tab-icon" aria-hidden="true"><Smartphone :size="15" /></span>
        <span class="notification-center__tab-label">Connections</span>
      </button>
      <button
        type="button"
        class="notification-center__tab"
        :class="{ 'notification-center__tab--active': activeTab === 'agents' }"
        title="Agents — every agent currently working in this profile, with how long it has been running. Click a row to open it."
        @click="activeTab = 'agents'"
      >
        <span class="notification-center__tab-icon" aria-hidden="true"><Bot :size="15" /></span>
        <span class="notification-center__tab-label">Agents</span>
        <span
          v-if="runningAgents.length > 0"
          class="notification-center__title-badge"
          :title="`${runningAgents.length} agents running`"
          >{{ runningAgents.length }}</span
        >
      </button>
      <button
        type="button"
        class="notification-center__tab"
        :class="{ 'notification-center__tab--active': activeTab === 'automations' }"
        aria-label="Automations"
        :title="automationTabTitle"
        @click="activeTab = 'automations'"
      >
        <span
          class="notification-center__tab-icon notification-center__automation-icon"
          :class="automationIconClass"
          aria-hidden="true"
          ><Cog :size="15"
        /></span>
        <span class="notification-center__tab-label">Automations</span>
        <span
          v-if="appStore.payload?.automations?.paused"
          class="notification-center__title-badge"
          title="All automations are paused"
          aria-label="All automations are paused"
          >Ⅱ</span
        >
        <span
          v-if="automationActivity.unseenCount > 0"
          :key="automationActivity.unseenCount"
          class="notification-center__title-badge notification-center__automation-badge"
          :class="{ 'notification-center__automation-badge--failed': automationActivity.unseenFailedCount > 0 }"
          :aria-label="automationUnseenLabel"
          >{{ automationUnseenBadge }}</span
        >
      </button>
      <button
        v-if="showApprovals"
        type="button"
        class="notification-center__tab"
        :class="{ 'notification-center__tab--active': activeTab === 'approvals' }"
        title="Approvals — the permission prompts strIDEterm answered for you in this profile, newest first. Click a row for the full command."
        @click="activeTab = 'approvals'"
      >
        <span class="notification-center__tab-icon" aria-hidden="true"><ShieldCheck :size="15" /></span>
        <span class="notification-center__tab-label">Approvals</span>
      </button>
      <button
        type="button"
        class="notification-center__tab"
        :class="{ 'notification-center__tab--active': activeTab === 'performance' }"
        :title="performanceTabTitle"
        @click="activeTab = 'performance'"
      >
        <span class="notification-center__tab-icon" aria-hidden="true"><Activity :size="15" /></span>
        <span class="notification-center__tab-label">Performance</span>
      </button>
      <button
        type="button"
        class="notification-center__tab"
        :class="{ 'notification-center__tab--active': activeTab === 'notes' }"
        aria-label="Notes"
        title="Notes — for the active tab, the selected workspace, and notes shared by all workspaces in this profile."
        @click="activeTab = 'notes'"
      >
        <span class="notification-center__tab-icon" aria-hidden="true"><NotebookPen :size="15" /></span>
        <span class="notification-center__tab-label">Notes</span>
      </button>
      <button
        v-if="showUsageTab"
        type="button"
        class="notification-center__tab"
        :class="{ 'notification-center__tab--active': activeTab === 'usage' }"
        aria-label="Usage"
        title="Account limits, usage pace, and time to reset"
        @click="activeTab = 'usage'"
      >
        <span class="notification-center__tab-icon" aria-hidden="true"><Gauge :size="15" /></span>
        <span class="notification-center__tab-label">Usage</span>
      </button>
    </div>
    <!-- Very-narrow fallback: below the icon-tab threshold even the icons
         crowd the action buttons, so the tab bar collapses into this
         dropdown (CSS toggles which of the two is displayed). -->
    <div ref="tabMenuRef" class="notification-center__tabmenu">
      <button
        type="button"
        class="notification-center__tabmenu-toggle"
        :class="{ 'notification-center__tabmenu-toggle--open': tabMenuOpen }"
        :aria-expanded="tabMenuOpen ? 'true' : 'false'"
        aria-haspopup="menu"
        title="Switch section"
        @click="tabMenuOpen = !tabMenuOpen"
      >
        <span class="notification-center__tabmenu-hamburger" aria-hidden="true">☰</span>
        <span class="notification-center__tabmenu-current">{{ activeTabLabel }}</span>
        <span
          v-if="activeTab === 'alerts' && decisionQueue.length > 0"
          class="notification-center__title-badge"
          :title="`Pending requests and results: ${decisionQueue.length}`"
          >{{ decisionQueue.length > 99 ? "99+" : decisionQueue.length }}</span
        >
        <span
          v-else-if="activeTab === 'agents' && runningAgents.length > 0"
          class="notification-center__title-badge"
          :title="`${runningAgents.length} agents running`"
          >{{ runningAgents.length }}</span
        >
        <span v-else-if="activeTab === 'automations'" class="notification-center__automation-extras">
          <span
            v-if="automationLive"
            class="notification-center__automation-icon"
            :class="automationIconClass"
            aria-hidden="true"
            ><Cog :size="15"
          /></span>
          <span
            v-if="appStore.payload?.automations?.paused"
            class="notification-center__title-badge"
            title="All automations are paused"
            >Ⅱ</span
          >
          <span
            v-if="automationActivity.unseenCount > 0"
            class="notification-center__title-badge notification-center__automation-badge"
            :class="{ 'notification-center__automation-badge--failed': automationActivity.unseenFailedCount > 0 }"
            :title="automationUnseenLabel"
            >{{ automationUnseenBadge }}</span
          >
        </span>
      </button>
      <div v-if="tabMenuOpen" class="notification-center__tabmenu-list" role="menu">
        <button
          v-for="t in menuTabs"
          :key="t.id"
          type="button"
          role="menuitem"
          class="notification-center__tabmenu-item"
          :class="{ 'notification-center__tabmenu-item--active': activeTab === t.id }"
          @click="selectTab(t.id)"
        >
          <span class="notification-center__tabmenu-name">
            <span class="notification-center__tabmenu-icon" aria-hidden="true">
              <component :is="t.icon" v-if="t.icon" :size="15" />
              <template v-else>🔔</template>
            </span>
            {{ t.label }}
          </span>
          <span v-if="t.id === 'alerts' && decisionQueue.length > 0" class="notification-center__title-badge">{{
            decisionQueue.length > 99 ? "99+" : decisionQueue.length
          }}</span>
          <span v-else-if="t.id === 'agents' && runningAgents.length > 0" class="notification-center__title-badge">{{
            runningAgents.length
          }}</span>
          <span v-else-if="t.id === 'automations'" class="notification-center__automation-extras">
            <span
              v-if="automationLive"
              class="notification-center__automation-icon"
              :class="automationIconClass"
              aria-hidden="true"
              ><Cog :size="15"
            /></span>
            <span
              v-if="appStore.payload?.automations?.paused"
              class="notification-center__title-badge"
              title="All automations are paused"
              >Ⅱ</span
            >
            <span
              v-if="automationActivity.unseenCount > 0"
              class="notification-center__title-badge notification-center__automation-badge"
              :class="{ 'notification-center__automation-badge--failed': automationActivity.unseenFailedCount > 0 }"
              :title="automationUnseenLabel"
              >{{ automationUnseenBadge }}</span
            >
          </span>
        </button>
      </div>
    </div>
    <div class="notification-center__actions">
      <button
        v-if="activeTab === 'notes'"
        type="button"
        class="notification-center__tab notification-center__tab--compact-back"
        :aria-label="`Back to ${tabBeforeNotesLabel}`"
        :title="`Back to ${tabBeforeNotesLabel}`"
        @click="selectTab(tabBeforeNotes)"
      >
        <span aria-hidden="true">←</span>
        <span>{{ tabBeforeNotesLabel }}</span>
        <span
          v-if="tabBeforeNotes === 'alerts' && decisionQueue.length > 0"
          class="notification-center__title-badge"
          :title="`Pending requests and results: ${decisionQueue.length}`"
          >{{ decisionQueue.length > 99 ? "99+" : decisionQueue.length }}</span
        >
      </button>
      <button
        v-if="activeTab !== 'notes'"
        type="button"
        class="notification-center__tab notification-center__tab--compact-notes"
        aria-label="Notes"
        title="Notes — for the active tab, the selected workspace, and notes shared by all workspaces in this profile."
        @click="selectTab('notes')"
      >
        <span class="notification-center__tab-icon" aria-hidden="true">
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M8 2v4M12 2v4M16 2v4" />
            <rect x="4" y="4" width="16" height="18" rx="2" />
            <path d="M8 10h6M8 14h8M8 18h5" />
          </svg>
        </span>
      </button>
      <button
        v-if="activeTab === 'alerts'"
        type="button"
        class="notification-center__action notification-center__action--toggle"
        :class="{ 'notification-center__action--on': showAlertNotes }"
        aria-label="Show notes under alerts"
        :title="
          showAlertNotes
            ? 'Notes under alerts: on — click to hide them'
            : 'Notes under alerts: off — click to show them'
        "
        :aria-pressed="showAlertNotes"
        @click="emit('toggle-alert-notes')"
      >
        <!-- Lucide "panel-bottom" (ISC): a pane docked under the list, unlike the Notes tab's notepad. -->
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <path d="M3 15h18" />
        </svg>
      </button>
      <button
        v-if="activeTab === 'alerts' && activitySessions.length > 0"
        type="button"
        class="notification-center__action notification-center__action--danger"
        title="Clear activity for this profile. Pending requests, reminders and results to review are kept."
        @click="emit('clear-activity')"
      >
        <span class="notification-center__action-icon" aria-hidden="true">
          <!-- Lucide "trash-2" (ISC): an outline that follows the button colour, unlike the 🗑 emoji. -->
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
            <path d="M10 11v6M14 11v6" />
          </svg>
        </span>
        <span class="notification-center__action-label">Clear activity</span>
      </button>
      <button
        v-if="!isMobileViewport"
        type="button"
        class="notification-center__pin"
        :class="{ 'notification-center__pin--active': notifStore.pinned }"
        :title="
          notifStore.pinned
            ? 'Unpin and close the notification panel.'
            : 'Pin the notification panel to the right of the workspace so it stays open while you work; clicking outside no longer dismisses it.'
        "
        @click="notifStore.togglePin()"
      >
        {{ notifStore.pinned ? "📌" : "📍" }}
      </button>
      <button
        v-if="!notifStore.pinned"
        type="button"
        class="notification-center__close"
        title="Close Alerts (Esc)"
        @click="notifStore.closePanel()"
      >
        &times;
      </button>
    </div>
  </header>
</template>

<script setup lang="ts">
import { ref } from "vue";
import {
  useNotificationStore,
  type NotificationInboxSession as NotificationSession,
} from "../../stores/notifications.js";
import { useAppStore } from "../../stores/app.js";
import { useAutomationActivityStore } from "../../stores/automation-activity.js";
import { isMobileViewport } from "../../composables/useIsNarrow.js";
import type { RunningAgentRow } from "../../app/selectors.js";
import type { MenuTab, TabId } from "./notification-center-tabs.js";
import { Activity, Bot, Cog, Gauge, NotebookPen, Paperclip, ShieldCheck, Smartphone } from "@lucide/vue";

defineProps<{
  decisionQueue: NotificationSession[];
  runningAgents: RunningAgentRow[];
  activitySessions: NotificationSession[];
  menuTabs: MenuTab[];
  activeTabLabel: string;
  tabBeforeNotes: TabId;
  tabBeforeNotesLabel: string;
  showApprovals: boolean;
  showUsageTab: boolean;
  showAlertNotes: boolean;
  performanceTabTitle: string;
  automationTabTitle: string;
  automationIconClass: Record<string, boolean>;
  automationLive: boolean;
  automationUnseenBadge: string;
  automationUnseenLabel: string;
}>();
const emit = defineEmits<{ "toggle-alert-notes": []; "clear-activity": [] }>();
const activeTab = defineModel<TabId>("activeTab", { required: true });
const tabMenuOpen = defineModel<boolean>("tabMenuOpen", { required: true });

const notifStore = useNotificationStore();
const appStore = useAppStore();
const automationActivity = useAutomationActivityStore();
// Handed up to the panel, which owns the menu's outside-click dismissal.
const tabMenuRef = ref<HTMLElement | null>(null);
defineExpose({ tabMenuRef });

function selectTab(id: TabId): void {
  activeTab.value = id;
  tabMenuOpen.value = false;
}
</script>
