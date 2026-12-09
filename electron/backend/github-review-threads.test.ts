import { expect, test, vi } from "vitest";
import { GitHubHttpError } from "./github-http-error.js";
import {
  readGitHubReviewThreads,
  readGitHubThreadReplies,
  readGitHubThreadReplyPages,
} from "./github-review-threads.js";

const revision = { headSha: "current", baseSha: "base" };

function page(nodes: unknown[], cursor: string | null, head = revision.headSha, base = revision.baseSha) {
  return {
    data: {
      node: {
        id: "pr-node",
        headRefOid: head,
        baseRefOid: base,
        reviewThreads: {
          nodes,
          pageInfo: { hasNextPage: cursor !== null, endCursor: cursor },
        },
      },
    },
  };
}

const item = {
  id: "thread-node",
  path: "src/widgets.ts",
  isResolved: true,
  isOutdated: true,
  diffSide: "LEFT",
  line: null,
  startLine: null,
  originalLine: 10,
  originalStartLine: 8,
  viewerCanResolve: false,
  viewerCanUnresolve: true,
  comments: { nodes: [{ databaseId: 99 }] },
};

test("matches GraphQL state to a REST root ID and reports partial pages", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(page([item], "next"))
    .mockResolvedValueOnce({
      ...page([{ ...item, id: "restricted-thread", comments: { nodes: [{ databaseId: 100 }] } }], "more"),
      errors: [{ message: "Restricted thread" }],
    });
  const result = await readGitHubReviewThreads(request, "pr-node", revision);
  expect(result.metadata.get(99)).toMatchObject({
    id: "thread-node",
    isResolved: true,
    isOutdated: true,
    originalStartLine: 8,
  });
  expect(result.partial).toBe(true);
  expect(result.metadata.has(100)).toBe(false);
  expect(request.mock.calls.map(([, variables]) => variables)).toEqual([
    { id: "pr-node", cursor: null },
    { id: "pr-node", cursor: "next" },
  ]);
});

test.each([
  ["head", "changed", revision.baseSha],
  ["base", revision.headSha, "changed"],
])("discards thread state after a change of PR %s between pages", async (_ref, head, base) => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(page([item], "next"))
    .mockResolvedValueOnce(page([item], null, head, base));
  const result = await readGitHubReviewThreads(request, "pr-node", revision);
  expect(result.metadata.size).toBe(0);
  expect(result.partial).toBe(true);
});

test("clears earlier viewer capabilities when a later page can no longer identify the pull request", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(page([item], "next"))
    .mockResolvedValueOnce({ data: { node: null }, errors: [{ message: "Pull request is unavailable" }] });
  const result = await readGitHubReviewThreads(request, "pr-node", revision);
  expect(result.metadata.size).toBe(0);
  expect(result.partial).toBe(true);
});

test("keeps verified state and flags a missing viewer capability", async () => {
  const request = vi.fn().mockResolvedValue(page([{ ...item, viewerCanUnresolve: null }], null));
  const result = await readGitHubReviewThreads(request, "pr-node", revision);
  expect(result.metadata.get(99)).toMatchObject({ isResolved: true, viewerCanUnresolve: null });
  expect(result.partial).toBe(true);
});

test("keeps verified state when fetching a later page fails", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(page([item], "next"))
    .mockRejectedValueOnce(new Error("offline"));
  const result = await readGitHubReviewThreads(request, "pr-node", revision);
  expect(result.metadata.get(99)).toMatchObject({ isResolved: true });
  expect(result.partial).toBe(true);
});

test("stops a cyclic review thread cursor", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(page([item], "first"))
    .mockResolvedValueOnce(page([], "second"))
    .mockResolvedValueOnce(page([], "first"));
  const result = await readGitHubReviewThreads(request, "pr-node", revision);
  expect(result.metadata.size).toBe(1);
  expect(result.partial).toBe(true);
  expect(request).toHaveBeenCalledTimes(3);
});

