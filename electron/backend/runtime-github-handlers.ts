import { deriveApiBaseUrl } from "./github-utils.js";
import type { createOperationRegistry } from "./operation-registry.js";
import type { createGitHubApi } from "./github-api.js";
import { GitHubHttpError } from "./github-http-error.js";
import { createHash, randomUUID } from "node:crypto";
import { markWorkspaceWorked } from "./runtime-utils.js";
import { normalizeWorkspace } from "./default-state.js";
import { type JiraDevelopmentAgent } from "../shared/jira-development.js";
import type { GitHubIssueReads } from "./github-issue-reads.js";
import { insertWorkspace } from "./workspace-order.js";
import { ClientRequestError } from "./shared/client-request-error.js";
import { errorMessage } from "../shared/error-message.js";
import { findOwnedConnection } from "./shared/connection-secret.js";
import { parseGitHubRepositoryRemote } from "../shared/github-repository-remote.js";
import { assertPrKeyBelongsToProvider } from "./shared/provider-utils.js";
import {
  resolveRootPath as resolveRootPathShared,
  assertPrInViewerProfile as assertPrInViewerProfileShared,
  mirrorActivationIntoSlot,
  resolveReviewWorkTarget,
} from "./shared/runtime-provider-guards.js";
import {
  githubCheckDetailSchema,
  rerunCheckSchema,
  githubReviewSchema,
  githubCommentSchema,
  openPrSchema,
  type GitHubCheckDetailRequest,
} from "./ipc-schemas.js";
import { createGitHubQuickFixHandlers } from "./runtime-github-quickfix.js";
import { createGitHubAgentToolHandlers } from "./runtime-github-agent-tools.js";
import { createGitHubIssueHandlers } from "./runtime-github-issues.js";
import { createGitHubPullRequestHandlers } from "./runtime-github-pull-requests.js";
import { createGhRunner, createGhStatusProbe, type GhRunner } from "./github-cli.js";
import {
  gitHubActionsCatalogSchema,
  gitHubActionsJobLogSchema,
  gitHubActionsCommandSchema,
  type GitHubActionsCommandRequest,
  type GitHubActionsCommandResult,
  type GitHubActionsJobLogRequest,
  type GitHubActionsJobLog,
  type GitHubActionsCatalogRequest,
  type GitHubActionsCatalogResult,
} from "../shared/github-actions-catalog.js";
import type { GitHubCheckDetail } from "../shared/github-check-detail.js";
import type { WorkspaceState, AppState } from "../shared/types/state.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyManager = any;

export interface GitHubHandlerCtx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  log: any;
  getState: () => AppState;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  store: any;
  github: AnyManager;
  operations?: ReturnType<typeof createOperationRegistry>;
  /** The GitHub CLI runner; tests inject one. */
  githubCliRunner?: GhRunner;
  git: AnyManager;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sessions: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  credentialStore: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  githubAuditLogStore: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  azureReviewStore: any;
  getPayload: () => unknown;
  broadcastState: () => void;
  refreshGitHub: () => Promise<unknown>;
  refreshGit: (workspaceId?: string | null) => Promise<void>;
  /** Makes GitManager know a workspace created outside a renderer activation, so its snapshot is kept. */
  registerGitWorkspaces: () => Promise<void>;
  ensureGitHubWorkspace: (profileId?: string) => Promise<WorkspaceState>;
  ensureVisibleSession: (workspaceId?: string) => string | null;
  scheduleGitHubPolling: () => void;
  resolveGitWorkspace: (workspaceId?: string, projectId?: string) => WorkspaceState;
  resolveGitRootPath: (workspace: WorkspaceState, rawRootPath: string) => string | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getGitHubSettings: (state?: AppState) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getGitHubConnections: (state?: AppState) => any[];
  /** Viewer-aware profile resolution — accepts window slot ids and remote viewer ids. */
  getViewerProfileId: (viewerId?: string) => string | null;
  getViewerActiveWorkspaceId: (viewerId?: string) => string;
  /** Mirror an activation into a remote viewer's context (no-op for desktop ids). */
  mirrorRemoteViewerWorkspace: (viewerId: string | undefined, workspaceId: string) => void;
  /** Refuse a workspace-id-addressed op when it does not belong to the caller's profile. */
  assertWorkspaceInViewerProfile: (workspaceId: string, windowId?: string) => void;
  /** Stamp `lastWorkedAt` after an allowlisted user action succeeded. */
  recordWorkspaceWork: (workspaceId: string, viewerId?: string) => Promise<void>;
  startGitHubIssueAgent?: (_workspaceId: string, _profileId: string, _agent: JiraDevelopmentAgent) => Promise<void>;
  /** Cached issue reads; without it every read goes to GitHub. */
  githubIssueReads?: GitHubIssueReads;
  jiraResolveWorkItem?: (
    ref: { connectionId: string; issueId: string; issueKey: string },
    viewerId?: string,
  ) => Promise<NonNullable<WorkspaceState["workItems"]>[number]>;
}

