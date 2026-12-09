import { randomUUID } from "node:crypto";
import { markWorkspaceWorked, type AcceptedQuickFixContext } from "./runtime-utils.js";
import { normalizeWorkspace } from "./default-state.js";
import { holdAgentTabs } from "../shared/jira-development.js";
import { carryOverPrePrBaseline } from "../shared/review-source-identity.js";
import { insertWorkspace } from "./workspace-order.js";
import { ClientRequestError } from "./shared/client-request-error.js";
import { errorMessage } from "../shared/error-message.js";
import { connectionSecretRef, findOwnedConnection } from "./shared/connection-secret.js";
import { assertPrKeyBelongsToProvider, trimTrailingSlash } from "./shared/provider-utils.js";
import {
  resolveRootPath as resolveRootPathShared,
  assertPrInViewerProfile as assertPrInViewerProfileShared,
  mirrorActivationIntoSlot,
  providerGuardDescriptor,
  resolveReviewWorkTarget,
} from "./shared/runtime-provider-guards.js";
import {
  GITLAB_DEFAULT_HOST_URL,
  createPullRequestKey,
  deriveApiBaseUrl,
  normalizeConnectionInput,
} from "./gitlab-utils.js";
import type { WorkspaceState, AppState } from "../shared/types/state.js";
import { REVIEW_PROVIDERS, REVIEW_PROVIDER_IDS } from "../shared/review-providers.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyManager = any;

interface GitLabHandlerCtx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  log: any;
  getState: () => AppState;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  store: any;
  gitlab: AnyManager;
  git: AnyManager;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sessions: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  credentialStore: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  gitlabAuditLogStore: any;
  /** The tracked-review store every provider shares (azure-review.json). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  azureReviewStore: any;
  getPayload: () => unknown;
  broadcastState: () => void;
  refreshGitLab: () => Promise<unknown>;
  refreshGit: (workspaceId?: string | null) => Promise<void>;
  /** Makes GitManager know a workspace created outside a renderer activation, so its snapshot is kept. */
  registerGitWorkspaces: () => Promise<void>;
  ensureGitLabWorkspace: (profileId?: string) => Promise<WorkspaceState>;
  ensureVisibleSession: (workspaceId?: string) => string | null;
  scheduleGitLabPolling: () => void;
  resolveGitWorkspace: (workspaceId?: string, projectId?: string) => WorkspaceState;
  resolveGitRootPath: (workspace: WorkspaceState, rawRootPath: string) => string | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getGitLabSettings: (state?: AppState) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getGitLabConnections: (state?: AppState) => any[];
  /** Viewer-aware profile resolution — accepts window slot ids and remote viewer ids. */
  getViewerProfileId: (viewerId?: string) => string | null;
  getViewerActiveWorkspaceId: (viewerId?: string) => string;
  /** Mirror an activation into a remote viewer's context (no-op for desktop ids). */
  mirrorRemoteViewerWorkspace: (viewerId: string | undefined, workspaceId: string) => void;
  /** Stamp `lastWorkedAt` after an allowlisted user action succeeded. */
  recordWorkspaceWork: (workspaceId: string, viewerId?: string) => Promise<void>;
  jiraResolveWorkItem?: (
    ref: { connectionId: string; issueId: string; issueKey: string },
    viewerId?: string,
  ) => Promise<NonNullable<WorkspaceState["workItems"]>[number]>;
}

/**
 * Factory for GitLab API handlers. Mirrors runtime-github-handlers.ts (same profile guards, the same secret
 * handling), plus what GitLab adds: resolvable discussions, review decisions, job logs and opening a merge
 * request by URL or `group/project!iid`.
 */
