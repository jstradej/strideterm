import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import JiraHeaderSearch from "./JiraHeaderSearch.vue";
import CustomSelect from "../common/CustomSelect.vue";
import QuickFixWizardDialog from "../dialogs/QuickFixWizardDialog.vue";
import { apiKey } from "../../types/keys.js";
import { useGitHubIssuesNavigation } from "../../stores/github-issues-navigation.js";
import { useAppStore } from "../../stores/app.js";
import { formatExactTime, formatRelativeAgeLong } from "../../app/relative-age.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { resetJiraNudgeThrottleForTests } from "../../lib/jira-activity.js";
import { resetJiraMyIssuesForTests } from "../../composables/useJiraMyIssues.js";
import { isMobileViewport } from "../../composables/useIsNarrow.js";
import { resetGitHubRepositoryCacheForTests } from "../common/combobox-options.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

const connection = (id: string, label: string, prefixes: string[] = []) => ({
  id,
  profileId: "default",
  enabled: true,
  label,
  webUrl: `https://${id}.example`,
  issueKeyPrefixes: prefixes,
});
const issue = (connectionId: string, issueId: string, issueKey: string, summary: string, updated: string) => ({
  ref: { provider: "jira", connectionId, issueId, issueKey },
  summary,
  status: "In Progress",
  statusCategory: "indeterminate",
  updated,
});
const jiraInbox = {
  id: "jira-inbox",
  name: "Jira",
  cwd: "",
  panels: [],
  icon: "J",
  color: "#fff",
  profileId: "default",
  kind: "jira",
};

const mountedWrappers: Array<ReturnType<typeof mount>> = [];

/** Mounts quick search, or with `{ githubPane: true }` the Issues tab, where an issue can be edited. */
function setup(api: AnyApi, workspaces: AnyApi[] = [jiraInbox], props: { githubPane?: boolean } = {}) {
  const store = useAppStore();
  store.payload = {
    appState: {
      workspaces,
      activeWorkspaceId: "",
      activeProfileId: "default",
      profiles: [{ id: "default", name: "Default" }],
      windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "" }],
    },
  } as AnyApi;
  vi.spyOn(store, "getApi").mockReturnValue(api);
  const activateWorkspace = vi.spyOn(store, "activateWorkspace").mockResolvedValue();
  const activateView = vi.spyOn(store, "activateView").mockResolvedValue();
  const wrapper = mount(JiraHeaderSearch, { attachTo: document.body, props });
  mountedWrappers.push(wrapper);
  return { store, wrapper, activateWorkspace, activateView };
}

