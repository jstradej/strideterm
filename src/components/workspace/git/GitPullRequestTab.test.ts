import { beforeEach, describe, expect, test, vi, onTestFinished } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { reactive } from "vue";
import { mount, flushPromises } from "@vue/test-utils";

const createPullRequest = vi.fn();
const jiraApi = {
  previewJiraWrite: vi.fn(),
  executeJiraWrite: vi.fn(),
  searchJiraIssues: vi.fn(),
  getJiraIssue: vi.fn(),
  previewGitHubStackBase: vi.fn(),
  searchGitHubPullRequests: vi.fn(),
  lookupGitHubPullRequest: vi.fn(),
  changeGitHubWorkspacePullRequest: vi.fn(),
  githubListRemoteBranches: vi.fn(),
  githubGetPullRequestTemplate: vi.fn(),
  githubUpdatePullRequestLabels: vi.fn(),
  githubUpdatePullRequestAssignees: vi.fn(),
  githubRequestPullRequestReviewer: vi.fn(),
  discardOperation: vi.fn(),
};
const appStore = {
  payload: {
    appState: {
      workspaces: [
        {
          id: "ws1",
          profileId: "default",
          githubWorkItems: [
            {
              ref: {
                connectionId: "conn-1",
                issueId: "50",
                repository: "acme/repo",
                number: 12,
                origin: "https://github.com",
              },
              summary: "Same repository",
              status: "open",
            },
            {
              ref: {
                connectionId: "conn-1",
                issueId: "51",
                repository: "acme/other",
                number: 8,
                origin: "https://github.com",
              },
              summary: "Other repository",
              status: "open",
            },
            {
              ref: {
                connectionId: "ghes",
                issueId: "50",
                repository: "acme/repo",
                number: 12,
                origin: "https://github.example.com",
              },
              summary: "Other server",
              status: "open",
            },
          ],
          workItems: [
            {
              ref: { provider: "jira", connectionId: "jira-1", issueId: "100", issueKey: "ENG-1" },
              summary: "Example",
              ownIdentity: { displayName: "Alice" },
            },
          ],
        },
      ],
    },
  },
  myActiveProfileId: "default",
  getApi: () => jiraApi,
  adoptPayload: vi.fn(),
};

vi.mock("../../../stores/git-ui.js", () => ({
  useGitUiStore: () => ({
    createPullRequest,
    remoteBranches: [],
    remoteBranchesLoading: false,
    listRemoteBranches: vi.fn(),
    getActiveRoot: () => "/repo",
  }),
}));
vi.mock("../../../stores/app.js", () => ({ useAppStore: () => appStore }));

vi.mock("../../../lib/renderer-log.js", () => ({ rlog: vi.fn() }));

import GitPullRequestTab from "./GitPullRequestTab.vue";
import { jiraWriteExecuteSchema, jiraWritePreviewSchema } from "../../../../electron/backend/ipc-schemas.js";
import CustomSelect from "../../common/CustomSelect.vue";
import { rlog } from "../../../lib/renderer-log.js";

function mountTab(
  gitUi: Record<string, unknown>,
  withRoutes = false,
  snapshot: Record<string, unknown> = {},
  github?: { githubRepository: string; githubRepositoryUrl: string },
) {
  return mount(GitPullRequestTab, {
    props: {
      workspaceId: "ws1",
      snapshot: {
        branch: withRoutes ? "feature/ENG-1" : "feature/x",
        aheadCount: 0,
        upstream: "origin/feature/x",
        dirty: false,
        branchNames: [],
        ...snapshot,
      },
      gitUi,
      baseBranch: "main",
      reviewProvider: "azure-devops",
      reviewConnectionId: "conn-1",
      activeConnectionId: "conn-1",
      activeConnectionLabel: "Azure — org/project",
      ...github,
      jiraRoutes: withRoutes
        ? [
            {
              connectionId: "jira-1",
              label: "Engineering",
              webUrl: "https://jira.example/jira",
              issueKeyPrefixes: ["ENG"],
            },
          ]
        : [],
    },
  });
}

async function fillAndSubmit(wrapper: ReturnType<typeof mountTab>) {
  const inputs = wrapper.findAll("input.git-pr-form__input");
  await inputs[1].setValue("My PR title");
  await wrapper.find(".git-operation-actions button").trigger("click");
  await flushPromises();
}

beforeEach(() => setActivePinia(createPinia()));

