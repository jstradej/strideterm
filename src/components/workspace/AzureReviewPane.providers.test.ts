/**
 * Component-level tests for AzureReviewPane mobile/responsive behaviour.
 *
 * AzureReviewPane is provider-aware (it handles both Azure and GitHub
 * reviews via review.provider on the workspace). These tests verify that
 * the same .review-shell popover triggers we wired up for the inbox
 * panes also fire correctly on the review pane in mobile mode, no dev
 * server required.
 */
import type { GitHubReviewHistoryResult } from "../../../electron/shared/github-review-history.js";
import { describe, expect, test, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import ReviewPipelinesTab from "./shared/ReviewPipelinesTab.vue";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useGitUiStore } from "../../stores/git-ui.js";
import type { StatePayload } from "../../../electron/shared/types/state.js";
import {
  registerAzureReviewPaneHooks,
  mountPane,
  buildPayload,
} from "../../../test/helpers/AzureReviewPane-harness.js";

declare const setMatchMediaResult: (query: string, matches: boolean) => void;

registerAzureReviewPaneHooks();

// Regression: the Summary tab's "New comment" dialog fired the create without
// awaiting it and closed at once (a refused draft vanished with no message),
// and it had no onCancel — Cancel, Escape and a backdrop click did nothing.
describe("AzureReviewPane — Summary 'New comment' dialog", () => {
  async function openNewComment() {
    const wrapper = mountPane();
    await flushPromises();
    const appStore = useAppStore();
    const openDialog = vi.spyOn(appStore, "openDialog").mockImplementation(() => {});
    const closeDialog = vi.spyOn(appStore, "closeDialog").mockImplementation(() => {});
    wrapper.findComponent({ name: "ReviewSummaryTab" }).vm.$emit("new-comment");
    await flushPromises();
    const options = openDialog.mock.calls.at(-1)?.[1] as {
      onSubmit: (body: string) => Promise<void>;
      onCancel?: () => void;
    };
    return { appStore, options, closeDialog };
  }

  test("can be cancelled", async () => {
    const { options, closeDialog } = await openNewComment();
    expect(typeof options.onCancel).toBe("function");
    options.onCancel!();
    expect(closeDialog).toHaveBeenCalledOnce();
  });

  test("a refused draft keeps the dialog open and shows a toast; success closes it", async () => {
    const { appStore, options, closeDialog } = await openNewComment();
    const create = vi
      .spyOn(appStore, "createReviewBridgeDraftComment")
      .mockRejectedValueOnce(new Error("body: Too small"))
      .mockResolvedValueOnce(undefined);

    await options.onSubmit("text");
    expect(closeDialog).not.toHaveBeenCalled();
    expect(useNotificationStore().sessions[0]?.events[0]?.title).toBe("Create draft failed");

    await options.onSubmit("text");
    expect(create).toHaveBeenCalledTimes(2);
    expect(closeDialog).toHaveBeenCalledOnce();
  });
});

