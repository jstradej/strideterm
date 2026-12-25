/**
 * GitHub REST API client — raw fetch with ETag caching and audit logging.
 *
 * Mirrors the shape of azure-devops-api.js:
 *   createGitHubApi(fetchImpl, { auditLogger }) → { requestJson, ...endpoint helpers }
 *
 * Auth: Bearer token (PAT).  Works with github.com and GitHub Enterprise Server.
 */

import { createHash, randomUUID } from "node:crypto";
import { GitHubGraphQLMutationError, GitHubHttpError } from "./github-http-error.js";
import { createEtagJsonClient, type EtagJsonAuditEntry } from "./shared/etag-json-client.js";
import { GITHUB_API_VERSION, type Connection, type RequestJsonOptions } from "./github-api-support.js";
import { createGitHubApiPullRequests } from "./github-api-pull-requests.js";
import { createGitHubApiReviewThreads } from "./github-api-review-threads.js";
import { createGitHubApiReviewers } from "./github-api-reviewers.js";
import { createGitHubApiIssues } from "./github-api-issues.js";
import { createGitHubApiActions } from "./github-api-actions.js";
import { createGitHubApiStacks } from "./github-api-stacks.js";

export { GitHubHttpError } from "./github-http-error.js";

/**
 * GraphQL reports a primary (and sometimes a secondary) rate limit as HTTP 200 with a `RATE_LIMITED`
 * error. Raise it as the same cooldown error a 403/429 produces so the session backs off. Other
 * GraphQL errors stay in the body for the caller.
 */
function graphQLRateLimitError(response: Response, data: unknown): GitHubHttpError | undefined {
  const errors = (data as { errors?: unknown } | null)?.errors;
  if (!Array.isArray(errors) || !errors.length) return undefined;
  // An unrelated error on the request that spent the last point is not a rate limit: a mutation may have
  // executed. Without a RATE_LIMITED error, only a request-level failure with no data counts.
  const rateLimited =
    errors.some((error) => (error as { type?: unknown } | null)?.type === "RATE_LIMITED") ||
    (response.headers?.get?.("x-ratelimit-remaining") === "0" &&
      (data as { data?: unknown }).data == null &&
      errors.every((error) => !Array.isArray((error as { path?: unknown } | null)?.path)));
  return rateLimited ? new GitHubHttpError(response, "rate limited", Date.now(), true) : undefined;
}

interface CreatePullRequestOptions {
  title: string;
  body?: string;
  head: string;
  headRepository?: string;
  base: string;
  draft?: boolean;
}

