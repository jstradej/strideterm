/**
 * Component-level tests for InboxPane — the provider-parametrized merge of
 * the former AzureInboxPane.vue / GitHubInboxPane.vue (review §3.1 point 6).
 *
 * These run under jsdom (no dev server, no playwright) — they prove the
 * Vue conditional rendering for the popover triggers tracks `isMobile`
 * correctly, regardless of which dev server the e2e suite happens to
 * pick up. The matchMedia polyfill in test/vitest-setup.ts is overridden
 * per test via `setMatchMediaResult` so we can flip into desktop or
 * mobile mode without touching the viewport.
 */
import { describe, expect, test, beforeEach, vi, onTestFinished } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import InboxPane from "./InboxPane.vue";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import type { StatePayload } from "../../../electron/shared/types/state.js";
import {
  registerInboxPaneHooks,
  buildGitHubPayload,
  buildAzurePayload,
  mountGitHubPane,
} from "../../../test/helpers/InboxPane-harness.js";

declare const setMatchMediaResult: (query: string, matches: boolean) => void;

registerInboxPaneHooks();

type TestPrItem = {
  prKey: string;
  connectionId?: string;
  pullRequest: { id: number };
  repository: { name?: string };
  author: { id?: string; displayName: string; uniqueName?: string };
};
type MutableInboxFixture = {
  appState: { workspaces: Array<{ id: string; name: string; kind: string; panels: unknown[] }> };
  azureDevops?: { inbox: { recentlyUpdated: TestPrItem[]; needsAttention: TestPrItem[] } };
  github?: { inbox: { recentlyUpdated: TestPrItem[]; needsAttention: TestPrItem[] } };
};

