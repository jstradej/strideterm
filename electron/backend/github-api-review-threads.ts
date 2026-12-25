import type { GitHubReactionRequest } from "../shared/github-reaction.js";
import { GitHubGraphQLMutationError, GitHubHttpError } from "./github-http-error.js";
import { readGitHubReviewThreads, readGitHubThreadReplyPages } from "./github-review-threads.js";
import type { GitHubDiffRevision } from "./github-review-anchor.js";
import { readGitHubViewedFiles } from "./github-viewed-files.js";
import { readGitHubIssueActivity, readGitHubIssuePermissions } from "./github-issues.js";
import type { createGitHubApiPullRequests } from "./github-api-pull-requests.js";
import {
  type Connection,
  type RequestJsonOptions,
  type ListUserReposOptions,
  type SubmitReviewOptions,
  type CreateReviewCommentOptions,
  reviewCommentBody,
} from "./github-api-support.js";

export interface GitHubApiReviewThreadsCtx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- provider JSON is open-ended
  requestJson(url: string, options?: RequestJsonOptions): Promise<any>;
  sessionOptions(connection: Connection | undefined, token: string | undefined): RequestJsonOptions;
  nextPage(link: string | null, currentUrl: string): string | undefined;
  paginate(
    buildPageUrl: (page: number) => string,
    token: string | undefined,
    perPage: number,
    connection?: Connection,
    selectItems?: (response: unknown) => unknown,
    onPartial?: () => void,
    options?: {
      signal?: AbortSignal;
      verifyNext?: (next: string, expected: string) => string;
      pageBudget?: { startPage?: number; pages: number; onExhausted: () => void };
      stopAfterPage?: (_items: unknown[]) => boolean;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- provider JSON is open-ended
  ): Promise<any[]>;
  buildApiBase(connection: Connection): string;
  buildPullRequestUrl(connection: Connection, owner: string, repo: string, pullNumber: number | string): string;
  buildSubmitReviewUrl(connection: Connection, owner: string, repo: string, pullNumber: number | string): string;
  buildCreateReviewCommentUrl(connection: Connection, owner: string, repo: string, pullNumber: number | string): string;
  buildCreateReviewCommentReplyUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
    commentId: number | string,
  ): string;
  buildCreateIssueCommentUrl(connection: Connection, owner: string, repo: string, pullNumber: number | string): string;
  buildGraphqlUrl(connection: Connection): string;
  graphQLReader: ReturnType<typeof createGitHubApiPullRequests>["graphQLReader"];
  writeRequestOptions(connection: Connection, token: string, signal?: AbortSignal): RequestJsonOptions;
}

