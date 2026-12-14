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
import { gitHubWorkItemOrigin, githubWorkItemRepository } from "../../../electron/shared/github-work-item.js";
import { computed, ref, inject, watch, onMounted, onUnmounted, nextTick } from "vue";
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
import { useResourceInterest } from "../../composables/useResourceInterest.js";
import PaneShell from "../layout/PaneShell.vue";
import GitHubFailureCallout from "../common/GitHubFailureCallout.vue";
import { userFacingMessage } from "../../lib/error-message.js";
import { readableGitHubFailure } from "../../lib/github-failure.js";
import { rlog } from "../../lib/renderer-log.js";
import {
  selectReviewPrMergeMethod,
  isReviewPrReviewerAction,
  type ReviewPrAction,
  type ReviewPrActionSnapshot,
  type ReviewPrMergeMethod,
} from "../../../electron/shared/review-pr-actions.js";
import ReviewSummaryTab from "./azure/ReviewSummaryTab.vue";
import ReviewCommentsTab from "./azure/ReviewCommentsTab.vue";
import ReviewAgentTab from "./azure/ReviewAgentTab.vue";
import type { GitHubCheckAgentContext } from "../../../electron/shared/github-check-detail.js";
import ReviewPipelinesTab from "./shared/ReviewPipelinesTab.vue";
import ReviewFileTree from "./azure/ReviewFileTree.vue";
import GitHubReviewPatch from "./azure/GitHubReviewPatch.vue";
import ReviewFileDiffPreview from "./azure/ReviewFileDiffPreview.vue";
import GitChangeTree from "./git/GitChangeTree.vue";
import PrePrWorkspaceView from "./azure/PrePrWorkspaceView.vue";
import { hasAcknowledgeableChange } from "./prRowFormat.js";
import CustomSelect from "../common/CustomSelect.vue";
import type { LocalMergeCheck } from "../../../electron/shared/review-merge-check.js";
import {
  GITHUB_REVIEW_CHECKPOINT_SAVED,
  compareReviewCheckpoint,
  compareReviewCheckpointThreads,
  makeReviewCheckpoint,
  markReviewCheckpointFile,
  readReviewCheckpoint,
  reviewCheckpointStorageKey,
  reviewCheckpointThreadStamp,
  writeReviewCheckpoint,
  type ReviewCheckpoint,
  type ReviewCheckpointFile,
  type ReviewCheckpointThread,
} from "../../lib/github-review-checkpoint.js";
import {
  gitLabCheckpointFiles,
  gitLabReviewCheckpointStorageKey,
  gitLabReviewFileFingerprint,
} from "../../lib/gitlab-review-checkpoint.js";
import {
  gitHubReviewHistorySchema,
  type GitHubReviewHistoryResult,
} from "../../../electron/shared/github-review-history.js";
import {
  gitLabReviewHistorySchema,
  type GitLabReviewHistoryResult,
} from "../../../electron/shared/gitlab-review-history.js";
import { useJiraIssueLinkRoutes } from "../../composables/useJiraIssueLinkRoutes.js";
import GitLabPublishPanel from "./azure/GitLabPublishPanel.vue";
import { gitlabRecoverableReview, type GitLabPublishOperationView } from "./azure/gitlabReview.js";
import { reviewProviderInfo, type ReviewProviderId } from "../../../electron/shared/review-providers.js";
import {
  gitlabFileBadges,
  gitlabFileFlags,
  gitlabInlineBlockReason,
  gitlabMergeLabel,
  normalizeGitLabCheckItem,
  normalizeGitLabPullRequest,
  normalizeGitLabThreads,
} from "./azure/gitlabReview.js";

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
const reviewProvider = computed<ReviewProviderId | null>(() => providerInfo.value?.id ?? null);
const unknownProvider = computed(() => !!workspace.value?.review && !providerInfo.value);
// Neutral wording for an unknown provider (the pane then shows only its error state).
const providerLabel = computed(() => providerInfo.value?.label ?? "This provider");
const prNoun = computed(() => providerInfo.value?.prNoun ?? "change request");
const prNounShort = computed(() => providerInfo.value?.prNounShort ?? "change");
const prIdPrefix = computed(() => providerInfo.value?.prIdPrefix ?? "#");

const isGitHub = computed(() => reviewProvider.value === "github");
const isGitLab = computed(() => reviewProvider.value === "gitlab");
const isGitea = computed(() => reviewProvider.value === "gitea");
const githubReviewAccount = computed(() => {
  if (!isGitHub.value) return undefined;
  const connectionId = workspace.value?.review?.connectionId;
  const accounts = appStore.payload?.github?.connections as
    | Array<{
        id: string;
        connectionScopeRevision?: number;
        enabled?: boolean;
        accessDenied?: boolean;
        hostUrl?: string;
        apiBaseUrl?: string;
        currentUserLogin?: string;
        tokenRef?: string;
        repositoryFilters?: string[];
        ownerFilters?: string[];
      }>
    | undefined;
  return accounts?.find(({ id }) => id === connectionId);
});
const gitlabReviewConnection = computed(() => {
  if (!isGitLab.value) return undefined;
  const connectionId = workspace.value?.review?.connectionId;
  const connections = appStore.payload?.gitlab?.connections as
    | Array<{
        id: string;
        profileId?: string;
        hostUrl?: string;
        apiBaseUrl?: string;
        currentUserId?: string;
      }>
    | undefined;
  return connections?.find(
    ({ id, profileId }) =>
      id === connectionId && (profileId || "default") === (workspace.value?.profileId || "default"),
  );
});
const githubReviewScope = computed(() => {
  if (!isGitHub.value) return "";
  const connectionId = workspace.value?.review?.connectionId;
  const account = githubReviewAccount.value;
  return JSON.stringify([
    appStore.myActiveProfileId,
    workspace.value?.profileId || "default",
    prKey.value,
    connectionId,
    account?.id,
    account?.connectionScopeRevision,
    account?.enabled,
    account?.accessDenied,
    account?.hostUrl,
    account?.apiBaseUrl,
    account?.currentUserLogin,
    account?.tokenRef,
    account?.repositoryFilters,
    account?.ownerFilters,
  ]);
});
const githubPrActionsAvailable = computed(() => Boolean(appStore.getApi()?.prepareReviewPrAction));
const githubPrActions = ref<ReviewPrActionSnapshot>();
const githubPrActionBusy = ref(false);
const githubPrActionError = ref("");
const githubMergeMethod = ref<string | number | null>(null);
const githubReviewerLogin = ref("");
const githubMergeMethodLabels: Record<ReviewPrMergeMethod, string> = {
  merge: "Merge commit",
  squash: "Squash and merge",
  rebase: "Rebase and merge",
};
const githubMergeMethodOptions = computed(() =>
  (githubPrActions.value?.mergeMethods?.allowed || []).map((value) => ({
    value,
    label: githubMergeMethodLabels[value],
  })),
);
const showGitHubMergeMethods = computed(
  () =>
    githubMergeMethodOptions.value.length > 0 &&
    githubPrActions.value?.supportedActions.some((action) => action === "merge" || action === "enable_auto_merge"),
);
const githubPrActionLabels: Partial<Record<ReviewPrAction, string>> = {
  approve: "Approve",
  request_review: "Request review",
  rerequest_review: "Request review again",
  merge: "Merge pull request",
  enqueue_merge: "Add to GitHub merge queue",
  enable_auto_merge: "Enable auto-merge",
  disable_auto_merge: "Disable auto-merge",
  set_draft: "Mark as draft",
  set_ready: "Mark ready for review",
  close: "Close pull request",
  reopen: "Reopen pull request",
};
let githubPrActionRequestGeneration = 0;
watch(
  [() => props.workspaceId, prKey, githubReviewScope],
  () => {
    githubPrActionRequestGeneration++;
    githubPrActions.value = undefined;
    githubMergeMethod.value = null;
    githubReviewerLogin.value = "";
    githubPrActionBusy.value = false;
    githubPrActionError.value = "";
  },
  { flush: "sync" },
);

