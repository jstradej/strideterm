import { randomUUID } from "node:crypto";
import type { GitLabMergeRequestSearchRequest } from "../shared/gitlab-merge-request-discovery.js";
import { assertPrKeyBelongsToProvider } from "./shared/provider-utils.js";
import { isGitLabRequestError } from "./gitlab-api.js";
import { matchesGitLabProjectFilters as matchesProjectFilters, parseGitLabHostUrl } from "../shared/gitlab-host.js";
import { buildPullRequestSummary } from "./gitlab-pr-summary.js";
import {
  GITLAB_DEFAULT_HOST_URL,
  createPullRequestKey,
  parseGitLabPrKey,
  parseGitLabRemote,
  buildRepositoryRemoteUrl,
} from "./gitlab-utils.js";
import {
  projectPathOf,
  matchesFollowedGitLabScope,
  mrStateToPrState,
  type GitLabManagerConnection,
  type Raw,
  type FollowedGitLabMergeRequest,
} from "./gitlab-manager-support.js";
import type { GitLabManager } from "./gitlab-manager.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- GitLab responses are open-ended JSON decoded by the summary builders */

/** Remote URL → numeric project id (`GET /projects/:encodedPath`). */
export async function resolveProject(
  this: GitLabManager,
  remoteUrl: string,
  scope: { connectionId?: string; profileId?: string; connections?: Raw[] } = {},
): Promise<{
  connectionId: string;
  projectId: number;
  projectPath: string;
  defaultBranch: string;
  webUrl: string;
  remoteUrl: string;
}> {
  let connection: GitLabManagerConnection;
  let projectPath: string;
  if (scope.connectionId) {
    const resolved = this.resolveGl(scope.connectionId);
    this.assertCallerProfile(resolved.connection, scope.profileId);
    const remote = parseGitLabRemote(remoteUrl, resolved.connection);
    if (!remote) throw new Error("That remote does not belong to this GitLab connection.");
    connection = resolved.connection;
    projectPath = remote.path;
  } else {
    const found = this.findConnectionForRemote(remoteUrl, scope.profileId || "default", scope.connections);
    if (!found) throw new Error("No GitLab connection in this profile matches that remote.");
    connection = found.connection;
    projectPath = found.path;
  }
  const { token } = this.resolveGl(connection.id);
  this.setAuditContext({ connectionId: connection.id, userInitiated: true });
  const project = await this.gl.getProject(connection, token, projectPath);
  this.rememberProjectPath(connection.id, project.id, project.path_with_namespace || projectPath);
  return {
    connectionId: connection.id,
    projectId: Number(project.id),
    projectPath: String(project.path_with_namespace || projectPath),
    defaultBranch: String(project.default_branch || ""),
    webUrl: String(project.web_url || ""),
    remoteUrl: buildRepositoryRemoteUrl(project, connection.hostUrl),
  };
}

/**
 * Resolves `https://host/group/project/-/merge_requests/12` or `group/project!12` to a prKey. The host of a URL is
 * checked against the profile's connections; with several candidates and no `connectionId` it is an error, not a
 * guess. An MR that does not exist (or that the token cannot see) is an error. The found MR is seeded into the
 * snapshot so the detail can be opened.
 */
