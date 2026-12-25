import { describe, it, expect, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import CustomSelect from "../common/CustomSelect.vue";
import QuickFixWizardDialog from "../dialogs/QuickFixWizardDialog.vue";
import { apiKey } from "../../types/keys.js";
import { useGitHubIssuesNavigation } from "../../stores/github-issues-navigation.js";
import { formatExactTime, formatRelativeAgeLong } from "../../app/relative-age.js";
import { useNotificationStore } from "../../stores/notifications.js";
import {
  registerJiraHeaderSearchSuiteHooks,
  setup,
  type AnyApi,
  type,
  connection,
  jiraInbox,
  mountedWrappers,
} from "../../../test/helpers/JiraHeaderSearch-harness.js";

const ghReady = {
  ok: true,
  reason: "ok",
  platform: "linux",
  host: "github.com",
  minVersion: "2.99.0",
  version: "2.103.3",
  ghLogin: "me",
};
const createdIssue = (repository: string) => ({
  provider: "github",
  connectionId: "gh-create",
  repository,
  id: "600",
  number: 44,
  title: "Handle expired sessions",
  state: "open",
  url: `https://github.com/${repository}/issues/44`,
});

/** Opens "New issue", fills the title, attaches one PNG and submits; `repositoryFilters` prefills the repository. */
async function submitNewIssueWithAttachment(title: string): Promise<HTMLFormElement> {
  Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
    .find((button) => button.textContent?.trim() === "New issue")
    ?.click();
  await flushPromises();
  const form = document.querySelector<HTMLFormElement>(".jira-header-search__github-issue form")!;
  const field = form.querySelectorAll("input")[1]!;
  field.value = title;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  Array.from(form.querySelectorAll<HTMLButtonElement>("button"))
    .find((button) => button.textContent?.trim() === "Add files")
    ?.click();
  await flushPromises();
  const input = form.querySelector<HTMLInputElement>('input[type="file"]')!;
  const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])], "a.png", {
    type: "image/png",
  });
  Object.defineProperty(input, "files", { value: [png], configurable: true });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await flushPromises();
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await flushPromises();
  return form;
}

