import { SshManager } from "./ssh/ssh-manager.js";
import { createSshTmuxService, isSshTmuxSessionId } from "./ssh/ssh-tmux-service.js";
import { resolveSshLaunchVia } from "../shared/ssh-connection.js";
import { APP_CONFIG } from "../../config/app-config.js";
import { prepareSystemSshProbe } from "./session-manager.js";
import { createSshFileHandlers } from "./ssh/runtime-ssh-file-handlers.js";
import { createSessionId } from "./default-state.js";
import * as fm from "./file-manager.js";
import type { SshKeyTransferState, SshConnectionTestState } from "../shared/types/ssh.js";
import type { SshTestRecord, RuntimeSharedState, ReviewAgentPreparationRecord } from "./runtime-shared-state.js";
import type { Client as Ssh2Client, SFTPWrapper } from "ssh2";
import { OPERATION_KIND_REVIEW_AGENT_PREPARE } from "../shared/operation-events.js";
import { parseRemoteViewerId } from "./viewer-id.js";
import { createSshCommandService } from "./ssh/ssh-command-service.js";
import { createSshMcpBroker } from "./ssh/ssh-mcp-broker.js";
import { getAgentSshMcpEligibility } from "../shared/agent-ssh.js";
import { isVerifiedSshTestExit, SshTestMarkerCapture } from "./ssh/ssh-test-marker.js";
import {
  sshTestStartSchema,
  sshTestStopSchema,
  sshKeyTransferStartSchema,
  sshKeyTransferStopSchema,
} from "./ipc-schemas.js";
import { randomUUID } from "node:crypto";
import os from "node:os";
import type { WorkspaceState, AppState } from "../shared/types/state.js";
import { clone } from "./runtime-utils.js";
import type { AuthConfig } from "./ssh/ssh-auth.js";
import { derivePublicKeyLine, installPublicKey } from "./ssh/ssh-key-install.js";
import type { RuntimeDependencies } from "./runtime-context.js";
import type { createOperationRegistry } from "./operation-registry.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeSshLate {
  readonly sessions: Untyped;
  readonly operations: ReturnType<typeof createOperationRegistry>;
  readonly invalidateReviewAgentOwner: (ownerWindowId: string) => Map<string, number>;
}

export interface RuntimeSshCtx {
  late: RuntimeSshLate;
  dependencies: RuntimeDependencies;
  store: Untyped;
  credentialStore: Untyped;
  getState: () => AppState;
  userDataPath: string;
  shared: RuntimeSharedState;
  getWindowProfileId: (windowId: string | undefined) => string | null;
  cleanupReviewAgentPreparation: (record: ReviewAgentPreparationRecord) => void;
  syncJiraPolling: () => Promise<void>;
}

