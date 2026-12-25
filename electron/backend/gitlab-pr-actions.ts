import path from "node:path";
import { isGitLabRequestError } from "./gitlab-api.js";
import { publishReviewDrafts, type GitLabPublishResult, type PublishReviewDraftsInput } from "./gitlab-publish.js";
import type {
  ReviewPrAction,
  ReviewPrActionOptions,
  ReviewPrActionOutcome,
  ReviewPrActionSnapshot,
  ReviewPrCheck,
} from "../shared/review-pr-actions.js";
import type { GitLabCommentInput, GitLabDraftAnchor, GitLabReviewDecision } from "../shared/gitlab-types.js";
import { isGitLabDraftAnchor } from "../shared/review-draft-anchor.js";
import { matchesGitLabProjectFilters as matchesProjectFilters } from "../shared/gitlab-host.js";
import { buildCheckItems, buildCheckSummary } from "./gitlab-pr-summary.js";
import {
  anchorMatchesDiffRefs,
  buildRangeFallbackBody,
  hasDiffRefs,
  positionForGitLabAnchor,
  resolveInlineAnchor,
  type GitLabApiDiffFile,
  type InlineAnchorInput,
} from "./gitlab-anchor.js";
import { gitlabSupportsInlineRanges, normalizeMergeReadiness } from "./gitlab-utils.js";
import { reviewPrActionSnapshotFingerprint } from "./shared/review-pr-action-fingerprint.js";
import {
  errorText,
  projectPathOf,
  mrStateToPrState,
  DRAFT_PREFIX,
  type GitLabManagerConnection,
  type Raw,
  type GitLabCommentResult,
} from "./gitlab-manager-support.js";
import type { GitLabManager } from "./gitlab-manager.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- GitLab responses are open-ended JSON decoded by the summary builders */

export async function addPullRequestComment(
  this: GitLabManager,
  input: GitLabCommentInput & { callerProfileId?: string; anchor?: unknown },
): Promise<GitLabCommentResult> {
  const { prKey } = input;
  const text = String(input.body ?? "");
  if (!text.trim()) throw new Error("The comment is empty.");
  const ref = this.resolveMr(prKey, input);
  const { connection, token, projectId, iid } = ref;

  let result: Raw;
  if (input.kind === "reply") {
    if (!input.discussionId) throw new Error("A reply needs the discussion it belongs to.");
    result = await this.gl.replyToDiscussion(connection, token, projectId, iid, input.discussionId, text);
    this.invalidate(prKey);
    return { discussionId: String(input.discussionId), noteId: String(result?.id ?? "") };
  }
  if (input.kind === "general") {
    result = await this.gl.createDiscussion(connection, token, projectId, iid, { body: text });
  } else if (input.kind === "inline") {
    const { newest, refs, behind } = await this.newestVersion(connection, token, projectId, iid);
    if (!newest || !hasDiffRefs(refs) || behind) {
      throw new Error("GitLab is still preparing the diff; try again in a moment.");
    }
    let body = text;
    let anchor: GitLabDraftAnchor;
    let files: GitLabApiDiffFile[] = [];
    if (isGitLabDraftAnchor(input.anchor)) {
      // A draft anchor names the version it was made on; a newer version means the line may have moved.
      if (!anchorMatchesDiffRefs(input.anchor, refs)) {
        throw new Error(
          "The merge request changed since this comment was anchored (new commits). Re-add it on the current diff, then publish.",
        );
      }
      anchor = input.anchor;
      if (anchor.lineRange) {
        const version = await this.gl.getVersion(connection, token, projectId, iid, newest.id);
        files = version?.diffs || [];
      }
    } else {
      const version = await this.gl.getVersion(connection, token, projectId, iid, newest.id);
      files = version?.diffs || [];
      const resolved = resolveInlineAnchor({
        input: input.anchor as InlineAnchorInput,
        diffRefs: refs,
        files,
        supportsRange: gitlabSupportsInlineRanges(connection.server?.version),
      });
      if (!resolved.ok) throw new Error(resolved.message);
      anchor = resolved.anchor;
      if (resolved.rangeFallback) body = buildRangeFallbackBody(body, resolved.rangeFallback);
    }
    result = await this.gl.createDiscussion(connection, token, projectId, iid, {
      body,
      position: positionForGitLabAnchor(anchor, files),
    });
  } else {
    throw new Error("Unknown comment kind.");
  }
  this.invalidate(prKey);
  return { discussionId: String(result?.id ?? ""), noteId: String(result?.notes?.[0]?.id ?? "") };
}

