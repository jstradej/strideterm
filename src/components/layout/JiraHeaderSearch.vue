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
                v-if="store.getApi()?.createGitHubIssue && githubAccountId && !issueCreation"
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
              v-if="
                githubPane && githubConnections.length && !githubWorkspaceScope && githubRepositoryOptions.length === 1
              "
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
                <input :checked="githubCommentedByMe" type="checkbox" @change="setGitHubCommentedByMe" /> Commented by
                me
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
        <article
          v-else-if="issueCreation"
          class="jira-header-search__github-issue jira-header-search__github-card"
          @keydown.esc.stop="closeGitHubIssueCreation"
        >
          <h3>New GitHub issue</h3>
          <p class="jira-header-search__meta">
            GitHub account · {{ issueCreation.account }} · {{ issueCreation.host }}
          </p>
          <p
            v-if="issueCreationNotice"
            :role="issueCreationNoticeIsError ? 'alert' : 'status'"
            class="jira-header-search__notice"
            :class="{ 'jira-header-search__notice--error': issueCreationNoticeIsError }"
          >
            {{ issueCreationNotice }}
          </p>
          <template v-if="issueCreationResult?.state === 'created'">
            <a :href="issueCreationResult.issue.url" target="_blank" rel="noopener noreferrer">
              {{ issueCreationResult.issue.repository }}#{{ issueCreationResult.issue.number }}
            </a>
            <GitHubAttachmentsCard
              v-if="createAttachments.files.value.length"
              v-model:open="createAttachmentsOpen"
              :draft="createAttachments"
              mode="create"
              :target="createdAttachmentTarget"
              :issue-url="issueCreationResult.issue.url"
              locked
            />
          </template>
          <template v-else-if="issueCreationResult?.state === 'uncertain'">
            <h4>{{ issueCreation.title }}</h4>
            <pre v-if="issueCreation.body">{{ issueCreation.body }}</pre>
            <a :href="issueCreationResult.repositoryUrl" target="_blank" rel="noopener noreferrer">
              Check repository issues on GitHub
            </a>
          </template>
          <form
            v-else
            class="jira-header-search__github-edit"
            @submit.prevent="submitGitHubIssueCreation"
            @paste="onCreateFormPaste"
          >
            <label>
              <span>Repository</span>
              <GitHubRepositoryCombobox
                v-model="issueCreation.repository"
                :connection-id="githubAccountId"
                aria-label="Repository"
                placeholder="owner/repo"
                maxlength="200"
                required
                :disabled="savingIssueCreation"
              />
            </label>
            <label>
              <span>Title</span>
              <input
                v-model="issueCreation.title"
                class="input"
                type="text"
                maxlength="256"
                required
                :disabled="savingIssueCreation"
              />
            </label>
            <label>
              <span>Description</span>
              <textarea
                v-model="issueCreation.body"
                class="input textarea"
                :maxlength="gitHubIssueBodyLimit"
                rows="5"
                :disabled="savingIssueCreation"
              />
            </label>
            <GitHubAttachmentsCard
              v-model:open="createAttachmentsOpen"
              :draft="createAttachments"
              mode="create"
              :disabled="savingIssueCreation"
            />
            <footer class="dialog__footer dialog__footer--end">
              <button
                type="button"
                class="button button--ghost"
                :disabled="savingIssueCreation"
                :title="issueCreationNeedsReview ? 'Close the new issue form' : 'Discard the new issue'"
                @click="closeGitHubIssueCreation"
              >
                {{ issueCreationNeedsReview ? "Close" : "Cancel" }}
              </button>
              <button
                type="submit"
                class="button"
                :disabled="savingIssueCreation || issueCreationNeedsReview"
                title="Create this issue on GitHub"
              >
                {{ savingIssueCreation ? "Creating…" : "Create issue" }}
              </button>
            </footer>
          </form>
          <footer
            v-if="issueCreationResult?.state === 'created' || issueCreationResult?.state === 'uncertain'"
            class="dialog__footer dialog__footer--end"
          >
            <button
              type="button"
              class="button button--ghost"
              :disabled="savingIssueCreation"
              title="Close and go back to the search"
              @click="closeGitHubIssueCreation"
            >
              Close
            </button>
            <button
              v-if="issueCreationResult?.state === 'created'"
              type="button"
              :class="['button', canStartGitHubDevelopment && 'button--ghost']"
              title="Show the new issue here"
              @click="viewCreatedGitHubIssue"
            >
              View issue
            </button>
            <button
              v-if="issueCreationResult?.state === 'created' && canStartGitHubDevelopment"
              type="button"
              class="button"
              title="Create a branch and a workspace for this issue."
              @click="startDevelopmentFromCreatedGitHubIssue"
            >
              Start development
            </button>
          </footer>
        </article>
        <template v-else-if="selectedGitHubIssue">
          <article class="jira-header-search__github-issue">
            <div class="jira-header-search__issue-bar">
              <button
                type="button"
                class="button button--ghost jira-header-search__icon-button"
                :disabled="savingIssueState"
                title="Go back to the search results"
                @click="backToGitHubResults"
              >
                <svg class="jira-header-search__icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path d="M13 8H3M7 4 3 8l4 4" />
                </svg>
                Back to results
              </button>
              <a
                class="button button--ghost jira-header-search__external"
                :href="selectedGitHubIssue.url"
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Open on GitHub"
                title="Open this issue on GitHub in the browser"
                ><span aria-hidden="true">↗</span></a
              >
              <button
                v-if="!githubPane && !isMobile"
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
            <h3>{{ selectedGitHubIssue.title }}</h3>
            <p class="jira-header-search__meta jira-header-search__meta--state">
              <span
                v-if="gitHubIssueStatusOptions.length && !issueEditDraft"
                class="jira-header-search__status-picker"
                :data-github-state="selectedGitHubIssue.state"
                :data-github-status-category="gitHubIssuePill(selectedGitHubIssue).category"
                :title="gitHubIssuePill(selectedGitHubIssue).title"
              >
                <CustomSelect
                  button-class="jira-header-search__status-picker-button"
                  aria-label="Change status"
                  :model-value="changingIssueStatus ? '' : gitHubIssueCurrentStatusId"
                  :placeholder="changingIssueStatus ? 'Changing status…' : gitHubIssuePill(selectedGitHubIssue).label"
                  :options="gitHubIssueStatusSelectOptions"
                  :disabled="savingIssueState"
                  @update:model-value="chooseGitHubIssueStatusById(String($event))"
                />
              </span>
              <strong
                v-else
                class="jira-header-search__state jira-header-search__state--detail"
                :data-github-state="selectedGitHubIssue.state"
                :data-github-status-category="gitHubIssuePill(selectedGitHubIssue).category"
                :title="gitHubIssuePill(selectedGitHubIssue).title"
                >{{ gitHubIssuePill(selectedGitHubIssue).label }}</strong
              >
              {{ selectedGitHubIssue.repository }}#{{ selectedGitHubIssue.number }}
              <template v-if="selectedGitHubIssue.closeReason">
                · {{ gitHubIssueCloseReasonLabels[selectedGitHubIssue.closeReason] }}
              </template>
              <template v-if="selectedGitHubIssue.locked"> · Conversation is locked.</template>
            </p>
            <p
              v-if="
                selectedGitHubIssue.createdAt ||
                selectedGitHubIssue.author ||
                selectedGitHubIssue.closedAt ||
                formatRelativeAge(selectedGitHubIssue.updatedAt, clock)
              "
              class="jira-header-search__meta"
            >
              <span v-if="selectedGitHubIssue.createdAt || selectedGitHubIssue.author">
                Opened
                <time
                  v-if="selectedGitHubIssue.createdAt"
                  :datetime="selectedGitHubIssue.createdAt"
                  :title="formatExactTime(selectedGitHubIssue.createdAt)"
                  >{{ formatRelativeAgeLong(selectedGitHubIssue.createdAt, clock) }}</time
                >
                <template v-if="selectedGitHubIssue.author"> by {{ selectedGitHubIssue.author }}</template>
              </span>
              <span v-if="selectedGitHubIssue.closedAt">
                Closed
                <time :datetime="selectedGitHubIssue.closedAt" :title="formatExactTime(selectedGitHubIssue.closedAt)">{{
                  formatRelativeAgeLong(selectedGitHubIssue.closedAt, clock)
                }}</time>
              </span>
              <span v-if="formatRelativeAge(selectedGitHubIssue.updatedAt, clock)">
                updated
                <time :datetime="selectedGitHubIssue.updatedAt" :title="formatExactTime(selectedGitHubIssue.updatedAt)">
                  {{ formatRelativeAgeLong(selectedGitHubIssue.updatedAt, clock) }}
                </time>
              </span>
            </p>
            <p
              v-if="
                selectedGitHubIssue.assignees?.length ||
                selectedGitHubIssue.labels?.length ||
                selectedGitHubIssue.milestone
              "
              class="jira-header-search__meta"
            >
              <span v-if="selectedGitHubIssue.assignees?.length">
                Assigned to {{ selectedGitHubIssue.assignees.join(", ") }}
              </span>
              <span v-if="selectedGitHubIssue.labels?.length">
                Labels: {{ selectedGitHubIssue.labels.join(", ") }}
              </span>
              <span v-if="selectedGitHubIssue.milestone">Milestone: {{ selectedGitHubIssue.milestone }}</span>
            </p>
            <div class="jira-header-search__issue-primary">
              <button
                v-if="canStartGitHubDevelopment && !error"
                type="button"
                class="button"
                :disabled="savingIssueState || busy"
                :title="busy ? 'Available once the issue has loaded' : 'Create a branch and a workspace for this issue'"
                @click="startDevelopmentFromGitHubIssue()"
              >
                Start development
              </button>
              <button
                v-if="!githubPane && githubInboxId"
                type="button"
                class="button button--ghost"
                title="Show this issue in the Issues tab of the GitHub inbox, where it can be edited"
                :disabled="savingIssueState"
                @click="openSelectedGitHubIssueInInbox"
              >
                Open in inbox
              </button>
            </div>
            <p v-if="error" role="alert" class="jira-header-search__notice jira-header-search__notice--error">
              {{ error }}
            </p>
            <div v-if="error && !busy" class="jira-header-search__actions">
              <button
                type="button"
                class="button button--ghost"
                title="Load the issue from GitHub again"
                @click="loadGitHubIssueDetail(selectedGitHubIssue)"
              >
                Retry issue details
              </button>
            </div>
            <pre v-if="selectedGitHubIssue.body" class="jira-header-search__body">{{ selectedGitHubIssue.body }}</pre>
            <!-- Where the description goes, so the detail keeps its layout while it loads. -->
            <p
              v-else-if="busy"
              role="status"
              class="jira-header-search__body jira-header-search__body--loading"
              data-testid="github-issue-loading"
            >
              <Spinner size="sm" aria-hidden="true" />
              Loading issue…
            </p>
            <IssueAttachmentStrip
              v-if="selectedGitHubIssue.body && !busy"
              :connection-id="selectedGitHubIssue.connectionId"
              :repository="selectedGitHubIssue.repository"
              :issue-number="selectedGitHubIssue.number"
              :text="selectedGitHubIssue.body"
              :host="selectedGitHubHost"
              label="Attachments in the description"
            />
            <div
              v-if="canLinkGitHubIssue && githubLinkOpen && !busy && !error"
              class="jira-header-search__workspace-link jira-header-search__github-card"
            >
              <CustomSelect
                :model-value="githubLinkWorkspaceId"
                :options="[
                  { value: '', label: 'Choose Git workspace' },
                  ...githubLinkTargets.map(({ id, name }) => ({ value: id, label: name })),
                ]"
                aria-label="Git workspace for this issue"
                @update:model-value="githubLinkWorkspaceId = String($event)"
              />
              <button
                type="button"
                :class="['button', 'button--ghost', githubLinkBusy && 'button--busy']"
                :disabled="!githubLinkWorkspace || githubLinkBusy"
                :title="
                  !githubLinkWorkspace
                    ? 'Choose a Git workspace first'
                    : linkedGitHubIssue
                      ? 'Remove the link between this issue and the workspace'
                      : 'Link this issue to the workspace, so the workspace shows it'
                "
                @click="toggleGitHubWorkspaceLink"
              >
                {{
                  linkedGitHubIssue
                    ? githubLinkBusy
                      ? "Unlinking…"
                      : "Unlink issue"
                    : githubLinkBusy
                      ? "Linking…"
                      : "Link issue"
                }}
              </button>
              <p v-if="githubLinkNotice" role="status" class="jira-header-search__notice">{{ githubLinkNotice }}</p>
            </div>
            <!-- Editing lives in the Issues tab; quick search only previews and hands the issue over. -->
            <div
              v-if="githubPane && (store.getApi()?.updateGitHubIssue || mobileGitHubIssueComments) && !busy && !error"
            >
              <p
                v-if="issueStateNotice"
                :role="issueStateNoticeIsError ? 'alert' : 'status'"
                class="jira-header-search__notice"
                :class="{ 'jira-header-search__notice--error': issueStateNoticeIsError }"
              >
                {{ issueStateNotice }}
              </p>
              <a v-if="postedIssueComment" :href="postedIssueComment" target="_blank" rel="noopener noreferrer">
                View posted comment
              </a>
              <div v-if="issueStateNeedsRefresh" class="jira-header-search__actions">
                <button
                  type="button"
                  class="button button--ghost"
                  title="Read the issue from GitHub again to see the result of the change"
                  @click="loadGitHubIssueDetail(selectedGitHubIssue)"
                >
                  Refresh issue details
                </button>
              </div>
              <form
                v-else-if="issueCommentDraft !== null"
                class="jira-header-search__github-edit jira-header-search__github-card"
                @submit.prevent="postGitHubIssueComment"
              >
                <p class="jira-header-search__meta">
                  {{ selectedGitHubIssue.repository }}#{{ selectedGitHubIssue.number }} · {{ selectedGitHubAccount }}
                </p>
                <label>
                  <span>Comment</span>
                  <textarea
                    v-model="issueCommentDraft"
                    class="input textarea"
                    :maxlength="gitHubIssueCommentLimit"
                    rows="4"
                    required
                    :disabled="savingIssueState"
                  />
                </label>
                <footer class="dialog__footer dialog__footer--end">
                  <button
                    type="button"
                    class="button button--ghost"
                    :disabled="savingIssueState"
                    title="Discard the comment"
                    @click="issueCommentDraft = null"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    class="button"
                    :disabled="
                      !issueCommentDraft.trim() ||
                      savingIssueState ||
                      !selectedGitHubIssue.discussion ||
                      selectedGitHubIssue.discussion.state === 'unavailable'
                    "
                    title="Post this comment on the issue on GitHub"
                  >
                    {{ savingIssueState ? "Posting…" : "Post comment" }}
                  </button>
                </footer>
              </form>
              <form
                v-else-if="issueEditDraft && store.getApi()?.updateGitHubIssue"
                class="jira-header-search__github-edit jira-header-search__github-card"
                @submit.prevent="saveGitHubIssueEdit"
              >
                <p class="jira-header-search__meta">
                  {{ selectedGitHubIssue.repository }}#{{ selectedGitHubIssue.number }} · {{ selectedGitHubAccount }}
                </p>
                <label v-if="selectedGitHubIssue.permissions?.edit !== false">
                  <span>Title</span>
                  <input
                    v-model="issueEditDraft.title"
                    class="input"
                    type="text"
                    maxlength="256"
                    required
                    :disabled="savingIssueState"
                  />
                </label>
                <label
                  v-if="
                    selectedGitHubIssue.permissions?.edit !== false &&
                    selectedGitHubIssue.body !== undefined &&
                    !selectedGitHubIssue.bodyTruncated
                  "
                >
                  <span>Description</span>
                  <textarea
                    v-model="issueEditDraft.body"
                    class="input textarea"
                    :maxlength="gitHubIssueBodyLimit"
                    rows="5"
                    :disabled="savingIssueState"
                  />
                </label>
                <p v-else-if="selectedGitHubIssue.permissions?.edit !== false" class="jira-header-search__meta">
                  Open on GitHub to edit the full description.
                </p>
                <div class="jira-header-search__edit-grid">
                  <label
                    v-if="
                      selectedGitHubIssue.permissions?.label !== false &&
                      selectedGitHubIssue.labels !== undefined &&
                      !selectedGitHubIssue.labelsTruncated
                    "
                  >
                    <span>Labels (one per line)</span>
                    <textarea
                      v-model="issueEditDraft.labels"
                      class="input textarea"
                      rows="2"
                      :disabled="savingIssueState"
                    />
                  </label>
                  <label
                    v-if="
                      selectedGitHubIssue.permissions?.assign !== false &&
                      selectedGitHubIssue.assignees !== undefined &&
                      !selectedGitHubIssue.assigneesTruncated
                    "
                  >
                    <span>Assignees (one GitHub username per line)</span>
                    <textarea
                      v-model="issueEditDraft.assignees"
                      class="input textarea"
                      rows="2"
                      :disabled="savingIssueState"
                    />
                  </label>
                </div>
                <p
                  v-if="selectedGitHubIssue.labelsTruncated || selectedGitHubIssue.assigneesTruncated"
                  class="jira-header-search__meta"
                >
                  Open on GitHub to edit the full list of labels or assignees.
                </p>
                <label v-if="gitHubIssueStatusOptions.length">
                  <span>Status</span>
                  <CustomSelect
                    v-model="issueEditDraft.statusId"
                    aria-label="Status"
                    :placeholder="gitHubIssuePill(selectedGitHubIssue).label"
                    :options="gitHubIssueStatusSelectOptions"
                    :disabled="savingIssueState"
                  />
                </label>
                <footer class="dialog__footer dialog__footer--end">
                  <button
                    type="button"
                    class="button button--ghost"
                    :disabled="savingIssueState"
                    title="Discard the changes"
                    @click="issueEditDraft = null"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    class="button"
                    :disabled="(!gitHubIssueEdits && !gitHubIssueStatusChange) || savingIssueState"
                    title="Save the changes to the issue on GitHub"
                  >
                    {{ savingIssueState ? "Saving…" : "Save issue" }}
                  </button>
                </footer>
              </form>
              <div
                v-else-if="confirmIssueStatus && store.getApi()?.updateGitHubIssue"
                class="jira-header-search__github-card"
              >
                <p>
                  Set the status of {{ selectedGitHubIssue.repository }}#{{ selectedGitHubIssue.number }} to "{{
                    confirmIssueStatus.name
                  }}"? This closes the issue.
                </p>
                <p class="jira-header-search__meta">GitHub account · {{ selectedGitHubAccount }}</p>
                <footer class="dialog__footer dialog__footer--end">
                  <button
                    type="button"
                    class="button button--ghost"
                    title="Keep the issue as it is"
                    @click="confirmIssueStatus = null"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    class="button"
                    title="Change the status on GitHub"
                    @click="changeSelectedGitHubIssueStatus(confirmIssueStatus)"
                  >
                    Set status
                  </button>
                </footer>
              </div>
              <div
                v-else-if="confirmIssueState && store.getApi()?.updateGitHubIssue"
                class="jira-header-search__github-card"
              >
                <p>
                  {{ selectedGitHubIssue.state === "open" ? "Close" : "Reopen" }}
                  {{ selectedGitHubIssue.repository }}#{{ selectedGitHubIssue.number }}?
                </p>
                <p class="jira-header-search__meta">GitHub account · {{ selectedGitHubAccount }}</p>
                <footer class="dialog__footer dialog__footer--end">
                  <CustomSelect
                    v-if="selectedGitHubIssue.state === 'open'"
                    class="jira-header-search__close-reason"
                    :model-value="issueCloseReason"
                    aria-label="Close reason"
                    :options="[
                      { value: 'completed', label: 'Completed' },
                      { value: 'not_planned', label: 'Not planned' },
                    ]"
                    @update:model-value="issueCloseReason = $event === 'not_planned' ? 'not_planned' : 'completed'"
                  />
                  <button
                    type="button"
                    class="button button--ghost"
                    title="Keep the issue as it is"
                    @click="confirmIssueState = false"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    class="button"
                    :title="
                      selectedGitHubIssue.state === 'open' ? 'Close the issue on GitHub' : 'Reopen the issue on GitHub'
                    "
                    @click="changeSelectedGitHubIssueState"
                  >
                    {{ selectedGitHubIssue.state === "open" ? "Close issue" : "Reopen issue" }}
                  </button>
                </footer>
              </div>
              <div v-else class="jira-header-search__actions jira-header-search__issue-tools">
                <button
                  v-if="store.getApi()?.updateGitHubIssue && canEditGitHubIssue"
                  type="button"
                  class="button button--ghost"
                  :disabled="savingIssueState"
                  title="Change the title, description, labels or assignees"
                  @click="startGitHubIssueEdit"
                >
                  Edit issue
                </button>
                <button
                  v-if="selectedGitHubIssue.discussion && selectedGitHubIssue.discussion.state !== 'unavailable'"
                  type="button"
                  class="button button--ghost"
                  :disabled="savingIssueState"
                  title="Write a comment on this issue"
                  @click="
                    issueCommentDraft = '';
                    issueStateNotice = '';
                  "
                >
                  Add comment
                </button>
                <details
                  v-if="store.getApi()?.updateGitHubIssue"
                  ref="issueMoreMenu"
                  class="jira-header-search__more-menu"
                  @keydown.esc.stop.prevent="closeIssueMoreMenu"
                >
                  <summary class="button button--ghost" title="More actions for this issue">
                    More<span class="disclosure-chevron disclosure-chevron--down" aria-hidden="true" />
                  </summary>
                  <div class="jira-header-search__more-menu-list" role="menu" aria-label="More actions for this issue">
                    <button
                      v-if="store.getApi()?.addGitHubIssueAttachments"
                      type="button"
                      role="menuitem"
                      :disabled="savingIssueState"
                      title="Add files to this issue. Images and videos are uploaded through the GitHub CLI with your own gh sign-in; text files can go into the issue text."
                      @click="
                        closeIssueMoreMenu();
                        detailAttachmentsOpen = true;
                        detailAttachments.activate();
                      "
                    >
                      Add attachments
                    </button>
                    <button
                      v-if="canLinkGitHubIssue"
                      type="button"
                      role="menuitem"
                      title="Link this issue to a Git workspace, or remove the link"
                      @click="
                        closeIssueMoreMenu();
                        githubLinkOpen = true;
                      "
                    >
                      Link to workspace…
                    </button>
                    <!-- With statuses, the status picker replaces Close and Reopen: a status can close or reopen too. -->
                    <template v-if="gitHubIssueStatusOptions.length">
                      <span class="jira-header-search__more-menu-heading" role="presentation">
                        {{ changingIssueStatus ? "Changing status…" : "Status" }}
                      </span>
                      <button
                        v-for="option in gitHubIssueStatusOptions"
                        :key="option.id"
                        type="button"
                        role="menuitemradio"
                        :aria-checked="option.name === selectedGitHubIssue.status?.name ? 'true' : 'false'"
                        :disabled="savingIssueState"
                        :title="option.closes ? 'Closes the issue; you confirm first' : undefined"
                        @click="chooseGitHubIssueStatus(option)"
                      >
                        <span class="jira-header-search__menu-check" aria-hidden="true">{{
                          option.name === selectedGitHubIssue.status?.name ? "✓" : ""
                        }}</span>{{ option.name }}
                      </button>
                    </template>
                    <button
                      v-else-if="
                        selectedGitHubIssue.permissions?.[selectedGitHubIssue.state === 'open' ? 'close' : 'reopen'] !==
                        false
                      "
                      type="button"
                      role="menuitem"
                      class="jira-header-search__more-menu-danger"
                      :disabled="savingIssueState"
                      :title="
                        selectedGitHubIssue.state === 'open'
                          ? 'Close this issue on GitHub; you confirm first'
                          : 'Reopen this issue on GitHub; you confirm first'
                      "
                      @click="
                        closeIssueMoreMenu();
                        confirmIssueState = true;
                      "
                    >
                      {{
                        savingIssueState
                          ? "Saving…"
                          : selectedGitHubIssue.state === "open"
                            ? "Close issue"
                            : "Reopen issue"
                      }}
                    </button>
                  </div>
                </details>
              </div>
              <GitHubAttachmentsCard
                v-if="detailAttachmentsOpen && detailAttachmentTarget"
                v-model:open="detailAttachmentsOpen"
                :draft="detailAttachments"
                mode="existing"
                :target="detailAttachmentTarget"
                :issue-url="selectedGitHubIssue.url"
              />
            </div>
            <details
              v-if="
                selectedGitHubIssue.projects &&
                (selectedGitHubIssue.projects.entries.length || selectedGitHubIssue.projects.state !== 'complete')
              "
              class="disclosure"
            >
              <summary>Projects</summary>
              <p v-if="selectedGitHubIssue.projects.state === 'unavailable'">Project membership could not be loaded.</p>
              <p v-else-if="projectsPageNeedsRetry" role="status">
                More projects could not be loaded. Select Load more projects to try again.
              </p>
              <p v-else-if="selectedGitHubIssue.projects.state === 'partial'">Showing available projects.</p>
              <ul v-if="selectedGitHubIssue.projects.entries.length" class="plain-list">
                <li v-for="project in selectedGitHubIssue.projects.entries" :key="project.url">
                  <a :href="project.url" target="_blank" rel="noopener noreferrer">{{ project.title }}</a>
                </li>
              </ul>
              <button
                v-if="selectedGitHubIssue.projects.nextPage"
                type="button"
                class="button button--ghost"
                :disabled="busy || loadingProjectsIssue === selectedGitHubIssue"
                title="Load more projects this issue belongs to"
                @click="loadMoreGitHubIssueProjects"
              >
                {{ loadingProjectsIssue === selectedGitHubIssue ? "Loading projects…" : "Load more projects" }}
              </button>
            </details>
            <details v-if="selectedGitHubIssue.activity" class="disclosure">
              <summary>Activity</summary>
              <p v-if="selectedGitHubIssue.activity.state === 'unavailable'">Activity could not be loaded.</p>
              <p v-else-if="activityPageNeedsRetry" role="status">
                More activity could not be loaded. Select Load more activity to try again.
              </p>
              <p v-else-if="selectedGitHubIssue.activity.state === 'partial'">Showing available activity.</p>
              <p v-else-if="!selectedGitHubIssue.activity.events.length">No supported activity to show.</p>
              <ul v-if="selectedGitHubIssue.activity.events.length" class="plain-list">
                <li v-for="event in selectedGitHubIssue.activity.events" :key="event.id">
                  <time :datetime="event.createdAt" :title="formatExactTime(event.createdAt)">{{
                    formatRelativeAgeLong(event.createdAt, clock)
                  }}</time>
                  · {{ gitHubIssueEventLabels[event.kind] }}
                  <template v-if="event.url">
                    <a :href="event.url" target="_blank" rel="noopener noreferrer">{{ event.detail }}</a>
                  </template>
                  <template v-else-if="event.detail"> · {{ event.detail }}</template>
                  <template v-if="event.actor"> · {{ event.actor }}</template>
                </li>
              </ul>
              <button
                v-if="selectedGitHubIssue.activity.nextPage"
                type="button"
                class="button button--ghost"
                :disabled="busy || loadingActivityIssue === selectedGitHubIssue"
                title="Load older activity of this issue"
                @click="loadMoreGitHubIssueActivity"
              >
                {{ loadingActivityIssue === selectedGitHubIssue ? "Loading activity…" : "Load more activity" }}
              </button>
            </details>
            <details
              v-if="selectedGitHubIssue.discussion?.total"
              :key="selectedGitHubIssue.id"
              class="disclosure"
              @toggle="commentsOpen = ($event.target as HTMLDetailsElement).open"
            >
              <summary>Comments ({{ selectedGitHubIssue.discussion.total }})</summary>
              <p v-if="selectedGitHubIssue.discussion.state === 'unavailable'">Comments could not be loaded.</p>
              <p v-else-if="discussionPageNeedsRetry" role="status">
                More comments could not be loaded. Select Load more comments to try again.
              </p>
              <p v-else-if="selectedGitHubIssue.discussion.state === 'partial'">Showing available comments.</p>
              <article
                v-for="comment in selectedGitHubIssue.discussion.comments"
                :key="comment.id"
                class="jira-header-search__comment"
              >
                <header>
                  <strong>{{ comment.author || "Unknown author" }}</strong>
                  <a :href="comment.url" target="_blank" rel="noopener noreferrer">
                    <time :datetime="comment.createdAt" :title="formatExactTime(comment.createdAt)">{{
                      formatRelativeAgeLong(comment.createdAt, clock)
                    }}</time>
                  </a>
                </header>
                <pre class="jira-header-search__body">{{ comment.body }}</pre>
                <IssueAttachmentStrip
                  v-if="commentsOpen"
                  :connection-id="selectedGitHubIssue.connectionId"
                  :repository="selectedGitHubIssue.repository"
                  :issue-number="selectedGitHubIssue.number"
                  :text="comment.body"
                  :host="selectedGitHubHost"
                  label="Attachments in this comment"
                />
              </article>
              <button
                v-if="selectedGitHubIssue.discussion.nextPage"
                type="button"
                class="button button--ghost"
                :disabled="busy || loadingDiscussionIssue === selectedGitHubIssue"
                title="Load older comments of this issue"
                @click="loadMoreGitHubIssueComments"
              >
                {{ loadingDiscussionIssue === selectedGitHubIssue ? "Loading comments…" : "Load more comments" }}
              </button>
            </details>
            <details
              v-if="
                selectedGitHubIssue.projectActivity &&
                (selectedGitHubIssue.projectActivity.events.length ||
                  selectedGitHubIssue.projectActivity.state !== 'complete')
              "
              class="disclosure"
            >
              <summary>Project activity</summary>
              <p v-if="selectedGitHubIssue.projectActivity.state === 'unavailable'">
                Project activity could not be loaded.
              </p>
              <p v-else-if="projectActivityPageNeedsRetry" role="status">
                Older project activity could not be loaded. Select Load older project activity to try again.
              </p>
              <p v-else-if="selectedGitHubIssue.projectActivity.state === 'partial'">
                Showing available recent project activity.
              </p>
              <ul v-if="selectedGitHubIssue.projectActivity.events.length" class="plain-list">
                <li v-for="event in selectedGitHubIssue.projectActivity.events" :key="event.id">
                  <time :datetime="event.createdAt" :title="formatExactTime(event.createdAt)">{{
                    formatRelativeAgeLong(event.createdAt, clock)
                  }}</time>
                  · {{ gitHubIssueProjectEventLabels[event.kind] }} ·
                  <a :href="event.project.url" target="_blank" rel="noopener noreferrer">{{ event.project.title }}</a>
                  <template v-if="event.transition"> · {{ event.transition }}</template>
                  <template v-if="event.actor"> · {{ event.actor }}</template>
                </li>
              </ul>
              <button
                v-if="selectedGitHubIssue.projectActivity.nextPage"
                type="button"
                class="button button--ghost"
                :disabled="busy || loadingProjectActivityIssue === selectedGitHubIssue"
                title="Load more project activity of this issue"
                @click="loadOlderGitHubIssueProjectActivity"
              >
                {{
                  loadingProjectActivityIssue === selectedGitHubIssue
                    ? "Loading project activity…"
                    : "Load older project activity"
                }}
              </button>
            </details>
          </article>
        </template>
        <!-- The results scroll on their own, so the actions and filters above stay in view. -->
        <GiteaHeaderSearch
          v-else-if="issueProvider === 'gitea'"
          ref="giteaSearchRef"
          :query="text"
          :profile-id="profileId"
          @start-development="dismissSearch"
        />
        <div v-else class="jira-header-search__results">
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
                issueProvider === "jira" && isIssueKey(text.trim())
                  ? "Looking up the issue…"
                  : `Searching ${providerLabel}…`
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
                        :title="
                          issue.github!.updatedAt ? `Updated ${formatExactTime(issue.github!.updatedAt)}` : undefined
                        "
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
                  <span
                    v-for="label in issue.github.labels.slice(0, 5)"
                    :key="label"
                    class="jira-header-search__label"
                    >{{ label }}</span
                  >
                  <span v-if="issue.github.labels.length > 5" class="jira-header-search__label"
                    >+{{ issue.github.labels.length - 5 }}</span
                  >
                </span>
              </span>
              <span v-if="githubConnections.length > 1" class="jira-header-search__source">{{
                sourceLabel(issue)
              }}</span>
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
          <p
            v-else-if="issueProvider === 'github' && githubReachedResultLimit && !busy"
            class="jira-header-search__status"
          >
            GitHub search returns at most {{ githubReachedResultLimit }} issues. Narrow your filters to see the rest.
          </p>
          <p v-else-if="issueProvider === 'github' && truncated && !busy" class="jira-header-search__status">
            GitHub returned a partial result. Narrow the search to see more relevant issues.
          </p>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { Search, X } from "@lucide/vue";
