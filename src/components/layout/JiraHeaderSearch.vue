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
import { issueSearchKey, quickOpenKey, type IssueSearch } from "../../app/quick-open.js";
import { computed, inject, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import type { GitHubIssueSearchRequest } from "../../../electron/backend/ipc-schemas.js";

import {
  canLinkGitHubWorkItem,
  gitHubWorkItemOrigin,
  sameGitHubIssueRef,
} from "../../../electron/shared/github-work-item.js";
import CustomSelect from "../common/CustomSelect.vue";
import GitLabIssuesPane from "../workspace/GitLabIssuesPane.vue";
import type { GitLabConnection } from "../../../electron/shared/types/state.js";
import GiteaHeaderSearch from "./GiteaHeaderSearch.vue";
import GitHubRepositoryCombobox from "../common/GitHubRepositoryCombobox.vue";
import Combobox from "../common/Combobox.vue";
import type { ComboboxOption } from "../common/combobox-options.js";
import GitHubAttachmentsCard from "../common/GitHubAttachmentsCard.vue";
import IssueAttachmentStrip from "../common/IssueAttachmentStrip.vue";
import { useGitHubAttachmentDraft, type GitHubTextFile } from "../../composables/useGitHubAttachmentDraft.js";
import { formatGitHubTextFileBlock } from "../../../electron/shared/github-issue-attachments.js";
import { parseGitHubRepositoryRemote } from "../../../electron/shared/github-repository-remote.js";
import {
  gitHubIssueCloseReasonLabels,
  gitHubIssuePill,
  gitHubIssueEventLabels,
  gitHubIssueBodyLimit,
  sameGitHubIssueNames,
  collectGitHubIssueActivityEvent,
  gitHubIssueCommentLimit,
  type GitHubIssueUpdate,
  type GitHubIssueUpdateResult,
  type GitHubIssueCreate,
  type GitHubIssueCreateResult,
  gitHubIssueProjectEventLabels,
  type GitHubIssue,
  type GitHubIssueSearchResult,
  type GitHubIssueStatusOption,
  isGitHubDuplicateStatus,
} from "../../../electron/shared/github-issue.js";
import { jiraViewTabId } from "../../app/jira-view-tabs.js";
import { useJiraIssueLinkRoutes } from "../../composables/useJiraIssueLinkRoutes.js";
import { useDismissable } from "../../composables/useDismissable.js";
import { useIsNarrow } from "../../composables/useIsNarrow.js";
import { jiraCandidates, jiraIssueUrl } from "../../lib/jira-issue-links.js";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useGitHubIssuesNavigation } from "../../stores/github-issues-navigation.js";
import { userFacingMessage } from "../../lib/error-message.js";
import { isGitHubFailureText, readableGitHubFailure } from "../../lib/github-failure.js";
import { rlog } from "../../lib/renderer-log.js";
import Spinner from "../common/Spinner.vue";
import { nudgeJiraPolling } from "../../lib/jira-activity.js";
import { formatExactTime, formatRelativeAge, formatRelativeAgeLong, formatSyncAge } from "../../app/relative-age.js";
import { formatRelative } from "../workspace/azure/azurePipelineFormat.js";
import { PR_ICONS } from "../workspace/prRowFormat.js";
import { useJiraMyIssues, type JiraMyIssueCategory } from "../../composables/useJiraMyIssues.js";

type HeaderIssue = {
  ref: { connectionId: string; issueId: string; issueKey: string };
  summary?: string;
  status?: string;
  statusCategory?: string;
  updated?: string;
  github?: GitHubIssue;
};

const { githubPane = false } = defineProps<{ githubPane?: boolean }>();

const RESULT_LIMIT = 10;
const DEBOUNCE_MS = 450;
/** GitHub's search is slower and rate limited, so it waits until the user has stopped typing. */
const GITHUB_DEBOUNCE_MS = 800;
const PANEL_MARGIN = 8;

const store = useAppStore();
const notifications = useNotificationStore();
const profileId = computed(() => String(store.myActiveProfileId || "default"));
const { routes } = useJiraIssueLinkRoutes((!githubPane && store.getApi()) || {}, profileId);

type GitHubConnectionRow = {
  id: string;
  label?: string;
  hostUrl?: string;
  apiBaseUrl?: string;
  currentUserLogin?: string;
  tokenRef?: string;
  accessDenied?: boolean;
  connectionScopeRevision?: number;
  repositoryFilters?: string[];
  ownerFilters?: string[];
  enabled?: boolean;
  profileId?: string;
};
let lastGitHubConnections: GitHubConnectionRow[] = [];
const githubConnections = computed(() => {
  const snapshot = store.payload?.github as { connections?: GitHubConnectionRow[] } | undefined;
  // A state update without GitHub data keeps the last known connections: dropping them for one update would reset
  // the chosen account and the search scope, which clears the results and searches again.
  if (Array.isArray(snapshot?.connections)) lastGitHubConnections = snapshot.connections;
  return lastGitHubConnections.filter(
    (account) => account.enabled !== false && (account.profileId || "default") === profileId.value,
  );
});
type GiteaConnectionRow = { id: string; label?: string; enabled?: boolean; profileId?: string };
const giteaConnections = computed(() => {
  const settings = store.payload?.appState?.settings?.integrations?.gitea as
    { connections?: GiteaConnectionRow[] } | undefined;
  const snapshot = store.payload?.gitea as { connections?: GiteaConnectionRow[] } | undefined;
  return (settings?.connections || snapshot?.connections || []).filter(
    (connection) => connection.enabled !== false && (connection.profileId || "default") === profileId.value,
  );
});
const giteaSearchRef = ref<{ searchNow: () => Promise<void> } | null>(null);
const gitlabConnections = computed(() => {
  const snapshot = store.payload?.gitlab as
    { connections?: Array<GitLabConnection & { accessDenied?: boolean }> } | undefined;
  return (snapshot?.connections ?? []).filter(
    (account) =>
      account.enabled !== false && !account.accessDenied && (account.profileId || "default") === profileId.value,
  );
});
const issueProvider = ref<"jira" | "github" | "gitlab" | "gitea">(githubPane ? "github" : "jira");
const ISSUE_PROVIDER_LABELS: Record<typeof issueProvider.value, string> = {
  jira: "Jira",
  github: "GitHub",
  gitlab: "GitLab",
  gitea: "Gitea",
};
const issueSourceOptions = computed(() => {
  const sources: (typeof issueProvider.value)[] = [];
  if (routes.value.length) sources.push("jira");
  if (githubConnections.value.length) sources.push("github");
  if (gitlabConnections.value.length && store.getApi()?.searchGitLabIssues) sources.push("gitlab");
  if (giteaConnections.value.length && store.getApi()?.giteaRequest) sources.push("gitea");
  return sources.map((value) => ({ value, label: ISSUE_PROVIDER_LABELS[value] }));
});
const bridge = githubPane ? null : inject(issueSearchKey, null);
const quickOpen = inject(quickOpenKey, null);
const unified = computed(() =>
  Boolean(bridge && quickOpen && store.activeWorkspace?.cwd && store.activeWorkspace.kind !== "docker"),
);
const issueSearch: IssueSearch = {
  get sources() {
    return issueSourceOptions.value;
  },
  open(source = issueProvider.value) {
    if (!issueSourceOptions.value.some((option) => option.value === source) || gitlabIssuePane.value?.busy) return;
    if (!issueCreation.value && !selectedGitHubIssue.value) {
      if (source !== issueProvider.value) text.value = "";
      selectIssueSource(source);
    }
    openPanel();
    if (issueProvider.value === "jira") {
      nudgeJiraPolling(store.getApi());
      refreshMineInBackground(() => myIssues.refreshIfOld());
    }
    void nextTick(() => {
      inputRef.value?.focus();
      inputRef.value?.select();
    });
  },
  leave() {
    if (!open.value) return true;
    if (savingIssueState.value || issueCreation.value || selectedGitHubIssue.value || gitlabIssuePane.value?.busy)
      return false;
    closeSearchFromButton();
    return true;
  },
};
function chooseSource(source: string) {
  if (source === "files") quickOpen?.();
  else issueSearch.open(source);
}
const gitlabIssuePane = ref<InstanceType<typeof GitLabIssuesPane>>();
function selectIssueSource(value: string | number) {
  if (gitlabIssuePane.value?.busy) return;
  const option = issueSourceOptions.value.find((source) => source.value === value);
  if (option) issueProvider.value = option.value;
}
const providerLabel = computed(() => ISSUE_PROVIDER_LABELS[issueProvider.value]);
const searchLabel = computed(() => `Search ${providerLabel.value}`);
const githubAccountId = ref("");
/** A GitHub search waits for the user to stop typing; it shows as searching meanwhile. */
const searchPending = ref(false);
const searching = computed(() => busy.value || searchPending.value);
const limitToGitHubWorkspace = ref(!githubPane);
const githubSearchState = ref<"all" | "open" | "closed">("all");
type GitHubUpdatedWithin = "" | "day" | "week" | "month" | "quarter";
const GITHUB_UPDATED_WITHIN_OPTIONS: Array<{ value: GitHubUpdatedWithin; label: string }> = [
  { value: "", label: "Any time" },
  { value: "day", label: "Today" },
  { value: "week", label: "Last 7 days" },
  { value: "month", label: "Last 30 days" },
  { value: "quarter", label: "Last 90 days" },
];
const githubSearchUpdatedWithin = ref<GitHubUpdatedWithin>("");
const githubAssignedToMe = ref(false);
const githubCommentedByMe = ref(false);
const githubAuthoredByMe = ref(false);
const githubSearchLabel = ref("");
const githubSearchAssignee = ref("");
const githubSearchCommenter = ref("");
const githubSearchAuthor = ref("");
const githubSearchMilestone = ref("");
/** An issue status ("In progress"); it implies the state, so it is set only with "All states". */
const githubSearchStatus = ref("");
const selectedGitHubRepository = ref("");
const hasGitHubSearchFilters = computed(() =>
  Boolean(
    githubSearchState.value !== "all" ||
    githubSearchStatus.value ||
    githubSearchUpdatedWithin.value ||
    githubAssignedToMe.value ||
    githubCommentedByMe.value ||
    githubAuthoredByMe.value ||
    githubSearchAssignee.value ||
    githubSearchCommenter.value ||
    githubSearchAuthor.value ||
    githubSearchLabel.value ||
    githubSearchMilestone.value,
  ),
);
/** Label, milestone, author, assignee and commenter: kept folded away until one of them is set. */
const githubFieldFilterCount = computed(
  () =>
    [
      githubSearchLabel.value,
      githubSearchMilestone.value,
      githubSearchAuthor.value,
      githubSearchAssignee.value,
      githubSearchCommenter.value,
    ].filter(Boolean).length,
);
const githubMoreFiltersOpen = ref(false);
// A restored or saved filter opens the fields, so a set filter is never hidden.
watch(
  githubFieldFilterCount,
  (count) => {
    if (count) githubMoreFiltersOpen.value = true;
  },
  { immediate: true },
);
function onMoreFiltersToggle(event: Event): void {
  githubMoreFiltersOpen.value = (event.target as HTMLDetailsElement).open;
}
const githubFilterPreference = computed(() =>
  githubAccountId.value
    ? `strideterm.github-issue-filters.${encodeURIComponent(profileId.value)}:${encodeURIComponent(githubAccountId.value)}`
    : "",
);

const GITHUB_STATUS_OPTION_PREFIX = "status:";
const githubStatusOptionValue = (name: string) => `${GITHUB_STATUS_OPTION_PREFIX}${name}`;

function setGitHubSearchState(value: unknown): void {
  if (typeof value === "string" && value.startsWith(GITHUB_STATUS_OPTION_PREFIX)) {
    // A status implies the state, so choosing one resets Open / Closed to All states.
    githubSearchStatus.value = normalizeGitHubStatusName(value.slice(GITHUB_STATUS_OPTION_PREFIX.length));
    githubSearchState.value = "all";
  } else {
    githubSearchState.value = value === "open" || value === "closed" ? value : "all";
    githubSearchStatus.value = "";
  }
  saveGitHubFilters();
}

/** The same limits the backend applies to a status filter, so a saved or suggested name is never refused. */
function normalizeGitHubStatusName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  return name.length <= 100 && !/["\\\p{Cc}\p{Zl}\p{Zp}]/u.test(name) ? name : "";
}

function setGitHubSearchUpdatedWithin(value: unknown): void {
  githubSearchUpdatedWithin.value = GITHUB_UPDATED_WITHIN_OPTIONS.some((option) => option.value === value)
    ? (value as GitHubUpdatedWithin)
    : "";
  saveGitHubFilters();
}

function setGitHubAssignedToMe(event: Event): void {
  githubAssignedToMe.value = (event.target as HTMLInputElement).checked;
  if (githubAssignedToMe.value) githubSearchAssignee.value = "";
  saveGitHubFilters();
}

function setGitHubCommentedByMe(event: Event): void {
  githubCommentedByMe.value = (event.target as HTMLInputElement).checked;
  if (githubCommentedByMe.value) githubSearchCommenter.value = "";
  saveGitHubFilters();
}

function setGitHubAuthoredByMe(event: Event): void {
  githubAuthoredByMe.value = (event.target as HTMLInputElement).checked;
  if (githubAuthoredByMe.value) githubSearchAuthor.value = "";
  saveGitHubFilters();
}

