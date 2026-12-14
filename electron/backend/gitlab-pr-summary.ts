/**
 * Builds the MR summary the inbox and the review panes read (plan §5.3, §5.6, §5.7, §5.10). Same outer shape as
 * `github-pr-summary.ts` (`provider`, `prKey`, `repository`, `pullRequest`, `author`, `role`, `reviewerSummary`,
 * `checks`, `threads`, attention fields) plus the GitLab fields of `GitLabMrSummaryFields` flat at the top level.
 * Pure: every input (reviewers, approvals, discussions, pipeline, jobs, statuses) is passed in by the manager.
 */
import type {
  GitLabApprovals,
  GitLabCheckItem,
  GitLabComment,
  GitLabDiffRefs,
  GitLabMrSummaryFields,
  GitLabReviewerRef,
  GitLabThread,
  GitLabUserRef,
} from "../shared/gitlab-types.js";
import type { GitLabConnection } from "../shared/types/state.js";
import { diffRefsFromMergeRequest, hasDiffRefs } from "./gitlab-anchor.js";
import {
  buildMergeRequestWebUrl,
  buildRepositoryRemoteUrl,
  createPullRequestKey,
  gitlabAttentionLabel,
  inferAttentionReason,
  normalizeJobState,
  normalizeMergeReadiness,
  normalizePipelineState,
  parseDate,
  toIsoOrNull,
  trimTrailingSlash,
  GITLAB_DEFAULT_HOST_URL,
} from "./gitlab-utils.js";
import {
  findWorkspaceForPullRequest as baseFindWorkspace,
  findMatchingWorkspace,
  type GitSnapshot,
} from "./shared/pr-summary-helpers.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- raw GitLab JSON; every field read below is optional-chained */
type Raw = Record<string, any>;

export function findWorkspaceForPullRequest(
  workspaces: Array<{ id: string; [key: string]: unknown }>,
  prKey: string,
): { id: string; [key: string]: unknown } | null {
  return baseFindWorkspace(workspaces, prKey, "gitlab");
}

export { findMatchingWorkspace };

export interface GitLabTimelineEntry {
  id: string;
  author: string;
  authorUsername?: string;
  body: string;
  createdAt: string;
}

type ConnectionLike = Pick<GitLabConnection, "id"> &
  Partial<Pick<GitLabConnection, "label" | "hostUrl" | "currentUserId" | "currentUserLogin" | "profileId" | "sshHost">>;

// ---------------------------------------------------------------------------
// Users, reviewers, approvals
// ---------------------------------------------------------------------------

function userRef(user: Raw | null | undefined): GitLabUserRef {
  return {
    id: user?.id ?? "",
    username: String(user?.username || ""),
    name: user?.name ? String(user.name) : undefined,
    avatarUrl: user?.avatar_url ? String(user.avatar_url) : undefined,
  };
}

const PUSH_NOTE = /^added \d+ commits?\b|\bforce[- ]pushed\b|\bre-?pushed\b/i;

/** The newest push system note (GitLab authors it as the pusher), without any extra API call. */
function findLastPush(
  discussions: Raw[],
  connection: ConnectionLike,
): { login: string; displayName: string; mine: boolean; at: number } | null {
  let best: { at: number; note: Raw } | null = null;
  for (const discussion of discussions) {
    for (const note of discussion?.notes ?? []) {
      if (!note?.system || !PUSH_NOTE.test(String(note.body || "").trim()) || !note.author) continue;
      const at = parseDate(note.created_at);
      if (!best || at >= best.at) best = { at, note };
    }
  }
  if (!best) return null;
  const author = best.note.author as Raw;
  return {
    login: String(author.username || ""),
    displayName: String(author.name || author.username || ""),
    mine: isMe(author, connection),
    at: best.at,
  };
}

function isMe(user: Raw | null | undefined, connection: ConnectionLike): boolean {
  if (!user) return false;
  const myId = String(connection.currentUserId ?? "").trim();
  if (user.id !== undefined && user.id !== null && myId) return String(user.id) === myId;
  const login = String(connection.currentUserLogin ?? "")
    .trim()
    .toLowerCase();
  return Boolean(login) && String(user.username || "").toLowerCase() === login;
}

