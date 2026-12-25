import type { GitHubManager } from "./github-manager.js";
import type { SavedGitHubProject } from "../shared/github-project.js";
import type { GitHubIssueStatusOption } from "../shared/github-issue.js";
import { mergeGitHubIssueStatuses } from "./github-issue-status.js";
import { createHash, randomUUID } from "node:crypto";
import { createGitHubIssueFeed, type GitHubIssueFeed } from "./automations/github-issue-activity.js";
import { createGitHubApi, GitHubHttpError } from "./github-api.js";
import { isGitHubAuthenticationFailure } from "./github-http-error.js";

export function updateProjectAttachments(
  this: GitHubManager,
  connectionId: string,
  projects: SavedGitHubProject[],
): void {
  this.setSnapshot({
    ...this.snapshot,
    connections: this.snapshot.connections.map((item) => (item.id === connectionId ? { ...item, projects } : item)),
  });
}

export function attachProject(
  this: GitHubManager,
  ...args: Parameters<ReturnType<typeof createGitHubApi>["attachProject"]>
) {
  return this.requestAuditContext.run({ connectionId: args[0].id || "", userInitiated: true }, () =>
    (this.api as ReturnType<typeof createGitHubApi>).attachProject(...args),
  );
}

export function getActionsCatalog(
  this: GitHubManager,
  ...args: Parameters<ReturnType<typeof createGitHubApi>["getActionsCatalog"]>
) {
  return this.requestAuditContext.run({ connectionId: args[0].id || "", userInitiated: true }, () =>
    (this.api as ReturnType<typeof createGitHubApi>).getActionsCatalog(...args),
  );
}

export async function prepareActionsCommand(
  this: GitHubManager,
  ...args: Parameters<ReturnType<typeof createGitHubApi>["prepareActionsCommand"]>
) {
  const auditContext = { connectionId: args[0].id || "", userInitiated: true, operationId: randomUUID() };
  const plan = await this.requestAuditContext.run(auditContext, () =>
    (this.api as ReturnType<typeof createGitHubApi>).prepareActionsCommand(...args),
  );
  return {
    ...plan,
    submit: (assertCurrent?: () => void, onAuthenticationFailure?: (error: GitHubHttpError) => Promise<void>) =>
      this.requestAuditContext.run(auditContext, () => plan.submit(assertCurrent, onAuthenticationFailure)),
  };
}

export function getActionsJobLog(
  this: GitHubManager,
  ...args: Parameters<ReturnType<typeof createGitHubApi>["getActionsJobLog"]>
) {
  return this.requestAuditContext.run({ connectionId: args[0].id || "", userInitiated: true }, () =>
    (this.api as ReturnType<typeof createGitHubApi>).getActionsJobLog(...args),
  );
}

export function getProjectBoard(
  this: GitHubManager,
  ...args: Parameters<ReturnType<typeof createGitHubApi>["getProjectBoard"]>
) {
  return this.requestAuditContext.run({ connectionId: args[0].id || "", userInitiated: true }, () =>
    (this.api as ReturnType<typeof createGitHubApi>).getProjectBoard(...args),
  );
}

export function verifyProjectDraftCard(
  this: GitHubManager,
  ...args: Parameters<ReturnType<typeof createGitHubApi>["verifyProjectDraftCard"]>
) {
  return this.requestAuditContext.run({ connectionId: args[0].id || "", userInitiated: true }, () =>
    (this.api as ReturnType<typeof createGitHubApi>).verifyProjectDraftCard(...args),
  );
}

export function setProjectCardField(
  this: GitHubManager,
  ...args: Parameters<ReturnType<typeof createGitHubApi>["setProjectCardField"]>
) {
  return this.requestAuditContext.run(
    { connectionId: args[0].id || "", userInitiated: true, operationId: randomUUID() },
    () => (this.api as ReturnType<typeof createGitHubApi>).setProjectCardField(...args),
  );
}

export function createIssue(
  this: GitHubManager,
  ...args: Parameters<ReturnType<typeof createGitHubApi>["createIssue"]>
) {
  return this.requestAuditContext.run(
    { connectionId: args[0].id || "", userInitiated: true, operationId: randomUUID() },
    () => (this.api as ReturnType<typeof createGitHubApi>).createIssue(...args),
  );
}

export function updateIssue(
  this: GitHubManager,
  ...args: Parameters<ReturnType<typeof createGitHubApi>["updateIssue"]>
) {
  return this.requestAuditContext.run(
    { connectionId: args[0].id || "", userInitiated: true, operationId: randomUUID() },
    () => (this.api as ReturnType<typeof createGitHubApi>).updateIssue(...args),
  );
}

export function setIssueStatus(
  this: GitHubManager,
  ...args: Parameters<ReturnType<typeof createGitHubApi>["setIssueStatus"]>
) {
  return this.requestAuditContext.run(
    { connectionId: args[0].id || "", userInitiated: true, operationId: randomUUID() },
    () => (this.api as ReturnType<typeof createGitHubApi>).setIssueStatus(...args),
  );
}

export function fetchIssueAttachment(
  this: GitHubManager,
  ...args: Parameters<ReturnType<typeof createGitHubApi>["fetchIssueAttachment"]>
) {
  return this.requestAuditContext.run({ connectionId: args[0].id || "", userInitiated: true }, () =>
    (this.api as ReturnType<typeof createGitHubApi>).fetchIssueAttachment(...args),
  );
}