import SearchSources from "../common/SearchSources.vue";
import { onBeforeUnmount, onMounted, watch, provide } from "vue";
import CustomSelect from "../common/CustomSelect.vue";
import GitLabIssuesPane from "../workspace/GitLabIssuesPane.vue";
import GiteaHeaderSearch from "./GiteaHeaderSearch.vue";
import GitHubRepositoryCombobox from "../common/GitHubRepositoryCombobox.vue";
import Combobox from "../common/Combobox.vue";
import GitHubAttachmentsCard from "../common/GitHubAttachmentsCard.vue";
import IssueAttachmentStrip from "../common/IssueAttachmentStrip.vue";
import {
  gitHubIssueCloseReasonLabels,
  gitHubIssuePill,
  gitHubIssueEventLabels,
  gitHubIssueBodyLimit,
  gitHubIssueCommentLimit,
  gitHubIssueProjectEventLabels,
} from "../../../electron/shared/github-issue.js";
import { useDismissable } from "../../composables/useDismissable.js";
import { rlog } from "../../lib/renderer-log.js";
import Spinner from "../common/Spinner.vue";
import { formatExactTime, formatRelativeAge, formatRelativeAgeLong } from "../../app/relative-age.js";
import { formatRelative } from "../workspace/azure/azurePipelineFormat.js";
import { PR_ICONS } from "../workspace/prRowFormat.js";
import { createIssueSearchContext, issueSearchContextKey } from "./issue-search/issue-search-context.js";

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
  selectIssueSource,
  providerLabel,
  searchLabel,
  searching,
  GITHUB_UPDATED_WITHIN_OPTIONS,
  hasGitHubSearchFilters,
  onMoreFiltersToggle,
  githubStatusOptionValue,
  setGitHubSearchState,
  setGitHubSearchUpdatedWithin,
  setGitHubAssignedToMe,
  setGitHubCommentedByMe,
  setGitHubAuthoredByMe,
  githubFilterHistoryOptions,
  clearGitHubFilters,
  restoreRecentGitHubFilters,
  setGitHubSearchRepository,
  saveGitHubFilters,
  githubLinkBusy,
  githubLinkTargets,
  githubLinkWorkspace,
  linkedGitHubIssue,
  selectedGitHubAccount,
  mobileGitHubIssueComments,
  issueCreationResult,
  issueCreationNeedsReview,
  savingIssueCreation,
  createAttachments,
  createAttachmentsOpen,
  createdAttachmentTarget,
  selectedGitHubHost,
  detailAttachmentTarget,
  onCreateFormPaste,
  postedIssueComment,
  canEditGitHubIssue,
  gitHubIssueEdits,
  gitHubIssueStatusChange,
  confirmIssueState,
  confirmIssueStatus,
  changingIssueStatus,
  issueCloseReason,
  issueStateNeedsRefresh,
  loadingDiscussionIssue,
  loadingActivityIssue,
  loadingProjectsIssue,
  loadingProjectActivityIssue,
  githubRepositoryOptions,
  chipRef,
  inputRef,
  commitGitHubFieldFilter,
  githubFilterSuggestions,
  githubStateSelectOptions,
  truncated,
  githubTitleScanText,
  githubTitleScanTitle,
  loadingMore,
  activeIndex,
  panelStyle,
  showMine,
  flatRows,
  githubGroups,
  toggleRepositoryGroup,
  isOwnGitHubIssue,
  syncedHint,
  counters,
  mobileAgeText,
  badges,
  listTitle,
  listAgeText,
  listEmptyText,
  isIssueKey,
  sourceLabel,
  toggleList,
  toggleMobilePanel,
  selectMobileList,
  refreshMine,
  openInboxIssues,
  onFocus,
  githubUpdatedText,
  githubFetchedAtTitle,
  canLinkGitHubIssue,
  githubLinkOpen,
  issueMoreMenu,
  closeIssueMoreMenu,
  githubInboxId,
  openSelectedGitHubIssueInInbox,
  backToGitHubResults,
  loadMoreGitHubIssueComments,
  loadMoreGitHubIssueActivity,
  loadMoreGitHubIssueProjects,
  loadOlderGitHubIssueProjectActivity,
  startGitHubIssueCreation,
  closeGitHubIssueCreation,
  submitGitHubIssueCreation,
  viewCreatedGitHubIssue,
  startGitHubIssueEdit,
  saveGitHubIssueEdit,
  changeSelectedGitHubIssueState,
  gitHubIssueStatusOptions,
  gitHubIssueStatusSelectOptions,
  gitHubIssueCurrentStatusId,
  chooseGitHubIssueStatusById,
  chooseGitHubIssueStatus,
  changeSelectedGitHubIssueStatus,
  postGitHubIssueComment,
  canStartGitHubDevelopment,
  startDevelopmentFromCreatedGitHubIssue,
  startDevelopmentFromGitHubIssue,
  toggleGitHubWorkspaceLink,
  openIssue,
  showAllInInbox,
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