export function createRuntimeSsh(ctx: RuntimeSshCtx) {
  const {
    late,
    dependencies,
    store,
    credentialStore,
    getState,
    userDataPath,
    shared,
    getWindowProfileId,
    cleanupReviewAgentPreparation,
    syncJiraPolling,
  } = ctx;
  const SshManagerImpl = dependencies.SshManager || SshManager;
  const sshManager = new SshManagerImpl({ store, credentialStore, logger: log });
  const sshTmux = createSshTmuxService({
    sshManager,
    getEffectiveLaunchMode: (host) =>
      resolveSshLaunchVia(
        host.advanced?.launchVia,
        getState().settings?.ssh?.defaultLaunchVia,
        APP_CONFIG.ssh.defaultLaunchVia,
      ),
    prepareExternalProbe: (host, command, mode) =>
      prepareSystemSshProbe(host, sshManager, getState().settings?.ssh, command, mode, userDataPath),
  });
  const sshFile = createSshFileHandlers({
    sshManager,
    getState,
    emit: (channel, payload) => shared.events.emit(channel, payload),
    getWindowProfileId,
    getEffectiveLaunchMode: (host) =>
      resolveSshLaunchVia(
        host.advanced?.launchVia,
        getState().settings?.ssh?.defaultLaunchVia,
        APP_CONFIG.ssh.defaultLaunchVia as "ssh2" | "system-ssh" | "wsl",
      ),
    createSessionId,
    rootsForProfile: (profileId) => fm.allowedRootsForProfile(profileId),
  });
  const { service: sshFileService, sshFileAgent, ...sshFileApi } = sshFile;
  const enableAgentSshMcp = dependencies.enableAgentSshMcp === true;
  type SshKeyTransferRecord = {
    ownerWindowId: string;
    profileId: string;
    hostId: string;
    keyId: string;
    status: SshKeyTransferState["status"];
    resultStatus?: "installed" | "already-installed";
    installed?: boolean;
    remoteMayHaveChanged?: boolean;
    cancelled: boolean;
    sessionIds: Set<string>;
  };
  const sshKeyTransfers = new Map<string, SshKeyTransferRecord>();
  const sshTransferSessionOwners = new Map<string, string>();
  const sshKeyTransferLocks = new Map<string, Promise<void>>();
  const isSshTestSessionId = (sessionId: unknown): sessionId is string =>
    typeof sessionId === "string" && sessionId.startsWith("ssh-test:");
  const isSshKeyTransferSessionId = (sessionId: unknown): sessionId is string =>
    typeof sessionId === "string" && sessionId.startsWith("ssh-transfer:");
  const isSshMcpSessionId = (sessionId: unknown): sessionId is string =>
    typeof sessionId === "string" && sessionId.startsWith("ssh-mcp:");
  const isSshFileSessionId = (sessionId: unknown): sessionId is string =>
    typeof sessionId === "string" && sessionId.startsWith("ssh-file:");
  const isPrivateSshOperationSessionId = (sessionId: unknown): sessionId is string =>
    isSshTestSessionId(sessionId) ||
    isSshKeyTransferSessionId(sessionId) ||
    isSshMcpSessionId(sessionId) ||
    isSshFileSessionId(sessionId) ||
    isSshTmuxSessionId(sessionId);
  const isSshTestSession = (sessionId: unknown): sessionId is string =>
    isSshTestSessionId(sessionId) && shared.sshTestSessions.has(sessionId);
  const isPrivateSshOperationSession = (sessionId: unknown): boolean =>
    isSshTestSession(sessionId) ||
    (isSshKeyTransferSessionId(sessionId) && sshTransferSessionOwners.has(sessionId)) ||
    (typeof sessionId === "string" && sessionId.startsWith("ssh-mcp:")) ||
    isSshFileSessionId(sessionId) ||
    isSshTmuxSessionId(sessionId);
  const emitSshTestState = (sessionId: string, status: SshTestRecord["status"], error?: string) => {
    const record = shared.sshTestSessions.get(sessionId);
    if (!record || record.status === "cancelled") return;
    record.status = status;
    shared.events.emit("ssh:test:state", {
      sessionId,
      mode: record.mode,
      status,
      ...(error ? { error } : {}),
    } satisfies SshConnectionTestState);
  };
  const emitSshKeyTransferState = (operationId: string, status: SshKeyTransferState["status"], error?: string) => {
    const record = sshKeyTransfers.get(operationId);
    if (!record || (record.cancelled && status !== "cancelled")) return;
    record.status = status;
    shared.events.emit("ssh:key-transfer:state", {
      operationId,
      hostId: record.hostId,
      keyId: record.keyId,
      status,
      ...(record.installed === undefined ? {} : { installed: record.installed }),
      ...(record.remoteMayHaveChanged ? { remoteMayHaveChanged: true } : {}),
      ...(error ? { error } : {}),
    } satisfies SshKeyTransferState);
  };
  const sshTransferOwnerForSession = (sessionId: string): string | undefined => {
    const operationId = sshTransferSessionOwners.get(sessionId);
    return operationId ? sshKeyTransfers.get(operationId)?.ownerWindowId : undefined;
  };
  const sshKeyTransferShouldContinue = (operationId: string, record: SshKeyTransferRecord): boolean =>
    sshKeyTransfers.get(operationId) === record && !record.cancelled && !shared.sshTestShuttingDown;
  async function withSshKeyTransferLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = sshKeyTransferLocks.get(key) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => (release = resolve));
    const tail = previous.catch(() => {}).then(() => current);
    sshKeyTransferLocks.set(key, tail);
    await previous.catch(() => {});
    try {
      return await operation();
    } finally {
      release();
      if (sshKeyTransferLocks.get(key) === tail) sshKeyTransferLocks.delete(key);
    }
  }
  function openSftp(client: Ssh2Client): Promise<SFTPWrapper> {
    return new Promise((resolve, reject) => {
      client.sftp((error, sftp) => (error ? reject(error) : resolve(sftp)));
    });
  }
  async function stopOwnedSshKeyTransfer(operationId: string, ownerWindowId: string): Promise<void> {
    const record = sshKeyTransfers.get(operationId);
    if (!record || record.ownerWindowId !== ownerWindowId) return;
    const terminal = ["installed", "already-installed", "verification-failed", "error"].includes(record.status);
    if (!terminal) emitSshKeyTransferState(operationId, "cancelled");
    record.cancelled = true;
    try {
      await Promise.all([...record.sessionIds].map((sessionId) => sshManager.stop(sessionId).catch(() => {})));
    } finally {
      sshKeyTransfers.delete(operationId);
      for (const sessionId of record.sessionIds) sshTransferSessionOwners.delete(sessionId);
    }
  }
  async function stopOwnedSshTest(sessionId: string, ownerWindowId: string): Promise<void> {
    const record = shared.sshTestSessions.get(sessionId);
    if (!record || record.ownerWindowId !== ownerWindowId) return;
    if (record.status !== "authenticated" && record.status !== "error" && record.status !== "disconnected") {
      emitSshTestState(sessionId, "cancelled");
    }
    try {
      if (record.mode === "ssh2") await sshManager.stop(sessionId).catch(() => {});
      else late.sessions.removeSession(sessionId);
    } finally {
      shared.sshTestSessions.delete(sessionId);
    }
  }
  async function stopAllSshTests(): Promise<void> {
    shared.sshTestShuttingDown = true;
    sshTmux.close();
    await Promise.all(
      [...shared.sshTestSessions.entries()].map(([sessionId, record]) =>
        stopOwnedSshTest(sessionId, record.ownerWindowId),
      ),
    );
    await Promise.all(
      [...sshKeyTransfers.entries()].map(([operationId, record]) =>
        stopOwnedSshKeyTransfer(operationId, record.ownerWindowId),
      ),
    );
    for (const profile of getState().profiles || []) {
      for (const operation of late.operations.list(profile.id)) {
        if (
          operation.kind === OPERATION_KIND_REVIEW_AGENT_PREPARE &&
          (operation.status === "accepted" || operation.status === "running")
        ) {
          shared.cancelledReviewAgentPreparationOperations.add(operation.operationId);
        }
      }
    }
    for (const record of shared.reviewAgentPreparations.values()) late.invalidateReviewAgentOwner(record.ownerWindowId);
    await Promise.all(
      [...shared.reviewAgentPreparations.values()].map(async (record) => {
        record.cancelled = true;
        cleanupReviewAgentPreparation(record);
      }),
    );
  }
  function sshTmuxOwner(windowId: string) {
    const profileId = parseRemoteViewerId(windowId) ? "" : getWindowProfileId(windowId) || "";
    return { windowId, profileId };
  }

  async function startMcpBroker(): Promise<void> {
    shared.sshMcpCommandService = createSshCommandService({
      sshManager,
      getEffectiveLaunchMode: (host) =>
        resolveSshLaunchVia(
          host.advanced?.launchVia,
          getState().settings?.ssh?.defaultLaunchVia,
          APP_CONFIG.ssh.defaultLaunchVia as "ssh2" | "system-ssh" | "wsl",
        ),
    });
    const createBroker = dependencies.createSshMcpBroker || createSshMcpBroker;
    shared.sshMcpBroker = createBroker({
      service: shared.sshMcpCommandService,
      files: sshFileAgent,
      isGrantLive: (grant) => {
        const state = getState();
        const workspace = state.workspaces.find((item) => item.id === grant.workspaceId);
        const profileId = String(workspace?.profileId || "default");
        const profileExists = state.profiles.some((profile) => profile.id === grant.profileId);
        const panel = workspace?.panels.find((item) => item.id === grant.panelId);
        const session = shared.sessionsForSshMcp?.sessions.get(grant.sessionId);
        return Boolean(
          profileExists &&
          profileId === grant.profileId &&
          workspace &&
          panel &&
          (panel.sshMcpEnabled === true || workspace.sshMcpEnabled === true) &&
          !panel.launch &&
          panel.command === grant.command &&
          getAgentSshMcpEligibility(panel.command).supported &&
          session?.status === "running" &&
          session.workspaceId === grant.workspaceId &&
          session.panelId === grant.panelId &&
          session.kind !== "ssh",
        );
      },
    });
    await shared.sshMcpBroker.start();
  }

  function subscribe(): void {
    // Forward SSH events onto the runtime event bus so Electron IPC and the
    // remote WebSocket relay can pick them up via runtime.on("ssh:*", …).
    for (const channel of [
      "ssh:auth-prompt",
      "ssh:auth-prompt-cancel",
      "ssh:host-key-change",
      "ssh:connection-state",
      "ssh:state",
    ]) {
      sshManager.on(channel, (payload: unknown) => {
        const event =
          payload && typeof payload === "object"
            ? (payload as { sessionId?: string; status?: string; error?: string })
            : {};
        const sessionId = event.sessionId;
        if (isSshMcpSessionId(sessionId)) return;
        // Private operations forward prompts to the owner only and keep connection status out of the terminal UI.
        if ((isSshFileSessionId(sessionId) || isSshTmuxSessionId(sessionId)) && channel === "ssh:connection-state")
          return;
        const testRecord = sessionId ? shared.sshTestSessions.get(sessionId) : undefined;
        if (testRecord && sessionId && channel === "ssh:connection-state") {
          if (event.status === "connected") emitSshTestState(sessionId, "authenticated");
          else if (event.status === "error") emitSshTestState(sessionId, "error", event.error);
          else if (event.status === "disconnected" && testRecord.status !== "authenticated") {
            emitSshTestState(sessionId, "disconnected");
          }
        }
        shared.events.emit(channel, payload);
        if (
          isSshTestSession(sessionId) &&
          channel === "ssh:connection-state" &&
          (event.status === "error" || event.status === "disconnected")
        ) {
          shared.sshTestSessions.delete(sessionId!);
        }
      });
    }
    late.sessions.on("ssh:connection-state", (payload: unknown) => {
      const event = payload as { sessionId?: string; status?: string; error?: string };
      if (isSshTestSession(event.sessionId)) {
        if (event.status === "process-running") emitSshTestState(event.sessionId, "process-running");
        else if (event.status === "error") emitSshTestState(event.sessionId, "error", event.error);
        else if (event.status === "disconnected") emitSshTestState(event.sessionId, "disconnected");
      }
      shared.events.emit("ssh:connection-state", payload);
    });
    shared.events.on("state:updated", () => {
      sshTmux.closeStaleWindows(getWindowProfileId);
      void shared.sshMcpBroker?.revokeInvalid();
      void shared.internalMcpBroker?.revokeInvalid();
      void shared.reviewGitBroker?.revokeInvalid();
      void syncJiraPolling();
      const state = getState();
      for (const [sessionId, record] of shared.sshTestSessions) {
        const slot = (state.windowSlots || []).find((item) => item.id === record.ownerWindowId);
        if (slot?.profileId !== record.profileId) void stopOwnedSshTest(sessionId, record.ownerWindowId);
      }
      for (const [operationId, record] of sshKeyTransfers) {
        const slot = (state.windowSlots || []).find((item) => item.id === record.ownerWindowId);
        if (slot?.profileId !== record.profileId) void stopOwnedSshKeyTransfer(operationId, record.ownerWindowId);
      }
      for (const record of shared.reviewAgentPreparations.values()) {
        if (getWindowProfileId(record.ownerWindowId) !== record.profileId) {
          late.invalidateReviewAgentOwner(record.ownerWindowId);
          record.cancelled = true;
          cleanupReviewAgentPreparation(record);
        }
      }
      for (const profile of state.profiles || []) {
        for (const operation of late.operations.list(profile.id)) {
          if (
            operation.kind === OPERATION_KIND_REVIEW_AGENT_PREPARE &&
            (operation.status === "accepted" || operation.status === "running") &&
            getWindowProfileId(String(operation.intent.ownerWindowId || "")) !== operation.profileId
          )
            shared.cancelledReviewAgentPreparationOperations.add(operation.operationId);
        }
      }
    });
    late.sessions.on("terminal:exit", (payload: { sessionId?: string; exitCode?: number }) => {
      if (!payload.sessionId || !isSshTestSession(payload.sessionId)) return;
      const record = shared.sshTestSessions.get(payload.sessionId);
      if (!record || ["cancelled", "authenticated", "error", "disconnected"].includes(record.status)) return;
      if (record.probeMarker) {
        if (isVerifiedSshTestExit(record.probeCapture?.matched === true, payload.exitCode)) {
          emitSshTestState(payload.sessionId, "authenticated");
        } else if (record.probeCapture?.matched) {
          emitSshTestState(
            payload.sessionId,
            "error",
            `OpenSSH returned the verification marker but exited with code ${payload.exitCode ?? "unknown"}.`,
          );
        } else if (payload.exitCode === 0) {
          emitSshTestState(
            payload.sessionId,
            "error",
            "OpenSSH exited without returning the verification marker; authentication was not verified.",
          );
        } else {
          emitSshTestState(
            payload.sessionId,
            "error",
            `OpenSSH exited with code ${payload.exitCode ?? "unknown"} before the verification command completed.`,
          );
        }
      } else {
        emitSshTestState(payload.sessionId, "disconnected");
      }
      queueMicrotask(() => late.sessions.removeSession(payload.sessionId!));
    });
  }

  return {
    sshFileService,
    sshManager,
    enableAgentSshMcp,
    isSshMcpSessionId,
    isSshTestSessionId,
    isSshKeyTransferSessionId,
    sshFileApi,
    sshFile,
    stopAllSshTests,
    startMcpBroker,
    subscribe,
    api: {
      sshTestSessionOwner(sessionId: unknown): string | undefined {
        if (typeof sessionId !== "string") return undefined;
        return (
          shared.sshTestSessions.get(sessionId)?.ownerWindowId ||
          sshTransferOwnerForSession(sessionId) ||
          sshFile.sshFileSessionOwner(sessionId) ||
          sshTmux.ownerOf(sessionId)
        );
      },
      sshTmuxList(payload: unknown, windowId: string) {
        return sshTmux.list(payload, sshTmuxOwner(windowId));
      },
      sshTmuxPreview(payload: unknown, windowId: string) {
        return sshTmux.preview(payload, sshTmuxOwner(windowId));
      },
      sshTmuxCancel(payload: unknown, windowId: string) {
        return sshTmux.cancel(payload, sshTmuxOwner(windowId));
      },
      isPrivateSshOperationSessionId,
      isPrivateSshOperationSession,
      isSshTestSession,
      isSshTestSessionId,
      async sshTestStart(payload: unknown, ownerWindowId: string) {
        if (shared.sshTestShuttingDown) throw new Error("Runtime is shutting down");
        const parsed = sshTestStartSchema.parse(payload);
        const state = getState();
        const slot = (state.windowSlots || []).find((item) => item.id === ownerWindowId);
        if (!slot || slot.profileId !== parsed.profileId) {
          throw new Error("The active window profile changed. Reopen the SSH test and try again.");
        }
        if (!(state.profiles || []).some((profile) => profile.id === parsed.profileId)) {
          throw new Error("Profile not found");
        }

        const mode = resolveSshLaunchVia(
          parsed.draft.advanced?.launchVia,
          state.settings?.ssh?.defaultLaunchVia,
          APP_CONFIG.ssh.defaultLaunchVia,
        );
        const sessionId = `ssh-test:${randomUUID()}`;
        const probeMarker = mode === "ssh2" ? undefined : `STRIDETERM_SSH_TEST_${randomUUID().replaceAll("-", "")}`;
        const draft = {
          ...parsed.draft,
          name: parsed.draft.name || parsed.draft.host,
          advanced: { ...parsed.draft.advanced, launchVia: mode, command: undefined },
          jump: parsed.draft.jump || [],
        };
        const panel = { id: "test", title: `SSH test: ${draft.name}`, command: "", launch: null };
        const workspace = {
          id: sessionId,
          name: `SSH test: ${draft.name}`,
          icon: "terminal",
          color: "",
          kind: "terminal",
          source: "manual",
          pluginId: "",
          cwd: os.homedir(),
          gitRoots: [],
          activeRootPath: "",
          notes: "",
          profileId: parsed.profileId,
          connectionId: "",
          activePanelId: panel.id,
          activeViewId: null,
          splitLayout: null,
          splitViewIds: [],
          panels: [panel],
          review: null,
          quickfix: null,
          starred: false,
          task: null,
        } as unknown as WorkspaceState;
        const record: SshTestRecord = {
          ownerWindowId,
          profileId: parsed.profileId,
          mode,
          status: "connecting",
          ...(probeMarker ? { probeMarker, probeCapture: new SshTestMarkerCapture(probeMarker) } : {}),
        };
        shared.sshTestSessions.set(sessionId, record);
        emitSshTestState(sessionId, "connecting");

        if (mode === "ssh2") {
          void sshManager
            .createSession({
              sessionId,
              inlineHost: draft,
              cols: 80,
              rows: 24,
              authOnly: true,
            })
            .catch((error: unknown) => {
              const current = shared.sshTestSessions.get(sessionId);
              if (!current || current.status === "cancelled") return;
              emitSshTestState(sessionId, "error", (error as Error)?.message || String(error));
            });
        } else {
          const launchState = {
            ...state,
            settings: { ...state.settings, ssh: state.settings?.ssh },
          };
          const host = { ...draft, hostKeyPolicy: draft.hostKeyPolicy || "warn" };
          void (async () => {
            try {
              const shouldContinue = () =>
                shared.sshTestSessions.get(sessionId) === record && record.status !== "cancelled";
              const started =
                mode === "system-ssh"
                  ? await late.sessions.ensureSystemSshSession(
                      launchState,
                      workspace,
                      panel,
                      sessionId,
                      host,
                      shouldContinue,
                      probeMarker,
                    )
                  : await late.sessions.ensureWslSshSession(
                      launchState,
                      workspace,
                      panel,
                      sessionId,
                      host,
                      shouldContinue,
                      probeMarker,
                    );
              if (!shouldContinue()) {
                if (started) late.sessions.removeSession(sessionId);
                return;
              }
              if (!started && record.status === "connecting") {
                emitSshTestState(sessionId, "error", "Could not start the SSH process");
              }
              if (!started) {
                late.sessions.failedSpawns.delete(sessionId);
                shared.sshTestSessions.delete(sessionId);
              }
            } catch (error) {
              if (shared.sshTestSessions.get(sessionId) === record) {
                emitSshTestState(sessionId, "error", (error as Error)?.message || String(error));
                shared.sshTestSessions.delete(sessionId);
              }
            }
          })();
        }
        return { sessionId, mode, status: record.status };
      },
      async sshTestStop(payload: unknown, ownerWindowId: string) {
        const { sessionId } = sshTestStopSchema.parse(payload);
        const record = shared.sshTestSessions.get(sessionId);
        if (!record) {
          if (isSshTestSessionId(sessionId)) return { ok: true };
          throw new Error("SSH test session not found");
        }
        if (record.ownerWindowId !== ownerWindowId) throw new Error("SSH test belongs to another window");
        await stopOwnedSshTest(sessionId, ownerWindowId);
        return { ok: true };
      },
      sshTestWrite(sessionId: string, data: string, ownerWindowId: string) {
        const record = shared.sshTestSessions.get(sessionId);
        if (!record || record.ownerWindowId !== ownerWindowId || record.mode === "ssh2") return false;
        late.sessions.writeToSession(sessionId, data);
        return true;
      },
      sshTestResize(sessionId: string, cols: number, rows: number, ownerWindowId: string) {
        const record = shared.sshTestSessions.get(sessionId);
        if (!record || record.ownerWindowId !== ownerWindowId || record.mode === "ssh2") return false;
        late.sessions.resizeSession(sessionId, cols, rows);
        return true;
      },
      async sshTestStopOwner(ownerWindowId: string) {
        sshTmux.closeWindow(ownerWindowId);
        const pending: Promise<void>[] = [];
        for (const [sessionId, record] of shared.sshTestSessions) {
          if (record.ownerWindowId === ownerWindowId) pending.push(stopOwnedSshTest(sessionId, ownerWindowId));
        }
        for (const [operationId, record] of sshKeyTransfers) {
          if (record.ownerWindowId === ownerWindowId) {
            pending.push(stopOwnedSshKeyTransfer(operationId, ownerWindowId));
          }
        }
        await Promise.all(pending);
      },
      async sshKeysTransferStart(payload: unknown, ownerWindowId: string) {
        if (shared.sshTestShuttingDown) throw new Error("Runtime is shutting down");
        const parsed = sshKeyTransferStartSchema.parse(payload);
        const state = getState();
        const slot = (state.windowSlots || []).find((item) => item.id === ownerWindowId);
        if (!slot || slot.profileId !== parsed.profileId) {
          throw new Error("The active window profile changed. Reopen the key transfer and try again.");
        }
        if (!(state.profiles || []).some((profile) => profile.id === parsed.profileId))
          throw new Error("Profile not found");
        let host: ReturnType<typeof sshManager.getHost>;
        if (parsed.draft) {
          const draft = clone(parsed.draft);
          const hostAddress = draft.host.trim();
          const username = draft.username?.trim();
          if (!hostAddress) throw new Error("Enter a host name or SSH alias before transferring a key.");
          if (!username) throw new Error("Enter the remote username before transferring a key.");
          host = {
            ...draft,
            name: draft.name?.trim() || hostAddress,
            host: hostAddress,
            username,
            id: `ssh-transfer-draft:${randomUUID()}`,
          } as NonNullable<typeof host>;
        } else {
          host = parsed.hostId ? sshManager.getHost(parsed.hostId) : undefined;
          if (!host) throw new Error("SSH host not found");
          if (!host.username?.trim())
            throw new Error("Set a username on the saved SSH host before transferring a key.");
        }
        const mode = resolveSshLaunchVia(
          host.advanced?.launchVia,
          state.settings?.ssh?.defaultLaunchVia,
          APP_CONFIG.ssh.defaultLaunchVia,
        );
        if (mode !== "ssh2") {
          throw new Error("Public-key transfer requires Built-in SSH. System SSH and WSL hosts are not supported.");
        }
        const key = (state.ssh?.keys || []).find((entry) => entry.id === parsed.keyId);
        if (!key || !credentialStore.hasSecret(parsed.keyId)) throw new Error("Managed private key not found");
        const jumpHostOverrides = Object.fromEntries(
          (host.jump || []).map((jumpId: string) => {
            const jumpHost = sshManager.getHost(jumpId);
            if (!jumpHost) throw new Error(`Jump host not found: ${jumpId}`);
            return [jumpId, clone(jumpHost)];
          }),
        );

        const operationId = `ssh-transfer:${randomUUID()}`;
        const record: SshKeyTransferRecord = {
          ownerWindowId,
          profileId: parsed.profileId,
          hostId: host.id,
          keyId: key.id,
          status: "connecting",
          cancelled: false,
          sessionIds: new Set([operationId]),
        };
        sshKeyTransfers.set(operationId, record);
        sshTransferSessionOwners.set(operationId, operationId);
        shared.events.emit("ssh:key-transfer:state", {
          operationId,
          hostId: record.hostId,
          keyId: record.keyId,
          status: "connecting",
        } satisfies SshKeyTransferState);

        const shouldContinue = () => sshKeyTransferShouldContinue(operationId, record);
        const configuredMethods = host.auth?.methods || ["publickey"];
        const bootstrapAuth = {
          ...host.auth,
          methods: [...new Set([...configuredMethods, "publickey", "password", "keyboard-interactive"])],
          keyRef: key.id,
          passphraseRef: `ssh:passphrase:${key.id}`,
          passwordRef: undefined,
        };
        void (async () => {
          try {
            let uploadedPublicKey: string | undefined;
            await sshManager.createSession({
              sessionId: operationId,
              inlineHost: {
                ...host,
                advanced: { ...host.advanced, agentForward: false },
                auth: bootstrapAuth,
              },
              cols: 80,
              rows: 24,
              authOnly: true,
              forceOneTimePasswordForJumps: true,
              jumpHostOverrides,
              skipLastConnectedAt: true,
              validatePrivateKeyBeforeConnect: true,
              onAuthenticated: async (client: Ssh2Client, auth: AuthConfig) => {
                if (!shouldContinue()) throw new Error("Public-key transfer was cancelled.");
                const privateKey = credentialStore.getSecret(key.id);
                if (!privateKey) throw new Error("Managed private key is no longer available.");
                const publicLine = derivePublicKeyLine(privateKey, auth.passphrase).line;
                uploadedPublicKey = publicLine;
                emitSshKeyTransferState(operationId, "uploading");
                const targetLock = `${host.host.toLocaleLowerCase()}\0${host.port || 22}\0${host.username}`;
                const installResult = await withSshKeyTransferLock(targetLock, async () => {
                  if (!shouldContinue()) throw new Error("Public-key transfer was cancelled before upload.");
                  const sftp = await openSftp(client);
                  try {
                    return await installPublicKey(sftp, publicLine, {
                      shouldContinue,
                      onWriteAttempt: () => {
                        record.remoteMayHaveChanged = true;
                      },
                      onPublicKeyPresent: (alreadyInstalled: boolean) => {
                        record.remoteMayHaveChanged = false;
                        record.installed = true;
                        record.resultStatus = alreadyInstalled ? "already-installed" : "installed";
                      },
                    });
                  } finally {
                    sftp.end();
                  }
                });
                record.remoteMayHaveChanged = false;
                record.installed = true;
                record.resultStatus = installResult.alreadyInstalled ? "already-installed" : "installed";
                emitSshKeyTransferState(operationId, "verifying");
              },
            });
            await sshManager.stop(operationId).catch(() => {});
            if (!shouldContinue()) return;
            if (!uploadedPublicKey || !record.installed) throw new Error("The public key was not installed.");

            const verificationSessionId = `${operationId}:verify`;
            record.sessionIds.add(verificationSessionId);
            sshTransferSessionOwners.set(verificationSessionId, operationId);
            await sshManager.createSession({
              sessionId: verificationSessionId,
              inlineHost: {
                ...host,
                advanced: { ...host.advanced, agentForward: false },
                auth: {
                  methods: ["publickey"],
                  keyRef: key.id,
                  passphraseRef: `ssh:passphrase:${key.id}`,
                  agent: "off",
                },
              },
              cols: 80,
              rows: 24,
              authOnly: true,
              forceOneTimePasswordForJumps: true,
              jumpHostOverrides,
              skipLastConnectedAt: true,
              validatePrivateKeyBeforeConnect: true,
            });
            await sshManager.stop(verificationSessionId).catch(() => {});
            if (!shouldContinue()) return;
            emitSshKeyTransferState(operationId, record.resultStatus!);
          } catch (error) {
            await Promise.all([...record.sessionIds].map((sessionId) => sshManager.stop(sessionId).catch(() => {})));
            if (!shouldContinue()) return;
            const message = (error as Error)?.message || String(error);
            if (record.installed && record.status === "verifying") {
              emitSshKeyTransferState(
                operationId,
                "verification-failed",
                `The public key was installed, but authentication with that key was not verified: ${message}`,
              );
            } else if (record.installed) {
              emitSshKeyTransferState(
                operationId,
                "error",
                `The public key is present, but transfer did not complete: ${message}`,
              );
            } else {
              emitSshKeyTransferState(operationId, "error", message);
            }
          }
        })();
        return { operationId, status: "connecting" as const };
      },
      async sshKeysTransferStop(payload: unknown, ownerWindowId: string) {
        const { operationId } = sshKeyTransferStopSchema.parse(payload);
        const record = sshKeyTransfers.get(operationId);
        if (!record) {
          if (isSshKeyTransferSessionId(operationId)) return { ok: true };
          throw new Error("SSH key transfer not found");
        }
        if (record.ownerWindowId !== ownerWindowId) throw new Error("SSH key transfer belongs to another window");
        await stopOwnedSshKeyTransfer(operationId, ownerWindowId);
        return { ok: true };
      },
    },
  };
}