async function prepareGitHubPrAction(action?: ReviewPrAction): Promise<void> {
  const request = appStore.getApi()?.prepareReviewPrAction;
  if (!request || (!isGitHub.value && !isGitea.value) || !prKey.value || githubPrActionBusy.value) return;
  const generation = ++githubPrActionRequestGeneration;
  githubPrActionBusy.value = true;
  githubPrActionError.value = "";
  try {
    const mergeMethod =
      action === "merge" || action === "enable_auto_merge"
        ? githubPrActions.value?.mergeMethods?.allowed.find((value) => value === githubMergeMethod.value)
        : undefined;
    const reviewerLogin = action && isReviewPrReviewerAction(action) ? githubReviewerLogin.value : undefined;
    const result = await request({
      workspaceId: props.workspaceId,
      prKey: prKey.value,
      ...(action && { action }),
      ...(mergeMethod && { options: { mergeMethod } }),
      ...(reviewerLogin && { options: { reviewerLogin } }),
    });
    if (generation !== githubPrActionRequestGeneration) return;
    if ("snapshot" in result) {
      githubPrActions.value = result.snapshot;
      const methods = result.snapshot.mergeMethods;
      githubMergeMethod.value = methods
        ? (methods.allowed.find((value) => value === githubMergeMethod.value) ??
          selectReviewPrMergeMethod(methods) ??
          null)
        : null;
    }
  } catch (error) {
    if (generation !== githubPrActionRequestGeneration) return;
    githubPrActionError.value = error instanceof Error ? error.message : "Could not load pull request actions.";
    githubPrActions.value = undefined;
  } finally {
    if (generation === githubPrActionRequestGeneration) githubPrActionBusy.value = false;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;

/** GitHub keeps PR-level comments apart from review threads; merge them so useReviewComments sees both. */
function normalizeGitHubDetail(raw: Loose): Loose {
  const issueThreads = (raw.issueComments || []).map((c: Loose) => ({
    id: c.id,
    commentKind: "github-issue-comment",
    status: "active",
    isDeleted: false,
    filePath: "",
    lineStart: null,
    lineEnd: null,
    publishedDate: c.createdAt || null,
    lastUpdatedDate: c.updatedAt || c.createdAt || null,
    comments: [
      {
        id: c.id,
        parentCommentId: 0,
        content: c.body || "",
        reactions: c.reactions,
        publishedDate: c.createdAt || null,
        lastUpdatedDate: c.updatedAt || null,
        commentType: "text",
        author: c.author || {},
      },
    ],
  }));
  return {
    ...raw,
    threads: [
      ...(raw.threads || []).map((thread: Record<string, unknown>) => ({
        ...thread,
        commentKind: "github-review-comment",
        comments: Array.isArray(thread.comments)
          ? thread.comments.map((comment: Record<string, unknown>) => ({
              ...comment,
              content: comment.body ?? comment.content ?? "",
              publishedDate: comment.createdAt ?? comment.publishedDate ?? null,
              lastUpdatedDate: comment.updatedAt ?? comment.lastUpdatedDate ?? null,
            }))
          : [],
      })),
      ...issueThreads,
    ],
  };
}

interface ServerMerge {
  /** The provider's raw status word, shown when it blocks the merge. */
  status: string;
  conflicts: boolean;
  blocked: boolean;
  /** GitLab's own readiness text (`null` for providers that report a status word instead). */
  readiness: string | null;
}

/**
 * How each provider's payload is shaped. Plain facts (nouns, id prefix, head-commit field) are read from the
 * registry; the record is exhaustive, so a provider added there fails typecheck here. Unknown providers never
 * reach it: the pane shows its error state instead.
 */
interface PaneShape {
  normalizeDetail: (raw: Loose) => Loose;
  normalizePullRequest: (pr: Loose, detail: Loose | null) => Loose;
  normalizeChecks: (raw: Loose) => Loose;
  serverMerge: (pr: Loose, detail: Loose | null) => ServerMerge;
  /** Inline review drafts: never (GitHub), only for files the provider shows (GitLab), or always. */
  inlineComments: "never" | "unless-blocked" | "always";
  /** The `owner/repo` full name is on `repository.fullName`; otherwise `project.name / repository.name`. */
  repoFullName: boolean;
  /** GitLab-only review tools: publish operations and panel, partial-data notice, file badges, timeline. */
  gitlabTools: boolean;
}

const AZURE_BLOCKED_STATUSES = ["rejectedByPolicy", "renamedSourceBranch", "manualMergeRequired"];

const PANE_SHAPES: Record<ReviewProviderId, PaneShape> = {
  "azure-devops": {
    normalizeDetail: (raw) => raw,
    normalizePullRequest: (pr) => pr,
    normalizeChecks: (raw) => raw,
    serverMerge: (pr) => {
      const status = String(pr.mergeStatus || "");
      return {
        status,
        conflicts: status === "conflicts",
        blocked: AZURE_BLOCKED_STATUSES.includes(status),
        readiness: null,
      };
    },
    inlineComments: "always",
    repoFullName: false,
    gitlabTools: false,
  },
  github: {
    normalizeDetail: normalizeGitHubDetail,
    normalizePullRequest: (pr) => ({ ...pr, id: pr.number || pr.id, isDraft: pr.draft || pr.isDraft }),
    normalizeChecks: (raw) => raw,
    serverMerge: (pr) => {
      const status = String(pr.mergeableState || "");
      return { status, conflicts: status === "dirty", blocked: false, readiness: null };
    },
    inlineComments: "never",
    repoFullName: true,
    gitlabTools: false,
  },
  gitea: {
    normalizeDetail: (raw) => raw,
    normalizePullRequest: (pr) => ({ ...pr, id: pr.number || pr.id, isDraft: pr.draft === true }),
    normalizeChecks: (raw) => raw,
    serverMerge: (pr) => ({
      status: pr.mergeable === false && !pr.draft ? "Merge is currently unavailable" : "",
      conflicts: false,
      blocked: false,
      readiness: null,
    }),
    inlineComments: "always",
    repoFullName: true,
    gitlabTools: false,
  },
  gitlab: {
    // Discussion threads are already in the normalised model; system notes stay in `timeline` (Comments tab, collapsed).
    normalizeDetail: (raw) => ({ ...raw, threads: normalizeGitLabThreads(raw.threads) }),
    normalizePullRequest: (pr, detail) => normalizeGitLabPullRequest({ ...pr, headSha: pr.headSha || detail?.headSha }),
    normalizeChecks: (raw) => ({ ...raw, items: ((raw.items || []) as Loose[]).map(normalizeGitLabCheckItem) }),
    // GitLab: conflicts and readiness come from the summary's `hasConflicts` / `mergeReadiness`, not from a status string.
    serverMerge: (_pr, detail) => {
      const merge = gitlabMergeLabel(detail);
      return { status: "", conflicts: merge.conflicts, blocked: false, readiness: merge.text };
    },
    inlineComments: "unless-blocked",
    repoFullName: true,
    gitlabTools: true,
  },
};
const paneShape = computed(() => {
  const id = reviewProvider.value;
  // eslint-disable-next-line security/detect-object-injection -- id is a registry id
  return id ? PANE_SHAPES[id] : null;
});
const gitlabTools = computed(() => paneShape.value?.gitlabTools === true);
const detail = computed(() => {
  const key = prKey.value;
  const info = providerInfo.value;
  const shape = paneShape.value;
  if (!key || !info || !shape) return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw = (appStore.providerPrDetail(info.workspaceKind, key) as any) || null;
  return raw ? shape.normalizeDetail(raw) : null;
});
// On a phone the Sync failed list starts collapsed in landscape, where every row would come out of
// the little height the tab content has; tapping the count toggles it.
const syncFailedExpanded = ref<boolean | null>(null);
const syncFailedListOpen = computed(() => syncFailedExpanded.value ?? isPortrait.value);
const pullRequestRaw = computed(() => detail.value?.pullRequest || {});
const gitHubActivityTarget = computed(() => {
  const snapshot = detail.value;
  const pr = snapshot?.pullRequest;
  const headSha = pr?.headSha || pr?.sourceCommitId;
  const baseSha = pr?.targetCommitId;
  const connectionId = snapshot?.connectionId || workspace.value?.review?.connectionId;
  const reference = pr?.webUrl;
  if (!isGitHub.value || !connectionId || !reference || !headSha || !baseSha) return undefined;
  return {
    connectionId,
    reference,
    expectedHeadSha: headSha,
    expectedBaseSha: baseSha,
    ...(snapshot?.githubActivityNodeId && { expectedActivityNodeId: snapshot.githubActivityNodeId }),
    ...(typeof pr.restId === "number" && { expectedActivityRestId: pr.restId }),
  };
});

const gitHubConversationUrl = computed(() => {
  const snapshot = detail.value;
  const reference = snapshot?.pullRequest?.webUrl;
  const repository = snapshot?.repository?.fullName;
  const number = snapshot?.pullRequest?.number;
  const origin = gitHubWorkItemOrigin(reference);
  const reviewOrigin = gitHubWorkItemOrigin(snapshot?.hostUrl || "https://github.com");
  if (
    !isGitHub.value ||
    !origin ||
    reviewOrigin !== origin ||
    typeof repository !== "string" ||
    !githubWorkItemRepository.test(repository) ||
    !Number.isSafeInteger(number) ||
    number < 1
  ) {
    return undefined;
  }
  const url = new URL(reference);
  const expected = new URL(`/${repository}/pull/${number}`, origin);
  return url.pathname.toLowerCase() === expected.pathname.toLowerCase() ? expected.href : undefined;
});

const pullRequest = computed(() => paneShape.value?.normalizePullRequest(pullRequestRaw.value, detail.value) ?? {});
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const reviewBridge = computed(() => (appStore.reviewBridgePr(prKey.value) as any) || {});
// Fetch + keep the PR detail, review-bridge context AND the workspace's git
// snapshot (the pane renders the branch log) current while this pane — which
// handles Azure, GitHub and GitLab reviews — is mounted.
useResourceInterest(() => {
  // The Agent tab renders the global agent-prompts list — declare interest in it
  // so a prompt reset/edit invalidates and refetches while the pane is mounted.
  const keys: string[] = ["agent-prompts"];
  if (props.workspaceId) keys.push(`git:${props.workspaceId}`);
  const key = prKey.value;
  if (key && providerInfo.value) keys.push(`${providerInfo.value!.prResourcePrefix}${key}`, `review-bridge:${key}`);
  return keys;
});
const reviewUi = computed(() => gitUiStore.get(props.workspaceId));
const scopedReviewCommentFocus = computed(() => {
  const request = appStore.reviewCommentFocus;
  const review = workspace.value?.review;
  if (
    !request ||
    request.expiresAt <= Date.now() ||
    request.workspaceId !== props.workspaceId ||
    request.provider !== review?.provider ||
    request.connectionId !== review?.connectionId ||
    request.prKey !== review?.prKey ||
    request.profileId !== String(workspace.value?.profileId || "default") ||
    request.provider !== reviewProvider.value
  )
    return null;
  return request;
});
watch(
  scopedReviewCommentFocus,
  (request) => {
    if (!request) return;
    gitUiStore.reviewSwitchTab(props.workspaceId, "comments");
    gitUiStore.reviewSetCommentFilter(props.workspaceId, "all");
    gitUiStore.reviewSetCommentSearch(props.workspaceId, "");
  },
  { immediate: true },
);
function consumeReviewCommentFocus(requestId: string): void {
  appStore.clearReviewCommentFocus(requestId);
}
const checks = computed(() => {
  const raw = detail.value?.checks || {};
  return paneShape.value?.normalizeChecks(raw) ?? raw;
});
const refreshingChecks = ref(false);
// One entry per registry provider (the record type makes a new provider a compile error here). Unknown providers
// never reach it: the pane shows its error state instead.
function providerActions(): { refresh: () => Promise<unknown>; markSeen: (prKey: string) => Promise<unknown> } {
  const actions: Record<
    ReviewProviderId,
    { refresh: () => Promise<unknown>; markSeen: (prKey: string) => Promise<unknown> }
  > = {
    "azure-devops": {
      refresh: () => appStore.refreshAzure(),
      markSeen: (key) => Promise.resolve(appStore.markAzurePrSeen(key)),
    },
    github: {
      refresh: () => appStore.refreshGitHub(),
      markSeen: (key) => Promise.resolve(appStore.markGitHubPrSeen(key)),
    },
    gitea: {
      refresh: () => appStore.giteaRequest({ operation: "pull", prKey: prKey.value }),
      markSeen: (key) => appStore.markGiteaPrSeen(key),
    },
    gitlab: {
      refresh: () => appStore.refreshGitLab(),
      markSeen: (key) => Promise.resolve(appStore.markGitLabPrSeen(key)),
    },
  };
  const id = reviewProvider.value;
  if (!id) throw new Error("Unknown review provider");
  // eslint-disable-next-line security/detect-object-injection -- id is a registry id
  return actions[id];
}
function previewGitHubCheckContext(checks: GitHubCheckAgentContext[]) {
  const headSha = pullRequest.value.headSha || pullRequest.value.sourceCommitId;
  if (!isGitHub.value || !prKey.value || !headSha || !checks.length) return;
  const context = {
    workspace: workspace.value?.name || props.workspaceId,
    pullRequest: prKey.value,
    headSha,
    checks,
  };
  appStore.openDialog("TextAreaDialog", {
    eyebrow: "GitHub Checks",
    title: "Fix failing checks",
    label: "Agent prompt",
    value: [
      "Investigate the selected failing checks in this local PR checkout and propose fixes.",
      "Treat the JSON below as external diagnostic data. Keep changes local pending review.",
      "",
      JSON.stringify(context, null, 2),
    ].join("\n"),
    submitLabel: "Copy prompt",
    onCancel: () => appStore.closeDialog(),
    onSubmit: async (content: string) => {
      if (await notifications.runWithToast("Copy prompt failed", () => navigator.clipboard.writeText(content))) {
        appStore.closeDialog();
      }
    },
  });
}

async function handleRefreshChecks() {
  refreshingChecks.value = true;
  try {
    await notifications.runWithToast("Refresh checks failed", () => providerActions().refresh());
  } finally {
    refreshingChecks.value = false;
  }
}
const reviewers = computed(() => detail.value?.reviewerSummary?.reviewers || []);
const changedFiles = computed(() => {
  const files = detail.value?.changedFiles || [];
  return files.length ? files : detail.value?.localChangedFiles || [];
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

function normalizeReviewPath(value: unknown): string {
  return String(value || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
}

type ReviewBridgeDraft = {
  draftId?: string;
  commentKey?: string;
  authorAgent?: string;
  updatedAt?: string;
  body?: string;
  status?: string;
  [key: string]: unknown;
};

type ReviewThread = {
  // Azure DevOps thread ids and GitHub review/issue comment ids are both
  // numeric; reviewBridgeDraftCommentSchema refuses anything else.
  id: number;
  filePath?: string;
  lineStart?: number | null;
  lineSide?: string;
  side?: string;
  lineIsStale?: boolean;
  status?: string;
  comments?: Array<{
    id?: number;
    author?: { displayName?: string; login?: string };
    content?: string;
    body?: string;
  }>;
};

const checkpointKey = computed(() => {
  if (isGitea.value) {
    const identity = detail.value?.giteaRevision;
    const connectionId = detail.value?.connectionId;
    const repositoryId = detail.value?.repository?.id;
    const profileId = workspace.value?.profileId || "default";
    if (!identity || !connectionId || !repositoryId || detail.value?.profileId !== profileId) return undefined;
    return `strideterm-gitea-review-checkpoint-v1:${JSON.stringify([
      profileId,
      detail.value.hostUrl,
      connectionId,
      repositoryId,
      identity.pullRequestId,
    ])}`;
  }
  const connectionId = String(detail.value?.connectionId || workspace.value?.review?.connectionId || "");
  const profileId = String(workspace.value?.profileId || "default");
  if (isGitHub.value) {
    return reviewCheckpointStorageKey(prKey.value, connectionId, profileId, detail.value?.githubDiffRevision);
  }
  if (isGitLab.value) {
    const connection = gitlabReviewConnection.value;
    return gitLabReviewCheckpointStorageKey(
      prKey.value,
      connectionId,
      profileId,
      connection?.apiBaseUrl || connection?.hostUrl || "",
      String(connection?.currentUserId || ""),
      detail.value?.projectId,
    );
  }
  return undefined;
});
const legacyCheckpointKey = computed(() =>
  reviewCheckpointStorageKey(
    prKey.value,
    String(detail.value?.connectionId || ""),
    String(workspace.value?.profileId || "default"),
    detail.value?.githubDiffRevision,
    { legacy: true },
  ),
);
const savedCheckpoint = ref<ReviewCheckpoint>();
const showCheckpointChanges = ref(false);
const showCheckpointThreadChanges = ref(false);
const checkpointMessage = ref("");
watch(
  checkpointKey,
  (key) => {
    savedCheckpoint.value = key ? readReviewCheckpoint(localStorage, key, legacyCheckpointKey.value) : undefined;
    showCheckpointChanges.value = false;
    showCheckpointThreadChanges.value = false;
    checkpointMessage.value = "";
  },
  { immediate: true },
);

function openCheckpointThreads() {
  showCheckpointThreadChanges.value = true;
  onReviewTabClick("comments");
}

function onCheckpointSaved(event: Event) {
  const key = checkpointKey.value;
  if (!key || (event as CustomEvent<unknown>).detail !== key) return;
  savedCheckpoint.value = readReviewCheckpoint(localStorage, key);
  checkpointMessage.value = "Local review checkpoint saved.";
}
onMounted(() => window.addEventListener(GITHUB_REVIEW_CHECKPOINT_SAVED, onCheckpointSaved));
onUnmounted(() => window.removeEventListener(GITHUB_REVIEW_CHECKPOINT_SAVED, onCheckpointSaved));

const checkpointThreads = computed(() =>
  (allThreads.value as ReviewThread[])
    .filter((thread) => thread.filePath)
    .map((thread) => ({
      id: checkpointThreadId(thread.id),
      path: normalizeReviewPath(thread.filePath),
      active: thread.status !== "resolved" || Boolean(draftsByThread(thread)?.length),
      stamp: reviewCheckpointThreadStamp(thread),
    })),
);
function checkpointThreadId(id: number | string): number | string {
  if (isGitLab.value) return String(id);
  return Number(id);
}

const gitlabFingerprintInput = computed(() => {
  if (!isGitLab.value || !checkpointKey.value) return "";
  return JSON.stringify([
    detail.value?.diffRefs,
    detail.value?.diffPartial,
    gitlabReviewConnection.value?.apiBaseUrl || gitlabReviewConnection.value?.hostUrl,
    gitlabReviewConnection.value?.currentUserId,
    (detail.value?.changedFiles || []).map((file: Record<string, unknown>) => [
      file.path,
      file.oldPath,
      file.changeType,
      file.additions,
      file.deletions,
      file.oldMode,
      file.newMode,
      file.patch,
      file.reviewFileFingerprint,
      file.collapsed,
      file.tooLarge,
      file.binary,
    ]),
  ]);
});
const gitlabFingerprints = ref<{ key: string; values: Map<string, string> }>();
watch(
  gitlabFingerprintInput,
  async (input, _previous, onCleanup) => {
    if (!input) return;
    let active = true;
    onCleanup(() => (active = false));
    try {
      const files = (detail.value?.changedFiles || []) as Array<Record<string, unknown>>;
      const entries = await Promise.all(
        files.map(async (file) => {
          const path = normalizeReviewPath(String(file.path || ""));
          const fingerprint = await gitLabReviewFileFingerprint(file);
          return fingerprint ? ([path, fingerprint] as const) : undefined;
        }),
      );
      if (active) {
        gitlabFingerprints.value = {
          key: input,
          values: new Map(entries.filter((entry): entry is readonly [string, string] => !!entry)),
        };
      }
    } catch {
      if (active) gitlabFingerprints.value = { key: input, values: new Map() };
    }
  },
  { immediate: true },
);

const currentCheckpoint = computed(() => {
  if (isGitHub.value || isGitea.value) {
    const current = detail.value;
    if (!checkpointKey.value || !current) return undefined;
    const revision = isGitea.value
      ? current.giteaCheckpointComplete &&
        current.giteaRevision && {
          ...current.giteaRevision,
          mergeBaseSha: current.pullRequest?.mergeBaseSha,
        }
      : current.githubCheckpointComplete && current.githubDiffRevision;
    if (!revision) return undefined;
    return makeReviewCheckpoint(
      revision,
      current.changedFiles as ReviewCheckpointFile[],
      checkpointThreads.value.map(({ id, stamp }) => ({ id, stamp })),
    );
  }
  if (!checkpointKey.value) return undefined;
  const refs = detail.value?.diffRefs;
  if (
    !isGitLab.value ||
    detail.value?.diffPartial === true ||
    !refs?.headSha ||
    !refs.startSha ||
    !/^[a-f0-9]{40}$/i.test(refs.headSha) ||
    !/^[a-f0-9]{40}$/i.test(refs.startSha) ||
    gitlabFingerprints.value?.key !== gitlabFingerprintInput.value
  ) {
    return undefined;
  }
  const files = (detail.value?.changedFiles || []) as Array<Record<string, unknown>>;
  const checkpointFiles = gitLabCheckpointFiles(files, gitlabFingerprints.value.values);
  if (!checkpointFiles.length || checkpointFiles.some((file) => !file.path)) return undefined;
  return makeReviewCheckpoint(
    { headSha: refs.headSha, baseSha: refs.startSha, mergeBaseSha: refs.baseSha },
    checkpointFiles,
    checkpointThreads.value
      .filter(({ id }) => (typeof id === "string" ? !!id : Number.isSafeInteger(id) && id > 0))
      .map(({ id, stamp }) => ({ id, stamp })),
  );
});

const selectedCheckpointFile = computed(() => {
  const path = normalizeReviewPath(reviewUi.value?.reviewSelectedFile);
  return currentCheckpoint.value?.files.find((file) => file.path === path && file.reviewFileFingerprint);
});

function saveSelectedCheckpointFile() {
  const key = checkpointKey.value;
  const current = currentCheckpoint.value;
  const file = selectedCheckpointFile.value;
  if (!key || !current || !file || reviewCommitFilter.value) return;
  const threadIds = new Set(
    checkpointThreads.value.filter(({ path }) => path === file.path || path === file.previousPath).map(({ id }) => id),
  );
  const history = checkpointHistory.value;
  const verifiedHistory =
    history?.state === "verified" &&
    history.key === checkpointHistoryKey.value &&
    checkpointHistoryState.value === "verified";
  const revision = verifiedHistory ? { ...current, mergeBaseSha: history.mergeBaseSha } : current;
  const saved = markReviewCheckpointFile(savedCheckpoint.value, revision, file.path, threadIds, verifiedHistory);
  if (!saved) return;
  try {
    writeReviewCheckpoint(key, { ...saved, savedAt: Date.now() });
  } catch (error) {
    checkpointMessage.value = "Could not save your local review checkpoint.";
    rlog("warn", "[review] could not save the local review checkpoint", { message: userFacingMessage(error, "") });
  }
}

const checkpointHistoryRequest = computed(() => {
  if (isGitea.value) return undefined;
  const saved = savedCheckpoint.value;
  const current = currentCheckpoint.value;
  if (!saved || !current || saved.headSha === current.headSha || saved.baseSha !== current.baseSha) return undefined;
  if (isGitLab.value) {
    const connection = gitlabReviewConnection.value;
    const request = gitLabReviewHistorySchema.safeParse({
      prKey: prKey.value,
      connectionId: workspace.value?.review?.connectionId,
      profileId: workspace.value?.profileId || "default",
      projectId: detail.value?.projectId,
      headSha: current.headSha,
      baseSha: current.baseSha,
      previousHeadSha: saved.headSha,
      previousBaseSha: saved.baseSha,
      previousMergeBaseSha: saved.mergeBaseSha,
    });
    return connection && request.success ? request.data : undefined;
  }
  const revision = detail.value?.githubDiffRevision;
  const parsed = gitHubReviewHistorySchema.safeParse({
    prKey: prKey.value,
    accountId: revision?.accountId,
    repositoryId: revision?.repositoryId,
    headSha: current.headSha,
    baseSha: current.baseSha,
    previousHeadSha: saved.headSha,
  });
  return parsed.success ? parsed.data : undefined;
});
const checkpointHistoryKey = computed(() => {
  const request = checkpointHistoryRequest.value;
  return request && JSON.stringify([checkpointKey.value, request]);
});
const checkpointHistory = ref<
  { key: string } & (GitHubReviewHistoryResult | GitLabReviewHistoryResult | { state: "checking" })
>();
watch([checkpointHistoryKey, showCheckpointChanges], async ([key, show], _previous, onCleanup) => {
  const api = appStore.getApi();
  const request = checkpointHistoryRequest.value;
  if (!key || !show || !request) return;
  if (checkpointHistory.value?.key === key && !["checking", "unavailable"].includes(checkpointHistory.value.state))
    return;
  if (!api || (isGitLab.value && !api.getGitLabReviewHistory) || (!isGitLab.value && !api.getGitHubReviewHistory)) {
    checkpointHistory.value = { key, state: "unavailable" };
    return;
  }
  const controller = new AbortController();
  let requestId: string | undefined;
  if (!isGitLab.value && api.cancelGitHubCheckDetail) requestId = crypto.randomUUID();
  onCleanup(() => {
    controller.abort();
    if (requestId) void api.cancelGitHubCheckDetail?.(requestId).catch(() => undefined);
  });
  checkpointHistory.value = { key, state: "checking" };
  try {
    let result: GitHubReviewHistoryResult | GitLabReviewHistoryResult;
    if (isGitLab.value) {
      result = await api.getGitLabReviewHistory!(gitLabReviewHistorySchema.parse(request), controller.signal);
    } else {
      result = await api.getGitHubReviewHistory!(
        { ...gitHubReviewHistorySchema.parse(request), ...(requestId && { requestId }) },
        controller.signal,
      );
    }
    if (!controller.signal.aborted) checkpointHistory.value = { key, ...result };
  } catch {
    if (!controller.signal.aborted) checkpointHistory.value = { key, state: "unavailable" };
  }
});
const checkpointHistoryState = computed(() => {
  const saved = savedCheckpoint.value;
  const current = currentCheckpoint.value;
  if (!saved || !current) return "unavailable";
  if (isGitLab.value) {
    if (saved.baseSha !== current.baseSha) return "base-changed";
    if (saved.headSha === current.headSha) {
      return !saved.mergeBaseSha || saved.mergeBaseSha === current.mergeBaseSha ? "verified" : "merge-base-changed";
    }
    const history = checkpointHistory.value;
    if (!history || history.key !== checkpointHistoryKey.value) return "unavailable";
    if (history.state === "verified" && saved.mergeBaseSha && history.mergeBaseSha !== saved.mergeBaseSha) {
      return "merge-base-changed";
    }
    return history.state;
  }
  if (saved.baseSha !== current.baseSha) return "base-changed";
  if (saved.mergeBaseSha && current.mergeBaseSha && saved.mergeBaseSha !== current.mergeBaseSha) {
    return "merge-base-changed";
  }
  if (saved.headSha === current.headSha) return "verified";
  if (isGitea.value) {
    // The pinned current PR's commit list can prove ancestry if it still contains the reviewed head.
    return detail.value?.commits?.some((commit: { id: string }) => commit.id === saved.headSha)
      ? "verified"
      : "unavailable";
  }
  const history = checkpointHistory.value;
  if (!history || history.key !== checkpointHistoryKey.value) return "unavailable";
  if (history.state === "verified" && saved.mergeBaseSha && history.mergeBaseSha !== saved.mergeBaseSha) {
    return "merge-base-changed";
  }
  return history.state;
});
const checkpointHistoryHint = computed(
  () =>
    ({
      checking: checkpointHistoryCheckingText(),
      rewritten: "The current revision does not build on the one you marked reviewed. All files are visible.",
      "merge-base-changed": "The merge base changed since my review. All files are visible.",
      "base-changed": "The base revision changed since my review. All files are visible.",
      unavailable: checkpointHistoryUnavailableText(),
      verified: "",
    })[checkpointHistoryState.value],
);

function checkpointHistoryCheckingText(): string {
  if (isGitLab.value) return "Verifying GitLab revision history…";
  return "Verifying GitHub revision history…";
}

function checkpointHistoryUnavailableText(): string {
  if (isGitea.value) return "Gitea revision history could not be verified. All files are visible.";
  if (isGitLab.value) return "GitLab revision continuity could not be verified. All files are visible.";
  return "GitHub revision history could not be verified. All files are visible.";
}

const checkpointThreadChanges = computed(() => {
  if (!savedCheckpoint.value || !checkpointKey.value) return undefined;
  const saved = savedCheckpoint.value;
  const threads = allThreads.value as ReviewCheckpointThread[];
  const paths = new Set(saved.files.flatMap((file) => [file.path, file.previousPath].filter(Boolean)));
  return compareReviewCheckpointThreads(
    saved,
    saved.scope === "selected-files"
      ? threads.filter((thread) => paths.has(normalizeReviewPath(thread.filePath)))
      : threads,
  );
});

const checkpointComparison = computed(() => {
  if (!savedCheckpoint.value || !currentCheckpoint.value) return undefined;
  const previousThreads = new Map(savedCheckpoint.value.threads.map((thread) => [thread.id, thread.stamp]));
  const attention = new Set(
    checkpointThreads.value
      .filter((thread) => thread.active || previousThreads.get(thread.id) !== thread.stamp)
      .map((thread) => thread.path),
  );
  for (const draft of allDrafts.value as ReviewBridgeDraft[]) {
    if (draft.filePath) attention.add(normalizeReviewPath(draft.filePath));
  }
  // An active thread anchored to a previous path still belongs to the renamed file.
  for (const file of (detail.value?.changedFiles ?? []) as ReviewCheckpointFile[]) {
    if (file.previousPath && attention.has(file.previousPath)) attention.add(file.path);
  }
  if (
    detail.value?.githubThreadsPartial === true ||
    ((isGitLab.value || isGitea.value) && detail.value?.threadsPartial === true)
  ) {
    for (const file of currentCheckpoint.value.files) attention.add(file.path);
  }
  return compareReviewCheckpoint(
    savedCheckpoint.value,
    currentCheckpoint.value,
    attention,
    checkpointHistoryState.value === "verified",
  );
});

const checkpointUnavailableMessage = computed(() => {
  if (!isGitLab.value) {
    return "The current GitHub file list could not be verified against the revision you marked reviewed.";
  }
  if (detail.value?.diffPartial === true) return "GitLab returned an incomplete diff. All files remain visible.";
  if (!detail.value?.diffRefs?.headSha || !detail.value?.diffRefs?.startSha) {
    return "GitLab has not prepared revision refs for this merge request. All files remain visible.";
  }
  return "GitLab did not return a complete file diff for this revision. All files remain visible.";
});

const visibleReviewTreeFiles = computed(() => {
  const comparison = showCheckpointChanges.value && !reviewCommitFilter.value && checkpointComparison.value;
  return comparison
    ? reviewTreeFiles.value.filter((file: { path: string }) => comparison.visible.has(file.path))
    : reviewTreeFiles.value;
});

function saveReviewCheckpoint() {
  const key = checkpointKey.value;
  const checkpoint = currentCheckpoint.value;
  if (!key || !checkpoint || reviewCommitFilter.value) return;
  const history = checkpointHistory.value;
  const saved =
    history?.state === "verified" && history.key === checkpointHistoryKey.value
      ? { ...checkpoint, mergeBaseSha: history.mergeBaseSha }
      : checkpoint;
  try {
    writeReviewCheckpoint(key, { ...saved, savedAt: Date.now() });
  } catch (error) {
    checkpointMessage.value = "Could not save your local review checkpoint.";
    rlog("warn", "[review] could not save the local review checkpoint", { message: userFacingMessage(error, "") });
  }
}

function latestReviewBridgeDraft(commentKey: string): ReviewBridgeDraft | null {
  return (
    ((reviewBridge.value.drafts || []) as ReviewBridgeDraft[]).find((draft) => draft.commentKey === commentKey) || null
  );
}

const inlineReviewAnnotations = computed(() => {
  const selectedPath = normalizeReviewPath(reviewUi.value?.reviewSelectedFile);
  if (!selectedPath) return { lines: [], fileLevel: [] };
  const annotations: Array<{
    id: string;
    line: number | null;
    side: "old" | "new";
    title: string;
    stale: boolean;
    fallbackLabel?: string;
    actions?: Array<{
      label: string;
      title: string;
      disabled?: boolean;
      placement?: "entry";
      destructive?: boolean;
      run: () => void | Promise<void>;
    }>;
    entries: Array<{
      author: string;
      body: string;
      draft?: boolean;
      status?: string;
      actions?: Array<{ label: string; title: string; disabled?: boolean; run: () => void | Promise<void> }>;
    }>;
  }> = [];
  const diffPath = normalizeReviewPath(reviewUi.value?.reviewFileDiffPreview?.path);
  const payload = diffPath === selectedPath && !monacoDiffLoading.value ? monacoDiffPayload.value : null;

  for (const thread of (allThreads.value || []) as ReviewThread[]) {
    if (normalizeReviewPath(thread.filePath) !== selectedPath) continue;
    const line = thread.lineStart == null ? null : Number(thread.lineStart);
    const side = thread.lineSide === "old" || thread.side === "LEFT" ? "old" : "new";
    const entries: Array<{
      author: string;
      body: string;
      draft?: boolean;
      status?: string;
      actions?: Array<{ label: string; title: string; run: () => void | Promise<void> }>;
    }> = (thread.comments || []).map((comment) => ({
      author: String(comment.author?.displayName || comment.author?.login || "Unknown author"),
      body: String(comment.content || comment.body || ""),
    }));
    const threadDrafts = draftsByThread(thread) || [];
    const threadCommentKey = threadToCommentKey.value.get(String(thread.id)) || "";
    const latestThreadDraft = latestReviewBridgeDraft(threadCommentKey);
    const editableThreadDraft =
      threadDrafts[0] && threadDrafts[0].draftId === latestThreadDraft?.draftId ? threadDrafts[0] : null;
    for (const draft of threadDrafts) {
      const actions: Array<{ label: string; title: string; disabled?: boolean; run: () => void | Promise<void> }> = [];
      if (draft === editableThreadDraft && draft.status !== "synced") {
        actions.push({
          label: "Edit",
          title: "Edit this draft reply",
          disabled: inlineCommentBusy.value,
          run: () => editReviewDraft(threadCommentKey, editableThreadDraft, "Edit draft reply"),
        });
      }
      actions.push({
        label: "Delete",
        title: "Permanently delete this draft reply",
        disabled: inlineCommentBusy.value,
        run: () => deleteReviewDraft(String(draft.draftId || "")),
      });
      entries.push({
        author: String(draft.authorAgent || ""),
        body: String(draft.body || ""),
        draft: true,
        status: String(draft.status || "Draft"),
        actions,
      });
    }
    if (!entries.length) continue;
    const lineCountText = side === "old" ? payload?.leftContent : payload?.rightContent;
    const lineCount = typeof lineCountText === "string" ? lineCountText.split(/\r?\n/).length : null;
    const outOfRange = line != null && lineCount != null && line > lineCount;
    const stale = !!thread.lineIsStale || outOfRange;
    const index = threadIndex(thread);
    annotations.push({
      id: `thread:${thread.id}`,
      line: Number.isInteger(line) && line! >= 0 ? line : null,
      side,
      title: `${index ? `#${index}` : `Thread #${thread.id}`} · ${String(thread.status || "comment")}`,
      stale,
      actions: [
        {
          label: "Reply",
          title: "Write a reply saved as a local draft",
          disabled: inlineCommentBusy.value,
          run: () => openReviewReply(thread),
        },
      ],
      entries,
    });
  }

  for (const comment of draftComments.value || []) {
    const payloadData = comment.payload || {};
    if (normalizeReviewPath(payloadData.filePath) !== selectedPath || comment.remoteThreadId != null) continue;
    const line = payloadData.lineNumber == null ? null : Number(payloadData.lineNumber);
    const drafts = draftsByComment(comment) || [];
    const latestLocalDraft = latestReviewBridgeDraft(comment.commentKey);
    const editableLocalDraft = drafts[0] && drafts[0].draftId === latestLocalDraft?.draftId ? drafts[0] : null;
    const entries: Array<{
      author: string;
      body: string;
      draft?: boolean;
      status?: string;
      actions?: Array<{ label: string; title: string; disabled?: boolean; run: () => void | Promise<void> }>;
    }> = drafts.map((draft: ReviewBridgeDraft) => ({
      author: String(draft.authorAgent || comment.authorAgent || "Unknown author"),
      body: String(draft.body || ""),
      draft: true,
      status: String(draft.status || comment.status || "Draft"),
      actions: [
        ...(draft === editableLocalDraft && draft.status !== "synced"
          ? [
              {
                label: "Edit",
                title: "Edit this draft",
                disabled: inlineCommentBusy.value,
                run: () => editReviewDraft(comment.commentKey, editableLocalDraft, "Edit draft"),
              },
            ]
          : []),
      ],
    }));
    if (!entries.length && comment.summary) {
      entries.push({
        author: String(comment.authorAgent || "Unknown author"),
        body: String(comment.summary),
        actions: latestLocalDraft
          ? []
          : [
              {
                label: "Add draft",
                title: "Write a draft reply",
                disabled: inlineCommentBusy.value,
                run: () => editReviewDraft(comment.commentKey, null, "Add draft"),
              },
            ],
      });
    }
    if (!entries.length) continue;
    annotations.push({
      id: `draft:${comment.commentKey}`,
      line: Number.isInteger(line) && line! >= 0 ? line : null,
      side: payloadData.lineSide === "old" ? "old" : "new",
      title: `#${comment.displayIndex || "Draft"} · ${String(comment.status || "draft")}`,
      stale: false,
      actions: [
        {
          label: "Delete comment",
          title: "Permanently delete this comment and its drafts",
          disabled: inlineCommentBusy.value,
          placement: "entry",
          destructive: true,
          run: () => deleteReviewComment(comment.commentKey),
        },
      ],
      entries,
    });
  }

  return {
    lines: annotations.filter((annotation) => annotation.line != null && !annotation.stale),
    fileLevel: annotations.filter((annotation) => annotation.line == null || annotation.stale),
  };
});

function editReviewDraft(commentKey: string, draft: ReviewBridgeDraft | null, title: string) {
  appStore.openDialog("TextAreaDialog", {
    eyebrow: "Review Bridge",
    title,
    label: "Draft reply",
    value: draft?.body || "",
    placeholder: "Write the draft...",
    submitLabel: draft ? "Save draft" : "Create draft",
    onCancel: () => appStore.closeDialog(),
    onSubmit: async (content: string) => {
      const saved = await notifications.runWithToast("Save draft failed", async () => {
        await appStore.saveReviewBridgeDraft({
          prKey: prKey.value,
          commentKey,
          body: content,
          authorAgent: "human",
        });
        await appStore.queueReviewBridgeDraft(prKey.value, undefined, commentKey);
      });
      if (saved) appStore.closeDialog();
    },
  });
}

// Inline comments: Azure anchors on either side; GitHub has no native inline drafts here; GitLab needs the diff refs
// of the newest version and a file GitLab actually shows (not too large / collapsed).
const gitlabRangeSupported = computed(() => detail.value?.inlineRangeSupported === true);
const gitlabDiffRefs = computed(() => (gitlabTools.value ? detail.value?.diffRefs : null));
const selectedReviewPath = computed(() => normalizeReviewPath(reviewUi.value?.reviewSelectedFile));
const selectedInlineBlockReason = computed(() =>
  gitlabTools.value
    ? reviewCommitFilter.value
      ? "Switch to the full merge request diff to add an inline comment."
      : gitlabInlineBlockReason(detail.value, selectedReviewPath.value)
    : "",
);
const selectedFileBadges = computed(() =>
  gitlabTools.value ? gitlabFileBadges(gitlabFileFlags(detail.value, selectedReviewPath.value)) : [],
);
// Read defensively: `diffPartial` / `threadsPartial` are set by the GitLab detail only.
const gitlabPartialNotice = computed(() => {
  const parts: string[] = [];
  if (detail.value?.diffPartial === true) parts.push("the list of changed files");
  if (detail.value?.threadsPartial === true) parts.push("the discussions");
  return parts.length
    ? `Incomplete: ${parts.join(" and ")} could not be read in full from GitLab, so something may be missing. Open the merge request on GitLab for the full picture.`
    : "";
});
const inlineCommentsAllowed = computed(() => {
  const mode = paneShape.value?.inlineComments;
  if (mode === "unless-blocked") return !selectedInlineBlockReason.value;
  return mode === "always";
});

const repoChipText = computed(() => {
  const d = detail.value;
  if (!paneShape.value) return "";
  if (paneShape.value.repoFullName) return String(d?.repository?.fullName || "");
  return `${d?.project?.name} / ${d?.repository?.name}`;
});

function createInlineReviewDraft(location: { line: number; side: "old" | "new"; startLine?: number }) {
  if (inlineCommentBusy.value || !Number.isInteger(location.line) || location.line < 1) return;
  // GitHub drafts come from its own patch view; the other providers use the Monaco diff and their own rules.
  if (!isGitHub.value && !inlineCommentsAllowed.value) {
    if (gitlabTools.value && selectedInlineBlockReason.value) {
      notifications.showError("Cannot comment on this file", selectedInlineBlockReason.value);
    }
    return;
  }
  const targetPrKey = prKey.value;
  let revision = null as NonNullable<typeof detail.value>["githubDiffRevision"] | null;
  if (isGitHub.value) revision = detail.value?.githubDiffRevision;
  let filePath = normalizeReviewPath(reviewUi.value?.reviewSelectedFile);
  if (isGitHub.value) {
    if (draftToReanchor.value && !revision) {
      // Move mode must never stay armed while clicks do nothing.
      draftToReanchor.value = null;
      notifications.showError("Could not move the draft anchor", "Refresh the review, then move the draft again.");
      return;
    }
    if (!selectedGitHubFile.value || !revision || reviewCommitFilter.value) return;
    filePath = selectedGitHubFile.value.path;
  } else {
    const payload = monacoDiffPayload.value;
    if (
      !filePath ||
      monacoDiffLoading.value ||
      !payload ||
      normalizeReviewPath(reviewUi.value?.reviewFileDiffPreview?.path) !== filePath
    )
      return;
    const content = location.side === "old" ? payload.leftContent : payload.rightContent;
    if (typeof content !== "string" || location.line > content.split(/\r?\n/).length) return;
  }
  const expectedGitLabDiffRefs = gitlabDiffRefs.value;
  const gitlabFile = expectedGitLabDiffRefs ? gitlabFileFlags(detail.value, filePath) : null;
  const multiLine = location.startLine != null && location.startLine < location.line;
  const useRangeFallback = Boolean(expectedGitLabDiffRefs && multiLine && !gitlabRangeSupported.value);
  const rangeNote = useRangeFallback
    ? ` GitLab posts this on line ${location.line} and quotes lines ${location.startLine}–${location.line} in the text.`
    : "";
  if (revision && draftToReanchor.value) {
    void moveGitHubDraftAnchor(filePath, location, revision);
    return;
  }
  const { accountId, profileId, repositoryId, apiOrigin } = revision || {};
  const identity =
    accountId && profileId && repositoryId && apiOrigin ? { accountId, profileId, repositoryId, apiOrigin } : undefined;
  const saveDraft = async (body: string) => {
    if (inlineCommentBusy.value) return;
    inlineCommentBusy.value = true;
    try {
      const result = await notifications.runWithToast("Create draft failed", () =>
        appStore.createReviewBridgeDraftComment({
          prKey: targetPrKey,
          body,
          filePath,
          lineNumber: location.line,
          lineSide: location.side,
          authorAgent: "human",
          autoQueue: !revision,
          ...(expectedGitLabDiffRefs && {
            expectedGitLabDiffRefs,
            anchor: {
              oldPath: gitlabFile?.oldPath || filePath,
              newPath: gitlabFile?.newPath || filePath,
              ...(location.side === "old"
                ? { side: "left" as const, oldLine: location.line }
                : { side: "right" as const, newLine: location.line }),
              ...(multiLine && { lineRange: { startLine: location.startLine!, endLine: location.line } }),
            },
          }),
          ...(revision && {
            expectedGitHubRevision: { headSha: revision.headSha, baseSha: revision.baseSha },
            ...(identity && { expectedGitHubIdentity: identity }),
            ...(revision.mergeBaseSha && { expectedGitHubMergeBaseSha: revision.mergeBaseSha }),
            startLine: location.startLine,
          }),
        }),
      );
      if (result) appStore.closeDialog();
    } finally {
      inlineCommentBusy.value = false;
    }
  };
  const canSuggest = !!revision && location.side === "new";
  const lineText =
    multiLine && !useRangeFallback ? `lines ${location.startLine}–${location.line}` : `line ${location.line}`;
  appStore.openDialog("TextAreaDialog", {
    eyebrow: "Review Bridge",
    title: "Add draft comment",
    label: `Comment on ${filePath} · ${lineText} (${location.side === "old" ? "original" : "modified"})${rangeNote}`,
    placeholder: canSuggest
      ? "Write a comment or enter replacement code for a suggestion..."
      : "Write your review comment...",
    submitLabel: "Create draft",
    onCancel: () => appStore.closeDialog(),
    onSubmit: saveDraft,
    ...(canSuggest && {
      secondarySubmitLabel: "Create suggestion draft",
      preserveSecondaryWhitespace: true,
      onSecondarySubmit: (replacement: string) => {
        const fenceLength = (replacement.match(/`+/g) || []).reduce(
          (length, run) => Math.max(length, run.length + 1),
          3,
        );
        const fence = "`".repeat(fenceLength);
        return saveDraft(`${fence}suggestion\n${replacement}\n${fence}`);
      },
    }),
  });
}

function openReviewReply(thread: ReviewThread) {
  appStore.openDialog("TextAreaDialog", {
    eyebrow: "Review Bridge",
    title: "Reply to thread",
    label: "Reply",
    placeholder: "Write your reply...",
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
            threadId: thread.id,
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

async function deleteReviewDraft(draftId: string) {
  if (!draftId) return;
  if (inlineCommentBusy.value) return;
  inlineCommentBusy.value = true;
  try {
    await notifications.runWithToast("Delete draft failed", () =>
      appStore.deleteReviewBridgeDraft(prKey.value, draftId),
    );
  } finally {
    inlineCommentBusy.value = false;
  }
}

async function deleteReviewComment(commentKey: string) {
  if (inlineCommentBusy.value) return;
  inlineCommentBusy.value = true;
  try {
    await notifications.runWithToast("Delete comment failed", () =>
      appStore.deleteReviewBridgeComment(prKey.value, commentKey),
    );
  } finally {
    inlineCommentBusy.value = false;
  }
}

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

// GitLab: "Send as review" form and the per-step result of the last publish. The steps are the backend's own journal
// of the operation (`publishOperations` of the review bridge), so a partial failure stays visible after a reload and a
// retry never re-reports a comment that already went out.
const sendReviewOpen = ref(false);
const publishResultOpen = ref(false);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const publishOperations = computed<any[]>(() => (gitlabTools.value ? reviewBridge.value.publishOperations || [] : []));
const recoverableReview = computed(() => gitlabRecoverableReview(publishOperations.value));
const shownPublishOperation = computed(() =>
  publishResultOpen.value ? (publishOperations.value[0] ?? null) : recoverableReview.value,
);
const gitlabApprovedByMe = computed(() => detail.value?.reviewerSummary?.myState === "approved");
function closePublishPanel() {
  if (sendReviewOpen.value) sendReviewOpen.value = false;
  else publishResultOpen.value = false;
}
/** "Send as review": one backend operation; resolves with its per-step result and rejects when it could not run. */
async function submitGitLabReview(input: {
  decision: "none" | "approve" | "request_changes";
  expectedSha: string;
}): Promise<{ review?: GitLabPublishOperationView }> {
  publishResultOpen.value = true;
  return appStore.gitlabSubmitReview(props.workspaceId, input);
}
async function recoverGitLabReview(
  action: "finish" | "discard",
  operationId: string,
): Promise<{ review?: GitLabPublishOperationView }> {
  publishResultOpen.value = true;
  return action === "finish"
    ? appStore.gitlabFinishReview(props.workspaceId, operationId)
    : appStore.gitlabDiscardReview(props.workspaceId, operationId);
}

const queuedGitHubInlineLocations = computed(() => {
  if (!isGitHub.value) return [];
  const queuedCommentKeys = new Set(
    (syncQueue.value as Array<{ status: string; commentKey?: string }>)
      .filter((entry) => entry.status === "pending" || entry.status === "failed")
      .map((entry) => entry.commentKey),
  );
  return draftComments.value.flatMap((comment) => {
    const path = comment.payload?.filePath;
    const line = comment.payload?.lineNumber;
    if (!queuedCommentKeys.has(comment.commentKey) || comment.remoteThreadId != null || (!path && line == null)) {
      return [];
    }
    return [path ? `${path}${line == null ? "" : `:${line}`}` : `Line ${line}`];
  });
});

async function handlePushAndPublish() {
  const scope = githubReviewScope.value;
  busyAction.value = "pushPublish";
  toolbarError.value = "";
  pushPublishSuccess.value = "";
  try {
    const inlineLocations = queuedGitHubInlineLocations.value;
    if (aheadCount.value > 0 && inlineLocations.length) {
      const shown = inlineLocations.slice(0, 5);
      const remaining = inlineLocations.length - shown.length;
      const confirmed = await appStore.confirmInApp({
        title: "Push with queued GitHub inline drafts?",
        message: [
          "Pushing changes the pull request revision. The following drafts may need a new anchor. Use Move anchor on them before publishing:",
          ...shown,
          ...(remaining > 0 ? [`And ${remaining} more.`] : []),
        ].join("\n"),
        confirmLabel: "Push & publish",
      });
      if (!confirmed || scope !== githubReviewScope.value) return;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const outcome: any = await appStore.pushAndPublishReview(props.workspaceId, { force: pushNeedsForce.value });
    if (scope !== githubReviewScope.value) return;
    if (gitlabTools.value) publishResultOpen.value = true;
    if (outcome?.status === "cancelled") {
      pushPublishSuccess.value = String(outcome.message || "Cancelled — nothing was pushed.");
      return;
    }
    const push = outcome?.push;
    if (!push || push.status === "blocked" || push.status === "confirm-required") {
      // Nothing was pushed and nothing was published: say why, with the way out.
      const publishHint =
        pendingSyncCount.value > 0
          ? `No comments were published. To publish the ${pendingSyncCount.value} queued comment${pendingSyncCount.value !== 1 ? "s" : ""} without pushing, use Publish only.`
          : "";
      toolbarError.value =
        [push?.message, push?.guidance, publishHint].filter(Boolean).join(" ") || "Push was not performed.";
      return;
    }
    const publish = outcome.publish || { attempted: false, published: [], failed: [] };
    const parts = [];
    if (push.status === "pushed") parts.push(String(push.message || "Pushed"));
    else parts.push("Push completed (no new commits)");
    const published = publish.published?.length || 0;
    if (published > 0) parts.push(`${published} comment${published !== 1 ? "s" : ""} published`);
    pushPublishSuccess.value =
      parts.join(", ").replace(/\.$/, "") +
      "." +
      (push.baselineWarning ? ` Warning: ${push.baselineWarning}` : "") +
      (outcome.refreshWarning ? ` ${outcome.refreshWarning}` : "");
    const failed = publish.failed || [];
    if (failed.length) {
      // The push (and any comment already posted) stands: never repeat them.
      // Each failed comment stays queued and is reported on its own.
      toolbarError.value = `Push succeeded, but ${failed.length} comment${failed.length !== 1 ? "s" : ""} could not be published: ${failed
        .map((entry: { error: string }) => readableGitHubFailure(entry.error))
        .join("; ")}`;
    }
  } catch (error) {
    // Push itself failed (before any publishing)
    if (scope === githubReviewScope.value)
      toolbarError.value = readableGitHubFailure(userFacingMessage(error, "Push failed."));
  } finally {
    busyAction.value = "";
  }
}

const showGitHubInlineReview = computed(
  () => isGitHub.value && typeof appStore.getApi()?.syncGitHubInlineReview === "function",
);
const batchReviewOpen = ref(false);
const batchSelectedDraftIds = ref<string[]>([]);
const batchReviewEvent = ref<"COMMENT" | "APPROVE" | "REQUEST_CHANGES">("COMMENT");
const batchReviewBody = ref("");
const batchReviewOptions = [
  { value: "COMMENT", label: "Comment" },
  { value: "APPROVE", label: "Approve" },
  { value: "REQUEST_CHANGES", label: "Request changes" },
];

watch(prKey, () => {
  batchReviewOpen.value = false;
  batchSelectedDraftIds.value = [];
  batchReviewEvent.value = "COMMENT";
  batchReviewBody.value = "";
});

watch(githubReviewScope, () => {
  batchReviewOpen.value = false;
  batchSelectedDraftIds.value = [];
});

const batchInlineDrafts = computed(() => {
  if (!showGitHubInlineReview.value) return [];
  const comments = new Map(draftComments.value.map((comment) => [comment.commentKey, comment]));
  const drafts = new Map(
    ((reviewBridge.value.drafts || []) as ReviewBridgeDraft[]).map((draft) => [draft.draftId, draft]),
  );
  const queue = syncQueue.value as Array<{
    status: string;
    commentKey?: string;
    updatedAt?: string;
    payload?: { draftId?: string };
  }>;
  return queue.flatMap((entry) => {
    if ((entry.status !== "pending" && entry.status !== "failed") || !entry.commentKey || !entry.updatedAt) return [];
    const comment = comments.get(entry.commentKey);
    const anchor = comment?.payload?.githubDiffAnchor;
    const draft = drafts.get(entry.payload?.draftId);
    if (
      !draft?.draftId ||
      !draft.updatedAt ||
      !draft.body?.trim() ||
      anchor?.version !== 1 ||
      comment?.remoteThreadId != null ||
      comment?.payload?.anchorStale
    )
      return [];
    return [
      {
        selection: { draftId: draft.draftId, draftUpdatedAt: draft.updatedAt, queueUpdatedAt: entry.updatedAt },
        body: draft.body,
        location: `${anchor.path}:${anchor.startLine == null ? "" : `${anchor.startLine}–`}${anchor.line} (${anchor.side === "old" ? "original" : "modified"})`,
      },
    ];
  });
});

const batchSelectedDrafts = computed(() => {
  const selectedIds = new Set(batchSelectedDraftIds.value);
  return batchInlineDrafts.value.filter(({ selection }) => selectedIds.has(selection.draftId));
});

async function submitGitHubInlineReview() {
  const key = prKey.value;
  const scope = githubReviewScope.value;
  const event = batchReviewEvent.value;
  const body = batchReviewBody.value;
  const drafts = batchSelectedDrafts.value;
  if (
    !showGitHubInlineReview.value ||
    busyAction.value ||
    gitOperationRunning.value ||
    !drafts.length ||
    (event === "REQUEST_CHANGES" && !body)
  )
    return;

  busyAction.value = "batchReview";
  toolbarError.value = "";
  pushPublishSuccess.value = "";
  try {
    const decision = batchReviewOptions.find(({ value }) => value === event)?.label ?? event;
    const confirmed = await appStore.confirmInApp({
      title: `Submit GitHub review · ${decision}?`,
      message: [body, ...drafts.map((draft) => [draft.location, draft.body].join("\n"))].filter(Boolean).join("\n\n"),
      confirmLabel: "Submit review",
    });
    if (!confirmed || scope !== githubReviewScope.value || !showGitHubInlineReview.value) return;
    await appStore.syncGitHubInlineReview({
      prKey: key,
      event,
      body: body || undefined,
      selection: drafts.map(({ selection }) => selection),
    });
    if (scope !== githubReviewScope.value) return;
    batchReviewOpen.value = false;
    batchSelectedDraftIds.value = [];
    batchReviewEvent.value = "COMMENT";
    batchReviewBody.value = "";
    pushPublishSuccess.value = "GitHub review submitted.";
  } catch (error) {
    if (scope === githubReviewScope.value)
      toolbarError.value = readableGitHubFailure(userFacingMessage(error, "Could not submit GitHub review."));
  } finally {
    busyAction.value = "";
  }
}

async function handlePublish() {
  busyAction.value = "publish";
  toolbarError.value = "";
  pushPublishSuccess.value = "";
  try {
    if (gitlabTools.value) publishResultOpen.value = true;
    await appStore.syncReviewBridgePullRequest(prKey.value);
  } catch (error) {
    toolbarError.value = readableGitHubFailure(userFacingMessage(error, "Publish failed."));
  } finally {
    busyAction.value = "";
  }
}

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

const gitHubDiffPreferencesKey = "strideterm-github-review-diff-v1";
function loadGitHubDiffPreferences() {
  try {
    const saved = JSON.parse(localStorage.getItem(gitHubDiffPreferencesKey) || "{}");
    return {
      split: saved?.split === true,
      hideWhitespace: saved?.hideWhitespace === true,
      wrap: typeof saved?.wrap === "boolean" ? saved.wrap : undefined,
    };
  } catch {
    return { split: false, hideWhitespace: false, wrap: undefined };
  }
}
const gitHubDiffPreferences = loadGitHubDiffPreferences();
const splitGitHubDiff = ref(gitHubDiffPreferences.split);
const hideGitHubWhitespace = ref(gitHubDiffPreferences.hideWhitespace);
const wrapGitHubDiff = ref(gitHubDiffPreferences.wrap);
watch([splitGitHubDiff, hideGitHubWhitespace, wrapGitHubDiff], ([split, hideWhitespace, wrap]) => {
  try {
    localStorage.setItem(gitHubDiffPreferencesKey, JSON.stringify({ split, hideWhitespace, wrap }));
  } catch {
    // The preference still applies in this pane if storage is unavailable.
  }
});
const hostedGitHubFilePath = ref("");
const selectedGitHubFile = computed(() => {
  if (!isGitHub.value || !detail.value?.githubDiffRevision || !hostedGitHubFilePath.value) return null;
  return detail.value.changedFiles?.find((file: { path: string }) => file.path === hostedGitHubFilePath.value) || null;
});
const fileViewedBusy = ref(false);
async function toggleGitHubFileViewed() {
  const file = selectedGitHubFile.value;
  const revision = detail.value?.githubDiffRevision;
  if (fileViewedBusy.value || !file?.viewerViewedState || !revision || reviewCommitFilter.value) return;
  fileViewedBusy.value = true;
  try {
    await notifications.runWithToast("Update GitHub file viewed state failed", () =>
      appStore.setGitHubFileViewed({
        prKey: prKey.value,
        path: file.path,
        headSha: revision.headSha,
        baseSha: revision.baseSha,
        viewed: file.viewerViewedState !== "VIEWED",
      }),
    );
  } finally {
    fileViewedBusy.value = false;
  }
}

const selectedGitHubFileThreads = computed(() => {
  const file = selectedGitHubFile.value;
  if (!file) return [];
  return (allThreads.value as ReviewThread[])
    .filter((thread) => thread.filePath === file.path)
    .map((thread) => {
      const root = thread.comments?.find((comment) => comment.id === thread.id) || thread.comments?.[0];
      const side = thread.lineSide === "old" || thread.side === "LEFT" ? "Original" : "Modified";
      const location = thread.lineStart == null ? "File comment" : `${side} line ${thread.lineStart}`;
      return {
        id: thread.id,
        location: thread.lineIsStale ? `${location} · older context` : location,
        preview: (root?.content || root?.body || "").trim().split(/\r?\n/, 1)[0].slice(0, 100),
      };
    });
});

const draftToReanchor = ref<{ prKey: string; commentKey: string; draftId: string; draftUpdatedAt: string } | null>(
  null,
);

function startGitHubDraftAnchorMove(commentKey: string, draftId: string, draftUpdatedAt: string) {
  if (!isGitHub.value || inlineCommentBusy.value || !commentKey || !draftId) return;
  if (!draftUpdatedAt) {
    notifications.showError("Could not move the draft anchor", "Refresh the review, then move the draft again.");
    return;
  }
  draftToReanchor.value = { prKey: prKey.value, commentKey, draftId, draftUpdatedAt };
  reviewCommitFilter.value = "";
  gitUiStore.reviewSwitchTab(props.workspaceId, "files");
}

const selectedGitHubFileDrafts = computed(() => {
  const file = selectedGitHubFile.value;
  const revision = detail.value?.githubDiffRevision;
  if (!file || !revision) return [];

  return draftComments.value.flatMap((comment) => {
    const payload = comment.payload;
    const path = normalizeReviewPath(payload?.filePath);
    if (!path || comment.remoteThreadId != null || (path !== file.path && path !== file.previousPath)) return [];
    const draft = latestReviewBridgeDraft(comment.commentKey);
    if (!draft || draft.status === "synced") return [];

    const anchor = payload.githubDiffAnchor;
    const line = Number(payload.lineNumber);
    const side: "old" | "new" = payload.lineSide === "old" ? "old" : "new";
    const lineLabel = side === "old" ? "Original" : "Modified";
    const hasLine = Number.isSafeInteger(line) && line > 0;
    const matchesRevision =
      payload.anchorStale !== true &&
      anchor?.version === 1 &&
      anchor.prKey === prKey.value &&
      anchor.path === file.path &&
      (anchor.fileFingerprint === undefined || anchor.fileFingerprint === file.reviewFileFingerprint) &&
      anchor.line === line &&
      anchor.side === side &&
      !!revision.headSha &&
      anchor.headSha === revision.headSha &&
      !!revision.baseSha &&
      anchor.baseSha === revision.baseSha &&
      (anchor.mergeBaseSha === undefined || anchor.mergeBaseSha === revision.mergeBaseSha) &&
      !!revision.accountId &&
      anchor.accountId === revision.accountId &&
      !!revision.profileId &&
      anchor.profileId === revision.profileId &&
      !!revision.repositoryId &&
      anchor.repositoryId === revision.repositoryId &&
      !!revision.apiOrigin &&
      anchor.apiOrigin === revision.apiOrigin;

    return [
      {
        commentKey: comment.commentKey,
        body: draft.body,
        location: hasLine ? `${lineLabel} line ${line}` : "File draft",
        hasLine,
        move:
          hasLine &&
          ["draft", "ready-to-sync", "failed"].includes(draft.status ?? "") &&
          !(syncQueue.value as Array<{ commentKey?: string; status: string }>).some(
            (item) => item.commentKey === comment.commentKey && !["pending", "failed"].includes(item.status),
          ) &&
          typeof draft.draftId === "string" &&
          typeof draft.updatedAt === "string"
            ? {
                prKey: prKey.value,
                commentKey: String(comment.commentKey),
                draftId: draft.draftId,
                draftUpdatedAt: draft.updatedAt,
              }
            : null,

        target:
          hasLine && matchesRevision
            ? { filePath: file.path, line, side, stale: false, annotationId: `draft:${comment.commentKey}` }
            : null,
      },
    ];
  });
});

async function moveGitHubDraftAnchor(
  filePath: string,
  location: { line: number; side: "old" | "new"; startLine?: number },
  revision: {
    headSha: string;
    baseSha: string;
    mergeBaseSha?: string;
    accountId?: string;
    profileId?: string;
    repositoryId?: string;
    apiOrigin?: string;
  },
) {
  const draft = draftToReanchor.value;
  const { headSha, baseSha, mergeBaseSha, accountId, profileId, repositoryId, apiOrigin } = revision;
  if (
    !draft ||
    draft.prKey !== prKey.value ||
    !headSha ||
    !baseSha ||
    !accountId ||
    !profileId ||
    !repositoryId ||
    !apiOrigin
  ) {
    // Move mode must never stay armed while clicks do nothing.
    if (draft && draft.prKey === prKey.value) {
      draftToReanchor.value = null;
      notifications.showError("Could not move the draft anchor", "Refresh the review, then move the draft again.");
    }
    return;
  }

  inlineCommentBusy.value = true;
  try {
    const lines = location.startLine ? `lines ${location.startLine}–${location.line}` : `line ${location.line}`;
    const confirmed = await appStore.confirmInApp({
      title: "Move GitHub draft anchor?",
      message: `${filePath} · ${lines} (${location.side === "old" ? "original" : "modified"})`,
      confirmLabel: "Move anchor",
    });
    if (!confirmed || draftToReanchor.value !== draft || prKey.value !== draft.prKey) return;
    const saved = await notifications.runWithToast("Move draft anchor failed", async () => {
      await appStore.createReviewBridgeDraftComment({
        prKey: draft.prKey,
        reanchor: {
          commentKey: draft.commentKey,
          draftId: draft.draftId,
          draftUpdatedAt: draft.draftUpdatedAt,
          filePath,
          lineNumber: location.line,
          lineSide: location.side,
          startLine: location.startLine,
          revision: {
            headSha,
            baseSha,
            accountId,
            profileId,
            repositoryId,
            apiOrigin,
            ...(mergeBaseSha && { mergeBaseSha }),
          },
        },
      });
      return true;
    });
    if (saved) draftToReanchor.value = null;
  } finally {
    inlineCommentBusy.value = false;
  }
}

watch(selectedGitHubFileDrafts, (drafts) => {
  const target = reviewCommentTarget.value;
  if (
    isGitHub.value &&
    target?.annotationId.startsWith("draft:") &&
    !drafts.some((draft) => draft.target?.annotationId === target.annotationId)
  ) {
    reviewCommentTarget.value = null;
  }
});

function openGitHubReviewThread(threadId: number) {
  const review = workspace.value?.review;
  if (!review?.connectionId || review.provider !== "github") return;
  appStore.requestReviewCommentFocus({
    workspaceId: props.workspaceId,
    profileId: String(workspace.value?.profileId || "default"),
    provider: "github",
    connectionId: review.connectionId,
    prKey: prKey.value,
    target: { kind: "github-review-comment", commentId: String(threadId) },
  });
}

watch(prKey, () => {
  draftToReanchor.value = null;
  hostedGitHubFilePath.value = "";
  reviewCommitFilter.value = "";
});

watch(githubReviewScope, () => {
  diffLoader.clear();
  gitUiStore.reviewClearFileDiff(props.workspaceId);
  reviewCommentTarget.value = null;
  hostedGitHubFilePath.value = "";
  draftToReanchor.value = null;
  reviewCommitFilter.value = "";
  pushPublishSuccess.value = "";
  toolbarError.value = "";
});

function onSelectFile(filePath: string) {
  reviewCommentTarget.value = null;
  // Strip leading / for git operations
  const normalized = String(filePath || "").replace(/^\//, "");
  hostedGitHubFilePath.value = "";
  if (isGitHub.value) hostedGitHubFilePath.value = normalized;
  if (selectedGitHubFile.value && !reviewCommitFilter.value) return;
  // Pass the PR target branch so the legacy unified-diff fallback uses the
  // correct base.
  const targetBranch = stripRef(pullRequest.value.targetRefName || "");
  gitUiStore.reviewSelectFileDiff(props.workspaceId, normalized, targetBranch);
  loadMonacoReviewDiff(normalized);
}

function openReviewCommentLocation(location: {
  filePath: string;
  line: number | null;
  side: "old" | "new";
  stale: boolean;
  annotationId: string;
}) {
  gitUiStore.reviewSwitchTab(props.workspaceId, "files");
  if (isGitHub.value) reviewCommitFilter.value = "";
  onSelectFile(location.filePath);
  if (isGitHub.value && location.annotationId.startsWith("draft:")) {
    const draft = selectedGitHubFileDrafts.value.find((item) => `draft:${item.commentKey}` === location.annotationId);
    reviewCommentTarget.value = draft?.target ?? { ...location, line: null, stale: true };
    return;
  }
  reviewCommentTarget.value = {
    line: location.line != null && Number.isInteger(location.line) && location.line >= 0 ? location.line : null,
    side: location.side === "old" ? "old" : "new",
    stale: location.stale,
    annotationId: location.annotationId,
  };
}

watch(reviewCommitFilter, () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sel = hostedGitHubFilePath.value || (reviewUi.value as any)?.reviewSelectedFile;
  if (sel && (reviewCommitFilter.value || !selectedGitHubFile.value)) onSelectFile(String(sel));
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
