import path from "node:path";
import { assertPrKeyBelongsToProvider } from "./shared/provider-utils.js";
import { carryOverSourceBaseline } from "../shared/review-source-identity.js";
import type { ReviewInfo } from "../shared/types/state.js";
import { findWorkspaceForPullRequest } from "./azure-devops-pr-summary.js";
import {
  getDefaultReviewRoot,
  clone,
  sanitizePathSegment,
  normalizeReviewRoot,
  stripRefsPrefix,
  firstNonEmpty,
  buildRepositoryRemoteUrl,
  shortPathKey,
  formatReviewWorkspaceError,
} from "./azure-devops-utils.js";
import type {
  AzureConnection,
  AzurePrSummary,
  ReviewCheckout,
  ReviewWorkspace,
} from "./azure-devops-manager-support.js";
import type { AzureDevOpsManager } from "./azure-devops-manager.js";

export async function ensureCacheRepo(
  this: AzureDevOpsManager,
  {
    connection,
    token,
    repository,
    reviewRoot,
  }: {
    connection: AzureConnection;
    token: string;
    repository: { id?: string; name: string; remoteUrl?: string };
    reviewRoot: string;
  },
): Promise<string> {
  return this.ensureCacheRepoAt({
    connectionId: connection.id,
    repoIdentifier: repository.id || repository.name,
    repoLabel: repository.name,
    remoteUrl: repository.remoteUrl!,
    reviewRoot: normalizeReviewRoot(reviewRoot),
    token,
    login: connection.login,
  });
}

