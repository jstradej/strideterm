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
import AzureReviewPane from "./AzureReviewPane.vue";
import DialogOverlay from "../dialogs/DialogOverlay.vue";
import { apiKey } from "../../types/keys.js";
import ReviewPipelinesTab from "./shared/ReviewPipelinesTab.vue";
import ReviewCommentsTab from "./azure/ReviewCommentsTab.vue";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useGitUiStore } from "../../stores/git-ui.js";
import type { StatePayload } from "../../../electron/shared/types/state.js";

declare const setMatchMediaResult: (query: string, matches: boolean) => void;

function buildPayload(provider: "azure-devops" | "github" | "gitea" = "azure-devops"): StatePayload {
  const prKey = { github: "github:42", "azure-devops": "ado:1", gitea: "gitea-1:team/repo:42" }[provider];
  const connectionId = { github: "gh-1", "azure-devops": "ado-1", gitea: "gitea-1" }[provider];
  const detail = {
    pullRequest: {
      id: provider === "github" ? 42 : 1,
      number: provider === "github" ? 42 : undefined,
      title: "Sample review PR",
      isDraft: false,
      sourceRefName: provider === "github" ? "feature/x" : "refs/heads/feature/x",
      targetRefName: provider === "github" ? "main" : "refs/heads/main",
      sourceCommitId: "source-commit-sha",
      targetCommitId: "target-commit-sha",
      url: "",
      webUrl: "",
      mergeStatus: "succeeded",
    },
    project: { name: "MockProject" },
    repository: provider === "github" ? { fullName: "mock-org/repo" } : { name: "platform-api" },
    role: "reviewer",
    hasAttention: false,
    attentionReason: "",
    reviewerSummary: { reviewers: [] },
    checks: { failedCount: 0, pendingCount: 0, passedCount: 1, checks: [] },
    changedFiles: [],
    threads: [],
    issueComments: [],
  };
  return {
    appState: {
      activeWorkspaceId: "ws-review",
      activeViewId: "review:ws-review",
      activeProfileId: "default",
      workspaces: [
        {
          id: "ws-review",
          name: "Review WS",
          kind: "terminal",
          activeViewId: "review:ws-review",
          panels: [],
          profileId: "default",
          review: { provider, connectionId, prKey },
        },
      ],
      profiles: [{ id: "default", name: "Default", color: "", workspaceIds: ["ws-review"] }],
    },
    workspace: {
      workspace: {
        id: "ws-review",
        name: "Review WS",
        kind: "terminal",
        panels: [],
        profileId: "default",
        review: { provider, connectionId, prKey },
      },
      project: null,
      sessions: [],
    },
    azureDevops: provider === "azure-devops" ? { pullRequests: { [prKey]: detail } } : { pullRequests: {} },
    github: provider === "github" ? { pullRequests: { [prKey]: detail } } : { pullRequests: {} },
    gitea: provider === "gitea" ? { pullRequests: { [prKey]: detail } } : { pullRequests: {} },
    reviewBridge: { pullRequests: {}, agentPrompts: [], syncQueue: [] },
    git: { workspaces: {} },
  } as unknown as StatePayload;
}

function mountPane(
  provider: "azure-devops" | "github" | "gitea" = "azure-devops",
  options: {
    includeComments?: boolean;
    payload?: StatePayload;
    includeProviderActions?: boolean;
    includeChecks?: boolean;
  } = {},
) {
  const appStore = useAppStore();
  appStore.payload = options.payload || buildPayload(provider);
  // Stub the network-bound store actions the component fires from
  // mounted/watch hooks so they don't blow up against the null _api.
  const noop = () => Promise.resolve();
  for (const fn of [
    "refreshAzure",
    "refreshGitHub",
    "markAzurePrSeen",
    "markGitHubPrSeen",
    "markAzurePullRequestSeen",
    "refreshReviewCheckout",
    "openExternal",
  ]) {
    if (typeof (appStore as unknown as Record<string, unknown>)[fn] === "function") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (vi.spyOn(appStore as any, fn as any) as any).mockImplementation(noop);
    }
  }
  return mount(AzureReviewPane, {
    props: { workspaceId: "ws-review" },
    global: {
      stubs: {
        PaneShell: true,
        DiffViewer: true,
        GitCommitLog: true,
        MonacoDiffPanel: true,
        ReviewSummaryTab: options.includeProviderActions
          ? { template: '<div><slot name="provider-actions" /></div>' }
          : true,
        ReviewCommentsTab: options.includeComments ? false : true,
        ReviewAgentTab: true,
        ReviewPipelinesTab: !options.includeChecks,
        CustomSelect: true,
      },
      provide: {
        [apiKey]: {
          azureListRemoteBranches: () => Promise.resolve({ branches: [] }),
          githubListRemoteBranches: () => Promise.resolve({ branches: [] }),
        },
      },
    },
  });
}

describe("AzureReviewPane — persisted drafts survive view unmounts", () => {
  test("a saved PR draft is restored when Review is reopened after switching views", async () => {
    const appStore = useAppStore();
    const payload = buildPayload();
    // Model the provider-owned result returned by the persisted review bridge
    // store. The component itself is discarded as GitPane switches views.
    (payload as unknown as { reviewBridge: { pullRequests: Record<string, unknown> } }).reviewBridge.pullRequests[
      "ado:1"
    ] = {
      comments: [
        {
          commentKey: "local-draft-key",
          commentKind: "draft",
          displayIndex: 1,
          status: "draft-ready",
          payload: {},
        },
      ],
      drafts: [
        {
          draftId: "persisted-draft-id",
          commentKey: "local-draft-key",
          body: "Draft survives switching away from Review.",
          authorAgent: "human",
          status: "draft",
        },
      ],
      syncQueue: [],
    };
    appStore.payload = payload;
    const gitUi = useGitUiStore();
    gitUi.reviewSwitchTab("ws-review", "comments");

    const first = mountPane("azure-devops", { includeComments: true, payload });
    await flushPromises();
    expect(first.text()).toContain("Draft survives switching away from Review.");
    first.unmount();

    gitUi.reviewSwitchTab("ws-review", "summary");
    gitUi.reviewSwitchTab("ws-review", "comments");
    const reopened = mountPane("azure-devops", { includeComments: true, payload });
    await flushPromises();
    expect(reopened.text()).toContain("Draft survives switching away from Review.");
    expect(reopened.findAll(".review-comment--draft")).toHaveLength(1);
    reopened.unmount();
  });

  test("an unsaved comment editor stays mounted while Review changes views", async () => {
    const appStore = useAppStore();
    const payload = buildPayload();
    const reviewDetails = (payload as unknown as { azureDevops: { pullRequests: Record<string, unknown> } }).azureDevops
      .pullRequests["ado:1"] as { changedFiles: Array<Record<string, unknown>> };
    reviewDetails.changedFiles = [
      { path: "src/first.ts", changeType: "edit" },
      { path: "src/second.ts", changeType: "edit" },
    ];
    const dialog = mount(DialogOverlay, { attachTo: document.body });
    appStore.openDialog("TextAreaDialog", {
      title: "Edit review draft",
      label: "Comment",
      value: "Saved value",
      onSubmit: vi.fn(),
      onCancel: vi.fn(),
    });
    await vi.waitFor(() => expect(document.body.querySelector(".dialog--textarea textarea")).not.toBeNull(), {
      timeout: 10_000,
    });
    const textarea = document.body.querySelector("textarea");
    expect(textarea).not.toBeNull();
    textarea!.value = "Unsaved edit that should remain open.";
    textarea!.dispatchEvent(new Event("input", { bubbles: true }));
    await flushPromises();

    useGitUiStore().reviewSwitchTab("ws-review", "files");
    const pane = mountPane("azure-devops", { includeComments: true, payload });
    await flushPromises();
    await pane.get('.gct-node__row[title="Modified in pull request: src/second.ts"]').trigger("click");
    await vi.waitFor(() => expect(useGitUiStore().get("ws-review").reviewSelectedFile).toBe("src/second.ts"));
    expect(useGitUiStore().get("ws-review").reviewSelectedFile).toBe("src/second.ts");
    expect(document.body.querySelector("textarea")).toHaveProperty("value", "Unsaved edit that should remain open.");
    pane.unmount();
    await flushPromises();

    expect(document.body.querySelector("textarea")).toHaveProperty("value", "Unsaved edit that should remain open.");
    dialog.unmount();
    appStore.closeDialog();
  });
});

