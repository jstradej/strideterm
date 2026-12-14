import { describe, expect, it } from "vitest";
import {
  gitlabCanCancel,
  gitlabCanRerun,
  gitlabCheckBucket,
  gitlabCheckPayload,
  gitlabFileBadges,
  gitlabFileFlags,
  gitlabInlineBlockReason,
  gitlabMergeLabel,
  gitlabNoteKind,
  gitlabPublishSteps,
  gitlabRecoverableReview,
  type GitLabPublishOperationView,
  normalizeGitLabCheckItem,
  normalizeGitLabPullRequest,
  normalizeGitLabThread,
} from "./gitlabReview.js";

const refs = { baseSha: "b", startSha: "s", headSha: "h" };

describe("gitlabReview — threads and merge request", () => {
  it("maps GitLab thread fields onto the shared pane shape and drops system notes", () => {
    const t = normalizeGitLabThread({
      id: "d1",
      commentKind: "gitlab-discussion",
      status: "active",
      resolvable: true,
      filePath: "a.ts",
      line: 12,
      side: "left",
      isOutdated: true,
      comments: [
        { id: 1, author: "Bob", authorUsername: "bob", body: "hi", createdAt: "2026-01-01T00:00:00Z" },
        { id: 2, author: "bot", body: "added commit", system: true },
      ],
    });
    expect(t).toMatchObject({ id: "d1", lineStart: 12, lineSide: "old", lineIsStale: true, resolvable: true });
    expect(t.comments).toHaveLength(1);
    expect(t.comments[0]).toMatchObject({ id: "1", content: "hi", commentKind: "gitlab-discussion-note" });
  });

  it("maps note kinds for notification focus", () => {
    expect(gitlabNoteKind("gitlab-overview")).toBe("gitlab-overview-note");
    expect(gitlabNoteKind("gitlab-discussion")).toBe("gitlab-discussion-note");
  });

  it("normalises the merge request to the id, draft, description and head sha the panes read", () => {
    expect(
      normalizeGitLabPullRequest({ iid: 5, draft: true, body: "text", headSha: "abc", state: "opened", webUrl: "u" }),
    ).toMatchObject({
      id: 5,
      isDraft: true,
      description: "text",
      sourceCommitId: "abc",
      status: "active",
      webUrl: "u",
    });
  });

  it("derives the merge label with the reason, and conflicts win", () => {
    expect(gitlabMergeLabel({ mergeReadiness: { state: "blocked" }, detailedMergeStatus: "ci_must_pass" }).text).toBe(
      "Blocked: The pipeline must pass first",
    );
    expect(gitlabMergeLabel({ hasConflicts: true, mergeReadiness: { state: "ready" } })).toMatchObject({
      conflicts: true,
      clean: false,
    });
    expect(gitlabMergeLabel({ mergeReadiness: { state: "ready" } }).clean).toBe(true);
  });
});

describe("gitlabReview — inline comment gating", () => {
  it("uses the current path when a new file reuses a renamed file's previous path", () => {
    const renamed = { oldPath: "a.ts", newPath: "b.ts", renamedFile: true };
    const added = { oldPath: "a.ts", newPath: "a.ts", newFile: true };
    expect(gitlabFileFlags({ diffFiles: [renamed, added] }, "a.ts")).toBe(added);
    expect(gitlabFileFlags({ diffFiles: [renamed, added] }, "b.ts")).toBe(renamed);
  });
  it("blocks inline comments while diff refs are missing, with the preparing notice", () => {
    expect(gitlabInlineBlockReason({ diffRefs: null }, "a.ts")).toContain("still preparing the diff");
  });
  it("blocks too-large and collapsed files and allows the rest", () => {
    const detail = {
      diffRefs: refs,
      diffFiles: [
        { newPath: "big.ts", oldPath: "big.ts", tooLarge: true },
        { newPath: "c.ts", oldPath: "c.ts", collapsed: true },
        { newPath: "ok.ts", oldPath: "ok.ts" },
      ],
    };
    expect(gitlabInlineBlockReason(detail, "big.ts")).toContain("too large");
    expect(gitlabInlineBlockReason(detail, "c.ts")).toContain("collapsed");
    expect(gitlabInlineBlockReason(detail, "ok.ts")).toBe("");
    expect(gitlabFileBadges({ tooLarge: true, generated: true } as never)).toEqual(["too large", "generated"]);
  });
});