/** The helpers of createGitHubHandlers that its modules receive. */
export interface GitHubHandlerHelpers {
  resolveRootPath: (_workspace: WorkspaceState, _rawRootPath?: string) => string;
  resolveGitHubRepository: (
    _workspace: WorkspaceState,
    _snapshot: { remotes?: Record<string, string>; upstream?: string },
  ) => { connectionId: string; owner: string; repo: string; remoteUrl: string; host: string };
  recordWorkForPr: (_prKey: string, _windowId?: string) => Promise<void>;
  assertPrInViewerProfile: (_prKey: string, _windowId?: string) => void;
  assertPayloadPrKey: (_payload: unknown) => void;
  getViewerGitHubConnection: (
    _connectionId: string,
    _windowId: string | undefined,
    _profileId: string,
  ) => { connection: AnyManager; token: string };
  gitHubLookupConnectionScope: (_connection: AnyManager) => string;
  gitHubIssueCacheScope: (_connection: { id: string; profileId?: string }, _token: string) => string;
  withIssueWrite: <T>(
    connection: { id: string; profileId?: string },
    token: string,
    write: () => Promise<T>,
  ) => Promise<T>;
  readGitHub: <T>(credentials: { connection: AnyManager; token: string }, read: () => T) => Promise<Awaited<T>>;
  invalidateWorkspacePullRequests: (_draft: AppState, _connectionId: string, _profileId: string) => void;
}

/**
 * Factory for GitHub API handlers.
 * Extracted from runtime-provider-handlers.js for modularity.
 */
