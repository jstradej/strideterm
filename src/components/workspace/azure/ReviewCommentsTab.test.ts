/**
 * Regression coverage for review-code-quality-2026-07.md finding 1.3: the
 * delete-all-drafts, delete-draft, resolve-thread, reactivate-thread, and
 * delete-comment handlers were try/finally with no catch, so a rejected
 * call silently reset the busy flag with zero user-visible feedback. All
 * five now go through notifications.runWithToast.
 */
import { describe, expect, test, beforeEach, vi } from "vitest";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import type { ReviewNotificationCommentTarget } from "../../../../electron/shared/review-notification-target.js";
import type { ComponentPublicInstance } from "vue";

const reviewBridgeDeleteAllDrafts = vi.fn();
const deleteReviewBridgeDraft = vi.fn();
const azureResolveThread = vi.fn();
const setGitHubReviewThreadResolved = vi.fn();
const azureReactivateThread = vi.fn();
const gitlabThreadStatus = vi.fn();
const deleteReviewBridgeComment = vi.fn();
const saveReviewBridgeDraft = vi.fn();
const queueReviewBridgeDraft = vi.fn();
const openDialog = vi.fn();
const closeDialog = vi.fn();
const createReviewBridgeDraftComment = vi.fn();
const getApi = vi.fn();

vi.mock("../../../stores/app.js", () => ({
  useAppStore: () => ({
    reviewBridgeDeleteAllDrafts,
    deleteReviewBridgeDraft,
    azureResolveThread,
    setGitHubReviewThreadResolved,
    azureReactivateThread,
    gitlabThreadStatus,
    deleteReviewBridgeComment,
    saveReviewBridgeDraft,
    queueReviewBridgeDraft,
    openDialog,
    closeDialog,
    createReviewBridgeDraftComment,
    getApi,
  }),
}));
vi.mock("../../../stores/git-ui.js", () => ({
  useGitUiStore: () => ({
    reviewSetCommentFilter: vi.fn(),
    reviewSetCommentSort: vi.fn(),
    reviewSetCommentSearch: vi.fn(),
  }),
}));

import ReviewCommentsTab from "./ReviewCommentsTab.vue";
import { useNotificationStore } from "../../../stores/notifications.js";
import { azureThreadStatusSchema } from "../../../../electron/backend/ipc-schemas.js";

type ReviewCommentsTabWrapper = VueWrapper<
  unknown,
  ComponentPublicInstance<{
    filteredThreads: Array<Record<string, unknown>>;
    focusRequest: { requestId: string; ts: number; expiresAt: number; target: ReviewNotificationCommentTarget } | null;
  }>
>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function baseProps(overrides: Record<string, any> = {}) {
  return {
    prKey: "pr-1",
    workspaceId: "ws-1",
    provider: "azure-devops",
    focusRequest: null,
    filteredThreads: [],
    filteredDraftComments: [],
    draftsByThread: () => [],
    draftsByComment: () => [],
    threadIndex: () => null,
    threadToCommentKey: new Map(),
    threadFixStatus: new Map(),
    filter: "all",
    sort: "date",
    sortDir: "desc",
    searchTerm: "",
    isFiltered: false,
    allDrafts: [],
    hasClearable: true,
    sortOptions: [{ id: "date", label: "Date" }],
    totalCommentCount: 0,
    ...overrides,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  setActivePinia(createPinia());
  // The notification store persists its threads; each no-tab error has its own thread, so a previous test's
  // failure would otherwise still be listed here.
  localStorage.clear();
  reviewBridgeDeleteAllDrafts.mockClear();
  deleteReviewBridgeDraft.mockClear();
  azureResolveThread.mockClear();
  setGitHubReviewThreadResolved.mockReset();
  azureReactivateThread.mockClear();
  gitlabThreadStatus.mockReset();
  deleteReviewBridgeComment.mockClear();
  saveReviewBridgeDraft.mockReset();
  queueReviewBridgeDraft.mockReset();
  openDialog.mockReset();
  closeDialog.mockReset();
  createReviewBridgeDraftComment.mockReset();
  getApi.mockReset();
});

