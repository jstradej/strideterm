<template>
  <div class="workspace-pane__body workspace-pane__body--git">
    <PaneShell
      v-if="showHeader"
      :title="`Review: ${prTitle}`"
      :status="headerStatus"
      :actions="headerActions"
      @action="onHeaderAction"
    />
    <div v-if="unknownProvider" class="terminal-empty" role="alert" data-testid="review-unknown-provider">
      <p>Unsupported review provider</p>
      <small
        >This review belongs to the provider “{{ String(workspace?.review?.provider) }}”, which this version of
        strIDEterm does not know. Nothing is shown or sent so that no other provider is used by mistake.</small
      >
    </div>
    <PrePrWorkspaceView v-else-if="!detail && isPrePrWorkspace" :workspace-id="workspaceId" />
    <div v-else-if="!detail" class="terminal-empty">
      <p>Review workspace</p>
      <small>{{ prNounShort }} data is loading or not available.</small>
      <button
        type="button"
        class="button"
        style="margin-top: 12px"
        :disabled="busyAction === 'refresh' || gitOperationRunning"
        @click="handleRefresh"
      >
        {{ busyAction === "refresh" ? "Refreshing…" : "Refresh" }}
      </button>
    </div>
    <div
      v-else
      :class="[
        'git-view',
        'review-shell',
        isMobile && menuOpen && 'review-shell--menu-open',
        isMobile && tabsMenuOpen && 'review-shell--tabs-menu-open',
      ]"
    >
      <button
        v-if="isMobile"
        type="button"
        class="review-shell__tabs-trigger"
        :aria-expanded="tabsMenuOpen"
        :aria-label="tabsMenuOpen ? 'Close tabs menu' : 'Open tabs menu'"
        @click="toggleTabsMenu"
      >
        <span class="review-shell__tabs-trigger__label">{{ activeReviewTabInfo.label }}</span>
        <span v-if="activeReviewTabInfo.count != null" class="azure-tab__count">{{ activeReviewTabInfo.count }}</span>
        <span
          class="disclosure-chevron disclosure-chevron--down review-shell__tabs-trigger__caret"
          aria-hidden="true"
        />
      </button>
      <button
        v-if="isMobile"
        type="button"
        class="review-shell__menu-trigger"
        :aria-expanded="menuOpen"
        :aria-label="menuOpen ? 'Close actions menu' : 'Open actions menu'"
        @click="toggleActionsMenu"
      >
        <span class="review-shell__menu-trigger__dot" aria-hidden="true">⋮</span>
        <span>{{ menuOpen ? "Close" : "Actions" }}</span>
      </button>
      <div
        v-if="isMobile && tabsMenuOpen"
        class="review-shell__menu-backdrop"
        aria-hidden="true"
        @click="closeAllMenus"
      ></div>

      <!-- Toolbar -->
      <div class="git-view__toolbar">
        <div class="git-view__summary">
          <span class="workspace-chip"
            ><strong>{{ prNounShort }} {{ prIdPrefix }}{{ pullRequest.id }}</strong></span
          >
          <span class="workspace-chip review-repo-chip" :title="repoChipText">{{ repoChipText }}</span>
          <span class="workspace-chip">{{ detail.role }}</span>
          <button
            v-if="checks.failedCount"
            type="button"
            class="workspace-chip workspace-chip--alert"
            @click="gitUiStore.reviewSwitchTab(workspaceId, 'pipelines')"
          >
            {{ checks.failedCount }} failed checks
          </button>
          <span v-if="checks.pendingCount" class="workspace-chip">{{ checks.pendingCount }} pending checks</span>
          <span v-if="detail.hasAttention" class="workspace-chip workspace-chip--alert">{{
            detail.attentionReason || "attention"
          }}</span>
          <span v-if="pendingSyncCount" class="workspace-chip">{{ pendingSyncCount }} queued drafts</span>
        </div>
        <div class="git-view__actions" style="margin-left: auto">
          <button
            type="button"
            :class="['button', 'button--ghost', busyAction === 'refresh' && 'button--busy']"
            :disabled="!!busyAction || gitOperationRunning"
            :title="`Fetch the latest ${prNounShort} data from ${providerLabel}`"
            @click="handleRefresh"
          >
            {{ busyAction === "refresh" ? "Refreshing…" : "Refresh"
            }}<span v-if="newCommentsCount" class="azure-tab__count" style="margin-left: 4px">{{
              newCommentsCount
            }}</span>
          </button>
          <button
            type="button"
            :class="['button', busyAction === 'pushPublish' && 'button--busy']"
            :disabled="!!busyAction || gitOperationRunning || (!pendingSyncCount && !aheadCount)"
            :title="pushPublishTitle"
            @click="handlePushAndPublish"
          >
            {{
              busyAction === "pushPublish"
                ? pushNeedsForce
                  ? "Force pushing & publishing…"
                  : "Pushing & publishing…"
                : pushPublishLabel
            }}
          </button>
          <button
            type="button"
            :class="['button', 'button--ghost', busyAction === 'publish' && 'button--busy']"
            :disabled="!!busyAction || !pendingSyncCount"
            :title="`Publish queued drafts to ${providerLabel} without pushing`"
            @click="handlePublish"
          >
            {{ busyAction === "publish" ? "Publishing…" : "Publish only" }}
          </button>
          <button
            v-if="gitlabTools"
            type="button"
            :class="['button', 'button--ghost', sendReviewOpen && 'button--active']"
            :aria-expanded="sendReviewOpen"
            :disabled="!!busyAction"
            title="Publish the queued drafts and record your review decision on GitLab in one go"
            @click="sendReviewOpen = !sendReviewOpen"
          >
            Send as review…
          </button>
          <button
            v-if="showGitHubInlineReview && batchInlineDrafts.length"
            type="button"
            class="button button--ghost"
            :disabled="!!busyAction || gitOperationRunning"
            :aria-expanded="batchReviewOpen"
            @click="batchReviewOpen = !batchReviewOpen"
          >
            Submit inline review
          </button>
          <button
            type="button"
            class="button button--ghost"
            :title="`Open this ${prNoun} in the browser`"
            @click="openBrowser"
          >
            Browser
          </button>
        </div>
      </div>

      <form
        v-if="showGitHubInlineReview && batchReviewOpen"
        class="github-inline-review"
        aria-label="GitHub inline review"
        @submit.prevent="submitGitHubInlineReview"
      >
        <fieldset :disabled="!!busyAction || gitOperationRunning" class="github-inline-review__fieldset">
          <legend class="eyebrow">GitHub inline review · Select inline drafts</legend>
          <div class="github-inline-review__drafts">
            <label v-for="entry in batchInlineDrafts" :key="entry.selection.draftId" class="check-label">
              <input v-model="batchSelectedDraftIds" type="checkbox" :value="entry.selection.draftId" />
              <span class="github-inline-review__location">{{ entry.location }}</span>
              <span class="github-inline-review__body">{{ entry.body }}</span>
            </label>
          </div>
          <div class="github-inline-review__fields">
            <label class="github-inline-review__decision">
              <span>Review decision</span>
              <CustomSelect v-model="batchReviewEvent" :options="batchReviewOptions" aria-label="Review decision" />
            </label>
            <label>
              <span>Review summary</span>
              <textarea v-model.trim="batchReviewBody" rows="2" :required="batchReviewEvent === 'REQUEST_CHANGES'" />
            </label>
          </div>
          <div class="github-inline-review__footer">
            <button type="button" class="button button--ghost" @click="batchReviewOpen = false">Cancel</button>
            <button
              type="submit"
              class="button"
              :disabled="!batchSelectedDrafts.length || (batchReviewEvent === 'REQUEST_CHANGES' && !batchReviewBody)"
            >
              Review and confirm
            </button>
          </div>
        </fieldset>
      </form>

      <!-- Refresh outcome (fast-forward, or a reset onto a rewritten PR branch) -->
      <div
        v-if="refreshSyncResult"
        :style="{
          padding: '6px 12px',
          fontSize: '12px',
          background: refreshSyncBlocked ? 'rgba(255, 80, 80, 0.08)' : 'rgba(76, 175, 80, 0.08)',
          borderBottom: '1px solid var(--border)',
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
        }"
      >
        <span :style="{ color: refreshSyncBlocked ? 'var(--danger, #e53935)' : 'var(--success, #4caf50)' }">{{
          refreshSyncResult.message
        }}</span>
        <span
          v-if="refreshSyncResult.baselineWarning"
          data-testid="baseline-warning"
          style="color: var(--warning, #f9a825)"
          >{{ refreshSyncResult.baselineWarning }}</span
        >
        <button
          type="button"
          class="button button--ghost"
          style="font-size: 10px; padding: 1px 8px; margin-left: auto"
          @click="refreshSyncResult = null"
        >
          Dismiss
        </button>
      </div>
      <!-- Toolbar success -->
      <div
        v-if="pushPublishSuccess"
        style="
          padding: 6px 12px;
          font-size: 12px;
          background: rgba(76, 175, 80, 0.08);
          border-bottom: 1px solid var(--border);
          display: flex;
          align-items: center;
          gap: 8px;
        "
      >
        <span style="color: var(--success, #4caf50); font-weight: 600">{{ pushPublishSuccess }}</span>
        <button
          type="button"
          class="button button--ghost"
          style="font-size: 10px; padding: 1px 8px; margin-left: auto"
          @click="pushPublishSuccess = ''"
        >
          Dismiss
        </button>
      </div>
      <!-- Toolbar error -->
      <div
        v-if="toolbarError"
        style="
          padding: 6px 12px;
          font-size: 12px;
          background: rgba(255, 80, 80, 0.08);
          border-bottom: 1px solid var(--border);
          display: flex;
          align-items: center;
          gap: 8px;
        "
      >
        <span class="review-toolbar-error__message">{{ toolbarError }}</span>
        <button
          type="button"
          class="button button--ghost"
          style="font-size: 10px; padding: 1px 8px; margin-left: auto"
          @click="toolbarError = ''"
        >
          Dismiss
        </button>
      </div>

      <!-- Failed sync banner: one line per failed draft, each linking to it. -->
      <div v-if="failedSyncEntries.length" class="review-sync-failed" data-testid="review-sync-failed">
        <div class="review-sync-failed__head">
          <span class="workspace-chip workspace-chip--alert">Sync failed</span>
          <button
            v-if="isMobile"
            type="button"
            class="review-sync-failed__count review-sync-failed__toggle"
            :aria-expanded="syncFailedListOpen"
            @click="syncFailedExpanded = !syncFailedListOpen"
          >
            {{ failedSyncEntries.length }} draft{{ failedSyncEntries.length === 1 ? "" : "s" }} could not be published
            <span
              :class="[
                'disclosure-chevron',
                'disclosure-chevron--down',
                syncFailedListOpen && 'disclosure-chevron--open',
              ]"
              aria-hidden="true"
            />
          </button>
          <span v-else class="review-sync-failed__count">
            {{ failedSyncEntries.length }} draft{{ failedSyncEntries.length === 1 ? "" : "s" }} could not be published
          </span>
          <button
            type="button"
            :class="['button', 'button--ghost', 'button--small', busyAction === 'publish' && 'button--busy']"
            :disabled="!!busyAction"
            :title="`Retry publishing the failed drafts to ${providerLabel}`"
            @click="handlePublish"
          >
            {{ busyAction === "publish" ? "Retrying…" : "Retry" }}
          </button>
        </div>
        <ul v-if="!isMobile || syncFailedListOpen" class="plain-list review-sync-failed__list">
          <li v-for="entry in failedSyncEntries" :key="entry.queueId">
            <component
              :is="entry.commentKey ? 'button' : 'div'"
              :type="entry.commentKey ? 'button' : undefined"
              :class="['review-sync-failed__item', entry.commentKey && 'review-sync-failed__item--link']"
              :title="entry.commentKey ? `Show ${entry.label} in Comments` : undefined"
              @click="entry.commentKey && openFailedDraft(entry.commentKey)"
            >
              <span class="review-sync-failed__link">{{ entry.label }}</span>
              <span class="review-sync-failed__error" :title="entry.lastError">{{
                entry.lastError || "Publishing failed."
              }}</span>
              <span class="review-sync-failed__attempts"
                >{{ entry.attempts }} attempt{{ entry.attempts === 1 ? "" : "s" }}</span
              >
            </component>
          </li>
        </ul>
      </div>

      <div v-if="uncertainDrafts.length" class="review-uncertain-drafts">
        <div class="review-uncertain-drafts__row">
          <span role="status">
            Check GitHub before queueing these drafts again. Their comments may already be on the pull request.
          </span>
          <button type="button" class="button button--ghost" @click="openBrowser">Open on GitHub</button>
        </div>
        <div v-for="draft in uncertainDrafts" :key="draft.queueId" class="review-uncertain-drafts__row">
          <span>{{ draft.preview || "Draft comment" }}</span>
          <span v-if="draft.auditOperationId"
            >Audit operation ID <code>{{ draft.auditOperationId }}</code></span
          >
          <button
            v-if="draft.draftId && draft.updatedAt"
            type="button"
            class="button button--ghost"
            :disabled="!!busyAction"
            @click="requeueUncertainDraft(draft.draftId, draft.updatedAt)"
          >
            Verify and queue again
          </button>
        </div>
      </div>

      <!-- GitLab: Send as review + per-step publish result -->
      <GitLabPublishPanel
        v-if="gitlabTools && (sendReviewOpen || shownPublishOperation)"
        :head-sha="String(pullRequest.headSha || '')"
        :pending-count="pendingSyncCount"
        :capabilities="detail.capabilities || null"
        :approved-by-me="gitlabApprovedByMe"
        :is-own-mr="detail.role === 'author'"
        :operation="shownPublishOperation"
        :recoverable="recoverableReview"
        :show-form="sendReviewOpen"
        :busy="!!busyAction"
        :submit="submitGitLabReview"
        :recover="recoverGitLabReview"
        @close="closePublishPanel"
      />

      <!-- GitLab: a page limit or an unreadable response left the diff or the discussions incomplete. -->
      <p
        v-if="gitlabTools && gitlabPartialNotice"
        class="git-card__hint review-diff-stale-hint"
        role="status"
        data-testid="gitlab-partial-notice"
      >
        {{ gitlabPartialNotice }}
      </p>

      <!-- Sub-tabs -->
      <div class="review-subtabs subtabs">
        <button
          v-for="tab in reviewTabs"
          :key="tab.id"
          type="button"
          :class="[
            'azure-tab',
            'subtabs__tab',
            activeTab === tab.id && 'azure-tab--active subtabs__tab--active',
            tab.alert && 'azure-tab--alert subtabs__tab--alert',
          ]"
          @click="onReviewTabClick(tab.id)"
        >
          {{ tab.label }}<span v-if="tab.count !== null" class="azure-tab__count">{{ tab.count }}</span>
        </button>
      </div>

      <div class="review-content subtabs-panel">
        <!-- Summary panel -->
        <ReviewSummaryTab
          v-if="activeTab === 'summary'"
          :detail="detail"
          :pull-request="pullRequest"
          :reviewers="reviewers"
          :checks="checks"
          :changed-files="changedFiles"
          :pr-key="prKey"
          :provider="reviewProvider!"
          :workspace-id="workspaceId"
          :jira-issue-refs="workspace?.workItems || []"
          :jira-routes="jiraIssueRoutes.routes.value"
          @new-comment="openAzureComment"
        >
          <template v-if="(isGitHub || isGitea) && githubPrActionsAvailable" #provider-actions>
            <div v-if="isGitea && pullRequest.state === 'open'" class="docker-card__actions">
              <button type="button" class="button button--ghost" @click="giteaDecision('COMMENT')">
                Submit review
              </button>
              <button
                v-if="detail.role !== 'author'"
                type="button"
                class="button button--ghost"
                @click="giteaDecision('REQUEST_CHANGES')"
              >
                Request changes
              </button>
              <button type="button" class="button button--ghost" @click="giteaReviewer">Request review</button>
              <button type="button" class="button button--ghost" @click="giteaFollow(detail?.followed !== true)">
                {{ detail?.followed ? "Unsubscribe" : "Subscribe" }}
              </button>
            </div>
            <div
              class="docker-card__actions docker-card__actions--end github-pr-actions"
              :aria-label="`${providerLabel} pull request actions`"
            >
              <button
                type="button"
                class="button button--ghost"
                :disabled="githubPrActionBusy"
                @click="prepareGitHubPrAction()"
              >
                {{ githubPrActions ? "Refresh merge & review options" : "Load merge & review options" }}
              </button>
              <CustomSelect
                v-if="showGitHubMergeMethods"
                v-model="githubMergeMethod"
                :aria-label="`${providerLabel} merge method`"
                :options="githubMergeMethodOptions"
                :disabled="githubPrActionBusy"
              />
              <input
                v-if="githubPrActions?.supportedActions.some(isReviewPrReviewerAction)"
                v-model.trim="githubReviewerLogin"
                type="text"
                :aria-label="githubPrActions?.teamReviewers ? 'GitHub reviewer login or team' : 'GitHub reviewer login'"
                :placeholder="githubPrActions?.teamReviewers ? 'Login or organization/team' : 'Reviewer login'"
                :disabled="githubPrActionBusy"
              />
              <button
                v-for="action in githubPrActions?.supportedActions"
                :key="action"
                type="button"
                class="button button--ghost"
                :disabled="githubPrActionBusy || (isReviewPrReviewerAction(action) && !githubReviewerLogin)"
                title="Prepares the action; you confirm it in the approval card before anything changes on GitHub."
                @click="prepareGitHubPrAction(action)"
              >
                {{ githubPrActionLabels[action] || action }}
              </button>
            </div>
            <p v-if="githubPrActionBusy" class="git-card__hint github-pr-actions__hint" role="status">
              Checking GitHub pull request…
            </p>
            <p v-if="githubPrActions?.mergeReadiness.reason" class="git-card__hint github-pr-actions__hint">
              {{ githubPrActions.mergeReadiness.reason }}
            </p>
            <GitHubFailureCallout v-if="githubPrActionError" :message="githubPrActionError" />
          </template>
        </ReviewSummaryTab>

        <!-- Files panel -->
        <template v-else-if="activeTab === 'files'">
          <div class="review-files-split">
            <Splitpanes :horizontal="isNarrow && isPortrait" class="default-theme review-files-split__panes">
              <Pane :size="32" :min-size="16" :max-size="60">
                <div class="review-files-split__left">
                  <div class="section-head" style="padding: 0 6px">
                    <div>
                      <p class="eyebrow">Changed files</p>
                      <h3>{{ changedFiles.length }} files</h3>
                    </div>
                  </div>
                  <section
                    v-if="checkpointKey && !reviewCommitFilter"
                    class="review-checkpoint"
                    aria-label="Local review progress"
                  >
                    <button
                      v-if="currentCheckpoint"
                      type="button"
                      class="button button--ghost button--small"
                      :title="`Saved only in this app; ${providerLabel} review state is not changed.`"
                      @click="saveReviewCheckpoint"
                    >
                      Mark revision reviewed locally
                    </button>
                    <button
                      v-if="selectedCheckpointFile"
                      type="button"
                      class="button button--ghost button--small"
                      :title="`Saved only in this app; ${providerLabel} review state is not changed.`"
                      @click="saveSelectedCheckpointFile"
                    >
                      Mark selected file reviewed locally
                    </button>
                    <button
                      v-if="checkpointComparison"
                      type="button"
                      class="button button--ghost button--small"
                      :aria-pressed="showCheckpointChanges"
                      @click="showCheckpointChanges = !showCheckpointChanges"
                    >
                      {{ showCheckpointChanges ? "Show all files" : "Changes since my review" }}
                    </button>
                    <button
                      v-if="showCheckpointChanges && checkpointThreadChanges?.size"
                      type="button"
                      class="button button--ghost button--small"
                      @click="openCheckpointThreads"
                    >
                      Open changed threads ({{ checkpointThreadChanges.size }})
                    </button>
                    <p v-if="checkpointMessage" role="status" class="git-card__hint">{{ checkpointMessage }}</p>
                    <p v-if="checkpointComparison && showCheckpointChanges" class="git-card__hint">
                      {{ checkpointComparison.changed.size }} changed · {{ checkpointComparison.removed }} no longer in
                      the diff · {{ checkpointComparison.unverified.size }} unverified
                      <template v-if="checkpointComparison.unreviewed.size">
                        · {{ checkpointComparison.unreviewed.size }} not reviewed
                      </template>
                    </p>
                    <p v-else-if="savedCheckpoint && !currentCheckpoint" class="git-card__hint">
                      {{ checkpointUnavailableMessage }}
                    </p>
                    <p
                      v-if="checkpointComparison && showCheckpointChanges && checkpointHistoryHint"
                      role="status"
                      class="git-card__hint"
                    >
                      {{ checkpointHistoryHint }}
                    </p>
                    <p
                      v-if="
                        checkpointComparison &&
                        showCheckpointChanges &&
                        (detail?.githubThreadsPartial || detail?.threadsPartial)
                      "
                      class="git-card__hint"
                    >
                      The discussion list is incomplete. All files are visible.
                    </p>
                  </section>
                  <p v-if="isGitHub && detail?.githubFileListPartial" class="git-card__hint" role="status">
                    Showing a partial GitHub file list. Open the PR on GitHub to see the rest.
                  </p>
                  <div v-if="visibleReviewTreeFiles.length" class="review-file-tree" style="margin-top: 8px">
                    <GitChangeTree
                      :files="visibleReviewTreeFiles"
                      :selected-path="hostedGitHubFilePath || reviewUi.reviewSelectedFile"
                      selected-scope="review"
                      :context-menu-enabled="false"
                      @select="onSelectFile"
                    />
                  </div>
                  <p v-else class="git-card__hint" style="padding: 6px">
                    {{
                      checkpointComparison && showCheckpointChanges
                        ? "No files need attention."
                        : "No changed files found."
                    }}
                  </p>
                </div>
              </Pane>
              <Pane :size="68" :min-size="40">
                <div class="review-files-split__right">
                  <p
                    v-if="gitlabTools && detail.diffRefsPending"
                    class="git-card__hint review-diff-stale-hint"
                    role="status"
                    data-testid="gitlab-diff-pending"
                  >
                    GitLab is still preparing the diff. Inline comments are available once it is ready.
                  </p>
                  <div v-if="draftToReanchor && !reviewCommitFilter" class="git-card__hint review-move-hint">
                    <p role="status">Choose a file and a line or range on the current diff to move the draft.</p>
                    <button type="button" class="button button--ghost button--small" @click="draftToReanchor = null">
                      Cancel move
                    </button>
                  </div>
                  <template v-if="selectedGitHubFile">
                    <div class="review-diff-toolbar">
                      <div class="review-diff-toolbar__title" :title="selectedGitHubFile.path">
                        <p class="eyebrow review-diff-toolbar__path">GitHub PR diff</p>
                        <h3 class="review-diff-toolbar__name">{{ selectedGitHubFile.path }}</h3>
                        <span
                          v-if="!reviewCommitFilter && selectedGitHubFile.viewerViewedState === 'VIEWED'"
                          class="workspace-chip workspace-chip--local review-viewed-chip"
                        >
                          Viewed
                        </span>
                        <span
                          v-else-if="!reviewCommitFilter && selectedGitHubFile.viewerViewedState === 'DISMISSED'"
                          class="workspace-chip workspace-chip--local review-viewed-chip"
                        >
                          Changed since viewed
                        </span>
                      </div>
                      <button
                        v-if="!reviewCommitFilter && selectedGitHubFile.viewerViewedState"
                        type="button"
                        class="button button--ghost button--small"
                        :disabled="fileViewedBusy"
                        @click="toggleGitHubFileViewed"
                      >
                        {{ selectedGitHubFile.viewerViewedState === "VIEWED" ? "Mark as unviewed" : "Mark as viewed" }}
                      </button>
                      <CustomSelect
                        v-model="reviewCommitFilter"
                        :options="commitFilterOptions"
                        class="review-diff-toolbar__commit-select"
                      />
                    </div>
                    <details
                      v-if="!reviewCommitFilter && selectedGitHubFileThreads.length"
                      class="disclosure review-diff-disclosure git-card__hint"
                    >
                      <summary>Review threads ({{ selectedGitHubFileThreads.length }})</summary>
                      <ul class="plain-list review-diff-list">
                        <li v-for="thread in selectedGitHubFileThreads" :key="thread.id">
                          <button
                            type="button"
                            class="review-diff-list__row review-diff-list__row--link"
                            @click="openGitHubReviewThread(thread.id)"
                          >
                            <span class="review-diff-list__location">{{ thread.location }}</span><span
                              v-if="thread.preview"
                              class="review-diff-list__text"
                            >
                              · {{ thread.preview }}</span
                            >
                          </button>
                        </li>
                      </ul>
                    </details>
                    <details
                      v-if="!reviewCommitFilter && selectedGitHubFileDrafts.length"
                      class="disclosure review-diff-disclosure git-card__hint"
                    >
                      <summary>Local drafts ({{ selectedGitHubFileDrafts.length }})</summary>
                      <ul class="plain-list review-diff-list">
                        <li
                          v-for="draft in selectedGitHubFileDrafts"
                          :key="draft.commentKey"
                          class="review-diff-list__row"
                        >
                          <button
                            v-if="draft.target"
                            type="button"
                            class="review-diff-list__location"
                            @click="openReviewCommentLocation(draft.target)"
                          >
                            {{ draft.location }}
                          </button>
                          <span v-else class="review-diff-list__location review-diff-list__location--stale"
                            >{{ draft.location }}<template v-if="draft.hasLine"> · Needs a new anchor</template></span
                          >
                          <span class="review-diff-list__text">{{ draft.body }}</span>
                          <button
                            v-if="draft.move"
                            type="button"
                            class="button button--ghost button--small"
                            :disabled="inlineCommentBusy || Boolean(draftToReanchor)"
                            @click="draftToReanchor = draft.move"
                          >
                            Move anchor
                          </button>
                        </li>
                      </ul>
                    </details>
                    <GitHubReviewPatch
                      v-if="!reviewCommitFilter"
                      v-model:split="splitGitHubDiff"
                      v-model:hide-whitespace="hideGitHubWhitespace"
                      v-model:wrap="wrapGitHubDiff"
                      :file="selectedGitHubFile"
                      :target="reviewCommentTarget"
                      :move-mode="Boolean(draftToReanchor)"
                      @request-comment="createInlineReviewDraft"
                    />
                  </template>
                  <div v-if="!selectedGitHubFile && reviewUi.reviewFileDiffPreview" class="review-diff-toolbar">
                    <div class="review-diff-toolbar__title" :title="reviewUi.reviewFileDiffPreview.path">
                      <p class="eyebrow review-diff-toolbar__path">{{ diffFileDir || "Diff" }}</p>
                      <h3 class="review-diff-toolbar__name">
                        {{ diffFileName
                        }}<span
                          v-for="badge in selectedFileBadges"
                          :key="badge"
                          class="workspace-chip review-diff-badge"
                          :title="`GitLab marks this file as ${badge}`"
                          >{{ badge }}</span
                        >
                      </h3>
                    </div>
                    <CustomSelect
                      v-model="reviewCommitFilter"
                      :options="commitFilterOptions"
                      class="review-diff-toolbar__commit-select"
                    />
                  </div>
                  <ReviewFileDiffPreview
                    v-if="!selectedGitHubFile || reviewCommitFilter"
                    :diff-preview="reviewUi.reviewFileDiffPreview"
                    :monaco-payload="monacoDiffPayload"
                    :monaco-loading="monacoDiffLoading"
                    :target-line="reviewCommentTarget?.line ?? -1"
                    :target-side="reviewCommentTarget?.side"
                    :target-stale="reviewCommentTarget?.stale"
                    :line-annotations="inlineReviewAnnotations.lines"
                    :file-annotations="inlineReviewAnnotations.fileLevel"
                    :selected-annotation-id="reviewCommentTarget?.annotationId"
                    annotation-actions-enabled
                    :allow-inline-comments="inlineCommentsAllowed"
                    empty-hint="Click on a file in the list to view its diff."
                    @request-comment="createInlineReviewDraft"
                  />
                  <p
                    v-if="gitlabTools && selectedInlineBlockReason && !detail.diffRefsPending"
                    class="git-card__hint review-diff-stale-hint"
                    role="status"
                    data-testid="gitlab-inline-blocked"
                  >
                    {{ selectedInlineBlockReason }}
                  </p>
                  <p
                    v-else-if="gitlabTools && !gitlabRangeSupported"
                    class="git-card__hint"
                    data-testid="gitlab-range-note"
                  >
                    GitLab: a comment on several selected lines is posted on the last line, with the selected range
                    quoted in the text.
                  </p>
                </div>
              </Pane>
            </Splitpanes>
          </div>
        </template>

        <!-- Comments panel -->
        <ReviewCommentsTab
          v-else-if="activeTab === 'comments'"
          v-model:checkpoint-only="showCheckpointThreadChanges"
          :pr-key="prKey"
          :workspace-id="workspaceId"
          :jira-routes="jiraIssueRoutes.routes.value"
          :provider="reviewProvider!"
          :focus-request="scopedReviewCommentFocus"
          :filtered-threads="filteredThreads"
          :github-threads-partial="isGitHub && !!detail?.githubThreadsPartial"
          :github-issue-comments-partial="isGitHub && !!detail?.githubIssueCommentsPartial"
          :github-activity="detail?.githubActivity"
          :github-activity-target="gitHubActivityTarget"
          :github-conversation-url="gitHubConversationUrl"
          :checkpoint-thread-changes="checkpointThreadChanges"
          :filtered-draft-comments="filteredDraftComments"
          :drafts-by-thread="draftsByThread"
          :drafts-by-comment="draftsByComment"
          :thread-index="threadIndex"
          :thread-to-comment-key="threadToCommentKey"
          :thread-fix-status="threadFixStatus"
          :filter="filter"
          :sort="sort"
          :sort-dir="sortDir"
          :search-term="searchTerm"
          :is-filtered="isFiltered"
          :all-drafts="allDrafts"
          :has-clearable="hasClearable"
          :sort-options="sortOptions"
          :total-comment-count="totalCommentCount"
          :timeline="gitlabTools ? detail?.timeline : undefined"
          :sync-queue="syncQueue"
          @open-location="openReviewCommentLocation"
          @move-draft="startGitHubDraftAnchorMove"
          @focus-consumed="consumeReviewCommentFocus"
        />

        <!-- Conflicts panel -->
        <template v-else-if="activeTab === 'conflicts'">
          <!-- No conflicts — simple card -->
          <div v-if="!conflictInfo.hasConflicts" class="review-panel">
            <article class="git-card review-card">
              <div class="section-head">
                <div>
                  <p class="eyebrow">Merge Status</p>
                  <h3>{{ conflictInfo.label }}</h3>
                </div>
                <div class="docker-card__actions">
                  <button
                    type="button"
                    :class="['button', 'button--ghost', busyAction === 'refresh' && 'button--busy']"
                    :disabled="!!busyAction || gitOperationRunning"
                    @click="handleRefresh"
                  >
                    {{ busyAction === "refresh" ? "Refreshing…" : "Refresh" }}
                  </button>
                </div>
              </div>
              <div style="display: flex; align-items: center; gap: 10px; padding: 8px 0">
                <span style="font-size: 1.2em; color: #6edfb6">✓</span>
                <p style="margin: 0">
                  <strong>{{ stripRef(pullRequest.sourceRefName) }}</strong> can be merged without conflicts into
                  <strong>{{ stripRef(pullRequest.targetRefName) }}</strong>.
                </p>
              </div>
            </article>
          </div>

          <!-- Has conflicts — split layout like Files tab -->
          <div v-else class="review-files-split">
            <div class="review-files-split__left">
              <div
                :class="[
                  'review-conflict-banner',
                  conflictInfo.resolvedHere ? 'review-conflict-banner--ok' : 'review-conflict-banner--danger',
                ]"
                style="margin: 0 0 8px"
              >
                <span class="review-conflict-banner__icon">{{ conflictInfo.resolvedHere ? "✓" : "✗" }}</span>
                <div>
                  <strong>{{ conflictInfo.label }}</strong>
                  <p class="review-conflict-banner__hint">
                    <code>{{ stripRef(pullRequest.sourceRefName) }}</code> &rarr;
                    <code>{{ stripRef(pullRequest.targetRefName) }}</code>
                  </p>
                  <p v-if="conflictInfo.localNote" class="review-conflict-banner__hint" data-testid="local-merge-note">
                    {{ conflictInfo.localNote }}
                  </p>
                </div>
              </div>
              <div class="section-head" style="padding: 0 6px">
                <div>
                  <p class="eyebrow">{{ conflictInfo.filesSource }}</p>
                  <h3>{{ conflictTreeFiles.length }} {{ conflictTreeFiles.length === 1 ? "file" : "files" }}</h3>
                </div>
              </div>
              <div v-if="conflictTreeFiles.length" class="review-file-tree" style="margin-top: 6px">
                <ReviewFileTree
                  :files="conflictTreeFiles"
                  :selected-file="reviewUi.reviewSelectedFile"
                  @select-file="onSelectFile"
                />
              </div>
              <p v-else class="git-card__hint" style="padding: 0 6px">
                {{ providerLabel }} does not say which files conflict, and this checkout could not tell either.
              </p>
            </div>
            <div class="review-files-split__right">
              <div v-if="reviewUi.reviewFileDiffPreview" class="section-head" style="padding: 0 6px">
                <div>
                  <p class="eyebrow">Diff preview</p>
                  <h3>{{ reviewUi.reviewFileDiffPreview.path }}</h3>
                </div>
              </div>
              <ReviewFileDiffPreview
                :diff-preview="reviewUi.reviewFileDiffPreview"
                :monaco-payload="monacoDiffPayload"
                :monaco-loading="monacoDiffLoading"
                empty-hint="Click a file to see its diff. Resolve conflicts in your local worktree."
              />
            </div>
          </div>
        </template>

        <!-- Pipelines panel -->
        <ReviewPipelinesTab
          v-else-if="activeTab === 'pipelines'"
          :key="githubReviewScope"
          :checks="checks"
          :refreshing="refreshingChecks"
          :pr-key="prKey"
          :provider="reviewProvider!"
          :workspace-id="workspaceId"
          :project-label="String(detail.repository?.fullName || '')"
          v-bind="githubChecksExpectations"
          :expected-github-connection-id="githubReviewAccount?.id"
          :expected-github-connection-revision="githubReviewAccount?.connectionScopeRevision"
          @refresh="handleRefreshChecks"
          @prepare-fix-context="previewGitHubCheckContext"
        />

        <GiteaActionsPanel
          v-else-if="activeTab === 'gitea-actions' && detail?.repository?.fullName"
          :connection-id="String(detail.connectionId || '')"
          :repository="detail.repository.fullName"
          :head-sha="pullRequest.headSha"
        />

        <!-- Agent panel -->
        <ReviewAgentTab
          v-else-if="activeTab === 'agent'"
          :pr-key="prKey"
          :workspace-id="workspaceId"
          :pull-request="pullRequest"
          :agent-prompts="agentPrompts"
          :mcp-command-line="mcpCommandLine"
          :review-ui="reviewUi"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import GiteaActionsPanel from "./gitea/GiteaActionsPanel.vue";