.jira-header-search__sources .custom-select {
  min-width: 0;
  max-width: min(22ch, 100%);
}

/* The Jira source picker sits in the first row; without GitHub filters the
   row adds no box, so the Jira panel keeps its plain flex row. */
.jira-header-search__sources:not(.jira-header-search__sources--github) > .jira-header-search__filter-row {
  display: contents;
}

/* GitHub filters: a toolbar row (query, account, repository, state, actions),
   a row of "… by me" checkboxes and a grid of labelled fields. Every control
   is 30px tall so the row lines up. */
.jira-header-search__sources--github {
  flex-direction: column;
  flex-wrap: nowrap;
}

.jira-header-search__filter-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.jira-header-search__sources--github .custom-select {
  --cs-width: auto;
  flex: 0 1 auto;
  max-width: min(26ch, 100%);
}

/* Desktop only: the phone keeps the taller touch targets of mobile.css. */
@media (min-width: 769px) and (min-height: 501px) {
  .jira-header-search__sources--github input:not([type="checkbox"]),
  .jira-header-search__sources--github :deep(.custom-select__button),
  .jira-header-search__sources--github .button {
    box-sizing: border-box;
    height: 30px;
    font-size: 12px;
  }

  .jira-header-search__sources--github input:not([type="checkbox"]) {
    padding: 0 10px;
  }

  .jira-header-search__sources--github :deep(.custom-select__button) {
    padding-block: 0;
  }

  .jira-header-search__sources--github .button {
    padding-block: 0;
  }

  /* The repository combobox matches the inputs above: 30px, 12px text, 10px inset. */
  .jira-header-search__sources--github .jira-header-search__repo-input,
  .jira-header-search__sources--github .jira-header-search__field-input {
    --combobox-height: 30px;
    --combobox-padding-y: 0;
    --combobox-font-size: 12px;
  }
}

