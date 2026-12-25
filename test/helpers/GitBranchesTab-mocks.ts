/**
 * The hoisted state behind the module mocks of the `GitBranchesTab*.test.ts` files. It imports nothing that could load a mocked
 * module, so a `vi.mock` factory can load it. Each test file declares its own `vi.mock` calls.
 */
import { vi } from "vitest";
import { h } from "vue";
import {
  fakeApi,
  closeDialog,
  openDialog,
  updateTopDialogProps,
  mockState,
  gitListBranches,
  gitLoadGraph,
  gitFetch,
  gitPush,
  getHistorySelection,
  historySelections,
  historySelectionKey,
  historySelection,
  toggleGitHistoryFavorite,
  gitCreateBranch,
  gitCheckoutBranch,
  gitCheckoutRemoteBranch,
  gitRenameBranch,
  gitDeleteBranch,
  gitDeleteRemoteBranch,
  gitCreateTag,
  gitRemoveWorktree,
  listRemoteBranches,
  createPullRequest,
  showError,
  addEvent,
  mobileViewport,
} from "./GitBranchesTab-harness.js";

export function mockMonacoDiffPanel() {
  return {
    __esModule: true,
    default: {
      name: "MonacoDiffPanel",
      props: ["payload", "loading", "initialInline", "popoutTitle"],
      render: () => h("div", { class: "mdp-stub" }),
    },
  };
}

export function mockAppStore() {
  return {
    useAppStore: () => ({
      getApi: () => fakeApi,
      closeDialog,
      openDialog,
      updateTopDialogProps,
      get dialogLayers() {
        return [{ name: mockState.topDialogName, props: {}, id: 1 }];
      },
    }),
  };
}
export function mockGitUiStore() {
  return {
    useGitUiStore: () => ({
      gitListBranches,
      gitListTags: vi.fn(),
      gitLoadGraph,
      gitFetch,
      gitPush,
      getGitHistoryPreferences: () => mockState.historyPreferences,
      getGitHistorySelection: getHistorySelection,
      setGitHistorySelection: (
        workspaceId: string,
        rootPath: string,
        profileId: string,
        patch: Record<string, string>,
      ) => {
        const selection =
          historySelections.get(historySelectionKey(workspaceId, rootPath, profileId)) || historySelection;
        Object.assign(selection, patch);
      },
      toggleGitHistoryFavorite,
      recordGitHistoryRef: vi.fn(),
      gitFetchBaseComparison: vi.fn(),
      gitSelectCommit: vi.fn(),
      gitCreateBranch,
      gitCheckoutBranch,
      gitCheckoutRemoteBranch,
      gitRenameBranch,
      gitDeleteBranch,
      gitDeleteRemoteBranch,
      gitMergeBase: vi.fn(),
      gitRebaseBase: vi.fn(),
      gitCherryPick: vi.fn(),
      gitSquashCommits: vi.fn(),
      gitCreateTag,
      gitRemoveWorktree,
      confirmRemoveWorktreeDeleteBranch: vi.fn(),
      listRemoteBranches,
      createPullRequest,
    }),
  };
}
export function mockNotificationsStore() {
  return {
    useNotificationStore: () => ({ showError, addEvent }),
  };
}
export function mockIsNarrow() {
  return {
    useIsNarrow: () => mobileViewport,
  };
}
