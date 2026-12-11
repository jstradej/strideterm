import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { createReviewBridgeStore } from "./review-bridge-store.js";
import { gitlabThreadToBridgeThread } from "./review-bridge-format.js";
import type { GitLabThread } from "../shared/gitlab-types.js";
import { captureExecutedSql, explainCapturedSql } from "../../test/helpers/sqlite-test-utils.js";

const tempPaths: string[] = [];

afterEach(async () => {
  await Promise.all(tempPaths.splice(0).map((targetPath) => fs.rm(targetPath, { recursive: true, force: true })));
});

describe("review bridge store", () => {
  test("adds the comment ordering index to an existing database and preserves ordering", async () => {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-index-migration-"));
    tempPaths.push(rootPath);
    const store = await createReviewBridgeStore(rootPath);
    const prKey = "c:repo:19";
    await store.syncPullRequest({
      provider: "github",
      prKey,
      connectionId: "c",
      repository: { id: "repo", name: "repo" },
      pullRequest: { id: 19, title: "Index migration", status: "open" },
      role: "reviewer",
      threads: [33, 31, 32].map((id) => ({
        id,
        status: "active",
        comments: [{ id: id * 10, content: `Comment ${id}`, author: { displayName: "Reviewer" } }],
      })),
    });
    const databasePath = store.getDatabasePath();
    await store.close();

    // Simulate a database opened by the preceding schema version, with populated comments.
    const existing = new DatabaseSync(databasePath);
    existing
      .prepare("UPDATE review_comments SET display_index = 7, created_at = ? WHERE pr_key = ?")
      .run("2026-01-01T00:00:00.000Z", prKey);
    existing.exec(`
      DROP INDEX IF EXISTS idx_review_comments_pr_display_order;
      PRAGMA user_version = 5;
    `);
    existing.close();

    const upgraded = await createReviewBridgeStore(rootPath);
    try {
      expect(
        upgraded
          .getPullRequestContext(prKey)
          ?.comments.map(({ commentKey, displayIndex }) => [commentKey, displayIndex]),
      ).toEqual([31, 32, 33].map((id) => [`${prKey}:thread:${id}`, 7]));
      const migrated = new DatabaseSync(databasePath, { readOnly: true });
      try {
        expect(
          migrated
            .prepare("PRAGMA index_info(idx_review_comments_pr_display_order)")
            .all()
            .map((row) => row.name),
        ).toEqual(["pr_key", "display_index", "created_at", "comment_key"]);
      } finally {
        migrated.close();
      }
    } finally {
      await upgraded.close();
    }
  });

  test("executes PR comment context and display allocation queries through the PR index", async () => {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-query-plan-"));
    tempPaths.push(rootPath);
    const prKey = "c:repo:20";
    const { result: databasePath, sql } = await captureExecutedSql(async () => {
      const store = await createReviewBridgeStore(rootPath);
      await store.syncPullRequest({
        provider: "github",
        prKey,
        connectionId: "c",
        repository: { id: "repo", name: "repo" },
        pullRequest: { id: 20, title: "Indexed query", status: "open" },
        role: "reviewer",
        threads: [31, 32, 33].map((id) => ({
          id,
          status: "active",
          comments: [{ id: id * 10, content: `Comment ${id}`, author: { displayName: "Reviewer" } }],
        })),
      });
      store.getPullRequestContext(prKey);
      const path = store.getDatabasePath();
      await store.close();
      return path;
    });

    const contextSql = sql.find((statement) => statement.includes("FROM review_comments WHERE pr_key = ? ORDER BY"));
    const allocationSql = sql.find((statement) => statement.includes("MAX(display_index)"));
    expect(contextSql).toContain("ORDER BY display_index ASC");
    expect(allocationSql).toContain("WHERE pr_key = ?");

    const db = new DatabaseSync(databasePath, { readOnly: true });
    const contextPlan = explainCapturedSql(db, contextSql!)
      .map(({ detail }) => detail)
      .join(" ");
    const allocationPlan = explainCapturedSql(db, allocationSql!)
      .map(({ detail }) => detail)
      .join(" ");
    expect(contextPlan).toContain("idx_review_comments_pr_display_order");
    expect(allocationPlan).toContain("idx_review_comments_pr_display_order");
    db.close();
  });

  test("imports a pull request into sqlite and writes per-pr exports", { timeout: 15_000 }, async () => {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-"));
    tempPaths.push(rootPath);
    const store = await createReviewBridgeStore(rootPath);

    const context = await store.syncPullRequest({
      provider: "azure-devops",
      prKey: "ado-main:repo-1:123",
      connectionId: "ado-main",
      existingWorkspaceId: "workspace-main",
      reviewWorkspaceId: "workspace-review",
      project: { id: "project-1", name: "Platform" },
      repository: { id: "repo-1", name: "web-app" },
      pullRequest: {
        id: 123,
        title: "Fix login redirect",
        status: "active",
        sourceRefName: "refs/heads/feature/login-fix",
        targetRefName: "refs/heads/main",
      },
      role: "reviewer",
      lastRemoteActivityAt: "2026-03-18T08:30:00.000Z",
      lastSeenActivityAt: "2026-03-18T08:00:00.000Z",
      changedFiles: [{ changeType: "edit", path: "/src/auth.js" }],
      localChangedFiles: [{ changeType: "M", path: "src/auth.js" }],
      threads: [
        {
          id: 10,
          status: "active",
          filePath: "/src/auth.js",
          lineStart: 42,
          lineEnd: 42,
          publishedDate: "2026-03-18T08:10:00.000Z",
          lastUpdatedDate: "2026-03-18T08:20:00.000Z",
          comments: [
            {
              id: 100,
              parentCommentId: 0,
              content: "Please clarify this condition.",
              publishedDate: "2026-03-18T08:20:00.000Z",
              lastUpdatedDate: "2026-03-18T08:20:00.000Z",
              commentType: "text",
              author: {
                id: "reviewer-1",
                displayName: "Reviewer",
                uniqueName: "reviewer@example.com",
              },
            },
          ],
        },
      ],
    });

    expect(context).toBeTruthy();
    expect(context?.briefMarkdownPath).toContain(path.join("exports", "azure-devops", "ado-main", "repo-1", "pr-123"));
    expect(context?.comments).toHaveLength(1);
    expect(context?.comments[0]).toMatchObject({
      status: "ready-for-agent",
      title: "Review thread in /src/auth.js:42",
    });

    const briefJson = JSON.parse(await fs.readFile(context!.briefJsonPath, "utf8"));
    const briefMarkdown = await fs.readFile(context!.briefMarkdownPath, "utf8");

    expect(briefJson.pullRequest.title).toBe("Fix login redirect");
    expect(briefJson.threads[0].comments[0].content).toContain("clarify");
    expect(briefMarkdown).toContain("Read comments here, prepare draft responses");
    expect(briefMarkdown).toContain("Please clarify this condition.");

    const reopenedContext = store.getPullRequestContext("ado-main:repo-1:123");
    expect(reopenedContext?.databasePath).toBe(path.join(rootPath, "review-bridge.db"));

    await store.markPullRequestSeen("ado-main:repo-1:123", "2026-03-18T08:30:00.000Z");
    const updatedContext = store.getPullRequestContext("ado-main:repo-1:123");
    expect(updatedContext?.lastSeenActivityAt).toBe("2026-03-18T08:30:00.000Z");

    const draftedContext = await store.saveDraftResponse({
      prKey: "ado-main:repo-1:123",
      commentKey: "ado-main:repo-1:123:thread:10",
      body: "I will simplify the condition and add a guard clause.",
      authorAgent: "codex",
    });
    expect(draftedContext?.drafts).toHaveLength(1);
    expect(draftedContext?.drafts[0]).toMatchObject({
      status: "draft",
      authorAgent: "codex",
    });

    const queuedContext = await store.queueDraftResponse({
      prKey: "ado-main:repo-1:123",
      draftId: draftedContext?.drafts[0]?.draftId,
    });
    expect(queuedContext?.syncQueue).toHaveLength(1);
    expect(queuedContext?.syncQueue[0].status).toBe("pending");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const syncedContext = await store.syncPendingDrafts("ado-main:repo-1:123", async (entry: any) => {
      expect(entry.remoteThreadId).toBe(10);
      expect(entry.parentCommentId).toBe(100);
      expect(entry.body).toContain("guard clause");
      return { remoteCommentId: 101 };
    });
    // After successful publish, the draft, local comment, and queue entry
    // are removed so the DB stays 1:1 with remote state.
    expect(syncedContext?.drafts.filter((d) => d.commentKey === queuedContext!.drafts[0]?.commentKey)).toHaveLength(0);
    expect(syncedContext?.comments.filter((c) => c.commentKey === queuedContext!.comments[0]?.commentKey)).toHaveLength(
      0,
    );
    expect(syncedContext?.syncQueue.filter((q) => q.status === "synced")).toHaveLength(0);

    // createDraftComment — new standalone comment (no thread)
    const draftCommentContext = await store.createDraftComment({
      prKey: "ado-main:repo-1:123",
      body: "Should we add a follow-up note about the missing loading-state test?",
      authorAgent: "human",
    });
    const draftComment = draftCommentContext?.comments.find((comment) => comment.commentKind === "draft");
    expect(draftComment).toMatchObject({
      status: "draft-ready",
      commentKind: "draft",
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((draftComment?.payload as any)?.questionBody).toContain("loading-state test");

    // createDraftComment auto-creates a draft
    const autoDraft = draftCommentContext?.drafts.find((draft) => draft.commentKey === draftComment?.commentKey);
    expect(autoDraft?.status).toBe("draft");
    expect(autoDraft?.body).toContain("loading-state test");

    // Overwriting with saveDraftResponse still works
    const draftCommentDraftContext = await store.saveDraftResponse({
      prKey: "ado-main:repo-1:123",
      commentKey: draftComment?.commentKey,
      body: "Yes. I would add a short regression note and ask for a focused test.",
      authorAgent: "codex",
    });
    const draftCommentDraft = draftCommentDraftContext?.drafts.find(
      (draft) => draft.commentKey === draftComment?.commentKey,
    );
    expect(draftCommentDraft?.status).toBe("draft");
    expect(draftCommentDraft?.body).toContain("regression note");

    await store.close();
  });

  test("createDraftComment reply to existing thread with autoQueue", async () => {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-reply-"));
    tempPaths.push(rootPath);
    const store = await createReviewBridgeStore(rootPath);

    await store.syncPullRequest({
      provider: "azure-devops",
      prKey: "ado-main:repo-1:200",
      connectionId: "ado-main",
      repository: { id: "repo-1", name: "web-app" },
      pullRequest: { id: 200, title: "Add tests", status: "active" },
      role: "reviewer",
      threads: [
        {
          id: 50,
          status: "active",
          filePath: "/src/test.js",
          lineStart: 10,
          publishedDate: "2026-03-20T10:00:00.000Z",
          comments: [
            {
              id: 500,
              parentCommentId: 0,
              content: "Missing test coverage.",
              publishedDate: "2026-03-20T10:00:00.000Z",
              author: { displayName: "Reviewer" },
            },
          ],
        },
      ],
    });

    // Reply to thread 50 without autoQueue
    const replyContext = await store.createDraftComment({
      prKey: "ado-main:repo-1:200",
      body: "I'll add the missing tests.",
      threadId: 50,
      authorAgent: "human",
    });
    const replyDraft = replyContext?.drafts.find((d) => d.body.includes("missing tests"));
    expect(replyDraft).toBeTruthy();
    expect(replyDraft?.status).toBe("draft");
    expect(replyContext?.syncQueue?.filter((q) => q.status === "pending")).toHaveLength(0);

    // Reply to thread 50 with autoQueue
    const autoQueueContext = await store.createDraftComment({
      prKey: "ado-main:repo-1:200",
      body: "Actually, I added them already.",
      threadId: 50,
      authorAgent: "human",
      autoQueue: true,
    });
    const queuedDraft = autoQueueContext?.drafts.find((d) => d.body.includes("added them already"));
    expect(queuedDraft?.status).toBe("ready-to-sync");
    const pendingQueue = autoQueueContext?.syncQueue?.filter((q) => q.status === "pending");
    expect(pendingQueue).toHaveLength(1);

    // Publish pipeline works with auto-queued reply
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const publishedContext = await store.syncPendingDrafts("ado-main:repo-1:200", async (entry: any) => {
      expect(entry.remoteThreadId).toBe(50);
      expect(entry.body).toContain("added them already");
      return { remoteCommentId: 501 };
    });
    // After successful publish, draft + comment + queue are cleaned up
    expect(publishedContext?.drafts.filter((d) => d.body.includes("added them already"))).toHaveLength(0);
    expect(publishedContext?.syncQueue.filter((q) => q.status === "synced")).toHaveLength(0);

    await store.close();
  });

  test("deleteDraft removes the sync_queue entry even when draftId contains underscores", async () => {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-underscore-"));
    tempPaths.push(rootPath);
    const store = await createReviewBridgeStore(rootPath);

    // Real draftIds are derived from prKey/commentKey, which frequently
    // contain underscores (e.g. connection ids like "ado_main").
    const prKey = "ado_main:repo_1:300";
    await store.syncPullRequest({
      provider: "azure-devops",
      prKey,
      connectionId: "ado_main",
      repository: { id: "repo_1", name: "web-app" },
      pullRequest: { id: 300, title: "Add underscore coverage", status: "active" },
      role: "reviewer",
      threads: [
        {
          id: 60,
          status: "active",
          filePath: "/src/test.js",
          lineStart: 5,
          publishedDate: "2026-03-21T10:00:00.000Z",
          comments: [
            {
              id: 600,
              parentCommentId: 0,
              content: "Needs a fix.",
              publishedDate: "2026-03-21T10:00:00.000Z",
              author: { displayName: "Reviewer" },
            },
          ],
        },
      ],
    });

    const draftedContext = await store.saveDraftResponse({
      prKey,
      commentKey: `${prKey}:thread:60`,
      body: "I'll address this.",
      authorAgent: "codex",
    });
    const draftId = draftedContext?.drafts[0]?.draftId as string;
    expect(draftId).toContain("_");

    const queuedContext = await store.queueDraftResponse({ prKey, draftId });
    expect(queuedContext?.syncQueue.some((q) => q.queueId === `sync:${draftId}`)).toBe(true);

    const deletedContext = await store.deleteDraft({ prKey, draftId });
    expect(deletedContext?.syncQueue.some((q) => q.queueId === `sync:${draftId}`)).toBe(false);
    expect(deletedContext?.syncQueue).toHaveLength(0);

    await store.close();
  });

  test("deleting a draft comment leaves every other #N where it was", async () => {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-index-"));
    tempPaths.push(rootPath);
    const store = await createReviewBridgeStore(rootPath);

    const prKey = "ado-main:repo-1:400";
    await store.syncPullRequest({
      provider: "azure-devops",
      prKey,
      connectionId: "ado-main",
      repository: { id: "repo-1", name: "web-app" },
      pullRequest: { id: 400, title: "Stable numbering", status: "active" },
      role: "reviewer",
      threads: [
        {
          id: 70,
          status: "active",
          filePath: "/src/a.js",
          lineStart: 1,
          publishedDate: "2026-03-22T10:00:00.000Z",
          comments: [
            {
              id: 700,
              parentCommentId: 0,
              content: "First reviewer thread.",
              publishedDate: "2026-03-22T10:00:00.000Z",
              author: { displayName: "Reviewer" },
            },
          ],
        },
      ],
    });

    await store.createDraftComment({ prKey, body: "First finding.", authorAgent: "claude" });
    const before = await store.createDraftComment({ prKey, body: "Second finding.", authorAgent: "claude" });

    const doomed = before?.comments.find((comment) => comment.summary.includes("First finding"));
    const keeper = before?.comments.find((comment) => comment.summary.includes("Second finding"));
    const thread = before?.comments.find((comment) => comment.remoteThreadId === 70);
    expect(thread?.displayIndex).toBe(1);
    expect(doomed?.displayIndex).toBe(2);
    expect(keeper?.displayIndex).toBe(3);

    const after = await store.deleteComment({ prKey, commentKey: doomed!.commentKey as string });

    // The survivors keep their numbers — #3 must not slide into the hole at
    // #2, or every #N written down before the delete points somewhere else.
    expect(after?.comments.find((comment) => comment.remoteThreadId === 70)?.displayIndex).toBe(1);
    expect(after?.comments.find((comment) => comment.commentKey === keeper!.commentKey)?.displayIndex).toBe(3);
    expect(after?.comments.some((comment) => comment.commentKey === doomed!.commentKey)).toBe(false);

    // And the next comment does not reuse the freed number either.
    const later = await store.createDraftComment({ prKey, body: "Third finding.", authorAgent: "claude" });
    expect(later?.comments.find((comment) => comment.summary.includes("Third finding"))?.displayIndex).toBe(4);

    await store.close();
  });

  test("keeps local review mutations within the requested pull request", async () => {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-draft-scope-"));
    tempPaths.push(rootPath);
    const store = await createReviewBridgeStore(rootPath);
    try {
      const owner = "ado-main:repo-1:401";
      const other = "ado-main:repo-1:402";
      for (const [prKey, id] of [
        [owner, 401],
        [other, 402],
      ] as const) {
        await store.syncPullRequest({
          provider: "azure-devops",
          prKey,
          connectionId: "ado-main",
          repository: { id: "repo-1", name: "web-app" },
          pullRequest: { id, title: `PR ${id}`, status: "active" },
        });
      }
      const created = await store.createDraftComment({ prKey: owner, body: "Original text", autoQueue: true });
      const { commentKey, draftId } = created!.drafts[0];
      const commentRef = { prKey: other, commentKey };
      const draftRef = { prKey: other, draftId };

      await expect(store.saveDraftResponse({ ...commentRef, body: "Wrong PR" })).rejects.toThrow("not found");
      await expect(store.updateDraftComment({ ...commentRef, body: "Wrong PR" })).rejects.toThrow("not found");
      await expect(store.replyWithCodeChanges(commentRef)).rejects.toThrow("not found");
      await expect(store.queueDraftResponse(commentRef)).rejects.toThrow("not found");
      await expect(store.deleteComment(commentRef)).rejects.toThrow("not found");
      await expect(store.deleteDraft(draftRef)).rejects.toThrow("not found");
      expect(store.getPullRequestContext(owner)?.drafts).toMatchObject([{ draftId, body: "Original text" }]);
      expect(store.getPullRequestContext(owner)?.syncQueue).toHaveLength(1);
      expect(store.getPullRequestContext(other)?.drafts).toEqual([]);

      await store.deleteDraft({ prKey: owner, draftId });
      await store.deleteDraft({ prKey: owner, draftId });
      expect(store.getPullRequestContext(owner)?.drafts).toEqual([]);
      expect(store.getPullRequestContext(owner)?.syncQueue).toEqual([]);
    } finally {
      await store.close();
    }
  });

  test("updateDraftComment rewrites the comment as well as the draft and keeps it queued", async () => {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-update-"));
    tempPaths.push(rootPath);
    const store = await createReviewBridgeStore(rootPath);

    const prKey = "ado-main:repo-1:401";
    await store.syncPullRequest({
      provider: "azure-devops",
      prKey,
      connectionId: "ado-main",
      repository: { id: "repo-1", name: "web-app" },
      pullRequest: { id: 401, title: "Editable drafts", status: "active" },
      role: "reviewer",
      threads: [
        {
          id: 80,
          status: "active",
          filePath: "/src/b.js",
          lineStart: 3,
          publishedDate: "2026-03-23T10:00:00.000Z",
          comments: [
            {
              id: 800,
              parentCommentId: 0,
              content: "Reviewer thread.",
              publishedDate: "2026-03-23T10:00:00.000Z",
              author: { displayName: "Reviewer" },
            },
          ],
        },
      ],
    });

    const created = await store.createDraftComment({
      prKey,
      body: "Typo: this leeks a handle.",
      filePath: "src/b.js",
      lineNumber: 12,
      lineSide: "old",
      authorAgent: "claude",
      autoQueue: true,
    });
    const comment = created?.comments.find((entry) => entry.commentKind === "draft");
    expect(comment).toBeTruthy();
    expect(comment?.payload).toMatchObject({ filePath: "src/b.js", lineNumber: 12, lineSide: "old" });
    const commentKey = comment!.commentKey as string;
    const queuedBefore = created?.syncQueue.filter((entry) => entry.status === "pending") || [];
    expect(queuedBefore).toHaveLength(1);

    const updated = await store.updateDraftComment({
      prKey,
      commentKey,
      body: "This leaks a file handle when the parse throws.",
    });

    const editedComment = updated?.comments.find((entry) => entry.commentKey === commentKey);
    const editedDraft = updated?.drafts.find((entry) => entry.commentKey === commentKey);
    expect(editedDraft?.body).toBe("This leaks a file handle when the parse throws.");
    // The card and every MCP listing render the comment row, not the draft —
    // a rewrite that only touched the draft would keep advertising the typo.
    expect(editedComment?.summary).toContain("leaks a file handle");
    expect(editedComment?.summary).not.toContain("leeks");
    expect(editedComment?.title).not.toContain("leeks");
    expect((editedComment?.payload as Record<string, unknown>)?.questionBody).toBe(
      "This leaks a file handle when the parse throws.",
    );
    expect(editedComment?.displayIndex).toBe(comment!.displayIndex);
    expect(editedComment?.payload).toMatchObject({ filePath: "src/b.js", lineNumber: 12, lineSide: "old" });
    expect(updated?.syncQueue.filter((entry) => entry.status === "pending")).toHaveLength(1);

    // The reviewer's own thread is not ours to rewrite.
    await expect(store.updateDraftComment({ prKey, commentKey: `${prKey}:thread:80`, body: "nope" })).rejects.toThrow(
      /local draft comment/u,
    );

    await store.close();
  });

  test("syncPullRequest rolls back the entire transaction when a mid-transaction statement fails", async () => {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-rollback-"));
    tempPaths.push(rootPath);
    const store = await createReviewBridgeStore(rootPath);

    const prKey = "ado-main:repo-1:999";
    // Two threads sharing the same remote thread id violate the
    // review_threads PRIMARY KEY (pr_key, remote_thread_id), so the second
    // insertThread call throws partway through the transaction — after the
    // pull_requests upsert and the first thread's insert have already run.
    await expect(
      store.syncPullRequest({
        provider: "azure-devops",
        prKey,
        connectionId: "ado-main",
        repository: { id: "repo-1", name: "web-app" },
        pullRequest: { id: 999, title: "Rollback check", status: "active" },
        role: "reviewer",
        threads: [
          {
            id: 70,
            status: "active",
            filePath: "/src/a.js",
            lineStart: 1,
            publishedDate: "2026-03-22T10:00:00.000Z",
            comments: [],
          },
          {
            id: 70,
            status: "active",
            filePath: "/src/b.js",
            lineStart: 2,
            publishedDate: "2026-03-22T10:05:00.000Z",
            comments: [],
          },
        ],
      }),
    ).rejects.toThrow();

    // The whole transaction — including the initial pull_requests upsert —
    // must have been rolled back. No partial row should be left behind.
    expect(store.getPullRequestContext(prKey)).toBeNull();

    await store.close();
  });

  test("getAgentPrompts returns identically-shaped rows from the seeded and non-seeded paths", async () => {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-prompts-"));
    tempPaths.push(rootPath);
    const store = await createReviewBridgeStore(rootPath);

    // First call: the agent_prompts table is empty, so this exercises the
    // self-seeding branch (seed, then re-query).
    const seededPrompts = store.getAgentPrompts();
    expect(seededPrompts.length).toBeGreaterThan(0);
    for (const prompt of seededPrompts) {
      expect(prompt).toMatchObject({
        promptId: expect.any(String),
        title: expect.any(String),
        description: expect.any(String),
        template: expect.any(String),
        sortOrder: expect.any(Number),
        isDefault: expect.any(Boolean),
      });
    }

    // Second call: rows already exist, so this exercises the non-seeded
    // branch — it must map to the exact same shape via the shared mapRow.
    const existingPrompts = store.getAgentPrompts();
    expect(existingPrompts).toEqual(seededPrompts);

    await store.close();
  });
});

describe("review bridge store — inline anchors after a history rewrite", () => {
  async function createStoreWithPullRequest() {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-anchors-"));
    tempPaths.push(rootPath);
    const store = await createReviewBridgeStore(rootPath);
    await store.syncPullRequest({
      provider: "azure-devops",
      prKey: "ado-main:repo-1:123",
      connectionId: "ado-main",
      project: { id: "project-1", name: "Platform" },
      repository: { id: "repo-1", name: "web-app" },
      pullRequest: {
        id: 123,
        title: "Fix login redirect",
        status: "active",
        sourceRefName: "refs/heads/feature/login-fix",
        targetRefName: "refs/heads/main",
      },
      role: "reviewer",
      lastRemoteActivityAt: "2026-03-18T08:30:00.000Z",
      lastSeenActivityAt: "2026-03-18T08:00:00.000Z",
      changedFiles: [],
      localChangedFiles: [],
      threads: [],
    });
    return store;
  }

  const anchored = async (
    store: Awaited<ReturnType<typeof createStoreWithPullRequest>>,
    body: string,
    filePath: string,
    lineNumber: number,
  ) => {
    const context = await store.createDraftComment({ prKey: "ado-main:repo-1:123", body, filePath, lineNumber });
    return context!.comments.find((comment) => (comment.payload as { questionBody?: string }).questionBody === body)!;
  };

  test("marks a local comment whose anchor no longer holds, leaves its location untouched, and a later weaker check never clears the mark", async () => {
    const store = await createStoreWithPullRequest();
    const kept = await anchored(store, "still valid", "src/a.ts", 3);
    const broken = await anchored(store, "line is gone", "src/b.ts", 40);
    const general = await store.createDraftComment({ prKey: "ado-main:repo-1:123", body: "no anchor at all" });
    expect(general).toBeTruthy();

    const first = await store.markStaleAnchors("ado-main:repo-1:123", ({ filePath }) => filePath === "src/a.ts");
    expect(first).toEqual({ checked: 2, stale: [broken.commentKey] });

    const after = store.getPullRequestContext("ado-main:repo-1:123")!;
    const byKey = new Map(
      after.comments.map((comment) => [comment.commentKey, comment.payload as Record<string, unknown>]),
    );
    expect(byKey.get(kept.commentKey)).not.toHaveProperty("anchorStale");
    expect(byKey.get(broken.commentKey)).toMatchObject({
      anchorStale: true,
      filePath: "src/b.ts",
      lineNumber: 40,
    });
    expect(String(byKey.get(broken.commentKey)?.anchorStaleReason)).toContain("src/b.ts:40");

    const second = await store.markStaleAnchors("ado-main:repo-1:123", () => true);
    expect(second.stale).toEqual([]);
    const kept2 = store
      .getPullRequestContext("ado-main:repo-1:123")!
      .comments.find((comment) => comment.commentKey === broken.commentKey)!.payload as Record<string, unknown>;
    expect(kept2).toMatchObject({ anchorStale: true, filePath: "src/b.ts", lineNumber: 40 });
    await store.close();
  });

  test("publishing sees the mark: the queue entry's comment carries anchorStale", async () => {
    const store = await createStoreWithPullRequest();
    const broken = await anchored(store, "line is gone", "src/b.ts", 40);
    await store.queueDraftResponse({ prKey: "ado-main:repo-1:123", commentKey: broken.commentKey });
    await store.markStaleAnchors("ado-main:repo-1:123", () => false);

    const seen: Array<Record<string, unknown>> = [];
    await store.syncPendingDrafts("ado-main:repo-1:123", async (entry) => {
      seen.push((entry as { comment: Record<string, unknown> }).comment);
      throw new Error("refused");
    });

    expect(seen[0]).toMatchObject({ anchorStale: true, filePath: "src/b.ts", lineNumber: 40 });
    await store.close();
  });
});

describe("review bridge store — publishing drafts", () => {
  const prKey = "ado-main:repo-1:300";
  const summary = {
    provider: "azure-devops",
    prKey,
    connectionId: "ado-main",
    project: { id: "project-1", name: "Platform" },
    repository: { id: "repo-1", name: "web-app" },
    pullRequest: { id: 300, title: "Publish", status: "active" },
    threads: [],
  };

  async function openStoreWithQueuedDraft(rootPath?: string) {
    const root = rootPath ?? (await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-")));
    if (!rootPath) tempPaths.push(root);
    const store = await createReviewBridgeStore(root);
    await store.syncPullRequest(summary);
    const created = await store.createDraftComment({ prKey, body: "Queued finding.", autoQueue: true });
    const comment = created!.comments.find((entry) => entry.commentKind === "draft")!;
    const draft = created!.drafts.find((entry) => entry.commentKey === comment.commentKey)!;
    return { root, store, commentKey: String(comment.commentKey), draftId: String(draft.draftId) };
  }

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  test("a publish whose provider call writes to the store finishes instead of waiting for itself", async () => {
    // The Azure manager's addPullRequestComment loads the PR detail first, and
    // that ends in store.syncPullRequest. Inside the store's queue it hung
    // forever, and so did every draft save after it.
    const { store, draftId } = await openStoreWithQueuedDraft();
    const published: unknown[] = [];

    const result = await store.syncPendingDrafts(prKey, async (entry) => {
      await store.syncPullRequest(summary);
      published.push(entry.draftId);
    });

    expect(published).toEqual([draftId]);
    expect(result?.syncQueue).toHaveLength(0);
    const later = await store.createDraftComment({ prKey, body: "Saved after the publish." });
    expect(later?.drafts.some((entry) => entry.body === "Saved after the publish.")).toBe(true);
    await store.close();
  });

  test("a slow provider does not block saving other drafts, but the draft being sent cannot change", async () => {
    const { store, commentKey, draftId } = await openStoreWithQueuedDraft();
    const provider = deferred();
    let sent: Record<string, unknown> | null = null;
    const publishing = store.syncPendingDrafts(prKey, async (entry) => {
      sent = entry;
      await provider.promise;
    });
    await vi.waitFor(() => expect(sent).not.toBeNull());

    const other = await store.createDraftComment({ prKey, body: "Written while the provider is slow." });
    expect(other?.drafts.some((entry) => entry.body === "Written while the provider is slow.")).toBe(true);
    expect(store.getPullRequestContext(prKey)?.syncQueue.find((q) => q.queueId === `sync:${draftId}`)?.status).toBe(
      "processing",
    );

    const busy = /being published to the pull request right now/;
    await expect(store.updateDraftComment({ prKey, commentKey, body: "Changed mid-flight." })).rejects.toThrow(busy);
    await expect(store.saveDraftResponse({ prKey, commentKey, body: "Changed mid-flight." })).rejects.toThrow(busy);
    await expect(store.queueDraftResponse({ prKey, draftId })).rejects.toThrow(busy);
    await expect(store.deleteDraft({ prKey, draftId })).rejects.toThrow(busy);
    await expect(store.deleteComment({ prKey, commentKey })).rejects.toThrow(busy);

    provider.resolve();
    const result = await publishing;
    expect(sent!.body).toBe("Queued finding.");
    expect(result?.drafts.some((entry) => entry.draftId === draftId)).toBe(false);
    expect(result?.syncQueue.some((entry) => entry.queueId === `sync:${draftId}`)).toBe(false);
    await store.close();
  });

  test("a failed provider call is recorded and the draft can be retried", async () => {
    const { store, commentKey, draftId } = await openStoreWithQueuedDraft();

    const failed = await store.syncPendingDrafts(prKey, async () => {
      throw new Error("ADO said no.");
    });
    expect(failed?.syncQueue.find((q) => q.queueId === `sync:${draftId}`)).toMatchObject({
      status: "failed",
      lastError: "ADO said no.",
      attempts: 1,
    });
    expect(failed?.comments.find((c) => c.commentKey === commentKey)?.status).toBe("conflict");

    const retried = await store.syncPendingDrafts(prKey, async () => undefined);
    expect(retried?.syncQueue).toHaveLength(0);
    await store.close();
  });

  test("an operation started from inside another one is refused instead of hanging", async () => {
    const { store } = await openStoreWithQueuedDraft();
    const created = await store.createDraftComment({ prKey, body: "Anchored.", filePath: "src/a.ts", lineNumber: 3 });
    expect(created).toBeTruthy();

    await expect(
      store.markStaleAnchors(prKey, async () => {
        await store.syncPullRequest(summary);
        return true;
      }),
    ).rejects.toThrow(/from inside another one/);

    // The queue is still usable afterwards.
    const after = await store.createDraftComment({ prKey, body: "Still saves." });
    expect(after?.drafts.some((entry) => entry.body === "Still saves.")).toBe(true);
    await store.close();
  });

  test("a publish interrupted by the app stopping is released as failed on the next start", async () => {
    const { root, store, commentKey, draftId } = await openStoreWithQueuedDraft();
    let claimed = false;
    void store.syncPendingDrafts(prKey, async () => {
      claimed = true;
      await new Promise(() => {}); // the provider never answers before the app stops
    });
    await vi.waitFor(() => expect(claimed).toBe(true));

    // Another process (the review MCP server) opening the database must not touch it.
    const mcpProcess = await createReviewBridgeStore(root);
    expect(mcpProcess.getPullRequestContext(prKey)?.syncQueue[0]?.status).toBe("processing");
    await mcpProcess.close();

    // The next runtime start does.
    const restarted = await createReviewBridgeStore(root);
    expect(await restarted.recoverInterruptedPublishes()).toBe(1);
    const context = restarted.getPullRequestContext(prKey);
    expect(context?.syncQueue.find((q) => q.queueId === `sync:${draftId}`)).toMatchObject({ status: "failed" });
    expect(context?.syncQueue[0]?.lastError).toMatch(/may already be on the pull request/);
    expect(context?.drafts.find((d) => d.draftId === draftId)?.status).toBe("failed");
    expect(context?.comments.find((c) => c.commentKey === commentKey)?.status).toBe("conflict");
    expect(await restarted.recoverInterruptedPublishes()).toBe(0);

    // Released, the draft can be deleted (or published again) as usual.
    const deleted = await restarted.deleteDraft({ prKey, draftId });
    expect(deleted?.drafts.some((d) => d.draftId === draftId)).toBe(false);
    await restarted.close();
    await store.close();
  });
});

describe("review bridge store provider handling", () => {
  test("a summary without a known provider is rejected instead of being filed under Azure DevOps", async () => {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-provider-"));
    tempPaths.push(rootPath);
    const store = await createReviewBridgeStore(rootPath);
    const summary = {
      prKey: "c:1:2",
      connectionId: "c",
      repository: { id: "1", name: "r" },
      pullRequest: { id: 2, title: "T", status: "open", sourceRefName: "a", targetRefName: "b" },
      role: "reviewer",
      threads: [],
    };
    await expect(store.syncPullRequest({ ...summary, provider: "" } as never)).rejects.toThrow(
      /Unknown review provider/,
    );
    await expect(store.syncPullRequest({ ...summary, provider: "bitbucket" } as never)).rejects.toThrow(
      /Unknown review provider/,
    );
    const context = await store.syncPullRequest({ ...summary, provider: "gitlab" } as never);
    expect(context?.provider).toBe("gitlab");
    await store.close();
  });

  test("pull requests stored by an earlier run (Azure DevOps, GitHub) still read after reopening the database", async () => {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-legacy-"));
    tempPaths.push(rootPath);
    const first = await createReviewBridgeStore(rootPath);
    const base = {
      connectionId: "c",
      repository: { id: "1", name: "r" },
      pullRequest: { id: 2, title: "T", status: "active", sourceRefName: "a", targetRefName: "b" },
      role: "reviewer",
      threads: [],
    };
    await first.syncPullRequest({ ...base, provider: "azure-devops", prKey: "c:ado:2" } as never);
    await first.syncPullRequest({ ...base, provider: "github", prKey: "c:gh:2" } as never);
    await first.close();

    const reopened = await createReviewBridgeStore(rootPath);
    expect(reopened.getPullRequestContext("c:ado:2")?.provider).toBe("azure-devops");
    expect(reopened.getPullRequestContext("c:gh:2")?.provider).toBe("github");
    await reopened.close();
  });
});

describe("review bridge store with GitLab discussions (string thread ids)", () => {
  const prKey = "gl-1:77:5";
  const discussionId = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
  const thread: GitLabThread = {
    id: discussionId,
    status: "active",
    isOutdated: false,
    filePath: "src/app.ts",
    side: "right",
    line: 12,
    comments: [
      {
        id: "9001",
        author: "Reviewer One",
        authorUsername: "rev1",
        body: "Please guard this call.",
        createdAt: "2026-12-01T10:00:00.000Z",
        system: false,
      },
      {
        id: "9002",
        author: "Author",
        authorUsername: "auth",
        body: "Done in the next push.",
        createdAt: "2026-12-01T11:00:00.000Z",
        system: false,
      },
    ],
    commentKind: "gitlab-discussion",
    resolvable: true,
    individualNote: false,
  };
  const overview: GitLabThread = {
    ...thread,
    id: "ffeeddccbbaa00112233445566778899aabbccdd",
    status: "n/a",
    filePath: undefined,
    line: undefined,
    comments: [{ ...thread.comments[0], id: "9100", body: "General remark." }],
    commentKind: "gitlab-overview",
    resolvable: false,
    individualNote: true,
  };
  const summary = {
    provider: "gitlab",
    prKey,
    connectionId: "gl-1",
    repository: { id: "77", name: "group/project" },
    pullRequest: {
      id: 5,
      title: "MR",
      status: "opened",
      sourceRefName: "refs/heads/f",
      targetRefName: "refs/heads/main",
    },
    role: "reviewer",
    threads: [thread, overview].map(gitlabThreadToBridgeThread),
  };

  test("imports a discussion with its string id, text, author and line, and keeps an overview comment active", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-gl-"));
    tempPaths.push(root);
    const store = await createReviewBridgeStore(root);
    const context = await store.syncPullRequest(summary as never);
    expect(context?.provider).toBe("gitlab");
    const imported = context!.threads.find((entry) => entry.id === discussionId)!;
    expect(imported).toMatchObject({ status: "active", filePath: "src/app.ts", lineStart: 12, lineEnd: 12 });
    expect(imported.comments.map((c) => c.content)).toEqual(["Please guard this call.", "Done in the next push."]);
    expect(imported.comments[0].author).toMatchObject({ displayName: "Reviewer One" });
    const comment = context!.comments.find((entry) => entry.remoteThreadId === discussionId);
    expect(comment).toBeTruthy();
    // The overview comment (status n/a) is still something to answer, not dismissed.
    expect(context!.comments.find((entry) => entry.remoteThreadId === overview.id)?.status).not.toBe("dismissed");
    await store.close();
  });

  test("a reply drafted on a discussion reaches the publish callback with the discussion id, not null", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-gl-"));
    tempPaths.push(root);
    const store = await createReviewBridgeStore(root);
    await store.syncPullRequest(summary as never);
    await store.createDraftComment({ prKey, body: "Fixed, thanks.", threadId: discussionId, autoQueue: true });
    const seen: Array<Record<string, unknown>> = [];
    await store.syncPendingDrafts(prKey, async (entry) => {
      seen.push(entry);
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].remoteThreadId).toBe(discussionId);
    expect(seen[0].body).toBe("Fixed, thanks.");
    await store.close();
  });

  test("a remote discussion is not editable as a local draft, and a re-sync keeps its comment (no duplicates)", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-gl-"));
    tempPaths.push(root);
    const store = await createReviewBridgeStore(root);
    const first = await store.syncPullRequest(summary as never);
    const comment = first!.comments.find((entry) => entry.remoteThreadId === discussionId)!;
    await expect(
      store.updateDraftComment({ prKey, commentKey: String(comment.commentKey), body: "overwrite" } as never),
    ).rejects.toThrow(/Only a local draft comment can be edited/);
    const second = await store.syncPullRequest(summary as never);
    expect(second!.comments.filter((entry) => entry.remoteThreadId === discussionId)).toHaveLength(1);
    expect(second!.comments.find((entry) => entry.remoteThreadId === discussionId)?.displayIndex).toBe(
      comment.displayIndex,
    );
    await store.close();
  });

  test("a discussion that is gone on a later sync is dismissed", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-gl-"));
    tempPaths.push(root);
    const store = await createReviewBridgeStore(root);
    await store.syncPullRequest(summary as never);
    const later = await store.syncPullRequest({ ...summary, threads: [summary.threads[1]] } as never);
    expect(later!.comments.find((entry) => entry.remoteThreadId === discussionId)?.status).toBe("dismissed");
    expect(later!.comments.find((entry) => entry.remoteThreadId === overview.id)?.status).not.toBe("dismissed");
    await store.close();
  });

  test("numeric thread ids (Azure DevOps, GitHub) still work, including as numeric strings", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-gl-"));
    tempPaths.push(root);
    const store = await createReviewBridgeStore(root);
    await store.syncPullRequest({
      provider: "azure-devops",
      prKey: "ado:1:2",
      connectionId: "ado",
      repository: { id: "r", name: "r" },
      pullRequest: { id: 2, title: "T", status: "active" },
      threads: [
        {
          id: 42,
          status: "active",
          filePath: "a.ts",
          lineStart: 1,
          lineEnd: 1,
          comments: [{ id: 1, content: "hi", author: { displayName: "A" } }],
        },
      ],
    } as never);
    await store.createDraftComment({ prKey: "ado:1:2", body: "reply", threadId: "42" as never, autoQueue: true });
    const seen: Array<Record<string, unknown>> = [];
    await store.syncPendingDrafts("ado:1:2", async (entry) => {
      seen.push(entry);
    });
    expect(seen[0].remoteThreadId).toBe(42);
    await store.close();
  });
});