beforeEach(() => {
  window.localStorage.clear();
  setActivePinia(createPinia());
  // The notification store persists its threads; each no-tab error has its own thread, so a previous test's
  // failure would otherwise still be listed here.
  localStorage.clear();
});

describe("AzureReviewPane responsive chrome", () => {
  test("passes only active-profile enabled Jira routes into the shared GitHub/Azure comments renderer", async () => {
    const appStore = useAppStore();
    vi.spyOn(appStore, "getApi").mockReturnValue({
      listJiraConnections: vi.fn().mockResolvedValue([
        {
          id: "active",
          profileId: "default",
          enabled: true,
          label: "Primary",
          webUrl: "https://jira.example/jira",
          issueKeyPrefixes: ["ENG"],
        },
        {
          id: "foreign",
          profileId: "other",
          enabled: true,
          label: "Foreign",
          webUrl: "https://foreign.example",
          issueKeyPrefixes: ["ENG"],
        },
        {
          id: "disabled",
          profileId: "default",
          enabled: false,
          label: "Disabled",
          webUrl: "https://disabled.example",
          issueKeyPrefixes: ["OPS"],
        },
      ]),
    } as unknown as ReturnType<typeof appStore.getApi>);
    const wrapper = mountPane("github", { includeComments: true });
    useGitUiStore().reviewSwitchTab("ws-review", "comments");
    await flushPromises();
    expect((wrapper.findComponent(ReviewCommentsTab).props() as Record<string, unknown>).jiraRoutes).toEqual([
      { connectionId: "active", label: "Primary", webUrl: "https://jira.example/jira", issueKeyPrefixes: ["ENG"] },
    ]);
  });

  test("notification focus selects Comments and clears saved filters", async () => {
    const appStore = useAppStore();
    const wrapper = mountPane();
    const gitUiStore = useGitUiStore();
    gitUiStore.reviewSetCommentFilter("ws-review", "mine");
    gitUiStore.reviewSetCommentSearch("ws-review", "old search");

    appStore.requestReviewCommentFocus({
      provider: "azure-devops",
      connectionId: "ado-1",
      prKey: "ado:1",
      profileId: "default",
      workspaceId: "ws-review",
      target: { kind: "azure-thread-comment", threadId: "8", commentId: "12" },
    });
    await flushPromises();

    expect(gitUiStore.get("ws-review").activeReviewTab).toBe("comments");
    expect(gitUiStore.get("ws-review").commentFilter).toBe("all");
    expect(gitUiStore.get("ws-review").commentSearch).toBe("");
    appStore.clearReviewCommentFocus(appStore.reviewCommentFocus!.requestId);
    wrapper.unmount();
  });

  test("on desktop the inline review chrome renders without popover triggers", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountPane();
    await flushPromises();

    expect(wrapper.find(".review-shell__menu-trigger").exists()).toBe(false);
    expect(wrapper.find(".review-shell__tabs-trigger").exists()).toBe(false);
    // Inline subtab list is in the DOM regardless — CSS hides it on mobile.
    expect(wrapper.find(".review-subtabs").exists()).toBe(true);
    expect(wrapper.find(".git-view__toolbar").exists()).toBe(true);
  });

  test("on mobile the popover triggers render in the review shell", async () => {
    setMatchMediaResult("(max-width: 768px)", true);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", true);
    const wrapper = mountPane();
    await flushPromises();

    expect(wrapper.find(".review-shell__menu-trigger").exists()).toBe(true);
    expect(wrapper.find(".review-shell__tabs-trigger").exists()).toBe(true);
  });

  test("toggling the actions trigger flips the --menu-open modifier", async () => {
    setMatchMediaResult("(max-width: 768px)", true);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", true);
    const wrapper = mountPane();
    await flushPromises();

    await wrapper.find(".review-shell__menu-trigger").trigger("click");
    expect(wrapper.find(".review-shell--menu-open").exists()).toBe(true);
    expect(wrapper.find(".review-shell__menu-backdrop").exists()).toBe(false);
    expect(wrapper.find(".git-view__toolbar").exists()).toBe(true);
    await wrapper.find(".review-shell__menu-trigger").trigger("click");
    expect(wrapper.find(".review-shell--menu-open").exists()).toBe(false);
  });

  test("confirms and submits only the selected versioned GitHub inline drafts", async () => {
    const payload = buildPayload("github");
    const bridge = payload.reviewBridge as unknown as { pullRequests: Record<string, unknown> };
    const fixtures = [
      { id: "inline-1", body: "First inline note", anchor: { version: 1, path: "src/a.ts", line: 2, side: "new" } },
      { id: "inline-2", body: "Second inline note", anchor: { version: 1, path: "src/b.ts", line: 3, side: "old" } },
      { id: "general", body: "General note", anchor: undefined },
    ];
    bridge.pullRequests["github:42"] = {
      comments: fixtures.map(({ id, anchor }) => ({
        commentKey: id,
        commentKind: "draft",
        payload: { githubDiffAnchor: anchor },
      })),
      drafts: fixtures.map(({ id, body }) => ({
        draftId: id,
        commentKey: id,
        body,
        updatedAt: "draft-version",
        status: "ready-to-sync",
      })),
      syncQueue: fixtures.map(({ id }) => ({
        commentKey: id,
        status: "pending",
        updatedAt: "queue-version",
        payload: { draftId: id },
      })),
    };
    const appStore = useAppStore();
    const publish = vi.spyOn(appStore, "syncGitHubInlineReview").mockResolvedValue();
    vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), syncGitHubInlineReview: vi.fn() });
    const confirm = vi.spyOn(appStore, "confirmInApp").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const wrapper = mountPane("github", { payload });
    await flushPromises();

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Submit inline review")!
      .trigger("click");
    const form = wrapper.get('form[aria-label="GitHub inline review"]');
    expect(form.text()).toContain("Second inline note");
    expect(form.text()).not.toContain("General note");
    await form.get('input[value="inline-1"]').setValue(true);
    await form.trigger("submit");
    await flushPromises();
    expect(publish).not.toHaveBeenCalled();
    await form.trigger("submit");
    await flushPromises();
    expect(confirm).toHaveBeenLastCalledWith({
      title: "Submit GitHub review · Comment?",
      message: "src/a.ts:2 (modified)\nFirst inline note",
      confirmLabel: "Submit review",
    });
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      prKey: "github:42",
      event: "COMMENT",
      body: undefined,
      selection: [{ draftId: "inline-1", draftUpdatedAt: "draft-version", queueUpdatedAt: "queue-version" }],
    });
    wrapper.unmount();
  });

  test("reports a failed mobile action without a blocking backdrop", async () => {
    setMatchMediaResult("(max-width: 768px)", true);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", true);
    const wrapper = mountPane();
    await flushPromises();
    const appStore = useAppStore();
    const payload = buildPayload();
    const bridge = payload.reviewBridge as unknown as { pullRequests: Record<string, unknown> };
    bridge.pullRequests["ado:1"] = { syncQueue: [{ status: "pending" }] };
    appStore.payload = payload;
    vi.spyOn(appStore, "syncReviewBridgePullRequest").mockRejectedValue(
      new Error("C:\\repo\\feature\\long-branch-name: publish failed"),
    );

    await wrapper.find(".review-shell__menu-trigger").trigger("click");
    const publishButton = wrapper.findAll("button").find((button) => button.text().includes("Publish only"))!;
    await publishButton.trigger("click");
    await flushPromises();

    expect(wrapper.find(".review-toolbar-error__message").text()).toContain("publish failed");
    expect(wrapper.find(".review-shell__menu-backdrop").exists()).toBe(false);
  });

  test("toggling the tabs trigger flips the --tabs-menu-open modifier", async () => {
    setMatchMediaResult("(max-width: 768px)", true);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", true);
    const wrapper = mountPane();
    await flushPromises();

    await wrapper.find(".review-shell__tabs-trigger").trigger("click");
    expect(wrapper.find(".review-shell--tabs-menu-open").exists()).toBe(true);
    await wrapper.find(".review-shell__menu-backdrop").trigger("click");
    expect(wrapper.find(".review-shell--tabs-menu-open").exists()).toBe(false);
  });

  test("provider-aware: GitHub PR data also renders the same mobile chrome", async () => {
    setMatchMediaResult("(max-width: 768px)", true);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", true);
    const wrapper = mountPane("github");
    await flushPromises();

    expect(wrapper.find(".review-shell__menu-trigger").exists()).toBe(true);
    expect(wrapper.find(".review-shell__tabs-trigger").exists()).toBe(true);
  });

  test("loads GitHub action capabilities and requests approval for the selected action", async () => {
    const appStore = useAppStore();
    const prepareReviewPrAction = vi
      .fn()
      .mockResolvedValueOnce({
        snapshot: {
          supportedActions: ["enqueue_merge"],
          mergeReadiness: { state: "blocked", reason: "The target branch uses the GitHub merge queue." },
        },
      })
      .mockResolvedValueOnce({ proposed: true });
    vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), prepareReviewPrAction });
    const wrapper = mountPane("github", { includeProviderActions: true });
    await flushPromises();

    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label);
    expect(prepareReviewPrAction).not.toHaveBeenCalled();
    await button("Load merge & review options")!.trigger("click");
    await flushPromises();
    expect(prepareReviewPrAction).toHaveBeenLastCalledWith({ workspaceId: "ws-review", prKey: "github:42" });
    expect(wrapper.text()).toContain("The target branch uses the GitHub merge queue.");
    expect(button("Merge pull request")).toBeUndefined();
    await button("Add to GitHub merge queue")!.trigger("click");
    await flushPromises();
    expect(prepareReviewPrAction).toHaveBeenLastCalledWith({
      workspaceId: "ws-review",
      prKey: "github:42",
      action: "enqueue_merge",
    });
    wrapper.unmount();
  });

  test("preserves the selected merge method when refreshing GitHub actions", async () => {
    const appStore = useAppStore();
    const prepareReviewPrAction = vi.fn().mockResolvedValue({
      snapshot: {
        supportedActions: ["merge"],
        mergeReadiness: { state: "ready" },
        mergeMethods: { allowed: ["merge", "squash"], viewerDefault: "merge" },
      },
    });
    vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), prepareReviewPrAction });
    const wrapper = mountPane("github", { includeProviderActions: true });
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label)!;
    await button("Load merge & review options").trigger("click");
    await flushPromises();
    wrapper.findComponent({ name: "CustomSelect" }).vm.$emit("update:modelValue", "squash");
    await button("Refresh merge & review options").trigger("click");
    await flushPromises();
    await button("Merge pull request").trigger("click");
    await flushPromises();
    expect(prepareReviewPrAction).toHaveBeenLastCalledWith({
      workspaceId: "ws-review",
      prKey: "github:42",
      action: "merge",
      options: { mergeMethod: "squash" },
    });
    wrapper.unmount();
  });

  test.each([{ connectionScopeRevision: 2 }, { repositoryFilters: ["other/repo"] }])(
    "clears available GitHub actions and a selected diff when the review connection changes (%o)",
    async (change) => {
      const appStore = useAppStore();
      const payload = buildPayload("github");
      const account = { id: "gh-1", connectionScopeRevision: 1 };
      Object.assign(payload.github, { connections: [account] });
      let finish!: (value: unknown) => void;
      const prepareReviewPrAction = vi.fn(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), prepareReviewPrAction } as ReturnType<
        typeof appStore.getApi
      >);
      const wrapper = mountPane("github", { includeProviderActions: true, payload });
      await flushPromises();

      const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label);
      const gitUi = useGitUiStore();
      gitUi.reviewSwitchTab("ws-review", "summary");
      const reviewUi = gitUi.get("ws-review");
      Object.assign(reviewUi, { reviewSelectedFile: "src/old.ts", reviewFileDiffPreview: { path: "src/old.ts" } });
      await button("Load merge & review options")!.trigger("click");
      expect(prepareReviewPrAction).toHaveBeenCalledOnce();
      appStore.payload = {
        ...payload,
        github: Object.assign({ ...payload.github }, { connections: [{ ...account, ...change }] }),
      };
      finish({
        snapshot: { supportedActions: ["close"], mergeReadiness: { state: "blocked", reason: "Old account" } },
      });
      await flushPromises();

      expect(button("Close pull request")).toBeUndefined();
      expect(button("Load merge & review options")).toBeDefined();
      expect(reviewUi.reviewSelectedFile).toBe("");
      expect(reviewUi.reviewFileDiffPreview).toBeUndefined();
      wrapper.unmount();
    },
  );

  test("passes the selected GitHub reviewer to the proposal and waits for a login", async () => {
    const appStore = useAppStore();
    const prepareReviewPrAction = vi
      .fn()
      .mockResolvedValueOnce({
        snapshot: { supportedActions: ["request_review"], mergeReadiness: { state: "unknown" } },
      })
      .mockResolvedValueOnce({ proposed: true });
    vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), prepareReviewPrAction });
    const wrapper = mountPane("github", { includeProviderActions: true });
    await flushPromises();

    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label)!;
    await button("Load merge & review options").trigger("click");
    await flushPromises();
    expect(button("Request review").attributes("disabled")).toBeDefined();
    await wrapper.get('input[aria-label="GitHub reviewer login"]').setValue("reviewer");
    await button("Request review").trigger("click");
    await flushPromises();
    expect(prepareReviewPrAction).toHaveBeenLastCalledWith({
      workspaceId: "ws-review",
      prKey: "github:42",
      action: "request_review",
      options: { reviewerLogin: "reviewer" },
    });
    wrapper.unmount();
  });

  test("prepares a team rerequest from the existing review actions", async () => {
    const appStore = useAppStore();
    const prepareReviewPrAction = vi
      .fn()
      .mockResolvedValueOnce({
        snapshot: {
          teamReviewers: true,
          supportedActions: ["request_review", "rerequest_review"],
          mergeReadiness: { state: "unknown" },
        },
      })
      .mockResolvedValueOnce({ proposed: true });
    vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), prepareReviewPrAction });
    const wrapper = mountPane("github", { includeProviderActions: true });
    await flushPromises();

    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label)!;
    await button("Load merge & review options").trigger("click");
    await flushPromises();
    await wrapper.get('input[aria-label="GitHub reviewer login or team"]').setValue("acme/platform");
    await button("Request review again").trigger("click");
    expect(prepareReviewPrAction).toHaveBeenLastCalledWith({
      workspaceId: "ws-review",
      prKey: "github:42",
      action: "rerequest_review",
      options: { reviewerLogin: "acme/platform" },
    });
    wrapper.unmount();
  });

  test("a failing auto-refresh is swallowed and never reaches the error handler", async () => {
    // Regression: the immediate auto-refresh watch awaited refreshAzure without
    // catching. A failed poll (5xx through the tunnel, server restarting) then
    // rejected out of the watch → Vue's error handler → ErrorBoundary → the pane
    // remounted → the watch re-fired → a crash-loop that churned the visible-tab
    // set (terminal mounting/unmounting every cycle). It must be swallowed.
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);

    const appStore = useAppStore();
    appStore.payload = buildPayload("azure-devops");
    const reviewStore = appStore as unknown as {
      activeViewId: string;
      refreshAzure: () => Promise<void>;
      markAzurePrSeen: (prKey: string) => Promise<void>;
    };
    // The immediate watch only refreshes when the review view is active.
    reviewStore.activeViewId = "review:ws-review";
    const refreshSpy = vi
      .spyOn(reviewStore, "refreshAzure")
      .mockRejectedValue(new Error("Remote workspace is temporarily unavailable"));
    vi.spyOn(reviewStore, "markAzurePrSeen").mockImplementation(() => Promise.resolve());

    const handledErrors: unknown[] = [];
    const wrapper = mount(AzureReviewPane, {
      props: { workspaceId: "ws-review" },
      global: {
        // Vue routes async watcher-callback rejections here. Without the catch
        // in the watch, the refresh rejection lands in this handler.
        config: { errorHandler: (err: unknown) => handledErrors.push(err) },
        stubs: {
          PaneShell: true,
          DiffViewer: true,
          GitCommitLog: true,
          MonacoDiffPanel: true,
          ReviewSummaryTab: true,
          ReviewCommentsTab: true,
          ReviewAgentTab: true,
          ReviewPipelinesTab: true,
          CustomSelect: true,
        },
        provide: {
          [apiKey]: {
            azureListRemoteBranches: () => Promise.resolve({ branches: [] }),
            githubListRemoteBranches: () => Promise.resolve({ branches: [] }),
          },
        },
      },
    });
    await flushPromises();

    expect(refreshSpy).toHaveBeenCalled(); // the watch actually fired the refresh
    expect(handledErrors).toHaveLength(0); // ...and the rejection was swallowed
    expect(wrapper.exists()).toBe(true); // pane still mounted, no crash
  });
});

