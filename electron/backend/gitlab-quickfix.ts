import type { GitLabIssueWorkspaceSource } from "../shared/types/state.js";
import { parseGitLabIssueReference } from "../shared/gitlab-issues.js";
import { matchesGitLabProjectFilters as matchesProjectFilters } from "../shared/gitlab-host.js";
import { connectionGitAuthScopes } from "./shared/git-auth-utils.js";
import { createPullRequestKey, parseGitLabRemote, buildRepositoryRemoteUrl } from "./gitlab-utils.js";
import {
  errorText,
  assertSafeBranchName,
  DRAFT_PREFIX,
  type GitLabManagerConnection,
  type Raw,
  type OpenQuickFixWorkspaceOptions,
} from "./gitlab-manager-support.js";
import type { GitLabManager } from "./gitlab-manager.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- GitLab responses are open-ended JSON decoded by the summary builders */

/**
 * Creates the MR. Reviewers, assignees and labels are not set here: no client (Create MR dialog, Quick Fix, Jira,
 * mobile) offers them, as with GitHub and Azure DevOps, so the MR is created with GitLab's defaults.
 */
export async function createPullRequestForWorkspace(
  this: GitLabManager,
  input: {
    connectionId: string;
    /** The project that holds the source branch (a fork's own id for a fork MR). */
    projectId: number | string;
    /** The upstream project when the MR crosses projects. */
    targetProjectId?: number | string;
    sourceBranch: string;
    targetBranch: string;
    title: string;
    description?: string;
    isDraft?: boolean;
    removeSourceBranch?: boolean;
    /** Owner profile of the originating workspace — the connection must live in the same profile. */
    workspaceProfileId?: string;
  },
): Promise<{
  pullRequestNumber: number;
  iid: number;
  projectId: number;
  /** Path of the project the MR lives in (the target project of a fork MR), from `references.full`; "" when absent. */
  projectPath: string;
  prKey: string;
  url: string;
  title: string;
}> {
  const { connection, token } = this.resolveGl(input.connectionId);
  this.assertCallerProfile(connection, input.workspaceProfileId);
  this.setAuditContext({ connectionId: input.connectionId, userInitiated: true });
  assertSafeBranchName(input.sourceBranch, "source branch");
  assertSafeBranchName(input.targetBranch, "target branch");
  const title = input.isDraft && !DRAFT_PREFIX.test(input.title) ? `Draft: ${input.title}` : input.title;
  const created: Raw = await this.gl.createMergeRequest(connection, token, Number(input.projectId), {
    sourceBranch: input.sourceBranch,
    targetBranch: input.targetBranch,
    title,
    description: input.description,
    ...(input.targetProjectId && Number(input.targetProjectId) !== Number(input.projectId)
      ? { targetProjectId: Number(input.targetProjectId) }
      : {}),
    removeSourceBranch: input.removeSourceBranch,
  });
  const mrProject = Number(created.project_id);
  const mrIid = Number(created.iid);
  return {
    pullRequestNumber: mrIid,
    iid: mrIid,
    projectId: mrProject,
    projectPath: String(created.references?.full || "").replace(/!\d+$/u, ""),
    prKey: createPullRequestKey(connection.id, mrProject, mrIid),
    url: String(created.web_url || ""),
    title: String(created.title || input.title),
  };
}

// ---------------------------------------------------------------------------
// Quick Fix — new branch workflow
// ---------------------------------------------------------------------------

export async function listQuickFixRepositories(this: GitLabManager, connectionId: string, search = "") {
  return (await this.listQuickFixRepositoryPage(connectionId, search)).repositories;
}

/**
 * Like {@link listQuickFixRepositories}, plus `partial`: GitLab had more projects than were read, so the list is
 * cut (the caller says so and offers a narrower search).
 */
