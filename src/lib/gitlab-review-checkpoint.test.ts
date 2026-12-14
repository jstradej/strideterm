import { describe, expect, it } from "vitest";
import {
  gitLabCheckpointFiles,
  gitLabReviewCheckpointStorageKey,
  gitLabReviewFileFingerprint,
} from "./gitlab-review-checkpoint.js";

describe("GitLab review checkpoints", () => {
  it("scopes the local checkpoint to profile, API origin, connection, account, project and MR", () => {
    const key = gitLabReviewCheckpointStorageKey(
      "gl-1:101:7",
      "gl-1",
      "work",
      "https://gitlab.example.test/api/v4",
      "42",
      101,
    );
    expect(key).toBeDefined();
    expect(
      gitLabReviewCheckpointStorageKey(
        "gl-1:101:7",
        "gl-1",
        "personal",
        "https://gitlab.example.test/api/v4",
        "42",
        101,
      ),
    ).not.toBe(key);
    expect(
      gitLabReviewCheckpointStorageKey("gl-1:101:7", "gl-1", "work", "https://other.example.test/api/v4", "42", 101),
    ).not.toBe(key);
    expect(
      gitLabReviewCheckpointStorageKey("gl-1:101:7", "gl-1", "work", "https://gitlab.example.test/api/v4", "43", 101),
    ).not.toBe(key);
    expect(gitLabReviewCheckpointStorageKey("gl-1:101:7", "gl-1", "work", "", "42", 101)).toBeUndefined();
  });

  it("hashes complete patches and retains renamed paths", async () => {
    const first = {
      path: "src/new.ts",
      oldPath: "src/old.ts",
      changeType: "renamed",
      additions: 1,
      deletions: 1,
      oldMode: "100644",
      newMode: "100755",
      patch: "@@ -1 +1 @@\n-old\n+new\n",
    };
    const fingerprint = await gitLabReviewFileFingerprint(first);
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(await gitLabReviewFileFingerprint({ ...first, newMode: "100644" })).not.toBe(fingerprint);
    expect(await gitLabReviewFileFingerprint({ ...first, patch: undefined })).toBeUndefined();
    expect(gitLabCheckpointFiles([first], new Map([[first.path, fingerprint!]]))).toEqual([
      { path: "src/new.ts", previousPath: "src/old.ts", reviewFileFingerprint: fingerprint },
    ]);
    expect(
      await gitLabReviewFileFingerprint({ ...first, patch: "", oldMode: undefined, newMode: undefined }),
    ).toBeUndefined();
    expect(
      await gitLabReviewFileFingerprint({
        ...first,
        patch: "",
        collapsed: true,
        oldMode: undefined,
        newMode: undefined,
      }),
    ).toBeUndefined();
    expect(await gitLabReviewFileFingerprint({ ...first, patch: "", oldMode: "100644", newMode: "100755" })).toMatch(
      /^[a-f0-9]{64}$/,
    );
  });
});
