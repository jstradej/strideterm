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
  REVIEW_PR_REVIEWER_ACTIONS_CAPABILITY,
  REVIEW_PR_TEAM_REVIEWERS_CAPABILITY,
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
import {
  AUTOMATION_RUN_FINISHED_CHANNEL,
  automationRunFinishedSchema,
  type AutomationRunFinished,
} from "../electron/shared/automation-events-channel.js";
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
import type {
  InstallationNote,
  SaveInstallationNote,
  SidebarNote,
  SidebarNotes,
  UndoInstallationNote,
} from "../electron/shared/sidebar-notes.js";
import type { SshFileListing, SshFileTransferStarted } from "../electron/shared/ssh-file-events.js";
import type { AttentionState, RemoteStateV2, RecoveryResult } from "../electron/shared/types/state.js";
import { joinTabTitle } from "../electron/shared/agent-topic.js";
import type { JiraWorkspaceViewsState } from "../electron/shared/types/jira-workspace-views.js";
import type {
  AzureClosedPrCleanupStarted,
  ReviewGitStarted,
  ReviewPrActionConfirmationResult,
} from "../electron/shared/types/ipc-results.js";
import {
  SSH_FILE_TRANSFER_FINISHED_CHANNEL,
  SSH_FILE_TRANSFER_PROGRESS_CHANNEL,
  sshFileTransferFinishedSchema,
  sshFileTransferProgressSchema,
  type SshFileTransferFinished,
  type SshFileTransferProgress,
} from "../electron/shared/ssh-file-events.js";
import {
  REVIEW_GIT_OPERATION_CHANNEL,
  reviewGitOperationEventSchema,
  type ReviewGitOperationEvent,
} from "../electron/shared/review-git-events.js";
import {
  AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL,
  azureClosedPrCleanupFinishedSchema,
  type AzureClosedPrCleanupFinished,
} from "../electron/shared/azure-closed-pr-cleanup-events.js";
import {
  CLOSED_PR_CLEANUP_FINISHED_CHANNEL,
  closedPrCleanupFinishedSchema,
  type ClosedPrCleanupFinished,
} from "../electron/shared/closed-pr-cleanup-events.js";
import { sandboxDeniedRequestSchema } from "../electron/shared/sandbox-events.js";
import type { ReviewWorkspaceKind } from "../electron/shared/review-providers.js";
import type {
  SandboxDecisionPayload,
  SandboxDecisionResult,
  SandboxDestinationEntry,
  SandboxDestinationRuleRequest,
  SandboxDeniedRequest,
  SandboxInstallResult,
  SandboxStatus,
} from "../electron/shared/sandbox.js";
import type { RegistrySavePayload, RegistryTestResult } from "../electron/shared/registry.js";
import type { CredentialOverview, CredentialRemoveResult } from "../electron/shared/credential-overview.js";
import { peerHostNoteChangedSchema, type PeerHostNoteChanged } from "../electron/shared/peer-host-note-events.js";
import {
  peerAttachmentCopyFinishedSchema,
  peerAttachmentCopyProgressSchema,
  type PeerAttachmentCopyFinished,
  type PeerAttachmentCopyProgress,
  type PeerAttachmentCopyStarted,
} from "../electron/shared/peer-attachment-copy-events.js";
import type {
  PeerApproveResult,
  PeerAttachmentCopyRequest,
  PeerAttachmentList,
  PeerDirectoryListing,
  PeerHostState,
  PeerHostingSettings,
  WindowBackend,
} from "../electron/shared/peers.js";
import {
  OPERATION_FINISHED_CHANNEL,
  operationFinishedSchema,
  type OperationFinished,
} from "../electron/shared/operation-events.js";
import type {
  JiraWriteConfirmationDto,
  JiraWriteExecutePayload,
  JiraAttachmentUploadResultDto,
  JiraWriteInvokeResultDto,
  JiraWritePreviewPayload,
  ProfilePayload,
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
  startJiraDevelopmentSchema,
  type StartJiraDevelopmentInput,
  type StartJiraDevelopmentResult,
} from "../electron/shared/jira-development.js";
import type {
  SshAuthRequest,
  SshAuthPromptCancel,
  SshConnectionState,
  SshConnectionTestState,
  SshKey,
  SshKeyTransferState,
} from "../electron/shared/types/ssh.js";
import type { SshRuntimeCapabilities } from "../electron/shared/ssh-connection.js";
import {
  APPROVAL_RECORDED_CHANNEL,
  approvalRecordedSchema,
  type ApprovalRecorded,
} from "../electron/shared/approval-events.js";
import { mobileSessionStartedSchema, type MobileSessionStarted } from "../electron/shared/mobile-session-events.js";
import { remoteAuthFailuresSchema, type RemoteAuthFailures } from "../electron/shared/remote-access.js";
import {
  NOTIFICATION_TARGET_REMOVED_CHANNEL,
  notificationTargetRemovedSchema,
  type NotificationTargetRemoved,
} from "../electron/shared/notification-lifecycle.js";
import {
  performanceSnapshotSchema,
  cpuProfileCaptureResultSchema,
  revealResultSchema,
} from "../electron/shared/performance.js";
import { rlog } from "./lib/renderer-log.js";
import type { JiraSmartFilterId } from "../electron/shared/jira-smart-filters.js";
import type {
  AgentUsage,
  AgentUsageSettings,
  UsageHistoryPoint,
  UsageHistoryQuery,
  UsageHistorySeries,
} from "../electron/shared/agent-usage.js";
import {
  normalizeAttachmentList,
  parseAttachmentRead,
  parseAttachmentRecord,
  parseOk,
  parseUploadBegin,
  parseUploadChunk,
  type AttachmentDeleteRequest,
  type AttachmentDeleteResult,
  type AttachmentWorkspaceRequest,
  type AttachmentRecord,
} from "./attachments.js";
import type {
  AttachmentReadRequest,
  AttachmentReadResult,
  AttachmentTransferRequest,
  AttachmentUploadBeginRequest,
  AttachmentUploadBeginResult,
  AttachmentUploadChunkRequest,
  AttachmentUploadChunkResult,
} from "../electron/shared/attachment-upload.js";
import type { FileUploadResult } from "../electron/shared/file-upload.js";
import {
  fileReadChunkResultSchema,
  type FileReadChunkRequest,
  type FileReadChunkResult,
} from "../electron/shared/file-download.js";

/**
 * The state shape a client actually receives: the full desktop `StatePayload`
 * over Electron IPC / a legacy remote page, OR the slim `RemoteStateV2` core over
 * the protocol-2 remote transport. The remote transport is honest about this —
 * it does NOT cast the slim core to `StatePayload`; the app store adapts either
 * shape through its transport-aware accessors (one adaptive renderer).
 */
export type CoreState = StatePayload | RemoteStateV2;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Handler<T> = (payload: T) => void;

interface ConnectionStatePayload {
  connected: boolean;
  message?: string;
  /** What to do about it, when there is something to do. See `createRemoteIssue`. */
  hint?: string;
  code?: number;
  reconnecting?: boolean;
  reconnected?: boolean;
  attempt?: number;
  /** Epoch ms when the scheduled reconnect attempt will begin. */
  reconnectAt?: number;
  /** Renderer-local monotonic socket-attempt ID, used by hosted clients to reject stale readiness. */
  connectionGeneration?: number;
}

interface RemoteTerminalReadyRequest {
  requestId: number;
  documentEpoch: number;
  openAttempt: number;
  target: { profileId: string; workspaceId: string | null; panelId: string | null };
  connectionGeneration: number;
}

/**
 * Why a readiness answer is `ready:false` — or, for `replay-pending`, why the renderer is still
 * holding the request. An allowlisted token, never free text: it crosses to the native host, and on a
 * remote page `rlog` is a no-op, so this field is the only diagnosis the phone can log.
 *
 * COMPATIBILITY. `reason` is an EXTRA field on the existing `terminal-ready` message. The phone build
 * in the field decodes that message by reading named keys (`remote_page_bridge.dart`,
 * `decodeHostMessage`, case 'terminal-ready') and validates only those, so an unknown key is ignored.
 * `terminalReadyProtocol` stays 1: the phone treats anything else as a legacy desktop.
 */
export type TerminalReadyReason =
  | "target-mismatch"
  | "target-changed"
  | "socket-connecting"
  | "socket-closed"
  | "stale-generation"
  | "disconnected"
  | "reconnecting"
  | "superseded"
  | "replay-pending"
  | "replay-timeout"
  | "timeout";

const TERMINAL_READY_REASONS: ReadonlySet<string> = new Set<TerminalReadyReason>([
  "target-mismatch",
  "target-changed",
  "socket-connecting",
  "socket-closed",
  "stale-generation",
  "disconnected",
  "reconnecting",
  "superseded",
  "replay-pending",
  "replay-timeout",
  "timeout",
]);

function terminalReadyReason(value: unknown): TerminalReadyReason | undefined {
  return typeof value === "string" && TERMINAL_READY_REASONS.has(value) ? (value as TerminalReadyReason) : undefined;
}

interface RemoteTerminalReadyResult extends RemoteTerminalReadyRequest {
  ready: boolean;
  viewKind: "terminal" | "nonterminal" | "empty-state";
  /** Sent only with `ready:false`. */
  reason?: TerminalReadyReason;
}

/** A request the server refused while the connection itself is fine (any 4xx but 401, a 500…). */
export interface RemoteRequestIssue {
  message: string;
  hint: string;
  code: number;
}

/**
 * Statuses that mean the desktop is not reachable rather than that it refused: the relay's or the
 * tunnel's gateway answering for an origin that is down or still syncing.
 */
const UNREACHABLE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504, 530]);

// Keep the renderer-side bounded wait aligned with the native 25-second
// readiness deadline, leaving a small margin for the explicit false reply.
const TERMINAL_READY_MAX_DISPATCH_ATTEMPTS = 83;

/**
 * The remote client's selection exactly as the server records it — `remoteClient` as the registry's
 * `composePayload` sends it (`profileId`, `activeWorkspaceId`, `activeSessionId`; there is no
 * `activeViewId`). The panel counts only while it still exists: the server keeps a closed panel's
 * session id. This is the target the host's readiness challenge names (via `selection-changed`), so
 * the terminal store resolves it through this same function — never from the renderer's local view.
 */
export function resolveRemoteSelection(state: unknown): {
  target: RemoteTerminalReadyRequest["target"];
  workspaceName?: string;
  panelName?: string;
} {
  const selection = (
    state as { remoteClient?: { profileId?: unknown; activeWorkspaceId?: unknown; activeSessionId?: unknown } }
  )?.remoteClient;
  const profileId = typeof selection?.profileId === "string" ? selection.profileId : "";
  const workspaceId =
    typeof selection?.activeWorkspaceId === "string" && selection.activeWorkspaceId
      ? selection.activeWorkspaceId
      : null;
  const appState = (state as { appState?: { workspaces?: unknown } })?.appState;
  const workspaces = Array.isArray(appState?.workspaces) ? appState.workspaces : [];
  const activeWorkspace = workspaceId
    ? (workspaces.find((workspace) => (workspace as { id?: unknown })?.id === workspaceId) as
        { name?: unknown; panels?: unknown[] } | undefined)
    : undefined;
  const sessionId = typeof selection?.activeSessionId === "string" ? selection.activeSessionId : "";
  const candidatePanelId =
    workspaceId && sessionId.startsWith(`${workspaceId}:`) ? sessionId.slice(workspaceId.length + 1) : "";
  const activePanel = candidatePanelId
    ? (activeWorkspace?.panels?.find((panel) => (panel as { id?: unknown }).id === candidatePanelId) as
        { title?: unknown } | undefined)
    : undefined;
  const workspaceName =
    typeof activeWorkspace?.name === "string" && activeWorkspace.name.trim() ? activeWorkspace.name.trim() : undefined;
  const tabTitle = (state as { attention?: AttentionState }).attention?.sessions?.[sessionId]?.tabTitle;
  const panelName =
    typeof activePanel?.title === "string" && activePanel.title.trim()
      ? tabTitle
        ? joinTabTitle(tabTitle)
        : activePanel.title.trim()
      : undefined;
  return {
    target: { profileId, workspaceId, panelId: activePanel ? candidatePanelId : null },
    ...(workspaceName ? { workspaceName } : {}),
    ...(panelName ? { panelName } : {}),
  };
}

export interface RemotePanelSelectionDetail {
  profileId: string;
  workspaceId: string;
  panelId: string;
  handled: boolean;
  signal?: AbortSignal;
  resolve: (state?: unknown) => void;
  reject: (reason?: unknown) => void;
}

export type SshTestStatus = SshConnectionTestState["status"];
export type SshTestStatePayload = SshConnectionTestState;

const REMOTE_PANEL_SELECTION_EVENT = "strideterm:remote-select-panel";
const REMOTE_PANEL_SELECTION_READY_EVENT = "strideterm:remote-panel-selection-ready";
const REMOTE_PANEL_SELECTION_READY_TIMEOUT_MS = 5_000;

/** A slim-core detail resource fetched on demand (git snapshot, docker state,
 *  provider inbox / PR detail, review-bridge context). */
export interface ResourceDetail {
  resource: string;
  revision: string;
  data: unknown;
}

/** Server push: an interested detail resource changed to `revision`. */
export interface ResourceInvalidate {
  resource: string;
  revision: string;
}

interface EventHub {
  stateUpdated: Set<Handler<CoreState>>;
  terminalData: Set<Handler<TerminalDataPayload>>;
  terminalReplay: Set<Handler<TerminalReplayPayload>>;
  terminalExit: Set<Handler<TerminalExitPayload>>;
  terminalRemoved: Set<Handler<{ sessionId: string }>>;
  gitPushProgress: Set<Handler<GitPushProgressPayload>>;
  connectionState: Set<Handler<ConnectionStatePayload>>;
  sshAuthPrompt: Set<Handler<SshAuthRequest>>;
  sshAuthPromptCancel: Set<Handler<SshAuthPromptCancel>>;
  sshHostKeyChange: Set<Handler<Record<string, unknown>>>;
  sshState: Set<Handler<Record<string, unknown>>>;
  sshConnectionState: Set<Handler<SshConnectionState>>;
  sshTestState: Set<Handler<SshTestStatePayload>>;
  sshKeyTransferState: Set<Handler<SshKeyTransferState>>;
  dockerLogsWrite: Set<Handler<{ sessionId: string; data: string }>>;
  dockerLogsClose: Set<Handler<{ sessionId: string; code: number | null }>>;
  dockerShellData: Set<Handler<{ sessionId: string; data: string }>>;
  dockerShellClose: Set<Handler<{ sessionId: string; code: number | null }>>;
  resourceInvalidate: Set<Handler<ResourceInvalidate>>;
  notificationTargetRemoved: Set<Handler<NotificationTargetRemoved>>;
  approvalRecorded: Set<Handler<ApprovalRecorded>>;
  azureClosedPrCleanupFinished: Set<Handler<AzureClosedPrCleanupFinished>>;
  closedPrCleanupFinished: Set<Handler<ClosedPrCleanupFinished>>;
  operationFinished: Set<Handler<OperationFinished>>;
  automationRunFinished: Set<Handler<AutomationRunFinished>>;
  reviewGitOperation: Set<Handler<ReviewGitOperationEvent>>;
  sshFileTransferProgress: Set<Handler<SshFileTransferProgress>>;
  sshFileTransferFinished: Set<Handler<SshFileTransferFinished>>;
  requestIssue: Set<Handler<RemoteRequestIssue>>;
}

/** Extended transport interface covering both Electron and remote modes.
 *  Intentionally a superset of StridetermAPI where both transports overlap;
 *  Electron-only methods (browseDirectory, showSystemNotification, etc.) are
 *  not present in the remote transport and are therefore excluded.
 */
export interface Transport extends Partial<
  Omit<
    StridetermAPI,
    | "onConnectionState"
    | "getState"
    | "onStateUpdated"
    | "attachmentList"
    | "attachmentDelete"
    | "attachmentUploadBegin"
    | "attachmentUploadChunk"
    | "attachmentUploadFinish"
    | "attachmentUploadCancel"
    | "attachmentRead"
  >
