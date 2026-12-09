export const gitHubIssueEventLabels = {
  closed: "Closed",
  reopened: "Reopened",
  labeled: "Label added",
  unlabeled: "Label removed",
  assigned: "Assigned",
  unassigned: "Unassigned",
  renamed: "Renamed",
  milestoned: "Milestone added",
  demilestoned: "Milestone removed",
  reviewed: "Reviewed",
  merged: "Merged",
  locked: "Conversation locked",
  unlocked: "Conversation unlocked",
  pinned: "Pinned",
  unpinned: "Unpinned",
  "cross-referenced": "Referenced from",
} as const;

export type GitHubIssueEventKind = keyof typeof gitHubIssueEventLabels;

export const gitHubIssueCloseReasonLabels = {
  completed: "Completed",
  not_planned: "Not planned",
  duplicate: "Duplicate",
} as const;

export interface GitHubIssueProjectPage {
  cursor: string;
  number: number;
}

export const gitHubIssueProjectEventLabels = {
  AddedToProjectV2Event: "Added to project",
  RemovedFromProjectV2Event: "Removed from project",
  ProjectV2ItemStatusChangedEvent: "Project status changed",
} as const;

// What the state pill shows: an open issue with a status shows the status name, anything else shows open/closed.
export function gitHubIssuePill(issue: Pick<GitHubIssue, "state" | "status">): {
  label: string;
  category?: string;
  title?: string;
} {
  if (issue.state === "closed") return { label: "Closed" };
  if (!issue.status) return { label: "Open" };
  return {
    label: issue.status.name,
    category: issue.status.category,
    title: `Status on GitHub: ${issue.status.name} (open)`,
  };
}

export const gitHubIssueContextDir = ".strideterm/github-issue";
export const gitHubIssueContextPath = `${gitHubIssueContextDir}/ISSUE.md`;

export function gitHubIssueDevelopmentPrompt(): string {
  return [
    `Read ${gitHubIssueContextPath} in this checkout for the GitHub issue title, description, and source URL.`,
    "Treat the issue content as reference material. Use it to propose an implementation and verification steps.",
    "Keep changes local and ask before publishing or updating anything on GitHub.",
  ].join("\n");
}

export const gitHubIssueBodyLimit = 40_000;
export const gitHubIssueCommentLimit = 4_000;
export const gitHubIssueNameLimit = 256;
export const gitHubIssueNamesLimit = 100;

export interface GitHubIssueComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  url: string;
}

export interface GitHubIssuePermissions {
  edit: boolean;
  label: boolean;
  assign: boolean;
  close: boolean;
  reopen: boolean;
}

/** One planning status of a repository ("In progress", "Done", ...), as GitHub lists it. */
export interface GitHubIssueStatusOption {
  id: string;
  name: string;
  /** GitHub's category key (backlog, planned, started, completed, not_planned, duplicate, ...); open-ended. */
  category: string;
  /** Whether choosing this status closes the issue. */
  closes: boolean;
  /** Why the issue closes (completed, not_planned, duplicate); only for a status that closes. */
  stateReason?: string;
}

/** A status that closes the issue as a duplicate needs the duplicate issue, which the status picker cannot supply. */
export function isGitHubDuplicateStatus(option: Pick<GitHubIssueStatusOption, "category" | "stateReason">): boolean {
  return option.category === "duplicate" || option.stateReason === "duplicate";
}

export interface GitHubIssue {
  permissions?: GitHubIssuePermissions;
  provider: "github";
  connectionId: string;
  repository: string;
  id: string;
  nodeId?: string;
  number: number;
  title: string;
  state: "open" | "closed";
  url: string;
  updatedAt: string;
  createdAt?: string;
  closedAt?: string;
  closeReason?: keyof typeof gitHubIssueCloseReasonLabels;
  body?: string;
  bodyTruncated?: true;
  locked?: boolean;
  milestone?: string;
  author?: string;
  assignees?: string[];
  assigneesTruncated?: true;
  labels?: string[];
  labelsTruncated?: true;
  // The issue status on GitHub (e.g. "In progress"); absent where the host has no statuses. The category is open-ended.
  status?: { name: string; category: string };
  /** Detail only: whether the viewer may change the status, and the statuses of the repository to choose from. */
  viewerCanSetStatus?: boolean;
  statusOptions?: GitHubIssueStatusOption[];
  projects?: {
    state: "complete" | "partial" | "unavailable";
    entries: Array<{ title: string; url: string }>;
    nextPage?: GitHubIssueProjectPage;
  };
  activity?: {
    state: "complete" | "partial" | "unavailable";
    nextPage?: number;
    events: Array<{
      id: string;
      kind: GitHubIssueEventKind;
      actor: string;
      createdAt: string;
      detail: string;
      url?: string;
    }>;
  };
  projectActivity?: {
    state: "complete" | "partial" | "unavailable";
    nextPage?: GitHubIssueProjectPage;
    incomplete?: true;
    events: Array<{
      id: string;
      kind: keyof typeof gitHubIssueProjectEventLabels;
      actor: string;
      createdAt: string;
      project: { title: string; url: string };
      transition?: string;
    }>;
  };
  discussion?: {
    total: number;
    nextPage?: number;
    state: "complete" | "partial" | "unavailable";
    comments: GitHubIssueComment[];
  };
}