describe("ReviewCommentsTab — notification comment focus", () => {
  test("waits for lazy comment data before giving up on the target", async () => {
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        focusRequest: {
          requestId: "focus-lazy-1",
          ts: 100,
          expiresAt: Date.now() + 45_000,
          target: { kind: "azure-thread-comment", threadId: "8", commentId: "12" },
        },
      }),
    }) as unknown as ReviewCommentsTabWrapper;
    await flushPromises();
    expect(wrapper.find('[role="status"]').exists()).toBe(false);

    await wrapper.setProps({ filteredThreads: [{ id: 8, comments: [{ id: 12, content: "Arrived later" }] }] });
    await flushPromises();

    expect(wrapper.get('[data-comment-id="12"]').classes()).toContain("review-comment--notification-focus");
    expect(wrapper.emitted("focus-consumed")).toEqual([["focus-lazy-1"]]);
    wrapper.unmount();
  });

  test.each(["github", "gitea"] as const)(
    "selects a %s review comment despite a colliding issue comment id",
    async (provider) => {
      const wrapper = mount(ReviewCommentsTab, {
        props: baseProps({
          provider,
          filteredThreads: [
            {
              id: 42,
              commentKind: `${provider}-issue-comment`,
              comments: [{ id: 42, content: "Issue comment" }],
            },
            {
              id: 42,
              commentKind: `${provider}-review-comment`,
              comments: [{ id: 42, content: "Review comment" }],
            },
          ],
          focusRequest: {
            requestId: "focus-review-1",
            ts: 101,
            expiresAt: Date.now() + 45_000,
            target:
              provider === "github"
                ? { kind: "github-review-comment", commentId: "42", threadId: "41" }
                : { kind: "gitea-review-comment", commentId: "42" },
          },
        }),
      });
      await flushPromises();

      const comments = wrapper.findAll('[data-comment-id="42"]');
      expect(comments).toHaveLength(2);
      expect(comments[0].attributes("data-comment-kind")).toBe(`${provider}-issue-comment`);
      expect(comments[1].classes()).toContain("review-comment--notification-focus");
      expect(wrapper.emitted("focus-consumed")).toEqual([["focus-review-1"]]);
      wrapper.unmount();
    },
  );

  test("reports when a loaded PR no longer contains the notified comment", async () => {
    vi.useFakeTimers();
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        focusRequest: {
          requestId: "focus-stale-1",
          ts: 102,
          expiresAt: Date.now() + 45_000,
          target: { kind: "azure-thread-comment", threadId: "8", commentId: "99" },
        },
      }),
    });
    await flushPromises();
    await vi.advanceTimersByTimeAsync(45_000);
    await flushPromises();

    expect(wrapper.get('[role="status"]').text()).toContain("could not be found");
    expect(wrapper.emitted("focus-consumed")).toEqual([["focus-stale-1"]]);
    wrapper.unmount();
    vi.useRealTimers();
  });
});

// Regression: Resolve / Reactivate sent String(threadId), and the main
// process's azureThreadStatusSchema (threadId: z.number()) refused it before
// any request to Azure DevOps. The fixtures above used `id: "t1"`, which Azure
// never returns, so the string went unnoticed; hold the payload to the schema.
describe("ReviewCommentsTab — thread status payload matches the IPC contract", () => {
  test.each([
    ["Resolve", "active", azureResolveThread, "fixed"],
    ["Reactivate", "closed", azureReactivateThread, "active"],
  ] as const)("%s sends a numeric threadId azureThreadStatusSchema accepts", async (label, status, action, target) => {
    action.mockResolvedValueOnce(undefined);
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({ filteredThreads: [{ id: 42, status, comments: [] }] }),
    });
    await wrapper
      .findAll("button")
      .find((b) => b.text() === label)!
      .trigger("click");
    await flushPromises();

    const [prKey, threadId] = action.mock.calls[0];
    expect(threadId).toBe(42);
    expect(azureThreadStatusSchema.safeParse({ prKey, threadId, status: target }).success).toBe(true);
  });
});

describe("ReviewCommentsTab — GitHub resolve", () => {
  test("GitHub threads resolve through GitHub's own action, never the Azure or GitLab ones, and show no GitLab marker", async () => {
    setGitHubReviewThreadResolved.mockResolvedValue(undefined);
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        provider: "github",
        filteredThreads: [{ id: 7, status: "active", viewerCanResolve: true, comments: [] }],
      }),
    });
    await wrapper
      .findAll("button")
      .find((b) => b.text() === "Resolve thread")!
      .trigger("click");
    await flushPromises();
    expect(setGitHubReviewThreadResolved).toHaveBeenCalledWith("pr-1", 7, true);
    expect(azureResolveThread).not.toHaveBeenCalled();
    expect(azureReactivateThread).not.toHaveBeenCalled();
    expect(gitlabThreadStatus).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="gitlab-immediate-note"]').exists()).toBe(false);
  });
});