.jira-header-search__sources--github .button {
  white-space: nowrap;
}

@media (max-width: 768px), (max-height: 500px) {
  .jira-header-search__sources--github .button {
    min-height: 34px;
  }
}

/* The header popover has no query field in the first row, so source,
   account, repository and state share one line with the actions at its end. */
.jira-header-search__sources--popover {
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
}

.jira-header-search__sources--popover > .jira-header-search__filter-row {
  display: contents;
}

/* Quick search: the actions (Search, New issue, close) on top, the "by me" filters below, and the state filter on the
   bottom row beside the saved filters. */
.jira-header-search__sources--popover
  > .jira-header-search__filter-row:first-child
  > .jira-header-search__filter-actions {
  order: 0;
  flex-basis: 100%;
  justify-content: flex-end;
}

.jira-header-search__sources--popover > .jira-header-search__filter-row + .jira-header-search__filter-row > * {
  order: 3;
}

/* As specific as the rule above, which it has to override. */
.jira-header-search__sources--popover
  > .jira-header-search__filter-row
  + .jira-header-search__filter-row
  > .jira-header-search__checks {
  order: 2;
  flex-basis: 100%;
}

.jira-header-search__sources--popover
  > .jira-header-search__filter-row
  + .jira-header-search__filter-row
  > .jira-header-search__filter-actions {
  order: 3;
  margin-left: auto;
}

