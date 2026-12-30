<template>
  <!-- Splash screen — stays visible until initial payload arrives -->
  <div
    v-if="
      (!store.payload && !store.bootstrapError && !store.peerFailure) ||
      (store.peerProfilePending && !store.peerFailure)
    "
    class="splash"
  >
    <img src="/splash.png" alt="strIDEterm" class="splash__logo" />
    <div class="splash__progress">
      <div class="splash__bar"></div>
    </div>
    <p v-if="peerHostLabel" class="splash__caption" role="status" data-testid="splash-peer-caption">
      {{ store.peerProfilePending ? `Opening your profile on ${peerHostLabel}…` : `Connecting to ${peerHostLabel}…` }}
    </p>
  </div>

  <div
    v-else-if="store.payload || store.bootstrapError"
    ref="frameRef"
    class="frame"
    :class="{
      'frame--dashboard': store.dashboardOpen,
      'frame--remote': api?.isRemote,
      'frame--sidebar-collapsed': store.sidebarCollapsed && !settingsLayer,
      'frame--notif-pinned': notifStore.pinned && !settingsLayer,
      'frame--has-overlay': !!store.overlay && store.overlay !== 'SettingsDialog',
      'frame--settings': !!settingsLayer,
    }"
  >
    <div
      v-show="!settingsLayer"
      class="sidebar-backdrop"
      :class="{ 'sidebar-backdrop--visible': sidebarOpen }"
      data-role="sidebar-backdrop"
      @click="closeSidebar"
    ></div>

    <aside v-show="!settingsLayer" ref="sidebarRef" class="sidebar" :class="{ 'sidebar--open': sidebarOpen }">
      <div class="sidebar__head">
        <h1 class="brand">str<em>IDE</em>term</h1>
        <div class="sidebar__tools">
          <button
            type="button"
            class="sidebar__icon-btn sidebar__icon-btn--primary"
            title="Open the New Workspace picker — pick an empty workspace, an Agent Task Runner, or one of the installed plugin templates (Azure DevOps, GitHub, GitLab, Docker, System Monitor)."
            @click="store.openNewWorkspaceFlow()"
          >
            +
          </button>
          <button
            v-if="hasAnyStarred"
            type="button"
            class="sidebar__icon-btn"
            :class="{ 'sidebar__icon-btn--star-active': store.starFilterActive }"
            :title="
              store.starFilterActive
                ? 'Drop the starred-only filter — every workspace in the active profile becomes visible again.'
                : 'Hide non-starred workspaces — only the ones you marked with ★ stay visible in the sidebar list.'
            "
            @click="store.starFilterActive = !store.starFilterActive"
          >
            {{ store.starFilterActive ? "★" : "☆" }}
          </button>
          <button
            v-if="isMobileViewport"
            type="button"
            class="sidebar__icon-btn"
            aria-label="Open Commander"
            title="Open Commander in this workspace"
            @click="launchCommander(false)"
          >
            <FolderOpen :size="15" aria-hidden="true" />
          </button>
          <button
            ref="settingsTrigger"
            type="button"
            class="sidebar__icon-btn"
            aria-label="Settings"
            title="Open application settings."
            @click="store.openSettingsDialog()"
          >
            ⚙
          </button>
          <button
            type="button"
            class="sidebar__icon-btn"
            title="Open the Help dialog — keyboard shortcuts, navigation tips, and links to the project's docs."
            @click="store.openHelpDialog()"
          >
            ?
          </button>
          <!-- Collapse sits at the far right (after Help) so the desktop chrome
               ends with the shrink action, mirroring the expand-from-icon strip
               on the other side. On mobile the close (✕) takes over via CSS. -->
          <button
            type="button"
            class="sidebar__icon-btn sidebar__collapse-btn"
            data-role="sidebar-collapse"
            :title="
              store.sidebarCollapsed
                ? 'Expand the sidebar back to its full width — workspace names, summaries, and the Configure button reappear.'
                : 'Shrink the sidebar to a slim icon strip so the active workspace gets more horizontal room. Workspace cards collapse to icons; click one to switch.'
            "
            :aria-label="sidebarCollapseLabel"
            @click="toggleSidebarCollapse"
          >
            <span
              :class="['disclosure-chevron', !store.sidebarCollapsed && 'disclosure-chevron--left']"
              aria-hidden="true"
            />
          </button>
          <button
            type="button"
            class="sidebar__icon-btn sidebar__close-btn"
            title="Hide the sidebar drawer (mobile / narrow viewports). The hamburger menu in the toolbar reopens it."
            aria-label="Close sidebar"
            @click="closeSidebar"
          >
            ✕
          </button>
        </div>
      </div>

      <ProfileBar @click="store.openProfilesDialog()" />
      <SidebarPanel
        :drawer-open="sidebarOpen"
        @open-dashboard="openDashboard"
        @activate="closeSidebar"
        @create-worktree="store.createWorktreeWithDialog($event)"
        @edit-workspace="onEditWorkspace($event)"
        @delete-workspace="store.deleteWorkspace($event)"
        @force-remove-workspace="store.forceRemoveWorkspace($event)"
        @add-plugin-workspace="store.openPluginWorkspaceDialog($event)"
        @create-task="store.openTaskWorkspaceDialog($event)"
        @save-template="saveWorkspaceTemplate($event)"
      />

      <!-- Remote access panel (above footer so version info stays at very bottom) -->
      <RemoteAccessPanel v-if="store.payload" />

      <footer class="sidebar-footer" data-role="sidebar-footer">
        <HookUpgradeNotice
          v-if="
            api &&
            !api.isRemote &&
            !peerWindow &&
            !settingsLayer &&
            store.payload?.appState?.settings?.notifications?.agentHook
          "
          :api="api"
          @review="store.openSettingsDialog({ initialTab: 'agents' })"
        />
        <div class="sidebar-footer__card">
          <div class="sidebar-footer__meta">
            <span class="eyebrow">App</span>
            <strong class="sidebar-footer__version" :title="distributionInfo?.title">
              {{ versionLabel }}
              <span v-if="distributionInfo" class="sidebar-footer__distribution">· {{ distributionInfo.label }}</span>
            </strong>
            <button
              v-if="sidebarUpdateLabel"
              type="button"
              class="sidebar-footer__update-hint"
              :title="sidebarUpdateTitle"
              @click="openUpdate"
            >
              {{ sidebarUpdateLabel }}
            </button>
          </div>
          <button
            v-if="microsoftStoreUrl"
            type="button"
            class="sidebar-footer__repo"
            :title="`Open strIDEterm in the Microsoft Store (${microsoftStoreUrl}). The Store delivers updates for this copy.`"
            @click="api?.openExternal?.(microsoftStoreUrl)"
          >
            Microsoft Store
          </button>
          <button
            v-if="repositoryUrl"
            type="button"
            class="sidebar-footer__repo"
            :title="`Open the strIDEterm GitHub repository (${repositoryUrl}) in your default web browser — issues, releases, and source.`"
            @click="api?.openExternal?.(repositoryUrl)"
          >
            GitHub repo
          </button>
        </div>
      </footer>

      <div class="sidebar-resize-handle" data-role="sidebar-resize-handle"></div>
    </aside>

    <main v-show="!settingsLayer" class="workspace" :class="{ 'workspace--usage-status-bar': showUsageStatusBar }">
      <UsageLimitBanner />
      <IssueBatchBanner />
      <WorkspaceDashboard v-if="store.dashboardOpen && store.payload" @open-sidebar="openSidebar" />
      <section
        v-show="!store.dashboardOpen"
        class="workspace-main"
        :class="{ 'workspace-main--grid': store.isGridVisible }"
      >
        <WorkspaceHero />

        <div v-show="!store.isGridVisible" class="terminal-toolbar">
          <button
            ref="drawerTrigger"
            type="button"
            class="mobile-hamburger"
            title="Open the sidebar. The badge counts pending requests and results."
            @click="openSidebar"
          >
            ☰
            <span class="mobile-hamburger__badge" :class="{ 'mobile-hamburger__badge--visible': inboxCount > 0 }">{{
              inboxCount || ""
            }}</span>
          </button>

          <TabStrip @edit-tab="onEditTab($event)" @contextmenu-tab="onTabContextMenu" @menu-tab="onTabContextMenu" />

          <!-- Mobile tab picker (replaces cramped tab strip) -->
          <div class="mobile-tab-picker">
            <button
              type="button"
              class="mobile-tab-picker__trigger"
              data-role="mobile-tab-picker-trigger"
              :data-view-id="store.activeViewId || undefined"
              title="Open the mobile tab list — every tab in the active workspace as a stacked dropdown. Tap a row to switch to that tab; tap the ⋯ icon for the per-tab actions menu."
              @click="toggleMobileTabPicker"
            >
              <span class="mobile-tab-picker__text">
                <span class="mobile-tab-picker__label">
                  <span
                    v-if="activeTabModel?.agentIcon"
                    :data-agent-icon="activeTabModel.agentIcon"
                    aria-hidden="true"
                  />
                  {{ activeTabLabel || "Tabs" }}
                </span>
                <span v-if="activeTabModel" class="mobile-tab-picker__meta">
                  <TabIsolationBadge :isolation="activeTabModel.isolation" />
                  <small
                    class="mobile-tab-picker__trigger-status"
                    :class="`mobile-tab-picker__trigger-status--${activeTabModel.tone}`"
                    :data-busy="activeTabModel.busy || undefined"
                  >
                    <span v-if="activeTabModel.loading" class="tab__spinner" aria-hidden="true" />{{
                      activeTabModel.loading ? "Syncing…" : activeTabModel.status
                    }}
                  </small>
                </span>
              </span>
              <svg class="mobile-tab-picker__chevron" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M2.5 4.5 6 8l3.5-3.5" />
              </svg>
            </button>
            <div
              v-if="mobileTabOpen"
              class="mobile-tab-picker__dropdown"
              :style="
                mobileTabDropdownTop === null ? undefined : { '--mobile-tab-dropdown-top': `${mobileTabDropdownTop}px` }
              "
            >
              <button
                type="button"
                class="mobile-tab-picker__item mobile-tab-picker__search"
                @click="
                  mobileTabOpen = false;
                  openSearch();
                "
              >
                <Search :size="17" aria-hidden="true" />
                {{ projectFolderWorkspace ? "Find file in project" : "Search sessions" }}
              </button>
              <div
                v-for="tab in store.workspaceTabs"
                :key="tab.id"
                :class="['mobile-tab-picker__row', tab.id === store.activeViewId && 'mobile-tab-picker__item--active']"
              >
                <button
                  type="button"
                  class="mobile-tab-picker__item"
                  :aria-label="`${tab.title}${tab.isolation ? ` ${tab.isolation}` : ''}${tab.loading ? ', syncing' : ''}`"
                  :aria-current="tab.id === store.activeViewId ? 'page' : undefined"
                  :aria-description="tab.loading ? undefined : mobileTabStatus(tab)"
                  @click="
                    store.activateView(tab.id);
                    mobileTabOpen = false;
                  "
                >
                  <span class="mobile-tab-picker__identity">
                    <span class="mobile-tab-picker__name">
                      <span v-if="tab.agentIcon" :data-agent-icon="tab.agentIcon" aria-hidden="true" />
                      {{ tab.title }}
                    </span>
                    <TabIsolationBadge :isolation="tab.isolation" />
                  </span>
                  <small
                    class="mobile-tab-picker__status"
                    :class="`mobile-tab-picker__status--${tab.tone}`"
                    :data-terminal="tab.type === 'terminal' || tab.type === 'headless-judge' || undefined"
                    :data-busy="tab.busy || undefined"
                  >
                    <span v-if="tab.loading" class="tab__spinner" aria-hidden="true" />
                    {{ mobileTabStatus(tab) }}
                  </small>
                </button>
                <button
                  type="button"
                  class="mobile-tab-picker__menu"
                  :aria-label="`Actions for ${tab.title}`"
                  title="Open the actions available for this tab, such as rename, refresh, move, split, or close."
                  @click.stop="onMobileTabMenu($event, tab.id)"
                  @keydown.enter.prevent="onMobileTabMenu($event, tab.id)"
                  @keydown.space.prevent="onMobileTabMenu($event, tab.id)"
                >
                  ⋯
                </button>
              </div>
            </div>
          </div>
          <div v-if="mobileTabOpen" class="mobile-tab-picker__backdrop" @click="onMobileTabBackdrop"></div>

          <!-- Keep focus on the input until the click decides whether to hide or reopen the keyboard. -->
          <button
            v-if="!peerWindow"
            type="button"
            class="mobile-keyboard-btn"
            :title="mobileKeyboardButtonTitle"
            :aria-label="mobileKeyboardButtonLabel"
            @mousedown.prevent
            @click="toggleMobileKeyboard"
          >
            ⌨
          </button>

          <TabActions
            @open-commander="launchCommander(false)"
            @toggle-tab-picker="onToggleTabPicker"
            @open-jira-board-chooser="onToolbarOpenJiraBoardChooser"
            @disband-split="store.disbandSplit()"
            @open-layout-picker="onOpenLayoutPicker"
            @quick-fix="onToolbarQuickFix"
            @create-worktree="onToolbarCreateWorktree"
            @create-task="store.openTaskWorkspaceDialog()"
            @edit-workspace="onToolbarEditWorkspace"
            @delete-workspace="onToolbarDeleteWorkspace"
          />
        </div>

        <!-- Welcome screen (no workspaces yet) -->
        <WelcomeScreen
          v-if="showWelcome"
          @new-workspace="store.openNewWorkspaceFlow()"
          @open-settings="store.openSettingsDialog()"
        />

        <!-- Workspace stage (grid or single pane) -->
        <WorkspaceStage v-else-if="store.payload" />

        <!-- Mobile composer input bar (remote clients only; hidden on
             desktop viewports via mobile.css). Sits as the last grid row of
             workspace-main so it pins above the on-screen keyboard — the
             visualViewport handler in useGlobalEvents shrinks the document
             to the visible area when the keyboard opens. -->
        <MobileInputBar />
      </section>
      <UsageStatusBar v-if="showUsageStatusBar" @open="openUsage" />
    </main>

    <!-- display: contents keeps the pinned dock in the third grid column. -->
    <div v-show="!settingsLayer" class="workspace-dock">
      <NotificationCenter
        :usage-status-bar-visible="usageStatusBarVisible"
        @usage-status-bar-visibility="setUsageStatusBarVisible"
      />
    </div>
    <SessionNavigator
      :open="sessionNavigator !== null"
      :prefer-running="sessionNavigator === 'shortcut'"
      @close="closeSessionNavigator"
    />
    <SettingsPage v-if="settingsLayer" :key="settingsLayer.id" v-bind="settingsLayer.props" />
  </div>

  <ReviewPrActionApprovals
    :proposals="store.reviewPrActionProposals"
    :is-busy="store.isReviewPrActionBusy"
    :approve="store.approveReviewPrAction"
    :can-save-checkpoint="store.canSaveReviewPrActionCheckpoint"
    :reject="store.rejectReviewPrAction"
  />

  <!-- Bootstrap error -->
  <BootstrapError v-if="store.bootstrapError" :message="store.bootstrapError" />

  <!-- A window attached to another computer that cannot reach it -->
  <PeerHostFailure v-if="store.peerFailure" :failure="store.peerFailure" />

  <!-- Dialog overlay -->
  <DialogOverlay />

  <!-- Context menu -->
  <ContextMenu />

  <!-- Layout picker -->
  <LayoutPicker />

  <!-- Tab picker dropdown -->
  <TabPickerDropdown :anchor-rect="tabPickerAnchor" @close="tabPickerAnchor = null" />

  <!-- A pinned dock can be on another tab, so the toast stays available until Alerts already shows this request. -->
  <NotificationToast :toast="latestToast" @dismissed="notifStore.dismissToast()" />

  <!-- Sticky toasts (background-deletion errors, etc.). These never auto-hide
       so the user can take action even if the original flow has moved on. -->
  <PersistentToastStack />

  <!-- Manual refresh indicator — shown briefly when the user triggers the
       pull-up-to-refresh gesture on a mobile terminal. Plain visual ack so
       the user knows the swipe-past-bottom was registered (the actual state
       update happens silently via the WS once /api/state lands). -->
  <Transition name="refresh-banner">
    <div v-if="showRefreshBanner" class="manual-refresh-banner" role="status" aria-live="polite">
      <span class="manual-refresh-banner__spinner" aria-hidden="true">⟳</span>
      <span>Refreshing…</span>
    </div>
  </Transition>

  <QuickOpenDialog
    v-if="quickOpenWorkspace"
    v-bind="quickOpenWorkspace"
    :recent="recentFiles"
    @opened="rememberFile"
    @close="closeQuickOpen"
  />

  <!-- SSH modal prompts rendered as teleported overlays driven by the SSH
       store. They sit outside the normal DialogOverlay because they're
       triggered by backend events rather than user navigation, and can
       coexist with other dialogs. -->
  <Teleport to="body">
    <div v-if="sshStore.authPrompt" class="overlay ssh-overlay">
      <SshAuthPrompt :prompt="sshStore.authPrompt" />
    </div>
    <div v-if="sshStore.hostKeyWarning" class="overlay ssh-overlay">
      <SshHostKeyWarning :warning="hostKeyWarning" />
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { FolderOpen, Search } from "@lucide/vue";
import { isMobileViewport } from "./composables/useIsNarrow.js";
import type { WorkspaceTab } from "./app/selectors.js";
import {
  computed,
  defineAsyncComponent,
  inject,
  nextTick,
  onErrorCaptured,
  onMounted,
  onUnmounted,
  provide,
  shallowRef,
  ref,
  watch,
} from "vue";
import type { ComponentPublicInstance } from "vue";
import type { Transport } from "./transport.js";
import { DISTRIBUTION_INFO } from "./app/distribution-info.js";
import type { AppUpdateStatus } from "../electron/shared/app-update.js";
import type { ConfirmCloseRequest } from "../electron/shared/ipc-bridge.js";
import { apiKey, appUpdateStatusKey } from "./types/keys.js";
import { useAppStore } from "./stores/app.js";
import { useGlobalEvents } from "./composables/useGlobalEvents.js";
import { useAttentionSync } from "./composables/useAttentionSync.js";
import { useAgentUsageSettings } from "./composables/useAgentUsageSettings.js";
import { useKeyboardShortcuts } from "./composables/useKeyboardShortcuts.js";
import { useSidebarResize } from "./composables/useSidebarResize.js";
import { useNotificationDockResize } from "./composables/useNotificationDockResize.js";
import {
  writeSidebarCollapsed,
  readSidebarWidth,
  readNotificationDockWidth,
  readUsageStatusBarVisible,
  writeUsageStatusBarVisible,
} from "./app/helpers.js";
import ProfileBar from "./components/layout/ProfileBar.vue";
import SidebarPanel from "./components/layout/SidebarPanel.vue";
import TabStrip from "./components/layout/TabStrip.vue";
import TabIsolationBadge from "./components/layout/TabIsolationBadge.vue";
import TabActions from "./components/layout/TabActions.vue";
import MobileInputBar from "./components/layout/MobileInputBar.vue";
import WorkspaceHero from "./components/workspace/WorkspaceHero.vue";
import WelcomeScreen from "./components/workspace/WelcomeScreen.vue";
import WorkspaceStage from "./components/workspace/WorkspaceStage.vue";
import {
  createWorkspaceTemplate,
  readWorkspaceTemplates,
  writeWorkspaceTemplates,
} from "../electron/shared/workspace-template.js";
import DialogOverlay from "./components/dialogs/DialogOverlay.vue";
import RemoteAccessPanel from "./components/layout/RemoteAccessPanel.vue";
import BootstrapError from "./components/layout/BootstrapError.vue";
import PeerHostFailure from "./components/peers/PeerHostFailure.vue";
import { isWebClient } from "./lib/client-kind.js";
import { quickOpenKey, issueSearchKey, searchSourcesKey, type IssueSearch } from "./app/quick-open.js";
import { commanderWindowKey, openCommander } from "./app/open-commander.js";
import { macCommanderCommands, type MenuAction } from "../electron/shared/menu-actions.js";
import { isPeerWindow, windowBackend } from "./window-backend.js";
import { usePeerWindowAttention } from "./composables/usePeerWindowAttention.js";
import ContextMenu from "./components/layout/ContextMenu.vue";
import IssueBatchBanner from "./components/layout/IssueBatchBanner.vue";
import UsageLimitBanner from "./components/layout/UsageLimitBanner.vue";
import LayoutPicker from "./components/layout/LayoutPicker.vue";
import TabPickerDropdown from "./components/layout/TabPickerDropdown.vue";
import NotificationCenter from "./components/layout/NotificationCenter.vue";
import SessionNavigator from "./components/layout/SessionNavigator.vue";
import { dashboardPreferences } from "./app/dashboard-preferences.js";
import UsageStatusBar from "./components/layout/UsageStatusBar.vue";
import ReviewPrActionApprovals from "./components/layout/ReviewPrActionApprovals.vue";
import NotificationToast from "./components/layout/NotificationToast.vue";
import HookUpgradeNotice from "./components/layout/HookUpgradeNotice.vue";
import PersistentToastStack from "./components/layout/PersistentToastStack.vue";
import SshAuthPrompt from "./components/ssh/SshAuthPrompt.vue";
import SshHostKeyWarning from "./components/ssh/SshHostKeyWarning.vue";
import { useNotificationCapture } from "./composables/useNotificationCapture.js";
import { useReviewNotifications } from "./composables/useReviewNotifications.js";
import { usePipelineNotifications } from "./composables/usePipelineNotifications.js";
import { useSignInNotice } from "./composables/useSignInNotice.js";
import { useTunnelHealthNotice } from "./composables/useTunnelHealthNotice.js";
import { isMobileNotificationClient, needsNotificationReview, useNotificationStore } from "./stores/notifications.js";
import { useNotificationProfileScope } from "./composables/useNotificationProfileScope.js";
import { useSshStore } from "./stores/ssh.js";
import { useTerminalStore } from "./stores/terminal.js";
import { useSandboxRequestsStore } from "./stores/sandbox-requests.js";
import { useReviewTrustStore } from "./stores/review-trust.js";
import { useUsageWarningsStore } from "./stores/usage-warnings.js";
import { activateReviewCommentQuery, parseReviewCommentQuery } from "./app/review-comment-query.js";
import { openQuickFixWizardForKind } from "./app/review-provider-actions.js";

