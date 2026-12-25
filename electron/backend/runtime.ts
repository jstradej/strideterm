/// <reference types="node" />
import http from "node:http";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rm, realpath } from "node:fs/promises";
import { createStore } from "./store.js";
import { AutomationJournal } from "./automations/automation-journal.js";
import { renderAutomationTerminalOutput } from "./automations/automation-terminal-output.js";
import { assertAutomationParent } from "./automations/automation-definitions.js";
import { jiraPollToAutomationEvent } from "./automations/automation-event-bus.js";
import * as fm from "./file-manager.js";
import { SessionManager, shellInForeground } from "./session-manager.js";
import { createSessionId, parseSessionId, strideDataDir, JIRA_POLLING_STATE_FILE_MIGRATION } from "./default-state.js";
import { agentViewerId } from "./viewer-id.js";
import { ClientRequestError } from "./shared/client-request-error.js";
import { OPERATION_KIND_AGENT_HANDOFF, HANDOFF_DIR } from "../shared/agent-handoff.js";
import type { AgentHandoffOptionsInput, StartAgentHandoffInput } from "../shared/agent-handoff.js";
import { createAgentHandoffs, type HandoffTab } from "./agent-handoff.js";
import { handoffGit } from "./agent-handoff-files.js";
import { createAgentLivePrompts, type LivePromptFacts } from "./agent-live-prompt.js";
import { execFileText } from "./process-utils.js";
import { errorMessage } from "../shared/error-message.js";
import { DockerManager } from "./docker-manager.js";
import { DockerLogManager } from "./docker-log-streamer.js";
import { DockerShellManager } from "./docker-shell-streamer.js";
import { GitManager } from "./git-manager.js";
import { GitCacheStore } from "./git-cache-store.js";
import { CloudflareTunnelManager, canReconnectTunnel } from "./tunnel-manager.js";
import { createPluginManager } from "./plugin-loader.js";
import { createCredentialStore } from "./credential-store.js";
import { createRuntimePeers } from "./runtime-peers.js";
import { createAzureReviewStore } from "./azure-review-store.js";
import { createReviewBridgeStore } from "./review-bridge-store.js";
import { createAzureAuditLogStore } from "./azure-audit-log-store.js";
import { createGitAuditLogStore } from "./git-audit-log-store.js";
import { AzureDevOpsManager } from "./azure-devops-manager.js";
import { GitHubManager } from "./github-manager.js";
import { isReviewProviderId, reviewProviderInfo } from "../shared/review-providers.js";
import { createGiteaHandlers } from "./runtime-gitea-handlers.js";
import { GitLabManager } from "./gitlab-manager.js";
import { TelegramManager } from "./telegram-manager.js";
import { createTelegramAuditLogStore } from "./telegram-audit-log-store.js";
import { createApprovalAuditLogStore } from "./approval-audit-log-store.js";
import { loadRelayInstallationIdentity } from "./mobile/mobile-relay-identity.js";
import { bindingSaysEnrolled } from "./account/account-binding.js";
import {
  exportRawPublicKey,
  generateX25519KeyPair,
  exportPrivateKeyPem,
  importPrivateKeyPem,
} from "./mobile/mobile-crypto.js";
import { buildExternalNotificationEvent } from "./notifications/external-notification-event.js";
import { ensureNotifyScript } from "./claude-hook-config.js";
import { createCodexVersionProbe, shouldAddCodexNoDaemon } from "./codex-no-daemon.js";
import { migrateLegacyOpencodeHooks } from "./opencode-hook-config.js";
import { AgentTaskRunner } from "./agent-task-runner.js";
import { getProvider } from "./providers/provider-registry.js";
import { forget as adaptiveForget } from "./notifications/adaptive.js";
import { recordAlert as metricsRecordAlert } from "./notifications/metrics.js";
import { createProviderHandlers } from "./runtime-provider-handlers.js";
import { JiraManager, type JiraConnection } from "./jira/jira-manager.js";
import { logJiraFailure, logJiraRecovered } from "./jira/jira-failure-log.js";
import { createJiraCache } from "./jira/jira-cache.js";
import { createGitHubIssueCache } from "./github-issue-cache.js";
import { createGitHubIssueReads } from "./github-issue-reads.js";
import { createJiraAttachmentCache } from "./jira/jira-attachment-cache.js";
import {
  JiraPollingService,
  createJiraPollingStoreAdapter,
  sanitizeJiraPollingState,
  type JiraPollingState,
} from "./jira/jira-polling.js";
import { writeFileAtomic } from "./shared/fs-durable.js";
import { pollJiraQuery } from "./jira/jira-polling-runtime.js";
import { attachmentDirectory, createJiraInternalMcpApi, writeManagedAttachment } from "./internal-mcp/jira-mcp-api.js";
import type { GiteaAttachmentData } from "../shared/gitea-requests.js";
import {
  createGitHubInternalMcpApi,
  type GitHubDevelopmentFinish,
  type GitHubMcpConnection,
} from "./internal-mcp/github-mcp-api.js";
import { assertWithinCaller, callerIsolationOf, isolateForCaller } from "./internal-mcp/caller-isolation.js";
import { createGitLabInternalMcpApi } from "./internal-mcp/gitlab-mcp-api.js";
import { normalizeJiraAgentAttachmentLimits } from "../shared/jira-agent-attachments.js";
import type { CredentialStore } from "./shared/credential-store.js";
import { createGitHandlers } from "./runtime-git-handlers.js";
import { createDockerHandlers } from "./runtime-docker-handlers.js";
import { createGridHandlers } from "./runtime-grid-handlers.js";
import { createTelegramDispatch } from "./runtime-telegram-dispatch.js";
import { createTaskHandlers } from "./runtime-task-handlers.js";
import { createProviderLifecycle } from "./runtime-provider-lifecycle.js";
import { createSshHandlers } from "./ssh/runtime-ssh-handlers.js";
import { createInternalMcpBroker } from "./internal-mcp/internal-mcp-broker.js";
import { createAutomationMcpApi } from "./internal-mcp/automation-mcp-api.js";
import { AutomationAgentChanges, describeAgentAutomation } from "./automations/automation-agent-changes.js";
import { AutomationCreateKeys } from "./automations/automation-create-keys.js";
import { automationActorForGrant } from "./internal-mcp/automation-actor.js";
import { createOperationRegistry } from "./operation-registry.js";
import { getInternalMcpEligibility, OPERATION_KIND_GITHUB_MCP_DEVELOPMENT } from "../shared/internal-mcp.js";
import {
  isGitHubDevelopmentOperation,
  OPERATION_FINISHED_CHANNEL,
  OPERATION_KIND_AUTOMATION_PROVISION,
  OPERATION_KIND_REVIEW_AGENT_PREPARE,
} from "../shared/operation-events.js";
import { OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS } from "../shared/github-issue-attachments.js";
import { OPERATION_KIND_REVIEW_START } from "../shared/pull-request-review.js";
import { OPERATION_KIND_PIPELINE_AGENT } from "../shared/pipeline-agent.js";
import { createReviewPrActionService, recoverReviewPrActionResult } from "./review-git/pr-actions.js";
import {
  findWorkspace,
  createAttentionContext,
  looksLikeShellPrompt,
  createSessionSignal,
  detectTerminalEnvironment as detectTerminalEnvironmentImpl,
  AGENT_NAME_RE,
  ATTENTION_VISIBILITY_GRACE_MS,
} from "./runtime-utils.js";
import { APP_CONFIG } from "../../config/app-config.js";
// @ts-ignore — version-checker.js will be migrated in a later phase
import { createUpdateCheckerForDistribution } from "./version-checker.js";
import { initLogger, getLogger, reconfigureLogger } from "./logger.js";
import type { Logger } from "./logger.js";
import { createRuntimeAttentionManager } from "./runtime-attention.js";
import type { AppState, WorkspaceState } from "../shared/types/state.js";
import { createConversationHistory } from "./agent-conversations.js";
import { findCompanionPrimaryHost } from "../shared/companion-primary.js";
import { agentResumeCommand, isAgentSessionId } from "../shared/agent-conversations.js";
import { hasMeaningfulUserInput } from "../shared/terminal-input.js";
import { type AgentCliProvider, parseAgentCommand } from "../shared/agent-ssh.js";
import { clampJiraPollSeconds } from "../shared/jira-poll-interval.js";
import {
  packageVersion,
  type RuntimeDependencies,
  internalMcpWorkspaceSupported,
  jiraMcpWorkspaceSupported,
  githubMcpWorkspaceSupported,
} from "./runtime-context.js";
import { createRuntimeSharedState } from "./runtime-shared-state.js";
import { createRuntimePayload } from "./runtime-payload.js";
import { createRuntimeNotifyServer } from "./runtime-notify-server.js";
import { createRuntimeSsh } from "./runtime-ssh.js";
import { createRuntimeTerminalIo } from "./runtime-terminal-io.js";
import { createRuntimeSessions } from "./runtime-sessions.js";
import { createRuntimeProviderManagers } from "./runtime-provider-managers.js";
import { createRuntimeTelegram } from "./runtime-telegram.js";
import { createRuntimeUsage } from "./runtime-usage.js";
import { createRuntimeSidebarNotes } from "./runtime-sidebar-notes.js";
import { createRuntimeWindows } from "./runtime-windows.js";
import { createRuntimeGitRefresh } from "./runtime-git-refresh.js";
import { createRuntimePermissions } from "./runtime-permissions.js";
import { createRuntimeAttentionActions } from "./runtime-attention-actions.js";
import { createRuntimeAgentHooks } from "./runtime-agent-hooks.js";
import { createRuntimeTerminalEvents } from "./runtime-terminal-events.js";
import { createRuntimeWorktrees } from "./runtime-worktrees.js";
import { createRuntimeWorkspaceRemoval } from "./runtime-workspace-removal.js";
import { createRuntimePrCleanup } from "./runtime-pr-cleanup.js";
import { createRuntimeTaskAgents } from "./runtime-task-agents.js";
import { createRuntimeReviewGit } from "./runtime-review-git.js";
import { createRuntimeReviewStart } from "./runtime-review-start.js";
import { createRuntimeDevelopmentStart } from "./runtime-development-start.js";
export { isValidNativeDirectoryName } from "./runtime-native-workspaces.js";
export { createTunnelOriginUrl } from "./runtime-remote-access.js";
import { createRuntimeNativeWorkspaces } from "./runtime-native-workspaces.js";
import { createRuntimeWorkspaceSave } from "./runtime-workspace-save.js";
import { createRuntimeSettings } from "./runtime-settings.js";
import { createRuntimeProfiles } from "./runtime-profiles.js";
import { adoptRemoteAccessToken, createRuntimeRemoteAccess } from "./runtime-remote-access.js";
import { createRuntimePeerWindows } from "./runtime-peer-windows.js";
import { createRuntimeMobileIdentity } from "./runtime-mobile-identity.js";
import { createRuntimeInstallationClient } from "./runtime-installation-client.js";
import { createRuntimeMobileManager } from "./runtime-mobile-manager.js";
import { createRuntimeAccount } from "./runtime-account.js";
import { createRuntimeMobileRelay } from "./runtime-mobile-relay.js";
import { createRuntimeAutomations } from "./runtime-automations.js";

const log = getLogger("runtime");
const jiraLog = getLogger("jira");

// Utilities imported from runtime-utils.js

// `hasMeaningfulUserInput` lives in electron/shared so the renderer can apply
// the exact same "did the user actually type here?" rule when deciding whether
// a write acknowledges a session's notification. Re-exported here because
// existing importers (and runtime.test.ts) pull it from runtime.js.
export { hasMeaningfulUserInput };

// Re-export for consumers that import from runtime.js
export { detectTerminalEnvironmentImpl as detectTerminalEnvironment };

export { orderProfilesByWindowFocus } from "./runtime-windows.js";

function probeRemoteOrigin(originUrl: string, timeoutMs = 1200): Promise<number> {
  const target = new URL(originUrl);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: "/",
        method: "GET",
        timeout: timeoutMs,
      },
      (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode || 0));
      },
    );

    request.once("timeout", () => {
      request.destroy(new Error("timed out"));
    });
    request.once("error", reject);
    request.end();
  });
}

