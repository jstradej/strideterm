<template>
  <div
    v-if="githubPane || issueSourceOptions.length"
    ref="rootRef"
    class="jira-header-search"
    :class="{ 'jira-header-search--mobile': isMobile, 'jira-header-search--standalone': githubPane }"
  >
    <button
      v-if="unified"
      ref="chipRef"
      type="button"
      class="jira-header-search__trigger"
      :class="{ 'workspace-chip': isMobile }"
      aria-label="Search files and issues"
      title="Search files and issues (press Ctrl twice)"
      aria-haspopup="dialog"
      @click="quickOpen?.()"
    >
      <Search :size="14" aria-hidden="true" /> <span v-if="!isMobile">Search files and issues…</span>
    </button>
    <button
      v-else-if="isMobile"
      ref="chipRef"
      type="button"
      class="workspace-chip workspace-chip--btn jira-header-search__chip"
      :title="searchLabel"
      aria-haspopup="dialog"
      :aria-expanded="open ? 'true' : 'false'"
      data-role="jira-header-chip"
      @click="toggleMobilePanel"
    >
      <strong>{{ providerLabel }}</strong>
      <span class="disclosure-chevron disclosure-chevron--down jira-header-search__caret" aria-hidden="true" />
    </button>
    <div v-if="!unified && !isMobile && !githubPane" class="jira-header-search__field">
      <input
        ref="inputRef"
        v-model="text"
        :disabled="Boolean(issueCreation)"
        :readonly="savingIssueState || gitlabIssuePane?.busy"
        type="search"
        class="jira-header-search__input"
        :placeholder="`${searchLabel}…`"
        :aria-label="searchLabel"
        autocomplete="off"
        spellcheck="false"
        role="combobox"
        aria-autocomplete="list"
        :aria-expanded="open ? 'true' : 'false'"
        @input="onInput"
        @focus="onFocus"
        @keydown="onKeydown"
      />
      <span v-if="syncedHint" class="jira-header-search__synced" aria-hidden="true">{{ syncedHint }}</span>
    </div>
    <button
      v-for="badge in isMobile ? [] : badges"
      :key="badge.category"
      type="button"
      class="jira-header-search__badge"
      :data-category="badge.category"
      :aria-pressed="open && listMode === badge.category ? 'true' : 'false'"
      :aria-label="badge.label"
      :title="badge.title"
      @mousedown.prevent
      @click="toggleList(badge.category)"
    >
      {{ badge.text }}
    </button>
    <Teleport to="body" :disabled="githubPane">
      <div v-if="unified && open" class="jira-header-search__backdrop" />
      <div
        v-if="open"
        ref="listRef"
        class="jira-header-search__panel"
        :class="{
          'jira-header-search__panel--unified': unified,
          'project-search': unified,
          'jira-header-search__panel--tall': issueCreation || selectedGitHubIssue || issueProvider === 'gitlab',
          'jira-header-search__panel--list': !issueCreation && !selectedGitHubIssue && issueProvider !== 'gitlab',
        }"
        :style="panelStyle"
        :role="githubPane ? 'region' : unified || isMobile || issueProvider !== 'jira' ? 'dialog' : 'listbox'"
        :aria-label="isMobile ? providerLabel : showMine ? listTitle : `${providerLabel} search results`"
        @keydown.esc.stop="dismissSearch"
      >
        <template v-if="unified && !issueCreation && !selectedGitHubIssue">
          <SearchSources
            ref="searchSources"
            :active="issueProvider"
            :issues="issueSourceOptions"
            :disabled="gitlabIssuePane?.busy || savingIssueState"
            @choose="chooseSource"
          />
          <div class="jira-header-search__query">
            <Search :size="17" aria-hidden="true" />
            <input
              ref="inputRef"
              v-model="text"
              type="search"
              :placeholder="`${searchLabel}…`"
              :aria-label="searchLabel"
              :readonly="savingIssueState || gitlabIssuePane?.busy"
              autocomplete="off"
              spellcheck="false"
              @input="onInput"
              @keydown="onKeydown"
            />
            <button
              type="button"
              aria-label="Close search"
              :disabled="savingIssueState || gitlabIssuePane?.busy"
              @click="dismissSearch"
            >
              <X :size="16" />
            </button>
          </div>
        </template>
        <p v-if="githubPane && !githubConnections.length" class="jira-header-search__status">
          Enable a GitHub connection to search issues.
        </p>
        <!-- Quick search hides its filters while an issue is open: the detail is a preview with a way back. -->
        <div
          v-if="
            (githubConnections.length || issueSourceOptions.length > 1 || (!githubPane && issueProvider !== 'jira')) &&
            !((selectedGitHubIssue || issueCreation) && !githubPane)
          "
          class="jira-header-search__sources"
          :class="{
            'jira-header-search__sources--github': issueProvider === 'github',
            'jira-header-search__sources--popover': issueProvider === 'github' && !githubPane,
          }"
        >
          <GitHubIssueSearchFilters />
        </div>
        <div v-if="isMobile && (!unified || issueProvider === 'jira')" class="jira-header-search__tools">
          <input
            v-if="!unified"
            ref="inputRef"
            v-model="text"
            :disabled="Boolean(issueCreation)"
            :readonly="savingIssueState || gitlabIssuePane?.busy"
            type="search"
            class="jira-header-search__input jira-header-search__input--panel"
            :placeholder="`${searchLabel}…`"
            :aria-label="searchLabel"
            autocomplete="off"
            spellcheck="false"
            @input="onInput"
            @keydown="onKeydown"
          />
          <div v-if="issueProvider === 'jira'" class="jira-header-search__counters">
            <button
              v-for="counter in counters"
              :key="counter.category"
              type="button"
              class="jira-header-search__counter"
              :data-category="counter.category"
              :aria-pressed="showMine === counter.category ? 'true' : 'false'"
              @mousedown.prevent
              @click="selectMobileList(counter.category)"
            >
              {{ counter.label }}
              <span class="jira-header-search__counter-count">{{ counter.count }}</span>
            </button>
            <span class="jira-header-search__mobile-age">{{ mobileAgeText }}</span>
            <button
              type="button"
              class="jira-header-search__mine-refresh"
              :disabled="myIssues.loading.value"
              title="Ask Jira for your issues now."
              @mousedown.prevent
              @click="refreshMine"
            >
              Refresh
            </button>
          </div>
        </div>
        <GitLabIssuesPane
          v-if="issueProvider === 'gitlab'"
          ref="gitlabIssuePane"
          :connections="gitlabConnections"
          :header-query="text"
        />
        <GitHubIssueCreateForm v-else-if="issueCreation" />
        <template v-else-if="selectedGitHubIssue">
          <GitHubIssueDetail />
        </template>
        <!-- The results scroll on their own, so the actions and filters above stay in view. -->
        <GiteaHeaderSearch
          v-else-if="issueProvider === 'gitea'"
          ref="giteaSearchRef"
          :query="text"
          :profile-id="profileId"
          @start-development="dismissSearch"
        />
        <IssueSearchResults v-else />
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import SearchSources from "../common/SearchSources.vue";
import { onBeforeUnmount, onMounted, watch, provide } from "vue";
import GitLabIssuesPane from "../workspace/GitLabIssuesPane.vue";
import GiteaHeaderSearch from "./GiteaHeaderSearch.vue";
import { useDismissable } from "../../composables/useDismissable.js";
import { rlog } from "../../lib/renderer-log.js";
import { createIssueSearchContext, issueSearchContextKey } from "./issue-search/issue-search-context.js";
import GitHubIssueSearchFilters from "./issue-search/GitHubIssueSearchFilters.vue";
import GitHubIssueCreateForm from "./issue-search/GitHubIssueCreateForm.vue";
import GitHubIssueDetail from "./issue-search/GitHubIssueDetail.vue";
import IssueSearchResults from "./issue-search/IssueSearchResults.vue";

