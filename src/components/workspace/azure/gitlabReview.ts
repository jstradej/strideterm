/**
 * Renderer-side shaping of a GitLab merge request for the shared review panes. The panes (Summary, Comments, Files,
 * Pipelines) were written against the Azure DevOps / GitHub detail shape; this maps the GitLab wire shapes
 * (`electron/shared/gitlab-types.ts`) onto the fields they read, so the panes stay provider-neutral and a GitLab
 * value never falls through into an Azure code path.
 */
import { gitlabServerHasConflicts } from "../../../../electron/shared/review-merge-check.js";
import type { GitLabCheckItem, GitLabDiffFileFlags, GitLabThread } from "../../../../electron/shared/gitlab-types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;

/** `data-comment-kind` values the notification focus code (`ReviewNotificationCommentTarget`) matches on. */
export function gitlabNoteKind(commentKind: unknown): "gitlab-discussion-note" | "gitlab-overview-note" {
  return commentKind === "gitlab-overview" ? "gitlab-overview-note" : "gitlab-discussion-note";
}

/** A GitLab thread in the shape `useReviewComments`, the Comments tab and the inline annotations read. */
export function normalizeGitLabThread(thread: GitLabThread | Loose): Loose {
  const t = thread as Loose;
  const noteKind = gitlabNoteKind(t.commentKind);
  const line = typeof t.line === "number" ? t.line : (t.lineRange?.endLine ?? null);
  return {
    ...t,
    id: String(t.id),
    commentKind: t.commentKind === "gitlab-overview" ? "gitlab-overview" : "gitlab-discussion",
    status: t.status === "resolved" ? "resolved" : t.status === "active" ? "active" : "n/a",
    isDeleted: false,
    filePath: t.filePath || "",
    lineStart: line,
    lineEnd: t.lineRange?.endLine ?? null,
    lineRangeStart: t.lineRange?.startLine ?? null,
    lineSide: t.side === "left" ? "old" : "new",
    lineIsStale: t.isOutdated === true,
    resolvable: t.resolvable === true,
    comments: ((t.comments || []) as Loose[])
      .filter((c) => c.system !== true)
      .map((c) => ({
        id: String(c.id),
        parentCommentId: 0,
        content: String(c.body || ""),
        publishedDate: c.createdAt || null,
        lastUpdatedDate: c.updatedAt || null,
        commentType: "text",
        commentKind: noteKind,
        author: { displayName: String(c.author || c.authorUsername || ""), login: c.authorUsername || "" },
      })),
  };
}

export function normalizeGitLabThreads(threads: unknown): Loose[] {
  return Array.isArray(threads) ? threads.map((t) => normalizeGitLabThread(t as Loose)) : [];
}

/**
 * GitLab's pull request → the fields the shared panes read (`id`, `isDraft`, `description`, `creationDate`,
 * `status`, `mergeStatus`, `sourceCommitId`, `targetCommitId`), keeping every original field.
 */
export function normalizeGitLabPullRequest(pr: Loose): Loose {
  const state = String(pr.state || "");
  return {
    ...pr,
    id: pr.iid ?? pr.number ?? pr.id,
    isDraft: pr.draft === true || pr.isDraft === true,
    description: pr.body ?? pr.description ?? "",
    creationDate: pr.createdAt ?? pr.creationDate,
    status: state === "open" || state === "opened" ? "active" : state || "unknown",
    sourceCommitId: pr.headSha || pr.sourceCommitId || "",
    targetCommitId: pr.targetCommitId || "",
    webUrl: pr.webUrl || pr.url || "",
  };
}

const MERGE_REASONS: Record<string, string> = {
  checking: "GitLab is still checking whether this can be merged",
  unchecked: "GitLab has not checked mergeability yet",
  ci_must_pass: "The pipeline must pass first",
  ci_still_running: "The pipeline is still running",
  discussions_not_resolved: "Discussions must be resolved first",
  draft_status: "The merge request is a draft",
  not_approved: "More approvals are required",
  not_open: "The merge request is not open",
  need_rebase: "The source branch must be rebased",
  conflict: "Merge conflicts",
  external_status_checks: "External status checks have not passed",
  jira_association_missing: "A Jira issue association is missing",
  requested_changes: "A reviewer requested changes",
  merge_request_blocked: "Blocked by another merge request",
  security_policy_violations: "Blocked by a security policy",
  locked_paths: "Locked paths need approval",
  locked_lfs_files: "Locked LFS files need approval",
  title_regex: "The title does not match the required pattern",
};

export function gitlabMergeReasonText(code: unknown): string {
  const key = String(code || "");
  return MERGE_REASONS[key] || (key ? key.replace(/_/g, " ") : "");
}