const api = inject(apiKey);
const store = useAppStore();
const issueSearch = shallowRef<IssueSearch | null>(null);
provide(issueSearchKey, issueSearch);
const QuickOpenDialog = defineAsyncComponent(() => import("./components/dialogs/QuickOpenDialog.vue"));
const quickOpenWorkspace = ref<{ workspaceId: string; root: string; label: string } | null>(null);
let recentRoot = "";
const recentFiles = ref<string[]>([]);
function rememberFile(path: string) {
  recentFiles.value = [path, ...recentFiles.value.filter((p) => p !== path)].slice(0, 20);
}
const sessionNavigator = ref<"shortcut" | "all" | null>(null);
const projectFolderWorkspace = computed(() => {
  const ws = store.activeWorkspace;
  return ws?.cwd && ws.kind !== "docker" ? ws : null;
});
const searchSources = computed(() => [
  { value: "sessions", label: "Sessions" },
  ...(projectFolderWorkspace.value ? [{ value: "files", label: "Files" }] : []),
  ...(issueSearch.value?.sources ?? []),
]);
provide(searchSourcesKey, searchSources);
// Where focus returns when a search panel closes without a result. Switching panels keeps the first one.
let searchOpener: HTMLElement | null = null;
function restoreSearchFocus() {
  if (searchOpener?.isConnected) searchOpener.focus({ preventScroll: true });
  searchOpener = null;
}
function closeQuickOpen() {
  quickOpenWorkspace.value = null;
  restoreSearchFocus();
}
async function closeSessionNavigator(opened?: "tab" | "alerts") {
  sessionNavigator.value = null;
  if (!opened) return restoreSearchFocus();
  searchOpener = null;
  // Picking the workspace that is already active activates nothing.
  store.dashboardOpen = false;
  closeSidebar();
  if (opened === "tab") {
    await nextTick();
    useTerminalStore().focusActiveTerminal();
  }
}
function openSearch(source?: string, sessionMode: "shortcut" | "all" = "all") {
  const ws = projectFolderWorkspace.value;
  const target = source ?? (ws ? "files" : "sessions");
  if (!searchSources.value.some((item) => item.value === target)) return;
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body && !active.closest(".project-search"))
    searchOpener = active;
  if (target !== "files" && target !== "sessions") {
    quickOpenWorkspace.value = null;
    sessionNavigator.value = null;
    issueSearch.value?.open(target);
    return;
  }
  if (issueSearch.value && !issueSearch.value.leave()) return;
  sessionNavigator.value = target === "sessions" ? sessionMode : null;
  if (target === "sessions" || !ws?.cwd) {
    quickOpenWorkspace.value = null;
    return;
  }
  const key = JSON.stringify([store.myActiveProfileId, ws.id, ws.cwd]);
  if (recentRoot !== key) {
    recentRoot = key;
    recentFiles.value = [];
  }
  quickOpenWorkspace.value = { workspaceId: ws.id, root: ws.cwd, label: ws.name || ws.title || ws.cwd };
}
provide(quickOpenKey, openSearch);
const SettingsPage = defineAsyncComponent(() => import("./components/dialogs/SettingsDialog.vue"));
const WorkspaceDashboard = defineAsyncComponent(() => import("./components/layout/WorkspaceDashboard.vue"));

