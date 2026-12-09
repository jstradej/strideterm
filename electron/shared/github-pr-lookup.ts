import type { GitHubIssue } from "./github-issue.js";

export type GitHubPullRequestStack =
  | {
      status: "member";
      number: number;
      trunk: string;
      layers: GitHubPullRequestStackLayer[];
      open?: true;
      id: number;
      mergeScope?: GitHubPullRequestStackMergeScope;
    }
  | { status: "none" | "unsupported" | "unknown" };

export interface GitHubStackBase {
  parentNumber: number;
  parentUrl: string;
  parentHeadSha: string;
  parentBaseSha?: string;
  parentNodeId?: string;
  parentRestId?: number;
  trunk: string;
  confirmation?: string;
}

export type GitHubStackBasePreview =
  | (GitHubStackBase & { status: "create" })
  | (GitHubStackBase & { status: "append"; stackNumber: number; stackId: number })
  | { status: "none" | "unknown" | "not-top" | "unsupported" };

export type GitHubConfirmedStackBase = Extract<GitHubStackBasePreview, { parentNumber: number }>;

export interface GitHubPendingStackRegistration {
  profileId: string;
  origin: string;
  accountId: string;
  sourceBranch: string;
  targetBranch: string;
  pullRequestNodeId?: string;
  pullRequestRestId?: number;
  repositoryId?: string;
  sourceRepositoryId?: number;
  base: GitHubConfirmedStackBase;
}

export interface GitHubPullRequestStackMergeScope {
  stackId: number;
  target: number;
  layers: Array<{
    number: number;
    nodeId?: string;
    restId?: number;
    headSha: string;
    baseSha?: string;
    sourceBranch?: string;
    targetBranch?: string;
    sourceRepositoryId?: number;
    targetRepositoryId?: number;
    draft: boolean;
  }>;
}

export interface GitHubPullRequestStackLayer {
  number: number;
  nodeId?: string;
  restId?: number;
  title: string;
  webUrl: string;
  state: "open" | "draft" | "closed" | "merged";
}

export const gitHubMergeRequestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type GitHubAsyncMergeRequestResult =
  | { status: "pending"; expectedHeadSha: string; action: "default" | "direct_merge" | "merge_queue" }
  | { status: "merged"; mergeCommitSha: string }
  | { status: "enqueued" | "failed" | "not-found" | "unavailable" };

export interface GitHubMergeRequestInspection {
  request: GitHubAsyncMergeRequestResult;
  pullRequestState: "merged" | "closed" | "open";
  queue: "enqueued" | "not-enqueued" | "unknown";
}

export interface GitHubReviewThreadLookup {
  nextCursor?: string;
  threadId: string;
  rootId: number;
  replies: Array<{
    id: number;
    body: string;
    createdAt: string;
    updatedAt: string;
    parentCommentId: number;
    author: { login: string; displayName: string };
  }>;
}

export interface GitHubPullRequestLookup {
  prKey: string;
  repository: string;
  number: number;
  pullRequestNodeId?: string;
  pullRequestRestId?: number;
  /** Base repository id; set by the identity-only lookup so a later write can pin it. */
  repositoryId?: string;
  title: string;
  body: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  webUrl: string;
  sourceBranch: string;
  sourceRepository?: string;
  canWorkHere?: boolean;
  headSha?: string;
  baseSha?: string;
  targetBranch: string;
  followed?: boolean;
  stack?: GitHubPullRequestStack;
  stackRegistrationPending?: boolean;
  mergeQueue?: "enqueued";
  mergeRequest?: GitHubMergeRequestInspection;
  files?: Array<{ path: string; status: string }>;
  patch?: string;
  patchAdditions?: number;
  patchDeletions?: number;
  filesTruncated?: boolean;
  filesNextPage?: number;
  activity?: GitHubIssue["activity"];
  reviewThread?: GitHubReviewThreadLookup;
}

export const gitHubPullRequestTitleQueryPattern = /^[\p{L}\p{N}\p{M} ._/-]+$/u;

export const gitHubPullRequestSearchBranchPattern = /^[a-z\d_][a-z\d._/-]{0,119}$/i;

export const gitHubPullRequestSearchAuthorPattern = /^[a-z\d][a-z\d_-]{0,38}$/i;

export const gitHubPullRequestSearchLabelPattern = /^[^",\\\p{Cc}\p{Zl}\p{Zp}]{1,100}$/u;

export const gitHubPullRequestSearchStates = ["all", "open", "closed", "merged"] as const;
export type GitHubPullRequestSearchState = (typeof gitHubPullRequestSearchStates)[number];

export interface GitHubPullRequestSearchResult {
  items: Array<Pick<GitHubPullRequestLookup, "number" | "repository" | "title" | "webUrl"> & { draft?: boolean }>;
  partial: boolean;
  nextPage?: number;
  reachedResultLimit?: number;
}

export interface GitHubClosedPullRequest {
  repository: string;
  number: number;
  title: string;
  webUrl: string;
  closedAt: string;
  merged: boolean;
}

export interface GitHubClosedPullRequests {
  items: GitHubClosedPullRequest[];
  partial: boolean;
  nextPage?: number;
  reachedResultLimit?: number;
}

export const gitHubPullRequestSearchPageSize = 30;
export const gitHubPullRequestSearchPageLimit = 5;

export const gitHubNamedPullRequestTemplatePattern =
  /^(?:(?:\.github|docs)\/)?PULL_REQUEST_TEMPLATE\/[^/\\\x00-\x1f\x7f]+\.[mM][dD](?![\s\S])/u;
export interface GitHubPullRequestLabelsRequest {
  workspaceId: string;
  rootPath?: string;
  connectionId: string;
  pullRequestUrl: string;
  labels: string[];
  confirmation?: string;
}

export type GitHubPullRequestLabelsResult =
  | { kind: "preview"; confirmation: string; account: string; repository: string; number: number; labels: string[] }
  | { kind: "applied"; labels: string[] };

export type GitHubPullRequestAssigneesRequest = Omit<GitHubPullRequestLabelsRequest, "labels"> & {
  assignees: string[];
};

export type GitHubPullRequestAssigneesResult =
  | { kind: "preview"; confirmation: string; account: string; repository: string; number: number; assignees: string[] }
  | { kind: "applied"; assignees: string[] };

export type GitHubPullRequestReviewerRequest = Omit<GitHubPullRequestLabelsRequest, "labels"> & {
  reviewer: string;
};

export type GitHubPullRequestReviewerResult =
  | { kind: "preview"; confirmation: string; account: string; repository: string; number: number; reviewer: string }
  | { kind: "applied"; reviewer: string };