describe("AzureReviewPane — GitLab and unknown providers", () => {
  function glPayload(provider: string, detailOverrides: Record<string, unknown> = {}): StatePayload {
    const payload = buildPayload();
    const prKey = "gl-1:7:42";
    const ws = (payload.appState as unknown as { workspaces: Array<Record<string, unknown>> }).workspaces[0];
    ws.review = { provider, connectionId: "gl-1", prKey };
    (payload.workspace as unknown as { workspace: Record<string, unknown> }).workspace.review = ws.review;
    (payload as unknown as Record<string, unknown>).gitlab = {
      pullRequests: {
        [prKey]: {
          pullRequest: {
            iid: 42,
            title: "MR title",
            draft: true,
            body: "desc",
            headSha: "headsha",
            webUrl: "https://gitlab.example.com/g/p/-/merge_requests/42",
          },
          repository: { fullName: "g/p" },
          reviewerSummary: { reviewers: [] },
          checks: {
            failedCount: 1,
            pendingCount: 0,
            passedCount: 0,
            items: [{ kind: "job", name: "unit", rawStatus: "failed", state: "failure", jobId: 1, projectId: 7 }],
          },
          threads: [
            {
              id: "d1",
              commentKind: "gitlab-discussion",
              status: "active",
              resolvable: true,
              filePath: "a.ts",
              line: 3,
              side: "right",
              comments: [{ id: 1, author: "Bob", body: "hello" }],
            },
          ],
          diffRefs: null,
          diffFiles: [],
          ...detailOverrides,
        },
      },
    };
    return payload;
  }

  beforeEach(() => {
    setActivePinia(createPinia());
  });

  test("a GitLab review hands the panes the provider id and a normalised merge request", async () => {
    const wrapper = mountPane("azure-devops", { payload: glPayload("gitlab") });
    await flushPromises();
    const summary = wrapper.findComponent({ name: "ReviewSummaryTab" });
    expect(summary.exists()).toBe(true);
    expect(summary.props("provider")).toBe("gitlab");
    expect(summary.props("pullRequest")).toMatchObject({
      id: 42,
      isDraft: true,
      description: "desc",
      sourceCommitId: "headsha",
    });
    expect(wrapper.find('[data-testid="review-unknown-provider"]').exists()).toBe(false);
    wrapper.unmount();
  });

  const filesDetail = {
    diffRefs: { baseSha: "b", startSha: "s", headSha: "h" },
    changedFiles: [
      { path: "src/big.ts", changeType: "edit" },
      { path: "src/gen.ts", changeType: "edit" },
      { path: "src/ok.ts", changeType: "edit" },
    ],
    diffFiles: [
      {
        newPath: "src/big.ts",
        oldPath: "src/big.ts",
        newFile: false,
        renamedFile: false,
        deletedFile: false,
        tooLarge: true,
      },
      {
        newPath: "src/gen.ts",
        oldPath: "src/gen.ts",
        newFile: false,
        renamedFile: false,
        deletedFile: false,
        generated: true,
        collapsed: true,
      },
      { newPath: "src/ok.ts", oldPath: "src/ok.ts", newFile: false, renamedFile: false, deletedFile: false },
    ],
  };

  test("a partial GitLab detail shows an incomplete-data notice; a complete one shows none", async () => {
    const partial = mountPane("azure-devops", {
      payload: glPayload("gitlab", { diffPartial: true, threadsPartial: true }),
    });
    await flushPromises();
    const notice = partial.get('[data-testid="gitlab-partial-notice"]').text();
    expect(notice).toContain("the list of changed files and the discussions");
    partial.unmount();

    const complete = mountPane("azure-devops", {
      payload: glPayload("gitlab", { diffPartial: false, threadsPartial: false }),
    });
    await flushPromises();
    expect(complete.find('[data-testid="gitlab-partial-notice"]').exists()).toBe(false);
    complete.unmount();
  });

  test("the Files tree shows collapsed / too large / generated as visible chips, not only a tooltip", async () => {
    useGitUiStore().reviewSwitchTab("ws-review", "files");
    const wrapper = mountPane("azure-devops", { payload: glPayload("gitlab", filesDetail) });
    await flushPromises();
    const rowBadges = (path: string) =>
      wrapper
        .get(`.gct-node__row[title$=": ${path}"]`)
        .findAll(".gct-node__badge")
        .map((b) => b.text());
    expect(rowBadges("src/big.ts")).toEqual(["too large"]);
    expect(rowBadges("src/gen.ts")).toEqual(["collapsed", "generated"]);
    expect(rowBadges("src/ok.ts")).toEqual([]);
    wrapper.unmount();
  });

  test("allow-inline-comments is wired to the selected file: off for too_large, on for a normal file", async () => {
    const gitUi = useGitUiStore();
    gitUi.reviewSwitchTab("ws-review", "files");
    const wrapper = mountPane("azure-devops", { payload: glPayload("gitlab", filesDetail) });
    await flushPromises();
    const preview = () => wrapper.findComponent({ name: "ReviewFileDiffPreview" });
    gitUi.get("ws-review").reviewSelectedFile = "src/big.ts";
    await flushPromises();
    expect(preview().props("allowInlineComments")).toBe(false);
    gitUi.get("ws-review").reviewSelectedFile = "src/ok.ts";
    await flushPromises();
    expect(preview().props("allowInlineComments")).toBe(true);
    wrapper.unmount();
  });

  test("an unknown provider is an error state, never rendered as Azure", async () => {
    const wrapper = mountPane("azure-devops", { payload: glPayload("bitbucket") });
    await flushPromises();
    expect(wrapper.find('[data-testid="review-unknown-provider"]').exists()).toBe(true);
    expect(wrapper.findComponent({ name: "ReviewSummaryTab" }).exists()).toBe(false);
    wrapper.unmount();
  });
});

