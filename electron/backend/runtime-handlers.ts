import { createGitHandlers } from "./runtime-git-handlers.js";
import { createSshHandlers } from "./ssh/runtime-ssh-handlers.js";
import { createDockerHandlers } from "./runtime-docker-handlers.js";
import { createJiraCache } from "./jira/jira-cache.js";
import path from "node:path";
import { createGitHubIssueCache } from "./github-issue-cache.js";
import { createGitHubIssueReads } from "./github-issue-reads.js";
import { createJiraAttachmentCache } from "./jira/jira-attachment-cache.js";
import { JiraManager, type JiraConnection } from "./jira/jira-manager.js";
import { createGiteaHandlers } from "./runtime-gitea-handlers.js";
import { createProviderHandlers } from "./runtime-provider-handlers.js";
import { createGridHandlers } from "./runtime-grid-handlers.js";
import { createTaskHandlers } from "./runtime-task-handlers.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import type { createRuntimeModules } from "./runtime-modules.js";
import type { createRuntimeProviderManagers } from "./runtime-provider-managers.js";
import type { createRuntimeOperations } from "./runtime-operations.js";
import type { createRuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimeSsh } from "./runtime-ssh.js";
import type { createProviderLifecycle } from "./runtime-provider-lifecycle.js";
import type { createRuntimeSessions } from "./runtime-sessions.js";
import type { createRuntimeAttentionManager } from "./runtime-attention.js";
import type { createAzureAuditLogStore } from "./azure-audit-log-store.js";
import type { DockerLogManager } from "./docker-log-streamer.js";
import type { DockerShellManager } from "./docker-shell-streamer.js";
import type { RuntimeDependencies } from "./runtime-context.js";
import type { AppState } from "../shared/types/state.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

export interface RuntimeHandlersCtx {
  git: Untyped;
  store: Untyped;
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
  broadcastState: ReturnType<typeof createRuntimePayload>["broadcastState"];
  refreshGit: ReturnType<typeof createRuntimeModules>["refreshGit"];
  resolveGitWorkspace: ReturnType<typeof createRuntimeModules>["resolveGitWorkspace"];
  resolveGitConnection: ReturnType<typeof createRuntimeProviderManagers>["resolveGitConnection"];
  resolveGitRootPath: ReturnType<typeof createRuntimeModules>["resolveGitRootPath"];
  runGitWorkspaceAction: ReturnType<typeof createRuntimeModules>["runGitWorkspaceAction"];
  recordWorkspaceWork: ReturnType<typeof createRuntimeModules>["recordWorkspaceWork"];
  operations: ReturnType<typeof createRuntimeOperations>["operations"];
  shared: ReturnType<typeof createRuntimeSharedState>;
  syncWorktrees: ReturnType<typeof createRuntimeModules>["syncWorktrees"];
  setGitInterest: ReturnType<typeof createRuntimeModules>["setGitInterest"];
  clearGitInterestOwners: ReturnType<typeof createRuntimeModules>["clearGitInterestOwners"];
  sshManager: ReturnType<typeof createRuntimeSsh>["sshManager"];
  credentialStore: Untyped;
  docker: Untyped;
  dockerLogManager: DockerLogManager;
  dockerShellManager: DockerShellManager;
  refreshDocker: () => Promise<Untyped>;
  ensureDockerPolling: ReturnType<typeof createRuntimeModules>["ensureDockerPolling"];
  userDataPath: string;
  dependencies: RuntimeDependencies;
  getState: () => AppState;
  gitea: ReturnType<typeof createRuntimeProviderManagers>["gitea"];
  giteaAuditLogStore: ReturnType<typeof createRuntimeProviderManagers>["giteaAuditLogStore"];
  ensureGiteaWorkspace: ReturnType<typeof createProviderLifecycle>["ensureGiteaWorkspace"];
  refreshGitea: ReturnType<typeof createProviderLifecycle>["refreshGitea"];
  scheduleGiteaPolling: ReturnType<typeof createProviderLifecycle>["scheduleGiteaPolling"];
  getWindowProfileId: ReturnType<typeof createRuntimeModules>["getWindowProfileId"];
  getViewerActiveWorkspaceId: ReturnType<typeof createRuntimeModules>["getViewerActiveWorkspaceId"];
  mirrorRemoteViewerWorkspace: ReturnType<typeof createRuntimeModules>["mirrorRemoteViewerWorkspace"];
  sessions: ReturnType<typeof createRuntimeSessions>["sessions"];
  syncInterestedGitWorkspaces: ReturnType<typeof createRuntimeModules>["syncInterestedGitWorkspaces"];
  ensureVisibleSession: ReturnType<typeof createRuntimeAttentionManager>["ensureVisibleSession"];
  startGitHubIssueAgent: ReturnType<typeof createRuntimeModules>["startGitHubIssueAgent"];
  azure: ReturnType<typeof createRuntimeProviderManagers>["azure"];
  github: ReturnType<typeof createRuntimeProviderManagers>["github"];
  gitlab: ReturnType<typeof createRuntimeProviderManagers>["gitlab"];
  auditLogStore: ReturnType<typeof createAzureAuditLogStore>;
  githubAuditLogStore: ReturnType<typeof createRuntimeProviderManagers>["githubAuditLogStore"];
  gitlabAuditLogStore: ReturnType<typeof createRuntimeProviderManagers>["gitlabAuditLogStore"];
  azureReviewStore: Untyped;
  reviewBridgeStore: Untyped;
  refreshAzure: ReturnType<typeof createProviderLifecycle>["refreshAzure"];
  refreshGitHub: ReturnType<typeof createProviderLifecycle>["refreshGitHub"];
  refreshGitLab: ReturnType<typeof createProviderLifecycle>["refreshGitLab"];
  ensureAzureWorkspace: ReturnType<typeof createProviderLifecycle>["ensureAzureWorkspace"];
  ensureGitHubWorkspace: ReturnType<typeof createProviderLifecycle>["ensureGitHubWorkspace"];
  ensureGitLabWorkspace: ReturnType<typeof createProviderLifecycle>["ensureGitLabWorkspace"];
  scheduleAzurePolling: ReturnType<typeof createProviderLifecycle>["scheduleAzurePolling"];
  scheduleGitHubPolling: ReturnType<typeof createProviderLifecycle>["scheduleGitHubPolling"];
  scheduleGitLabPolling: ReturnType<typeof createProviderLifecycle>["scheduleGitLabPolling"];
  getAzureSettings: ReturnType<typeof createRuntimeProviderManagers>["getAzureSettings"];
  getAzureConnections: ReturnType<typeof createRuntimeProviderManagers>["getAzureConnections"];
  getGitHubSettings: ReturnType<typeof createRuntimeProviderManagers>["getGitHubSettings"];
  getGitHubConnections: ReturnType<typeof createRuntimeProviderManagers>["getGitHubConnections"];
  getGitLabSettings: ReturnType<typeof createRuntimeProviderManagers>["getGitLabSettings"];
  getGitLabConnections: ReturnType<typeof createRuntimeProviderManagers>["getGitLabConnections"];
  assertWorkspaceInViewerProfile: ReturnType<typeof createRuntimeModules>["assertWorkspaceInViewerProfile"];
  assertPrInViewerProfile: ReturnType<typeof createRuntimeModules>["assertPrInViewerProfile"];
  registryOwning: ReturnType<typeof createRuntimeModules>["registryOwning"];
  finalizeWorkspaceRemoval: ReturnType<typeof createRuntimeModules>["finalizeWorkspaceRemoval"];
  taskRunner: AgentTaskRunner;
  execFileTextImpl: (...args: Untyped[]) => Untyped;
  recheckClaudeAvailability: ReturnType<typeof createRuntimeSessions>["recheckClaudeAvailability"];
  resolveCallerProfileId: ReturnType<typeof createRuntimeModules>["resolveCallerProfileId"];
  assertNoConflictingActiveTask: ReturnType<typeof createRuntimeModules>["assertNoConflictingActiveTask"];
  worktreeTreePath: ReturnType<typeof createRuntimeModules>["worktreeTreePath"];
  ensureWorktree: ReturnType<typeof createRuntimeModules>["ensureWorktree"];
  restartChangedTaskAgents: ReturnType<typeof createRuntimeModules>["restartChangedTaskAgents"];
}

