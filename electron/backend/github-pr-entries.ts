import type { GitHubManager } from "./github-manager.js";
import { gitHubWorkItemOrigin } from "../shared/github-work-item.js";
import { randomUUID } from "node:crypto";
import { createGitHubApi, GitHubHttpError } from "./github-api.js";
import { gitHubBaseRepositoryId } from "./github-review-anchor.js";
import { gitHubPullRequestLockKeys } from "./github-utils.js";
import {
  type SyncConnection,
  matchesGitHubPullRequest,
  hasGitHubMergeEvidence,
  isGitHubPullRequestAuthor,
} from "./github-manager-support.js";

// ---------------------------------------------------------------------------
// Workspace git operations
// ---------------------------------------------------------------------------

export async function listRemoteBranches(
  this: GitHubManager,
  connectionId: string,
  owner: string,
  repo: string,
  verifiedSession?: { connection: SyncConnection; token: string },
): Promise<string[]> {
  const { connection, token } = verifiedSession ?? this.resolveConnectionAndToken(connectionId);
  const api = this.api as ReturnType<typeof createGitHubApi>;
  const connectionRevision = this.getConnectionScopeRevision(connectionId);
  const observeAuthentication = this.observeAuthentication(connection, token);
  const branches = await this.requestAuditContext.run({ connectionId, userInitiated: true }, () =>
    observeAuthentication(() => api.listBranches(connection, token, owner, repo)),
  );
  if (this.getConnectionScopeRevision(connectionId) !== connectionRevision) {
    throw new Error("The GitHub connection changed while loading branches.");
  }
  return branches.map((b) => b.name);
}

export async function getPullRequestTemplate(
  this: GitHubManager,
  connection: SyncConnection,
  token: string,
  owner: string,
  repo: string,
  templatePath?: string,
) {
  const api = this.api as ReturnType<typeof createGitHubApi>;
  return this.readPullRequestTemplateData(connection, token, () =>
    api.getPullRequestTemplate(connection, token, owner, repo, templatePath),
  );
}

export async function listPullRequestTemplates(
  this: GitHubManager,
  connection: SyncConnection,
  token: string,
  owner: string,
  repo: string,
) {
  const api = this.api as ReturnType<typeof createGitHubApi>;
  return this.readPullRequestTemplateData(connection, token, () =>
    api.listPullRequestTemplates(connection, token, owner, repo),
  );
}

export async function readPullRequestTemplateData<T>(
  this: GitHubManager,
  connection: SyncConnection,
  token: string,
  read: () => Promise<T>,
) {
  const connectionRevision = this.getConnectionScopeRevision(connection.id);
  const observeAuthentication = this.observeAuthentication(connection, token);
  const result = await this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
    observeAuthentication(read),
  );
  if (this.getConnectionScopeRevision(connection.id) !== connectionRevision) {
    throw new Error("The GitHub connection changed while loading pull request templates.");
  }
  return result;
}

export async function inspectPullRequestLabels(
  this: GitHubManager,
  connection: SyncConnection,
  token: string,
  owner: string,
  repo: string,
  number: number,
) {
  const target = await this.inspectPullRequestEntries(connection, token, owner, repo, number, "labels");
  const { entries, ...identity } = target;
  return { ...identity, labels: entries };
}

export function inspectPullRequestAssignees(
  this: GitHubManager,
  connection: SyncConnection,
  token: string,
  owner: string,
  repo: string,
  number: number,
) {
  return this.inspectPullRequestEntries(connection, token, owner, repo, number, "assignees");
}

