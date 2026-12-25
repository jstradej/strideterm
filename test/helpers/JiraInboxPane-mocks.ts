/**
 * The hoisted state behind the module mocks of the `JiraInboxPane*.test.ts` files. It imports nothing that could load a mocked
 * module, so a `vi.mock` factory can load it. Each test file declares its own `vi.mock` calls.
 */
import { vi } from "vitest";

export const mockStoreState = {
  payload: null as unknown,
  transportApi: null as unknown,
  isMobileSession: false,
  jiraBoardChooserRequest: null as { workspaceId: string; sequence: number } | null,
  jiraIssueOpenRequest: null as {
    workspaceId: string;
    ref: { connectionId: string; issueId: string; issueKey: string };
    sequence: number;
  } | null,
  jiraSearchRequest: null as { workspaceId: string; text: string; sequence: number } | null,
};

export const transport = {
  listJiraConnections: vi.fn(),
  getJiraWorkspaceProjectScope: vi.fn(),
  setJiraWorkspaceProjectScope: vi.fn(),
  getJiraRecentSearches: vi.fn(),
  getJiraWorkspaceViews: vi.fn(),
  getJiraWriteHistory: vi.fn(),
  deleteWorkspace: vi.fn(),
  saveJiraWorkspaceView: vi.fn(),
  removeJiraWorkspaceView: vi.fn(),
  setJiraWorkspaceActiveView: vi.fn(),
  refreshJiraWorkspaceViews: vi.fn(),
  getJiraMyIssues: vi.fn(),
  rememberJiraSearch: vi.fn(),
  getJiraRecentIssues: vi.fn(),
  rememberJiraIssueViewed: vi.fn(),
  getJiraRepoBindingPreference: vi.fn(),
  searchJiraIssues: vi.fn(),
  buildJiraOwnIssuesQuery: vi.fn(),
  getJiraIssue: vi.fn(),
  saveJiraIssueAttachment: vi.fn(),
  uploadJiraIssueAttachment: vi.fn(),
  saveJiraConnection: vi.fn(),
  testJiraConnection: vi.fn(),
  listJiraBoards: vi.fn(),
  listJiraProjects: vi.fn(),
  getJiraBoardView: vi.fn(),
  listJiraBoardQuickFilters: vi.fn(),
  searchJiraUsers: vi.fn(),
  previewJiraWrite: vi.fn(),
  executeJiraWrite: vi.fn(),
  reconcileJiraWrite: vi.fn(),
  deleteJiraConnection: vi.fn(),
  verifyJiraConnection: vi.fn(),
  updateJiraConnectionMetadata: vi.fn(),
  listJiraQueries: vi.fn(),
  listJiraFavoriteFilters: vi.fn(),
  getJiraSavedFilter: vi.fn(),
  saveJiraQuery: vi.fn(),
  deleteJiraQuery: vi.fn(),
  openExternal: vi.fn(),
  browseFile: vi.fn(),
  confirmInApp: vi.fn(),
  listJiraComments: vi.fn(),
  listJiraCommentDrafts: vi.fn(),
  deleteJiraCommentDraft: vi.fn(),
  verifyJiraOwnIdentity: vi.fn(),
  setJiraOwnIdentity: vi.fn(),
  listJiraTransitions: vi.fn(),
  attachJiraIssueToWorkspace: vi.fn(),
  detachJiraIssueFromWorkspace: vi.fn(),
  azureQuickFixListProjects: vi.fn(),
  azureQuickFixListRepositories: vi.fn(),
  azureQuickFixListBranches: vi.fn(),
  azureQuickFixCreate: vi.fn(),
  githubQuickFixCreate: vi.fn(),
  startJiraDevelopment: vi.fn(),
  onOperationFinished: vi.fn(),
  openAzureConnectionDialog: vi.fn(),
  openGitHubConnectionDialog: vi.fn(),
  openGitLabConnectionDialog: vi.fn(),
  gitlabQuickFixListRepos: vi.fn(),
  gitlabQuickFixListBranches: vi.fn(),
  githubQuickFixListRepos: vi.fn(),
  githubQuickFixListBranches: vi.fn(),
  saveWorkspace: vi.fn(),
  adoptPayload: vi.fn(),
  activateWorkspace: vi.fn(),
  activateView: vi.fn(),
};

export function mockAppStore() {
  return {
    useAppStore: () => ({
      getApi: () => (mockStoreState.transportApi || transport) as typeof transport,
      isMobileSession: () => mockStoreState.isMobileSession,
      get myActiveProfileId() {
        return (
          (mockStoreState.payload as { appState?: { activeProfileId?: string } } | null)?.appState?.activeProfileId ||
          "default"
        );
      },
      get myActiveWorkspaceId() {
        return (
          (mockStoreState.payload as { appState?: { activeWorkspaceId?: string } } | null)?.appState
            ?.activeWorkspaceId || ""
        );
      },
      payload: mockStoreState.payload,
      get jiraBoardChooserRequest() {
        return mockStoreState.jiraBoardChooserRequest;
      },
      clearJiraBoardChooserRequest(sequence: number) {
        if (mockStoreState.jiraBoardChooserRequest?.sequence === sequence)
          mockStoreState.jiraBoardChooserRequest = null;
      },
      get jiraIssueOpenRequest() {
        return mockStoreState.jiraIssueOpenRequest;
      },
      clearJiraIssueOpenRequest(sequence: number) {
        if (mockStoreState.jiraIssueOpenRequest?.sequence === sequence) mockStoreState.jiraIssueOpenRequest = null;
      },
      get jiraSearchRequest() {
        return mockStoreState.jiraSearchRequest;
      },
      clearJiraSearchRequest(sequence: number) {
        if (mockStoreState.jiraSearchRequest?.sequence === sequence) mockStoreState.jiraSearchRequest = null;
      },
      adoptPayload: transport.adoptPayload,
      openAzureConnectionDialog: transport.openAzureConnectionDialog,
      openGitHubConnectionDialog: transport.openGitHubConnectionDialog,
      openGitLabConnectionDialog: transport.openGitLabConnectionDialog,
      activateWorkspace: transport.activateWorkspace,
      activateView: transport.activateView,
      saveWorkspace: transport.saveWorkspace,
      confirmInApp: transport.confirmInApp,
    }),
  };
}