/** Merge readiness text of a GitLab summary (`mergeReadiness` + the reason from `detailed_merge_status`). */
export function gitlabMergeLabel(detail: Loose | null | undefined): {
  text: string;
  conflicts: boolean;
  clean: boolean;
} {
  const readiness = (detail?.mergeReadiness || {}) as { state?: string; reason?: string };
  const conflicts = gitlabServerHasConflicts(detail);
  const reason = readiness.reason ? readiness.reason : gitlabMergeReasonText(detail?.detailedMergeStatus);
  if (conflicts) return { text: "Merge conflicts", conflicts: true, clean: false };
  if (readiness.state === "ready") return { text: "Ready to merge", conflicts: false, clean: true };
  if (readiness.state === "blocked")
    return { text: reason ? `Blocked: ${reason}` : "Blocked", conflicts: false, clean: false };
  if (readiness.state === "pending")
    return { text: reason ? `Pending: ${reason}` : "Pending", conflicts: false, clean: false };
  return { text: reason || "", conflicts: false, clean: false };
}

export function gitlabFileFlags(detail: Loose | null | undefined, path: string): GitLabDiffFileFlags | null {
  const files = (detail?.diffFiles || []) as GitLabDiffFileFlags[];
  const normalized = String(path || "").replace(/^\/+/, "");
  return files.find((f) => f.newPath === normalized) || files.find((f) => f.oldPath === normalized) || null;
}

/** Why an inline comment cannot be started on this file; empty when it can. */
export function gitlabInlineBlockReason(detail: Loose | null | undefined, path: string): string {
  const refs = detail?.diffRefs as { baseSha?: string; startSha?: string; headSha?: string } | null | undefined;
  if (!refs || !refs.baseSha || !refs.startSha || !refs.headSha) {
    return detail?.diffRefsPending === false
      ? "GitLab has no diff for this merge request yet."
      : "GitLab is still preparing the diff. Inline comments are available once it is ready.";
  }
  const flags = gitlabFileFlags(detail, path);
  if (flags?.tooLarge)
    return "GitLab does not show this file's diff because it is too large, so it cannot be commented on inline.";
  if (flags?.collapsed) return "GitLab collapsed this file's diff, so it cannot be commented on inline.";
  if (flags?.binary) return "A binary file cannot be commented on inline.";
  return "";
}

/** Short badges for the diff header: collapsed / too large / generated / binary. */
export function gitlabFileBadges(flags: GitLabDiffFileFlags | null | undefined): string[] {
  if (!flags) return [];
  const out: string[] = [];
  if (flags.tooLarge) out.push("too large");
  if (flags.collapsed) out.push("collapsed");
  if (flags.generated) out.push("generated");
  if (flags.binary) out.push("binary");
  return out;
}

/** Stable key of a GitLab check row (the wire item carries none). */
export function gitlabCheckId(item: Loose): string {
  const target = item.jobId ?? item.pipelineId ?? item.name;
  return `${item.kind}:${item.projectId ?? ""}:${target}${item.retried ? ":retried" : ""}`;
}

export type GitLabCheckBucket = "failed" | "passed" | "pending" | "other";

/** `manual`, `skipped`, `canceled` and allowed failures are shown apart and never count as a failure. */
export function gitlabCheckBucket(item: Loose): GitLabCheckBucket {
  const raw = String(item.rawStatus || "").toLowerCase();
  if (["manual", "skipped", "canceled", "cancelled"].includes(raw)) return "other";
  // Accepts the wire state (failure/success/pending) and the normalised one (failed/succeeded/pending): the Pipelines
  // tab re-buckets rows that `normalizeGitLabCheckItem` already rewrote.
  const failed = item.state === "failure" || item.state === "failed" || raw === "failed";
  if (item.allowFailure === true && failed) return "other";
  if (failed) return "failed";
  if (item.state === "success" || item.state === "succeeded") return "passed";
  if (item.state === "pending") return "pending";
  return "other";
}

/** A GitLab check row in the shape the Pipelines tab reads (`id`, `state`, `stateLabel`, `startTime`, …). */
export function normalizeGitLabCheckItem(item: GitLabCheckItem | Loose): Loose {
  const i = item as Loose;
  const bucket = gitlabCheckBucket(i);
  return {
    ...i,
    id: gitlabCheckId(i),
    state:
      bucket === "failed"
        ? "failed"
        : bucket === "passed"
          ? "succeeded"
          : bucket === "pending"
            ? "pending"
            : "not-applicable",
    stateLabel: String(i.rawStatus || i.state || ""),
    startTime: i.startedAt,
    finishTime: i.finishedAt,
    optional: i.allowFailure === true ? true : undefined,
    description: i.details,
  };
}

/** The `checkItem` payload of rerun / cancel: the backend identifies a GitLab check by kind + the numeric ids, no string id. */
export function gitlabCheckPayload(item: Loose): {
  kind: string;
  name: string;
  jobId?: number;
  pipelineId?: number;
  projectId?: number;
} {
  return {
    kind: String(item.kind),
    name: String(item.name || ""),
    ...(typeof item.jobId === "number" ? { jobId: item.jobId } : {}),
    ...(typeof item.pipelineId === "number" ? { pipelineId: item.pipelineId } : {}),
    ...(typeof item.projectId === "number" ? { projectId: item.projectId } : {}),
  };
}

