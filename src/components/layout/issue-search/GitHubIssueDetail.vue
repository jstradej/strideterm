<template>
  <article v-if="selectedGitHubIssue" class="jira-header-search__github-issue">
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
        selectedGitHubIssue.assignees?.length || selectedGitHubIssue.labels?.length || selectedGitHubIssue.milestone
      "
      class="jira-header-search__meta"
    >
      <span v-if="selectedGitHubIssue.assignees?.length">
        Assigned to {{ selectedGitHubIssue.assignees.join(", ") }}
      </span>
      <span v-if="selectedGitHubIssue.labels?.length"> Labels: {{ selectedGitHubIssue.labels.join(", ") }} </span>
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
    <div v-if="githubPane && (store.getApi()?.updateGitHubIssue || mobileGitHubIssueComments) && !busy && !error">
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
            <textarea v-model="issueEditDraft.labels" class="input textarea" rows="2" :disabled="savingIssueState" />
          </label>
          <label
            v-if="
              selectedGitHubIssue.permissions?.assign !== false &&
              selectedGitHubIssue.assignees !== undefined &&
              !selectedGitHubIssue.assigneesTruncated
            "
          >
            <span>Assignees (one GitHub username per line)</span>
            <textarea v-model="issueEditDraft.assignees" class="input textarea" rows="2" :disabled="savingIssueState" />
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
      <div v-else-if="confirmIssueStatus && store.getApi()?.updateGitHubIssue" class="jira-header-search__github-card">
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
      <div v-else-if="confirmIssueState && store.getApi()?.updateGitHubIssue" class="jira-header-search__github-card">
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
            :title="selectedGitHubIssue.state === 'open' ? 'Close the issue on GitHub' : 'Reopen the issue on GitHub'"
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
                selectedGitHubIssue.permissions?.[selectedGitHubIssue.state === 'open' ? 'close' : 'reopen'] !== false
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
              {{ savingIssueState ? "Saving…" : selectedGitHubIssue.state === "open" ? "Close issue" : "Reopen issue" }}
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
        (selectedGitHubIssue.projectActivity.events.length || selectedGitHubIssue.projectActivity.state !== 'complete')
      "
      class="disclosure"
    >
      <summary>Project activity</summary>
      <p v-if="selectedGitHubIssue.projectActivity.state === 'unavailable'">Project activity could not be loaded.</p>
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

<script setup lang="ts">
import CustomSelect from "../../common/CustomSelect.vue";
import Spinner from "../../common/Spinner.vue";
import IssueAttachmentStrip from "../../common/IssueAttachmentStrip.vue";
import GitHubAttachmentsCard from "../../common/GitHubAttachmentsCard.vue";
import {
  gitHubIssuePill,
  gitHubIssueCloseReasonLabels,
  gitHubIssueCommentLimit,
  gitHubIssueBodyLimit,
  gitHubIssueEventLabels,
  gitHubIssueProjectEventLabels,
} from "../../../../electron/shared/github-issue.js";
import { formatRelativeAge, formatExactTime, formatRelativeAgeLong } from "../../../app/relative-age.js";
import { useIssueSearchContext } from "./issue-search-context.js";

const {
  selectedGitHubIssue,
  savingIssueState,
  backToGitHubResults,
  githubPane,
  isMobile,
  closeSearchFromButton,
  gitHubIssueStatusOptions,
  issueEditDraft,
  changingIssueStatus,
  gitHubIssueCurrentStatusId,
  gitHubIssueStatusSelectOptions,
  chooseGitHubIssueStatusById,
  clock,
  canStartGitHubDevelopment,
  error,
  busy,
  startDevelopmentFromGitHubIssue,
  githubInboxId,
  openSelectedGitHubIssueInInbox,
  loadGitHubIssueDetail,
  selectedGitHubHost,
  canLinkGitHubIssue,
  githubLinkOpen,
  githubLinkWorkspaceId,
  githubLinkTargets,
  githubLinkBusy,
  githubLinkWorkspace,
  linkedGitHubIssue,
  toggleGitHubWorkspaceLink,
  githubLinkNotice,
  store,
  mobileGitHubIssueComments,
  issueStateNotice,
  issueStateNoticeIsError,
  postedIssueComment,
  issueStateNeedsRefresh,
  issueCommentDraft,
  postGitHubIssueComment,
  selectedGitHubAccount,
  saveGitHubIssueEdit,
  gitHubIssueEdits,
  gitHubIssueStatusChange,
  confirmIssueStatus,
  changeSelectedGitHubIssueStatus,
  confirmIssueState,
  issueCloseReason,
  changeSelectedGitHubIssueState,
  canEditGitHubIssue,
  startGitHubIssueEdit,
  closeIssueMoreMenu,
  detailAttachmentsOpen,
  detailAttachments,
  chooseGitHubIssueStatus,
  detailAttachmentTarget,
  projectsPageNeedsRetry,
  loadingProjectsIssue,
  loadMoreGitHubIssueProjects,
  activityPageNeedsRetry,
  loadingActivityIssue,
  loadMoreGitHubIssueActivity,
  commentsOpen,
  discussionPageNeedsRetry,
  loadingDiscussionIssue,
  loadMoreGitHubIssueComments,
  projectActivityPageNeedsRetry,
  loadingProjectActivityIssue,
  loadOlderGitHubIssueProjectActivity,
  issueMoreMenu,
} = useIssueSearchContext();
</script>

<style scoped src="./jira-header-search.css"></style>

<style scoped>
.jira-header-search__issue-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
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

/* Portrait phones: GitHub result rows give the title its own line, and every
   control fills its row, so rows wrap into even columns instead of ragged
   half-rows; an odd last filter field spans both columns. Landscape keeps the desktop's content-sized toolbar rows. */
@media (max-width: 560px) {
  .jira-header-search__workspace-link .custom-select {
    flex: 1 1 180px;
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
</style>
