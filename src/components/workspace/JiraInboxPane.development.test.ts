import { describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import CustomSelect from "../common/CustomSelect.vue";
import { useNotificationStore } from "../../stores/notifications.js";
import { jiraWriteExecuteSchema, jiraWritePreviewSchema } from "../../../electron/backend/ipc-schemas.js";
import JiraInboxPane from "./JiraInboxPane.vue";
import { startJiraDevelopmentSchema } from "../../../electron/shared/jira-development.js";
import { developmentBatchSchema } from "../../../electron/shared/issue-development.js";
import { mockStoreState, transport } from "../../../test/helpers/JiraInboxPane-mocks.js";
import {
  registerJiraInboxPaneHooks,
  openFirstIssue,
  headerButton,
  branchSelects,
  branchPanel,
  customSelectProps,
  chooseCustomSelect,
  expectEveryCallToMatch,
  showBoardView,
} from "../../../test/helpers/JiraInboxPane-harness.js";

vi.mock("../../stores/app.js", async () =>
  (await import("../../../test/helpers/JiraInboxPane-mocks.js")).mockAppStore(),
);

describe("JiraInboxPane", () => {
  registerJiraInboxPaneHooks();

  const BRANCH_ISSUE_REF = { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" } as const;
  function linkedBranchWorkspace(overrides: Record<string, unknown> = {}) {
    return {
      id: "ws-branch",
      name: "feature/ENG-1-fix-login",
      kind: "terminal",
      profileId: "default",
      quickfix: { repositoryName: "web", baseBranch: "main" },
      workItems: [{ ref: BRANCH_ISSUE_REF, summary: "Fix login", status: "Open" }],
      lastWorkedAt: "2026-05-01T10:00:00.000Z",
      ...overrides,
    };
  }
  function addPayloadWorkspace(workspace: Record<string, unknown>) {
    (mockStoreState.payload as { appState: { workspaces: unknown[] } }).appState.workspaces.push(workspace);
  }
  async function openStartDevelopment() {
    const wrapper = await openFirstIssue();
    await headerButton(wrapper, "Start development")!.trigger("click");
    await flushPromises();
    return wrapper;
  }
  function branchSelectValues(wrapper: ReturnType<typeof mount>): unknown[] {
    return branchSelects(wrapper).map((select: { props(key: string): unknown }) => select.props("modelValue"));
  }
  function onlyAzureConnection() {
    (
      mockStoreState.payload as { appState: { settings: { integrations: Record<string, unknown> } } }
    ).appState.settings.integrations = {
      azureDevops: { connections: [{ id: "az-1", label: "Azure", profileId: "default" }] },
    };
  }

  test("selects Jira issues from one project and prepares a distinct branch and task for each", async () => {
    onlyAzureConnection();
    let acceptBatch = () => {};
    const developmentBatch = vi.fn(
      (_input: unknown) =>
        new Promise((resolve) => {
          acceptBatch = () => resolve({ operationId: "batch-started", replayed: false });
        }),
    );
    mockStoreState.transportApi = new Proxy(mockStoreState.transportApi as object, {
      get(target, key, receiver) {
        return key === "developmentBatch" ? developmentBatch : Reflect.get(target, key, receiver);
      },
    });
    (mockStoreState.payload as { appState: { tabTemplates: unknown[] } }).appState.tabTemplates = [
      {
        title: "Codex",
        command: "codex",
      },
    ];
    transport.searchJiraIssues.mockResolvedValue([
      { ref: BRANCH_ISSUE_REF, summary: "Fix login" },
      { ref: { ...BRANCH_ISSUE_REF, issueId: "1002", issueKey: "ENG-2" }, summary: "Refresh sessions" },
      { ref: { ...BRANCH_ISSUE_REF, issueId: "1003", issueKey: "OPS-1" }, summary: "Update dashboard" },
    ]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label)!;
    await button("Select issues").trigger("click");
    await wrapper.get('input[aria-label="Select ENG-1"]').setValue(true);
    expect(wrapper.get('input[aria-label="Select OPS-1"]').attributes("disabled")).toBeDefined();
    await wrapper.get('input[aria-label="Select ENG-2"]').setValue(true);
    await button("Configure batch (2)").trigger("click");
    await flushPromises();
    const panel = branchPanel(wrapper);
    expect(panel.text()).toContain("2 Jira issues");
    await panel.get(".jira-branch-task textarea").setValue("Run focused tests.");
    await panel
      .findAll("button")
      .find((entry) => entry.text() === "Start 2 issues")!
      .trigger("click");
    expect(panel.attributes("aria-busy")).toBe("true");
    expect(panel.get(".jira-branch-start__fields").attributes("inert")).toBeDefined();
    document
      .querySelector(".jira-branch-overlay")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushPromises();
    expect(branchPanel(wrapper).exists()).toBe(true);
    acceptBatch();
    await flushPromises();
    expect(developmentBatch).toHaveBeenCalledOnce();
    const payload = developmentBatchSchema.parse(developmentBatch.mock.calls[0][0]);
    expect(payload).toMatchObject({
      action: "start",
      items: [
        {
          jiraIssueRef: { issueKey: "ENG-1" },
          target: { provider: "azure", baseBranch: "main", newBranchName: "feature/ENG-1-fix-login" },
          task: expect.stringMatching(/ENG-1[\s\S]*Run focused tests\./u),
          agent: "codex",
        },
        {
          jiraIssueRef: { issueKey: "ENG-2" },
          target: { provider: "azure", baseBranch: "main", newBranchName: "feature/ENG-2-refresh-sessions" },
          task: expect.stringMatching(/ENG-2[\s\S]*Run focused tests\./u),
          agent: "codex",
        },
      ],
    });
    expect(transport.startJiraDevelopment).not.toHaveBeenCalled();
    expect(branchPanel(wrapper).exists()).toBe(false);
  });

  test("Start development: several connections ask for one, the branch is suggested, and one call creates and links it", async () => {
    const wrapper = await openStartDevelopment();
    const panel = branchPanel(wrapper);
    expect(branchPanel(wrapper).exists()).toBe(true);
    expect(panel.text()).not.toMatch(/Worker|Judge|Browse|checkout path|Include from Jira|Task description/);
    const task = (panel.get(".jira-branch-task textarea").element as HTMLTextAreaElement).value;
    expect(task).toContain("Jira issue ENG-1");
    expect(task).toContain(".strideterm/jira/ENG-1/ISSUE.md");
    expect(customSelectProps(branchSelects(wrapper)[0]!).options).toEqual([
      { value: "azure:az-1", label: "Azure DevOps · Azure" },
      { value: "github:gh-1", label: "GitHub · GitHub" },
    ]);
    expect((panel.get(".jira-branch-name input").element as HTMLInputElement).value).toBe("feature/ENG-1-fix-login");
    expect(panel.get("button.jira-branch-start__submit").attributes("disabled")).toBeDefined();
    expect(panel.get("button.jira-branch-start__submit").attributes("title")).toBe("Choose a connection first.");
    await chooseCustomSelect(wrapper, ".jira-branch-start", "azure:az-1", 0);
    expect(branchSelects(wrapper)[3]!.props("modelValue")).toBe("main");
    expect(panel.get("button.jira-branch-start__submit").attributes("disabled")).toBeUndefined();
    await panel.get(".jira-branch-name input").setValue("feature/ENG-1-login-refresh");
    transport.startJiraDevelopment.mockResolvedValueOnce(finishedDevelopment({ launched: false }));
    await panel.get("button.jira-branch-start__submit").trigger("click");
    await flushPromises();
    expect(transport.startJiraDevelopment).toHaveBeenCalledTimes(1);
    expect(transport.startJiraDevelopment).toHaveBeenCalledWith({
      jiraIssueRef: { connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
      target: {
        provider: "azure",
        connectionId: "az-1",
        projectName: "Engineering",
        repositoryId: "repo-1",
        repositoryName: "web",
        remoteUrl: "https://dev.azure.com/org/project/_git/web",
        baseBranch: "main",
        newBranchName: "feature/ENG-1-login-refresh",
      },
      agent: null,
      mode: "analyze",
      idempotencyKey: expect.any(String),
    });
    expectEveryCallToMatch(startJiraDevelopmentSchema, transport.startJiraDevelopment);
    expect(transport.azureQuickFixCreate).not.toHaveBeenCalled();
    // The dialog closes once the run reports the workspace ready.
    expect(branchPanel(wrapper).exists()).toBe(false);
    expect(JSON.parse(localStorage.getItem("strideterm.jira.branchTarget.jira-1.ENG") || "{}")).toMatchObject({
      connectionKey: "azure:az-1",
      repoId: "repo-1",
      baseBranch: "main",
    });
    wrapper.unmount();
  });

  test("Start development on GitHub sends the repository owner and the issue link", async () => {
    transport.githubQuickFixListRepos.mockResolvedValue({
      repositories: [
        {
          name: "web",
          fullName: "acme/web",
          owner: "acme",
          remoteUrl: "https://github.com/acme/web.git",
          defaultBranch: "develop",
        },
      ],
    });
    transport.githubQuickFixListBranches.mockResolvedValue({ branches: ["main", "develop"] });
    const wrapper = await openStartDevelopment();
    await chooseCustomSelect(wrapper, ".jira-branch-start", "github:gh-1", 0);
    expect(branchPanel(wrapper).text()).not.toContain("Project");
    await branchPanel(wrapper).get("button.jira-branch-start__submit").trigger("click");
    await flushPromises();
    expect(transport.startJiraDevelopment).toHaveBeenCalledWith(
      expect.objectContaining({
        jiraIssueRef: { connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
        target: {
          provider: "github",
          connectionId: "gh-1",
          owner: "acme",
          repo: "web",
          remoteUrl: "https://github.com/acme/web.git",
          baseBranch: "develop",
          newBranchName: "feature/ENG-1-fix-login",
        },
      }),
    );
    expectEveryCallToMatch(startJiraDevelopmentSchema, transport.startJiraDevelopment);
    wrapper.unmount();
  });

  test("Start development on GitLab lists projects without a project step and sends the numeric project id", async () => {
    (
      mockStoreState.payload as { appState: { settings: { integrations: Record<string, unknown> } } }
    ).appState.settings.integrations = {
      gitlab: { connections: [{ id: "gl-1", label: "GitLab", profileId: "default" }] },
    };
    transport.gitlabQuickFixListRepos.mockResolvedValue({
      repositories: [
        {
          id: 4242,
          name: "web",
          fullName: "acme/platform/web",
          remoteUrl: "https://gitlab.example.com/acme/platform/web.git",
          defaultBranch: "develop",
        },
      ],
    });
    transport.gitlabQuickFixListBranches.mockResolvedValue({ branches: ["main", "develop"] });
    const wrapper = await openStartDevelopment();
    expect(transport.gitlabQuickFixListRepos).toHaveBeenCalledWith({ connectionId: "gl-1" });
    expect(transport.gitlabQuickFixListBranches).toHaveBeenCalledWith({ connectionId: "gl-1", projectId: "4242" });
    expect(branchPanel(wrapper).text()).not.toContain("Repository");
    expect(branchPanel(wrapper).text()).toContain("Project");
    await branchPanel(wrapper).get("button.jira-branch-start__submit").trigger("click");
    await flushPromises();
    expect(transport.startJiraDevelopment).toHaveBeenCalledWith(
      expect.objectContaining({
        target: {
          provider: "gitlab",
          connectionId: "gl-1",
          projectId: "4242",
          projectPath: "acme/platform/web",
          remoteUrl: "https://gitlab.example.com/acme/platform/web.git",
          baseBranch: "develop",
          newBranchName: "feature/ENG-1-fix-login",
        },
      }),
    );
    expectEveryCallToMatch(startJiraDevelopmentSchema, transport.startJiraDevelopment);
    wrapper.unmount();
  });

  function finishedDevelopment(result: Record<string, unknown>) {
    const outcome = {
      operationId: "op-dev-1",
      kind: "jira.start-development",
      profileId: "default",
      finishedAt: new Date().toISOString(),
      result: { workspaceId: "ws-branch", issueKey: "ENG-1", ...result },
    };
    return { started: true as const, operationId: "op-dev-1", replayed: false, outcome };
  }

  test("Start development keeps the dialog open with the run's progress until the workspace is ready", async () => {
    onlyAzureConnection();
    (mockStoreState.payload as { appState: Record<string, unknown> }).appState.tabTemplates = [
      { id: "codex", title: "Codex", command: "codex" },
    ];
    localStorage.setItem("strideterm.jira.developmentAgent", "codex");
    (mockStoreState.payload as Record<string, unknown>).operations = {
      running: [{ operationId: "op-dev-1", kind: "jira.start-development", profileId: "default", step: "agent" }],
      lastResults: [],
    };
    const wrapper = await openStartDevelopment();
    const panel = branchPanel(wrapper);
    await panel.get("button.jira-branch-start__submit").trigger("click");
    await flushPromises();
    expect(branchPanel(wrapper).exists()).toBe(true);
    expect(panel.get(".jira-branch-start__progress").text()).toBe("Starting Codex…");
    // Waiting is not required: Close hides the dialog and the run goes on.
    const close = panel.findAll(".dialog__footer button").find((button) => button.text() === "Close")!;
    expect(close.attributes("disabled")).toBeUndefined();
    await close.trigger("click");
    expect(branchPanel(wrapper).exists()).toBe(false);
    wrapper.unmount();
  });

  test("Start development settles from the live operation:finished event when the payload has no result", async () => {
    onlyAzureConnection();
    (mockStoreState.payload as { appState: Record<string, unknown> }).appState.tabTemplates = [
      { id: "codex", title: "Codex", command: "codex" },
    ];
    localStorage.setItem("strideterm.jira.developmentAgent", "codex");
    (mockStoreState.payload as Record<string, unknown>).operations = { running: [], lastResults: [] };
    const wrapper = await openStartDevelopment();
    const panel = branchPanel(wrapper);
    await panel.get("button.jira-branch-start__submit").trigger("click");
    await flushPromises();
    expect(branchPanel(wrapper).exists()).toBe(true);
    const handler = transport.onOperationFinished.mock.calls.at(-1)![0] as (event: unknown) => void;
    handler(finishedDevelopment({ launched: true }).outcome);
    await flushPromises();
    expect(branchPanel(wrapper).exists()).toBe(false);
    wrapper.unmount();
  });

  test("unmounting the pane removes its operation:finished listener", async () => {
    onlyAzureConnection();
    const stop = vi.fn();
    transport.onOperationFinished.mockReturnValueOnce(stop);
    const wrapper = await openStartDevelopment();
    expect(transport.onOperationFinished).toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    wrapper.unmount();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test("Start development stops waiting after the deadline and points to the Notification Center", async () => {
    onlyAzureConnection();
    (mockStoreState.payload as { appState: Record<string, unknown> }).appState.tabTemplates = [
      { id: "codex", title: "Codex", command: "codex" },
    ];
    localStorage.setItem("strideterm.jira.developmentAgent", "codex");
    (mockStoreState.payload as Record<string, unknown>).operations = { running: [], lastResults: [] };
    const wrapper = await openStartDevelopment();
    const panel = branchPanel(wrapper);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await panel.get("button.jira-branch-start__submit").trigger("click");
      await flushPromises();
      expect(branchPanel(wrapper).exists()).toBe(true);
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
      await flushPromises();
      expect(branchPanel(wrapper).exists()).toBe(false);
      expect(useNotificationStore().persistentToasts.map((toast) => toast.body)).toContain(
        "The result will appear in the Notification Center.",
      );
    } finally {
      vi.useRealTimers();
    }
    wrapper.unmount();
  });

  test("Start development hands the chosen agent and the instructions as the user edited them", async () => {
    onlyAzureConnection();
    (mockStoreState.payload as { appState: Record<string, unknown> }).appState.tabTemplates = [
      { id: "codex", title: "Codex", command: "codex" },
      { id: "claude", title: "Claude Code", command: "claude --model opus" },
    ];
    localStorage.setItem("strideterm.jira.developmentAgent", "codex");
    (mockStoreState.payload as Record<string, unknown>).operations = {
      running: [],
      lastResults: [finishedDevelopment({ launched: true, agentName: "codex" }).outcome],
    };
    const wrapper = await openStartDevelopment();
    const panel = branchPanel(wrapper);
    // The agent last used is preselected; the options list each installed agent once, plus none.
    const agentSelect = branchPanel(wrapper)
      .get(".jira-branch-agent")
      .findComponent(CustomSelect) as unknown as ReturnType<typeof mount> & { props(key: string): unknown };
    expect(agentSelect.props("modelValue")).toBe("codex");
    expect(customSelectProps(agentSelect).options.map((option) => option.value)).toEqual(["claude", "codex", ""]);
    // Model and effort start at the template's own and override it only when chosen.
    const effortSelect = branchSelects(wrapper).at(-1)!;
    expect(effortSelect.props("modelValue")).toBe("");
    await panel.get(".jira-branch-agent-row input").setValue("gpt-6.1-sol");
    effortSelect.vm.$emit("update:modelValue", "xhigh");
    await flushPromises();
    const textarea = panel.get(".jira-branch-task textarea");
    // Analyze first is the default tab; each tab keeps its own text.
    expect((textarea.element as HTMLTextAreaElement).value).toContain("Analyse Jira issue ENG-1");
    expect((textarea.element as HTMLTextAreaElement).value).toContain("created from `main`");
    const modeTab = (label: string) => panel.findAll(".jira-branch-mode button").find((tab) => tab.text() === label)!;
    expect(modeTab("Analyze first").attributes("aria-selected")).toBe("true");
    await modeTab("Implement").trigger("click");
    expect((textarea.element as HTMLTextAreaElement).value).toContain("You are implementing Jira issue ENG-1");
    await textarea.setValue("Only investigate; report back before changing code.");
    await modeTab("Analyze first").trigger("click");
    expect((textarea.element as HTMLTextAreaElement).value).toContain("Analyse Jira issue ENG-1");
    await modeTab("Implement").trigger("click");
    await panel.get(".jira-branch-name input").setValue("feature/ENG-1-investigate");
    // A branch renamed after the edit leaves the user's text alone.
    expect((textarea.element as HTMLTextAreaElement).value).toBe("Only investigate; report back before changing code.");
    expect(panel.get("button.jira-branch-start__submit").text()).toBe("Start development");
    await panel.get("button.jira-branch-start__submit").trigger("click");
    await flushPromises();
    expect(transport.startJiraDevelopment).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: "codex",
        mode: "implement",
        model: "gpt-6.1-sol",
        effort: "xhigh",
        task: "Only investigate; report back before changing code.",
        target: expect.objectContaining({ newBranchName: "feature/ENG-1-investigate" }),
      }),
    );
    expectEveryCallToMatch(startJiraDevelopmentSchema, transport.startJiraDevelopment);
    expect(localStorage.getItem("strideterm.jira.developmentAgent")).toBe("codex");
    expect(JSON.parse(localStorage.getItem("strideterm.jira.developmentModel.codex") || "null")).toEqual({
      model: "gpt-6.1-sol",
      effort: "xhigh",
    });
    wrapper.unmount();
  });

  test("Start development with one connection hides the picker and preselects it down to the only repository", async () => {
    onlyAzureConnection();
    const wrapper = await openStartDevelopment();
    const panel = branchPanel(wrapper);
    expect(transport.azureQuickFixListProjects).toHaveBeenCalledWith({ connectionId: "az-1" });
    expect(transport.azureQuickFixListBranches).toHaveBeenCalledWith({
      connectionId: "az-1",
      projectName: "Engineering",
      repositoryId: "repo-1",
    });
    expect(panel.text()).not.toContain("Connection");
    expect(branchSelectValues(wrapper)).toEqual(["project-1", "repo-1", "main", ""]);
    expect(panel.get("button.jira-branch-start__submit").attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });

  test("Start development without a connection is disabled, says why and offers to add one from the menu", async () => {
    (
      mockStoreState.payload as { appState: { settings: { integrations: Record<string, unknown> } } }
    ).appState.settings.integrations = {};
    const wrapper = await openFirstIssue();
    const start = headerButton(wrapper, "Start development")!;
    expect(start.attributes("disabled")).toBeDefined();
    expect(start.attributes("title")).toBe("Add an Azure DevOps, GitHub or GitLab connection first");
    await wrapper.get(".jira-detail-header__actions > details:last-child > summary").trigger("click");
    const add = wrapper
      .findAll(".jira-extra-actions__menu [role=menuitem]")
      .find((item) => item.text().includes("Add Azure DevOps connection"))!;
    await add.trigger("click");
    expect(transport.openAzureConnectionDialog).toHaveBeenCalledWith("");
    const addGithub = wrapper
      .findAll(".jira-extra-actions__menu [role=menuitem]")
      .find((item) => item.text().includes("Add GitHub connection"))!;
    await addGithub.trigger("click");
    expect(transport.openGitHubConnectionDialog).toHaveBeenCalledWith("");
    const addGitlab = wrapper
      .findAll(".jira-extra-actions__menu [role=menuitem]")
      .find((item) => item.text().includes("Add GitLab connection"))!;
    await addGitlab.trigger("click");
    expect(transport.openGitLabConnectionDialog).toHaveBeenCalledWith("");
    wrapper.unmount();
  });

  test("Start development applies the saved repository target by itself and focuses the branch name", async () => {
    transport.getJiraRepoBindingPreference.mockResolvedValue({
      provider: "azure",
      connectionId: "az-1",
      projectId: "project-1",
      repoId: "repo-1",
      repoName: "web",
      remoteUrl: "https://dev.azure.com/org/project/_git/web",
      baseBranch: "develop",
    });
    transport.getJiraIssue.mockResolvedValue({
      ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
      summary: "Fix login",
      status: "In Progress",
      projectKey: "ENG",
    });
    const wrapper = await openStartDevelopment();
    expect(branchSelectValues(wrapper)).toEqual(["azure:az-1", "project-1", "repo-1", "develop", ""]);
    expect(document.activeElement).toBe(branchPanel(wrapper).get(".jira-branch-name input").element);
    wrapper.unmount();
  });

  test("Start development prefers the target last used for the Jira project", async () => {
    localStorage.setItem(
      "strideterm.jira.branchTarget.jira-1.ENG",
      JSON.stringify({ connectionKey: "azure:az-1", projectId: "project-1", repoId: "repo-1", baseBranch: "develop" }),
    );
    const wrapper = await openStartDevelopment();
    expect(branchSelects(wrapper)[3]!.props("modelValue")).toBe("develop");
    wrapper.unmount();
  });

  test("a refused Start development stays in the dialog with the reason and an error toast", async () => {
    transport.startJiraDevelopment.mockRejectedValueOnce(
      new Error("The GitHub connection is not available in this profile."),
    );
    const wrapper = await openStartDevelopment();
    await chooseCustomSelect(wrapper, ".jira-branch-start", "azure:az-1", 0);
    await branchPanel(wrapper).get("button.jira-branch-start__submit").trigger("click");
    await flushPromises();
    expect(branchPanel(wrapper).get("[role=alert]").text()).toContain("Could not start development");
    expect(branchPanel(wrapper).get("[role=alert]").text()).toContain(
      "The GitHub connection is not available in this profile.",
    );
    expect(
      useNotificationStore().persistentToasts.some((toast) => toast.title === "Could not start development on ENG-1"),
    ).toBe(true);
    expect(branchPanel(wrapper).exists()).toBe(true);
    wrapper.unmount();
  });

  test("an issue with a linked branch workspace offers Open branch and moves New branch into the menu", async () => {
    addPayloadWorkspace(linkedBranchWorkspace());
    const wrapper = await openFirstIssue();
    expect(headerButton(wrapper, "Start development")).toBeUndefined();
    const open = headerButton(wrapper, "Open branch")!;
    expect(open.attributes("title")).toBe("Switch to feature/ENG-1-fix-login, the branch workspace linked to ENG-1.");
    await open.trigger("click");
    await flushPromises();
    expect(transport.activateWorkspace).toHaveBeenCalledWith("ws-branch");
    await wrapper.get(".jira-detail-header__actions > details:last-child > summary").trigger("click");
    const newBranch = wrapper
      .findAll(".jira-extra-actions__menu [role=menuitem]")
      .find((item) => item.text().includes("New branch…"))!;
    await newBranch.trigger("click");
    await flushPromises();
    expect(branchPanel(wrapper).exists()).toBe(true);
    wrapper.unmount();
  });

  test("the Development section lists the linked branch workspace with its repository and opens it", async () => {
    addPayloadWorkspace(linkedBranchWorkspace());
    const wrapper = await openFirstIssue();
    const section = wrapper.get(".jira-development-links");
    expect(section.text()).toContain("Branch");
    expect(section.text()).toContain("feature/ENG-1-fix-login");
    expect(section.text()).toContain("web");
    expect(section.text()).toContain("from main");
    await section.get("button").trigger("click");
    await flushPromises();
    expect(transport.activateWorkspace).toHaveBeenCalledWith("ws-branch");
    wrapper.unmount();
  });

  test("a workspace of another profile, a task workspace and a plain link are not branch workspaces of the issue", async () => {
    addPayloadWorkspace(linkedBranchWorkspace({ id: "ws-other", profileId: "other" }));
    addPayloadWorkspace(linkedBranchWorkspace({ id: "ws-task", kind: "task" }));
    addPayloadWorkspace(linkedBranchWorkspace({ id: "ws-linked", quickfix: null }));
    const wrapper = await openFirstIssue();
    expect(headerButton(wrapper, "Start development")).toBeDefined();
    expect(wrapper.find(".jira-development-links").exists()).toBe(false);
    wrapper.unmount();
  });

  test("Views → Recent lists linked branch workspaces of the connection", async () => {
    addPayloadWorkspace(linkedBranchWorkspace());
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    const recent = wrapper
      .findAll(".jira-views-menu__panel [role=menuitem]")
      .find((item) => item.text().includes("ENG-1 · feature/ENG-1-fix-login"))!;
    expect(recent.text()).toContain("Development · Branch");
    await recent.trigger("click");
    await flushPromises();
    expect(transport.activateWorkspace).toHaveBeenCalledWith("ws-branch");
    wrapper.unmount();
  });

  test("board cards and list rows of an issue with a linked branch workspace carry a branch marker naming it", async () => {
    addPayloadWorkspace(linkedBranchWorkspace());
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    const row = wrapper.get(".jira-issue .jira-branch-badge");
    expect(row.attributes("title")).toBe("Branch workspace: feature/ENG-1-fix-login");
    await showBoardView(wrapper);
    await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
    await flushPromises();
    const card = wrapper.get(".jira-board-issue .jira-branch-badge");
    expect(card.attributes("title")).toBe("Branch workspace: feature/ENG-1-fix-login");
    wrapper.unmount();
  });

  test("an issue without a linked branch workspace has no marker", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    expect(wrapper.find(".jira-issue").exists()).toBe(true);
    expect(wrapper.find(".jira-branch-badge").exists()).toBe(false);
    wrapper.unmount();
  });

  test("previews remote links and worklogs as separate confirmed operations", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    await wrapper.find(".jira-issue").trigger("click");
    await flushPromises();
    const more = wrapper.get(".jira-detail-header__actions > details:last-child");
    await more
      .findAll("[role=menuitem]")
      .find((item) => item.text() === "Add link…")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.get(".jira-write-details").element).toHaveProperty("open", true);
    await wrapper.find('.jira-write input[type="url"]').setValue("https://github.com/org/repo/pull/5");
    await wrapper
      .findAll(".jira-write input")
      .find((input) => input.attributes("required") !== undefined && input.attributes("type") !== "url")!
      .setValue("Review PR");
    transport.previewJiraWrite.mockResolvedValueOnce({
      token: "remote-link-token",
      intent: "Add a link to ENG-1",
      preview: "Add remote link",
      account: { displayName: "Build Bot", purpose: "technical" },
    });
    await wrapper
      .findAll(".jira-write button")
      .find((button) => button.text().startsWith("Review"))!
      .trigger("click");
    await flushPromises();
    expect(transport.previewJiraWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "remote-link",
        url: "https://github.com/org/repo/pull/5",
        title: "Review PR",
        globalId: "https://github.com/org/repo/pull/5",
        intent: "Add a link to ENG-1",
      }),
    );
    expectEveryCallToMatch(jiraWritePreviewSchema, transport.previewJiraWrite);
    await wrapper.find('[role="dialog"] button').trigger("click");
    await flushPromises();
    expectEveryCallToMatch(jiraWriteExecuteSchema, transport.executeJiraWrite);
    expect(wrapper.get(".jira-write-details").text()).toContain("Link added to ENG-1.");

    await more
      .findAll("[role=menuitem]")
      .find((item) => item.text() === "Log work…")!
      .trigger("click");
    await flushPromises();
    await wrapper.find('.jira-write input[placeholder="1h 30m"]').setValue("30m");
    await wrapper.find('.jira-write input[type="datetime-local"]').setValue("2026-10-23T09:30");
    await wrapper.find(".jira-write textarea").setValue("Investigated regression");
    transport.previewJiraWrite.mockResolvedValueOnce({
      token: "worklog-token",
      intent: "Log work on ENG-1",
      preview: "30m",
      account: { displayName: "Build Bot", purpose: "technical" },
    });
    await wrapper
      .findAll(".jira-write button")
      .find((button) => button.text().startsWith("Review"))!
      .trigger("click");
    await flushPromises();
    expect(transport.previewJiraWrite).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "worklog",
        seconds: 1800,
        started: new Date("2026-10-23T09:30").toISOString(),
        comment: "Investigated regression",
        intent: "Log work on ENG-1",
      }),
    );
    expectEveryCallToMatch(jiraWritePreviewSchema, transport.previewJiraWrite);
  });
});
