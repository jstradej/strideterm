import { expect, test } from "vitest";
import { buildGitHubReviewAnchor, gitHubReviewFileFingerprint } from "./github-review-anchor.js";

const revision = {
  headSha: "head",
  baseSha: "base",
  accountId: "acct",
  repositoryId: "101",
  profileId: "default",
  apiOrigin: "https://api.github.com",
};
const file = {
  path: "renamed.ts",
  previousPath: "original.ts",
  additions: 3,
  deletions: 2,
  patch: "@@ -10,2 +10,2 @@\r\n-a\r\n-b\r\n+c\r\n+d\r\n@@ -30,0 +31 @@\r\n+e",
};

test("pins a removed range in a rename to the canonical filename and original side", () => {
  expect(buildGitHubReviewAnchor("pr", revision, [file], "original.ts", 11, "old", 10)).toMatchObject({
    ...revision,
    path: "renamed.ts",
    previousPath: "original.ts",
    line: 11,
    startLine: 10,
    side: "old",
  });
});

test("rejects a range across hunks and a patch truncated without complete line counts", () => {
  expect(buildGitHubReviewAnchor("pr", revision, [file], "renamed.ts", 31, "new", 10)).toBeNull();
  const truncated = { ...file, patch: file.patch.split("\r\n@@ -30")[0] };
  expect(buildGitHubReviewAnchor("pr", revision, [truncated], "renamed.ts", 11, "new", 10)).toBeNull();
});

test("rejects duplicate canonical or rename source paths", () => {
  expect(buildGitHubReviewAnchor("pr", revision, [file, file], "renamed.ts", 11, "old")).toBeNull();
  expect(
    buildGitHubReviewAnchor("pr", revision, [file, { ...file, path: "other.ts" }], "original.ts", 11, "old"),
  ).toBeNull();
});

test("fingerprints the verified blob, rename and complete patch together", () => {
  const blob = "a".repeat(40);
  const fingerprint = gitHubReviewFileFingerprint(file, blob, "renamed");
  expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(gitHubReviewFileFingerprint({ ...file, patch: file.patch.replace(/\r\n/g, "\n") }, blob, "renamed")).toBe(
    fingerprint,
  );
  expect(gitHubReviewFileFingerprint(file, "b".repeat(40), "renamed")).not.toBe(fingerprint);
  expect(gitHubReviewFileFingerprint({ ...file, previousPath: "other.ts" }, blob, "renamed")).not.toBe(fingerprint);
  expect(
    gitHubReviewFileFingerprint({ ...file, patch: file.patch.split("\r\n@@ -30")[0] }, blob, "renamed"),
  ).toBeUndefined();
  expect(gitHubReviewFileFingerprint(file, undefined, "renamed")).toBeUndefined();
});
