import { z } from "zod";
import {
  isIssueRepositoryForSource,
  isRepositoryIssueEventKind,
  type AutomationEvent,
  type AutomationEventKind,
} from "../../shared/automation-events.js";
import { matchesGitLabProjectFilters, parseGitLabHostUrl } from "../../shared/gitlab-host.js";
import { parseGitLabIssueReference } from "../../shared/gitlab-issues.js";
import type { AppState, GitLabConnection } from "../../shared/types/state.js";
import { isGitLabRequestError, type createGitLabApi } from "../gitlab-api.js";
import type { RepositoryIssuePollPlan, RepositoryIssuePollTarget } from "./github-issue-poller.js";

const OVERLAP_MS = 120_000;
const MAX_PROJECT_PAGES = 3;
const MAX_ISSUE_LOOKUPS = 20;

export const gitLabIssueCursorSchema = z
  .object({
    startedAt: z.number().int().nonnegative(),
    checkedAt: z.number().int().nonnegative(),
    seen: z.record(z.string(), z.number().int().nonnegative()),
  })
  .strict();
export type GitLabIssueCursor = z.infer<typeof gitLabIssueCursorSchema>;

export interface GitLabIssuePollTarget extends RepositoryIssuePollTarget {
  scope: string;
  kinds: AutomationEventKind[];
}

export function gitLabIssuePollScope(connection: GitLabConnection): string {
  return JSON.stringify([
    parseGitLabHostUrl(connection.hostUrl)?.hostUrl,
    connection.currentUserId,
    connection.currentUserLogin,
  ]);
}

export function planGitLabIssuePolling(
  state: Pick<AppState, "workspaces" | "settings">,
): RepositoryIssuePollPlan<GitLabIssuePollTarget> {
  const targets = new Map<string, GitLabIssuePollTarget>();
  const unreachable: RepositoryIssuePollPlan["unreachable"] = [];
  for (const workspace of state.workspaces) {
    const automation = workspace.automation;
    const trigger = automation?.trigger;
    if (
      workspace.kind !== "automation" ||
      !automation?.enabled ||
      trigger?.type !== "event" ||
      trigger.source !== "gitlab"
    )
      continue;
    const kinds = trigger.kinds.filter(isRepositoryIssueEventKind);
    if (!kinds.length) continue;
    const profileId = workspace.profileId || "default";
    for (const repositoryName of trigger.repositories ?? []) {
      if (!isIssueRepositoryForSource("gitlab", repositoryName)) continue;
      const readers = state.settings.integrations.gitlab.connections.filter(
        (connection) =>
          connection.enabled !== false &&
          (connection.profileId || "default") === profileId &&
          (!trigger.connectionId || connection.id === trigger.connectionId) &&
          matchesGitLabProjectFilters(repositoryName, connection.projectFilters),
      );
      if (!readers.length) {
        unreachable.push({
          workspaceId: workspace.id,
          profileId,
          repositoryName,
          message: `No enabled GitLab connection in this profile can read ${repositoryName}. Check the selected connection and its project filters.`,
        });
      }
      for (const connection of readers) {
        const key = JSON.stringify([profileId, connection.id, repositoryName.toLowerCase()]);
        const previous = targets.get(key);
        targets.set(key, {
          profileId,
          connectionId: connection.id,
          repositoryName: previous?.repositoryName ?? repositoryName,
          scope: gitLabIssuePollScope(connection),
          kinds: [...new Set([...(previous?.kinds ?? []), ...kinds])],
        });
      }
    }
  }
  return { targets: [...targets.values()], unreachable };
}

const positiveInt = z.number().int().positive();
const user = z.object({ username: z.string().optional() });
const issueMetadata = z.object({
  id: positiveInt,
  iid: positiveInt,
  project_id: positiveInt,
  title: z.string(),
  state: z.enum(["opened", "closed"]),
  web_url: z.string().optional(),
  created_at: z.string(),
  author: user.nullish(),
  labels: z.array(z.string()),
});
type IssueMetadata = z.infer<typeof issueMetadata>;
const projectComment = z.object({
  project_id: positiveInt,
  action_name: z.literal("commented on"),
  author_username: z.string().optional(),
  note: z.object({
    id: positiveInt,
    noteable_type: z.literal("Issue"),
    noteable_iid: positiveInt,
    noteable_id: positiveInt,
    created_at: z.string(),
    system: z.literal(false),
  }),
});
const issueActivity = z.object({ id: positiveInt, created_at: z.string(), user: user.nullish() });
const labelEvent = issueActivity.extend({ action: z.literal("add"), label: z.object({ name: z.string() }) });
const stateEvent = issueActivity.extend({ state: z.enum(["closed", "reopened"]) });
const assignmentNote = z.object({
  id: positiveInt,
  created_at: z.string(),
  system: z.literal(true),
  body: z.string(),
  author: user.nullish(),
});

