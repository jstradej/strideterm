import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  matchesGitHubCommentReservation,
  matchesGitHubReceiptTarget,
  type GitHubCommentReceipt,
} from "./github-comment-receipt.js";
import { gitHubReviewStates, type GitHubInlineReviewReceipt } from "./github-inline-review-receipt.js";
import {
  GitHubCommentPublishUncertainError,
  GitHubReviewPublishUncertainError,
} from "./github-comment-publish-error.js";
import {
  sameGitHubDiffIdentity,
  type GitHubDiffIdentity,
  type GitHubDiffSnapshot,
  type GitHubReviewAnchor,
} from "./github-review-anchor.js";
import {
  buildPrExportDir,
  buildCommentStatus,
  buildCommentSummary,
  buildCommentTitle,
  collapseText,
  firstNonEmpty,
  isActiveThread,
  toThreadExport,
} from "./review-bridge-format.js";
import { requireReviewProvider } from "../shared/review-providers.js";
import { fromJson, isThreadId, normalizeThreadId, toJson } from "./review-bridge-store-support.js";
import type { ClaimedDraft, InlineReviewSelection, SqlRow, SyncSummary } from "./review-bridge-store-support.js";
import type { openReviewBridgeDatabase } from "./review-bridge-schema.js";

/** What the sync operations read from a pull request context; the store's own type passes through. */
interface ReviewBridgeSyncContext {
  provider: string;
  threads: { id: unknown; comments: SqlRow[] }[];
}

export interface ReviewBridgeSyncCtx<TContext extends ReviewBridgeSyncContext> {
  db: DatabaseSync;
  statements: ReturnType<typeof openReviewBridgeDatabase>["statements"];
  normalizedRoot: string;
  enqueue: <T>(operation: () => Promise<T>) => Promise<T>;
  ensureOpen: () => void;
  withTransaction: <T>(fn: () => T) => T;
  readContext: (prKey: string) => TContext | null;
  finishAndExport: (prKey: string) => Promise<TContext | null>;
}