test("creates a local GitHub suggestion using the selected modified range and preserves replacement whitespace", async () => {
  setMatchMediaResult("(max-width: 768px)", false);
  setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  const payload = buildPayload("github");
  const github = payload.github as unknown as { pullRequests: Record<string, object> };
  const mergeBaseSha = "a".repeat(40);
  const expectedGitHubIdentity = {
    accountId: "20",
    profileId: "default",
    repositoryId: "19",
    apiOrigin: "https://api.github.com",
  };
  Object.assign(github.pullRequests["github:42"], {
    githubDiffRevision: { headSha: "review-head", baseSha: "review-base", mergeBaseSha, ...expectedGitHubIdentity },
    changedFiles: [
      {
        path: "src/widget.ts",
        changeType: "modified",
        viewerViewedState: "VIEWED",
        patch: "@@ -1,2 +1,3 @@\n-old\n+first\n+second\n context\n@@ -20 +21 @@\n- oldSpace\n+  oldSpace",
        additions: 3,
        deletions: 2,
      },
    ],
  });
  const appStore = useAppStore();
  const openDialog = vi.spyOn(appStore, "openDialog").mockImplementation(() => {});
  const setViewed = vi.spyOn(appStore, "setGitHubFileViewed").mockResolvedValue(undefined);
  const create = vi.spyOn(appStore, "createReviewBridgeDraftComment").mockResolvedValue(undefined);
  const wrapper = mountPane("github", { payload });
  await flushPromises();

  await wrapper
    .findAll(".azure-tab")
    .find((button) => button.text().startsWith("Files"))!
    .trigger("click");
  wrapper.findComponent({ name: "GitChangeTree" }).vm.$emit("select", "src/widget.ts");
  await flushPromises();
  expect(wrapper.get(".review-diff-toolbar").text()).toContain("Viewed");
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Mark as unviewed")!
    .trigger("click");
  expect(setViewed).toHaveBeenCalledExactlyOnceWith({
    prKey: "github:42",
    path: "src/widget.ts",
    headSha: "review-head",
    baseSha: "review-base",
    viewed: false,
  });
  const split = wrapper.findAll("button").find((button) => button.text() === "Split diff")!;
  await split.trigger("click");
  expect(split.attributes("aria-pressed")).toBe("true");
  const whitespace = wrapper.findAll("button").find((button) => button.text() === "Hide whitespace-only changes")!;
  await whitespace.trigger("click");
  expect(whitespace.attributes("aria-pressed")).toBe("true");
  expect(JSON.parse(localStorage.getItem("strideterm-github-review-diff-v1") || "{}")).toEqual({
    split: true,
    hideWhitespace: true,
  });
  const cells = wrapper.findAll(".github-review-patch__cell");
  expect(cells.map((cell) => cell.get("code").text())).toEqual(["old", "first", "", "second", "context", "context"]);
  await wrapper.get('button[aria-label="Draft comment on original line 1"]').trigger("click");
  expect(openDialog.mock.calls.at(-1)?.[1]).not.toHaveProperty("onSecondarySubmit");

  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Comment on a range")!
    .trigger("click");
  await wrapper.get('button[aria-label="Draft comment on modified line 1"]').trigger("click");
  await wrapper.get('button[aria-label="Draft comment on modified line 2"]').trigger("click");
  const options = openDialog.mock.calls.at(-1)?.[1] as {
    onSecondarySubmit: (_replacement: string) => Promise<void>;
    secondarySubmitLabel: string;
    preserveSecondaryWhitespace: boolean;
    label: string;
    title: string;
  };
  expect(options.secondarySubmitLabel).toBe("Create suggestion draft");
  const { default: TextAreaDialog } = await import("../dialogs/TextAreaDialog.vue");
  const dialog = mount(TextAreaDialog, { props: options });
  const replacement = "  newCode();\n  ```";
  await dialog.get("textarea").setValue(replacement);
  await dialog
    .findAll("button")
    .find((button) => button.text() === "Create suggestion draft")!
    .trigger("click");
  await flushPromises();

  expect(create).toHaveBeenCalledExactlyOnceWith({
    prKey: "github:42",
    body: "````suggestion\n  newCode();\n  ```\n````",
    filePath: "src/widget.ts",
    lineNumber: 2,
    lineSide: "new",
    startLine: 1,
    authorAgent: "human",
    autoQueue: false,
    expectedGitHubRevision: { headSha: "review-head", baseSha: "review-base" },
    expectedGitHubIdentity,
    expectedGitHubMergeBaseSha: mergeBaseSha,
  });
});

test("exposes GitHub drafts with uncertain publication for manual verification", async () => {
  const auditOperationId = "ecd435f6-fbc1-4a12-93a4-6d10b641fa33";
  const payload = buildPayload("github");
  const bridge = payload.reviewBridge as unknown as { pullRequests: Record<string, unknown> };
  bridge.pullRequests["github:42"] = {
    syncQueue: [
      {
        queueId: "sync:uncertain",
        status: "needs-verification",
        updatedAt: "2026-12-07T18:00:00Z",
        payload: { draftId: "uncertain", auditOperationId },
      },
    ],
    drafts: [{ draftId: "uncertain", body: "A previously submitted comment" }],
  };
  const enqueue = vi.spyOn(useAppStore(), "queueReviewBridgeDraft").mockResolvedValue(undefined);
  const wrapper = mountPane("github", { payload });
  await flushPromises();

  expect(wrapper.text()).toContain("Their comments may already be on the pull request.");
  expect(wrapper.text()).toContain("A previously submitted comment");
  expect(wrapper.get(".review-uncertain-drafts code").text()).toBe(auditOperationId);
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Verify and queue again")!
    .trigger("click");
  expect(enqueue).toHaveBeenCalledExactlyOnceWith("github:42", "uncertain", undefined, "2026-12-07T18:00:00Z");
});