export async function updateThreadStatus(
  this: GitLabManager,
  {
    prKey,
    discussionId,
    resolved,
    callerProfileId,
  }: {
    prKey: string;
    discussionId: string;
    resolved: boolean;
    callerProfileId?: string;
  },
): Promise<{ discussionId: string; resolved: boolean }> {
  const { connection, token, projectId, iid } = this.resolveMr(prKey, { callerProfileId });
  await this.gl.setDiscussionResolved(connection, token, projectId, iid, String(discussionId), resolved === true);
  this.invalidate(prKey);
  return { discussionId: String(discussionId), resolved: resolved === true };
}

/** Publish queued drafts per item, or "Send as review" and its recovery (plan §5.8): see `gitlab-publish.ts`. */
async function publishReviewDraftsMethod(
  this: GitLabManager,
  input: PublishReviewDraftsInput,
): Promise<GitLabPublishResult> {
  try {
    return await publishReviewDrafts(this.getPublishDeps(), this.reviewBridgeStore as never, input);
  } finally {
    this.invalidate(input.prKey);
  }
}
export { publishReviewDraftsMethod as publishReviewDrafts };

export async function setReviewDecision(
  this: GitLabManager,
  {
    prKey,
    decision,
    expectedSha,
    callerProfileId,
  }: {
    prKey: string;
    decision: GitLabReviewDecision;
    expectedSha: string;
    callerProfileId?: string;
  },
): Promise<{ decision: GitLabReviewDecision; ok: true }> {
  const { connection, token, projectId, iid } = this.resolveMr(prKey, { callerProfileId });
  if (!expectedSha) throw new Error("The merge request head SHA is required.");
  if (decision === "approve") {
    try {
      await this.gl.approveMergeRequest(connection, token, projectId, iid, { sha: expectedSha });
    } catch (error) {
      throw this.explain(error, {
        409: "The merge request changed since you reviewed it (new commits). Refresh and approve the current version.",
        401: "GitLab answered 401 to the approval: the token may be invalid or expired, or GitLab does not allow you to approve this merge request (for example you are its author or have already approved).",
        403: "GitLab refused the approval: the token or your role is not allowed to approve this merge request.",
      });
    }
  } else if (decision === "unapprove") {
    await this.gl.unapproveMergeRequest(connection, token, projectId, iid);
  } else if (decision === "request_changes" || decision === "reviewed") {
    if (connection.capabilities?.requestChanges !== "yes") {
      throw new Error("This GitLab connection does not support requesting changes (it needs a Premium plan).");
    }
    const mr = await this.gl.getMergeRequest(connection, token, projectId, iid);
    if (String(mr.sha) !== expectedSha) {
      throw new Error("The merge request changed since you reviewed it (new commits). Refresh and try again.");
    }
    // `bulk_publish` without `ids` publishes every pending draft note of the user: refuse when there are any.
    const drafts = await this.gl.listDraftNotes(connection, token, projectId, iid);
    if (drafts.items.length > 0) {
      throw new Error(
        "You have pending draft comments on this merge request in GitLab. Publish or delete them there first, or use Send as review.",
      );
    }
    await this.gl.bulkPublishDraftNotes(connection, token, projectId, iid, {
      reviewerState: decision === "request_changes" ? "requested_changes" : "reviewed",
    });
  } else {
    throw new Error("Unknown review decision.");
  }
  this.invalidate(prKey);
  return { decision, ok: true };
}

