import type { AutomationEvent, AutomationEventKind } from "../../shared/automation-events.js";

/** Metadata about an issue. Bodies are never read into these types. */
export interface GitHubIssueActivityIssue {
  number: number;
  title: string;
  webUrl: string;
  state: "open" | "closed";
  createdAt: string;
  labels: string[];
  isPullRequest: boolean;
  author?: string;
}
export interface GitHubIssueActivityEvent {
  id: number;
  event: string;
  createdAt: string;
  issue: GitHubIssueActivityIssue;
  actor?: string;
  label?: string;
  assignee?: string;
}
export interface GitHubIssueActivityComment {
  id: number;
  createdAt: string;
  issueNumber: number;
  author?: string;
}
export interface GitHubIssueActivityMarkers {
  eventId: number;
  commentId: number;
  issueNumber: number;
}

/** What one repository poll needs from GitHub. `GitHubManager` provides it for a connection and repository. */
export interface GitHubIssueFeed {
  markers(): Promise<GitHubIssueActivityMarkers>;
  events(afterId: number): Promise<GitHubIssueActivityEvent[]>;
  comments(since: string, afterId: number): Promise<GitHubIssueActivityComment[]>;
  issuesSince(since: string): Promise<GitHubIssueActivityIssue[]>;
  issue(number: number): Promise<GitHubIssueActivityIssue | null>;
  /** Lists that stopped at the page limit during this feed's reads; filled by `createGitHubIssueFeed`. */
  readonly truncated?: Set<"events" | "comments" | "issues">;
}

/** The GitHub API methods that back a feed; `createGitHubApi` provides them. */
export interface GitHubIssueActivityApi<Connection> {
  readIssueActivityMarkers(
    c: Connection,
    token: string,
    owner: string,
    repo: string,
  ): Promise<GitHubIssueActivityMarkers>;
  listRepositoryIssueEvents(
    c: Connection,
    token: string,
    owner: string,
    repo: string,
    afterId: number,
    signal?: AbortSignal,
    onTruncated?: () => void,
  ): Promise<GitHubIssueActivityEvent[]>;
  listRepositoryIssueComments(
    c: Connection,
    token: string,
    owner: string,
    repo: string,
    since: string,
    afterId: number,
    signal?: AbortSignal,
    onTruncated?: () => void,
  ): Promise<GitHubIssueActivityComment[]>;
  listRepositoryIssuesSince(
    c: Connection,
    token: string,
    owner: string,
    repo: string,
    since: string,
    signal?: AbortSignal,
    onTruncated?: () => void,
  ): Promise<GitHubIssueActivityIssue[]>;
  getRepositoryIssueMetadata(
    c: Connection,
    token: string,
    owner: string,
    repo: string,
    number: number,
  ): Promise<GitHubIssueActivityIssue | null>;
}

/** Bind the API to one connection and repository. `wrap` lets the caller attach request-audit context. */
export function createGitHubIssueFeed<Connection>(
  api: GitHubIssueActivityApi<Connection>,
  connection: Connection,
  token: string,
  owner: string,
  repo: string,
  wrap: <T>(operation: () => Promise<T>) => Promise<T> = (operation) => operation(),
): GitHubIssueFeed {
  const truncated = new Set<"events" | "comments" | "issues">();
  return {
    truncated,
    markers: () => wrap(() => api.readIssueActivityMarkers(connection, token, owner, repo)),
    events: (afterId) =>
      wrap(() =>
        api.listRepositoryIssueEvents(connection, token, owner, repo, afterId, undefined, () =>
          truncated.add("events"),
        ),
      ),
    comments: (since, afterId) =>
      wrap(() =>
        api.listRepositoryIssueComments(connection, token, owner, repo, since, afterId, undefined, () =>
          truncated.add("comments"),
        ),
      ),
    issuesSince: (since) =>
      wrap(() =>
        api.listRepositoryIssuesSince(connection, token, owner, repo, since, undefined, () => truncated.add("issues")),
      ),
    issue: (number) => wrap(() => api.getRepositoryIssueMetadata(connection, token, owner, repo, number)),
  };
}

/**
 * Per-repository position. Ids are the dedupe key; `since` only bounds the list requests and trails the poll time
 * by {@link ISSUE_ACTIVITY_OVERLAP_MS} so that an item GitHub lists late is still seen on the next poll.
 */
export interface GitHubIssueCursor {
  since: string;
  eventId: number;
  commentId: number;
  issueNumber: number;
  seenActivity?: Record<string, string>;
}
export const ISSUE_ACTIVITY_OVERLAP_MS = 120_000;
const MAX_COMMENT_ISSUE_LOOKUPS = 10;

export interface GitHubIssueActivityScope {
  host: string;
  profileId: string;
  connectionId: string;
  repositoryName: string;
}

const EVENT_KINDS: Record<string, AutomationEventKind> = {
  labeled: "issue-labeled",
  assigned: "issue-assigned",
  closed: "issue-closed",
  reopened: "issue-reopened",
};
// Events inside one second are ordered by this rank: an issue exists before it is labelled, labelled before
// it is discussed, and so on. Ties within one source fall back to the numeric id.
const SOURCE_RANK = { new: 0, event: 1, comment: 2 } as const;

