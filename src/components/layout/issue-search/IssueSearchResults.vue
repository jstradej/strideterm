<template>
  <div class="jira-header-search__results">
    <template v-if="showMine">
      <div v-if="!isMobile" class="jira-header-search__mine-head">
        <span class="jira-header-search__mine-title">{{ listTitle }}</span>
        <span class="jira-header-search__mine-age">{{ listAgeText }}</span>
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
      <p v-if="!visibleRows.length" class="jira-header-search__status" role="status">{{ listEmptyText }}</p>
    </template>
    <p
      v-else-if="isMobile && !text.trim() && !searchedText && !searchedWithoutText"
      class="jira-header-search__status"
      role="status"
    >
      {{ issueProvider === "jira" ? listEmptyText : "Enter an issue number, URL, or search terms." }}
    </p>
    <template v-else>
      <p v-if="searching" class="jira-header-search__status jira-header-search__searching" role="status">
        <Spinner size="sm" aria-hidden="true" />
        {{
          issueProvider === "jira" && isIssueKey(text.trim()) ? "Looking up the issue…" : `Searching ${providerLabel}…`
        }}
      </p>
      <p v-else-if="error" class="jira-header-search__status jira-header-search__status--error" role="alert">
        {{ error }}
      </p>
      <p
        v-else-if="issueProvider === 'github' && text.trim().length === 1"
        class="jira-header-search__status"
        role="status"
      >
        Type at least 2 characters to search.
      </p>
      <p v-else-if="(searchedText || searchedWithoutText) && !results.length" class="jira-header-search__status">
        {{ githubPane ? "No issues match these filters" : "No issues found." }}
      </p>
      <p v-else-if="githubPane && githubAccountId && !results.length" class="jira-header-search__status">
        {{
          canSearchGitHubWithoutText
            ? "Select Search or Refresh to apply these filters."
            : "Enter an issue number, URL, or search terms, or choose a repository or filter."
        }}
      </p>
    </template>
    <div
      v-if="
        githubPane &&
        // A stored list that is being refreshed keeps showing its age.
        (!searching || githubUpdatedText) &&
        ((githubTotalCount !== undefined && results.length) || githubUpdatedText)
      "
      class="jira-header-search__status jira-header-search__result-meta"
    >
      <span v-if="githubTotalCount !== undefined && results.length" :title="githubTitleScanTitle">
        Showing {{ results.length }} · GitHub reports {{ githubTotalCount }} matches{{ githubTitleScanText }}
      </span>
      <span v-if="githubUpdatedText" :title="githubFetchedAtTitle">Updated {{ githubUpdatedText }}</span>
    </div>
    <p
      v-else-if="issueProvider === 'github' && !searching && githubTotalCount !== undefined && results.length"
      class="jira-header-search__status"
    >
      Showing {{ results.length }} · GitHub reports {{ githubTotalCount }} matches{{ githubTitleScanText }}
    </p>
    <!-- The Issues tab lists issues by repository, as the inbox does pull requests: the same cards, one line per
         issue. -->
    <div v-if="githubGrouped" class="jira-header-search__groups">
      <section v-for="group in githubGroups" :key="group.key" class="azure-repo-group">
        <h2 class="azure-repo-group__heading">
          <button
            type="button"
            class="azure-repo-group__header"
            :aria-expanded="!group.collapsed"
            :title="group.collapsed ? 'Show this group' : 'Hide this group'"
            @click="toggleRepositoryGroup(group.key)"
          >
            <svg class="pr-icon azure-repo-group__chevron" viewBox="0 0 24 24" aria-hidden="true">
              <path v-for="d in group.collapsed ? PR_ICONS.chevronRight : PR_ICONS.chevronDown" :key="d" :d="d" />
            </svg>
            <span class="azure-repo-group__tile" aria-hidden="true">
              <svg class="pr-icon" viewBox="0 0 24 24">
                <path v-for="d in PR_ICONS.folderGit" :key="d" :d="d" />
              </svg>
            </span>
            <span class="azure-repo-group__title">
              <span v-if="group.owner" class="azure-repo-group__project">{{ group.owner }} /</span>
              <span class="azure-repo-group__name">{{ group.name }}</span>
            </span>
            <span class="azure-repo-group__count">{{ group.count }}</span>
          </button>
        </h2>
        <div v-if="!group.collapsed" class="azure-repo-group__body">
          <div
            v-for="{ issue, index } in group.rows"
            :key="`${issue.ref.connectionId}:${issue.ref.issueId}`"
            class="azure-pr-row jira-issue-row"
            :class="{
              'jira-issue-row--active': index === activeIndex,
              'jira-header-search__result--stale': searching,
            }"
          >
            <div class="azure-pr-row__line">
              <!-- The row opens the issue; the actions are siblings of it, as a button cannot hold buttons. -->
              <button
                type="button"
                class="azure-pr-row__info jira-issue-row__main"
                :aria-selected="isMobile ? undefined : index === activeIndex ? 'true' : 'false'"
                :title="issue.summary || issue.ref.issueKey"
                @mousedown.prevent
                @mouseenter="activeIndex = index"
                @click="openIssue(issue)"
              >
                <span class="azure-pr-row__id">#{{ issue.github!.number }}</span>
                <span class="azure-pr-row__title">
                  <strong class="azure-pr-row__name">{{ issue.summary || "" }}</strong>
                  <span
                    v-if="issue.github!.labels?.length"
                    class="jira-header-search__labels"
                    :title="issue.github!.labels.join(', ')"
                  >
                    <span
                      v-for="label in issue.github!.labels.slice(0, 5)"
                      :key="label"
                      class="jira-header-search__label"
                      >{{ label }}</span
                    >
                    <span v-if="issue.github!.labels.length > 5" class="jira-header-search__label"
                      >+{{ issue.github!.labels.length - 5 }}</span
                    >
                  </span>
                  <span v-if="githubConnections.length > 1" class="jira-header-search__source">{{
                    sourceLabel(issue)
                  }}</span>
                </span>
                <span
                  class="jira-header-search__state"
                  :data-github-state="issue.github!.state"
                  :data-github-status-category="gitHubIssuePill(issue.github!).category"
                  :title="gitHubIssuePill(issue.github!).title"
                  >{{
                    gitHubIssuePill(issue.github!).category ? gitHubIssuePill(issue.github!).label : issue.status
                  }}</span
                >
                <span
                  :class="['azure-pr-row__author', isOwnGitHubIssue(issue) && 'azure-pr-row__author--you']"
                  :title="issue.github!.author || undefined"
                  >{{ isOwnGitHubIssue(issue) ? "You" : issue.github!.author || "" }}</span
                >
                <span
                  class="azure-pr-row__age"
                  :title="issue.github!.updatedAt ? `Updated ${formatExactTime(issue.github!.updatedAt)}` : undefined"
                  >{{ formatRelative(issue.github!.updatedAt) }}</span
                >
              </button>
              <div class="azure-pr-row__actions">
                <button
                  v-if="canStartGitHubDevelopment"
                  type="button"
                  class="azure-pr-row__btn azure-pr-row__btn--primary"
                  :disabled="savingIssueState"
                  title="Create a branch and a workspace for this issue"
                  @mousedown.prevent
                  @click="issue.github && store.openGitHubIssueDevelopment(issue.github)"
                >
                  Start development
                </button>
                <a
                  class="azure-pr-row__btn azure-pr-row__btn--icon"
                  :href="issue.github!.url"
                  target="_blank"
                  rel="noopener noreferrer"
                  :aria-label="`Open #${issue.github!.number} on GitHub`"
                  title="Open this issue on GitHub in the browser"
                  @mousedown.prevent
                >
                  <svg class="pr-icon" viewBox="0 0 24 24" aria-hidden="true">
                    <path v-for="d in PR_ICONS.external" :key="d" :d="d" />
                  </svg>
                </a>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
    <button
      v-for="(issue, index) in flatRows"
      :key="`${issue.ref.connectionId}:${issue.ref.issueId}`"
      type="button"
      :role="isMobile || issueProvider === 'github' ? undefined : 'option'"
      class="jira-header-search__result"
      :class="{
        'jira-header-search__result--active': index === activeIndex,
        'jira-header-search__result--github': issue.github,
        'jira-header-search__result--stale': issue.github && searching,
      }"
      :aria-selected="isMobile ? undefined : index === activeIndex ? 'true' : 'false'"
      :title="issue.summary || issue.ref.issueKey"
      @mousedown.prevent
      @mouseenter="activeIndex = index"
      @click="openIssue(issue)"
    >
      <template v-if="issue.github">
        <span
          class="jira-header-search__state"
          :data-github-state="issue.github.state"
          :data-github-status-category="gitHubIssuePill(issue.github).category"
          :title="gitHubIssuePill(issue.github).title"
          >{{ gitHubIssuePill(issue.github).category ? gitHubIssuePill(issue.github).label : issue.status }}</span
        >
        <span class="jira-header-search__github-row">
          <span class="jira-header-search__summary">{{ issue.summary || "" }}</span>
          <span class="jira-header-search__github-row-meta">
            <span class="jira-header-search__key">{{ issue.ref.issueKey }}</span>
            <span
              v-if="formatRelativeAge(issue.github.updatedAt, clock)"
              :title="`Updated ${formatExactTime(issue.github.updatedAt)}`"
            >
              · updated {{ formatRelativeAgeLong(issue.github.updatedAt, clock) }}</span
            >
            <span v-if="issue.github.author"> · {{ issue.github.author }}</span>
          </span>
          <span
            v-if="issue.github.labels?.length"
            class="jira-header-search__labels"
            :title="issue.github.labels.join(', ')"
          >
            <span v-for="label in issue.github.labels.slice(0, 5)" :key="label" class="jira-header-search__label">{{
              label
            }}</span>
            <span v-if="issue.github.labels.length > 5" class="jira-header-search__label"
              >+{{ issue.github.labels.length - 5 }}</span
            >
          </span>
        </span>
        <span v-if="githubConnections.length > 1" class="jira-header-search__source">{{ sourceLabel(issue) }}</span>
      </template>
      <template v-else>
        <span class="jira-header-search__key">{{ issue.ref.issueKey }}</span>
        <span class="jira-header-search__summary">{{ issue.summary || "" }}</span>
        <span v-if="issue.status" class="jira-header-search__state" :data-category="issue.statusCategory || ''">{{
          issue.status
        }}</span>
        <span v-if="routes.length > 1" class="jira-header-search__source">{{ sourceLabel(issue) }}</span>
      </template>
    </button>
    <button
      v-if="issueProvider === 'jira' && !showMine && searchedText && !busy && !isIssueKey(searchedText)"
      type="button"
      class="jira-header-search__all"
      :class="{ 'jira-header-search__result--active': activeIndex === results.length }"
      @mousedown.prevent
      @mouseenter="activeIndex = results.length"
      @click="showAllInInbox"
    >
      Show all results in the Jira inbox
      <span v-if="truncated" class="jira-header-search__more">(more than {{ results.length }})</span>
    </button>
    <button
      v-if="showMine"
      type="button"
      class="jira-header-search__all"
      :class="{ 'jira-header-search__result--active': activeIndex === visibleRows.length }"
      @mousedown.prevent
      @mouseenter="activeIndex = visibleRows.length"
      @click="openInboxIssues"
    >
      Open the Jira inbox
      <span v-if="myIssues.hasMore.value" class="jira-header-search__more">(counts cover your 50 latest)</span>
    </button>
    <button
      v-if="issueProvider === 'github' && githubNextPage && error"
      type="button"
      class="button button--ghost"
      :disabled="busy"
      title="Load the next page of results"
      @click="runSearch(searchedText, false, githubNextPage)"
    >
      Retry loading issues
    </button>
    <!-- Without IntersectionObserver the list cannot load itself as it is scrolled. -->
    <button
      v-else-if="issueProvider === 'github' && githubNextPage && !hasIntersectionObserver"
      type="button"
      class="button button--ghost"
      :disabled="busy"
      title="Load the next page of results"
      @click="runSearch(searchedText, false, githubNextPage)"
    >
      {{ busy ? "Loading more issues…" : "Load more issues" }}
    </button>
    <template v-else-if="issueProvider === 'github' && githubNextPage">
      <p v-if="loadingMore" class="jira-header-search__status jira-header-search__loading-more" role="status">
        Loading more issues…
      </p>
      <div ref="moreSentinel" class="jira-header-search__sentinel" aria-hidden="true"></div>
    </template>
    <p v-else-if="issueProvider === 'github' && githubReachedResultLimit && !busy" class="jira-header-search__status">
      GitHub search returns at most {{ githubReachedResultLimit }} issues. Narrow your filters to see the rest.
    </p>
    <p v-else-if="issueProvider === 'github' && truncated && !busy" class="jira-header-search__status">
      GitHub returned a partial result. Narrow the search to see more relevant issues.
    </p>
  </div>