export function createGitLabHandlers(ctx: GitLabHandlerCtx) {
  const {
    log,
    getState,
    store,
    gitlab,
    git,
    sessions,
    credentialStore,
    gitlabAuditLogStore,
    azureReviewStore,
    getPayload,
    broadcastState,
    refreshGitLab,
    refreshGit,
    registerGitWorkspaces,
    ensureGitLabWorkspace,
    ensureVisibleSession,
    scheduleGitLabPolling,
    resolveGitWorkspace,
    resolveGitRootPath,
    getGitLabSettings,
    getGitLabConnections,
    getViewerProfileId,
    getViewerActiveWorkspaceId,
    mirrorRemoteViewerWorkspace,
    recordWorkspaceWork,
  } = ctx;
  const guard = providerGuardDescriptor("gitlab");
  const resolveQuickFixWorkItem = (
    ref: { connectionId: string; issueId: string; issueKey: string },
    windowId?: string,
  ) => {
    if (!ctx.jiraResolveWorkItem) throw new Error("Linking a Jira issue is not available here.");
    return ctx.jiraResolveWorkItem(ref, windowId);
  };

  function resolveRootPath(workspace: WorkspaceState, rawRootPath: string): string {
    return resolveRootPathShared(resolveGitRootPath, workspace, rawRootPath);
  }

  /**
   * Credit a successful review action to the workspace it belongs to: the review workspace this MR is checked out
   * in, or — when there is none and the viewer is acting from this profile's own GitLab inbox — that inbox.
   * Symmetric with the GitHub and Azure handlers; see `resolveReviewWorkTarget`.
   */
  async function recordWorkForPr(prKey: string, windowId?: string): Promise<void> {
    const target = resolveReviewWorkTarget(
      { getState, getPayload, getViewerActiveWorkspaceId, getViewerProfileId },
      guard,
      prKey,
      windowId,
    );
    if (target) await recordWorkspaceWork(target, windowId);
  }

  /**
   * Refuse a per-MR mutation (mark-seen / comment / thread / decision / rerun) when the MR does not belong to the
   * calling VIEWER's profile; a thin delegate of shared/runtime-provider-guards.ts#assertPrInViewerProfile pinned
   * to the "gitlab" payload slice.
   */
  function assertPrInViewerProfile(prKey: string, windowId?: string): void {
    // First, so an older client driving another provider's review through the GitLab routes fails before any lookup.
    assertPrKeyBelongsToProvider("gitlab", prKey, getState());
    // Fail closed: a viewer with a profile may act only on an MR the snapshot attributes to that profile.
    assertPrInViewerProfileShared({ getPayload, getViewerProfileId }, guard.snapshotKey, prKey, windowId, {
      requireKnown: true,
    });
  }

  /** True when any OTHER registered provider already owns a connection with this id (registry-driven). */
  function idUsedByOtherProvider(connectionId: string): boolean {
    const integrations = (getState().settings?.integrations || {}) as unknown as Record<
      string,
      { connections?: Array<{ id?: string }> } | undefined
    >;
    return REVIEW_PROVIDER_IDS.some(
      (id) =>
        id !== "gitlab" &&
        // eslint-disable-next-line security/detect-object-injection -- registry-derived key
        (integrations[REVIEW_PROVIDERS[id].settingsKey]?.connections || []).some((c) => c.id === connectionId),
    );
  }

  /**
   * Refuse a connection id outside the calling viewer's profile before the manager reads its token. Fails closed
   * for a caller with a profile and an unknown id; a caller without a viewer (desktop IPC) is not narrowed.
   */
  function assertConnectionInCallerProfile(connectionId: unknown, windowId?: string): void {
    const callerProfileId = callerProfileOf(windowId);
    if (!callerProfileId) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const connection = (getGitLabSettings().connections || []).find((c: any) => c.id === connectionId);
    if (!connection || (connection.profileId || "default") !== callerProfileId) {
      throw new Error(
        `Cross-profile refused: GitLab connection ${String(connectionId)} is not in profile ${callerProfileId}.`,
      );
    }
  }

  /** The profile a mutation acts for; empty for a caller without a window (in-process / desktop IPC without slot). */
  function callerProfileOf(windowId?: string): string {
    return getViewerProfileId(windowId) || "";
  }

  /**
   * The audit rows a viewer may read are those of ITS profile's connections. A caller with no viewer (desktop IPC
   * without a window) is not narrowed; a viewer naming another profile's connection is refused.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function scopeAuditFilters(filters: any, windowId?: string): any {
    const callerProfileId = callerProfileOf(windowId);
    if (!callerProfileId) return filters;
    const ids: string[] = (getGitLabSettings().connections || [])
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((c: any) => (c.profileId || "default") === callerProfileId)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((c: any) => String(c.id));
    if (filters?.connectionId && !ids.includes(String(filters.connectionId))) {
      throw new Error(
        `Cross-profile refused: GitLab connection ${String(filters.connectionId)} is not in profile ${callerProfileId}.`,
      );
    }
    return { ...filters, connectionIds: ids };
  }

  let gitlabRefreshInFlight: Promise<unknown> | null = null;

  const handlers = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async verifyGitLabConnection(connection: any) {
      return gitlab.verifyConnection(connection);
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async saveGitLabConnection(connection: any, windowId?: string) {
      const normalizedInput = normalizeConnectionInput(connection);
      const connectionId = String(normalizedInput.id || `gl-${randomUUID()}`);
      // The secret ref is derived from the id, never taken from the request (shared/connection-secret.ts). An edit
      // that sends no PAT may reuse the stored one only while the host it is sent to is unchanged.
      const callerWindowProfileId = callerProfileOf(windowId);
      // A caller-chosen id must not land on another provider's connection: `cred:<id>` would overwrite its token.
      if (normalizedInput.id && idUsedByOtherProvider(connectionId)) {
        throw new ClientRequestError(`Connection id ${connectionId} is already used by another integration.`);
      }
      const existingConnection = findOwnedConnection(
        getGitLabConnections(getState()),
        connectionId,
        callerWindowProfileId,
      );
      const tokenRef = connectionSecretRef(connectionId);
      const hostsUnchanged =
        Boolean(existingConnection) &&
        trimTrailingSlash(existingConnection.hostUrl || GITLAB_DEFAULT_HOST_URL) ===
          trimTrailingSlash(normalizedInput.hostUrl || GITLAB_DEFAULT_HOST_URL) &&
        trimTrailingSlash(existingConnection.apiBaseUrl || deriveApiBaseUrl(existingConnection.hostUrl)) ===
          trimTrailingSlash(normalizedInput.apiBaseUrl || deriveApiBaseUrl(normalizedInput.hostUrl));
      const pat = String(connection.pat || "").trim() || (hostsUnchanged ? credentialStore.getSecret(tokenRef) : "");
      if (!pat) {
        throw new ClientRequestError(
          "A PAT is required: the stored one is reused only while the host is unchanged, so enter the PAT again.",
        );
      }
      const verification = await gitlab.verifyConnection({ ...normalizedInput, id: connectionId, pat });
      // Same cross-profile guard as GitHub/Azure, viewer-aware (window slot ids and remote viewer ids), no
      // windowSlots[0] fallback.
      if (callerWindowProfileId && connection.profileId && connection.profileId !== callerWindowProfileId) {
        throw new Error(
          `Cross-profile refused: saveGitLabConnection payload targets profile ${connection.profileId}, window ${windowId} is bound to ${callerWindowProfileId}.`,
        );
      }
      const resolvedProfileId = connection.profileId || callerWindowProfileId || "default";
      log.debug("saveGitLabConnection: profile resolution", {
        connectionId,
        incomingProfileId: connection.profileId || null,
        callerProfileId: callerWindowProfileId || null,
        resolvedProfileId,
      });
      const normalizedConnection = {
        id: connectionId,
        label: String(normalizedInput.label || connectionId).trim(),
        hostUrl: String(normalizedInput.hostUrl || GITLAB_DEFAULT_HOST_URL)
          .trim()
          .replace(/\/+$/, ""),
        apiBaseUrl: normalizedInput.apiBaseUrl || deriveApiBaseUrl(normalizedInput.hostUrl),
        ...(normalizedInput.sshHost ? { sshHost: normalizedInput.sshHost } : {}),
        currentUserId: verification.userId || "",
        currentUserLogin: verification.login || normalizedInput.currentUserLogin || "",
        currentUserName: verification.name || "",
        isBot: verification.isBot === true,
        tokenRef,
        enabled: normalizedInput.enabled !== false,
        profileId: resolvedProfileId,
        projectFilters: [...normalizedInput.projectFilters],
        pollSeconds: Number(normalizedInput.pollSeconds) || getGitLabSettings().defaultPollSeconds || 120,
        reviewRoot: String(normalizedInput.reviewRoot || getGitLabSettings().reviewRoot || "").trim(),
        server: verification.server,
        ...(verification.token ? { token: verification.token } : {}),
        capabilities: verification.capabilities,
      };
      await credentialStore.setSecret(tokenRef, pat);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await store.mutate((draft: any) => {
        const glSettings = draft.settings.integrations.gitlab;
        glSettings.reviewRoot = normalizedConnection.reviewRoot || glSettings.reviewRoot;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const index = glSettings.connections.findIndex((c: any) => c.id === connectionId);
        if (index >= 0) {
          glSettings.connections[index] = normalizedConnection;
        } else {
          glSettings.connections.push(normalizedConnection);
        }
      });
      // The inbox workspace lives on the profile of the connection, not whichever profile the UI shows right now.
      const ensuredWorkspace = await ensureGitLabWorkspace(resolvedProfileId);
      log.debug("saveGitLabConnection: ensured workspace", {
        connectionId,
        resolvedProfileId,
        workspaceId: ensuredWorkspace?.id,
        workspaceProfileId: ensuredWorkspace?.profileId,
      });
      await refreshGitLab();
      scheduleGitLabPolling();
      broadcastState();
      return { payload: getPayload(), verification };
    },
    async deleteGitLabConnection(connectionId: string, windowId?: string) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const connection = getGitLabConnections().find((c: any) => c.id === connectionId);
      // Cross-profile refuse — see deleteAzureConnection for the rationale.
      if (windowId && connection) {
        const callerProfileId = callerProfileOf(windowId);
        const connProfileId = (connection as { profileId?: string }).profileId || "default";
        if (callerProfileId && callerProfileId !== connProfileId) {
          throw new Error(
            `Cross-profile refused: connection ${connectionId} is in profile ${connProfileId}, window ${windowId} is bound to ${callerProfileId}.`,
          );
        }
      }
      if (connection?.tokenRef) {
        await credentialStore.deleteSecret(connection.tokenRef);
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await store.mutate((draft: any) => {
        draft.settings.integrations.gitlab.connections = draft.settings.integrations.gitlab.connections.filter(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (c: any) => c.id !== connectionId,
        );
      });
      await refreshGitLab();
      scheduleGitLabPolling();
      broadcastState();
      return getPayload();
    },
    async refreshGitLabState() {
      // The remote /api/gitlab/refresh route calls this directly (only the desktop IPC path dedups through
      // withOperationPromise), so overlapping callers share one poll instead of stacking git + GitLab polls that
      // would outlive the relay's 30 s limit.
      if (gitlabRefreshInFlight) return gitlabRefreshInFlight;
      gitlabRefreshInFlight = (async () => {
        const activeWsId = getState().activeWorkspaceId;
        await refreshGit(activeWsId);
        await refreshGitLab();
        return getPayload();
      })();
      try {
        return await gitlabRefreshInFlight;
      } finally {
        gitlabRefreshInFlight = null;
      }
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    queryGitLabAuditLog(filters: any = {}, windowId?: string) {
      return gitlabAuditLogStore.query(scopeAuditFilters(filters, windowId));
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getGitLabAuditStats(filters: any = {}, windowId?: string) {
      return gitlabAuditLogStore.getStats(scopeAuditFilters(filters, windowId));
    },
    async markGitLabPullRequestSeen(prKey: string, windowId?: string) {
      assertPrInViewerProfile(prKey, windowId);
      await gitlab.markPullRequestSeen(prKey);
      return getPayload();
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async openGitLabPullRequest(payload: any, windowId?: string) {
      assertPrKeyBelongsToProvider("gitlab", payload?.prKey, getState());
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let result: any;
      try {
        const state = getState();
        result = await gitlab.openReviewWorkspace({
          state,
          prKey: payload.prKey,
          workspaceId: payload.workspaceId || "",
          callerProfileId: callerProfileOf(windowId),
          forceReview: payload.forceReview === true,
        });
      } catch (err) {
        const message = errorMessage(err);
        log.warn("openGitLabPullRequest failed", { prKey: payload.prKey, err: message });
        throw new Error(message, { cause: err });
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await store.mutate((draft: any) => {
        const normalized = normalizeWorkspace(result.workspace);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const index = draft.workspaces.findIndex((ws: any) => ws.id === normalized.id);
        if (index >= 0) {
          // Re-opening an existing review workspace is navigation, not work, and must not erase its stamp.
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
        const mirrorResult = mirrorActivationIntoSlot(draft, windowId, normalized);
        if (mirrorResult && !mirrorResult.mirrored) {
          log.info("openGitLabPullRequest: skipping slot mirror (cross-profile)", {
            windowId,
            slotProfileId: mirrorResult.slotProfileId,
            workspaceProfileId: mirrorResult.workspaceProfileId,
          });
        }
      });
      // Remote viewer: activate the review in the CALLER's remote context — desktop windows stay where they were.
      mirrorRemoteViewerWorkspace(windowId, result.workspace.id);
      await refreshGit(result.workspace.id);
      await gitlab.markPullRequestSeen(payload.prKey);
      await refreshGitLab();
      sessions.syncWithState(getState());
      ensureVisibleSession(result.workspace.id);
      broadcastState();
      return getPayload();
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async openGitLabPullRequestByReference(payload: any, windowId?: string) {
      // The merge request is looked up with the CALLER's profile connections only (profile filter first).
      const callerProfileId = callerProfileOf(windowId) || "default";
      const resolved = await gitlab.resolveMergeRequestByReference(
        {
          connectionId: payload.connectionId || undefined,
          profileId: callerProfileId,
          connections: getGitLabSettings().connections || [],
        },
        payload.reference,
      );
      return handlers.openGitLabPullRequest(
        { prKey: resolved.prKey, workspaceId: payload.workspaceId, forceReview: payload.forceReview },
        windowId,
      );
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async commentGitLabPullRequest(payload: any, windowId?: string) {
      assertPrInViewerProfile(payload?.prKey, windowId);
      await gitlab.addPullRequestComment({ ...payload, callerProfileId: callerProfileOf(windowId) });
      // Sending a review comment IS work, credited to the review workspace this MR is checked out in.
      await recordWorkForPr(payload?.prKey, windowId);
      await refreshGitLab();
      return getPayload();
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async updateGitLabThreadStatus(payload: any, windowId?: string) {
      assertPrInViewerProfile(payload?.prKey, windowId);
      await gitlab.updateThreadStatus({ ...payload, callerProfileId: callerProfileOf(windowId) });
      await recordWorkForPr(payload?.prKey, windowId);
      await refreshGitLab();
      return getPayload();
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async setGitLabReviewDecision(payload: any, windowId?: string) {
      assertPrInViewerProfile(payload?.prKey, windowId);
      await gitlab.setReviewDecision({ ...payload, callerProfileId: callerProfileOf(windowId) });
      await recordWorkForPr(payload?.prKey, windowId);
      await refreshGitLab();
      return getPayload();
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async rerunGitLabCheck(prKey: string, checkItem: any, windowId?: string) {
      assertPrInViewerProfile(prKey, windowId);
      await gitlab.rerunCheck(prKey, checkItem, { callerProfileId: callerProfileOf(windowId) });
      broadcastState();
      return getPayload();
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async cancelGitLabCheck(prKey: string, checkItem: any, windowId?: string) {
      assertPrInViewerProfile(prKey, windowId);
      await gitlab.cancelCheck(prKey, checkItem, { callerProfileId: callerProfileOf(windowId) });
      broadcastState();
      return getPayload();
    },
    /**
     * The tail of one job's log, on demand. Validated before any request leaves; the text is returned to the caller
     * only — never audited, logged, stored in the payload or broadcast.
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    readGitLabJobLog(payload: any = {}, windowId?: string) {
      if (typeof payload.prKey !== "string" || !payload.prKey) throw new ClientRequestError("prKey is required.");
      assertPrInViewerProfile(payload.prKey, windowId);
      if (!Number.isSafeInteger(payload.jobId) || payload.jobId < 1)
        throw new ClientRequestError("jobId must be a positive integer.");
      return gitlab.readJobLog(
        payload.prKey,
        { jobId: payload.jobId, ...(payload.projectId ? { projectId: payload.projectId } : {}) },
        { ...(payload.maxBytes ? { maxBytes: payload.maxBytes } : {}), callerProfileId: callerProfileOf(windowId) },
      );
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async gitlabListRemoteBranches(payload: any, windowId?: string) {
      const workspace = resolveGitWorkspace(payload.workspaceId);
      // The renderer sends the connection it matched from the remote URL; a plain workspace has none of its own.
      const connectionId =
        (typeof payload.connectionId === "string" ? payload.connectionId : "") ||
        workspace.connectionId ||
        workspace.review?.connectionId ||
        workspace.quickfix?.connectionId ||
        "";
      if (!connectionId) throw new Error("No GitLab connection associated with this workspace.");
      assertConnectionInCallerProfile(connectionId, windowId);
      const rootPath = resolveRootPath(workspace, payload.rootPath);
      const snapshot = git.getSnapshot(workspace.id, rootPath);
      const remoteUrl = snapshot?.remotes?.origin || "";
      if (!remoteUrl) throw new Error("Cannot determine the GitLab project from the remote URL.");
      // A fork's merge request targets the upstream project: its branches are the ones to list.
      const targetProjectId = payload.targetProjectId ? Number(payload.targetProjectId) : 0;
      if (payload.targetProjectId && !Number.isSafeInteger(targetProjectId))
        throw new ClientRequestError("targetProjectId must be a numeric GitLab project id.");
      const project = await gitlab.resolveProject(remoteUrl, {
        connectionId,
        profileId: workspace.profileId || "default",
      });
      const branches = await gitlab.listRemoteBranches(connectionId, targetProjectId || project.projectId);
      return { branches };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async gitlabCreatePullRequest(payload: any = {}, windowId?: string) {
      const workspace = resolveGitWorkspace(payload.workspaceId);
      // The renderer sends the connection it matched from the remote URL; a plain workspace has none of its own.
      const connectionId =
        (typeof payload.connectionId === "string" ? payload.connectionId : "") ||
        workspace.connectionId ||
        workspace.review?.connectionId ||
        workspace.quickfix?.connectionId ||
        "";
      if (!connectionId) throw new Error("No GitLab connection associated with this workspace.");
      assertConnectionInCallerProfile(connectionId, windowId);
      const rootPath = resolveRootPath(workspace, payload.rootPath);
      const snapshot = git.getSnapshot(workspace.id, rootPath);
      if (!snapshot?.available) throw new Error("Git workspace is unavailable.");
      const remoteUrl = snapshot.remotes?.origin || "";
      if (!remoteUrl) throw new Error("Cannot determine the GitLab project from the remote URL.");
      const project = await gitlab.resolveProject(remoteUrl, {
        connectionId,
        profileId: workspace.profileId || "default",
      });
      const sourceBranch = payload.sourceBranch || snapshot.branch;
      const targetProjectId = payload.targetProjectId ? Number(payload.targetProjectId) : undefined;
      if (payload.targetProjectId && !Number.isSafeInteger(targetProjectId))
        throw new ClientRequestError("targetProjectId must be a numeric GitLab project id.");
      const result = await gitlab.createPullRequestForWorkspace({
        connectionId,
        projectId: project.projectId,
        ...(targetProjectId ? { targetProjectId } : {}),
        sourceBranch,
        targetBranch: payload.targetBranch,
        title: payload.title,
        description: payload.description || "",
        isDraft: payload.isDraft || false,
        // Owner profile is the WORKSPACE's — the manager refuses connections from other profiles.
        workspaceProfileId: workspace.profileId || "default",
      });

      if (workspace.quickfix && result.pullRequestNumber) {
        const prKey = createPullRequestKey(connectionId, result.projectId, result.pullRequestNumber);
        // The MR lives in the TARGET project (`result.projectId`); the checkout's own project (`project`) is the fork
        // when they differ. Never pair one project's id with the other's path.
        const crossProject = Number(result.projectId) !== Number(project.projectId);
        const sourcePath = String(project.projectPath || "");
        const projectPath = crossProject ? result.projectPath || `project ${result.projectId}` : sourcePath;
        const repository = {
          id: String(result.projectId),
          projectId: result.projectId,
          owner: projectPath.includes("/") ? projectPath.slice(0, projectPath.lastIndexOf("/")) : "",
          name: projectPath.split("/").pop() || projectPath,
          fullName: projectPath,
          // The checkout's remote is the fork's; the target's URL is filled by the next poll.
          remoteUrl: crossProject ? "" : remoteUrl,
        };
        const sourceRepository = crossProject
          ? {
              id: String(project.projectId),
              name: sourcePath.split("/").pop() || sourcePath,
              fullName: sourcePath,
              remoteUrl,
              sameAsTarget: false,
              canPush: true,
            }
          : null;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await store.mutate((draft: any) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const ws = draft.workspaces.find((w: any) => w.id === workspace.id);
          if (ws) {
            ws.name = `${projectPath} MR !${result.pullRequestNumber}`;
            const promoted = {
              ...(ws.review || {}),
              provider: "gitlab",
              prKey,
              connectionId,
              hostUrl: ws.review?.hostUrl || "",
              parentWorkspaceId: ws.review?.parentWorkspaceId || ws.quickfix?.parentWorkspaceId || "",
              repository,
              ...(sourceRepository ? { sourceRepository } : {}),
              pullRequest: {
                id: result.pullRequestNumber,
                number: result.pullRequestNumber,
                iid: result.pullRequestNumber,
                title: result.title || payload.title || "",
                state: "open",
                draft: payload.isDraft === true,
                url: result.url || "",
                webUrl: result.url || "",
                sourceRefName: sourceBranch,
                targetRefName: payload.targetBranch,
              },
              role: "author",
              checkout: ws.review?.checkout || {
                mode: "managed-worktree",
                rootPath: rootPath || workspace.cwd,
                cacheRepoPath: "",
              },
            };
            const sourceBaselineSha = carryOverPrePrBaseline(ws, promoted);
            ws.review = sourceBaselineSha ? { ...promoted, sourceBaselineSha } : promoted;
            ws.quickfix = null;
          }
        });
        await azureReviewStore.upsertTrackedPullRequest(prKey, {
          reviewWorkspaceId: workspace.id,
          lastSeenActivityAt: new Date().toISOString(),
        });
        gitlab.seedPullRequestSummary(prKey, {
          connectionId,
          prKey,
          repository,
          pullRequest: {
            id: result.pullRequestNumber,
            number: result.pullRequestNumber,
            iid: result.pullRequestNumber,
            title: result.title || payload.title || "",
            state: "open",
            draft: payload.isDraft === true,
            url: result.url || "",
            webUrl: result.url || "",
            headSha: "",
            sourceRefName: sourceBranch,
            targetRefName: payload.targetBranch,
          },
          role: "author",
          reviewWorkspaceId: workspace.id,
          lastRemoteActivityAt: new Date().toISOString(),
        });
      }

      await refreshGit(workspace.id);
      await refreshGitLab();
      broadcastState();
      return { result, payload: getPayload() };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async gitlabQuickFixListRepos(payload: any, windowId?: string) {
      assertConnectionInCallerProfile(payload.connectionId, windowId);
      // `partial: true` means GitLab had more projects than were read; the list is cut.
      return await gitlab.listQuickFixRepositoryPage(payload.connectionId, payload.search || "");
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async gitlabQuickFixListBranches(payload: any, windowId?: string) {
      assertConnectionInCallerProfile(payload.connectionId, windowId);
      return { branches: await gitlab.listQuickFixBranches(payload.connectionId, payload.projectId) };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async gitlabQuickFixCreateWorkspace(payload: any, windowId?: string, accepted?: AcceptedQuickFixContext) {
      const state = getState();
      const callerProfileId = accepted?.profileId ?? callerProfileOf(windowId);
      const workItem =
        accepted?.workItem ??
        (payload.jiraIssueRef ? await resolveQuickFixWorkItem(payload.jiraIssueRef, windowId) : undefined);
      const result = await gitlab.openQuickFixWorkspace({
        state,
        connectionId: payload.connectionId,
        projectId: payload.projectId,
        baseBranch: payload.baseBranch,
        newBranchName: payload.newBranchName,
        callerProfileId,
        ...(payload.initialCommit === true && { initialCommit: true }),
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await store.mutate((draft: any) => {
        const normalized = normalizeWorkspace(result.workspace);
        if (workItem) normalized.workItems = [workItem];
        if (payload.holdAgentTabs === true) normalized.panels = holdAgentTabs(normalized.panels);
        insertWorkspace(draft.workspaces, normalized, getViewerActiveWorkspaceId(windowId));
        // Creating a quickfix workspace IS work (V2 plan allowlist).
        markWorkspaceWorked(draft, normalized.id);
        // Start development switches to the workspace itself once its agent tab is the active one.
        if (payload.deferActivation === true) return;
        draft.activeWorkspaceId = normalized.id;
        const mirrorResult = mirrorActivationIntoSlot(draft, windowId, normalized);
        if (mirrorResult && !mirrorResult.mirrored) {
          log.info("gitlabQuickFixCreate: skipping slot mirror (cross-profile)", {
            windowId,
            slotProfileId: mirrorResult.slotProfileId,
            workspaceProfileId: mirrorResult.workspaceProfileId,
          });
        }
      });
      // Remote viewer: activate the quickfix in the CALLER's remote context.
      if (payload.deferActivation !== true) mirrorRemoteViewerWorkspace(windowId, result.workspace.id);
      await registerGitWorkspaces();
      await refreshGit(result.workspace.id);
      sessions.syncWithState(getState());
      ensureVisibleSession(result.workspace.id);
      broadcastState();
      return { workspaceId: result.workspace.id as string };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async gitlabQuickFixCreate(payload: any = {}, windowId?: string) {
      await handlers.gitlabQuickFixCreateWorkspace(payload, windowId);
      return getPayload();
    },
  };
  return handlers;
}