export async function inspectPullRequestEntries(
  this: GitHubManager,
  connection: SyncConnection,
  token: string,
  owner: string,
  repo: string,
  number: number,
  field: "labels" | "assignees",
  signal = AbortSignal.timeout(6000),
) {
  const api = this.api as ReturnType<typeof createGitHubApi>;
  const connectionRevision = this.getConnectionScopeRevision(connection.id);
  const observeAuthentication = this.observeAuthentication(connection, token);
  const activeAudit = this.requestAuditContext.getStore();
  const auditContext =
    activeAudit?.connectionId === connection.id ? activeAudit : { connectionId: connection.id, userInitiated: true };
  const pr = await this.requestAuditContext.run(auditContext, () =>
    observeAuthentication(() => api.getPullRequest(connection, token, owner, repo, number, signal)),
  );
  signal.throwIfAborted();
  if (this.getConnectionScopeRevision(connection.id) !== connectionRevision) {
    throw new Error("The GitHub connection changed while verifying pull request metadata.");
  }
  if (
    !matchesGitHubPullRequest(pr, `${owner}/${repo}`, number) ||
    pr.state !== "open" ||
    hasGitHubMergeEvidence(pr) ||
    typeof pr.id !== "number" ||
    !Number.isSafeInteger(pr.id) ||
    pr.id <= 0 ||
    !Array.isArray(pr[field])
  )
    throw new Error(`GitHub did not verify the open pull request and its ${field}.`);
  const nodeId = typeof pr.node_id === "string" && pr.node_id ? pr.node_id : undefined;
  const key = field === "labels" ? "name" : "login";
  const entries = pr[field].map((entry: unknown) => {
    const value = (entry as Record<string, unknown> | null)?.[key];
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`GitHub did not verify the open pull request and its ${field}.`);
    }
    return value;
  });
  return {
    id: pr.id,
    nodeId,
    repositoryId: gitHubBaseRepositoryId(pr) || undefined,
    entries,
  };
}

export function addPullRequestLabels(
  this: GitHubManager,
  connection: SyncConnection,
  token: string,
  owner: string,
  repo: string,
  number: number,
  target: { id: number; nodeId?: string; repositoryId?: string; labels: string[] },
  labels: string[],
  assertCurrent: () => void,
) {
  return this.addPullRequestEntries(connection, token, owner, repo, number, "labels", target, labels, assertCurrent);
}

export function addPullRequestAssignees(
  this: GitHubManager,
  connection: SyncConnection,
  token: string,
  owner: string,
  repo: string,
  number: number,
  target: { id: number; nodeId?: string; repositoryId?: string; entries: string[] },
  assignees: string[],
  assertCurrent: () => void,
) {
  return this.addPullRequestEntries(
    connection,
    token,
    owner,
    repo,
    number,
    "assignees",
    target,
    assignees,
    assertCurrent,
  );
}

export async function addPullRequestEntries(
  this: GitHubManager,
  connection: SyncConnection,
  token: string,
  owner: string,
  repo: string,
  number: number,
  field: "labels" | "assignees",
  target: { id: number; nodeId?: string; repositoryId?: string },
  entries: string[],
  assertCurrent: () => void,
): Promise<void> {
  const api = this.api as ReturnType<typeof createGitHubApi>;
  const lower = (names: string[]) => new Set(names.map((name) => name.toLowerCase()));
  const matchesTarget = (observed: typeof target, expected: typeof target) =>
    observed.id === expected.id &&
    (expected.nodeId === undefined || observed.nodeId === expected.nodeId) &&
    (expected.repositoryId === undefined || observed.repositoryId === expected.repositoryId);
  const keys = gitHubPullRequestLockKeys(
    [gitHubWorkItemOrigin(connection.hostUrl || "https://github.com"), field],
    `${owner}/${repo}`,
    number,
    { nodeId: target.nodeId, restId: target.id },
  );
  if (keys.some((key) => this.pendingPullRequestEntryWrites.has(key))) {
    throw new Error(`The pull request's ${field} are already being updated.`);
  }
  for (const key of keys) this.pendingPullRequestEntryWrites.add(key);
  try {
    assertCurrent();
    const auditContext = { connectionId: connection.id, userInitiated: true, operationId: randomUUID() };
    const deadline = AbortSignal.timeout(15_000);
    const readTarget = (signal?: AbortSignal) =>
      this.requestAuditContext.run(auditContext, () =>
        this.inspectPullRequestEntries(connection, token, owner, repo, number, field, signal),
      );
    const current = await readTarget(AbortSignal.any([deadline, AbortSignal.timeout(6000)]));
    assertCurrent();
    if (!matchesTarget(current, target)) throw new Error(`The pull request changed. Verify its ${field} again.`);
    const present = lower(current.entries);
    const missing = entries.filter((entry) => !present.has(entry.toLowerCase()));
    if (!missing.length) return;
    let cause: unknown;
    try {
      await this.requestAuditContext.run(auditContext, () =>
        api.addPullRequestEntries(connection, token, owner, repo, number, field, missing, deadline),
      );
    } catch (error) {
      if (error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408)
        throw error;
      cause = error;
    }
    assertCurrent();
    const observed = await readTarget().catch((error: unknown) => {
      if (error instanceof GitHubHttpError && error.status === 401) throw error;
      return null;
    });
    assertCurrent();
    if (observed && matchesTarget(observed, current)) {
      const applied = lower(observed.entries);
      if (entries.every((entry) => applied.has(entry.toLowerCase()))) return;
    }
    throw new Error(`GitHub did not confirm the change to ${field}. Check the pull request before retrying.`, {
      cause,
    });
  } finally {
    for (const key of keys) this.pendingPullRequestEntryWrites.delete(key);
  }
}