const peerWindow = isPeerWindow();
const peerHostLabel = windowBackend.value.kind === "peer" ? windowBackend.value.hostLabel : "";
const reviewCommentQuery = isWebClient(api) ? parseReviewCommentQuery(window.location.href) : null;
if (
  reviewCommentQuery?.hasReviewParams &&
  reviewCommentQuery.cleanedHref !== `${window.location.pathname}${window.location.search}${window.location.hash}`
) {
  window.history.replaceState(window.history.state, "", reviewCommentQuery.cleanedHref);
}

const reviewCommentRequest = reviewCommentQuery?.request;
if (!reviewCommentRequest && !window.strideterm?.startupFlags?.commander && dashboardPreferences.startup) {
  store.dashboardOpen = true;
}
if (reviewCommentRequest) {
  let handled = false;
  let pending = false;
  let stopWatching = (): void => {};
  const handleReviewCommentQuery = async (): Promise<void> => {
    if (handled || pending || !store.payload || !store.myActiveProfileId) return;
    handled = true;
    stopWatching();
    const request = reviewCommentRequest;
    pending = true;
    try {
      await activateReviewCommentQuery(request, {
        getPayload: () => store.payload,
        getActiveProfileId: () => store.myActiveProfileId,
        getActiveWorkspaceId: () => store.myActiveWorkspaceId,
        activateWorkspace: store.activateWorkspaceInGrid,
        requestFocus: store.requestReviewCommentFocus,
      });
    } catch {
      // A stale native notification is safe to ignore if its workspace cannot be opened.
    } finally {
      pending = false;
    }
  };
  stopWatching = watch(
    () => [store.payload, store.myActiveProfileId],
    () => void handleReviewCommentQuery(),
    { deep: false },
  );
  void handleReviewCommentQuery();
  onUnmounted(() => stopWatching());
}