export async function prepareManagedReviewCheckout(
  this: AzureDevOpsManager,
  {
    summary,
    connection,
    token,
    reviewRoot,
    isolatedId,
  }: {
    summary: AzurePrSummary;
    connection: AzureConnection;
    token: string;
    reviewRoot: string;
    isolatedId?: string;
  },
): Promise<{ mode: string; rootPath: string; cacheRepoPath: string; sourceBranch: string; targetBranch: string }> {
  try {
    const remoteUrl = firstNonEmpty(
      summary.repository?.remoteUrl,
      buildRepositoryRemoteUrl(
        connection,
        summary.project?.name || "",
        summary.repository?.name || summary.repository?.id || "",
      ),
    );
    if (!remoteUrl) {
      throw new Error("Pull request repository clone URL is missing.");
    }

    const sourceBranch = stripRefsPrefix(summary.pullRequest!.sourceRefName || "");
    if (!sourceBranch) {
      throw new Error("Pull request source branch is missing.");
    }

    const targetBranch = stripRefsPrefix(summary.pullRequest!.targetRefName || "");
    if (!targetBranch) {
      throw new Error("Pull request target branch is missing.");
    }

    const repository: { id?: string; name: string; remoteUrl?: string } = {
      ...summary.repository,
      name: summary.repository?.name || summary.repository?.id || "",
      remoteUrl,
    };
    const cacheRepoPath = await this.ensureCacheRepo({ connection, token, repository, reviewRoot });
    const worktreePath = path.join(
      normalizeReviewRoot(reviewRoot),
      "reviews",
      shortPathKey(connection.id, "connection"),
      `pr-${summary.pullRequest!.id}${isolatedId ? `-review-${isolatedId}` : ""}`,
    );
    const localBranch = `pr-${summary.pullRequest!.id}-${sanitizePathSegment(sourceBranch)}${isolatedId ? `-review-${isolatedId}` : ""}`;

    await this.ensureManagedWorktree({
      cacheRepoPath,
      worktreePath,
      localBranch,
      sourceBranch,
      // Azure fetches the PR's raw source/target ref names as-is (Azure's
      // API can return refs in shapes other than refs/heads/*).
      fetchRefspecs: [
        `+${summary.pullRequest!.sourceRefName}:refs/remotes/origin/${sourceBranch}`,
        `+${summary.pullRequest!.targetRefName}:refs/remotes/origin/${targetBranch}`,
      ],
      remoteUrl,
      login: connection.login,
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
    if (friendlyMessage) {
      throw new Error(friendlyMessage, { cause: error });
    }
    throw error;
  }
}

export function buildReviewMetadata(
  this: AzureDevOpsManager,
  summary: AzurePrSummary,
  checkout: ReviewCheckout,
  extra: { parentWorkspaceId?: string; previousReview?: Partial<ReviewInfo> | null } = {},
) {
  const review = {
    provider: "azure-devops",
    prKey: summary.prKey,
    connectionId: summary.connectionId,
    orgUrl: summary.orgUrl,
    parentWorkspaceId: extra.parentWorkspaceId || "",
    project: clone(summary.project),
    repository: clone(summary.repository),
    sourceRepository: summary.sourceRepository ? clone(summary.sourceRepository) : null,
    pullRequest: clone(summary.pullRequest),
    role: summary.role,
    checkout: {
      mode: checkout.mode,
      rootPath: checkout.rootPath,
      cacheRepoPath: checkout.cacheRepoPath || "",
    },
  };
  const sourceBaselineSha = carryOverSourceBaseline(extra.previousReview, review as unknown as Partial<ReviewInfo>);
  return sourceBaselineSha ? { ...review, sourceBaselineSha } : review;
}

export function buildManagedReviewPaths(
  this: AzureDevOpsManager,
  summary: AzurePrSummary | null | undefined,
  { profileId = "default", workspaces = [] as ReviewWorkspace[] } = {},
) {
  const connection = this.findConnection(summary?.connectionId || "") as AzureConnection | null;
  if (!connection || !summary?.pullRequest?.id) {
    return null;
  }

  const parentAzureWorkspace =
    (workspaces || []).find(
      (workspace) => workspace.kind === "azure" && (workspace.profileId || "default") === (profileId || "default"),
    ) || null;
  const reviewRoot = parentAzureWorkspace?.cwd || connection.reviewRoot || getDefaultReviewRoot();

  return {
    parentWorkspaceId: parentAzureWorkspace?.id || "",
    reviewRoot: normalizeReviewRoot(reviewRoot),
    cacheRepoPath: path.join(
      normalizeReviewRoot(reviewRoot),
      "repos",
      shortPathKey(connection.id, "connection"),
      shortPathKey(summary.repository?.id || summary.repository?.name, "repository"),
    ),
    rootPath: path.join(
      normalizeReviewRoot(reviewRoot),
      "reviews",
      shortPathKey(connection.id, "connection"),
      `pr-${summary.pullRequest.id}`,
    ),
  };
}

export async function openReviewWorkspace(
  this: AzureDevOpsManager,
  {
    state,
    prKey,
    workspaceId = "",
    callerProfileId = "",
    forceReview = false,
    isolated = false,
  }: {
    state: { workspaces: ReviewWorkspace[]; windowSlots?: Array<{ profileId?: string }>; tabTemplates?: unknown[] };
    prKey: string;
    workspaceId?: string;
    /** Profile of the window that initiated the action — used as defensive
     * fallback when the connection has no profileId (legacy/pre-migration). */
    callerProfileId?: string;
    /** Build a managed review checkout even when the author's own workspace
     * sits on the PR's source branch. */
    forceReview?: boolean;
    isolated?: boolean;
  },
) {
  assertPrKeyBelongsToProvider("azure-devops", prKey);
  return this.openReviewWorkspaceCore(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { state: state as any, prKey, workspaceId, callerProfileId, forceReview, isolated },
    {
      ensurePullRequestDetail: (key, opts) => this.ensurePullRequestDetail(key, opts),
      prepareManagedReviewCheckout: (opts) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        this.prepareManagedReviewCheckout(opts as any),
      buildReviewMetadata: (summary, checkout, extra) =>
        this.buildReviewMetadata(summary as AzurePrSummary, checkout as ReviewCheckout, extra),
      formatPrLabel: (summary) => `${summary.repository?.name} PR #${summary.pullRequest?.id}`,
      findWorkspaceForPullRequest: (workspaces, key) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        findWorkspaceForPullRequest(workspaces as any, key),
    },
  );
}
