import {
  automationRunFinishedSchema,
  type AutomationRunFinished,
} from "../electron/shared/automation-events-channel.js";
import {
  sshFileTransferFinishedSchema,
  sshFileTransferProgressSchema,
  type SshFileTransferFinished,
  type SshFileTransferProgress,
} from "../electron/shared/ssh-file-events.js";
import { reviewGitOperationEventSchema, type ReviewGitOperationEvent } from "../electron/shared/review-git-events.js";
import {
  azureClosedPrCleanupFinishedSchema,
  type AzureClosedPrCleanupFinished,
} from "../electron/shared/azure-closed-pr-cleanup-events.js";
import {
  closedPrCleanupFinishedSchema,
  type ClosedPrCleanupFinished,
} from "../electron/shared/closed-pr-cleanup-events.js";
import { sandboxDeniedRequestSchema } from "../electron/shared/sandbox-events.js";
import type { SandboxDeniedRequest } from "../electron/shared/sandbox.js";
import { peerHostNoteChangedSchema, type PeerHostNoteChanged } from "../electron/shared/peer-host-note-events.js";
import {
  peerAttachmentCopyFinishedSchema,
  peerAttachmentCopyProgressSchema,
  type PeerAttachmentCopyFinished,
  type PeerAttachmentCopyProgress,
} from "../electron/shared/peer-attachment-copy-events.js";
import { operationFinishedSchema, type OperationFinished } from "../electron/shared/operation-events.js";
import type { ProfilePayload } from "../electron/backend/ipc-schemas.js";
import { approvalRecordedSchema, type ApprovalRecorded } from "../electron/shared/approval-events.js";
import { mobileSessionStartedSchema, type MobileSessionStarted } from "../electron/shared/mobile-session-events.js";
import { remoteAuthFailuresSchema, type RemoteAuthFailures } from "../electron/shared/remote-access.js";
import {
  notificationTargetRemovedSchema,
  type NotificationTargetRemoved,
} from "../electron/shared/notification-lifecycle.js";
import {
  performanceSnapshotSchema,
  cpuProfileCaptureResultSchema,
  revealResultSchema,
} from "../electron/shared/performance.js";
import { rlog } from "./lib/renderer-log.js";
import {
  normalizeAttachmentList,
  parseAttachmentRead,
  parseAttachmentRecord,
  parseOk,
  parseUploadBegin,
  parseUploadChunk,
  type AttachmentDeleteRequest,
  type AttachmentWorkspaceRequest,
} from "./attachments.js";
import type {
  AttachmentReadRequest,
  AttachmentTransferRequest,
  AttachmentUploadBeginRequest,
  AttachmentUploadChunkRequest,
} from "../electron/shared/attachment-upload.js";
import type { Handler, EventHub, Transport } from "./transport-types.js";

// ---------------------------------------------------------------------------

export function createEventHub(): EventHub {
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

export function createRemoteClientId(): string {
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
export function detailEndpointFor(resource: string): string | null {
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

export function bindElectronTransport(): Transport {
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
