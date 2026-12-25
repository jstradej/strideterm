<template>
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
        }}<span v-if="newCommentsCount" class="azure-tab__count" style="margin-left: 4px">{{ newCommentsCount }}</span>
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
</template>

<script setup lang="ts">
import type { ComputedRef } from "vue";
import type { Loose } from "./review-pane-shapes.js";
import { useReviewPaneContext } from "./review-pane-context.js";

const context = useReviewPaneContext();
const {
  prNounShort,
  prIdPrefix,
  pullRequest,
  repoChipText,
  checks,
  gitUiStore,
  workspaceId,
  pendingSyncCount,
  busyAction,
  gitOperationRunning,
  providerLabel,
  handleRefresh,
  newCommentsCount,
  aheadCount,
  pushPublishTitle,
  handlePushAndPublish,
  pushNeedsForce,
  pushPublishLabel,
  handlePublish,
  gitlabTools,
  sendReviewOpen,
  showGitHubInlineReview,
  batchInlineDrafts,
  batchReviewOpen,
  prNoun,
  openBrowser,
} = context;
// The pane renders this part only once the detail has loaded.
const detail = context.detail as ComputedRef<Loose>;
</script>
