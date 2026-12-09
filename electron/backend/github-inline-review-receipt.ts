export interface GitHubInlineReviewReceipt {
  reviewId: number;
  auditOperationId: string;
  state: "COMMENTED" | "APPROVED" | "CHANGES_REQUESTED";
  commitId: string;
  accountId: string;
  pullRequestUrl: string;
}
export const gitHubReviewStates = {
  COMMENT: "COMMENTED",
  APPROVE: "APPROVED",
  REQUEST_CHANGES: "CHANGES_REQUESTED",
} as const;