export async function withReviewerRequest<T>(
  this: GitHubManager,
  connection: SyncConnection,
  repository: string,
  number: number,
  reviewer: { login: string; id: number },
  identity: { nodeId?: string; restId?: number },
  request: () => Promise<T>,
): Promise<T> {
  const scope = [
    gitHubWorkItemOrigin(connection.hostUrl || "https://github.com"),
    reviewer.login.includes("/"),
    reviewer.id,
  ];
  const keys = gitHubPullRequestLockKeys(scope, repository, number, identity);
  if (keys.some((key) => this.pendingReviewerRequests.has(key)))
    throw new Error("A request for this reviewer is already in progress.");
  for (const key of keys) this.pendingReviewerRequests.add(key);
  try {
    return await request();
  } finally {
    for (const key of keys) this.pendingReviewerRequests.delete(key);
  }
}

export function validRequestedReviewers(
  this: GitHubManager,
  requested: unknown,
  isTeam: boolean,
): requested is Array<{ id: number; login?: string; slug?: string }> {
  const key = isTeam ? "slug" : "login";
  return (
    Array.isArray(requested) &&
    requested.every((entry: unknown) => {
      const row = entry as Record<string, unknown> | null;
      const name = row?.[key];
      const id = row?.id;
      return (
        typeof name === "string" &&
        name.trim().length > 0 &&
        typeof id === "number" &&
        Number.isSafeInteger(id) &&
        id > 0
      );
    })
  );
}

export function workspaceReviewerPending(
  this: GitHubManager,
  requested: unknown,
  reviewer: { login: string; id: number },
): boolean | null {
  const teamSlug = reviewer.login.split("/")[1];
  if (!this.validRequestedReviewers(requested, Boolean(teamSlug))) return null;
  const expectedName = (teamSlug || reviewer.login).toLowerCase();
  const matches = requested.filter((entry) => {
    const name = teamSlug ? entry.slug : entry.login;
    return entry.id === reviewer.id || name?.toLowerCase() === expectedName;
  });
  if (!matches.length) return false;
  const [match] = matches;
  const name = teamSlug ? match?.slug : match?.login;
  return matches.length === 1 && match?.id === reviewer.id && name?.toLowerCase() === expectedName ? true : null;
}

