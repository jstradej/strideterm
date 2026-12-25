<template>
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

<script setup lang="ts">
import ReviewFileTree from "./ReviewFileTree.vue";
import ReviewFileDiffPreview from "./ReviewFileDiffPreview.vue";
import { useReviewPaneContext } from "./review-pane-context.js";

const context = useReviewPaneContext();
const {
  conflictInfo,
  busyAction,
  gitOperationRunning,
  handleRefresh,
  stripRef,
  pullRequest,
  conflictTreeFiles,
  reviewUi,
  onSelectFile,
  providerLabel,
  monacoDiffPayload,
  monacoDiffLoading,
} = context;
</script>
