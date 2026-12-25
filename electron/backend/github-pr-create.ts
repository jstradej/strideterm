import type { GitHubManager } from "./github-manager.js";
import { gitHubWorkItemOrigin } from "../shared/github-work-item.js";
import { randomUUID } from "node:crypto";
import { createGitHubApi, GitHubHttpError } from "./github-api.js";
import { gitHubBaseRepositoryId } from "./github-review-anchor.js";
import { exactGitHubRestId, matchesPinnedPullRequest } from "./github-utils.js";
import {
  type SyncConnection,
  type WorkspacePullRequestTarget,
  GitHubPullRequestCreationUnconfirmed,
  matchesGitHubPullRequest,
  hasGitHubMergeEvidence,
  matchesGitHubPullRequestLinks,
} from "./github-manager-support.js";

export async function verifyPullRequestRepository(
  this: GitHubManager,
  connection: SyncConnection,
  token: string,
  owner: string,
  repo: string,
): Promise<string> {
  const api = this.api as ReturnType<typeof createGitHubApi>;
  const isCurrent = this.currentConnectionFor(connection, token);
  const observeAuthentication = this.observeAuthentication(connection, token);
  const result = await this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
    observeAuthentication(() => api.getRepositoryForFork(connection, token, owner, repo)),
  );
  const id = exactGitHubRestId(result?.id);
  if (!isCurrent() || !id || result?.full_name?.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
    throw new Error("GitHub did not verify the selected repository.");
  }
  return id;
}

export async function verifyPullRequestFork(
  this: GitHubManager,
  connection: SyncConnection,
  token: string,
  source: { owner: string; repo: string },
  target: { owner: string; repo: string },
): Promise<{ id: string; canPush: boolean | null; targetRepositoryId: string }> {
  const api = this.api as ReturnType<typeof createGitHubApi>;
  const connectionRevision = this.getConnectionScopeRevision(connection.id);
  const observeAuthentication = this.observeAuthentication(connection, token);
  const readRepository = async ({ owner, repo }: { owner: string; repo: string }) => {
    const result = await observeAuthentication(() => api.getRepositoryForFork(connection, token, owner, repo));
    if (
      typeof result?.full_name !== "string" ||
      result.full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase() ||
      typeof result.id !== "number" ||
      !Number.isSafeInteger(result.id) ||
      result.id <= 0 ||
      typeof result.fork !== "boolean"
    )
      throw new Error("GitHub did not verify the selected repository.");
    const networkId = result.fork ? result.source?.id : result.id;
    if (
      typeof networkId !== "number" ||
      !Number.isSafeInteger(networkId) ||
      networkId <= 0 ||
      (result.fork && networkId === result.id)
    )
      throw new Error("GitHub did not verify the selected repository's fork network.");
    return {
      id: result.id,
      networkId,
      canPush: typeof result.permissions?.push === "boolean" ? result.permissions.push : null,
    };
  };
  const [head, base] = await this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
    Promise.all([readRepository(source), readRepository(target)]),
  );
  if (this.getConnectionScopeRevision(connection.id) !== connectionRevision) {
    throw new Error("The GitHub connection changed while verifying the selected repositories.");
  }
  if (head.id === base.id || head.networkId !== base.networkId)
    throw new Error("The selected repositories are not in the same GitHub fork network.");
  return { id: String(head.id), canPush: head.canPush, targetRepositoryId: String(base.id) };
}

