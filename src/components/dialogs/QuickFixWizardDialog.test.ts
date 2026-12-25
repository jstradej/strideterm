import { beforeEach, describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";
import CustomSelect from "../common/CustomSelect.vue";
import QuickFixWizardDialog from "./QuickFixWizardDialog.vue";
import { apiKey } from "../../types/keys.js";
import { useAppStore } from "../../stores/app.js";
import { developmentBatchSchema, startIssueDevelopmentSchema } from "../../../electron/shared/issue-development.js";

beforeEach(() => {
  setActivePinia(createPinia());
  localStorage.clear();
});

function mountWizard(props: Record<string, unknown>, api: Record<string, unknown>) {
  return mount(QuickFixWizardDialog, { props, global: { provide: { [apiKey]: api } } });
}

async function createWorkspace(wrapper: ReturnType<typeof mountWizard>) {
  await wrapper.find('input[placeholder="my-branch-name"]').setValue("login");
  await wrapper
    .findAll("button")
    .find((b) => b.text() === "Create workspace")!
    .trigger("click");
  await flushPromises();
}

test("a GitHub issue batch shares the chosen base and agent while using one branch per issue", async () => {
  const origin = "https://github.com";
  const repository = "acme/widgets";
  const githubBatchIssues = [44, 45].map((number) => ({
    ref: { connectionId: "gh", issueId: String(100 + number), repository, number, origin },
    summary: `Fix issue ${number}`,
    status: "open",
  }));
  let acceptBatch = () => {};
  const developmentBatch = vi.fn(
    (_input: unknown) =>
      new Promise((resolve) => {
        acceptBatch = () => resolve({ operationId: "batch-started", replayed: false });
      }),
  );
  vi.spyOn(useAppStore(), "getApi").mockReturnValue({ developmentBatch } as never);
  const onCreate = vi.fn();
  const onCancel = vi.fn();
  const wrapper = mountWizard(
    {
      provider: "github",
      issueDevelopment: true,
      githubBatchIssues,
      gitHubIssue: githubBatchIssues[0],
      connections: [{ id: "gh", hostUrl: origin }],
      agentTemplates: [
        { title: "Codex", command: "codex" },
        { title: "Claude", command: "claude" },
      ],
      onCreate,
      onCancel,
    },
    {
      githubQuickFixListRepos: vi.fn().mockResolvedValue({
        repositories: [{ owner: "acme", name: "widgets", fullName: repository, defaultBranch: "main" }],
      }),
      githubQuickFixListBranches: vi.fn().mockResolvedValue({ branches: ["main"] }),
    },
  );
  await flushPromises();
  const choose = async (label: string, value: string) => {
    const select = wrapper
      .findAllComponents(CustomSelect)
      .find((entry) => entry.find(`button[aria-label="${label}"]`).exists())!;
    await select.vm.$emit("update:modelValue", value);
  };
  await choose("Agent", "codex");
  await choose("Development mode", "implement");
  await choose("Effort", "high");
  await choose("Judge", "claude");
  expect(wrapper.text()).toContain("The Worker and Judge share the checkout.");
  await wrapper.get('input[aria-label="Model"]').setValue("gpt-5.3-codex");
  await wrapper.get(".issue-agent textarea").setValue("Run the focused tests.");
  await wrapper.get(".batch select").setValue("2");
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Start 2 issues")!
    .trigger("click");
  expect(wrapper.attributes("aria-busy")).toBe("true");
  expect(wrapper.get(".qf-body").attributes("inert")).toBeDefined();
  expect(
    wrapper
      .findAll("button")
      .find((button) => button.text() === "Cancel")!
      .attributes("disabled"),
  ).toBeDefined();
  (wrapper.vm as unknown as { requestClose: () => void }).requestClose();
  expect(onCancel).not.toHaveBeenCalled();
  expect(onCreate).not.toHaveBeenCalled();
  acceptBatch();
  await flushPromises();
  expect(developmentBatch).toHaveBeenCalledOnce();
  const sent = developmentBatchSchema.parse(developmentBatch.mock.calls[0][0]);
  expect(sent).toMatchObject({
    action: "start",
    concurrency: 2,
    items: githubBatchIssues.map(({ ref }) => ({
      source: { provider: "github", ...ref },
      target: {
        provider: "github",
        owner: "acme",
        repo: "widgets",
        baseBranch: "main",
        newBranchName: `fix/issue-${ref.number}-fix-issue-${ref.number}`,
      },
      agent: "codex",
      mode: "implement",
      effort: "high",
      model: "gpt-5.3-codex",
      judge: "claude",
      task: "Run the focused tests.",
    })),
  });
  if (sent.action !== "start") throw new Error("Expected batch start");
  expect(new Set(sent.items.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(2);
  expect(onCreate).toHaveBeenCalledOnce();
  wrapper.unmount();
});

describe("QuickFixWizardDialog — GitLab", () => {
  const gitlabApi = () => ({
    gitlabQuickFixListRepos: vi.fn().mockResolvedValue({
      repositories: [
        {
          id: 4242,
          name: "web",
          fullName: "acme/platform/web",
          remoteUrl: "https://gitlab.example.com/acme/platform/web.git",
          defaultBranch: "develop",
        },
        { id: 7, name: "api", fullName: "acme/api", remoteUrl: "https://gitlab.example.com/acme/api.git" },
      ],
    }),
    gitlabQuickFixListBranches: vi.fn().mockResolvedValue({ branches: ["main", "develop"] }),
    gitlabQuickFixCreate: vi.fn().mockResolvedValue({ ok: true }),
    githubQuickFixListRepos: vi.fn(),
    azureQuickFixListProjects: vi.fn(),
  });
  const connection = { id: "gl-1", label: "GitLab", hostUrl: "https://gitlab.example.com", currentUserLogin: "alice" };

  test("connection → project → branch: lists projects, then branches by numeric project id, then creates", async () => {
    const api = gitlabApi();
    const onCreate = vi.fn();
    const wrapper = mountWizard({ provider: "gitlab", connections: [connection], onCreate }, api);
    await flushPromises();

    expect(wrapper.find(".eyebrow").text()).toBe("GitLab");
    expect(wrapper.text()).toContain("Select project");
    expect(api.gitlabQuickFixListRepos).toHaveBeenCalledWith({ connectionId: "gl-1" });
    expect(api.githubQuickFixListRepos).not.toHaveBeenCalled();
    expect(api.azureQuickFixListProjects).not.toHaveBeenCalled();

    await wrapper
      .findAll(".nb-item")
      .find((b) => b.text().includes("acme/platform/web"))!
      .trigger("click");
    await flushPromises();
    expect(api.gitlabQuickFixListBranches).toHaveBeenCalledWith({ connectionId: "gl-1", projectId: "4242" });

    await createWorkspace(wrapper);
    expect(api.gitlabQuickFixCreate).toHaveBeenCalledWith({
      connectionId: "gl-1",
      projectId: "4242",
      projectPath: "acme/platform/web",
      remoteUrl: "https://gitlab.example.com/acme/platform/web.git",
      baseBranch: "develop",
      newBranchName: "fix/login",
    });
    expect(onCreate).toHaveBeenCalledWith({ ok: true });
  });

  test("issue start pins its connection and project, derives the branch name, and carries the issue identity", async () => {
    const api = gitlabApi();
    const issue = {
      provider: "gitlab",
      connectionId: "gl-1",
      projectId: 4242,
      project: "acme/platform/web",
      id: 7007,
      iid: 7,
      title: "Retry failed payments safely",
      description: "",
      state: "opened",
      webUrl: "https://gitlab.example.com/acme/platform/web/-/issues/7",
      createdAt: "2026-03-17T10:00:00Z",
      updatedAt: "2026-03-17T10:05:00Z",
      assignees: [],
      labels: [],
      confidential: false,
      permissions: {
        edit: true,
        comment: true,
        internalNote: true,
        assign: true,
        label: true,
        close: true,
        reopen: true,
      },
    };
    const onCreate = vi.fn();
    const wrapper = mountWizard({ provider: "gitlab", connections: [connection], gitLabIssue: issue, onCreate }, api);
    await flushPromises();

    expect(api.gitlabQuickFixListRepos).toHaveBeenCalledWith({ connectionId: "gl-1" });
    expect(api.gitlabQuickFixListBranches).toHaveBeenCalledWith({ connectionId: "gl-1", projectId: "4242" });
    expect(wrapper.text()).toContain("GitLab issue acme/platform/web#7");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Create workspace")!
      .trigger("click");
    await flushPromises();
    expect(api.gitlabQuickFixCreate).toHaveBeenCalledWith({
      connectionId: "gl-1",
      projectId: "4242",
      projectPath: "acme/platform/web",
      remoteUrl: "https://gitlab.example.com/acme/platform/web.git",
      baseBranch: "develop",
      newBranchName: "fix/issue-7-retry-failed-payments-safely",
      gitLabIssueRef: {
        connectionId: "gl-1",
        projectId: 4242,
        iid: 7,
        expectedUpdatedAt: "2026-03-17T10:05:00Z",
      },
    });
  });

  test("an empty project starts its first commit on the default branch, with no base to pick", async () => {
    const api = { ...gitlabApi(), gitlabQuickFixListBranches: vi.fn().mockResolvedValue({ branches: [] }) };
    const wrapper = mountWizard({ provider: "gitlab", connections: [connection] }, api);
    await flushPromises();
    await wrapper
      .findAll(".nb-item")
      .find((b) => b.text().includes("acme/platform/web"))!
      .trigger("click");
    await flushPromises();

    const empty = wrapper.get('[data-testid="qf-no-branches"]');
    expect(empty.text()).toContain("acme/platform/web is empty");
    expect(wrapper.find('input[placeholder="Search branches…"]').exists()).toBe(false);
    const first = empty.get("input");
    expect((first.element as HTMLInputElement).value).toBe("develop");
    await first.setValue("main");
    await wrapper
      .findAll("button")
      .find((b) => b.text() === "Create workspace")!
      .trigger("click");
    await flushPromises();
    expect(api.gitlabQuickFixCreate).toHaveBeenCalledWith({
      connectionId: "gl-1",
      projectId: "4242",
      projectPath: "acme/platform/web",
      remoteUrl: "https://gitlab.example.com/acme/platform/web.git",
      baseBranch: "main",
      newBranchName: "main",
      initialCommit: true,
    });
  });

  test("a remote issue with no agent still prepares an issue workspace through the scoped operation", async () => {
    const api = {
      ...gitlabApi(),
      isRemote: true,
      startIssueDevelopment: vi.fn().mockResolvedValue({
        started: true,
        operationId: "op-started",
        outcome: { result: {} },
      }),
    };
    const onCreate = vi.fn();
    const wrapper = mountWizard(
      {
        issueDevelopment: true,
        provider: "gitlab",
        connections: [connection],
        gitLabIssue: {
          connectionId: "gl-1",
          project: "acme/platform/web",
          projectId: 4242,
          iid: 7,
          title: "Retry payments",
          webUrl: `${connection.hostUrl}/acme/platform/web/-/issues/7`,
          updatedAt: "2026-03-17T10:05:00Z",
        },
        onCreate,
      },
      api,
    );
    await flushPromises();
    expect(wrapper.findAll("button").some((button) => button.text() === "Change…")).toBe(false);
    await createWorkspace(wrapper);
    expect(api.startIssueDevelopment).toHaveBeenCalledOnce();
    expect(startIssueDevelopmentSchema.parse(api.startIssueDevelopment.mock.calls[0][0])).toMatchObject({
      source: {
        provider: "gitlab",
        connectionId: "gl-1",
        projectId: 4242,
        iid: 7,
        expectedUpdatedAt: "2026-03-17T10:05:00Z",
      },
      target: { provider: "gitlab", projectId: "4242", baseBranch: "develop", newBranchName: "fix/login" },
      agent: null,
    });
    expect(api.gitlabQuickFixCreate).not.toHaveBeenCalled();
    expect(onCreate).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  test("a project whose branches could not be loaded is not treated as empty", async () => {
    const api = { ...gitlabApi(), gitlabQuickFixListBranches: vi.fn().mockRejectedValue(new Error("403 Forbidden")) };
    const wrapper = mountWizard({ provider: "gitlab", connections: [connection] }, api);
    await flushPromises();
    await wrapper
      .findAll(".nb-item")
      .find((b) => b.text().includes("acme/platform/web"))!
      .trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="qf-no-branches"]').exists()).toBe(false);
    expect(wrapper.text()).toContain("403 Forbidden");
  });

  test("project search asks the server (debounced) and ignores a stale answer", async () => {
    vi.useFakeTimers();
    try {
      const api = gitlabApi();
      const wrapper = mountWizard({ provider: "gitlab", connections: [connection] }, api);
      await flushPromises();
      api.gitlabQuickFixListRepos.mockClear();
      api.gitlabQuickFixListRepos.mockResolvedValue({
        repositories: [{ id: 7, name: "api", fullName: "acme/api", remoteUrl: "x" }],
      });

      await wrapper.find('input[type="search"]').setValue("api");
      await vi.advanceTimersByTimeAsync(350);
      await flushPromises();

      expect(api.gitlabQuickFixListRepos).toHaveBeenCalledTimes(1);
      expect(api.gitlabQuickFixListRepos).toHaveBeenCalledWith({ connectionId: "gl-1", search: "api" });
      expect(wrapper.findAll(".nb-item").map((b) => b.text())).toEqual([expect.stringContaining("acme/api")]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("says the project list is incomplete, until a search narrows it", async () => {
    vi.useFakeTimers();
    try {
      const api = gitlabApi();
      api.gitlabQuickFixListRepos.mockResolvedValueOnce({
        repositories: [
          { id: 7, name: "api", fullName: "acme/api", remoteUrl: "x" },
          { id: 8, name: "web", fullName: "acme/web", remoteUrl: "y" },
        ],
        partial: true,
      });
      const wrapper = mountWizard({ provider: "gitlab", connections: [connection] }, api);
      await flushPromises();
      expect(wrapper.get('[data-testid="qf-repos-partial"]').text()).toContain("incomplete");

      api.gitlabQuickFixListRepos.mockResolvedValue({
        repositories: [{ id: 7, name: "api", fullName: "acme/api", remoteUrl: "x" }],
      });
      await wrapper.find('input[type="search"]').setValue("api");
      await vi.advanceTimersByTimeAsync(350);
      await flushPromises();
      expect(wrapper.find('[data-testid="qf-repos-partial"]').exists()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a failing create keeps the wizard open and shows the error", async () => {
    const api = gitlabApi();
    api.gitlabQuickFixCreate.mockRejectedValue(new Error("clone failed"));
    const onCreate = vi.fn();
    const wrapper = mountWizard({ provider: "gitlab", connections: [connection], onCreate }, api);
    await flushPromises();
    await wrapper.findAll(".nb-item")[0]!.trigger("click");
    await flushPromises();

    await createWorkspace(wrapper);

    expect(onCreate).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("clone failed");
  });
});

describe("QuickFixWizardDialog — other providers keep their own path", () => {
  test("github (explicit provider) never calls the GitLab or Azure API", async () => {
    const api = {
      githubQuickFixListRepos: vi.fn().mockResolvedValue({
        repositories: [{ name: "web", fullName: "acme/web", owner: "acme", remoteUrl: "r", defaultBranch: "main" }],
      }),
      githubQuickFixListBranches: vi.fn().mockResolvedValue({ branches: ["main"] }),
      gitlabQuickFixListRepos: vi.fn(),
      azureQuickFixListProjects: vi.fn(),
    };
    const wrapper = mountWizard(
      { provider: "github", connections: [{ id: "gh-1", hostUrl: "https://github.com", currentUserLogin: "o" }] },
      api,
    );
    await flushPromises();

    expect(wrapper.find(".eyebrow").text()).toBe("GitHub");
    expect(api.githubQuickFixListBranches).toHaveBeenCalledWith({ connectionId: "gh-1", owner: "acme", repo: "web" });
    expect(api.gitlabQuickFixListRepos).not.toHaveBeenCalled();
    expect(api.azureQuickFixListProjects).not.toHaveBeenCalled();
  });

  test("azure goes through projects, not the GitHub list", async () => {
    const api = {
      azureQuickFixListProjects: vi.fn().mockResolvedValue({ projects: [{ id: "p1", name: "Platform" }] }),
      azureQuickFixListRepositories: vi.fn().mockResolvedValue({ repositories: [] }),
      githubQuickFixListRepos: vi.fn(),
      gitlabQuickFixListRepos: vi.fn(),
    };
    const wrapper = mountWizard(
      { provider: "azure", connections: [{ id: "az-1", orgUrl: "https://dev.azure.com/o" }] },
      api,
    );
    await flushPromises();

    expect(wrapper.find(".eyebrow").text()).toBe("Azure DevOps");
    expect(api.azureQuickFixListRepositories).toHaveBeenCalledWith({ connectionId: "az-1", projectName: "Platform" });
    expect(api.githubQuickFixListRepos).not.toHaveBeenCalled();
    expect(api.gitlabQuickFixListRepos).not.toHaveBeenCalled();
  });
});

test("sends the GitHub request as plain data even when the issue comes from reactive store state", async () => {
  // Electron's IPC clones with the structured clone algorithm, which refuses a Vue proxy.
  const ref = reactive({
    connectionId: "gh",
    issueId: "7",
    number: 7,
    repository: "acme/tracker",
    origin: "https://ghe.example",
  });
  const githubQuickFixCreate = vi.fn().mockResolvedValue({});
  const wrapper = mount(QuickFixWizardDialog, {
    props: {
      provider: "github",
      connections: [{ id: "gh", hostUrl: ref.origin }],
      gitHubIssue: reactive({ ref, summary: "Fix it", status: "open" }),
    },
    global: {
      provide: {
        [apiKey as symbol]: {
          githubQuickFixListRepos: vi.fn().mockResolvedValue({
            repositories: [
              {
                owner: "acme",
                name: "tracker",
                fullName: "acme/tracker",
                defaultBranch: "main",
                remoteUrl: "https://ghe.example/acme/tracker.git",
              },
            ],
          }),
          githubQuickFixListBranches: vi.fn().mockResolvedValue({ branches: ["main"] }),
          githubQuickFixCreate,
        },
      },
    },
  });
  try {
    await flushPromises();
    await wrapper
      .findAll("button")
      .find((value) => value.text() === "Create workspace")!
      .trigger("click");
    await flushPromises();
    const sent = githubQuickFixCreate.mock.calls[0]![0];
    expect(() => structuredClone(sent)).not.toThrow();
    expect(sent.githubIssueRef).toEqual({ ...ref });
  } finally {
    wrapper.unmount();
  }
});

test("prefills a GitHub issue branch and confirms a different repository by choosing it", async () => {
  const ref = {
    connectionId: "gh",
    issueId: "100",
    number: 44,
    repository: "acme/tracker",
    origin: "https://ghe.example",
  };
  const repositories = [
    {
      owner: "acme",
      name: "tracker",
      fullName: "acme/tracker",
      defaultBranch: "main",
      remoteUrl: "https://ghe.example/acme/tracker.git",
    },
    {
      owner: "acme",
      name: "widgets",
      fullName: "acme/widgets",
      defaultBranch: "main",
      remoteUrl: "https://ghe.example/acme/widgets.git",
    },
  ];
  const githubQuickFixListRepos = vi.fn().mockResolvedValue({ repositories });
  const githubQuickFixListBranches = vi.fn().mockResolvedValue({ branches: ["main"] });
  const githubQuickFixCreate = vi.fn().mockResolvedValue({});
  const openLinkedWorkspace = vi.fn().mockRejectedValue(new Error("This workspace is no longer linked to the issue."));
  const wrapper = mount(QuickFixWizardDialog, {
    props: {
      provider: "github",
      agentTemplates: [{ command: "codex", title: "Codex" }],
      connections: [{ id: "gh", hostUrl: ref.origin }],
      gitHubIssue: { ref, summary: "Handle expired sessions", status: "open" },
      getLinkedWorkspaces: () => [{ id: "ws-44", name: "Existing checkout" }],
      openLinkedWorkspace,
    },
    global: {
      provide: { [apiKey as symbol]: { githubQuickFixListRepos, githubQuickFixListBranches, githubQuickFixCreate } },
    },
  });
  try {
    await flushPromises();
    expect(wrapper.get('[data-testid="qf-repository"]').text()).toContain("acme/tracker");
    expect(wrapper.find(".qf-notice").exists()).toBe(false);
    expect(wrapper.get<HTMLInputElement>(".qf-branch-name__suffix").element.value).toBe(
      "issue-44-handle-expired-sessions",
    );
    const button = (label: string) => wrapper.findAll("button").find((value) => value.text() === label)!;
    await button("Open Existing checkout").trigger("click");
    await flushPromises();
    expect(openLinkedWorkspace).toHaveBeenCalledExactlyOnceWith("ws-44");
    expect(githubQuickFixCreate).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("This workspace is no longer linked to the issue.");
    await button("Change…").trigger("click");
    await wrapper
      .findAll("button")
      .find((value) => value.text().includes("acme/widgets"))!
      .trigger("click");
    await flushPromises();

    expect(wrapper.get('[data-testid="qf-repository"]').text()).toContain("acme/widgets");
    expect(wrapper.get(".qf-notice").text()).toContain("Different repository than the issue");
    expect(wrapper.get(".qf-notice").text()).toContain("The issue stays in acme/tracker");
    // Choosing the repository with "Change…" is the confirmation; nothing else to tick.
    expect(wrapper.get(".qf-notice").find('input[type="checkbox"]').exists()).toBe(false);
    expect(button("Create workspace").attributes()).not.toHaveProperty("disabled");
    await wrapper
      .findAll("label")
      .find((label) => label.text().includes("Save the issue title and description"))!
      .get("input")
      .setValue(true);
    const agent = wrapper.get('button[aria-label="Agent for the new workspace"]');
    expect(agent.text()).toBe("Create without an agent");
    await agent.trigger("keydown", { key: "ArrowDown" });
    await agent.trigger("keydown", { key: "ArrowDown" });
    await agent.trigger("keydown", { key: "Enter" });
    expect(wrapper.text()).toContain("Prompt sent on startup");
    await button("Create workspace").trigger("click");
    await flushPromises();
    expect(githubQuickFixCreate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        githubIssueRef: ref,
        storeGitHubIssueContext: true,
        githubIssueAgent: "codex",
        confirmDifferentRepository: true,
        owner: "acme",
        repo: "widgets",
        baseBranch: "main",
      }),
    );
  } finally {
    wrapper.unmount();
  }
});

test("uses the verified PR account, target repository and target branch as checkout defaults", async () => {
  const webUrl = "https://ghe.example/acme/widgets/pull/42";
  const githubQuickFixListRepos = vi.fn().mockResolvedValue({
    repositories: [
      { owner: "acme", name: "widgets", fullName: "acme/widgets", defaultBranch: "main", remoteUrl: "remote" },
    ],
  });
  const githubQuickFixListBranches = vi.fn().mockResolvedValue({ branches: ["main", "release"] });
  const githubQuickFixCreate = vi.fn().mockResolvedValue({});
  const wrapper = mount(QuickFixWizardDialog, {
    props: {
      provider: "github",
      connections: [{ id: "other" }, { id: "gh", hostUrl: "https://ghe.example" }],
      gitHubPullRequest: {
        connectionId: "gh",
        prKey: "gh:acme/widgets:42",
        repository: "acme/widgets",
        sourceRepository: "author/widgets",
        number: 42,
        title: "Handle expired sessions",
        webUrl,
        state: "open",
        draft: false,
        body: "",
        sourceBranch: "feature",
        targetBranch: "release",
      },
    },
    global: {
      provide: { [apiKey as symbol]: { githubQuickFixListRepos, githubQuickFixListBranches, githubQuickFixCreate } },
    },
  });
  try {
    await flushPromises();
    expect(wrapper.text()).toContain("author/widgets:feature");
    expect(wrapper.get<HTMLInputElement>(".qf-branch-name__suffix").element.value).toBe(
      "pr-42-handle-expired-sessions",
    );
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Create workspace")!
      .trigger("click");
    expect(githubQuickFixCreate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        githubPullRequestSource: { connectionId: "gh", reference: webUrl },
        connectionId: "gh",
        owner: "acme",
        repo: "widgets",
        baseBranch: "release",
      }),
    );
  } finally {
    wrapper.unmount();
  }
});

test("requires explicit repository selection even when a project draft account has one repository", async () => {
  const githubQuickFixListRepos = vi.fn().mockResolvedValue({
    repositories: [
      { owner: "acme", name: "widgets", fullName: "acme/widgets", defaultBranch: "main", remoteUrl: "remote" },
    ],
  });
  const githubQuickFixListBranches = vi.fn().mockResolvedValue({ branches: ["main"] });
  const githubQuickFixCreate = vi.fn().mockResolvedValue({});
  const wrapper = mount(QuickFixWizardDialog, {
    props: {
      provider: "github",
      connections: [{ id: "gh" }],
      gitHubProjectDraft: {
        connectionId: "gh",
        origin: "https://github.com",
        projectId: "project-1",
        viewId: "view-1",
        itemId: "card-1",
        title: "Draft work",
      },
    },
    global: {
      provide: { [apiKey as symbol]: { githubQuickFixListRepos, githubQuickFixListBranches, githubQuickFixCreate } },
    },
  });
  try {
    await flushPromises();
    expect(githubQuickFixListBranches).not.toHaveBeenCalled();
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("acme/widgets"))!
      .trigger("click");
    await flushPromises();
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Create workspace")!
      .trigger("click");
    expect(githubQuickFixCreate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        githubProjectDraftSource: { connectionId: "gh", projectId: "project-1", viewId: "view-1", itemId: "card-1" },
        owner: "acme",
        repo: "widgets",
        baseBranch: "main",
      }),
    );
  } finally {
    wrapper.unmount();
  }
});