</template>

<script setup lang="ts">
import Spinner from "../../common/Spinner.vue";
import { PR_ICONS } from "../../workspace/prRowFormat.js";
import { gitHubIssuePill } from "../../../../electron/shared/github-issue.js";
import { formatExactTime, formatRelativeAge, formatRelativeAgeLong } from "../../../app/relative-age.js";
import { formatRelative } from "../../workspace/azure/azurePipelineFormat.js";
import { useIssueSearchContext } from "./issue-search-context.js";

const {
  showMine,
  isMobile,
  listTitle,
  listAgeText,
  myIssues,
  refreshMine,
  visibleRows,
  listEmptyText,
  text,
  searchedText,
  searchedWithoutText,
  issueProvider,
  searching,
  isIssueKey,
  providerLabel,
  error,
  results,
  githubPane,
  githubAccountId,
  canSearchGitHubWithoutText,
  githubUpdatedText,
  githubTotalCount,
  githubTitleScanTitle,
  githubTitleScanText,
  githubFetchedAtTitle,
  githubGrouped,
  githubGroups,
  toggleRepositoryGroup,
  activeIndex,
  openIssue,
  githubConnections,
  sourceLabel,
  isOwnGitHubIssue,
  canStartGitHubDevelopment,
  savingIssueState,
  store,
  flatRows,
  clock,
  routes,
  busy,
  showAllInInbox,
  truncated,
  openInboxIssues,
  githubNextPage,
  runSearch,
  hasIntersectionObserver,
  loadingMore,
  githubReachedResultLimit,
  moreSentinel,
} = useIssueSearchContext();
</script>