describe("review bridge store publish journal (GitLab)", () => {
  const prKey = "gl-1:77:5";
  const summary = {
    provider: "gitlab",
    prKey,
    connectionId: "gl-1",
    repository: { id: "77", name: "group/project" },
    pullRequest: {
      id: 5,
      title: "MR",
      status: "opened",
      sourceRefName: "refs/heads/f",
      targetRefName: "refs/heads/main",
    },
    role: "reviewer",
    threads: [],
  };
  const anchor = {
    v: 2,
    provider: "gitlab",
    baseSha: "b".repeat(40),
    startSha: "b".repeat(40),
    headSha: "a".repeat(40),
    oldPath: "src/a.ts",
    newPath: "src/a.ts",
    newLine: 3,
    side: "right",
  };

  async function open(root?: string) {
    const dir = root ?? (await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-review-bridge-journal-")));
    if (!root) tempPaths.push(dir);
    const store = await createReviewBridgeStore(dir);
    return { dir, store };
  }

  test("a database created before the journal existed gains the table additively and keeps its rows", async () => {
    const { dir, store } = await open();
    await store.syncPullRequest(summary as never);
    await store.createDraftComment({ prKey, body: "Written by an older build.", autoQueue: true });
    await store.close();

    // Make it an old fixture: the journal table did not exist yet.
    const raw = new DatabaseSync(path.join(dir, "review-bridge.db"));
    raw.exec("DROP TABLE publish_operations");
    raw.close();

    const upgraded = (await open(dir)).store;
    const context = upgraded.getPullRequestContext(prKey);
    expect(context?.drafts.map((d) => d.body)).toEqual(["Written by an older build."]);
    expect(context?.syncQueue).toHaveLength(1);
    expect(context?.publishOperations).toEqual([]);

    await upgraded.savePublishOperation({
      operationId: "op-1",
      prKey,
      kind: "send-as-review",
      state: "needs-attention",
      createdAt: "2026-12-07T10:00:00.000Z",
      updatedAt: "2026-12-07T10:00:00.000Z",
      items: [{ commentKey: "k", state: "draft-created", draftNoteId: 901 }],
      expectedSha: "a".repeat(40),
      decision: "approve",
    });
    expect(upgraded.getPublishOperation("op-1")).toMatchObject({
      state: "needs-attention",
      decision: "approve",
      expectedSha: "a".repeat(40),
      items: [{ draftNoteId: 901 }],
    });
    expect(upgraded.getPullRequestContext(prKey)?.publishOperations).toHaveLength(1);
    await upgraded.close();
  });

  test("a running operation becomes needs-attention on the next start, with its journalled ids intact", async () => {
    const { dir, store } = await open();
    await store.syncPullRequest(summary as never);
    await store.savePublishOperation({
      operationId: "op-run",
      prKey,
      kind: "send-as-review",
      state: "running",
      createdAt: "2026-12-07T10:00:00.000Z",
      updatedAt: "2026-12-07T10:00:00.000Z",
      items: [{ commentKey: "k", state: "draft-created", draftNoteId: 902 }],
    });
    await store.close();

    const restarted = (await open(dir)).store;
    await restarted.recoverInterruptedPublishes();
    expect(restarted.getPublishOperation("op-run")).toMatchObject({
      state: "needs-attention",
      items: [{ state: "draft-created", draftNoteId: 902 }],
    });
    await restarted.close();
  });

  test("listPublishOperations keeps an unfinished operation however many finished ones follow it", async () => {
    const { store } = await open();
    await store.syncPullRequest(summary as never);
    await store.savePublishOperation({
      operationId: "op-old-unfinished",
      prKey,
      kind: "send-as-review",
      state: "needs-attention",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      items: [{ commentKey: "k", state: "draft-created", draftNoteId: 1 }],
    });
    for (let i = 0; i < 25; i++) {
      await store.savePublishOperation({
        operationId: `op-done-${String(i).padStart(2, "0")}`,
        prKey,
        kind: "publish",
        state: "done",
        createdAt: new Date(Date.now() - (30 - i) * 1000).toISOString(),
        updatedAt: new Date(Date.now() - (30 - i) * 1000).toISOString(),
        items: [],
      });
    }
    const ops = store.listPublishOperations(prKey);
    expect(ops.map((op) => op.operationId)).toContain("op-old-unfinished");
    expect(ops.filter((op) => op.state === "done")).toHaveLength(20);
    await store.close();
  });

  test("an interrupted publish whose receipt was journalled is finalised, not reported as maybe-unsent", async () => {
    const { dir, store } = await open();
    await store.syncPullRequest(summary as never);
    await store.createDraftComment({ prKey, body: "Sent just before the crash.", autoQueue: true });
    let claimed: Record<string, unknown> | null = null;
    void store.syncPendingDrafts(prKey, async (entry) => {
      claimed = entry;
      await store.savePublishOperation({
        operationId: "op-pub",
        prKey,
        kind: "publish",
        state: "running",
        createdAt: "2026-12-07T10:00:00.000Z",
        updatedAt: "2026-12-07T10:00:00.000Z",
        items: [{ commentKey: String(entry.commentKey), state: "published", discussionId: "d1", noteId: "5" }],
      });
      await new Promise(() => {}); // the app stops before the store drops the draft
    });
    await vi.waitFor(() => expect(claimed).not.toBeNull());

    const restarted = (await open(dir)).store;
    expect(await restarted.recoverInterruptedPublishes()).toBe(0);
    const context = restarted.getPullRequestContext(prKey);
    expect(context?.syncQueue).toHaveLength(0);
    expect(context?.drafts).toHaveLength(0);
    await restarted.close();
    // The "crashed" handle still holds the database; Windows cannot delete the temp dir while it is open.
    await store.close();
  });

  test("a GitLab inline draft keeps its anchor; a malformed anchor is dropped, never stored", async () => {
    const { store } = await open();
    await store.syncPullRequest(summary as never);
    const ok = await store.createDraftComment({ prKey, body: "Inline.", filePath: "src/a.ts", lineNumber: 3, anchor });
    expect((ok?.comments.at(-1)?.payload as { anchor?: unknown }).anchor).toEqual(anchor);
    const bad = await store.createDraftComment({
      prKey,
      body: "Inline 2.",
      filePath: "src/a.ts",
      lineNumber: 4,
      anchor: { ...anchor, headSha: "" },
    });
    expect(
      (bad?.comments.find((c) => c.title.includes("Inline 2"))?.payload as { anchor?: unknown }).anchor,
    ).toBeUndefined();
    await store.close();
  });
});

test("preserves review comments omitted by a partial page only within the observed GitHub scope", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-comment-partial-"));
  tempPaths.push(root);
  const store = await createReviewBridgeStore(root);
  const prKey = "gh:acme/repo:42";
  const githubDiffIdentity = {
    accountId: "7",
    profileId: "default",
    repositoryId: "19",
    apiOrigin: "https://api.github.com",
  };
  const summary = {
    prKey,
    provider: "github",
    connectionId: "gh",
    pullRequest: { id: 42, title: "PR" },
    githubDiffIdentity,
  };
  const thread = (id: number, ids: number[]) => ({
    id,
    status: "active",
    comments: ids.map((commentId) => ({ id: commentId, content: `Comment ${commentId}` })),
  });
  const first = thread(100, [100, 101]);
  const later = thread(200, [200]);
  const firstPage = thread(100, [100]);
  try {
    await store.syncPullRequest({ ...summary, threads: [first, later] });
    const partial = await store.syncPullRequest({
      ...summary,
      threads: [firstPage],
      githubReviewCommentsPartial: true,
    });
    expect(partial?.threads).toHaveLength(2);
    expect(
      partial?.threads
        .find((thread) => thread.id === 100)
        ?.comments.map((comment) => comment.id)
        .sort(),
    ).toEqual([100, 101]);
    expect(partial?.threads.find((thread) => thread.id === 200)?.comments).toMatchObject([{ id: 200 }]);
    expect(partial?.comments.find((comment) => comment.remoteThreadId === 200)?.status).not.toBe("dismissed");

    const nextAccount = { ...summary, githubDiffIdentity: { ...githubDiffIdentity, accountId: "8" } };
    const rotated = await store.syncPullRequest({
      ...nextAccount,
      threads: [firstPage],
      githubReviewCommentsPartial: true,
    });
    expect(rotated?.threads).toMatchObject([{ id: 100, comments: [{ id: 100 }] }]);
    expect(rotated?.threads).toHaveLength(1);
    expect(rotated?.threads[0].comments).toHaveLength(1);

    const full = await store.syncPullRequest({ ...nextAccount, threads: [firstPage] });
    expect(full?.comments.find((comment) => comment.remoteThreadId === 200)?.status).toBe("dismissed");
  } finally {
    await store.close();
  }
});

