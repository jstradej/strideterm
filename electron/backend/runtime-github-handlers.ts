import {
  deriveApiBaseUrl,
  exactGitHubRestId,
  gitHubPullRequestLockKeys,
  normalizeConnectionInput as normalizeGH,
} from "./github-utils.js";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { GitHubReactionRequest } from "../shared/github-reaction.js";
import type { createOperationRegistry, OperationRunner } from "./operation-registry.js";
import type { createGitHubApi } from "./github-api.js";
import { GitHubHttpError } from "./github-http-error.js";
import {
  GitHubPullRequestCreationUnconfirmed,
  resolveGitHubPullRequestReference,
  type GitHubManager,
  type GitHubQuickFixCheckout,
  type GitHubReservedQuickFixCheckout,
} from "./github-manager.js";
import { createHash, randomUUID } from "node:crypto";
import { findWorkspace, markWorkspaceWorked, type AcceptedQuickFixContext } from "./runtime-utils.js";
import { normalizeWorkspace } from "./default-state.js";
import { holdAgentTabs, type JiraDevelopmentAgent } from "../shared/jira-development.js";
import { carryOverPrePrBaseline, isFullSha } from "../shared/review-source-identity.js";
import { writeGitHubIssueContext } from "./github-issue-context.js";
import type { DevelopmentWorkspaceLimit } from "./internal-mcp/github-mcp-api.js";
import type { GitHubIssueLoaded, GitHubIssueReads } from "./github-issue-reads.js";
import { insertWorkspace } from "./workspace-order.js";
import { ClientRequestError } from "./shared/client-request-error.js";
import { errorMessage } from "../shared/error-message.js";
import { connectionSecretRef, findOwnedConnection } from "./shared/connection-secret.js";
import {
  canLinkGitHubWorkItem,
  gitHubWorkItemOrigin,
  githubWorkItemLimit,
  sameGitHubIssueRef,
  type GitHubWorkItem,
  type GitHubIssueLinkRef,
} from "../shared/github-work-item.js";
import { parseGitHubRepositoryRemote, resolveGitHubTrackingSource } from "../shared/github-repository-remote.js";
import {
  gitHubPullRequestIdentitySchema,
  gitHubDevelopmentPullRequestSchema,
  sameGitHubDevelopmentPullRequest,
  gitHubWorkspacePullRequestChangeSchema,
  gitHubWorkspacePullRequestSchema,
  gitHubWorkspacePullRequestUrl,
  sameGitHubWorkspacePullRequest,
  type GitHubWorkspacePullRequest,
} from "../shared/github-workspace-pr.js";
import { assertPrKeyBelongsToProvider, trimTrailingSlash } from "./shared/provider-utils.js";
import {
  resolveRootPath as resolveRootPathShared,
  assertPrInViewerProfile as assertPrInViewerProfileShared,
  mirrorActivationIntoSlot,
  resolveReviewWorkTarget,
} from "./shared/runtime-provider-guards.js";
import {
  githubCheckDetailSchema,
  rerunCheckSchema,
  githubReviewThreadResolutionSchema,
  gitHubCommentReactionSchema,
  githubFileViewedSchema,
  type GitHubFileViewed,
  type GitHubReviewThreadResolution,
  githubIssueSearchSchema,
  githubIssueFilterOptionsSchema,
  type GitHubIssueFilterOptionsRequest,
  githubIssueUpdateSchema,
  githubIssueStatusChangeSchema,
  type GitHubIssueStatusChangeRequest,
  githubIssueCreateSchema,
  githubCliStatusSchema,
  githubIssueAddAttachmentsSchema,
  githubIssueAttachmentSchema,
  githubIssueLinkSchema,
  githubIssueUnlinkSchema,
  type GitHubIssueLinkRequest,
  type GitHubIssueUnlinkRequest,
  type GitHubIssueCreateRequest,
  type GitHubIssueUpdateRequest,
  githubProjectBoardSchema,
  githubProjectFieldChangeSchema,
  type GitHubProjectFieldChangeRequest,
  githubProjectManageSchema,
  githubPullRequestLookupSchema,
  githubStackBasePreviewSchema,
  githubStackRegistrationRetrySchema,
  githubPullRequestFollowSchema,
  githubClosedPullRequestsSchema,
  githubPullRequestSearchSchema,
  githubForkTargetSchema,
  githubPullRequestTemplateSchema,
  githubPullRequestCreationSchema,
  githubBranchListSchema,
  githubPullRequestLabelsSchema,
  githubPullRequestAssigneesSchema,
  githubPullRequestReviewerSchema,
  githubReviewSchema,
  githubCommentSchema,
  openPrSchema,
  type GitHubPullRequestLookupRequest,
  type GitHubProjectBoardRequest,
  type GitHubProjectManageRequest,
  type GitHubCheckDetailRequest,
  type GitHubIssueSearchRequest,
  type GitHubCliStatusRequest,
  type GitHubIssueAddAttachmentsRequest,
  type GitHubIssueAttachmentRequest,
} from "./ipc-schemas.js";
import type {
  GitHubPullRequestLookup,
  GitHubPullRequestLabelsResult,
  GitHubPullRequestAssigneesResult,
  GitHubPullRequestReviewerResult,
  GitHubPullRequestLabelsRequest,
  GitHubConfirmedStackBase,
  GitHubPendingStackRegistration,
  GitHubStackBasePreview,
} from "../shared/github-pr-lookup.js";
import {
  gitHubProjectPageRetryMessage,
  gitHubProjectDraftIdentitySchema,
  sameGitHubProjectDraft,
  type GitHubProjectBoard,
  type SavedGitHubProject,
} from "../shared/github-project.js";
import { isTemporaryProjectReadFailure } from "./github-projects.js";
import type { GitHubIssueFilterOptions, GitHubIssueSearchResult } from "../shared/github-issue.js";
import {
  GITHUB_ATTACHMENT_MAX_TOTAL_BYTES,
  OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS,
  checkGitHubAttachmentFile,
  formatAttachmentStep,
  githubAttachmentTypeOfName,
  githubCliHelp,
  sniffGitHubAttachmentType,
  type GitHubAttachmentFileResult,
  type GitHubAttachmentType,
  type GitHubAttachmentsOperationResult,
  type GitHubCliStatus,
  type GitHubIssueAttachmentResult,
} from "../shared/github-issue-attachments.js";
import {
  createGhRunner,
  createGhStatusProbe,
  redactGhOutput,
  uploadAttachmentsWithGh,
  type GhRunner,
} from "./github-cli.js";
import { AttachmentFetchInputError } from "./github-issue-attachment-fetch.js";
import { parseAgentProfileViewerId, parseAgentViewerId } from "./viewer-id.js";
import { withAgentReadMemo } from "./github-agent-read-memo.js";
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
import {
  gitHubReviewHistorySchema,
  type GitHubReviewHistoryRequest,
  type GitHubReviewHistoryResult,
} from "../shared/github-review-history.js";
import type { GitHubCheckDetail } from "../shared/github-check-detail.js";
import type { WorkspaceState, AppState, ReviewSourceRepository } from "../shared/types/state.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyManager = any;

/** How long a stored issue read counts as fresh. After that it is served only to the list that shows it while it refreshes. */
const GITHUB_ISSUE_SEARCH_TTL_MS = 2 * 60_000;
const GITHUB_ISSUE_DETAIL_TTL_MS = 60_000;
const GITHUB_ISSUE_FILTER_OPTIONS_TTL_MS = 5 * 60_000;

