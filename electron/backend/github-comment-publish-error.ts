export class GitHubCommentPublishUncertainError extends Error {
  constructor() {
    super("GitHub did not confirm the comment. Check the pull request before queueing this draft again.");
    this.name = "GitHubCommentPublishUncertainError";
  }
}

export class GitHubReviewPublishUncertainError extends Error {
  constructor(cause: unknown, review: "inline review" | "review" = "inline review") {
    super(`GitHub did not confirm the ${review}. Check the pull request before retrying.`, { cause });
    this.name = "GitHubReviewPublishUncertainError";
  }
}
