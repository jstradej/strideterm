import type { ReviewProviderId } from "./review-providers.js";

export type AutomationEventSource = ReviewProviderId | "jira";

/** Only metadata is carried into an automation; event bodies are fetched separately by the agent. */
export interface AutomationEvent {
  id: string;
  detectedAt: string;
  source: AutomationEventSource;
  kind: AutomationEventKind;
  profileId: string;
  connectionId: string;
  pr?: {
    prKey: string;
    repositoryName: string;
    pullRequestNumber: number;
    title: string;
    webUrl: string;
    headSha: string;
    /** `observer`: an assigned, watched-repository or followed PR the user neither authored nor reviews. */
    role: "author" | "reviewer" | "observer";
    targetBranch?: string;
    draft: boolean;
  };
  /** Metadata only. The agent reads the issue body with the provider's issue tool. */
  issue?: {
    /** Host of the connection, for example `github.com`. */
    host: string;
    repositoryName: string;
    number: number;
    title: string;
    webUrl: string;
    /** Current label names when the event was observed. */
    labels: string[];
    state: "open" | "closed";
    /** Login of the user who caused the event, when the provider reports one. */
    actor?: string;
    /** `issue-labeled`: the label that was added. */
    label?: string;
    /** `issue-assigned`: the login that was assigned. */
    assignee?: string;
  };
  jira?: { issueId: string; issueKey: string; queryId: string };
  check?: { checkId: string; name: string; result: string };
}

const EVENT_CATALOG = [
  {
    kind: "pr-new",
    label: "Pull request added",
    sources: ["azure-devops", "github", "gitlab", "gitea"],
    restrictions: "Azure DevOps: reviewer only; GitLab: reviewer or assignee",
  },
  { kind: "pr-ready", label: "Pull request ready", sources: ["azure-devops", "github", "gitlab", "gitea"] },
  {
    kind: "pr-new-comment",
    label: "Pull request comment",
    sources: ["azure-devops", "github", "gitlab", "gitea"],
    restrictions: "Own comments and GitLab system notes are excluded",
  },
  { kind: "pr-vote-changed", label: "Review vote changed", sources: ["azure-devops", "github", "gitlab", "gitea"] },
  {
    kind: "pr-source-updated",
    label: "Pull request source updated",
    sources: ["azure-devops", "github", "gitlab", "gitea"],
    restrictions: "GitHub: reviewer or followed PRs; GitLab: merge requests you did not author",
  },
  {
    kind: "pr-merge-status-changed",
    label: "Merge status changed",
    sources: ["azure-devops", "gitlab"],
    restrictions: "Author only",
  },
  {
    kind: "pr-checks-failed",
    label: "Checks failed",
    sources: ["github", "gitlab", "gitea"],
    restrictions: "GitHub: authored or followed PRs; GitLab: author only; Gitea: author or followed PRs",
  },
  {
    kind: "pr-checks-passed",
    label: "Checks passed",
    sources: ["github", "gitlab", "gitea"],
    restrictions: "GitHub and Gitea: followed PRs; GitLab: same-commit result change",
  },
  { kind: "pr-check-finished", label: "Check finished", sources: ["azure-devops", "github", "gitlab", "gitea"] },
  { kind: "pr-merged", label: "Pull request merged", sources: ["azure-devops", "github", "gitlab", "gitea"] },
  { kind: "pr-closed", label: "Pull request closed", sources: ["azure-devops", "github", "gitlab", "gitea"] },
  { kind: "issue-new", label: "Issue opened", sources: ["github", "gitlab", "gitea"] },
  {
    kind: "issue-labeled",
    label: "Issue labelled",
    sources: ["github", "gitlab", "gitea"],
    restrictions: "Labels filter matches the added label",
  },
  { kind: "issue-assigned", label: "Issue assigned", sources: ["github", "gitlab", "gitea"] },
  { kind: "issue-new-comment", label: "Issue comment", sources: ["github", "gitlab", "gitea"] },
  { kind: "issue-closed", label: "Issue closed", sources: ["github", "gitlab", "gitea"] },
  { kind: "issue-reopened", label: "Issue reopened", sources: ["github", "gitlab", "gitea"] },
  { kind: "jira-issue-added", label: "Jira issue added", sources: ["jira"] },
  { kind: "jira-issue-removed", label: "Jira issue removed", sources: ["jira"] },
  { kind: "jira-issue-changed", label: "Jira issue changed", sources: ["jira"] },
] as const satisfies ReadonlyArray<{
  kind: string;
  label: string;
  sources: readonly AutomationEventSource[];
  restrictions?: string;
}>;

export type AutomationEventKind = (typeof EVENT_CATALOG)[number]["kind"];
export const AUTOMATION_EVENT_CATALOG: ReadonlyArray<{
  kind: AutomationEventKind;
  label: string;
  sources: readonly AutomationEventSource[];
  restrictions?: string;
}> = EVENT_CATALOG;
export const AUTOMATION_EVENT_KINDS = EVENT_CATALOG.map((event) => event.kind) as [
  AutomationEventKind,
  ...AutomationEventKind[],
];

export function isRepositoryIssueEventKind(kind: AutomationEventKind): boolean {
  return kind.startsWith("issue-");
}

export function isIssueRepositoryForSource(source: AutomationEventSource, repository: string): boolean {
  const parts = repository.split("/");
  if (!parts.every((part) => /^[A-Za-z0-9_.-]+$/u.test(part) && part !== "." && part !== "..")) return false;
  switch (source) {
    case "github":
    case "gitea":
      return parts.length === 2;
    case "gitlab":
      return parts.length >= 2;
    default:
      return false;
  }
}

/** Whether a GitHub connection's owner and repository filters allow it to read `owner/repository` (case-insensitive). */
export function githubConnectionAllowsRepository(
  connection: { repositoryFilters?: string[]; ownerFilters?: string[] },
  repositoryName: string,
): boolean {
  const repository = repositoryName.toLowerCase();
  const owner = repository.split("/")[0];
  return (
    (!connection.repositoryFilters?.length ||
      connection.repositoryFilters.some((name) => typeof name === "string" && name.toLowerCase() === repository)) &&
    (!connection.ownerFilters?.length ||
      connection.ownerFilters.some((name) => typeof name === "string" && name.toLowerCase() === owner))
  );
}