export async function editMergeRequest(
  this: GitLabManager,
  prKey: string,
  fields: { title?: string; description?: string; reviewerIds?: number[]; assigneeIds?: number[] },
  opts: { callerProfileId: string; assertCurrent: () => Promise<void> },
) {
  const ref = this.resolveMr(prKey, opts);
  let title: string | undefined;
  if (fields.title !== undefined) {
    const mr = await this.gl.getMergeRequest(ref.connection, ref.token, ref.projectId, ref.iid);
    const subject = fields.title.replace(DRAFT_PREFIX, "").trim();
    if (!subject || DRAFT_PREFIX.test(subject)) throw new Error("Use a merge request title without a draft prefix.");
    title = mr.draft === true || mr.work_in_progress === true ? `Draft: ${subject}` : subject;
  }
  await opts.assertCurrent();
  const updated = await this.gl.updateMergeRequest(ref.connection, ref.token, ref.projectId, ref.iid, {
    ...fields,
    title,
  });
  this.invalidate(prKey);
  return updated;
}

/** A GitLab error with a friendlier text for the statuses named in `byStatus`; any other error is returned unchanged. */
export function explain(this: GitLabManager, error: unknown, byStatus: Record<number, string>): Error {
  if (isGitLabRequestError(error)) {
    const text = byStatus[error.status];
    if (text) return new Error(`${text} (GitLab: ${error.detail})`, { cause: error });
  }
  return error instanceof Error ? error : new Error(String(error));
}

// ---------------------------------------------------------------------------
// PR actions (plan §5.8)
// ---------------------------------------------------------------------------

export async function getPullRequestActionSnapshot(
  this: GitLabManager,
  prKey: string,
  _options: { fresh: true },
  opts: { callerProfileId?: string } = {},
): Promise<ReviewPrActionSnapshot> {
  const { connection, token, projectId, iid, connectionId } = this.resolveMr(prKey, opts);
  const mr = await this.gl.getMergeRequest(connection, token, projectId, iid);
  const prState = mrStateToPrState(mr?.state);
  if (!prState)
    throw new Error(`GitLab returned an unsupported merge request state: ${String(mr?.state) || "missing"}.`);
  const locked = String(mr.state) === "locked";
  const [pipelinePart, approvals, reviewers, approvalState] = await Promise.all([
    this.loadPipelinePart(connection, token, mr),
    this.softly(this.gl.getApprovals(connection, token, projectId, iid), null),
    this.softly(this.gl.listReviewers(connection, token, projectId, iid), [] as Raw[]),
    this.loadApprovalState(connection, token, projectId, iid),
  ]);
  const items = buildCheckItems({
    pipeline: pipelinePart.headPipeline,
    jobs: pipelinePart.pipelineJobs,
    statuses: pipelinePart.commitStatuses,
    statusProjectId: projectId,
  });
  const summary = buildCheckSummary(items);
  const hasJobs = items.some((i) => i.kind === "job");
  const counted = items.filter((i) => (i.kind === "pipeline" ? !hasJobs : !i.retried));
  const checkRows: ReviewPrCheck[] = counted.map((item) => ({
    name: item.name,
    state: item.state,
    kind: item.kind,
    ...(item.url ? { url: item.url } : {}),
    ...(item.details ? { details: item.details } : {}),
  }));

  const isDraft = mr.draft === true || mr.work_in_progress === true;
  const autoMerge = mr.merge_when_pipeline_succeeds === true;
  let mergeReadiness: ReviewPrActionSnapshot["mergeReadiness"];
  if (locked) mergeReadiness = { state: "pending", reason: "GitLab is merging this merge request right now." };
  else if (prState !== "open") mergeReadiness = { state: "blocked", reason: "Merge request is not open." };
  else mergeReadiness = normalizeMergeReadiness(mr.detailed_merge_status, mr.merge_status);

  const me = await this.currentIdentity(connection, token).catch(() => null);
  const isAuthor = Boolean(me?.id) && String(mr.author?.id) === me?.id;
  const iApproved = (approvals?.approved_by || []).some((entry: Raw) => String((entry.user ?? entry)?.id) === me?.id);
  const supportedActions: ReviewPrAction[] = locked
    ? []
    : prState === "open"
      ? [
          ...(!isAuthor && !iApproved ? (["approve"] as ReviewPrAction[]) : []),
          ...(mergeReadiness.state === "ready" ? (["merge"] as ReviewPrAction[]) : []),
          ...(!autoMerge && !isDraft ? (["enable_auto_merge"] as ReviewPrAction[]) : []),
          ...(autoMerge ? (["disable_auto_merge"] as ReviewPrAction[]) : []),
          ...(isDraft ? (["set_ready"] as ReviewPrAction[]) : (["set_draft"] as ReviewPrAction[])),
          "close",
        ]
      : prState === "closed"
        ? ["reopen"]
        : [];

  const targetPath = projectPathOf(mr) || String(projectId);
  let sourcePath = targetPath;
  if (Number(mr.source_project_id) !== Number(mr.target_project_id)) {
    const source = await this.getProjectCached(connection, token, Number(mr.source_project_id)).catch(() => null);
    sourcePath = String(source?.path_with_namespace || "");
  }
  const requiredApprovals =
    approvalState && Array.isArray(approvalState.rules)
      ? approvalState.rules.reduce((sum: number, rule: Raw) => sum + (Number(rule?.approvals_required) || 0), 0)
      : null;
  return {
    provider: "gitlab",
    prKey,
    connectionId,
    repository: targetPath,
    number: iid,
    ...(mr.web_url ? { url: String(mr.web_url) } : {}),
    title: String(mr.title || ""),
    state: prState,
    isDraft,
    autoMerge,
    source: { repository: sourcePath, branch: String(mr.source_branch || ""), sha: String(mr.sha || "") },
    target: {
      repository: targetPath,
      branch: String(mr.target_branch || ""),
      // The newest diff's start commit: the target tip the MR was compared against.
      sha: String(mr.diff_refs?.start_sha || mr.diff_refs?.base_sha || ""),
    },
    checks: {
      state: summary.state,
      total: counted.length,
      successful: summary.passedCount,
      failed: summary.failedCount,
      pending: summary.pendingCount,
      items: checkRows,
    },
    mergeReadiness,
    review: {
      approvals: (approvals?.approved_by || []).length,
      changesRequested: (reviewers || []).filter((r: Raw) => r?.state === "requested_changes").length,
      requiredApprovals,
    },
    supportedActions,
  };
}

