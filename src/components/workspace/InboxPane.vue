<template>
  <div ref="inboxRoot" class="workspace-pane__body workspace-pane__body--git">
    <PaneShell
      v-if="showHeader"
      :title="ui?.label ?? 'Review provider'"
      :status="headerStatus"
      :actions="headerActions"
      @action="onHeaderAction"
    />
    <div v-if="!ui" class="terminal-empty" role="alert" data-testid="inbox-unknown-provider">
      <p>Unsupported review provider</p>
      <small>This version of strIDEterm does not know the provider “{{ String(props.provider) }}”.</small>
    </div>
    <div v-else-if="!connections.length" class="terminal-empty" style="align-content: start; padding-top: 32px">
      <p>No {{ ui.label }} connections yet</p>
      <small>{{ ui.emptyHint }}</small>
      <div v-if="canEditConnections" class="docker-card__actions" style="margin-top: 12px">
        <button
          type="button"
          class="button"
          :title="`${ui.addLabel}: account, host and token`"
          @click="openConnectionDialog('')"
        >
          {{ ui.addLabel }}
        </button>
      </div>
    </div>
    <div
      v-else
      :class="[
        'azure-inbox',
        isMobile && menuOpen && 'azure-inbox--menu-open',
        isMobile && tabsMenuOpen && 'azure-inbox--tabs-menu-open',
      ]"
    >
      <button
        v-if="isMobile"
        type="button"
        class="azure-inbox__tabs-trigger"
        :aria-expanded="tabsMenuOpen"
        :aria-label="tabsMenuOpen ? 'Close tabs menu' : 'Open tabs menu'"
        @click="toggleTabsMenu"
      >
        <span class="azure-inbox__tabs-trigger__label">{{ activeTabInfo.label }}</span>
        <span v-if="activeTabInfo.count != null" class="azure-tab__count">{{ activeTabInfo.count }}</span>
        <span class="disclosure-chevron disclosure-chevron--down azure-inbox__tabs-trigger__caret" aria-hidden="true" />
      </button>
      <button
        v-if="isMobile"
        type="button"
        class="azure-inbox__menu-trigger"
        :aria-expanded="menuOpen"
        :aria-label="menuOpen ? 'Close actions menu' : 'Open actions menu'"
        @click="toggleActionsMenu"
      >
        <span class="azure-inbox__menu-trigger__dot" aria-hidden="true">⋮</span>
        <span>{{ menuOpen ? "Close" : "Actions" }}</span>
      </button>
      <div
        v-if="isMobile && (menuOpen || tabsMenuOpen)"
        class="azure-inbox__menu-backdrop"
        aria-hidden="true"
        @click="closeAllMenus"
      ></div>
      <div class="azure-inbox__toolbar subtabs">
        <div class="azure-inbox__tabs">
          <button
            v-for="tab in inboxTabs"
            :key="tab.id"
            type="button"
            :class="[
              'azure-tab',
              'subtabs__tab',
              activeTab === tab.id && 'azure-tab--active subtabs__tab--active',
              tab.alert && 'azure-tab--alert subtabs__tab--alert',
            ]"
            @click="onTabClick(tab.id)"
          >
            {{ tab.label }} <span v-if="tab.count != null" class="azure-tab__count">{{ tab.count }}</span>
          </button>
        </div>
        <div class="azure-inbox__actions">
          <button
            v-if="isGitHub"
            type="button"
            class="button button--ghost"
            :aria-expanded="lookupOpen"
            title="Open a GitHub pull request by its URL or owner/repository#number, or search for one"
            @click="togglePrLookup"
          >
            Find pull request
          </button>
          <button
            v-if="provider === 'gitlab' && activeTab !== 'issues'"
            type="button"
            class="button button--ghost"
            :aria-expanded="lookupOpen"
            title="Search GitLab merge requests or preview one by URL or project!iid"
            @click="togglePrLookup"
          >
            Find merge request
          </button>
          <button type="button" class="button" :title="ui.quickFixTitle" @click="openQuickFixWizard">New Branch</button>
          <button
            type="button"
            :class="['button', 'button--ghost', busyAction === 'refresh' && 'button--busy']"
            :disabled="!!busyAction"
            :title="ui.refreshTitle"
            @click="handleRefresh"
          >
            {{ busyAction === "refresh" ? "Refreshing…" : "Refresh" }}
          </button>
          <button
            v-if="canEditConnections"
            type="button"
            class="button button--ghost"
            :title="ui.addConnectionTitle"
            @click="openConnectionDialog('')"
          >
            Add connection
          </button>
        </div>
      </div>

      <form
        v-if="ui?.hasOpenByReference && activeTab !== 'project-pipelines' && activeTab !== 'issues'"
        class="azure-inbox__open-ref"
        role="search"
        :aria-label="`Open a ${ui.prNoun} by link or reference`"
        @submit.prevent="handleOpenByReference"
      >
        <input
          v-model="openReference"
          type="text"
          class="input azure-inbox__open-ref-input"
          :placeholder="
            isGitea
              ? 'Open a pull request: paste a link or owner/repository#123'
              : 'Open a merge request: paste a link or group/project!123'
          "
          :aria-label="
            isGitea ? 'Pull request link or owner/repository#number' : 'Merge request link or group/project!iid'
          "
          autocomplete="off"
          spellcheck="false"
          :disabled="openingReference"
        />
        <CustomSelect
          v-if="connections.length > 1"
          :model-value="openTargetConnectionId"
          class="azure-inbox__open-ref-connection"
          :aria-label="`${ui.label} connection`"
          data-testid="open-ref-connection"
          placeholder="Choose connection…"
          :options="openConnectionOptions"
          :disabled="openingReference"
          @update:model-value="openConnectionId = String($event ?? '')"
        />
        <button
          type="submit"
          :class="['button', 'button--ghost', openingReference && 'button--busy']"
          :disabled="!openReference.trim() || openingReference || !!openingPrKey || !openTargetConnectionId"
          :title="`Open a ${ui.prNoun} from a connected instance by URL or reference.`"
        >
          {{ openingReference ? "Opening…" : "Open" }}
        </button>
        <button
          v-if="canFollowMergeRequests"
          type="button"
          :class="['button', 'button--ghost', followReferenceBusy && 'button--busy']"
          :disabled="!openReference.trim() || followReferenceBusy || !openTargetConnectionId || openingReference"
          :aria-pressed="Boolean(openReferenceFollowed)"
          :title="
            openReferenceFollowed
              ? 'Stop notifications about this merge request.'
              : 'Follow this merge request without opening a worktree.'
          "
          @click="toggleOpenReferenceFollow"
        >
          {{ followReferenceBusy ? "Updating…" : openReferenceFollowed ? "Unfollow MR" : "Follow MR" }}
        </button>
        <a
          v-if="openReferenceFollowed && followedReference"
          class="git-card__hint"
          :href="followedReference.webUrl"
          target="_blank"
          rel="noopener noreferrer"
          role="status"
        >
          Following !{{ followedReference.iid }}
        </a>
      </form>

      <GitHubPullRequestLookup v-if="isGitHub && lookupOpen" />

      <GitLabMergeRequestLookup v-if="provider === 'gitlab' && lookupOpen" />

      <div
        v-if="openError"
        style="
          padding: 8px 12px;
          font-size: 12px;
          background: rgba(255, 80, 80, 0.08);
          border-bottom: 1px solid var(--border);
          display: flex;
          align-items: center;
          gap: 8px;
        "
      >
        <span :style="{ color: 'var(--danger, #e53935)', whiteSpace: ui?.preWrapErrors ? 'pre-wrap' : 'normal' }">{{
          openError
        }}</span>
        <button
          type="button"
          class="button button--ghost"
          style="font-size: 10px; padding: 1px 8px; margin-left: auto"
          title="Hide this error"
          @click="openError = ''"
        >
          Dismiss
        </button>
      </div>

      <!-- GitLab: a poll that hit its page limit lists only part of the merge requests. Said per connection, never hidden. -->
      <div
        v-for="conn in partialConnections"
        :key="`partial-${conn.id}`"
        class="azure-inbox__partial"
        role="status"
        data-testid="inbox-partial"
      >
        <strong>{{ conn.label || conn.hostUrl || conn.id }}:</strong>
        {{ conn.partialReason || "This list is incomplete: GitLab returned more merge requests than were read." }}
      </div>

      <div class="azure-inbox__content subtabs-panel">
        <section
          v-for="tab in inboxTabs"
          :key="tab.id"
          :class="[
            'azure-section',
            activeTab === tab.id && 'azure-section--active',
            (tab.id === 'pipelines' || tab.id === 'issues') && 'azure-section--fill',
            tab.id === 'connections' && 'azure-section--connections',
          ]"
        >
          <!-- Connections tab -->
          <template v-if="tab.id === 'connections' && activeTab === 'connections'">
            <div class="section-head connection-list__head">
              <div>
                <p class="eyebrow">{{ ui.label }} Connections</p>
                <h3>{{ connections.length }} connection{{ connections.length !== 1 ? "s" : "" }}</h3>
              </div>
            </div>
            <InboxConnectionList />
            <p class="connection-review-root">
              {{ ui?.azureStyleCard ? "📂 " : "" }}Review root: <code>{{ reviewRoot || "not set" }}</code>
            </p>
          </template>
          <!-- Activity log tab -->
          <template v-else-if="tab.id === 'activity' && activeTab === 'activity'">
            <AuditLog :provider="provider" />
          </template>
          <GiteaWorkspaceTab
            v-else-if="isGitea && activeTab === tab.id && giteaTabs.has(tab.id)"
            :mode="tab.id"
            :connections="connections"
          />
          <template v-else-if="tab.id === 'issues' && activeTab === 'issues'">
            <GitLabIssuesPane v-if="providerId === 'gitlab'" :connections="connections" />
            <JiraHeaderSearch v-else :ref="setIssuesSearch" github-pane />
          </template>
          <ReviewAttentionPane
            v-else-if="tab.id === 'waiting' && activeTab === 'waiting'"
            :opening="Boolean(openingPrKey)"
            @open-review="(row) => onOpenPr({ ...row, targetProvider: row.provider })"
          />
          <GitHubActionsPane v-else-if="tab.id === 'actions' && activeTab === 'actions'" :connections="connections" />
          <GitLabProjectPipelinesPane
            v-else-if="tab.id === 'project-pipelines' && activeTab === 'project-pipelines'"
            :connections="connections"
          />
          <template v-else-if="tab.id === 'projects' && activeTab === 'projects'">
            <GitHubProjectsPane
              :connections="connections"
              :initial-view="projectsRequest"
              @view-consumed="onProjectsViewConsumed"
            />
          </template>
          <InboxClosedPullRequests v-else-if="tab.id === 'closed' && activeTab === 'closed'" />
          <!-- Pipelines tab (Azure only; GitLab's pipelines live in the merge request) -->
          <template v-else-if="tab.id === 'pipelines' && activeTab === 'pipelines'">
            <AzurePipelinesTab :connections="connections" :workspace-id="workspaceId" />
          </template>
          <!-- PR list tabs -->
          <template v-else-if="activeTab === tab.id">
            <GitHubFailureCallout
              v-for="account in githubInboxSyncFailures"
              :key="account.id"
              inset
              auto-retry
              :message="account.lastError || ''"
              :subject="account.label || account.id"
              :lead="`${account.label || account.id} · Pull requests could not be refreshed.`"
              :note="githubInboxStaleNote(account)"
            />
            <div v-if="githubInboxPartialAccounts.length" class="git-card__hint git-card__hint--warning" role="status">
              <p v-for="account in githubInboxPartialAccounts" :key="account.id">
                {{ account.label || account.id }} · GitHub inbox search results are incomplete.
              </p>
            </div>
            <p v-if="githubInboxDeferredCount" class="git-card__hint" role="status">
              {{ githubInboxDeferredCount }} pull request{{ githubInboxDeferredCount === 1 ? "" : "s" }} will be
              refreshed in later syncs.
            </p>
            <InboxFilters v-if="ui?.hasSavedInboxViews || tabItems(activeTab).length || hasActiveFilters" />
            <div v-if="displayGroups.length" class="azure-inbox__groups">
              <section v-for="group in displayGroups" :key="group.key" class="azure-repo-group">
                <h2 class="azure-repo-group__heading">
                  <button
                    type="button"
                    class="azure-repo-group__header"
                    :aria-expanded="!isCollapsed(group.key)"
                    :title="isCollapsed(group.key) ? 'Show this group' : 'Hide this group'"
                    @click="toggleGroup(group.key)"
                  >
                    <svg class="pr-icon azure-repo-group__chevron" viewBox="0 0 24 24" aria-hidden="true">
                      <path
                        v-for="d in isCollapsed(group.key) ? icons.chevronRight : icons.chevronDown"
                        :key="d"
                        :d="d"
                      />
                    </svg>
                    <span v-if="group.kind === 'repo'" class="azure-repo-group__tile" aria-hidden="true">
                      <svg class="pr-icon" viewBox="0 0 24 24">
                        <path v-for="d in icons.folderGit" :key="d" :d="d" />
                      </svg>
                    </span>
                    <span class="azure-repo-group__title">
                      <span v-if="group.project" class="azure-repo-group__project">{{ group.project }} /</span>
                      <span class="azure-repo-group__name">{{ group.label }}</span>
                    </span>
                    <span class="azure-repo-group__count">{{ group.items.length }}</span>
                    <small v-if="group.hint" class="azure-repo-group__hint">{{ group.hint }}</small>
                    <span v-if="group.kind === 'repo'" class="azure-repo-group__stats">
                      <span v-if="group.unread">{{ group.unread }} unread</span>
                      <span v-if="group.attention" class="azure-repo-group__attention"
                        >{{ group.attention }} {{ group.attention === 1 ? "needs" : "need" }} attention</span
                      >
                    </span>
                  </button>
                </h2>
                <div v-if="!isCollapsed(group.key)" class="azure-repo-group__body">
                  <template v-for="row in group.rows" :key="row.id">
                    <button
                      v-if="row.type === 'toggle'"
                      type="button"
                      class="azure-repo-group__older"
                      :aria-expanded="row.open"
                      :title="row.open ? 'Hide the older items' : 'Show the older items'"
                      @click="toggleOlder(group.key)"
                    >
                      <svg class="pr-icon" viewBox="0 0 24 24" aria-hidden="true">
                        <path v-for="d in row.open ? icons.chevronDown : icons.chevronRight" :key="d" :d="d" />
                      </svg>
                      <span class="azure-repo-group__older-label">{{ row.label }}</span>
                      <span>{{ row.sub }}</span>
                    </button>
                    <PrRow
                      v-else
                      :item="row.item"
                      :provider="provider"
                      :focused="
                        focusedPr?.prKey === row.item.prKey && focusedPr?.connectionId === row.item.connectionId
                      "
                      :show-repo="group.kind === 'bucket'"
                      :implied-reason-codes="group.impliedReasonCodes"
                      :current-user-login="connectionLogin(row.item.connectionId)"
                      :opening="row.item.prKey === openingPrKey"
                      :can-follow="canFollowMergeRequests"
                      :follow-busy="row.item.prKey === followUpdatingKey"
                      @open="onOpenPr"
                      @browser="onOpenBrowser"
                      @seen="onMarkSeen"
                      @follow="onToggleGitLabFollow"
                    />
                  </template>
                </div>
              </section>
            </div>
            <div v-else-if="githubInboxNeverLoaded && !hasActiveFilters" class="azure-empty" role="status">
              <p>Pull requests couldn't be loaded yet.</p>
              <p class="git-card__hint">See the message above. strIDEterm tries again on the next refresh.</p>
            </div>
            <div v-else class="azure-empty">
              <p>
                {{ hasActiveFilters ? `No ${ui.prNoun}s match the selected filters.` : tab.emptyMessage }}
              </p>
            </div>
          </template>
        </section>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, watch, nextTick, provide } from "vue";