// Regression: New comment and Reply fired the create without awaiting it and
// closed the dialog straight away, so a refused draft vanished with the text
// the user had typed and no message.
describe("ReviewCommentsTab — new comment / reply dialogs wait for the draft", () => {
  async function openDialogFrom(label: string, threads: unknown[] = []) {
    const wrapper = mount(ReviewCommentsTab, { props: baseProps({ filteredThreads: threads }) });
    await wrapper
      .findAll("button")
      .find((b) => b.text() === label)!
      .trigger("click");
    return openDialog.mock.calls.at(-1)?.[1] as { onSubmit: (body: string) => Promise<void> };
  }

  test("New comment: a refused draft keeps the dialog open and shows a toast", async () => {
    createReviewBridgeDraftComment.mockRejectedValueOnce(new Error("body: Too small"));
    const dialog = await openDialogFrom("New comment");
    await dialog.onSubmit("text");

    expect(closeDialog).not.toHaveBeenCalled();
    expect(useNotificationStore().sessions[0]?.events[0]?.title).toBe("Create draft failed");
  });

  test("New comment: closes only after the draft was created", async () => {
    createReviewBridgeDraftComment.mockResolvedValueOnce(undefined);
    const dialog = await openDialogFrom("New comment");
    await dialog.onSubmit("text");

    expect(createReviewBridgeDraftComment).toHaveBeenCalledWith({
      prKey: "pr-1",
      body: "text",
      authorAgent: "human",
      autoQueue: true,
    });
    expect(closeDialog).toHaveBeenCalledOnce();
  });

  test("quotes a GitHub conversation comment in a separate unqueued draft", async () => {
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        provider: "github",
        filteredThreads: [
          {
            id: 42,
            commentKind: "github-issue-comment",
            comments: [{ id: 42, content: "First line\nSecond line" }],
          },
        ],
      }),
    });
    const buttons = wrapper.findAll("button");
    expect(buttons.some((button) => ["Resolve", "Reactivate"].includes(button.text()))).toBe(false);
    await buttons.find((button) => button.text() === "Quote in new comment")!.trigger("click");
    const dialog = openDialog.mock.calls.at(-1)?.[1] as {
      value: string;
      onSubmit: (body: string) => Promise<void>;
    };
    expect(dialog.value).toBe("> First line\n> Second line\n\n");
    createReviewBridgeDraftComment.mockResolvedValueOnce(undefined);
    await dialog.onSubmit(`${dialog.value}My response.`);
    expect(createReviewBridgeDraftComment).toHaveBeenCalledWith({
      prKey: "pr-1",
      body: "> First line\n> Second line\n\nMy response.",
      authorAgent: "human",
      autoQueue: false,
    });
    expect(closeDialog).toHaveBeenCalledOnce();
  });

  test("queues a GitHub local draft by its exact ID", async () => {
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        provider: "github",
        filteredDraftComments: [{ commentKey: "local-comment" }],
        draftsByComment: () => [{ draftId: "local-draft", status: "draft", body: "My response." }],
      }),
    });
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Queue for publishing")!
      .trigger("click");
    expect(queueReviewBridgeDraft).toHaveBeenCalledWith("pr-1", "local-draft");
  });

  test("Reply: a refused draft keeps the dialog open, success closes it", async () => {
    const threads = [{ id: 42, status: "active", comments: [] }];
    createReviewBridgeDraftComment.mockRejectedValueOnce(new Error("locked"));
    const dialog = await openDialogFrom("Reply", threads);
    await dialog.onSubmit("reply");
    expect(closeDialog).not.toHaveBeenCalled();

    createReviewBridgeDraftComment.mockResolvedValueOnce(undefined);
    await dialog.onSubmit("reply");
    expect(createReviewBridgeDraftComment).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: 42 }));
    expect(closeDialog).toHaveBeenCalledOnce();
  });
});