/** GitLab review state → the vocabulary `reviewerSummary` uses (the GitHub one). */
function reviewStateLabel(state: unknown): string {
  switch (String(state || "").toLowerCase()) {
    case "approved":
      return "approved";
    case "requested_changes":
      return "changes_requested";
    case "reviewed":
      return "commented";
    case "unreviewed":
    case "re_requested":
    case "review_started":
    case "unapproved":
    case "":
      return "pending";
    default:
      return "unknown";
  }
}

/** Reviewers from `…/reviewers` (`[{ user, state }]`); without it the MR's own list, whose `state` is the ACCOUNT state. */
export function normalizeReviewers(mr: Raw, reviewers: Raw[] | undefined): GitLabReviewerRef[] {
  if (Array.isArray(reviewers)) {
    return reviewers
      .filter((r) => r?.user)
      .map((r) => ({ ...userRef(r.user), reviewState: r.state ? String(r.state) : undefined }));
  }
  return (Array.isArray(mr.reviewers) ? mr.reviewers : []).map((user: Raw) => userRef(user));
}

/**
 * That `/reviewers` returns a `state` for every reviewer is unverified (plan §5.6). A reviewer without one gets it
 * derived from what is known: an approval → `approved`; a note of theirs in a discussion → `reviewed`; otherwise
 * `unreviewed`, so "needs review" can still fire. A state GitLab did send is never overridden.
 */
export function deriveMissingReviewerStates(
  reviewers: GitLabReviewerRef[],
  approvedBy: GitLabUserRef[],
  discussions: Raw[],
): GitLabReviewerRef[] {
  if (reviewers.every((r) => r.reviewState)) return reviewers;
  const approved = new Set(approvedBy.map((u) => u.username.toLowerCase()));
  const commenters = new Set<string>();
  for (const d of discussions) {
    for (const n of Array.isArray(d?.notes) ? d.notes : []) {
      const username = String(n?.author?.username || "").toLowerCase();
      if (!n?.system && username) commenters.add(username);
    }
  }
  return reviewers.map((r) => {
    if (r.reviewState) return r;
    const username = r.username.toLowerCase();
    const reviewState = approved.has(username) ? "approved" : commenters.has(username) ? "reviewed" : "unreviewed";
    return { ...r, reviewState };
  });
}

