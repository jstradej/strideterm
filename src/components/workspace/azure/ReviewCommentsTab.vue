<template>
  <div ref="commentsRoot" class="review-panel">
    <article class="git-card review-card review-card--stack">
      <div class="section-head">
        <div>
          <p class="eyebrow">Comments</p>
          <h3>
            {{ filteredThreads.length + filteredDraftComments.length }} conversation{{
              filteredThreads.length + filteredDraftComments.length !== 1 ? "s" : ""
            }}{{ isFiltered ? ` (${totalCommentCount} total)` : "" }}
          </h3>
        </div>
        <div class="docker-card__actions">
          <button
            type="button"
            :class="['button', 'button--ghost', 'danger', busyAction === 'deleteAll' && 'button--busy']"
            :disabled="!!busyAction || !hasClearable"
            title="Delete all draft replies and draft comments permanently"
            @click="handleDeleteAllDrafts"
          >
            {{ busyAction === "deleteAll" ? "Deleting\u2026" : "Delete all drafts" }}
          </button>
          <button
            type="button"
            class="button"
            :title="`Create a new draft comment — you can edit and publish to ${providerLabel} later`"
            @click="openNewDraftComment"
          >
            New comment
          </button>
        </div>
      </div>

      <!-- Filter/sort bar -->
      <div style="display: flex; gap: 4px; padding: 0 10px 6px; flex-wrap: wrap; align-items: center">
        <button
          v-for="f in ['all', 'active', 'fixed', 'has-draft', 'mine']"
          :key="f"
          type="button"
          :class="['button', 'button--ghost', filter === f && 'button--active']"
          :style="
            filter === f
              ? 'font-size:11px;padding:2px 8px;background:var(--accent);color:var(--bg);'
              : 'font-size:11px;padding:2px 8px;'
          "
          :title="
            {
              all: 'Show all threads and comments',
              active: shape.activeFilterTitle,
              fixed: 'Show only threads marked as fixed by the agent',
              'has-draft': 'Show only threads that have a draft reply',
              mine: 'Show threads where you are an author or have a draft',
            }[f]
          "
          @click="gitUiStore.reviewSetCommentFilter(workspaceId, f)"
        >
          {{
            {
              all: "All",
              active: shape.activeFilterLabel,
              fixed: "Fixed",
              "has-draft": "Has draft",
              mine: "Mine",
            }[f]
          }}
        </button>
        <span style="width: 1px; height: 16px; background: var(--border); margin: 0 2px"></span>
        <button
          v-for="s in sortOptions"
          :key="s.id"
          type="button"
          :class="['button', 'button--ghost', sort === s.id && 'button--active']"
          :style="
            sort === s.id
              ? 'font-size:11px;padding:2px 8px;background:var(--accent);color:var(--bg);'
              : 'font-size:11px;padding:2px 8px;'
          "
          :title="`Sort comments by ${s.label.toLowerCase()}${sort === s.id ? ' (click to reverse)' : ''}`"
          @click="gitUiStore.reviewSetCommentSort(workspaceId, s.id)"
        >
          {{ sort === s.id ? (sortDir === "asc" ? "↑" : "↓") : "↕" }} {{ s.label }}
        </button>
        <span style="flex: 1"></span>
        <input
          type="text"
          class="input"
          style="font-size: 11px; padding: 2px 8px; width: 140px; min-width: 80px"
          placeholder="Search..."
          title="Filter comments by text in file paths or comment body"
          :value="searchTerm"
          @input="gitUiStore.reviewSetCommentSearch(workspaceId, ($event.target as HTMLInputElement).value)"
        />
      </div>

      <p v-if="focusNotice" class="review-comment-focus-notice" role="status">{{ focusNotice }}</p>

      <div class="docker-list review-card__list review-card__list--dense">
        <template v-if="filteredThreads.length || filteredDraftComments.length">
          <!-- ═══ Azure threads ═══ -->
          <article
            v-for="thread in filteredThreads"
            :key="`${thread.commentKind || 'azure-thread'}:${thread.id}`"
            class="docker-card review-comment-card"
            :data-thread-id="String(thread.id)"
            :data-thread-kind="threadKind(thread)"
          >
            <!-- Thread header: index badge, status chip, file path, relative time -->
            <div class="docker-card__head">
              <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap">
                <h4 style="margin: 0">
                  {{ threadIndex(thread) ? `#${threadIndex(thread)}` : `Thread #${shortThreadId(thread.id)}` }}
                </h4>
                <span :class="['workspace-chip', statusChipClass(thread.status)]" style="font-size: 10px">{{
                  threadStatusLabel(thread)
                }}</span>
                <span
                  v-if="threadFixStatus.get(String(thread.id))"
                  class="workspace-chip workspace-chip--fixed"
                  style="font-size: 10px"
                  >Fixed</span
                >
                <button
                  v-if="thread.filePath"
                  type="button"
                  class="review-comment-file review-comment-file--link"
                  :title="`Open ${thread.filePath}${thread.lineStart ? ` at line ${thread.lineStart}` : ''} in Files`"
                  @click="
                    $emit('open-location', {
                      filePath: thread.filePath,
                      line: thread.lineStart == null ? null : Number(thread.lineStart),
                      side: thread.lineSide || 'new',
                      stale: !!thread.lineIsStale,
                      annotationId: `thread:${thread.id}`,
                    })
                  "
                >
                  {{ shortFilePath(thread.filePath)
                  }}<span v-if="thread.lineStart != null" class="review-comment-line">:{{ lineLabel(thread) }}</span>
                </button>
                <span v-if="thread.lineIsStale" class="review-comment-stale">{{ shape.staleLabel }}</span>
                <span class="review-comment__date">{{ formatRelativeTime(threadDate(thread)) }}</span>
              </div>
            </div>

            <!-- Code snippet context -->
            <div v-if="thread.filePath" class="review-comment-context" style="margin: 0 10px 4px">
              <code class="review-comment-context__path"
                >{{ thread.filePath }}{{ thread.lineStart != null ? `:${thread.lineStart}` : "" }}</code
              >
              <pre v-if="thread.codeSnippet" class="review-code-snippet">{{ thread.codeSnippet }}</pre>
            </div>

            <!-- Comment thread -->
            <div class="review-comment-thread">
              <div
                v-for="(comment, ci) in threadComments(thread)"
                :key="comment.id"
                :class="['review-comment', ci > 0 && 'review-comment--reply']"
                :data-thread-id="String(thread.id)"
                :data-comment-id="String(comment.id)"
                :data-comment-kind="commentKind(thread, comment)"
              >
                <span
                  class="review-comment__avatar"
                  :style="{ background: avatarColor(comment.author?.displayName) }"
                  >{{ avatarInitials(comment.author?.displayName) }}</span
                >
                <div>
                  <div class="review-comment__header">
                    <strong>{{ comment.author?.displayName || "Unknown author" }}</strong>
                    <span class="review-comment__date">{{ formatRelativeTime(comment.publishedDate) }}</span>
                  </div>
                  <div class="review-comment__body">
                    <MarkdownContent :text="comment.content || ''" :jira-routes="jiraRoutes" />
                  </div>
                </div>
              </div>
            </div>

            <!-- Code changes reply banner -->
            <div
              v-if="threadFixStatus.get(String(thread.id))?.fixSummary"
              class="review-comment review-comment--fix-summary"
            >
              <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 4px">
                <strong style="color: var(--success, #4caf50)">Reply with code changes</strong>
                <span class="workspace-chip workspace-chip--fixed" style="font-size: 10px">queued</span>
              </div>
              <div class="review-comment__body" style="opacity: 0.85">
                {{ threadFixStatus.get(String(thread.id))?.fixSummary }}
              </div>
            </div>

            <!-- Draft replies for this thread -->
            <div
              v-for="draft in draftsByThread(thread)"
              :key="draft.draftId"
              class="review-comment review-comment--draft"
            >
              <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px">
                <strong>Draft reply</strong>
                <span class="workspace-chip workspace-chip--local" style="font-size: 10px">{{
                  draft.status === "queued" || draft.status === "ready-to-sync" ? "queued" : "draft"
                }}</span>
                <span v-if="draft.authorAgent" class="review-comment__date"
                  >by {{ displayAuthor(draft.authorAgent) }}</span
                >
              </div>
              <div class="review-comment__body">
                <MarkdownContent :text="draft.body || ''" :jira-routes="jiraRoutes" />
              </div>
              <div class="docker-card__actions" style="margin-top: 6px">
                <button
                  v-if="draft.status !== 'synced'"
                  type="button"
                  class="button button--ghost"
                  style="font-size: 11px; padding: 2px 8px"
                  :disabled="!!busyAction"
                  title="Edit the text of this draft reply"
                  @click="editDraft(thread)"
                >
                  Edit
                </button>
                <button
                  type="button"
                  :class="[
                    'button',
                    'button--ghost',
                    'danger',
                    busyAction === `delete-${draft.draftId}` && 'button--busy',
                  ]"
                  style="font-size: 11px; padding: 2px 8px"
                  :disabled="!!busyAction"
                  title="Permanently delete this draft reply"
                  @click="handleDeleteDraft(draft.draftId)"
                >
                  Delete
                </button>
              </div>
            </div>

            <!-- Thread actions -->
            <div class="docker-card__actions" style="padding: 6px 10px">
              <button
                type="button"
                class="button button--ghost"
                style="font-size: 11px"
                :disabled="!!busyAction"
                :title="`Write a reply to this thread — saved as a local draft, published to ${providerLabel} with Push & publish`"
                @click="replyToThread(thread)"
              >
                Reply
              </button>
              <template v-if="shape.threadActions === 'discussion'">
                <button
                  v-if="thread.resolvable && thread.status === 'active'"
                  type="button"
                  :class="['button', 'button--ghost', busyAction === `resolve-${thread.id}` && 'button--busy']"
                  style="font-size: 11px"
                  :disabled="!!busyAction"
                  title="Resolve this thread — changes its state on GitLab immediately"
                  @click="handleResolveThread(thread.id)"
                >
                  Resolve
                </button>
                <button
                  v-else-if="thread.resolvable && thread.status === 'resolved'"
                  type="button"
                  :class="['button', 'button--ghost', busyAction === `reactivate-${thread.id}` && 'button--busy']"
                  style="font-size: 11px"
                  :disabled="!!busyAction"
                  title="Unresolve this thread — changes its state on GitLab immediately"
                  @click="handleReactivateThread(thread.id)"
                >
                  Unresolve
                </button>
                <span
                  v-if="thread.resolvable && (thread.status === 'active' || thread.status === 'resolved')"
                  class="review-immediate-note"
                  data-testid="gitlab-immediate-note"
                  >changes GitLab immediately</span
                >
              </template>
              <template v-else-if="shape.threadActions === 'numeric'">
                <button
                  type="button"
                  :class="['button', 'button--ghost', busyAction === `resolve-${thread.id}` && 'button--busy']"
                  style="font-size: 11px"
                  :disabled="!!busyAction"
                  :title="`Mark this thread as resolved on ${providerLabel} (immediate)`"
                  @click="handleResolveThread(thread.id)"
                >
                  Resolve
                </button>
                <button
                  v-if="thread.status !== 'active'"
                  type="button"
                  :class="['button', 'button--ghost', busyAction === `reactivate-${thread.id}` && 'button--busy']"
                  style="font-size: 11px"
                  :disabled="!!busyAction"
                  :title="`Reopen this thread on ${providerLabel} (immediate)`"
                  @click="handleReactivateThread(thread.id)"
                >
                  Reactivate
                </button>
              </template>
            </div>
          </article>

          <!-- ═══ Draft comments (no thread) ═══ -->
          <article
            v-for="comment in filteredDraftComments"
            :key="comment.commentKey"
            class="docker-card review-comment-card"
          >
            <div class="docker-card__head">
              <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap">
                <h4 style="margin: 0">
                  {{ comment.displayIndex ? `#${comment.displayIndex}` : comment.title || "Draft comment" }}
                </h4>
                <span class="workspace-chip workspace-chip--local" style="font-size: 10px">{{
                  comment.status || "draft"
                }}</span>
                <button
                  v-if="comment.payload?.filePath"
                  type="button"
                  class="review-comment-file review-comment-file--link"
                  :title="`Open ${comment.payload.filePath}${comment.payload.lineNumber ? ` at line ${comment.payload.lineNumber}` : ''} in Files`"
                  @click="
                    $emit('open-location', {
                      filePath: comment.payload.filePath,
                      line: comment.payload.lineNumber == null ? null : Number(comment.payload.lineNumber),
                      side: 'new',
                      stale: comment.payload.anchorStale === true,
                      annotationId: `draft:${comment.commentKey}`,
                    })
                  "
                >
                  {{ shortFilePath(comment.payload.filePath)
                  }}<span v-if="comment.payload.lineNumber != null" class="review-comment-line"
                    >:{{ comment.payload.lineNumber }}</span
                  >
                </button>
                <span v-else class="review-comment-stale">{{ prNounShort }}-level comment · no file location</span>
                <!-- A history rewrite (reset, rebase) can move the code out from under a draft's
                     anchor. It is marked, never moved to another line, and publishing refuses it
                     until the author deletes it and adds it again. -->
                <span
                  v-if="comment.payload?.anchorStale"
                  class="review-comment-stale"
                  data-testid="stale-anchor"
                  :title="String(comment.payload.anchorStaleReason || '')"
                  >Anchor out of date — delete this comment and add it again before publishing</span
                >
              </div>
            </div>

            <div
              v-if="comment.summary && !draftsByComment(comment).length"
              class="review-comment"
              style="border-top: none"
            >
              <span
                class="review-comment__avatar"
                :style="{ background: avatarColor(displayAuthor(comment.authorAgent)) }"
                >{{ avatarInitials(displayAuthor(comment.authorAgent)) }}</span
              >
              <div>
                <div class="review-comment__header">
                  <strong>{{ displayAuthor(comment.authorAgent) }}</strong>
                </div>
                <div class="review-comment__body">
                  <MarkdownContent :text="comment.summary" :jira-routes="jiraRoutes" />
                </div>
              </div>
            </div>

            <div
              v-for="draft in draftsByComment(comment)"
              :key="draft.draftId"
              class="review-comment review-comment--draft"
            >
              <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px">
                <strong>Draft</strong>
                <span class="workspace-chip workspace-chip--local" style="font-size: 10px">{{
                  draft.status === "queued" || draft.status === "ready-to-sync" ? "queued" : "draft"
                }}</span>
                <span v-if="draft.authorAgent" class="review-comment__date"
                  >by {{ displayAuthor(draft.authorAgent) }}</span
                >
              </div>
              <div class="review-comment__body">
                <MarkdownContent :text="draft.body || ''" :jira-routes="jiraRoutes" />
              </div>
              <div class="docker-card__actions" style="margin-top: 6px">
                <button
                  v-if="draft.status !== 'synced'"
                  type="button"
                  class="button button--ghost"
                  style="font-size: 11px; padding: 2px 8px"
                  :disabled="!!busyAction"
                  title="Open the draft body in a multi-line editor so you can revise the text before publishing. Saved locally until you click Push & publish."
                  @click="editLocalDraft(comment)"
                >
                  Edit
                </button>
                <button
                  type="button"
                  :class="[
                    'button',
                    'button--ghost',
                    'danger',
                    busyAction === `deleteComment-${comment.commentKey}` && 'button--busy',
                  ]"
                  style="font-size: 11px; padding: 2px 8px"
                  :disabled="!!busyAction"
                  title="Permanently delete this comment and its draft"
                  @click="handleDeleteComment(comment.commentKey)"
                >
                  Delete
                </button>
              </div>
            </div>
            <div v-if="!draftsByComment(comment).length" class="docker-card__actions" style="padding: 6px 10px">
              <button
                type="button"
                class="button button--ghost"
                style="font-size: 11px"
                title="Write a draft for this comment — saved locally until you queue and publish it"
                @click="editLocalDraft(comment)"
              >
                Add draft
              </button>
              <button
                type="button"
                :class="[
                  'button',
                  'button--ghost',
                  'danger',
                  busyAction === `deleteComment-${comment.commentKey}` && 'button--busy',
                ]"
                style="font-size: 11px"
                :disabled="!!busyAction"
                title="Permanently delete this draft comment"
                @click="handleDeleteComment(comment.commentKey)"
              >
                Delete
              </button>
            </div>
          </article>
        </template>
        <div v-else class="empty-card">
          <p>{{ isFiltered ? "No comments match this filter." : "No comments or threads yet." }}</p>
        </div>
      </div>

      <!-- GitLab system notes ("added 2 commits", "changed the description"): a secondary, collapsed activity list.
           They are never threads, so they carry no reply, resolve or draft actions. -->
      <details v-if="timeline?.length" class="review-system-notes" data-testid="gitlab-system-notes">
        <summary class="review-system-notes__summary">System activity ({{ timeline.length }})</summary>
        <ul class="review-system-notes__list">
          <li v-for="entry in timeline" :key="entry.id" class="review-system-notes__item">
            <span class="review-system-notes__author">{{ entry.author }}</span>
            <span class="review-system-notes__body">{{ entry.body }}</span>
            <span class="review-comment__date">{{ formatRelativeTime(entry.createdAt) }}</span>
          </li>
        </ul>
      </details>
    </article>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import type { ReviewNotificationCommentTarget } from "../../../../electron/shared/review-notification-target.js";
