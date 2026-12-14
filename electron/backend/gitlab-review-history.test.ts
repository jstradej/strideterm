import { expect, it, vi } from "vitest";
import { readGitLabReviewHistory } from "./gitlab-review-history.js";

const savedHead = "a".repeat(40);
const currentHead = "b".repeat(40);
const target = { headSha: currentHead, baseSha: "c".repeat(40), startSha: "d".repeat(40) };
const request = {
  headSha: currentHead,
  baseSha: target.startSha,
  previousHeadSha: savedHead,
  previousBaseSha: target.startSha,
  previousMergeBaseSha: target.baseSha,
};

it("verifies a GitLab fast-forward when the saved head is the common ancestor", async () => {
  const mergeBase = vi.fn().mockResolvedValue(savedHead);
  await expect(readGitLabReviewHistory(request, target, mergeBase)).resolves.toEqual({
    state: "verified",
    mergeBaseSha: target.baseSha,
  });
  expect(mergeBase).toHaveBeenCalledWith(savedHead, currentHead);
});

it("keeps force-pushed, retargeted and stale MR revisions unverified", async () => {
  const mergeBase = vi.fn().mockResolvedValue("e".repeat(40));
  await expect(readGitLabReviewHistory(request, target, mergeBase)).resolves.toEqual({ state: "rewritten" });
  await expect(
    readGitLabReviewHistory({ ...request, previousBaseSha: "f".repeat(40) }, target, mergeBase),
  ).resolves.toEqual({ state: "base-changed" });
  await expect(readGitLabReviewHistory({ ...request, headSha: "f".repeat(40) }, target, mergeBase)).resolves.toEqual({
    state: "unavailable",
  });
});

it("fails closed if GitLab cannot verify ancestry or the merge base changed", async () => {
  await expect(readGitLabReviewHistory(request, target, vi.fn().mockResolvedValue(undefined))).resolves.toEqual({
    state: "unavailable",
  });
  await expect(
    readGitLabReviewHistory(request, { ...target, baseSha: "e".repeat(40) }, vi.fn().mockResolvedValue(savedHead)),
  ).resolves.toEqual({ state: "merge-base-changed" });
});