const githubFilters = computed(() => ({
  state: githubSearchState.value,
  status: githubSearchStatus.value,
  updatedWithin: githubSearchUpdatedWithin.value,
  assignedToMe: githubAssignedToMe.value,
  commentedByMe: githubCommentedByMe.value,
  authoredByMe: githubAuthoredByMe.value,
  assignee: githubSearchAssignee.value,
  commenter: githubSearchCommenter.value,
  author: githubSearchAuthor.value,
  label: githubSearchLabel.value,
  milestone: githubSearchMilestone.value,
}));
type GitHubIssueFilters = typeof githubFilters.value;
type GitHubIssueFilterHistoryEntry = GitHubIssueFilters & { repository?: string };
const githubFilterHistory = ref<GitHubIssueFilterHistoryEntry[]>([]);
const githubFilterHistoryOptions = computed(() => [
  { value: "", label: "Recent filters" },
  ...githubFilterHistory.value.map((filters, index) => ({
    value: String(index),
    disabled: !canRestoreGitHubFilters(filters),
    label: [
      filters.repository,
      filters.state === "all" ? "" : filters.state === "open" ? "Open" : "Closed",
      filters.status && `Status · ${filters.status}`,
      GITHUB_UPDATED_WITHIN_OPTIONS.find((option) => option.value === filters.updatedWithin && option.value)?.label,
      filters.assignedToMe ? "Assigned to me" : "",
      filters.commentedByMe ? "Commented by me" : "",
      filters.authoredByMe ? "Opened by me" : "",
      filters.assignee && `Assignee · ${filters.assignee}`,
      filters.commenter && `Commenter · ${filters.commenter}`,
      filters.author && `Author · ${filters.author}`,
      filters.label && `Label · ${filters.label}`,
      filters.milestone && `Milestone · ${filters.milestone}`,
    ]
      .filter(Boolean)
      .join(" / "),
  })),
]);

function normalizeGitHubFilters(value: unknown): GitHubIssueFilters {
  const saved = value as Partial<GitHubIssueFilters> | null;
  const status = normalizeGitHubStatusName(saved?.status);
  return {
    // A status implies the state: a stored pair of both is read as the status alone.
    state: !status && (saved?.state === "open" || saved?.state === "closed") ? saved.state : "all",
    status,
    updatedWithin: GITHUB_UPDATED_WITHIN_OPTIONS.some((option) => option.value && option.value === saved?.updatedWithin)
      ? (saved!.updatedWithin as GitHubUpdatedWithin)
      : "",
    assignedToMe: saved?.assignedToMe === true,
    commentedByMe: saved?.commentedByMe === true,
    authoredByMe: saved?.authoredByMe === true,
    assignee: !saved?.assignedToMe && typeof saved?.assignee === "string" ? saved.assignee.trim().slice(0, 100) : "",
    commenter:
      !saved?.commentedByMe && typeof saved?.commenter === "string" ? saved.commenter.trim().slice(0, 100) : "",
    author: !saved?.authoredByMe && typeof saved?.author === "string" ? saved.author.trim().slice(0, 100) : "",
    label: typeof saved?.label === "string" ? saved.label.slice(0, 100) : "",
    milestone: typeof saved?.milestone === "string" ? saved.milestone.slice(0, 100) : "",
  };
}

function applyGitHubFilters(filters: GitHubIssueFilters): void {
  githubSearchState.value = filters.state;
  githubSearchStatus.value = filters.status;
  githubSearchUpdatedWithin.value = filters.updatedWithin;
  githubAssignedToMe.value = filters.assignedToMe;
  githubCommentedByMe.value = filters.commentedByMe;
  githubAuthoredByMe.value = filters.authoredByMe;
  githubSearchAssignee.value = filters.assignee;
  githubSearchCommenter.value = filters.commenter;
  githubSearchAuthor.value = filters.author;
  githubSearchLabel.value = filters.label;
  githubSearchMilestone.value = filters.milestone;
}

function clearGitHubFilters(): void {
  applyGitHubFilters(normalizeGitHubFilters(null));
  saveGitHubFilters();
}

function canRestoreGitHubFilters(filters: GitHubIssueFilterHistoryEntry): boolean {
  const repository = filters.repository;
  return !repository || (!githubWorkspaceScope.value && isGitHubSearchRepository(repository));
}

function restoreRecentGitHubFilters(value: unknown): void {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return;
  const filters = githubFilterHistory.value[Number(value)];
  if (!filters || !canRestoreGitHubFilters(filters)) return;
  applyGitHubFilters(filters);
  if (filters.repository !== undefined && !githubWorkspaceScope.value)
    selectedGitHubRepository.value = filters.repository;
  saveGitHubFilters();
}

function setGitHubSearchRepository(value: unknown): void {
  if (typeof value !== "string" || !githubRepositoryOptions.value.some((option) => option.value === value)) return;
  selectedGitHubRepository.value = value;
  saveGitHubFilters();
}

function hasSavedGitHubFilters(): boolean {
  const key = githubFilterPreference.value;
  try {
    return Boolean(key && window.localStorage.getItem(key));
  } catch {
    return false;
  }
}

function saveGitHubFilters(): void {
  const key = githubFilterPreference.value;
  if (!key) return;
  try {
    window.localStorage.setItem(
      key,
      JSON.stringify({
        ...githubFilters.value,
        history: githubFilterHistory.value,
        repository: githubRepositoryScope.value,
      }),
    );
  } catch {
    // The filters remain usable when browser storage is unavailable.
  }
}

// One shape per entry: a search without a repository (the pane's "every repository" or a workspace's own scope) is
// stored with an empty one, so the same filters are one entry, not two that read the same in Recent filters.
function canonicalGitHubFilterEntry(entry: unknown): Required<GitHubIssueFilterHistoryEntry> {
  const repository = (entry as Partial<GitHubIssueFilterHistoryEntry> | null)?.repository;
  return {
    ...normalizeGitHubFilters(entry),
    repository: typeof repository === "string" ? repository.slice(0, 200) : "",
  };
}

