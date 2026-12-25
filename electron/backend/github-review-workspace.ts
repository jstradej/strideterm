import type { GitHubManager } from "./github-manager.js";
import path from "node:path";
import { assertPrKeyBelongsToProvider } from "./shared/provider-utils.js";
import { createGitHubApi } from "./github-api.js";
import { gitHubBaseRepositoryId } from "./github-review-anchor.js";
import { carryOverSourceBaseline } from "../shared/review-source-identity.js";
import type { ReviewInfo } from "../shared/types/state.js";
import { findWorkspaceForPullRequest } from "./github-pr-summary.js";
import {
  clone,
  sanitizePathSegment,
  normalizeReviewRoot,
  stripRefsPrefix,
  shortPathKey,
  formatReviewWorkspaceError,
  buildRepositoryRemoteUrl,
  sameGitHubPullRequestKey,
  matchesPinnedPullRequest,
  matchesPinnedGitHubRepositories,
} from "./github-utils.js";
import {
  matchesGitHubSourceRepository,
  type EnsureCacheRepoOptions,
  type PrepareManagedReviewCheckoutOptions,
  type OpenReviewWorkspaceOptions,
  matchesGitHubPullRequest,
  hasGitHubMergeEvidence,
} from "./github-manager-support.js";

// ---------------------------------------------------------------------------
// Managed checkout (cache repo + worktree)
// ---------------------------------------------------------------------------

export async function ensureCacheRepo(
  this: GitHubManager,
  { connection, token, owner, repo, remoteUrl, reviewRoot }: EnsureCacheRepoOptions,
): Promise<string> {
  return this.ensureCacheRepoAt({
    connectionId: connection.id,
    repoIdentifier: `${owner}/${repo}`,
    repoLabel: `${owner}/${repo}`,
    remoteUrl,
    reviewRoot: normalizeReviewRoot(reviewRoot),
    token,
  });
}

export async function prepareManagedReviewCheckout(
  this: GitHubManager,
  { summary, connection, token, reviewRoot, isolatedId }: PrepareManagedReviewCheckoutOptions,
): Promise<{
  mode: string;
  rootPath: string;
  cacheRepoPath: string;
  sourceBranch: string;
  targetBranch: string;
}> {
  try {
    const repository = summary.repository as Record<string, unknown>;
    const pullRequest = summary.pullRequest as Record<string, unknown>;
    const owner = repository.owner as string;
    const repo = repository.name as string;
    const remoteUrl = (repository.remoteUrl as string) || buildRepositoryRemoteUrl(connection.hostUrl, owner, repo);
    if (!remoteUrl) throw new Error("Pull request repository clone URL is missing.");

    const sourceBranch = stripRefsPrefix(pullRequest.sourceRefName as string);
    if (!sourceBranch) throw new Error("Pull request source branch is missing.");
    const targetBranch = stripRefsPrefix(pullRequest.targetRefName as string);
    if (!targetBranch) throw new Error("Pull request target branch is missing.");

    // A fork PR's branch lives in another repository; the base repository's
    // same-named branch (often `main`) is unrelated code. GitHub mirrors the
    // PR head as refs/pull/<n>/head in the base repository, so fetch that into
    // a private ref — not refs/remotes/origin/*, which would collide with the
    // target branch and give the local branch an upstream in the base repo —
    // and refuse unless it is exactly the PR head the summary showed. Unless
    // GitHub positively reported the same repository, treat it as a fork: a
    // deleted fork has no head repository at all.
    const crossRepository =
      (summary.sourceRepository as { sameAsTarget?: unknown } | null | undefined)?.sameAsTarget !== true;
    const pullNumber = Number(pullRequest.number);
    const headSha = String(pullRequest.headSha || pullRequest.sourceCommitId || "");
    if (crossRepository && (!Number.isSafeInteger(pullNumber) || pullNumber <= 0)) {
      throw new Error("Pull request number is missing.");
    }
    if (crossRepository && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(headSha)) {
      throw new Error("The fork pull request's head commit is unknown. Refresh the pull request and try again.");
    }
    const forkHeadRef = `refs/strideterm/pull/${pullNumber}/head`;

    const cacheRepoPath = await this.ensureCacheRepo({ connection, token, owner, repo, remoteUrl, reviewRoot });
    const worktreePath = path.join(
      normalizeReviewRoot(reviewRoot),
      "reviews",
      shortPathKey(connection.id, "connection"),
      `pr-${pullRequest.number}${isolatedId ? `-review-${isolatedId}` : ""}`,
    );
    const localBranch = `pr-${pullRequest.number}-${sanitizePathSegment(sourceBranch)}${isolatedId ? `-review-${isolatedId}` : ""}`;

    await this.ensureManagedWorktree({
      cacheRepoPath,
      worktreePath,
      localBranch,
      sourceBranch,
      ...(crossRepository && { sourceRef: forkHeadRef, expectedSourceSha: headSha }),
      // GitHub's PR source/target refs are always refs/heads/* — reconstruct
      // rather than relying on a raw ref-name field like Azure does.
      fetchRefspecs: [
        crossRepository
          ? `+refs/pull/${pullNumber}/head:${forkHeadRef}`
          : `+refs/heads/${sourceBranch}:refs/remotes/origin/${sourceBranch}`,
        `+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`,
      ],
      remoteUrl,
      token,
    });

    return {
      mode: "managed-worktree",
      rootPath: worktreePath,
      cacheRepoPath,
      sourceBranch,
      targetBranch,
    };
  } catch (error) {
    const friendlyMessage = formatReviewWorkspaceError(error, reviewRoot);
    if (friendlyMessage) throw new Error(friendlyMessage, { cause: error });
    throw error;
  }
}

