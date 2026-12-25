import { giteaReviewRevisionSchema } from "../shared/gitea-requests.js";
/// <reference types="node" />
import fs from "node:fs/promises";

import path from "node:path";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

import type { ReviewBridgePostAsGeneral, ReviewBridgeReanchor } from "./ipc-schemas.js";

import {
  buildGitHubReviewAnchor,
  sameGitHubDiffIdentity,
  sameGitHubDiffRevision,
  type GitHubDiffIdentity,
  type GitHubDiffRevision,
  type GitHubDiffSnapshot,
} from "./github-review-anchor.js";
import {
  buildAgentInstructions,
  buildBriefMarkdown,
  buildDraftsMarkdown,
  buildLocalCommentSummary,
  buildLocalCommentTitle,
  buildPrExportDir,
  buildSyncStatusMarkdown,
  buildThreadsMarkdown,
  collapseText,
  REVIEW_PROVIDER_LABELS_TEXT,
} from "./review-bridge-format.js";
import { requireReviewProvider } from "../shared/review-providers.js";
import { isGitLabDraftAnchor } from "../shared/review-draft-anchor.js";
import { fromJson, isThreadId, normalizeThreadId, toJson } from "./review-bridge-store-support.js";
import type { SqlRow } from "./review-bridge-store-support.js";
import { openReviewBridgeDatabase } from "./review-bridge-schema.js";
import { createReviewBridgeSync } from "./review-bridge-sync.js";

interface AgentPromptInput {
  promptId?: string;
  title: string;
  description?: string;
  template: string;
  sortOrder?: number;
}

/** One row of the durable publish journal; `payload` fields (items, decision, expected SHA, …) are spread over the columns. */
export interface StoredPublishOperation {
  operationId: string;
  prKey: string;
  kind: string;
  state: string;
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}