function uniqueGitHubFilterHistory(entries: unknown[]): GitHubIssueFilterHistoryEntry[] {
  const seen = new Set<string>();
  return entries
    .map(canonicalGitHubFilterEntry)
    .filter((entry) => {
      const key = JSON.stringify(entry);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 5);
}

function rememberGitHubFilters(filters: GitHubIssueFilterHistoryEntry): void {
  githubFilterHistory.value = uniqueGitHubFilterHistory([filters, ...githubFilterHistory.value]);
  saveGitHubFilters();
}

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
const selectedGitHubIssue = ref<GitHubIssue | null>(null);
let githubIssueRead: AbortController | undefined;
function cancelGitHubIssueRead() {
  githubIssueRead?.abort();
  githubIssueRead = undefined;
}
watch(selectedGitHubIssue, cancelGitHubIssueRead, { flush: "sync" });

function readSelectedGitHubIssue(payload: GitHubIssueSearchRequest) {
  githubIssueRead ??= new AbortController();
  return store.getApi()?.searchGitHubIssues?.(payload, githubIssueRead.signal);
}
const githubLinkWorkspaceId = ref("");
const githubLinkBusy = ref(false);
const githubLinkNotice = ref("");
const githubLinkTargets = computed(() =>
  (store.payload?.appState?.workspaces || []).filter(
    (workspace) => (workspace.profileId || "default") === profileId.value && canLinkGitHubWorkItem(workspace),
  ),
);
const githubLinkWorkspace = computed(() =>
  githubLinkTargets.value.find(({ id }) => id === githubLinkWorkspaceId.value),
);
const githubLinkRef = computed(() => {
  const issue = selectedGitHubIssue.value;
  return (
    issue && { connectionId: issue.connectionId, issueId: issue.id, repository: issue.repository, number: issue.number }
  );
});
const linkedGitHubIssue = computed(() => {
  const ref = githubLinkRef.value;
  const origin = gitHubWorkItemOrigin(selectedGitHubIssue.value?.url);
  return (
    ref &&
    githubLinkWorkspace.value?.githubWorkItems?.some(
      (item) => item.ref.origin === origin && sameGitHubIssueRef(item.ref, ref),
    )
  );
});
watch(githubLinkWorkspaceId, () => {
  githubLinkNotice.value = "";
});

const selectedGitHubAccount = computed(() => {
  const account = githubConnections.value.find(({ id }) => id === selectedGitHubIssue.value?.connectionId);
  return account?.currentUserLogin || account?.label || account?.id;
});
const mobileGitHubIssueComments = computed(
  () =>
    store.isMobileSession() &&
    store.payload?.meta?.capabilities?.mobileGitHubIssueComments === true &&
    Boolean(store.getApi()?.commentGitHubIssue),
);
const issueCreation = ref<(GitHubIssueCreate & { account: string; host: string }) | null>(null);
const issueCreationResult = ref<GitHubIssueCreateResult | null>(null);
const issueCreationNotice = ref("");
// Whether the notice reports a failure (error colours). Set right after the text; any new text clears it.
const issueCreationNoticeIsError = ref(false);
watch(issueCreationNotice, () => (issueCreationNoticeIsError.value = false), { flush: "sync" });
function failIssueCreationNotice(text: string): void {
  issueCreationNotice.value = text;
  issueCreationNoticeIsError.value = true;
}
const issueCreationNeedsReview = ref(false);
const savingIssueCreation = ref(false);
// Attachments go through the user's own `gh` login, after the issue exists: see GitHubAttachmentsCard.
const createAttachments = useGitHubAttachmentDraft(() => githubAccountId.value, {
  offerTextFiles: (textFiles) => offerTextFiles(textFiles, "create"),
});
const createAttachmentsOpen = ref(false);
const createdAttachmentTarget = ref<{ repository: string; issueNumber: number } | null>(null);
const detailAttachments = useGitHubAttachmentDraft(
  () => selectedGitHubIssue.value?.connectionId || githubAccountId.value,
  { offerTextFiles: (textFiles) => offerTextFiles(textFiles, "detail") },
);

/** Where a text file's content goes: the new issue's description, the open issue's description, or a comment. */
function textFileDestination(form: "create" | "detail"): "description" | "comment" | undefined {
  if (form === "create") return issueCreation.value && !issueCreationResult.value ? "description" : undefined;
  const issue = selectedGitHubIssue.value;
  if (!issue) return undefined;
  const bodyEditable = issue.permissions?.edit !== false && issue.body !== undefined && !issue.bodyTruncated;
  return bodyEditable && canEditGitHubIssue.value && issueCommentDraft.value === null ? "description" : "comment";
}

/**
 * `gh` attaches images and videos only, so a text file is offered as text: after the user agrees, its content is
 * appended to the description (or a comment) as a collapsed block, and saved with the rest of that form.
 */
function textFilesNotInserted(names: string[], reason: string): void {
  notifications.showError(`${names.length === 1 ? names[0] : "The files"} not added`, new Error(reason));
}

function offerTextFiles(textFiles: GitHubTextFile[], form: "create" | "detail"): void {
  const names = textFiles.map(({ name }) => name);
  const destination = textFileDestination(form);
  if (!destination) {
    textFilesNotInserted(
      names,
      "The issue form was closed while the file was read. Open it again and add the file there.",
    );
    return;
  }
  const listed = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  const target = destination === "description" ? "the issue description" : "a new comment";
  store.openDialog("ConfirmDialog", {
    eyebrow: "GitHub attachments",
    title: "GitHub can't attach this file type",
    message: `GitHub accepts only images and videos as attachments here, so ${listed} can't be attached. Insert ${names.length === 1 ? "its" : "their"} content into ${target} instead? Each file becomes a collapsed section with its name.`,
    confirmLabel: destination === "description" ? "Insert into description" : "Insert into comment",
    onCancel: () => store.closeDialog(),
    onConfirm: () => {
      store.closeDialog();
      insertTextFiles(textFiles, form, destination);
    },
  });
}

/** Inserts into the destination the user agreed to; never into another one when that one can no longer take it. */
function insertTextFiles(
  textFiles: GitHubTextFile[],
  form: "create" | "detail",
  destination: "description" | "comment",
): void {
  const names = textFiles.map(({ name }) => name);
  if (!textFileDestination(form)) {
    textFilesNotInserted(names, "The issue form was closed. Open it again and add the file there.");
    return;
  }
  if (form === "detail" && destination === "description" && !issueEditDraft.value) {
    startGitHubIssueEdit();
    if (!issueEditDraft.value) {
      textFilesNotInserted(
        names,
        "The issue description can't be edited right now. Wait a moment and add the file again.",
      );
      return;
    }
  }
  const current =
    form === "create"
      ? (issueCreation.value?.body ?? "")
      : destination === "description"
        ? (issueEditDraft.value?.body ?? "")
        : (issueCommentDraft.value ?? "");
  const blocks = textFiles.map(({ name, text }) => formatGitHubTextFileBlock(name, text));
  const next = [current.replace(/\s+$/, ""), ...blocks].filter(Boolean).join("\n\n");
  if (next.length > gitHubIssueBodyLimit) {
    notifications.showError(
      "The file is too long for GitHub",
      new Error(
        `With the file, the text would have ${next.length.toLocaleString()} characters; GitHub allows ${gitHubIssueBodyLimit.toLocaleString()}. Attach a shorter excerpt, or add the file on GitHub.`,
      ),
    );
    return;
  }
  if (form === "create" && issueCreation.value) issueCreation.value.body = next;
  else if (destination === "description") issueEditDraft.value!.body = next;
  else issueCommentDraft.value = next;
}
const detailAttachmentsOpen = ref(false);
const commentsOpen = ref(false);
const selectedGitHubHost = computed(() => {
  const account = githubConnections.value.find(({ id }) => id === selectedGitHubIssue.value?.connectionId);
  return URL.parse(account?.hostUrl || "https://github.com")?.host || "github.com";
});
const detailAttachmentTarget = computed(() =>
  selectedGitHubIssue.value
    ? { repository: selectedGitHubIssue.value.repository, issueNumber: selectedGitHubIssue.value.number }
    : null,
);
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

function onCreateFormPaste(event: ClipboardEvent): void {
  if (![...(event.clipboardData?.files ?? [])].length) return;
  createAttachmentsOpen.value = true;
  createAttachments.handlePaste(event);
}

// Resolves to true only when every file was uploaded.
async function uploadCreatedIssueAttachments(issue: GitHubIssue): Promise<boolean> {
  const target = { repository: issue.repository, issueNumber: issue.number };
  createdAttachmentTarget.value = target;
  createAttachmentsOpen.value = true;
  if (!createAttachments.status.value) await createAttachments.checkStatus();
  if (!createAttachments.usable.value) {
    issueCreationNotice.value =
      "Issue created without its attachments: the GitHub CLI is not ready. Fix it below, then upload them.";
    return false;
  }
  await createAttachments.upload(target);
  const incomplete = createAttachments.failedFiles.value.length || createAttachments.uncertainFiles.value.length;
  issueCreationNotice.value = incomplete
    ? "Issue created. Some attachments were not uploaded."
    : "Issue created and attachments uploaded.";
  return !incomplete;
}
const issueCommentDraft = ref<string | null>(null);
const postedIssueComment = ref("");
type IssueEdit = Pick<
  Extract<GitHubIssueUpdate, { action: "edit" }>,
  "action" | "title" | "body" | "labels" | "assignees"
>;

function gitHubIssueDraft(issue: GitHubIssue, edits?: IssueEdit) {
  return {
    title: edits?.title?.value ?? issue.title,
    body: edits?.body?.value ?? issue.body ?? "",
    labels: (edits?.labels?.value ?? issue.labels ?? []).join("\n"),
    assignees: (edits?.assignees?.value ?? issue.assignees ?? []).join("\n"),
    // The id of the status shown in the Status field; "" when the issue has none the picker offers.
    statusId: issue.statusOptions?.find((option) => option.name === issue.status?.name)?.id ?? "",
  };
}

function gitHubIssueNameEdit(input: string, expected: string[] | undefined) {
  if (!expected || input === expected.join("\n")) return undefined;
  const names = new Map<string, string>();
  for (const line of input.split("\n")) {
    const name = line.trim();
    if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }
  const value = [...names.values()];
  return sameGitHubIssueNames(expected, value) ? undefined : { expected, value };
}

const issueEditDraft = ref<ReturnType<typeof gitHubIssueDraft> | null>(null);
const canEditGitHubIssue = computed(() => {
  const permissions = selectedGitHubIssue.value?.permissions;
  return !permissions || permissions.edit || permissions.label || permissions.assign;
});
const gitHubIssueEdits = computed(() => {
  const draft = issueEditDraft.value;
  const issue = selectedGitHubIssue.value;
  if (!draft || !issue || !draft.title.trim()) return null;
  const title =
    issue.permissions?.edit !== false && draft.title.trim() !== issue.title
      ? { expected: issue.title, value: draft.title.trim() }
      : undefined;
  const body =
    issue.permissions?.edit !== false && issue.body !== undefined && !issue.bodyTruncated && draft.body !== issue.body
      ? { expected: issue.body ?? "", value: draft.body }
      : undefined;
  const labels = gitHubIssueNameEdit(
    draft.labels,
    issue.permissions?.label === false || issue.labelsTruncated ? undefined : issue.labels,
  );
  const assignees = gitHubIssueNameEdit(
    draft.assignees,
    issue.permissions?.assign === false || issue.assigneesTruncated ? undefined : issue.assignees,
  );
  return title || body || labels || assignees
    ? {
        action: "edit" as const,
        ...(title && { title }),
        ...(body && { body }),
        ...(labels && { labels }),
        ...(assignees && { assignees }),
      }
    : null;
});
/** The status the edit form's Status field changes to, or null when it is untouched. */
const gitHubIssueStatusChange = computed(() => {
  const draft = issueEditDraft.value;
  if (!draft?.statusId || draft.statusId === gitHubIssueCurrentStatusId.value) return null;
  return gitHubIssueStatusOptions.value.find((option) => option.id === draft.statusId) ?? null;
});
const confirmIssueState = ref(false);
// A closing status waits here for the user's confirmation, as Close does.
const confirmIssueStatus = ref<GitHubIssueStatusOption | null>(null);
const changingIssueStatus = ref(false);
const savingIssueState = ref(false);
const issueCloseReason = ref<"completed" | "not_planned">("completed");
const issueStateNotice = ref("");
const issueStateNoticeIsError = ref(false);
watch(issueStateNotice, () => (issueStateNoticeIsError.value = false), { flush: "sync" });
function failIssueStateNotice(text: string): void {
  issueStateNotice.value = text;
  issueStateNoticeIsError.value = true;
}
const issueStateNeedsRefresh = ref(false);
const loadingDiscussionIssue = ref<GitHubIssue | null>(null);
const discussionPageNeedsRetry = ref(false);
const conflictingDiscussionComments = new Set<string>();
const activityPageNeedsRetry = ref(false);
const conflictingIssueActivity = new Set<string>();
const projectsPageNeedsRetry = ref(false);
const projectActivityPageNeedsRetry = ref(false);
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
const loadingActivityIssue = ref<GitHubIssue | null>(null);
const loadingProjectsIssue = ref<GitHubIssue | null>(null);
const loadingProjectActivityIssue = ref<GitHubIssue | null>(null);
const activeGitHubWorkspace = computed(() =>
  (store.payload?.appState?.workspaces || []).find(
    (workspace) =>
      workspace.id === store.activeWorkspace?.id &&
      (workspace.profileId || "default") === profileId.value &&
      workspace.review?.provider === "github" &&
      workspace.review.connectionId === githubAccountId.value,
  ),
);
const gitHubWorkspaceRepo = computed(() => {
  const repository = activeGitHubWorkspace.value?.review?.repository;
  const connection = githubConnections.value.find((account) => account.id === githubAccountId.value);
  const remote = parseGitHubRepositoryRemote(repository?.remoteUrl || "", connection?.hostUrl || "https://github.com");
  return remote ? `${remote.owner}/${remote.repo}` : repository?.fullName || "";
});

const githubWorkspaceScope = computed(() => (limitToGitHubWorkspace.value ? activeGitHubWorkspace.value : undefined));
const githubRepositoryOptions = computed(() => {
  const account = githubConnections.value.find(({ id }) => id === githubAccountId.value);
  const repositories = new Set((account?.repositoryFilters || []).map((repo) => repo.toLowerCase()));
  return [
    { value: "", label: "Configured repositories" },
    ...[...repositories].map((repo) => ({ value: repo, label: repo })),
  ];
});
function isGitHubSearchRepository(repository: string): boolean {
  return (
    githubRepositoryOptions.value.some(({ value }) => value === repository) ||
    (githubPane &&
      githubRepositoryOptions.value.length === 1 &&
      /^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i.test(repository))
  );
}
const githubRepositoryScope = computed(() =>
  isGitHubSearchRepository(selectedGitHubRepository.value) ? selectedGitHubRepository.value : "",
);
const hasGitHubSearchScope = computed(() =>
  Boolean(hasGitHubSearchFilters.value || githubWorkspaceScope.value || githubRepositoryScope.value),
);
// The Issues tab can list every issue of the account's repositories ("All states" and nothing else): the backend scopes
// such a search to them. Quick search keeps needing a filter or a scope, so an empty field there still closes it.
const canSearchGitHubWithoutText = computed(
  () => hasGitHubSearchScope.value || (githubPane && Boolean(githubAccountId.value)),
);
const githubSearchScope = computed(() => {
  if (issueProvider.value !== "github") return "";
  const account = githubConnections.value.find(({ id }) => id === githubAccountId.value);
  const workspace = githubWorkspaceScope.value;
  return JSON.stringify([
    account?.id,
    account?.accessDenied,
    account?.connectionScopeRevision,
    account?.hostUrl,
    account?.apiBaseUrl,
    account?.currentUserLogin,
    account?.tokenRef,
    account?.repositoryFilters,
    account?.ownerFilters,
    githubRepositoryScope.value,
    workspace?.id,
    workspace?.review?.repository?.fullName,
    workspace?.review?.repository?.remoteUrl,
  ]);
});

function sourcePreference(): string {
  return `strideterm.issue-search-provider.${profileId.value}`;
}

const { isMobile: isNarrow } = useIsNarrow();
const isMobile = computed(() => !githubPane && isNarrow.value);

const rootRef = ref<HTMLElement | null>(null);
const chipRef = ref<HTMLButtonElement | null>(null);
const inputRef = ref<HTMLInputElement | null>(null);
const listRef = ref<HTMLElement | null>(null);
const text = ref("");
const searchedText = ref("");
const searchedWithoutText = ref(false);
const results = ref<HeaderIssue[]>([]);

const githubFieldFilters = {
  label: githubSearchLabel,
  milestone: githubSearchMilestone,
  author: githubSearchAuthor,
  assignee: githubSearchAssignee,
  commenter: githubSearchCommenter,
};
/** The More filters fields apply on commit (a pick, Enter or leaving the field), as the plain inputs did on change. */
function commitGitHubFieldFilter(field: keyof typeof githubFieldFilters, value: string): void {
  githubFieldFilters[field].value = value.trim();
  saveGitHubFilters();
}

// Suggestions for the More filters fields. They only help: a failed or missing load leaves the fields as free text.
const githubFilterOptions = ref<{
  labels: string[];
  milestones: string[];
  users: string[];
  statuses: GitHubIssueStatusOption[];
}>({
  labels: [],
  milestones: [],
  users: [],
  statuses: [],
});
const githubStatusesWanted = ref(false);
let githubFilterOptionsRead = 0;
const githubFilterOptionsLoading = ref(false);
// The same pattern the backend accepts for a user filter, so a suggestion is never refused as a filter.
const githubUserPattern = /^[a-z\d][a-z\d_-]{0,99}$/i;
const githubFilterSuggestions = computed(() => {
  const toOptions = (names: string[]): ComboboxOption[] => names.map((name) => ({ value: name, label: name }));
  // People seen in the loaded results suggest themselves even when the repository lists could not be read.
  const seen = results.value.flatMap(({ github }) => (github ? [github.author, ...(github.assignees || [])] : []));
  const users = new Map<string, string>();
  for (const name of [...githubFilterOptions.value.users, ...seen]) {
    if (name && githubUserPattern.test(name) && !users.has(name.toLowerCase())) users.set(name.toLowerCase(), name);
  }
  // Labels seen in the results follow the repository's own, so the field has suggestions without a repository scope.
  const loadedLabels = new Set(githubFilterOptions.value.labels.map((name) => name.toLowerCase()));
  const seenLabels = new Map<string, string>();
  for (const name of results.value.flatMap(({ github }) => github?.labels || [])) {
    const key = name.toLowerCase();
    // The backend refuses a label filter with these characters or a longer name, so such a suggestion would not work.
    if (
      name &&
      name.length <= 100 &&
      !/["\\\p{Cc}\p{Zl}\p{Zp}]/u.test(name) &&
      !loadedLabels.has(key) &&
      !seenLabels.has(key)
    )
      seenLabels.set(key, name);
  }
  return {
    labels: toOptions([
      ...githubFilterOptions.value.labels,
      ...[...seenLabels.values()].sort((left, right) => left.localeCompare(right, undefined, { sensitivity: "base" })),
    ]),
    milestones: toOptions(githubFilterOptions.value.milestones),
    users: toOptions(
      [...users.values()].sort((left, right) => left.localeCompare(right, undefined, { sensitivity: "base" })),
    ),
  };
});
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
/**
 * The state filter: All states, Open, Closed, then the statuses of the repository (or, without a repository scope or
 * where the lists could not be read, the statuses seen in the results). A chosen status stays in the list.
 */
const githubStateSelectOptions = computed(() => {
  const statuses = new Map<string, string>();
  for (const { name } of githubFilterOptions.value.statuses) statuses.set(name.toLowerCase(), name);
  if (!statuses.size) {
    for (const { github } of results.value) {
      const name = github?.status?.name;
      if (name && !statuses.has(name.toLowerCase()) && normalizeGitHubStatusName(name)) {
        statuses.set(name.toLowerCase(), name);
      }
    }
  }
  const chosen = githubSearchStatus.value;
  if (chosen && !statuses.has(chosen.toLowerCase())) statuses.set(chosen.toLowerCase(), chosen);
  return [
    { value: "all", label: "All states" },
    { value: "open", label: "Open" },
    { value: "closed", label: "Closed" },
    ...(statuses.size
      ? [
          // CustomSelect has no groups: a disabled entry names the group.
          { value: "status-heading", label: "Status", disabled: true },
          ...[...statuses.values()].map((name) => ({ value: githubStatusOptionValue(name), label: name })),
        ]
      : []),
  ];
});
const truncated = ref(false);
const githubNextPage = ref<number>();
const githubTotalCount = ref<number>();
const githubReachedResultLimit = ref<number>();
/** GitHub search needs whole words, so recently updated issues were also matched by part of their title. */
const githubTitleScanned = ref<number>();
const githubTitleScanText = computed(() =>
  githubTitleScanned.value ? ` · titles of the last ${githubTitleScanned.value} updated issues checked too` : "",
);
const githubTitleScanTitle = computed(() =>
  githubTitleScanned.value
    ? "GitHub search matches whole words only, so the most recently updated issues in this repository were also matched by part of their title."
    : undefined,
);
const busy = ref(false);
const error = ref("");
const loadingMore = ref(false);
/** When the Issues tab last got its results from GitHub; null while there are none. */
const githubFetchedAt = ref<number | null>(null);
const open = ref(githubPane);
const activeIndex = ref(-1);
const panelStyle = ref<Record<string, string>>({});
let generation = 0;
let githubSearchRead: AbortController | undefined;
let debounceTimer: ReturnType<typeof setTimeout> | undefined;

const myIssues = useJiraMyIssues(() => store.getApi(), profileId);
/** Which of my issue lists the panel shows; null while it shows search results. */
const listMode = ref<JiraMyIssueCategory | null>(null);
const clock = ref(Date.now());
const CATEGORY_LABEL: Record<JiraMyIssueCategory, string> = { new: "To Do", indeterminate: "In Progress" };
/** The my-issues list on screen: the picked one, or on a phone with nothing typed the In Progress list, else To Do. */
const showMine = computed<JiraMyIssueCategory | null>(() => {
  if (issueProvider.value !== "jira") return null;
  if (listMode.value) return listMode.value;
  if (!isMobile.value || text.value.trim() || searchedText.value) return null;
  return (["indeterminate", "new"] as const).find((category) => myIssues.issuesIn(category).length) ?? null;
});
const visibleRows = computed<HeaderIssue[]>(() =>
  showMine.value
    ? myIssues.issuesIn(showMine.value)
    : githubGrouped.value
      ? githubGroups.value.flatMap((group) => group.rows.map((row) => row.issue))
      : results.value,
);
/** The rows of the flat list; the Issues tab draws its own, in repository groups. */
const flatRows = computed<HeaderIssue[]>(() => (githubGrouped.value ? [] : visibleRows.value));
const githubGrouped = computed(() => githubPane && issueProvider.value === "github");
// Collapsed repositories of the Issues tab; like the inbox's, kept in memory only.
const collapsedRepositories = reactive(new Set<string>());
/**
 * The results by repository, the repository of the most recently updated issue first; inside a group the order is the
 * server's. A collapsed group lists no rows, so the active row and the arrow keys only ever meet visible ones.
 */
const githubGroups = computed(() => {
  const byRepository = new Map<string, { issues: HeaderIssue[]; newest: number }>();
  for (const issue of results.value) {
    const repository = issue.github?.repository ?? "";
    const group = byRepository.get(repository) ?? { issues: [], newest: -Infinity };
    group.issues.push(issue);
    group.newest = Math.max(group.newest, Date.parse(issue.github?.updatedAt ?? "") || 0);
    byRepository.set(repository, group);
  }
  let index = 0;
  return [...byRepository]
    .sort(([, a], [, b]) => b.newest - a.newest)
    .map(([key, group]) => {
      const collapsed = collapsedRepositories.has(key);
      const slash = key.indexOf("/");
      return {
        key,
        collapsed,
        owner: slash < 0 ? "" : key.slice(0, slash),
        name: slash < 0 ? key : key.slice(slash + 1),
        count: group.issues.length,
        rows: collapsed ? [] : group.issues.map((issue) => ({ issue, index: index++ })),
      };
    });
});
function toggleRepositoryGroup(repository: string): void {
  if (!collapsedRepositories.delete(repository)) collapsedRepositories.add(repository);
}
function isOwnGitHubIssue(issue: HeaderIssue): boolean {
  const author = issue.github?.author?.toLowerCase();
  const login = githubConnections.value.find((account) => account.id === issue.ref.connectionId)?.currentUserLogin;
  return Boolean(author && login && author === login.toLowerCase());
}
const ageText = computed(() => {
  const at = myIssues.fetchedAt.value;
  if (at === null) return "not loaded yet";
  return `synced ${formatSyncAge(at, clock.value)} ago`;
});
const syncedText = computed(() => {
  const at = myIssues.fetchedAt.value;
  if (at === null) return "";
  return `synced ${formatSyncAge(at, clock.value)} ago`;
});
const syncedHint = computed(() => (text.value || issueProvider.value !== "jira" ? "" : syncedText.value));
const counters = computed(() =>
  (["new", "indeterminate"] as const).map((category) => ({
    category,
    label: CATEGORY_LABEL[category],
    count: `${myIssues.issuesIn(category).length}${myIssues.hasMore.value ? "+" : ""}`,
  })),
);
const mobileAgeText = computed(() => {
  if (myIssues.loading.value) return "Refreshing…";
  const base = syncedText.value || "not loaded yet";
  const failed = myIssues.failedLabels.value;
  return failed.length ? `${base} · ${failed.join(", ")} could not be refreshed` : base;
});
const badges = computed(() =>
  (["new", "indeterminate"] as const).flatMap((category) => {
    const count = myIssues.issuesIn(category).length;
    if (!count) return [];
    const text = `${count}${myIssues.hasMore.value ? "+" : ""}`;
    const label = `My ${CATEGORY_LABEL[category]} issues: ${text}`;
    return [{ category, text, label, title: `${label} · ${ageText.value}. Click to list them.` }];
  }),
);
const listTitle = computed(() => (showMine.value ? `My ${CATEGORY_LABEL[showMine.value]}` : ""));
const listAgeText = computed(() => {
  if (myIssues.loading.value) return "Refreshing…";
  const failed = myIssues.failedLabels.value;
  return failed.length ? `${ageText.value} · ${failed.join(", ")} could not be refreshed` : ageText.value;
});
const listEmptyText = computed(() => {
  if (myIssues.loading.value) return "Loading your issues…";
  if (myIssues.failedLabels.value.length) return "Your Jira issues could not be loaded.";
  return "Nothing here.";
});

function isIssueKey(value: string): boolean {
  return /^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*$/i.test(value);
}

function textSearchJql(value: string): string {
  const words = value.match(/[\p{L}\p{N}_]+/gu) || [];
  return words.length ? `${words.map((word) => `text ~ "${word}"`).join(" AND ")} ORDER BY updated DESC` : "";
}

function sourceLabel(issue: HeaderIssue): string {
  if (issue.github)
    return githubConnections.value.find((account) => account.id === issue.github?.connectionId)?.label || "GitHub";
  return routes.value.find((route) => route.connectionId === issue.ref.connectionId)?.label || "";
}

function isHeaderIssue(value: unknown): value is HeaderIssue {
  const ref = (value as HeaderIssue | null)?.ref;
  return !!ref && typeof ref.connectionId === "string" && typeof ref.issueId === "string" && !!ref.issueKey;
}

function failureText(failures: Array<{ label: string; cause: unknown }>): string {
  return failures.map(({ label, cause }) => `${label}: ${userFacingMessage(cause, "request failed")}`).join("; ");
}

function positionPanel(): void {
  if (githubPane) return;
  if (unified.value) {
    panelStyle.value = {};
    return;
  }
  const rect = (isMobile.value ? chipRef.value : inputRef.value)?.getBoundingClientRect();
  if (!rect) return;
  if (isMobile.value) {
    const top = rect.bottom + 4;
    panelStyle.value = {
      top: `${top}px`,
      left: `${PANEL_MARGIN}px`,
      width: `${Math.max(0, window.innerWidth - 2 * PANEL_MARGIN)}px`,
      maxHeight: `calc(100dvh - var(--strideterm-keyboard-bottom, 0px) - ${top}px - ${PANEL_MARGIN}px)`,
    };
    return;
  }
  const width = Math.min(Math.max(rect.width, 420), Math.max(0, window.innerWidth - 2 * PANEL_MARGIN));
  const left = Math.max(PANEL_MARGIN, Math.min(rect.left, window.innerWidth - width - PANEL_MARGIN));
  panelStyle.value = { top: `${rect.bottom + 4}px`, left: `${left}px`, width: `${width}px` };
}

function openPanel(): void {
  positionPanel();
  clock.value = Date.now();
  open.value = true;
}

function closePanel(): void {
  if (gitlabIssuePane.value?.busy) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  searchPending.value = false;
  if (githubSearchRead) {
    githubSearchRead.abort();
    githubSearchRead = undefined;
    busy.value = false;
  }
  open.value = githubPane;
  selectedGitHubIssue.value = null;
  listMode.value = null;
  activeIndex.value = -1;
}

// Background refreshes: the runtime logs a failing request and the list shows its age, there is no action to report.
function refreshMineInBackground(load: () => Promise<unknown>): void {
  void load()
    .catch(() => undefined)
    .finally(() => {
      clock.value = Date.now();
    });
}

function toggleList(category: JiraMyIssueCategory): void {
  if (gitlabIssuePane.value?.busy) return;
  if (unified.value && issueProvider.value !== "jira") text.value = "";
  issueProvider.value = "jira";
  if (open.value && listMode.value === category) {
    closePanel();
    return;
  }
  listMode.value = category;
  activeIndex.value = -1;
  openPanel();
  refreshMineInBackground(() => myIssues.load("if-stale"));
}

function toggleMobilePanel(): void {
  if (open.value) {
    closePanel();
    return;
  }
  openPanel();
  if (issueProvider.value === "jira") {
    nudgeJiraPolling(store.getApi());
    refreshMineInBackground(() => myIssues.refreshIfOld());
  }
  void nextTick(() => inputRef.value?.focus());
}

function selectMobileList(category: JiraMyIssueCategory): void {
  generation++;
  if (debounceTimer) clearTimeout(debounceTimer);
  busy.value = false;
  text.value = "";
  searchedText.value = "";
  results.value = [];
  error.value = "";
  listMode.value = category;
  activeIndex.value = -1;
}

async function refreshMine(): Promise<void> {
  try {
    const rows = await myIssues.load("force");
    const failed = (rows || []).filter((row) => row.error).map((row) => row.label);
    if (failed.length) notifications.showError("Some Jira connections could not be refreshed", failed.join(", "));
  } catch (cause) {
    notifications.showError("Could not refresh your Jira issues", userFacingMessage(cause, "Jira did not answer."));
  } finally {
    clock.value = Date.now();
  }
}

async function openInboxIssues(): Promise<void> {
  closePanel();
  try {
    const workspaceId = await ensureJiraInbox();
    if (!workspaceId)
      throw new Error("The Jira inbox does not exist in this profile yet. Create it on the desktop first.");
    await store.activateWorkspace(workspaceId);
    await store.activateView(jiraViewTabId(workspaceId, "issues"));
  } catch (cause) {
    notifications.showError("Could not open the Jira inbox", userFacingMessage(cause, "Could not open Jira."));
  }
}

// A dialog the panel opened (e.g. the text-file confirm) is teleported outside it; a press there is not a dismiss.
useDismissable(
  () => !githubPane && open.value && !savingIssueState.value && !gitlabIssuePane.value?.busy && !store.overlay,
  [rootRef, listRef],
  {
    onDismiss: closePanel,
    eventName: "mousedown",
  },
);

function onFocus(): void {
  if (isMobile.value) return;
  if (issueProvider.value !== "jira" || issueSourceOptions.value.length > 1) openPanel();
  if (issueProvider.value !== "jira") return;
  // Warms the connection and my issues while the user is still deciding what to type.
  nudgeJiraPolling(store.getApi());
  refreshMineInBackground(() => myIssues.refreshIfOld());
  if (searchedText.value && searchedText.value === text.value.trim()) openPanel();
}

function onInput(): void {
  if (issueCreation.value) return;
  if (issueProvider.value === "gitlab") {
    openPanel();
    return;
  }
  searchPending.value = false;
  if (issueProvider.value === "github") {
    // The list stays until the new search answers, so it does not flicker while the user types.
    githubSearchRead?.abort();
    generation++;
    busy.value = false;
  }
  selectedGitHubIssue.value = null;
  listMode.value = null;
  if (debounceTimer) clearTimeout(debounceTimer);
  if (issueProvider.value === "gitea") {
    if (text.value.trim()) openPanel();
    return;
  }
  const value = text.value.trim();
  if (value.length < 2 || (issueProvider.value === "jira" && isIssueKey(value))) {
    // On GitHub the list is kept while typing, so a text too short to search clears it instead of leaving stale
    // results. The panel stays open while there is text: closing it would make it vanish and come back as one types.
    if (!value || issueProvider.value === "github") {
      generation++;
      busy.value = false;
      searchedText.value = "";
      searchedWithoutText.value = false;
      githubNextPage.value = undefined;
      githubTotalCount.value = undefined;
      githubReachedResultLimit.value = undefined;
      githubTitleScanned.value = undefined;
      results.value = [];
      error.value = "";
      if (
        value ||
        unified.value ||
        isMobile.value ||
        (issueProvider.value === "github" && canSearchGitHubWithoutText.value)
      )
        activeIndex.value = -1;
      else closePanel();
    }
    return;
  }
  const debounceMs = { jira: DEBOUNCE_MS, github: GITHUB_DEBOUNCE_MS }[issueProvider.value];
  // Waiting for the user to stop typing already shows as searching, so the panel does not look idle meanwhile.
  searchPending.value = issueProvider.value === "github";
  if (searchPending.value) openPanel();
  debounceTimer = setTimeout(() => void runSearch(value, false), debounceMs);
}

async function lookupKey(key: string, current: number): Promise<HeaderIssue[] | null> {
  const api = store.getApi();
  if (!api?.getJiraIssue) throw new Error("Jira is unavailable in this client.");
  const candidates = jiraCandidates(key, routes.value);
  const targets = candidates.length ? candidates : routes.value;
  const settled = await Promise.allSettled(
    targets.map((route) => api.getJiraIssue!({ connectionId: route.connectionId, issueId: key.toUpperCase() })),
  );
  if (current !== generation) return null;
  const found = settled.flatMap((entry) =>
    entry.status === "fulfilled" && isHeaderIssue(entry.value) ? [entry.value] : [],
  );
  if (!found.length && candidates.length) {
    const failures = settled.flatMap((entry, index) =>
      entry.status === "rejected" ? [{ label: targets[index].label, cause: entry.reason }] : [],
    );
    if (failures.length) throw new Error(failureText(failures));
  }
  return found;
}

async function textSearch(value: string, current: number): Promise<HeaderIssue[] | null> {
  const api = store.getApi();
  if (!api?.searchJiraIssues) throw new Error("Jira search is unavailable in this client.");
  const jql = textSearchJql(value);
  if (!jql) throw new Error("Enter an issue key or at least one word to search.");
  const targets = routes.value;
  const settled = await Promise.allSettled(
    targets.map((route) => api.searchJiraIssues!({ connectionId: route.connectionId, jql, limit: RESULT_LIMIT })),
  );
  if (current !== generation) return null;
  let more = false;
  const rows = settled.flatMap((entry) => {
    if (entry.status !== "fulfilled") return [];
    const result = entry.value as HeaderIssue[] | { issues?: unknown[]; hasMore?: boolean; truncated?: boolean };
    const list = Array.isArray(result) ? result : result?.issues || [];
    if (!Array.isArray(result) && (result?.hasMore === true || result?.truncated === true)) more = true;
    return list.filter(isHeaderIssue);
  });
  const failures = settled.flatMap((entry, index) =>
    entry.status === "rejected" ? [{ label: targets[index].label, cause: entry.reason }] : [],
  );
  if (failures.length && !rows.length) throw new Error(failureText(failures));
  if (failures.length)
    notifications.showError("Some Jira connections could not be searched", new Error(failureText(failures)));
  rows.sort((left, right) => Date.parse(right.updated || "") - Date.parse(left.updated || ""));
  truncated.value = more || rows.length > RESULT_LIMIT;
  return rows.slice(0, RESULT_LIMIT);
}

// A host that predates `pageSize` or the cache controls rejects the field in its strict schema; the list then reads
// without it (such a host has no issue cache, and keeps its own page size).
let githubPageSizeUnsupported = false;
let githubCacheUnsupported = false;
const GITHUB_UI_PAGE_SIZE = 50;

/** `only` answers from the host's stored result (stale or not), `force` skips a fresh one; absent reads as before. */
type GitHubCacheMode = "only" | "force";

async function searchGitHubPage(
  api: NonNullable<ReturnType<typeof store.getApi>>,
  request: Parameters<NonNullable<typeof api.searchGitHubIssues>>[0],
  signal: AbortSignal | undefined,
  cacheMode?: GitHubCacheMode,
) {
  const send = () =>
    api.searchGitHubIssues!(
      {
        ...request,
        ...(!githubPageSizeUnsupported && { pageSize: GITHUB_UI_PAGE_SIZE }),
        ...(cacheMode &&
          !githubCacheUnsupported &&
          (cacheMode === "only" ? { cacheOnly: true } : { forceRefresh: true })),
      },
      signal,
    );
  try {
    return await send();
  } catch (cause) {
    const message = String((cause as Error)?.message ?? cause);
    const pageSize = !githubPageSizeUnsupported && /pageSize/i.test(message);
    const cache = !githubCacheUnsupported && /cacheOnly|forceRefresh/i.test(message);
    if (signal?.aborted || (!pageSize && !cache)) throw cause;
    if (pageSize) githubPageSizeUnsupported = true;
    if (cache) githubCacheUnsupported = true;
    return send();
  }
}

async function runSearch(value: string, openSingleKey: boolean, page?: number, forceRefresh = false): Promise<void> {
  if (issueCreation.value) return;
  if (
    githubPane &&
    !githubWorkspaceScope.value &&
    githubRepositoryOptions.value.length === 1 &&
    selectedGitHubRepository.value &&
    !githubRepositoryScope.value
  ) {
    error.value = "Enter a repository as owner/repo.";
    return;
  }
  if (debounceTimer) clearTimeout(debounceTimer);
  searchPending.value = false;
  const current = ++generation;
  githubSearchRead?.abort();
  // Only the GitHub search is cancellable.
  let controller: AbortController | undefined;
  if (issueProvider.value === "github") controller = new AbortController();
  githubSearchRead = controller;
  busy.value = true;
  loadingMore.value = Boolean(page);
  error.value = "";
  // A new GitHub search keeps the current list until its answer replaces it; a failure clears it below.
  if (!page && issueProvider.value !== "github") results.value = [];
  if (!page) {
    truncated.value = false;
    githubNextPage.value = undefined;
    githubTotalCount.value = undefined;
    githubReachedResultLimit.value = undefined;
    githubTitleScanned.value = undefined;
    githubFetchedAt.value = null;
    activeIndex.value = -1;
  }
  searchedText.value = value;
  searchedWithoutText.value = !value;
  openPanel();
  // Whether the list on screen came from the host's stored result and is being refreshed.
  let shownFromCache = false;
  try {
    let found: HeaderIssue[] | null = null;
    if (issueProvider.value === "github") {
      const api = store.getApi();
      const connectionId = githubAccountId.value;
      if (!api?.searchGitHubIssues || !connectionId) throw new Error("Select a GitHub connection to search.");
      const repository = githubWorkspaceScope.value ? "" : githubRepositoryScope.value;
      const filters =
        hasGitHubSearchFilters.value || repository
          ? { ...githubFilters.value, ...(!githubWorkspaceScope.value && { repository }) }
          : undefined;
      const request = {
        connectionId,
        query: value,
        ...(page && { page }),
        ...(githubSearchState.value !== "all" && { state: githubSearchState.value }),
        // Only when set: an older paired host's strict schema rejects a field it does not know, so such a host
        // fails only a search that actually filters by status.
        ...(githubSearchStatus.value && { status: githubSearchStatus.value }),
        // Only when set: an older paired host's strict schema rejects a field it does not know.
        ...(githubSearchUpdatedWithin.value && { updatedWithin: githubSearchUpdatedWithin.value }),
        ...(githubAssignedToMe.value && { assignedToMe: true }),
        ...(githubCommentedByMe.value && { commentedByMe: true }),
        ...(githubAuthoredByMe.value && { authoredByMe: true }),
        ...(githubSearchAssignee.value && { assignee: githubSearchAssignee.value }),
        ...(githubSearchCommenter.value && { commenter: githubSearchCommenter.value }),
        ...(githubSearchAuthor.value && { author: githubSearchAuthor.value }),
        ...(githubSearchLabel.value && { label: githubSearchLabel.value }),
        ...(githubSearchMilestone.value && { milestone: githubSearchMilestone.value }),
        ...(githubWorkspaceScope.value ? { workspaceId: githubWorkspaceScope.value.id } : repository && { repository }),
      };
      const toRows = (data: GitHubIssueSearchResult): HeaderIssue[] => {
        if (data.issues.some((issue) => issue.connectionId !== connectionId)) {
          throw new Error("GitHub returned search results for a different connection.");
        }
        githubNextPage.value = data.nextPage;
        githubTotalCount.value = data.totalCount;
        githubReachedResultLimit.value = data.reachedResultLimit;
        githubTitleScanned.value = data.titleScanned;
        truncated.value = data.partial;
        return data.issues.map((issue) => ({
          ref: { connectionId: issue.connectionId, issueId: issue.id, issueKey: `${issue.repository}#${issue.number}` },
          summary: issue.title,
          status: issue.state,
          updated: issue.updatedAt,
          github: issue,
        }));
      };
      let result: GitHubIssueSearchResult | undefined;
      // What the host stored shows at once; a stale result is then replaced by a fresh read, a fresh one stands.
      // Typed searches that open a single issue, the next pages and Refresh read as usual.
      if (!page && !openSingleKey && !forceRefresh && !githubCacheUnsupported) {
        const stored = await searchGitHubPage(api, request, controller?.signal, "only");
        if (controller?.signal.aborted || current !== generation) return;
        if (!stored.cacheMiss) {
          // A host without the issue cache ignores `cacheOnly`: what it sent is already the answer.
          if (!stored.cache || !stored.cache.stale) result = stored;
          else {
            const rows = toRows(stored);
            results.value = rows;
            activeIndex.value = rows.length ? 0 : -1;
            githubFetchedAt.value = stored.cache.fetchedAt;
            clock.value = Date.now();
            shownFromCache = true;
          }
        }
      }
      result ??= await searchGitHubPage(api, request, controller?.signal, forceRefresh ? "force" : undefined);
      if (controller?.signal.aborted || current !== generation) return;
      if (!page && !result.exact && filters) rememberGitHubFilters(filters);
      found = toRows(result);
      if (!page && result.cache) githubFetchedAt.value = result.cache.fetchedAt;
      if (found.length === 1 && result.exact && openSingleKey) {
        await openIssue(found[0]);
        return;
      }
    } else if (isIssueKey(value)) {
      found = await lookupKey(value, current);
      if (found === null) return;
      if (found.length === 1 && openSingleKey) {
        busy.value = false;
        await openIssue(found[0]);
        return;
      }
      // Something like "UTF-8" looks like a key but names no issue: search it as text instead.
      if (!found.length) {
        searchedText.value = value.replace(/-/g, " ");
        found = await textSearch(searchedText.value, current);
      }
    } else {
      found = await textSearch(value, current);
    }
    if (found === null) return;
    if (page) {
      const known = new Map(results.value.map((row) => [row.ref.issueId, row]));
      for (const row of found) {
        if (!known.has(row.ref.issueId)) known.set(row.ref.issueId, row);
      }
      results.value = [...known.values()];
    } else {
      // A list that was refreshed in place keeps the issue the user is on, while that issue is still there.
      const activeId = shownFromCache ? visibleRows.value[activeIndex.value]?.ref.issueId : undefined;
      results.value = found;
      const kept = activeId ? visibleRows.value.findIndex((row) => row.ref.issueId === activeId) : -1;
      activeIndex.value = kept >= 0 ? kept : visibleRows.value.length ? 0 : -1;
      if (issueProvider.value === "github") {
        // A host without the issue cache sends no age: its answer was read just now.
        githubFetchedAt.value ??= Date.now();
        clock.value = Date.now();
      }
    }
  } catch (cause) {
    if (controller?.signal.aborted || current !== generation) return;
    const title = page ? "Could not load more GitHub issues" : `${providerLabel.value} search failed`;
    const message = readableGitHubFailure(userFacingMessage(cause, `${title}.`));
    error.value = message;
    // A list that came from the stored result stays on screen when its refresh fails.
    if (!page && issueProvider.value === "github" && !shownFromCache) results.value = [];
    // Its next page belongs to the stored result: Retry must not append it to a list whose refresh failed (Refresh
    // retries the first page).
    if (!page && shownFromCache) githubNextPage.value = undefined;
    notifications.showError(title, message);
  } finally {
    if (githubSearchRead === controller) githubSearchRead = undefined;
    if (current === generation) {
      busy.value = false;
      loadingMore.value = false;
    }
  }
}

// Infinite scroll: the next page loads when the sentinel at the end of the results scrolls into view. Never while a
// search runs and never after a failure (the list then offers Retry), so a failing page is not hammered.
const hasIntersectionObserver = typeof IntersectionObserver !== "undefined";
const moreSentinel = ref<HTMLElement | null>(null);
let moreObserver: IntersectionObserver | undefined;

// Visible rows when the last page was asked for. A page that adds none (its issues all went into collapsed groups)
// leaves the sentinel in view; observing it again would load page after page nobody sees.
let visibleRowsBeforePage = -1;

function loadNextGitHubPage(): void {
  if (busy.value || error.value || !githubNextPage.value || issueProvider.value !== "github") return;
  // With every group collapsed the sentinel never leaves the view: it would load page after page nobody sees.
  if (githubGrouped.value && githubGroups.value.length && githubGroups.value.every((group) => group.collapsed)) return;
  visibleRowsBeforePage = visibleRows.value.length;
  void runSearch(searchedText.value, false, githubNextPage.value);
}

function observeSentinelAgain(): void {
  const element = moreSentinel.value;
  if (!element || !moreObserver) return;
  moreObserver.unobserve(element);
  moreObserver.observe(element);
}

watch(
  moreSentinel,
  (element) => {
    moreObserver?.disconnect();
    moreObserver = undefined;
    if (!element || !hasIntersectionObserver) return;
    moreObserver = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadNextGitHubPage();
      },
      { root: element.closest(".jira-header-search__results") },
    );
    moreObserver.observe(element);
  },
  { flush: "post" },
);