import { useAppStore } from "../../../stores/app.js";
import { useGitUiStore } from "../../../stores/git-ui.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import MarkdownContent from "./MarkdownContent.vue";
import { formatRelativeUntil } from "./azurePipelineFormat.js";
import { REVIEW_PROVIDERS, assertNever, type ReviewProviderId } from "../../../../electron/shared/review-providers.js";
import { gitlabNoteKind } from "./gitlabReview.js";

const props = defineProps<{
  prKey: string;
  workspaceId: string;
  jiraRoutes?: Array<{ connectionId: string; label: string; webUrl: string; issueKeyPrefixes: string[] }>;
  provider: ReviewProviderId;
  focusRequest: {
    requestId: string;
    target: ReviewNotificationCommentTarget;
    ts: number;
    expiresAt: number;
  } | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  filteredThreads: Array<Record<string, any>>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  filteredDraftComments: Array<Record<string, any>>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  draftsByThread: (thread: Record<string, any>) => Array<Record<string, any>>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  draftsByComment: (comment: Record<string, any>) => Array<Record<string, any>>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  threadIndex: (thread: Record<string, any>) => number | null;
  threadToCommentKey: Map<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  threadFixStatus: Map<string, Record<string, any>>;
  filter: string;
  sort: string;
  sortDir: string;
  searchTerm: string;
  isFiltered: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  allDrafts: Array<Record<string, any>>;
  hasClearable: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sortOptions: Array<Record<string, any>>;
  totalCommentCount: number;
  /** GitLab system notes (plain text, oldest first); other providers pass nothing. */
  timeline?: Array<{ id: string; author: string; body: string; createdAt: string }>;
}>();
const emit = defineEmits<{
  (
    event: "open-location",
    location: {
      filePath: string;
      line: number | null;
      side: "old" | "new";
      stale: boolean;
      annotationId: string;
    },
  ): void;
  (event: "focus-consumed", requestId: string): void;
}>();