describe("InboxPane (github) PR list", () => {
  beforeEach(() => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  });

  function mountRealGitHub() {
    const payload = buildGitHubPayload() as unknown as MutableInboxFixture & {
      github: { inbox: { recentlyUpdated: Array<Record<string, unknown>> } };
    };
    const first = payload.github.inbox.recentlyUpdated[0];
    first.connectionId = "gh-1";
    payload.github.inbox.recentlyUpdated.push({
      ...first,
      prKey: "github:43",
      repository: { fullName: "other-org/tools" },
      pullRequest: { id: 43, number: 43, title: "A draft", draft: true },
    });
    const appStore = useAppStore();
    appStore.payload = payload as unknown as StatePayload;
    return mount(InboxPane, {
      props: { workspaceId: "ws-github", provider: "github" },
      global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
    });
  }

  test.each([
    ["a browser session", false, true, false],
    ["a phone on an older desktop", true, false, false],
    ["a paired phone", true, true, true],
  ])("offers following a pull request to %s", async (_name, mobile, capable, offered) => {
    if (mobile) vi.stubGlobal("StridetermHost", { postMessage: vi.fn() });
    onTestFinished(() => void vi.unstubAllGlobals());
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    appStore.isRemoteTransport = true;
    appStore.payload = { ...appStore.payload!, meta: { capabilities: { mobileRepositoryActions: capable } } } as never;
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      isRemote: true,
      lookupGitHubPullRequest: vi.fn().mockResolvedValue({
        prKey: "gh-1:mock-org/strideterm:42",
        repository: "mock-org/strideterm",
        number: 42,
        title: "Sample GitHub PR",
        state: "open",
        webUrl: "https://github.com/mock-org/strideterm/pull/42",
        followed: false,
      }),
      setGitHubPullRequestFollow: vi.fn(),
    } as ReturnType<typeof appStore.getApi>);
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label)!;
    await button("Find pull request").trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue("mock-org/strideterm#42");
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    await flushPromises();
    expect(wrapper.text()).toContain("Sample GitHub PR");
    expect(Boolean(button("Follow PR"))).toBe(offered);
    wrapper.unmount();
  });

  test("closes the pull request preview when another tab is chosen", async () => {
    const wrapper = mountRealGitHub();
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text().startsWith(label))!;
    await button("Find pull request").trigger("click");
    expect(wrapper.find(".github-pr-lookup").exists()).toBe(true);
    await button("Issues").trigger("click");
    await flushPromises();
    expect(wrapper.find(".github-pr-lookup").exists()).toBe(false);
  });

  test("keeps the newest closure when GitHub history pages overlap", async () => {
    const appStore = useAppStore();
    const item = {
      repository: "acme/web",
      number: 42,
      webUrl: "https://github.com/acme/web/pull/42",
      title: "Current closure",
      closedAt: "2026-03-16T10:00:00Z",
      merged: true,
    };
    const listGitHubClosedPullRequests = vi
      .fn()
      .mockResolvedValueOnce({ items: [item], partial: false, nextPage: 2 })
      .mockResolvedValueOnce({
        items: [{ ...item, title: "Older closure", closedAt: "2026-03-15T10:00:00Z", merged: false }],
        partial: false,
      });
    vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), listGitHubClosedPullRequests });
    const wrapper = mountRealGitHub();
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label)!;
    await button("Recently closed").trigger("click");
    const history = wrapper.get('section[aria-label="Recently closed pull requests"]');
    await history.get("form").trigger("submit");
    await flushPromises();
    await button("Load more closed PRs").trigger("click");
    await flushPromises();
    expect(history.findAll("article")).toHaveLength(1);
    expect(history.get("article").text()).toContain("Current closure");
    expect(history.text()).toContain("Showing partial results.");
    wrapper.unmount();
  });

  test("uses the verified GitHub pull request when copying and opening lookup results", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const url = "https://github.com/mock-org/strideterm/pull/42";
    const lookupGitHubPullRequest = vi.fn().mockResolvedValue({
      prKey: "github:42",
      repository: "mock-org/strideterm",
      number: 42,
      title: "Sample GitHub PR",
      state: "open",
      webUrl: url,
      pullRequestNodeId: "pr-node",
      pullRequestRestId: 701,
    });
    const openReview = vi.spyOn(appStore, "openGitHubPullRequest").mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), lookupGitHubPullRequest } as ReturnType<
      typeof appStore.getApi
    >);
    try {
      await wrapper
        .findAll("button")
        .find((button) => button.text() === "Find pull request")!
        .trigger("click");
      await wrapper.get('input[aria-label="Pull request reference"]').setValue("mock-org/strideterm#42");
      await wrapper.get(".github-pr-lookup__form").trigger("submit");
      await flushPromises();

      await wrapper
        .findAll("button")
        .find((button) => button.text() === "Copy PR link")!
        .trigger("click");
      await flushPromises();
      expect(writeText).toHaveBeenCalledExactlyOnceWith(url);
      expect(wrapper.get('[role="status"]').text()).toBe("Link copied");
      await wrapper
        .findAll("button")
        .find((button) => button.text() === "Review in worktree")!
        .trigger("click");
      expect(openReview).toHaveBeenCalledExactlyOnceWith("github:42", "", {
        forceReview: true,
        expectedNodeId: "pr-node",
        expectedRestId: 701,
      });
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
      wrapper.unmount();
    }
  });

  test("follows and unfollows the verified GitHub pull request from its preview", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const url = "https://github.com/mock-org/strideterm/pull/42";
    const lookupGitHubPullRequest = vi.fn().mockResolvedValue({
      prKey: "gh-1:mock-org/strideterm:42",
      repository: "mock-org/strideterm",
      number: 42,
      title: "Sample GitHub PR",
      state: "open",
      webUrl: url,
      followed: false,
    });
    const setGitHubPullRequestFollow = vi
      .fn()
      .mockResolvedValueOnce({ followed: true })
      .mockResolvedValueOnce({ followed: false });
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      lookupGitHubPullRequest,
      setGitHubPullRequestFollow,
    } as ReturnType<typeof appStore.getApi>);
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label)!;
    await button("Find pull request").trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue("mock-org/strideterm#42");
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    await flushPromises();
    await button("Follow PR").trigger("click");
    await flushPromises();
    expect(button("Unfollow PR").attributes("aria-pressed")).toBe("true");
    await button("Unfollow PR").trigger("click");
    await flushPromises();
    expect(button("Follow PR").attributes("aria-pressed")).toBe("false");
    expect(setGitHubPullRequestFollow.mock.calls).toEqual([
      [{ connectionId: "gh-1", reference: url, follow: true }],
      [{ connectionId: "gh-1", reference: url, follow: false }],
    ]);
    wrapper.unmount();
  });

  test("shows the ordered GitHub stack and opens a verified layer in the same account", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const url = "https://github.com/mock-org/strideterm/pull/42";
    const nextUrl = "https://github.com/mock-org/strideterm/pull/43";
    const result = {
      prKey: "gh-1:mock-org/strideterm:42",
      repository: "mock-org/strideterm",
      number: 42,
      title: "Current PR",
      state: "open",
      webUrl: url,
      headSha: "a".repeat(40),
      baseSha: "c".repeat(40),
      sourceBranch: "feature",
      targetBranch: "main",
      pullRequestNodeId: "original-node",
      pullRequestRestId: 700,
      stack: {
        status: "member",
        number: 9,
        trunk: "main",
        mergeScope: { stackId: 50, target: 42, layers: [{ number: 42, headSha: "a".repeat(40), draft: false }] },
        layers: [
          { number: 42, title: "Current PR", webUrl: url, state: "open" },
          { number: 43, title: "Next PR", webUrl: nextUrl, state: "draft", nodeId: "next-node", restId: 702 },
        ],
      },
    };
    const changed = {
      ...result,
      headSha: "b".repeat(40),
      stack: {
        ...result.stack,
        mergeScope: { ...result.stack.mergeScope, layers: [{ number: 42, headSha: "b".repeat(40), draft: false }] },
      },
    };
    const rebasedLayer = {
      ...changed,
      stack: {
        ...changed.stack,
        mergeScope: {
          ...changed.stack.mergeScope,
          layers: changed.stack.mergeScope.layers.map((layer) => ({
            ...layer,
            baseSha: "d".repeat(40),
            sourceBranch: "feature",
            targetBranch: "main",
          })),
        },
      },
    };
    const retargeted = { ...rebasedLayer, targetBranch: "release" };
    const replacedLayer = {
      ...retargeted,
      stack: {
        ...retargeted.stack,
        mergeScope: {
          ...retargeted.stack.mergeScope,
          layers: retargeted.stack.mergeScope.layers.map((layer) => ({ ...layer, restId: 701 })),
        },
      },
    };
    const replaced = { ...retargeted, pullRequestRestId: 701 };
    const lookupGitHubPullRequest = vi
      .fn()
      .mockResolvedValueOnce(result)
      .mockResolvedValueOnce(changed)
      .mockResolvedValueOnce(rebasedLayer)
      .mockResolvedValueOnce(retargeted)
      .mockResolvedValueOnce(replacedLayer)
      .mockResolvedValueOnce({ ...replaced, mergeQueue: "enqueued" })
      .mockResolvedValueOnce(replacedLayer)
      .mockResolvedValueOnce(replacedLayer)
      .mockResolvedValueOnce({
        ...retargeted,
        mergeRequest: {
          request: { status: "pending", action: "direct_merge", expectedHeadSha: retargeted.headSha },
          pullRequestState: "open",
          queue: "not-enqueued",
        },
      })
      .mockResolvedValueOnce({
        ...retargeted,
        sourceBranch: "replacement",
        mergeRequest: { request: { status: "unavailable" }, pullRequestState: "open", queue: "not-enqueued" },
      })
      .mockResolvedValueOnce({ ...retargeted, mergeQueue: "enqueued" })
      .mockResolvedValue({
        ...result,
        prKey: "gh-1:mock-org/strideterm:43",
        number: 43,
        webUrl: nextUrl,
        pullRequestNodeId: "next-node",
        pullRequestRestId: 702,
      });
    vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), lookupGitHubPullRequest });
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label)!;
    await button("Find pull request").trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue(url);
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    await flushPromises();

    const stack = wrapper.get(".github-pr-lookup__stack");
    expect(stack.get("summary").text()).toBe("Stack #9 · main");
    expect(
      stack
        .get("ol")
        .findAll("button")
        .map((button) => button.text()),
    ).toEqual(["#42 · Current PR", "#43 · Next PR"]);
    expect(button("#42 · Current PR").attributes("aria-current")).toBe("true");
    const scope = stack.get(".github-pr-lookup__merge-scope");
    expect(scope.text()).toContain("Merge scope for #42 → main");
    expect(scope.findAll("li").map((layer) => layer.text())).toEqual(["#42 aaaaaaa"]);
    await button("Recheck merge scope").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Merge scope changed or could not be verified");
    expect(scope.findAll("li").map((layer) => layer.text())).toEqual(["#42 bbbbbbb"]);
    expect(scope.find("a").exists()).toBe(false);

    await button("Recheck merge scope").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Merge scope changed or could not be verified");
    expect(scope.find("a").exists()).toBe(false);
    expect(scope.text()).toContain("feature → main");
    await button("Recheck merge scope").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Merge scope changed or could not be verified");
    expect(scope.find("a").exists()).toBe(false);
    await button("Recheck merge scope").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Merge scope changed or could not be verified");
    expect(scope.find("a").exists()).toBe(false);
    await button("Recheck merge scope").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("GitHub did not confirm the selected pull request");
    expect(wrapper.text()).not.toContain("In the GitHub merge queue");
    expect(scope.find("a").exists()).toBe(false);
    await button("Recheck merge scope").trigger("click");
    await flushPromises();
    expect(scope.get("a").text()).toBe("Review merge on GitHub");
    expect(scope.get("a").attributes("href")).toBe(url);
    await button("Find pull request").trigger("click");
    await button("Find pull request").trigger("click");
    expect(wrapper.find(".github-pr-lookup__merge-scope a").exists()).toBe(false);
    await button("Recheck merge scope").trigger("click");
    await flushPromises();
    expect(wrapper.get(".github-pr-lookup__merge-scope a").attributes("href")).toBe(url);
    const inspector = wrapper.get(".github-pr-lookup__merge-request");
    await inspector.get("input").setValue("630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42");
    await inspector.get("form").trigger("submit");
    await flushPromises();
    expect(wrapper.find(".github-pr-lookup__merge-scope a").exists()).toBe(false);
    expect(wrapper.text()).toContain("A merge request is pending for this revision.");
    expect(wrapper.text()).not.toContain("Recheck merge scope");
    await inspector.get("form").trigger("submit");
    await flushPromises();
    expect(wrapper.text()).toContain("Pull request state changed. Recheck the merge scope.");
    await button("Recheck merge scope").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("In the GitHub merge queue");
    expect(wrapper.text()).not.toContain("Recheck merge scope");
    expect(wrapper.find(".github-pr-lookup__merge-scope a").exists()).toBe(false);
    expect(inspector.get("input").element.value).toBe("630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42");

    await button("#43 · Next PR").trigger("click");
    await flushPromises();
    expect(lookupGitHubPullRequest).toHaveBeenLastCalledWith(
      {
        connectionId: "gh-1",
        reference: nextUrl,
        includeStack: true,
        expectedDiffNodeId: "next-node",
        expectedDiffRestId: 702,
      },
      expect.any(AbortSignal),
    );
    expect(wrapper.get(".github-pr-lookup__merge-scope").find("a").exists()).toBe(false);
    expect((wrapper.get(".github-pr-lookup__merge-request input").element as HTMLInputElement).value).toBe("");
    wrapper.unmount();
  });

  test("shows the async request result separately from the current pull request state", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const webUrl = "https://github.com/mock-org/strideterm/pull/42";
    const mergeRequestId = "630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42";
    const preview = {
      prKey: "gh-1:mock-org/strideterm:42",
      repository: "mock-org/strideterm",
      number: 42,
      pullRequestNodeId: "pr-node",
      title: "PR",
      state: "open",
      webUrl,
    };
    const lookupGitHubPullRequest = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({
        ...preview,
        mergeRequest: { request: { status: "enqueued" }, pullRequestState: "merged", queue: "unknown" },
      })
      .mockResolvedValueOnce({
        ...preview,
        headSha: "b".repeat(40),
        mergeRequest: {
          request: { status: "pending", action: "direct_merge", expectedHeadSha: "a".repeat(40) },
          pullRequestState: "open",
          queue: "unknown",
        },
      })
      .mockResolvedValueOnce({
        ...preview,
        pullRequestNodeId: "replacement",
        mergeRequest: { request: { status: "enqueued" }, pullRequestState: "open", queue: "enqueued" },
      });
    vi.spyOn(appStore, "getApi").mockReturnValue({ ...appStore.getApi(), lookupGitHubPullRequest });
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label)!;
    await button("Find pull request").trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue(webUrl);
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    await flushPromises();

    const inspector = wrapper.get(".github-pr-lookup__merge-request");
    expect(inspector.get("button").attributes("disabled")).toBeDefined();
    await inspector.get("input").setValue("invalid-uuid");
    expect(inspector.get("input").attributes("aria-invalid")).toBe("true");
    const hintId = inspector.get("input").attributes("aria-describedby");
    expect(inspector.get(`[id="${hintId}"]`).text()).toBe("Enter the complete request ID.");
    expect(inspector.get("button").attributes("disabled")).toBeDefined();
    await inspector.get("input").setValue(mergeRequestId);
    expect(inspector.get("input").attributes("aria-describedby")).toBeUndefined();
    await inspector.get("form").trigger("submit");
    await flushPromises();
    expect(lookupGitHubPullRequest).toHaveBeenLastCalledWith(
      { connectionId: "gh-1", reference: webUrl, mergeRequestId, expectedDiffNodeId: "pr-node" },
      expect.any(AbortSignal),
    );
    expect(inspector.findAll("dd").map((item) => item.text())).toEqual(["Added to merge queue", "merged"]);
    await inspector.get("form").trigger("submit");
    await flushPromises();
    expect(inspector.findAll("code").map((item) => item.text())).toEqual(["a".repeat(40), "b".repeat(40)]);
    await inspector.get("form").trigger("submit");
    await flushPromises();
    expect(inspector.text()).toContain("Merge request status is unavailable for the selected pull request");
    expect(inspector.findAll("code").map((item) => item.text())).toEqual(["a".repeat(40), "b".repeat(40)]);
    const oldReceipt = {
      ...preview,
      mergeRequest: { request: { status: "enqueued" }, pullRequestState: "open", queue: "enqueued" },
    };
    let finishOldReceipt!: (value: typeof oldReceipt) => void;
    lookupGitHubPullRequest.mockReturnValueOnce(new Promise((resolve) => (finishOldReceipt = resolve)));
    await inspector.get("form").trigger("submit");
    const previousRead = lookupGitHubPullRequest.mock.calls.at(-1)?.[1] as AbortSignal;
    expect(previousRead.aborted).toBe(false);
    await inspector.get("input").setValue("02a2e3eb-26aa-4cae-865f-410f89ed451e");
    expect(previousRead.aborted).toBe(true);
    lookupGitHubPullRequest.mockResolvedValueOnce({
      ...preview,
      mergeRequest: { request: { status: "not-found" }, pullRequestState: "open", queue: "unknown" },
    });
    await inspector.get("form").trigger("submit");
    await flushPromises();
    finishOldReceipt(oldReceipt);
    await flushPromises();
    expect(inspector.text()).toContain("Result not found or expired");
    expect(inspector.text()).not.toContain("Added to merge queue");
    await inspector.get("input").setValue("");
    expect(inspector.find("dl").exists()).toBe(false);
    wrapper.unmount();
  });

  test("retries a pending GitHub stack registration from the existing PR preview", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const webUrl = "https://github.com/mock-org/strideterm/pull/42";
    const preview = {
      prKey: "gh-1:mock-org/strideterm:42",
      repository: "mock-org/strideterm",
      number: 42,
      pullRequestNodeId: "pr-node",
      pullRequestRestId: 700,
      title: "PR",
      state: "open",
      webUrl,
      stackRegistrationPending: true,
    };
    const lookupGitHubPullRequest = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({
        ...preview,
        stackRegistrationPending: false,
        stack: {
          status: "member",
          number: 9,
          trunk: "main",
          layers: [{ number: 42, title: "PR", webUrl, state: "open" }],
        },
      });
    const retryGitHubStackRegistration = vi.fn().mockResolvedValue({ status: "registered", stackNumber: 9 });
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      lookupGitHubPullRequest,
      retryGitHubStackRegistration,
    });
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label);
    await button("Find pull request")!.trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue(webUrl);
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    await flushPromises();

    await button("Retry stack registration")!.trigger("click");
    await flushPromises();
    expect(retryGitHubStackRegistration).toHaveBeenCalledExactlyOnceWith({
      connectionId: "gh-1",
      reference: webUrl,
      expectedNodeId: "pr-node",
      expectedRestId: 700,
    });
    expect(wrapper.text()).toContain("Registered in stack #9.");
    expect(button("Retry stack registration")).toBeUndefined();
    expect(lookupGitHubPullRequest).toHaveBeenLastCalledWith({
      connectionId: "gh-1",
      reference: webUrl,
      includeStack: true,
    });
    expect(wrapper.get(".github-pr-lookup__stack summary").text()).toBe("Stack #9 · main");
    wrapper.unmount();
  });

  test("shows why a pending GitHub stack registration retry failed", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const webUrl = "https://github.com/mock-org/strideterm/pull/42";
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      lookupGitHubPullRequest: vi.fn().mockResolvedValue({
        prKey: "gh-1:mock-org/strideterm:42",
        repository: "mock-org/strideterm",
        number: 42,
        title: "PR",
        state: "open",
        webUrl,
        stackRegistrationPending: true,
      }),
      retryGitHubStackRegistration: vi.fn().mockRejectedValue(new Error("GitHub returned 403")),
    });
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label);
    await button("Find pull request")!.trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue(webUrl);
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    await flushPromises();

    await button("Retry stack registration")!.trigger("click");
    await flushPromises();
    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Could not register the GitHub stack");
    expect(JSON.stringify(notifications.sessions[0].events[0])).toContain("GitHub returned 403");
    expect(wrapper.text()).not.toContain("Stack registration is still pending.");
    expect(button("Retry stack registration")!.attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });

  test("can stop following a GitHub pull request after an unsuccessful lookup", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const reference = "mock-org/strideterm#42";
    const setGitHubPullRequestFollow = vi.fn().mockResolvedValue({ followed: false });
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      lookupGitHubPullRequest: vi.fn().mockRejectedValue(new Error("Pull request is unavailable")),
      setGitHubPullRequestFollow,
    } as ReturnType<typeof appStore.getApi>);
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label)!;
    await button("Find pull request").trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue(reference);
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    await flushPromises();

    await button("Unfollow this PR").trigger("click");
    await flushPromises();
    expect(setGitHubPullRequestFollow).toHaveBeenCalledExactlyOnceWith({
      connectionId: "gh-1",
      reference,
      follow: false,
    });
    expect(wrapper.text()).toContain("This PR is no longer followed.");
    wrapper.unmount();
  });

  test("discards pending pull request lookup results after the GitHub account scope changes", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const result = {
      prKey: "github:42",
      repository: "mock-org/strideterm",
      number: 42,
      title: "Old account scope lookup",
      state: "open",
      webUrl: "https://github.com/mock-org/strideterm/pull/42",
    };
    let finishLookup!: (_result: typeof result) => void;
    const pending = new Promise<typeof result>((resolve) => {
      finishLookup = resolve;
    });
    const lookupGitHubPullRequest = vi.fn().mockReturnValueOnce(pending);
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      lookupGitHubPullRequest,
    } as ReturnType<typeof appStore.getApi>);

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Find pull request")!
      .trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue("mock-org/strideterm#42");
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    expect(lookupGitHubPullRequest).toHaveBeenCalledOnce();
    const signal = lookupGitHubPullRequest.mock.calls[0][1] as AbortSignal;
    expect(signal.aborted).toBe(false);
    const state = appStore.payload as ReturnType<typeof buildGitHubPayload>;
    const updatedConnection = { ...state.github.connections[0], repositoryFilters: ["mock-org/other"] };
    appStore.payload = {
      ...state,
      github: {
        ...state.github,
        connections: [updatedConnection],
      },
    } as StatePayload;
    await flushPromises();
    expect(signal.aborted).toBe(true);
    finishLookup(result);
    await flushPromises();

    expect(wrapper.text()).not.toContain("Old account scope lookup");
    expect(wrapper.get(".github-pr-lookup__form button[type=submit]").text()).toBe("Look up");
    wrapper.unmount();
  });

  test("refreshes the PR preview when the files response has a different revision", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    const result = {
      prKey: "github:42",
      repository: "mock-org/strideterm",
      number: 42,
      title: "Sample GitHub PR",
      state: "open",
      webUrl: "https://github.com/mock-org/strideterm/pull/42",
      headSha: "head-1",
      baseSha: "base-1",
      pullRequestRestId: 700,
    };
    const lookupGitHubPullRequest = vi
      .fn()
      .mockResolvedValueOnce(result)
      .mockResolvedValueOnce({ ...result, headSha: "head-2", files: [{ path: "unexpected.ts", status: "modified" }] })
      .mockResolvedValueOnce({ ...result, headSha: "head-2", title: "Updated GitHub PR" })
      .mockResolvedValueOnce({
        ...result,
        headSha: "head-2",
        files: [{ path: "app.ts", status: "modified" }],
        filesTruncated: true,
        filesNextPage: 4,
      })
      .mockResolvedValueOnce({
        ...result,
        headSha: "head-2",
        files: [
          { path: "app.ts", status: "modified" },
          { path: "more.ts", status: "added" },
        ],
      })
      .mockResolvedValueOnce({
        ...result,
        headSha: "head-2",
        patch: "@@ -1 +1 @@\n-old\n+new",
        patchAdditions: 1,
        patchDeletions: 1,
      });
    vi.spyOn(appStore, "getApi").mockReturnValue({
      ...appStore.getApi(),
      lookupGitHubPullRequest,
    } as ReturnType<typeof appStore.getApi>);

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Find pull request")!
      .trigger("click");
    await wrapper.get('input[aria-label="Pull request reference"]').setValue("mock-org/strideterm#42");
    await wrapper.get(".github-pr-lookup__form").trigger("submit");
    await flushPromises();

    const details = wrapper.get<HTMLDetailsElement>(".github-pr-lookup__files");
    details.element.open = true;
    await vi.waitFor(() => expect(wrapper.text()).toContain("The pull request revision changed"));
    expect(lookupGitHubPullRequest).toHaveBeenLastCalledWith(
      {
        connectionId: "gh-1",
        reference: result.webUrl,
        expectedHeadSha: "head-1",
        expectedBaseSha: "base-1",
        includeFiles: true,
        expectedDiffRestId: 700,
      },
      expect.any(AbortSignal),
    );
    expect(wrapper.text()).toContain("The pull request revision changed");
    expect(wrapper.find('[aria-label="Changed file"]').exists()).toBe(false);

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Refresh PR preview")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Updated GitHub PR");
    expect(wrapper.text()).not.toContain("The pull request revision changed");
    wrapper.get<HTMLDetailsElement>(".github-pr-lookup__files").element.open = true;
    await vi.waitFor(() => expect(wrapper.find('[aria-label="Changed file"]').exists()).toBe(true));
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Load more files")!
      .trigger("click");
    await flushPromises();
    expect(lookupGitHubPullRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({
        includeFiles: true,
        fileListPage: 4,
        expectedHeadSha: "head-2",
        expectedBaseSha: "base-1",
      }),
      expect.any(AbortSignal),
    );
    expect(wrapper.text()).not.toContain("Load more files");
    await wrapper.get('button[aria-label="Changed file"]').trigger("click");
    await flushPromises();
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (item) => item.textContent?.trim() === "app.ts",
    );
    expect(option).toBeDefined();
    option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();

    expect(wrapper.find('[aria-label="GitHub diff for app.ts"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain("Comment on a range");
    expect(wrapper.find('button[aria-label^="Draft comment"]').exists()).toBe(false);
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Split diff")!
      .trigger("click");
    expect(wrapper.find('[aria-label="Split GitHub diff for app.ts"]').exists()).toBe(true);
    const wrap = wrapper.findAll("button").find((button) => button.text() === "Wrap lines")!;
    expect(wrap.attributes("aria-pressed")).toBe("true");
    await wrap.trigger("click");
    expect(wrap.attributes("aria-pressed")).toBe("false");
    expect(wrapper.get('[aria-label="Split GitHub diff for app.ts"]').classes()).not.toContain(
      "github-review-patch--wrap",
    );
    const requestCount = lookupGitHubPullRequest.mock.calls.length;
    const findPr = wrapper.findAll("button").find((button) => button.text() === "Find pull request")!;
    await findPr.trigger("click");
    expect(wrapper.find(".github-pr-lookup__files").exists()).toBe(false);
    await findPr.trigger("click");
    await flushPromises();

    expect(wrapper.get<HTMLDetailsElement>(".github-pr-lookup__files").element.open).toBe(true);
    expect(wrapper.find('[aria-label="Split GitHub diff for app.ts"]').exists()).toBe(true);
    expect(lookupGitHubPullRequest).toHaveBeenCalledTimes(requestCount);
    wrapper.unmount();
  });

  test("renders owner/repo groups and chips with the shared filter bar, but no author filter", async () => {
    const wrapper = mountRealGitHub();
    await flushPromises();

    expect(wrapper.findAll(".azure-repo-group__project").map((t) => t.text())).toEqual(["mock-org /", "other-org /"]);
    expect(wrapper.findAll(".azure-repo-group__name").map((t) => t.text())).toEqual(["strideterm", "tools"]);
    expect(wrapper.text()).toContain("Sample GitHub PR");
    const chips = wrapper.get('[aria-label="Repository"]');
    expect(chips.findAll("button").map((b) => b.text())).toEqual([
      "All repos",
      "mock-org/strideterm",
      "other-org/tools",
    ]);
    expect(wrapper.find('[aria-label="Author"]').exists()).toBe(false);

    await chips.findAll("button")[2].trigger("click");
    expect(wrapper.findAll(".azure-pr-row")).toHaveLength(1);
  });

  test("Hide drafts honours the GitHub draft flag, and mark as read calls the GitHub store action", async () => {
    const wrapper = mountRealGitHub();
    const appStore = useAppStore();
    vi.spyOn(appStore, "markGitHubPrSeen").mockResolvedValue(undefined as never);
    await flushPromises();
    expect(wrapper.findAll(".azure-pr-row")).toHaveLength(2);

    await wrapper.get('input[type="checkbox"]').setValue(true);
    expect(wrapper.findAll(".azure-pr-row")).toHaveLength(1);

    await wrapper.get('button[aria-label="Mark #42 as read"]').trigger("click");
    expect(appStore.markGitHubPrSeen).toHaveBeenCalledWith("github:42");
  });
});