// A sentinel that stays in view after a page loaded fires no new event: observing it again reports its state.
watch(
  busy,
  (running) => {
    if (running) return;
    if (githubGrouped.value && visibleRows.value.length === visibleRowsBeforePage) return;
    observeSentinelAgain();
  },
  { flush: "post" },
);

// Expanding or collapsing a group changes what is in view without moving the sentinel, which reports nothing new.
watch(
  () => [...collapsedRepositories].join("\n"),
  () => {
    visibleRowsBeforePage = -1;
    observeSentinelAgain();
  },
  { flush: "post" },
);

const githubUpdatedText = computed(() => {
  const at = githubFetchedAt.value;
  if (at === null) return "";
  const age = formatSyncAge(at, clock.value);
  return age === "<1m" ? "just now" : `${age} ago`;
});
const githubFetchedAtTitle = computed(() =>
  githubFetchedAt.value === null ? "" : new Date(githubFetchedAt.value).toLocaleString(),
);

/** The search the Issues tab opens with: the current filters, no text, within the account's repositories. */
async function runDefaultGitHubSearch(forceRefresh = false): Promise<void> {
  if (!githubAccountId.value) return;
  // With nothing set and nothing saved yet, the tab starts at open issues, as GitHub does, in the state filter where
  // the user can see and change it. Saved filters, "All states" included, are kept.
  if (!hasGitHubSearchScope.value && !hasSavedGitHubFilters()) {
    setGitHubSearchState("open");
    // The filter watcher clears the results of the change; the search starts after it.
    await nextTick();
  }
  await runSearch("", false, undefined, forceRefresh);
}