describe("JiraHeaderSearch", () => {
  registerJiraHeaderSearchSuiteHooks();

  it("uses the shared issue source selector to search GitLab alongside GitHub", async () => {
    const searchGitLabIssues = vi.fn().mockResolvedValue({ issues: [], partial: false });
    const { store, wrapper } = setup(
      {
        listJiraConnections: vi.fn().mockResolvedValue([]),
        listGitLabIssueProjects: vi.fn().mockResolvedValue({ projects: [], partial: false }),
        searchGitLabIssues,
      },
      [],
    );
    store.payload = {
      ...store.payload,
      github: { connections: [{ id: "gh-1", enabled: true, profileId: "default" }] },
      gitlab: {
        connections: [
          {
            id: "gl-1",
            enabled: true,
            profileId: "default",
            hostUrl: "https://gitlab.example",
            currentUserId: "42",
          },
        ],
      },
    } as AnyApi;
    await flushPromises();
    expect(wrapper.get("input").attributes("aria-label")).toBe("Search GitHub");
    await wrapper.get("input").trigger("focus");
    wrapper.findComponent(CustomSelect).vm.$emit("update:modelValue", "gitlab");
    await flushPromises();
    expect(wrapper.get("input").attributes("aria-label")).toBe("Search GitLab");
    await type(wrapper, "payments");
    expect(searchGitLabIssues).toHaveBeenLastCalledWith({
      connectionId: "gl-1",
      search: "payments",
      state: "all",
    });
  });

  it("searches Gitea issues from the provider selector and opens details for development", async () => {
    const giteaRequest = vi.fn(async (request: AnyApi) => {
      if (request.operation === "repositories") return { repositories: [{ fullName: "acme/widgets" }] };
      if (request.operation === "issues")
        return {
          items: [
            {
              id: 8,
              number: 42,
              title: "Build the new dashboard",
              body: "Issue body",
              state: "open",
              user: { login: "alice" },
              labels: [],
              repositoryName: "acme/widgets",
              html_url: "https://gitea.example/acme/widgets/issues/42",
            },
          ],
          partial: false,
        };
      if (request.operation === "issue")
        return {
          issue: {
            id: 8,
            number: 42,
            title: "Build the new dashboard",
            body: "Issue body",
            state: "open",
            user: { login: "alice" },
            labels: [],
          },
        };
      throw new Error(`Unexpected Gitea operation: ${request.operation}`);
    });
    const giteaConnection = {
      id: "gt-1",
      label: "Gitea test",
      hostUrl: "https://gitea.example",
      profileId: "default",
      enabled: true,
      repositoryFilters: [],
    };
    const { store, wrapper } = setup({
      listJiraConnections: vi.fn().mockResolvedValue([connection("jira-1", "Jira one")]),
      searchJiraIssues: vi.fn().mockResolvedValue({ issues: [] }),
      giteaRequest,
    });
    vi.spyOn(store, "giteaRequest").mockImplementation(giteaRequest);
    store.payload = {
      ...store.payload,
      appState: {
        ...store.payload!.appState,
        settings: { integrations: { gitea: { enabled: true, connections: [giteaConnection] } } },
      },
      gitea: { connections: [giteaConnection] },
    } as AnyApi;
    const startDevelopment = vi.spyOn(store, "openGiteaIssueDevelopment").mockImplementation(() => undefined);
    await flushPromises();
    await wrapper.find("input").trigger("focus");
    await flushPromises();
    const source = document.querySelector<HTMLButtonElement>('button[aria-label="Issue source"]');
    expect(source).not.toBeNull();
    source!.click();
    await flushPromises();
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (entry) => entry.textContent?.trim() === "Gitea",
    );
    expect(option).toBeDefined();
    option!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();
    expect(document.querySelector('button[aria-label="Gitea connection"]')?.textContent).toContain("Gitea test");
    expect(giteaRequest.mock.calls.map(([request]) => request.operation)).toContain("repositories");
    const input = wrapper.get<HTMLInputElement>('input[aria-label="Search Gitea"]');
    await input.setValue("dashboard");
    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(giteaRequest).toHaveBeenCalledWith({
      operation: "issues",
      connectionId: "gt-1",
      query: "dashboard",
      state: "all",
    });
    expect(document.body.textContent).toContain("Build the new dashboard");
    document.querySelector<HTMLButtonElement>('button[aria-label="Gitea search repository"]')!.click();
    await flushPromises();
    const repositoryOption = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (entry) => entry.textContent?.trim() === "acme/widgets",
    );
    expect(repositoryOption).toBeDefined();
    repositoryOption!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();
    await input.setValue("dashboard local");
    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(giteaRequest).toHaveBeenCalledWith({
      operation: "issues",
      connectionId: "gt-1",
      repository: "acme/widgets",
      query: "dashboard local",
      state: "all",
    });
    document.querySelector<HTMLButtonElement>(".gitea-header-search__result")!.click();
    await flushPromises();
    expect(document.body.textContent).toContain("Issue body");
    Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.trim() === "Start development")!
      .click();
    await flushPromises();
    expect(startDevelopment).toHaveBeenCalledWith({
      connectionId: "gt-1",
      repository: "acme/widgets",
      number: 42,
      title: "Build the new dashboard",
      url: "https://gitea.example/acme/widgets/issues/42",
    });
  });

  it("keeps the result screen with Start development when an attachment of the new issue failed", async () => {
    const repository = "acme/widgets";
    const issue = createdIssue(repository);
    const createGitHubIssue = vi.fn().mockResolvedValue({ state: "created", issue });
    const { store, wrapper } = setup({
      listJiraConnections: vi.fn().mockResolvedValue([]),
      createGitHubIssue,
      getGitHubCliStatus: vi.fn().mockResolvedValue(ghReady),
      addGitHubIssueAttachments: vi.fn().mockRejectedValue(new Error("upload broke")),
      githubQuickFixCreate: vi.fn(),
    });
    const openDevelopment = vi.spyOn(store, "openGitHubIssueDevelopment").mockImplementation(() => undefined);
    const toast = vi.spyOn(useNotificationStore(), "pushEphemeralToast");
    store.payload = {
      ...store.payload,
      github: {
        connections: [{ id: "gh-create", enabled: true, profileId: "default", repositoryFilters: [repository] }],
      },
    } as AnyApi;
    await flushPromises();
    await wrapper.find("input").trigger("focus");
    await submitNewIssueWithAttachment(issue.title);
    expect(document.body.textContent).toContain("Some attachments were not uploaded");
    expect(document.querySelector(`a[href="${issue.url}"]`)?.textContent?.trim()).toBe(`${repository}#44`);
    expect(document.querySelector(".jira-header-search__github-issue h3")?.textContent).toBe("New GitHub issue");
    expect(toast).not.toHaveBeenCalled();
    Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
      .find((entry) => entry.textContent?.trim() === "Start development")!
      .click();
    await flushPromises();
    expect(openDevelopment).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "600", repository }));
  });

  it("opens the created issue and toasts when no attachments are involved, also in the Issues tab", async () => {
    const repository = "acme/widgets";
    const issue = createdIssue(repository);
    const { store, wrapper } = setup(
      {
        listJiraConnections: vi.fn().mockResolvedValue([]),
        createGitHubIssue: vi.fn().mockResolvedValue({ state: "created", issue }),
        searchGitHubIssues: vi.fn().mockResolvedValue({ issues: [issue], exact: true, partial: false }),
        updateGitHubIssue: vi.fn(),
      },
      [jiraInbox],
      { githubPane: true },
    );
    const toast = vi.spyOn(useNotificationStore(), "pushEphemeralToast");
    store.payload = {
      ...store.payload,
      github: {
        connections: [{ id: "gh-create", enabled: true, profileId: "default", repositoryFilters: [repository] }],
      },
    } as AnyApi;
    await flushPromises();
    Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.trim() === "New issue")
      ?.click();
    await flushPromises();
    const form = document.querySelector<HTMLFormElement>(".jira-header-search__github-issue form")!;
    const title = form.querySelectorAll("input")[1]!;
    title.value = issue.title;
    title.dispatchEvent(new Event("input", { bubbles: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushPromises();
    expect(document.querySelector(".jira-header-search__github-issue h3")?.textContent).toBe(issue.title);
    expect(document.body.textContent).not.toContain("Issue created.");
    expect(toast).toHaveBeenCalledExactlyOnceWith({ title: "Issue created", body: `${repository}#44` });
  });

  it("shows the GitHub status of an open issue in the row and detail pill, and ignores it on a closed one", async () => {
    const base = { ...createdIssue("acme/widgets"), connectionId: "gh-status" };
    const started = {
      ...base,
      id: "601",
      number: 51,
      title: "Started one",
      status: { name: "In progress", category: "started" },
    };
    const backlog = {
      ...base,
      id: "602",
      number: 52,
      title: "Backlog one",
      status: { name: "Backlog", category: "backlog" },
    };
    const closed = {
      ...base,
      id: "603",
      number: 53,
      title: "Closed one",
      state: "closed" as const,
      status: { name: "In progress", category: "started" },
    };
    const { store } = setup(
      {
        listJiraConnections: vi.fn().mockResolvedValue([]),
        searchGitHubIssues: vi
          .fn()
          .mockResolvedValue({ issues: [started, backlog, closed], exact: false, partial: false }),
      },
      [jiraInbox],
      { githubPane: true },
    );
    store.payload = {
      ...store.payload,
      github: {
        connections: [{ id: "gh-status", enabled: true, profileId: "default", repositoryFilters: ["acme/widgets"] }],
      },
    } as AnyApi;
    await flushPromises();
    const pills = Array.from(document.querySelectorAll<HTMLElement>(".jira-header-search__state"));
    expect(pills.map((pill) => pill.textContent?.trim())).toEqual(["In progress", "Backlog", "closed"]);
    expect(pills.map((pill) => pill.dataset.githubState)).toEqual(["open", "open", "closed"]);
    expect(pills.map((pill) => pill.dataset.githubStatusCategory)).toEqual(["started", "backlog", undefined]);
    expect(pills[0]!.title).toBe("Status on GitHub: In progress (open)");
    document.querySelector<HTMLElement>(".jira-issue-row__main")!.click();
    await flushPromises();
    const badge = document.querySelector<HTMLElement>(".jira-header-search__state--detail")!;
    expect(badge.textContent?.trim()).toBe("In progress");
    expect(badge.dataset.githubStatusCategory).toBe("started");
    expect(badge.title).toBe("Status on GitHub: In progress (open)");
  });

  it("applies a changed filter at once in the Issues tab, without Search", async () => {
    const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false });
    const { store } = setup({ listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues }, [jiraInbox], {
      githubPane: true,
    });
    store.payload = {
      ...store.payload,
      github: {
        connections: [{ id: "gh-apply", enabled: true, profileId: "default", repositoryFilters: ["acme/widgets"] }],
      },
    } as AnyApi;
    await flushPromises();
    const callsBefore = searchGitHubIssues.mock.calls.length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      document.querySelector<HTMLInputElement>(".jira-header-search__sources input[type=checkbox]")?.click();
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(callsBefore);
      vi.advanceTimersByTime(1000);
    } finally {
      vi.useRealTimers();
    }
    await flushPromises();
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      expect.objectContaining({ connectionId: "gh-apply", assignedToMe: true }),
      expect.any(AbortSignal),
    );
    expect(document.body.textContent).not.toContain("Select Search or Refresh to apply these filters.");
  });

  it("creates an issue in the selected GitHub repository and requires review after an unverified result", async () => {
    const repository = "acme/widgets";
    const issue = {
      provider: "github",
      connectionId: "gh-create",
      repository,
      id: "600",
      number: 44,
      title: "Handle expired sessions",
      state: "open",
      url: `https://github.com/${repository}/issues/44`,
    };
    const createGitHubIssue = vi
      .fn()
      .mockResolvedValueOnce({ state: "created", issue })
      .mockResolvedValueOnce({ state: "uncertain", repositoryUrl: `https://github.com/${repository}/issues` });
    const { store, wrapper } = setup({
      listJiraConnections: vi.fn().mockResolvedValue([]),
      createGitHubIssue,
      searchGitHubIssues: vi.fn().mockResolvedValue({ issues: [issue], exact: true, partial: false }),
    });
    const toast = vi.spyOn(useNotificationStore(), "pushEphemeralToast");
    store.payload = {
      ...store.payload,
      github: {
        connections: [{ id: "gh-create", enabled: true, profileId: "default", repositoryFilters: [repository] }],
      },
    } as AnyApi;
    await flushPromises();
    await wrapper.find("input").trigger("focus");
    const click = async (label: string) => {
      const button = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
        (entry) => entry.textContent?.trim() === label,
      );
      expect(button).toBeDefined();
      button?.click();
      await flushPromises();
    };
    const fillAndSubmit = async () => {
      const form = document.querySelector<HTMLFormElement>(".jira-header-search__github-issue form")!;
      const [repo, title] = Array.from(form.querySelectorAll("input"));
      expect(repo.value).toBe(repository);
      title.value = issue.title;
      title.dispatchEvent(new Event("input", { bubbles: true }));
      await flushPromises();
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await flushPromises();
    };
    await click("New issue");
    expect(createGitHubIssue).not.toHaveBeenCalled();
    await fillAndSubmit();
    expect(createGitHubIssue).toHaveBeenLastCalledWith({
      connectionId: issue.connectionId,
      repository,
      title: issue.title,
      body: "",
    });
    // A plain success opens the new issue and confirms with a toast instead of keeping the result screen.
    expect(document.querySelector(".jira-header-search__github-issue h3")?.textContent).toBe(issue.title);
    expect(document.body.textContent).not.toContain("Issue created.");
    expect(toast).toHaveBeenCalledExactlyOnceWith({ title: "Issue created", body: `${repository}#44` });
    await click("Back to results");

    await click("New issue");
    await fillAndSubmit();
    expect(document.body.textContent).toContain("Check the repository before creating another issue.");
    expect(document.querySelector(".jira-header-search__github-issue form")).toBeNull();
    expect(document.querySelector(`a[href="https://github.com/${repository}/issues"]`)).not.toBeNull();
    expect(createGitHubIssue).toHaveBeenCalledTimes(2);
    // The unverified result keeps the result screen and raises no success toast.
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "offers issue development from the verified detail on desktop only (remote=%s)",
    async (isRemote) => {
      const githubIssue = {
        provider: "github",
        connectionId: "gh-development",
        repository: "acme/widgets",
        id: "100",
        number: 44,
        title: "Handle expired sessions",
        state: "open",
        url: "https://github.com/acme/widgets/issues/44",
      };
      const githubQuickFixCreate = vi.fn().mockResolvedValue(undefined);
      const api = {
        isRemote,
        githubQuickFixCreate,
        githubQuickFixListRepos: vi.fn().mockResolvedValue({
          repositories: [
            {
              owner: "acme",
              name: "widgets",
              fullName: "acme/widgets",
              defaultBranch: "main",
              remoteUrl: "https://github.com/acme/widgets.git",
            },
          ],
        }),
        githubQuickFixListBranches: vi.fn().mockResolvedValue({ branches: ["main"] }),
        listJiraConnections: vi.fn().mockResolvedValue([]),
        searchGitHubIssues: vi.fn().mockResolvedValue({ issues: [githubIssue], exact: true, partial: false }),
      };
      const { store, wrapper } = setup(api);
      const connections = [
        {
          id: githubIssue.connectionId,
          enabled: true,
          profileId: "default",
          hostUrl: "https://github.com",
        },
      ];
      store.payload = {
        ...store.payload,
        appState: { ...store.payload?.appState, settings: { integrations: { github: { connections } } } },
        github: { connections },
      } as AnyApi;
      await flushPromises();
      await type(wrapper, "acme/widgets#44");
      const detail = document.querySelector(".jira-header-search__github-issue");
      expect(detail?.querySelector("h3")?.textContent).toBe(githubIssue.title);
      const start = Array.from(detail?.querySelectorAll("button") ?? []).find(
        (button) => button.textContent?.trim() === "Start development",
      );
      if (isRemote) {
        expect(start).toBeUndefined();
        expect(githubQuickFixCreate).not.toHaveBeenCalled();
        return;
      }
      expect(start).toBeDefined();
      store.init({ ...api, onStateUpdated: vi.fn(), getState: vi.fn().mockResolvedValue(store.payload) } as AnyApi);
      start?.click();
      expect(store.overlay).toBe("QuickFixWizardDialog");
      const wizard = mount(QuickFixWizardDialog, {
        props: store.overlayProps as AnyApi,
        global: { provide: { [apiKey as symbol]: api } },
      });
      mountedWrappers.push(wizard);
      await flushPromises();
      expect(githubQuickFixCreate).not.toHaveBeenCalled();
      const create = wizard.findAll("button").find((button) => button.text() === "Create workspace");
      expect(create).toBeDefined();
      await create?.trigger("click");
      await flushPromises();
      expect(githubQuickFixCreate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          githubIssueRef: {
            connectionId: githubIssue.connectionId,
            origin: "https://github.com",
            repository: githubIssue.repository,
            issueId: githubIssue.id,
            number: githubIssue.number,
          },
          owner: "acme",
          repo: "widgets",
          baseBranch: "main",
        }),
      );
    },
  );

  it("links and unlinks the selected GitHub issue using the chosen Git workspace", async () => {
    const issue = {
      provider: "github",
      connectionId: "gh-link",
      repository: "acme/widgets",
      id: "100",
      number: 44,
      title: "Handle expired sessions",
      state: "open",
      url: "https://github.com/acme/widgets/issues/44",
    };
    const ref = {
      connectionId: issue.connectionId,
      repository: issue.repository,
      issueId: issue.id,
      number: issue.number,
    };
    const linkGitHubIssue = vi.fn().mockResolvedValue({ ok: true });
    const unlinkGitHubIssue = vi.fn().mockResolvedValue({ ok: true });
    const { store, wrapper } = setup(
      {
        listJiraConnections: vi.fn().mockResolvedValue([]),
        linkGitHubIssue,
        unlinkGitHubIssue,
        updateGitHubIssue: vi.fn(),
        searchGitHubIssues: vi.fn().mockResolvedValue({ issues: [issue], exact: true, partial: false }),
      },
      [
        { id: "worktree", name: "Current Git worktree", kind: "terminal", profileId: "default", gitRoots: ["/repo"] },
        { id: "foreign", name: "Foreign Git worktree", kind: "terminal", profileId: "other", gitRoots: ["/other"] },
      ],
      { githubPane: true },
    );
    store.payload = {
      ...store.payload,
      github: { connections: [{ id: issue.connectionId, enabled: true, profileId: "default" }] },
    } as AnyApi;
    await flushPromises();
    await type(wrapper, "acme/widgets#44");
    // Linking is in the More menu of the Issues tab.
    expect(document.querySelector('button[aria-label="Git workspace for this issue"]')).toBeNull();
    Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find((entry) => entry.textContent?.trim() === "Link to workspace…")!
      .click();
    await flushPromises();

    document.querySelector<HTMLButtonElement>('button[aria-label="Git workspace for this issue"]')?.click();
    await flushPromises();
    const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
    expect(options.some((entry) => entry.textContent?.trim() === "Foreign Git worktree")).toBe(false);
    const target = options.find((entry) => entry.textContent?.trim() === "Current Git worktree");
    expect(target).toBeDefined();
    target?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();
    const clickLinkAction = async (label: string) => {
      const button = Array.from(
        document.querySelectorAll<HTMLButtonElement>(".jira-header-search__workspace-link button"),
      ).find((entry) => entry.textContent?.trim() === label);
      expect(button).toBeDefined();
      button?.click();
      await flushPromises();
    };
    await clickLinkAction("Link issue");
    expect(linkGitHubIssue).toHaveBeenCalledExactlyOnceWith({ workspaceId: "worktree", ref });
    store.payload = {
      ...store.payload,
      appState: {
        ...store.payload?.appState,
        workspaces: store.payload?.appState?.workspaces.map((workspace) =>
          workspace.id !== "worktree"
            ? workspace
            : {
                ...workspace,
                githubWorkItems: [
                  { ref: { ...ref, origin: "https://github.com" }, summary: issue.title, status: "open" },
                ],
              },
        ),
      },
    } as AnyApi;
    await flushPromises();
    await clickLinkAction("Unlink issue");
    expect(unlinkGitHubIssue).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "worktree",
      ref,
      origin: "https://github.com",
    });
  });

  it("shows an issue in quick search as a preview: no filters, no editing, one row of actions", async () => {
    const row = {
      provider: "github",
      connectionId: "gh",
      repository: "acme/widgets",
      id: "100",
      number: 42,
      title: "Add login telemetry",
      state: "open",
      url: "https://github.com/acme/widgets/issues/42",
      discussion: { total: 0, state: "complete", comments: [] },
    };
    const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [row], exact: true, partial: false });
    const { store, wrapper } = setup(
      {
        listJiraConnections: vi.fn().mockResolvedValue([]),
        searchGitHubIssues,
        updateGitHubIssue: vi.fn(),
        addGitHubIssueAttachments: vi.fn(),
        githubQuickFixCreate: vi.fn(),
      },
      [jiraInbox, { id: "ws-gh-inbox", name: "GitHub", profileId: "default", kind: "github" }],
    );
    store.payload = {
      ...store.payload,
      github: { connections: [{ id: "gh", enabled: true, profileId: "default" }] },
    } as AnyApi;
    await flushPromises();
    await type(wrapper, "acme/widgets#42");
    const issueView = document.querySelector(".jira-header-search__github-issue")!;
    expect(document.querySelector(".jira-header-search__sources")).toBeNull();
    const labels = Array.from(issueView.querySelectorAll("button, a.button")).map(
      (el) => el.getAttribute("aria-label") || el.textContent?.trim(),
    );
    expect(labels).toEqual(["Back to results", "Open on GitHub", "Close search", "Start development", "Open in inbox"]);
    await issueView
      .querySelector<HTMLButtonElement>("button")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushPromises();
    expect(document.querySelector(".jira-header-search__sources")).not.toBeNull();
  });

  it("hands an opened GitHub issue over to the Issues tab of the profile's GitHub inbox", async () => {
    const row = {
      provider: "github",
      connectionId: "gh",
      repository: "acme/widgets",
      id: "100",
      number: 42,
      title: "Add login telemetry",
      state: "open",
      url: "https://github.com/acme/widgets/issues/42",
    };
    const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [row], exact: true, partial: false });
    const githubInbox = { id: "ws-gh-inbox", name: "GitHub", profileId: "default", kind: "github" };
    const { store, wrapper, activateWorkspace } = setup(
      { listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues },
      [jiraInbox, githubInbox],
    );
    store.payload = {
      ...store.payload,
      github: { connections: [{ id: "gh", enabled: true, profileId: "default" }] },
    } as AnyApi;
    await flushPromises();
    await type(wrapper, "acme/widgets#42");
    const button = document.querySelector<HTMLButtonElement>('button[title^="Show this issue in the Issues tab"]')!;
    expect(button.textContent?.trim()).toBe("Open in inbox");
    button.click();
    await flushPromises();
    expect(activateWorkspace).toHaveBeenCalledWith("ws-gh-inbox");
    expect(useGitHubIssuesNavigation().request).toMatchObject({ workspaceId: "ws-gh-inbox", issue: { id: "100" } });
    expect(document.querySelector(".jira-header-search__panel")).toBeNull();
  });

  it("loads the selected issue detail in the Issues tab, where it can be edited", async () => {
    const row = {
      provider: "github",
      connectionId: "gh",
      repository: "acme/widgets",
      id: "100",
      number: 42,
      title: "Add login telemetry",
      state: "open",
      url: "https://github.com/acme/widgets/issues/42",
    };
    const searchGitHubIssues = vi
      .fn()
      // The search the tab opens with.
      .mockResolvedValueOnce({ issues: [], exact: false, partial: false })
      .mockResolvedValueOnce({ issues: [row], exact: true, partial: false })
      .mockResolvedValueOnce({
        issues: [
          {
            ...row,
            body: "The issue body",
            locked: true,
            state: "closed",
            createdAt: "2026-03-01T09:00:00Z",
            closedAt: "2026-03-02T09:00:00Z",
            updatedAt: "2026-03-03T09:00:00Z",
            closeReason: "not_planned",
            milestone: "Next release",
            author: "reporter",
            assignees: ["maintainer"],
            labels: ["bug", "triage"],
            projects: {
              state: "partial",
              nextPage: { cursor: "more-projects", number: 3 },
              entries: [{ title: "Release work", url: "https://github.com/orgs/acme/projects/2" }],
            },
            activity: {
              state: "partial",
              nextPage: 3,
              events: [
                { id: "5", kind: "closed", actor: "octocat", createdAt: "2026-03-02T09:00:00Z", detail: "" },
                {
                  id: "reference:1",
                  kind: "cross-referenced",
                  actor: "octocat",
                  createdAt: "2026-03-02T10:00:00Z",
                  detail: "acme/service#4",
                  url: "https://github.com/acme/service/pull/4",
                },
              ],
            },
            projectActivity: {
              state: "partial",
              nextPage: { cursor: "older-project-activity", number: 2 },
              events: [
                {
                  id: "project-event",
                  kind: "ProjectV2ItemStatusChangedEvent",
                  actor: "octocat",
                  createdAt: "2026-03-02T10:00:00Z",
                  project: { title: "Release work", url: "https://github.com/orgs/acme/projects/2" },
                  transition: "Todo → Done",
                },
              ],
            },
            discussion: {
              total: 2,
              state: "partial",
              nextPage: 3,
              comments: [
                {
                  id: "3",
                  author: "octocat",
                  body: "A follow-up",
                  createdAt: "2026-03-02T09:00:00Z",
                  url: `${row.url}#issuecomment-3`,
                },
              ],
            },
          },
        ],
        exact: true,
        partial: false,
      });
    const updatedAt = "2026-03-04T09:00:00Z";
    const updateGitHubIssue = vi.fn().mockResolvedValue({ state: "confirmed", issue: { ...row, updatedAt } });
    const { store, wrapper } = setup(
      {
        listJiraConnections: vi.fn().mockResolvedValue([]),
        searchGitHubIssues,
        updateGitHubIssue,
      },
      [jiraInbox],
      { githubPane: true },
    );
    expect(wrapper.find("input").exists()).toBe(false);
    store.payload = {
      ...store.payload,
      github: { connections: [{ id: "gh", enabled: true, profileId: "default" }] },
    } as AnyApi;
    await flushPromises();

    expect(wrapper.find("input").attributes("placeholder")).toBe("Search GitHub…");
    await type(wrapper, "acme/widgets#42");

    expect(searchGitHubIssues.mock.calls.slice(1)).toEqual([
      [{ connectionId: "gh", pageSize: 50, query: "acme/widgets#42", state: "open" }, expect.any(AbortSignal)],
      [
        { connectionId: "gh", query: "acme/widgets#42", expectedIssueId: row.id, includeBody: true },
        expect.any(AbortSignal),
      ],
    ]);
    expect(document.body.textContent).toContain("The issue body");
    expect(document.body.textContent).toContain("Conversation is locked.");
    expect(document.body.textContent).toContain("Not planned");
    expect(document.body.textContent).toContain("updated");
    // Times read as people say them; the exact date and time is the tooltip.
    const opened = document.querySelector('time[datetime="2026-03-01T09:00:00Z"]')!;
    expect(opened.textContent).toBe(formatRelativeAgeLong("2026-03-01T09:00:00Z"));
    expect(opened.getAttribute("title")).toBe(formatExactTime("2026-03-01T09:00:00Z"));
    expect(document.body.textContent).toContain("Milestone: Next release");
    expect(document.body.textContent).toContain("by reporter");
    expect(document.body.textContent).toContain("Assigned to maintainer");
    expect(document.body.textContent).toContain("Labels: bug, triage");
    const details = document.querySelectorAll(".jira-header-search__github-issue details.disclosure");
    expect(details[0]?.textContent).toContain("Showing available projects");
    expect(details[0]?.querySelector("a")?.textContent).toBe("Release work");
    expect(details[0]?.querySelector("a")?.getAttribute("href")).toBe("https://github.com/orgs/acme/projects/2");
    expect(details[1]?.textContent).toContain("Closed");
    expect(details[2]?.textContent).toContain("A follow-up");
    expect(details[3]?.textContent).toContain("Showing available recent project activity.");
    expect(details[3]?.textContent).toContain("Todo → Done");
    expect(details[3]?.querySelector("a")?.getAttribute("href")).toBe("https://github.com/orgs/acme/projects/2");
    expect(details[1]?.querySelector("a")?.textContent).toBe("acme/service#4");
    expect(details[1]?.querySelector("a")?.getAttribute("href")).toBe("https://github.com/acme/service/pull/4");
    expect(details[2]?.querySelector("a")?.getAttribute("href")).toBe(`${row.url}#issuecomment-3`);
    expect(document.querySelector(".jira-header-search__github-issue a")?.getAttribute("href")).toBe(row.url);
    searchGitHubIssues.mockResolvedValueOnce({
      issues: [{ ...row, discussion: { total: 2, state: "partial", comments: [], nextPage: 3 } }],
      exact: true,
      partial: true,
    });
    details[2]?.querySelector("button")?.click();
    await flushPromises();
    expect(details[2]?.textContent).toContain("to try again.");
    expect(details[2]?.textContent).toContain("A follow-up");
    searchGitHubIssues.mockResolvedValueOnce({
      issues: [
        {
          ...row,
          discussion: {
            total: 2,
            state: "complete",
            comments: [
              {
                id: "3",
                author: "reporter",
                body: "Conflicting comment",
                createdAt: "2026-03-03T08:00:00Z",
                url: `${row.url}#issuecomment-3`,
              },
              {
                id: "4",
                author: "reporter",
                body: "A later follow-up",
                createdAt: "2026-03-03T09:00:00Z",
                url: `${row.url}#issuecomment-4`,
              },
            ],
          },
        },
      ],
      exact: true,
      partial: false,
    });
    details[2]?.querySelector("button")?.click();
    await flushPromises();
    expect(details[2]?.textContent).not.toContain("to try again.");
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      {
        connectionId: "gh",
        query: "acme/widgets#42",
        expectedIssueId: row.id,
        discussionPage: 3,
      },
      expect.any(AbortSignal),
    );
    expect(details[2]?.textContent).not.toContain("A follow-up");
    expect(details[2]?.textContent).not.toContain("Conflicting comment");
    expect(details[2]?.textContent).toContain("A later follow-up");
    expect(details[2]?.textContent).toContain("Showing available comments.");
    expect(details[2]?.querySelector("button")).toBeNull();

    searchGitHubIssues.mockResolvedValueOnce({
      issues: [{ ...row, activity: { events: [], state: "partial", nextPage: 3 } }],
      exact: true,
      partial: true,
    });
    details[1]?.querySelector("button")?.click();
    await flushPromises();
    expect(details[1]?.textContent).toContain("to try again.");
    expect(details[1]?.textContent).toContain("Closed");
    searchGitHubIssues.mockResolvedValueOnce({
      issues: [
        {
          ...row,
          activity: {
            state: "complete",
            events: [
              {
                id: "5",
                kind: "labeled",
                actor: "reporter",
                createdAt: "2026-03-03T10:00:00Z",
                detail: "Conflicting label",
              },
              {
                id: "6",
                kind: "reopened",
                actor: "reporter",
                createdAt: "2026-03-03T10:00:00Z",
                detail: "",
              },
            ],
          },
        },
      ],
      exact: true,
      partial: false,
    });
    details[1]?.querySelector("button")?.click();
    await flushPromises();
    expect(details[1]?.textContent).not.toContain("to try again.");
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      {
        connectionId: "gh",
        query: "acme/widgets#42",
        expectedIssueId: row.id,
        activityPage: 3,
      },
      expect.any(AbortSignal),
    );
    expect(details[1]?.textContent).not.toContain("Closed");
    expect(details[1]?.textContent).not.toContain("Conflicting label");
    expect(details[1]?.textContent).toContain("Showing available activity");
    expect(details[1]?.textContent).toContain("Reopened");
    expect(details[1]?.querySelector("button")).toBeNull();

    searchGitHubIssues.mockResolvedValueOnce({
      issues: [
        { ...row, projects: { state: "partial", entries: [], nextPage: { cursor: "more-projects", number: 3 } } },
      ],
      exact: true,
      partial: true,
    });
    details[0]?.querySelector("button")?.click();
    await flushPromises();
    expect(details[0]?.textContent).toContain("to try again.");
    expect(details[0]?.textContent).toContain("Release work");
    searchGitHubIssues.mockResolvedValueOnce({
      issues: [
        {
          ...row,
          projects: {
            state: "complete",
            entries: [{ title: "Later project", url: "https://github.com/orgs/acme/projects/3" }],
          },
        },
      ],
      exact: true,
      partial: false,
    });
    details[0]?.querySelector("button")?.click();
    await flushPromises();
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      {
        connectionId: "gh",
        query: "acme/widgets#42",
        expectedIssueId: row.id,
        projectPage: { cursor: "more-projects", number: 3 },
      },
      expect.any(AbortSignal),
    );
    expect(details[0]?.textContent).toContain("Release work");
    expect(details[0]?.textContent).toContain("Later project");
    expect(details[0]?.querySelector("button")).toBeNull();
    const clickIssueButton = async (label: string) => {
      const button = Array.from(
        document.querySelectorAll<HTMLButtonElement>(".jira-header-search__github-issue button"),
      ).find((entry) => entry.textContent?.trim() === label);
      expect(button).toBeDefined();
      button?.click();
      await flushPromises();
    };
    const previousEvent = {
      id: "project-event-older",
      kind: "AddedToProjectV2Event",
      actor: "alice",
      createdAt: "2026-03-01T10:00:00Z",
      project: { title: "Release work", url: "https://github.com/orgs/acme/projects/2" },
    };
    searchGitHubIssues.mockResolvedValueOnce({
      issues: [
        {
          ...row,
          projectActivity: { state: "partial", events: [], nextPage: { cursor: "older-project-activity", number: 2 } },
        },
      ],
      exact: true,
      partial: true,
    });
    await clickIssueButton("Load older project activity");
    expect(details[3]?.textContent).toContain("to try again.");
    expect(details[3]?.textContent).toContain("Todo → Done");
    searchGitHubIssues.mockResolvedValueOnce({
      issues: [{ ...row, projectActivity: { state: "complete", events: [previousEvent] } }],
      exact: true,
      partial: false,
    });
    await clickIssueButton("Load older project activity");
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      {
        connectionId: "gh",
        query: "acme/widgets#42",
        expectedIssueId: row.id,
        projectActivityPage: { cursor: "older-project-activity", number: 2 },
      },
      expect.any(AbortSignal),
    );
    expect(details[3]?.querySelectorAll("li")).toHaveLength(2);
    expect(details[3]?.querySelector("li")?.textContent).toContain("Added to project");
    expect(details[3]?.textContent).toContain("Todo → Done");
    await clickIssueButton("Edit issue");
    const form = document.querySelector<HTMLFormElement>(".jira-header-search__github-issue form")!;
    expect(form.querySelector<HTMLButtonElement>('[type="submit"]')?.disabled).toBe(true);
    const title = form.querySelector("input")!;
    title.value = "Edited issue title";
    title.dispatchEvent(new Event("input", { bubbles: true }));
    const description = form.querySelector("textarea")!;
    description.value = "Edited issue body";
    description.dispatchEvent(new Event("input", { bubbles: true }));
    const [, labels, assignees] = Array.from(form.querySelectorAll("textarea"));
    expect(labels.value).toBe("bug\ntriage");
    expect(assignees.value).toBe("maintainer");
    labels.value = "bug\nneeds, review\nBug";
    labels.dispatchEvent(new Event("input", { bubbles: true }));
    assignees.value = "";
    assignees.dispatchEvent(new Event("input", { bubbles: true }));
    await flushPromises();
    updateGitHubIssue.mockResolvedValueOnce({
      state: "confirmed",
      issue: {
        ...row,
        state: "closed",
        updatedAt: "2026-03-03T09:00:00Z",
        title: "Edited issue title",
        body: "Edited issue body",
        labels: ["bug", "needs, review"],
        assignees: [],
      },
    });
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushPromises();
    expect(updateGitHubIssue).toHaveBeenLastCalledWith({
      connectionId: "gh",
      repository: row.repository,
      number: 42,
      issueId: row.id,
      expectedUpdatedAt: "2026-03-03T09:00:00Z",
      action: "edit",
      title: { expected: row.title, value: "Edited issue title" },
      body: { expected: "The issue body", value: "Edited issue body" },
      labels: { expected: ["bug", "triage"], value: ["bug", "needs, review"] },
      assignees: { expected: ["maintainer"], value: [] },
    });
    expect(document.body.textContent).toContain("Issue updated.");
    expect(document.body.textContent).toContain("Labels: bug, needs, review");
    expect(document.body.textContent).not.toContain("Assigned to maintainer");
    expect(document.querySelector(".jira-header-search__github-issue h3")?.textContent).toBe("Edited issue title");
    expect(document.body.textContent).toContain("Edited issue body");
    updateGitHubIssue.mockClear();
    updateGitHubIssue.mockResolvedValueOnce({
      state: "confirmed",
      issue: { ...row, title: "Edited issue title", updatedAt },
    });
    await clickIssueButton("Reopen issue");
    await clickIssueButton("Cancel");
    expect(updateGitHubIssue).not.toHaveBeenCalled();
    await clickIssueButton("Reopen issue");
    await clickIssueButton("Reopen issue");
    expect(updateGitHubIssue.mock.calls).toEqual([
      [
        {
          connectionId: "gh",
          repository: row.repository,
          number: 42,
          issueId: row.id,
          expectedUpdatedAt: "2026-03-03T09:00:00Z",
          action: "reopen",
        },
      ],
    ]);
    expect(document.body.textContent).toContain("Issue reopened.");
    expect(document.body.textContent).toContain("Edited issue body");
    expect(
      document.querySelector('.jira-header-search__github-issue > p > time[datetime="2026-03-02T09:00:00Z"]'),
    ).toBeNull();
    await clickIssueButton("Edit issue");
    const retryForm = document.querySelector<HTMLFormElement>(".jira-header-search__github-issue form")!;
    const retryTitle = retryForm.querySelector("input")!;
    retryTitle.value = "Draft after timeout";
    retryTitle.dispatchEvent(new Event("input", { bubbles: true }));
    await flushPromises();
    updateGitHubIssue.mockResolvedValueOnce({ state: "uncertain" });
    retryForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushPromises();
    expect(document.body.textContent).toContain("The issue update could not be verified.");
    searchGitHubIssues.mockResolvedValueOnce({
      issues: [
        {
          ...row,
          title: "Current GitHub title",
          body: "Current GitHub body",
          updatedAt,
          discussion: { state: "complete", total: 0, comments: [] },
        },
      ],
      exact: true,
      partial: false,
    });
    await clickIssueButton("Refresh issue details");
    expect(document.querySelector(".jira-header-search__github-issue h3")?.textContent).toBe("Current GitHub title");
    const refreshedForm = document.querySelector<HTMLFormElement>(".jira-header-search__github-issue form")!;
    expect(refreshedForm.querySelector("input")?.value).toBe("Draft after timeout");
    expect(refreshedForm.querySelector("textarea")?.value).toBe("Current GitHub body");
    expect(updateGitHubIssue).toHaveBeenCalledTimes(2);
    await clickIssueButton("Cancel");
    await clickIssueButton("Add comment");
    const commentForm = document.querySelector<HTMLFormElement>(".jira-header-search__github-issue form")!;
    const commentInput = commentForm.querySelector("textarea")!;
    commentInput.value = "A new comment";
    commentInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flushPromises();
    const commentUrl = `${row.url}#issuecomment-21`;
    updateGitHubIssue.mockResolvedValueOnce({
      state: "posted",
      comment: { id: "21", body: "A new comment", author: "alice", createdAt: updatedAt, url: commentUrl },
    });
    commentForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushPromises();
    expect(updateGitHubIssue).toHaveBeenLastCalledWith({
      connectionId: "gh",
      repository: row.repository,
      number: 42,
      issueId: row.id,
      expectedUpdatedAt: updatedAt,
      action: "comment",
      body: "A new comment",
      expectedCommentCount: 0,
    });
    expect(document.body.textContent).toContain("Comment posted.");
    expect(document.body.textContent).toContain("Comments (1)");
    expect(document.querySelector(`a[href="${commentUrl}"]`)?.textContent?.trim()).toBe("View posted comment");
    let finishRefresh!: (result: { issues: []; exact: boolean; partial: boolean }) => void;
    searchGitHubIssues.mockReturnValueOnce(
      new Promise((resolve) => {
        finishRefresh = resolve;
      }),
    );
    await clickIssueButton("Refresh issue details");
    const activeRead = searchGitHubIssues.mock.calls.at(-1)?.[1] as AbortSignal;
    expect(activeRead.aborted).toBe(false);
    await clickIssueButton("Back to results");
    expect(activeRead.aborted).toBe(true);
    finishRefresh({ issues: [], exact: false, partial: false });
    await flushPromises();
    expect(document.querySelector(".jira-header-search__github-issue")).toBeNull();
  });

  it("restores a GitHub text search filter only for the account that saved it", async () => {
    // Label and milestone are set in the Issues tab, which shares these saved filters; quick search then shows them.
    window.localStorage.setItem(
      "strideterm.github-issue-filters.default:gh-filter-test",
      JSON.stringify({ label: "help wanted", milestone: "Next release" }),
    );
    const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false });
    const { store, wrapper } = setup({ listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues });
    const selectAccount = async (id: string) => {
      store.payload = {
        ...store.payload,
        github: { connections: [{ id, enabled: true, profileId: "default" }] },
      } as AnyApi;
      await flushPromises();
    };
    await selectAccount("gh-filter-test");

    await type(wrapper, "login");
    document.querySelector<HTMLInputElement>(".jira-header-search__sources input[type=checkbox]")?.click();
    document.querySelectorAll<HTMLInputElement>(".jira-header-search__sources input[type=checkbox]")[1]?.click();
    document.querySelectorAll<HTMLInputElement>(".jira-header-search__sources input[type=checkbox]")[2]?.click();
    const filterInputs = document.querySelectorAll<HTMLInputElement>(".jira-header-search__sources input[type=text]");
    expect([filterInputs[0].value, filterInputs[1].value]).toEqual(["help wanted", "Next release"]);
    await flushPromises();
    await type(wrapper, "login");
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      {
        connectionId: "gh-filter-test",
        pageSize: 50,
        query: "login",
        assignedToMe: true,
        commentedByMe: true,
        authoredByMe: true,
        label: "help wanted",
        milestone: "Next release",
      },
      expect.any(AbortSignal),
    );
    await selectAccount("gh-other");
    await type(wrapper, "login");
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      { connectionId: "gh-other", pageSize: 50, query: "login" },
      expect.any(AbortSignal),
    );
    await selectAccount("gh-filter-test");
    await type(wrapper, "login");
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      {
        connectionId: "gh-filter-test",
        pageSize: 50,
        query: "login",
        assignedToMe: true,
        commentedByMe: true,
        authoredByMe: true,
        label: "help wanted",
        milestone: "Next release",
      },
      expect.any(AbortSignal),
    );
    const authorSelector = ".jira-header-search__sources input[type=text]";
    expect(document.querySelectorAll<HTMLInputElement>(authorSelector)[2].disabled).toBe(true);
    document.querySelectorAll<HTMLInputElement>(".jira-header-search__sources input[type=checkbox]")[2]?.click();
    await flushPromises();
    const author = document.querySelectorAll<HTMLInputElement>(authorSelector)[2];
    author.value = "reporter-team";
    author.dispatchEvent(new Event("input"));
    author.dispatchEvent(new Event("blur"));
    await flushPromises();
    await type(wrapper, "login");
    await selectAccount("gh-other");
    await selectAccount("gh-filter-test");
    await type(wrapper, "login");
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      {
        connectionId: "gh-filter-test",
        pageSize: 50,
        query: "login",
        assignedToMe: true,
        commentedByMe: true,
        author: "reporter-team",
        label: "help wanted",
        milestone: "Next release",
      },
      expect.any(AbortSignal),
    );
    window.localStorage.removeItem("strideterm.github-issue-filters.default:gh-filter-test");
  });

  it("runs a GitHub search with an empty text field when a filter is selected", async () => {
    const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false });
    const { store, wrapper } = setup({ listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues });
    store.payload = {
      ...store.payload,
      github: { connections: [{ id: "gh-filter-only", enabled: true, profileId: "default" }] },
    } as AnyApi;
    await flushPromises();
    await wrapper.find("input").trigger("focus");
    document.querySelector<HTMLInputElement>(".jira-header-search__sources input[type=checkbox]")?.click();
    await flushPromises();
    const search = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Search",
    );
    expect(search).toBeDefined();
    search?.click();
    await flushPromises();
    expect(searchGitHubIssues).toHaveBeenCalledExactlyOnceWith(
      {
        connectionId: "gh-filter-only",
        pageSize: 50,
        cacheOnly: true,
        query: "",
        assignedToMe: true,
      },
      expect.any(AbortSignal),
    );
    expect(document.body.textContent).toContain("No issues found.");
    const clear = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Clear",
    );
    expect(clear).toBeDefined();
    clear?.click();
    await flushPromises();
    expect(document.querySelector<HTMLInputElement>(".jira-header-search__sources input[type=checkbox]")?.checked).toBe(
      false,
    );
    const history = document.querySelector<HTMLButtonElement>('button[aria-label="Recent GitHub issue filters"]');
    expect(history).not.toBeNull();
    history?.click();
    await flushPromises();
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (element) => element.textContent?.trim() === "Assigned to me",
    );
    expect(option).toBeDefined();
    option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();
    expect(document.querySelector<HTMLInputElement>(".jira-header-search__sources input[type=checkbox]")?.checked).toBe(
      true,
    );
    window.localStorage.removeItem("strideterm.github-issue-filters.default:gh-filter-only");
  });

  it("lists the same GitHub filters once in Recent filters, with or without an empty repository", async () => {
    const storageKey = "strideterm.github-issue-filters.default:gh-filter-dedupe";
    window.localStorage.setItem(
      storageKey,
      JSON.stringify({ history: [{ state: "open" }, { state: "open", repository: "" }] }),
    );
    const { store, wrapper } = setup({ listJiraConnections: vi.fn().mockResolvedValue([]) });
    store.payload = {
      ...store.payload,
      github: { connections: [{ id: "gh-filter-dedupe", enabled: true, profileId: "default" }] },
    } as AnyApi;
    await flushPromises();
    await wrapper.find("input").trigger("focus");
    document.querySelector<HTMLButtonElement>('button[aria-label="Recent GitHub issue filters"]')?.click();
    await flushPromises();
    const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).map((element) =>
      element.textContent?.trim(),
    );
    expect(options.filter((text) => text === "Open")).toHaveLength(1);
    window.localStorage.removeItem(storageKey);
  });

  it("returns focus to the desktop search field when Escape dismisses GitHub filters", async () => {
    const { store, wrapper } = setup({ listJiraConnections: vi.fn().mockResolvedValue([]) });
    store.payload = {
      ...store.payload,
      github: { connections: [{ id: "gh-focus", enabled: true, profileId: "default" }] },
    } as AnyApi;
    await flushPromises();
    const input = wrapper.get("input").element as HTMLInputElement;
    input.focus();
    await flushPromises();
    const filter = document.querySelector<HTMLInputElement>(".jira-header-search__sources input[type=checkbox]");
    expect(filter).not.toBeNull();
    filter?.focus();
    expect(document.activeElement).toBe(filter);
    filter?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushPromises();
    expect(document.querySelector(".jira-header-search__panel")).toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it("rejects GitHub search results from a different account", async () => {
    const searchGitHubIssues = vi.fn().mockResolvedValue({
      issues: [
        {
          provider: "github",
          connectionId: "gh-other",
          repository: "acme/widgets",
          id: "100",
          number: 42,
          title: "Foreign account issue",
          state: "open",
          url: "https://github.com/acme/widgets/issues/42",
        },
      ],
      exact: true,
      partial: false,
    });
    const { store, wrapper } = setup({ listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues });
    store.payload = {
      ...store.payload,
      github: { connections: [{ id: "gh", enabled: true, profileId: "default" }] },
    } as AnyApi;
    await flushPromises();
    await type(wrapper, "acme/widgets#42");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("different connection");
    expect(document.body.textContent).not.toContain("Foreign account issue");
    expect(searchGitHubIssues).toHaveBeenCalledOnce();
  });

  it("closes the GitHub quick search with its close button, and leaves the field filters to the Issues tab", async () => {
    const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false });
    const { store, wrapper } = setup({ listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues });
    store.payload = {
      ...store.payload,
      github: { connections: [{ id: "gh", enabled: true, profileId: "default" }] },
    } as AnyApi;
    await flushPromises();
    await type(wrapper, "login");
    expect(document.querySelector(".jira-header-search__panel")).not.toBeNull();
    expect(document.querySelector(".jira-header-search__more-filters")).toBeNull();
    expect(document.body.textContent).toContain("Assigned to me");
    document.querySelector<HTMLButtonElement>('button[aria-label="Close search"]')!.click();
    await flushPromises();
    expect(document.querySelector(".jira-header-search__panel")).toBeNull();
    // Clicking back into the field opens it again.
    await wrapper.find("input").trigger("focus");
    expect(document.querySelector(".jira-header-search__panel")).not.toBeNull();
  });

  it("keeps the header panel open while a new GitHub search is typed, and shows that it is searching", async () => {
    const issue = {
      provider: "github",
      connectionId: "gh",
      repository: "acme/web",
      id: "1",
      number: 1,
      title: "Login fails",
      state: "open",
      url: "https://github.com/acme/web/issues/1",
      updatedAt: "2026-03-01T00:00:00Z",
    };
    const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [issue], exact: false, partial: false });
    const { store, wrapper } = setup({ listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues });
    store.payload = {
      ...store.payload,
      github: { connections: [{ id: "gh", enabled: true, profileId: "default" }] },
    } as AnyApi;
    await flushPromises();
    await type(wrapper, "login");
    expect(document.querySelector(".jira-header-search__panel")).not.toBeNull();
    for (const value of ["t", "te"]) {
      await wrapper.find("input").setValue(value);
      await flushPromises();
      expect(document.querySelector(".jira-header-search__panel")).not.toBeNull();
    }
    // Waiting for the user to stop typing already counts as searching.
    expect(document.querySelector('.jira-header-search__panel [role="status"]')?.textContent).toContain(
      "Searching GitHub",
    );
  });

  it("aborts pending GitHub search when the header panel closes", async () => {
    let finish!: (value: { issues: []; exact: boolean; partial: boolean }) => void;
    const searchGitHubIssues = vi.fn().mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { store, wrapper } = setup({ listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues });
    store.payload = {
      ...store.payload,
      github: { connections: [{ id: "gh", enabled: true, profileId: "default" }] },
    } as AnyApi;
    await flushPromises();
    await type(wrapper, "login");
    const signal = searchGitHubIssues.mock.calls[0][1] as AbortSignal;
    expect(signal.aborted).toBe(false);
    await wrapper.get("input").trigger("keydown", { key: "Escape" });
    expect(signal.aborted).toBe(true);
    finish({ issues: [], exact: false, partial: false });
    await flushPromises();
    expect(document.querySelector(".jira-header-search__panel")).toBeNull();
  });

  it("runs a filter-only GitHub search and opens the selected result from the keyboard", async () => {
    const row = {
      provider: "github",
      connectionId: "gh-filter-keyboard",
      repository: "acme/widgets",
      id: "100",
      number: 42,
      title: "Add login telemetry",
      state: "open",
      url: "https://github.com/acme/widgets/issues/42",
    };
    const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [row], exact: false, partial: false });
    const { store, wrapper } = setup({ listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues });
    store.payload = {
      ...store.payload,
      github: { connections: [{ id: row.connectionId, enabled: true, profileId: "default" }] },
    } as AnyApi;
    await flushPromises();

    const input = wrapper.find("input");
    await input.trigger("focus");
    document.querySelector<HTMLInputElement>(".jira-header-search__sources input[type=checkbox]")?.click();
    await flushPromises();
    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      {
        connectionId: row.connectionId,
        pageSize: 50,
        query: "",
        assignedToMe: true,
      },
      expect.any(AbortSignal),
    );

    await input.trigger("keydown", { key: "ArrowDown" });
    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      {
        connectionId: row.connectionId,
        query: "acme/widgets#42",
        expectedIssueId: row.id,
        includeBody: true,
      },
      expect.any(AbortSignal),
    );
    window.localStorage.removeItem("strideterm.github-issue-filters.default:gh-filter-keyboard");
  });

  it("discards a GitHub search response after the same account receives a different repository scope", async () => {
    const row = {
      provider: "github",
      connectionId: "gh",
      repository: "acme/old",
      id: "100",
      number: 42,
      title: "Old scope issue",
      state: "open",
      url: "https://github.com/acme/old/issues/42",
    };
    let finishSearch!: (result: { issues: (typeof row)[]; exact: boolean; partial: boolean }) => void;
    const searchGitHubIssues = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSearch = resolve;
          }),
      )
      .mockResolvedValue({
        issues: [{ ...row, repository: "acme/new", title: "New scope issue" }],
        exact: false,
        partial: false,
      });
    const { store, wrapper } = setup({ listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues });
    const setScope = async (repository: string) => {
      store.payload = {
        ...store.payload,
        github: { connections: [{ id: "gh", enabled: true, profileId: "default", repositoryFilters: [repository] }] },
      } as AnyApi;
      await flushPromises();
    };

    await setScope("acme/old");
    await type(wrapper, "login");
    expect(searchGitHubIssues).toHaveBeenCalledOnce();
    await setScope("acme/new");
    finishSearch({ issues: [row], exact: false, partial: false });
    await flushPromises();
    expect(document.body.textContent).not.toContain("Old scope issue");

    await type(wrapper, "login");
    expect(document.body.textContent).toContain("New scope issue");
  });

  it("scopes a bare GitHub issue number to the repository selected in the panel", async () => {
    const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: true, partial: false });
    const { store, wrapper } = setup({ listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues });
    const selectAccount = async (id: string, repositoryFilters = ["acme/first", "acme/second"]) => {
      store.payload = {
        ...store.payload,
        github: { connections: [{ id, enabled: true, profileId: "default", repositoryFilters }] },
      } as AnyApi;
      await flushPromises();
    };
    await selectAccount("gh-repo-scope");
    await wrapper.find("input").trigger("focus");
    document.querySelector<HTMLButtonElement>('button[aria-label="GitHub search repository"]')?.click();
    await flushPromises();
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (element) => element.textContent?.trim() === "acme/second",
    );
    expect(option).toBeDefined();
    option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushPromises();

    await type(wrapper, "#42");
    expect(searchGitHubIssues).toHaveBeenCalledExactlyOnceWith(
      {
        connectionId: "gh-repo-scope",
        pageSize: 50,
        repository: "acme/second",
        query: "#42",
      },
      expect.any(AbortSignal),
    );
    searchGitHubIssues.mockResolvedValueOnce({ issues: [], exact: false, partial: false });
    await wrapper.find("input").setValue("");
    const searchRepository = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Search",
    );
    expect(searchRepository).toBeDefined();
    searchRepository?.click();
    await flushPromises();
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      {
        connectionId: "gh-repo-scope",
        pageSize: 50,
        cacheOnly: true,
        repository: "acme/second",
        query: "",
      },
      expect.any(AbortSignal),
    );
    const saved = JSON.parse(
      window.localStorage.getItem("strideterm.github-issue-filters.default:gh-repo-scope") || "{}",
    );
    expect(saved.history).toEqual([expect.objectContaining({ repository: "acme/second" })]);
    await selectAccount("gh-other-scope");
    await type(wrapper, "#42");
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      { connectionId: "gh-other-scope", pageSize: 50, query: "#42" },
      expect.any(AbortSignal),
    );
    await selectAccount("gh-repo-scope");
    await type(wrapper, "#42");
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      {
        connectionId: "gh-repo-scope",
        pageSize: 50,
        repository: "acme/second",
        query: "#42",
      },
      expect.any(AbortSignal),
    );
    await selectAccount("gh-repo-scope", ["acme/first", "acme/third"]);
    await type(wrapper, "#42");
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      { connectionId: "gh-repo-scope", pageSize: 50, query: "#42" },
      expect.any(AbortSignal),
    );
    document.querySelector<HTMLButtonElement>('button[aria-label="Recent GitHub issue filters"]')?.click();
    await flushPromises();
    const recent = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (element) => element.textContent?.trim() === "acme/second",
    );
    expect(recent?.getAttribute("aria-disabled")).toBe("true");
    window.localStorage.removeItem("strideterm.github-issue-filters.default:gh-repo-scope");
  });

  it("shows an issue's labels in the result list, capped with a +N and the full list in the tooltip", async () => {
    const row = {
      provider: "github",
      connectionId: "gh",
      repository: "acme/widgets",
      id: "100",
      number: 42,
      title: "Labelled issue",
      state: "open",
      url: "https://github.com/acme/widgets/issues/42",
      labels: ["bug", "ui", "help wanted", "p1", "regression", "needs-info", "windows"],
    };
    const searchGitHubIssues = vi.fn().mockResolvedValue({
      issues: [row, { ...row, id: "101", number: 43, title: "Plain issue", labels: undefined }],
      exact: false,
      partial: false,
    });
    const { store, wrapper } = setup({ listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues });
    store.payload = {
      ...store.payload,
      github: { connections: [{ id: "gh", enabled: true, profileId: "default" }] },
    } as AnyApi;
    await flushPromises();
    await type(wrapper, "issue");
    const rows = document.querySelectorAll(".jira-header-search__result--github");
    expect(rows).toHaveLength(2);
    expect(
      Array.from(rows[0].querySelectorAll(".jira-header-search__label")).map((element) => element.textContent?.trim()),
    ).toEqual(["bug", "ui", "help wanted", "p1", "regression", "+2"]);
    expect(rows[0].querySelector(".jira-header-search__labels")?.getAttribute("title")).toBe(row.labels.join(", "));
    expect(rows[1].querySelector(".jira-header-search__labels")).toBeNull();
  });

  it("loads the next GitHub issue page while keeping earlier results", async () => {
    const row = {
      provider: "github",
      connectionId: "gh",
      repository: "acme/widgets",
      id: "100",
      number: 42,
      title: "First page issue",
      state: "open",
      url: "https://github.com/acme/widgets/issues/42",
    };
    const searchGitHubIssues = vi
      .fn()
      .mockResolvedValueOnce({ issues: [row], exact: false, partial: true, nextPage: 2, totalCount: 2 })
      .mockRejectedValueOnce(new Error("Page temporarily unavailable"))
      .mockResolvedValueOnce({
        issues: [row, { ...row, id: "101", number: 43, title: "Second page issue" }],
        exact: false,
        partial: true,
        totalCount: 70,
        reachedResultLimit: 50,
      });
    const { store, wrapper } = setup({ listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues });
    store.payload = {
      ...store.payload,
      github: { connections: [{ id: "gh", enabled: true, profileId: "default" }] },
    } as AnyApi;
    await flushPromises();

    await type(wrapper, "login");
    const more = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Load more issues",
    );
    expect(document.body.textContent).toContain("Showing 1 · GitHub reports 2 matches");
    expect(more).toBeDefined();
    more?.click();
    await flushPromises();
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      { connectionId: "gh", query: "login", page: 2, pageSize: 50 },
      expect.any(AbortSignal),
    );
    expect(document.body.textContent).toContain("First page issue");
    expect(document.body.textContent).toContain("Page temporarily unavailable");
    const retry = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Retry loading issues",
    );
    expect(retry).toBeDefined();
    retry?.click();
    await flushPromises();
    expect(searchGitHubIssues).toHaveBeenLastCalledWith(
      { connectionId: "gh", query: "login", page: 2, pageSize: 50 },
      expect.any(AbortSignal),
    );
    expect(
      Array.from(document.querySelectorAll(".jira-header-search__result")).map((row) => row.getAttribute("title")),
    ).toEqual(["First page issue", "Second page issue"]);
    expect(document.body.textContent).toContain("Showing 2 · GitHub reports 70 matches");
    expect(document.body.textContent).toContain("GitHub search returns at most 50 issues");
    expect(document.body.textContent).not.toContain("Load more issues");
  });
});