test("retains a verified GitHub patch through polling only for the same scope and revision", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-diff-scope-"));
  tempPaths.push(root);
  const store = await createReviewBridgeStore(root);
  const prKey = "gh:acme/repo:42";
  const revision = {
    headSha: "head",
    baseSha: "base",
    accountId: "7",
    profileId: "work",
    repositoryId: "19",
    apiOrigin: "https://api.github.com",
    mergeBaseSha: "a".repeat(40),
  };
  const poll = {
    prKey,
    provider: "github",
    connectionId: "gh",
    pullRequest: { id: 42, title: "PR", sourceCommitId: "head", targetCommitId: "base" },
  };
  const changedFiles = [{ path: "current.ts", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new" }];
  try {
    await store.syncPullRequest({ ...poll, changedFiles, githubDiffRevision: revision });
    expect(await store.syncPullRequest({ ...poll, githubDiffIdentity: revision })).toMatchObject({
      payload: { githubDiffRevision: revision },
      changedFiles,
    });
    for (const githubDiffIdentity of [
      undefined,
      { ...revision, accountId: "8" },
      { ...revision, profileId: "personal" },
      { ...revision, repositoryId: "20" },
      { ...revision, apiOrigin: "https://ghe.example" },
    ]) {
      await store.syncPullRequest({ ...poll, changedFiles, githubDiffRevision: revision });
      const refreshed = await store.syncPullRequest({ ...poll, githubDiffIdentity });
      expect(refreshed?.payload).not.toHaveProperty("githubDiffRevision");
      expect(refreshed?.changedFiles).toEqual([]);
    }
  } finally {
    await store.close();
  }
});

test("moves an unqueued GitHub draft atomically to a verified patch range", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-reanchor-"));
  tempPaths.push(root);
  const store = await createReviewBridgeStore(root);
  const prKey = "gh:acme/repo:42";
  const revision = {
    headSha: "head",
    baseSha: "base",
    mergeBaseSha: "a".repeat(40),
    profileId: "default",
    accountId: "account",
    repositoryId: "repo",
    apiOrigin: "https://api.github.com",
  };
  try {
    await store.syncPullRequest({
      prKey,
      provider: "github",
      connectionId: "gh",
      pullRequest: { id: 42, title: "PR" },
      githubDiffRevision: revision,
      changedFiles: [
        {
          path: "current.ts",
          additions: 2,
          deletions: 1,
          patch: "@@ -1 +1,2 @@\n-old\n+first\n+second",
        },
      ],
    });
    for (const change of [
      { accountId: "different-account" },
      { profileId: "different-profile" },
      { repositoryId: "different-repository" },
      { apiOrigin: "https://ghe.example/api/v3" },
    ]) {
      await expect(
        store.createDraftComment({
          prKey,
          body: "Wrong displayed GitHub scope",
          filePath: "current.ts",
          lineNumber: 2,
          lineSide: "new",
          expectedGitHubRevision: { headSha: revision.headSha, baseSha: revision.baseSha },
          expectedGitHubIdentity: { ...revision, ...change },
        }),
      ).rejects.toThrow("patch changed");
    }
    expect(store.getPullRequestContext(prKey)?.drafts).toEqual([]);

    await expect(
      store.createDraftComment({
        prKey,
        body: "The displayed merge base changed",
        filePath: "current.ts",
        lineNumber: 2,
        lineSide: "new",
        expectedGitHubMergeBaseSha: "b".repeat(40),
      }),
    ).rejects.toThrow("patch changed");
    await expect(
      store.createDraftComment({
        prKey,
        body: "Agent comment on an unchanged file",
        filePath: "README.md",
        lineNumber: 1,
        lineSide: "new",
        authorAgent: "claude",
      }),
    ).rejects.toThrow("is not part of this pull request's diff");
    // Agent tools refuse it even without an author name.
    await expect(
      store.createDraftComment({
        prKey,
        body: "Anonymous agent comment on an unchanged file",
        filePath: "README.md",
        lineNumber: 1,
        requireGitHubAnchor: true,
      }),
    ).rejects.toThrow("is not part of this pull request's diff");
    expect(store.getPullRequestContext(prKey)?.drafts).toEqual([]);
    const created = await store.createDraftComment({
      prKey,
      body: "Preserve the draft text",
      filePath: "previous.ts",
      lineNumber: 8,
      lineSide: "old",
    });
    const draft = created!.drafts[0];
    const request = {
      commentKey: draft.commentKey,
      draftId: draft.draftId,
      draftUpdatedAt: draft.updatedAt,
      filePath: "current.ts",
      lineNumber: 2,
      startLine: 1,
      lineSide: "new" as const,
      revision,
    };
    await expect(
      store.reanchorDraftComment({
        prKey,
        reanchor: { ...request, revision: { ...revision, baseSha: "previous-base" } },
      }),
    ).rejects.toThrow("patch changed");
    await expect(
      store.reanchorDraftComment({
        prKey,
        reanchor: { ...request, lineNumber: 99 },
      }),
    ).rejects.toThrow("outside the verified");
    expect(store.getPullRequestContext(prKey)?.comments[0].payload).toMatchObject({ filePath: "previous.ts" });

    const moved = await store.reanchorDraftComment({ prKey, reanchor: request });
    expect(moved?.comments[0]).toMatchObject({
      commentKey: draft.commentKey,
      title: expect.stringContaining("current.ts:2"),
      payload: {
        filePath: "current.ts",
        lineNumber: 2,
        lineSide: "new",
        anchorStale: false,
        githubDiffAnchor: { ...revision, path: "current.ts", startLine: 1, line: 2, side: "new" },
      },
    });
    expect(moved?.drafts).toMatchObject([{ draftId: draft.draftId, body: "Preserve the draft text", status: "draft" }]);
    expect(moved?.syncQueue).toEqual([]);
    await store.queueDraftResponse({ prKey, draftId: draft.draftId });
    const queued = store.getPullRequestContext(prKey)!;
    expect(queued.syncQueue).toHaveLength(1);
    // Moving a queued (or failed) draft takes it back to an unqueued draft.
    const requeuedMove = await store.reanchorDraftComment({
      prKey,
      reanchor: { ...request, lineNumber: 1, startLine: undefined, draftUpdatedAt: queued.drafts[0].updatedAt },
    });
    expect(requeuedMove?.drafts).toMatchObject([{ draftId: draft.draftId, status: "draft" }]);
    expect(requeuedMove?.comments[0]).toMatchObject({ status: "draft-ready", payload: { lineNumber: 1 } });
    expect(requeuedMove?.syncQueue).toEqual([]);

    // Never one being published or whose publish GitHub may already have recorded.
    const { DatabaseSync } = await import("node:sqlite");
    for (const status of ["github-inline-processing", "github-inline-uncertain"]) {
      await store.queueDraftResponse({ prKey, draftId: draft.draftId });
      const db = new DatabaseSync(store.getDatabasePath());
      try {
        db.prepare("UPDATE sync_queue SET status = ?").run(status);
        db.prepare("UPDATE draft_responses SET status = 'failed'").run();
      } finally {
        db.close();
      }
      const held = store.getPullRequestContext(prKey)!;
      await expect(
        store.reanchorDraftComment({ prKey, reanchor: { ...request, draftUpdatedAt: held.drafts[0].updatedAt } }),
      ).rejects.toThrow("unavailable or has changed");
      expect(store.getPullRequestContext(prKey)?.syncQueue).toHaveLength(1);
      const reset = new DatabaseSync(store.getDatabasePath());
      try {
        reset.prepare("DELETE FROM sync_queue").run();
      } finally {
        reset.close();
      }
    }
  } finally {
    await store.close();
  }
});

