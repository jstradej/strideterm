import path from "node:path";
import { assertPrKeyBelongsToProvider } from "./shared/provider-utils.js";
import { carryOverSourceBaseline, managedReviewBranchAlias } from "../shared/review-source-identity.js";
import type { ReviewInfo } from "../shared/types/state.js";
import { findWorkspaceForPullRequest } from "./gitlab-pr-summary.js";
import {
  diffRefsFromVersion,
  hasDiffRefs,
  resolveInlineAnchor,
  type GitLabApiDiffFile,
  type InlineAnchorInput,
  type ResolvedAnchor,
} from "./gitlab-anchor.js";
import {
  clone,
  normalizeReviewRoot,
  gitlabSupportsInlineRanges,
  buildRepositoryRemoteUrl,
  formatReviewWorkspaceError,
  shortPathKey,
} from "./gitlab-utils.js";
import {
  errorText,
  assertSafeBranchName,
  type GitLabManagerConnection,
  type Raw,
  type OpenReviewWorkspaceOptions,
} from "./gitlab-manager-support.js";
import type { GitLabManager } from "./gitlab-manager.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- GitLab responses are open-ended JSON decoded by the summary builders */

export async function ensureCacheRepo(
  this: GitLabManager,
  {
    connection,
    token,
    projectId,
    projectPath,
    remoteUrl,
    reviewRoot,
  }: {
    connection: { id: string; [key: string]: unknown };
    token: string;
    projectId: number | string;
    projectPath?: string;
    remoteUrl: string;
    reviewRoot: string;
  },
): Promise<string> {
  return this.ensureCacheRepoAt({
    connectionId: connection.id,
    repoIdentifier: String(projectId),
    repoLabel: projectPath || String(projectId),
    remoteUrl,
    reviewRoot: normalizeReviewRoot(reviewRoot),
    token,
    filterBlobs: false,
  });
}

export async function prepareManagedReviewCheckout(
  this: GitLabManager,
  {
    summary,
    connection: rawConnection,
    token,
    reviewRoot,
    isolatedId,
  }: {
    summary: Record<string, any>;
    connection: Raw;
    token: string;
    reviewRoot: string;
    isolatedId?: string;
  },
): Promise<{ mode: string; rootPath: string; cacheRepoPath: string; sourceBranch: string; targetBranch: string }> {
  try {
    const connection = this.apiConnection(rawConnection);
    const projectId = Number(summary.projectId ?? summary.repository?.projectId);
    const iid = Number(summary.iid ?? summary.pullRequest?.iid);
    if (!projectId || !iid) throw new Error("Merge request identity is incomplete.");
    const remoteUrl =
      (summary.repository?.remoteUrl as string) ||
      buildRepositoryRemoteUrl({ path_with_namespace: summary.projectPath }, connection.hostUrl);
    if (!remoteUrl) throw new Error("Merge request project clone URL is missing.");
    this.assertCloneUrlInScope(remoteUrl, connection);
    const sourceBranch = String(summary.pullRequest?.sourceRefName || "");
    const targetBranch = String(summary.pullRequest?.targetRefName || "");
    if (!sourceBranch) throw new Error("Merge request source branch is missing.");
    if (!targetBranch) throw new Error("Merge request target branch is missing.");
    assertSafeBranchName(sourceBranch, "source branch");
    assertSafeBranchName(targetBranch, "target branch");

    const cacheRepoPath = await this.ensureCacheRepo({
      connection,
      token,
      projectId,
      projectPath: summary.projectPath,
      remoteUrl,
      reviewRoot,
    });
    // An iid is per project, so the project id is part of the directory.
    const suffix = isolatedId ? `-review-${isolatedId}` : "";
    const worktreePath = path.join(
      normalizeReviewRoot(reviewRoot),
      "reviews",
      shortPathKey(connection.id, "connection"),
      `mr-${projectId}-${iid}${suffix}`,
    );
    const localBranch = `${managedReviewBranchAlias(iid, sourceBranch, "gitlab")}${suffix}`;
    const isFork = Number(summary.sourceProjectId) !== Number(summary.targetProjectId);
    const auth = { token, authUrl: remoteUrl };

    let worktreeSource = sourceBranch;
    const refspecs = [`+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`];
    if (!isFork) {
      refspecs.unshift(`+refs/heads/${sourceBranch}:refs/remotes/origin/${sourceBranch}`);
    } else {
      // A fork's branch may share a name with a target branch, so it lands under a private ref name. The fork's own
      // URL is the primary source; the target project's MR head ref is the fallback when the fork is not readable.
      worktreeSource = `merge-requests/${iid}/head`;
      const privateRef = `refs/remotes/origin/${worktreeSource}`;
      const sourceUrl = String(summary.sourceRepository?.remoteUrl || "");
      await this.reviewGitLocks.withCommon(path.join(cacheRepoPath, ".git"), async () => {
        let fetched = false;
        if (sourceUrl) {
          try {
            this.assertCloneUrlInScope(sourceUrl, connection);
            await this.runGit(cacheRepoPath, ["fetch", sourceUrl, `+refs/heads/${sourceBranch}:${privateRef}`], {
              token,
              authUrl: sourceUrl,
            });
            fetched = true;
          } catch (error) {
            this.log.warn("fork source fetch failed; falling back to the merge request head ref", {
              prKey: summary.prKey,
              err: errorText(error),
            });
          }
        }
        if (!fetched) {
          await this.runGit(cacheRepoPath, ["fetch", "origin", `+refs/merge-requests/${iid}/head:${privateRef}`], auth);
        }
      });
    }

    await this.ensureManagedWorktree({
      cacheRepoPath,
      worktreePath,
      localBranch,
      sourceBranch: worktreeSource,
      expectedSourceSha: summary.headSha || summary.pullRequest?.headSha,
      fetchRefspecs: refspecs,
      remoteUrl,
      token,
    });
    return { mode: "managed-worktree", rootPath: worktreePath, cacheRepoPath, sourceBranch, targetBranch };
  } catch (error) {
    const friendlyMessage = formatReviewWorkspaceError(error, reviewRoot);
    if (friendlyMessage) throw new Error(friendlyMessage, { cause: error });
    throw error;
  }
}

