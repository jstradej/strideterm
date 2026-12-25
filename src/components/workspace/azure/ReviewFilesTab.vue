<template>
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
              {{ checkpointComparison.changed.size }} changed · {{ checkpointComparison.removed }} no longer in the diff
              · {{ checkpointComparison.unverified.size }} unverified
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
            {{ checkpointComparison && showCheckpointChanges ? "No files need attention." : "No changed files found." }}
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
                <li v-for="draft in selectedGitHubFileDrafts" :key="draft.commentKey" class="review-diff-list__row">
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
          <p v-else-if="gitlabTools && !gitlabRangeSupported" class="git-card__hint" data-testid="gitlab-range-note">
            GitLab: a comment on several selected lines is posted on the last line, with the selected range quoted in
            the text.
          </p>
        </div>
      </Pane>
    </Splitpanes>
  </div>
</template>

<script setup lang="ts">
import { Splitpanes, Pane } from "splitpanes";
import GitChangeTree from "../git/GitChangeTree.vue";
import CustomSelect from "../../common/CustomSelect.vue";
import GitHubReviewPatch from "./GitHubReviewPatch.vue";
import ReviewFileDiffPreview from "./ReviewFileDiffPreview.vue";
import type { ComputedRef } from "vue";
import type { Loose } from "./review-pane-shapes.js";
import { useReviewPaneContext } from "./review-pane-context.js";

const context = useReviewPaneContext();
const {
  isNarrow,
  isPortrait,
  changedFiles,
  checkpointKey,
  reviewCommitFilter,
  currentCheckpoint,
  providerLabel,
  saveReviewCheckpoint,
  selectedCheckpointFile,
  saveSelectedCheckpointFile,
  checkpointComparison,
  showCheckpointChanges,
  checkpointThreadChanges,
  openCheckpointThreads,
  checkpointMessage,
  savedCheckpoint,
  checkpointUnavailableMessage,
  checkpointHistoryHint,
  isGitHub,
  visibleReviewTreeFiles,
  hostedGitHubFilePath,
  reviewUi,
  onSelectFile,
  gitlabTools,
  draftToReanchor,
  selectedGitHubFile,
  fileViewedBusy,
  toggleGitHubFileViewed,
  commitFilterOptions,
  selectedGitHubFileThreads,
  openGitHubReviewThread,
  selectedGitHubFileDrafts,
  openReviewCommentLocation,
  inlineCommentBusy,
  splitGitHubDiff,
  hideGitHubWhitespace,
  wrapGitHubDiff,
  reviewCommentTarget,
  createInlineReviewDraft,
  diffFileDir,
  diffFileName,
  selectedFileBadges,
  monacoDiffPayload,
  monacoDiffLoading,
  inlineReviewAnnotations,
  inlineCommentsAllowed,
  selectedInlineBlockReason,
  gitlabRangeSupported,
} = context;
// The pane renders this part only once the detail has loaded.
const detail = context.detail as ComputedRef<Loose>;
</script>

<style scoped src="./azure-review-pane.css"></style>

<style scoped>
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
  .review-diff-list__row,
  .review-diff-list__row--link {
    min-height: 34px;
  }

  /* Shares a row with Mark as viewed and fills it, instead of floating right. */
  .review-diff-toolbar__commit-select {
    --cs-width: 100%;
    flex: 1 1 200px;
    min-width: 0;
    max-width: none;
    margin-left: 0;
  }
}
</style>
