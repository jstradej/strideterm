import { beforeEach, describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import QuickFixWizardDialog from "./QuickFixWizardDialog.vue";
import { apiKey } from "../../types/keys.js";

beforeEach(() => {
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