import { computed, ref, inject, watch, nextTick } from "vue";
import { Splitpanes, Pane } from "splitpanes";
import "splitpanes/dist/splitpanes.css";
import { apiKey } from "../../types/keys.js";
import { useAppStore } from "../../stores/app.js";
import { useGitUiStore } from "../../stores/git-ui.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useMobileShellMenus } from "../../composables/useMobileShellMenus.js";
import { useIsNarrow } from "../../composables/useIsNarrow.js";
import { useMonacoDiffLoader } from "../../composables/useMonacoDiffLoader.js";
import { useReviewComments } from "../../composables/useReviewComments.js";

import PaneShell from "../layout/PaneShell.vue";
import GitHubFailureCallout from "../common/GitHubFailureCallout.vue";

import { isReviewPrReviewerAction } from "../../../electron/shared/review-pr-actions.js";
import ReviewSummaryTab from "./azure/ReviewSummaryTab.vue";
import ReviewCommentsTab from "./azure/ReviewCommentsTab.vue";
import ReviewAgentTab from "./azure/ReviewAgentTab.vue";

import ReviewPipelinesTab from "./shared/ReviewPipelinesTab.vue";
import ReviewFileTree from "./azure/ReviewFileTree.vue";
import GitHubReviewPatch from "./azure/GitHubReviewPatch.vue";
import ReviewFileDiffPreview from "./azure/ReviewFileDiffPreview.vue";
import GitChangeTree from "./git/GitChangeTree.vue";
import PrePrWorkspaceView from "./azure/PrePrWorkspaceView.vue";
import { hasAcknowledgeableChange } from "./prRowFormat.js";
import CustomSelect from "../common/CustomSelect.vue";
import type { LocalMergeCheck } from "../../../electron/shared/review-merge-check.js";

