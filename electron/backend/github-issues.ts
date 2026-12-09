import { z } from "zod";
import { GitHubHttpError, isGitHubAccessDenied, isGitHubAuthenticationFailure } from "./github-http-error.js";
import { mutateGitHubIssueStatus, type readGitHubIssueStatusAccess } from "./github-issue-status.js";
import {
  gitHubIssueEventLabels,
  isGitHubDuplicateStatus,
  type GitHubIssueStatusChange,
  gitHubIssueBodyLimit,
  gitHubIssueNameLimit,
  gitHubIssueNamesLimit,
  sameGitHubIssueNames,
  collectGitHubIssueActivityEvent,
  gitHubIssueCommentLimit,
  type GitHubIssueComment,
  type GitHubIssue,
  type GitHubIssuePermissions,
  type GitHubIssueSearchResult,
  type GitHubIssueProjectPage,
  type GitHubIssueUpdate,
  type GitHubIssueCreate,
  type GitHubIssueCreateResult,
  type GitHubIssueUpdateResult,
} from "../shared/github-issue.js";

const slug = /^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i;
const issueSchema = z.object({
  id: z.number().int().positive(),
  node_id: z.string().min(1).max(500).optional().catch(undefined),
  number: z.number().int().positive(),
  title: z.string(),
  state: z.enum(["open", "closed"]),
  repository_url: z.string(),
  updated_at: z.string(),
  body: z.string().nullable().optional(),
  milestone: z.object({ title: z.string() }).nullish(),
  comments: z.number().int().nonnegative().optional(),
  pull_request: z.unknown().optional(),
});
const issuePermissionsSchema = z.object({
  id: z.string(),
  url: z.string(),
  edit: z.boolean(),
  label: z.boolean(),
  assign: z.boolean(),
  close: z.boolean(),
  reopen: z.boolean(),
});

type ReadIssueStatusAccess = (nodeId: string, issueUrl: string) => ReturnType<typeof readGitHubIssueStatusAccess>;

type ReadIssuePermissions = (nodeId: string, issueUrl: string) => Promise<GitHubIssuePermissions | undefined>;

export async function readGitHubIssuePermissions(
  read: (query: string, variables: Record<string, unknown>) => Promise<unknown>,
  nodeId: string,
  issueUrl: string,
): Promise<GitHubIssuePermissions | undefined> {
  const result = await read(
    `query IssueViewerPermissions($id: ID!) {
      node(id: $id) {
        ... on Issue {
          id url
          edit: viewerCanUpdate
          label: viewerCanLabel
          assign: viewerCanAssign
          close: viewerCanClose
          reopen: viewerCanReopen
        }
      }
    }`,
    { id: nodeId },
  );
  const envelope = z
    .object({ errors: z.array(z.unknown()).optional(), data: z.object({ node: issuePermissionsSchema }) })
    .safeParse(result);
  if (!envelope.success || envelope.data.errors?.length) return;
  const { id, url, ...permissions } = envelope.data.data.node;
  if (id === nodeId && url.toLowerCase() === issueUrl.toLowerCase()) return permissions;
}

const issueMetadataSchema = z.object({
  locked: z.boolean().optional().catch(undefined),
  created_at: z.iso.datetime().nullish().catch(undefined),
  closed_at: z.iso.datetime().nullish().catch(undefined),
  state_reason: z.enum(["completed", "not_planned", "duplicate"]).nullish().catch(undefined),
  user: z.object({ login: z.string() }).nullish().catch(undefined),
  // The issue status (Backlog, In progress, ...). Absent on GitHub Enterprise Server and older repositories.
  status: z
    .object({ name: z.string().max(100), category: z.string().max(40) })
    .nullish()
    .catch(undefined),
  assignees: z
    .array(z.object({ login: z.string() }))
    .optional()
    .catch(undefined),
  labels: z
    .array(z.union([z.string(), z.object({ name: z.string() })]))
    .optional()
    .catch(undefined),
});
function applyGitHubIssueStatus(issue: GitHubIssue, metadata: z.infer<typeof issueMetadataSchema>): void {
  if (metadata.status?.name) issue.status = { name: metadata.status.name, category: metadata.status.category };
}
function applyGitHubIssueNames(issue: GitHubIssue, metadata: z.infer<typeof issueMetadataSchema>): void {
  const values = {
    assignees: metadata.assignees?.map(({ login }) => login),
    labels: metadata.labels?.map((label) => (typeof label === "string" ? label : label.name)),
  };
  for (const field of ["assignees", "labels"] as const) {
    const names = values[field];
    if (!names) continue;
    issue[field] = names.slice(0, gitHubIssueNamesLimit).map((name) => name.slice(0, gitHubIssueNameLimit));
    if (
      names.length > gitHubIssueNamesLimit ||
      names.some((name) => name.length > gitHubIssueNameLimit || /[\r\n]/.test(name))
    ) {
      if (field === "assignees") issue.assigneesTruncated = true;
      else issue.labelsTruncated = true;
    }
  }
}

const searchSchema = z.object({
  items: z.array(z.unknown()),
  incomplete_results: z.boolean(),
  total_count: z.number().int().nonnegative(),
});
const commentSchema = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  body: z.string(),
  created_at: z.iso.datetime({ offset: true }),
  issue_url: z.string(),
  user: z.object({ login: z.string() }).nullable(),
});
function normalizeIssueComment(comment: z.infer<typeof commentSchema>, issue: GitHubIssue): GitHubIssueComment {
  return {
    id: String(comment.id),
    author: comment.user?.login || "",
    body: comment.body.slice(0, gitHubIssueCommentLimit),
    createdAt: comment.created_at,
    url: `${issue.url}#issuecomment-${comment.id}`,
  };
}

const resultLimit = 10;
/** Page sizes a search may ask for: agent tools keep the small default, the list UI asks for the large one. */
export const gitHubIssueSearchPageSizes = [10, 50] as const;
/** GitHub's search never returns more than this many results, however many pages are asked for. */
const searchResultCeiling = 1000;
/**
 * GitHub's issue search matches whole words only ("tes" never finds "Test", and `*` is not supported). With one
 * repository chosen, the most recently updated issues are also matched by part of a title, this many pages of 100.
 */
