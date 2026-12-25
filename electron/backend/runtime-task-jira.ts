import {
  assertNever,
  isProviderInboxKind,
  providerFromWorkspaceKind,
  requireReviewProvider,
  type ReviewSettingsKey,
  type ReviewWorkspaceKind,
} from "../shared/review-providers.js";
import type { GitLabRepoIdentityOptions } from "./jira/jira-repo-identity.js";
import { JiraRequestError } from "./jira/jira-manager.js";
import type { JiraIssueRef } from "../shared/types/task.js";
import type { JiraIssue } from "./jira/jira-workspace-context.js";

/**
 * Task create/start answer over the mobile relay, which cancels a request whose response has not started within
 * 30 s. All Jira lookups of one request share this budget so the worktree work that follows still fits.
 */
export const JIRA_TASK_LOOKUP_BUDGET_MS = 10_000;

export async function withinJiraLookupBudget<T>(work: Promise<T>, deadlineAt: number): Promise<T> {
  const remaining = deadlineAt - Date.now();
  const expired = () => new JiraRequestError("network", "Jira did not answer within the time limit. Try again.");
  if (remaining <= 0) {
    void work.catch(() => undefined);
    throw expired();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(expired()), remaining);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    void work.catch(() => undefined);
  }
}

/**
 * What only the runtime itself can ask of `createTaskWorkspace` — never reachable from a client,
 * whose requests carry two arguments.
 */
export interface InternalTaskCreate {
  /** Ids reserved and persisted by the operation that is creating this task. */
  reservedIds: { workspaceId: string; taskId: string };
  /** The worktree already exists; only record it on the task instead of creating it. */
  worktreeCreated?: boolean;
  /** Runtime-only Jira opt-in inherited from an automation parent. */
  jiraMcpEnabled?: boolean;
  /** Runtime-only GitHub tools opt-in inherited from an automation parent. */
  githubMcpEnabled?: boolean;
  gitlabMcpEnabled?: boolean;
  giteaMcpEnabled?: boolean;
  automationParent?: { id: string; profileId: string; cwd: string; updatedAt: string };
  /** Runs once TASK.md is on disk and before the workspace is saved (e.g. source snapshots). */
  afterFilesWritten?: (workspace: { cwd: string; task: { taskId: string } }) => Promise<void>;
}

export interface JiraTaskPreviewInput {
  refs: JiraIssueRef[];
  repo: {
    provider: JiraPreviewRepoProvider;
    connectionId: string;
    repoId: string;
    repoName: string;
    remoteUrl: string;
    cwd: string;
    projectId?: string;
  };
  baseBranch: string;
  branch: string;
  checkoutMode: string;
  taskConfig: { description: string; selectedFields?: string[]; [key: string]: unknown };
}

/** Workspace-kind vocabulary of the repository provider (`azure` is Azure DevOps). */
type JiraPreviewRepoProvider = ReviewWorkspaceKind;
/** The `settings.integrations` key of a repository provider, from the registry. */
export function jiraPreviewSettingsKey(kind: JiraPreviewRepoProvider): ReviewSettingsKey {
  return requireReviewProvider(providerFromWorkspaceKind(kind)).settingsKey;
}
export function isJiraPreviewRepoProvider(value: unknown): value is JiraPreviewRepoProvider {
  return isProviderInboxKind(value);
}

/**
 * The repository name the preview records and re-checks: Azure DevOps the repository name, GitHub
 * `owner/name`, GitLab the project's current path (its numeric id is the identity; a rename or transfer since
 * the picker loaded it must refuse the preview, on the safe side).
 */
export function jiraPreviewRepoName(provider: JiraPreviewRepoProvider, repo: JiraPreviewRepository): string {
  switch (provider) {
    case "azure":
      return String(repo.name);
    case "github":
      return `${repo.owner}/${repo.name}`;
    case "gitea":
    case "gitlab":
      return String(repo.fullName ?? "");
    default:
      return assertNever(provider);
  }
}

/** What a changed repository name means: GitHub's `owner/name` is the identity itself, so it is gone. */
export const JIRA_PREVIEW_REPO_NAME_MISMATCH: Record<JiraPreviewRepoProvider, string> = {
  azure: "Selected repository changed.",
  github: "Selected repository is no longer available.",
  gitlab: "Selected repository changed.",
  gitea: "Selected repository changed.",
};

interface JiraPreviewRepository {
  id: string;
  owner?: string;
  name: string;
  /** GitLab: the `path_with_namespace`; `name` is the project's display name there. */
  fullName?: string;
  remoteUrl: string;
  defaultBranch?: string;
}

