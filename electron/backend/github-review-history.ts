import { z } from "zod";
import {
  githubCommitShaSchema,
  type GitHubReviewHistoryRequest,
  type GitHubReviewHistoryResult,
} from "../shared/github-review-history.js";

const compareResponse = z.object({
  base_commit: z.object({ sha: githubCommitShaSchema }),
  merge_base_commit: z.object({ sha: githubCommitShaSchema }),
  status: z.enum(["ahead", "behind", "identical", "diverged"]),
});

export async function readGitHubReviewHistory(
  { headSha, baseSha, previousHeadSha }: Pick<GitHubReviewHistoryRequest, "headSha" | "baseSha" | "previousHeadSha">,
  read: (from: string, to: string) => Promise<unknown>,
): Promise<GitHubReviewHistoryResult> {
  const compare = async (from: string, to: string) => {
    if (from === to) return { status: "identical", mergeBaseSha: from };
    const result = compareResponse.safeParse(await read(from, to));
    return result.success && result.data.base_commit.sha === from
      ? { status: result.data.status, mergeBaseSha: result.data.merge_base_commit.sha }
      : undefined;
  };
  if (previousHeadSha !== headSha) {
    const history = await compare(previousHeadSha, headSha);
    if (!history || history.status === "identical") return { state: "unavailable" };
    if (history.status !== "ahead" || history.mergeBaseSha !== previousHeadSha) return { state: "rewritten" };
  }
  const current = compare(baseSha, headSha);
  const previous = previousHeadSha === headSha ? current : compare(baseSha, previousHeadSha);
  const [present, saved] = await Promise.all([current, previous]);
  if (!present || !saved) return { state: "unavailable" };
  if (present.mergeBaseSha !== saved.mergeBaseSha) return { state: "merge-base-changed" };
  return { state: "verified", mergeBaseSha: present.mergeBaseSha };
}