/**
 * Regression coverage for review-code-quality-2026-07.md finding 1.3: the
 * toolbar Refresh and Pipelines-tab refresh handlers were try/finally with
 * no catch, so a failed refresh silently reset the busy flag with zero
 * user-visible feedback. Both now go through notifications.runWithToast.
 */
describe("AzureReviewPane — toolbar and pipelines refresh surface failures instead of silently succeeding", () => {
  test("toolbar Refresh: rejection is caught and surfaced as a toast, busy resets", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    // mountPane() itself installs no-op spies for refreshReviewCheckout —
    // override it AFTER mounting, otherwise mountPane's noop clobbers ours.
    const wrapper = mountPane();
    await flushPromises();
    const appStore = useAppStore();
    vi.spyOn(appStore, "refreshReviewCheckout").mockRejectedValue(new Error("network down"));

    const refreshBtn = wrapper
      .findAll("button")
      .find((b) => b.attributes("title")?.includes("Fetch the latest PR data"))!;
    await refreshBtn.trigger("click");
    await flushPromises();

    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Refresh failed");
    // busy resets — button label back to "Refresh" (not "Refreshing…")
    expect(refreshBtn.text()).toContain("Refresh");
    expect(refreshBtn.text()).not.toContain("Refreshing");
  });

  test("Pipelines tab refresh: rejection is caught and surfaced as a toast, busy resets", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    // mountPane() itself installs no-op spies for refreshAzure/markAzurePrSeen —
    // override them AFTER mounting, otherwise mountPane's noop clobbers ours.
    const wrapper = mountPane();
    await flushPromises();
    const appStore = useAppStore();
    vi.spyOn(appStore, "refreshAzure").mockRejectedValue(new Error("pipeline refresh failed"));

    const pipelinesTabBtn = wrapper.findAll(".azure-tab").find((b) => b.text().startsWith("Pipelines"))!;
    await pipelinesTabBtn.trigger("click");

    const pipelinesTab = wrapper.findComponent(ReviewPipelinesTab);
    expect(pipelinesTab.exists()).toBe(true);
    await pipelinesTab.vm.$emit("refresh");
    await flushPromises();

    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Refresh checks failed");
    // busy resets — refreshing prop passed to the child goes back to false
    expect((wrapper.findComponent(ReviewPipelinesTab).props() as Record<string, unknown>).refreshing).toBe(false);
  });
});