test("navigates between GitHub REST review comments and their patch locations", async () => {
  setMatchMediaResult("(max-width: 768px)", false);
  setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  const payload = buildPayload("github");
  const github = payload.github as unknown as {
    pullRequests: Record<string, { pullRequest: { webUrl: string } }>;
  };
  github.pullRequests["github:42"].pullRequest.webUrl = "https://github.com/mock-org/repo/pull/42";
  Object.assign(github.pullRequests["github:42"], {
    githubThreadsPartial: true,
    githubIssueCommentsPartial: true,
    issueComments: [{ id: 501, body: "Available conversation comment" }],
    githubDiffRevision: { headSha: "review-head", baseSha: "review-base" },
    changedFiles: [
      {
        path: "src/widget.ts",
        changeType: "modified",
        patch: "@@ -1 +1,2 @@\n-old\n+first\n+second",
        additions: 2,
        deletions: 1,
      },
    ],
    threads: [
      {
        id: 8,
        githubRepliesPartial: true,
        status: "unknown",
        filePath: "src/widget.ts",
        lineStart: 2,
        lineSide: "new",
        comments: [{ id: 8, body: "Visible REST comment", createdAt: "2026-03-02T09:00:00Z" }],
      },
      {
        id: 10,
        status: "unknown",
        filePath: "src/widget.ts",
        lineStart: 1,
        lineSide: "old",
        lineIsStale: true,
        comments: [{ id: 10, body: "Outdated comment", createdAt: "2026-03-02T09:00:00Z" }],
      },
      { id: 9, status: "unknown", isDeleted: true, comments: [{ id: 9, content: "Deleted REST comment" }] },
    ],
  });
  const wrapper = mountPane("github", { payload, includeComments: true });
  useGitUiStore().reviewSwitchTab("ws-review", "comments");
  await flushPromises();

  expect(wrapper.text()).toContain("Visible REST comment");
  expect(wrapper.text()).toContain("GitHub returned an incomplete conversation.");
  expect(wrapper.get('[data-thread-id="8"] a[href="https://github.com/mock-org/repo/pull/42"]').text()).toBe(
    "View PR on GitHub",
  );
  expect(wrapper.find('[data-thread-id="10"] a[href="https://github.com/mock-org/repo/pull/42"]').exists()).toBe(false);
  expect(wrapper.text()).toContain("Available conversation comment");
  expect(wrapper.text()).toContain("Status unavailable");
  expect(wrapper.text()).not.toContain("Deleted REST comment");

  await wrapper.get('button[title="Open src/widget.ts at line 2 in Files"]').trigger("click");
  expect(wrapper.get('[aria-current="location"]').attributes("aria-label")).toBe("Draft comment on modified line 2");

  await wrapper
    .findAll("button")
    .find((button) => button.text().includes("Modified line 2 · Visible REST comment"))!
    .trigger("click");
  await flushPromises();
  expect(wrapper.get('[data-comment-id="8"]').classes()).toContain("review-comment--notification-focus");
  await wrapper.get('button[title="Open src/widget.ts at line 1 in Files"]').trigger("click");
  expect(wrapper.text()).toContain("This comment refers to an older version of the diff.");
  expect(wrapper.find('[aria-current="location"]').exists()).toBe(false);
});

test("shows GitHub reactions on the discussion and inline comments they belong to", async () => {
  const payload = buildPayload("github");
  const github = payload.github as unknown as { pullRequests: Record<string, object> };
  Object.assign(github.pullRequests["github:42"], {
    issueComments: [
      { id: 101, body: "Discussion", reactions: [{ kind: "+1", count: 2 }] },
      { id: 102, body: "No rollup" },
    ],
    threads: [
      {
        id: 201,
        status: "active",
        comments: [{ id: 201, body: "Inline note", reactions: [{ kind: "heart", count: 1 }] }],
      },
    ],
  });
  const appStore = useAppStore();
  const react = vi.spyOn(appStore, "setGitHubCommentReaction").mockResolvedValue(undefined);
  vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), setGitHubCommentReaction: vi.fn() });
  const wrapper = mountPane("github", { payload, includeComments: true });
  useGitUiStore().reviewSwitchTab("ws-review", "comments");
  await flushPromises();

  expect(wrapper.get('[data-comment-id="101"] [aria-label="Reactions"]').text()).toBe("Thumbs up 2");
  expect(wrapper.get('[data-comment-id="201"] [aria-label="Reactions"]').text()).toBe("Heart 1");
  expect(wrapper.find('[data-comment-id="102"] [aria-label="Reactions"]').exists()).toBe(false);
  const discussion = wrapper.get('[data-comment-id="101"]');
  await discussion
    .findAll("button")
    .find((button) => button.text() === "Remove my reaction")!
    .trigger("click");
  await flushPromises();
  const inline = wrapper.get('[data-comment-id="201"]');
  await inline
    .findAll("button")
    .find((button) => button.text() === "Add reaction")!
    .trigger("click");
  await flushPromises();
  expect(react.mock.calls).toEqual([
    [{ prKey: "github:42", commentId: 101, commentKind: "github-issue-comment", reaction: "+1", present: false }],
    [{ prKey: "github:42", commentId: 201, commentKind: "github-review-comment", reaction: "+1", present: true }],
  ]);
});