> {
  listJiraConnections?: () => Promise<unknown>;
  nudgeJiraPolling?: () => Promise<{ nudged: number }>;
  getJiraMyIssues?: (payload: { refresh?: "cache-only" | "if-stale" | "force" }) => Promise<unknown>;
  getJiraRepoBindingPreference?: (payload: { connectionId: string; projectKey: string }) => Promise<unknown>;
  ensureJiraWorkspace?: () => Promise<unknown>;
  previewJiraTaskContext?: (payload: {
    refs: Array<{ provider: "jira"; connectionId: string; issueId: string; issueKey: string }>;
    repo: {
      provider: ReviewWorkspaceKind;
      connectionId: string;
      repoId: string;
      projectId?: string;
      repoName: string;
      remoteUrl: string;
      cwd: string;
    };
    baseBranch: string;
    branch: string;
    checkoutMode: "existing" | "worktree";
    taskConfig: { description: string; selectedFields: string[] };
  }) => Promise<unknown>;
  getJiraTaskContext?: (workspaceId: string) => Promise<unknown>;
  attachJiraIssueToWorkspace?: (payload: {
    workspaceId: string;
    ref: { connectionId: string; issueId: string; issueKey: string };
  }) => Promise<unknown>;
  detachJiraIssueFromWorkspace?: (payload: {
    workspaceId: string;
    ref: { connectionId: string; issueId: string; issueKey: string };
  }) => Promise<unknown>;
  saveJiraCommentDraft?: (payload: {
    sourceWorkspaceId: string;
    ref: { connectionId: string; issueId: string; issueKey: string };
    body: string;
  }) => Promise<unknown>;
  listJiraCommentDrafts?: (workspaceId: string) => Promise<unknown>;
  deleteJiraCommentDraft?: (payload: { sourceWorkspaceId: string; draftId: string }) => Promise<unknown>;
  saveJiraConnection?: (connection: {
    id?: string;
    label: string;
    deployment: "cloud" | "data-center";
    webUrl: string;
    apiBaseUrl: string;
    email?: string;
    apiToken?: string;
    pat?: string;
    authMode?: "pat" | "apim";
    subscriptionKey?: string;
    subscriptionHeaderName?: string;
    clientCertificatePath?: string;
    clientCertificatePassword?: string;
    clearClientCertificatePassword?: boolean;
    accountPurpose?: "personal" | "technical";
  }) => Promise<unknown>;
  testJiraConnection?: (connection: {
    id?: string;
    label: string;
    deployment: "cloud" | "data-center";
    webUrl: string;
    apiBaseUrl: string;
    email?: string;
    apiToken?: string;
    pat?: string;
    authMode?: "pat" | "apim";
    subscriptionKey?: string;
    subscriptionHeaderName?: string;
    clientCertificatePath?: string;
    clientCertificatePassword?: string;
    clearClientCertificatePassword?: boolean;
    accountPurpose?: "personal" | "technical";
  }) => Promise<unknown>;
  deleteJiraConnection?: (connectionId: string) => Promise<unknown>;
  verifyJiraConnection?: (connectionId: string) => Promise<unknown>;
  updateJiraConnectionMetadata?: (payload: {
    connectionId: string;
    label: string;
    accountPurpose: "personal" | "technical";
    issueKeyPrefixes: string[];
    defaultJql: string;
    projectKeys: string[];
    pollSeconds: number;
  }) => Promise<unknown>;
  verifyJiraOwnIdentity?: (payload: { connectionId: string; userId: string }) => Promise<unknown>;
  setJiraOwnIdentity?: (payload: { connectionId: string; userId: string }) => Promise<unknown>;
  /**
   * Agent isolation and private registries. Desktop only: the remote transport has no counterpart, so a
   * browser or phone can neither turn isolation on nor widen what a sandbox may reach.
   */
  getSandboxStatus?: (payload?: { force?: boolean; distro?: string }) => Promise<SandboxStatus>;
  installSandboxPrerequisites?: (payload?: { distro?: string }) => Promise<SandboxInstallResult>;
  listSandboxRequests?: () => Promise<SandboxDeniedRequest[]>;
  decideSandboxRequest?: (payload: SandboxDecisionPayload) => Promise<SandboxDecisionResult>;
  listSandboxDestinations?: (payload: { workspaceId: string }) => Promise<SandboxDestinationEntry[]>;
  setSandboxDestinationRule?: (payload: SandboxDestinationRuleRequest) => Promise<{ ok: boolean }>;
  saveRegistryConnection?: (payload: RegistrySavePayload) => Promise<{ ok: boolean }>;
  deleteRegistryConnection?: (connectionId: string) => Promise<{ ok: boolean }>;
  testRegistryConnection?: (payload: { connectionId: string; probePath?: string }) => Promise<RegistryTestResult>;
  listCredentials?: () => Promise<CredentialOverview>;
  removeCredential?: (ref: string) => Promise<CredentialRemoveResult>;
  removeOrphanCredentials?: () => Promise<CredentialRemoveResult>;
  /**
   * Sub-folders of one folder on the desktop this window is attached to (empty path = its home folder). Only a window
   * attached to another desktop has it; the web remote and the Electron transport leave it undefined.
   */
  listHostDirectories?: (payload: { path: string }) => Promise<PeerDirectoryListing>;
  /**
   * Attachments of a paired desktop, copied into a workspace of this window's profile. Local desktop windows only:
   * no remote counterpart, and a window attached to another desktop is refused. The renderer names only `hostId`.
   */
  listPeerAttachments?: (hostId: string) => Promise<PeerAttachmentList>;
  /**
   * A paired desktop's global note, read and written from a LOCAL desktop window. No remote counterpart; a window
   * attached to another desktop is refused. The renderer names only `hostId`.
   */
  getPeerGlobalNote?: (hostId: string) => Promise<InstallationNote>;
  savePeerGlobalNote?: (hostId: string, input: SaveInstallationNote) => Promise<InstallationNote>;
  undoPeerGlobalNote?: (hostId: string, input: UndoInstallationNote) => Promise<InstallationNote>;
  onPeerHostNoteChanged?: (handler: Handler<PeerHostNoteChanged>) => () => void;
  startPeerAttachmentCopy?: (input: PeerAttachmentCopyRequest) => Promise<PeerAttachmentCopyStarted>;
  cancelPeerAttachmentCopy?: (copyId: string) => Promise<{ ok: true }>;
  onPeerAttachmentCopyFinished?: (handler: Handler<PeerAttachmentCopyFinished>) => () => void;
  onPeerAttachmentCopyProgress?: (handler: Handler<PeerAttachmentCopyProgress>) => () => void;
  /** Attaching profiles between desktops, host side. Desktop only: no remote counterpart. */
  getPeerHostState?: () => Promise<PeerHostState>;
  setPeerHosting?: (input: PeerHostingSettings) => Promise<PeerHostState>;
  approvePeerPairing?: (input: { pairingId: string; code: string }) => Promise<PeerApproveResult>;
  rejectPeerPairing?: (pairingId: string) => Promise<boolean>;
  removePeerDevice?: (deviceId: string) => Promise<boolean>;
  renamePeerDevice?: (input: { deviceId: string; name: string }) => Promise<boolean>;
  onPeersUpdated?: (handler: Handler<unknown>) => () => void;
  onPeerPairingProgress?: (handler: Handler<unknown>) => () => void;
  onSandboxDenied?: (handler: Handler<SandboxDeniedRequest>) => () => void;
  onSandboxDeniedSettled?: (handler: Handler<SandboxDeniedRequest>) => () => void;
  buildJiraOwnIssuesQuery?: (payload: {
    connectionId: string;
    baseJql?: string;
    personalScope?: "open" | "all";
    projectKeys?: string[];
    smartFilters?: JiraSmartFilterId[];
  }) => Promise<{ jql: string; identityLabel: string }>;
  listJiraQueries?: (connectionId: string) => Promise<unknown>;
  listJiraFavoriteFilters?: (connectionId: string) => Promise<unknown>;
  getJiraSavedFilter?: (payload: { connectionId: string; filterId: string }) => Promise<unknown>;
  saveJiraQuery?: (payload: {
    id?: string;
    connectionId: string;
    name: string;
    jql: string;
    notificationsEnabled?: boolean;
  }) => Promise<unknown>;
  deleteJiraQuery?: (queryId: string) => Promise<unknown>;
  getJiraWriteHistory?: (payload: { connectionId?: string; issueId?: string; limit?: number }) => Promise<unknown>;
  reconcileJiraWrite?: (journalId: string) => Promise<{
    journalId: string;
    status: "reconciled" | "unknown";
    outcome: "applied" | "not-applied" | "unresolved";
  }>;
  listJiraProjects?: (connectionId: string) => Promise<unknown>;
  listJiraBoards?: (connectionId: string) => Promise<unknown>;
  searchJiraBoards?: (payload: {
    connectionId: string;
    query?: string;
    cursor?: string;
    limit?: number;
    projectKeys?: string[];
  }) => Promise<unknown>;
  getJiraBoardView?: (payload: {
    connectionId: string;
    boardId: number;
    mode?: "issues" | "backlog" | "sprints";
    cursor?: string;
    sprintId?: number;
    quickFilterIds?: number[];
    assignee?: { kind: "user"; id: string } | { kind: "unassigned" };
    doneWithinDays?: 7 | 14 | 30 | 90;
    cacheOnly?: boolean;
    forceRefresh?: boolean;
    refreshInBackground?: boolean;
    projectKeys?: string[];
  }) => Promise<unknown>;
  listJiraBoardQuickFilters?: (payload: {
    connectionId: string;
    boardId: number;
    limit?: number;
    cursor?: string;
    cacheOnly?: boolean;
    forceRefresh?: boolean;
    refreshInBackground?: boolean;
  }) => Promise<unknown>;
  searchJiraUsers?: (payload: { connectionId: string; query: string; limit?: number }) => Promise<unknown>;
  listJiraTransitions?: (payload: {
    ref: { connectionId: string; issueId: string; issueKey: string };
  }) => Promise<unknown>;
  listJiraComments?: (payload: {
    ref: { connectionId: string; issueId: string; issueKey: string };
  }) => Promise<unknown>;
  previewJiraWrite?: (payload: JiraWritePreviewPayload) => Promise<JiraWriteConfirmationDto>;
  executeJiraWrite?: (payload: JiraWriteExecutePayload) => Promise<JiraWriteInvokeResultDto>;
  searchJiraIssues?: (payload: {
    connectionId: string;
    jql: string;
    limit?: number;
    cursor?: string;
    cacheOnly?: boolean;
    forceRefresh?: boolean;
    refreshInBackground?: boolean;
    projectKeys?: string[];
  }) => Promise<unknown>;
  getJiraIssue?: (payload: {
    connectionId: string;
    issueId: string;
    cacheOnly?: boolean;
    forceRefresh?: boolean;
    refreshInBackground?: boolean;
  }) => Promise<unknown>;
  getJiraAttachmentContent?: (payload: {
    connectionId: string;
    issueId: string;
    attachmentId: string;
  }) => Promise<{ mediaType: string; bytes: Uint8Array }>;
  saveJiraIssueAttachment?: (payload: {
    connectionId: string;
    issueId: string;
    attachmentId: string;
  }) => Promise<{ saved: boolean; filePath?: string }>;
  uploadJiraIssueAttachment?: (payload: {
    connectionId: string;
    issueId: string;
  }) => Promise<JiraAttachmentUploadResultDto>;
  /** The backend is on another machine and restricts this client. */
  isRemote: boolean;
  /** This renderer runs inside the desktop app's own window, whichever machine the backend is on. */
  hasNativeShell: boolean;
  /** Closes the live socket and stops reconnecting until the page is reloaded. Remote transports only. */
  suspendConnection?: () => void;
  /** Runtime platform and SSH administration capabilities. */
  sshCapabilitiesGet?: (payload?: { refresh?: boolean }) => Promise<SshRuntimeCapabilities>;
  sshTestStart?: (payload: { profileId: string; draft: Record<string, unknown> }) => Promise<{
    sessionId: string;
    mode: SshTestStatePayload["mode"];
    status: SshTestStatus;
  }>;
  sshTestStop?: (payload: { sessionId: string }) => Promise<{ ok: boolean }>;
  onSshTestState?: (handler: Handler<SshTestStatePayload>) => void;
  /** Native mobile host directory picker. Absent in ordinary browser tabs. */
  browseDirectory?: (initialPath?: string) => Promise<unknown>;
  browseFile?: (options?: {
    defaultPath?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }) => Promise<unknown>;
  /** Manual state refresh — refetches /api/state and broadcasts the result.
   * Provided by the remote transport (no-op or absent for the Electron one,
   * where state is push-updated). Used by the mobile pull-up-to-refresh
   * gesture. */
  refresh?: () => Promise<void>;
  getRemoteToken: () => string;
  setRemoteToken: (token: string) => void;
  onConnectionState: (handler: Handler<ConnectionStatePayload>) => void;
  /** Legacy reset method not yet promoted to StridetermAPI */
  resetAgentPrompts?: () => Promise<unknown>;
  // Core required methods:
  getState: () => Promise<CoreState>;
  onStateUpdated: (handler: (payload: CoreState) => void) => void;
  onTerminalData: (handler: (payload: TerminalDataPayload) => void) => void;
  /** Server-pushed replay for a newly subscribed session (remote only). */
  onTerminalReplay: (handler: (payload: TerminalReplayPayload) => void) => void;
  onTerminalExit: (handler: (payload: TerminalExitPayload) => void) => void;
  /** Server-pushed notice that an id was dropped from this socket's live routing
   *  set (panel removed). Remote-only; lets the client forget the id and
   *  re-subscribe if a same-id panel is recreated. Absent on the Electron
   *  transport (IPC streams everything). */
  onTerminalRemoved?: (handler: (payload: { sessionId: string }) => void) => void;
  /** Declare the complete set of terminal sessions this client renders.
   *  Idempotent; remote-only (a no-op on the Electron transport). */
  subscribeTerminals: (sessionIds: string[]) => void;
  /**
   * Remote only. Registers where to read what a terminal view already shows, which opts the
   * subscription into delta replays (see `TerminalReplayClaim`).
   */
  provideTerminalHave?: (provider: (sessionId: string) => TerminalReplayClaim | null) => void;
  /** Remote only. The replay last delivered for this id has been parsed: closes its timing marks. */
  noteTerminalReplayParsed?: (sessionId: string) => void;
  /** Ask the server to replay one already-subscribed session again on the current socket. Remote-only;
   *  false when the session is not subscribed or the socket is not open (nothing was sent). */
  requestTerminalReplay?: (sessionId: string) => boolean;
  /** A request the server refused while the connection is fine (remote-only). Not a disconnect: the
   *  socket, the terminal readiness and the host's connection state are untouched. */
  onRequestIssue?: (handler: Handler<RemoteRequestIssue>) => void;
  /** Declare the complete set of slim-core DETAIL resources this client renders
   *  (mounted git/docker/inbox/review panes). Idempotent; remote-only. The
   *  server pushes resource:invalidate for changed/new ones. */
  subscribeResources?: (resources: string[]) => void;
  /** Server-pushed notice that an interested detail resource changed. Remote-only. */
  onResourceInvalidate?: (handler: Handler<ResourceInvalidate>) => void;
  /** Fetch one detail resource on demand ({ resource, revision, data }). Remote-only. */
  fetchResourceDetail?: (resource: string) => Promise<ResourceDetail | null>;
  resizeTerminal: (sessionId: string, size: TerminalSize) => void;
  /**
   * `originWorkspaceId` names the workspace whose UI the user typed in — a
   * hint the backend validates against the session before crediting it with
   * work (an attached task's Primary tab lives in the task workspace while
   * its session id names the source workspace).
   * `pointerArrival` marks `data` as a click synthesised from a tap — see
   * `ipc-bridge.ts`.
   */
  writeTerminal: (
    sessionId: string,
    data: string,
    originWorkspaceId?: string,
    pointerArrival?: string,
    replyToSeq?: number,
  ) => void;
  submitTerminal: (sessionId: string, text: string, originWorkspaceId?: string) => void;
  activateWorkspace: (workspaceId: string) => Promise<unknown>;
  restartTerminal: (
    sessionId: string,
    options?: { sshPasswordSignIn?: boolean; agentSignIn?: boolean },
  ) => Promise<unknown>;
  getTerminalReplay: (sessionId: string) => Promise<TerminalReplayPayload>;
  regenerateRemoteToken: () => Promise<unknown>;
  saveProfile: (profile: ProfilePayload) => Promise<unknown>;
  deleteProfile: (profileId: string, options?: { taskAction?: "pause" | "stop" }) => Promise<unknown>;
  activateProfile: (profileId: string) => Promise<unknown>;
  /** Authoritative notice that a workspace or panel was removed from state, so
   *  its notification history can be dropped. Validated at this boundary, so a
   *  handler only ever sees a well-formed payload. */
  onNotificationTargetRemoved: (handler: Handler<NotificationTargetRemoved>) => void;
  /** strIDEterm approved a permission prompt on the user's behalf. Validated at
   *  this boundary too, so a handler only ever sees a well-formed payload. */
  onApprovalRecorded: (handler: Handler<ApprovalRecorded>) => void;
  /** A background closed-PR cleanup finished (result or unexpected error). Validated at this boundary. */
  onAzureClosedPrCleanupFinished: (handler: Handler<AzureClosedPrCleanupFinished>) => void;
  onClosedPrCleanupFinished: (handler: Handler<ClosedPrCleanupFinished>) => void;
  /** A long-running runtime operation finished (result or error). Validated at this boundary. */
  onOperationFinished: (handler: Handler<OperationFinished>) => () => void;
  onAutomationRunFinished: (handler: Handler<AutomationRunFinished>) => () => void;
  /** A review Git operation ended (result or error). Validated at this boundary. */
  onReviewGitOperation: (handler: Handler<ReviewGitOperationEvent>) => void;
  /** Throttled progress of an SSH file transfer. Validated at this boundary. */
  onSshFileTransferProgress: (handler: Handler<SshFileTransferProgress>) => void;
  /** An SSH file transfer ended (succeeded, failed or cancelled). Validated at this boundary. */
  onSshFileTransferFinished: (handler: Handler<SshFileTransferFinished>) => void;
  /** A paired phone opened a session (desktop only). Validated at this boundary. */
  onMobileSessionStarted?: (handler: Handler<MobileSessionStarted>) => void;
  onRemoteAuthFailures?: (handler: Handler<RemoteAuthFailures>) => void;
  attachmentList?: (payload: AttachmentWorkspaceRequest) => Promise<AttachmentRecord[]>;
  attachmentDelete?: (payload: AttachmentDeleteRequest) => Promise<AttachmentDeleteResult>;
  attachmentUploadBegin?: (payload: AttachmentUploadBeginRequest) => Promise<AttachmentUploadBeginResult>;
  attachmentUploadChunk?: (payload: AttachmentUploadChunkRequest) => Promise<AttachmentUploadChunkResult>;
  attachmentUploadFinish?: (payload: AttachmentTransferRequest) => Promise<AttachmentRecord>;
  attachmentUploadCancel?: (payload: AttachmentTransferRequest) => Promise<{ ok: true }>;
  attachmentRead?: (payload: AttachmentReadRequest) => Promise<AttachmentReadResult>;
  /** One block of a host workspace file, for saving it on this computer. Remote windows only. */
  fileReadChunk?: (payload: FileReadChunkRequest) => Promise<FileReadChunkResult>;
}