/**
 * The Refresh button's git-mutating half (fast-forward sync onto the PR's
 * latest source commit) — see .private/plan-review-source-update.md. These
 * tests pin: the outcome banner for updated/blocked results, that a blocked
 * result never triggers a diff reload, that an "updated" result DOES reload
 * the currently selected diff, and that the metadata-only auto-refresh watch
 * never calls the checkout-mutating sync action.
 */
describe("AzureReviewPane — manual Refresh drives the full sync, not just metadata", () => {
  test("Refresh triggers the full sync for a reviewer workspace — there is no read-only gate in front of it", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const appStore = useAppStore();
    const payload = buildPayload("azure-devops");
    // review.role is already "reviewer" (see buildPayload's detail): the role
    // never decides what Refresh may do — the runtime inspects the checkout.
    appStore.payload = payload;
    const syncSpy = vi.spyOn(appStore, "refreshReviewCheckout").mockResolvedValue({
      status: "already-current",
      message: "Already up to date.",
      commitCount: 0,
      headSha: "s",
      previousHeadSha: "s",
    });
    vi.spyOn(appStore, "markAzurePrSeen").mockResolvedValue(undefined);
    const wrapper = mount(AzureReviewPane, {
      props: { workspaceId: "ws-review" },
      global: {
        stubs: {
          PaneShell: true,
          DiffViewer: true,
          GitCommitLog: true,
          MonacoDiffPanel: true,
          ReviewSummaryTab: true,
          ReviewCommentsTab: true,
          ReviewAgentTab: true,
          ReviewPipelinesTab: true,
          CustomSelect: true,
        },
        provide: {
          [apiKey]: {
            azureListRemoteBranches: () => Promise.resolve({ branches: [] }),
            githubListRemoteBranches: () => Promise.resolve({ branches: [] }),
          },
        },
      },
    });
    await flushPromises();

    const refreshBtn = wrapper
      .findAll("button")
      .find((b) => b.attributes("title")?.includes("Fetch the latest PR data"))!;
    expect(refreshBtn.attributes("disabled")).toBeUndefined();
    await refreshBtn.trigger("click");
    await flushPromises();

    expect(syncSpy).toHaveBeenCalledWith("ws-review");
  });

  test("an 'updated' sync result renders a success outcome banner", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountPane();
    await flushPromises();
    const appStore = useAppStore();
    vi.spyOn(appStore, "refreshReviewCheckout").mockResolvedValue({
      status: "updated",
      message: "Updated 2 commits from origin/feature/x.",
      commitCount: 2,
      headSha: "new-sha",
      previousHeadSha: "old-sha",
    });

    const refreshBtn = wrapper
      .findAll("button")
      .find((b) => b.attributes("title")?.includes("Fetch the latest PR data"))!;
    await refreshBtn.trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("Updated 2 commits from origin/feature/x.");
  });

  test("a baseline persistence warning on the refresh result is shown beside its outcome", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountPane();
    await flushPromises();
    const appStore = useAppStore();
    vi.spyOn(appStore, "refreshReviewCheckout").mockResolvedValue({
      status: "updated",
      message: "Updated 1 commit from origin/feature/x.",
      baselineWarning: "The review baseline could not be saved.",
    });

    const refreshBtn = wrapper
      .findAll("button")
      .find((b) => b.attributes("title")?.includes("Fetch the latest PR data"))!;
    await refreshBtn.trigger("click");
    await flushPromises();

    expect(wrapper.get("[data-testid='baseline-warning']").text()).toBe("The review baseline could not be saved.");
  });

  test("Push & publish reports follow-up warnings alongside its successful push", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountPane();
    await flushPromises();
    const appStore = useAppStore();
    vi.spyOn(appStore, "pushAndPublishReview").mockResolvedValue({
      push: { status: "pushed", message: "Pushed abc to feature/x.", baselineWarning: "Baseline not saved." },
      publish: { attempted: false, published: [], failed: [] },
      refreshWarning: "Could not refresh the pull request after pushing.",
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (wrapper.vm as any).handlePushAndPublish();
    await flushPromises();

    expect(wrapper.text()).toContain("Pushed abc to feature/x. Warning: Baseline not saved.");
    expect(wrapper.text()).toContain("Could not refresh the pull request after pushing.");
  });

  test("after a rewrite (ahead AND behind) the button says Force push and forces the push", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountPane();
    await flushPromises();
    const appStore = useAppStore();
    const payload = buildPayload();
    (payload as unknown as { git: { workspaces: Record<string, unknown> } }).git.workspaces["ws-review"] = {
      available: true,
      branch: "pr-1-feature-x",
      aheadCount: 8,
      behindCount: 6,
    };
    appStore.payload = payload;
    await flushPromises();
    const push = vi.spyOn(appStore, "pushAndPublishReview").mockResolvedValue({
      push: { status: "pushed", message: "Force pushed abc to feature/x." },
      publish: { attempted: true, published: [], failed: [] },
    });

    const button = wrapper.findAll("button").find((b) => b.text().startsWith("Force push (8) & publish"))!;
    expect(button.attributes("title")).toContain("diverged (8 ahead, 6 behind)");
    expect(button.attributes("title")).toContain("lease");
    await button.trigger("click");
    await flushPromises();

    expect(push).toHaveBeenCalledWith("ws-review", { force: true });
    expect(wrapper.text()).toContain("Force pushed abc to feature/x.");
  });

  test("ahead only stays a plain Push & publish", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountPane();
    await flushPromises();
    const appStore = useAppStore();
    const payload = buildPayload();
    (payload as unknown as { git: { workspaces: Record<string, unknown> } }).git.workspaces["ws-review"] = {
      available: true,
      branch: "pr-1-feature-x",
      aheadCount: 2,
      behindCount: 0,
    };
    appStore.payload = payload;
    await flushPromises();
    const push = vi.spyOn(appStore, "pushAndPublishReview").mockResolvedValue({
      push: { status: "pushed", message: "Pushed abc to feature/x." },
      publish: { attempted: true, published: [], failed: [] },
    });

    const button = wrapper.findAll("button").find((b) => b.text().startsWith("Push (2) & publish"))!;
    await button.trigger("click");
    await flushPromises();

    expect(push).toHaveBeenCalledWith("ws-review", { force: false });
  });

  test("a blocked Push & publish points queued comments at Publish only", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountPane();
    await flushPromises();
    const appStore = useAppStore();
    const payload = buildPayload();
    const bridge = payload.reviewBridge as unknown as { pullRequests: Record<string, unknown> };
    bridge.pullRequests["ado:1"] = { syncQueue: [{ status: "pending" }, { status: "pending" }] };
    appStore.payload = payload;
    vi.spyOn(appStore, "pushAndPublishReview").mockResolvedValue({
      push: {
        status: "blocked",
        message: 'This checkout is on "develop", not on the pull request\'s branch.',
        guidance: "Switch back to pr-1-feature-x or feature/x, or detach the review link.",
      },
      publish: { attempted: false, published: [], failed: [] },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (wrapper.vm as any).handlePushAndPublish();
    await flushPromises();

    expect(wrapper.find(".review-toolbar-error__message").text()).toBe(
      'This checkout is on "develop", not on the pull request\'s branch. Switch back to pr-1-feature-x or feature/x, or detach the review link. No comments were published. To publish the 2 queued comments without pushing, use Publish only.',
    );
  });

  test("a blocked ('dirty') sync result renders a distinct, non-success outcome banner", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountPane();
    await flushPromises();
    const appStore = useAppStore();
    vi.spyOn(appStore, "refreshReviewCheckout").mockResolvedValue({
      status: "dirty",
      message: "Cannot update: 2 uncommitted changes in the worktree. Commit, stash, or resolve it, then try again.",
      commitCount: 0,
      headSha: "old-sha",
      previousHeadSha: "old-sha",
    });

    const refreshBtn = wrapper
      .findAll("button")
      .find((b) => b.attributes("title")?.includes("Fetch the latest PR data"))!;
    await refreshBtn.trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("Cannot update: 2 uncommitted changes");
  });

  test("the metadata-only auto-refresh watch never calls the checkout-mutating sync action", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const appStore = useAppStore();
    const syncSpy = vi.spyOn(appStore, "refreshReviewCheckout");
    appStore.payload = buildPayload("azure-devops");
    (appStore as unknown as { activeViewId: string }).activeViewId = "review:ws-review";
    vi.spyOn(appStore, "refreshAzure").mockResolvedValue(undefined);
    vi.spyOn(appStore, "markAzurePrSeen").mockResolvedValue(undefined);

    mount(AzureReviewPane, {
      props: { workspaceId: "ws-review" },
      global: {
        stubs: {
          PaneShell: true,
          DiffViewer: true,
          GitCommitLog: true,
          MonacoDiffPanel: true,
          ReviewSummaryTab: true,
          ReviewCommentsTab: true,
          ReviewAgentTab: true,
          ReviewPipelinesTab: true,
          CustomSelect: true,
        },
        provide: {
          [apiKey]: {
            azureListRemoteBranches: () => Promise.resolve({ branches: [] }),
            githubListRemoteBranches: () => Promise.resolve({ branches: [] }),
          },
        },
      },
    });
    await flushPromises();

    expect(syncSpy).not.toHaveBeenCalled();
  });

  test("clicking back and forth in a split does not run a provider sync each time", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const appStore = useAppStore();
      const payload = buildPayload("azure-devops");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (payload as any).azureDevops.pullRequests["ado:1"].hasAttention = true;
      appStore.payload = payload;
      const views = appStore as unknown as { activeViewId: string };
      views.activeViewId = "review:ws-review";
      const refresh = vi.spyOn(appStore, "refreshAzure").mockResolvedValue(undefined);
      const seen = vi.spyOn(appStore, "markAzurePrSeen").mockResolvedValue(undefined);

      mount(AzureReviewPane, {
        props: { workspaceId: "ws-review" },
        global: {
          stubs: {
            PaneShell: true,
            DiffViewer: true,
            GitCommitLog: true,
            MonacoDiffPanel: true,
            ReviewSummaryTab: true,
            ReviewCommentsTab: true,
            ReviewAgentTab: true,
            ReviewPipelinesTab: true,
            CustomSelect: true,
          },
          provide: {
            [apiKey]: {
              azureListRemoteBranches: () => Promise.resolve({ branches: [] }),
              githubListRemoteBranches: () => Promise.resolve({ branches: [] }),
            },
          },
        },
      });
      await flushPromises();
      expect(refresh).toHaveBeenCalledTimes(1);

      // Into the terminal beside it and straight back: no second sync, but a PR
      // flagged for attention is still marked seen.
      views.activeViewId = "ws-review:panel-1";
      await flushPromises();
      views.activeViewId = "review:ws-review";
      await flushPromises();
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(seen).toHaveBeenCalledTimes(2);

      now += 61_000;
      views.activeViewId = "ws-review:panel-1";
      await flushPromises();
      views.activeViewId = "review:ws-review";
      await flushPromises();
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  test("a review request that looking does not clear is not marked seen on every focus bounce", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => 1_000_000);
    try {
      const appStore = useAppStore();
      const payload = buildPayload("azure-devops");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Object.assign((payload as any).azureDevops.pullRequests["ado:1"], {
        hasAttention: true,
        attentionReason: "Your review",
        attentionReasons: [{ code: "review-requested", label: "Your review", ackOnSeen: false }],
        lastSeenActivityAt: "2026-01-02T00:00:00.000Z",
        lastRemoteActivityAt: "2026-01-01T00:00:00.000Z",
        lastOthersActivityAt: "2026-01-01T00:00:00.000Z",
      });
      appStore.payload = payload;
      const views = appStore as unknown as { activeViewId: string };
      views.activeViewId = "review:ws-review";
      vi.spyOn(appStore, "refreshAzure").mockResolvedValue(undefined);
      const seen = vi.spyOn(appStore, "markAzurePrSeen").mockResolvedValue(undefined);

      mount(AzureReviewPane, {
        props: { workspaceId: "ws-review" },
        global: {
          stubs: {
            PaneShell: true,
            DiffViewer: true,
            GitCommitLog: true,
            MonacoDiffPanel: true,
            ReviewSummaryTab: true,
            ReviewCommentsTab: true,
            ReviewAgentTab: true,
            ReviewPipelinesTab: true,
            CustomSelect: true,
          },
          provide: {
            [apiKey]: {
              azureListRemoteBranches: () => Promise.resolve({ branches: [] }),
              githubListRemoteBranches: () => Promise.resolve({ branches: [] }),
            },
          },
        },
      });
      await flushPromises();
      const afterMount = seen.mock.calls.length;

      views.activeViewId = "ws-review:panel-1";
      await flushPromises();
      views.activeViewId = "review:ws-review";
      await flushPromises();
      expect(seen).toHaveBeenCalledTimes(afterMount);
    } finally {
      clock.mockRestore();
    }
  });

  test("after an 'updated' result, the currently selected file's diff is reloaded", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const appStore = useAppStore();
    const payload = buildPayload("azure-devops");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (payload.appState!.workspaces[0] as any).cwd = "/repo";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (payload as any).azureDevops.pullRequests["ado:1"].changedFiles = [{ path: "src/foo.ts", changeType: "modified" }];
    appStore.payload = payload;
    for (const fn of ["refreshAzure", "markAzurePrSeen"]) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (vi.spyOn(appStore as any, fn as any) as any).mockResolvedValue(undefined);
    }
    const fileGitDiff = vi.fn().mockResolvedValue({ ok: true, leftContent: "old", rightContent: "new" });
    vi.spyOn(appStore, "getApi").mockReturnValue({ fileGitDiff } as unknown as ReturnType<typeof appStore.getApi>);

    const wrapper = mount(AzureReviewPane, {
      props: { workspaceId: "ws-review" },
      global: {
        stubs: {
          PaneShell: true,
          DiffViewer: true,
          GitCommitLog: true,
          ReviewSummaryTab: true,
          ReviewCommentsTab: true,
          ReviewAgentTab: true,
          ReviewPipelinesTab: true,
          CustomSelect: true,
        },
        provide: {
          [apiKey]: {
            azureListRemoteBranches: () => Promise.resolve({ branches: [] }),
            githubListRemoteBranches: () => Promise.resolve({ branches: [] }),
          },
        },
      },
    });
    await flushPromises();

    const filesTabBtn = wrapper.findAll(".azure-tab").find((b) => b.text().startsWith("Files"))!;
    await filesTabBtn.trigger("click");
    await flushPromises();
    await wrapper
      .findAll(".gct-node__row")
      .find((row) => row.text().includes("foo.ts"))!
      .trigger("click");
    await flushPromises();
    expect(fileGitDiff).toHaveBeenCalledTimes(1);

    vi.spyOn(appStore, "refreshReviewCheckout").mockResolvedValue({
      status: "updated",
      message: "Updated 1 commit from origin/feature/x.",
      commitCount: 1,
      headSha: "new-sha",
      previousHeadSha: "old-sha",
    });
    const refreshBtn = wrapper
      .findAll("button")
      .find((b) => b.attributes("title")?.includes("Fetch the latest PR data"))!;
    await refreshBtn.trigger("click");
    await flushPromises();

    expect(fileGitDiff).toHaveBeenCalledTimes(2);
  });

  test("a blocked sync result does NOT reload the currently selected diff", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const appStore = useAppStore();
    const payload = buildPayload("azure-devops");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (payload.appState!.workspaces[0] as any).cwd = "/repo";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (payload as any).azureDevops.pullRequests["ado:1"].changedFiles = [{ path: "src/foo.ts", changeType: "modified" }];
    appStore.payload = payload;
    for (const fn of ["refreshAzure", "markAzurePrSeen"]) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (vi.spyOn(appStore as any, fn as any) as any).mockResolvedValue(undefined);
    }
    const fileGitDiff = vi.fn().mockResolvedValue({ ok: true, leftContent: "old", rightContent: "new" });
    vi.spyOn(appStore, "getApi").mockReturnValue({ fileGitDiff } as unknown as ReturnType<typeof appStore.getApi>);

    const wrapper = mount(AzureReviewPane, {
      props: { workspaceId: "ws-review" },
      global: {
        stubs: {
          PaneShell: true,
          DiffViewer: true,
          GitCommitLog: true,
          ReviewSummaryTab: true,
          ReviewCommentsTab: true,
          ReviewAgentTab: true,
          ReviewPipelinesTab: true,
          CustomSelect: true,
        },
        provide: {
          [apiKey]: {
            azureListRemoteBranches: () => Promise.resolve({ branches: [] }),
            githubListRemoteBranches: () => Promise.resolve({ branches: [] }),
          },
        },
      },
    });
    await flushPromises();

    const filesTabBtn = wrapper.findAll(".azure-tab").find((b) => b.text().startsWith("Files"))!;
    await filesTabBtn.trigger("click");
    await flushPromises();
    await wrapper
      .findAll(".gct-node__row")
      .find((row) => row.text().includes("foo.ts"))!
      .trigger("click");
    await flushPromises();
    expect(fileGitDiff).toHaveBeenCalledTimes(1);

    vi.spyOn(appStore, "refreshReviewCheckout").mockResolvedValue({
      status: "ahead",
      message: "Local branch is 1 commit ahead of origin/feature/x. Nothing to fast-forward.",
      commitCount: 0,
      headSha: "old-sha",
      previousHeadSha: "old-sha",
    });
    const refreshBtn = wrapper
      .findAll("button")
      .find((b) => b.attributes("title")?.includes("Fetch the latest PR data"))!;
    await refreshBtn.trigger("click");
    await flushPromises();

    expect(fileGitDiff).toHaveBeenCalledTimes(1);
  });
});