function loadGitHubIssuesOnEnter(): Promise<void> {
  if (issueCreation.value || issueProvider.value !== "github" || text.value.trim()) return Promise.resolve();
  // The host's stored result shows at once (see runSearch), so leaving and re-entering the tab costs no request
  // while the result is fresh.
  return runDefaultGitHubSearch();
}

/** Searches GitHub again. runSearch reports a failure itself, as a toast that is also logged. */
async function refreshGitHubIssues(): Promise<void> {
  if (busy.value || issueCreation.value) return;
  const value = text.value.trim();
  if (value) await runSearch(value, false, undefined, true);
  else await runDefaultGitHubSearch(true);
}

const canLinkGitHubIssue = computed(() =>
  Boolean(
    githubPane &&
    store.getApi()?.linkGitHubIssue &&
    store.getApi()?.unlinkGitHubIssue &&
    githubLinkTargets.value.length,
  ),
);
/** The Link to workspace card, opened from the More menu of the Issues tab. */
const githubLinkOpen = ref(false);
const issueMoreMenu = ref<HTMLDetailsElement | null>(null);
function closeIssueMoreMenu(): void {
  if (issueMoreMenu.value) issueMoreMenu.value.open = false;
}

/** The GitHub inbox of this profile, where quick search can hand an issue over to the Issues tab. */
const githubInboxId = computed(
  () =>
    (store.payload?.appState?.workspaces || []).find(
      (workspace) => workspace.kind === "github" && (workspace.profileId || "default") === profileId.value,
    )?.id || "",
);