import { useResourceInterest } from "../../composables/useResourceInterest.js";
import { useInboxConnectionFocus } from "../../composables/useInboxConnectionFocus.js";
import { useDismissable } from "../../composables/useDismissable.js";
import PaneShell from "../layout/PaneShell.vue";
import CustomSelect from "../common/CustomSelect.vue";
import PrRow from "./PrRow.vue";
import AuditLog from "./azure/AzureAuditLog.vue";
import ReviewAttentionPane from "./ReviewAttentionPane.vue";
import GitHubActionsPane from "./GitHubActionsPane.vue";
import GitLabProjectPipelinesPane from "./GitLabProjectPipelinesPane.vue";
import GitLabIssuesPane from "./GitLabIssuesPane.vue";
import GitHubFailureCallout from "../common/GitHubFailureCallout.vue";
import GitHubProjectsPane from "./GitHubProjectsPane.vue";
import JiraHeaderSearch from "../layout/JiraHeaderSearch.vue";
import AzurePipelinesTab from "./azure/AzurePipelinesTab.vue";
import GiteaWorkspaceTab from "./gitea/GiteaWorkspaceTab.vue";
import { REVIEW_PROVIDERS, type ReviewWorkspaceKind } from "../../../electron/shared/review-providers.js";
import { createInboxContext, inboxContextKey, type InboxContext } from "./inbox/inbox-context.js";
import GitHubPullRequestLookup from "./inbox/GitHubPullRequestLookup.vue";
import GitLabMergeRequestLookup from "./inbox/GitLabMergeRequestLookup.vue";
import InboxConnectionList from "./inbox/InboxConnectionList.vue";
import InboxClosedPullRequests from "./inbox/InboxClosedPullRequests.vue";
import InboxFilters from "./inbox/InboxFilters.vue";
import { canRunRepositoryActions } from "../../lib/repository-actions.js";