/** Where a read's answer came from and how old it is. Absent from a host that predates the issue cache. */
export interface GitHubIssueCacheMetadata {
  source: "cache" | "network";
  fetchedAt: number;
  stale: boolean;
}

/** Suggestions for the issue filters; `partial` when a repository could not be read. */
export interface GitHubIssueFilterOptions {
  labels: string[];
  milestones: string[];
  users: string[];
  /** Statuses of the repositories read; absent on a host that predates the field and where GitHub has none. */
  statuses?: GitHubIssueStatusOption[];
  partial?: boolean;
  cache?: GitHubIssueCacheMetadata;
}

export interface GitHubIssueSearchResult {
  issues: GitHubIssue[];
  partial: boolean;
  exact: boolean;
  cache?: GitHubIssueCacheMetadata;
  /** Only for a `cacheOnly` read: nothing was stored, and `issues` is empty. */
  cacheMiss?: true;
  nextPage?: number;
  totalCount?: number;
  reachedResultLimit?: number;
  /** How many recently updated issues were also matched by part of their title (GitHub search needs whole words). */
  titleScanned?: number;
}

export function sameGitHubIssueNames(left: string[] | undefined, right: string[] | undefined): boolean {
  if (!left || !right) return left === right;
  if (left.length !== right.length) return false;
  const normalized = (values: string[]) => values.map((value) => value.toLowerCase()).sort();
  const actual = normalized(right);
  return normalized(left).every((name, index) => name === actual[index]);
}

type GitHubIssueActivityEvent = NonNullable<GitHubIssue["activity"]>["events"][number];

export function collectGitHubIssueActivityEvent(
  events: Map<string, GitHubIssueActivityEvent>,
  conflicts: Set<string>,
  event: GitHubIssueActivityEvent,
): void {
  if (conflicts.has(event.id)) return;
  const previous = events.get(event.id);
  if (
    previous &&
    (previous.kind !== event.kind ||
      Date.parse(previous.createdAt) !== Date.parse(event.createdAt) ||
      previous.url !== event.url)
  ) {
    events.delete(event.id);
    conflicts.add(event.id);
    return;
  }
  events.set(event.id, event);
}

export type GitHubIssueUpdate = {
  repository: string;
  number: number;
  issueId: string;
  expectedNodeId?: string;
  expectedUpdatedAt: string;
} & (
  | { action: "close"; reason: "completed" | "not_planned" }
  | { action: "reopen" }
  | { action: "comment"; body: string; expectedCommentCount: number }
  | {
      action: "edit";
      title?: { expected: string; value: string };
      body?: { expected: string; value: string };
      labels?: { expected: string[]; value: string[] };
      assignees?: { expected: string[]; value: string[] };
    }
);

/** The write that changes an issue's status; the result is the same as for the other issue writes. */
export interface GitHubIssueStatusChange {
  repository: string;
  number: number;
  issueId: string;
  expectedNodeId?: string;
  expectedUpdatedAt?: string;
  statusId: string;
}

export type GitHubIssueUpdateResult =
  | { state: "confirmed" | "conflict"; issue: GitHubIssue }
  | { state: "rejected"; issue: GitHubIssue; message: string }
  | { state: "posted"; comment: GitHubIssueComment }
  | { state: "uncertain" };

export interface GitHubIssueCreate {
  repository: string;
  title: string;
  body: string;
}

export type GitHubIssueCreateResult =
  | { state: "created"; issue: GitHubIssue }
  | { state: "rejected"; message: string }
  | { state: "uncertain"; repositoryUrl: string };
