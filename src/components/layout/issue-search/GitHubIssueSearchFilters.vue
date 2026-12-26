<template>
  <div class="jira-header-search__filter-row">
    <input
      v-if="githubPane"
      ref="inputRef"
      v-model="text"
      :disabled="Boolean(issueCreation)"
      :readonly="savingIssueState"
      type="search"
      class="jira-header-search__pane-input"
      :placeholder="`${searchLabel}…`"
      :aria-label="searchLabel"
      autocomplete="off"
      spellcheck="false"
      @input="onInput"
      @focus="onFocus"
      @keydown="onKeydown"
    />
    <CustomSelect
      v-if="!unified && !githubPane && issueSourceOptions.length > 1"
      :model-value="issueProvider"
      aria-label="Issue source"
      :options="issueSourceOptions"
      :disabled="gitlabIssuePane?.busy"
      @update:model-value="selectIssueSource"
    />
    <div v-if="issueProvider === 'github'" class="jira-header-search__filter-actions">
      <button
        v-if="githubPane && githubAccountId"
        type="button"
        class="button button--ghost jira-header-search__refresh"
        :class="{ 'button--pending': busy }"
        :disabled="busy || Boolean(issueCreation)"
        aria-label="Refresh issues"
        title="Search GitHub again with these filters"
        @click="refreshGitHubIssues"
      >
        <span aria-hidden="true">↻</span>
      </button>
      <!-- The Issues tab searches by itself as the filters and the text change (Enter runs it at once) and has
           the refresh button above; only the quick search needs a button. -->
      <button
        v-if="!githubPane && canSearchGitHubWithoutText && !text.trim()"
        type="button"
        class="button button--ghost jira-header-search__icon-button"
        :disabled="busy"
        title="Search GitHub issues with the current filters"
        @click="runSearch(text.trim(), false)"
      >
        <svg class="jira-header-search__icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <circle cx="7" cy="7" r="4.5" />
          <path d="m10.5 10.5 3.5 3.5" />
        </svg>
        Search
      </button>
      <button
        v-if="canCreateGitHubIssue && githubAccountId && !issueCreation"
        type="button"
        class="button button--ghost jira-header-search__icon-button"
        :disabled="savingIssueCreation || savingIssueState"
        title="Write a new GitHub issue in a repository"
        @click="startGitHubIssueCreation"
      >
        <svg class="jira-header-search__icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path d="M8 3v10M3 8h10" />
        </svg>
        New issue
      </button>
      <button
        v-if="!unified && !githubPane && !isMobile"
        type="button"
        class="button button--ghost jira-header-search__close"
        aria-label="Close search"
        title="Close (Esc)"
        :disabled="savingIssueState"
        @click="closeSearchFromButton"
      >
        <span aria-hidden="true">×</span>
      </button>
    </div>
  </div>
  <div v-if="issueProvider === 'github'" class="jira-header-search__filter-row">
    <CustomSelect
      v-if="githubConnections.length && (githubPane || githubConnections.length > 1)"
      :model-value="githubAccountId"
      aria-label="GitHub connection"
      :options="githubConnections.map((account) => ({ value: account.id, label: account.label || account.id }))"
      @update:model-value="githubAccountId = String($event)"
    />
    <CustomSelect
      v-if="!githubWorkspaceScope && githubRepositoryOptions.length > (githubPane ? 1 : 2)"
      :model-value="githubRepositoryScope"
      aria-label="GitHub search repository"
      :options="githubRepositoryOptions"
      @update:model-value="setGitHubSearchRepository"
    />
    <GitHubRepositoryCombobox
      v-if="githubPane && githubConnections.length && !githubWorkspaceScope && githubRepositoryOptions.length === 1"
      v-model.trim="selectedGitHubRepository"
      :connection-id="githubAccountId"
      class="jira-header-search__repo-input"
      maxlength="200"
      aria-label="GitHub search repository"
      placeholder="owner/repo"
      @commit="saveGitHubFilters"
    />
    <!-- The wrapper only notices the first use of the filter, which is when the statuses are read. -->
    <span
      class="jira-header-search__state-filter"
      @focusin="githubStatusesWanted = true"
      @click="githubStatusesWanted = true"
    >
      <CustomSelect
        :model-value="githubSearchStatus ? githubStatusOptionValue(githubSearchStatus) : githubSearchState"
        aria-label="GitHub text search issue state"
        :options="githubStateSelectOptions"
        @update:model-value="setGitHubSearchState"
      />
    </span>
    <CustomSelect
      :model-value="githubSearchUpdatedWithin"
      aria-label="GitHub issue last updated"
      :options="GITHUB_UPDATED_WITHIN_OPTIONS"
      @update:model-value="setGitHubSearchUpdatedWithin"
    />
    <div class="jira-header-search__checks">
      <label v-if="gitHubWorkspaceRepo" class="check-label">
        <input v-model="limitToGitHubWorkspace" type="checkbox" /> {{ gitHubWorkspaceRepo }}
      </label>
      <label class="check-label">
        <input :checked="githubAssignedToMe" type="checkbox" @change="setGitHubAssignedToMe" /> Assigned to me
      </label>
      <label class="check-label">
        <input :checked="githubCommentedByMe" type="checkbox" @change="setGitHubCommentedByMe" /> Commented by me
      </label>
      <label class="check-label">
        <input :checked="githubAuthoredByMe" type="checkbox" @change="setGitHubAuthoredByMe" /> Opened by me
      </label>
    </div>
    <div class="jira-header-search__filter-actions">
      <CustomSelect
        v-if="githubFilterHistory.length"
        model-value=""
        aria-label="Recent GitHub issue filters"
        :options="githubFilterHistoryOptions"
        @update:model-value="restoreRecentGitHubFilters"
      />
      <button
        v-if="hasGitHubSearchFilters"
        type="button"
        class="button button--ghost"
        title="Remove every filter and the repository choice"
        @click="clearGitHubFilters"
      >
        <!-- Short in the quick-search panel, so its bottom row of filters fits on one line. -->
        {{ githubPane ? "Clear filters" : "Clear" }}
      </button>
    </div>
  </div>
  <!-- Quick search keeps to text and the "by me" shortcuts; the field filters belong to the Issues tab. A field
       filter brought back by Recent filters is still shown here, so it can be seen and cleared. -->
  <details
    v-if="issueProvider === 'github' && (githubPane || githubFieldFilterCount)"
    class="disclosure jira-header-search__more-filters"
    :open="githubMoreFiltersOpen"
    @toggle="onMoreFiltersToggle"
  >
    <summary>
      More filters<span v-if="githubFieldFilterCount"> ({{ githubFieldFilterCount }} set)</span>
    </summary>
    <div class="jira-header-search__filter-fields">
      <label>
        <span>Label</span>
        <Combobox
          :model-value="githubSearchLabel"
          :options="githubFilterSuggestions.labels"
          class="jira-header-search__field-input"
          maxlength="100"
          :toggle-label="'Show labels'"
          :auto-activate="false"
          :max-rows="100"
          empty-text=""
          :loading="githubFilterOptionsLoading"
          loading-text="Loading suggestions…"
          @commit="commitGitHubFieldFilter('label', $event)"
        />
      </label>
      <label>
        <span>Milestone</span>
        <Combobox
          :model-value="githubSearchMilestone"
          :options="githubFilterSuggestions.milestones"
          class="jira-header-search__field-input"
          maxlength="100"
          :toggle-label="'Show milestones'"
          :auto-activate="false"
          :max-rows="100"
          empty-text=""
          :loading="githubFilterOptionsLoading"
          loading-text="Loading suggestions…"
          @commit="commitGitHubFieldFilter('milestone', $event)"
        />
      </label>
      <label>
        <span>Author</span>
        <Combobox
          :model-value="githubSearchAuthor"
          :options="githubFilterSuggestions.users"
          class="jira-header-search__field-input"
          maxlength="100"
          :toggle-label="'Show users'"
          :auto-activate="false"
          :max-rows="100"
          empty-text=""
          :loading="githubFilterOptionsLoading"
          loading-text="Loading suggestions…"
          :disabled="githubAuthoredByMe"
          @commit="commitGitHubFieldFilter('author', $event)"
        />
      </label>
      <label>
        <span>Assignee</span>
        <Combobox
          :model-value="githubSearchAssignee"
          :options="githubFilterSuggestions.users"
          class="jira-header-search__field-input"
          maxlength="100"
          :toggle-label="'Show users'"
          :auto-activate="false"
          :max-rows="100"
          empty-text=""
          :loading="githubFilterOptionsLoading"
          loading-text="Loading suggestions…"
          :disabled="githubAssignedToMe"
          @commit="commitGitHubFieldFilter('assignee', $event)"
        />
      </label>
      <label>
        <span>Commenter</span>
        <Combobox
          :model-value="githubSearchCommenter"
          :options="githubFilterSuggestions.users"
          class="jira-header-search__field-input"
          maxlength="100"
          :toggle-label="'Show users'"
          :auto-activate="false"
          :max-rows="100"
          empty-text=""
          :loading="githubFilterOptionsLoading"
          loading-text="Loading suggestions…"
          :disabled="githubCommentedByMe"
          @commit="commitGitHubFieldFilter('commenter', $event)"
        />
      </label>
    </div>
  </details>
