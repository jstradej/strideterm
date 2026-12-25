import type { ReviewSourceRepository } from "../shared/types/state.js";
import type { AzureAttentionReason, AzureMyReviewStatus, AzureReviewerVia } from "./azure-devops-attention.js";
import type { LocalMergeCheck, ServerConflictFile } from "../shared/review-merge-check.js";

// ─── Local type aliases ──────────────────────────────────────────────────────

export interface AzureConnection {
  id: string;
  label?: string;
  orgUrl: string;
  login: string;
  tokenRef: string;
  enabled?: boolean;
  projectFilters?: string[];
  repositoryFilters?: string[];
  pollSeconds?: number;
  reviewRoot?: string;
  profileId?: string;
  [key: string]: unknown;
}

export interface AzureProject {
  id: string;
  name: string;
  description?: string;
  state?: string;
  [key: string]: unknown;
}

export interface AzurePrSummary {
  prKey: string;
  connectionId: string;
  orgUrl?: string;
  role?: string;
  provider?: string;
  project?: { id: string; name: string };
  repository?: { id: string; name: string; remoteUrl?: string };
  sourceRepository?: ReviewSourceRepository | null;
  pullRequest?: {
    id: string | number;
    title?: string;
    status?: string;
    mergeStatus?: string;
    sourceRefName?: string;
    targetRefName?: string;
    sourceCommitId?: string;
    isDraft?: boolean;
    closedDate?: string;
    webUrl?: string;
  };
  author?: { displayName?: string; uniqueName?: string };
  myReviewerId?: string;
  threads?: AzureThread[];
  changedFiles?: unknown[];
  localChangedFiles?: { changeType: string; path: string }[];
  /** Azure's conflicting files while `mergeStatus` is `conflicts`; null when Azure would not list them. */
  serverConflicts?: ServerConflictFile[] | null;
  localMergeCheck?: LocalMergeCheck | null;
  checks?: {
    items?: AzureCheckItem[];
    failedCount?: number;
    pendingCount?: number;
    passedCount?: number;
    optionalFailedCount?: number;
    requiredFailedCount?: number;
  };
  hasAttention?: boolean;
  attentionReason?: string;
  attentionReasons?: AzureAttentionReason[];
  isDirectReviewer?: boolean;
  reviewerVia?: AzureReviewerVia[];
  myReviewStatus?: AzureMyReviewStatus;
  newCommentsCount?: number;
  unresolvedThreadCount?: number;
  lastRemoteActivityAt?: string | null;
  lastSeenActivityAt?: string | null;
  lastActivityAt?: string | null;
  reviewWorkspaceId?: string;
  existingWorkspaceId?: string;
  [key: string]: unknown;
}

export interface AzureThread {
  id?: number | string;
  status?: string;
  filePath?: string;
  lineStart?: number;
  lineEnd?: number;
  publishedDate?: string;
  lastUpdatedDate?: string;
  comments?: AzureComment[];
  [key: string]: unknown;
}

/**
 * Poll threads carry no `codeSnippet` — only the detail fetch (`readThreadCodeSnippets`)
 * adds it. Replacing the detail's threads with them dropped every snippet until the
 * detail fetch that follows the sync put them back: the review pane's comment list
 * collapsed and re-expanded (a visible blink, scroll position lost) on every poll.
 * A thread still anchored where it was keeps its snippet; the next detail fetch
 * replaces it with a fresh one either way.
 */
export function carryOverCodeSnippets(
  previous: AzureThread[] | undefined,
  next: AzureThread[] | undefined,
): AzureThread[] | undefined {
  if (!previous?.length || !next?.length) return next;
  const byId = new Map(previous.filter((thread) => thread.codeSnippet).map((thread) => [String(thread.id), thread]));
  if (!byId.size) return next;
  return next.map((thread) => {
    const before = byId.get(String(thread.id));
    if (
      !before ||
      thread.codeSnippet !== undefined ||
      before.filePath !== thread.filePath ||
      before.lineStart !== thread.lineStart ||
      before.lineEnd !== thread.lineEnd
    )
      return thread;
    return { ...thread, codeSnippet: before.codeSnippet };
  });
}

export interface AzureComment {
  id?: number | string;
  content?: string;
  parentCommentId?: number;
  commentType?: string | number;
  author?: { id?: string; displayName?: string; uniqueName?: string; mailAddress?: string };
  publishedDate?: string;
  lastUpdatedDate?: string;
  threadId?: number | string;
  threadStatus?: string;
  [key: string]: unknown;
}

export interface AzureCheckItem {
  id?: string;
  kind?: string;
  evaluationId?: string | null;
  name?: string;
  state?: string;
  buildId?: string | number | null;
  errorMessage?: string;
  [key: string]: unknown;
}

export interface TrackedPullRequest {
  key?: string;
  connectionId?: string;
  pullRequestId?: string | number;
  repositoryId?: string;
  projectName?: string;
  repositoryName?: string;
  reviewWorkspaceId?: string;
  lastRemoteActivityAt?: string | null;
  lastVoteSignature?: string | null;
  reviewerVotes?: Record<string, { vote: number; commitId: string }>;
  lastMergeStatus?: string | null;
  lastSourceCommitId?: string | null;
  lastConcernsMe?: boolean;
  lastSeenActivityAt?: string | null;
  lastNotifiedActivityAt?: string | null;
  [key: string]: unknown;
}

// Same membership as the inbox's "Needs my review" + "My pull requests":
// author, or reviewer directly or through a group, unless the review was
// declined or a colleague already covered the group's vote.
export function azurePullRequestConcernsMe(summary: { role?: unknown; myReviewStatus?: unknown }): boolean {
  if (summary.role === "author") return true;
  return summary.role === "reviewer" && summary.myReviewStatus !== "covered" && summary.myReviewStatus !== "declined";
}

export interface ReviewCheckout {
  mode?: string;
  rootPath: string;
  cacheRepoPath?: string;
}

export interface ReviewWorkspace {
  id: string;
  name?: string;
  kind?: string;
  profileId?: string;
  cwd?: string;
  panels?: unknown[];
  review?: {
    provider?: string;
    prKey?: string;
    connectionId?: string;
    project?: { id?: string; name?: string };
    repository?: { id?: string; name?: string; remoteUrl?: string };
    pullRequest?: {
      sourceRefName?: string;
      targetRefName?: string;
      id?: string | number;
      title?: string;
      status?: string;
    };
    checkout?: ReviewCheckout;
    parentWorkspaceId?: string;
    role?: string;
    sourceRepository?: ReviewSourceRepository | null;
    sourceBaselineSha?: string;
    orgUrl?: string;
  };
  quickfix?: Record<string, unknown>;
  [key: string]: unknown;
}