export async function resolveMergeRequestByReference(
  this: GitLabManager,
  scope: { connectionId?: string; profileId?: string; connections?: Raw[] },
  reference: string,
): Promise<{
  prKey: string;
  connectionId: string;
  projectId: number;
  iid: number;
  webUrl: string;
  followed: boolean;
}> {
  const text = String(reference || "").trim();
  let candidates: GitLabManagerConnection[];
  if (scope.connectionId) {
    const { connection } = this.resolveGl(scope.connectionId);
    this.assertCallerProfile(connection, scope.profileId);
    candidates = [connection];
  } else {
    candidates = this.connectionsForProfile(scope.profileId, scope.connections);
  }

  let projectPath: string;
  let iid: number;
  const bang = /^([^\s!]+\/[^\s!]+)!(\d+)$/.exec(text);
  if (bang) {
    projectPath = bang[1].replace(/^\/+|\/+$/g, "");
    iid = Number(bang[2]);
  } else {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new Error('Enter a merge request URL or a reference like "group/project!12".');
    }
    const matched = candidates.filter((connection) => {
      const host = parseGitLabHostUrl(connection.hostUrl);
      return (
        Boolean(host) &&
        url.origin === host!.origin &&
        (url.pathname === host!.pathPrefix || url.pathname.startsWith(`${host!.pathPrefix}/`))
      );
    });
    if (matched.length === 0) throw new Error("That merge request is not on a GitLab host connected in this profile.");
    candidates = matched;
    const host = parseGitLabHostUrl(matched[0].hostUrl)!;
    const rest = url.pathname.slice(host.pathPrefix.length);
    const marker = rest.indexOf("/-/merge_requests/");
    const tail = marker >= 0 ? /^(\d+)(?:\/|$)/.exec(rest.slice(marker + "/-/merge_requests/".length)) : null;
    if (!tail) throw new Error("That URL is not a GitLab merge request URL.");
    const rawPath = rest.slice(0, marker);
    try {
      projectPath = decodeURIComponent(rawPath).replace(/^\/+|\/+$/g, "");
    } catch {
      projectPath = rawPath.replace(/^\/+|\/+$/g, "");
    }
    iid = Number(tail[1]);
  }
  if (!projectPath || !Number.isSafeInteger(iid) || iid < 1)
    throw new Error("That is not a valid merge request reference.");
  if (candidates.length === 0) throw new Error("No GitLab connection is available in this profile.");
  if (candidates.length > 1)
    throw new Error("Several GitLab connections match this reference; choose the connection first.");

  const connection = candidates[0];
  const { token } = this.resolveGl(connection.id);
  this.setAuditContext({ connectionId: connection.id, userInitiated: true });
  let project: Raw;
  let mr: Raw;
  try {
    project = await this.gl.getProject(connection, token, projectPath);
    this.rememberProjectPath(connection.id, project.id, project.path_with_namespace || projectPath);
    mr = await this.gl.getMergeRequest(connection, token, Number(project.id), iid);
  } catch (error) {
    if (isGitLabRequestError(error) && error.kind === "not-found") {
      throw new Error(`Merge request ${projectPath}!${iid} was not found (or this token cannot see it).`, {
        cause: error,
      });
    }
    throw error;
  }
  const identity = await this.currentIdentity(connection, token).catch(() => null);
  const { summary } = buildPullRequestSummary(
    {
      ...connection,
      currentUserId: connection.currentUserId || identity?.id,
      currentUserLogin: connection.currentUserLogin || identity?.login,
    },
    mr,
    { project },
  );
  this.seedPullRequestSummary(summary.prKey, summary as any);
  return {
    prKey: summary.prKey,
    connectionId: connection.id,
    projectId: Number(project.id),
    iid,
    webUrl: String(mr.web_url || ""),
    followed: Boolean(identity && this.isMergeRequestFollowed(connection, summary.prKey, identity)),
  };
}

/** Search the caller's connected GitLab host, honoring its project filters before returning rows. */
export async function searchMergeRequests(
  this: GitLabManager,
  connectionId: string,
  query: string,
  state: "all" | "opened" | "closed" | "merged" = "all",
  callerProfileId = "default",
  page = 1,
  filters: Pick<GitLabMergeRequestSearchRequest, "draft" | "author" | "label" | "head" | "base"> = {},
) {
  const { connection, token } = this.resolveGl(connectionId);
  this.assertCallerProfile(connection, callerProfileId);
  this.setAuditContext({ connectionId, userInitiated: true });
  const result = await this.gl.listMergeRequests(connection, token, {
    scope: "all",
    state,
    search: query,
    in: "title",
    ...(filters.author && { authorUsername: filters.author }),
    ...(filters.label && { labels: filters.label }),
    ...(filters.head && { sourceBranch: filters.head }),
    ...(filters.base && { targetBranch: filters.base }),
    ...(filters.draft !== undefined && { wip: filters.draft ? "yes" : "no" }),
    maxPages: 1,
    page,
    perPage: 30,
  });
  const items = (result.items as Raw[]).flatMap((mr) => {
    const projectId = Number(mr.project_id);
    const iid = Number(mr.iid);
    const projectPath = projectPathOf(mr);
    const mappedState = mrStateToPrState(mr.state);
    if (
      !Number.isSafeInteger(projectId) ||
      projectId < 1 ||
      !Number.isSafeInteger(iid) ||
      iid < 1 ||
      !projectPath ||
      !matchesProjectFilters(projectPath, connection.projectFilters) ||
      !mappedState
    ) {
      return [];
    }
    const webUrl = String(mr.web_url || "");
    if (!webUrl) return [];
    return [
      {
        prKey: createPullRequestKey(connection.id, projectId, iid),
        projectId,
        projectPath,
        iid,
        title: String(mr.title || `MR !${iid}`),
        state: mappedState,
        draft: mr.draft === true || mr.work_in_progress === true,
        webUrl,
        ...(typeof mr.sha === "string" && { headSha: mr.sha }),
        ...(typeof mr.updated_at === "string" && { updatedAt: mr.updated_at }),
      },
    ];
  });
  return { items, partial: result.partial, ...(result.nextPage && { nextPage: result.nextPage }) };
}