/** The store operations that exchange data with the provider: import, seen marker and publishing. */
export function createReviewBridgeSync<TContext extends ReviewBridgeSyncContext>(ctx: ReviewBridgeSyncCtx<TContext>) {
  const { db, statements, normalizedRoot, enqueue, ensureOpen, withTransaction, readContext, finishAndExport } = ctx;

  function finishClaimedPublish(
    { queueEntry, draftRow, commentRow }: ClaimedDraft,
    failure: string | null,
    uncertain: boolean,
  ): void {
    if (failure === null) {
      // The next provider sync will import the published comment.
      statements.deleteDraftById.run(draftRow.draft_id);
      statements.deleteCommentByKey.run(commentRow.comment_key);
      statements.deleteQueueByDraft.run(`sync:${draftRow.draft_id}`);
      return;
    }
    const failedAt = new Date().toISOString();
    statements.updateQueueState.run(
      String(queueEntry.status).startsWith("github-inline-")
        ? uncertain
          ? "github-inline-uncertain"
          : "github-inline-failed"
        : uncertain
          ? "github-comment-uncertain"
          : "failed",
      Number(queueEntry.attempts || 0) + 1,
      failure,
      queueEntry.payload_json || "{}",
      failedAt,
      queueEntry.queue_id,
    );
    statements.updateDraftState.run("failed", failedAt, draftRow.payload_json || "{}", draftRow.draft_id);
    statements.updateCommentState.run("conflict", failedAt, commentRow.comment_key);
  }

  function buildDismissMissingCommentsSql(threadIds: Array<number | string>): string {
    return `
      UPDATE review_comments
      SET status = 'dismissed', updated_at = ?
      WHERE pr_key = ? AND remote_thread_id IS NOT NULL AND remote_thread_id NOT IN (${threadIds.map(() => "?").join(", ")})
    `;
  }

  return {
    async syncPullRequest(summary: SyncSummary) {
      ensureOpen();
      if (!summary?.prKey) {
        throw new Error("Pull request summary with prKey is required.");
      }
      return enqueue(async () => {
        const now = new Date().toISOString();
        // Merge review comment threads and issue comments (GitHub general conversation)
        // into a unified thread list. Issue comments become virtual threads with a single comment.
        const reviewThreads = (summary.threads || []).map((thread) => toThreadExport(thread));
        const issueThreads = (summary.issueComments || []).map((comment) =>
          toThreadExport({
            id: comment.id,
            status: "active",
            filePath: "",
            lineStart: null,
            lineEnd: null,
            publishedDate: comment.createdAt || null,
            lastUpdatedDate: comment.updatedAt || comment.createdAt || null,
            comments: [
              {
                id: comment.id,
                parentCommentId: 0,
                content: comment.body || "",
                publishedDate: comment.createdAt || null,
                lastUpdatedDate: comment.updatedAt || null,
                commentType: "text",
                author: comment.author || {},
              },
            ],
          }),
        );
        const threads = [...reviewThreads, ...issueThreads];
        const exportDir = buildPrExportDir(normalizedRoot, {
          provider: requireReviewProvider(summary.provider).id,
          connectionId: summary.connectionId,
          repository: summary.repository,
          pullRequest: summary.pullRequest,
        });
        const existingCommentStatuses = new Map(
          (statements.selectCommentStatusesByPr.all(summary.prKey) as SqlRow[]).map((row) => [
            String(row.remote_thread_id),
            String(row.status || ""),
          ]),
        );

        withTransaction(() => {
          // Only GitHub contexts carry a diff revision and review-comment identity to merge with.
          let previous: SqlRow | undefined;
          if (summary.provider === "github") {
            previous = statements.selectPullRequestContext.get(summary.prKey) as SqlRow | undefined;
          }
          const previousPayload = fromJson<{
            githubDiffRevision?: GitHubDiffSnapshot;
            githubReviewCommentIdentity?: GitHubDiffIdentity;
          }>(previous?.payload_json, {});
          const previousRevision = previousPayload.githubDiffRevision;
          const commentIdentity = summary.githubDiffIdentity || summary.githubDiffRevision;
          const partialReviewComments = summary.provider === "github" && summary.githubReviewCommentsPartial === true;
          const mergePartialThreads = Boolean(
            partialReviewComments &&
            previous?.connection_id === summary.connectionId &&
            commentIdentity &&
            previousPayload.githubReviewCommentIdentity &&
            sameGitHubDiffIdentity(previousPayload.githubReviewCommentIdentity, commentIdentity),
          );
          const preserveGitHubDiff =
            summary.githubDiffRevision === undefined &&
            Boolean(
              previousRevision &&
              summary.githubDiffIdentity &&
              previous?.connection_id === summary.connectionId &&
              sameGitHubDiffIdentity(previousRevision, summary.githubDiffIdentity) &&
              previousRevision.headSha === summary.pullRequest?.sourceCommitId &&
              previousRevision.baseSha === summary.pullRequest?.targetCommitId,
            );
          statements.upsertPullRequest.run(
            summary.prKey,
            requireReviewProvider(summary.provider).id,
            summary.connectionId || "",
            summary.existingWorkspaceId || "",
            summary.reviewWorkspaceId || "",
            summary.repository?.id || "",
            summary.repository?.name || "",
            summary.project?.id || "",
            summary.project?.name || "",
            Number(summary.pullRequest?.id || 0),
            summary.pullRequest?.title || "",
            summary.pullRequest?.sourceRefName || "",
            summary.pullRequest?.targetRefName || "",
            summary.pullRequest?.status || "",
            summary.role || "",
            summary.lastRemoteActivityAt || null,
            summary.lastSeenActivityAt || null,
            now,
            exportDir,
            preserveGitHubDiff ? previous?.changed_files_json : toJson(summary.changedFiles || []),
            toJson(summary.localChangedFiles || []),
            toJson({
              githubDiffRevision: preserveGitHubDiff ? previousRevision : summary.githubDiffRevision,
              giteaRevision: summary.giteaRevision,
              ...(summary.provider === "github" && {
                githubReviewCommentIdentity: commentIdentity || undefined,
                githubReviewCommentsPartial: partialReviewComments,
              }),
              webUrl: summary.pullRequest?.webUrl || summary.pullRequest?.url || "",
              attentionReason: summary.attentionReason || "",
              myVote: summary.myVote ?? 0,
              checks: summary.checks || null,
              mergeStatus: summary.pullRequest?.mergeStatus || "",
              creationDate: summary.pullRequest?.creationDate || null,
              author: summary.author || null,
              reviewerSummary: summary.reviewerSummary || null,
            }),
          );
          if (!mergePartialThreads) {
            statements.deleteThreadCommentsForPr.run(summary.prKey);
            statements.deleteThreadsForPr.run(summary.prKey);
          }

          const activeThreadIds: Array<number | string> = [];
          for (const thread of threads) {
            if (mergePartialThreads) statements.deleteThreadById.run(summary.prKey, Number(thread.id || 0));
            statements.insertThread.run(
              summary.prKey,
              normalizeThreadId(thread.id) ?? 0,
              thread.status || "unknown",
              Number(Boolean(thread.isDeleted)),
              thread.filePath || "",
              Number.isInteger(thread.lineStart) ? thread.lineStart : null,
              Number.isInteger(thread.lineEnd) ? thread.lineEnd : null,
              thread.publishedDate || null,
              thread.lastUpdatedDate || null,
              toJson({}),
            );

            const threadId = normalizeThreadId(thread.id);
            if (threadId !== null) {
              activeThreadIds.push(threadId);
            }

            for (const comment of thread.comments || []) {
              if (mergePartialThreads) {
                statements.deleteThreadCommentById.run(summary.prKey, Number(thread.id || 0), Number(comment.id || 0));
              }
              statements.insertThreadComment.run(
                summary.prKey,
                threadId ?? 0,
                Number(comment.id || 0),
                Number(comment.parentCommentId ?? 0),
                "remote",
                firstNonEmpty(comment.author?.displayName, comment.author?.uniqueName, "Unknown author"),
                comment.content || "",
                collapseText(comment.content || ""),
                "inbound",
                comment.publishedDate || null,
                comment.lastUpdatedDate || null,
                toJson({ commentType: comment.commentType || "text" }),
              );
            }

            const commentKey = `${summary.prKey}:thread:${thread.id}`;
            const existingStatus = existingCommentStatuses.get(String(thread.id)) || "";
            const commentStatus = buildCommentStatus(thread, existingStatus);
            const commentPayload = {
              threadId: thread.id,
              filePath: thread.filePath || "",
              lineStart: Number.isInteger(thread.lineStart) ? thread.lineStart : null,
              lineEnd: Number.isInteger(thread.lineEnd) ? thread.lineEnd : null,
            };
            // Preserve existing display_index or assign next available
            const existingComment = statements.selectCommentByKey.get(commentKey) as SqlRow | undefined;
            const displayIndex =
              existingComment?.display_index ?? (statements.nextDisplayIndex.get(summary.prKey) as SqlRow).next_index;
            statements.upsertComment.run(
              commentKey,
              summary.prKey,
              threadId ?? 0,
              "answer-question",
              displayIndex,
              buildCommentTitle(thread),
              buildCommentSummary(thread),
              commentStatus,
              isActiveThread(thread) ? "high" : "low",
              "",
              `${summary.lastRemoteActivityAt || ""}:${thread.lastUpdatedDate || thread.publishedDate || ""}`,
              "",
              now,
              now,
              toJson(commentPayload),
            );
          }

          if (partialReviewComments) return;

          if (activeThreadIds.length) {
            db.prepare(buildDismissMissingCommentsSql(activeThreadIds)).run(now, summary.prKey, ...activeThreadIds);
          } else {
            statements.dismissAllCommentsForPr.run(now, summary.prKey);
          }

          // Clean up successfully published local comments and their drafts/queue entries.
          // These are now represented as remote thread_comments — keeping them would cause duplicates.
          const syncedComments = db
            .prepare(`SELECT comment_key FROM review_comments WHERE pr_key = ? AND status = 'synced'`)
            .all(summary.prKey) as SqlRow[];
          for (const row of syncedComments) {
            db.prepare(`DELETE FROM draft_responses WHERE comment_key = ?`).run(row.comment_key);
            db.prepare(`DELETE FROM sync_queue WHERE comment_key = ?`).run(row.comment_key);
            db.prepare(`DELETE FROM review_comments WHERE comment_key = ?`).run(row.comment_key);
          }
        });

        return finishAndExport(summary.prKey);
      });
    },
    async markPullRequestSeen(prKey: string, lastSeenActivityAt?: string | null) {
      ensureOpen();
      if (!prKey) {
        throw new Error("Pull request key is required.");
      }
      return enqueue(async () => {
        statements.markSeen.run(lastSeenActivityAt || new Date().toISOString(), prKey);
        return finishAndExport(prKey);
      });
    },
    async syncPendingDrafts(prKey: string, publishDraft: (input: Record<string, unknown>) => Promise<unknown>) {
      ensureOpen();
      if (!prKey) {
        throw new Error("Pull request key is required.");
      }
      if (typeof publishDraft !== "function") {
        throw new Error("publishDraft callback is required.");
      }
      // Claim inside the queue, publish OUTSIDE it, record each outcome inside it
      // again. `publishDraft` reaches the provider manager, which writes to this
      // store itself (Azure `addPullRequestComment` -> `ensurePullRequestDetail`
      // -> `syncPullRequest`). Awaited inside the queue, that write was queued
      // behind the operation waiting for it: the publish never finished and every
      // later draft save, delete and PR refresh hung until the app restarted. A
      // slow provider must not hold every other draft hostage either. While an
      // entry is claimed ('processing') it cannot be edited, re-queued or deleted
      // (`assertNotPublishing`), so what is recorded is what was sent.
      const claimed = await enqueue(async () => {
        const entries: Array<ClaimedDraft & { input: Record<string, unknown> }> = [];
        const context = readContext(prKey);
        const pendingEntries = statements.selectPendingQueueByPr.all(prKey) as SqlRow[];
        withTransaction(() => {
          for (const queueEntry of pendingEntries) {
            const now = new Date().toISOString();
            const queuePayload = fromJson<Record<string, unknown>>(queueEntry.payload_json, {});
            const draftRow =
              (statements.selectDraftById.get((queuePayload.draftId as string) || "") as SqlRow | undefined) || null;
            const commentRow = queueEntry.comment_key
              ? (statements.selectCommentByKey.get(queueEntry.comment_key as string) as SqlRow | undefined) || null
              : null;
            if (!draftRow || !commentRow) {
              statements.updateQueueState.run(
                String(queueEntry.status).startsWith("github-inline-") ? "github-inline-failed" : "failed",
                Number(queueEntry.attempts || 0) + 1,
                "Draft or comment is missing.",
                queueEntry.payload_json || "{}",
                now,
                queueEntry.queue_id,
              );
              continue;
            }
            const thread = context?.threads.find((entry) => entry.id === commentRow.remote_thread_id) || null;
            const parentCommentId = Number((thread?.comments || []).at(-1)?.id || 0);
            // Only a GitHub publish reserves an audit operation id up front.
            let reservedOperationId: string | undefined;
            if (context?.provider === "github") reservedOperationId = randomUUID();
            const reservedQueueEntry: SqlRow = reservedOperationId
              ? { ...queueEntry, payload_json: toJson({ ...queuePayload, auditOperationId: reservedOperationId }) }
              : queueEntry;
            statements.updateQueueState.run(
              String(queueEntry.status).startsWith("github-inline-") ? "github-inline-processing" : "processing",
              Number(queueEntry.attempts || 0) + 1,
              "",
              reservedQueueEntry.payload_json || "{}",
              now,
              queueEntry.queue_id,
            );
            entries.push({
              queueEntry: reservedQueueEntry,
              draftRow,
              commentRow,
              input: {
                prKey,
                ...(reservedOperationId && { reservedOperationId }),
                queueId: queueEntry.queue_id,
                draftId: draftRow.draft_id,
                commentKey: commentRow.comment_key,
                body: (draftRow.body as string) || "",
                remoteThreadId: isThreadId(commentRow.remote_thread_id)
                  ? (commentRow.remote_thread_id as number | string)
                  : null,
                parentCommentId,
                comment: fromJson<Record<string, unknown>>(commentRow.payload_json, {}),
                draft: fromJson<Record<string, unknown>>(draftRow.payload_json, {}),
              },
            });
          }
        });
        return entries;
      });

      for (const { queueEntry, draftRow, commentRow, input } of claimed) {
        let failure: string | null = null;
        let uncertain = false;
        let receipt: GitHubCommentReceipt | undefined;
        try {
          const result = (await publishDraft(input)) as GitHubCommentReceipt | undefined;
          if (input.reservedOperationId || result?.kind === "github-comment") {
            if (!matchesGitHubCommentReservation(result, input.reservedOperationId, prKey)) {
              throw new GitHubCommentPublishUncertainError();
            }
            receipt = result;
          }
        } catch (error) {
          uncertain = error instanceof GitHubCommentPublishUncertainError;
          failure = error instanceof Error ? error.message : String(error || "Sync failed.");
        }
        await enqueue(async () =>
          withTransaction(() => {
            if (receipt) {
              statements.insertGitHubCommentReceipt.run(
                receipt.auditOperationId,
                prKey,
                draftRow.draft_id,
                receipt.commentId,
                receipt.targetUrl,
                new Date().toISOString(),
              );
            }
            finishClaimedPublish({ queueEntry, draftRow, commentRow }, failure, uncertain);
          }),
        );
      }

      return enqueue(async () => finishAndExport(prKey));
    },
    async syncGitHubInlineReview(
      prKey: string,
      selection: readonly InlineReviewSelection[],
      publish: (
        drafts: readonly { body: string; anchor: GitHubReviewAnchor }[],
        auditOperationId: string,
      ) => Promise<GitHubInlineReviewReceipt>,
      event: keyof typeof gitHubReviewStates,
    ) {
      ensureOpen();
      if (!selection.length || new Set(selection.map(({ draftId }) => draftId)).size !== selection.length) {
        throw new Error("Select at least one unique queued GitHub inline draft.");
      }

      const auditOperationId = randomUUID();
      const claimed = await enqueue(async () =>
        withTransaction(() => {
          if (readContext(prKey)?.provider !== "github") throw new Error("A GitHub pull request is required.");
          const queued = new Map(
            (statements.selectPendingQueueByPr.all(prKey) as SqlRow[]).map((row) => [row.queue_id, row]),
          );
          const entries = selection.map(({ draftId, draftUpdatedAt, queueUpdatedAt }) => {
            const queueEntry = queued.get(`sync:${draftId}`);
            const draftRow = statements.selectDraftById.get(draftId) as SqlRow | undefined;
            const commentRow = queueEntry?.comment_key
              ? (statements.selectCommentByKey.get(queueEntry.comment_key) as SqlRow | undefined)
              : undefined;
            const anchor = fromJson<{ githubDiffAnchor?: GitHubReviewAnchor }>(
              commentRow?.payload_json,
              {},
            ).githubDiffAnchor;
            if (
              (queueEntry?.status !== "github-inline-pending" && queueEntry?.status !== "github-inline-failed") ||
              queueEntry.updated_at !== queueUpdatedAt ||
              draftRow?.updated_at !== draftUpdatedAt ||
              draftRow?.pr_key !== prKey ||
              draftRow.comment_key !== queueEntry.comment_key ||
              commentRow?.pr_key !== prKey ||
              commentRow.remote_thread_id != null ||
              anchor?.version !== 1 ||
              anchor.prKey !== prKey
            ) {
              throw new Error("The selected GitHub inline drafts changed. Review the queue and confirm again.");
            }
            const payload = fromJson<Record<string, unknown>>(queueEntry.payload_json, {});
            return {
              queueEntry: { ...queueEntry, payload_json: toJson({ ...payload, auditOperationId }) } as SqlRow,
              draftRow,
              commentRow,
              body: String(draftRow.body || ""),
              anchor,
            };
          });
          const now = new Date().toISOString();
          for (const { queueEntry } of entries) {
            statements.updateQueueState.run(
              "github-inline-processing",
              Number(queueEntry.attempts || 0) + 1,
              "",
              queueEntry.payload_json || "{}",
              now,
              queueEntry.queue_id,
            );
          }
          return entries;
        }),
      );

      let receipt: GitHubInlineReviewReceipt;
      try {
        receipt = await publish(
          claimed.map(({ body, anchor }) => ({ body, anchor })),
          auditOperationId,
        );
        if (
          !Number.isSafeInteger(receipt?.reviewId) ||
          receipt.reviewId < 1 ||
          receipt.auditOperationId !== auditOperationId ||
          receipt.state !== gitHubReviewStates[event] ||
          !matchesGitHubReceiptTarget(receipt.pullRequestUrl, prKey, claimed[0].anchor.apiOrigin) ||
          claimed.some(({ anchor }) => anchor.headSha !== receipt.commitId || anchor.accountId !== receipt.accountId)
        ) {
          throw new GitHubReviewPublishUncertainError(
            new Error("The confirmed review did not match the reserved drafts."),
          );
        }
      } catch (error) {
        const failure = error instanceof Error ? error.message : String(error || "Sync failed.");
        const uncertain = error instanceof GitHubReviewPublishUncertainError;
        await enqueue(async () => {
          withTransaction(() => {
            for (const item of claimed) finishClaimedPublish(item, failure, uncertain);
          });
          await finishAndExport(prKey);
        });
        throw error;
      }

      return enqueue(async () => {
        withTransaction(() => {
          statements.insertGitHubInlineReviewReceipt.run(
            prKey,
            claimed[0].anchor.apiOrigin,
            receipt.reviewId,
            JSON.stringify(receipt),
            JSON.stringify(selection.map(({ draftId }) => draftId)),
            new Date().toISOString(),
          );
          for (const item of claimed) finishClaimedPublish(item, null, false);
        });
        return finishAndExport(prKey);
      });
    },
  };
}