const notifStore = useNotificationStore();
const { sessionInActiveProfile } = useNotificationProfileScope();
let unsubscribeNotificationOpen: (() => void) | undefined;

function openNotificationFromActivation(sessionId: unknown, sourceId?: unknown): void {
  if (typeof sessionId !== "string" || !sessionId) return;
  const session = notifStore.sessions.find((item) => item.id === sessionId && sessionInActiveProfile(item));
  if (!session) {
    notifStore.openPanelOnTab("alerts");
    return;
  }
  const latest = session.events[0];
  if (
    sourceId &&
    latest?.sourceAlertId === sourceId &&
    (needsNotificationReview(session) ||
      (session.category === "terminal" && session.state === "waiting" && latest.kind === "question"))
  ) {
    notifStore.requestOpenTerminalForSession(session.id, latest.id);
  } else {
    notifStore.openPanelOnSession(session.id);
  }
}

function onBrowserNotificationOpen(event: Event): void {
  if (event instanceof CustomEvent) openNotificationFromActivation(event.detail?.sessionId, event.detail?.sourceId);
}

onMounted(() => {
  unsubscribeNotificationOpen = window.strideterm?.onNotificationOpenSession?.(openNotificationFromActivation);
  window.addEventListener("strideterm:notification-open-session", onBrowserNotificationOpen);
});

onUnmounted(() => {
  unsubscribeNotificationOpen?.();
  window.removeEventListener("strideterm:notification-open-session", onBrowserNotificationOpen);
});
const usageStatusBarVisible = ref(readUsageStatusBarVisible());
const agentUsageSettings = useAgentUsageSettings();
const showUsageStatusBar = computed(
  () => usageStatusBarVisible.value && agentUsageSettings.value.enabled && typeof api?.readAgentUsage === "function",
);

function setUsageStatusBarVisible(value: boolean): void {
  usageStatusBarVisible.value = value;
  writeUsageStatusBarVisible(value);
}

function openUsage(): void {
  notifStore.openPanelOnTab("usage");
  notifStore.requestFocus();
}
const sshStore = useSshStore();
const { latestToast } = useNotificationCapture(api as Transport | null);
useReviewNotifications(latestToast);
usePipelineNotifications();
// The one flow that requires the person to leave the app, so the one that needs telling when it is
// waiting on them again. Mounted here rather than in the Settings dialog for exactly that reason.
useSignInNotice();
useTunnelHealthNotice();

