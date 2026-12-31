import { gitLabIssueUploads } from "./gitlab-issue-attachments.js";
import {
  type IssueDevelopmentSnapshot,
  type ProviderIssueSource,
  type ProviderIssueTarget,
} from "./issue-development-files.js";
import type { GitLabManager } from "./gitlab-manager.js";
import { randomUUID } from "node:crypto";
import {
  markWorkspaceWorked,
  preserveWorkspaceTimestamps,
  scopedDevelopmentConnection,
  type AcceptedQuickFixContext,
} from "./runtime-utils.js";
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
  parseGitLabRemote,
} from "./gitlab-utils.js";
import type { WorkspaceState, AppState } from "../shared/types/state.js";
import { REVIEW_PROVIDERS, REVIEW_PROVIDER_IDS } from "../shared/review-providers.js";
import {
  gitlabMergeRequestFollowSchema,
  gitlabMergeRequestLookupSchema,
  gitlabMergeRequestSearchSchema,
  type GitLabProjectPipelinesList,
  type GitLabProjectPipelineProjects,
  type GitLabProjectPipelineRef,
  type GitLabProjectPipelineRefs,
  type GitLabProjectJobLog,
  type GitLabRunProjectPipeline,
  type GitLabProjectPipelineAction,
} from "./ipc-schemas.js";
import { gitLabReviewHistorySchema } from "../shared/gitlab-review-history.js";
import { matchesGitLabProjectFilters } from "../shared/gitlab-host.js";
import type {
  GitLabIssueProjects,
  GitLabIssueAssignees,
  GitLabIssueSearch,
  GitLabIssueRef,
  GitLabIssueCreate,
  GitLabIssueUpdate,
  GitLabIssueComment,
  GitLabIssueStatus,
  GitLabIssueAttachmentUpload,
  GitLabIssueWorkspaceLinkRequest,
  GitLabIssueWorkspaceUnlinkRequest,
} from "../shared/gitlab-issues.js";
import { canLinkGitLabIssueToWorkspace, parseGitLabIssueTarget } from "../shared/gitlab-issues.js";
import { gitLabIssueAttachmentUploadSchema } from "../shared/gitlab-issues.js";
import { gitLabIssueWorkspaceLinkSchema, gitLabIssueWorkspaceUnlinkSchema } from "./ipc-schemas.js";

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

  /** Snapshot the configured account and actual stored credential across an in-flight request. */
  function gitLabConnectionSnapshot(connection: Record<string, unknown>): string {
    const tokenRef = String(connection.tokenRef || "");
    let token = "";
    try {
      token = String(credentialStore?.getSecret?.(tokenRef) || "");
    } catch {
      // The manager will report a missing credential; a read cannot proceed on an empty token.
    }
    return JSON.stringify({
      id: connection.id,
      profileId: connection.profileId || "default",
      hostUrl: connection.hostUrl,
      apiBaseUrl: connection.apiBaseUrl,
      tokenRef,
      token,
      enabled: connection.enabled !== false,
      currentUserId: connection.currentUserId ?? connection.userId ?? "",
      currentUserLogin: connection.currentUserLogin ?? connection.login ?? "",
      projectFilters: connection.projectFilters || [],
    });
  }

  function gitLabDiscoveryConnectionGuard(
    connectionId: string,
    profileId: string,
    windowId: string | undefined,
    connection: Record<string, unknown>,
  ): () => void {
    if (connection.enabled === false) throw new Error("The GitLab connection is disabled.");
    const expected = gitLabConnectionSnapshot(connection);
    return () => {
      const live = findOwnedConnection(getGitLabConnections(getState()), connectionId, profileId);
      if (
        (callerProfileOf(windowId) || "default") !== profileId ||
        !live ||
        gitLabConnectionSnapshot(live) !== expected
      ) {
        throw new Error("The GitLab connection or account changed while loading merge request data.");
      }
    };
  }

  /** The profile a mutation acts for; empty for a caller without a window (in-process / desktop IPC without slot). */
  function callerProfileOf(windowId?: string): string {
    return getViewerProfileId(windowId) || "";
  }

  function gitLabIssueConnectionIdentity(connectionId: string): string {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const connection = getGitLabConnections().find((item: any) => item.id === connectionId);
    if (!connection || connection.enabled === false) throw new Error("This GitLab connection is no longer enabled.");
    return gitLabConnectionSnapshot(connection);
  }

  function gitLabIssueAssertCurrent(connectionId: string, windowId: string | undefined, profileId: string) {
    const identity = gitLabIssueConnectionIdentity(connectionId);
    return () => {
      assertConnectionInCallerProfile(connectionId, windowId);
      if (callerProfileOf(windowId) !== profileId || gitLabIssueConnectionIdentity(connectionId) !== identity) {
        throw new Error("The GitLab connection changed while the issue request was running. Reload and try again.");
      }
    };
  }

  /**
   * True for a write that came through a paired phone's route (the route authenticated the pairing). Without
   * `source` the caller's own desktop-only check applies.
   */
  function isPhoneWrite(windowId: string | undefined, source?: "mobile"): boolean {
    if (source !== "mobile") return false;
    if (!windowId?.startsWith("remote:") || !callerProfileOf(windowId)) {
      throw new Error("This action from a phone requires a mobile session bound to a profile.");
    }
    return true;
  }

  function gitLabIssueCall<T>(
    connectionId: string,
    windowId: string | undefined,
    readOnly: boolean,
    operation: (options: { callerProfileId: string; assertCurrent: () => void }) => Promise<T>,
  ): Promise<T> {
    if (
      readOnly &&
      windowId?.startsWith("remote:") &&
      !getGitLabConnections().some((connection) => connection.id === connectionId)
    ) {
      return gitlabReadForProfile(connectionId, windowId, (profileId) =>
        gitlab.withAuditConnection(connectionId, true, () =>
          operation({
            callerProfileId: profileId,
            assertCurrent: scopedDevelopmentConnection(getState, "gitlab", connectionId, profileId),
          }),
        ),
      );
    }
    assertConnectionInCallerProfile(connectionId, windowId);
    const callerProfileId = callerProfileOf(windowId);
    const assertCurrent = gitLabIssueAssertCurrent(connectionId, windowId, callerProfileId);
    return gitlab.withAuditConnection(connectionId, true, async () => {
      const result = await operation({ callerProfileId, assertCurrent });
      if (readOnly) assertCurrent();
      return result;
    });
  }

  async function gitlabReadForProfile<T>(
    connectionId: string,
    windowId: string,
    action: (_profileId: string) => Promise<T>,
  ): Promise<T> {
    const profileId = callerProfileOf(windowId);
    if (!profileId) throw new Error("The calling profile is no longer available.");
    const read = scopedDevelopmentConnection(getState, "gitlab", connectionId, profileId);
    const current = () => {
      if (callerProfileOf(windowId) !== profileId) throw new Error("The calling profile changed.");
      return read();
    };
    const result = await gitlab.withDevelopmentConnection(connectionId, current, () => action(profileId));
    current();
    return result;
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

  // Testing and saving must use the same profile and destination checks before reading a saved PAT.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function checkConnection(connection: any, callerWindowProfileId: string) {
    const normalizedInput = normalizeConnectionInput(connection);
    const connectionId = String(normalizedInput.id || `gl-${randomUUID()}`);
    // The secret ref is derived from the id, never taken from the request (shared/connection-secret.ts). An edit
    // that sends no PAT may reuse the stored one only while the host it is sent to is unchanged.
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
    return { normalizedInput, connectionId, callerWindowProfileId, tokenRef, pat, verification };
  }

  const handlers = {
    async getGitLabReviewHistory(raw: unknown, windowId?: string) {
      const request = gitLabReviewHistorySchema.parse(raw);
      assertPrInViewerProfile(request.prKey, windowId);
      assertConnectionInCallerProfile(request.connectionId, windowId);
      const profileId = callerProfileOf(windowId);
      if (profileId && profileId !== request.profileId)
        throw new Error("Cross-profile refused: GitLab review history.");
      return gitlab.getReviewHistory(request);
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async verifyGitLabConnection(connection: any, windowId?: string) {
      const profileId = callerProfileOf(windowId);
      if (!String(connection.pat || "").trim() && !profileId) {
        throw new ClientRequestError("Select a profile before testing a saved connection.");
      }
      const { verification } = await checkConnection(connection, profileId);
      return verification;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async saveGitLabConnection(connection: any, windowId?: string) {
      const { normalizedInput, connectionId, callerWindowProfileId, tokenRef, pat, verification } =
        await checkConnection(connection, callerProfileOf(windowId));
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
          preserveWorkspaceTimestamps(normalized, draft.workspaces.at(index));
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
    async setGitLabMergeRequestFollow(payload: unknown, windowId?: string, source?: "mobile") {
      if (!isPhoneWrite(windowId, source) && windowId?.startsWith("remote:"))
        throw new Error("Manage followed GitLab merge requests from the desktop.");
      const request = gitlabMergeRequestFollowSchema.parse(payload);
      const profileId = callerProfileOf(windowId) || "default";
      const connection = findOwnedConnection(getGitLabConnections(getState()), request.connectionId, profileId);
      if (!connection) throw new Error("The GitLab connection is unavailable.");
      const scope = JSON.stringify({
        id: connection.id,
        profileId: connection.profileId || "default",
        hostUrl: connection.hostUrl,
        apiBaseUrl: connection.apiBaseUrl,
        projectFilters: connection.projectFilters || [],
      });
      const assertCurrent = () => {
        const live = findOwnedConnection(getGitLabConnections(getState()), request.connectionId, profileId);
        if (
          (callerProfileOf(windowId) || "default") !== profileId ||
          !live ||
          JSON.stringify({
            id: live.id,
            profileId: live.profileId || "default",
            hostUrl: live.hostUrl,
            apiBaseUrl: live.apiBaseUrl,
            projectFilters: live.projectFilters || [],
          }) !== scope
        ) {
          throw new Error("The GitLab connection changed while updating the followed merge request.");
        }
      };
      if (!request.follow && request.prKey) {
        assertCurrent();
        const result = await gitlab.setMergeRequestFollow(request.prKey, false, {
          callerProfileId: profileId,
          assertCurrent,
        });
        assertCurrent();
        return result;
      }
      const resolved = await gitlab.resolveMergeRequestByReference(
        { connectionId: request.connectionId, profileId, connections: getGitLabConnections(getState()) },
        request.reference,
      );
      if (
        (request.expectedProjectId !== undefined && resolved.projectId !== request.expectedProjectId) ||
        (request.expectedIid !== undefined && resolved.iid !== request.expectedIid)
      ) {
        throw new Error("The GitLab merge request identity changed. Open the merge request again.");
      }
      assertCurrent();
      const result = await gitlab.setMergeRequestFollow(resolved.prKey, request.follow, {
        callerProfileId: profileId,
        assertCurrent,
      });
      assertCurrent();
      return {
        ...result,
        prKey: resolved.prKey,
        projectId: resolved.projectId,
        iid: resolved.iid,
        webUrl: resolved.webUrl,
        reference: request.reference,
        connectionId: request.connectionId,
      };
    },
    async searchGitLabMergeRequests(payload: unknown, windowId?: string) {
      const request = gitlabMergeRequestSearchSchema.parse(payload);
      const profileId = callerProfileOf(windowId) || "default";
      const connection = findOwnedConnection(getGitLabConnections(getState()), request.connectionId, profileId);
      if (!connection) throw new Error("The GitLab connection is unavailable.");
      const assertCurrent = gitLabDiscoveryConnectionGuard(request.connectionId, profileId, windowId, connection);
      return gitlab.withAuditConnection(request.connectionId, true, async () => {
        const result = await gitlab.searchMergeRequests(
          request.connectionId,
          request.query,
          request.state || "all",
          profileId,
          request.page || 1,
          {
            draft: request.draft,
            author: request.author,
            label: request.label,
            head: request.head,
            base: request.base,
          },
        );
        assertCurrent();
        return result;
      });
    },
    async lookupGitLabMergeRequest(payload: unknown, windowId?: string) {
      const request = gitlabMergeRequestLookupSchema.parse(payload);
      const profileId = callerProfileOf(windowId) || "default";
      const connection = findOwnedConnection(getGitLabConnections(getState()), request.connectionId, profileId);
      if (!connection) throw new Error("The GitLab connection is unavailable.");
      const assertCurrent = gitLabDiscoveryConnectionGuard(request.connectionId, profileId, windowId, connection);
      return gitlab.withAuditConnection(request.connectionId, true, async () => {
        const resolved = await gitlab.resolveMergeRequestByReference(
          {
            connectionId: request.connectionId,
            profileId,
            connections: [connection],
          },
          request.reference,
        );
        assertCurrent();
        if (
          (request.expectedProjectId !== undefined && resolved.projectId !== request.expectedProjectId) ||
          (request.expectedIid !== undefined && resolved.iid !== request.expectedIid)
        ) {
          throw new Error("The GitLab merge request identity changed. Search for it again.");
        }
        const workspaces = getState().workspaces.filter(
          (workspace) => (workspace.profileId || "default") === profileId,
        );
        const detail = await gitlab.ensurePullRequestDetail(resolved.prKey, { workspaces, force: true });
        assertCurrent();
        const mr = detail?.pullRequest;
        const projectPath = String(detail?.repository?.fullName || "");
        if (
          detail?.prKey !== resolved.prKey ||
          detail?.connectionId !== request.connectionId ||
          Number(detail?.repository?.projectId) !== resolved.projectId ||
          Number(mr?.iid ?? mr?.number) !== resolved.iid ||
          !projectPath ||
          !mr?.url ||
          String(mr.url).toLowerCase() !== resolved.webUrl.toLowerCase() ||
          (request.expectedHeadSha && String(mr.headSha || "").toLowerCase() !== request.expectedHeadSha.toLowerCase())
        ) {
          throw new Error(
            "The merge request identity or revision changed. Search for it again before opening the preview.",
          );
        }
        const state = String(mr.state || "");
        if (state !== "open" && state !== "closed" && state !== "merged") {
          throw new Error("The merge request state is unavailable.");
        }
        const diffRefs = detail.diffRefs as { baseSha?: string; headSha?: string } | null | undefined;
        const currentHeadSha = String(mr.headSha || "");
        if (diffRefs?.headSha && currentHeadSha && diffRefs.headSha.toLowerCase() !== currentHeadSha.toLowerCase()) {
          throw new Error("GitLab changed the merge request while preparing its diff. Refresh the preview.");
        }
        const revisionReady = Boolean(diffRefs?.headSha && currentHeadSha && diffRefs.headSha === currentHeadSha);
        const hostUrl = new URL(String(connection.hostUrl || ""));
        const webUrl = new URL(resolved.webUrl);
        const hostPrefix = hostUrl.pathname.replace(/\/+$/, "");
        const expectedPath = `${hostPrefix}/${projectPath.split("/").map(encodeURIComponent).join("/")}/-/merge_requests/${resolved.iid}`;
        if (
          webUrl.origin !== hostUrl.origin ||
          webUrl.pathname !== expectedPath ||
          !matchesGitLabProjectFilters(projectPath, connection.projectFilters)
        ) {
          throw new Error("The merge request is outside this connection's configured host or project scope.");
        }
        const diffFlags = (Array.isArray(detail.diffFiles) ? detail.diffFiles : []) as Array<Record<string, unknown>>;
        return {
          prKey: resolved.prKey,
          connectionId: request.connectionId,
          projectId: resolved.projectId,
          projectPath,
          iid: resolved.iid,
          title: String(mr.title || `MR !${resolved.iid}`),
          body: String(mr.body || ""),
          state,
          draft: mr.draft === true,
          webUrl: resolved.webUrl,
          sourceBranch: String(mr.sourceRefName || ""),
          targetBranch: String(mr.targetRefName || ""),
          headSha: currentHeadSha,
          baseSha: revisionReady ? String(diffRefs?.baseSha || "") : "",
          followed: resolved.followed,
          ...(typeof mr.updatedAt === "string" && { updatedAt: mr.updatedAt }),
          files: revisionReady
            ? (detail.changedFiles || []).map((file: Record<string, unknown>) => {
                const path = String(file.path || "");
                const flags = diffFlags.find((entry) => entry.newPath === path || entry.oldPath === path);
                return {
                  path,
                  status:
                    flags?.newFile === true
                      ? "added"
                      : flags?.deletedFile === true
                        ? "removed"
                        : flags?.renamedFile === true
                          ? "renamed"
                          : String(file.changeType || "modified"),
                  patch: String(file.patch || ""),
                  additions: Number(file.additions) || 0,
                  deletions: Number(file.deletions) || 0,
                  collapsed: flags?.collapsed === true || file.collapsed === true,
                  tooLarge: flags?.tooLarge === true || file.tooLarge === true,
                  binary: flags?.binary === true || file.binary === true,
                };
              })
            : [],
          partial: detail.diffPartial === true || !revisionReady,
        };
      });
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
            const gitlabIssueSource = ws.gitlabIssueSource || ws.quickfix?.gitlabIssueSource;
            if (gitlabIssueSource) ws.gitlabIssueSource = gitlabIssueSource;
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
      const read = () => gitlab.listQuickFixRepositoryPage(payload.connectionId, payload.search || "");
      return windowId ? gitlabReadForProfile(payload.connectionId, windowId, read) : read();
    },
    async listGitLabProjectPipelines(payload: GitLabProjectPipelinesList, windowId?: string) {
      assertConnectionInCallerProfile(payload.connectionId, windowId);
      return gitlab.listProjectPipelines(payload, { callerProfileId: callerProfileOf(windowId) });
    },
    async listGitLabProjectPipelineProjects(payload: GitLabProjectPipelineProjects, windowId?: string) {
      assertConnectionInCallerProfile(payload.connectionId, windowId);
      return gitlab.listProjectPipelineProjects(payload, { callerProfileId: callerProfileOf(windowId) });
    },
    async getGitLabProjectPipeline(payload: GitLabProjectPipelineRef, windowId?: string) {
      assertConnectionInCallerProfile(payload.connectionId, windowId);
      return gitlab.getProjectPipeline(payload, { callerProfileId: callerProfileOf(windowId) });
    },
    async listGitLabProjectPipelineRefs(payload: GitLabProjectPipelineRefs, windowId?: string) {
      assertConnectionInCallerProfile(payload.connectionId, windowId);
      return gitlab.listProjectPipelineRefs(payload, { callerProfileId: callerProfileOf(windowId) });
    },
    async readGitLabProjectJobLog(payload: GitLabProjectJobLog, windowId?: string, signal?: AbortSignal) {
      assertConnectionInCallerProfile(payload.connectionId, windowId);
      return gitlab.readProjectJobLog(payload, {
        callerProfileId: callerProfileOf(windowId),
        ...(signal ? { signal } : {}),
      });
    },
    async runGitLabProjectPipeline(payload: GitLabRunProjectPipeline, windowId?: string, source?: "mobile") {
      const phone = isPhoneWrite(windowId, source);
      if (!phone && windowId?.startsWith("remote:")) throw new Error("Start GitLab pipelines from the desktop.");
      assertConnectionInCallerProfile(payload.connectionId, windowId);
      const ownerProfile = callerProfileOf(windowId);
      const assertCurrent = () => {
        assertConnectionInCallerProfile(payload.connectionId, windowId);
        if (callerProfileOf(windowId) !== ownerProfile)
          throw new Error("The caller profile changed; retry the pipeline action.");
      };
      const result = await gitlab.runProjectPipeline(payload, { callerProfileId: ownerProfile, assertCurrent });
      if (phone) {
        void refreshGitLab().catch((error) =>
          log.warn("GitLab pipeline started but inbox refresh failed", { err: error }),
        );
        return result;
      }
      try {
        await refreshGitLab();
      } catch (error) {
        log.warn("GitLab pipeline started but inbox refresh failed", { err: error });
        return {
          ...result,
          refreshWarning: "GitLab accepted the pipeline start, but the inbox could not be refreshed.",
        };
      }
      return result;
    },
    async retryGitLabProjectPipeline(payload: GitLabProjectPipelineAction, windowId?: string, source?: "mobile") {
      const phone = isPhoneWrite(windowId, source);
      if (!phone && windowId?.startsWith("remote:")) throw new Error("Retry GitLab pipelines from the desktop.");
      assertConnectionInCallerProfile(payload.connectionId, windowId);
      const ownerProfile = callerProfileOf(windowId);
      const assertCurrent = () => {
        assertConnectionInCallerProfile(payload.connectionId, windowId);
        if (callerProfileOf(windowId) !== ownerProfile)
          throw new Error("The caller profile changed; retry the pipeline action.");
      };
      const result = await gitlab.retryProjectPipeline(payload, { callerProfileId: ownerProfile, assertCurrent });
      // A phone's request is cut off after 30 s: a slow inbox refresh must not lose the answer to an accepted action.
      if (phone) {
        void refreshGitLab().catch((error) =>
          log.warn("GitLab pipeline retry accepted but inbox refresh failed", { err: error }),
        );
        return result;
      }
      try {
        await refreshGitLab();
      } catch (error) {
        log.warn("GitLab pipeline retry accepted but inbox refresh failed", { err: error });
        return {
          ...result,
          refreshWarning: "GitLab accepted the pipeline retry, but the inbox could not be refreshed.",
        };
      }
      return result;
    },
    async cancelGitLabProjectPipeline(payload: GitLabProjectPipelineAction, windowId?: string, source?: "mobile") {
      const phone = isPhoneWrite(windowId, source);
      if (!phone && windowId?.startsWith("remote:")) throw new Error("Cancel GitLab pipelines from the desktop.");
      assertConnectionInCallerProfile(payload.connectionId, windowId);
      const ownerProfile = callerProfileOf(windowId);
      const assertCurrent = () => {
        assertConnectionInCallerProfile(payload.connectionId, windowId);
        if (callerProfileOf(windowId) !== ownerProfile)
          throw new Error("The caller profile changed; retry the pipeline action.");
      };
      const result = await gitlab.cancelProjectPipeline(payload, { callerProfileId: ownerProfile, assertCurrent });
      // A phone's request is cut off after 30 s: a slow inbox refresh must not lose the answer to an accepted action.
      if (phone) {
        void refreshGitLab().catch((error) =>
          log.warn("GitLab pipeline cancellation accepted but inbox refresh failed", { err: error }),
        );
        return result;
      }
      try {
        await refreshGitLab();
      } catch (error) {
        log.warn("GitLab pipeline cancellation accepted but inbox refresh failed", { err: error });
        return {
          ...result,
          refreshWarning: "GitLab accepted the pipeline cancellation, but the inbox could not be refreshed.",
        };
      }
      return result;
    },
    async listGitLabIssueProjects(payload: GitLabIssueProjects, windowId?: string) {
      return gitLabIssueCall(payload.connectionId, windowId, true, (options) =>
        gitlab.listGitLabIssueProjects(payload, options),
      );
    },
    async listGitLabIssueAssignees(payload: GitLabIssueAssignees, windowId?: string) {
      return gitLabIssueCall(payload.connectionId, windowId, true, (options) =>
        gitlab.listGitLabIssueAssignees(payload, options),
      );
    },
    async searchGitLabIssues(payload: GitLabIssueSearch, windowId?: string) {
      return gitLabIssueCall(payload.connectionId, windowId, true, (options) =>
        gitlab.searchGitLabIssues(payload, options),
      );
    },
    async gitlabDevelopmentSource(
      ref: ProviderIssueSource<"gitlab">,
      target: ProviderIssueTarget<"gitlab">,
      windowId: string | undefined,
      profileId: string,
    ): Promise<IssueDevelopmentSnapshot> {
      const manager: GitLabManager = gitlab;
      const current = scopedDevelopmentConnection(getState, "gitlab", ref.connectionId, profileId);
      const assertConnectionCurrent = () => {
        if (windowId && callerProfileOf(windowId) !== profileId) {
          throw new Error("The profile changed while loading the GitLab issue.");
        }
        current();
      };
      assertConnectionCurrent();
      return manager.withDevelopmentConnection(ref.connectionId, current, () =>
        manager.withAuditConnection(ref.connectionId, true, async () => {
          const { connection, token, project } = await manager.resolveProjectIssueScope(
            ref.connectionId,
            ref.projectId,
            profileId,
          );
          const repository = String(project.path_with_namespace || "");
          const remote = target.remoteUrl ? parseGitLabRemote(target.remoteUrl, connection.hostUrl) : undefined;
          if (
            target.projectPath.toLowerCase() !== repository.toLowerCase() ||
            (target.remoteUrl && remote?.path.toLowerCase() !== repository.toLowerCase())
          ) {
            throw new Error("The destination does not match the selected GitLab project.");
          }
          const assertCurrent = () => {
            assertConnectionCurrent();
            manager.withDevelopmentConnection(ref.connectionId, current, () =>
              manager.assertProjectIssueScopeUnchanged(ref.connectionId, connection, token, repository),
            );
          };
          assertCurrent();
          const { issue, notes, notesPartial } = await manager.getGitLabIssueDetail(
            { connectionId: ref.connectionId, projectId: ref.projectId, iid: ref.iid },
            { callerProfileId: profileId },
          );
          const parsed = parseGitLabIssueTarget(issue.webUrl, connection.hostUrl);
          if (
            issue.connectionId !== ref.connectionId ||
            issue.projectId !== ref.projectId ||
            issue.project.toLowerCase() !== repository.toLowerCase() ||
            issue.iid !== ref.iid ||
            parsed?.iid !== ref.iid ||
            parsed.projectPath.toLowerCase() !== repository.toLowerCase() ||
            (ref.expectedUpdatedAt !== undefined && issue.updatedAt !== ref.expectedUpdatedAt)
          ) {
            throw new Error("The selected GitLab issue changed. Reload it before starting development.");
          }
          const linked = await manager.buildGitLabIssueWorkspaceSource(connection, token, issue);
          assertCurrent();
          const text = [issue.description, ...notes.map((note) => note.body)].join("\n");
          const uploads = gitLabIssueUploads(text, connection.hostUrl, ref.projectId, repository);
          return {
            issueKey: `${repository}#${ref.iid}`,
            number: ref.iid,
            repository,
            title: issue.title,
            url: issue.webUrl,
            body: issue.description,
            status: issue.state,
            comments: notes,
            commentsPartial: notesPartial,
            attachments: uploads.map((upload) => ({
              name: upload.fileName,
              read: async () => {
                assertCurrent();
                const file = await manager.gl.downloadProjectMarkdownFile(connection, token, ref.projectId, upload);
                assertCurrent();
                return file;
              },
            })),
            assertCurrent,
            linkWorkspace: (workspace) => {
              workspace.gitlabIssueSource = linked;
              if (workspace.quickfix) workspace.quickfix.gitlabIssueSource = linked;
            },
          };
        }),
      );
    },
    async getGitLabIssueDetail(payload: GitLabIssueRef, windowId?: string) {
      return gitLabIssueCall(payload.connectionId, windowId, true, (options) =>
        gitlab.getGitLabIssueDetail(payload, options),
      );
    },
    async linkGitLabIssueToWorkspace(payload: GitLabIssueWorkspaceLinkRequest, windowId?: string) {
      if (windowId?.startsWith("remote:") || windowId?.startsWith("peer:")) {
        throw new Error("Link GitLab issues to workspaces from the desktop.");
      }
      const request = gitLabIssueWorkspaceLinkSchema.parse(payload);
      const profileId = callerProfileOf(windowId) || "default";
      const workspace = getState().workspaces.find((item) => item.id === request.workspaceId);
      if (!workspace || (workspace.profileId || "default") !== profileId || !canLinkGitLabIssueToWorkspace(workspace)) {
        throw new Error("Choose an existing Git workspace in the current profile.");
      }
      const currentSource = workspace.gitlabIssueSource || workspace.quickfix?.gitlabIssueSource;
      const refMatches = (source: typeof workspace.gitlabIssueSource) =>
        Boolean(
          source &&
          source.connectionId === request.connectionId &&
          source.projectId === request.projectId &&
          source.iid === request.iid,
        );
      if (currentSource && !refMatches(currentSource)) {
        throw new Error("Unlink the current GitLab issue before linking another issue to this workspace.");
      }
      return gitLabIssueCall(request.connectionId, windowId, false, async ({ callerProfileId, assertCurrent }) => {
        const source = await gitlab.resolveGitLabIssueWorkspaceSource(request, { callerProfileId, assertCurrent });
        const sameSourceIdentity = (candidate: typeof workspace.gitlabIssueSource) =>
          !candidate ||
          (candidate.connectionId === source.connectionId &&
            candidate.projectId === source.projectId &&
            candidate.iid === source.iid &&
            candidate.origin === source.origin &&
            candidate.accountFingerprint === source.accountFingerprint &&
            candidate.accountIdentity === source.accountIdentity);
        if (!sameSourceIdentity(currentSource)) {
          throw new Error("Unlink the saved GitLab issue identity before relinking with another host account.");
        }
        await store.mutate((draft: AppState) => {
          assertCurrent();
          const current = draft.workspaces.find((item) => item.id === request.workspaceId);
          const currentLinkedSource = current?.gitlabIssueSource || current?.quickfix?.gitlabIssueSource;
          if (
            !current ||
            (getViewerProfileId(windowId) || "default") !== profileId ||
            (current.profileId || "default") !== profileId ||
            !canLinkGitLabIssueToWorkspace(current) ||
            !sameSourceIdentity(currentLinkedSource)
          ) {
            throw new Error("Workspace changed before the GitLab issue was linked.");
          }
          current.gitlabIssueSource = source;
          if (current.quickfix) current.quickfix.gitlabIssueSource = source;
        });
        broadcastState();
        return { ok: true as const };
      });
    },
    async unlinkGitLabIssueFromWorkspace(payload: GitLabIssueWorkspaceUnlinkRequest, windowId?: string) {
      if (windowId?.startsWith("remote:") || windowId?.startsWith("peer:")) {
        throw new Error("Unlink GitLab issues from workspaces on the desktop.");
      }
      const request = gitLabIssueWorkspaceUnlinkSchema.parse(payload);
      const profileId = callerProfileOf(windowId) || "default";
      const workspace = getState().workspaces.find((item) => item.id === request.workspaceId);
      if (!workspace || (workspace.profileId || "default") !== profileId) {
        throw new Error("Choose a workspace in the current profile.");
      }
      await store.mutate((draft: AppState) => {
        if ((getViewerProfileId(windowId) || "default") !== profileId) {
          throw new Error("The caller profile changed before the GitLab issue was unlinked.");
        }
        const current = draft.workspaces.find((item) => item.id === request.workspaceId);
        if (!current || (current.profileId || "default") !== profileId) {
          throw new Error("Workspace changed before the GitLab issue was unlinked.");
        }
        const matchesExpected = (source: typeof current.gitlabIssueSource) =>
          Boolean(
            source &&
            source.connectionId === request.connectionId &&
            source.projectId === request.projectId &&
            source.iid === request.iid &&
            source.origin === request.expectedSource.origin &&
            source.projectPath === request.expectedSource.projectPath &&
            source.accountIdentity === request.expectedSource.accountIdentity &&
            source.accountFingerprint === request.expectedSource.accountFingerprint,
          );
        const topMatches = matchesExpected(current.gitlabIssueSource);
        const quickfixMatches = matchesExpected(current.quickfix?.gitlabIssueSource);
        if (!topMatches && !quickfixMatches) {
          throw new Error("The saved GitLab issue link changed. Refresh the issue and try again.");
        }
        if (topMatches) current.gitlabIssueSource = undefined;
        if (current.quickfix && quickfixMatches) current.quickfix.gitlabIssueSource = undefined;
      });
      broadcastState();
      return { ok: true as const };
    },
    async createGitLabIssue(payload: GitLabIssueCreate, windowId?: string, source?: "mobile") {
      if (source === "mobile") {
        if (!windowId?.startsWith("remote:") || !callerProfileOf(windowId)) {
          throw new Error("Creating GitLab issues from a phone requires a mobile session bound to a profile.");
        }
      } else if (windowId?.startsWith("remote:") || windowId?.startsWith("peer:")) {
        throw new Error("Create GitLab issues from the desktop.");
      }
      return gitLabIssueCall(payload.connectionId, windowId, false, (options) =>
        gitlab.createGitLabIssue(payload, options),
      );
    },
    async updateGitLabIssue(payload: GitLabIssueUpdate, windowId?: string, source?: "mobile") {
      if (!isPhoneWrite(windowId, source) && (windowId?.startsWith("remote:") || windowId?.startsWith("peer:")))
        throw new Error("Edit GitLab issues from the desktop.");
      return gitLabIssueCall(payload.connectionId, windowId, false, (options) =>
        gitlab.updateGitLabIssue(payload, options),
      );
    },
    async commentGitLabIssue(payload: GitLabIssueComment, windowId?: string, source?: "mobile") {
      if (source === "mobile") {
        if (!windowId?.startsWith("remote:") || !callerProfileOf(windowId)) {
          throw new Error("Posting GitLab issue notes requires a mobile session bound to a profile.");
        }
      } else if (windowId?.startsWith("remote:") || windowId?.startsWith("peer:")) {
        throw new Error("Comment on GitLab issues from the desktop.");
      }
      return gitLabIssueCall(payload.connectionId, windowId, false, (options) =>
        gitlab.commentGitLabIssue(payload, options),
      );
    },
    async uploadGitLabIssueAttachment(payload: GitLabIssueAttachmentUpload, windowId?: string) {
      if (windowId?.startsWith("remote:") || windowId?.startsWith("peer:")) {
        throw new Error("Upload GitLab issue attachments from the desktop.");
      }
      const request = gitLabIssueAttachmentUploadSchema.parse(payload);
      return gitLabIssueCall(request.connectionId, windowId, false, (options) =>
        gitlab.uploadGitLabIssueAttachment(request, options),
      );
    },
    async setGitLabIssueStatus(payload: GitLabIssueStatus, windowId?: string, source?: "mobile") {
      if (!isPhoneWrite(windowId, source) && (windowId?.startsWith("remote:") || windowId?.startsWith("peer:")))
        throw new Error("Change GitLab issue status from the desktop.");
      return gitLabIssueCall(payload.connectionId, windowId, false, (options) =>
        gitlab.setGitLabIssueStatus(payload, options),
      );
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async gitlabQuickFixListBranches(payload: any, windowId?: string) {
      assertConnectionInCallerProfile(payload.connectionId, windowId);
      const read = () => gitlab.listQuickFixBranches(payload.connectionId, payload.projectId);
      const scoped = async (profileId: string) => {
        await gitlab.resolveProjectIssueScope(payload.connectionId, Number(payload.projectId), profileId);
        return read();
      };
      return { branches: await (windowId ? gitlabReadForProfile(payload.connectionId, windowId, scoped) : read()) };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async gitlabQuickFixCreateWorkspace(payload: any, windowId?: string, accepted?: AcceptedQuickFixContext) {
      const state = getState();
      const callerProfileId = accepted?.profileId ?? callerProfileOf(windowId);
      const workItem =
        accepted?.workItem ??
        (payload.jiraIssueRef ? await resolveQuickFixWorkItem(payload.jiraIssueRef, windowId) : undefined);
      const issueRef = payload.gitLabIssueRef;
      if (
        issueRef &&
        (issueRef.connectionId !== payload.connectionId || Number(issueRef.projectId) !== Number(payload.projectId))
      ) {
        throw new Error("The GitLab issue reference must match the selected connection and project.");
      }
      if (issueRef && (windowId?.startsWith("remote:") || windowId?.startsWith("peer:"))) {
        throw new Error("Start GitLab issue development from the desktop.");
      }
      const assertIssueCurrent = issueRef
        ? gitLabIssueAssertCurrent(issueRef.connectionId, windowId, callerProfileId)
        : undefined;
      assertIssueCurrent?.();
      accepted?.development?.assertCurrent();
      const create = () =>
        gitlab.openQuickFixWorkspace({
          state,
          connectionId: payload.connectionId,
          projectId: payload.projectId,
          baseBranch: payload.baseBranch,
          newBranchName: payload.newBranchName,
          callerProfileId,
          ...(issueRef ? { gitLabIssueRef: issueRef, assertIssueCurrent } : {}),
          ...(accepted?.development && {
            refuseExistingWorktree: true,
            expectedProjectPath: payload.projectPath,
            assertIssueCurrent: accepted.development.assertCurrent,
          }),
          ...(payload.initialCommit === true && { initialCommit: true }),
        });
      const result = accepted?.development
        ? await gitlab.withDevelopmentConnection(
            payload.connectionId,
            scopedDevelopmentConnection(getState, "gitlab", payload.connectionId, callerProfileId),
            create,
          )
        : await create();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await store.mutate((draft: any) => {
        const normalized = normalizeWorkspace(result.workspace);
        accepted?.development?.assertCurrent();
        accepted?.development?.prepareWorkspace(normalized);
        if (issueRef && normalized.quickfix?.gitlabIssueSource) {
          normalized.gitlabIssueSource = normalized.quickfix.gitlabIssueSource;
        }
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
      if (!accepted?.development) ensureVisibleSession(result.workspace.id);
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