/**
 * The repositories the account can reach (`GET /user/repos`, up to 100 pages), cached for ten minutes per
 * connection and token. The owner list and the agent's repository list read the same endpoint, so they share
 * this one read; callers filter the result and must not mutate it.
 */
export async function readUserRepositories(
  this: GitHubManager,
  connection: Parameters<ReturnType<typeof createGitHubApi>["listUserRepos"]>[0],
  token: string,
  fresh = false,
): Promise<unknown[]> {
  const key = connection.id || "";
  // A digest, so the cache keeps no second copy of the token; a new token reads the repositories again.
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const cached = this.userRepositoryCache.get(key);
  if (!fresh && cached && cached.tokenHash === tokenHash && Date.now() - cached.readAt < 10 * 60_000)
    return cached.repositories;
  const repositories = await this.requestAuditContext.run({ connectionId: key, userInitiated: true }, () =>
    (this.api as ReturnType<typeof createGitHubApi>).listUserRepos(connection, token),
  );
  this.userRepositoryCache.set(key, { readAt: Date.now(), tokenHash, repositories });
  return repositories;
}

/**
 * The owners of the repositories the account can reach, most recently pushed first, so an unscoped issue search
 * stays within them instead of all of GitHub.
 */
export async function listAccountRepositoryOwners(
  this: GitHubManager,
  connection: Parameters<ReturnType<typeof createGitHubApi>["listUserRepos"]>[0],
  token: string,
): Promise<Array<{ login: string; organization: boolean }>> {
  const repos = (await this.readUserRepositories(connection, token)) as Array<{
    owner?: { login?: string; type?: string };
  }>;
  const owners = new Map<string, { login: string; organization: boolean }>();
  for (const repo of repos) {
    const login = repo.owner?.login || "";
    if (login && !owners.has(login.toLowerCase())) {
      owners.set(login.toLowerCase(), { login, organization: repo.owner?.type === "Organization" });
    }
  }
  // A search URL with hundreds of qualifiers is refused; the most recently pushed owners matter most.
  return [...owners.values()].slice(0, 30);
}

/**
 * Label, milestone and user suggestions for the issue filters, merged over the given repositories. A repository
 * that cannot be read is skipped and reported as `partial`. Not cached here: the handler keeps the answer in the
 * persistent issue cache.
 */
export async function listIssueFilterOptions(
  this: GitHubManager,
  connection: Parameters<ReturnType<typeof createGitHubApi>["listUserRepos"]>[0],
  token: string,
  repositories: string[],
): Promise<{
  labels: string[];
  milestones: string[];
  users: string[];
  statuses?: GitHubIssueStatusOption[];
  partial?: true;
}> {
  const connectionId = connection.id || "";
  const results = await Promise.all(
    repositories.map(async (repository) => {
      const [owner = "", name = ""] = repository.split("/");
      try {
        return await this.requestAuditContext.run({ connectionId, userInitiated: true }, () =>
          (this.api as ReturnType<typeof createGitHubApi>).listIssueFilterOptions(connection, token, owner, name),
        );
      } catch (error) {
        // The caller reports a rejected token; any other failure only thins the suggestions out.
        if (isGitHubAuthenticationFailure(error)) throw error;
        return undefined;
      }
    }),
  );
  const merged = {
    labels: new Map<string, string>(),
    milestones: new Map<string, string>(),
    users: new Map<string, string>(),
  };
  for (const options of results) {
    for (const kind of ["labels", "milestones", "users"] as const) {
      for (const value of options?.[kind] ?? []) {
        if (!merged[kind].has(value.toLowerCase())) merged[kind].set(value.toLowerCase(), value);
      }
    }
  }
  const sorted = (values: Map<string, string>) =>
    [...values.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  // Deduplicated by name over the repositories read, in GitHub's own order.
  const statuses = mergeGitHubIssueStatuses(results.map((options) => options?.statuses ?? []));
  return {
    labels: sorted(merged.labels),
    milestones: sorted(merged.milestones),
    users: sorted(merged.users),
    ...(statuses.length && { statuses }),
    ...((results.includes(undefined) || results.some((options) => options?.statusesFailed)) && {
      partial: true as const,
    }),
  };
}

export function searchIssues(
  this: GitHubManager,
  ...args: Parameters<ReturnType<typeof createGitHubApi>["searchIssues"]>
) {
  return this.requestAuditContext.run({ connectionId: args[0].id || "", userInitiated: true }, () =>
    (this.api as ReturnType<typeof createGitHubApi>).searchIssues(...args),
  );
}

export function setIssuePollConnections(
  this: GitHubManager,
  connections: Array<{ id: string; profileId?: string }>,
): void {
  this.issuePollConnections = connections;
}

/**
 * Read-only issue activity of one repository for automation triggers. This is background polling, not a
 * user action, and only metadata leaves the API layer. The caller supplies the connection and token because
 * the manager's own snapshot only holds connections of profiles that are open in a window, while automations
 * keep running for the others.
 */
export function issueActivityFeed(
  this: GitHubManager,
  connection: { id: string; profileId?: string; apiBaseUrl?: string; hostUrl?: string },
  token: string,
  owner: string,
  repo: string,
): GitHubIssueFeed {
  const api = this.api as ReturnType<typeof createGitHubApi>;
  return createGitHubIssueFeed(api, connection, token, owner, repo, (operation) =>
    this.requestAuditContext.run({ connectionId: connection.id, userInitiated: false }, operation),
  );
}