describe("ReviewCommentsTab — draft/thread/comment mutations surface failures instead of silently succeeding", () => {
  test("editing a draft queues by commentKey and closes only after both save and queue succeed", async () => {
    saveReviewBridgeDraft.mockResolvedValue(undefined);
    queueReviewBridgeDraft.mockResolvedValue(undefined);
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        filteredDraftComments: [{ commentKey: "local-1", displayIndex: 1, status: "draft" }],
        draftsByComment: () => [{ draftId: "draft-1", status: "draft", body: "before" }],
      }),
    });

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Edit")!
      .trigger("click");
    const dialogOptions = openDialog.mock.calls.at(-1)?.[1] as { onSubmit: (body: string) => Promise<void> };
    await dialogOptions.onSubmit("after");

    expect(saveReviewBridgeDraft).toHaveBeenCalledWith({
      prKey: "pr-1",
      commentKey: "local-1",
      body: "after",
      authorAgent: "human",
    });
    expect(queueReviewBridgeDraft).toHaveBeenCalledWith("pr-1", undefined, "local-1");
    expect(closeDialog).toHaveBeenCalledOnce();
  });

  test("keeps the editor open and reports queue failure after a successful save", async () => {
    saveReviewBridgeDraft.mockResolvedValue(undefined);
    queueReviewBridgeDraft.mockRejectedValueOnce(new Error("IPC queue validation failed"));
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        filteredDraftComments: [{ commentKey: "local-1", displayIndex: 1, status: "draft" }],
        draftsByComment: () => [{ draftId: "draft-1", status: "draft", body: "before" }],
      }),
    });

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Edit")!
      .trigger("click");
    const dialogOptions = openDialog.mock.calls.at(-1)?.[1] as { onSubmit: (body: string) => Promise<void> };
    await dialogOptions.onSubmit("after");

    expect(queueReviewBridgeDraft).toHaveBeenCalledWith("pr-1", undefined, "local-1");
    expect(closeDialog).not.toHaveBeenCalled();
    expect(useNotificationStore().sessions[0]?.events[0]?.title).toBe("Save draft failed");
  });

  test("handleDeleteAllDrafts: rejection is caught and surfaced as a toast, busy resets", async () => {
    reviewBridgeDeleteAllDrafts.mockRejectedValueOnce(new Error("locked"));
    const wrapper = mount(ReviewCommentsTab, { props: baseProps() });
    const deleteAllBtn = wrapper.findAll("button").find((b) => b.text().includes("Delete all drafts"))!;
    await deleteAllBtn.trigger("click");
    await flushPromises();

    expect(reviewBridgeDeleteAllDrafts).toHaveBeenCalledWith("pr-1");
    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Delete all drafts failed");
    expect(deleteAllBtn.attributes("disabled")).toBeUndefined();
  });

  test("handleDeleteDraft: rejection is caught and surfaced as a toast, busy resets", async () => {
    deleteReviewBridgeDraft.mockRejectedValueOnce(new Error("network down"));
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        filteredThreads: [{ id: "t1", status: "active", comments: [] }],
        draftsByThread: () => [{ draftId: "d1", status: "queued", body: "reply" }],
      }),
    });
    const deleteBtn = wrapper.findAll("button").find((b) => b.text() === "Delete")!;
    await deleteBtn.trigger("click");
    await flushPromises();

    expect(deleteReviewBridgeDraft).toHaveBeenCalledWith("pr-1", "d1");
    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Delete draft failed");
    expect(deleteBtn.attributes("disabled")).toBeUndefined();
  });

  test("handleResolveThread: rejection is caught and surfaced as a toast, busy resets", async () => {
    azureResolveThread.mockRejectedValueOnce(new Error("network down"));
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({ filteredThreads: [{ id: 7, status: "active", comments: [] }] }),
    });
    const resolveBtn = wrapper.findAll("button").find((b) => b.text() === "Resolve")!;
    await resolveBtn.trigger("click");
    await flushPromises();

    expect(azureResolveThread).toHaveBeenCalledWith("pr-1", 7);
    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Resolve thread failed");
    expect(resolveBtn.attributes("disabled")).toBeUndefined();
  });

  test("handleReactivateThread: rejection is caught and surfaced as a toast, busy resets", async () => {
    azureReactivateThread.mockRejectedValueOnce(new Error("network down"));
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({ filteredThreads: [{ id: 7, status: "closed", comments: [] }] }),
    });
    const reactivateBtn = wrapper.findAll("button").find((b) => b.text() === "Reactivate")!;
    await reactivateBtn.trigger("click");
    await flushPromises();

    expect(azureReactivateThread).toHaveBeenCalledWith("pr-1", 7);
    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Reactivate thread failed");
    expect(reactivateBtn.attributes("disabled")).toBeUndefined();
  });

  test("handleDeleteComment: rejection is caught and surfaced as a toast, busy resets", async () => {
    deleteReviewBridgeComment.mockRejectedValueOnce(new Error("network down"));
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        filteredDraftComments: [{ commentKey: "c1", displayIndex: 1, status: "draft" }],
      }),
    });
    const deleteBtn = wrapper.findAll("button").find((b) => b.text() === "Delete")!;
    await deleteBtn.trigger("click");
    await flushPromises();

    expect(deleteReviewBridgeComment).toHaveBeenCalledWith("pr-1", "c1");
    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Delete comment failed");
    expect(deleteBtn.attributes("disabled")).toBeUndefined();
  });
});

/**
 * formatRelativeTime() (which wraps the shared formatRelativeUntil) is
 * rendered both for the thread header's timestamp and per-comment — this
 * exercises it through the real component template, covering the recent
 * relative-time branch and this component's own 2-week "Xw ago" fallback.
 * No fake timers: mirrors azurePipelineFormat.test.ts's isoAgo(ms) helper
 * against the real Date.now() at test-run time.
 */
describe("ReviewCommentsTab — formatRelativeTime relative/fallback rendering", () => {
  function isoAgo(ms: number): string {
    return new Date(Date.now() - ms).toISOString();
  }

  test("renders the recent-branch relative text for a comment under 14 days old", async () => {
    const publishedDate = isoAgo(5 * 60_000);
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        filteredThreads: [
          {
            id: "t1",
            status: "active",
            comments: [{ id: "c1", publishedDate, author: { displayName: "Alice" }, content: "hi" }],
          },
        ],
      }),
    });
    await flushPromises();

    const dates = wrapper.findAll(".review-comment__date");
    expect(dates.length).toBeGreaterThan(0);
    for (const d of dates) expect(d.text()).toBe("5m ago");
  });

  test("renders the 'Xw ago' fallback for a comment past the 14-day threshold", async () => {
    const publishedDate = isoAgo(20 * 86_400_000);
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        filteredThreads: [
          {
            id: "t1",
            status: "active",
            comments: [{ id: "c1", publishedDate, author: { displayName: "Alice" }, content: "hi" }],
          },
        ],
      }),
    });
    await flushPromises();

    const dates = wrapper.findAll(".review-comment__date");
    expect(dates.length).toBeGreaterThan(0);
    for (const d of dates) expect(d.text()).toBe("2w ago");
  });
});