const props = withDefaults(
  defineProps<{ workspaceId: string; showHeader?: boolean; provider?: ReviewWorkspaceKind }>(),
  { showHeader: false, provider: "azure" },
);

const inboxContext = createInboxContext(props) as InboxContext;
provide(inboxContextKey, inboxContext);
// The setup computed `provider` shadows the prop in the template, as before; both hold the same value.
// eslint-disable-next-line vue/no-dupe-keys
const {
  shared,
  providerId,
  projectsNavigation,
  isGitHub,
  projectsRequest,
  activeTab,
  lookupResult,
  stackMergeCheckBusy,
  stackMergeHandoffUrl,
  stackMergeCheckMessage,
  mergeRequestId,
  mergeRequestInspection,
  mergeRequestError,
  mergeRequestBusy,
  stackRetryMessage,
  lookupLinkCopied,
  lookupFiles,
  lookupFilesOpen,
  lookupFilesTruncated,
  lookupFilesNextPage,
  lookupFile,
  lookupPatch,
  lookupDiffError,
  lookupDiffLoading,
  gitlabSavedSearchKey,
  gitlabSearchQuery,
  gitlabSearchState,
  gitlabSearchDraft,
  gitlabSearchAuthor,
  gitlabSearchLabel,
  gitlabSearchHead,
  gitlabSearchBase,
  gitlabSavedSearches,
  readGitLabSavedSearches,
  gitlabSavedKey,
  gitlabSavedReferences,
  readGitLabSavedReferences,
  gitlabSearchConnectionScope,
  appStore,
  gitlabSearchResult,
  gitlabSearchError,
  gitlabSearchBusy,
  gitlabPreview,
  gitlabPreviewFile,
  savedLookupKey,
  savedLookupReferences,
  readSavedLookupReferences,
  syncSavedGitHubViews,
  lookupConnection,
  lookupText,
  lookupAccountScope,
  invalidatePrLookup,
  closedPullRequests,
  closedBusy,
  closedLoadingMore,
  closedError,
  ensureLookupAccount,
  lookupOpen,
  togglePrLookup,
  myConnectionIds,
  connections,
  ui,
  pipelinesStore,
  lookupRepository,
  savedProviderSearchKey,
  providerSearchQuery,
  providerSearchState,
  providerSearchDraft,
  providerSearchAuthor,
  providerSearchLabel,
  providerSearchHead,
  providerSearchBase,
  savedProviderSearches,
  readSavedProviderSearches,
  providerSearchResult,
  providerSearchError,
  providerSearchBusy,
  providerSearchLoadingMore,
  savedInboxViewsKey,
  inboxViewName,
  inboxQuery,
  savedInboxViews,
  readInboxViews,
  inboxViewsOpen,
  inboxViewsMenu,
  loadFilters,
  repoFilter,
  authorFilter,
  sortMode,
  hideDrafts,
  authorNameOf,
  savedAuthorNames,
  FILTERS_STORAGE_PREFIX,
  provider,
  inbox,
  matchesActiveFilters,
  focusedPr,
  inboxRoot,
  authorOptions,
  scheduleMeasure,
  issuesNavigation,
  deliverRequestedIssue,
  openReference,
  openTargetConnectionId,
  followedReference,
  isGitea,
  giteaTabs,
  canEditConnections,
  isMobile,
  menuOpen,
  tabsMenuOpen,
  toggleActionsMenu,
  toggleTabsMenu,
  closeAllMenus,
  onTabClick,
  busyAction,
  openingPrKey,
  followUpdatingKey,
  onProjectsViewConsumed,
  openError,
  githubInboxSyncFailures,
  githubInboxNeverLoaded,
  githubInboxStaleNote,
  githubInboxPartialAccounts,
  githubInboxDeferredCount,
  partialConnections,
  reviewRoot,
  inboxTabs,
  activeTabInfo,
  tabItems,
  icons,
  hasActiveFilters,
  isCollapsed,
  toggleGroup,
  toggleOlder,
  connectionLogin,
  displayGroups,
  headerStatus,
  headerActions,
  openConnectionDialog,
  openQuickFixWizard,
  setIssuesSearch,
  handleRefresh,
  onHeaderAction,
  openingReference,
  followReferenceBusy,
  openConnectionId,
  openConnectionOptions,
  openReferenceFollowed,
  toggleOpenReferenceFollow,
  handleOpenByReference,
  onOpenPr,
  onOpenBrowser,
  onMarkSeen,
  onToggleGitLabFollow,
} = inboxContext;
const canFollowMergeRequests = computed(
  () =>
    provider.value === "gitlab" && canRunRepositoryActions() && Boolean(appStore.getApi()?.setGitLabMergeRequestFollow),
);
// Fetch + keep this provider's inbox (lists + connections) current while mounted.
useResourceInterest(() => (providerId.value ? REVIEW_PROVIDERS[providerId.value].inboxResourceKey : []));
watch(
  [() => projectsNavigation.request, () => props.workspaceId, isGitHub],
  ([request, workspaceId, github]) => {
    if (!github || projectsRequest.value?.workspaceId !== workspaceId) projectsRequest.value = null;
    if (!github || request?.workspaceId !== workspaceId) return;
    projectsRequest.value = request;
    projectsNavigation.request = null;
    activeTab.value = "projects";
  },
  { immediate: true },
);
watch(
  lookupResult,
  () => {
    shared.stackMergeRead?.abort();
    shared.stackMergeCheckGeneration++;
    stackMergeCheckBusy.value = false;
    stackMergeHandoffUrl.value = "";
    stackMergeCheckMessage.value = "";
  },
  { flush: "sync" },
);
watch(
  lookupResult,
  (result, previous) => {
    if (
      result &&
      previous &&
      result.prKey === previous.prKey &&
      result.webUrl === previous.webUrl &&
      result.pullRequestNodeId === previous.pullRequestNodeId &&
      result.pullRequestRestId === previous.pullRequestRestId
    )
      return;
    mergeRequestId.value = "";
  },
  { flush: "sync" },
);
watch(
  [lookupResult, mergeRequestId],
  () => {
    shared.mergeRequestRead?.abort();
    shared.mergeRequestGeneration++;
    mergeRequestInspection.value = undefined;
    mergeRequestError.value = "";
    mergeRequestBusy.value = false;
  },
  { flush: "sync" },
);
watch(
  lookupResult,
  () => {
    stackRetryMessage.value = "";
  },
  { flush: "sync" },
);
watch(lookupResult, () => {
  shared.lookupDiffRead?.abort();
  lookupLinkCopied.value = false;
  shared.lookupDiffGeneration++;
  lookupFiles.value = undefined;
  lookupFilesOpen.value = false;
  lookupFilesTruncated.value = false;
  lookupFilesNextPage.value = undefined;
  lookupFile.value = "";
  lookupPatch.value = undefined;
  lookupDiffError.value = "";
  lookupDiffLoading.value = false;
});
watch(
  gitlabSavedSearchKey,
  (key) => {
    gitlabSearchQuery.value = "";
    gitlabSearchState.value = "all";
    gitlabSearchDraft.value = undefined;
    gitlabSearchAuthor.value = "";
    gitlabSearchLabel.value = "";
    gitlabSearchHead.value = "";
    gitlabSearchBase.value = "";
    gitlabSavedSearches.value = readGitLabSavedSearches(key);
  },
  { immediate: true },
);
watch(gitlabSavedKey, (key) => (gitlabSavedReferences.value = readGitLabSavedReferences(key)), { immediate: true });
watch(
  [
    gitlabSearchConnectionScope,
    gitlabSearchQuery,
    gitlabSearchState,
    gitlabSearchDraft,
    gitlabSearchAuthor,
    gitlabSearchLabel,
    gitlabSearchHead,
    gitlabSearchBase,
    () => appStore.myActiveProfileId,
  ],
  () => {
    shared.gitlabSearchGeneration++;
    gitlabSearchResult.value = null;
    gitlabSearchError.value = "";
    gitlabSearchBusy.value = false;
  },
);
watch(gitlabPreview, () => (gitlabPreviewFile.value = ""));
watch(
  savedLookupKey,
  (key) => {
    savedLookupReferences.value = readSavedLookupReferences(key);
  },
  { immediate: true },
);
onMounted(() => window.addEventListener("storage", syncSavedGitHubViews));
onUnmounted(() => window.removeEventListener("storage", syncSavedGitHubViews));

