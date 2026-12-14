/**
 * Wire shapes shared by the GitLab backend, the IPC/remote transport and the
 * renderer. Pure types and constants (no runtime imports) so the renderer can
 * use them. The plan is `.private/gitlab-integration-plan.md` (§5.3, §5.7,
 * §5.9, §5.10); where this file and the plan disagree, this file is the
 * contract the parallel work was built against.
 */

/** `${connectionId}:${projectId}:${iid}` — projectId is the numeric GitLab project id (plan §2.3). */
export type GitLabPrKey = string;

export type GitLabMergeReadinessState = "ready" | "blocked" | "pending" | "unknown";

export interface GitLabMergeReadiness {
  state: GitLabMergeReadinessState;
  reason?: string;
}

export interface GitLabUserRef {
  id: number | string;
  username: string;
  name?: string;
  avatarUrl?: string;
}

export interface GitLabReviewerRef extends GitLabUserRef {
  /** unreviewed | review_started | reviewed | requested_changes | approved | unapproved | re_requested */
  reviewState?: string;
}

/** One approval rule of `approval_state` (Premium/Ultimate). */
export interface GitLabApprovalRule {
  id: number | string;
  name: string;
  /** `rule_type` (`regular`, `any_approver`, `code_owner`, ...). */
  type?: string;
  approvalsRequired: number;
  approved: boolean;
  approvedBy: GitLabUserRef[];
  /** Who could still approve; only when GitLab names them. */
  eligibleApprovers?: GitLabUserRef[];
}

export interface GitLabApprovals {
  approvedBy: GitLabUserRef[];
  approved: boolean;
  /** Only from `approval_state` (Premium); null on Free. */
  required: number | null;
  /** The individual rules, only when GitLab returned `approval_state` rules. */
  rules?: GitLabApprovalRule[];
}

/** `diff_refs` of the newest MR version. All three are empty until GitLab has computed the diff. */
export interface GitLabDiffRefs {
  baseSha: string;
  startSha: string;
  headSha: string;
}

export type GitLabCheckKind = "pipeline" | "job" | "status";

/** One row of the Pipelines tab (plan §5.10). Also the `checkItem` of rerun/cancel. */
export interface GitLabCheckItem {
  kind: GitLabCheckKind;
  name: string;
  /** Normalised bucket used for counting: success | failure | pending | unknown. */
  state: "success" | "failure" | "pending" | "unknown";
  /** The original GitLab status (`success`, `failed`, `manual`, `canceled`, `skipped`, …) — always kept. */
  rawStatus: string;
  /** Always taken from the pipeline, never from the MR (fork MR pipelines run in the fork). */
  projectId: number;
  pipelineId?: number;
  jobId?: number;
  stage?: string;
  sha?: string;
  ref?: string;
  /** `merge_request_event`, `push`, … */
  source?: string;
  allowFailure?: boolean;
  url?: string;
  details?: string;
  /** Attempt number / retried marker, so a retried job is not confused with its replacement. */
  retried?: boolean;
  startedAt?: string;
  finishedAt?: string;
  durationSeconds?: number;
}

export interface GitLabComment {
  id: string;
  author: string;
  authorUsername?: string;
  body: string;
  createdAt: string;
  updatedAt?: string;
  /** System notes go to the timeline, never into threads. */
  system: boolean;
  resolvable?: boolean;
  resolved?: boolean;
}

export interface GitLabThreadPosition {
  baseSha: string;
  startSha: string;
  headSha: string;
  oldPath: string | null;
  newPath: string | null;
  oldLine: number | null;
  newLine: number | null;
  lineRange?: { startLine: number; endLine: number } | null;
}

export interface GitLabThread {
  /** GitLab discussion id. */
  id: string;
  status: "active" | "resolved" | "n/a";
  /** The position names a version older than the MR's newest `diff_refs`; the UI says "on an older version". */
  isOutdated: boolean;
  filePath?: string;
  side?: "left" | "right";
  line?: number;
  lineRange?: { startLine: number; endLine: number };
  position?: GitLabThreadPosition;
  comments: GitLabComment[];
  commentKind: "gitlab-discussion" | "gitlab-overview";
  resolvable: boolean;
  individualNote: boolean;
}