/* The state filter sits in a wrapper with display: contents, so the order goes to the select inside it. */
.jira-header-search__sources--popover .jira-header-search__state-filter > * {
  order: 3;
}

.jira-header-search__sources--popover > .jira-header-search__more-filters {
  order: 4;
  flex-basis: 100%;
}

.jira-header-search__icon-button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.jira-header-search__icon {
  width: 14px;
  height: 14px;
  flex: none;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.jira-header-search__pane-input {
  flex: 1 1 220px;
  min-width: 160px;
  width: auto;
}

.jira-header-search__repo-input {
  flex: 0 1 18ch;
  min-width: 12ch;
  width: auto;
}

/* Repository comboboxes take the metrics of the plain inputs beside them: 13px text at the
   line height those inputs inherit (normal in the filter row, the card's 1.45 in the New issue form). */
.jira-header-search__repo-input,
.jira-header-search__field-input {
  --combobox-font-size: 13px;
  --combobox-line-height: normal;
}

.jira-header-search__github-edit {
  --combobox-font-size: 13px;
  --combobox-line-height: 1.45;
}

.jira-header-search__checks {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  min-height: 30px;
}

.jira-header-search__filter-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}

/* The refresh icon and the close button are squares beside the text buttons. */
.jira-header-search__sources--github .button.jira-header-search__close,
.jira-header-search__sources--github .button.jira-header-search__refresh {
  flex: 0 0 auto;
  width: 30px;
  padding-inline: 0;
  font-size: 15px;
  line-height: 1;
}