import { useJiraIssueLinkRoutes } from "../../composables/useJiraIssueLinkRoutes.js";
import GitLabPublishPanel from "./azure/GitLabPublishPanel.vue";

import { reviewProviderInfo, type ReviewProviderId } from "../../../electron/shared/review-providers.js";
import { gitlabFileBadges, gitlabFileFlags } from "./azure/gitlabReview.js";
import { useGitHubReviewContext } from "./azure/useGitHubReviewContext.js";
import { useReviewCheckpoint } from "./azure/useReviewCheckpoint.js";
import { useInlineReviewDrafts } from "./azure/useInlineReviewDrafts.js";
import { useReviewPublish } from "./azure/useReviewPublish.js";
import { useGitHubReviewFiles } from "./azure/useGitHubReviewFiles.js";
import { type ReviewBridgeDraft } from "./azure/review-pane-shapes.js";

const props = withDefaults(defineProps<{ workspaceId: string; showHeader?: boolean }>(), { showHeader: false });

const appStore = useAppStore();
const gitUiStore = useGitUiStore();
const notifications = useNotificationStore();
const inlineCommentBusy = ref(false);
const { isNarrow, isPortrait } = useIsNarrow();
const {
  isMobile,
  menuOpen,
  tabsMenuOpen,
  toggleActionsMenu,
  toggleTabsMenu,
  closeAllMenus,
  onTabClick: onReviewTabClick,
} = useMobileShellMenus({
  onSelectTab: (id) => gitUiStore.reviewSwitchTab(props.workspaceId, id),
});