export async function inspectWorkspaceReviewRequest(
  this: GitHubManager,
  connection: SyncConnection,
  token: string,
  owner: string,
  repo: string,
  number: number,
  login: string,
) {
  const api = this.api as ReturnType<typeof createGitHubApi>;
  const signal = AbortSignal.timeout(6000);
  const connectionRevision = this.getConnectionScopeRevision(connection.id);
  const observeAuthentication = this.observeAuthentication(connection, token);
  const [organization, teamSlug] = login.split("/");
  if (teamSlug && organization.toLowerCase() !== owner.toLowerCase())
    throw new Error("Choose a team from the GitHub organization that owns this repository.");
  const [pr, reviewer] = await this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
    observeAuthentication(() =>
      Promise.all([
        api.getPullRequest(connection, token, owner, repo, number, signal),
        teamSlug
          ? api.getPullRequestTeamReviewerPermission(connection, token, owner, repo, teamSlug, signal)
          : api.getPullRequestReviewerPermission(connection, token, owner, repo, login, signal),
      ]),
    ),
  );
  signal.throwIfAborted();
  if (this.getConnectionScopeRevision(connection.id) !== connectionRevision) {
    throw new Error("The GitHub connection changed while verifying the reviewer.");
  }
  if (
    !matchesGitHubPullRequest(pr, `${owner}/${repo}`, number) ||
    pr.state !== "open" ||
    hasGitHubMergeEvidence(pr) ||
    typeof pr.id !== "number" ||
    !Number.isSafeInteger(pr.id) ||
    pr.id <= 0
  )
    throw new Error("GitHub did not verify the open pull request.");
  const author = pr.user as { login?: unknown; id?: number } | null;
  if (
    !teamSlug &&
    (typeof author?.login !== "string" ||
      author.login.toLowerCase() === login.toLowerCase() ||
      (reviewer && author.id === reviewer.id))
  )
    throw new Error("Choose a reviewer other than the pull request author.");
  if (!reviewer) throw new Error("GitHub did not verify write permission for that reviewer.");
  const nodeId = typeof pr.node_id === "string" && pr.node_id ? pr.node_id : undefined;
  return { id: pr.id, nodeId, reviewer, revision: this.workspaceReviewRevision(pr) };
}

export function workspaceReviewRevision(
  this: GitHubManager,
  pr: Record<string, unknown>,
): Array<[string, string, string, number?]> {
  return [pr.head, pr.base].map((entry) => {
    const ref = entry as { sha?: unknown; ref?: unknown; repo?: { full_name?: unknown; id?: unknown } } | undefined;
    if (
      typeof ref?.sha !== "string" ||
      !/^[a-f\d]{40}$/i.test(ref.sha) ||
      typeof ref.ref !== "string" ||
      typeof ref.repo?.full_name !== "string"
    )
      throw new Error("GitHub did not verify the pull request revision.");
    const repositoryId = ref.repo.id;
    return typeof repositoryId === "number" && Number.isSafeInteger(repositoryId) && repositoryId > 0
      ? [ref.sha, ref.ref, ref.repo.full_name, repositoryId]
      : [ref.sha, ref.ref, ref.repo.full_name];
  });
}

export function matchesWorkspaceReviewRevision(
  this: GitHubManager,
  pr: Record<string, unknown>,
  revision: Array<[string, string, string, number?]>,
): boolean {
  if (revision.length !== 2) return false;
  return [pr.head, pr.base].every((entry, index) => {
    const expected = revision[index];
    const ref = entry as { sha?: unknown; ref?: unknown; repo?: { full_name?: unknown; id?: unknown } } | undefined;
    return (
      expected !== undefined &&
      ref?.sha === expected[0] &&
      ref.ref === expected[1] &&
      typeof ref.repo?.full_name === "string" &&
      ref.repo.full_name.toLowerCase() === expected[2].toLowerCase() &&
      (expected[3] === undefined || ref.repo.id === expected[3])
    );
  });
}