const titleScanPages = 3;
const commentLimit = 20;
const maxDiscussionPage = 10;

async function readDiscussion(
  read: (path: string) => Promise<unknown>,
  path: string,
  apiBase: string,
  issue: GitHubIssue,
  total: number,
  startPage = 1,
): Promise<NonNullable<GitHubIssue["discussion"]>> {
  if (!total) return { comments: [], total, state: "complete" };
  const expectedIssue = new URL(path.slice(1), `${apiBase.replace(/\/$/, "")}/`).href.toLowerCase();
  const comments = new Map<string, NonNullable<GitHubIssue["discussion"]>["comments"][number]>();
  const conflictingIds = new Set<string>();
  let incomplete = false;
  const lastRequestedPage = startPage === 1 ? 2 : startPage;
  let page = startPage;
  try {
    for (; page <= lastRequestedPage && (page - 1) * commentLimit < total; page++) {
      const suffix = page === 1 ? "" : `&page=${page}`;
      const rows = z.array(z.unknown()).parse(await read(`${path}/comments?per_page=${commentLimit}${suffix}`));
      for (const row of rows.slice(0, commentLimit)) {
        const parsed = commentSchema.safeParse(row);
        if (!parsed.success || parsed.data.issue_url.toLowerCase() !== expectedIssue) {
          incomplete = true;
          continue;
        }
        const comment = normalizeIssueComment(parsed.data, issue);
        if (conflictingIds.has(comment.id)) continue;
        const previous = comments.get(comment.id);
        incomplete ||= Boolean(previous);
        if (previous && Date.parse(previous.createdAt) !== Date.parse(comment.createdAt)) {
          comments.delete(comment.id);
          conflictingIds.add(comment.id);
          continue;
        }
        comments.set(comment.id, comment);
      }
      incomplete ||= rows.length > commentLimit || (page - 1) * commentLimit + rows.length > total;
      if (rows.length < commentLimit) {
        incomplete ||= (page - 1) * commentLimit + rows.length !== total;
        return { comments: [...comments.values()], total, state: incomplete ? "partial" : "complete" };
      }
    }
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    if (isGitHubAuthenticationFailure(error)) throw error;
    if (isGitHubAccessDenied(error)) return { comments: [], total, state: "unavailable" };
    return {
      comments: [...comments.values()],
      total,
      state: comments.size || startPage > 1 ? "partial" : "unavailable",
      ...(comments.size || startPage > 1 ? { nextPage: page } : {}),
    };
  }
  const hasMore = (page - 1) * commentLimit < total;
  return {
    comments: [...comments.values()],
    total,
    state: incomplete || hasMore ? "partial" : "complete",
    ...(hasMore && page <= maxDiscussionPage ? { nextPage: page } : {}),
  };
}

const activityLimit = 30;
const maxActivityPage = 10;
const crossReferenceSchema = z.object({
  event: z.literal("cross-referenced"),
  actor: z.object({ login: z.string() }).nullish(),
  created_at: z.iso.datetime(),
  source: z.object({
    type: z.literal("issue"),
    issue: z.object({ html_url: z.string() }),
  }),
});
const activitySchema = z.object({
  event: z.custom<keyof typeof gitHubIssueEventLabels>(
    (value) => typeof value === "string" && Object.hasOwn(gitHubIssueEventLabels, value),
  ),
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  actor: z.object({ login: z.string() }).nullish(),
  created_at: z.iso.datetime().nullish(),
  submitted_at: z.iso.datetime().nullish(),
  user: z.object({ login: z.string() }).nullish(),
  state: z.enum(["approved", "changes_requested", "commented", "dismissed", "pending"]).nullish(),
  label: z.object({ name: z.string() }).nullish(),
  assignee: z.object({ login: z.string() }).nullish(),
  rename: z.object({ to: z.string() }).nullish(),
  milestone: z.object({ title: z.string() }).nullish(),
  lock_reason: z.string().nullish().catch(undefined),
});

export async function readGitHubIssueActivity(
  read: (path: string) => Promise<unknown>,
  path: string,
  webOrigin?: string,
  startPage?: number,
): Promise<NonNullable<GitHubIssue["activity"]>> {
  const events = new Map<string, NonNullable<GitHubIssue["activity"]>["events"][number]>();
  const conflicts = new Set<string>();
  let page = startPage ?? 1;
  const lastRequestedPage = page === 1 ? 2 : page;
  try {
    for (; page <= lastRequestedPage; page++) {
      const suffix = page === 1 ? "" : `&page=${page}`;
      const rows = z.array(z.unknown()).parse(await read(`${path}/timeline?per_page=${activityLimit}${suffix}`));
      for (const row of rows.slice(0, activityLimit)) {
        const reference = crossReferenceSchema.safeParse(row);
        if (reference.success) {
          const value = reference.data;
          const url = URL.parse(value.source.issue.html_url);
          const match = url?.pathname.match(/^\/([^/]+\/[^/]+)\/(?:issues|pull)\/([1-9]\d*)\/?$/);
          if (!url || url.origin !== webOrigin || url.username || url.password || !match || !slug.test(match[1])) {
            continue;
          }
          const href = new URL(url.pathname, url.origin).href;
          const id = `reference:${href}:${value.created_at}`;
          collectGitHubIssueActivityEvent(events, conflicts, {
            id,
            kind: value.event,
            actor: value.actor?.login || "",
            createdAt: value.created_at,
            detail: `${match[1]}#${match[2]}`,
            url: href,
          });
          continue;
        }
        const parsed = activitySchema.safeParse(row);
        if (!parsed.success || parsed.data.event === "cross-referenced") continue;
        const event = parsed.data;
        const reviewed = event.event === "reviewed";
        const createdAt = reviewed ? event.submitted_at : event.created_at;
        if (!createdAt || (reviewed && event.state === "pending")) continue;
        const id = reviewed ? `review:${event.id}` : String(event.id);
        collectGitHubIssueActivityEvent(events, conflicts, {
          id,
          kind: event.event,
          actor: (reviewed ? event.user?.login : event.actor?.login) || "",
          createdAt,
          detail: (reviewed
            ? event.state?.replace("_", " ") || ""
            : event.label?.name ||
              event.assignee?.login ||
              event.rename?.to ||
              event.milestone?.title ||
              (event.event === "locked" ? event.lock_reason || "" : "")
          ).slice(0, 256),
        });
      }
      if (rows.length !== activityLimit) {
        return {
          events: [...events.values()],
          state: rows.length < activityLimit && !conflicts.size ? "complete" : "partial",
        };
      }
    }
    return {
      events: [...events.values()],
      state: "partial",
      ...(startPage !== undefined && page <= maxActivityPage ? { nextPage: page } : {}),
    };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    if (isGitHubAuthenticationFailure(error)) throw error;
    if (isGitHubAccessDenied(error)) return { events: [], state: "unavailable" };
    const canRetry = startPage !== undefined && (page > 1 || events.size > 0);
    return {
      events: [...events.values()],
      state: events.size || canRetry ? "partial" : "unavailable",
      ...(canRetry ? { nextPage: page } : {}),
    };
  }
}