const appStore = useAppStore();
const jiraRoutes = computed(() => props.jiraRoutes || []);
const gitUiStore = useGitUiStore();
const notifications = useNotificationStore();

const providerLabel = computed(() => REVIEW_PROVIDERS[props.provider]?.label ?? "the provider");

const prNoun = computed(() => REVIEW_PROVIDERS[props.provider]?.prNoun ?? "pull request");

const prNounShort = computed(() => REVIEW_PROVIDERS[props.provider]?.prNounShort ?? "PR");

/**
 * Per-provider thread wording and kinds. The record is exhaustive: a provider added to the registry fails typecheck
 * here. `threadActions` is how a thread is resolved (`discussion`: GitLab's resolvable discussions, `numeric`: the
 * numeric-id thread status of Azure DevOps and GitHub).
 */
interface CommentsShape {
  activeFilterTitle: string;
  activeFilterLabel: string;
  staleLabel: string;
  reactivateFailure: string;
  threadActions: "discussion" | "numeric";
  /** The kind a thread or comment gets when the payload names none. */
  defaultKind: string;
  /** Kinds are normalised from the payload's `commentKind` (GitLab's `gitlab-*-note`). */
  normalizesKind: boolean;
  /** Statuses are GitLab's: resolved / unresolved / overview. */
  discussionStatuses: boolean;
}
const COMMENTS_SHAPES: Record<ReviewProviderId, CommentsShape> = {
  "azure-devops": {
    activeFilterTitle: "Show only threads with Active status",
    activeFilterLabel: "Active",
    staleLabel: "older context",
    reactivateFailure: "Reactivate thread failed",
    threadActions: "numeric",
    defaultKind: "azure-thread-comment",
    normalizesKind: false,
    discussionStatuses: false,
  },
  github: {
    activeFilterTitle: "Show only threads with Active status",
    activeFilterLabel: "Active",
    staleLabel: "older context",
    reactivateFailure: "Reactivate thread failed",
    threadActions: "numeric",
    defaultKind: "github-review-comment",
    normalizesKind: false,
    discussionStatuses: false,
  },
  gitlab: {
    activeFilterTitle: "Show only unresolved threads",
    activeFilterLabel: "Unresolved",
    staleLabel: "on an older version",
    reactivateFailure: "Unresolve thread failed",
    threadActions: "discussion",
    defaultKind: "",
    normalizesKind: true,
    discussionStatuses: true,
  },
};

