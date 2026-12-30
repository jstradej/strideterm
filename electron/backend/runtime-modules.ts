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
import { createRuntimeReviewStart } from "./runtime-review-start.js";
import { createRuntimeDevelopmentStart } from "./runtime-development-start.js";
import { createRuntimeNativeWorkspaces } from "./runtime-native-workspaces.js";
import { createRuntimeWorkspaceSave } from "./runtime-workspace-save.js";
import { createRuntimeSettings } from "./runtime-settings.js";
import { createRuntimeProfiles } from "./runtime-profiles.js";
import { createRuntimeRemoteAccess } from "./runtime-remote-access.js";
import { createRuntimePeerWindows } from "./runtime-peer-windows.js";
import type { createConversationHistory } from "./agent-conversations.js";
import type { createAgentHandoffs } from "./agent-handoff.js";
import type { createRuntimeAttentionManager } from "./runtime-attention.js";
import type { createRuntimeAccount } from "./runtime-account.js";
import type { createRuntimePeers } from "./runtime-peers.js";
import type { createRuntimeAutomations } from "./runtime-automations.js";
import type { createRuntimeJiraPolling } from "./runtime-jira-polling.js";
import type { createOperationRegistry } from "./operation-registry.js";
import type { createTaskHandlers } from "./runtime-task-handlers.js";
import type { createProviderHandlers } from "./runtime-provider-handlers.js";
import type { createGiteaHandlers } from "./runtime-gitea-handlers.js";
import type { createRuntimeMobileRelay } from "./runtime-mobile-relay.js";
import type { createRuntimeMobileIdentity } from "./runtime-mobile-identity.js";
import type { createJiraCache } from "./jira/jira-cache.js";
import type { createRuntimeMobileManager } from "./runtime-mobile-manager.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import type { createRuntimeSessions } from "./runtime-sessions.js";
import type { createRuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimeTerminalIo } from "./runtime-terminal-io.js";
import type { createRuntimeProviderManagers } from "./runtime-provider-managers.js";
import type { createApprovalAuditLogStore } from "./approval-audit-log-store.js";
import type { createAttentionContext } from "./runtime-utils.js";
import type { createAgentLivePrompts } from "./agent-live-prompt.js";
import type { createRuntimeNotifyServer } from "./runtime-notify-server.js";
import type { createRuntimeSsh } from "./runtime-ssh.js";
import type { createRuntimeTelegram } from "./runtime-telegram.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";
import type { AutomationJournal } from "./automations/automation-journal.js";
import type { AppState } from "../shared/types/state.js";
import type { RuntimeDependencies } from "./runtime-context.js";
import type { TelegramManager } from "./telegram-manager.js";
import type { DockerLogManager } from "./docker-log-streamer.js";
import type { DockerShellManager } from "./docker-shell-streamer.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after the modules; each is read where the moved code reads it. */
export interface RuntimeModulesLate {
  readonly agentHandoffs: ReturnType<typeof createAgentHandoffs>;
  readonly sessionSignals: ReturnType<typeof createRuntimeAttentionManager>["sessionSignals"];
  readonly account: ReturnType<typeof createRuntimeAccount>;
  readonly ensureVisibleSession: ReturnType<typeof createRuntimeAttentionManager>["ensureVisibleSession"];
  readonly accountManager: ReturnType<typeof createRuntimeAccount>["accountManager"];
  readonly dropViewerVisibility: ReturnType<typeof createRuntimeAttentionManager>["dropViewerVisibility"];
  readonly updateVisibleSessions: ReturnType<typeof createRuntimeAttentionManager>["updateVisibleSessions"];
  readonly refreshAzure: () => Promise<unknown>;
  readonly scheduleAzurePolling: () => void;
  readonly runtimePeers: ReturnType<typeof createRuntimePeers>;
  readonly displayTabTitle: ReturnType<typeof createRuntimeAttentionManager>["displayTabTitle"];
  readonly raiseAlertBase: ReturnType<typeof createRuntimeAttentionManager>["raiseAlert"];
  readonly projectAlerts: ReturnType<typeof createRuntimeAttentionManager>["projectAlerts"];
  readonly clearProjectAlerts: ReturnType<typeof createRuntimeAttentionManager>["clearProjectAlerts"];
  readonly resetSessionSignal: ReturnType<typeof createRuntimeAttentionManager>["resetSessionSignal"];
  readonly cancelPromptTimer: ReturnType<typeof createRuntimeAttentionManager>["cancelPromptTimer"];
  readonly getSessionSignal: ReturnType<typeof createRuntimeAttentionManager>["getSessionSignal"];
  readonly taskRunner: AgentTaskRunner;
  readonly addProjectAlert: ReturnType<typeof createRuntimeAttentionManager>["addProjectAlert"];
  readonly isSessionCurrentlyVisible: ReturnType<typeof createRuntimeAttentionManager>["isSessionCurrentlyVisible"];
  readonly isSessionVisible: ReturnType<typeof createRuntimeAttentionManager>["isSessionVisible"];
  readonly clearAlertSession: ReturnType<typeof createRuntimeAttentionManager>["clearAlertSession"];
  readonly shouldTrackProjectAlert: ReturnType<typeof createRuntimeAttentionManager>["shouldTrackProjectAlert"];
  readonly reportAutomationError: ReturnType<typeof createRuntimeAutomations>["reportAutomationError"];
  readonly raiseWaitingAlert: ReturnType<typeof createRuntimeAttentionManager>["raiseWaitingAlert"];
  readonly stopAutomationRuns: ReturnType<typeof createRuntimeAutomations>["stopAutomationRuns"];
  readonly jiraPollingModule: ReturnType<typeof createRuntimeJiraPolling>;
  readonly operations: ReturnType<typeof createOperationRegistry>;
  readonly automationJournal: AutomationJournal;
  readonly returnObj: Pick<ReturnType<typeof createTaskHandlers>, "createTaskWorkspace" | "startTask"> & {
    saveWorkspace: Parameters<typeof createRuntimeNativeWorkspaces>[0]["saveWorkspace"];
    deleteWorkspace: Parameters<typeof createRuntimeNativeWorkspaces>[0]["deleteWorkspace"] &
      Parameters<typeof createRuntimePrCleanup>[0]["deleteWorkspace"];
  };
  readonly taskHandlers: ReturnType<typeof createTaskHandlers>;
  readonly syncSessionSignalsWithState: ReturnType<typeof createRuntimeAttentionManager>["syncSessionSignalsWithState"];
  readonly providerHandlers: ReturnType<typeof createProviderHandlers>;
  readonly giteaHandlers: ReturnType<typeof createGiteaHandlers>;
  readonly mobileRelay: ReturnType<typeof createRuntimeMobileRelay>;
  readonly mobileSecureStorageAvailable: () => boolean;
  readonly MOBILE_SECURE_STORAGE_REQUIRED_MESSAGE: string;
  readonly mobileDeviceStore: ReturnType<typeof createRuntimeMobileIdentity>["mobileDeviceStore"];
  readonly mobileRelayE2eSessionStore: ReturnType<typeof createRuntimeMobileIdentity>["mobileRelayE2eSessionStore"];
  readonly remoteBrowserTicketStore: ReturnType<typeof createRuntimeMobileIdentity>["remoteBrowserTicketStore"];
  readonly jiraCache: ReturnType<typeof createJiraCache>;
  readonly mobileManager: ReturnType<typeof createRuntimeMobileManager>["mobileManager"];
}