export async function listQuickFixRepositoryPage(
  this: GitLabManager,
  connectionId: string,
  search = "",
): Promise<{
  repositories: Array<{
    id: number;
    projectId: number;
    name: string;
    fullName: string;
    owner: string;
    remoteUrl: string;
    defaultBranch: string;
  }>;
  partial: boolean;
}> {
  this.setAuditContext({ connectionId, userInitiated: true });
  const { connection, token } = this.resolveGl(connectionId);
  const term = search.trim();
  const [result, direct] = await Promise.all([
    this.gl.listProjects(connection, token, { search: term || undefined }),
    // A full path names exactly one project: resolve it directly (a path search alone can miss it).
    term.split("/").length > 1 && term.split("/").every((part) => /^[\w.-]+$/u.test(part))
      ? this.gl.getProject(connection, token, term).catch((error) => {
          // Best effort on top of the list request, which reports real failures itself.
          this.log.debug("direct project lookup by path failed", { err: errorText(error) });
          return null;
        })
      : Promise.resolve(null),
  ]);
  const items = result.items as Raw[];
  const canPush = (project: Raw) => {
    const levels = [project.permissions?.project_access?.access_level, project.permissions?.group_access?.access_level];
    return levels.some((level) => Number(level) >= 30);
  };
  if (direct && canPush(direct) && !items.some((project) => Number(project.id) === Number(direct.id))) {
    items.unshift(direct);
  }
  const scopes = connectionGitAuthScopes(connection, "gitlab");
  const repositories = items
    .filter((project) => matchesProjectFilters(String(project.path_with_namespace || ""), connection.projectFilters))
    .filter((project) => project.archived !== true)
    .map((project) => {
      const fullName = String(project.path_with_namespace || "");
      const remoteUrl = buildRepositoryRemoteUrl(project, connection.hostUrl);
      return {
        id: Number(project.id),
        projectId: Number(project.id),
        name: String(project.name || project.path || ""),
        fullName,
        owner: fullName.includes("/") ? fullName.slice(0, fullName.lastIndexOf("/")) : "",
        remoteUrl,
        defaultBranch: String(project.default_branch || "main"),
      };
    })
    .filter((repo) => {
      try {
        return Boolean(repo.remoteUrl) && scopes.includes(new URL(repo.remoteUrl).origin);
      } catch {
        return false;
      }
    });
  return { repositories, partial: result.partial === true };
}

export async function listQuickFixBranches(
  this: GitLabManager,
  connectionId: string,
  projectId: number | string,
): Promise<string[]> {
  return this.listRemoteBranches(connectionId, projectId);
}

