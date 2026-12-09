/**
 * useJiraBranchStart: the GitLab path of "Start development". Provider-specific calls (project-less repository list,
 * numeric project ids, the start payload) live here, so they are driven directly with a minimal pane context.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref } from "vue";
import { useJiraBranchStart } from "./useJiraBranchStart.js";
import type { JiraPaneContext } from "./jira-pane-context.js";

const gitlabQuickFixListRepos = vi.fn();
const gitlabQuickFixListBranches = vi.fn();
const githubQuickFixListRepos = vi.fn();
const azureQuickFixListProjects = vi.fn();
const startJiraDevelopment = vi.fn();
const openGitLabConnectionDialog = vi.fn();

function setup(connections: { azure?: unknown[]; github?: unknown[]; gitlab?: unknown[] }) {
  const selected = ref({
    ref: { connectionId: "jira-1", issueId: "10", issueKey: "ENG-7" },
    summary: "Fix login",
    projectKey: "ENG",
  });
  const busy = new Set<string>();
  const ctx = {
    beginBusy: (key: string) => {
      busy.add(key);
      return () => busy.delete(key);
    },
    isBusy: (...keys: string[]) => keys.some((key) => busy.has(key)),
    reportFailure: (_context: string, cause: unknown, target?: { value: string }) => {
      const text = (cause as Error).message;
      if (target) target.value = text;
      return text;
    },
    savedRepoBinding: ref(null),
    selected,
    branchDialogOpen: ref(false),
    dynamicApi: {
      gitlabQuickFixListRepos,
      gitlabQuickFixListBranches,
      githubQuickFixListRepos,
      azureQuickFixListProjects,
      startJiraDevelopment,
      onOperationFinished: undefined,
    },
    store: {
      myActiveProfileId: "default",
      payload: {
        appState: {
          settings: {
            integrations: Object.fromEntries(
              Object.entries(connections).map(([key, list]) => [
                key === "azure" ? "azureDevops" : key,
                { connections: list },
              ]),
            ),
          },
        },
      },
      openGitLabConnectionDialog,
      openGitHubConnectionDialog: vi.fn(),
      openAzureConnectionDialog: vi.fn(),
    },
  } as unknown as JiraPaneContext;
  const scope = effectScope();
  const api = scope.run(() => useJiraBranchStart(ctx))!;
  return { api, ctx, scope };
}

beforeEach(() => {
  for (const fn of [
    gitlabQuickFixListRepos,
    gitlabQuickFixListBranches,
    githubQuickFixListRepos,
    azureQuickFixListProjects,
    startJiraDevelopment,
    openGitLabConnectionDialog,
  ])
    fn.mockReset();
  window.localStorage.clear();
});

describe("useJiraBranchStart — GitLab", () => {
  const GITLAB = [{ id: "gl-1", label: "Work GitLab", enabled: true, profileId: "default" }];

  it("offers GitLab connections labelled from the registry, with no project step", async () => {
    gitlabQuickFixListRepos.mockResolvedValue({
      repositories: [
        { id: 7, name: "web", fullName: "grp/sub/web", remoteUrl: "https://gl.example/grp/sub/web.git" },
        { id: 8, name: "api", fullName: "grp/api" },
      ],
    });
    const { api, scope } = setup({ gitlab: GITLAB });
    expect(api.hasBranchConnections.value).toBe(true);
    expect(api.branchConnectionOptions.value).toEqual([{ value: "gitlab:gl-1", label: "GitLab · Work GitLab" }]);
    api.branchConnectionKey.value = "gitlab:gl-1";
    await api.onBranchConnectionChange();

    expect(api.branchProvider.value).toBe("gitlab");
    expect(gitlabQuickFixListRepos).toHaveBeenCalledWith({ connectionId: "gl-1" });
    expect(githubQuickFixListRepos).not.toHaveBeenCalled();
    expect(azureQuickFixListProjects).not.toHaveBeenCalled();
    // numeric ids become string option values
    expect(api.branchRepoOptions.value).toEqual([
      { value: "7", label: "grp/sub/web" },
      { value: "8", label: "grp/api" },
    ]);
    scope.stop();
  });

  it("says the project list is incomplete and searches the server, keeping the chosen project", async () => {
    vi.useFakeTimers();
    try {
      gitlabQuickFixListRepos.mockResolvedValueOnce({
        repositories: [{ id: 7, name: "web", fullName: "grp/web" }],
        partial: true,
      });
      gitlabQuickFixListBranches.mockResolvedValue({ branches: ["main"] });
      const { api, scope } = setup({ gitlab: GITLAB });
      api.branchConnectionKey.value = "gitlab:gl-1";
      await api.onBranchConnectionChange();
      expect(api.branchReposPartial.value).toBe(true);
      api.branchRepoId.value = "7";
      await api.selectBranchRepo();

      gitlabQuickFixListRepos.mockResolvedValueOnce({
        repositories: [{ id: 9, name: "ledger", fullName: "grp/ledger" }],
      });
      api.branchRepoSearch.value = "ledger";
      api.searchBranchRepos();
      await vi.advanceTimersByTimeAsync(350);
      expect(gitlabQuickFixListRepos).toHaveBeenLastCalledWith({ connectionId: "gl-1", search: "ledger" });
      expect(api.branchReposPartial.value).toBe(false);
      // The project already chosen stays selectable next to the matches.
      expect(api.branchRepoOptions.value.map((option) => option.value)).toEqual(["7", "9"]);
      scope.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("loads branches by project id and starts development with a gitlab target", async () => {
    gitlabQuickFixListRepos.mockResolvedValue({
      repositories: [
        {
          id: 7,
          name: "web",
          fullName: "grp/sub/web",
          remoteUrl: "https://gl.example/grp/sub/web.git",
          defaultBranch: "main",
        },
        { id: 8, name: "api", fullName: "grp/api" },
      ],
    });
    gitlabQuickFixListBranches.mockResolvedValue({ branches: ["develop", "main"] });
    startJiraDevelopment.mockResolvedValue({ operationId: "op-1", outcome: { operationId: "op-1", result: {} } });
    const { api, ctx, scope } = setup({ gitlab: GITLAB });
    api.branchConnectionKey.value = "gitlab:gl-1";
    await api.onBranchConnectionChange();
    api.branchRepoId.value = "7";
    await api.selectBranchRepo();

    expect(gitlabQuickFixListBranches).toHaveBeenCalledWith({ connectionId: "gl-1", projectId: "7" });
    expect(api.branchBase.value).toBe("main");
    expect(api.canStartBranch.value).toBe(true);

    await api.startBranch();
    expect(startJiraDevelopment).toHaveBeenCalledTimes(1);
    expect(startJiraDevelopment.mock.calls[0][0].target).toEqual({
      provider: "gitlab",
      connectionId: "gl-1",
      projectId: "7",
      projectPath: "grp/sub/web",
      remoteUrl: "https://gl.example/grp/sub/web.git",
      baseBranch: "main",
      newBranchName: expect.stringContaining("ENG-7"),
    });
    expect(ctx.branchDialogOpen.value).toBe(false);
    scope.stop();
  });

  it("an empty project starts its first commit: base and new branch are the first branch", async () => {
    gitlabQuickFixListRepos.mockResolvedValue({
      repositories: [{ id: 7, name: "web", fullName: "grp/web", defaultBranch: "trunk" }],
    });
    gitlabQuickFixListBranches.mockResolvedValue({ branches: [] });
    startJiraDevelopment.mockResolvedValue({ operationId: "op-1", outcome: { operationId: "op-1", result: {} } });
    const { api, scope } = setup({ gitlab: GITLAB });
    api.branchConnectionKey.value = "gitlab:gl-1";
    await api.onBranchConnectionChange();
    api.branchRepoId.value = "7";
    await api.selectBranchRepo();

    expect(api.emptyRepository.value).toBe(true);
    expect(api.initialBranch.value).toBe("trunk");
    expect(api.canStartBranch.value).toBe(true);
    await api.startBranch();
    expect(startJiraDevelopment.mock.calls[0][0].target).toMatchObject({
      provider: "gitlab",
      baseBranch: "trunk",
      newBranchName: "trunk",
      initialCommit: true,
    });
    scope.stop();
  });

  it("a project whose branches could not be loaded is not treated as empty", async () => {
    gitlabQuickFixListRepos.mockResolvedValue({ repositories: [{ id: 7, name: "web", fullName: "grp/web" }] });
    gitlabQuickFixListBranches.mockRejectedValue(new Error("403 Forbidden"));
    const { api, scope } = setup({ gitlab: GITLAB });
    api.branchConnectionKey.value = "gitlab:gl-1";
    await api.onBranchConnectionChange();
    api.branchRepoId.value = "7";
    await api.selectBranchRepo();

    expect(api.branchError.value).toBe("403 Forbidden");
    expect(api.emptyRepository.value).toBe(false);
    expect(api.canStartBranch.value).toBe(false);
    scope.stop();
  });

  it("a failed repository load is reported in the dialog, not swallowed", async () => {
    gitlabQuickFixListRepos.mockRejectedValue(new Error("401 Unauthorized"));
    const { api, scope } = setup({ gitlab: GITLAB });
    api.branchConnectionKey.value = "gitlab:gl-1";
    await api.onBranchConnectionChange();
    await nextTick();
    expect(api.branchError.value).toBe("401 Unauthorized");
    scope.stop();
  });

  it("the add-connection action opens the GitLab dialog and the empty state names GitLab", () => {
    const { api, scope } = setup({});
    expect(api.hasBranchConnections.value).toBe(false);
    expect(api.startBranchDisabledReason.value).toBe("Add an Azure DevOps, GitHub or GitLab connection first.");
    api.addBranchConnection("gitlab");
    expect(openGitLabConnectionDialog).toHaveBeenCalledWith("");
    scope.stop();
  });

  it("GitHub keeps its own repository call", async () => {
    githubQuickFixListRepos.mockResolvedValue({ repositories: [] });
    const { api, scope } = setup({ github: [{ id: "gh-1", label: "GH", enabled: true, profileId: "default" }] });
    api.branchConnectionKey.value = "github:gh-1";
    await api.onBranchConnectionChange();
    expect(githubQuickFixListRepos).toHaveBeenCalledWith({ connectionId: "gh-1" });
    expect(gitlabQuickFixListRepos).not.toHaveBeenCalled();
    scope.stop();
  });
});
