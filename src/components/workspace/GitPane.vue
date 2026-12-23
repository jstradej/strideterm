<template>
  <div class="workspace-pane__body workspace-pane__body--git">
    <PaneShell
      v-if="showHeader"
      :title="headerTitle"
      :status="headerStatus"
      :actions="headerActions"
      @action="onHeaderAction"
    />
    <div
      v-if="isLoadingSnapshot || (isSummaryOnly && !refreshError)"
      class="git-view git-view--loading"
      aria-busy="true"
    >
      <div class="git-view__toolbar git-view__loading-toolbar" aria-hidden="true">
        <span class="git-view__loading-chip git-view__loading-chip--branch"></span>
        <span class="git-view__loading-chip git-view__loading-chip--worktree"></span>
        <span class="git-view__loading-chip git-view__loading-chip--action"></span>
      </div>
      <nav class="git-tabs git-view__loading-tabs" aria-hidden="true">
        <span class="git-view__loading-tab"></span>
        <span class="git-view__loading-tab"></span>
        <span class="git-view__loading-tab"></span>
        <span class="git-view__loading-tab"></span>
      </nav>
      <section class="git-view__panel git-view__loading-panel">
        <Spinner size="md" :label="isSummaryOnly ? 'Loading Git details…' : 'Loading Git workspace…'" />
        <p class="git-view__loading-caption" aria-hidden="true">
          {{ isSummaryOnly ? "Loading Git details…" : "Loading Git workspace…" }}
        </p>
      </section>
      <span class="git-view__loading-mobile-trigger git-view__loading-mobile-trigger--tabs" aria-hidden="true"></span>
      <span
        class="git-view__loading-mobile-trigger git-view__loading-mobile-trigger--actions"
        aria-hidden="true"
      ></span>
    </div>
    <div v-else-if="!snapshot?.available" class="terminal-empty">
      <p>{{ refreshError ? "Git refresh failed" : "Git workspace is unavailable" }}</p>
      <small>{{ refreshError || snapshot?.error || "This workspace is not inside a Git repository." }}</small>
      <button
        v-if="refreshError || snapshot?.error"
        type="button"
        class="button button--ghost button--small"
        @click="onRefresh"
      >
        Retry Git refresh
      </button>
    </div>
    <div
      v-else
      class="git-view"
      :class="{
        'git-view--menu-open': isMobile && menuOpen,
        'git-view--tabs-menu-open': isMobile && tabsMenuOpen,
        'git-view--notice': snapshot?.refreshError,
      }"
    >
      <div
        v-if="snapshot?.refreshError"
        class="git-view__notice git-view__notice--error git-view__refresh-error"
        role="status"
      >
        <span class="git-view__notice-text">
          <strong>Showing the last available Git data.</strong>
          {{ snapshot.refreshError }}
        </span>
        <button type="button" class="button button--ghost button--small" @click="onRefresh">Retry</button>
      </div>
      <button
        v-if="isMobile"
        type="button"
        class="git-view__tabs-trigger"
        :aria-expanded="tabsMenuOpen"
        :aria-label="tabsMenuOpen ? 'Close tabs menu' : 'Open tabs menu'"
        @click="toggleTabsMenu"
      >
        <span class="git-view__tabs-trigger__label">{{ activeTabInfo.label }}</span>
        <span v-if="activeTabInfo.badge" class="git-tabs__badge">{{ activeTabInfo.badge }}</span>
        <span class="disclosure-chevron disclosure-chevron--down git-view__tabs-trigger__caret" aria-hidden="true" />
      </button>
      <button
        v-if="isMobile"
        type="button"
        class="git-view__menu-trigger"
        :aria-expanded="menuOpen"
        :aria-label="menuOpen ? 'Close actions menu' : 'Open actions menu'"
        @click="toggleActionsMenu"
      >
        <span class="git-view__menu-trigger__dot" aria-hidden="true">⋮</span>
        <span>{{ menuOpen ? "Close" : "Actions" }}</span>
      </button>
      <div
        v-if="isMobile && (menuOpen || tabsMenuOpen)"
        class="git-view__menu-backdrop"
        aria-hidden="true"
        @click="closeAllMenus"
      ></div>
      <div class="git-view__toolbar" @click="onToolbarClick">
        <div class="git-view__summary">
          <!-- Branch chip — detached HEAD gets special styling -->
          <span :class="['workspace-chip', isDetachedHead && 'workspace-chip--warn']">
            <strong>{{ isDetachedHead ? `detached HEAD @ ${snapshot.branch}` : snapshot.branch }}</strong>
            <template v-if="!isDetachedHead"> branch</template>
          </span>
          <span :class="['workspace-chip', isLinkedWorktree && 'workspace-chip--alert']">
            <strong>{{ snapshot.isMainWorktree ? "main" : "linked" }}</strong> worktree
          </span>
          <details class="git-view__repo-details">
            <summary aria-label="Show full repository path and working branch">Details</summary>
            <dl class="git-view__repo-details-panel">
              <dt>Repository path</dt>
              <dd>{{ activeRootPath || snapshot.root }}</dd>
              <dt>Working branch</dt>
              <dd>{{ snapshot.branch || "Detached HEAD" }}</dd>
            </dl>
          </details>
          <details v-if="githubRepository && !isMobile" class="git-view__repo-details" @keydown.esc="closeGitHubMenu">
            <summary>GitHub</summary>
            <div class="git-view__repo-details-panel git-view__github-actions">
              <button type="button" class="button button--ghost" @click="openGitHubPullRequestTab">Pull Request</button>
              <a class="button button--ghost" :href="githubRepository.webUrl" target="_blank" rel="noopener noreferrer">
                Open on GitHub
              </a>
              <button
                v-for="project in githubRepository.projects"
                :key="`${project.projectId}:${project.viewId || ''}`"
                type="button"
                class="button button--ghost"
                @click="openGitHubProject(project)"
              >
                {{ project.viewName || project.title }}
              </button>
            </div>
          </details>
          <!-- ahead/behind only when upstream exists -->
          <template v-if="snapshot.upstream">
            <span v-if="snapshot.aheadCount > 0" class="workspace-chip">
              <strong>{{ snapshot.aheadCount }}</strong> ahead
            </span>
            <span v-if="snapshot.behindCount > 0" class="workspace-chip">
              <strong>{{ snapshot.behindCount }}</strong> behind
            </span>
          </template>
          <!-- no-upstream / no-remote contextual chips -->
          <span
            v-if="!snapshot.upstream && remoteCount > 0 && !showAllActions"
            class="workspace-chip workspace-chip--muted"
          >
            no upstream
          </span>
          <span v-if="remoteCount === 0 && !showAllActions" class="workspace-chip workspace-chip--muted">
            no remote
          </span>
          <!-- dirty badge only when actually dirty -->
          <span v-if="snapshot.dirty" class="workspace-chip">
            <strong>{{ snapshot.dirtyCount }}</strong> dirty
          </span>
          <span v-if="operation.inProgress" class="workspace-chip workspace-chip--alert">
            <strong>{{ operation.kind }}</strong> in progress
          </span>
          <span v-if="longGitOperation" class="workspace-chip workspace-chip--alert" role="status">
            <strong>{{ longGitOperation.kind.replace("git.", "") }}</strong> in progress
          </span>
          <button
            v-if="hasConflictsTab"
            type="button"
            class="workspace-chip workspace-chip--alert"
            aria-label="Open conflict resolution"
            @click="openConflictTool"
          >
            Resolve conflicts <strong>{{ operation.conflicts?.length || "" }}</strong>
          </button>
        </div>
        <div class="git-view__actions">
          <template v-if="githubRepository && isMobile">
            <button
              type="button"
              class="button button--ghost"
              @click="
                selectGitTab('pr');
                closeAllMenus();
              "
            >
              Pull Request
            </button>
            <a class="button button--ghost" :href="githubRepository.webUrl" target="_blank" rel="noopener noreferrer">
              Open on GitHub
            </a>
            <button
              v-for="project in githubRepository.projects"
              :key="`${project.projectId}:${project.viewId || ''}`"
              type="button"
              class="button button--ghost"
              @click="openGitHubProject(project)"
            >
              {{ project.viewName || project.title }}
            </button>
          </template>
          <!-- Repo picker (multi-root workspaces only) — inline with actions, compact -->
          <label v-if="showRepoPicker" class="git-repo-picker">
            <span class="git-repo-picker__label">Repo</span>
            <CustomSelect
              class="git-repo-picker__select"
              :model-value="activeRootPath"
              :options="repoPickerOptions"
              @change="onRootChange"
            />
            <span class="git-repo-picker__hint">{{ gitRoots.length }}</span>
          </label>
          <!-- Refresh: always visible, never primary. Stays clickable even while
               another action is busy so it doubles as the recovery hatch for a
               wedged UI (refreshGit drops stuck busy/pending state). -->
          <button
            type="button"
            data-testid="refresh-button"
            :class="['button', 'button--ghost', gitUi.busyAction === 'refresh' && 'button--busy']"
            :disabled="gitUi.busyAction === 'refresh'"
            title="Re-read this repository's branch, ahead/behind counts, dirty list, worktrees, and tags from disk. Also clears a stuck/in-progress action so a frozen view recovers. No network operations. Also reloads the commit history."
            @click="onRefresh"
          >
            {{ gitUi.busyAction === "refresh" ? "Refreshing…" : "Refresh" }}
          </button>

          <!-- Fetch: hidden when no remotes (UC-8), never primary -->
          <button
            v-if="showFetch"
            type="button"
            data-testid="fetch-button"
            :class="['button', 'button--ghost', gitUi.busyAction === 'fetch' && 'button--busy']"
            :disabled="!!gitUi.busyAction || !!gitUi.pendingAction || operation.inProgress || !!longGitOperation"
            title="git fetch — download remote refs and tags from origin so the ahead/behind counts update. Working tree, current branch, and uncommitted changes are not touched."
            @click="gitUiStore.gitFetch(workspaceId)"
          >
            {{ gitUi.busyAction === "fetch" ? "Fetching…" : "Fetch" }}
          </button>

          <!-- Pull: hidden when no upstream (UC-1, UC-9) unless showAllActions.
               A split button, not a plain one: when the branch has DIVERGED,
               `git pull --ff-only` cannot succeed, so the main action becomes
               the persisted rebase/merge strategy against the upstream and the
               label says which. The caret is only for overriding that. -->
          <GitStrategySplitButton
            v-if="showPull"
            :strategy="updateStrategy"
            :main-label="pullLabel"
            :main-title="pullTooltip"
            :disabled="pullDisabled"
            :busy="gitUi.busyAction === 'pull'"
            :primary="pullIsPrimary"
            main-testid="pull-button"
            caret-testid="pull-strategy-caret"
            caret-title="Choose what Pull does when the branch has diverged (rebase or merge)"
            :options="pullStrategyOptions"
            @run="onPullClick"
            @update:strategy="onPullStrategyChange"
          />

          <!-- Push: hidden when detached/no-remotes (structural impossibility) -->
          <button
            v-if="showPush"
            type="button"
            data-testid="push-button"
            :class="[
              'button',
              pushIsPrimary ? '' : 'button--ghost',
              isDiverged && 'button--danger',
              (gitUi.busyAction === 'push' || gitUi.busyAction === 'force-push') && 'button--busy',
            ]"
            :disabled="pushDisabled"
            :title="pushTooltip"
            @click="onPushClick"
          >
            {{
              gitUi.busyAction === "force-push"
                ? "Force pushing…"
                : gitUi.busyAction === "push"
                  ? "Pushing…"
                  : pushLabel
            }}
          </button>

          <!-- New worktree: hidden when commitCount === 0 (UC-7) unless showAllActions -->
          <button
            v-if="showNewWorktree"
            type="button"
            data-testid="new-worktree-button"
            class="button button--ghost"
            :disabled="!!gitUi.busyAction || !!gitUi.pendingAction || operation.inProgress"
            title="Open the worktree dialog — create a new git worktree off this repository on a new or existing branch and open it as its own workspace, so the main checkout stays untouched."
            @click="onCreateWorktree"
          >
            New worktree
          </button>

          <CustomSelect
            v-if="availableConnections.length"
            class="git-branch-select"
            :model-value="activeConnectionId"
            :options="connectionOptions"
            @change="onConnectionChange"
          />
        </div>
      </div>

      <!-- Tab nav -->
      <nav class="git-tabs git-tabs--new subtabs" role="tablist" aria-label="Git sections">
        <button
          v-for="tab in integratedTabs"
          :key="tab.id"
          type="button"
          role="tab"
          :aria-selected="tab.id === activeGitTabId ? 'true' : 'false'"
          :class="[
            'git-tabs__item',
            'subtabs__tab',
            tab.id === activeGitTabId && 'git-tabs__item--active subtabs__tab--active',
          ]"
          @click="selectGitTab(tab.id)"
        >
          {{ tab.label }}<span v-if="tab.badge" class="git-tabs__badge">{{ tab.badge }}</span>
        </button>
      </nav>

      <section
        role="tabpanel"
        :class="['git-view__panel', 'subtabs-panel', isSwitchingRepo && 'git-view__panel--busy']"
        style="min-height: 0; overflow: auto; display: flex; flex-direction: column"
      >
        <div v-if="isSwitchingRepo" class="git-view__overlay" aria-hidden="true">
          <div class="git-view__spinner"></div>
        </div>
        <!-- ===== Branch tab ===== -->
        <GitBranchTab
          v-if="activeGitTabId === 'branch'"
          :workspace-id="workspaceId"
          :snapshot="snapshot"
          :git-ui="gitUi"
          :profile-id="workspace?.profileId || 'default'"
          :operation="operation"
          :long-git-operation="longGitOperation"
          :workspaces="workspaces"
          :is-empty-repo="isEmptyRepo"
          :has-no-remote="hasNoRemote"
          :show-all-actions="showAllActions"
          :is-diverged="isDiverged"
          :push-target-branch="pushTargetBranch"
          :review-link="reviewLink"
          :is-linked-worktree="isLinkedWorktree"
          :push-remote="pushRemote"
          :show-stash-card="showStashCard"
          :show-merge-back="showMergeBack"
          :effective-base-branch="effectiveBaseBranch"
          :base-branch-options="baseBranchOptions"
          :default-branch="defaultBranch"
          :default-remote="defaultRemote"
          :remote-names="remoteNames"
        />

        <!-- ===== Branches tab (JetBrains-style branch list) ===== -->
        <GitBranchesTab
          v-else-if="activeGitTabId === 'history' || activeGitTabId === 'branches'"
          :workspace-id="workspaceId"
          :snapshot="snapshot"
          :git-ui="gitUi"
          :active-root-path="activeRootPath"
          :profile-id="workspace?.profileId || 'default'"
          :review-provider="reviewProvider"
          :review-connection-id="reviewConnectionId"
          :active-connection-id="activeConnectionId"
          :base-branch="effectiveBaseBranch"
          :compare="compare"
          :base-branch-options="baseBranchOptions"
          :remote-names="remoteNames"
          :compact-history="activeGitTabId === 'history'"
        />

        <!-- ===== Changes tab ===== -->
        <GitChangesTab
          v-else-if="activeGitTabId === 'changes'"
          :workspace-id="workspaceId"
          :snapshot="snapshot"
          :git-ui="gitUi"
          :operation="operation"
          :active-root-path="activeRootPath"
          :is-detached-head="isDetachedHead"
          :new-view="true"
        />

        <!-- ===== Stashes tab ===== -->
        <GitStashesTab
          v-else-if="activeGitTabId === 'stashes'"
          :workspace-id="workspaceId"
          :snapshot="snapshot"
          :active-root-path="activeRootPath"
        />

        <!-- ===== Conflicts tab (only while an operation has conflicts) ===== -->
        <GitConflictsTab
          v-else-if="activeGitTabId === 'conflicts'"
          :workspace-id="workspaceId"
          :root-path="activeRootPath"
        />

        <!-- ===== Pull Request tab ===== -->
        <GitPullRequestTab
          v-else-if="activeGitTabId === 'pr'"
          :workspace-id="workspaceId"
          :snapshot="snapshot"
          :git-ui="gitUi"
          :base-branch="baseBranch"
          :has-no-remote="hasNoRemote"
          :review-provider="reviewProvider"
          :review-connection-id="reviewConnectionId"
          :active-connection-id="githubRepository ? githubRepository.connectionId : activeConnectionId"
          :active-connection-label="githubRepository ? githubRepository.connectionLabel : activeConnectionLabel"
          :github-repository="githubRepository?.slug"
          :github-repository-url="githubRepository?.webUrl"
          :github-link-root-path="activeRootPath"
          :github-tracking-source="githubRepository?.trackingSource"
          :github-search-repositories="githubRepository?.searchRepositories"
          :linked-git-hub-pr="linkedGitHubPr"
          :saved-git-hub-pr-link="savedGitHubPrLink"
          :jira-routes="jiraIssueLinkRoutes.routes.value"
        />

        <!-- ===== Worktrees tab ===== -->
        <template v-else-if="activeGitTabId === 'worktrees'">
          <div class="git-section">
            <article class="git-card git-card--worktrees">
              <div class="git-worktrees__context">
                <strong>{{ snapshot.isMainWorktree ? "Main worktree" : "Linked worktree" }}</strong>
                <span :title="snapshot.worktreePath || snapshot.root">{{
                  snapshot.worktreePath || snapshot.root
                }}</span>
              </div>
              <GitWorktreeList
                :snapshot="snapshot"
                :workspaces="workspaces"
                :workspace-id="workspaceId"
                :active-root-path="activeRootPath"
                :git-ui="gitUi"
                :push-remote="pushRemote"
              />
            </article>
            <!-- Result banners must render here too — without this, Delete on
              the Worktrees tab reports its outcome only on the Branch tab.
              (Confirms are a pane-level modal, no longer tied to this card.) -->
            <GitOperationCard :snapshot="snapshot" :workspace-id="workspaceId" :git-ui="gitUi" />
          </div>
        </template>

        <!-- ===== Bulk tab (multi-repo only) ===== -->
        <template v-else-if="activeGitTabId === 'bulk'">
          <BulkRepoTable
            :roots-snapshots="allRootsSnapshots"
            :workspace-id="props.workspaceId"
            :on-fetch-all="onBulkFetchAll"
            :on-pull-all="onBulkPullAll"
            :on-refresh-root="onBulkRefreshRoot"
            :on-pull-root="onBulkPullRoot"
            :on-reveal-root="onBulkRevealRoot"
          />
        </template>
      </section>
    </div>

    <!-- Git action confirm — a blocking yes/no decision surfaces as a modal,
      not an inline banner that can sit outside the viewport. -->
    <Teleport to="body">
      <!-- Use the global `.overlay` class (fixed, full-screen, centered, z-index
        above the workspace grid). The previous `dialog-overlay` class was only
        defined as a *scoped* style inside the Docker components, so here it had
        no CSS at all — the confirm mounted unstyled at the end of <body> and was
        invisible ("press button, nothing happens"). -->
      <div v-if="pendingAction" class="overlay">
        <ConfirmDialog
          eyebrow="Confirm action"
          :title="pendingConfirmTitle"
          :message="pendingConfirmMessage"
          :confirm-label="pendingAction.confirmLabel || 'Confirm'"
          :cancel-label="pendingAction.cancelLabel || 'Cancel'"
          :danger="pendingAction.severity === 'danger'"
          @confirm="gitUiStore.gitConfirmAction(workspaceId)"
          @cancel="gitUiStore.clearPendingGitAction(workspaceId)"
        />
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from "vue";
import { useAppStore } from "../../stores/app.js";
import { useGitUiStore } from "../../stores/git-ui.js";
import PaneShell from "../layout/PaneShell.vue";
import GitBranchTab from "./git/GitBranchTab.vue";
import GitBranchesTab from "./git/GitBranchesTab.vue";
import GitChangesTab from "./git/GitChangesTab.vue";
import GitStashesTab from "./git/GitStashesTab.vue";
import GitConflictsTab from "./git/GitConflictsTab.vue";
import GitPullRequestTab from "./git/GitPullRequestTab.vue";
import GitWorktreeList from "./git/GitWorktreeList.vue";
import GitOperationCard from "./git/GitOperationCard.vue";
import GitStrategySplitButton from "./git/GitStrategySplitButton.vue";
import type { StrategyOption, UpdateStrategy } from "./git/update-strategy.js";
import BulkRepoTable from "./git/BulkRepoTable.vue";
import ConfirmDialog from "../dialogs/ConfirmDialog.vue";
import CustomSelect from "../common/CustomSelect.vue";
import Spinner from "../common/Spinner.vue";
import { useMobileShellMenus } from "../../composables/useMobileShellMenus.js";
import { useResourceInterest } from "../../composables/useResourceInterest.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { rlog } from "../../lib/renderer-log.js";
import { userFacingMessage } from "../../lib/error-message.js";
import type { ReviewProviderId } from "../../../electron/shared/review-providers.js";
import type { SavedGitHubProject } from "../../../electron/shared/github-project.js";
import { useGitHubProjectsNavigation } from "../../stores/github-projects-navigation.js";
import { parseGitHubRepositoryRemote } from "../../../electron/shared/github-repository-remote.js";
import { gitHubWorkItemOrigin } from "../../../electron/shared/github-work-item.js";
import {
  gitHubWorkspacePullRequestUrl,
  type GitHubWorkspacePullRequest,
} from "../../../electron/shared/github-workspace-pr.js";
import { isManagedReviewBranch } from "../../../electron/shared/review-source-identity.js";
import { useJiraIssueLinkRoutes } from "../../composables/useJiraIssueLinkRoutes.js";