async function openSelectedGitHubIssueInInbox(): Promise<void> {
  const issue = selectedGitHubIssue.value;
  const workspaceId = githubInboxId.value;
  if (!issue || !workspaceId) return;
  const copy = JSON.parse(JSON.stringify(issue)) as GitHubIssue;
  closeSearchFromButton();
  await notifications.runWithToast("Could not open the GitHub inbox", () =>
    useGitHubIssuesNavigation().open({ workspaceId, issue: copy }, store.activateWorkspace),
  );
}

/**
 * Shows an issue handed over from quick search: switches to its connection when it is another one, then loads its
 * detail the way a click on a result does.
 */
async function openGitHubIssue(issue: GitHubIssue): Promise<void> {
  if (
    githubAccountId.value !== issue.connectionId &&
    githubConnections.value.some(({ id }) => id === issue.connectionId)
  ) {
    githubAccountId.value = issue.connectionId;
  }
  // A tab that has just mounted restores its connection and filters in watchers, and a change there clears the
  // selected issue; let them run first.
  await nextTick();
  // runSearch reports its own failure; the issue opens either way.
  await enterSearch.catch(() => undefined);
  await loadGitHubIssueDetail(issue);
}

defineExpose({ refresh: refreshGitHubIssues, openIssue: openGitHubIssue });

function jiraInboxId(): string {
  return (
    (store.payload?.appState?.workspaces || []).find(
      (workspace) => workspace.kind === "jira" && (workspace.profileId || "default") === profileId.value,
    )?.id || ""
  );
}

async function ensureJiraInbox(): Promise<string> {
  const existing = jiraInboxId();
  if (existing) return existing;
  if (store.isMobileSession() && store.payload?.meta?.capabilities?.mobileJiraInboxCreation !== true) return "";
  const api = store.getApi() as { ensureJiraWorkspace?: () => Promise<unknown> };
  if (!api.ensureJiraWorkspace) return "";
  const result = (await api.ensureJiraWorkspace()) as { id?: string; workspaceId?: string };
  const workspaceId = result.workspaceId || result.id || "";
  if (!workspaceId) throw new Error("The Jira workspace was not returned by the runtime.");
  return workspaceId;
}

function backToGitHubResults(): void {
  generation++;
  selectedGitHubIssue.value = null;
  busy.value = false;
  error.value = "";
  inputRef.value?.focus();
}

function matchesGitHubIssue(detail: GitHubIssue, issue: GitHubIssue): boolean {
  return (
    detail.connectionId === issue.connectionId &&
    detail.id === issue.id &&
    (!issue.nodeId || detail.nodeId === issue.nodeId) &&
    detail.number === issue.number &&
    detail.repository.toLowerCase() === issue.repository.toLowerCase() &&
    detail.url.toLowerCase() === issue.url.toLowerCase()
  );
}

async function loadMoreGitHubIssueComments(): Promise<void> {
  const issue = selectedGitHubIssue.value;
  const discussion = issue?.discussion;
  if (!issue || !discussion?.nextPage || busy.value || loadingDiscussionIssue.value === issue) return;
  const current = generation;
  loadingDiscussionIssue.value = issue;
  discussionPageNeedsRetry.value = false;
  try {
    const result = await readSelectedGitHubIssue({
      connectionId: issue.connectionId,
      query: `${issue.repository}#${issue.number}`,
      expectedIssueId: issue.id,
      discussionPage: discussion.nextPage,
    });
    if (current !== generation || selectedGitHubIssue.value !== issue) return;
    const detail = result?.issues[0];
    const page = detail?.discussion;
    if (!result?.exact || !detail || !matchesGitHubIssue(detail, issue) || !page) {
      throw new Error("GitHub could not verify the comment page for this issue.");
    }
    if (page.state === "unavailable" || page.total === 0) {
      issue.discussion = page;
      return;
    }
    if (page.state === "partial" && page.nextPage === discussion.nextPage && !page.comments.length) {
      discussionPageNeedsRetry.value = true;
      return;
    }
    const comments = new Map(discussion.comments.map((comment) => [comment.id, comment]));
    for (const comment of page.comments) {
      if (conflictingDiscussionComments.has(comment.id)) continue;
      const previous = comments.get(comment.id);
      if (
        previous &&
        (Date.parse(previous.createdAt) !== Date.parse(comment.createdAt) || previous.url !== comment.url)
      ) {
        conflictingDiscussionComments.add(comment.id);
        comments.delete(comment.id);
      } else {
        comments.set(comment.id, comment);
      }
    }
    issue.discussion = {
      ...page,
      comments: [...comments.values()],
      state:
        page.state === "complete" && !conflictingDiscussionComments.size && comments.size === page.total
          ? "complete"
          : "partial",
    };
  } catch (cause) {
    if (current === generation && selectedGitHubIssue.value === issue) {
      // Keep the comments already shown (and comment posting); only this page needs another try.
      discussionPageNeedsRetry.value = true;
      rlog("warn", "[github-issue] could not load more comments", {
        message: userFacingMessage(cause, "unknown error"),
      });
    }
  } finally {
    if (loadingDiscussionIssue.value === issue) loadingDiscussionIssue.value = null;
  }
}

async function loadMoreGitHubIssueActivity(): Promise<void> {
  const issue = selectedGitHubIssue.value;
  const activity = issue?.activity;
  if (!issue || !activity?.nextPage || busy.value || loadingActivityIssue.value === issue) return;
  const current = generation;
  loadingActivityIssue.value = issue;
  activityPageNeedsRetry.value = false;
  try {
    const result = await readSelectedGitHubIssue({
      connectionId: issue.connectionId,
      query: `${issue.repository}#${issue.number}`,
      expectedIssueId: issue.id,
      activityPage: activity.nextPage,
    });
    if (current !== generation || selectedGitHubIssue.value !== issue) return;
    const detail = result?.issues[0];
    const page = detail?.activity;
    if (!result?.exact || !detail || !matchesGitHubIssue(detail, issue) || !page) {
      throw new Error("GitHub could not verify the activity page for this issue.");
    }
    if (page.state === "unavailable") {
      issue.activity = page;
      return;
    }
    if (page.state === "partial" && page.nextPage === activity.nextPage && !page.events.length) {
      activityPageNeedsRetry.value = true;
      return;
    }
    const events = new Map(activity.events.map((event) => [event.id, event]));
    for (const event of page.events) collectGitHubIssueActivityEvent(events, conflictingIssueActivity, event);
    issue.activity = {
      ...page,
      events: [...events.values()],
      ...(conflictingIssueActivity.size && { state: "partial" as const }),
    };
  } catch (cause) {
    if (current === generation && selectedGitHubIssue.value === issue) {
      activityPageNeedsRetry.value = true;
      rlog("warn", "[github-issue] could not load more activity", {
        message: userFacingMessage(cause, "unknown error"),
      });
    }
  } finally {
    if (loadingActivityIssue.value === issue) loadingActivityIssue.value = null;
  }
}

async function loadMoreGitHubIssueProjects(): Promise<void> {
  const issue = selectedGitHubIssue.value;
  const projects = issue?.projects;
  const next = projects?.nextPage;
  if (!issue || !projects || !next || busy.value || loadingProjectsIssue.value === issue) return;
  const current = generation;
  loadingProjectsIssue.value = issue;
  projectsPageNeedsRetry.value = false;
  try {
    const result = await readSelectedGitHubIssue({
      connectionId: issue.connectionId,
      query: `${issue.repository}#${issue.number}`,
      expectedIssueId: issue.id,
      projectPage: next,
    });
    if (current !== generation || selectedGitHubIssue.value !== issue) return;
    const detail = result?.issues[0];
    const page = detail?.projects;
    if (!result?.exact || !detail || !matchesGitHubIssue(detail, issue) || !page) {
      throw new Error("GitHub could not verify the project page for this issue.");
    }
    if (page.state === "unavailable") {
      issue.projects = page;
      return;
    }
    if (
      page.state === "partial" &&
      !page.entries.length &&
      page.nextPage?.cursor === next.cursor &&
      page.nextPage.number === next.number
    ) {
      projectsPageNeedsRetry.value = true;
      return;
    }
    const entries = new Map(projects.entries.map((project) => [project.url, project]));
    for (const project of page.entries) entries.set(project.url, project);
    issue.projects = { ...page, entries: [...entries.values()] };
  } catch (cause) {
    if (current === generation && selectedGitHubIssue.value === issue) {
      projectsPageNeedsRetry.value = true;
      rlog("warn", "[github-issue] could not load more projects", {
        message: userFacingMessage(cause, "unknown error"),
      });
    }
  } finally {
    if (loadingProjectsIssue.value === issue) loadingProjectsIssue.value = null;
  }
}

async function loadOlderGitHubIssueProjectActivity(): Promise<void> {
  const issue = selectedGitHubIssue.value;
  const activity = issue?.projectActivity;
  const next = activity?.nextPage;
  if (!issue || !activity || !next || busy.value || loadingProjectActivityIssue.value === issue) return;
  const current = generation;
  loadingProjectActivityIssue.value = issue;
  projectActivityPageNeedsRetry.value = false;
  try {
    const result = await readSelectedGitHubIssue({
      connectionId: issue.connectionId,
      query: `${issue.repository}#${issue.number}`,
      expectedIssueId: issue.id,
      projectActivityPage: next,
    });
    if (current !== generation || selectedGitHubIssue.value !== issue) return;
    const detail = result?.issues[0];
    const page = detail?.projectActivity;
    if (!result?.exact || !detail || !matchesGitHubIssue(detail, issue) || !page) {
      throw new Error("GitHub could not verify project activity for this issue.");
    }
    if (page.state === "unavailable") {
      issue.projectActivity = page;
      return;
    }
    if (
      page.state === "partial" &&
      !page.events.length &&
      page.nextPage?.cursor === next.cursor &&
      page.nextPage.number === next.number
    ) {
      projectActivityPageNeedsRetry.value = true;
      return;
    }
    const events = new Map([...page.events, ...activity.events].map((event) => [event.id, event]));
    const incomplete = activity.incomplete || page.incomplete;
    issue.projectActivity = {
      ...page,
      ...(incomplete && { state: "partial", incomplete: true }),
      events: [...events.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)),
    };
  } catch (cause) {
    if (current === generation && selectedGitHubIssue.value === issue) {
      projectActivityPageNeedsRetry.value = true;
      rlog("warn", "[github-issue] could not load older project activity", {
        message: userFacingMessage(cause, "unknown error"),
      });
    }
  } finally {
    if (loadingProjectActivityIssue.value === issue) loadingProjectActivityIssue.value = null;
  }
}

function startGitHubIssueCreation(): void {
  const account = githubConnections.value.find(({ id }) => id === githubAccountId.value);
  if (!account || savingIssueCreation.value) return;
  generation++;
  if (debounceTimer) clearTimeout(debounceTimer);
  busy.value = false;
  error.value = "";
  issueCreationResult.value = null;
  issueCreationNotice.value = "";
  issueCreationNeedsReview.value = false;
  createAttachments.reset();
  createAttachmentsOpen.value = false;
  createdAttachmentTarget.value = null;
  issueCreation.value = {
    account: account.currentUserLogin || account.label || account.id,
    host: URL.parse(account.hostUrl || "https://github.com")?.host || account.hostUrl || "github.com",
    repository:
      githubRepositoryScope.value ||
      gitHubWorkspaceRepo.value ||
      (account.repositoryFilters?.length === 1 ? account.repositoryFilters[0] : ""),
    title: "",
    body: "",
  };
}

function closeGitHubIssueCreation(): void {
  if (!savingIssueCreation.value) issueCreation.value = null;
}

