import type { GitHubReviewHistoryResult } from "../electron/shared/github-review-history.js";
import type { GitLabReviewHistoryResult } from "../electron/shared/gitlab-review-history.js";
import type {
  GitLabMergeRequestPreview,
  GitLabMergeRequestSearchResult,
} from "../electron/shared/gitlab-merge-request-discovery.js";
import type { GitHubActionsCatalogResult, GitHubActionsJobLog } from "../electron/shared/github-actions-catalog.js";
import {
  prepareReviewPrActionResultSchema,
  REVIEW_PR_MERGE_METHODS_CAPABILITY,
} from "../electron/shared/review-pr-actions.js";
import type {
  GitHubClosedPullRequests,
  GitHubPullRequestLookup,
  GitHubPullRequestSearchResult,
} from "../electron/shared/github-pr-lookup.js";
import type { GitHubProjectBoard } from "../electron/shared/github-project.js";
import type { GitHubIssueFilterOptions, GitHubIssueSearchResult } from "../electron/shared/github-issue.js";
import type { GitHubIssueAttachmentResult } from "../electron/shared/github-issue-attachments.js";
import type { GitHubCheckDetail } from "../electron/shared/github-check-detail.js";
import type { AutomationRunFinished } from "../electron/shared/automation-events-channel.js";
import type {
  StridetermAPI,
  StatePayload,
  TerminalSize,
  TerminalDataPayload,
  TerminalReplayPayload,
  TerminalExitPayload,
  GitPushProgressPayload,
  TerminalReplayClaim,
} from "../electron/shared/ipc-bridge.js";
import type { InstallationNote, SidebarNote, SidebarNotes } from "../electron/shared/sidebar-notes.js";
import type { SshFileListing, SshFileTransferStarted } from "../electron/shared/ssh-file-events.js";
import type { RecoveryResult } from "../electron/shared/types/state.js";
import type { JiraWorkspaceViewsState } from "../electron/shared/types/jira-workspace-views.js";
import type {
  AzureClosedPrCleanupStarted,
  ReviewGitStarted,
  ReviewPrActionConfirmationResult,
} from "../electron/shared/types/ipc-results.js";
import type { SshFileTransferFinished, SshFileTransferProgress } from "../electron/shared/ssh-file-events.js";
import type { ReviewGitOperationEvent } from "../electron/shared/review-git-events.js";
import type { AzureClosedPrCleanupFinished } from "../electron/shared/azure-closed-pr-cleanup-events.js";
import type { ClosedPrCleanupFinished } from "../electron/shared/closed-pr-cleanup-events.js";
import type { OperationFinished } from "../electron/shared/operation-events.js";
import type {
  JiraWriteConfirmationDto,
  JiraWriteInvokeResultDto,
  ReviewGitStart,
  StartReviewAgentPreparation,
  WsGitInterest,
} from "../electron/backend/ipc-schemas.js";
import {
  startPullRequestReviewSchema,
  TRUST_REVIEW_FOLDER_ROUTE,
  trustReviewFolderSchema,
  type StartPullRequestReviewInput,
  type StartPullRequestReviewResult,
  type TrustReviewFolderInput,
} from "../electron/shared/pull-request-review.js";
import {
  startPipelineAgentSchema,
  type StartPipelineAgentInput,
  type StartPipelineAgentResult,
} from "../electron/shared/pipeline-agent.js";
import {
  AGENT_HANDOFF_OPTIONS_ROUTE,
  agentHandoffOptionsSchema,
  START_AGENT_HANDOFF_ROUTE,
  startAgentHandoffSchema,
  type AgentHandoffOptions,
  type AgentHandoffOptionsInput,
  type StartAgentHandoffInput,
  type StartAgentHandoffResult,
} from "../electron/shared/agent-handoff.js";
import {
  developmentBatchSchema,
  type DevelopmentBatchInput,
  type DevelopmentBatchReceipt,
  startIssueDevelopmentSchema,
  type StartIssueDevelopmentInput,
  type StartIssueDevelopmentResult,
} from "../electron/shared/issue-development.js";
import {
  startJiraDevelopmentSchema,
  type StartJiraDevelopmentInput,
  type StartJiraDevelopmentResult,
} from "../electron/shared/jira-development.js";
import type {
  SshAuthRequest,
  SshAuthPromptCancel,
  SshConnectionState,
  SshKey,
  SshKeyTransferState,
} from "../electron/shared/types/ssh.js";
import type { SshRuntimeCapabilities } from "../electron/shared/ssh-connection.js";
import type { ApprovalRecorded } from "../electron/shared/approval-events.js";
import type { NotificationTargetRemoved } from "../electron/shared/notification-lifecycle.js";
import type { AgentUsage } from "../electron/shared/agent-usage.js";
import {
  normalizeAttachmentList,
  parseAttachmentRead,
  parseAttachmentRecord,
  parseOk,
  parseUploadBegin,
  parseUploadChunk,
} from "./attachments.js";
import type { FileUploadResult } from "../electron/shared/file-upload.js";
import { fileReadChunkResultSchema } from "../electron/shared/file-download.js";
import type {
  CoreState,
  Handler,
  ConnectionStatePayload,
  RemoteRequestIssue,
  SshTestStatePayload,
  ResourceDetail,
  ResourceInvalidate,
  Transport,
  CallableTransport,
  RemoteIssueOptions,
  RemoteError,
  RemoteTransportShared,
  EventHub,
} from "./transport-types.js";
import type { createRemoteFetch } from "./transport-remote-fetch.js";
import { detailEndpointFor } from "./transport-electron.js";
import {
  type RemoteSocket,
  type RemoteTransportIo,
  SOCKET_CONNECTING,
  SOCKET_OPEN,
  parsePeerDirectoryListing,
} from "./transport-remote-io.js";

/** What the remote transport's methods need from `createRemoteTransport`, which keeps the connection state. */
export interface RemoteMethodsCtx extends ReturnType<typeof createRemoteFetch> {
  io: RemoteTransportIo;
  nativeShell: boolean;
  mobileHost: { postMessage?: (message: string) => void } | undefined;
  listeners: EventHub;
  shared: RemoteTransportShared;
  desiredGitInterests: Map<string, Omit<WsGitInterest, "type">>;
  emitConnectionState: (payload: ConnectionStatePayload) => void;
  createRemoteIssue: (options?: RemoteIssueOptions) => RemoteError;
  sendTerminalSubscribe: (socket: RemoteSocket, replay?: string[]) => void;
  noteTerminalReplayParsed: (sessionId: string) => void;
  noteCoreRevision: (state: unknown) => void;
  scheduleReconnect: (error: RemoteError, code?: number) => void;
  connectWebSocket: () => void;
  suspendTransport: () => void;
}

