import { z } from "zod";

const sha = z.string().regex(/^[a-f0-9]{40}$/i);

export const gitLabReviewHistorySchema = z
  .object({
    prKey: z.string().min(1).max(512),
    connectionId: z.string().min(1).max(200),
    profileId: z.string().min(1).max(200),
    projectId: z.number().int().positive(),
    headSha: sha,
    baseSha: sha,
    previousHeadSha: sha,
    previousBaseSha: sha,
    previousMergeBaseSha: sha.optional(),
    requestId: z.uuid().optional(),
  })
  .strict();
export type GitLabReviewHistoryRequest = z.infer<typeof gitLabReviewHistorySchema>;

export type GitLabReviewHistoryResult =
  | { state: "verified"; mergeBaseSha: string }
  | { state: "rewritten" | "merge-base-changed" | "base-changed" | "unavailable" };