test("posts a GitHub inline draft outside the patch as a general PR comment", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-post-general-"));
  tempPaths.push(root);
  const store = await createReviewBridgeStore(root);
  const prKey = "gh:acme/repo:42";
  const { DatabaseSync } = await import("node:sqlite");
  const setQueueStatus = (status: string) => {
    const db = new DatabaseSync(store.getDatabasePath());
    try {
      db.prepare("UPDATE sync_queue SET status = ?").run(status);
    } finally {
      db.close();
    }
  };
  const queueStatuses = () => {
    const db = new DatabaseSync(store.getDatabasePath());
    try {
      return (db.prepare("SELECT status FROM sync_queue").all() as Array<{ status: string }>).map((row) => row.status);
    } finally {
      db.close();
    }
  };
  try {
    await store.syncPullRequest({
      prKey,
      provider: "github",
      connectionId: "gh",
      pullRequest: { id: 42, title: "PR" },
      githubDiffRevision: {
        headSha: "head",
        baseSha: "base",
        profileId: "default",
        accountId: "account",
        repositoryId: "repo",
        apiOrigin: "https://api.github.com",
      },
      changedFiles: [{ path: "FAIL", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+marker" }],
    });
    const created = await store.createDraftComment({
      prKey,
      body: "calc.js is unchanged.",
      filePath: "src/calc.js",
      lineNumber: 1,
      lineSide: "new",
    });
    const draft = created!.drafts[0];
    expect(created!.comments[0].payload).toMatchObject({ filePath: "src/calc.js", lineNumber: 1 });
    expect(created!.comments[0].payload).not.toHaveProperty("githubDiffAnchor");
    await store.queueDraftResponse({ prKey, draftId: draft.draftId });
    await store.syncPendingDrafts(prKey, async () => {
      throw new Error("Re-anchor this inline draft to the current GitHub PR diff before publishing.");
    });
    const failed = store.getPullRequestContext(prKey)!;
    expect(failed.drafts[0].status).toBe("failed");
    expect(queueStatuses()).toEqual(["github-inline-failed"]);
    const request = {
      commentKey: draft.commentKey,
      draftId: draft.draftId,
      draftUpdatedAt: failed.drafts[0].updatedAt,
    };

    // Never a draft being published or whose publish GitHub may have recorded.
    for (const status of ["github-inline-processing", "github-inline-uncertain"]) {
      setQueueStatus(status);
      await expect(store.postDraftAsGeneralComment({ prKey, postAsGeneral: request })).rejects.toThrow(
        "unavailable or has changed",
      );
      expect(queueStatuses()).toEqual([status]);
    }
    setQueueStatus("github-inline-failed");
    await expect(
      store.postDraftAsGeneralComment({ prKey, postAsGeneral: { ...request, draftUpdatedAt: "stale" } }),
    ).rejects.toThrow("unavailable or has changed");

    const converted = (await store.postDraftAsGeneralComment({ prKey, postAsGeneral: request }))!;
    const body = "`src/calc.js:1` — calc.js is unchanged.";
    expect(converted.syncQueue).toEqual([]);
    expect(converted.drafts).toMatchObject([{ draftId: draft.draftId, status: "draft", body }]);
    expect(converted.comments[0]).toMatchObject({ status: "draft-ready", summary: body });
    expect(converted.comments[0].title).not.toMatch(/^src\/calc\.js:1 — /);
    expect(converted.comments[0].payload).toMatchObject({ questionBody: body });
    for (const key of ["filePath", "lineNumber", "lineSide", "githubDiffAnchor", "anchorStale"]) {
      expect(converted.comments[0].payload).not.toHaveProperty(key);
    }
    // Only an inline draft can be converted.
    await expect(
      store.postDraftAsGeneralComment({
        prKey,
        postAsGeneral: { ...request, draftUpdatedAt: converted.drafts[0].updatedAt },
      }),
    ).rejects.toThrow("unavailable or has changed");

    // Queued again, it goes through the conversation-comment publisher.
    await store.queueDraftResponse({ prKey, draftId: draft.draftId });
    expect(queueStatuses()).toEqual(["pending"]);
    const published: Array<Record<string, unknown>> = [];
    await store.syncPendingDrafts(prKey, async (input) => {
      published.push(input);
      throw new Error("offline");
    });
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ body, remoteThreadId: null });
    expect(published[0].comment).not.toHaveProperty("filePath");
    expect(published[0].comment).not.toHaveProperty("lineNumber");
    expect(queueStatuses()).toEqual(["failed"]);
  } finally {
    await store.close();
  }
});