describe("ReviewCommentsTab — comment location navigation", () => {
  test("emits the file, line, and side when its location link is activated", async () => {
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        filteredThreads: [
          {
            id: "t-location",
            status: "active",
            filePath: "src/example.ts",
            lineStart: 24,
            lineSide: "old",
            comments: [],
          },
        ],
      }),
    });

    await wrapper.get(".review-comment-file--link").trigger("click");

    expect(wrapper.emitted("open-location")?.[0]).toEqual([
      { filePath: "src/example.ts", line: 24, side: "old", stale: false, annotationId: "thread:t-location" },
    ]);
  });

  test("shows and opens the stored location for a queued standalone draft comment", async () => {
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        filteredDraftComments: [
          {
            commentKey: "local-location",
            displayIndex: 9,
            status: "ready-to-sync",
            payload: { filePath: "src/components/example.ts", lineNumber: 37 },
          },
        ],
        draftsByComment: () => [
          {
            draftId: "draft-location",
            status: "ready-to-sync",
            body: "Check this changed line",
            authorAgent: "claude",
          },
        ],
      }),
    });

    const locationLink = wrapper.get(".review-comment-file--link");
    expect(locationLink.text()).toBe("src/components/example.ts:37");
    await locationLink.trigger("click");

    expect(wrapper.emitted("open-location")?.[0]).toEqual([
      {
        filePath: "src/components/example.ts",
        line: 37,
        side: "new",
        stale: false,
        annotationId: "draft:local-location",
      },
    ]);
  });

  test("a draft whose anchor a history rewrite moved is marked out of date, never moved to another line", async () => {
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        filteredDraftComments: [
          {
            commentKey: "stale-draft",
            displayIndex: 4,
            status: "ready-to-sync",
            payload: {
              filePath: "src/gone.ts",
              lineNumber: 40,
              anchorStale: true,
              anchorStaleReason:
                "src/gone.ts:40 no longer points at the same code after the history rewrite (the line is gone or now holds different code). Delete this comment and add it again on the current code.",
            },
          },
        ],
      }),
    });

    const note = wrapper.get("[data-testid='stale-anchor']");
    expect(note.text()).toContain("Anchor out of date");
    expect(note.attributes("title")).toContain("no longer points at the same code after the history rewrite");
    // The stored location is still the one the user wrote.
    const link = wrapper.get(".review-comment-file--link");
    expect(link.text()).toBe("src/gone.ts:40");
    await link.trigger("click");
    expect(wrapper.emitted("open-location")?.[0]).toEqual([
      { filePath: "src/gone.ts", line: 40, side: "new", stale: true, annotationId: "draft:stale-draft" },
    ]);
  });

  test("a draft with a good anchor shows no stale note", () => {
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        filteredDraftComments: [
          { commentKey: "ok", displayIndex: 5, payload: { filePath: "src/a.ts", lineNumber: 1 } },
        ],
      }),
    });
    expect(wrapper.find("[data-testid='stale-anchor']").exists()).toBe(false);
  });

  test("labels a standalone draft with no stored file path as a PR-level comment", () => {
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({ filteredDraftComments: [{ commentKey: "general", displayIndex: 3, payload: {} }] }),
    });

    expect(wrapper.text()).toContain("PR-level comment · no file location");
  });
});

describe("ReviewCommentsTab — GitLab threads", () => {
  const glThread = (over: Record<string, unknown> = {}) => ({
    id: "abc123",
    commentKind: "gitlab-discussion",
    status: "active",
    resolvable: true,
    filePath: "src/a.ts",
    lineStart: 10,
    comments: [{ id: 1, content: "Please fix" }],
    ...over,
  });

  test("Resolve and Unresolve call gitlabThreadStatus with the discussion id, never the Azure actions", async () => {
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        provider: "gitlab",
        filteredThreads: [glThread(), glThread({ id: "def456", status: "resolved" })],
      }),
    });
    const resolve = wrapper.findAll("button").find((b) => b.text() === "Resolve")!;
    expect(resolve.attributes("title")).toContain("on GitLab immediately");
    await resolve.trigger("click");
    await flushPromises();
    expect(gitlabThreadStatus).toHaveBeenCalledWith("pr-1", "abc123", true);
    const unresolve = wrapper.findAll("button").find((b) => b.text() === "Unresolve")!;
    await unresolve.trigger("click");
    await flushPromises();
    expect(gitlabThreadStatus).toHaveBeenCalledWith("pr-1", "def456", false);
    expect(azureResolveThread).not.toHaveBeenCalled();
    expect(azureReactivateThread).not.toHaveBeenCalled();
  });

  test("the immediate-effect marker is visible text, not only a tooltip", () => {
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({ provider: "gitlab", filteredThreads: [glThread()] }),
    });
    expect(wrapper.get('[data-testid="gitlab-immediate-note"]').text()).toBe("changes GitLab immediately");
  });

  test("a draft without a file location says merge-request-level, not PR-level", () => {
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        provider: "gitlab",
        filteredDraftComments: [{ commentKey: "c1", displayIndex: 1, status: "draft", payload: {} }],
      }),
    });
    expect(wrapper.text()).toContain("MR-level comment");
    expect(wrapper.text()).not.toContain("PR-level");
  });

  test("a non-resolvable thread (overview note) has no Resolve button", () => {
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        provider: "gitlab",
        filteredThreads: [glThread({ resolvable: false, commentKind: "gitlab-overview", filePath: undefined })],
      }),
    });
    expect(wrapper.findAll("button").some((b) => b.text() === "Resolve")).toBe(false);
  });

  test("a failed resolve is surfaced as a toast", async () => {
    gitlabThreadStatus.mockRejectedValueOnce(new Error("403"));
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({ provider: "gitlab", filteredThreads: [glThread()] }),
    });
    await wrapper
      .findAll("button")
      .find((b) => b.text() === "Resolve")!
      .trigger("click");
    await flushPromises();
    expect(useNotificationStore().sessions[0].events[0].title).toBe("Resolve thread failed");
  });

  test("marks an outdated thread as on an older version", () => {
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({ provider: "gitlab", filteredThreads: [glThread({ lineIsStale: true })] }),
    });
    expect(wrapper.text()).toContain("on an older version");
  });

  test("notification focus matches gitlab-discussion-note and gitlab-overview-note", async () => {
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        provider: "gitlab",
        filteredThreads: [
          glThread({ comments: [{ id: 5, content: "inline" }] }),
          glThread({
            id: "ov",
            commentKind: "gitlab-overview",
            resolvable: false,
            filePath: undefined,
            comments: [{ id: 9, content: "overview" }],
          }),
        ],
        focusRequest: {
          requestId: "focus-gl",
          ts: 1,
          expiresAt: Date.now() + 45_000,
          target: { kind: "gitlab-overview-note", noteId: "9", discussionId: "ov" },
        },
      }),
    });
    await flushPromises();
    expect(wrapper.find('[data-comment-id="5"]').attributes("data-comment-kind")).toBe("gitlab-discussion-note");
    const focused = wrapper.get('[data-comment-id="9"]');
    expect(focused.attributes("data-comment-kind")).toBe("gitlab-overview-note");
    expect(focused.classes()).toContain("review-comment--notification-focus");
    expect(wrapper.emitted("focus-consumed")).toEqual([["focus-gl"]]);
  });
});