export function createGitHubApi(
  fetchImpl: typeof globalThis.fetch,
  { auditLogger }: { auditLogger?: (entry: EtagJsonAuditEntry) => void } = {},
) {
  const { requestJson: fetchJson, clearCacheScope } = createEtagJsonClient<RequestJsonOptions>(fetchImpl, {
    buildJsonHeaders({ token, headers = {}, accept = "application/vnd.github+json" }) {
      return {
        Accept: accept,
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        ...headers,
      };
    },
    errorPrefix: "GitHub",
    requestIdHeader: "x-github-request-id",
    extractErrorMessage(parsedBody, fallback) {
      const parsed = parsedBody as { message?: string };
      return parsed?.message || fallback;
    },
    treatNoContentAsNull: true,
    redirect: "error",
    createHttpError: (response, message) => new GitHubHttpError(response, message),
    auditLogger,
  });

  const sessions = new Map<
    string,
    {
      fingerprint: string;
      scope: string;
      controller: AbortController;
    }
  >();
  const cooldowns = new Map<string, Map<string, GitHubHttpError>>();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- provider JSON is open-ended, as in the client
  async function requestJson(url: string, options: RequestJsonOptions = {}): Promise<any> {
    const target = new URL(url);
    const category = target.pathname.endsWith("/graphql")
      ? "graphql"
      : target.pathname.endsWith("/search/issues")
        ? "search"
        : "core";
    const budgets = options.cacheScope ? cooldowns.get(options.cacheScope) : undefined;
    const now = Date.now();
    const sharedBlock = budgets?.get("*");
    const resourceBlock = budgets?.get(category);
    if (sharedBlock && sharedBlock.retryAt > now) throw sharedBlock;
    if (resourceBlock && resourceBlock.retryAt > now) throw resourceBlock;
    budgets?.delete("*");
    budgets?.delete(category);

    const headers = {
      ...(target.origin === "https://api.github.com" &&
        category !== "graphql" && { "X-GitHub-Api-Version": GITHUB_API_VERSION }),
      ...options.headers,
    };
    try {
      // Documents are built by the API methods. Only pass their declared operation metadata to the logger.
      const operation =
        category === "graphql" && typeof options.body?.query === "string"
          ? /^\s*(query|mutation)\s+([A-Za-z_][A-Za-z0-9_]{0,127})\s*[({]/.exec(options.body.query)
          : null;
      const auditClassification: RequestJsonOptions["auditClassification"] = operation
        ? { operation: operation[2], category: operation[1] === "query" ? "read" : "write", resourceType: "graphql" }
        : undefined;
      return await fetchJson(url, {
        ...options,
        headers,
        auditClassification,
        auditResponseHasError:
          category === "graphql"
            ? (data) => {
                const errors = (data as { errors?: unknown } | null)?.errors;
                return Array.isArray(errors) && errors.length > 0;
              }
            : undefined,
        successResponseError: category === "graphql" ? graphQLRateLimitError : undefined,
      });
    } catch (error) {
      if (options.cacheScope && error instanceof GitHubHttpError) {
        if (error.cooldown && options.signal && !options.signal.aborted) {
          const bucket = cooldowns.get(options.cacheScope) ?? new Map<string, GitHubHttpError>();
          bucket.set(error.cooldown === "secondary" ? "*" : error.rateLimitResource || category, error);
          cooldowns.set(options.cacheScope, bucket);
        } else if (error.status === 401) {
          clearCacheScope(options.cacheScope);
        }
      }
      throw error;
    }
  }

  function sessionOptions(connection: Connection | undefined, token: string | undefined): RequestJsonOptions {
    if (!connection?.id) return { token };
    const slot = JSON.stringify([connection.profileId ?? "default", connection.id]);
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([buildApiBase(connection), connection.currentUserLogin, token]))
      .digest("hex");
    let session = sessions.get(slot);
    if (!session || session.fingerprint !== fingerprint) {
      if (session) {
        session.controller.abort();
        clearCacheScope(session.scope);
        cooldowns.delete(session.scope);
      }
      session = { fingerprint, scope: randomUUID(), controller: new AbortController() };
      sessions.set(slot, session);
    }
    return { token, cacheScope: session.scope, signal: session.controller.signal };
  }

  function forgetSession(slot: string): void {
    const session = sessions.get(slot);
    if (!session) return;
    session.controller.abort();
    clearCacheScope(session.scope);
    cooldowns.delete(session.scope);
    sessions.delete(slot);
  }

  function forgetConnectionSession(connectionId: string, profileId: string): void {
    forgetSession(JSON.stringify([profileId, connectionId]));
  }

  function forgetInactiveSessions(connections: Connection[]): void {
    const active = new Set(
      connections.map((connection) => JSON.stringify([connection.profileId ?? "default", connection.id])),
    );
    for (const slot of sessions.keys()) {
      if (!active.has(slot)) forgetSession(slot);
    }
  }

  function nextPage(link: string | null, currentUrl: string): string | undefined {
    const tokens = link?.match(/<[^<>]*>|"(?:\\.|[^"\\])*"|[;,=]|[^\s<>"=;,]+/g) ?? [];
    let target: string | undefined;
    let relation: string | undefined;
    for (const [index, token] of tokens.entries()) {
      if (token === ",") {
        target = undefined;
        relation = undefined;
      } else if (token.startsWith("<") && !target) {
        target = token.slice(1, -1);
      } else if (target && relation === undefined && token === ";") {
        const [name, equals, value] = tokens.slice(index + 1, index + 4);
        if (name?.toLowerCase() !== "rel" || equals !== "=" || !value) continue;
        relation = value.startsWith('"') ? value.slice(1, -1) : value;
        if (!relation.toLowerCase().split(/\s+/).includes("next")) continue;
        const url = new URL(target, currentUrl);
        if (url.origin !== new URL(currentUrl).origin || url.username || url.password) {
          throw new Error("GitHub pagination target has a different origin or contains credentials.");
        }
        return url.href;
      }
    }
    return undefined;
  }

  async function paginate(
    buildPageUrl: (page: number) => string,
    token: string | undefined,
    perPage: number,
    connection?: Connection,
    selectItems: (response: unknown) => unknown = (response) => response,
    onPartial?: () => void,
    {
      signal,
      verifyNext,
      pageBudget,
      stopAfterPage,
    }: {
      signal?: AbortSignal;
      verifyNext?: (next: string, expected: string) => string;
      pageBudget?: { startPage?: number; pages: number; onExhausted: () => void };
      stopAfterPage?: (_items: unknown[]) => boolean;
    } = {},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON array
  ): Promise<any[]> {
    const results: unknown[] = [];
    const visited = new Set<string>();
    const session = sessionOptions(connection, token);
    const options = {
      ...session,
      signal: signal && session.signal ? AbortSignal.any([signal, session.signal]) : signal || session.signal,
    };
    const startPage = pageBudget?.startPage ?? 1;
    const firstUrl = buildPageUrl(startPage);
    let url = firstUrl;
    const pageLimit = Math.min(100, startPage + (pageBudget?.pages ?? 100) - 1);
    try {
      for (let page = startPage; page <= pageLimit; page++) {
        if (visited.has(url)) throw new Error("GitHub pagination repeated a page.");
        visited.add(url);
        let link: string | null = null;
        const response = await requestJson(url, {
          ...options,
          onLink: (value) => {
            link = value;
          },
        });
        const batch = selectItems(response);
        if (!Array.isArray(batch)) throw new Error("GitHub returned an invalid list response.");
        results.push(...batch);
        if (stopAfterPage?.(batch)) return results;
        let next = nextPage(link, url);
        if (next && verifyNext) next = verifyNext(next, buildPageUrl(page + 1));
        if (!next && (link || batch.length < perPage)) return results;
        if (page < pageLimit) url = next ?? buildPageUrl(page + 1);
      }
      if (pageBudget) {
        pageBudget.onExhausted();
        return results;
      }
      throw new Error("GitHub pagination exceeded the request limit.");
    } catch (error) {
      if (!onPartial || options.signal?.aborted || (error instanceof GitHubHttpError && error.status === 401))
        throw error;
      onPartial();
      return results;
    }
  }

  // ---------------------------------------------------------------------------
  // URL builders
  // ---------------------------------------------------------------------------

  function buildApiBase(connection: Connection): string {
    return (connection.apiBaseUrl as string) || "https://api.github.com";
  }

  // User
  function buildGetUserUrl(connection: Connection): string {
    return `${buildApiBase(connection)}/user`;
  }

  // Search
  function buildSearchIssuesUrl(connection: Connection, query: string, perPage = 100): string {
    return `${buildApiBase(connection)}/search/issues?q=${encodeURIComponent(query)}&per_page=${perPage}&sort=updated&order=desc`;
  }

  // Pulls
  function buildPullRequestUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}`;
  }

  function buildPullRequestFilesUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
    perPage = 100,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/files?per_page=${perPage}`;
  }

  // Reviews
  function buildPullRequestReviewsUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/reviews`;
  }

  function buildSubmitReviewUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/reviews`;
  }

  // Review comments (line-level)
  function buildReviewCommentsUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
    perPage = 100,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/comments?per_page=${perPage}&sort=created&direction=asc`;
  }

  function buildCreateReviewCommentUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/comments`;
  }

  function buildCreateReviewCommentReplyUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
    commentId: number | string,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/comments/${encodeURIComponent(String(commentId))}/replies`;
  }

  // Issue comments (general conversation)
  function buildIssueCommentsUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
    perPage = 100,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${pullNumber}/comments?per_page=${perPage}`;
  }

  function buildCreateIssueCommentUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${pullNumber}/comments`;
  }

  // Check runs
  function buildCheckRunsUrl(connection: Connection, owner: string, repo: string, ref: string, perPage = 100): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${ref}/check-runs?per_page=${perPage}`;
  }

  // Combined status
  function buildCombinedStatusUrl(connection: Connection, owner: string, repo: string, ref: string): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${ref}/status`;
  }

  function buildGraphqlUrl(connection: Connection): string {
    const apiBase = buildApiBase(connection).replace(/\/$/, "");
    return apiBase.endsWith("/api/v3")
      ? `${apiBase.slice(0, -"/api/v3".length)}/api/graphql`
      : `${apiBase.replace(/\/api$/, "")}/graphql`;
  }

  // Review requests
  function buildRequestedReviewersUrl(
    connection: Connection,
    owner: string,
    repo: string,
    pullNumber: number | string,
  ): string {
    return `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/requested_reviewers`;
  }

  // ---------------------------------------------------------------------------
  // High-level API methods
  // ---------------------------------------------------------------------------

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function getAuthenticatedUser(connection: Connection, token: string): Promise<any> {
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(6_000);
    const signal = session.signal ? AbortSignal.any([session.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const result = await requestJson(buildGetUserUrl(connection), {
      ...session,
      cacheScope: randomUUID(),
      signal,
    });
    signal.throwIfAborted();
    return result;
  }

  async function getPullRequestActionDetails(
    connection: Connection,
    token: string,
    nodeId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    const url = buildGraphqlUrl(connection);
    const viewerDefault = url === "https://api.github.com/graphql" ? "viewerDefaultMergeMethod" : "";
    const result = await graphQLReader(
      connection,
      token,
      signal,
    )(
      `query PullRequestActionDetails($id: ID!) {
            node(id: $id) {
              ... on PullRequest {
                id
                headRefOid
                baseRefOid
                autoMergeRequest { enabledAt mergeMethod }
                viewerDidAuthor
                viewerCanClose
                viewerCanReopen
                viewerCanUpdate
                viewerCanEnableAutoMerge
                viewerCanDisableAutoMerge
                reviewDecision
                mergeStateStatus
                repository { nameWithOwner isInOrganization viewerPermission mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed ${viewerDefault} }
              }
            }
          }`,
      { id: nodeId },
    );
    if (Array.isArray(result?.errors) && result.errors.length) {
      throw new Error(
        result.errors.map((error: { message?: string }) => error?.message || "GraphQL request failed").join("; "),
      );
    }
    return (result?.data?.node as Record<string, unknown> | null) || null;
  }

  async function updatePullRequestState(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    state: "open" | "closed",
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return requestPullRequestWrite(
      connection,
      token,
      buildPullRequestUrl(connection, owner, repo, pullNumber),
      {
        method: "PATCH",
        body: { state },
      },
      signal,
    );
  }

  async function mergePullRequest(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    sha: string,
    mergeMethod: "merge" | "squash" | "rebase" = "merge",
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return requestPullRequestWrite(
      connection,
      token,
      `${buildPullRequestUrl(connection, owner, repo, pullNumber)}/merge`,
      {
        method: "PUT",
        body: { sha, merge_method: mergeMethod },
      },
      signal,
    );
  }

  async function enqueuePullRequest(
    connection: Connection,
    token: string,
    target: { nodeId: string; headSha: string; baseSha: string; baseBranch: string },
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (buildGraphqlUrl(connection) !== "https://api.github.com/graphql") {
      throw new Error("Merge queue enrollment is available for GitHub Cloud connections.");
    }
    const query = `mutation EnqueueReviewedPullRequest($input: EnqueuePullRequestInput!) {
        enqueuePullRequest(input: $input) {
          mergeQueueEntry { id pullRequest { id headRefOid baseRefOid baseRefName state } }
        }
      }`;
    const response = await requestPullRequestMutation(
      connection,
      token,
      query,
      {
        input: { pullRequestId: target.nodeId, expectedHeadOid: target.headSha },
      },
      signal,
    );
    if (Array.isArray(response?.errors) && response.errors.length) {
      if (hasPartialMutationResult(response.data, response.errors)) return false;
      throw new GitHubGraphQLMutationError(
        "GitHub rejected or could not confirm the enqueue request. Check the pull request on GitHub.",
      );
    }
    const entry = response?.data?.enqueuePullRequest?.mergeQueueEntry;
    return (
      typeof entry?.id === "string" &&
      entry.id.length > 0 &&
      entry.pullRequest?.id === target.nodeId &&
      entry.pullRequest.headRefOid === target.headSha &&
      entry.pullRequest.baseRefOid === target.baseSha &&
      entry.pullRequest.baseRefName === target.baseBranch &&
      entry.pullRequest.state === "OPEN"
    );
  }

  async function setPullRequestDraft(
    connection: Connection,
    token: string,
    nodeId: string,
    draft: boolean,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    const mutation = draft
      ? "mutation ConvertPullRequestToDraft($input: ConvertPullRequestToDraftInput!) { convertPullRequestToDraft(input: $input) { pullRequest { id isDraft } } }"
      : "mutation MarkPullRequestReadyForReview($input: MarkPullRequestReadyForReviewInput!) { markPullRequestReadyForReview(input: $input) { pullRequest { id isDraft } } }";
    return runPullRequestMutation(connection, token, mutation, { input: { pullRequestId: nodeId } }, signal);
  }

  async function setPullRequestAutoMerge(
    connection: Connection,
    token: string,
    nodeId: string,
    enabled: boolean,
    mergeMethod: "merge" | "squash" | "rebase" = "merge",
    expectedHeadOid?: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    const mutation = enabled
      ? "mutation EnablePullRequestAutoMerge($input: EnablePullRequestAutoMergeInput!) { enablePullRequestAutoMerge(input: $input) { pullRequest { id autoMergeRequest { enabledAt } } } }"
      : "mutation DisablePullRequestAutoMerge($input: DisablePullRequestAutoMergeInput!) { disablePullRequestAutoMerge(input: $input) { pullRequest { id autoMergeRequest { enabledAt } } } }";
    return runPullRequestMutation(
      connection,
      token,
      mutation,
      {
        input: enabled
          ? { pullRequestId: nodeId, mergeMethod: mergeMethod.toUpperCase(), expectedHeadOid }
          : { pullRequestId: nodeId },
      },
      signal,
    );
  }
  const {
    searchPullRequests,
    searchPullRequestPage,
    listOpenPullRequestsForBranches,
    getRepositoryForFork,
    getRepository,
    getPullRequestTemplate,
    listPullRequestTemplates,
    getPullRequest,
    addPullRequestEntries,
    getReviewHistory,
    listPullRequestFiles,
    listReviews,
    listReviewComments,
    listIssueComments,
    listCheckRuns,
    getCombinedStatus,
    getFollowedCheckInputs,
    graphQLReader,
    getAsyncMergeRequestResult,
    getPullRequestMergeQueueState,
    getFollowedMergeQueueEntry,
    attachProject,
    resolvedProjects,
    listBranches,
  } = createGitHubApiPullRequests({
    requestJson,
    sessionOptions,
    nextPage,
    paginate,
    buildApiBase,
    buildSearchIssuesUrl,
    buildPullRequestUrl,
    buildPullRequestFilesUrl,
    buildPullRequestReviewsUrl,
    buildReviewCommentsUrl,
    buildIssueCommentsUrl,
    buildCheckRunsUrl,
    buildCombinedStatusUrl,
    buildGraphqlUrl,
  });
  const {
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
  } = createGitHubApiReviewThreads({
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
    writeRequestOptions: (...args) => writeRequestOptions(...args),
  });
  const {
    listRequestedReviewers,
    getPullRequestReviewerPermission,
    getPullRequestTeamReviewerPermission,
    hasPreviousTeamReviewRequest,
    requestPullRequestReviewer,
    writeRequestOptions,
    readPullRequestWriteReceipt,
  } = createGitHubApiReviewers({
    requestJson,
    sessionOptions,
    nextPage,
    buildApiBase,
    buildRequestedReviewersUrl,
    graphQLReader,
    requestPullRequestWrite,
  });
  const {
    getProjectBoard,
    verifyProjectDraftCard,
    setProjectCardField,
    getReviewThreadReplies,
    searchIssues,
    readIssueActivityMarkers,
    listRepositoryIssueEvents,
    listRepositoryIssueComments,
    listRepositoryIssuesSince,
    getRepositoryIssueMetadata,
    updateIssue,
    setIssueStatus,
    fetchIssueAttachment,
    createIssue,
    listIssueFilterOptions,
  } = createGitHubApiIssues({
    requestJson,
    sessionOptions,
    paginate,
    buildApiBase,
    buildGraphqlUrl,
    graphQLReader,
    resolvedProjects,
    getIssueViewerPermissions,
    fetchImpl,
  });
  const { getActionsCatalog, prepareActionsCommand, getActionsJobLog, getCheckDetail, rerunCheckSuite } =
    createGitHubApiActions({
      requestJson,
      sessionOptions,
      buildApiBase,
      requestPullRequestWrite,
      fetchImpl,
      auditLogger,
    });
  const { getStackMembership, previewPullRequestStackBase, registerPullRequestInStack, getPullRequestStack } =
    createGitHubApiStacks({
      requestJson,
      sessionOptions,
      nextPage,
      buildApiBase,
      getPullRequest,
      requestPullRequestWrite,
      stackRequestOptions,
    });

  return {
    forgetInactiveSessions,
    forgetConnectionSession,
    requestJson,
    paginate,
    // URL builders are module-internal — every consumer goes through the
    // high-level methods below; none of the builders have external callers.
    // High-level methods
    getAuthenticatedUser,
    searchPullRequests,
    searchPullRequestPage,
    searchIssues,
    readIssueActivityMarkers,
    listRepositoryIssueEvents,
    listRepositoryIssueComments,
    listRepositoryIssuesSince,
    getRepositoryIssueMetadata,
    updateIssue,
    setIssueStatus,
    createIssue,
    fetchIssueAttachment,
    getReviewThreadMetadata,
    getReviewThreadReplies,
    getReviewThreadReplyPages,
    getViewedFiles,
    setFileViewed,
    setReviewThreadResolved,
    getPullRequestActivity,
    attachProject,
    setProjectCardField,
    getProjectBoard,
    verifyProjectDraftCard,
    getPullRequest,
    addPullRequestEntries,
    listOpenPullRequestsForBranches,
    getRepositoryForFork,
    getRepository,
    getPullRequestTemplate,
    listPullRequestTemplates,
    listPullRequestFiles,
    getReviewHistory,
    listReviews,
    listReviewComments,
    listIssueComments,
    listCheckRuns,
    getCombinedStatus,
    getFollowedCheckInputs,
    getFollowedMergeQueueEntry,
    getPullRequestMergeQueueState,
    getAsyncMergeRequestResult,
    rerunCheckSuite,
    getActionsCatalog,
    getActionsJobLog,
    prepareActionsCommand,
    getCheckDetail,
    listRequestedReviewers,
    getPullRequestReviewerPermission,
    getPullRequestTeamReviewerPermission,
    hasPreviousTeamReviewRequest,
    requestPullRequestReviewer,
    readPullRequestWriteReceipt,
    createIssueComment,
    createReviewComment,
    verifyReviewCommentReplyTarget,
    setPullRequestCommentReaction,
    createReviewCommentReply,
    submitReview,
    updatePullRequestState,
    mergePullRequest,
    enqueuePullRequest,
    setPullRequestDraft,
    setPullRequestAutoMerge,
    getPullRequestActionDetails,
    getStackMembership,
    getPullRequestStack,
    previewPullRequestStackBase,
    registerPullRequestInStack,
    listUserRepos,
    listIssueFilterOptions,
    listBranches,
    createPullRequest: async (
      connection: Connection,
      token: string,
      owner: string,
      repo: string,
      { title, body = "", head, headRepository, base, draft = false }: CreatePullRequestOptions,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON
    ): Promise<any> => {
      const session = sessionOptions(connection, token);
      const timeout = AbortSignal.timeout(20_000);
      const signal = session.signal ? AbortSignal.any([session.signal, timeout]) : timeout;
      const result = await requestJson(
        `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
        {
          ...session,
          signal,
          method: "POST",
          body: { title, body: body || undefined, head, head_repo: headRepository, base, draft },
        },
      );
      signal.throwIfAborted();
      return result;
    },
  };
}