test.each(["confirmed", "lost reply", "wrong host", "wrong PR", "wrong decision"] as const)(
  "reserves only confirmed inline drafts and restores the result after restart (%s)",
  async (outcome) => {
    const lostReply = outcome !== "confirmed";
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-inline-batch-"));
    tempPaths.push(rootPath);
    const prKey = "gh:acme/repo:42";
    const { GitHubReviewPublishUncertainError } = await import("./github-comment-publish-error.js");
    const store = await createReviewBridgeStore(rootPath);
    await store.syncPullRequest({
      prKey,
      provider: "github",
      connectionId: "gh",
      pullRequest: { id: 42, title: "PR" },
      githubDiffRevision: {
        headSha: "head",
        baseSha: "base",
        accountId: "acct",
        repositoryId: "101",
        profileId: "default",
        apiOrigin: "https://api.github.com",
      },
      changedFiles: [{ path: "file.ts", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new" }],
    });
    for (const side of ["old", "new"] as const) {
      await store.createDraftComment({
        prKey,
        body: side,
        filePath: "file.ts",
        lineNumber: 1,
        lineSide: side,
        autoQueue: true,
      });
    }
    await store.createDraftComment({ prKey, body: "Conversation", autoQueue: true });
    const context = store.getPullRequestContext(prKey)!;
    const selection = context.drafts
      .filter((draft) => draft.body !== "Conversation")
      .map((draft) => {
        const queue = context.syncQueue.find((row) => row.queueId === `sync:${draft.draftId}`)!;
        return { draftId: draft.draftId, draftUpdatedAt: draft.updatedAt, queueUpdatedAt: queue.updatedAt };
      });
    expect(selection).toHaveLength(2);
    const publish = vi.fn();
    await expect(
      store.syncGitHubInlineReview(
        prKey,
        [selection[0], { ...selection[1], draftUpdatedAt: "changed" }],
        publish,
        "COMMENT",
      ),
    ).rejects.toThrow("drafts changed");
    expect(publish).not.toHaveBeenCalled();

    const uncertain = new GitHubReviewPublishUncertainError(new Error("Connection reset"));
    const receipt = {
      reviewId: 7,
      auditOperationId: "",
      state: "COMMENTED" as const,
      commitId: "head",
      accountId: "acct",
      pullRequestUrl: "https://api.github.com/repos/acme/repo/pulls/42",
    };
    publish.mockImplementationOnce(async (_drafts: unknown, auditOperationId: string) => {
      receipt.auditOperationId = auditOperationId;
      const reserved = store.getPullRequestContext(prKey)?.syncQueue.filter((entry) => entry.status === "processing");
      expect(reserved?.map((entry) => entry.payload)).toEqual([
        expect.objectContaining({ auditOperationId }),
        expect.objectContaining({ auditOperationId }),
      ]);
      const individual = vi.fn(async (entry: Record<string, unknown>) => ({
        kind: "github-comment",
        auditOperationId: entry.reservedOperationId,
        commentId: 501,
        targetUrl: "https://api.github.com/repos/acme/repo/issues/42",
      }));
      await store.syncPendingDrafts(prKey, individual);
      expect(individual).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: "Conversation" }));
      if (outcome === "lost reply") throw uncertain;
      if (outcome === "wrong host")
        return { ...receipt, pullRequestUrl: "https://foreign.example/repos/acme/repo/pulls/42" };
      if (outcome === "wrong PR")
        return { ...receipt, pullRequestUrl: "https://api.github.com/repos/acme/repo/pulls/43" };
      if (outcome === "wrong decision") return { ...receipt, state: "APPROVED" };
      return receipt;
    });
    const operation = store.syncGitHubInlineReview(prKey, selection, publish, "COMMENT");
    if (lostReply) await expect(operation).rejects.toBeInstanceOf(GitHubReviewPublishUncertainError);
    else await operation;
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      expect.arrayContaining([expect.objectContaining({ body: "old" }), expect.objectContaining({ body: "new" })]),
      expect.stringMatching(/^[a-f0-9-]{36}$/),
    );
    await store.close();

    const reopened = await createReviewBridgeStore(rootPath);
    const individual = vi.fn().mockResolvedValue(undefined);
    const after = await reopened.syncPendingDrafts(prKey, individual);
    expect(individual).not.toHaveBeenCalled();
    expect(after?.drafts).toHaveLength(lostReply ? 2 : 0);
    expect(after?.syncQueue.map((entry) => entry.status)).toEqual(
      lostReply ? ["needs-verification", "needs-verification"] : [],
    );
    const auditPayload = expect.objectContaining({ auditOperationId: receipt.auditOperationId });
    expect(after?.syncQueue.map((entry) => entry.payload)).toEqual(lostReply ? [auditPayload, auditPayload] : []);
    await reopened.close();

    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(store.getDatabasePath(), { readOnly: true });
    try {
      const row = db
        .prepare("SELECT receipt_json, draft_ids_json FROM github_inline_review_receipts WHERE pr_key = ?")
        .get(prKey);
      if (lostReply) expect(row).toBeUndefined();
      else {
        expect(JSON.parse(String(row?.receipt_json))).toEqual(receipt);
        expect(JSON.parse(String(row?.draft_ids_json))).toEqual(selection.map(({ draftId }) => draftId));
      }
    } finally {
      db.close();
    }
  },
);