test("shows PR timeline events separately from GitHub conversation threads", () => {
  const wrapper = mount(ReviewCommentsTab, {
    props: baseProps({
      provider: "github",
      githubActivity: {
        state: "partial",
        events: [
          {
            id: "review:8",
            kind: "reviewed",
            actor: "reviewer",
            createdAt: "2026-03-02T09:00:00Z",
            detail: "approved",
          },
          {
            id: "reference:1",
            kind: "cross-referenced",
            actor: "reporter",
            detail: "acme/api#17",
            createdAt: "2026-03-02T10:00:00Z",
            url: "https://github.com/acme/api/issues/17",
          },
        ],
      },
      filteredThreads: [{ id: 9, status: "active", comments: [{ id: 9, content: "Conversation comment" }] }],
    }),
  });
  const timeline = wrapper.get("details");
  expect(timeline.text()).toContain("Reviewed");
  expect(timeline.text()).toContain("approved");
  expect(timeline.text()).toContain("Showing available events.");
  expect(timeline.get("a").text()).toBe("acme/api#17");
  expect(timeline.get("a").attributes("href")).toBe("https://github.com/acme/api/issues/17");
  expect(wrapper.text()).toContain("Conversation comment");
  expect(timeline.text()).not.toContain("Conversation comment");
});

test("only offers GitHub thread status actions confirmed for the current viewer", async () => {
  const wrapper = mount(ReviewCommentsTab, {
    props: baseProps({
      provider: "github",
      filteredThreads: [
        { id: 8, status: "active", viewerCanResolve: true, comments: [] },
        { id: 9, status: "resolved", viewerCanUnresolve: true, comments: [] },
        { id: 10, status: "active", viewerCanResolve: false, comments: [] },
      ],
    }),
  });
  const resolveButtons = wrapper.findAll("button").filter((button) => button.text() === "Resolve thread");
  expect(resolveButtons).toHaveLength(1);
  await resolveButtons[0].trigger("click");
  await flushPromises();
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Reopen thread")!
    .trigger("click");
  await flushPromises();

  expect(setGitHubReviewThreadResolved.mock.calls).toEqual([
    ["pr-1", 8, true],
    ["pr-1", 9, false],
  ]);
  expect(azureResolveThread).not.toHaveBeenCalled();
});