type IssueApi = Pick<
  ReturnType<typeof createGitLabApi>,
  "getProject" | "listProjectIssues" | "getProjectIssue" | "listIssueNotes" | "requestAllPages"
>;

export function gitLabIssuePollFailure(error: unknown, project: string) {
  if (!isGitLabRequestError(error)) return { message: `Issue polling for ${project} could not connect to GitLab.` };
  const causes: Partial<Record<typeof error.kind, string>> = {
    auth: "GitLab rejected the connection's token.",
    forbidden: "GitLab refused access to this project or its activity.",
    "not-found": "This connection cannot see the project.",
    "rate-limit": "GitLab's rate limit was reached.",
    network: "GitLab could not be reached.",
  };
  return {
    message: `Issue polling for ${project} is failing. ${causes[error.kind] ?? "GitLab returned an error."}`,
    status: error.status,
    cooldown: error.retryAfterMs,
  };
}

export async function pollGitLabIssueActivity(
  api: IssueApi,
  connection: GitLabConnection,
  token: string,
  target: GitLabIssuePollTarget,
  cursor: GitLabIssueCursor | undefined,
  now: Date,
) {
  const host = parseGitLabHostUrl(connection.hostUrl);
  if (!host) throw new Error("Invalid GitLab connection URL.");
  const apiConnection = { id: connection.id, apiBaseUrl: host.apiBaseUrl };
  const project = await api.getProject(apiConnection, token, target.repositoryName);
  const projectId = Number(project.id);
  const projectPath = String(project.path_with_namespace ?? "");
  if (
    !Number.isSafeInteger(projectId) ||
    projectId < 1 ||
    projectPath.toLowerCase() !== target.repositoryName.toLowerCase() ||
    !matchesGitLabProjectFilters(projectPath, connection.projectFilters)
  ) {
    throw new Error("The GitLab project was not confirmed in this connection's scope.");
  }
  const at = now.valueOf();
  if (!cursor) return { cursor: { startedAt: at, checkedAt: at, seen: {} }, events: [] };
  const cutoff = Math.max(cursor.startedAt, cursor.checkedAt - OVERLAP_MS);
  const watched = new Set(target.kinds);
  const root = `/projects/${projectId}`;
  const events: AutomationEvent[] = [];
  const seen = new Map(Object.entries(cursor.seen).filter(([, time]) => time >= cutoff));
  const truncated = new Set<string>();
  const projectUrl = `${host.hostUrl}/${projectPath.split("/").map(encodeURIComponent).join("/")}`;
  const instanceHost = new URL(host.origin).host;
  function record(
    issue: IssueMetadata,
    kind: AutomationEventKind,
    sourceId: number,
    timestamp: string,
    extra: Pick<NonNullable<AutomationEvent["issue"]>, "actor" | "label" | "assignee"> = {},
  ) {
    const happenedAt = Date.parse(timestamp);
    if (!watched.has(kind) || issue.project_id !== projectId || !Number.isFinite(happenedAt) || happenedAt < cutoff)
      return;
    const key = `${kind}:${issue.id}:${sourceId}:${extra.assignee ?? ""}`;
    if (seen.has(key)) return;
    seen.set(key, happenedAt);
    const webUrl =
      issue.web_url &&
      URL.canParse(issue.web_url) &&
      parseGitLabIssueReference(issue.web_url, connection.hostUrl, projectPath) === issue.iid
        ? issue.web_url
        : `${projectUrl}/-/issues/${issue.iid}`;
    const state =
      kind === "issue-closed"
        ? "closed"
        : kind === "issue-new" || kind === "issue-reopened"
          ? "open"
          : issue.state === "closed"
            ? "closed"
            : "open";
    events.push({
      id: `gitlab-issue:${encodeURIComponent(projectUrl)}:${key}`,
      detectedAt: new Date(happenedAt).toISOString(),
      source: "gitlab",
      kind,
      profileId: target.profileId,
      connectionId: target.connectionId,
      issue: {
        host: instanceHost,
        repositoryName: projectPath,
        number: issue.iid,
        title: issue.title,
        webUrl,
        labels: issue.labels,
        state,
        ...extra,
      },
    });
  }

  const updatedAfter = new Date(cutoff).toISOString();
  const issueList =
    watched.size === 1 && watched.has("issue-new-comment")
      ? null
      : await api.listProjectIssues(apiConnection, token, projectId, { updatedAfter, maxPages: MAX_PROJECT_PAGES });
  if (issueList?.partial) truncated.add("issues");
  const byIid = new Map<number, IssueMetadata>();
  for (const item of issueList?.items ?? []) {
    const parsed = issueMetadata.safeParse(item);
    if (!parsed.success || parsed.data.project_id !== projectId) continue;
    const issue = parsed.data;
    byIid.set(issue.iid, issue);
    record(issue, "issue-new", issue.id, issue.created_at, { actor: issue.author?.username });
  }

  if (
    watched.has("issue-closed") ||
    watched.has("issue-reopened") ||
    watched.has("issue-labeled") ||
    watched.has("issue-assigned")
  ) {
    if (byIid.size > MAX_ISSUE_LOOKUPS) truncated.add("issue histories");
    for (const issue of [...byIid.values()].slice(0, MAX_ISSUE_LOOKUPS)) {
      const issuePath = `${root}/issues/${issue.iid}`;
      const [states, labels, notes] = await Promise.all([
        watched.has("issue-closed") || watched.has("issue-reopened")
          ? api.requestAllPages(apiConnection, token, `${issuePath}/resource_state_events`, {
              maxPages: MAX_PROJECT_PAGES,
            })
          : null,
        watched.has("issue-labeled")
          ? api.requestAllPages(apiConnection, token, `${issuePath}/resource_label_events`, {
              maxPages: MAX_PROJECT_PAGES,
            })
          : null,
        watched.has("issue-assigned")
          ? api.listIssueNotes(apiConnection, token, projectId, issue.iid, {
              maxPages: MAX_PROJECT_PAGES,
              sort: "desc",
            })
          : null,
      ]);
      if (states?.partial) truncated.add("state events");
      if (labels?.partial) truncated.add("label events");
      if (notes?.partial) truncated.add("assignment notes");
      for (const row of states?.items ?? []) {
        const parsed = stateEvent.safeParse(row);
        if (parsed.success) {
          const entry = parsed.data;
          record(issue, entry.state === "closed" ? "issue-closed" : "issue-reopened", entry.id, entry.created_at, {
            actor: entry.user?.username,
          });
        }
      }
      for (const row of labels?.items ?? []) {
        const parsed = labelEvent.safeParse(row);
        if (parsed.success) {
          const entry = parsed.data;
          record(issue, "issue-labeled", entry.id, entry.created_at, {
            actor: entry.user?.username,
            label: entry.label.name,
          });
        }
      }
      for (const row of notes?.items ?? []) {
        const parsed = assignmentNote.safeParse(row);
        if (!parsed.success) continue;
        const entry = parsed.data;
        // GitLab's issue assignment system note can also name users it removed in the same update.
        const added = /^assigned to (.+?)(?: and unassigned\b|$)/u.exec(entry.body)?.[1];
        for (const match of added?.matchAll(/@([A-Za-z0-9_.-]+)/gu) ?? []) {
          record(issue, "issue-assigned", entry.id, entry.created_at, {
            actor: entry.author?.username,
            assignee: match[1],
          });
        }
      }
    }
  }

  if (watched.has("issue-new-comment")) {
    // Commenting does not advance the issue's updated_at. The project activity stream carries the issue IID.
    const previousDay = new Date(cutoff - 86_400_000).toISOString().slice(0, 10);
    const page = await api.requestAllPages(apiConnection, token, `${root}/events`, {
      query: { target_type: "note", after: previousDay },
      maxPages: MAX_PROJECT_PAGES,
    });
    if (page.partial) truncated.add("project comments");
    const comments = page.items.flatMap((item) => {
      const parsed = projectComment.safeParse(item);
      if (!parsed.success || parsed.data.project_id !== projectId || Date.parse(parsed.data.note.created_at) < cutoff)
        return [];
      return [parsed.data];
    });
    const ids = [...new Set(comments.map((comment) => comment.note.noteable_iid).filter((iid) => !byIid.has(iid)))];
    if (ids.length > MAX_ISSUE_LOOKUPS) truncated.add("comment issue lookups");
    for (const iid of ids.slice(0, MAX_ISSUE_LOOKUPS)) {
      try {
        const parsed = issueMetadata.safeParse(await api.getProjectIssue(apiConnection, token, projectId, iid));
        if (parsed.success && parsed.data.project_id === projectId && parsed.data.iid === iid)
          byIid.set(iid, parsed.data);
      } catch (error) {
        if (!isGitLabRequestError(error) || ![403, 404].includes(error.status)) throw error;
      }
    }
    for (const { note, author_username } of comments) {
      const issue = byIid.get(note.noteable_iid);
      if (issue?.id === note.noteable_id)
        record(issue, "issue-new-comment", note.id, note.created_at, { actor: author_username });
    }
  }

  return {
    cursor: { ...cursor, checkedAt: Math.max(cursor.checkedAt, at), seen: Object.fromEntries(seen) },
    events: events.sort((left, right) => left.detectedAt.localeCompare(right.detectedAt)),
    truncated: [...truncated],
  };
}