sshStore.init(api as Transport);
sshStore.bindEvents();
sshStore.load();

// An isolated tab waiting on a destination is a Notification Center entry; this is what feeds it. Desktop
// windows only: a transport without the sandbox events starts nothing.
if (api) void useSandboxRequestsStore().start(api as Transport);
useReviewTrustStore().start();
useUsageWarningsStore().start();

const frameRef = ref<HTMLElement | null>(null);
const sidebarRef = ref<HTMLElement | null>(null);
const settingsTrigger = ref<HTMLButtonElement | null>(null);
const drawerTrigger = ref<HTMLButtonElement | null>(null);
const sidebarOpen = ref(false);
function openDashboard() {
  closeSidebar();
  store.openDashboard();
}
watch(
  () => store.dashboardOpen,
  async (open) => {
    if (open) return closeSidebar();
    // Back to the terminal as it was left; the controller leaves dialogs and mobile composers alone.
    await nextTick();
    useTerminalStore().focusActiveTerminal();
  },
);

const settingsLayer = computed(() => store.dialogLayers.find((layer) => layer.name === "SettingsDialog"));
let settingsOpener: HTMLElement | null = null;
watch(
  () => Boolean(settingsLayer.value),
  async (open) => {
    if (open) {
      const active = document.activeElement;
      settingsOpener = active instanceof HTMLElement && active !== document.body ? active : settingsTrigger.value;
      if (sidebarOpen.value) settingsOpener = drawerTrigger.value;
      closeSidebar();
      return;
    }
    await nextTick();
    if (store.overlay) return;
    const fallback = drawerTrigger.value?.getClientRects().length ? drawerTrigger.value : settingsTrigger.value;
    const target = settingsOpener?.getClientRects().length ? settingsOpener : fallback;
    target?.focus({ preventScroll: true });
    settingsOpener = null;
  },
);
const mobileTabOpen = ref(false);
function mobileTabStatus(tab: WorkspaceTab): string {
  if (tab.loading) return "Syncing…";
  if (tab.type === "terminal" && !tab.status) return tab.processRunning === false ? "Stopped" : "Idle";
  return tab.status;
}
const mobileTabDropdownTop = ref<number | null>(null);
const tabPickerAnchor = ref<DOMRect | null>(null);
const mobileKeyboardVisible = ref(false);
let mobileKeyboardObserver: MutationObserver | undefined;

const mobileKeyboardButtonLabel = computed(() => (mobileKeyboardVisible.value ? "Hide keyboard" : "Show keyboard"));
const mobileKeyboardButtonTitle = computed(() =>
  mobileKeyboardVisible.value
    ? "Hide the on-screen keyboard."
    : "Show the on-screen keyboard for the active editor, text field or terminal.",
);