test("highlights changed GitHub threads and individual new replies without matching issue comment IDs", async () => {
  const changed = {
    id: 15,
    commentKind: "github-review-comment",
    status: "active",
    filePath: "src/file.ts",
    comments: [
      { id: 15, content: "Original" },
      { id: 16, content: "New response" },
    ],
  };
  const stable = {
    id: 20,
    commentKind: "github-review-comment",
    status: "active",
    filePath: "src/stable.ts",
    comments: [{ id: 20, content: "Unchanged discussion" }],
  };
  const issue = {
    id: 15,
    commentKind: "github-issue-comment",
    status: "active",
    filePath: "",
    comments: [{ id: 16, content: "General comment" }],
  };
  const wrapper = mount(ReviewCommentsTab, {
    props: baseProps({
      provider: "github",
      filteredThreads: [changed, stable, issue],
      totalCommentCount: 3,
      checkpointThreadChanges: new Map([[15, { kind: "reopened", newReplyIds: new Set([16]) }]]),
    }),
  }) as unknown as ReviewCommentsTabWrapper;
  const marked = wrapper.get('article[data-thread-id="15"][data-thread-kind="github-review-comment"]');
  expect(marked.text()).toContain("Reopened since my review");
  expect(marked.get('[data-comment-id="16"]').text()).toContain("New reply");
  expect(marked.get('[data-comment-id="15"]').text()).not.toContain("New reply");
  const general = wrapper.get('article[data-thread-id="15"][data-thread-kind="github-issue-comment"]');
  expect(general.text()).not.toContain("since my review");
  expect(general.text()).not.toContain("New reply");

  const toggle = wrapper.findAll("button").find((button) => button.text() === "Changed since my review")!;
  await toggle.trigger("click");
  expect(toggle.attributes("aria-pressed")).toBe("true");
  expect(wrapper.findAll("article[data-thread-id]")).toHaveLength(1);
  await wrapper.setProps({
    focusRequest: {
      requestId: "unchanged-review-comment",
      ts: Date.now(),
      expiresAt: Date.now() + 45_000,
      target: { kind: "github-review-comment", threadId: "20", commentId: "20" },
    },
  });
  await flushPromises();
  expect(wrapper.findAll("article[data-thread-id]")).toHaveLength(3);
  expect(wrapper.emitted("focus-consumed")).toEqual([["unchanged-review-comment"]]);
  wrapper.unmount();
});

describe("ReviewCommentsTab — loaded GitHub pages survive a re-broadcast of the same target", () => {
  const target = () => ({
    connectionId: "gh-1",
    reference: "https://github.com/acme/api/pull/42",
    expectedHeadSha: "head",
    expectedBaseSha: "base",
    expectedActivityNodeId: "PR_node_42",
  });
  const activity = () => ({
    state: "partial" as const,
    nextPage: 2,
    events: [{ id: "review:1", kind: "reviewed", actor: "a", createdAt: "2026-03-02T09:00:00Z", detail: "first" }],
  });
  const thread = () => ({
    id: 8,
    githubThreadId: "thread-8",
    githubRepliesPartial: true,
    githubReplyTotal: 3,
    status: "active",
    comments: [{ id: 8, content: "Root comment", publishedDate: "2026-03-16T00:00:00Z" }],
  });

  async function mountLoaded() {
    const lookup = vi.fn(async (request: Record<string, unknown>) =>
      request.activityPage
        ? {
            prKey: "pr-1",
            headSha: "head",
            baseSha: "base",
            activity: {
              state: "complete",
              events: [
                { id: "review:2", kind: "reviewed", actor: "b", createdAt: "2026-03-03T09:00:00Z", detail: "second" },
              ],
            },
          }
        : {
            prKey: "pr-1",
            headSha: "head",
            baseSha: "base",
            reviewThread: {
              threadId: "thread-8",
              rootId: 8,
              replies: [{ id: 9, parentCommentId: 8, body: "Loaded reply", createdAt: "2026-03-16T01:00:00Z" }],
              nextCursor: "more",
            },
          },
    );
    getApi.mockReturnValue({ lookupGitHubPullRequest: lookup });
    const wrapper = mount(ReviewCommentsTab, {
      props: baseProps({
        provider: "github",
        githubActivity: activity(),
        githubActivityTarget: target(),
        filteredThreads: [thread()],
      }),
    });
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Load more timeline events")!
      .trigger("click");
    await flushPromises();
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Load more replies")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("second");
    expect(wrapper.text()).toContain("Loaded reply");
    return wrapper;
  }

  test("an equal-valued new target and activity keep the loaded replies and timeline pages", async () => {
    const wrapper = await mountLoaded();
    await wrapper.setProps({
      githubActivity: activity(),
      githubActivityTarget: target(),
      filteredThreads: [thread()],
    } as Parameters<typeof wrapper.setProps>[0]);
    expect(wrapper.text()).toContain("second");
    expect(wrapper.text()).toContain("Loaded reply");
  });

  test("a different target drops the loaded pages", async () => {
    const wrapper = await mountLoaded();
    await wrapper.setProps({ githubActivityTarget: { ...target(), expectedHeadSha: "new-head" } } as Parameters<
      typeof wrapper.setProps
    >[0]);
    expect(wrapper.text()).not.toContain("second");
    expect(wrapper.text()).not.toContain("Loaded reply");
  });

  test("changed activity drops the loaded timeline pages", async () => {
    const wrapper = await mountLoaded();
    await wrapper.setProps({ githubActivity: { ...activity(), state: "complete" } } as Parameters<
      typeof wrapper.setProps
    >[0]);
    expect(wrapper.text()).not.toContain("second");
    expect(wrapper.text()).toContain("Loaded reply");
  });
});