/** JSON with sorted object keys, so equal requests give equal cache keys whatever order the fields were set in. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}

interface GitHubHandlerCtx {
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
  const resolveQuickFixWorkItem = (
    ref: { connectionId: string; issueId: string; issueKey: string },
    windowId?: string,
  ) => {
    if (!ctx.jiraResolveWorkItem) throw new Error("Linking a Jira issue is not available here.");
    return ctx.jiraResolveWorkItem(ref, windowId);
  };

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

  async function submitGitHubPullRequest(
    request: Parameters<GitHubManager["createPullRequestForWorkspace"]>[0],
    journal: {
      profileId: string;
      workspaceId: string;
      creationKey: string;
      host: string;
      rootPath: string;
      account: string;
      accountId: string | undefined;
      stackRegistration?: GitHubPendingStackRegistration;
      assertCurrent: () => void;
    },
  ) {
    const operations = ctx.operations;
    if (!operations) {
      journal.assertCurrent();
      const result = await github.createPullRequestForWorkspace(request);
      journal.assertCurrent();
      return { result, stackRegistration: journal.stackRegistration };
    }
    const { profileId, workspaceId, creationKey, host, rootPath, account, accountId, assertCurrent } = journal;
    const idempotencyKey = JSON.stringify(["github-pr-create", gitHubWorkItemOrigin(host), creationKey]);
    const assertOwnership = (intent: Record<string, unknown>) => {
      const sameAccount = intent.accountId === undefined ? intent.account === account : intent.accountId === accountId;
      if (!sameAccount || intent.connectionId !== request.connectionId || intent.rootPath !== rootPath) {
        throw new Error(
          "A previous creation request used another checkout or account. Review it in GitHub before retrying.",
        );
      }
      if (
        (intent.targetRepositoryId !== undefined && intent.targetRepositoryId !== request.targetRepositoryId) ||
        (intent.sourceRepositoryId !== undefined && intent.sourceRepositoryId !== request.sourceRepository?.id)
      ) {
        throw new Error(
          "A previous creation request used a different GitHub repository identity. Review it in GitHub before retrying.",
        );
      }
    };
    let failed: unknown;
    const previous = operations.findByKey(profileId, workspaceId, idempotencyKey);
    if (
      previous &&
      !operations.isRunning(previous.operationId) &&
      (previous.artifacts.submissionStatus === "rejected" ||
        (previous.intent.submissionJournalVersion === 1 && previous.artifacts.submissionStatus === undefined))
    ) {
      assertOwnership(previous.intent);
      assertCurrent();
      await operations.discard(previous.operationId, profileId);
    }
    const { record, replayed } = await operations.accept(
      {
        kind: "github-pr-create",
        profileId,
        originWorkspaceId: workspaceId,
        idempotencyKey,
        inputHash: idempotencyKey,
        initialStep: "submitting",
        intent: {
          rootPath,
          connectionId: request.connectionId,
          accountId,
          submissionJournalVersion: 1,
          isDraft: request.isDraft ?? false,
          ...(request.targetRepositoryId && { targetRepositoryId: request.targetRepositoryId }),
          ...(request.sourceRepository?.id && { sourceRepositoryId: request.sourceRepository.id }),
        },
      },
      async (operation) => {
        let result;
        try {
          assertCurrent();
        } catch (error) {
          failed = error;
          await operation.update({ artifacts: { submissionStatus: "rejected" } });
          throw error;
        }
        await operation.update({ artifacts: { submissionStatus: "pending" } });
        try {
          assertCurrent();
        } catch (error) {
          failed = error;
          await operation.update({ artifacts: { submissionStatus: "rejected" } });
          throw error;
        }
        try {
          result = await github.createPullRequestForWorkspace(request);
        } catch (error) {
          failed = error;
          if (error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408) {
            await operation.update({ artifacts: { submissionStatus: "rejected" } });
          }
          throw new Error(
            error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408
              ? "GitHub refused to create the pull request."
              : "GitHub did not confirm pull request creation. Check the repository before discarding this operation.",
            { cause: error },
          );
        }
        await operation.update({
          artifacts: {
            submissionStatus: "confirmed",
            receipt: result,
            ...(journal.stackRegistration && {
              stackRegistration: {
                ...journal.stackRegistration,
                ...(result.nodeId && { pullRequestNodeId: result.nodeId }),
                ...(result.restId !== undefined && { pullRequestRestId: result.restId }),
                ...(result.repositoryId !== undefined && { repositoryId: result.repositoryId }),
                ...(result.sourceRepositoryId !== undefined && { sourceRepositoryId: result.sourceRepositoryId }),
              },
            }),
          },
        });
        return { pullRequestNumber: result.pullRequestNumber, url: result.url };
      },
    );
    if (!replayed) await operations.waitForCompletion(record.operationId);
    if (!replayed && failed !== undefined && record.artifacts.submissionStatus === "rejected") throw failed;
    if (operations.isRunning(record.operationId))
      throw new Error("A pull request is already being created for these branches.");
    assertOwnership(record.intent);
    assertCurrent();
    const receipt = z
      .object({
        pullRequestNumber: z.number().int().positive(),
        url: z.string(),
        title: z.string(),
        nodeId: z.string().min(1).max(500).optional(),
        restId: z.number().int().positive().optional(),
        sourceRepositoryId: z.number().int().positive().optional(),
        repositoryId: z
          .string()
          .regex(/^[1-9]\d*$/)
          .optional(),
      })
      .safeParse(record.artifacts.receipt).data;
    const expectedOrigin = gitHubWorkItemOrigin(host);
    const matchesReceiptUrl = (url: string, number: number) => {
      const parsed = URL.parse(url);
      return Boolean(
        parsed &&
        expectedOrigin &&
        gitHubWorkItemOrigin(parsed.href) === expectedOrigin &&
        parsed.pathname.toLowerCase() === `/${request.owner}/${request.repo}/pull/${number}`.toLowerCase(),
      );
    };
    const receiptMatches =
      record.artifacts.submissionStatus === "confirmed" &&
      record.status !== "failed" &&
      receipt &&
      matchesReceiptUrl(receipt.url, receipt.pullRequestNumber);
    const expectedDraft = receiptMatches
      ? undefined
      : typeof record.intent.isDraft === "boolean"
        ? record.intent.isDraft
        : request.isDraft;
    const observed = replayed
      ? await github.findOpenPullRequestForWorkspace({ ...request, isDraft: expectedDraft }).catch(() => null)
      : failed instanceof GitHubPullRequestCreationUnconfirmed
        ? failed.observed
        : null;
    assertCurrent();
    const verifiedObservation =
      observed &&
      matchesReceiptUrl(observed.url, observed.pullRequestNumber) &&
      (!receipt ||
        (matchesReceiptUrl(receipt.url, receipt.pullRequestNumber) &&
          observed.pullRequestNumber === receipt.pullRequestNumber &&
          (receipt.restId === undefined || observed.restId === receipt.restId) &&
          (receipt.repositoryId === undefined || observed.repositoryId === receipt.repositoryId) &&
          (receipt.sourceRepositoryId === undefined || observed.sourceRepositoryId === receipt.sourceRepositoryId) &&
          (!receipt.nodeId || observed.nodeId === receipt.nodeId)))
        ? observed
        : null;
    if (!receiptMatches || (replayed && !verifiedObservation)) {
      const repositoryUrl = new URL(`${request.owner}/${request.repo}/pulls`, `${host.replace(/\/+$/, "")}/`).href;
      const hint = verifiedObservation
        ? ` Open PR #${verifiedObservation.pullRequestNumber} matches these branches.`
        : "";
      return {
        recovery: {
          operationId: record.operationId,
          url: verifiedObservation?.url || repositoryUrl,
          summary: `GitHub did not confirm pull request creation.${hint} Check GitHub before clearing the creation record.`,
        },
      };
    }
    return {
      result: receipt,
      operationId: record.operationId,
      stackRegistration: record.artifacts.stackRegistration as GitHubPendingStackRegistration | undefined,
    };
  }

  function isGitHubRepositoryInScope(
    connection: ReturnType<typeof getViewerGitHubConnection>["connection"],
    slug: string,
  ): boolean {
    const repository = slug.toLowerCase();
    const owner = repository.split("/")[0];
    return (
      (!connection.repositoryFilters?.length ||
        connection.repositoryFilters.some(
          (name: unknown) => typeof name === "string" && name.toLowerCase() === repository,
        )) &&
      (!connection.ownerFilters?.length ||
        connection.ownerFilters.some((name: unknown) => typeof name === "string" && name.toLowerCase() === owner))
    );
  }

  function assertGitHubRepositoryScope(
    connection: ReturnType<typeof getViewerGitHubConnection>["connection"],
    slug: string,
  ) {
    if (!isGitHubRepositoryInScope(connection, slug))
      throw new Error("The repository is outside the configured GitHub scope.");
  }

  function getScopedActionsConnection(request: { connectionId: string; repository: string }, windowId?: string) {
    const profileId = getViewerProfileId(windowId) || "default";
    const { connection, token } = getViewerGitHubConnection(request.connectionId, windowId, profileId);
    const scope = gitHubLookupConnectionScope(connection);
    assertGitHubRepositoryScope(connection, request.repository);
    return {
      connection,
      token,
      assertCurrent: () => {
        const current = getViewerGitHubConnection(request.connectionId, windowId, profileId);
        if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== scope) {
          throw new Error("GitHub connection changed while loading Actions.");
        }
      },
    };
  }

  function resolveGitHubForkTarget(
    primary: ReturnType<typeof resolveGitHubRepository>,
    snapshot: { remotes?: Record<string, string>; upstream?: string },
    selection: unknown,
  ) {
    const parsed = githubForkTargetSchema.safeParse(selection);
    if (!parsed.success) throw new Error("Select the GitHub fork target again.");
    const { repository, sourceRepository, sourceBranch } = parsed.data;
    const remotes = Object.entries(snapshot.remotes || {}).filter(([name]) => !name.includes(":"));
    const tracking = resolveGitHubTrackingSource(snapshot, primary.host);
    if (
      !tracking ||
      tracking.branch !== sourceBranch ||
      `${tracking.source.owner}/${tracking.source.repo}`.toLowerCase() !== sourceRepository.toLowerCase()
    ) {
      throw new Error("The GitHub tracking branch changed. Review the pull request source.");
    }
    for (const [, remoteUrl] of remotes) {
      const target = parseGitHubRepositoryRemote(remoteUrl, primary.host);
      if (
        target &&
        `${target.owner}/${target.repo}`.toLowerCase() === repository.toLowerCase() &&
        repository.toLowerCase() !== sourceRepository.toLowerCase()
      ) {
        return {
          target: { ...primary, ...target, remoteUrl },
          source: tracking.source,
          sourceBranch,
          sourceRemoteUrl: tracking.remoteUrl,
        };
      }
    }
    throw new Error("The GitHub fork target must be a different configured remote on the same host.");
  }

  function stackBaseConfirmation(
    target: ReturnType<typeof resolveGitHubRepository>,
    rootPath: string,
    sourceBranch: string,
    targetBranch: string,
    profileId: string,
    accountId: string,
    base: GitHubConfirmedStackBase,
  ): string {
    return createHash("sha256")
      .update(JSON.stringify([target, rootPath, sourceBranch, targetBranch, profileId, accountId, base]))
      .digest("hex");
  }

  const rerunPreviews = new Map<string, { id: string; fingerprint: string; expiresAt: number }>();
  const pullRequestMetadataPreviews = new Map<string, { id: string; fingerprint: string; expiresAt: number }>();
  const stackRegistrations = new Set<string>();
  const pullRequestCreations = new Set<string>();

  async function updatePullRequestEntries(
    request: Omit<GitHubPullRequestLabelsRequest, "labels">,
    field: "labels" | "assignees" | "reviewer",
    entries: string[],
    windowId?: string,
  ) {
    if (!windowId || windowId.startsWith("remote:"))
      throw new Error("Update GitHub pull request metadata from the desktop.");
    const slot = JSON.stringify([windowId, field]);
    const workspace = resolveGitWorkspace(request.workspaceId);
    const profileId = workspace.profileId || "default";
    const url = URL.parse(request.pullRequestUrl);
    const match = url?.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)$/);
    const number = Number(match?.[3]);
    if (!url || !match || url.username || url.password || !Number.isSafeInteger(number))
      throw new Error("Choose a GitHub pull request before updating its metadata.");
    const [, owner, repo] = match;
    const repository = `${owner}/${repo}`;
    const resolve = () => {
      assertWorkspaceInViewerProfile(workspace.id, windowId);
      const liveWorkspace = resolveGitWorkspace(workspace.id);
      const root = resolveRootPath(liveWorkspace, request.rootPath ?? "");
      const snapshot = git.getSnapshot(workspace.id, root);
      if (!snapshot?.available) throw new Error("Git workspace is unavailable.");
      const primary = resolveGitHubRepository(liveWorkspace, snapshot);
      const host = gitHubWorkItemOrigin(primary.host);
      const configured = Object.entries(snapshot.remotes || {}).some(([name, remoteUrl]) => {
        if (name.includes(":") || typeof remoteUrl !== "string") return false;
        const remote = parseGitHubRepositoryRemote(remoteUrl, primary.host);
        return remote && `${remote.owner}/${remote.repo}`.toLowerCase() === repository.toLowerCase();
      });
      if (!host || url.origin !== host || request.connectionId !== primary.connectionId || !configured)
        throw new Error("The selected pull request is outside the configured GitHub remotes or account.");
      const session = getViewerGitHubConnection(primary.connectionId, windowId, profileId);
      assertGitHubRepositoryScope(session.connection, repository);
      const linked = liveWorkspace.githubPullRequestLinks?.find(
        (link) =>
          link.rootPath === (root || liveWorkspace.cwd || "") &&
          sameGitHubWorkspacePullRequest(link, {
            connectionId: request.connectionId,
            origin: url.origin,
            repository,
            number,
          }),
      );
      const linkedIdentity = linked && JSON.stringify([linked.nodeId, linked.restId, linked.repositoryId]);
      return { root, session, linked, linkedIdentity, scope: gitHubLookupConnectionScope(session.connection) };
    };
    const initial = resolve();
    const { connection, token } = initial.session;
    const assertCurrent = () => {
      const current = resolve();
      if (
        current.root !== initial.root ||
        current.session.token !== token ||
        current.scope !== initial.scope ||
        current.linkedIdentity !== initial.linkedIdentity
      )
        throw new Error("The GitHub checkout or account changed. Review the change again.");
    };
    for (const [id, preview] of pullRequestMetadataPreviews)
      if (preview.expiresAt <= Date.now()) pullRequestMetadataPreviews.delete(id);
    const previous = pullRequestMetadataPreviews.get(slot);
    if (request.confirmation && previous?.id !== request.confirmation)
      throw new Error("The confirmation expired. Review the change again.");
    const names = [...new Map(entries.map((entry) => [entry.toLowerCase(), entry])).values()];
    const [identity, target] = await Promise.all([
      readGitHub(initial.session, () => github._getAuthenticatedUserIdentity(connection, token)),
      readGitHub(initial.session, () =>
        field === "labels"
          ? github.inspectPullRequestLabels(connection, token, owner, repo, number)
          : field === "assignees"
            ? github.inspectPullRequestAssignees(connection, token, owner, repo, number)
            : github.inspectWorkspaceReviewRequest(connection, token, owner, repo, number, names[0]),
      ),
    ]);
    assertCurrent();
    const repositoryId = field === "reviewer" ? target.revision[1]?.[3]?.toString() : target.repositoryId;
    if (
      (initial.linked?.restId !== undefined && target.id !== initial.linked.restId) ||
      (initial.linked?.nodeId !== undefined && target.nodeId !== initial.linked.nodeId) ||
      (initial.linked?.repositoryId !== undefined && repositoryId !== initial.linked.repositoryId)
    ) {
      throw new Error("The linked GitHub pull request identity changed. Refresh the workspace.");
    }
    if (!identity?.id || !identity.login) throw new Error("GitHub did not verify the selected account.");
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          profileId,
          workspace.id,
          initial.root,
          initial.scope,
          initial.linkedIdentity,
          request.connectionId,
          token,
          url.origin,
          repository.toLowerCase(),
          number,
          target.id,
          target.nodeId,
          identity.id,
          identity.login.toLowerCase(),
          field,
          names,
          ...(field === "reviewer"
            ? [target.reviewer.id, target.reviewer.login.toLowerCase(), target.revision]
            : [target.repositoryId]),
        ]),
      )
      .digest("hex");
    if (!request.confirmation) {
      const confirmation = randomUUID();
      pullRequestMetadataPreviews.set(slot, { id: confirmation, fingerprint, expiresAt: Date.now() + 120_000 });
      return {
        kind: "preview" as const,
        confirmation,
        account: identity.login,
        repository,
        number,
        names: field === "reviewer" ? [target.reviewer.login as string] : names,
      };
    }
    if (
      !previous ||
      previous.expiresAt <= Date.now() ||
      pullRequestMetadataPreviews.get(slot) !== previous ||
      previous.fingerprint !== fingerprint
    )
      throw new Error(`The pull request, account or ${field} changed. Review the change again.`);
    pullRequestMetadataPreviews.delete(slot);
    await readGitHub(initial.session, () => {
      if (field === "labels") {
        return github.addPullRequestLabels(connection, token, owner, repo, number, target, names, assertCurrent);
      }
      if (field === "assignees") {
        return github.addPullRequestAssignees(connection, token, owner, repo, number, target, names, assertCurrent);
      }
      return github.requestWorkspacePullRequestReview(connection, token, owner, repo, number, target, assertCurrent);
    });
    assertCurrent();
    return { kind: "applied" as const, names: field === "reviewer" ? [target.reviewer.login as string] : names };
  }

  function getPendingStackRegistration(
    connectionId: string,
    profileId: string,
    target: {
      repository: string;
      number: number;
      webUrl: string;
      pullRequestNodeId?: string;
      pullRequestRestId?: number;
    },
    summary: Record<string, unknown>,
  ): GitHubPendingStackRegistration | undefined {
    if (!azureReviewStore?.getTrackedPullRequest) return undefined;
    const key = `${connectionId}:${target.repository.toLowerCase()}:${target.number}`;
    const tracked = azureReviewStore.getTrackedPullRequest(key)?.githubPendingStackRegistration;
    const repositoryId = exactGitHubRestId((summary.repository as { id?: unknown } | undefined)?.id);
    const sourceRepositoryId = exactGitHubRestId((summary.sourceRepository as { id?: unknown } | undefined)?.id);
    const matchesTarget = (registration: GitHubPendingStackRegistration) =>
      registration.profileId === profileId &&
      registration.origin === gitHubWorkItemOrigin(target.webUrl) &&
      (registration.repositoryId === undefined || registration.repositoryId === repositoryId) &&
      (registration.sourceRepositoryId === undefined ||
        String(registration.sourceRepositoryId) === sourceRepositoryId) &&
      (!registration.pullRequestNodeId || registration.pullRequestNodeId === target.pullRequestNodeId) &&
      (registration.pullRequestRestId === undefined || registration.pullRequestRestId === target.pullRequestRestId);
    if (tracked !== undefined) return tracked && matchesTarget(tracked) ? tracked : undefined;
    const matches = ctx.operations?.list(profileId).flatMap((record) => {
      if (
        record.kind !== "github-pr-create" ||
        record.intent.connectionId !== connectionId ||
        record.artifacts.submissionStatus !== "confirmed"
      ) {
        return [];
      }
      const receipt = record.artifacts.receipt as { url?: unknown; pullRequestNumber?: unknown } | undefined;
      const registration = record.artifacts.stackRegistration as GitHubPendingStackRegistration | undefined;
      return registration &&
        matchesTarget(registration) &&
        typeof receipt?.url === "string" &&
        receipt.url.toLowerCase() === target.webUrl.toLowerCase() &&
        receipt.pullRequestNumber === target.number
        ? [registration]
        : [];
    });
    return matches?.length === 1 ? matches[0] : undefined;
  }

  async function finishStackRegistration(
    connectionId: string,
    owner: string,
    repo: string,
    number: number,
    profileId: string,
    windowId: string | undefined,
    liveNodeId?: string | null,
    liveRestId?: number | null,
  ): Promise<{ status: "registered"; stackNumber: number } | { status: "pending" }> {
    const key = `${connectionId}:${owner.toLowerCase()}/${repo.toLowerCase()}:${number}`;
    const registration = azureReviewStore.getTrackedPullRequest(key)?.githubPendingStackRegistration as
      GitHubPendingStackRegistration | undefined;
    if (!registration || registration.profileId !== profileId) {
      throw new Error("No pending GitHub stack registration was found for this pull request.");
    }
    // Only a transient condition stays "pending" without a cause: another
    // registration of this PR in flight.
    // Every real failure throws, so the user-initiated retry reaches the toast
    // and strideterm.log (through handle()), and PR creation logs it.
    if (
      (liveNodeId !== undefined && registration.pullRequestNodeId && registration.pullRequestNodeId !== liveNodeId) ||
      (liveRestId !== undefined &&
        registration.pullRequestRestId !== undefined &&
        registration.pullRequestRestId !== liveRestId)
    ) {
      throw new Error("The GitHub pull request identity changed. Open the pull request again.");
    }
    const lockKeys = gitHubPullRequestLockKeys([registration.origin], `${owner}/${repo}`, number, {
      nodeId: registration.pullRequestNodeId ?? liveNodeId ?? undefined,
      restId: registration.pullRequestRestId ?? liveRestId ?? undefined,
    });
    if (lockKeys.some((key) => stackRegistrations.has(key))) return { status: "pending" };
    for (const lockKey of lockKeys) stackRegistrations.add(lockKey);
    try {
      const { connection, token } = getViewerGitHubConnection(connectionId, windowId, profileId);
      assertGitHubRepositoryScope(connection, `${owner}/${repo}`);
      const scope = gitHubLookupConnectionScope(connection);
      const identity = await readGitHub({ connection, token }, () =>
        github._getAuthenticatedUserIdentity(connection, token),
      );
      if (
        identity?.id !== registration.accountId ||
        gitHubWorkItemOrigin(connection.hostUrl || "https://github.com") !== registration.origin
      ) {
        throw new Error("The GitHub stack registration belongs to another account.");
      }
      const assertCurrent = () => {
        const live = getViewerGitHubConnection(connectionId, windowId, profileId);
        if (
          live.token !== token ||
          gitHubLookupConnectionScope(live.connection) !== scope ||
          azureReviewStore.getTrackedPullRequest(key)?.githubPendingStackRegistration !== registration
        ) {
          throw new Error("The GitHub connection changed during stack registration.");
        }
      };
      assertCurrent();
      const stackNumber = await readGitHub({ connection, token }, () =>
        github.registerPullRequestInStack(connection, token, owner, repo, number, registration, assertCurrent),
      );
      if (
        !Number.isSafeInteger(stackNumber) ||
        stackNumber < 1 ||
        (registration.base.status === "append" && stackNumber !== registration.base.stackNumber)
      ) {
        throw new Error("GitHub did not confirm the expected stack for this pull request.");
      }
      await azureReviewStore.upsertTrackedPullRequest(key, { githubPendingStackRegistration: null }, assertCurrent);
      return { status: "registered", stackNumber };
    } finally {
      for (const lockKey of lockKeys) stackRegistrations.delete(lockKey);
    }
  }

  function getCurrentGitHubIssueConnection(connectionId: string, windowId: string | undefined, source?: "mobile") {
    const remote = windowId?.startsWith("remote:") === true;
    if (remote && source !== "mobile") throw new Error("Update GitHub issues from the desktop.");
    const viewerProfile = getViewerProfileId(windowId);
    if (source === "mobile" && (!remote || !viewerProfile)) {
      throw new Error("Posting GitHub issue comments requires a mobile session bound to a profile.");
    }
    const profileId = viewerProfile || "default";
    const { connection, token } = getViewerGitHubConnection(connectionId, windowId, profileId);
    const scope = gitHubLookupConnectionScope(connection);
    const assertCurrent = () => {
      if (source === "mobile" && getViewerProfileId(windowId) !== profileId) {
        throw new Error("The profile changed while accessing GitHub.");
      }
      const current = getViewerGitHubConnection(connectionId, windowId, profileId);
      if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== scope) {
        throw new Error("The GitHub connection changed while updating the issue.");
      }
    };
    return { connection, token, assertCurrent };
  }

  async function resolveGitHubIssueWorkItem(
    ref: GitHubIssueLinkRef & { origin?: string },
    windowId?: string,
    includePreview = false,
  ) {
    const { connection, token, assertCurrent } = getCurrentGitHubIssueConnection(ref.connectionId, windowId);
    assertGitHubRepositoryScope(connection, ref.repository);
    const repository = ref.repository.toLowerCase();
    const origin = gitHubWorkItemOrigin(connection.hostUrl || "https://github.com");
    if (!origin || (ref.origin !== undefined && ref.origin !== origin)) {
      throw new Error("The GitHub issue host changed. Open the issue again.");
    }
    const result: GitHubIssueSearchResult = await readGitHub({ connection, token }, () =>
      github.searchIssues(connection, token, {
        query: `${ref.repository}#${ref.number}`,
        expectedIssueId: ref.issueId,
        ...(includePreview && { includePreview: true }),
      }),
    );
    const expectedUrl = new URL(`/${ref.repository}/issues/${ref.number}`, origin).href;
    const issue = result.exact && result.issues.length === 1 && result.issues[0];
    if (
      !issue ||
      issue.url.toLowerCase() !== expectedUrl.toLowerCase() ||
      issue.connectionId !== ref.connectionId ||
      issue.id !== ref.issueId ||
      issue.number !== ref.number ||
      issue.repository.toLowerCase() !== repository
    ) {
      throw new Error("GitHub did not return the selected issue.");
    }
    const item: GitHubWorkItem = {
      ref: { ...ref, origin, repository: issue.repository },
      summary: issue.title.slice(0, 500),
      status: issue.state,
    };
    assertCurrent();
    return { item, assertCurrent, issue };
  }

  // ---------------------------------------------------------------------------
  // Internal MCP (agent) entry points. `windowId` is always an agent viewer id (see viewer-id.ts): a desktop-class
  // caller bound to the profile of the agent's tab, so every guard below that the UI handlers apply to a viewer
  // applies to the agent in the same way. They exist because the UI handlers are keyed on a workspace or on a
  // synced pull request, which an agent that names a repository and a number does not have.
  // ---------------------------------------------------------------------------
  function agentGitHubSession(connectionId: string, windowId: string | undefined) {
    if (!windowId || windowId.startsWith("remote:"))
      throw new Error("GitHub tools are available to an agent on this desktop only.");
    const profileId = getViewerProfileId(windowId);
    if (!profileId) throw new Error("The agent's profile is no longer available.");
    return { profileId, ...getViewerGitHubConnection(connectionId, windowId, profileId) };
  }

  // An agent that writes several times in a row (comment, labels, action) used to start one full sync of every
  // connection per write. The refresh is background work nobody awaits, so a trailing debounce merges a burst
  // into one sync that runs once the writes pause, or at the latest after a maximum wait so a steady stream of writes
  // cannot defer it forever. User-initiated refreshes the UI awaits do not go through this.
  const agentRefreshDelayMs = 4000;
  const agentRefreshMaxWaitMs = 15_000;
  let agentRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let agentRefreshFirstAt = 0;
  const agentRefreshReasons = new Set<string>();
  function scheduleAgentRefresh(reason: string) {
    if (agentRefreshReasons.size === 0) agentRefreshFirstAt = Date.now();
    agentRefreshReasons.add(reason);
    if (agentRefreshTimer) clearTimeout(agentRefreshTimer);
    const delay = Math.max(0, Math.min(agentRefreshDelayMs, agentRefreshFirstAt + agentRefreshMaxWaitMs - Date.now()));
    agentRefreshTimer = setTimeout(() => {
      agentRefreshTimer = undefined;
      const reasons = [...agentRefreshReasons];
      agentRefreshReasons.clear();
      refreshGitHub().catch((error: unknown) => {
        log.warn("GitHub refresh after agent writes failed", { reasons, error: errorMessage(error) });
      });
    }, delay);
    // A pending refresh must not keep the process alive.
    agentRefreshTimer.unref?.();
  }

  /** Looks a pull request up on the connection of the agent's profile and seeds it, so prKey based calls work. */
  async function agentLookupPullRequest(
    request: { connectionId: string; repository: string; number: number },
    windowId: string | undefined,
    // The writes that name the pull request by repository and number need no summary of its reviews and comments.
    { identityOnly = false }: { identityOnly?: boolean } = {},
  ) {
    const session = agentGitHubSession(request.connectionId, windowId);
    assertGitHubRepositoryScope(session.connection, request.repository);
    const scope = gitHubLookupConnectionScope(session.connection);
    const workspaces = getState().workspaces.filter(
      (workspace) => (workspace.profileId || "default") === session.profileId,
    );
    const { result, summary } = await readGitHub(session, () =>
      github.findPullRequestByReference(
        session.connection,
        session.token,
        `${request.repository}#${request.number}`,
        request.repository,
        workspaces,
        ...(identityOnly ? [{ identityOnly }] : []),
      ),
    );
    const assertCurrent = () => {
      const current = getViewerGitHubConnection(request.connectionId, windowId, session.profileId);
      if (current.token !== session.token || gitHubLookupConnectionScope(current.connection) !== scope)
        throw new Error("The GitHub connection changed while the pull request was in use.");
    };
    assertCurrent();
    if (!identityOnly) {
      if (String(summary.connectionId || "") !== request.connectionId)
        throw new Error("GitHub did not return the pull request on the selected connection.");
      github.seedPullRequestSummary(result.prKey, summary);
    }
    return { ...session, prKey: result.prKey as string, result: result as GitHubPullRequestLookup, assertCurrent };
  }

  const gitHubDevelopmentCheckoutFlights = new Set<string>();

  // Testing and saving must use the same profile and destination checks before reading a saved PAT.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function checkConnection(connection: any, callerWindowProfileId: string) {
    const normalizedInput = normalizeGH(connection);
    const connectionId = String(normalizedInput.id || `gh-${randomUUID()}`);
    // The secret ref is derived from the id, never taken from the request
    // (shared/connection-secret.ts). An edit that sends no PAT may reuse the
    // stored one only while both hosts it is sent to are unchanged.
    const resolvedProfileId = connection.profileId || callerWindowProfileId || "default";
    if (callerWindowProfileId && resolvedProfileId !== callerWindowProfileId) {
      throw new Error("Cross-profile refused: the GitHub connection belongs to another profile.");
    }
    const existingConnection = getGitHubSettings().connections?.find(
      (item: ReturnType<typeof getViewerGitHubConnection>["connection"]) => item.id === connectionId,
    );
    if (existingConnection && (existingConnection.profileId || "default") !== resolvedProfileId) {
      throw new Error("Cross-profile refused: the GitHub connection belongs to another profile.");
    }
    const tokenRef = connectionSecretRef(connectionId);
    const sameHosts = (saved: { hostUrl?: string; apiBaseUrl?: string } | undefined) =>
      Boolean(saved) &&
      trimTrailingSlash(String(saved?.hostUrl || "https://github.com")) ===
        trimTrailingSlash(String(normalizedInput.hostUrl || "https://github.com")) &&
      trimTrailingSlash(String(saved?.apiBaseUrl || deriveApiBaseUrl(saved?.hostUrl))) ===
        trimTrailingSlash(String(normalizedInput.apiBaseUrl || deriveApiBaseUrl(normalizedInput.hostUrl)));
    const pat =
      String(connection.pat || "").trim() || (sameHosts(existingConnection) ? credentialStore.getSecret(tokenRef) : "");
    if (!pat) {
      throw new ClientRequestError(
        "A PAT is required: the stored one is reused only while the hosts are unchanged, so enter the PAT again.",
      );
    }
    const verification = await github.verifyConnection({ ...normalizedInput, pat });
    return {
      normalizedInput,
      connectionId,
      callerWindowProfileId,
      tokenRef,
      pat,
      verification,
      resolvedProfileId,
      sameHosts,
    };
  }

  /** A paired phone reads only the audit rows of its own profile's connections; other callers pass no viewer. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function scopeAuditFilters(filters: any, phoneViewerId?: string): any {
    if (!phoneViewerId) return filters;
    const profileId = getViewerProfileId(phoneViewerId);
    if (!profileId) throw new Error("The calling profile is no longer available.");
    const ids: string[] = getGitHubConnections(getState())
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((c: any) => (c.profileId || "default") === profileId)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((c: any) => String(c.id));
    if (filters?.connectionId && !ids.includes(String(filters.connectionId))) {
      throw new Error(
        `Cross-profile refused: GitHub connection ${String(filters.connectionId)} is not in profile ${profileId}.`,
      );
    }
    return { ...filters, connectionIds: ids };
  }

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
    ): Promise<GitHubActionsCommandResult> {
      const request = gitHubActionsCommandSchema.parse(payload);
      const profileId = getViewerProfileId(windowId);
      const operations = ctx.operations;
      if (!windowId || windowId.startsWith("remote:") || !profileId || !operations) {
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
      if (!replayed) await operations.waitForCompletion(record.operationId);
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
      return { kind: operations.isRunning(record.operationId) ? "pending" : "uncertain" };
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

    async searchGitHubPullRequests(payload: unknown, windowId?: string) {
      const { connectionId, ...search } = githubPullRequestSearchSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(connectionId, windowId, profileId);
      const scope = gitHubLookupConnectionScope(connection);
      const result = await readGitHub({ connection, token }, () =>
        github.searchPullRequestsByTitle(connection, token, search),
      );
      const current = getViewerGitHubConnection(connectionId, windowId, profileId);
      if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== scope) {
        throw new Error("GitHub connection changed while searching pull requests.");
      }
      return result;
    },

    async listGitHubClosedPullRequests(payload: unknown, windowId?: string) {
      const { connectionId, page } = githubClosedPullRequestsSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(connectionId, windowId, profileId);
      const scope = gitHubLookupConnectionScope(connection);
      const result = await readGitHub({ connection, token }, () =>
        github.listRecentlyClosedPullRequests(connection, token, page),
      );
      const current = getViewerGitHubConnection(connectionId, windowId, profileId);
      if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== scope) {
        throw new Error("GitHub connection changed while loading closed pull requests.");
      }
      return result;
    },

    async changeGitHubWorkspacePullRequest(payload: unknown, windowId?: string) {
      const request = gitHubWorkspacePullRequestChangeSchema.parse(payload);
      const { workspaceId, action, target } = request;
      assertWorkspaceInViewerProfile(workspaceId, windowId);
      const workspace = resolveGitWorkspace(workspaceId);
      const profileId = workspace.profileId || "default";
      const rootPath = resolveRootPath(workspace, request.rootPath ?? "");
      const checkoutPath = rootPath || workspace.cwd || "";
      const original = workspace.githubPullRequestLinks?.find((link) => link.rootPath === checkoutPath);
      if (action !== "link" && !sameGitHubWorkspacePullRequest(original, target))
        throw new Error("The linked pull request changed. Refresh the workspace.");
      if (action === "link" && original && !sameGitHubWorkspacePullRequest(original, target))
        throw new Error("Unlink the current pull request before linking another pull request to this checkout.");
      let next: GitHubWorkspacePullRequest | undefined;
      let assertCurrent = () => assertWorkspaceInViewerProfile(workspaceId, windowId);
      if (action !== "unlink") {
        const branches = action === "link" ? request : original;
        if (!branches) throw new Error("The linked pull request is unavailable.");
        const resolve = () => {
          assertWorkspaceInViewerProfile(workspaceId, windowId);
          const current = resolveGitWorkspace(workspaceId);
          const root = resolveRootPath(current, request.rootPath ?? "");
          const snapshot = git.getSnapshot(workspaceId, root);
          if (
            !snapshot?.available ||
            current.review?.prKey ||
            (current.profileId || "default") !== profileId ||
            (root || current.cwd || "") !== checkoutPath
          )
            throw new Error("Choose the original Git checkout before linking a pull request.");
          const primary = resolveGitHubRepository(current, snapshot);
          const tracking = resolveGitHubTrackingSource(snapshot, primary.host);
          const source = tracking?.source;
          const configured = Object.entries(snapshot.remotes || {}).some(([name, remoteUrl]) => {
            if (name.includes(":") || typeof remoteUrl !== "string") return false;
            const remote = parseGitHubRepositoryRemote(remoteUrl, primary.host);
            return remote && `${remote.owner}/${remote.repo}`.toLowerCase() === target.repository.toLowerCase();
          });
          if (
            !source ||
            tracking.branch !== branches.sourceBranch ||
            `${source.owner}/${source.repo}`.toLowerCase() !== branches.sourceRepository.toLowerCase() ||
            target.connectionId !== primary.connectionId ||
            target.origin !== gitHubWorkItemOrigin(primary.host) ||
            !configured
          )
            throw new Error("The GitHub tracking branch, target remote or account changed.");
          const session = getViewerGitHubConnection(target.connectionId, windowId, profileId);
          assertGitHubRepositoryScope(session.connection, target.repository);
          return { ...session, scope: gitHubLookupConnectionScope(session.connection), branch: snapshot.branch };
        };
        const session = resolve();
        assertCurrent = () => {
          const current = resolve();
          if (current.token !== session.token || current.scope !== session.scope || current.branch !== session.branch)
            throw new Error("The GitHub checkout or account changed while loading the pull request.");
        };
        const reference = gitHubWorkspacePullRequestUrl(target);
        const result = await readGitHub(session, () =>
          github.inspectWorkspacePullRequest(session.connection, session.token, reference),
        );
        assertCurrent();
        if (
          (original?.nodeId && result.nodeId !== original.nodeId) ||
          (original?.restId !== undefined && result.restId !== original.restId) ||
          (original?.repositoryId !== undefined && result.repositoryId !== original.repositoryId) ||
          (request.action === "link" && request.target.nodeId && result.nodeId !== request.target.nodeId)
        ) {
          throw new Error("The GitHub pull request identity changed. Refresh the workspace.");
        }
        if (
          result.number !== target.number ||
          result.repository.toLowerCase() !== target.repository.toLowerCase() ||
          result.webUrl.toLowerCase() !== reference.toLowerCase() ||
          (action === "link" && result.state !== "open") ||
          result.sourceRepository?.toLowerCase() !== branches.sourceRepository.toLowerCase() ||
          result.sourceBranch !== branches.sourceBranch ||
          result.targetBranch !== branches.targetBranch
        )
          throw new Error("The pull request no longer matches the verified repository and branches.");
        next = gitHubWorkspacePullRequestSchema.parse({
          ...target,
          ...(result.nodeId && { nodeId: result.nodeId }),
          ...(result.restId !== undefined && { restId: result.restId }),
          ...(result.repositoryId !== undefined && { repositoryId: result.repositoryId }),
          rootPath: checkoutPath,
          sourceRepository: result.sourceRepository,
          sourceBranch: result.sourceBranch,
          targetBranch: result.targetBranch,
          state: result.state,
          draft: result.draft,
          ...(result.checks ? { checks: result.checks } : {}),
        });
      }
      await store.mutate((draft: AppState) => {
        assertCurrent();
        const current = findWorkspace(draft, workspaceId);
        const links: GitHubWorkspacePullRequest[] = current?.githubPullRequestLinks || [];
        if (
          !current ||
          (current.profileId || "default") !== profileId ||
          JSON.stringify(links.find((link) => link.rootPath === checkoutPath)) !== JSON.stringify(original)
        )
          throw new Error("The linked pull request changed. Refresh the workspace.");
        current.githubPullRequestLinks = [
          ...links.filter((link) => link.rootPath !== checkoutPath),
          ...(next ? [next] : []),
        ];
      });
      broadcastState();
      return getPayload();
    },
    async lookupGitHubPullRequest(
      payload: GitHubPullRequestLookupRequest,
      windowId?: string,
      signal?: AbortSignal,
    ): Promise<GitHubPullRequestLookup> {
      const {
        connectionId,
        reference,
        repository,
        includeStack,
        mergeRequestId,
        includeFiles,
        fileListPage,
        filePath,
        expectedHeadSha,
        expectedBaseSha,
        activityPage,
        reviewThread,
        expectedActivityNodeId,
        expectedActivityRestId,
        expectedDiffNodeId,
        expectedDiffRestId,
      } = githubPullRequestLookupSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(connectionId, windowId, profileId);
      const connectionScope = gitHubLookupConnectionScope(connection);
      const workspaces = getState().workspaces.filter((workspace) => (workspace.profileId || "default") === profileId);
      signal?.throwIfAborted();
      const { result, summary } = await readGitHub({ connection, token }, () =>
        github.findPullRequestByReference(connection, token, reference, repository || "", workspaces, {
          ...(includeStack && { includeStack }),
          ...(mergeRequestId && { mergeRequestId }),
          includeFiles,
          ...(fileListPage && { fileListPage }),
          filePath,
          expectedHeadSha,
          expectedBaseSha,
          activityPage,
          expectedActivityNodeId,
          expectedActivityRestId,
          expectedDiffNodeId,
          expectedDiffRestId,
          ...(reviewThread && { reviewThread }),
          ...(signal && { signal }),
        }),
      );
      signal?.throwIfAborted();
      const current = getViewerGitHubConnection(connectionId, windowId, profileId);
      if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== connectionScope) {
        throw new Error("GitHub connection changed while loading the pull request.");
      }
      if (
        activityPage !== undefined ||
        reviewThread ||
        mergeRequestId ||
        ((includeFiles || filePath) && !includeStack)
      ) {
        return result;
      }
      github.seedPullRequestSummary(result.prKey, summary);
      const canWorkHere =
        !windowId?.startsWith("remote:") &&
        result.state === "open" &&
        summary.role === "author" &&
        Boolean(summary.existingWorkspaceId && !summary.reviewWorkspaceId);
      const detail = canWorkHere ? { ...result, canWorkHere } : result;
      const pending = getPendingStackRegistration(connectionId, profileId, result, summary);
      return pending?.profileId === profileId && !windowId?.startsWith("remote:")
        ? {
            ...detail,
            stackRegistrationPending: true,
          }
        : detail;
    },

    async retryGitHubStackRegistration(payload: unknown, windowId?: string) {
      if (windowId?.startsWith("remote:")) throw new Error("Register GitHub stacks from the desktop.");
      const { connectionId, reference, expectedNodeId, expectedRestId } =
        githubStackRegistrationRetrySchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(connectionId, windowId, profileId);
      const { repo: repository, number } = resolveGitHubPullRequestReference(connection, reference);
      assertGitHubRepositoryScope(connection, repository);
      const scope = gitHubLookupConnectionScope(connection);
      const assertCurrent = () => {
        const live = getViewerGitHubConnection(connectionId, windowId, profileId);
        if (live.token !== token || gitHubLookupConnectionScope(live.connection) !== scope) {
          throw new Error("The GitHub connection changed while loading the pending stack registration.");
        }
      };
      const { result, summary } = await readGitHub({ connection, token }, () =>
        github.findPullRequestByReference(connection, token, reference, "", [], {
          expectedDiffNodeId: expectedNodeId,
          expectedDiffRestId: expectedRestId,
        }),
      );
      assertCurrent();
      assertGitHubRepositoryScope(connection, result.repository);
      if (
        result.repository.toLowerCase() !== repository.toLowerCase() ||
        result.number !== number ||
        (expectedNodeId && result.pullRequestNodeId !== expectedNodeId) ||
        (expectedRestId !== undefined && result.pullRequestRestId !== expectedRestId)
      ) {
        throw new Error("The GitHub pull request identity changed. Open the pull request again.");
      }
      const [owner, repo] = result.repository.split("/");
      const key = `${connectionId}:${result.repository.toLowerCase()}:${result.number}`;
      const pending = getPendingStackRegistration(connectionId, profileId, result, summary);
      const tracked = azureReviewStore.getTrackedPullRequest(key)?.githubPendingStackRegistration;
      if (tracked && !pending) {
        throw new Error(
          "The pending GitHub stack registration no longer matches this pull request. Open the pull request again.",
        );
      }
      if (pending && tracked === undefined) {
        await azureReviewStore.upsertTrackedPullRequest(
          key,
          { connectionId, githubPendingStackRegistration: pending },
          () => {
            assertCurrent();
            if (azureReviewStore.getTrackedPullRequest(key)?.githubPendingStackRegistration !== undefined) {
              throw new Error("The pending GitHub stack registration changed. Refresh the pull request.");
            }
          },
        );
      }
      assertCurrent();
      return finishStackRegistration(
        connectionId,
        owner,
        repo,
        result.number,
        profileId,
        windowId,
        result.pullRequestNodeId ?? null,
        result.pullRequestRestId ?? null,
      );
    },

    async setGitHubPullRequestFollow(payload: unknown, windowId?: string) {
      if (windowId?.startsWith("remote:")) throw new Error("Manage followed GitHub pull requests from the desktop.");
      const { connectionId, reference, follow, expectedNodeId, expectedRestId } =
        githubPullRequestFollowSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      if (!follow) {
        const resolveAccount = () => findOwnedConnection(getGitHubConnections(getState()), connectionId, profileId);
        const connection = resolveAccount();
        if (!connection) throw new Error("The GitHub connection is unavailable.");
        const scope = gitHubLookupConnectionScope(connection);
        const assertCurrent = () => {
          const live = resolveAccount();
          if (
            (getViewerProfileId(windowId) || "default") !== profileId ||
            !live ||
            gitHubLookupConnectionScope(live) !== scope
          ) {
            throw new Error("The GitHub connection changed while removing the followed pull request.");
          }
        };
        await github.unfollowPullRequestByReference(
          connection,
          reference,
          expectedNodeId,
          assertCurrent,
          expectedRestId,
        );
        assertCurrent();
        return { followed: false };
      }
      const { connection, token } = getViewerGitHubConnection(connectionId, windowId, profileId);
      const { repo: repository, number } = resolveGitHubPullRequestReference(connection, reference);
      assertGitHubRepositoryScope(connection, repository);
      const scope = gitHubLookupConnectionScope(connection);
      const { result, summary } = await readGitHub({ connection, token }, () =>
        github.findPullRequestByReference(connection, token, reference, "", [], {
          expectedDiffNodeId: expectedNodeId,
          expectedDiffRestId: expectedRestId,
        }),
      );
      const assertCurrent = () => {
        const current = getViewerGitHubConnection(connectionId, windowId, profileId);
        if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== scope) {
          throw new Error("GitHub connection changed while verifying the pull request.");
        }
      };
      assertCurrent();
      if (
        result.repository?.toLowerCase() !== repository.toLowerCase() ||
        result.number !== number ||
        (expectedNodeId && result.pullRequestNodeId !== expectedNodeId) ||
        (expectedRestId !== undefined && result.pullRequestRestId !== expectedRestId)
      ) {
        throw new Error("The GitHub pull request identity changed. Open the pull request again.");
      }
      const repositoryId = exactGitHubRestId((summary?.repository as { id?: unknown } | undefined)?.id);
      const sourceRepositoryId = exactGitHubRestId((summary?.sourceRepository as { id?: unknown } | undefined)?.id);
      await github.setPullRequestFollow(connection, result, follow, assertCurrent, {
        repositoryId,
        sourceRepositoryId,
      });
      assertCurrent();
      return {
        followed: github.isPullRequestFollowed(
          connection,
          result.prKey,
          result.pullRequestNodeId ?? null,
          result.pullRequestRestId ?? null,
          { repositoryId, sourceRepositoryId },
        ),
      };
    },

    async manageGitHubProject(payload: GitHubProjectManageRequest, windowId?: string): Promise<SavedGitHubProject[]> {
      if (windowId?.startsWith("remote:")) throw new Error("Manage attached GitHub projects from the desktop.");
      const request = githubProjectManageSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(request.connectionId, windowId, profileId);
      const scope = gitHubLookupConnectionScope(connection);
      const confirmed: SavedGitHubProject | null =
        request.action === "attach"
          ? await readGitHub({ connection, token }, () => github.attachProject(connection, token, request.url))
          : null;
      const current = getViewerGitHubConnection(request.connectionId, windowId, profileId);
      if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== scope)
        throw new Error("GitHub connection changed while verifying the project.");
      let result: SavedGitHubProject[] = [];
      await store.mutate((draft: AppState) => {
        const connections = draft.settings.integrations.github.connections as Array<{
          id: string;
          profileId?: string;
          hostUrl?: string;
          apiBaseUrl?: string;
          tokenRef?: string;
          enabled?: boolean;
          projects?: SavedGitHubProject[];
        }>;
        const saved = findOwnedConnection(connections, request.connectionId, profileId);
        if (
          (getViewerProfileId(windowId) || "default") !== profileId ||
          !saved ||
          saved.enabled === false ||
          gitHubLookupConnectionScope(saved) !== scope ||
          credentialStore.getSecret(saved.tokenRef || "") !== token
        )
          throw new Error("GitHub connection changed while saving the project.");
        const projectId = request.action === "remove" ? request.projectId : confirmed?.projectId;
        const viewId = request.action === "remove" ? request.viewId : confirmed?.viewId;
        result = (saved.projects || []).filter((item) => item.projectId !== projectId || item.viewId !== viewId);
        if (confirmed) result.push(confirmed);
        if (result.length > 50) throw new Error("Remove an attached view before adding more GitHub Projects.");
        saved.projects = result;
      });
      github.updateProjectAttachments(request.connectionId, result);
      broadcastState();
      return result;
    },

    async getGitHubProjectBoard(
      payload: GitHubProjectBoardRequest,
      windowId?: string,
      signal?: AbortSignal,
    ): Promise<GitHubProjectBoard> {
      const request = githubProjectBoardSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(request.connectionId, windowId, profileId);
      const findProject = (projects: SavedGitHubProject[] | undefined) =>
        projects?.find((item) => item.projectId === request.projectId && item.viewId === request.viewId);
      const project = findProject(connection.projects);
      if (!project) throw new Error("This project view is not attached to the selected GitHub account.");
      const scope = gitHubLookupConnectionScope(connection);
      const confirmedProject = { ...project };
      const verifyConnection = () => {
        const current = getViewerGitHubConnection(request.connectionId, windowId, profileId);
        const saved = findProject(current.connection.projects);
        if (
          current.token !== token ||
          gitHubLookupConnectionScope(current.connection) !== scope ||
          !saved ||
          saved.accountId !== confirmedProject.accountId ||
          saved.url !== confirmedProject.url
        ) {
          throw new Error("The GitHub project connection changed while loading the board.");
        }
      };
      try {
        signal?.throwIfAborted();
        const response = await readGitHub({ connection, token }, () =>
          github.getProjectBoard(connection, token, confirmedProject, request.cursor, request.sourceDraftId, signal, {
            // An agent walks the pages itself; the UI keeps revalidating the saved view on every page.
            reuseResolved: Boolean(parseAgentViewerId(windowId) || parseAgentProfileViewerId(windowId)),
          }),
        );
        signal?.throwIfAborted();
        verifyConnection();
        return response;
      } catch (cause) {
        signal?.throwIfAborted();
        if (!request.cursor || !isTemporaryProjectReadFailure(cause)) throw cause;
        verifyConnection();
        throw new Error(gitHubProjectPageRetryMessage, { cause });
      }
    },

    async setGitHubProjectCardField(payload: GitHubProjectFieldChangeRequest, windowId?: string) {
      if (windowId?.startsWith("remote:")) throw new Error("Update GitHub project cards from the desktop.");
      const request = githubProjectFieldChangeSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(request.connectionId, windowId, profileId);
      const findProject = (projects: SavedGitHubProject[] | undefined) =>
        projects?.find((item) => item.projectId === request.projectId && item.viewId === request.viewId);
      const project = findProject(connection.projects);
      if (!project) throw new Error("This project view is not attached to the selected GitHub account.");
      const confirmedProject = { ...project };
      const scope = gitHubLookupConnectionScope(connection);
      const assertCurrent = () => {
        const current = getViewerGitHubConnection(request.connectionId, windowId, profileId);
        const saved = findProject(current.connection.projects);
        if (
          current.token !== token ||
          gitHubLookupConnectionScope(current.connection) !== scope ||
          !saved ||
          saved.accountId !== confirmedProject.accountId ||
          saved.url !== confirmedProject.url
        ) {
          throw new Error("The GitHub project connection changed. Refresh the project before updating a card.");
        }
      };
      // A card field (a status, for one) shows in the issue detail and its project fields, so it is an issue write too.
      const result = await withIssueWrite(connection, token, () =>
        readGitHub({ connection, token }, () =>
          github.setProjectCardField(connection, token, confirmedProject, request, () => {
            assertCurrent();
          }),
        ),
      );
      assertCurrent();
      return result;
    },

    async updateGitHubIssue(payload: GitHubIssueUpdateRequest, windowId?: string, source?: "mobile") {
      const request = githubIssueUpdateSchema.parse(payload);
      if (source === "mobile" && request.action !== "comment") {
        throw new Error("Only posting a GitHub issue comment is available to this mobile session.");
      }
      const { connection, token, assertCurrent } = getCurrentGitHubIssueConnection(
        request.connectionId,
        windowId,
        source,
      );
      assertGitHubRepositoryScope(connection, request.repository);
      const result = await withIssueWrite(connection, token, () =>
        readGitHub({ connection, token }, () => github.updateIssue(connection, token, request, assertCurrent)),
      );
      assertCurrent();
      return result;
    },

    /** Changes an issue's status. Desktop only, like every other issue write; the repository must be in scope. */
    async setGitHubIssueStatus(payload: GitHubIssueStatusChangeRequest, windowId?: string) {
      const request = githubIssueStatusChangeSchema.parse(payload);
      const { connection, token, assertCurrent } = getCurrentGitHubIssueConnection(request.connectionId, windowId);
      assertGitHubRepositoryScope(connection, request.repository);
      const result = await withIssueWrite(connection, token, () =>
        readGitHub({ connection, token }, () => github.setIssueStatus(connection, token, request, assertCurrent)),
      );
      assertCurrent();
      if (result.state === "confirmed") {
        // A status can close or reopen the issue, so the state stored on linked work items follows it. The write
        // itself succeeded: a failed sync is only logged, and the next link or read corrects the stored state.
        const origin = gitHubWorkItemOrigin(connection.hostUrl || "https://github.com");
        const profileId = getViewerProfileId(windowId) || "default";
        const { id: issueId, state } = result.issue;
        try {
          await store.mutate((draft: AppState) => {
            assertCurrent();
            for (const workspace of draft.workspaces) {
              if ((workspace.profileId || "default") !== profileId) continue;
              for (const item of workspace.githubWorkItems || []) {
                if (
                  item.ref.origin === origin &&
                  item.ref.connectionId === request.connectionId &&
                  item.ref.issueId === issueId
                ) {
                  item.status = state;
                }
              }
            }
          });
          broadcastState();
        } catch (error) {
          log.warn("linked GitHub issue state not refreshed after a status change", { error: errorMessage(error) });
        }
      }
      return result;
    },

    async createGitHubIssue(payload: GitHubIssueCreateRequest, windowId?: string) {
      const request = githubIssueCreateSchema.parse(payload);
      const { connection, token, assertCurrent } = getCurrentGitHubIssueConnection(request.connectionId, windowId);
      if (!isGitHubRepositoryInScope(connection, request.repository)) {
        return { state: "rejected" as const, message: "The repository is outside the configured GitHub scope." };
      }
      const result = await withIssueWrite(connection, token, () =>
        readGitHub({ connection, token }, () => github.createIssue(connection, token, request, assertCurrent)),
      );
      assertCurrent();
      return result;
    },

    /** Whether `gh` can upload attachments for this connection. Desktop only: it reveals the host's `gh` login. */
    async getGitHubCliStatus(payload: GitHubCliStatusRequest, windowId?: string): Promise<GitHubCliStatus> {
      const request = githubCliStatusSchema.parse(payload);
      const { connection } = getCurrentGitHubIssueConnection(request.connectionId, windowId);
      return githubCliStatus({
        host: URL.parse(String(connection.hostUrl || "https://github.com"))?.host ?? "github.com",
        connectionLogin: typeof connection.currentUserLogin === "string" ? connection.currentUserLogin : undefined,
        refresh: request.refresh === true,
      });
    },

    /**
     * Adds files to an EXISTING issue with the user's own `gh` login (`gh issue edit --attach`). The issue was
     * created, or already existed, through the API path, so nothing here can lose it. Validates the caller and
     * every file synchronously, then answers with an operation id: the upload can outlive the relay's 30 s limit
     * and reports per-file results through the generic operation registry.
     */
    async addGitHubIssueAttachments(payload: GitHubIssueAddAttachmentsRequest, windowId?: string) {
      const request = githubIssueAddAttachmentsSchema.parse(payload);
      const operations = ctx.operations;
      if (!operations) throw new Error("Attachments are not available here.");
      const { connection, token, assertCurrent } = getCurrentGitHubIssueConnection(request.connectionId, windowId);
      assertGitHubRepositoryScope(connection, request.repository);
      const host = URL.parse(String(connection.hostUrl || "https://github.com"))?.host ?? "github.com";
      if (host.toLowerCase() !== "github.com") {
        throw new Error("Attachments can be uploaded to github.com only, not to GitHub Enterprise Server.");
      }
      const profileId = getViewerProfileId(windowId) || "default";
      const files: Array<{ name: string; type: GitHubAttachmentType; bytes: Buffer }> = [];
      let total = 0;
      for (const file of request.files) {
        const bytes = Buffer.from(file.data, "base64");
        const problem = checkGitHubAttachmentFile(file.name, bytes.length);
        if (problem) throw new Error(`${file.name}: ${problem.message}`);
        const declared = githubAttachmentTypeOfName(file.name)!;
        const actual = sniffGitHubAttachmentType(bytes);
        const sameFamily = (type?: GitHubAttachmentType) => (type === "mp4" || type === "mov" ? "mp4" : type);
        if (!actual || sameFamily(actual) !== sameFamily(declared)) {
          throw new Error(`${file.name}: The file's content does not match its type.`);
        }
        total += bytes.length;
        files.push({ name: file.name, type: declared, bytes });
      }
      if (total > GITHUB_ATTACHMENT_MAX_TOTAL_BYTES) throw new Error("The files are too large to upload in one go.");

      // Records of finished uploads older than the 24 h the payload keeps results for are dropped here.
      const staleBefore = Date.now() - 24 * 60 * 60 * 1000;
      for (const record of operations.list(profileId)) {
        if (
          record.kind === OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS &&
          record.finishedAt &&
          Date.parse(record.finishedAt) < staleBefore
        )
          await operations.discard(record.operationId, profileId);
      }

      const operationKey = randomUUID();
      const uploadFiles = async (handle: Parameters<OperationRunner>[0]) => {
        let results: GitHubAttachmentFileResult[];
        const status = await githubCliStatus({
          host,
          connectionLogin: typeof connection.currentUserLogin === "string" ? connection.currentUserLogin : undefined,
        });
        if (!status.ok) {
          const help = githubCliHelp(status);
          const message = `${help.title}.${status.detail ? ` ${status.detail}` : ""}`;
          results = files.map(({ name }) => ({ name, state: "failed" as const, message }));
          log.warn("github issue attachments not uploaded: gh unusable", {
            reason: status.reason,
            repository: request.repository,
            issueNumber: request.issueNumber,
            detail: status.detail,
          });
        } else {
          assertCurrent();
          results = await uploadAttachmentsWithGh(
            { run: githubCliRunner },
            {
              host,
              repository: request.repository,
              issueNumber: request.issueNumber,
              files,
              // A progress line that cannot be saved must not abort the upload: the per-file results would be lost
              // and a retry would attach the files again.
              onProgress: (index, done) =>
                handle
                  .update({
                    step: formatAttachmentStep(
                      Math.min(index + 1, files.length),
                      files.length,
                      done.map(({ state }) => state),
                    ),
                  })
                  .catch((cause: unknown) =>
                    log.warn("attachment progress not saved", { error: String((cause as Error)?.message ?? cause) }),
                  ),
            },
          );
        }
        log.info("github issue attachments finished", {
          repository: request.repository,
          issueNumber: request.issueNumber,
          uploaded: results.filter(({ state }) => state === "uploaded").length,
          failed: results.filter(({ state }) => state === "failed").length,
          uncertain: results.filter(({ state }) => state === "uncertain").length,
        });
        const result: GitHubAttachmentsOperationResult = {
          repository: request.repository,
          issueNumber: request.issueNumber,
          files: results.map((entry) => ({
            ...entry,
            ...(entry.message ? { message: redactGhOutput(entry.message) } : {}),
          })),
        };
        return result as unknown as Record<string, unknown>;
      };
      const runUpload: OperationRunner = (handle) => withIssueWrite(connection, token, () => uploadFiles(handle));
      const { record } = await operations.accept(
        {
          kind: OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS,
          profileId,
          originWorkspaceId: "github-issue-attachments",
          idempotencyKey: operationKey,
          inputHash: operationKey,
          initialStep: formatAttachmentStep(1, files.length, []),
          // Names and sizes only: never the files, and never anything a later restart could replay.
          intent: {
            connectionId: request.connectionId,
            repository: request.repository,
            issueNumber: request.issueNumber,
            files: files.map(({ name, bytes }) => ({ name, size: bytes.length })),
          },
        },
        runUpload,
      );
      return { operationId: record.operationId };
    },

    /** One attachment of an issue for inline display, read with the connection's token. See the fetch module. */
    async getGitHubIssueAttachment(
      payload: GitHubIssueAttachmentRequest,
      windowId?: string,
    ): Promise<GitHubIssueAttachmentResult> {
      const request = githubIssueAttachmentSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(request.connectionId, windowId, profileId);
      assertGitHubRepositoryScope(connection, request.repository);
      const scope = gitHubLookupConnectionScope(connection);
      const assertCurrent = () => {
        const current = getViewerGitHubConnection(request.connectionId, windowId, profileId);
        if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== scope) {
          throw new Error("The GitHub connection changed while loading the attachment.");
        }
      };
      try {
        const result = await readGitHub({ connection, token }, () =>
          github.fetchIssueAttachment(
            connection,
            token,
            { repository: request.repository, issueNumber: request.issueNumber, assetUrl: request.assetUrl },
            assertCurrent,
          ),
        );
        assertCurrent();
        return result;
      } catch (error) {
        if (error instanceof AttachmentFetchInputError) throw new Error(error.message, { cause: error });
        throw error;
      }
    },

    async linkGitHubIssue(payload: GitHubIssueLinkRequest, windowId?: string) {
      const { workspaceId, ref } = githubIssueLinkSchema.parse(payload);
      if (windowId?.startsWith("remote:")) throw new Error("Update GitHub issues from the desktop.");
      assertWorkspaceInViewerProfile(workspaceId, windowId);
      const workspace = findWorkspace(getState(), workspaceId);
      if (!workspace || !canLinkGitHubWorkItem(workspace)) throw new Error("Choose an existing Git workspace.");
      const { item, assertCurrent } = await resolveGitHubIssueWorkItem(ref, windowId);
      const origin = item.ref.origin;
      const profileId = getViewerProfileId(windowId) || "default";
      await store.mutate((draft: AppState) => {
        assertCurrent();
        const current: WorkspaceState | null = findWorkspace(draft, workspaceId);
        if (!current || (current.profileId || "default") !== profileId || !canLinkGitHubWorkItem(current)) {
          throw new Error("Workspace changed before the GitHub issue was linked.");
        }
        const items = current.githubWorkItems || (current.githubWorkItems = []);
        const index = items.findIndex(
          ({ ref: currentRef }) =>
            currentRef.origin === origin &&
            currentRef.connectionId === item.ref.connectionId &&
            currentRef.issueId === item.ref.issueId,
        );
        if (index >= 0) items[index] = item;
        else {
          if (items.length >= githubWorkItemLimit)
            throw new Error("This workspace already has 20 linked GitHub issues.");
          items.push(item);
        }
      });
      broadcastState();
      return { ok: true as const };
    },

    async unlinkGitHubIssue(payload: GitHubIssueUnlinkRequest, windowId?: string) {
      if (windowId?.startsWith("remote:")) throw new Error("Update GitHub issue links from the desktop.");
      const { workspaceId, ref, origin } = githubIssueUnlinkSchema.parse(payload);
      if (gitHubWorkItemOrigin(origin) !== origin) throw new Error("Choose a valid GitHub issue link.");
      const profileId = getViewerProfileId(windowId) || "default";
      assertWorkspaceInViewerProfile(workspaceId, windowId);
      await store.mutate((draft: AppState) => {
        const current: WorkspaceState | null = findWorkspace(draft, workspaceId);
        if (
          !current ||
          (getViewerProfileId(windowId) || "default") !== profileId ||
          (current.profileId || "default") !== profileId
        ) {
          throw new Error("Workspace changed before the GitHub issue was unlinked.");
        }
        current.githubWorkItems = current.githubWorkItems?.filter(
          (item) => item.ref.origin !== origin || !sameGitHubIssueRef(item.ref, ref),
        );
      });
      broadcastState();
      return { ok: true as const };
    },

    async searchGitHubIssues(
      payload: GitHubIssueSearchRequest,
      windowId?: string,
      signal?: AbortSignal,
    ): Promise<GitHubIssueSearchResult> {
      const request = githubIssueSearchSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const tokenForConnection = () => {
        if ((getViewerProfileId(windowId) || "default") !== profileId) {
          throw new Error("The active profile changed while searching GitHub.");
        }
        const connection = findOwnedConnection(getGitHubConnections(getState()), request.connectionId, profileId);
        if (!connection || connection.enabled === false) throw new Error("The GitHub connection is unavailable.");
        const token = credentialStore.getSecret(connection.tokenRef || "");
        if (!token) throw new Error("The GitHub connection has no token.");
        return { connection, token };
      };
      const { connection, token } = tokenForConnection();
      const connectionScope = gitHubLookupConnectionScope(connection);
      const resolveRepositoryScope = () => {
        if (request.repository) {
          if (request.workspaceId) throw new Error("Choose either the workspace or a GitHub repository for searching.");
          const repository = request.repository.toLowerCase();
          const repositories: string[] = connection.repositoryFilters || [];
          const owners: string[] = connection.ownerFilters || [];
          if (
            repositories.length
              ? !repositories.some((entry) => entry.toLowerCase() === repository)
              : owners.length && !owners.some((owner) => owner.toLowerCase() === repository.split("/")[0])
          ) {
            throw new Error("The repository is outside the configured GitHub search scope.");
          }
          return repository;
        }
        if (!request.workspaceId) return undefined;
        assertWorkspaceInViewerProfile(request.workspaceId, windowId);
        const workspace = findWorkspace(getState(), request.workspaceId);
        if (workspace?.review?.provider !== "github" || workspace.review.connectionId !== connection.id) {
          throw new Error("The workspace is not linked to the selected GitHub connection.");
        }
        const repo = workspace.review.repository;
        const remote = parseGitHubRepositoryRemote(repo?.remoteUrl || "", connection.hostUrl || "https://github.com");
        if (remote) return `${remote.owner}/${remote.repo}`.toLowerCase();
        if (repo?.remoteUrl || !repo?.fullName) {
          throw new Error("The workspace repository could not be verified on the selected GitHub host.");
        }
        return repo.fullName.toLowerCase();
      };
      const repositoryScope = resolveRepositoryScope();
      const { anywhereOnGitHub, cacheOnly, forceRefresh, ...search } = request;
      signal?.throwIfAborted();
      const reads = ctx.githubIssueReads;
      // An agent's write guard compares against what GitHub says now, so that read is never stored or served stored.
      const cacheable = Boolean(reads) && search.lean !== "write";
      const loadIssues = async (): Promise<GitHubIssueLoaded<GitHubIssueSearchResult>> => {
        // A degraded detail or an incomplete search page is answered but not kept for the whole TTL.
        let skipStore = false as boolean;
        const value: GitHubIssueSearchResult = await readGitHub({ connection, token }, () =>
          github.searchIssues(connection, token, {
            ...search,
            repositoryScope,
            ...(!anywhereOnGitHub && {
              readAccountOwners: () => github.listAccountRepositoryOwners(connection, token),
            }),
            markUncacheable: () => {
              skipStore = true;
            },
            ...(signal && { signal }),
          }),
        );
        return { value, ...(skipStore && { skipStore: true as const }) };
      };
      let result: GitHubIssueSearchResult;
      if (cacheable) {
        // The resolved repository scope stands in for the workspace and the repository the request named.
        const shape: Record<string, unknown> = { ...search };
        delete shape.workspaceId;
        delete shape.repository;
        const detail = Boolean(
          search.includeBody ||
          search.expectedIssueId ||
          search.discussionPage ||
          search.activityPage ||
          search.projectPage ||
          search.projectActivityPage ||
          search.lean,
        );
        const cached = await reads!.read<GitHubIssueSearchResult>({
          connectionId: connection.id,
          scope: gitHubIssueCacheScope(connection, token),
          key: `${detail ? "detail" : "search"}:v1:${canonicalJson({ ...shape, repositoryScope, anywhereOnGitHub })}`,
          ttlMs: detail ? GITHUB_ISSUE_DETAIL_TTL_MS : GITHUB_ISSUE_SEARCH_TTL_MS,
          options: { cacheOnly, forceRefresh },
          signal,
          load: loadIssues,
        });
        if (!cached) return { issues: [], exact: false, partial: false, cacheMiss: true as const };
        result = cached;
      } else {
        result = (await loadIssues()).value!;
      }
      signal?.throwIfAborted();
      const current = tokenForConnection();
      if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== connectionScope) {
        throw new Error("The GitHub connection changed while searching.");
      }
      if (resolveRepositoryScope() !== repositoryScope) {
        throw new Error("The workspace repository changed while searching GitHub.");
      }
      return result;
    },
    async githubIssueFilterOptions(payload: GitHubIssueFilterOptionsRequest, windowId?: string) {
      const request = githubIssueFilterOptionsSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const { connection, token } = getViewerGitHubConnection(request.connectionId, windowId, profileId);
      if (request.repository) assertGitHubRepositoryScope(connection, request.repository);
      // Without a repository the configured ones stand in, capped so a wide scope does not fan out into many reads.
      const repositories = request.repository
        ? [request.repository]
        : ((connection.repositoryFilters || []) as string[])
            .filter((slug) => /^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i.test(slug))
            .slice(0, 5);
      if (!repositories.length) return { labels: [], milestones: [], users: [] };
      const load = async () => {
        const value = await readGitHub({ connection, token }, () =>
          github.listIssueFilterOptions(connection, token, repositories),
        );
        // A repository that could not be read thins the suggestions out; that answer is not kept for five minutes.
        return { value, ...(value.partial && { skipStore: true as const }) };
      };
      const reads = ctx.githubIssueReads;
      if (!reads) return (await load()).value;
      // Without `cacheOnly` a read always answers.
      const options = await reads.read<GitHubIssueFilterOptions>({
        connectionId: connection.id,
        scope: gitHubIssueCacheScope(connection, token),
        key: `filters:v1:${canonicalJson(repositories.map((slug) => slug.toLowerCase()).sort())}`,
        ttlMs: GITHUB_ISSUE_FILTER_OPTIONS_TTL_MS,
        load,
      });
      return options as GitHubIssueFilterOptions;
    },
    async setGitHubFileViewed(payload: GitHubFileViewed, windowId?: string) {
      const { prKey, path, headSha, baseSha, viewed } = githubFileViewedSchema.parse(payload);
      assertPrInViewerProfile(prKey, windowId);
      await github.setFileViewed(prKey, path, { headSha, baseSha }, viewed, getViewerProfileId(windowId));
      broadcastState();
      return getPayload();
    },
    async setGitHubCommentReaction(payload: GitHubReactionRequest, windowId?: string) {
      const request = gitHubCommentReactionSchema.parse(payload);
      assertPrInViewerProfile(request.prKey, windowId);
      await github.setCommentReaction(request, getViewerProfileId(windowId));
      await refreshGitHub().catch(() => undefined);
      broadcastState();
      return getPayload();
    },
    async setGitHubReviewThreadResolved(payload: GitHubReviewThreadResolution, windowId?: string) {
      const { prKey, rootCommentId, resolved } = githubReviewThreadResolutionSchema.parse(payload);
      assertPrInViewerProfile(prKey, windowId);
      await github.setReviewThreadResolved(prKey, rootCommentId, resolved, getViewerProfileId(windowId));
      broadcastState();
      return getPayload();
    },
    async getGitHubReviewHistory(
      payload: GitHubReviewHistoryRequest,
      windowId?: string,
      signal?: AbortSignal,
    ): Promise<GitHubReviewHistoryResult> {
      const request = gitHubReviewHistorySchema.parse(payload);
      assertPrInViewerProfile(request.prKey, windowId);
      const result = await github.getReviewHistory(request, signal, getViewerProfileId(windowId));
      assertPrInViewerProfile(request.prKey, windowId);
      return result;
    },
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
    async githubListRemoteBranches(input: unknown, windowId?: string) {
      const request = githubBranchListSchema.parse(input);
      const resolveTarget = () => {
        const workspace = resolveGitWorkspace(request.workspaceId);
        assertWorkspaceInViewerProfile(workspace.id, windowId);
        const rootPath = resolveRootPath(workspace, request.rootPath);
        const snapshot = git.getSnapshot(workspace.id, rootPath);
        if (!snapshot?.available) throw new Error("Git workspace is unavailable.");
        const primary = resolveGitHubRepository(workspace, snapshot);
        const target = request.githubForkTarget
          ? resolveGitHubForkTarget(primary, snapshot, request.githubForkTarget).target
          : primary;
        return { rootPath, target, profileId: workspace.profileId || "default" };
      };
      const selection = resolveTarget();
      const { connectionId, owner, repo } = selection.target;
      const session = getViewerGitHubConnection(connectionId, windowId, selection.profileId);
      const scope = gitHubLookupConnectionScope(session.connection);
      assertGitHubRepositoryScope(session.connection, `${owner}/${repo}`);
      const branches = await readGitHub(session, () => github.listRemoteBranches(connectionId, owner, repo, session));
      if (JSON.stringify(resolveTarget()) !== JSON.stringify(selection))
        throw new Error("The GitHub repository changed while loading the target branches.");
      const current = getViewerGitHubConnection(connectionId, windowId, selection.profileId);
      if (current.token !== session.token || gitHubLookupConnectionScope(current.connection) !== scope)
        throw new Error("The GitHub connection changed while loading the target branches.");
      return { branches };
    },
    async githubUpdatePullRequestLabels(payload: unknown, windowId?: string): Promise<GitHubPullRequestLabelsResult> {
      const { labels, ...request } = githubPullRequestLabelsSchema.parse(payload);
      const { names, ...result } = await updatePullRequestEntries(request, "labels", labels, windowId);
      return { ...result, labels: names };
    },
    async githubUpdatePullRequestAssignees(
      payload: unknown,
      windowId?: string,
    ): Promise<GitHubPullRequestAssigneesResult> {
      const { assignees, ...request } = githubPullRequestAssigneesSchema.parse(payload);
      const { names, ...result } = await updatePullRequestEntries(request, "assignees", assignees, windowId);
      return { ...result, assignees: names };
    },
    async githubRequestPullRequestReviewer(
      payload: unknown,
      windowId?: string,
    ): Promise<GitHubPullRequestReviewerResult> {
      const { reviewer, ...request } = githubPullRequestReviewerSchema.parse(payload);
      const { names, ...result } = await updatePullRequestEntries(request, "reviewer", [reviewer], windowId);
      return { ...result, reviewer: names[0] };
    },
    async githubGetPullRequestTemplate(payload: unknown, windowId?: string) {
      const request = githubPullRequestTemplateSchema.parse(payload);
      const resolve = () => {
        const workspace = resolveGitWorkspace(request.workspaceId);
        assertWorkspaceInViewerProfile(workspace.id, windowId);
        const root = resolveRootPath(workspace, request.rootPath ?? "");
        const snapshot = git.getSnapshot(workspace.id, root);
        if (!snapshot?.available) throw new Error("Git workspace is unavailable.");
        const primary = resolveGitHubRepository(workspace, snapshot);
        const primaryUrl = new URL(`${primary.owner}/${primary.repo}`, `${primary.host.replace(/\/+$/, "")}/`).href;
        if (
          request.connectionId !== primary.connectionId ||
          request.expectedGitHubRepositoryUrl.toLowerCase() !== primaryUrl.toLowerCase()
        )
          throw new Error("The GitHub repository or account changed. Select the pull request template again.");
        const { target } = request.githubForkTarget
          ? resolveGitHubForkTarget(primary, snapshot, request.githubForkTarget)
          : { target: primary };
        const session = getViewerGitHubConnection(target.connectionId, windowId, workspace.profileId || "default");
        assertGitHubRepositoryScope(session.connection, `${target.owner}/${target.repo}`);
        return { root, target, session, scope: gitHubLookupConnectionScope(session.connection) };
      };
      const initial = resolve();
      const { session, target } = initial;
      const [file, listing] = await readGitHub(session, async () => {
        const results = await Promise.allSettled([
          github.getPullRequestTemplate(
            session.connection,
            session.token,
            target.owner,
            target.repo,
            request.templatePath,
          ),
          request.includeAlternatives && !request.templatePath
            ? github.listPullRequestTemplates(session.connection, session.token, target.owner, target.repo)
            : undefined,
        ]);
        for (const result of results) {
          if (result.status === "rejected" && result.reason instanceof GitHubHttpError && result.reason.status === 401)
            throw result.reason;
        }
        return results;
      });
      const current = resolve();
      if (
        current.root !== initial.root ||
        current.session.token !== session.token ||
        current.scope !== initial.scope ||
        JSON.stringify(current.target) !== JSON.stringify(target)
      )
        throw new Error("The GitHub checkout or account changed while loading the template.");
      if (listing.status === "rejected" && (file.status === "rejected" || !file.value)) throw listing.reason;
      const alternatives = listing.status === "fulfilled" ? listing.value : { paths: [], partial: true };
      if (file.status === "rejected" && !alternatives?.paths.length) throw file.reason;
      const template = file.status === "fulfilled" ? file.value : null;
      return { template, ...(alternatives && { alternatives }) };
    },
    async previewGitHubStackBase(payload: unknown, windowId?: string): Promise<GitHubStackBasePreview> {
      if (windowId?.startsWith("remote:")) throw new Error("Check GitHub stack bases from the desktop.");
      const request = githubStackBasePreviewSchema.parse(payload);
      const profileId = getViewerProfileId(windowId) || "default";
      const workspace = resolveGitWorkspace(request.workspaceId);
      assertWorkspaceInViewerProfile(workspace.id, windowId);
      const rootPath = resolveRootPath(workspace, request.rootPath ?? "");
      const snapshot = git.getSnapshot(workspace.id, rootPath);
      if (!snapshot?.available) throw new Error("Git workspace is unavailable.");
      const sourceBranch = snapshot.branch;
      if (sourceBranch === request.targetBranch) return { status: "none" };
      const target = resolveGitHubRepository(workspace, snapshot);
      const { connection, token } = getViewerGitHubConnection(target.connectionId, windowId, profileId);
      assertGitHubRepositoryScope(connection, `${target.owner}/${target.repo}`);
      const scope = gitHubLookupConnectionScope(connection);
      const result = await readGitHub({ connection, token }, () =>
        github.previewPullRequestStackBase(connection, token, target.owner, target.repo, request.targetBranch),
      );
      const identity =
        result.status === "create" || result.status === "append"
          ? await github._getAuthenticatedUserIdentity(connection, token)
          : null;
      const live = getViewerGitHubConnection(target.connectionId, windowId, profileId);
      const currentWorkspace = resolveGitWorkspace(request.workspaceId);
      assertWorkspaceInViewerProfile(currentWorkspace.id, windowId);
      const currentRoot = resolveRootPath(currentWorkspace, request.rootPath ?? "");
      const currentSnapshot = git.getSnapshot(currentWorkspace.id, currentRoot);
      if (
        live.token !== token ||
        gitHubLookupConnectionScope(live.connection) !== scope ||
        currentRoot !== rootPath ||
        !currentSnapshot?.available ||
        currentSnapshot.branch !== sourceBranch ||
        JSON.stringify(resolveGitHubRepository(currentWorkspace, currentSnapshot)) !== JSON.stringify(target)
      ) {
        throw new Error("The GitHub repository or checkout changed while checking the stack base.");
      }
      if (identity?.id && (result.status === "create" || result.status === "append")) {
        return {
          ...result,
          confirmation: stackBaseConfirmation(
            target,
            rootPath,
            sourceBranch,
            request.targetBranch,
            profileId,
            identity.id,
            result,
          ),
        };
      }
      return result;
    },
    async githubCreatePullRequest(input: unknown, windowId?: string) {
      const payload = githubPullRequestCreationSchema.parse(input);
      const workspace = resolveGitWorkspace(payload.workspaceId);
      assertWorkspaceInViewerProfile(workspace.id, windowId);
      const rootPath = resolveRootPath(workspace, payload.rootPath);
      const snapshot = git.getSnapshot(workspace.id, rootPath);
      if (!snapshot?.available) throw new Error("Git workspace is unavailable.");
      const primary = resolveGitHubRepository(workspace, snapshot);
      const fork =
        payload.githubForkTarget === undefined
          ? undefined
          : resolveGitHubForkTarget(primary, snapshot, payload.githubForkTarget);
      const target = fork?.target ?? primary;
      const { connectionId, owner, repo, remoteUrl, host } = target;
      if (payload.expectedGitHubRepositoryUrl !== undefined) {
        const actualUrl = new URL(`${primary.owner}/${primary.repo}`, `${host.replace(/\/+$/, "")}/`).href;
        if (
          typeof payload.expectedGitHubRepositoryUrl !== "string" ||
          payload.expectedGitHubRepositoryUrl.toLowerCase() !== actualUrl.toLowerCase()
        ) {
          throw new Error("The GitHub repository changed. Review the target before creating the pull request.");
        }
        if (payload.connectionId && payload.connectionId !== connectionId) {
          throw new Error("The GitHub connection changed. Review the account before creating the pull request.");
        }
        if (payload.sourceBranch !== undefined && payload.sourceBranch !== snapshot.branch) {
          throw new Error(
            "The GitHub checkout branch changed. Review the source branch before creating the pull request.",
          );
        }
      }
      if (
        fork &&
        (payload.connectionId !== connectionId ||
          payload.sourceBranch !== snapshot.branch ||
          typeof payload.expectedGitHubRepositoryUrl !== "string" ||
          payload.stackBaseConfirmation !== undefined)
      ) {
        throw new Error("Review the GitHub checkout, account and fork target before creating the pull request.");
      }
      const sourceBranch = fork?.sourceBranch ?? (payload.sourceBranch || snapshot.branch);
      const localBranch = snapshot.branch;
      const profileId = workspace.profileId || "default";
      const initialSession = getViewerGitHubConnection(connectionId, windowId, profileId);
      assertGitHubRepositoryScope(initialSession.connection, `${owner}/${repo}`);
      const branches = [
        owner.toLowerCase(),
        repo.toLowerCase(),
        fork ? `${fork.source.owner}/${fork.source.repo}`.toLowerCase() : `${owner}/${repo}`.toLowerCase(),
        sourceBranch,
        payload.targetBranch,
      ];
      const creationKey = JSON.stringify([profileId, connectionId, ...branches]);
      const lockKey = JSON.stringify([gitHubWorkItemOrigin(host), ...branches]);
      if (pullRequestCreations.has(lockKey)) {
        throw new Error("A pull request is already being created for these branches.");
      }
      pullRequestCreations.add(lockKey);
      try {
        let stackRegistration:
          Awaited<ReturnType<typeof finishStackRegistration>> | { status: "not-saved" } | undefined;
        let registration: GitHubPendingStackRegistration | undefined;
        let verifiedSession: ReturnType<typeof getViewerGitHubConnection> | undefined;
        let targetRepositoryId: string | undefined;
        let reviewSourceRepository: ReviewSourceRepository | undefined;
        if (fork) {
          const before = initialSession;
          const scope = gitHubLookupConnectionScope(before.connection);
          const { targetRepositoryId: verifiedTargetId, ...source } = await readGitHub(before, () =>
            github.verifyPullRequestFork(before.connection, before.token, fork.source, fork.target),
          );
          targetRepositoryId = verifiedTargetId;
          const current = getViewerGitHubConnection(connectionId, windowId, profileId);
          const liveWorkspace = resolveGitWorkspace(workspace.id);
          const liveRoot = resolveRootPath(liveWorkspace, payload.rootPath);
          const liveSnapshot = git.getSnapshot(workspace.id, liveRoot);
          if (
            current.token !== before.token ||
            gitHubLookupConnectionScope(current.connection) !== scope ||
            liveRoot !== rootPath ||
            !liveSnapshot?.available ||
            liveSnapshot.branch !== localBranch ||
            JSON.stringify(
              resolveGitHubForkTarget(
                resolveGitHubRepository(liveWorkspace, liveSnapshot),
                liveSnapshot,
                payload.githubForkTarget,
              ),
            ) !== JSON.stringify(fork)
          )
            throw new Error("The GitHub checkout, account or fork target changed before creating the pull request.");
          verifiedSession = current;
          reviewSourceRepository = {
            ...source,
            name: fork.source.repo,
            fullName: `${fork.source.owner}/${fork.source.repo}`,
            remoteUrl: fork.sourceRemoteUrl,
            sameAsTarget: false,
          };
        }
        if (payload.stackBaseConfirmation !== undefined) {
          if (windowId?.startsWith("remote:")) throw new Error("Register GitHub stacks from the desktop.");
          if (
            typeof payload.stackBaseConfirmation !== "string" ||
            !/^[0-9a-f]{64}$/.test(payload.stackBaseConfirmation) ||
            !sourceBranch ||
            sourceBranch !== snapshot.branch ||
            sourceBranch === payload.targetBranch ||
            typeof payload.targetBranch !== "string"
          ) {
            throw new Error("Check the GitHub stack base before registering the new pull request.");
          }
          const { connection, token } = getViewerGitHubConnection(connectionId, windowId, profileId);
          const scope = gitHubLookupConnectionScope(connection);
          const [base, identity] = await Promise.all([
            readGitHub({ connection, token }, () =>
              github.previewPullRequestStackBase(connection, token, owner, repo, payload.targetBranch),
            ),
            github._getAuthenticatedUserIdentity(connection, token),
          ]);
          if (
            !identity?.id ||
            (base.status !== "create" && base.status !== "append") ||
            payload.stackBaseConfirmation !==
              stackBaseConfirmation(target, rootPath, sourceBranch, payload.targetBranch, profileId, identity.id, base)
          ) {
            throw new Error("The GitHub stack base changed. Check it again before creating the pull request.");
          }
          const live = getViewerGitHubConnection(connectionId, windowId, profileId);
          const liveWorkspace = resolveGitWorkspace(workspace.id);
          const liveRoot = resolveRootPath(liveWorkspace, payload.rootPath);
          const liveSnapshot = git.getSnapshot(workspace.id, liveRoot);
          if (
            live.token !== token ||
            gitHubLookupConnectionScope(live.connection) !== scope ||
            liveRoot !== rootPath ||
            !liveSnapshot?.available ||
            liveSnapshot.branch !== sourceBranch ||
            JSON.stringify(resolveGitHubRepository(liveWorkspace, liveSnapshot)) !== JSON.stringify(target)
          ) {
            throw new Error("The GitHub connection or checkout changed before creating the pull request.");
          }
          verifiedSession = live;
          registration = {
            profileId,
            origin: gitHubWorkItemOrigin(host) || "",
            accountId: identity.id,
            sourceBranch,
            targetBranch: payload.targetBranch,
            base,
          };
        }
        const submissionSession = verifiedSession ?? initialSession;
        const submissionScope = gitHubLookupConnectionScope(submissionSession.connection);
        const assertCurrent = () => {
          const current = getViewerGitHubConnection(connectionId, windowId, profileId);
          const liveWorkspace = resolveGitWorkspace(workspace.id);
          const liveRoot = resolveRootPath(liveWorkspace, payload.rootPath);
          const liveSnapshot = git.getSnapshot(workspace.id, liveRoot);
          if (
            current.token !== submissionSession.token ||
            gitHubLookupConnectionScope(current.connection) !== submissionScope ||
            liveRoot !== rootPath ||
            !liveSnapshot?.available ||
            liveSnapshot.branch !== localBranch
          )
            throw new Error("The GitHub checkout or account changed during pull request creation.");
          const livePrimary = resolveGitHubRepository(liveWorkspace, liveSnapshot);
          const selected = fork
            ? resolveGitHubForkTarget(livePrimary, liveSnapshot, payload.githubForkTarget).target
            : livePrimary;
          if (JSON.stringify(selected) !== JSON.stringify(target))
            throw new Error("The GitHub repository changed during pull request creation.");
        };
        if (!fork) {
          assertCurrent();
          targetRepositoryId = await readGitHub(submissionSession, () =>
            github.verifyPullRequestRepository(submissionSession.connection, submissionSession.token, owner, repo),
          );
          assertCurrent();
        }
        let accountId = registration?.accountId;
        if (ctx.operations && !accountId) {
          const identity = await readGitHub(submissionSession, () =>
            github._getAuthenticatedUserIdentity(submissionSession.connection, submissionSession.token),
          );
          assertCurrent();
          if (!identity?.id) throw new Error("GitHub did not verify the account for pull request creation.");
          accountId = identity.id;
        }
        const submission = await submitGitHubPullRequest(
          {
            connectionId,
            owner,
            repo,
            sourceBranch,
            ...(fork && { sourceRepository: { ...fork.source, id: reviewSourceRepository?.id } }),
            ...(targetRepositoryId && { targetRepositoryId }),
            targetBranch: payload.targetBranch,
            title: payload.title,
            description: payload.description || "",
            isDraft: payload.isDraft || false,
            // Owner profile is the WORKSPACE's — the manager refuses connections
            // from other profiles with a clear pointer to the right one.
            workspaceProfileId: profileId,
            verifiedSession: submissionSession,
          },
          {
            profileId,
            workspaceId: workspace.id,
            creationKey,
            host,
            rootPath,
            account:
              submissionSession.connection.currentUserLogin?.toLowerCase() ||
              createHash("sha256").update(submissionSession.token).digest("hex"),
            accountId,
            stackRegistration: registration,
            assertCurrent,
          },
        );
        if (submission.recovery) return { result: { ok: false, ...submission.recovery }, payload: getPayload() };
        const { result, operationId } = submission;
        registration = submission.stackRegistration ?? registration;

        const registrationKey = `${connectionId}:${owner.toLowerCase()}/${repo.toLowerCase()}:${result.pullRequestNumber}`;
        if (registration) {
          const pending = {
            ...registration,
            ...(result.nodeId && { pullRequestNodeId: result.nodeId }),
            ...(result.restId !== undefined && { pullRequestRestId: result.restId }),
            ...(result.repositoryId !== undefined && { repositoryId: result.repositoryId }),
            ...(result.sourceRepositoryId !== undefined && { sourceRepositoryId: result.sourceRepositoryId }),
          };
          const current = azureReviewStore.getTrackedPullRequest(registrationKey)?.githubPendingStackRegistration;
          try {
            if (current === undefined) {
              await azureReviewStore.upsertTrackedPullRequest(
                registrationKey,
                { connectionId, githubPendingStackRegistration: pending },
                () => {
                  assertCurrent();
                  if (
                    azureReviewStore.getTrackedPullRequest(registrationKey)?.githubPendingStackRegistration !==
                    undefined
                  ) {
                    throw new Error("The pending GitHub stack registration changed. Refresh the pull request.");
                  }
                },
              );
            } else if (current !== null && !isDeepStrictEqual(current, pending)) {
              throw new Error("The pending GitHub stack registration changed. Refresh the pull request.");
            }
            if (current !== null) {
              assertCurrent();
              // The pull request exists; a registration failure must not fail
              // its creation. It stays pending for the inbox retry.
              try {
                stackRegistration = await finishStackRegistration(
                  connectionId,
                  owner,
                  repo,
                  result.pullRequestNumber,
                  profileId,
                  windowId,
                  result.nodeId ?? null,
                  result.restId ?? null,
                );
              } catch (error) {
                stackRegistration = { status: "pending" };
                log?.warn("GitHub stack registration failed after PR creation", {
                  prKey: registrationKey,
                  error: errorMessage(error),
                });
              }
            }
          } catch (error) {
            const saved = azureReviewStore.getTrackedPullRequest(registrationKey)?.githubPendingStackRegistration;
            const status = isDeepStrictEqual(saved, pending) ? "pending" : "not-saved";
            stackRegistration = { status };
            log?.warn("Could not save the pending GitHub stack registration after PR creation", {
              prKey: registrationKey,
              status,
              error: errorMessage(error),
            });
          }
        }
        if (workspace.quickfix && result.pullRequestNumber) {
          const { createPullRequestKey: ghPrKey } = await import("./github-utils.js");
          const prKey = ghPrKey(connectionId, owner, repo, result.pullRequestNumber);
          const repository = {
            owner,
            name: repo,
            fullName: `${owner}/${repo}`,
            remoteUrl,
          };
          const pullRequest = {
            id: result.pullRequestNumber,
            number: result.pullRequestNumber,
            ...(result.nodeId && { nodeId: result.nodeId }),
            ...(result.restId !== undefined && { restId: result.restId }),
            title: result.title || payload.title || "",
            status: "open",
            mergeStatus: "",
            url: result.url || "",
            webUrl: result.url || "",
            sourceRefName: sourceBranch,
            targetRefName: payload.targetBranch,
          };
          assertCurrent();
          await azureReviewStore.upsertTrackedPullRequest(
            prKey,
            { reviewWorkspaceId: workspace.id, lastSeenActivityAt: new Date().toISOString() },
            assertCurrent,
          );
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await store.mutate((draft: any) => {
            assertCurrent();
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const ws = draft.workspaces.find((w: any) => w.id === workspace.id);
            if (ws) {
              ws.name = `${owner}/${repo} PR #${result.pullRequestNumber}`;
              const promoted = {
                ...(ws.review || {}),
                provider: "github",
                prKey,
                connectionId,
                hostUrl: ws.review?.hostUrl || "",
                parentWorkspaceId: ws.review?.parentWorkspaceId || ws.quickfix?.parentWorkspaceId || "",
                repository,
                ...(reviewSourceRepository && { sourceRepository: reviewSourceRepository }),
                pullRequest,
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
          github.seedPullRequestSummary(prKey, {
            connectionId,
            prKey,
            repository: { ...repository, ...(result.repositoryId && { id: result.repositoryId }) },
            ...(reviewSourceRepository && { sourceRepository: reviewSourceRepository }),
            pullRequest: { ...pullRequest, headSha: "" },
            role: "author",
            reviewWorkspaceId: workspace.id,
            lastRemoteActivityAt: new Date().toISOString(),
          });
        }

        // The pull request exists; the refreshes are background work. Awaiting
        // them could push a relay caller past the 30 s response limit. Both
        // broadcast through their "updated" events when they land.
        refreshGit(workspace.id).catch((error: unknown) => {
          log?.warn("Git refresh failed after GitHub PR creation", {
            workspaceId: workspace.id,
            error: errorMessage(error),
          });
        });
        refreshGitHub().catch((error: unknown) => {
          log?.warn("GitHub refresh failed after PR creation", {
            workspaceId: workspace.id,
            error: errorMessage(error),
          });
        });
        broadcastState();
        if (operationId && stackRegistration?.status !== "not-saved")
          await ctx.operations?.discard(operationId, profileId);
        return { result: { ...result, ...(stackRegistration && { stackRegistration }) }, payload: getPayload() };
      } finally {
        pullRequestCreations.delete(lockKey);
      }
    },
    // --- Internal MCP (agent) entry points; `windowId` is an agent viewer id. ---
    async agentListRepositories(connectionId: string, windowId?: string) {
      agentGitHubSession(connectionId, windowId);
      return github.listQuickFixRepositories(connectionId) as Promise<
        Array<{ fullName: string; owner: string; remoteUrl: string; defaultBranch: string }>
      >;
    },

    /**
     * What start-development needs of the destination (clone URL, default branch) and, with an issue, the identity
     * the workspace link pins. Both repositories must be inside the connection's scope; they may differ.
     */
    async agentResolveDevelopmentTarget(
      request: { connectionId: string; destinationRepository: string; issue?: { repository: string; number: number } },
      windowId?: string,
    ) {
      const session = agentGitHubSession(request.connectionId, windowId);
      assertGitHubRepositoryScope(session.connection, request.destinationRepository);
      if (request.issue) assertGitHubRepositoryScope(session.connection, request.issue.repository);
      // One repository read instead of paging the account's whole listing for a single destination.
      const destination = await readGitHub(session, () =>
        github.findQuickFixRepository(request.connectionId, request.destinationRepository),
      );
      if (!destination) throw new Error("The destination repository is not reachable with this connection.");
      let issueRef:
        { connectionId: string; repository: string; number: number; issueId: string; origin: string } | undefined;
      if (request.issue) {
        const origin = gitHubWorkItemOrigin(session.connection.hostUrl || "https://github.com");
        const result: GitHubIssueSearchResult = await readGitHub(session, () =>
          github.searchIssues(session.connection, session.token, {
            query: `${request.issue!.repository}#${request.issue!.number}`,
          }),
        );
        const issue = result.exact && result.issues.length === 1 ? result.issues[0] : undefined;
        if (!origin || !issue || issue.number !== request.issue.number)
          throw new Error("GitHub did not return the issue.");
        issueRef = {
          connectionId: request.connectionId,
          repository: issue.repository,
          number: issue.number,
          issueId: issue.id,
          origin,
        };
      }
      return {
        owner: destination.owner,
        repo: destination.name,
        remoteUrl: destination.remoteUrl,
        defaultBranch: destination.defaultBranch,
        issueRef,
      };
    },

    /** The pull request, its merge/check state and a bounded view of its review activity. */
    async agentGetPullRequest(
      request: { connectionId: string; repository: string; number: number },
      windowId?: string,
    ) {
      // The lookup, snapshot and detail layers each read the same pull request, reviews and checks. Inside this
      // call (and only this one) those identical reads are shared; guard re-reads stay live (github-agent-read-memo.ts).
      return withAgentReadMemo(async () => {
        const found = await agentLookupPullRequest(request, windowId);
        const workspaces = getState().workspaces.filter(
          (workspace) => (workspace.profileId || "default") === found.profileId,
        );
        const [snapshot, detail] = await Promise.all([
          readGitHub(found, () => github.getPullRequestActionSnapshot(found.prKey, { fresh: true })).catch(
            (error: unknown) => {
              log.warn("agent pull request snapshot unavailable", { err: errorMessage(error) });
              return null;
            },
          ),
          readGitHub(found, () => github.ensurePullRequestDetail(found.prKey, { workspaces, force: true })).catch(
            (error: unknown) => {
              log.warn("agent pull request detail unavailable", { err: errorMessage(error) });
              return null;
            },
          ),
        ]);
        found.assertCurrent();
        return { lookup: found.result, snapshot, detail: detail as Record<string, unknown> | null };
      });
    },

    async agentCommentPullRequest(
      request: { connectionId: string; repository: string; number: number; body: string },
      windowId?: string,
    ) {
      // A general comment needs the pull request's identity, not a summary of its reviews and comments, and not the
      // review detail load that a seeded summary would trigger inside addPullRequestComment.
      const found = await agentLookupPullRequest(request, windowId, { identityOnly: true });
      const [owner, repo] = request.repository.split("/");
      const receipt = await github.addPullRequestComment({
        prKey: found.prKey,
        body: request.body,
        viewerProfileId: getViewerProfileId(windowId),
        validatedIdentity: {
          connectionId: request.connectionId,
          owner,
          repo,
          number: request.number,
          repositoryId: found.result.repositoryId ?? "",
          nodeId: found.result.pullRequestNodeId,
          restId: found.result.pullRequestRestId,
        },
      });
      found.assertCurrent();
      scheduleAgentRefresh("agentCommentPullRequest");
      return { prKey: found.prKey, webUrl: found.result.webUrl, receipt: receipt ?? null };
    },

    /** Reads the pull request fresh, refuses what GitHub does not allow, then runs the action directly. */
    async agentPullRequestAction(
      request: {
        connectionId: string;
        repository: string;
        number: number;
        action: "merge" | "set_ready" | "close" | "reopen" | "enable_auto_merge" | "disable_auto_merge";
        mergeMethod?: "merge" | "squash" | "rebase";
        expectedHeadSha?: string;
      },
      windowId?: string,
    ) {
      const found = await agentLookupPullRequest(request, windowId);
      const snapshot = await readGitHub(found, () => github.getPullRequestActionSnapshot(found.prKey, { fresh: true }));
      found.assertCurrent();
      if (
        request.expectedHeadSha &&
        String(snapshot.source?.sha || "").toLowerCase() !== request.expectedHeadSha.toLowerCase()
      )
        throw new Error("The pull request head moved since it was read. Read it again before acting.");
      const outcome = await readGitHub(found, () =>
        github.executePullRequestAction({
          prKey: found.prKey,
          action: request.action,
          options: request.mergeMethod ? { mergeMethod: request.mergeMethod } : {},
          expectedSnapshot: snapshot,
        }),
      );
      scheduleAgentRefresh("agentPullRequestAction");
      return { prKey: found.prKey, webUrl: found.result.webUrl, snapshot, outcome };
    },

    /** Adds labels and assignees and requests reviewers, the same additions the UI makes (one verified write each). */
    async agentUpdatePullRequest(
      request: {
        connectionId: string;
        repository: string;
        number: number;
        addLabels?: string[];
        addAssignees?: string[];
        requestReviewers?: string[];
      },
      windowId?: string,
    ) {
      const found = await agentLookupPullRequest(request, windowId, { identityOnly: true });
      const { connection, token, assertCurrent } = found;
      const [owner, repo] = request.repository.split("/");
      const unique = (names: string[] | undefined) => [
        ...new Map((names || []).map((entry) => [entry.toLowerCase(), entry])).values(),
      ];
      const applied: Record<string, string[]> = {};
      const labels = unique(request.addLabels);
      if (labels.length) {
        const target = await readGitHub(found, () =>
          github.inspectPullRequestLabels(connection, token, owner, repo, request.number),
        );
        await readGitHub(found, () =>
          github.addPullRequestLabels(connection, token, owner, repo, request.number, target, labels, assertCurrent),
        );
        applied.labels = labels;
      }
      const assignees = unique(request.addAssignees);
      if (assignees.length) {
        const target = await readGitHub(found, () =>
          github.inspectPullRequestAssignees(connection, token, owner, repo, request.number),
        );
        await readGitHub(found, () =>
          github.addPullRequestAssignees(
            connection,
            token,
            owner,
            repo,
            request.number,
            target,
            assignees,
            assertCurrent,
          ),
        );
        applied.assignees = assignees;
      }
      for (const reviewer of unique(request.requestReviewers)) {
        const target = await readGitHub(found, () =>
          github.inspectWorkspaceReviewRequest(connection, token, owner, repo, request.number, reviewer),
        );
        await readGitHub(found, () =>
          github.requestWorkspacePullRequestReview(
            connection,
            token,
            owner,
            repo,
            request.number,
            target,
            assertCurrent,
          ),
        );
        (applied.reviewers ||= []).push(reviewer);
      }
      return { webUrl: found.result.webUrl, applied };
    },

    /** Opens a pull request from an already pushed branch, in a repository of the connection's scope. */
    async agentCreatePullRequest(
      request: {
        connectionId: string;
        repository: string;
        head: string;
        headRepository?: string;
        base: string;
        title: string;
        body: string;
        draft: boolean;
      },
      windowId?: string,
    ) {
      const session = agentGitHubSession(request.connectionId, windowId);
      assertGitHubRepositoryScope(session.connection, request.repository);
      if (request.headRepository) assertGitHubRepositoryScope(session.connection, request.headRepository);
      const [owner, repo] = request.repository.split("/");
      const fork =
        request.headRepository && request.headRepository.toLowerCase() !== request.repository.toLowerCase()
          ? { owner: request.headRepository.split("/")[0], repo: request.headRepository.split("/")[1] }
          : undefined;
      const lockKey = JSON.stringify([
        gitHubWorkItemOrigin(session.connection.hostUrl || "https://github.com"),
        request.repository.toLowerCase(),
        (request.headRepository || request.repository).toLowerCase(),
        request.head,
        request.base,
      ]);
      if (pullRequestCreations.has(lockKey))
        throw new Error("A pull request is already being created for these branches.");
      pullRequestCreations.add(lockKey);
      try {
        const receipt = await readGitHub(session, () =>
          github.createPullRequestForWorkspace({
            connectionId: request.connectionId,
            owner,
            repo,
            sourceBranch: request.head,
            ...(fork && { sourceRepository: fork }),
            targetBranch: request.base,
            title: request.title,
            description: request.body,
            isDraft: request.draft,
            workspaceProfileId: session.profileId,
            verifiedSession: { connection: session.connection, token: session.token },
          }),
        );
        scheduleAgentRefresh("agentCreatePullRequest");
        return receipt as { pullRequestNumber: number; url: string; title: string };
      } finally {
        pullRequestCreations.delete(lockKey);
      }
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async githubQuickFixListRepos(payload: any) {
      return { repositories: await github.listQuickFixRepositories(payload.connectionId, { fresh: true }) };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async githubQuickFixListBranches(payload: any) {
      return { branches: await github.listQuickFixBranches(payload.connectionId, payload.owner, payload.repo) };
    },
    async githubQuickFixCreateWorkspace(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      payload: any,
      windowId?: string,
      accepted?: AcceptedQuickFixContext,
      // A separate argument, never part of the payload: it comes from the runtime, not from a client.
      limit?: DevelopmentWorkspaceLimit,
    ) {
      const state = getState();
      const callerProfileId = accepted?.profileId ?? (getViewerProfileId(windowId) || "");
      const workItem =
        accepted?.workItem ??
        (payload.jiraIssueRef ? await resolveQuickFixWorkItem(payload.jiraIssueRef, windowId) : undefined);
      const storeIssueContext = payload.storeGitHubIssueContext === true;
      const issueAgent = payload.githubIssueAgent as JiraDevelopmentAgent | undefined;
      if (issueAgent && (!storeIssueContext || !ctx.operations || !ctx.startGitHubIssueAgent)) {
        throw new Error("Choose to save the GitHub issue context before starting an agent.");
      }
      if (storeIssueContext && !payload.githubIssueRef) throw new Error("Choose a GitHub issue to save its context.");
      const issue = payload.githubIssueRef
        ? await resolveGitHubIssueWorkItem(payload.githubIssueRef, windowId, storeIssueContext)
        : undefined;
      const prSource = payload.githubPullRequestSource as { connectionId: string; reference: string } | undefined;
      let pullRequestRef: NonNullable<WorkspaceState["quickfix"]>["githubPullRequestSource"];
      let assertPrSourceCurrent: (() => void) | undefined;
      if (prSource) {
        if (issue || workItem || !callerProfileId || windowId?.startsWith("remote:")) {
          throw new Error("Start development from a pull request in a local desktop window.");
        }
        const { connection, token } = getViewerGitHubConnection(prSource.connectionId, windowId, callerProfileId);
        const { host, repo, number } = resolveGitHubPullRequestReference(connection, prSource.reference);
        assertGitHubRepositoryScope(connection, repo);
        const scope = gitHubLookupConnectionScope(connection);
        assertPrSourceCurrent = () => {
          const current = getViewerGitHubConnection(prSource.connectionId, windowId, callerProfileId);
          if (current.token !== token || gitHubLookupConnectionScope(current.connection) !== scope) {
            throw new Error("GitHub connection changed while loading the pull request.");
          }
        };
        const { result: pullRequest } = await readGitHub({ connection, token }, () =>
          github.findPullRequestByReference(connection, token, prSource.reference, "", []),
        );
        assertPrSourceCurrent();
        const origin = gitHubWorkItemOrigin(pullRequest.webUrl);
        if (origin !== host.origin || pullRequest.number !== number) {
          throw new Error("GitHub did not return the selected pull request.");
        }
        assertGitHubRepositoryScope(connection, pullRequest.repository);
        pullRequestRef = gitHubDevelopmentPullRequestSchema.parse({
          connectionId: prSource.connectionId,
          origin,
          repository: pullRequest.repository.toLowerCase(),
          number: pullRequest.number,
          nodeId: pullRequest.pullRequestNodeId,
          restId: pullRequest.pullRequestRestId,
        });
      }
      const draftSource = payload.githubProjectDraftSource as
        | {
            connectionId: string;
            projectId: string;
            viewId?: string;
            itemId: string;
          }
        | undefined;
      let draftRef: NonNullable<WorkspaceState["quickfix"]>["githubProjectDraftSource"];
      let assertDraftSourceCurrent: (() => void) | undefined;
      if (draftSource) {
        if (issue || workItem || prSource || !callerProfileId || windowId?.startsWith("remote:")) {
          throw new Error("Start development from a project draft in a local desktop window.");
        }
        const { connection, token } = getViewerGitHubConnection(draftSource.connectionId, windowId, callerProfileId);
        const scope = gitHubLookupConnectionScope(connection);
        const findProject = (projects: SavedGitHubProject[] | undefined) =>
          projects?.find(
            ({ projectId, viewId }) => projectId === draftSource.projectId && viewId === draftSource.viewId,
          );
        const project = findProject(connection.projects);
        if (!project) throw new Error("This project view is not attached to the selected GitHub account.");
        const { accountId, url } = project;
        assertDraftSourceCurrent = () => {
          const current = getViewerGitHubConnection(draftSource.connectionId, windowId, callerProfileId);
          const saved = findProject(current.connection.projects);
          if (
            !saved ||
            saved.accountId !== accountId ||
            saved.url !== url ||
            current.token !== token ||
            gitHubLookupConnectionScope(current.connection) !== scope
          ) {
            throw new Error("The GitHub project connection changed while verifying the draft.");
          }
        };
        await readGitHub({ connection, token }, () =>
          github.verifyProjectDraftCard(connection, token, project, draftSource.itemId),
        );
        assertDraftSourceCurrent();
        draftRef = gitHubProjectDraftIdentitySchema.parse({
          connectionId: draftSource.connectionId,
          origin: gitHubWorkItemOrigin(url),
          projectId: draftSource.projectId,
          itemId: draftSource.itemId,
        });
      }
      const flightKeys: string[] = [];
      let existingWorkspaceId: string | undefined;
      let destinationOrigin: string | undefined;
      let assertDestinationCurrent: (() => void) | undefined;
      const repository = `${payload.owner}/${payload.repo}`.toLowerCase();
      function matchesCheckout(workspace: WorkspaceState): boolean {
        const quickfix = workspace.quickfix;
        if (
          !destinationOrigin ||
          !quickfix ||
          (workspace.profileId || "default") !== callerProfileId ||
          quickfix.branchName !== payload.newBranchName
        )
          return false;
        const remote = parseGitHubRepositoryRemote(quickfix.remoteUrl, destinationOrigin);
        return Boolean(remote && `${remote.owner}/${remote.repo}`.toLowerCase() === repository);
      }
      const sourceIssueRef = issue?.item.ref;
      const matchesSourceIssue = (ref: GitHubWorkItem["ref"]) =>
        !!sourceIssueRef &&
        ref.origin === sourceIssueRef.origin &&
        ref.connectionId === sourceIssueRef.connectionId &&
        ref.issueId === sourceIssueRef.issueId &&
        ref.number === sourceIssueRef.number;
      function canResume(workspace: WorkspaceState): boolean {
        return Boolean(
          !workItem &&
          matchesCheckout(workspace) &&
          workspace.quickfix?.connectionId === payload.connectionId &&
          workspace.quickfix?.baseBranch === payload.baseBranch &&
          (issue
            ? workspace.githubWorkItems?.some(({ ref }) => matchesSourceIssue(ref))
            : pullRequestRef
              ? sameGitHubDevelopmentPullRequest(workspace.quickfix?.githubPullRequestSource, pullRequestRef)
              : draftRef && sameGitHubProjectDraft(workspace.quickfix?.githubProjectDraftSource, draftRef)),
        );
      }
      if (issue || pullRequestRef || draftRef) {
        const { connection, assertCurrent } = getCurrentGitHubIssueConnection(payload.connectionId, windowId);
        const origin = gitHubWorkItemOrigin(connection.hostUrl || "https://github.com");
        if (!origin || !callerProfileId) throw new Error("The destination GitHub repository is unavailable.");
        destinationOrigin = origin;
        assertDestinationCurrent = assertCurrent;
        const owner = repository.split("/")[0];
        if (
          (connection.repositoryFilters?.length &&
            !connection.repositoryFilters.some(
              (name: unknown) => typeof name === "string" && name.toLowerCase() === repository,
            )) ||
          (connection.ownerFilters?.length &&
            !connection.ownerFilters.some((name: unknown) => typeof name === "string" && name.toLowerCase() === owner))
        ) {
          throw new Error("The destination repository is outside the configured GitHub scope.");
        }
        const sourceOrigin = issue?.item.ref.origin || pullRequestRef?.origin || draftRef?.origin;
        const sourceRepository = issue?.item.ref.repository || pullRequestRef?.repository;
        if (
          (origin !== sourceOrigin || (sourceRepository && repository !== sourceRepository.toLowerCase())) &&
          payload.confirmDifferentRepository !== true
        ) {
          throw new Error("Confirm the destination repository differs from the source repository.");
        }
        const existing = getState().workspaces.find(matchesCheckout);
        if (existing) {
          if (!canResume(existing)) {
            throw new Error(
              `This branch already has a workspace named "${existing.name}". Open that workspace or choose another branch name.`,
            );
          }
          if (storeIssueContext && !existing.quickfix?.hasGitHubIssueContext) {
            throw new Error(
              "This workspace was created without the issue context. Choose a new branch to save a copy.",
            );
          }
          limit?.(existing, true);
          existingWorkspaceId = existing.id;
        }
        if (issue) {
          flightKeys.push(
            JSON.stringify([
              callerProfileId,
              issue.item.ref.origin,
              issue.item.ref.connectionId,
              issue.item.ref.issueId,
            ]),
          );
        }
        flightKeys.push(JSON.stringify([callerProfileId, origin, repository, payload.newBranchName]));
        if (flightKeys.some((key) => gitHubDevelopmentCheckoutFlights.has(key))) {
          throw new Error("A workspace is already being created for this issue or branch.");
        }
        issue?.assertCurrent();
        assertPrSourceCurrent?.();
        assertDraftSourceCurrent?.();
        assertCurrent();
        for (const key of flightKeys) gitHubDevelopmentCheckoutFlights.add(key);
      }
      function recoverableCheckout(artifacts: Record<string, unknown> | undefined) {
        const confirmed = artifacts?.checkout as Partial<GitHubQuickFixCheckout> | undefined;
        if (typeof confirmed?.rootPath === "string" && typeof confirmed.cacheRepoPath === "string") {
          return { rootPath: confirmed.rootPath, cacheRepoPath: confirmed.cacheRepoPath };
        }
        const reserved = artifacts?.reservedCheckout as Partial<GitHubReservedQuickFixCheckout> | undefined;
        if (
          typeof reserved?.rootPath === "string" &&
          typeof reserved.cacheRepoPath === "string" &&
          isFullSha(reserved.expectedHeadSha)
        ) {
          return {
            rootPath: reserved.rootPath,
            cacheRepoPath: reserved.cacheRepoPath,
            expectedHeadSha: reserved.expectedHeadSha,
          };
        }
      }
      const saveWorkspace = async ({
        recoverCheckout,
        recordCheckout,
        reserveCheckout,
      }: {
        recoverCheckout?: GitHubQuickFixCheckout & { expectedHeadSha?: string };
        reserveCheckout?: (_checkout: GitHubReservedQuickFixCheckout) => Promise<void>;
        recordCheckout?: (_checkout: GitHubQuickFixCheckout) => Promise<void>;
      } = {}) => {
        const assertCheckoutCurrent = () => {
          issue?.assertCurrent();
          assertPrSourceCurrent?.();
          assertDraftSourceCurrent?.();
          assertDestinationCurrent?.();
        };
        assertCheckoutCurrent();
        const created = existingWorkspaceId
          ? undefined
          : await github.openQuickFixWorkspace({
              state,
              connectionId: payload.connectionId,
              owner: payload.owner,
              repo: payload.repo,
              remoteUrl: payload.remoteUrl,
              baseBranch: payload.baseBranch,
              newBranchName: payload.newBranchName,
              callerProfileId,
              ...(payload.initialCommit === true && { initialCommit: true }),
              ...((issue || pullRequestRef || draftRef) && { refuseExistingWorktree: true }),
              ...(recoverCheckout && { recoverCheckout }),
              ...(reserveCheckout && {
                reserveCheckout: async (checkout: GitHubReservedQuickFixCheckout) => {
                  assertCheckoutCurrent();
                  await reserveCheckout(checkout);
                  assertCheckoutCurrent();
                },
              }),
            });
        const newWorkspace = created ? normalizeWorkspace(created.workspace) : undefined;
        const workspaceId = existingWorkspaceId || newWorkspace?.id;
        if (!workspaceId) throw new Error("The development workspace is unavailable.");
        const checkout = newWorkspace?.review?.checkout;
        if (recordCheckout && checkout?.mode === "managed-worktree" && checkout.rootPath && checkout.cacheRepoPath) {
          await recordCheckout({ rootPath: checkout.rootPath, cacheRepoPath: checkout.cacheRepoPath });
        }
        if (storeIssueContext && issue && newWorkspace?.quickfix) {
          if (!newWorkspace.cwd || checkout?.mode !== "managed-worktree" || checkout.rootPath !== newWorkspace.cwd) {
            throw new Error("The new worktree could not be verified for the issue context.");
          }
          issue.assertCurrent();
          await writeGitHubIssueContext(
            newWorkspace.cwd,
            async (args) => (await github.runGit(newWorkspace.cwd, args)).stdout,
            issue.issue,
          );
          newWorkspace.quickfix.hasGitHubIssueContext = true;
        }
        await store.mutate((draft: AppState) => {
          assertCheckoutCurrent();
          const workspace = newWorkspace || draft.workspaces.find((workspace) => workspace.id === workspaceId);
          if (!workspace || (!newWorkspace && !canResume(workspace))) {
            throw new Error("The existing development workspace changed. Open the source again.");
          }
          if (pullRequestRef && workspace.quickfix) workspace.quickfix.githubPullRequestSource = pullRequestRef;
          if (!newWorkspace && issue && workspace.githubWorkItems) {
            workspace.githubWorkItems = workspace.githubWorkItems.map((item) =>
              matchesSourceIssue(item.ref) ? issue.item : item,
            );
          }
          if (newWorkspace) {
            if (workItem) workspace.workItems = [workItem];
            if (issue) workspace.githubWorkItems = [issue.item];
            if (draftRef && workspace.quickfix) workspace.quickfix.githubProjectDraftSource = draftRef;
            if (payload.holdAgentTabs === true || issue || pullRequestRef || draftRef)
              workspace.panels = holdAgentTabs(workspace.panels);
            limit?.(workspace, false);
            insertWorkspace(draft.workspaces, workspace, getViewerActiveWorkspaceId(windowId));
            // Creating a quickfix workspace IS work (V2 plan allowlist).
            markWorkspaceWorked(draft, workspace.id);
          }
          // Start development switches to the workspace itself once its agent tab is the active one.
          if (payload.deferActivation === true) return;
          draft.activeWorkspaceId = workspace.id;
          // See openAzurePullRequest for the cross-profile guard rationale.
          const mirrorResult = mirrorActivationIntoSlot(draft, windowId, workspace);
          if (mirrorResult && !mirrorResult.mirrored) {
            log.info("githubQuickFixCreate: skipping slot mirror (cross-profile)", {
              windowId,
              slotProfileId: mirrorResult.slotProfileId,
              workspaceProfileId: mirrorResult.workspaceProfileId,
            });
          }
        });
        return { workspaceId };
      };
      try {
        const operations = ctx.operations;
        let workspaceId: string;
        const source = issue?.item.ref || pullRequestRef || draftRef;
        if (source && operations) {
          const kind = issue
            ? "github-issue-development"
            : pullRequestRef
              ? "github-pr-development"
              : "github-project-draft-development";
          const idempotencyKey = JSON.stringify([
            destinationOrigin,
            payload.connectionId,
            repository,
            payload.newBranchName,
          ]);
          const previous = operations.findByKey(callerProfileId, kind, idempotencyKey);
          if (!existingWorkspaceId) {
            const conflictingCheckout = operations.list(callerProfileId).some((operation) => {
              if (
                operation.operationId === previous?.operationId ||
                !["github-issue-development", "github-pr-development", "github-project-draft-development"].includes(
                  operation.kind,
                ) ||
                operation.workspaceId ||
                !recoverableCheckout(operation.artifacts)
              ) {
                return false;
              }
              return (
                operation.idempotencyKey ===
                JSON.stringify([destinationOrigin, operation.intent.connectionId, repository, payload.newBranchName])
              );
            });
            if (conflictingCheckout) {
              throw new Error("This branch has an unfinished GitHub checkout. Resume it from its original source.");
            }
          }
          const savedIssue = githubIssueLinkSchema.shape.ref
            .extend({ origin: z.string() })
            .safeParse(previous?.intent.issue);
          if (sourceIssueRef && savedIssue.success && !matchesSourceIssue(savedIssue.data)) {
            throw new Error("This branch is reserved for a different GitHub issue.");
          }
          const savedSource = gitHubDevelopmentPullRequestSchema.safeParse(previous?.intent.pullRequest);
          if (
            pullRequestRef &&
            savedSource.success &&
            !sameGitHubDevelopmentPullRequest(savedSource.data, pullRequestRef)
          ) {
            throw new Error("This branch is reserved for a different GitHub pull request.");
          }
          // Keep the original hash when the verified source repository has been renamed.
          const journalPr = savedSource.success ? savedSource.data : pullRequestRef;
          const hashSource = journalPr
            ? gitHubPullRequestIdentitySchema.parse({
                connectionId: journalPr.connectionId,
                origin: journalPr.origin,
                repository: journalPr.repository,
                number: journalPr.number,
              })
            : sourceIssueRef && savedIssue.success
              ? previous?.intent.issue
              : source;
          const inputHash = createHash("sha256")
            .update(
              JSON.stringify([
                hashSource,
                idempotencyKey,
                payload.baseBranch,
                payload.remoteUrl,
                ...(storeIssueContext ? [true] : []),
                ...(issueAgent ? [issueAgent] : []),
              ]),
            )
            .digest("hex");
          let failure: unknown;
          const launchAgent = async (operation: Parameters<OperationRunner>[0], workspaceId: string) => {
            if (!issueAgent) return;
            try {
              await operation.update({ step: "agent-starting", artifacts: { agentStartupPending: false } });
              issue?.assertCurrent();
              broadcastState();
              await ctx.startGitHubIssueAgent?.(workspaceId, callerProfileId, issueAgent);
            } catch (error) {
              failure = error;
              throw error;
            }
          };
          const completeRecovered = async (operationId: string, recoveredId: string) => {
            await operations.confirmRecoveredWorkspace(
              operationId,
              callerProfileId,
              recoveredId,
              issueAgent
                ? async (operation) => {
                    await launchAgent(operation, recoveredId);
                    return { workspaceId: recoveredId };
                  }
                : undefined,
            );
            if (issueAgent) {
              await operations.waitForCompletion(operationId);
              if (failure) throw failure;
            }
          };
          if (existingWorkspaceId) {
            ({ workspaceId } = await saveWorkspace());
            const operation = previous;
            const checkout = recoverableCheckout(operation?.artifacts);
            const savedCheckout = getState().workspaces.find(({ id }) => id === workspaceId)?.review?.checkout;
            if (
              operation?.inputHash === inputHash &&
              (!operation.workspaceId ||
                (issueAgent &&
                  operation.workspaceId === workspaceId &&
                  operation.artifacts.agentStartupPending === true)) &&
              (operation.status === "failed" || operation.status === "interrupted") &&
              checkout?.rootPath &&
              checkout.cacheRepoPath &&
              checkout.rootPath === savedCheckout?.rootPath &&
              checkout.cacheRepoPath === savedCheckout.cacheRepoPath
            ) {
              await completeRecovered(operation.operationId, workspaceId);
            }
          } else {
            const runCheckout: OperationRunner = async (operation) => {
              try {
                const result = await saveWorkspace({
                  reserveCheckout: (reservedCheckout) =>
                    operation.update({
                      step: "checkout-reserved",
                      artifacts: { reservedCheckout, ...(issueAgent && { agentStartupPending: true }) },
                    }),
                  recordCheckout: (checkout) =>
                    operation.update({
                      step: "checkout-confirmed",
                      artifacts: { checkout, ...(issueAgent && { agentStartupPending: true }) },
                    }),
                });
                await operation.update({ step: "workspace-saved", workspaceId: result.workspaceId });
                await launchAgent(operation, result.workspaceId);
                return result;
              } catch (error) {
                failure = error;
                throw error;
              }
            };
            const { record, replayed } = await operations.accept(
              {
                kind,
                profileId: callerProfileId,
                originWorkspaceId: kind,
                idempotencyKey,
                inputHash,
                initialStep: "checkout",
                intent: {
                  reserveBeforeCheckout: true,
                  ...(storeIssueContext && { storeIssueContext: true }),
                  ...(issueAgent && { issueAgent }),
                  ...(issue ? { issue: source } : pullRequestRef ? { pullRequest: source } : { projectDraft: source }),
                  connectionId: payload.connectionId,
                  repository,
                  baseBranch: payload.baseBranch,
                  branch: payload.newBranchName,
                },
              },
              runCheckout,
            );
            const restarted =
              replayed && record.intent.reserveBeforeCheckout === true
                ? await operations.restartBeforeArtifacts(record.operationId, callerProfileId, "checkout", runCheckout)
                : false;
            if (!replayed || restarted) {
              await operations.waitForCompletion(record.operationId);
              if (failure) throw failure;
            }
            if (operations.isRunning(record.operationId)) {
              throw new Error("A workspace is already being created for this issue or branch.");
            }
            const workspace = getState().workspaces.find(({ id }) => id === record.workspaceId);
            const checkout = recoverableCheckout(record.artifacts);
            if (replayed && !record.workspaceId && checkout) {
              ({ workspaceId } = await saveWorkspace({ recoverCheckout: checkout }));
              await completeRecovered(record.operationId, workspaceId);
            } else if (!workspace || !canResume(workspace)) {
              throw new Error(
                "GitHub checkout could not be confirmed. Check local worktrees before starting it again.",
              );
            } else {
              issue?.assertCurrent();
              assertPrSourceCurrent?.();
              assertDraftSourceCurrent?.();
              assertDestinationCurrent?.();
              workspaceId = workspace.id;
            }
          }
        } else {
          ({ workspaceId } = await saveWorkspace());
        }
        // Remote viewer: activate the quickfix in the CALLER's remote context.
        if (payload.deferActivation !== true) mirrorRemoteViewerWorkspace(windowId, workspaceId);
        await registerGitWorkspaces();
        await refreshGit(workspaceId);
        sessions.syncWithState(getState());
        ensureVisibleSession(workspaceId);
        broadcastState();
        // `resumed`: the workspace existed before this call (same source and branch). A caller must not re-configure it.
        return { workspaceId, resumed: Boolean(existingWorkspaceId) };
      } finally {
        for (const key of flightKeys) gitHubDevelopmentCheckoutFlights.delete(key);
      }
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async githubQuickFixCreate(payload: any = {}, windowId?: string) {
      await handlers.githubQuickFixCreateWorkspace(payload, windowId);
      return getPayload();
    },
  };
  return handlers;
}