export function parseWorkspacePullRequestReceipt(
  this: GitHubManager,
  result: Record<string, unknown> | null | undefined,
  connection: SyncConnection,
  { owner, repo, sourceBranch, sourceRepository, targetBranch, targetRepositoryId }: WorkspacePullRequestTarget,
) {
  const repository = `${owner}/${repo}`;
  const expectedSourceRepositoryId = sourceRepository ? sourceRepository.id : targetRepositoryId;
  const headRepository = sourceRepository ? `${sourceRepository.owner}/${sourceRepository.repo}` : repository;
  const origin = gitHubWorkItemOrigin(connection.hostUrl || "https://github.com");
  const number = result?.number;
  const url = typeof result?.html_url === "string" ? URL.parse(result.html_url) : null;
  const head = result?.head as { ref?: unknown; repo?: { full_name?: unknown; id?: unknown } } | undefined;
  const base = result?.base as { ref?: unknown } | undefined;
  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    typeof result?.title !== "string" ||
    !origin ||
    !url ||
    gitHubWorkItemOrigin(url.href) !== origin ||
    url.pathname.toLowerCase() !== `/${repository}/pull/${number}`.toLowerCase() ||
    !matchesGitHubPullRequest(result, repository, number) ||
    !matchesGitHubPullRequestLinks(url, result, connection, repository, number) ||
    result.state !== "open" ||
    hasGitHubMergeEvidence(result) ||
    (targetRepositoryId !== undefined && gitHubBaseRepositoryId(result) !== targetRepositoryId) ||
    head?.ref !== sourceBranch ||
    base?.ref !== targetBranch ||
    typeof head.repo?.full_name !== "string" ||
    head.repo.full_name.toLowerCase() !== headRepository.toLowerCase() ||
    (expectedSourceRepositoryId !== undefined && exactGitHubRestId(head.repo.id) !== expectedSourceRepositoryId)
  ) {
    return null;
  }
  const nodeId = result.node_id;
  const restId = result.id;
  const repositoryId = gitHubBaseRepositoryId(result);
  const sourceRepositoryId = head.repo.id;
  return {
    pullRequestNumber: number,
    url: url.href,
    title: result.title,
    ...(typeof restId === "number" && Number.isSafeInteger(restId) && restId > 0 && { restId }),
    ...(repositoryId && { repositoryId }),
    ...(typeof sourceRepositoryId === "number" &&
      Number.isSafeInteger(sourceRepositoryId) &&
      sourceRepositoryId > 0 && { sourceRepositoryId }),
    ...(typeof nodeId === "string" && nodeId.length > 0 && nodeId.length <= 500 && { nodeId }),
  };
}

export async function findOpenPullRequestForWorkspace(
  this: GitHubManager,
  {
    connectionId,
    owner,
    repo,
    sourceBranch,
    sourceRepository,
    targetBranch,
    targetRepositoryId,
    isDraft,
    verifiedSession,
  }: WorkspacePullRequestTarget & {
    connectionId: string;
    isDraft?: boolean;
    verifiedSession?: { connection: SyncConnection; token: string };
  },
) {
  const { connection, token } = verifiedSession ?? this.resolveConnectionAndToken(connectionId);
  const api = this.api as ReturnType<typeof createGitHubApi>;
  const currentConnection = this.currentConnectionFor(connection, token);
  const observeAuthentication = this.observeAuthentication(connection, token);
  const target = { owner, repo, sourceBranch, sourceRepository, targetBranch, targetRepositoryId };
  const readMatchingPullRequest = async () => {
    if (!currentConnection()) return null;
    const signal = AbortSignal.timeout(6000);
    const observed = await observeAuthentication(() =>
      api.listOpenPullRequestsForBranches(
        connection,
        token,
        owner,
        repo,
        sourceBranch,
        targetBranch,
        sourceRepository?.owner ?? owner,
        signal,
      ),
    );
    signal.throwIfAborted();
    if (!currentConnection() || !Array.isArray(observed) || observed.length !== 1) return null;
    const [candidate] = observed;
    if (isDraft !== undefined && candidate?.draft !== isDraft) return null;
    const pinned = this.parseWorkspacePullRequestReceipt(candidate, connection, target);
    if (!pinned || (!pinned.nodeId && pinned.restId === undefined)) return null;

    const live = await observeAuthentication(() =>
      api.getPullRequest(connection, token, owner, repo, pinned.pullRequestNumber, signal),
    );
    signal.throwIfAborted();
    if (!currentConnection() || (isDraft !== undefined && live?.draft !== isDraft)) return null;
    const verified = this.parseWorkspacePullRequestReceipt(live, connection, target);
    return verified &&
      verified.pullRequestNumber === pinned.pullRequestNumber &&
      matchesPinnedPullRequest(verified.nodeId, verified.restId, pinned) &&
      (pinned.repositoryId === undefined || verified.repositoryId === pinned.repositoryId) &&
      (pinned.sourceRepositoryId === undefined || verified.sourceRepositoryId === pinned.sourceRepositoryId)
      ? verified
      : null;
  };
  const activeAudit = this.requestAuditContext.getStore();
  return this.requestAuditContext.run(
    activeAudit?.connectionId === connectionId ? activeAudit : { connectionId, userInitiated: true },
    readMatchingPullRequest,
  );
}