async function type(wrapper: ReturnType<typeof mount>, value: string, key = "Enter") {
  const input = wrapper.find("input");
  await input.setValue(value);
  await input.trigger("keydown", { key });
  await flushPromises();
}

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
  beforeEach(() => {
    setActivePinia(createPinia());
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" } };
    resetJiraNudgeThrottleForTests();
    resetJiraMyIssuesForTests();
  });
  afterEach(() => {
    mountedWrappers.splice(0).forEach((wrapper) => wrapper.unmount());
    isMobileViewport.value = false;
    document.body.innerHTML = "";
    // The Issues tab saves its filters per connection; they must not leak into the next test.
    localStorage.clear();
  });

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

  describe("infinite scrolling of GitHub issues", () => {
    const observers: Array<{
      callback: IntersectionObserverCallback;
      options?: IntersectionObserverInit;
      target?: Element;
      observe: ReturnType<typeof vi.fn>;
      unobserve: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    }> = [];
    beforeEach(() => {
      observers.length = 0;
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          observe = vi.fn((target: Element) => {
            this.entry.target = target;
          });
          unobserve = vi.fn();
          disconnect = vi.fn();
          entry: (typeof observers)[number];
          constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
            this.entry = {
              callback,
              options,
              observe: this.observe,
              unobserve: this.unobserve,
              disconnect: this.disconnect,
            };
            observers.push(this.entry);
          }
        },
      );
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const issueRow = (number: number) => ({
      provider: "github",
      connectionId: "gh-scroll",
      repository: "acme/widgets",
      id: String(1000 + number),
      number,
      title: `Issue ${number}`,
      state: "open",
      url: `https://github.com/acme/widgets/issues/${number}`,
    });
    const live = () => observers.filter((entry) => entry.disconnect.mock.calls.length === 0).at(-1)!;
    const intersect = (entry: (typeof observers)[number]) =>
      entry.callback([{ isIntersecting: true, target: entry.target } as IntersectionObserverEntry], {} as never);
    const rowTitles = () =>
      Array.from(document.querySelectorAll(".jira-header-search__result, .jira-issue-row__main")).map((row) =>
        row.getAttribute("title"),
      );
    const buttonText = (text: string) =>
      Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.trim() === text);

    async function openList(pane: boolean, searchGitHubIssues: ReturnType<typeof vi.fn>) {
      const { store, wrapper } = setup(
        { listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues },
        [jiraInbox],
        pane ? { githubPane: true } : {},
      );
      store.payload = {
        ...store.payload,
        github: { connections: [{ id: "gh-scroll", enabled: true, profileId: "default" }] },
      } as AnyApi;
      await flushPromises();
      if (!pane) await type(wrapper, "login");
      return wrapper;
    }

    it.each([
      ["Issues tab", true],
      ["quick-search popover", false],
    ])("loads the next page once when the end of the list scrolls into view (%s)", async (_name, pane) => {
      let finishSecond: (value: unknown) => void = () => {};
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce({ issues: [issueRow(1)], exact: false, partial: true, nextPage: 2, totalCount: 3 })
        .mockImplementationOnce(() => new Promise((resolve) => (finishSecond = resolve)))
        .mockResolvedValueOnce({ issues: [issueRow(3)], exact: false, partial: false, totalCount: 3 });
      await openList(pane, searchGitHubIssues);
      expect(buttonText("Load more issues")).toBeUndefined();
      const sentinel = document.querySelector(".jira-header-search__sentinel");
      expect(sentinel).not.toBeNull();
      const observer = live();
      expect(observer.target).toBe(sentinel);
      expect(observer.options?.root).toBe(document.querySelector(".jira-header-search__results"));
      const calls = searchGitHubIssues.mock.calls.length;

      intersect(observer);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(calls + 1);
      expect(searchGitHubIssues.mock.lastCall![0]).toMatchObject({ page: 2, pageSize: 50 });
      expect(document.body.textContent).toContain("Loading more issues…");
      // Not again while that page is loading.
      intersect(observer);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(calls + 1);

      finishSecond({ issues: [issueRow(1), issueRow(2)], exact: false, partial: true, nextPage: 3, totalCount: 3 });
      await flushPromises();
      expect(rowTitles()).toEqual(["Issue 1", "Issue 2"]);
      expect(document.body.textContent).not.toContain("Loading more issues…");
      // The sentinel is observed again, so a list that is still short goes on loading.
      expect(observer.unobserve).toHaveBeenCalled();
      intersect(observer);
      await flushPromises();
      expect(searchGitHubIssues.mock.lastCall![0]).toMatchObject({ page: 3 });
      expect(rowTitles()).toEqual(["Issue 1", "Issue 2", "Issue 3"]);
      // No next page, no sentinel and no request.
      expect(document.querySelector(".jira-header-search__sentinel")).toBeNull();
      const done = searchGitHubIssues.mock.calls.length;
      intersect(observer);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(done);
    });

    it("stops after a failed page and offers Retry instead of loading again", async () => {
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce({ issues: [issueRow(1)], exact: false, partial: true, nextPage: 2, totalCount: 2 })
        .mockRejectedValueOnce(new Error("Page temporarily unavailable"))
        .mockResolvedValueOnce({ issues: [issueRow(2)], exact: false, partial: false, totalCount: 2 });
      await openList(true, searchGitHubIssues);
      const observer = live();
      intersect(observer);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
      expect(document.body.textContent).toContain("Page temporarily unavailable");
      expect(document.querySelector(".jira-header-search__sentinel")).toBeNull();
      expect(rowTitles()).toEqual(["Issue 1"]);
      // A late event of the old observer does nothing while the error stands.
      intersect(observer);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
      buttonText("Retry loading issues")!.click();
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(3);
      expect(searchGitHubIssues.mock.lastCall![0]).toMatchObject({ page: 2 });
      expect(rowTitles()).toEqual(["Issue 1", "Issue 2"]);
      expect(buttonText("Retry loading issues")).toBeUndefined();
    });

    it("disconnects the observer when the list goes away", async () => {
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValue({ issues: [issueRow(1)], exact: false, partial: true, nextPage: 2, totalCount: 2 });
      const wrapper = await openList(true, searchGitHubIssues);
      const observer = live();
      wrapper.unmount();
      expect(observer.disconnect).toHaveBeenCalled();
    });
  });

  describe("Issues tab list", () => {
    const row = (number: number, repository: string, updatedAt: string, extra: AnyApi = {}) => ({
      provider: "github",
      connectionId: "gh-cols",
      repository,
      id: String(700 + number),
      number,
      title: `Issue ${number}`,
      state: "open",
      url: `https://github.com/${repository}/issues/${number}`,
      updatedAt,
      ...extra,
    });
    async function mountPane(issues: AnyApi[], extraApi: AnyApi = {}, pages: AnyApi[][] = []) {
      const searchGitHubIssues = vi.fn().mockResolvedValueOnce({
        issues,
        exact: false,
        partial: false,
        ...(pages.length && { nextPage: 2 }),
      });
      pages.forEach((page, at) =>
        searchGitHubIssues.mockResolvedValueOnce({
          issues: page,
          exact: false,
          partial: false,
          ...(at < pages.length - 1 && { nextPage: at + 3 }),
        }),
      );
      const { store, wrapper } = setup(
        { listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues, ...extraApi },
        [jiraInbox],
        { githubPane: true },
      );
      store.payload = {
        ...store.payload,
        github: { connections: [{ id: "gh-cols", enabled: true, profileId: "default", currentUserLogin: "me" }] },
      } as AnyApi;
      await flushPromises();
      return { store, wrapper, searchGitHubIssues };
    }
    const headings = () =>
      Array.from(document.querySelectorAll(".azure-repo-group__header")).map(
        (el) =>
          `${el.querySelector(".azure-repo-group__title")?.textContent?.replace(/\s+/g, " ").trim()} ${
            el.querySelector(".azure-repo-group__count")?.textContent
          }`,
      );
    const rowsOf = (group: number) =>
      Array.from(document.querySelectorAll(".azure-repo-group")[group]!.querySelectorAll(".jira-issue-row__main")).map(
        (el) => el.getAttribute("title"),
      );

    it("lays out a row like a pull request row: number, title with labels, status, author, age, actions", async () => {
      await mountPane([
        row(7, "acme/widgets", "2026-05-01T10:00:00Z", {
          title: "Columns issue",
          author: "octocat",
          labels: ["bug", "ui", "a", "b", "c", "d"],
          status: { name: "In progress", category: "started" },
        }),
      ]);
      const el = document.querySelector<HTMLElement>(".jira-issue-row")!;
      const text = (selector: string) => el.querySelector<HTMLElement>(selector)?.textContent?.trim();
      expect(text(".azure-pr-row__id")).toBe("#7");
      expect(text(".azure-pr-row__name")).toBe("Columns issue");
      expect(
        Array.from(el.querySelectorAll(".jira-header-search__label")).map((label) => label.textContent?.trim()),
      ).toEqual(["bug", "ui", "a", "b", "c", "+1"]);
      expect(text(".jira-header-search__state")).toBe("In progress");
      expect(text(".azure-pr-row__author")).toBe("octocat");
      expect(el.querySelector(".azure-pr-row__age")?.getAttribute("title")).toBe(
        `Updated ${formatExactTime("2026-05-01T10:00:00Z")}`,
      );
      // The repository is the group's, not a column.
      expect(el.textContent).not.toContain("widgets");
      expect(headings()).toEqual(["acme /widgets 1"]);
      // Nothing is nested in the button that opens the issue.
      expect(el.querySelector(".jira-issue-row__main button, .jira-issue-row__main a")).toBeNull();
    });

    it("shows the user's own issues as You", async () => {
      await mountPane([row(1, "acme/widgets", "2026-05-01T10:00:00Z", { author: "Me" })]);
      expect(document.querySelector(".azure-pr-row__author")?.textContent).toBe("You");
    });

    it("groups by repository, the most recently updated first, and keeps the server order inside a group", async () => {
      await mountPane([
        row(1, "acme/old", "2026-05-01T00:00:00Z"),
        row(2, "acme/new", "2026-05-03T00:00:00Z"),
        row(3, "acme/old", "2026-05-02T00:00:00Z"),
        row(4, "acme/new", "2026-05-01T00:00:00Z"),
      ]);
      expect(headings()).toEqual(["acme /new 2", "acme /old 2"]);
      expect(rowsOf(0)).toEqual(["Issue 2", "Issue 4"]);
      expect(rowsOf(1)).toEqual(["Issue 1", "Issue 3"]);
    });

    it("appends the next page to its repository group, or opens a new group", async () => {
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          constructor(public callback: IntersectionObserverCallback) {
            observed.push(this);
          }
          observe = vi.fn();
          unobserve = vi.fn();
          disconnect = vi.fn();
        },
      );
      const observed: Array<{ callback: IntersectionObserverCallback }> = [];
      const { searchGitHubIssues } = await mountPane(
        [row(1, "acme/a", "2026-05-03T00:00:00Z"), row(2, "acme/b", "2026-05-02T00:00:00Z")],
        {},
        [[row(3, "acme/b", "2026-05-01T00:00:00Z"), row(4, "acme/c", "2026-04-01T00:00:00Z")]],
      );
      observed.at(-1)!.callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as never);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
      expect(headings()).toEqual(["acme /a 1", "acme /b 2", "acme /c 1"]);
      expect(rowsOf(1)).toEqual(["Issue 2", "Issue 3"]);
      vi.unstubAllGlobals();
    });

    it("collapses and expands a group, and arrow keys skip the rows of a collapsed one", async () => {
      const { wrapper } = await mountPane([
        row(1, "acme/a", "2026-05-03T00:00:00Z"),
        row(2, "acme/b", "2026-05-02T00:00:00Z"),
      ]);
      const header = (at: number) => document.querySelectorAll<HTMLButtonElement>(".azure-repo-group__header")[at]!;
      header(0).click();
      await flushPromises();
      expect(header(0).getAttribute("aria-expanded")).toBe("false");
      expect(rowsOf(0)).toEqual([]);
      expect(headings()[0]).toContain("1");
      await wrapper.find("input").trigger("keydown", { key: "ArrowDown" });
      expect(document.querySelectorAll(".jira-issue-row--active")).toHaveLength(1);
      expect(document.querySelector(".jira-issue-row--active")?.textContent).toContain("Issue 2");
      header(0).click();
      await flushPromises();
      expect(rowsOf(0)).toEqual(["Issue 1"]);
    });

    it("opens the issue from the row", async () => {
      const { wrapper, searchGitHubIssues } = await mountPane([row(1, "acme/a", "2026-05-03T00:00:00Z")]);
      searchGitHubIssues.mockResolvedValue({ issues: [row(1, "acme/a", "2026-05-03T00:00:00Z")], exact: true });
      document.querySelector<HTMLButtonElement>(".jira-issue-row__main")!.click();
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: "acme/a#1", includeBody: true }),
        expect.anything(),
      );
      expect(wrapper.text()).toContain("Back to results");
    });

    it("Start development calls the store without opening the detail", async () => {
      const issue = row(1, "acme/a", "2026-05-03T00:00:00Z");
      const { store, searchGitHubIssues } = await mountPane([issue], { githubQuickFixCreate: vi.fn() });
      const open = vi.spyOn(store, "openGitHubIssueDevelopment").mockImplementation(() => {});
      Array.from(document.querySelectorAll<HTMLButtonElement>(".jira-issue-row button"))
        .find((button) => button.textContent?.trim() === "Start development")!
        .click();
      await flushPromises();
      expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ number: 1, repository: "acme/a" }));
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).not.toContain("Back to results");
    });

    it("has no Start development on a remote client", async () => {
      await mountPane([row(1, "acme/a", "2026-05-03T00:00:00Z")], { githubQuickFixCreate: vi.fn(), isRemote: true });
      expect(document.querySelector(".jira-issue-row")).not.toBeNull();
      expect(document.querySelector(".jira-issue-row")!.textContent).not.toContain("Start development");
    });

    it("links the browser button to the issue without opening the detail", async () => {
      const { searchGitHubIssues } = await mountPane([row(5, "acme/a", "2026-05-03T00:00:00Z")]);
      const link = document.querySelector<HTMLAnchorElement>(".jira-issue-row a")!;
      expect(link.getAttribute("href")).toBe("https://github.com/acme/a/issues/5");
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toContain("noopener");
      link.addEventListener("click", (event) => event.preventDefault());
      link.click();
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
    });

    it("has a Refresh button but no Search button, which only the quick search keeps", async () => {
      await mountPane([row(1, "acme/a", "2026-05-03T00:00:00Z")]);
      const labels = () => Array.from(document.querySelectorAll("button")).map((button) => button.textContent?.trim());
      expect(document.querySelector('button[aria-label="Refresh issues"]')).not.toBeNull();
      expect(labels()).not.toContain("Search");
      expect(labels().filter((label) => /^Search/.test(label ?? ""))).toEqual([]);
    });

    it("searches at once on Enter, without waiting for the debounce", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const { wrapper, searchGitHubIssues } = await mountPane([row(1, "acme/a", "2026-05-03T00:00:00Z")]);
      searchGitHubIssues.mockClear();
      await wrapper.find("input").setValue("crash");
      expect(searchGitHubIssues).not.toHaveBeenCalled();
      await wrapper.find("input").trigger("keydown", { key: "Enter" });
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
      expect(searchGitHubIssues.mock.calls[0]![0]).toMatchObject({ query: "crash" });
      // The pending debounce was cancelled, not run a second time.
      vi.advanceTimersByTime(2000);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });
  });

  it.each([{ id: "101" }, { url: "https://github.example/acme/widgets/issues/42" }])(
    "keeps the selected GitHub issue summary if the detail response refers to a different issue (%o)",
    async (change) => {
      const row = {
        provider: "github",
        connectionId: "gh",
        repository: "acme/widgets",
        id: "100",
        number: 42,
        title: "Selected issue",
        state: "open",
        url: "https://github.com/acme/widgets/issues/42",
      };
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce({ issues: [row], exact: true, partial: false })
        .mockResolvedValueOnce({
          issues: [{ ...row, ...change, body: "Wrong issue body" }],
          exact: true,
          partial: false,
        })
        .mockResolvedValueOnce({ issues: [{ ...row, body: "Verified issue body" }], exact: true, partial: false });
      const { store, wrapper } = setup({ listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues });
      store.payload = {
        ...store.payload,
        github: { connections: [{ id: "gh", enabled: true, profileId: "default" }] },
      } as AnyApi;
      await flushPromises();

      await type(wrapper, "acme/widgets#42");
      expect(document.querySelector(".jira-header-search__github-issue h3")?.textContent).toBe("Selected issue");
      expect(document.querySelector('[role="alert"]')?.textContent).toContain("different issue");
      expect(document.body.textContent).not.toContain("Wrong issue body");
      const retry = Array.from(document.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Retry issue details",
      );
      expect(retry).toBeDefined();
      retry?.click();
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenLastCalledWith(
        {
          connectionId: "gh",
          query: "acme/widgets#42",
          expectedIssueId: row.id,
          includeBody: true,
        },
        expect.any(AbortSignal),
      );
      expect(document.body.textContent).toContain("Verified issue body");
      expect(document.body.textContent).not.toContain("Retry issue details");
    },
  );

  it("stays hidden without an enabled Jira connection in the profile", async () => {
    const { wrapper } = setup({
      listJiraConnections: vi.fn().mockResolvedValue([{ ...connection("c1", "Jira"), enabled: false }]),
    });
    await flushPromises();
    expect(wrapper.find("input").exists()).toBe(false);
  });

  it("focusing the field or coming back to the window asks the runtime to check alert queries, at most every 2 minutes", async () => {
    const nudgeJiraPolling = vi.fn().mockResolvedValue({ nudged: 1 });
    const { wrapper } = setup({
      listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
      nudgeJiraPolling,
    });
    await flushPromises();
    await wrapper.find("input").trigger("focus");
    window.dispatchEvent(new Event("focus"));
    expect(nudgeJiraPolling).toHaveBeenCalledTimes(1);

    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 2 * 60_000);
    window.dispatchEvent(new Event("focus"));
    expect(nudgeJiraPolling).toHaveBeenCalledTimes(2);
    clock.mockRestore();
  });

  it("opens a typed issue key straight in the Jira inbox, asking only the connection that owns the prefix", async () => {
    const getJiraIssue = vi.fn(async ({ connectionId }: { connectionId: string }) =>
      issue(connectionId, "4211", "MSP-4211", "Login timeout", "2026-11-01T00:00:00Z"),
    );
    const { store, wrapper, activateWorkspace } = setup({
      listJiraConnections: vi
        .fn()
        .mockResolvedValue([connection("c1", "Work", ["MSP"]), connection("c2", "Other", ["OPS"])]),
      getJiraIssue,
    });
    await flushPromises();

    await type(wrapper, "msp-4211");

    expect(getJiraIssue).toHaveBeenCalledTimes(1);
    expect(getJiraIssue).toHaveBeenCalledWith({ connectionId: "c1", issueId: "MSP-4211" });
    expect(store.jiraIssueOpenRequest).toMatchObject({
      workspaceId: "jira-inbox",
      ref: { connectionId: "c1", issueId: "4211", issueKey: "MSP-4211" },
    });
    expect(activateWorkspace).toHaveBeenCalledWith("jira-inbox");
  });

  it("searches text across every connection, newest first, and hands the full search to the inbox", async () => {
    const searchJiraIssues = vi.fn(async ({ connectionId, jql }: { connectionId: string; jql: string }) => {
      expect(jql).toBe('text ~ "login" AND text ~ "timeout" ORDER BY updated DESC');
      return connectionId === "c1"
        ? { issues: [issue("c1", "1", "MSP-1", "Older", "2026-10-01T00:00:00Z")], hasMore: true }
        : { issues: [issue("c2", "2", "OPS-2", "Newer", "2026-11-01T00:00:00Z")] };
    });
    const { store, wrapper, activateWorkspace, activateView } = setup({
      listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work"), connection("c2", "Other")]),
      searchJiraIssues,
    });
    await flushPromises();

    await type(wrapper, "login timeout");

    const rows = document.body.querySelectorAll(".jira-header-search__result");
    expect([...rows].map((row) => row.querySelector(".jira-header-search__key")?.textContent)).toEqual([
      "OPS-2",
      "MSP-1",
    ]);
    expect(document.body.querySelector(".jira-header-search__more")?.textContent).toContain("more than 2");

    (document.body.querySelector(".jira-header-search__all") as HTMLButtonElement).click();
    await flushPromises();

    expect(store.jiraSearchRequest).toMatchObject({ workspaceId: "jira-inbox", text: "login timeout" });
    expect(activateWorkspace).toHaveBeenCalledWith("jira-inbox");
    expect(activateView).toHaveBeenCalledWith("jira:jira-inbox");
  });

  it("searches a key-like word that names no issue as text", async () => {
    const searchJiraIssues = vi.fn().mockResolvedValue({ issues: [] });
    const { wrapper } = setup({
      listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
      getJiraIssue: vi.fn().mockRejectedValue(new Error("Issue does not exist")),
      searchJiraIssues,
    });
    await flushPromises();

    await type(wrapper, "UTF-8");

    expect(searchJiraIssues).toHaveBeenCalledWith(
      expect.objectContaining({ jql: 'text ~ "UTF" AND text ~ "8" ORDER BY updated DESC' }),
    );
    expect(document.body.querySelector(".jira-header-search__status")?.textContent).toContain("No issues found");
  });

  it("shows a failed search in the panel and as an error toast", async () => {
    const { wrapper } = setup({
      listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
      searchJiraIssues: vi.fn().mockRejectedValue(new Error("Jira sign-in expired")),
    });
    const showError = vi.spyOn(useNotificationStore(), "showError");
    await flushPromises();

    await type(wrapper, "deploy");

    expect(document.body.querySelector(".jira-header-search__status--error")?.textContent).toContain(
      "Jira sign-in expired",
    );
    expect(showError).toHaveBeenCalledWith("Jira search failed", expect.stringContaining("Jira sign-in expired"));
  });

  it.each([false, true])(
    "opens a phone's Jira issue in its inbox when the host supports creation (%s)",
    async (supported) => {
      const openExternal = vi.fn().mockResolvedValue(undefined);
      const ensureJiraWorkspace = vi.fn().mockResolvedValue({ workspaceId: "new-jira-inbox" });
      const { store, wrapper, activateWorkspace } = setup(
        {
          listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work", ["MSP"])]),
          getJiraIssue: vi.fn().mockResolvedValue(issue("c1", "7", "MSP-7", "Fix", "2026-11-01T00:00:00Z")),
          openExternal,
          ensureJiraWorkspace,
        },
        [],
      );
      vi.spyOn(store, "isMobileSession").mockReturnValue(true);
      if (supported) {
        store.payload = {
          ...store.payload,
          meta: { capabilities: { mobileJiraInboxCreation: true } },
        } as AnyApi;
      }
      await flushPromises();

      await type(wrapper, "MSP-7");

      if (supported) {
        expect(ensureJiraWorkspace).toHaveBeenCalledExactlyOnceWith();
        expect(activateWorkspace).toHaveBeenCalledExactlyOnceWith("new-jira-inbox");
        expect(store.jiraIssueOpenRequest).toMatchObject({ workspaceId: "new-jira-inbox" });
        expect(openExternal).not.toHaveBeenCalled();
      } else {
        expect(ensureJiraWorkspace).not.toHaveBeenCalled();
        expect(openExternal).toHaveBeenCalledWith("https://c1.example/browse/MSP-7");
        expect(store.jiraIssueOpenRequest).toBeNull();
      }
    },
  );

  describe("my issues badges", () => {
    const mine = (issueId: string, key: string, category: string, updated: string) => ({
      ...issue("c1", issueId, key, `Summary ${key}`, updated),
      status: category === "new" ? "To Do" : "In Progress",
      statusCategory: category,
    });
    const answer = (issues: unknown[], extra: Record<string, unknown> = {}) => ({
      connections: [
        {
          connectionId: "c1",
          label: "Work",
          issues,
          hasMore: false,
          cache: { source: "cache", fetchedAt: Date.now() - 60_000, stale: false },
          ...extra,
        },
      ],
    });
    const cached = answer([
      mine("1", "MSP-1", "new", "2026-11-01T00:00:00Z"),
      mine("2", "MSP-2", "new", "2026-11-03T00:00:00Z"),
      mine("3", "MSP-3", "indeterminate", "2026-11-02T00:00:00Z"),
    ]);

    it("paint from the cache without asking Jira, one request for two mounted headers", async () => {
      const getJiraMyIssues = vi.fn().mockResolvedValue(cached);
      const api = { listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]), getJiraMyIssues };
      const { wrapper } = setup(api);
      const second = mount(JiraHeaderSearch, { attachTo: document.body });
      await flushPromises();

      expect(getJiraMyIssues).toHaveBeenCalledTimes(1);
      expect(getJiraMyIssues).toHaveBeenCalledWith({ refresh: "cache-only" });
      const badges = wrapper.findAll(".jira-header-search__badge");
      expect(badges.map((badge) => [badge.attributes("data-category"), badge.text()])).toEqual([
        ["new", "2"],
        ["indeterminate", "1"],
      ]);
      expect(badges[0].attributes("title")).toContain("synced 1m ago");
      expect(second.findAll(".jira-header-search__badge")).toHaveLength(2);
      second.unmount();
    });

    it("asks Jira once when nothing is cached yet, shows 50+ when there are more, and hides an empty category", async () => {
      const getJiraMyIssues = vi
        .fn()
        .mockResolvedValueOnce(answer([], { cache: null }))
        .mockResolvedValueOnce(
          answer([mine("3", "MSP-3", "indeterminate", "2026-11-02T00:00:00Z")], { hasMore: true }),
        );
      const { wrapper } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
        getJiraMyIssues,
      });
      await flushPromises();

      expect(getJiraMyIssues.mock.calls.map((call) => call[0])).toEqual([
        { refresh: "cache-only" },
        { refresh: "if-stale" },
      ]);
      const badges = wrapper.findAll(".jira-header-search__badge");
      expect(badges.map((badge) => badge.text())).toEqual(["1+"]);
      expect(badges[0].attributes("data-category")).toBe("indeterminate");
    });

    it("shows how long ago the issues were synced inside an empty input, and hides it once typing starts", async () => {
      const getJiraMyIssues = vi.fn().mockResolvedValue(cached);
      const { wrapper } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
        getJiraMyIssues,
      });
      await flushPromises();

      expect(wrapper.find(".jira-header-search__synced").text()).toBe("synced 1m ago");
      await wrapper.find("input").setValue("lo");
      expect(wrapper.find(".jira-header-search__synced").exists()).toBe(false);
    });

    it("focusing the field refreshes my issues only when they are older than 5 minutes", async () => {
      const getJiraMyIssues = vi.fn().mockResolvedValue(cached);
      const { wrapper } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
        getJiraMyIssues,
      });
      await flushPromises();
      getJiraMyIssues.mockClear();

      await wrapper.find("input").trigger("focus");
      await flushPromises();
      expect(getJiraMyIssues).not.toHaveBeenCalled();
    });

    it("a badge lists that category newest first without waiting, and opens an issue from it", async () => {
      const getJiraMyIssues = vi.fn().mockResolvedValue(cached);
      const { wrapper, store } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
        getJiraMyIssues,
      });
      await flushPromises();

      await wrapper.findAll(".jira-header-search__badge")[0].trigger("click");
      const panel = document.querySelector(".jira-header-search__panel")!;
      expect(panel.querySelector(".jira-header-search__mine-title")?.textContent).toBe("My To Do");
      expect([...panel.querySelectorAll(".jira-header-search__key")].map((node) => node.textContent)).toEqual([
        "MSP-2",
        "MSP-1",
      ]);
      expect(getJiraMyIssues).toHaveBeenLastCalledWith({ refresh: "if-stale" });

      (panel.querySelectorAll(".jira-header-search__result")[0] as HTMLButtonElement).click();
      await flushPromises();
      expect(store.jiraIssueOpenRequest).toMatchObject({ ref: { issueKey: "MSP-2" } });
    });

    describe("panel placement", () => {
      const originalWidth = window.innerWidth;
      afterEach(() => {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
        vi.restoreAllMocks();
      });

      async function openBadgePanel(viewport: number, inputRect: { left: number; width: number }) {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: viewport });
        const getJiraMyIssues = vi.fn().mockResolvedValue(cached);
        const { wrapper } = setup({
          listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
          getJiraMyIssues,
        });
        await flushPromises();
        vi.spyOn(wrapper.find("input").element, "getBoundingClientRect").mockReturnValue({
          ...inputRect,
          right: inputRect.left + inputRect.width,
          top: 4,
          bottom: 28,
          height: 24,
          x: inputRect.left,
          y: 4,
          toJSON: () => ({}),
        } as DOMRect);
        await wrapper.findAll(".jira-header-search__badge")[0].trigger("click");
        return document.querySelector<HTMLElement>(".jira-header-search__panel")!;
      }

      it("spans the viewport minus an 8px margin on a screen narrower than the panel", async () => {
        const panel = await openBadgePanel(390, { left: 56, width: 235 });
        expect(panel.style.left).toBe("8px");
        expect(panel.style.width).toBe("374px");
      });

      it("keeps the desktop placement when there is room", async () => {
        const panel = await openBadgePanel(1280, { left: 200, width: 300 });
        expect(panel.style.left).toBe("200px");
        expect(panel.style.width).toBe("420px");
      });
    });

    it("Refresh always asks Jira and reports a failure as a toast", async () => {
      const getJiraMyIssues = vi
        .fn()
        .mockResolvedValueOnce(cached)
        .mockResolvedValueOnce(cached)
        .mockRejectedValueOnce(new Error("Jira is down"));
      const showError = vi.spyOn(useNotificationStore(), "showError");
      const { wrapper } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
        getJiraMyIssues,
      });
      await flushPromises();
      await wrapper.findAll(".jira-header-search__badge")[1].trigger("click");
      await flushPromises();

      (document.querySelector(".jira-header-search__mine-refresh") as HTMLButtonElement).click();
      await flushPromises();
      expect(getJiraMyIssues).toHaveBeenLastCalledWith({ refresh: "force" });
      expect(showError).toHaveBeenCalledWith(
        "Could not refresh your Jira issues",
        expect.stringContaining("Jira is down"),
      );
    });
  });

  describe("mobile layout", () => {
    const mine = (issueId: string, key: string, category: string, updated: string) => ({
      ...issue("c1", issueId, key, `Summary ${key}`, updated),
      status: category === "new" ? "To Do" : "In Progress",
      statusCategory: category,
    });
    const cached = {
      connections: [
        {
          connectionId: "c1",
          label: "Work",
          issues: [
            mine("1", "MSP-1", "new", "2026-11-01T00:00:00Z"),
            mine("2", "MSP-2", "new", "2026-11-03T00:00:00Z"),
            mine("3", "MSP-3", "indeterminate", "2026-11-02T00:00:00Z"),
          ],
          hasMore: false,
          cache: { source: "cache", fetchedAt: Date.now() - 60_000, stale: false },
        },
      ],
    };
    const panel = () => document.querySelector<HTMLElement>(".jira-header-search__panel");
    const keys = () => [...document.querySelectorAll(".jira-header-search__key")].map((node) => node.textContent);
    const counterTexts = () =>
      [...panel()!.querySelectorAll<HTMLButtonElement>(".jira-header-search__counter")].map((counter) =>
        counter.textContent?.replace(/\s+/g, " ").trim(),
      );
    const counter = (category: string) =>
      panel()!.querySelector<HTMLButtonElement>(`.jira-header-search__counter[data-category="${category}"]`)!;

    const originalMatchMedia = window.matchMedia;
    beforeEach(() => {
      window.matchMedia = ((query: string) => ({
        matches: true,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
        onchange: null,
      })) as unknown as typeof window.matchMedia;
      isMobileViewport.value = true;
    });
    afterEach(() => {
      window.matchMedia = originalMatchMedia;
    });

    async function mobileSetup(api: AnyApi = {}) {
      const getJiraMyIssues = vi.fn().mockResolvedValue(cached);
      const result = setup({
        listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
        getJiraMyIssues,
        ...api,
      });
      await flushPromises();
      return { ...result, getJiraMyIssues };
    }

    it("shows only a Jira button in the header row", async () => {
      const { wrapper } = await mobileSetup();

      expect(wrapper.find("input").exists()).toBe(false);
      expect(wrapper.findAll(".jira-header-search__badge")).toHaveLength(0);
      const chip = wrapper.get("button.jira-header-search__chip");
      expect(chip.text()).toBe("Jira");
      expect(chip.attributes("aria-haspopup")).toBe("dialog");
      expect(chip.attributes("aria-expanded")).toBe("false");
      expect(panel()).toBeNull();
    });

    it("switches between Jira and GitHub inside the narrow panel while keeping one header button", async () => {
      const storageKey = "strideterm.issue-search-provider.default";
      const previousSource = window.localStorage.getItem(storageKey);
      window.localStorage.removeItem(storageKey);
      const originalWidth = window.innerWidth;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
      try {
        const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false });
        let finishJiraSearch!: (result: { issues: ReturnType<typeof issue>[] }) => void;
        const searchJiraIssues = vi.fn(
          () =>
            new Promise((resolve) => {
              finishJiraSearch = resolve;
            }),
        );
        const { store, wrapper } = await mobileSetup({ searchGitHubIssues, searchJiraIssues });
        store.payload = {
          ...store.payload,
          github: {
            connections: [
              { id: "gh-one", label: "GitHub one", enabled: true, profileId: "default" },
              { id: "gh-two", label: "GitHub two", enabled: true, profileId: "default" },
            ],
          },
        } as AnyApi;
        await flushPromises();

        const chip = wrapper.get("button.jira-header-search__chip");
        expect(chip.text()).toBe("Jira");
        expect(wrapper.find("input").exists()).toBe(false);
        expect(panel()).toBeNull();
        await chip.trigger("click");
        await flushPromises();
        expect(counterTexts()).toEqual(["To Do 2", "In Progress 1"]);

        const selectOption = async (label: string, value: string) => {
          const trigger = panel()?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
          expect(trigger).not.toBeNull();
          trigger?.click();
          await flushPromises();
          const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
            (element) => element.textContent?.trim() === value,
          );
          expect(option).toBeDefined();
          option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
          await flushPromises();
        };

        const jiraInput = panel()?.querySelector<HTMLInputElement>('input[type="search"]');
        if (!jiraInput) throw new Error("Missing Jira search field");
        jiraInput.value = "login";
        jiraInput.dispatchEvent(new Event("input", { bubbles: true }));
        await flushPromises();
        jiraInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await flushPromises();
        expect(searchJiraIssues).toHaveBeenCalledOnce();

        await selectOption("Issue source", "GitHub");
        expect(chip.text()).toBe("GitHub");
        expect(wrapper.find("input").exists()).toBe(false);
        expect(panel()?.style.width).toBe("374px");
        expect(counterTexts()).toEqual([]);
        await selectOption("GitHub connection", "GitHub two");

        const input = panel()?.querySelector<HTMLInputElement>('input[type="search"]');
        expect(input?.placeholder).toBe("Search GitHub…");
        if (!input) throw new Error("Missing GitHub search field");
        input.value = "#42";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await flushPromises();
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await flushPromises();
        expect(searchGitHubIssues).toHaveBeenCalledExactlyOnceWith(
          { connectionId: "gh-two", pageSize: 50, query: "#42" },
          expect.any(AbortSignal),
        );

        finishJiraSearch({ issues: [issue("c1", "99", "LATE-99", "Late Jira response", "2026-11-02T00:00:00Z")] });
        await flushPromises();
        expect(panel()?.textContent).not.toContain("Late Jira response");
        expect(panel()?.textContent).toContain("No issues found.");

        const source = panel()?.querySelector<HTMLButtonElement>('button[aria-label="Issue source"]');
        expect(source).not.toBeNull();
        source?.focus();
        for (const key of ["ArrowUp", "ArrowUp", "Enter"]) {
          source?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
          await flushPromises();
        }
        expect(chip.text()).toBe("Jira");
        expect(counterTexts()).toEqual(["To Do 2", "In Progress 1"]);
      } finally {
        if (previousSource === null) window.localStorage.removeItem(storageKey);
        else window.localStorage.setItem(storageKey, previousSource);
        Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
      }
    });

    it("opens a panel with the input, both labelled counters and the In Progress list, and closes on a second tap", async () => {
      const { wrapper, getJiraMyIssues } = await mobileSetup();
      getJiraMyIssues.mockClear();

      await wrapper.get("button.jira-header-search__chip").trigger("click");
      await flushPromises();

      expect(wrapper.get("button.jira-header-search__chip").attributes("aria-expanded")).toBe("true");
      expect(panel()!.querySelector("input")).not.toBeNull();
      expect(counterTexts()).toEqual(["To Do 2", "In Progress 1"]);
      expect(counter("new").getAttribute("aria-pressed")).toBe("false");
      expect(counter("indeterminate").getAttribute("aria-pressed")).toBe("true");
      expect(keys()).toEqual(["MSP-3"]);
      expect(panel()!.querySelector(".jira-header-search__mobile-age")?.textContent).toBe("synced 1m ago");
      expect(getJiraMyIssues).not.toHaveBeenCalled();

      await wrapper.get("button.jira-header-search__chip").trigger("click");
      expect(panel()).toBeNull();
    });

    it("lists the tapped counter instead of the default", async () => {
      const { wrapper } = await mobileSetup();
      await wrapper.get("button.jira-header-search__chip").trigger("click");
      await flushPromises();

      counter("new").click();
      await flushPromises();

      expect(keys()).toEqual(["MSP-2", "MSP-1"]);
      expect(counter("new").getAttribute("aria-pressed")).toBe("true");
    });

    it("shows a zero count, defaults to To Do when nothing is in progress and says so for an empty list", async () => {
      const { wrapper } = await mobileSetup({
        getJiraMyIssues: vi.fn().mockResolvedValue({
          connections: [{ ...cached.connections[0], issues: [mine("1", "MSP-1", "new", "2026-11-01T00:00:00Z")] }],
        }),
      });
      await wrapper.get("button.jira-header-search__chip").trigger("click");
      await flushPromises();

      expect(counterTexts()).toEqual(["To Do 1", "In Progress 0"]);
      expect(counter("new").getAttribute("aria-pressed")).toBe("true");
      expect(keys()).toEqual(["MSP-1"]);

      counter("indeterminate").click();
      await flushPromises();
      expect(counter("indeterminate").getAttribute("aria-pressed")).toBe("true");
      expect(keys()).toEqual([]);
      expect(panel()!.querySelector(".jira-header-search__status")?.textContent).toContain("Nothing here");
    });

    it("typing runs a search and shows its results in the panel; clearing returns to the list", async () => {
      const searchJiraIssues = vi.fn().mockResolvedValue({
        issues: [issue("c1", "9", "MSP-9", "Login timeout", "2026-11-05T00:00:00Z")],
      });
      const { wrapper } = await mobileSetup({ searchJiraIssues });
      await wrapper.get("button.jira-header-search__chip").trigger("click");
      await flushPromises();

      const input = panel()!.querySelector("input")!;
      input.value = "login timeout";
      input.dispatchEvent(new Event("input"));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      await flushPromises();

      expect(searchJiraIssues).toHaveBeenCalledTimes(1);
      expect(keys()).toEqual(["MSP-9"]);
      expect(panel()!.querySelector(".jira-header-search__all")?.textContent).toContain("Show all results");

      input.value = "";
      input.dispatchEvent(new Event("input"));
      await flushPromises();
      expect(panel()).not.toBeNull();
      expect(keys()).toEqual(["MSP-3"]);
    });

    it("Refresh asks Jira, opening an issue closes the panel, and so does Escape", async () => {
      const { wrapper, getJiraMyIssues, store } = await mobileSetup();
      await wrapper.get("button.jira-header-search__chip").trigger("click");
      await flushPromises();

      panel()!.querySelector<HTMLButtonElement>(".jira-header-search__mine-refresh")!.click();
      await flushPromises();
      expect(getJiraMyIssues).toHaveBeenLastCalledWith({ refresh: "force" });

      panel()!.querySelector<HTMLButtonElement>(".jira-header-search__result")!.click();
      await flushPromises();
      expect(store.jiraIssueOpenRequest).toMatchObject({ ref: { issueKey: "MSP-3" } });
      expect(panel()).toBeNull();

      await wrapper.get("button.jira-header-search__chip").trigger("click");
      await flushPromises();
      panel()!
        .querySelector("input")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      await flushPromises();
      expect(panel()).toBeNull();
      expect(document.activeElement).toBe(wrapper.get("button.jira-header-search__chip").element);
    });

    it("spans the viewport minus the margin and stays within the visible height", async () => {
      const originalWidth = window.innerWidth;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
      try {
        const { wrapper } = await mobileSetup();
        await wrapper.get("button.jira-header-search__chip").trigger("click");
        await flushPromises();

        expect(panel()!.style.left).toBe("8px");
        expect(panel()!.style.width).toBe("374px");
        expect(panel()!.getAttribute("style")).toContain("--strideterm-keyboard-bottom");
      } finally {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
      }
    });
  });
});

