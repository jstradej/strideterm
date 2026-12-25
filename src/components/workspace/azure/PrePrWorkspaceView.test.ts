/**
 * Component-level tests for PrePrWorkspaceView — the "New Branch" pre-PR
 * wizard extracted out of AzureReviewPane.vue (review-code-quality finding
 * 5.4). Mounted directly (not through the parent pane) so its own
 * interactions — branch loading, title auto-fill, PR creation — are
 * verified in isolation.
 */
import { describe, expect, test, beforeEach, vi, onTestFinished } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import PrePrWorkspaceView from "./PrePrWorkspaceView.vue";
import { apiKey } from "../../../types/keys.js";
import CustomSelect from "../../common/CustomSelect.vue";
import { useAppStore } from "../../../stores/app.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { useGitHubIssuesNavigation } from "../../../stores/github-issues-navigation.js";
import type { StatePayload } from "../../../../electron/shared/types/state.js";

function buildPayload(opts: {
  provider?: "azure-devops" | "github" | "gitlab";
  aheadCount?: number;
  upstream?: string;
  upstreamGone?: boolean;
  dirty?: boolean;
  log?: Array<Record<string, unknown>>;
  baseBranch?: string;
  hasGitHubIssueContext?: true;
  compareAhead?: number;
  workItems?: Array<Record<string, unknown>>;
  githubWorkItems?: Array<Record<string, unknown>>;
  quickfix?: Record<string, unknown>;
  commitCount?: number;
}): StatePayload {
  const provider = opts.provider || "azure-devops";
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
          review: { provider },
          quickfix: {
            baseBranch: opts.baseBranch || "",
            hasGitHubIssueContext: opts.hasGitHubIssueContext,
            ...opts.quickfix,
          },
          ...(opts.workItems ? { workItems: opts.workItems } : {}),
          ...(opts.githubWorkItems ? { githubWorkItems: opts.githubWorkItems } : {}),
        },
        ...(opts.githubWorkItems
          ? [{ id: "ws-gh-inbox", name: "GitHub", kind: "github", activeViewId: "", panels: [] }]
          : []),
      ],
      profiles: [{ id: "default", name: "Default", color: "", workspaceIds: ["ws-review"] }],
    },
    workspace: {
      workspace: {
        id: "ws-review",
        name: "Review WS",
        kind: "terminal",
        panels: [],
        review: { provider },
        quickfix: { baseBranch: opts.baseBranch || "" },
      },
      project: null,
      sessions: [],
    },
    azureDevops: { pullRequests: {} },
    github: { pullRequests: {} },
    gitlab: { pullRequests: {} },
    reviewBridge: { pullRequests: {}, agentPrompts: [], syncQueue: [] },
    git: {
      workspaces: {
        "ws-review": {
          branch: "feature/x",
          aheadCount: opts.aheadCount ?? 0,
          ...(opts.upstream !== undefined ? { upstream: opts.upstream } : {}),
          ...(opts.upstreamGone !== undefined ? { upstreamGone: opts.upstreamGone } : {}),
          dirty: opts.dirty ?? false,
          dirtyCount: 0,
          log: opts.log || [],
          ...(opts.compareAhead !== undefined ? { compareWithBase: { aheadCount: opts.compareAhead } } : {}),
          ...(opts.commitCount !== undefined ? { commitCount: opts.commitCount } : {}),
        },
      },
    },
  } as unknown as StatePayload;
}

function mountWizard(payloadOpts: Parameters<typeof buildPayload>[0], api: Record<string, unknown> = {}) {
  const appStore = useAppStore();
  appStore.payload = buildPayload(payloadOpts);
  const defaultApi = {
    azureListRemoteBranches: () => Promise.resolve({ branches: [] }),
    githubListRemoteBranches: () => Promise.resolve({ branches: [] }),
    azureCreatePullRequest: () => Promise.resolve({ result: { pullRequestId: 1, url: "" } }),
    githubCreatePullRequest: () => Promise.resolve({ result: { pullRequestNumber: 1, url: "" } }),
    gitlabListRemoteBranches: () => Promise.resolve({ branches: [] }),
    gitlabCreatePullRequest: () => Promise.resolve({ result: { iid: 1, url: "" } }),
    ...api,
  };
  return mount(PrePrWorkspaceView, {
    props: { workspaceId: "ws-review" },
    global: {
      stubs: { GitCommitLog: true },
      provide: { [apiKey]: defaultApi },
    },
  });
}