function gitHubIssueNormalizer(apiBase: string, hostUrl: string, connectionId: string, includeBody?: boolean) {
  const api = new URL(apiBase);
  const host = new URL(hostUrl);
  const repoPrefix = api.pathname.replace(/\/$/, "") + "/repos/";
  return (value: unknown): GitHubIssue | null => {
    const decoded = issueSchema.safeParse(value);
    if (!decoded.success || decoded.data.pull_request != null) return null;
    const issue = decoded.data;
    const remote = URL.parse(issue.repository_url);
    if (!remote) return null;
    const repository = remote.pathname.slice(repoPrefix.length);
    if (remote.origin !== api.origin || !remote.pathname.startsWith(repoPrefix) || !slug.test(repository)) return null;
    return {
      provider: "github",
      connectionId,
      repository,
      id: String(issue.id),
      ...(issue.node_id && { nodeId: issue.node_id }),
      number: issue.number,
      title: issue.title,
      state: issue.state,
      updatedAt: issue.updated_at,
      url: new URL(`/${repository}/issues/${issue.number}`, host).href,
      ...(includeBody && issue.body !== undefined && { body: issue.body?.slice(0, gitHubIssueBodyLimit) ?? "" }),
      ...(includeBody && (issue.body?.length ?? 0) > gitHubIssueBodyLimit && { bodyTruncated: true }),
    };
  };
}

// Search and list rows carry the labels, the author and the assignees too: the result list shows the labels, and the
// More filters fields suggest the names seen in the results. The rest of the metadata is detail-only.
function normalizeListedIssue(normalize: ReturnType<typeof gitHubIssueNormalizer>, item: unknown): GitHubIssue | null {
  const issue = normalize(item);
  if (!issue) return null;
  const metadata = issueMetadataSchema.pick({ labels: true, assignees: true, user: true, status: true }).parse(item);
  applyGitHubIssueNames(issue, metadata);
  applyGitHubIssueStatus(issue, metadata);
  if (metadata.user?.login) issue.author = metadata.user.login.slice(0, 100);
  return issue;
}

const updatedWithinDays = { day: 1, week: 7, month: 30, quarter: 90 } as const;

