import type { GitHubManager } from "./github-manager.js";
import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { isFullSha, sameRemote } from "../shared/review-source-identity.js";
import { createGitHubApi } from "./github-api.js";
import { isGitHubAuthenticationFailure } from "./github-http-error.js";
import { buildRepositoryRemoteUrl } from "./github-utils.js";
import {
  GITHUB_NAME_SEGMENT,
  type GitHubQuickFixCheckout,
  type OpenQuickFixWorkspaceOptions,
} from "./github-manager-support.js";

// ---------------------------------------------------------------------------
// Quick Fix — new branch workflow
// ---------------------------------------------------------------------------

/**
 * `fresh` skips the shared ten-minute repository read; the UI picker passes it so a repository created a moment
 * ago shows up, while the agent's tools reuse the cached read.
 */
export async function listQuickFixRepositories(
  this: GitHubManager,
  connectionId: string,
  { fresh = false }: { fresh?: boolean } = {},
): Promise<
  Array<{
    id: unknown;
    name: string;
    fullName: string;
    owner: string;
    remoteUrl: string;
    defaultBranch: string;
  }>
> {
  this.setAuditContext({ connectionId, userInitiated: true });
  const { connection, token } = this.resolveConnectionAndToken(connectionId);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const allRepos = (await this.readUserRepositories(connection, token, fresh)) as any[];
  let repos = allRepos;
  const connRec = connection as Record<string, unknown>;
  if ((connRec.ownerFilters as string[] | undefined)?.length) {
    const owners = new Set((connRec.ownerFilters as string[]).map((o) => o.toLowerCase()));
    repos = repos.filter((r) => owners.has((r.owner?.login || "").toLowerCase()));
  }
  if ((connRec.repositoryFilters as string[] | undefined)?.length) {
    const filters = new Set((connRec.repositoryFilters as string[]).map((f) => f.toLowerCase()));
    repos = repos.filter((r) => filters.has((r.full_name || "").toLowerCase()));
  }
  return repos.map((r) => ({
    id: r.id,
    name: r.name,
    fullName: r.full_name,
    owner: r.owner?.login || "",
    remoteUrl: r.clone_url || r.html_url,
    defaultBranch: r.default_branch || "main",
  }));
}

/**
 * One repository of the connection by full name, for the agent's start-development. A single
 * `GET /repos/{owner}/{repo}` replaces paging the whole account listing. The listing only holds repositories the
 * account is affiliated with, so the shortcut is taken only when the account can push to the repository (which
 * implies that), and the connection's owner and repository filters apply as in the listing. Anything else, or a
 * failed read other than a rejected token, falls back to the listing, so the outcome is the same as before.
 */
export async function findQuickFixRepository(this: GitHubManager, connectionId: string, fullName: string) {
  const [owner = "", name = ""] = fullName.split("/");
  const { connection, token } = this.resolveConnectionAndToken(connectionId);
  const connRec = connection as Record<string, unknown>;
  const fromList = async (fresh = false) =>
    (await this.listQuickFixRepositories(connectionId, { fresh })).find(
      (item) => item.fullName.toLowerCase() === fullName.toLowerCase(),
    );
  if (!owner || !name) return fromList();
  try {
    const repo = await this.requestAuditContext.run({ connectionId, userInitiated: true }, () =>
      (this.api as ReturnType<typeof createGitHubApi>).getRepository(connection, token, owner, name),
    );
    if (!repo?.permissions?.push || (repo.full_name || "").toLowerCase() !== fullName.toLowerCase()) return fromList();
    const ownerFilters = (connRec.ownerFilters as string[] | undefined) ?? [];
    const repositoryFilters = (connRec.repositoryFilters as string[] | undefined) ?? [];
    const login = (repo.owner?.login || "").toLowerCase();
    if (ownerFilters.length && !ownerFilters.some((entry) => entry.toLowerCase() === login)) return undefined;
    if (
      repositoryFilters.length &&
      !repositoryFilters.some((entry) => entry.toLowerCase() === (repo.full_name || "").toLowerCase())
    )
      return undefined;
    return {
      id: repo.id,
      name: repo.name || name,
      fullName: repo.full_name || fullName,
      owner: repo.owner?.login || "",
      remoteUrl: repo.clone_url || repo.html_url || "",
      defaultBranch: repo.default_branch || "main",
    };
  } catch (error) {
    if (isGitHubAuthenticationFailure(error)) throw error;
    // The single read failed (access may have been revoked), so a cached listing must not decide access.
    return fromList(true);
  }
}

export async function listQuickFixBranches(
  this: GitHubManager,
  connectionId: string,
  owner: string,
  repo: string,
): Promise<string[]> {
  // Identical to listRemoteBranches — kept as a separate name because it's
  // called from the quick-fix workflow specifically; delegate to avoid
  // duplicating the implementation.
  return this.listRemoteBranches(connectionId, owner, repo);
}