watch([lookupConnection, lookupText, lookupAccountScope, () => appStore.myActiveProfileId], invalidatePrLookup, {
  flush: "sync",
});
watch(
  [lookupAccountScope, () => appStore.myActiveProfileId],
  () => {
    shared.closedGeneration++;
    closedPullRequests.value = null;
    closedBusy.value = false;
    closedLoadingMore.value = false;
    closedError.value = "";
  },
  { flush: "sync" },
);
watch(activeTab, (tab) => {
  if (tab === "closed") ensureLookupAccount();
  // The pull request preview sits above the tabs; it belongs to where it was opened, not to every tab after it.
  if (lookupOpen.value) togglePrLookup();
});

// Deep-link: when the user clicks a "connection error" notification, the
// store carries a focus request targeting one of this pane's connections.
// See useInboxConnectionFocus for the shared switch-tab/highlight/scroll logic.
const { connectionListRef, highlightedConnectionId } = useInboxConnectionFocus(myConnectionIds, activeTab);
// InboxConnectionList reads these two; the composable stays here, so its watcher keeps its place among the others.
Object.assign(inboxContext, { connectionListRef, highlightedConnectionId });

// Eagerly load pipelines (Azure only) for this profile's connections so the
// failing badge populates without opening the tab. Cached in the store —
// re-runs only when the connection set changes, not on every render.
watch(
  () => connections.value.map((c) => c.id).join(","),
  () => {
    if (!ui.value?.hasInboxPipelinesTab) return;
    for (const c of connections.value) void pipelinesStore.load(c.id);
  },
  { immediate: true },
);
watch(lookupRepository, invalidatePrLookup, { flush: "sync" });
watch(
  savedProviderSearchKey,
  (key) => {
    providerSearchQuery.value = "";
    providerSearchState.value = "all";
    providerSearchDraft.value = undefined;
    providerSearchAuthor.value = "";
    providerSearchLabel.value = "";
    providerSearchHead.value = "";
    providerSearchBase.value = "";
    savedProviderSearches.value = readSavedProviderSearches(key);
  },
  { immediate: true },
);
watch(
  [
    lookupAccountScope,
    lookupRepository,
    providerSearchQuery,
    providerSearchState,
    providerSearchDraft,
    providerSearchAuthor,
    providerSearchLabel,
    providerSearchHead,
    providerSearchBase,
    () => appStore.myActiveProfileId,
  ],
  () => {
    shared.providerSearchGeneration++;
    providerSearchResult.value = null;
    providerSearchError.value = "";
    providerSearchBusy.value = false;
    providerSearchLoadingMore.value = false;
  },
  { flush: "sync" },
);
watch(
  savedInboxViewsKey,
  (key) => {
    inboxViewName.value = "";
    inboxQuery.value = "";
    savedInboxViews.value = readInboxViews(key);
  },
  { immediate: true },
);
useDismissable(inboxViewsOpen, inboxViewsMenu, { onDismiss: () => (inboxViewsOpen.value = false) });