test("loads additional replies only for the selected GitHub review thread", async () => {
  const payload = buildPayload("github");
  const github = payload.github as unknown as { pullRequests: Record<string, { pullRequest: object }> };
  const entry = github.pullRequests["github:42"];
  const reference = "https://github.com/mock-org/repo/pull/42";
  Object.assign(entry.pullRequest, { headSha: "head", targetCommitId: "base", webUrl: reference });
  Object.assign(entry, {
    githubActivityNodeId: "PR_node_42",
    threads: [
      {
        id: 8,
        githubThreadId: "thread-8",
        githubRepliesPartial: true,
        githubReplyTotal: 3,
        status: "active",
        comments: [{ id: 8, body: "Existing comment", createdAt: "2026-03-16T00:00:00Z" }],
      },
    ],
  });
  const reply = {
    id: 9,
    parentCommentId: 8,
    body: "Additional response",
    createdAt: "2026-03-16T01:00:00Z",
    author: { login: "alice", displayName: "Alice" },
  };
  const appStore = useAppStore();
  const lookup = vi
    .fn()
    .mockResolvedValueOnce({
      prKey: "github:42",
      headSha: "head",
      baseSha: "base",
      reviewThread: { threadId: "thread-8", rootId: 8, replies: [reply], nextCursor: "continue-thread" },
    })
    .mockRejectedValueOnce(new Error("Reply page temporarily unavailable"))
    .mockResolvedValueOnce({
      prKey: "github:42",
      headSha: "head",
      baseSha: "base",
      pullRequestNodeId: "foreign-node",
      reviewThread: { threadId: "thread-8", rootId: 8, replies: [{ ...reply, id: 10, body: "Foreign reply" }] },
    })
    .mockResolvedValueOnce({
      prKey: "github:42",
      headSha: "head",
      baseSha: "base",
      reviewThread: {
        threadId: "thread-8",
        rootId: 8,
        replies: [{ ...reply, id: 10, parentCommentId: 10, body: "Invalid reply" }],
      },
    })
    .mockResolvedValueOnce({
      prKey: "github:42",
      headSha: "head",
      baseSha: "base",
      reviewThread: {
        threadId: "thread-8",
        rootId: 8,
        replies: [
          { ...reply, body: "Overlapping reply" },
          { ...reply, id: 10, parentCommentId: 9, body: "Final reply" },
        ],
      },
    });
  vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), lookupGitHubPullRequest: lookup });
  const wrapper = mountPane("github", { payload, includeComments: true });
  useGitUiStore().reviewSwitchTab("ws-review", "comments");
  await flushPromises();
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Load more replies")!
    .trigger("click");
  await flushPromises();
  expect(lookup).toHaveBeenCalledExactlyOnceWith(
    {
      connectionId: "gh-1",
      reference,
      expectedHeadSha: "head",
      expectedBaseSha: "base",
      expectedActivityNodeId: "PR_node_42",
      reviewThread: { threadId: "thread-8", rootId: 8 },
    },
    expect.any(AbortSignal),
  );
  expect(wrapper.text()).toContain("Existing comment");
  expect(wrapper.text()).toContain(reply.body);
  expect(wrapper.text()).toContain("Some replies unavailable");
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Load more replies")!
    .trigger("click");
  await flushPromises();
  expect(wrapper.text()).toContain("Reply page temporarily unavailable");
  expect(wrapper.text()).toContain(reply.body);
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Load more replies")!
    .trigger("click");
  await flushPromises();
  expect(wrapper.text()).not.toContain("Foreign reply");
  expect(wrapper.text()).toContain("The pull request changed since it was loaded. Refresh, then load more.");
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Load more replies")!
    .trigger("click");
  await flushPromises();
  expect(wrapper.text()).toContain("GitHub returned an invalid review reply.");
  expect(wrapper.text()).not.toContain("Invalid reply");
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Load more replies")!
    .trigger("click");
  await flushPromises();
  expect(lookup).toHaveBeenLastCalledWith(
    expect.objectContaining({
      reviewThread: {
        threadId: "thread-8",
        rootId: 8,
        continuation: { cursor: "continue-thread", knownReplyIds: [9] },
      },
    }),
    expect.any(AbortSignal),
  );
  expect(wrapper.text()).toContain(reply.body);
  expect(wrapper.text()).toContain("Final reply");
  expect(wrapper.text()).not.toContain("Overlapping reply");
  expect(wrapper.text()).not.toContain("Some replies unavailable");
});

test("loads more GitHub timeline events on demand and retains events after a failed page", async () => {
  const payload = buildPayload("github");
  const github = payload.github as unknown as { pullRequests: Record<string, { pullRequest: object }> };
  const entry = github.pullRequests["github:42"];
  const headSha = "head-sha";
  const baseSha = "base-sha";
  const reference = "https://github.com/acme/web/pull/42";
  const first = {
    id: "1",
    kind: "labeled",
    actor: "alice",
    createdAt: "2026-03-16T00:00:00Z",
    detail: "Initial event",
  };
  const next = { ...first, id: "2", detail: "Later event" };
  Object.assign(entry.pullRequest, { headSha, targetCommitId: baseSha, webUrl: reference });
  Object.assign(entry, {
    githubActivity: { events: [first], state: "partial", nextPage: 3 },
    githubActivityNodeId: "PR_node_42",
  });
  const appStore = useAppStore();
  const lookup = vi
    .fn()
    .mockResolvedValueOnce({
      prKey: "github:42",
      headSha,
      baseSha,
      activity: { events: [], state: "partial", nextPage: 3 },
    })
    .mockResolvedValueOnce({
      prKey: "github:42",
      headSha,
      baseSha,
      pullRequestNodeId: "foreign-node",
      activity: { events: [next], state: "complete" },
    })
    .mockResolvedValueOnce({
      prKey: "github:42",
      headSha,
      baseSha,
      pullRequestNodeId: "PR_node_42",
      activity: { events: [{ ...first, kind: "closed" }, next], state: "complete" },
    });
  vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), lookupGitHubPullRequest: lookup });
  const wrapper = mountPane("github", { payload, includeComments: true });
  useGitUiStore().reviewSwitchTab("ws-review", "comments");
  await flushPromises();

  expect(lookup).not.toHaveBeenCalled();
  const load = () => wrapper.findAll("button").find((button) => button.text() === "Load more timeline events")!;
  await load().trigger("click");
  await flushPromises();
  expect(wrapper.text()).toContain("Initial event");
  expect(wrapper.text()).toContain("Could not load more timeline events");
  await load().trigger("click");
  await flushPromises();
  expect(wrapper.text()).toContain("Initial event");
  expect(wrapper.text()).not.toContain("Later event");
  await load().trigger("click");
  await flushPromises();

  expect(lookup).toHaveBeenLastCalledWith(
    {
      connectionId: "gh-1",
      reference,
      expectedHeadSha: headSha,
      expectedBaseSha: baseSha,
      expectedActivityNodeId: "PR_node_42",
      activityPage: 3,
    },
    expect.any(AbortSignal),
  );
  const timeline = wrapper.findAll("details").find((item) => item.text().startsWith("Timeline"))!;
  expect(timeline.findAll("li")).toHaveLength(1);
  expect(timeline.text()).toContain("Later event");
  expect(timeline.text()).toContain("Showing available events.");
  expect(load()).toBeUndefined();
});