export function createGitHubApiReviewThreads(ctx: GitHubApiReviewThreadsCtx) {
  const {
    requestJson,
    sessionOptions,
    nextPage,
    paginate,
    buildApiBase,
    buildPullRequestUrl,
    buildSubmitReviewUrl,
    buildCreateReviewCommentUrl,
    buildCreateReviewCommentReplyUrl,
    buildCreateIssueCommentUrl,
    buildGraphqlUrl,
    graphQLReader,
    writeRequestOptions,
  } = ctx;

  async function getReviewThreadReplyPages(
    connection: Connection,
    token: string,
    pullRequestId: string,
    threadId: string,
    rootId: number,
    revision: GitHubDiffRevision,
    continuation?: { cursor: string; knownReplyIds: number[] },
    signal?: AbortSignal,
  ) {
    const result = await readGitHubThreadReplyPages(
      graphQLReader(connection, token, signal),
      pullRequestId,
      threadId,
      rootId,
      revision,
      6,
      continuation,
    );
    if (!result.verified)
      throw new Error("GitHub could not verify this review thread. Refresh the pull request and try again.");
    return { replies: result.replies, ...(result.nextCursor && { nextCursor: result.nextCursor }) };
  }

  function getReviewThreadMetadata(
    connection: Connection,
    token: string,
    nodeId: string,
    revision: GitHubDiffRevision,
    signal?: AbortSignal,
    verifyForWrite = false,
  ) {
    return readGitHubReviewThreads(graphQLReader(connection, token, signal), nodeId, revision, verifyForWrite);
  }

  function getViewedFiles(
    connection: Connection,
    token: string,
    nodeId: string,
    revision: { headSha: string; baseSha: string },
    signal?: AbortSignal,
    verifyForWrite = false,
  ) {
    return readGitHubViewedFiles(graphQLReader(connection, token, signal), nodeId, revision, verifyForWrite);
  }

  async function setFileViewed(
    connection: Connection,
    token: string,
    pullRequestId: string,
    path: string,
    viewed: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const field = viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
    const query = `mutation SetFileViewed($id: ID!, $path: String!) {
      ${field}(input: {pullRequestId: $id, path: $path}) { pullRequest { id } }
    }`;
    const data = await requestPullRequestMutation(connection, token, query, { id: pullRequestId, path }, signal);
    if (data?.errors?.length || data?.data?.[field]?.pullRequest?.id !== pullRequestId) {
      throw new Error("GitHub did not confirm the requested file viewed state.");
    }
  }

  async function setReviewThreadResolved(
    connection: Connection,
    token: string,
    threadId: string,
    resolved: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const field = resolved ? "resolveReviewThread" : "unresolveReviewThread";
    const query = `mutation SetReviewThreadResolved($id: ID!) {
      ${field}(input: {threadId: $id}) { thread { id isResolved } }
    }`;
    const result = await requestPullRequestMutation(connection, token, query, { id: threadId }, signal);
    const data = result as {
      errors?: unknown[];
      data?: Record<string, { thread?: { id?: string; isResolved?: boolean } }>;
    } | null;
    const thread = data?.data?.[field]?.thread;
    if (data?.errors?.length || thread?.id !== threadId || thread.isResolved !== resolved) {
      throw new Error("GitHub did not confirm the requested review thread status.");
    }
  }

  async function getPullRequestActivity(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number,
    startPage = 1,
    requestSignal?: AbortSignal,
  ) {
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(6000);
    const signals = [session.signal, requestSignal, timeout].filter((value): value is AbortSignal => Boolean(value));
    const signal = AbortSignal.any(signals);
    const apiBase = buildApiBase(connection).replace(/\/+$/, "");
    return readGitHubIssueActivity(
      (path) => requestJson(`${apiBase}${path}`, { ...session, signal }),
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${pullNumber}`,
      URL.parse(String(connection.hostUrl || "https://github.com"))?.origin,
      startPage,
    );
  }

  async function getIssueViewerPermissions(
    connection: Connection,
    session: RequestJsonOptions,
    signal: AbortSignal,
    nodeId: string,
    issueUrl: string,
  ) {
    const permissionSignal = AbortSignal.any([signal, AbortSignal.timeout(4_000)]);
    try {
      return await readGitHubIssuePermissions(
        (query, variables) =>
          requestJson(buildGraphqlUrl(connection), {
            ...session,
            signal: permissionSignal,
            method: "POST",
            body: { query, variables },
          }),
        nodeId,
        issueUrl,
      );
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof GitHubHttpError && error.status === 401) throw error;
      return undefined;
    }
  }

  async function createIssueComment(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    body: string,
    signal?: AbortSignal,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON
  ): Promise<any> {
    return requestPullRequestWrite(
      connection,
      token,
      buildCreateIssueCommentUrl(connection, owner, repo, pullNumber),
      { method: "POST", body: { body } },
      signal,
    );
  }

  async function createReviewComment(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    { commitId, ...comment }: CreateReviewCommentOptions,
    signal?: AbortSignal,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON
  ): Promise<any> {
    return requestPullRequestWrite(
      connection,
      token,
      buildCreateReviewCommentUrl(connection, owner, repo, pullNumber),
      {
        method: "POST",
        body: { commit_id: commitId, ...reviewCommentBody(comment) },
      },
      signal,
    );
  }

  async function verifyReviewCommentReplyTarget(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number,
    commentId: number | string,
    signal?: AbortSignal,
    expectedPath?: string,
  ): Promise<void> {
    const invalidTarget = "The GitHub review thread could not be verified on this pull request.";
    if (!/^[1-9][0-9]*$/.test(String(commentId)) || !Number.isSafeInteger(Number(commentId))) {
      throw new Error(invalidTarget);
    }
    const pullUrl = buildPullRequestUrl(connection, owner, repo, pullNumber);
    const commentUrl = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/comments/${commentId}`;
    const session = sessionOptions(connection, token);
    const comment: { id?: number; pull_request_url?: string; in_reply_to_id?: number; path?: string } | null =
      await requestJson(commentUrl, {
        ...session,
        signal: signal && session.signal ? AbortSignal.any([signal, session.signal]) : signal || session.signal,
      });
    if (
      String(comment?.id) !== String(commentId) ||
      typeof comment?.pull_request_url !== "string" ||
      comment.pull_request_url.toLowerCase() !== pullUrl.toLowerCase() ||
      (expectedPath !== undefined && comment.path !== expectedPath) ||
      comment.in_reply_to_id != null
    ) {
      throw new Error(invalidTarget);
    }
  }

  async function setPullRequestCommentReaction(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number,
    accountId: string,
    { commentId, commentKind, reaction, present }: Omit<GitHubReactionRequest, "prKey">,
    assertConnectionCurrent: () => void,
    deadline?: AbortSignal,
  ): Promise<void> {
    if (!Number.isSafeInteger(commentId) || commentId < 1) throw new Error("Invalid GitHub comment ID.");
    const root = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const review = commentKind === "github-review-comment";
    const commentUrl = `${root}/${review ? "pulls" : "issues"}/comments/${commentId}`;
    const expectedTarget = `${root}/${review ? "pulls" : "issues"}/${pullNumber}`;
    const options = writeRequestOptions(connection, token, deadline);
    options.signal?.throwIfAborted();
    const comment = await requestJson(commentUrl, options);
    options.signal?.throwIfAborted();
    const target = review ? comment?.pull_request_url : comment?.issue_url;
    if (
      comment?.id !== commentId ||
      typeof target !== "string" ||
      target.toLowerCase() !== expectedTarget.toLowerCase()
    ) {
      throw new Error("GitHub could not verify this comment on the selected pull request.");
    }
    const url = `${commentUrl}/reactions`;
    const readReaction = async (readOptions: RequestJsonOptions): Promise<number | undefined> => {
      let hasMore = false;
      const rows = await requestJson(`${url}?content=${encodeURIComponent(reaction)}&per_page=100`, {
        ...readOptions,
        onLink: (link) => {
          hasMore = nextPage(link, url) !== undefined;
        },
      });
      readOptions.signal?.throwIfAborted();
      if (!Array.isArray(rows)) throw new Error("GitHub did not return a valid reaction list.");
      const matches = rows.filter((entry) => entry?.content === reaction && String(entry?.user?.id) === accountId);
      if (!matches.length && !hasMore && rows.length < 100) return undefined;
      const id = matches[0]?.id;
      if (
        matches.length !== 1 ||
        typeof id !== "number" ||
        !Number.isSafeInteger(id) ||
        id < 1 ||
        rows.some((entry) => entry !== matches[0] && String(entry?.id) === String(id))
      ) {
        throw new Error("GitHub could not verify your reaction on this comment.");
      }
      return id;
    };
    const previousId = present ? undefined : await readReaction(options);
    assertConnectionCurrent();
    if (!present && previousId === undefined) return;
    options.signal?.throwIfAborted();
    let submissionError: unknown;
    let confirmed = false;
    try {
      if (present) {
        const receipt = await requestJson(url, { ...options, method: "POST", body: { content: reaction } });
        confirmed =
          Number.isSafeInteger(receipt?.id) &&
          receipt.id > 0 &&
          receipt.content === reaction &&
          String(receipt.user?.id) === accountId;
      } else {
        await requestJson(`${url}/${previousId}`, { ...options, method: "DELETE" });
      }
      options.signal?.throwIfAborted();
    } catch (error) {
      if (
        error instanceof GitHubHttpError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408 &&
        (present || error.status !== 404)
      ) {
        throw error;
      }
      confirmed = false;
      submissionError = error;
    }
    assertConnectionCurrent();
    if (confirmed) return;
    const id = await readReaction(writeRequestOptions(connection, token));
    assertConnectionCurrent();
    if ((id !== undefined) !== present) {
      throw new Error("GitHub did not confirm the requested reaction. Refresh the pull request to check its status.", {
        cause: submissionError,
      });
    }
  }

  async function createReviewCommentReply(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    commentId: number | string,
    body: string,
    signal?: AbortSignal,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON
  ): Promise<any> {
    return requestPullRequestWrite(
      connection,
      token,
      buildCreateReviewCommentReplyUrl(connection, owner, repo, pullNumber, commentId),
      {
        method: "POST",
        body: { body },
      },
      signal,
    );
  }

  async function listUserRepos(
    connection: Connection,
    token: string,
    { perPage = 100, sort = "pushed" }: ListUserReposOptions = {},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON array
  ): Promise<any[]> {
    return paginate(
      (page) => `${buildApiBase(connection)}/user/repos?per_page=${perPage}&sort=${sort}&direction=desc&page=${page}`,
      token,
      perPage,
      connection,
    );
  }

  async function submitReview(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    { event, body = "", commitId, comments }: SubmitReviewOptions,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON
  ): Promise<any> {
    if (
      comments &&
      (!comments.length ||
        !commitId?.trim() ||
        (event !== "COMMENT" && event !== "APPROVE" && event !== "REQUEST_CHANGES"))
    ) {
      throw new Error("A review with inline comments requires a commit and an explicit review decision.");
    }
    return requestPullRequestWrite(connection, token, buildSubmitReviewUrl(connection, owner, repo, pullNumber), {
      method: "POST",
      body: {
        event,
        body: body || undefined,
        commit_id: commitId || undefined,
        comments: comments?.map(reviewCommentBody),
      },
    });
  }

  async function requestPullRequestMutation(
    connection: Connection,
    token: string,
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    return requestPullRequestWrite(
      connection,
      token,
      buildGraphqlUrl(connection),
      {
        method: "POST",
        body: { query, variables },
      },
      signal,
    );
  }

  async function requestPullRequestWrite(
    connection: Connection,
    token: string,
    url: string,
    request: Pick<RequestJsonOptions, "method" | "body" | "headers">,
    signal?: AbortSignal,
  ) {
    const options = writeRequestOptions(connection, token, signal);
    options.signal?.throwIfAborted();
    const result = await requestJson(url, { ...options, ...request });
    options.signal?.throwIfAborted();
    return result;
  }

  function hasPartialMutationResult(data: unknown, errors: Array<{ path?: unknown }>): boolean {
    // A nested field error can null out a mutation payload after the write has executed.
    return (
      (data !== null && typeof data === "object" && Object.values(data).some((value) => value != null)) ||
      errors.some((error) => Array.isArray(error?.path) && error.path.length > 1)
    );
  }

  async function runPullRequestMutation(
    connection: Connection,
    token: string,
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    const result = await requestPullRequestMutation(connection, token, query, variables, signal);
    if (Array.isArray(result?.errors) && result.errors.length) {
      if (hasPartialMutationResult(result.data, result.errors)) return null;
      throw new GitHubGraphQLMutationError(
        result.errors.map((error: { message?: string }) => error?.message || "GraphQL request failed").join("; "),
      );
    }
    return (result?.data as Record<string, unknown> | null) || null;
  }

  function stackRequestOptions(connection: Connection, token: string, signal?: AbortSignal) {
    const session = sessionOptions(connection, token);
    return {
      ...session,
      signal: signal && session.signal ? AbortSignal.any([signal, session.signal]) : signal || session.signal,
      ...(new URL(buildApiBase(connection)).origin === "https://api.github.com" && {
        headers: { "X-GitHub-Api-Version": "2026-03-10" },
      }),
    };
  }

  return {
    getReviewThreadReplyPages,
    getReviewThreadMetadata,
    getViewedFiles,
    setFileViewed,
    setReviewThreadResolved,
    getPullRequestActivity,
    getIssueViewerPermissions,
    createIssueComment,
    createReviewComment,
    verifyReviewCommentReplyTarget,
    setPullRequestCommentReaction,
    createReviewCommentReply,
    listUserRepos,
    submitReview,
    requestPullRequestMutation,
    requestPullRequestWrite,
    hasPartialMutationResult,
    runPullRequestMutation,
    stackRequestOptions,
  };
}