export async function requestWorkspacePullRequestReview(
  this: GitHubManager,
  connection: SyncConnection,
  token: string,
  owner: string,
  repo: string,
  number: number,
  target: {
    id: number;
    nodeId?: string;
    reviewer: { login: string; id: number };
    revision: Array<[string, string, string, number?]>;
  },
  assertCurrent: () => void,
): Promise<void> {
  const api = this.api as ReturnType<typeof createGitHubApi>;
  const repository = `${owner}/${repo}`;
  const { reviewer } = target;
  const isTeam = reviewer.login.includes("/");
  const observe = async (signal = AbortSignal.timeout(6000)) => {
    let complete = true;
    const pending = await api.listRequestedReviewers(
      connection,
      token,
      owner,
      repo,
      number,
      () => {
        complete = false;
      },
      signal,
    );
    signal.throwIfAborted();
    const requested = isTeam ? pending?.teams : pending?.users;
    const pendingReviewer = this.workspaceReviewerPending(requested, reviewer);
    if (!complete || pendingReviewer === null) throw new Error("GitHub did not return the complete reviewer requests.");
    return pendingReviewer;
  };
  const verifyTarget = async (expected = target, signal = AbortSignal.timeout(6000)) => {
    const pr = await api.getPullRequest(connection, token, owner, repo, number, signal);
    signal.throwIfAborted();
    if (
      !matchesGitHubPullRequest(pr, repository, number) ||
      pr.state !== "open" ||
      hasGitHubMergeEvidence(pr) ||
      pr.id !== expected.id ||
      (expected.nodeId !== undefined && pr.node_id !== expected.nodeId) ||
      !this.matchesWorkspaceReviewRevision(pr, expected.revision)
    ) {
      throw new Error("The pull request changed. Verify the review request again.");
    }
    const author = pr.user as { login?: unknown; id?: unknown } | undefined;
    if (!isTeam && (author?.id === reviewer.id || isGitHubPullRequestAuthor(author, reviewer.login))) {
      throw new Error("Choose a reviewer other than the pull request author.");
    }
    assertCurrent();
    return {
      ...expected,
      nodeId: typeof pr.node_id === "string" && pr.node_id ? pr.node_id : undefined,
      revision: this.workspaceReviewRevision(pr),
    };
  };
  const auditContext = { connectionId: connection.id, userInitiated: true, operationId: randomUUID() };
  await this.withReviewerRequest(
    connection,
    repository,
    number,
    reviewer,
    { nodeId: target.nodeId, restId: target.id },
    () =>
      this.requestAuditContext.run(auditContext, async () => {
        const deadline = AbortSignal.timeout(15_000);
        const alreadyPending = await observe(AbortSignal.any([deadline, AbortSignal.timeout(6000)]));
        assertCurrent();
        const pinned = await verifyTarget(target, AbortSignal.any([deadline, AbortSignal.timeout(6000)]));
        if (alreadyPending) return;
        let cause: unknown;
        let response: Record<string, unknown> | null;
        const submissionDeadline = AbortSignal.any([deadline, AbortSignal.timeout(12_000)]);
        try {
          response = await api.requestPullRequestReviewer(
            connection,
            token,
            owner,
            repo,
            number,
            reviewer.login,
            false,
            submissionDeadline,
          );
          submissionDeadline.throwIfAborted();
        } catch (error) {
          if (error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408)
            throw error;
          response = null;
          cause = error;
        }
        assertCurrent();
        if (
          matchesGitHubPullRequest(response, repository, number) &&
          response.id === pinned.id &&
          (pinned.nodeId === undefined || response.node_id === pinned.nodeId) &&
          response.state === "open" &&
          !hasGitHubMergeEvidence(response) &&
          this.matchesWorkspaceReviewRevision(response, pinned.revision) &&
          this.workspaceReviewerPending(isTeam ? response.requested_teams : response.requested_reviewers, reviewer)
        ) {
          return;
        }
        if (
          await observe().catch((error: unknown) => {
            if (error instanceof GitHubHttpError && error.status === 401) throw error;
            return false;
          })
        ) {
          assertCurrent();
          await verifyTarget(pinned);
          return;
        }
        assertCurrent();
        throw new Error("GitHub did not confirm the review request. Check the pull request before retrying.", {
          cause,
        });
      }),
  );
}