// Data selectors
const workspace = computed(() =>
  (appStore.payload?.appState?.workspaces || []).find((ws) => ws.id === props.workspaceId),
);
const jiraIssueRoutes = useJiraIssueLinkRoutes(
  appStore.getApi(),
  computed(() => String(workspace.value?.profileId || "default")),
);
const prKey = computed(() => workspace.value?.review?.prKey || "");
// The review's provider comes from the registry. An unknown provider is an error state, never Azure: a provider
// added to the registry but not handled here must not silently render (or act on) another provider's data.
const providerInfo = computed(() => reviewProviderInfo(workspace.value?.review?.provider));

const {
  reviewProvider,
  unknownProvider,
  providerLabel,
  prNoun,
  prNounShort,
  prIdPrefix,
  isGitHub,
  isGitLab,
  isGitea,
  githubReviewAccount,
  gitlabReviewConnection,
  githubReviewScope,
  githubPrActionsAvailable,
  githubPrActions,
  githubPrActionBusy,
  githubPrActionError,
  githubMergeMethod,
  githubReviewerLogin,
  githubMergeMethodOptions,
  showGitHubMergeMethods,
  githubPrActionLabels,
  prepareGitHubPrAction,
  gitHubActivityTarget,
  gitHubConversationUrl,
  pullRequest,
  reviewBridge,
  reviewUi,
  scopedReviewCommentFocus,
  consumeReviewCommentFocus,
  checks,
  refreshingChecks,
  providerActions,
  previewGitHubCheckContext,
  handleRefreshChecks,
  reviewers,
  changedFiles,
  paneShape,
  gitlabTools,
  detail,
  syncFailedExpanded,
  syncFailedListOpen,
  pullRequestRaw,
} = useGitHubReviewContext({
  props,
  appStore,
  gitUiStore,
  notifications,
  workspace,
  prKey,
  providerInfo,
  isPortrait,
});
const reviewTreeFiles = computed(() =>
  changedFiles.value.map((file: Record<string, unknown>) => {
    const changeType = String(file.changeType || file.status || "edit").toLowerCase();
    const code = ["add", "added", "create", "created"].includes(changeType)
      ? "A"
      : ["delete", "deleted", "remove", "removed"].includes(changeType)
        ? "D"
        : "M";
    const path = String(file.path || "").replace(/^\/+/, "");
    // GitLab says which diffs it does not show (collapsed / too large) or treats as generated: tell it in the tree.
    const badges = gitlabTools.value ? gitlabFileBadges(gitlabFileFlags(detail.value, path)) : [];
    const noun = prNoun.value;
    return {
      ...file,
      path,
      badges,
      scope: "review",
      status: code === "A" ? "staged" : "modified",
      statusTitle: `${
        code === "A" ? `Added in ${noun}` : code === "D" ? `Deleted in ${noun}` : `Modified in ${noun}`
      }${badges.length ? ` (${badges.join(", ")})` : ""}`,
      codeColor: code === "D" ? "var(--danger, #e26b6b)" : "",
      code,
    };
  }),
);
// agentPrompts are NOT in the slim core (Phase 2) — on remote they arrive with
// the review-bridge detail resource; on desktop from the full payload. The store
// accessor reads whichever applies for this transport.
const agentPrompts = computed(() => appStore.reviewAgentPrompts(prKey.value));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const gitSnapshot = computed(() => appStore.getGitSnapshot(props.workspaceId) as Record<string, any> | null);
const aheadCount = computed(() => gitSnapshot.value?.aheadCount || 0);
const behindCount = computed(() => gitSnapshot.value?.behindCount || 0);
// Ahead AND behind the source branch: the history was rewritten (a rebase), so
// only a force push can land it. The runtime still leases the exact server
// commit and asks first if the server has commits that were never integrated.
const pushNeedsForce = computed(() => aheadCount.value > 0 && behindCount.value > 0);