export async function executePullRequestAction(
  this: GitLabManager,
  {
    prKey,
    action,
    options = {},
    expectedSnapshot,
    callerProfileId,
    assertCurrent,
  }: {
    prKey: string;
    action: ReviewPrAction;
    options?: ReviewPrActionOptions;
    expectedSnapshot: ReviewPrActionSnapshot;
    callerProfileId?: string;
    assertCurrent?: () => void | Promise<void>;
  },
): Promise<ReviewPrActionOutcome> {
  if (options.mergeMethod === "rebase") {
    throw new Error(
      "GitLab decides how a merge request is merged (merge commit, semi-linear, fast-forward) in the project's settings; choose merge or squash.",
    );
  }
  const { connection, token, projectId, iid } = this.resolveMr(prKey, { callerProfileId });
  const snapshot = await this.getPullRequestActionSnapshot(prKey, { fresh: true }, { callerProfileId });
  if (reviewPrActionSnapshotFingerprint(snapshot) !== reviewPrActionSnapshotFingerprint(expectedSnapshot)) {
    throw new Error("Merge request changed since the action was proposed. Refresh and propose it again.");
  }
  if (!snapshot.source.sha || !snapshot.source.branch || !snapshot.target.branch) {
    throw new Error("Cannot act on a merge request without complete source and target identity and commit SHAs.");
  }
  if (!snapshot.supportedActions.includes(action)) throw new Error(`GitLab does not support the ${action} action.`);
  if (action === "merge" && snapshot.mergeReadiness.state !== "ready") {
    throw new Error(
      snapshot.mergeReadiness.reason || "GitLab has not confirmed that this merge request is ready to merge.",
    );
  }
  const sha = expectedSnapshot.source.sha;
  const squash = options.mergeMethod === "squash" ? true : options.mergeMethod === "merge" ? false : undefined;
  const caps = connection.capabilities;
  let message = "GitLab accepted the merge request action.";
  let confirmed = false;
  if (assertCurrent && action !== "set_draft" && action !== "set_ready") await assertCurrent();
  try {
    if (action === "approve") {
      await this.gl.approveMergeRequest(connection, token, projectId, iid, { sha });
    } else if (action === "merge") {
      const result = await this.gl.mergeMergeRequest(connection, token, projectId, iid, { sha, squash });
      confirmed = result?.state === "merged";
      message = confirmed ? "GitLab merged the merge request." : message;
    } else if (action === "enable_auto_merge") {
      const result = await this.gl.mergeMergeRequest(connection, token, projectId, iid, {
        sha,
        squash,
        autoMerge: true,
        autoMergeParam: caps?.autoMergeParam ?? "merge_when_pipeline_succeeds",
      });
      confirmed = result?.merge_when_pipeline_succeeds === true || result?.state === "merged";
    } else if (action === "disable_auto_merge") {
      await this.gl.cancelAutoMerge(connection, token, projectId, iid, caps?.cancelAutoMerge ?? "legacy");
    } else if (action === "close" || action === "reopen") {
      const result = await this.gl.updateMergeRequest(connection, token, projectId, iid, {
        stateEvent: action === "close" ? "close" : "reopen",
      });
      confirmed = mrStateToPrState(result?.state) === (action === "close" ? "closed" : "open");
    } else if (action === "set_draft" || action === "set_ready") {
      // The title switch is unverified as an API toggle: re-read right before the write, refuse when the title
      // or draft flag moved since the preview, and confirm by reading `draft` back.
      const fresh = await this.gl.getMergeRequest(connection, token, projectId, iid);
      if (String(fresh.title || "") !== expectedSnapshot.title || (fresh.draft === true) !== expectedSnapshot.isDraft) {
        throw new Error(
          "The merge request title or draft state changed since the action was proposed. Refresh and propose it again.",
        );
      }
      const wantDraft = action === "set_draft";
      const stripped = String(fresh.title || "").replace(DRAFT_PREFIX, "");
      const title = wantDraft ? `Draft: ${stripped}` : stripped;
      if (assertCurrent) await assertCurrent();
      const result = await this.gl.updateMergeRequest(connection, token, projectId, iid, { title });
      confirmed = (result?.draft === true) === wantDraft && result?.draft !== undefined;
    } else {
      throw new Error(`GitLab does not support the ${action} action.`);
    }
  } catch (error) {
    throw this.explain(error, {
      405: "GitLab refused to merge directly (merge trains or merge-when-pipeline-succeeds are enforced). Use auto-merge instead.",
      409: "The merge request changed since the action was proposed (its head moved). Refresh and propose it again.",
      422: "GitLab cannot perform this action on the merge request in its current state.",
    });
  }
  this.invalidate(prKey);
  let refreshed: ReviewPrActionSnapshot | undefined;
  let refreshWarning = "";
  try {
    refreshed = await this.getPullRequestActionSnapshot(prKey, { fresh: true }, { callerProfileId });
  } catch (error) {
    refreshWarning = "GitLab accepted the action, but the follow-up refresh failed.";
    this.log.warn("GitLab action succeeded but follow-up refresh failed", { prKey, action, err: errorText(error) });
  }
  if (!confirmed && refreshed) {
    confirmed =
      (action === "approve" && refreshed.review.approvals > snapshot.review.approvals) ||
      (action === "set_draft" && refreshed.isDraft) ||
      (action === "set_ready" && !refreshed.isDraft) ||
      (action === "enable_auto_merge" && refreshed.autoMerge === true) ||
      (action === "disable_auto_merge" && refreshed.autoMerge === false) ||
      (action === "close" && refreshed.state === "closed") ||
      (action === "reopen" && refreshed.state === "open") ||
      (action === "merge" && refreshed.state === "merged");
  }
  if (!confirmed) message = "GitLab accepted the action, but the resulting state is not confirmed.";
  return {
    provider: "gitlab",
    prKey,
    action,
    status: confirmed ? "completed" : "accepted",
    message: refreshWarning ? `${message} ${refreshWarning}` : message,
    ...(refreshWarning ? { warning: refreshWarning } : {}),
    ...(refreshed ? { snapshot: refreshed } : {}),
  };
}