export function buildReviewMetadata(
  this: GitLabManager,
  summary: Record<string, unknown>,
  checkout: Record<string, unknown>,
  extra: { parentWorkspaceId?: string; previousReview?: Partial<ReviewInfo> | null } = {},
): Record<string, unknown> {
  const review = {
    provider: "gitlab",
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
  const sourceBaselineSha = carryOverSourceBaseline(extra.previousReview, review as unknown as Partial<ReviewInfo>);
  return sourceBaselineSha ? { ...review, sourceBaselineSha } : review;
}

export async function openReviewWorkspace(
  this: GitLabManager,
  {
    state,
    prKey,
    workspaceId = "",
    callerProfileId = "",
    forceReview = false,
    isolated = false,
  }: OpenReviewWorkspaceOptions,
): Promise<{
  workspace: Record<string, unknown>;
  created: boolean;
  attached: boolean;
}> {
  assertPrKeyBelongsToProvider("gitlab", prKey);
  // The key names its connection: refuse a caller of another profile before the detail load spends API calls and
  // writes the snapshot and bridge for it.
  this.resolveMr(prKey, { callerProfileId });
  return this.openReviewWorkspaceCore(
    { state: state as any, prKey, workspaceId, callerProfileId, forceReview, isolated },
    {
      ensurePullRequestDetail: (key, opts) => this.ensurePullRequestDetail(key, opts),
      prepareManagedReviewCheckout: (opts) => this.prepareManagedReviewCheckout(opts as any),
      buildReviewMetadata: (summary, checkout, extra) =>
        this.buildReviewMetadata(summary as Record<string, unknown>, checkout as Record<string, unknown>, extra),
      formatPrLabel: (summary) => `${summary.repository.fullName} !${summary.pullRequest.iid}`,
      findWorkspaceForPullRequest: (workspaces, key) => findWorkspaceForPullRequest(workspaces as any, key),
    },
  ) as any;
}

// ---------------------------------------------------------------------------
// Write actions
// ---------------------------------------------------------------------------

/**
 * The newest diff version. After a push GitLab computes versions asynchronously, so `versions[0]` can still be the
 * old one while the MR already points at a new head: `behind` is then true and no anchor may be made or accepted.
 */
export async function newestVersion(
  this: GitLabManager,
  connection: GitLabManagerConnection,
  token: string,
  projectId: number,
  iid: number,
) {
  const [mr, versions] = await Promise.all([
    this.gl.getMergeRequest(connection, token, projectId, iid),
    this.gl.listVersions(connection, token, projectId, iid),
  ]);
  const newest = versions[0] as Raw | undefined;
  const refs = diffRefsFromVersion(newest);
  const behind = Boolean(mr?.sha) && hasDiffRefs(refs) && refs.headSha !== String(mr.sha);
  return { newest, refs, behind };
}

/** Verifies an inline pick against the newest version's diff and returns the anchor the bridge stores (the backend supplies the SHAs). */
async function resolveInlineAnchorMethod(
  this: GitLabManager,
  prKey: string,
  input: InlineAnchorInput,
  opts: { callerProfileId?: string } = {},
): Promise<ResolvedAnchor> {
  const { connection, token, projectId, iid } = this.resolveMr(prKey, opts);
  const { newest, refs, behind } = await this.newestVersion(connection, token, projectId, iid);
  if (!newest || !hasDiffRefs(refs) || behind) return resolveInlineAnchor({ input, diffRefs: null, files: [] });
  const version = await this.gl.getVersion(connection, token, projectId, iid, newest.id);
  return resolveInlineAnchor({
    input,
    diffRefs: refs,
    files: (version?.diffs || []) as GitLabApiDiffFile[],
    supportsRange: gitlabSupportsInlineRanges(connection.server?.version),
  });
}
export { resolveInlineAnchorMethod as resolveInlineAnchor };

/**
 * Pins an agent's `filePath:lineNumber` (new side) to the newest diff version, for a draft the review bridge
 * creates for a GitLab merge request (the renderer's own pick goes through `resolveInlineAnchor`).
 */
export async function resolveAgentDraftAnchor(
  this: GitLabManager,
  prKey: string,
  input: { filePath: string; lineNumber: number },
  opts: { callerProfileId?: string } = {},
): Promise<ResolvedAnchor> {
  return this.resolveInlineAnchor(
    prKey,
    { oldPath: input.filePath, newPath: input.filePath, side: "right", newLine: input.lineNumber },
    opts,
  );
}