watch(() => props.workspaceId, loadFilters, { immediate: true });

watch([repoFilter, authorFilter, sortMode, hideDrafts], () => {
  const authorNames = new Map(authorFilter.value.map((key) => [key, authorNameOf(key)]));
  savedAuthorNames.value = authorNames;
  try {
    localStorage.setItem(
      FILTERS_STORAGE_PREFIX + props.workspaceId,
      JSON.stringify({
        repos: repoFilter.value,
        authors: authorFilter.value,
        authorNames: Object.fromEntries(authorNames),
        sort: sortMode.value,
        hideDrafts: hideDrafts.value,
      }),
    );
  } catch {
    // Without storage the filters still apply for this session.
  }
});

watch(
  () => ({
    request: appStore.inboxPullRequestFocus,
    provider: provider.value,
    profileId: appStore.myActiveProfileId,
    connectionIds: myConnectionIds.value,
    items: inbox.value.recentlyUpdated,
  }),
  async ({ request, profileId: currentProfileId, connectionIds, items }) => {
    if (!request) return;
    if (request.workspaceId !== props.workspaceId) return;
    if (Date.now() - request.ts > 15_000) {
      appStore.inboxPullRequestFocus = null;
      return;
    }
    if (!shared.focusExpiryTimer) {
      shared.focusExpiryTimer = setTimeout(
        () => {
          if (appStore.inboxPullRequestFocus?.ts === request.ts) appStore.inboxPullRequestFocus = null;
          shared.focusExpiryTimer = null;
        },
        Math.max(0, 15_000 - (Date.now() - request.ts)),
      );
    }
    const expectedProvider = providerId.value;
    const profileId = currentProfileId || "default";
    if (
      request.provider !== expectedProvider ||
      request.profileId !== profileId ||
      !connectionIds.has(request.connectionId)
    )
      return;

    activeTab.value = "all";
    const target = (items || []).find(
      (item: { prKey?: string; connectionId?: string }) =>
        item.prKey === request.prKey && item.connectionId === request.connectionId,
    );
    if (!target) return;
    // The saved filters stay unless they would hide the very PR the user asked to see.
    if (!matchesActiveFilters(target)) {
      repoFilter.value = [];
      authorFilter.value = [];
      hideDrafts.value = false;
      inboxQuery.value = "";
    }

    if (shared.focusExpiryTimer) clearTimeout(shared.focusExpiryTimer);
    shared.focusExpiryTimer = null;
    appStore.inboxPullRequestFocus = null;
    if (shared.focusedPrTimer) clearTimeout(shared.focusedPrTimer);
    focusedPr.value = null;
    await nextTick();
    focusedPr.value = { prKey: request.prKey, connectionId: request.connectionId };
    await nextTick();
    const row = [...(inboxRoot.value?.querySelectorAll<HTMLElement>("[data-pr-key][data-connection-id]") || [])].find(
      (element) => element.dataset.prKey === request.prKey && element.dataset.connectionId === request.connectionId,
    );
    row?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    shared.focusedPrTimer = setTimeout(() => {
      if (focusedPr.value?.prKey === request.prKey && focusedPr.value.connectionId === request.connectionId) {
        focusedPr.value = null;
      }
    }, 4_000);
  },
  { immediate: true },
);