const sidebarCollapseLabel = computed(() => (store.sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"));

const hasAnyStarred = computed(() => store.filteredWorkspaces.some((ws) => ws.starred));
const activeTabLabel = computed(() => store.workspaceTabs.find((tab) => tab.id === store.activeViewId)?.title || "");
const activeTabModel = computed(() => store.workspaceTabs.find((tab) => tab.id === store.activeViewId) || null);
const showWelcome = computed(
  () => store.payload && store.filteredWorkspaces.every((workspace) => workspace.kind === "group"),
);

const versionLabel = computed(() => {
  const v = store.payload?.meta?.appVersion;
  return v ? `v${v}` : "Version unavailable";
});

const repositoryUrl = computed(() => store.payload?.meta?.repositoryUrl || "");

const distribution = computed(() => store.payload?.meta?.distribution);
const distributionInfo = computed(() => (distribution.value ? DISTRIBUTION_INFO[distribution.value] : null) ?? null);
const microsoftStoreUrl = computed(() =>
  distribution.value === "microsoft-store" ? store.payload?.meta?.microsoftStoreUrl || "" : "",
);

// -- Version check -- (GitHub releases; the Microsoft Store updates a Store install itself)
const versionCheck = computed(() => {
  const check = store.payload?.meta?.versionCheck;
  return distribution.value === "microsoft-store" || !check || "updateChannel" in check ? null : check;
});
const versionsBehind = computed(() => versionCheck.value?.versionsBehind || 0);
const latestVersionLabel = computed(() => versionCheck.value?.latestVersion || "");
const appUpdate = ref<AppUpdateStatus>({ phase: "unsupported" });
provide(appUpdateStatusKey, appUpdate);
const canUpdateInApp = computed(() => appUpdate.value.phase !== "unsupported");
const sidebarUpdateLabel = computed(() => {
  switch (appUpdate.value.phase) {
    case "current":
      return "";
    case "downloading":
      return "Downloading update";
    case "ready":
      return "Update ready";
    case "restarting":
      return "Installing update";
    case "failed":
      return "Update failed";
  }
  const count = versionsBehind.value;
  return count ? `${count} ${count === 1 ? "update" : "updates"} behind` : "";
});
const sidebarUpdateTitle = computed(() =>
  canUpdateInApp.value
    ? "Open Settings → About for the update."
    : `Open the latest release page on GitHub in your default web browser so you can download the new build (current latest: v${latestVersionLabel.value}).`,
);
// Always use GitHub's /releases/latest redirect rather than the cached
// html_url of a specific tag. The cache can lag behind the live releases
// list (24h throttle, plus the user can sit on a stale cache between fetch
// and click), so a hard-coded tag URL would sometimes land the user on a
// release that's no longer the latest by the time they click. /latest is
// resolved server-side at click time and always redirects to the most
// recent non-prerelease release.
const latestReleaseUrl = computed(() =>
  repositoryUrl.value ? `${repositoryUrl.value.replace(/\/+$/, "")}/releases/latest` : "",
);

function openUpdate(): void {
  if (canUpdateInApp.value) {
    store.openSettingsDialog({ initialTab: "about" });
  } else {
    void api?.openExternal?.(latestReleaseUrl.value);
  }
}

let unsubscribeAppUpdate: (() => void) | undefined;
let unmounted = false;
onMounted(async () => {
  if (api?.isRemote || !api?.getAppUpdateStatus) return;
  let receivedStatus = false;
  unsubscribeAppUpdate = api.onAppUpdateStatus?.((status) => {
    receivedStatus = true;
    appUpdate.value = status;
    if (status.phase === "failed") notifStore.showError("App update failed", status.message);
  });
  try {
    const status = await api.getAppUpdateStatus();
    if (!unmounted && !receivedStatus && status) appUpdate.value = status;
  } catch (error) {
    if (!unmounted) notifStore.showError("Could not read app update status", error);
  }
});

const versionToastShown = ref(false);
watch(versionCheck, (check) => {
  if (!check || versionToastShown.value || isMobileNotificationClient()) return;
  versionToastShown.value = true;
  const versionsBehindCount = check.versionsBehind ?? 0;
  if (versionsBehindCount > 0) {
    const label = versionsBehindCount === 1 ? "1 version" : `${versionsBehindCount} versions`;
    notifStore.pushToast({
      id: crypto.randomUUID(),
      title: "Update available",
      body: `You are ${label} behind (latest: v${check.latestVersion}).`,
      kind: "info",
      at: new Date().toISOString(),
      tier: 1,
      urgency: "normal",
      category: "info",
    });
  }
});

function toggleSidebarCollapse(): void {
  store.sidebarCollapsed = !store.sidebarCollapsed;
  writeSidebarCollapsed(store.sidebarCollapsed);
}

function openSidebar(): void {
  sidebarOpen.value = true;
}

function closeSidebar(): void {
  sidebarOpen.value = false;
}

// A terminal has its own composer. Other tabs can contain an editor, a filter
// and several form fields at once. Remember the user's field within that pane.
const textField = [
  "textarea",
  "input:not([type])",
  'input:is([type="text"], [type="search"], [type="url"], [type="email"], [type="tel"], [type="number"])',
  '[contenteditable="true"]',
].join(", ");
const codeEditor = ".monaco-editor-container[data-editable]";
let lastPaneField: HTMLElement | null = null;
let revealFieldFrame = 0;
let idleViewport = { width: window.innerWidth, height: window.innerHeight };

function paneField(element: Element | null): HTMLElement | null {
  if (!(element instanceof HTMLElement) || !element.closest(".workspace-pane--active")) return null;
  if (element.closest(".xterm, [inert], [aria-hidden=true]")) return null;
  const editor = element.closest<HTMLElement>(codeEditor);
  if (editor) return editor;
  if (element.closest(".monaco-editor") || element.matches(":disabled, [readonly]")) return null;
  return element.matches(textField) ? element : null;
}

function keyboardTarget(pane: HTMLElement): HTMLElement | undefined {
  // Revalidate after tab, file or Markdown preview switches. Never route
  // keystrokes to a hidden field or another workspace's terminal.
  const visible = (el: HTMLElement) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === "visible";
  if (lastPaneField && pane.contains(lastPaneField) && paneField(lastPaneField) && visible(lastPaneField)) {
    return lastPaneField;
  }
  for (const selector of [codeEditor, textField]) {
    const target = Array.from(pane.querySelectorAll<HTMLElement>(selector)).find(
      (el) => paneField(el) === el && visible(el),
    );
    if (target) return target;
  }
}

function updateMobileKeyboardVisible(): void {
  const root = document.documentElement;
  const native = root.classList.contains("native-keyboard-viewport");
  const active = document.activeElement;
  const field = paneField(active);
  const height = window.visualViewport?.height ?? window.innerHeight;
  const overlap = Number.parseFloat(root.style.getPropertyValue("--strideterm-keyboard-bottom")) || 0;
  // Browsers can resize either viewport. On a touch device, autofocus
  // alone (for example after opening a file) does not show the keyboard.
  const touch = window.matchMedia("(any-pointer: coarse)").matches;
  const editing = !!field || !!active?.matches(textField);
  if (!editing || idleViewport.width !== window.innerWidth) {
    idleViewport = { width: window.innerWidth, height: window.innerHeight };
  }
  const reduced = height < Math.max(window.innerHeight, idleViewport.height) - 80 || (touch && height <= 500);
  mobileKeyboardVisible.value = native
    ? overlap > 0
    : (!!field && (!touch || reduced)) || !!active?.matches(".mobile-input-bar__input, .xterm-helper-textarea");
  const typing = native ? overlap > 0 : isMobileViewport.value && reduced && editing;
  // Dialogs and notes live outside the workspace (including Teleports to body).
  root.classList.toggle("mobile-keyboard-open", typing);

  // Native keyboard insets can arrive after focus. Recheck ordinary fields
  // after layout. Monaco and xterm manage their own cursor scrolling.
  cancelAnimationFrame(revealFieldFrame);
  if (
    typing &&
    active instanceof HTMLElement &&
    active.matches(textField) &&
    active.closest(
      ".workspace-pane--active, .sidebar, .overlay, .notification-center, .jira-header-search__panel, dialog",
    ) &&
    !active.closest(".monaco-editor, .xterm")
  ) {
    revealFieldFrame = requestAnimationFrame(() => {
      if (document.activeElement !== active) return;
      active.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }
}

function onMobileKeyboardFocusOut(event: FocusEvent): void {
  // Moving to another field keeps the keyboard up; focusin follows. Measuring in between, with nothing focused,
  // would take the height above the keyboard for the idle one.
  if (event.relatedTarget instanceof Element && event.relatedTarget.matches(`.mobile-keyboard-btn, ${textField}`))
    return;
  updateMobileKeyboardVisible();
}

function onMobileKeyboardFocusIn(event: FocusEvent): void {
  if (event.target instanceof Element && event.target.matches(".mobile-keyboard-btn")) return;
  const field = paneField(document.activeElement);
  if (field) lastPaneField = field;
  updateMobileKeyboardVisible();
}

function toggleMobileKeyboard(): void {
  const show = !mobileKeyboardVisible.value;
  const pane = frameRef.value?.querySelector<HTMLElement>(".workspace-pane--active");
  const hosted = store.hostedTerminal;
  const terminal =
    pane?.querySelector(".workspace-pane__body--terminal") || (hosted && hosted.hostViewId === store.activeViewId);
  if (pane && !terminal) {
    const focused = document.activeElement;
    // Android can dismiss the keyboard without blurring the editor. A fresh
    // focus inside this tap is needed to bring it back in that case.
    if (focused instanceof HTMLElement && pane.contains(focused)) focused.blur();
    if (!show) return;
    const target = keyboardTarget(pane);
    if (target?.matches(codeEditor)) target.dispatchEvent(new Event("focus-editor"));
    else target?.focus();
    return;
  }
  if (isWebClient(api)) {
    if (!show) pane?.querySelector<HTMLElement>(".xterm-helper-textarea:focus")?.blur();
    window.dispatchEvent(new CustomEvent("strideterm:toggle-system-keyboard", { detail: { show } }));
    if (!document.documentElement.classList.contains("native-keyboard-viewport")) {
      mobileKeyboardVisible.value = show;
    }
    return;
  }
  const active = pane?.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea");
  if (!active) return;
  if (!show) {
    active.blur();
    mobileKeyboardVisible.value = false;
    return;
  }
  active.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  active.focus({ preventScroll: false });
  mobileKeyboardVisible.value = true;
}

function onEditWorkspace(workspaceId: string): void {
  const ws = (store.payload?.appState?.workspaces || []).find((w) => w.id === workspaceId);
  if (ws) store.openWorkspaceDialog(ws);
}

async function saveWorkspaceTemplate(workspaceId: string): Promise<void> {
  const workspace = store.payload?.appState?.workspaces.find((item) => item.id === workspaceId);
  if (!workspace || peerWindow || store.isRemoteTransport || workspace.kind !== "terminal") return;
  const profileId = workspace.profileId || "default";
  if (profileId !== (store.myActiveProfileId || "default")) return;
  try {
    const template = createWorkspaceTemplate(workspace as unknown as Record<string, unknown>);
    const saved = readWorkspaceTemplates(localStorage, profileId, "local");
    const replace = saved.some((item) => item.name === template.name);
    const commands = template.panels.map((panel) => panel.title + " — " + (panel.command || "Shell")).join("\n");
    const accepted = await store.confirmInApp({
      title: (replace ? "Replace" : "Save") + " template “" + template.name + "”?",
      message: [
        "Check these tab names and commands for private information before saving.",
        commands,
        ...template.unsupported.map((item) => "Omitted — " + item),
      ].join("\n"),
      confirmLabel: replace ? "Replace template" : "Save template",
    });
    if (!accepted || profileId !== (store.myActiveProfileId || "default")) return;
    const latest = readWorkspaceTemplates(localStorage, profileId, "local");
    writeWorkspaceTemplates(localStorage, profileId, "local", [
      ...latest.filter((item) => item.name !== template.name),
      template,
    ]);
    notifStore.add({
      title: "Template saved",
      body: `“${template.name}” is available in New Workspace.`,
      kind: "success",
    });
  } catch (error) {
    notifStore.showError("Could not save template", error);
  }
}

function onToolbarQuickFix(): void {
  openQuickFixWizardForKind(store, store.activeWorkspace?.kind);
}

function onToolbarCreateWorktree(): void {
  const wsId = store.myActiveWorkspaceId;
  if (wsId) store.createWorktreeWithDialog(wsId);
}

function onToolbarEditWorkspace(): void {
  const wsId = store.myActiveWorkspaceId;
  if (wsId) onEditWorkspace(wsId);
}

function onToolbarDeleteWorkspace(): void {
  const wsId = store.myActiveWorkspaceId;
  if (wsId) store.deleteWorkspace(wsId);
}

function onTabContextMenu(event: { x: number; y: number; viewId: string; anchor?: HTMLElement }): void {
  store.showContextMenu(event.x, event.y, event.viewId, event.anchor);
}

function onEditTab(viewId: string): void {
  const tab = store.workspaceTabs.find((item) => item.id === viewId);
  if (tab?.type === "jira" && tab.jiraViewId && tab.jiraViewId !== "issues") {
    store.openDialog("TextInputDialog", {
      eyebrow: "Jira",
      title: "Rename saved view",
      label: "View name",
      value: tab.title,
      submitLabel: "Save name",
      onCancel: store.closeDialog,
      onSubmit: async (title: string) => {
        await store.renameJiraWorkspaceView(viewId, title);
        store.closeDialog();
      },
    });
    return;
  }
  store.editTabWithDialog(viewId);
}

function toggleMobileTabPicker(event: MouseEvent): void {
  if (mobileTabOpen.value) {
    mobileTabOpen.value = false;
    return;
  }
  const trigger = event.currentTarget as HTMLElement | null;
  mobileTabDropdownTop.value = trigger ? Math.round(trigger.getBoundingClientRect().bottom + 4) : null;
  mobileTabOpen.value = true;
}

// The tab list stays open under a row's action menu, so the first tap outside
// only dismisses the menu (its own outside-click handler) and keeps the list.
function onMobileTabBackdrop(): void {
  if (store.contextMenu) return;
  mobileTabOpen.value = false;
}

function onMobileTabMenu(event: MouseEvent | KeyboardEvent, viewId: string): void {
  const btn = (event.currentTarget || event.target) as HTMLElement;
  if (store.contextMenu?.anchor === btn) {
    store.hideContextMenu();
    return;
  }
  const rect = btn.getBoundingClientRect();
  store.showContextMenu(rect.left, rect.bottom + 4, viewId, btn);
}

function onToggleTabPicker(event: MouseEvent): void {
  if (tabPickerAnchor.value) {
    tabPickerAnchor.value = null;
  } else {
    const btn = (event.target ?? event.currentTarget) as Element | null;
    tabPickerAnchor.value = btn ? btn.getBoundingClientRect() : null;
  }
}

async function onToolbarOpenJiraBoardChooser(): Promise<void> {
  const workspaceId = store.jiraBoardChooserRequest?.workspaceId;
  if (!workspaceId || store.activeWorkspace?.kind !== "jira") return;
  await store.activateView(`jira:${workspaceId}`);
}

function onOpenLayoutPicker(event: MouseEvent): void {
  if (store.layoutPickerAnchor) {
    store.hideLayoutPicker();
    return;
  }
  const btn = (event.target ?? event.currentTarget) as Element | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  store.showLayoutPicker((btn ? btn.getBoundingClientRect() : null) as any);
}

// Pull-up-to-refresh visual ack. The terminal controller dispatches
// `strideterm:manual-refresh` when the user swipes past the buffer
// bottom; we flash a banner for ~1.2 s so the gesture has a visible
// confirmation. The actual state refetch is owned by transport.refresh().
const showRefreshBanner = ref(false);
let refreshBannerTimer = 0;
function onManualRefreshEvent(): void {
  showRefreshBanner.value = true;
  window.clearTimeout(refreshBannerTimer);
  refreshBannerTimer = window.setTimeout(() => {
    showRefreshBanner.value = false;
  }, 1200);
}

async function launchCommander(newWindow: boolean) {
  if (store.dialogLayers.length || document.querySelector("dialog[open]")) return;
  try {
    await openCommander(store, newWindow);
    sidebarOpen.value = false;
  } catch (error) {
    notifStore.showError("Could not open Commander", error);
  }
}

if (!peerWindow && typeof window.strideterm?.createWindow === "function")
  provide(commanderWindowKey, () => launchCommander(true));

function handleMenu(action: MenuAction) {
  if (store.dialogLayers.length || document.querySelector("dialog[open]")) return;
  switch (action) {
    case "commander":
      return launchCommander(false);
    case "commander-window":
      return launchCommander(true);
    case "workspace":
      return store.openNewWorkspaceFlow();
    case "settings":
      return store.openSettingsDialog();
    case "help":
      return store.openHelpDialog();
    case "sidebar":
      return toggleSidebarCollapse();
    default: {
      // A panel hidden behind the dashboard must not copy or delete anything.
      const commander = store.dashboardOpen ? null : document.querySelector<HTMLElement>("[data-active-files] .fc");
      if (!commander || document.querySelector('[aria-modal="true"], dialog[open]')) {
        notifStore.showError("Commander", "Focus a Commander panel first.");
        return;
      }
      const alias = Object.hasOwn(macCommanderCommands, action)
        ? macCommanderCommands[action as keyof typeof macCommanderCommands]
        : null;
      commander.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: alias?.key ?? action,
          metaKey: !!alias,
          altKey: action === "move",
          bubbles: true,
          cancelable: true,
        }),
      );
    }
  }
}

let unsubscribeMenu: (() => void) | undefined;
if (window.strideterm?.startupFlags?.commander) {
  let launched = false;
  watch(
    () => store.payload && !(store.payload.meta as { bootstrap?: boolean } | undefined)?.bootstrap,
    (ready) => {
      if (!ready || launched) return;
      launched = true;
      void launchCommander(false);
    },
    { immediate: true, flush: "post" },
  );
}

onMounted(() => {
  updateMobileKeyboardVisible();
  mobileKeyboardObserver = new MutationObserver(updateMobileKeyboardVisible);
  mobileKeyboardObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
  window.addEventListener("focusin", onMobileKeyboardFocusIn);
  window.addEventListener("focusout", onMobileKeyboardFocusOut);
  const savedWidth = readSidebarWidth();
  if (savedWidth && frameRef.value) {
    frameRef.value.style.setProperty("--sidebar-width", `${savedWidth}px`);
  }
  const savedDockWidth = readNotificationDockWidth();
  if (savedDockWidth && frameRef.value) {
    frameRef.value.style.setProperty("--notif-dock-width", `${savedDockWidth}px`);
  }
  window.addEventListener("open-tab-picker", onOpenTabPickerEvent);
  window.addEventListener("strideterm:manual-refresh", onManualRefreshEvent);
  // Explicit New Window menu action or Ctrl+Shift+N from main process → open the new-window profile picker
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window as any).strideterm?.onNewWindowShortcut?.(() => {
    store.openNewWindowModal();
  });

  // Main asks "really close the last window?" when workspaces or running
  // task agents would be lost. Show our ConfirmDialog and reply via IPC —
  // until we respond, the close stays prevented in main.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const api = (window as any).strideterm;
  unsubscribeMenu = window.strideterm?.onMenuAction?.(handleMenu);
  api?.onConfirmCloseRequest?.((payload: ConfirmCloseRequest) => {
    const installingUpdate = payload.reason === "install-update";
    const lines: string[] = [];
    if (payload.runningTaskCount > 0) {
      const names = payload.runningTaskWorkspaceNames.slice(0, 5).join(", ");
      const extra =
        payload.runningTaskWorkspaceNames.length > 5 ? `, +${payload.runningTaskWorkspaceNames.length - 5} more` : "";
      lines.push(
        `${payload.runningTaskCount} task agent${payload.runningTaskCount === 1 ? "" : "s"} still running: ${names}${extra}.`,
      );
    }
    if (payload.workspaceCount > 0) {
      lines.push(
        `${payload.workspaceCount} workspace${payload.workspaceCount === 1 ? "" : "s"} will be closed and any running terminals killed.`,
      );
    }
    lines.push(
      installingUpdate ? "Restart strIDEterm to install the update?" : "Are you sure you want to quit strIDEterm?",
    );
    const respond = (confirmed: boolean) => {
      store.closeDialog();
      try {
        void api?.respondConfirmClose?.(confirmed);
      } catch {
        // Best-effort — if IPC is torn down we drop silently.
      }
    };
    store.openDialog("ConfirmDialog", {
      eyebrow: installingUpdate ? "Update" : "Quit",
      title: installingUpdate ? "Restart strIDEterm?" : "Close strIDEterm?",
      message: lines.join("\n\n"),
      confirmLabel: installingUpdate ? "Restart and install" : "Quit anyway",
      cancelLabel: installingUpdate ? "Keep working" : "Keep open",
      danger: true,
      onConfirm: () => respond(true),
      onCancel: () => respond(false),
    });
  });
});

