/**
 * Shared set-up for the `GitBranchesTab*.test.ts` files: module mocks, the fake API and stores, mount helpers and hooks.
 */
import { beforeEach, afterEach, vi } from "vitest";
import { reactive, ref } from "vue";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import { setActivePinia, createPinia } from "pinia";
import GitBranchesTab from "../../src/components/workspace/git/GitBranchesTab.vue";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const fakeApi: Record<string, any> = {};
export const showError = vi.fn();
export const addEvent = vi.fn();
export const openDialog = vi.fn();
export const closeDialog = vi.fn();
export const createPullRequest = vi.fn();
export const listRemoteBranches = vi.fn();
export const updateTopDialogProps = vi.fn();
export const gitListBranches = vi.fn();
export const gitLoadGraph = vi.fn();
export const gitFetch = vi.fn();
export const toggleGitHistoryFavorite = vi.fn();
export const gitPush = vi.fn();
export const gitCheckoutBranch = vi.fn();
export const gitCheckoutRemoteBranch = vi.fn();
export const gitCreateBranch = vi.fn();
export const gitRenameBranch = vi.fn();
export const gitDeleteBranch = vi.fn();
export const gitDeleteRemoteBranch = vi.fn();
export const gitCreateTag = vi.fn();
export const gitRemoveWorktree = vi.fn();
export const historySelections = new Map<string, typeof historySelection>();
export const historySelectionKey = (workspaceId: string, rootPath: string, profileId: string) =>
  `${profileId}::${workspaceId}::${rootPath}`;
export const getHistorySelection = vi.fn(
  (workspaceId: string, rootPath: string, profileId: string) =>
    historySelections.get(historySelectionKey(workspaceId, rootPath, profileId)) || historySelection,
);
export const mockState = {
  topDialogName: "CreatePullRequestDialog",
  historyPreferences: { favorites: [] as string[], recent: [] as string[] },
};
export const historySelection = reactive({
  ref: "",
  commitSearch: "",
  showRemotes: true,
  userFilter: "",
  dateFilter: "all" as "all" | "today" | "week" | "month" | "custom",
  customSince: "",
  customUntil: "",
  pathsFilter: [] as string[],
  topoOrder: false,
  graphLimit: 500,
  compareBase: "",
  includeBaseUpdates: false,
  viewMode: "graph" as "graph" | "flat",
});

export const mobileViewport = { isNarrow: ref(false), isMobile: ref(false) };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const mountedWrappers: VueWrapper<any>[] = [];

export function mountTab(gitUiOverrides: Record<string, unknown> = {}) {
  const wrapper = mount(GitBranchesTab, {
    props: {
      workspaceId: "ws1",
      snapshot: { dirty: false, branch: "main" },
      gitUi: {
        branchList: { current: "main", locals: [], remotes: [], defaultBranch: "", defaultRemote: "" },
        graph: { commits: [], head: "", refs: {} },
        selectedCommit: "",
        ...gitUiOverrides,
      },
      activeRootPath: "/repo",
    },
    attachTo: document.body,
  });
  mountedWrappers.push(wrapper);
  return wrapper;
}

/** Call once at the top level of every test file of this suite. */
export function registerGitBranchesTabHooks(): void {
  beforeEach(() => {
    mockState.historyPreferences = { favorites: [], recent: [] };
    setActivePinia(createPinia());
    for (const k of Object.keys(fakeApi)) delete fakeApi[k];
    showError.mockClear();
    addEvent.mockClear();
    openDialog.mockClear();
    closeDialog.mockClear();
    createPullRequest.mockReset();
    listRemoteBranches.mockReset();
    updateTopDialogProps.mockReset();
    mockState.topDialogName = "CreatePullRequestDialog";
    gitListBranches.mockClear();
    gitLoadGraph.mockClear();
    gitFetch.mockClear();
    gitPush.mockClear();
    gitCheckoutBranch.mockClear();
    gitCheckoutRemoteBranch.mockClear();
    gitCreateBranch.mockClear();
    gitRenameBranch.mockClear();
    gitDeleteBranch.mockClear();
    gitDeleteRemoteBranch.mockClear();
    gitCreateTag.mockClear();
    gitRemoveWorktree.mockClear();
    getHistorySelection.mockClear();
    historySelections.clear();
    document.body.innerHTML = "";
  });

  afterEach(async () => {
    for (const w of mountedWrappers) w.unmount();
    mountedWrappers.length = 0;
    document.body.innerHTML = "";
    await flushPromises();
    Object.assign(historySelection, {
      ref: "",
      commitSearch: "",
      showRemotes: true,
      userFilter: "",
      dateFilter: "all",
      customSince: "",
      customUntil: "",
      pathsFilter: [],
      topoOrder: false,
      graphLimit: 500,
      compareBase: "",
      includeBaseUpdates: false,
      viewMode: "graph",
    });
  });
}