function issueEvent(
  scope: GitHubIssueActivityScope,
  kind: AutomationEventKind,
  id: string,
  detectedAt: string,
  issue: GitHubIssueActivityIssue,
  extra: { actor?: string; label?: string; assignee?: string },
): AutomationEvent {
  return {
    id,
    detectedAt,
    source: "github",
    kind,
    profileId: scope.profileId,
    connectionId: scope.connectionId,
    issue: {
      host: scope.host.toLowerCase(),
      repositoryName: scope.repositoryName,
      number: issue.number,
      title: issue.title,
      webUrl: issue.webUrl,
      labels: [...issue.labels],
      state: issue.state,
      ...(extra.actor ? { actor: extra.actor } : {}),
      ...(extra.label ? { label: extra.label } : {}),
      ...(extra.assignee ? { assignee: extra.assignee } : {}),
    },
  };
}

/**
 * Read one repository. Without a cursor this only records a baseline and returns no events, so enabling an
 * automation (or starting the app for the first time) never replays existing issues. The returned cursor must be
 * stored only after the events were handed over; a failed poll throws and leaves the cursor untouched.
 */
export async function pollGitHubIssueActivity(
  feed: GitHubIssueFeed,
  cursor: GitHubIssueCursor | undefined,
  scope: GitHubIssueActivityScope,
  now: Date,
): Promise<{ cursor: GitHubIssueCursor; events: AutomationEvent[]; skippedComments: number }> {
  const nextSince = new Date(now.getTime() - ISSUE_ACTIVITY_OVERLAP_MS).toISOString();
  if (!cursor) {
    const markers = await feed.markers();
    return { cursor: { since: now.toISOString(), ...markers }, events: [], skippedComments: 0 };
  }
  const [rawEvents, rawComments, issues] = await Promise.all([
    feed.events(cursor.eventId),
    feed.comments(cursor.since, cursor.commentId),
    feed.issuesSince(cursor.since),
  ]);
  const prefix = `issue:${scope.host.toLowerCase()}/${scope.repositoryName.toLowerCase()}`;
  const at = (value: string) => {
    const time = Date.parse(value);
    return new Date(Number.isFinite(time) ? Math.min(time, now.getTime()) : now.getTime()).toISOString();
  };
  const ordered: Array<{ event: AutomationEvent; rank: number; id: number }> = [];
  const bySubject = new Map(issues.map((issue) => [issue.number, issue]));

  for (const issue of issues) {
    if (issue.isPullRequest || issue.number <= cursor.issueNumber) continue;
    ordered.push({
      event: issueEvent(scope, "issue-new", `${prefix}:${issue.number}:new`, at(issue.createdAt), issue, {
        ...(issue.author ? { actor: issue.author } : {}),
      }),
      rank: SOURCE_RANK.new,
      id: issue.number,
    });
  }
  for (const item of rawEvents) {
    const kind = EVENT_KINDS[item.event];
    if (!kind || item.issue.isPullRequest || item.id <= cursor.eventId) continue;
    ordered.push({
      event: issueEvent(scope, kind, `${prefix}:event:${item.id}`, at(item.createdAt), item.issue, {
        ...(item.actor ? { actor: item.actor } : {}),
        ...(kind === "issue-labeled" && item.label ? { label: item.label } : {}),
        ...(kind === "issue-assigned" && item.assignee ? { assignee: item.assignee } : {}),
      }),
      rank: SOURCE_RANK.event,
      id: item.id,
    });
  }
  let lookups = 0;
  let skippedComments = 0;
  for (const comment of rawComments) {
    if (comment.id <= cursor.commentId) continue;
    let issue = bySubject.get(comment.issueNumber);
    if (!issue && lookups < MAX_COMMENT_ISSUE_LOOKUPS) {
      lookups += 1;
      issue = (await feed.issue(comment.issueNumber)) ?? undefined;
      if (issue) bySubject.set(issue.number, issue);
    }
    // Comments on pull requests belong to the PR events; an issue that could not be resolved is skipped.
    if (!issue) skippedComments += 1;
    if (!issue || issue.isPullRequest) continue;
    ordered.push({
      event: issueEvent(scope, "issue-new-comment", `${prefix}:comment:${comment.id}`, at(comment.createdAt), issue, {
        ...(comment.author ? { actor: comment.author } : {}),
      }),
      rank: SOURCE_RANK.comment,
      id: comment.id,
    });
  }
  ordered.sort(
    (a, b) => Date.parse(a.event.detectedAt) - Date.parse(b.event.detectedAt) || a.rank - b.rank || a.id - b.id,
  );
  return {
    cursor: {
      since: Date.parse(nextSince) > Date.parse(cursor.since) ? nextSince : cursor.since,
      eventId: Math.max(cursor.eventId, ...rawEvents.map((item) => item.id)),
      commentId: Math.max(cursor.commentId, ...rawComments.map((item) => item.id)),
      issueNumber: Math.max(cursor.issueNumber, ...issues.map((issue) => issue.number)),
    },
    events: ordered.map((item) => item.event),
    skippedComments,
  };
}