export function isMergeRequestFollowed(
  this: GitLabManager,
  connection: GitLabManagerConnection,
  prKey: string,
  identity: { id: string; login: string },
): boolean {
  const parsed = parseGitLabPrKey(prKey);
  const tracked = this.reviewStore.getTrackedPullRequest(prKey);
  const followed = tracked?.gitlabFollow as FollowedGitLabMergeRequest | undefined;
  return Boolean(
    parsed &&
    parsed.connectionId === connection.id &&
    tracked?.connectionId === connection.id &&
    followed?.projectId === parsed.projectId &&
    followed?.iid === parsed.iid &&
    matchesFollowedGitLabScope(followed, connection, identity),
  );
}

export async function setMergeRequestFollow(
  this: GitLabManager,
  prKey: string,
  follow: boolean,
  opts: { callerProfileId: string; assertCurrent?: () => void },
): Promise<{ followed: boolean }> {
  if (!follow) {
    opts.assertCurrent?.();
    assertPrKeyBelongsToProvider("gitlab", prKey);
    const parsed = parseGitLabPrKey(prKey);
    if (!parsed) throw new Error(`"${prKey}" is not a GitLab merge request key.`);
    const found = this.findConnection(parsed.connectionId);
    if (!found) throw new Error(this.connectionNotFoundMessage);
    const connection = this.apiConnection(found);
    this.assertCallerProfile(connection, opts.callerProfileId);
    const host = parseGitLabHostUrl(connection.hostUrl || GITLAB_DEFAULT_HOST_URL);
    const followed = this.reviewStore.getTrackedPullRequest(prKey)?.gitlabFollow as
      FollowedGitLabMergeRequest | undefined;
    if (!followed) return { followed: false };
    const configuredUserId = String(found.userId || found.currentUserId || "");
    if (
      !host ||
      followed.host !== host.hostUrl ||
      followed.profileId !== (connection.profileId || "default") ||
      followed.projectId !== parsed.projectId ||
      followed.iid !== parsed.iid ||
      !configuredUserId ||
      followed.userId !== configuredUserId ||
      !matchesProjectFilters(followed.projectPath, connection.projectFilters)
    ) {
      throw new Error("The saved GitLab follow belongs to a different host, profile, account or merge request.");
    }
    await this.reviewStore.upsertTrackedPullRequest(
      prKey,
      { gitlabFollow: null, gitlabFollowBaseline: null, gitlabFollowState: null },
      (current) => {
        opts.assertCurrent?.();
        if (current?.gitlabFollow !== followed) {
          throw new Error("The followed GitLab merge request changed. Open the merge request again.");
        }
      },
    );
    return { followed: false };
  }
  const ref = this.resolveMr(prKey, opts);
  const [mr, identity] = await Promise.all([
    this.gl.getMergeRequest(ref.connection, ref.token, ref.projectId, ref.iid),
    this.currentIdentity(ref.connection, ref.token),
  ]);
  opts.assertCurrent?.();
  if (
    Number(mr.project_id) !== ref.projectId ||
    Number(mr.iid) !== ref.iid ||
    !matchesProjectFilters(projectPathOf(mr), ref.connection.projectFilters)
  ) {
    throw new Error("The merge request is outside the configured GitLab scope.");
  }
  const current = this.reviewStore.getTrackedPullRequest(prKey);
  const existing = current?.gitlabFollow as FollowedGitLabMergeRequest | undefined;
  const existingMatches = this.isMergeRequestFollowed(ref.connection, prKey, identity);
  if (mr.state !== "opened") throw new Error("Only open GitLab merge requests can be followed.");
  if (existingMatches) return { followed: true };
  const host = parseGitLabHostUrl(ref.connection.hostUrl || GITLAB_DEFAULT_HOST_URL);
  if (!host || !identity.id || !identity.login) throw new Error("GitLab did not confirm the account identity.");
  const next: FollowedGitLabMergeRequest = {
    host: host.hostUrl,
    profileId: ref.connection.profileId || "default",
    userId: String(identity.id),
    login: String(identity.login).toLowerCase(),
    projectId: ref.projectId,
    projectPath: projectPathOf(mr),
    iid: ref.iid,
    generation: randomUUID(),
  };
  if (!matchesFollowedGitLabScope(next, ref.connection, identity)) {
    throw new Error("The merge request is outside the configured GitLab account scope.");
  }
  await this.reviewStore.upsertTrackedPullRequest(
    prKey,
    { connectionId: ref.connection.id, gitlabFollow: next, gitlabFollowBaseline: null, gitlabFollowState: null },
    (latest) => {
      opts.assertCurrent?.();
      if (latest?.gitlabFollow !== existing) {
        throw new Error("The followed GitLab merge request changed. Open the merge request again.");
      }
    },
  );
  return { followed: true };
}