const props = withDefaults(defineProps<{ workspaceId: string; showHeader?: boolean }>(), { showHeader: false });

const appStore = useAppStore();
const gitUiStore = useGitUiStore();
const jiraIssueLinkRoutes = useJiraIssueLinkRoutes(
  appStore.getApi(),
  computed(() => String(appStore.myActiveProfileId || "default")),
);
// Declare interest in this workspace's git detail so the remote client fetches
// and keeps the full snapshot current while the Git pane is mounted.
useResourceInterest(() => (props.workspaceId ? `git:${props.workspaceId}` : null));
const { isMobile, menuOpen, tabsMenuOpen, toggleActionsMenu, toggleTabsMenu, closeAllMenus, onTabClick } =
  useMobileShellMenus({
    onSelectTab: (id) => selectGitTab(id),
  });

function onToolbarClick(e: MouseEvent) {
  if (!isMobile.value || !menuOpen.value) return;
  const target = e.target as Element | null;
  if (!target) return;
  // CustomSelect renders its dropdown via Teleport; clicking its trigger
  // shouldn't dismiss the actions menu.
  if (target.closest(".custom-select")) return;
  if (target.closest("button")) menuOpen.value = false;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: git snapshot is an open-ended server JSON blob; typed in shared types but indexed dynamically here
const snapshot = computed<Record<string, any> | null>(
  () => appStore.getActiveGitSnapshot(props.workspaceId) as Record<string, any> | null, // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT
);
// No snapshot yet: either the first inspect is still running (no summary either)
// or, on remote, the detail fetch is pending behind a known-available summary.
const isLoadingSnapshot = computed(() => {
  const summary = appStore.getGitSummary(props.workspaceId);
  const coldRefresh = (snapshot.value || summary)?.refreshing === true && !(snapshot.value || summary)?.available;
  return !refreshError.value && (coldRefresh || (snapshot.value == null && summary?.available !== false));
});
const isSummaryOnly = computed(() =>
  snapshot.value
    ? Boolean(snapshot.value.summaryOnly)
    : Boolean(appStore.getGitSummary(props.workspaceId)?.summaryOnly),
);
const refreshError = computed(() =>
  String(
    snapshot.value?.refreshError ||
      snapshot.value?.error ||
      appStore.getGitSummary(props.workspaceId)?.refreshError ||
      appStore.getGitSummary(props.workspaceId)?.error ||
      "",
  ),
);
const gitUi = computed(() => gitUiStore.get(props.workspaceId));

function onRefresh() {
  return gitUiStore.refreshGit(props.workspaceId);
}
const workspaces = computed(() => appStore.filteredWorkspaces);

const workspace = computed(() => (appStore.filteredWorkspaces || []).find((ws) => ws.id === props.workspaceId));
type RunningGitOperation = { profileId: string; workspaceId?: string; rootPath?: string; kind: string };
// A PR link is context, not a capability gate: every Git action is available,
// and the runtime inspects the real checkout state for each one. What the link
// does change is where the PR-targeted actions go (Push → the PR's source
// branch, Rebase → its target) while the checkout is on the PR's branch.
const reviewLink = computed(() => {
  const review = workspace.value?.review;
  if (!review?.prKey) return null;
  return {
    pullRequestId: review.pullRequest?.id ?? review.pullRequest?.number ?? "",
    sourceBranch: String(review.pullRequest?.sourceRefName || "").replace(/^refs\/heads\//, ""),
    targetBranch: String(review.pullRequest?.targetRefName || "").replace(/^refs\/heads\//, ""),
    role: review.role || "",
  };
});

// Multi-repo computed values
const gitRoots = computed(() => workspace.value?.gitRoots || []);
const isMultiRepo = computed(() => gitRoots.value.length >= 2);
const showRepoPicker = computed(() => isMultiRepo.value);
const activeRootPath = computed(() => {
  const configuredRoots = gitRoots.value;
  const preferredRoot =
    gitUiStore.getActiveRoot(props.workspaceId) || workspace.value?.activeRootPath || snapshot.value?.rootPath || "";
  if (preferredRoot && (!configuredRoots.length || configuredRoots.includes(preferredRoot))) return preferredRoot;
  return configuredRoots[0] || workspace.value?.cwd || "";
});
const gitInterestViewId = `git-pane-${crypto.randomUUID()}`;
let currentGitInterest: { workspaceId: string; rootPath: string } | null = null;
let gitInterestGeneration = 0;
const stopGitInterestWatch = watch(
  () => ({ workspaceId: props.workspaceId, rootPath: activeRootPath.value }),
  (next) => {
    const api = appStore.getApi?.();
    const send = (active: boolean, item: { workspaceId: string; rootPath: string }) => {
      if (!api) return;
      void api
        .gitInterest?.({
          viewId: gitInterestViewId,
          ...item,
          scope: "detail",
          active,
          generation: ++gitInterestGeneration,
        })
        .catch(() => {});
    };
    if (
      currentGitInterest &&
      (currentGitInterest.workspaceId !== next.workspaceId || currentGitInterest.rootPath !== next.rootPath)
    ) {
      send(false, currentGitInterest);
    }
    currentGitInterest = next.workspaceId ? next : null;
    if (currentGitInterest) send(true, currentGitInterest);
  },
  { immediate: true },
);
onScopeDispose(() => {
  stopGitInterestWatch();
  if (currentGitInterest) {
    const api = appStore.getApi?.();
    void api
      ?.gitInterest?.({
        viewId: gitInterestViewId,
        ...currentGitInterest,
        scope: "detail",
        active: false,
        generation: ++gitInterestGeneration,
      })
      .catch(() => {});
    currentGitInterest = null;
  }
});
const allRootsSnapshots = computed(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const entry = appStore.getGitWorkspaceEntry(props.workspaceId) as any;
  if (!entry?.roots) return [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return Object.entries(entry.roots).map(([rootPath, snap]: [string, any]) => ({ rootPath, ...snap }));
});
const isLinkedWorktree = computed(() => snapshot.value?.isWorktree && !snapshot.value?.isMainWorktree);
const longGitOperation = computed(() => {
  const profileId = String(workspace.value?.profileId || "default");
  const payload = appStore.payload as { operations?: { running?: RunningGitOperation[] } } | null;
  return (
    payload?.operations?.running?.find(
      (item) =>
        item.profileId === profileId &&
        item.workspaceId === props.workspaceId &&
        (!item.rootPath || item.rootPath === activeRootPath.value) &&
        ["git.fetch", "git.pull", "git.push"].includes(item.kind),
    ) || null
  );
});
const operation = computed(() =>
  longGitOperation.value
    ? { ...(snapshot.value?.operationState || {}), kind: longGitOperation.value.kind, inProgress: true }
    : snapshot.value?.operationState || {},
);

// Pending confirm (rebase/merge/force-push/delete…) rendered as a modal below
const pendingAction = computed(() => gitUi.value.pendingAction || null);
const pendingConfirmTitle = computed(() => {
  const p = pendingAction.value;
  if (!p) return "";
  if (p.isDestructive) return String(p.title || "Confirm action");
  return String(p.message || "").split("\n")[0] || "Confirm action";
});
const pendingConfirmMessage = computed(() => {
  const p = pendingAction.value;
  if (!p) return "";
  if (p.isDestructive) return String(p.body || "");
  return String(p.message || "")
    .split("\n")
    .slice(1)
    .join("\n");
});
const baseBranch = computed(() => snapshot.value?.baseBranch || snapshot.value?.compareWithBase?.baseBranch || "");
const defaultBranch = computed(() => String(snapshot.value?.defaultBranch || ""));
const defaultRemote = computed(() => String(snapshot.value?.defaultRemote || ""));
// Keys of snapshot.remotes are the real remote names. Skip "pushurl:"/"fetch:"
// suffixed entries that show up in some `git remote -v` parses.
const remoteNames = computed<string[]>(() =>
  Object.keys(snapshot.value?.remotes || {}).filter((k) => k && !k.includes(":")),
);
const compare = computed(() => snapshot.value?.compareWithBase || {});
// The legacy "graph", "tags", and "history" tabs were folded into
// "branches" — anything persisted with those ids is silently redirected so
// users don't land on a blank pane after the consolidation. History was
// the last to go once Branches got the Flat view + Compare picker.
// Conflicts tab appears while an operation reports conflicted paths, or while
// the conflict state is open (covers working-tree conflicts, e.g. stash pop).
const hasConflictsTab = computed(
  () => (operation.value.conflicts?.length ?? 0) > 0 || gitUi.value.conflictDialog?.open === true,
);

const activeGitView = computed(() => {
  const saved = gitUiStore.getGitView(
    props.workspaceId,
    activeRootPath.value,
    workspace.value?.profileId || "default",
    String(workspace.value?.review?.prKey || ""),
  );
  if (saved) return saved;
  const preferred = snapshot.value?.dirty ? "changes" : "history";
  gitUiStore.gitSwitchView(
    props.workspaceId,
    preferred,
    activeRootPath.value,
    workspace.value?.profileId || "default",
    String(workspace.value?.review?.prKey || ""),
  );
  return preferred;
});
const integratedTabs = computed(() => [
  { id: "history", label: "History", badge: "" },
  tabs.value.find((tab) => tab.id === "changes") || { id: "changes", label: "Changes", badge: "" },
  ...tabs.value.filter((tab) => tab.id !== "changes"),
]);
const activeGitTabId = computed(() => {
  const selected = String(gitUi.value.activeTab || "");
  if (selected === "history" || selected === "changes") return selected;
  if ((selected === "conflicts" || selected === "conflict") && !hasConflictsTab.value) return activeGitView.value;
  if (selected === "graph" || selected === "tags") return "branches";
  if (integratedTabs.value.some((tab) => tab.id === selected)) return selected;
  return activeGitView.value;
});

watch(
  () => gitUi.value.activeTab,
  (selected) => {
    if (selected !== "history" && selected !== "changes") return;
    gitUiStore.gitSwitchView(
      props.workspaceId,
      selected,
      activeRootPath.value,
      workspace.value?.profileId || "default",
      String(workspace.value?.review?.prKey || ""),
    );
    gitUiStore.gitSwitchTab(props.workspaceId, "");
  },
  { flush: "sync" },
);

function selectGitTab(id: string) {
  gitUiStore.gitSwitchTab(props.workspaceId, id);
  closeAllMenus();
}

function openConflictTool() {
  gitUiStore.gitSwitchTab(props.workspaceId, "conflicts");
}

const showAllActions = computed(() => appStore.payload?.appState?.settings?.git?.ui?.showAllActions === true);

// For PR-linked workspaces the natural base is the PR target branch —
// auto-detection would otherwise pick the workspace's own upstream and
// report "nothing to rebase". Prefer the local target branch if present,
// else its remote tracking ref.
const reviewTargetBranch = computed(() => {
  const target = String(workspace.value?.review?.pullRequest?.targetRefName || "")
    .replace(/^refs\/heads\//, "")
    .trim();
  if (!target) return "";
  const names: string[] = snapshot.value?.branchNames || [];
  if (names.includes(target)) return target;
  const remoteRef = `${pushRemote.value}/${target}`;
  if (names.includes(remoteRef)) return remoteRef;
  return "";
});

// Effective base branch: override from UI, PR target branch, or auto-detected
const effectiveBaseBranch = computed(
  () => gitUi.value.overrideBaseBranch || reviewTargetBranch.value || baseBranch.value,
);

// Remote / upstream state
const remoteCount = computed(() => Object.keys(snapshot.value?.remotes || {}).filter((k) => !k.includes(":")).length);
const hasNoRemote = computed(() => remoteCount.value === 0);
const isDetachedHead = computed(() => snapshot.value?.branch === "HEAD" || !snapshot.value?.branch);
const isEmptyRepo = computed(() => (snapshot.value?.commitCount || 0) === 0);
const isDiverged = computed(() => {
  const s = snapshot.value;
  return !!(s && s.aheadCount > 0 && s.behindCount > 0 && s.upstream);
});

// Push button state — detect remote name from upstream or remotes list
const pushRemote = computed(() => {
  const s = snapshot.value;
  if (!s) return "origin";
  const remoteNames = Object.keys(s.remotes || {}).filter((k) => !k.includes(":"));
  if (s.upstream) {
    return remoteNames.find((r) => s.upstream.startsWith(`${r}/`)) || remoteNames[0] || "origin";
  }
  return remoteNames[0] || "origin";
});
const upstreamMatchesBranch = computed(() => {
  const s = snapshot.value;
  return s?.upstream === `${pushRemote.value}/${s?.branch}`;
});
const canPush = computed(() => {
  const s = snapshot.value;
  if (!s) return false;
  return s.aheadCount > 0 || !s.upstream || !upstreamMatchesBranch.value;
});

// UC-17: primary button arbitration — at most 1 primary in toolbar
const primaryAction = computed(() => {
  if (showAllActions.value) {
    // legacy: all primary-qualified get primary
    const s = snapshot.value;
    if (!s) return null;
    if (s.behindCount > 0 && !isDiverged.value) return "pull";
    if (s.aheadCount > 0 && s.upstream) return "push";
    return null;
  }
  if (operation.value.inProgress) return null;
  if (gitUi.value.pendingAction) return null;
  if (isDetachedHead.value) return null;
  const s = snapshot.value;
  if (!s) return null;
  // Diverged used to yield no primary action at all, because the only thing
  // Pull could do was `--ff-only`, which a diverged branch can never satisfy —
  // leaving a row of equally-grey buttons and a Pull that was still clickable
  // and still doomed. Pull now integrates via the chosen strategy in that
  // state, so there IS a right action to point at. No upstream check:
  // `isDiverged` already requires one.
  if (isDiverged.value) return "pull";
  if (s.behindCount > 0) return "pull";
  if (s.aheadCount > 0 && s.upstream) return "push";
  return null;
});

// Visibility rules for toolbar buttons
const showFetch = computed(() => showAllActions.value || remoteCount.value > 0);
const showPull = computed(() => {
  if (showAllActions.value) return true;
  return !!snapshot.value?.upstream;
});
const showPush = computed(() => {
  if (isDetachedHead.value) return false; // structural
  if (hasNoRemote.value) return false; // structural
  return true;
});
const showNewWorktree = computed(() => {
  return showAllActions.value || (snapshot.value?.commitCount || 0) > 0;
});

// Pull state
const pullIsPrimary = computed(() => primaryAction.value === "pull");
const pullDisabled = computed(() => {
  if (!!gitUi.value.busyAction || operation.value.inProgress || !!gitUi.value.pendingAction || !!longGitOperation.value)
    return true;
  if (!snapshot.value?.upstream) return true;
  if (isDetachedHead.value) return true;
  if ((snapshot.value?.behindCount || 0) === 0 && !isDiverged.value) return true;
  return false;
});
// When the working tree is dirty but there is something to pull, offer an
// explicit stash-pull-restore instead of disabling: stash local changes,
// fast-forward, then pop the stash (the backend keeps the stash if the pop
// would need manual conflict resolution).
const pullStashMode = computed(() => {
  const s = snapshot.value;
  if (!s?.dirty) return false;
  if (!s.upstream) return false;
  if (isDetachedHead.value) return false;
  if ((s.behindCount || 0) === 0 && !isDiverged.value) return false;
  return true;
});
/**
 * The persisted rebase/merge default, shared with the "Update Current Branch"
 * card's split button. Only consulted for the DIVERGED row below — a plain
 * fast-forward has no strategy to choose.
 */
const updateStrategy = computed<UpdateStrategy>(
  () => (appStore.payload?.appState?.settings?.git?.ui?.updateStrategy as UpdateStrategy) || "rebase",
);
const pullStrategyOptions = computed<StrategyOption[]>(() => {
  const target = snapshot.value?.upstream || "upstream";
  return [
    {
      value: "rebase",
      label: `Pull (rebase onto ${target})`,
      title: `Fetch, then replay your commits on top of ${target} — linear history, rewrites your commit hashes.`,
      testid: "pull-strategy-rebase",
    },
    {
      value: "merge",
      label: `Pull (merge ${target} in)`,
      title: `Fetch, then merge ${target} into your branch — keeps history, adds a merge commit.`,
      testid: "pull-strategy-merge",
    },
  ];
});

/**
 * The label is the whole point of this button: it names what the click will
 * do, so the user never has to work it out from the repo state. A diverged
 * branch cannot fast-forward, so there it names the strategy instead of
 * promising a "Pull" that would fail.
 */
const pullLabel = computed(() => {
  if (gitUi.value.busyAction === "pull") return "Pulling…";
  if (isDiverged.value) return updateStrategy.value === "merge" ? "Pull (merge)" : "Pull (rebase)";
  return pullStashMode.value ? "Pull (stash & restore)" : "Pull";
});
const pullTooltip = computed(() => {
  const s = snapshot.value;
  if (!s?.upstream)
    return "Disabled — this branch has no upstream tracking ref. Set one with the Push button (it publishes and tracks at the same time).";
  if (isDetachedHead.value) return "Disabled — HEAD is detached from any branch. Check out a branch first, then pull.";
  if ((s.behindCount || 0) === 0 && !isDiverged.value)
    return "Disabled — local branch is already up to date with upstream; nothing to pull.";
  if (isDiverged.value)
    return updateStrategy.value === "merge"
      ? `Diverged (${s.aheadCount} ahead, ${s.behindCount} behind) — a fast-forward is impossible. Fetch, then merge ${s.upstream} into your branch, adding a merge commit. Use the caret to rebase instead.`
      : `Diverged (${s.aheadCount} ahead, ${s.behindCount} behind) — a fast-forward is impossible. Fetch, then replay your ${s.aheadCount} commit${s.aheadCount !== 1 ? "s" : ""} on top of ${s.upstream}, which rewrites their hashes. Use the caret to merge instead.`;
  if (pullStashMode.value)
    return `Stash your uncommitted changes, fast-forward ${s.behindCount} commit${s.behindCount !== 1 ? "s" : ""} from ${s.upstream}, then restore the changes. If the restore conflicts you'll get standard conflict markers to resolve.`;
  return `Run git pull (fast-forward) to bring in ${s.behindCount} commit${s.behindCount !== 1 ? "s" : ""} from ${s.upstream} and update the working tree.`;
});

// Push state
// On the managed pr-<id>-<source> alias (or the isolated review checkout's
// <alias>-review-<uuid>) a push goes to the PR's source branch, not to a remote
// branch of the local name.
const pullRequestPushTarget = computed(() => {
  const link = reviewLink.value;
  const branch = String(snapshot.value?.branch || "");
  if (!link?.sourceBranch || !branch || branch === link.sourceBranch) return "";
  const sourceRef = workspace.value?.review?.pullRequest?.sourceRefName || "";
  return isManagedReviewBranch(branch, link.pullRequestId, sourceRef, workspace.value?.review?.provider)
    ? link.sourceBranch
    : "";
});
const pushTargetBranch = computed(() => pullRequestPushTarget.value || String(snapshot.value?.branch || ""));
const pushLabel = computed(() => {
  const s = snapshot.value;
  if (!s) return "Push";
  if (isDiverged.value) return pullRequestPushTarget.value ? "Force push to PR branch" : "Force push (with lease)";
  if (pullRequestPushTarget.value) return "Push to PR branch";
  if (!s.upstream || !upstreamMatchesBranch.value) return "Publish branch";
  return "Push";
});
const pushIsPrimary = computed(() => primaryAction.value === "push");
const pushDisabled = computed(() => {
  if (!!gitUi.value.busyAction || operation.value.inProgress || !!gitUi.value.pendingAction || !!longGitOperation.value)
    return true;
  if (appStore.isReviewGitBusy?.(props.workspaceId)) return true;
  if (!canPush.value) return true;
  return false;
});
const pushTooltip = computed(() => {
  const s = snapshot.value;
  if (!s) return "Push the current branch to its remote tracking ref.";
  if (isDiverged.value) {
    const replaced = `${s.behindCount} commit${s.behindCount !== 1 ? "s" : ""}`;
    return (
      `Diverged (${s.aheadCount} ahead, ${s.behindCount} behind) — a regular push would be rejected. ` +
      `Force push with a lease to ${pushRemote.value}/${pushTargetBranch.value}, replacing the ${replaced} only the remote has; ` +
      "it aborts if the remote moved since it was checked. Use it after you intentionally rewrote history (rebase, amend); " +
      "if the remote has new work instead, Pull. You are asked to confirm first."
    );
  }
  if (pullRequestPushTarget.value) {
    return `Push HEAD to ${pushRemote.value}/${pullRequestPushTarget.value}, the pull request's source branch (the local branch ${s.branch} is only its checkout name). The runtime checks the checkout and asks before anything is overwritten.`;
  }
  const target = `${pushRemote.value}/${s.branch}`;
  if (!s.upstream || !upstreamMatchesBranch.value) {
    return `Run git push -u ${pushRemote.value} ${s.branch} — publishes the branch and pins ${target} as its upstream tracking ref so future pulls and pushes know where to go.`;
  }
  if (s.aheadCount > 0)
    return `Run git push to send ${s.aheadCount} local commit${s.aheadCount !== 1 ? "s" : ""} to ${target}.`;
  return "Disabled — local branch has nothing ahead of upstream; nothing to push.";
});

// Returns the push so Vue's error handler still sees a rejection (a `void` call never reaches it).
function onPushClick(): Promise<void> | undefined {
  const s = snapshot.value;
  if (s && isDiverged.value) {
    gitUiStore.confirmForcePushWithLease(
      props.workspaceId,
      { branch: s.branch, remote: pushRemote.value, behindCount: s.behindCount, target: pushTargetBranch.value },
      s,
    );
    return undefined;
  }
  return gitUiStore.gitPush(props.workspaceId);
}

// Card visibility
const showStashCard = computed(() => {
  return showAllActions.value || snapshot.value?.dirty || (snapshot.value?.stashCount || 0) > 0;
});
const showMergeBack = computed(() => {
  if (!showAllActions.value) {
    if (!isLinkedWorktree.value) return false;
    if (!effectiveBaseBranch.value) return false;
    if (effectiveBaseBranch.value === snapshot.value?.branch) return false;
  }
  return true;
});

// Multi-repo root picker
const isSwitchingRepo = ref(false);
async function onRootChange(newRoot: string | number) {
  const rootStr = String(newRoot);
  if (rootStr === activeRootPath.value) return;
  isSwitchingRepo.value = true;
  gitUiStore.setActiveRoot(props.workspaceId, rootStr);
  try {
    await gitUiStore.refreshGit(props.workspaceId);
  } finally {
    // Min 180ms visibility so the user sees the transition even on cache-warm switches
    await new Promise((resolve) => setTimeout(resolve, 180));
    isSwitchingRepo.value = false;
  }
}

function formatRootLabel(rootPath: string) {
  if (!rootPath) return "";
  const basename = rootPath.split(/[\\/]/).filter(Boolean).at(-1) || rootPath;
  // collision check: if two roots share the same basename, show parent/basename
  const others = gitRoots.value.filter((r: string) => r !== rootPath);
  const collision = others.some((r: string) => (r.split(/[\\/]/).filter(Boolean).at(-1) || r) === basename);
  if (collision) {
    const parts = rootPath.split(/[\\/]/).filter(Boolean);
    return parts.length >= 2 ? `${parts.at(-2)}/${parts.at(-1)}` : basename;
  }
  return basename;
}

// Branch options for combo box
const baseBranchOptions = computed(() => {
  const names: string[] = snapshot.value?.branchNames || [];
  const current = snapshot.value?.branch || "";
  const filtered = names.filter((n) => n !== current);
  // Put the detected base branch first if present
  const detected = baseBranch.value;
  if (detected && !filtered.includes(detected)) {
    filtered.unshift(detected);
  } else if (detected) {
    const idx = filtered.indexOf(detected);
    if (idx > 0) {
      filtered.splice(idx, 1);
      filtered.unshift(detected);
    }
  }
  return filtered;
});

// The review provider (Azure DevOps, GitHub, GitLab) that owns this repo's remote, resolved by the backend against
// every provider's connections of the workspace's profile. The remote URL decides, never the workspace's git connection.
const originRemoteUrl = computed(() => String(snapshot.value?.remotes?.origin || ""));
const remoteReviewTarget = ref<{ provider: ReviewProviderId; connectionId: string } | null>(null);
const connectionsSignature = computed(() =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (((appStore.payload?.git as any)?.connections || []) as any[])
    .map((c) => `${c.id}:${c.provider}:${c.enabled}:${c.profileId}`)
    .join("|"),
);
let remoteLookupGeneration = 0;
watch(
  [originRemoteUrl, connectionsSignature, () => props.workspaceId],
  async ([remoteUrl]) => {
    const generation = ++remoteLookupGeneration;
    if (!remoteUrl) {
      remoteReviewTarget.value = null;
      return;
    }
    try {
      const found = await appStore.gitProviderForRemote({ workspaceId: props.workspaceId, remoteUrl });
      if (generation === remoteLookupGeneration) remoteReviewTarget.value = found;
    } catch (error) {
      // Background detection: the PR tab shows "connect a provider" instead of failing the whole pane.
      rlog("warn", "[git] provider lookup for remote failed", { message: userFacingMessage(error, "unknown error") });
      if (generation === remoteLookupGeneration) remoteReviewTarget.value = null;
    }
  },
  { immediate: true },
);
const reviewProvider = computed<ReviewProviderId | null>(() => remoteReviewTarget.value?.provider ?? null);
const reviewConnectionId = computed(() => remoteReviewTarget.value?.connectionId ?? "");

// Connection selection for authenticated git operations (push/fetch/PR).
// Scope to this workspace's profile — payload.git.connections now contains
// connections from every open profile, so we must filter or the picker
// would show cross-profile entries that resolveGitConnection refuses to
// honour at op time.
const availableConnections = computed(() => {
  const wsProfileId = workspace.value?.profileId || "default";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((appStore.payload?.git as any)?.connections || []).filter(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (c: any) => c.enabled && (c.profileId || "default") === wsProfileId,
  );
});
const activeConnectionId = computed(() => workspace.value?.connectionId || "");
const activeConnectionLabel = computed(() => {
  if (!activeConnectionId.value) return "auto-detected";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const found = availableConnections.value.find((c: any) => c.id === activeConnectionId.value);
  return found?.label || activeConnectionId.value;
});

const savedGitHubPrLink = computed(() =>
  workspace.value?.githubPullRequestLinks?.find(
    (link: GitHubWorkspacePullRequest) => link.rootPath === activeRootPath.value,
  ),
);

const githubRepository = computed(() => {
  const snapshotValue = snapshot.value;
  if (!snapshotValue?.remotes) return null;
  const remotes = Object.entries(snapshotValue.remotes).filter(([name]) => !name.includes(":"));
  const upstream = String(snapshotValue.upstream || "");
  const tracking = remotes
    .filter(([name]) => upstream.startsWith(`${name}/`))
    .sort(([a], [b]) => b.length - a.length)[0];
  const review = workspace.value?.review;
  const saved = savedGitHubPrLink.value;
  const savedSource = saved && tracking && parseGitHubRepositoryRemote(String(tracking[1]), saved.origin);
  const activeLink =
    saved &&
    savedSource &&
    tracking &&
    `${savedSource.owner}/${savedSource.repo}`.toLowerCase() === saved.sourceRepository.toLowerCase() &&
    upstream.slice(tracking[0].length + 1) === saved.sourceBranch
      ? saved
      : undefined;
  const linkedUrl =
    review?.provider === "github" && review.prKey
      ? review.repository?.remoteUrl
      : activeLink && new URL(activeLink.repository, activeLink.origin).href;
  const connections = (
    (
      appStore.payload?.github as
        | {
            connections?: Array<{
              id: string;
              label?: string;
              enabled?: boolean;
              accessDenied?: boolean;
              profileId?: string;
              hostUrl?: string;
              projects?: SavedGitHubProject[];
            }>;
          }
        | undefined
    )?.connections || []
  ).filter(
    (connection) =>
      connection.enabled !== false &&
      connection.accessDenied !== true &&
      (connection.profileId || "default") === (workspace.value?.profileId || "default"),
  );
  const boundId =
    workspace.value?.review?.connectionId ||
    activeLink?.connectionId ||
    workspace.value?.quickfix?.connectionId ||
    activeConnectionId.value;
  const hosts = new Set([
    "https://github.com",
    ...connections.map((connection) => connection.hostUrl || "https://github.com"),
  ]);
  const matches = new Map<string, { slug: string; webUrl: string; host: string }>();
  for (const host of hosts) {
    const linked = linkedUrl && parseGitHubRepositoryRemote(linkedUrl, host);
    const linkedRemote =
      linked &&
      remotes.find(([, url]) => {
        const repository = parseGitHubRepositoryRemote(String(url), host);
        return (
          repository !== null &&
          repository.owner.toLowerCase() === linked.owner.toLowerCase() &&
          repository.repo.toLowerCase() === linked.repo.toLowerCase()
        );
      });
    for (const [, remote] of linkedRemote ? [linkedRemote] : tracking ? [tracking] : remotes) {
      const repository = parseGitHubRepositoryRemote(String(remote), host);
      if (!repository) continue;
      const slug = `${repository.owner}/${repository.repo}`;
      const webUrl = new URL(slug, `${host.replace(/\/+$/, "")}/`).href;
      matches.set(webUrl.toLowerCase(), { slug, webUrl, host });
    }
  }
  if (matches.size !== 1) return null;
  const repository = matches.values().next().value!;
  const matchingAccounts = connections.filter(
    (connection) =>
      (!boundId || boundId === connection.id) &&
      (connection.hostUrl || "https://github.com").replace(/\/+$/, "") === repository.host.replace(/\/+$/, ""),
  );
  const account = matchingAccounts.length === 1 ? matchingAccounts[0] : undefined;
  const searchRepositories = new Map<string, { value: string; label: string }>();
  for (const [name, url] of remotes) {
    const remote = parseGitHubRepositoryRemote(String(url), repository.host);
    if (!remote) continue;
    const slug = `${remote.owner}/${remote.repo}`;
    const key = slug.toLowerCase();
    if (!searchRepositories.has(key)) searchRepositories.set(key, { value: slug, label: `${slug} · ${name}` });
  }
  const source = tracking && parseGitHubRepositoryRemote(String(tracking[1]), repository.host);
  const trackingSource = tracking &&
    source && {
      repository: `${source.owner}/${source.repo}`,
      branch: upstream.slice(tracking[0].length + 1),
    };
  return {
    ...repository,
    trackingSource: trackingSource || undefined,
    searchRepositories: [...searchRepositories.values()],
    connectionId: account?.id || "",
    connectionLabel: account?.label || account?.id || "",
    projects: account?.projects || [],
  };
});

const linkedGitHubPr = computed(() => {
  const review = workspace.value?.review;
  const repository = githubRepository.value;
  if (!review?.prKey) {
    const saved = savedGitHubPrLink.value;
    if (
      !saved ||
      saved.requiresVerification ||
      !repository ||
      repository.connectionId !== saved.connectionId ||
      gitHubWorkItemOrigin(repository.host) !== saved.origin ||
      repository.slug.toLowerCase() !== saved.repository.toLowerCase() ||
      repository.trackingSource?.repository.toLowerCase() !== saved.sourceRepository.toLowerCase() ||
      repository.trackingSource?.branch !== saved.sourceBranch
    )
      return undefined;
    return {
      number: saved.number,
      status: saved.state === "open" && saved.draft ? "Draft" : saved.state,
      webUrl: gitHubWorkspacePullRequestUrl(saved),
      source: `${saved.sourceRepository}:${saved.sourceBranch}`,
      target: `${saved.repository}:${saved.targetBranch}`,
      checks: saved.checks,
    };
  }
  if (review.provider !== "github" || !review.pullRequest) return undefined;
  if (!repository || review.repository?.fullName?.toLowerCase() !== repository.slug.toLowerCase()) return undefined;
  const url = review.pullRequest.webUrl;
  if (!url || !url.startsWith(`${repository.webUrl}/pull/`)) return undefined;
  return review.pullRequest;
});

async function openGitHubProject(project: SavedGitHubProject) {
  const repository = githubRepository.value;
  const inbox = workspaces.value.find((item) => item.kind === "github");
  if (!repository?.connectionId || !inbox) return;
  closeAllMenus();
  const navigation = useGitHubProjectsNavigation();
  await useNotificationStore().runWithToast("Could not open GitHub Projects", async () => {
    await navigation.open(
      {
        workspaceId: inbox.id,
        connectionId: repository.connectionId,
        projectId: project.projectId,
        viewId: project.viewId,
        repository: repository.slug,
      },
      appStore.activateWorkspace,
    );
  });
}
function closeGitHubMenu(event: Event) {
  const menu = event.currentTarget as HTMLDetailsElement;
  menu.open = false;
  menu.querySelector("summary")?.focus();
}

function openGitHubPullRequestTab(event: MouseEvent) {
  const menu = (event.currentTarget as HTMLElement).closest("details");
  if (menu) menu.open = false;
  selectGitTab("pr");
  menu?.querySelector("summary")?.focus();
}

// UC-12: auto-dismiss stale pending confirm when snapshot state changes
watch(snapshot, (newSnapshot) => {
  if (newSnapshot && gitUi.value.pendingAction) {
    gitUiStore.dismissStalePending(props.workspaceId, newSnapshot);
  }
});

const tabs = computed(() => {
  const list = [
    { id: "branch", label: "Overview", badge: operation.value.inProgress ? "!" : "" },
    { id: "branches", label: "Branches", badge: "" },
    {
      id: "changes",
      label: "Changes",
      badge: (snapshot.value?.dirtyCount || 0) > 0 ? String(snapshot.value?.dirtyCount ?? 0) : "",
    },
    {
      id: "stashes",
      label: "Stashes",
      badge: (snapshot.value?.stashCount || 0) > 0 ? String(snapshot.value?.stashCount) : "",
    },
    { id: "pr", label: "Pull Request", badge: "" },
    { id: "worktrees", label: "Worktrees", badge: "" },
  ];
  if (isMultiRepo.value) {
    list.push({ id: "bulk", label: "Bulk", badge: "" });
  }
  if (hasConflictsTab.value) {
    const count = operation.value.conflicts?.length ?? 0;
    list.push({ id: "conflicts", label: "Conflicts", badge: count > 0 ? String(count) : "" });
  }
  return list;
});

const activeTabInfo = computed(() => {
  return integratedTabs.value.find((tab) => tab.id === activeGitTabId.value) || integratedTabs.value[0];
});

const headerTitle = computed(() => `Git: ${snapshot.value?.branch || props.workspaceId}`);
const headerStatus = computed(() => (snapshot.value?.dirty ? `${snapshot.value.dirtyCount} dirty` : ""));
const headerActions = computed(() => [
  {
    className: "workspace-pane__icon-btn",
    action: "select-tab",
    viewId: `git:${props.workspaceId}`,
    title: "Make the Git pane the active tab — same as left-clicking it in the tab bar.",
    label: "◉",
  },
  {
    className: "workspace-pane__icon-btn workspace-pane__icon-btn--danger",
    action: "close-tab",
    viewId: `git:${props.workspaceId}`,
    title: "Close the Git tab. The pane reopens automatically when you re-activate this workspace.",
    label: "×",
  },
]);

function onHeaderAction(action: { action: string; viewId?: string }) {
  if (action.action === "select-tab") appStore.activateView(action.viewId || "");
  else if (action.action === "close-tab") appStore.closeTab(action.viewId || "");
}

function onCreateWorktree() {
  appStore.createWorktreeWithDialog(props.workspaceId, { preselectedRootPath: activeRootPath.value || "" });
}

/**
 * One button, two destinations, decided by the repo state rather than by the
 * user: a branch that is merely behind fast-forwards (unchanged behaviour), a
 * diverged one integrates via the chosen strategy. Both routes go through the
 * existing store actions — `gitRebaseBase` / `gitMergeBase` already fetch
 * first and already raise the confirm dialog, so a history-rewriting pull is
 * still confirmed before it runs.
 */
function onPullClick() {
  const s = snapshot.value;
  // `isDiverged` already implies a present snapshot with a non-empty upstream,
  // so there is no ref to fall back to — the `s` test is only the narrowing
  // TypeScript needs to read `s.upstream`.
  if (s && isDiverged.value) {
    if (updateStrategy.value === "merge") {
      gitUiStore.gitMergeBase(props.workspaceId, s.upstream, { fetchFirst: true });
    } else {
      gitUiStore.gitRebaseBase(props.workspaceId, s.upstream, { fetchFirst: true });
    }
    return;
  }
  gitUiStore.gitPull(props.workspaceId, { stashDirty: pullStashMode.value });
}

function onPullStrategyChange(strategy: UpdateStrategy) {
  void useNotificationStore().runWithToast("Saving the update strategy failed", () =>
    appStore.updateSettings({ git: { ui: { updateStrategy: strategy } } }),
  );
}

function onBulkFetchAll() {
  gitUiStore.bulkFetch(props.workspaceId);
}
function onBulkPullAll() {
  gitUiStore.bulkPull(props.workspaceId);
}
function onBulkRefreshRoot(rootPath: string) {
  gitUiStore.refreshRoot(props.workspaceId, rootPath);
}
function onBulkPullRoot(rootPath: string) {
  gitUiStore.pullRoot(props.workspaceId, rootPath);
}
function onBulkRevealRoot(rootPath: string) {
  gitUiStore.revealRoot(props.workspaceId, rootPath);
}

function onConnectionChange(value: string | number) {
  const existing = (appStore.payload?.appState?.workspaces || []).find((ws) => ws.id === props.workspaceId);
  if (existing) {
    appStore.saveWorkspace({ ...existing, connectionId: String(value) });
  }
}

const repoPickerOptions = computed(() =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (gitRoots.value as any[]).map((root: any) => ({ value: root, label: formatRootLabel(root) })),
);
const connectionOptions = computed(() => [
  { value: "", label: "System credentials" },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ...availableConnections.value.map((c: any) => ({ value: c.id, label: c.label || c.id })),
]);
</script>

<style scoped>
.git-repo-picker {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}

.git-repo-picker__label {
  font-size: 11px;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.5px;
  white-space: nowrap;
}

.git-view__actions .git-repo-picker__select {
  width: 180px;
}

.git-repo-picker__hint {
  font-size: 10px;
  color: var(--muted);
  white-space: nowrap;
  opacity: 0.7;
}

.git-tabs--new {
  flex-wrap: wrap;
}

.git-view__panel--busy {
  position: relative;
  overflow: hidden;
}
.git-view__overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 10;
  background: rgba(0, 0, 0, 0.55);
  backdrop-filter: blur(1px);
  pointer-events: none;
}
.git-view__spinner {
  width: 32px;
  height: 32px;
  border: 3px solid var(--border);
  border-top-color: var(--accent, #e8a838);
  border-radius: 50%;
  animation: git-spin 0.8s linear infinite;
}
@keyframes git-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