const PUBLISH_OPERATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export async function createReviewBridgeStore(rootPath: string) {
  const normalizedRoot = path.resolve(rootPath);
  await fs.mkdir(normalizedRoot, { recursive: true });
  await fs.mkdir(path.join(normalizedRoot, "exports"), { recursive: true });
  await fs.mkdir(path.join(normalizedRoot, "logs"), { recursive: true });

  const databasePath = path.join(normalizedRoot, "review-bridge.db");
  const { db, statements } = openReviewBridgeDatabase(databasePath);

  let closed = false;
  let pending: Promise<unknown> = Promise.resolve();
  const queueScope = new AsyncLocalStorage<true>();

  // Every operation runs alone, in call order. One that starts ANOTHER store
  // operation and awaits it would wait for itself: the inner one is queued
  // behind the outer, and every later store call queues behind both, for the
  // life of the process. That is refused here instead of hanging, so it shows
  // up as an error in the log rather than as drafts that silently never save.
  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (queueScope.getStore()) {
      return Promise.reject(
        new Error("Review bridge store operation started from inside another one; it would wait for itself forever."),
      );
    }
    const run = () => queueScope.run(true, operation);
    const next = pending.then(run, run) as Promise<T>;
    pending = next.catch(() => {});
    return next;
  }

  // A draft whose publish is in flight is what the provider is being sent.
  // Editing, re-queueing or deleting it then would either be lost when the
  // publish is recorded (the draft is removed) or publish it a second time.

  function assertNotPublishing({ draftId, commentKey }: { draftId?: string; commentKey?: string }): void {
    const busy =
      (draftId && statements.selectProcessingQueueById.get(`sync:${draftId}`)) ||
      (commentKey && statements.selectProcessingQueueByComment.get(commentKey));
    if (busy) {
      throw new Error(
        "This comment is being published to the pull request right now. Try again once publishing has finished.",
      );
    }
  }

  // A publish GitHub may or may not have recorded leaves an "uncertain" queue
  // row. Only queueDraftResponse may queue that draft again, and only with the
  // user's confirmation of that exact row; every other path that would reuse,
  // edit or requeue the draft could post the reply twice.
  function assertQueueable(draftId: string, confirmedUncertainAt = ""): void {
    const uncertain = statements.selectUncertainQueueById.get(`sync:${draftId}`) as SqlRow | undefined;
    if (uncertain && !confirmedUncertainAt) {
      throw new Error("Check on GitHub that this draft was not published before queueing it again.");
    }
    if (confirmedUncertainAt && (!uncertain || uncertain.updated_at !== confirmedUncertainAt)) {
      throw new Error("This draft's publish status changed. Refresh and check its latest status on GitHub.");
    }
  }

  function isReusableDraft(draft: SqlRow | null): draft is SqlRow {
    return !!draft && draft.status === "draft" && !statements.selectUncertainQueueById.get(`sync:${draft.draft_id}`);
  }

  function ensureOpen(): void {
    if (closed) {
      throw new Error("Review bridge store is already closed.");
    }
  }

  // Wraps a synchronous mutation in a BEGIN IMMEDIATE/COMMIT transaction.
  // On any error, attempts ROLLBACK (best-effort — its own failure is
  // swallowed) and always rethrows the original error so callers see the
  // exact same failure they would have without the transaction wrapper.
  function withTransaction<T>(fn: () => T): T {
    try {
      db.exec("BEGIN IMMEDIATE TRANSACTION");
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }

  function mapPublishOperationRow(row: SqlRow): StoredPublishOperation {
    const payload = fromJson<Record<string, unknown>>(row.payload_json, {});
    return {
      ...payload,
      operationId: row.operation_id as string,
      prKey: row.pr_key as string,
      kind: row.kind as string,
      state: row.state as string,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
  }

  function readContext(prKey: string) {
    const prRow = statements.selectPullRequestContext.get(prKey) as SqlRow | undefined;
    if (!prRow) {
      return null;
    }

    const threads = (statements.selectThreadsForPr.all(prKey) as SqlRow[]).map((threadRow) => ({
      id: threadRow.remote_thread_id,
      status: (threadRow.status as string) || "unknown",
      isDeleted: Boolean(threadRow.is_deleted),
      filePath: (threadRow.file_path as string) || "",
      lineStart: Number.isInteger(threadRow.line_start) ? (threadRow.line_start as number) : null,
      lineEnd: Number.isInteger(threadRow.line_end) ? (threadRow.line_end as number) : null,
      publishedDate: (threadRow.published_at as string) || null,
      lastUpdatedDate: (threadRow.updated_at as string) || null,
      comments: [] as SqlRow[],
    }));
    const threadMap = new Map(threads.map((thread) => [thread.id, thread]));
    for (const commentRow of statements.selectThreadCommentsForPr.all(prKey) as SqlRow[]) {
      const thread = threadMap.get(commentRow.remote_thread_id);
      if (!thread) {
        continue;
      }
      thread.comments.push({
        id: commentRow.remote_comment_id,
        parentCommentId: commentRow.parent_remote_comment_id ?? 0,
        content: commentRow.body_markdown || "",
        publishedDate: commentRow.created_at || null,
        lastUpdatedDate: commentRow.updated_at || null,
        commentType: "text",
        author: {
          id: "",
          displayName: commentRow.author_label || "",
          uniqueName: "",
        },
      });
    }

    // #N comes from the stored display_index, never from the row's position.
    // The column is assigned once (MAX + 1) and preserved across syncs exactly
    // so a number stays with its comment; numbering by position handed that
    // number to whoever moved up when a draft comment was deleted, and every
    // #N the agent or the user had already written down pointed at a different
    // comment. Gaps after a delete are the point, not a defect. The v4
    // migration backfills the column, so the 0 fallback is unreachable in
    // practice — and a visibly invalid 0 beats a plausible wrong number.
    const comments = (statements.selectCommentsForPr.all(prKey) as SqlRow[]).map((row) => ({
      commentKey: row.comment_key,
      prKey: row.pr_key,
      remoteThreadId: isThreadId(row.remote_thread_id) ? (row.remote_thread_id as number | string) : null,
      commentKind: (row.comment_kind as string) || "answer-question",
      displayIndex: Number.isInteger(row.display_index) ? (row.display_index as number) : 0,
      title: (row.title as string) || "",
      summary: (row.summary as string) || "",
      status: (row.status as string) || "ready-for-agent",
      priority: (row.priority as string) || "medium",
      assignedAgent: row.assigned_agent || "",
      fixStatus: row.fix_status || null,
      fixSummary: row.fix_summary || null,
      createdAt: row.created_at || null,
      updatedAt: row.updated_at || null,
      payload: fromJson(row.payload_json, {}),
    }));
    const drafts = (statements.selectDraftsForPr.all(prKey) as SqlRow[]).map((row) => ({
      draftId: row.draft_id,
      commentKey: row.comment_key,
      status: row.status || "draft",
      body: row.body || "",
      authorAgent: row.author_agent || "",
      confidence: row.confidence,
      needsHumanApproval: Boolean(row.needs_human_approval),
      createdAt: row.created_at || null,
      updatedAt: row.updated_at || null,
      payload: fromJson(row.payload_json, {}),
    }));
    const syncQueue = (statements.selectQueueForPr.all(prKey) as SqlRow[]).map((row) => ({
      queueId: row.queue_id,
      commentKey: row.comment_key,
      operation: row.operation || "",
      status:
        row.status === "github-inline-uncertain" || row.status === "github-comment-uncertain"
          ? "needs-verification"
          : String(row.status || "pending").replace(/^github-inline-/, ""),
      attempts: row.attempts || 0,
      lastError: row.last_error || "",
      createdAt: row.created_at || null,
      updatedAt: row.updated_at || null,
      payload: fromJson(row.payload_json, {}),
    }));
    const publishOperations = (statements.selectPublishOperationsForPr.all(prKey) as SqlRow[]).map(
      mapPublishOperationRow,
    );
    const exportDir =
      prRow.export_dir ||
      buildPrExportDir(normalizedRoot, {
        provider: prRow.provider,
        connectionId: prRow.connection_id,
        repository: { id: prRow.repository_id, name: prRow.repository_name },
        pullRequest: { id: prRow.pull_request_id },
      });

    const context = {
      provider: requireReviewProvider(prRow.provider).id,
      prKey,
      databasePath,
      rootPath: normalizedRoot,
      exportDir,
      briefMarkdownPath: path.join(exportDir, "agent-brief.md"),
      briefJsonPath: path.join(exportDir, "agent-brief.json"),
      threadsMarkdownPath: path.join(exportDir, "threads.md"),
      draftsMarkdownPath: path.join(exportDir, "drafts.md"),
      syncStatusMarkdownPath: path.join(exportDir, "sync-status.md"),
      connectionId: prRow.connection_id || "",
      repositoryId: prRow.repository_id || "",
      pullRequestId: prRow.pull_request_id,
      workspaceId: prRow.workspace_id || "",
      reviewWorkspaceId: prRow.review_workspace_id || "",
      project: {
        id: prRow.project_id || "",
        name: prRow.project_name || "",
      },
      repository: {
        id: prRow.repository_id || "",
        name: prRow.repository_name || "",
      },
      pullRequest: {
        id: prRow.pull_request_id,
        title: prRow.title || "",
        sourceRefName: prRow.source_ref || "",
        targetRefName: prRow.target_ref || "",
        status: prRow.status || "",
      },
      role: prRow.role || "",
      lastImportedAt: prRow.last_imported_at || null,
      lastSeenActivityAt: prRow.last_seen_activity_at || null,
      changedFiles: fromJson(prRow.changed_files_json, []),
      localChangedFiles: fromJson(prRow.local_changed_files_json, []),
      payload: fromJson(prRow.payload_json, {}),
      threads,
      comments,
      drafts,
      syncQueue,
      publishOperations,
    };
    return {
      ...context,
      agentInstructions: buildAgentInstructions(context),
    };
  }

  const signalPath = path.join(normalizedRoot, ".bridge-signal");

  async function writeExports(context: NonNullable<ReturnType<typeof readContext>>): Promise<void> {
    await fs.mkdir(context.exportDir, { recursive: true });
    const enrichedContext = {
      ...context,
      agentInstructions: buildAgentInstructions(context),
    };
    await Promise.all([
      fs.writeFile(
        path.join(context.exportDir, "meta.json"),
        JSON.stringify(
          {
            provider: context.provider,
            prKey: context.prKey,
            connectionId: context.connectionId,
            repositoryId: context.repositoryId,
            pullRequestId: context.pullRequestId,
            lastImportedAt: context.lastImportedAt,
          },
          null,
          2,
        ),
      ),
      fs.writeFile(context.briefJsonPath, JSON.stringify(enrichedContext, null, 2)),
      fs.writeFile(context.briefMarkdownPath, buildBriefMarkdown(context)),
      fs.writeFile(context.threadsMarkdownPath, buildThreadsMarkdown(context)),
      fs.writeFile(context.draftsMarkdownPath, buildDraftsMarkdown(context)),
      fs.writeFile(context.syncStatusMarkdownPath, buildSyncStatusMarkdown(context)),
    ]);
    // Signal file for instant change notification to the runtime
    await fs.writeFile(signalPath, Date.now().toString()).catch(() => {});
  }

  // Shared post-mutation epilog: re-read the persisted context for a PR and
  // refresh its on-disk exports (or no-op if the PR no longer has a context).
  async function finishAndExport(prKey: string): Promise<ReturnType<typeof readContext>> {
    const context = readContext(prKey);
    if (context) {
      await writeExports(context);
    }
    return context;
  }

  function resolveCommentRow({
    prKey,
    commentKey,
    threadId,
  }: {
    prKey?: string;
    commentKey?: string;
    threadId?: number | string | null;
  }): SqlRow | null {
    if (commentKey) {
      const row = statements.selectCommentByKey.get(commentKey) as SqlRow | undefined;
      return row && row.pr_key === prKey ? row : null;
    }
    const remoteThreadId = normalizeThreadId(threadId);
    if (prKey && remoteThreadId !== null) {
      return (statements.selectCommentByThread.get(prKey, remoteThreadId) as SqlRow) || null;
    }
    return null;
  }

  function mapAgentPromptRow(r: SqlRow) {
    return {
      promptId: r.prompt_id,
      title: r.title,
      description: r.description,
      template: r.template,
      sortOrder: r.sort_order,
      isDefault: Boolean(r.is_default),
    };
  }

  return {
    getRootPath() {
      return normalizedRoot;
    },
    getDatabasePath() {
      return databasePath;
    },
    getPullRequestContext(prKey: string) {
      if (closed || !prKey) {
        return null;
      }
      return readContext(prKey);
    },
    getPrKeyByWorkspaceId(workspaceId: string) {
      if (closed || !workspaceId) {
        return null;
      }
      const row = statements.selectPrKeyByWorkspaceId.get(workspaceId) as SqlRow | undefined;
      return row?.pr_key || null;
    },
    ...createReviewBridgeSync({
      db,
      statements,
      normalizedRoot,
      enqueue,
      ensureOpen,
      withTransaction,
      readContext,
      finishAndExport,
    }),
    async createDraftComment({
      prKey,
      body = "",
      title = "",
      filePath = "",
      lineNumber = null,
      lineSide,
      startLine,
      priority = "medium",
      authorAgent = "",
      threadId = null,
      autoQueue = false,
      anchor,
      expectedGitHubRevision,
      expectedGitHubIdentity,
      expectedGitHubMergeBaseSha,
      requireGitHubAnchor = false,
    }: {
      prKey?: string;
      body?: string;
      title?: string;
      filePath?: string;
      lineNumber?: number | null;
      lineSide?: "old" | "new";
      startLine?: number;
      priority?: string;
      authorAgent?: string;
      threadId?: number | string | null;
      autoQueue?: boolean;
      /** GitLab inline anchor pinned to a diff version (plan §5.9); anything that is not a well-formed v2 anchor is dropped. */
      anchor?: unknown;
      expectedGitHubRevision?: GitHubDiffRevision;
      expectedGitHubIdentity?: GitHubDiffIdentity;
      expectedGitHubMergeBaseSha?: string;
      /** Agent tools: refuse an inline GitHub draft that cannot be anchored to the PR diff. */
      requireGitHubAnchor?: boolean;
    } = {}) {
      ensureOpen();
      if (!prKey) {
        throw new Error("Pull request key is required.");
      }
      if (!String(body || "").trim()) {
        throw new Error("Draft comment body is required.");
      }
      return enqueue(async () => {
        const now = new Date().toISOString();
        const normalizedBody = String(body || "").trim();
        const normalizedFilePath = String(filePath || "").trim();
        const normalizedLine =
          lineNumber !== null && Number.isInteger(lineNumber) && lineNumber > 0 ? lineNumber : null;
        const resolvedThreadId = normalizeThreadId(threadId);

        // Reply to existing thread — reuse existing comment row
        if (resolvedThreadId !== null) {
          const existingComment = statements.selectCommentByThread.get(prKey, resolvedThreadId) as SqlRow | undefined;
          if (!existingComment) {
            throw new Error(`No review comment found for thread ${resolvedThreadId}.`);
          }
          const resolvedCommentKey = existingComment.comment_key as string;
          const existingDraft =
            (statements.selectLatestDraftByComment.get(resolvedCommentKey) as SqlRow | undefined) || null;
          // Reuse existing draft only if it's still in editable "draft" state;
          // otherwise create a new one so multiple replies can be queued per thread.
          const canReuse = isReusableDraft(existingDraft);
          const draftId = canReuse ? (existingDraft.draft_id as string) : `${resolvedCommentKey}:draft:${randomUUID()}`;
          const draftPayload = { threadId: resolvedThreadId, source: "draft-comment" };

          withTransaction(() => {
            statements.upsertDraft.run(
              draftId,
              resolvedCommentKey,
              prKey,
              normalizedBody,
              "draft",
              String(authorAgent || ""),
              null,
              1,
              canReuse ? existingDraft.created_at : now,
              now,
              toJson(draftPayload),
            );
            statements.updateCommentState.run("draft-ready", now, resolvedCommentKey);
            if (autoQueue) {
              assertQueueable(draftId);
              const queueId = `sync:${draftId}`;
              statements.upsertQueueItem.run(
                queueId,
                prKey,
                resolvedCommentKey,
                "publish-comment",
                "pending",
                0,
                "",
                toJson({ draftId }),
                now,
                now,
              );
              statements.updateDraftState.run("ready-to-sync", now, toJson(draftPayload), draftId);
              statements.updateCommentState.run("ready-to-sync", now, resolvedCommentKey);
            }
          });

          return finishAndExport(prKey);
        }

        // New standalone draft comment (no thread)
        const commentKey = `${prKey}:local:${randomUUID()}`;
        const context = normalizedFilePath || normalizedLine ? readContext(prKey) : null;
        const isGitHubInline = context?.provider === "github";
        const revision = (context?.payload as { githubDiffRevision?: GitHubDiffSnapshot } | undefined)
          ?.githubDiffRevision;
        const githubDiffAnchor =
          isGitHubInline && revision?.accountId && revision.repositoryId && revision.apiOrigin && normalizedLine
            ? buildGitHubReviewAnchor(
                prKey,
                revision,
                context.changedFiles as [],
                normalizedFilePath,
                normalizedLine,
                lineSide ?? "new",
                startLine,
              )
            : null;
        // GitHub accepts inline comments only on lines of the PR's patch; an
        // agent's draft anchored elsewhere would fail with 422 when published.
        // A person may keep such a draft and move it later.
        if (
          (requireGitHubAnchor || authorAgent) &&
          isGitHubInline &&
          revision?.accountId &&
          revision.repositoryId &&
          revision.apiOrigin &&
          normalizedLine &&
          !githubDiffAnchor &&
          !expectedGitHubRevision &&
          !expectedGitHubIdentity
        ) {
          throw new Error(
            `${normalizedFilePath}:${normalizedLine} is not part of this pull request's diff. GitHub accepts inline comments only on changed lines; create a general comment without a file and line instead.`,
          );
        }
        if (
          (expectedGitHubRevision &&
            (!githubDiffAnchor || !sameGitHubDiffRevision(githubDiffAnchor, expectedGitHubRevision))) ||
          (expectedGitHubIdentity &&
            (!githubDiffAnchor || !sameGitHubDiffIdentity(githubDiffAnchor, expectedGitHubIdentity))) ||
          (expectedGitHubMergeBaseSha !== undefined && githubDiffAnchor?.mergeBaseSha !== expectedGitHubMergeBaseSha)
        ) {
          throw new Error(
            "The displayed GitHub patch changed or could not be verified. Reload it before creating the draft.",
          );
        }
        const giteaRevision =
          context?.provider === "gitea"
            ? giteaReviewRevisionSchema.safeParse((context.payload as { giteaRevision?: unknown })?.giteaRevision)
            : undefined;
        if (giteaRevision && (!giteaRevision.success || !normalizedFilePath || !normalizedLine)) {
          throw new Error("Open the current Gitea diff before adding an inline draft.");
        }
        const commentPayload = {
          ...(giteaRevision?.success && { giteaRevision: giteaRevision.data }),
          ...(githubDiffAnchor && { githubDiffAnchor }),
          source: "draft-comment",
          authorAgent: String(authorAgent || ""),
          questionBody: normalizedBody,
          ...(normalizedFilePath ? { filePath: normalizedFilePath } : {}),
          ...(normalizedLine ? { lineNumber: normalizedLine } : {}),
          ...(lineSide === "old" || lineSide === "new" ? { lineSide } : {}),
          ...(isGitLabDraftAnchor(anchor) ? { anchor } : {}),
        };

        const locationPrefix = normalizedFilePath
          ? `${normalizedFilePath}${normalizedLine ? `:${normalizedLine}` : ""}`
          : "";
        const autoTitle =
          String(title || "").trim() ||
          (locationPrefix
            ? `${locationPrefix} — ${buildLocalCommentTitle(normalizedBody)}`
            : buildLocalCommentTitle(normalizedBody));

        const draftId = `${commentKey}:draft`;
        const draftPayload = { threadId: null, source: "draft-comment" };

        withTransaction(() => {
          const displayIndex = (statements.nextDisplayIndex.get(prKey) as SqlRow).next_index as number;
          statements.upsertComment.run(
            commentKey,
            prKey,
            null,
            "draft",
            displayIndex,
            autoTitle,
            buildLocalCommentSummary(normalizedBody),
            "draft-ready",
            String(priority || "medium"),
            "",
            "",
            "",
            now,
            now,
            toJson(commentPayload),
          );
          statements.upsertDraft.run(
            draftId,
            commentKey,
            prKey,
            normalizedBody,
            "draft",
            String(authorAgent || ""),
            null,
            1,
            now,
            now,
            toJson(draftPayload),
          );
          if (autoQueue) {
            assertQueueable(draftId);
            const queueId = `sync:${draftId}`;
            statements.upsertQueueItem.run(
              queueId,
              prKey,
              commentKey,
              "publish-comment",
              isGitHubInline ? "github-inline-pending" : "pending",
              0,
              "",
              toJson({ draftId }),
              now,
              now,
            );
            statements.updateDraftState.run("ready-to-sync", now, toJson(draftPayload), draftId);
            statements.updateCommentState.run("ready-to-sync", now, commentKey);
          }
        });

        return finishAndExport(prKey);
      });
    },
    async reanchorDraftComment({ prKey, reanchor }: ReviewBridgeReanchor) {
      ensureOpen();
      return enqueue(async () => {
        withTransaction(() => {
          const comment = resolveCommentRow({ prKey, commentKey: reanchor.commentKey });
          const draft = statements.selectLatestDraftByComment.get(reanchor.commentKey) as SqlRow | undefined;
          const previous = fromJson<Record<string, unknown>>(comment?.payload_json, {});
          // A queued or failed draft goes back to an unqueued draft when moved,
          // so publish errors asking to re-anchor it can be acted on. Never one
          // being published or whose publish GitHub may already have recorded.
          const queued = (statements.selectQueueForPr.all(prKey) as SqlRow[]).filter(
            (item) => item.comment_key === reanchor.commentKey,
          );
          if (
            !comment ||
            comment.remote_thread_id !== null ||
            !["draft", "local-comment"].includes(comment.comment_kind) ||
            !previous.filePath ||
            !Number.isSafeInteger(previous.lineNumber) ||
            !draft ||
            draft.draft_id !== reanchor.draftId ||
            draft.updated_at !== reanchor.draftUpdatedAt ||
            !["draft", "ready-to-sync", "failed"].includes(draft.status as string) ||
            queued.some(
              (item) => !["pending", "failed", "github-inline-pending", "github-inline-failed"].includes(item.status),
            )
          ) {
            throw new Error(
              "The selected inline draft is unavailable or has changed. Refresh review before moving it.",
            );
          }
          if (reanchor.lineSide === "old" && /^\s*`{3,}suggestion\b/m.test(String(draft.body || ""))) {
            throw new Error("Move the suggestion to the modified side of the diff.");
          }
          const context = readContext(prKey);
          const revision = (context?.payload as { githubDiffRevision?: GitHubDiffSnapshot } | undefined)
            ?.githubDiffRevision;
          if (
            context?.provider !== "github" ||
            !revision ||
            !sameGitHubDiffRevision(revision, reanchor.revision) ||
            (reanchor.revision.mergeBaseSha !== undefined &&
              revision.mergeBaseSha !== reanchor.revision.mergeBaseSha) ||
            !sameGitHubDiffIdentity(revision, reanchor.revision)
          ) {
            throw new Error(
              "The displayed GitHub patch changed or could not be verified. Reload it before moving the draft.",
            );
          }
          const anchor = buildGitHubReviewAnchor(
            prKey,
            revision,
            context.changedFiles as [],
            reanchor.filePath,
            reanchor.lineNumber,
            reanchor.lineSide,
            reanchor.startLine,
          );
          if (!anchor) throw new Error("The requested line is outside the verified GitHub patch.");
          const updated = {
            ...previous,
            anchorStale: false,
            anchorStaleReason: undefined,
            githubDiffAnchor: anchor,
            filePath: anchor.path,
            lineNumber: anchor.line,
            lineSide: anchor.side,
          };
          const prefix = `${previous.filePath}:${previous.lineNumber} — `;
          const title = String(comment.title || "");
          const nextTitle = title.startsWith(prefix)
            ? `${anchor.path}:${anchor.line} — ${title.slice(prefix.length)}`
            : title;
          const now = new Date().toISOString();
          statements.updateLocalCommentText.run(nextTitle, comment.summary, toJson(updated), now, reanchor.commentKey);
          statements.updateDraftState.run("draft", now, draft.payload_json || "{}", draft.draft_id);
          if (queued.length || draft.status !== "draft") {
            statements.deleteQueueByComment.run(reanchor.commentKey);
            statements.updateCommentState.run("draft-ready", now, reanchor.commentKey);
          }
        });
        return finishAndExport(prKey);
      });
    },
    // GitHub accepts inline comments only on lines of the PR's patch, so a
    // draft anchored to an unchanged file can never be published or moved.
    // The user may turn it into a PR conversation comment instead: the
    // location becomes a reference in the text and the draft goes back to an
    // unqueued draft for the user to review and queue.
    async postDraftAsGeneralComment({ prKey, postAsGeneral }: ReviewBridgePostAsGeneral) {
      ensureOpen();
      return enqueue(async () => {
        withTransaction(() => {
          const comment = resolveCommentRow({ prKey, commentKey: postAsGeneral.commentKey });
          const draft = statements.selectLatestDraftByComment.get(postAsGeneral.commentKey) as SqlRow | undefined;
          const previous = fromJson<Record<string, unknown>>(comment?.payload_json, {});
          // Same guard as reanchorDraftComment: never a draft being published
          // or whose publish GitHub may already have recorded.
          const queued = (statements.selectQueueForPr.all(prKey) as SqlRow[]).filter(
            (item) => item.comment_key === postAsGeneral.commentKey,
          );
          if (
            !comment ||
            comment.remote_thread_id !== null ||
            !["draft", "local-comment"].includes(comment.comment_kind) ||
            readContext(prKey)?.provider !== "github" ||
            !(previous.filePath || Number.isSafeInteger(previous.lineNumber)) ||
            !draft ||
            draft.draft_id !== postAsGeneral.draftId ||
            draft.updated_at !== postAsGeneral.draftUpdatedAt ||
            !["draft", "ready-to-sync", "failed"].includes(draft.status as string) ||
            queued.some(
              (item) => !["pending", "failed", "github-inline-pending", "github-inline-failed"].includes(item.status),
            )
          ) {
            throw new Error(
              "The selected inline draft is unavailable or has changed. Refresh review before posting it as a general comment.",
            );
          }
          const location = `${String(previous.filePath || "")}${
            Number.isSafeInteger(previous.lineNumber) ? `:${previous.lineNumber}` : ""
          }`;
          const body = `\`${location}\` — ${String(draft.body || "").trim()}`;
          const rest = { ...previous };
          for (const key of [
            "filePath",
            "lineNumber",
            "lineSide",
            "startLine",
            "githubDiffAnchor",
            "anchorStale",
            "anchorStaleReason",
          ]) {
            delete rest[key];
          }
          const now = new Date().toISOString();
          // Drop the queue rows first: the inline-queue triggers follow the
          // comment's file/line, so a leftover inline row would be orphaned.
          statements.deleteQueueByComment.run(postAsGeneral.commentKey);
          statements.updateLocalCommentText.run(
            buildLocalCommentTitle(body),
            buildLocalCommentSummary(body),
            toJson({ ...rest, questionBody: body }),
            now,
            postAsGeneral.commentKey,
          );
          statements.updateDraftBody.run(body, now, draft.draft_id);
          statements.updateDraftState.run("draft", now, draft.payload_json || "{}", draft.draft_id);
          statements.updateCommentState.run("draft-ready", now, postAsGeneral.commentKey);
        });
        return finishAndExport(prKey);
      });
    },
    // Edit a local draft comment in place. Its body lives in two rows — the
    // draft that gets published and the comment row's title/summary/
    // questionBody that every list and card is rendered from — so rewriting
    // only the draft (what saveDraftResponse does) leaves the comment
    // advertising its original text. Thread-backed comments are somebody
    // else's words: only the draft reply under them is ours to change, and
    // saveDraftResponse already does that.
    async updateDraftComment({
      prKey,
      commentKey = "",
      body = "",
      title = "",
    }: { prKey?: string; commentKey?: string; body?: string; title?: string } = {}) {
      ensureOpen();
      if (!prKey) {
        throw new Error("Pull request key is required.");
      }
      const normalizedBody = String(body || "").trim();
      if (!normalizedBody) {
        throw new Error("Comment body is required.");
      }
      return enqueue(async () => {
        const commentRow = resolveCommentRow({ prKey, commentKey });
        if (!commentRow) {
          throw new Error("Review comment was not found for this pull request.");
        }
        if (isThreadId(commentRow.remote_thread_id)) {
          throw new Error(
            "Only a local draft comment can be edited. Use saveDraftResponse to change the draft reply on a remote thread.",
          );
        }
        const now = new Date().toISOString();
        const resolvedCommentKey = commentRow.comment_key as string;
        assertNotPublishing({ commentKey: resolvedCommentKey });
        const payload = fromJson<Record<string, unknown>>(commentRow.payload_json, {});
        const filePath = String(payload.filePath || "");
        const lineNumber = Number(payload.lineNumber) || null;
        const locationPrefix = filePath ? `${filePath}${lineNumber ? `:${lineNumber}` : ""}` : "";
        const derivedTitle = buildLocalCommentTitle(normalizedBody);
        const nextTitle =
          String(title || "").trim() || (locationPrefix ? `${locationPrefix} — ${derivedTitle}` : derivedTitle);
        const existingDraft =
          (statements.selectLatestDraftByComment.get(resolvedCommentKey) as SqlRow | undefined) || null;

        withTransaction(() => {
          statements.updateLocalCommentText.run(
            nextTitle,
            buildLocalCommentSummary(normalizedBody),
            toJson({ ...payload, questionBody: normalizedBody }),
            now,
            resolvedCommentKey,
          );
          if (existingDraft) {
            statements.updateDraftBody.run(normalizedBody, now, existingDraft.draft_id);
          }
        });

        return finishAndExport(prKey);
      });
    },
    async saveDraftResponse({
      prKey,
      commentKey = "",
      threadId = null,
      body = "",
      authorAgent = "",
      confidence = null,
      needsHumanApproval = true,
    }: {
      prKey?: string;
      commentKey?: string;
      threadId?: number | string | null;
      body?: string;
      authorAgent?: string;
      confidence?: number | null;
      needsHumanApproval?: boolean;
    } = {}) {
      ensureOpen();
      if (!prKey) {
        throw new Error("Pull request key is required.");
      }
      return enqueue(async () => {
        const commentRow = resolveCommentRow({ prKey, commentKey, threadId });
        if (!commentRow) {
          throw new Error("Review comment was not found for this pull request.");
        }
        const now = new Date().toISOString();
        const resolvedCommentKey = commentRow.comment_key as string;
        const existingDraft =
          (statements.selectLatestDraftByComment.get(resolvedCommentKey) as SqlRow | undefined) || null;
        const draftId = (existingDraft?.draft_id as string | undefined) || `${resolvedCommentKey}:draft`;
        assertNotPublishing({ draftId });
        // Resetting it to "draft" would let a reply path reuse and requeue it.
        if (statements.selectUncertainQueueById.get(`sync:${draftId}`)) {
          throw new Error("Check on GitHub that this draft was not published before changing it.");
        }
        const draftPayload = {
          threadId: isThreadId(commentRow.remote_thread_id) ? commentRow.remote_thread_id : null,
          source: "local-bridge",
        };

        withTransaction(() => {
          statements.upsertDraft.run(
            draftId,
            resolvedCommentKey,
            prKey,
            String(body || ""),
            "draft",
            String(authorAgent || ""),
            confidence == null ? null : Number(confidence),
            needsHumanApproval ? 1 : 0,
            existingDraft?.created_at || now,
            now,
            toJson(draftPayload),
          );
          statements.updateCommentState.run("draft-ready", now, resolvedCommentKey);
        });

        return finishAndExport(prKey);
      });
    },
    async queueDraftResponse({
      prKey,
      draftId = "",
      commentKey = "",
      threadId = null,
      confirmedUncertainAt = "",
    }: {
      prKey?: string;
      draftId?: string;
      commentKey?: string;
      threadId?: number | string | null;
      confirmedUncertainAt?: string;
    } = {}) {
      ensureOpen();
      if (!prKey) {
        throw new Error("Pull request key is required.");
      }
      return enqueue(async () => {
        const commentRow = resolveCommentRow({ prKey, commentKey, threadId });
        const resolvedDraft = draftId
          ? (statements.selectDraftById.get(draftId) as SqlRow | undefined)
          : commentRow
            ? (statements.selectLatestDraftByComment.get(commentRow.comment_key) as SqlRow | undefined)
            : null;
        if (!resolvedDraft || resolvedDraft.pr_key !== prKey) {
          throw new Error("Draft response was not found.");
        }
        assertNotPublishing({ draftId: resolvedDraft.draft_id as string });

        const now = new Date().toISOString();
        const queueId = `sync:${resolvedDraft.draft_id as string}`;
        withTransaction(() => {
          // Confirming an uncertain publish needs the exact draft the user checked.
          assertQueueable(resolvedDraft.draft_id as string, draftId ? confirmedUncertainAt : "");
          statements.upsertQueueItem.run(
            queueId,
            prKey,
            resolvedDraft.comment_key,
            "publish-comment",
            statements.selectGitHubInlineComment.get(resolvedDraft.comment_key) ? "github-inline-pending" : "pending",
            0,
            "",
            toJson({ draftId: resolvedDraft.draft_id }),
            now,
            now,
          );
          statements.updateDraftState.run(
            "ready-to-sync",
            now,
            resolvedDraft.payload_json || "{}",
            resolvedDraft.draft_id,
          );
          statements.updateCommentState.run("ready-to-sync", now, resolvedDraft.comment_key);
        });

        return finishAndExport(prKey);
      });
    },
    async replyWithCodeChanges({
      prKey,
      commentKey = "",
      threadId = null,
      body = "",
      authorAgent = "",
      autoQueue = true,
    }: {
      prKey?: string;
      commentKey?: string;
      threadId?: number | string | null;
      body?: string;
      authorAgent?: string;
      autoQueue?: boolean;
    } = {}) {
      ensureOpen();
      if (!prKey) {
        throw new Error("Pull request key is required.");
      }
      return enqueue(async () => {
        const commentRow = resolveCommentRow({ prKey, commentKey, threadId });
        if (!commentRow) {
          throw new Error("Review comment was not found for this pull request.");
        }
        const now = new Date().toISOString();
        const resolvedCommentKey = commentRow.comment_key as string;
        const replyBody = collapseText(body) || "Done.";

        withTransaction(() => {
          statements.updateCommentFixStatus.run("has-code-changes", replyBody, now, resolvedCommentKey);
          // Create a draft reply so it gets published to the Azure thread
          const existingDraft =
            (statements.selectLatestDraftByComment.get(resolvedCommentKey) as SqlRow | undefined) || null;
          const canReuse = isReusableDraft(existingDraft);
          const draftId = canReuse
            ? (existingDraft.draft_id as string)
            : `${resolvedCommentKey}:reply-changes:${randomUUID()}`;
          const resolvedThreadId = isThreadId(commentRow.remote_thread_id) ? commentRow.remote_thread_id : null;
          const draftPayload = { threadId: resolvedThreadId, source: "reply-with-changes" };
          statements.upsertDraft.run(
            draftId,
            resolvedCommentKey,
            prKey,
            replyBody,
            "draft",
            String(authorAgent || ""),
            null,
            0,
            canReuse ? existingDraft.created_at : now,
            now,
            toJson(draftPayload),
          );
          if (autoQueue) {
            assertQueueable(draftId);
            const queueId = `sync:${draftId}`;
            statements.upsertQueueItem.run(
              queueId,
              prKey,
              resolvedCommentKey,
              "publish-comment",
              statements.selectGitHubInlineComment.get(resolvedCommentKey) ? "github-inline-pending" : "pending",
              0,
              "",
              toJson({ draftId }),
              now,
              now,
            );
            statements.updateDraftState.run("ready-to-sync", now, toJson(draftPayload), draftId);
            statements.updateCommentState.run("ready-to-sync", now, resolvedCommentKey);
          } else {
            statements.updateCommentState.run("draft-ready", now, resolvedCommentKey);
          }
        });

        return finishAndExport(prKey);
      });
    },
    async deleteComment({ prKey, commentKey }: { prKey: string; commentKey: string }) {
      ensureOpen();
      if (!prKey || !commentKey) {
        throw new Error("prKey and commentKey are required.");
      }
      return enqueue(async () => {
        const comment = statements.selectCommentByKey.get(commentKey) as SqlRow | undefined;
        if (comment && comment.pr_key !== prKey) {
          throw new Error("Review comment was not found for this pull request.");
        }
        assertNotPublishing({ commentKey });
        withTransaction(() => {
          statements.deleteDraftsByComment.run(commentKey);
          statements.deleteQueueByComment.run(commentKey);
          statements.deleteCommentByKey.run(commentKey);
        });
        return finishAndExport(prKey);
      });
    },
    async deleteDraft({ prKey, draftId }: { prKey: string; draftId: string }) {
      ensureOpen();
      if (!prKey || !draftId) {
        throw new Error("prKey and draftId are required.");
      }
      return enqueue(async () => {
        const draft = statements.selectDraftById.get(draftId) as SqlRow | undefined;
        if (draft && draft.pr_key !== prKey) {
          throw new Error("Draft response was not found for this pull request.");
        }
        assertNotPublishing({ draftId });
        withTransaction(() => {
          statements.deleteDraftById.run(draftId);
          statements.deleteQueueByDraft.run(`sync:${draftId}`);
        });
        return finishAndExport(prKey);
      });
    },
    getAgentPrompts() {
      if (closed) return [];
      let rows = statements.selectAllAgentPrompts.all() as SqlRow[];
      if (!rows.length) {
        this.seedDefaultAgentPrompts();
        rows = statements.selectAllAgentPrompts.all() as SqlRow[];
      }
      return rows.map(mapAgentPromptRow);
    },
    saveAgentPrompt({ promptId, title, description, template, sortOrder = 0 }: AgentPromptInput) {
      ensureOpen();
      const now = new Date().toISOString();
      const id = promptId || `prompt-${Date.now()}`;
      statements.upsertAgentPrompt.run(id, title, description || "", template, sortOrder, 0, now, now);
      return this.getAgentPrompts();
    },
    deleteAgentPrompt(promptId: string) {
      ensureOpen();
      statements.deleteAgentPrompt.run(promptId);
      return this.getAgentPrompts();
    },
    resetAgentPrompts() {
      ensureOpen();
      statements.deleteAllAgentPrompts.run();
      this.seedDefaultAgentPrompts();
      return this.getAgentPrompts();
    },
    seedDefaultAgentPrompts() {
      ensureOpen();
      const now = new Date().toISOString();
      const defaults = [
        {
          id: "full-review",
          title: "Full code review",
          description: "Review the PR changes (not the entire codebase)",
          sort: 0,
          template: `Review this PR as an experienced code reviewer.\n\n1. Read the review brief to understand the PR purpose and scope.\n2. Use list_review_comments to see existing threads — do not duplicate what is already flagged.\n3. Inspect ONLY the changed files and changed lines in this PR. Do NOT review unchanged code — focus on the diff.\n4. For each changed file, evaluate the CHANGES for:\n   - Correctness: bugs, logic errors, null/undefined issues, off-by-one, missing error handling\n   - Security: injection (SQL, XSS, command), auth bypass, sensitive data exposure, insecure deserialization\n   - Performance: N+1 queries, missing indexes, unnecessary allocations, resource leaks\n   - Design: does the change fit the existing architecture? any coupling or cohesion concerns?\n   - Completeness: are there missing edge cases, untested paths, or incomplete migrations?\n5. For existing comments that need a reply, use save_review_draft.\n6. For new findings, create a SEPARATE create_review_comment for EACH issue.\n\nRules:\n- ONE finding per comment. Never combine multiple issues.\n- Always provide filePath and lineNumber pointing to the specific changed line.\n- Start the body with severity: **CRITICAL:**, **MAJOR:**, or **MINOR:**\n- Explain WHY it is a problem, not just what. Show the impact.\n- Suggest a concrete fix with a code snippet when possible.\n- Use \`code\` for identifiers, \`\`\`lang for blocks.\n- Skip nitpicks and style-only issues unless they hurt readability significantly.\n\nDo NOT queue any drafts — let me review them first.`,
        },
        {
          id: "quick-summary",
          title: "Quick summary",
          description: "High-level overview of the PR changes",
          sort: 1,
          template: `Read the review brief and summarize the PR changes:\n1. What was changed, in which files, and roughly how many lines\n2. Why it was likely changed (infer from commit messages and code context)\n3. Key risks — what could break, what assumptions are made\n4. Is the change complete or are there missing pieces (e.g. no tests, partial migration)?\n5. Any existing review comments worth noting?\n\nUse list_review_comments to check what reviewers have already flagged.\nKeep it concise — 5-10 lines max. Focus on the diff, not the entire codebase.`,
        },
        {
          id: "write-comment",
          title: "Write a review comment",
          description: "Create a targeted comment about a specific concern",
          sort: 2,
          template: `Write a review comment about [DESCRIBE YOUR CONCERN].\n\nUse create_review_comment to create a new comment, or save_review_draft to reply to an existing one.\nAlways provide filePath and lineNumber so the comment is anchored to the exact code location.\n\nFormat for the pull request provider (${REVIEW_PROVIDER_LABELS_TEXT}):\n- Start with severity: **CRITICAL:**, **MAJOR:**, or **MINOR:**\n- Explain the issue clearly\n- Suggest a fix with a code snippet if applicable\n- Use \`backticks\` for code references\n\nSave it as a draft for my review.`,
        },
        {
          id: "process-comments",
          title: "Respond to review comments (as PR author)",
          description: "Read reviewer comments and draft replies — agree, push back, or propose alternatives",
          sort: 3,
          template: `You are the PR author responding to review feedback.\n\n1. Use list_review_comments to see all comment threads.\n2. For each comment with status "active" or "ready-for-agent":\n   a. Use get_review_comment to read the full thread, code context, and any existing replies.\n   b. Analyze the reviewer's concern against the actual changed code.\n   c. Decide one of:\n      - **Agree & fix**: "Good catch. I'll fix this." + explain briefly what you'll change.\n      - **Agree & defer**: "Valid point, but out of scope for this PR. I'll track it as a follow-up."\n      - **Push back**: Explain why the current implementation is correct or intentional. Cite specific code, design decisions, or constraints.\n      - **Propose alternative**: "I see the concern. Instead of X, how about Y?" + provide a concrete code suggestion.\n   d. Use save_review_draft to write the reply.\n3. Be respectful but direct. Don't blindly agree — if the reviewer is wrong, explain why with evidence from the code.\n4. Keep replies concise. Reviewers appreciate short, actionable responses.\n\nDo NOT queue any drafts — let me review them first.`,
        },
        {
          id: "security-scan",
          title: "Security & correctness scan",
          description: "Focused security and bug analysis of changed code",
          sort: 4,
          template: `Analyze ONLY the changed lines in this PR for:\n\n**Security (check every input path in the diff):**\n- SQL injection, XSS, command injection, SSRF\n- Authentication/authorization bypass or weakening\n- Sensitive data exposure (passwords, API keys, PII in logs or error messages)\n- Insecure deserialization, path traversal, open redirects\n- Hardcoded credentials or secrets\n\n**Correctness (check every logic change in the diff):**\n- Null/undefined handling, type mismatches\n- Race conditions, concurrency issues, deadlocks\n- Resource leaks (unclosed connections, streams, file handles)\n- Edge cases and boundary conditions\n- Error handling: are exceptions caught and handled, or silently swallowed?\n\nDo NOT review unchanged code. Only flag issues introduced or exposed by this PR's changes.\n\nCreate a SEPARATE create_review_comment for EACH finding. Always provide filePath and lineNumber.\nDo NOT queue any drafts — let me review them first.`,
        },
        {
          id: "suggest-improvements",
          title: "Suggest improvements",
          description: "Code quality and best practice suggestions",
          sort: 5,
          template: `Review this PR for improvement opportunities:\n- Better naming for variables, methods, classes\n- Cleaner abstractions or design patterns\n- Missing or inadequate tests\n- Documentation gaps\n- Simpler implementations\n\nCreate a SEPARATE create_review_comment for each suggestion — never combine multiple suggestions into one comment. Always provide filePath and lineNumber so the suggestion is anchored to the exact code location. Frame them constructively.\nDo NOT queue any drafts — let me review them first.`,
        },
        {
          id: "create-note",
          title: "Create a review comment",
          description: "Add a review comment with a draft",
          sort: 6,
          template: `Use create_review_comment to create a new review comment: "[YOUR QUESTION OR NOTE]"\n\nAlways provide filePath and lineNumber to anchor the comment to the code.\nA draft is auto-created so you can edit and queue it for publishing to the pull request provider (${REVIEW_PROVIDER_LABELS_TEXT}).`,
        },
      ];
      for (const d of defaults) {
        statements.upsertAgentPrompt.run(d.id, d.title, d.description, d.template, d.sort, 1, now, now);
      }
    },
    /**
     * A publish whose outcome was never recorded — the app stopped (or crashed)
     * between claiming the draft and the provider's answer — stays 'processing'
     * for good: nothing picks that status up, and the draft can no longer be
     * edited, queued or deleted. Mark it failed with a reason that says the
     * comment MAY already be on the pull request, so the user checks before
     * publishing it again.
     *
     * Only the runtime publishes, so only the runtime calls this, once, before
     * anything can publish. Never from `createReviewBridgeStore`: the review
     * MCP server and the CLI open the same database in their own processes,
     * and would take a live publish of the runtime's for an interrupted one.
     */
    async recoverInterruptedPublishes(): Promise<number> {
      ensureOpen();
      return enqueue(async () => {
        const rows = statements.selectProcessingQueue.all() as SqlRow[];
        const now = new Date().toISOString();
        // The journal of provider publications: an operation still "running" was interrupted. A draft whose
        // receipt (published / draft-created) was journalled before the stop IS on the provider, so it is
        // finalised instead of being reported as "may be on the pull request".
        const receipted = new Set<string>();
        for (const row of statements.selectRunningPublishOperations.all() as SqlRow[]) {
          const record = mapPublishOperationRow(row);
          for (const item of (record.items as Array<Record<string, unknown>> | undefined) || []) {
            if (item.state === "published" || item.state === "draft-created") receipted.add(String(item.commentKey));
          }
          statements.upsertPublishOperation.run(
            row.operation_id,
            row.pr_key,
            row.kind,
            "needs-attention",
            row.created_at,
            now,
            row.payload_json || "{}",
          );
        }
        const stillUnknown: SqlRow[] = [];
        const finalised = new Set<string>();
        withTransaction(() => {
          for (const row of rows) {
            const commentKey = String(row.comment_key || "");
            const draftId = fromJson<Record<string, unknown>>(row.payload_json, {}).draftId as string | undefined;
            if (commentKey && receipted.has(commentKey) && draftId) {
              statements.deleteDraftById.run(draftId);
              statements.deleteCommentByKey.run(commentKey);
              statements.deleteQueueByDraft.run(row.queue_id);
              finalised.add(String(row.pr_key));
            } else {
              stillUnknown.push(row);
            }
          }
        });
        for (const prKey of finalised) await finishAndExport(prKey);
        if (!stillUnknown.length) return 0;
        const message =
          "Publishing was interrupted before the pull request answered (strIDEterm stopped while it ran). The comment may already be on the pull request: check there, and delete this draft if it is, before publishing again.";
        withTransaction(() => {
          for (const row of stillUnknown) {
            const draftId = fromJson<Record<string, unknown>>(row.payload_json, {}).draftId as string | undefined;
            const draftRow = draftId ? (statements.selectDraftById.get(draftId) as SqlRow | undefined) : undefined;
            const context = statements.selectPullRequestContext.get(row.pr_key) as SqlRow | undefined;
            // GitHub keeps an "uncertain" state for an interrupted publish; the other providers record a plain failure.
            let queueState = "failed";
            if (row.status === "github-inline-processing") queueState = "github-inline-uncertain";
            else if (context?.provider === "github") queueState = "github-comment-uncertain";
            statements.updateQueueState.run(
              queueState,
              Number(row.attempts || 0),
              message,
              row.payload_json || "{}",
              now,
              row.queue_id,
            );
            if (draftRow) {
              statements.updateDraftState.run("failed", now, draftRow.payload_json || "{}", draftRow.draft_id);
            }
            if (row.comment_key) statements.updateCommentState.run("conflict", now, row.comment_key);
          }
        });
        for (const prKey of new Set(stillUnknown.map((row) => String(row.pr_key)))) {
          await finishAndExport(prKey);
        }
        return stillUnknown.length;
      });
    },
    /**
     * After a local history rewrite (reset, rebase) re-check every local inline
     * comment's anchor — the file at the new HEAD must still have that line.
     * A comment whose anchor no longer holds is MARKED stale (`anchorStale`,
     * with the reason) and left exactly where it was: it is never silently moved
     * to another line, and publishing refuses it until the user repairs it. A
     * later, weaker check never lifts a mark an earlier, stricter one set.
     */
    async markStaleAnchors(
      prKey: string,
      isAnchorValid: (anchor: {
        commentKey: string;
        filePath: string;
        lineNumber: number;
        lineSide?: string;
      }) => Promise<boolean> | boolean,
    ) {
      ensureOpen();
      if (!prKey) throw new Error("Pull request key is required.");
      return enqueue(async () => {
        const rows = statements.selectLocalAnchoredComments.all(prKey) as SqlRow[];
        const stale: string[] = [];
        let checked = 0;
        for (const row of rows) {
          const payload = fromJson<Record<string, unknown>>(row.payload_json, {});
          const filePath = String(payload.filePath || "");
          const lineNumber = Number(payload.lineNumber) || 0;
          if (!filePath || !lineNumber) continue;
          checked += 1;
          const valid = await isAnchorValid({
            commentKey: String(row.comment_key),
            filePath,
            lineNumber,
            lineSide: String(payload.lineSide || ""),
          });
          if (valid || payload.anchorStale === true) continue;
          const next = {
            ...payload,
            anchorStale: true,
            anchorStaleReason: `${filePath}:${lineNumber} no longer points at the same code after the history rewrite (the line is gone or now holds different code).`,
          };
          stale.push(String(row.comment_key));
          statements.updateCommentPayload.run(JSON.stringify(next), new Date().toISOString(), row.comment_key);
        }
        await finishAndExport(prKey);
        return { checked, stale };
      });
    },
    /**
     * Insert or update one publish operation. Called after EVERY step of a publication so a crash leaves the
     * ids of everything already created on the provider. `record` is the whole operation; the columns
     * (`operationId`, `prKey`, `kind`, `state`) are indexed copies of fields in it.
     */
    async savePublishOperation(record: StoredPublishOperation): Promise<void> {
      ensureOpen();
      const { operationId, prKey, kind, state, createdAt, updatedAt, ...rest } = record;
      if (!operationId || !prKey || !kind || !state)
        throw new Error("A publish operation needs an id, key, kind and state.");
      const now = new Date().toISOString();
      await enqueue(async () => {
        statements.upsertPublishOperation.run(
          operationId,
          prKey,
          kind,
          state,
          createdAt || now,
          updatedAt || now,
          toJson(rest),
        );
        statements.prunePublishOperations.run(new Date(Date.now() - PUBLISH_OPERATION_RETENTION_MS).toISOString());
      });
    },
    getPublishOperation(operationId: string): StoredPublishOperation | null {
      if (closed) return null;
      const row = statements.selectPublishOperationById.get(operationId) as SqlRow | undefined;
      return row ? mapPublishOperationRow(row) : null;
    },
    listPublishOperations(prKey: string): StoredPublishOperation[] {
      if (closed) return [];
      return (statements.selectPublishOperationsForPr.all(prKey) as SqlRow[]).map(mapPublishOperationRow);
    },
    async deletePublishOperation(operationId: string): Promise<void> {
      ensureOpen();
      await enqueue(async () => {
        statements.deletePublishOperation.run(operationId);
      });
    },
    getSignalPath() {
      return signalPath;
    },
    getDataVersion() {
      if (closed) return 0;
      try {
        return (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
      } catch {
        return 0;
      }
    },
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      db.close();
    },
  };
}