test("keeps a pinned GitHub inline draft across restart and requires verification after an ambiguous publish", async () => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-github-review-"));
  tempPaths.push(rootPath);
  const prKey = "gh:acme/repo:42";
  const { DatabaseSync } = await import("node:sqlite");
  const { GitHubCommentPublishUncertainError } = await import("./github-comment-publish-error.js");
  const store = await createReviewBridgeStore(rootPath);
  await store.syncPullRequest({
    prKey,
    provider: "github",
    connectionId: "gh",
    pullRequest: { id: 42, title: "PR" },
    githubDiffRevision: {
      headSha: "original-head",
      baseSha: "original-base",
      accountId: "acct",
      repositoryId: "101",
      profileId: "default",
      apiOrigin: "https://api.github.com",
    },
    changedFiles: [
      {
        path: "renamed.ts",
        previousPath: "previous.ts",
        reviewFileFingerprint: "a".repeat(64),
        additions: 1,
        deletions: 1,
        patch: "@@ -1 +1 @@\r\n-old\r\n+new",
      },
    ],
  });
  const queued = await store.createDraftComment({
    prKey,
    body: "Why did this line change?",
    filePath: "previous.ts",
    lineNumber: 1,
    lineSide: "old",
    autoQueue: true,
  });
  expect(queued?.comments[0].payload).toMatchObject({
    githubDiffAnchor: {
      prKey,
      path: "renamed.ts",
      previousPath: "previous.ts",
      fileFingerprint: "a".repeat(64),
      side: "old",
      line: 1,
      headSha: "original-head",
      baseSha: "original-base",
    },
  });
  const dbPath = store.getDatabasePath();
  await store.close();

  const legacy = new DatabaseSync(dbPath);
  expect(
    legacy.prepare("SELECT COUNT(*) AS count FROM sync_queue WHERE status IN ('pending', 'failed')").get(),
  ).toMatchObject({ count: 0 });
  expect(() => legacy.exec("UPDATE sync_queue SET status = 'pending'")).toThrow("requires a newer runtime");
  legacy.close();

  const reopened = await createReviewBridgeStore(rootPath);
  expect(reopened.getPullRequestContext(prKey)?.comments[0].payload).toMatchObject({
    githubDiffAnchor: { fileFingerprint: "a".repeat(64) },
  });
  const publish = vi.fn(async () => {
    throw new GitHubCommentPublishUncertainError();
  });
  await reopened.syncPendingDrafts(prKey, publish);
  await reopened.syncPendingDrafts(prKey, publish);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(reopened.getPullRequestContext(prKey)?.syncQueue[0]).toMatchObject({ status: "needs-verification" });
  expect(reopened.getPullRequestContext(prKey)?.drafts[0].body).toBe("Why did this line change?");
  await reopened.close();
});