test("shows GitHub local drafts on the file and only highlights a verified current anchor", async () => {
  const payload = buildPayload("github");
  const github = payload.github as unknown as { pullRequests: Record<string, object> };
  const path = "src/widget.ts";
  const fileFingerprint = "a".repeat(64);
  const reviewFile = {
    path,
    previousPath: "src/old.ts",
    reviewFileFingerprint: fileFingerprint,
    patch: "@@ -1 +1,2 @@\n-old\n+first\n+second",
    additions: 2,
    deletions: 1,
  };
  const revision = {
    headSha: "review-head",
    baseSha: "review-base",
    accountId: "20",
    profileId: "default",
    repositoryId: "19",
    apiOrigin: "https://api.github.com",
  };
  Object.assign(github.pullRequests["github:42"], {
    githubDiffRevision: revision,
    changedFiles: [reviewFile],
  });
  const bridge = payload.reviewBridge as unknown as { pullRequests: Record<string, unknown> };
  const currentAnchor = {
    filePath: path,
    lineNumber: 2,
    lineSide: "new",
    anchorStale: false,
    githubDiffAnchor: { ...revision, version: 1, prKey: "github:42", path, line: 2, side: "new", fileFingerprint },
  };
  bridge.pullRequests["github:42"] = {
    comments: [
      { commentKey: "current", commentKind: "draft", payload: currentAnchor },
      {
        commentKey: "legacy",
        commentKind: "draft",
        payload: { filePath: "src/old.ts", lineNumber: 1, lineSide: "old" },
      },
      { commentKey: "whole-file", commentKind: "draft", payload: { filePath: path } },
    ],
    drafts: [
      { draftId: "current-id", commentKey: "current", status: "draft", body: "Current local note" },
      { draftId: "legacy-id", commentKey: "legacy", status: "draft", body: "Preserved legacy note" },
      { draftId: "whole-file-id", commentKey: "whole-file", status: "draft", body: "About the whole file" },
    ],
  };
  const wrapper = mountPane("github", { payload });
  useGitUiStore().reviewSwitchTab("ws-review", "files");
  await flushPromises();
  wrapper.findComponent({ name: "GitChangeTree" }).vm.$emit("select", path);
  await flushPromises();

  const drafts = wrapper.findAll("details").find((item) => item.text().includes("Local drafts (3)"))!;
  expect(drafts.text()).toContain("Current local note");
  // A draft on the whole file has no line, so it never claims to need a new anchor.
  expect(drafts.text()).toContain("About the whole file");
  expect(drafts.text()).toContain("File draft");
  expect(drafts.text()).not.toContain("File draft · Needs a new anchor");
  expect(drafts.text()).toContain("Original line 1 · Needs a new anchor");
  expect(drafts.text()).toContain("Preserved legacy note");
  const location = drafts.get("button");
  expect(location.text()).toBe("Modified line 2");
  await location.trigger("click");
  expect(wrapper.get('[aria-current="location"]').attributes("aria-label")).toBe("Draft comment on modified line 2");

  reviewFile.reviewFileFingerprint = "b".repeat(64);
  useAppStore().payload = { ...payload };
  await flushPromises();
  expect(drafts.find("button").exists()).toBe(false);
  expect(wrapper.find('[aria-current="location"]').exists()).toBe(false);

  reviewFile.reviewFileFingerprint = fileFingerprint;
  currentAnchor.anchorStale = true;
  useAppStore().payload = { ...payload };
  await flushPromises();
  expect(drafts.find("button").exists()).toBe(false);
  expect(wrapper.find('[aria-current="location"]').exists()).toBe(false);

  currentAnchor.anchorStale = false;
  Object.assign(github.pullRequests["github:42"], {
    githubDiffRevision: { ...revision, baseSha: "changed-base" },
  });
  useAppStore().payload = { ...payload };
  await flushPromises();
  expect(drafts.find("button").exists()).toBe(false);
  expect(wrapper.find('[aria-current="location"]').exists()).toBe(false);
  expect(drafts.text()).toContain("Modified line 2 · Needs a new anchor");

  const confirm = vi.spyOn(useAppStore(), "confirmInApp").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const move = vi.spyOn(useAppStore(), "createReviewBridgeDraftComment").mockResolvedValue(undefined);
  useGitUiStore().reviewSwitchTab("ws-review", "comments");
  await flushPromises();
  wrapper.findComponent({ name: "ReviewCommentsTab" }).vm.$emit("move-draft", "current", "current-id", "last-edit");
  await flushPromises();
  expect(wrapper.text()).toContain("Choose a file and a line or range");
  const patch = wrapper.findComponent({ name: "GitHubReviewPatch" });
  patch.vm.$emit("request-comment", { line: 2, side: "new", startLine: 1 });
  await flushPromises();
  expect(move).not.toHaveBeenCalled();
  patch.vm.$emit("request-comment", { line: 2, side: "new", startLine: 1 });
  await flushPromises();
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(move).toHaveBeenCalledExactlyOnceWith({
    prKey: "github:42",
    reanchor: {
      commentKey: "current",
      draftId: "current-id",
      draftUpdatedAt: "last-edit",
      filePath: path,
      lineNumber: 2,
      startLine: 1,
      lineSide: "new",
      revision: { ...revision, baseSha: "changed-base" },
    },
  });
  expect(wrapper.text()).not.toContain("Choose a file and a line or range");

  useGitUiStore().reviewSwitchTab("ws-review", "comments");
  await flushPromises();
  wrapper.findComponent({ name: "ReviewCommentsTab" }).vm.$emit("open-location", {
    filePath: path,
    line: 2,
    side: "new",
    stale: false,
    annotationId: "draft:current",
  });
  await flushPromises();
  expect(wrapper.find('[aria-current="location"]').exists()).toBe(false);
});