export interface GitLabDiffFileFlags {
  newPath: string;
  oldPath: string;
  newFile: boolean;
  renamedFile: boolean;
  deletedFile: boolean;
  binary?: boolean;
  collapsed?: boolean;
  tooLarge?: boolean;
  generated?: boolean;
}

export interface GitLabMrSummaryFields {
  iid: number;
  projectId: number;
  /** `references.full` without `!iid`, e.g. `group/sub/project`. */
  projectPath: string;
  webUrl: string;
  draft: boolean;
  /** GitLab state: opened | merged | closed | locked. */
  state: string;
  sourceBranch: string;
  targetBranch: string;
  sourceProjectId: number;
  targetProjectId: number;
  headSha: string;
  diffRefs: GitLabDiffRefs | null;
  diffRefsPending: boolean;
  detailedMergeStatus: string;
  mergeReadiness: GitLabMergeReadiness;
  hasConflicts: boolean;
  blockingDiscussionsResolved: boolean;
  approvals: GitLabApprovals;
  reviewers: GitLabReviewerRef[];
  userNotesCount: number;
  unresolvedDiscussions: number;
  autoMerge: boolean;
  mergedAt?: string | null;
  closedAt?: string | null;
}

/** Result of reading a job log: only the tail, ANSI/OSC stripped, never audited or broadcast. */
export interface GitLabJobLogResult {
  prKey: GitLabPrKey;
  jobId: number;
  projectId: number;
  text: string;
  /** The log was longer than `maxBytes`; `text` is the tail. */
  truncated: boolean;
  totalBytes: number | null;
  /** Link to the original log on GitLab. */
  webUrl: string;
  /** The log expired or was erased on the server. */
  expired?: boolean;
  /** The read hit its time limit: `text` is the tail of what had arrived and `truncated` is true too. */
  timedOut?: boolean;
}

/** Project catalogue job log. Same bounded tail, with project/pipeline identity instead of an MR key. */
export interface GitLabProjectJobLogResult {
  jobId: number;
  projectId: number;
  pipelineId: number;
  text: string;
  truncated: boolean;
  totalBytes: number | null;
  timedOut?: boolean;
}

export const GITLAB_JOB_LOG_DEFAULT_MAX_BYTES = 512 * 1024;

/** Comment payload sent from the renderer; the backend adds `baseSha/startSha/headSha` to anchors itself. */
export type GitLabCommentInput =
  | { kind: "general"; prKey: GitLabPrKey; body: string }
  | {
      kind: "inline";
      prKey: GitLabPrKey;
      body: string;
      anchor: {
        oldPath: string;
        newPath: string;
        side: "left" | "right";
        /** 1-based line on the chosen side. For an unchanged line send both via oldLine/newLine. */
        oldLine?: number;
        newLine?: number;
        lineRange?: { startLine: number; endLine: number };
      };
    }
  | { kind: "reply"; prKey: GitLabPrKey; body: string; discussionId: string };

/** Versioned inline-draft anchor stored with a draft in the review bridge store (plan §5.9). */
export interface GitLabDraftAnchor {
  v: 2;
  provider: "gitlab";
  baseSha: string;
  startSha: string;
  headSha: string;
  oldPath: string;
  newPath: string;
  oldLine?: number;
  newLine?: number;
  lineRange?: { startLine: number; endLine: number };
  side: "left" | "right";
}

export type GitLabReviewDecision = "approve" | "unapprove" | "request_changes" | "reviewed";

/** Per-item state of a publish operation (plan §5.8). */
export type GitLabPublishItemState =
  "pending" | "published" | "needs-anchor" | "verify-on-gitlab" | "failed" | "draft-created";

export const GITLAB_MIN_SUPPORTED_VERSION = "17.0";