const { githubPane = false } = defineProps<{ githubPane?: boolean }>();

const searchContext = createIssueSearchContext(githubPane);
provide(issueSearchContextKey, searchContext);
const {
  shared,
  githubFieldFilterCount,
  githubMoreFiltersOpen,
  githubFilterPreference,
  applyGitHubFilters,
  normalizeGitHubFilters,
  githubFilterHistory,
  githubConnections,
  githubAccountId,
  selectedGitHubRepository,
  uniqueGitHubFilterHistory,
  selectedGitHubIssue,
  cancelGitHubIssueRead,
  githubLinkWorkspaceId,
  githubLinkNotice,
  issueCreationNotice,
  issueCreationNoticeIsError,
  detailAttachments,
  detailAttachmentsOpen,
  commentsOpen,
  issueEditDraft,
  issueCommentDraft,
  issueStateNotice,
  loadGitHubIssueDetail,
  issueStateNoticeIsError,
  discussionPageNeedsRetry,
  conflictingDiscussionComments,
  activityPageNeedsRetry,
  conflictingIssueActivity,
  projectsPageNeedsRetry,
  projectActivityPageNeedsRetry,
  issueProvider,
  githubStatusesWanted,
  githubWorkspaceScope,
  gitHubWorkspaceRepo,
  githubRepositoryScope,
  githubFilterOptions,
  githubFilterOptionsLoading,
  store,
  open,
  savingIssueState,
  gitlabIssuePane,
  rootRef,
  listRef,
  closePanel,
  moreSentinel,
  hasIntersectionObserver,
  loadNextGitHubPage,
  busy,
  githubGrouped,
  visibleRows,
  observeSentinelAgain,
  collapsedRepositories,
  refreshGitHubIssues,
  openGitHubIssue,
  profileId,
  issueSourceOptions,
  unified,
  text,
  sourcePreference,
  limitToGitHubWorkspace,
  githubSearchState,
  githubSearchStatus,
  githubSearchUpdatedWithin,
  githubAssignedToMe,
  githubCommentedByMe,
  githubAuthoredByMe,
  githubSearchAssignee,
  githubSearchCommenter,
  githubSearchAuthor,
  githubSearchLabel,
  githubSearchMilestone,
  githubSearchScope,
  searchPending,
  error,
  results,
  searchedText,
  searchedWithoutText,
  githubNextPage,
  githubTotalCount,
  githubReachedResultLimit,
  githubTitleScanned,
  githubFetchedAt,
  issueCreation,
  listMode,
  onInput,
  canSearchGitHubWithoutText,
  runSearch,
  GITHUB_DEBOUNCE_MS,
  isMobile,
  bridge,
  closeSearchFromButton,
  issueSearch,
  loadGitHubIssuesOnEnter,
  routes,
  refreshMineInBackground,
  myIssues,
  onWindowChange,
  onWindowFocus,
  clock,
  giteaSearchRef,
  gitlabConnections,
  quickOpen,
  chooseSource,
  providerLabel,
  searchLabel,
  chipRef,
  inputRef,
  panelStyle,
  showMine,
  syncedHint,
  counters,
  mobileAgeText,
  badges,
  listTitle,
  toggleList,
  toggleMobilePanel,
  selectMobileList,
  refreshMine,
  onFocus,
  dismissSearch,
  searchSources,
  onKeydown,
} = searchContext;
// A restored or saved filter opens the fields, so a set filter is never hidden.
watch(
  githubFieldFilterCount,
  (count) => {
    if (count) githubMoreFiltersOpen.value = true;
  },
  { immediate: true },
);