export async function searchGitHubIssues({
  read,
  markUncacheable,
  readPermissions,
  readStatusAccess,
  readProjects,
  readProjectActivity,
  apiBase,
  hostUrl,
  connectionId,
  query,
  repositoryScope,
  repositoryFilters = [],
  ownerFilters = [],
  readAccountOwners,
  includeBody,
  lean,
  expectedIssueId,
  includePreview,
  discussionPage,
  activityPage,
  projectPage,
  projectActivityPage,
  state,
  assignedToMe,
  commentedByMe,
  assignee,
  commenter,
  authoredByMe,
  author,
  label,
  milestone,
  status,
  updatedWithin,
  page = 1,
  pageSize = resultLimit,
}: {
  read: (path: string) => Promise<unknown>;
  /**
   * Called when the answer is usable but degraded or incomplete (a part of the detail that could not be read, an
   * incomplete search page), so the caller can answer with it without keeping it.
   */
  markUncacheable?: () => void;
  readPermissions?: ReadIssuePermissions;
  readStatusAccess?: ReadIssueStatusAccess;
  readProjects?: (nodeId: string, issueUrl: string, page?: GitHubIssueProjectPage) => Promise<GitHubIssue["projects"]>;
  readProjectActivity?: (
    nodeId: string,
    issueUrl: string,
    page?: GitHubIssueProjectPage,
  ) => Promise<GitHubIssue["projectActivity"]>;
  apiBase: string;
  hostUrl: string;
  connectionId: string;
  query: string;
  repositoryScope?: string;
  repositoryFilters?: string[];
  ownerFilters?: string[];
  /**
   * Owners of the repositories the account can reach; scopes a text search that has no repository or owner scope.
   * Read only when such a search runs, never for an exact issue lookup.
   */
  readAccountOwners?: () => Promise<Array<{ login: string; organization: boolean }>>;
  includeBody?: boolean;
  /**
   * Agent tools only: with `includeBody`, skips the detail the tool does not return. `read` drops the activity
   * timeline, project items and viewer permissions (the statuses stay); `write` also drops the comment pages and keeps only the comment
   * count, which is all an edit or a comment guards on.
   */
  lean?: "read" | "write";
  expectedIssueId?: string;
  includePreview?: boolean;
  discussionPage?: number;
  activityPage?: number;
  projectPage?: GitHubIssueProjectPage;
  projectActivityPage?: GitHubIssueProjectPage;
  state?: "open" | "closed";
  assignedToMe?: boolean;
  commentedByMe?: boolean;
  assignee?: string;
  commenter?: string;
  authoredByMe?: boolean;
  author?: string;
  label?: string;
  milestone?: string;
  /** Exact name of an issue status ("In progress"); GitHub refuses an unknown one. */
  status?: string;
  updatedWithin?: "day" | "week" | "month" | "quarter";
  page?: number;
  /** Results per page; defaults to 10. */
  pageSize?: (typeof gitHubIssueSearchPageSizes)[number];
}): Promise<GitHubIssueSearchResult> {
  const host = new URL(hostUrl);
  const normalize = gitHubIssueNormalizer(apiBase, hostUrl, connectionId, includeBody || includePreview);

  let repo = repositoryScope || "";
  const value = query.trim();
  let number: number | undefined;
  if (/^https?:/i.test(value)) {
    const target = URL.parse(value);
    const match = target?.pathname.match(/^\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)\/?$/);
    if (
      !target ||
      target.origin !== host.origin ||
      target.username ||
      target.password ||
      !match ||
      !slug.test(match[1])
    ) {
      throw new Error("Enter an issue URL on the selected GitHub host.");
    }
    repo = match[1];
    number = Number(match[2]);
  } else {
    const separator = value.lastIndexOf("#");
    if (separator >= 0) {
      const prefix = value.slice(0, separator);
      const suffix = value.slice(separator + 1);
      if (!prefix || slug.test(prefix)) {
        if (!/^[1-9]\d{0,15}$/.test(suffix)) {
          throw new Error("Enter a positive GitHub issue number after #.");
        }
        if (!prefix && !repo) {
          const candidates = new Map(
            repositoryFilters
              .filter((candidate) => slug.test(candidate))
              .map((candidate) => [candidate.toLowerCase(), candidate]),
          );
          if (candidates.size === 1) repo = [...candidates.values()][0];
        }
        repo = prefix || repo;
        number = Number(suffix);
      }
    }
  }
  if (!(gitHubIssueSearchPageSizes as readonly number[]).includes(pageSize)) {
    throw new Error("Invalid GitHub issue search page size.");
  }
  // The default size keeps its five pages; the large one may reach GitHub's ceiling of 1000 results.
  const searchPageLimit = pageSize === resultLimit ? 5 : searchResultCeiling / pageSize;
  if (!Number.isInteger(page) || page < 1 || page > searchPageLimit)
    throw new Error("Invalid GitHub issue search page.");
  if (
    discussionPage !== undefined &&
    (!Number.isInteger(discussionPage) || discussionPage < 2 || discussionPage > maxDiscussionPage || includeBody)
  ) {
    throw new Error("Invalid GitHub issue comment page.");
  }
  if (
    activityPage !== undefined &&
    (!Number.isInteger(activityPage) ||
      activityPage < 2 ||
      activityPage > maxActivityPage ||
      includeBody ||
      discussionPage !== undefined)
  ) {
    throw new Error("Invalid GitHub issue activity page.");
  }
  if (
    projectPage &&
    (!Number.isInteger(projectPage.number) ||
      projectPage.number < 3 ||
      projectPage.number > 10 ||
      !projectPage.cursor ||
      projectPage.cursor.length > 1000 ||
      includeBody ||
      activityPage !== undefined ||
      discussionPage !== undefined)
  ) {
    throw new Error("Invalid GitHub issue project page.");
  }
  if (
    projectActivityPage &&
    (!Number.isInteger(projectActivityPage.number) ||
      projectActivityPage.number < 2 ||
      projectActivityPage.number > 10 ||
      !projectActivityPage.cursor ||
      projectActivityPage.cursor.length > 1000 ||
      projectPage ||
      includeBody ||
      activityPage !== undefined ||
      discussionPage !== undefined)
  ) {
    throw new Error("Invalid GitHub issue project activity page.");
  }
  if (number !== undefined) {
    if (page !== 1) throw new Error("An exact GitHub issue lookup has only one page.");
    if (!slug.test(repo) || !Number.isSafeInteger(number))
      throw new Error("Enter the repository as owner/repo#number.");
    const [owner, name] = repo.split("/");
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}`;
    const response = await read(path);
    const item = normalize(response);
    // The status shows wherever the issue does, also on a plain lookup by number (a linked issue's refresh).
    if (item) applyGitHubIssueStatus(item, issueMetadataSchema.pick({ status: true }).parse(response));
    if (item?.number !== number || item.repository.toLowerCase() !== repo.toLowerCase()) {
      return { issues: [], exact: true, partial: false };
    }
    if (expectedIssueId !== undefined && item.id !== expectedIssueId) {
      throw new Error("The GitHub issue changed. Open the issue again before loading more details.");
    }
    if (discussionPage !== undefined) {
      const issue = issueSchema.parse(response);
      if (issue.comments !== undefined) {
        item.discussion = await readDiscussion(read, path, apiBase, item, issue.comments, discussionPage);
      }
    } else if (activityPage !== undefined) {
      item.activity = await readGitHubIssueActivity(read, path, host.origin, activityPage);
    } else if (projectActivityPage) {
      const issue = issueSchema.parse(response);
      if (issue.node_id && readProjectActivity) {
        item.projectActivity = await readProjectActivity(issue.node_id, item.url, projectActivityPage);
      }
    } else if (projectPage) {
      const issue = issueSchema.parse(response);
      if (issue.node_id && readProjects) item.projects = await readProjects(issue.node_id, item.url, projectPage);
    } else if (includeBody) {
      const issue = issueSchema.parse(response);
      let statusReadFailed = false;
      const [discussion, activity, projects, projectActivity, permissions, statusAccess] = await Promise.all([
        issue.comments === undefined
          ? undefined
          : lean === "write"
            ? ({ comments: [], total: issue.comments, state: "unavailable" } satisfies NonNullable<
                GitHubIssue["discussion"]
              >)
            : readDiscussion(read, path, apiBase, item, issue.comments),
        lean ? undefined : readGitHubIssueActivity(read, path, host.origin, 1),
        !lean && issue.node_id && readProjects ? readProjects(issue.node_id, item.url) : undefined,
        !lean && issue.node_id && readProjectActivity ? readProjectActivity(issue.node_id, item.url) : undefined,
        !lean && issue.node_id && readPermissions ? readPermissions(issue.node_id, item.url) : undefined,
        // Statuses are optional everywhere: a failed read leaves the issue without a status picker. Agent reads keep
        // them (the statuses a status change may name); only the write path skips them.
        lean !== "write" && issue.node_id && readStatusAccess
          ? readStatusAccess(issue.node_id, item.url).catch((cause: unknown) => {
              if (isGitHubAuthenticationFailure(cause)) throw cause;
              statusReadFailed = true;
              return undefined;
            })
          : undefined,
      ]);
      // A part that could not be read leaves the detail degraded for the whole TTL if it is stored.
      const onNode = !lean && Boolean(issue.node_id);
      if (
        statusReadFailed ||
        (issue.comments !== undefined && lean !== "write" && discussion?.state !== "complete") ||
        (!lean && activity?.state !== "complete") ||
        (onNode && readProjects && projects?.state !== "complete") ||
        (onNode && readProjectActivity && projectActivity?.state !== "complete") ||
        (onNode && readPermissions && !permissions)
      )
        markUncacheable?.();
      if (statusAccess) Object.assign(item, statusAccess);
      if (activity) item.activity = activity;
      if (permissions) item.permissions = permissions;
      if (projects) item.projects = projects;
      if (projectActivity) item.projectActivity = projectActivity;
      const metadata = issueMetadataSchema.parse(response);
      if (metadata.locked !== undefined) item.locked = metadata.locked;
      if (metadata.created_at) item.createdAt = metadata.created_at;
      if (item.state === "closed") {
        if (metadata.closed_at) item.closedAt = metadata.closed_at;
        if (metadata.state_reason) item.closeReason = metadata.state_reason;
      }
      if (metadata.user?.login) item.author = metadata.user.login.slice(0, 100);
      applyGitHubIssueNames(item, metadata);
      applyGitHubIssueStatus(item, metadata);
      if (issue.milestone?.title) item.milestone = issue.milestone.title.slice(0, 256);
      if (discussion) item.discussion = discussion;
    }
    return { issues: [item], exact: true, partial: false };
  }
  if (
    expectedIssueId !== undefined ||
    includeBody ||
    lean ||
    includePreview ||
    discussionPage !== undefined ||
    activityPage !== undefined ||
    projectPage ||
    projectActivityPage
  )
    throw new Error("An exact GitHub issue is required to load its detail.");
  const text = (value.match(/[\p{L}\p{N}_]+/gu) || [])
    .slice(0, 12)
    .map((word) => `"${word}"`)
    .join(" ");
  // A search with no text and no filter lists the issues of its scope (the connection's repositories or owners, or the
  // account's own). Without any scope it would be every issue on GitHub, so it is refused.
  if (
    !text &&
    (value ||
      !(
        repo ||
        repositoryFilters.length ||
        ownerFilters.length ||
        readAccountOwners ||
        state ||
        assignedToMe ||
        commentedByMe ||
        assignee ||
        commenter ||
        authoredByMe ||
        author ||
        label ||
        milestone ||
        status ||
        updatedWithin
      ))
  ) {
    throw new Error("Enter an issue number, URL, or search term, or choose a repository or filter.");
  }
  const repositories = (repo ? [repo] : repositoryFilters).filter((item) => slug.test(item));
  const owners = repositories.length ? [] : ownerFilters.filter((owner) => /^[a-z\d-]+$/i.test(owner));
  if ((repo || repositoryFilters.length) && !repositories.length) {
    throw new Error("The selected GitHub repository scope is invalid.");
  }
  if (!repositories.length && ownerFilters.length && !owners.length) {
    throw new Error("The selected GitHub owner scope is invalid.");
  }
  const accountOwners = repositories.length || owners.length ? undefined : await readAccountOwners?.();
  const accountScope = (accountOwners || []).filter((owner) => /^[a-z\d-]+$/i.test(owner.login));
  if (accountOwners && !repositories.length && !owners.length && !accountScope.length) {
    throw new Error("The GitHub account has no repositories to search. Choose a repository.");
  }
  const qualifiers = [
    ...repositories.map((item) => `repo:${item}`),
    ...owners.map((owner) => `org:${owner}`),
    ...accountScope.map((owner) => `${owner.organization ? "org" : "user"}:${owner.login}`),
  ];
  const allowedRepositories = new Set(repositories.map((item) => item.toLowerCase()));
  const allowedOwners = new Set([...owners, ...accountScope.map((owner) => owner.login)].map((o) => o.toLowerCase()));
  if (state === "open" || state === "closed") qualifiers.push(`state:${state}`);
  for (const [kind, filter, byMe, shortcut] of [
    ["assignee", assignee, assignedToMe, "Assigned to me"],
    ["commenter", commenter, commentedByMe, "Commented by me"],
    ["author", author, authoredByMe, "Opened by me"],
  ] as const) {
    if (filter && !/^[a-z\d][a-z\d_-]{0,99}$/i.test(filter)) {
      throw new Error(`Enter a GitHub username for the ${kind} filter.`);
    }
    if (byMe && filter) throw new Error(`Choose either ${shortcut} or a GitHub username.`);
    if (byMe || filter) qualifiers.push(`${kind}:${byMe ? "@me" : filter}`);
  }
  for (const [kind, filter] of [
    ["label", label],
    ["milestone", milestone],
  ] as const) {
    if (!filter) continue;
    if (filter.length > 100 || /["\\\p{Cc}\p{Zl}\p{Zp}]/u.test(filter)) {
      throw new Error(`Enter a ${kind} name without quotation marks, backslashes, or line breaks.`);
    }
    qualifiers.push(`${kind}:"${filter}"`);
  }
  if (status) {
    if (status.length > 100 || /["\\\p{Cc}\p{Zl}\p{Zp}]/u.test(status)) {
      throw new Error("Enter a status name without quotation marks, backslashes, or line breaks.");
    }
    qualifiers.push(`status:"${status}"`);
  }
  // A calendar day in UTC: the search qualifier has no time zone and a window of whole days is all the filter promises.
  const updatedSince = updatedWithin
    ? new Date(Date.now() - updatedWithinDays[updatedWithin] * 86_400_000).toISOString().slice(0, 10)
    : undefined;
  if (updatedSince) qualifiers.push(`updated:>=${updatedSince}`);
  const params = new URLSearchParams({
    q: ["is:issue", ...(text ? [text] : []), ...qualifiers].join(" "),
    per_page: String(pageSize),
    ...(page > 1 && { page: String(page) }),
    sort: "updated",
    order: "desc",
  });
  const result = searchSchema.parse(await read(`/search/issues?${params}`));
  const issues = result.items.slice(0, pageSize).flatMap((item) => {
    const issue = normalizeListedIssue(normalize, item);
    if (!issue || (state && issue.state !== state)) return [];
    const repository = issue.repository.toLowerCase();
    if (allowedRepositories.size && !allowedRepositories.has(repository)) return [];
    if (allowedOwners.size && !allowedOwners.has(repository.split("/")[0])) return [];
    return [issue];
  });
  // Filters the issue list endpoint can apply itself; anything else would make the title scan return wrong issues.
  const titleScan =
    page === 1 &&
    text &&
    repositories.length === 1 &&
    issues.length < resultLimit &&
    !assignedToMe &&
    !commentedByMe &&
    !commenter &&
    !authoredByMe &&
    !milestone &&
    !status &&
    // The list endpoint splits `labels` on commas, so a label name with a comma would mean several labels there.
    !label?.includes(",");
  const searchMatches = issues.length;
  let titleScanned = 0;
  if (titleScan) {
    const words = (value.match(/[\p{L}\p{N}_]+/gu) || []).slice(0, 12).map((word) => word.toLowerCase());
    const [owner, name] = repositories[0]!.split("/");
    const seen = new Set(issues.map((issue) => issue.id));
    // The scan only adds to a search that already succeeded: a failed or slow page ends it and keeps what it found.
    try {
      for (let scanPage = 1; scanPage <= titleScanPages && issues.length < resultLimit; scanPage += 1) {
        const listParams = new URLSearchParams({
          state: state === "open" || state === "closed" ? state : "all",
          sort: "updated",
          direction: "desc",
          per_page: "100",
          page: String(scanPage),
          ...(label && { labels: label }),
          ...(assignee && { assignee }),
          ...(author && { creator: author }),
          ...(updatedSince && { since: `${updatedSince}T00:00:00Z` }),
        });
        const listed = z
          .array(z.unknown())
          .parse(await read(`/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(name!)}/issues?${listParams}`));
        titleScanned += listed.length;
        for (const item of listed) {
          const issue = normalizeListedIssue(normalize, item);
          if (!issue || seen.has(issue.id) || issue.repository.toLowerCase() !== repositories[0]!.toLowerCase())
            continue;
          const title = issue.title.toLowerCase();
          if (!words.every((word) => title.includes(word))) continue;
          seen.add(issue.id);
          issues.push(issue);
          if (issues.length >= resultLimit) break;
        }
        if (listed.length < 100) break;
      }
    } catch {
      // Ends the scan; the search's own results stand, but a page that lost matches is not kept.
      markUncacheable?.();
    }
  }
  if (result.incomplete_results) markUncacheable?.();
  const titleMatches = issues.length - searchMatches;
  const moreResults = result.total_count > page * pageSize;
  const nextPage = moreResults && result.items.length === pageSize && page < searchPageLimit ? page + 1 : undefined;
  return {
    issues,
    exact: false,
    ...(titleScanned && { titleScanned }),
    // GitHub's count covers its word search only; with title matches added it would contradict the list.
    ...(!titleMatches && { totalCount: result.total_count }),
    partial: result.incomplete_results || moreResults,
    ...(nextPage && { nextPage }),
    ...(moreResults && page === searchPageLimit && { reachedResultLimit: searchPageLimit * pageSize }),
  };
}

export async function updateGitHubIssue(
  context: {
    apiBase: string;
    hostUrl: string;
    connectionId: string;
    read: (path: string) => Promise<unknown>;
    write: (
      path: string,
      body:
        | { state: "open" | "closed"; state_reason?: "completed" | "not_planned" }
        | { title?: string; body?: string; labels?: string[]; assignees?: string[] },
    ) => Promise<unknown>;
    postComment?: (path: string, body: { body: string }) => Promise<unknown>;
    readPermissions?: ReadIssuePermissions;
    readBack: (path: string) => Promise<unknown>;
    assertCurrent: () => void;
  },
  change: GitHubIssueUpdate,
): Promise<GitHubIssueUpdateResult> {
  if (!slug.test(change.repository) || !Number.isSafeInteger(change.number) || change.number < 1) {
    throw new Error("Enter a valid GitHub issue repository and number.");
  }
  const [owner, repo] = change.repository.split("/");
  const issuesPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`;
  const path = `${issuesPath}/${change.number}`;
  const normalize = gitHubIssueNormalizer(
    context.apiBase,
    context.hostUrl,
    context.connectionId,
    change.action === "edit",
  );
  const verify = (response: unknown, expectedNodeId = change.expectedNodeId) => {
    const issue = normalize(response);
    if (
      !issue ||
      issue.id !== change.issueId ||
      (expectedNodeId !== undefined && issue.nodeId !== expectedNodeId) ||
      issue.number !== change.number ||
      issue.repository.toLowerCase() !== change.repository.toLowerCase()
    ) {
      throw new Error("GitHub did not return the selected issue.");
    }
    const metadata = issueMetadataSchema.parse(response);
    if (change.action === "edit") applyGitHubIssueNames(issue, metadata);
    applyGitHubIssueStatus(issue, metadata);
    if (issue.state === "closed") {
      if (metadata.state_reason) issue.closeReason = metadata.state_reason;
      if (metadata.closed_at) issue.closedAt = metadata.closed_at;
    }
    return issue;
  };
  const response = await context.read(path);
  let current = verify(response);
  if (change.action === "comment") {
    const actual = issueSchema.parse(response);
    if (current.updatedAt !== change.expectedUpdatedAt || actual.comments !== change.expectedCommentCount) {
      return { state: "conflict", issue: current };
    }
    const postComment = context.postComment;
    if (!postComment) throw new Error("GitHub issue comments are unavailable.");
    const expectedUrl = new URL(path.slice(1), `${context.apiBase.replace(/\/$/, "")}/`).href.toLowerCase();
    const confirmedComment = (raw: unknown, id: number) => {
      const parsed = commentSchema.safeParse(raw);
      if (!parsed.success) return;
      const comment = parsed.data;
      if (comment.id === id && comment.issue_url.toLowerCase() === expectedUrl && comment.body === change.body) {
        return normalizeIssueComment(comment, current);
      }
    };
    context.assertCurrent();
    let postResponse: unknown;
    try {
      postResponse = await postComment(`${path}/comments`, { body: change.body });
    } catch (cause) {
      if (isGitHubAuthenticationFailure(cause)) throw cause;
      if (cause instanceof GitHubHttpError && cause.status >= 400 && cause.status < 500 && cause.status !== 408) {
        return { state: "rejected", issue: current, message: cause.message };
      }
    }
    const receipt = commentSchema.pick({ id: true }).safeParse(postResponse);
    if (receipt.success) {
      const { id } = receipt.data;
      context.assertCurrent();
      const immediate = confirmedComment(postResponse, id);
      if (immediate) return { state: "posted", comment: immediate };
      try {
        const readback = await context.readBack(`${issuesPath}/comments/${id}`);
        context.assertCurrent();
        const comment = confirmedComment(readback, id);
        if (comment) return { state: "posted", comment };
      } catch (cause) {
        if (isGitHubAuthenticationFailure(cause)) throw cause;
      }
    }
    return { state: "uncertain" };
  }
  const target = change.action === "close" ? "closed" : "open";
  const conflicts = (issue: GitHubIssue) =>
    issue.updatedAt !== change.expectedUpdatedAt ||
    (change.action === "edit"
      ? (change.title && issue.title !== change.title.expected) ||
        (change.body && (issue.bodyTruncated || issue.body !== change.body.expected)) ||
        (change.labels && (issue.labelsTruncated || !sameGitHubIssueNames(issue.labels, change.labels.expected))) ||
        (change.assignees &&
          (issue.assigneesTruncated || !sameGitHubIssueNames(issue.assignees, change.assignees.expected)))
      : issue.state === target);
  if (conflicts(current)) return { state: "conflict", issue: current };

  const nodeId = current.nodeId;
  const readPermissions = nodeId ? context.readPermissions : undefined;
  const permissions = nodeId && readPermissions ? await readPermissions(nodeId, current.url) : undefined;
  if (permissions) {
    current.permissions = permissions;
    const allowed =
      change.action === "edit"
        ? (!(change.title || change.body) || permissions.edit) &&
          (!change.labels || permissions.label) &&
          (!change.assignees || permissions.assign)
        : permissions[change.action];
    if (!allowed) {
      return {
        state: "rejected",
        issue: current,
        message: "Your GitHub account cannot make this change to the issue.",
      };
    }
  }

  if (readPermissions) {
    context.assertCurrent();
    const latest = verify(await context.read(path));
    if (latest.nodeId !== nodeId) throw new Error("The GitHub issue changed before the write.");
    if (conflicts(latest)) return { state: "conflict", issue: latest };
    current = latest;
  }

  const patch: Parameters<typeof context.write>[1] =
    change.action === "edit"
      ? {
          ...(change.title && { title: change.title.value }),
          ...(change.body && { body: change.body.value }),
          ...(change.labels && { labels: change.labels.value }),
          ...(change.assignees && { assignees: change.assignees.value }),
        }
      : { state: target, ...(change.action === "close" && { state_reason: change.reason }) };
  context.assertCurrent();
  let rejection: GitHubHttpError | undefined;
  try {
    await context.write(path, patch);
  } catch (cause) {
    if (isGitHubAuthenticationFailure(cause)) throw cause;
    if (cause instanceof GitHubHttpError && cause.status >= 400 && cause.status < 500 && cause.status !== 408) {
      rejection = cause;
    }
  }

  try {
    context.assertCurrent();
    const issue = verify(await context.readBack(path), current.nodeId);
    context.assertCurrent();
    const confirmed =
      change.action === "edit"
        ? (!change.title || change.title.value === issue.title) &&
          (!change.body || (!issue.bodyTruncated && change.body.value === issue.body)) &&
          (!change.labels || (!issue.labelsTruncated && sameGitHubIssueNames(change.labels.value, issue.labels))) &&
          (!change.assignees ||
            (!issue.assigneesTruncated && sameGitHubIssueNames(change.assignees.value, issue.assignees)))
        : issue.state === target && (change.action !== "close" || issue.closeReason === change.reason);
    if (confirmed && !rejection) {
      return { state: "confirmed", issue };
    }
    if (
      issue.state !== current.state ||
      issue.closeReason !== current.closeReason ||
      issue.updatedAt !== current.updatedAt ||
      issue.title !== current.title ||
      issue.body !== current.body ||
      issue.bodyTruncated !== current.bodyTruncated ||
      issue.labelsTruncated !== current.labelsTruncated ||
      issue.assigneesTruncated !== current.assigneesTruncated ||
      !sameGitHubIssueNames(issue.labels, current.labels) ||
      !sameGitHubIssueNames(issue.assignees, current.assignees)
    ) {
      return { state: "conflict", issue };
    }
    if (rejection) return { state: "rejected", issue, message: rejection.message };
  } catch (cause) {
    if (isGitHubAuthenticationFailure(cause)) throw cause;
  }
  if (rejection) {
    context.assertCurrent();
    return { state: "rejected", issue: current, message: rejection.message };
  }
  return { state: "uncertain" };
}