.jira-header-search__result-meta {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 2px 12px;
}

.jira-header-search__filter-actions:empty {
  display: none;
}

/* A popover search without any toolbar action shows no empty first row. */
.jira-header-search__filter-row:has(> .jira-header-search__filter-actions:only-child:empty) {
  display: none;
}

.jira-header-search__more-filters > summary {
  color: var(--muted);
  font-size: 12px;
}

.jira-header-search__more-filters > .jira-header-search__filter-fields {
  margin-top: 8px;
}

.jira-header-search__filter-fields {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 150px), 1fr));
  gap: 8px;
}

/* A label is itself a grid (overlay.css) whose column is at least as wide as its content, and a combobox's input is
   wider than a column here: without both limits the fields would overlap their neighbours. */
.jira-header-search__filter-fields > label {
  min-width: 0;
  grid-template-columns: minmax(0, 1fr);
}

.jira-header-search__filter-fields input {
  width: 100%;
  min-width: 0;
}

/* Issue detail, the New issue card and the comment / edit / close forms. */
.jira-header-search__github-issue {
  padding: 8px;
  overflow-wrap: anywhere;
  font-size: 13px;
  line-height: 1.45;
}

.jira-header-search__github-issue h3 {
  margin: 10px 0 4px;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.3;
}

.jira-header-search__github-card > h3:first-child {
  margin-top: 0;
}

