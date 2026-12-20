export type ReviewNotificationCommentTarget =
  | { kind: "azure-thread-comment"; threadId: string; commentId: string }
  | { kind: "gitea-issue-comment" | "gitea-review-comment"; commentId: string }
  | { kind: "github-issue-comment"; commentId: string }
  | { kind: "github-review-comment"; commentId: string; threadId?: string }
  | { kind: "gitlab-discussion-note"; discussionId: string; noteId: string }
  | { kind: "gitlab-overview-note"; discussionId: string; noteId: string };
