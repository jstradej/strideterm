import { type GiteaReviewRevision } from "../shared/gitea-requests.js";

import { type GitHubDiffIdentity, type GitHubDiffSnapshot } from "./github-review-anchor.js";

/**
 * A remote thread id: a number for Azure DevOps and GitHub, GitLab's opaque string discussion id
 * (40 hex characters). A numeric string is a number (callers have always been allowed to pass one);
 * a digit string too long to be a safe integer stays a string so it is never rounded.
 */
export function normalizeThreadId(value: unknown): number | string | null {
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : null;
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  if (/^\d+$/u.test(text) && Number.isSafeInteger(Number(text))) return Number(text);
  return text;
}

export const isThreadId = (value: unknown): boolean => normalizeThreadId(value) !== null;

// SQLite rows returned by DatabaseSync are plain objects; we cast to this
// record type throughout to avoid per-field casts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SqlRow = Record<string, any>;

export interface ClaimedDraft {
  queueEntry: SqlRow;
  draftRow: SqlRow;
  commentRow: SqlRow;
}

export interface InlineReviewSelection {
  draftId: string;
  draftUpdatedAt: string;
  queueUpdatedAt: string;
}

export interface SyncSummary {
  prKey: string;
  provider?: string;
  connectionId?: string;
  existingWorkspaceId?: string;
  reviewWorkspaceId?: string;
  repository?: { id?: string; name?: string };
  project?: { id?: string; name?: string };
  pullRequest?: {
    id?: string | number;
    title?: string;
    sourceCommitId?: string;
    targetCommitId?: string;
    sourceRefName?: string;
    targetRefName?: string;
    status?: string;
    webUrl?: string;
    url?: string;
    mergeStatus?: string;
    creationDate?: string | null;
  };
  role?: string;
  lastRemoteActivityAt?: string | null;
  lastSeenActivityAt?: string | null;
  changedFiles?: unknown[];
  githubDiffRevision?: GitHubDiffSnapshot | null;
  giteaRevision?: GiteaReviewRevision;
  githubDiffIdentity?: GitHubDiffIdentity;
  githubReviewCommentsPartial?: boolean;
  localChangedFiles?: unknown[];
  attentionReason?: string;
  myVote?: number;
  checks?: unknown;
  author?: unknown;
  reviewerSummary?: unknown;
  threads?: Record<string, unknown>[];
  issueComments?: {
    id?: string | number;
    body?: string;
    createdAt?: string | null;
    updatedAt?: string | null;
    author?: Record<string, unknown>;
  }[];
}

export function toJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export function fromJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || !value.trim()) {
    return fallback;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