// --- Pre-PR (new branch) state ---
const isPrePrWorkspace = computed(() => !workspace.value?.review?.prKey && !!providerInfo.value);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const api = inject<any>(apiKey);

function openExternal(url: string) {
  if (api?.openExternal) api.openExternal(url);
  else window.open(url, "_blank");
}

const pushPublishLabel = computed(() => {
  const parts = [];
  const push = pushNeedsForce.value ? "Force push" : "Push";
  if (aheadCount.value > 0) parts.push(`${push} (${aheadCount.value})`);
  else parts.push(push);
  if (pendingSyncCount.value > 0) parts.push(`publish (${pendingSyncCount.value})`);
  else parts.push("publish");
  return parts.join(" & ");
});

const pushPublishTitle = computed(() => {
  const commits = `${aheadCount.value} commit${aheadCount.value !== 1 ? "s" : ""}`;
  const comments = `${pendingSyncCount.value} comment${pendingSyncCount.value !== 1 ? "s" : ""}`;
  if (!pushNeedsForce.value) return `Push ${commits} and publish ${comments}`;
  return (
    `This checkout and the ${prNounShort.value} source branch have diverged (${aheadCount.value} ahead, ${behindCount.value} behind) — ` +
    `the history was rewritten, e.g. by a rebase. Force push ${commits} with a lease on the exact commit on the server, ` +
    `replacing the ${behindCount.value} old commit${behindCount.value !== 1 ? "s" : ""} there, then publish ${comments}. ` +
    "If the server has commits this checkout never integrated, you are asked first."
  );
});

// PR info
const prTitle = computed(() => pullRequest.value.title || `#${pullRequest.value.id || "?"}`);
const activeTab = computed(() => reviewUi.value.activeReviewTab || "summary");

// Sync state
const syncQueue = computed(() => reviewBridge.value.syncQueue || []);
const pendingSyncCount = computed(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  () => syncQueue.value.filter((item: any) => item.status === "pending" || item.status === "failed").length,
);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const failedSyncItems = computed(() => syncQueue.value.filter((item: any) => item.status === "failed"));
const failedSyncEntries = computed(() => {
  const comments = (reviewBridge.value.comments || []) as Array<{
    commentKey: string;
    commentKind?: string;
    displayIndex?: number;
    payload?: { filePath?: string; lineNumber?: number | null };
  }>;
  return (
    failedSyncItems.value as Array<{ queueId: string; commentKey?: string; attempts?: number; lastError?: string }>
  ).map((entry) => {
    const comment = comments.find((item) => item.commentKey === entry.commentKey);
    const filePath = comment?.payload?.filePath;
    const line = comment?.payload?.lineNumber;
    const location = filePath
      ? `${filePath}${line != null ? `:${line}` : ""}`
      : comment && comment.commentKind !== "draft" && comment.commentKind !== "local-comment"
        ? "Reply"
        : "PR comment";
    return {
      queueId: entry.queueId,
      commentKey: comment ? entry.commentKey : "",
      label: comment?.displayIndex ? `#${comment.displayIndex} · ${location}` : location,
      attempts: Number(entry.attempts || 0),
      lastError: entry.lastError || "",
    };
  });
});

// The banner links to the failed draft in Comments. A filter or search that
// would hide it is cleared, so the link always lands on the draft.
async function openFailedDraft(commentKey: string) {
  gitUiStore.reviewSetCommentFilter(props.workspaceId, "all");
  gitUiStore.reviewSetCommentSearch(props.workspaceId, "");
  gitUiStore.reviewSwitchTab(props.workspaceId, "comments");
  await nextTick();
  const card = Array.from(document.querySelectorAll<HTMLElement>("[data-draft-comment-key]")).find(
    (element) => element.dataset.draftCommentKey === commentKey,
  );
  card?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  card?.focus?.({ preventScroll: true });
}

const uncertainDrafts = computed(() => {
  const drafts = (reviewBridge.value.drafts || []) as ReviewBridgeDraft[];
  return (
    syncQueue.value as Array<{
      queueId: string;
      status: string;
      updatedAt?: string;
      payload?: { draftId?: string; auditOperationId?: string };
    }>
  )
    .filter((entry) => entry.status === "needs-verification")
    .map((entry) => {
      const draftId = entry.payload?.draftId;
      return {
        queueId: entry.queueId,
        updatedAt: entry.updatedAt,
        draftId,
        auditOperationId: entry.payload?.auditOperationId,
        preview: drafts.find((draft) => draft.draftId === draftId)?.body?.slice(0, 100),
      };
    });
});

async function requeueUncertainDraft(draftId: string, updatedAt: string) {
  if (busyAction.value) return;
  busyAction.value = "queue-uncertain";
  try {
    await notifications.runWithToast("Queue draft failed", () =>
      appStore.queueReviewBridgeDraft(prKey.value, draftId, undefined, updatedAt),
    );
  } finally {
    busyAction.value = "";
  }
}

const newCommentsCount = computed(() => detail.value?.newCommentsCount || 0);

// Comments (extracted to composable)
const {
  allThreads,
  draftComments,
  filteredThreads,
  filteredDraftComments,
  draftsByThread,
  draftsByComment,
  threadIndex,
  threadToCommentKey,
  threadFixStatus,
  filter,
  sort,
  sortDir,
  searchTerm,
  isFiltered,
  totalCommentCount,
  activeCommentCount,
  allDrafts,
  hasClearable,
  sortOptions,
} = useReviewComments(detail, reviewBridge, reviewUi, pullRequest);

// --- Monaco diff state for the review Files tab ---
// We mirror GitChangesTab/GitHistoryTab: load raw left/right content via
// fileGitDiff/fileCommitDiff and feed it to MonacoDiffPanel for word-level
// diff, side-by-side view, change navigation (shared seq-guard + error
// envelope via useMonacoDiffLoader.ts). The unified-text DiffViewer fallback
// is kept around as a safety net for environments where Monaco fails to load.
const diffLoader = useMonacoDiffLoader((filePath: string) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = workspace.value as any;
  const rootPath = w?.cwd || (w?.gitRoots?.[0] ?? "");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const api = appStore.getApi() as any;
  if (reviewDiffMode.value === "commit") {
    return api.fileCommitDiff({ rootPath, relativePath: filePath, hash: reviewCommitFilter.value });
  }
  const baseRef = String(gitlabDiffRefs.value?.baseSha || pullRequest.value.targetCommitId || "");
  const targetRef = String(gitlabDiffRefs.value?.headSha || pullRequest.value.sourceCommitId || "");
  const file = gitlabTools.value ? gitlabFileFlags(detail.value, filePath) : null;
  return api.fileGitDiff({
    rootPath,
    relativePath: file?.newPath || filePath,
    source: "range",
    baseRef,
    targetRef,
    ...(file?.oldPath && file.oldPath !== file.newPath && { basePath: file.oldPath }),
  });
});
const monacoDiffPayload = diffLoader.payload;
const monacoDiffLoading = diffLoader.loading;
const reviewCommentTarget = ref<{
  line: number | null;
  side: "old" | "new";
  stale: boolean;
  annotationId: string;
} | null>(null);

