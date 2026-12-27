/// <reference lib="dom" />
import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { StridetermAPI } from "./shared/ipc-bridge.js";
import type { AccountUiState } from "./backend/account/account-state.js";

// Startup flags injected by main via webPreferences.additionalArguments.
// Reading process.argv here is safe — preload runs in the renderer's Node
// context but with the original argv. Synchronous read so the bridge can
// expose the flag without forcing every consumer through an async getter.
const windowIdArg = process.argv.find((arg) => arg.startsWith("--strideterm-window-id="));
const startupWindowId = windowIdArg ? windowIdArg.slice("--strideterm-window-id=".length) : "";

const startupFlags = {
  disableWebgl: process.argv.includes("--strideterm-disable-webgl"),
  windowId: startupWindowId,
  commander: process.argv.includes("--strideterm-commander"),
};

// Mirrors electron/shared/jira-ipc-failure.ts (a sandboxed preload cannot import it): the main process answers a Jira
// failure with this envelope because a rejected IPC call loses `code`; the renderer gets the Error shape the remote
// transport throws (`jiraError: { code, retryAfterMs? }` and `code`).
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each bridge method declares its own result type
async function invokeJira(channel: string, ...args: unknown[]): Promise<any> {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (result && typeof result === "object" && (result as Record<string, unknown>)["__strideJiraFailure"] === 1) {
    const failure = result as { message?: unknown; code?: unknown; retryAfterMs?: unknown };
    const code = typeof failure.code === "string" ? failure.code : "unknown";
    const retryAfterMs = typeof failure.retryAfterMs === "number" ? failure.retryAfterMs : undefined;
    throw Object.assign(new Error(typeof failure.message === "string" ? failure.message : "Jira request failed."), {
      code,
      jiraError: { code, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) },
    });
  }
  return result;
}

// Mirrors electron/shared/peer-ipc-failure.ts (a sandboxed preload cannot import it): a failed `peers:client:*` call
// crosses IPC as a value, and the renderer gets an Error carrying `code` and `peerError: { code, reason? }`.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each bridge method declares its own result type
async function invokePeer(channel: string, ...args: unknown[]): Promise<any> {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (result && typeof result === "object" && (result as Record<string, unknown>)["__stridePeerFailure"] === 1) {
    const failure = result as { message?: unknown; code?: unknown; reason?: unknown };
    const code = typeof failure.code === "string" ? failure.code : "unknown";
    const reason = typeof failure.reason === "string" ? failure.reason : undefined;
    throw Object.assign(new Error(typeof failure.message === "string" ? failure.message : "Desktop link failed."), {
      code,
      peerError: { code, ...(reason ? { reason } : {}) },
    });
  }
  return result;
}

// Mirrors electron/shared/ssh-file-error-codes.ts: an SSH file failure crosses IPC as a value (a rejected call loses
// `code`), and the renderer gets the Error shape the remote transport throws (`code`, `conflicts`).
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each bridge method declares its own result type
async function invokeSshFile(channel: string, ...args: unknown[]): Promise<any> {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (result && typeof result === "object" && (result as Record<string, unknown>)["__strideSshFileFailure"] === 1) {
    const failure = result as { message?: unknown; code?: unknown; conflicts?: unknown };
    const code = typeof failure.code === "string" ? failure.code : "io";
    const conflicts = Array.isArray(failure.conflicts)
      ? failure.conflicts.filter((item): item is string => typeof item === "string")
      : undefined;
    const message = typeof failure.message === "string" ? failure.message : "SSH file request failed.";
    const details = { code, sshFileError: { code, ...(conflicts?.length ? { conflicts } : {}) } };
    // contextBridge drops custom fields on Error objects. Pass the conflict as data so
    // the transfer store can construct SshFileConflictError with the destination paths.
    if (
      code === "conflict" &&
      (channel === "ssh-file:commander-copy" || channel === "ssh-file:upload" || channel === "ssh-file:download")
    ) {
      return Promise.reject({ message, ...details });
    }
    throw Object.assign(new Error(message), details);
  }
  return result;
}