export function createGitHubHandlers(ctx: GitHubHandlerCtx) {
  const {
    log,
    getState,
    store,
    github,
    git,
    sessions,
    credentialStore,
    githubAuditLogStore,
    azureReviewStore,
    getPayload,
    broadcastState,
    refreshGitHub,
    refreshGit,
    registerGitWorkspaces,
    ensureGitHubWorkspace,
    ensureVisibleSession,
    scheduleGitHubPolling,
    resolveGitWorkspace,
    resolveGitRootPath,
    getGitHubSettings,
    getGitHubConnections,
    getViewerProfileId,
    getViewerActiveWorkspaceId,
    mirrorRemoteViewerWorkspace,
    assertWorkspaceInViewerProfile,
    recordWorkspaceWork,
  } = ctx;
  const githubCliRunner = ctx.githubCliRunner ?? createGhRunner();
  const githubCliStatus = createGhStatusProbe({ run: githubCliRunner });

  function resolveRootPath(workspace: WorkspaceState, rawRootPath = ""): string {
    return resolveRootPathShared(resolveGitRootPath, workspace, rawRootPath);
  }

  function resolveGitHubRepository(
    workspace: WorkspaceState,
    snapshot: {
      remotes?: Record<string, string>;
      upstream?: string;
    },
  ) {
    const connectionId =
      workspace.review?.connectionId || workspace.quickfix?.connectionId || workspace.connectionId || "";
    const workspaceProfileId = workspace.profileId || "default";
    const connections = getGitHubConnections(getState());
    const bound = connectionId ? findOwnedConnection(connections, connectionId, workspaceProfileId) : undefined;
    if (connectionId && !bound) throw new Error("The workspace's GitHub connection is unavailable.");
    const candidates = (bound ? [bound] : connections).filter(
      (connection) => connection.enabled !== false && (connection.profileId || "default") === workspaceProfileId,
    );
    const remotes = Object.entries(snapshot.remotes || {}).filter(([name]) => !name.includes(":"));
    const upstream = snapshot.upstream || "";
    const tracking = remotes
      .filter(([name]) => upstream.startsWith(`${name}/`))
      .sort(([a], [b]) => b.length - a.length)[0];
    const linkedUrl =
      workspace.review?.provider === "github" && workspace.review.prKey ? workspace.review.repository?.remoteUrl : "";
    const matches = new Map<
      string,
      { connectionId: string; owner: string; repo: string; remoteUrl: string; host: string }
    >();
    for (const connection of candidates) {
      const host = connection.hostUrl || "https://github.com";
      const linked = linkedUrl ? parseGitHubRepositoryRemote(linkedUrl, host) : null;
      const linkedRemote =
        linked &&
        remotes.find(([, url]) => {
          const repository = parseGitHubRepositoryRemote(url, host);
          return (
            repository?.owner.toLowerCase() === linked.owner.toLowerCase() &&
            repository.repo.toLowerCase() === linked.repo.toLowerCase()
          );
        });
      const sources = linkedRemote ? [linkedRemote] : tracking ? [tracking] : remotes;
      for (const [, remoteUrl] of sources) {
        const repository = parseGitHubRepositoryRemote(remoteUrl, host);
        if (!repository) continue;
        const key = JSON.stringify([connection.id, repository.owner.toLowerCase(), repository.repo.toLowerCase()]);
        matches.set(key, { ...repository, connectionId: connection.id, remoteUrl, host });
      }
    }
    if (matches.size !== 1) {
      throw new Error(
        matches.size
          ? "Multiple GitHub repositories or accounts match this workspace."
          : "No repository matches a GitHub connection in this workspace's profile.",
      );
    }
    return matches.values().next().value!;
  }

  /**
   * Credit a successful review action to the workspace it belongs to: the
   * review workspace this PR is checked out in, or — when there is none and
   * the viewer is acting from this profile's own GitHub inbox — that inbox.
   * Symmetric with the Azure handler; see `resolveReviewWorkTarget` for the
   * rationale and the guards.
   */
  async function recordWorkForPr(prKey: string, windowId?: string): Promise<void> {
    const target = resolveReviewWorkTarget(
      { getState, getPayload, getViewerActiveWorkspaceId, getViewerProfileId },
      { snapshotKey: "github", workspaceKind: "github" },
      prKey,
      windowId,
    );
    if (target) await recordWorkspaceWork(target, windowId);
  }

  /**
   * Refuse a per-PR mutation (mark-seen / comment / review) when the PR does not
   * belong to the calling VIEWER's profile. See
   * shared/runtime-provider-guards.ts#assertPrInViewerProfile for the full
   * rationale — this is a thin per-provider delegate pinned to the "github"
   * payload slice.
   */
  function assertPrInViewerProfile(prKey: string, windowId?: string): void {
    // First, so an older client driving a GitLab review through the GitHub routes fails before any lookup or write.
    assertPrKeyBelongsToProvider("github", prKey, getState());
    assertPrInViewerProfileShared({ getPayload, getViewerProfileId }, "github", prKey, windowId);
  }

  /** A PR key from a not yet validated payload: a GitLab key is refused before the schema, a lookup or a write. */
  function assertPayloadPrKey(payload: unknown): void {
    assertPrKeyBelongsToProvider("github", (payload as { prKey?: unknown } | null | undefined)?.prKey, getState());
  }

  function getViewerGitHubConnection(connectionId: string, windowId: string | undefined, profileId: string) {
    if ((getViewerProfileId(windowId) || "default") !== profileId) {
      throw new Error("The profile changed while accessing GitHub.");
    }
    const connection = findOwnedConnection(getGitHubConnections(getState()), connectionId, profileId);
    if (!connection || connection.enabled === false) throw new Error("The GitHub connection is unavailable.");
    const token = credentialStore.getSecret(connection.tokenRef || "");
    if (!token) throw new Error("The GitHub connection has no token.");
    return { connection, token };
  }

  function gitHubLookupConnectionScope(connection: ReturnType<typeof getViewerGitHubConnection>["connection"]): string {
    return JSON.stringify([
      github.getConnectionScopeRevision?.(connection.id),
      connection.tokenRef,
      connection.hostUrl,
      connection.apiBaseUrl,
      connection.currentUserLogin,
      connection.repositoryFilters,
      connection.ownerFilters,
    ]);
  }

  /**
   * Whose stored issue reads these are: the profile, the connection with its settings, and the token. A token or
   * setting change therefore never reads another identity's entries. Only a digest of the token goes in.
   */
  function gitHubIssueCacheScope(connection: { id: string; profileId?: string }, token: string): string {
    const digest = createHash("sha256")
      .update(
        JSON.stringify([
          connection.profileId || "default",
          connection.id,
          gitHubLookupConnectionScope(connection as ReturnType<typeof getViewerGitHubConnection>["connection"]),
          createHash("sha256").update(token).digest("hex"),
        ]),
      )
      .digest("hex");
    return `github-issue-scope:${digest}`;
  }

  /** Runs an issue write; however it ends, the stored search pages and details of the connection are dropped. */
  async function withIssueWrite<T>(
    connection: { id: string; profileId?: string },
    token: string,
    write: () => Promise<T>,
  ): Promise<T> {
    try {
      return await write();
    } finally {
      ctx.githubIssueReads?.invalidateIssues(connection.id, gitHubIssueCacheScope(connection, token));
    }
  }

  function observeGitHubAuthenticationFailure({ connection, token }: ReturnType<typeof getViewerGitHubConnection>) {
    const { id: connectionId, profileId = "default" } = connection;
    const scope = gitHubLookupConnectionScope(connection);
    return async (error: unknown) => {
      // A repository-specific 403 or 404 does not establish that the account's credentials are invalid.
      if (!(error instanceof GitHubHttpError) || error.status !== 401) return;
      const live = findOwnedConnection(getGitHubConnections(getState()), connectionId, profileId);
      if (
        !live ||
        live.enabled === false ||
        gitHubLookupConnectionScope(live) !== scope ||
        credentialStore.getSecret(live.tokenRef || "") !== token
      ) {
        return;
      }
      // What the token can no longer reach must not be served from the stored issues after a restart.
      ctx.githubIssueReads?.removeConnection(connectionId);
      try {
        await github.recordAuthenticationFailure(live, error);
      } catch (persistError) {
        log.warn("Could not save GitHub authentication failure", {
          connectionId: live.id,
          error: errorMessage(persistError),
        });
      }
    };
  }

  async function readGitHub<T>(
    credentials: ReturnType<typeof getViewerGitHubConnection>,
    read: () => T,
  ): Promise<Awaited<T>> {
    const connectionId = credentials.connection.id;
    const revision = github.getConnectionScopeRevision?.(connectionId);
    const observeFailure = observeGitHubAuthenticationFailure(credentials);
    try {
      const result = await read();
      if (github.getConnectionScopeRevision?.(connectionId) !== revision) {
        throw new Error("The GitHub connection changed while the request was in progress.");
      }
      return result;
    } catch (error) {
      await observeFailure(error);
      throw error;
    }
  }

  function invalidateWorkspacePullRequests(draft: AppState, connectionId: string, profileId: string) {
    for (const workspace of draft.workspaces) {
      if ((workspace.profileId || "default") !== profileId) continue;
      for (const link of workspace.githubPullRequestLinks || []) {
        if (link.connectionId !== connectionId) continue;
        link.requiresVerification = true;
        delete link.checks;
      }
    }
  }

  const pullRequestHandlers = createGitHubPullRequestHandlers({
    log,
    getState,
    store,
    github,
    git,
    azureReviewStore,
    getPayload,
    broadcastState,
    refreshGitHub,
    refreshGit,
    resolveGitWorkspace,
    getGitHubConnections,
    getViewerProfileId,
    assertWorkspaceInViewerProfile,
    resolveRootPath,
    resolveGitHubRepository,
    getViewerGitHubConnection,
    gitHubLookupConnectionScope,
    readGitHub,
    agentGitHubSession: (connectionId, windowId) => issueHandlers.agentGitHubSession(connectionId, windowId),
    operations: ctx.operations,
  });
  const {
    isGitHubRepositoryInScope,
    assertGitHubRepositoryScope,
    getScopedActionsConnection,
    rerunPreviews,
    pullRequestCreations,
  } = pullRequestHandlers;

  const issueHandlers = createGitHubIssueHandlers({
    log,
    getState,
    store,
    github,
    credentialStore,
    getPayload,
    broadcastState,
    refreshGitHub,
    getGitHubConnections,
    getViewerProfileId,
    assertWorkspaceInViewerProfile,
    githubCliRunner,
    githubCliStatus,
    assertPrInViewerProfile,
    getViewerGitHubConnection,
    gitHubLookupConnectionScope,
    gitHubIssueCacheScope,
    withIssueWrite,
    readGitHub,
    isGitHubRepositoryInScope,
    assertGitHubRepositoryScope,
    operations: ctx.operations,
    githubIssueReads: ctx.githubIssueReads,
  });
  const { getCurrentGitHubIssueConnection, resolveGitHubIssueWorkItem, agentGitHubSession, scheduleAgentRefresh } =
    issueHandlers;

  const agentToolHandlers = createGitHubAgentToolHandlers({
    log,
    getState,
    github,
    credentialStore,
    getGitHubSettings,
    getGitHubConnections,
    getViewerProfileId,
    getViewerGitHubConnection,
    gitHubLookupConnectionScope,
    readGitHub,
    assertGitHubRepositoryScope,
    pullRequestCreations,
    agentGitHubSession,
    scheduleAgentRefresh,
  });
  const { gitHubDevelopmentCheckoutFlights, checkConnection, scopeAuditFilters } = agentToolHandlers;

  const quickFixHandlers = createGitHubQuickFixHandlers({
    log,
    getState,
    store,
    github,
    sessions,
    broadcastState,
    refreshGit,
    registerGitWorkspaces,
    ensureVisibleSession,
    getViewerProfileId,
    getViewerActiveWorkspaceId,
    mirrorRemoteViewerWorkspace,
    getViewerGitHubConnection,
    gitHubLookupConnectionScope,
    readGitHub,
    assertGitHubRepositoryScope,
    getCurrentGitHubIssueConnection,
    resolveGitHubIssueWorkItem,
    gitHubDevelopmentCheckoutFlights,
    jiraResolveWorkItem: ctx.jiraResolveWorkItem,
    operations: ctx.operations,
    startGitHubIssueAgent: ctx.startGitHubIssueAgent,
  });

  const handlers = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async verifyGitHubConnection(connection: any, windowId?: string) {
      const profileId = getViewerProfileId(windowId) || "";
      if (!String(connection.pat || "").trim() && !profileId) {
        throw new ClientRequestError("Select a profile before testing a saved connection.");
      }
      const { verification } = await checkConnection(connection, profileId);
      return verification;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async saveGitHubConnection(connection: any, windowId?: string) {
      const {
        normalizedInput,
        connectionId,
        callerWindowProfileId,
        tokenRef,
        pat,
        verification,
        resolvedProfileId,
        sameHosts,
      } = await checkConnection(connection, getViewerProfileId(windowId) || "");
      log.debug("saveGitHubConnection: profile resolution", {
        connectionId,
        incomingProfileId: connection.profileId || null,
        callerProfileId: callerWindowProfileId || null,
        resolvedProfileId,
      });
      const normalizedConnection = {
        id: connectionId,
        label: String(normalizedInput.label || connectionId).trim(),
        hostUrl: String(normalizedInput.hostUrl || "https://github.com")
          .trim()
          .replace(/\/+$/, ""),
        apiBaseUrl: normalizedInput.apiBaseUrl || deriveApiBaseUrl(normalizedInput.hostUrl),
        currentUserLogin: verification.login || normalizedInput.currentUserLogin || "",
        tokenRef,
        enabled: normalizedInput.enabled !== false,
        profileId: resolvedProfileId,
        ownerFilters: Array.isArray(normalizedInput.ownerFilters) ? [...normalizedInput.ownerFilters] : [],
        repositoryFilters: Array.isArray(normalizedInput.repositoryFilters)
          ? [...normalizedInput.repositoryFilters]
          : [],
        pollSeconds: Number(normalizedInput.pollSeconds) || getGitHubSettings().defaultPollSeconds || 120,
        reviewRoot: String(normalizedInput.reviewRoot || getGitHubSettings().reviewRoot || "").trim(),
      };
      let invalidated = false;
      await store.mutate(async (draft: AppState) => {
        if (windowId && callerWindowProfileId && getViewerProfileId(windowId) !== callerWindowProfileId) {
          throw new Error("The profile changed while saving the GitHub connection.");
        }
        const ghSettings = draft.settings.integrations.github;
        const index = ghSettings.connections.findIndex((item) => item.id === connectionId);
        const previous = ghSettings.connections[index];
        if (previous && (previous.profileId || "default") !== resolvedProfileId) {
          throw new Error("Cross-profile refused: the GitHub connection belongs to another profile.");
        }
        const sameAccount =
          sameHosts(previous) &&
          String(previous?.currentUserLogin || "").toLowerCase() ===
            normalizedConnection.currentUserLogin.toLowerCase();
        if (
          previous &&
          (!sameAccount ||
            previous.enabled !== normalizedConnection.enabled ||
            gitHubLookupConnectionScope(previous) !== gitHubLookupConnectionScope(normalizedConnection) ||
            credentialStore.getSecret(tokenRef) !== pat)
        ) {
          invalidateWorkspacePullRequests(draft, connectionId, resolvedProfileId);
          invalidated = true;
        }
        await credentialStore.setSecret(tokenRef, pat);
        ghSettings.reviewRoot = normalizedConnection.reviewRoot || ghSettings.reviewRoot;
        if (previous) {
          ghSettings.connections[index] = {
            ...normalizedConnection,
            ...(sameAccount && Array.isArray(previous.projects) && { projects: previous.projects }),
          };
        } else {
          ghSettings.connections.push(normalizedConnection);
        }
      });
      if (invalidated) {
        github.invalidateConnection?.(connectionId, resolvedProfileId);
        ctx.githubIssueReads?.removeConnection(connectionId);
      }
      broadcastState();
      // Pass the resolved profile so the inbox workspace lives on the same
      // profile as the connection (not just whatever profile happens to be
      // active in the UI right now).
      const ensuredWorkspace = await ensureGitHubWorkspace(resolvedProfileId);
      log.debug("saveGitHubConnection: ensured workspace", {
        connectionId,
        resolvedProfileId,
        workspaceId: ensuredWorkspace?.id,
        workspaceProfileId: ensuredWorkspace?.profileId,
      });
      await refreshGitHub();
      scheduleGitHubPolling();
      broadcastState();
      return { payload: getPayload(), verification };
    },
    async deleteGitHubConnection(connectionId: string, windowId?: string) {
      const callerProfileId = getViewerProfileId(windowId);
      let removedProfileId: string | undefined;
      await store.mutate(async (draft: AppState) => {
        const settings = draft.settings.integrations.github;
        const connection = settings.connections.find((item) => item.id === connectionId);
        if (!connection) return;
        const profileId = connection.profileId || "default";
        if (windowId && callerProfileId !== profileId) {
          throw new Error("Cross-profile refused: the GitHub connection belongs to another profile.");
        }
        if (connection.tokenRef) await credentialStore.deleteSecret(connection.tokenRef);
        settings.connections = settings.connections.filter((item) => item.id !== connectionId);
        invalidateWorkspacePullRequests(draft, connectionId, profileId);
        removedProfileId = profileId;
      });
      if (removedProfileId) {
        github.invalidateConnection?.(connectionId, removedProfileId);
        // The stored issue reads go with the connection, so a later connection with the same id starts empty.
        ctx.githubIssueReads?.removeConnection(connectionId);
      }
      broadcastState();
      await refreshGitHub();
      scheduleGitHubPolling();
      broadcastState();
      return getPayload();
    },
    async refreshGitHubState() {
      const activeWsId = getState().activeWorkspaceId;
      await refreshGit(activeWsId);
      await refreshGitHub();
      return getPayload();
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    queryGitHubAuditLog(filters: any = {}, phoneViewerId?: string) {
      return githubAuditLogStore.query(scopeAuditFilters(filters, phoneViewerId));
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getGitHubAuditStats(filters: any = {}, phoneViewerId?: string) {
      return githubAuditLogStore.getStats(scopeAuditFilters(filters, phoneViewerId));
    },
    async markGitHubPullRequestSeen(prKey: string, windowId?: string) {
      assertPrInViewerProfile(prKey, windowId);
      await github.markPullRequestSeen(prKey);
      return getPayload();
    },
    async openGitHubPullRequest(payload: unknown, windowId?: string) {
      assertPayloadPrKey(payload);
      const request = openPrSchema.parse(payload);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let result: any;
      try {
        const state = getState();
        const callerProfileId = getViewerProfileId(windowId) || "";
        result = await github.openReviewWorkspace({
          state,
          prKey: request.prKey,
          workspaceId: request.workspaceId,
          callerProfileId,
          forceReview: request.forceReview,
          ...(request.expectedNodeId && { expectedNodeId: request.expectedNodeId }),
          ...(request.expectedRestId !== undefined && { expectedRestId: request.expectedRestId }),
        });
      } catch (err) {
        const message = errorMessage(err);
        log.warn("openGitHubPullRequest failed", { prKey: request.prKey, err: message });
        throw new Error(message, { cause: err });
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await store.mutate((draft: any) => {
        const normalized = normalizeWorkspace(result.workspace);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const index = draft.workspaces.findIndex((ws: any) => ws.id === normalized.id);
        if (index >= 0) {
          // Re-opening an existing review workspace is navigation, not work,
          // and must not erase the stamp the workspace already carries.
          const priorWorkedAt = draft.workspaces[index]?.lastWorkedAt;
          if (priorWorkedAt) normalized.lastWorkedAt = priorWorkedAt;
          draft.workspaces[index] = normalized;
        } else {
          insertWorkspace(draft.workspaces, normalized, getViewerActiveWorkspaceId(windowId));
          // Creating a review workspace IS work (V2 plan allowlist).
          markWorkspaceWorked(draft, normalized.id);
        }
        draft.activeWorkspaceId = normalized.id;
        // Mirror only when the review workspace's profile matches the slot's.
        // See shared/runtime-provider-guards.ts#mirrorActivationIntoSlot for
        // the full cross-profile bug story.
        const mirrorResult = mirrorActivationIntoSlot(draft, windowId, normalized);
        if (mirrorResult && !mirrorResult.mirrored) {
          log.info("openGitHubPullRequest: skipping slot mirror (cross-profile)", {
            windowId,
            slotProfileId: mirrorResult.slotProfileId,
            workspaceProfileId: mirrorResult.workspaceProfileId,
          });
        }
      });
      // Remote viewer: activate the review in the CALLER's remote context —
      // desktop windows stay where they were.
      mirrorRemoteViewerWorkspace(windowId, result.workspace.id);
      await refreshGit(result.workspace.id);
      await github.markPullRequestSeen(request.prKey);
      await refreshGitHub();
      sessions.syncWithState(getState());
      ensureVisibleSession(result.workspace.id);
      broadcastState();
      return getPayload();
    },
    async commentGitHubPullRequest(payload: unknown, windowId?: string) {
      assertPayloadPrKey(payload);
      const comment = githubCommentSchema.parse(payload);
      assertPrInViewerProfile(comment.prKey, windowId);
      await github.addPullRequestComment({ ...comment, viewerProfileId: getViewerProfileId(windowId) });
      // Sending a review comment IS work, credited to the review workspace
      // this PR is checked out in — after the API call succeeded.
      await recordWorkForPr(comment.prKey, windowId);
      // The comment is published; the full sync is background work. Awaiting it
      // here could push a relay caller past the 30 s response limit. The sync
      // broadcasts the new comment when it lands ("updated").
      refreshGitHub().catch((error: unknown) => {
        log.warn("commentGitHubPullRequest: refresh after comment failed", {
          prKey: comment.prKey,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return getPayload();
    },
    async submitGitHubPullRequestReview(payload: unknown, windowId?: string) {
      assertPayloadPrKey(payload);
      const review = githubReviewSchema.parse(payload);
      assertPrInViewerProfile(review.prKey, windowId);
      await github.submitPullRequestReview({ ...review, viewerProfileId: getViewerProfileId(windowId) });
      await recordWorkForPr(review.prKey, windowId);
      // Background, like the comment above: the review is published.
      refreshGitHub().catch((error: unknown) => {
        log?.warn("submitGitHubPullRequestReview: refresh after review failed", {
          prKey: review.prKey,
          error: errorMessage(error),
        });
      });
      return getPayload();
    },
    async getGitHubActionsCatalog(
      payload: GitHubActionsCatalogRequest,
      windowId?: string,
    ): Promise<GitHubActionsCatalogResult> {
      const request = gitHubActionsCatalogSchema.parse(payload);
      const { connection, token, assertCurrent } = getScopedActionsConnection(request, windowId);
      const result = await readGitHub({ connection, token }, () =>
        github.getActionsCatalog(connection, token, request),
      );
      assertCurrent();
      return result;
    },

    async runGitHubActionsCommand(
      payload: GitHubActionsCommandRequest,
      windowId?: string,
      source?: "mobile",
    ): Promise<GitHubActionsCommandResult> {
      const request = gitHubActionsCommandSchema.parse(payload);
      const profileId = getViewerProfileId(windowId);
      const operations = ctx.operations;
      // A phone may rerun or cancel an existing run; starting a workflow stays on the desktop.
      if (source === "mobile") {
        if (request.action === "dispatch") throw new Error("Start GitHub workflows from the desktop.");
        if (!windowId?.startsWith("remote:") || !profileId || !operations) {
          throw new Error("Changing an Actions run from a phone requires a mobile session bound to a profile.");
        }
      } else if (!windowId || windowId.startsWith("remote:") || !profileId || !operations) {
        throw new Error("Changing an Actions run requires a local desktop window.");
      }
      const {
        connection,
        token,
        assertCurrent: assertConnectionCurrent,
      } = getScopedActionsConnection(request, windowId);
      const assertCurrent = () => {
        assertConnectionCurrent();
      };
      const observeFailure = observeGitHubAuthenticationFailure({ connection, token });
      const expiry = Date.now();
      for (const [id, preview] of rerunPreviews) if (preview.expiresAt <= expiry) rerunPreviews.delete(id);
      const preview = rerunPreviews.get(windowId);
      if (request.confirmation && preview?.id !== request.confirmation) {
        throw new Error("The confirmation expired. Open the Actions preview again.");
      }
      const plan: Awaited<ReturnType<ReturnType<typeof createGitHubApi>["prepareActionsCommand"]>> = await readGitHub(
        { connection, token },
        () => github.prepareActionsCommand(connection, token, request),
      );
      assertCurrent();
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify([
            profileId,
            request.connectionId,
            gitHubLookupConnectionScope(connection),
            token,
            plan.apiBase,
            plan.repositoryId,
            plan.target,
            "body" in plan ? plan.body : undefined,
            plan.workflowRevision,
            plan.accountId,
          ]),
        )
        .digest("hex");
      if (!preview || !request.confirmation) {
        const confirmation = randomUUID();
        rerunPreviews.set(windowId, { id: confirmation, fingerprint, expiresAt: Date.now() + 120_000 });
        return { kind: "preview", target: plan.target, confirmation };
      }
      if (
        preview.expiresAt <= Date.now() ||
        rerunPreviews.get(windowId) !== preview ||
        preview.fingerprint !== fingerprint
      ) {
        throw new Error("The GitHub Actions target changed. Open the Actions preview again.");
      }

      const identity =
        plan.target.action === "dispatch"
          ? [plan.apiBase, plan.repositoryId, "dispatch", request.confirmation]
          : [plan.apiBase, plan.repositoryId, plan.target.runId, plan.target.attempt];
      if (request.action === "cancel-run") identity.push("cancel-run");
      // All rerun variants compete for the same next attempt, including existing failed-jobs records.
      const idempotencyKey = JSON.stringify(identity);
      const previous = operations.findByKey(profileId, "github-actions", idempotencyKey);
      if (previous?.result?.kind === "stale" && previous.intent.confirmation !== request.confirmation) {
        // A fresh confirmation may replace a stale preflight that never sent a POST.
        await operations.discard(previous.operationId, profileId);
      }
      const { record, replayed } = await operations.accept(
        {
          kind: "github-actions-command",
          profileId,
          originWorkspaceId: "github-actions",
          idempotencyKey,
          inputHash: idempotencyKey,
          initialStep: request.action,
          intent: { ...plan.target, confirmation: request.confirmation },
        },
        () =>
          plan.submit(() => {
            if (getViewerProfileId(windowId) !== profileId) throw new Error("The GitHub viewer changed.");
            assertCurrent();
            if (preview.expiresAt <= Date.now() || rerunPreviews.get(windowId) !== preview) {
              throw new Error("The confirmation expired. Open the Actions preview again.");
            }
          }, observeFailure),
      );
      // A phone's request is cut off after 30 s, so it gets the operation at once and reads the outcome from the state.
      if (!replayed && source !== "mobile") await operations.waitForCompletion(record.operationId);
      const originalAction = record.intent.action ?? "rerun-failed-jobs";
      const originalJobId = (record.intent.job as { id?: number } | undefined)?.id;
      if (originalAction !== request.action || originalJobId !== ("jobId" in request ? request.jobId : undefined))
        return { kind: "already-requested" };
      const kind = record.result?.kind;
      if (kind === "accepted") {
        const runId = record.result?.runId;
        return typeof runId === "number" ? { kind, runId } : { kind };
      }
      if (kind === "observed" || kind === "rejected" || kind === "stale") return { kind };
      if (!operations.isRunning(record.operationId)) return { kind: "uncertain" };
      return { kind: "pending", ...(source === "mobile" && { operationId: record.operationId }) };
    },

    async getGitHubActionsJobLog(
      payload: GitHubActionsJobLogRequest,
      windowId?: string,
      signal?: AbortSignal,
    ): Promise<GitHubActionsJobLog> {
      const request = gitHubActionsJobLogSchema.parse(payload);
      const { connection, token, assertCurrent } = getScopedActionsConnection(request, windowId);
      const result = await readGitHub({ connection, token }, () =>
        github.getActionsJobLog(connection, token, request, signal),
      );
      signal?.throwIfAborted();
      assertCurrent();
      return result;
    },

    searchGitHubPullRequests: pullRequestHandlers.api.searchGitHubPullRequests,

    listGitHubClosedPullRequests: pullRequestHandlers.api.listGitHubClosedPullRequests,

    changeGitHubWorkspacePullRequest: pullRequestHandlers.api.changeGitHubWorkspacePullRequest,
    lookupGitHubPullRequest: pullRequestHandlers.api.lookupGitHubPullRequest,

    retryGitHubStackRegistration: pullRequestHandlers.api.retryGitHubStackRegistration,

    setGitHubPullRequestFollow: pullRequestHandlers.api.setGitHubPullRequestFollow,
    githubDevelopmentSource: issueHandlers.githubDevelopmentSource,
    manageGitHubProject: issueHandlers.api.manageGitHubProject,
    getGitHubProjectBoard: issueHandlers.api.getGitHubProjectBoard,
    setGitHubProjectCardField: issueHandlers.api.setGitHubProjectCardField,
    updateGitHubIssue: issueHandlers.api.updateGitHubIssue,
    setGitHubIssueStatus: issueHandlers.api.setGitHubIssueStatus,
    createGitHubIssue: issueHandlers.api.createGitHubIssue,
    getGitHubCliStatus: issueHandlers.api.getGitHubCliStatus,
    addGitHubIssueAttachments: issueHandlers.api.addGitHubIssueAttachments,
    getGitHubIssueAttachment: issueHandlers.api.getGitHubIssueAttachment,
    linkGitHubIssue: issueHandlers.api.linkGitHubIssue,
    unlinkGitHubIssue: issueHandlers.api.unlinkGitHubIssue,
    searchGitHubIssues: issueHandlers.api.searchGitHubIssues,
    githubIssueFilterOptions: issueHandlers.api.githubIssueFilterOptions,
    setGitHubFileViewed: issueHandlers.api.setGitHubFileViewed,
    setGitHubCommentReaction: issueHandlers.api.setGitHubCommentReaction,
    setGitHubReviewThreadResolved: issueHandlers.api.setGitHubReviewThreadResolved,
    getGitHubReviewHistory: issueHandlers.api.getGitHubReviewHistory,
    async getGitHubCheckDetail(
      payload: GitHubCheckDetailRequest,
      windowId?: string,
      signal?: AbortSignal,
    ): Promise<GitHubCheckDetail> {
      const {
        prKey,
        checkRunId,
        expectedHeadSha,
        includeLog = false,
        comparePrevious,
        annotationPage,
      } = githubCheckDetailSchema.parse(payload);
      assertPrInViewerProfile(prKey, windowId);
      const detail = await github.getCheckDetail(
        prKey,
        checkRunId,
        expectedHeadSha,
        includeLog,
        signal,
        comparePrevious,
        annotationPage,
        getViewerProfileId(windowId),
      );
      assertPrInViewerProfile(prKey, windowId);
      return detail;
    },
    async rerunGitHubCheck(prKey: string, checkItem: unknown, windowId?: string) {
      assertPayloadPrKey({ prKey });
      const request = rerunCheckSchema.parse({ prKey, checkItem });
      assertPrInViewerProfile(request.prKey, windowId);
      await github.rerunCheck(request.prKey, request.checkItem, getViewerProfileId(windowId));
      broadcastState();
      return getPayload();
    },
    githubListRemoteBranches: pullRequestHandlers.api.githubListRemoteBranches,
    githubUpdatePullRequestLabels: pullRequestHandlers.api.githubUpdatePullRequestLabels,
    githubUpdatePullRequestAssignees: pullRequestHandlers.api.githubUpdatePullRequestAssignees,
    githubRequestPullRequestReviewer: pullRequestHandlers.api.githubRequestPullRequestReviewer,
    githubGetPullRequestTemplate: pullRequestHandlers.api.githubGetPullRequestTemplate,
    previewGitHubStackBase: pullRequestHandlers.api.previewGitHubStackBase,
    githubCreatePullRequest: pullRequestHandlers.api.githubCreatePullRequest,
    agentListRepositories: pullRequestHandlers.api.agentListRepositories,
    agentResolveDevelopmentTarget: agentToolHandlers.api.agentResolveDevelopmentTarget,
    agentGetPullRequest: agentToolHandlers.api.agentGetPullRequest,
    agentCommentPullRequest: agentToolHandlers.api.agentCommentPullRequest,
    agentPullRequestAction: agentToolHandlers.api.agentPullRequestAction,
    agentUpdatePullRequest: agentToolHandlers.api.agentUpdatePullRequest,
    agentCreatePullRequest: agentToolHandlers.api.agentCreatePullRequest,
    githubQuickFixListRepos: agentToolHandlers.api.githubQuickFixListRepos,
    githubQuickFixListBranches: agentToolHandlers.api.githubQuickFixListBranches,
    githubQuickFixCreateWorkspace: quickFixHandlers.api.githubQuickFixCreateWorkspace,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async githubQuickFixCreate(payload: any = {}, windowId?: string) {
      await handlers.githubQuickFixCreateWorkspace(payload, windowId);
      return getPayload();
    },
  };
  return handlers;
}