test("finds open GitHub PR candidates on demand for the local and target branches", async () => {
  const valid = {
    number: 42,
    title: "Existing PR",
    repository: "Acme/Repo",
    webUrl: "https://github.com/Acme/Repo/pull/42",
  };
  jiraApi.searchGitHubPullRequests.mockResolvedValueOnce({
    partial: false,
    items: [valid, { ...valid, number: 43, webUrl: "https://other.example/Acme/Repo/pull/43" }],
  });
  const wrapper = mountTab(
    reactive({ lastResult: null }),
    false,
    {},
    { githubRepository: "Acme/Repo", githubRepositoryUrl: "https://github.com/Acme/Repo" },
  );
  await wrapper.setProps({
    githubTrackingSource: { repository: "Contributor/Repo", branch: "remote-feature" },
  } as Parameters<typeof wrapper.setProps>[0]);
  expect(jiraApi.searchGitHubPullRequests).not.toHaveBeenCalled();
  const search = wrapper.findAll("button").find((button) => button.text() === "Find open PRs for these branches")!;
  await search.trigger("click");
  await flushPromises();
  expect(jiraApi.searchGitHubPullRequests).toHaveBeenCalledExactlyOnceWith({
    connectionId: "conn-1",
    repository: "Acme/Repo",
    query: "",
    state: "open",
    head: "remote-feature",
    base: "main",
  });
  const lookup = {
    ...valid,
    state: "open",
    sourceBranch: "remote-feature",
    targetBranch: "main",
    sourceRepository: "contributor/Repo",
  };
  jiraApi.lookupGitHubPullRequest
    .mockResolvedValueOnce({ ...lookup, targetBranch: "release" })
    .mockResolvedValueOnce({ ...lookup, sourceRepository: "other/Repo" })
    .mockResolvedValueOnce(lookup);
  const candidate = wrapper.findAll("button").find((button) => button.text() === "PR #42 · Existing PR")!;
  expect(wrapper.find('a[href="https://github.com/Acme/Repo/pull/42"]').exists()).toBe(false);
  expect(wrapper.text()).not.toContain("PR #43");
  expect(wrapper.text()).toContain("Showing partial search results.");
  await candidate.trigger("click");
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain("no longer matches");
  expect(wrapper.find('a[href="https://github.com/Acme/Repo/pull/42"]').exists()).toBe(false);
  await candidate.trigger("click");
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain("tracking remote");
  expect(wrapper.find('a[href="https://github.com/Acme/Repo/pull/42"]').exists()).toBe(false);
  await candidate.trigger("click");
  await flushPromises();
  expect(jiraApi.lookupGitHubPullRequest).toHaveBeenLastCalledWith({
    connectionId: "conn-1",
    repository: "Acme/Repo",
    reference: valid.webUrl,
  });
  expect(wrapper.text()).toContain("Source contributor/Repo:remote-feature");
  expect(wrapper.get('a[href="https://github.com/Acme/Repo/pull/42"]').text()).toBe("Open verified PR on GitHub");
  await wrapper.setProps({ snapshot: { branch: "feature/other" } } as Parameters<typeof wrapper.setProps>[0]);
  expect(wrapper.find('a[href="https://github.com/Acme/Repo/pull/42"]').exists()).toBe(false);
  expect(createPullRequest).not.toHaveBeenCalled();
  wrapper.unmount();
});

test("searches another GitHub remote without changing the configured PR target", async () => {
  jiraApi.searchGitHubPullRequests.mockReset();
  jiraApi.searchGitHubPullRequests
    .mockResolvedValueOnce({
      partial: false,
      items: [
        {
          number: 2,
          title: "Fork PR",
          repository: "contributor/Repo",
          webUrl: "https://github.com/contributor/Repo/pull/2",
        },
      ],
    })
    .mockResolvedValueOnce({
      partial: false,
      items: [
        { number: 42, title: "Upstream PR", repository: "Acme/Repo", webUrl: "https://github.com/Acme/Repo/pull/42" },
      ],
    });
  const wrapper = mountTab(
    reactive({ lastResult: null }),
    false,
    {},
    { githubRepository: "contributor/Repo", githubRepositoryUrl: "https://github.com/contributor/Repo" },
  );
  await wrapper.setProps({
    githubTrackingSource: { repository: "contributor/Repo", branch: "remote-feature" },
    githubSearchRepositories: [
      { value: "contributor/Repo", label: "contributor/Repo · origin" },
      { value: "Acme/Repo", label: "Acme/Repo · upstream" },
    ],
  } as Parameters<typeof wrapper.setProps>[0]);
  const search = wrapper.findAll("button").find((button) => button.text() === "Find open PRs for these branches")!;
  await search.trigger("click");
  await flushPromises();
  expect(wrapper.text()).toContain("Fork PR");
  await wrapper.get('button[aria-label="Search target repository"]').trigger("click");
  const option = [
    ...document.querySelectorAll<HTMLElement>('[aria-label="Search target repository"] [role="option"]'),
  ].find((entry) => entry.textContent?.trim() === "Acme/Repo · upstream")!;
  option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  await flushPromises();
  expect(wrapper.text()).not.toContain("Fork PR");
  await search.trigger("click");
  await flushPromises();
  expect(jiraApi.searchGitHubPullRequests).toHaveBeenLastCalledWith({
    connectionId: "conn-1",
    repository: "Acme/Repo",
    query: "",
    state: "open",
    head: "remote-feature",
    base: "main",
  });
  const result = wrapper.findAll("button").find((button) => button.text() === "PR #42 · Upstream PR")!;
  jiraApi.lookupGitHubPullRequest.mockResolvedValueOnce({
    number: 42,
    repository: "Acme/Repo",
    state: "open",
    sourceBranch: "remote-feature",
    targetBranch: "main",
    sourceRepository: "contributor/Repo",
    webUrl: "https://github.com/Acme/Repo/pull/42",
  });
  await result.trigger("click");
  await flushPromises();
  expect(wrapper.get('a[href="https://github.com/Acme/Repo/pull/42"]').text()).toBe("Open verified PR on GitHub");
  expect(wrapper.text()).toContain("GitHub connection: Azure — org/project · contributor/Repo");
  jiraApi.changeGitHubWorkspacePullRequest.mockResolvedValueOnce(appStore.payload);
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Link pull request")!
    .trigger("click");
  await flushPromises();
  expect(jiraApi.changeGitHubWorkspacePullRequest).toHaveBeenLastCalledWith({
    action: "link",
    workspaceId: "ws1",
    rootPath: "/repo",
    target: { connectionId: "conn-1", origin: "https://github.com", repository: "Acme/Repo", number: 42 },
    sourceRepository: "contributor/Repo",
    sourceBranch: "remote-feature",
    targetBranch: "main",
  });
  expect(appStore.adoptPayload).toHaveBeenLastCalledWith(appStore.payload);
  wrapper.unmount();
});