describe("InboxPane notification focus", () => {
  beforeEach(() => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  });

  test.each([
    { provider: "azure" as const, workspaceId: "ws-azure", connectionId: "ado-1", prKey: "ado:1" },
    { provider: "github" as const, workspaceId: "ws-github", connectionId: "gh-1", prKey: "github:42" },
  ])("opens and highlights the exact $provider pull request in All", async (target) => {
    const appStore = useAppStore();
    const payload = (target.provider === "azure"
      ? buildAzurePayload()
      : buildGitHubPayload()) as unknown as MutableInboxFixture;
    const inbox = target.provider === "azure" ? payload.azureDevops!.inbox : payload.github!.inbox;
    const pr = inbox.recentlyUpdated[0];
    pr.connectionId = target.connectionId;
    if (target.provider === "azure") inbox.needsAttention = [];
    appStore.payload = payload as unknown as StatePayload;
    appStore.requestInboxPullRequestFocus({
      provider: target.provider === "github" ? "github" : "azure-devops",
      connectionId: target.connectionId,
      prKey: target.prKey,
      profileId: "default",
      workspaceId: target.workspaceId,
    });

    const wrapper = mount(InboxPane, {
      props: { workspaceId: target.workspaceId, provider: target.provider },
      global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
    });
    await flushPromises();

    expect(
      wrapper
        .findAll(".azure-tab")
        .find((tab) => tab.text().startsWith("All"))
        ?.classes(),
    ).toContain("azure-tab--active");
    const row = wrapper.get(`[data-pr-key="${target.prKey}"][data-connection-id="${target.connectionId}"]`);
    expect(row.classes()).toContain("azure-pr-row--focused");
    expect(row.classes()).toContain("azure-pr-row--expanded");
    expect(appStore.inboxPullRequestFocus).toBeNull();
    wrapper.unmount();
  });

  test("only the requested same-provider inbox consumes the focus request", async () => {
    const appStore = useAppStore();
    const payload = buildAzurePayload() as unknown as MutableInboxFixture;
    payload.appState.workspaces.push({ id: "ws-azure-secondary", name: "Second Inbox", kind: "azure", panels: [] });
    appStore.payload = payload as unknown as StatePayload;
    appStore.requestInboxPullRequestFocus({
      provider: "azure-devops",
      connectionId: "ado-1",
      prKey: "ado:1",
      profileId: "default",
      workspaceId: "ws-azure-secondary",
    });

    const first = mount(InboxPane, {
      props: { workspaceId: "ws-azure", provider: "azure" },
      global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
    });
    const second = mount(InboxPane, {
      props: { workspaceId: "ws-azure-secondary", provider: "azure" },
      global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
    });
    await flushPromises();

    expect(appStore.inboxPullRequestFocus).toBeNull();
    expect(first.find(".azure-pr-row--focused").exists()).toBe(false);
    expect(second.find(".azure-pr-row--focused").exists()).toBe(true);
    first.unmount();
    second.unmount();
  });

  test("clears conflicting repo and author filters, then scrolls to the requested Azure PR", async () => {
    const appStore = useAppStore();
    const payload = buildAzurePayload() as unknown as MutableInboxFixture;
    const inbox = payload.azureDevops!.inbox;
    const target = inbox.recentlyUpdated[0];
    const other = structuredClone(target);
    other.prKey = "ado:2";
    other.pullRequest.id = 2;
    other.author = { id: "bob", displayName: "Bob", uniqueName: "bob@example.com" };
    const third = structuredClone(other);
    third.prKey = "ado:3";
    third.pullRequest.id = 3;
    third.repository.name = "other-repo";
    inbox.recentlyUpdated = [target, other, third];
    inbox.needsAttention = [target, other, third];
    appStore.payload = payload as unknown as StatePayload;
    const scrollIntoView = vi.fn();
    const originalDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });

    try {
      const wrapper = mount(InboxPane, {
        props: { workspaceId: "ws-azure", provider: "azure" },
        global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
      });
      await flushPromises();
      await wrapper
        .get('[aria-label="Repository"]')
        .findAll("button")
        .find((button) => button.text().includes("platform-api"))!
        .trigger("click");
      await wrapper
        .get('[aria-label="Author"]')
        .findAll("button")
        .find((button) => button.text().startsWith("Bob"))!
        .trigger("click");

      appStore.requestInboxPullRequestFocus({
        provider: "azure-devops",
        connectionId: "ado-1",
        prKey: "ado:1",
        profileId: "default",
        workspaceId: "ws-azure",
      });
      await flushPromises();

      const row = wrapper.get('[data-pr-key="ado:1"][data-connection-id="ado-1"]');
      expect(row.classes()).toContain("azure-pr-row--focused");
      expect(row.classes()).toContain("azure-pr-row--expanded");
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "smooth" });
      expect(
        wrapper
          .get('[aria-label="Repository"]')
          .findAll("button")
          .find((button) => button.text() === "All repos")
          ?.attributes("aria-pressed"),
      ).toBe("true");
      wrapper.unmount();
    } finally {
      if (originalDescriptor) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalDescriptor);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  });

  test("keeps the remembered filters when they already show the requested PR", async () => {
    const appStore = useAppStore();
    const payload = buildAzurePayload() as unknown as MutableInboxFixture;
    const inbox = payload.azureDevops!.inbox;
    const target = inbox.recentlyUpdated[0];
    const other = structuredClone(target);
    other.prKey = "ado:2";
    other.pullRequest.id = 2;
    other.repository.name = "other-repo";
    inbox.recentlyUpdated = [target, other];
    inbox.needsAttention = [target, other];
    appStore.payload = payload as unknown as StatePayload;
    window.localStorage.setItem(
      "strideterm-inbox-filters-v1:ws-azure",
      JSON.stringify({ repos: [`MockProject/${target.repository.name}`] }),
    );
    appStore.requestInboxPullRequestFocus({
      provider: "azure-devops",
      connectionId: "ado-1",
      prKey: "ado:1",
      profileId: "default",
      workspaceId: "ws-azure",
    });

    const wrapper = mount(InboxPane, {
      props: { workspaceId: "ws-azure", provider: "azure" },
      global: { stubs: { PaneShell: true, AuditLog: true, AzurePipelinesTab: true } },
    });
    await flushPromises();

    expect(wrapper.get('[data-pr-key="ado:1"]').classes()).toContain("azure-pr-row--focused");
    expect(wrapper.find('[data-pr-key="ado:2"]').exists()).toBe(false);
    expect(JSON.parse(window.localStorage.getItem("strideterm-inbox-filters-v1:ws-azure") || "{}").repos).toHaveLength(
      1,
    );
    wrapper.unmount();
  });
});