/** The transport as the stores call it: every method treated as present. A
 *  missing method still throws at the call site, as the `AnyApi` casts this
 *  replaces did, but payloads are now checked against the IPC bridge types —
 *  so a payload the main process's zod schema refuses (a vote sent as "10")
 *  fails the typecheck instead of failing silently at runtime. */
export type CallableTransport = Required<Transport>;

/** First argument of a transport method — for store actions that forward a
 *  payload unchanged, so their parameter is the IPC contract itself. */
export type TransportPayload<K extends keyof CallableTransport> = CallableTransport[K] extends (
  ...args: infer A
) => unknown
  ? A[0]
  : never;

// ---------------------------------------------------------------------------

function createEventHub(): EventHub {
  return {
    stateUpdated: new Set(),
    terminalData: new Set(),
    terminalReplay: new Set(),
    terminalExit: new Set(),
    terminalRemoved: new Set(),
    gitPushProgress: new Set(),
    connectionState: new Set(),
    sshAuthPrompt: new Set(),
    sshAuthPromptCancel: new Set(),
    sshHostKeyChange: new Set(),
    sshState: new Set(),
    sshConnectionState: new Set(),
    sshTestState: new Set(),
    sshKeyTransferState: new Set(),
    dockerLogsWrite: new Set(),
    dockerLogsClose: new Set(),
    dockerShellData: new Set(),
    dockerShellClose: new Set(),
    resourceInvalidate: new Set(),
    notificationTargetRemoved: new Set(),
    approvalRecorded: new Set(),
    azureClosedPrCleanupFinished: new Set(),
    closedPrCleanupFinished: new Set(),
    operationFinished: new Set(),
    automationRunFinished: new Set(),
    reviewGitOperation: new Set(),
    sshFileTransferProgress: new Set(),
    sshFileTransferFinished: new Set(),
    requestIssue: new Set(),
  };
}

function createRemoteClientId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  if (cryptoApi?.getRandomValues) {
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"));
    return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex
      .slice(8, 10)
      .join("")}-${hex.slice(10, 16).join("")}`;
  }
  return `client-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Map a slim-core resource key to the HTTP detail endpoint that serves it.
 * Mirrors the DETAIL_ROUTES table in remote-server.ts. Returns null for an
 * unknown key. prKeys may contain colons, so only the leading segment is the
 * type.
 */
function detailEndpointFor(resource: string): string | null {
  if (resource === "docker") return "/api/docker/detail";
  if (resource === "azure-inbox") return "/api/azure/inbox";
  if (resource === "github-inbox") return "/api/github/inbox";
  if (resource === "gitlab-inbox") return "/api/gitlab/inbox";
  if (resource === "gitea-inbox") return "/api/gitea/inbox";
  if (resource === "agent-prompts") return "/api/review-bridge/agent-prompts";
  const idx = resource.indexOf(":");
  if (idx < 0) return null;
  const type = resource.slice(0, idx);
  const id = resource.slice(idx + 1);
  if (!id) return null;
  const q = encodeURIComponent(id);
  switch (type) {
    case "git":
      return `/api/git/workspace-detail?workspaceId=${q}`;
    case "azure-pr":
      return `/api/azure/pull-request-detail?prKey=${q}`;
    case "github-pr":
      return `/api/github/pull-request-detail?prKey=${q}`;
    case "gitea-pr":
      return `/api/gitea/pull-request-detail?prKey=${q}`;
    case "gitlab-pr":
      return `/api/gitlab/pull-request-detail?prKey=${q}`;
    case "review-bridge":
      return `/api/review-bridge/pull-request?prKey=${q}`;
    default:
      return null;
  }
}

function bindElectronTransport(): Transport {
  const electronAttachments = window.strideterm as unknown as {
    attachmentList: (payload: AttachmentWorkspaceRequest) => Promise<unknown>;
    attachmentDelete: (payload: AttachmentDeleteRequest) => Promise<unknown>;
    attachmentUploadBegin: (payload: AttachmentUploadBeginRequest) => Promise<unknown>;
    attachmentUploadChunk: (payload: AttachmentUploadChunkRequest) => Promise<unknown>;
    attachmentUploadFinish: (payload: AttachmentTransferRequest) => Promise<unknown>;
    attachmentUploadCancel: (payload: AttachmentTransferRequest) => Promise<unknown>;
    attachmentRead: (payload: AttachmentReadRequest) => Promise<unknown>;
  };
  return {
    ...window.strideterm,
    isRemote: false,
    hasNativeShell: true,
    listSidebarNotes: window.strideterm.listSidebarNotes
      ? (scope) => window.strideterm.listSidebarNotes({ ...scope })
      : undefined,
    saveSidebarNote: window.strideterm.saveSidebarNote
      ? (note) => window.strideterm.saveSidebarNote({ ...note })
      : undefined,
    undoSidebarNote: window.strideterm.undoSidebarNote
      ? (note) => window.strideterm.undoSidebarNote({ ...note })
      : undefined,
    deleteSidebarNote: window.strideterm.deleteSidebarNote
      ? (note) => window.strideterm.deleteSidebarNote({ ...note })
      : undefined,
    setSidebarNoteColor: window.strideterm.setSidebarNoteColor
      ? (note) => window.strideterm.setSidebarNoteColor({ ...note })
      : undefined,
    saveInstallationNote: window.strideterm.saveInstallationNote
      ? (note) => window.strideterm.saveInstallationNote({ ...note })
      : undefined,
    undoInstallationNote: window.strideterm.undoInstallationNote
      ? (note) => window.strideterm.undoInstallationNote({ ...note })
      : undefined,
    savePeerGlobalNote: window.strideterm.savePeerGlobalNote
      ? (hostId, input) => window.strideterm.savePeerGlobalNote(hostId, { ...input })
      : undefined,
    undoPeerGlobalNote: window.strideterm.undoPeerGlobalNote
      ? (hostId, input) => window.strideterm.undoPeerGlobalNote(hostId, { ...input })
      : undefined,
    getRemoteToken: () => "",
    setRemoteToken: () => {},
    regenerateRemoteToken: () => window.strideterm.regenerateRemoteToken(),
    listRemoteSessions: async () => window.strideterm.listRemoteSessions(),
    revokeRemoteSessions: async (payload) => window.strideterm.revokeRemoteSessions(payload),
    saveProfile: (profile: ProfilePayload) => window.strideterm.saveProfile(profile),
    deleteProfile: (profileId: string, options?: { taskAction?: "pause" | "stop" }) =>
      window.strideterm.deleteProfile(profileId, options),
    activateProfile: (profileId: string) => window.strideterm.activateProfile(profileId),
    attachmentList: async (payload) => normalizeAttachmentList(await electronAttachments.attachmentList(payload)),
    attachmentDelete: async (payload) => {
      const result = await electronAttachments.attachmentDelete(payload);
      if (!result || typeof result !== "object" || (result as { ok?: unknown }).ok !== true) {
        throw new Error("Invalid attachment delete response");
      }
      return { ok: true };
    },
    attachmentUploadBegin: async (payload) =>
      parseUploadBegin(await electronAttachments.attachmentUploadBegin({ ...payload })),
    attachmentUploadChunk: async (payload) =>
      parseUploadChunk(await electronAttachments.attachmentUploadChunk({ ...payload })),
    attachmentUploadFinish: async (payload) =>
      parseAttachmentRecord(await electronAttachments.attachmentUploadFinish({ ...payload })),
    attachmentUploadCancel: async (payload) =>
      parseOk(await electronAttachments.attachmentUploadCancel({ ...payload })),
    attachmentRead: async (payload) => parseAttachmentRead(await electronAttachments.attachmentRead({ ...payload })),
    onConnectionState: () => {},
    readAgentUsage: window.strideterm.readAgentUsage
      ? (sessionId, forceRefresh) =>
          forceRefresh === undefined
            ? window.strideterm.readAgentUsage(sessionId)
            : window.strideterm.readAgentUsage(sessionId, forceRefresh)
      : undefined,
    addUsageAccountProfile: window.strideterm.addUsageAccountProfile,
    removeUsageAccountProfile: window.strideterm.removeUsageAccountProfile,
    updateAgentUsageSettings: window.strideterm.updateAgentUsageSettings,
    // Copied: a reactive proxy cannot cross the context bridge.
    startAgentHandoff: window.strideterm.startAgentHandoff
      ? (input) => window.strideterm.startAgentHandoff({ ...input, target: { ...input.target } })
      : undefined,
    getAgentHandoffOptions: window.strideterm.getAgentHandoffOptions
      ? (input) => window.strideterm.getAgentHandoffOptions({ ...input })
      : undefined,
    listAgentConversations: window.strideterm.listAgentConversations,
    listUsageHistorySeries: window.strideterm.listUsageHistorySeries,
    queryUsageHistory: window.strideterm.queryUsageHistory,
    openUsageHistory: window.strideterm.openUsageHistory,
    // Performance diagnostics: validate the main-process response at the IPC
    // boundary so a malformed snapshot surfaces as a controlled error instead
    // of a runtime crash deep in the panel's chart code.
    getPerformanceSnapshot: async () =>
      performanceSnapshotSchema.parse(await window.strideterm.getPerformanceSnapshot()),
    captureRendererCpuProfile: async () =>
      cpuProfileCaptureResultSchema.parse(await window.strideterm.captureRendererCpuProfile()),
    revealCpuProfile: async (filePath: string) =>
      revealResultSchema.parse(await window.strideterm.revealCpuProfile(filePath)),
    // Electron streams every session over IPC and repaints on attach via the
    // IPC getTerminalReplay; the WS subscribe/replay handshake is remote-only.
    onTerminalReplay: () => {},
    subscribeTerminals: () => {},
    // Validated here for the same reason the remote transport validates it: a
    // malformed payload must be dropped at the boundary rather than reaching a
    // store action that would delete the wrong history.
    onNotificationTargetRemoved: (handler: Handler<NotificationTargetRemoved>) => {
      window.strideterm.onNotificationTargetRemoved((payload: unknown) => {
        const parsed = notificationTargetRemovedSchema.safeParse(payload);
        if (!parsed.success) {
          rlog("warn", "notification:target-removed ignored: malformed payload");
          return;
        }
        handler(parsed.data);
      });
    },
    onApprovalRecorded: (handler: Handler<ApprovalRecorded>) => {
      window.strideterm.onApprovalRecorded?.((payload: unknown) => {
        const parsed = approvalRecordedSchema.safeParse(payload);
        if (!parsed.success) {
          rlog("warn", "approval:recorded ignored: malformed payload");
          return;
        }
        handler(parsed.data);
      });
    },
    onAzureClosedPrCleanupFinished: (handler: Handler<AzureClosedPrCleanupFinished>) => {
      window.strideterm.onAzureClosedPrCleanupFinished?.((payload: unknown) => {
        const parsed = azureClosedPrCleanupFinishedSchema.safeParse(payload);
        if (!parsed.success) {
          rlog("warn", "azure:closed-pr-cleanup:finished ignored: malformed payload");
          return;
        }
        handler(parsed.data);
      });
    },
    onClosedPrCleanupFinished: (handler: Handler<ClosedPrCleanupFinished>) => {
      window.strideterm.onClosedPrCleanupFinished?.((payload: unknown) => {
        const parsed = closedPrCleanupFinishedSchema.safeParse(payload);
        if (!parsed.success) {
          rlog("warn", "closed-pr-cleanup:finished ignored: malformed payload");
          return;
        }
        handler(parsed.data);
      });
    },
    onAutomationRunFinished: (handler: Handler<AutomationRunFinished>) => {
      return window.strideterm.onAutomationRunFinished((payload) => {
        const parsed = automationRunFinishedSchema.safeParse(payload);
        if (parsed.success) handler(parsed.data);
      });
    },
    onOperationFinished: (handler: Handler<OperationFinished>) => {
      const unsubscribe = window.strideterm.onOperationFinished?.((payload: unknown) => {
        const parsed = operationFinishedSchema.safeParse(payload);
        if (!parsed.success) {
          rlog("warn", "operation:finished ignored: malformed payload");
          return;
        }
        handler(parsed.data);
      });
      return () => unsubscribe?.();
    },
    onSandboxDenied: (handler: Handler<SandboxDeniedRequest>) => {
      const unsubscribe = window.strideterm.onSandboxDenied?.((payload: unknown) => {
        const parsed = sandboxDeniedRequestSchema.safeParse(payload);
        if (!parsed.success) {
          rlog("warn", "sandbox:denied ignored: malformed payload");
          return;
        }
        handler(parsed.data);
      });
      return () => unsubscribe?.();
    },
    onSandboxDeniedSettled: (handler: Handler<SandboxDeniedRequest>) => {
      const unsubscribe = window.strideterm.onSandboxDeniedSettled?.((payload: unknown) => {
        const parsed = sandboxDeniedRequestSchema.safeParse(payload);
        if (!parsed.success) return;
        handler(parsed.data);
      });
      return () => unsubscribe?.();
    },
    onPeerHostNoteChanged: (handler: Handler<PeerHostNoteChanged>) => {
      const unsubscribe = window.strideterm.onPeerHostNoteChanged?.((payload: unknown) => {
        const parsed = peerHostNoteChangedSchema.safeParse(payload);
        if (!parsed.success) {
          rlog("warn", "sidebar-notes:host-note-changed ignored: malformed payload");
          return;
        }
        handler(parsed.data);
      });
      return () => unsubscribe?.();
    },
    onPeerAttachmentCopyFinished: (handler: Handler<PeerAttachmentCopyFinished>) => {
      const unsubscribe = window.strideterm.onPeerAttachmentCopyFinished?.((payload: unknown) => {
        const parsed = peerAttachmentCopyFinishedSchema.safeParse(payload);
        if (!parsed.success) {
          rlog("warn", "attachment:peer-copy-finished ignored: malformed payload");
          return;
        }
        handler(parsed.data);
      });
      return () => unsubscribe?.();
    },
    onPeerAttachmentCopyProgress: (handler: Handler<PeerAttachmentCopyProgress>) => {
      const unsubscribe = window.strideterm.onPeerAttachmentCopyProgress?.((payload: unknown) => {
        const parsed = peerAttachmentCopyProgressSchema.safeParse(payload);
        if (parsed.success) handler(parsed.data);
      });
      return () => unsubscribe?.();
    },
    onReviewGitOperation: (handler: Handler<ReviewGitOperationEvent>) => {
      window.strideterm.onReviewGitOperation?.((payload: unknown) => {
        const parsed = reviewGitOperationEventSchema.safeParse(payload);
        if (!parsed.success) {
          rlog("warn", "review-git:operation ignored: malformed payload");
          return;
        }
        handler(parsed.data);
      });
    },
    onSshFileTransferProgress: (handler: Handler<SshFileTransferProgress>) => {
      window.strideterm.onSshFileTransferProgress?.((payload: unknown) => {
        const parsed = sshFileTransferProgressSchema.safeParse(payload);
        if (!parsed.success) {
          rlog("warn", "ssh-file:transfer-progress ignored: malformed payload");
          return;
        }
        handler(parsed.data);
      });
    },
    onSshFileTransferFinished: (handler: Handler<SshFileTransferFinished>) => {
      window.strideterm.onSshFileTransferFinished?.((payload: unknown) => {
        const parsed = sshFileTransferFinishedSchema.safeParse(payload);
        if (!parsed.success) {
          rlog("warn", "ssh-file:transfer-finished ignored: malformed payload");
          return;
        }
        handler(parsed.data);
      });
    },
    onMobileSessionStarted: (handler: Handler<MobileSessionStarted>) => {
      window.strideterm.onMobileSessionStarted?.((payload: unknown) => {
        const parsed = mobileSessionStartedSchema.safeParse(payload);
        if (!parsed.success) {
          rlog("warn", "mobile:session-started ignored: malformed payload");
          return;
        }
        handler(parsed.data);
      });
    },
    onRemoteAuthFailures: (handler: Handler<RemoteAuthFailures>) => {
      window.strideterm.onRemoteAuthFailures?.((payload: unknown) => {
        const parsed = remoteAuthFailuresSchema.safeParse(payload);
        if (!parsed.success) {
          rlog("warn", "remote:auth-failures ignored: malformed payload");
          return;
        }
        handler(parsed.data);
      });
    },
  };
}

export interface RemoteRequestInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface RemoteResponse {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
  /** The relay answered with its HTML bootstrap page instead of the API (an expired viewer cookie). */
  relayBootstrapRedirect?: boolean;
}

export interface RemoteSocketEventMap {
  open: unknown;
  message: { data: unknown };
  close: { code: number; reason: string };
  error: unknown;
}