export interface RuntimeModulesCtx {
  late: RuntimeModulesLate;
  broadcastState: ReturnType<typeof createRuntimePayload>["broadcastState"];
  userDataPath: string;
  getState: () => AppState;
  dependencies: RuntimeDependencies;
  sessions: ReturnType<typeof createRuntimeSessions>["sessions"];
  shared: ReturnType<typeof createRuntimeSharedState>;
  usageTurns: Map<string, { promptAt: number; turnActive: boolean }>;
  telegramManager: TelegramManager;
  store: Untyped;
  conversationHistory: Awaited<ReturnType<typeof createConversationHistory>>;
  dropViewerFocus: ReturnType<typeof createRuntimeTerminalIo>["dropViewerFocus"];
  getProviderSettings: ReturnType<typeof createRuntimeProviderManagers>["getProviderSettings"];
  gitea: ReturnType<typeof createRuntimeProviderManagers>["gitea"];
  getGiteaConnections: ReturnType<typeof createRuntimeProviderManagers>["getGiteaConnections"];
  gitlab: ReturnType<typeof createRuntimeProviderManagers>["gitlab"];
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
  ensureSessionSafe: ReturnType<typeof createRuntimeSessions>["ensureSessionSafe"];
  refreshDocker: () => Promise<Untyped>;
  reviewBridgeStore: Untyped;
  git: Untyped;
  dockerLogManager: DockerLogManager;
  dockerShellManager: DockerShellManager;
  getNotificationConfig: (state?: AppState) => import("../shared/types/state.js").NotificationSettings;
  approvalAuditLogStore: ReturnType<typeof createApprovalAuditLogStore>;
  terminalReplay: ReturnType<typeof createRuntimeTerminalIo>["terminalReplay"];
  attentionContext: ReturnType<typeof createAttentionContext>;
  agentLivePrompts: ReturnType<typeof createAgentLivePrompts>;
  startAgentNotifyServer: ReturnType<typeof createRuntimeNotifyServer>["startAgentNotifyServer"];
  notifySecret: ReturnType<typeof createRuntimeNotifyServer>["notifySecret"];
  shellMarkTails: Map<string, string>;
  isSshMcpSessionId: ReturnType<typeof createRuntimeSsh>["isSshMcpSessionId"];
  clearTerminalReplay: ReturnType<typeof createRuntimeTerminalIo>["clearTerminalReplay"];
  retireSession: ReturnType<typeof createRuntimeSessions>["retireSession"];
  destroyTerminalReplay: ReturnType<typeof createRuntimeTerminalIo>["destroyTerminalReplay"];
  isSshTestSessionId: ReturnType<typeof createRuntimeSsh>["isSshTestSessionId"];
  isSshKeyTransferSessionId: ReturnType<typeof createRuntimeSsh>["isSshKeyTransferSessionId"];
  appendTerminalReplay: ReturnType<typeof createRuntimeTerminalIo>["appendTerminalReplay"];
  replyFrames: ReturnType<typeof createRuntimeTerminalIo>["replyFrames"];
  trackShellMarks: (sessionId: string, data: string) => void;
  isInInteractionGrace: ReturnType<typeof createRuntimeTerminalIo>["isInInteractionGrace"];
  execFileTextImpl: (...args: Untyped[]) => Untyped;
  rmPathImpl: ((dirPath: string) => Promise<void>) | null;
  clearWorkspaceTerminalReplay: ReturnType<typeof createRuntimeTerminalIo>["clearWorkspaceTerminalReplay"];
  getAzureSettings: ReturnType<typeof createRuntimeProviderManagers>["getAzureSettings"];
  azure: ReturnType<typeof createRuntimeProviderManagers>["azure"];
  getGitLabSettings: ReturnType<typeof createRuntimeProviderManagers>["getGitLabSettings"];
  getGitHubSettings: ReturnType<typeof createRuntimeProviderManagers>["getGitHubSettings"];
  credentialStore: Untyped;
  github: ReturnType<typeof createRuntimeProviderManagers>["github"];
  reviewTrust: ReturnType<typeof createRuntimeSessions>["reviewTrust"];
  managerForProvider: ReturnType<typeof createRuntimeProviderManagers>["managerForProvider"];
  reviewBridgeRoot: string;
  azureReviewStore: Untyped;
  refreshProvider: ReturnType<typeof createRuntimeProviderManagers>["refreshProvider"];
  tunnel: Untyped;
  stopAgentNotifyServer: ReturnType<typeof createRuntimeNotifyServer>["stopAgentNotifyServer"];
  reconfigureTelegram: ReturnType<typeof createRuntimeTelegram>["reconfigureTelegram"];
  docker: Untyped;
  checkRemoteOriginImpl: (
    originUrl: string,
    { attempts, delayMs, timeoutMs }?: { attempts?: number; delayMs?: number; timeoutMs?: number },
  ) => Promise<string>;
}