contextBridge.exposeInMainWorld("strideterm", {
  openExternal: (url) => ipcRenderer.invoke("shell:open-external", url),
  openTerminalPath: (request) => ipcRenderer.invoke("terminal:open-path", request),
  pasteClipboardImageForTerminal: () => ipcRenderer.invoke("clipboard:paste-image"),
  showSystemNotification: (payload) => ipcRenderer.invoke("notification:show-system", payload),
  onNotificationOpenSession: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, sessionId: unknown, sourceId: unknown) => {
      if (typeof sessionId === "string" && sessionId.length <= 1000) {
        handler(sessionId, typeof sourceId === "string" && sourceId.length <= 1000 ? sourceId : undefined);
      }
    };
    ipcRenderer.on("notification:open-session", listener);
    return () => ipcRenderer.removeListener("notification:open-session", listener);
  },
  checkForUpdates: () => ipcRenderer.invoke("app:check-for-updates"),
  getAppUpdateStatus: () => ipcRenderer.invoke("app:update-status"),
  downloadAppUpdate: () => ipcRenderer.invoke("app:download-update"),
  openAppUpdateRelease: () => ipcRenderer.invoke("app:open-update-release"),
  restartForAppUpdate: () => ipcRenderer.invoke("app:restart-for-update"),
  onAppUpdateStatus: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, status: Parameters<typeof handler>[0]) => handler(status);
    ipcRenderer.on("app:update-status-changed", listener);
    return () => ipcRenderer.removeListener("app:update-status-changed", listener);
  },
  checkCommand: (command) => ipcRenderer.invoke("app:check-command", command),
  getState: () => ipcRenderer.invoke("state:get"),
  activateWorkspace: (workspaceId) => ipcRenderer.invoke("workspace:activate", workspaceId),
  activateProject: (projectId) => ipcRenderer.invoke("project:activate", projectId),
  activateSession: (sessionId) => ipcRenderer.invoke("session:activate", sessionId),
  setWorkspaceUIState: (workspaceId, uiState) => ipcRenderer.invoke("workspace:set-ui-state", workspaceId, uiState),
  enableWorkspaceGrid: (layout, workspaceIds) => ipcRenderer.invoke("workspace-grid:enable", { layout, workspaceIds }),
  disableWorkspaceGrid: () => ipcRenderer.invoke("workspace-grid:disable"),
  setGridLayout: (layout) => ipcRenderer.invoke("workspace-grid:set-layout", { layout }),
  setGridCell: (cellIndex, workspaceId) => ipcRenderer.invoke("workspace-grid:set-cell", { cellIndex, workspaceId }),
  swapGridCells: (a, b) => ipcRenderer.invoke("workspace-grid:swap-cells", { a, b }),
  syncAttentionContext: (payload) => ipcRenderer.invoke("attention:sync", payload),
  clearAllAttention: () => ipcRenderer.invoke("attention:clear-all"),
  clearAlertForSession: (sessionId, options) => ipcRenderer.invoke("attention:clear-session", sessionId, options),
  listSidebarNotes: (scope) => ipcRenderer.invoke("sidebar-notes:list", scope),
  saveSidebarNote: (note) => ipcRenderer.invoke("sidebar-notes:save", note),
  undoSidebarNote: (note) => ipcRenderer.invoke("sidebar-notes:undo", note),
  deleteSidebarNote: (note) => ipcRenderer.invoke("sidebar-notes:delete", note),
  setSidebarNoteColor: (note) => ipcRenderer.invoke("sidebar-notes:set-color", note),
  getInstallationNote: () => ipcRenderer.invoke("sidebar-notes:installation:get"),
  saveInstallationNote: (note) => ipcRenderer.invoke("sidebar-notes:installation:save", note),
  undoInstallationNote: (note) => ipcRenderer.invoke("sidebar-notes:installation:undo", note),
  saveWorkspace: (workspace) => ipcRenderer.invoke("workspace:save", workspace),
  saveProject: (project) => ipcRenderer.invoke("project:save", project),
  cleanupGitHubReviewWorktree: (workspaceId, confirmation) =>
    ipcRenderer.invoke("workspace:github-review-cleanup", { workspaceId, confirmation }),
  deleteWorkspace: (workspaceId, options) => ipcRenderer.invoke("workspace:delete", workspaceId, options),
  deleteProject: (projectId) => ipcRenderer.invoke("project:delete", projectId),
  reorderWorkspaces: (workspaceIds) => ipcRenderer.invoke("workspace:reorder", workspaceIds),
  reorderProjects: (projectIds) => ipcRenderer.invoke("project:reorder", projectIds),
  updateSettings: async (settings) => {
    const result = (await ipcRenderer.invoke("settings:update", settings)) as Record<string, unknown>;
    return result["payload"] ?? result;
  },
  listJiraConnections: () => invokeJira("jira:connections"),
  nudgeJiraPolling: () => invokeJira("jira:polling:nudge"),
  getJiraMyIssues: (payload) => invokeJira("jira:my-issues", payload),
  getJiraRecentSearches: (payload) => invokeJira("jira:recent-searches:list", payload),
  getJiraWorkspaceViews: (payload) => invokeJira("jira:workspace-views:get", payload),
  saveJiraWorkspaceView: (payload) => invokeJira("jira:workspace-views:save", payload),
  getJiraWorkspaceProjectScope: (payload) => invokeJira("jira:workspace-project-scope:get", payload),
  setJiraWorkspaceProjectScope: (payload) => invokeJira("jira:workspace-project-scope:set", payload),
  renameJiraWorkspaceView: (payload) => invokeJira("jira:workspace-views:rename", payload),
  reorderJiraWorkspaceViews: (payload) => invokeJira("jira:workspace-views:reorder", payload),
  removeJiraWorkspaceView: (payload) => invokeJira("jira:workspace-views:remove", payload),
  setJiraWorkspaceActiveView: (payload) => invokeJira("jira:workspace-views:active", payload),
  refreshJiraWorkspaceViews: (payload) => invokeJira("jira:workspace-views:refresh", payload),
  rememberJiraSearch: (payload) => invokeJira("jira:recent-searches:remember", payload),
  getJiraRecentIssues: (payload) => invokeJira("jira:recent-issues:list", payload),
  rememberJiraIssueViewed: (payload) => invokeJira("jira:recent-issues:viewed", payload),
  getJiraRepoBindingPreference: (payload) => invokeJira("jira:task:repo-binding", payload),
  ensureJiraWorkspace: () => invokeJira("jira:ensure-workspace"),
  previewJiraTaskContext: (payload) => invokeJira("jira:task:prepare", payload),
  getJiraTaskContext: (workspaceId) => invokeJira("jira:task:context", workspaceId),
  attachJiraIssueToWorkspace: (payload) => invokeJira("jira:workspace:attach", payload),
  detachJiraIssueFromWorkspace: (payload) => invokeJira("jira:workspace:detach", payload),
  saveJiraCommentDraft: (payload) => invokeJira("jira:comment-draft:save", payload),
  listJiraCommentDrafts: (workspaceId) => invokeJira("jira:comment-draft:list", workspaceId),
  deleteJiraCommentDraft: (payload) => invokeJira("jira:comment-draft:delete", payload),
  saveJiraConnection: (connection) => invokeJira("jira:save-connection", connection),
  testJiraConnection: (connection) => invokeJira("jira:test-connection", connection),
  deleteJiraConnection: (connectionId) => invokeJira("jira:delete-connection", connectionId),
  verifyJiraConnection: (connectionId) => invokeJira("jira:verify", connectionId),
  updateJiraConnectionMetadata: (payload) => invokeJira("jira:connection:metadata", payload),
  verifyJiraOwnIdentity: (payload) => invokeJira("jira:own-identity:verify", payload),
  setJiraOwnIdentity: (payload) => invokeJira("jira:own-identity:set", payload),
  setJiraCommentAttribution: (payload) => invokeJira("jira:settings:comment-attribution:set", payload),
  setJiraAgentAttachmentLimits: (payload) => invokeJira("jira:settings:agent-attachments:set", payload),
  getSandboxStatus: (payload) => ipcRenderer.invoke("sandbox:status", payload ?? {}),
  installSandboxPrerequisites: (payload) => ipcRenderer.invoke("sandbox:install", payload ?? {}),
  listSandboxRequests: () => ipcRenderer.invoke("sandbox:requests"),
  decideSandboxRequest: (payload) => ipcRenderer.invoke("sandbox:decide", payload),
  listSandboxDestinations: (payload) => ipcRenderer.invoke("sandbox:destinations", payload),
  setSandboxDestinationRule: (payload) => ipcRenderer.invoke("sandbox:destination-rule", payload),
  saveRegistryConnection: (payload) => ipcRenderer.invoke("registry:save", payload),
  deleteRegistryConnection: (connectionId) => ipcRenderer.invoke("registry:delete", connectionId),
  testRegistryConnection: (payload) => ipcRenderer.invoke("registry:test", payload),
  listCredentials: () => ipcRenderer.invoke("credentials:list"),
  removeCredential: (ref) => ipcRenderer.invoke("credentials:remove", { ref }),
  removeOrphanCredentials: () => ipcRenderer.invoke("credentials:remove-orphans"),
  getPeerHostState: () => ipcRenderer.invoke("peers:host:get"),
  setPeerHosting: (input) => ipcRenderer.invoke("peers:host:set-hosting", input),
  approvePeerPairing: (input) => ipcRenderer.invoke("peers:host:approve", input),
  rejectPeerPairing: (pairingId) => ipcRenderer.invoke("peers:host:reject", { pairingId }),
  removePeerDevice: (deviceId) => ipcRenderer.invoke("peers:host:remove-device", { deviceId }),
  renamePeerDevice: (input) => ipcRenderer.invoke("peers:host:device:rename", input),
  listPeerHosts: () => invokePeer("peers:client:list"),
  refreshPeerHost: (hostId, options) =>
    invokePeer("peers:client:refresh", { hostId, ...(options?.force ? { force: true } : {}) }),
  listPeerAttachments: (hostId) => invokePeer("peers:client:attachments:list", { hostId }),
  getPeerGlobalNote: (hostId) => invokePeer("peers:client:global-note:get", { hostId }),
  savePeerGlobalNote: (hostId, input) => invokePeer("peers:client:global-note:save", { hostId, ...input }),
  undoPeerGlobalNote: (hostId, input) => invokePeer("peers:client:global-note:undo", { hostId, ...input }),
  startPeerAttachmentCopy: (input) => invokePeer("peers:client:attachments:copy", input),
  cancelPeerAttachmentCopy: (copyId) => invokePeer("peers:client:attachments:cancel", { copyId }),
  startPeerPairing: (input) => invokePeer("peers:client:pair:start", input),
  cancelPeerPairing: (attemptId) => invokePeer("peers:client:pair:cancel", { attemptId }),
  removePeerHost: (hostId) => invokePeer("peers:client:remove", { hostId }),
  updatePeerHostAddress: (input) => invokePeer("peers:client:update-address", input),
  renamePeerHost: (input) => invokePeer("peers:client:rename", input),
  acceptPeerHostVersion: (input) => invokePeer("peers:client:accept-version", input),
  getWindowBackend: () => ipcRenderer.invoke("window:get-backend"),
  getLocalProfilesOverview: () => ipcRenderer.invoke("peers:local-profiles"),
  openPeerWindow: (input) => ipcRenderer.invoke("peers:window:open", input),
  activatePeerProfile: (input) => ipcRenderer.invoke("peers:window:activate", input),
  activateLocalProfile: (profileId) => ipcRenderer.invoke("peers:window:activate-local", { profileId }),
  setPeerWindowProfile: (profileId) => ipcRenderer.invoke("peers:window:set-profile", { profileId }),
  setPeerWindowAttention: (count) => ipcRenderer.invoke("peers:window:attention", { count }),
  setPeerWindowFontSize: (size) => ipcRenderer.invoke("peers:window:font-size", { size }),
  peerHttp: (request) => ipcRenderer.invoke("peer:http", request),
  peerWsOpen: (query) => ipcRenderer.send("peer:ws:open", query),
  peerWsSend: (data) => ipcRenderer.send("peer:ws:send", data),
  peerWsClose: (code, reason) =>
    ipcRenderer.send("peer:ws:close", {
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    }),
  buildJiraOwnIssuesQuery: (payload) => invokeJira("jira:own-issues-query", payload),
  listJiraQueries: (connectionId) => invokeJira("jira:queries", connectionId),
  listJiraFavoriteFilters: (connectionId) => invokeJira("jira:filters:favourite", connectionId),
  getJiraSavedFilter: (payload) => invokeJira("jira:filter:get", payload),
  saveJiraQuery: (payload) => invokeJira("jira:query:save", payload),
  deleteJiraQuery: (queryId) => invokeJira("jira:query:delete", queryId),
  getJiraWriteHistory: (payload) => invokeJira("jira:write:history", payload),
  reconcileJiraWrite: (journalId) => invokeJira("jira:write:reconcile", journalId),
  listJiraProjects: (connectionId) => invokeJira("jira:projects", connectionId),
  listJiraBoards: (connectionId) => invokeJira("jira:boards", connectionId),
  searchJiraBoards: (payload) => invokeJira("jira:boards:search", payload),
  getJiraBoardView: (payload) => invokeJira("jira:board-view", payload),
  listJiraBoardQuickFilters: (payload) => invokeJira("jira:board-quick-filters", payload),
  searchJiraUsers: (payload) => invokeJira("jira:users:search", payload),
  listJiraTransitions: (payload) => invokeJira("jira:transitions", payload),
  listJiraComments: (payload) => invokeJira("jira:comments", payload),
  previewJiraWrite: (payload) => invokeJira("jira:write:preview", payload),
  executeJiraWrite: (payload) => invokeJira("jira:write:execute", payload),
  searchJiraIssues: (payload) => invokeJira("jira:search", payload),
  getJiraIssue: (payload) => invokeJira("jira:issue", payload),
  getJiraAttachmentContent: (payload) => invokeJira("jira:attachment:content", payload),
  saveJiraIssueAttachment: (payload) => invokeJira("jira:attachment:save", payload),
  uploadJiraIssueAttachment: (payload) => invokeJira("jira:attachment:upload", payload),
  verifyAzureConnection: (connection) => ipcRenderer.invoke("azure:verify-connection", connection),
  saveAzureConnection: (connection) => ipcRenderer.invoke("azure:save-connection", connection),
  deleteAzureConnection: (connectionId) => ipcRenderer.invoke("azure:delete-connection", connectionId),
  refreshAzure: () => ipcRenderer.invoke("azure:refresh"),
  cleanupAzureClosedPullRequests: (parentWorkspaceId) =>
    ipcRenderer.invoke("azure:workspace:cleanup-closed-prs", { parentWorkspaceId }),
  queryAzureAuditLog: (filters) => ipcRenderer.invoke("azure:audit-log:query", filters),
  getAzureAuditStats: (filters) => ipcRenderer.invoke("azure:audit-log:stats", filters),
  queryApprovalAuditLog: (filters) => ipcRenderer.invoke("approvals:audit-log:query", filters),
  getApprovalAuditStats: (filters) => ipcRenderer.invoke("approvals:audit-log:stats", filters),
  deleteApprovalAuditEntries: (payload) => ipcRenderer.invoke("approvals:audit-log:delete", payload),
  discardOperation: (operationId) => ipcRenderer.invoke("operation:discard", { operationId }),
  markAzurePullRequestSeen: (prKey) => ipcRenderer.invoke("azure:pull-request:seen", prKey),
  openAzurePullRequest: (payload) => ipcRenderer.invoke("azure:pull-request:open", payload),
  commentAzurePullRequest: (payload) => ipcRenderer.invoke("azure:pull-request:comment", payload),
  updateAzureThreadStatus: (payload) => ipcRenderer.invoke("azure:pull-request:thread-status", payload),
  createReviewBridgeDraftComment: (payload) => ipcRenderer.invoke("review-bridge:draft-comment:create", payload),
  saveReviewBridgeDraft: (payload) => ipcRenderer.invoke("review-bridge:draft:save", payload),
  queueReviewBridgeDraft: (payload) => ipcRenderer.invoke("review-bridge:draft:queue", payload),
  deleteReviewBridgeDraft: (payload) => ipcRenderer.invoke("review-bridge:draft:delete", payload),
  deleteReviewBridgeComment: (payload) => ipcRenderer.invoke("review-bridge:comment:delete", payload),
  replyWithCodeChanges: (payload) => ipcRenderer.invoke("review-bridge:comment:reply-with-changes", payload),
  saveAgentPrompt: (payload) => ipcRenderer.invoke("review-bridge:agent-prompt:save", payload),
  deleteAgentPrompt: (payload) => ipcRenderer.invoke("review-bridge:agent-prompt:delete", payload),
  syncGitHubInlineReview: (payload) => ipcRenderer.invoke("review-bridge:github-inline-review:sync", payload),
  syncReviewBridgePullRequest: (payload) => ipcRenderer.invoke("review-bridge:pull-request:sync", payload),
  voteAzurePullRequest: (payload) => ipcRenderer.invoke("azure:pull-request:vote", payload),
  azureCreatePullRequest: (payload) => ipcRenderer.invoke("azure:create-pull-request", payload),
  azureListRemoteBranches: (payload) => ipcRenderer.invoke("azure:list-remote-branches", payload),
  azureQuickFixListProjects: (payload) => ipcRenderer.invoke("azure:quickfix:list-projects", payload),
  azureQuickFixListRepositories: (payload) => ipcRenderer.invoke("azure:quickfix:list-repositories", payload),
  azureQuickFixListBranches: (payload) => ipcRenderer.invoke("azure:quickfix:list-branches", payload),
  azureQuickFixCreate: (payload) => invokeJira("azure:quickfix:create", payload),
  rerunAzureCheck: (prKey, checkItem) => ipcRenderer.invoke("azure:rerun-check", prKey, checkItem),
  listAzurePipelines: (payload) => ipcRenderer.invoke("azure:pipelines:list", payload),
  listAzurePipelineRuns: (payload) => ipcRenderer.invoke("azure:pipelines:runs", payload),
  getAzurePipelineRunSeed: (payload) => ipcRenderer.invoke("azure:pipelines:run-seed", payload),
  getAzurePipelineRunParameters: (payload) => ipcRenderer.invoke("azure:pipelines:run-parameters", payload),
  getAzurePipelineRefs: (payload) => ipcRenderer.invoke("azure:pipelines:refs", payload),
  getAzurePipelineCommits: (payload) => ipcRenderer.invoke("azure:pipelines:commits", payload),
  runAzurePipeline: (payload) => ipcRenderer.invoke("azure:pipelines:run", payload),
  getAzurePipelineRunStatus: (payload) => ipcRenderer.invoke("azure:pipelines:run-status", payload),
  cancelAzureBuild: (payload) => ipcRenderer.invoke("azure:pipelines:cancel", payload),
  getAzureBuildLog: (payload) => ipcRenderer.invoke("azure:pipelines:build-log", payload),
  getAzurePipelineRunDetail: (payload) => ipcRenderer.invoke("azure:pipelines:run-detail", payload),
  startAzurePipelineAgent: (payload) => ipcRenderer.invoke("azure:pipelines:agent-start", payload),
  startAgentHandoff: (input) => ipcRenderer.invoke("agent-handoff:start", input),
  getAgentHandoffOptions: (input) => ipcRenderer.invoke("agent-handoff:options", input),
  developmentBatch: (payload) => ipcRenderer.invoke("issue:development:batch", payload),
  startIssueDevelopment: (payload) => ipcRenderer.invoke("issue:development:start", payload),
  startJiraDevelopment: (payload) => invokeJira("jira:development:start", payload),
  verifyGitHubConnection: (connection) => ipcRenderer.invoke("github:verify-connection", connection),
  saveGitHubConnection: (connection) => ipcRenderer.invoke("github:save-connection", connection),
  deleteGitHubConnection: (connectionId) => ipcRenderer.invoke("github:delete-connection", connectionId),
  refreshGitHub: () => ipcRenderer.invoke("github:refresh"),
  queryGitHubAuditLog: (filters) => ipcRenderer.invoke("github:audit-log:query", filters),
  getGitHubAuditStats: (filters) => ipcRenderer.invoke("github:audit-log:stats", filters),
  markGitHubPullRequestSeen: (prKey) => ipcRenderer.invoke("github:pull-request:seen", prKey),
  openGitHubPullRequest: (payload) => ipcRenderer.invoke("github:pull-request:open", payload),
  commentGitHubPullRequest: (payload) => ipcRenderer.invoke("github:pull-request:comment", payload),
  submitGitHubPullRequestReview: (payload) => ipcRenderer.invoke("github:pull-request:review", payload),
  lookupGitHubPullRequest: (payload) => ipcRenderer.invoke("github:pull-request-lookup", payload),
  setGitHubPullRequestFollow: (payload) => ipcRenderer.invoke("github:pull-request-follow", payload),
  runGitHubActionsCommand: (payload) => ipcRenderer.invoke("github:actions-command", payload),
  getGitHubActionsJobLog: (payload) => ipcRenderer.invoke("github:actions-job-log", payload),
  getGitHubActionsCatalog: (payload) => ipcRenderer.invoke("github:actions-catalog", payload),
  searchGitHubPullRequests: (payload) => ipcRenderer.invoke("github:pull-request-search", payload),
  listGitHubClosedPullRequests: (payload) => ipcRenderer.invoke("github:closed-pull-requests", payload),
  getGitHubProjectBoard: (payload) => ipcRenderer.invoke("github:project-board", payload),
  setGitHubProjectCardField: (payload) => ipcRenderer.invoke("github:project-field-change", payload),
  manageGitHubProject: (payload) => ipcRenderer.invoke("github:project-manage", payload),
  setGitHubIssueState: (payload) => ipcRenderer.invoke("github:issue-state-change", payload),
  linkGitHubIssue: (payload) => ipcRenderer.invoke("github:issue-link", payload),
  unlinkGitHubIssue: (payload) => ipcRenderer.invoke("github:issue-unlink", payload),
  createGitHubIssue: (payload) => ipcRenderer.invoke("github:issue-create", payload),
  updateGitHubIssue: (payload) => ipcRenderer.invoke("github:issue-update", payload),
  setGitHubIssueStatus: (payload) => ipcRenderer.invoke("github:issue-status-change", payload),
  getGitHubCliStatus: (payload) => ipcRenderer.invoke("github:cli-status", payload),
  addGitHubIssueAttachments: (payload) => ipcRenderer.invoke("github:issue-attachments-add", payload),
  getGitHubIssueAttachment: (payload) => ipcRenderer.invoke("github:issue-attachment", payload),
  searchGitHubIssues: (payload) => ipcRenderer.invoke("github:issue-search", payload),
  githubIssueFilterOptions: (payload) => ipcRenderer.invoke("github:issue-filter-options", payload),
  setGitHubFileViewed: (payload) => ipcRenderer.invoke("github:file-viewed", payload),
  setGitHubCommentReaction: (payload) => ipcRenderer.invoke("github:comment-reaction", payload),
  setGitHubReviewThreadResolved: (payload) => ipcRenderer.invoke("github:review-thread-resolution", payload),
  getGitHubReviewHistory: (payload) => ipcRenderer.invoke("github:review-history", payload),
  getGitLabReviewHistory: (payload) => ipcRenderer.invoke("gitlab:review-history", payload),
  getGitHubCheckDetail: (payload) => ipcRenderer.invoke("github:check-detail", payload),
  cancelGitHubCheckDetail: (requestId) => ipcRenderer.invoke("github:cancel-check-detail", requestId),
  rerunGitHubCheck: (prKey, checkItem) => ipcRenderer.invoke("github:rerun-check", prKey, checkItem),
  retryGitHubStackRegistration: (payload) => ipcRenderer.invoke("github:retry-stack-registration", payload),
  previewGitHubStackBase: (payload) => ipcRenderer.invoke("github:preview-stack-base", payload),
  githubUpdatePullRequestLabels: (payload) => ipcRenderer.invoke("github:pull-request-labels", payload),
  githubUpdatePullRequestAssignees: (payload) => ipcRenderer.invoke("github:pull-request-assignees", payload),
  githubRequestPullRequestReviewer: (payload) => ipcRenderer.invoke("github:pull-request-request-reviewer", payload),
  changeGitHubWorkspacePullRequest: (payload) => ipcRenderer.invoke("github:workspace-pull-request", payload),
  githubGetPullRequestTemplate: (payload) => ipcRenderer.invoke("github:pull-request-template", payload),
  githubListRemoteBranches: (payload) => ipcRenderer.invoke("github:list-remote-branches", payload),
  githubCreatePullRequest: (payload) => ipcRenderer.invoke("github:create-pull-request", payload),
  githubQuickFixListRepos: (payload) => ipcRenderer.invoke("github:quickfix:list-repos", payload),
  githubQuickFixListBranches: (payload) => ipcRenderer.invoke("github:quickfix:list-branches", payload),
  githubQuickFixCreate: (payload) => invokeJira("github:quickfix:create", payload),
  verifyGiteaConnection: (input) => ipcRenderer.invoke("gitea:verify-connection", input),
  saveGiteaConnection: (input) => ipcRenderer.invoke("gitea:save-connection", input),
  deleteGiteaConnection: (id) => ipcRenderer.invoke("gitea:delete-connection", id),
  giteaRequest: (input) => ipcRenderer.invoke("gitea:request", input),
  verifyGitLabConnection: (connection) => ipcRenderer.invoke("gitlab:verify-connection", connection),
  saveGitLabConnection: (connection) => ipcRenderer.invoke("gitlab:save-connection", connection),
  deleteGitLabConnection: (connectionId) => ipcRenderer.invoke("gitlab:delete-connection", connectionId),
  refreshGitLab: () => ipcRenderer.invoke("gitlab:refresh"),
  queryGitLabAuditLog: (filters) => ipcRenderer.invoke("gitlab:audit-log:query", filters),
  getGitLabAuditStats: (filters) => ipcRenderer.invoke("gitlab:audit-log:stats", filters),
  markGitLabPullRequestSeen: (prKey) => ipcRenderer.invoke("gitlab:pull-request:seen", prKey),
  openGitLabPullRequest: (payload) => ipcRenderer.invoke("gitlab:pull-request:open", payload),
  openGitLabPullRequestByReference: (payload) => ipcRenderer.invoke("gitlab:pull-request:open-by-reference", payload),
  searchGitLabMergeRequests: (payload) => ipcRenderer.invoke("gitlab:pull-request:search", payload),
  lookupGitLabMergeRequest: (payload) => ipcRenderer.invoke("gitlab:pull-request:lookup", payload),
  setGitLabMergeRequestFollow: (payload) => ipcRenderer.invoke("gitlab:pull-request:follow", payload),
  commentGitLabPullRequest: (payload) => ipcRenderer.invoke("gitlab:pull-request:comment", payload),
  updateGitLabThreadStatus: (payload) => ipcRenderer.invoke("gitlab:pull-request:thread-status", payload),
  setGitLabReviewDecision: (payload) => ipcRenderer.invoke("gitlab:pull-request:review-decision", payload),
  rerunGitLabCheck: (prKey, checkItem) => ipcRenderer.invoke("gitlab:rerun-check", prKey, checkItem),
  cancelGitLabCheck: (prKey, checkItem) => ipcRenderer.invoke("gitlab:cancel-check", prKey, checkItem),
  readGitLabJobLog: (payload) => ipcRenderer.invoke("gitlab:job-log", payload),
  gitlabListRemoteBranches: (payload) => ipcRenderer.invoke("gitlab:list-remote-branches", payload),
  gitlabCreatePullRequest: (payload) => ipcRenderer.invoke("gitlab:create-pull-request", payload),
  gitlabQuickFixListRepos: (payload) => ipcRenderer.invoke("gitlab:quickfix:list-repos", payload),
  gitlabQuickFixListBranches: (payload) => ipcRenderer.invoke("gitlab:quickfix:list-branches", payload),
  gitlabQuickFixCreate: (payload) => invokeJira("gitlab:quickfix:create", payload),
  listGitLabProjectPipelines: (payload) => ipcRenderer.invoke("gitlab:project-pipelines:list", payload),
  listGitLabProjectPipelineProjects: (payload) => ipcRenderer.invoke("gitlab:project-pipelines:projects", payload),
  getGitLabProjectPipeline: (payload) => ipcRenderer.invoke("gitlab:project-pipelines:detail", payload),
  listGitLabProjectPipelineRefs: (payload) => ipcRenderer.invoke("gitlab:project-pipelines:refs", payload),
  readGitLabProjectJobLog: (payload) => ipcRenderer.invoke("gitlab:project-pipelines:job-log", payload),
  runGitLabProjectPipeline: (payload) => ipcRenderer.invoke("gitlab:project-pipelines:run", payload),
  retryGitLabProjectPipeline: (payload) => ipcRenderer.invoke("gitlab:project-pipelines:retry", payload),
  cancelGitLabProjectPipeline: (payload) => ipcRenderer.invoke("gitlab:project-pipelines:cancel", payload),
  listGitLabIssueProjects: (payload) => ipcRenderer.invoke("gitlab:list-issue-projects", payload),
  listGitLabIssueAssignees: (payload) => ipcRenderer.invoke("gitlab:list-issue-assignees", payload),
  searchGitLabIssues: (payload) => ipcRenderer.invoke("gitlab:search-issues", payload),
  getGitLabIssueDetail: (payload) => ipcRenderer.invoke("gitlab:get-issue-detail", payload),
  createGitLabIssue: (payload) => ipcRenderer.invoke("gitlab:create-issue", payload),
  updateGitLabIssue: (payload) => ipcRenderer.invoke("gitlab:update-issue", payload),
  commentGitLabIssue: (payload) => ipcRenderer.invoke("gitlab:comment-issue", payload),
  uploadGitLabIssueAttachment: (payload) => ipcRenderer.invoke("gitlab:upload-issue-attachment", payload),
  setGitLabIssueStatus: (payload) => ipcRenderer.invoke("gitlab:set-issue-status", payload),
  linkGitLabIssueToWorkspace: (payload) => ipcRenderer.invoke("gitlab:issue-link-workspace", payload),
  unlinkGitLabIssueFromWorkspace: (payload) => ipcRenderer.invoke("gitlab:issue-unlink-workspace", payload),
  gitProviderForRemote: (payload) => ipcRenderer.invoke("git:provider-for-remote", payload),
  verifyTelegramConnection: (connection) => ipcRenderer.invoke("telegram:verify-connection", connection),
  detectTelegramChats: (connection) => ipcRenderer.invoke("telegram:detect-chats", connection),
  updateTelegramPreferences: (preferences) => ipcRenderer.invoke("telegram:update-preferences", preferences),
  saveTelegramConnection: (connection) => ipcRenderer.invoke("telegram:save-connection", connection),
  deleteTelegramConnection: (connectionId) => ipcRenderer.invoke("telegram:delete-connection", connectionId),
  refreshTelegram: () => ipcRenderer.invoke("telegram:refresh"),
  getAccountState: () => ipcRenderer.invoke("account:state"),
  accountBeginSignIn: (payload) => ipcRenderer.invoke("account:sign-in:start", payload),
  accountRetryOnlineBootstrap: () => ipcRenderer.invoke("account:online-bootstrap:retry"),
  accountCancelOnlineBootstrap: () => ipcRenderer.invoke("account:online-bootstrap:cancel"),
  accountConfirmSignIn: () => ipcRenderer.invoke("account:sign-in:confirm"),
  accountResendSignIn: () => ipcRenderer.invoke("account:sign-in:resend"),
  accountCancelSignIn: () => ipcRenderer.invoke("account:sign-in:cancel"),
  accountReleaseSignInFlow: () => ipcRenderer.invoke("account:sign-in:release"),
  accountSubmitSignInLink: (payload) => ipcRenderer.invoke("account:sign-in:link", payload),
  accountChangeLoginEmail: (payload) => ipcRenderer.invoke("account:change-email", payload),
  accountClearPendingEmailChange: () => ipcRenderer.invoke("account:change-email:clear"),
  accountDismissOwnerEmailNotice: () => ipcRenderer.invoke("account:owner-email-notice:dismiss"),
  accountDismissRecoveryRefused: (payload) => ipcRenderer.invoke("account:recovery-refused:dismiss", payload),
  accountEnrolInstallation: (payload) => ipcRenderer.invoke("account:enrol", payload),
  accountStartTrial: () => ipcRenderer.invoke("account:start-trial"),
  accountRefreshOverview: () => ipcRenderer.invoke("account:refresh"),
  accountOpenCheckout: (payload) => ipcRenderer.invoke("account:checkout", payload),
  accountCopyCheckoutUrl: (payload) => ipcRenderer.invoke("account:checkout:copy", payload),
  accountOpenBillingPortal: () => ipcRenderer.invoke("account:portal"),
  accountRevoke: (payload) => ipcRenderer.invoke("account:revoke", payload),
  accountAcknowledgeNotice: (payload) => ipcRenderer.invoke("account:notice-ack", payload),
  accountSignOut: (payload) => ipcRenderer.invoke("account:sign-out", payload),
  accountDelete: (payload) => ipcRenderer.invoke("account:delete", payload),
  accountSubmitDiagnostics: (payload) => ipcRenderer.invoke("account:diagnostics:submit", payload ?? {}),
  accountExportDiagnostics: (payload) => ipcRenderer.invoke("account:diagnostics:export", payload ?? {}),
  createMobilePairingInvitation: (options) => ipcRenderer.invoke("mobile:pairing:create", options),
  cancelMobilePairingInvitation: () => ipcRenderer.invoke("mobile:pairing:cancel"),
  listMobileDevices: () => ipcRenderer.invoke("mobile:device:list"),
  renameMobileDevice: (payload) => ipcRenderer.invoke("mobile:device:rename", payload),
  revokeMobileDevice: (deviceId) => ipcRenderer.invoke("mobile:device:revoke", deviceId),
  forgetMobileDevice: (deviceId) => ipcRenderer.invoke("mobile:device:forget", deviceId),
  approveMobileDevice: (deviceId, sas) => ipcRenderer.invoke("mobile:device:approve", deviceId, sas),
  rejectMobileDevice: (payload) => ipcRenderer.invoke("mobile:device:reject", payload),
  listMobileDevicesAwaitingApproval: () => ipcRenderer.invoke("mobile:device:awaiting-approval"),
  updateMobileDeviceAllowlist: (payload) => ipcRenderer.invoke("mobile:device:update-allowlist", payload),
  setMobileDeviceRemoteUiPaused: (payload) => ipcRenderer.invoke("mobile:device:set-remote-ui-paused", payload),
  setMobileEnabled: (enabled) => ipcRenderer.invoke("mobile:set-enabled", enabled),
  setMobileRelayEnabled: (enabled) => ipcRenderer.invoke("mobile:relay:set-enabled", enabled),
  setMobileRelayRequireE2e: (requireE2e) => ipcRenderer.invoke("mobile:relay:set-require-e2e", requireE2e),
  getMobileRelayStatus: () => ipcRenderer.invoke("mobile:relay:status"),
  refreshMobileConnectionHealth: () => ipcRenderer.invoke("mobile:refresh"),
  sendMobileTestPush: (deviceId) => ipcRenderer.invoke("mobile:test-push", deviceId),
  queryMobileAuditLog: (filters) => ipcRenderer.invoke("mobile:audit-log:query", filters),
  regenerateRemoteToken: () => ipcRenderer.invoke("remote:token:regenerate"),
  listRemoteSessions: () => ipcRenderer.invoke("remote:sessions:list"),
  revokeRemoteSessions: (payload) => ipcRenderer.invoke("remote:sessions:revoke", payload),
  configureClaudeHook: () => ipcRenderer.invoke("claude-hook:configure"),
  removeClaudeHook: () => ipcRenderer.invoke("claude-hook:remove"),
  getClaudeHookStatus: () => ipcRenderer.invoke("claude-hook:status"),
  testClaudeHook: () => ipcRenderer.invoke("claude-hook:test"),
  configureGeminiHook: () => ipcRenderer.invoke("gemini-hook:configure"),
  removeGeminiHook: () => ipcRenderer.invoke("gemini-hook:remove"),
  getGeminiHookStatus: () => ipcRenderer.invoke("gemini-hook:status"),
  testGeminiHook: () => ipcRenderer.invoke("gemini-hook:test"),
  configureCodexHook: () => ipcRenderer.invoke("codex-hook:configure"),
  removeCodexHook: () => ipcRenderer.invoke("codex-hook:remove"),
  getCodexHookStatus: () => ipcRenderer.invoke("codex-hook:status"),
  testCodexHook: () => ipcRenderer.invoke("codex-hook:test"),
  configureCopilotHook: () => ipcRenderer.invoke("copilot-hook:configure"),
  removeCopilotHook: () => ipcRenderer.invoke("copilot-hook:remove"),
  getCopilotHookStatus: () => ipcRenderer.invoke("copilot-hook:status"),
  testCopilotHook: () => ipcRenderer.invoke("copilot-hook:test"),
  configureOpencodeHook: () => ipcRenderer.invoke("opencode-hook:configure"),
  removeOpencodeHook: () => ipcRenderer.invoke("opencode-hook:remove"),
  getOpencodeHookStatus: () => ipcRenderer.invoke("opencode-hook:status"),
  testOpencodeHook: () => ipcRenderer.invoke("opencode-hook:test"),
  getNotificationMetrics: () => ipcRenderer.invoke("notifications:metrics"),
  createAutomation: (payload) => ipcRenderer.invoke("automation:create", payload),
  updateAutomation: (payload) => ipcRenderer.invoke("automation:update", payload),
  setAutomationEnabled: (payload) => ipcRenderer.invoke("automation:set-enabled", payload),
  runAutomationNow: (payload) => ipcRenderer.invoke("automation:run-now", payload),
  stopAutomationRun: (payload) => ipcRenderer.invoke("automation:stop-run", payload),
  listAutomationRuns: (payload) => ipcRenderer.invoke("automation:runs", payload),
  deleteAutomationRuns: (payload) => ipcRenderer.invoke("automation:delete-runs", payload),
  getAutomationRunResult: (payload) => ipcRenderer.invoke("automation:run-result", payload),
  setAutomationsPaused: (payload) => ipcRenderer.invoke("automation:set-paused", payload),
  // Task runner
  recheckClaude: () => ipcRenderer.invoke("task:recheck-claude"),
  checkProviders: () => ipcRenderer.invoke("task:check-providers"),
  checkIsGitRepo: (cwd) => ipcRenderer.invoke("task:check-git-repo", cwd),
  probeDirectory: (cwd) => ipcRenderer.invoke("fs:probe-directory", cwd),
  createTaskWorkspace: (payload) => invokeJira("task:create-workspace", payload),
  startTask: (payload) => invokeJira("task:start", payload),
  stopTask: (payload) => ipcRenderer.invoke("task:stop", payload),
  pauseTask: (payload) => ipcRenderer.invoke("task:pause", payload),
  resumeTask: (payload) => ipcRenderer.invoke("task:resume", payload),
  resetTask: (payload) => ipcRenderer.invoke("task:reset", payload),
  rejectTaskVerdict: (payload) => ipcRenderer.invoke("task:reject-verdict", payload),
  resendTaskInstruction: (payload) => ipcRenderer.invoke("task:resend-instruction", payload),
  updateTaskDescription: (payload) => ipcRenderer.invoke("task:update-description", payload),
  updateTaskSettings: (payload) => ipcRenderer.invoke("task:update-settings", payload),
  resolveTaskRecovery: (decisions) => ipcRenderer.invoke("task-recovery:resolve", decisions),
  getTaskStatus: (workspaceId) => ipcRenderer.invoke("task:status", workspaceId),
  createCompanionTask: (payload) => ipcRenderer.invoke("task:create-companion", payload),
  answerCompanionTask: (payload) => ipcRenderer.invoke("task:answer-companion", payload),
  refreshTunnel: () => ipcRenderer.invoke("tunnel:refresh"),
  createCloudflareTunnel: () => ipcRenderer.invoke("tunnel:create"),
  stopCloudflareTunnel: () => ipcRenderer.invoke("tunnel:stop"),
  restartTerminal: (sessionId, options) => ipcRenderer.invoke("terminal:restart", sessionId, options),
  closeTerminal: (sessionId) => ipcRenderer.invoke("terminal:close", sessionId),
  getTerminalReplay: (sessionId) => ipcRenderer.invoke("terminal:replay", { sessionId }),
  listLocalDevServers: () => ipcRenderer.invoke("terminal:local-dev-ports"),
  refreshDocker: () => ipcRenderer.invoke("docker:refresh"),
  dockerLogsOpen: (payload) => ipcRenderer.invoke("docker:logs:open", payload),
  dockerLogsUpdate: (payload) => ipcRenderer.invoke("docker:logs:update", payload),
  dockerLogsClose: (payload) => ipcRenderer.invoke("docker:logs:close", payload),
  dockerComposeAction: (payload) => ipcRenderer.invoke("docker:compose-action", payload),
  dockerInspect: (payload) => ipcRenderer.invoke("docker:inspect", payload),
  dockerTop: (payload) => ipcRenderer.invoke("docker:top", payload),
  dockerStats: (payload) => ipcRenderer.invoke("docker:stats", payload),
  dockerShellOpen: (payload) => ipcRenderer.invoke("docker:shell:open", payload),
  dockerShellWrite: (payload) => ipcRenderer.invoke("docker:shell:write", payload),
  dockerShellResize: (payload) => ipcRenderer.invoke("docker:shell:resize", payload),
  dockerShellClose: (payload) => ipcRenderer.invoke("docker:shell:close", payload),
  dockerImageInspect: (payload) => ipcRenderer.invoke("docker:image:inspect", payload),
  dockerVolumeInspect: (payload) => ipcRenderer.invoke("docker:volume:inspect", payload),
  dockerNetworkInspect: (payload) => ipcRenderer.invoke("docker:network:inspect", payload),
  dockerImageRemove: (payload) => ipcRenderer.invoke("docker:image:remove", payload),
  dockerVolumeRemove: (payload) => ipcRenderer.invoke("docker:volume:remove", payload),
  dockerNetworkRemove: (payload) => ipcRenderer.invoke("docker:network:remove", payload),
  dockerImagePull: (payload) => ipcRenderer.invoke("docker:image:pull", payload),
  dockerImagePrune: (payload) => ipcRenderer.invoke("docker:image:prune", payload),
  dockerVolumePrune: (payload) => ipcRenderer.invoke("docker:volume:prune", payload),
  dockerNetworkPrune: (payload) => ipcRenderer.invoke("docker:network:prune", payload),
  dockerBuilderPrune: (payload) => ipcRenderer.invoke("docker:builder:prune", payload),
  dockerSystemDf: (payload) => ipcRenderer.invoke("docker:system:df", payload),
  dockerVolumeList: (payload) => ipcRenderer.invoke("docker:volume:list", payload),
  dockerVolumeRead: (payload) => ipcRenderer.invoke("docker:volume:read", payload),
  onDockerLogsWrite: (handler) => ipcRenderer.on("docker:logs:write", (_event, payload) => handler(payload)),
  onDockerLogsClose: (handler) => ipcRenderer.on("docker:logs:close", (_event, payload) => handler(payload)),
  onDockerShellData: (handler) => ipcRenderer.on("docker:shell:data", (_event, payload) => handler(payload)),
  onDockerShellClose: (handler) => ipcRenderer.on("docker:shell:close", (_event, payload) => handler(payload)),
  refreshGit: (projectId, options) => ipcRenderer.invoke("git:refresh", { projectId, ...options }),
  gitInterest: (payload) => ipcRenderer.invoke("git:interest", payload),
  gitFetch: (payload) => ipcRenderer.invoke("git:fetch", payload),
  gitPull: (payload) => ipcRenderer.invoke("git:pull", payload),
  gitPush: (payload) => ipcRenderer.invoke("git:push", payload),
  gitCheckoutBranch: (payload) => ipcRenderer.invoke("git:checkout-branch", payload),
  gitCreateBranch: (payload) => ipcRenderer.invoke("git:create-branch", payload),
  gitMergeIntoCurrent: (payload) => ipcRenderer.invoke("git:merge-into-current", payload),
  gitRebaseOnto: (payload) => ipcRenderer.invoke("git:rebase-onto", payload),
  gitCherryPick: (payload) => ipcRenderer.invoke("git:cherry-pick", payload),
  gitSquashCommits: (payload) => ipcRenderer.invoke("git:squash-commits", payload),
  gitContinueOperation: (payload) => ipcRenderer.invoke("git:continue", payload),
  gitAbortOperation: (payload) => ipcRenderer.invoke("git:abort", payload),
  gitDiffPreview: (payload) => ipcRenderer.invoke("git:diff-preview", payload),
  gitWorktreeCleanupPlan: (payload) => ipcRenderer.invoke("git:worktree-cleanup-plan", payload),
  gitWorktreeCleanup: (payload) => ipcRenderer.invoke("git:worktree-cleanup", payload),
  gitUnmergedWorktrees: () => ipcRenderer.invoke("git:unmerged-worktrees"),
  gitWorktreePlan: (payload) => ipcRenderer.invoke("git:worktree-plan", payload),
  gitWorktreeStatuses: (payload) => ipcRenderer.invoke("git:worktree-statuses", payload),
  gitWorktreeIntegrate: (payload) => ipcRenderer.invoke("git:worktree-integrate", payload),
  gitTaskResult: (payload) => ipcRenderer.invoke("git:task-result", payload),
  gitCompareBranch: (payload) => ipcRenderer.invoke("git:compare-branch", payload),
  gitMergeCurrentIntoBase: (payload) => ipcRenderer.invoke("git:merge-into-base", payload),
  gitRemoveWorktree: (payload) => ipcRenderer.invoke("git:remove-worktree", payload),
  gitCommitAll: (payload) => ipcRenderer.invoke("git:commit-all", payload),
  gitStageFile: (payload) => ipcRenderer.invoke("git:stage-file", payload),
  gitStageHunk: (payload) => ipcRenderer.invoke("git:stage-hunk", payload),
  gitUnstageFile: (payload) => ipcRenderer.invoke("git:unstage-file", payload),
  gitCommitStaged: (payload) => ipcRenderer.invoke("git:commit-staged", payload),
  gitStash: (payload) => ipcRenderer.invoke("git:stash", payload),
  gitStashPop: (payload) => ipcRenderer.invoke("git:stash-pop", payload),
  gitListStashes: (payload) => ipcRenderer.invoke("git:stash-list", payload),
  gitStashFiles: (payload) => ipcRenderer.invoke("git:stash-files", payload),
  gitStashFileDiff: (payload) => ipcRenderer.invoke("git:stash-file-diff", payload),
  gitStashApply: (payload) => ipcRenderer.invoke("git:stash-apply", payload),
  gitStashDrop: (payload) => ipcRenderer.invoke("git:stash-drop", payload),
  gitStashBranch: (payload) => ipcRenderer.invoke("git:stash-branch", payload),
  gitStashExport: (payload) => ipcRenderer.invoke("git:stash-export", payload),
  gitStashImport: (payload) => ipcRenderer.invoke("git:stash-import", payload),
  gitCommitDiff: (payload) => ipcRenderer.invoke("git:commit-diff", payload),
  gitCommitInfo: (payload) => ipcRenderer.invoke("git:commit-info", payload),
  gitLogPage: (payload) => ipcRenderer.invoke("git:log-page", payload),
  gitListTags: (payload) => ipcRenderer.invoke("git:list-tags", payload),
  gitCreateTag: (payload) => ipcRenderer.invoke("git:create-tag", payload),
  gitDeleteTag: (payload) => ipcRenderer.invoke("git:delete-tag", payload),
  gitPushTag: (payload) => ipcRenderer.invoke("git:push-tag", payload),
  gitPushAllTags: (payload) => ipcRenderer.invoke("git:push-all-tags", payload),
  gitDeleteRemoteTag: (payload) => ipcRenderer.invoke("git:delete-remote-tag", payload),
  gitForcePushWithLease: (payload) => ipcRenderer.invoke("git:force-push-with-lease", payload),
  gitListBranches: (payload) => ipcRenderer.invoke("git:list-branches", payload),
  gitDeleteBranch: (payload) => ipcRenderer.invoke("git:delete-branch", payload),
  gitDeleteRemoteBranch: (payload) => ipcRenderer.invoke("git:delete-remote-branch", payload),
  gitRenameBranch: (payload) => ipcRenderer.invoke("git:rename-branch", payload),
  gitCheckoutRemoteBranch: (payload) => ipcRenderer.invoke("git:checkout-remote-branch", payload),
  gitLogGraph: (payload) => ipcRenderer.invoke("git:log-graph", payload),
  gitSkipCommit: (payload) => ipcRenderer.invoke("git:skip-commit", payload),
  gitListConflicts: (payload) => ipcRenderer.invoke("git:list-conflicts", payload),
  gitConflictDetail: (payload) => ipcRenderer.invoke("git:conflict-detail", payload),
  gitResolveConflict: (payload) => ipcRenderer.invoke("git:resolve-conflict", payload),
  gitUnresolveConflict: (payload) => ipcRenderer.invoke("git:unresolve-conflict", payload),
  dockerAction: (payload) => ipcRenderer.invoke("docker:action", payload),
  openDockerSession: (payload) => ipcRenderer.invoke("docker:open-session", payload),
  openLazydockerSession: (payload) => ipcRenderer.invoke("docker:open-lazydocker", payload),
  openLazygitSession: (payload) => ipcRenderer.invoke("git:open-lazygit", payload),
  createWorktree: (payload) => ipcRenderer.invoke("git:create-worktree", payload),
  previewWorktreePath: (payload) => ipcRenderer.invoke("git:preview-worktree-path", payload),
  listPlugins: () => ipcRenderer.invoke("plugins:list"),
  getPluginWorkspaceTemplate: (pluginId) => ipcRenderer.invoke("plugins:workspace-template", pluginId),
  saveProfile: (profile) => ipcRenderer.invoke("profile:save", profile),
  deleteProfile: (profileId, options) => ipcRenderer.invoke("profile:delete", profileId, options),
  activateProfile: (profileId) => ipcRenderer.invoke("profile:activate", profileId),
  getWindowId: () => startupWindowId || ipcRenderer.invoke("window:get-id"),
  focusWindow: () => ipcRenderer.invoke("window:focus-current"),
  createWindow: (profileId, options) => ipcRenderer.invoke("window:create", profileId, options),
  closeWindow: () => ipcRenderer.invoke("window:close"),
  respondConfirmClose: (confirmed) => ipcRenderer.invoke("window:confirm-close-response", confirmed),
  openDiffPopout: (payload) => ipcRenderer.invoke("diff:popout:open", payload),
  getDiffPopoutInit: () => ipcRenderer.invoke("diff:popout:get-init"),
  openFilePopout: (payload) => ipcRenderer.invoke("file:popout:open", payload),
  getFilePopoutInit: () => ipcRenderer.invoke("file:popout:get-init"),
  getPathForDroppedFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || "";
    } catch {
      return "";
    }
  },
  openNotePopout: (target) => ipcRenderer.invoke("notes:popout:open", target),
  getNotePopoutInit: () => ipcRenderer.invoke("notes:popout:get-init"),
  openJiraIssuePopout: (payload) => invokeJira("jira:issue:popout", payload),
  getJiraIssuePopoutInit: () => invokeJira("jira:issue:popout:get-init"),
  onNewWindowShortcut: (handler) => ipcRenderer.on("shortcut:new-window", () => handler()),
  onMenuAction: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, action: Parameters<typeof handler>[0]) => handler(action);
    ipcRenderer.on("shortcut:menu", listener);
    return () => {
      ipcRenderer.removeListener("shortcut:menu", listener);
    };
  },
  onWindowVisibility: (handler) => ipcRenderer.on("window:visibility", (_event, payload) => handler(payload)),
  onConfirmCloseRequest: (handler) =>
    ipcRenderer.on("window:confirm-close-request", (_event, payload) => handler(payload)),
  commanderParent: (root, drive) => ipcRenderer.invoke("commander:parent", root, drive),
  commanderSftpCopy: (payload) => invokeSshFile("ssh-file:commander-copy", payload),
  commanderForgetFolders: () => ipcRenderer.invoke("commander:forget-folders"),
  fileSearch: (p) => ipcRenderer.invoke("file:search", p),
  fileContentSearch: (p) => ipcRenderer.invoke("file:content-search", p),
  fileList: (p) => ipcRenderer.invoke("file:list", p),
  fileTree: (p) => ipcRenderer.invoke("file:tree", p),
  filePreview: (p) => ipcRenderer.invoke("file:preview", p),
  fileRead: (p) => ipcRenderer.invoke("file:read", p),
  fileReadChunk: (p) => ipcRenderer.invoke("file:read-chunk", p),
  fileUpload: (p) => ipcRenderer.invoke("file:upload", p),
  fileWrite: (p) => ipcRenderer.invoke("file:write", p),
  attachmentList: (p) => ipcRenderer.invoke("attachment:list", p),
  attachmentListAll: () => ipcRenderer.invoke("attachment:list-all"),
  attachmentDelete: (p) => ipcRenderer.invoke("attachment:delete", p),
  attachmentUploadBegin: (p) => ipcRenderer.invoke("attachment:upload:begin", p),
  attachmentUploadChunk: (p) => ipcRenderer.invoke("attachment:upload:chunk", p),
  attachmentUploadFinish: (p) => ipcRenderer.invoke("attachment:upload:finish", p),
  attachmentUploadCancel: (p) => ipcRenderer.invoke("attachment:upload:cancel", p),
  attachmentRead: (p) => ipcRenderer.invoke("attachment:read", p),
  fileCreateFile: (p) => ipcRenderer.invoke("file:create-file", p),
  fileCreateDir: (p) => ipcRenderer.invoke("file:create-dir", p),
  fileRename: (p) => ipcRenderer.invoke("file:rename", p),
  fileDelete: (p) => ipcRenderer.invoke("file:delete", p),
  fileGitIgnore: (p) => ipcRenderer.invoke("file:git-ignore", p),
  fileMove: (p) => ipcRenderer.invoke("file:move", p),
  fileCopy: (p) => ipcRenderer.invoke("file:copy", p),
  fileOpenInExplorer: (p) => ipcRenderer.invoke("file:open-in-explorer", p),
  fileClipboardCopy: (p) => ipcRenderer.invoke("file:clipboard-copy", p),
  fileOpenInEditor: (p) => ipcRenderer.invoke("file:open-in-editor", p),
  fileInfo: (p) => ipcRenderer.invoke("file:info", p),
  fileGitStatus: (p) => ipcRenderer.invoke("file:git-status", p),
  fileGitRefs: (p) => ipcRenderer.invoke("file:git-refs", p),
  fileGitDiff: (p) => ipcRenderer.invoke("file:git-diff", p),
  fileCommitFiles: (p) => ipcRenderer.invoke("file:commit-files", p),
  fileCommitDiff: (p) => ipcRenderer.invoke("file:commit-diff", p),
  browseDirectory: (defaultPath) => ipcRenderer.invoke("dialog:browse-directory", defaultPath),
  browsePaths: (options) => ipcRenderer.invoke("dialog:browse-paths", options),
  sshFileRealpath: (payload) => invokeSshFile("ssh-file:realpath", payload),
  sshFileList: (payload) => invokeSshFile("ssh-file:list", payload),
  sshFilePreview: (payload) => invokeSshFile("ssh-file:preview", payload),
  sshFileSaveText: (payload) => invokeSshFile("ssh-file:save-text", payload),
  sshFileMkdir: (payload) => invokeSshFile("ssh-file:mkdir", payload),
  sshFilePasteImage: (payload) => invokeSshFile("ssh-file:paste-image", payload),
  sshFileRename: (payload) => invokeSshFile("ssh-file:rename", payload),
  sshFileDelete: (payload) => invokeSshFile("ssh-file:delete", payload),
  sshFileUpload: (payload) => invokeSshFile("ssh-file:upload", payload),
  sshFileDownload: (payload) => invokeSshFile("ssh-file:download", payload),
  sshFileTransferCancel: (payload) => invokeSshFile("ssh-file:transfer-cancel", payload),
  onSshFileTransferProgress: (handler) =>
    ipcRenderer.on("ssh-file:transfer-progress", (_event, payload) => handler(payload)),
  onSshFileTransferFinished: (handler) =>
    ipcRenderer.on("ssh-file:transfer-finished", (_event, payload) => handler(payload)),
  browseFile: (options) => ipcRenderer.invoke("dialog:browse-file", options),
  saveFile: (options) => ipcRenderer.invoke("dialog:save-file", options),
  resizeTerminal: (sessionId, size) => ipcRenderer.send("terminal:resize", sessionId, size),
  writeTerminal: (sessionId, data, originWorkspaceId, pointerArrival, replyToSeq) =>
    ipcRenderer.send("terminal:input", sessionId, data, originWorkspaceId, pointerArrival, replyToSeq),
  submitTerminal: (sessionId, text, originWorkspaceId) =>
    ipcRenderer.send("terminal:submit", sessionId, text, originWorkspaceId),
  readAgentUsage: (sessionId, forceRefresh) => ipcRenderer.invoke("agent-usage:read", sessionId, forceRefresh),
  addUsageAccountProfile: (provider, candidateId) =>
    ipcRenderer.invoke("agent-usage:add-profile", provider, candidateId),
  removeUsageAccountProfile: (id) => ipcRenderer.invoke("agent-usage:remove-profile", id),
  updateAgentUsageSettings: (patch) => ipcRenderer.invoke("agent-usage:settings:update", patch),
  listAgentConversations: () => ipcRenderer.invoke("agent-conversations:list"),
  listUsageHistorySeries: () => ipcRenderer.invoke("agent-usage:history:series"),
  queryUsageHistory: (query) => ipcRenderer.invoke("agent-usage:history:query", query),
  openUsageHistory: () => ipcRenderer.invoke("agent-usage:history:open"),
  getPerformanceSnapshot: () => ipcRenderer.invoke("perf:get-snapshot"),
  captureRendererCpuProfile: () => ipcRenderer.invoke("perf:capture-cpu-profile"),
  revealCpuProfile: (filePath) => ipcRenderer.invoke("perf:reveal-cpu-profile", filePath),
  onStateUpdated: (handler) => ipcRenderer.on("state:updated", (_event, payload) => handler(payload)),
  onAccountUpdated: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => handler(payload as AccountUiState);
    ipcRenderer.on("account:updated", listener);
    return () => ipcRenderer.removeListener("account:updated", listener);
  },
  onTerminalData: (handler) => ipcRenderer.on("terminal:data", (_event, payload) => handler(payload)),
  onTerminalExit: (handler) => ipcRenderer.on("terminal:exit", (_event, payload) => handler(payload)),
  onGitPushProgress: (handler) => ipcRenderer.on("git:push-progress", (_event, payload) => handler(payload)),
  onSshAuthPrompt: (handler) => ipcRenderer.on("ssh:auth-prompt", (_event, payload) => handler(payload)),
  onSshAuthPromptCancel: (handler) => ipcRenderer.on("ssh:auth-prompt-cancel", (_event, payload) => handler(payload)),
  onSshHostKeyChange: (handler) => ipcRenderer.on("ssh:host-key-change", (_event, payload) => handler(payload)),
  onSshState: (handler) => ipcRenderer.on("ssh:state", (_event, payload) => handler(payload)),
  onSshConnectionState: (handler) => ipcRenderer.on("ssh:connection-state", (_event, payload) => handler(payload)),
  onSshTestState: (handler) => ipcRenderer.on("ssh:test:state", (_event, payload) => handler(payload)),
  onSshKeyTransferState: (handler) => ipcRenderer.on("ssh:key-transfer:state", (_event, payload) => handler(payload)),
  onNotificationTargetRemoved: (handler) =>
    ipcRenderer.on("notification:target-removed", (_event, payload) => handler(payload)),
  onApprovalRecorded: (handler) => ipcRenderer.on("approval:recorded", (_event, payload) => handler(payload)),
  onReviewGitOperation: (handler) => ipcRenderer.on("review-git:operation", (_event, payload) => handler(payload)),
  startReviewGitOperation: (payload) => ipcRenderer.invoke("review-git:start", payload),
  prepareReviewPrAction: (payload) => ipcRenderer.invoke("review-pr-action:prepare", payload),
  confirmReviewPrAction: (payload) => ipcRenderer.invoke("review-pr-action:confirm", payload),
  startPullRequestReview: (payload) => ipcRenderer.invoke("review:start", payload),
  trustReviewFolder: (payload) => ipcRenderer.invoke("review:trust-folder", payload),
  startReviewAgentPreparation: (payload) => ipcRenderer.invoke("review:agent-prepare", payload),
  stopReviewAgentPreparation: (payload) => ipcRenderer.invoke("review:agent-prepare:stop", payload),
  onAzureClosedPrCleanupFinished: (handler) =>
    ipcRenderer.on("azure:closed-pr-cleanup:finished", (_event, payload) => handler(payload)),
  onClosedPrCleanupFinished: (handler) =>
    ipcRenderer.on("closed-pr-cleanup:finished", (_event, payload) => handler(payload)),
  onSandboxDenied: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => handler(payload);
    ipcRenderer.on("sandbox:denied", listener);
    return () => ipcRenderer.removeListener("sandbox:denied", listener);
  },
  onPeersUpdated: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => handler(payload);
    ipcRenderer.on("peers:updated", listener);
    return () => ipcRenderer.removeListener("peers:updated", listener);
  },
  onPeerPairingProgress: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => handler(payload);
    ipcRenderer.on("peers:pairing-progress", listener);
    return () => ipcRenderer.removeListener("peers:pairing-progress", listener);
  },
  onPeerAttachmentCopyFinished: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => handler(payload);
    ipcRenderer.on("attachment:peer-copy-finished", listener);
    return () => ipcRenderer.removeListener("attachment:peer-copy-finished", listener);
  },
  onPeerAttachmentCopyProgress: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => handler(payload);
    ipcRenderer.on("attachment:peer-copy-progress", listener);
    return () => ipcRenderer.removeListener("attachment:peer-copy-progress", listener);
  },
  onPeerHostNoteChanged: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => handler(payload);
    ipcRenderer.on("sidebar-notes:host-note-changed", listener);
    return () => ipcRenderer.removeListener("sidebar-notes:host-note-changed", listener);
  },
  onPeerPairingRetrying: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => handler(payload as never);
    ipcRenderer.on("peers:pairing-retrying", listener);
    return () => ipcRenderer.removeListener("peers:pairing-retrying", listener);
  },
  onPeerPairingResult: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => handler(payload as never);
    ipcRenderer.on("peers:pairing-result", listener);
    return () => ipcRenderer.removeListener("peers:pairing-result", listener);
  },
  onPeerWsState: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => handler(payload as never);
    ipcRenderer.on("peer:ws:state", listener);
    return () => ipcRenderer.removeListener("peer:ws:state", listener);
  },
  onPeerWsMessage: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, data: unknown) => handler(data as string);
    ipcRenderer.on("peer:ws:message", listener);
    return () => ipcRenderer.removeListener("peer:ws:message", listener);
  },
  onSandboxDeniedSettled: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => handler(payload);
    ipcRenderer.on("sandbox:denied-settled", listener);
    return () => ipcRenderer.removeListener("sandbox:denied-settled", listener);
  },
  onAutomationRunFinished: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => handler(payload);
    ipcRenderer.on("automation:run-finished", listener);
    return () => ipcRenderer.removeListener("automation:run-finished", listener);
  },
  onOperationFinished: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => handler(payload);
    ipcRenderer.on("operation:finished", listener);
    return () => ipcRenderer.removeListener("operation:finished", listener);
  },
  onMobileStatus: (handler) => ipcRenderer.on("mobile:status", (_event, payload) => handler(payload)),
  onMobileSessionStarted: (handler) => ipcRenderer.on("mobile:session-started", (_event, payload) => handler(payload)),
  onRemoteAuthFailures: (handler) => ipcRenderer.on("remote:auth-failures", (_event, payload) => handler(payload)),
  onMobilePairingProgress: (handler) =>
    ipcRenderer.on("mobile:pairing-progress", (_event, payload) => handler(payload)),
  onMobileDeviceRevoked: (handler) => ipcRenderer.on("mobile:device-revoked", (_event, payload) => handler(payload)),
  // --- SSH actions ---
  sshCapabilitiesGet: (payload?: { refresh?: boolean }) => ipcRenderer.invoke("ssh:capabilities:get", payload),
  sshHostsList: () => ipcRenderer.invoke("ssh:hosts:list"),
  sshHostsCreate: (payload) => ipcRenderer.invoke("ssh:hosts:create", payload),
  sshHostsUpdate: (payload) => ipcRenderer.invoke("ssh:hosts:update", payload),
  sshHostsDelete: (payload) => ipcRenderer.invoke("ssh:hosts:delete", payload),
  sshHostsDuplicate: (payload) => ipcRenderer.invoke("ssh:hosts:duplicate", payload),
  sshHostsTest: (payload) => ipcRenderer.invoke("ssh:hosts:test", payload),
  sshTestStart: (payload) => ipcRenderer.invoke("ssh:test:start", payload),
  sshTestStop: (payload) => ipcRenderer.invoke("ssh:test:stop", payload),
  sshTmuxList: (payload) => ipcRenderer.invoke("ssh:tmux:list", payload),
  sshTmuxPreview: (payload) => ipcRenderer.invoke("ssh:tmux:preview", payload),
  sshTmuxCancel: (payload) => ipcRenderer.invoke("ssh:tmux:cancel", payload),
  sshKeysRename: (payload) => ipcRenderer.invoke("ssh:keys:rename", payload),
  sshKeysTransferStart: (payload) => ipcRenderer.invoke("ssh:keys:transfer:start", payload),
  sshKeysTransferStop: (payload) => ipcRenderer.invoke("ssh:keys:transfer:stop", payload),
  sshKeysList: () => ipcRenderer.invoke("ssh:keys:list"),
  sshKeysImport: (payload) => ipcRenderer.invoke("ssh:keys:import", payload),
  sshKeysGenerate: (payload) => ipcRenderer.invoke("ssh:keys:generate", payload),
  sshKeysDelete: (payload) => ipcRenderer.invoke("ssh:keys:delete", payload),
  sshCertsList: () => ipcRenderer.invoke("ssh:certs:list"),
  sshCertsImport: (payload) => ipcRenderer.invoke("ssh:certs:import", payload),
  sshCertsDelete: (payload) => ipcRenderer.invoke("ssh:certs:delete", payload),
  sshAuthAnswer: (payload) => ipcRenderer.invoke("ssh:auth:answer", payload),
  sshAuthCancel: (payload) => ipcRenderer.invoke("ssh:auth:cancel", payload),
  sshHostKeyAccept: (payload) => ipcRenderer.invoke("ssh:host-key:accept", payload),
  sshHostKeyReject: (payload) => ipcRenderer.invoke("ssh:host-key:reject", payload),
  sshConfigPreview: (payload) => ipcRenderer.invoke("ssh:config:preview", payload),
  sshConfigImport: (payload) => ipcRenderer.invoke("ssh:config:import", payload),
  sshKnownHostsImport: (payload) => ipcRenderer.invoke("ssh:known-hosts:import", payload),
  startupFlags,
  logRenderer: (level, message, meta) => {
    // Fire-and-forget; the main handler validates and never throws back.
    try {
      ipcRenderer.send("log:renderer", level, message, meta);
    } catch {
      // If IPC is torn down (window closing) we silently drop the entry —
      // this is a logger, it must never break the caller.
    }
  },
} satisfies StridetermAPI);