const shape = computed(() => COMMENTS_SHAPES[props.provider]);

// `data-thread-kind` / `data-comment-kind` carry the kind the notification focus code matches on
// (`ReviewNotificationCommentTarget.kind`); GitLab's thread kinds map onto `gitlab-*-note`.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function threadKind(thread: Record<string, any>): string {
  if (shape.value.normalizesKind) return gitlabNoteKind(thread.commentKind);
  return thread.commentKind || shape.value.defaultKind;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function commentKind(thread: Record<string, any>, comment: Record<string, any>): string {
  if (shape.value.normalizesKind) return gitlabNoteKind(thread.commentKind);
  return comment.commentKind || thread.commentKind || shape.value.defaultKind;
}

const busyAction = ref<string>("");
const commentsRoot = ref<HTMLElement | null>(null);
const focusNotice = ref("");
let focusHighlightTimer: ReturnType<typeof setTimeout> | null = null;
let focusExpiryTimer: ReturnType<typeof setTimeout> | null = null;
let scheduledFocusRequestId = "";
let highlightedComment: HTMLElement | null = null;
let highlightedRequestId = "";

watch(
  () => [props.focusRequest, props.filteredThreads] as const,
  async ([request]) => {
    if (!request) {
      if (focusExpiryTimer) clearTimeout(focusExpiryTimer);
      focusExpiryTimer = null;
      scheduledFocusRequestId = "";
      return;
    }
    if (highlightedRequestId && highlightedRequestId !== request.requestId) {
      if (highlightedComment) highlightedComment.classList.remove("review-comment--notification-focus");
      highlightedComment = null;
      highlightedRequestId = "";
      if (focusHighlightTimer) clearTimeout(focusHighlightTimer);
      focusHighlightTimer = null;
    }
    if (scheduledFocusRequestId && scheduledFocusRequestId !== request.requestId) {
      if (focusExpiryTimer) clearTimeout(focusExpiryTimer);
      focusExpiryTimer = null;
      scheduledFocusRequestId = "";
    }
    focusNotice.value = "";
    await nextTick();
    if (props.focusRequest?.requestId !== request.requestId || request.expiresAt <= Date.now()) return;
    const target = request.target;
    const comment = [...(commentsRoot.value?.querySelectorAll<HTMLElement>("[data-comment-id]") || [])].find((row) => {
      const targetCommentId = "commentId" in target ? target.commentId : target.noteId;
      if (row.dataset.commentKind !== target.kind || row.dataset.commentId !== targetCommentId) return false;
      if (target.kind === "azure-thread-comment") return row.dataset.threadId === target.threadId;
      if (target.kind === "gitlab-discussion-note" || target.kind === "gitlab-overview-note") {
        return row.dataset.threadId === target.discussionId;
      }
      return true;
    });
    if (comment) {
      comment.scrollIntoView?.({ block: "center", behavior: "smooth" });
      comment.classList.add("review-comment--notification-focus");
      if (focusHighlightTimer) clearTimeout(focusHighlightTimer);
      if (focusExpiryTimer) clearTimeout(focusExpiryTimer);
      focusExpiryTimer = null;
      scheduledFocusRequestId = "";
      highlightedComment = comment;
      highlightedRequestId = request.requestId;
      focusHighlightTimer = setTimeout(() => {
        comment.classList.remove("review-comment--notification-focus");
        highlightedComment = null;
        highlightedRequestId = "";
        focusHighlightTimer = null;
      }, 5_000);
      emit("focus-consumed", request.requestId);
    } else if (scheduledFocusRequestId !== request.requestId) {
      scheduledFocusRequestId = request.requestId;
      focusExpiryTimer = setTimeout(
        () => {
          if (props.focusRequest?.requestId !== request.requestId) return;
          focusNotice.value = `This comment could not be found in the current ${prNoun.value} details. Showing available comments.`;
          emit("focus-consumed", request.requestId);
          focusExpiryTimer = null;
          scheduledFocusRequestId = "";
        },
        Math.max(0, request.expiresAt - Date.now() - 50),
      );
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  if (focusHighlightTimer) clearTimeout(focusHighlightTimer);
  if (focusExpiryTimer) clearTimeout(focusExpiryTimer);
  highlightedComment?.classList.remove("review-comment--notification-focus");
});

/* ── Avatar helpers ── */
function isHumanAuthor(agent: unknown) {
  return !agent || agent === "human";
}

function displayAuthor(agent: unknown) {
  if (isHumanAuthor(agent)) return "You";
  return agent;
}

function avatarInitials(name: unknown): string {
  if (isHumanAuthor(name)) return "ME";
  const n = String(name || "?");
  const parts = n.split(/[\s,]+/).filter(Boolean);
  return parts.length >= 2 ? (parts[0][0] + parts[1][0]).toUpperCase() : n.slice(0, 2).toUpperCase();
}

function avatarColor(name: unknown): string {
  if (isHumanAuthor(name)) return "hsl(210, 45%, 42%)";
  let hash = 0;
  for (const ch of String(name || "")) hash = ((hash << 5) - hash + ch.charCodeAt(0)) | 0;
  const hue = ((hash % 360) + 360) % 360;
  return `hsl(${hue}, 45%, 42%)`;
}

/* ── Relative time ── */
// GitLab discussion ids are 40-character hashes; the full id stays on the card as `data-thread-id`.
function shortThreadId(id: string | number): string {
  const text = String(id);
  return text.length > 12 ? text.slice(0, 8) : text;
}

function formatRelativeTime(dateStr: string) {
  // Under 2 weeks: same "just now / Xm ago / Xh ago / Xd ago" the Azure
  // Pipelines views use. Older comments (long-lived PR threads) switch to
  // weeks instead of accumulating days indefinitely — specific to this view.
  return formatRelativeUntil(dateStr, 14 * 86_400_000, (d) => {
    const days = Math.floor((Date.now() - new Date(d).getTime()) / 86_400_000);
    return `${Math.floor(days / 7)}w ago`;
  });
}

/* ── Thread helpers ── */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function threadComments(thread: Record<string, any>): Array<Record<string, any>> {
  return Array.isArray(thread.comments) ? thread.comments : [];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function threadDate(thread: Record<string, any>): string {
  const comments = threadComments(thread);
  return comments.at(-1)?.publishedDate || thread.lastUpdatedDate || thread.publishedDate || "";
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lineLabel(thread: Record<string, any>): string {
  const start = thread.lineRangeStart;
  return start != null && thread.lineStart != null && start !== thread.lineStart
    ? `${start}-${thread.lineStart}`
    : String(thread.lineStart);
}

function shortFilePath(filePath: string) {
  if (!filePath) return "";
  const parts = filePath.replace(/^\//, "").split("/");
  if (parts.length <= 3) return filePath;
  return `.../${parts.slice(-2).join("/")}`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function threadStatusLabel(thread: Record<string, any>): string {
  const s = String(thread.status || "active").toLowerCase();
  if (shape.value.discussionStatuses) {
    if (s === "resolved") return "Resolved";
    if (s === "active") return "Unresolved";
    return thread.commentKind === "gitlab-overview" ? "Overview" : "Comment";
  }
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function statusChipClass(status: unknown): string {
  const s = String(status || "active").toLowerCase();
  if (s === "active") return "workspace-chip--active";
  if (s === "fixed" || s === "closed" || s === "wontfix" || s === "bydesign") return "workspace-chip--muted";
  return "";
}

async function handleDeleteAllDrafts() {
  busyAction.value = "deleteAll";
  try {
    await notifications.runWithToast("Delete all drafts failed", () =>
      appStore.reviewBridgeDeleteAllDrafts(props.prKey),
    );
  } finally {
    busyAction.value = "";
  }
}

async function handleDeleteDraft(draftId: string) {
  busyAction.value = `delete-${draftId}`;
  try {
    await notifications.runWithToast("Delete draft failed", () =>
      appStore.deleteReviewBridgeDraft(props.prKey, draftId),
    );
  } finally {
    busyAction.value = "";
  }
}

// Thread state changes go to the review's own provider. Azure and GitHub keep the action they always called; GitLab
// has its own (a discussion id and a resolved flag). A provider with no entry fails loudly instead of acting on Azure.
async function setThreadState(threadId: number | string, resolved: boolean): Promise<void> {
  switch (props.provider) {
    case "azure-devops":
    case "github": {
      const id = Number(threadId);
      await (resolved ? appStore.azureResolveThread(props.prKey, id) : appStore.azureReactivateThread(props.prKey, id));
      return;
    }
    case "gitlab":
      await appStore.gitlabThreadStatus(props.prKey, String(threadId), resolved);
      return;
    default:
      return assertNever(props.provider, "Threads cannot be changed for the provider");
  }
}

async function handleResolveThread(threadId: number | string) {
  busyAction.value = `resolve-${threadId}`;
  try {
    await notifications.runWithToast("Resolve thread failed", () => setThreadState(threadId, true));
  } finally {
    busyAction.value = "";
  }
}

async function handleReactivateThread(threadId: number | string) {
  busyAction.value = `reactivate-${threadId}`;
  try {
    await notifications.runWithToast(shape.value.reactivateFailure, () => setThreadState(threadId, false));
  } finally {
    busyAction.value = "";
  }
}

async function handleDeleteComment(commentKey: string) {
  busyAction.value = `deleteComment-${commentKey}`;
  try {
    await notifications.runWithToast("Delete comment failed", () =>
      appStore.deleteReviewBridgeComment(props.prKey, commentKey),
    );
  } finally {
    busyAction.value = "";
  }
}

function openNewDraftComment() {
  appStore.openDialog("TextAreaDialog", {
    eyebrow: "Review Bridge",
    title: "New comment",
    label: "Comment",
    placeholder: "Write your review comment...",
    submitLabel: "Create & queue",
    onCancel: () => appStore.closeDialog(),
    // Awaited so a refused draft keeps the dialog (and the typed text) open
    // and says why, instead of closing as if it had been created.
    onSubmit: async (content: string) => {
      const created = await notifications.runWithToast("Create draft failed", () =>
        appStore.createReviewBridgeDraftComment({
          prKey: props.prKey,
          body: content,
          authorAgent: "human",
          autoQueue: true,
        }),
      );
      if (created) appStore.closeDialog();
    },
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function replyToThread(thread: Record<string, any>): void {
  appStore.openDialog("TextAreaDialog", {
    eyebrow: "Review Bridge",
    title: "Reply to thread",
    label: "Reply",
    placeholder: "Write your reply...",
    submitLabel: "Create & queue",
    onCancel: () => appStore.closeDialog(),
    onSubmit: async (content: string) => {
      const created = await notifications.runWithToast("Create draft failed", () =>
        appStore.createReviewBridgeDraftComment({
          prKey: props.prKey,
          body: content,
          threadId: thread.id,
          authorAgent: "human",
          autoQueue: true,
        }),
      );
      if (created) appStore.closeDialog();
    },
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function editDraft(thread: Record<string, any>): void {
  const drafts = props.draftsByThread(thread);
  const draft = drafts.find((d) => d.status !== "synced") || null;
  const commentKey = props.threadToCommentKey.get(String(thread.id)) || "";
  appStore.openDialog("TextAreaDialog", {
    eyebrow: "Review Bridge",
    title: draft ? "Edit draft reply" : "Create draft reply",
    label: "Draft reply",
    value: draft?.body || "",
    placeholder: "Write the draft reply...",
    submitLabel: draft ? "Save draft" : "Create draft",
    onCancel: () => appStore.closeDialog(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    onSubmit: async (content: any) => {
      const saved = await notifications.runWithToast("Save draft failed", async () => {
        await appStore.saveReviewBridgeDraft({ prKey: props.prKey, commentKey, body: content, authorAgent: "human" });
        await appStore.queueReviewBridgeDraft(props.prKey, undefined, commentKey);
      });
      if (saved) appStore.closeDialog();
    },
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function editLocalDraft(comment: Record<string, any>): void {
  const drafts = props.draftsByComment(comment);
  const draft = drafts.find((d) => d.status !== "synced") || null;
  appStore.openDialog("TextAreaDialog", {
    eyebrow: "Review Bridge",
    title: draft ? "Edit draft" : "Add draft",
    label: "Draft reply",
    value: draft?.body || "",
    placeholder: "Write the draft...",
    submitLabel: draft ? "Save draft" : "Create draft",
    onCancel: () => appStore.closeDialog(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    onSubmit: async (content: any) => {
      const saved = await notifications.runWithToast("Save draft failed", async () => {
        await appStore.saveReviewBridgeDraft({
          prKey: props.prKey,
          commentKey: comment.commentKey,
          body: content,
          authorAgent: "human",
        });
        await appStore.queueReviewBridgeDraft(props.prKey, undefined, comment.commentKey);
      });
      if (saved) appStore.closeDialog();
    },
  });
}
</script>

<style scoped>
.review-system-notes {
  margin: 6px 10px 10px;
  font-size: 12px;
  color: var(--text-secondary, var(--muted));
}
.review-system-notes__summary {
  cursor: pointer;
  min-height: 32px;
  display: flex;
  align-items: center;
}
.review-system-notes__list {
  list-style: none;
  margin: 4px 0 0;
  padding: 0;
  display: grid;
  gap: 4px;
}
.review-system-notes__item {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  align-items: baseline;
  overflow-wrap: anywhere;
}
.review-system-notes__author {
  font-weight: 600;
}
</style>
