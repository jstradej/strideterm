import { GitHubHttpError } from "./github-http-error.js";
import type { createGitHubApi } from "./github-api.js";
import { buildGitHubReviewAnchor, normalizeGitHubPatchFile } from "./github-review-anchor.js";
import { describe, expect, test, vi } from "vitest";
import { createPullRequestKey } from "./github-manager.js";
import {
  parserPatch,
  defaultPr,
  createManager,
  searchItem,
  connection,
  jsonOk,
} from "../../test/helpers/github-manager-harness.js";

function inlineAnchor(
  prKey: string,
  side: "old" | "new" = "new",
  file: Parameters<typeof normalizeGitHubPatchFile>[0] = parserPatch,
) {
  return buildGitHubReviewAnchor(
    prKey,
    {
      headSha: "sha-42",
      baseSha: "sha-base",
      accountId: "7",
      repositoryId: "501",
      profileId: "default",
      apiOrigin: "https://api.github.com",
    },
    [normalizeGitHubPatchFile(file)],
    "src/parser.ts",
    12,
    side,
  )!;
}

describe("GitHubManager addPullRequestComment", () => {
  async function setup(auditLogStore?: { logEntry(entry: Record<string, unknown>): void }, restId?: number) {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42, { id: restId, head: { sha: "sha-42", ref: "feature" } });
    const { manager, fetchImpl } = createManager({
      auditLogStore,
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
    const posts = () =>
      fetchImpl.mock.calls
        .filter(([, options]) => (options as RequestInit | undefined)?.method === "POST")
        .map(([url, options]) => ({
          url: String(url),
          body: JSON.parse(String((options as RequestInit).body)) as Record<string, unknown>,
        }));
    return { prKey, pr, manager, posts, fetchImpl };
  }

  test("refuses comment and review publication through another profile's connection", async () => {
    const { prKey, manager, posts } = await setup();
    await manager.ensurePullRequestDetail(prKey);
    const requestsBefore = posts().length;
    await expect(
      manager.addPullRequestComment({ prKey, body: "comment", viewerProfileId: "foreign-profile" }),
    ).rejects.toThrow("Cross-profile refused");
    await expect(
      manager.submitPullRequestReview({ prKey, event: "APPROVE", viewerProfileId: "foreign-profile" }),
    ).rejects.toThrow("Cross-profile refused");
    await expect(
      manager.submitInlinePullRequestReview({
        prKey,
        event: "COMMENT",
        drafts: [{ body: "comment", anchor: inlineAnchor(prKey) }],
        viewerProfileId: "foreign-profile",
      }),
    ).rejects.toThrow("Cross-profile refused");
    expect(posts()).toHaveLength(requestsBefore);
  });

  test("stops a batch when its patch read times out before submitting review", async () => {
    const { prKey, manager, posts } = await setup();
    await manager.ensurePullRequestDetail(prKey);
    const failure = new DOMException("Patch verification timed out", "TimeoutError");
    const readFiles = vi.fn().mockRejectedValue(failure);
    manager.api.listPullRequestFiles = readFiles;

    await expect(
      manager.submitInlinePullRequestReview({
        prKey,
        event: "COMMENT",
        drafts: [{ body: "Inline note", anchor: inlineAnchor(prKey) }],
      }),
    ).rejects.toBe(failure);
    expect(readFiles).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: connection.id }),
      expect.any(String),
      "acme",
      "web",
      42,
      expect.any(AbortSignal),
    );
    expect(posts().filter(({ url }) => url.endsWith("/reviews"))).toEqual([]);
  });

  test.each([
    "complete",
    "incomplete",
    "readback-missing",
    "readback-denied",
    "wrong-body",
    "wrong-readback-body",
  ] as const)("submits a pinned inline review once with a %s receipt", async (confirmation) => {
    const entries: Record<string, unknown>[] = [];
    const { prKey, manager, fetchImpl, posts } = await setup({ logEntry: (entry) => entries.push(entry) });
    const file = { ...parserPatch, patch: "@@ -12 +12,2 @@\n-before\n+after\n+next", additions: 2 };
    const left = inlineAnchor(prKey, "old", file);
    const right = buildGitHubReviewAnchor(prKey, left, [normalizeGitHubPatchFile(file)], left.path, 13, "new", 12)!;
    const readFiles = vi.fn().mockResolvedValue([file]);
    manager.api.listPullRequestFiles = readFiles;
    await manager.ensurePullRequestDetail(prKey);
    readFiles.mockClear();
    const remoteReceipt = {
      id: 8,
      state: "CHANGES_REQUESTED",
      commit_id: left.headSha,
      user: { id: 7 },
      body: "Please address the inline notes.",
      pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
    };
    const originalFetch = fetchImpl.getMockImplementation()!;
    const readbackFailure = confirmation === "readback-missing" ? 404 : confirmation === "readback-denied" ? 401 : null;
    const readbackUrl = `${remoteReceipt.pull_request_url}/reviews/8`;
    const observedReceipt =
      confirmation === "wrong-readback-body" ? { ...remoteReceipt, body: "Different review." } : remoteReceipt;
    const postReceipt =
      confirmation === "complete"
        ? remoteReceipt
        : confirmation === "wrong-body"
          ? { ...remoteReceipt, body: "Different review." }
          : { id: 8 };
    fetchImpl.mockImplementation((url, options) => {
      if (String(url).endsWith("/pulls/42/reviews") && (options as RequestInit)?.method === "POST") {
        return Promise.resolve(jsonOk(postReceipt));
      }
      if (String(url) === readbackUrl) {
        return Promise.resolve(
          readbackFailure ? { ...jsonOk(null), ok: false, status: readbackFailure } : jsonOk(observedReceipt),
        );
      }
      return originalFetch(url, options);
    });

    const reservedOperationId = "ecd435f6-fbc1-4a12-93a4-6d10b641fa33";
    const result = manager.submitInlinePullRequestReview({
      reservedOperationId,
      prKey,
      event: "REQUEST_CHANGES",
      body: remoteReceipt.body,
      drafts: [
        { body: "Keep this", anchor: left },
        { body: "Simplify this range", anchor: right },
      ],
    });
    if (readbackFailure || confirmation === "wrong-body" || confirmation === "wrong-readback-body") {
      await expect(result).rejects.toThrow("GitHub did not confirm the inline review");
      expect(posts().filter(({ url }) => url.endsWith("/pulls/42/reviews"))).toHaveLength(1);
      expect(entries.filter((entry) => entry.url === readbackUrl)).toMatchObject(
        confirmation === "wrong-body"
          ? []
          : [{ method: "GET", operationId: reservedOperationId, statusCode: readbackFailure ?? 200 }],
      );
      if (readbackFailure === 401) {
        expect(manager.getSnapshot().connections[0]).toMatchObject({ accessDenied: true });
        expect(manager.getSnapshot().pullRequests[prKey]).toBeUndefined();
      }
      return;
    }
    const receipt = await result;
    expect(entries.filter((entry) => entry.url === readbackUrl)).toHaveLength(confirmation === "incomplete" ? 1 : 0);
    expect(receipt).toEqual({
      reviewId: 8,
      auditOperationId: reservedOperationId,
      state: "CHANGES_REQUESTED",
      commitId: left.headSha,
      accountId: "7",
      pullRequestUrl: "https://api.github.com/repos/acme/web/pulls/42",
    });
    expect(entries.filter((entry) => entry.category === "write")).toEqual([
      expect.objectContaining({ operation: "submitReview", operationId: receipt.auditOperationId, success: true }),
    ]);
    expect(readFiles).toHaveBeenCalledOnce();
    expect(posts().filter(({ url }) => url.endsWith("/pulls/42/reviews"))).toEqual([
      {
        url: "https://api.github.com/repos/acme/web/pulls/42/reviews",
        body: {
          body: remoteReceipt.body,
          event: "REQUEST_CHANGES",
          commit_id: left.headSha,
          comments: [
            { body: "Keep this", path: left.path, line: 12, side: "LEFT" },
            {
              body: "Simplify this range",
              path: right.path,
              line: 13,
              side: "RIGHT",
              start_line: 12,
              start_side: "RIGHT",
            },
          ],
        },
      },
    ]);
  });

  test("does not confirm a late inline review batch after the token changes", async () => {
    const secrets = { "cred:gh-main": "first-token" };
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const { manager } = createManager({
      secrets,
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: defaultPr("acme", "web", 42, { head: { sha: "sha-42", ref: "feature" } }) },
      },
    });
    await manager.sync({ connections: [connection] });
    const anchor = inlineAnchor(prKey);
    const submit = vi.fn(async () => {
      secrets["cred:gh-main"] = "replacement-token";
      return {
        id: 8,
        state: "COMMENTED",
        commit_id: anchor.headSha,
        user: { id: 7 },
        pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
      };
    });
    manager.api.submitReview = submit;
    await expect(
      manager.submitInlinePullRequestReview({ prKey, event: "COMMENT", drafts: [{ body: "Pinned note", anchor }] }),
    ).rejects.toThrow("GitHub did not confirm the inline review");
    expect(submit).toHaveBeenCalledOnce();
  });

  test.each([
    { state: "PENDING" },
    { user: { id: 8 } },
    { commit_id: "another-head" },
    { pull_request_url: "https://api.github.com/repos/acme/web/pulls/43" },
  ])("holds the batch for verification when the review receipt differs: %j", async (change) => {
    const { prKey, manager } = await setup();
    const anchor = inlineAnchor(prKey);
    const submit = vi.fn().mockResolvedValue({
      id: 8,
      state: "COMMENTED",
      commit_id: anchor.headSha,
      user: { id: 7 },
      pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
      ...change,
    });
    manager.api.submitReview = submit;
    await expect(
      manager.submitInlinePullRequestReview({ prKey, event: "COMMENT", drafts: [{ body: "Pinned note", anchor }] }),
    ).rejects.toMatchObject({ name: "GitHubReviewPublishUncertainError" });
    expect(submit).toHaveBeenCalledOnce();
  });

  test("verifies the entire inline batch before submission and never retries a lost reply", async () => {
    const { prKey, manager } = await setup();
    const anchor = inlineAnchor(prKey);
    const submit = vi.fn().mockRejectedValue(new Error("Connection reset after send"));
    manager.api.submitReview = submit;
    const draft = { body: "Pinned note", anchor };
    await expect(
      manager.submitInlinePullRequestReview({
        prKey,
        event: "COMMENT",
        drafts: [draft, { ...draft, anchor: { ...anchor, baseSha: "changed" } }],
      }),
    ).rejects.toThrow("same verified GitHub pull request and revision");
    await expect(
      manager.submitInlinePullRequestReview({
        prKey,
        event: "COMMENT",
        drafts: [draft, { ...draft, anchor: { ...anchor, patchHash: "different" } }],
      }),
    ).rejects.toThrow("patch changed or could not be verified");
    expect(submit).not.toHaveBeenCalled();

    await expect(manager.submitInlinePullRequestReview({ prKey, event: "COMMENT", drafts: [draft] })).rejects.toThrow(
      "GitHub did not confirm the inline review",
    );
    expect(submit).toHaveBeenCalledOnce();
  });

  test.each([
    ["old", "LEFT"],
    ["new", "RIGHT"],
  ] as const)("publishes a %s-side draft on the pinned head", async (lineSide, side) => {
    const { prKey, manager, posts } = await setup();

    await manager.addPullRequestComment({
      prKey,
      body: "The parser can throw here.",
      filePath: "/src\\parser.ts",
      lineNumber: 12,
      lineSide,
      diffAnchor: inlineAnchor(prKey, lineSide),
    });

    expect(posts()).toEqual([
      {
        url: "https://api.github.com/repos/acme/web/pulls/42/comments",
        body: { body: "The parser can throw here.", commit_id: "sha-42", path: "src/parser.ts", line: 12, side },
      },
    ]);
  });

  test.each([
    { commit_id: "another-head" },
    { line: 13 },
    { line: null, original_line: 13 },
    { side: "LEFT" },
    { start_line: 10 },
  ])("does not confirm a direct inline comment on a different target (%o)", async (change) => {
    const { prKey, manager } = await setup();
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const receipt = {
      id: 501,
      pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
      body: "Pinned note",
      path: "src/parser.ts",
      commit_id: "sha-42",
      ...change,
    };
    const send = vi.spyOn(api, "createReviewComment").mockResolvedValue(receipt);
    const readBack = vi.spyOn(api, "readPullRequestWriteReceipt").mockResolvedValue(receipt);
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Pinned note",
        filePath: "src/parser.ts",
        lineNumber: 12,
        diffAnchor: inlineAnchor(prKey),
      }),
    ).rejects.toThrow("GitHub did not confirm the comment");
    expect(send).toHaveBeenCalledOnce();
    expect(readBack).not.toHaveBeenCalled();
  });

  test("publishes an inline draft when the pinned blob and patch still match", async () => {
    const { prKey, manager, posts } = await setup();
    const file = { ...parserPatch, sha: "a".repeat(40), status: "modified" };
    manager.api.listPullRequestFiles = vi.fn().mockResolvedValue([file]);
    const diffAnchor = inlineAnchor(prKey, "new", file);
    expect(diffAnchor.fileFingerprint).toMatch(/^[a-f0-9]{64}$/);

    await manager.addPullRequestComment({
      prKey,
      body: "Pinned file identity.",
      filePath: "src/parser.ts",
      lineNumber: 12,
      diffAnchor,
    });
    expect(posts()).toHaveLength(1);
  });

  test.each(["changed", "missing"] as const)(
    "refuses a pinned file with a %s blob even when the patch text matches",
    async (state) => {
      const { prKey, manager, posts } = await setup();
      const file = { ...parserPatch, sha: "a".repeat(40), status: "modified" };
      manager.api.listPullRequestFiles = vi
        .fn()
        .mockResolvedValue([{ ...file, sha: state === "changed" ? "b".repeat(40) : undefined }]);

      await expect(
        manager.addPullRequestComment({
          prKey,
          body: "Pinned file identity.",
          filePath: "src/parser.ts",
          lineNumber: 12,
          diffAnchor: inlineAnchor(prKey, "new", file),
        }),
      ).rejects.toThrow("patch changed or could not be verified");
      expect(posts()).toEqual([]);
    },
  );

  test.each(["comment", "batch"])(
    "refuses a pinned inline %s after the PR is retargeted with the same SHA",
    async (kind) => {
      const { prKey, pr, manager, posts } = await setup();
      await manager.ensurePullRequestDetail(prKey);
      manager.api.getPullRequest = vi.fn().mockResolvedValue({ ...pr, base: { ...pr.base, ref: "release" } });
      const anchor = inlineAnchor(prKey);
      const send =
        kind === "batch"
          ? manager.submitInlinePullRequestReview({ prKey, event: "COMMENT", drafts: [{ body: "Pinned", anchor }] })
          : manager.addPullRequestComment({
              prKey,
              body: "Pinned",
              filePath: "src/parser.ts",
              lineNumber: 12,
              diffAnchor: anchor,
            });
      await expect(send).rejects.toThrow("Move anchor");
      expect(posts()).toEqual([]);
    },
  );

  test("waits for the known pre-push head to advance before publishing", async () => {
    const { prKey, pr, manager, posts } = await setup();
    await manager.ensurePullRequestDetail(prKey);
    const getPullRequest = vi
      .fn()
      .mockResolvedValueOnce({ ...pr, head: { ...pr.head, sha: "pre-push-head" } })
      .mockResolvedValue(pr);
    manager.api.getPullRequest = getPullRequest;

    await manager.addPullRequestComment({
      prKey,
      body: "A pinned inline note.",
      filePath: "src/parser.ts",
      lineNumber: 12,
      diffAnchor: inlineAnchor(prKey),
      previousPushedHeadSha: "pre-push-head",
    });

    expect(getPullRequest).toHaveBeenCalledTimes(3);
    expect(getPullRequest.mock.calls[0]?.[5]).toBeInstanceOf(AbortSignal);
    expect(posts()).toEqual([expect.objectContaining({ body: expect.objectContaining({ commit_id: "sha-42" }) })]);
  });

  test("fails immediately if the pre-push head is returned with a different base", async () => {
    const { prKey, pr, manager, posts } = await setup();
    await manager.ensurePullRequestDetail(prKey);
    const getPullRequest = vi.fn().mockResolvedValue({
      ...pr,
      head: { ...pr.head, sha: "pre-push-head" },
      base: { ...pr.base, sha: "other-base" },
    });
    manager.api.getPullRequest = getPullRequest;

    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "A pinned inline note.",
        filePath: "src/parser.ts",
        lineNumber: 12,
        diffAnchor: inlineAnchor(prKey),
        previousPushedHeadSha: "pre-push-head",
      }),
    ).rejects.toThrow("head or base changed");

    expect(getPullRequest).toHaveBeenCalledOnce();
    expect(posts()).toEqual([]);
  });

  test.each(["head", "base"] as const)("refuses to publish a draft after the %s changed", async (ref) => {
    const { prKey, pr, manager, posts } = await setup();
    pr[ref].sha = "changed";
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Inline note.",
        filePath: "src/parser.ts",
        lineNumber: 12,
        diffAnchor: inlineAnchor(prKey),
      }),
    ).rejects.toThrow("head or base changed");
    expect(posts()).toEqual([]);
  });

  test("requires re-anchoring after a draft's verified GitHub account changes", async () => {
    const { prKey, manager, posts } = await setup();
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Inline note.",
        filePath: "src/parser.ts",
        lineNumber: 12,
        diffAnchor: { ...inlineAnchor(prKey), accountId: "different-account" },
      }),
    ).rejects.toThrow("connection or host differs");
    expect(posts()).toEqual([]);
  });

  test("refuses an inline draft whose requested file differs from its verified anchor", async () => {
    const { prKey, manager, posts } = await setup();
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Wrong file",
        filePath: "src/other.ts",
        lineNumber: 12,
        diffAnchor: inlineAnchor(prKey),
      }),
    ).rejects.toThrow("Move anchor");
    expect(posts()).toEqual([]);
  });

  test("refuses a reply to a verified review root on a different file", async () => {
    const { prKey, manager, posts } = await setup();
    await expect(
      manager.addPullRequestComment({ prKey, body: "Wrong file", threadId: 777, filePath: "src/other.ts" }),
    ).rejects.toThrow("The GitHub review thread could not be verified");
    expect(posts()).toEqual([]);
  });

  test("requires explicit re-anchoring of legacy drafts", async () => {
    const { prKey, manager, posts } = await setup();
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Inline note.",
        filePath: "src/parser.ts",
        lineNumber: 12,
      }),
    ).rejects.toThrow("Move anchor");
    expect(posts()).toEqual([]);
  });

  test("replies inside a review-comment thread", async () => {
    const { prKey, manager, posts, fetchImpl } = await setup();
    const baseFetch = fetchImpl.getMockImplementation()!;
    const targetUrl = "https://api.github.com/repos/acme/web/pulls/42";
    fetchImpl.mockImplementation((url, options) =>
      String(url) === `${targetUrl}/comments/777/replies`
        ? Promise.resolve(
            jsonOk({
              id: 502,
              user: { id: 7 },
              body: "Fixed.",
              pull_request_url: targetUrl,
              in_reply_to_id: 777,
              path: "src/parser.ts",
            }),
          )
        : baseFetch(url, options),
    );
    await manager.addPullRequestComment({ prKey, body: "Fixed.", threadId: 777, filePath: "src/parser.ts" });
    expect(posts()).toEqual([
      { url: "https://api.github.com/repos/acme/web/pulls/42/comments/777/replies", body: { body: "Fixed." } },
    ]);
  });

  test.each([
    { id: 777, pull_request_url: "https://api.github.com/repos/acme/web/pulls/43" },
    { id: 777, pull_request_url: "https://api.github.com/repos/acme/web/pulls/42", in_reply_to_id: 776 },
  ])("rejects replies to a comment outside the target PR roots", async (comment) => {
    const { prKey, manager, posts, fetchImpl } = await setup();
    const baseFetch = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation((url, options) =>
      String(url).endsWith("/pulls/comments/777") ? Promise.resolve(jsonOk(comment)) : baseFetch(url, options),
    );
    await expect(
      manager.addPullRequestComment({ prKey, body: "Reply", threadId: 777, filePath: "src/parser.ts" }),
    ).rejects.toThrow("could not be verified");
    expect(posts()).toEqual([]);
  });

  test("reports a failed thread lookup before attempting a reply write", async () => {
    const { prKey, manager, posts } = await setup();
    manager.api.verifyReviewCommentReplyTarget = vi.fn().mockRejectedValue(new Error("Thread lookup failed"));
    await expect(
      manager.addPullRequestComment({ prKey, body: "Reply", threadId: 777, filePath: "src/parser.ts" }),
    ).rejects.toThrow("Thread lookup failed");
    expect(posts()).toEqual([]);
  });

  test.each(["comment", "reply", "review"])("records a rejected token after a %s write", async (kind) => {
    const { prKey, manager } = await setup();
    const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
    const send = vi.fn().mockRejectedValue(denied);
    if (kind === "reply") manager.api.createReviewCommentReply = send;
    else if (kind === "review") manager.api.submitReview = send;
    else manager.api.createIssueComment = send;

    const result =
      kind === "review"
        ? manager.submitPullRequestReview({ prKey, event: "APPROVE" })
        : manager.addPullRequestComment({
            prKey,
            body: "Draft",
            ...(kind === "reply" && { threadId: 777, filePath: "src/parser.ts" }),
          });
    await expect(result).rejects.toBe(denied);
    expect(send).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot().pullRequests[prKey]).toBeUndefined();
    expect(manager.getSnapshot().connections[0]).toMatchObject({ accessDenied: true });
    expect(manager.reviewStore.getState().connections?.[connection.id]?.githubDeniedScope).toMatch(/^[a-f0-9]{64}$/);
  });

  test("does not post a reply when the token changed during thread verification", async () => {
    const secrets = { "cred:gh-main": "first-token" };
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const { manager } = createManager({
      secrets,
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: defaultPr("acme", "web", 42) },
      },
    });
    await manager.sync({ connections: [connection] });
    manager.api.verifyReviewCommentReplyTarget = vi.fn(async () => {
      secrets["cred:gh-main"] = "replacement-token";
    });
    const send = vi.fn();
    manager.api.createReviewCommentReply = send;
    await expect(
      manager.addPullRequestComment({ prKey, body: "Draft", threadId: 777, filePath: "src/parser.ts" }),
    ).rejects.toThrow("The GitHub connection changed while preparing the write.");
    expect(send).not.toHaveBeenCalled();
    expect(manager.getSnapshot().pullRequests[prKey]).toBeDefined();
  });

  test("does not confirm a late comment receipt after the token changes", async () => {
    const secrets = { "cred:gh-main": "first-token" };
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const { manager } = createManager({
      secrets,
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: defaultPr("acme", "web", 42) },
      },
    });
    await manager.sync({ connections: [connection] });
    const send = vi.fn(async () => {
      secrets["cred:gh-main"] = "replacement-token";
      return {
        id: 501,
        user: { id: 7 },
        body: "Pinned note",
        issue_url: "https://api.github.com/repos/acme/web/issues/42",
      };
    });
    manager.api.createIssueComment = send;
    await expect(
      manager.addPullRequestComment({ prKey, body: "Pinned note", reservedOperationId: "note-operation" }),
    ).rejects.toThrow("GitHub did not confirm the comment");
    expect(send).toHaveBeenCalledOnce();
  });

  test.each(["conversation", "reply"])("reports an uncertain outcome after a lost %s response", async (kind) => {
    const { prKey, manager } = await setup();
    const send = vi.fn().mockRejectedValue(new Error("Connection reset after sending POST"));
    if (kind === "reply") manager.api.createReviewCommentReply = send;
    else manager.api.createIssueComment = send;
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Draft",
        ...(kind === "reply" && { threadId: 777, filePath: "src/parser.ts" }),
      }),
    ).rejects.toHaveProperty("name", "GitHubCommentPublishUncertainError");
    expect(send).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot().connections[0]).not.toHaveProperty("accessDenied");
  });

  test.for(["conversation", "reply"])(
    "shares one relay-bounded deadline across the %s comment's preflight, POST and read-back",
    async (kind, { onTestFinished }) => {
      const { prKey, manager } = await setup();
      const deadline = new AbortController();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const timeoutSpy = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementation((ms) => (ms === 25_000 ? deadline.signal : timeout(ms)));
      onTestFinished(() => timeoutSpy.mockRestore());
      const detail = vi.spyOn(manager, "ensurePullRequestDetail");
      const api = manager.api as ReturnType<typeof createGitHubApi>;
      const readBack = vi.spyOn(api, "readPullRequestWriteReceipt").mockResolvedValue({
        id: 501,
        user: { id: 7 },
        body: "Draft",
        ...(kind === "reply"
          ? {
              pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
              in_reply_to_id: 777,
              path: "src/parser.ts",
            }
          : { issue_url: "https://api.github.com/repos/acme/web/issues/42" }),
      });
      // A bare id forces the read-back.
      const send = vi.fn().mockResolvedValue({ id: 501 });
      if (kind === "reply") manager.api.createReviewCommentReply = send;
      else manager.api.createIssueComment = send;
      const comment = { prKey, body: "Draft", ...(kind === "reply" && { threadId: 777, filePath: "src/parser.ts" }) };

      await manager.addPullRequestComment(comment);
      expect(detail).toHaveBeenCalledWith(prKey, { signal: deadline.signal });
      expect(send.mock.calls[0].at(-1)).toBe(deadline.signal);
      expect(readBack.mock.calls[0].at(-1)).toBe(deadline.signal);

      // The deadline expires while the POST is in flight: the outcome is unconfirmed,
      // never a definite failure that would invite a duplicate comment.
      send.mockReset().mockImplementation(async (...args: unknown[]) => {
        deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
        (args.at(-1) as AbortSignal).throwIfAborted();
      });
      await expect(manager.addPullRequestComment(comment)).rejects.toHaveProperty(
        "name",
        "GitHubCommentPublishUncertainError",
      );
      expect(send).toHaveBeenCalledOnce();

      // Expired before the POST: a plain failure, nothing sent.
      send.mockReset();
      await expect(manager.addPullRequestComment(comment)).rejects.not.toHaveProperty(
        "name",
        "GitHubCommentPublishUncertainError",
      );
      expect(send).not.toHaveBeenCalled();
    },
  );

  test.each(["conversation", "reply"])("rejects a %s comment when GitHub returns a different PR", async (kind) => {
    const { prKey, manager } = await setup();
    await manager.ensurePullRequestDetail(prKey);
    vi.spyOn(manager.api as ReturnType<typeof createGitHubApi>, "getPullRequest").mockResolvedValue(
      defaultPr("acme", "web", 43),
    );
    const send = vi.fn();
    if (kind === "reply") manager.api.createReviewCommentReply = send;
    else manager.api.createIssueComment = send;
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Draft",
        ...(kind === "reply" && { threadId: 777, filePath: "src/parser.ts" }),
      }),
    ).rejects.toThrow("GitHub did not return the pull request selected for this comment.");
    expect(send).not.toHaveBeenCalled();
  });

  test("blocks comment publication when the PR REST ID changes", async () => {
    const { prKey, pr, manager, posts } = await setup(undefined, 700);
    await manager.ensurePullRequestDetail(prKey);
    vi.spyOn(manager.api as ReturnType<typeof createGitHubApi>, "getPullRequest").mockResolvedValue({ ...pr, id: 701 });
    await expect(manager.addPullRequestComment({ prKey, body: "Draft" })).rejects.toThrow(
      "GitHub did not return the pull request selected for this comment.",
    );
    expect(posts()).toEqual([]);
  });

  test("blocks an overlapping review write while a comment is publishing", async () => {
    const { prKey, manager } = await setup(undefined, 700);
    const renamedPrKey = createPullRequestKey("gh-main", "acme", "renamed", 42);
    const original = manager.ensurePullRequestDetail.bind(manager);
    vi.spyOn(manager, "ensurePullRequestDetail").mockImplementation(async (key, options) => {
      if (key !== renamedPrKey) return original(key, options);
      return {
        connectionId: connection.id,
        repository: { owner: "acme", name: "renamed" },
        pullRequest: { number: 42, restId: 700 },
      };
    });
    let release!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      release = resolve;
    });
    const createComment = vi.fn(async () => {
      await inFlight;
      return {
        id: 501,
        user: { id: 7 },
        body: "A comment.",
        issue_url: "https://api.github.com/repos/acme/web/issues/42",
      };
    });
    const receipt = {
      id: 8,
      state: "COMMENTED",
      body: "A review.",
      user: { id: 7 },
      commit_id: "sha-42",
      pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
    };
    const submitReview = vi.fn().mockResolvedValue(receipt);
    manager.api.createIssueComment = createComment;
    manager.api.submitReview = submitReview;

    const first = manager.addPullRequestComment({ prKey, body: "A comment." });
    try {
      await vi.waitFor(() => expect(createComment).toHaveBeenCalledTimes(1));
      await expect(manager.submitPullRequestReview({ prKey, event: "COMMENT", body: "A review." })).rejects.toThrow(
        "Another comment or review is being published",
      );
      await expect(
        manager.submitPullRequestReview({
          prKey: renamedPrKey,
          event: "COMMENT",
          body: "A review.",
        }),
      ).rejects.toThrow("Another comment or review is being published");
      expect(submitReview).not.toHaveBeenCalled();
    } finally {
      release();
      await first;
    }

    await expect(manager.submitPullRequestReview({ prKey, event: "COMMENT", body: "A review." })).resolves.toEqual(
      receipt,
    );
    expect(submitReview).toHaveBeenCalledTimes(1);
  });

  test("audits one successful provider write for a PR conversation comment", async () => {
    const entries: Record<string, unknown>[] = [];
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42);
    const { manager, fetchImpl } = createManager({
      auditLogStore: { logEntry: (entry) => entries.push(entry) },
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });

    const reservedOperationId = "ecd435f6-fbc1-4a12-93a4-6d10b641fa33";
    const targetUrl = "https://api.github.com/repos/acme/web/issues/42";
    const originalFetch = fetchImpl.getMockImplementation()!;
    const responses = [
      { id: 501, user: { id: 7 }, issue_url: targetUrl, body: "One audited comment." },
      { id: 502, issue_url: "https://api.github.com/repos/acme/web/issues/43" },
      { id: 503 },
      {},
      { id: 504, issue_url: targetUrl, body: "Different comment." },
    ];
    const readbackUrl = "https://api.github.com/repos/acme/web/issues/comments/503";
    fetchImpl.mockImplementation((url, options) => {
      if (String(url) === `${targetUrl}/comments` && (options as RequestInit)?.method === "POST") {
        return Promise.resolve(jsonOk(responses.shift()));
      }
      if (String(url) === readbackUrl) {
        return Promise.resolve(
          jsonOk({ id: 503, user: { id: 7 }, issue_url: targetUrl, body: "A recovered comment." }),
        );
      }
      if (String(url) === "https://api.github.com/repos/acme/web/issues/comments/504") {
        return Promise.resolve(jsonOk({ id: 504, issue_url: targetUrl, body: "Different comment." }));
      }
      return originalFetch(url, options);
    });
    await expect(
      manager.addPullRequestComment({ prKey, body: "One audited comment.", reservedOperationId }),
    ).resolves.toEqual({
      kind: "github-comment",
      auditOperationId: reservedOperationId,
      commentId: 501,
      targetUrl,
    });

    const writes = entries.filter((entry) => entry.category === "write");
    expect(writes).toMatchObject([
      {
        operation: "createIssueComment",
        operationId: reservedOperationId,
        connectionId: "gh-main",
        success: true,
        userInitiated: true,
      },
    ]);
    const details = JSON.parse(String(writes[0]?.details)) as { operationId?: string };
    expect(details.operationId).toBe(reservedOperationId);
    await expect(
      manager.addPullRequestComment({ prKey, body: "A second comment.", reservedOperationId: "another-operation" }),
    ).rejects.toThrow("GitHub did not confirm the comment");
    await expect(
      manager.addPullRequestComment({ prKey, body: "A recovered comment.", reservedOperationId: "recovery-operation" }),
    ).resolves.toMatchObject({ commentId: 503, auditOperationId: "recovery-operation" });
    expect(entries.filter((entry) => entry.operationId === "recovery-operation")).toMatchObject([
      { method: "GET", operation: "getPullRequest" },
      { method: "POST" },
      { method: "GET", url: readbackUrl },
    ]);
    await expect(
      manager.addPullRequestComment({ prKey, body: "No confirmed ID.", reservedOperationId: "missing-id" }),
    ).rejects.toThrow("GitHub did not confirm the comment");
    expect(entries.filter((entry) => entry.operationId === "missing-id")).toMatchObject([
      { method: "GET", operation: "getPullRequest" },
      { method: "POST" },
    ]);
    await expect(
      manager.addPullRequestComment({ prKey, body: "Verify the submitted text.", reservedOperationId: "wrong-body" }),
    ).rejects.toThrow("GitHub did not confirm the comment");
    expect(entries.filter((entry) => entry.operationId === "wrong-body")).toMatchObject([
      { method: "GET", operation: "getPullRequest" },
      { method: "POST" },
      { method: "GET" },
    ]);
  });

  test("audits inline review comments and thread replies as separate provider writes", async () => {
    const entries: Record<string, unknown>[] = [];
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42, { head: { sha: "sha-42", ref: "feature" } });
    const { manager, fetchImpl } = createManager({
      auditLogStore: { logEntry: (entry) => entries.push(entry) },
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });

    const targetUrl = "https://api.github.com/repos/acme/web/pulls/42";
    const originalFetch = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation((url, options) => {
      if ((options as RequestInit)?.method === "POST") {
        if (String(url) === `${targetUrl}/comments`) {
          return Promise.resolve(
            jsonOk({
              id: 501,
              user: { id: 7 },
              pull_request_url: targetUrl,
              body: "Inline note.",
              path: "src/parser.ts",
              commit_id: "sha-42",
            }),
          );
        }
        if (String(url) === `${targetUrl}/comments/777/replies`) {
          return Promise.resolve(
            jsonOk({
              id: 502,
              user: { id: 7 },
              pull_request_url: targetUrl,
              body: "Reply to thread.",
              in_reply_to_id: 777,
              path: "src/parser.ts",
            }),
          );
        }
      }
      return originalFetch(url, options);
    });
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Inline note.",
        filePath: "src/parser.ts",
        lineNumber: 12,
        diffAnchor: inlineAnchor(prKey),
        reservedOperationId: "inline-operation",
      }),
    ).resolves.toEqual({ kind: "github-comment", auditOperationId: "inline-operation", commentId: 501, targetUrl });
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Reply to thread.",
        threadId: 777,
        filePath: "src/parser.ts",
        reservedOperationId: "reply-operation",
      }),
    ).resolves.toEqual({ kind: "github-comment", auditOperationId: "reply-operation", commentId: 502, targetUrl });

    expect(entries.filter((entry) => entry.category === "write")).toMatchObject([
      {
        operation: "createReviewComment",
        connectionId: "gh-main",
        success: true,
        userInitiated: true,
      },
      {
        operation: "createReviewComment",
        connectionId: "gh-main",
        success: true,
        userInitiated: true,
      },
    ]);
    expect(entries.filter((entry) => entry.category === "write")).toHaveLength(2);
  });

  test.each([undefined, "reply-operation"])(
    "does not confirm a review reply whose receipt belongs to a different file (operation %s)",
    async (reservedOperationId) => {
      const { prKey, manager } = await setup();
      const api = manager.api as ReturnType<typeof createGitHubApi>;
      const receipt = {
        id: 502,
        pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
        body: "Reply",
        in_reply_to_id: 777,
        path: "src/other.ts",
      };
      const send = vi.spyOn(api, "createReviewCommentReply").mockResolvedValue(receipt);
      const verify = vi.spyOn(api, "readPullRequestWriteReceipt").mockResolvedValue({
        ...receipt,
        user: { id: 7 },
        path: "src/parser.ts",
      });
      await expect(
        manager.addPullRequestComment({
          prKey,
          body: "Reply",
          threadId: 777,
          filePath: "src/parser.ts",
          reservedOperationId,
        }),
      ).rejects.toThrow("GitHub did not confirm the comment");
      expect(send).toHaveBeenCalledOnce();
      expect(verify).not.toHaveBeenCalled();
    },
  );

  test("records failed inline review comments and thread replies as provider writes", async () => {
    const entries: Record<string, unknown>[] = [];
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42, { head: { sha: "sha-42", ref: "feature" } });
    const { manager, fetchImpl } = createManager({
      auditLogStore: { logEntry: (entry) => entries.push(entry) },
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
    const baseFetch = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation(async (url, options) => {
      const href = String(url);
      if (
        (href.includes("/pulls/42/comments") ||
          href.includes("/issues/42/comments") ||
          href.includes("/pulls/42/reviews")) &&
        (options as RequestInit | undefined)?.method === "POST"
      ) {
        return {
          ok: false,
          status: 403,
          headers: { get: () => null },
          json: async () => ({ message: "Review permission denied" }),
          text: async () => JSON.stringify({ message: "Review permission denied" }),
        };
      }
      return baseFetch!(url, options);
    });

    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Inline note.",
        filePath: "src/parser.ts",
        lineNumber: 12,
        diffAnchor: inlineAnchor(prKey),
      }),
    ).rejects.toThrow(/403/);
    await expect(
      manager.addPullRequestComment({ prKey, body: "Thread reply.", threadId: 777, filePath: "src/parser.ts" }),
    ).rejects.toThrow(/403/);
    await expect(manager.addPullRequestComment({ prKey, body: "Conversation comment." })).rejects.toThrow(/403/);
    await expect(manager.submitPullRequestReview({ prKey, event: "APPROVE", body: "Approved." })).rejects.toThrow(
      /403/,
    );

    expect(entries.filter((entry) => entry.category === "write")).toMatchObject([
      {
        operation: "createReviewComment",
        connectionId: "gh-main",
        success: false,
        userInitiated: true,
        statusCode: 403,
      },
      {
        operation: "createReviewComment",
        connectionId: "gh-main",
        success: false,
        userInitiated: true,
        statusCode: 403,
      },
      {
        operation: "createIssueComment",
        connectionId: "gh-main",
        success: false,
        userInitiated: true,
        statusCode: 403,
      },
      {
        operation: "submitReview",
        connectionId: "gh-main",
        success: false,
        userInitiated: true,
        statusCode: 403,
      },
    ]);
    expect(entries.filter((entry) => entry.category === "write")).toHaveLength(4);
  });

  test("audits one successful submitted PR review", async () => {
    const entries: Record<string, unknown>[] = [];
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42);
    const { manager } = createManager({
      auditLogStore: { logEntry: (entry) => entries.push(entry) },
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });

    await manager.submitPullRequestReview({ prKey, event: "APPROVE", body: "Looks good." });

    expect(entries.filter((entry) => entry.category === "write")).toMatchObject([
      {
        operation: "submitReview",
        connectionId: "gh-main",
        success: true,
        userInitiated: true,
      },
    ]);
  });

  test.each([
    { side: "base", change: { sha: "different-base" } },
    { side: "base", change: { ref: "release" } },
    { side: "head", change: { ref: "other-feature" } },
  ] as const)(
    "does not submit a standalone review after the selected revision changes (%o)",
    async ({ side, change }) => {
      const { prKey, manager, pr: original } = await setup();
      await manager.ensurePullRequestDetail(prKey);
      const api = manager.api as ReturnType<typeof createGitHubApi>;
      vi.spyOn(api, "getPullRequest").mockResolvedValue({
        ...original,
        [side]: { ...original[side], ...change },
      });
      const submit = vi.spyOn(api, "submitReview");
      await expect(manager.submitPullRequestReview({ prKey, event: "APPROVE" })).rejects.toThrow("revision changed");
      expect(submit).not.toHaveBeenCalled();
    },
  );

  test("checks the action's pinned identity in the final review publication read", async () => {
    const { prKey, manager, pr } = await setup();
    await manager.ensurePullRequestDetail(prKey);
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    vi.spyOn(api, "getPullRequest").mockResolvedValue(pr);
    const submit = vi.spyOn(api, "submitReview");

    await expect(
      manager.submitPullRequestReview({
        prKey,
        event: "APPROVE",
        expectedIdentity: { nodeId: "previous-pr-node" },
      }),
    ).rejects.toThrow("did not return the pull request selected for this review");
    expect(submit).not.toHaveBeenCalled();
  });

  test("blocks an action approval when the final PR author matches the authenticated account ID", async () => {
    const { prKey, manager, pr } = await setup();
    await manager.ensurePullRequestDetail(prKey);
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    vi.spyOn(api, "getPullRequest").mockResolvedValue({
      ...pr,
      node_id: "node-42",
      user: { id: 7, login: "renamed-user" },
    });
    const submit = vi.spyOn(api, "submitReview");

    await expect(
      manager.submitPullRequestReview({
        prKey,
        event: "APPROVE",
        expectedIdentity: { nodeId: "node-42" },
      }),
    ).rejects.toThrow("You cannot approve your own pull request.");
    expect(submit).not.toHaveBeenCalled();
  });

  test("does not publish the approval if the target repository ID changes at the same revision", async () => {
    const { prKey, manager, pr } = await setup();
    await manager.ensurePullRequestDetail(prKey);
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    vi.spyOn(api, "getPullRequest").mockResolvedValue({
      ...pr,
      user: { id: 8, login: "other-author" },
      head: { ...pr.head, repo: { full_name: "fork/web" } },
      base: { ...pr.base, repo: { ...pr.base.repo, id: 502 } },
    });
    const submit = vi.spyOn(api, "submitReview");

    await expect(
      manager.submitPullRequestReview({
        prKey,
        event: "APPROVE",
        expectedIdentity: {
          nodeId: pr.node_id,
          revision: {
            source: { branch: pr.head.ref, sha: pr.head.sha, repository: "fork/web" },
            target: { branch: pr.base.ref, sha: pr.base.sha, repository: "acme/web", repositoryId: 501 },
          },
        },
      }),
    ).rejects.toThrow("revision changed");
    expect(submit).not.toHaveBeenCalled();
  });

  test("reports a lost standalone review response without submitting it again", async () => {
    const { prKey, manager } = await setup();
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const submit = vi.spyOn(api, "submitReview").mockRejectedValue(new Error("Connection reset"));
    await expect(manager.submitPullRequestReview({ prKey, event: "APPROVE" })).rejects.toThrow(
      "GitHub did not confirm the review. Check the pull request before retrying.",
    );
    expect(submit).toHaveBeenCalledOnce();
  });

  test.each([
    { state: "COMMENTED" },
    { body: "Different review text" },
    { user: { id: 8 } },
    { commit_id: "different-head" },
    { pull_request_url: "https://api.github.com/repos/acme/web/pulls/43" },
  ])("rejects an approval receipt with conflicting identity (%o)", async (change) => {
    const { prKey, manager } = await setup();
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const submit = vi.spyOn(api, "submitReview").mockResolvedValue({
      id: 8,
      state: "APPROVED",
      commit_id: "sha-42",
      pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
      ...change,
    });
    const readBack = vi.spyOn(api, "readPullRequestWriteReceipt");
    await expect(manager.submitPullRequestReview({ prKey, event: "APPROVE" })).rejects.toThrow(
      "GitHub did not confirm the review",
    );
    expect(submit).toHaveBeenCalledOnce();
    expect(readBack).not.toHaveBeenCalled();
  });

  test.each(["write", "readback"] as const)(
    "keeps a review unconfirmed when the connection changes during %s",
    async (phase) => {
      const { prKey, manager } = await setup();
      const api = manager.api as ReturnType<typeof createGitHubApi>;
      const receipt = {
        id: 8,
        state: "COMMENTED",
        commit_id: "sha-42",
        pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
      };
      const submit = vi.spyOn(api, "submitReview").mockImplementation(async () => {
        if (phase === "readback") return { id: receipt.id };
        manager.invalidateConnection(connection.id, "default");
        return receipt;
      });
      const readBack = vi.spyOn(api, "readPullRequestWriteReceipt").mockImplementation(async () => {
        manager.invalidateConnection(connection.id, "default");
        return receipt;
      });

      await expect(manager.submitPullRequestReview({ prKey, event: "COMMENT" })).rejects.toThrow(
        "GitHub did not confirm the review",
      );
      expect(submit).toHaveBeenCalledOnce();
      expect(readBack).toHaveBeenCalledTimes(phase === "readback" ? 1 : 0);
    },
  );

  test("reports an incomplete review response without a usable ID as uncertain", async () => {
    const { prKey, manager } = await setup();
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const submit = vi.spyOn(api, "submitReview").mockResolvedValue({ state: "COMMENTED" });
    const readBack = vi.spyOn(api, "readPullRequestWriteReceipt");
    await expect(manager.submitPullRequestReview({ prKey, event: "COMMENT" })).rejects.toThrow(
      "GitHub did not confirm the review",
    );
    expect(submit).toHaveBeenCalledOnce();
    expect(readBack).not.toHaveBeenCalled();
  });

  test.each(["COMMENT", "REQUEST_CHANGES"])("rejects a conflicting receipt state after %s", async (event) => {
    const { prKey, manager } = await setup();
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const submit = vi.spyOn(api, "submitReview").mockResolvedValue({ id: 8, state: "APPROVED" });
    await expect(manager.submitPullRequestReview({ prKey, event })).rejects.toThrow(
      "GitHub did not confirm the review",
    );
    expect(submit).toHaveBeenCalledOnce();
  });

  test.each([
    ["APPROVE", "APPROVED"],
    ["COMMENT", "COMMENTED"],
    ["REQUEST_CHANGES", "CHANGES_REQUESTED"],
  ])("recovers a partial GitHub %s receipt only for the returned review ID", async (event, state) => {
    const { prKey, manager } = await setup();
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const submit = vi.spyOn(api, "submitReview").mockResolvedValue({ id: 8 });
    const verified = {
      id: 8,
      state,
      user: { id: 7 },
      commit_id: "sha-42",
      pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
    };
    const readBack = vi
      .spyOn(api, "readPullRequestWriteReceipt")
      .mockResolvedValueOnce(verified)
      .mockResolvedValueOnce({ ...verified, id: 9 })
      .mockResolvedValueOnce({ ...verified, user: undefined });
    await expect(manager.submitPullRequestReview({ prKey, event })).resolves.toEqual(verified);
    expect(readBack).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.any(String), "acme", "web", {
      kind: "review",
      number: 42,
      id: 8,
    });
    await expect(manager.submitPullRequestReview({ prKey, event })).rejects.toThrow(
      "GitHub did not confirm the review",
    );
    await expect(manager.submitPullRequestReview({ prKey, event })).rejects.toThrow(
      "GitHub did not confirm the review",
    );
    expect(submit).toHaveBeenCalledTimes(3);
  });

  test.each([
    [{ issue_url: "https://api.github.com/repos/acme/web/issues/43" }, 0],
    [{ user: { id: 8 } }, 0],
    [{ user: undefined }, 1],
  ])(
    "does not confirm a direct conversation comment with absent or conflicting identity (%o)",
    async (change, expectedReads) => {
      const { prKey, manager } = await setup();
      const api = manager.api as ReturnType<typeof createGitHubApi>;
      const receipt = {
        id: 501,
        user: { id: 7 },
        body: "LGTM",
        issue_url: "https://api.github.com/repos/acme/web/issues/42",
        ...change,
      };
      const send = vi.spyOn(api, "createIssueComment").mockResolvedValue(receipt);
      const readBack = vi.spyOn(api, "readPullRequestWriteReceipt").mockResolvedValue(receipt);
      await expect(manager.addPullRequestComment({ prKey, body: "LGTM" })).rejects.toThrow(
        "GitHub did not confirm the comment",
      );
      expect(send).toHaveBeenCalledOnce();
      expect(readBack).toHaveBeenCalledTimes(expectedReads);
    },
  );

  test("does not read back a conversation write receipt with an inexact REST ID", async () => {
    const { prKey, manager } = await setup();
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const send = vi.spyOn(api, "createIssueComment").mockResolvedValue({
      id: Number.MAX_SAFE_INTEGER + 1,
      body: "LGTM",
      issue_url: "https://api.github.com/repos/acme/web/issues/42",
    });
    const readBack = vi.spyOn(api, "readPullRequestWriteReceipt");
    await expect(manager.addPullRequestComment({ prKey, body: "LGTM" })).rejects.toThrow(
      "GitHub did not confirm the comment",
    );
    expect(send).toHaveBeenCalledOnce();
    expect(readBack).not.toHaveBeenCalled();
  });

  test.each([
    ["a comment with no location", {}],
    ["a reply to a conversation comment", { threadId: 555, filePath: "" }],
  ])("posts %s to the PR conversation", async (_label, extra) => {
    const { prKey, manager, posts } = await setup();
    await manager.addPullRequestComment({ prKey, body: "LGTM", ...extra });
    expect(posts()).toEqual([
      { url: "https://api.github.com/repos/acme/web/issues/42/comments", body: { body: "LGTM" } },
    ]);
  });
});
