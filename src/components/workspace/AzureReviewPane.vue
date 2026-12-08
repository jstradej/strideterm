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
          <span v-if="checks.failedCount" class="workspace-chip workspace-chip--alert"
            >{{ checks.failedCount }} failed checks</span
          >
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
            type="button"
            class="button button--ghost"
            :title="`Open this ${prNoun} in the browser`"
            @click="openBrowser"
          >
            Browser
          </button>
        </div>
      </div>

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

      <!-- Failed sync banner -->
      <div
        v-if="failedSyncItems.length"
        style="
          padding: 4px 12px;
          font-size: 11px;
          background: rgba(255, 80, 80, 0.08);
          border-bottom: 1px solid var(--border);
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          align-items: center;
        "
      >
        <span class="workspace-chip workspace-chip--alert" style="font-size: 10px">Sync failed</span>
        <span
          v-for="entry in failedSyncItems"
          :key="entry.queueId"
          style="color: var(--muted)"
          :title="entry.lastError || ''"
          >{{ entry.operation || "publish" }} · {{ entry.attempts || 0 }} attempt(s){{
            entry.lastError ? ` — ${entry.lastError.slice(0, 80)}` : ""
          }}</span
        >
        <button
          type="button"
          :class="['button', 'button--ghost', busyAction === 'publish' && 'button--busy']"
          style="font-size: 10px; padding: 1px 8px; margin-left: auto"
          :disabled="!!busyAction"
          :title="`Retry publishing the failed drafts to ${providerLabel}`"
          @click="handlePublish"
        >
          {{ busyAction === "publish" ? "Retrying…" : "Retry" }}
        </button>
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
        />

        <!-- Files panel -->
        <template v-else-if="activeTab === 'files'">
          <div class="review-files-split">
            <Splitpanes :horizontal="isNarrow" class="default-theme review-files-split__panes">
              <Pane :size="32" :min-size="16" :max-size="60">
                <div class="review-files-split__left">
                  <div class="section-head" style="padding: 0 6px">
                    <div>
                      <p class="eyebrow">Changed files</p>
                      <h3>{{ changedFiles.length }} files</h3>
                    </div>
                  </div>
                  <div v-if="changedFiles.length" class="review-file-tree" style="margin-top: 8px">
                    <GitChangeTree
                      :files="reviewTreeFiles"
                      :selected-path="reviewUi.reviewSelectedFile"
                      selected-scope="review"
                      :context-menu-enabled="false"
                      @select="onSelectFile"
                    />
                  </div>
                  <p v-else class="git-card__hint" style="padding: 6px">No changed files found.</p>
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
                  <div v-if="reviewUi.reviewFileDiffPreview" class="review-diff-toolbar">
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
          :pr-key="prKey"
          :workspace-id="workspaceId"
          :jira-routes="jiraIssueRoutes.routes.value"
          :provider="reviewProvider!"
          :focus-request="scopedReviewCommentFocus"
          :filtered-threads="filteredThreads"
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
          @open-location="openReviewCommentLocation"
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
          :checks="checks"
          :refreshing="refreshingChecks"
          :pr-key="prKey"
          :provider="reviewProvider!"
          :workspace-id="workspaceId"
          :project-label="String(detail.repository?.fullName || '')"
          @refresh="handleRefreshChecks"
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
import { computed, ref, inject, watch } from "vue";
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
import ReviewSummaryTab from "./azure/ReviewSummaryTab.vue";
import ReviewCommentsTab from "./azure/ReviewCommentsTab.vue";
import ReviewAgentTab from "./azure/ReviewAgentTab.vue";
import ReviewPipelinesTab from "./shared/ReviewPipelinesTab.vue";
import ReviewFileTree from "./azure/ReviewFileTree.vue";
import ReviewFileDiffPreview from "./azure/ReviewFileDiffPreview.vue";
import GitChangeTree from "./git/GitChangeTree.vue";
import PrePrWorkspaceView from "./azure/PrePrWorkspaceView.vue";
import { hasAcknowledgeableChange } from "./prRowFormat.js";
import CustomSelect from "../common/CustomSelect.vue";
import type { LocalMergeCheck } from "../../../electron/shared/review-merge-check.js";
import { useJiraIssueLinkRoutes } from "../../composables/useJiraIssueLinkRoutes.js";
import GitLabPublishPanel from "./azure/GitLabPublishPanel.vue";
import { gitlabRecoverableReview, type GitLabPublishOperationView } from "./azure/gitlabReview.js";
import { GITLAB_ANCHOR_SUPPORTS_RANGE } from "../../../electron/shared/review-draft-anchor.js";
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
const { isNarrow } = useIsNarrow();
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
const pullRequestRaw = computed(() => detail.value?.pullRequest || {});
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
    author?: { displayName?: string; login?: string };
    content?: string;
    body?: string;
  }>;
};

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
const gitlabRangeSupported = GITLAB_ANCHOR_SUPPORTS_RANGE;
const selectedReviewPath = computed(() => normalizeReviewPath(reviewUi.value?.reviewSelectedFile));
const selectedInlineBlockReason = computed(() =>
  gitlabTools.value ? gitlabInlineBlockReason(detail.value, selectedReviewPath.value) : "",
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
  if (
    !inlineCommentsAllowed.value ||
    inlineCommentBusy.value ||
    !Number.isInteger(location.line) ||
    location.line < 1
  ) {
    if (gitlabTools.value && selectedInlineBlockReason.value) {
      notifications.showError("Cannot comment on this file", selectedInlineBlockReason.value);
    }
    return;
  }
  const filePath = normalizeReviewPath(reviewUi.value?.reviewSelectedFile);
  const payload = monacoDiffPayload.value;
  if (
    !filePath ||
    monacoDiffLoading.value ||
    !payload ||
    normalizeReviewPath(reviewUi.value?.reviewFileDiffPreview?.path) !== filePath
  ) {
    return;
  }
  const content = location.side === "old" ? payload.leftContent : payload.rightContent;
  if (typeof content !== "string" || location.line > content.split(/\r?\n/).length) return;
  // GitLab cannot take a line range yet (GITLAB_ANCHOR_SUPPORTS_RANGE): a selection is posted on its last line and the
  // range is quoted in the text, and the dialog says so before the user writes it.
  const rangeStart =
    gitlabTools.value &&
    !gitlabRangeSupported &&
    Number.isInteger(location.startLine) &&
    location.startLine! < location.line
      ? location.startLine!
      : 0;
  const quoted = rangeStart
    ? content
        .split(/\r?\n/)
        .slice(rangeStart - 1, location.line)
        .map((text: string) => `> ${text}`)
        .join("\n")
    : "";
  const rangeNote = rangeStart
    ? ` GitLab posts this on line ${location.line} and quotes lines ${rangeStart}–${location.line} in the text.`
    : "";
  appStore.openDialog("TextAreaDialog", {
    eyebrow: "Review Bridge",
    title: "Add draft comment",
    label: `Comment on ${filePath} · line ${location.line} (${location.side === "old" ? "original" : "modified"})${rangeNote}`,
    placeholder: "Write your review comment...",
    submitLabel: "Create draft",
    onCancel: () => appStore.closeDialog(),
    onSubmit: async (body: string) => {
      if (inlineCommentBusy.value) return;
      inlineCommentBusy.value = true;
      try {
        const result = await notifications.runWithToast("Create draft failed", () =>
          appStore.createReviewBridgeDraftComment({
            prKey: prKey.value,
            body: quoted ? `${quoted}\n\n${body}` : body,
            filePath,
            lineNumber: location.line,
            lineSide: location.side,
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
    label: "Pipelines",
    count: (checks.value.failedCount || 0) + (checks.value.pendingCount || 0) || null,
    alert: (checks.value.failedCount || 0) > 0,
  },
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

async function handlePushAndPublish() {
  busyAction.value = "pushPublish";
  toolbarError.value = "";
  pushPublishSuccess.value = "";
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const outcome: any = await appStore.pushAndPublishReview(props.workspaceId, { force: pushNeedsForce.value });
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
      parts.join(", ").replace(/\.$/, "") + "." + (push.baselineWarning ? ` Warning: ${push.baselineWarning}` : "");
    const failed = publish.failed || [];
    if (failed.length) {
      // The push (and any comment already posted) stands: never repeat them.
      // Each failed comment stays queued and is reported on its own.
      toolbarError.value = `Push succeeded, but ${failed.length} comment${failed.length !== 1 ? "s" : ""} could not be published: ${failed
        .map((entry: { error: string }) => entry.error)
        .join("; ")}`;
    }
  } catch (error) {
    // Push itself failed (before any publishing)
    toolbarError.value = (error as Error)?.message || String(error || "Push failed.");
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
    toolbarError.value = (error as Error)?.message || String(error || "Publish failed.");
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
  const baseRef = String(pullRequest.value.targetCommitId || "");
  const targetRef = String(pullRequest.value.sourceCommitId || "");
  return api.fileGitDiff({ rootPath, relativePath: filePath, source: "range", baseRef, targetRef });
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

function onSelectFile(filePath: string) {
  reviewCommentTarget.value = null;
  // Strip leading / for git operations
  const normalized = String(filePath || "").replace(/^\//, "");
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
  onSelectFile(location.filePath);
  reviewCommentTarget.value = {
    line: location.line != null && Number.isInteger(location.line) && location.line >= 0 ? location.line : null,
    side: location.side === "old" ? "old" : "new",
    stale: location.stale,
    annotationId: location.annotationId,
  };
}

watch(reviewCommitFilter, () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sel = (reviewUi.value as any)?.reviewSelectedFile;
  if (sel) loadMonacoReviewDiff(String(sel).replace(/^\//, ""));
});

// Helpers
function stripRef(ref: unknown) {
  return String(ref || "").replace(/^refs\/heads\//, "");
}
function openBrowser() {
  const url = pullRequest.value.webUrl || pullRequest.value.url || "";
  if (url) openExternal(url);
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
