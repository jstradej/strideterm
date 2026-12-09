import { expect, test, vi } from "vitest";
import { readGitHubReviewHistory } from "./github-review-history.js";

const target = { baseSha: "a".repeat(40), previousHeadSha: "b".repeat(40), headSha: "c".repeat(40) };
const previousMergeBase = "d".repeat(40);
const compare = (base: string, merge: string, status = "ahead") => ({
  base_commit: { sha: base },
  merge_base_commit: { sha: merge },
  status,
});

test("requires both a fast-forward from the checkpoint and an unchanged merge base", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(compare(target.previousHeadSha, target.previousHeadSha))
    .mockResolvedValueOnce(compare(target.baseSha, previousMergeBase))
    .mockResolvedValueOnce(compare(target.baseSha, previousMergeBase));
  await expect(readGitHubReviewHistory(target, read)).resolves.toEqual({
    state: "verified",
    mergeBaseSha: previousMergeBase,
  });
  expect(read.mock.calls).toEqual([
    [target.previousHeadSha, target.headSha],
    [target.baseSha, target.headSha],
    [target.baseSha, target.previousHeadSha],
  ]);
});

test.each(["behind", "diverged"])("reports a rewritten history when GitHub says %s", async (status) => {
  const read = vi.fn().mockResolvedValueOnce(compare(target.previousHeadSha, previousMergeBase, status));
  await expect(readGitHubReviewHistory(target, read)).resolves.toEqual({ state: "rewritten" });
  expect(read).toHaveBeenCalledOnce();
});

test("does not allow a comparison with a moved merge base or an unrelated response", async () => {
  const changedBase = vi
    .fn()
    .mockResolvedValueOnce(compare(target.previousHeadSha, target.previousHeadSha))
    .mockResolvedValueOnce(compare(target.baseSha, target.baseSha))
    .mockResolvedValueOnce(compare(target.baseSha, previousMergeBase));
  await expect(readGitHubReviewHistory(target, changedBase)).resolves.toEqual({ state: "merge-base-changed" });
  const mismatched = vi.fn().mockResolvedValue(compare(target.baseSha, target.previousHeadSha));
  await expect(readGitHubReviewHistory(target, mismatched)).resolves.toEqual({ state: "unavailable" });
});
