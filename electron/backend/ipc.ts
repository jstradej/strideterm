import { cancelFileSearch } from "./file-search.js";
import { giteaConnectionSchema, giteaRequestSchema } from "../shared/gitea-requests.js";
import { gitHubReviewHistorySchema } from "../shared/github-review-history.js";
import { gitLabReviewHistorySchema } from "../shared/gitlab-review-history.js";
import {
  gitHubActionsCatalogSchema,
  gitHubActionsJobLogSchema,
  gitHubActionsCommandSchema,
} from "../shared/github-actions-catalog.js";
import { AUTOMATION_RUN_FINISHED_CHANNEL } from "../shared/automation-events-channel.js";
import {
  automationCreateSchema,
  automationUpdateSchema,
  automationSetEnabledSchema,
  automationRunNowSchema,
  automationRunRefSchema,
  automationRunsSchema,
  automationDeleteRunsSchema,
  automationSetPausedSchema,
} from "../shared/automation-api.js";
/// <reference types="node" />
import { ipcMain, dialog, BrowserWindow, shell, clipboard, ClipboardItem, Notification, app } from "electron";
import path, { join } from "node:path";
import { homedir } from "node:os";
import { realpath, stat, lstat, mkdir, writeFile, readFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { open as openFileHandle } from "node:fs/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import type { createRuntime } from "./runtime.js";
import {
  startPullRequestReviewSchema,
  TRUST_REVIEW_FOLDER_CHANNEL,
  trustReviewFolderSchema,
} from "../shared/pull-request-review.js";
import {
  saveInstallationNoteSchema,
  saveSidebarNoteSchema,
  sidebarNotesScopeSchema,
  undoInstallationNoteSchema,
  undoSidebarNoteSchema,
  deleteSidebarNoteSchema,
  setSidebarNoteColorSchema,
} from "../shared/sidebar-notes.js";
import { START_PIPELINE_AGENT_CHANNEL, startPipelineAgentSchema } from "../shared/pipeline-agent.js";
import {
  AGENT_HANDOFF_OPTIONS_CHANNEL,
  agentHandoffOptionsSchema,
  START_AGENT_HANDOFF_CHANNEL,
  startAgentHandoffSchema,
} from "../shared/agent-handoff.js";
import { discoverUsageProfiles } from "./agent-usage/discover-profiles.js";
import { START_JIRA_DEVELOPMENT_CHANNEL, startJiraDevelopmentSchema } from "../shared/jira-development.js";
import { withOperationPromise } from "./effect/runtime.js";
import { fileUploadSchema } from "../shared/file-upload.js";
import { fileReadChunkSchema } from "../shared/file-download.js";
import { CommanderAccess, commanderScope, coversFolder } from "./commander-access.js";
import * as fm from "./file-manager.js";
import * as attachments from "./attachments.js";
import * as attachmentTransfer from "./attachment-transfer.js";
import { localAttachmentRoot } from "./attachment-root.js";
import { listRecentAttachments } from "./recent-attachments.js";
import type { AppState } from "../shared/types/state.js";
import {
  attachmentReadSchema,
  attachmentTransferSchema,
  attachmentUploadBeginSchema,
  attachmentUploadChunkSchema,
} from "../shared/attachment-upload.js";
import { parseRemoteViewerId } from "./viewer-id.js";
import { parseCommandTemplate, substituteCommandArg } from "./command-template.js";
import { resolveTerminalOpenAction } from "./terminal-open-action.js";
import type { TerminalOpenAction } from "./terminal-open-action.js";
import { isRiskyExecutable } from "./executable-paths.js";
import { getLogger } from "./logger.js";
import {
  validateIpc,
  workspaceSchema,
  startReviewAgentPreparationSchema,
  reviewAgentPreparationStopSchema,
  workspaceUIStateSchema,
  projectSchema,
  settingsSchema,
  agentUsageSettingsPatchSchema,
  usageHistoryQuerySchema,
  remoteSessionRevokeSchema,
  azureConnectionSchema,
  jiraConnectionIdSchema,
  jiraIssuePopoutSchema,
  jiraConnectionMetadataSchema,
  jiraRepoBindingPreferenceQuerySchema,
  jiraSavedFilterLookupSchema,
  jiraTaskContextPrepareSchema,
  jiraWorkspaceIssueLinkSchema,
  jiraCommentDraftSaveSchema,
  jiraCommentDraftDeleteSchema,
  jiraConnectionSaveSchema,
  jiraConnectionTestSchema,
  jiraSearchSchema,
  jiraBoardSearchSchema,
  jiraIssueLookupSchema,
  jiraAttachmentLookupSchema,
  jiraAttachmentUploadSchema,
  jiraBoardViewSchema,
  jiraBoardQuickFiltersSchema,
  jiraUserSearchSchema,
  jiraWritePreviewSchema,
  jiraWriteExecuteSchema,
  jiraTransitionLookupSchema,
  jiraOwnIdentitySchema,
  jiraCommentAttributionSchema,
  jiraAgentAttachmentLimitsSchema,
  registryIdSchema,
  registrySaveSchema,
  registryTestSchema,
  credentialRemoveSchema,
  sandboxDecisionSchema,
  sandboxDestinationRuleSchema,
  sandboxDestinationsRequestSchema,
  sandboxInstallRequestSchema,
  sandboxStatusRequestSchema,
  jiraOwnIssuesQuerySchema,
  jiraMyIssuesRequestSchema,
  jiraRecentListSchema,
  jiraWorkspaceViewsGetSchema,
  jiraWorkspaceProjectScopeGetSchema,
  jiraWorkspaceProjectScopeSetSchema,
  jiraWorkspaceViewSaveSchema,
  jiraWorkspaceViewTargetSchema,
  jiraWorkspaceViewRefreshSchema,
  jiraWorkspaceViewRenameSchema,
  jiraWorkspaceViewReorderSchema,
  jiraRememberSearchSchema,
  jiraRememberIssueViewedSchema,
  jiraWriteHistorySchema,
  jiraWriteReconcileSchema,
  jiraQuerySaveSchema,
  jiraQueryDeleteSchema,
  jiraCommentsLookupSchema,
  azureClosedPrCleanupSchema,
  azureCommentSchema,
  azureVoteSchema,
  azureThreadStatusSchema,
  openPrSchema,
  reviewBridgeDraftSchema,
  reviewBridgeDraftCommentSchema,
  reviewBridgeQueueSchema,
  reviewBridgeDeleteDraftSchema,
  reviewBridgeDeleteCommentSchema,
  reviewBridgeReplyWithChangesSchema,
  reviewBridgeSyncSchema,
  gitHubInlineReviewSyncSchema,
  reviewGitStartSchema,
  prepareReviewPrActionSchema,
  reviewPrActionConfirmSchema,
  browsePathsSchema,
  agentPromptSaveSchema,
  agentPromptDeleteSchema,
  commanderSftpCopySchema,
  fileSearchSchema,
  fileContentSearchSchema,
  fileListSchema,
  attachmentWorkspaceSchema,
  attachmentWorkspaceDeleteSchema,
  fileReadSchema,
  filePreviewSchema,
  fileWriteSchema,
  fileCreateSchema,
  fileRenameSchema,
  fileDeleteSchema,
  fileGitIgnoreSchema,
  fileMoveSchema,
  fileGitStatusSchema,
  fileGitRefsSchema,
  fileGitDiffSchema,
  fileCommitFilesSchema,
  fileCommitDiffSchema,
  gitPayloadSchema,
  gitWorktreeCleanupPlanSchema,
  gitWorktreeCleanupSchema,
  gitWorktreePlanSchema,
  gitWorktreeIntegrateSchema,
  gitTaskResultSchema,
  gitRefreshSchema,
  gitInterestSchema,
  azurePipelinePayloadSchema,
  gitDiffPreviewSchema,
  gitLogPageSchema,
  gitCommitSchema,
  gitStageFileSchema,
  gitStageHunkSchema,
  gitCommitStagedSchema,
  gitTagSchema,
  gitCherryPickSchema,
  gitSquashSchema,
  gitStashListSchema,
  gitStashFilesSchema,
  gitStashFileDiffSchema,
  gitStashApplySchema,
  gitStashDropSchema,
  gitStashBranchSchema,
  gitStashExportSchema,
  gitStashImportSchema,
  gitBranchListSchema,
  gitBranchDeleteSchema,
  gitRemoteBranchDeleteSchema,
  gitBranchRenameSchema,
  gitCheckoutRemoteSchema,
  gitLogGraphSchema,
  dockerActionSchema,
  dockerSessionSchema,
  dockerLogsOpenSchema,
  dockerLogsUpdateSchema,
  dockerLogsCloseSchema,
  dockerComposeActionSchema,
  dockerInspectSchema,
  dockerTopSchema,
  dockerStatsSchema,
  dockerShellOpenSchema,
  dockerShellWriteSchema,
  dockerShellResizeSchema,
  dockerShellCloseSchema,
  dockerResourceRefSchema,
  dockerRemoveSchema,
  dockerSystemDfSchema,
  dockerPruneSchema,
  dockerVolumeBrowseSchema,
  terminalResizeSchema,
  terminalSubmitSchema,
  terminalSessionSchema,
  profileSchema,
  workspaceReorderSchema,
  attentionSyncSchema,
  notificationShowSchema,
  worktreeSchema,
  worktreePathPreviewSchema,
  removeWorktreeSchema,
  quickFixListProjectsSchema,
  quickFixListRepositoriesSchema,
  quickFixListBranchesSchema,
  quickFixCreateSchema,
  azureAuditLogQuerySchema,
  azureAuditLogStatsSchema,
  approvalAuditLogQuerySchema,
  approvalAuditLogDeleteSchema,
  operationDiscardSchema,
  approvalAuditLogStatsSchema,
  githubConnectionSchema,
  githubCommentSchema,
  githubCheckDetailSchema,
  githubReviewThreadResolutionSchema,
  gitHubCommentReactionSchema,
  githubFileViewedSchema,
  githubIssueSearchSchema,
  githubIssueStatusChangeSchema,
  githubIssueFilterOptionsSchema,
  githubIssueUpdateSchema,
  githubIssueCreateSchema,
  githubCliStatusSchema,
  githubIssueAddAttachmentsSchema,
  githubIssueAttachmentSchema,
  githubIssueLinkSchema,
  githubIssueUnlinkSchema,
  githubIssueStateChangeSchema,
  githubProjectBoardSchema,
  githubProjectFieldChangeSchema,
  githubProjectManageSchema,
  githubPullRequestLookupSchema,
  githubStackBasePreviewSchema,
  githubStackRegistrationRetrySchema,
  githubReviewSchema,
  githubAuditLogQuerySchema,
  githubAuditLogStatsSchema,
  githubQuickFixListReposSchema,
  githubQuickFixListBranchesSchema,
  githubQuickFixCreateSchema,
  gitlabConnectionSchema,
  gitlabCommentSchema,
  gitlabThreadStatusSchema,
  gitlabReviewDecisionSchema,
  gitlabJobLogSchema,
  gitlabOpenByReferenceSchema,
  gitlabMergeRequestFollowSchema,
  gitlabMergeRequestLookupSchema,
  gitlabMergeRequestSearchSchema,
  gitlabAuditLogQuerySchema,
  gitlabAuditLogStatsSchema,
  gitlabQuickFixListReposSchema,
  gitLabProjectPipelinesListSchema,
  gitLabProjectPipelineProjectsSchema,
  gitLabProjectPipelineSchema,
  gitLabProjectPipelineRefsSchema,
  gitLabProjectJobLogSchema,
  gitLabRunProjectPipelineSchema,
  gitLabProjectPipelineActionSchema,
  gitLabIssueProjectsSchema,
  gitLabIssueAssigneesSchema,
  gitLabIssueSearchSchema,
  gitLabIssueRefSchema,
  gitLabIssueCreateSchema,
  gitLabIssueUpdateSchema,
  gitLabIssueCommentSchema,
  gitLabIssueStatusSchema,
  gitLabIssueAttachmentUploadSchema,
  gitLabIssueWorkspaceLinkSchema,
  gitLabIssueWorkspaceUnlinkSchema,
  gitlabQuickFixListBranchesSchema,
  gitlabQuickFixCreateSchema,
  gitlabIdSchema,
  gitProviderForRemoteSchema,
  rerunCheckSchema,
  taskWorkspaceCreateSchema,
  taskWorkspaceActionSchema,
  taskRejectVerdictSchema,
  taskResendInstructionSchema,
  taskUpdateDescriptionSchema,
  taskUpdateSettingsSchema,
  taskRecoveryResolveSchema,
  taskCompanionCreateSchema,
  taskCompanionAnswerSchema,
  telegramConnectionSchema,
  telegramPreferencesSchema,
  accountCheckoutSchema,
  accountCheckoutCopySchema,
  accountDeleteSchema,
  accountDiagnosticsSchema,
  accountEmailSchema,
  accountEnrolSchema,
  accountRecoveryAnswerSchema,
  accountNoticeAckSchema,
  accountRevokeSchema,
  accountSignInLinkSchema,
  accountSignInStartSchema,
  accountSignOutSchema,
  sanitizeAccountUiStateOutput,
  mobileCreatePairingInvitationSchema,
  mobileRejectDeviceSchema,
  mobileRenameDeviceSchema,
  mobileUpdateDeviceAllowlistSchema,
  mobileSetRemoteUiPausedSchema,
  mobileAuditLogQuerySchema,
  workspaceIdSchema,
  gitHubReviewCleanupSchema,
  workspaceDeleteOptionsSchema,
  workspaceGridEnableSchema,
  workspaceGridSetLayoutSchema,
  workspaceGridSetCellSchema,
  workspaceGridSwapCellsSchema,
} from "./ipc-schemas.js";
import { shouldShowSystemNotification } from "./notifications/system-notification-dedupe.js";
import { NOTIFICATION_TARGET_REMOVED_CHANNEL } from "../shared/notification-lifecycle.js";
import { APPROVAL_RECORDED_CHANNEL } from "../shared/approval-events.js";
import { AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL } from "../shared/azure-closed-pr-cleanup-events.js";
import { CLOSED_PR_CLEANUP_FINISHED_CHANNEL } from "../shared/closed-pr-cleanup-events.js";
import { OPERATION_FINISHED_CHANNEL } from "../shared/operation-events.js";
import { REVIEW_GIT_OPERATION_CHANNEL } from "../shared/review-git-events.js";
import { SANDBOX_DENIED_CHANNEL, SANDBOX_DENIED_SETTLED_CHANNEL } from "../shared/sandbox-events.js";
import { errorMessage } from "../shared/error-message.js";
import { SSH_FILE_TRANSFER_FINISHED_CHANNEL, SSH_FILE_TRANSFER_PROGRESS_CHANNEL } from "../shared/ssh-file-events.js";
import {
  PEER_ATTACHMENT_COPY_FINISHED_CHANNEL,
  PEER_ATTACHMENT_COPY_PROGRESS_CHANNEL,
} from "../shared/peer-attachment-copy-events.js";
import { PEER_HOST_NOTE_CHANGED_CHANNEL } from "../shared/peer-host-note-events.js";
import { toSshFileIpcFailure } from "../shared/ssh-file-error-codes.js";
import { SshFileError } from "./ssh/ssh-file-error.js";
import { createCommanderLocalPolicy } from "./ssh/ssh-file-local-policy.js";
import { isSafeLocalName } from "./ssh/ssh-file-transfers.js";
import {
  peerApproveSchema,
  peerAttachmentCopyCancelSchema,
  peerAttachmentCopySchema,
  peerConnectSchema,
  peerDeviceIdSchema,
  peerHostIdSchema,
  peerGlobalNoteSaveSchema,
  peerGlobalNoteUndoSchema,
  peerHostingSettingsSchema,
  peerHttpSchema,
  peerPairCancelSchema,
  peerPairingIdSchema,
  peerRefreshSchema,
  peerUpdateAddressSchema,
  peerRenameHostSchema,
  peerAcceptHostVersionSchema,
  peerRenameDeviceSchema,
  peerWindowAttentionSchema,
  peerWindowFontSizeSchema,
  peerWindowLocalSchema,
  peerWindowOpenSchema,
  peerWsCloseSchema,
  peerWsOpenSchema,
  peerWsSendSchema,
  type PeerWindowActivateResult,
  type PeerWindowOpenResult,
  type PeerWindowSlot,
  type PeerWsState,
} from "../shared/peers.js";
import { isChannelAllowedInPeerWindow, PEER_WINDOW_REFUSED_MESSAGE } from "../shared/peer-window-channels.js";
import { PeerClientError, type PeerClientSocket } from "./peers/peer-client.js";
import { toJiraIpcFailure } from "../shared/jira-ipc-failure.js";
import { toPeerIpcFailure } from "../shared/peer-ipc-failure.js";
import { JiraRequestError } from "./jira/jira-manager.js";
import { jiraErrorFields } from "./jira/jira-request-error.js";

type Runtime = Awaited<ReturnType<typeof createRuntime>>;

function jiraUploadMediaType(fileName: string): string {
  const extension = path.extname(fileName).toLowerCase();
  const known: Record<string, string> = {
    ".csv": "text/csv",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".gif": "image/gif",
    ".html": "text/html",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".json": "application/json",
    ".md": "text/markdown",
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".txt": "text/plain",
    ".webp": "image/webp",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".zip": "application/zip",
  };
  return known[extension] || "application/octet-stream";
}

/**
 * Wraps a raw OS clipboard format name (CF_HDROP, public.file-url, …) in the
 * custom MIME type Electron 44's W3C-aligned clipboard uses to address it.
 * Before 44 these were passed bare to read/writeBuffer.
 */
function osClipboardFormat(name: string): string {
  return `electron application/osclipboard;format="${name}"`;
}

/** A rejection's message for the log. */
function describeIpcFailure(err: unknown): string {
  return errorMessage(err, "IPC request failed");
}

function normalizeIpcFailure(err: unknown): Error {
  const message = errorMessage(err, "IPC request failed");
  if (err instanceof Error && err.message.trim() === message) return err;

  const normalized = new Error(message, { cause: err });
  if (err === null || typeof err !== "object") return normalized;

  const fields = err as Record<string, unknown>;
  for (const key of ["_tag", "code", "status", "statusCode", "stdout", "stderr", "exitCode"]) {
    const value = fields[key];
    if (typeof value === "string" || typeof value === "number") {
      Object.defineProperty(normalized, key, { configurable: true, enumerable: true, value });
    }
  }
  return normalized;
}

export interface JiraIssuePopoutTarget {
  openerWindowId: string;
  profileId: string;
  workspaceId: string;
  ref: { connectionId: string; issueId: string; issueKey: string };
  summary?: string;
}

/** What registerIpc needs from the Electron window layer to open, restart and badge windows attached to another desktop. */
export interface PeerWindowsAdapter {
  /** Creates the BrowserWindow for a slot that was just added. */
  open(slot: PeerWindowSlot): void | Promise<void>;
  /** After a conversion: restarts that window's renderer so it boots against its new backend. */
  reload(windowId: string): void | Promise<void>;
  setAttention(windowId: string, count: number): void;
}

/** The host must be reachable and the same version before a slot exists; a slot whose window fails to open is removed again. */
export async function openPeerHostWindow(
  runtime: Pick<Runtime, "requirePeerHostOnline" | "createPeerWindowSlot" | "removePeerWindowSlot">,
  adapter: Pick<PeerWindowsAdapter, "open">,
  target: { hostId: string; profileId: string; cloneFromWindowId?: string },
): Promise<PeerWindowSlot> {
  await runtime.requirePeerHostOnline(target.hostId);
  const slot = await runtime.createPeerWindowSlot(target);
  try {
    await adapter.open(slot);
  } catch (err) {
    await runtime.removePeerWindowSlot(slot.id).catch(() => undefined);
    throw err;
  }
  return slot;
}

class PeerWindowRefusal extends Error {}

export function registerIpc(
  runtime: Runtime,
  emitToRenderer: (channel: string, payload: unknown) => void,
  {
    includeStateGet = true,
    getWindowIdByWebContentsId,
    emitToWindow,
    reportWindowInbox,
    openJiraIssuePopout,
    getJiraIssuePopoutInit,
    peerWindows,
  }: {
    includeStateGet?: boolean;
    getWindowIdByWebContentsId?: (webContentsId: number) => string | undefined;
    emitToWindow?: (windowId: string, channel: string, payload: unknown) => void;
    reportWindowInbox?: (windowId: string, inbox: { profileId: string; count: number }) => void;
    openJiraIssuePopout?: (target: JiraIssuePopoutTarget) => { focused: boolean };
    getJiraIssuePopoutInit?: (webContentsId: number) => JiraIssuePopoutTarget | null;
    peerWindows?: PeerWindowsAdapter;
  } = {},
): () => void {
  const sshTestOwnerDestroyHandlers = new Map<string, { sender: Electron.WebContents; listener: () => void }>();
  const isReviewAgentSetupSession = (sessionId: unknown): sessionId is string =>
    typeof sessionId === "string" && sessionId.startsWith("review-agent-setup-") && sessionId.endsWith(":agent");
  function emitOwnedSessionEvent(channel: string, payload: unknown): void {
    const eventPayload = payload as { sessionId?: unknown; operationId?: unknown } | null;
    const sessionId = String(eventPayload?.sessionId || eventPayload?.operationId || "");
    const ownerWindowId =
      (isReviewAgentSetupSession(sessionId) ? runtime.reviewAgentPreparationSessionOwner(sessionId) : undefined) ||
      runtime.sshTestSessionOwner(sessionId);
    if (isReviewAgentSetupSession(sessionId) && !ownerWindowId) return;
    if (runtime.isPrivateSshOperationSessionId(sessionId) && !ownerWindowId) return;
    if (parseRemoteViewerId(ownerWindowId)) return;
    if (ownerWindowId) {
      emitToWindow?.(ownerWindowId, channel, payload);
      return;
    }
    emitToRenderer(channel, payload);
  }

  function assertSshTestOwner(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent, payload: unknown): void {
    const eventPayload = payload as { sessionId?: unknown; operationId?: unknown } | null;
    const sessionId = String(eventPayload?.sessionId || eventPayload?.operationId || "");
    const ownerWindowId =
      (isReviewAgentSetupSession(sessionId) ? runtime.reviewAgentPreparationSessionOwner(sessionId) : undefined) ||
      runtime.sshTestSessionOwner(sessionId);
    if (isReviewAgentSetupSession(sessionId) && !ownerWindowId) throw new Error("Review setup session not found");
    if (runtime.isPrivateSshOperationSessionId(sessionId) && !ownerWindowId)
      throw new Error("Desktop-only SSH operation not found");
    if (!ownerWindowId) return;
    const callerWindowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!callerWindowId || callerWindowId !== ownerWindowId) throw new Error("SSH test belongs to another window");
  }

  const subscriptions = [
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runtime.on("state:updated", (payload: any) => emitToRenderer("state:updated", payload)),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runtime.on("terminal:data", (payload: any) => emitOwnedSessionEvent("terminal:data", payload)),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runtime.on("terminal:exit", (payload: any) => emitOwnedSessionEvent("terminal:exit", payload)),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runtime.on("git:push-progress", (payload: any) => emitToRenderer("git:push-progress", payload)),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runtime.on("ssh:test:state", (payload: any) => emitOwnedSessionEvent("ssh:test:state", payload)),
    runtime.on("ssh:key-transfer:state", (payload: unknown) =>
      emitOwnedSessionEvent("ssh:key-transfer:state", payload),
    ),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runtime.on("ssh:auth-prompt", (payload: any) => emitOwnedSessionEvent("ssh:auth-prompt", payload)),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runtime.on("ssh:auth-prompt-cancel", (payload: any) => emitOwnedSessionEvent("ssh:auth-prompt-cancel", payload)),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runtime.on("ssh:host-key-change", (payload: any) => emitOwnedSessionEvent("ssh:host-key-change", payload)),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runtime.on("ssh:connection-state", (payload: any) => emitOwnedSessionEvent("ssh:connection-state", payload)),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runtime.on("ssh:state", (payload: any) => emitToRenderer("ssh:state", payload)),
    // Broadcast to every window: notification history is per-renderer, and a
    // second window of the same profile holds its own copy of the threads.
    runtime.on(NOTIFICATION_TARGET_REMOVED_CHANNEL, (payload: unknown) =>
      emitToRenderer(NOTIFICATION_TARGET_REMOVED_CHANNEL, payload),
    ),
    // Same reasoning: each window keeps its own notification history, and an
    // auto-approval has to show up in all of them.
    runtime.on(APPROVAL_RECORDED_CHANNEL, (payload: unknown) => emitToRenderer(APPROVAL_RECORDED_CHANNEL, payload)),
    // Every window: the summary belongs to whichever window is viewing the
    // profile (each renderer filters by its own), not only the one that asked.
    runtime.on(AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL, (payload: unknown) =>
      emitToRenderer(AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL, payload),
    ),
    // The provider-neutral form of the same event (every provider's run, `provider` in the payload).
    runtime.on(CLOSED_PR_CLEANUP_FINISHED_CHANNEL, (payload: unknown) =>
      emitToRenderer(CLOSED_PR_CLEANUP_FINISHED_CHANNEL, payload),
    ),
    // Every window, each filtering by the profile it is viewing: the result of a long operation
    // belongs to the profile it was accepted in, not to the window that happened to ask.
    runtime.on(OPERATION_FINISHED_CHANNEL, (payload: unknown) => emitToRenderer(OPERATION_FINISHED_CHANNEL, payload)),
    runtime.on(AUTOMATION_RUN_FINISHED_CHANNEL, (payload: unknown) =>
      emitToRenderer(AUTOMATION_RUN_FINISHED_CHANNEL, payload),
    ),
    // Desktop windows only (never the remote server): a sandbox waiting on a destination is the local user's to answer.
    runtime.on(SANDBOX_DENIED_CHANNEL, (payload: unknown) => emitToRenderer(SANDBOX_DENIED_CHANNEL, payload)),
    runtime.on(SANDBOX_DENIED_SETTLED_CHANNEL, (payload: unknown) =>
      emitToRenderer(SANDBOX_DENIED_SETTLED_CHANNEL, payload),
    ),
    // Every window: each renderer shows an operation only while viewing its profile.
    runtime.on(REVIEW_GIT_OPERATION_CHANNEL, (payload: unknown) =>
      emitToRenderer(REVIEW_GIT_OPERATION_CHANNEL, payload),
    ),
    // Same for SSH file transfers: the renderer keeps only the runs of the profile it is viewing.
    runtime.on(SSH_FILE_TRANSFER_PROGRESS_CHANNEL, (payload: unknown) =>
      emitToRenderer(SSH_FILE_TRANSFER_PROGRESS_CHANNEL, payload),
    ),
    runtime.on(SSH_FILE_TRANSFER_FINISHED_CHANNEL, (payload: unknown) =>
      emitToRenderer(SSH_FILE_TRANSFER_FINISHED_CHANNEL, payload),
    ),
    // Desktop windows only: a copy into a local workspace is no business of a remote client.
    runtime.on(PEER_ATTACHMENT_COPY_FINISHED_CHANNEL, (payload: unknown) =>
      emitToRenderer(PEER_ATTACHMENT_COPY_FINISHED_CHANNEL, payload),
    ),
    runtime.on(PEER_ATTACHMENT_COPY_PROGRESS_CHANNEL, (payload: unknown) =>
      emitToRenderer(PEER_ATTACHMENT_COPY_PROGRESS_CHANNEL, payload),
    ),
    // Desktop windows only, like the copy event: a host's note is no business of a remote client.
    runtime.on(PEER_HOST_NOTE_CHANGED_CHANNEL, (payload: unknown) =>
      emitToRenderer(PEER_HOST_NOTE_CHANGED_CHANNEL, payload),
    ),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runtime.on("mobile:status", (payload: any) => emitToRenderer("mobile:status", payload)),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runtime.on("mobile:pairing-progress", (payload: any) => emitToRenderer("mobile:pairing-progress", payload)),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runtime.on("mobile:session-started", (payload: any) => emitToRenderer("mobile:session-started", payload)),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runtime.on("mobile:device-revoked", (payload: any) => emitToRenderer("mobile:device-revoked", payload)),
    runtime.on("remote:auth-failures", (payload: unknown) => emitToRenderer("remote:auth-failures", payload)),
    // Desktop windows only: the host's pairing requests are answered at this machine, never by a remote client.
    runtime.on("peers:pairing-progress", (payload: unknown) => emitToRenderer("peers:pairing-progress", payload)),
    runtime.on("peers:updated", (payload: unknown) => emitToRenderer("peers:updated", payload)),
    // The device side's own attempt: whichever window is showing the pairing dialog needs the end of it.
    runtime.on("peers:pairing-result", (payload: unknown) => emitToRenderer("peers:pairing-result", payload)),
    runtime.on("peers:pairing-retrying", (payload: unknown) => emitToRenderer("peers:pairing-retrying", payload)),
    // One derived account state, broadcast to EVERY window. The renderer computes nothing from it —
    // see account-state.ts for what it carries and, more to the point, what it never does.
    runtime.on("account:updated", (payload: unknown) =>
      emitToRenderer("account:updated", sanitizeAccountUiStateOutput(payload)),
    ),
  ];

  // Electron's `shell` lives here, and the runtime is constructed before this registration runs, so
  // the opener is handed over rather than imported. It applies the SAME strict scheme check as
  // `shell:open-external` below: `vscode://file/etc/passwd` is not a thing to pass on.
  //
  // THIS IS A BACKSTOP, NOT THE BILLING CHECK, and the distinction is the design. This closure is
  // shared by every external URL the app opens — the docs, a release page, a file in a browser — so a
  // merchant exact-host allowlist here would refuse all of them. The billing allowlist lives in
  // `account/billing-url.ts`, comes from the SIGNED bootstrap envelope (`billingCheckoutHosts`), and
  // is applied by the account manager BEFORE a checkout or portal URL ever reaches this function.
  // That is what makes plan §2's "both boundaries" real: the server checks the URL it hands out, and
  // the desktop checks the URL it is about to hand to the operating system.
  runtime.setExternalUrlOpener?.(async (url: string) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;
    await shell.openExternal(parsed.toString());
  });

  // Every ipcMain.handle/on call above goes through these two thin wrappers so
  // the channel name is recorded exactly once, in exactly one place, at the
  // moment its listener is registered. Teardown below iterates these arrays
  // instead of a hand-maintained duplicate list, so a channel can never be
  // registered without also being torn down.
  /** `jira:*` plus the task and quick-fix channels that look up Jira issues; the preload must read these with `invokeJira`. */
  const usesJiraFailureEnvelope = (channel: string) =>
    channel.startsWith("jira:") ||
    channel === "task:create-workspace" ||
    channel === "task:start" ||
    channel === "azure:quickfix:create" ||
    channel === "github:quickfix:create" ||
    channel === "gitlab:quickfix:create";
  const registeredHandleChannels: string[] = [];
  const registeredListenerChannels: string[] = [];
  const peerRefusalsLogged = new Set<string>();
  /** A window attached to another desktop must not reach this runtime's data: only the allowlisted channels pass. */
  function refusedForPeerWindow(channel: string, event: { sender?: { id?: number } } | undefined): boolean {
    if (isChannelAllowedInPeerWindow(channel)) return false;
    const senderId = event?.sender?.id;
    if (typeof senderId !== "number") return false;
    const windowId = getWindowIdByWebContentsId?.(senderId);
    if (!windowId || runtime.isPeerWindow(windowId) !== true) return false;
    const key = `${windowId}\n${channel}`;
    if (!peerRefusalsLogged.has(key)) {
      if (peerRefusalsLogged.size >= 500) peerRefusalsLogged.clear();
      peerRefusalsLogged.add(key);
      getLogger("ipc").warn("refused a channel from a window attached to another desktop", { windowId, channel });
    }
    return true;
  }
  const access = new CommanderAccess(() => path.join(app.getPath("userData"), "commander-access"));
  type FolderGrant = { scope: string; version: number; root: string };
  const commanderGrants = new WeakMap<Electron.WebContents, FolderGrant>();
  function localWorkspace(sender: Electron.WebContents) {
    const id = getWindowIdByWebContentsId?.(sender.id);
    return id && !runtime.isPeerWindow(id) ? runtime.commanderWorkspace(id) : null;
  }
  function currentGrant(sender: Electron.WebContents) {
    const grant = commanderGrants.get(sender);
    if (!grant) return;
    const ws = localWorkspace(sender);
    if (ws && commanderScope(ws) === grant.scope && access.version(grant.scope) === grant.version) return grant;
    commanderGrants.delete(sender);
  }
  function handle(channel: string, listener: Parameters<typeof ipcMain.handle>[1]): void {
    ipcMain.handle(channel, async (event, ...args) => {
      try {
        if (refusedForPeerWindow(channel, event)) throw new PeerWindowRefusal(PEER_WINDOW_REFUSED_MESSAGE);
        if (channel.startsWith("file:")) {
          const grant = currentGrant(event.sender);
          if (grant && args[0]?.rootPath === grant.root) {
            if ((await realpath(grant.root)) !== grant.root || currentGrant(event.sender) !== grant)
              throw new Error("Commander folder access changed.");
            return await fm.withCommanderFolder(grant.root, () => listener(event, ...args));
          }
        }
        return await listener(event, ...args);
      } catch (err) {
        if (err instanceof PeerWindowRefusal) throw err;
        // Not failures: a conflict is answered with an Overwrite / Skip dialog, and a pasted image in a System SSH
        // or WSL tab falls back to the local path.
        const expectedSshFileRefusal =
          channel.startsWith("ssh-file:") &&
          err instanceof SshFileError &&
          (err.code === "conflict" || (channel === "ssh-file:paste-image" && err.code === "unsupported-host"));
        if (!expectedSshFileRefusal) logIpcFailure(channel, err);
        if (usesJiraFailureEnvelope(channel) && err instanceof JiraRequestError) return toJiraIpcFailure(err);
        if (channel.startsWith("ssh-file:") && err instanceof SshFileError) return toSshFileIpcFailure(err);
        if (channel.startsWith("peers:client:") && err instanceof PeerClientError) return toPeerIpcFailure(err);
        throw normalizeIpcFailure(err);
      }
    });
    registeredHandleChannels.push(channel);
  }

  // Every failing IPC call lands in strideterm.log, whatever the renderer then
  // does with the rejection — a toast, an inline banner, or (a bug) nothing.
  // The same failure on the same channel is logged once a minute at most, so a
  // poll that keeps failing cannot flood the log.
  const ipcLog = getLogger("ipc");
  const IPC_FAILURE_REPEAT_MS = 60_000;
  const recentIpcFailures = new Map<string, number>();
  function logIpcFailure(channel: string, err: unknown): void {
    // Jira's own explanation of a refusal can quote the user's JQL; the code and status carry what a log needs.
    const rawDetail = (err as { detail?: unknown } | null)?.detail;
    const detail = typeof rawDetail === "string" && rawDetail ? rawDetail : undefined;
    const described = describeIpcFailure(err);
    const detailAt = detail ? described.indexOf(detail.slice(0, 24)) : -1;
    const message = detailAt >= 0 ? described.slice(0, detailAt).trim() : described;
    const fields = jiraErrorFields(err);
    const code = err instanceof JiraRequestError ? fields.code : (err as { code?: unknown } | null)?.code;
    const statusSource = err as { statusCode?: unknown; status?: unknown } | null;
    const statusCode = statusSource?.statusCode ?? statusSource?.status;
    const key = `${channel}\n${message}`;
    const now = Date.now();
    const last = recentIpcFailures.get(key);
    if (last !== undefined && now - last < IPC_FAILURE_REPEAT_MS) return;
    if (recentIpcFailures.size >= 500) recentIpcFailures.clear();
    recentIpcFailures.set(key, now);
    ipcLog.warn("ipc handler failed", {
      channel,
      err: message,
      ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
      ...(typeof statusCode === "number" ? { statusCode } : {}),
      ...(fields.cause ? { cause: fields.cause } : {}),
    });
  }

  /**
   * Ask before letting the OS run a file (see executable-paths.ts for which
   * ones qualify). Native rather than an in-app dialog on purpose: this is a
   * security decision, and a main-process message box can't be dressed up or
   * pre-clicked by anything rendering in the page.
   *
   * Always asks. There is deliberately no "don't ask again" — that setting is
   * how a prompt stops being read. "Show in folder" is the default button so
   * the safe useful action is one Enter away, and the link stays worth
   * clicking even when the answer is "not this".
   */
  async function confirmRiskyOpen(
    event: Electron.IpcMainInvokeEvent,
    absPath: string,
  ): Promise<"open" | "reveal" | "cancel"> {
    const options = {
      type: "warning" as const,
      buttons: ["Cancel", "Show in folder", "Run anyway"],
      defaultId: 1,
      cancelId: 0,
      noLink: true,
      title: "Run this file?",
      message: `${path.basename(absPath)} is an executable file.`,
      detail:
        `${absPath}\n\n` +
        `Opening this hands it to the operating system, which will run it rather than show it. ` +
        `Paths in terminal output can come from anywhere — only continue if you know what this file is.`,
    };
    const parent = BrowserWindow.fromWebContents(event.sender);
    const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
    if (response === 2) return "open";
    if (response === 1) return "reveal";
    return "cancel";
  }
  function on(channel: string, listener: Parameters<typeof ipcMain.on>[1]): void {
    ipcMain.on(channel, (event, ...args) => {
      if (refusedForPeerWindow(channel, event)) return;
      listener(event, ...args);
    });
    registeredListenerChannels.push(channel);
  }

  if (includeStateGet) {
    handle("state:get", async () => withOperationPromise({ opId: "state:get" }, () => runtime.getInitialState()));
  }
  handle("shell:open-external", async (_event, url) =>
    withOperationPromise({ opId: "shell:open-external" }, async () => {
      // Mirror the strict scheme check from main.ts setWindowOpenHandler:
      // parse via WHATWG and require protocol === http:/https: exactly,
      // not just `^https?://` prefix. The bare prefix would let a payload
      // like `https://x#javascript:alert(1)` through without the JS being
      // run by the *opener* — but a malicious renderer can still craft a
      // URL whose registered protocol handler does something dangerous,
      // e.g. `vscode://file/etc/passwd`, and `shell.openExternal` will
      // hand it to the OS-registered handler. Restricting to http(s)
      // shuts that off completely.
      if (typeof url !== "string") return;
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return;
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
      return shell.openExternal(parsed.toString());
    }),
  );

  // Resolve a path captured from terminal output, validate it exists, and
  // dispatch the open action based on the user's `externalPathOpener` setting.
  // Used by the xterm path link provider (TerminalPane → terminal-controller).
  // Same scheme-strict spirit as shell:open-external: the renderer can be
  // tricked into asking us to open arbitrary paths, so we resolve relative
  // paths against the workspace cwd here (not via shell expansion) and stat
  // the result before any open action.
  //
  // Returns:
  //   { ok: true, absPath }                              — opened externally (system / command modes)
  //   { ok: true, absPath, internal: true, line, column } — caller handles in-app navigation
  //   { ok: false, error, absPath? }                      — surface to user via toast
  handle("terminal:open-path", async (event, payload) =>
    withOperationPromise({ opId: "terminal:open-path" }, async () => {
      const rawPath = typeof payload?.path === "string" ? payload.path : "";
      if (!rawPath) return { ok: false, error: "Missing path" };
      const workspaceCwd = typeof payload?.workspaceCwd === "string" ? payload.workspaceCwd : "";
      const lineNum = typeof payload?.line === "number" ? payload.line : 0;
      const columnNum = typeof payload?.column === "number" ? payload.column : 0;
      // Set by the renderer when it retries a path the in-app Files pane
      // refused. That pane is rooted at the workspace, so a file on the
      // desktop or in another checkout can't be shown there — the OS opener
      // is the only thing left that can do something useful with it.
      const forceSystem = payload?.forceSystem === true;

      let resolved = rawPath;
      if (resolved === "~") {
        resolved = homedir();
      } else if (resolved.startsWith("~/") || resolved.startsWith("~\\")) {
        resolved = path.join(homedir(), resolved.slice(2));
      } else if (!path.isAbsolute(resolved)) {
        const base = workspaceCwd || process.cwd();
        resolved = path.resolve(base, resolved);
      }

      let statResult;
      try {
        statResult = await stat(resolved);
      } catch {
        return { ok: false, error: "File not found", absPath: resolved };
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- runtime payload type is open by design
      const settings = (runtime.getPayload() as any)?.appState?.settings || {};
      const action: TerminalOpenAction = forceSystem
        ? { kind: "system" }
        : resolveTerminalOpenAction({
            isDirectory: statResult.isDirectory(),
            externalEditor: typeof settings.externalEditor === "string" ? settings.externalEditor : "",
            externalPathOpener: settings.externalPathOpener || {},
          });

      // Internal mode: just resolve and let the renderer navigate to its
      // FileManager pane. We don't have a direct way to drive the renderer
      // from main; the renderer reads the `internal: true` flag and dispatches.
      if (action.kind === "internal") {
        return { ok: true, internal: true, absPath: resolved, line: lineNum, column: columnNum };
      }

      // Editor mode: simple `externalEditor` field — tokenised argv-style,
      // file path appended as the last argv slot (no placeholder substitution,
      // no shell). Triggered only for files; directories took the fall-through.
      if (action.kind === "editor") {
        try {
          const { spawn } = await import("node:child_process");
          spawn(action.parsed.binary, [...action.parsed.args, resolved], {
            detached: true,
            stdio: "ignore",
          }).unref();
          return { ok: true, absPath: resolved };
        } catch (err) {
          return {
            ok: false,
            error: `Couldn't run "${action.parsed.binary}": ${(err as Error)?.message || String(err)}`,
            absPath: resolved,
          };
        }
      }

      // Command mode: parse the user's command template and spawn it. The
      // template is tokenised argv-style (no shell), so nothing gets handed
      // to `sh -c`. Placeholders ${path}/${line}/${column} are substituted in
      // each arg after tokenisation, so a malicious filename can't escape
      // its argv slot.
      if (action.kind === "command") {
        const parsed = parseCommandTemplate(action.template);
        if (!parsed) {
          return { ok: false, error: "Invalid command template (empty or unterminated quote)", absPath: resolved };
        }
        const substitutedArgs = parsed.args.map((arg) => substituteCommandArg(arg, resolved, lineNum, columnNum));
        try {
          const { spawn } = await import("node:child_process");
          spawn(parsed.binary, substitutedArgs, { detached: true, stdio: "ignore" }).unref();
          return { ok: true, absPath: resolved };
        } catch (err) {
          return {
            ok: false,
            error: `Couldn't run "${parsed.binary}": ${(err as Error)?.message || String(err)}`,
            absPath: resolved,
          };
        }
      }

      // System default: hand to the OS opener. Executables get a confirmation
      // first — this is the branch where the OS decides to *run* the file, and
      // the path came from terminal output we don't control.
      if (isRiskyExecutable(resolved)) {
        const choice = await confirmRiskyOpen(event, resolved);
        // Declining is a deliberate user action, not a failure — returning ok
        // keeps it from surfacing as an error toast.
        if (choice === "cancel") return { ok: true, absPath: resolved };
        if (choice === "reveal") {
          shell.showItemInFolder(resolved);
          return { ok: true, absPath: resolved };
        }
      }
      try {
        const result = await shell.openPath(resolved);
        // shell.openPath returns "" on success and the error string on failure.
        if (result) return { ok: false, error: result, absPath: resolved };
        return { ok: true, absPath: resolved };
      } catch (err) {
        return { ok: false, error: (err as Error).message, absPath: resolved };
      }
    }),
  );

  handle("workspace:activate", async (event, workspaceId) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: String(workspaceId || ""), opId: "workspace:activate" }, () =>
      windowId ? runtime.activateWorkspaceInWindow(workspaceId, windowId) : runtime.activateWorkspace(workspaceId),
    );
  });
  handle("project:activate", async (event, projectId) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "project:activate" }, () =>
      windowId ? runtime.activateWorkspaceInWindow(projectId, windowId) : runtime.activateProject(projectId),
    );
  });
  function sidebarNotesWindowId(webContentsId: number): string {
    const windowId = getWindowIdByWebContentsId?.(webContentsId);
    if (!windowId) throw new Error("Notes require an owning window.");
    return windowId;
  }

  handle("agent-usage:read", (_event, sessionId: unknown, forceRefresh: unknown) =>
    runtime.readAgentUsage(typeof sessionId === "string" ? sessionId : undefined, forceRefresh === true),
  );
  handle("agent-usage:settings:update", (_event, patch: unknown) =>
    runtime.updateAgentUsageSettings(validateIpc(agentUsageSettingsPatchSchema, patch, "agent-usage:settings:update")),
  );
  handle("agent-conversations:list", (event) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("Conversation history requires an owning window.");
    return runtime.listAgentConversations(windowId);
  });
  handle("agent-usage:history:series", () => runtime.listUsageHistorySeries());
  handle("agent-usage:history:query", (_event, query: unknown) =>
    runtime.queryUsageHistory(validateIpc(usageHistoryQuerySchema, query, "agent-usage:history:query")),
  );
  handle("agent-usage:add-profile", async (event, provider: unknown, candidateId: unknown) => {
    if (provider !== "claude" && provider !== "codex") throw new Error("Unsupported account provider.");
    let directory: string;
    if (candidateId !== undefined) {
      const candidates = await discoverUsageProfiles(runtime.usageAccounts.listProfiles());
      const candidate = candidates.find((item) => item.id === candidateId && item.provider === provider);
      if (!candidate) throw new Error("This profile folder is no longer available. Refresh Usage to check again.");
      directory = candidate.directory;
    } else {
      const owner = BrowserWindow.fromWebContents(event.sender);
      const options: Electron.OpenDialogOptions = {
        title:
          provider === "claude"
            ? "Choose a signed-in Claude configuration folder"
            : "Choose a signed-in Codex home folder",
        properties: ["openDirectory", "showHiddenFiles"],
      };
      const picked = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
      if (picked.canceled || !picked.filePaths[0]) return false;
      directory = picked.filePaths[0];
    }
    runtime.usageAccounts.addProfile(provider, directory);
    runtime.invalidateUsageAccounts();
    return true;
  });
  handle("agent-usage:remove-profile", (_event, id: unknown) => {
    if (typeof id !== "string" || !id || id.length > 256) throw new Error("Invalid usage account.");
    runtime.usageAccounts.removeProfile(id);
    runtime.invalidateUsageAccounts();
  });
  handle("sidebar-notes:list", (event, scope) =>
    runtime.listSidebarNotes(
      validateIpc(sidebarNotesScopeSchema, scope, "sidebar-notes:list"),
      sidebarNotesWindowId(event.sender.id),
    ),
  );
  handle("sidebar-notes:save", (event, note) =>
    runtime.saveSidebarNote(
      validateIpc(saveSidebarNoteSchema, note, "sidebar-notes:save"),
      sidebarNotesWindowId(event.sender.id),
    ),
  );
  handle("sidebar-notes:installation:get", () => runtime.getInstallationNote());
  handle("sidebar-notes:installation:save", (_event, note) =>
    runtime.saveInstallationNote(validateIpc(saveInstallationNoteSchema, note, "sidebar-notes:installation:save")),
  );
  handle("sidebar-notes:installation:undo", (_event, note) =>
    runtime.undoInstallationNote(validateIpc(undoInstallationNoteSchema, note, "sidebar-notes:installation:undo")),
  );
  handle("sidebar-notes:undo", (event, note) =>
    runtime.undoSidebarNote(
      validateIpc(undoSidebarNoteSchema, note, "sidebar-notes:undo"),
      sidebarNotesWindowId(event.sender.id),
    ),
  );
  handle("sidebar-notes:delete", (event, note) =>
    runtime.deleteSidebarNote(
      validateIpc(deleteSidebarNoteSchema, note, "sidebar-notes:delete"),
      sidebarNotesWindowId(event.sender.id),
    ),
  );
  handle("sidebar-notes:set-color", (event, note) =>
    runtime.setSidebarNoteColor(
      validateIpc(setSidebarNoteColorSchema, note, "sidebar-notes:set-color"),
      sidebarNotesWindowId(event.sender.id),
    ),
  );
  handle("workspace:save", async (event, workspace) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "workspace:save" }, () =>
      runtime.saveWorkspace(validateIpc(workspaceSchema, workspace, "workspace:save"), windowId),
    );
  });
  handle("project:save", async (event, project) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "project:save" }, () =>
      runtime.saveProject(validateIpc(projectSchema, project, "project:save"), windowId),
    );
  });
  handle("workspace:github-review-cleanup", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    const { workspaceId, confirmation } = validateIpc(
      gitHubReviewCleanupSchema,
      payload,
      "workspace:github-review-cleanup",
    );
    return withOperationPromise({ workspaceId, opId: "workspace:github-review-cleanup" }, () =>
      runtime.cleanupGitHubReviewWorktree(workspaceId, confirmation, windowId),
    );
  });
  handle("workspace:delete", async (event, workspaceId, options) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    const validId = validateIpc(workspaceIdSchema, workspaceId, "workspace:delete.workspaceId");
    const validOpts = validateIpc(workspaceDeleteOptionsSchema, options ?? {}, "workspace:delete.options");
    return withOperationPromise({ workspaceId: validId, opId: "workspace:delete" }, () =>
      runtime.deleteWorkspace(validId, validOpts, windowId),
    );
  });
  handle("project:delete", async (event, projectId) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "project:delete" }, () => runtime.deleteProject(projectId, {}, windowId));
  });
  handle("workspace:reorder", async (event, workspaceIds) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "workspace:reorder" }, () =>
      runtime.reorderWorkspaces(validateIpc(workspaceReorderSchema, workspaceIds, "workspace:reorder"), windowId),
    );
  });
  handle("project:reorder", async (event, projectIds) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "project:reorder" }, () =>
      runtime.reorderProjects(validateIpc(workspaceReorderSchema, projectIds, "project:reorder"), windowId),
    );
  });
  handle("settings:update", async (_event, settings) =>
    withOperationPromise({ opId: "settings:update" }, async () => {
      const validated = validateIpc(settingsSchema, settings, "settings:update");
      const { payload, remoteAccessChanged } = await runtime.updateSettings(validated);
      return { payload, remoteAccessChanged };
    }),
  );
  handle("jira:issue:popout", async (event, payload) => {
    const input = validateIpc(jiraIssuePopoutSchema, payload, "jira:issue:popout");
    const openerWindowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    if (!openerWindowId || parseRemoteViewerId(openerWindowId) || !openJiraIssuePopout)
      throw new Error("Issue pop-out is only available in the desktop app.");
    const profileId = runtime.resolveJiraIssuePopoutProfile(input.workspaceId, openerWindowId);
    return openJiraIssuePopout({
      openerWindowId,
      profileId,
      workspaceId: input.workspaceId,
      ref: input.ref,
      ...(input.summary ? { summary: input.summary } : {}),
    });
  });
  handle("jira:issue:popout:get-init", async (event) => getJiraIssuePopoutInit?.(event.sender.id) ?? null);
  handle("jira:verify", async (event, connectionId) =>
    runtime.jiraVerifyConnection(
      validateIpc(jiraConnectionIdSchema, connectionId, "jira:verify"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:connection:metadata", async (event, payload) =>
    runtime.jiraUpdateConnectionMetadata(
      validateIpc(jiraConnectionMetadataSchema, payload, "jira:connection:metadata"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:task:prepare", async (event, payload) =>
    runtime.previewJiraTaskContext(
      validateIpc(jiraTaskContextPrepareSchema, payload, "jira:task:prepare"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:task:context", async (event, workspaceId) =>
    runtime.jiraGetTaskContext(
      validateIpc(jiraConnectionIdSchema, workspaceId, "jira:task:context"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:workspace:attach", async (event, payload) =>
    runtime.jiraAttachIssueToWorkspace(
      validateIpc(jiraWorkspaceIssueLinkSchema, payload, "jira:workspace:attach"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:workspace:detach", async (event, payload) =>
    runtime.jiraDetachIssueFromWorkspace(
      validateIpc(jiraWorkspaceIssueLinkSchema, payload, "jira:workspace:detach"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:comment-draft:save", async (event, payload) =>
    runtime.saveJiraCommentDraft(
      validateIpc(jiraCommentDraftSaveSchema, payload, "jira:comment-draft:save"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:comment-draft:list", async (event, workspaceId) =>
    runtime.listJiraCommentDrafts(
      validateIpc(jiraConnectionIdSchema, workspaceId, "jira:comment-draft:list"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:comment-draft:delete", async (event, payload) =>
    runtime.deleteJiraCommentDraft(
      validateIpc(jiraCommentDraftDeleteSchema, payload, "jira:comment-draft:delete"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:own-identity:verify", async (event, payload) =>
    runtime.jiraVerifyOwnIdentity(
      validateIpc(jiraOwnIdentitySchema, payload, "jira:own-identity:verify"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:own-identity:set", async (event, payload) =>
    runtime.jiraSetOwnIdentity(
      validateIpc(jiraOwnIdentitySchema, payload, "jira:own-identity:set"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:settings:comment-attribution:set", async (event, payload) =>
    runtime.jiraSetCommentAttribution(
      validateIpc(jiraCommentAttributionSchema, payload, "jira:settings:comment-attribution:set"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:settings:agent-attachments:set", async (event, payload) =>
    runtime.jiraSetAgentAttachmentLimits(
      validateIpc(jiraAgentAttachmentLimitsSchema, payload, "jira:settings:agent-attachments:set"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  // Agent isolation and private registries: desktop only. The remote server registers no counterpart, so a browser
  // or phone can neither turn isolation on, install its prerequisites, answer for a sandbox nor connect a registry.
  handle("sandbox:status", async (_event, payload) =>
    runtime.sandboxGetStatus(validateIpc(sandboxStatusRequestSchema, payload ?? {}, "sandbox:status")),
  );
  handle("sandbox:install", async (_event, payload) =>
    runtime.sandboxInstallPrerequisites(validateIpc(sandboxInstallRequestSchema, payload ?? {}, "sandbox:install")),
  );
  handle("sandbox:requests", async () => runtime.sandboxListPending());
  handle("sandbox:decide", async (_event, payload) =>
    runtime.sandboxDecide(validateIpc(sandboxDecisionSchema, payload, "sandbox:decide")),
  );
  handle("sandbox:destinations", async (_event, payload) =>
    runtime.sandboxListDestinations(validateIpc(sandboxDestinationsRequestSchema, payload, "sandbox:destinations")),
  );
  handle("sandbox:destination-rule", async (_event, payload) =>
    runtime.sandboxSetDestinationRule(validateIpc(sandboxDestinationRuleSchema, payload, "sandbox:destination-rule")),
  );
  handle("registry:save", async (event, payload) =>
    runtime.registrySave(
      validateIpc(registrySaveSchema, payload, "registry:save"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("registry:delete", async (event, connectionId) =>
    runtime.registryDelete(
      validateIpc(registryIdSchema, connectionId, "registry:delete"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("registry:test", async (event, payload) =>
    runtime.registryTest(
      validateIpc(registryTestSchema, payload, "registry:test"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  // Credentials held for external systems: desktop only, like the registry above. No remote counterpart exists.
  handle("credentials:list", async () => runtime.credentialsList());
  handle("credentials:remove", async (_event, payload) =>
    runtime.credentialsRemove(validateIpc(credentialRemoveSchema, payload, "credentials:remove").ref),
  );
  handle("credentials:remove-orphans", async () => runtime.credentialsRemoveOrphans());
  // Attaching profiles between desktops (host side): desktop only, no remote counterpart exists.
  handle("peers:host:get", async () => runtime.getPeerHostState());
  handle("peers:host:set-hosting", async (_event, payload) =>
    runtime.setPeerHosting(validateIpc(peerHostingSettingsSchema, payload, "peers:host:set-hosting")),
  );
  handle("peers:host:approve", async (_event, payload) =>
    runtime.approvePeerPairing(validateIpc(peerApproveSchema, payload, "peers:host:approve")),
  );
  handle("peers:host:reject", async (_event, payload) =>
    runtime.rejectPeerPairing(validateIpc(peerPairingIdSchema, payload, "peers:host:reject").pairingId),
  );
  handle("peers:host:remove-device", async (_event, payload) =>
    runtime.removePeerDevice(validateIpc(peerDeviceIdSchema, payload, "peers:host:remove-device").deviceId),
  );
  handle("peers:host:device:rename", async (_event, payload) =>
    runtime.renamePeerDevice(validateIpc(peerRenameDeviceSchema, payload, "peers:host:device:rename")),
  );
  // Attaching profiles between desktops (device side): desktop only, no remote counterpart exists.
  handle("peers:client:list", async () => runtime.listPeerHosts());
  handle("peers:client:refresh", async (_event, payload) => {
    const { hostId, force } = validateIpc(peerRefreshSchema, payload, "peers:client:refresh");
    return runtime.refreshPeerHost(hostId, { force: force === true });
  });
  handle("peers:client:attachments:list", async (_event, payload) =>
    runtime.listPeerAttachments(validateIpc(peerHostIdSchema, payload, "peers:client:attachments:list").hostId),
  );
  handle("peers:client:global-note:get", async (_event, payload) =>
    runtime.getPeerGlobalNote(validateIpc(peerHostIdSchema, payload, "peers:client:global-note:get").hostId),
  );
  handle("peers:client:global-note:save", async (_event, payload) => {
    const { hostId, ...input } = validateIpc(peerGlobalNoteSaveSchema, payload, "peers:client:global-note:save");
    return runtime.savePeerGlobalNote(hostId, input);
  });
  handle("peers:client:global-note:undo", async (_event, payload) => {
    const { hostId, ...input } = validateIpc(peerGlobalNoteUndoSchema, payload, "peers:client:global-note:undo");
    return runtime.undoPeerGlobalNote(hostId, input);
  });
  handle("peers:client:attachments:copy", async (event, payload) =>
    runtime.startPeerAttachmentCopy(
      validateIpc(peerAttachmentCopySchema, payload, "peers:client:attachments:copy"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("peers:client:attachments:cancel", async (event, payload) =>
    runtime.cancelPeerAttachmentCopy(
      validateIpc(peerAttachmentCopyCancelSchema, payload, "peers:client:attachments:cancel").copyId,
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("peers:client:pair:start", async (_event, payload) =>
    runtime.startPeerPairing(validateIpc(peerConnectSchema, payload, "peers:client:pair:start")),
  );
  handle("peers:client:pair:cancel", async (_event, payload) =>
    runtime.cancelPeerPairing(validateIpc(peerPairCancelSchema, payload, "peers:client:pair:cancel").attemptId),
  );
  handle("peers:client:remove", async (_event, payload) =>
    runtime.removePeerHost(validateIpc(peerHostIdSchema, payload, "peers:client:remove").hostId),
  );
  handle("peers:client:update-address", async (_event, payload) =>
    runtime.updatePeerHostAddress(validateIpc(peerUpdateAddressSchema, payload, "peers:client:update-address")),
  );
  handle("peers:client:rename", async (_event, payload) =>
    runtime.renamePeerHost(validateIpc(peerRenameHostSchema, payload, "peers:client:rename")),
  );
  handle("peers:client:accept-version", async (_event, payload) =>
    runtime.acceptPeerHostVersion(validateIpc(peerAcceptHostVersionSchema, payload, "peers:client:accept-version")),
  );
  handle("window:get-backend", async (event) =>
    runtime.getWindowBackend(getWindowIdByWebContentsId?.(event.sender.id) ?? ""),
  );
  handle("peers:local-profiles", async () => runtime.getLocalProfilesOverview());

  const callerWindowIdOf = (event: Electron.IpcMainInvokeEvent): string => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("This request needs an application window.");
    return windowId;
  };
  const requirePeerWindows = (): PeerWindowsAdapter => {
    if (!peerWindows) throw new Error("Windows attached to another desktop are not available here.");
    return peerWindows;
  };
  handle("peers:window:open", async (event, payload): Promise<PeerWindowOpenResult> => {
    const adapter = requirePeerWindows();
    const { hostId, profileId } = validateIpc(peerWindowOpenSchema, payload, "peers:window:open");
    const slot = await openPeerHostWindow(runtime, adapter, {
      hostId,
      profileId,
      cloneFromWindowId: getWindowIdByWebContentsId?.(event.sender.id),
    });
    return { windowId: slot.id };
  });
  handle("peers:window:activate", async (event, payload): Promise<PeerWindowActivateResult> => {
    const adapter = requirePeerWindows();
    const { hostId, profileId } = validateIpc(peerWindowOpenSchema, payload, "peers:window:activate");
    const windowId = callerWindowIdOf(event);
    await runtime.requirePeerHostOnline(hostId);
    const backend = runtime.getWindowBackend(windowId);
    if (backend.kind === "peer" && backend.hostId === hostId) {
      await runtime.setPeerWindowProfile(windowId, profileId);
      return { reloaded: false };
    }
    if (backend.kind === "peer") {
      await runtime.retargetPeerWindow(windowId, { hostId, profileId });
      closePeerSocket(windowId, 1000, "retargeted");
    } else {
      await runtime.convertWindowToPeer(windowId, { hostId, profileId });
    }
    await adapter.reload(windowId);
    return { reloaded: true };
  });
  handle("peers:window:activate-local", async (event, payload): Promise<PeerWindowActivateResult> => {
    const adapter = requirePeerWindows();
    const { profileId } = validateIpc(peerWindowLocalSchema, payload, "peers:window:activate-local");
    const windowId = callerWindowIdOf(event);
    await runtime.convertWindowToLocal(windowId, profileId);
    closePeerSocket(windowId, 1000, "detached");
    await adapter.reload(windowId);
    return { reloaded: true };
  });
  handle("peers:window:set-profile", async (event, payload) => {
    const { profileId } = validateIpc(peerWindowLocalSchema, payload, "peers:window:set-profile");
    await runtime.setPeerWindowProfile(callerWindowIdOf(event), profileId);
    return true;
  });
  handle("peers:window:attention", async (event, payload) => {
    const { count } = validateIpc(peerWindowAttentionSchema, payload, "peers:window:attention");
    const windowId = callerWindowIdOf(event);
    if (runtime.isPeerWindow(windowId) !== true) throw new Error("This window is not attached to another desktop.");
    peerWindows?.setAttention(windowId, count);
  });
  handle("peers:window:font-size", async (event, payload) => {
    const { size } = validateIpc(peerWindowFontSizeSchema, payload, "peers:window:font-size");
    if (runtime.isPeerWindow(callerWindowIdOf(event)) !== true) {
      throw new Error("This window is not attached to another desktop.");
    }
    await runtime.setPeerWindowFontSize(size);
    return true;
  });

  handle("peer:http", async (event, payload) => {
    const request = validateIpc(peerHttpSchema, payload, "peer:http");
    return runtime.peerWindowRequest(callerWindowIdOf(event), request);
  });

  // One logical socket per window. Events of a socket that was replaced or closed are never delivered.
  const peerSockets = new Map<string, PeerClientSocket>();
  const peerSocketOwners = new Map<string, Electron.WebContents>();
  const peerSocketWatchedSenders = new WeakSet<object>();
  const emitPeerSocketState = (windowId: string, state: PeerWsState): void => {
    emitToWindow?.(windowId, "peer:ws:state", state);
  };
  const closePeerSocket = (windowId: string, code: number, reason: string): void => {
    const socket = peerSockets.get(windowId);
    if (!socket) return;
    peerSockets.delete(windowId);
    peerSocketOwners.delete(windowId);
    try {
      socket.close(code, reason);
    } catch {
      // The connection is already gone; nothing is left to close.
    }
  };
  on("peer:ws:open", (event, query) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    const parsed = peerWsOpenSchema.safeParse(query);
    if (!parsed.success) {
      emitPeerSocketState(windowId, { state: "closed", code: 1008, reason: "The socket request is not valid." });
      return;
    }
    closePeerSocket(windowId, 1000, "replaced");
    let socket: PeerClientSocket;
    try {
      socket = runtime.peerWindowOpenSocket(windowId, parsed.data);
    } catch (err) {
      emitPeerSocketState(windowId, { state: "closed", code: 1008, reason: describeIpcFailure(err) });
      return;
    }
    peerSockets.set(windowId, socket);
    peerSocketOwners.set(windowId, event.sender);
    const current = () => peerSockets.get(windowId) === socket;
    socket.on("open", () => {
      if (current()) emitPeerSocketState(windowId, { state: "open" });
    });
    socket.on("message", (data) => {
      if (current()) emitToWindow?.(windowId, "peer:ws:message", data);
    });
    socket.on("close", ({ code, reason }) => {
      if (!current()) return;
      peerSockets.delete(windowId);
      peerSocketOwners.delete(windowId);
      emitPeerSocketState(windowId, { state: "closed", code, reason });
    });
    if (!peerSocketWatchedSenders.has(event.sender) && !event.sender.isDestroyed()) {
      peerSocketWatchedSenders.add(event.sender);
      const sender = event.sender;
      sender.once("destroyed", () => {
        peerSocketWatchedSenders.delete(sender);
        for (const [ownedWindowId, owner] of [...peerSocketOwners]) {
          if (owner === sender) closePeerSocket(ownedWindowId, 1001, "window closed");
        }
      });
    }
  });
  on("peer:ws:send", (event, data) => {
    const parsed = peerWsSendSchema.safeParse(data);
    if (!parsed.success) return;
    try {
      peerSockets.get(getWindowIdByWebContentsId?.(event.sender.id) ?? "")?.send(parsed.data);
    } catch {
      // Not open any more: the close event already told the renderer, and typing must not raise a toast per key.
    }
  });
  on("peer:ws:close", (event, payload) => {
    const parsed = peerWsCloseSchema.safeParse(payload ?? {});
    if (!parsed.success) return;
    peerSockets.get(getWindowIdByWebContentsId?.(event.sender.id) ?? "")?.close(parsed.data.code, parsed.data.reason);
  });

  handle("jira:own-issues-query", async (event, payload) =>
    runtime.buildJiraOwnIssuesQuery(
      validateIpc(jiraOwnIssuesQuerySchema, payload, "jira:own-issues-query"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:my-issues", async (event, payload) =>
    runtime.jiraMyIssues(
      validateIpc(jiraMyIssuesRequestSchema, payload ?? {}, "jira:my-issues"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:polling:nudge", async (event) =>
    runtime.jiraNudgePolling(getWindowIdByWebContentsId?.(event.sender.id) ?? ""),
  );
  handle("jira:connections", async (event) =>
    runtime.jiraListConnections(getWindowIdByWebContentsId?.(event.sender.id) ?? ""),
  );
  handle("jira:recent-searches:list", async (event, payload) =>
    runtime.getJiraRecentSearches(
      validateIpc(jiraRecentListSchema, payload, "jira:recent-searches:list"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:workspace-views:get", async (event, payload) =>
    runtime.getJiraWorkspaceViews(
      validateIpc(jiraWorkspaceViewsGetSchema, payload, "jira:workspace-views:get"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:workspace-views:save", async (event, payload) =>
    runtime.saveJiraWorkspaceView(
      validateIpc(jiraWorkspaceViewSaveSchema, payload, "jira:workspace-views:save"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:workspace-project-scope:get", async (event, payload) =>
    runtime.getJiraWorkspaceProjectScope(
      validateIpc(jiraWorkspaceProjectScopeGetSchema, payload, "jira:workspace-project-scope:get"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:workspace-project-scope:set", async (event, payload) =>
    runtime.setJiraWorkspaceProjectScope(
      validateIpc(jiraWorkspaceProjectScopeSetSchema, payload, "jira:workspace-project-scope:set"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:workspace-views:rename", async (event, payload) =>
    runtime.renameJiraWorkspaceView(
      validateIpc(jiraWorkspaceViewRenameSchema, payload, "jira:workspace-views:rename"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:workspace-views:reorder", async (event, payload) =>
    runtime.reorderJiraWorkspaceViews(
      validateIpc(jiraWorkspaceViewReorderSchema, payload, "jira:workspace-views:reorder"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:workspace-views:remove", async (event, payload) =>
    runtime.removeJiraWorkspaceView(
      validateIpc(jiraWorkspaceViewTargetSchema, payload, "jira:workspace-views:remove"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:workspace-views:active", async (event, payload) =>
    runtime.setJiraWorkspaceActiveView(
      validateIpc(jiraWorkspaceViewTargetSchema, payload, "jira:workspace-views:active"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:workspace-views:refresh", async (event, payload) =>
    runtime.refreshJiraWorkspaceViews(
      validateIpc(jiraWorkspaceViewRefreshSchema, payload, "jira:workspace-views:refresh"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:recent-searches:remember", async (event, payload) =>
    runtime.rememberJiraSearch(
      validateIpc(jiraRememberSearchSchema, payload, "jira:recent-searches:remember"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:recent-issues:list", async (event, payload) =>
    runtime.getJiraRecentIssues(
      validateIpc(jiraRecentListSchema, payload, "jira:recent-issues:list"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:recent-issues:viewed", async (event, payload) =>
    runtime.rememberJiraIssueViewed(
      validateIpc(jiraRememberIssueViewedSchema, payload, "jira:recent-issues:viewed"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:task:repo-binding", async (event, payload) =>
    runtime.jiraGetRepoBindingPreference(
      validateIpc(jiraRepoBindingPreferenceQuerySchema, payload, "jira:task:repo-binding"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:queries", async (event, connectionId) =>
    runtime.jiraListQueries(
      validateIpc(jiraConnectionIdSchema, connectionId, "jira:queries"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:filters:favourite", async (event, connectionId) =>
    runtime.jiraListFavoriteFilters(
      validateIpc(jiraConnectionIdSchema, connectionId, "jira:filters:favourite"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:filter:get", async (event, payload) =>
    runtime.jiraGetSavedFilter(
      validateIpc(jiraSavedFilterLookupSchema, payload, "jira:filter:get"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:query:save", async (event, payload) =>
    runtime.jiraSaveQuery(
      validateIpc(jiraQuerySaveSchema, payload, "jira:query:save"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:query:delete", async (event, queryId) =>
    runtime.jiraDeleteQuery(
      validateIpc(jiraQueryDeleteSchema, queryId, "jira:query:delete"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:write:history", async (event, payload) =>
    runtime.jiraGetWriteHistory(
      validateIpc(jiraWriteHistorySchema, payload, "jira:write:history"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:write:reconcile", async (event, journalId) =>
    runtime.jiraReconcileWrite(
      validateIpc(jiraWriteReconcileSchema, journalId, "jira:write:reconcile"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:ensure-workspace", async (event) =>
    runtime.jiraEnsureWorkspace(getWindowIdByWebContentsId?.(event.sender.id) ?? ""),
  );
  handle("jira:save-connection", async (event, input) => {
    const validated = validateIpc(jiraConnectionSaveSchema, input, "jira:save-connection");
    return runtime.jiraSaveConnection(validated, getWindowIdByWebContentsId?.(event.sender.id) ?? "");
  });
  handle("jira:test-connection", async (event, input) => {
    const validated = validateIpc(jiraConnectionTestSchema, input, "jira:test-connection");
    return runtime.jiraTestConnection(validated, getWindowIdByWebContentsId?.(event.sender.id) ?? "");
  });
  handle("jira:delete-connection", async (event, connectionId) =>
    runtime.jiraDeleteConnection(
      validateIpc(jiraConnectionIdSchema, connectionId, "jira:delete-connection"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:projects", async (event, connectionId) =>
    runtime.jiraListProjects(
      validateIpc(jiraConnectionIdSchema, connectionId, "jira:projects"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:boards", async (event, connectionId) =>
    runtime.jiraListBoards(
      validateIpc(jiraConnectionIdSchema, connectionId, "jira:boards"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:boards:search", async (event, payload) =>
    runtime.jiraSearchBoards(
      validateIpc(jiraBoardSearchSchema, payload, "jira:boards:search"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:board-view", async (event, payload) =>
    runtime.jiraGetBoardView(
      validateIpc(jiraBoardViewSchema, payload, "jira:board-view"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:board-quick-filters", async (event, payload) =>
    runtime.jiraListBoardQuickFilters(
      validateIpc(jiraBoardQuickFiltersSchema, payload, "jira:board-quick-filters"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:users:search", async (event, payload) =>
    runtime.jiraSearchUsers(
      validateIpc(jiraUserSearchSchema, payload, "jira:users:search"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:transitions", async (event, payload) =>
    runtime.jiraListTransitions(
      validateIpc(jiraTransitionLookupSchema, payload, "jira:transitions").ref,
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:comments", async (event, payload) =>
    runtime.jiraListComments(
      validateIpc(jiraCommentsLookupSchema, payload, "jira:comments"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:write:preview", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    const input = validateIpc(jiraWritePreviewSchema, payload, "jira:write:preview");
    if (input.action === "assign") return runtime.jiraPreviewAssign(input, windowId);
    if (input.action === "transition") return runtime.jiraPreviewTransition(input, windowId);
    if (input.action === "comment") return runtime.jiraPreviewComment(input, windowId);
    if (input.action === "worklog") return runtime.jiraPreviewWorklog(input, windowId);
    return runtime.jiraPreviewRemoteLink(input, windowId);
  });
  handle("jira:write:execute", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    const input = validateIpc(jiraWriteExecuteSchema, payload, "jira:write:execute");
    if (input.action === "assign") return runtime.jiraExecuteAssign(input, windowId);
    if (input.action === "transition") return runtime.jiraExecuteTransition(input, windowId);
    if (input.action === "comment") return runtime.jiraExecuteComment(input, windowId);
    if (input.action === "worklog") return runtime.jiraExecuteWorklog(input, windowId);
    return runtime.jiraExecuteRemoteLink(input, windowId);
  });
  handle("jira:search", async (event, payload) =>
    runtime.jiraSearchIssues(
      validateIpc(jiraSearchSchema, payload, "jira:search"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:issue", async (event, payload) =>
    runtime.jiraGetIssue(
      validateIpc(jiraIssueLookupSchema, payload, "jira:issue"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:attachment:content", async (event, payload) =>
    runtime.jiraGetAttachmentImage(
      validateIpc(jiraAttachmentLookupSchema, payload, "jira:attachment:content"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("jira:attachment:save", async (event, payload) =>
    withOperationPromise({ opId: "jira:attachment:save" }, async () => {
      const input = validateIpc(jiraAttachmentLookupSchema, payload, "jira:attachment:save");
      const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
      if (parseRemoteViewerId(windowId))
        throw new Error("Jira attachment saving is available only from the desktop app.");
      const downloaded = await runtime.jiraGetAttachmentBytes(input, windowId);
      if (!(downloaded?.bytes instanceof Uint8Array) || downloaded.bytes.byteLength > 10 * 1024 * 1024)
        throw new Error("Jira attachment exceeds the 10 MiB save limit.");
      const candidateName = path
        .basename(String(downloaded.fileName || "jira-attachment"))
        .replace(/[\\/\0-\x1f]/g, "_")
        .slice(0, 128);
      const fileName =
        candidateName && candidateName !== "." && candidateName !== ".." ? candidateName : "jira-attachment";
      const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
      const result = win
        ? await dialog.showSaveDialog(win, { defaultPath: fileName })
        : await dialog.showSaveDialog({ defaultPath: fileName });
      if (result.canceled || !result.filePath) return { saved: false };
      await writeFile(result.filePath, Buffer.from(downloaded.bytes));
      return { saved: true, filePath: result.filePath };
    }),
  );
  handle("jira:attachment:upload", async (event, payload) =>
    withOperationPromise({ opId: "jira:attachment:upload" }, async () => {
      const input = validateIpc(jiraAttachmentUploadSchema, payload, "jira:attachment:upload");
      const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
      if (parseRemoteViewerId(windowId))
        throw new Error("Jira attachment uploading is available only from the desktop app.");
      const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
      const dialogOptions: import("electron").OpenDialogOptions = {
        properties: ["openFile"],
        title: "Choose an attachment to upload to Jira",
      };
      const picked = win ? await dialog.showOpenDialog(win, dialogOptions) : await dialog.showOpenDialog(dialogOptions);
      if (picked.canceled || !picked.filePaths[0]) return { ok: true, cancelled: true };
      const filePath = picked.filePaths[0];
      const fileInfo = await lstat(filePath);
      if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) throw new Error("Choose a regular file to upload.");
      if (fileInfo.size < 1 || fileInfo.size > 10 * 1024 * 1024)
        throw new Error("Jira attachments must be between 1 byte and 10 MiB.");
      const flags = process.platform === "win32" ? "r" : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;
      const fileHandle = await openFileHandle(filePath, flags);
      let bytes: Buffer;
      try {
        const openedInfo = await fileHandle.stat();
        if (!openedInfo.isFile() || openedInfo.size < 1 || openedInfo.size > 10 * 1024 * 1024)
          throw new Error("Jira attachments must be between 1 byte and 10 MiB.");
        const buffer = Buffer.alloc(10 * 1024 * 1024 + 1);
        let bytesRead = 0;
        while (bytesRead < buffer.byteLength) {
          const chunk = await fileHandle.read(buffer, bytesRead, buffer.byteLength - bytesRead, bytesRead);
          if (!chunk.bytesRead) break;
          bytesRead += chunk.bytesRead;
        }
        if (bytesRead > 10 * 1024 * 1024) throw new Error("Jira attachment exceeds the 10 MiB upload limit.");
        bytes = buffer.subarray(0, bytesRead);
      } finally {
        await fileHandle.close();
      }
      const rawFileName = path
        .basename(filePath)
        .replace(/[\\/\0-\x1f]/g, "_")
        .replace(/[^A-Za-z0-9._ -]/g, "_")
        .slice(0, 128);
      const fileName = /^[A-Za-z0-9]/.test(rawFileName) ? rawFileName : `attachment-${rawFileName}`.slice(0, 128);
      return runtime.jiraUploadAttachment(input, windowId, {
        fileName,
        mediaType: jiraUploadMediaType(fileName),
        bytes: new Uint8Array(bytes),
      });
    }),
  );
  handle("azure:verify-connection", async (event, connection) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "azure:verify-connection" }, () =>
      runtime.verifyAzureConnection(
        validateIpc(azureConnectionSchema, connection, "azure:verify-connection"),
        windowId,
      ),
    );
  });
  handle("azure:save-connection", async (event, connection) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "azure:save-connection" }, () =>
      runtime.saveAzureConnection(validateIpc(azureConnectionSchema, connection, "azure:save-connection"), windowId),
    );
  });
  handle("azure:delete-connection", async (event, connectionId) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "azure:delete-connection" }, () =>
      runtime.deleteAzureConnection(connectionId, windowId),
    );
  });
  handle("azure:refresh", async () =>
    withOperationPromise({ opId: "azure:refresh" }, () => runtime.refreshAzureState()),
  );
  handle("azure:workspace:cleanup-closed-prs", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    const validated = validateIpc(azureClosedPrCleanupSchema, payload, "azure:workspace:cleanup-closed-prs");
    return withOperationPromise(
      { workspaceId: validated.parentWorkspaceId, opId: "azure:workspace:cleanup-closed-prs" },
      () => runtime.cleanupAzureClosedPullRequests(validated.parentWorkspaceId, windowId),
    );
  });
  handle("azure:audit-log:query", async (_event, payload) =>
    withOperationPromise({ opId: "azure:audit-log:query" }, () =>
      runtime.queryAzureAuditLog(validateIpc(azureAuditLogQuerySchema, payload, "azure:audit-log:query")),
    ),
  );
  handle("azure:audit-log:stats", async (_event, payload) =>
    withOperationPromise({ opId: "azure:audit-log:stats" }, () =>
      runtime.getAzureAuditStats(validateIpc(azureAuditLogStatsSchema, payload, "azure:audit-log:stats")),
    ),
  );
  handle("azure:pull-request:seen", async (_event, prKey) =>
    withOperationPromise({ opId: "azure:pull-request:seen" }, () => runtime.markAzurePullRequestSeen(prKey)),
  );
  handle("azure:pull-request:open", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "azure:pull-request:open" }, () =>
      runtime.openAzurePullRequest(validateIpc(openPrSchema, payload, "azure:pull-request:open"), windowId),
    );
  });
  // The five review MUTATIONS below pass the window slot id, exactly like
  // `azure:pull-request:open` and the recovery route already do. Dropping
  // `event` here left `resolveReviewWorkTarget` asking
  // `getViewerActiveWorkspaceId(undefined)`, which falls back to the LEGACY
  // global `activeWorkspaceId` — so in a multi-window / multi-profile session
  // the provider-root stamp could land on another window's workspace, or not
  // happen at all, and `assertPrInViewerProfile` had no caller profile to
  // refuse a foreign PR with (V6 review, §"P1 — desktop Azure/GitHub mutation
  // ztrácí viewer/window kontext").
  handle("azure:pull-request:comment", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "azure:pull-request:comment" }, () =>
      runtime.commentAzurePullRequest(validateIpc(azureCommentSchema, payload, "azure:pull-request:comment"), windowId),
    );
  });
  handle("azure:pull-request:thread-status", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "azure:pull-request:thread-status" }, () =>
      runtime.updateAzureThreadStatus(
        validateIpc(azureThreadStatusSchema, payload, "azure:pull-request:thread-status"),
        windowId,
      ),
    );
  });
  handle("review-bridge:draft-comment:create", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-bridge:draft-comment:create" }, () =>
      runtime.createReviewBridgeDraftComment(
        validateIpc(reviewBridgeDraftCommentSchema, payload, "review-bridge:draft-comment:create"),
        windowId,
      ),
    );
  });
  handle("review-bridge:draft:save", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-bridge:draft:save" }, () =>
      runtime.saveReviewBridgeDraft(
        validateIpc(reviewBridgeDraftSchema, payload, "review-bridge:draft:save"),
        windowId,
      ),
    );
  });
  handle("review-bridge:draft:queue", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-bridge:draft:queue" }, () =>
      runtime.queueReviewBridgeDraft(
        validateIpc(reviewBridgeQueueSchema, payload, "review-bridge:draft:queue"),
        windowId,
      ),
    );
  });
  handle("review-bridge:draft:delete", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-bridge:draft:delete" }, () =>
      runtime.deleteReviewBridgeDraft(
        validateIpc(reviewBridgeDeleteDraftSchema, payload, "review-bridge:draft:delete"),
        windowId,
      ),
    );
  });
  handle("review-bridge:comment:delete", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-bridge:comment:delete" }, () =>
      runtime.deleteReviewBridgeComment(
        validateIpc(reviewBridgeDeleteCommentSchema, payload, "review-bridge:comment:delete"),
        windowId,
      ),
    );
  });
  handle("review-bridge:comment:reply-with-changes", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-bridge:comment:reply-with-changes" }, () =>
      runtime.replyWithCodeChanges(
        validateIpc(reviewBridgeReplyWithChangesSchema, payload, "review-bridge:comment:reply-with-changes"),
        windowId,
      ),
    );
  });
  handle("review-bridge:agent-prompt:save", async (_event, payload) =>
    withOperationPromise({ opId: "review-bridge:agent-prompt:save" }, () =>
      runtime.saveAgentPrompt(validateIpc(agentPromptSaveSchema, payload, "review-bridge:agent-prompt:save")),
    ),
  );
  handle("review-bridge:agent-prompt:delete", async (_event, payload) =>
    withOperationPromise({ opId: "review-bridge:agent-prompt:delete" }, () =>
      runtime.deleteAgentPrompt(validateIpc(agentPromptDeleteSchema, payload, "review-bridge:agent-prompt:delete")),
    ),
  );
  handle("review-bridge:agent-prompt:reset", async () =>
    withOperationPromise({ opId: "review-bridge:agent-prompt:reset" }, () => runtime.resetAgentPrompts()),
  );
  handle("review-bridge:pull-request:sync", async (_event, payload) =>
    withOperationPromise({ opId: "review-bridge:pull-request:sync" }, () =>
      runtime.syncReviewBridgePullRequest(
        validateIpc(reviewBridgeSyncSchema, payload, "review-bridge:pull-request:sync"),
      ),
    ),
  );

  handle("review-bridge:github-inline-review:sync", async (event, payload) =>
    withOperationPromise({ opId: "review-bridge:github-inline-review:sync" }, () =>
      runtime.syncGitHubInlineReview(
        validateIpc(gitHubInlineReviewSyncSchema, payload, "review-bridge:github-inline-review:sync"),
        getWindowIdByWebContentsId?.(event.sender.id) ?? "",
      ),
    ),
  );

  // --- SSH ---
  handle("ssh:hosts:list", async () =>
    withOperationPromise({ opId: "ssh:hosts:list" }, () => runtime["ssh:hosts:list"]()),
  );
  handle("ssh:capabilities:get", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:capabilities:get" }, () => runtime["ssh:capabilities:get"](payload)),
  );
  handle("ssh:hosts:create", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:hosts:create" }, () => runtime["ssh:hosts:create"](payload)),
  );
  handle("ssh:hosts:update", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:hosts:update" }, () => runtime["ssh:hosts:update"](payload)),
  );
  handle("ssh:hosts:delete", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:hosts:delete" }, () => runtime["ssh:hosts:delete"](payload)),
  );
  handle("ssh:hosts:duplicate", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:hosts:duplicate" }, () => runtime["ssh:hosts:duplicate"](payload)),
  );
  handle("ssh:hosts:test", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:hosts:test" }, () => runtime["ssh:hosts:test"](payload)),
  );
  function registerSshOwnerWindowClose(event: Electron.IpcMainInvokeEvent, windowId: string): void {
    if (windowId && !sshTestOwnerDestroyHandlers.has(windowId) && !event.sender.isDestroyed()) {
      const listener = () => {
        sshTestOwnerDestroyHandlers.delete(windowId);
        void runtime.sshTestStopOwner(windowId);
        void runtime.reviewAgentPreparationStopOwner(windowId);
      };
      sshTestOwnerDestroyHandlers.set(windowId, { sender: event.sender, listener });
      event.sender.once("destroyed", listener);
    }
  }
  handle("ssh:test:start", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    registerSshOwnerWindowClose(event, windowId);
    const result = await withOperationPromise({ opId: "ssh:test:start" }, () =>
      runtime.sshTestStart(payload, windowId),
    );
    return result;
  });
  handle("ssh:test:stop", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "ssh:test:stop" }, () => runtime.sshTestStop(payload, windowId));
  });
  handle("ssh:tmux:list", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    registerSshOwnerWindowClose(event, windowId);
    return withOperationPromise({ opId: "ssh:tmux:list" }, () => runtime.sshTmuxList(payload, windowId));
  });
  handle("ssh:tmux:preview", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    registerSshOwnerWindowClose(event, windowId);
    return withOperationPromise({ opId: "ssh:tmux:preview" }, () => runtime.sshTmuxPreview(payload, windowId));
  });
  handle("ssh:tmux:cancel", (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.sshTmuxCancel(payload, windowId);
  });
  handle("ssh:keys:list", async () =>
    withOperationPromise({ opId: "ssh:keys:list" }, () => runtime["ssh:keys:list"]()),
  );
  handle("ssh:keys:import", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:keys:import" }, () => runtime["ssh:keys:import"](payload)),
  );
  handle("ssh:keys:generate", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:keys:generate" }, () => runtime["ssh:keys:generate"](payload)),
  );
  handle("ssh:keys:delete", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:keys:delete" }, () => runtime["ssh:keys:delete"](payload)),
  );
  handle("ssh:keys:rename", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:keys:rename" }, () => runtime["ssh:keys:rename"](payload)),
  );
  handle("ssh:keys:transfer:start", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    registerSshOwnerWindowClose(event, windowId);
    return withOperationPromise({ opId: "ssh:keys:transfer:start" }, () =>
      runtime.sshKeysTransferStart(payload, windowId),
    );
  });
  handle("ssh:keys:transfer:stop", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "ssh:keys:transfer:stop" }, () =>
      runtime.sshKeysTransferStop(payload, windowId),
    );
  });
  handle("ssh:certs:list", async () =>
    withOperationPromise({ opId: "ssh:certs:list" }, () => runtime["ssh:certs:list"]()),
  );
  handle("ssh:certs:import", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:certs:import" }, () => runtime["ssh:certs:import"](payload)),
  );
  handle("ssh:certs:delete", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:certs:delete" }, () => runtime["ssh:certs:delete"](payload)),
  );
  handle("ssh:auth:answer", async (event, payload) => {
    assertSshTestOwner(event, payload);
    return withOperationPromise({ opId: "ssh:auth:answer" }, () => runtime["ssh:auth:answer"](payload));
  });
  handle("ssh:auth:cancel", async (event, payload) => {
    assertSshTestOwner(event, payload);
    return withOperationPromise({ opId: "ssh:auth:cancel" }, () => runtime["ssh:auth:cancel"](payload));
  });
  handle("ssh:host-key:accept", async (event, payload) => {
    assertSshTestOwner(event, payload);
    return withOperationPromise({ opId: "ssh:host-key:accept" }, () => runtime["ssh:host-key:accept"](payload));
  });
  handle("ssh:host-key:reject", async (event, payload) => {
    assertSshTestOwner(event, payload);
    return withOperationPromise({ opId: "ssh:host-key:reject" }, () => runtime["ssh:host-key:reject"](payload));
  });
  handle("ssh:config:preview", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:config:preview" }, () => runtime["ssh:config:preview"](payload)),
  );
  handle("ssh:config:import", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:config:import" }, () => runtime["ssh:config:import"](payload)),
  );
  handle("ssh:known-hosts:import", async (_event, payload) =>
    withOperationPromise({ opId: "ssh:known-hosts:import" }, () => runtime["ssh:known-hosts:import"](payload)),
  );
  handle("azure:pull-request:vote", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "azure:pull-request:vote" }, () =>
      runtime.voteAzurePullRequest(validateIpc(azureVoteSchema, payload, "azure:pull-request:vote"), windowId),
    );
  });
  // Starts a review Git operation and answers at once; the outcome arrives as
  // `review-git:operation` (and in the payload's `reviewGit`).
  handle("review-git:start", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-git:start" }, () =>
      runtime.startReviewGitOperation(validateIpc(reviewGitStartSchema, payload, "review-git:start"), windowId),
    );
  });
  // SSH file browser and transfers. A transfer start answers at once; the outcome arrives as
  // `ssh-file:transfer-finished` (and in the payload's `sshFileTransfers`). A failure crosses IPC as a coded value.
  const sshFileViewerId = (event: Electron.IpcMainInvokeEvent) => getWindowIdByWebContentsId?.(event.sender.id) ?? "";
  handle("ssh-file:realpath", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:realpath" }, () => runtime.sshFileRealpath(payload, sshFileViewerId(event))),
  );
  handle("ssh-file:list", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:list" }, () => runtime.sshFileList(payload, sshFileViewerId(event))),
  );
  handle("ssh-file:preview", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:preview" }, () => runtime.sshFilePreview(payload, sshFileViewerId(event))),
  );
  handle("ssh-file:save-text", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:save-text" }, () =>
      runtime.sshFileSaveText(payload, sshFileViewerId(event)),
    ),
  );
  handle("ssh-file:mkdir", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:mkdir" }, () => runtime.sshFileMkdir(payload, sshFileViewerId(event))),
  );
  handle("ssh-file:paste-image", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:paste-image" }, () =>
      runtime.sshFilePasteImage(payload, sshFileViewerId(event)),
    ),
  );
  handle("ssh-file:rename", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:rename" }, () => runtime.sshFileRename(payload, sshFileViewerId(event))),
  );
  handle("ssh-file:delete", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:delete" }, () => runtime.sshFileDelete(payload, sshFileViewerId(event))),
  );
  handle("ssh-file:upload", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:upload" }, () => runtime.sshFileUpload(payload, sshFileViewerId(event))),
  );
  handle("ssh-file:download", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:download" }, () => runtime.sshFileDownload(payload, sshFileViewerId(event))),
  );
  handle("ssh-file:commander-copy", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:commander-copy" }, async () => {
      const input = validateIpc(commanderSftpCopySchema, payload, "ssh-file:commander-copy");
      const { sender } = event;
      const workspace = localWorkspace(sender);
      const grant = currentGrant(sender);
      if (
        !workspace ||
        workspace.id !== input.workspaceId ||
        (input.localRoot !== workspace.cwd && input.localRoot !== grant?.root)
      ) {
        throw new SshFileError("outside-roots", "Choose a folder in the current local Commander workspace.");
      }
      if (
        path.isAbsolute(input.localDirectory) ||
        input.localDirectory.includes("\0") ||
        !path.posix.isAbsolute(input.remoteDirectory) ||
        input.remoteDirectory.includes("\0") ||
        !input.names.every((name) => isSafeLocalName(name))
      ) {
        throw new SshFileError("io", "Invalid folder or file name.");
      }
      const root = path.resolve(input.localRoot);
      const directory = path.resolve(root, input.localDirectory);
      const usesGrant = input.localRoot !== workspace.cwd;
      const scope = commanderScope(workspace);
      const local = await createCommanderLocalPolicy(root, usesGrant, () => {
        const active = localWorkspace(sender);
        return Boolean(active && commanderScope(active) === scope && (!usesGrant || currentGrant(sender) === grant));
      });
      await local.assertWritableDir(directory);
      return runtime.commanderSftpCopy(input, sshFileViewerId(event), directory, local);
    }),
  );
  handle("ssh-file:transfer-cancel", async (event, payload) =>
    withOperationPromise({ opId: "ssh-file:transfer-cancel" }, () =>
      runtime.sshFileTransferCancel(payload, sshFileViewerId(event)),
    ),
  );
  handle("review-pr-action:prepare", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-pr-action:prepare" }, () =>
      runtime.prepareReviewPrAction(
        validateIpc(prepareReviewPrActionSchema, payload, "review-pr-action:prepare"),
        windowId,
      ),
    );
  });
  handle("review-pr-action:confirm", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review-pr-action:confirm" }, () =>
      runtime.confirmReviewPrAction(
        validateIpc(reviewPrActionConfirmSchema, payload, "review-pr-action:confirm"),
        windowId,
      ),
    );
  });
  handle("review:start", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "review:start" }, () =>
      runtime.startPullRequestReview(validateIpc(startPullRequestReviewSchema, payload, "review:start"), windowId),
    );
  });
  handle(TRUST_REVIEW_FOLDER_CHANNEL, async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.trustReviewFolder(
      validateIpc(trustReviewFolderSchema, payload, TRUST_REVIEW_FOLDER_CHANNEL),
      windowId || undefined,
    );
  });
  handle("review:agent-prepare", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    registerSshOwnerWindowClose(event, windowId);
    return withOperationPromise({ opId: "review:agent-prepare" }, () =>
      runtime.startReviewAgentPreparation(
        validateIpc(startReviewAgentPreparationSchema, payload, "review:agent-prepare"),
        windowId,
      ),
    );
  });
  handle("review:agent-prepare:stop", async (event, payload) => {
    const ownerWindowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    if (!ownerWindowId) throw new Error("Review setup client is unavailable.");
    return runtime.stopReviewAgentPreparation(
      validateIpc(reviewAgentPreparationStopSchema, payload, "review:agent-prepare:stop"),
      ownerWindowId,
    );
  });
  handle("azure:create-pull-request", async (_event, payload) =>
    withOperationPromise({ opId: "azure:create-pull-request" }, () =>
      runtime.azureCreatePullRequest(validateIpc(gitPayloadSchema, payload, "azure:create-pull-request")),
    ),
  );
  handle("azure:list-remote-branches", async (_event, payload) =>
    withOperationPromise({ opId: "azure:list-remote-branches" }, () =>
      runtime.azureListRemoteBranches(validateIpc(gitPayloadSchema, payload, "azure:list-remote-branches")),
    ),
  );
  handle("azure:quickfix:list-projects", async (_event, payload) =>
    withOperationPromise({ opId: "azure:quickfix:list-projects" }, () =>
      runtime.azureQuickFixListProjects(
        validateIpc(quickFixListProjectsSchema, payload, "azure:quickfix:list-projects"),
      ),
    ),
  );
  handle("azure:quickfix:list-repositories", async (_event, payload) =>
    withOperationPromise({ opId: "azure:quickfix:list-repositories" }, () =>
      runtime.azureQuickFixListRepositories(
        validateIpc(quickFixListRepositoriesSchema, payload, "azure:quickfix:list-repositories"),
      ),
    ),
  );
  handle("azure:quickfix:list-branches", async (_event, payload) =>
    withOperationPromise({ opId: "azure:quickfix:list-branches" }, () =>
      runtime.azureQuickFixListBranches(
        validateIpc(quickFixListBranchesSchema, payload, "azure:quickfix:list-branches"),
      ),
    ),
  );
  handle("azure:quickfix:create", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "azure:quickfix:create" }, () =>
      runtime.azureQuickFixCreate(validateIpc(quickFixCreateSchema, payload, "azure:quickfix:create"), windowId),
    );
  });
  handle("azure:rerun-check", async (_event, prKey, checkItem) =>
    withOperationPromise({ opId: "azure:rerun-check" }, async () => {
      const validated = validateIpc(rerunCheckSchema, { prKey, checkItem }, "azure:rerun-check");
      return runtime.rerunAzureCheck(validated.prKey, validated.checkItem);
    }),
  );
  handle("azure:pipelines:list", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:list" }, () =>
      runtime.listAzurePipelines(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:list")),
    ),
  );
  handle("azure:pipelines:runs", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:runs" }, () =>
      runtime.listAzurePipelineRuns(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:runs")),
    ),
  );
  handle("azure:pipelines:run-seed", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:run-seed" }, () =>
      runtime.getAzurePipelineRunSeed(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:run-seed")),
    ),
  );
  handle("azure:pipelines:run-parameters", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:run-parameters" }, () =>
      runtime.getAzurePipelineRunParameters(
        validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:run-parameters"),
      ),
    ),
  );
  handle("azure:pipelines:refs", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:refs" }, () =>
      runtime.getAzurePipelineRefs(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:refs")),
    ),
  );
  handle("azure:pipelines:commits", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:commits" }, () =>
      runtime.getAzurePipelineCommits(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:commits")),
    ),
  );
  handle("azure:pipelines:run", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:run" }, () =>
      runtime.runAzurePipeline(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:run")),
    ),
  );
  handle("azure:pipelines:run-status", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:run-status" }, () =>
      runtime.getAzurePipelineRunStatus(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:run-status")),
    ),
  );
  handle("azure:pipelines:cancel", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:cancel" }, () =>
      runtime.cancelAzureBuild(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:cancel")),
    ),
  );
  handle("azure:pipelines:build-log", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:build-log" }, () =>
      runtime.getAzureBuildLog(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:build-log")),
    ),
  );
  handle("azure:pipelines:run-detail", async (_event, payload) =>
    withOperationPromise({ opId: "azure:pipelines:run-detail" }, () =>
      runtime.getAzurePipelineRunDetail(validateIpc(azurePipelinePayloadSchema, payload, "azure:pipelines:run-detail")),
    ),
  );
  handle(START_PIPELINE_AGENT_CHANNEL, async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: START_PIPELINE_AGENT_CHANNEL }, () =>
      runtime.startPipelineAgent(
        validateIpc(startPipelineAgentSchema, payload, START_PIPELINE_AGENT_CHANNEL),
        windowId,
      ),
    );
  });
  handle(START_AGENT_HANDOFF_CHANNEL, async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: START_AGENT_HANDOFF_CHANNEL }, () =>
      runtime.startAgentHandoff(validateIpc(startAgentHandoffSchema, payload, START_AGENT_HANDOFF_CHANNEL), windowId),
    );
  });
  handle(AGENT_HANDOFF_OPTIONS_CHANNEL, async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: AGENT_HANDOFF_OPTIONS_CHANNEL }, () =>
      runtime.getAgentHandoffOptions(
        validateIpc(agentHandoffOptionsSchema, payload, AGENT_HANDOFF_OPTIONS_CHANNEL),
        windowId,
      ),
    );
  });
  handle(START_JIRA_DEVELOPMENT_CHANNEL, async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: START_JIRA_DEVELOPMENT_CHANNEL }, () =>
      runtime.startJiraDevelopment(
        validateIpc(startJiraDevelopmentSchema, payload, START_JIRA_DEVELOPMENT_CHANNEL),
        windowId,
      ),
    );
  });

  // --- GitHub ---
  handle("github:verify-connection", async (event, connection) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "github:verify-connection" }, () =>
      runtime.verifyGitHubConnection(
        validateIpc(githubConnectionSchema, connection, "github:verify-connection"),
        windowId,
      ),
    );
  });
  handle("github:save-connection", async (event, connection) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "github:save-connection" }, () =>
      runtime.saveGitHubConnection(validateIpc(githubConnectionSchema, connection, "github:save-connection"), windowId),
    );
  });
  handle("github:delete-connection", async (event, connectionId) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "github:delete-connection" }, () =>
      runtime.deleteGitHubConnection(connectionId, windowId),
    );
  });
  handle("github:refresh", async () =>
    withOperationPromise({ opId: "github:refresh" }, () => runtime.refreshGitHubState()),
  );
  handle("approvals:audit-log:query", async (_event, payload) =>
    withOperationPromise({ opId: "approvals:audit-log:query" }, () =>
      runtime.queryApprovalAuditLog(validateIpc(approvalAuditLogQuerySchema, payload, "approvals:audit-log:query")),
    ),
  );
  // Desktop only, on purpose: remote-server.ts registers no counterpart. A
  // remote client may read this trail but never erase it.
  handle("approvals:audit-log:delete", async (_event, payload) =>
    withOperationPromise({ opId: "approvals:audit-log:delete" }, () =>
      runtime.deleteApprovalAuditEntries(
        validateIpc(approvalAuditLogDeleteSchema, payload, "approvals:audit-log:delete"),
      ),
    ),
  );
  // Desktop only: a failed operation keeps its record (and its idempotency key) until a person drops it.
  handle("operation:discard", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "operation:discard" }, () =>
      runtime.discardOperation(validateIpc(operationDiscardSchema, payload, "operation:discard").operationId, windowId),
    );
  });
  handle("approvals:audit-log:stats", async (_event, payload) =>
    withOperationPromise({ opId: "approvals:audit-log:stats" }, () =>
      runtime.getApprovalAuditStats(validateIpc(approvalAuditLogStatsSchema, payload, "approvals:audit-log:stats")),
    ),
  );
  handle("github:audit-log:query", async (_event, payload) =>
    withOperationPromise({ opId: "github:audit-log:query" }, () =>
      runtime.queryGitHubAuditLog(validateIpc(githubAuditLogQuerySchema, payload, "github:audit-log:query")),
    ),
  );
  handle("github:audit-log:stats", async (_event, payload) =>
    withOperationPromise({ opId: "github:audit-log:stats" }, () =>
      runtime.getGitHubAuditStats(validateIpc(githubAuditLogStatsSchema, payload, "github:audit-log:stats")),
    ),
  );
  handle("github:pull-request:seen", async (_event, prKey) =>
    withOperationPromise({ opId: "github:pull-request:seen" }, () => runtime.markGitHubPullRequestSeen(prKey)),
  );
  handle("github:pull-request:open", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "github:pull-request:open" }, () =>
      runtime.openGitHubPullRequest(validateIpc(openPrSchema, payload, "github:pull-request:open"), windowId),
    );
  });
  handle("github:pull-request:comment", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "github:pull-request:comment" }, () =>
      runtime.commentGitHubPullRequest(
        validateIpc(githubCommentSchema, payload, "github:pull-request:comment"),
        windowId,
      ),
    );
  });
  handle("github:pull-request:review", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "github:pull-request:review" }, () =>
      runtime.submitGitHubPullRequestReview(
        validateIpc(githubReviewSchema, payload, "github:pull-request:review"),
        windowId,
      ),
    );
  });
  handle("github:actions-catalog", async (event, payload) =>
    runtime.getGitHubActionsCatalog(
      validateIpc(gitHubActionsCatalogSchema, payload, "github:actions-catalog"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("github:pull-request-search", async (event, payload) =>
    runtime.searchGitHubPullRequests(payload, getWindowIdByWebContentsId?.(event.sender.id)),
  );
  handle("github:closed-pull-requests", async (event, payload) =>
    runtime.listGitHubClosedPullRequests(payload, getWindowIdByWebContentsId?.(event.sender.id)),
  );
  handle("github:pull-request-lookup", async (event, payload) =>
    runtime.lookupGitHubPullRequest(
      validateIpc(githubPullRequestLookupSchema, payload, "github:pull-request-lookup"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:pull-request-follow", async (event, payload) =>
    runtime.setGitHubPullRequestFollow(payload, getWindowIdByWebContentsId?.(event.sender.id)),
  );
  handle("github:project-board", async (event, payload) =>
    runtime.getGitHubProjectBoard(
      validateIpc(githubProjectBoardSchema, payload, "github:project-board"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:project-field-change", async (event, payload) =>
    runtime.setGitHubProjectCardField(
      validateIpc(githubProjectFieldChangeSchema, payload, "github:project-field-change"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:project-manage", async (event, payload) =>
    runtime.manageGitHubProject(
      validateIpc(githubProjectManageSchema, payload, "github:project-manage"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-state-change", async (event, payload) =>
    runtime.updateGitHubIssue(
      validateIpc(githubIssueStateChangeSchema, payload, "github:issue-state-change"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-update", async (event, payload) =>
    runtime.updateGitHubIssue(
      validateIpc(githubIssueUpdateSchema, payload, "github:issue-update"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-status-change", async (event, payload) =>
    runtime.setGitHubIssueStatus(
      validateIpc(githubIssueStatusChangeSchema, payload, "github:issue-status-change"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-create", async (event, payload) =>
    runtime.createGitHubIssue(
      validateIpc(githubIssueCreateSchema, payload, "github:issue-create"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:cli-status", async (event, payload) =>
    runtime.getGitHubCliStatus(
      validateIpc(githubCliStatusSchema, payload, "github:cli-status"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-attachments-add", async (event, payload) =>
    runtime.addGitHubIssueAttachments(
      validateIpc(githubIssueAddAttachmentsSchema, payload, "github:issue-attachments-add"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-attachment", async (event, payload) =>
    runtime.getGitHubIssueAttachment(
      validateIpc(githubIssueAttachmentSchema, payload, "github:issue-attachment"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-link", async (event, payload) =>
    runtime.linkGitHubIssue(
      validateIpc(githubIssueLinkSchema, payload, "github:issue-link"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-unlink", async (event, payload) =>
    runtime.unlinkGitHubIssue(
      validateIpc(githubIssueUnlinkSchema, payload, "github:issue-unlink"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-search", async (event, payload) =>
    runtime.searchGitHubIssues(
      validateIpc(githubIssueSearchSchema, payload, "github:issue-search"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:issue-filter-options", async (event, payload) =>
    runtime.githubIssueFilterOptions(
      validateIpc(githubIssueFilterOptionsSchema, payload, "github:issue-filter-options"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:file-viewed", async (event, payload) =>
    runtime.setGitHubFileViewed(
      validateIpc(githubFileViewedSchema, payload, "github:file-viewed"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:comment-reaction", async (event, payload) =>
    runtime.setGitHubCommentReaction(
      validateIpc(gitHubCommentReactionSchema, payload, "github:comment-reaction"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:review-thread-resolution", async (event, payload) =>
    runtime.setGitHubReviewThreadResolved(
      validateIpc(githubReviewThreadResolutionSchema, payload, "github:review-thread-resolution"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  const githubReadRequests = new Map<string, AbortController>();
  async function runGitHubReadWithCancellation<T>(
    event: Electron.IpcMainInvokeEvent,
    requestId: string | undefined,
    read: (signal?: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (!requestId) return read();
    const key = `${event.sender.id}:${requestId}`;
    if (githubReadRequests.has(key)) throw new Error("This GitHub request is already in progress.");
    const controller = new AbortController();
    const abort = () => controller.abort();
    githubReadRequests.set(key, controller);
    event.sender.once("destroyed", abort);
    try {
      return await read(controller.signal);
    } finally {
      githubReadRequests.delete(key);
      event.sender.removeListener("destroyed", abort);
    }
  }

  handle("github:review-history", async (event, payload) => {
    const input = validateIpc(gitHubReviewHistorySchema, payload, "github:review-history");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    return runGitHubReadWithCancellation(event, input.requestId, (signal) =>
      runtime.getGitHubReviewHistory(input, windowId, signal),
    );
  });
  handle("gitlab:review-history", async (event, payload) => {
    const input = validateIpc(gitLabReviewHistorySchema, payload, "gitlab:review-history");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    return runtime.getGitLabReviewHistory(input, windowId);
  });
  handle("github:check-detail", async (event, payload) => {
    const input = validateIpc(githubCheckDetailSchema, payload, "github:check-detail");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    return runGitHubReadWithCancellation(event, input.requestId, (signal) =>
      runtime.getGitHubCheckDetail(input, windowId, signal),
    );
  });
  handle("github:actions-command", async (event, payload) =>
    runtime.runGitHubActionsCommand(
      validateIpc(gitHubActionsCommandSchema, payload, "github:actions-command"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("github:actions-job-log", async (event, payload) => {
    const input = validateIpc(gitHubActionsJobLogSchema, payload, "github:actions-job-log");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    return runGitHubReadWithCancellation(event, input.requestId, (signal) =>
      runtime.getGitHubActionsJobLog(input, windowId, signal),
    );
  });
  handle("github:cancel-check-detail", async (event, requestId: unknown) => {
    if (typeof requestId === "string" && requestId.length === 36) {
      githubReadRequests.get(`${event.sender.id}:${requestId}`)?.abort();
    }
  });
  handle("github:rerun-check", async (event, prKey, checkItem) =>
    withOperationPromise({ opId: "github:rerun-check" }, async () => {
      const validated = validateIpc(rerunCheckSchema, { prKey, checkItem }, "github:rerun-check");
      return runtime.rerunGitHubCheck(
        validated.prKey,
        validated.checkItem,
        getWindowIdByWebContentsId?.(event.sender.id),
      );
    }),
  );
  handle("github:workspace-pull-request", async (event, payload) =>
    runtime.changeGitHubWorkspacePullRequest(payload, getWindowIdByWebContentsId?.(event.sender.id)),
  );
  handle("github:pull-request-template", async (event, payload) =>
    runtime.githubGetPullRequestTemplate(payload, getWindowIdByWebContentsId?.(event.sender.id)),
  );
  handle("github:pull-request-labels", async (event, payload) =>
    runtime.githubUpdatePullRequestLabels(payload, getWindowIdByWebContentsId?.(event.sender.id)),
  );
  handle("github:pull-request-assignees", async (event, payload) =>
    runtime.githubUpdatePullRequestAssignees(payload, getWindowIdByWebContentsId?.(event.sender.id)),
  );
  handle("github:pull-request-request-reviewer", async (event, payload) =>
    runtime.githubRequestPullRequestReviewer(payload, getWindowIdByWebContentsId?.(event.sender.id)),
  );
  handle("github:list-remote-branches", async (_event, payload) =>
    withOperationPromise({ opId: "github:list-remote-branches" }, () =>
      runtime.githubListRemoteBranches(
        validateIpc(gitPayloadSchema, payload, "github:list-remote-branches"),
        getWindowIdByWebContentsId?.(_event.sender.id),
      ),
    ),
  );
  handle("github:retry-stack-registration", async (event, payload) =>
    withOperationPromise({ opId: "github:retry-stack-registration" }, () =>
      runtime.retryGitHubStackRegistration(
        validateIpc(githubStackRegistrationRetrySchema, payload, "github:retry-stack-registration"),
        getWindowIdByWebContentsId?.(event.sender.id),
      ),
    ),
  );
  handle("github:preview-stack-base", async (event, payload) =>
    withOperationPromise({ opId: "github:preview-stack-base" }, () =>
      runtime.previewGitHubStackBase(
        validateIpc(githubStackBasePreviewSchema, payload, "github:preview-stack-base"),
        getWindowIdByWebContentsId?.(event.sender.id),
      ),
    ),
  );
  handle("github:create-pull-request", async (_event, payload) =>
    withOperationPromise({ opId: "github:create-pull-request" }, () =>
      runtime.githubCreatePullRequest(
        validateIpc(gitPayloadSchema, payload, "github:create-pull-request"),
        getWindowIdByWebContentsId?.(_event.sender.id),
      ),
    ),
  );
  handle("github:quickfix:list-repos", async (_event, payload) =>
    withOperationPromise({ opId: "github:quickfix:list-repos" }, () =>
      runtime.githubQuickFixListRepos(
        validateIpc(githubQuickFixListReposSchema, payload, "github:quickfix:list-repos"),
      ),
    ),
  );
  handle("github:quickfix:list-branches", async (_event, payload) =>
    withOperationPromise({ opId: "github:quickfix:list-branches" }, () =>
      runtime.githubQuickFixListBranches(
        validateIpc(githubQuickFixListBranchesSchema, payload, "github:quickfix:list-branches"),
      ),
    ),
  );
  handle("github:quickfix:create", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "github:quickfix:create" }, () =>
      runtime.githubQuickFixCreate(
        validateIpc(githubQuickFixCreateSchema, payload, "github:quickfix:create"),
        windowId,
      ),
    );
  });

  handle("gitea:verify-connection", (event, input) =>
    runtime.verifyGiteaConnection(
      validateIpc(giteaConnectionSchema, input, "gitea:verify-connection"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("gitea:save-connection", (event, input) =>
    runtime.saveGiteaConnection(
      validateIpc(giteaConnectionSchema, input, "gitea:save-connection"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("gitea:delete-connection", (event, id) =>
    runtime.deleteGiteaConnection(
      validateIpc(gitlabIdSchema, id, "gitea:delete-connection"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("gitea:request", (event, input) =>
    runtime.giteaRequest(
      validateIpc(giteaRequestSchema, input, "gitea:request"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );

  // --- GitLab ---
  handle("gitlab:verify-connection", async (event, connection) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:verify-connection" }, () =>
      runtime.verifyGitLabConnection(
        validateIpc(gitlabConnectionSchema, connection, "gitlab:verify-connection"),
        windowId,
      ),
    );
  });
  handle("gitlab:save-connection", async (event, connection) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:save-connection" }, () =>
      runtime.saveGitLabConnection(validateIpc(gitlabConnectionSchema, connection, "gitlab:save-connection"), windowId),
    );
  });
  handle("gitlab:delete-connection", async (event, connectionId) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:delete-connection" }, () =>
      runtime.deleteGitLabConnection(validateIpc(gitlabIdSchema, connectionId, "gitlab:delete-connection"), windowId),
    );
  });
  handle("gitlab:refresh", async () =>
    withOperationPromise({ opId: "gitlab:refresh" }, () => runtime.refreshGitLabState()),
  );
  handle("gitlab:audit-log:query", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:audit-log:query" }, () =>
      runtime.queryGitLabAuditLog(validateIpc(gitlabAuditLogQuerySchema, payload, "gitlab:audit-log:query"), windowId),
    );
  });
  handle("gitlab:audit-log:stats", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:audit-log:stats" }, () =>
      runtime.getGitLabAuditStats(validateIpc(gitlabAuditLogStatsSchema, payload, "gitlab:audit-log:stats"), windowId),
    );
  });
  handle("gitlab:pull-request:seen", async (event, prKey) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:pull-request:seen" }, () =>
      runtime.markGitLabPullRequestSeen(validateIpc(gitlabIdSchema, prKey, "gitlab:pull-request:seen"), windowId),
    );
  });
  handle("gitlab:pull-request:open", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:pull-request:open" }, () =>
      runtime.openGitLabPullRequest(validateIpc(openPrSchema, payload, "gitlab:pull-request:open"), windowId),
    );
  });
  handle("gitlab:pull-request:open-by-reference", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:pull-request:open-by-reference" }, () =>
      runtime.openGitLabPullRequestByReference(
        validateIpc(gitlabOpenByReferenceSchema, payload, "gitlab:pull-request:open-by-reference"),
        windowId,
      ),
    );
  });
  handle("gitlab:pull-request:follow", async (event, payload) =>
    runtime.setGitLabMergeRequestFollow(
      validateIpc(gitlabMergeRequestFollowSchema, payload, "gitlab:pull-request:follow"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("gitlab:pull-request:search", async (event, payload) =>
    runtime.searchGitLabMergeRequests(
      validateIpc(gitlabMergeRequestSearchSchema, payload, "gitlab:pull-request:search"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("gitlab:pull-request:lookup", async (event, payload) =>
    runtime.lookupGitLabMergeRequest(
      validateIpc(gitlabMergeRequestLookupSchema, payload, "gitlab:pull-request:lookup"),
      getWindowIdByWebContentsId?.(event.sender.id),
    ),
  );
  handle("gitlab:pull-request:comment", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:pull-request:comment" }, () =>
      runtime.commentGitLabPullRequest(
        validateIpc(gitlabCommentSchema, payload, "gitlab:pull-request:comment"),
        windowId,
      ),
    );
  });
  handle("gitlab:pull-request:thread-status", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:pull-request:thread-status" }, () =>
      runtime.updateGitLabThreadStatus(
        validateIpc(gitlabThreadStatusSchema, payload, "gitlab:pull-request:thread-status"),
        windowId,
      ),
    );
  });
  handle("gitlab:pull-request:review-decision", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:pull-request:review-decision" }, () =>
      runtime.setGitLabReviewDecision(
        validateIpc(gitlabReviewDecisionSchema, payload, "gitlab:pull-request:review-decision"),
        windowId,
      ),
    );
  });
  handle("gitlab:rerun-check", async (event, prKey, checkItem) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:rerun-check" }, async () => {
      const validated = validateIpc(rerunCheckSchema, { prKey, checkItem }, "gitlab:rerun-check");
      return runtime.rerunGitLabCheck(validated.prKey, validated.checkItem, windowId);
    });
  });
  handle("gitlab:cancel-check", async (event, prKey, checkItem) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:cancel-check" }, async () => {
      const validated = validateIpc(rerunCheckSchema, { prKey, checkItem }, "gitlab:cancel-check");
      return runtime.cancelGitLabCheck(validated.prKey, validated.checkItem, windowId);
    });
  });
  handle("gitlab:job-log", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:job-log" }, () =>
      runtime.readGitLabJobLog(validateIpc(gitlabJobLogSchema, payload, "gitlab:job-log"), windowId),
    );
  });
  handle("gitlab:project-pipelines:list", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:project-pipelines:list" }, () =>
      runtime.listGitLabProjectPipelines(
        validateIpc(gitLabProjectPipelinesListSchema, payload, "gitlab:project-pipelines:list"),
        windowId,
      ),
    );
  });
  handle("gitlab:project-pipelines:projects", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:project-pipelines:projects" }, () =>
      runtime.listGitLabProjectPipelineProjects(
        validateIpc(gitLabProjectPipelineProjectsSchema, payload, "gitlab:project-pipelines:projects"),
        windowId,
      ),
    );
  });
  handle("gitlab:project-pipelines:detail", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:project-pipelines:detail" }, () =>
      runtime.getGitLabProjectPipeline(
        validateIpc(gitLabProjectPipelineSchema, payload, "gitlab:project-pipelines:detail"),
        windowId,
      ),
    );
  });
  handle("gitlab:project-pipelines:refs", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:project-pipelines:refs" }, () =>
      runtime.listGitLabProjectPipelineRefs(
        validateIpc(gitLabProjectPipelineRefsSchema, payload, "gitlab:project-pipelines:refs"),
        windowId,
      ),
    );
  });
  handle("gitlab:project-pipelines:job-log", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:project-pipelines:job-log" }, () =>
      runtime.readGitLabProjectJobLog(
        validateIpc(gitLabProjectJobLogSchema, payload, "gitlab:project-pipelines:job-log"),
        windowId,
      ),
    );
  });
  handle("gitlab:project-pipelines:run", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:project-pipelines:run" }, () =>
      runtime.runGitLabProjectPipeline(
        validateIpc(gitLabRunProjectPipelineSchema, payload, "gitlab:project-pipelines:run"),
        windowId,
      ),
    );
  });
  handle("gitlab:project-pipelines:retry", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:project-pipelines:retry" }, () =>
      runtime.retryGitLabProjectPipeline(
        validateIpc(gitLabProjectPipelineActionSchema, payload, "gitlab:project-pipelines:retry"),
        windowId,
      ),
    );
  });
  handle("gitlab:project-pipelines:cancel", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:project-pipelines:cancel" }, () =>
      runtime.cancelGitLabProjectPipeline(
        validateIpc(gitLabProjectPipelineActionSchema, payload, "gitlab:project-pipelines:cancel"),
        windowId,
      ),
    );
  });
  handle("gitlab:list-issue-projects", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.listGitLabIssueProjects(
      validateIpc(gitLabIssueProjectsSchema, payload, "gitlab:list-issue-projects"),
      windowId,
    );
  });
  handle("gitlab:list-issue-assignees", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.listGitLabIssueAssignees(
      validateIpc(gitLabIssueAssigneesSchema, payload, "gitlab:list-issue-assignees"),
      windowId,
    );
  });
  handle("gitlab:search-issues", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.searchGitLabIssues(validateIpc(gitLabIssueSearchSchema, payload, "gitlab:search-issues"), windowId);
  });
  handle("gitlab:get-issue-detail", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.getGitLabIssueDetail(
      validateIpc(gitLabIssueRefSchema, payload, "gitlab:get-issue-detail"),
      windowId,
    );
  });
  handle("gitlab:create-issue", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.createGitLabIssue(validateIpc(gitLabIssueCreateSchema, payload, "gitlab:create-issue"), windowId);
  });
  handle("gitlab:update-issue", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.updateGitLabIssue(validateIpc(gitLabIssueUpdateSchema, payload, "gitlab:update-issue"), windowId);
  });
  handle("gitlab:comment-issue", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.commentGitLabIssue(validateIpc(gitLabIssueCommentSchema, payload, "gitlab:comment-issue"), windowId);
  });
  handle("gitlab:upload-issue-attachment", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.uploadGitLabIssueAttachment(
      validateIpc(gitLabIssueAttachmentUploadSchema, payload, "gitlab:upload-issue-attachment"),
      windowId,
    );
  });
  handle("gitlab:set-issue-status", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.setGitLabIssueStatus(
      validateIpc(gitLabIssueStatusSchema, payload, "gitlab:set-issue-status"),
      windowId,
    );
  });
  handle("gitlab:issue-link-workspace", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.linkGitLabIssueToWorkspace(
      validateIpc(gitLabIssueWorkspaceLinkSchema, payload, "gitlab:issue-link-workspace"),
      windowId,
    );
  });
  handle("gitlab:issue-unlink-workspace", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.unlinkGitLabIssueFromWorkspace(
      validateIpc(gitLabIssueWorkspaceUnlinkSchema, payload, "gitlab:issue-unlink-workspace"),
      windowId,
    );
  });
  handle("gitlab:list-remote-branches", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:list-remote-branches" }, () =>
      runtime.gitlabListRemoteBranches(validateIpc(gitPayloadSchema, payload, "gitlab:list-remote-branches"), windowId),
    );
  });
  handle("gitlab:create-pull-request", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:create-pull-request" }, () =>
      runtime.gitlabCreatePullRequest(validateIpc(gitPayloadSchema, payload, "gitlab:create-pull-request"), windowId),
    );
  });
  handle("gitlab:quickfix:list-repos", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:quickfix:list-repos" }, () =>
      runtime.gitlabQuickFixListRepos(
        validateIpc(gitlabQuickFixListReposSchema, payload, "gitlab:quickfix:list-repos"),
        windowId,
      ),
    );
  });
  handle("gitlab:quickfix:list-branches", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:quickfix:list-branches" }, () =>
      runtime.gitlabQuickFixListBranches(
        validateIpc(gitlabQuickFixListBranchesSchema, payload, "gitlab:quickfix:list-branches"),
        windowId,
      ),
    );
  });
  handle("gitlab:quickfix:create", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "gitlab:quickfix:create" }, () =>
      runtime.gitlabQuickFixCreate(
        validateIpc(gitlabQuickFixCreateSchema, payload, "gitlab:quickfix:create"),
        windowId,
      ),
    );
  });
  handle("git:provider-for-remote", async (event, payload) => {
    // The window decides which profile's connections are searched (the viewer-profile check in the runtime).
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "git:provider-for-remote" }, async () =>
      runtime.gitProviderForRemote(
        validateIpc(gitProviderForRemoteSchema, payload, "git:provider-for-remote"),
        windowId,
      ),
    );
  });

  handle("telegram:verify-connection", async (event, connection) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "telegram:verify-connection" }, () =>
      runtime.verifyTelegramConnection(
        validateIpc(telegramConnectionSchema, connection, "telegram:verify-connection"),
        windowId,
      ),
    );
  });
  handle("telegram:detect-chats", async (event, connection) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "telegram:detect-chats" }, () =>
      runtime.detectTelegramChats(validateIpc(telegramConnectionSchema, connection, "telegram:detect-chats"), windowId),
    );
  });
  handle("telegram:update-preferences", (event, preferences) =>
    runtime.updateTelegramPreferences(
      validateIpc(telegramPreferencesSchema, preferences, "telegram:update-preferences"),
      getWindowIdByWebContentsId?.(event.sender.id) ?? "",
    ),
  );
  handle("telegram:save-connection", async (event, connection) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "telegram:save-connection" }, () =>
      runtime.saveTelegramConnection(
        validateIpc(telegramConnectionSchema, connection, "telegram:save-connection"),
        windowId,
      ),
    );
  });
  handle("telegram:delete-connection", async (_event, connectionId) =>
    withOperationPromise({ opId: "telegram:delete-connection" }, () =>
      runtime.deleteTelegramConnection(String(connectionId || "")),
    ),
  );
  handle("telegram:refresh", async () =>
    withOperationPromise({ opId: "telegram:refresh" }, () => runtime.refreshTelegramState()),
  );

  // --- account (plan §8.2) ---------------------------------------------------------------------
  //
  // DESKTOP-ONLY, EVERY ONE. `remote-server.ts` routes none of these and the parity test in
  // src/transport.test.ts lists them: signing in, paying and revoking are acts whose consequences
  // land at this machine, and a credential crossing a remote HTTP hop is a credential in one more
  // place than it needs to be — and since this flow is passwordless, that credential is a live
  // sign-in code rather than a password, which is worse rather than better.
  handle("account:state", async () =>
    withOperationPromise({ opId: "account:state" }, async () =>
      sanitizeAccountUiStateOutput(await runtime.getAccountState()),
    ),
  );
  // THE FOUR SIGN-IN CHANNELS, and none of them is a long-running call. `start` returns as soon as
  // the link has been requested; the wait is carried by `account:updated`, which every window already
  // subscribes to. That is what makes "all windows see the same state" and "the flow can be cancelled
  // or resent while waiting" true at the same time (plan §8, Fáze 3).
  handle("account:sign-in:start", async (event, payload) => {
    const { email, purpose, offerId, confirmationPhrase } = validateIpc(
      accountSignInStartSchema,
      payload,
      "account:sign-in:start",
    );
    // WHICH window started it. Every window renders the same attempt, but only this one's closing
    // means "never mind" — see `signInOwnerWindowId` in the runtime.
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "account:sign-in:start" }, () =>
      runtime.accountBeginSignIn(email, purpose, offerId, windowId || undefined, confirmationPhrase),
    );
  });
  handle("account:online-bootstrap:retry", async (event) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "account:online-bootstrap:retry" }, () =>
      runtime.accountRetryOnlineBootstrap(windowId || undefined),
    );
  });
  handle("account:online-bootstrap:cancel", async (event) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    runtime.accountCancelOnlineBootstrap(windowId || undefined);
    return { ok: true };
  });
  handle("account:sign-in:confirm", async () =>
    withOperationPromise({ opId: "account:sign-in:confirm" }, () => runtime.accountConfirmSignIn()),
  );
  handle("account:sign-in:resend", async () =>
    withOperationPromise({ opId: "account:sign-in:resend" }, () => runtime.accountResendSignIn()),
  );
  handle("account:sign-in:cancel", async () => {
    runtime.accountCancelSignIn();
    return { ok: true };
  });
  // THE OWNING PANEL CLOSING, which is not the same act as a cancel (F09). The window id is resolved
  // HERE, from the sender, exactly as `account:sign-in:start` resolves it — a renderer that could
  // name the owner could end somebody else's flow.
  handle("account:sign-in:release", async (event) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    runtime.accountReleaseSignInFlow(windowId || undefined);
    return { ok: true };
  });
  // The manual fallback. The link reaches the backend and nothing else: no operation promise carrying
  // it, no broadcast, no log line. `validateIpc` names the channel and never the payload.
  handle("account:sign-in:link", async (_event, payload) => {
    const { link } = validateIpc(accountSignInLinkSchema, payload, "account:sign-in:link");
    runtime.accountSubmitSignInLink(link);
    return { ok: true };
  });
  handle("account:change-email", async (_event, payload) => {
    const { email } = validateIpc(accountEmailSchema, payload, "account:change-email");
    return withOperationPromise({ opId: "account:change-email" }, () => runtime.accountChangeLoginEmail(email));
  });
  handle("account:change-email:clear", async () => {
    runtime.accountClearPendingEmailChange();
    return { ok: true };
  });
  handle("account:owner-email-notice:dismiss", async () => {
    runtime.accountDismissOwnerEmailNotice();
    return { ok: true };
  });
  handle("account:recovery-refused:dismiss", async (_event, payload) => {
    const { answer } = validateIpc(accountRecoveryAnswerSchema, payload, "account:recovery-refused:dismiss");
    runtime.accountDismissRecoveryRefused(answer);
    return { ok: true };
  });
  handle("account:enrol", async (_event, payload) => {
    const { mode, pairHints } = validateIpc(accountEnrolSchema, payload, "account:enrol");
    return withOperationPromise({ opId: "account:enrol" }, () =>
      runtime.accountEnrolInstallation(mode, pairHints ?? []),
    );
  });
  handle("account:start-trial", async () =>
    withOperationPromise({ opId: "account:start-trial" }, () => runtime.accountStartTrial()),
  );
  handle("account:refresh", async () =>
    withOperationPromise({ opId: "account:refresh" }, () => runtime.accountRefreshOverview()),
  );
  // The URL is opened by the MAIN process and never returned: a URL that reaches a renderer reaches
  // a state diff, a devtools console and a crash report.
  handle("account:checkout", async (_event, payload) => {
    const { offerId } = validateIpc(accountCheckoutSchema, payload, "account:checkout");
    return withOperationPromise({ opId: "account:checkout" }, () => runtime.accountOpenCheckout(offerId));
  });
  handle("account:checkout:copy", async (_event, payload) => {
    const { offerId } = validateIpc(accountCheckoutCopySchema, payload, "account:checkout:copy");
    return withOperationPromise({ opId: "account:checkout:copy" }, async () => {
      const url = runtime.accountCheckoutUrlForCopy(offerId);
      if (url === null) return "unavailable";
      await clipboard.writeText(url);
      return "copied";
    });
  });
  handle("account:portal", async () =>
    withOperationPromise({ opId: "account:portal" }, () => runtime.accountOpenBillingPortal()),
  );
  handle("account:revoke", async (_event, payload) => {
    const { kind, targetId } = validateIpc(accountRevokeSchema, payload, "account:revoke");
    return withOperationPromise({ opId: "account:revoke" }, () => runtime.accountRevoke(kind, targetId));
  });
  handle("account:notice-ack", async (_event, payload) => {
    const { noticeId } = validateIpc(accountNoticeAckSchema, payload, "account:notice-ack");
    return withOperationPromise({ opId: "account:notice-ack" }, () => runtime.accountAcknowledgeNotice(noticeId));
  });
  handle("account:sign-out", async (_event, payload) => {
    const { disconnect } = validateIpc(accountSignOutSchema, payload, "account:sign-out");
    return withOperationPromise({ opId: "account:sign-out" }, () => runtime.accountSignOutInstallation(disconnect));
  });
  handle("account:delete", async (_event, payload) => {
    const { confirmationPhrase } = validateIpc(accountDeleteSchema, payload, "account:delete");
    return withOperationPromise({ opId: "account:delete" }, () => runtime.accountDelete(confirmationPhrase));
  });
  // Opt-in, both of them. The report is assembled in the main process from this installation's own
  // bounded log; the renderer supplies the note and nothing else.
  handle("account:diagnostics:submit", async (_event, payload) => {
    const { note } = validateIpc(accountDiagnosticsSchema, payload ?? {}, "account:diagnostics:submit");
    return withOperationPromise({ opId: "account:diagnostics:submit" }, () => runtime.accountSubmitDiagnostics(note));
  });
  // Deliberately NOT behind `withOperationPromise`: the local export is the fallback for when the
  // hosted path is the thing that is broken, and it neither waits on anything nor can fail slowly.
  handle("account:diagnostics:export", async (_event, payload) => {
    const { note } = validateIpc(accountDiagnosticsSchema, payload ?? {}, "account:diagnostics:export");
    return runtime.accountExportDiagnostics(note);
  });

  handle("mobile:pairing:create", async (_event, options) =>
    withOperationPromise({ opId: "mobile:pairing:create" }, () =>
      runtime.createMobilePairingInvitation(
        validateIpc(mobileCreatePairingInvitationSchema, options, "mobile:pairing:create"),
      ),
    ),
  );
  handle("mobile:pairing:cancel", async () =>
    withOperationPromise({ opId: "mobile:pairing:cancel" }, () => runtime.cancelMobilePairingInvitation()),
  );
  handle("mobile:device:list", async () =>
    withOperationPromise({ opId: "mobile:device:list" }, () => runtime.listMobileDevices()),
  );
  handle("mobile:device:rename", async (_event, payload) => {
    const { deviceId, label } = validateIpc(mobileRenameDeviceSchema, payload, "mobile:device:rename");
    return withOperationPromise({ opId: "mobile:device:rename" }, () => runtime.renameMobileDevice(deviceId, label));
  });
  handle("mobile:device:revoke", async (_event, deviceId) =>
    withOperationPromise({ opId: "mobile:device:revoke" }, () => runtime.revokeMobileDevice(String(deviceId || ""))),
  );
  // Removes a revoked device from the list. A SEPARATE channel from revoke on purpose: the two read
  // almost the same in a UI and do entirely different things, and the backend refuses this one for a
  // device that is not already revoked rather than relying on the caller to have checked.
  handle("mobile:device:forget", async (_event, deviceId) =>
    withOperationPromise({ opId: "mobile:device:forget" }, () => runtime.forgetMobileDevice(String(deviceId || ""))),
  );
  // Review 3 §P0.1: the two halves of the human decision the SAS screen used to only pretend to ask
  // for. "Approve" is the only path to a usable device and carries the code the user TYPED from the
  // phone (§3.6); "reject" runs the full revocation.
  handle("mobile:device:approve", async (_event, deviceId, sas) =>
    withOperationPromise({ opId: "mobile:device:approve" }, () =>
      runtime.approveMobileDevice(String(deviceId || ""), String(sas ?? "")),
    ),
  );
  handle("mobile:device:reject", async (_event, payload) => {
    const { deviceId, reason } = validateIpc(mobileRejectDeviceSchema, payload, "mobile:device:reject");
    return withOperationPromise({ opId: "mobile:device:reject" }, () => runtime.rejectMobileDevice(deviceId, reason));
  });
  handle("mobile:device:awaiting-approval", async () =>
    withOperationPromise({ opId: "mobile:device:awaiting-approval" }, () =>
      runtime.listMobileDevicesAwaitingApproval(),
    ),
  );
  handle("mobile:device:update-allowlist", async (_event, payload) => {
    const { deviceId, capabilities, profileAllowlist, excludedProfileIds } = validateIpc(
      mobileUpdateDeviceAllowlistSchema,
      payload,
      "mobile:device:update-allowlist",
    );
    return withOperationPromise({ opId: "mobile:device:update-allowlist" }, () =>
      runtime.updateMobileDeviceAllowlist(deviceId, {
        capabilities,
        profileAllowlist,
        excludedProfileIds,
      }),
    );
  });
  handle("mobile:device:set-remote-ui-paused", async (_event, payload) => {
    const { deviceId, paused } = validateIpc(
      mobileSetRemoteUiPausedSchema,
      payload,
      "mobile:device:set-remote-ui-paused",
    );
    return withOperationPromise({ opId: "mobile:device:set-remote-ui-paused" }, () =>
      runtime.setMobileDeviceRemoteUiPaused(deviceId, paused),
    );
  });
  handle("mobile:set-enabled", async (_event, enabled) =>
    withOperationPromise({ opId: "mobile:set-enabled" }, () => runtime.setMobileEnabled(Boolean(enabled))),
  );
  // The managed relay's own switch, and its status. Desktop-only like everything else in this group:
  // the relay is this installation's outbound connector, and a remote HTTP client is on the far side
  // of it.
  handle("mobile:relay:set-enabled", async (_event, enabled) =>
    withOperationPromise({ opId: "mobile:relay:set-enabled" }, () => runtime.setMobileRelayEnabled(Boolean(enabled))),
  );
  handle("mobile:relay:set-require-e2e", async (_event, requireE2e) =>
    withOperationPromise({ opId: "mobile:relay:set-require-e2e" }, () =>
      runtime.setMobileRelayRequireE2e(Boolean(requireE2e)),
    ),
  );
  handle("mobile:relay:status", async () =>
    withOperationPromise({ opId: "mobile:relay:status" }, async () => runtime.getMobileRelayStatus()),
  );
  handle("mobile:refresh", async () =>
    withOperationPromise({ opId: "mobile:refresh" }, () => runtime.refreshMobileConnectionHealth()),
  );
  handle("mobile:test-push", async (_event, deviceId) =>
    withOperationPromise({ opId: "mobile:test-push" }, () => runtime.sendMobileTestPush(String(deviceId || ""))),
  );
  handle("mobile:audit-log:query", async (_event, payload) =>
    withOperationPromise({ opId: "mobile:audit-log:query" }, () =>
      runtime.queryMobileAuditLog(validateIpc(mobileAuditLogQuerySchema, payload, "mobile:audit-log:query")),
    ),
  );

  handle("session:activate", async (event, sessionId) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "session:activate" }, () =>
      windowId ? runtime.activateSessionInWindow(sessionId, windowId) : runtime.activateSession(sessionId),
    );
  });
  handle("workspace:set-ui-state", async (event, workspaceId, uiState) =>
    withOperationPromise({ workspaceId: String(workspaceId || ""), opId: "workspace:set-ui-state" }, async () => {
      const parsed = validateIpc(workspaceUIStateSchema, { workspaceId, uiState }, "workspace:set-ui-state");
      const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
      return runtime.setWorkspaceUIState(parsed.workspaceId, parsed.uiState, windowId);
    }),
  );
  handle("workspace-grid:enable", async (event, payload) =>
    withOperationPromise({ opId: "workspace-grid:enable" }, () => {
      const parsed = validateIpc(workspaceGridEnableSchema, payload, "workspace-grid:enable");
      const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (runtime as any).enableWorkspaceGrid(parsed.layout, parsed.workspaceIds, windowId);
    }),
  );
  handle("workspace-grid:disable", async (event) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "workspace-grid:disable" }, () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (runtime as any).disableWorkspaceGrid(windowId),
    );
  });
  handle("workspace-grid:set-layout", async (event, payload) =>
    withOperationPromise({ opId: "workspace-grid:set-layout" }, () => {
      const parsed = validateIpc(workspaceGridSetLayoutSchema, payload, "workspace-grid:set-layout");
      const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (runtime as any).setGridLayout(parsed.layout, windowId);
    }),
  );
  handle("workspace-grid:set-cell", async (event, payload) =>
    withOperationPromise({ opId: "workspace-grid:set-cell" }, () => {
      const parsed = validateIpc(workspaceGridSetCellSchema, payload, "workspace-grid:set-cell");
      const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (runtime as any).setGridCell(parsed.cellIndex, parsed.workspaceId, windowId);
    }),
  );
  handle("workspace-grid:swap-cells", async (event, payload) =>
    withOperationPromise({ opId: "workspace-grid:swap-cells" }, () => {
      const parsed = validateIpc(workspaceGridSwapCellsSchema, payload, "workspace-grid:swap-cells");
      const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (runtime as any).swapGridCells(parsed.a, parsed.b, windowId);
    }),
  );
  handle("attention:sync", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "attention:sync" }, () => {
      const { inbox, ...visibility } = validateIpc(attentionSyncSchema, payload || {}, "attention:sync");
      if (inbox && windowId) reportWindowInbox?.(windowId, inbox);
      return runtime.syncAttentionContext({ ...visibility, windowId: windowId || null });
    });
  });
  handle("attention:clear-all", async (event) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "attention:clear-all" }, () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (runtime as any).clearAllAttention(windowId || null),
    );
  });
  handle("attention:clear-session", async (event, sessionId, options) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "attention:clear-session" }, () =>
      runtime.clearAlertForSession(String(sessionId || ""), {
        dismissed: options?.dismissed === true,
        expectedAlertId: typeof options?.expectedAlertId === "string" ? options.expectedAlertId : undefined,
        windowId: windowId || null,
      }),
    );
  });
  handle("terminal:restart", async (event, sessionId, options) => {
    assertSshTestOwner(event, { sessionId });
    if (runtime.sshTestSessionOwner(sessionId)) throw new Error("Use the SSH operation stop action");
    const sshPasswordSignIn = (options as { sshPasswordSignIn?: unknown } | undefined)?.sshPasswordSignIn === true;
    // Desktop only: the remote route does not pass it, because it gives an isolated Claude a sign-in of its own.
    const agentSignIn = (options as { agentSignIn?: unknown } | undefined)?.agentSignIn === true;
    return withOperationPromise({ opId: "terminal:restart" }, () =>
      runtime.restartSession(sessionId, { sshPasswordSignIn, agentSignIn }),
    );
  });
  handle("terminal:close", async (event, sessionId) => {
    assertSshTestOwner(event, { sessionId });
    const reviewOwner = isReviewAgentSetupSession(sessionId)
      ? runtime.reviewAgentPreparationSessionOwner(sessionId)
      : undefined;
    if (reviewOwner) {
      const callerWindowId = getWindowIdByWebContentsId?.(event.sender.id);
      return runtime.stopReviewAgentPreparation({ sessionId }, callerWindowId || "");
    }
    const ownerWindowId = runtime.sshTestSessionOwner(sessionId);
    if (ownerWindowId) {
      const callerWindowId = getWindowIdByWebContentsId?.(event.sender.id);
      if (callerWindowId !== ownerWindowId) throw new Error("Desktop-only SSH operation belongs to another window");
      if (runtime.isSshTestSessionId(sessionId)) return runtime.sshTestStop({ sessionId }, ownerWindowId);
      return runtime.sshKeysTransferStop({ operationId: sessionId }, ownerWindowId);
    }
    return withOperationPromise({ opId: "terminal:close" }, () => runtime.closeSession(sessionId));
  });
  handle("terminal:replay", async (event, payload) =>
    withOperationPromise({ opId: "terminal:replay" }, () => {
      const parsed = validateIpc(terminalSessionSchema, payload, "terminal:replay");
      assertSshTestOwner(event, parsed);
      return runtime.getTerminalReplay(parsed.sessionId);
    }),
  );
  handle("terminal:local-dev-ports", (event) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("Local server discovery requires an owning window.");
    return runtime.listLocalDevServers(windowId);
  });
  handle("remote:token:regenerate", async () =>
    withOperationPromise({ opId: "remote:token:regenerate" }, () => runtime.regenerateRemoteToken()),
  );
  handle("remote:sessions:list", async () => runtime.listRemoteSessions());
  handle("remote:sessions:revoke", async (_event, payload) =>
    runtime.revokeRemoteSessions(validateIpc(remoteSessionRevokeSchema, payload, "remote:sessions:revoke")),
  );
  handle("tunnel:refresh", async () =>
    withOperationPromise({ opId: "tunnel:refresh" }, () => runtime.refreshTunnelState()),
  );
  handle("tunnel:create", async () =>
    withOperationPromise({ opId: "tunnel:create" }, () => runtime.createCloudflareTunnel()),
  );
  handle("tunnel:stop", async () =>
    withOperationPromise({ opId: "tunnel:stop" }, () => runtime.stopCloudflareTunnel()),
  );
  handle("claude-hook:configure", async () =>
    withOperationPromise({ opId: "claude-hook:configure" }, () => runtime.configureClaudeHook()),
  );
  handle("claude-hook:remove", async () =>
    withOperationPromise({ opId: "claude-hook:remove" }, () => runtime.removeClaudeHook()),
  );
  handle("claude-hook:status", async () =>
    withOperationPromise({ opId: "claude-hook:status" }, () => runtime.getClaudeHookStatus()),
  );
  handle("claude-hook:test", async () =>
    withOperationPromise({ opId: "claude-hook:test" }, () => runtime.testClaudeHook()),
  );
  handle("gemini-hook:configure", async () =>
    withOperationPromise({ opId: "gemini-hook:configure" }, () => runtime.configureGeminiHook()),
  );
  handle("gemini-hook:remove", async () =>
    withOperationPromise({ opId: "gemini-hook:remove" }, () => runtime.removeGeminiHook()),
  );
  handle("gemini-hook:status", async () =>
    withOperationPromise({ opId: "gemini-hook:status" }, () => runtime.getGeminiHookStatus()),
  );
  handle("gemini-hook:test", async () =>
    withOperationPromise({ opId: "gemini-hook:test" }, () => runtime.testGeminiHook()),
  );
  handle("codex-hook:configure", async () =>
    withOperationPromise({ opId: "codex-hook:configure" }, () => runtime.configureCodexHook()),
  );
  handle("codex-hook:remove", async () =>
    withOperationPromise({ opId: "codex-hook:remove" }, () => runtime.removeCodexHook()),
  );
  handle("codex-hook:status", async () =>
    withOperationPromise({ opId: "codex-hook:status" }, () => runtime.getCodexHookStatus()),
  );
  handle("codex-hook:test", async () =>
    withOperationPromise({ opId: "codex-hook:test" }, () => runtime.testCodexHook()),
  );
  handle("copilot-hook:configure", async () =>
    withOperationPromise({ opId: "copilot-hook:configure" }, () => runtime.configureCopilotHook()),
  );
  handle("copilot-hook:remove", async () =>
    withOperationPromise({ opId: "copilot-hook:remove" }, () => runtime.removeCopilotHook()),
  );
  handle("copilot-hook:status", async () =>
    withOperationPromise({ opId: "copilot-hook:status" }, () => runtime.getCopilotHookStatus()),
  );
  handle("copilot-hook:test", async () =>
    withOperationPromise({ opId: "copilot-hook:test" }, () => runtime.testCopilotHook()),
  );
  handle("opencode-hook:configure", async () =>
    withOperationPromise({ opId: "opencode-hook:configure" }, () => runtime.configureOpencodeHook()),
  );
  handle("opencode-hook:remove", async () =>
    withOperationPromise({ opId: "opencode-hook:remove" }, () => runtime.removeOpencodeHook()),
  );
  handle("opencode-hook:status", async () =>
    withOperationPromise({ opId: "opencode-hook:status" }, () => runtime.getOpencodeHookStatus()),
  );
  handle("opencode-hook:test", async () =>
    withOperationPromise({ opId: "opencode-hook:test" }, () => runtime.testOpencodeHook()),
  );
  handle("notifications:metrics", async () =>
    withOperationPromise({ opId: "notifications:metrics" }, () => runtime.getNotificationMetrics()),
  );

  // --- Task runner ---
  handle("task:recheck-claude", async () =>
    withOperationPromise({ opId: "task:recheck-claude" }, () => runtime.recheckClaude()),
  );
  handle("task:check-providers", async () =>
    withOperationPromise({ opId: "task:check-providers" }, () => runtime.checkProviders()),
  );
  handle("task:check-git-repo", async (_event, cwd) =>
    withOperationPromise({ opId: "task:check-git-repo" }, () => runtime.checkIsGitRepo(String(cwd || ""))),
  );
  handle("fs:probe-directory", async (_event, cwd) =>
    withOperationPromise({ opId: "fs:probe-directory" }, () => runtime.probeDirectory(String(cwd || ""))),
  );
  handle("automation:create", async (event, payload) => {
    const input = validateIpc(automationCreateSchema, payload, "automation:create");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.createAutomation(input, windowId);
  });
  handle("automation:update", async (event, payload) => {
    const input = validateIpc(automationUpdateSchema, payload, "automation:update");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.updateAutomation(input, windowId);
  });
  handle("automation:set-enabled", async (event, payload) => {
    const input = validateIpc(automationSetEnabledSchema, payload, "automation:set-enabled");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.setAutomationEnabled(input, windowId);
  });
  handle("automation:run-now", async (event, payload) => {
    const input = validateIpc(automationRunNowSchema, payload, "automation:run-now");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.runAutomationNow(input, windowId);
  });
  handle("automation:stop-run", async (event, payload) => {
    const input = validateIpc(automationRunRefSchema, payload, "automation:stop-run");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.stopAutomationRun(input, windowId);
  });
  handle("automation:runs", async (event, payload) => {
    const input = validateIpc(automationRunsSchema, payload, "automation:runs");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.listAutomationRuns(input, windowId);
  });
  handle("automation:delete-runs", async (event, payload) => {
    const input = validateIpc(automationDeleteRunsSchema, payload, "automation:delete-runs");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.deleteAutomationRuns(input, windowId);
  });
  handle("automation:run-result", async (event, payload) => {
    const input = validateIpc(automationRunRefSchema, payload, "automation:run-result");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.getAutomationRunResult(input, windowId);
  });
  handle("automation:set-paused", async (event, payload) => {
    const input = validateIpc(automationSetPausedSchema, payload, "automation:set-paused");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.setAutomationsPaused(input);
  });
  handle("task:create-workspace", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "task:create-workspace" }, () =>
      runtime.createTaskWorkspace(validateIpc(taskWorkspaceCreateSchema, payload, "task:create-workspace"), windowId),
    );
  });
  handle("task:start", async (event, payload) => {
    const p = validateIpc(taskWorkspaceActionSchema, payload, "task:start");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "task:start" }, () =>
      runtime.startTask(p.workspaceId, windowId),
    );
  });
  handle("task:stop", async (event, payload) => {
    const p = validateIpc(taskWorkspaceActionSchema, payload, "task:stop");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "task:stop" }, () =>
      runtime.stopTask(p.workspaceId, windowId),
    );
  });
  handle("task:pause", async (event, payload) => {
    const p = validateIpc(taskWorkspaceActionSchema, payload, "task:pause");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "task:pause" }, () =>
      runtime.pauseTask(p.workspaceId, windowId),
    );
  });
  handle("task:resume", async (event, payload) => {
    const p = validateIpc(taskWorkspaceActionSchema, payload, "task:resume");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "task:resume" }, () =>
      runtime.resumeTask(p.workspaceId, windowId),
    );
  });
  handle("task:reset", async (event, payload) => {
    const p = validateIpc(taskWorkspaceActionSchema, payload, "task:reset");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "task:reset" }, () =>
      runtime.resetTask(p.workspaceId, windowId),
    );
  });
  handle("task:reject-verdict", async (_event, payload) =>
    withOperationPromise({ opId: "task:reject-verdict" }, async () => {
      const parsed = validateIpc(taskRejectVerdictSchema, payload, "task:reject-verdict");
      return runtime.rejectTaskVerdict(parsed.workspaceId, parsed.feedback);
    }),
  );
  handle("task:resend-instruction", async (_event, payload) =>
    withOperationPromise({ opId: "task:resend-instruction" }, async () => {
      const parsed = validateIpc(taskResendInstructionSchema, payload, "task:resend-instruction");
      return runtime.resendTaskInstruction(parsed.workspaceId, parsed.role);
    }),
  );
  handle("task:update-description", async (event, payload) => {
    const p = validateIpc(taskUpdateDescriptionSchema, payload, "task:update-description");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "task:update-description" }, () =>
      runtime.updateTaskDescription(p.workspaceId, p.description, windowId),
    );
  });
  handle("task:update-settings", async (event, payload) => {
    const p = validateIpc(taskUpdateSettingsSchema, payload, "task:update-settings");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "task:update-settings" }, () =>
      runtime.updateTaskSettings(p.workspaceId, p, windowId),
    );
  });
  handle("task:status", async (_event, workspaceId) =>
    withOperationPromise({ workspaceId: String(workspaceId || ""), opId: "task:status" }, () =>
      runtime.getTaskStatus(workspaceId),
    ),
  );
  handle("task-recovery:resolve", async (event, payload) =>
    withOperationPromise({ opId: "task-recovery:resolve" }, async () => {
      const parsed = validateIpc(taskRecoveryResolveSchema, payload, "task-recovery:resolve");
      // The deciding WINDOW is the viewer: a successful Resume / Start fresh
      // is stamped as work in that window's own context, and the dialog can
      // triage candidates from more than one profile (V5 review, §"P1 —
      // recovery dialog obchází work stamp").
      const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
      return runtime.resolveTaskRecovery(parsed.decisions, windowId);
    }),
  );
  handle("task:create-companion", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "task:create-companion" }, () =>
      runtime.createCompanionTask(validateIpc(taskCompanionCreateSchema, payload, "task:create-companion"), windowId),
    );
  });
  handle("task:answer-companion", async (event, payload) => {
    const p = validateIpc(taskCompanionAnswerSchema, payload, "task:answer-companion");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "task:answer-companion" }, () =>
      runtime.answerCompanionTask(p.workspaceId, p.questionIds, p.answer, windowId),
    );
  });
  handle("docker:refresh", async () =>
    withOperationPromise({ opId: "docker:refresh" }, () => runtime.refreshDockerState()),
  );
  handle("git:refresh", async (_event, payload) =>
    withOperationPromise({ workspaceId: String(payload?.projectId || ""), opId: "git:refresh" }, () => {
      const p = validateIpc(gitRefreshSchema, payload, "git:refresh");
      const windowId = getWindowIdByWebContentsId?.(_event.sender.id);
      return runtime.refreshGitState(
        p.projectId || null,
        { force: p.force === true, rootPath: p.rootPath, ackOnly: p.ackOnly === true },
        windowId,
      );
    }),
  );
  handle("git:interest", async (event, payload) => {
    const p = validateIpc(gitInterestSchema, payload, "git:interest");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("Git interest requires an owning window.");
    runtime.setGitInterest(p.viewId, p.workspaceId, p.rootPath, p.scope, p.active, windowId, p.generation);
    return { ok: true };
  });
  handle("git:fetch", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:fetch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:fetch" }, () => runtime.gitFetch(p));
  });
  handle("git:pull", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:pull");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:pull" }, () => runtime.gitPull(p));
  });
  handle("git:push", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:push");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:push" }, () => runtime.gitPush(p));
  });
  handle("git:checkout-branch", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:checkout-branch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:checkout-branch" }, () =>
      runtime.gitCheckoutBranch(p),
    );
  });
  handle("git:create-branch", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:create-branch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:create-branch" }, () =>
      runtime.gitCreateBranch(p),
    );
  });
  handle("git:merge-into-current", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:merge-into-current");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:merge-into-current" }, () =>
      runtime.gitMergeIntoCurrent(p),
    );
  });
  handle("git:rebase-onto", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:rebase-onto");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:rebase-onto" }, () =>
      runtime.gitRebaseOnto(p),
    );
  });
  handle("git:cherry-pick", async (_event, payload) => {
    const p = validateIpc(gitCherryPickSchema, payload, "git:cherry-pick");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:cherry-pick" }, () =>
      runtime.gitCherryPick(p),
    );
  });
  handle("git:squash-commits", async (_event, payload) => {
    const p = validateIpc(gitSquashSchema, payload, "git:squash-commits");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:squash-commits" }, () =>
      runtime.gitSquashCommits(p),
    );
  });
  handle("git:continue", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:continue");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:continue" }, () =>
      runtime.gitContinueOperation(p),
    );
  });
  handle("git:abort", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:abort");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:abort" }, () => runtime.gitAbortOperation(p));
  });
  handle("git:diff-preview", async (_event, payload) =>
    withOperationPromise({ opId: "git:diff-preview" }, () =>
      runtime.gitDiffPreview(validateIpc(gitDiffPreviewSchema, payload, "git:diff-preview")),
    ),
  );
  handle("git:worktree-cleanup-plan", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("Worktree cleanup requires an owning window.");
    const p = validateIpc(gitWorktreeCleanupPlanSchema, payload, "git:worktree-cleanup-plan");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:worktree-cleanup-plan" }, () =>
      runtime.gitWorktreeCleanupPlan(p, windowId),
    );
  });
  handle("git:worktree-cleanup", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("Worktree cleanup requires an owning window.");
    const p = validateIpc(gitWorktreeCleanupSchema, payload, "git:worktree-cleanup");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:worktree-cleanup" }, () =>
      runtime.gitWorktreeCleanup(p, windowId),
    );
  });
  handle("git:worktree-plan", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("This Git operation requires an owning window.");
    const p = validateIpc(gitWorktreePlanSchema, payload, "git:worktree-plan");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:worktree-plan" }, () =>
      runtime.gitWorktreePlan(p, windowId),
    );
  });
  handle("git:worktree-integrate", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("This Git operation requires an owning window.");
    const p = validateIpc(gitWorktreeIntegrateSchema, payload, "git:worktree-integrate");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:worktree-integrate" }, () =>
      runtime.gitWorktreeIntegrate(p, windowId),
    );
  });
  handle("git:task-result", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("This Git operation requires an owning window.");
    const p = validateIpc(gitTaskResultSchema, payload, "git:task-result");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:task-result" }, () =>
      runtime.gitTaskResult(p, windowId),
    );
  });
  handle("git:compare-branch", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:compare-branch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:compare-branch" }, () =>
      runtime.gitCompareBranch(p),
    );
  });
  handle("git:merge-into-base", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:merge-into-base");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:merge-into-base" }, () =>
      runtime.gitMergeCurrentIntoBase(p),
    );
  });
  handle("git:remove-worktree", async (_event, payload) => {
    const p = validateIpc(removeWorktreeSchema, payload, "git:remove-worktree");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:remove-worktree" }, () =>
      runtime.gitRemoveWorktree(p),
    );
  });
  handle("git:commit-all", async (_event, payload) =>
    withOperationPromise({ opId: "git:commit-all" }, () =>
      runtime.gitCommitAll(validateIpc(gitCommitSchema, payload, "git:commit-all")),
    ),
  );
  handle("git:stage-file", async (_event, payload) =>
    withOperationPromise({ opId: "git:stage-file" }, () =>
      runtime.gitStageFile(validateIpc(gitStageFileSchema, payload, "git:stage-file")),
    ),
  );
  handle("git:stage-hunk", async (_event, payload) =>
    withOperationPromise({ opId: "git:stage-hunk" }, () =>
      runtime.gitStageHunk(validateIpc(gitStageHunkSchema, payload, "git:stage-hunk")),
    ),
  );
  handle("git:unstage-file", async (_event, payload) =>
    withOperationPromise({ opId: "git:unstage-file" }, () =>
      runtime.gitUnstageFile(validateIpc(gitStageFileSchema, payload, "git:unstage-file")),
    ),
  );
  handle("git:commit-staged", async (_event, payload) =>
    withOperationPromise({ opId: "git:commit-staged" }, () =>
      runtime.gitCommitStaged(validateIpc(gitCommitStagedSchema, payload, "git:commit-staged")),
    ),
  );
  handle("git:stash", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:stash");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash" }, () => runtime.gitStash(p));
  });
  handle("git:stash-pop", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:stash-pop");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-pop" }, () => runtime.gitStashPop(p));
  });
  handle("git:stash-list", async (_event, payload) => {
    const p = validateIpc(gitStashListSchema, payload, "git:stash-list");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-list" }, () =>
      runtime.gitListStashes(p),
    );
  });
  handle("git:stash-files", async (_event, payload) => {
    const p = validateIpc(gitStashFilesSchema, payload, "git:stash-files");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-files" }, () =>
      runtime.gitStashFiles(p),
    );
  });
  handle("git:stash-file-diff", async (_event, payload) => {
    const p = validateIpc(gitStashFileDiffSchema, payload, "git:stash-file-diff");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-file-diff" }, () =>
      runtime.gitStashFileDiff(p),
    );
  });
  handle("git:stash-apply", async (_event, payload) => {
    const p = validateIpc(gitStashApplySchema, payload, "git:stash-apply");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-apply" }, () =>
      runtime.gitStashApply(p),
    );
  });
  handle("git:stash-drop", async (_event, payload) => {
    const p = validateIpc(gitStashDropSchema, payload, "git:stash-drop");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-drop" }, () => runtime.gitStashDrop(p));
  });
  handle("git:stash-branch", async (_event, payload) => {
    const p = validateIpc(gitStashBranchSchema, payload, "git:stash-branch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-branch" }, () =>
      runtime.gitStashBranch(p),
    );
  });
  handle("git:stash-export", async (_event, payload) => {
    const p = validateIpc(gitStashExportSchema, payload, "git:stash-export");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-export" }, () =>
      runtime.gitStashExport(p),
    );
  });
  handle("git:stash-import", async (_event, payload) => {
    const p = validateIpc(gitStashImportSchema, payload, "git:stash-import");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:stash-import" }, () =>
      runtime.gitStashImport(p),
    );
  });
  handle("git:commit-diff", async (_event, payload) =>
    withOperationPromise({ opId: "git:commit-diff" }, () =>
      runtime.gitCommitDiff(validateIpc(gitPayloadSchema, payload, "git:commit-diff")),
    ),
  );
  handle("git:commit-info", async (_event, payload) =>
    withOperationPromise({ opId: "git:commit-info" }, () =>
      runtime.gitCommitInfo(validateIpc(gitPayloadSchema, payload, "git:commit-info")),
    ),
  );
  handle("git:log-page", async (_event, payload) =>
    withOperationPromise({ opId: "git:log-page" }, () =>
      runtime.gitLogPage(validateIpc(gitLogPageSchema, payload, "git:log-page")),
    ),
  );
  handle("git:list-tags", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:list-tags");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:list-tags" }, () => runtime.gitListTags(p));
  });
  handle("git:create-tag", async (_event, payload) => {
    const p = validateIpc(gitTagSchema, payload, "git:create-tag");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:create-tag" }, () => runtime.gitCreateTag(p));
  });
  handle("git:delete-tag", async (_event, payload) => {
    const p = validateIpc(gitTagSchema, payload, "git:delete-tag");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:delete-tag" }, () => runtime.gitDeleteTag(p));
  });
  handle("git:push-tag", async (_event, payload) => {
    const p = validateIpc(gitTagSchema, payload, "git:push-tag");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:push-tag" }, () => runtime.gitPushTag(p));
  });
  handle("git:push-all-tags", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:push-all-tags");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:push-all-tags" }, () =>
      runtime.gitPushAllTags(p),
    );
  });
  handle("git:delete-remote-tag", async (_event, payload) => {
    const p = validateIpc(gitTagSchema, payload, "git:delete-remote-tag");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:delete-remote-tag" }, () =>
      runtime.gitDeleteRemoteTag(p),
    );
  });
  handle("git:force-push-with-lease", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:force-push-with-lease");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:force-push-with-lease" }, () =>
      runtime.gitForcePushWithLease(p),
    );
  });
  handle("git:list-branches", async (event, payload) =>
    withOperationPromise({ opId: "git:list-branches" }, () =>
      runtime.gitListBranches(
        validateIpc(gitBranchListSchema, payload, "git:list-branches"),
        getWindowIdByWebContentsId?.(event.sender.id) ?? "",
      ),
    ),
  );
  handle("git:delete-branch", async (_event, payload) => {
    const p = validateIpc(gitBranchDeleteSchema, payload, "git:delete-branch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:delete-branch" }, () =>
      runtime.gitDeleteBranch(p),
    );
  });
  handle("git:delete-remote-branch", async (_event, payload) => {
    const p = validateIpc(gitRemoteBranchDeleteSchema, payload, "git:delete-remote-branch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:delete-remote-branch" }, () =>
      runtime.gitDeleteRemoteBranch(p),
    );
  });
  handle("git:rename-branch", async (_event, payload) => {
    const p = validateIpc(gitBranchRenameSchema, payload, "git:rename-branch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:rename-branch" }, () =>
      runtime.gitRenameBranch(p),
    );
  });
  handle("git:checkout-remote-branch", async (_event, payload) => {
    const p = validateIpc(gitCheckoutRemoteSchema, payload, "git:checkout-remote-branch");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:checkout-remote-branch" }, () =>
      runtime.gitCheckoutRemoteBranch(p),
    );
  });
  handle("git:log-graph", async (_event, payload) =>
    withOperationPromise({ opId: "git:log-graph" }, () =>
      runtime.gitLogGraph(validateIpc(gitLogGraphSchema, payload, "git:log-graph")),
    ),
  );
  handle("git:skip-commit", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:skip-commit");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:skip-commit" }, () =>
      runtime.gitSkipCommit(p),
    );
  });
  handle("git:list-conflicts", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:list-conflicts");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:list-conflicts" }, () =>
      runtime.gitListConflicts(p),
    );
  });
  handle("git:conflict-detail", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:conflict-detail");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:conflict-detail" }, () =>
      runtime.gitConflictDetail(p),
    );
  });
  handle("git:resolve-conflict", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:resolve-conflict");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:resolve-conflict" }, () =>
      runtime.gitResolveConflict(p),
    );
  });
  handle("git:unresolve-conflict", async (_event, payload) => {
    const p = validateIpc(gitPayloadSchema, payload, "git:unresolve-conflict");
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "git:unresolve-conflict" }, () =>
      runtime.gitUnresolveConflict(p),
    );
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handle("docker:action", async (_event, actionOrPayload: any, containerIdArg?: any) =>
    withOperationPromise({ opId: "docker:action" }, async () => {
      // Accept both old 2-arg form (action, containerId) and new object form.
      const raw =
        typeof actionOrPayload === "object" && actionOrPayload !== null
          ? actionOrPayload
          : { action: actionOrPayload, containerId: containerIdArg };
      const validated = validateIpc(dockerActionSchema, raw, "docker:action");
      return runtime.dockerAction(validated.action, validated.containerId, validated.backendId, validated.contextName);
    }),
  );
  handle("docker:open-session", async (_event, payload) =>
    withOperationPromise({ opId: "docker:open-session" }, () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      runtime.openDockerSession(validateIpc(dockerSessionSchema, payload, "docker:open-session") as any),
    ),
  );
  handle("docker:open-lazydocker", async (_event, payload) =>
    withOperationPromise({ opId: "docker:open-lazydocker" }, () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      runtime.openLazydockerSession(validateIpc(gitPayloadSchema, payload, "docker:open-lazydocker") as any),
    ),
  );
  handle("docker:logs:open", async (_event, payload) =>
    withOperationPromise({ opId: "docker:logs:open" }, async () => {
      const validated = validateIpc(dockerLogsOpenSchema, payload, "docker:logs:open");
      await runtime.dockerLogsOpen(
        validated.sessionId,
        validated.containerId,
        validated.backendId,
        validated.contextName,
        (sessionId: string, data: Buffer) => emitToRenderer("docker:logs:write", { sessionId, data }),
        (sessionId: string, code: number | null) => emitToRenderer("docker:logs:close", { sessionId, code }),
        { timestamps: validated.timestamps, tail: validated.tail },
      );
      return { ok: true };
    }),
  );
  handle("docker:logs:update", async (_event, payload) =>
    withOperationPromise({ opId: "docker:logs:update" }, async () => {
      const v = validateIpc(dockerLogsUpdateSchema, payload, "docker:logs:update");
      const ok = runtime.dockerLogsUpdate(v.sessionId, { timestamps: v.timestamps, tail: v.tail });
      return { ok };
    }),
  );
  handle("docker:logs:close", async (_event, payload) =>
    withOperationPromise({ opId: "docker:logs:close" }, async () => {
      const validated = validateIpc(dockerLogsCloseSchema, payload, "docker:logs:close");
      runtime.dockerLogsClose(validated.sessionId);
      return { ok: true };
    }),
  );
  handle("docker:compose-action", async (_event, payload) =>
    withOperationPromise({ opId: "docker:compose-action" }, async () => {
      const validated = validateIpc(dockerComposeActionSchema, payload, "docker:compose-action");
      return runtime.dockerComposeAction(
        validated.action,
        validated.backendId,
        validated.contextName,
        validated.projectName,
      );
    }),
  );
  handle("docker:inspect", async (_event, payload) =>
    withOperationPromise({ opId: "docker:inspect" }, async () => {
      const v = validateIpc(dockerInspectSchema, payload, "docker:inspect");
      return runtime.dockerInspect(v.containerId, v.backendId, v.contextName);
    }),
  );
  handle("docker:top", async (_event, payload) =>
    withOperationPromise({ opId: "docker:top" }, async () => {
      const v = validateIpc(dockerTopSchema, payload, "docker:top");
      return runtime.dockerTop(v.containerId, v.backendId, v.contextName);
    }),
  );
  handle("docker:stats", async (_event, payload) =>
    withOperationPromise({ opId: "docker:stats" }, async () => {
      const v = validateIpc(dockerStatsSchema, payload, "docker:stats");
      return runtime.dockerStats(v.containerId, v.backendId, v.contextName);
    }),
  );
  handle("docker:shell:open", async (_event, payload) =>
    withOperationPromise({ opId: "docker:shell:open" }, async () => {
      const v = validateIpc(dockerShellOpenSchema, payload, "docker:shell:open");
      await runtime.dockerShellOpen(
        v.sessionId,
        v.containerId,
        v.backendId,
        v.contextName,
        v.cols ?? 80,
        v.rows ?? 24,
        (sid: string, data: string) => emitToRenderer("docker:shell:data", { sessionId: sid, data }),
        (sid: string, code: number | null) => emitToRenderer("docker:shell:close", { sessionId: sid, code }),
      );
      return { ok: true };
    }),
  );
  handle("docker:shell:write", async (_event, payload) =>
    withOperationPromise({ opId: "docker:shell:write" }, async () => {
      const v = validateIpc(dockerShellWriteSchema, payload, "docker:shell:write");
      runtime.dockerShellWrite(v.sessionId, v.data);
      return { ok: true };
    }),
  );
  handle("docker:shell:resize", async (_event, payload) =>
    withOperationPromise({ opId: "docker:shell:resize" }, async () => {
      const v = validateIpc(dockerShellResizeSchema, payload, "docker:shell:resize");
      runtime.dockerShellResize(v.sessionId, v.cols, v.rows);
      return { ok: true };
    }),
  );
  handle("docker:shell:close", async (_event, payload) =>
    withOperationPromise({ opId: "docker:shell:close" }, async () => {
      const v = validateIpc(dockerShellCloseSchema, payload, "docker:shell:close");
      runtime.dockerShellClose(v.sessionId);
      return { ok: true };
    }),
  );
  handle("docker:image:inspect", async (_event, payload) =>
    withOperationPromise({ opId: "docker:image:inspect" }, async () => {
      const v = validateIpc(dockerResourceRefSchema, payload, "docker:image:inspect");
      return runtime.dockerImageInspect(v.resource, v.backendId, v.contextName);
    }),
  );
  handle("docker:volume:inspect", async (_event, payload) =>
    withOperationPromise({ opId: "docker:volume:inspect" }, async () => {
      const v = validateIpc(dockerResourceRefSchema, payload, "docker:volume:inspect");
      return runtime.dockerVolumeInspect(v.resource, v.backendId, v.contextName);
    }),
  );
  handle("docker:network:inspect", async (_event, payload) =>
    withOperationPromise({ opId: "docker:network:inspect" }, async () => {
      const v = validateIpc(dockerResourceRefSchema, payload, "docker:network:inspect");
      return runtime.dockerNetworkInspect(v.resource, v.backendId, v.contextName);
    }),
  );
  handle("docker:image:remove", async (_event, payload) =>
    withOperationPromise({ opId: "docker:image:remove" }, async () => {
      const v = validateIpc(dockerRemoveSchema, payload, "docker:image:remove");
      return runtime.dockerImageRemove(v.resource, v.backendId, v.contextName, !!v.force);
    }),
  );
  handle("docker:volume:remove", async (_event, payload) =>
    withOperationPromise({ opId: "docker:volume:remove" }, async () => {
      const v = validateIpc(dockerRemoveSchema, payload, "docker:volume:remove");
      return runtime.dockerVolumeRemove(v.resource, v.backendId, v.contextName, !!v.force);
    }),
  );
  handle("docker:network:remove", async (_event, payload) =>
    withOperationPromise({ opId: "docker:network:remove" }, async () => {
      const v = validateIpc(dockerRemoveSchema, payload, "docker:network:remove");
      return runtime.dockerNetworkRemove(v.resource, v.backendId, v.contextName);
    }),
  );
  handle("docker:image:pull", async (_event, payload) =>
    withOperationPromise({ opId: "docker:image:pull" }, async () => {
      const v = validateIpc(dockerResourceRefSchema, payload, "docker:image:pull");
      return runtime.dockerImagePull(v.resource, v.backendId, v.contextName);
    }),
  );
  handle("docker:image:prune", async (_event, payload) =>
    withOperationPromise({ opId: "docker:image:prune" }, async () => {
      const v = validateIpc(dockerPruneSchema, payload, "docker:image:prune");
      return runtime.dockerImagePrune(v.backendId, v.contextName, !!v.all);
    }),
  );
  handle("docker:volume:prune", async (_event, payload) =>
    withOperationPromise({ opId: "docker:volume:prune" }, async () => {
      const v = validateIpc(dockerPruneSchema, payload, "docker:volume:prune");
      return runtime.dockerVolumePrune(v.backendId, v.contextName);
    }),
  );
  handle("docker:network:prune", async (_event, payload) =>
    withOperationPromise({ opId: "docker:network:prune" }, async () => {
      const v = validateIpc(dockerPruneSchema, payload, "docker:network:prune");
      return runtime.dockerNetworkPrune(v.backendId, v.contextName);
    }),
  );
  handle("docker:builder:prune", async (_event, payload) =>
    withOperationPromise({ opId: "docker:builder:prune" }, async () => {
      const v = validateIpc(dockerPruneSchema, payload, "docker:builder:prune");
      return runtime.dockerBuilderPrune(v.backendId, v.contextName, !!v.all);
    }),
  );
  handle("docker:system:df", async (_event, payload) =>
    withOperationPromise({ opId: "docker:system:df" }, async () => {
      const v = validateIpc(dockerSystemDfSchema, payload, "docker:system:df");
      return runtime.dockerSystemDf(v.backendId, v.contextName);
    }),
  );
  handle("docker:volume:list", async (_event, payload) =>
    withOperationPromise({ opId: "docker:volume:list" }, async () => {
      const v = validateIpc(dockerVolumeBrowseSchema, payload, "docker:volume:list");
      return runtime.dockerVolumeList(v.volumeName, v.backendId, v.contextName, v.subPath);
    }),
  );
  handle("docker:volume:read", async (_event, payload) =>
    withOperationPromise({ opId: "docker:volume:read" }, async () => {
      const v = validateIpc(dockerVolumeBrowseSchema, payload, "docker:volume:read");
      return runtime.dockerVolumeReadFile(v.volumeName, v.backendId, v.contextName, v.subPath);
    }),
  );
  handle("git:open-lazygit", async (_event, payload) =>
    withOperationPromise({ opId: "git:open-lazygit" }, () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      runtime.openLazygitSession(validateIpc(gitPayloadSchema, payload, "git:open-lazygit") as any),
    ),
  );
  handle("git:create-worktree", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "git:create-worktree" }, () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      runtime.createWorktree(validateIpc(worktreeSchema, payload, "git:create-worktree") as any, windowId),
    );
  });
  handle("git:preview-worktree-path", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "git:preview-worktree-path" }, () =>
      runtime.previewWorktreePath(
        validateIpc(worktreePathPreviewSchema, payload, "git:preview-worktree-path"),
        windowId,
      ),
    );
  });
  handle("plugins:list", async () => withOperationPromise({ opId: "plugins:list" }, () => runtime.getPlugins()));
  handle("plugins:workspace-template", async (_event, pluginId) =>
    withOperationPromise({ opId: "plugins:workspace-template" }, () => runtime.getPluginWorkspaceTemplate(pluginId)),
  );
  handle("profile:save", async (_event, profile) =>
    withOperationPromise({ opId: "profile:save" }, () =>
      runtime.saveProfile(validateIpc(profileSchema, profile, "profile:save")),
    ),
  );
  handle("profile:delete", async (_event, profileId, options) =>
    withOperationPromise({ opId: "profile:delete" }, () =>
      runtime.deleteProfile(profileId, options && typeof options === "object" ? options : {}),
    ),
  );
  handle("profile:activate", async (event, profileId) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "profile:activate" }, () =>
      runtime.activateProfileInWindow(profileId, windowId),
    );
  });

  handle("notification:show-system", async (event, payload) =>
    withOperationPromise({ opId: "notification:show-system" }, async () => {
      if (!Notification.isSupported()) return;
      const validated = validateIpc(notificationShowSchema, payload || {}, "notification:show-system");
      // App-level dedupe: multiple unfocused windows of the same profile fire
      // this for the same alert — only the first popup within the window wins.
      // In-app toasts stay per-window; only the OS popup is deduped.
      if (!shouldShowSystemNotification(validated.dedupeKey || "")) return;
      const urgent = validated.urgency === "urgent" || validated.requireInteraction === true;
      // Route click/flash back to the WINDOW THAT FIRED the notification.
      // Using BrowserWindow.getAllWindows()[0] (the previous behavior) sent
      // the user to whatever window happened to be first in the registry,
      // which in multi-window setups silently jumped them out of the
      // profile they were working in.
      const senderWindow = BrowserWindow.fromWebContents(event.sender);
      const notif = new Notification({
        title: validated.title || "strIDEterm",
        body: validated.body || "",
        icon: join(app.getAppPath(), "assets", "icon.png"),
        // Windows/macOS honor `urgency`; Linux uses `urgency: "critical"`
        urgency: urgent ? "critical" : "normal",
        // On platforms that support it (macOS, some Linux), keeps the
        // notification visible until the user acts on it.
        timeoutType: urgent ? "never" : "default",
      });
      notif.on("click", () => {
        const win = senderWindow && !senderWindow.isDestroyed() ? senderWindow : BrowserWindow.getAllWindows()[0];
        if (win) {
          if (win.isMinimized()) win.restore();
          win.focus();
          if (senderWindow && win === senderWindow && validated.sessionId && !win.webContents.isDestroyed()) {
            win.webContents.send("notification:open-session", validated.sessionId, validated.dedupeKey);
          }
        }
      });
      notif.show();
      // Extra attention for urgent: flash taskbar until the window gets focus.
      if (urgent) {
        const win = senderWindow && !senderWindow.isDestroyed() ? senderWindow : BrowserWindow.getAllWindows()[0];
        if (win && !win.isFocused() && typeof win.flashFrame === "function") {
          win.flashFrame(true);
        }
      }
    }),
  );

  handle("app:check-for-updates", async () =>
    withOperationPromise({ opId: "app:check-for-updates" }, () => runtime.checkForUpdates()),
  );
  handle("app:check-command", async (_event, command) =>
    withOperationPromise({ opId: "app:check-command" }, () => runtime.checkCommand(command)),
  );

  function attachmentRoot(workspaceId: string, windowId: string): string {
    const workspaces =
      (runtime.getPayload() as unknown as { appState?: { workspaces?: Array<Record<string, unknown>> } }).appState
        ?.workspaces ?? [];
    const slots =
      (runtime.getPayload() as unknown as { appState?: { windowSlots?: Array<{ id?: string; profileId?: string }> } })
        .appState?.windowSlots ?? [];
    const profileId = slots.find((slot) => slot.id === windowId)?.profileId || "default";
    const workspace = workspaces.find(
      (item) => String(item.id ?? "") === workspaceId && String(item.profileId ?? "default") === profileId,
    );
    return localAttachmentRoot(workspace);
  }
  handle("attachment:list", async (_event, payload) => {
    const p = validateIpc(attachmentWorkspaceSchema, payload, "attachment:list");
    return attachments.list(attachmentRoot(p.workspaceId, getWindowIdByWebContentsId?.(_event.sender.id) ?? ""));
  });
  // Every profile's recent attachments, for this machine's own windows only: no remote route, refused in a window
  // attached to another desktop. Profiles are no boundary on the desktop; a phone stays confined to its profile.
  handle("attachment:list-all", async () => {
    const appState = (runtime.getPayload() as unknown as { appState?: Pick<AppState, "profiles" | "workspaces"> })
      .appState;
    return listRecentAttachments({ profiles: appState?.profiles ?? [], workspaces: appState?.workspaces ?? [] });
  });
  handle("attachment:delete", async (_event, payload) => {
    const p = validateIpc(attachmentWorkspaceDeleteSchema, payload, "attachment:delete");
    return attachments.remove(
      attachmentRoot(p.workspaceId, getWindowIdByWebContentsId?.(_event.sender.id) ?? ""),
      p.transferId,
      p.name,
    );
  });
  // The transfer owner is the calling window: another window can neither continue nor finish its upload.
  const attachmentCaller = (event: { sender: { id: number } }) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    if (!windowId) throw new Error("Attachment upload needs a caller identity");
    return windowId;
  };
  handle("attachment:upload:begin", async (event, payload) => {
    const p = validateIpc(attachmentUploadBeginSchema, payload, "attachment:upload:begin");
    const windowId = attachmentCaller(event);
    return attachmentTransfer.begin(attachmentRoot(p.workspaceId, windowId), p, windowId);
  });
  handle("attachment:upload:chunk", async (event, payload) => {
    const p = validateIpc(attachmentUploadChunkSchema, payload, "attachment:upload:chunk");
    const windowId = attachmentCaller(event);
    return attachmentTransfer.chunk(attachmentRoot(p.workspaceId, windowId), p, windowId);
  });
  handle("attachment:upload:finish", async (event, payload) => {
    const p = validateIpc(attachmentTransferSchema, payload, "attachment:upload:finish");
    const windowId = attachmentCaller(event);
    return attachmentTransfer.finish(attachmentRoot(p.workspaceId, windowId), p, windowId);
  });
  handle("attachment:upload:cancel", async (event, payload) => {
    const p = validateIpc(attachmentTransferSchema, payload, "attachment:upload:cancel");
    const windowId = attachmentCaller(event);
    return attachmentTransfer.cancel(attachmentRoot(p.workspaceId, windowId), p, windowId);
  });
  handle("attachment:read", async (event, payload) => {
    const p = validateIpc(attachmentReadSchema, payload, "attachment:read");
    return attachmentTransfer.read(
      attachmentRoot(p.workspaceId, getWindowIdByWebContentsId?.(event.sender.id) ?? ""),
      p,
    );
  });

  // --- File manager ---
  handle("commander:parent", async ({ sender }, root: unknown, drive?: unknown) => {
    const ws = localWorkspace(sender);
    const owner = BrowserWindow.fromWebContents(sender);
    if (!owner || !ws || typeof root !== "string" || (root !== ws.cwd && root !== currentGrant(sender)?.root))
      throw new Error("Only a local, non-isolated Files workspace can open its parent folder.");
    const resolved = path.resolve(root);
    const volume = path.parse(resolved).root;
    const parent = drive === true ? volume : path.dirname(resolved);
    const disk = parent === volume;
    if ((disk ? !fm.isLocalDriveRoot(parent) : fm.isSensitivePath(parent)) || (await realpath(parent)) !== parent)
      throw new Error("Cannot open a protected or linked folder.");
    const scope = commanderScope(ws);
    const version = access.version(scope);
    const grant = currentGrant(sender);
    const localDrive = fm.isLocalDriveRoot(volume);
    let remember = false;
    if (!(grant && coversFolder(grant.root, parent)) && !(await access.allows(scope, parent))) {
      const choice = await dialog.showMessageBox(owner, {
        type: "question",
        buttons: ["Cancel", "Allow access"],
        defaultId: 0,
        cancelId: 0,
        checkboxLabel: localDrive ? `Always allow this workspace to access the entire drive (${volume})` : undefined,
        checkboxChecked: false,
        message: disk ? "Allow Commander to access this entire drive?" : "Open the parent folder in Commander?",
        detail:
          parent +
          "\n\n" +
          (disk
            ? "Allow this window to read and change files across this drive."
            : "Allow this window to read and change files in this folder and its subfolders.") +
          (localDrive
            ? "\n\nChecking the box allows reading and changing files across the entire drive without asking again, even after restart. Protected paths and system permissions still apply."
            : ""),
      });
      if (choice.response !== 1) return null;
      remember = localDrive && choice.checkboxChecked;
    }
    function checkWorkspace() {
      const active = localWorkspace(sender);
      if (!active || commanderScope(active) !== scope || access.version(scope) !== version)
        throw new Error("The workspace or folder access changed.");
    }
    if ((await realpath(parent)) !== parent) throw new Error("The folder changed.");
    checkWorkspace();
    if (remember) {
      await access.remember(scope, volume, version);
      checkWorkspace();
    }
    commanderGrants.set(sender, { scope, version, root: parent });
    return parent;
  });
  handle("commander:forget-folders", async ({ sender }) => {
    const ws = localWorkspace(sender);
    if (!ws) throw new Error("Only a local, non-isolated Files workspace can manage folder access.");
    await access.forget(commanderScope(ws));
  });
  const searchSenders = new WeakSet<Electron.WebContents>();
  handle("file:search", async (event, payload) => {
    const p = validateIpc(fileSearchSchema, payload, "file:search");
    const owner = "desktop:" + event.sender.id;
    if (!searchSenders.has(event.sender)) {
      searchSenders.add(event.sender);
      event.sender.once("destroyed", () => cancelFileSearch(owner));
    }
    return fm.searchWorkspaceFiles(owner, p);
  });
  const contentSearchSenders = new WeakSet<Electron.WebContents>();
  handle("file:content-search", async ({ sender }, payload) => {
    const owner = "desktop:" + sender.id;
    if (!contentSearchSenders.has(sender)) {
      contentSearchSenders.add(sender);
      sender.once("destroyed", () => fm.cancelFileContentSearch(owner));
    }
    const ws = localWorkspace(sender);
    if (!ws) throw new Error("File content search is available only in a local Files workspace.");
    const request = validateIpc(fileContentSearchSchema, payload, "file:content-search");
    if (path.resolve(request.rootPath) !== path.resolve(ws.cwd)) throw new Error("The Files workspace changed.");
    const result = await fm.withCallerProfile(ws.profileId || "default", () =>
      fm.searchWorkspaceFileContents(owner, request),
    );
    const current = localWorkspace(sender);
    if (!current || current.id !== ws.id || current.profileId !== ws.profileId || current.cwd !== ws.cwd)
      throw new Error("The Files workspace changed.");
    return result;
  });
  handle("file:list", async (_event, payload) =>
    withOperationPromise({ opId: "file:list" }, async () => {
      const p = validateIpc(fileListSchema, payload, "file:list");
      return fm.listDirectory(p.rootPath, p.relativePath);
    }),
  );
  handle("file:tree", async (_event, payload) =>
    withOperationPromise({ opId: "file:tree" }, async () => {
      const p = validateIpc(fileListSchema, payload, "file:tree");
      return fm.getDirectoryTree(p.rootPath, p.relativePath);
    }),
  );
  handle("file:preview", async (event, payload) =>
    withOperationPromise({ opId: "file:preview" }, async () => {
      const p = validateIpc(filePreviewSchema, payload, "file:preview");
      return fm.readFilePreview(
        p.rootPath,
        p.relativePath,
        p.quickView
          ? {
              allowFileUrl: event.senderFrame?.url.startsWith("file://"),
              thumbnail: fm.desktopImageThumbnail,
            }
          : undefined,
      );
    }),
  );
  handle("file:read", async (_event, payload) =>
    withOperationPromise({ opId: "file:read" }, async () => {
      const p = validateIpc(fileReadSchema, payload, "file:read");
      return fm.readFileContent(p.rootPath, p.relativePath);
    }),
  );
  handle("file:read-chunk", async (_event, payload) =>
    withOperationPromise({ opId: "file:read-chunk" }, async () => {
      const p = validateIpc(fileReadChunkSchema, payload, "file:read-chunk");
      return fm.readFileChunk(p.rootPath, p.relativePath, p.offset, p.length);
    }),
  );
  handle("file:write", async (_event, payload) =>
    withOperationPromise({ opId: "file:write" }, async () => {
      const p = validateIpc(fileWriteSchema, payload, "file:write");
      return fm.writeFileContent(p.rootPath, p.relativePath, p.content, p.expectedMtimeMs);
    }),
  );
  handle("file:upload", async (_event, payload) =>
    withOperationPromise({ opId: "file:upload" }, async () =>
      fm.uploadFile(validateIpc(fileUploadSchema, payload, "file:upload")),
    ),
  );
  handle("file:create-file", async (_event, payload) =>
    withOperationPromise({ opId: "file:create-file" }, async () => {
      const p = validateIpc(fileCreateSchema, payload, "file:create-file");
      return fm.createFile(p.rootPath, p.parentPath, p.name);
    }),
  );
  handle("file:create-dir", async (_event, payload) =>
    withOperationPromise({ opId: "file:create-dir" }, async () => {
      const p = validateIpc(fileCreateSchema, payload, "file:create-dir");
      return fm.createDirectory(p.rootPath, p.parentPath, p.name);
    }),
  );
  handle("file:rename", async (_event, payload) =>
    withOperationPromise({ opId: "file:rename" }, async () => {
      const p = validateIpc(fileRenameSchema, payload, "file:rename");
      return fm.renameEntry(p.rootPath, p.relativePath, p.newName);
    }),
  );
  handle("file:delete", async (_event, payload) =>
    withOperationPromise({ opId: "file:delete" }, async () => {
      const p = validateIpc(fileDeleteSchema, payload, "file:delete");
      return fm.deleteEntry(p.rootPath, p.relativePath);
    }),
  );
  handle("file:git-ignore", async (_event, payload) =>
    withOperationPromise({ opId: "file:git-ignore" }, async () => {
      const p = validateIpc(fileGitIgnoreSchema, payload, "file:git-ignore");
      return fm.addToGitignore(p.rootPath, p.relativePath, p.isDirectory === true);
    }),
  );
  handle("file:move", async (_event, payload) =>
    withOperationPromise({ opId: "file:move" }, async () => {
      const p = validateIpc(fileMoveSchema, payload, "file:move");
      return fm.moveEntry(p.rootPath, p.fromPath, p.toPath);
    }),
  );
  handle("file:copy", async (_event, payload) =>
    withOperationPromise({ opId: "file:copy" }, async () => {
      const p = validateIpc(fileMoveSchema, payload, "file:copy");
      return fm.copyEntry(p.rootPath, p.fromPath, p.toPath);
    }),
  );
  handle("file:open-in-explorer", async (_event, payload) =>
    withOperationPromise({ opId: "file:open-in-explorer" }, async () => {
      const p = validateIpc(fileReadSchema, payload, "file:open-in-explorer");
      const absPath = fm.resolveWorkspaceAbsPath(p.rootPath, p.relativePath);
      shell.showItemInFolder(absPath);
    }),
  );
  handle("file:clipboard-copy", async (_event, payload) =>
    withOperationPromise({ opId: "file:clipboard-copy" }, async () => {
      const p = validateIpc(fileReadSchema, payload, "file:clipboard-copy");
      const absPath = fm.resolveWorkspaceAbsPath(p.rootPath, p.relativePath);
      // The absolute path as plain text is the fallback that works
      // everywhere (paste into a terminal, editor, address bar); the raw
      // OS format next to it is what makes file managers (Finder,
      // Explorer, GNOME Files) treat the paste as a real file copy.
      // Electron 44's write() commits every entry atomically, so both
      // land in one shot instead of clobbering each other.
      const entries: Record<string, string | Blob> = { "text/plain": absPath };
      if (process.platform === "darwin") {
        // NSPasteboard accepts a single file URL via the public.file-url UTI.
        const fileURL = pathToFileURL(absPath).href;
        entries[osClipboardFormat("public.file-url")] = new Blob([Buffer.from(fileURL, "utf8")]);
      } else if (process.platform === "win32") {
        // CF_HDROP: DROPFILES header (20 bytes) + UTF-16LE filenames,
        // null-separated and double-null-terminated.
        const header = Buffer.alloc(20);
        header.writeUInt32LE(20, 0); // pFiles offset
        header.writeInt32LE(0, 4); // pt.x
        header.writeInt32LE(0, 8); // pt.y
        header.writeUInt32LE(0, 12); // fNC
        header.writeUInt32LE(1, 16); // fWide = 1 (Unicode)
        const list = Buffer.from(absPath + "\0\0", "utf16le");
        entries[osClipboardFormat("CF_HDROP")] = new Blob([Buffer.concat([header, list])]);
      } else {
        // Linux/BSD: text/uri-list is the cross-DE standard; GNOME also
        // honors x-special/gnome-copied-files for "Paste" in Files/Nautilus.
        const fileURL = pathToFileURL(absPath).href;
        entries[osClipboardFormat("text/uri-list")] = new Blob([Buffer.from(fileURL + "\n", "utf8")]);
        entries[osClipboardFormat("x-special/gnome-copied-files")] = new Blob([
          Buffer.from(`copy\n${fileURL}`, "utf8"),
        ]);
      }
      try {
        await clipboard.write([new ClipboardItem(entries)]);
      } catch {
        // A platform that rejects the raw format would otherwise take the
        // plain-text path down with it — the whole write is atomic — so
        // retry with text alone rather than leaving the clipboard untouched.
        await clipboard.write([new ClipboardItem({ "text/plain": absPath })]);
      }
    }),
  );
  // Image-aware terminal paste. When the user presses Ctrl/Cmd+V in a
  // terminal and the clipboard holds an image (e.g. Snipping Tool /
  // Print Screen / ShareX / Greenshot), xterm's text-only paste does
  // nothing. This handler returns a usable file path the renderer can
  // type into the terminal instead — Claude Code, Codex, etc. then
  // read the image off disk.
  //
  // Resolution order:
  //   1. If the clipboard already contains a file path (CF_HDROP on
  //      Windows, public.file-url on macOS, text/uri-list on Linux)
  //      that points to an existing image file, return it as-is —
  //      avoids saving the screenshot twice when the source tool
  //      (ShareX etc.) already wrote it to disk.
  //   2. Otherwise read the raw bitmap from the clipboard, save it as
  //      a PNG to ~/Pictures/Screenshots/strideterm-<timestamp>.png
  //      (created if missing) and return the new path.
  //   3. If neither path nor bitmap is in the clipboard, return
  //      { ok: false } so the renderer falls back to plain-text paste.
  handle("clipboard:paste-image", async () =>
    withOperationPromise({ opId: "clipboard:paste-image" }, async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- runtime payload type is open by design
      const settings = (runtime.getPayload() as any)?.appState?.settings || {};
      // Master switch — when off, defense-in-depth bail before we touch
      // the clipboard or the filesystem. The renderer also skips its
      // paste interception in this state, so a well-behaved client never
      // hits this handler; an old/buggy one still can't accidentally
      // write a PNG to disk.
      if (settings.clipboardImagePasteEnabled === false) {
        return { ok: false, reason: "disabled" };
      }

      const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tif", ".tiff"]);

      // Electron 44 hands every clipboard entry over as a Blob keyed by MIME
      // type, so the raw byte reads below go through one read() + getType()
      // instead of the old synchronous readBuffer(format).
      async function readClipboardBytes(mimetype: string): Promise<Buffer | null> {
        try {
          const items = await clipboard.read();
          for (const item of items) {
            if (!item.types.includes(mimetype)) continue;
            const blob = await item.getType(mimetype);
            // getType() also resolves to a ClipboardBookmark for the bookmark
            // format — narrow so a non-Blob can't reach Buffer.from().
            if (!(blob instanceof Blob)) continue;
            return Buffer.from(await blob.arrayBuffer());
          }
        } catch {
          // Format unavailable or rejected by the platform — same as absent.
        }
        return null;
      }

      async function pathFromClipboard(): Promise<string | null> {
        try {
          if (process.platform === "win32") {
            const buf = await readClipboardBytes(osClipboardFormat("CF_HDROP"));
            if (!buf || buf.length < 20) return null;
            const offset = buf.readUInt32LE(0);
            const wide = buf.readUInt32LE(16) !== 0;
            const tail = buf.subarray(offset);
            const text = wide ? tail.toString("utf16le") : tail.toString("ascii");
            const first = text.split("\0").filter(Boolean)[0];
            return first || null;
          }
          if (process.platform === "darwin") {
            const buf = await readClipboardBytes(osClipboardFormat("public.file-url"));
            if (!buf || buf.length === 0) return null;
            const url = buf.toString("utf8").trim();
            if (!url.startsWith("file:")) return null;
            return fileURLToPath(new URL(url));
          }
          const buf = await readClipboardBytes(osClipboardFormat("text/uri-list"));
          if (!buf || buf.length === 0) return null;
          const first = buf
            .toString("utf8")
            .split("\n")
            .map((s) => s.trim())
            .find((s) => s && !s.startsWith("#"));
          if (!first || !first.startsWith("file:")) return null;
          return fileURLToPath(new URL(first));
        } catch {
          return null;
        }
      }

      const clipPath = await pathFromClipboard();
      if (clipPath) {
        const ext = path.extname(clipPath).toLowerCase();
        if (IMAGE_EXTS.has(ext)) {
          try {
            const s = await stat(clipPath);
            if (s.isFile()) {
              return { ok: true, path: clipPath, source: "clipboard-path" };
            }
          } catch {
            // Path was in the clipboard but the file is gone — fall through to bitmap save.
          }
        }
      }

      // The bitmap arrives as PNG bytes directly — 44 dropped readImage()
      // and with it the NativeImage round-trip the old toPNG() needed.
      const png = await readClipboardBytes("image/png");
      if (!png || png.length === 0) {
        return { ok: false, reason: "no-image" };
      }
      // Resolve the target directory. Honour `clipboardImagePasteDir` if
      // the user set it (with `~/` expansion for cross-platform comfort);
      // otherwise fall back to a sensible OS default — macOS users expect
      // screenshots on Desktop, Windows/Linux on Pictures/Screenshots.
      const configured =
        typeof settings.clipboardImagePasteDir === "string" ? settings.clipboardImagePasteDir.trim() : "";
      function osDefaultDir(): string {
        if (process.platform === "darwin") return path.join(homedir(), "Desktop");
        return path.join(homedir(), "Pictures", "Screenshots");
      }
      function expandHome(p: string): string {
        if (p === "~") return homedir();
        if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(homedir(), p.slice(2));
        return p;
      }
      const dir = configured ? expandHome(configured) : osDefaultDir();
      try {
        await mkdir(dir, { recursive: true });
      } catch (err) {
        return { ok: false, reason: `mkdir-failed:${(err as Error)?.message || "unknown"}` };
      }
      // ISO-ish timestamp, filename-safe (no colons/dots).
      const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const dest = path.join(dir, `strideterm-${ts}.png`);
      try {
        await writeFile(dest, png);
      } catch (err) {
        return { ok: false, reason: `write-failed:${(err as Error)?.message || "unknown"}` };
      }
      return { ok: true, path: dest, source: "saved" };
    }),
  );
  handle("file:open-in-editor", async (event, payload) =>
    withOperationPromise({ opId: "file:open-in-editor" }, async () => {
      const { absPath, editor } = payload || {};
      if (typeof absPath !== "string" || !absPath) return { ok: false, error: "Missing absPath" };
      // Defense in depth: even though this handler is renderer-only (the
      // remote-server stub returns 501), don't make it a free-form
      // command-execution primitive if the renderer is ever XSS'd. Allow
      // only bare command names — no path separators, no quotes, no shell
      // metacharacters that would let an attacker craft `editor=sh -c ...`.
      const rawEditor = typeof editor === "string" ? editor.trim() : "";
      let editorCmd = "";
      if (rawEditor) {
        if (!/^[A-Za-z0-9_+.-]+$/.test(rawEditor)) {
          return { ok: false, error: "Editor command must be a single bare program name (PATH-resolved)" };
        }
        editorCmd = rawEditor;
      }
      const { spawn } = await import("node:child_process");
      try {
        if (editorCmd) {
          // Passing the path as an argument to the user's own editor never
          // runs it, so this branch needs no confirmation.
          spawn(editorCmd, [absPath], { detached: true, stdio: "ignore" }).unref();
        } else {
          // Fallback: open with OS default application — same confirmation as
          // terminal path links, so Files can't be used to sidestep it.
          if (isRiskyExecutable(absPath)) {
            const choice = await confirmRiskyOpen(event, absPath);
            if (choice === "cancel") return { ok: true };
            if (choice === "reveal") {
              shell.showItemInFolder(absPath);
              return { ok: true };
            }
          }
          await shell.openPath(absPath);
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    }),
  );
  handle("file:info", async (_event, payload) =>
    withOperationPromise({ opId: "file:info" }, async () => {
      const p = validateIpc(fileReadSchema, payload, "file:info");
      return fm.getFileInfo(p.rootPath, p.relativePath);
    }),
  );
  handle("file:git-status", async (_event, payload) =>
    withOperationPromise({ opId: "file:git-status" }, async () => {
      const p = validateIpc(fileGitStatusSchema, payload, "file:git-status");
      return fm.getGitFileStatus(p.rootPath, { includeIgnored: !!p.includeIgnored });
    }),
  );
  handle("file:git-refs", async (_event, payload) =>
    withOperationPromise({ opId: "file:git-refs" }, async () => {
      const p = validateIpc(fileGitRefsSchema, payload, "file:git-refs");
      return fm.getGitRefs(p.rootPath, p.relativePath || "");
    }),
  );
  handle("file:git-diff", async (_event, payload) =>
    withOperationPromise({ opId: "file:git-diff" }, async () => {
      const p = validateIpc(fileGitDiffSchema, payload, "file:git-diff");
      return fm.computeFileDiff(p.rootPath, p.relativePath, {
        source: p.source,
        revisionRef: p.revisionRef || "",
        baseRef: p.baseRef || "",
        targetRef: p.targetRef || "",
        basePath: p.basePath,
      });
    }),
  );

  handle("file:commit-files", async (_event, payload) =>
    withOperationPromise({ opId: "file:commit-files" }, async () => {
      const p = validateIpc(fileCommitFilesSchema, payload, "file:commit-files");
      return fm.getCommitFiles(p.rootPath, p.hash);
    }),
  );

  handle("file:commit-diff", async (_event, payload) =>
    withOperationPromise({ opId: "file:commit-diff" }, async () => {
      const p = validateIpc(fileCommitDiffSchema, payload, "file:commit-diff");
      return fm.computeCommitFileDiff(p.rootPath, p.relativePath, p.hash);
    }),
  );

  handle("dialog:browse-directory", async (event, defaultPath) =>
    withOperationPromise({ opId: "dialog:browse-directory" }, async () => {
      const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await dialog.showOpenDialog(win as any, {
        properties: ["openDirectory"],
        defaultPath: defaultPath || undefined,
      });
      return result.canceled ? null : result.filePaths[0] || null;
    }),
  );

  // Native picker for upload sources (files and / or folders, several at once). Desktop only: the user chose
  // the paths themselves, so they are not subject to the workspace-root allow-list.
  handle("dialog:browse-paths", async (event, options) =>
    withOperationPromise({ opId: "dialog:browse-paths" }, async () => {
      const input = validateIpc(browsePathsSchema, options ?? {}, "dialog:browse-paths");
      const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
      const properties: Array<"openFile" | "openDirectory" | "multiSelections"> = ["multiSelections"];
      if (input.files !== false) properties.push("openFile");
      if (input.directories === true) properties.push("openDirectory");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await dialog.showOpenDialog(win as any, {
        title: input.title,
        properties,
        defaultPath: input.defaultPath || undefined,
      });
      return result.canceled ? [] : result.filePaths;
    }),
  );

  handle(
    "dialog:browse-file",
    async (event, options: { defaultPath?: string; filters?: Electron.FileFilter[]; readContent?: boolean } = {}) =>
      withOperationPromise({ opId: "dialog:browse-file" }, async () => {
        const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const result = await dialog.showOpenDialog(win as any, {
          properties: ["openFile"],
          defaultPath: options.defaultPath || undefined,
          filters: options.filters || [],
        });
        const filePath = result.canceled ? null : result.filePaths[0] || null;
        // When the caller asks for the content, read it here. The user picked
        // the file via the native dialog, so it is intentionally NOT subject to
        // the workspace-root allow-list that gates file:read (a patch is
        // commonly opened from Downloads, outside any workspace).
        if (filePath && options.readContent) {
          const content = await readFile(filePath, "utf8");
          return { path: filePath, content };
        }
        return filePath;
      }),
  );

  handle(
    "dialog:save-file",
    async (event, options: { defaultPath?: string; filters?: Electron.FileFilter[]; content?: string } = {}) =>
      withOperationPromise({ opId: "dialog:save-file" }, async () => {
        const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const result = await dialog.showSaveDialog(win as any, {
          defaultPath: options.defaultPath || undefined,
          filters: options.filters || [],
        });
        if (result.canceled || !result.filePath) return null;
        // When the caller supplies `content`, write it to the chosen path here.
        // The user explicitly picked this destination via the native dialog, so
        // it is intentionally NOT subject to the workspace-root allow-list that
        // gates file:write (the patch is commonly saved to Downloads).
        if (typeof options.content === "string") {
          await writeFile(result.filePath, options.content, "utf8");
        }
        return result.filePath;
      }),
  );

  on("terminal:resize", (_event, sessionId, size) => {
    try {
      const validated = validateIpc(terminalResizeSchema, size, "terminal:resize");
      const reviewOwner = runtime.reviewAgentPreparationSessionOwner(sessionId);
      const ownerWindowId = reviewOwner || runtime.sshTestSessionOwner(sessionId);
      if (isReviewAgentSetupSession(sessionId)) {
        if (ownerWindowId && ownerWindowId === getWindowIdByWebContentsId?.(_event.sender.id))
          runtime.reviewAgentPreparationResize(sessionId, validated.cols, validated.rows, ownerWindowId);
        return;
      }
      if (runtime.isPrivateSshOperationSessionId(sessionId) && !ownerWindowId) return;
      if (ownerWindowId) {
        const callerWindowId = getWindowIdByWebContentsId?.(_event.sender.id);
        if (callerWindowId !== ownerWindowId) return;
        runtime.sshTestResize(String(sessionId), validated.cols, validated.rows, ownerWindowId);
        return;
      }
      runtime.resizeSession(sessionId, validated, getWindowIdByWebContentsId?.(_event.sender.id) || undefined);
    } catch {
      // Non-critical: silently ignore malformed resize events
    }
  });

  on("terminal:input", (event, sessionId, data, originWorkspaceId, pointerArrival, replyToSeq) => {
    if (typeof sessionId === "string" && typeof data === "string") {
      const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
      const reviewOwner = isReviewAgentSetupSession(sessionId)
        ? runtime.reviewAgentPreparationSessionOwner(sessionId)
        : undefined;
      const ownerWindowId = reviewOwner || runtime.sshTestSessionOwner(sessionId);
      if (isReviewAgentSetupSession(sessionId)) {
        if (windowId === ownerWindowId) runtime.reviewAgentPreparationWrite(sessionId, data, ownerWindowId);
        return;
      }
      if (runtime.isPrivateSshOperationSessionId(sessionId) && !ownerWindowId) return;
      if (ownerWindowId) {
        if (windowId !== ownerWindowId) return;
        runtime.sshTestWrite(sessionId, data, ownerWindowId);
        return;
      }
      // `originWorkspaceId` is the workspace whose UI the user typed in; the
      // runtime validates it before crediting that workspace with work.
      const origin = typeof originWorkspaceId === "string" ? originWorkspaceId : undefined;
      // Present when `data` is a click synthesised from a tap: the pointer
      // motion to deliver first (see wsTerminalInputSchema.pointerArrival).
      const arrival = typeof pointerArrival === "string" && pointerArrival.length <= 256 ? pointerArrival : undefined;
      if (typeof replyToSeq === "number") {
        runtime.writeToSession(sessionId, data, windowId || undefined, origin, arrival, {
          source: `ipc:${event.sender.id}`,
          seq: replyToSeq,
        });
      } else runtime.writeToSession(sessionId, data, windowId || undefined, origin, arrival);
    }
  });

  on("terminal:submit", (event, sessionId, text, originWorkspaceId) => {
    const parsed = terminalSubmitSchema.safeParse([sessionId, text, originWorkspaceId]);
    if (!parsed.success) return;
    const [validSessionId, validText, validOrigin] = parsed.data;
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    const reviewOwner = isReviewAgentSetupSession(validSessionId)
      ? runtime.reviewAgentPreparationSessionOwner(validSessionId)
      : undefined;
    const ownerWindowId = reviewOwner || runtime.sshTestSessionOwner(validSessionId);
    if (isReviewAgentSetupSession(validSessionId)) {
      if (windowId === ownerWindowId) runtime.reviewAgentPreparationSubmit(validSessionId, validText, ownerWindowId);
      return;
    }
    if (runtime.isPrivateSshOperationSessionId(validSessionId) && !ownerWindowId) return;
    if (ownerWindowId) {
      if (windowId === ownerWindowId) runtime.sshTestWrite(validSessionId, `${validText}\r`, ownerWindowId);
      return;
    }
    runtime.submitToSession(validSessionId, validText, windowId || undefined, validOrigin);
  });

  // Renderer-side diagnostics (e.g. WebGL pre-flight result) routed into the
  // main-process logger. Validates inputs because the channel is exposed to
  // the renderer and could be flooded by a buggy/compromised page.
  const rendererLog = getLogger("renderer");
  on("log:renderer", (_event, level, message, meta) => {
    if (typeof message !== "string" || message.length === 0 || message.length > 4000) return;
    const safeMeta = meta && typeof meta === "object" && !Array.isArray(meta) ? (meta as Record<string, unknown>) : {};
    switch (level) {
      case "error":
        rendererLog.error(message, safeMeta);
        return;
      case "warn":
        rendererLog.warn(message, safeMeta);
        return;
      case "debug":
        rendererLog.debug(message, safeMeta);
        return;
      case "info":
      default:
        rendererLog.info(message, safeMeta);
    }
  });

  return () => {
    for (const controller of githubReadRequests.values()) controller.abort();
    githubReadRequests.clear();
    subscriptions.forEach((unsubscribe) => unsubscribe());
    for (const windowId of [...peerSockets.keys()]) closePeerSocket(windowId, 1001, "shutting down");
    for (const { sender, listener } of sshTestOwnerDestroyHandlers.values()) {
      sender.removeListener("destroyed", listener);
    }
    sshTestOwnerDestroyHandlers.clear();
    for (const channel of registeredHandleChannels) {
      ipcMain.removeHandler(channel);
    }
    for (const channel of registeredListenerChannels) {
      ipcMain.removeAllListeners(channel);
    }
  };
}