// When set, we render the per-commit diff for the selected commit instead of
// the rolled-up branch diff. The user requested both views (final state +
// per-commit) on item 6.1.
const reviewCommitFilter = ref<string>("");

const draftToReanchor = ref<{ prKey: string; commentKey: string; draftId: string; draftUpdatedAt: string } | null>(
  null,
);

const {
  checkpointKey,
  savedCheckpoint,
  showCheckpointChanges,
  showCheckpointThreadChanges,
  checkpointMessage,
  openCheckpointThreads,
  currentCheckpoint,
  selectedCheckpointFile,
  saveSelectedCheckpointFile,
  checkpointHistoryHint,
  checkpointThreadChanges,
  checkpointComparison,
  checkpointUnavailableMessage,
  visibleReviewTreeFiles,
  saveReviewCheckpoint,
  latestReviewBridgeDraft,
} = useReviewCheckpoint({
  appStore,
  onReviewTabClick,
  workspace,
  prKey,
  isGitHub,
  isGitLab,
  isGitea,
  gitlabReviewConnection,
  detail,
  reviewBridge,
  reviewUi,
  reviewTreeFiles,
  allThreads,
  draftsByThread,
  allDrafts,
  reviewCommitFilter,
});

const {
  inlineReviewAnnotations,
  gitlabRangeSupported,
  gitlabDiffRefs,
  selectedReviewPath,
  selectedInlineBlockReason,
  selectedFileBadges,
  gitlabPartialNotice,
  inlineCommentsAllowed,
  repoChipText,
  createInlineReviewDraft,
} = useInlineReviewDrafts({
  appStore,
  notifications,
  inlineCommentBusy,
  prKey,
  isGitHub,
  paneShape,
  gitlabTools,
  detail,
  reviewUi,
  allThreads,
  draftComments,
  draftsByThread,
  draftsByComment,
  threadIndex,
  threadToCommentKey,
  latestReviewBridgeDraft,
  monacoDiffPayload,
  monacoDiffLoading,
  reviewCommitFilter,
  selectedGitHubFile: computed(() => selectedGitHubFile.value),
  draftToReanchor,
  moveGitHubDraftAnchor: (...args) => moveGitHubDraftAnchor(...args),
});

// Conflict info. The provider's merge status describes the PR as it is on the
// SERVER; `localMergeCheck` (git merge-tree, runtime-side) describes this
// checkout, which after a local rebase is not pushed yet. Only the files that
// actually conflict are listed — never the PR's whole change list.
const conflictInfo = computed(() => {
  const providerName = providerLabel.value;
  const pr = pullRequestRaw.value;
  const merge = paneShape.value?.serverMerge(pr, detail.value) ?? {
    status: "",
    conflicts: false,
    blocked: false,
    readiness: null,
  };
  const { status, conflicts: serverConflicts, blocked: serverBlocked } = merge;
  const headField = providerInfo.value?.headShaField;
  const serverHead = String((headField ? pr[headField] : "") || "");
  const listed: string[] = Array.isArray(detail.value?.serverConflicts)
    ? detail.value.serverConflicts.map((file: { path: string }) => file.path)
    : [];
  const local = (detail.value?.localMergeCheck || null) as LocalMergeCheck | null;
  const localPaths = local?.state === "conflicts" ? local.paths : [];
  const unpushed = !!local?.headSha && !!serverHead && local.headSha !== serverHead;
  const resolvedHere = serverConflicts && local?.state === "clean" && unpushed;
  const hasConflicts = serverConflicts || serverBlocked || localPaths.length > 0;
  const files = serverConflicts ? (listed.length ? listed : localPaths) : localPaths;
  const filesSource =
    serverConflicts && listed.length ? `Conflicting files (${providerName})` : "Conflicting files (this checkout)";
  const plural = (n: number) => `${n} file${n !== 1 ? "s" : ""}`;
  const short = (sha: string) => sha.slice(0, 7);

  let label: string;
  if (resolvedHere) label = `Resolved in this checkout — push to update the ${prNoun.value}`;
  else if (serverConflicts) label = files.length ? `Conflicts in ${plural(files.length)}` : "Conflicts detected";
  else if (serverBlocked) label = `Merge blocked: ${status}`;
  else if (localPaths.length)
    label = `This checkout conflicts with ${local!.targetRef} in ${plural(localPaths.length)}`;
  else if (merge.readiness !== null) label = merge.readiness ? merge.readiness : "No conflicts reported";
  else if (status === "succeeded" || status === "clean") label = "No conflicts";
  else label = `Status: ${status || "unknown"}`;

  let localNote = "";
  if (local && hasConflicts) {
    if (resolvedHere)
      localNote = `This checkout (${short(local.headSha)}) merges cleanly into ${local.targetRef}; ${providerName} still checks ${short(serverHead)}, the commit on the server.`;
    else if (local.state === "unknown")
      localNote = `This checkout could not be checked against ${local.targetRef} (needs git 2.38+ and a fetched target).`;
    else if (serverConflicts && local.state === "clean")
      localNote = `This checkout merges cleanly into ${local.targetRef} as last fetched — the target has probably moved since. Refresh, then rebase onto it.`;
    else if (serverConflicts && local.state === "conflicts")
      localNote = `This checkout (${short(local.headSha)}) conflicts with ${local.targetRef} too — rebase onto the target and resolve them.`;
    else if (!serverConflicts && localPaths.length)
      localNote = `${providerName} reports no conflicts for the commit on the server${serverHead ? ` (${short(serverHead)})` : ""}.`;
  }
  return { hasConflicts, resolvedHere, label, localNote, files, filesSource };
});
const conflictTreeFiles = computed(() => {
  const byPath = new Map(reviewTreeFiles.value.map((file: { path: string }) => [file.path, file]));
  return conflictInfo.value.files.map(
    (path) =>
      byPath.get(path) || {
        path,
        changeType: "edit",
        scope: "review",
        status: "modified",
        statusTitle: "Conflicting",
        codeColor: "",
        code: "M",
      },
  );
});

// Tabs
// What each provider calls the tab of its CI results.
const checksTabLabels: Record<ReviewProviderId, string> = {
  "azure-devops": "Pipelines",
  github: "Checks",
  gitlab: "Pipelines",
  gitea: "Checks",
};
// The revision the GitHub checks tab pins its detail reads to; the other providers pin nothing.
const githubChecksExpectations = computed(() => {
  if (!isGitHub.value) return {};
  const pr = pullRequest.value;
  return {
    expectedHeadSha: pr.headSha || pr.sourceCommitId,
    expectedBaseSha: pr.targetCommitId,
    expectedGithubPullRequestNodeId: pr.nodeId,
    expectedGithubPullRequestRestId: pr.restId,
  };
});
const reviewTabs = computed(() => [
  { id: "summary", label: "Summary", count: null, alert: false },
  { id: "files", label: "Files", count: changedFiles.value.length, alert: false },
  { id: "comments", label: "Comments", count: activeCommentCount.value || null, alert: false },
  {
    id: "conflicts",
    label: "Conflicts",
    count:
      !conflictInfo.value.hasConflicts || conflictInfo.value.resolvedHere ? 0 : conflictTreeFiles.value.length || null,
    alert: conflictInfo.value.hasConflicts && !conflictInfo.value.resolvedHere,
  },
  {
    id: "pipelines",
    label: reviewProvider.value ? checksTabLabels[reviewProvider.value] : "Pipelines",
    count: (checks.value.failedCount || 0) + (checks.value.pendingCount || 0) || null,
    alert: (checks.value.failedCount || 0) > 0,
  },
  ...(isGitea.value ? [{ id: "gitea-actions", label: "Actions", count: null, alert: false }] : []),
  { id: "agent", label: "Agent", count: null, alert: false },
]);

const activeReviewTabInfo = computed(
  () => reviewTabs.value.find((t) => t.id === activeTab.value) || reviewTabs.value[0],
);

// MCP info for agent tab
const mcpCommandLine = computed(() => {
  const spec = reviewBridge.value.mcpServerSpec || {};
  const cmd = spec.command || "strideterm";
  const args = (spec.args || []).join(" ");
  const env = Object.entries(spec.env || {})
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  return [env, cmd, args].filter(Boolean).join(" ");
});

// Header
const headerStatus = computed(() => prTitle.value);
const headerActions = computed(() => [
  {
    className: "workspace-pane__icon-btn",
    action: `refresh-${providerInfo.value?.workspaceKind}`,
    title: "Refresh",
    label: "↻",
  },
]);

async function onHeaderAction(action: { action: string }) {
  // Same single Refresh action as the toolbar button (full sync, not just
  // metadata) — the header's "↻" is just another entry point to it.
  if (action.action.startsWith("refresh-")) await handleRefresh();
}

