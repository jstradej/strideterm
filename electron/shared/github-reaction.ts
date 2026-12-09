export const gitHubReactionLabels = {
  "+1": "Thumbs up",
  "-1": "Thumbs down",
  laugh: "Laugh",
  confused: "Confused",
  heart: "Heart",
  hooray: "Hooray",
  eyes: "Eyes",
  rocket: "Rocket",
} as const;

export type GitHubReaction = keyof typeof gitHubReactionLabels;

export type GitHubReactionRequest = {
  prKey: string;
  commentId: number;
  commentKind: "github-review-comment" | "github-issue-comment";
  reaction: GitHubReaction;
  present: boolean;
};