async function submitGitHubIssueCreation(): Promise<void> {
  const draft = issueCreation.value;
  const api = store.getApi();
  if (
    !draft ||
    !api?.createGitHubIssue ||
    savingIssueCreation.value ||
    issueCreationNeedsReview.value ||
    issueCreationResult.value?.state === "created"
  )
    return;
  const repository = draft.repository.trim();
  const title = draft.title.trim();
  if (!/^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i.test(repository) || !title) {
    failIssueCreationNotice("Enter a repository as owner/repo and a title.");
    return;
  }
  const current = generation;
  const connectionId = githubAccountId.value;
  savingIssueCreation.value = true;
  issueCreationNotice.value = "";
  try {
    const result = await api.createGitHubIssue({ connectionId, repository, title, body: draft.body });
    if (current !== generation || issueCreation.value !== draft) {
      reportHiddenGitHubIssueCreation(repository, result);
      return;
    }
    if (
      result.state === "created" &&
      (result.issue.connectionId !== connectionId || result.issue.repository.toLowerCase() !== repository.toLowerCase())
    ) {
      throw new Error("GitHub returned an issue from a different repository.");
    }
    issueCreationResult.value = result;
    issueCreationNeedsReview.value = result.state === "uncertain";
    if (result.state === "created") {
      issueCreationNotice.value = "Issue created.";
    } else {
      // Returned as a result, not thrown: log it here so the failure reaches strideterm.log.
      rlog("warn", "[github-issue] issue was not created", {
        action: "create",
        repository,
        kind: result.state,
      });
      failIssueCreationNotice(
        result.state === "rejected"
          ? result.message
          : "The result could not be verified. Check the repository before creating another issue.",
      );
    }
  } catch (cause) {
    if (current === generation && issueCreation.value === draft) {
      issueCreationNeedsReview.value = true;
      rlog("warn", "[github-issue] issue creation failed", {
        action: "create",
        repository,
        message: userFacingMessage(cause, "unknown error"),
      });
      failIssueCreationNotice(
        readableGitHubFailure(userFacingMessage(cause, "Check GitHub before creating another issue.")),
      );
    } else {
      notifications.showError(
        "Could not create the GitHub issue",
        readableGitHubFailure(userFacingMessage(cause, "Check GitHub before creating another issue.")),
      );
    }
  } finally {
    savingIssueCreation.value = false;
  }
  // The issue exists and its link is on screen; the files follow and report per file (never throws).
  const created = issueCreationResult.value;
  if (created?.state !== "created" || current !== generation) return;
  const uploaded = createAttachments.toSend.value.length ? await uploadCreatedIssueAttachments(created.issue) : true;
  // The result screen stays while files upload or when any failed; otherwise open the issue and confirm with a toast.
  if (!uploaded || current !== generation || issueCreation.value !== draft || issueCreationResult.value !== created) {
    return;
  }
  notifications.pushEphemeralToast({
    title: "Issue created",
    body: `${created.issue.repository}#${created.issue.number}`,
  });
  await viewCreatedGitHubIssue();
}

// The view moved on while the create request was in flight. The outcome still reaches the user: a success as a
// short toast, anything else as an error toast, which is also logged.
function reportHiddenGitHubIssueCreation(repository: string, result: GitHubIssueCreateResult): void {
  if (result.state === "created") {
    notifications.pushEphemeralToast({
      title: "Issue created",
      body: `${result.issue.repository}#${result.issue.number}`,
    });
  } else {
    notifications.showError(
      "Could not create the GitHub issue",
      result.state === "rejected"
        ? result.message
        : `The result could not be verified. Check ${repository} on GitHub before creating another issue.`,
    );
  }
}

async function viewCreatedGitHubIssue(): Promise<void> {
  const result = issueCreationResult.value;
  if (result?.state !== "created") return;
  issueCreation.value = null;
  await loadGitHubIssueDetail(result.issue);
}

function startGitHubIssueEdit(): void {
  const issue = selectedGitHubIssue.value;
  if (issue && canEditGitHubIssue.value && !busy.value && !savingIssueState.value) {
    issueEditDraft.value = gitHubIssueDraft(issue);
    issueStateNotice.value = "";
  }
}

async function saveGitHubIssueEdit(): Promise<void> {
  const edit = gitHubIssueEdits.value;
  const status = gitHubIssueStatusChange.value;
  // The status follows the saved edit, so it is written against the issue's fresh updatedAt. A failed or conflicting
  // edit stays on screen for review and the status is not written. Save is the confirmation of a closing status.
  if (edit && !(await saveGitHubIssueUpdate(edit))) return;
  if (status) await changeSelectedGitHubIssueStatus(status);
}

async function changeSelectedGitHubIssueState(): Promise<void> {
  if (!selectedGitHubIssue.value || !confirmIssueState.value) return;
  await saveGitHubIssueUpdate(
    selectedGitHubIssue.value.state === "open"
      ? { action: "close", reason: issueCloseReason.value }
      : { action: "reopen" },
  );
}

/** The statuses the picker offers: only where the host has them, the viewer may set them and the transport can write. */
const gitHubIssueStatusOptions = computed(() => {
  const issue = selectedGitHubIssue.value;
  if (!issue?.viewerCanSetStatus || !store.getApi()?.setGitHubIssueStatus) return [];
  // "Duplicate" needs the duplicate issue, which the picker cannot name: it stays on GitHub.
  return (issue.statusOptions ?? []).filter((option) => !isGitHubDuplicateStatus(option));
});

const gitHubIssueStatusSelectOptions = computed(() =>
  gitHubIssueStatusOptions.value.map((option) => ({ value: option.id, label: option.name })),
);
const gitHubIssueCurrentStatusId = computed(
  () =>
    gitHubIssueStatusOptions.value.find((option) => option.name === selectedGitHubIssue.value?.status?.name)?.id ?? "",
);

async function chooseGitHubIssueStatusById(id: string): Promise<void> {
  const option = gitHubIssueStatusOptions.value.find((entry) => entry.id === id);
  if (option) await chooseGitHubIssueStatus(option);
}

async function chooseGitHubIssueStatus(option: GitHubIssueStatusOption): Promise<void> {
  closeIssueMoreMenu();
  if (busy.value || savingIssueState.value || option.name === selectedGitHubIssue.value?.status?.name) return;
  issueStateNotice.value = "";
  if (option.closes) {
    confirmIssueStatus.value = option;
    return;
  }
  await changeSelectedGitHubIssueStatus(option);
}

async function changeSelectedGitHubIssueStatus(option: GitHubIssueStatusOption): Promise<void> {
  const issue = selectedGitHubIssue.value;
  const api = store.getApi();
  if (!issue || !api?.setGitHubIssueStatus || busy.value || savingIssueState.value) return;
  const current = generation;
  const label = `${issue.repository}#${issue.number}`;
  const title = `Could not change the status of ${label}`;
  confirmIssueStatus.value = null;
  issueStateNotice.value = "";
  savingIssueState.value = true;
  changingIssueStatus.value = true;
  // Whether this issue is still the one on screen; otherwise the outcome goes to a toast.
  const shownIssue = () => {
    const selected = selectedGitHubIssue.value;
    return current === generation && selected && matchesGitHubIssue(selected, issue) ? selected : null;
  };
  try {
    const result = await api.setGitHubIssueStatus({
      connectionId: issue.connectionId,
      repository: issue.repository,
      number: issue.number,
      issueId: issue.id,
      ...(issue.nodeId && { expectedNodeId: issue.nodeId }),
      expectedUpdatedAt: issue.updatedAt,
      statusId: option.id,
    });
    if (result.state === "uncertain" || result.state === "posted" || !matchesGitHubIssue(result.issue, issue)) {
      throw new GitHubIssueWriteUnverified();
    }
    const selected = shownIssue();
    if (result.state === "confirmed" || result.state === "conflict") {
      const { state, updatedAt, closeReason, closedAt, status } = result.issue;
      if (selected) {
        selectedGitHubIssue.value = { ...selected, state, updatedAt, closeReason, closedAt, status };
        if (state !== issue.state && issue.permissions) issueStateNeedsRefresh.value = true;
      }
      const row = results.value.find((entry) => entry.github && matchesGitHubIssue(entry.github, issue));
      if (row?.github) {
        row.status = state;
        row.updated = updatedAt;
        row.github = { ...row.github, state, updatedAt, status };
      }
    }
    if (result.state === "confirmed") {
      if (selected) {
        issueEditDraft.value = null;
        issueStateNotice.value = `Status changed to ${option.name}.`;
      } else notifications.pushEphemeralToast({ title: `Status changed to ${option.name}`, body: label });
    } else {
      // Returned as a result, not thrown; the error toast also writes it to strideterm.log.
      notifications.showError(
        title,
        result.state === "rejected"
          ? readableGitHubFailure(result.message)
          : "The issue changed on GitHub. Its current state is shown.",
      );
    }
  } catch (cause) {
    notifications.showError(
      title,
      readableGitHubFailure(userFacingMessage(cause, "Refresh the issue to check its current state.")),
    );
    if (shownIssue()) issueStateNeedsRefresh.value = true;
  } finally {
    savingIssueState.value = false;
    changingIssueStatus.value = false;
  }
}

async function postGitHubIssueComment(): Promise<void> {
  const discussion = selectedGitHubIssue.value?.discussion;
  const body = issueCommentDraft.value?.trim();
  if (discussion && discussion.state !== "unavailable" && body) {
    await saveGitHubIssueUpdate({ action: "comment", body, expectedCommentCount: discussion.total });
  }
}

async function saveGitHubIssueUpdate(
  change:
    | IssueEdit
    | Pick<Extract<GitHubIssueUpdate, { action: "close" }>, "action" | "reason">
    | { action: "reopen" }
    | Pick<Extract<GitHubIssueUpdate, { action: "comment" }>, "action" | "body" | "expectedCommentCount">,
): Promise<boolean> {
  const issue = selectedGitHubIssue.value;
  const api = store.getApi();
  if (!issue || !api || busy.value || savingIssueState.value) return false;
  const request = {
    connectionId: issue.connectionId,
    repository: issue.repository,
    number: issue.number,
    issueId: issue.id,
    ...(issue.nodeId && { expectedNodeId: issue.nodeId }),
    expectedUpdatedAt: issue.updatedAt,
    ...change,
  };
  const write =
    request.action === "comment" && mobileGitHubIssueComments.value
      ? () => api.commentGitHubIssue!(request)
      : api.updateGitHubIssue && (() => api.updateGitHubIssue!(request));
  if (!write) return false;
  const current = generation;
  // Whether this issue is still the one on screen; otherwise the outcome goes to a toast.
  const shownIssue = () => {
    const selected = selectedGitHubIssue.value;
    return current === generation && selected && matchesGitHubIssue(selected, issue) ? selected : null;
  };
  confirmIssueState.value = false;
  issueStateNotice.value = "";
  savingIssueState.value = true;
  let saved = false;
  try {
    const result = await write();
    const selected = shownIssue();
    if (!selected) {
      reportHiddenGitHubIssueWrite(issue, change.action, result);
      return false;
    }
    if (result.state === "posted" && change.action === "comment" && selected.discussion) {
      const discussion = selected.discussion;
      const comments = new Map(discussion.comments.map((comment) => [comment.id, comment]));
      comments.set(result.comment.id, result.comment);
      selected.discussion = { ...discussion, total: change.expectedCommentCount + 1, comments: [...comments.values()] };
      postedIssueComment.value = result.comment.url;
      issueCommentDraft.value = null;
      issueStateNotice.value = "Comment posted.";
      issueStateNeedsRefresh.value = true;
      return false;
    }
    if (result.state === "uncertain" || result.state === "posted" || !matchesGitHubIssue(result.issue, issue)) {
      throw new GitHubIssueWriteUnverified();
    }
    const {
      state,
      updatedAt,
      closeReason,
      closedAt,
      title,
      body,
      bodyTruncated,
      labels,
      assignees,
      labelsTruncated,
      assigneesTruncated,
    } = result.issue;
    selectedGitHubIssue.value = {
      ...selected,
      ...(result.issue.permissions && { permissions: result.issue.permissions }),
      state,
      updatedAt,
      closeReason,
      closedAt,
      title,
      ...(change.action === "edit" && { body, bodyTruncated, labels, assignees, labelsTruncated, assigneesTruncated }),
    };
    if (change.action === "edit") {
      const row = results.value.find((entry) => entry.github && matchesGitHubIssue(entry.github, issue));
      if (row?.github) {
        row.summary = title;
        row.updated = updatedAt;
        row.github = { ...row.github, title, updatedAt };
      }
    }
    if (result.state === "confirmed") issueEditDraft.value = null;
    if (state !== issue.state && issue.permissions) issueStateNeedsRefresh.value = true;
    if (result.state === "conflict" && change.action === "edit" && issueEditDraft.value) {
      issueEditDraft.value = { ...gitHubIssueDraft(result.issue, change), statusId: issueEditDraft.value.statusId };
    }
    if (result.state === "conflict") {
      if (change.action === "comment") {
        issueStateNeedsRefresh.value = true;
        failIssueStateNotice("The issue changed on GitHub. Refresh and review the comments before posting.");
        return false;
      }
      failIssueStateNotice(
        change.action === "edit"
          ? "The issue changed on GitHub. Review the current issue and your edits before saving again."
          : "The issue changed on GitHub. Its current state is shown.",
      );
    } else if (result.state === "rejected") {
      // Returned as a result, not thrown: log it here so the failure reaches strideterm.log.
      logGitHubIssueWriteFailure(issue, change.action, "rejected");
      failIssueStateNotice(readableGitHubFailure(result.message));
    } else {
      saved = true;
      issueStateNotice.value =
        change.action === "edit" ? "Issue updated." : state === "closed" ? "Issue closed." : "Issue reopened.";
    }
  } catch (cause) {
    const unverified = cause instanceof GitHubIssueWriteUnverified;
    logGitHubIssueWriteFailure(issue, change.action, unverified ? "uncertain" : "failed", cause);
    const message = gitHubIssueWriteFailureMessage(change.action, cause);
    if (shownIssue()) {
      failIssueStateNotice(message);
      issueStateNeedsRefresh.value = true;
    } else {
      notifications.showError(gitHubIssueWriteFailureTitle(issue, change.action), message);
    }
  } finally {
    savingIssueState.value = false;
  }
  return saved;
}

