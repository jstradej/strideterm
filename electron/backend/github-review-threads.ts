import { z } from "zod";
import { GitHubHttpError } from "./github-http-error.js";
import type { GitHubDiffRevision } from "./github-review-anchor.js";

const metadataPageSize = 50;
const replyPageSize = 30;

const thread = z.object({
  id: z.string().min(1),
  path: z.string(),
  isResolved: z.boolean(),
  isOutdated: z.boolean(),
  diffSide: z.enum(["LEFT", "RIGHT"]),
  line: z.number().int().nullable(),
  startLine: z.number().int().nullable(),
  originalLine: z.number().int().nullable(),
  originalStartLine: z.number().int().nullable(),
  viewerCanResolve: z.boolean().nullish(),
  viewerCanUnresolve: z.boolean().nullish(),
  comments: z.object({
    nodes: z.array(z.object({ databaseId: z.number().int().nullable() }).nullable()).max(1),
    totalCount: z.number().int().nonnegative().optional(),
  }),
});
const page = z.object({
  data: z
    .object({
      node: z
        .object({
          id: z.string(),
          headRefOid: z.string(),
          baseRefOid: z.string(),
          reviewThreads: z.object({
            nodes: z.array(z.unknown()).max(metadataPageSize),
            pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
          }),
        })
        .nullable(),
    })
    .nullable()
    .optional(),
  errors: z.array(z.unknown()).optional(),
});

const query = `query PullRequestReviewThreadMetadata($id: ID!, $cursor: String) {
  node(id: $id) { ... on PullRequest {
    id headRefOid baseRefOid
    reviewThreads(first: ${metadataPageSize}, after: $cursor) {
      nodes {
        id path isResolved isOutdated diffSide line startLine originalLine originalStartLine
        viewerCanResolve viewerCanUnresolve
        comments(first: 1) { totalCount nodes { databaseId } }
      }
      pageInfo { hasNextPage endCursor }
    }
  } }
}`;

function mustDiscardPreviousPages(error: unknown): boolean {
  return (
    (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) ||
    (error instanceof GitHubHttpError && [401, 403, 404, 410].includes(error.status))
  );
}

export async function readGitHubReviewThreads(
  request: (query: string, variables: Record<string, unknown>) => Promise<unknown>,
  id: string,
  revision: GitHubDiffRevision,
  verifyForWrite = false,
) {
  const metadata = new Map<number, z.infer<typeof thread>>();
  const seenCursors = new Set<string>();
  const rootByThread = new Map<string, number>();
  const ambiguousRoots = new Set<number>();
  let cursor: string | null = null;
  let partial = false;
  for (let i = 0; i < 10; i++) {
    let response: unknown;
    try {
      response = await request(query, { id, cursor });
    } catch (error) {
      if (verifyForWrite || !metadata.size || mustDiscardPreviousPages(error)) throw error;
      return { metadata, partial: true };
    }
    const result = page.safeParse(response);
    if (!result.success || !result.data.data?.node) {
      metadata.clear();
      return { metadata, partial: true };
    }
    const node = result.data.data.node;
    if (node.id !== id || node.headRefOid !== revision.headSha || node.baseRefOid !== revision.baseSha) {
      metadata.clear();
      return { metadata, partial: true };
    }
    if (result.data.errors?.length) {
      if (verifyForWrite) metadata.clear();
      return { metadata, partial: true };
    }
    for (const raw of node.reviewThreads.nodes) {
      const row = thread.safeParse(raw);
      const rootCommentId = row.success ? row.data.comments.nodes[0]?.databaseId : null;
      if (!row.success || rootCommentId == null || !Number.isSafeInteger(rootCommentId) || rootCommentId < 1) {
        partial = true;
        continue;
      }
      const previousRoot = rootByThread.get(row.data.id);
      if (previousRoot === undefined) rootByThread.set(row.data.id, rootCommentId);
      if (metadata.has(rootCommentId) || ambiguousRoots.has(rootCommentId) || previousRoot !== undefined) {
        partial = true;
        ambiguousRoots.add(rootCommentId);
        metadata.delete(rootCommentId);
        if (previousRoot !== undefined) {
          ambiguousRoots.add(previousRoot);
          metadata.delete(previousRoot);
        }
        continue;
      }
      metadata.set(rootCommentId, row.data);
      partial ||= row.data.viewerCanResolve == null || row.data.viewerCanUnresolve == null;
    }
    const next = node.reviewThreads.pageInfo;
    if (!next.hasNextPage) return { metadata, partial };
    if (!next.endCursor || seenCursors.has(next.endCursor)) {
      if (verifyForWrite) metadata.clear();
      break;
    }
    seenCursors.add(next.endCursor);
    cursor = next.endCursor;
  }
  return { metadata, partial: true };
}

const commentId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const replyNode = z.object({
  databaseId: commentId,
  state: z.literal("SUBMITTED"),
  body: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  author: z.object({ login: z.string() }).nullable(),
  replyTo: z.object({ databaseId: commentId }),
});
const repliesPage = z.object({
  data: z.object({
    node: z
      .object({
        id: z.string(),
        pullRequest: z.object({ id: z.string(), headRefOid: z.string(), baseRefOid: z.string() }),
        root: z.object({ nodes: z.array(z.object({ databaseId: commentId })).max(1) }),
        comments: z.object({
          nodes: z.array(z.unknown()).max(replyPageSize),
          pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
        }),
      })
      .nullable(),
  }),
  errors: z.array(z.unknown()).optional(),
});
// Expected in the list and left out on purpose: the thread's root comment, a comment that replies to
// nothing (it cannot be rooted), and the viewer's own unsubmitted review comments.
const skippedReplyNode = z.union([z.object({ replyTo: z.null() }), z.object({ state: z.literal("PENDING") })]);