/**
 * Category A (code-review batch, 2026-07): loadPrBranches swallowed a
 * failed azureListRemoteBranches/githubListRemoteBranches call into an
 * empty list, indistinguishable from "this repo genuinely has no remote
 * branches." It must now surface a distinct error.
 */
describe("AzureReviewPane — loadPrBranches surfaces a load failure", () => {
  function buildPrePrPayload(): StatePayload {
    return {
      appState: {
        activeWorkspaceId: "ws-review",
        activeViewId: "review:ws-review",
        activeProfileId: "default",
        workspaces: [
          {
            id: "ws-review",
            name: "Review WS",
            kind: "terminal",
            activeViewId: "review:ws-review",
            panels: [],
            review: { provider: "azure-devops" },
          },
        ],
        profiles: [{ id: "default", name: "Default", color: "", workspaceIds: ["ws-review"] }],
      },
      workspace: {
        workspace: {
          id: "ws-review",
          name: "Review WS",
          kind: "terminal",
          panels: [],
          review: { provider: "azure-devops" },
        },
        project: null,
        sessions: [],
      },
      azureDevops: { pullRequests: {} },
      github: { pullRequests: {} },
      reviewBridge: { pullRequests: {}, agentPrompts: [], syncQueue: [] },
      git: { workspaces: {} },
    } as unknown as StatePayload;
  }

  test("a rejected azureListRemoteBranches sets a visible error instead of an empty list", async () => {
    const appStore = useAppStore();
    appStore.payload = buildPrePrPayload();

    const wrapper = mount(AzureReviewPane, {
      props: { workspaceId: "ws-review" },
      global: {
        stubs: {
          PaneShell: true,
          DiffViewer: true,
          GitCommitLog: true,
          MonacoDiffPanel: true,
          ReviewSummaryTab: true,
          ReviewCommentsTab: true,
          ReviewAgentTab: true,
          ReviewPipelinesTab: true,
          CustomSelect: true,
        },
        provide: {
          [apiKey]: {
            azureListRemoteBranches: () => Promise.reject(new Error("network down")),
            githubListRemoteBranches: () => Promise.reject(new Error("network down")),
          },
        },
      },
    });
    await flushPromises();

    expect(wrapper.text()).toContain("network down");
  });
});