export async function checkRemoteOrigin(
  originUrl: string,
  { attempts = 16, delayMs = 250, timeoutMs = 1200 }: { attempts?: number; delayMs?: number; timeoutMs?: number } = {},
): Promise<string> {
  const probeLog = getLogger("runtime");
  let lastError: unknown = null;

  probeLog.debug("checkRemoteOrigin: probing origin", { originUrl, attempts, delayMs, timeoutMs });

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const statusCode = await probeRemoteOrigin(originUrl, timeoutMs);
      probeLog.debug("checkRemoteOrigin: origin reachable", { originUrl, attempt, statusCode });
      return originUrl;
    } catch (error) {
      lastError = error;
      const errCode = (error as NodeJS.ErrnoException)?.code;
      probeLog.trace("checkRemoteOrigin: attempt failed", {
        originUrl,
        attempt,
        errCode,
        errMessage: (error as Error)?.message,
      });
      if (attempt < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  const lastErrCode = (lastError as NodeJS.ErrnoException)?.code;
  const lastErrMessage = (lastError as Error)?.message;
  probeLog.warn("checkRemoteOrigin: all probe attempts failed", {
    originUrl,
    attempts,
    lastErrCode,
    lastErrMessage,
  });

  throw new Error(
    `Remote access origin ${originUrl} is not responding${lastErrMessage ? ` (${lastErrMessage})` : ""}.`,
  );
}

export async function createRuntime({
  userDataPath,
  builtinPluginsDir,
  deferInitialRefresh = false,
  dependencies = {},
}: {
  userDataPath: string;
  builtinPluginsDir?: string;
  deferInitialRefresh?: boolean;
  dependencies?: RuntimeDependencies;
}) {
  // Logger must init before anything else logs
  initLogger();
  const distribution = dependencies.distribution ?? "development";
  log.info("createRuntime starting", { userDataPath, deferInitialRefresh, distribution });

  const shared = createRuntimeSharedState();

  const createStoreImpl = dependencies.createStore || createStore;
  const createCredentialStoreImpl = dependencies.createCredentialStore || createCredentialStore;
  const createAzureReviewStoreImpl = dependencies.createAzureReviewStore || createAzureReviewStore;
  const createReviewBridgeStoreImpl = dependencies.createReviewBridgeStore || createReviewBridgeStore;
  const SessionManagerImpl = dependencies.SessionManager || SessionManager;
  const DockerManagerImpl = dependencies.DockerManager || DockerManager;
  const GitManagerImpl = dependencies.GitManager || GitManager;
  const TunnelManagerImpl = dependencies.CloudflareTunnelManager || CloudflareTunnelManager;
  const AzureDevOpsManagerImpl = dependencies.AzureDevOpsManager || AzureDevOpsManager;
  const GitHubManagerImpl = dependencies.GitHubManager || GitHubManager;
  const GitLabManagerImpl = dependencies.GitLabManager || GitLabManager;
  const createPluginManagerImpl = dependencies.createPluginManager || createPluginManager;
  const execFileTextImpl = dependencies.execFileText || execFileText;
  const codexVersionProbe = createCodexVersionProbe({ exec: (file, args, opts) => execFileTextImpl(file, args, opts) });
  // A sandboxed tab runs the sandbox host's own Codex (in WSL on Windows), so its version comes from the sandbox probe.
  const codexNoDaemonFor = (command: unknown, sessionId: string): boolean => {
    const parsed = parseAgentCommand(command);
    if (parsed?.provider !== "codex") return false;
    const sandboxEnvironment = runtimeSandbox.service.environmentOf(sessionId);
    const version = sandboxEnvironment
      ? (sandboxEnvironment.codexVersion ?? null)
      : codexVersionProbe.get(parsed.executable);
    return shouldAddCodexNoDaemon(parsed.args, version);
  };
  const rmPathImpl = dependencies.rmPath ?? null;

  const checkRemoteOriginImpl = dependencies.checkRemoteOrigin || checkRemoteOrigin;
  const getTerminalEnvironmentImpl = dependencies.getTerminalEnvironment || detectTerminalEnvironmentImpl;
  const conversationHistory = await createConversationHistory(userDataPath);
  const statePath = path.join(userDataPath, "strideterm-state.json");
  const credentialsPath = path.join(userDataPath, "credentials.json");
  const azureReviewPath = path.join(userDataPath, "azure-review.json");
  const reviewBridgeRoot = path.join(userDataPath, "review-bridge");
  const processInfo = {
    execPath: process.execPath,
    argv: process.argv,
    defaultApp: (process as NodeJS.Process & { defaultApp?: boolean }).defaultApp,
    isElectron: Boolean(process.versions.electron),
    commandLookup: {} as Record<string, string>,
  };
  const pluginsDir = path.join(userDataPath, "plugins");
  const [store, credentialStore, azureReviewStore, reviewBridgeStore] = await Promise.all([
    createStoreImpl(statePath),
    createCredentialStoreImpl(credentialsPath, {
      safeStorage: dependencies.safeStorage || null,
    }),
    createAzureReviewStoreImpl(azureReviewPath),
    createReviewBridgeStoreImpl(reviewBridgeRoot),
  ]);

  const payload = createRuntimePayload({
    shared,
    store,
    credentialStore,
    distribution,
    getState,
    getAzureConnections: (...args) => providerManagers.getAzureConnections(...args),
    getGitHubConnections: (...args) => providerManagers.getGitHubConnections(...args),
    getGitLabConnections: (...args) => providerManagers.getGitLabConnections(...args),
    getGiteaSettings: (...args) => providerManagers.getGiteaSettings(...args),
    getAllProviderConnections: (...args) => providerManagers.getAllProviderConnections(...args),
    getReviewBridgeSnapshot: (...args) => providerManagers.getReviewBridgeSnapshot(...args),
    usageLimitWarnings: (...args) => usage.usageLimitWarnings(...args),
    checkAndForwardPrNotificationsToTelegram: (...args) => telegram.checkAndForwardPrNotificationsToTelegram(...args),
    checkAndForwardPipelineNotificationsToTelegram: (...args) =>
      telegram.checkAndForwardPipelineNotificationsToTelegram(...args),
    refreshDocker,
    refreshGit: (...args) => gitRefresh.refreshGit(...args),
    syncWorktrees: (...args) => worktrees.syncWorktrees(...args),
    late: {
      get versionChecker() {
        return versionChecker;
      },
      get sessionSignals() {
        return sessionSignals;
      },
      get getAttentionSnapshot() {
        return getAttentionSnapshot;
      },
      get ensureVisibleSession() {
        return ensureVisibleSession;
      },
      get sessions() {
        return sessions;
      },
      get docker() {
        return docker;
      },
      get git() {
        return git;
      },
      get tunnel() {
        return tunnel;
      },
      get azure() {
        return azure;
      },
      get github() {
        return github;
      },
      get gitlab() {
        return gitlab;
      },
      get gitea() {
        return gitea;
      },
      get telegramManager() {
        return telegramManager;
      },
      get terminalEnvironment() {
        return terminalEnvironment;
      },
      get mobileManager() {
        return mobileManager;
      },
      get taskRunner() {
        return taskRunner;
      },
      get operations() {
        return operations;
      },
      get reviewGitService() {
        return reviewGitService;
      },
      get sshFileService() {
        return sshFileService;
      },
      get runtimePeers() {
        return runtimePeers;
      },
      get reviewTrust() {
        return reviewTrust;
      },
      get azureClosedPrCleanupInFlight() {
        return azureClosedPrCleanupInFlight;
      },
      get azureClosedPrCleanupLastRuns() {
        return azureClosedPrCleanupLastRuns;
      },
      get AZURE_CLOSED_PR_CLEANUP_LAST_RUN_TTL_MS() {
        return AZURE_CLOSED_PR_CLEANUP_LAST_RUN_TTL_MS;
      },
    },
  });
  const { getPayload, broadcastState, schedulePersist } = payload;

  // A draft publish this runtime claimed before it last stopped never got its
  // outcome recorded; release it (as failed, with a reason) before anything
  // can publish again. Best effort: a failure here must not stop the app.
  try {
    const interrupted = (await reviewBridgeStore.recoverInterruptedPublishes?.()) || 0;
    if (interrupted) log.warn("review bridge: interrupted draft publishes marked failed", { count: interrupted });
  } catch (error) {
    log.error("review bridge: interrupted draft publishes could not be recovered", {
      err: (error as Error)?.message || String(error),
    });
  }

  await adoptRemoteAccessToken({ store, credentialStore });

  // Apply persisted log level from stored user config — unless an explicit
  // STRIDETERM_LOG_LEVEL env var is set (explicit ENV > user setting > default
  // "warn"). dev.ps1 exports trace; letting a persisted "error" silently
  // downgrade it left whole debugging sessions without a single log line.
  // A live change via the Settings UI (setLogLevel below) still always applies.
  const storedLogLevel = store.getState().settings?.logLevel;
  if (storedLogLevel && !process.env.STRIDETERM_LOG_LEVEL) {
    reconfigureLogger({ level: storedLogLevel });
    log.info("logger reconfigured from stored settings", { level: storedLogLevel });
  }

  const notifyServer = createRuntimeNotifyServer({
    shared,
    userDataPath,
    getState,
    offerPermissionDecision: (...args) => permissions.offerPermissionDecision(...args),
    commitPermissionDecision: (...args) => permissions.commitPermissionDecision(...args),
    late: {
      get sessions() {
        return sessions;
      },
      get handleAgentHookNotification() {
        return handleAgentHookNotification;
      },
    },
  });
  notifyServer.start();
  const { notifySecret, registerNotifyUrl, unregisterNotifyUrl, startAgentNotifyServer, stopAgentNotifyServer } =
    notifyServer;

  const ssh = createRuntimeSsh({
    dependencies,
    store,
    credentialStore,
    getState,
    userDataPath,
    shared,
    getWindowProfileId: (...args) => windows.getWindowProfileId(...args),
    cleanupReviewAgentPreparation: (...args) => reviewStart.cleanupReviewAgentPreparation(...args),
    syncJiraPolling,
    late: {
      get sessions() {
        return sessions;
      },
      get operations() {
        return operations;
      },
      get invalidateReviewAgentOwner() {
        return invalidateReviewAgentOwner;
      },
    },
  });
  const {
    sshFileService,
    sshManager,
    enableAgentSshMcp,
    isSshMcpSessionId,
    isSshTestSessionId,
    isSshKeyTransferSessionId,
    sshFileApi,
    sshFile,
    stopAllSshTests,
  } = ssh;
  if (enableAgentSshMcp) await ssh.startMcpBroker();

  const terminalIo = createRuntimeTerminalIo({
    stampWorkspaceWorkedByTyping: (...args) => windows.stampWorkspaceWorkedByTyping(...args),
    resolveWorkOriginWorkspaceId: (...args) => windows.resolveWorkOriginWorkspaceId(...args),
    broadcastState,
    getState,
    late: {
      get sessions() {
        return sessions;
      },
      get attentionContext() {
        return attentionContext;
      },
      get agentLivePrompts() {
        return agentLivePrompts;
      },
      get resetSessionSignal() {
        return resetSessionSignal;
      },
      get sessionSignals() {
        return sessionSignals;
      },
      get taskRunner() {
        return taskRunner;
      },
      get projectAlerts() {
        return projectAlerts;
      },
      get clearProjectAlerts() {
        return clearProjectAlerts;
      },
    },
  });
  const {
    terminalReplay,
    clearTerminalReplay,
    destroyTerminalReplay,
    appendTerminalReplay,
    replyFrames,
    isInInteractionGrace,
    clearWorkspaceTerminalReplay,
    dropViewerFocus,
  } = terminalIo;
  const sessionModule = createRuntimeSessions({
    shared,
    unregisterNotifyUrl,
    discardPermissionOffers: (...args) => permissions.discardPermissionOffers(...args),
    terminalReplay,
    broadcastState,
    userDataPath,
    reviewBridgeRoot,
    getState,
    store,
    credentialStore,
    getWindowProfileId: (...args) => windows.getWindowProfileId(...args),
    dependencies,
    SessionManagerImpl,
    sshManager,
    notifySecret,
    registerNotifyUrl,
    reviewBridgeStore,
    processInfo,
    enableAgentSshMcp,
    codexNoDaemonFor,
    execFileTextImpl,
    clearActivityFade: (...args) => terminalEvents.clearActivityFade(...args),
    clearTerminalReplay,
    getPayload,
    refreshDocker,
    openLaunchPanel: (...args) => taskAgents.openLaunchPanel(...args),
    refreshGit: (...args) => gitRefresh.refreshGit(...args),
    late: {
      get taskRunner() {
        return taskRunner;
      },
      get deleteSessionSignal() {
        return deleteSessionSignal;
      },
      get reportAutomationError() {
        return reportAutomationError;
      },
      get reviewGitService() {
        return reviewGitService;
      },
      get clearAlertSession() {
        return clearAlertSession;
      },
      get clearProjectAlerts() {
        return clearProjectAlerts;
      },
      get resetSessionSignal() {
        return resetSessionSignal;
      },
      get docker() {
        return docker;
      },
      get git() {
        return git;
      },
    },
  });
  const {
    runtimeSandbox,
    sessions,
    reviewTrust,
    retireSession,
    recheckClaudeAvailability,
    ensureSessionSafe,
    runtimeCredentials,
  } = sessionModule;
  // Turns as the monitor sees them. The signal is not enough: the task runner consumes `UserPromptSubmit` of its
  // tabs before the signal learns of it, and automation consumes the idle `Stop`.
  const usageTurns = new Map<string, { promptAt: number; turnActive: boolean }>();
  // What strIDEterm itself may send into an agent tab the user works in (agent handoff).
  const agentLivePrompts = createAgentLivePrompts({
    facts: (sessionId) => agentPromptFacts(sessionId),
    write: (sessionId, data) => sessions.writeToSession(sessionId, data),
  });
  /** End of each tab's last output chunk: a shell integration mark can be split between two. */
  const shellMarkTails = new Map<string, string>();

  const auditLogDbPath = path.join(reviewBridgeRoot, "azure-audit-log.db");
  const auditLogStore = createAzureAuditLogStore(auditLogDbPath);
  const gitAuditLogDbPath = path.join(reviewBridgeRoot, "git-audit-log.db");
  const gitAuditLogStore = createGitAuditLogStore(gitAuditLogDbPath);

  const docker = new DockerManagerImpl();
  const dockerLogManager = new DockerLogManager();
  const dockerShellManager = new DockerShellManager();
  const gitCacheStore = new GitCacheStore(userDataPath, {
    warn: (message, meta) =>
      log.warn(
        message,
        meta && typeof meta === "object" ? (meta as Record<string, unknown>) : { detail: String(meta ?? "") },
      ),
  });
  const git = new GitManagerImpl({ credentialStore, auditLogStore, gitAuditLogStore, cacheStore: gitCacheStore });
  const tunnel = new TunnelManagerImpl();
  const providerManagers = createRuntimeProviderManagers({
    getState,
    AzureDevOpsManagerImpl,
    shared,
    credentialStore,
    azureReviewStore,
    reviewBridgeStore,
    auditLogStore,
    dependencies,
    execFileTextImpl,
    reviewBridgeRoot,
    GitHubManagerImpl,
    GitLabManagerImpl,
    store,
    userDataPath,
    late: {
      get refreshAzure() {
        return refreshAzure;
      },
      get refreshGitHub() {
        return refreshGitHub;
      },
      get refreshGitLab() {
        return refreshGitLab;
      },
      get refreshGitea() {
        return refreshGitea;
      },
    },
  });
  const {
    getAzureConnections,
    getGitHubConnections,
    getGitLabConnections,
    getGiteaSettings,
    getAllProviderConnections,
    getReviewBridgeSnapshot,
    azure,
    github,
    gitlab,
    gitea,
    managerForProvider,
    getGiteaConnections,
    getAzureSettings,
    getGitHubSettings,
    getGitLabSettings,
    parseAzureReviewWorkspaceHint,
    normalizeFsPath,
    createAzureWorkspaceReviewPanels,
    githubAuditLogStore,
    gitlabAuditLogStore,
    giteaAuditLogStore,
    providerConnectionsFromSettings,
    automationEventBus,
    resolveGitConnection,
    getProviderSettings,
    refreshProvider,
  } = providerManagers;
  ssh.subscribe();
  const terminalEnvironment = getTerminalEnvironmentImpl();
  const attentionContext = createAttentionContext();

  sessionModule.startClaudeAvailabilityCheck();

  // Permission auto-approval trail. Lives in the data dir like every other
  // audit DB, so dev and prod keep separate logs.
  const approvalAuditLogStore = createApprovalAuditLogStore(path.join(reviewBridgeRoot, "approval-audit-log.db"));

  // --- Telegram integration ---
  const telegramAuditLogDbPath = path.join(reviewBridgeRoot, "telegram-audit-log.db");
  const telegramAuditLogStore = createTelegramAuditLogStore(telegramAuditLogDbPath);
  const telegramManager = new TelegramManager({ credentialStore, auditLogStore: telegramAuditLogStore });
  const telegram = createRuntimeTelegram({
    getState,
    credentialStore,
    getWindowProfileId: (...args) => windows.getWindowProfileId(...args),
    telegramManager,
    resolveProfileDisplayName: (...args) => attentionActions.resolveProfileDisplayName(...args),
    shared,
    managerForProvider,
    tunnel,
    store,
    broadcastState,
    getPayload,
    late: {
      get mobileManager() {
        return mobileManager;
      },
      get pipelineCheckStartedAt() {
        return pipelineCheckStartedAt;
      },
      get remoteBrowserTicketStore() {
        return remoteBrowserTicketStore;
      },
      get dispatchTelegramCommand() {
        return dispatchTelegramCommand;
      },
    },
  });
  const {
    checkAndForwardPrNotificationsToTelegram,
    checkAndForwardPipelineNotificationsToTelegram,
    reconfigureTelegram,
  } = telegram;
  telegram.start();

  const usage = createRuntimeUsage({
    broadcastState,
    userDataPath,
    getState,
    dependencies,
    sessions,
    shared,
    usageTurns,
    telegramManager,
    resolveProfileDisplayName: (...args) => attentionActions.resolveProfileDisplayName(...args),
    store,
    getWindowProfileId: (...args) => windows.getWindowProfileId(...args),
    conversationHistory,
    late: {
      get agentHandoffs() {
        return agentHandoffs;
      },
      get sessionSignals() {
        return sessionSignals;
      },
    },
  });
  const { usageLimitWarnings, geminiUsage, stopHistoryTimers, stopLimitTimers, usageHistory } = usage;
  const sidebarNotes = createRuntimeSidebarNotes({
    getWindowProfileId: (...args) => windows.getWindowProfileId(...args),
    store,
    shared,
    broadcastState,
    getState,
  });
  const windows = createRuntimeWindows({
    getState,
    sessions,
    registryOwning: (...args) => remoteAccess.registryOwning(...args),
    store,
    syncInterestedGitWorkspaces: (...args) => gitRefresh.syncInterestedGitWorkspaces(...args),
    broadcastState,
    clearGitInterestOwners: (...args) => gitRefresh.clearGitInterestOwners(...args),
    shared,
    cancelOnlineBootstrap: (...args) => account.cancelOnlineBootstrap(...args),
    dropViewerFocus,
    ensureDockerPolling: (...args) => gitRefresh.ensureDockerPolling(...args),
    getProviderSettings,
    gitea,
    getGiteaConnections,
    gitlab,
    getPayload,
    requireRemoteClientRegistry: (...args) => remoteAccess.requireRemoteClientRegistry(...args),
    ensureSessionSafe,
    refreshDocker,
    refreshGit: (...args) => gitRefresh.refreshGit(...args),
    syncWorktrees: (...args) => worktrees.syncWorktrees(...args),
    late: {
      get ensureVisibleSession() {
        return ensureVisibleSession;
      },
      get accountManager() {
        return accountManager;
      },
      get dropViewerVisibility() {
        return dropViewerVisibility;
      },
      get updateVisibleSessions() {
        return updateVisibleSessions;
      },
      get refreshAzure() {
        return refreshAzure;
      },
      get scheduleAzurePolling() {
        return scheduleAzurePolling;
      },
      get runtimePeers() {
        return runtimePeers;
      },
    },
  });
  const {
    getWindowProfileId,
    stampWorkspaceWorkedByTyping,
    resolveWorkOriginWorkspaceId,
    desktopProfileFocusOrder,
    assertWorkspaceInViewerProfile,
    recordWorkspaceWork,
    getViewerActiveWorkspaceId,
    mirrorRemoteViewerWorkspace,
    assertPrInViewerProfile,
    assertMobileWorkspaceProfile,
    gitProviderForRemote,
  } = windows;
  const gitRefresh = createRuntimeGitRefresh({
    shared,
    broadcastState,
    reviewBridgeStore,
    getState,
    git,
    assertWorkspaceInViewerProfile,
    getPayload,
    dockerLogManager,
    dockerShellManager,
    refreshDocker,
    syncWorktrees: (...args) => worktrees.syncWorktrees(...args),
    sessions,
  });
  const {
    refreshGit,
    syncInterestedGitWorkspaces,
    clearGitInterestOwners,
    ensureDockerPolling,
    scheduleGitRefreshFromShell,
    hasActiveDockerConsumer,
    ensureGitPolling,
    syncTreeDirWatchers,
    resolveGitWorkspace,
    resolveGitRootPath,
    runGitWorkspaceAction,
    setGitInterest,
    stopGitPolls,
    stopGitTimers,
  } = gitRefresh;
  const permissions = createRuntimePermissions({
    getState,
    shared,
    getNotificationConfig,
    approvalAuditLogStore,
    telegramManager,
    resolveProfileDisplayName: (...args) => attentionActions.resolveProfileDisplayName(...args),
    late: {
      get sessionSignals() {
        return sessionSignals;
      },
      get displayTabTitle() {
        return displayTabTitle;
      },
    },
  });
  const {
    offerPermissionDecision,
    commitPermissionDecision,
    discardPermissionOffers,
    matchesPermissionResult,
    dropPendingPermission,
    takePendingPermission,
  } = permissions;
  const attentionActions = createRuntimeAttentionActions({
    getState,
    terminalReplay,
    telegramManager,
    shared,
    getPayload,
    getWindowProfileId,
    broadcastState,
    dropViewerFocus,
    attentionContext,
    late: {
      get raiseAlertBase() {
        return raiseAlertBase;
      },
      get sessionSignals() {
        return sessionSignals;
      },
      get displayTabTitle() {
        return displayTabTitle;
      },
      get projectAlerts() {
        return projectAlerts;
      },
      get clearProjectAlerts() {
        return clearProjectAlerts;
      },
      get resetSessionSignal() {
        return resetSessionSignal;
      },
      get cancelPromptTimer() {
        return cancelPromptTimer;
      },
      get dropViewerVisibility() {
        return dropViewerVisibility;
      },
      get updateVisibleSessions() {
        return updateVisibleSessions;
      },
    },
  });
  const { resolveProfileDisplayName, raiseAlert } = attentionActions;
  const agentHooks = createRuntimeAgentHooks({
    getState,
    getNotificationConfig,
    shared,
    conversationHistory,
    discardPermissionOffers,
    clearRateLimitSuspicion: (...args) => terminalEvents.clearRateLimitSuspicion(...args),
    clearProgramStatus: (...args) => terminalEvents.clearProgramStatus(...args),
    setSessionActivity: (...args) => terminalEvents.setSessionActivity(...args),
    broadcastState,
    matchesPermissionResult,
    dropPendingPermission,
    agentLivePrompts,
    usageTurns,
    attentionContext,
    takePendingPermission,
    raiseAlert,
    userDataPath,
    startAgentNotifyServer,
    notifySecret,
    late: {
      get getSessionSignal() {
        return getSessionSignal;
      },
      get cancelPromptTimer() {
        return cancelPromptTimer;
      },
      get projectAlerts() {
        return projectAlerts;
      },
      get clearProjectAlerts() {
        return clearProjectAlerts;
      },
      get taskRunner() {
        return taskRunner;
      },
      get addProjectAlert() {
        return addProjectAlert;
      },
      get isSessionCurrentlyVisible() {
        return isSessionCurrentlyVisible;
      },
      get isSessionVisible() {
        return isSessionVisible;
      },
      get resetSessionSignal() {
        return resetSessionSignal;
      },
      get sessionSignals() {
        return sessionSignals;
      },
    },
  });
  const { handleAgentHookNotification, isShellAlertAllowed, typedHookProviderHandlers } = agentHooks;
  const terminalEvents = createRuntimeTerminalEvents({
    broadcastState,
    shared,
    sessions,
    getState,
    geminiUsage,
    raiseAlert,
    usageTurns,
    agentLivePrompts,
    shellMarkTails,
    isSshMcpSessionId,
    clearTerminalReplay,
    retireSession,
    destroyTerminalReplay,
    isSshTestSessionId,
    isSshKeyTransferSessionId,
    appendTerminalReplay,
    replyFrames,
    trackShellMarks,
    getNotificationConfig,
    isShellAlertAllowed,
    git,
    scheduleGitRefreshFromShell,
    isInInteractionGrace,
    getWindowProfileId,
    late: {
      get sessionSignals() {
        return sessionSignals;
      },
      get taskRunner() {
        return taskRunner;
      },
      get getSessionSignal() {
        return getSessionSignal;
      },
      get clearAlertSession() {
        return clearAlertSession;
      },
      get cancelPromptTimer() {
        return cancelPromptTimer;
      },
      get projectAlerts() {
        return projectAlerts;
      },
      get shouldTrackProjectAlert() {
        return shouldTrackProjectAlert;
      },
      get reportAutomationError() {
        return reportAutomationError;
      },
      get isSessionVisible() {
        return isSessionVisible;
      },
      get resetSessionSignal() {
        return resetSessionSignal;
      },
      get raiseWaitingAlert() {
        return raiseWaitingAlert;
      },
    },
  });
  const { clearActivityFade, clearRateLimitSuspicion, clearProgramStatus, setSessionActivity } = terminalEvents;
  const worktrees = createRuntimeWorktrees({
    getState,
    sessions,
    shared,
    store,
    removeWorkspacesFromDraft: (...args) => workspaceRemoval.removeWorkspacesFromDraft(...args),
    finalizeWorkspaceRemoval: (...args) => workspaceRemoval.finalizeWorkspaceRemoval(...args),
    git,
    getWindowProfileId,
    resolveGitWorkspace,
    resolveGitRootPath,
    refreshGit,
    broadcastState,
    execFileTextImpl,
    assertWorkspaceInViewerProfile,
    getViewerActiveWorkspaceId,
    mirrorRemoteViewerWorkspace,
    getPayload,
    late: {
      get stopAutomationRuns() {
        return stopAutomationRuns;
      },
      get reportAutomationError() {
        return reportAutomationError;
      },
      get ensureVisibleSession() {
        return ensureVisibleSession;
      },
      get refreshAzure() {
        return refreshAzure;
      },
    },
  });
  const {
    syncWorktrees,
    worktreeTreePath,
    ensureWorktree,
    resolveWorktreeRepoPath,
    withWorktreeMutationLock,
    withNativeWorkspaceLock,
  } = worktrees;
  const workspaceRemoval = createRuntimeWorkspaceRemoval({
    rmPathImpl,
    execFileTextImpl,
    shared,
    sessions,
    clearWorkspaceTerminalReplay,
    userDataPath,
    getState,
    store,
    broadcastState,
    assertCleanupPath: (...args) => prCleanup.assertCleanupPath(...args),
    assertWorkspaceInViewerProfile,
    findActiveCompanionSource: (...args) => taskAgents.findActiveCompanionSource(...args),
    findAttachedCompanionsFor: (...args) => taskAgents.findAttachedCompanionsFor(...args),
    pendingTaskKey: (...args) => taskAgents.pendingTaskKey(...args),
    normalizeTaskCwd: (...args) => taskAgents.normalizeTaskCwd(...args),
    clearActivityFade,
    retireSession,
    git,
    refreshGit,
    syncTreeDirWatchers,
    getPayload,
    syncJiraPolling,
    late: {
      get clearProjectAlerts() {
        return clearProjectAlerts;
      },
      get operations() {
        return operations;
      },
      get stopAutomationRuns() {
        return stopAutomationRuns;
      },
      get reportAutomationError() {
        return reportAutomationError;
      },
      get taskRunner() {
        return taskRunner;
      },
      get ensureVisibleSession() {
        return ensureVisibleSession;
      },
      get sessionSignals() {
        return sessionSignals;
      },
      get automationJournal() {
        return automationJournal;
      },
    },
  });
  const {
    removeWorkspacesFromDraft,
    finalizeWorkspaceRemoval,
    pruneOrphanedWorkspaces,
    emitNotificationTargetRemoved,
    removeAgentData,
  } = workspaceRemoval;
  const prCleanup = createRuntimePrCleanup({
    deleteWorkspace: (...args) => returnObj.deleteWorkspace(...args),
    getAzureSettings,
    azure,
    getGitLabSettings,
    gitlab,
    getGiteaConnections,
    gitea,
    getState,
    execFileTextImpl,
    getWindowProfileId,
    getGitHubSettings,
    credentialStore,
    github,
    shared,
    assertWorkspaceInViewerProfile,
    refreshGit,
    syncTreeDirWatchers,
    broadcastState,
  });
  const {
    azureClosedPrCleanupInFlight,
    azureClosedPrCleanupLastRuns,
    AZURE_CLOSED_PR_CLEANUP_LAST_RUN_TTL_MS,
    assertCleanupPath,
  } = prCleanup;
  const taskAgents = createRuntimeTaskAgents({
    getWindowProfileId,
    shared,
    dependencies,
    sessions,
    getState,
    store,
    getPayload,
    selectInstalledAgentTemplate: (...args) => reviewStart.selectInstalledAgentTemplate(...args),
    broadcastState,
    ensureSessionSafe,
    execFileTextImpl,
    worktreeTreePath,
    ensureWorktree,
    late: {
      get taskHandlers() {
        return taskHandlers;
      },
      get syncSessionSignalsWithState() {
        return syncSessionSignalsWithState;
      },
      get clearProjectAlerts() {
        return clearProjectAlerts;
      },
      get operations() {
        return operations;
      },
      get taskRunner() {
        return taskRunner;
      },
    },
  });
  const {
    openLaunchPanel,
    findActiveCompanionSource,
    findAttachedCompanionsFor,
    pendingTaskKey,
    normalizeTaskCwd,
    startTaskWithAgents,
    assertNoConflictingActiveTask,
    ACTIVE_TASK_STATES,
    startGitHubIssueAgent,
    resolveCallerProfileId,
    restartChangedTaskAgents,
  } = taskAgents;
  const reviewStart = createRuntimeReviewStart({
    sessions,
    terminalReplay,
    shared,
    getPayload,
    execFileTextImpl,
    getWindowProfileId,
    reviewTrust,
    getState,
    getProviderSettings,
    managerForProvider,
    reviewBridgeStore,
    reviewBridgeRoot,
    userDataPath,
    store,
    getViewerActiveWorkspaceId,
    github,
    gitea,
    gitlab,
    azure,
    late: {
      get operations() {
        return operations;
      },
    },
  });
  const {
    cleanupReviewAgentPreparation,
    invalidateReviewAgentOwner,
    selectInstalledAgentTemplate,
    currentPullRequest,
    startPullRequestReview,
  } = reviewStart;
  const developmentStart = createRuntimeDevelopmentStart({
    getWindowProfileId,
    getState,
    getAzureSettings,
    selectInstalledAgentTemplate,
    azure,
    execFileTextImpl,
    userDataPath,
    shared,
    store,
    getViewerActiveWorkspaceId,
    sessions,
    broadcastState,
    refreshGit,
    getProviderSettings,
    mirrorRemoteViewerWorkspace,
    late: {
      get operations() {
        return operations;
      },
      get syncSessionSignalsWithState() {
        return syncSessionSignalsWithState;
      },
      get providerHandlers() {
        return providerHandlers;
      },
      get giteaHandlers() {
        return giteaHandlers;
      },
    },
  });
  const nativeWorkspaces = createRuntimeNativeWorkspaces({
    saveWorkspace: (...args) => returnObj.saveWorkspace(...args),
    deleteWorkspace: (...args) => returnObj.deleteWorkspace(...args),
    getState,
    assertMobileWorkspaceProfile,
    userDataPath,
    store,
    getViewerActiveWorkspaceId,
    sessions,
    broadcastState,
    syncTreeDirWatchers,
    withNativeWorkspaceLock,
    refreshGit,
    findActiveCompanionSource,
    late: {
      get syncSessionSignalsWithState() {
        return syncSessionSignalsWithState;
      },
    },
  });
  const workspaceSave = createRuntimeWorkspaceSave({
    getWindowProfileId,
    getState,
    assertWorkspaceInViewerProfile,
    assertMobileWorkspaceProfile,
    findActiveCompanionSource,
    findAttachedCompanionsFor,
    store,
    getViewerActiveWorkspaceId,
    shared,
    emitNotificationTargetRemoved,
    azureReviewStore,
    refreshProvider,
    sessions,
    refreshGit,
    broadcastState,
    syncTreeDirWatchers,
    getPayload,
    gitProviderForRemote,
    finalizeWorkspaceRemoval,
    late: {
      get taskRunner() {
        return taskRunner;
      },
      get syncSessionSignalsWithState() {
        return syncSessionSignalsWithState;
      },
      get ensureVisibleSession() {
        return ensureVisibleSession;
      },
      get refreshAzure() {
        return refreshAzure;
      },
    },
  });
  const settingsApi = createRuntimeSettings({
    getState,
    store,
    clearProgramStatus,
    discardPermissionOffers,
    tunnel,
    shared,
    ensureRemoteOriginReady: (...args) => remoteAccess.ensureRemoteOriginReady(...args),
    startAgentNotifyServer,
    stopAgentNotifyServer,
    reconfigureTelegram,
    reconfigureMobile: (...args) => mobileRelay.reconfigureMobile(...args),
    docker,
    broadcastState,
    getPayload,
    credentialStore,
    getWindowProfileId,
    late: {
      get mobileSecureStorageAvailable() {
        return mobileSecureStorageAvailable;
      },
      get MOBILE_SECURE_STORAGE_REQUIRED_MESSAGE() {
        return MOBILE_SECURE_STORAGE_REQUIRED_MESSAGE;
      },
      get sessionSignals() {
        return sessionSignals;
      },
      get mobileDeviceStore() {
        return mobileDeviceStore;
      },
      get mobileRelayE2eSessionStore() {
        return mobileRelayE2eSessionStore;
      },
      get remoteBrowserTicketStore() {
        return remoteBrowserTicketStore;
      },
      get operations() {
        return operations;
      },
    },
  });
  const profileApi = createRuntimeProfiles({
    store,
    broadcastState,
    getPayload,
    getState,
    ACTIVE_TASK_STATES,
    shared,
    removeAgentData,
    late: {
      get taskRunner() {
        return taskRunner;
      },
      get stopAutomationRuns() {
        return stopAutomationRuns;
      },
      get jiraCache() {
        return jiraCache;
      },
      get providerHandlers() {
        return providerHandlers;
      },
    },
  });
  const remoteAccess = createRuntimeRemoteAccess({
    shared,
    checkRemoteOriginImpl,
    broadcastState,
    getState,
    tunnel,
    getPayload,
    store,
    late: {
      get remoteBrowserTicketStore() {
        return remoteBrowserTicketStore;
      },
    },
  });
  const { registryOwning, requireRemoteClientRegistry, ensureRemoteOriginReady } = remoteAccess;
  const peerWindows = createRuntimePeerWindows({
    getState,
    broadcastState,
    late: {
      get runtimePeers() {
        return runtimePeers;
      },
      get mobileManager() {
        return mobileManager;
      },
    },
  });
  // --- Mobile integration ---
  // Desktop's own device identity: a stable device id + long-lived X25519
  // keypair, persisted via credential-store (never in state.json/Firebase —
  // plan §5.1/§10.4). Generated once on first run, then reused every start.
  const MOBILE_DEVICE_ID_REF = "mobile:desktop-device-id";
  const MOBILE_PRIVATE_KEY_REF = "mobile:desktop-device-private-key";
  /**
   * Mobile's keys (the desktop's X25519 key, the Firebase refresh token, the relay installation key)
   * are only ever stored encrypted — the credential store refuses them as base64 plaintext — so the
   * integration cannot run, and cannot be turned on, on a machine whose OS keychain is unavailable.
   */
  const mobileSecureStorageAvailable = (): boolean =>
    typeof credentialStore.isEncryptionAvailable === "function" ? credentialStore.isEncryptionAvailable() : true;
  const MOBILE_SECURE_STORAGE_REQUIRED_MESSAGE =
    "Mobile needs secure storage: the OS keychain is not available, and Mobile's keys are never stored as plaintext.";
  shared.mobileDeviceId = credentialStore.getSecret(MOBILE_DEVICE_ID_REF);
  if (!shared.mobileDeviceId) {
    shared.mobileDeviceId = randomUUID();
    await credentialStore.setSecret(MOBILE_DEVICE_ID_REF, shared.mobileDeviceId);
  }
  const existingMobilePrivateKeyPem = credentialStore.getSecret(MOBILE_PRIVATE_KEY_REF);
  const mobileOwnKeyPair = existingMobilePrivateKeyPem
    ? importPrivateKeyPem(existingMobilePrivateKeyPem)
    : generateX25519KeyPair();
  if (!existingMobilePrivateKeyPem) {
    if (mobileSecureStorageAvailable()) {
      await credentialStore.setSecret(MOBILE_PRIVATE_KEY_REF, exportPrivateKeyPem(mobileOwnKeyPair.privateKey));
    } else {
      // Kept in memory for this run only and never written: Mobile stays off until secure storage
      // exists (the key is regenerated then, which is harmless for an integration never paired).
      log.warn("mobile identity key not persisted: secure storage is unavailable");
    }
  }
  const mobileOwnPublicKeyBase64 = exportRawPublicKey(mobileOwnKeyPair.publicKey).toString("base64");

  const mobileIdentity = createRuntimeMobileIdentity({
    reviewBridgeRoot,
    getState,
    store,
    shared,
    broadcastState,
    dependencies,
    mobileOwnKeyPair,
    desktopProfileFocusOrder,
    late: {
      get clearAlertSession() {
        return clearAlertSession;
      },
    },
  });
  const {
    remoteBrowserTicketStore,
    mobileDeviceStore,
    mobileRelayE2eSessionStore,
    mobileAuditLogStore,
    mobileCommandDispatcher,
    mobileWebSessionTicketStore,
    mobileNotificationOrigins,
    setLiveMobileSessions,
    RELAY_OFF,
    mobileAuditFileLogger,
    mobileIdempotencyStore,
  } = mobileIdentity;

  const installationClient = createRuntimeInstallationClient({
    credentialStore,
    mobileSecureStorageAvailable,
    store,
    broadcastState,
    shared,
    reconfigureMobile: (...args) => mobileRelay.reconfigureMobile(...args),
    userDataPath,
  });
  const {
    ensureInstallationRestClient,
    declaredEnvironment,
    MOBILE_FIREBASE_REFRESH_TOKEN_REF,
    MOBILE_ACCOUNT_BINDING_REF,
    MOBILE_REGISTRATION_ONBOARDING_REF,
    readInstallationBinding,
    writeInstallationBinding,
    bootstrapTrust,
    environmentMismatch,
    bootstrapClient,
    configuredFirebase,
    registrationOnboarding,
  } = installationClient;

  const mobileManagerModule = createRuntimeMobileManager({
    shared,
    ensureInstallationRestClient,
    dependencies,
    mobileDeviceStore,
    mobileAuditLogStore,
    mobileOwnPublicKeyBase64,
    mobileOwnKeyPair,
    getState,
    mobileCommandDispatcher,
    mobileWebSessionTicketStore,
    mobileNotificationOrigins,
    mobileRelayE2eSessionStore,
    getPayload,
  });
  const { mobileManager, mobileTransportDeps, mobileTransport, mobileSystemChannel } = mobileManagerModule;

  // THE ACCOUNT MANAGER (plan §8.1). Built once, like MobileManager, and for the same reason: one
  // per installation whatever the window count, so every window renders the same derived state
  // rather than each computing its own.
  //
  // `openExternal` is injected rather than imported: `shell.openExternal` is Electron's and lives in
  // the main process, and the runtime is constructed before the IPC layer registers. The indirection
  // is the same forward-reference trick `setMobileRemoteSessionRevoker` uses, and it means a test
  // drives the checkout flow without an Electron shell.
  // The SAME Ed25519 installation key the relay connector proves possession of. One key per data
  // directory, one identity: a second key would make "which installation is this" a question with
  // two answers, and the account cap counts keys.
  const accountInstallationIdentity = await loadRelayInstallationIdentity({
    installationId: shared.mobileDeviceId,
    credentialStore,
  });
  const account = createRuntimeAccount({
    shared,
    ensureInstallationRestClient,
    declaredEnvironment,
    accountInstallationIdentity,
    mobileDeviceStore,
    mobileManager,
    credentialStore,
    MOBILE_DEVICE_ID_REF,
    MOBILE_FIREBASE_REFRESH_TOKEN_REF,
    MOBILE_ACCOUNT_BINDING_REF,
    MOBILE_REGISTRATION_ONBOARDING_REF,
    readInstallationBinding,
    writeInstallationBinding,
    mobileAuditLogStore,
    bootstrapTrust,
    environmentMismatch,
    getState,
    mobileSecureStorageAvailable,
    userDataPath,
    bootstrapClient,
    configuredFirebase,
    mobileTransportDeps,
  });
  const { cancelOnlineBootstrap, accountManager, ensureOnlineServicesReady } = account;

  account.startTokenRefresh();

  const mobileRelay = createRuntimeMobileRelay({
    shared,
    dependencies,
    credentialStore,
    mobileTransport,
    declaredEnvironment,
    readInstallationBinding,
    getState,
    mobileSecureStorageAvailable,
    mobileDeviceStore,
    mobileRelayE2eSessionStore,
    mobileSystemChannel,
    mobileManager,
    ensureOnlineServicesReady,
    mobileAuditLogStore,
    setLiveMobileSessions,
    mobileOwnKeyPair,
    mobileWebSessionTicketStore,
    RELAY_OFF,
    accountManager,
    broadcastState,
    getPayload,
    MOBILE_SECURE_STORAGE_REQUIRED_MESSAGE,
    registrationOnboarding,
    store,
  });
  const { reconfigureMobile } = mobileRelay;

  mobileRelay.subscribe();

  const runtimePeers = createRuntimePeers({
    getState: () => getState(),
    mutate: (reason, mutator) => store.mutate(reason, mutator),
    credentials: credentialStore,
    appVersion: packageVersion,
    emit: (event, payload) => shared.events.emit(event, payload),
    getAttentionPayload: () => ({ appState: { workspaces: getState().workspaces }, attention: getAttentionSnapshot() }),
    changed: () => broadcastState(),
    getInstallationNoteRevision: () => shared.installationNoteRevision,
  });

  // --- Agent Task Runner ---
  const taskRunner = new AgentTaskRunner();

  function getState(): AppState {
    return store.getState() as AppState;
  }

  // Tell the file-manager which `rootPath` values are legitimate. Without
  // this hook safePath() rejects every fs request, which is the right
  // default — but here we expose the set of paths the user has actually
  // opened (workspace cwds + any git/review/quickfix roots tied to those
  // workspaces). Anything outside is refused even with a valid token.
  //
  // A caller bound to a profile (a remote / mobile client) gets only the roots of
  // that profile's workspaces; an unbound caller keeps every workspace's.
  fm.setAllowedRootsResolver((callerProfileId?: string) => {
    const roots: string[] = [];
    for (const ws of getState().workspaces || []) {
      if (callerProfileId && (ws.profileId || "default") !== callerProfileId) continue;
      if (ws.cwd) roots.push(ws.cwd);
      if (Array.isArray(ws.gitRoots)) roots.push(...ws.gitRoots.filter(Boolean));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const review = (ws as any).review?.checkout?.rootPath;
      if (review) roots.push(review);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const quickfix = (ws as any).quickfix?.rootPath;
      if (quickfix) roots.push(quickfix);
    }
    return roots;
  });

  function getNotificationConfig(state = getState()) {
    return state.settings?.notifications || APP_CONFIG.notifications;
  }

  // --- Provider workspace lifecycle (extracted to runtime-provider-lifecycle.js) ---
  const providerLifecycle = createProviderLifecycle({
    gitea,
    getGiteaSettings,
    getGiteaConnections,
    getState,
    store,
    azure,
    github,
    gitlab,
    git,
    azureReviewStore,
    getAzureSettings,
    getAzureConnections,
    getGitHubSettings,
    getGitHubConnections,
    getGitLabSettings,
    getGitLabConnections,
    parseAzureReviewWorkspaceHint,
    normalizeFsPath,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    createAzureWorkspaceReviewPanels: createAzureWorkspaceReviewPanels as (templates: any[]) => any[],
    findWorkspace: findWorkspace as unknown as (state: AppState, workspaceId: string) => WorkspaceState | null,
  });
  const {
    ensureAzureWorkspace,
    refreshAzure,
    scheduleAzurePolling,
    ensureGitHubWorkspace,
    refreshGitHub,
    scheduleGitHubPolling,
    ensureGitLabWorkspace,
    refreshGitLab,
    scheduleGitLabPolling,
    ensureGiteaWorkspace,
    refreshGitea,
    scheduleGiteaPolling,
  } = providerLifecycle;

  const reviewGit = createRuntimeReviewGit({
    gitea,
    refreshGitea,
    getState,
    azure,
    github,
    gitlab,
    reviewBridgeStore,
    refreshGit,
    refreshAzure,
    refreshGitHub,
    refreshGitLab,
    broadcastState,
    shared,
    auditLogStore,
    githubAuditLogStore,
    gitlabAuditLogStore,
    giteaAuditLogStore,
    gitAuditLogStore,
    dependencies,
    assertWorkspaceInViewerProfile,
    getWindowProfileId,
  });
  const { reviewGitService } = reviewGit;
  await shared.reviewGitBroker!.start();

  tunnel.setBinaryPreference?.(getState().settings.remoteAccess.cloudflaredPath || "");

  const versionChecker = createUpdateCheckerForDistribution({
    currentVersion: packageVersion,
    repositoryUrl: APP_CONFIG.app.repositoryUrl,
    userDataPath,
    distribution,
    microsoftStoreUrl: APP_CONFIG.app.microsoftStoreUrl,
  });

  const {
    projectAlerts,
    sessionSignals,
    getAttentionSnapshot,
    displayTabTitle,
    cancelPromptTimer,
    resetSessionSignal,
    deleteSessionSignal,
    clearProjectAlerts,
    clearAlertSession,
    getSessionSignal,
    addProjectAlert,
    raiseAlert: raiseAlertBase,
    raiseWaitingAlert,
    ensureVisibleSession,
    disposeDeferredSpawns,
    syncSessionSignalsWithState,
    shouldTrackProjectAlert,
    updateVisibleSessions,
    dropViewerVisibility,
    isSessionVisible,
    isSessionCurrentlyVisible,
    markSessionPromptInjected,
  } = createRuntimeAttentionManager({
    log,
    getState,
    sessions,
    createSessionId,
    parseSessionId,
    getNotificationConfig,
    createSessionSignal,
    adaptiveForget,
    metricsRecordAlert,
    APP_CONFIG,
    AGENT_NAME_RE,
    ATTENTION_VISIBILITY_GRACE_MS,
    attentionContext,
    broadcastState,
    isKnownPluginProject,
    getRecoveryCandidateIds: () => new Set(shared._recoveryCandidates.map((c) => c.workspaceId)),
    onAlertResolved: (alertId) => mobileManager.resolveDesktopAlert(alertId),
  });

  shared.automationsSnapshot = () => ({
    paused: getState().settings.automations.paused,
    byWorkspaceId: {},
    recentRuns: [],
  });

  const pipelineCheckStartedAt = Date.now();

  // --- Telegram command dispatch (extracted to runtime-telegram-dispatch.js) ---
  const { dispatchTelegramCommand } = createTelegramDispatch({
    log,
    getState,
    telegramManager,
    getRt: () => shared._rt,
    clearAlertSession,
    broadcastState,
    worktreeTreePath,
    captureMainWindowPng: dependencies.captureMainWindowPng,
    ensureWindowForProfile: dependencies.ensureWindowForProfile,
    startTaskWithAgents,
  });
  telegramManager.on("command", (cmd: unknown) => {
    void dispatchTelegramCommand(cmd);
  });

  // --- Task runner init (needs broadcastState and sessions) ---
  taskRunner.init({
    writeToSession(sessionId, data, signal) {
      sessions.writeToSession(sessionId, data, signal);
      markSessionPromptInjected(sessionId);
    },
    getState,
    broadcastState,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    raiseAlert({ projectId, panelId, sessionId, title, kind, detail, message, tier, urgency, exitCode }: any) {
      // Task runner completions/failures are authoritative — always T1.
      // `failed` variants are urgent so the user notices a broken task.
      const inferredUrgency = urgency || (kind === "waiting" || kind === "completed" ? "normal" : "urgent");
      raiseAlert({
        projectId,
        panelId,
        sessionId,
        title,
        kind,
        detail,
        message,
        tier: tier ?? 1,
        urgency: inferredUrgency,
        exitCode,
      });
    },
    async restartSession(sessionId) {
      taskRunner.cancelPendingInput(String(sessionId || ""));
      clearTerminalReplay(String(sessionId || ""));
      shared.sshMcpBroker?.revokeSession(String(sessionId || ""));
      shared.internalMcpBroker?.revokeSession(String(sessionId || ""));
      shared.reviewGitBroker?.revokeSession(String(sessionId || ""));
      await sessions.restartSession(getState, sessionId);
      resetSessionSignal(sessionId);
    },
    // Debounced persistence trigger. taskRunner mutates state in-memory and
    // relies on opportunistic store.mutate() calls elsewhere to flush to
    // disk. That's flaky for crash recovery: a task that flips to "running"
    // and is then killed before any unrelated mutation runs would never have
    // its active state persisted, so reconcileOnStartup wouldn't see it as a
    // candidate. Schedule an async save so lifecycle transitions reach disk.
    saveState() {
      schedulePersist();
    },
    // Krok 2/9 — is the session provably still working? busy flag plus recent
    // output (last 30s) or an active sub-agent burst. Used to avoid giving up
    // on the judge while it's mid-evaluation.
    isSessionBusy(sessionId: string) {
      const signal = sessionSignals.get(sessionId);
      if (!signal) return false;
      const recentOutput = signal.lastOutputAt > 0 && Date.now() - signal.lastOutputAt < 30_000;
      return Boolean(signal.busy) && recentOutput;
    },
    // Krok 1 — has this session proven it emits completion/UserPromptSubmit
    // hooks? Only then can we wait for a submit confirmation.
    isSessionHookCapable(sessionId: string) {
      const signal = sessionSignals.get(sessionId);
      return Boolean(signal?.completionHookCapable);
    },
    // Dropout detection — last output looks like a bare shell prompt, i.e. the
    // agent CLI exited back to its parent shell mid-task (forced update / crash)
    // without the PTY dying. Lets the task runner restart the agent.
    onTaskWaitResolved(workspaceId, sessionId) {
      const wait = projectAlerts
        .get(workspaceId)
        ?.alerts.find((alert) => alert.sessionId === sessionId && alert.detail?.startsWith("task-waiting:"));
      if (!wait) return;
      clearProjectAlerts(workspaceId, wait.panelId);
      broadcastState();
    },
    onTaskStateChanged(workspaceId, state) {
      // Only the task runner can confirm a Companion answer or a retry/reset
      // after failure. Leave unrelated terminal questions in the same workspace alone.
      const alerts = projectAlerts.get(workspaceId)?.alerts || [];
      for (const alert of alerts) {
        const answered = alert.detail === "companion:awaiting-user" && state !== "awaiting-user";
        const retried = alert.detail?.startsWith("task-failed") && state !== "failed";
        if (answered || retried) {
          clearProjectAlerts(workspaceId, alert.panelId);
          broadcastState();
        }
      }
      void shared.automationRunner
        ?.onTaskState(workspaceId, state)
        .catch((error) => reportAutomationError(workspaceId, error));
    },
    isAgentDroppedToShell(sessionId: string) {
      const signal = sessionSignals.get(sessionId);
      return Boolean(signal?.lastOutputLine && looksLikeShellPrompt(signal.lastOutputLine));
    },
  });

  // Automation state belongs to the runtime rather than a window or profile view.
  const automationJournal = new AutomationJournal(
    path.join(userDataPath, "automations"),
    (message) => log.warn(message),
    broadcastState,
    async (workspaceId, runs) => {
      const workspace = getState().workspaces.find((item) => item.id === workspaceId && item.kind === "automation");
      if (!workspace?.cwd || !/^[A-Za-z0-9_-]+$/u.test(workspaceId)) return;
      const root = await realpath(workspace.cwd).catch(() => "");
      const runsDir = await realpath(path.join(workspace.cwd, ".strideterm", "automations", workspaceId, "runs")).catch(
        () => "",
      );
      if (!root || !runsDir) return;
      const relative = path.relative(root, runsDir);
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return;
      for (const run of runs) {
        if (!/^[A-Za-z0-9_-]+$/u.test(run.runId)) continue;
        await rm(path.join(runsDir, run.runId), {
          recursive: true,
          force: true,
        }).catch((error) =>
          log.warn("old automation run files could not be removed", {
            workspaceId,
            runId: run.runId,
            error: error instanceof Error ? error.name : "error",
          }),
        );
      }
    },
    (workspaceId, run) => {
      const fields = {
        workspaceId,
        runId: run.runId,
        trigger: run.trigger.type,
        state: run.state,
        reason: run.reason,
        exitCode: run.exitCode,
      };
      if (["failed", "timed-out", "interrupted"].includes(run.state)) log.warn("automation run transition", fields);
      else log.info("automation run transition", fields);
    },
  );
  const automationAgentChanges = new AutomationAgentChanges(path.join(userDataPath, "automation-agent-changes.json"));
  await automationAgentChanges
    .load()
    .catch((error) => log.warn("automation change history could not be read", { err: String(error) }));
  const automationCreateKeys = new AutomationCreateKeys(
    path.join(userDataPath, "automation-create-keys.json"),
    (item) =>
      getState().workspaces.some(
        (workspace) =>
          workspace.id === item.workspaceId &&
          workspace.kind === "automation" &&
          (workspace.profileId || "default") === item.profileId &&
          workspace.automation?.parentWorkspaceId === item.parentId,
      ),
  );
  await automationCreateKeys.load().catch((error) => {
    shared.automationCreateKeysAvailable = false;
    log.warn("automation creation history could not be read", { err: String(error) });
  });
  const automations = createRuntimeAutomations({
    getState,
    shared,
    automationAgentChanges,
    broadcastState,
    telegramManager,
    resolveProfileDisplayName,
    automationJournal,
    providerConnectionsFromSettings,
    store,
    terminalReplay,
    sessions,
    getNotificationConfig,
    getSessionSignal,
    markSessionPromptInjected,
    currentPullRequest,
    startPullRequestReview,
    reviewBridgeStore,
    assertNoConflictingActiveTask,
    taskRunner,
    startTaskWithAgents,
    ACTIVE_TASK_STATES,
    github,
    credentialStore,
    userDataPath,
    automationEventBus,
    gitlab,
    gitea,
    getGiteaSettings,
    assertWorkspaceInViewerProfile,
    syncJiraPolling,
    dependencies,
    resolveWorktreeRepoPath,
    execFileTextImpl,
    withWorktreeMutationLock,
    ensureWorktree,
    getPayload,
    late: {
      get operations() {
        return operations;
      },
      get returnObj() {
        return returnObj;
      },
    },
  });
  const {
    reportAutomationError,
    stopAutomationRuns,
    automationDefinitionsFor,
    githubIssuePoller,
    gitlabIssuePoller,
    giteaIssuePoller,
    drainAutomationEvents,
  } = automations;
  automations.subscribe();

  // Collect tasks that were active when the app last closed.
  // taskRunner.init() ran #reconcileOnStartup, which paused those tasks
  // and built the candidate list. We surface the list to the renderer via
  // meta.recoveryCandidates (see getMeta below) so the dialog can open.
  // The dialog is the only resume path — silent auto-resume was unreliable
  // (the freshly-spawned agent's first idle event sometimes never reached
  // the runner, leaving the task stuck on "running" forever).
  shared._recoveryCandidates = taskRunner.getStartupRecoveryCandidates();
  if (shared._recoveryCandidates.length > 0) {
    log.info("startup: found tasks active at last close", {
      count: shared._recoveryCandidates.length,
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function isKnownPluginProject(project: any) {
    if (!project) {
      return false;
    }
    if (project.source === "plugin" || project.pluginId) {
      return true;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return shared.pluginManager.getPlugins().some((plugin: any) => {
      if (plugin.error || !plugin.workspaceDefaults) {
        return false;
      }
      const template = plugin.workspaceDefaults;
      const templateName = template.name || plugin.name;
      const templateIcon = template.icon || plugin.icon || APP_CONFIG.ui.defaultProjectIcon;
      const templateKind = template.kind || plugin.kind || APP_CONFIG.ui.defaultProjectKind;
      return templateName === project.name && templateIcon === project.icon && templateKind === project.kind;
    });
  }

  usage.start();

  terminalEvents.subscribe();

  docker.on("updated", () => {
    broadcastState();
  });

  git.on("updated", () => {
    broadcastState();
  });
  git.on(
    "freshness",
    (payload: { workspaceId: string; rootPath: string; stale: boolean; refreshing?: boolean; error?: string }) => {
      shared.events.emit("git:freshness", payload);
      if (payload.refreshing) broadcastState();
    },
  );

  azure.on("updated", () => {
    broadcastState();
  });

  github.on("updated", () => {
    broadcastState();
  });

  gitea.on("updated", () => broadcastState());
  gitlab.on("updated", () => {
    broadcastState();
  });

  tunnel.on("updated", () => {
    broadcastState();
  });

  gitRefresh.start();

  async function refreshDocker() {
    return docker.refresh();
  }

  /** The generic long-operation mechanism: accepted → answered at once → one result event. */
  const operations = createOperationRegistry({
    dir: path.join(userDataPath, "operations"),
    log,
    emitFinished: (event) => {
      if (event.kind !== "review-pr-inspect" && event.kind !== "review-pr-action-proposal") {
        shared.events.emit(OPERATION_FINISHED_CHANNEL, event);
      }
      if (event.kind !== OPERATION_KIND_REVIEW_START) return;
      const record = operations.find(event.operationId);
      const provider = isReviewProviderId(record?.intent.provider) ? record.intent.provider : undefined;
      const prKey = String(record?.intent.prKey || "");
      const result = "result" in event ? event.result : undefined;
      const started = Boolean(result && result.launched === true);
      const agentName = String(result?.agentName || record?.artifacts.agentName || "");
      shared.externalNotificationEvents.emit(
        "event",
        buildExternalNotificationEvent({
          eventId: `review-start:${event.operationId}`,
          profileId: event.profileId,
          workspaceId: event.workspaceId || String(record?.artifacts.workspaceId || "review"),
          kind: "review",
          title: started ? "Basic review started" : "Basic review could not start",
          detail: started
            ? `${agentName || "Review agent"} started for ${prKey}.`
            : "error" in event
              ? event.error.message
              : "The review agent did not start.",
          ...(provider ? { provider } : {}),
          ...(prKey ? { prKey } : {}),
          operationId: event.operationId,
          reviewStatus: started ? "started" : "failed",
          ...(agentName ? { agentName } : {}),
        }),
      );
    },
    onChange: () => broadcastState(),
  });
  shared.reviewPrActionService = createReviewPrActionService({
    getState,
    locate: (workspaceId, profileId) => reviewGitService.locate(workspaceId, profileId),
    operations,
    auditStores: {
      azure: auditLogStore,
      github: githubAuditLogStore,
      gitlab: gitlabAuditLogStore,
      gitea: giteaAuditLogStore,
    },
    refreshGitea,
    refreshAzure,
    refreshGitHub,
    refreshGitLab,
    broadcastState,
    log,
  });

  shared.pluginManager = await createPluginManagerImpl({
    pluginsDir,
    builtinPluginsDir: builtinPluginsDir || null,
    runtime: null, // Will be set after construction
  });

  async function runInitialRefresh() {
    // Same demand predicate as the poll: probing docker on a launch that never
    // opens a docker workspace costs a cold `wsl.exe` spawn (seconds of blocked
    // main thread) for a snapshot nothing reads. activateWorkspace refreshes on
    // its own when the user does open one.
    if (hasActiveDockerConsumer(getState())) {
      await refreshDocker();
    }
    // perf-1: eager refresh only the active workspace; background-refresh the rest
    const activeId = getState().activeWorkspaceId;
    if (activeId) {
      await refreshGit(activeId);
    }
    syncInterestedGitWorkspaces();
    await refreshAzure();
    scheduleAzurePolling();
    await refreshGitHub();
    scheduleGitHubPolling();
    await refreshGitLab();
    scheduleGitLabPolling();
    await refreshGitea();
    scheduleGiteaPolling();
    await syncWorktrees();
    await tunnel.refreshAvailability();

    // Auto-tunnel restoration was here previously, but it ran BEFORE the
    // remote-access server had reported back via setRemoteInfo whether it
    // actually bound its port. When another strideterm instance (commonly
    // dev running alongside prod) was already holding port 43123, the
    // probe would silently succeed against THAT process, cloudflared
    // would tunnel into the wrong instance, and the user would only
    // notice once the other instance shut down. Auto-tunnel now fires
    // from setRemoteInfo on the first reported state — see the one-shot
    // guard `autoTunnelBootstrapped` below.
  }

  // ensureNotifyScript never rejects — it swallows its own fs errors and
  // resolves { ok: false, error }. High blast radius: if writing notify.mjs
  // fails, ALL agent hooks silently stop working (no idle/permission-prompt
  // detection) with zero trace unless the resolved failure is logged.
  const notifyScriptResult = await ensureNotifyScript(userDataPath);
  if (!notifyScriptResult.ok) {
    log.error("ensureNotifyScript failed — agent hooks may not work", {
      userDataPath,
      err: notifyScriptResult.error,
    });
  }
  // strIDEterm <= 2.4.20 wrote a Claude-style `hooks` block into the OpenCode
  // config. OpenCode rejects the unrecognized key and refuses to start, so a
  // user hit by this can't reach the Settings dialog's Remove button through
  // a working opencode — heal it here instead, and move anyone who had opted
  // in over to the plugin. No-op for everyone else.
  await migrateLegacyOpencodeHooks();
  await startAgentNotifyServer();
  ensureDockerPolling();
  ensureGitPolling();
  syncTreeDirWatchers();
  reconfigureTelegram();
  await runtimePeers.start();
  const retiredMobileDeviceId = credentialStore.getSecret("mobile:retired-desktop-device-id");
  if (retiredMobileDeviceId) {
    await mobileManager.switchInstallationIdentity(shared.mobileDeviceId, retiredMobileDeviceId);
    await credentialStore.deleteSecret("mobile:retired-desktop-device-id");
  }
  shared.mobileRuntimeInitialized = true;
  if (bindingSaysEnrolled(readInstallationBinding()) && !getState().settings.integrations.mobile.enabled) {
    void ensureOnlineServicesReady({ purpose: "refresh" });
  }
  void reconfigureMobile();
  if (deferInitialRefresh) {
    scheduleAzurePolling();
    scheduleGitHubPolling();
    scheduleGitLabPolling();
    // Spawn PTYs for the active workspace BEFORE the slow refreshes so the
    // first paint doesn't sit at "0 running" while Docker/Git/Azure/GitHub
    // refresh — and so a hang in one of those refreshes doesn't strand
    // the user with empty panes for the whole session.
    ensureVisibleSession();
    broadcastState();
    runInitialRefresh()
      .then(() => broadcastState())
      .catch((error) => {
        log.warn("initial refresh error", { err: error.message });
        broadcastState();
      });
  } else {
    ensureVisibleSession();
    await runInitialRefresh();
  }

  // Deferred version check — runs 10s after startup, non-blocking.
  setTimeout(() => {
    versionChecker
      .checkForUpdates()
      .then(() => broadcastState())
      .catch((err: unknown) => {
        // A permanently-failing check would otherwise be invisible forever —
        // it silently retries in the background with no diagnostic trail.
        log.debug("startup version check failed", { err: (err as Error)?.message || String(err) });
      });
  }, 10_000);

  // Deferred orphan prune — runs ~5s after startup, non-blocking. Removes
  // workspaces whose cwd is gone (e.g. worktree dirs the user nuked
  // externally, or a previous deleteFromDisk that bailed mid-way and left
  // a state entry pointing at nothing). Delayed so external drives /
  // network mounts have a chance to come up first; skipped while a task
  // recovery dialog is still pending.
  //
  // Gated behind deferInitialRefresh so it only fires in production (Electron
  // main passes deferInitialRefresh: true). Tests run with fake timers and
  // would otherwise advance past the 5s deadline mid-test, prune workspaces
  // whose fixture cwd doesn't exist on disk (e.g. `/tmp/idletask`), and
  // throw off attention/runtime assertions.
  if (deferInitialRefresh) {
    setTimeout(() => {
      pruneOrphanedWorkspaces().catch((err) => {
        log.warn("pruneOrphanedWorkspaces failed", { err: (err as Error)?.message });
      });
    }, 5_000);
  }

  const gitHandlers = createGitHandlers({
    log,
    git,
    store,
    getPayload,
    broadcastState,
    refreshGit,
    resolveGitWorkspace,
    resolveGitConnection,
    resolveGitRootPath,
    runGitWorkspaceAction,
    recordWorkspaceWork,
    operations,
    emitGitProgress: (payload) => shared.events.emit("git:push-progress", payload),
    syncWorktrees: async () => {
      await syncWorktrees();
    },
    setGitInterest,
    clearGitInterestOwners,
  });

  const sshHandlers = createSshHandlers({ sshManager, store, credentialStore, broadcastState });

  const dockerHandlers = createDockerHandlers({
    docker,
    dockerLogManager,
    dockerShellManager,
    getPayload,
    refreshDocker,
    ensureDockerPolling,
  });

  const jiraCache = createJiraCache(path.join(userDataPath, "jira-cache.sqlite"));
  const githubIssueCache = createGitHubIssueCache(path.join(userDataPath, "github-issue-cache.sqlite"));
  const githubIssueReads = createGitHubIssueReads(githubIssueCache);
  const jiraAttachmentCache = createJiraAttachmentCache(path.join(userDataPath, "jira-attachment-cache"));
  const jiraManager = new JiraManager(credentialStore, dependencies.fetchImpl, jiraCache);
  jiraManager.retainConfiguredScopes((getState().settings.integrations.jira?.connections || []) as JiraConnection[]);
  const giteaHandlers = createGiteaHandlers({
    gitea,
    getState,
    getPayload,
    store,
    credentialStore,
    audit: giteaAuditLogStore,
    ensureWorkspace: ensureGiteaWorkspace,
    refresh: refreshGitea,
    schedulePolling: scheduleGiteaPolling,
    getViewerProfileId: getWindowProfileId,
    getViewerActiveWorkspaceId,
    mirrorRemoteViewerWorkspace,
    async openWorkspaceSessions(workspaceId) {
      sessions.syncWithState(getState());
      await git.registerWorkspaces?.(getState().workspaces);
      syncInterestedGitWorkspaces();
      await refreshGit(workspaceId);
      ensureVisibleSession(workspaceId);
    },
    gitSnapshot: (workspace, rootPath) => git.getSnapshot(workspace.id, resolveGitRootPath(workspace, rootPath || "")),
    broadcastState,
    log,
  });
  const providerHandlers = createProviderHandlers({
    gitea,
    refreshGitea,
    log,
    operations,
    startGitHubIssueAgent,
    getState,
    store,
    azure,
    github,
    gitlab,
    git,
    sessions,
    credentialStore,
    auditLogStore,
    githubAuditLogStore,
    gitlabAuditLogStore,
    azureReviewStore,
    reviewBridgeStore,
    getPayload,
    broadcastState,
    refreshAzure,
    refreshGitHub,
    refreshGitLab,
    refreshGit,
    registerGitWorkspaces: async () => {
      await git.registerWorkspaces?.(getState().workspaces);
      syncInterestedGitWorkspaces();
    },
    ensureAzureWorkspace,
    ensureGitHubWorkspace,
    ensureGitLabWorkspace,
    ensureVisibleSession,
    scheduleAzurePolling,
    scheduleGitHubPolling,
    scheduleGitLabPolling,
    resolveGitWorkspace,
    resolveGitRootPath,
    getAzureSettings,
    getAzureConnections,
    getGitHubSettings,
    getGitHubConnections,
    getGitLabSettings,
    getGitLabConnections,
    assertWorkspaceInViewerProfile,
    assertPrInViewerProfile,
    getViewerProfileId: getWindowProfileId,
    getViewerActiveWorkspaceId,
    jiraCache,
    getRemoteClientRegistry: (remoteSessionId: string) => registryOwning(remoteSessionId),
    jiraAttachmentCache,
    jiraManager,
    githubIssueReads,
    mirrorRemoteViewerWorkspace,
    recordWorkspaceWork,
    finalizeWorkspaceRemoval,
    removeJiraPollingForConnection: async (profileId: string, connectionId: string) => {
      await shared.jiraPolling?.removeConnection(profileId, connectionId);
    },
    getJiraPollingStatus: (profileId: string) => shared.jiraPolling?.getWatchStatuses(profileId) ?? {},
    // A user action in Jira checks the profile's alert queries now, unless one polled in the last 2 minutes.
    nudgeJiraPolling: async (profileId: string) =>
      (await shared.jiraPolling?.pollProfileSoon(profileId, 2 * 60_000)) ?? 0,
  });
  shared.jiraWorkspaceViewsSnapshot = providerHandlers.getJiraWorkspaceViewsSnapshot;
  const gridHandlers = createGridHandlers({
    store,
    getState,
    getPayload,
    broadcastState,
    getRemoteClientRegistry: (remoteSessionId: string) => registryOwning(remoteSessionId),
  });

  const taskHandlers = createTaskHandlers({
    log,
    getState,
    getPayload,
    broadcastState,
    store,
    taskRunner,
    sessions,
    execFileTextImpl,
    recheckClaudeAvailability,
    assertWorkspaceInViewerProfile,
    recordWorkspaceWork,
    resolveCallerProfileId,
    assertNoConflictingActiveTask,
    worktreeTreePath,
    ensureWorktree,
    restartChangedTaskAgents: (workspaceId) => restartChangedTaskAgents(workspaceId),
    getRecoveryCandidates: () => shared._recoveryCandidates,
    setRecoveryCandidates: (next) => {
      shared._recoveryCandidates = next;
    },
    finalizeWorkspaceRemoval,
  });

  const taskService = taskAgents.createRuntimeTaskService();
  const jiraManagerForMcp = jiraManager;
  const jiraConnections = (): JiraConnection[] =>
    (getState().settings.integrations.jira?.connections || []) as JiraConnection[];
  const findGrantWorkspace = (scope: { profileId: string; workspaceId: string }) => {
    const workspace = getState().workspaces.find((item) => item.id === scope.workspaceId);
    return workspace && String(workspace.profileId || "default") === scope.profileId ? workspace : undefined;
  };
  const jiraMcpApi = createJiraInternalMcpApi({
    manager: jiraManagerForMcp,
    listConnections: (scope) => jiraConnections().filter((item) => item.profileId === scope.profileId && item.enabled),
    resolveConnection: async (_scope, connectionId) => jiraConnections().find((item) => item.id === connectionId),
    authorizeConnection: async (scope, connectionId) => {
      const workspace = findGrantWorkspace(scope);
      return Boolean(
        workspace &&
        workspace.jiraMcpEnabled === true &&
        jiraMcpWorkspaceSupported(workspace) &&
        jiraConnections().some(
          (connection) =>
            connection.id === connectionId && connection.profileId === scope.profileId && connection.enabled,
        ),
      );
    },
    authorizeIssue: async (scope, connectionId, issueIdOrKey) => {
      const workspace = findGrantWorkspace(scope);
      return Boolean(
        workspace?.jiraMcpEnabled === true &&
        jiraConnections().some(
          (item) => item.id === connectionId && item.profileId === scope.profileId && item.enabled,
        ) &&
        /^[A-Za-z0-9_-]{1,128}$/.test(issueIdOrKey),
      );
    },
    managedDataRoot: async () => path.join(strideDataDir(), "agent-data"),
    attachmentFolderLimits: () =>
      normalizeJiraAgentAttachmentLimits(getState().settings.integrations.jira?.agentAttachments),
    saveCommentDraft: async (scope, input) => {
      const draftId = randomUUID();
      const createdAt = new Date().toISOString();
      const connection = jiraConnections().find(
        (item) => item.id === input.connectionId && item.profileId === scope.profileId && item.enabled,
      );
      if (!connection) throw new Error("Jira connection is no longer available.");
      const issue = await jiraManagerForMcp.issue(connection, input.issueId);
      await store.mutate((draft: AppState) => {
        const activeConnection = (draft.settings.integrations.jira?.connections || []).find(
          (item) => item.id === input.connectionId && item.profileId === scope.profileId && item.enabled,
        );
        if (!activeConnection) throw new Error("Jira connection is no longer enabled in this profile.");
        const workspace = draft.workspaces.find(
          (item) => item.id === scope.workspaceId && String(item.profileId || "default") === scope.profileId,
        );
        if (!workspace?.jiraMcpEnabled) throw new Error("Jira MCP is no longer enabled for this workspace.");
        const drafts = workspace.jiraMcpCommentDrafts || (workspace.jiraMcpCommentDrafts = []);
        drafts.push({
          id: draftId,
          ref: issue.ref,
          body: input.body,
          sourceWorkspaceId: workspace.id,
          createdAt,
        });
        if (drafts.length > 100) drafts.splice(0, drafts.length - 100);
      });
      broadcastState();
      return { draftId, createdAt };
    },
  });
  const githubMcpApi = createGitHubInternalMcpApi({
    handlers: providerHandlers as unknown as Parameters<typeof createGitHubInternalMcpApi>[0]["handlers"],
    connections: () => getGitHubConnections(getState()) as unknown as GitHubMcpConnection[],
    viewerProfile: getWindowProfileId,
    operations,
    log,
    managedDataRoot: () => path.join(strideDataDir(), "agent-data"),
    attachmentFolderLimits: () =>
      normalizeJiraAgentAttachmentLimits(getState().settings.integrations.jira?.agentAttachments),
    workspaceRoots: (scope) => {
      const workspace = findGrantWorkspace(scope);
      return workspace ? [...new Set([workspace.cwd, ...(workspace.gitRoots || [])].filter(Boolean))] : [];
    },
    callerFlags: (scope) => {
      const workspace = findGrantWorkspace(scope);
      const parent = workspace?.task
        ? getState().workspaces.find((item) => item.id === workspace.task!.parentWorkspaceId)
        : undefined;
      return {
        githubMcpEnabled: workspace?.githubMcpEnabled === true,
        jiraMcpEnabled: workspace?.jiraMcpEnabled === true,
        unattended: Boolean(workspace?.automation || parent?.automation),
        isolation: callerIsolationOf(workspace),
      };
    },
    finishDevelopment: finishGitHubMcpDevelopment,
  });
  const jiraPollingStatePath = path.join(userDataPath, "jira-polling-state.json");
  let jiraPollingSaveQueue: Promise<unknown> = Promise.resolve();
  const loadJiraPollingStateFile = async (): Promise<JiraPollingState | undefined> => {
    let raw: string;
    try {
      raw = await readFile(jiraPollingStatePath, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      const parsed = sanitizeJiraPollingState(JSON.parse(raw));
      if (!parsed) jiraLog.warn("jira polling state file was not understood and has been reset");
      return parsed;
    } catch (error) {
      jiraLog.warn("jira polling state file is corrupt and has been reset", {
        err: error instanceof Error ? error.name : "error",
      });
      return undefined;
    }
  };
  const saveJiraPollingStateFile = (state: JiraPollingState): Promise<void> => {
    const write = jiraPollingSaveQueue.then(() => writeFileAtomic(jiraPollingStatePath, JSON.stringify(state)));
    jiraPollingSaveQueue = write.catch(() => undefined);
    return write;
  };
  try {
    const settings = getState().settings as unknown as {
      appliedMigrations: string[];
      integrations: { jira: { pollingState?: unknown } };
    };
    if (!settings.appliedMigrations.includes(JIRA_POLLING_STATE_FILE_MIGRATION)) {
      const legacy = sanitizeJiraPollingState(settings.integrations.jira.pollingState);
      if (legacy && !(await loadJiraPollingStateFile())) await saveJiraPollingStateFile(legacy);
      await store.mutate((draft: AppState) => {
        const draftSettings = draft.settings as unknown as {
          appliedMigrations: string[];
          integrations: { jira: { pollingState?: unknown } };
        };
        delete draftSettings.integrations.jira.pollingState;
        if (!draftSettings.appliedMigrations.includes(JIRA_POLLING_STATE_FILE_MIGRATION))
          draftSettings.appliedMigrations.push(JIRA_POLLING_STATE_FILE_MIGRATION);
      });
    }
  } catch (error) {
    jiraLog.warn("jira polling state could not be moved to its own file; it will be retried on next start", {
      err: error instanceof Error ? error.name : "error",
    });
  }
  const jiraPollingStore = createJiraPollingStoreAdapter(loadJiraPollingStateFile, saveJiraPollingStateFile);
  const lastJiraPollVisibleStatus = new Map<string, string>();
  shared.jiraPolling = new JiraPollingService({
    store: jiraPollingStore,
    poller: async (request) => {
      const connection = jiraConnections().find(
        (item) => item.id === request.connectionId && item.profileId === request.profileId && item.enabled,
      );
      if (!connection) return { kind: "unsupported", reasonCode: "connection-unavailable" };
      return pollJiraQuery(request, async (cursor, limit) => ({
        ...(await jiraManagerForMcp.pollSearchPage(connection, request.query, limit, cursor)),
        cache: {},
      }));
    },
    onStatus: (status) => {
      const scope = `poll:${status.queryId}`;
      if (status.status === "idle") logJiraRecovered(status.connectionId, scope);
      else if (status.status !== "polling")
        logJiraFailure(
          { connectionId: status.connectionId, scope, code: status.reasonCode ?? status.status },
          { queryId: status.queryId, pollStatus: status.status },
        );
      const key = JSON.stringify([status.profileId, status.connectionId, status.queryId]);
      const visible = status.status === "polling" ? undefined : `${status.status}:${status.reasonCode ?? ""}`;
      if (visible !== undefined && lastJiraPollVisibleStatus.get(key) !== visible) {
        lastJiraPollVisibleStatus.set(key, visible);
        broadcastState();
      }
    },
    onNotification: (notification) => {
      automationEventBus.publish(jiraPollToAutomationEvent(notification));
      const state = getState();
      const query = state.settings.integrations.jira.queries.find(
        (item) =>
          item.id === notification.queryId &&
          item.connectionId === notification.connectionId &&
          item.profileId === notification.profileId,
      );
      if (!query?.notificationsEnabled) return;
      const workspace = state.workspaces.find(
        (item) => item.kind === "jira" && String(item.profileId || "default") === notification.profileId,
      );
      const jiraIssueRef = {
        provider: "jira" as const,
        connectionId: notification.connectionId,
        issueId: notification.issueId,
        issueKey: notification.issueKey,
      };
      if (workspace) {
        const jiraAlertPanelId = `jira:${notification.connectionId}:${notification.issueId}`;
        raiseAlertBase({
          projectId: workspace.id,
          panelId: jiraAlertPanelId,
          sessionId: `jira:${workspace.id}:${notification.connectionId}:${notification.issueId}`,
          title: `${notification.issueKey} ${notification.type}`,
          kind: "jira",
          detail: "Jira issue changed in an opted-in saved query.",
          jiraIssueRef,
        });
      }
      shared.externalNotificationEvents.emit(
        "event",
        buildExternalNotificationEvent({
          eventId: notification.eventId,
          profileId: notification.profileId,
          workspaceId: workspace?.id || "",
          kind: "jira",
          title: `${notification.issueKey} ${notification.type}`,
          detail: `Jira issue ${notification.type} in an opted-in saved query.`,
          connectionId: notification.connectionId,
          issueId: notification.issueId,
          issueKey: notification.issueKey,
          activity: notification.issueKey,
        }),
      );
    },
  });
  await shared.jiraPolling.start().catch((error: unknown) => {
    jiraLog.warn("jira polling could not be started; it stays off until the next restart", {
      err: error instanceof Error ? error.name : "error",
    });
  });
  async function syncJiraPolling(): Promise<void> {
    try {
      await syncJiraPollingNow();
    } catch (error) {
      jiraLog.warn("jira polling could not be reconciled with the saved queries", {
        err: error instanceof Error ? error.name : "error",
      });
    }
  }
  async function syncJiraPollingNow(): Promise<void> {
    const service = shared.jiraPolling;
    if (!service) return;
    const state = getState();
    const queries = (state.settings.integrations.jira?.queries || []) as Array<{
      id: string;
      connectionId: string;
      profileId: string;
      jql: string;
      notificationsEnabled?: boolean;
      pollSeconds?: number;
    }>;
    const connections = jiraConnections();
    const enabledKeys = new Set<string>();
    for (const query of queries) {
      const connection = connections.find(
        (item) => item.id === query.connectionId && item.profileId === query.profileId && item.enabled,
      );
      const automationWatchesQuery = state.workspaces.some((workspace) => {
        const automation = workspace.automation;
        return (
          workspace.kind === "automation" &&
          (workspace.profileId || "default") === query.profileId &&
          automation?.enabled === true &&
          automation.trigger.type === "event" &&
          automation.trigger.source === "jira" &&
          automation.trigger.jiraQueryId === query.id &&
          (!automation.trigger.connectionId || automation.trigger.connectionId === query.connectionId)
        );
      });
      if (!connection || (query.notificationsEnabled !== true && !automationWatchesQuery)) continue;
      const key = JSON.stringify([query.profileId, query.connectionId, query.id]);
      enabledKeys.add(key);
      await service
        .enable({
          profileId: query.profileId,
          connectionId: query.connectionId,
          queryId: query.id,
          query: query.jql,
          intervalMs:
            clampJiraPollSeconds(
              query.pollSeconds || connection.pollSeconds || state.settings.integrations.jira.defaultPollSeconds,
            ) * 1000,
          enabled: true,
        })
        .catch((error) =>
          jiraLog.warn("jira polling configuration was rejected", {
            queryId: query.id,
            err: error instanceof Error ? error.name : "error",
          }),
        );
    }
    for (const config of await service.listEnabled()) {
      if (!enabledKeys.has(JSON.stringify([config.profileId, config.connectionId, config.queryId])))
        await service.disable(config);
    }
  }
  await syncJiraPolling();
  if (dependencies.enableInternalMcp === true) {
    const giteaAttachmentLocks = new Map<string, Promise<void>>();
    shared.internalMcpBroker = createInternalMcpBroker({
      service: taskService,
      jira: jiraMcpApi,
      github: githubMcpApi,
      gitlab: createGitLabInternalMcpApi({
        manager: gitlab,
        connections: () => (getGitLabSettings().enabled ? getGitLabConnections() : []),
        onWrite: (metadata) => log.info("gitlab mcp write", metadata),
      }),
      gitea: async (grant, command, ensureGrant) => {
        const viewer = agentViewerId(grant.sessionId);
        const assertGrant = () => {
          ensureGrant();
          const workspace = getState().workspaces.find((candidate) => candidate.id === grant.workspaceId);
          if (
            getWindowProfileId(viewer) !== grant.profileId ||
            !workspace?.giteaMcpEnabled ||
            !githubMcpWorkspaceSupported(workspace)
          )
            throw new ClientRequestError("The Gitea agent grant is no longer active.", 403);
        };
        return gitea.runAsAgent(assertGrant, async () => {
          if (!command) {
            return getGiteaConnections()
              .filter((connection) => connection.enabled && connection.profileId === grant.profileId)
              .map(({ id, label, hostUrl, currentUserLogin, repositoryFilters }) => ({
                id,
                label,
                hostUrl,
                currentUserLogin,
                repositoryFilters,
              }));
          }
          if (command.operation === "create-pull" && command.workspaceId !== grant.workspaceId) {
            throw new ClientRequestError("Gitea tools can create pull requests only from their own checkout.", 403);
          }
          if (command.operation === "quickfix") {
            const result = await giteaHandlers.giteaQuickFixCreateWorkspace(
              { ...command, deferActivation: true, holdAgentTabs: true },
              viewer,
            );
            return { workspaceId: result.workspaceId };
          }
          const result = await giteaHandlers.giteaRequest(command, viewer);
          assertGrant();
          if (command.operation === "get-issue-attachment") {
            const asset = result as GiteaAttachmentData;
            const name = asset.fileName
              .replace(/[^A-Za-z0-9._ -]/gu, "_")
              .slice(0, 100)
              .replace(/[. ]+$/u, "");
            const fileName = `gitea-${command.attachmentId}-${randomUUID().slice(0, 8)}-${name || "attachment.bin"}`;
            const root = await attachmentDirectory(
              grant,
              async () => path.join(strideDataDir(), "agent-data"),
              "gitea-attachments",
            );
            const filePath = path.join(root, fileName);
            const limits = normalizeJiraAgentAttachmentLimits(getState().settings.integrations.jira?.agentAttachments);
            assertGrant();
            await writeManagedAttachment({
              root,
              target: filePath,
              bytes: Buffer.from(asset.data, "base64"),
              limits: { maxFiles: limits.maxFiles, maxBytes: limits.maxMegabytes * 1024 * 1024 },
              locks: giteaAttachmentLocks,
              assertGrant,
              limitHint: "Adjust the agent attachment folder limit in Settings → Jira.",
            });
            return { fileName, filePath, mediaType: asset.contentType, sizeBytes: asset.size };
          }
          return result;
        });
      },
      automation: createAutomationMcpApi({
        getState,
        snapshot: () => shared.automationsSnapshot(),
        journal: automationJournal,
        delete: async (grant, workspaceId, assertCurrent) => {
          const workspace = getState().workspaces.find((item) => item.id === workspaceId);
          if (!workspace?.automation) throw new Error("Automation is no longer available");
          const name = workspace.name;
          const summary = describeAgentAutomation(workspace.automation);
          await returnObj.deleteWorkspace(workspaceId, {}, undefined, {
            profileId: grant.profileId,
            parentId: grant.workspaceId,
            assertGrant: assertCurrent,
          });
          await automationAgentChanges.append({
            workspaceId,
            profileId: grant.profileId,
            workspaceName: name,
            action: "deleted",
            summary,
          });
          log.info("automation agent change", { workspaceId, profileId: grant.profileId, action: "deleted" });
          broadcastState();
        },
        create: async (grant, input, assertCurrent) => {
          assertCurrent();
          if (input.gitlabMcpEnabled === true && !grant.gitlabEnabled)
            throw new Error("GitLab tools are not enabled for this session.");
          const actor = automationActorForGrant(grant);
          if (input.checkout?.mode === "worktree") {
            return returnObj.createAutomation({ ...input, parentWorkspaceId: grant.workspaceId }, undefined, {
              actor,
              profileId: grant.profileId,
              parentWorkspaceId: grant.workspaceId,
              assertGrant: assertCurrent,
            });
          }
          if (!shared.automationCreateKeysAvailable) throw new Error("Automation creation history is unavailable");
          const parent = getState().workspaces.find((item) => item.id === grant.workspaceId);
          assertAutomationParent(parent);
          const parentCwd = parent.cwd;
          const hash = createHash("sha256")
            .update(JSON.stringify({ input, canSkipPermissions: actor.canSkipPermissions === true }))
            .digest("hex");
          const workspaceId = await automationCreateKeys.create(
            grant.profileId,
            grant.workspaceId,
            input.idempotencyKey,
            hash,
            async (reservedId) => {
              await automationDefinitionsFor(undefined, grant.profileId, grant.workspaceId, assertCurrent).create(
                grant.workspaceId,
                input.name,
                input.definition,
                actor,
                input.isolated === true,
                {
                  jiraMcpEnabled: input.jiraMcpEnabled,
                  githubMcpEnabled: input.githubMcpEnabled,
                  gitlabMcpEnabled: input.gitlabMcpEnabled,
                  sshMcpEnabled: input.sshMcpEnabled,
                },
                { workspaceId: reservedId, cwd: parentCwd, parentCwd, profileId: grant.profileId },
              );
              const workspace = getState().workspaces.find((item) => item.id === reservedId);
              if (!workspace?.automation) throw new Error("Automation is no longer available");
              await automationAgentChanges.append({
                workspaceId: reservedId,
                profileId: grant.profileId,
                workspaceName: workspace.name,
                action: "created",
                summary: describeAgentAutomation(workspace.automation),
              });
              log.info("automation agent change", {
                workspaceId: reservedId,
                profileId: grant.profileId,
                action: "created",
              });
              broadcastState();
            },
          );
          assertCurrent();
          return { workspaceId };
        },
        runNow: async (input, assertCurrent) => ({
          runId: await shared.automationRunner!.fire(
            input.workspaceId,
            { type: "manual" },
            undefined,
            input.idempotencyKey,
            assertCurrent,
          ),
        }),
        stopRun: async (input, assertCurrent) => {
          await shared.automationRunner!.stop(input.workspaceId, input.runId, assertCurrent);
        },
        update: async (grant, input, assertCurrent) => {
          if (input.gitlabMcpEnabled === true && !grant.gitlabEnabled)
            throw new Error("GitLab tools are not enabled for this session.");
          await automationDefinitionsFor(undefined, grant.profileId, grant.workspaceId, assertCurrent).update(
            input.workspaceId,
            input.expectedUpdatedAt,
            input.definition,
            automationActorForGrant(grant),
            {
              name: input.name,
              isolated: input.isolated,
              jiraMcpEnabled: input.jiraMcpEnabled,
              githubMcpEnabled: input.githubMcpEnabled,
              gitlabMcpEnabled: input.gitlabMcpEnabled,
              sshMcpEnabled: input.sshMcpEnabled,
            },
          );
          const workspace = getState().workspaces.find((item) => item.id === input.workspaceId);
          if (!workspace?.automation) throw new Error("Automation is no longer available");
          await automationAgentChanges.append({
            workspaceId: workspace.id,
            profileId: grant.profileId,
            workspaceName: workspace.name,
            action: "updated",
            summary: describeAgentAutomation(workspace.automation),
          });
          log.info("automation agent change", {
            workspaceId: workspace.id,
            profileId: grant.profileId,
            action: "updated",
          });
          broadcastState();
        },
        setEnabled: async (grant, input, assertCurrent) => {
          const before = getState().workspaces.find((item) => item.id === input.workspaceId)?.automation?.enabled;
          await automationDefinitionsFor(undefined, grant.profileId, grant.workspaceId, assertCurrent).setEnabled(
            input.workspaceId,
            input.enabled,
            input.expectedUpdatedAt,
          );
          if (before === input.enabled) return;
          const workspace = getState().workspaces.find((item) => item.id === input.workspaceId);
          if (!workspace?.automation) throw new Error("Automation is no longer available");
          const action = input.enabled ? "enabled" : "disabled";
          await automationAgentChanges.append({
            workspaceId: workspace.id,
            profileId: grant.profileId,
            workspaceName: workspace.name,
            action,
            summary: describeAgentAutomation(workspace.automation),
          });
          log.info("automation agent change", { workspaceId: workspace.id, profileId: grant.profileId, action });
          broadcastState();
        },
      }),
      onError: (message, details) => log.warn(message, details),
      isGrantLive: (grant) => {
        const state = getState();
        const workspace = state.workspaces.find((item) => item.id === grant.workspaceId);
        const panel = workspace?.panels.find((item) => item.id === grant.panelId);
        const session = sessions.sessions.get(grant.sessionId);
        return Boolean(
          workspace &&
          String(workspace.profileId || "default") === grant.profileId &&
          state.profiles.some((profile) => profile.id === grant.profileId) &&
          ((grant.giteaEnabled === true &&
            workspace.giteaMcpEnabled === true &&
            githubMcpWorkspaceSupported(workspace)) ||
            (grant.tasksEnabled === true &&
              workspace.internalMcpEnabled === true &&
              internalMcpWorkspaceSupported(workspace)) ||
            (grant.jiraEnabled === true && workspace.jiraMcpEnabled === true && jiraMcpWorkspaceSupported(workspace)) ||
            (grant.githubEnabled === true &&
              workspace.githubMcpEnabled === true &&
              githubMcpWorkspaceSupported(workspace)) ||
            (grant.gitlabEnabled === true &&
              workspace.gitlabMcpEnabled === true &&
              jiraMcpWorkspaceSupported(workspace))) &&
          grant.tasksEnabled === (workspace.internalMcpEnabled === true) &&
          grant.jiraEnabled === (workspace.jiraMcpEnabled === true) &&
          (grant.githubEnabled === true) === (workspace.githubMcpEnabled === true) &&
          (grant.gitlabEnabled === true) === (workspace.gitlabMcpEnabled === true) &&
          (grant.giteaEnabled === true) === (workspace.giteaMcpEnabled === true) &&
          panel &&
          !panel.launch &&
          panel.command === grant.command &&
          getInternalMcpEligibility(panel.command).supported &&
          session?.status === "running" &&
          session.workspaceId === grant.workspaceId &&
          session.panelId === grant.panelId &&
          session.kind !== "ssh",
        );
      },
    });
    await shared.internalMcpBroker.start();
  }
  const agentHandoffs = createAgentHandoffs({
    getState: () => getState(),
    isRunning: (sessionId) => sessions.sessions.get(sessionId)?.status === "running",
    viewerProfileId: (windowId) => (windowId ? getWindowProfileId(windowId) : undefined),
    livePrompts: agentLivePrompts,
    facts: (sessionId) => agentPromptFacts(sessionId),
    operations,
    installedProviders: async () => {
      const providers: AgentCliProvider[] = ["claude", "codex", "copilot", "opencode", "gemini"];
      const found = await Promise.all(providers.map((provider) => selectInstalledAgentTemplate(getState(), provider)));
      return providers.filter((_, index) => found[index]);
    },
    strategy: (id) => {
      const provider = getProvider(id);
      return {
        style: provider.promptInjectionStyle,
        typingGapMs: provider.promptTypingGapMs,
        submitDelayMs: provider.promptSubmitDelayMs,
      };
    },
    reportsTurns: (id) => getProvider(id).reportsTurns,
    describe: async (tab) => {
      const topic = sessionSignals.get(tab.sessionId)?.agentTopic?.text;
      const conversation = shared.liveConversations.get(tab.sessionId);
      // The plain command would look for the conversation under the default account.
      const resumable =
        !tab.ownAccount && (tab.provider === "claude" || tab.provider === "codex" || tab.provider === "gemini");
      return {
        ...(topic ? { topic } : {}),
        ...(resumable && isAgentSessionId(conversation)
          ? { resumeCommand: agentResumeCommand({ provider: tab.provider as never, sessionId: conversation }) }
          : {}),
        terminal: await renderAutomationTerminalOutput(
          terminalReplay.snapshot(tab.sessionId).data,
          sessions.sessions.get(tab.sessionId),
        ),
      };
    },
    git: (cwd) => handoffGit(cwd),
    startNewTab: startHandoffAgent,
    paste: (sessionId, text) =>
      sessions.writeToSession(
        sessionId,
        terminalReplay.isBracketedPasteEnabled(sessionId) ? `\x1b[200~${text}\x1b[201~` : text,
      ),
    log,
  });
  await operations.load(async (record) => {
    const recoveredReviewAction = recoverReviewPrActionResult(record);
    if (recoveredReviewAction) return recoveredReviewAction;
    if (record.kind === OPERATION_KIND_AGENT_HANDOFF)
      return {
        status: "interrupted" as const,
        ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
        error: {
          code: "interrupted",
          classification: "interrupted" as const,
          message: `The runtime stopped during the handoff. Any files written so far are in ${HANDOFF_DIR} of the tab's folder; the next agent may not have been started.`,
        },
      };
    if (record.kind === OPERATION_KIND_GITHUB_MCP_DEVELOPMENT)
      return {
        status: "interrupted" as const,
        ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
        error: {
          code: "interrupted",
          classification: "interrupted" as const,
          message: record.workspaceId
            ? "The runtime stopped after the workspace was saved. Open it to check the agent or continue development; the agent was not restarted."
            : "The runtime stopped during the GitHub checkout. Run github_start_development again with the same settings to recover it.",
        },
      };
    return record.kind.startsWith("git.") ||
      record.kind.startsWith("github-actions-") ||
      record.kind === "github-pr-create" ||
      record.kind === OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS ||
      isGitHubDevelopmentOperation(record.kind) ||
      ["review-pr-action", "review-pr-action-proposal", "review-pr-inspect"].includes(record.kind)
      ? Promise.resolve({
          status: "interrupted" as const,
          ...(record.kind.startsWith("git.")
            ? { workspaceId: String(record.intent.workspaceId || "") || undefined }
            : isGitHubDevelopmentOperation(record.kind) && record.workspaceId
              ? { workspaceId: record.workspaceId }
              : {}),
          error: {
            code: "interrupted",
            ...(record.kind.startsWith("git.") ? { classification: "interrupted" as const } : {}),
            message: record.kind.startsWith("git.")
              ? "The runtime stopped during this Git operation. Check the repository state before retrying."
              : record.kind === "review-pr-action"
                ? "The runtime stopped while this provider action may have been applied. Inspect the pull request before retrying; it was not replayed."
                : record.kind.startsWith("github-actions-")
                  ? "The runtime stopped before confirming the GitHub Actions command. Check the run on GitHub."
                  : record.kind === "github-pr-create"
                    ? "The runtime stopped during pull request creation. Check the pull request on GitHub before retrying."
                    : record.kind === OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS
                      ? "The runtime stopped while attachments were being uploaded. Some may already be on the issue: check it on GitHub before retrying."
                      : isGitHubDevelopmentOperation(record.kind)
                        ? record.workspaceId
                          ? "The workspace was saved before the runtime stopped. Open it to check the agent or continue development."
                          : "The runtime stopped during the GitHub checkout. Repeat Start development with the same settings to recover it."
                        : "The runtime stopped before the pull request inspection finished. Request a fresh inspection.",
          },
        })
      : record.kind === OPERATION_KIND_REVIEW_AGENT_PREPARE
        ? Promise.resolve({
            status: "interrupted" as const,
            error: {
              code: "interrupted",
              classification: "interrupted",
              message: "The runtime stopped before the temporary review setup finished. Start setup again.",
            },
          })
        : record.kind === OPERATION_KIND_REVIEW_START
          ? Promise.resolve({
              status: "interrupted" as const,
              workspaceId: String(record.artifacts.workspaceId || "") || undefined,
              error: {
                code: "interrupted",
                classification: "interrupted",
                message:
                  "The runtime stopped before it could confirm that the review agent started. Retry to start a new review.",
              },
            })
          : record.kind === OPERATION_KIND_PIPELINE_AGENT
            ? Promise.resolve({
                status: "interrupted" as const,
                workspaceId: String(record.artifacts.workspaceId || "") || undefined,
                error: {
                  code: "interrupted",
                  classification: "interrupted",
                  message:
                    "The runtime stopped before the pipeline agent started. Any workspace it created is kept; start the agent again or open that workspace.",
                },
              })
            : record.kind === OPERATION_KIND_AUTOMATION_PROVISION
              ? Promise.resolve(
                  (() => {
                    const workspaceId = String(record.intent.workspaceId || "");
                    const repository = String(record.intent.repository || "");
                    const branch = String(record.intent.branch || "");
                    const worktree =
                      typeof record.artifacts.worktree === "string"
                        ? record.artifacts.worktree
                        : repository && branch
                          ? worktreeTreePath(repository, branch)
                          : "";
                    const workspace = getState().workspaces.find(
                      (item) =>
                        item.id === workspaceId &&
                        item.kind === "automation" &&
                        (item.profileId || "default") === record.profileId &&
                        item.automation?.parentWorkspaceId === record.originWorkspaceId &&
                        worktree &&
                        existsSync(worktree) &&
                        path.resolve(item.cwd) === path.resolve(worktree),
                    );
                    if (workspace)
                      return {
                        status: "succeeded" as const,
                        workspaceId,
                        result: { workspaceId, name: workspace.name, reconciled: true },
                      };
                    return {
                      status: "interrupted" as const,
                      error: {
                        code: "interrupted",
                        classification: "interrupted" as const,
                        message: `The runtime stopped before the automation workspace was created.${worktree && existsSync(worktree) ? ` A worktree may remain at ${worktree}.` : ""} Inspect the checkout before starting a new operation.`,
                      },
                    };
                  })(),
                )
              : taskService.reconcile(record);
  });
  shared.replayRecentReviewStartOutcomes = () => {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const profile of getState().profiles) {
      for (const record of operations.list(profile.id)) {
        if (record.kind !== OPERATION_KIND_REVIEW_START || !record.finishedAt || Date.parse(record.finishedAt) < cutoff)
          continue;
        const result = record.result || {};
        const started = record.status === "succeeded" && result.launched === true;
        const provider = isReviewProviderId(record.intent.provider) ? record.intent.provider : undefined;
        const prKey = String(record.intent.prKey || "");
        shared.externalNotificationEvents.emit(
          "event",
          buildExternalNotificationEvent({
            eventId: `review-start:${record.operationId}`,
            profileId: record.profileId,
            workspaceId: record.workspaceId || String(record.artifacts.workspaceId || "review"),
            kind: "review",
            title: started ? "Basic review started" : "Basic review could not start",
            detail: started
              ? `${String(result.agentName || "Review agent")} started for ${prKey}.`
              : record.error?.message || "The runtime stopped before the review agent started.",
            ...(provider ? { provider } : {}),
            ...(prKey ? { prKey } : {}),
            operationId: record.operationId,
            reviewStatus: started ? "started" : "failed",
            ...(result.agentName ? { agentName: String(result.agentName) } : {}),
          }),
        );
      }
    }
  };
  if (mobileManager.isRunning()) shared.replayRecentReviewStartOutcomes();

  /**
   * Finishes a development workspace the internal MCP started: applies the narrowed tool flags (only to a workspace it created), then starts the
   * agent if one was asked for. An unattended caller (an automation run) gets the CLI's one-shot mode: nobody is
   * there to answer its folder-trust dialog, and strIDEterm never answers it (see CLAUDE.md, Agent consent).
   */
  async function finishGitHubMcpDevelopment(
    input: GitHubDevelopmentFinish,
  ): Promise<{ path: string; agentRunId?: string }> {
    let cwd = "";
    await store.mutate((draft: AppState) => {
      const workspace = draft.workspaces.find(
        (item) => item.id === input.workspaceId && (item.profileId || "default") === input.profileId,
      );
      if (!workspace) throw new Error("The development workspace is unavailable.");
      // The caller may have been isolated only after the workspace was saved.
      if (input.isolation) (input.resumed ? assertWithinCaller : isolateForCaller)(workspace, input.isolation);
      // A workspace this operation created starts from what the caller holds. One that already existed is the user's:
      // its flags may only be narrowed here (stored && requested), never switched on.
      workspace.githubMcpEnabled =
        githubMcpWorkspaceSupported(workspace) &&
        input.githubMcpEnabled &&
        (!input.resumed || workspace.githubMcpEnabled === true);
      workspace.jiraMcpEnabled =
        jiraMcpWorkspaceSupported(workspace) &&
        input.jiraMcpEnabled &&
        (!input.resumed || workspace.jiraMcpEnabled === true);
      cwd = workspace.cwd;
    });
    if (!input.agent || !input.prompt) return { path: cwd };
    const selected = await selectInstalledAgentTemplate(getState(), input.agent);
    if (!selected) {
      throw new Error(`The ${input.agent} tab template or executable is unavailable. The workspace is ready.`);
    }
    const panelId = `panel-${randomUUID()}`;
    const sessionId = createSessionId(input.workspaceId, panelId);
    await store.mutate((draft: AppState) => {
      const workspace = draft.workspaces.find(
        (item) => item.id === input.workspaceId && (item.profileId || "default") === input.profileId,
      );
      if (!workspace) throw new Error("The development workspace changed before its agent could start.");
      workspace.panels.push({
        id: panelId,
        title: selected.template.title,
        command: selected.template.command,
        startup: "manual",
        cwd: workspace.cwd,
      });
      workspace.activePanelId = panelId;
      workspace.activeViewId = sessionId;
    });
    const pending = {
      prompt: input.prompt,
      agentName: selected.parsed.provider,
      executable: selected.parsed.executable,
      ...(input.unattended ? { unattended: true } : {}),
    };
    shared.pendingAgentInitialPrompt.set(sessionId, pending);
    try {
      sessions.syncWithState(getState());
      syncSessionSignalsWithState();
      broadcastState();
      const session = await sessions.restartSession(getState, sessionId);
      if (!session || (!input.unattended && session.status !== "running")) {
        throw new Error(`The ${input.agent} session did not start. The workspace is ready.`);
      }
    } finally {
      if (shared.pendingAgentInitialPrompt.get(sessionId) === pending)
        shared.pendingAgentInitialPrompt.delete(sessionId);
    }
    return { path: cwd, agentRunId: sessionId };
  }

  function trackShellMarks(sessionId: string, data: string): void {
    const text = (shellMarkTails.get(sessionId) || "") + data;
    const started = text.lastIndexOf("\x1b]133;C");
    const finished = text.lastIndexOf("\x1b]133;D");
    if (started !== finished) agentLivePrompts.onShellMark(sessionId, finished > started);
    // One character short of a mark, so that none is seen twice.
    shellMarkTails.set(sessionId, text.slice(-6));
  }

  function agentPromptFacts(sessionId: string): LivePromptFacts | null {
    const session = sessions.sessions.get(sessionId);
    const descriptor = parseSessionId(sessionId);
    if (!session || !descriptor) return null;
    const { workspaceId, panelId } = descriptor;
    const signal = sessionSignals.get(sessionId);
    const alert = projectAlerts.get(workspaceId)?.alerts?.find((item) => item.panelId === panelId);
    const pty = "processHandle" in session ? session.processHandle : null;
    return {
      process: pty || session,
      running: session.status === "running",
      hookCapable: signal?.completionHookCapable === true,
      conversation: shared.liveConversations.has(sessionId),
      turnActive: signal?.turnActive === true,
      activeSubagents: Number(signal?.activeSubagents || 0),
      dialogShown: Boolean(signal?.permissionPrompt || signal?.elicitation || alert?.kind === "question"),
      dialogOpen: Boolean(
        signal?.permissionPrompt ||
        signal?.elicitation ||
        signal?.pendingPermissions?.length ||
        alert?.kind === "question" ||
        (alert?.kind === "waiting" && alert.urgency === "urgent"),
      ),
      shellHosted: Boolean("commandTypedIntoShell" in session && session.commandTypedIntoShell),
      shellForeground: shellInForeground(pty),
      otherWriter: Boolean(findCompanionPrimaryHost(getState().workspaces, undefined, workspaceId, panelId)),
    };
  }

  /** The new agent of a handoff: a tab next to the source, in the same folder, with a fixed first prompt. */
  async function startHandoffAgent(source: HandoffTab, provider: AgentCliProvider, prompt: string): Promise<string> {
    const selected = await selectInstalledAgentTemplate(getState(), provider);
    if (!selected) throw new ClientRequestError(`The ${provider} tab template or executable is unavailable.`);
    const panelId = `panel-${randomUUID()}`;
    const sessionId = createSessionId(source.workspaceId, panelId);
    await store.mutate((draft: AppState) => {
      const workspace = draft.workspaces.find(
        (item) => item.id === source.workspaceId && (item.profileId || "default") === source.profileId,
      );
      if (!workspace) throw new ClientRequestError("The workspace is gone.");
      workspace.panels.push({
        id: panelId,
        title: selected.template.title,
        command: selected.template.command,
        startup: "manual",
        cwd: source.root,
      });
      workspace.activePanelId = panelId;
      workspace.activeViewId = sessionId;
    });
    const pending = { prompt, agentName: selected.parsed.provider, executable: selected.parsed.executable };
    shared.pendingAgentInitialPrompt.set(sessionId, pending);
    try {
      sessions.syncWithState(getState());
      syncSessionSignalsWithState();
      broadcastState();
      const session = await sessions.restartSession(getState, sessionId);
      if (session?.status !== "running") throw new ClientRequestError(`The ${provider} session did not start.`);
    } finally {
      if (shared.pendingAgentInitialPrompt.get(sessionId) === pending)
        shared.pendingAgentInitialPrompt.delete(sessionId);
    }
    return sessionId;
  }

  const returnObj = {
    ...providerHandlers,
    ...giteaHandlers,
    ...providerManagers.api,
    ...worktrees.api,
    ...gitHandlers,
    ...gitRefresh.api,
    ...sshHandlers,
    ...sshFileApi,
    sshFileService,
    ...dockerHandlers,
    ...gridHandlers,
    ...taskHandlers,
    ...automations.api,
    ...typedHookProviderHandlers,
    ...ssh.api,
    ...developmentStart.api,
    ...reviewStart.api,
    ...nativeWorkspaces.api,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    on(channel: any, handler: any) {
      shared.events.on(channel, handler);
      return () => shared.events.off(channel, handler);
    },
    getPayload,
    ...payload.api,
    ...usage.api,
    ...sidebarNotes.api,
    ...terminalIo.api,
    ...terminalEvents.api,
    ...remoteAccess.api,

    ...mobileRelay.api,

    ...account.api,

    ...telegram.api,

    ...windows.api,

    ...notifyServer.api,
    ...workspaceRemoval.api,

    ...workspaceSave.api,

    ...prCleanup.api,

    ...reviewGit.api,

    startAgentHandoff(input: StartAgentHandoffInput, windowId?: string) {
      return agentHandoffs.start(input, windowId);
    },
    getAgentHandoffOptions(input: AgentHandoffOptionsInput, windowId?: string) {
      return agentHandoffs.options(input, windowId);
    },

    ...settingsApi.api,

    ...sessionModule.api,
    ...permissions.api,
    ...agentHooks.api,
    ...attentionActions.api,
    ...profileApi.api,
    getPlugins() {
      return shared.pluginManager.getPlugins();
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getPluginWorkspaceTemplate(pluginId: any) {
      return shared.pluginManager.getWorkspaceTemplate(pluginId);
    },
    async stop() {
      log.info("runtime shutting down");
      // winston buffers file writes, so a quit that hangs leaves no trace of how far it got; each awaited phase logs its own end.
      const stopStartedAt = Date.now();
      const timedStep = async (name: string, run: () => unknown): Promise<void> => {
        const stepStartedAt = Date.now();
        try {
          await run();
        } finally {
          log.info("runtime stop step", { step: name, ms: Date.now() - stepStartedAt });
        }
      };
      peerWindows.stopActivityTimers();
      runtimePeers.dispose();
      automations.stopSystemResume();
      shared.automationScheduler.stop();
      githubIssuePoller.stop();
      gitlabIssuePoller.stop();
      giteaIssuePoller.stop();
      shared.automationRunner?.dispose();
      reviewTrust.dispose();
      ++shared.mobileReconfigureGeneration;
      cancelOnlineBootstrap();
      shared.signInOwnerWindowId = null;
      // Stop the notify server first so no new callbacks arrive
      // while we clear session signals below.
      await timedStep("notify server", stopAgentNotifyServer);
      shared.jiraPolling?.dispose();
      shared.jiraPolling = null;
      providerHandlers.stopJiraWorkspaceViewSync();
      jiraCache.close();
      githubIssueCache.close();
      await timedStep("ssh/internal/review brokers", async () => {
        await shared.sshMcpBroker?.close();
        await shared.internalMcpBroker?.close();
        await shared.reviewGitBroker?.close();
      });
      shared.sshMcpCommandService?.close();
      sshFile.close();
      for (const signal of sessionSignals.values()) {
        cancelPromptTimer(signal);
        signal.programStatusStream?.dispose();
      }
      sessionSignals.clear();
      disposeDeferredSpawns();
      terminalEvents.clearTracking();
      dockerLogManager.closeAll();
      dockerShellManager.closeAll();
      stopGitPolls();
      workspaceRemoval.stopRetries();
      stopGitTimers();
      notifyServer.stopLease();
      azure.stopPolling();
      github.stopPolling();
      gitlab.stopPolling();
      gitea.stopPolling();
      telegramManager.stop();
      await timedStep("mobile manager", () => mobileManager.stop());
      // The account's own timers: a poll waiting on a sign-in link, and the retention timer that
      // would otherwise fire into a manager whose process is going away. Neither can hold the process
      // open (both are unref'd), but a shutdown that leaves an attempt "in progress" is a shutdown
      // that resumes into a stale one — plan §9: "Restart, shutdown a změna konfigurace uklidí pending
      // flow, časovače i owner retenci."
      accountManager.dispose();
      shared.startInstallationTokenRefresh = null;
      account.stopTokenRefresh();
      mobileSystemChannel.stop();
      // The relay's own listener and outbound socket are not the mobile manager's to close, and a
      // process that exits with either still open leaves a bound loopback port behind.
      await timedStep("relay", () => shared.mobileRelayManager?.stop().catch(() => undefined));
      await timedStep("tunnel", () => tunnel.stop({ preserveAvailability: true, quiet: true }));
      await timedStep("plugins", () => shared.pluginManager.stopAll());
      await timedStep("ssh tests", stopAllSshTests);
      taskRunner.dispose();
      // Windows: node-pty ends each ConPTY's worker thread ~1 s after kill(); quitting before that hangs Node's teardown.
      await timedStep("sessions", () => sessions.stopAll());
      await timedStep("sandbox", () => runtimeSandbox.shutdown());
      await timedStep("review bridge store", async () => reviewBridgeStore.close?.());
      await timedStep("git cache store", () => gitCacheStore.close());
      auditLogStore.close?.();
      githubAuditLogStore.close?.();
      gitlabAuditLogStore.close?.();
      giteaAuditLogStore.close();
      gitAuditLogStore.close?.();
      telegramAuditLogStore.close?.();
      approvalAuditLogStore.close?.();
      mobileAuditLogStore.close?.();
      mobileAuditFileLogger.close();
      mobileIdempotencyStore.close?.();
      stopHistoryTimers();
      agentHandoffs.dispose();
      stopLimitTimers();
      await conversationHistory.flush();
      usageHistory.close();
      // State is already persisted on each mutate/replace operation.
      // Avoid rewriting the file on shutdown, which can overwrite newer
      // on-disk state if another instance touched it more recently.
      // DO wait for any in-flight persist though — exiting between its
      // tmp-write and rename leaves a full-content orphan .tmp file and a
      // stale state file (observed on quit in production). Time-capped so
      // a stuck persist queue can't hold the quit hostage. The remembered
      // login email goes to credentials.json the same tmp + rename way, so
      // its pending write is waited for under the same cap.
      let flushed = false;
      await timedStep("store flush", () =>
        Promise.race([
          Promise.all([store.flush(), accountManager.flushRememberedOwnerEmail()]).then(() => {
            flushed = true;
          }),
          new Promise<void>((resolve) => setTimeout(resolve, 5000)),
        ]),
      );
      if (!flushed) {
        log.warn("state / credential flush did not settle within 5s on shutdown — persist queue stuck?");
      }
      log.info("runtime stopped", { ms: Date.now() - stopStartedAt });
      return undefined;
    },
    // Agent isolation and registry connections. Reached only through desktop IPC: the remote server
    // registers no counterpart, so a browser or phone can neither arm isolation nor widen what it reaches.
    sandboxGetStatus: (request: { force?: boolean; distro?: string } = {}) => runtimeSandbox.getStatus(request),
    sandboxInstallPrerequisites: (request: { distro?: string } = {}) => runtimeSandbox.installPrerequisites(request),
    sandboxListPending: () => {
      const automationIds = new Set(
        getState()
          .workspaces.filter((workspace) => workspace.kind === "automation")
          .map((workspace) => workspace.id),
      );
      for (const workspace of getState().workspaces)
        if (
          workspace.kind === "task" &&
          workspace.task?.parentWorkspaceId &&
          automationIds.has(workspace.task.parentWorkspaceId)
        )
          automationIds.add(workspace.id);
      const requests = [...runtimeSandbox.listPending(), ...runtimeSandbox.listAutomationRequests(automationIds)];
      return [...new Map(requests.map((request) => [request.id, request])).values()];
    },
    sandboxDecide: (request: { requestId: string; allow: boolean; remember?: boolean }) =>
      runtimeSandbox.decide(request),
    sandboxListDestinations: (request: { workspaceId: string }) => runtimeSandbox.listDestinations(request),
    sandboxSetDestinationRule: (request: Parameters<typeof runtimeSandbox.setDestinationRule>[0]) =>
      runtimeSandbox.setDestinationRule(request),
    registrySave: (input: Parameters<typeof runtimeSandbox.saveRegistry>[0], windowId?: string) =>
      runtimeSandbox.saveRegistry(input, windowId),
    registryDelete: (connectionId: string, windowId?: string) => runtimeSandbox.deleteRegistry(connectionId, windowId),
    registryTest: (request: { connectionId: string; probePath?: string }, windowId?: string) =>
      runtimeSandbox.testRegistry(request, windowId),
    credentialsList: () => runtimeCredentials.list(),
    credentialsRemove: (ref: string) => runtimeCredentials.remove(ref),
    credentialsRemoveOrphans: () => runtimeCredentials.removeOrphans(),
    // Attaching profiles between desktops (host side). Desktop IPC only; the remote server gets `peerHost` for its
    // own listener and registers no route for any of the rest.
    peerHost: runtimePeers.peerHost,
    ...peerWindows.api,

    async checkForUpdates() {
      const result = await versionChecker.checkForUpdates(true);
      broadcastState();
      return result;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async checkCommand(command: any) {
      try {
        const cmd = process.platform === "win32" ? "where" : "which";
        await execFileText(cmd, [command], { timeout: 5000 });
        return true;
      } catch (err) {
        log.debug("checkCommand: not found", {
          command,
          err: errorMessage(err),
        });
        return false;
      }
    },

    // Task runner API (recheckClaude, checkProviders, checkIsGitRepo,
    // probeDirectory, createTaskWorkspace, start/stop/pause/resume/reset-task,
    // updateTaskDescription, rejectTaskVerdict, resendTaskInstruction,
    // getTaskStatus, resolveTaskRecovery) provided by taskHandlers (spread above)
  };

  // Telegram "Reconnect tunnel" (🔁 button / `/tunnel reconnect`). Re-uses the
  // exact createCloudflareTunnel flow the desktop UI calls (bind-check, origin
  // probe, error surfacing), but is additionally gated on autoTunnel so a chat
  // can only re-establish a tunnel the user already had running — never turn
  // on brand-new public exposure. The manager checks `canReconnect` from the
  // tunnel-info getter before offering the button; this re-check covers stale
  // buttons and the typed-command path.
  telegramManager.setTunnelReconnectHandler(async () => {
    const remoteConfig = getState().settings.remoteAccess;
    if (!canReconnectTunnel(remoteConfig)) {
      throw new Error("Tunnel reconnect is only available after a Cloudflare tunnel was started from the desktop.");
    }
    await returnObj.createCloudflareTunnel();
  });

  shared._rt = returnObj;
  for (const workspace of getState().workspaces.filter((item) => item.kind === "automation")) {
    await shared.automationRunner!.recover(workspace.id).catch((error) => reportAutomationError(workspace.id, error));
    void drainAutomationEvents(workspace.id).catch((error) => reportAutomationError(workspace.id, error));
  }
  await shared.automationScheduler.refresh(true).catch((error) => reportAutomationError("scheduler", error));
  githubIssuePoller.start();
  gitlabIssuePoller.start();
  giteaIssuePoller.start();
  return returnObj;
}