describe("gitlabReview — checks", () => {
  const job = (rawStatus: string, extra = {}) => ({
    kind: "job",
    name: "j",
    rawStatus,
    state: rawStatus === "failed" ? "failure" : rawStatus === "success" ? "success" : "pending",
    jobId: 1,
    projectId: 2,
    ...extra,
  });

  it("buckets manual, skipped, canceled and allowed failures apart from real failures", () => {
    expect(gitlabCheckBucket(job("manual"))).toBe("other");
    expect(gitlabCheckBucket(job("skipped"))).toBe("other");
    expect(gitlabCheckBucket(job("canceled"))).toBe("other");
    expect(gitlabCheckBucket(job("failed", { allowFailure: true }))).toBe("other");
    expect(gitlabCheckBucket(job("failed"))).toBe("failed");
    expect(gitlabCheckBucket(job("success"))).toBe("passed");
  });

  it("buckets the same way after normalisation (the Pipelines tab re-buckets normalised rows)", () => {
    expect(gitlabCheckBucket(normalizeGitLabCheckItem(job("failed")))).toBe("failed");
    expect(gitlabCheckBucket(normalizeGitLabCheckItem(job("success")))).toBe("passed");
    expect(gitlabCheckBucket(normalizeGitLabCheckItem(job("failed", { allowFailure: true })))).toBe("other");
    expect(gitlabCheckBucket(normalizeGitLabCheckItem(job("manual")))).toBe("other");
  });

  it("keeps a stable row key and builds the rerun payload without a fabricated id", () => {
    const a = normalizeGitLabCheckItem(job("failed"));
    expect(a.id).toBe(normalizeGitLabCheckItem(job("failed")).id);
    const payload = gitlabCheckPayload(a);
    expect(payload).toMatchObject({ kind: "job", jobId: 1, projectId: 2 });
    expect(payload).not.toHaveProperty("id");
  });

  it("allows retry only for finished rows and cancel only for active ones", () => {
    expect(gitlabCanRerun(job("failed"))).toBe(true);
    expect(gitlabCanRerun(job("running"))).toBe(false);
    expect(gitlabCanCancel(job("running"))).toBe(true);
    expect(gitlabCanCancel(job("failed"))).toBe(false);
    expect(gitlabCanRerun({ kind: "status", name: "ext", rawStatus: "failed" })).toBe(false);
  });
});

describe("gitlabReview — publish steps", () => {
  it("shows one step per comment, then the bulk publication and the approval as separate results", () => {
    const steps = gitlabPublishSteps({
      operationId: "op1",
      kind: "send-as-review",
      state: "needs-attention",
      webUrl: "https://gitlab.example/g/p/-/merge_requests/3",
      items: [
        { commentKey: "k1", location: "a.ts:3", body: "One", state: "published", url: "https://x/#note_1" },
        { commentKey: "k2", body: "Two", state: "needs-anchor", message: "moved" },
        { commentKey: "k3", body: "Three", state: "verify-on-gitlab", message: "lost" },
      ],
      bulk: { state: "published" },
      approve: { state: "failed", message: "409" },
    });
    expect(steps.map((s) => [s.id, s.state])).toEqual([
      ["k1", "published"],
      ["k2", "needs-anchor"],
      ["k3", "verify-on-gitlab"],
      ["bulk", "published"],
      ["approve", "failed"],
    ]);
    expect(steps[0].label).toBe("a.ts:3 · One");
    expect(steps[0].href).toBe("https://x/#note_1");
    expect(steps[1].detail).toBe("moved");
    expect(steps[4].detail).toBe("409");
  });

  it("offers only a review that still holds draft notes or an unfinished step for recovery", () => {
    const done: GitLabPublishOperationView = { operationId: "a", kind: "send-as-review", state: "done" };
    const stuck: GitLabPublishOperationView = {
      operationId: "b",
      kind: "send-as-review",
      state: "needs-attention",
      items: [{ commentKey: "k", state: "draft-created" }],
    };
    const failedOnly: GitLabPublishOperationView = {
      operationId: "c",
      kind: "send-as-review",
      state: "needs-attention",
      items: [{ commentKey: "k", state: "failed" }],
    };
    expect(gitlabRecoverableReview([done, failedOnly])).toBeNull();
    expect(gitlabRecoverableReview([done, stuck])?.operationId).toBe("b");
    expect(gitlabRecoverableReview([{ operationId: "p", kind: "publish", state: "needs-attention" }])).toBeNull();
  });
});