// Auto-refresh when the Review pane becomes the active view.
//
// In-flight guard: a remote refresh hits Azure DevOps / GitHub and can take
// many seconds (a slow poll through a tunnel even times out at the gateway).
// activeViewId can fire repeatedly — e.g. while the view briefly churns — and
// without this guard each fire stacked another refresh, piling up requests
// that all eventually 524'd. Skip if one is already running.
//
// Interval: in a split, every click between this pane and its neighbour makes
// it the active view again, and each of those ran a full provider sync — wasted
// work that polling already covers. The pane refreshes when it is shown and then
// at most once per interval; in between, a PR flagged for attention is still
// marked seen, which is what looking at it means.
const AUTO_REFRESH_MIN_INTERVAL_MS = 60_000;
let lastAutoRefreshAt = 0;
const autoRefreshInFlight = ref(false);
watch(
  () => appStore.activeViewId,
  async (viewId) => {
    if (viewId !== `review:${props.workspaceId}`) return;
    if (autoRefreshInFlight.value || unknownProvider.value) return;
    if (Date.now() - lastAutoRefreshAt < AUTO_REFRESH_MIN_INTERVAL_MS) {
      if (prKey.value && detail.value && hasAcknowledgeableChange(detail.value)) {
        await providerActions()
          .markSeen(prKey.value)
          .catch(() => {});
      }
      return;
    }
    lastAutoRefreshAt = Date.now();
    autoRefreshInFlight.value = true;
    try {
      const actions = providerActions();
      await actions.refresh();
      if (prKey.value) await actions.markSeen(prKey.value);
    } catch {
      // Auto-refresh is best-effort. A failed poll (offline, the desktop/local
      // server restarting, a 5xx through the tunnel) must NOT throw out of this
      // watch: an unhandled rejection here trips the ErrorBoundary, which
      // remounts this pane, which re-fires this immediate watch → a crash-loop
      // that also churns the visible-tab set (terminal mounts/unmounts on every
      // cycle). Swallow; the toolbar refresh surfaces errors when the user asks.
    } finally {
      autoRefreshInFlight.value = false;
    }
  },
  { immediate: true },
);

// Busy state for async toolbar actions
const busyAction = ref<string>("");
// A review Git operation is running for this workspace — started here, from
// another window, from a phone or by an agent. Backend state, so it also shows
// after a reload and while this client was disconnected.
const gitOperationRunning = computed(() => appStore.isReviewGitBusy(props.workspaceId));

// Result of the last manual Refresh's git-mutating half (sync onto the PR's
// latest source commit). Distinct from the toolbar success/error banners
// below, which report Push & publish outcomes.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const refreshSyncResult = ref<any>(null);
// "reset" belongs with the successes: the checkout IS now the PR's latest
// commit, which is what the user asked for. It only reads differently because
// the author rewrote the branch, and the message says so. Colouring it as a
// failure would tell the reviewer something went wrong when it went right.
const SYNC_OK_STATUSES = ["updated", "reset", "already-current", "cancelled"];
const refreshSyncBlocked = computed(
  () => !!refreshSyncResult.value && !SYNC_OK_STATUSES.includes(refreshSyncResult.value.status),
);

async function handleRefresh() {
  busyAction.value = "refresh";
  refreshSyncResult.value = null;
  try {
    await notifications.runWithToast("Refresh failed", async () => {
      // The manual Refresh button — unlike the metadata-only auto-refresh
      // watcher above — is the one place allowed to move the checkout's
      // HEAD onto the PR's source commit. It also refreshes the git snapshot
      // and provider PR detail server-side, so no separate
      // refreshAzure()/refreshGitHub() call is needed here.
      // The runtime inspects the real checkout state and answers with a safe,
      // blocked or confirmation-required outcome (asked about here before any
      // commit is discarded) — the same flow for every role and provider.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const syncResult: any = await appStore.refreshReviewCheckout(props.workspaceId);
      refreshSyncResult.value = syncResult || null;
      if (prKey.value) await providerActions().markSeen(prKey.value);
      // A blocked/no-op result (dirty, ahead, cancelled, already-current)
      // must leave any open diff exactly as it was. "updated" and "reset" are
      // the two that moved HEAD, so they are the two that need the Files tab
      // to catch up — a reset changes the content MORE than a fast-forward
      // (the commits the open diff was showing no longer exist), so leaving it
      // out here was the worse of the two to miss.
      if (syncResult?.status === "updated" || syncResult?.status === "reset") {
        const selected = reviewUi.value?.reviewSelectedFile;
        if (selected) onSelectFile(String(selected));
      }
    });
  } finally {
    busyAction.value = "";
  }
}

const toolbarError = ref<string>("");

const pushPublishSuccess = ref<string>("");

const {
  sendReviewOpen,
  recoverableReview,
  shownPublishOperation,
  gitlabApprovedByMe,
  closePublishPanel,
  submitGitLabReview,
  recoverGitLabReview,
  handlePushAndPublish,
  showGitHubInlineReview,
  batchReviewOpen,
  batchSelectedDraftIds,
  batchReviewEvent,
  batchReviewBody,
  batchReviewOptions,
  batchInlineDrafts,
  batchSelectedDrafts,
  submitGitHubInlineReview,
  handlePublish,
} = useReviewPublish({
  props,
  appStore,
  prKey,
  isGitHub,
  githubReviewScope,
  gitlabTools,
  detail,
  reviewBridge,
  aheadCount,
  pushNeedsForce,
  syncQueue,
  pendingSyncCount,
  draftComments,
  busyAction,
  gitOperationRunning,
  toolbarError,
  pushPublishSuccess,
});

const reviewDiffMode = computed<"branch" | "commit">(() => (reviewCommitFilter.value ? "commit" : "branch"));

// Split the diff preview path into "directory" + "file name" so the toolbar
// can show the file name prominently and the directory in a smaller eyebrow.
// Repeating the full path inline made the toolbar wrap to two rows when the
// path was long; splitting + truncating keeps it on one row.
//
// PR/git diff paths normally use forward slashes regardless of OS, but a
// path produced by file-manager on Windows can ride in with `\` separators
// (or mixed). Find the last separator of either flavor.
function lastPathSepIndex(s: string): number {
  return Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
}
const diffFileName = computed(() => {
  const p = String(reviewUi.value?.reviewFileDiffPreview?.path || "");
  const idx = lastPathSepIndex(p);
  return idx >= 0 ? p.slice(idx + 1) : p;
});
const diffFileDir = computed(() => {
  const p = String(reviewUi.value?.reviewFileDiffPreview?.path || "");
  const idx = lastPathSepIndex(p);
  if (idx <= 0) return "";
  // Drop any leading slash/backslash so the eyebrow doesn't start with one.
  return p.slice(0, idx).replace(/^[/\\]+/, "");
});

// Commits that introduced changes inside the PR. We surface each in the
// Monaco toolbar's commit selector so the reviewer can flip between final
// state and per-commit context (6.1).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const changedFileCommits = computed<any[]>(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const log: any[] = (gitSnapshot.value?.log || []) as any[];
  const ahead = Number(gitSnapshot.value?.aheadCount || 0);
  if (ahead > 0) return log.slice(0, ahead);
  return log.slice(0, 12);
});

const commitFilterOptions = computed(() => {
  const target = stripRef(pullRequest.value?.targetRefName || "") || "base";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const commits = changedFileCommits.value.map((c: any) => ({
    value: String(c.shortHash || ""),
    label: `${String(c.shortHash || "").slice(0, 8)} — ${String(c.subject || "").slice(0, 60)}`,
  }));
  return [{ value: "", label: `Final — vs ${target}` }, ...commits];
});

// A HEAD-moving action (manual Refresh, rebase, push) rebuilds the git log,
// which can drop the commit the per-commit filter was pointed at. Reset to
// the roll-up "Final" view rather than silently diffing a commit outside
// current history — the `watch(reviewCommitFilter, ...)` below then reloads
// the still-selected file's diff against the new (branch) base.
watch(commitFilterOptions, (options) => {
  if (!reviewCommitFilter.value) return;
  if (!options.some((option) => option.value === reviewCommitFilter.value)) {
    reviewCommitFilter.value = "";
  }
});

function loadMonacoReviewDiff(filePath: string) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = workspace.value as any;
  const rootPath = w?.cwd || (w?.gitRoots?.[0] ?? "");
  if (!rootPath || !filePath) {
    monacoDiffPayload.value = null;
    return;
  }
  void diffLoader.load(filePath);
}

watch(
  () => [gitlabDiffRefs.value?.baseSha, gitlabDiffRefs.value?.startSha, gitlabDiffRefs.value?.headSha].join(":"),
  () => {
    if (gitlabTools.value && !reviewCommitFilter.value && selectedReviewPath.value) {
      reviewCommentTarget.value = null;
      loadMonacoReviewDiff(selectedReviewPath.value);
    }
  },
  { flush: "sync" },
);

const {
  splitGitHubDiff,
  hideGitHubWhitespace,
  wrapGitHubDiff,
  hostedGitHubFilePath,
  selectedGitHubFile,
  fileViewedBusy,
  toggleGitHubFileViewed,
  selectedGitHubFileThreads,
  startGitHubDraftAnchorMove,
  selectedGitHubFileDrafts,
  moveGitHubDraftAnchor,
  openGitHubReviewThread,
  onSelectFile,
  openReviewCommentLocation,
} = useGitHubReviewFiles({
  props,
  appStore,
  gitUiStore,
  notifications,
  inlineCommentBusy,
  workspace,
  prKey,
  isGitHub,
  githubReviewScope,
  detail,
  pullRequest,
  reviewUi,
  syncQueue,
  allThreads,
  draftComments,
  latestReviewBridgeDraft,
  toolbarError,
  pushPublishSuccess,
  diffLoader,
  reviewCommentTarget,
  reviewCommitFilter,
  loadMonacoReviewDiff,
  draftToReanchor,
  stripRef,
});