</template>

<script setup lang="ts">
import CustomSelect from "../../common/CustomSelect.vue";
import GitHubRepositoryCombobox from "../../common/GitHubRepositoryCombobox.vue";
import Combobox from "../../common/Combobox.vue";
import { useIssueSearchContext } from "./issue-search-context.js";

const {
  githubPane,
  text,
  issueCreation,
  savingIssueState,
  searchLabel,
  onInput,
  onFocus,
  onKeydown,
  unified,
  issueSourceOptions,
  issueProvider,
  gitlabIssuePane,
  selectIssueSource,
  githubAccountId,
  busy,
  refreshGitHubIssues,
  canSearchGitHubWithoutText,
  runSearch,
  store,
  savingIssueCreation,
  startGitHubIssueCreation,
  canCreateGitHubIssue,
  isMobile,
  closeSearchFromButton,
  githubConnections,
  githubWorkspaceScope,
  githubRepositoryOptions,
  githubRepositoryScope,
  setGitHubSearchRepository,
  selectedGitHubRepository,
  saveGitHubFilters,
  githubStatusesWanted,
  githubSearchStatus,
  githubStatusOptionValue,
  githubSearchState,
  githubStateSelectOptions,
  setGitHubSearchState,
  githubSearchUpdatedWithin,
  GITHUB_UPDATED_WITHIN_OPTIONS,
  setGitHubSearchUpdatedWithin,
  gitHubWorkspaceRepo,
  limitToGitHubWorkspace,
  githubAssignedToMe,
  setGitHubAssignedToMe,
  githubCommentedByMe,
  setGitHubCommentedByMe,
  githubAuthoredByMe,
  setGitHubAuthoredByMe,
  githubFilterHistory,
  githubFilterHistoryOptions,
  restoreRecentGitHubFilters,
  hasGitHubSearchFilters,
  clearGitHubFilters,
  githubFieldFilterCount,
  githubMoreFiltersOpen,
  onMoreFiltersToggle,
  githubSearchLabel,
  githubFilterSuggestions,
  githubFilterOptionsLoading,
  commitGitHubFieldFilter,
  githubSearchMilestone,
  githubSearchAuthor,
  githubSearchAssignee,
  githubSearchCommenter,
  inputRef,
} = useIssueSearchContext();
</script>

<style scoped src="./jira-header-search.css"></style>

<style scoped>
.jira-header-search__checks {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  min-height: 30px;
}

/* Portrait phones: GitHub result rows give the title its own line, and every
   control fills its row, so rows wrap into even columns instead of ragged
   half-rows; an odd last filter field spans both columns. Landscape keeps the desktop's content-sized toolbar rows. */
@media (max-width: 560px) {
  .jira-header-search__filter-fields {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .jira-header-search__filter-fields > label:last-child:nth-child(odd) {
    grid-column: 1 / -1;
  }
}
</style>