test("shows GitHub inline draft locations before pushing and honors cancellation", async () => {
  const payload = buildPayload("github");
  const bridge = payload.reviewBridge as unknown as { pullRequests: Record<string, unknown> };
  bridge.pullRequests["github:42"] = {
    syncQueue: [
      { status: "pending", commentKey: "inline" },
      { status: "pending", commentKey: "general" },
    ],
    comments: [
      { commentKey: "inline", commentKind: "draft", payload: { filePath: "src/widget.ts", lineNumber: 8 } },
      { commentKey: "general", commentKind: "draft", payload: {} },
    ],
  };
  (payload as unknown as { git: { workspaces: Record<string, unknown> } }).git.workspaces["ws-review"] = {
    available: true,
    branch: "feature/x",
    aheadCount: 2,
    behindCount: 0,
  };
  setMatchMediaResult("(max-width: 768px)", false);
  setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  const appStore = useAppStore();
  const confirm = vi.spyOn(appStore, "confirmInApp").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const push = vi.spyOn(appStore, "pushAndPublishReview").mockResolvedValue({
    push: { status: "pushed" },
    publish: { attempted: true, published: [], failed: [] },
  });
  const wrapper = mountPane("github", { payload });
  await flushPromises();
  const button = wrapper.findAll("button").find((candidate) => candidate.text().startsWith("Push (2) & publish"))!;

  await button.trigger("click");
  expect(confirm).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.stringContaining("src/widget.ts:8") }),
  );
  expect(push).not.toHaveBeenCalled();
  await button.trigger("click");
  expect(push).toHaveBeenCalledExactlyOnceWith("ws-review", { force: false });
});

test("closes a pending check rerun when the GitHub connection revision changes", async () => {
  const payload = buildPayload("github");
  const account = { id: "gh-1", connectionScopeRevision: 1 };
  const github = payload.github as unknown as { pullRequests: Record<string, object> };
  Object.assign(github, { connections: [account] });
  Object.assign(github.pullRequests["github:42"], {
    checks: { items: [{ id: "check:8", kind: "check", checkSuiteId: 98, name: "Build", state: "failed" }] },
  });
  const wrapper = mountPane("github", { payload, includeChecks: true });
  useGitUiStore().reviewSwitchTab("ws-review", "pipelines");
  await flushPromises();
  await wrapper.get(".pipeline-item__rerun").trigger("click");
  expect(wrapper.get(".pipeline-item__detail").text()).toContain(
    "Rerun all checks from the same GitHub App or workflow as Build",
  );

  useAppStore().payload = {
    ...payload,
    github: Object.assign({ ...payload.github }, { connections: [{ ...account, connectionScopeRevision: 2 }] }),
  };
  await flushPromises();

  expect(wrapper.find(".pipeline-item__detail").exists()).toBe(false);
  expect(wrapper.find(".pipeline-item__rerun").exists()).toBe(true);
});

test("previews selected failed checks with their GitHub PR and checkout revision", async () => {
  const wrapper = mountPane("github");
  const openDialog = vi.spyOn(useAppStore(), "openDialog").mockImplementation(() => {});
  useGitUiStore().reviewSwitchTab("ws-review", "pipelines");
  await flushPromises();

  wrapper.findComponent(ReviewPipelinesTab).vm.$emit("prepare-fix-context", [{ name: "Build" }]);

  const options = openDialog.mock.calls.at(-1)?.[1] as { value: string; submitLabel: string };
  expect(options.submitLabel).toBe("Copy prompt");
  expect(JSON.parse(options.value.slice(options.value.indexOf("{")))).toEqual({
    workspace: "Review WS",
    pullRequest: "github:42",
    headSha: "source-commit-sha",
    checks: [{ name: "Build" }],
  });
});