onUnmounted(() => {
  shared.stackMergeRead?.abort();
  shared.mergeRequestRead?.abort();
  shared.stackMergeCheckGeneration++;
  shared.mergeRequestGeneration++;
  shared.lookupRead?.abort();
  shared.lookupDiffRead?.abort();
  if (shared.focusedPrTimer) clearTimeout(shared.focusedPrTimer);
  if (shared.focusExpiryTimer) clearTimeout(shared.focusExpiryTimer);
});

watch(authorOptions, scheduleMeasure);

onMounted(() => {
  void document.fonts?.ready?.then(scheduleMeasure);
});

onUnmounted(() => shared.resizeObserver?.disconnect());
watch(
  [() => issuesNavigation.request, () => props.workspaceId, isGitHub],
  ([request, workspaceId, github]) => {
    if (!github || request?.workspaceId !== workspaceId) return;
    issuesNavigation.request = null;
    shared.requestedIssue = request.issue;
    activeTab.value = "issues";
    nextTick(deliverRequestedIssue).catch(() => undefined);
  },
  { immediate: true },
);
watch([openReference, openTargetConnectionId], () => {
  followedReference.value = null;
});
</script>

<style scoped src="./inbox/inbox-pane.css"></style>

<style scoped>
@media (max-width: 768px), (max-height: 500px) {
  /* The section is only 4px padded on a phone; the heading and cards keep the filter bar's inset. */
  .azure-section--connections {
    padding: 12px 16px;
  }
  .github-pr-lookup ~ .azure-inbox__content {
    margin-top: 0;
  }
}
</style>