describe("ReviewCommentsTab — GitHub inline draft GitHub cannot anchor", () => {
  const comment = {
    commentKey: "calc",
    displayIndex: 2,
    remoteThreadId: null,
    status: "conflict",
    payload: { filePath: "src/calc.js", lineNumber: 1, lineSide: "new" },
  };
  const draft = { draftId: "calc-draft", commentKey: "calc", status: "failed", body: "Unchanged", updatedAt: "v1" };
  const reanchorError =
    "This inline draft is not anchored to the current pull request diff. Use Move anchor on this draft before publishing.";
  const mountDraft = (overrides: Record<string, unknown> = {}) =>
    mount(ReviewCommentsTab, {
      props: baseProps({
        provider: "github",
        filteredDraftComments: [comment],
        draftsByComment: () => [draft],
        syncQueue: [{ commentKey: "calc", status: "failed", lastError: reanchorError }],
        ...overrides,
      }),
    });
  const postButton = (wrapper: VueWrapper) =>
    wrapper.findAll("button").find((button) => button.text() === "Post as general comment");

  test("converts a failed draft to a general comment through the store", async () => {
    createReviewBridgeDraftComment.mockResolvedValueOnce(undefined);
    const wrapper = mountDraft();
    expect(wrapper.text()).toContain("failed");
    await postButton(wrapper)!.trigger("click");
    await flushPromises();
    expect(createReviewBridgeDraftComment).toHaveBeenCalledExactlyOnceWith({
      prKey: "pr-1",
      postAsGeneral: { commentKey: "calc", draftId: "calc-draft", draftUpdatedAt: "v1" },
    });
  });

  test("reports a failed conversion to the user", async () => {
    createReviewBridgeDraftComment.mockRejectedValueOnce(new Error("The selected inline draft has changed."));
    const wrapper = mountDraft();
    await postButton(wrapper)!.trigger("click");
    await flushPromises();
    expect(useNotificationStore().sessions[0]?.events[0]?.title).toBe("Post as general comment failed");
  });

  test("a publish error from an older version that still says re-anchor keeps the button", () => {
    const wrapper = mountDraft({
      syncQueue: [
        {
          commentKey: "calc",
          status: "failed",
          lastError: "Re-anchor this inline draft to the current GitHub PR diff before publishing.",
        },
      ],
    });
    expect(postButton(wrapper)).toBeDefined();
  });

  const moveButton = (wrapper: VueWrapper) =>
    wrapper.findAll("button").find((button) => button.text() === "Move anchor");

  test("Move anchor is offered for a failed or queued draft, but not while its publish is in flight", async () => {
    const failed = mountDraft();
    expect(moveButton(failed)).toBeDefined();
    await moveButton(failed)!.trigger("click");
    expect(failed.emitted("move-draft")?.[0]).toEqual(["calc", "calc-draft", "v1"]);
    const queued = mountDraft({
      draftsByComment: () => [{ ...draft, status: "ready-to-sync" }],
      syncQueue: [{ commentKey: "calc", status: "pending" }],
    });
    expect(moveButton(queued)).toBeDefined();
    const processing = mountDraft({ syncQueue: [{ commentKey: "calc", status: "processing" }] });
    expect(moveButton(processing)).toBeUndefined();
    expect(moveButton(mountDraft({ provider: "azure-devops" }))).toBeUndefined();
  });

  test("opening the location of a draft on the original side sends the original side", async () => {
    const old = { ...comment, payload: { ...comment.payload, lineSide: "old" } };
    const wrapper = mountDraft({ filteredDraftComments: [old] });
    await wrapper.get(".review-comment-file--link").trigger("click");
    expect(wrapper.emitted("open-location")?.[0]).toEqual([expect.objectContaining({ side: "old", line: 1 })]);
  });

  test("the out-of-date label points GitHub users at Move anchor and Azure users at delete and add again", () => {
    const stale = { ...comment, payload: { ...comment.payload, anchorStale: true } };
    expect(
      mountDraft({ filteredDraftComments: [stale] })
        .get("[data-testid='stale-anchor']")
        .text(),
    ).toContain("Use Move anchor");
    expect(
      mountDraft({ filteredDraftComments: [stale], provider: "azure-devops" })
        .get("[data-testid='stale-anchor']")
        .text(),
    ).toContain("Delete this comment and add it again");
  });

  test("is offered only while the draft is not being published and GitHub cannot anchor it", () => {
    for (const status of ["processing", "needs-verification"]) {
      expect(postButton(mountDraft({ syncQueue: [{ commentKey: "calc", status }] }))).toBeUndefined();
    }
    const anchored = { ...comment, payload: { ...comment.payload, githubDiffAnchor: { version: 1 } } };
    expect(
      postButton(
        mountDraft({ filteredDraftComments: [anchored], syncQueue: [{ commentKey: "calc", status: "pending" }] }),
      ),
    ).toBeUndefined();
    expect(postButton(mountDraft({ filteredDraftComments: [anchored] }))).toBeDefined();
    expect(postButton(mountDraft({ filteredDraftComments: [{ ...comment, payload: {} }] }))).toBeUndefined();
    expect(postButton(mountDraft({ provider: "azure-devops" }))).toBeUndefined();
  });
});