test("offers to verify a saved PR again after the connection changes", async () => {
  const wrapper = mountTab(reactive({ lastResult: null }));
  const target = { connectionId: "conn-1", origin: "https://github.com", repository: "acme/repo", number: 42 };
  await wrapper.setProps({
    savedGitHubPrLink: {
      ...target,
      rootPath: "/repo",
      sourceRepository: "contributor/repo",
      sourceBranch: "feature",
      targetBranch: "main",
      draft: true,
      state: "open",
      requiresVerification: true,
    },
  } as Parameters<typeof wrapper.setProps>[0]);
  expect(wrapper.find('a[href="https://github.com/acme/repo/pull/42"]').exists()).toBe(false);
  jiraApi.changeGitHubWorkspacePullRequest.mockResolvedValueOnce(appStore.payload);
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Verify pull request")!
    .trigger("click");
  await flushPromises();
  expect(jiraApi.changeGitHubWorkspacePullRequest).toHaveBeenLastCalledWith({
    action: "refresh",
    workspaceId: "ws1",
    rootPath: "/repo",
    target,
  });
  wrapper.unmount();
});

test("shows a failed copy of the linked PR link and writes it to the log", async () => {
  const writeText = vi.fn().mockRejectedValue(new Error("Clipboard access denied"));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  vi.mocked(rlog).mockClear();
  const wrapper = mountTab(reactive({ lastResult: null }));
  await wrapper.setProps({
    linkedGitHubPr: { number: 42, status: "open", webUrl: "https://github.com/acme/repo/pull/42" },
  } as Parameters<typeof wrapper.setProps>[0]);
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Copy link")!
    .trigger("click");
  await flushPromises();
  expect(writeText).toHaveBeenCalledWith("https://github.com/acme/repo/pull/42");
  expect(wrapper.text()).toContain("Clipboard access denied");
  expect(rlog).toHaveBeenCalledWith("warn", "Could not copy the pull request link", {
    workspaceId: "ws1",
    message: "Clipboard access denied",
  });
  wrapper.unmount();
});