/** The API handlers per area, and the caches and the Jira manager created between them. */
export function createRuntimeHandlers(ctx: RuntimeHandlersCtx) {
  const {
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
    shared,
    syncWorktrees,
    setGitInterest,
    clearGitInterestOwners,
    sshManager,
    credentialStore,
    docker,
    dockerLogManager,
    dockerShellManager,
    refreshDocker,
    ensureDockerPolling,
    userDataPath,
    dependencies,
    getState,
    gitea,
    giteaAuditLogStore,
    ensureGiteaWorkspace,
    refreshGitea,
    scheduleGiteaPolling,
    getWindowProfileId,
    getViewerActiveWorkspaceId,
    mirrorRemoteViewerWorkspace,
    sessions,
    syncInterestedGitWorkspaces,
    ensureVisibleSession,
    startGitHubIssueAgent,
    azure,
    github,
    gitlab,
    auditLogStore,
    githubAuditLogStore,
    gitlabAuditLogStore,
    azureReviewStore,
    reviewBridgeStore,
    refreshAzure,
    refreshGitHub,
    refreshGitLab,
    ensureAzureWorkspace,
    ensureGitHubWorkspace,
    ensureGitLabWorkspace,
    scheduleAzurePolling,
    scheduleGitHubPolling,
    scheduleGitLabPolling,
    getAzureSettings,
    getAzureConnections,
    getGitHubSettings,
    getGitHubConnections,
    getGitLabSettings,
    getGitLabConnections,
    assertWorkspaceInViewerProfile,
    assertPrInViewerProfile,
    registryOwning,
    finalizeWorkspaceRemoval,
    taskRunner,
    execFileTextImpl,
    recheckClaudeAvailability,
    resolveCallerProfileId,
    assertNoConflictingActiveTask,
    worktreeTreePath,
    ensureWorktree,
    restartChangedTaskAgents,
  } = ctx;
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

  return {
    taskHandlers,
    providerHandlers,
    giteaHandlers,
    jiraCache,
    jiraManager,
    gitHandlers,
    sshHandlers,
    dockerHandlers,
    gridHandlers,
    githubIssueCache,
  };
}