/** The modules that only define things when they are created, in start-up order (no await, no effect). */
export function createRuntimeModules(ctx: RuntimeModulesCtx) {
  const {
    late,
    broadcastState,
    userDataPath,
    getState,
    dependencies,
    sessions,
    shared,
    usageTurns,
    telegramManager,
    store,
    conversationHistory,
    dropViewerFocus,
    getProviderSettings,
    gitea,
    getGiteaConnections,
    gitlab,
    getPayload,
    ensureSessionSafe,
    refreshDocker,
    reviewBridgeStore,
    git,
    dockerLogManager,
    dockerShellManager,
    getNotificationConfig,
    approvalAuditLogStore,
    terminalReplay,
    attentionContext,
    agentLivePrompts,
    startAgentNotifyServer,
    notifySecret,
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
    isInInteractionGrace,
    execFileTextImpl,
    rmPathImpl,
    clearWorkspaceTerminalReplay,
    getAzureSettings,
    azure,
    getGitLabSettings,
    getGitHubSettings,
    credentialStore,
    github,
    reviewTrust,
    managerForProvider,
    reviewBridgeRoot,
    azureReviewStore,
    refreshProvider,
    tunnel,
    stopAgentNotifyServer,
    reconfigureTelegram,
    docker,
    checkRemoteOriginImpl,
  } = ctx;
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
        return late.agentHandoffs;
      },
      get sessionSignals() {
        return late.sessionSignals;
      },
    },
  });
  const { geminiUsage, stopHistoryTimers, stopLimitTimers, usageHistory } = usage;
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
    cancelOnlineBootstrap: (...args) => late.account.cancelOnlineBootstrap(...args),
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
        return late.ensureVisibleSession;
      },
      get accountManager() {
        return late.accountManager;
      },
      get dropViewerVisibility() {
        return late.dropViewerVisibility;
      },
      get updateVisibleSessions() {
        return late.updateVisibleSessions;
      },
      get refreshAzure() {
        return late.refreshAzure;
      },
      get scheduleAzurePolling() {
        return late.scheduleAzurePolling;
      },
      get runtimePeers() {
        return late.runtimePeers;
      },
    },
  });
  const {
    getWindowProfileId,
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
        return late.sessionSignals;
      },
      get displayTabTitle() {
        return late.displayTabTitle;
      },
    },
  });
  const { discardPermissionOffers, matchesPermissionResult, dropPendingPermission, takePendingPermission } =
    permissions;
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
        return late.raiseAlertBase;
      },
      get sessionSignals() {
        return late.sessionSignals;
      },
      get displayTabTitle() {
        return late.displayTabTitle;
      },
      get projectAlerts() {
        return late.projectAlerts;
      },
      get clearProjectAlerts() {
        return late.clearProjectAlerts;
      },
      get resetSessionSignal() {
        return late.resetSessionSignal;
      },
      get cancelPromptTimer() {
        return late.cancelPromptTimer;
      },
      get dropViewerVisibility() {
        return late.dropViewerVisibility;
      },
      get updateVisibleSessions() {
        return late.updateVisibleSessions;
      },
    },
  });
  const { resolveProfileDisplayName, raiseAlert } = attentionActions;
  const agentHooks = createRuntimeAgentHooks({
    getState,
    store,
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
        return late.getSessionSignal;
      },
      get cancelPromptTimer() {
        return late.cancelPromptTimer;
      },
      get projectAlerts() {
        return late.projectAlerts;
      },
      get clearProjectAlerts() {
        return late.clearProjectAlerts;
      },
      get taskRunner() {
        return late.taskRunner;
      },
      get addProjectAlert() {
        return late.addProjectAlert;
      },
      get isSessionCurrentlyVisible() {
        return late.isSessionCurrentlyVisible;
      },
      get isSessionVisible() {
        return late.isSessionVisible;
      },
      get resetSessionSignal() {
        return late.resetSessionSignal;
      },
      get sessionSignals() {
        return late.sessionSignals;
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
        return late.sessionSignals;
      },
      get taskRunner() {
        return late.taskRunner;
      },
      get getSessionSignal() {
        return late.getSessionSignal;
      },
      get clearAlertSession() {
        return late.clearAlertSession;
      },
      get cancelPromptTimer() {
        return late.cancelPromptTimer;
      },
      get projectAlerts() {
        return late.projectAlerts;
      },
      get shouldTrackProjectAlert() {
        return late.shouldTrackProjectAlert;
      },
      get reportAutomationError() {
        return late.reportAutomationError;
      },
      get isSessionVisible() {
        return late.isSessionVisible;
      },
      get resetSessionSignal() {
        return late.resetSessionSignal;
      },
      get raiseWaitingAlert() {
        return late.raiseWaitingAlert;
      },
    },
  });
  const { clearActivityFade, clearProgramStatus } = terminalEvents;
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
        return late.stopAutomationRuns;
      },
      get reportAutomationError() {
        return late.reportAutomationError;
      },
      get ensureVisibleSession() {
        return late.ensureVisibleSession;
      },
      get refreshAzure() {
        return late.refreshAzure;
      },
      get operations() {
        return late.operations;
      },
      get selectInstalledAgentTemplate() {
        return selectInstalledAgentTemplate;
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
    syncJiraPolling: (...args) => late.jiraPollingModule.syncJiraPolling(...args),
    late: {
      get clearProjectAlerts() {
        return late.clearProjectAlerts;
      },
      get operations() {
        return late.operations;
      },
      get stopAutomationRuns() {
        return late.stopAutomationRuns;
      },
      get reportAutomationError() {
        return late.reportAutomationError;
      },
      get taskRunner() {
        return late.taskRunner;
      },
      get ensureVisibleSession() {
        return late.ensureVisibleSession;
      },
      get sessionSignals() {
        return late.sessionSignals;
      },
      get automationJournal() {
        return late.automationJournal;
      },
    },
  });
  const { finalizeWorkspaceRemoval, pruneOrphanedWorkspaces, emitNotificationTargetRemoved, removeAgentData } =
    workspaceRemoval;
  const prCleanup = createRuntimePrCleanup({
    deleteWorkspace: (...args) => late.returnObj.deleteWorkspace(...args),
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
  const { azureClosedPrCleanupInFlight, azureClosedPrCleanupLastRuns, AZURE_CLOSED_PR_CLEANUP_LAST_RUN_TTL_MS } =
    prCleanup;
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
        return late.taskHandlers;
      },
      get syncSessionSignalsWithState() {
        return late.syncSessionSignalsWithState;
      },
      get clearProjectAlerts() {
        return late.clearProjectAlerts;
      },
      get operations() {
        return late.operations;
      },
      get taskRunner() {
        return late.taskRunner;
      },
    },
  });
  const {
    findActiveCompanionSource,
    findAttachedCompanionsFor,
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
        return late.operations;
      },
    },
  });
  const { invalidateReviewAgentOwner, selectInstalledAgentTemplate, currentPullRequest, startPullRequestReview } =
    reviewStart;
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
      get taskHandlers() {
        // createTaskWorkspace calls this.saveWorkspace, so it needs the assembled runtime as its receiver.
        return late.returnObj;
      },
      get operations() {
        return late.operations;
      },
      get syncSessionSignalsWithState() {
        return late.syncSessionSignalsWithState;
      },
      get providerHandlers() {
        return late.providerHandlers;
      },
      get giteaHandlers() {
        return late.giteaHandlers;
      },
    },
  });
  const nativeWorkspaces = createRuntimeNativeWorkspaces({
    saveWorkspace: (...args) => late.returnObj.saveWorkspace(...args),
    deleteWorkspace: (...args) => late.returnObj.deleteWorkspace(...args),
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
        return late.syncSessionSignalsWithState;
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
        return late.taskRunner;
      },
      get syncSessionSignalsWithState() {
        return late.syncSessionSignalsWithState;
      },
      get ensureVisibleSession() {
        return late.ensureVisibleSession;
      },
      get refreshAzure() {
        return late.refreshAzure;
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
    reconfigureMobile: (...args) => late.mobileRelay.reconfigureMobile(...args),
    docker,
    broadcastState,
    getPayload,
    credentialStore,
    getWindowProfileId,
    late: {
      get mobileSecureStorageAvailable() {
        return late.mobileSecureStorageAvailable;
      },
      get MOBILE_SECURE_STORAGE_REQUIRED_MESSAGE() {
        return late.MOBILE_SECURE_STORAGE_REQUIRED_MESSAGE;
      },
      get sessionSignals() {
        return late.sessionSignals;
      },
      get mobileDeviceStore() {
        return late.mobileDeviceStore;
      },
      get mobileRelayE2eSessionStore() {
        return late.mobileRelayE2eSessionStore;
      },
      get remoteBrowserTicketStore() {
        return late.remoteBrowserTicketStore;
      },
      get operations() {
        return late.operations;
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
        return late.taskRunner;
      },
      get stopAutomationRuns() {
        return late.stopAutomationRuns;
      },
      get jiraCache() {
        return late.jiraCache;
      },
      get providerHandlers() {
        return late.providerHandlers;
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
        return late.remoteBrowserTicketStore;
      },
    },
  });
  const { registryOwning } = remoteAccess;
  const peerWindows = createRuntimePeerWindows({
    getState,
    broadcastState,
    late: {
      get runtimePeers() {
        return late.runtimePeers;
      },
      get mobileManager() {
        return late.mobileManager;
      },
    },
  });

  return {
    usage,
    stopHistoryTimers,
    stopLimitTimers,
    usageHistory,
    sidebarNotes,
    windows,
    getWindowProfileId,
    desktopProfileFocusOrder,
    assertWorkspaceInViewerProfile,
    recordWorkspaceWork,
    getViewerActiveWorkspaceId,
    mirrorRemoteViewerWorkspace,
    assertPrInViewerProfile,
    gitRefresh,
    refreshGit,
    syncInterestedGitWorkspaces,
    clearGitInterestOwners,
    ensureDockerPolling,
    hasActiveDockerConsumer,
    ensureGitPolling,
    syncTreeDirWatchers,
    resolveGitWorkspace,
    resolveGitRootPath,
    runGitWorkspaceAction,
    setGitInterest,
    stopGitPolls,
    stopGitTimers,
    permissions,
    attentionActions,
    resolveProfileDisplayName,
    raiseAlert,
    agentHooks,
    handleAgentHookNotification,
    typedHookProviderHandlers,
    terminalEvents,
    worktrees,
    syncWorktrees,
    worktreeTreePath,
    ensureWorktree,
    resolveWorktreeRepoPath,
    withWorktreeMutationLock,
    workspaceRemoval,
    finalizeWorkspaceRemoval,
    pruneOrphanedWorkspaces,
    prCleanup,
    azureClosedPrCleanupInFlight,
    azureClosedPrCleanupLastRuns,
    AZURE_CLOSED_PR_CLEANUP_LAST_RUN_TTL_MS,
    taskAgents,
    startTaskWithAgents,
    assertNoConflictingActiveTask,
    ACTIVE_TASK_STATES,
    startGitHubIssueAgent,
    resolveCallerProfileId,
    restartChangedTaskAgents,
    reviewStart,
    invalidateReviewAgentOwner,
    selectInstalledAgentTemplate,
    currentPullRequest,
    startPullRequestReview,
    developmentStart,
    nativeWorkspaces,
    workspaceSave,
    settingsApi,
    profileApi,
    remoteAccess,
    registryOwning,
    peerWindows,
  };
}