// Helpers
function stripRef(ref: unknown) {
  return String(ref || "").replace(/^refs\/heads\//, "");
}
function openBrowser() {
  const url = pullRequest.value.webUrl || pullRequest.value.url || "";
  if (url) openExternal(url);
}

async function giteaFollow(follow: boolean) {
  await notifications.runWithToast("Could not update the Gitea subscription", () =>
    appStore.giteaRequest({ operation: "follow", prKey: prKey.value, follow }),
  );
}

function giteaDecision(event: "COMMENT" | "REQUEST_CHANGES") {
  const title = event === "COMMENT" ? "Submit Gitea review" : "Request changes on Gitea";
  const request = {
    operation: "review" as const,
    prKey: prKey.value,
    event,
    headSha: String(pullRequest.value.headSha || ""),
  };
  appStore.openDialog("TextAreaDialog", {
    title,
    label: "Review comment",
    submitLabel: title,
    onCancel: () => appStore.closeDialog(),
    onSubmit: async (body: string) => {
      const completed = await notifications.runWithToast("Could not submit the Gitea review", () =>
        appStore.giteaRequest({ ...request, body }),
      );
      if (completed) appStore.closeDialog();
    },
  });
}

function giteaReviewer() {
  const key = prKey.value;
  appStore.openDialog("TextAreaDialog", {
    title: "Request Gitea review",
    label: "Reviewer username",
    submitLabel: "Request review",
    onCancel: () => appStore.closeDialog(),
    onSubmit: async (login: string) => {
      const completed = await notifications.runWithToast("Could not request the Gitea review", () =>
        appStore.giteaRequest({ operation: "request-review", prKey: key, login: login.trim() }),
      );
      if (completed) appStore.closeDialog();
    },
  });
}

function openAzureComment() {
  appStore.openDialog("TextAreaDialog", {
    eyebrow: "Review Bridge",
    title: "New comment",
    label: "Comment",
    placeholder: "Write your review comment...",
    submitLabel: "Create & queue",
    onCancel: () => appStore.closeDialog(),
    onSubmit: async (content: string) => {
      if (inlineCommentBusy.value) return;
      inlineCommentBusy.value = true;
      try {
        const result = await notifications.runWithToast("Create draft failed", () =>
          appStore.createReviewBridgeDraftComment({
            prKey: prKey.value,
            body: content,
            authorAgent: "human",
            autoQueue: true,
          }),
        );
        if (result) appStore.closeDialog();
      } finally {
        inlineCommentBusy.value = false;
      }
    },
  });
}
</script>

<style scoped>
/* GitHub actions in the Summary tab: the right-aligned row of the Azure vote
   buttons; the merge-method select and reviewer field sized to content. */
.github-pr-actions {
  align-items: center;
  --cs-width: 180px;
}

.github-pr-actions > input {
  width: 200px;
  flex: 0 0 auto;
}

.github-pr-actions__hint {
  margin: 4px 0 0;
  font-size: 12px;
  text-align: right;
  overflow-wrap: anywhere;
}

/* Checkpoint actions under the file list: compact buttons that wrap, hints
   on their own line. */
.review-checkpoint {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  padding: 4px 6px 6px;
}

.review-checkpoint .git-card__hint {
  flex: 1 0 100%;
  margin: 0;
  font-size: 11px;
}

.review-viewed-chip {
  align-self: flex-start;
  font-size: 10px;
}

.review-sync-failed {
  padding: 6px 12px;
  font-size: 11px;
  background: rgba(255, 80, 80, 0.08);
  border-bottom: 1px solid var(--border);
}

.review-sync-failed__head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.review-sync-failed__head .workspace-chip {
  font-size: 10px;
}

.review-sync-failed__count {
  color: var(--muted);
}

.review-sync-failed__head .button {
  margin-left: auto;
}

.review-sync-failed__list {
  margin-top: 4px;
  display: grid;
  gap: 2px;
}

/* Location · error · attempts on one line; the error truncates, its full text
   is in the title. A row with a draft behind it is one button. */
.review-sync-failed__item {
  display: grid;
  grid-template-columns: fit-content(50%) minmax(0, 1fr) auto;
  align-items: baseline;
  gap: 8px;
}

button.review-sync-failed__item {
  all: unset;
  box-sizing: border-box;
  display: grid;
  grid-template-columns: fit-content(50%) minmax(0, 1fr) auto;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  cursor: pointer;
}

.review-sync-failed__link {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: "Cascadia Mono", "JetBrains Mono", "Fira Code", "Consolas", monospace;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
}

button.review-sync-failed__item:hover .review-sync-failed__link,
button.review-sync-failed__item:focus-visible .review-sync-failed__link {
  color: var(--accent);
  text-decoration: underline;
}

.review-sync-failed__toggle {
  all: unset;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  cursor: pointer;
}

.review-sync-failed__error {
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.review-sync-failed__attempts {
  color: var(--muted);
  white-space: nowrap;
}

.review-uncertain-drafts {
  padding: 6px 12px;
  border-bottom: 1px solid var(--border);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.review-uncertain-drafts__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
}
/* A card under the toolbar, laid out like the app's dialogs: drafts as
   checkbox rows, the decision and summary side by side, actions bottom right. */
.github-inline-review {
  margin: 0 12px 8px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: rgba(var(--tint), 0.03);
  font-size: 12px;
}

.github-inline-review__fieldset {
  display: grid;
  gap: 10px;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}

.github-inline-review__fieldset > legend {
  float: left;
  width: 100%;
  margin: 0;
  padding: 0;
}

.github-inline-review__drafts {
  display: grid;
  gap: 4px;
  max-height: 160px;
  overflow-y: auto;
}

.github-inline-review__drafts .check-label {
  min-width: 0;
}

.github-inline-review__location {
  flex: 0 0 auto;
  font-family: "Cascadia Mono", "JetBrains Mono", "Fira Code", "Consolas", monospace;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.check-label > .github-inline-review__body {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--muted);
}

.github-inline-review__fields {
  display: grid;
  grid-template-columns: 200px minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}

.github-inline-review__fields textarea {
  resize: vertical;
  min-height: 34px;
}

@media (max-width: 640px) {
  .github-inline-review__fields {
    grid-template-columns: minmax(0, 1fr);
  }
}

.github-inline-review__footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

/* Same side inset as the diff toolbar above. */
.review-diff-disclosure {
  padding: 4px 8px;
}

.review-diff-disclosure > summary {
  font-size: 12px;
}

.review-move-hint {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  font-size: 12px;
}

.review-move-hint p {
  margin: 0;
}

.review-diff-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 2px;
  font-size: 12px;
}

/* Location, then the text truncated to the rest of the line, then actions. */
.review-diff-list__row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 2px 0 2px 18px;
}

.review-diff-list__location {
  all: unset;
  flex: 0 0 auto;
  font-family: "Cascadia Mono", "JetBrains Mono", "Fira Code", "Consolas", monospace;
  font-size: 11px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
}

button.review-diff-list__location,
.review-diff-list__row--link {
  cursor: pointer;
}

.review-diff-list__row--link {
  all: unset;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
  padding: 2px 0 2px 18px;
  cursor: pointer;
}

.review-diff-list__row--link:hover .review-diff-list__location,
.review-diff-list__row--link:focus-visible .review-diff-list__location {
  color: var(--accent);
  text-decoration: underline;
}

button.review-diff-list__location:hover,
button.review-diff-list__location:focus-visible {
  color: var(--accent);
  text-decoration: underline;
}

.review-diff-list__location--stale {
  color: var(--muted);
}

.review-diff-list__text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--muted);
}

.review-diff-list__row .button {
  flex: 0 0 auto;
}

/* Phone layouts (the app's mobile query, as in review.css): 34px touch targets,
   full-width fields, and banners that leave the tab content room in landscape. */
@media (max-width: 768px), (max-height: 500px) {
  /* The tabs popover is one scrolling column; wrapping would push the last tab
     into an off-screen second column on a landscape phone. */
  .review-shell--tabs-menu-open .review-subtabs {
    flex-wrap: nowrap;
  }

  .review-notice,
  .review-sync-failed,
  .review-uncertain-drafts {
    padding: 2px 12px;
  }

  .review-notice .button,
  .review-sync-failed__head .button,
  .review-uncertain-drafts .button,
  .review-checkpoint .button,
  .review-move-hint .button,
  .review-diff-list__row .button,
  .review-diff-toolbar > .button,
  .github-inline-review__footer .button {
    min-height: 34px;
  }

  .review-sync-failed__head {
    min-height: 34px;
  }

  .review-sync-failed__toggle {
    flex: 1 1 auto;
    align-self: stretch;
  }

  /* A half row peeks out when there are more, so the list reads as scrollable. */
  .review-sync-failed__list {
    max-height: calc(3.5 * 34px);
    margin-top: 0;
    gap: 0;
    overflow-y: auto;
  }

  .review-sync-failed__item,
  button.review-sync-failed__item {
    align-items: center;
    min-height: 34px;
  }

  .review-diff-list__row,
  .review-diff-list__row--link {
    min-height: 34px;
  }

  .github-pr-actions {
    --cs-width: 100%;
  }

  .github-pr-actions > input {
    width: 100%;
    flex: 1 1 100%;
  }

  .github-pr-actions__hint {
    text-align: left;
  }

  /* Shares a row with Mark as viewed and fills it, instead of floating right. */
  .review-diff-toolbar__commit-select {
    --cs-width: 100%;
    flex: 1 1 200px;
    min-width: 0;
    max-width: none;
    margin-left: 0;
  }

  /* The form sits above the tab content; it scrolls rather than pushing its
     own footer off a landscape screen. */
  .github-inline-review {
    flex: 0 1 auto;
    min-height: 0;
    margin: 4px 8px 8px;
    overflow-y: auto;
  }

  .github-inline-review__drafts {
    max-height: calc(4 * 34px);
  }

  .github-inline-review__drafts .check-label {
    min-height: 34px;
  }
}

@media (max-width: 768px) and (max-height: 700px), (max-height: 500px) {
  .review-sync-failed__list {
    max-height: calc(2.5 * 34px);
  }
}
</style>