const RERUNNABLE = new Set(["failed", "canceled", "cancelled", "success", "skipped"]);
const CANCELABLE = new Set(["running", "pending", "created", "preparing", "waiting_for_resource", "scheduled"]);

/** Rerun: a job (retry) or a pipeline (retry failed jobs); an external status has no retry endpoint. */
export function gitlabCanRerun(item: Loose): boolean {
  if (item.kind === "job") return typeof item.jobId === "number" && RERUNNABLE.has(String(item.rawStatus || ""));
  if (item.kind === "pipeline")
    return typeof item.pipelineId === "number" && ["failed", "canceled"].includes(String(item.rawStatus || ""));
  return false;
}

export function gitlabCanCancel(item: Loose): boolean {
  if (item.kind === "job") return typeof item.jobId === "number" && CANCELABLE.has(String(item.rawStatus || ""));
  if (item.kind === "pipeline")
    return typeof item.pipelineId === "number" && CANCELABLE.has(String(item.rawStatus || ""));
  return false;
}

export type GitLabPublishStepState =
  "pending" | "published" | "needs-anchor" | "verify-on-gitlab" | "failed" | "draft-created";

export interface GitLabPublishStep {
  id: string;
  label: string;
  state: GitLabPublishStepState;
  detail: string;
  /** A link to check the outcome on GitLab (the note, or the merge request). */
  href?: string;
}

export const GITLAB_PUBLISH_STATE_TEXT: Record<GitLabPublishStepState, string> = {
  pending: "Waiting",
  published: "Published",
  "needs-anchor": "Needs a new anchor",
  "verify-on-gitlab": "Verify on GitLab",
  failed: "Failed",
  "draft-created": "Saved as a draft on GitLab",
};

const STEP_STATES = new Set<string>(Object.keys(GITLAB_PUBLISH_STATE_TEXT));

/** The journalled publish operation of the review bridge (`publishOperations[]`, written by `gitlab-publish.ts`). */
export interface GitLabPublishOperationView {
  operationId: string;
  kind: "publish" | "send-as-review";
  state: "running" | "needs-attention" | "done";
  webUrl?: string;
  decision?: string;
  items?: Array<{
    commentKey: string;
    location?: string;
    body?: string;
    state: string;
    message?: string;
    url?: string;
  }>;
  bulk?: { state: string; message?: string };
  approve?: { state: string; message?: string };
  error?: string;
}

const itemLabel = (item: { location?: string; body?: string }): string => {
  const text = String(item.body || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return item.location ? `${item.location}${text ? ` · ${text}` : ""}` : text || "Comment";
};

/**
 * Steps of one publish operation exactly as the backend recorded them: one per comment (its own state and link), then
 * the bulk publication and the approval as separate steps with their own results. Nothing is guessed from the sync
 * queue: only an explicit `verify-on-gitlab` says a comment may have reached GitLab.
 */
export function gitlabPublishSteps(operation: GitLabPublishOperationView | null | undefined): GitLabPublishStep[] {
  if (!operation) return [];
  const steps: GitLabPublishStep[] = (operation.items || []).map((item) => ({
    id: item.commentKey,
    label: itemLabel(item),
    state: (STEP_STATES.has(item.state) ? item.state : "failed") as GitLabPublishStepState,
    detail: String(item.message || ""),
    ...(item.url ? { href: item.url } : {}),
  }));
  if (operation.bulk && operation.bulk.state !== "skipped") {
    const state = operation.bulk.state;
    steps.push({
      id: "bulk",
      label: "Publish the review",
      state: state === "published" ? "published" : state === "verify-on-gitlab" ? "verify-on-gitlab" : "failed",
      detail: String(operation.bulk.message || ""),
      ...(operation.webUrl ? { href: operation.webUrl } : {}),
    });
  }
  if (operation.approve) {
    const state = operation.approve.state;
    steps.push({
      id: "approve",
      label: "Approval",
      state: state === "done" ? "published" : state === "pending" ? "pending" : "failed",
      detail: String(operation.approve.message || ""),
    });
  }
  return steps;
}

/** A review that stopped part-way and still holds draft notes or an unfinished step: offered for finish / discard. */
export function gitlabRecoverableReview(
  operations: GitLabPublishOperationView[] | null | undefined,
): GitLabPublishOperationView | null {
  return (
    (operations || []).find(
      (op) =>
        op.kind === "send-as-review" &&
        op.state !== "done" &&
        ((op.items || []).some((item) => item.state === "draft-created") ||
          op.bulk?.state === "verify-on-gitlab" ||
          op.approve?.state === "failed" ||
          op.approve?.state === "pending"),
    ) || null
  );
}