export async function openQuickFixWorkspace(
  this: GitLabManager,
  {
    state,
    connectionId,
    projectId,
    baseBranch,
    newBranchName,
    callerProfileId = "",
    initialCommit = false,
    gitLabIssueRef,
    assertIssueCurrent,
    refuseExistingWorktree,
    expectedProjectPath,
  }: OpenQuickFixWorkspaceOptions,
): Promise<{
  workspace: Record<string, unknown>;
  parentWorkspaceId: string;
}> {
  assertSafeBranchName(baseBranch, "base branch");
  assertSafeBranchName(newBranchName, "new branch name");
  const { connection, token } = this.resolveGl(connectionId);
  this.assertCallerProfile(connection, callerProfileId);
  this.setAuditContext({ connectionId, userInitiated: true });
  // The clone URL comes from GitLab, never from the caller.
  const project = await this.gl.getProject(connection, token, Number(projectId));
  const remoteUrl = buildRepositoryRemoteUrl(project, connection.hostUrl);
  this.assertCloneUrlInScope(remoteUrl, connection);
  const numericId = Number(project.id);
  const fullName = String(project.path_with_namespace || "");
  if (expectedProjectPath) {
    const remote = parseGitLabRemote(remoteUrl, connection.hostUrl);
    const parsedUrl = URL.parse(remoteUrl);
    if (
      Number(projectId) !== numericId ||
      fullName.toLowerCase() !== expectedProjectPath.toLowerCase() ||
      remote?.path.toLowerCase() !== fullName.toLowerCase() ||
      !parsedUrl ||
      !["http:", "https:"].includes(parsedUrl.protocol) ||
      parsedUrl.username ||
      parsedUrl.password ||
      parsedUrl.search ||
      parsedUrl.hash ||
      !matchesProjectFilters(fullName, connection.projectFilters)
    ) {
      throw new Error("The clone URL does not match the authorized GitLab project.");
    }
  }
  let issueSource: GitLabIssueWorkspaceSource | undefined;
  if (gitLabIssueRef) {
    if (gitLabIssueRef.connectionId !== connectionId || Number(gitLabIssueRef.projectId) !== numericId) {
      throw new Error("The GitLab issue reference must match the selected connection and project.");
    }
    if (!matchesProjectFilters(fullName, connection.projectFilters)) {
      throw new Error("That GitLab project is outside this connection's configured project scope.");
    }
    const rawIssue = await this.gl.getProjectIssue(connection, token, numericId, gitLabIssueRef.iid);
    const linkedIssue = this.gitLabIssue(rawIssue, connectionId, project);
    if (linkedIssue.iid !== gitLabIssueRef.iid || linkedIssue.updatedAt !== gitLabIssueRef.expectedUpdatedAt) {
      throw new Error("This GitLab issue changed after you selected it. Reload the issue before starting development.");
    }
    if (parseGitLabIssueReference(linkedIssue.webUrl, connection.hostUrl, fullName) !== gitLabIssueRef.iid) {
      throw new Error("GitLab returned an issue URL outside the selected project.");
    }
    issueSource = await this.buildGitLabIssueWorkspaceSource(connection, token, linkedIssue);
    this.assertProjectIssueScopeUnchanged(connectionId, connection, token, fullName);
    await assertIssueCurrent?.();
  }
  const owner = fullName.includes("/") ? fullName.slice(0, fullName.lastIndexOf("/")) : "";
  const result = await this.openQuickFixWorkspaceCore(
    { state: state as any, connectionId, baseBranch, newBranchName, callerProfileId },
    {
      prepareQuickFixCheckout: async ({ connection: conn, token: tok, reviewRoot }) => {
        if (gitLabIssueRef) {
          const latestRawIssue = await this.gl.getProjectIssue(conn, tok, numericId, gitLabIssueRef.iid);
          const latestIssue = this.gitLabIssue(latestRawIssue, connectionId, project);
          if (
            latestIssue.iid !== gitLabIssueRef.iid ||
            latestIssue.updatedAt !== gitLabIssueRef.expectedUpdatedAt ||
            latestIssue.webUrl !== issueSource?.webUrl
          ) {
            throw new Error(
              "This GitLab issue changed while development was being prepared. Reload it before continuing.",
            );
          }
          this.assertProjectIssueScopeUnchanged(connectionId, connection, token, fullName);
        }
        await assertIssueCurrent?.();
        return this.prepareQuickFixCheckout({
          connection: conn,
          token: tok,
          reviewRoot,
          baseBranch,
          newBranchName,
          initialCommit,
          refuseExistingWorktree,
          repoPathSegment: `${numericId}-${String(project.path || "project")}`,
          remoteUrl,
          ensureCacheRepo: () =>
            this.ensureCacheRepo({
              connection: conn,
              token: tok,
              projectId: numericId,
              projectPath: fullName,
              remoteUrl,
              reviewRoot,
            }),
        });
      },
      buildQuickFixMetadata: ({ checkout, parentWorkspaceId }) => ({
        review: {
          provider: "gitlab",
          prKey: "",
          connectionId,
          hostUrl: connection.hostUrl,
          parentWorkspaceId,
          repository: {
            id: String(numericId),
            owner,
            name: String(project.path || ""),
            fullName,
            remoteUrl,
            projectId: numericId,
          },
          pullRequest: null,
          role: "author",
          checkout: { mode: "managed-worktree", rootPath: checkout.rootPath, cacheRepoPath: checkout.cacheRepoPath },
        },
        quickfix: {
          connectionId,
          projectName: owner,
          repositoryId: String(numericId),
          repositoryName: fullName,
          remoteUrl,
          baseBranch,
          parentWorkspaceId,
          branchName: newBranchName,
          ...(initialCommit && { initialCommit: true }),
          ...(issueSource ? { gitlabIssueSource: issueSource } : {}),
        },
      }),
    },
  );
  result.workspace.connectionId = connectionId;
  return result as { workspace: Record<string, unknown>; parentWorkspaceId: string };
}

// ---------------------------------------------------------------------------
// Remote → connection / project / MR reference
// ---------------------------------------------------------------------------

/** Enabled connections of the profile (profile filter FIRST), from the given list or the last sync's snapshot. */
export function connectionsForProfile(
  this: GitLabManager,
  profileId: string | undefined,
  connections?: Raw[],
): GitLabManagerConnection[] {
  const source = (connections || (this.snapshot.connections as unknown as Raw[]) || []) as Raw[];
  return source
    .filter((c) => c.enabled !== false && (c.profileId || "default") === (profileId || "default"))
    .map((c) => this.apiConnection(c));
}

/** The profile's connection whose host (and relative-URL prefix) the remote belongs to, or null. */
export function findConnectionForRemote(
  this: GitLabManager,
  remoteUrl: string,
  profileId: string,
  connections?: Raw[],
): { connection: GitLabManagerConnection; path: string } | null {
  const matches: Array<{ connection: GitLabManagerConnection; path: string }> = [];
  for (const connection of this.connectionsForProfile(profileId, connections)) {
    const remote = parseGitLabRemote(remoteUrl, connection);
    if (remote) matches.push({ connection, path: remote.path });
  }
  if (matches.length <= 1) return matches[0] ?? null;
  // Several connections on one host: prefer the one whose filters cover the project, else the first by id.
  return (
    matches.find(
      (m) => matchesProjectFilters(m.path, m.connection.projectFilters) && m.connection.projectFilters?.length,
    ) ?? [...matches].sort((a, b) => a.connection.id.localeCompare(b.connection.id))[0]
  );
}