.jira-header-search__github-issue h4 {
  margin: 8px 0 4px;
  font-size: 13px;
}

.jira-header-search__issue-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

/* Facts on one meta line, separated by a dot. */
.jira-header-search__github-issue .jira-header-search__meta > span + span::before {
  content: " · ";
}

/* The issue's main actions: Start development first, then the ways to open it elsewhere. */
.jira-header-search__issue-primary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin: 10px 0 4px;
}

.jira-header-search__external {
  display: inline-flex;
  align-items: center;
  text-decoration: none;
  /* Beside the close button at the right end of the issue bar. */
  margin-left: auto;
}

.jira-header-search__issue-tools {
  justify-content: flex-start;
}

.jira-header-search__more-menu {
  position: relative;
}

.jira-header-search__more-menu > summary {
  list-style: none;
  cursor: pointer;
}

.jira-header-search__more-menu > summary::-webkit-details-marker {
  display: none;
}

.jira-header-search__more-menu > summary {
  gap: 6px;
}

.jira-header-search__more-menu[open] > summary > .disclosure-chevron {
  transform: rotate(-90deg);
}

.jira-header-search__state-filter {
  display: contents;
}

/* A fixed gutter for the check, so every status name starts at the same place. */
.jira-header-search__menu-check {
  display: inline-block;
  width: 1.25em;
  flex: none;
}

.jira-header-search__more-menu-list {
  position: absolute;
  z-index: 5;
  top: calc(100% + 4px);
  /* The button ends its row, so the menu opens towards the left and never runs past the pane. */
  right: 0;
  display: grid;
  min-width: 200px;
  white-space: nowrap;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--panel-elevated, var(--panel));
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
}

.jira-header-search__more-menu-list > button {
  padding: 7px 10px;
  border: 0;
  border-radius: 4px;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.jira-header-search__more-menu-list > .jira-header-search__more-menu-heading {
  padding: 7px 10px 3px;
  color: var(--muted);
  font-size: 12px;
}

.jira-header-search__more-menu-list > button:hover:not(:disabled),
.jira-header-search__more-menu-list > button:focus-visible {
  background: rgba(var(--tint), 0.08);
}

.jira-header-search__more-menu-list > .jira-header-search__more-menu-danger {
  color: var(--danger, #d1242f);
}

.jira-header-search__meta {
  margin: 0;
  color: var(--muted);
  font-size: 12px;
}

.jira-header-search__notice {
  margin: 8px 0;
  color: var(--muted);
  font-size: 12px;
}

.jira-header-search__notice--error {
  color: var(--danger, #e5534b);
}

.jira-header-search__github-issue a:not(.button) {
  color: var(--accent);
  text-decoration: none;
}

.jira-header-search__github-issue a:not(.button):hover {
  text-decoration: underline;
}

.jira-header-search__body--loading {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--muted);
}

.jira-header-search__body {
  max-height: 20rem;
  margin: 10px 0;
  padding: 10px 12px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: rgba(var(--tint), 0.03);
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.jira-header-search__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-items: center;
  gap: 6px;
  margin: 10px 0;
}

.jira-header-search__workspace-link {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin: 10px 0;
}

.jira-header-search__workspace-link .custom-select {
  --cs-width: auto;
  flex: 0 1 240px;
  min-width: 0;
}

.jira-header-search__workspace-link p {
  flex-basis: 100%;
  margin: 0;
  color: var(--muted);
  font-size: 12px;
}

.jira-header-search__github-card {
  display: grid;
  gap: 10px;
  margin: 10px 0;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--panel);
}

.jira-header-search__github-card > * {
  min-width: 0;
  margin: 0;
}

.jira-header-search__github-card > .jira-header-search__meta {
  margin-top: -6px;
}

.jira-header-search__github-edit {
  display: grid;
  gap: 10px;
}

.jira-header-search__github-edit .input {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
}

.jira-header-search__github-edit textarea {
  resize: vertical;
}

.jira-header-search__edit-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px;
}

.jira-header-search__edit-grid:empty {
  display: none;
}

.jira-header-search__close-reason {
  --cs-width: 16ch;
  margin-right: auto;
}

.jira-header-search__github-issue > .disclosure {
  margin-top: 10px;
}

.jira-header-search__github-issue > .disclosure > p {
  margin: 0 0 6px;
  color: var(--muted);
  font-size: 12px;
}

.jira-header-search__github-issue > .disclosure > .button {
  margin-top: 6px;
}

.jira-header-search__comment {
  margin: 0 0 8px;
}

.jira-header-search__comment header {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 12px;
}

.jira-header-search__comment .jira-header-search__body {
  margin: 4px 0 0;
}

/* Phones (portrait and landscape): the pane's filter bar takes the inbox's
   phone inset (.azure-inbox__filters: 8px 12px) and touch targets are at
   least 34px. Jira rows and
   controls are left untouched. */
