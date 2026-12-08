import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { createReviewBridgeStore } from "./review-bridge-store.js";
import { gitlabThreadToBridgeThread } from "./review-bridge-format.js";
import type { GitLabThread } from "../shared/gitlab-types.js";

const tempPaths: string[] = [];

afterEach(async () => {
  await Promise.all(tempPaths.splice(0).map((targetPath) => fs.rm(targetPath, { recursive: true, force: true })));
});

describe("review bridge store", () => {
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