watch(
  githubFilterPreference,
  (key) => {
    applyGitHubFilters(normalizeGitHubFilters(null));
    githubFilterHistory.value = [];
    const repositories = githubConnections.value.find(({ id }) => id === githubAccountId.value)?.repositoryFilters;
    selectedGitHubRepository.value = githubPane && repositories?.length === 1 ? repositories[0].toLowerCase() : "";
    if (!key) return;
    try {
      const saved = JSON.parse(window.localStorage.getItem(key) || "null");
      applyGitHubFilters(normalizeGitHubFilters(saved));
      if (typeof saved?.repository === "string") selectedGitHubRepository.value = saved.repository.slice(0, 200);
      if (Array.isArray(saved?.history)) githubFilterHistory.value = uniqueGitHubFilterHistory(saved.history);
    } catch {
      // Ignore invalid storage from older versions.
    }
  },
  { immediate: true, flush: "sync" },
);
watch(selectedGitHubIssue, cancelGitHubIssueRead, { flush: "sync" });
watch(githubLinkWorkspaceId, () => {
  githubLinkNotice.value = "";
});
watch(issueCreationNotice, () => (issueCreationNoticeIsError.value = false), { flush: "sync" });
watch(
  () => selectedGitHubIssue.value?.id,
  () => {
    detailAttachments.reset();
    detailAttachmentsOpen.value = false;
    commentsOpen.value = false;
  },
);
// The upload edits the issue's body, so what the detail shows (and the next edit's baseline) must be read again.
// A reload clears the open edit and comment drafts, so while one is open the text typed during the upload is kept:
// the issue is not reloaded, the old baseline stays (saving an edit then ends in the existing conflict check
// instead of overwriting the new attachment link), and a note tells the user to reopen the issue when they are done.
watch(
  () => detailAttachments.uploading.value,
  (now, was) => {
    const issue = selectedGitHubIssue.value;
    if (!was || now || !issue || !detailAttachments.uploadedCount.value) return;
    if (issueEditDraft.value || issueCommentDraft.value !== null) {
      issueStateNotice.value =
        "Attachments were added to this issue. Save or discard your draft, then reopen the issue to see them.";
      return;
    }
    void loadGitHubIssueDetail(issue);
  },
);
watch(issueStateNotice, () => (issueStateNoticeIsError.value = false), { flush: "sync" });
watch(
  selectedGitHubIssue,
  () => {
    discussionPageNeedsRetry.value = false;
    conflictingDiscussionComments.clear();
    activityPageNeedsRetry.value = false;
    conflictingIssueActivity.clear();
    projectsPageNeedsRetry.value = false;
    projectActivityPageNeedsRetry.value = false;
  },
  { flush: "sync" },
);
let githubFilterOptionsRead = 0;
watch(
  [
    // The state filter needs the statuses too: they load when it is first focused, not before.
    () => issueProvider.value === "github" && (githubMoreFiltersOpen.value || githubStatusesWanted.value),
    githubAccountId,
    () => (githubWorkspaceScope.value ? gitHubWorkspaceRepo.value : githubRepositoryScope.value),
  ],
  async ([wanted, connectionId, repository]) => {
    const read = ++githubFilterOptionsRead;
    githubFilterOptions.value = { labels: [], milestones: [], users: [], statuses: [] };
    githubFilterOptionsLoading.value = false;
    const load = store.getApi()?.githubIssueFilterOptions;
    if (!wanted || !connectionId || !load) return;
    githubFilterOptionsLoading.value = true;
    try {
      const options = await load({ connectionId, ...(repository && { repository }) });
      if (read === githubFilterOptionsRead) {
        githubFilterOptions.value = {
          labels: options.labels,
          milestones: options.milestones,
          users: options.users,
          // Absent from an older host, and from a GitHub without statuses.
          statuses: options.statuses ?? [],
        };
      }
    } catch (cause) {
      if (read !== githubFilterOptionsRead) return;
      rlog("debug", "[github-issues] could not load filter suggestions", {
        message: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      if (read === githubFilterOptionsRead) githubFilterOptionsLoading.value = false;
    }
  },
  { immediate: true },
);

// A dialog the panel opened (e.g. the text-file confirm) is teleported outside it; a press there is not a dismiss.
useDismissable(
  () => !githubPane && open.value && !savingIssueState.value && !gitlabIssuePane.value?.busy && !store.overlay,
  [rootRef, listRef],
  {
    onDismiss: closePanel,
    eventName: "mousedown",
  },
);

watch(
  moreSentinel,
  (element) => {
    shared.moreObserver?.disconnect();
    shared.moreObserver = undefined;
    if (!element || !hasIntersectionObserver) return;
    shared.moreObserver = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadNextGitHubPage();
      },
      { root: element.closest(".jira-header-search__results") },
    );
    shared.moreObserver.observe(element);
  },
  { flush: "post" },
);