export function createRemoteMethods(ctx: RemoteMethodsCtx): Transport {
  const {
    nativeShell,
    listeners,
    mobileHost,
    io,
    shared,
    desiredGitInterests,
    emitConnectionState,
    createRemoteIssue,
    sendTerminalSubscribe,
    noteTerminalReplayParsed,
    noteCoreRevision,
    scheduleReconnect,
    connectWebSocket,
    suspendTransport,
    fetchJson,
    browseDirectory,
    send,
  } = ctx;

  /** Append defined filter values as query params, so a read stays a GET. */
  function withQuery(pathname: string, filters?: Record<string, unknown>): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters || {})) {
      if (value === undefined || value === null || value === "") continue;
      params.set(key, String(value));
    }
    const query = params.toString();
    return query ? `${pathname}?${query}` : pathname;
  }

  return {
    isRemote: true,
    hasNativeShell: nativeShell,
    suspendConnection: suspendTransport,
    /**
     * Manual state refresh. Fetches /api/state from the server and emits
     * the result through the standard stateUpdated listeners, same as a
     * reconnect would. Used by the mobile pull-to-refresh gesture (swipe
     * up at end of terminal) and by any future "refresh" UI affordance.
     *
     * Also kicks the WebSocket if it isn't currently OPEN — a refresh
     * gesture is the strongest user-initiated "something looks wrong"
     * signal we get, so we use it to push reconnect along instead of
     * waiting for the next heartbeat / visibility probe.
     *
     * Failures are swallowed: fetchJson already emitted a connection-
     * issue state, and the close → reconnect path will recover. Nothing
     * more to do at this layer.
     */
    refresh: async (): Promise<void> => {
      // A suspended transport does not reconnect, and a manual refresh is not an exception to that —
      // `scheduleReconnect` and `probeAfterResume` already make the same check before they reach the
      // socket. This is the third door. Pull-to-refresh is precisely the gesture a person makes at a
      // screen that has gone quiet, which after a 401 is every screen, so without this each pull
      // opened a socket the server was always going to reject: exactly the traffic `sessionLost`
      // exists to stop, only hand-cranked.
      if (shared.suspended) return;
      const current = shared.ws;
      if (!current) {
        connectWebSocket();
      } else if (current.readyState !== SOCKET_OPEN && current.readyState !== SOCKET_CONNECTING) {
        // CLOSED/CLOSING: schedule a reconnect if one isn't already queued.
        if (!shared.reconnectTimer) {
          const error = createRemoteIssue({ kind: "ws-closed", rawMessage: "Manual refresh requested" });
          scheduleReconnect(error);
        }
      }
      try {
        const payload = (await fetchJson("/api/state")) as CoreState;
        noteCoreRevision(payload);
        emitConnectionState({ connected: true, message: "" });
        listeners.stateUpdated.forEach((handler) => handler(payload));
      } catch {
        // fetchJson already emitted a connection-issue state; the resume
        // probe / reconnect path will recover. Nothing more to do here.
      }
    },
    openExternal: (url: string) => {
      const nextUrl = String(url || "").trim();
      if (!nextUrl) {
        return Promise.resolve();
      }
      window.open(nextUrl, "_blank", "noopener,noreferrer");
      return Promise.resolve();
    },
    ...(mobileHost && typeof mobileHost.postMessage === "function" ? { browseDirectory } : {}),
    ...(nativeShell
      ? {
          listHostDirectories: async (payload: { path: string }) =>
            parsePeerDirectoryListing(await fetchJson("/api/peer/fs/list", payload)),
        }
      : {}),
    getState: async () => {
      const state = (await fetchJson("/api/state")) as CoreState;
      noteCoreRevision(state);
      return state;
    },
    // Read-only for every remote viewer (browser, paired desktop, phone). Account management stays
    // desktop-only and has no remote method.
    readAgentUsage: async (sessionId?: string): Promise<AgentUsage[]> =>
      (await fetchJson("/api/agent-usage/read", sessionId ? { sessionId } : {}, {
        // A refusal (revoked phone, profile change) is shown by the Usage panel itself.
        emitConnectionState: false,
      })) as AgentUsage[],
    attachmentList: async (payload) => normalizeAttachmentList(await fetchJson("/api/attachment/list", payload)),
    attachmentDelete: async (payload) => {
      const result = await fetchJson("/api/attachment/delete", payload);
      if (!result || typeof result !== "object" || (result as { ok?: unknown }).ok !== true) {
        throw new Error("Invalid attachment delete response");
      }
      return { ok: true };
    },
    attachmentUploadBegin: async (payload) =>
      parseUploadBegin(await fetchJson("/api/attachment/upload/begin", payload)),
    attachmentUploadChunk: async (payload) =>
      parseUploadChunk(await fetchJson("/api/attachment/upload/chunk", payload)),
    attachmentUploadFinish: async (payload) =>
      parseAttachmentRecord(await fetchJson("/api/attachment/upload/finish", payload)),
    attachmentUploadCancel: async (payload) => parseOk(await fetchJson("/api/attachment/upload/cancel", payload)),
    attachmentRead: async (payload) => parseAttachmentRead(await fetchJson("/api/attachment/read", payload)),
    activateProject: (projectId) => fetchJson("/api/project/activate", { projectId }),
    activateSession: (sessionId) => {
      // sessionId format is "workspaceId:panelId" — derive workspaceId from it.
      const workspaceId = String(sessionId || "").split(":")[0];
      return fetchJson("/api/remote-client/session/activate", { workspaceId, sessionId });
    },
    setWorkspaceUIState: (workspaceId, uiState) => fetchJson("/api/workspace/set-ui-state", { workspaceId, uiState }),
    enableWorkspaceGrid: (layout, workspaceIds) => fetchJson("/api/workspace-grid/enable", { layout, workspaceIds }),
    disableWorkspaceGrid: () => fetchJson("/api/workspace-grid/disable", {}),
    setGridLayout: (layout) => fetchJson("/api/workspace-grid/set-layout", { layout }),
    setGridCell: (cellIndex, workspaceId) => fetchJson("/api/workspace-grid/set-cell", { cellIndex, workspaceId }),
    swapGridCells: (a, b) => fetchJson("/api/workspace-grid/swap-cells", { a, b }),
    syncAttentionContext: (payload) => fetchJson("/api/attention/sync", payload),
    clearAllAttention: () => fetchJson("/api/attention/clear-all", {}),
    clearAlertForSession: (sessionId, options) =>
      fetchJson("/api/attention/clear-session", {
        sessionId,
        dismissed: options?.dismissed === true,
        ...(typeof options?.expectedAlertId === "string" ? { expectedAlertId: options.expectedAlertId } : {}),
      }),
    listSidebarNotes: async (scope) => (await fetchJson("/api/sidebar-notes/list", scope)) as SidebarNotes,
    saveSidebarNote: async (note) => (await fetchJson("/api/sidebar-notes/save", note)) as SidebarNote,
    undoSidebarNote: async (note) => (await fetchJson("/api/sidebar-notes/undo", note)) as SidebarNote,
    deleteSidebarNote: async (note) => {
      await fetchJson("/api/sidebar-notes/delete", note);
    },
    setSidebarNoteColor: async (note) => (await fetchJson("/api/sidebar-notes/set-color", note)) as SidebarNote,
    getInstallationNote: async () => (await fetchJson("/api/sidebar-notes/installation/get", {})) as InstallationNote,
    saveInstallationNote: async (note) =>
      (await fetchJson("/api/sidebar-notes/installation/save", note)) as InstallationNote,
    undoInstallationNote: async (note) =>
      (await fetchJson("/api/sidebar-notes/installation/undo", note)) as InstallationNote,
    saveWorkspace: (workspace) => fetchJson("/api/workspace/save", { workspace }),
    saveProject: (project) => fetchJson("/api/project/save", { project }),
    deleteWorkspace: (workspaceId, options) => fetchJson("/api/workspace/delete", { workspaceId, ...options }),
    deleteProject: (projectId) => fetchJson("/api/project/delete", { projectId }),
    reorderWorkspaces: (workspaceIds) => fetchJson("/api/workspace/reorder", { workspaceIds }),
    reorderProjects: (projectIds) => fetchJson("/api/project/reorder", { projectIds }),
    updateSettings: (settings) => fetchJson("/api/settings/update", { settings }),
    configureClaudeHook: () => fetchJson("/api/claude-hook/configure", {}),
    removeClaudeHook: () => fetchJson("/api/claude-hook/remove", {}),
    getClaudeHookStatus: () => fetchJson("/api/claude-hook/status", {}),
    testClaudeHook: () => fetchJson("/api/claude-hook/test", {}),
    configureGeminiHook: () => fetchJson("/api/gemini-hook/configure", {}),
    removeGeminiHook: () => fetchJson("/api/gemini-hook/remove", {}),
    getGeminiHookStatus: () => fetchJson("/api/gemini-hook/status", {}),
    testGeminiHook: () => fetchJson("/api/gemini-hook/test", {}),
    configureCodexHook: () => fetchJson("/api/codex-hook/configure", {}),
    removeCodexHook: () => fetchJson("/api/codex-hook/remove", {}),
    getCodexHookStatus: () => fetchJson("/api/codex-hook/status", {}),
    testCodexHook: () => fetchJson("/api/codex-hook/test", {}),
    configureCopilotHook: () => fetchJson("/api/copilot-hook/configure", {}),
    removeCopilotHook: () => fetchJson("/api/copilot-hook/remove", {}),
    getCopilotHookStatus: () => fetchJson("/api/copilot-hook/status", {}),
    testCopilotHook: () => fetchJson("/api/copilot-hook/test", {}),
    configureOpencodeHook: () => fetchJson("/api/opencode-hook/configure", {}),
    removeOpencodeHook: () => fetchJson("/api/opencode-hook/remove", {}),
    getOpencodeHookStatus: () => fetchJson("/api/opencode-hook/status", {}),
    testOpencodeHook: () => fetchJson("/api/opencode-hook/test", {}),
    checkCommand: (command) => fetchJson("/api/check-command", { command }),
    createAutomation: (payload) => fetchJson("/api/automation/create", payload),
    updateAutomation: (payload) => fetchJson("/api/automation/update", payload),
    setAutomationEnabled: (payload) => fetchJson("/api/automation/set-enabled", payload),
    runAutomationNow: (payload) => fetchJson("/api/automation/run-now", payload),
    stopAutomationRun: (payload) => fetchJson("/api/automation/stop-run", payload),
    listAutomationRuns: (payload) => fetchJson("/api/automation/runs", payload),
    deleteAutomationRuns: (payload) =>
      fetchJson("/api/automation/delete-runs", payload) as Promise<{ deleted: number }>,
    getAutomationRunResult: (payload) => fetchJson("/api/automation/run-result", payload),
    setAutomationsPaused: (payload) => fetchJson("/api/automation/set-paused", payload),
    // Task runner
    recheckClaude: () => fetchJson("/api/task/recheck-claude", {}),
    checkProviders: () => fetchJson("/api/task/check-providers", {}),
    checkIsGitRepo: (cwd) => fetchJson("/api/task/check-git-repo", { cwd }),
    probeDirectory: (cwd) => fetchJson("/api/fs/probe-directory", { cwd }),
    createTaskWorkspace: (payload) => fetchJson("/api/task/create", payload),
    startTask: (payload) => fetchJson("/api/task/start", payload),
    stopTask: (payload) => fetchJson("/api/task/stop", payload),
    pauseTask: (payload) => fetchJson("/api/task/pause", payload),
    resumeTask: (payload) => fetchJson("/api/task/resume", payload),
    resetTask: (payload) => fetchJson("/api/task/reset", payload),
    rejectTaskVerdict: (payload) => fetchJson("/api/task/reject-verdict", payload),
    resendTaskInstruction: (payload) => fetchJson("/api/task/resend-instruction", payload),
    updateTaskSettings: (payload) =>
      fetchJson("/api/task/update-settings", payload) as ReturnType<NonNullable<StridetermAPI["updateTaskSettings"]>>,
    updateTaskDescription: (payload) => fetchJson("/api/task/update-description", payload),
    resolveTaskRecovery: (decisions) =>
      fetchJson("/api/task-recovery/resolve", decisions) as Promise<RecoveryResult<StatePayload>>,
    getTaskStatus: (workspaceId) => fetchJson("/api/task/status", { workspaceId }),
    createCompanionTask: (payload) => fetchJson("/api/task/create-companion", payload),
    answerCompanionTask: (payload) => fetchJson("/api/task/answer-companion", payload),
    getTerminalReplay: (sessionId) =>
      fetchJson("/api/terminal/replay", { sessionId }) as Promise<TerminalReplayPayload>,
    verifyAzureConnection: (connection) => fetchJson("/api/azure/verify-connection", { connection }),
    saveAzureConnection: (connection) => fetchJson("/api/azure/save-connection", { connection }),
    deleteAzureConnection: (connectionId) => fetchJson("/api/azure/delete-connection", { connectionId }),
    refreshAzure: () => fetchJson("/api/azure/refresh", {}),
    cleanupAzureClosedPullRequests: (parentWorkspaceId) =>
      fetchJson("/api/azure/workspace/cleanup-closed-prs", {
        parentWorkspaceId,
      }) as Promise<AzureClosedPrCleanupStarted>,
    startReviewGitOperation: (payload: ReviewGitStart) =>
      fetchJson("/api/review-git/start", payload) as Promise<ReviewGitStarted>,
    sshFileRealpath: (payload) => fetchJson("/api/ssh-file/realpath", payload) as Promise<{ path: string }>,
    sshFileList: (payload) => fetchJson("/api/ssh-file/list", payload) as Promise<SshFileListing>,
    sshFileMkdir: (payload) => fetchJson("/api/ssh-file/mkdir", payload) as Promise<{ ok: true }>,
    sshFileRename: (payload) => fetchJson("/api/ssh-file/rename", payload) as Promise<{ ok: true }>,
    sshFileDelete: (payload) => fetchJson("/api/ssh-file/delete", payload) as Promise<{ deleted: number }>,
    sshFileUpload: (payload) => fetchJson("/api/ssh-file/upload", payload) as Promise<SshFileTransferStarted>,
    sshFileDownload: (payload) => fetchJson("/api/ssh-file/download", payload) as Promise<SshFileTransferStarted>,
    sshFileTransferCancel: (payload) => fetchJson("/api/ssh-file/transfer-cancel", payload) as Promise<{ ok: true }>,
    prepareReviewPrAction: async (payload: Parameters<NonNullable<StridetermAPI["prepareReviewPrAction"]>>[0]) => {
      try {
        return prepareReviewPrActionResultSchema.parse(
          await fetchJson("/api/review-pr-action/prepare", payload, {
            capabilities: [REVIEW_PR_MERGE_METHODS_CAPABILITY],
          }),
        );
      } catch (error) {
        if ((error as Partial<RemoteError>)?.statusCode === 404) {
          throw new Error("The connected host does not support preparing pull request actions.", { cause: error });
        }
        throw error;
      }
    },
    confirmReviewPrAction: (payload: {
      proposalId: string;
      approved: boolean;
      includeReviewReceipt?: true;
      reviewReceiptRequestId?: string;
    }) => fetchJson("/api/review-pr-action/confirm", payload) as Promise<ReviewPrActionConfirmationResult>,
    startPullRequestReview: (payload: StartPullRequestReviewInput) =>
      fetchJson(
        "/api/review/start",
        startPullRequestReviewSchema.parse(payload),
      ) as Promise<StartPullRequestReviewResult>,
    trustReviewFolder: (payload: TrustReviewFolderInput) =>
      fetchJson(TRUST_REVIEW_FOLDER_ROUTE, trustReviewFolderSchema.parse(payload)) as Promise<{ trusted: true }>,
    startReviewAgentPreparation: (payload: StartReviewAgentPreparation) =>
      fetchJson("/api/review/agent-prepare", payload) as Promise<{ operationId: string }>,
    stopReviewAgentPreparation: (payload: { operationId?: string; sessionId?: string }) =>
      fetchJson("/api/review/agent-prepare/stop", payload) as Promise<{ ok: boolean }>,
    queryAzureAuditLog: (filters) => fetchJson("/api/azure/audit-log/query", filters),
    getAzureAuditStats: (filters) => fetchJson("/api/azure/audit-log/stats", filters),
    // Read-only, hence remote-reachable — unlike the setting that produces the
    // entries, which `sanitizeSettingsFromRemote` refuses to let a remote
    // client write. Query filters ride as URL params so this stays a GET.
    queryApprovalAuditLog: (filters) => fetchJson(withQuery("/api/approvals/audit-log", filters)),
    getApprovalAuditStats: (filters) => fetchJson(withQuery("/api/approvals/audit-log/stats", filters)),
    markAzurePullRequestSeen: (prKey) => fetchJson("/api/azure/pull-request/seen", { prKey }),
    openAzurePullRequest: (payload) => fetchJson("/api/azure/pull-request/open", payload),
    commentAzurePullRequest: (payload) => fetchJson("/api/azure/pull-request/comment", payload),
    createReviewBridgeDraftComment: (payload) => fetchJson("/api/review-bridge/draft-comment/create", payload),
    saveReviewBridgeDraft: (payload) => fetchJson("/api/review-bridge/draft/save", payload),
    deleteReviewBridgeDraft: (payload) => fetchJson("/api/review-bridge/draft/delete", payload),
    queueReviewBridgeDraft: (payload) => fetchJson("/api/review-bridge/draft/queue", payload),
    deleteReviewBridgeComment: (payload) => fetchJson("/api/review-bridge/comment/delete", payload),
    replyWithCodeChanges: (payload) => fetchJson("/api/review-bridge/comment/reply-with-changes", payload),
    resetAgentPrompts: () => fetchJson("/api/review-bridge/agent-prompt/reset", {}),
    syncReviewBridgePullRequest: (payload) => fetchJson("/api/review-bridge/pull-request/sync", payload),
    updateAzureThreadStatus: (payload) => fetchJson("/api/azure/pull-request/thread-status", payload),
    ensureJiraWorkspace: () => fetchJson("/api/jira/ensure-workspace", {}),
    buildJiraOwnIssuesQuery: (payload) =>
      fetchJson("/api/jira/own-issues-query", payload) as Promise<{ jql: string; identityLabel: string }>,
    verifyJiraOwnIdentity: (payload) => fetchJson("/api/jira/own-identity/verify", payload),
    setJiraOwnIdentity: (payload) => fetchJson("/api/jira/own-identity/set", payload),
    getJiraRecentSearches: (payload) => fetchJson("/api/jira/recent-searches", payload),
    getJiraWorkspaceViews: (payload) =>
      fetchJson("/api/jira/workspace-views/get", payload) as Promise<JiraWorkspaceViewsState>,
    getJiraWorkspaceProjectScope: (payload) =>
      fetchJson("/api/jira/workspace-project-scope/get", payload) as Promise<string[] | null>,
    setJiraWorkspaceProjectScope: (payload) =>
      fetchJson("/api/jira/workspace-project-scope/set", payload) as Promise<string[] | null>,
    saveJiraWorkspaceView: (payload) =>
      fetchJson("/api/jira/workspace-views/save", payload) as Promise<JiraWorkspaceViewsState>,
    renameJiraWorkspaceView: (payload) =>
      fetchJson("/api/jira/workspace-views/rename", payload) as Promise<JiraWorkspaceViewsState>,
    reorderJiraWorkspaceViews: (payload) =>
      fetchJson("/api/jira/workspace-views/reorder", payload) as Promise<JiraWorkspaceViewsState>,
    removeJiraWorkspaceView: (payload) =>
      fetchJson("/api/jira/workspace-views/remove", payload) as Promise<JiraWorkspaceViewsState>,
    setJiraWorkspaceActiveView: (payload) =>
      fetchJson("/api/jira/workspace-views/active", payload) as Promise<JiraWorkspaceViewsState>,
    refreshJiraWorkspaceViews: (payload) =>
      fetchJson("/api/jira/workspace-views/refresh", payload) as Promise<JiraWorkspaceViewsState>,
    rememberJiraSearch: (payload) => fetchJson("/api/jira/recent-searches/remember", payload),
    getJiraRecentIssues: (payload) => fetchJson("/api/jira/recent-issues", payload),
    rememberJiraIssueViewed: (payload) => fetchJson("/api/jira/recent-issues/viewed", payload),
    listJiraConnections: () => fetchJson("/api/jira/connections", {}),
    nudgeJiraPolling: () => fetchJson("/api/jira/polling/nudge", {}) as Promise<{ nudged: number }>,
    getJiraMyIssues: (payload) => fetchJson("/api/jira/my-issues", payload),
    listJiraProjects: (connectionId) => fetchJson("/api/jira/projects", { connectionId }),
    listJiraQueries: (connectionId) => fetchJson("/api/jira/queries", { connectionId }),
    searchJiraIssues: (payload) => fetchJson("/api/jira/search", payload),
    getJiraIssue: (payload) => fetchJson("/api/jira/issue", payload),
    listJiraComments: (payload) =>
      fetchJson("/api/jira/comments", { connectionId: payload.ref.connectionId, issueId: payload.ref.issueId }),
    getJiraAttachmentContent: async (payload) => {
      const result = (await fetchJson("/api/jira/attachment/content", payload)) as {
        mediaType: string;
        base64: string;
      };
      const binary = atob(result.base64);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      return { mediaType: result.mediaType, bytes };
    },
    listJiraBoards: (connectionId) => fetchJson("/api/jira/boards", { connectionId }),
    searchJiraBoards: (payload) => fetchJson("/api/jira/boards/search", payload),
    getJiraBoardView: (payload) => fetchJson("/api/jira/board-view", payload),
    listJiraBoardQuickFilters: (payload) => fetchJson("/api/jira/board-quick-filters", payload),
    searchJiraUsers: (payload) => fetchJson("/api/jira/users/search", payload),
    listJiraTransitions: (payload) => fetchJson("/api/jira/transitions", payload),
    previewJiraWrite: (payload) => fetchJson("/api/jira/write/preview", payload) as Promise<JiraWriteConfirmationDto>,
    executeJiraWrite: (payload) => fetchJson("/api/jira/write/execute", payload) as Promise<JiraWriteInvokeResultDto>,
    getJiraWriteHistory: (payload) => fetchJson("/api/jira/write/history", payload),
    reconcileJiraWrite: (journalId) =>
      fetchJson("/api/jira/write/reconcile", { journalId }) as ReturnType<
        NonNullable<CallableTransport["reconcileJiraWrite"]>
      >,
    voteAzurePullRequest: (payload) => fetchJson("/api/azure/pull-request/vote", payload),
    azureCreatePullRequest: (payload) => fetchJson("/api/azure/create-pull-request", payload),
    azureListRemoteBranches: (payload) => fetchJson("/api/azure/list-remote-branches", payload),
    azureQuickFixListProjects: (payload) => fetchJson("/api/azure/quickfix/list-projects", payload),
    azureQuickFixListRepositories: (payload) => fetchJson("/api/azure/quickfix/list-repositories", payload),
    azureQuickFixListBranches: (payload) => fetchJson("/api/azure/quickfix/list-branches", payload),
    azureQuickFixCreate: (payload) => fetchJson("/api/azure/quickfix/create", payload),
    rerunAzureCheck: (prKey, checkItem) => fetchJson("/api/azure/rerun-check", { prKey, checkItem }),
    listAzurePipelines: (payload) => fetchJson("/api/azure/pipelines/list", payload),
    listAzurePipelineRuns: (payload) => fetchJson("/api/azure/pipelines/runs", payload),
    getAzurePipelineRunSeed: (payload) => fetchJson("/api/azure/pipelines/run-seed", payload),
    getAzurePipelineRunParameters: (payload) => fetchJson("/api/azure/pipelines/run-parameters", payload),
    getAzurePipelineRefs: (payload) => fetchJson("/api/azure/pipelines/refs", payload),
    getAzurePipelineCommits: (payload) => fetchJson("/api/azure/pipelines/commits", payload),
    runAzurePipeline: (payload) => fetchJson("/api/azure/pipelines/run", payload),
    getAzurePipelineRunStatus: (payload) => fetchJson("/api/azure/pipelines/run-status", payload),
    cancelAzureBuild: (payload) => fetchJson("/api/azure/pipelines/cancel", payload),
    getAzureBuildLog: (payload) => fetchJson("/api/azure/pipelines/build-log", payload),
    getAzurePipelineRunDetail: (payload) => fetchJson("/api/azure/pipelines/run-detail", payload),
    startAzurePipelineAgent: (payload: StartPipelineAgentInput) =>
      fetchJson(
        "/api/azure/pipelines/agent-start",
        startPipelineAgentSchema.parse(payload),
      ) as Promise<StartPipelineAgentResult>,
    startAgentHandoff: (input: StartAgentHandoffInput) =>
      fetchJson(START_AGENT_HANDOFF_ROUTE, startAgentHandoffSchema.parse(input)) as Promise<StartAgentHandoffResult>,
    getAgentHandoffOptions: (input: AgentHandoffOptionsInput) =>
      fetchJson(AGENT_HANDOFF_OPTIONS_ROUTE, agentHandoffOptionsSchema.parse(input)) as Promise<AgentHandoffOptions>,
    developmentBatch: (payload: DevelopmentBatchInput) =>
      fetchJson(
        "/api/issue/development/batch",
        developmentBatchSchema.parse(payload),
      ) as Promise<DevelopmentBatchReceipt>,
    startIssueDevelopment: (payload: StartIssueDevelopmentInput) =>
      fetchJson(
        "/api/issue/development/start",
        startIssueDevelopmentSchema.parse(payload),
      ) as Promise<StartIssueDevelopmentResult>,
    startJiraDevelopment: (payload: StartJiraDevelopmentInput) =>
      fetchJson(
        "/api/jira/development/start",
        startJiraDevelopmentSchema.parse(payload),
      ) as Promise<StartJiraDevelopmentResult>,
    verifyGitHubConnection: (connection) => fetchJson("/api/github/verify-connection", { connection }),
    saveGitHubConnection: (connection) => fetchJson("/api/github/save-connection", { connection }),
    deleteGitHubConnection: (connectionId) => fetchJson("/api/github/delete-connection", { connectionId }),
    refreshGitHub: () => fetchJson("/api/github/refresh", {}),
    queryGitHubAuditLog: (filters) => fetchJson("/api/github/audit-log/query", filters),
    getGitHubAuditStats: (filters) => fetchJson("/api/github/audit-log/stats", filters),
    markGitHubPullRequestSeen: (prKey) => fetchJson("/api/github/pull-request/seen", { prKey }),
    openGitHubPullRequest: (payload) => fetchJson("/api/github/pull-request/open", payload),
    commentGitHubPullRequest: (payload) => fetchJson("/api/github/pull-request/comment", payload),
    submitGitHubPullRequestReview: (payload) => fetchJson("/api/github/pull-request/review", payload),
    lookupGitHubPullRequest: (payload, signal) =>
      fetchJson("/api/github/pull-request-lookup", payload, { signal }) as Promise<GitHubPullRequestLookup>,
    getGitHubActionsJobLog: (payload, signal) =>
      fetchJson("/api/github/actions-job-log", payload, { signal }) as Promise<GitHubActionsJobLog>,
    getGitHubActionsCatalog: (payload) =>
      fetchJson("/api/github/actions-catalog", payload) as Promise<GitHubActionsCatalogResult>,
    searchGitHubPullRequests: (payload) =>
      fetchJson("/api/github/pull-request-search", payload) as Promise<GitHubPullRequestSearchResult>,
    listGitHubClosedPullRequests: (payload) =>
      fetchJson("/api/github/closed-pull-requests", payload) as Promise<GitHubClosedPullRequests>,
    getGitHubProjectBoard: (payload, signal) =>
      fetchJson("/api/github/project-board", payload, { signal }) as Promise<GitHubProjectBoard>,
    searchGitHubIssues: (payload, signal) =>
      fetchJson("/api/github/issue-search", payload, { signal }) as Promise<GitHubIssueSearchResult>,
    githubIssueFilterOptions: (payload) =>
      fetchJson("/api/github/issue-filter-options", payload) as Promise<GitHubIssueFilterOptions>,
    getGitHubIssueAttachment: (payload) =>
      fetchJson("/api/github/issue-attachment", payload) as Promise<GitHubIssueAttachmentResult>,
    createGitHubIssue: (payload) =>
      fetchJson("/api/github/issues/create", payload) as ReturnType<NonNullable<StridetermAPI["createGitHubIssue"]>>,
    updateGitHubIssue: (payload) =>
      fetchJson("/api/github/issues/update", payload) as ReturnType<NonNullable<StridetermAPI["updateGitHubIssue"]>>,
    setGitHubIssueStatus: (payload) =>
      fetchJson("/api/github/issues/status", payload) as ReturnType<NonNullable<StridetermAPI["setGitHubIssueStatus"]>>,
    runGitHubActionsCommand: (payload) =>
      fetchJson("/api/github/actions-command", payload) as ReturnType<
        NonNullable<StridetermAPI["runGitHubActionsCommand"]>
      >,
    githubUpdatePullRequestLabels: (payload) =>
      fetchJson("/api/github/pull-requests/labels", payload) as ReturnType<
        NonNullable<StridetermAPI["githubUpdatePullRequestLabels"]>
      >,
    githubUpdatePullRequestAssignees: (payload) =>
      fetchJson("/api/github/pull-requests/assignees", payload) as ReturnType<
        NonNullable<StridetermAPI["githubUpdatePullRequestAssignees"]>
      >,
    githubRequestPullRequestReviewer: (payload) =>
      fetchJson("/api/github/pull-requests/request-reviewer", payload) as ReturnType<
        NonNullable<StridetermAPI["githubRequestPullRequestReviewer"]>
      >,
    setGitHubPullRequestFollow: (payload) =>
      fetchJson("/api/github/pull-requests/follow", payload) as ReturnType<
        NonNullable<StridetermAPI["setGitHubPullRequestFollow"]>
      >,
    updateGitLabIssue: (payload) =>
      fetchJson("/api/gitlab/issues/update", payload) as ReturnType<NonNullable<StridetermAPI["updateGitLabIssue"]>>,
    setGitLabIssueStatus: (payload) =>
      fetchJson("/api/gitlab/issues/status", payload) as ReturnType<NonNullable<StridetermAPI["setGitLabIssueStatus"]>>,
    runGitLabProjectPipeline: (payload) =>
      fetchJson("/api/gitlab/project-pipelines/run", payload) as ReturnType<
        NonNullable<StridetermAPI["runGitLabProjectPipeline"]>
      >,
    retryGitLabProjectPipeline: (payload) =>
      fetchJson("/api/gitlab/project-pipelines/retry", payload) as ReturnType<
        NonNullable<StridetermAPI["retryGitLabProjectPipeline"]>
      >,
    cancelGitLabProjectPipeline: (payload) =>
      fetchJson("/api/gitlab/project-pipelines/cancel", payload) as ReturnType<
        NonNullable<StridetermAPI["cancelGitLabProjectPipeline"]>
      >,
    setGitLabMergeRequestFollow: (payload) =>
      fetchJson("/api/gitlab/merge-requests/follow", payload) as ReturnType<
        NonNullable<StridetermAPI["setGitLabMergeRequestFollow"]>
      >,
    commentGitHubIssue: (payload) =>
      fetchJson("/api/github/issues/comment", payload) as ReturnType<NonNullable<StridetermAPI["commentGitHubIssue"]>>,
    setGitHubCommentReaction: (payload) => fetchJson("/api/github/comment-reaction", payload),
    setGitHubFileViewed: (payload) => fetchJson("/api/github/file-viewed", payload),
    setGitHubReviewThreadResolved: (payload) => fetchJson("/api/github/review-thread-resolution", payload),
    getGitHubReviewHistory: (payload, signal) =>
      fetchJson("/api/github/review-history", payload, { signal }) as Promise<GitHubReviewHistoryResult>,
    getGitLabReviewHistory: (payload, signal) =>
      fetchJson("/api/gitlab/review-history", payload, { signal }) as Promise<GitLabReviewHistoryResult>,
    getGitHubCheckDetail: (payload, signal) =>
      fetchJson("/api/github/check-detail", payload, { signal }) as Promise<GitHubCheckDetail>,
    rerunGitHubCheck: (prKey, checkItem) => fetchJson("/api/github/rerun-check", { prKey, checkItem }),
    changeGitHubWorkspacePullRequest: (payload) => fetchJson("/api/github/workspace-pull-request", payload),
    githubGetPullRequestTemplate: (payload) =>
      fetchJson("/api/github/pull-request-template", payload) as ReturnType<
        StridetermAPI["githubGetPullRequestTemplate"]
      >,
    githubListRemoteBranches: (payload) => fetchJson("/api/github/list-remote-branches", payload),
    githubCreatePullRequest: (payload) => fetchJson("/api/github/create-pull-request", payload),
    githubQuickFixListRepos: (payload, options) =>
      fetchJson("/api/github/quickfix/list-repos", payload, { emitConnectionState: !options?.quiet }),
    githubQuickFixListBranches: (payload) => fetchJson("/api/github/quickfix/list-branches", payload),
    githubQuickFixCreate: (payload) => fetchJson("/api/github/quickfix/create", payload),
    // Connection CRUD is remote-mapped exactly like GitHub's (plan §2.7); mobile is refused server-side.
    giteaRequest: (input) => fetchJson("/api/gitea/request", input),
    verifyGitLabConnection: (connection) => fetchJson("/api/gitlab/verify-connection", { connection }),
    saveGitLabConnection: (connection) => fetchJson("/api/gitlab/save-connection", { connection }),
    deleteGitLabConnection: (connectionId) => fetchJson("/api/gitlab/delete-connection", { connectionId }),
    refreshGitLab: () => fetchJson("/api/gitlab/refresh", {}),
    queryGitLabAuditLog: (filters) => fetchJson("/api/gitlab/audit-log/query", filters),
    getGitLabAuditStats: (filters) => fetchJson("/api/gitlab/audit-log/stats", filters),
    markGitLabPullRequestSeen: (prKey) => fetchJson("/api/gitlab/pull-request/seen", { prKey }),
    openGitLabPullRequest: (payload) => fetchJson("/api/gitlab/pull-request/open", payload),
    searchGitLabMergeRequests: (payload) =>
      fetchJson("/api/gitlab/pull-request-search", payload) as Promise<GitLabMergeRequestSearchResult>,
    lookupGitLabMergeRequest: (payload) =>
      fetchJson("/api/gitlab/pull-request-lookup", payload) as Promise<GitLabMergeRequestPreview>,
    openGitLabPullRequestByReference: (payload) => fetchJson("/api/gitlab/pull-request/open-by-reference", payload),
    commentGitLabPullRequest: (payload) => fetchJson("/api/gitlab/pull-request/comment", payload),
    updateGitLabThreadStatus: (payload) => fetchJson("/api/gitlab/pull-request/thread-status", payload),
    setGitLabReviewDecision: (payload) => fetchJson("/api/gitlab/pull-request/review-decision", payload),
    rerunGitLabCheck: (prKey, checkItem) => fetchJson("/api/gitlab/rerun-check", { prKey, checkItem }),
    cancelGitLabCheck: (prKey, checkItem) => fetchJson("/api/gitlab/cancel-check", { prKey, checkItem }),
    // A GET detail route (authorised by prKey + profile): the log is never part of the global payload.
    readGitLabJobLog: (payload) =>
      fetchJson(
        withQuery("/api/gitlab/job-log", {
          prKey: payload.prKey,
          jobId: payload.jobId,
          ...(payload.projectId !== undefined ? { projectId: payload.projectId } : {}),
          ...(payload.maxBytes !== undefined ? { maxBytes: payload.maxBytes } : {}),
        }),
      ),
    gitlabListRemoteBranches: (payload) => fetchJson("/api/gitlab/list-remote-branches", payload),
    gitlabCreatePullRequest: (payload) => fetchJson("/api/gitlab/create-pull-request", payload),
    gitlabQuickFixListRepos: (payload) => fetchJson("/api/gitlab/quickfix/list-repos", payload),
    gitlabQuickFixListBranches: (payload) => fetchJson("/api/gitlab/quickfix/list-branches", payload),
    gitlabQuickFixCreate: (payload) => fetchJson("/api/gitlab/quickfix/create", payload),
    listGitLabProjectPipelines: (payload) => fetchJson("/api/gitlab/project-pipelines/list", payload),
    listGitLabProjectPipelineProjects: (payload) => fetchJson("/api/gitlab/project-pipelines/projects", payload),
    getGitLabProjectPipeline: (payload) => fetchJson("/api/gitlab/project-pipelines/detail", payload),
    listGitLabProjectPipelineRefs: (payload) => fetchJson("/api/gitlab/project-pipelines/refs", payload),
    readGitLabProjectJobLog: (payload, signal) =>
      fetchJson("/api/gitlab/project-pipelines/job-log", payload, { signal }),
    listGitLabIssueProjects: (payload) => fetchJson("/api/gitlab/issues/projects", payload),
    listGitLabIssueAssignees: (payload) => fetchJson("/api/gitlab/issues/assignees", payload),
    searchGitLabIssues: (payload) => fetchJson("/api/gitlab/issues/search", payload),
    getGitLabIssueDetail: (payload) => fetchJson("/api/gitlab/issues/detail", payload),
    createGitLabIssue: (payload) => fetchJson("/api/gitlab/issues/create", payload),
    commentGitLabIssue: (payload) => fetchJson("/api/gitlab/issues/comment", payload),
    gitProviderForRemote: (payload) => fetchJson("/api/git/provider-for-remote", payload),
    verifyTelegramConnection: (connection) => fetchJson("/api/telegram/verify-connection", { connection }),
    detectTelegramChats: (connection) => fetchJson("/api/telegram/detect-chats", { connection }),
    updateTelegramPreferences: async (preferences) => ({
      payload: await fetchJson("/api/telegram/preferences", preferences),
    }),
    saveTelegramConnection: (connection) => fetchJson("/api/telegram/save-connection", { connection }),
    deleteTelegramConnection: (connectionId) => fetchJson("/api/telegram/delete-connection", { connectionId }),
    refreshTelegram: () => fetchJson("/api/telegram/refresh", {}),
    regenerateRemoteToken: () => fetchJson("/api/remote/token/regenerate", {}),
    refreshTunnel: () => fetchJson("/api/tunnel/refresh", {}),
    createCloudflareTunnel: () => fetchJson("/api/tunnel/create", {}),
    stopCloudflareTunnel: () => fetchJson("/api/tunnel/stop", {}),
    // Signing an isolated agent in is desktop-only; the remote route would ignore it, so it is not sent.
    restartTerminal: (sessionId, options) =>
      fetchJson("/api/terminal/restart", {
        sessionId,
        ...(options?.sshPasswordSignIn ? { sshPasswordSignIn: true } : {}),
      }),
    refreshDocker: () => fetchJson("/api/docker/refresh", {}),
    refreshGit: (projectId, options) => fetchJson("/api/git/refresh", { projectId, ...options }),
    gitInterest: (payload) => {
      const current = desiredGitInterests.get(payload.viewId);
      if (current && payload.generation < current.generation) return Promise.resolve({ ok: true });
      if (payload.active) {
        desiredGitInterests.set(payload.viewId, {
          ...payload,
          rootPath: payload.rootPath || "",
          scope: payload.scope || "detail",
        });
      } else {
        // A late unmount from an old root must not remove the current binding
        // for a still-mounted view. Root changes normally replace atomically,
        // but this check also protects asynchronous callers.
        if (
          current &&
          (current.workspaceId !== payload.workspaceId || (current.rootPath || "") !== (payload.rootPath || ""))
        ) {
          return Promise.resolve({ ok: true });
        }
        desiredGitInterests.delete(payload.viewId);
      }
      const socket = shared.ws;
      if (socket?.readyState === SOCKET_OPEN) {
        socket.send(JSON.stringify({ type: "git:interest", ...payload }));
      }
      return Promise.resolve({ ok: true });
    },
    gitFetch: (payload) => fetchJson("/api/git/fetch", payload),
    gitPull: (payload) => fetchJson("/api/git/pull", payload),
    gitPush: (payload) => fetchJson("/api/git/push", payload),
    gitCheckoutBranch: (payload) => fetchJson("/api/git/checkout-branch", payload),
    gitCreateBranch: (payload) => fetchJson("/api/git/create-branch", payload),
    gitMergeIntoCurrent: (payload) => fetchJson("/api/git/merge-into-current", payload),
    gitRebaseOnto: (payload) => fetchJson("/api/git/rebase-onto", payload),
    gitCherryPick: (payload) => fetchJson("/api/git/cherry-pick", payload),
    gitSquashCommits: (payload) => fetchJson("/api/git/squash-commits", payload),
    gitContinueOperation: (payload) => fetchJson("/api/git/continue", payload),
    gitAbortOperation: (payload) => fetchJson("/api/git/abort", payload),
    gitDiffPreview: (payload) => fetchJson("/api/git/diff-preview", payload),
    gitUnmergedWorktrees: () =>
      // Polled in the background; the dashboard section shows a failure itself.
      fetchJson("/api/git/unmerged-worktrees", {}, { emitConnectionState: false }) as Promise<
        import("../electron/shared/unmerged-worktrees.js").UnmergedWorktreesResult
      >,
    gitWorktreePlan: (payload) =>
      fetchJson("/api/git/worktree-plan", payload) as Promise<
        import("../electron/shared/worktree-integration.js").WorktreePlan
      >,
    // The list reports a failed read itself, and a host without the route is not a failure at all.
    gitWorktreeStatuses: (payload) =>
      fetchJson("/api/git/worktree-statuses", payload, { emitConnectionState: false }) as Promise<
        import("../electron/shared/worktree-status.js").WorktreeStatusReport
      >,
    gitWorktreeIntegrate: (payload) =>
      fetchJson("/api/git/worktree-integrate", payload) as Promise<{ started: boolean; operationId: string }>,
    gitTaskResult: (payload) =>
      fetchJson("/api/git/task-result", payload) as Promise<
        import("../electron/shared/worktree-integration.js").TaskGitResult
      >,
    gitCompareBranch: (payload) => fetchJson("/api/git/compare-branch", payload),
    gitMergeCurrentIntoBase: (payload) => fetchJson("/api/git/merge-into-base", payload),
    gitRemoveWorktree: (payload) => fetchJson("/api/git/remove-worktree", payload),
    gitCommitAll: (payload) => fetchJson("/api/git/commit-all", payload),
    gitStageFile: (payload) => fetchJson("/api/git/stage-file", payload),
    gitStageHunk: (payload) => fetchJson("/api/git/stage-hunk", payload),
    gitUnstageFile: (payload) => fetchJson("/api/git/unstage-file", payload),
    gitCommitStaged: (payload) => fetchJson("/api/git/commit-staged", payload),
    gitStash: (payload) => fetchJson("/api/git/stash", payload),
    gitStashPop: (payload) => fetchJson("/api/git/stash-pop", payload),
    gitListStashes: (payload) => fetchJson("/api/git/stash-list", payload),
    gitStashFiles: (payload) => fetchJson("/api/git/stash-files", payload),
    gitStashFileDiff: (payload) => fetchJson("/api/git/stash-file-diff", payload),
    gitStashApply: (payload) => fetchJson("/api/git/stash-apply", payload),
    gitStashDrop: (payload) => fetchJson("/api/git/stash-drop", payload),
    gitStashBranch: (payload) => fetchJson("/api/git/stash-branch", payload),
    gitStashExport: (payload) => fetchJson("/api/git/stash-export", payload),
    gitStashImport: (payload) => fetchJson("/api/git/stash-import", payload),
    gitCommitDiff: (payload) => fetchJson("/api/git/commit-diff", payload),
    gitCommitInfo: (payload) => fetchJson("/api/git/commit-info", payload),
    gitLogPage: (payload) => fetchJson("/api/git/log-page", payload),
    gitListTags: (payload) => fetchJson("/api/git/list-tags", payload),
    gitCreateTag: (payload) => fetchJson("/api/git/create-tag", payload),
    gitDeleteTag: (payload) => fetchJson("/api/git/delete-tag", payload),
    gitPushTag: (payload) => fetchJson("/api/git/push-tag", payload),
    gitPushAllTags: (payload) => fetchJson("/api/git/push-all-tags", payload),
    gitDeleteRemoteTag: (payload) => fetchJson("/api/git/delete-remote-tag", payload),
    gitForcePushWithLease: (payload) => fetchJson("/api/git/force-push-with-lease", payload),
    gitListBranches: (payload) => fetchJson("/api/git/list-branches", payload),
    gitDeleteBranch: (payload) => fetchJson("/api/git/delete-branch", payload),
    gitDeleteRemoteBranch: (payload) => fetchJson("/api/git/delete-remote-branch", payload),
    gitRenameBranch: (payload) => fetchJson("/api/git/rename-branch", payload),
    gitCheckoutRemoteBranch: (payload) => fetchJson("/api/git/checkout-remote-branch", payload),
    gitLogGraph: (payload) => fetchJson("/api/git/log-graph", payload),
    gitSkipCommit: (payload) => fetchJson("/api/git/skip", payload),
    gitListConflicts: (payload) => fetchJson("/api/git/list-conflicts", payload),
    gitConflictDetail: (payload) => fetchJson("/api/git/conflict-detail", payload),
    gitResolveConflict: (payload) => fetchJson("/api/git/resolve-conflict", payload),
    gitUnresolveConflict: (payload) => fetchJson("/api/git/unresolve-conflict", payload),
    // Forward the whole payload so backendId/contextName/workspaceId reach the
    // server (the desktop preload does the same). The HTTP handler picks the
    // fields it cares about; extras like workspaceId are ignored harmlessly.
    dockerAction: (payload: unknown) => fetchJson("/api/docker/action", payload),
    openDockerSession: (payload) => fetchJson("/api/docker/open-session", payload),
    openLazydockerSession: (payload) => fetchJson("/api/docker/open-lazydocker", payload),
    dockerLogsOpen: (payload) => fetchJson("/api/docker/logs/open", payload),
    dockerLogsUpdate: (payload) => fetchJson("/api/docker/logs/update", payload) as Promise<{ ok: boolean }>,
    dockerLogsClose: (payload) => fetchJson("/api/docker/logs/close", payload),
    // Docker interactive shell. Open/close are infrequent, so plain HTTP POSTs
    // like the log-stream methods above; write/resize are per-keystroke
    // frequent, so — like writeTerminal/resizeTerminal — they go straight over
    // the WS socket instead of an HTTP POST per keystroke.
    dockerShellOpen: (payload) => fetchJson("/api/docker/shell/open", payload),
    dockerShellClose: (payload) => fetchJson("/api/docker/shell/close", payload),
    dockerShellWrite: (payload: { sessionId: string; data: string }) => {
      send({ type: "docker:shell:write", sessionId: payload.sessionId, data: payload.data });
      return Promise.resolve();
    },
    dockerShellResize: (payload: { sessionId: string; cols: number; rows: number }) => {
      send({ type: "docker:shell:resize", sessionId: payload.sessionId, cols: payload.cols, rows: payload.rows });
      return Promise.resolve();
    },
    dockerComposeAction: (payload) => fetchJson("/api/docker/compose-action", payload),
    // `fetchJson` returns `Promise<unknown>`; the StridetermAPI signatures
    // are stricter (Promise<string>, Promise<{...}>). We cast at the boundary
    // — runtime types match because the server returns the same JSON shape
    // that the Electron preload exposes.
    dockerInspect: (payload) => fetchJson("/api/docker/inspect", payload) as Promise<string>,
    dockerTop: (payload) => fetchJson("/api/docker/top", payload) as Promise<string>,
    dockerStats: (payload) =>
      fetchJson("/api/docker/stats", payload) as Promise<{
        cpuPerc: string;
        memUsage: string;
        memPerc: string;
        netIO: string;
        blockIO: string;
        pids: string;
      } | null>,
    dockerImageInspect: (payload) => fetchJson("/api/docker/image/inspect", payload) as Promise<string>,
    dockerVolumeInspect: (payload) => fetchJson("/api/docker/volume/inspect", payload) as Promise<string>,
    dockerNetworkInspect: (payload) => fetchJson("/api/docker/network/inspect", payload) as Promise<string>,
    dockerImageRemove: (payload) => fetchJson("/api/docker/image/remove", payload),
    dockerVolumeRemove: (payload) => fetchJson("/api/docker/volume/remove", payload),
    dockerNetworkRemove: (payload) => fetchJson("/api/docker/network/remove", payload),
    dockerImagePull: (payload) => fetchJson("/api/docker/image/pull", payload),
    dockerImagePrune: (payload) => fetchJson("/api/docker/image/prune", payload),
    dockerVolumePrune: (payload) => fetchJson("/api/docker/volume/prune", payload),
    dockerNetworkPrune: (payload) => fetchJson("/api/docker/network/prune", payload),
    dockerBuilderPrune: (payload) => fetchJson("/api/docker/builder/prune", payload),
    dockerSystemDf: (payload) => fetchJson("/api/docker/system/df", payload) as Promise<string>,
    dockerVolumeList: (payload) => fetchJson("/api/docker/volume/list", payload) as Promise<string>,
    dockerVolumeRead: (payload) => fetchJson("/api/docker/volume/read", payload) as Promise<string>,
    // Log stream subscription — the server pushes "docker:logs:write" and
    // "docker:logs:close" messages over the WS for every connected client.
    onDockerLogsWrite: (handler: (payload: { sessionId: string; data: string }) => void) =>
      listeners.dockerLogsWrite.add(handler),
    onDockerLogsClose: (handler: (payload: { sessionId: string; code: number | null }) => void) =>
      listeners.dockerLogsClose.add(handler),
    onDockerShellData: (handler: (payload: { sessionId: string; data: string }) => void) =>
      listeners.dockerShellData.add(handler),
    onDockerShellClose: (handler: (payload: { sessionId: string; code: number | null }) => void) =>
      listeners.dockerShellClose.add(handler),
    openLazygitSession: (payload) => fetchJson("/api/git/open-lazygit", payload),
    createWorktree: (payload) => fetchJson("/api/git/create-worktree", payload),
    previewWorktreePath: (payload) => fetchJson("/api/git/preview-worktree-path", payload) as Promise<string>,
    saveProfile: (profile) => fetchJson("/api/profile/save", { profile }),
    deleteProfile: (profileId, options) => fetchJson("/api/profile/delete", { profileId, ...(options || {}) }),
    activateProfile: (profileId) => fetchJson("/api/remote-client/profile/activate", { profileId }),
    activateWorkspace: (workspaceId) => fetchJson("/api/remote-client/workspace/activate", { workspaceId }),
    fileSearch: (p) =>
      fetchJson("/api/file/search", p) as Promise<import("../electron/shared/file-search.js").FileSearchResult>,
    fileList: (p) => fetchJson("/api/file/list", p),
    fileTree: (p) => fetchJson("/api/file/tree", p),
    filePreview: (p) => fetchJson("/api/file/preview", p),
    fileRead: (p) => fetchJson("/api/file/read", p),
    fileReadChunk: async (p) => fileReadChunkResultSchema.parse(await fetchJson("/api/file/read-chunk", p)),
    fileUpload: (p) => fetchJson("/api/file/upload", p) as Promise<FileUploadResult>,
    fileWrite: (p) => fetchJson("/api/file/write", p),
    fileCreateFile: (p) => fetchJson("/api/file/create-file", p),
    fileCreateDir: (p) => fetchJson("/api/file/create-dir", p),
    fileRename: (p) => fetchJson("/api/file/rename", p),
    fileDelete: (p) => fetchJson("/api/file/delete", p),
    fileGitIgnore: (p) => fetchJson("/api/file/git-ignore", p),
    fileMove: (p) => fetchJson("/api/file/move", p),
    fileCopy: (p) => fetchJson("/api/file/copy", p),
    fileOpenInExplorer: (p) => fetchJson("/api/file/open-in-explorer", p),
    fileClipboardCopy: (p) => fetchJson("/api/file/clipboard-copy", p),
    fileOpenInEditor: (p) => fetchJson("/api/file/open-in-editor", p),
    fileInfo: (p) => fetchJson("/api/file/info", p),
    fileGitStatus: (p) => fetchJson("/api/file/git-status", p),
    fileGitRefs: (p) => fetchJson("/api/file/git-refs", p),
    fileGitDiff: (p) => fetchJson("/api/file/git-diff", p),
    fileCommitFiles: (p) => fetchJson("/api/file/commit-files", p),
    fileCommitDiff: (p) => fetchJson("/api/file/commit-diff", p),

    sshCapabilitiesGet: (payload) =>
      fetchJson("/api/ssh/capabilities", payload?.refresh ? { refresh: true } : {}).then(
        (result) => result as SshRuntimeCapabilities,
      ),
    sshHostsList: () => fetchJson("/api/ssh/hosts/list", {}),
    sshHostsCreate: (payload) => fetchJson("/api/ssh/hosts/create", payload),
    sshHostsUpdate: (payload) => fetchJson("/api/ssh/hosts/update", payload),
    sshHostsDelete: (payload) => fetchJson("/api/ssh/hosts/delete", payload),
    sshHostsDuplicate: (payload) => fetchJson("/api/ssh/hosts/duplicate", payload),
    sshHostsTest: (payload) => fetchJson("/api/ssh/hosts/test", payload),
    sshTestStart: async () => {
      throw new Error("SSH connection testing is available in the desktop app.");
    },
    sshTestStop: async () => {
      throw new Error("SSH connection testing is available in the desktop app.");
    },
    sshKeysList: () => fetchJson("/api/ssh/keys/list", {}),
    sshKeysImport: (payload) => fetchJson("/api/ssh/keys/import", payload),
    sshKeysGenerate: (payload) => fetchJson("/api/ssh/keys/generate", payload),
    sshKeysDelete: (payload) => fetchJson("/api/ssh/keys/delete", payload),
    sshKeysRename: (payload) => fetchJson("/api/ssh/keys/rename", payload).then((result) => result as SshKey | null),
    sshKeysTransferStart: (payload) =>
      fetchJson("/api/ssh/keys/transfer/start", payload).then(
        (result) => result as { operationId: string; status: "connecting" },
      ),
    sshKeysTransferStop: (payload) =>
      fetchJson("/api/ssh/keys/transfer/stop", payload).then((result) => result as { ok: boolean }),
    sshCertsList: () => fetchJson("/api/ssh/certs/list", {}),
    sshCertsImport: (payload) => fetchJson("/api/ssh/certs/import", payload),
    sshCertsDelete: (payload) => fetchJson("/api/ssh/certs/delete", payload),
    sshAuthAnswer: (payload) => fetchJson("/api/ssh/auth/answer", payload),
    sshAuthCancel: (payload) => fetchJson("/api/ssh/auth/cancel", payload),
    sshHostKeyAccept: (payload) => fetchJson("/api/ssh/host-key/accept", payload),
    sshHostKeyReject: (payload) => fetchJson("/api/ssh/host-key/reject", payload),
    sshConfigPreview: (payload) => fetchJson("/api/ssh/config/preview", payload),
    sshConfigImport: (payload) => fetchJson("/api/ssh/config/import", payload),
    sshKnownHostsImport: async () => {
      throw new Error("Importing known_hosts is available only in the desktop app.");
    },

    resizeTerminal: (sessionId: string, size: TerminalSize) =>
      send({ type: "terminal:resize", sessionId, cols: size.cols, rows: size.rows, cell: size.cell }),
    submitTerminal: (sessionId: string, text: string, originWorkspaceId?: string) =>
      send({ type: "terminal:submit", sessionId, text, ...(originWorkspaceId ? { originWorkspaceId } : {}) }),
    writeTerminal: (
      sessionId: string,
      data: string,
      originWorkspaceId?: string,
      pointerArrival?: string,
      replyToSeq?: number,
    ) =>
      send({
        type: "terminal:input",
        sessionId,
        data,
        ...(originWorkspaceId ? { originWorkspaceId } : {}),
        ...(pointerArrival !== undefined ? { pointerArrival } : {}),
        ...(replyToSeq !== undefined ? { replyToSeq } : {}),
      }),
    onStateUpdated: (handler: Handler<CoreState>) => listeners.stateUpdated.add(handler),
    onTerminalData: (handler: Handler<TerminalDataPayload>) => listeners.terminalData.add(handler),
    onTerminalReplay: (handler: Handler<TerminalReplayPayload>) => listeners.terminalReplay.add(handler),
    onTerminalExit: (handler: Handler<TerminalExitPayload>) => listeners.terminalExit.add(handler),
    onTerminalRemoved: (handler: Handler<{ sessionId: string }>) => listeners.terminalRemoved.add(handler),
    onGitPushProgress: (handler: Handler<GitPushProgressPayload>) => listeners.gitPushProgress.add(handler),
    subscribeTerminals: (sessionIds: string[]) => {
      // Idempotence at the source: the caller (attention sync) re-runs on
      // every bell/focus change, so an unchanged set would otherwise be
      // re-sent every few seconds — each triggering the server's full authz
      // pass. Reconnects still re-send via the open handler.
      if (
        shared.hasSubscribedTerminals &&
        sessionIds.length === shared.lastTerminalSubscription.length &&
        sessionIds.every((id, i) => id === shared.lastTerminalSubscription[i])
      ) {
        return;
      }
      shared.lastTerminalSubscription = [...sessionIds];
      shared.hasSubscribedTerminals = true;
      const current = shared.ws;
      if (current?.readyState === SOCKET_OPEN) {
        sendTerminalSubscribe(current);
      }
      // If not open, the connectWebSocket open handler re-sends the remembered
      // set — no need to queue it (and re-queuing would double-send).
    },
    requestTerminalReplay: (sessionId: string): boolean => {
      // The server replays an id once per socket, on the subscribe that adds it. A renderer that lost
      // its proof of having parsed that replay to a dropped-connection report the socket itself
      // survived would otherwise wait for a replay that never comes. The same subscription is re-sent
      // unchanged, so nothing else about the routing moves.
      const current = shared.ws;
      if (!sessionId || !shared.hasSubscribedTerminals || !shared.lastTerminalSubscription.includes(sessionId))
        return false;
      if (current?.readyState !== SOCKET_OPEN) return false;
      sendTerminalSubscribe(current, [sessionId]);
      return true;
    },
    provideTerminalHave: (provider: (sessionId: string) => TerminalReplayClaim | null) => {
      shared.terminalHaveProvider = provider;
    },
    noteTerminalReplayParsed,
    onRequestIssue: (handler: Handler<RemoteRequestIssue>) => listeners.requestIssue.add(handler),
    subscribeResources: (resources: string[]) => {
      // Idempotence at the source (panes recompute their interest set on every
      // mount/unmount/grid change): an unchanged set is not re-sent. Reconnects
      // re-send via the open handler.
      if (
        shared.hasDeclaredInterest &&
        resources.length === shared.lastResourceInterest.length &&
        resources.every((id, i) => id === shared.lastResourceInterest[i])
      ) {
        return;
      }
      shared.lastResourceInterest = [...resources];
      shared.hasDeclaredInterest = true;
      const current = shared.ws;
      if (current?.readyState === SOCKET_OPEN) {
        current.send(JSON.stringify({ type: "resource:interest", resources }));
      }
      // If not open, the open handler re-sends the remembered set.
    },
    onResourceInvalidate: (handler: Handler<ResourceInvalidate>) => listeners.resourceInvalidate.add(handler),
    fetchResourceDetail: async (resource: string): Promise<ResourceDetail | null> => {
      const path = detailEndpointFor(resource);
      if (!path) return null;
      return (await fetchJson(path, undefined, { backgroundDetail: true })) as ResourceDetail;
    },
    onConnectionState: (handler: Handler<ConnectionStatePayload>) => listeners.connectionState.add(handler),
    onSshAuthPrompt: (handler: Handler<SshAuthRequest>) => listeners.sshAuthPrompt.add(handler),
    onSshAuthPromptCancel: (handler: Handler<SshAuthPromptCancel>) => listeners.sshAuthPromptCancel.add(handler),
    onSshHostKeyChange: (handler: Handler<Record<string, unknown>>) => listeners.sshHostKeyChange.add(handler),
    onSshState: (handler: Handler<Record<string, unknown>>) => listeners.sshState.add(handler),
    onSshConnectionState: (handler: Handler<SshConnectionState>) => listeners.sshConnectionState.add(handler),
    onSshTestState: (handler: Handler<SshTestStatePayload>) => listeners.sshTestState.add(handler),
    onSshKeyTransferState: (handler: Handler<SshKeyTransferState>) => listeners.sshKeyTransferState.add(handler),
    onNotificationTargetRemoved: (handler: Handler<NotificationTargetRemoved>) => {
      listeners.notificationTargetRemoved.add(handler);
    },
    onApprovalRecorded: (handler: Handler<ApprovalRecorded>) => {
      listeners.approvalRecorded.add(handler);
    },
    onAzureClosedPrCleanupFinished: (handler: Handler<AzureClosedPrCleanupFinished>) => {
      listeners.azureClosedPrCleanupFinished.add(handler);
    },
    onClosedPrCleanupFinished: (handler: Handler<ClosedPrCleanupFinished>) => {
      listeners.closedPrCleanupFinished.add(handler);
    },
    onAutomationRunFinished: (handler: Handler<AutomationRunFinished>) => {
      listeners.automationRunFinished.add(handler);
      return () => {
        listeners.automationRunFinished.delete(handler);
      };
    },
    onOperationFinished: (handler: Handler<OperationFinished>) => {
      listeners.operationFinished.add(handler);
      return () => {
        listeners.operationFinished.delete(handler);
      };
    },
    onReviewGitOperation: (handler: Handler<ReviewGitOperationEvent>) => {
      listeners.reviewGitOperation.add(handler);
    },
    onSshFileTransferProgress: (handler: Handler<SshFileTransferProgress>) => {
      listeners.sshFileTransferProgress.add(handler);
    },
    onSshFileTransferFinished: (handler: Handler<SshFileTransferFinished>) => {
      listeners.sshFileTransferFinished.add(handler);
    },
    getRemoteToken: () => io.getToken(),
    setRemoteToken: (nextToken: string) => {
      if (nativeShell) return;
      io.setToken(nextToken);
      io.reload();
    },
  };
}