interface JiraPreviewBranch {
  name?: string;
  displayName?: string;
}
type JiraPreviewBranches = string | JiraPreviewBranch;
interface JiraProviderConnection {
  id: string;
  hostUrl?: string;
  sshHost?: string;
  enabled?: boolean;
  profileId?: string;
}
export interface JiraProviderSettings {
  connections?: JiraProviderConnection[];
}
interface JiraPreparedIssue {
  ref: JiraIssueRef;
  fields: Record<string, unknown>;
}
type JiraPreparedRepo = JiraTaskPreviewInput["repo"] & { projectId?: string };
export interface JiraPreparedPayload {
  refs: JiraIssueRef[];
  repo: JiraPreparedRepo;
  baseBranch: string;
  branch: string;
  checkoutMode: string;
  taskConfig: JiraTaskPreviewInput["taskConfig"];
  issues: JiraPreparedIssue[];
}
export interface JiraTaskPreviewRuntime {
  jiraGetIssue(
    input: { connectionId: string; issueId: string },
    windowId?: string,
  ): Promise<JiraIssue & { description?: string }>;
  jiraRemoteGetIssue(
    input: { connectionId: string; issueId: string },
    profileId: string,
  ): Promise<(JiraIssue & { description?: string }) | null>;
  jiraListComments?(input: { ref: JiraIssueRef }, windowId?: string): Promise<unknown>;
  githubQuickFixListRepos(input: { connectionId: string }): Promise<{ repositories?: JiraPreviewRepository[] }>;
  azureQuickFixListRepositories(input: {
    connectionId: string;
    projectName?: string;
  }): Promise<{ repositories?: JiraPreviewRepository[] }>;
  githubQuickFixListBranches(input: {
    connectionId: string;
    owner?: string;
    repo: string;
  }): Promise<{ branches?: JiraPreviewBranches[] }>;
  azureQuickFixListBranches(input: {
    connectionId: string;
    projectName?: string;
    repositoryId: string;
  }): Promise<{ branches?: JiraPreviewBranches[] }>;
  /** GitLab repositories: `id` is the numeric project id, `fullName` the `path_with_namespace` (`name` is the display name). */
  gitlabQuickFixListRepos(input: {
    connectionId: string;
    search?: string;
  }): Promise<{ repositories?: JiraPreviewRepository[] }>;
  giteaQuickFixListRepos(
    input: { connectionId: string; search?: string },
    profileId: string,
  ): Promise<{ repositories?: JiraPreviewRepository[] }>;
  giteaQuickFixListBranches(
    input: { connectionId: string; repository: string },
    profileId: string,
  ): Promise<{ branches?: JiraPreviewBranches[] }>;
  gitlabQuickFixListBranches(input: {
    connectionId: string;
    projectId: string;
  }): Promise<{ branches?: JiraPreviewBranches[] }>;
}

/** Host, relative-URL prefix and SSH host of a GitLab connection, for comparing HTTPS and SSH remotes. */
function gitlabIdentityOptions(connection: JiraProviderConnection): GitLabRepoIdentityOptions | undefined {
  if (!connection.hostUrl) return undefined;
  try {
    const url = new URL(connection.hostUrl);
    return { host: url.hostname, pathPrefix: url.pathname, sshHost: connection.sshHost };
  } catch {
    return undefined;
  }
}

/** Per-provider facts `sameProviderRepository` needs beyond the remote URL; only GitLab has any. */
export function jiraRepoIdentityOptions(
  provider: JiraPreviewRepoProvider,
  connection: JiraProviderConnection,
): GitLabRepoIdentityOptions | undefined {
  switch (provider) {
    case "azure":
    case "github":
      return undefined;
    case "gitea":
    case "gitlab":
      return gitlabIdentityOptions(connection);
    default:
      return assertNever(provider);
  }
}

export async function listJiraPreviewRepos(
  runtime: JiraTaskPreviewRuntime,
  provider: JiraPreviewRepoProvider,
  input: { connectionId: string; profileId: string; projectId?: string; repoName?: string },
): Promise<{ repositories?: JiraPreviewRepository[] }> {
  switch (provider) {
    case "github":
      return runtime.githubQuickFixListRepos({ connectionId: input.connectionId });
    case "gitea":
      return runtime.giteaQuickFixListRepos(
        { connectionId: input.connectionId, search: input.repoName },
        input.profileId,
      );
    case "gitlab":
      return runtime.gitlabQuickFixListRepos({ connectionId: input.connectionId, search: input.repoName });
    case "azure":
      return runtime.azureQuickFixListRepositories({ connectionId: input.connectionId, projectName: input.projectId });
  }
}

export async function listJiraPreviewBranches(
  runtime: JiraTaskPreviewRuntime,
  provider: JiraPreviewRepoProvider,
  input: { connectionId: string; profileId: string; projectId?: string },
  repo: JiraPreviewRepository,
): Promise<{ branches?: JiraPreviewBranches[] }> {
  switch (provider) {
    case "github":
      return runtime.githubQuickFixListBranches({
        connectionId: input.connectionId,
        owner: repo.owner,
        repo: repo.name,
      });
    case "gitea":
      return runtime.giteaQuickFixListBranches(
        { connectionId: input.connectionId, repository: String(repo.fullName) },
        input.profileId,
      );
    case "gitlab":
      return runtime.gitlabQuickFixListBranches({ connectionId: input.connectionId, projectId: String(repo.id) });
    case "azure":
      return runtime.azureQuickFixListBranches({
        connectionId: input.connectionId,
        projectName: input.projectId,
        repositoryId: repo.id,
      });
  }
}