describe("InboxPane (github) responsive chrome", () => {
  test("on desktop the inline chrome renders without popover triggers", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountGitHubPane();
    await flushPromises();

    expect(wrapper.find(".azure-inbox__tabs-trigger").exists()).toBe(false);
    expect(wrapper.find(".azure-inbox__menu-trigger").exists()).toBe(false);
    expect(wrapper.find(".azure-inbox__tabs").exists()).toBe(true);
  });

  test("on mobile the popover triggers render", async () => {
    setMatchMediaResult("(max-width: 768px)", true);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", true);
    const wrapper = mountGitHubPane();
    await flushPromises();

    expect(wrapper.find(".azure-inbox__tabs-trigger").exists()).toBe(true);
    expect(wrapper.find(".azure-inbox__menu-trigger").exists()).toBe(true);
  });

  test("toggling the actions trigger flips the --menu-open class", async () => {
    setMatchMediaResult("(max-width: 768px)", true);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", true);
    const wrapper = mountGitHubPane();
    await flushPromises();

    await wrapper.find(".azure-inbox__menu-trigger").trigger("click");
    expect(wrapper.find(".azure-inbox--menu-open").exists()).toBe(true);
    await wrapper.find(".azure-inbox__menu-backdrop").trigger("click");
    expect(wrapper.find(".azure-inbox--menu-open").exists()).toBe(false);
  });

  test("toggling the tabs trigger flips the --tabs-menu-open class", async () => {
    setMatchMediaResult("(max-width: 768px)", true);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", true);
    const wrapper = mountGitHubPane();
    await flushPromises();

    await wrapper.find(".azure-inbox__tabs-trigger").trigger("click");
    expect(wrapper.find(".azure-inbox--tabs-menu-open").exists()).toBe(true);
    await wrapper.find(".azure-inbox__menu-backdrop").trigger("click");
    expect(wrapper.find(".azure-inbox--tabs-menu-open").exists()).toBe(false);
  });

  test("has no Pipelines tab and defaults to the All tab (no attention sub-bucketing)", async () => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
    const wrapper = mountGitHubPane();
    await flushPromises();

    const tabLabels = wrapper.findAll(".azure-tab").map((b) => b.text());
    expect(tabLabels.some((label) => label.startsWith("Pipelines"))).toBe(false);
    expect(tabLabels.some((label) => label.startsWith("All"))).toBe(true);
  });
});