/**
 * Regression coverage for review-code-quality-2026-07.md §3.5: AzureReviewPane
 * used to carry its own inline copy of the Monaco diff seq-guard/error-envelope
 * logic instead of the shared useMonacoDiffLoader composable that
 * GitBranchesTab/GitChangesTab already used. This proves the shared composable
 * is wired correctly here — the right fetch is issued when a file is selected,
 * and a rejection produces the same error-envelope shape MonacoDiffPanel expects.
 */
describe("AzureReviewPane — Monaco diff loading via the shared useMonacoDiffLoader", () => {
  function buildFileDiffPayload(): StatePayload {
    const prKey = "ado:1";
    const detail = {
      pullRequest: {
        id: 1,
        title: "Sample review PR",
        isDraft: false,
        sourceRefName: "refs/heads/feature/x",
        targetRefName: "refs/heads/main",
        sourceCommitId: "source-commit-sha",
        targetCommitId: "target-commit-sha",
        url: "",
        webUrl: "",
        mergeStatus: "succeeded",
      },
      project: { name: "MockProject" },
      repository: { name: "platform-api" },
      role: "reviewer",
      hasAttention: false,
      attentionReason: "",
      reviewerSummary: { reviewers: [] },
      checks: { failedCount: 0, pendingCount: 0, passedCount: 1, checks: [] },
      changedFiles: [{ path: "src/foo.ts", changeType: "modified" }],
      threads: [],
      issueComments: [],
    };
    return {
      appState: {
        activeWorkspaceId: "ws-review",
        activeViewId: "review:ws-review",
        activeProfileId: "default",
        workspaces: [
          {
            id: "ws-review",
            name: "Review WS",
            kind: "terminal",
            cwd: "/repo",
            activeViewId: "review:ws-review",
            panels: [],
            review: { provider: "azure-devops", prKey },
          },
        ],
        profiles: [{ id: "default", name: "Default", color: "", workspaceIds: ["ws-review"] }],
      },
      workspace: {
        workspace: {
          id: "ws-review",
          name: "Review WS",
          kind: "terminal",
          cwd: "/repo",
          panels: [],
          review: { provider: "azure-devops", prKey },
        },
        project: null,
        sessions: [],
      },
      azureDevops: { pullRequests: { [prKey]: detail } },
      github: { pullRequests: {} },
      reviewBridge: { pullRequests: {}, agentPrompts: [], syncQueue: [] },
      git: { workspaces: {} },
    } as unknown as StatePayload;
  }

  function mountWithFileDiff() {
    const appStore = useAppStore();
    appStore.payload = buildFileDiffPayload();
    for (const fn of ["refreshAzure", "markAzurePrSeen", "markAzurePullRequestSeen"]) {
      if (typeof (appStore as unknown as Record<string, unknown>)[fn] === "function") {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (vi.spyOn(appStore as any, fn as any) as any).mockImplementation(() => Promise.resolve());
      }
    }
    return mount(AzureReviewPane, {
      props: { workspaceId: "ws-review" },
      global: {
        stubs: {
          PaneShell: true,
          DiffViewer: true,
          GitCommitLog: true,
          ReviewSummaryTab: true,
          ReviewCommentsTab: true,
          ReviewAgentTab: true,
          ReviewPipelinesTab: true,
          CustomSelect: true,
          // MonacoDiffPanel is intentionally NOT stubbed away here — we need to
          // read its monaco-payload prop to confirm the loader actually wired.
        },
        provide: {
          [apiKey]: {
            azureListRemoteBranches: () => Promise.resolve({ branches: [] }),
            githubListRemoteBranches: () => Promise.resolve({ branches: [] }),
          },
        },
      },
    });
  }

  test("selecting a file fetches the branch diff against origin/<target> and feeds MonacoDiffPanel", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountWithFileDiff();
    await flushPromises();

    const appStore = useAppStore();
    const fileGitDiff = vi.fn().mockResolvedValue({ ok: true, leftContent: "old", rightContent: "new" });
    vi.spyOn(appStore, "getApi").mockReturnValue({ fileGitDiff } as unknown as ReturnType<typeof appStore.getApi>);

    const filesTabBtn = wrapper.findAll(".azure-tab").find((b) => b.text().startsWith("Files"))!;
    await filesTabBtn.trigger("click");
    await flushPromises();

    const fileBtn = wrapper.findAll(".gct-node__row").find((row) => row.text().includes("foo.ts"))!;
    expect(fileBtn.exists()).toBe(true);
    await fileBtn.trigger("click");
    await flushPromises();

    expect(fileGitDiff).toHaveBeenCalledWith({
      rootPath: "/repo",
      relativePath: "src/foo.ts",
      source: "range",
      baseRef: "target-commit-sha",
      targetRef: "source-commit-sha",
    });

    // MonacoDiffPanel is auto-stubbed as a defineAsyncComponent in this test
    // environment, so assert via the (real, unstubbed) ReviewFileDiffPreview
    // wrapper's own monacoPayload prop instead of reaching across the stub.
    const preview = wrapper.findComponent({ name: "ReviewFileDiffPreview" });
    expect(preview.exists()).toBe(true);
    expect(preview.props("monacoPayload")).toEqual({ ok: true, leftContent: "old", rightContent: "new" });
  });

  test("a rejected fetch produces the shared error-envelope shape instead of throwing", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountWithFileDiff();
    await flushPromises();

    const appStore = useAppStore();
    const fileGitDiff = vi.fn().mockRejectedValue(new Error("git show failed"));
    vi.spyOn(appStore, "getApi").mockReturnValue({ fileGitDiff } as unknown as ReturnType<typeof appStore.getApi>);

    const filesTabBtn = wrapper.findAll(".azure-tab").find((b) => b.text().startsWith("Files"))!;
    await filesTabBtn.trigger("click");
    await flushPromises();

    await wrapper
      .findAll(".gct-node__row")
      .find((row) => row.text().includes("foo.ts"))!
      .trigger("click");
    await flushPromises();

    const preview = wrapper.findComponent({ name: "ReviewFileDiffPreview" });
    expect(preview.props("monacoPayload")).toEqual(
      expect.objectContaining({ ok: false, leftError: "git show failed", leftMissing: true, rightMissing: true }),
    );
  });

  test("keeps Monaco visible while its structured diff is pending instead of showing the unified fallback", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountWithFileDiff();
    await flushPromises();

    const appStore = useAppStore();
    let resolveDiff!: (value: { ok: true; leftContent: string; rightContent: string }) => void;
    const pendingDiff = new Promise<{ ok: true; leftContent: string; rightContent: string }>((resolve) => {
      resolveDiff = resolve;
    });
    const fileGitDiff = vi.fn().mockReturnValue(pendingDiff);
    vi.spyOn(appStore, "getApi").mockReturnValue({ fileGitDiff } as unknown as ReturnType<typeof appStore.getApi>);

    await wrapper
      .findAll(".azure-tab")
      .find((b) => b.text().startsWith("Files"))!
      .trigger("click");
    await flushPromises();
    await wrapper
      .findAll(".gct-node__row")
      .find((row) => row.text().includes("foo.ts"))!
      .trigger("click");
    await flushPromises();

    const preview = wrapper.findComponent({ name: "ReviewFileDiffPreview" });
    expect(preview.props("monacoLoading")).toBe(true);
    expect(wrapper.findComponent({ name: "DiffViewer" }).exists()).toBe(false);

    resolveDiff({ ok: true, leftContent: "old", rightContent: "new" });
    await flushPromises();
    expect(preview.props("monacoPayload")).toEqual({ ok: true, leftContent: "old", rightContent: "new" });
  });
});