// A sentinel that stays in view after a page loaded fires no new event: observing it again reports its state.
watch(
  busy,
  (running) => {
    if (running) return;
    if (githubGrouped.value && visibleRows.value.length === shared.visibleRowsBeforePage) return;
    observeSentinelAgain();
  },
  { flush: "post" },
);

// Expanding or collapsing a group changes what is in view without moving the sentinel, which reports nothing new.
watch(
  () => [...collapsedRepositories].join("\n"),
  () => {
    shared.visibleRowsBeforePage = -1;
    observeSentinelAgain();
  },
  { flush: "post" },
);

defineExpose({ refresh: refreshGitHubIssues, openIssue: openGitHubIssue });
watch(
  [profileId, () => issueSourceOptions.value.map((option) => option.value).join(",")],
  () => {
    if (githubPane) return;
    if (issueSourceOptions.value.some((option) => option.value === issueProvider.value) && open.value && unified.value)
      return;
    if (unified.value) text.value = "";
    const saved = window.localStorage.getItem(sourcePreference());
    issueProvider.value =
      issueSourceOptions.value.find((option) => option.value === saved)?.value ||
      issueSourceOptions.value[0]?.value ||
      "jira";
  },
  { immediate: true },
);
watch(
  profileId,
  () => {
    if (issueProvider.value !== "gitlab") return;
    text.value = "";
    closePanel();
  },
  { flush: "sync" },
);
watch(
  githubConnections,
  (accounts) => {
    if (accounts.some((account) => account.id === githubAccountId.value)) return;
    const preferred = (store.payload?.appState?.workspaces || []).find(
      (workspace) => workspace.id === store.activeWorkspace?.id && workspace.review?.provider === "github",
    )?.review?.connectionId;
    githubAccountId.value = accounts.find((account) => account.id === preferred)?.id || accounts[0]?.id || "";
  },
  { immediate: true },
);
watch(
  [
    issueProvider,
    githubAccountId,
    limitToGitHubWorkspace,
    githubSearchState,
    githubSearchStatus,
    githubSearchUpdatedWithin,
    githubAssignedToMe,
    githubCommentedByMe,
    githubAuthoredByMe,
    githubSearchAssignee,
    githubSearchCommenter,
    githubSearchAuthor,
    githubSearchLabel,
    githubSearchMilestone,
    profileId,
    githubSearchScope,
    githubRepositoryScope,
  ],
  (now, before) => {
    // Names only, never values: which input reset the results, so a reset nobody asked for can be traced.
    const sources = [
      "provider",
      "account",
      "workspaceLimit",
      "state",
      "status",
      "updatedWithin",
      "assignedToMe",
      "commentedByMe",
      "authoredByMe",
      "assignee",
      "commenter",
      "author",
      "label",
      "milestone",
      "profile",
      "connectionScope",
      "repository",
    ];
    const changed = sources.filter((_, index) => now[index] !== before[index]);
    if (githubPane) rlog("debug", "[github-issues] search inputs changed", { changed });
    searchPending.value = false;
    shared.generation++;
    shared.githubSearchRead?.abort();
    if (shared.debounceTimer) clearTimeout(shared.debounceTimer);
    busy.value = false;
    error.value = "";
    results.value = [];
    searchedText.value = "";
    searchedWithoutText.value = false;
    githubNextPage.value = undefined;
    githubTotalCount.value = undefined;
    githubReachedResultLimit.value = undefined;
    githubTitleScanned.value = undefined;
    githubFetchedAt.value = null;
    selectedGitHubIssue.value = null;
    issueCreation.value = null;
    listMode.value = null;
    if (issueSourceOptions.value.length > 1) window.localStorage.setItem(sourcePreference(), issueProvider.value);
    if (open.value && text.value.trim().length >= 2) onInput();
    // In the Issues tab a changed filter applies at once, as typing does; the quick-search popover keeps its filters
    // a preview until Search. Only the user's own filters do this, not a profile or connection-scope change.
    else if (
      githubPane &&
      issueProvider.value === "github" &&
      !text.value.trim() &&
      canSearchGitHubWithoutText.value &&
      changed.some((name) => GITHUB_PANE_APPLY_ON_CHANGE.has(name)) &&
      // Filters restored with a newly chosen or arrived connection are not a change of the user's; the tab's own
      // entry search covers that.
      !changed.some((name) => name === "provider" || name === "account" || name === "profile")
    ) {
      searchPending.value = true;
      shared.debounceTimer = setTimeout(() => void runSearch("", false), GITHUB_DEBOUNCE_MS);
    }
  },
);
watch(isMobile, closePanel);
const GITHUB_PANE_APPLY_ON_CHANGE = new Set([
  "state",
  "status",
  "updatedWithin",
  "assignedToMe",
  "commentedByMe",
  "authoredByMe",
  "assignee",
  "commenter",
  "author",
  "label",
  "milestone",
  "workspaceLimit",
  "repository",
]);
if (bridge)
  watch([profileId, () => store.activeWorkspace?.id, () => store.activeWorkspace?.cwd], () => {
    text.value = "";
    searchedText.value = "";
    results.value = [];
    error.value = "";
    if (open.value) closeSearchFromButton();
  });
