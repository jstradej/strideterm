<template>
  <div ref="commentsRoot" class="review-panel">
    <p v-if="githubThreadsPartial" class="git-card__hint review-partial-hint" role="status">
      GitHub could not confirm the status of every review thread.
    </p>
    <p v-if="githubIssueCommentsPartial" class="git-card__hint review-partial-hint" role="status">
      GitHub returned an incomplete conversation. Showing available comments.
      <a
        v-if="githubConversationUrl"
        :href="githubConversationUrl"
        class="review-timeline__link"
        target="_blank"
        rel="noopener noreferrer"
      >
        View conversation on GitHub
      </a>
    </p>
    <details v-if="provider === 'github' && githubTimeline" class="git-card review-card disclosure review-timeline">
      <summary>
        Timeline<span v-if="githubTimeline.events.length" class="review-timeline__count">{{
          githubTimeline.events.length
        }}</span>
      </summary>
      <p v-if="githubTimeline.state === 'unavailable'" class="git-card__hint" role="status">
        GitHub timeline could not be loaded.
      </p>
      <p v-else-if="githubTimeline.state === 'partial'" class="git-card__hint">Showing available events.</p>
      <p v-else-if="!githubTimeline.events.length" class="git-card__hint">No supported events to show.</p>
      <ul v-if="githubTimeline.events.length" class="plain-list review-timeline__list">
        <li v-for="event in githubTimeline.events" :key="event.id" class="review-timeline__event">
          <time :datetime="event.createdAt" class="review-timeline__date">{{ event.createdAt.slice(0, 10) }}</time>
          <span>
            {{ gitHubIssueEventLabels[event.kind] }}
            <template v-if="event.url">
              <a :href="event.url" class="review-timeline__link" target="_blank" rel="noopener noreferrer">{{
                event.detail
              }}</a>
            </template>
            <template v-else-if="event.detail"> · {{ event.detail }}</template>
          </span>
          <span v-if="event.actor" class="review-timeline__actor">{{ event.actor }}</span>
        </li>
      </ul>
      <GitHubFailureCallout v-if="timelineError" :message="timelineError" />
      <button
        v-if="githubTimeline.nextPage && githubActivityTarget"
        type="button"
        class="button button--ghost button--small review-timeline__more"
        :disabled="timelineLoading"
        @click="loadMoreTimeline"
      >
        {{ timelineLoading ? "Loading timeline…" : "Load more timeline events" }}
      </button>
    </details>
    <article class="git-card review-card review-card--stack">
      <div class="section-head">
        <div>
          <p class="eyebrow">Comments</p>
          <h3>
            {{ visibleThreads.length + filteredDraftComments.length }} conversation{{
              visibleThreads.length + filteredDraftComments.length !== 1 ? "s" : ""
            }}{{ isFiltered || showCheckpointThreads ? ` (${totalCommentCount} total)` : "" }}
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
        <button
          v-if="
            (provider === 'github' || provider === 'gitlab') && (checkpointThreadChanges?.size || showCheckpointThreads)
          "
          type="button"
          class="button button--ghost"
          style="font-size: 11px; padding: 2px 8px"
          :class="{ 'button--active': showCheckpointThreads }"
          :aria-pressed="showCheckpointThreads"
          @click="showCheckpointThreads = !showCheckpointThreads"
        >
          Changed since my review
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
        <template v-if="visibleThreads.length || filteredDraftComments.length">
          <!-- ═══ Azure threads ═══ -->
          <article
            v-for="thread in visibleThreads"
            :key="`${thread.commentKind || 'azure-thread'}:${thread.id}`"
            class="docker-card review-comment-card"
            :data-thread-id="String(thread.id)"
            :data-thread-kind="threadKind(thread)"
            :data-draft-comment-key="threadToCommentKey.get(String(thread.id))"
            tabindex="-1"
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
                <span v-if="hasMissingGitHubReplies(thread)" class="workspace-chip" style="font-size: 10px">
                  Some replies unavailable
                </span>
                <a
                  v-if="hasMissingGitHubReplies(thread) && githubConversationUrl"
                  :href="githubConversationUrl"
                  class="review-timeline__link review-thread-link"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  View PR on GitHub
                </a>
                <button
                  v-if="canLoadGitHubReplies(thread)"
                  type="button"
                  class="button button--ghost button--small"
                  :disabled="loadingReplyThread !== null"
                  @click="loadGitHubReplies(thread)"
                >
                  {{ loadingReplyThread === thread.githubThreadId ? "Loading replies…" : "Load more replies" }}
                </button>
                <span v-if="replyError?.threadId === thread.githubThreadId && replyError" role="alert">
                  {{ replyError.message }}
                </span>
                <span
                  v-if="checkpointLabel(thread)"
                  class="workspace-chip workspace-chip--local"
                  style="font-size: 10px"
                >
                  {{ checkpointLabel(thread) }}
                </span>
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
                    <span
                      v-if="checkpointChange(thread)?.newReplyIds.has(Number(comment.id))"
                      class="workspace-chip workspace-chip--local"
                      style="font-size: 10px"
                      >New reply</span
                    >
                    <span class="review-comment__date">{{ formatRelativeTime(comment.publishedDate) }}</span>
                  </div>
                  <div class="review-comment__body">
                    <MarkdownContent :text="comment.content || ''" :jira-routes="jiraRoutes" />
                  </div>
                  <ul
                    v-if="provider === 'github' && comment.reactions?.length"
                    class="review-reactions"
                    aria-label="Reactions"
                  >
                    <li
                      v-for="reaction in comment.reactions"
                      :key="reaction.kind"
                      class="workspace-chip workspace-chip--local"
                    >
                      {{ gitHubReactionLabels[reaction.kind as GitHubReaction] }} {{ reaction.count }}
                    </li>
                  </ul>
                  <details
                    v-if="canReact && !comment.readOnlyReply && Number.isSafeInteger(comment.id) && comment.id > 0"
                    class="disclosure review-reaction-picker"
                  >
                    <summary>React</summary>
                    <div class="review-reaction-controls">
                      <CustomSelect v-model="reactionKind" :options="reactionOptions" aria-label="Reaction" />
                      <button
                        type="button"
                        class="button button--ghost button--small"
                        :disabled="!!busyAction"
                        @click="setCommentReaction(comment.id, thread.commentKind, true)"
                      >
                        Add reaction
                      </button>
                      <button
                        type="button"
                        class="button button--ghost button--small"
                        :disabled="!!busyAction"
                        @click="setCommentReaction(comment.id, thread.commentKind, false)"
                      >
                        Remove my reaction
                      </button>
                    </div>
                  </details>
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
                <span
                  v-if="draft.status === 'failed'"
                  class="workspace-chip workspace-chip--alert"
                  style="font-size: 10px"
                  :title="lastSyncError(String(threadToCommentKey.get(String(thread.id)) || ''))"
                  >failed</span
                >
                <span v-else class="workspace-chip workspace-chip--local" style="font-size: 10px">{{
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
                :title="
                  isGitHubConversation(thread)
                    ? 'Quote this comment in a new draft'
                    : `Write a reply to this thread — saved as a local draft, published to ${providerLabel} with Push & publish`
                "
                @click="replyToThread(thread)"
              >
                {{ isGitHubConversation(thread) ? "Quote in new comment" : "Reply" }}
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
              <template v-else-if="shape.threadActions === 'gitea' && thread.commentKind === 'gitea-review-comment'">
                <button
                  v-if="thread.status === 'active'"
                  type="button"
                  class="button button--ghost"
                  :disabled="!!busyAction"
                  @click="handleResolveThread(thread.id)"
                >
                  Resolve thread
                </button>
                <button
                  v-else-if="thread.status === 'resolved'"
                  type="button"
                  class="button button--ghost"
                  :disabled="!!busyAction"
                  @click="handleReactivateThread(thread.id)"
                >
                  Reopen thread
                </button>
              </template>
              <template v-else-if="shape.threadActions === 'github'">
                <button
                  v-if="provider === 'github' && thread.status === 'active' && thread.viewerCanResolve === true"
                  type="button"
                  class="button button--ghost"
                  :disabled="!!busyAction"
                  @click="setGitHubThreadResolved(thread.id, true)"
                >
                  Resolve thread
                </button>
                <button
                  v-if="provider === 'github' && thread.status === 'resolved' && thread.viewerCanUnresolve === true"
                  type="button"
                  class="button button--ghost"
                  :disabled="!!busyAction"
                  @click="setGitHubThreadResolved(thread.id, false)"
                >
                  Reopen thread
                </button>
              </template>
            </div>
          </article>

          <!-- ═══ Draft comments (no thread) ═══ -->
          <article
            v-for="comment in filteredDraftComments"
            :key="comment.commentKey"
            class="docker-card review-comment-card"
            :data-draft-comment-key="comment.commentKey"
            tabindex="-1"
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
                      side: comment.payload.lineSide === 'old' ? 'old' : 'new',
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
                     until the author moves it (GitHub) or deletes it and adds it again. -->
                <span
                  v-if="comment.payload?.anchorStale"
                  class="review-comment-stale"
                  data-testid="stale-anchor"
                  :title="String(comment.payload.anchorStaleReason || '')"
                  >{{ staleAnchorMessage }}</span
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
                <span
                  v-if="draft.status === 'failed'"
                  class="workspace-chip workspace-chip--alert"
                  style="font-size: 10px"
                  :title="lastSyncError(comment.commentKey)"
                  >failed</span
                >
                <span v-else class="workspace-chip workspace-chip--local" style="font-size: 10px">{{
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
                  v-if="canMoveAnchor(comment, draft)"
                  type="button"
                  class="button button--ghost"
                  style="font-size: 11px; padding: 2px 8px"
                  :disabled="!!busyAction"
                  @click="
                    $emit(
                      'move-draft',
                      String(comment.commentKey),
                      String(draft.draftId),
                      String(draft.updatedAt || ''),
                    )
                  "
                >
                  Move anchor
                </button>
                <button
                  v-if="canPostAsGeneral(comment, draft)"
                  type="button"
                  :class="['button', 'button--ghost', busyAction === `post-general-${draft.draftId}` && 'button--busy']"
                  style="font-size: 11px; padding: 2px 8px"
                  :disabled="!!busyAction"
                  title="GitHub accepts inline comments only on lines the pull request changes. Turn this draft into a PR conversation comment that names the file and line in its text; review it and queue it again."
                  @click="handlePostAsGeneral(comment, draft)"
                >
                  Post as general comment
                </button>
                <button
                  v-if="provider === 'github' && draft.status === 'draft' && !comment.payload?.anchorStale"
                  type="button"
                  class="button button--ghost"
                  style="font-size: 11px; padding: 2px 8px"
                  :disabled="!!busyAction"
                  @click="handleQueueDraft(draft.draftId)"
                >
                  Queue for publishing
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
          <p>
            {{ isFiltered || showCheckpointThreads ? "No comments match this filter." : "No comments or threads yet." }}
          </p>
        </div>
      </div>

      <!-- GitLab system notes ("added 2 commits", "changed the description"): a secondary, collapsed activity list.
           They are never threads, so they carry no reply, resolve or draft actions. -->
      <details v-if="timeline?.length" class="disclosure review-system-notes" data-testid="gitlab-system-notes">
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
import {
  collectGitHubIssueActivityEvent,
  gitHubIssueEventLabels,
  type GitHubIssue,
} from "../../../../electron/shared/github-issue.js";
import type { GitHubReviewThreadLookup } from "../../../../electron/shared/github-pr-lookup.js";
import { gitHubReactionLabels, type GitHubReaction } from "../../../../electron/shared/github-reaction.js";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import type { ReviewNotificationCommentTarget } from "../../../../electron/shared/review-notification-target.js";
import { useAppStore } from "../../../stores/app.js";
import { useGitUiStore } from "../../../stores/git-ui.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import type { ReviewCheckpointThreadChange } from "../../../lib/github-review-checkpoint.js";
import MarkdownContent from "./MarkdownContent.vue";
import GitHubFailureCallout from "../../common/GitHubFailureCallout.vue";
import { userFacingMessage } from "../../../lib/error-message.js";
import { isGitHubFailureText, readableGitHubFailure } from "../../../lib/github-failure.js";
import { rlog } from "../../../lib/renderer-log.js";
import { GITHUB_DRAFT_ANCHOR_HINT } from "../../../../electron/shared/review-draft-anchor.js";
import CustomSelect from "../../common/CustomSelect.vue";
import { formatRelativeUntil } from "./azurePipelineFormat.js";
import { REVIEW_PROVIDERS, assertNever, type ReviewProviderId } from "../../../../electron/shared/review-providers.js";
import { gitlabNoteKind } from "./gitlabReview.js";

const props = defineProps<{
  prKey: string;
  workspaceId: string;
  jiraRoutes?: Array<{ connectionId: string; label: string; webUrl: string; issueKeyPrefixes: string[] }>;
  provider: ReviewProviderId;
  githubThreadsPartial?: boolean;
  githubIssueCommentsPartial?: boolean;
  githubConversationUrl?: string;
  checkpointThreadChanges?: ReadonlyMap<number | string, ReviewCheckpointThreadChange>;
  githubActivity?: GitHubIssue["activity"];
  githubActivityTarget?: {
    connectionId: string;
    reference: string;
    expectedHeadSha: string;
    expectedBaseSha: string;
    expectedActivityNodeId?: string;
    expectedActivityRestId?: number;
  };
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
  syncQueue?: Array<{ commentKey?: string; status: string; lastError?: string }>;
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
  (event: "move-draft", commentKey: string, draftId: string, updatedAt: string): void;
  (event: "focus-consumed", requestId: string): void;
}>();

const appStore = useAppStore();
const canReact = computed(() => props.provider === "github" && Boolean(appStore.getApi?.()?.setGitHubCommentReaction));
const reactionKind = ref<GitHubReaction>("+1");
const reactionOptions = Object.entries(gitHubReactionLabels).map(([value, label]) => ({ value, label }));

/** The pull request's head or base moved since the pane loaded it: loading more pages can never succeed until a refresh. */
class PullRequestChangedError extends Error {
  constructor() {
    super("The pull request changed since it was loaded. Refresh, then load more.");
  }
}

const loadedReplyThreads = ref(new Map<string, GitHubReviewThreadLookup & { usedCursors: string[] }>());
const loadingReplyThread = ref<string | null>(null);
const replyError = ref<{ threadId: string; message: string }>();
let replyGeneration = 0;
let replyRead: AbortController | undefined;
// The pane rebuilds `githubActivityTarget` (and `githubActivity`) as a new object on every state broadcast, so
// these resets key on the values: only a different pull request or target identity drops loaded pages.
const githubActivityTargetKey = computed(() => {
  const target = props.githubActivityTarget;
  return target
    ? JSON.stringify([
        target.connectionId,
        target.reference,
        target.expectedHeadSha,
        target.expectedBaseSha,
        target.expectedActivityNodeId ?? null,
        target.expectedActivityRestId ?? null,
      ])
    : "";
});
const githubActivityKey = computed(() => (props.githubActivity ? JSON.stringify(props.githubActivity) : ""));
watch(
  [() => props.prKey, githubActivityTargetKey],
  () => {
    replyRead?.abort();
    replyGeneration++;
    loadedReplyThreads.value.clear();
    loadingReplyThread.value = null;
    replyError.value = undefined;
  },
  { flush: "sync" },
);
onBeforeUnmount(() => {
  replyRead?.abort();
  replyGeneration++;
});

function hasMissingGitHubReplies(thread: Record<string, unknown>): boolean {
  return (
    props.provider === "github" &&
    thread.githubRepliesPartial === true &&
    (typeof thread.githubReplyTotal !== "number" || threadComments(thread).length < thread.githubReplyTotal)
  );
}

function canLoadGitHubReplies(thread: Record<string, unknown>): boolean {
  if (typeof thread.githubThreadId !== "string") return false;
  const previous = loadedReplyThreads.value.get(thread.githubThreadId);
  return (
    hasMissingGitHubReplies(thread) &&
    Number.isSafeInteger(thread.id) &&
    Boolean(props.githubActivityTarget && appStore.getApi()?.lookupGitHubPullRequest) &&
    (!previous || Boolean(previous.nextCursor))
  );
}

async function loadGitHubReplies(thread: Record<string, unknown>): Promise<void> {
  const target = props.githubActivityTarget;
  const api = appStore.getApi();
  const threadId = thread.githubThreadId;
  const rootId = thread.id;
  if (
    !target ||
    !api?.lookupGitHubPullRequest ||
    typeof threadId !== "string" ||
    typeof rootId !== "number" ||
    loadingReplyThread.value ||
    !canLoadGitHubReplies(thread)
  )
    return;
  const previous = loadedReplyThreads.value.get(threadId);
  const cursor = previous?.nextCursor;
  const current = replyGeneration;
  const controller = new AbortController();
  replyRead = controller;
  loadingReplyThread.value = threadId;
  replyError.value = undefined;
  try {
    const { prKey, headSha, baseSha, pullRequestNodeId, pullRequestRestId, reviewThread } =
      await api.lookupGitHubPullRequest(
        {
          ...target,
          reviewThread: {
            threadId,
            rootId,
            ...(cursor &&
              previous && {
                continuation: { cursor, knownReplyIds: previous.replies.slice(-1000).map(({ id }) => id) },
              }),
          },
        },
        controller.signal,
      );
    if (current !== replyGeneration) return;
    if (
      prKey.toLowerCase() !== props.prKey.toLowerCase() ||
      headSha !== target.expectedHeadSha ||
      baseSha !== target.expectedBaseSha ||
      (target.expectedActivityNodeId && pullRequestNodeId && pullRequestNodeId !== target.expectedActivityNodeId) ||
      (target.expectedActivityRestId !== undefined && pullRequestRestId !== target.expectedActivityRestId)
    ) {
      // A retry can never work until the pane is refreshed: say so instead of blaming GitHub.
      throw new PullRequestChangedError();
    }
    if (reviewThread?.threadId !== threadId || reviewThread.rootId !== rootId) {
      throw new Error("GitHub did not return this review thread.");
    }
    const replies = new Map((previous?.replies || []).map((reply) => [reply.id, reply]));
    for (const reply of reviewThread.replies) {
      if (
        !Number.isSafeInteger(reply.id) ||
        reply.id <= 0 ||
        reply.id === rootId ||
        !Number.isSafeInteger(reply.parentCommentId) ||
        reply.parentCommentId <= 0 ||
        reply.parentCommentId === reply.id
      ) {
        throw new Error("GitHub returned an invalid review reply.");
      }
      if (!replies.has(reply.id)) replies.set(reply.id, reply);
    }
    const usedCursors = [...(previous?.usedCursors || []), ...(cursor ? [cursor] : [])];
    const nextCursor =
      reviewThread.nextCursor && !usedCursors.includes(reviewThread.nextCursor) ? reviewThread.nextCursor : undefined;
    if (!previous && !replies.size && !nextCursor) throw new Error("No additional replies are available from GitHub.");
    loadedReplyThreads.value.set(threadId, {
      ...reviewThread,
      replies: [...replies.values()],
      nextCursor,
      usedCursors,
    });
  } catch (error) {
    if (current === replyGeneration) {
      replyError.value = {
        threadId,
        message: readableGitHubFailure(userFacingMessage(error, "Could not load replies.")),
      };
      rlog("warn", "[github-review] could not load more replies", {
        reason: error instanceof PullRequestChangedError ? "pull-request-changed" : "failed",
        message: userFacingMessage(error, "unknown error"),
      });
    }
  } finally {
    if (replyRead === controller) replyRead = undefined;
    if (current === replyGeneration) loadingReplyThread.value = null;
  }
}

const moreTimeline = ref<GitHubIssue["activity"]>();
const githubTimeline = computed(() => moreTimeline.value || props.githubActivity);
const timelineLoading = ref(false);
const timelineError = ref("");
let timelineGeneration = 0;
let timelineRead: AbortController | undefined;
const conflictingTimelineEvents = new Set<string>();
watch(
  [() => props.prKey, githubActivityKey, githubActivityTargetKey],
  () => {
    timelineRead?.abort();
    conflictingTimelineEvents.clear();
    timelineGeneration++;
    moreTimeline.value = undefined;
    timelineLoading.value = false;
    timelineError.value = "";
  },
  { flush: "sync" },
);
onBeforeUnmount(() => {
  timelineRead?.abort();
  timelineGeneration++;
});

async function loadMoreTimeline() {
  const request = props.githubActivityTarget;
  const previous = githubTimeline.value;
  const prKey = props.prKey;
  const activityPage = previous?.nextPage;
  if (!request || !previous || !activityPage || timelineLoading.value) return;
  const generation = timelineGeneration;
  const controller = new AbortController();
  timelineRead = controller;
  timelineLoading.value = true;
  timelineError.value = "";
  try {
    const page = await appStore.getApi()?.lookupGitHubPullRequest?.({ ...request, activityPage }, controller.signal);
    if (generation !== timelineGeneration) return;
    if (!page?.activity) throw new Error("Timeline page could not be verified.");
    if (
      page.prKey !== prKey ||
      (request.expectedActivityNodeId &&
        page.pullRequestNodeId &&
        page.pullRequestNodeId !== request.expectedActivityNodeId) ||
      (request.expectedActivityRestId !== undefined && page.pullRequestRestId !== request.expectedActivityRestId) ||
      page.headSha !== request.expectedHeadSha ||
      page.baseSha !== request.expectedBaseSha
    ) {
      throw new PullRequestChangedError();
    }
    if (page.activity.state === "unavailable") throw new Error("Timeline page is unavailable.");
    const events = new Map(previous.events.map((event) => [event.id, event]));
    for (const event of page.activity.events) collectGitHubIssueActivityEvent(events, conflictingTimelineEvents, event);
    moreTimeline.value = {
      ...page.activity,
      events: [...events.values()],
      ...(conflictingTimelineEvents.size && { state: "partial" as const }),
    };
    if (page.activity.nextPage === activityPage) {
      timelineError.value = "Could not load more timeline events. Try again.";
    }
  } catch (error) {
    if (generation === timelineGeneration) {
      timelineError.value =
        error instanceof PullRequestChangedError
          ? error.message
          : isGitHubFailureText(userFacingMessage(error))
            ? readableGitHubFailure(userFacingMessage(error))
            : "Could not load more timeline events. Try again.";
      rlog("warn", "[github-review] could not load more timeline events", {
        reason: error instanceof PullRequestChangedError ? "pull-request-changed" : "failed",
        message: userFacingMessage(error, "unknown error"),
      });
    }
  } finally {
    if (timelineRead === controller) timelineRead = undefined;
    if (generation === timelineGeneration) timelineLoading.value = false;
  }
}

const jiraRoutes = computed(() => props.jiraRoutes || []);
const gitUiStore = useGitUiStore();
const notifications = useNotificationStore();

// GitHub drafts can be re-anchored (Move anchor); the other providers' drafts must be deleted and added again.
const STALE_ANCHOR_MESSAGES: Record<ReviewProviderId, string> = {
  github: "Anchor out of date. Use Move anchor to place it on the current diff before publishing.",
  "azure-devops": "Anchor out of date. Delete this comment and add it again before publishing.",
  gitea: "Anchor out of date. Add the comment again on the current diff before publishing.",
  gitlab: "Anchor out of date. Delete this comment and add it again before publishing.",
};
const staleAnchorMessage = computed(() => STALE_ANCHOR_MESSAGES[props.provider]);
const providerLabel = computed(() => REVIEW_PROVIDERS[props.provider]?.label ?? "the provider");

const prNoun = computed(() => REVIEW_PROVIDERS[props.provider]?.prNoun ?? "pull request");

const prNounShort = computed(() => REVIEW_PROVIDERS[props.provider]?.prNounShort ?? "PR");

/**
 * Per-provider thread wording and kinds. The record is exhaustive: a provider added to the registry fails typecheck
 * here. `threadActions` is how a thread is resolved (`discussion`: GitLab's resolvable discussions, `numeric`: the
 * numeric-id thread status of Azure DevOps, `github`: GitHub review threads, resolved through GitHub's own API).
 */
interface CommentsShape {
  activeFilterTitle: string;
  activeFilterLabel: string;
  staleLabel: string;
  reactivateFailure: string;
  threadActions: "discussion" | "numeric" | "github" | "gitea";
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
    activeFilterTitle: "Show only unresolved threads",
    activeFilterLabel: "Active",
    staleLabel: "older context",
    reactivateFailure: "Reactivate thread failed",
    threadActions: "github",
    defaultKind: "github-review-comment",
    normalizesKind: false,
    discussionStatuses: false,
  },
  gitea: {
    activeFilterTitle: "Show only unresolved threads",
    activeFilterLabel: "Unresolved",
    staleLabel: "older context",
    reactivateFailure: "Unresolve thread failed",
    threadActions: "gitea",
    defaultKind: "gitea-review-comment",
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
const showCheckpointThreads = defineModel<boolean>("checkpointOnly", { default: false });
function checkpointChange(thread: { id?: unknown; filePath?: unknown }) {
  if (!thread.filePath) return undefined;
  if (props.provider === "gitlab") return props.checkpointThreadChanges?.get(String(thread.id));
  if (props.provider === "github") return props.checkpointThreadChanges?.get(Number(thread.id));
  return undefined;
}

function checkpointLabel(thread: { id?: unknown; filePath?: unknown }) {
  const change = checkpointChange(thread);
  if (!change) return "";
  if (change.kind === "new") return "New since my review";
  if (change.kind === "resolved") return "Resolved since my review";
  if (change.kind === "reopened") return "Reopened since my review";
  return change.newReplyIds.size ? "New replies since my review" : "Changed since my review";
}

const visibleThreads = computed(() =>
  showCheckpointThreads.value
    ? props.filteredThreads.filter((thread) => checkpointChange(thread))
    : props.filteredThreads,
);
watch(
  () => [props.prKey, props.provider, props.checkpointThreadChanges?.size] as const,
  ([prKey, provider, count], previous) => {
    if (prKey !== previous[0] || provider !== previous[1] || !count) showCheckpointThreads.value = false;
  },
);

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
    showCheckpointThreads.value = false;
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
  const comments = Array.isArray(thread.comments) ? thread.comments : [];
  const extra = loadedReplyThreads.value.get(thread.githubThreadId);
  if (!extra || extra.rootId !== thread.id || !extra.replies.length) return comments;
  const existing = new Set(comments.map((comment) => Number(comment.id)));
  const replies = extra.replies
    .filter((comment) => !existing.has(comment.id))
    .map((comment) => ({ ...comment, content: comment.body, publishedDate: comment.createdAt, readOnlyReply: true }));
  return [...comments, ...replies].sort(
    (a, b) => Date.parse(a.publishedDate || "") - Date.parse(b.publishedDate || ""),
  );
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
  if (s === "unknown") return "Status unavailable";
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

async function setCommentReaction(commentId: number, kind: unknown, present: boolean) {
  if (!canReact.value || busyAction.value) return;
  busyAction.value = `github-reaction-${commentId}`;
  try {
    await notifications.runWithToast("Update GitHub reaction failed", () =>
      appStore.setGitHubCommentReaction({
        prKey: props.prKey,
        commentId,
        commentKind: kind === "github-issue-comment" ? kind : "github-review-comment",
        reaction: reactionKind.value,
        present,
      }),
    );
  } finally {
    busyAction.value = "";
  }
}

async function setGitHubThreadResolved(rootCommentId: number, resolved: boolean) {
  if (busyAction.value) return;
  busyAction.value = `github-thread-${rootCommentId}`;
  try {
    await notifications.runWithToast("Update GitHub review thread failed", () =>
      appStore.setGitHubReviewThreadResolved(props.prKey, rootCommentId, resolved),
    );
  } finally {
    busyAction.value = "";
  }
}

async function handleQueueDraft(draftId: string) {
  busyAction.value = `queue-${draftId}`;
  try {
    await notifications.runWithToast("Queue draft failed", () => appStore.queueReviewBridgeDraft(props.prKey, draftId));
  } finally {
    busyAction.value = "";
  }
}

function syncRowsFor(commentKey: string) {
  return (props.syncQueue || []).filter((row) => row.commentKey === commentKey);
}

function lastSyncError(commentKey: string): string {
  return syncRowsFor(commentKey).find((row) => row.lastError)?.lastError || "";
}

// A GitHub inline draft whose anchor GitHub cannot accept: no verified patch
// anchor, a stale one, or a publish that asked to re-anchor it. Never while
// its publish is in flight or may already be on GitHub.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function canPostAsGeneral(comment: Record<string, any>, draft: Record<string, any>): boolean {
  const payload = comment.payload || {};
  if (props.provider !== "github" || comment.remoteThreadId != null) return false;
  if (!payload.filePath && payload.lineNumber == null) return false;
  if (!["draft", "ready-to-sync", "failed"].includes(draft.status)) return false;
  const rows = syncRowsFor(String(comment.commentKey));
  if (rows.some((row) => row.status === "processing" || row.status === "needs-verification")) return false;
  return (
    !payload.githubDiffAnchor ||
    payload.anchorStale === true ||
    // The backend asks for a new anchor with GITHUB_DRAFT_ANCHOR_HINT; rows saved by an older version say "re-anchor".
    rows.some(
      (row) => (row.lastError || "").includes(GITHUB_DRAFT_ANCHOR_HINT) || /re-anchor/i.test(row.lastError || ""),
    )
  );
}

// "Move anchor" is offered for every GitHub inline draft the backend lets the user move (draft, queued or failed),
// but never while its publish is in flight or may already be on GitHub.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function canMoveAnchor(comment: Record<string, any>, draft: Record<string, any>): boolean {
  if (props.provider !== "github" || !comment.payload?.filePath || !comment.payload?.lineNumber) return false;
  if (!["draft", "ready-to-sync", "failed"].includes(draft.status)) return false;
  return !syncRowsFor(String(comment.commentKey)).some((row) => !["pending", "failed"].includes(row.status));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function handlePostAsGeneral(comment: Record<string, any>, draft: Record<string, any>) {
  busyAction.value = `post-general-${draft.draftId}`;
  try {
    await notifications.runWithToast("Post as general comment failed", () =>
      appStore.createReviewBridgeDraftComment({
        prKey: props.prKey,
        postAsGeneral: {
          commentKey: String(comment.commentKey),
          draftId: String(draft.draftId),
          draftUpdatedAt: String(draft.updatedAt || ""),
        },
      }),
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
    case "gitea":
      await appStore.giteaRequest({ operation: "resolve-thread", prKey: props.prKey, id: Number(threadId), resolved });
      return;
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

function isGitHubConversation(thread: { commentKind?: unknown }) {
  return props.provider === "github" && thread.commentKind === "github-issue-comment";
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function replyToThread(thread: Record<string, any>): void {
  const prKey = props.prKey;
  const quoteInNewComment = isGitHubConversation(thread);
  const quote = quoteInNewComment ? String(threadComments(thread)[0]?.content || "").trim() : "";
  appStore.openDialog("TextAreaDialog", {
    eyebrow: "Review Bridge",
    title: quoteInNewComment ? "New comment with quote" : "Reply to thread",
    label: quoteInNewComment ? "Comment" : "Reply",
    value: quote ? `${quote.replace(/^/gm, "> ")}\n\n` : "",
    placeholder: quoteInNewComment ? "Write your comment..." : "Write your reply...",
    submitLabel: quoteInNewComment ? "Create draft" : "Create & queue",
    onCancel: () => appStore.closeDialog(),
    onSubmit: async (content: string) => {
      const created = await notifications.runWithToast("Create draft failed", () =>
        appStore.createReviewBridgeDraftComment({
          prKey,
          body: content,
          ...(quoteInNewComment ? {} : { threadId: thread.id }),
          authorAgent: "human",
          autoQueue: !quoteInNewComment,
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
.review-reaction-controls,
.review-reactions {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  list-style: none;
  margin: 4px 0 0;
  padding: 0;
}
/* Separate the Timeline card from the Comments card below it. It keeps its
   height: the panel is a flex column and would otherwise squeeze it. */
.review-timeline {
  flex: 0 0 auto;
  margin-bottom: 8px;
  font-size: 12px;
}
.review-timeline > summary {
  font-size: 12px;
}
.review-timeline__count {
  margin-left: 6px;
  padding: 0 6px;
  border-radius: 8px;
  background: rgba(var(--tint), 0.08);
  font-size: 10px;
}
.review-timeline > .git-card__hint {
  margin: 0 0 4px;
  font-size: 11px;
}
.review-timeline__list {
  display: grid;
  gap: 3px;
}
.review-timeline__event {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.review-timeline__date,
.review-timeline__actor {
  color: var(--muted);
  font-size: 11px;
  white-space: nowrap;
}
.review-timeline__date {
  font-variant-numeric: tabular-nums;
}
.review-timeline__link {
  color: var(--accent);
  text-decoration: none;
}
.review-timeline__link:hover {
  text-decoration: underline;
}
.review-timeline__more {
  justify-self: start;
  margin-top: 6px;
}
.review-thread-link {
  font-size: 11px;
}
.review-partial-hint {
  flex: 0 0 auto;
  margin: 0 0 6px;
  font-size: 12px;
}
/* The Sync failed banner focuses the draft it links to. */
.review-comment-card[tabindex="-1"]:focus {
  outline: none;
  border-left-color: var(--accent);
}
.review-reaction-picker {
  margin-top: 4px;
}
.review-reaction-picker > summary {
  font-size: 11px;
}
.review-reaction-controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  --cs-width: 150px;
}
/* Same height as the small buttons beside it. */
.review-reaction-controls :deep(.custom-select__button) {
  padding: 3px 8px;
  font-size: 11px;
}
/* Phone layouts (the app's mobile query): the tab scrolls as one. A card that
   shrinks to fit would leave its list a sliver under the Timeline and the
   filter bar. Controls get 34px touch targets. */
@media (max-width: 768px), (max-height: 500px) {
  .review-card--stack {
    flex: 0 0 auto;
  }
  .review-card__list--dense {
    max-height: none;
    overflow: visible;
  }
  .review-panel .button,
  .review-reaction-controls :deep(.custom-select__button) {
    min-height: 34px;
  }
  /* The search box ends the filter bar: as tall as the chips, filling its row. */
  .review-panel input.input {
    flex: 1 1 auto;
    min-height: 34px;
  }
  .review-timeline > summary,
  .review-reaction-picker > summary,
  .review-thread-link {
    min-height: 34px;
  }
  .review-thread-link {
    display: inline-flex;
    align-items: center;
  }
  .review-timeline[open] > summary,
  .review-reaction-picker[open] > summary {
    margin-bottom: 0;
  }
}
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