export interface RemoteSocket {
  /** WebSocket numbering: 0 connecting, 1 open, 2 closing, 3 closed. */
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener<K extends keyof RemoteSocketEventMap>(
    type: K,
    handler: (event: RemoteSocketEventMap[K]) => void,
  ): void;
}

/** Everything `createRemoteTransport` needs from the environment it runs in. */
export interface RemoteTransportIo {
  /** Sent as `X-Strideterm-Client-Id` and as the socket's `clientId`. */
  clientId: string;
  getToken(): string;
  setToken(token: string): void;
  /** `pathname` includes the query string. A rejection is a network failure; a non-2xx status is a response. */
  request(pathname: string, init: RemoteRequestInit): Promise<RemoteResponse>;
  /** `params` are the socket's query parameters, in the order they are to appear. */
  openSocket(params: Record<string, string>): RemoteSocket;
  reload(): void;
}

const SOCKET_CONNECTING = 0;
const SOCKET_OPEN = 1;
const SOCKET_CLOSING = 2;
const SOCKET_CLOSED = 3;

export function createWebRemoteIo(): RemoteTransportIo {
  const query = new URLSearchParams(window.location.search);
  let token = query.get("token") || window.sessionStorage.getItem("strideterm-token") || "";
  const clientIdStorageKey = "strideterm-remote-client-id";
  let clientId = window.sessionStorage.getItem(clientIdStorageKey) || "";
  if (!clientId) {
    clientId = createRemoteClientId();
    window.sessionStorage.setItem(clientIdStorageKey, clientId);
  }

  function setToken(nextToken: string): void {
    token = String(nextToken || "").trim();
    if (token) {
      window.sessionStorage.setItem("strideterm-token", token);
      query.set("token", token);
      window.history.replaceState({}, "", `${window.location.pathname}?${query.toString()}`);
      return;
    }

    window.sessionStorage.removeItem("strideterm-token");
    query.delete("token");
    window.history.replaceState({}, "", window.location.pathname);
  }

  if (token) {
    setToken(token);
  }

  function isRelayBootstrapRedirect(response: Response): boolean {
    if (!response.redirected || !response.url) return false;
    try {
      const target = new URL(response.url, window.location.href);
      return target.origin === window.location.origin && target.pathname === "/__relay/bootstrap";
    } catch {
      return false;
    }
  }

  return {
    clientId,
    getToken: () => token,
    setToken,
    async request(pathname, init) {
      // Without a token we fall through to the cookie-based path: the
      // bootstrap redirect set `strideterm_session=…; HttpOnly` and the
      // browser attaches it to every same-origin fetch. The server's
      // `isAuthorized` accepts either, so dropping the Authorization
      // header is correct here. If both are missing the server will
      // 401 and the existing error path surfaces it.
      const headers = token ? { ...init.headers, Authorization: `Bearer ${token}` } : init.headers;
      const response = await fetch(pathname, { ...init, headers });
      return {
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        text: () => response.text(),
        json: () => response.json() as Promise<unknown>,
        relayBootstrapRedirect: isRelayBootstrapRedirect(response),
      };
    },
    openSocket(params) {
      // After the share-URL bootstrap, the token is gone from the URL and a
      // session cookie has taken over (server: SESSION_COOKIE_NAME). The
      // browser attaches that cookie to WS upgrade requests automatically,
      // so dropping the `?token=` segment is enough to keep working without
      // re-emitting the master token. External callers that still hold the
      // token (e.g. API clients) keep the old `?token=` form.
      const wsQuery = new URLSearchParams();
      if (token) wsQuery.set("token", token);
      for (const [key, value] of Object.entries(params)) wsQuery.set(key, value);
      const wsSuffix = wsQuery.toString();
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      return new WebSocket(
        `${protocol}//${window.location.host}/ws${wsSuffix ? `?${wsSuffix}` : ""}`,
      ) as unknown as RemoteSocket;
    },
    reload: () => window.location.reload(),
  };
}

/** The renderer-side view of the IPC the main process exposes for a profile that lives in another instance. */
export interface PeerBridge {
  /** Stable per-window id, already in the format the server accepts for X-Strideterm-Client-Id (/^[a-zA-Z0-9_-]{8,80}$/). */
  clientId: string;
  /** `pathname` includes the query string. A rejection is a network failure; any HTTP status is a resolved reply. */
  http(request: {
    method: string;
    pathname: string;
    headers: Record<string, string>;
    body?: string;
  }): Promise<{ status: number; headers: Record<string, string>; body: string }>;
  /** Opens the one logical socket, replacing any earlier one; events of a replaced socket must not be reported. */
  wsOpen(query: Record<string, string>): void;
  wsSend(data: string): void;
  wsClose(code?: number, reason?: string): void;
  onWsState(
    handler: (state: { state: "open" } | { state: "closed"; code: number; reason: string }) => void,
  ): () => void;
  onWsMessage(handler: (data: string) => void): () => void;
}

export function createPeerRemoteIo(bridge: PeerBridge): RemoteTransportIo {
  interface PeerSocket extends RemoteSocket {
    reportOpen(): void;
    reportClosed(code: number, reason: string): void;
    reportMessage(data: string): void;
  }
  let current: PeerSocket | null = null;
  let subscribed = false;

  function createPeerSocket(): PeerSocket {
    let readyState = SOCKET_CONNECTING;
    const handlers: { [K in keyof RemoteSocketEventMap]: Array<(event: RemoteSocketEventMap[K]) => void> } = {
      open: [],
      message: [],
      close: [],
      error: [],
    };
    const socket: PeerSocket = {
      get readyState() {
        return readyState;
      },
      send(data) {
        if (readyState !== SOCKET_OPEN) throw new Error("WebSocket is not open");
        bridge.wsSend(data);
      },
      close(code, reason) {
        if (readyState === SOCKET_CLOSING || readyState === SOCKET_CLOSED) return;
        readyState = SOCKET_CLOSING;
        if (current === socket) bridge.wsClose(code, reason);
      },
      addEventListener(type, handler) {
        (handlers[type] as Array<typeof handler>).push(handler);
      },
      reportOpen() {
        if (readyState !== SOCKET_CONNECTING) return;
        readyState = SOCKET_OPEN;
        handlers.open.forEach((handler) => handler(undefined));
      },
      reportClosed(code, reason) {
        if (readyState === SOCKET_CLOSED) return;
        readyState = SOCKET_CLOSED;
        if (current === socket) current = null;
        handlers.close.forEach((handler) => handler({ code, reason }));
      },
      reportMessage(data) {
        if (readyState !== SOCKET_OPEN && readyState !== SOCKET_CLOSING) return;
        handlers.message.forEach((handler) => handler({ data }));
      },
    };
    return socket;
  }

  function subscribe(): void {
    if (subscribed) return;
    subscribed = true;
    bridge.onWsState((state) => {
      if (state.state === "open") current?.reportOpen();
      else current?.reportClosed(state.code, state.reason);
    });
    bridge.onWsMessage((data) => current?.reportMessage(data));
  }

  return {
    clientId: bridge.clientId,
    getToken: () => "",
    setToken: () => {},
    async request(pathname, init) {
      const { signal } = init;
      const abortError = () => Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
      if (signal?.aborted) throw abortError();
      const pending = bridge.http({
        method: init.method,
        pathname,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
      });
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<never>((_, reject) => {
        if (!signal) return;
        onAbort = () => reject(abortError());
        signal.addEventListener("abort", onAbort, { once: true });
      });
      aborted.catch(() => {});
      let reply: Awaited<typeof pending>;
      try {
        reply = await Promise.race([pending, aborted]);
      } finally {
        if (onAbort) signal?.removeEventListener("abort", onAbort);
      }
      const headers = new Map(Object.entries(reply.headers).map(([name, value]) => [name.toLowerCase(), value]));
      return {
        status: reply.status,
        ok: reply.status >= 200 && reply.status < 300,
        headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
        text: async () => reply.body,
        json: async () => JSON.parse(reply.body) as unknown,
      };
    },
    openSocket(params) {
      subscribe();
      const socket = createPeerSocket();
      current = socket;
      bridge.wsOpen(params);
      return socket;
    },
    reload: () => window.location.reload(),
  };
}

function parsePeerDirectoryListing(value: unknown): PeerDirectoryListing {
  const listing = value as Partial<PeerDirectoryListing> | null;
  if (
    !listing ||
    typeof listing.path !== "string" ||
    (listing.parent !== null && typeof listing.parent !== "string") ||
    (listing.separator !== "/" && listing.separator !== "\\") ||
    !Array.isArray(listing.entries) ||
    !listing.entries.every((entry) => typeof entry?.name === "string") ||
    !Array.isArray(listing.roots) ||
    !listing.roots.every((root) => typeof root === "string") ||
    typeof listing.truncated !== "boolean"
  ) {
    throw new Error("The other desktop sent a folder list this version cannot read.");
  }
  return listing as PeerDirectoryListing;
}