/** `required` comes from `approvals_required` (EE) or the sum of the `approval_state` rules (Premium); `null` on Free. */
export function normalizeApprovals(
  approvals: Raw | null | undefined,
  approvalState: Raw | null | undefined,
): GitLabApprovals {
  const approvedBy: GitLabUserRef[] = (Array.isArray(approvals?.approved_by) ? approvals.approved_by : [])
    .map((entry: Raw) => userRef(entry?.user ?? entry))
    .filter((user: GitLabUserRef) => user.username);
  let required: number | null = typeof approvals?.approvals_required === "number" ? approvals.approvals_required : null;
  if (required === null && Array.isArray(approvalState?.rules)) {
    required = approvalState.rules.reduce((sum: number, rule: Raw) => sum + (Number(rule?.approvals_required) || 0), 0);
  }
  const result: GitLabApprovals = { approvedBy, approved: Boolean(approvals?.approved), required };
  if (Array.isArray(approvalState?.rules) && approvalState.rules.length) {
    const users = (list: unknown): GitLabUserRef[] =>
      (Array.isArray(list) ? list : []).map((entry: Raw) => userRef(entry?.user ?? entry)).filter((u) => u.username);
    result.rules = approvalState.rules.map((rule: Raw) => {
      const eligible = users(rule?.eligible_approvers);
      return {
        id: rule?.id ?? "",
        name: String(rule?.name || "Approval rule"),
        ...(rule?.rule_type ? { type: String(rule.rule_type) } : {}),
        approvalsRequired: Number(rule?.approvals_required) || 0,
        approved: rule?.approved === true,
        approvedBy: users(rule?.approved_by),
        ...(eligible.length ? { eligibleApprovers: eligible } : {}),
      };
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Discussions → threads + timeline (plan §5.7)
// ---------------------------------------------------------------------------

function commentOf(note: Raw): GitLabComment {
  return {
    id: String(note.id),
    author: String(note.author?.name || note.author?.username || ""),
    authorUsername: note.author?.username ? String(note.author.username) : undefined,
    body: String(note.body || ""),
    createdAt: String(note.created_at || ""),
    updatedAt: note.updated_at ? String(note.updated_at) : undefined,
    system: false,
    resolvable: note.resolvable === true,
    resolved: note.resolved === true,
  };
}

/**
 * Splits discussions into threads (non-system notes) and the timeline (system notes). `isOutdated` means the
 * position names a version other than the MR's newest `diff_refs.head_sha`; GitLab may have re-mapped it, which is
 * unverified, so the UI says "on an older version".
 */
export function normalizeDiscussions(
  discussions: Raw[],
  diffRefs: GitLabDiffRefs | null,
): { threads: GitLabThread[]; timeline: GitLabTimelineEntry[] } {
  const threads: GitLabThread[] = [];
  const timeline: GitLabTimelineEntry[] = [];
  for (const discussion of discussions) {
    const notes: Raw[] = Array.isArray(discussion?.notes) ? discussion.notes : [];
    for (const note of notes.filter((n) => n?.system)) {
      timeline.push({
        id: String(note.id),
        author: String(note.author?.name || note.author?.username || ""),
        authorUsername: note.author?.username ? String(note.author.username) : undefined,
        body: String(note.body || ""),
        createdAt: String(note.created_at || ""),
      });
    }
    const userNotes = notes.filter((n) => !n?.system);
    if (userNotes.length === 0) continue;
    const root = userNotes[0];
    const position: Raw | undefined = root.position ?? undefined;
    const resolvableNotes = userNotes.filter((n) => n.resolvable === true);
    const resolvable = resolvableNotes.length > 0;
    const thread: GitLabThread = {
      id: String(discussion.id),
      status: !resolvable ? "n/a" : resolvableNotes.every((n) => n.resolved === true) ? "resolved" : "active",
      isOutdated: Boolean(position?.head_sha && diffRefs?.headSha && position.head_sha !== diffRefs.headSha),
      comments: userNotes.map(commentOf),
      commentKind: position ? "gitlab-discussion" : "gitlab-overview",
      resolvable,
      individualNote: discussion.individual_note === true,
    };
    if (position) {
      const path = position.new_path || position.old_path;
      if (path) thread.filePath = String(path);
      const onRight = position.new_line !== null && position.new_line !== undefined;
      thread.side = onRight ? "right" : "left";
      const line = onRight ? position.new_line : position.old_line;
      if (typeof line === "number") thread.line = line;
      const rangeStart = position.line_range?.start;
      const rangeEnd = position.line_range?.end;
      const pick = (end: Raw | undefined) => (onRight ? end?.new_line : end?.old_line);
      if (typeof pick(rangeStart) === "number" && typeof pick(rangeEnd) === "number") {
        thread.lineRange = { startLine: pick(rangeStart), endLine: pick(rangeEnd) };
      }
      thread.position = {
        baseSha: String(position.base_sha || ""),
        startSha: String(position.start_sha || ""),
        headSha: String(position.head_sha || ""),
        oldPath: position.old_path ?? null,
        newPath: position.new_path ?? null,
        oldLine: position.old_line ?? null,
        newLine: position.new_line ?? null,
        lineRange: thread.lineRange ?? null,
      };
    }
    threads.push(thread);
  }
  timeline.sort((a, b) => parseDate(a.createdAt) - parseDate(b.createdAt));
  return { threads, timeline };
}

// ---------------------------------------------------------------------------
// Checks (plan §5.10)
// ---------------------------------------------------------------------------

/**
 * Rows of the Pipelines tab: the head pipeline, its jobs (an older attempt of a job that was retried is marked
 * `retried`) and external commit statuses. `projectId` is always the PIPELINE's project (fork MR pipelines run in
 * the fork), never the MR's.
 */
export function buildCheckItems(input: {
  pipeline?: Raw | null;
  jobs?: Raw[];
  statuses?: Raw[];
  /** Project of the statuses' commit, when it is not the pipeline's. */
  statusProjectId?: number;
}): GitLabCheckItem[] {
  const items: GitLabCheckItem[] = [];
  const pipeline = input.pipeline;
  const pipelineProject = Number(pipeline?.project_id) || 0;
  if (pipeline?.id) {
    const n = normalizePipelineState(pipeline.status);
    items.push({
      kind: "pipeline",
      name: String(pipeline.name || `Pipeline #${pipeline.id}`),
      state: n.state,
      rawStatus: n.rawStatus,
      projectId: pipelineProject,
      pipelineId: Number(pipeline.id),
      sha: pipeline.sha ? String(pipeline.sha) : undefined,
      ref: pipeline.ref ? String(pipeline.ref) : undefined,
      source: pipeline.source ? String(pipeline.source) : undefined,
      url: pipeline.web_url ? String(pipeline.web_url) : undefined,
      startedAt: pipeline.started_at ?? undefined,
      finishedAt: pipeline.finished_at ?? undefined,
      durationSeconds: typeof pipeline.duration === "number" ? pipeline.duration : undefined,
    });
  }
  const jobs = (input.jobs ?? []).filter((job) => job?.id);
  const newestByName = new Map<string, number>();
  for (const job of jobs) {
    const key = `${job.stage}\u0000${job.name}`;
    newestByName.set(key, Math.max(newestByName.get(key) ?? 0, Number(job.id)));
  }
  for (const job of jobs) {
    const allowFailure = job.allow_failure === true;
    const n = normalizeJobState(job.status, allowFailure);
    items.push({
      kind: "job",
      name: String(job.name || `Job #${job.id}`),
      state: n.state,
      rawStatus: n.rawStatus,
      projectId: Number(job.pipeline?.project_id) || pipelineProject,
      pipelineId: Number(job.pipeline?.id ?? pipeline?.id) || undefined,
      jobId: Number(job.id),
      stage: job.stage ? String(job.stage) : undefined,
      sha: job.pipeline?.sha ?? job.commit?.id ?? pipeline?.sha ?? undefined,
      ref: job.ref ?? job.pipeline?.ref ?? pipeline?.ref ?? undefined,
      source: pipeline?.source ?? undefined,
      allowFailure,
      url: job.web_url ? String(job.web_url) : undefined,
      details: job.failure_reason && job.failure_reason !== "unknown_failure" ? String(job.failure_reason) : undefined,
      retried: newestByName.get(`${job.stage}\u0000${job.name}`) !== Number(job.id) || job.retried === true,
      startedAt: job.started_at ?? undefined,
      finishedAt: job.finished_at ?? undefined,
      durationSeconds: typeof job.duration === "number" ? job.duration : undefined,
    });
  }
  for (const status of input.statuses ?? []) {
    if (!status?.name && !status?.id) continue;
    const allowFailure = status.allow_failure === true;
    const n = normalizeJobState(status.status, allowFailure);
    items.push({
      kind: "status",
      name: String(status.name || "Status"),
      state: n.state,
      rawStatus: n.rawStatus,
      projectId: input.statusProjectId ?? pipelineProject,
      sha: status.sha ? String(status.sha) : undefined,
      ref: status.ref ? String(status.ref) : undefined,
      allowFailure,
      url: status.target_url ? String(status.target_url) : undefined,
      details: status.description ? String(status.description) : undefined,
      startedAt: status.started_at ?? undefined,
      finishedAt: status.finished_at ?? undefined,
    });
  }
  return items;
}

/**
 * Counts. Only the CURRENT attempt of each job and external statuses are counted (a pipeline row is counted only
 * when no job is known); `manual`, `skipped`, `canceled` and allowed failures are neither failed nor passed nor
 * pending.
 */
export function buildCheckSummary(items: GitLabCheckItem[]): {
  state: "success" | "failure" | "pending" | "unknown";
  failedCount: number;
  pendingCount: number;
  passedCount: number;
  items: GitLabCheckItem[];
} {
  const hasJobs = items.some((i) => i.kind === "job");
  const counted = items.filter((i) => (i.kind === "pipeline" ? !hasJobs : !i.retried));
  const failedCount = counted.filter((i) => i.state === "failure").length;
  const pendingCount = counted.filter((i) => i.state === "pending").length;
  const passedCount = counted.filter((i) => i.state === "success").length;
  const priority = { failure: 4, pending: 3, success: 2, unknown: 1 } as const;
  const sorted = [...items].sort((a, b) => priority[b.state] - priority[a.state]);
  return {
    state: failedCount ? "failure" : pendingCount ? "pending" : passedCount ? "success" : "unknown",
    failedCount,
    pendingCount,
    passedCount,
    items: sorted,
  };
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

export interface BuildPullRequestSummaryExtras {
  /** `…/reviewers`. */
  reviewers?: Raw[];
  /** `…/approvals`. */
  approvals?: Raw | null;
  /** `…/approval_state` (Premium). */
  approvalState?: Raw | null;
  discussions?: Raw[];
  /** The full head pipeline (`GET projects/:pid/pipelines/:id`); the MR's `head_pipeline` stub is used otherwise. */
  headPipeline?: Raw | null;
  pipelineJobs?: Raw[];
  commitStatuses?: Raw[];
  /** The target project (`GET /projects/:id`), when known: gives the real clone URL and the user's access level. */
  project?: Raw | null;
  /** The fork the MR comes from (`GET /projects/:source_project_id`); without it a fork MR has `sourceRepository: null`. */
  sourceProject?: Raw | null;
  tracked?: Record<string, any>;
  workspaces?: Array<{ id: string; profileId?: string; [key: string]: unknown }>;
  gitSnapshots?: Record<string, unknown>;
  /** Defensive fallback when `connection.profileId` is empty. */
  activeProfileId?: string;
}

export function buildPullRequestSummary(
  connection: ConnectionLike,
  mr: Raw,
  extras: BuildPullRequestSummaryExtras = {},
): { summary: Record<string, any>; internals: Record<string, any> } {
  const tracked = extras.tracked ?? {};
  const iid = Number(mr.iid);
  const projectId = Number(mr.project_id);
  const prKey = createPullRequestKey(connection.id, projectId, iid);
  const hostUrl = trimTrailingSlash(connection.hostUrl || GITLAB_DEFAULT_HOST_URL);
  const fullReference = String(mr.references?.full || "");
  const projectPath = String(extras.project?.path_with_namespace || fullReference.replace(/!\d+$/, ""));
  const slash = projectPath.lastIndexOf("/");
  const owner = slash >= 0 ? projectPath.slice(0, slash) : "";
  const name = slash >= 0 ? projectPath.slice(slash + 1) : projectPath;
  const webUrl = String(mr.web_url || (projectPath ? buildMergeRequestWebUrl(hostUrl, projectPath, iid) : ""));
  const remoteUrl = extras.project
    ? buildRepositoryRemoteUrl(extras.project, hostUrl)
    : projectPath
      ? `${hostUrl}/${projectPath}.git`
      : "";
  const profileId = connection.profileId || extras.activeProfileId || "default";

  const rawDiffRefs = diffRefsFromMergeRequest(mr);
  const diffRefs = hasDiffRefs(rawDiffRefs) ? rawDiffRefs : null;
  const state = String(mr.state || "opened");
  const draft = mr.draft === true || mr.work_in_progress === true;
  const headSha = String(mr.sha || diffRefs?.headSha || "");

  // --- people and roles
  const approvals = normalizeApprovals(extras.approvals, extras.approvalState);
  const reviewers = deriveMissingReviewerStates(
    normalizeReviewers(mr, extras.reviewers),
    approvals.approvedBy,
    extras.discussions ?? [],
  );
  const isAuthor = isMe(mr.author, connection);
  const myReviewer = reviewers.find((r) => isMe(r, connection));
  const iApproved = approvals.approvedBy.some((u) => isMe(u, connection)) || myReviewer?.reviewState === "approved";
  const role = isAuthor ? "author" : myReviewer ? "reviewer" : "observer";

  const reviewerRows = new Map<
    string,
    { login: string; displayName: string; avatarUrl: string; state: string; isRequested: boolean }
  >();
  for (const r of reviewers) {
    reviewerRows.set(r.username, {
      login: r.username,
      displayName: r.name || r.username,
      avatarUrl: r.avatarUrl || "",
      state: reviewStateLabel(r.reviewState),
      isRequested: reviewStateLabel(r.reviewState) === "pending",
    });
  }
  for (const u of approvals.approvedBy) {
    reviewerRows.set(u.username, {
      login: u.username,
      displayName: u.name || u.username,
      avatarUrl: u.avatarUrl || "",
      state: "approved",
      isRequested: false,
    });
  }
  const reviewerList = [...reviewerRows.values()];
  const reviewerSummary = {
    myState: (myReviewer ? reviewerRows.get(myReviewer.username)?.state : undefined) || (iApproved ? "approved" : ""),
    myIsRequested: Boolean(myReviewer && reviewerRows.get(myReviewer.username)?.isRequested),
    approvedCount: reviewerList.filter((r) => r.state === "approved").length,
    changesRequestedCount: reviewerList.filter((r) => r.state === "changes_requested").length,
    pendingCount: reviewerList.filter((r) => r.state === "pending").length,
    totalCount: reviewerList.length,
    reviewers: reviewerList,
  };

  // --- discussions
  const discussions = extras.discussions ?? [];
  const { threads, timeline } = normalizeDiscussions(
    discussions,
    diffRefs ?? (headSha ? { baseSha: "", startSha: "", headSha } : null),
  );
  const unresolvedDiscussions = threads.filter((t) => t.resolvable && t.status === "active").length;
  const allNotes: Raw[] = discussions
    .flatMap((d) => (Array.isArray(d?.notes) ? d.notes : []))
    .filter((n: Raw) => !n?.system);
  const otherNotes = allNotes.filter((n) => !isMe(n.author, connection));
  const lastSeenAt = parseDate(tracked.lastSeenActivityAt);
  const noteTime = (n: Raw) => parseDate(n.updated_at || n.created_at);
  const newNotes = otherNotes.filter((n) => noteTime(n) > lastSeenAt);
  // Replies to the user, like Azure DevOps: only unresolved discussions count; the author is involved in every one,
  // anyone else in those they wrote in; a mention of the user counts anywhere. Notes since the user's last one.
  const mention = String(connection.currentUserLogin || "").trim();
  const mentionRe = mention
    ? new RegExp(`(^|[^\\w.-])@${mention.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i")
    : null;
  let newRepliesToMe = 0;
  for (const discussion of discussions) {
    const notes: Raw[] = (discussion?.notes ?? []).filter((n: Raw) => !n?.system);
    const resolvable = notes.filter((n) => n.resolvable === true);
    if (resolvable.length > 0 && resolvable.every((n) => n.resolved === true)) continue;
    const mine = notes.filter((n) => isMe(n.author, connection));
    const since = Math.max(lastSeenAt, 0, ...mine.map(noteTime));
    const involved = isAuthor || mine.length > 0;
    for (const n of notes) {
      if (isMe(n.author, connection) || noteTime(n) <= since) continue;
      if (involved || (mentionRe && mentionRe.test(String(n.body || "")))) newRepliesToMe += 1;
    }
  }
  const lastPush = findLastPush(discussions, connection);
  const myApprovalAt = Math.max(
    0,
    ...discussions
      .flatMap((d) => d?.notes ?? [])
      .filter(
        (n: Raw) =>
          n?.system && /^approved this merge request/i.test(String(n.body || "").trim()) && isMe(n.author, connection),
      )
      .map((n: Raw) => parseDate(n.created_at)),
  );
  const pushedAfterMyApproval = Boolean(
    iApproved && lastPush && myApprovalAt > 0 && lastPush.at > myApprovalAt && lastPush.at > lastSeenAt,
  );

  // --- checks
  const headPipelineRaw: Raw | null = extras.headPipeline ?? mr.head_pipeline ?? null;
  const checkItems = buildCheckItems({
    pipeline: headPipelineRaw,
    jobs: extras.pipelineJobs,
    statuses: extras.commitStatuses,
    statusProjectId: projectId,
  });
  const checks = buildCheckSummary(checkItems);
  // The head pipeline's identity is part of the signature: a second consecutive failing pipeline has the same
  // counts as the first one and must still raise "checks failed" again.
  const checksSignature = `${checks.failedCount}:${checks.pendingCount}:${checks.passedCount}:${headPipelineRaw?.id ?? ""}:${headPipelineRaw?.sha ?? ""}`;

  // --- change detection
  const reviewStateSignature = reviewerList
    .map((r) => `${r.login}:${r.state}`)
    .sort()
    .join("|");
  const detailedMergeStatus = String(mr.detailed_merge_status || "");
  const mergeReadiness = normalizeMergeReadiness(detailedMergeStatus, mr.merge_status);
  const hasConflicts = mr.has_conflicts === true;
  const headPipelineStatus = String(headPipelineRaw?.status || "");

  const attentionKind = inferAttentionReason({
    role,
    myReviewState: myReviewer?.reviewState,
    iApproved,
    changesRequested: reviewers.some((r) => r.reviewState === "requested_changes"),
    newRepliesToMe,
    headPipelineStatus,
    detailedMergeStatus,
    hasConflicts,
    isDraft: draft,
    pushedAfterMyApproval,
  });
  const attentionReason = state === "opened" ? gitlabAttentionLabel(attentionKind) : "";

  const lastRemoteActivityAt = toIsoOrNull(
    Math.max(parseDate(mr.updated_at), parseDate(mr.created_at), ...allNotes.map(noteTime)),
  );

  // --- workspaces
  const profileWorkspaces = (extras.workspaces ?? []).filter((ws) => (ws.profileId || "default") === profileId);
  const reviewWorkspace = findWorkspaceForPullRequest(profileWorkspaces, prKey);
  const matchingWorkspace = findMatchingWorkspace(
    { repository: { remoteUrl }, pullRequest: { sourceRefName: String(mr.source_branch || "") }, role },
    profileWorkspaces,
    (extras.gitSnapshots ?? {}) as Record<string, GitSnapshot>,
  );
  const trackedReviewWsId = tracked.reviewWorkspaceId || "";
  const trackedReviewInProfile = trackedReviewWsId && profileWorkspaces.some((ws) => ws.id === trackedReviewWsId);

  const sourceProjectId = Number(mr.source_project_id ?? projectId);
  const targetProjectId = Number(mr.target_project_id ?? projectId);
  const normalizedState = state === "opened" || state === "locked" ? "open" : state;
  const gitlab: GitLabMrSummaryFields = {
    iid,
    projectId,
    projectPath,
    webUrl,
    draft,
    state,
    sourceBranch: String(mr.source_branch || ""),
    targetBranch: String(mr.target_branch || ""),
    sourceProjectId,
    targetProjectId,
    headSha,
    diffRefs,
    // Right after creation GitLab has not computed diff_refs yet; inline comments wait for it.
    diffRefsPending: !diffRefs && state === "opened",
    detailedMergeStatus,
    mergeReadiness,
    hasConflicts,
    blockingDiscussionsResolved: mr.blocking_discussions_resolved !== false,
    approvals,
    reviewers,
    userNotesCount: Number(mr.user_notes_count) || 0,
    unresolvedDiscussions,
    autoMerge: mr.merge_when_pipeline_succeeds === true,
    mergedAt: mr.merged_at ?? null,
    closedAt: mr.closed_at ?? null,
  };

  // Push and baseline bind to the SOURCE repository (review-git reads it). Same project: the target's data; a fork:
  // only with its project object, otherwise null (nothing to verify a write against), like a deleted GitHub fork.
  const sameProject = sourceProjectId === targetProjectId;
  const sourceProject: Raw | null = sameProject ? (extras.project ?? null) : (extras.sourceProject ?? null);
  const accessLevel = Math.max(
    Number(sourceProject?.permissions?.project_access?.access_level) || 0,
    Number(sourceProject?.permissions?.group_access?.access_level) || 0,
  );
  const sourceRepository =
    sameProject || sourceProject
      ? {
          id: String(sourceProjectId),
          name: sameProject ? name : String(sourceProject?.path || sourceProject?.name || ""),
          fullName: sameProject ? projectPath : String(sourceProject?.path_with_namespace || ""),
          remoteUrl: sameProject ? remoteUrl : buildRepositoryRemoteUrl(sourceProject ?? {}, hostUrl),
          sameAsTarget: sameProject,
          canPush: sourceProject?.permissions ? accessLevel >= 30 : null,
        }
      : null;

  const summary = {
    provider: "gitlab",
    prKey,
    connectionId: connection.id,
    profileId,
    connectionLabel: connection.label || connection.id,
    hostUrl,
    repository: { id: String(projectId), owner, name, fullName: projectPath, remoteUrl, projectId },
    sourceRepository,
    pullRequest: {
      id: iid,
      number: iid,
      iid,
      title: String(mr.title || `MR !${iid}`),
      body: String(mr.description || ""),
      state: normalizedState,
      draft,
      url: webUrl,
      webUrl,
      sourceRefName: gitlab.sourceBranch,
      targetRefName: gitlab.targetBranch,
      headSha,
      sourceCommitId: headSha,
      targetCommitId: diffRefs?.baseSha || "",
      createdAt: mr.created_at || null,
      updatedAt: mr.updated_at || null,
      mergedAt: mr.merged_at || null,
      closedAt: mr.closed_at || null,
      mergeable: mergeReadiness.state === "ready" ? true : mergeReadiness.state === "blocked" ? false : null,
      mergeableState: detailedMergeStatus,
    },
    author: {
      login: String(mr.author?.username || ""),
      displayName: String(mr.author?.name || mr.author?.username || "Unknown author"),
      avatarUrl: String(mr.author?.avatar_url || ""),
    },
    role,
    reviewerSummary,
    reviewWorkspaceId: reviewWorkspace?.id || (trackedReviewInProfile ? trackedReviewWsId : ""),
    existingWorkspaceId: matchingWorkspace?.id || "",
    lastSeenActivityAt: tracked.lastSeenActivityAt || null,
    lastRemoteActivityAt,
    lastActivityAt: lastRemoteActivityAt,
    hasAttention: Boolean(attentionReason),
    attentionReason,
    attentionKind: attentionReason ? attentionKind : "",
    newCommentsCount: newNotes.length,
    threads,
    timeline,
    checks,
    commentCount: allNotes.length,
    headPipeline: headPipelineRaw
      ? {
          id: Number(headPipelineRaw.id) || 0,
          projectId: Number(headPipelineRaw.project_id) || projectId,
          status: headPipelineStatus,
          sha: String(headPipelineRaw.sha || ""),
          ref: String(headPipelineRaw.ref || ""),
          source: String(headPipelineRaw.source || ""),
          webUrl: String(headPipelineRaw.web_url || ""),
          // The relation of `head_pipeline` to a merged-results pipeline is unverified, so the UI shows sha + source.
          matchesHead: Boolean(headSha) && headPipelineRaw.sha === headSha,
        }
      : null,
    ...gitlab,
  };

  // Raw signals for the manager's sync() delta detection, kept out of the broadcast payload.
  const internals = {
    reviewStateSignature,
    headSha,
    checksSignature,
    otherNotes,
    newRepliesToMe,
    reviewerMap: new Map(reviewerList.map((r) => [r.login, r])),
    myLogin: connection.currentUserLogin || "",
    checksFailedCount: checks.failedCount,
    checksPassedCount: checks.passedCount,
    checksPendingCount: checks.pendingCount,
    checksItemCount: checks.items.length,
    detailedMergeStatus,
    headPipelineStatus,
    unresolvedDiscussions,
    updatedAt: String(mr.updated_at || ""),
    /** The MR was merged / closed by the user themselves (no notification for one's own action). */
    closedByMe: isMe(mr.merge_user ?? mr.merged_by ?? mr.closed_by, connection),
    /** Who pushed last, read from the "added N commits" / "force pushed" system notes already fetched; null when unknown. */
    lastPush,
  };

  return { summary, internals };
}