/**
 * Changes an issue's status (the GraphQL `setIssueStatus` mutation), then reads the issue back. The write is refused,
 * as a result and not an error, when the host has no statuses, the viewer may not set them, or the status is
 * "Duplicate", which needs the duplicate issue that this write cannot name.
 */
export async function setGitHubIssueStatus(
  context: {
    apiBase: string;
    hostUrl: string;
    connectionId: string;
    read: (path: string) => Promise<unknown>;
    readBack: (path: string) => Promise<unknown>;
    readStatusAccess: ReadIssueStatusAccess;
    mutate: (nodeId: string, statusId: string) => Promise<string | undefined>;
    assertCurrent: () => void;
  },
  change: GitHubIssueStatusChange,
): Promise<GitHubIssueUpdateResult> {
  if (!slug.test(change.repository) || !Number.isSafeInteger(change.number) || change.number < 1) {
    throw new Error("Enter a valid GitHub issue repository and number.");
  }
  const [owner, repo] = change.repository.split("/");
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${change.number}`;
  const normalize = gitHubIssueNormalizer(context.apiBase, context.hostUrl, context.connectionId);
  const verify = (response: unknown, expectedNodeId = change.expectedNodeId) => {
    const issue = normalize(response);
    if (
      !issue ||
      issue.id !== change.issueId ||
      (expectedNodeId !== undefined && issue.nodeId !== expectedNodeId) ||
      issue.number !== change.number ||
      issue.repository.toLowerCase() !== change.repository.toLowerCase()
    ) {
      throw new Error("GitHub did not return the selected issue.");
    }
    const metadata = issueMetadataSchema.parse(response);
    applyGitHubIssueStatus(issue, metadata);
    if (issue.state === "closed") {
      if (metadata.state_reason) issue.closeReason = metadata.state_reason;
      if (metadata.closed_at) issue.closedAt = metadata.closed_at;
    }
    return issue;
  };
  const current = verify(await context.read(path));
  if (change.expectedUpdatedAt !== undefined && current.updatedAt !== change.expectedUpdatedAt) {
    return { state: "conflict", issue: current };
  }
  const reject = (message: string): GitHubIssueUpdateResult => ({ state: "rejected", issue: current, message });
  const nodeId = current.nodeId;
  if (!nodeId) return reject("GitHub did not return an id for this issue, so its status cannot be changed.");
  const access = await context.readStatusAccess(nodeId, current.url).catch((cause: unknown) => {
    if (isGitHubAuthenticationFailure(cause)) throw cause;
    return undefined;
  });
  if (!access) return reject("Issue statuses are not available for this repository.");
  if (!access.viewerCanSetStatus) return reject("Your GitHub account cannot change the status of this issue.");
  const target = access.statusOptions.find((option) => option.id === change.statusId);
  if (!target) return reject("This status does not exist in the repository. Refresh the issue and choose again.");
  if (isGitHubDuplicateStatus(target)) {
    return reject("Mark the issue as a duplicate on GitHub: it needs the issue it duplicates.");
  }

  context.assertCurrent();
  let refusal: string | undefined;
  try {
    refusal = await context.mutate(nodeId, target.id);
  } catch (cause) {
    if (isGitHubAuthenticationFailure(cause)) throw cause;
    if (cause instanceof GitHubHttpError && cause.status >= 400 && cause.status < 500 && cause.status !== 408) {
      refusal = cause.message;
    }
  }

  try {
    context.assertCurrent();
    const issue = verify(await context.readBack(path), nodeId);
    context.assertCurrent();
    if (!refusal && issue.status?.name === target.name) return { state: "confirmed", issue };
    if (issue.updatedAt !== current.updatedAt || issue.status?.name !== current.status?.name) {
      return { state: "conflict", issue };
    }
    if (refusal) return { state: "rejected", issue, message: refusal };
  } catch (cause) {
    if (isGitHubAuthenticationFailure(cause)) throw cause;
  }
  if (refusal) return reject(refusal);
  return { state: "uncertain" };
}

const issueRepositorySchema = z.object({
  full_name: z.string().regex(slug),
  has_issues: z.boolean(),
  archived: z.boolean(),
});

export async function createGitHubIssue(
  context: {
    apiBase: string;
    hostUrl: string;
    connectionId: string;
    read: (path: string) => Promise<unknown>;
    post: (path: string, body: { title: string; body: string }) => Promise<unknown>;
    readBack?: (path: string) => Promise<unknown>;
    assertCurrent: () => void;
  },
  request: GitHubIssueCreate,
): Promise<GitHubIssueCreateResult> {
  if (!slug.test(request.repository)) throw new Error("Enter a repository as owner/repo.");
  const [owner, name] = request.repository.split("/");
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  let raw: unknown;
  try {
    raw = await context.read(path);
  } catch (cause) {
    if (isGitHubAuthenticationFailure(cause)) throw cause;
    return {
      state: "rejected",
      message: cause instanceof GitHubHttpError ? cause.message : "The GitHub repository could not be verified.",
    };
  }
  const parsed = issueRepositorySchema.safeParse(raw);
  if (!parsed.success || parsed.data.full_name.toLowerCase() !== request.repository.toLowerCase()) {
    return { state: "rejected", message: "GitHub did not return the selected repository." };
  }
  const repository = parsed.data;
  if (!repository.has_issues || repository.archived) {
    return { state: "rejected", message: "The selected repository does not accept new issues." };
  }

  const normalize = gitHubIssueNormalizer(context.apiBase, context.hostUrl, context.connectionId, true);
  const repositoryUrl = new URL(`/${repository.full_name}/issues`, context.hostUrl).href;
  const matchesCreatedIssue = (issue: GitHubIssue | null): issue is GitHubIssue =>
    issue?.repository.toLowerCase() === request.repository.toLowerCase() &&
    issue.title === request.title &&
    issue.body === request.body &&
    issue.state === "open" &&
    !issue.bodyTruncated;
  context.assertCurrent();
  let response: unknown;
  try {
    response = await context.post(`${path}/issues`, { title: request.title, body: request.body });
  } catch (cause) {
    if (isGitHubAuthenticationFailure(cause)) throw cause;
    if (cause instanceof GitHubHttpError && cause.status >= 400 && cause.status < 500 && cause.status !== 408) {
      return { state: "rejected", message: cause.message };
    }
  }
  const issue = normalize(response);
  if (matchesCreatedIssue(issue)) {
    context.assertCurrent();
    return { state: "created", issue };
  }
  const receipt = issueSchema
    .pick({ id: true, number: true, node_id: true, pull_request: true })
    .extend({ repository_url: z.string().optional() })
    .safeParse(response);
  if (receipt.success && context.readBack && !issue) {
    context.assertCurrent();
    const { id, number, node_id: nodeId, repository_url: receiptRepository, pull_request: pullRequest } = receipt.data;
    const expectedRepository = new URL(path.slice(1), `${context.apiBase.replace(/\/$/, "")}/`).href;
    if (
      pullRequest != null ||
      (receiptRepository !== undefined &&
        URL.parse(receiptRepository)?.href.toLowerCase() !== expectedRepository.toLowerCase())
    ) {
      return { state: "uncertain", repositoryUrl };
    }
    try {
      const readback = await context.readBack(`${path}/issues/${number}`);
      context.assertCurrent();
      const recovered = normalize(readback);
      if (
        matchesCreatedIssue(recovered) &&
        recovered.id === String(id) &&
        recovered.number === number &&
        (nodeId === undefined || nodeId === recovered.nodeId)
      ) {
        return { state: "created", issue: recovered };
      }
    } catch (cause) {
      if (isGitHubAuthenticationFailure(cause)) throw cause;
    }
  }
  return { state: "uncertain", repositoryUrl };
}