export function createRemoteTransport(
  io: RemoteTransportIo = createWebRemoteIo(),
  options: { nativeShell?: boolean } = {},
): Transport {
  const nativeShell = options.nativeShell === true;
  const listeners = createEventHub();
  const remoteClientId = io.clientId;

  function readHost(): { postMessage?: (message: string) => void } | undefined {
    if (nativeShell) return undefined;
    return (window as unknown as Record<string, unknown>).StridetermHost as
      { postMessage?: (message: string) => void } | undefined;
  }

  const mobileHost = readHost();

  type SessionLostReason = "expired" | "revoked" | "superseded" | "unauthorized" | "temporarily-paused" | "unknown";
  let lastPostedConnectionState = "";
  let connectionGeneration = 0;
  const pendingTerminalReady = new Map<number, RemoteTerminalReadyRequest>();
  const terminalReadyDispatchAttempts = new Map<number, number>();
  /** What the renderer last said it is still waiting for, per pending request — names a timeout. */
  const terminalReadyWaitReasons = new Map<number, TerminalReadyReason>();
  let selectedRemoteTarget: RemoteTerminalReadyRequest["target"] | null = null;
  /** A readiness request was refused only because the current socket had not opened yet. */
  let terminalReadyAwaitingSocket = false;
  function emitConnectionState(payload: ConnectionStatePayload): void {
    if (!payload.connected) invalidateTerminalReady("disconnected");
    const currentPayload = { ...payload, connectionGeneration };
    listeners.connectionState.forEach((handler) => handler(currentPayload));
    const hostPayload = {
      type: "connection-state",
      connected: currentPayload.connected,
      reconnecting: Boolean(currentPayload.reconnecting),
      connectionGeneration,
      ...(typeof currentPayload.attempt === "number" && Number.isFinite(currentPayload.attempt)
        ? { attempt: Math.max(0, Math.min(1_000, Math.trunc(currentPayload.attempt))) }
        : {}),
      ...(typeof currentPayload.code === "number" && Number.isFinite(currentPayload.code)
        ? { code: Math.trunc(currentPayload.code) }
        : {}),
    };
    const serialized = JSON.stringify(hostPayload);
    if (serialized !== lastPostedConnectionState) {
      lastPostedConnectionState = serialized;
      postHost(hostPayload);
    }
  }

  /**
   * The same failures as `createRemoteIssue` words them for the web and phone clients, in terms of a window
   * of the desktop app that shows another computer's profile. Nothing here may tell the person to reload a
   * page, paste a token or reopen a terminal from an app.
   */
  function describePeerIssue({ kind, statusCode, message }: { kind?: string; statusCode: number; message: string }): {
    message: string;
    hint: string;
  } {
    if (statusCode === 401) {
      return {
        message: "The other computer did not accept this window.",
        hint: "Reconnect the window, or pair this desktop again from Profiles.",
      };
    }
    if (statusCode === 423 && /temporarily paused/i.test(message)) {
      return { message: "Access to the other computer is temporarily paused.", hint: "" };
    }
    if (statusCode === 403) return { message: message || "The other computer refused that.", hint: "" };
    if ([502, 503, 504, 530].includes(statusCode)) {
      return { message: "The other computer is temporarily unavailable.", hint: "It should come back on its own." };
    }
    if (kind === "ws-closed" || kind === "ws-error") {
      return { message: "The connection to the other computer was lost.", hint: "" };
    }
    if (kind === "network") {
      return {
        message: "Cannot reach the other computer right now.",
        hint: "Check that strIDEterm is running there and that both computers are on the same network.",
      };
    }
    return { message: message || "The connection to the other computer failed.", hint: "" };
  }

  interface RemoteIssueOptions {
    kind?: string;
    statusCode?: number;
    rawMessage?: string;
    recoverable?: boolean;
  }

  interface RemoteError extends Error {
    isRemoteTransport: boolean;
    statusCode: number;
    kind: string;
    recoverable: boolean;
    rawMessage: string;
    /** What to do about it, when there is something to do. Empty when there is not. */
    hint: string;
  }

  /**
   * The server answers every failure as `{"error":"<sentence>"}` — see `json()` in
   * `electron/backend/remote-server.ts`. This pulls the sentence out.
   *
   * WHY IT HAS TO. The HTTP path passes `await response.text()` as `rawMessage`, i.e. the whole
   * response BODY, and any status without its own branch below fell straight through to
   * `message = rawMessage`. So the banner rendered the raw envelope —
   * `{"error":"Mobile sessions cannot switch profiles"}` — braces, quotes and all, as one unbroken
   * token that a phone-width column cannot wrap. Three problems in one string: it looks like the app
   * leaked its plumbing, it stretches the layout, and the one part a person can act on is buried in
   * punctuation.
   *
   * Anything that is not that shape is returned unchanged, so a plain-text body, a proxy's HTML
   * error page or an empty body all behave exactly as before.
   */
  function unwrapServerError(rawBody: string): string {
    const trimmed = String(rawBody || "").trim();
    if (!trimmed.startsWith("{")) return trimmed;
    try {
      const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown };
      const sentence = parsed?.error ?? parsed?.message;
      return typeof sentence === "string" && sentence.trim() ? sentence.trim() : trimmed;
    } catch {
      // Body that starts like JSON and is not. Better the raw text than nothing.
      return trimmed;
    }
  }

  /**
   * Turns a transport failure into something a person can read and act on.
   *
   * Two fields, deliberately. `message` says what happened; `hint` says what to do about it, and is
   * empty when there is genuinely nothing — a banner that ends every failure with advice is a banner
   * whose advice stops being read. The 403 below is the case that prompted all of this: it is the
   * server refusing a profile switch inside a mobile session (by design — the ticket is minted for
   * one profile), and the phone's own menu is where that switch actually lives.
   */
  function createRemoteIssue({
    kind,
    statusCode = 0,
    rawMessage = "",
    recoverable = true,
  }: RemoteIssueOptions = {}): RemoteError {
    const normalizedMessage = unwrapServerError(rawMessage);
    let message = normalizedMessage;
    let hint = "";

    if (nativeShell) {
      ({ message, hint } = describePeerIssue({ kind, statusCode, message: normalizedMessage }));
    } else if (statusCode === 401) {
      message = "Remote token is missing or invalid.";
      hint = "Open this terminal again from the strIDEterm app to get a fresh one.";
    } else if (statusCode === 403 && /cannot switch profiles/i.test(normalizedMessage)) {
      // Not a fault, and the old banner made it look like one. Each mobile session is scoped to the
      // profile its ticket was minted for, so the switch is a new session rather than a request.
      message = "This session is tied to one profile.";
      hint = "Pick the other profile in the strIDEterm app — pull down the handle at the top of the screen.";
    } else if (statusCode === 403) {
      message = normalizedMessage || "The desktop refused that.";
      hint = "This phone may not be approved for it. Check the pairing on the desktop.";
    } else if (statusCode === 423 && /temporarily paused/i.test(normalizedMessage)) {
      message = "Remote UI access is temporarily paused on the desktop.";
      hint = "Ask someone at the desktop to resume access.";
    } else if (statusCode === 530 || /origin has been unregistered from argo tunnel/i.test(normalizedMessage)) {
      message = "Cloudflare tunnel is no longer connected to the desktop app.";
      hint = "Recreate the tunnel from the desktop app.";
    } else if ([502, 503, 504].includes(statusCode)) {
      message = "Remote workspace is temporarily unavailable. The desktop app or its local server may be restarting.";
      hint = "It should come back on its own. Reconnect if it does not.";
    } else if (kind === "ws-closed" || kind === "ws-error") {
      message = "Remote connection was lost. The desktop app or tunnel may have stopped.";
    } else if (kind === "network") {
      message = "Cannot reach the desktop right now.";
      hint = "Check that strIDEterm is running there and that this device is online.";
    } else if (!message) {
      message = "Remote connection failed.";
    }

    const error = new Error(message) as RemoteError;
    error.isRemoteTransport = true;
    error.statusCode = statusCode;
    error.kind = kind || "request-failed";
    error.recoverable = recoverable;
    error.rawMessage = normalizedMessage;
    error.hint = hint;
    return error;
  }

  interface WsMessage {
    cell?: TerminalSize["cell"];
    type: string;
    sessionId?: string;
    cols?: number;
    rows?: number;
    data?: string;
    text?: string;
    sessionIds?: string[];
    resources?: string[];
  }

  const reconnectBaseDelayMs = 500;
  const reconnectMaxDelayMs = 10_000;
  const webSocketConnectTimeoutMs = 10_000;
  const maxConsecutiveConnectTimeouts = 3;
  // An upgrade the server refuses can still look like a socket that OPENED: behind the phone's e2e
  // proxy the upgrade is accepted locally and closed afterwards ("unauthorized"). So "open" is not
  // evidence of a healthy connection. A socket counts as healthy once the server has said something
  // or it has stayed up this long; only then is the reconnect backoff / auth-close count forgiven.
  const webSocketStableMs = 5_000;
  const maxConsecutiveAuthCloses = 3;
  const pendingWsMessages: WsMessage[] = [];
  let ws: RemoteSocket | null = null;
  let reconnectTimer = 0;
  let webSocketConnectTimer = 0;
  let reconnectAttempt = 0;
  let consecutiveConnectTimeouts = 0;
  let consecutiveAuthCloses = 0;
  let openedOnce = false;
  const WAKE_PROBE_ATTEMPTS = 3;
  const WAKE_PROBE_TIMEOUT_MS = 2_500;
  const WAKE_PROBE_RETRY_DELAYS_MS = [250, 500];
  let wakeProbeEpoch = 0;
  let activeWakeProbe: { epoch: number; controller: AbortController | null } | null = null;
  // The complete set of terminal sessions this client currently renders. We
  // remember it so the subscription can be re-sent verbatim after every
  // reconnect (the server drops per-socket subscriptions on close). Empty until
  // the visibility owner sends the first set, so the socket stays in the
  // server's legacy (full-broadcast) mode until then.
  let lastTerminalSubscription: string[] = [];
  let hasSubscribedTerminals = false;
  let terminalHaveProvider: ((sessionId: string) => TerminalReplayClaim | null) | null = null;
  // Replays that arrived while nothing listened (the server may push one as soon as the socket opens).
  // The server counts them as delivered, so the next subscribe has to ask for them again.
  const missedReplays = new Set<string>();

  // Timing marks of the current socket, in `performance.now()` milliseconds. Durations and sizes only.
  let socketTiming = { startedAt: 0, openedAt: 0, subscribedAt: 0, reconnect: false, reported: false };
  const replayMarks = new Map<string, { receivedAt: number; chars: number; delta: boolean }>();

  /** Sends the remembered subscription; `replay` names ids to replay in full again. */
  function sendTerminalSubscribe(socket: RemoteSocket, replay: string[] = []): void {
    const forced = new Set([...replay, ...lastTerminalSubscription.filter((id) => missedReplays.has(id))]);
    missedReplays.clear();
    const have = terminalHaveProvider
      ? lastTerminalSubscription.flatMap((sessionId) => {
          const claim = forced.has(sessionId) ? null : terminalHaveProvider!(sessionId);
          return claim ? [{ sessionId, epoch: claim.epoch, seq: claim.seq }] : [];
        })
      : undefined;
    socketTiming.subscribedAt ||= performance.now();
    socket.send(
      JSON.stringify({
        type: "terminal:subscribe",
        sessionIds: lastTerminalSubscription,
        ...(forced.size ? { replay: [...forced] } : {}),
        ...(have ? { have } : {}),
      }),
    );
  }

  function noteTerminalReplayParsed(sessionId: string): void {
    const mark = replayMarks.get(sessionId);
    const timing = socketTiming;
    if (!mark || timing.reported || !timing.openedAt || nativeShell) return;
    timing.reported = true;
    const since = (at: number) => Math.max(0, Math.round(at - timing.openedAt));
    const report = {
      reconnect: timing.reconnect,
      delta: mark.delta,
      chars: mark.chars,
      // Clamped to what the desktop accepts: a page can live longer than a day.
      pageMs: Math.min(86_400_000, Math.max(0, Math.round(timing.openedAt))),
      openMs: Math.max(0, Math.round(timing.openedAt - timing.startedAt)),
      ...(timing.subscribedAt ? { subscribeMs: since(timing.subscribedAt) } : {}),
      replayMs: since(mark.receivedAt),
      parsedMs: since(performance.now()),
    };
    // A new message type: an app that does not know it logs one ignored message and nothing else.
    postHost({ type: "terminal-timing", connectionGeneration, ...report });
    if (ws?.readyState === SOCKET_OPEN) ws.send(JSON.stringify({ type: "client:terminal-timing", ...report }));
  }
  // The complete set of slim-core detail resources this client currently
  // renders — re-sent verbatim after every reconnect (the server drops
  // per-socket interests on close), so a fresh socket re-primes its
  // invalidations. Empty until the first pane declares interest.
  let lastResourceInterest: string[] = [];
  let hasDeclaredInterest = false;
  const desiredGitInterests = new Map<string, Omit<WsGitInterest, "type">>();

  // Slim-core protocol version this client speaks. Advertised on the WS upgrade
  // (?sp=) and every HTTP request (X-Strideterm-State-Protocol), so the server
  // serves this tab the RemoteStateV2 core + detail resources rather than a full
  // desktop payload.
  const STATE_PROTOCOL = 2;
  // Capabilities this client can use. Advertised alongside the protocol version
  // (WS `?caps=`, HTTP `X-Strideterm-Capabilities`); the server intersects them
  // with what it supports and selects the response contract accordingly.
  const STATE_CAPABILITIES = [
    "remote-core-v2",
    "resource-details-v1",
    REVIEW_PR_REVIEWER_ACTIONS_CAPABILITY,
    REVIEW_PR_TEAM_REVIEWERS_CAPABILITY,
  ];
  // Highest coreRevision this client has received (bootstrap or WS). Echoed back
  // on the WS `?rev=` so a reconnecting socket only gets a catch-up when the
  // server has newer state (bootstrap→WS handoff). -1 until the first snapshot.
  let lastCoreRevision = -1;
  let selectedProfileId: string | null = null;
  let selectedWorkspaceId: string | null = null;
  let selectedWorkspaceSnapshotId: string | null = null;
  let targetSelectionGeneration = 0;
  let activeTargetSelection: { requestId: number; controller: AbortController } | null = null;
  let cancelActiveBrowse: (() => void) | null = null;
  // The FIRST WS is created synchronously at construction — before the HTTP
  // bootstrap has recorded a revision — so its URL cannot carry `?rev=` and the
  // server holds bootstrap-once. Once we DO have a revision we send it as a
  // `state:sync` message so the server catches us up on anything that changed in
  // the [bootstrap, WS-open] window (no missed-update gap). Reconnects carry
  // `?rev=` in the URL, so this one-shot handoff only covers the first socket.
  let firstSocketNeedsSync = true;
  function maybeSendStateSync(): void {
    if (!firstSocketNeedsSync || lastCoreRevision < 0) return;
    const current = ws;
    if (current?.readyState !== SOCKET_OPEN) return;
    firstSocketNeedsSync = false;
    current.send(JSON.stringify({ type: "state:sync", rev: lastCoreRevision }));
  }
  function postHost(message: Record<string, unknown>): void {
    try {
      readHost()?.postMessage?.(JSON.stringify(message));
    } catch {
      /* The native viewer may have closed. */
    }
  }

  function sameTerminalReadyRequest(a: RemoteTerminalReadyRequest, b: RemoteTerminalReadyRequest): boolean {
    return (
      a.requestId === b.requestId &&
      a.documentEpoch === b.documentEpoch &&
      a.openAttempt === b.openAttempt &&
      a.connectionGeneration === b.connectionGeneration &&
      a.target.profileId === b.target.profileId &&
      a.target.workspaceId === b.target.workspaceId &&
      a.target.panelId === b.target.panelId
    );
  }

  function postTerminalReady(result: RemoteTerminalReadyResult): void {
    const { reason, ...answer } = result;
    postHost({ type: "terminal-ready", ...answer, ...(!answer.ready && reason ? { reason } : {}) });
  }

  function forgetTerminalReady(requestId: number): void {
    pendingTerminalReady.delete(requestId);
    terminalReadyDispatchAttempts.delete(requestId);
    terminalReadyWaitReasons.delete(requestId);
  }

  function invalidateTerminalReady(reason: TerminalReadyReason): void {
    for (const request of pendingTerminalReady.values()) {
      postTerminalReady({ ...request, ready: false, viewKind: "empty-state", reason });
    }
    pendingTerminalReady.clear();
    terminalReadyDispatchAttempts.clear();
    terminalReadyWaitReasons.clear();
  }

  /** Why this transport cannot vouch for `request` right now, or null when it can. */
  function terminalReadyRefusal(request: RemoteTerminalReadyRequest): TerminalReadyReason | null {
    if (request.connectionGeneration !== connectionGeneration) return "stale-generation";
    if (ws?.readyState !== SOCKET_OPEN) {
      return ws?.readyState === SOCKET_CONNECTING ? "socket-connecting" : "socket-closed";
    }
    if (
      !selectedRemoteTarget ||
      selectedRemoteTarget.profileId !== request.target.profileId ||
      selectedRemoteTarget.workspaceId !== request.target.workspaceId ||
      selectedRemoteTarget.panelId !== request.target.panelId
    ) {
      return "target-mismatch";
    }
    return null;
  }

  function dispatchTerminalReadyRequest(request: RemoteTerminalReadyRequest): void {
    if (pendingTerminalReady.get(request.requestId) !== request) return;
    const attempts = (terminalReadyDispatchAttempts.get(request.requestId) || 0) + 1;
    terminalReadyDispatchAttempts.set(request.requestId, attempts);
    if (attempts > TERMINAL_READY_MAX_DISPATCH_ATTEMPTS) {
      const reason =
        terminalReadyWaitReasons.get(request.requestId) === "replay-pending" ? "replay-timeout" : "timeout";
      forgetTerminalReady(request.requestId);
      rlog("warn", "remote terminal readiness timed out", {
        requestId: request.requestId,
        connectionGeneration: request.connectionGeneration,
        attempts: attempts - 1,
        reason,
      });
      postTerminalReady({ ...request, ready: false, viewKind: "empty-state", reason });
      return;
    }
    window.dispatchEvent(
      new CustomEvent("strideterm:remote-terminal-ready-request", {
        detail: {
          ...request,
          respond: (ready: boolean, viewKind: RemoteTerminalReadyResult["viewKind"], reason?: TerminalReadyReason) =>
            acceptTerminalReadyResult({ ...request, ready, viewKind, reason }),
          // The renderer is holding the request on purpose; the next dispatch asks again.
          waiting: (reason: TerminalReadyReason) => {
            const known = terminalReadyReason(reason);
            if (known && pendingTerminalReady.get(request.requestId) === request) {
              terminalReadyWaitReasons.set(request.requestId, known);
            }
          },
        },
      }),
    );
    window.setTimeout(() => dispatchTerminalReadyRequest(request), 300);
  }

  function isTerminalReadyRequest(
    value: unknown,
  ): value is RemoteTerminalReadyRequest & Partial<Pick<RemoteTerminalReadyResult, "ready" | "viewKind">> {
    if (!value || typeof value !== "object") return false;
    const candidate = value as Partial<RemoteTerminalReadyRequest>;
    const target = candidate.target;
    return (
      Number.isSafeInteger(candidate.requestId) &&
      Number.isSafeInteger(candidate.documentEpoch) &&
      Number.isSafeInteger(candidate.openAttempt) &&
      Number.isSafeInteger(candidate.connectionGeneration) &&
      !!target &&
      typeof target.profileId === "string" &&
      (typeof target.workspaceId === "string" || target.workspaceId === null) &&
      (typeof target.panelId === "string" || target.panelId === null)
    );
  }

  function acceptTerminalReadyResult(value: unknown): void {
    if (!value || typeof value !== "object") return;
    const result = value as Partial<RemoteTerminalReadyResult>;
    if (!isTerminalReadyRequest(result) || typeof result.ready !== "boolean") return;
    if (result.viewKind !== "terminal" && result.viewKind !== "nonterminal" && result.viewKind !== "empty-state")
      return;
    const pending = pendingTerminalReady.get(result.requestId);
    if (!pending || !sameTerminalReadyRequest(pending, result)) return;
    const refusal = result.ready ? terminalReadyRefusal(pending) : null;
    const ready = result.ready && !refusal;
    forgetTerminalReady(result.requestId);
    postTerminalReady({
      ...pending,
      ready,
      viewKind: result.viewKind,
      ...(ready ? {} : { reason: refusal ?? terminalReadyReason((value as { reason?: unknown }).reason) }),
    });
  }

  function noteCoreRevision(state: unknown): void {
    const stateRecord = state as {
      remoteClient?: { profileId?: string; activeWorkspaceId?: string };
      workspace?: { workspace?: { id?: unknown } | null; project?: { id?: unknown } | null } | null;
    };
    const selection = stateRecord?.remoteClient;
    const nextProfileId = typeof selection?.profileId === "string" && selection.profileId ? selection.profileId : null;
    const nextWorkspaceId =
      typeof selection?.activeWorkspaceId === "string" && selection.activeWorkspaceId
        ? selection.activeWorkspaceId
        : null;
    if (cancelActiveBrowse && (nextProfileId !== selectedProfileId || nextWorkspaceId !== selectedWorkspaceId)) {
      cancelActiveBrowse();
    }
    selectedProfileId = nextProfileId;
    selectedWorkspaceId = nextWorkspaceId;
    const scopedWorkspace = stateRecord?.workspace?.workspace || stateRecord?.workspace?.project;
    selectedWorkspaceSnapshotId = typeof scopedWorkspace?.id === "string" ? scopedWorkspace.id : null;
    const { target: nextTarget, workspaceName, panelName } = resolveRemoteSelection(state);
    const panelId = nextTarget.panelId;
    if (
      selectedRemoteTarget &&
      (selectedRemoteTarget.profileId !== nextTarget.profileId ||
        selectedRemoteTarget.workspaceId !== nextTarget.workspaceId ||
        selectedRemoteTarget.panelId !== nextTarget.panelId)
    ) {
      invalidateTerminalReady("target-changed");
    }
    selectedRemoteTarget = nextTarget;
    if (selection?.profileId)
      postHost({
        type: "selection-changed",
        profileId: selection.profileId,
        workspaceId: selection.activeWorkspaceId || null,
        ...(workspaceName ? { workspaceName } : {}),
        ...(panelId ? { panelId } : {}),
        ...(panelName ? { panelName } : {}),
      });
    const rev = (state as { coreRevision?: unknown })?.coreRevision;
    if (typeof rev === "number" && rev > lastCoreRevision) lastCoreRevision = rev;
    // A freshly-recorded revision may be the one the first socket was waiting to
    // hand off (bootstrap completed after the socket opened).
    maybeSendStateSync();
  }
  // Per-path ETag cache for GET revalidation (bootstrap /api/state + detail
  // refetches). We send If-None-Match and, on a 304, reuse the cached body — the
  // server skips re-serializing/re-sending an unchanged resource. Supplementary:
  // correctness never depends on it (a cache miss just refetches in full).
  const etagCache = new Map<string, { etag: string; body: unknown }>();

  function buildWsParams(): Record<string, string> {
    const params: Record<string, string> = {
      clientId: remoteClientId,
      sp: String(STATE_PROTOCOL),
      caps: STATE_CAPABILITIES.join(","),
    };
    // Only once we have a bootstrap revision — the first connect omits it so the
    // server holds bootstrap-once (no redundant initial frame) and lets the HTTP
    // /api/state bootstrap deliver the first snapshot.
    if (lastCoreRevision >= 0) params.rev = String(lastCoreRevision);
    if (!nativeShell) {
      // This page takes delta replays and re-sends its subscription on open: no broadcast before that.
      if (hasSubscribedTerminals) params.trd = "1";
      // A fresh document has subscribed to nothing yet: have its selected terminal pushed right away.
      else if (!openedOnce) params.trp = "1";
    }
    return params;
  }

  function flushPendingWsMessages(): void {
    const current = ws;
    if (!current || current.readyState !== SOCKET_OPEN) {
      return;
    }
    while (pendingWsMessages.length > 0 && current.readyState === SOCKET_OPEN) {
      current.send(JSON.stringify(pendingWsMessages.shift()));
    }
  }

  /** The server explicitly ended this session (`closeSessionSockets`/idle expiry send 1008). */
  function isExplicitAuthClose(event: RemoteSocketEventMap["close"]): boolean {
    return event.code === 1008;
  }

  /**
   * Maps the server's close reason (see `closeSessionSockets`/`endMobileSession`) onto the allowlist the
   * host is told. Unrecognised text collapses to `unknown` so nothing else crosses the channel.
   */
  function sessionLostReasonFromClose(reason: string | undefined): SessionLostReason {
    const text = reason || "";
    if (/revoked/i.test(text)) return "revoked";
    if (/superseded/i.test(text)) return "superseded";
    if (/expired/i.test(text)) return "expired";
    if (/unauthori[sz]ed/i.test(text)) return "unauthorized";
    if (/temporarily-paused/i.test(text)) return "temporarily-paused";
    return "unknown";
  }

  /** The upgrade was refused for lack of a session; the relay proxy reports it as a close reason. */
  function isUnauthorizedClose(event: RemoteSocketEventMap["close"]): boolean {
    return /unauthori[sz]ed/i.test(event.reason || "");
  }

  function scheduleReconnect(error: RemoteError, code = 0): void {
    if (reconnectTimer) {
      return;
    }
    // A suspended client does not reconnect, and that is the whole point of suspending it: the mobile
    // app puts this page to sleep when it has been in the background past its grace period, and a
    // reconnect loop would keep the relay stream — and the mobile data — alive behind a screen nobody
    // is looking at (production hardening §5 "Session" 6).
    if (suspended) {
      emitConnectionState({ connected: false, reconnecting: false, message: SUSPENDED_MESSAGE, code });
      return;
    }
    reconnectAttempt += 1;
    const delay = Math.min(reconnectMaxDelayMs, reconnectBaseDelayMs * 2 ** Math.min(reconnectAttempt - 1, 5));
    const reconnectAt = Date.now() + delay;
    if (!activeWakeProbe) {
      emitConnectionState({
        connected: false,
        reconnecting: true,
        message: `${error.message} Reconnecting in ${Math.round(delay / 1000)}s...`,
        code,
        attempt: reconnectAttempt,
        reconnectAt,
      });
    }
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = 0;
      connectWebSocket();
    }, delay);
  }

  /** Invoke every listener for one event, isolating each call — a listener
   *  that throws must not stop the remaining listeners for the same event
   *  from running (Set#forEach would otherwise abort mid-iteration). */
  function safeDispatch<T>(handlers: Set<Handler<T>>, payload: T, label: string): void {
    for (const handler of handlers) {
      try {
        handler(payload);
      } catch (err) {
        rlog("warn", `transport listener threw (${label})`, { err: (err as Error)?.message || String(err) });
      }
    }
  }

  function handleWsMessage(event: RemoteSocketEventMap["message"], socketGeneration: number): void {
    let message: { type: string; payload: unknown };
    try {
      message = JSON.parse(event.data as string) as { type: string; payload: unknown };
    } catch (err) {
      // A tunnel/proxy in front of the WS can inject a non-JSON frame (e.g. an
      // HTML error body) — drop it instead of throwing and losing every
      // subsequent frame's listeners on this socket.
      rlog("warn", "WS message ignored: malformed JSON", { err: (err as Error)?.message || String(err) });
      return;
    }
    if (message.type === "state:updated") {
      emitConnectionState({ connected: true, message: "" });
      noteCoreRevision(message.payload);
      safeDispatch(listeners.stateUpdated, message.payload as CoreState, "stateUpdated");
    }
    if (message.type === "terminal:replay") {
      const replay = message.payload as TerminalReplayPayload;
      if (!listeners.terminalReplay.size && replay.sessionId) missedReplays.add(replay.sessionId);
      replayMarks.set(replay.sessionId || "", {
        receivedAt: performance.now(),
        chars: replay.data?.length ?? 0,
        delta: replay.delta === true,
      });
      safeDispatch(
        listeners.terminalReplay,
        { ...(message.payload as TerminalReplayPayload), connectionGeneration: socketGeneration },
        "terminalReplay",
      );
    }
    if (message.type === "terminal:data") {
      safeDispatch(listeners.terminalData, message.payload as TerminalDataPayload, "terminalData");
    }
    if (message.type === "terminal:exit") {
      safeDispatch(listeners.terminalExit, message.payload as TerminalExitPayload, "terminalExit");
    }
    if (message.type === "git:push-progress") {
      safeDispatch(listeners.gitPushProgress, message.payload as GitPushProgressPayload, "gitPushProgress");
    }
    if (message.type === "terminal:removed") {
      const removedId = (message.payload as { sessionId?: string })?.sessionId || "";
      if (removedId) {
        // Forget it from our subscription memory BEFORE notifying listeners, so
        // the resync they trigger isn't suppressed by subscribeTerminals' own
        // idempotence guard (which compares against lastTerminalSubscription).
        lastTerminalSubscription = lastTerminalSubscription.filter((id) => id !== removedId);
        safeDispatch(listeners.terminalRemoved, { sessionId: removedId }, "terminalRemoved");
      }
    }
    if (message.type === NOTIFICATION_TARGET_REMOVED_CHANNEL) {
      const parsed = notificationTargetRemovedSchema.safeParse(message.payload);
      if (parsed.success) {
        safeDispatch(listeners.notificationTargetRemoved, parsed.data, "notificationTargetRemoved");
      } else {
        rlog("warn", "notification:target-removed ignored: malformed payload");
      }
    }
    if (message.type === APPROVAL_RECORDED_CHANNEL) {
      const parsed = approvalRecordedSchema.safeParse(message.payload);
      if (parsed.success) {
        safeDispatch(listeners.approvalRecorded, parsed.data, "approvalRecorded");
      } else {
        rlog("warn", "approval:recorded ignored: malformed payload");
      }
    }
    if (message.type === AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL) {
      const parsed = azureClosedPrCleanupFinishedSchema.safeParse(message.payload);
      if (parsed.success) {
        safeDispatch(listeners.azureClosedPrCleanupFinished, parsed.data, "azureClosedPrCleanupFinished");
      } else {
        rlog("warn", "azure:closed-pr-cleanup:finished ignored: malformed payload");
      }
    }
    if (message.type === CLOSED_PR_CLEANUP_FINISHED_CHANNEL) {
      const parsed = closedPrCleanupFinishedSchema.safeParse(message.payload);
      if (parsed.success) {
        safeDispatch(listeners.closedPrCleanupFinished, parsed.data, "closedPrCleanupFinished");
      } else {
        rlog("warn", "closed-pr-cleanup:finished ignored: malformed payload");
      }
    }
    if (message.type === AUTOMATION_RUN_FINISHED_CHANNEL) {
      const parsed = automationRunFinishedSchema.safeParse(message.payload);
      if (parsed.success) safeDispatch(listeners.automationRunFinished, parsed.data, "automationRunFinished");
    }
    if (message.type === OPERATION_FINISHED_CHANNEL) {
      const parsed = operationFinishedSchema.safeParse(message.payload);
      if (parsed.success) {
        safeDispatch(listeners.operationFinished, parsed.data, "operationFinished");
      } else {
        rlog("warn", "operation:finished ignored: malformed payload");
      }
    }
    if (message.type === REVIEW_GIT_OPERATION_CHANNEL) {
      const parsed = reviewGitOperationEventSchema.safeParse(message.payload);
      if (parsed.success) {
        safeDispatch(listeners.reviewGitOperation, parsed.data, "reviewGitOperation");
      } else {
        rlog("warn", "review-git:operation ignored: malformed payload");
      }
    }
    if (message.type === SSH_FILE_TRANSFER_PROGRESS_CHANNEL) {
      const parsed = sshFileTransferProgressSchema.safeParse(message.payload);
      if (parsed.success) {
        safeDispatch(listeners.sshFileTransferProgress, parsed.data, "sshFileTransferProgress");
      } else {
        rlog("warn", "ssh-file:transfer-progress ignored: malformed payload");
      }
    }
    if (message.type === SSH_FILE_TRANSFER_FINISHED_CHANNEL) {
      const parsed = sshFileTransferFinishedSchema.safeParse(message.payload);
      if (parsed.success) {
        safeDispatch(listeners.sshFileTransferFinished, parsed.data, "sshFileTransferFinished");
      } else {
        rlog("warn", "ssh-file:transfer-finished ignored: malformed payload");
      }
    }
    if (message.type === "ssh:auth-prompt") {
      safeDispatch(listeners.sshAuthPrompt, message.payload as SshAuthRequest, "sshAuthPrompt");
    }
    if (message.type === "ssh:auth-prompt-cancel") {
      safeDispatch(listeners.sshAuthPromptCancel, message.payload as SshAuthPromptCancel, "sshAuthPromptCancel");
    }
    if (message.type === "ssh:host-key-change") {
      safeDispatch(listeners.sshHostKeyChange, message.payload as Record<string, unknown>, "sshHostKeyChange");
    }
    if (message.type === "ssh:state") {
      safeDispatch(listeners.sshState, message.payload as Record<string, unknown>, "sshState");
    }
    if (message.type === "ssh:connection-state") {
      safeDispatch(listeners.sshConnectionState, message.payload as SshConnectionState, "sshConnectionState");
    }
    if (message.type === "ssh:test:state") {
      safeDispatch(listeners.sshTestState, message.payload as SshTestStatePayload, "sshTestState");
    }
    if (message.type === "docker:logs:write") {
      safeDispatch(
        listeners.dockerLogsWrite,
        message.payload as { sessionId: string; data: string },
        "dockerLogsWrite",
      );
    }
    if (message.type === "docker:logs:close") {
      safeDispatch(
        listeners.dockerLogsClose,
        message.payload as { sessionId: string; code: number | null },
        "dockerLogsClose",
      );
    }
    if (message.type === "docker:shell:data") {
      safeDispatch(
        listeners.dockerShellData,
        message.payload as { sessionId: string; data: string },
        "dockerShellData",
      );
    }
    if (message.type === "docker:shell:close") {
      safeDispatch(
        listeners.dockerShellClose,
        message.payload as { sessionId: string; code: number | null },
        "dockerShellClose",
      );
    }
    if (message.type === "resource:invalidate") {
      const payload = (message.payload || {}) as { resource?: string; revision?: string };
      if (payload.resource) {
        safeDispatch(
          listeners.resourceInvalidate,
          { resource: payload.resource!, revision: String(payload.revision || "") },
          "resourceInvalidate",
        );
      }
    }
  }

  function connectWebSocket(): void {
    invalidateTerminalReady("reconnecting");
    connectionGeneration += 1;
    const socketGeneration = connectionGeneration;
    replayMarks.clear();
    socketTiming = {
      startedAt: performance.now(),
      openedAt: 0,
      subscribedAt: 0,
      reconnect: openedOnce,
      reported: false,
    };
    const nextWs = io.openSocket(buildWsParams());
    ws = nextWs;
    const connectTimeout = window.setTimeout(() => {
      if (ws !== nextWs || nextWs.readyState !== SOCKET_CONNECTING) return;
      webSocketConnectTimer = 0;
      consecutiveConnectTimeouts += 1;
      const error = createRemoteIssue({ kind: "ws-error", rawMessage: "WebSocket handshake timed out" });
      // Detach before close: browsers may deliver `close` synchronously or much later, and neither
      // path may schedule another reconnect on top of this timeout's single verdict.
      ws = null;
      try {
        nextWs.close();
      } catch {
        // Already gone.
      }
      if (consecutiveConnectTimeouts >= maxConsecutiveConnectTimeouts) {
        emitConnectionState({
          connected: false,
          reconnecting: false,
          message: error.message,
          code: 0,
          attempt: consecutiveConnectTimeouts,
        });
        return;
      }
      scheduleReconnect(error);
    }, webSocketConnectTimeoutMs);
    webSocketConnectTimer = connectTimeout;

    const clearConnectTimeout = () => {
      window.clearTimeout(connectTimeout);
      if (webSocketConnectTimer === connectTimeout) webSocketConnectTimer = 0;
    };

    let stableTimer = 0;
    const clearStableTimer = () => {
      if (stableTimer) window.clearTimeout(stableTimer);
      stableTimer = 0;
    };
    // The connection proved itself: forgive the backoff and the auth-close count.
    const markHealthy = () => {
      if (ws !== nextWs) return;
      clearStableTimer();
      reconnectAttempt = 0;
      consecutiveAuthCloses = 0;
    };

    nextWs.addEventListener("open", () => {
      if (ws !== nextWs) return;
      clearConnectTimeout();
      cancelWakeProbe();
      const reconnected = openedOnce;
      openedOnce = true;
      socketTiming.openedAt = performance.now();
      // reconnectAttempt is deliberately NOT reset here — see `webSocketStableMs`.
      consecutiveConnectTimeouts = 0;
      clearStableTimer();
      stableTimer = window.setTimeout(markHealthy, webSocketStableMs);
      // An HTTP reply may already have told the host this generation is connected, and the host
      // asked for readiness before the socket could answer. The dedupe would swallow this open as
      // identical, leaving that refusal as the last word; the host must hear the socket is usable.
      if (terminalReadyAwaitingSocket) {
        terminalReadyAwaitingSocket = false;
        lastPostedConnectionState = "";
      }
      emitConnectionState({ connected: true, message: "", reconnected });
      flushPendingWsMessages();
      // Re-send the full terminal subscription so the server rebuilds this
      // socket's filtered routing + replays each session. Only after the
      // visibility owner has subscribed at least once, so a fresh connection
      // stays in legacy mode until the app knows what's visible.
      if (hasSubscribedTerminals && nextWs.readyState === SOCKET_OPEN) {
        sendTerminalSubscribe(nextWs);
      }
      // Re-declare detail-resource interest so the server re-primes invalidations
      // for this fresh socket (interests are per-socket and dropped on close).
      if (hasDeclaredInterest && nextWs.readyState === SOCKET_OPEN) {
        nextWs.send(JSON.stringify({ type: "resource:interest", resources: lastResourceInterest }));
      }
      for (const interest of desiredGitInterests.values()) {
        if (nextWs.readyState !== SOCKET_OPEN) break;
        nextWs.send(JSON.stringify({ type: "git:interest", ...interest }));
      }
      sendForegroundPresence(nextWs);
      // First-connect bootstrap handoff: if we already hold a bootstrap revision,
      // tell the server so it catches us up on any change in the [bootstrap, open]
      // window that the rev-less first WS URL couldn't advertise.
      //
      // Reconnect resync is SINGLE-PATH: the fresh socket's URL already carries
      // `?rev=lastCoreRevision` (buildWsParams, since we've bootstrapped), so the
      // server sends exactly one catch-up core when — and only when — its
      // revision differs from ours (newer state, OR a lower revision after a
      // server restart). We deliberately do NOT also `GET /api/state` here: that
      // would transfer the core a second time over HTTP on a stale reconnect
      // (plan success-criterion: "transferred once, not through both paths").
      // A no-change reconnect therefore transfers zero state bytes.
      maybeSendStateSync();
    });

    nextWs.addEventListener("message", (event) => {
      if (ws !== nextWs) return;
      markHealthy();
      handleWsMessage(event, socketGeneration);
    });

    nextWs.addEventListener("close", (event) => {
      if (ws !== nextWs) return;
      clearConnectTimeout();
      clearStableTimer();
      // A refused session is not a flaky network: the same verdict as an HTTP 401. The explicit
      // server close (1008) is decisive; the "unauthorized" reason is repeatable-by-accident so it
      // takes several in a row, with no healthy connection in between.
      if (isExplicitAuthClose(event)) {
        rlog("warn", "WebSocket closed by the server as a lost session", { code: event.code });
        reportSessionLost(sessionLostReasonFromClose(event.reason));
        return;
      }
      if (isUnauthorizedClose(event)) {
        consecutiveAuthCloses += 1;
        if (consecutiveAuthCloses >= maxConsecutiveAuthCloses) {
          rlog("warn", "WebSocket repeatedly refused as unauthorized; treating the session as lost", {
            closes: consecutiveAuthCloses,
          });
          reportSessionLost("unauthorized");
          return;
        }
      }
      const error = createRemoteIssue({
        kind: "ws-closed",
        rawMessage: event.reason || "",
      });
      scheduleReconnect(error, event.code || 0);
    });

    nextWs.addEventListener("error", () => {
      if (ws !== nextWs) return;
      if (activeWakeProbe) return;
      const error = createRemoteIssue({ kind: "ws-error" });
      emitConnectionState({
        connected: false,
        reconnecting: true,
        message: error.message,
        code: 0,
        attempt: reconnectAttempt + 1,
      });
    });
  }

  connectWebSocket();

  // --------------------------------------------------------------------
  // Host-driven suspend/resume (production hardening §5 "Session" 6).
  //
  // WHY THE HOST AND NOT `visibilitychange`. A WebView inside a backgrounded Android app is not a
  // hidden tab: the app is still running, the page is still live, and Android does not reliably
  // suspend a WebView's JavaScript or its sockets — so a terminal that is streaming output keeps
  // streaming it, over the relay, on the user's mobile data, behind a screen that is off. Only the
  // HOST knows the app went to the background and how long ago, and only the host knows its own grace
  // period, so the host is what decides.
  //
  // WHAT SUSPEND IS AND IS NOT. It closes the socket and stops reconnecting; it does NOT reload,
  // navigate, or clear anything. The page keeps its DOM and its stores, which is what lets a return
  // after a two-minute background be a reconnect rather than a fresh session — and what keeps the
  // half-typed command in the input bar. If the SESSION itself has expired in the meantime, `resume`
  // fails the ordinary way and the host re-bootstraps.
  //
  // The bridge is a small object on `window` because that is the surface a WebView host can call
  // (`runJavaScript`). It exposes exactly two verbs and one read; nothing here can send terminal
  // input, request a credential, or reach anything the page could not already reach.
  const SUSPENDED_MESSAGE = nativeShell
    ? "The connection to the other computer is paused."
    : "Paused while the app is in the background.";
  /**
   * Two banners, because there are two readers and only one of them has a host behind them.
   *
   * On a phone the native app is watching (see `reportSessionLost`) and a new session is already on
   * its way, so the only useful thing to say is "wait". In a plain browser tab nothing is coming: the
   * person reading it IS the recovery mechanism, and telling them the app will handle it would be a
   * promise nobody kept.
   */
  const SESSION_LOST_HOSTED_MESSAGE = "Session ended. Reopening from the app…";
  const SESSION_LOST_MESSAGE = nativeShell
    ? "The session on the other computer ended."
    : "Session ended. Reload this page to start a new one.";
  let suspended = false;
  /**
   * Latched the first time the server answers 401, cleared by a resume.
   *
   * WHAT THIS STOPS. A page whose session cookie is gone keeps polling: `/api/state` on every resume
   * probe, `/api/attention/sync` on every attention change, and a WebSocket that reconnects on a
   * backoff. Every one of those is a 401, and on a phone every one of them also reaches the host as
   * an HTTP error it has to decide about. That storm is what turned one lost cookie into a minute of
   * a dead terminal: the host tore down the very re-bootstrap that was in flight, over and over,
   * because the OLD page was still shouting at it. A session that is gone is gone until something
   * mints a new one, so the correct amount of further traffic is none.
   */
  let sessionLost = false;

  function cancelWakeProbe(): void {
    wakeProbeEpoch += 1;
    activeWakeProbe?.controller?.abort();
    activeWakeProbe = null;
  }

  function isCurrentWakeProbe(epoch: number): boolean {
    return !suspended && activeWakeProbe?.epoch === epoch;
  }

  function isRetryableWakeError(error: unknown): error is RemoteError {
    const issue = error as Partial<RemoteError>;
    if (!issue?.isRemoteTransport) return false;
    if (/origin has been unregistered from argo tunnel/i.test(issue.rawMessage || "")) return false;
    if (issue.kind === "network") return true;
    return Boolean(issue.statusCode && issue.statusCode >= 500 && issue.statusCode < 600 && issue.statusCode !== 530);
  }

  function emitWakeProbeFailure(error: RemoteError): void {
    emitConnectionState({
      connected: false,
      message: error.message,
      hint: error.hint,
      code: error.statusCode,
    });
  }

  function startWakeProbe(socketToCloseOnFailure?: RemoteSocket): void {
    if (activeWakeProbe || suspended || sessionLost) return;
    const epoch = ++wakeProbeEpoch;
    activeWakeProbe = { epoch, controller: null };
    void (async () => {
      let finalError: RemoteError | null = null;
      for (let attempt = 0; attempt < WAKE_PROBE_ATTEMPTS; attempt += 1) {
        if (!isCurrentWakeProbe(epoch)) return;
        const controller = new AbortController();
        activeWakeProbe.controller = controller;
        const timeout = window.setTimeout(() => controller.abort(), WAKE_PROBE_TIMEOUT_MS);
        try {
          const payload = await fetchJson("/api/state", undefined, {
            signal: controller.signal,
            emitConnectionState: false,
          });
          if (!isCurrentWakeProbe(epoch)) return;
          noteCoreRevision(payload);
          emitConnectionState({ connected: true, message: "" });
          safeDispatch(listeners.stateUpdated, payload as CoreState, "stateUpdated");
          return;
        } catch (error) {
          if (!isCurrentWakeProbe(epoch)) return;
          finalError = (error as Partial<RemoteError>)?.isRemoteTransport
            ? (error as RemoteError)
            : createRemoteIssue({
                kind: controller.signal.aborted ? "network" : "request-failed",
                rawMessage: (error as { message?: string })?.message || "",
                recoverable: controller.signal.aborted,
              });
          if (sessionLost || !isRetryableWakeError(finalError) || attempt === WAKE_PROBE_ATTEMPTS - 1) break;
          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, WAKE_PROBE_RETRY_DELAYS_MS[attempt] ?? 0);
          });
        } finally {
          window.clearTimeout(timeout);
          if (activeWakeProbe?.epoch === epoch && activeWakeProbe.controller === controller) {
            activeWakeProbe.controller = null;
          }
        }
      }
      if (!isCurrentWakeProbe(epoch) || !finalError || sessionLost) return;
      emitWakeProbeFailure(finalError);
      if (socketToCloseOnFailure && ws === socketToCloseOnFailure) {
        try {
          socketToCloseOnFailure.close();
        } catch {
          // Already gone.
        }
      }
    })()
      .catch((error) => {
        rlog("warn", "Wake probe failed unexpectedly", { error: (error as Error)?.message || String(error) });
      })
      .finally(() => {
        if (activeWakeProbe?.epoch === epoch) activeWakeProbe = null;
      });
  }

  // PRESENCE. The server's idle deadline moves only for typing, resizing and subscribing, so a phone
  // that is merely WATCHING a terminal looked idle and was logged out after the idle window (2026-10-05).
  // While the page is visible, not suspended and holding an open socket, the host app is in the
  // foreground and a person can see the screen: that is the activity. Sent only inside a native host
  // (a browser tab has no such deadline) and never while suspended, so a backgrounded phone still idles
  // out. The server's absolute deadline is untouched by it.
  const PRESENCE_INTERVAL_MS = 60_000;
  function sendForegroundPresence(current: RemoteSocket): void {
    if (!mobileHost || suspended || sessionLost || current !== ws || current.readyState !== SOCKET_OPEN) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    try {
      current.send(JSON.stringify({ type: "client:presence" }));
    } catch {
      // A socket that cannot send is closing; the reconnect path owns that.
    }
  }
  if (mobileHost && typeof window !== "undefined") {
    window.setInterval(() => {
      const current = ws;
      if (current) sendForegroundPresence(current);
    }, PRESENCE_INTERVAL_MS);
  }

  function suspendTransport(): void {
    if (suspended) return;
    suspended = true;
    cancelWakeProbe();
    if (webSocketConnectTimer) {
      window.clearTimeout(webSocketConnectTimer);
      webSocketConnectTimer = 0;
    }
    consecutiveConnectTimeouts = 0;
    if (reconnectTimer) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = 0;
    }
    const current = ws;
    ws = null;
    if (current) {
      try {
        // 1000: this is a deliberate, clean close. The server treats it as a viewer going away, which
        // is exactly what it is.
        current.close(1000, "suspended");
      } catch {
        // Already closing.
      }
    }
    emitConnectionState({ connected: false, reconnecting: false, message: SUSPENDED_MESSAGE });
  }

  function resumeTransport(): void {
    if (!suspended) return;
    suspended = false;
    // Forget what was last told to the host. The suspend posted `connected:false`, and a reconnect that
    // lands on the same payload (or a reply that raced the suspend with `connected:true`) would be
    // swallowed by the dedupe, so the host never saw the reconnect it is waiting for and declared the
    // resume stalled (2026-10-05).
    lastPostedConnectionState = "";
    // A resume follows either a background teardown or a fresh bootstrap; both are a new verdict on
    // whether this page has a session, so the latch must not survive one.
    sessionLost = false;
    reconnectAttempt = 0;
    consecutiveAuthCloses = 0;
    consecutiveConnectTimeouts = 0;
    // The fresh socket's URL carries `?rev=` (see `buildWsParams`), so the server sends ONE catch-up
    // core if state moved while we were away, and the re-sent `terminal:subscribe` produces the
    // desktop's own BOUNDED replay per session — not the whole history. That bound is what keeps a
    // reconnect from undoing the data saving the suspend achieved.
    connectWebSocket();
    // AND ONE BOUNDED PROBE, BECAUSE A SOCKET CANNOT REPORT ITS OWN REFUSAL. A resume happens after an
    // arbitrary time away, so the session it is reattaching to may be gone — the desktop's idle
    // deadline, the relay's viewer TTL, a desktop that restarted. A rejected WebSocket UPGRADE
    // reaches the page as a close event and nothing else: no status, no body, indistinguishable from
    // a flaky network, and therefore answered with a reconnect backoff that retries forever. The
    // host, which is the only party that can mint a new session, is never told, and the user holds a
    // phone that says "reconnecting" until they kill the screen.
    //
    // An HTTP request has a status. This one turns the same dead session into a 401, which
    // `fetchJson` already routes to `reportSessionLost` — so the ambiguous case becomes the handled
    // one. It re-syncs the state it fetches too, the way `probeAfterResume` does for a live socket,
    // which is not a side benefit: a page returning from the background needs it either way.
    //
    // IT CLAIMS THE PROBE WINDOW. A foreground fires `visibilitychange`, `pageshow` and `focus` within
    // milliseconds of the host's `resume()`, and `probeAfterResume` answers those with this same
    // recovery — so without claiming the throttle window here, every resume started the same recovery
    // twice. A healthy wake still makes one request; transient failures get the bounded retries in
    // `startWakeProbe`.
    lastProbeAt = Date.now();
    startWakeProbe();
  }

  /**
   * The session is over: stop talking, and tell the native host so it can mint a new one.
   *
   * The host is told through the `StridetermHost` JavaScript channel the WebView installs. It is
   * absent in a plain browser, which is the whole reason this is a best-effort `postMessage` behind a
   * type check rather than a required dependency: a browser tab has a person in front of it who can
   * re-open the link, and the banner the suspend emits is that person's signal.
   *
   * Suspending rather than merely flagging is the point — see `sessionLost`. It also means the host's
   * next `resume()` is what un-latches this, so a re-bootstrap that lands on the SAME document
   * recovers without a reload.
   */
  function reportSessionLost(reason: SessionLostReason = "unknown"): void {
    if (sessionLost) return;
    sessionLost = true;
    cancelActiveBrowse?.();
    suspendTransport();
    const host = readHost();
    let hosted = false;
    try {
      if (typeof host?.postMessage === "function") {
        // `reason` is an allowlisted token, never the server's own text: the phone must tell an idle
        // expiry (a new ticket fixes it, WebView storage stays) from a revocation (final, wipe) without
        // this page leaking anything else across the channel. An extra field only: older hosts ignore it.
        host.postMessage(JSON.stringify({ type: "session-lost", reason }));
        hosted = true;
      }
    } catch {
      // A host channel that refuses the message changes nothing about the transport, which is already
      // quiet — but it does change the banner: nobody heard, so nobody is reopening anything.
    }
    emitConnectionState({
      connected: false,
      reconnecting: false,
      message:
        reason === "temporarily-paused"
          ? nativeShell
            ? "Access to the other computer is temporarily paused."
            : "Remote UI access is temporarily paused on the desktop."
          : hosted
            ? SESSION_LOST_HOSTED_MESSAGE
            : SESSION_LOST_MESSAGE,
    });
  }

  if (!nativeShell && typeof window !== "undefined") {
    (window as unknown as Record<string, unknown>).__stridetermRemote = {
      requestTerminalReady: (request: RemoteTerminalReadyRequest) => {
        if (!isTerminalReadyRequest(request)) return;
        const prior = pendingTerminalReady.get(request.requestId);
        if (prior) {
          forgetTerminalReady(request.requestId);
          postTerminalReady({ ...prior, ready: false, viewKind: "empty-state", reason: "superseded" });
        }
        const refusal = terminalReadyRefusal(request);
        if (refusal) {
          if (refusal === "socket-connecting") terminalReadyAwaitingSocket = true;
          postTerminalReady({ ...request, ready: false, viewKind: "empty-state", reason: refusal });
          return;
        }
        if (pendingTerminalReady.size >= 8 && !pendingTerminalReady.has(request.requestId)) {
          const oldest = pendingTerminalReady.values().next().value as RemoteTerminalReadyRequest | undefined;
          if (oldest) {
            forgetTerminalReady(oldest.requestId);
            postTerminalReady({ ...oldest, ready: false, viewKind: "empty-state", reason: "superseded" });
          }
        }
        pendingTerminalReady.set(request.requestId, request);
        terminalReadyDispatchAttempts.set(request.requestId, 0);
        dispatchTerminalReadyRequest(request);
      },
      selectTarget: async (profileId: string, workspaceId: string | null, requestId: number, panelId?: string) => {
        const generation = ++targetSelectionGeneration;
        const previousSelection = activeTargetSelection;
        const controller = new AbortController();
        const selection = { requestId, controller };
        activeTargetSelection = selection;
        previousSelection?.controller.abort();
        const isCurrent = () => generation === targetSelectionGeneration && !controller.signal.aborted;
        let failurePhase: "profile-activation" | "workspace-activation" | "panel-selection" = "profile-activation";
        try {
          let payload: unknown;
          const workspaceAlreadyLoaded = Boolean(
            panelId &&
            workspaceId &&
            selectedProfileId === profileId &&
            selectedWorkspaceId === workspaceId &&
            selectedWorkspaceSnapshotId === workspaceId &&
            selectedRemoteTarget?.profileId === profileId &&
            selectedRemoteTarget.workspaceId === workspaceId,
          );
          const combinedTargetActivation = Boolean(workspaceId && profileId !== selectedProfileId);
          if (!workspaceAlreadyLoaded && combinedTargetActivation) {
            if (!isCurrent()) return;
            failurePhase = "profile-activation";
            payload = await fetchJson(
              "/api/remote-client/target/activate",
              { profileId, workspaceId },
              { signal: controller.signal },
            );
            if (!isCurrent()) return;
          } else if (!workspaceAlreadyLoaded && (!workspaceId || profileId !== selectedProfileId)) {
            if (!isCurrent()) return;
            failurePhase = "profile-activation";
            payload = await fetchJson(
              "/api/remote-client/profile/activate",
              { profileId },
              { signal: controller.signal },
            );
            if (!isCurrent()) return;
          }
          if (!workspaceAlreadyLoaded && workspaceId && !combinedTargetActivation) {
            if (!isCurrent()) return;
            failurePhase = "workspace-activation";
            payload = await fetchJson(
              "/api/remote-client/workspace/activate",
              { workspaceId },
              { signal: controller.signal },
            );
            if (!isCurrent()) return;
          }
          if (payload !== undefined) noteCoreRevision(payload);
          if (!isCurrent()) return;
          if (panelId) {
            failurePhase = "panel-selection";
            if (!workspaceId) throw new Error("A panel selection requires a workspace");
            await new Promise<void>((resolve, reject) => {
              let settled = false;
              const detail: RemotePanelSelectionDetail = {
                profileId,
                workspaceId,
                panelId,
                handled: false,
                signal: controller.signal,
                resolve: (state) => {
                  if (!isCurrent()) {
                    finish(() => reject(new Error("Panel selection was superseded")));
                    return;
                  }
                  finish(() => {
                    if (state !== undefined) noteCoreRevision(state);
                    resolve();
                  });
                },
                reject: (reason) => finish(() => reject(reason)),
              };
              let readyTimeout = 0;
              const onReady = () => requestSelection();
              const finish = (complete: () => void) => {
                if (settled) return;
                settled = true;
                window.clearTimeout(readyTimeout);
                window.removeEventListener(REMOTE_PANEL_SELECTION_READY_EVENT, onReady);
                controller.signal.removeEventListener("abort", onAbort);
                complete();
              };
              const onAbort = () => finish(() => reject(new Error("Panel selection was superseded")));
              const failIfStillUnhandled = () => {
                if (!detail.handled) finish(() => reject(new Error("Renderer panel selection is not ready")));
              };
              const requestSelection = () => {
                if (settled) return;
                if (!isCurrent()) {
                  onAbort();
                  return;
                }
                if (payload !== undefined) safeDispatch(listeners.stateUpdated, payload as CoreState, "stateUpdated");
                window.dispatchEvent(
                  new CustomEvent<RemotePanelSelectionDetail>(REMOTE_PANEL_SELECTION_EVENT, { detail }),
                );
                if (detail.handled) {
                  window.clearTimeout(readyTimeout);
                  return;
                }
                window.addEventListener(REMOTE_PANEL_SELECTION_READY_EVENT, onReady, { once: true });
              };
              controller.signal.addEventListener("abort", onAbort, { once: true });
              readyTimeout = window.setTimeout(failIfStillUnhandled, REMOTE_PANEL_SELECTION_READY_TIMEOUT_MS);
              requestSelection();
            });
          } else {
            if (!isCurrent()) return;
            if (payload !== undefined) safeDispatch(listeners.stateUpdated, payload as CoreState, "stateUpdated");
          }
          if (!isCurrent()) return;
          postHost({
            type: "selection-result",
            requestId,
            ok: true,
            ...(panelId ? { profileId, workspaceId, panelId } : {}),
          });
        } catch {
          if (isCurrent()) postHost({ type: "selection-result", requestId, ok: false, failurePhase });
        } finally {
          if (activeTargetSelection === selection) activeTargetSelection = null;
        }
      },
      cancelTargetSelection: (requestId: number) => {
        const selection = activeTargetSelection;
        if (!selection || selection.requestId !== requestId) return false;
        targetSelectionGeneration += 1;
        activeTargetSelection = null;
        selection.controller.abort();
        return true;
      },
      setHostVisible: (visible: unknown) => {
        if (!mobileHost || typeof mobileHost.postMessage !== "function" || typeof visible !== "boolean") return false;
        const detail: { visible: boolean; handled: boolean } = { visible, handled: false };
        window.dispatchEvent(new CustomEvent("strideterm:host-visibility", { detail }));
        return detail.handled;
      },
      suspend: suspendTransport,
      resume: resumeTransport,
      /** Whether the transport is currently asleep. Read by the host to decide resume vs. re-bootstrap. */
      isSuspended: () => suspended,
      /**
       * Whether this page has already been told its session is gone.
       *
       * READ IT BEFORE `resume()`, NOT AFTER. Together with `isSuspended()` this is how the host
       * picks between the two ways of waking a backgrounded page: a page that is merely suspended
       * takes a `resume()`, a page whose session is gone needs a fresh ticket and a re-bootstrap,
       * because there is nothing on the server left for a resume to reattach to. `resume()` clears
       * this flag by design (it is a new verdict on a new session), so asking afterwards always
       * answers `false` and would send every lost session down the resume path.
       */
      isSessionLost: () => sessionLost,
    };
    // `onPageFinished` can precede this assignment (the one-time mobile bootstrap exchanges its
    // ticket before mounting). Tell the native host when this document's callable bridge actually
    // exists; it scopes the signal to its current navigation before selecting.
    postHost({ type: "bridge-ready", terminalReadyProtocol: 1 });
  }

  // --------------------------------------------------------------------
  // Resume-from-background handling.
  //
  // Mobile Safari and Chrome aggressively suspend JS in backgrounded tabs.
  // While suspended:
  //  - WebSocket pings/pongs don't process. The server's heartbeat fires
  //    at MAX_MISSED_PONGS and terminates the socket; the close event
  //    queues but the renderer is frozen and can't run scheduleReconnect.
  //  - The kernel may drop the underlying TCP connection silently — when
  //    the tab thaws, ws.readyState is still OPEN but no traffic flows.
  //
  // Without active recovery the UI appears frozen on return: no terminal
  // output arrives, the cached payload is stale, sends queue forever.
  //
  // We listen to both visibilitychange→visible and pageshow (the latter
  // fires after bfcache restore where the page literally was suspended).
  // The probe is: if the socket isn't OPEN, trigger a reconnect; if it
  // is OPEN, do a /api/state round-trip to verify the connection is
  // genuinely alive AND to flush whatever state we missed while away.
  // If the probe fails, close the socket so the existing close→reconnect
  // path kicks in.
  // --------------------------------------------------------------------
  // visibilitychange, pageshow, and focus can all fire within ~50 ms of
  // each other when a backgrounded tab regains focus. Without throttling
  // that's 3 simultaneous /api/state requests on every tab-switch —
  // wasteful on mobile data and creates a small thundering-herd on the
  // notify server. 2 s window dedupes them without delaying a genuine
  // resume probe perceptibly.
  const PROBE_THROTTLE_MS = 2_000;
  // A transport that was just created is not resuming anything: its socket and its bootstrap
  // `/api/state` are both brand new. Claiming the window at construction keeps a `focus` that the
  // page load itself fires from sending a second `/api/state` right behind the bootstrap one.
  let lastProbeAt = Date.now();
  function probeAfterResume(): void {
    if (typeof document === "undefined") return;
    if (document.visibilityState !== "visible") return;
    // A suspended transport stays suspended until the HOST resumes it. A WebView can become
    // "visible" for reasons that have nothing to do with the app being in the foreground, and a probe
    // that reconnected on one of those would defeat the suspend.
    if (suspended) return;
    const now = Date.now();
    if (now - lastProbeAt < PROBE_THROTTLE_MS) return;
    lastProbeAt = now;
    const current = ws;
    if (!current) {
      // No socket at all — shouldn't happen post-construction, but be safe.
      connectWebSocket();
      return;
    }
    if (current.readyState === SOCKET_CLOSED || current.readyState === SOCKET_CLOSING) {
      // Browser delivered the close event but the reconnect timer may
      // have been suspended along with the renderer. Kick one off if
      // there isn't already a pending reconnect.
      if (!reconnectTimer) {
        const error = createRemoteIssue({ kind: "ws-closed", rawMessage: "Resumed from suspended tab" });
        scheduleReconnect(error);
      }
      return;
    }
    if (current.readyState !== SOCKET_OPEN) {
      // CONNECTING — the existing open/close handlers will resolve it.
      return;
    }
    // Technically OPEN but might be a zombie. Verify via /api/state and
    // re-sync the payload. Close the socket only after bounded recovery fails.
    startWakeProbe(current);
  }

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", probeAfterResume);
  }
  if (typeof window !== "undefined") {
    // pageshow fires on bfcache restore — visibilitychange may NOT fire in
    // that path on some browsers, so we listen to both. Only a RESTORE
    // (`persisted`): every ordinary page load also fires pageshow, right after
    // the load event, and probing then sent every mobile page load a second
    // /api/state ~200 ms after the bootstrap one.
    window.addEventListener("pageshow", (event) => {
      if ((event as PageTransitionEvent).persisted) probeAfterResume();
    });
    // focus event covers desktop alt-tab back to a stale tab.
    window.addEventListener("focus", probeAfterResume);
  }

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

  /**
   * A successful HTTP reply proves the server answered, not that this page is connected: once the
   * transport is suspended there is no socket, and a reply that lands after the suspend made the host
   * believe the page was connected while backgrounded — which then produced false "resume stalled"
   * re-bootstraps on the phone (2026-10-05).
   */
  function emitFetchConnected(): void {
    if (suspended) return;
    emitConnectionState({ connected: true, message: "" });
  }

  /**
   * The server answered, and refused or failed THIS request. That says nothing about the connection:
   * the socket is still up and still streaming. Reporting it as `connected:false` (as every non-OK
   * reply once was) told the native host the transport had dropped, cleared the terminal's readiness
   * proof — which the server never re-sends on a socket that stays subscribed — and so turned one
   * refused route into a phone stuck on "connecting". The banner still shows it: same message, same
   * hint, through a channel that does not claim a disconnect.
   */
  function reportRequestIssue(error: RemoteError): void {
    safeDispatch(
      listeners.requestIssue,
      { message: error.message, hint: error.hint, code: error.statusCode },
      "requestIssue",
    );
  }

  async function fetchJson(
    pathname: string,
    payload?: unknown,
    options: {
      signal?: AbortSignal;
      emitConnectionState?: boolean;
      capabilities?: string[];
      backgroundDetail?: boolean;
    } = {},
  ): Promise<unknown> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    headers["X-Strideterm-Client-Id"] = remoteClientId;
    headers["X-Strideterm-State-Protocol"] = String(STATE_PROTOCOL);
    headers["X-Strideterm-Capabilities"] = [...STATE_CAPABILITIES, ...(options.capabilities || [])].join(",");
    // GET revalidation: offer the ETag we last saw for this path so the server
    // can answer 304 (see json()/ETag in remote-server.ts). Never for POSTs.
    const isGet = !payload;
    const cachedEntry = isGet ? etagCache.get(pathname) : undefined;
    if (cachedEntry) headers["If-None-Match"] = cachedEntry.etag;

    let response: RemoteResponse;
    try {
      response = await io.request(pathname, {
        method: payload ? "POST" : "GET",
        headers,
        body: payload ? JSON.stringify(payload) : undefined,
        signal: options.signal,
      });
    } catch (cause) {
      const error = createRemoteIssue({
        kind: "network",
        rawMessage: (cause as { message?: string })?.message || "",
      });
      if (options.emitConnectionState !== false && !options.signal?.aborted) {
        emitConnectionState({ connected: false, message: error.message, hint: error.hint, code: 0 });
      }
      throw error;
    }

    if (options.signal?.aborted) {
      throw createRemoteIssue({ kind: "cancelled", recoverable: false });
    }

    // A relay with an expired viewer cookie historically answered API requests with a redirect to
    // its HTML bootstrap page. Fetch follows that redirect, so the renderer sees 200 rather than
    // the original 302. Treat only the relay's same-origin bootstrap destination as the equivalent
    // of a 401; unrelated redirects and HTML responses remain ordinary malformed API responses.
    if (response.relayBootstrapRedirect) {
      const error = createRemoteIssue({ kind: "http", statusCode: 401 });
      reportSessionLost("unauthorized");
      throw error;
    }

    // 304 Not Modified — the resource is unchanged; reuse the cached body.
    if (response.status === 304 && cachedEntry) {
      if (options.emitConnectionState !== false) emitFetchConnected();
      return cachedEntry.body;
    }

    if (!response.ok) {
      const rawMessage = await response.text();
      if (options.signal?.aborted) {
        throw createRemoteIssue({ kind: "cancelled", recoverable: false });
      }
      if (rawMessage.includes('"jiraError"')) {
        try {
          const parsed = JSON.parse(rawMessage) as {
            error?: unknown;
            jiraError?: { code?: unknown; retryAfterMs?: unknown };
          };
          if (parsed.jiraError && typeof parsed.jiraError.code === "string") {
            const jiraError = Object.assign(
              new Error(typeof parsed.error === "string" ? parsed.error : "Jira request failed."),
              {
                code: parsed.jiraError.code,
                jiraError: {
                  code: parsed.jiraError.code,
                  ...(typeof parsed.jiraError.retryAfterMs === "number"
                    ? { retryAfterMs: parsed.jiraError.retryAfterMs }
                    : {}),
                },
              },
            );
            throw jiraError;
          }
        } catch (error) {
          if (error instanceof Error && "jiraError" in error) throw error;
        }
      }
      if (rawMessage.includes('"sshFileError"')) {
        try {
          const parsed = JSON.parse(rawMessage) as {
            error?: unknown;
            sshFileError?: { code?: unknown; conflicts?: unknown };
          };
          if (parsed.sshFileError && typeof parsed.sshFileError.code === "string") {
            const code = parsed.sshFileError.code;
            const conflicts = Array.isArray(parsed.sshFileError.conflicts)
              ? parsed.sshFileError.conflicts.filter((item): item is string => typeof item === "string")
              : undefined;
            throw Object.assign(
              new Error(typeof parsed.error === "string" ? parsed.error : "SSH file request failed."),
              {
                code,
                sshFileError: { code, ...(conflicts?.length ? { conflicts } : {}) },
              },
            );
          }
        } catch (error) {
          if (error instanceof Error && "sshFileError" in error) throw error;
        }
      }
      const error = createRemoteIssue({
        kind: "http",
        statusCode: response.status,
        rawMessage,
      });
      // The first snapshot may still be building when the renderer declares interest.
      // Keep the rejection for the detail store's bounded retry, without an alert on
      // desktop or a refusal toast on mobile. Older servers use the same error text.
      if (options.backgroundDetail && response.status === 404 && error.rawMessage === "Resource not available yet") {
        throw error;
      }
      // 401 is the session ending, not a request failing. Everything else falls through to the
      // ordinary banner-and-throw below.
      if (response.status === 401) {
        reportSessionLost("unauthorized");
        throw error;
      }
      if (response.status === 423 && /temporarily paused/i.test(rawMessage)) {
        const pausedError = createRemoteIssue({
          kind: "http",
          statusCode: response.status,
          rawMessage,
          recoverable: false,
        });
        reportSessionLost("temporarily-paused");
        throw pausedError;
      }
      if (options.emitConnectionState !== false) {
        // Only a gateway answering for an unreachable desktop is a lost connection; any other status
        // is the desktop itself answering this one request (see `reportRequestIssue`).
        if (UNREACHABLE_STATUSES.has(response.status)) {
          emitConnectionState({
            connected: false,
            message: error.message,
            hint: error.hint,
            code: response.status,
          });
        } else {
          reportRequestIssue(error);
        }
      }
      throw error;
    }

    let body: unknown;
    try {
      body = (await response.json()) as unknown;
    } catch {
      if (options.signal?.aborted) {
        throw createRemoteIssue({ kind: "cancelled", recoverable: false });
      }
      const error = createRemoteIssue({
        kind: "invalid-response",
        rawMessage: "The remote server returned an invalid JSON response.",
      });
      // Not the desktop's API answering: in practice a proxy or captive-portal page stood in for it,
      // so this request did not reach the desktop at all.
      if (options.emitConnectionState !== false) {
        emitConnectionState({ connected: false, message: error.message, hint: error.hint, code: response.status });
      }
      throw error;
    }
    if (options.signal?.aborted) {
      throw createRemoteIssue({ kind: "cancelled", recoverable: false });
    }
    if (options.emitConnectionState !== false) emitFetchConnected();
    // Remember the ETag so the next GET of this path can revalidate. Optional
    // chaining guards environments/mocks whose Response omits `headers`.
    const etag = isGet ? (response.headers?.get?.("ETag") ?? null) : null;
    if (etag) etagCache.set(pathname, { etag, body });
    return body;
  }

  async function browseDirectory(initialPath = ""): Promise<string | null> {
    if (!mobileHost || typeof mobileHost.postMessage !== "function" || !selectedProfileId) return null;
    const requestId =
      typeof crypto?.randomUUID === "function"
        ? crypto.randomUUID()
        : `workspace-browse-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const profileId = selectedProfileId;
    const workspaceId = selectedWorkspaceId;
    return new Promise<string | null>((resolve) => {
      let settled = false;
      let timeout = 0;
      const cancel = () => finish(null, false);
      const cleanup = () => {
        window.removeEventListener("strideterm:workspace-browse-result", onResult);
        window.removeEventListener("strideterm:workspace-browse-cancel", onCancel);
        window.clearTimeout(timeout);
        if (cancelActiveBrowse === cancel) cancelActiveBrowse = null;
      };
      const finish = (value: string | null, ok: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        postHost({ type: "workspace-browse-ack", requestId, ok });
        resolve(value);
      };
      const onResult = (event: Event) => {
        const detail = (event as CustomEvent<unknown>).detail;
        if (!detail || typeof detail !== "object") return;
        const candidate = detail as Record<string, unknown>;
        if (
          candidate.requestId !== requestId ||
          candidate.profileId !== profileId ||
          (candidate.workspaceId ?? null) !== workspaceId ||
          selectedProfileId !== profileId ||
          selectedWorkspaceId !== workspaceId ||
          typeof candidate.path !== "string" ||
          !candidate.path.trim() ||
          candidate.path.length > 4096 ||
          candidate.path.includes("\0")
        ) {
          return;
        }
        finish(candidate.path, true);
      };
      const onCancel = (event: Event) => {
        const detail = (event as CustomEvent<unknown>).detail;
        if (!detail || typeof detail !== "object" || (detail as Record<string, unknown>).requestId !== requestId)
          return;
        finish(null, false);
      };
      timeout = window.setTimeout(() => finish(null, false), 10 * 60_000);
      cancelActiveBrowse = cancel;
      window.addEventListener("strideterm:workspace-browse-result", onResult);
      window.addEventListener("strideterm:workspace-browse-cancel", onCancel);
      postHost({
        type: "workspace-browse",
        requestId,
        profileId,
        workspaceId,
        initialPath: String(initialPath || ""),
      });
    });
  }

  function send(message: WsMessage): void {
    const current = ws;
    if (current?.readyState === SOCKET_OPEN) {
      current.send(JSON.stringify(message));
      return;
    }
    pendingWsMessages.push(message);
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
      if (suspended) return;
      const current = ws;
      if (!current) {
        connectWebSocket();
      } else if (current.readyState !== SOCKET_OPEN && current.readyState !== SOCKET_CONNECTING) {
        // CLOSED/CLOSING: schedule a reconnect if one isn't already queued.
        if (!reconnectTimer) {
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
      const socket = ws;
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
    gitWorktreePlan: (payload) =>
      fetchJson("/api/git/worktree-plan", payload) as Promise<
        import("../electron/shared/worktree-integration.js").WorktreePlan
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
    sshKnownHostsImport: (payload) => fetchJson("/api/ssh/known-hosts/import", payload),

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
        hasSubscribedTerminals &&
        sessionIds.length === lastTerminalSubscription.length &&
        sessionIds.every((id, i) => id === lastTerminalSubscription[i])
      ) {
        return;
      }
      lastTerminalSubscription = [...sessionIds];
      hasSubscribedTerminals = true;
      const current = ws;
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
      const current = ws;
      if (!sessionId || !hasSubscribedTerminals || !lastTerminalSubscription.includes(sessionId)) return false;
      if (current?.readyState !== SOCKET_OPEN) return false;
      sendTerminalSubscribe(current, [sessionId]);
      return true;
    },
    provideTerminalHave: (provider: (sessionId: string) => TerminalReplayClaim | null) => {
      terminalHaveProvider = provider;
    },
    noteTerminalReplayParsed,
    onRequestIssue: (handler: Handler<RemoteRequestIssue>) => listeners.requestIssue.add(handler),
    subscribeResources: (resources: string[]) => {
      // Idempotence at the source (panes recompute their interest set on every
      // mount/unmount/grid change): an unchanged set is not re-sent. Reconnects
      // re-send via the open handler.
      if (
        hasDeclaredInterest &&
        resources.length === lastResourceInterest.length &&
        resources.every((id, i) => id === lastResourceInterest[i])
      ) {
        return;
      }
      lastResourceInterest = [...resources];
      hasDeclaredInterest = true;
      const current = ws;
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

export function createPeerTransport(bridge: PeerBridge): Transport {
  return createRemoteTransport(createPeerRemoteIo(bridge), { nativeShell: true });
}

/** What a window attached to another desktop gets from the preload; the main process picks the host from the window. */
type PeerPreload = Pick<
  StridetermAPI,
  "peerHttp" | "peerWsOpen" | "peerWsSend" | "peerWsClose" | "onPeerWsState" | "onPeerWsMessage"
>;

export function createPeerBridge(backend: { clientId: string }, preload: PeerPreload): PeerBridge {
  return {
    clientId: backend.clientId,
    http: (request) => preload.peerHttp(request),
    wsOpen: (query) => preload.peerWsOpen(query),
    wsSend: (data) => preload.peerWsSend(data),
    wsClose: (code, reason) => preload.peerWsClose(code, reason),
    onWsState: (handler) => preload.onPeerWsState(handler),
    onWsMessage: (handler) => preload.onPeerWsMessage(handler),
  };
}

export function createTransport(backend: WindowBackend = { kind: "local" }): Transport {
  if (backend.kind === "peer") {
    if (!window.strideterm) throw new Error("This window cannot reach another computer without the desktop app.");
    return createPeerTransport(createPeerBridge(backend, window.strideterm));
  }

  if (window.strideterm) {
    return bindElectronTransport();
  }

  return createRemoteTransport();
}