// ---------------------------------------------------------------------------
// Workspace git operations: branches, Create MR
// ---------------------------------------------------------------------------

export async function listRemoteBranches(
  this: GitLabManager,
  connectionId: string,
  projectId: number | string,
  search?: string,
): Promise<string[]> {
  this.setAuditContext({ connectionId, userInitiated: true });
  const { connection, token } = this.resolveGl(connectionId);
  const result = await this.gl.listBranches(connection, token, Number(projectId), { search });
  return (result.items as Raw[]).map((branch) => String(branch.name));
}

export async function resolveProjectPipelineScope(
  this: GitLabManager,
  connectionId: string,
  projectId: number,
  callerProfileId?: string,
): Promise<{ connection: GitLabManagerConnection; token: string; project: Raw }> {
  if (!Number.isSafeInteger(projectId) || projectId <= 0) throw new Error("A valid GitLab project id is required.");
  this.setAuditContext({ connectionId, userInitiated: true });
  const { connection, token } = this.resolveGl(connectionId);
  this.assertCallerProfile(connection, callerProfileId);
  // Permission and path checks are security decisions; do not make them from the UI cache.
  const project = await this.gl.getProject(connection, token, projectId);
  if (Number(project.id) !== projectId)
    throw new Error("GitLab returned a different project than the selected project.");
  const path = String(project.path_with_namespace || "");
  if (!path || !matchesProjectFilters(path, connection.projectFilters)) {
    throw new Error("That GitLab project is outside this connection's configured project scope.");
  }
  return { connection, token, project };
}