export async function createPullRequestForWorkspace(
  this: GitHubManager,
  {
    connectionId,
    owner,
    repo,
    sourceBranch,
    sourceRepository,
    targetBranch,
    targetRepositoryId,
    title,
    description,
    isDraft = false,
    workspaceProfileId = "",
    verifiedSession,
  }: {
    connectionId: string;
    owner: string;
    repo: string;
    sourceBranch: string;
    sourceRepository?: { owner: string; repo: string; id?: string };
    targetBranch: string;
    targetRepositoryId?: string;
    title: string;
    description: string;
    isDraft?: boolean;
    /** Owner profile of the originating workspace — the connection must live in the same profile. */
    workspaceProfileId?: string;
    verifiedSession?: { connection: SyncConnection; token: string };
  },
): Promise<{
  pullRequestNumber: number;
  url: string;
  title: string;
  nodeId?: string;
  restId?: number;
  repositoryId?: string;
  sourceRepositoryId?: number;
}> {
  const { connection, token } = verifiedSession ?? this.resolveConnectionAndToken(connectionId);
  // See azure-devops-manager.createPullRequestForWorkspace — the PR is
  // owned by the workspace's profile; cross-profile connections refuse.
  const connectionProfileId = (connection as { profileId?: string }).profileId || "default";
  if (workspaceProfileId && connectionProfileId !== workspaceProfileId) {
    throw new Error(
      `Cross-profile refused: connection ${connection.id} belongs to profile ${connectionProfileId}, ` +
        `but this workspace is in profile ${workspaceProfileId}. Create the PR from a workspace in ` +
        `profile ${connectionProfileId}, or add a connection to profile ${workspaceProfileId}.`,
    );
  }
  const auditContext = { connectionId, userInitiated: true, operationId: randomUUID() };
  const api = this.api as ReturnType<typeof createGitHubApi>;
  const currentConnection = this.currentConnectionFor(connection, token);
  const observeAuthentication = this.observeAuthentication(connection, token);
  let response: Awaited<ReturnType<typeof api.createPullRequest>> | undefined;
  try {
    const result = await this.requestAuditContext.run(auditContext, () =>
      observeAuthentication(() =>
        api.createPullRequest(connection, token, owner, repo, {
          title,
          body: description,
          head: sourceRepository ? `${sourceRepository.owner}:${sourceBranch}` : sourceBranch,
          headRepository: sourceRepository?.repo,
          base: targetBranch,
          draft: isDraft,
        }),
      ),
    );
    response = result;
    const receipt = this.parseWorkspacePullRequestReceipt(result, connection, {
      owner,
      repo,
      sourceBranch,
      sourceRepository,
      targetBranch,
      targetRepositoryId,
    });
    if (!currentConnection()) throw new Error("The GitHub connection changed while creating the pull request.");
    if (!receipt || (!receipt.nodeId && receipt.restId === undefined) || result.draft !== isDraft) {
      throw new Error("GitHub returned an unexpected pull request receipt.");
    }
    return receipt;
  } catch (error) {
    if (error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408) {
      throw error;
    }
    if (!currentConnection()) throw new GitHubPullRequestCreationUnconfirmed(null, error);
    const receipt = await this.requestAuditContext
      .run(auditContext, () =>
        this.findOpenPullRequestForWorkspace({
          connectionId,
          owner,
          repo,
          sourceBranch,
          sourceRepository,
          targetBranch,
          targetRepositoryId,
          isDraft,
          verifiedSession: { connection, token },
        }),
      )
      .catch(() => null);
    const matchesResponse =
      receipt &&
      (response?.number == null || response.number === receipt.pullRequestNumber) &&
      (response?.node_id == null || response.node_id === receipt.nodeId) &&
      (response?.id == null || response.id === receipt.restId);
    throw new GitHubPullRequestCreationUnconfirmed(currentConnection() && matchesResponse ? receipt : null, error);
  }
}