describe("JiraHeaderSearch — an open GitHub issue keeps its state", () => {
  const row = {
    provider: "github",
    connectionId: "gh-detail",
    repository: "acme/widgets",
    id: "100",
    number: 42,
    title: "Add login telemetry",
    state: "open",
    updatedAt: "2026-03-03T09:00:00Z",
    url: "https://github.com/acme/widgets/issues/42",
  };
  const detail = {
    ...row,
    body: "The issue body",
    discussion: {
      total: 2,
      state: "partial",
      nextPage: 2,
      comments: [
        {
          id: "3",
          author: "octocat",
          body: "An earlier comment",
          createdAt: "2026-03-02T09:00:00Z",
          url: `${row.url}#issuecomment-3`,
        },
      ],
    },
  };
  const logRenderer = vi.fn();

  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    logRenderer.mockReset();
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" }, logRenderer };
    resetJiraNudgeThrottleForTests();
    resetJiraMyIssuesForTests();
  });
  afterEach(() => {
    mountedWrappers.splice(0).forEach((wrapper) => wrapper.unmount());
    document.body.innerHTML = "";
    localStorage.clear();
  });

  async function openDetail(api: AnyApi, detailExtra: AnyApi = {}) {
    const searchGitHubIssues = vi
      .fn()
      // The search the Issues tab opens with.
      .mockResolvedValueOnce({ issues: [], exact: false, partial: false })
      .mockResolvedValueOnce({ issues: [row], exact: true, partial: false })
      .mockResolvedValueOnce({ issues: [{ ...structuredClone(detail), ...detailExtra }], exact: true, partial: false });
    const mounted = setup(
      {
        listJiraConnections: vi.fn().mockResolvedValue([]),
        searchGitHubIssues,
        updateGitHubIssue: vi.fn(),
        ...api,
      },
      [jiraInbox],
      { githubPane: true },
    );
    mounted.store.payload = {
      ...mounted.store.payload,
      github: { connections: [{ id: row.connectionId, enabled: true, profileId: "default" }] },
    } as AnyApi;
    await flushPromises();
    await type(mounted.wrapper, "acme/widgets#42");
    expect(document.querySelector(".jira-header-search__github-issue h3")?.textContent).toBe(row.title);
    return { ...mounted, searchGitHubIssues };
  }
  const issueButton = (label: string) =>
    Array.from(document.querySelectorAll<HTMLButtonElement>(".jira-header-search__github-issue button")).find(
      (entry) => entry.textContent?.trim() === label,
    );
  async function startComment(text: string) {
    issueButton("Add comment")!.click();
    await flushPromises();
    const textarea = document.querySelector<HTMLTextAreaElement>(".jira-header-search__github-issue form textarea")!;
    textarea.value = text;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await flushPromises();
    return textarea;
  }

  describe("issue statuses", () => {
    const statusOptions = [
      { id: "S1", name: "In progress", category: "started", closes: false },
      { id: "S2", name: "Done", category: "completed", closes: true, stateReason: "completed" },
      { id: "S3", name: "Duplicate", category: "duplicate", closes: true, stateReason: "duplicate" },
    ];
    const withStatuses = {
      status: { name: "In progress", category: "started" },
      viewerCanSetStatus: true,
      statusOptions,
    };
    const menuItems = () =>
      Array.from(document.querySelectorAll<HTMLButtonElement>(".jira-header-search__more-menu-list button"));
    const menuItem = (label: string) => menuItems().find((item) => item.textContent?.replace("✓", "").trim() === label);
    const openStatusMenu = async () => {
      document.querySelector<HTMLElement>(".jira-header-search__more-menu summary")!.click();
      await flushPromises();
    };

    it("replaces Close with a status picker that skips Duplicate and marks the current status", async () => {
      await openDetail({ setGitHubIssueStatus: vi.fn() }, withStatuses);
      await openStatusMenu();
      expect(menuItems().map((item) => item.textContent?.trim())).toEqual(
        expect.arrayContaining(["✓In progress", "Done"]),
      );
      expect(menuItem("Duplicate")).toBeUndefined();
      expect(menuItem("Close issue")).toBeUndefined();
      expect(menuItem("In progress")?.getAttribute("aria-checked")).toBe("true");
    });

    it("keeps Close and Reopen without statuses, without the permission or without the write", async () => {
      await openDetail({ setGitHubIssueStatus: vi.fn() });
      await openStatusMenu();
      expect(menuItem("Close issue")).toBeDefined();
      mountedWrappers.splice(0).forEach((wrapper) => wrapper.unmount());
      document.body.innerHTML = "";
      await openDetail({ setGitHubIssueStatus: vi.fn() }, { ...withStatuses, viewerCanSetStatus: false });
      await openStatusMenu();
      expect(menuItem("Close issue")).toBeDefined();
      expect(menuItem("Done")).toBeUndefined();
      mountedWrappers.splice(0).forEach((wrapper) => wrapper.unmount());
      document.body.innerHTML = "";
      await openDetail({ setGitHubIssueStatus: undefined }, withStatuses);
      await openStatusMenu();
      expect(menuItem("Close issue")).toBeDefined();
    });

    it("changes to an open status at once and to a closing one only after a confirmation", async () => {
      const setGitHubIssueStatus = vi
        .fn()
        .mockResolvedValueOnce({
          state: "confirmed",
          issue: { ...row, updatedAt: "2026-03-04T09:00:00Z", status: { name: "Backlog", category: "backlog" } },
        })
        .mockResolvedValueOnce({
          state: "confirmed",
          issue: {
            ...row,
            state: "closed",
            updatedAt: "2026-03-05T09:00:00Z",
            status: { name: "Done", category: "completed" },
          },
        });
      await openDetail(
        { setGitHubIssueStatus },
        {
          ...withStatuses,
          statusOptions: [{ id: "S0", name: "Backlog", category: "backlog", closes: false }, ...statusOptions],
        },
      );
      await openStatusMenu();
      menuItem("Backlog")!.click();
      await flushPromises();
      expect(setGitHubIssueStatus).toHaveBeenCalledExactlyOnceWith({
        connectionId: "gh-detail",
        repository: "acme/widgets",
        number: 42,
        issueId: "100",
        expectedUpdatedAt: row.updatedAt,
        statusId: "S0",
      });
      expect(document.querySelector(".jira-header-search__notice")?.textContent).toContain(
        "Status changed to Backlog.",
      );

      await openStatusMenu();
      menuItem("Done")!.click();
      await flushPromises();
      expect(setGitHubIssueStatus).toHaveBeenCalledTimes(1);
      expect(document.querySelector(".jira-header-search__github-card")?.textContent).toContain(
        "This closes the issue",
      );
      issueButton("Cancel")!.click();
      await flushPromises();
      expect(setGitHubIssueStatus).toHaveBeenCalledTimes(1);

      await openStatusMenu();
      menuItem("Done")!.click();
      await flushPromises();
      issueButton("Set status")!.click();
      await flushPromises();
      expect(setGitHubIssueStatus).toHaveBeenCalledTimes(2);
      expect(setGitHubIssueStatus.mock.calls[1]![0]).toMatchObject({
        statusId: "S2",
        expectedUpdatedAt: "2026-03-04T09:00:00Z",
      });
      expect(document.querySelector(".jira-header-search__notice")?.textContent).toContain("Status changed to Done.");
    });

    it("shows Changing status… while the write runs and reports a failure as a toast", async () => {
      let fail: (_reason: unknown) => void = () => undefined;
      const setGitHubIssueStatus = vi.fn(() => new Promise((_resolve, reject) => (fail = reject)));
      const showError = vi.spyOn(useNotificationStore(), "showError");
      await openDetail({ setGitHubIssueStatus }, withStatuses);
      await openStatusMenu();
      // "In progress" is the current status, so another open one is not on offer; use a closing one and confirm.
      menuItem("Done")!.click();
      await flushPromises();
      issueButton("Set status")!.click();
      await flushPromises();
      await openStatusMenu();
      expect(document.querySelector(".jira-header-search__more-menu-heading")?.textContent).toContain(
        "Changing status…",
      );
      fail(new Error("GitHub request failed (403): Resource not accessible"));
      await flushPromises();
      expect(showError).toHaveBeenCalledWith(
        "Could not change the status of acme/widgets#42",
        expect.stringContaining("Resource not accessible"),
      );
    });

    it("reports a rejected change as a toast and keeps the status shown", async () => {
      const setGitHubIssueStatus = vi
        .fn()
        .mockResolvedValue({ state: "rejected", issue: row, message: "Not allowed." });
      const showError = vi.spyOn(useNotificationStore(), "showError");
      await openDetail(
        { setGitHubIssueStatus },
        {
          ...withStatuses,
          statusOptions: [{ id: "S0", name: "Backlog", category: "backlog", closes: false }, ...statusOptions],
        },
      );
      await openStatusMenu();
      menuItem("Backlog")!.click();
      await flushPromises();
      expect(showError).toHaveBeenCalledWith(
        "Could not change the status of acme/widgets#42",
        expect.stringContaining("Not allowed"),
      );
    });

    describe("status pill and edit form", () => {
      const withBacklog = {
        ...withStatuses,
        statusOptions: [{ id: "S0", name: "Backlog", category: "backlog", closes: false }, ...statusOptions],
      };
      const pillButton = () =>
        document.querySelector<HTMLButtonElement>(
          '.jira-header-search__meta--state button[aria-label="Change status"]',
        );
      const pick = async (ariaLabel: string, optionLabel: string) => {
        document.querySelector<HTMLButtonElement>(`button[aria-label="${ariaLabel}"]`)!.click();
        await flushPromises();
        const option = Array.from(document.querySelectorAll<HTMLElement>(".custom-select__option")).find(
          (item) => item.textContent?.trim() === optionLabel,
        )!;
        option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
        await flushPromises();
      };
      const optionLabels = () =>
        Array.from(document.querySelectorAll(".custom-select__option")).map((item) => item.textContent?.trim());
      const startEdit = async () => {
        issueButton("Edit issue")!.click();
        await flushPromises();
      };
      const editForm = () => document.querySelector<HTMLFormElement>(".jira-header-search__github-edit")!;
      const submitEdit = async () => {
        editForm().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        await flushPromises();
      };
      const retitle = async (title: string) => {
        const input = editForm().querySelector("input")!;
        input.value = title;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await flushPromises();
      };
      const saved = (extra: AnyApi = {}) => ({
        state: "confirmed",
        issue: { ...row, title: "New title", updatedAt: "2026-03-04T09:00:00Z", ...extra },
      });

      it("turns the pill into a picker that marks the current status and skips Duplicate", async () => {
        await openDetail({ setGitHubIssueStatus: vi.fn() }, withStatuses);
        expect(pillButton()?.textContent).toContain("In progress");
        expect(document.querySelector("strong.jira-header-search__state--detail")).toBeNull();
        pillButton()!.click();
        await flushPromises();
        expect(optionLabels()).toEqual(["In progress", "Done"]);
        expect(document.querySelector(".custom-select__option--selected")?.textContent?.trim()).toBe("In progress");
      });

      it("writes an open status at once and asks before a closing one", async () => {
        const setGitHubIssueStatus = vi.fn().mockResolvedValue({
          state: "confirmed",
          issue: { ...row, updatedAt: "2026-03-04T09:00:00Z", status: { name: "Backlog", category: "backlog" } },
        });
        await openDetail({ setGitHubIssueStatus }, withBacklog);
        await pick("Change status", "Backlog");
        expect(setGitHubIssueStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ statusId: "S0" }));
        await pick("Change status", "Done");
        expect(setGitHubIssueStatus).toHaveBeenCalledTimes(1);
        expect(document.querySelector(".jira-header-search__github-card")?.textContent).toContain(
          "This closes the issue",
        );
      });

      it("stays a read-only pill without statuses, without the permission or without the write", async () => {
        await openDetail({ setGitHubIssueStatus: vi.fn() });
        expect(pillButton()).toBeNull();
        expect(document.querySelector("strong.jira-header-search__state--detail")).not.toBeNull();
        mountedWrappers.splice(0).forEach((wrapper) => wrapper.unmount());
        document.body.innerHTML = "";
        await openDetail({ setGitHubIssueStatus: vi.fn() }, { ...withStatuses, viewerCanSetStatus: false });
        expect(pillButton()).toBeNull();
        mountedWrappers.splice(0).forEach((wrapper) => wrapper.unmount());
        document.body.innerHTML = "";
        await openDetail({ setGitHubIssueStatus: undefined }, withStatuses);
        expect(pillButton()).toBeNull();
        expect(document.querySelector("strong.jira-header-search__state--detail")).not.toBeNull();
      });

      it("is not a picker while the edit form is open", async () => {
        await openDetail({ setGitHubIssueStatus: vi.fn() }, withStatuses);
        await startEdit();
        expect(pillButton()).toBeNull();
        expect(document.querySelector("strong.jira-header-search__state--detail")).not.toBeNull();
      });

      it("saves a status-only change from the edit form with the fresh updatedAt and no confirmation", async () => {
        const setGitHubIssueStatus = vi.fn().mockResolvedValue({
          state: "confirmed",
          issue: { ...row, state: "closed", updatedAt: "2026-03-05T09:00:00Z", status: { name: "Done" } },
        });
        const updateGitHubIssue = vi.fn();
        await openDetail({ setGitHubIssueStatus, updateGitHubIssue }, withStatuses);
        await startEdit();
        const submit = editForm().querySelector<HTMLButtonElement>('[type="submit"]')!;
        expect(submit.disabled).toBe(true);
        await pick("Status", "Done");
        expect(submit.disabled).toBe(false);
        await submitEdit();
        expect(updateGitHubIssue).not.toHaveBeenCalled();
        expect(setGitHubIssueStatus).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ statusId: "S2", expectedUpdatedAt: row.updatedAt }),
        );
        expect(document.querySelector(".jira-header-search__github-edit")).toBeNull();
        expect(document.querySelector(".jira-header-search__notice")?.textContent).toContain("Status changed to Done.");
      });

      it("saves the edit first, then the status against the updated issue", async () => {
        const calls: string[] = [];
        const updateGitHubIssue = vi.fn(async () => (calls.push("update"), saved()));
        const setGitHubIssueStatus = vi.fn(async () => {
          calls.push("status");
          return { state: "confirmed", issue: { ...row, updatedAt: "2026-03-05T09:00:00Z", status: { name: "Done" } } };
        });
        await openDetail({ setGitHubIssueStatus, updateGitHubIssue }, withStatuses);
        await startEdit();
        await retitle("New title");
        await pick("Status", "Done");
        await submitEdit();
        expect(calls).toEqual(["update", "status"]);
        expect(setGitHubIssueStatus).toHaveBeenCalledWith(
          expect.objectContaining({ statusId: "S2", expectedUpdatedAt: "2026-03-04T09:00:00Z" }),
        );
      });

      it("does not write the status when the edit fails", async () => {
        const updateGitHubIssue = vi.fn().mockRejectedValue(new Error("GitHub request failed (403): Forbidden"));
        const setGitHubIssueStatus = vi.fn();
        await openDetail({ setGitHubIssueStatus, updateGitHubIssue }, withStatuses);
        await startEdit();
        await retitle("New title");
        await pick("Status", "Done");
        await submitEdit();
        expect(setGitHubIssueStatus).not.toHaveBeenCalled();
        expect(document.querySelector(".jira-header-search__notice--error")?.textContent).toContain("Forbidden");
      });

      it("keeps the saved edit and reports the error when the status write fails", async () => {
        const updateGitHubIssue = vi.fn().mockResolvedValue(saved());
        const setGitHubIssueStatus = vi.fn().mockRejectedValue(new Error("GitHub request failed (403): Denied"));
        const showError = vi.spyOn(useNotificationStore(), "showError");
        await openDetail({ setGitHubIssueStatus, updateGitHubIssue }, withStatuses);
        await startEdit();
        await retitle("New title");
        await pick("Status", "Done");
        await submitEdit();
        expect(showError).toHaveBeenCalledWith(
          "Could not change the status of acme/widgets#42",
          expect.stringContaining("Denied"),
        );
        expect(document.querySelector(".jira-header-search__github-issue h3")?.textContent).toBe("New title");
      });
    });
  });

  it("keeps loaded comments and comment posting when the next comment page fails", async () => {
    const { searchGitHubIssues } = await openDetail({});
    searchGitHubIssues.mockRejectedValueOnce(new Error("GitHub rate limit"));
    issueButton("Load more comments")!.click();
    await flushPromises();

    const issue = document.querySelector(".jira-header-search__github-issue")!;
    expect(issue.textContent).toContain("An earlier comment");
    expect(issue.textContent).toContain("More comments could not be loaded. Select Load more comments to try again.");
    expect(issue.textContent).not.toContain("Comments could not be loaded.");
    expect(issueButton("Load more comments")).toBeDefined();
    expect(issueButton("Add comment")).toBeDefined();
    expect(logRenderer).toHaveBeenCalledWith("warn", "[github-issue] could not load more comments", {
      message: "GitHub rate limit",
    });
  });

  async function submitComment() {
    document
      .querySelector(".jira-header-search__github-issue form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushPromises();
  }

  it.each([false, true])("shows the mobile comment action only if the host supports it (%s)", async (supported) => {
    vi.spyOn(useAppStore(), "isMobileSession").mockReturnValue(true);
    const comment = {
      id: "4",
      author: "octocat",
      body: "Reviewed the report.",
      createdAt: "2026-03-03T10:00:00Z",
      url: `${row.url}#issuecomment-4`,
    };
    const commentGitHubIssue = vi.fn().mockResolvedValue({ state: "posted", comment });
    const { store } = await openDetail({ updateGitHubIssue: undefined, commentGitHubIssue });
    store.payload = {
      ...store.payload,
      meta: { capabilities: supported ? { mobileGitHubIssueComments: true } : {} },
    } as AnyApi;
    await flushPromises();
    expect(issueButton("Edit issue")).toBeUndefined();
    expect(issueButton("Close issue")).toBeUndefined();
    if (supported) {
      await startComment(comment.body);
      await submitComment();
      expect(commentGitHubIssue).toHaveBeenCalledExactlyOnceWith({
        action: "comment",
        connectionId: row.connectionId,
        repository: row.repository,
        number: row.number,
        issueId: row.id,
        expectedUpdatedAt: row.updatedAt,
        expectedCommentCount: detail.discussion.total,
        body: comment.body,
      });
      expect(document.querySelector(".jira-header-search__notice")?.textContent).toContain("Comment posted.");
    } else {
      expect(issueButton("Add comment")).toBeUndefined();
      expect(commentGitHubIssue).not.toHaveBeenCalled();
    }
  });

  it("says the comment was not posted when the request failed before anything was sent", async () => {
    const updateGitHubIssue = vi
      .fn()
      .mockRejectedValue(new Error("GitHub request failed (401): The token could not be authenticated."));
    await openDetail({ updateGitHubIssue });
    await startComment("My comment");
    await submitComment();
    const notice = document.querySelector(".jira-header-search__notice--error")!;
    expect(notice.textContent).toContain("Comment not posted: The token could not be authenticated.");
    expect(notice.textContent).not.toContain("Check the discussion on GitHub");
    expect(logRenderer).toHaveBeenCalledWith(
      "warn",
      "[github-issue] issue write did not succeed",
      expect.objectContaining({ action: "comment", repository: "acme/widgets", number: 42, kind: "failed" }),
    );
  });

  it("only asks the user to check the discussion when the comment may exist, and logs it", async () => {
    const updateGitHubIssue = vi.fn().mockResolvedValue({ state: "uncertain" });
    await openDetail({ updateGitHubIssue });
    await startComment("My comment");
    await submitComment();
    expect(document.querySelector(".jira-header-search__notice--error")?.textContent).toContain(
      "The comment could not be verified. Check the discussion on GitHub before posting it again.",
    );
    expect(logRenderer).toHaveBeenCalledWith(
      "warn",
      "[github-issue] issue write did not succeed",
      expect.objectContaining({ action: "comment", kind: "uncertain" }),
    );
  });

  it("shows a rejected write as a warning notice and logs it without the comment text", async () => {
    const updateGitHubIssue = vi
      .fn()
      .mockResolvedValue({ state: "rejected", issue: row, message: "Comments are locked." });
    await openDetail({ updateGitHubIssue });
    await startComment("Secret draft text");
    await submitComment();
    expect(document.querySelector(".jira-header-search__notice--error")?.textContent).toContain("Comments are locked.");
    const logged = logRenderer.mock.calls.filter(
      ([, message]) => message === "[github-issue] issue write did not succeed",
    );
    expect(logged).toHaveLength(1);
    expect(JSON.stringify(logged[0])).not.toContain("Secret draft text");
  });

  it("ignores list navigation keys while the issue detail is open", async () => {
    const { wrapper, searchGitHubIssues } = await openDetail({});
    const textarea = await startComment("Draft reply");
    const input = wrapper.find("input");
    await input.trigger("keydown", { key: "ArrowDown" });
    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();

    expect(searchGitHubIssues).toHaveBeenCalledTimes(3);
    expect(textarea.isConnected).toBe(true);
    expect(textarea.value).toBe("Draft reply");
  });

  it("holds the view during a comment write and still reports an outcome that arrives after the view moved on", async () => {
    let finish: (_value: unknown) => void = () => undefined;
    const updateGitHubIssue = vi.fn(() => new Promise((resolve) => (finish = resolve)));
    const { wrapper } = await openDetail({ updateGitHubIssue });
    await startComment("My comment");
    document
      .querySelector(".jira-header-search__github-issue form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushPromises();
    expect(updateGitHubIssue).toHaveBeenCalledOnce();

    const input = wrapper.find("input");
    expect(input.attributes("readonly")).toBeDefined();
    expect(issueButton("Back to results")?.disabled).toBe(true);
    await input.trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(document.querySelector(".jira-header-search__github-issue")).not.toBeNull();

    // A search filter still moves the view away; the write's outcome must not vanish with it.
    document.querySelector<HTMLInputElement>(".jira-header-search__sources input[type=checkbox]")!.click();
    await flushPromises();
    expect(document.querySelector(".jira-header-search__github-issue")).toBeNull();
    finish({ state: "rejected", issue: row, message: "Comments are locked." });
    await flushPromises();

    const toast = useNotificationStore().persistentToasts.find(
      (entry) => entry.title === "Could not post the comment on acme/widgets#42",
    );
    expect(toast?.body).toBe("Comments are locked.");
    expect(logRenderer).toHaveBeenCalledWith("warn", "[toast] Could not post the comment on acme/widgets#42", {
      message: "Comments are locked.",
    });
  });

  it("reports a failed write after the tab closed without a new search", async () => {
    let fail: (_cause: unknown) => void = () => undefined;
    const updateGitHubIssue = vi.fn(() => new Promise((_resolve, reject) => (fail = reject)));
    const { wrapper } = await openDetail({ updateGitHubIssue });
    issueButton("Close issue")!.click();
    await flushPromises();
    issueButton("Close issue")!.click();
    await flushPromises();
    expect(updateGitHubIssue).toHaveBeenCalledOnce();

    // Leaving the tab unmounts it without starting anything new.
    wrapper.unmount();
    mountedWrappers.splice(mountedWrappers.indexOf(wrapper), 1);
    await flushPromises();
    expect(document.querySelector(".jira-header-search__github-issue")).toBeNull();
    fail(new Error("GitHub did not answer"));
    await flushPromises();

    const toast = useNotificationStore().persistentToasts.find(
      (entry) => entry.title === "Could not close acme/widgets#42",
    );
    expect(toast?.body).toBe("GitHub did not answer");
  });

  describe("repository combobox", () => {
    const repositories = [
      { id: 1, name: "web", fullName: "acme/web", owner: "acme", remoteUrl: "", defaultBranch: "main" },
      { id: 2, name: "api", fullName: "acme/api", owner: "acme", remoteUrl: "", defaultBranch: "main" },
    ];
    const pick = async (label: string) => {
      const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"] .combobox__label')).find(
        (element) => element.textContent === label,
      );
      expect(option).toBeDefined();
      option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await flushPromises();
    };
    beforeEach(() => {
      resetGitHubRepositoryCacheForTests();
      window.localStorage.clear();
    });

    it("suggests the account's repositories in the pane filter and saves a pick without searching", async () => {
      const githubQuickFixListRepos = vi.fn().mockResolvedValue({ repositories });
      const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: true, partial: false });
      const store = useAppStore();
      store.payload = {
        appState: {
          workspaces: [],
          activeWorkspaceId: "",
          activeProfileId: "default",
          profiles: [{ id: "default", name: "Default" }],
          windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "" }],
        },
        github: { connections: [{ id: "gh-pane", enabled: true, profileId: "default" }] },
      } as AnyApi;
      vi.spyOn(store, "getApi").mockReturnValue({ githubQuickFixListRepos, searchGitHubIssues } as AnyApi);
      const wrapper = mount(JiraHeaderSearch, { props: { githubPane: true }, attachTo: document.body });
      mountedWrappers.push(wrapper);
      await flushPromises();

      const field = document.querySelector<HTMLInputElement>('input[aria-label="GitHub search repository"]')!;
      expect(field.getAttribute("role")).toBe("combobox");
      expect(field.getAttribute("maxlength")).toBe("200");
      expect(field.hasAttribute("modelmodifiers")).toBe(false);
      expect(githubQuickFixListRepos).not.toHaveBeenCalled();
      field.dispatchEvent(new FocusEvent("focus"));
      await flushPromises();
      expect(githubQuickFixListRepos).toHaveBeenCalledExactlyOnceWith({ connectionId: "gh-pane" }, { quiet: true });
      await pick("acme/web");

      expect(field.value).toBe("acme/web");
      // Only the search the tab opened with; picking a repository does not search again.
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
      const saved = () =>
        JSON.parse(window.localStorage.getItem("strideterm.github-issue-filters.default:gh-pane") || "{}");
      expect(saved().repository).toBe("acme/web");

      // A repository the list does not show is typed; leaving the field saves it, like the old change event.
      field.focus();
      field.value = " acme/typed ";
      field.dispatchEvent(new Event("input", { bubbles: true }));
      await flushPromises();
      field.blur();
      field.dispatchEvent(new FocusEvent("blur"));
      await flushPromises();
      expect(saved().repository).toBe("acme/typed");
      // Only the search the tab opened with; picking a repository does not search again.
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
    });

    it("creates an issue in a repository picked from the list", async () => {
      const createGitHubIssue = vi.fn().mockResolvedValue({
        state: "created",
        issue: {
          provider: "github",
          connectionId: "gh-new",
          repository: "acme/api",
          id: "1",
          number: 1,
          title: "Crash",
          state: "open",
          url: "https://github.com/acme/api/issues/1",
        },
      });
      const githubQuickFixListRepos = vi.fn().mockResolvedValue({ repositories });
      const { store, wrapper } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([]),
        createGitHubIssue,
        githubQuickFixListRepos,
      });
      store.payload = {
        ...store.payload,
        github: { connections: [{ id: "gh-new", enabled: true, profileId: "default" }] },
      } as AnyApi;
      await flushPromises();
      await wrapper.find("input").trigger("focus");
      Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "New issue")
        ?.click();
      await flushPromises();
      const form = document.querySelector<HTMLFormElement>(".jira-header-search__github-issue form")!;
      const [repo, title] = Array.from(form.querySelectorAll("input"));
      expect(repo.getAttribute("role")).toBe("combobox");
      expect(repo.required).toBe(true);
      repo.dispatchEvent(new FocusEvent("focus"));
      await flushPromises();
      expect(githubQuickFixListRepos).toHaveBeenCalledWith({ connectionId: "gh-new" }, { quiet: true });
      await pick("acme/api");
      title.value = "Crash";
      title.dispatchEvent(new Event("input", { bubbles: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await flushPromises();
      expect(createGitHubIssue).toHaveBeenCalledWith({
        connectionId: "gh-new",
        repository: "acme/api",
        title: "Crash",
        body: "",
      });
    });
  });

  describe("issue attachments", () => {
    const repositories = [
      { id: 2, name: "api", fullName: "acme/api", owner: "acme", remoteUrl: "", defaultBranch: "main" },
    ];
    const pick = async (label: string) => {
      const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"] .combobox__label')).find(
        (element) => element.textContent === label,
      );
      expect(option).toBeDefined();
      option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await flushPromises();
    };
    it("creates the issue first, keeps its link when gh is unusable, and uploads nothing", async () => {
      const order: string[] = [];
      const createGitHubIssue = vi.fn().mockImplementation(async () => {
        order.push("create");
        return {
          state: "created",
          issue: {
            provider: "github",
            connectionId: "gh-new",
            repository: "acme/api",
            id: "1",
            number: 5,
            title: "Crash",
            state: "open",
            url: "https://github.com/acme/api/issues/5",
          },
        };
      });
      // The card probes as soon as the form opens and gh is fine then; it is gone by the time the issue exists.
      let probes = 0;
      const getGitHubCliStatus = vi.fn().mockImplementation(async () => {
        order.push("status");
        probes += 1;
        return probes === 1
          ? {
              ok: true,
              reason: "ok",
              platform: "linux",
              host: "github.com",
              minVersion: "2.99.0",
              version: "2.103.3",
              ghLogin: "me",
            }
          : { ok: false, reason: "missing", platform: "linux", host: "github.com", minVersion: "2.99.0" };
      });
      const addGitHubIssueAttachments = vi.fn();
      const { store, wrapper } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([]),
        createGitHubIssue,
        getGitHubCliStatus,
        addGitHubIssueAttachments,
        githubQuickFixListRepos: vi.fn().mockResolvedValue({ repositories }),
      });
      store.payload = {
        ...store.payload,
        github: { connections: [{ id: "gh-new", enabled: true, profileId: "default" }] },
      } as AnyApi;
      await flushPromises();
      await wrapper.find("input").trigger("focus");
      Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "New issue")
        ?.click();
      await flushPromises();
      // Opening the form probes gh at once, through the backend's cached answer.
      expect(getGitHubCliStatus).toHaveBeenCalledTimes(1);
      const form = document.querySelector<HTMLFormElement>(".jira-header-search__github-issue form")!;
      const [repo, title] = Array.from(form.querySelectorAll("input"));
      repo.dispatchEvent(new FocusEvent("focus"));
      await flushPromises();
      await pick("acme/api");
      title.value = "Crash";
      title.dispatchEvent(new Event("input", { bubbles: true }));
      const chooser = form.querySelector<HTMLInputElement>('input[type="file"]');
      // The card is collapsed until opened, so add the file through the open card.
      Array.from(form.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "Add files")
        ?.click();
      await flushPromises();
      const input = form.querySelector<HTMLInputElement>('input[type="file"]') ?? chooser!;
      const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])], "a.png", {
        type: "image/png",
      });
      Object.defineProperty(input, "files", { value: [png], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await flushPromises();
      // gh goes away before the issue is created; the user checks again.
      Array.from(form.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "Check again")
        ?.click();
      await flushPromises();
      order.length = 0;
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await flushPromises();
      expect(order[0]).toBe("create");
      expect(addGitHubIssueAttachments).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain("acme/api#5");
      expect(document.body.textContent).toContain("without its attachments");
    });

    it("asks before putting a text file gh can not attach into the new issue's description", async () => {
      const createGitHubIssue = vi.fn();
      const { store, wrapper } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([]),
        createGitHubIssue,
        getGitHubCliStatus: vi.fn().mockResolvedValue({
          ok: true,
          reason: "ok",
          platform: "darwin",
          host: "github.com",
          minVersion: "2.99.0",
          version: "2.103.3",
          ghLogin: "me",
        }),
        addGitHubIssueAttachments: vi.fn(),
        githubQuickFixListRepos: vi.fn().mockResolvedValue({ repositories }),
      });
      const openDialog = vi.spyOn(store, "openDialog").mockImplementation(() => undefined);
      vi.spyOn(store, "closeDialog").mockImplementation(() => undefined);
      store.payload = {
        ...store.payload,
        github: { connections: [{ id: "gh-new", enabled: true, profileId: "default" }] },
      } as AnyApi;
      await flushPromises();
      await wrapper.find("input").trigger("focus");
      Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "New issue")
        ?.click();
      await flushPromises();
      const form = document.querySelector<HTMLFormElement>(".jira-header-search__github-issue form")!;
      const description = form.querySelector<HTMLTextAreaElement>("textarea")!;
      description.value = "Steps below.";
      description.dispatchEvent(new Event("input", { bubbles: true }));
      Array.from(form.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "Add files")
        ?.click();
      await flushPromises();
      const input = form.querySelector<HTMLInputElement>('input[type="file"]')!;
      const file = new File(["# Mac setup\n\nbrew install gh\n"], "MHUB-MAC-SETUP.md");
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await flushPromises();

      expect(openDialog).toHaveBeenCalledOnce();
      const [name, props] = openDialog.mock.calls[0] as [string, AnyApi];
      expect(name).toBe("ConfirmDialog");
      expect(props.message).toContain("MHUB-MAC-SETUP.md can't be attached");
      expect(props.confirmLabel).toBe("Insert into description");
      expect(form.textContent).not.toContain("MHUB-MAC-SETUP.md");
      // Pressing the dialog's button lands outside the panel; the open dialog keeps the form from closing.
      (store as AnyApi).overlay = "ConfirmDialog";
      await flushPromises();
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await flushPromises();
      expect(document.querySelector(".jira-header-search__github-issue form")).toBe(form);
      (store as AnyApi).overlay = null;
      props.onConfirm();
      await flushPromises();
      expect(description.value).toBe(
        "Steps below.\n\n<details>\n<summary>MHUB-MAC-SETUP.md</summary>\n\n```markdown\n# Mac setup\n\nbrew install gh\n```\n\n</details>",
      );
      expect(createGitHubIssue).not.toHaveBeenCalled();
    });
    it("tells the user when the form closed before a confirmed text file could be inserted", async () => {
      const createGitHubIssue = vi.fn();
      const { store, wrapper } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([]),
        createGitHubIssue,
        getGitHubCliStatus: vi.fn().mockResolvedValue({
          ok: true,
          reason: "ok",
          platform: "darwin",
          host: "github.com",
          minVersion: "2.99.0",
          version: "2.103.3",
          ghLogin: "me",
        }),
        addGitHubIssueAttachments: vi.fn(),
        githubQuickFixListRepos: vi.fn().mockResolvedValue({ repositories }),
      });
      const openDialog = vi.spyOn(store, "openDialog").mockImplementation(() => undefined);
      vi.spyOn(store, "closeDialog").mockImplementation(() => undefined);
      store.payload = {
        ...store.payload,
        github: { connections: [{ id: "gh-new", enabled: true, profileId: "default" }] },
      } as AnyApi;
      await flushPromises();
      await wrapper.find("input").trigger("focus");
      Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "New issue")
        ?.click();
      await flushPromises();
      const form = document.querySelector<HTMLFormElement>(".jira-header-search__github-issue form")!;
      const description = form.querySelector<HTMLTextAreaElement>("textarea")!;
      description.value = "Steps below.";
      description.dispatchEvent(new Event("input", { bubbles: true }));
      Array.from(form.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "Add files")
        ?.click();
      await flushPromises();
      const input = form.querySelector<HTMLInputElement>('input[type="file"]')!;
      const file = new File(["# Mac setup\n\nbrew install gh\n"], "MHUB-MAC-SETUP.md");
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await flushPromises();

      const showError = vi.spyOn(useNotificationStore(), "showError").mockImplementation(() => undefined as never);
      const [, props] = openDialog.mock.calls[0] as [string, AnyApi];
      Array.from(form.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "Cancel")
        ?.click();
      await flushPromises();
      props.onConfirm();
      await flushPromises();
      expect(showError).toHaveBeenCalledWith("MHUB-MAC-SETUP.md not added", expect.any(Error));
    });
  });

  describe("Issues tab", () => {
    const githubIssue = (number: number) => ({
      provider: "github",
      connectionId: "gh-pane",
      repository: "acme/web",
      id: String(number),
      number,
      title: `Issue ${number}`,
      state: "open",
      url: `https://github.com/acme/web/issues/${number}`,
      updatedAt: "2026-03-01T00:00:00Z",
    });
    const mountPane = (searchGitHubIssues: ReturnType<typeof vi.fn>, extraApi: AnyApi = {}) => {
      const store = useAppStore();
      store.payload = {
        appState: {
          workspaces: [],
          activeWorkspaceId: "",
          activeProfileId: "default",
          profiles: [{ id: "default", name: "Default" }],
          windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "" }],
        },
        github: { connections: [{ id: "gh-pane", enabled: true, profileId: "default" }] },
      } as AnyApi;
      vi.spyOn(store, "getApi").mockReturnValue({ searchGitHubIssues, ...extraApi } as AnyApi);
      const wrapper = mount(JiraHeaderSearch, { props: { githubPane: true }, attachTo: document.body });
      mountedWrappers.push(wrapper);
      return wrapper;
    };
    const refreshButton = () => document.querySelector<HTMLButtonElement>('button[aria-label="Refresh issues"]')!;

    beforeEach(() => {
      window.localStorage.clear();
      vi.useFakeTimers({ toFake: ["Date"] });
    });
    afterEach(() => vi.useRealTimers());

    it("searches by itself on entering the tab, with open issues when nothing else narrows the search", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({
        issues: [githubIssue(1), githubIssue(2)],
        exact: false,
        partial: false,
        totalCount: 2,
      });
      mountPane(searchGitHubIssues);
      await flushPromises();

      expect(searchGitHubIssues).toHaveBeenCalledExactlyOnceWith(
        { connectionId: "gh-pane", pageSize: 50, cacheOnly: true, query: "", state: "open" },
        expect.any(AbortSignal),
      );
      expect(document.body.textContent).toContain("Issue 1");
      expect(document.body.textContent).toContain("Issue 2");
      expect(document.body.textContent).toContain("Updated just now");
      expect(document.querySelector<HTMLElement>(".jira-header-search__result-meta span:last-child")?.title).not.toBe(
        "",
      );
    });

    it("waits until typing stops and keeps the current list until the new results arrive", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce({ issues: [githubIssue(1)], exact: false, partial: false })
        .mockResolvedValueOnce({ issues: [githubIssue(2)], exact: false, partial: false });
      const wrapper = mountPane(searchGitHubIssues);
      await flushPromises();
      const input = wrapper.find("input");
      for (const value of ["te", "tes", "test"]) {
        await input.setValue(value);
        vi.advanceTimersByTime(300);
        await flushPromises();
        expect(document.body.textContent).toContain("Issue 1");
      }
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(800);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
      expect(searchGitHubIssues.mock.calls[1]![0]).toMatchObject({ query: "test" });
      expect(document.body.textContent).toContain("Issue 2");
      expect(document.body.textContent).not.toContain("Issue 1");
      // Text too short to search does not leave the old results looking like its own.
      await input.setValue("x");
      await flushPromises();
      expect(document.body.textContent).not.toContain("Issue 2");
    });

    it("keeps label, milestone and the other text filters folded until one of them is set", async () => {
      // The Issues tab keeps the field filters; quick search leaves them out (see the header test).
      const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false });
      mountPane(searchGitHubIssues);
      await flushPromises();
      const more = document.querySelector<HTMLDetailsElement>(".jira-header-search__more-filters")!;
      expect(more.open).toBe(false);
      expect(more.querySelector("summary")?.textContent?.trim()).toBe("More filters");
      const label = more.querySelector<HTMLInputElement>("input[type=text]")!;
      label.value = "bug";
      label.dispatchEvent(new Event("input"));
      label.dispatchEvent(new Event("blur"));
      await flushPromises();
      expect(more.open).toBe(true);
      expect(more.querySelector("summary")?.textContent).toContain("(1 set)");
    });

    const pickSelectOption = async (ariaLabel: string, optionLabel: string) => {
      document.querySelector<HTMLButtonElement>(`button[aria-label="${ariaLabel}"]`)!.click();
      await flushPromises();
      const option = Array.from(document.querySelectorAll<HTMLElement>(".custom-select__option")).find(
        (item) => item.textContent?.trim() === optionLabel,
      )!;
      option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      await flushPromises();
    };

    it("offers the repository's statuses under the states and sends the chosen one in place of the state", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false });
      const githubIssueFilterOptions = vi.fn().mockResolvedValue({
        labels: [],
        milestones: [],
        users: [],
        statuses: [
          { id: "S1", name: "In progress", category: "started", closes: false },
          { id: "S2", name: "Done", category: "completed", closes: true },
        ],
      });
      mountPane(searchGitHubIssues, { githubIssueFilterOptions });
      await flushPromises();
      // The statuses load when the state filter is first used, not before.
      expect(githubIssueFilterOptions).not.toHaveBeenCalled();
      const stateButton = document.querySelector<HTMLButtonElement>(
        'button[aria-label="GitHub text search issue state"]',
      )!;
      stateButton.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      stateButton.click();
      await flushPromises();
      expect(
        Array.from(document.querySelectorAll(".custom-select__option")).map((item) => item.textContent?.trim()),
      ).toEqual(["All states", "Open", "Closed", "Status", "In progress", "Done"]);
      document.querySelector<HTMLElement>('[aria-label="GitHub text search issue state"]')!.click();
      await flushPromises();

      await pickSelectOption("GitHub text search issue state", "In progress");
      refreshButton().click();
      await flushPromises();
      // The status implies the state: Open is reset to All states and the request has no state.
      expect(searchGitHubIssues).toHaveBeenLastCalledWith(
        { connectionId: "gh-pane", pageSize: 50, forceRefresh: true, query: "", status: "In progress" },
        expect.any(AbortSignal),
      );
      const saved = JSON.parse(window.localStorage.getItem("strideterm.github-issue-filters.default:gh-pane")!);
      expect(saved).toMatchObject({ state: "all", status: "In progress" });
      expect(saved.history[0]).toMatchObject({ status: "In progress" });
      expect(document.body.textContent).toContain("Clear filters");

      document.querySelector<HTMLButtonElement>('button[aria-label="Recent GitHub issue filters"]')!.click();
      await flushPromises();
      expect(
        Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).map((item) => item.textContent?.trim()),
      ).toContain("Status · In progress");
      document.querySelector<HTMLElement>("body")!.click();

      await pickSelectOption("GitHub text search issue state", "Closed");
      refreshButton().click();
      await flushPromises();
      const last = searchGitHubIssues.mock.calls.at(-1)![0];
      expect(last).toMatchObject({ state: "closed" });
      expect(last).not.toHaveProperty("status");
    });

    it("falls back to the statuses seen in the results when the repository's could not be read", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({
        issues: [{ ...githubIssue(1), status: { name: "In review", category: "started" } }, githubIssue(2)],
        exact: false,
        partial: false,
      });
      mountPane(searchGitHubIssues, { githubIssueFilterOptions: vi.fn().mockRejectedValue(new Error("nope")) });
      await flushPromises();
      document.querySelector<HTMLButtonElement>('button[aria-label="GitHub text search issue state"]')!.click();
      await flushPromises();
      expect(
        Array.from(document.querySelectorAll(".custom-select__option")).map((item) => item.textContent?.trim()),
      ).toEqual(["All states", "Open", "Closed", "Status", "In review"]);
    });

    it("sends the Updated filter only when it is set and remembers it in the recent filters", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false });
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(searchGitHubIssues.mock.calls[0]![0]).not.toHaveProperty("updatedWithin");

      await pickSelectOption("GitHub issue last updated", "Last 7 days");
      refreshButton().click();
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenLastCalledWith(
        {
          connectionId: "gh-pane",
          pageSize: 50,
          forceRefresh: true,
          query: "",
          state: "open",
          updatedWithin: "week",
        },
        expect.any(AbortSignal),
      );
      expect(JSON.parse(window.localStorage.getItem("strideterm.github-issue-filters.default:gh-pane")!)).toMatchObject(
        {
          updatedWithin: "week",
        },
      );
      expect(document.body.textContent).toContain("Clear filters");

      await pickSelectOption("GitHub issue last updated", "Any time");
      refreshButton().click();
      await flushPromises();
      expect(searchGitHubIssues.mock.calls.at(-1)![0]).not.toHaveProperty("updatedWithin");
    });

    it("suggests labels, milestones and people in More filters and still takes free text", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({
        issues: [{ ...githubIssue(1), author: "carol", assignees: ["alice"] }],
        exact: false,
        partial: false,
      });
      const githubIssueFilterOptions = vi.fn().mockResolvedValue({
        labels: ["bug", "help wanted"],
        milestones: ["v2"],
        users: ["alice", "bob"],
      });
      mountPane(searchGitHubIssues, { githubIssueFilterOptions });
      await flushPromises();
      // Suggestions load when the fields are opened, not before.
      expect(githubIssueFilterOptions).not.toHaveBeenCalled();
      const more = document.querySelector<HTMLDetailsElement>(".jira-header-search__more-filters")!;
      more.open = true;
      more.dispatchEvent(new Event("toggle"));
      await flushPromises();
      expect(githubIssueFilterOptions).toHaveBeenCalledExactlyOnceWith({ connectionId: "gh-pane" });

      const fields = Array.from(more.querySelectorAll<HTMLInputElement>("input[role=combobox]"));
      const optionsOf = async (input: HTMLInputElement) => {
        input.dispatchEvent(new Event("focus"));
        await flushPromises();
        const labels = Array.from(document.querySelectorAll(".combobox__option")).map((item) =>
          item.textContent?.trim(),
        );
        return labels;
      };
      // Author, assignee and commenter merge the repository's users with the people seen in the results.
      expect(await optionsOf(fields[2]!)).toEqual(["alice", "bob", "carol"]);
      fields[2]!.dispatchEvent(new Event("blur"));
      await flushPromises();

      expect(await optionsOf(fields[0]!)).toEqual(["bug", "help wanted"]);
      document
        .querySelectorAll<HTMLElement>(".combobox__option")[1]!
        .dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      await flushPromises();
      expect(fields[0]!.value).toBe("help wanted");
      expect(more.querySelector("summary")?.textContent).toContain("(1 set)");

      fields[3]!.value = "someone-else";
      fields[3]!.dispatchEvent(new Event("input"));
      fields[3]!.dispatchEvent(new Event("blur"));
      await flushPromises();
      refreshButton().click();
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenLastCalledWith(
        {
          connectionId: "gh-pane",
          pageSize: 50,
          forceRefresh: true,
          query: "",
          state: "open",
          label: "help wanted",
          assignee: "someone-else",
        },
        expect.any(AbortSignal),
      );
    });

    it("leaves the More filters as free text when the suggestions cannot be loaded", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false });
      const githubIssueFilterOptions = vi.fn().mockRejectedValue(new Error("offline"));
      mountPane(searchGitHubIssues, { githubIssueFilterOptions });
      await flushPromises();
      const more = document.querySelector<HTMLDetailsElement>(".jira-header-search__more-filters")!;
      more.open = true;
      more.dispatchEvent(new Event("toggle"));
      await flushPromises();
      const label = more.querySelector<HTMLInputElement>("input[role=combobox]")!;
      label.dispatchEvent(new Event("focus"));
      await flushPromises();
      expect(document.querySelectorAll(".combobox__option")).toHaveLength(0);
      label.value = "my label";
      label.dispatchEvent(new Event("input"));
      label.dispatchEvent(new Event("blur"));
      await flushPromises();
      expect(more.querySelector("summary")?.textContent).toContain("(1 set)");
    });

    it("suggests the labels seen in the results when no repository list could be read", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({
        issues: [
          { ...githubIssue(1), labels: ["Bug", "ui"] },
          { ...githubIssue(2), labels: ["bug", "area: core", 'has "quote"'] },
        ],
        exact: false,
        partial: false,
      });
      const githubIssueFilterOptions = vi.fn().mockResolvedValue({ labels: [], milestones: [], users: [] });
      mountPane(searchGitHubIssues, { githubIssueFilterOptions });
      await flushPromises();
      const more = document.querySelector<HTMLDetailsElement>(".jira-header-search__more-filters")!;
      more.open = true;
      more.dispatchEvent(new Event("toggle"));
      await flushPromises();
      const label = more.querySelector<HTMLInputElement>("input[role=combobox]")!;
      label.dispatchEvent(new Event("focus"));
      await flushPromises();
      expect(
        Array.from(document.querySelectorAll(".combobox__option")).map((item) => item.textContent?.trim()),
      ).toEqual(["area: core", "Bug", "ui"]);
    });

    it("does not reset or search again when a state update briefly carries no GitHub connections", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [githubIssue(1)], exact: false, partial: false });
      mountPane(searchGitHubIssues);
      await flushPromises();
      const store = useAppStore();
      const full = store.payload;
      store.payload = { ...full, github: undefined } as AnyApi;
      await flushPromises();
      store.payload = full;
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).toContain("Issue 1");
    });

    const stored = (issue: unknown, ageMs: number, stale: boolean) => ({
      issues: [issue],
      exact: false,
      partial: false,
      cache: { source: "cache", fetchedAt: Date.now() - ageMs, stale },
    });

    it("shows the host's stored result at once, then replaces it in place when it was stale", async () => {
      let finish!: (value: unknown) => void;
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce(stored(githubIssue(1), 5 * 60_000, true))
        .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(searchGitHubIssues.mock.calls[0]![0]).toMatchObject({ cacheOnly: true });
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
      // The refresh is a plain read: the host answers from its cache only while the result is fresh.
      expect(searchGitHubIssues.mock.calls[1]![0]).not.toHaveProperty("cacheOnly");
      expect(searchGitHubIssues.mock.calls[1]![0]).not.toHaveProperty("forceRefresh");
      expect(document.body.textContent).toContain("Issue 1");
      expect(document.body.textContent).toContain("Updated 5m ago");
      expect(refreshButton().disabled).toBe(true);

      finish({
        issues: [githubIssue(2)],
        exact: false,
        partial: false,
        cache: { source: "network", fetchedAt: Date.now(), stale: false },
      });
      await flushPromises();
      expect(document.body.textContent).toContain("Issue 2");
      expect(document.body.textContent).not.toContain("Issue 1");
      expect(document.body.textContent).toContain("Updated just now");
      expect(refreshButton().disabled).toBe(false);
    });

    it("does not search again when the stored result is fresh, and keeps its age", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue(stored(githubIssue(1), 90_000, false));
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).toContain("Issue 1");
      expect(document.body.textContent).toContain("Updated 1m ago");
    });

    it("reads normally when the host has nothing stored", async () => {
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce({ issues: [], exact: false, partial: false, cacheMiss: true })
        .mockResolvedValueOnce({
          issues: [githubIssue(1)],
          exact: false,
          partial: false,
          cache: { source: "network", fetchedAt: Date.now(), stale: false },
        });
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
      expect(searchGitHubIssues.mock.calls[1]![0]).not.toHaveProperty("cacheOnly");
      expect(document.body.textContent).toContain("Issue 1");
      expect(document.body.textContent).not.toContain("No issues");
    });

    it("keeps the stored list on screen and says why when its refresh fails", async () => {
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce(stored(githubIssue(1), 5 * 60_000, true))
        .mockRejectedValueOnce(new Error("GitHub did not answer"));
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(document.body.textContent).toContain("Issue 1");
      const toast = useNotificationStore().persistentToasts.find((entry) => entry.title === "GitHub search failed");
      expect(toast?.body).toBe("GitHub did not answer");
    });

    it("does not offer the stored result's next page when its refresh failed", async () => {
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce({ ...stored(githubIssue(1), 5 * 60_000, true), nextPage: 2 })
        .mockRejectedValueOnce(new Error("GitHub did not answer"));
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(document.body.textContent).toContain("Issue 1");
      expect(document.body.textContent).not.toContain("Retry loading issues");
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
    });

    it("a row's Start development leaves the running refresh alone", async () => {
      let finish!: (value: unknown) => void;
      let signal: AbortSignal | undefined;
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce(stored(githubIssue(1), 5 * 60_000, true))
        .mockImplementationOnce((_request: unknown, abort?: AbortSignal) => {
          signal = abort;
          return new Promise((resolve) => (finish = resolve));
        });
      mountPane(searchGitHubIssues, { githubQuickFixCreate: vi.fn() });
      await flushPromises();
      const open = vi.spyOn(useAppStore(), "openGitHubIssueDevelopment").mockImplementation(() => {});
      Array.from(document.querySelectorAll<HTMLButtonElement>(".jira-issue-row button"))
        .find((button) => button.textContent?.trim() === "Start development")!
        .click();
      await flushPromises();
      expect(open).toHaveBeenCalledOnce();
      expect(signal?.aborted).toBe(false);
      finish({
        issues: [githubIssue(2)],
        exact: false,
        partial: false,
        cache: { source: "network", fetchedAt: Date.now(), stale: false },
      });
      await flushPromises();
      expect(document.body.textContent).toContain("Issue 2");
    });

    it("Refresh asks the host to skip its stored result, and a host without the cache still works", async () => {
      // Answers carry no `cache` field, as an older host sends them.
      const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [githubIssue(1)], exact: false, partial: false });
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(document.body.textContent).toContain("Issue 1");
      expect(document.body.textContent).toContain("Updated just now");
      refreshButton().click();
      await flushPromises();
      expect(searchGitHubIssues.mock.lastCall![0]).toMatchObject({ forceRefresh: true });
    });

    it("refreshes with the Refresh button and disables it while loading", async () => {
      let finish!: (value: unknown) => void;
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce({ issues: [githubIssue(1)], exact: false, partial: false })
        .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(refreshButton().disabled).toBe(false);

      refreshButton().click();
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
      expect(searchGitHubIssues).toHaveBeenLastCalledWith(
        { connectionId: "gh-pane", pageSize: 50, forceRefresh: true, query: "", state: "open" },
        expect.any(AbortSignal),
      );
      expect(refreshButton().disabled).toBe(true);
      expect(document.body.textContent).toContain("Searching GitHub");

      finish({ issues: [githubIssue(3)], exact: false, partial: false });
      await flushPromises();
      expect(refreshButton().disabled).toBe(false);
      expect(document.body.textContent).toContain("Issue 3");
      expect(document.body.textContent).not.toContain("Issue 1");
    });

    it("exposes refresh for the inbox Refresh button", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false });
      const wrapper = mountPane(searchGitHubIssues);
      await flushPromises();
      await (wrapper.vm as unknown as { refresh: () => Promise<void> }).refresh();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
    });

    it("says so when nothing matches", async () => {
      mountPane(vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false }));
      await flushPromises();
      expect(document.body.textContent).toContain("No issues match these filters");
    });

    it("shows a toast, keeps the error on the page and allows another try when a refresh fails", async () => {
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce({ issues: [githubIssue(1)], exact: false, partial: false })
        .mockRejectedValueOnce(new Error("GitHub did not answer"))
        .mockResolvedValueOnce({ issues: [githubIssue(2)], exact: false, partial: false });
      mountPane(searchGitHubIssues);
      await flushPromises();

      refreshButton().click();
      await flushPromises();
      const toast = useNotificationStore().persistentToasts.find((entry) => entry.title === "GitHub search failed");
      expect(toast?.body).toBe("GitHub did not answer");
      expect(document.querySelector('[role="alert"]')?.textContent).toContain("GitHub did not answer");
      expect(document.body.textContent).not.toContain("Updated");
      expect(refreshButton().disabled).toBe(false);

      refreshButton().click();
      await flushPromises();
      expect(document.body.textContent).toContain("Issue 2");
    });

    it("shows no refresh button and the connection hint before a connection exists", async () => {
      const store = useAppStore();
      store.payload = {
        appState: {
          workspaces: [],
          activeWorkspaceId: "",
          activeProfileId: "default",
          profiles: [{ id: "default", name: "Default" }],
          windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "" }],
        },
      } as AnyApi;
      const searchGitHubIssues = vi.fn();
      vi.spyOn(store, "getApi").mockReturnValue({ searchGitHubIssues } as AnyApi);
      const wrapper = mount(JiraHeaderSearch, { props: { githubPane: true }, attachTo: document.body });
      mountedWrappers.push(wrapper);
      await flushPromises();
      expect(document.body.textContent).toContain("Enable a GitHub connection to search issues.");
      expect(refreshButton()).toBeNull();
      expect(searchGitHubIssues).not.toHaveBeenCalled();
    });

    // Last on purpose: a host that rejects the cache controls is remembered for the rest of the session.
    it("retries without the cache controls on a host whose strict schema rejects them", async () => {
      const searchGitHubIssues = vi
        .fn()
        .mockRejectedValueOnce(new Error('Unrecognized key: "cacheOnly"'))
        .mockResolvedValue({ issues: [githubIssue(1)], exact: false, partial: false });
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(searchGitHubIssues.mock.calls[0]![0]).toMatchObject({ cacheOnly: true });
      expect(searchGitHubIssues.mock.calls[1]![0]).not.toHaveProperty("cacheOnly");
      expect(document.body.textContent).toContain("Issue 1");
      expect(useNotificationStore().persistentToasts).toHaveLength(0);

      refreshButton().click();
      await flushPromises();
      expect(searchGitHubIssues.mock.lastCall![0]).not.toHaveProperty("forceRefresh");
    });
  });
});