// Tag <body> with the host platform so CSS can target macOS-only chrome
// (the hiddenInset traffic-light cutout that needs sidebar header padding).
// Win/Linux get matching classes for symmetry; the renderer reads them via
// `document.body.classList`. preload runs in an isolated context but shares
// the renderer DOM, so listening for DOMContentLoaded here is the standard
// way to mutate <body> before app code mounts.
window.addEventListener("DOMContentLoaded", () => {
  document.body.classList.add(`platform-${process.platform}`);
});

// No API is exposed to page scripts for registering global shortcuts.
if (process.platform === "darwin" && startupWindowId) {
  const focusedList = () =>
    document.hasFocus() &&
    document.activeElement?.matches("[data-active-files] .fc") &&
    !document.querySelector('[aria-modal="true"], dialog[open], .context-menu');
  let active = false;
  function updateListFocus() {
    const next = !!focusedList();
    if (next === active) return;
    active = next;
    ipcRenderer.send("commander:list-focus", next);
  }
  window.addEventListener("blur", () => {
    if (!active) return;
    active = false;
    ipcRenderer.send("commander:list-focus", false);
  });
  for (const type of ["focus", "focusin", "focusout"])
    window.addEventListener(type, () => queueMicrotask(updateListFocus));
  ipcRenderer.on("commander:folder-key", () => {
    if (focusedList())
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "F7",
          code: "F7",
          bubbles: true,
          cancelable: true,
        }),
      );
  });
}
