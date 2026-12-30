import type { RemoteSocket } from "./transport-remote-io.js";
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
import type { InstallationNote, SaveInstallationNote, UndoInstallationNote } from "../electron/shared/sidebar-notes.js";
import type { AttentionState, RemoteStateV2 } from "../electron/shared/types/state.js";
import { mobileSessionInfo, type MobileSessionInfo } from "../electron/shared/panel-presentation.js";
import type { WorkspaceState } from "../electron/shared/types/state.js";
import { joinTabTitle } from "../electron/shared/agent-topic.js";
import type { SshFileTransferFinished, SshFileTransferProgress } from "../electron/shared/ssh-file-events.js";
import type { ReviewGitOperationEvent } from "../electron/shared/review-git-events.js";
import type { AzureClosedPrCleanupFinished } from "../electron/shared/azure-closed-pr-cleanup-events.js";
import type { ClosedPrCleanupFinished } from "../electron/shared/closed-pr-cleanup-events.js";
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
import type { PeerHostNoteChanged } from "../electron/shared/peer-host-note-events.js";
import type {
  PeerAttachmentCopyFinished,
  PeerAttachmentCopyProgress,
  PeerAttachmentCopyStarted,
} from "../electron/shared/peer-attachment-copy-events.js";
import type {
  PeerApproveResult,
  PeerAttachmentCopyRequest,
  PeerAttachmentList,
  PeerDirectoryListing,
  PeerHostState,
  PeerHostingSettings,
} from "../electron/shared/peers.js";
import type { OperationFinished } from "../electron/shared/operation-events.js";
import type {
  JiraWriteConfirmationDto,
  JiraWriteExecutePayload,
  JiraAttachmentUploadResultDto,
  JiraWriteInvokeResultDto,
  JiraWritePreviewPayload,
  ProfilePayload,
} from "../electron/backend/ipc-schemas.js";
import type {
  SshAuthRequest,
  SshAuthPromptCancel,
  SshConnectionState,
  SshConnectionTestState,
  SshKeyTransferState,
} from "../electron/shared/types/ssh.js";
import type { SshRuntimeCapabilities } from "../electron/shared/ssh-connection.js";
import type { ApprovalRecorded } from "../electron/shared/approval-events.js";
import type { MobileSessionStarted } from "../electron/shared/mobile-session-events.js";
import type { RemoteAuthFailures } from "../electron/shared/remote-access.js";
import type { NotificationTargetRemoved } from "../electron/shared/notification-lifecycle.js";
import type { JiraSmartFilterId } from "../electron/shared/jira-smart-filters.js";
import type {
  AttachmentDeleteRequest,
  AttachmentDeleteResult,
  AttachmentWorkspaceRequest,
  AttachmentRecord,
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
import type { FileReadChunkRequest, FileReadChunkResult } from "../electron/shared/file-download.js";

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

export type Handler<T> = (payload: T) => void;

export interface ConnectionStatePayload {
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

export interface RemoteTerminalReadyRequest {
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

export function terminalReadyReason(value: unknown): TerminalReadyReason | undefined {
  return typeof value === "string" && TERMINAL_READY_REASONS.has(value) ? (value as TerminalReadyReason) : undefined;
}

export interface RemoteTerminalReadyResult extends RemoteTerminalReadyRequest {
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
export const UNREACHABLE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504, 530]);

// Keep the renderer-side bounded wait aligned with the native 25-second
// readiness deadline, leaving a small margin for the explicit false reply.
export const TERMINAL_READY_MAX_DISPATCH_ATTEMPTS = 83;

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
  sessionInfo?: MobileSessionInfo;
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
        WorkspaceState | undefined)
    : undefined;
  const sessionId = typeof selection?.activeSessionId === "string" ? selection.activeSessionId : "";
  const candidatePanelId =
    workspaceId && sessionId.startsWith(`${workspaceId}:`) ? sessionId.slice(workspaceId.length + 1) : "";
  const activePanel = candidatePanelId
    ? activeWorkspace?.panels?.find((panel) => panel.id === candidatePanelId)
    : undefined;
  const workspaceName =
    typeof activeWorkspace?.name === "string" && activeWorkspace.name.trim() ? activeWorkspace.name.trim() : undefined;
  const signal = (state as { attention?: AttentionState }).attention?.sessions?.[sessionId];
  const tabTitle = signal?.tabTitle;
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
    ...(activeWorkspace && activePanel ? { sessionInfo: mobileSessionInfo(activeWorkspace, activePanel, signal) } : {}),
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

export const REMOTE_PANEL_SELECTION_EVENT = "strideterm:remote-select-panel";

export const REMOTE_PANEL_SELECTION_READY_EVENT = "strideterm:remote-panel-selection-ready";

export const REMOTE_PANEL_SELECTION_READY_TIMEOUT_MS = 5_000;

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

export interface EventHub {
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
  /** Android Back may dismiss a dashboard that covers the current workspace. */
  reportDashboardOpen?: (_open: boolean) => void;
  setDashboardBackHandler?: (_handler: (() => void) | null) => void;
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

export interface RemoteIssueOptions {
  kind?: string;
  statusCode?: number;
  rawMessage?: string;
  recoverable?: boolean;
}

export interface RemoteError extends Error {
  isRemoteTransport: boolean;
  statusCode: number;
  kind: string;
  recoverable: boolean;
  rawMessage: string;
  /** What to do about it, when there is something to do. Empty when there is not. */
  hint: string;
}

export interface WsMessage {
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

/** The mutable state of `createRemoteTransport` that its extracted modules read and write. */
export interface RemoteTransportShared {
  readonly ws: RemoteSocket | null;
  readonly suspended: boolean;
  readonly reconnectTimer: number;
  readonly selectedProfileId: string | null;
  readonly selectedWorkspaceId: string | null;
  lastTerminalSubscription: string[];
  hasSubscribedTerminals: boolean;
  terminalHaveProvider: ((sessionId: string) => TerminalReplayClaim | null) | null;
  lastResourceInterest: string[];
  hasDeclaredInterest: boolean;
  cancelActiveBrowse: (() => void) | null;
}

export type SessionLostReason =
  "expired" | "revoked" | "superseded" | "unauthorized" | "temporarily-paused" | "unknown";