test("uses a Gitea checkpoint to show changed files when the reviewed revision is in the PR history", async () => {
  const payload = buildPayload("gitea");
  const gitea = payload.gitea as unknown as { pullRequests: Record<string, object> };
  const detail = gitea.pullRequests["gitea-1:team/repo:42"];
  const revision = { headSha: "a".repeat(40), baseSha: "b".repeat(40), pullRequestId: 30 };
  const stable = { path: "stable.ts", reviewFileFingerprint: "c".repeat(64) };
  const edited = { path: "edited.ts", reviewFileFingerprint: "d".repeat(64) };
  Object.assign(detail, {
    repository: { id: "19", fullName: "team/repo" },
    hostUrl: "https://forge.example.com",
    connectionId: "gitea-1",
    profileId: "default",
    giteaRevision: revision,
    giteaCheckpointComplete: true,
    changedFiles: [stable, edited],
  });
  const first = mountPane("gitea", { payload });
  const click = async (wrapper: ReturnType<typeof mountPane>, text: string) => {
    const button = wrapper.findAll("button").find((item) => item.text().startsWith(text));
    expect(button, text).toBeDefined();
    await button!.trigger("click");
    await flushPromises();
  };
  await click(first, "Files");
  await click(first, "Mark revision reviewed locally");
  first.unmount();
  Object.assign(detail, {
    giteaRevision: { ...revision, headSha: "e".repeat(40) },
    changedFiles: [stable, { ...edited, reviewFileFingerprint: "f".repeat(64) }],
    commits: [{ id: revision.headSha }, { id: "e".repeat(40) }],
  });
  const next = mountPane("gitea", { payload });
  if (!next.findComponent({ name: "GitChangeTree" }).exists()) await click(next, "Files");
  await click(next, "Changes since my review");
  expect(next.findComponent({ name: "GitChangeTree" }).props("files")).toMatchObject([{ path: "edited.ts" }]);
  next.unmount();
});

test("uses a local checkpoint to highlight GitHub files changed after the reviewed revision", async () => {
  const appStore = useAppStore();
  const getGitHubReviewHistory = vi.fn(async (): Promise<GitHubReviewHistoryResult> => ({
    state: "verified",
    mergeBaseSha: "b".repeat(40),
  }));
  vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), getGitHubReviewHistory });
  const payload = buildPayload("github");
  const github = payload.github as unknown as { pullRequests: Record<string, object> };
  const detail = github.pullRequests["github:42"];
  const stable = { path: "stable.ts", reviewFileFingerprint: "c".repeat(64) };
  const edited = { path: "edited.ts", reviewFileFingerprint: "d".repeat(64) };
  const revision = {
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    apiOrigin: "https://api.github.com",
    repositoryId: "19",
    accountId: "20",
    profileId: "default",
  };
  const thread = { id: 501, filePath: "stable.ts", status: "resolved", comments: [{ id: 501, body: "Original" }] };
  Object.assign(detail, {
    connectionId: "gh",
    githubDiffRevision: revision,
    githubCheckpointComplete: true,
    changedFiles: [stable, edited],
    threads: [thread],
  });
  const click = async (wrapper: ReturnType<typeof mountPane>, text: string) => {
    const button = wrapper.findAll("button").find((item) => item.text().startsWith(text));
    expect(button, text).toBeDefined();
    await button!.trigger("click");
    await flushPromises();
  };

  const first = mountPane("github", { payload });
  await flushPromises();
  await click(first, "Files");
  await click(first, "Mark revision reviewed locally");
  expect(first.text()).toContain("Local review checkpoint saved.");
  first.unmount();

  Object.assign(detail, {
    githubDiffRevision: { ...revision, headSha: "e".repeat(40) },
    changedFiles: [stable, { ...edited, reviewFileFingerprint: "f".repeat(64) }],
  });
  const next = mountPane("github", { payload });
  await flushPromises();
  if (!next.findComponent({ name: "GitChangeTree" }).exists()) await click(next, "Files");
  await click(next, "Changes since my review");
  expect(next.findComponent({ name: "GitChangeTree" }).props("files")).toMatchObject([{ path: "edited.ts" }]);
  expect(getGitHubReviewHistory).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      previousHeadSha: revision.headSha,
      baseSha: revision.baseSha,
      headSha: "e".repeat(40),
    }),
    expect.any(AbortSignal),
  );
  await click(next, "Show all files");
  expect(next.findComponent({ name: "GitChangeTree" }).props("files")).toHaveLength(2);
  next.unmount();

  Object.assign(detail, {
    threads: [
      {
        ...thread,
        status: "active",
        comments: [
          ...thread.comments,
          { id: 502, body: "A new reply", createdAt: new Date(Date.now() + 1_000).toISOString() },
        ],
      },
    ],
  });
  const reply = mountPane("github", { payload, includeComments: true });
  await flushPromises();
  if (!reply.findComponent({ name: "GitChangeTree" }).exists()) await click(reply, "Files");
  await click(reply, "Changes since my review");
  expect(reply.findComponent({ name: "GitChangeTree" }).props("files")).toMatchObject([
    { path: "stable.ts" },
    { path: "edited.ts" },
  ]);
  await click(reply, "Open changed threads (1)");
  expect(reply.get('article[data-thread-id="501"]').text()).toContain("Reopened since my review");
  expect(reply.get('[data-comment-id="502"]').text()).toContain("New reply");
  expect(
    reply
      .findAll("button")
      .find((button) => button.text() === "Changed since my review")
      ?.attributes("aria-pressed"),
  ).toBe("true");
  reply.unmount();

  getGitHubReviewHistory.mockResolvedValueOnce({ state: "rewritten" });
  const rewritten = mountPane("github", { payload });
  await flushPromises();
  if (!rewritten.findComponent({ name: "GitChangeTree" }).exists()) await click(rewritten, "Files");
  await click(rewritten, "Changes since my review");
  expect(rewritten.text()).toContain("The current revision does not build on the one you marked reviewed");
  expect(rewritten.findComponent({ name: "GitChangeTree" }).props("files")).toHaveLength(2);
  rewritten.unmount();
});