const repliesQuery = `query PullRequestReviewThreadReplies($id: ID!, $cursor: String) {
  node(id: $id) { ... on PullRequestReviewThread {
    id
    pullRequest { id headRefOid baseRefOid }
    root: comments(first: 1) { nodes { databaseId } }
    comments(first: ${replyPageSize}, after: $cursor) {
      nodes { databaseId state body createdAt updatedAt author { login } replyTo { databaseId } }
      pageInfo { hasNextPage endCursor }
    }
  } }
}`;

export async function readGitHubThreadReplyPages(
  request: (query: string, variables: Record<string, unknown>) => Promise<unknown>,
  pullRequestId: string,
  threadId: string,
  rootId: number,
  revision: GitHubDiffRevision,
  pageBudget: 3 | 6,
  continuation?: { cursor: string; knownReplyIds: number[] },
) {
  const replies = new Map<number, z.infer<typeof replyNode>>();
  const ambiguousIds = new Set<number>();
  const seenCursors = new Set<string>();
  let cursor: string | null = continuation?.cursor ?? null;
  if (cursor) seenCursors.add(cursor);
  for (let pageNumber = 0; pageNumber < pageBudget; pageNumber++) {
    let rawPage: unknown;
    try {
      rawPage = await request(repliesQuery, { id: threadId, cursor });
    } catch (error) {
      if (!replies.size || mustDiscardPreviousPages(error)) throw error;
      break;
    }
    const response = repliesPage.safeParse(rawPage);
    // A page with errors may have dropped replies, so its tree cannot be reported as verified.
    if (!response.success || !response.data.data.node || response.data.errors?.length)
      return { verified: false as const, replies: [] };
    const node = response.data.data.node;
    if (
      node.id !== threadId ||
      node.pullRequest.id !== pullRequestId ||
      node.pullRequest.headRefOid !== revision.headSha ||
      node.pullRequest.baseRefOid !== revision.baseSha ||
      node.root.nodes[0]?.databaseId !== rootId
    )
      return { verified: false as const, replies: [] };
    for (const raw of node.comments.nodes) {
      const row = replyNode.safeParse(raw);
      if (!row.success) {
        if ((raw as { databaseId?: unknown } | null)?.databaseId === rootId || skippedReplyNode.safeParse(raw).success)
          continue;
        return { verified: false as const, replies: [] };
      }
      if (row.data.databaseId === rootId || ambiguousIds.has(row.data.databaseId)) continue;
      const previous = replies.get(row.data.databaseId);
      if (
        previous &&
        (previous.replyTo.databaseId !== row.data.replyTo.databaseId || previous.createdAt !== row.data.createdAt)
      ) {
        replies.delete(row.data.databaseId);
        ambiguousIds.add(row.data.databaseId);
      } else if (!previous || previous.updatedAt < row.data.updatedAt) {
        replies.set(row.data.databaseId, row.data);
      }
    }
    const next = node.comments.pageInfo;
    if (!next.hasNextPage || !next.endCursor || seenCursors.has(next.endCursor)) {
      cursor = null;
      break;
    }
    seenCursors.add(next.endCursor);
    cursor = next.endCursor;
  }

  const children = new Map<number, Array<z.infer<typeof replyNode>>>();
  for (const reply of replies.values()) {
    const parent = reply.replyTo.databaseId;
    const siblings = children.get(parent);
    if (siblings) siblings.push(reply);
    else children.set(parent, [reply]);
  }
  const roots = new Set([rootId, ...(continuation?.knownReplyIds || [])]);
  const rootedIds = [...roots];
  const seen = new Set(rootedIds);
  for (let index = 0; index < rootedIds.length; index++) {
    for (const reply of children.get(rootedIds[index]) || []) {
      if (seen.has(reply.databaseId)) continue;
      seen.add(reply.databaseId);
      rootedIds.push(reply.databaseId);
    }
  }
  const rootedReplies = rootedIds.slice(roots.size).map((id) => {
    const reply = replies.get(id)!;
    return {
      id,
      body: reply.body,
      createdAt: reply.createdAt,
      updatedAt: reply.updatedAt,
      parentCommentId: reply.replyTo.databaseId,
      author: { login: reply.author?.login || "", displayName: reply.author?.login || "" },
    };
  });
  return {
    verified: true as const,
    replies: rootedReplies,
    ...(cursor && cursor.length <= 2048 && { nextCursor: cursor }),
  };
}

export async function readGitHubThreadReplies(
  request: (query: string, variables: Record<string, unknown>) => Promise<unknown>,
  pullRequestId: string,
  threadId: string,
  rootId: number,
  revision: GitHubDiffRevision,
  pageBudget: 3 | 6 = 3,
) {
  const { replies } = await readGitHubThreadReplyPages(request, pullRequestId, threadId, rootId, revision, pageBudget);
  return replies;
}

export type GitHubThreadReply = Awaited<ReturnType<typeof readGitHubThreadReplies>>[number];