export async function recoverQuickFixCheckout(
  this: GitHubManager,
  checkout: GitHubQuickFixCheckout & { expectedHeadSha?: string },
  branch: string,
  remoteUrl: string,
): Promise<GitHubQuickFixCheckout> {
  const { rootPath, cacheRepoPath, expectedHeadSha } = checkout;
  if (path.isAbsolute(rootPath) && path.isAbsolute(cacheRepoPath) && isFullSha(expectedHeadSha)) {
    const missing = await lstat(rootPath).then(
      () => false,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return true;
      },
    );
    if (missing) {
      const [origin, topLevel] = await Promise.all([
        this.runGit(cacheRepoPath, ["config", "--get", "remote.origin.url"]),
        this.runGit(cacheRepoPath, ["rev-parse", "--show-toplevel"]),
      ]);
      if (
        !sameRemote(origin.stdout.trim(), remoteUrl) ||
        (await realpath(cacheRepoPath)) !== (await realpath(topLevel.stdout.trim()))
      ) {
        throw new Error("The reserved GitHub checkout repository could not be verified.");
      }
      // Git refuses to overwrite an existing branch or re-use a stale worktree registration.
      await this.runGit(cacheRepoPath, ["worktree", "add", "-b", branch, rootPath, expectedHeadSha]);
    }
  }
  return this.verifyQuickFixCheckout(checkout, branch, remoteUrl);
}

export async function verifyQuickFixCheckout(
  this: GitHubManager,
  checkout: GitHubQuickFixCheckout & { expectedHeadSha?: string },
  branch: string,
  remoteUrl: string,
): Promise<GitHubQuickFixCheckout> {
  const { rootPath, cacheRepoPath, expectedHeadSha } = checkout;
  const message = "GitHub checkout could not be confirmed. Check local worktrees before starting it again.";
  if (!path.isAbsolute(rootPath) || !path.isAbsolute(cacheRepoPath)) throw new Error(message);

  try {
    const [root, cacheGit, topLevel, gitDir, commonDir, head, origin] = await Promise.all([
      realpath(rootPath),
      realpath(path.join(cacheRepoPath, ".git")),
      this.runGit(rootPath, ["rev-parse", "--show-toplevel"]),
      this.runGit(rootPath, ["rev-parse", "--absolute-git-dir"]),
      this.runGit(rootPath, ["rev-parse", "--git-common-dir"]),
      this.runGit(rootPath, ["symbolic-ref", "HEAD"]),
      this.runGit(cacheRepoPath, ["config", "--get", "remote.origin.url"]),
    ]);
    if (
      root !== (await realpath(topLevel.stdout.trim())) ||
      path.dirname(await realpath(gitDir.stdout.trim())) !== path.join(cacheGit, "worktrees") ||
      cacheGit !== (await realpath(path.resolve(rootPath, commonDir.stdout.trim()))) ||
      head.stdout.trim() !== `refs/heads/${branch}` ||
      !sameRemote(origin.stdout.trim(), remoteUrl)
    ) {
      throw new Error(message);
    }
    if (expectedHeadSha) {
      const [tip, status] = await Promise.all([
        this.runGit(rootPath, ["rev-parse", "--verify", "HEAD"]),
        this.runGit(rootPath, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"]),
      ]);
      if (tip.stdout.trim() !== expectedHeadSha || status.stdout.trim()) throw new Error(message);
    }
  } catch (error) {
    throw new Error(message, { cause: error });
  }
  return checkout;
}

export async function openQuickFixWorkspace(
  this: GitHubManager,
  {
    state,
    connectionId,
    owner,
    repo,
    baseBranch,
    newBranchName,
    callerProfileId = "",
    refuseExistingWorktree,
    assertCurrent,
    recoverCheckout,
    reserveCheckout,
    initialCommit = false,
  }: OpenQuickFixWorkspaceOptions,
): Promise<{
  workspace: Record<string, unknown>;
  parentWorkspaceId: string;
}> {
  if (!GITHUB_NAME_SEGMENT.test(owner) || !GITHUB_NAME_SEGMENT.test(repo)) {
    throw new Error(
      "Invalid repository: owner and repository names may only contain letters, digits, '-', '_' and '.'.",
    );
  }
  const remoteUrl = buildRepositoryRemoteUrl(
    (this.resolveConnectionAndToken(connectionId).connection as { hostUrl?: string }).hostUrl,
    owner,
    repo,
  );
  const result = await this.openQuickFixWorkspaceCore(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { state: state as any, connectionId, baseBranch, newBranchName, callerProfileId },
    {
      prepareQuickFixCheckout: ({ connection, token, reviewRoot }) => {
        assertCurrent?.();
        return recoverCheckout
          ? this.recoverQuickFixCheckout(recoverCheckout, newBranchName, remoteUrl)
          : this.prepareQuickFixCheckout({
              connection,
              token,
              reviewRoot,
              baseBranch,
              newBranchName,
              refuseExistingWorktree,
              reserveCheckout,
              initialCommit,
              repoPathSegment: `${owner}-${repo}`,
              remoteUrl,
              ensureCacheRepo: () => this.ensureCacheRepo({ connection, token, owner, repo, remoteUrl, reviewRoot }),
            });
      },
      buildQuickFixMetadata: ({ connection, checkout, parentWorkspaceId }) => {
        const connRec = connection as Record<string, unknown>;
        return {
          review: {
            provider: "github",
            prKey: "",
            connectionId,
            hostUrl: (connRec.hostUrl as string) || "",
            parentWorkspaceId,
            repository: { owner, name: repo, fullName: `${owner}/${repo}`, remoteUrl },
            pullRequest: null,
            role: "author",
            checkout: {
              mode: "managed-worktree",
              rootPath: checkout.rootPath,
              cacheRepoPath: checkout.cacheRepoPath,
            },
          },
          quickfix: {
            connectionId,
            owner,
            repo,
            remoteUrl,
            baseBranch,
            parentWorkspaceId,
            branchName: newBranchName,
            ...(initialCommit && { initialCommit: true }),
          },
        };
      },
    },
  );
  result.workspace.connectionId = connectionId;
  return result as { workspace: Record<string, unknown>; parentWorkspaceId: string };
}