onMounted(() => {
  if (bridge) bridge.value = issueSearch;
  if (githubPane) shared.enterSearch = loadGitHubIssuesOnEnter();
});
// The connection can arrive after the tab opened.
watch(githubAccountId, (id, previous) => {
  if (githubPane && id && !previous) shared.enterSearch = loadGitHubIssuesOnEnter();
});
watch(
  () => routes.value.length > 0,
  (hasRoutes) => {
    if (hasRoutes) refreshMineInBackground(() => myIssues.ensureLoaded());
  },
  { immediate: true },
);
window.addEventListener("resize", onWindowChange);
window.addEventListener("focus", onWindowFocus);
const clockTimer = setInterval(() => {
  clock.value = Date.now();
}, 60_000);
onBeforeUnmount(() => {
  if (bridge?.value === issueSearch) bridge.value = null;
  shared.moreObserver?.disconnect();
  shared.githubSearchRead?.abort();
  cancelGitHubIssueRead();
  clearInterval(clockTimer);
  window.removeEventListener("resize", onWindowChange);
  window.removeEventListener("focus", onWindowFocus);
  if (shared.debounceTimer) clearTimeout(shared.debounceTimer);
  shared.generation++;
});
</script>

<style scoped src="./issue-search/jira-header-search.css"></style>