/**
 * Regression coverage for review-code-quality-2026-07.md finding 1.3: the
 * toolbar Refresh and connection-delete handlers were try/finally with no
 * catch, so a failed call silently reset the busy flag with zero
 * user-visible feedback. Both now go through notifications.runWithToast.
 */
describe("InboxPane (github) — refresh and delete-connection surface failures instead of silently succeeding", () => {
  beforeEach(() => {
    setMatchMediaResult("(max-width: 768px)", false);
    setMatchMediaResult("(max-width: 768px), (max-height: 500px)", false);
  });

  test("handleRefresh: rejection is caught and surfaced as a toast, busy resets", async () => {
    const appStore = useAppStore();
    appStore.payload = buildGitHubPayload();
    vi.spyOn(appStore, "refreshGitHub").mockRejectedValue(new Error("network down"));
    const wrapper = mountGitHubPane();
    await flushPromises();

    const refreshBtn = wrapper.findAll("button").find((b) => b.text().includes("Refresh"))!;
    await refreshBtn.trigger("click");
    await flushPromises();

    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Refresh failed");
    expect(refreshBtn.text()).toBe("Refresh");
    expect(refreshBtn.attributes("disabled")).toBeUndefined();
  });

  test("handleDeleteConnection: rejection is caught and surfaced as a toast, busy resets", async () => {
    const appStore = useAppStore();
    appStore.payload = buildGitHubPayload();
    vi.spyOn(appStore, "deleteGitHubConnection").mockRejectedValue(new Error("connection in use"));
    const wrapper = mountGitHubPane();
    await flushPromises();

    const connectionsTabBtn = wrapper.findAll(".azure-tab").find((b) => b.text().startsWith("Connections"))!;
    await connectionsTabBtn.trigger("click");

    const deleteBtn = wrapper.findAll("button").find((b) => b.text() === "Delete")!;
    await deleteBtn.trigger("click");
    await flushPromises();

    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Delete connection failed");
    expect(deleteBtn.attributes("disabled")).toBeUndefined();
  });
});