<style scoped src="./jira-header-search.css"></style>

<style scoped>
.jira-header-search__result-meta {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 2px 12px;
}

/* Phones (portrait and landscape): the pane's filter bar takes the inbox's
   phone inset (.azure-inbox__filters: 8px 12px) and touch targets are at
   least 34px. Jira rows and
   controls are left untouched. */
@media (max-width: 768px), (max-height: 500px) {
  .jira-header-search__result--github {
    min-height: 34px;
  }
}

/* Portrait phones: GitHub result rows give the title its own line, and every
   control fills its row, so rows wrap into even columns instead of ragged
   half-rows; an odd last filter field spans both columns. Landscape keeps the desktop's content-sized toolbar rows. */
@media (max-width: 560px) {
  .jira-header-search__result--github .jira-header-search__summary {
    white-space: normal;
    overflow-wrap: anywhere;
  }
}
.jira-header-search__mine-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 6px 8px 4px;
  border-bottom: 1px solid rgba(var(--tint), 0.1);
  margin-bottom: 2px;
}
.jira-header-search__mine-title {
  font-weight: 600;
}
.jira-header-search__mine-age {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--muted);
  font-size: 11px;
  overflow-wrap: anywhere;
}
.jira-header-search__panel--list > .jira-header-search__results {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
}
.jira-header-search__status--error {
  color: var(--danger, #e5534b);
  white-space: normal;
  overflow-wrap: anywhere;
}
.jira-header-search__result,
.jira-header-search__all {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.jira-header-search__result--active {
  background: rgba(var(--tint), 0.1);
}
.jira-header-search__key {
  flex: 0 0 auto;
  font-weight: 600;
  white-space: nowrap;
}
.jira-header-search__summary {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* GitHub rows: the title on top, repository#number, age and author below, and the state as a coloured pill. */
.jira-header-search__result--github {
  align-items: flex-start;
  padding-block: 7px;
}
.jira-header-search__github-row {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.jira-header-search__github-row .jira-header-search__summary {
  font-weight: 600;
}
.jira-header-search__github-row-meta {
  overflow: hidden;
  color: var(--muted);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.jira-header-search__github-row-meta .jira-header-search__key {
  font-weight: 500;
}
/* Labels are a hint, not a colour code: muted text on a faint tint, GitHub's own label colours are not used. */
.jira-header-search__labels {
  display: flex;
  flex-wrap: wrap;
  gap: 3px 4px;
  min-width: 0;
}
.jira-header-search__label {
  max-width: 100%;
  overflow: hidden;
  padding: 0 6px;
  border: 1px solid color-mix(in srgb, var(--muted) 30%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, var(--muted) 8%, transparent);
  color: var(--muted);
  font-size: 11px;
  line-height: 16px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* The Issues tab: issues in the inbox's repository cards (review.css), one line per issue like a pull request row:
   number, title with its labels, status, author, age, then the actions. The row is its own container, so a narrow pane
   wraps the line as the inbox does. */
.jira-header-search__groups {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 8px 0 16px;
}
.jira-issue-row .azure-pr-row__info {
  grid-template-columns: 56px minmax(0, 1fr) 84px 140px 64px;
}
.jira-issue-row--active {
  background: rgba(var(--tint), 0.1);
}
/* The info is a button (it opens the issue) laid out like the inbox's info grid. */
.jira-issue-row__main {
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.jira-issue-row .azure-pr-row__name {
  font-weight: 600;
}
.jira-issue-row .azure-pr-row__title .jira-header-search__labels {
  flex: 0 8 auto;
  flex-wrap: nowrap;
  overflow: hidden;
}
.jira-issue-row .azure-pr-row__title .jira-header-search__label {
  flex: 0 1 auto;
}
.jira-issue-row .azure-pr-row__btn {
  white-space: nowrap;
  text-decoration: none;
}
@container pr-row (max-width: 720px) {
  /* There is no toggle before the number, so the second line starts under the title's own start. */
  .jira-issue-row .azure-pr-row__info .azure-pr-row__id {
    margin-left: 0;
  }
  .jira-issue-row .azure-pr-row__author {
    max-width: 40%;
  }
}
.jira-header-search__sentinel {
  height: 1px;
}
.jira-header-search__loading-more {
  font-size: 12px;
}
.jira-header-search__result--stale {
  opacity: 0.55;
}
.jira-header-search__searching {
  display: flex;
  align-items: center;
  gap: 8px;
}
.jira-header-search__all {
  margin-top: 2px;
  border-top: 1px solid rgba(var(--tint), 0.1);
  border-radius: 0 0 6px 6px;
  color: var(--muted);
}
.jira-header-search__more {
  color: var(--muted);
}
.jira-header-search__panel--unified .jira-header-search__results {
  min-height: 44px;
}
</style>