test("does not use a thread ID or REST root that has ambiguous mappings across pages", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(
      page(
        [
          item,
          { ...item, id: "another-thread", comments: { nodes: [{ databaseId: 100 }] } },
          { ...item, id: "unique-thread", comments: { nodes: [{ databaseId: 101 }] } },
        ],
        "next",
      ),
    )
    .mockResolvedValueOnce(
      page(
        [
          { ...item, id: "conflicting-thread" },
          { ...item, id: "another-thread", comments: { nodes: [{ databaseId: 102 }] } },
          { ...item, id: "negative-root", comments: { nodes: [{ databaseId: -1 }] } },
          item,
        ],
        null,
      ),
    );
  const result = await readGitHubReviewThreads(request, "pr-node", revision);
  expect([...result.metadata.keys()]).toEqual([101]);
  expect(result.partial).toBe(true);
});

function reply(id: number, parent: number, state = "SUBMITTED") {
  return {
    databaseId: id,
    replyTo: { databaseId: parent },
    state,
    body: `Reply ${id}`,
    createdAt: "2026-03-16T00:00:00Z",
    updatedAt: "2026-03-16T00:00:00Z",
    author: { login: "reviewer" },
  };
}

function replies(nodes: unknown[], cursor: string | null, baseRefOid = revision.baseSha) {
  return {
    data: {
      node: {
        id: "thread-node",
        pullRequest: { id: "pr-node", headRefOid: revision.headSha, baseRefOid },
        root: { nodes: [{ databaseId: 99 }] },
        comments: { nodes, pageInfo: { hasNextPage: cursor !== null, endCursor: cursor } },
      },
    },
  };
}

test("follows reply cursors and recovers only submitted replies rooted in the REST comment", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(replies([reply(102, 101), reply(103, 99, "PENDING"), reply(104, 999)], "next"))
    .mockResolvedValueOnce(replies([reply(101, 99), reply(102, 101), reply(105, 103)], null));
  const result = await readGitHubThreadReplies(request, "pr-node", "thread-node", 99, revision);
  expect(result).toMatchObject([
    { id: 101, parentCommentId: 99 },
    { id: 102, parentCommentId: 101 },
  ]);
  expect(request.mock.calls.map(([, variables]) => variables)).toEqual([
    { id: "thread-node", cursor: null },
    { id: "thread-node", cursor: "next" },
  ]);
});

test("uses the larger page budget only for an explicitly requested thread", async () => {
  const request = vi.fn(async (_query: string, { cursor }: Record<string, unknown>) => {
    const page = typeof cursor === "string" ? Number(cursor) : 1;
    return replies([reply(100 + page, 99)], String(page + 1));
  });
  const result = await readGitHubThreadReplies(request, "pr-node", "thread-node", 99, revision, 6);
  expect(result.map(({ id }) => id)).toEqual([101, 102, 103, 104, 105, 106]);
  expect(request).toHaveBeenCalledTimes(6);
});

test("resumes a reply cursor and keeps descendants of already loaded replies", async () => {
  const request = vi.fn(async (_query: string, { cursor }: Record<string, unknown>) => {
    const page = typeof cursor === "string" ? Number(cursor) : 1;
    return replies([reply(100 + page, page === 7 ? 106 : 99)], page === 7 ? null : String(page + 1));
  });
  const first = await readGitHubThreadReplyPages(request, "pr-node", "thread-node", 99, revision, 6);
  if (!first.verified) throw new Error("Expected verified first reply page");
  expect(first.nextCursor).toBe("7");
  const second = await readGitHubThreadReplyPages(request, "pr-node", "thread-node", 99, revision, 6, {
    cursor: first.nextCursor!,
    knownReplyIds: first.replies.map(({ id }) => id),
  });
  expect(second.replies).toMatchObject([{ id: 107, parentCommentId: 106 }]);
  if (!second.verified) throw new Error("Expected verified second reply page");
  expect(second.nextCursor).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(7);
  expect(request.mock.calls[6][1]).toEqual({ id: "thread-node", cursor: "7" });
});