<style scoped>
.jira-header-search {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 0 1 300px;
  min-width: 160px;
  -webkit-app-region: no-drag;
}
.jira-header-search--standalone {
  flex: 1 1 auto;
  min-width: 0;
  align-items: stretch;
  flex-direction: column;
  gap: 8px;
}

/* The Issues tab of the GitHub inbox: no popover chrome. The filter bar spans
   the pane like .azure-inbox__filters and the content keeps the inbox's 20px
   text inset (the panel's 12px plus the rows' own 8px). */
.jira-header-search--standalone .jira-header-search__panel {
  position: static;
  z-index: auto;
  max-height: none;
  overflow: visible;
  padding: 0 12px 16px;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

/* The panel fills the tab, so the filter bar stays in view: only the results scroll, or the form or the open issue
   as a whole. The tab's section is a filling one (azure-section--fill). */
.jira-header-search--standalone {
  min-height: 0;
}
.jira-header-search--standalone .jira-header-search__panel {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
}
.jira-header-search--standalone .jira-header-search__panel--list {
  overflow-y: hidden;
}

.jira-header-search--standalone .jira-header-search__sources {
  margin: 0 -12px 8px;
  padding: 10px 20px;
  border-bottom: 1px solid var(--border);
}

.jira-header-search__sources {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px;
}

/* GitHub filters: a toolbar row (query, account, repository, state, actions),
   a row of "… by me" checkboxes and a grid of labelled fields. Every control
   is 30px tall so the row lines up. */
.jira-header-search__sources--github {
  flex-direction: column;
  flex-wrap: nowrap;
}

/* Desktop only: the phone keeps the taller touch targets of mobile.css. */
@media (min-width: 769px) and (min-height: 501px) {
  .jira-header-search__sources--github :deep(.custom-select__button) {
    padding-block: 0;
  }
}

/* The header popover has no query field in the first row, so source,
   account, repository and state share one line with the actions at its end. */
.jira-header-search__sources--popover {
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
}

/* Phones (portrait and landscape): the pane's filter bar takes the inbox's
   phone inset (.azure-inbox__filters: 8px 12px) and touch targets are at
   least 34px. Jira rows and
   controls are left untouched. */
@media (max-width: 768px), (max-height: 500px) {
  .jira-header-search--standalone .jira-header-search__sources {
    padding: 8px 12px;
  }
}

.jira-header-search__badge {
  flex: 0 0 auto;
  min-width: 22px;
  height: 20px;
  padding: 0 7px;
  border-radius: 999px;
  border: 1px solid rgba(var(--tint), 0.16);
  background: rgba(var(--tint), 0.08);
  color: var(--muted);
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  line-height: 18px;
  cursor: pointer;
}
.jira-header-search__badge[aria-pressed="true"],
.jira-header-search__badge:hover {
  background: rgba(var(--tint), 0.16);
}
.jira-header-search__field {
  position: relative;
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  container-type: inline-size;
}
@container (max-width: 200px) {
  .jira-header-search__synced {
    display: none;
  }
}
.jira-header-search--mobile {
  flex: 0 0 auto;
  min-width: 0;
}
.jira-header-search__chip {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
}
.jira-header-search__caret {
  flex: 0 0 auto;
  width: 10px;
  height: 10px;
  margin-left: 4px;
  opacity: 0.75;
}
.jira-header-search__tools {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 4px 4px 8px;
}
.jira-header-search__input--panel {
  height: 40px;
  padding: 0 12px;
  border-radius: 8px;
  font-size: 16px;
}
.jira-header-search__counters {
  display: flex;
  align-items: center;
  gap: 6px;
}
.jira-header-search__counter {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid rgba(var(--tint), 0.16);
  background: rgba(var(--tint), 0.08);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.jira-header-search__counter[aria-pressed="true"] {
  background: rgba(var(--tint), 0.18);
  border-color: color-mix(in srgb, var(--accent, var(--text)), transparent 40%);
}
.jira-header-search__counter-count {
  font-weight: 600;
}
.jira-header-search__mobile-age {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--muted);
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.jira-header-search__synced {
  position: absolute;
  right: 10px;
  top: 50%;
  transform: translateY(-50%);
  pointer-events: none;
  color: var(--muted);
  font-size: 11px;
  white-space: nowrap;
}
.jira-header-search__input {
  flex: 1 1 auto;
  min-width: 0;
  width: 100%;
  box-sizing: border-box;
  height: 24px;
  padding: 2px 10px;
  border-radius: 999px;
  border: 1px solid rgba(var(--tint), 0.14);
  background: rgba(var(--tint), 0.07);
  color: var(--text);
  font-size: 12px;
}
.jira-header-search__input:focus {
  outline: none;
  border-color: color-mix(in srgb, var(--accent, var(--text)), transparent 40%);
}
.jira-header-search__panel {
  position: fixed;
  z-index: 1000;
  box-sizing: border-box;
  max-height: min(420px, 70vh);
  overflow-x: hidden;
  overflow-y: auto;
  padding: 4px;
  border-radius: 8px;
  border: 1px solid rgba(var(--tint), 0.16);
  background: var(--panel, var(--bg));
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  font-size: 12px;
}
/* A result list: the panel stays put and only the results scroll, below the actions and filters. */
.jira-header-search__panel--list {
  display: flex;
  flex-direction: column;
  overflow-y: hidden;
}
/* A form or an issue's detail is read and filled in, not scanned: give it more of the window than a result list. */
.jira-header-search__panel--tall {
  max-height: min(680px, 86vh);
}
.jira-header-search__trigger,
.jira-header-search__query {
  display: flex;
  align-items: center;
  gap: 8px;
}
.jira-header-search__trigger {
  min-width: 0;
  flex: 1;
  height: 24px;
  padding: 0 10px;
  border: 1px solid rgba(var(--tint), 0.14);
  border-radius: 999px;
  background: rgba(var(--tint), 0.07);
  color: var(--muted);
  font-size: 12px;
  cursor: pointer;
}
.jira-header-search__backdrop {
  position: fixed;
  inset: 0;
  background: #080b124d;
  z-index: 999;
}
.jira-header-search__panel--unified {
  top: var(--search-top);
  left: 50%;
  transform: translateX(-50%);
  width: min(660px, 94vw);
  max-height: var(--search-space);
  padding: 0;
  border-radius: 12px;
  overflow-y: auto;
  background: var(--panel-elevated, var(--bg));
  border-color: var(--border);
}
.jira-header-search__query {
  padding: 6px 14px;
  border-bottom: 1px solid var(--border);
}
.jira-header-search__panel--unified .jira-header-search__counters {
  flex-wrap: wrap;
}
.jira-header-search__panel--unified .jira-header-search__sources:empty {
  display: none;
}
</style>
