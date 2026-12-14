import type { AutomationEvent, AutomationEventKind } from "../../shared/automation-events.js";
import type { GiteaConnection } from "../../shared/types/state.js";
import type { createGiteaApi, GiteaIssue, GiteaTimelineComment } from "../gitea-api.js";
import { ISSUE_ACTIVITY_OVERLAP_MS, type GitHubIssueCursor } from "./github-issue-activity.js";

type Repository = ReturnType<ReturnType<ReturnType<typeof createGiteaApi>["session"]>["repo"]>;

function timelineKind(entry: GiteaTimelineComment): AutomationEventKind | undefined {
  switch (entry.type) {
    case "comment":
      return "issue-new-comment";
    case "close":
      return "issue-closed";
    case "reopen":
      return "issue-reopened";
    case "label":
      return entry.label && entry.body === "1" ? "issue-labeled" : undefined;
    case "assignees":
      return entry.assignee && !entry.removed_assignee ? "issue-assigned" : undefined;
    default:
      return undefined;
  }
}

/** Gitea exposes issue history per issue. Read only timelines of issues modified during the polling window. */
export async function pollGiteaIssueActivity(
  repository: Repository,
  name: string,
  connection: GiteaConnection,
  cursor: GitHubIssueCursor | undefined,
  now: Date,
  assertCurrent: () => void,
): Promise<{ cursor: GitHubIssueCursor; events: AutomationEvent[]; skippedComments: number }> {
  const nextSince = new Date(
    Math.max(cursor ? Date.parse(cursor.since) : 0, now.getTime() - ISSUE_ACTIVITY_OVERLAP_MS),
  ).toISOString();
  const since = cursor?.since ?? nextSince;
  const reference = await repository.get();
  if (reference.full_name.toLowerCase() !== name.toLowerCase()) {
    throw new Error("Gitea returned a different repository.");
  }
  const issues = await repository.issues({ state: "all", type: "issues", since });
  if (issues.partial) throw new Error("The issue activity window exceeds Gitea's page limit.");
  const observed = Object.fromEntries(Object.entries(cursor?.seenActivity ?? {}).filter(([, at]) => at >= nextSince));
  const events: AutomationEvent[] = [];
  const emitted = new Set<string>();
  const host = connection.hostUrl.slice(new URL(connection.hostUrl).protocol.length + 2);
  const eventPrefix = `gitea:issue:${host.toLowerCase()}/${reference.id}`;
  function add(
    kind: AutomationEventKind,
    id: string,
    issue: GiteaIssue,
    at: string,
    extra: Pick<NonNullable<AutomationEvent["issue"]>, "actor" | "label" | "assignee">,
  ) {
    const timestamp = Date.parse(at);
    if (!Number.isFinite(timestamp) || timestamp < Date.parse(since)) return;
    if (cursor && !Object.hasOwn(cursor.seenActivity ?? {}, id) && !emitted.has(id)) {
      emitted.add(id);
      events.push({
        id,
        detectedAt: new Date(Math.min(timestamp, now.getTime())).toISOString(),
        source: "gitea",
        kind,
        profileId: connection.profileId,
        connectionId: connection.id,
        issue: {
          host,
          repositoryName: reference.full_name,
          number: issue.number,
          title: issue.title,
          webUrl: `${connection.hostUrl}/${reference.full_name}/issues/${issue.number}`,
          labels: (issue.labels ?? []).map((label) => label.name),
          state: issue.state,
          ...extra,
        },
      });
    }
    if (timestamp >= Date.parse(nextSince)) observed[id] = new Date(timestamp).toISOString();
  }
  for (const issue of issues.items) {
    if (issue.pull_request) continue;
    add("issue-new", `${eventPrefix}:new:${issue.id}`, issue, issue.created_at, { actor: issue.user?.login });
    const timeline = await repository.timeline(issue.number, since);
    if (timeline.partial) throw new Error("The issue timeline exceeds Gitea's page limit.");
    for (const entry of timeline.items) {
      const kind = timelineKind(entry);
      if (!kind) continue;
      add(kind, `${eventPrefix}:comment:${entry.id}`, issue, entry.created_at, {
        actor: entry.user?.login,
        ...(kind === "issue-labeled" && { label: entry.label?.name }),
        ...(kind === "issue-assigned" && { assignee: entry.assignee?.login }),
      });
    }
    assertCurrent();
  }
  assertCurrent();
  events.sort(
    (a, b) =>
      a.detectedAt.localeCompare(b.detectedAt) || Number(b.kind === "issue-new") - Number(a.kind === "issue-new"),
  );
  return {
    cursor: { since: nextSince, eventId: 0, commentId: 0, issueNumber: 0, seenActivity: observed },
    events,
    skippedComments: 0,
  };
}