test("discards supplemental replies from earlier pages when the thread revision changes", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(replies([reply(101, 99)], "next"))
    .mockResolvedValueOnce(replies([reply(102, 99)], null, "changed"));
  await expect(readGitHubThreadReplyPages(request, "pr-node", "thread-node", 99, revision, 6)).resolves.toEqual({
    verified: false,
    replies: [],
  });
});

test("rejects a reply page exceeding the requested page size", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(replies([reply(101, 99)], "next"))
    .mockResolvedValueOnce(
      replies(
        Array.from({ length: 31 }, (_, index) => reply(102 + index, 99)),
        null,
      ),
    );
  expect(await readGitHubThreadReplies(request, "pr-node", "thread-node", 99, revision)).toEqual([]);
  expect(request).toHaveBeenCalledTimes(2);
});

test("retains rooted supplemental replies when a later GraphQL page is unavailable", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(replies([reply(101, 99), reply(102, 999)], "next"))
    .mockRejectedValueOnce(new GitHubHttpError(new Response(null, { status: 503 }), ""));
  await expect(readGitHubThreadReplies(request, "pr-node", "thread-node", 99, revision)).resolves.toMatchObject([
    { id: 101, parentCommentId: 99 },
  ]);
  expect(request).toHaveBeenCalledTimes(2);
});

test.each([
  new GitHubHttpError(new Response(null, { status: 401 }), ""),
  new GitHubHttpError(new Response(null, { status: 403 }), ""),
  new DOMException("Connection revoked", "AbortError"),
])("discards prior thread data when access is interrupted: %s", async (failure) => {
  const metadataRequest = vi
    .fn()
    .mockResolvedValueOnce(page([item], "next"))
    .mockRejectedValueOnce(failure);
  const replyRequest = vi
    .fn()
    .mockResolvedValueOnce(replies([reply(101, 99)], "next"))
    .mockRejectedValueOnce(failure);

  await expect(readGitHubReviewThreads(metadataRequest, "pr-node", revision)).rejects.toBe(failure);
  await expect(readGitHubThreadReplies(replyRequest, "pr-node", "thread-node", 99, revision)).rejects.toBe(failure);
});

test.each([page([], "next"), { ...page([], null), errors: [{ message: "Restricted thread" }] }])(
  "discards earlier thread state when continuation cannot be verified for a write",
  async (continuation) => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(page([item], "next"))
      .mockResolvedValueOnce(continuation);

    await expect(readGitHubReviewThreads(request, "pr-node", revision, true)).resolves.toEqual({
      metadata: new Map(),
      partial: true,
    });
  },
);

test.each([
  ["a page reports GraphQL errors", { ...replies([reply(102, 99)], null), errors: [{ message: "Restricted reply" }] }],
  ["a reply node is rejected", replies([reply(102, 99), null, { ...reply(103, 99), body: 7 }], null)],
])("does not verify a reply tree when %s", async (_case, laterPage) => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(replies([reply(101, 99)], "next"))
    .mockResolvedValueOnce(laterPage);
  await expect(readGitHubThreadReplyPages(request, "pr-node", "thread-node", 99, revision, 6)).resolves.toEqual({
    verified: false,
    replies: [],
  });
});

test("verifies a reply tree whose first page starts with the root comment", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(
      replies([{ ...reply(99, 0), replyTo: null }, reply(101, 99), { ...reply(102, 0), replyTo: null }], null),
    );
  await expect(readGitHubThreadReplyPages(request, "pr-node", "thread-node", 99, revision, 6)).resolves.toMatchObject({
    verified: true,
    replies: [{ id: 101, parentCommentId: 99 }],
  });
});

test("keeps a reply tree verified when a reply's author account was deleted", async () => {
  const request = vi.fn().mockResolvedValueOnce(replies([reply(101, 99), { ...reply(102, 101), author: null }], null));
  await expect(readGitHubThreadReplyPages(request, "pr-node", "thread-node", 99, revision, 6)).resolves.toMatchObject({
    verified: true,
    replies: [{ id: 101 }, { id: 102, parentCommentId: 101 }],
  });
});