export function buildReviewMetadata(
  this: GitHubManager,
  summary: Record<string, unknown>,
  checkout: Record<string, unknown>,
  extra: { parentWorkspaceId?: string; previousReview?: Partial<ReviewInfo> | null } = {},
): Record<string, unknown> {
  const review = {
    provider: "github",
    prKey: summary.prKey,
    connectionId: summary.connectionId,
    hostUrl: summary.hostUrl,
    parentWorkspaceId: extra.parentWorkspaceId || "",
    repository: clone(summary.repository as Record<string, unknown>),
    sourceRepository: summary.sourceRepository ? clone(summary.sourceRepository as Record<string, unknown>) : null,
    pullRequest: clone(summary.pullRequest as Record<string, unknown>),
    role: summary.role,
    checkout: {
      mode: checkout.mode || "managed-worktree",
      rootPath: checkout.rootPath,
      cacheRepoPath: checkout.cacheRepoPath || "",
    },
  };
  const previous = extra.previousReview;
  if (
    previous?.provider === "github" &&
    typeof previous.prKey === "string" &&
    typeof review.prKey === "string" &&
    sameGitHubPullRequestKey(previous.prKey, review.prKey) &&
    (previous.connectionId !== review.connectionId ||
      !matchesPinnedPullRequest(review.pullRequest.nodeId, review.pullRequest.restId, previous.pullRequest))
  ) {
    throw new Error("The existing workspace belongs to a different GitHub pull request identity.");
  }
  const sourceBaselineSha = carryOverSourceBaseline(extra.previousReview, review as unknown as Partial<ReviewInfo>);
  return sourceBaselineSha ? { ...review, sourceBaselineSha } : review;
}

// ---------------------------------------------------------------------------
// Open review workspace
// ---------------------------------------------------------------------------

export async function openReviewWorkspace(
  this: GitHubManager,
  {
    state,
    prKey,
    workspaceId = "",
    expectedNodeId,
    expectedRestId,
    callerProfileId = "",
    forceReview = false,
    isolated = false,
  }: OpenReviewWorkspaceOptions,
): Promise<{
  workspace: Record<string, unknown>;
  created: boolean;
  attached: boolean;
}> {
  assertPrKeyBelongsToProvider("github", prKey);
  return this.openReviewWorkspaceCore(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { state: state as any, prKey, workspaceId, callerProfileId, forceReview, isolated },
    {
      ensurePullRequestDetail: async (key, opts) => {
        const summary = await this.ensurePullRequestDetail(key, opts);
        if (!expectedNodeId && expectedRestId === undefined) return summary;
        const repo = summary.repository as { owner: string; name: string; id?: string };
        const pull = summary.pullRequest as {
          number: number;
          nodeId?: string;
          restId?: number;
          sourceRefName?: string;
          targetRefName?: string;
        };
        const pinned = { nodeId: expectedNodeId, restId: expectedRestId };
        const { connection, token } = this.resolveViewerConnection(String(summary.connectionId), callerProfileId);
        const isCurrent = this.currentConnectionFor(connection, token);
        const observeAuthentication = this.observeAuthentication(connection, token);
        const api = this.api as ReturnType<typeof createGitHubApi>;
        const signal = AbortSignal.timeout(8000);
        const live = await observeAuthentication(() =>
          api.getPullRequest(connection, token, repo.owner, repo.name, pull.number, signal),
        );
        signal.throwIfAborted();
        if (
          !isCurrent() ||
          !matchesPinnedPullRequest(pull.nodeId, pull.restId, pinned) ||
          !matchesGitHubPullRequest(live, `${repo.owner}/${repo.name}`, pull.number) ||
          !matchesPinnedPullRequest(live.node_id, live.id, pinned) ||
          !matchesPinnedPullRequest(live.node_id, live.id, pull) ||
          (pull.sourceRefName &&
            stripRefsPrefix(pull.sourceRefName) !== (live.head as { ref?: unknown } | undefined)?.ref) ||
          (pull.targetRefName &&
            stripRefsPrefix(pull.targetRefName) !== (live.base as { ref?: unknown } | undefined)?.ref) ||
          live.state !== "open" ||
          hasGitHubMergeEvidence(live) ||
          (repo.id && gitHubBaseRepositoryId(live) !== repo.id) ||
          !matchesGitHubSourceRepository(live, summary.sourceRepository)
        ) {
          throw new Error("The GitHub pull request identity changed. Open the pull request again.");
        }
        return summary;
      },
      prepareManagedReviewCheckout: (opts) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        this.prepareManagedReviewCheckout(opts as any),
      buildReviewMetadata: (summary, checkout, extra) => {
        const previous = extra.previousReview;
        if (
          previous?.provider === "github" &&
          typeof previous.prKey === "string" &&
          sameGitHubPullRequestKey(previous.prKey, prKey) &&
          !matchesPinnedGitHubRepositories(summary.repository?.id, summary.sourceRepository?.id, previous)
        ) {
          throw new Error("The existing workspace belongs to a different GitHub repository identity.");
        }
        return this.buildReviewMetadata(summary as Record<string, unknown>, checkout as Record<string, unknown>, extra);
      },
      formatPrLabel: (summary) => {
        const repo = summary.repository as Record<string, unknown>;
        const pr = summary.pullRequest as Record<string, unknown>;
        return `${repo.fullName} PR #${pr.number}`;
      },
      findWorkspaceForPullRequest: (workspaces, key) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        findWorkspaceForPullRequest(workspaces as any, key),
    },
  ) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
}