/**
 * §3.5 ReviewFileTree is shared by two call sites in this component: the
 * Files tab (exercised above, via "Monaco diff loading") and the Conflicts
 * tab's "has conflicts" branch (AzureReviewPane.vue:357), which had zero
 * coverage — no existing test ever drove pullRequest.mergeStatus into a
 * conflict state. This closes that gap through the real component.
 */
describe("AzureReviewPane — Conflicts tab (ReviewFileTree's second call site)", () => {
  const SERVER_HEAD = "aaaaaaa1111111111111111111111111111111111";
  const LOCAL_HEAD = "bbbbbbb2222222222222222222222222222222222";

  function buildConflictsPayload(mergeStatus: string, extra: Record<string, unknown> = {}): StatePayload {
    const prKey = "ado:1";
    const detail = {
      ...extra,
      pullRequest: {
        id: 1,
        title: "Sample review PR",
        isDraft: false,
        sourceRefName: "refs/heads/feature/x",
        targetRefName: "refs/heads/main",
        sourceCommitId: SERVER_HEAD,
        url: "",
        webUrl: "",
        mergeStatus,
      },
      project: { name: "MockProject" },
      repository: { name: "platform-api" },
      role: "reviewer",
      hasAttention: false,
      attentionReason: "",
      reviewerSummary: { reviewers: [] },
      checks: { failedCount: 0, pendingCount: 0, passedCount: 1, checks: [] },
      changedFiles: [
        { path: "src/app/foo.ts", changeType: "edit" },
        { path: "src/app/nested/bar.ts", changeType: "add" },
      ],
      threads: [],
      issueComments: [],
    };
    return {
      appState: {
        activeWorkspaceId: "ws-review",
        activeViewId: "review:ws-review",
        activeProfileId: "default",
        workspaces: [
          {
            id: "ws-review",
            name: "Review WS",
            kind: "terminal",
            cwd: "/repo",
            activeViewId: "review:ws-review",
            panels: [],
            review: { provider: "azure-devops", prKey },
          },
        ],
        profiles: [{ id: "default", name: "Default", color: "", workspaceIds: ["ws-review"] }],
      },
      workspace: {
        workspace: {
          id: "ws-review",
          name: "Review WS",
          kind: "terminal",
          cwd: "/repo",
          panels: [],
          review: { provider: "azure-devops", prKey },
        },
        project: null,
        sessions: [],
      },
      azureDevops: { pullRequests: { [prKey]: detail } },
      github: { pullRequests: {} },
      reviewBridge: { pullRequests: {}, agentPrompts: [], syncQueue: [] },
      git: { workspaces: {} },
    } as unknown as StatePayload;
  }

  function mountWithMergeStatus(mergeStatus: string, extra: Record<string, unknown> = {}) {
    const appStore = useAppStore();
    appStore.payload = buildConflictsPayload(mergeStatus, extra);
    for (const fn of ["refreshAzure", "markAzurePrSeen", "markAzurePullRequestSeen"]) {
      if (typeof (appStore as unknown as Record<string, unknown>)[fn] === "function") {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (vi.spyOn(appStore as any, fn as any) as any).mockImplementation(() => Promise.resolve());
      }
    }
    return mount(AzureReviewPane, {
      props: { workspaceId: "ws-review" },
      global: {
        stubs: {
          PaneShell: true,
          DiffViewer: true,
          GitCommitLog: true,
          MonacoDiffPanel: true,
          ReviewSummaryTab: true,
          ReviewCommentsTab: true,
          ReviewAgentTab: true,
          ReviewPipelinesTab: true,
          CustomSelect: true,
        },
        provide: {
          [apiKey]: {
            azureListRemoteBranches: () => Promise.resolve({ branches: [] }),
            githubListRemoteBranches: () => Promise.resolve({ branches: [] }),
          },
        },
      },
    });
  }

  async function openConflictsTab(wrapper: ReturnType<typeof mountWithMergeStatus>) {
    const conflictsTabBtn = wrapper.findAll(".azure-tab").find((b) => b.text().startsWith("Conflicts"))!;
    const tabText = conflictsTabBtn.text();
    const tabClasses = conflictsTabBtn.classes();
    await conflictsTabBtn.trigger("click");
    await flushPromises();
    return { tabText, tabClasses };
  }

  test("mergeStatus:conflicts lists only the files Azure reports as conflicting, not the whole PR", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountWithMergeStatus("conflicts", {
      serverConflicts: [{ path: "src/app/foo.ts", type: "editEdit" }],
    });
    await flushPromises();

    const { tabText } = await openConflictsTab(wrapper);
    expect(tabText).toBe("Conflicts1");

    expect(wrapper.text()).not.toContain("No conflicts");
    expect(wrapper.text()).toContain("Conflicts in 1 file");
    expect(wrapper.text()).toContain("Conflicting files (Azure DevOps)");
    const fileButtons = wrapper.findAll(".review-tree-file");
    expect(fileButtons).toHaveLength(1);
    expect(wrapper.text()).toContain("foo.ts");
    expect(wrapper.text()).not.toContain("bar.ts");

    // Clicking one wires through onSelectFile -> gitUiStore.reviewSelectFileDiff,
    // which records the selection (after its internal `await import("./app.js")`)
    // before the (unmocked) diff fetch settles into its error-fallback shape.
    const gitUiStore = useGitUiStore();
    await fileButtons[0].trigger("click");
    await flushPromises();
    expect(gitUiStore.get("ws-review").reviewSelectedFile).toBe("src/app/foo.ts");
  });

  test("when Azure does not list them, the files this checkout conflicts in are shown", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountWithMergeStatus("conflicts", {
      serverConflicts: null,
      localMergeCheck: {
        state: "conflicts",
        paths: ["src/app/nested/bar.ts"],
        headSha: SERVER_HEAD,
        targetRef: "origin/main",
      },
    });
    await flushPromises();
    await openConflictsTab(wrapper);

    expect(wrapper.text()).toContain("Conflicting files (this checkout)");
    expect(wrapper.findAll(".review-tree-file")).toHaveLength(1);
    expect(wrapper.text()).toContain("bar.ts");
    expect(wrapper.get("[data-testid='local-merge-note']").text()).toContain("conflicts with origin/main too");
  });

  test("resolved by a local rebase that is not pushed yet: says so, and the tab stops alerting", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountWithMergeStatus("conflicts", {
      serverConflicts: [{ path: "src/app/foo.ts", type: "editEdit" }],
      localMergeCheck: { state: "clean", paths: [], headSha: LOCAL_HEAD, targetRef: "origin/main" },
    });
    await flushPromises();

    const { tabText, tabClasses } = await openConflictsTab(wrapper);
    expect(tabText).toBe("Conflicts0");
    expect(tabClasses.join(" ")).not.toContain("alert");

    expect(wrapper.text()).toContain("Resolved in this checkout — push to update the pull request");
    expect(wrapper.find(".review-conflict-banner--ok").exists()).toBe(true);
    const note = wrapper.get("[data-testid='local-merge-note']").text();
    expect(note).toContain("bbbbbbb");
    expect(note).toContain("aaaaaaa");
  });

  test("a conflict nobody can name says so instead of listing the PR's files", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountWithMergeStatus("conflicts", { serverConflicts: null });
    await flushPromises();
    await openConflictsTab(wrapper);

    expect(wrapper.text()).toContain("Conflicts detected");
    expect(wrapper.find(".review-tree-file").exists()).toBe(false);
    expect(wrapper.text()).toContain("does not say which files conflict");
  });

  test.each(["rejectedByPolicy", "renamedSourceBranch", "manualMergeRequired"])(
    "mergeStatus:%s blocks the merge and is named, without inventing conflicting files",
    async (mergeStatus) => {
      setMatchMediaResult("(max-width: 768px)", false);
      setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
      const wrapper = mountWithMergeStatus(mergeStatus);
      await flushPromises();
      await openConflictsTab(wrapper);

      expect(wrapper.find(".review-tree-file").exists()).toBe(false);
      expect(wrapper.text()).toContain(`Merge blocked: ${mergeStatus}`);
    },
  );

  test("mergeStatus:succeeded shows the no-conflicts card instead of the file tree", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountWithMergeStatus("succeeded");
    await flushPromises();

    const conflictsTabBtn = wrapper.findAll(".azure-tab").find((b) => b.text().startsWith("Conflicts"))!;
    expect(conflictsTabBtn.text()).toBe("Conflicts0"); // count is 0 (still rendered, since 0 !== null)
    await conflictsTabBtn.trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("No conflicts");
    expect(wrapper.find(".review-tree-file").exists()).toBe(false);
  });
});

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
