import { z } from "zod";

export const githubCommitShaSchema = z.string().regex(/^[a-f0-9]{40}$/i);
export const gitHubReviewHistorySchema = z
  .object({
    prKey: z.string().min(1).max(512),
    accountId: z.string().regex(/^[1-9]\d*$/),
    repositoryId: z.string().regex(/^[1-9]\d*$/),
    headSha: githubCommitShaSchema,
    baseSha: githubCommitShaSchema,
    previousHeadSha: githubCommitShaSchema,
    requestId: z.uuid().optional(),
  })
  .strict();
export type GitHubReviewHistoryRequest = z.infer<typeof gitHubReviewHistorySchema>;

export type GitHubReviewHistoryResult =
  { state: "verified"; mergeBaseSha: string } | { state: "rewritten" | "merge-base-changed" | "unavailable" };