export function assertProjectPipelineScopeUnchanged(
  this: GitLabManager,
  connectionId: string,
  original: GitLabManagerConnection,
  originalToken: string,
  projectPath: string,
): void {
  const latest = this.resolveGl(connectionId);
  if (
    latest.connection.id !== original.id ||
    latest.connection.profileId !== original.profileId ||
    latest.connection.hostUrl !== original.hostUrl ||
    latest.connection.tokenRef !== original.tokenRef ||
    latest.token !== originalToken ||
    JSON.stringify(latest.connection.projectFilters || []) !== JSON.stringify(original.projectFilters || []) ||
    !matchesProjectFilters(projectPath, latest.connection.projectFilters)
  ) {
    throw new Error("This GitLab connection changed while the pipeline action was being prepared; retry it.");
  }
}

export function assertCanWriteProjectPipelines(this: GitLabManager, project: Raw): void {
  const permissions = project.permissions || {};
  const access = Math.max(
    Number(permissions.project_access?.access_level || 0),
    Number(permissions.group_access?.access_level || 0),
  );
  if (project.archived === true || access < 30) {
    throw new Error("This GitLab account does not have permission to change pipelines in that project.");
  }
}

export async function resolveProjectIssueScope(
  this: GitLabManager,
  connectionId: string,
  projectId: number,
  callerProfileId?: string,
): Promise<{ connection: GitLabManagerConnection; token: string; project: Raw }> {
  if (!Number.isSafeInteger(projectId) || projectId <= 0) throw new Error("A valid GitLab project id is required.");
  this.setAuditContext({ connectionId, userInitiated: true });
  const { connection, token } = this.resolveGl(connectionId);
  this.assertCallerProfile(connection, callerProfileId);
  const project = await this.gl.getProject(connection, token, projectId);
  if (Number(project.id) !== projectId)
    throw new Error("GitLab returned a different project than the selected project.");
  const path = String(project.path_with_namespace || "");
  if (!path || !matchesProjectFilters(path, connection.projectFilters)) {
    throw new Error("That GitLab project is outside this connection's configured project scope.");
  }
  return { connection, token, project };
}

export function assertProjectIssueScopeUnchanged(
  this: GitLabManager,
  connectionId: string,
  original: GitLabManagerConnection,
  originalToken: string,
  projectPath: string,
): void {
  const latest = this.resolveGl(connectionId);
  if (
    latest.connection.id !== original.id ||
    latest.connection.profileId !== original.profileId ||
    latest.connection.hostUrl !== original.hostUrl ||
    latest.connection.tokenRef !== original.tokenRef ||
    latest.token !== originalToken ||
    JSON.stringify(latest.connection.projectFilters || []) !== JSON.stringify(original.projectFilters || []) ||
    !matchesProjectFilters(projectPath, latest.connection.projectFilters)
  ) {
    throw new Error("This GitLab connection changed while the issue action was being prepared; retry it.");
  }
}