onUnmounted(() => {
  unsubscribeMenu?.();
  unmounted = true;
  unsubscribeAppUpdate?.();
  mobileKeyboardObserver?.disconnect();
  document.documentElement.classList.remove("mobile-keyboard-open");
  cancelAnimationFrame(revealFieldFrame);
  window.removeEventListener("focusin", onMobileKeyboardFocusIn);
  window.removeEventListener("focusout", onMobileKeyboardFocusOut);
  window.removeEventListener("open-tab-picker", onOpenTabPickerEvent);
  window.removeEventListener("strideterm:manual-refresh", onManualRefreshEvent);
  window.clearTimeout(refreshBannerTimer);
});

function onOpenTabPickerEvent(event: Event): void {
  const detail = (event as CustomEvent).detail as { anchorRect?: DOMRect } | undefined;
  tabPickerAnchor.value = detail?.anchorRect ?? null;
}

onErrorCaptured((err, instance: ComponentPublicInstance | null, info) => {
  console.error(
    `[ErrorBoundary] Unhandled error in ${(instance as any)?.$options?.name || "component"} (${info}):`, // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: Vue internal $options is not fully typed
    err,
  );
  return false;
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const hostKeyWarning = computed(() => sshStore.hostKeyWarning as any);

if (api?.reportDashboardOpen && api.setDashboardBackHandler) {
  const canReturnToWorkspace = computed(() => store.dashboardOpen && !!store.dashboardReturnWorkspace);
  watch(canReturnToWorkspace, (open) => api.reportDashboardOpen?.(open), { immediate: true, flush: "sync" });
  onMounted(() =>
    api.setDashboardBackHandler?.(() => {
      if (!canReturnToWorkspace.value) return;
      const dialog = Array.from(document.querySelectorAll<HTMLDialogElement>("dialog[open]")).at(-1);
      if (dialog) {
        if (typeof dialog.requestClose === "function") dialog.requestClose();
        else if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
        return;
      }
      if (store.contextMenu) return store.hideContextMenu();
      if (store.layoutPickerAnchor) return store.hideLayoutPicker();
      if (sessionNavigator.value) {
        void closeSessionNavigator();
        return;
      }
      const overlay = document.querySelector(
        '.ssh-auth-prompt, .ssh-host-key-warning, .jira-header-search__panel[role="dialog"]',
      );
      if (overlay || store.overlay || document.querySelector(".dashboard-hover-card")) {
        // Target only the overlay or window-level handlers so a hidden terminal never receives Escape.
        (overlay ?? document.body).dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
        return;
      }
      if (sidebarOpen.value) return closeSidebar();
      if (notifStore.panelOpen && !notifStore.pinned) return notifStore.closePanel();
      store.dashboardOpen = false;
    }),
  );
  onUnmounted(() => {
    api.setDashboardBackHandler?.(null);
    api.reportDashboardOpen?.(false);
  });
}

useGlobalEvents();
const inboxCount = useAttentionSync(api as Transport);
usePeerWindowAttention(inboxCount);
useKeyboardShortcuts(api as Transport, {
  onQuickOpen: () => openSearch("sessions", "shortcut"),
  onNewWorkspace: () => store.openNewWorkspaceFlow(),
});
useSidebarResize(frameRef, sidebarRef);
useNotificationDockResize(frameRef);
</script>

<style>
.frame--settings {
  grid-template: minmax(0, 1fr) / minmax(0, 1fr);
}
.workspace-dock {
  display: contents;
}
.splash {
  height: 100vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  background: #141416;
  gap: 20px;
  padding: 20px;
}
.splash__logo {
  max-width: 480px;
  width: 90%;
  border-radius: 8px;
  opacity: 0.92;
}
.splash__caption {
  margin: 0;
  color: rgba(255, 255, 255, 0.6);
  font-size: 13px;
}
.splash__progress {
  width: 220px;
  height: 3px;
  background: rgba(255, 255, 255, 0.08);
  border-radius: 2px;
  overflow: hidden;
}
.splash__bar {
  height: 100%;
  width: 0%;
  background: #ffa424;
  border-radius: 2px;
  animation: splash-fill 28s cubic-bezier(0.1, 0.4, 0.2, 1) forwards;
}
@keyframes splash-fill {
  0% {
    width: 0%;
  }
  15% {
    width: 30%;
  }
  40% {
    width: 55%;
  }
  70% {
    width: 78%;
  }
  90% {
    width: 90%;
  }
  100% {
    width: 97%;
  }
}

/* Pull-up-to-refresh banner. Sits at the top of the viewport so it doesn't
   overlap the just-bottom area the user was swiping. The spinner glyph
   rotates while visible to make the ack feel like work-in-progress.
   `env(safe-area-inset-top)` keeps the banner below an iPhone notch /
   Dynamic Island instead of disappearing under it. */
.manual-refresh-banner {
  position: fixed;
  top: calc(12px + env(safe-area-inset-top, 0px));
  left: 50%;
  transform: translateX(-50%);
  z-index: 10000;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--panel), #000 20%);
  border: 1px solid var(--accent);
  color: var(--text);
  font-size: 13px;
  font-weight: 600;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
  pointer-events: none;
}
.manual-refresh-banner__spinner {
  display: inline-block;
  color: var(--accent);
  font-size: 15px;
  animation: refresh-spin 0.8s linear infinite;
}
@keyframes refresh-spin {
  to {
    transform: rotate(360deg);
  }
}
.refresh-banner-enter-active,
.refresh-banner-leave-active {
  transition:
    opacity 0.15s ease,
    transform 0.15s ease;
}
.refresh-banner-enter-from,
.refresh-banner-leave-to {
  opacity: 0;
  transform: translate(-50%, -8px);
}
.refresh-banner-enter-to,
.refresh-banner-leave-from {
  opacity: 1;
  transform: translate(-50%, 0);
}
</style>
