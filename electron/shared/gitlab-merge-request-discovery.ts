export type GitLabMergeRequestSearchState = "all" | "opened" | "closed" | "merged";

export const gitLabMergeRequestSearchTitlePattern = /^[^\p{Cc}\p{Zl}\p{Zp}]{0,120}$/u;
export const gitLabMergeRequestSearchBranchPattern = /^[a-z\d_][a-z\d._/-]{0,119}$/i;
export const gitLabMergeRequestSearchAuthorPattern = /^[a-z\d][a-z\d._-]{0,38}$/i;
export const gitLabMergeRequestSearchLabelPattern = /^[^",\\\p{Cc}\p{Zl}\p{Zp}]{1,100}$/u;
export const gitLabMergeRequestSearchStates = ["all", "opened", "closed", "merged"] as const;

export interface GitLabMergeRequestSearchRequest {
  connectionId: string;
  query: string;
  state?: GitLabMergeRequestSearchState;
  draft?: boolean;
  author?: string;
  label?: string;
  head?: string;
  base?: string;
  page?: number;
}
export type GitLabMergeRequestSearch = GitLabMergeRequestSearchRequest;

export interface GitLabMergeRequestLookup {
  connectionId: string;
  reference: string;
  expectedProjectId?: number;
  expectedIid?: number;
  expectedHeadSha?: string;
}

export interface GitLabMergeRequestSearchItem {
  prKey: string;
  projectId: number;
  projectPath: string;
  iid: number;
  title: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  webUrl: string;
  headSha?: string;
  updatedAt?: string;
}

export interface GitLabMergeRequestSearchResult {
  items: GitLabMergeRequestSearchItem[];
  partial: boolean;
  nextPage?: number;
}

export interface GitLabMergeRequestPreview {
  prKey: string;
  connectionId: string;
  projectId: number;
  projectPath: string;
  iid: number;
  title: string;
  body: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  webUrl: string;
  sourceBranch: string;
  targetBranch: string;
  headSha: string;
  baseSha: string;
  followed: boolean;
  updatedAt?: string;
  files: Array<{
    path: string;
    status: string;
    patch: string;
    additions: number;
    deletions: number;
    collapsed: boolean;
    tooLarge: boolean;
    binary: boolean;
  }>;
  partial: boolean;
}