@media (max-width: 768px), (max-height: 500px) {
  .jira-header-search--standalone .jira-header-search__sources {
    padding: 8px 12px;
  }

  .jira-header-search__result--github {
    min-height: 34px;
  }

  .jira-header-search__github-issue .button,
  .jira-header-search__github-issue > .disclosure > summary {
    min-height: 34px;
  }

  .jira-header-search__sources--github .button.jira-header-search__refresh {
    width: 34px;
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

  .jira-header-search--standalone .jira-header-search__pane-input {
    flex-basis: 100%;
  }

  .jira-header-search--standalone .jira-header-search__sources--github .jira-header-search__filter-actions {
    flex: 1 1 100%;
    margin-left: 0;
  }

  .jira-header-search--standalone .jira-header-search__sources--github .jira-header-search__filter-actions > * {
    flex: 1 1 0;
    max-width: none;
  }

  .jira-header-search--standalone
    .jira-header-search__sources--github
    .jira-header-search__filter-actions
    > .jira-header-search__refresh {
    flex: 0 0 34px;
  }

  .jira-header-search--standalone .jira-header-search__filter-row > .custom-select,
  .jira-header-search--standalone .jira-header-search__state-filter > .custom-select,
  .jira-header-search--standalone .jira-header-search__repo-input {
    flex: 1 1 100px;
    max-width: none;
  }

  /* Header popover: source, state and New issue share the row evenly, or
     New issue takes a full row when it wraps. */
  .jira-header-search__sources--popover > .jira-header-search__filter-row > .custom-select,
  .jira-header-search__sources--popover .jira-header-search__state-filter > .custom-select,
  .jira-header-search__sources--popover .jira-header-search__filter-actions,
  .jira-header-search__sources--popover .jira-header-search__filter-actions > * {
    flex: 1 1 auto;
    max-width: none;
  }

  /* The account name is the longest of the three; it gets the extra room. */
  .jira-header-search--standalone .jira-header-search__filter-row > .custom-select:first-child {
    flex-basis: 140px;
  }

  .jira-header-search__filter-fields {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .jira-header-search__filter-fields > label:last-child:nth-child(odd) {
    grid-column: 1 / -1;
  }

  .jira-header-search__actions > .button {
    flex: 1 1 auto;
  }

  .jira-header-search__workspace-link .custom-select {
    flex: 1 1 180px;
  }

  .jira-header-search__workspace-link > .button {
    flex: 1 1 auto;
  }
}

/* overlay.css stacks every .dialog__footer at <= 820px; the close reason
   then spans the column like the buttons below it. */
@media (max-width: 820px) {
  .jira-header-search__close-reason {
    --cs-width: 100%;
    margin-right: 0;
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
.jira-header-search__mine-refresh {
  flex: 0 0 auto;
  padding: 1px 8px;
  border-radius: 6px;
  border: 1px solid rgba(var(--tint), 0.16);
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.jira-header-search__mine-refresh:disabled {
  opacity: 0.5;
  cursor: default;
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
.jira-header-search__counters .jira-header-search__mine-refresh {
  min-height: 32px;
  padding: 0 10px;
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
.jira-header-search__panel--list > * {
  flex: none;
}
.jira-header-search__panel--list > .jira-header-search__results {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
}
/* A form or an issue's detail is read and filled in, not scanned: give it more of the window than a result list. */
.jira-header-search__panel--tall {
  max-height: min(680px, 86vh);
}
.jira-header-search__status {
  margin: 0;
  padding: 8px 10px;
  color: var(--muted);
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
.jira-header-search__state,
.jira-header-search__source {
  flex: 0 0 auto;
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(var(--tint), 0.08);
  color: var(--muted);
  font-size: 11px;
}
.jira-header-search__state[data-category="indeterminate"] {
  color: var(--text);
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
.jira-header-search__state[data-github-state] {
  min-width: 52px;
  margin-top: 1px;
  text-align: center;
}
.jira-header-search__state[data-github-state="open"] {
  background: color-mix(in srgb, #2da44e 18%, transparent);
  color: #2da44e;
}
.jira-header-search__state[data-github-status-category]:not([data-github-status-category="started"]) {
  background: color-mix(in srgb, var(--muted) 14%, transparent);
  color: var(--muted);
}
.jira-header-search__state[data-github-state="closed"] {
  background: color-mix(in srgb, #8250df 18%, transparent);
  color: #8250df;
}
/* The stacked rows of the quick search give the status the same fixed width as the Issues tab's column, so
   titles line up whether it reads "In progress" or "Todo". */
.jira-header-search__result--github > .jira-header-search__state[data-github-state] {
  box-sizing: border-box;
  flex: none;
  width: 84px;
  max-width: none;
  overflow: hidden;
  text-align: center;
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
.jira-issue-row .jira-header-search__state[data-github-state] {
  box-sizing: border-box;
  width: 100%;
  max-width: none;
  margin-top: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
  .jira-issue-row .jira-header-search__state[data-github-state] {
    order: 2;
    width: 84px;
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
/* The issue's detail: the state leads the line, a little larger than in the list. */
.jira-header-search__meta--state {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0 6px;
}
.jira-header-search__state--detail {
  margin-top: 0;
  padding: 2px 10px;
  font-size: 12px;
  font-weight: 600;
}
/* The detail pill as a picker: the CustomSelect button takes the colours of the state pill it replaces. */
.jira-header-search__status-picker {
  display: inline-block;
  vertical-align: middle;
  --cs-width: auto;
}
.jira-header-search__status-picker :deep(.custom-select__button) {
  gap: 4px;
  padding: 2px 8px 2px 10px;
  border: 0;
  border-radius: 999px;
  background: rgba(var(--tint), 0.08);
  color: var(--muted);
  font-size: 12px;
  font-weight: 600;
  line-height: 16px;
}
.jira-header-search__status-picker :deep(.custom-select__value--placeholder) {
  color: inherit;
}
.jira-header-search__status-picker :deep(.custom-select__arrow) {
  width: 8px;
  height: 8px;
  color: inherit;
}
.jira-header-search__status-picker[data-github-state="open"] :deep(.custom-select__button) {
  background: color-mix(in srgb, #2da44e 18%, transparent);
  color: #2da44e;
}
.jira-header-search__status-picker[data-github-status-category]:not([data-github-status-category="started"])
  :deep(.custom-select__button) {
  background: color-mix(in srgb, var(--muted) 14%, transparent);
  color: var(--muted);
}
.jira-header-search__status-picker[data-github-state="closed"] :deep(.custom-select__button) {
  background: color-mix(in srgb, #8250df 18%, transparent);
  color: #8250df;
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
.jira-header-search__trigger span {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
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
.jira-header-search__query input {
  min-width: 0;
  flex: 1;
  font-size: 16px;
  height: 36px;
  border: 0;
  background: transparent;
  color: var(--text);
}
.jira-header-search__query input:focus {
  outline-color: var(--accent);
}
.jira-header-search__panel--unified .jira-header-search__counters {
  flex-wrap: wrap;
}
.jira-header-search__panel--unified .jira-header-search__results {
  min-height: 44px;
}
.jira-header-search__panel--unified .jira-header-search__sources:empty {
  display: none;
}
.jira-header-search__query button {
  display: grid;
  place-items: center;
  background: transparent;
  border: 0;
  color: var(--muted);
  cursor: pointer;
  width: 36px;
  height: 36px;
}
</style>