test.each([
  "uncertain",
  "interrupted",
  "missing receipt",
  "invalid receipt",
  "foreign PR",
  "foreign repository",
] as const)("a GitHub conversation publish needs explicit requeueing after restart (%s)", async (outcome) => {
  const interrupted = outcome === "interrupted";
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-github-review-"));
  tempPaths.push(root);
  const prKey = "gh:acme/repo:42";
  const { GitHubCommentPublishUncertainError } = await import("./github-comment-publish-error.js");
  const store = await createReviewBridgeStore(root);
  await store.syncPullRequest({
    prKey,
    provider: "github",
    connectionId: "gh",
    pullRequest: { id: 42, title: "PR" },
  });
  await store.createDraftComment({ prKey, body: "Conversation draft.", autoQueue: true });
  let auditOperationId: unknown;
  if (interrupted) {
    void store.syncPendingDrafts(prKey, async (entry) => {
      auditOperationId = entry.reservedOperationId;
      await new Promise(() => {}); // The provider never answers before the app stops.
    });
    await vi.waitFor(() => expect(auditOperationId).toBeTruthy());
  } else {
    await store.syncPendingDrafts(prKey, async (entry) => {
      auditOperationId = entry.reservedOperationId;
      if (outcome === "uncertain") throw new GitHubCommentPublishUncertainError();
      if (outcome === "invalid receipt" || outcome === "foreign PR" || outcome === "foreign repository") {
        const repository = outcome === "foreign repository" ? "acme/other" : "acme/repo";
        const issue = outcome === "foreign PR" ? 43 : 42;
        return {
          kind: "github-comment",
          auditOperationId,
          commentId: outcome === "invalid receipt" ? 0 : 501,
          targetUrl: `https://api.github.com/repos/${repository}/issues/${issue}`,
        };
      }
    });
  }
  await store.close();

  const reopened = await createReviewBridgeStore(root);
  if (interrupted) expect(await reopened.recoverInterruptedPublishes()).toBe(1);
  const publish = vi.fn(async (entry: Record<string, unknown>) => ({
    kind: "github-comment" as const,
    auditOperationId: String(entry.reservedOperationId),
    commentId: 501,
    targetUrl: "https://api.github.com/repos/acme/repo/issues/42",
  }));
  const held = await reopened.syncPendingDrafts(prKey, publish);
  expect(publish).not.toHaveBeenCalled();
  expect(auditOperationId).toMatch(/^[a-f0-9-]{36}$/);
  expect(held?.syncQueue[0]).toMatchObject({
    status: "needs-verification",
    payload: { auditOperationId },
  });
  expect(held?.drafts[0]?.body).toBe("Conversation draft.");
  const draftId = held?.drafts[0]?.draftId;
  await expect(reopened.queueDraftResponse({ prKey, draftId })).rejects.toThrow("Check on GitHub");
  await reopened.syncPendingDrafts(prKey, publish);
  expect(publish).not.toHaveBeenCalled();
  await expect(reopened.queueDraftResponse({ prKey, draftId, confirmedUncertainAt: "stale" })).rejects.toThrow(
    "publish status changed",
  );
  await reopened.queueDraftResponse({ prKey, draftId, confirmedUncertainAt: held?.syncQueue[0]?.updatedAt || "" });
  await reopened.syncPendingDrafts(prKey, publish);
  expect(publish).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ reservedOperationId: expect.stringMatching(/^[a-f0-9-]{36}$/) }),
  );
  expect(publish.mock.calls[0]?.[0].reservedOperationId).not.toBe(auditOperationId);
  const publishedOperationId = publish.mock.calls[0]?.[0].reservedOperationId;
  expect(reopened.getPullRequestContext(prKey)?.drafts).toEqual([]);
  const dbPath = reopened.getDatabasePath();
  await reopened.close();

  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    expect(db.prepare("SELECT operation_id, draft_id, comment_id FROM github_comment_receipts").all()).toEqual([
      { operation_id: publishedOperationId, draft_id: draftId, comment_id: 501 },
    ]);
  } finally {
    db.close();
  }
});

