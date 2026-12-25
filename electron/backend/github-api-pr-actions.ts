import { GitHubGraphQLMutationError } from "./github-http-error.js";
import type { createGitHubApiPullRequests } from "./github-api-pull-requests.js";
import type { createGitHubApiReviewThreads } from "./github-api-review-threads.js";
import { type Connection } from "./github-api-support.js";

export interface GitHubApiPrActionsCtx {
  buildPullRequestUrl(connection: Connection, owner: string, repo: string, pullNumber: number | string): string;
  buildGraphqlUrl(connection: Connection): string;
  graphQLReader: ReturnType<typeof createGitHubApiPullRequests>["graphQLReader"];
  requestPullRequestMutation: ReturnType<typeof createGitHubApiReviewThreads>["requestPullRequestMutation"];
  requestPullRequestWrite: ReturnType<typeof createGitHubApiReviewThreads>["requestPullRequestWrite"];
  hasPartialMutationResult: ReturnType<typeof createGitHubApiReviewThreads>["hasPartialMutationResult"];
  runPullRequestMutation: ReturnType<typeof createGitHubApiReviewThreads>["runPullRequestMutation"];
}

export function createGitHubApiPrActions(ctx: GitHubApiPrActionsCtx) {
  const {
    buildPullRequestUrl,
    buildGraphqlUrl,
    graphQLReader,
    requestPullRequestMutation,
    requestPullRequestWrite,
    hasPartialMutationResult,
    runPullRequestMutation,
  } = ctx;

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

  return {
    getPullRequestActionDetails,
    updatePullRequestState,
    mergePullRequest,
    enqueuePullRequest,
    setPullRequestDraft,
    setPullRequestAutoMerge,
  };
}