describe("GitPullRequestTab — when a PR can be created", () => {
  test.each([
    ["alice", "Alice"],
    ["acme/platform", "Acme/platform"],
  ])("requests review from %s separately after pull request creation", async (login, canonical) => {
    const pullRequestUrl = "https://github.com/acme/repo/pull/42";
    createPullRequest.mockResolvedValueOnce({ result: { ok: true, pullRequestId: 42, url: pullRequestUrl } });
    jiraApi.githubRequestPullRequestReviewer
      .mockResolvedValueOnce({
        kind: "preview",
        repository: "acme/repo",
        number: 42,
        account: "operator",
        reviewer: canonical,
        confirmation: "preview",
      })
      .mockResolvedValueOnce({ kind: "applied", reviewer: canonical });
    const wrapper = mountTab(
      reactive({ lastResult: null }),
      false,
      {},
      { githubRepository: "acme/repo", githubRepositoryUrl: "https://github.com/acme/repo" },
    );
    await fillAndSubmit(wrapper);
    const card = wrapper
      .findAll("details")
      .find((detail) => detail.get("summary").text() === "Request a GitHub review")!;
    await card.get("input").setValue(login);
    await card.get("form").trigger("submit");
    await flushPromises();
    expect(card.text()).toContain("acme/repo #42 · operator");
    expect(card.text()).toContain(canonical);
    await card.get("form").trigger("submit");
    await flushPromises();
    expect(jiraApi.githubRequestPullRequestReviewer).toHaveBeenLastCalledWith({
      workspaceId: "ws1",
      rootPath: "/repo",
      connectionId: "conn-1",
      pullRequestUrl,
      reviewer: login,
      confirmation: "preview",
    });
    expect(card.text()).toContain(`Review requested from ${login}.`);
    expect(createPullRequest).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  test("adds assignees separately from PR creation and labels", async () => {
    const pullRequestUrl = "https://github.com/acme/repo/pull/42";
    createPullRequest.mockResolvedValueOnce({ result: { ok: true, pullRequestId: 42, url: pullRequestUrl } });
    jiraApi.githubUpdatePullRequestAssignees
      .mockResolvedValueOnce({
        kind: "preview",
        repository: "acme/repo",
        number: 42,
        account: "operator",
        assignees: ["alice"],
        confirmation: "preview",
      })
      .mockResolvedValueOnce({ kind: "applied", assignees: ["alice"] });
    const wrapper = mountTab(
      reactive({ lastResult: null }),
      false,
      {},
      { githubRepository: "acme/repo", githubRepositoryUrl: "https://github.com/acme/repo" },
    );
    await fillAndSubmit(wrapper);
    const card = wrapper.findAll("details").find((detail) => detail.get("summary").text() === "Add GitHub assignees")!;
    await card.get("textarea").setValue("alice");
    await card.get("form").trigger("submit");
    await flushPromises();
    expect(card.text()).toContain("acme/repo #42 · operator");
    expect(card.text()).toContain("Confirm assignees");
    await card.get("form").trigger("submit");
    await flushPromises();
    expect(jiraApi.githubUpdatePullRequestAssignees).toHaveBeenLastCalledWith({
      workspaceId: "ws1",
      rootPath: "/repo",
      connectionId: "conn-1",
      pullRequestUrl,
      assignees: ["alice"],
      confirmation: "preview",
    });
    expect(card.text()).toContain("Assignees added.");
    expect(jiraApi.githubUpdatePullRequestLabels).not.toHaveBeenCalled();
    expect(createPullRequest).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  test("confirms labels as a separate step on the created pull request", async () => {
    const url = "https://github.com/acme/repo/pull/42";
    createPullRequest.mockResolvedValueOnce({ result: { ok: true, pullRequestId: 42, url } });
    jiraApi.githubUpdatePullRequestLabels
      .mockResolvedValueOnce({
        kind: "preview",
        repository: "acme/repo",
        number: 42,
        account: "operator",
        labels: ["bug"],
        confirmation: "preview",
      })
      .mockResolvedValueOnce({ kind: "applied", labels: ["bug"] });
    const wrapper = mountTab(
      reactive({ lastResult: null }),
      false,
      {},
      { githubRepository: "acme/repo", githubRepositoryUrl: "https://github.com/acme/repo" },
    );
    await fillAndSubmit(wrapper);
    const card = wrapper.get("details");
    await card.get("textarea").setValue("bug");
    expect(jiraApi.githubUpdatePullRequestLabels).not.toHaveBeenCalled();
    await card.get("form").trigger("submit");
    await flushPromises();
    expect(card.text()).toContain("acme/repo #42 · operator");
    await card.get("form").trigger("submit");
    await flushPromises();
    expect(jiraApi.githubUpdatePullRequestLabels).toHaveBeenLastCalledWith({
      workspaceId: "ws1",
      rootPath: "/repo",
      connectionId: "conn-1",
      pullRequestUrl: url,
      labels: ["bug"],
      confirmation: "preview",
    });
    expect(card.text()).toContain("Labels applied.");
    expect(createPullRequest).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  test("inserts a repository template on request and keeps text typed while a request is pending", async () => {
    const wrapper = mountTab(
      reactive({ lastResult: null }),
      false,
      {},
      { githubRepository: "acme/repo", githubRepositoryUrl: "https://github.com/acme/repo" },
    );
    const template = { path: "pull_request_template.md", body: "## Summary\n" };
    jiraApi.githubGetPullRequestTemplate.mockResolvedValueOnce({ template });
    const button = wrapper.findAll("button").find((candidate) => candidate.text() === "Use repository template")!;
    expect(jiraApi.githubGetPullRequestTemplate).not.toHaveBeenCalled();
    await button.trigger("click");
    await flushPromises();
    expect(wrapper.get("textarea").element.value).toBe(template.body);
    expect(button.attributes("disabled")).toBeDefined();
    await wrapper.get("textarea").setValue("");
    let reply!: (result: { template: typeof template }) => void;
    jiraApi.githubGetPullRequestTemplate.mockReturnValueOnce(
      new Promise((resolve) => {
        reply = resolve;
      }),
    );
    await button.trigger("click");
    await wrapper.get("textarea").setValue("My description");
    reply({ template });
    await flushPromises();
    expect(wrapper.get("textarea").element.value).toBe("My description");
    wrapper.unmount();
  });

  test("loads only the selected named template when multiple templates are available", async () => {
    const path = ".github/PULL_REQUEST_TEMPLATE/bug.md";
    jiraApi.githubGetPullRequestTemplate
      .mockResolvedValueOnce({
        template: { path: "pull_request_template.md", body: "## Default" },
        alternatives: { paths: [path], partial: false },
      })
      .mockResolvedValueOnce({ template: { path, body: "## Bug report" } });
    const wrapper = mountTab(
      reactive({ lastResult: null }),
      false,
      {},
      { githubRepository: "acme/repo", githubRepositoryUrl: "https://github.com/acme/repo" },
    );
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Use repository template")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.get("textarea").element.value).toBe("");
    expect(jiraApi.githubGetPullRequestTemplate).toHaveBeenLastCalledWith(
      expect.objectContaining({ includeAlternatives: true }),
    );
    await wrapper.get('button[aria-label="Pull request template"]').trigger("click");
    const option = [
      ...document.querySelectorAll<HTMLElement>('[aria-label="Pull request template"] [role="option"]'),
    ].find((entry) => entry.textContent?.trim() === path);
    expect(option).toBeDefined();
    option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Insert template")!
      .trigger("click");
    await flushPromises();
    expect(jiraApi.githubGetPullRequestTemplate).toHaveBeenLastCalledWith(
      expect.objectContaining({ templatePath: path }),
    );
    expect(wrapper.get("textarea").element.value).toBe("## Bug report");
    wrapper.unmount();
  });

  test("opens the verification link and clears the durable request only on explicit action", async () => {
    const url = "https://github.com/acme/repo/pull/42";
    createPullRequest.mockResolvedValueOnce({
      result: { ok: false, summary: "GitHub did not confirm creation.", url, operationId: "op-create" },
    });
    jiraApi.discardOperation.mockResolvedValueOnce(true);
    const wrapper = mountTab(
      reactive({ lastResult: null }),
      false,
      {},
      { githubRepository: "acme/repo", githubRepositoryUrl: "https://github.com/acme/repo" },
    );
    await fillAndSubmit(wrapper);
    expect(wrapper.get(`a[href="${url}"]`).text()).toBe("Check on GitHub");
    const confirm = wrapper.findAll("button").find((button) => button.text().includes("allow creating the PR again"));
    expect(jiraApi.discardOperation).not.toHaveBeenCalled();
    await confirm?.trigger("click");
    await flushPromises();
    expect(jiraApi.discardOperation).toHaveBeenCalledExactlyOnceWith("op-create");
    expect(createPullRequest).toHaveBeenCalledOnce();
    expect(wrapper.find(`a[href="${url}"]`).exists()).toBe(false);
    wrapper.unmount();
  });

  test("selects an upstream branch and submits its confirmed tracking source", async () => {
    jiraApi.githubListRemoteBranches.mockResolvedValueOnce({ branches: ["trunk"] });
    const wrapper = mountTab(
      reactive({ lastResult: null }),
      false,
      {},
      { githubRepository: "contributor/Repo", githubRepositoryUrl: "https://github.com/contributor/Repo" },
    );
    await wrapper.setProps({
      githubTrackingSource: { repository: "contributor/Repo", branch: "remote-feature" },
      githubSearchRepositories: [
        { value: "contributor/Repo", label: "contributor/Repo · origin" },
        { value: "Acme/Repo", label: "Acme/Repo · upstream" },
      ],
    } as Parameters<typeof wrapper.setProps>[0]);
    const selectOption = async (label: string, value: string) => {
      await wrapper.get(`button[aria-label="${label}"]`).trigger("click");
      const option = [...document.querySelectorAll<HTMLElement>(`[aria-label="${label}"] [role="option"]`)].find(
        (entry) => entry.textContent?.trim() === value,
      );
      expect(option).toBeDefined();
      option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await flushPromises();
    };
    await selectOption("PR target repository", "Acme/Repo · upstream");
    const githubForkTarget = {
      repository: "Acme/Repo",
      sourceRepository: "contributor/Repo",
      sourceBranch: "remote-feature",
    };
    expect(jiraApi.githubListRemoteBranches).toHaveBeenLastCalledWith({
      workspaceId: "ws1",
      rootPath: "/repo",
      githubForkTarget,
    });
    expect(wrapper.get<HTMLInputElement>("input.git-pr-form__input").element.value).toBe(
      "contributor/Repo:remote-feature",
    );
    await selectOption("Target branch", "trunk");
    await fillAndSubmit(wrapper);
    expect(createPullRequest).toHaveBeenLastCalledWith(
      "ws1",
      "github",
      expect.objectContaining({
        githubForkTarget,
        sourceBranch: "feature/x",
        targetBranch: "trunk",
        isDraft: true,
      }),
    );
    wrapper.unmount();
  });

  test.each([
    ["", "", "Details"],
    ["Same repository", "Fixes #12", "Details\n\nFixes #12"],
    ["Other repository", "Fixes acme/other#8", "Details\n\nFixes acme/other#8"],
  ])("previews and submits the optional GitHub issue keyword (%s)", async (choice, line, description) => {
    createPullRequest.mockResolvedValue(undefined);
    const wrapper = mountTab(
      reactive({ lastResult: null }),
      false,
      {},
      {
        githubRepository: "Acme/Repo",
        githubRepositoryUrl: "https://github.com/Acme/Repo",
      },
    );
    await wrapper.get("textarea").setValue("Details");
    const select = wrapper.get('button[aria-label="Close a linked GitHub issue"]');
    await select.trigger("click");
    const options = [...document.querySelectorAll('[aria-label="Close a linked GitHub issue"] [role="option"]')];
    expect(options).toHaveLength(3);
    expect(options.some((item) => item.textContent?.includes("Other server"))).toBe(false);
    if (choice) {
      const option = options.find((item) => item.textContent?.trim().endsWith(choice));
      expect(option).toBeDefined();
      option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await wrapper.vm.$nextTick();
      expect(wrapper.get("code").text()).toBe(line);
      expect(wrapper.text()).toContain("default branch");
    } else {
      await select.trigger("click");
    }
    await fillAndSubmit(wrapper);
    const payload = createPullRequest.mock.lastCall?.[2];
    expect(payload.description).toBe(description);
    expect(payload.expectedGitHubRepositoryUrl).toBe("https://github.com/Acme/Repo");
  });

  // The provider opens the PR from the branch on the remote: a pushed branch (0 ahead of its upstream) is the
  // ready state, and unpushed commits would silently be left out of the PR.
  test("a published, fully pushed branch can create a PR", async () => {
    const wrapper = mountTab(reactive({ lastResult: null }));
    await wrapper.findAll("input.git-pr-form__input")[1].setValue("My PR title");

    expect(wrapper.find(".git-operation-actions button").attributes("disabled")).toBeUndefined();
  });

  test("unpushed commits block the PR until they are pushed", async () => {
    const wrapper = mountTab(reactive({ lastResult: null }), false, { aheadCount: 2 });
    await wrapper.findAll("input.git-pr-form__input")[1].setValue("My PR title");

    const button = wrapper.find(".git-operation-actions button");
    expect(button.attributes("disabled")).toBeDefined();
    expect(button.attributes("title")).toContain("Push your commits first");
  });

  test("an unpublished branch blocks the PR until it is published", async () => {
    const wrapper = mountTab(reactive({ lastResult: null }), false, { upstream: "" });
    await wrapper.findAll("input.git-pr-form__input")[1].setValue("My PR title");

    const button = wrapper.find(".git-operation-actions button");
    expect(button.attributes("disabled")).toBeDefined();
    expect(button.attributes("title")).toContain("Publish the branch first");
  });
});

test("checks the selected GitHub stack base without creating an ordinary pull request", async () => {
  jiraApi.previewGitHubStackBase.mockResolvedValueOnce({
    status: "append",
    stackNumber: 9,
    trunk: "main",
    parentNumber: 42,
    parentUrl: "https://github.com/acme/repo/pull/42",
  });
  const wrapper = mountTab(
    {},
    false,
    {},
    {
      githubRepository: "acme/repo",
      githubRepositoryUrl: "https://github.com/acme/repo",
    },
  );
  const button = wrapper.findAll("button").find((item) => item.text() === "Check stack")!;
  await button.trigger("click");
  await flushPromises();

  expect(jiraApi.previewGitHubStackBase).toHaveBeenLastCalledWith({
    workspaceId: "ws1",
    rootPath: "/repo",
    targetBranch: "main",
  });
  expect(wrapper.text()).toContain("Stack #9 · main");
  expect(wrapper.get('a[href="https://github.com/acme/repo/pull/42"]').text()).toBe("Parent PR #42");
  await wrapper.setProps({ activeConnectionId: "another" } as Parameters<typeof wrapper.setProps>[0]);
  expect(wrapper.text()).not.toContain("Stack #9 · main");
  wrapper.unmount();
});

test("sends a stack confirmation only after the user opts in", async () => {
  createPullRequest.mockClear();
  const confirmation = "a".repeat(64);
  jiraApi.previewGitHubStackBase.mockResolvedValueOnce({
    status: "create",
    parentNumber: 42,
    parentUrl: "https://github.com/acme/repo/pull/42",
    trunk: "main",
    confirmation,
  });
  const wrapper = mountTab(
    {
      lastResult: {
        ok: true,
        pullRequestId: 43,
        url: "https://github.com/acme/repo/pull/43",
        stackRegistration: { status: "pending" },
      },
    },
    false,
    {},
    { githubRepository: "acme/repo", githubRepositoryUrl: "https://github.com/acme/repo" },
  );
  await wrapper
    .findAll("button")
    .find((item) => item.text() === "Check stack")!
    .trigger("click");
  await flushPromises();
  const checkbox = wrapper
    .findAll("label")
    .find((label) => label.text().includes("Register in stack after creating the PR"))!
    .get<HTMLInputElement>("input");
  expect(checkbox.element.checked).toBe(false);
  await checkbox.setValue(true);
  await fillAndSubmit(wrapper);
  expect(createPullRequest).toHaveBeenLastCalledWith(
    "ws1",
    "github",
    expect.objectContaining({ stackBaseConfirmation: confirmation }),
  );
  expect(wrapper.text()).toContain("PR #43 created. Stack registration is pending.");
  wrapper.unmount();
});

describe("GitPullRequestTab — create PR submission", () => {
  beforeEach(() => {
    appStore.payload.appState.workspaces[0].workItems = [
      {
        ref: { provider: "jira", connectionId: "jira-1", issueId: "100", issueKey: "ENG-1" },
        summary: "Example",
        ownIdentity: { displayName: "Alice" },
      },
    ];
    jiraApi.previewJiraWrite.mockReset();
    jiraApi.executeJiraWrite.mockReset();
    jiraApi.searchJiraIssues.mockReset();
    jiraApi.getJiraIssue.mockReset();
  });
  test("reports success via the shared submitPullRequest result", async () => {
    const gitUi = reactive<Record<string, unknown>>({ lastResult: null });
    createPullRequest.mockImplementation(async () => {
      gitUi.lastResult = { ok: true, pullRequestId: 42, url: "https://dev.azure.com/pr/42" };
    });

    const wrapper = mountTab(gitUi);
    await fillAndSubmit(wrapper);

    expect(createPullRequest).toHaveBeenCalledWith(
      "ws1",
      "azure-devops",
      expect.objectContaining({ title: "My PR title", sourceBranch: "feature/x", connectionId: "conn-1" }),
    );
    const hint = wrapper.find(".git-pr-form .git-card__hint");
    expect(hint.text()).toContain("PR #42 created.");
    expect(hint.find("a").attributes("href")).toBe("https://dev.azure.com/pr/42");
  });

  test("keeps Jira remote-link as an opt-in, separately confirmed action", async () => {
    const gitUi = reactive<Record<string, unknown>>({ lastResult: null });
    createPullRequest.mockImplementation(async () => {
      gitUi.lastResult = { ok: true, pullRequestId: 42, url: "https://dev.azure.com/pr/42" };
    });
    jiraApi.previewJiraWrite.mockResolvedValue({
      token: "prepare-1",
      intent: "Link PR",
      preview: "ENG-1 ← PR 42",
      account: { displayName: "Bot", purpose: "technical" },
    });
    jiraApi.executeJiraWrite.mockResolvedValue({ ok: true, data: { status: "succeeded" } });
    const wrapper = mountTab(gitUi);
    expect(wrapper.find(".git-pr-jira-link").exists()).toBe(true);
    await wrapper.find(".git-pr-jira-link input[type=checkbox]").setValue(true);
    await fillAndSubmit(wrapper);
    expect(jiraApi.previewJiraWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "remote-link",
        ref: expect.objectContaining({ issueId: "100" }),
        url: "https://dev.azure.com/pr/42",
      }),
    );
    expect(jiraApi.executeJiraWrite).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("PR creation succeeded");
    await wrapper.find('[aria-label="Confirm Jira pull request link"] .button').trigger("click");
    await flushPromises();
    expect(jiraApi.executeJiraWrite).toHaveBeenCalledWith(
      expect.objectContaining({ action: "remote-link", confirmation: expect.objectContaining({ token: "prepare-1" }) }),
    );
    expect(wrapper.text()).toContain("Pull request created and Jira link added.");
    expect(jiraWritePreviewSchema.safeParse(jiraApi.previewJiraWrite.mock.calls[0][0]).success).toBe(true);
    expect(jiraWriteExecuteSchema.safeParse(jiraApi.executeJiraWrite.mock.calls[0][0]).success).toBe(true);
  });

  test("verifies a branch Jira candidate against the selected connection before presenting its canonical issue", async () => {
    const gitUi = reactive<Record<string, unknown>>({ lastResult: null });
    const previousLinks = appStore.payload.appState.workspaces[0].workItems;
    appStore.payload.appState.workspaces[0].workItems = [];
    jiraApi.searchJiraIssues.mockResolvedValue([
      { ref: { provider: "jira", connectionId: "jira-1", issueId: "100", issueKey: "ENG-1" }, summary: "Example" },
    ]);
    jiraApi.getJiraIssue.mockResolvedValue({
      ref: { provider: "jira", connectionId: "jira-1", issueId: "100", issueKey: "ENG-1" },
      summary: "Canonical issue",
    });
    jiraApi.previewJiraWrite.mockResolvedValue({
      token: "verified-link",
      intent: "Add PR link",
      preview: "ENG-1 ← PR 42",
    });
    jiraApi.executeJiraWrite.mockResolvedValue({ ok: true, data: { status: "succeeded" } });
    const wrapper = mountTab(gitUi, true);
    await flushPromises();
    expect(jiraApi.searchJiraIssues).toHaveBeenCalledWith({ connectionId: "jira-1", jql: 'key = "ENG-1"', limit: 5 });
    expect(jiraApi.getJiraIssue).toHaveBeenCalledWith({ connectionId: "jira-1", issueId: "100" });
    expect(wrapper.text()).toContain("Verified: ENG-1");
    await wrapper.find(".git-pr-jira-link input[type=checkbox]").setValue(true);
    createPullRequest.mockImplementation(async () => {
      gitUi.lastResult = { ok: true, pullRequestId: 42, url: "https://dev.azure.com/pr/42" };
    });
    await fillAndSubmit(wrapper);
    expect(jiraApi.previewJiraWrite).toHaveBeenCalledWith(
      expect.objectContaining({ ref: { provider: "jira", connectionId: "jira-1", issueId: "100", issueKey: "ENG-1" } }),
    );
    expect(jiraApi.executeJiraWrite).not.toHaveBeenCalled();
    await wrapper.find(".git-pr-jira-confirm button").trigger("click");
    await flushPromises();
    expect(jiraApi.executeJiraWrite).toHaveBeenCalledWith(
      expect.objectContaining({ ref: { provider: "jira", connectionId: "jira-1", issueId: "100", issueKey: "ENG-1" } }),
    );
    appStore.payload.appState.workspaces[0].workItems = previousLinks;
  });

  async function previewThenConfirm(executeResult: unknown) {
    const gitUi = reactive<Record<string, unknown>>({ lastResult: null });
    createPullRequest.mockImplementation(async () => {
      gitUi.lastResult = { ok: true, pullRequestId: 42, url: "https://dev.azure.com/pr/42" };
    });
    jiraApi.previewJiraWrite.mockResolvedValue({ token: "t", intent: "Link PR", preview: "ENG-1 <- PR 42" });
    jiraApi.executeJiraWrite.mockResolvedValue(executeResult);
    const wrapper = mountTab(gitUi);
    await wrapper.find(".git-pr-jira-link input[type=checkbox]").setValue(true);
    await fillAndSubmit(wrapper);
    await wrapper.find(".git-pr-jira-confirm button").trigger("click");
    await flushPromises();
    return wrapper;
  }

  test("does not claim the Jira link was added when the write was rejected", async () => {
    const wrapper = await previewThenConfirm({
      ok: false,
      error: { code: "jira-write-rejected", message: "Jira request failed (400).", status: "failed" },
    });
    expect(wrapper.text()).not.toContain("Jira link added");
    expect(wrapper.text()).toContain("Pull request created, but Jira link failed: Jira request failed (400).");
    expect(rlog).toHaveBeenCalledWith("warn", expect.stringContaining("PR link write failed"), expect.anything());
  });

  test("tells the user an unknown outcome may have added the link and needs reconciling", async () => {
    const wrapper = await previewThenConfirm({
      ok: false,
      error: { code: "jira-write-unknown", message: "Timed out.", status: "unknown", journalId: "j1" },
    });
    expect(wrapper.text()).not.toContain("Jira link added");
    expect(wrapper.text()).toContain("may have been added");
    expect(wrapper.text()).toContain("reconcile");
  });

  test("uses CustomSelect for the issue picker when several issues are linked", async () => {
    appStore.payload.appState.workspaces[0].workItems.push({
      ref: { provider: "jira", connectionId: "jira-1", issueId: "101", issueKey: "ENG-2" },
      summary: "Second",
      ownIdentity: { displayName: "Alice" },
    });
    const wrapper = mountTab(reactive<Record<string, unknown>>({ lastResult: null }));
    expect(wrapper.find(".git-pr-jira-link select").exists()).toBe(false);
    const selects = wrapper.findAllComponents(CustomSelect);
    expect(selects.some((select) => (select.props() as { options?: unknown[] }).options?.length === 2)).toBe(true);
  });

  test("reports Jira link preparation failure separately after successful PR creation", async () => {
    const gitUi = reactive<Record<string, unknown>>({ lastResult: null });
    createPullRequest.mockImplementation(async () => {
      gitUi.lastResult = { ok: true, pullRequestId: 42, url: "https://dev.azure.com/pr/42" };
    });
    jiraApi.previewJiraWrite.mockRejectedValue(new Error("permission denied"));
    const wrapper = mountTab(gitUi);
    await wrapper.find(".git-pr-jira-link input[type=checkbox]").setValue(true);
    await fillAndSubmit(wrapper);
    expect(wrapper.text()).toContain("PR #42 created.");
    expect(wrapper.text()).toContain("Pull request created, but Jira link preparation failed: permission denied");
  });

  test("reports failure via the shared submitPullRequest result", async () => {
    const gitUi = reactive<Record<string, unknown>>({ lastResult: null });
    createPullRequest.mockImplementation(async () => {
      gitUi.lastResult = { ok: false, summary: "A pull request already exists for this branch." };
    });

    const wrapper = mountTab(gitUi);
    await fillAndSubmit(wrapper);

    const hint = wrapper.find(".git-pr-form .git-card__hint--warning");
    expect(hint.text()).toContain("A pull request already exists for this branch.");
  });
});

describe("GitPullRequestTab — provider by remote", () => {
  function mountFor(reviewProvider: string | null, gitUi = reactive<Record<string, unknown>>({ lastResult: null })) {
    return mount(GitPullRequestTab, {
      props: {
        workspaceId: "ws1",
        snapshot: { branch: "feature/x", aheadCount: 0, upstream: "origin/feature/x", dirty: false, branchNames: [] },
        gitUi,
        baseBranch: "main",
        reviewProvider: reviewProvider as never,
        reviewConnectionId: "conn-9",
      },
    });
  }

  test("gitlab: wording is merge request and the create call names the gitlab provider and its connection", async () => {
    const gitUi = reactive<Record<string, unknown>>({ lastResult: null });
    createPullRequest.mockImplementation(async () => {
      gitUi.lastResult = { ok: true, pullRequestId: 5, url: "https://gitlab.com/g/p/-/merge_requests/5" };
    });
    const wrapper = mountFor("gitlab", gitUi);

    expect(wrapper.find(".eyebrow").text()).toBe("Create Merge Request");
    expect(wrapper.text()).toContain("GitLab connection");
    await wrapper.findAll("input.git-pr-form__input")[1].setValue("MR title");
    expect(wrapper.find(".git-operation-actions button").text()).toBe("Create Merge Request");
    await wrapper.find(".git-operation-actions button").trigger("click");
    await flushPromises();

    expect(createPullRequest).toHaveBeenCalledWith(
      "ws1",
      "gitlab",
      expect.objectContaining({ title: "MR title", connectionId: "conn-9" }),
    );
    expect(wrapper.find(".git-pr-form .git-card__hint").text()).toContain("MR !5 created.");
  });

  test("gitlab fork: the target project select appears when targets load and its id is sent", async () => {
    const gitUi = reactive<Record<string, unknown>>({ lastResult: null, remoteTargetProjects: [] });
    createPullRequest.mockImplementation(async () => {
      gitUi.lastResult = { ok: true, pullRequestId: 8, url: "https://gitlab.com/g/p/-/merge_requests/8" };
    });
    const wrapper = mountFor("gitlab", gitUi);
    expect(wrapper.find('[data-testid="pr-target-project"]').exists()).toBe(false);

    gitUi.remoteTargetProjects = [
      { id: "11", label: "me/web (this fork)" },
      { id: "22", label: "acme/web (upstream)" },
    ];
    await flushPromises();
    const select = wrapper.get('[data-testid="pr-target-project"]').findComponent(CustomSelect);
    expect((select.props() as Record<string, unknown>).modelValue).toBe("11");
    select.vm.$emit("update:modelValue", "22");
    await wrapper.findAll("input.git-pr-form__input")[1].setValue("MR title");
    await wrapper.find(".git-operation-actions button").trigger("click");
    await flushPromises();

    expect(createPullRequest).toHaveBeenCalledWith("ws1", "gitlab", expect.objectContaining({ targetProjectId: "22" }));
  });

  test("a failed remote-branch load is shown in the tab", async () => {
    const wrapper = mountFor("gitlab", reactive({ lastResult: null, remoteBranchesError: "GitLab said no" }));
    expect(wrapper.get('[role="alert"]').text()).toBe("GitLab said no");
  });

  test("github: the create call names the github provider", async () => {
    const gitUi = reactive<Record<string, unknown>>({ lastResult: null });
    createPullRequest.mockImplementation(async () => {
      gitUi.lastResult = { ok: true, pullRequestNumber: 3, url: "https://github.com/o/r/pull/3" };
    });
    const wrapper = mountFor("github", gitUi);
    await wrapper.findAll("input.git-pr-form__input")[1].setValue("PR title");
    await wrapper.find(".git-operation-actions button").trigger("click");
    await flushPromises();

    expect(createPullRequest).toHaveBeenCalledWith("ws1", "github", expect.anything());
    expect(wrapper.find(".git-pr-form .git-card__hint").text()).toContain("PR #3 created.");
  });

  test("no provider owns the remote: offers to connect one instead of the form", () => {
    const wrapper = mountFor(null);

    expect(wrapper.text()).toContain("Connect Azure DevOps, GitHub or GitLab");
    expect(wrapper.find(".git-pr-form").exists()).toBe(false);
  });
});

test.each([
  ["a browser session", false, true, false],
  ["a phone on an older desktop", true, false, false],
  ["a paired phone", true, true, true],
])("offers pull request labels, assignees and reviewer to %s", async (_name, mobile, capable, offered) => {
  const api = { ...jiraApi, isRemote: true };
  const getApi = appStore.getApi;
  const { payload } = appStore;
  Object.assign(appStore, {
    getApi: () => api,
    isMobileSession: () => mobile,
    payload: { ...payload, meta: { capabilities: { mobileRepositoryActions: capable } } },
  });
  onTestFinished(() => {
    Object.assign(appStore, { getApi, payload, isMobileSession: undefined });
  });
  const wrapper = mountTab(
    reactive({ lastResult: null }),
    false,
    {},
    {
      githubRepository: "acme/repo",
      githubRepositoryUrl: "https://github.com/acme/repo",
    },
  );
  await wrapper.setProps({
    linkedGitHubPr: { number: 42, status: "open", webUrl: "https://github.com/acme/repo/pull/42" },
    activeConnectionId: "conn-1",
  } as Parameters<typeof wrapper.setProps>[0]);
  expect(wrapper.findAll(".git-pr-meta-card")).toHaveLength(offered ? 3 : 0);
  wrapper.unmount();
});