test.each(["createDraftComment", "replyWithCodeChanges"] as const)(
  "a thread reply whose GitHub publish is uncertain is never reused or requeued without confirmation (%s)",
  async (method) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-uncertain-reply-"));
    tempPaths.push(root);
    const prKey = "gh:acme/repo:42";
    const { GitHubCommentPublishUncertainError } = await import("./github-comment-publish-error.js");
    const store = await createReviewBridgeStore(root);
    try {
      await store.syncPullRequest({
        prKey,
        provider: "github",
        connectionId: "gh",
        pullRequest: { id: 42, title: "PR" },
        threads: [
          {
            id: 50,
            status: "active",
            publishedDate: "2026-03-20T10:00:00.000Z",
            comments: [{ id: 500, parentCommentId: 0, content: "Why?", author: { displayName: "Reviewer" } }],
          },
        ],
      });
      await store.createDraftComment({ prKey, body: "Because.", threadId: 50, autoQueue: true });
      await store.syncPendingDrafts(prKey, async () => {
        throw new GitHubCommentPublishUncertainError();
      });
      const held = store.getPullRequestContext(prKey)!;
      const uncertainDraftId = held.drafts[0].draftId;
      expect(held.syncQueue).toMatchObject([{ queueId: `sync:${uncertainDraftId}`, status: "needs-verification" }]);

      await expect(store.saveDraftResponse({ prKey, threadId: 50, body: "Edited." })).rejects.toThrow(
        "Check on GitHub",
      );
      expect(store.getPullRequestContext(prKey)?.drafts[0]).toMatchObject({ body: "Because.", status: "failed" });

      // A store written before saveDraftResponse refused this left the draft
      // back in "draft" next to its uncertain queue row.
      const dbPath = store.getDatabasePath();
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(dbPath);
      try {
        db.prepare("UPDATE draft_responses SET status = 'draft' WHERE draft_id = ?").run(uncertainDraftId);
      } finally {
        db.close();
      }

      if (method === "createDraftComment") {
        await store.createDraftComment({ prKey, body: "Second reply.", threadId: 50, autoQueue: true });
      } else {
        await store.replyWithCodeChanges({ prKey, threadId: 50, body: "Fixed in abc123." });
      }
      const after = store.getPullRequestContext(prKey)!;
      expect(after.syncQueue.find((item) => item.queueId === `sync:${uncertainDraftId}`)).toMatchObject({
        status: "needs-verification",
      });
      expect(after.drafts.find((draft) => draft.draftId === uncertainDraftId)?.body).toBe("Because.");

      const publish = vi.fn(async (entry: Record<string, unknown>) => ({
        kind: "github-comment" as const,
        auditOperationId: String(entry.reservedOperationId),
        commentId: 501,
        targetUrl: "https://api.github.com/repos/acme/repo/issues/42",
      }));
      await store.syncPendingDrafts(prKey, publish);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish.mock.calls[0]).not.toContainEqual(expect.objectContaining({ draftId: uncertainDraftId }));
      expect(store.getPullRequestContext(prKey)?.syncQueue).toMatchObject([
        { queueId: `sync:${uncertainDraftId}`, status: "needs-verification" },
      ]);
    } finally {
      await store.close();
    }
  },
);