/** The write result could not be confirmed (a returned result, not a rejected request). */
class GitHubIssueWriteUnverified extends Error {
  constructor() {
    super("The issue update could not be verified. Refresh the issue before trying again.");
  }
}

// A lost response, not an answer from GitHub: the comment may or may not exist.
const TRANSPORT_LOSS =
  /timed out|timeout|network|connection (?:was )?(?:lost|closed|reset)|fetch failed|ECONN|ETIMEDOUT/i;

/**
 * What to tell the user about a failed issue write. "Check GitHub before posting again" is only for the one case
 * where the comment may exist (the outcome is unknown); every other failure says what actually went wrong.
 */
function gitHubIssueWriteFailureMessage(action: GitHubIssueUpdate["action"], cause: unknown): string {
  const text = userFacingMessage(cause, "Refresh the issue to check its current state.");
  const outcomeUnknown =
    cause instanceof GitHubIssueWriteUnverified || (!isGitHubFailureText(text) && TRANSPORT_LOSS.test(text));
  if (action === "comment") {
    return outcomeUnknown
      ? "The comment could not be verified. Check the discussion on GitHub before posting it again."
      : `Comment not posted: ${readableGitHubFailure(text)}`;
  }
  return readableGitHubFailure(text);
}

// Rejected and uncertain results are returned, not thrown, so nothing else logs them. No bodies.
function logGitHubIssueWriteFailure(
  issue: GitHubIssue,
  action: GitHubIssueUpdate["action"],
  kind: "rejected" | "uncertain" | "failed",
  cause?: unknown,
): void {
  rlog("warn", "[github-issue] issue write did not succeed", {
    action,
    repository: issue.repository,
    number: issue.number,
    kind,
    ...(cause !== undefined && { message: userFacingMessage(cause, "unknown error") }),
  });
}

function gitHubIssueWriteFailureTitle(issue: GitHubIssue, action: GitHubIssueUpdate["action"]): string {
  const verb = { comment: "post the comment on", edit: "update", close: "close", reopen: "reopen" }[action];
  return `Could not ${verb} ${issue.repository}#${issue.number}`;
}

// The view moved on while the write was in flight (filters, provider or account changed). The outcome still
// reaches the user: a success as a short toast, anything else as an error toast, which is also logged.
function reportHiddenGitHubIssueWrite(
  issue: GitHubIssue,
  action: GitHubIssueUpdate["action"],
  result: GitHubIssueUpdateResult,
): void {
  const label = `${issue.repository}#${issue.number}`;
  const title = gitHubIssueWriteFailureTitle(issue, action);
  if (result.state === "posted" && action === "comment") {
    notifications.pushEphemeralToast({ title: "Comment posted", body: label });
  } else if (result.state === "confirmed" && action !== "comment" && matchesGitHubIssue(result.issue, issue)) {
    const done = action === "edit" ? "Issue updated" : action === "close" ? "Issue closed" : "Issue reopened";
    notifications.pushEphemeralToast({ title: done, body: label });
  } else if (result.state === "rejected") {
    notifications.showError(title, readableGitHubFailure(result.message));
  } else if (result.state === "conflict") {
    notifications.showError(
      title,
      "The issue changed on GitHub. Refresh it and review your change before trying again.",
    );
  } else {
    notifications.showError(title, "The issue update could not be verified. Refresh the issue before trying again.");
  }
}

/** Starting development clones on this machine: desktop only, and only where the transport offers it. */
const canStartGitHubDevelopment = computed(() =>
  Boolean(store.getApi()?.githubQuickFixCreate && !store.getApi()?.isRemote),
);

function startDevelopmentFromCreatedGitHubIssue(): void {
  const result = issueCreationResult.value;
  if (result?.state !== "created") return;
  issueCreation.value = null;
  store.openGitHubIssueDevelopment(result.issue);
  dismissSearch();
}

function startDevelopmentFromGitHubIssue(issue: GitHubIssue | null | undefined = selectedGitHubIssue.value): void {
  if (!issue) return;
  store.openGitHubIssueDevelopment(issue);
  dismissSearch();
}

async function toggleGitHubWorkspaceLink(): Promise<void> {
  const ref = githubLinkRef.value;
  const workspace = githubLinkWorkspace.value;
  const issue = selectedGitHubIssue.value;
  const api = store.getApi();
  if (!ref || !workspace || !issue || !api?.linkGitHubIssue || !api.unlinkGitHubIssue || githubLinkBusy.value) return;
  const origin = gitHubWorkItemOrigin(issue.url);
  if (!origin) return;
  const current = generation;
  const unlink = linkedGitHubIssue.value;
  githubLinkBusy.value = true;
  githubLinkNotice.value = "";
  try {
    const payload = { workspaceId: workspace.id, ref };
    if (unlink) await api.unlinkGitHubIssue({ ...payload, origin });
    else await api.linkGitHubIssue(payload);
    if (current === generation && githubLinkWorkspaceId.value === workspace.id) {
      githubLinkNotice.value = unlink ? "Issue unlinked." : "Issue linked.";
    }
  } catch (cause) {
    if (current === generation && githubLinkWorkspaceId.value === workspace.id) {
      githubLinkNotice.value = readableGitHubFailure(userFacingMessage(cause, "Could not update the issue link."));
    }
  } finally {
    githubLinkBusy.value = false;
  }
}

async function loadGitHubIssueDetail(issue: GitHubIssue): Promise<void> {
  githubLinkNotice.value = "";
  githubLinkWorkspaceId.value = "";
  const selected = selectedGitHubIssue.value;
  if (!selected || !matchesGitHubIssue(selected, issue)) githubLinkOpen.value = false;
  const unverifiedEdit =
    issueStateNeedsRefresh.value && selected && matchesGitHubIssue(selected, issue) ? gitHubIssueEdits.value : null;
  if (!unverifiedEdit) issueEditDraft.value = null;
  const unverifiedComment =
    issueStateNeedsRefresh.value && selected && matchesGitHubIssue(selected, issue) ? issueCommentDraft.value : null;
  if (!unverifiedComment) issueCommentDraft.value = null;
  postedIssueComment.value = "";
  confirmIssueState.value = false;
  confirmIssueStatus.value = null;
  issueCloseReason.value = "completed";
  issueStateNotice.value = "";
  issueStateNeedsRefresh.value = false;
  const current = ++generation;
  selectedGitHubIssue.value = issue;
  cancelGitHubIssueRead();
  busy.value = true;
  error.value = "";
  try {
    const result = await readSelectedGitHubIssue({
      connectionId: issue.connectionId,
      query: `${issue.repository}#${issue.number}`,
      expectedIssueId: issue.id,
      includeBody: true,
    });
    if (current !== generation || !selectedGitHubIssue.value) return;
    const detail = result?.issues[0];
    if (!detail) throw new Error("This issue is no longer available.");
    if (!result.exact || !matchesGitHubIssue(detail, issue)) {
      throw new Error("GitHub returned details for a different issue. Search again to refresh the results.");
    }
    selectedGitHubIssue.value = detail;
    if (unverifiedComment) {
      issueStateNotice.value = "Review the discussion before posting your draft.";
    }
    if (unverifiedEdit) {
      issueEditDraft.value = gitHubIssueDraft(detail, unverifiedEdit);
      const matchesEdit =
        (!unverifiedEdit.title || unverifiedEdit.title.value === detail.title) &&
        (!unverifiedEdit.body || (!detail.bodyTruncated && unverifiedEdit.body.value === detail.body)) &&
        (!unverifiedEdit.labels ||
          (!detail.labelsTruncated && sameGitHubIssueNames(unverifiedEdit.labels.value, detail.labels))) &&
        (!unverifiedEdit.assignees ||
          (!detail.assigneesTruncated && sameGitHubIssueNames(unverifiedEdit.assignees.value, detail.assignees)));
      if (matchesEdit) issueEditDraft.value = null;
      issueStateNotice.value = matchesEdit
        ? "The current issue matches your edits."
        : "Review your edits against the current issue before saving again.";
    }
  } catch (cause) {
    if (current === generation) {
      error.value = readableGitHubFailure(userFacingMessage(cause, "GitHub could not load the issue."));
      issueStateNeedsRefresh.value = Boolean(unverifiedEdit || unverifiedComment);
    }
  } finally {
    if (current === generation) busy.value = false;
  }
}

async function openIssue(issue: HeaderIssue): Promise<void> {
  if (issue.github) {
    await loadGitHubIssueDetail(issue.github);
    return;
  }
  closePanel();
  try {
    const workspaceId = await ensureJiraInbox();
    if (workspaceId) {
      store.requestJiraIssueOpen(workspaceId, issue.ref);
      await store.activateWorkspace(workspaceId);
      return;
    }
    const route = routes.value.find((item) => item.connectionId === issue.ref.connectionId);
    const url = route ? jiraIssueUrl(route, issue.ref.issueKey) : null;
    const api = store.getApi();
    if (!url || !api?.openExternal) throw new Error("There is no Jira inbox in this profile to open the issue in.");
    await api.openExternal(url);
  } catch (cause) {
    notifications.showError(
      `Could not open ${issue.ref.issueKey}`,
      userFacingMessage(cause, "Could not open the issue."),
    );
  }
}

async function showAllInInbox(): Promise<void> {
  const value = searchedText.value;
  closePanel();
  try {
    const workspaceId = await ensureJiraInbox();
    if (!workspaceId)
      throw new Error("The Jira inbox does not exist in this profile yet. Create it on the desktop first.");
    store.requestJiraSearch(workspaceId, value);
    await store.activateWorkspace(workspaceId);
    await store.activateView(jiraViewTabId(workspaceId, "issues"));
  } catch (cause) {
    notifications.showError("Could not show the Jira results", userFacingMessage(cause, "Could not open Jira."));
  }
}

/** The close button: like Esc, but focus is not sent back to the input, whose focus would reopen the panel. */
function closeSearchFromButton(): void {
  if (savingIssueState.value) return;
  generation++;
  busy.value = false;
  issueCreation.value = null;
  closePanel();
}

function dismissSearch(): void {
  if (savingIssueState.value || gitlabIssuePane.value?.busy) return;
  generation++;
  busy.value = false;
  issueCreation.value = null;
  if (unified.value || isMobile.value) chipRef.value?.focus();
  else inputRef.value?.focus();
  closePanel();
}

const searchSources = ref<InstanceType<typeof SearchSources> | null>(null);
function onKeydown(event: KeyboardEvent): void {
  if (searchSources.value?.cycle(event)) return;
  if (issueCreation.value && event.key !== "Escape") return;
  const footer =
    issueProvider.value === "jira" && (showMine.value || (searchedText.value && !isIssueKey(searchedText.value)))
      ? 1
      : 0;
  const optionCount = visibleRows.value.length + footer;
  if (event.key === "Escape") {
    event.stopPropagation();
    if (issueProvider.value === "gitlab") event.preventDefault();
    if (open.value) dismissSearch();
    else inputRef.value?.blur();
    return;
  }
  if (issueProvider.value === "gitlab") {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      openPanel();
      void nextTick(() => gitlabIssuePane.value?.searchFromHeader());
    }
    return;
  }
  // The result list is hidden behind an open issue detail; selecting from it would replace the issue and its drafts.
  if (selectedGitHubIssue.value) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    if (!open.value || !optionCount) return;
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    activeIndex.value = (activeIndex.value + step + optionCount) % optionCount;
    return;
  }
  if (event.key !== "Enter") return;
  event.preventDefault();
  if (issueProvider.value === "gitea") {
    void giteaSearchRef.value?.searchNow();
    return;
  }
  if (open.value && showMine.value) {
    if (activeIndex.value >= 0 && activeIndex.value < visibleRows.value.length)
      void openIssue(visibleRows.value[activeIndex.value]);
    else if (activeIndex.value === visibleRows.value.length) void openInboxIssues();
    return;
  }
  const value = text.value.trim();
  if (!value && (issueProvider.value !== "github" || !canSearchGitHubWithoutText.value || busy.value)) return;
  const settled = open.value && !busy.value && (value ? value === searchedText.value : searchedWithoutText.value);
  if (settled && activeIndex.value >= 0 && activeIndex.value < visibleRows.value.length) {
    void openIssue(visibleRows.value[activeIndex.value]);
    return;
  }
  if (settled && activeIndex.value === results.value.length && optionCount > results.value.length) {
    void showAllInInbox();
    return;
  }
  void runSearch(value, true);
}

function onWindowChange(): void {
  if (open.value) void nextTick(positionPanel);
}
function onWindowFocus(): void {
  if (!routes.value.length) return;
  nudgeJiraPolling(store.getApi());
  refreshMineInBackground(() => myIssues.refreshIfOld());
}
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
    generation++;
    githubSearchRead?.abort();
    if (debounceTimer) clearTimeout(debounceTimer);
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
      debounceTimer = setTimeout(() => void runSearch("", false), GITHUB_DEBOUNCE_MS);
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
// The search the tab opens with; an issue handed over from quick search waits for it, as a new search drops a
// detail that is still loading.
let enterSearch: Promise<void> = Promise.resolve();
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
  if (githubPane) enterSearch = loadGitHubIssuesOnEnter();
});
// The connection can arrive after the tab opened.
watch(githubAccountId, (id, previous) => {
  if (githubPane && id && !previous) enterSearch = loadGitHubIssuesOnEnter();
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
  moreObserver?.disconnect();
  githubSearchRead?.abort();
  cancelGitHubIssueRead();
  clearInterval(clockTimer);
  window.removeEventListener("resize", onWindowChange);
  window.removeEventListener("focus", onWindowFocus);
  if (debounceTimer) clearTimeout(debounceTimer);
  generation++;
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