describe("a workspace started in an empty repository", () => {
  test("offers to publish the first commit instead of a pull request, and pushes the branch", async () => {
    setActivePinia(createPinia());
    const gitPush = vi.fn().mockResolvedValue({ result: { ok: true, summary: "Pushed" } });
    const wrapper = mountWizard(
      {
        provider: "github",
        baseBranch: "main",
        quickfix: { initialCommit: true, remoteUrl: "https://github.com/jstradej/test2.git" },
        upstream: "",
        commitCount: 1,
      },
      { gitPush },
    );
    await flushPromises();

    const section = wrapper.get('[data-testid="pre-pr-initial-commit"]');
    expect(wrapper.text()).toContain("3. Publish the first commit");
    expect(wrapper.text()).not.toContain("Create Pull Request");
    const publish = section.findAll("button").find((button) => button.text().startsWith("Publish as"))!;
    expect(publish.attributes("disabled")).toBeUndefined();
    await publish.trigger("click");
    await flushPromises();
    expect(gitPush).toHaveBeenCalledWith({ workspaceId: "ws-review", rootPath: "" });
    wrapper.unmount();
  });

  test("a gone upstream (inherited tracking config, nothing pushed) still offers to publish", async () => {
    setActivePinia(createPinia());
    const wrapper = mountWizard({
      provider: "github",
      baseBranch: "main",
      quickfix: { initialCommit: true, remoteUrl: "https://github.com/jstradej/test2.git" },
      upstream: "origin/main",
      upstreamGone: true,
      commitCount: 1,
    });
    await flushPromises();

    const section = wrapper.get('[data-testid="pre-pr-initial-commit"]');
    expect(section.text()).not.toContain("is published");
    expect(wrapper.text()).not.toContain("Working tree is clean. Make some changes first.");
    const publish = section.findAll("button").find((button) => button.text().startsWith("Publish as"))!;
    expect(publish.attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });

  test("once published, every step reads as done (the branch is not compared with itself on the remote)", async () => {
    setActivePinia(createPinia());
    const wrapper = mountWizard({
      provider: "github",
      baseBranch: "main",
      quickfix: { initialCommit: true, remoteUrl: "https://github.com/jstradej/test2.git" },
      upstream: "origin/main",
      commitCount: 1,
    });
    await flushPromises();

    expect(wrapper.get('[data-testid="pre-pr-initial-commit"]').text()).toContain("feature/x is published");
    expect(wrapper.text()).toContain("1 commit(s), all pushed.");
    expect(wrapper.text()).not.toContain("Working tree is clean. Make some changes first.");
    expect(wrapper.findAll(".nb-step--done")).toHaveLength(3);
    wrapper.unmount();
  });
});

describe("the repository of the workspace", () => {
  test.each([
    [
      "github",
      { owner: "jstradej", repo: "test1", remoteUrl: "https://github.com/jstradej/test1.git" },
      "jstradej/test1",
    ],
    [
      "gitlab",
      { projectName: "team", repositoryName: "team/app", remoteUrl: "https://gl.example/team/app.git" },
      "team/app",
    ],
    [
      "azure-devops",
      { projectName: "Proj", repositoryName: "Repo", remoteUrl: "https://dev.azure.com/o/Proj/_git/Repo" },
      "Proj/Repo",
    ],
  ])("is shown with its host for %s and named as the pull request target", async (provider, quickfix, name) => {
    setActivePinia(createPinia());
    const wrapper = mountWizard({ provider: provider as never, baseBranch: "main", quickfix });
    await flushPromises();
    expect(wrapper.get('[data-testid="pre-pr-repository"]').text()).toContain(name);
    expect(wrapper.get('[data-testid="pre-pr-repository"]').text()).toContain(new URL(quickfix.remoteUrl).host);
    expect(wrapper.text()).toContain(`${name} : main`);
    wrapper.unmount();
  });
});

function finishPushOperation(
  outcome: { result: Record<string, unknown> } | { error: { code: string; message: string } },
) {
  const appStore = useAppStore();
  appStore.payload = {
    ...(appStore.payload as StatePayload),
    operations: {
      running: [],
      lastResults: [
        {
          operationId: "op-push",
          kind: "git.push",
          profileId: "default",
          workspaceId: "ws-review",
          finishedAt: "2026-11-11T06:54:11.962Z",
          ...outcome,
        },
      ],
    },
  } as unknown as StatePayload;
}

beforeEach(() => {
  setActivePinia(createPinia());
});

test("previews an agent prompt pointing to the approved local GitHub issue file", async () => {
  const appStore = useAppStore();
  const openDialog = vi.spyOn(appStore, "openDialog");
  const wrapper = mountWizard({ provider: "github", hasGitHubIssueContext: true });
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Preview agent prompt")!
    .trigger("click");
  expect(openDialog).toHaveBeenCalledExactlyOnceWith(
    "TextAreaDialog",
    expect.objectContaining({
      value: expect.stringContaining(".strideterm/github-issue/ISSUE.md"),
      submitLabel: "Copy prompt",
    }),
  );
  wrapper.unmount();
});

describe("PrePrWorkspaceView — workflow steps reflect git state", () => {
  test("clean working tree: step 1 is active, steps 2/3 are not done", () => {
    const wrapper = mountWizard({ aheadCount: 0, dirty: false });
    const steps = wrapper.findAll(".nb-step");
    expect(steps[0].classes()).toContain("nb-step--active");
    expect(steps[0].classes()).not.toContain("nb-step--done");
    expect(steps[1].classes()).not.toContain("nb-step--done");
    expect(wrapper.text()).toContain("Working tree is clean");
  });

  test("dirty working tree with no commits yet: step 1 done, step 2 active", () => {
    const wrapper = mountWizard({ aheadCount: 0, dirty: true });
    const steps = wrapper.findAll(".nb-step");
    expect(steps[0].classes()).toContain("nb-step--done");
    expect(steps[1].classes()).toContain("nb-step--active");
    expect(wrapper.text()).toContain("uncommitted file(s)");
  });

  test("commits ahead: steps 1 and 2 done, step 3 active, commit log renders", () => {
    const wrapper = mountWizard({
      aheadCount: 2,
      dirty: false,
      log: [{ subject: "Fix bug", shortHash: "abc123" }],
    });
    const steps = wrapper.findAll(".nb-step");
    expect(steps[0].classes()).toContain("nb-step--done");
    expect(steps[1].classes()).toContain("nb-step--done");
    expect(steps[2].classes()).toContain("nb-step--active");
    expect(wrapper.text()).toContain("2 commit(s) ready to push");
    expect(wrapper.findComponent({ name: "GitCommitLog" }).exists()).toBe(true);
  });
});

describe("PrePrWorkspaceView — a branch measured against its base", () => {
  test("an unpublished branch with a commit counts it from the base, not the missing upstream", async () => {
    const wrapper = mountWizard({
      aheadCount: 0,
      upstream: "",
      compareAhead: 1,
      log: [{ subject: "Bump streams", shortHash: "abc123" }],
    });
    await flushPromises();

    const steps = wrapper.findAll(".nb-step");
    expect(steps[1].classes()).toContain("nb-step--done");
    expect(steps[2].classes()).toContain("nb-step--active");
    expect(wrapper.text()).toContain("1 commit(s) ready to push");
    expect(wrapper.text()).not.toContain("Working tree is clean");
    expect((wrapper.find('input[placeholder="Pull request title"]').element as HTMLInputElement).value).toBe(
      "Bump streams",
    );
  });

  test("a published branch with nothing to push says its commits are pushed", () => {
    const wrapper = mountWizard({
      aheadCount: 0,
      upstream: "origin/feature/x",
      compareAhead: 2,
      log: [{ subject: "A" }, { subject: "B" }],
    });

    expect(wrapper.text()).toContain("2 commit(s), all pushed");
    expect(wrapper.text()).toContain("Commits (2 ahead of base)");
  });
});

describe("PrePrWorkspaceView — branch loading", () => {
  test("loads remote branches on mount via the Azure API when provider is azure-devops", async () => {
    const azureListRemoteBranches = vi.fn(() => Promise.resolve({ branches: ["develop", "main"] }));
    mountWizard({ provider: "azure-devops" }, { azureListRemoteBranches });
    await flushPromises();

    expect(azureListRemoteBranches).toHaveBeenCalledWith({ workspaceId: "ws-review" });
  });

  test("loads remote branches via the GitHub API when provider is github", async () => {
    const githubListRemoteBranches = vi.fn(() => Promise.resolve({ branches: ["main"] }));
    mountWizard({ provider: "github" }, { githubListRemoteBranches });
    await flushPromises();

    expect(githubListRemoteBranches).toHaveBeenCalledWith({ workspaceId: "ws-review" });
  });

  test("GitLab: lists branches and creates through the gitlab calls, in merge request wording", async () => {
    const gitlabListRemoteBranches = vi.fn(() => Promise.resolve({ branches: ["main"] }));
    const gitlabCreatePullRequest = vi.fn(() =>
      Promise.resolve({ result: { iid: 7, url: "https://gitlab.example.com/g/p/-/merge_requests/7" } }),
    );
    const azureCreatePullRequest = vi.fn();
    const wrapper = mountWizard(
      { provider: "gitlab", aheadCount: 0, log: [] },
      { gitlabListRemoteBranches, gitlabCreatePullRequest, azureCreatePullRequest },
    );
    await flushPromises();
    expect(gitlabListRemoteBranches).toHaveBeenCalledWith({ workspaceId: "ws-review" });
    expect(wrapper.text()).toContain("Create Merge Request");
    expect(wrapper.text()).not.toContain("Pull Request");

    await wrapper.find('input[placeholder="Merge request title"]').setValue("Manual title");
    await wrapper.find("button.button:not(.button--ghost)").trigger("click");
    await flushPromises();

    expect(gitlabCreatePullRequest).toHaveBeenCalledWith(expect.objectContaining({ title: "Manual title" }));
    expect(azureCreatePullRequest).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("MR !7 created.");
  });

  test("auto-selects 'develop' as the target branch when present and no base branch is configured", async () => {
    const wrapper = mountWizard(
      { provider: "azure-devops" },
      { azureListRemoteBranches: () => Promise.resolve({ branches: ["release", "develop", "main"] }) },
    );
    await flushPromises();

    expect((wrapper.findComponent(CustomSelect).props() as Record<string, unknown>).modelValue).toBe("develop");
  });

  test("prefers the workspace's configured base branch over 'develop'/'main'", async () => {
    const wrapper = mountWizard(
      { provider: "azure-devops", baseBranch: "release/1.0" },
      { azureListRemoteBranches: () => Promise.resolve({ branches: ["release/1.0", "develop", "main"] }) },
    );
    await flushPromises();

    expect((wrapper.findComponent(CustomSelect).props() as Record<string, unknown>).modelValue).toBe("release/1.0");
  });

  test("a rejected branch load surfaces a visible error instead of silently emptying the list", async () => {
    const wrapper = mountWizard(
      { provider: "azure-devops" },
      { azureListRemoteBranches: () => Promise.reject(new Error("network down")) },
    );
    await flushPromises();

    expect(wrapper.text()).toContain("network down");
  });
});

describe("PrePrWorkspaceView — PR title/description auto-fill", () => {
  test("a single ahead commit auto-fills the title from its subject", async () => {
    const wrapper = mountWizard({
      aheadCount: 1,
      log: [{ subject: "Fix the thing", shortHash: "abc123" }],
    });
    await flushPromises();

    const titleInput = wrapper.find('input[placeholder="Pull request title"]');
    expect((titleInput.element as HTMLInputElement).value).toBe("Fix the thing");
  });

  test("multiple ahead commits use the branch name as title and list commits in the description", async () => {
    const wrapper = mountWizard({
      aheadCount: 2,
      log: [
        { subject: "First commit", shortHash: "aaa" },
        { subject: "Second commit", shortHash: "bbb" },
      ],
    });
    await flushPromises();

    const titleInput = wrapper.find('input[placeholder="Pull request title"]');
    // branch is "feature/x" -> suffix "x"
    expect((titleInput.element as HTMLInputElement).value).toBe("x");
    const descriptionArea = wrapper.find("textarea");
    expect((descriptionArea.element as HTMLTextAreaElement).value).toBe("- First commit\n- Second commit");
  });
});

describe("PrePrWorkspaceView — creating a pull request", () => {
  test("with unpushed commits: confirming the push proceeds to push then create the PR", async () => {
    const appStore = useAppStore();
    const confirmSpy = vi.spyOn(appStore, "confirmInApp").mockResolvedValue(true);
    const gitPush = vi.fn(() => Promise.resolve({ started: true, operationId: "op-push" }));
    const azureCreatePullRequest = vi.fn(() =>
      Promise.resolve({ result: { pullRequestId: 42, url: "https://example.test/pr/42" } }),
    );
    const wrapper = mountWizard(
      { aheadCount: 1, log: [{ subject: "Fix the thing", shortHash: "abc123" }] },
      { azureListRemoteBranches: () => Promise.resolve({ branches: ["main"] }), azureCreatePullRequest, gitPush },
    );
    await flushPromises();

    await wrapper.find("button.button:not(.button--ghost)").trigger("click");
    await flushPromises();
    finishPushOperation({ result: { ok: true, summary: "Pushed." } });
    await flushPromises();

    expect(confirmSpy).toHaveBeenCalled();
    expect(gitPush).toHaveBeenCalledWith({ workspaceId: "ws-review", rootPath: "" });
    expect(azureCreatePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-review", targetBranch: "main", title: "Fix the thing" }),
    );
    expect(wrapper.text()).toContain("PR #42 created.");
  });

  test("a branch that was never pushed is published before the PR is created", async () => {
    const appStore = useAppStore();
    const confirmSpy = vi.spyOn(appStore, "confirmInApp").mockResolvedValue(true);
    const calls: string[] = [];
    const gitPush = vi.fn(() => {
      calls.push("push");
      return Promise.resolve({ started: true, operationId: "op-push" });
    });
    const azureCreatePullRequest = vi.fn(() => {
      calls.push("create");
      return Promise.resolve({ result: { pullRequestId: 7, url: "https://example.test/pr/7" } });
    });
    const wrapper = mountWizard(
      { aheadCount: 0, upstream: "", log: [{ subject: "Fix the thing", shortHash: "abc123" }] },
      { azureListRemoteBranches: () => Promise.resolve({ branches: ["main"] }), azureCreatePullRequest, gitPush },
    );
    await flushPromises();
    await wrapper.find('input[placeholder="Pull request title"]').setValue("Fix the thing");

    await wrapper.find("button.button:not(.button--ghost)").trigger("click");
    await flushPromises();

    expect(confirmSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Publish the branch before creating PR?" }),
    );
    // The push is only started; the provider must not be asked before the branch is on the remote.
    expect(calls).toEqual(["push"]);

    finishPushOperation({ result: { ok: true, summary: "Pushed." } });
    await flushPromises();
    expect(calls).toEqual(["push", "create"]);
  });

  test("a push that fails after it was started does not create the PR and shows why", async () => {
    const appStore = useAppStore();
    vi.spyOn(appStore, "confirmInApp").mockResolvedValue(true);
    const gitPush = vi.fn(() => Promise.resolve({ started: true, operationId: "op-push" }));
    const azureCreatePullRequest = vi.fn(() => Promise.resolve({ result: { pullRequestId: 1, url: "" } }));
    const wrapper = mountWizard(
      { aheadCount: 0, upstream: "", log: [] },
      { azureListRemoteBranches: () => Promise.resolve({ branches: ["main"] }), azureCreatePullRequest, gitPush },
    );
    await flushPromises();
    await wrapper.find('input[placeholder="Pull request title"]').setValue("Fix the thing");

    await wrapper.find("button.button:not(.button--ghost)").trigger("click");
    await flushPromises();
    finishPushOperation({ error: { code: "push-failed", message: "pre-push hook rejected the push" } });
    await flushPromises();

    expect(azureCreatePullRequest).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("pre-push hook rejected the push");
  });

  test("declining the push confirmation does not create the PR", async () => {
    const appStore = useAppStore();
    vi.spyOn(appStore, "confirmInApp").mockResolvedValue(false);
    const azureCreatePullRequest = vi.fn(() => Promise.resolve({ result: { pullRequestId: 1, url: "" } }));
    const wrapper = mountWizard(
      { aheadCount: 1, log: [{ subject: "Fix the thing", shortHash: "abc123" }] },
      { azureListRemoteBranches: () => Promise.resolve({ branches: ["main"] }), azureCreatePullRequest },
    );
    await flushPromises();

    await wrapper.find("button.button:not(.button--ghost)").trigger("click");
    await flushPromises();

    expect(azureCreatePullRequest).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("Push your commits to remote first");
  });

  test("a failed PR creation surfaces the error message instead of throwing", async () => {
    const azureCreatePullRequest = vi.fn(() => Promise.reject(new Error("PR creation failed")));
    const wrapper = mountWizard(
      { aheadCount: 0, log: [] },
      { azureListRemoteBranches: () => Promise.resolve({ branches: ["main"] }), azureCreatePullRequest },
    );
    await flushPromises();
    // No commits ahead, so title needs to be filled manually to enable submit.
    await wrapper.find('input[placeholder="Pull request title"]').setValue("Manual title");

    await wrapper.find("button.button:not(.button--ghost)").trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("PR creation failed");
  });
});

describe("PrePrWorkspaceView — refresh", () => {
  test("clicking refresh calls refreshAzure and surfaces a failure as a toast", async () => {
    const appStore = useAppStore();
    vi.spyOn(appStore, "refreshAzure").mockRejectedValue(new Error("offline"));
    const wrapper = mountWizard({});
    await flushPromises();

    await wrapper.find("button.button--ghost.button--small").trigger("click");
    await flushPromises();

    const notifications = useNotificationStore();
    expect(notifications.sessions).toHaveLength(1);
    expect(notifications.sessions[0].events[0].title).toBe("Refresh failed");
  });
});

describe("PrePrWorkspaceView — a branch started from a Jira issue", () => {
  const workItems = [
    {
      ref: { provider: "jira", connectionId: "jira-a", issueId: "1001", issueKey: "ABC-7" },
      summary: "Retry failed deliveries",
      status: "In Progress",
    },
  ];

  test("shows the linked issue and names the pull request after it", async () => {
    const wrapper = mountWizard(
      { aheadCount: 1, workItems, log: [{ subject: "wip", shortHash: "a1" }] },
      { azureListRemoteBranches: () => Promise.resolve({ branches: ["develop"] }) },
    );
    await flushPromises();
    const card = wrapper.get(".nb-issue");
    expect(card.text()).toContain("ABC-7");
    expect(card.text()).toContain("Retry failed deliveries");
    expect(card.text()).toContain("In Progress");
    expect((wrapper.get('input[placeholder="Pull request title"]').element as HTMLInputElement).value).toBe(
      "ABC-7: Retry failed deliveries",
    );
  });

  test("offers the Jira update once the pull request exists, with its link and number", async () => {
    const appStore = useAppStore();
    const openDialog = vi.spyOn(appStore, "openDialog").mockImplementation(() => {});
    const wrapper = mountWizard(
      { aheadCount: 0, workItems },
      {
        azureListRemoteBranches: () => Promise.resolve({ branches: ["develop"] }),
        azureCreatePullRequest: () =>
          Promise.resolve({
            result: { pullRequestId: 42, url: "https://dev.azure.com/acme/_git/orders/pullrequest/42" },
          }),
        previewJiraWrite: vi.fn(),
        executeJiraWrite: vi.fn(),
      },
    );
    await flushPromises();
    await wrapper.find('input[placeholder="Pull request title"]').setValue("ABC-7: Retry failed deliveries");
    await wrapper.find("button.button:not(.button--ghost)").trigger("click");
    await flushPromises();
    expect(openDialog).toHaveBeenCalledWith(
      "JiraUpdateDialog",
      expect.objectContaining({
        issue: expect.objectContaining({ ref: expect.objectContaining({ issueKey: "ABC-7" }) }),
        pullRequest: {
          url: "https://dev.azure.com/acme/_git/orders/pullrequest/42",
          number: 42,
          title: "ABC-7: Retry failed deliveries",
        },
      }),
    );
  });

  test("a client without Jira writes, or a branch with no issue, gets no Jira prompt", async () => {
    const appStore = useAppStore();
    const openDialog = vi.spyOn(appStore, "openDialog").mockImplementation(() => {});
    const create = () => Promise.resolve({ result: { pullRequestId: 42, url: "https://example.com/pr/42" } });
    for (const options of [{ workItems }, {}]) {
      const wrapper = mountWizard(
        { aheadCount: 0, ...options },
        {
          azureListRemoteBranches: () => Promise.resolve({ branches: ["develop"] }),
          azureCreatePullRequest: create,
          ...("workItems" in options ? {} : { previewJiraWrite: vi.fn() }),
        },
      );
      await flushPromises();
      await wrapper.find('input[placeholder="Pull request title"]').setValue("Title");
      await wrapper.find("button.button:not(.button--ghost)").trigger("click");
      await flushPromises();
      wrapper.unmount();
    }
    expect(openDialog).not.toHaveBeenCalled();
  });
});

describe("PrePrWorkspaceView — a branch linked to a GitHub issue of another repository", () => {
  const item = (status: "open" | "closed") => ({
    ref: {
      connectionId: "gh-a",
      issueId: "5001",
      repository: "acme/other-repo",
      number: 12,
      origin: "https://github.com",
    },
    summary: "Stored title",
    status,
  });
  const liveIssue = (state: "open" | "closed") => ({
    provider: "github",
    connectionId: "gh-a",
    repository: "acme/other-repo",
    id: "5001",
    number: 12,
    title: "Live title",
    state,
    url: "https://github.com/acme/other-repo/issues/12",
    updatedAt: "2026-01-01T00:00:00Z",
  });
  const search = (state: "open" | "closed" = "open") =>
    vi.fn(() => Promise.resolve({ issues: [liveIssue(state)], partial: false, exact: true }));
  const mountLinked = (status: "open" | "closed", api: Record<string, unknown> = {}) =>
    mountWizard(
      { githubWorkItems: [item(status)] },
      { searchGitHubIssues: search(status), updateGitHubIssue: vi.fn(), unlinkGitHubIssue: vi.fn(), ...api },
    );
  const button = (wrapper: ReturnType<typeof mountLinked>, label: string) =>
    wrapper.findAll("button").find((candidate) => candidate.text().includes(label));

  test("shows the issue with its repository, the live title and its state", async () => {
    const wrapper = mountLinked("open");
    await flushPromises();
    const card = wrapper.get(".nb-issue--github");
    expect(card.text()).toContain("acme/other-repo#12");
    expect(card.text()).toContain("Live title");
    expect(card.get("[data-github-state]").attributes("data-github-state")).toBe("open");
    expect(card.get("a").attributes("href")).toBe("https://github.com/acme/other-repo/issues/12");
  });

  test("reads an issue linked after the pane opened", async () => {
    const searchGitHubIssues = search("open");
    const wrapper = mountWizard({}, { searchGitHubIssues, updateGitHubIssue: vi.fn(), unlinkGitHubIssue: vi.fn() });
    await flushPromises();
    expect(wrapper.find(".nb-issue--github").exists()).toBe(false);
    const appStore = useAppStore();
    appStore.payload = buildPayload({ githubWorkItems: [item("open")] });
    await flushPromises();
    expect(wrapper.get(".nb-issue--github").text()).toContain("Live title");
  });

  test("keeps the stored title when the background read fails", async () => {
    const wrapper = mountLinked("open", { searchGitHubIssues: () => Promise.reject(new Error("offline")) });
    await flushPromises();
    expect(wrapper.get(".nb-issue--github").text()).toContain("Stored title");
    const titles = useNotificationStore().sessions.flatMap((session) => session.events.map((event) => event.title));
    expect(titles.filter((title) => /GitHub issue/.test(title))).toEqual([]);
  });

  test("Open in inbox hands the issue to the navigation store", async () => {
    const appStore = useAppStore();
    const activate = vi.spyOn(appStore, "activateWorkspace").mockResolvedValue(undefined as never);
    const wrapper = mountLinked("open");
    await flushPromises();
    await button(wrapper, "Open in inbox")!.trigger("click");
    await flushPromises();
    expect(activate).toHaveBeenCalledWith("ws-gh-inbox");
    expect(useGitHubIssuesNavigation().request).toMatchObject({
      workspaceId: "ws-gh-inbox",
      issue: { repository: "acme/other-repo", number: 12 },
    });
  });

  test.each([
    ["a browser session", false, true, false],
    ["a phone on an older desktop", true, false, false],
    ["a paired phone", true, true, true],
  ])("offers closing a linked issue to %s", async (_name, mobile, capable, offered) => {
    if (mobile) vi.stubGlobal("StridetermHost", { postMessage: vi.fn() });
    onTestFinished(() => void vi.unstubAllGlobals());
    const appStore = useAppStore();
    appStore.isRemoteTransport = true;
    const wrapper = mountLinked("open", { isRemote: true });
    appStore.payload = {
      ...appStore.payload!,
      meta: { capabilities: { mobileRepositoryActions: capable } },
    } as never;
    await flushPromises();
    expect(Boolean(button(wrapper, "Close as not planned"))).toBe(offered);
  });

  test("closing as not planned asks first, then sends the reason and shows the busy state", async () => {
    let finish: (value: unknown) => void = () => {};
    const updateGitHubIssue = vi.fn(() => new Promise((resolve) => (finish = resolve)));
    const linkGitHubIssue = vi.fn(() => Promise.resolve({ ok: true }));
    const wrapper = mountLinked("open", { updateGitHubIssue, linkGitHubIssue });
    await flushPromises();
    await button(wrapper, "Close as not planned")!.trigger("click");
    expect(updateGitHubIssue).not.toHaveBeenCalled();
    expect(wrapper.get(".nb-issue--github").text()).toContain("Close acme/other-repo#12 as not planned?");
    await wrapper.get('[data-testid="github-issue-confirm"]').trigger("click");
    await flushPromises();
    expect(updateGitHubIssue).toHaveBeenCalledWith(
      expect.objectContaining({
        repository: "acme/other-repo",
        number: 12,
        issueId: "5001",
        action: "close",
        reason: "not_planned",
      }),
    );
    expect(button(wrapper, "Closing…")!.attributes("disabled")).toBeDefined();
    finish({ state: "updated", issue: { ...liveIssue("closed"), closeReason: "not_planned" } });
    await flushPromises();
    expect(wrapper.get("[data-github-state]").attributes("data-github-state")).toBe("closed");
    expect(linkGitHubIssue).toHaveBeenCalledWith({
      workspaceId: "ws-review",
      ref: { connectionId: "gh-a", issueId: "5001", repository: "acme/other-repo", number: 12 },
    });
  });

  test("a closed issue offers Reopen and no close action", async () => {
    const wrapper = mountLinked("closed");
    await flushPromises();
    expect(button(wrapper, "Reopen")).toBeTruthy();
    expect(button(wrapper, "Close as completed")).toBeUndefined();
    const open = mountLinked("open");
    await flushPromises();
    expect(button(open, "Reopen")).toBeUndefined();
  });

  test("a remote client without issue writes has no state control", async () => {
    const wrapper = mountWizard(
      { githubWorkItems: [item("open")] },
      { searchGitHubIssues: search(), unlinkGitHubIssue: undefined },
    );
    await flushPromises();
    expect(button(wrapper, "Close as")).toBeUndefined();
    expect(button(wrapper, "Reopen")).toBeUndefined();
    expect(button(wrapper, "Unlink")).toBeUndefined();
  });

  test("Unlink sends the origin and the reference of the issue", async () => {
    const unlinkGitHubIssue = vi.fn(() => Promise.resolve({ ok: true }));
    const wrapper = mountLinked("open", { unlinkGitHubIssue });
    await flushPromises();
    await button(wrapper, "Unlink")!.trigger("click");
    await flushPromises();
    expect(unlinkGitHubIssue).toHaveBeenCalledWith({
      workspaceId: "ws-review",
      ref: { connectionId: "gh-a", issueId: "5001", repository: "acme/other-repo", number: 12 },
      origin: "https://github.com",
    });
  });

  test("shows the GitHub status of the freshly read open issue in the state badge", async () => {
    const searchGitHubIssues = vi.fn(() =>
      Promise.resolve({
        issues: [{ ...liveIssue("open"), status: { name: "In progress", category: "started" } }],
        partial: false,
        exact: true,
      }),
    );
    const wrapper = mountLinked("open", { searchGitHubIssues });
    await flushPromises();
    const badge = wrapper.get(".nb-issue__state");
    expect(badge.text()).toBe("In progress");
    expect(badge.attributes("data-github-state")).toBe("open");
    expect(badge.attributes("data-github-status-category")).toBe("started");
    expect(badge.attributes("title")).toBe("Status on GitHub: In progress (open)");
  });

  describe("issue statuses", () => {
    const statuses = [
      { id: "S1", name: "In progress", category: "started", closes: false },
      { id: "S2", name: "Done", category: "completed", closes: true, stateReason: "completed" },
      { id: "S3", name: "Duplicate", category: "duplicate", closes: true, stateReason: "duplicate" },
    ];
    const withStatus = () =>
      vi.fn(() =>
        Promise.resolve({
          issues: [{ ...liveIssue("open"), status: { name: "In progress", category: "started" } }],
          partial: false,
          exact: true,
        }),
      );
    const mountStatuses = (api: Record<string, unknown> = {}) =>
      mountLinked("open", {
        searchGitHubIssues: withStatus(),
        githubIssueFilterOptions: vi.fn(() => Promise.resolve({ labels: [], milestones: [], users: [], statuses })),
        setGitHubIssueStatus: vi.fn(),
        ...api,
      });
    const selectButton = (wrapper: ReturnType<typeof mountLinked>) => wrapper.find('button[aria-label="Issue status"]');
    const optionLabels = async (wrapper: ReturnType<typeof mountLinked>) => {
      await selectButton(wrapper).trigger("click");
      const labels = Array.from(document.querySelectorAll(".custom-select__option")).map((item) =>
        item.textContent?.trim(),
      );
      await selectButton(wrapper).trigger("click");
      return labels;
    };
    const choose = async (wrapper: ReturnType<typeof mountLinked>, label: string) => {
      await selectButton(wrapper).trigger("click");
      const option = Array.from(document.querySelectorAll<HTMLElement>(".custom-select__option")).find((item) =>
        item.textContent?.includes(label),
      )!;
      option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      await flushPromises();
    };

    test("offers a picker without Duplicate in place of Close and Reopen", async () => {
      const wrapper = mountStatuses();
      await flushPromises();
      expect(selectButton(wrapper).text()).toBe("In progress");
      expect(await optionLabels(wrapper)).toEqual(["In progress", "Done"]);
      await selectButton(wrapper).trigger("click");
      expect(document.querySelector(".custom-select__option--selected")?.textContent?.trim()).toBe("In progress");
      await selectButton(wrapper).trigger("click");
      expect(button(wrapper, "Close as completed")).toBeUndefined();
      expect(button(wrapper, "Reopen")).toBeUndefined();
    });

    test("keeps Close and Reopen without statuses or without the status write", async () => {
      for (const api of [
        { githubIssueFilterOptions: vi.fn(() => Promise.resolve({ labels: [], milestones: [], users: [] })) },
        { githubIssueFilterOptions: vi.fn(() => Promise.reject(new Error("offline"))) },
        { setGitHubIssueStatus: undefined },
      ]) {
        const wrapper = mountStatuses(api);
        await flushPromises();
        expect(selectButton(wrapper).exists()).toBe(false);
        expect(button(wrapper, "Close as completed")).toBeTruthy();
        wrapper.unmount();
      }
    });

    test("a closing status asks first, then writes, shows the busy label and keeps the stored link to the backend", async () => {
      let finish: (value: unknown) => void = () => {};
      const setGitHubIssueStatus = vi.fn(() => new Promise((resolve) => (finish = resolve)));
      const linkGitHubIssue = vi.fn();
      const wrapper = mountStatuses({ setGitHubIssueStatus, linkGitHubIssue });
      await flushPromises();
      await choose(wrapper, "Done");
      expect(setGitHubIssueStatus).not.toHaveBeenCalled();
      expect(wrapper.get(".nb-issue--github").text()).toContain('to "Done"');
      await wrapper.get('[data-testid="github-issue-status-confirm"]').trigger("click");
      await flushPromises();
      expect(setGitHubIssueStatus).toHaveBeenCalledWith({
        connectionId: "gh-a",
        repository: "acme/other-repo",
        number: 12,
        issueId: "5001",
        expectedUpdatedAt: "2026-01-01T00:00:00Z",
        statusId: "S2",
      });
      expect(selectButton(wrapper).text()).toBe("Changing status…");
      expect(selectButton(wrapper).attributes("disabled")).toBeDefined();
      finish({
        state: "confirmed",
        issue: { ...liveIssue("closed"), status: { name: "Done", category: "completed" } },
      });
      await flushPromises();
      expect(wrapper.get("[data-github-state]").attributes("data-github-state")).toBe("closed");
      expect(linkGitHubIssue).not.toHaveBeenCalled();
    });

    test("an open status is written without a question, and a failure ends in an error toast", async () => {
      const setGitHubIssueStatus = vi.fn(() => Promise.reject(new Error("Forbidden")));
      const wrapper = mountStatuses({
        setGitHubIssueStatus,
        githubIssueFilterOptions: vi.fn(() =>
          Promise.resolve({
            labels: [],
            milestones: [],
            users: [],
            statuses: [{ id: "S0", name: "Backlog", category: "backlog", closes: false }, ...statuses],
          }),
        ),
      });
      await flushPromises();
      await choose(wrapper, "Backlog");
      expect(setGitHubIssueStatus).toHaveBeenCalledWith(expect.objectContaining({ statusId: "S0" }));
      const notifications = useNotificationStore();
      expect(notifications.sessions.flatMap((session) => session.events.map((event) => event.title))).toContain(
        "Could not change the status of the GitHub issue",
      );
    });
  });

  test("a failed write ends in an error toast", async () => {
    const updateGitHubIssue = vi.fn(() => Promise.reject(new Error("Forbidden")));
    const wrapper = mountLinked("open", { updateGitHubIssue });
    await flushPromises();
    await button(wrapper, "Close as completed")!.trigger("click");
    await wrapper.get('[data-testid="github-issue-confirm"]').trigger("click");
    await flushPromises();
    const notifications = useNotificationStore();
    expect(notifications.sessions.flatMap((session) => session.events.map((event) => event.title))).toContain(
      "Could not close the GitHub issue",
    );
    expect(wrapper.get("[data-github-state]").attributes("data-github-state")).toBe("open");
  });
});
