import type { GitLabReviewHistoryRequest, GitLabReviewHistoryResult } from "../shared/gitlab-review-history.js";

export interface GitLabReviewHistoryRefs {
  headSha: string;
  startSha: string;
  baseSha: string;
}

/** Fail closed unless the live MR version still matches and GitLab proves a fast-forward from the saved head. */
export async function readGitLabReviewHistory(
  request: Pick<
    GitLabReviewHistoryRequest,
    "headSha" | "baseSha" | "previousHeadSha" | "previousBaseSha" | "previousMergeBaseSha"
  >,
  current: GitLabReviewHistoryRefs,
  mergeBase: (oldHead: string, newHead: string) => Promise<string | undefined>,
): Promise<GitLabReviewHistoryResult> {
  if (current.startSha !== request.baseSha) return { state: "unavailable" };
  if (request.previousBaseSha !== current.startSha) return { state: "base-changed" };
  if (current.headSha !== request.headSha) return { state: "unavailable" };
  try {
    const ancestor = await mergeBase(request.previousHeadSha, current.headSha);
    if (!ancestor) return { state: "unavailable" };
    if (ancestor.toLowerCase() !== request.previousHeadSha.toLowerCase()) return { state: "rewritten" };
    if (request.previousMergeBaseSha && current.baseSha !== request.previousMergeBaseSha) {
      return { state: "merge-base-changed" };
    }
    return { state: "verified", mergeBaseSha: current.baseSha };
  } catch {
    return { state: "unavailable" };
  }
}
