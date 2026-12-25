import type { GitHubReactionRequest } from "../shared/github-reaction.js";
import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { isFullSha, sameRemote } from "../shared/review-source-identity.js";
import {
  type GitHubClosedPullRequests,
  type GitHubPullRequestLookup,
  type GitHubPullRequestSearchResult,
  type GitHubPendingStackRegistration,
} from "../shared/github-pr-lookup.js";
import type { GitHubPullRequestSearchRequest } from "./ipc-schemas.js";
import { gitHubWorkItemOrigin } from "../shared/github-work-item.js";
import { type GitHubReviewHistoryRequest, type GitHubReviewHistoryResult } from "../shared/github-review-history.js";
import type { SavedGitHubProject } from "../shared/github-project.js";
import type { GitHubIssueStatusOption } from "../shared/github-issue.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { AutomationPrReference } from "./automations/automation-pr-closure.js";
import { type GitHubIssueFeed } from "./automations/github-issue-activity.js";
import type { AutomationEvent } from "../shared/automation-events.js";
import { execFileText } from "./process-utils.js";
import type { GitHubCommentReceipt } from "./github-comment-receipt.js";
import { type GitHubInlineReviewReceipt } from "./github-inline-review-receipt.js";
import { assertPrKeyBelongsToProvider } from "./shared/provider-utils.js";
import { createGitHubApi, GitHubHttpError } from "./github-api.js";
import type { GitHubCheckRerunReceipt } from "./azure-review-store.js";
import { GitHubGraphQLMutationError, isGitHubAuthenticationFailure } from "./github-http-error.js";
import { gitHubBaseRepositoryId, type GitHubDiffRevision, type GitHubReviewAnchor } from "./github-review-anchor.js";
import { BaseProviderManager } from "./shared/base-manager.js";
import type { ReviewInfo } from "../shared/types/state.js";
import {
  reviewPrMergeMethodSchema,
  selectReviewPrMergeMethod,
  type ReviewPrAction,
  type ReviewPrActionOptions,
  type ReviewPrActionOutcome,
  type ReviewPrActionSnapshot,
  type ReviewPrCheck,
} from "../shared/review-pr-actions.js";
import { classifyGitHubRequest, parseGitHubUrl } from "./github-audit-log-store.js";
import { gitHubAgentAuditDetails } from "./github-agent-audit.js";
import { agentMemoRead } from "./github-agent-read-memo.js";
import {
  GITHUB_REVIEW_ICON,
  GITHUB_REVIEW_COLOR,
  getDefaultReviewRoot,
  buildRepositoryRemoteUrl,
  exactGitHubRestId,
  gitHubPullRequestLockKeys,
  matchesPinnedPullRequest,
} from "./github-utils.js";
import { reviewPrActionSnapshotFingerprint } from "./shared/review-pr-action-fingerprint.js";
import {
  type SyncConnection,
  type SyncWorkspace,
  type SyncOptions,
  type CheckItem,
  GITHUB_NAME_SEGMENT,
  matchesGitHubActionRevision,
  matchesGitHubSourceRepository,
  type EnsureCacheRepoOptions,
  type PrepareManagedReviewCheckoutOptions,
  type OpenReviewWorkspaceOptions,
  type GitHubQuickFixCheckout,
  type OpenQuickFixWorkspaceOptions,
  type DetectDeltasOptions,
  type AuthenticatedGitHubUser,
  type WorkspacePullRequestTarget,
  GitHubPullRequestCreationUnconfirmed,
  matchesGitHubPullRequest,
  gitHubPullRequestState,
  hasGitHubMergeEvidence,
  hasInconsistentGitHubMergeState,
  gitHubAutoMergeState,
  isGitHubPullRequestAuthor,
  matchesGitHubPullRequestLinks,
} from "./github-manager-support.js";
import * as githubCheckRerun from "./github-check-rerun.js";
import * as githubConnections from "./github-connections.js";
import * as githubSync from "./github-sync.js";
import * as githubReviewActivity from "./github-review-activity.js";
import * as githubPrDetail from "./github-pr-detail.js";
import * as githubPrLookupService from "./github-pr-lookup-service.js";
import * as githubWorkItems from "./github-work-items.js";
import * as githubReviewWorkspace from "./github-review-workspace.js";
import * as githubComments from "./github-comments.js";
export {
  type GitHubQuickFixCheckout,
  type GitHubReservedQuickFixCheckout,
  GitHubPullRequestCreationUnconfirmed,
  resolveGitHubPullRequestReference,
} from "./github-manager-support.js";

interface GitHubReviewStore {
  getGitHubCheckRerun(id: string): GitHubCheckRerunReceipt | undefined;
  recordGitHubCheckRerun(id: string, receipt: GitHubCheckRerunReceipt): Promise<void>;
  getState(): {
    githubCheckReruns?: Record<string, GitHubCheckRerunReceipt>;
    connections?: Record<
      string,
      {
        connectionId?: string;
        status?: string;
        lastError?: string;
        lastSyncAt?: string | null;
        lastSuccessAt?: string | null;
        githubDeniedScope?: string | null;
      }
    >;
    trackedPullRequests?: Record<string, Record<string, unknown>>;
  };
  getTrackedPullRequest(key: string): Record<string, unknown> | null;
  upsertTrackedPullRequest(
    key: string,
    patch: Record<string, unknown>,
    assertCurrent?: (current: Record<string, unknown> | undefined) => void,
  ): Promise<void>;
  upsertConnectionState(
    connectionId: string,
    patch: {
      status: string;
      lastError?: string;
      lastSyncAt?: string;
      lastSuccessAt?: string;
      githubDeniedScope?: string | null;
    },
  ): Promise<void>;
}

interface AuthenticatedGitHubUserCacheEntry {
  fingerprint: string;
  identity: AuthenticatedGitHubUser | null;
  retryAfter?: number;
  pending?: Promise<AuthenticatedGitHubUser | null>;
}

export class GitHubManager extends BaseProviderManager {
  declare reviewStore: GitHubReviewStore;
  /** @internal */
  readonly requestAuditContext = new AsyncLocalStorage<{
    connectionId: string;
    userInitiated: boolean;
    operationId?: string;
  }>();
  /** @internal */
  readonly authenticatedUserCache = new Map<string, AuthenticatedGitHubUserCacheEntry>();
  /** @internal */
  connectionScopeRevision = 0;
  /** @internal */
  readonly connectionRevisions = new Map<string, number>();
  /** @internal */
  readonly accessDeniedConnections = new Set<string>();
  /** The reset time last logged per connection; until it passes, a new rate limit is not logged again. */
  /** @internal */
  readonly loggedRateLimits = new Map<string, number>();

  /** @internal */
  logRateLimit(account: { id: string; label?: string }, error: GitHubHttpError): void {
    return githubSync.logRateLimit.call(this, account, error);
  }

  /** Connections the issue poller reads through; their API sessions must survive a review sync of other profiles. */
  /** @internal */
  issuePollConnections: Array<{ id: string; profileId?: string }> = [];
  /** @internal */
  readonly lastInboxPolls = new Map<
    string,
    {
      fingerprint: string;
      items: Record<string, unknown>[];
      followedOnly: Map<string, string>;
      nextIndex: number;
      searchPartial: boolean;
    }
  >();
  /** @internal */
  readonly staleReviewRounds = new Map<string, Set<string>>();
  /** @internal */
  readonly wantsAutomationChecks: (summary: Record<string, unknown>) => boolean;
  /** @internal */
  readonly onAutomationChecks?: (summary: Record<string, unknown>, detectedAt: string) => void;
  /** @internal */
  readonly wantsAutomationClosure?: (reference: AutomationPrReference) => boolean;
  /** @internal */
  readonly onAutomationClosure?: (event: AutomationEvent) => Promise<void>;
  /** @internal */
  automationChecksVisited = new Set<string>();
  constructor(
    {
      credentialStore,
      reviewStore,
      reviewBridgeStore = null,
      auditLogStore = null,
      fetchImpl = globalThis.fetch,
      execFileTextImpl = execFileText,
      now = () => Date.now(),
      onReviewActivity,
      wantsAutomationChecks = () => false,
      onAutomationChecks,
      wantsAutomationClosure,
      onAutomationClosure,
    }: {
      credentialStore: ConstructorParameters<typeof BaseProviderManager>[0]["credentialStore"];
      reviewStore: GitHubReviewStore;
      reviewBridgeStore?: ConstructorParameters<typeof BaseProviderManager>[0]["reviewBridgeStore"];
      auditLogStore?: ConstructorParameters<typeof BaseProviderManager>[0]["auditLogStore"];
      fetchImpl?: typeof globalThis.fetch;
      execFileTextImpl?: typeof execFileText;
      now?: () => number;
      onReviewActivity?: ConstructorParameters<typeof BaseProviderManager>[0]["onReviewActivity"];
      wantsAutomationChecks?: (summary: Record<string, unknown>) => boolean;
      onAutomationChecks?: (summary: Record<string, unknown>, detectedAt: string) => void;
      wantsAutomationClosure?: (reference: AutomationPrReference) => boolean;
      onAutomationClosure?: (event: AutomationEvent) => Promise<void>;
    } = {} as never,
  ) {
    super({
      credentialStore,
      reviewStore,
      reviewBridgeStore,
      auditLogStore,
      fetchImpl,
      execFileTextImpl,
      now,
      onReviewActivity,
      createApi: createGitHubApi,
    });
    this.providerLabel = "github";
    this.wantsAutomationChecks = wantsAutomationChecks;
    this.onAutomationChecks = onAutomationChecks;
    this.wantsAutomationClosure = wantsAutomationClosure;
    this.onAutomationClosure = onAutomationClosure;
    this.defaultGitLogin = "x-access-token";
    this.connectionNotFoundMessage = "GitHub connection was not found.";
    this.syncErrorFallbackMessage = "GitHub sync failed.";
    this.reviewIcon = GITHUB_REVIEW_ICON;
    this.reviewColor = GITHUB_REVIEW_COLOR;
    this.parentWorkspaceKind = "github";
    this.providerDisplayName = "GitHub";
    this.getDefaultReviewRoot = getDefaultReviewRoot;
  }

  async _getAuthenticatedUserIdentity(
    connection: SyncConnection,
    token: string,
  ): Promise<AuthenticatedGitHubUser | null> {
    return githubConnections._getAuthenticatedUserIdentity.call(this, connection, token);
  }

  override seedPullRequestSummary(
    prKey: string,
    summary: Parameters<BaseProviderManager["seedPullRequestSummary"]>[1],
  ): void {
    if (!this.accessDeniedConnections.has(String(summary.connectionId || ""))) {
      super.seedPullRequestSummary(prKey, summary);
    }
  }

  /** @internal */
  findActionSummary(prKey: string): Record<string, unknown> | null {
    return githubConnections.findActionSummary.call(this, prKey);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override _logAudit(raw: any): void {
    if (!this.auditLogStore) return;
    const classification = raw.classification ?? classifyGitHubRequest(raw.method, raw.url);
    const urlInfo = parseGitHubUrl(raw.url);
    const context = this.requestAuditContext.getStore();
    const rawUrl = typeof raw.url === "string" ? raw.url : "";
    const redactedUrl = URL.canParse(rawUrl) ? new URL(rawUrl) : null;
    if (redactedUrl) {
      redactedUrl.username = "";
      redactedUrl.password = "";
      redactedUrl.search = "";
      redactedUrl.hash = "";
    }
    const resourceId = /\/(?:pulls|issues|actions\/(?:runs|jobs|workflows))\/(\d+)(?:\/|$)/.exec(
      redactedUrl?.pathname || "",
    )?.[1];
    const requestId = typeof raw.requestId === "string" && /^[\w:-]{1,128}$/.test(raw.requestId) ? raw.requestId : "";
    const operationId = context?.operationId;
    const agentOrigin = gitHubAgentAuditDetails();
    this.auditLogStore.logEntry({
      ...classification,
      timestamp: new Date().toISOString(),
      connectionId: context?.connectionId ?? this._auditConnectionId,
      owner: urlInfo.owner,
      repository: urlInfo.repository,
      method: raw.method || "GET",
      url: redactedUrl?.href || "",
      resourceId: resourceId ?? "",
      operationId,
      statusCode: raw.statusCode,
      success: raw.success !== false,
      // Provider and transport errors may echo submitted content or private URLs.
      errorMessage:
        raw.success === false
          ? Number.isInteger(raw.statusCode) && raw.statusCode >= 400 && raw.statusCode <= 599
            ? `GitHub HTTP ${raw.statusCode}`
            : "GitHub request failed"
          : null,
      durationMs: raw.durationMs ?? null,
      userInitiated: context?.userInitiated ?? this._auditUserInitiated,
      ...((requestId || operationId || agentOrigin) && {
        details: JSON.stringify({
          ...(requestId && { requestId }),
          ...(operationId && { operationId }),
          ...agentOrigin,
        }),
      }),
    });
  }

  async verifyConnection(connectionInput: Record<string, unknown>): Promise<{
    ok: boolean;
    login: string;
    name: string;
    avatarUrl: string;
    hostUrl: string;
  }> {
    return githubConnections.verifyConnection.call(this, connectionInput);
  }

  /** @internal */
  belongsToConnection(connectionId: string, entry: unknown, key?: string): boolean {
    return githubConnections.belongsToConnection.call(this, connectionId, entry, key);
  }

  getConnectionScopeRevision(connectionId: string): number {
    return githubConnections.getConnectionScopeRevision.call(this, connectionId);
  }

  invalidateConnection(connectionId: string, profileId: string, denied?: GitHubHttpError): void {
    return githubConnections.invalidateConnection.call(this, connectionId, profileId, denied);
  }

  async recordAuthenticationFailure(connection: SyncConnection, error: GitHubHttpError): Promise<void> {
    return githubConnections.recordAuthenticationFailure.call(this, connection, error);
  }

  /** @internal */
  currentConnectionFor(connection: SyncConnection, token: string) {
    return githubConnections.currentConnectionFor.call(this, connection, token);
  }

  /** @internal */
  observeAuthentication(connection: SyncConnection, token: string) {
    return githubConnections.observeAuthentication.call(this, connection, token);
  }

  async sync(options: SyncOptions = {}): Promise<Record<string, unknown>> {
    return githubSync.sync.call(this, options);
  }

  async _fetchGitHubConnectionPrs(
    connection: SyncConnection,
    token: string,
    ctx: {
      workspaces: SyncWorkspace[];
      gitSnapshots: Record<string, unknown>;
      activeProfileId: string;
      seedingConnection: boolean;
      visibleSummaries: Record<string, unknown>[];
      trackedPullRequests: Record<string, Record<string, unknown>>;
      detailMap: Record<string, Record<string, unknown>>;
      newActivityEvents: unknown[];
      previousPoll?: { items: Record<string, unknown>[]; followedOnly: Map<string, string>; nextIndex: number };
      deferredInboxKeys: Set<string>;
      followedOnly: Map<string, string>;
      rejectedPullRequests: Set<string>;
      isCurrent?: () => boolean;
      takeAutomationChecks?: (summary: Record<string, unknown>) => boolean;
    },
  ): Promise<{ nextIndex: number; deferred: number; searchPartial: boolean }> {
    return githubSync._fetchGitHubConnectionPrs.call(this, connection, token, ctx);
  }

  async _resolveStaleGitHubPr(
    ws: SyncWorkspace,
    existing: Record<string, unknown> | undefined,
    conn: SyncConnection,
    token: string,
  ): Promise<Record<string, unknown> | null> {
    return githubSync._resolveStaleGitHubPr.call(this, ws, existing, conn, token);
  }

  _detectGitHubReviewActivityDeltas(options: DetectDeltasOptions): {
    events: import("./shared/review-activity.js").ReviewActivityEvent[];
    lastNotifiedActivityAt: string;
  } {
    return githubReviewActivity._detectGitHubReviewActivityDeltas.call(this, options);
  }

  /** @internal */
  async readReviewMergeBase(
    connection: ReturnType<GitHubManager["resolveConnectionAndToken"]>["connection"],
    token: string,
    owner: string,
    repo: string,
    revision: GitHubDiffRevision,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    return githubPrDetail.readReviewMergeBase.call(this, connection, token, owner, repo, revision, signal);
  }

  async ensurePullRequestDetail(
    prKey: string,
    options: { workspaces?: SyncWorkspace[]; force?: boolean; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    return githubPrDetail.ensurePullRequestDetail.call(this, prKey, options);
  }

  async searchPullRequestsByTitle(
    connection: SyncConnection,
    token: string,
    options: Omit<GitHubPullRequestSearchRequest, "connectionId">,
  ): Promise<GitHubPullRequestSearchResult> {
    return githubPrLookupService.searchPullRequestsByTitle.call(this, connection, token, options);
  }

  async listRecentlyClosedPullRequests(
    connection: SyncConnection,
    token: string,
    page = 1,
  ): Promise<GitHubClosedPullRequests> {
    return githubPrLookupService.listRecentlyClosedPullRequests.call(this, connection, token, page);
  }

  /** @internal */
  matchingFollowEntries(connection: SyncConnection, prKey: string) {
    return githubPrLookupService.matchingFollowEntries.call(this, connection, prKey);
  }

  isPullRequestFollowed(
    connection: SyncConnection,
    prKey: string,
    nodeId?: string | null,
    restId?: number | null,
    repositoryIds?: { repositoryId?: string; sourceRepositoryId?: string },
  ): boolean {
    return githubPrLookupService.isPullRequestFollowed.call(this, connection, prKey, nodeId, restId, repositoryIds);
  }

  async unfollowPullRequestByReference(
    connection: SyncConnection,
    reference: string,
    expectedNodeId?: string,
    assertCurrent?: () => void,
    expectedRestId?: number,
  ): Promise<void> {
    return githubPrLookupService.unfollowPullRequestByReference.call(
      this,
      connection,
      reference,
      expectedNodeId,
      assertCurrent,
      expectedRestId,
    );
  }

  async setPullRequestFollow(
    connection: SyncConnection,
    target: GitHubPullRequestLookup,
    follow: boolean,
    assertCurrent?: () => void,
    repositoryIds?: { repositoryId?: string; sourceRepositoryId?: string },
  ): Promise<void> {
    return githubPrLookupService.setPullRequestFollow.call(
      this,
      connection,
      target,
      follow,
      assertCurrent,
      repositoryIds,
    );
  }

  previewPullRequestStackBase(connection: SyncConnection, token: string, owner: string, repo: string, branch: string) {
    return githubPrLookupService.previewPullRequestStackBase.call(this, connection, token, owner, repo, branch);
  }

  registerPullRequestInStack(
    connection: SyncConnection,
    token: string,
    owner: string,
    repo: string,
    number: number,
    registration: GitHubPendingStackRegistration,
    assertCurrent: () => void,
  ) {
    return githubPrLookupService.registerPullRequestInStack.call(
      this,
      connection,
      token,
      owner,
      repo,
      number,
      registration,
      assertCurrent,
    );
  }

  async verifyClosedPullRequestForCleanup(
    connection: SyncConnection,
    token: string,
    repository: string,
    number: number,
    repositoryId: string,
    expectedSourceBranch?: string,
    expectedNodeId?: string,
    expectedRestId?: number,
  ) {
    return githubPrLookupService.verifyClosedPullRequestForCleanup.call(
      this,
      connection,
      token,
      repository,
      number,
      repositoryId,
      expectedSourceBranch,
      expectedNodeId,
      expectedRestId,
    );
  }

  async inspectWorkspacePullRequest(connection: SyncConnection, token: string, reference: string) {
    return githubPrLookupService.inspectWorkspacePullRequest.call(this, connection, token, reference);
  }

  async findPullRequestByReference(
    connection: SyncConnection,
    token: string,
    reference: string,
    selectedRepo: string,
    workspaces: SyncWorkspace[],
    options?: {
      includeStack?: boolean;
      mergeRequestId?: string;
      includeFiles?: boolean;
      fileListPage?: number;
      filePath?: string;
      activityPage?: number;
      reviewThread?: {
        threadId: string;
        rootId: number;
        continuation?: { cursor: string; knownReplyIds: number[] };
      };
      expectedActivityNodeId?: string;
      expectedActivityRestId?: number;
      expectedDiffNodeId?: string;
      expectedDiffRestId?: number;
      expectedHeadSha?: string;
      expectedBaseSha?: string;
      /**
       * Confirm only that the pull request exists on this repository and connection (one read, same identity
       * checks), without listing its reviews and comments to build a summary. For callers that need no summary.
       */
      identityOnly?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<{ result: GitHubPullRequestLookup; summary: Record<string, unknown> }> {
    return githubPrLookupService.findPullRequestByReference.call(
      this,
      connection,
      token,
      reference,
      selectedRepo,
      workspaces,
      options,
    );
  }

  updateProjectAttachments(connectionId: string, projects: SavedGitHubProject[]): void {
    return githubWorkItems.updateProjectAttachments.call(this, connectionId, projects);
  }

  attachProject(...args: Parameters<ReturnType<typeof createGitHubApi>["attachProject"]>) {
    return githubWorkItems.attachProject.call(this, ...args);
  }

  getActionsCatalog(...args: Parameters<ReturnType<typeof createGitHubApi>["getActionsCatalog"]>) {
    return githubWorkItems.getActionsCatalog.call(this, ...args);
  }

  async prepareActionsCommand(...args: Parameters<ReturnType<typeof createGitHubApi>["prepareActionsCommand"]>) {
    return githubWorkItems.prepareActionsCommand.call(this, ...args);
  }

  getActionsJobLog(...args: Parameters<ReturnType<typeof createGitHubApi>["getActionsJobLog"]>) {
    return githubWorkItems.getActionsJobLog.call(this, ...args);
  }

  getProjectBoard(...args: Parameters<ReturnType<typeof createGitHubApi>["getProjectBoard"]>) {
    return githubWorkItems.getProjectBoard.call(this, ...args);
  }

  verifyProjectDraftCard(...args: Parameters<ReturnType<typeof createGitHubApi>["verifyProjectDraftCard"]>) {
    return githubWorkItems.verifyProjectDraftCard.call(this, ...args);
  }

  setProjectCardField(...args: Parameters<ReturnType<typeof createGitHubApi>["setProjectCardField"]>) {
    return githubWorkItems.setProjectCardField.call(this, ...args);
  }

  createIssue(...args: Parameters<ReturnType<typeof createGitHubApi>["createIssue"]>) {
    return githubWorkItems.createIssue.call(this, ...args);
  }

  updateIssue(...args: Parameters<ReturnType<typeof createGitHubApi>["updateIssue"]>) {
    return githubWorkItems.updateIssue.call(this, ...args);
  }

  setIssueStatus(...args: Parameters<ReturnType<typeof createGitHubApi>["setIssueStatus"]>) {
    return githubWorkItems.setIssueStatus.call(this, ...args);
  }

  fetchIssueAttachment(...args: Parameters<ReturnType<typeof createGitHubApi>["fetchIssueAttachment"]>) {
    return githubWorkItems.fetchIssueAttachment.call(this, ...args);
  }

  /** @internal */
  userRepositoryCache = new Map<string, { readAt: number; tokenHash: string; repositories: unknown[] }>();

  /** @internal */
  async readUserRepositories(
    connection: Parameters<ReturnType<typeof createGitHubApi>["listUserRepos"]>[0],
    token: string,
    fresh = false,
  ): Promise<unknown[]> {
    return githubWorkItems.readUserRepositories.call(this, connection, token, fresh);
  }

  async listAccountRepositoryOwners(
    connection: Parameters<ReturnType<typeof createGitHubApi>["listUserRepos"]>[0],
    token: string,
  ): Promise<Array<{ login: string; organization: boolean }>> {
    return githubWorkItems.listAccountRepositoryOwners.call(this, connection, token);
  }

  async listIssueFilterOptions(
    connection: Parameters<ReturnType<typeof createGitHubApi>["listUserRepos"]>[0],
    token: string,
    repositories: string[],
  ): Promise<{
    labels: string[];
    milestones: string[];
    users: string[];
    statuses?: GitHubIssueStatusOption[];
    partial?: true;
  }> {
    return githubWorkItems.listIssueFilterOptions.call(this, connection, token, repositories);
  }

  searchIssues(...args: Parameters<ReturnType<typeof createGitHubApi>["searchIssues"]>) {
    return githubWorkItems.searchIssues.call(this, ...args);
  }

  setIssuePollConnections(connections: Array<{ id: string; profileId?: string }>): void {
    return githubWorkItems.setIssuePollConnections.call(this, connections);
  }

  issueActivityFeed(
    connection: { id: string; profileId?: string; apiBaseUrl?: string; hostUrl?: string },
    token: string,
    owner: string,
    repo: string,
  ): GitHubIssueFeed {
    return githubWorkItems.issueActivityFeed.call(this, connection, token, owner, repo);
  }

  async getReviewHistory(
    request: GitHubReviewHistoryRequest,
    signal?: AbortSignal,
    viewerProfileId?: string | null,
  ): Promise<GitHubReviewHistoryResult> {
    return githubPrDetail.getReviewHistory.call(this, request, signal, viewerProfileId);
  }

  async getCheckDetail(
    prKey: string,
    checkRunId: number,
    expectedHeadSha: string,
    includeLog: boolean,
    signal?: AbortSignal,
    comparePrevious = false,
    annotationPage?: import("../shared/github-check-detail.js").GitHubCheckAnnotationPage,
    viewerProfileId?: string | null,
  ) {
    return githubPrDetail.getCheckDetail.call(
      this,
      prKey,
      checkRunId,
      expectedHeadSha,
      includeLog,
      signal,
      comparePrevious,
      annotationPage,
      viewerProfileId,
    );
  }

  /** @internal */
  readonly rerunningCheckSuites = new Set<string>();

  async rerunCheck(
    prKey: string,
    checkItem: CheckItem,
    viewerProfileId?: string | null,
  ): Promise<Record<string, unknown>> {
    return githubCheckRerun.rerunCheck.call(this, prKey, checkItem, viewerProfileId);
  }

  async ensureCacheRepo(options: EnsureCacheRepoOptions): Promise<string> {
    return githubReviewWorkspace.ensureCacheRepo.call(this, options);
  }

  async prepareManagedReviewCheckout(options: PrepareManagedReviewCheckoutOptions): Promise<{
    mode: string;
    rootPath: string;
    cacheRepoPath: string;
    sourceBranch: string;
    targetBranch: string;
  }> {
    return githubReviewWorkspace.prepareManagedReviewCheckout.call(this, options);
  }

  buildReviewMetadata(
    summary: Record<string, unknown>,
    checkout: Record<string, unknown>,
    extra: { parentWorkspaceId?: string; previousReview?: Partial<ReviewInfo> | null } = {},
  ): Record<string, unknown> {
    return githubReviewWorkspace.buildReviewMetadata.call(this, summary, checkout, extra);
  }

  async openReviewWorkspace(options: OpenReviewWorkspaceOptions): Promise<{
    workspace: Record<string, unknown>;
    created: boolean;
    attached: boolean;
  }> {
    return githubReviewWorkspace.openReviewWorkspace.call(this, options);
  }

  // ---------------------------------------------------------------------------
  // Write actions
  // ---------------------------------------------------------------------------

  /** @internal */
  readonly changingReviewStates = new Set<string>();

  /** @internal */
  async withReviewStateWrite(
    keys: string[],
    connection: SyncConnection,
    token: string,
    write: (assertCurrent: () => void) => Promise<void>,
  ): Promise<void> {
    return githubComments.withReviewStateWrite.call(this, keys, connection, token, write);
  }

  async setFileViewed(
    prKey: string,
    path: string,
    expected: { headSha: string; baseSha: string },
    viewed: boolean,
    viewerProfileId?: string | null,
  ): Promise<void> {
    return githubComments.setFileViewed.call(this, prKey, path, expected, viewed, viewerProfileId);
  }

  /** @internal */
  readonly changingCommentReactions = new Set<string>();

  async setCommentReaction(request: GitHubReactionRequest, viewerProfileId?: string | null): Promise<void> {
    return githubComments.setCommentReaction.call(this, request, viewerProfileId);
  }

  async setReviewThreadResolved(
    prKey: string,
    rootCommentId: number,
    resolved: boolean,
    viewerProfileId?: string | null,
  ): Promise<void> {
    return githubComments.setReviewThreadResolved.call(this, prKey, rootCommentId, resolved, viewerProfileId);
  }

  /** @internal */
  resolveViewerConnection(connectionId: string, viewerProfileId?: string | null) {
    return githubComments.resolveViewerConnection.call(this, connectionId, viewerProfileId);
  }

  /** @internal */
  withAuthenticatedWrite<T>(
    connection: SyncConnection,
    token: string,
    write: (assertCurrent: () => void, auditOperationId: string) => Promise<T>,
    auditOperationId: string = randomUUID(),
  ): Promise<T> {
    return (githubComments.withAuthenticatedWrite<T>).call(this, connection, token, write, auditOperationId);
  }

  /** @internal */
  readonly publishingPullRequests = new Set<string>();

  /** @internal */
  async publishOnPullRequest<T>(
    target: {
      connection: SyncConnection;
      token: string;
      owner: string;
      repo: string;
      pullNumber: number;
      identity: { nodeId?: string; restId?: number };
      reservedOperationId?: string;
    },
    publish: (assertCurrent: () => void, auditOperationId: string) => Promise<T>,
  ): Promise<T> {
    return (githubComments.publishOnPullRequest<T>).call(this, target, publish);
  }

  /** @internal */
  async publishComment(
    send: () => Promise<unknown>,
    expected: {
      auditOperationId?: string;
      targetUrl: string;
      body: string;
      rootId?: number;
      path?: string;
      commitId?: string;
      position?: { line: number; startLine?: number; side: "LEFT" | "RIGHT" };
      connectionIsCurrent: () => SyncConnection | null;
      accountId: string;
      readBack: (id: number) => Promise<unknown>;
    },
  ): Promise<GitHubCommentReceipt | undefined> {
    return githubComments.publishComment.call(this, send, expected);
  }

  async addPullRequestComment(options: {
    prKey: string;
    body: string;
    threadId?: string | number | null;
    filePath?: string;
    lineNumber?: number | null;
    lineSide?: "old" | "new";
    diffAnchor?: GitHubReviewAnchor | null;
    previousPushedHeadSha?: string;
    reservedOperationId?: string;
    viewerProfileId?: string | null;
    /**
     * A pull request the caller has just read and identity-checked (the agent path). A general comment needs only
     * that identity, so this skips the review detail load (files, checks, threads) a stored summary would trigger.
     * The pre-publish read of the pull request still runs against these pins, and the receipt is still read back.
     */
    validatedIdentity?: {
      connectionId: string;
      owner: string;
      repo: string;
      number: number;
      /** Base repository id of the pull request as read; the pre-publish guard refuses a different one. */
      repositoryId: string;
      nodeId?: string;
      restId?: number;
    };
  }): Promise<GitHubCommentReceipt | undefined> {
    return githubComments.addPullRequestComment.call(this, options);
  }

  async submitInlinePullRequestReview(options: {
    prKey: string;
    event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
    body?: string;
    reservedOperationId?: string;
    viewerProfileId?: string | null;
    drafts: readonly { body: string; anchor: GitHubReviewAnchor }[];
  }): Promise<GitHubInlineReviewReceipt> {
    return githubComments.submitInlinePullRequestReview.call(this, options);
  }

  async submitPullRequestReview(options: {
    prKey: string;
    event: string;
    body?: string;
    commitId?: string;
    expectedBaseSha?: string;
    expectedIdentity?: {
      nodeId: string;
      restId?: number;
      revision?: Pick<ReviewPrActionSnapshot, "source" | "target">;
    };
    assertActionCurrent?: () => void;
    viewerProfileId?: string | null;
  }): Promise<unknown> {
    return githubComments.submitPullRequestReview.call(this, options);
  }

  async getPullRequestActionSnapshot(prKey: string, _options: { fresh: true }): Promise<ReviewPrActionSnapshot> {
    return githubComments.getPullRequestActionSnapshot.call(this, prKey, _options);
  }

  /** @internal */
  async readPullRequestActionSnapshot(
    prKey: string,
    pinnedNodeId?: string,
    pinnedRestId?: number,
  ): Promise<ReviewPrActionSnapshot> {
    const current = this.findActionSummary(prKey);
    if (!current) throw new Error("Pull request is not available in the current GitHub snapshot.");
    const summary = current;
    const connectionId = String(summary.connectionId || "");
    const connection = this.findConnection(connectionId);
    if (!connection) throw new Error("GitHub connection was not found.");
    const token = this.credentialStore.getSecret(connection.tokenRef || "");
    if (!token) throw new Error("PAT is missing.");
    const repository = summary.repository as Record<string, unknown>;
    const priorPullRequest = summary.pullRequest as Record<string, unknown>;
    const owner = String(repository.owner || "");
    const repo = String(repository.name || "");
    const number = priorPullRequest.number as number | string;
    if (!owner || !repo || !number) throw new Error("Pull request identity is incomplete.");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const api = this.api as any;
    const signal = AbortSignal.timeout(15_000);
    const currentConnection = this.currentConnectionFor(connection, token);
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (!currentConnection()) throw new Error("The GitHub connection changed while loading pull request actions.");
    };
    const observeAuthentication = this.observeAuthentication(connection, token);
    const read = <T>(run: () => T) =>
      this.requestAuditContext.run({ connectionId, userInitiated: true }, () => observeAuthentication(run));
    const optionalRead = async <T>(run: () => T) => {
      try {
        return await read(run);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof GitHubHttpError && error.status === 401) throw error;
        return undefined;
      }
    };
    assertCurrent();
    // Shared inside an agent read (see github-agent-read-memo.ts); a snapshot that guards a write runs outside
    // that scope and always reads live.
    const pr = await read(() =>
      agentMemoRead(["pr", connectionId, owner, repo, Number(number)], () =>
        api.getPullRequest(connection, token, owner, repo, number, signal),
      ),
    );
    assertCurrent();
    if (!matchesGitHubPullRequest(pr, `${owner}/${repo}`, Number(number))) {
      throw new Error("GitHub did not return this pull request.");
    }
    if (repository.id && gitHubBaseRepositoryId(pr) !== repository.id) {
      throw new Error("The GitHub repository identity changed. Refresh the pull request.");
    }
    if (
      (pinnedRestId !== undefined && pr.id !== pinnedRestId) ||
      (priorPullRequest.restId !== undefined && pr.id !== priorPullRequest.restId) ||
      (pinnedNodeId && pr.node_id !== pinnedNodeId) ||
      (typeof priorPullRequest.nodeId === "string" && priorPullRequest.nodeId && pr.node_id !== priorPullRequest.nodeId)
    ) {
      throw new Error("The GitHub pull request identity changed. Refresh the pull request.");
    }
    const head = pr.head as { sha?: string; ref?: string; repo?: { full_name?: string; id?: number } } | undefined;
    const base = pr.base as { sha?: string; ref?: string; repo?: { full_name?: string; id?: number } } | undefined;
    const sourceRepositoryId = head?.repo?.id;
    if (!matchesGitHubSourceRepository(pr, summary.sourceRepository)) {
      throw new Error("The GitHub source repository identity changed. Refresh the pull request.");
    }
    const targetRepositoryId = base?.repo?.id;
    const headSha = String(head?.sha || "");
    const baseSha = String(base?.sha || "");
    const nodeId = String(pr.node_id || "");
    const baseBranch = String(base?.ref || "");
    const pullRequestState = gitHubPullRequestState(pr);
    const inconsistentMerge = hasInconsistentGitHubMergeState(pr, pullRequestState);
    if (pinnedNodeId && inconsistentMerge) {
      throw new Error("GitHub returned conflicting pull request merge state.");
    }
    const open = pullRequestState === "open" && !inconsistentMerge;
    const [checkRuns, combinedStatus, reviews, details, stackMembership, queueState] = await Promise.all([
      headSha ? optionalRead(() => api.listCheckRuns(connection, token, owner, repo, headSha, signal)) : undefined,
      headSha ? optionalRead(() => api.getCombinedStatus(connection, token, owner, repo, headSha, signal)) : undefined,
      read(() =>
        agentMemoRead(["reviews", connectionId, owner, repo, Number(number)], () =>
          api.listReviews(connection, token, owner, repo, number, signal),
        ),
      ),
      nodeId ? optionalRead(() => api.getPullRequestActionDetails(connection, token, nodeId, signal)) : undefined,
      open ? read(() => api.getStackMembership(connection, token, owner, repo, number, signal)) : "unknown",
      open && nodeId && headSha && baseSha && baseBranch
        ? optionalRead(() =>
            api.getPullRequestMergeQueueState(connection, token, { nodeId, headSha, baseSha, baseBranch }, signal),
          )
        : undefined,
    ]);
    assertCurrent();
    const latestSummary = this.findActionSummary(prKey);
    const latestRepository = latestSummary?.repository as typeof repository | undefined;
    const latestPullRequest = latestSummary?.pullRequest as typeof priorPullRequest | undefined;
    if (
      latestSummary?.connectionId !== connectionId ||
      latestRepository?.owner !== owner ||
      latestRepository?.name !== repo ||
      (latestRepository?.id && gitHubBaseRepositoryId(pr) !== latestRepository.id) ||
      latestPullRequest?.number !== number ||
      (latestPullRequest.nodeId && pr.node_id !== latestPullRequest.nodeId) ||
      (latestPullRequest.restId !== undefined && pr.id !== latestPullRequest.restId) ||
      !matchesGitHubSourceRepository(pr, latestSummary.sourceRepository)
    ) {
      throw new Error("The GitHub pull request identity changed. Refresh the pull request.");
    }
    const checks: ReviewPrCheck[] = [];
    for (const run of (checkRuns ?? []) as Array<Record<string, unknown>>) {
      const conclusion = String(run.conclusion || "").toLowerCase();
      const status = String(run.status || "").toLowerCase();
      const state = ["success", "neutral", "skipped"].includes(conclusion)
        ? "success"
        : ["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"].includes(conclusion)
          ? "failure"
          : status === "completed"
            ? "unknown"
            : "pending";
      checks.push({
        name: String(run.name || "Check"),
        state,
        kind: "check_run",
        ...(run.html_url ? { url: String(run.html_url) } : {}),
        ...(run.output && typeof run.output === "object" && (run.output as Record<string, unknown>).title
          ? { details: String((run.output as Record<string, unknown>).title) }
          : {}),
      });
    }
    for (const status of (combinedStatus?.statuses || []) as Array<Record<string, unknown>>) {
      const rawState = String(status.state || "").toLowerCase();
      checks.push({
        name: String(status.context || "Commit status"),
        state:
          rawState === "success"
            ? "success"
            : rawState === "failure" || rawState === "error"
              ? "failure"
              : rawState === "pending"
                ? "pending"
                : "unknown",
        kind: "commit_status",
        ...(status.target_url ? { url: String(status.target_url) } : {}),
        ...(status.description ? { details: String(status.description) } : {}),
      });
    }
    const failed = checks.filter((check) => check.state === "failure").length;
    const pending = checks.filter((check) => check.state === "pending").length;
    const successful = checks.filter((check) => check.state === "success").length;
    const checksIncomplete = !checkRuns || !combinedStatus;
    const hasUnknown = checksIncomplete || checks.some((check) => check.state === "unknown");
    const checkState = !checks.length
      ? "unknown"
      : failed
        ? "failure"
        : pending
          ? "pending"
          : hasUnknown
            ? "unknown"
            : "success";
    const latestReviews = new Map<string, string>();
    for (const review of reviews as Array<Record<string, unknown>>) {
      const login = String((review.user as Record<string, unknown> | undefined)?.login || "").toLowerCase();
      const state = String(review.state || "").toUpperCase();
      if (login && state !== "COMMENTED" && state !== "PENDING") latestReviews.set(login, state);
    }
    const reviewStates = [...latestReviews.values()];
    if (!["open", "closed", "merged"].includes(pullRequestState)) {
      throw new Error(`GitHub returned an unsupported pull request state: ${pullRequestState || "missing"}.`);
    }
    const isDraft = pr.draft === true;
    const repositorySettings = details?.repository;
    const verifiedRepository =
      nodeId &&
      headSha &&
      baseSha &&
      details?.id === nodeId &&
      details.headRefOid === headSha &&
      details.baseRefOid === baseSha &&
      typeof repositorySettings?.nameWithOwner === "string" &&
      repositorySettings.nameWithOwner.toLowerCase() === `${owner}/${repo}`.toLowerCase();
    const autoMerge = gitHubAutoMergeState(verifiedRepository ? details.autoMergeRequest : undefined);
    const autoMergeMethod = reviewPrMergeMethodSchema.safeParse(
      autoMerge === true ? String(details.autoMergeRequest.mergeMethod || "").toLowerCase() : undefined,
    );
    const mergeStateStatus = verifiedRepository ? String(details.mergeStateStatus || "").toUpperCase() : "";
    const reviewDecision = verifiedRepository ? String(details.reviewDecision || "").toUpperCase() : "";
    let mergeReadiness: ReviewPrActionSnapshot["mergeReadiness"];
    if (pullRequestState !== "open" || isDraft || mergeStateStatus === "DRAFT" || mergeStateStatus === "DIRTY") {
      mergeReadiness = {
        state: "blocked",
        reason:
          pullRequestState !== "open"
            ? "Pull request is not open."
            : isDraft || mergeStateStatus === "DRAFT"
              ? "Draft pull requests cannot be merged."
              : "Pull request has merge conflicts.",
      };
    } else if (reviewDecision === "CHANGES_REQUESTED" || mergeStateStatus === "BLOCKED") {
      mergeReadiness = {
        state: "blocked",
        reason:
          reviewDecision === "CHANGES_REQUESTED"
            ? "Reviewers requested changes."
            : "GitHub reports that merge requirements are blocked.",
      };
    } else if (reviewDecision === "REVIEW_REQUIRED" || ["BEHIND", "UNSTABLE"].includes(mergeStateStatus)) {
      mergeReadiness = {
        state: "pending",
        reason:
          reviewDecision === "REVIEW_REQUIRED"
            ? "Required reviews are still pending."
            : `GitHub reports merge state ${mergeStateStatus}.`,
      };
    } else if (mergeStateStatus === "CLEAN" && ["APPROVED", "REVIEW_REQUIRED", ""].includes(reviewDecision)) {
      mergeReadiness = { state: "ready" };
    } else {
      mergeReadiness = { state: "unknown", reason: "GitHub did not provide a known merge readiness state." };
    }
    if (mergeReadiness.state === "ready" && checksIncomplete) {
      mergeReadiness = { state: "unknown", reason: "GitHub did not verify the checks for this revision." };
    }
    let mergeMethods: ReviewPrActionSnapshot["mergeMethods"];
    const canWriteRepository =
      verifiedRepository && ["WRITE", "MAINTAIN", "ADMIN"].includes(repositorySettings.viewerPermission);
    if (
      verifiedRepository &&
      typeof repositorySettings.mergeCommitAllowed === "boolean" &&
      typeof repositorySettings.squashMergeAllowed === "boolean" &&
      typeof repositorySettings.rebaseMergeAllowed === "boolean"
    ) {
      const allowed = reviewPrMergeMethodSchema.options.filter((method) => {
        if (method === "merge") return repositorySettings.mergeCommitAllowed;
        if (method === "squash") return repositorySettings.squashMergeAllowed;
        return repositorySettings.rebaseMergeAllowed;
      });
      const preferred = reviewPrMergeMethodSchema.safeParse(
        String(repositorySettings.viewerDefaultMergeMethod || "").toLowerCase(),
      );
      mergeMethods = {
        allowed,
        ...(preferred.success && allowed.includes(preferred.data) && { viewerDefault: preferred.data }),
      };
    }
    const directMergeAllowedByQueue = queueState?.enabled === false && queueState.enqueued === false;
    const canEnqueue =
      canWriteRepository &&
      queueState?.enabled === true &&
      queueState.enqueued === false &&
      queueState.canEnqueue === true &&
      stackMembership === "none" &&
      mergeReadiness.state === "ready";
    if (queueState?.enqueued) {
      mergeReadiness = { state: "blocked", reason: "This pull request is already in the GitHub merge queue." };
    } else if (queueState?.enabled) {
      mergeReadiness = {
        state: "blocked",
        reason: canEnqueue
          ? "The target branch uses the GitHub merge queue."
          : "Open the pull request on GitHub to add it to the merge queue.",
      };
    } else if (pullRequestState === "open" && stackMembership === "member") {
      mergeReadiness = {
        state: "blocked",
        reason: "This PR belongs to a GitHub stack. Review the merge scope on GitHub.",
      };
    } else if (mergeReadiness.state === "ready" && stackMembership !== "none") {
      mergeReadiness = {
        state: "unknown",
        reason: "GitHub stack membership could not be verified. Open the PR on GitHub to merge.",
      };
    }
    if (mergeReadiness.state === "ready" && !directMergeAllowedByQueue) {
      mergeReadiness = {
        state: "unknown",
        reason: "GitHub did not verify the merge queue settings for the target branch. Open the PR on GitHub to merge.",
      };
    }
    if (mergeReadiness.state === "ready" && !mergeMethods?.allowed.length) {
      mergeReadiness = mergeMethods
        ? { state: "blocked", reason: "GitHub has no enabled merge method for this repository." }
        : { state: "unknown", reason: "GitHub did not verify the merge methods for this repository." };
    }
    const viewerIsAuthor =
      (verifiedRepository && details.viewerDidAuthor === true) ||
      isGitHubPullRequestAuthor(pr.user, connection.currentUserLogin);
    const supportedActions: ReviewPrAction[] =
      pullRequestState === "open"
        ? [
            ...(!viewerIsAuthor ? (["approve"] as ReviewPrAction[]) : []),
            ...(canWriteRepository ? (["request_review"] as ReviewPrAction[]) : []),
            ...(canWriteRepository &&
            new URL(String(connection.hostUrl || "https://github.com")).origin === "https://github.com"
              ? (["rerequest_review"] as ReviewPrAction[])
              : []),
            ...(canEnqueue ? (["enqueue_merge"] as ReviewPrAction[]) : []),
            ...(canWriteRepository && mergeReadiness.state === "ready" ? (["merge"] as ReviewPrAction[]) : []),
            ...(verifiedRepository &&
            details.viewerCanEnableAutoMerge === true &&
            autoMerge === false &&
            stackMembership === "none" &&
            directMergeAllowedByQueue &&
            mergeMethods?.allowed.length
              ? (["enable_auto_merge"] as ReviewPrAction[])
              : []),
            ...(verifiedRepository && details.viewerCanDisableAutoMerge === true && autoMerge === true
              ? (["disable_auto_merge"] as ReviewPrAction[])
              : []),
            ...(verifiedRepository && details.viewerCanUpdate === true
              ? ([isDraft ? "set_ready" : "set_draft"] as ReviewPrAction[])
              : []),
            ...(verifiedRepository && details.viewerCanClose === true ? (["close"] as ReviewPrAction[]) : []),
          ]
        : pullRequestState === "closed" && verifiedRepository && details.viewerCanReopen === true
          ? ["reopen"]
          : [];
    const origin = gitHubWorkItemOrigin(connection.hostUrl || "https://github.com");
    return {
      provider: "github",
      prKey,
      connectionId,
      repository: `${owner}/${repo}`,
      number,
      ...(nodeId && { githubNodeId: nodeId }),
      ...(typeof pr.id === "number" && Number.isSafeInteger(pr.id) && pr.id > 0 && { githubRestId: pr.id }),
      ...(origin && {
        url: `${origin}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pull/${number}`,
      }),
      title: String(pr.title || ""),
      state: pullRequestState as ReviewPrActionSnapshot["state"],
      isDraft,
      autoMerge,
      ...(autoMergeMethod.success && { autoMergeMethod: autoMergeMethod.data }),
      source: {
        repository: String(head?.repo?.full_name || ""),
        ...(typeof sourceRepositoryId === "number" &&
          Number.isSafeInteger(sourceRepositoryId) &&
          sourceRepositoryId > 0 && {
            repositoryId: sourceRepositoryId,
          }),
        branch: String(head?.ref || ""),
        sha: headSha,
      },
      target: {
        repository: String(base?.repo?.full_name || `${owner}/${repo}`),
        ...(typeof targetRepositoryId === "number" &&
          Number.isSafeInteger(targetRepositoryId) &&
          targetRepositoryId > 0 && {
            repositoryId: targetRepositoryId,
          }),
        branch: baseBranch,
        sha: baseSha,
      },
      checks: { state: checkState, total: checks.length, successful, failed, pending, items: checks },
      mergeReadiness: inconsistentMerge
        ? { state: "unknown", reason: "GitHub returned conflicting pull request merge information." }
        : mergeReadiness,
      ...(mergeMethods && { mergeMethods }),
      ...(canWriteRepository && repositorySettings.isInOrganization === true && { teamReviewers: true as const }),
      review: {
        approvals: reviewStates.filter((state) => state === "APPROVED").length,
        changesRequested: reviewStates.filter((state) => state === "CHANGES_REQUESTED").length,
        requiredApprovals: null,
      },
      supportedActions: !inconsistentMerge ? supportedActions : [],
    };
  }

  async validatePullRequestReviewer(
    snapshot: ReviewPrActionSnapshot,
    login: string,
    repeat: boolean,
    signal = AbortSignal.timeout(15_000),
  ): Promise<{ login: string; id: number }> {
    const [owner, repo] = snapshot.repository.split("/");
    const [organization, teamSlug] = login.split("/");
    if (teamSlug && (!snapshot.teamReviewers || organization.toLowerCase() !== owner.toLowerCase())) {
      throw new Error("Choose a team from the GitHub organization that owns this repository.");
    }
    const { connection, token } = this.resolveConnectionAndToken(snapshot.connectionId);
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const currentConnection = this.currentConnectionFor(connection, token);
    const observeAuthentication = this.observeAuthentication(connection, token);
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (!currentConnection()) throw new Error("The GitHub connection changed while verifying the reviewer.");
    };
    const verify = async () => {
      let complete = true;
      const teamRepeat = Boolean(teamSlug && repeat);
      const readPending = () =>
        api.listRequestedReviewers(
          connection,
          token,
          owner,
          repo,
          snapshot.number,
          () => {
            complete = false;
          },
          signal,
        );
      const [candidate, pending, reviews] = await Promise.all([
        teamSlug
          ? api.getPullRequestTeamReviewerPermission(connection, token, owner, repo, teamSlug, signal)
          : api.getPullRequestReviewerPermission(connection, token, owner, repo, login, signal),
        teamRepeat ? undefined : readPending(),
        repeat && !teamSlug ? api.listReviews(connection, token, owner, repo, snapshot.number, signal) : [],
      ]);
      assertCurrent();
      if (!candidate) throw new Error("GitHub did not verify write permission for that reviewer.");
      if (
        repeat &&
        !teamSlug &&
        !reviews.some(
          (review: { user?: { id?: number }; submitted_at?: string; state?: string }) =>
            review.user?.id === candidate.id && review.submitted_at && review.state !== "PENDING",
        )
      )
        throw new Error("GitHub did not return a previous submitted review from that reviewer.");
      const canonicalName = teamSlug ? candidate.login.split("/")[1] : candidate.login;
      const pr = await api.getPullRequest(connection, token, owner, repo, snapshot.number, signal);
      assertCurrent();
      const knownSummary = this.findActionSummary(snapshot.prKey);
      const knownPullRequest = knownSummary?.pullRequest as { nodeId?: string; restId?: number } | undefined;
      const knownRepository = knownSummary?.repository as { id?: string } | undefined;
      if (
        (knownSummary && knownSummary.connectionId !== snapshot.connectionId) ||
        (knownRepository?.id && gitHubBaseRepositoryId(pr) !== knownRepository.id) ||
        !matchesGitHubPullRequest(pr, snapshot.target.repository, Number(snapshot.number)) ||
        !matchesPinnedPullRequest(pr.node_id, pr.id, knownPullRequest) ||
        !matchesPinnedPullRequest(pr.node_id, pr.id, {
          nodeId: snapshot.githubNodeId,
          restId: snapshot.githubRestId,
        }) ||
        pr.state !== "open" ||
        hasGitHubMergeEvidence(pr) ||
        !matchesGitHubActionRevision(pr, snapshot)
      )
        throw new Error("Pull request changed since the action was proposed. Refresh and propose it again.");
      const author = pr.user as { login?: string; id?: number } | undefined;
      if (
        !teamSlug &&
        (!author?.login || author.id === candidate.id || author.login.toLowerCase() === candidate.login.toLowerCase())
      ) {
        throw new Error("Choose a reviewer other than the pull request author.");
      }
      if (teamSlug && repeat) {
        const previous =
          typeof pr.node_id === "string" &&
          pr.node_id &&
          (await api.hasPreviousTeamReviewRequest(
            connection,
            token,
            {
              nodeId: pr.node_id,
              headSha: snapshot.source.sha,
              baseSha: snapshot.target.sha,
              teamId: candidate.id,
              organization,
              slug: canonicalName,
            },
            signal,
          ));
        if (!previous) throw new Error("GitHub did not verify a previous review request for that team.");
        assertCurrent();
      }
      const activeRequests = teamRepeat ? await readPending() : pending;
      assertCurrent();
      const requested = teamSlug ? activeRequests?.teams : activeRequests?.users;
      if (!complete || !this.validRequestedReviewers(requested, Boolean(teamSlug)))
        throw new Error("GitHub did not return the complete reviewer requests.");
      if (
        requested.some(
          (entry: { id?: number; login?: string; slug?: string }) =>
            entry?.id === candidate.id ||
            (teamSlug ? entry?.slug : entry?.login)?.toLowerCase() === canonicalName.toLowerCase(),
        )
      )
        throw new Error("That reviewer already has a pending review request.");
      return candidate;
    };
    return this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
      observeAuthentication(verify),
    );
  }

  async executePullRequestAction({
    prKey,
    action,
    options = {},
    expectedSnapshot,
  }: {
    prKey: string;
    action: ReviewPrAction;
    options?: ReviewPrActionOptions;
    expectedSnapshot: ReviewPrActionSnapshot;
  }): Promise<ReviewPrActionOutcome> {
    assertPrKeyBelongsToProvider("github", prKey);
    const current = this.findActionSummary(prKey);
    if (!current) throw new Error("Pull request identity is no longer available.");
    const connectionId = String(current.connectionId || "");
    const connection = this.findConnection(connectionId);
    if (!connection) throw new Error("GitHub connection was not found.");
    const token = this.credentialStore.getSecret(connection.tokenRef || "");
    if (!token) throw new Error("PAT is missing.");
    const currentConnection = this.currentConnectionFor(connection, token);
    const observeAuthentication = this.observeAuthentication(connection, token);
    const assertCurrent = () => {
      if (!currentConnection())
        throw new Error("The GitHub connection changed while preparing the pull request action.");
    };
    const write = <T>(run: () => T) => {
      assertCurrent();
      return observeAuthentication(run);
    };
    const snapshot = await this.readPullRequestActionSnapshot(prKey);
    const inspectedNodeId = snapshot.githubNodeId;
    assertCurrent();
    if (reviewPrActionSnapshotFingerprint(snapshot) !== reviewPrActionSnapshotFingerprint(expectedSnapshot)) {
      throw new Error("Pull request changed since the action was proposed. Refresh and propose it again.");
    }
    if (
      !snapshot.source.sha ||
      !snapshot.target.sha ||
      !snapshot.source.repository ||
      !snapshot.source.branch ||
      !snapshot.target.repository ||
      !snapshot.target.branch
    ) {
      throw new Error("Cannot act on a pull request without complete source and target identity and commit SHAs.");
    }
    if (!snapshot.supportedActions.includes(action)) throw new Error(`GitHub does not support the ${action} action.`);
    if (action === "merge" && snapshot.mergeReadiness.state !== "ready") {
      throw new Error(
        snapshot.mergeReadiness.reason || "GitHub has not confirmed that this pull request is ready to merge.",
      );
    }
    const mergeMethod = selectReviewPrMergeMethod(snapshot.mergeMethods, options.mergeMethod);
    if ((action === "merge" || action === "enable_auto_merge") && !mergeMethod) {
      throw new Error("The requested merge method is unavailable for this GitHub repository.");
    }
    const repository = current.repository as Record<string, unknown>;
    const owner = String(repository.owner || "");
    const repo = String(repository.name || "");
    const number = snapshot.number;
    this.setAuditContext({ connectionId, userInitiated: true });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const api = this.api as any;
    let confirmationSnapshot = snapshot;
    const readConfirmedPullRequest = async (signal = AbortSignal.timeout(6000)) => {
      const pr = await observeAuthentication(() => api.getPullRequest(connection, token, owner, repo, number, signal));
      signal.throwIfAborted();
      if (
        !matchesGitHubPullRequest(pr, snapshot.target.repository, Number(number)) ||
        pr.state !== (action === "reopen" ? "closed" : "open") ||
        hasGitHubMergeEvidence(pr) ||
        pr.draft !== snapshot.isDraft ||
        typeof pr.node_id !== "string" ||
        !pr.node_id ||
        pr.node_id !== inspectedNodeId ||
        (confirmationSnapshot.githubRestId !== undefined && pr.id !== confirmationSnapshot.githubRestId) ||
        !matchesGitHubActionRevision(pr, confirmationSnapshot)
      ) {
        throw new Error("Pull request changed since the action was proposed. Refresh and propose it again.");
      }
      if (action === "approve" && isGitHubPullRequestAuthor(pr.user, connection.currentUserLogin)) {
        throw new Error("You cannot approve your own pull request.");
      }
      const source = pr.head as { repo?: { id?: unknown } } | undefined;
      const target = pr.base as { repo?: { id?: unknown } } | undefined;
      const knownId = (id: unknown) => (typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined);
      confirmationSnapshot = {
        ...confirmationSnapshot,
        githubRestId: knownId(pr.id) ?? confirmationSnapshot.githubRestId,
        source: {
          ...snapshot.source,
          repositoryId: knownId(source?.repo?.id) ?? confirmationSnapshot.source.repositoryId,
        },
        target: {
          ...snapshot.target,
          repositoryId: knownId(target?.repo?.id) ?? confirmationSnapshot.target.repositoryId,
        },
      };
      return {
        nodeId: pr.node_id,
        restId: confirmationSnapshot.githubRestId,
        sourceId: confirmationSnapshot.source.repositoryId,
        targetId: confirmationSnapshot.target.repositoryId,
      };
    };
    const readConfirmedNodeId = async (signal?: AbortSignal): Promise<string> =>
      (await readConfirmedPullRequest(signal)).nodeId;
    const readConfirmedMergeTarget = async (
      enqueue: boolean,
      deadline = AbortSignal.timeout(6000),
    ): Promise<string> => {
      const signal = AbortSignal.any([deadline, AbortSignal.timeout(6000)]);
      const [membership, queue] = await observeAuthentication(() =>
        Promise.all([
          api.getStackMembership(connection, token, owner, repo, number, signal),
          api.getPullRequestMergeQueueState(
            connection,
            token,
            {
              nodeId: inspectedNodeId,
              headSha: snapshot.source.sha,
              baseSha: snapshot.target.sha,
              baseBranch: snapshot.target.branch,
            },
            signal,
          ),
        ]),
      );
      signal.throwIfAborted();
      assertCurrent();
      if (membership !== "none") {
        throw new Error("GitHub stack membership changed or could not be verified. Open the PR on GitHub.");
      }
      if (queue?.enabled !== enqueue || queue.enqueued !== false || (enqueue && queue.canEnqueue !== true)) {
        throw new Error("GitHub merge queue settings changed or could not be verified. Refresh the pull request.");
      }
      return readConfirmedNodeId(signal);
    };
    let message = "GitHub accepted the pull request action.";
    const readBackAfterLostResponse = (cause: unknown) => {
      if (
        cause instanceof GitHubGraphQLMutationError ||
        // A rate limit refused the request before it ran (a GraphQL one arrives as HTTP 200).
        (cause instanceof GitHubHttpError &&
          (cause.cooldown || (cause.status >= 400 && cause.status < 500 && cause.status !== 408)))
      ) {
        throw cause;
      }
      return null;
    };
    let confirmed = false;
    let githubReviewReceipt: ReviewPrActionOutcome["githubReviewReceipt"];
    if (action === "approve") {
      const nodeId = await readConfirmedNodeId();
      assertCurrent();
      const result = await this.submitPullRequestReview({
        prKey,
        event: "APPROVE",
        commitId: expectedSnapshot.source.sha,
        expectedBaseSha: expectedSnapshot.target.sha,
        expectedIdentity: {
          nodeId,
          restId: confirmationSnapshot.githubRestId,
          revision: { source: confirmationSnapshot.source, target: confirmationSnapshot.target },
        },
        assertActionCurrent: () => {
          assertCurrent();
        },
      });
      const review = result as {
        state?: string;
        user?: { id?: number; login?: string };
        commit_id?: string;
        pull_request_url?: string;
      } | null;
      const prApiUrl = `${String(connection.apiBaseUrl || "https://api.github.com").replace(/\/+$/, "")}/repos/${owner}/${repo}/pulls/${number}`;
      const samePullRequest =
        typeof review?.pull_request_url === "string" &&
        review.pull_request_url.toLowerCase() === prApiUrl.toLowerCase();
      const sameCommit = typeof review?.commit_id === "string" && review.commit_id === expectedSnapshot.source.sha;
      const reviewerLogin = review?.user?.login;
      const currentUserLogin = typeof connection.currentUserLogin === "string" ? connection.currentUserLogin : "";
      confirmed =
        String(review?.state || "").toUpperCase() === "APPROVED" &&
        samePullRequest &&
        sameCommit &&
        (reviewerLogin === undefined ||
          !currentUserLogin ||
          (typeof reviewerLogin === "string" && reviewerLogin.toLowerCase() === currentUserLogin.toLowerCase()));
      const accountId = review?.user?.id;
      if (
        confirmed &&
        sameCommit &&
        /^[a-f0-9]{40}$/i.test(snapshot.source.sha) &&
        samePullRequest &&
        typeof accountId === "number" &&
        Number.isSafeInteger(accountId) &&
        accountId > 0
      ) {
        githubReviewReceipt = { accountId: String(accountId), commitSha: snapshot.source.sha };
      }
    } else if (action === "merge") {
      const deadline = AbortSignal.timeout(15_000);
      await readConfirmedMergeTarget(false, deadline);
      const result = await write(() =>
        api.mergePullRequest(
          connection,
          token,
          owner,
          repo,
          number,
          expectedSnapshot.source.sha,
          mergeMethod,
          deadline,
        ),
      ).catch(readBackAfterLostResponse);
      if (result?.merged === false) throw new Error(String(result.message || "GitHub did not merge the pull request."));
      message = "GitHub reports the pull request is merged.";
    } else if (action === "request_review" || action === "rerequest_review") {
      const { reviewerLogin, reviewerId } = options;
      if (!reviewerLogin || !reviewerId) throw new Error("A verified GitHub reviewer is required.");
      const repeat = action === "rerequest_review";
      confirmed = await this.withReviewerRequest(
        connection,
        snapshot.target.repository,
        Number(number),
        { login: reviewerLogin, id: reviewerId },
        { nodeId: snapshot.githubNodeId, restId: snapshot.githubRestId },
        () =>
          this.requestAuditContext.run({ connectionId, userInitiated: true }, async () => {
            const deadline = AbortSignal.timeout(15_000);
            const reviewer = await this.validatePullRequestReviewer(snapshot, reviewerLogin, repeat, deadline);
            if (reviewer.id !== reviewerId) throw new Error("The confirmed GitHub reviewer account changed.");
            message = `GitHub requested a review from @${reviewer.login}.`;
            const { nodeId, restId, sourceId, targetId } = await readConfirmedPullRequest(
              AbortSignal.any([deadline, AbortSignal.timeout(6000)]),
            );
            const response = await write(() =>
              api.requestPullRequestReviewer(connection, token, owner, repo, number, reviewer.login, repeat, deadline),
            ).catch(readBackAfterLostResponse);
            const isTeam = reviewer.login.includes("/");
            if (response) {
              const reportedRepository = response.base?.repo?.full_name;
              const sourceRepositoryId = response.head?.repo?.id;
              const targetRepositoryId = response.base?.repo?.id;
              if (
                (response.number != null && response.number !== Number(number)) ||
                (response.node_id != null && response.node_id !== nodeId) ||
                (restId !== undefined && response.id != null && response.id !== restId) ||
                (sourceId !== undefined && sourceRepositoryId != null && sourceRepositoryId !== sourceId) ||
                (targetId !== undefined && targetRepositoryId != null && targetRepositoryId !== targetId) ||
                (reportedRepository != null &&
                  (typeof reportedRepository !== "string" ||
                    reportedRepository.toLowerCase() !== snapshot.target.repository.toLowerCase()))
              ) {
                return false;
              }
              if (
                matchesGitHubPullRequest(response, snapshot.target.repository, Number(number)) &&
                response.state === "open" &&
                !hasGitHubMergeEvidence(response) &&
                matchesGitHubActionRevision(response, snapshot) &&
                response.node_id === nodeId &&
                (restId === undefined || response.id === restId) &&
                (sourceId === undefined || sourceRepositoryId === sourceId) &&
                (targetId === undefined || targetRepositoryId === targetId) &&
                this.workspaceReviewerPending(
                  isTeam ? response.requested_teams : response.requested_reviewers,
                  reviewer,
                )
              ) {
                return true;
              }
            }
            if (!currentConnection()) return false;
            try {
              let complete = true;
              const signal = AbortSignal.timeout(6000);
              const pending = await observeAuthentication(() =>
                api.listRequestedReviewers(
                  connection,
                  token,
                  owner,
                  repo,
                  number,
                  () => {
                    complete = false;
                  },
                  signal,
                ),
              );
              signal.throwIfAborted();
              if (!complete || !this.workspaceReviewerPending(isTeam ? pending?.teams : pending?.users, reviewer)) {
                return false;
              }
              if (!currentConnection()) return false;
              const after = await readConfirmedPullRequest(signal);
              return (
                after.nodeId === nodeId &&
                (restId === undefined || after.restId === restId) &&
                (sourceId === undefined || after.sourceId === sourceId) &&
                (targetId === undefined || after.targetId === targetId) &&
                Boolean(currentConnection())
              );
            } catch (cause) {
              if (cause instanceof GitHubHttpError && cause.status === 401) throw cause;
              return false;
            }
          }),
      );
    } else if (action === "enqueue_merge") {
      confirmed = await this.requestAuditContext.run({ connectionId, userInitiated: true }, async () => {
        const deadline = AbortSignal.timeout(15_000);
        const nodeId = await readConfirmedMergeTarget(true, deadline);
        const target = {
          nodeId,
          headSha: snapshot.source.sha,
          baseSha: snapshot.target.sha,
          baseBranch: snapshot.target.branch,
        };
        const enqueued = await write(() => api.enqueuePullRequest(connection, token, target, deadline)).catch(
          readBackAfterLostResponse,
        );
        if (!currentConnection()) return false;
        if (enqueued === true) return true;
        const signal = AbortSignal.timeout(6000);
        try {
          const observation = await observeAuthentication(() =>
            api.getPullRequestMergeQueueState(connection, token, target, signal),
          );
          signal.throwIfAborted();
          if (!currentConnection() || observation?.enabled !== true || observation.enqueued !== true) return false;
          return (await readConfirmedNodeId(signal)) === nodeId && Boolean(currentConnection());
        } catch (cause) {
          if (cause instanceof GitHubHttpError && cause.status === 401) throw cause;
          return false;
        }
      });
      message = "GitHub added the pull request to the merge queue.";
    } else if (action === "close" || action === "reopen") {
      const deadline = AbortSignal.timeout(15_000);
      const nodeId = await readConfirmedNodeId(AbortSignal.any([deadline, AbortSignal.timeout(6000)]));
      const result = await write(() =>
        api.updatePullRequestState(
          connection,
          token,
          owner,
          repo,
          number,
          action === "close" ? "closed" : "open",
          deadline,
        ),
      ).catch(readBackAfterLostResponse);
      confirmed =
        matchesGitHubPullRequest(result, snapshot.target.repository, Number(number)) &&
        result.node_id === nodeId &&
        (confirmationSnapshot.githubRestId === undefined || result.id === confirmationSnapshot.githubRestId) &&
        !hasGitHubMergeEvidence(result) &&
        matchesGitHubActionRevision(result, confirmationSnapshot) &&
        result.state === (action === "close" ? "closed" : "open");
    } else if (
      action === "set_draft" ||
      action === "set_ready" ||
      action === "enable_auto_merge" ||
      action === "disable_auto_merge"
    ) {
      const deadline = AbortSignal.timeout(15_000);
      const nodeId =
        action === "enable_auto_merge"
          ? await readConfirmedMergeTarget(false, deadline)
          : await readConfirmedNodeId(AbortSignal.any([deadline, AbortSignal.timeout(6000)]));
      if (action === "set_draft" || action === "set_ready") {
        await write(() => api.setPullRequestDraft(connection, token, nodeId, action === "set_draft", deadline)).catch(
          readBackAfterLostResponse,
        );
      } else {
        await write(() =>
          api.setPullRequestAutoMerge(
            connection,
            token,
            nodeId,
            action === "enable_auto_merge",
            mergeMethod,
            expectedSnapshot.source.sha,
            deadline,
          ),
        ).catch(readBackAfterLostResponse);
      }
    }
    let refreshed: ReviewPrActionSnapshot | undefined;
    let refreshWarning = "";
    try {
      assertCurrent();
      const observation = await this.readPullRequestActionSnapshot(
        prKey,
        inspectedNodeId,
        confirmationSnapshot.githubRestId,
      );
      assertCurrent();
      if (
        (confirmationSnapshot.source.repositoryId !== undefined &&
          observation.source.repositoryId !== confirmationSnapshot.source.repositoryId) ||
        (confirmationSnapshot.target.repositoryId !== undefined &&
          observation.target.repositoryId !== confirmationSnapshot.target.repositoryId)
      ) {
        throw new Error("The GitHub repository identity changed. Refresh the pull request.");
      }
      refreshed = observation;
    } catch (error) {
      refreshWarning = "The follow-up refresh failed.";
      this.log.warn("GitHub PR action follow-up refresh failed", {
        prKey,
        action,
        err: (error as Error).message || String(error),
      });
    }
    if (
      !confirmed &&
      refreshed &&
      refreshed.source.repositoryId === confirmationSnapshot.source.repositoryId &&
      refreshed.target.repositoryId === confirmationSnapshot.target.repositoryId &&
      refreshed.source.repository?.toLowerCase() === snapshot.source.repository.toLowerCase() &&
      refreshed.source.branch === snapshot.source.branch &&
      refreshed.source.sha === snapshot.source.sha &&
      refreshed.target.repository?.toLowerCase() === snapshot.target.repository.toLowerCase() &&
      refreshed.target.branch === snapshot.target.branch &&
      (action === "merge" || refreshed.target.sha === snapshot.target.sha)
    ) {
      confirmed =
        (action === "set_draft" && refreshed.state === "open" && refreshed.isDraft) ||
        (action === "set_ready" && refreshed.state === "open" && !refreshed.isDraft) ||
        (action === "enable_auto_merge" &&
          refreshed.state === "open" &&
          refreshed.autoMerge === true &&
          refreshed.autoMergeMethod === mergeMethod) ||
        (action === "disable_auto_merge" && refreshed.state === "open" && refreshed.autoMerge === false) ||
        (action === "close" && refreshed.state === "closed") ||
        (action === "reopen" && refreshed.state === "open") ||
        (action === "merge" && refreshed.state === "merged");
    }
    if (!confirmed) {
      message =
        action === "request_review" || action === "rerequest_review"
          ? "GitHub did not confirm the reviewer request. Check the pull request before retrying."
          : action === "enqueue_merge"
            ? "GitHub did not confirm queue membership. Check the pull request on GitHub."
            : "GitHub did not confirm the resulting state. Check the pull request before retrying.";
    }
    return {
      provider: "github",
      prKey,
      action,
      // A 4xx rejection already threw above, so anything unconfirmed here may still
      // have taken effect on GitHub — report it as accepted, never as a rejection.
      status: !confirmed ? "accepted" : action === "enqueue_merge" ? "queued" : "completed",
      message: refreshWarning ? `${message} ${refreshWarning}` : message,
      ...(refreshWarning ? { warning: refreshWarning } : {}),
      ...(refreshed ? { snapshot: refreshed } : {}),
      ...(githubReviewReceipt && currentConnection() && { githubReviewReceipt }),
    };
  }

  // ---------------------------------------------------------------------------
  // Workspace git operations
  // ---------------------------------------------------------------------------

  async listRemoteBranches(
    connectionId: string,
    owner: string,
    repo: string,
    verifiedSession?: { connection: SyncConnection; token: string },
  ): Promise<string[]> {
    const { connection, token } = verifiedSession ?? this.resolveConnectionAndToken(connectionId);
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const connectionRevision = this.getConnectionScopeRevision(connectionId);
    const observeAuthentication = this.observeAuthentication(connection, token);
    const branches = await this.requestAuditContext.run({ connectionId, userInitiated: true }, () =>
      observeAuthentication(() => api.listBranches(connection, token, owner, repo)),
    );
    if (this.getConnectionScopeRevision(connectionId) !== connectionRevision) {
      throw new Error("The GitHub connection changed while loading branches.");
    }
    return branches.map((b) => b.name);
  }

  async getPullRequestTemplate(
    connection: SyncConnection,
    token: string,
    owner: string,
    repo: string,
    templatePath?: string,
  ) {
    const api = this.api as ReturnType<typeof createGitHubApi>;
    return this.readPullRequestTemplateData(connection, token, () =>
      api.getPullRequestTemplate(connection, token, owner, repo, templatePath),
    );
  }

  async listPullRequestTemplates(connection: SyncConnection, token: string, owner: string, repo: string) {
    const api = this.api as ReturnType<typeof createGitHubApi>;
    return this.readPullRequestTemplateData(connection, token, () =>
      api.listPullRequestTemplates(connection, token, owner, repo),
    );
  }

  private async readPullRequestTemplateData<T>(connection: SyncConnection, token: string, read: () => Promise<T>) {
    const connectionRevision = this.getConnectionScopeRevision(connection.id);
    const observeAuthentication = this.observeAuthentication(connection, token);
    const result = await this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
      observeAuthentication(read),
    );
    if (this.getConnectionScopeRevision(connection.id) !== connectionRevision) {
      throw new Error("The GitHub connection changed while loading pull request templates.");
    }
    return result;
  }

  async inspectPullRequestLabels(
    connection: SyncConnection,
    token: string,
    owner: string,
    repo: string,
    number: number,
  ) {
    const target = await this.inspectPullRequestEntries(connection, token, owner, repo, number, "labels");
    const { entries, ...identity } = target;
    return { ...identity, labels: entries };
  }

  inspectPullRequestAssignees(connection: SyncConnection, token: string, owner: string, repo: string, number: number) {
    return this.inspectPullRequestEntries(connection, token, owner, repo, number, "assignees");
  }

  private async inspectPullRequestEntries(
    connection: SyncConnection,
    token: string,
    owner: string,
    repo: string,
    number: number,
    field: "labels" | "assignees",
    signal = AbortSignal.timeout(6000),
  ) {
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const connectionRevision = this.getConnectionScopeRevision(connection.id);
    const observeAuthentication = this.observeAuthentication(connection, token);
    const activeAudit = this.requestAuditContext.getStore();
    const auditContext =
      activeAudit?.connectionId === connection.id ? activeAudit : { connectionId: connection.id, userInitiated: true };
    const pr = await this.requestAuditContext.run(auditContext, () =>
      observeAuthentication(() => api.getPullRequest(connection, token, owner, repo, number, signal)),
    );
    signal.throwIfAborted();
    if (this.getConnectionScopeRevision(connection.id) !== connectionRevision) {
      throw new Error("The GitHub connection changed while verifying pull request metadata.");
    }
    if (
      !matchesGitHubPullRequest(pr, `${owner}/${repo}`, number) ||
      pr.state !== "open" ||
      hasGitHubMergeEvidence(pr) ||
      typeof pr.id !== "number" ||
      !Number.isSafeInteger(pr.id) ||
      pr.id <= 0 ||
      !Array.isArray(pr[field])
    )
      throw new Error(`GitHub did not verify the open pull request and its ${field}.`);
    const nodeId = typeof pr.node_id === "string" && pr.node_id ? pr.node_id : undefined;
    const key = field === "labels" ? "name" : "login";
    const entries = pr[field].map((entry: unknown) => {
      const value = (entry as Record<string, unknown> | null)?.[key];
      if (typeof value !== "string" || !value.trim()) {
        throw new Error(`GitHub did not verify the open pull request and its ${field}.`);
      }
      return value;
    });
    return {
      id: pr.id,
      nodeId,
      repositoryId: gitHubBaseRepositoryId(pr) || undefined,
      entries,
    };
  }

  addPullRequestLabels(
    connection: SyncConnection,
    token: string,
    owner: string,
    repo: string,
    number: number,
    target: { id: number; nodeId?: string; repositoryId?: string; labels: string[] },
    labels: string[],
    assertCurrent: () => void,
  ) {
    return this.addPullRequestEntries(connection, token, owner, repo, number, "labels", target, labels, assertCurrent);
  }

  addPullRequestAssignees(
    connection: SyncConnection,
    token: string,
    owner: string,
    repo: string,
    number: number,
    target: { id: number; nodeId?: string; repositoryId?: string; entries: string[] },
    assignees: string[],
    assertCurrent: () => void,
  ) {
    return this.addPullRequestEntries(
      connection,
      token,
      owner,
      repo,
      number,
      "assignees",
      target,
      assignees,
      assertCurrent,
    );
  }

  private readonly pendingPullRequestEntryWrites = new Set<string>();

  private async addPullRequestEntries(
    connection: SyncConnection,
    token: string,
    owner: string,
    repo: string,
    number: number,
    field: "labels" | "assignees",
    target: { id: number; nodeId?: string; repositoryId?: string },
    entries: string[],
    assertCurrent: () => void,
  ): Promise<void> {
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const lower = (names: string[]) => new Set(names.map((name) => name.toLowerCase()));
    const matchesTarget = (observed: typeof target, expected: typeof target) =>
      observed.id === expected.id &&
      (expected.nodeId === undefined || observed.nodeId === expected.nodeId) &&
      (expected.repositoryId === undefined || observed.repositoryId === expected.repositoryId);
    const keys = gitHubPullRequestLockKeys(
      [gitHubWorkItemOrigin(connection.hostUrl || "https://github.com"), field],
      `${owner}/${repo}`,
      number,
      { nodeId: target.nodeId, restId: target.id },
    );
    if (keys.some((key) => this.pendingPullRequestEntryWrites.has(key))) {
      throw new Error(`The pull request's ${field} are already being updated.`);
    }
    for (const key of keys) this.pendingPullRequestEntryWrites.add(key);
    try {
      assertCurrent();
      const auditContext = { connectionId: connection.id, userInitiated: true, operationId: randomUUID() };
      const deadline = AbortSignal.timeout(15_000);
      const readTarget = (signal?: AbortSignal) =>
        this.requestAuditContext.run(auditContext, () =>
          this.inspectPullRequestEntries(connection, token, owner, repo, number, field, signal),
        );
      const current = await readTarget(AbortSignal.any([deadline, AbortSignal.timeout(6000)]));
      assertCurrent();
      if (!matchesTarget(current, target)) throw new Error(`The pull request changed. Verify its ${field} again.`);
      const present = lower(current.entries);
      const missing = entries.filter((entry) => !present.has(entry.toLowerCase()));
      if (!missing.length) return;
      let cause: unknown;
      try {
        await this.requestAuditContext.run(auditContext, () =>
          api.addPullRequestEntries(connection, token, owner, repo, number, field, missing, deadline),
        );
      } catch (error) {
        if (error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408)
          throw error;
        cause = error;
      }
      assertCurrent();
      const observed = await readTarget().catch((error: unknown) => {
        if (error instanceof GitHubHttpError && error.status === 401) throw error;
        return null;
      });
      assertCurrent();
      if (observed && matchesTarget(observed, current)) {
        const applied = lower(observed.entries);
        if (entries.every((entry) => applied.has(entry.toLowerCase()))) return;
      }
      throw new Error(`GitHub did not confirm the change to ${field}. Check the pull request before retrying.`, {
        cause,
      });
    } finally {
      for (const key of keys) this.pendingPullRequestEntryWrites.delete(key);
    }
  }

  private readonly pendingReviewerRequests = new Set<string>();

  private async withReviewerRequest<T>(
    connection: SyncConnection,
    repository: string,
    number: number,
    reviewer: { login: string; id: number },
    identity: { nodeId?: string; restId?: number },
    request: () => Promise<T>,
  ): Promise<T> {
    const scope = [
      gitHubWorkItemOrigin(connection.hostUrl || "https://github.com"),
      reviewer.login.includes("/"),
      reviewer.id,
    ];
    const keys = gitHubPullRequestLockKeys(scope, repository, number, identity);
    if (keys.some((key) => this.pendingReviewerRequests.has(key)))
      throw new Error("A request for this reviewer is already in progress.");
    for (const key of keys) this.pendingReviewerRequests.add(key);
    try {
      return await request();
    } finally {
      for (const key of keys) this.pendingReviewerRequests.delete(key);
    }
  }

  private validRequestedReviewers(
    requested: unknown,
    isTeam: boolean,
  ): requested is Array<{ id: number; login?: string; slug?: string }> {
    const key = isTeam ? "slug" : "login";
    return (
      Array.isArray(requested) &&
      requested.every((entry: unknown) => {
        const row = entry as Record<string, unknown> | null;
        const name = row?.[key];
        const id = row?.id;
        return (
          typeof name === "string" &&
          name.trim().length > 0 &&
          typeof id === "number" &&
          Number.isSafeInteger(id) &&
          id > 0
        );
      })
    );
  }

  private workspaceReviewerPending(requested: unknown, reviewer: { login: string; id: number }): boolean | null {
    const teamSlug = reviewer.login.split("/")[1];
    if (!this.validRequestedReviewers(requested, Boolean(teamSlug))) return null;
    const expectedName = (teamSlug || reviewer.login).toLowerCase();
    const matches = requested.filter((entry) => {
      const name = teamSlug ? entry.slug : entry.login;
      return entry.id === reviewer.id || name?.toLowerCase() === expectedName;
    });
    if (!matches.length) return false;
    const [match] = matches;
    const name = teamSlug ? match?.slug : match?.login;
    return matches.length === 1 && match?.id === reviewer.id && name?.toLowerCase() === expectedName ? true : null;
  }

  async inspectWorkspaceReviewRequest(
    connection: SyncConnection,
    token: string,
    owner: string,
    repo: string,
    number: number,
    login: string,
  ) {
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const signal = AbortSignal.timeout(6000);
    const connectionRevision = this.getConnectionScopeRevision(connection.id);
    const observeAuthentication = this.observeAuthentication(connection, token);
    const [organization, teamSlug] = login.split("/");
    if (teamSlug && organization.toLowerCase() !== owner.toLowerCase())
      throw new Error("Choose a team from the GitHub organization that owns this repository.");
    const [pr, reviewer] = await this.requestAuditContext.run(
      { connectionId: connection.id, userInitiated: true },
      () =>
        observeAuthentication(() =>
          Promise.all([
            api.getPullRequest(connection, token, owner, repo, number, signal),
            teamSlug
              ? api.getPullRequestTeamReviewerPermission(connection, token, owner, repo, teamSlug, signal)
              : api.getPullRequestReviewerPermission(connection, token, owner, repo, login, signal),
          ]),
        ),
    );
    signal.throwIfAborted();
    if (this.getConnectionScopeRevision(connection.id) !== connectionRevision) {
      throw new Error("The GitHub connection changed while verifying the reviewer.");
    }
    if (
      !matchesGitHubPullRequest(pr, `${owner}/${repo}`, number) ||
      pr.state !== "open" ||
      hasGitHubMergeEvidence(pr) ||
      typeof pr.id !== "number" ||
      !Number.isSafeInteger(pr.id) ||
      pr.id <= 0
    )
      throw new Error("GitHub did not verify the open pull request.");
    const author = pr.user as { login?: unknown; id?: number } | null;
    if (
      !teamSlug &&
      (typeof author?.login !== "string" ||
        author.login.toLowerCase() === login.toLowerCase() ||
        (reviewer && author.id === reviewer.id))
    )
      throw new Error("Choose a reviewer other than the pull request author.");
    if (!reviewer) throw new Error("GitHub did not verify write permission for that reviewer.");
    const nodeId = typeof pr.node_id === "string" && pr.node_id ? pr.node_id : undefined;
    return { id: pr.id, nodeId, reviewer, revision: this.workspaceReviewRevision(pr) };
  }

  private workspaceReviewRevision(pr: Record<string, unknown>): Array<[string, string, string, number?]> {
    return [pr.head, pr.base].map((entry) => {
      const ref = entry as { sha?: unknown; ref?: unknown; repo?: { full_name?: unknown; id?: unknown } } | undefined;
      if (
        typeof ref?.sha !== "string" ||
        !/^[a-f\d]{40}$/i.test(ref.sha) ||
        typeof ref.ref !== "string" ||
        typeof ref.repo?.full_name !== "string"
      )
        throw new Error("GitHub did not verify the pull request revision.");
      const repositoryId = ref.repo.id;
      return typeof repositoryId === "number" && Number.isSafeInteger(repositoryId) && repositoryId > 0
        ? [ref.sha, ref.ref, ref.repo.full_name, repositoryId]
        : [ref.sha, ref.ref, ref.repo.full_name];
    });
  }

  private matchesWorkspaceReviewRevision(
    pr: Record<string, unknown>,
    revision: Array<[string, string, string, number?]>,
  ): boolean {
    if (revision.length !== 2) return false;
    return [pr.head, pr.base].every((entry, index) => {
      const expected = revision[index];
      const ref = entry as { sha?: unknown; ref?: unknown; repo?: { full_name?: unknown; id?: unknown } } | undefined;
      return (
        expected !== undefined &&
        ref?.sha === expected[0] &&
        ref.ref === expected[1] &&
        typeof ref.repo?.full_name === "string" &&
        ref.repo.full_name.toLowerCase() === expected[2].toLowerCase() &&
        (expected[3] === undefined || ref.repo.id === expected[3])
      );
    });
  }

  async requestWorkspacePullRequestReview(
    connection: SyncConnection,
    token: string,
    owner: string,
    repo: string,
    number: number,
    target: {
      id: number;
      nodeId?: string;
      reviewer: { login: string; id: number };
      revision: Array<[string, string, string, number?]>;
    },
    assertCurrent: () => void,
  ): Promise<void> {
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const repository = `${owner}/${repo}`;
    const { reviewer } = target;
    const isTeam = reviewer.login.includes("/");
    const observe = async (signal = AbortSignal.timeout(6000)) => {
      let complete = true;
      const pending = await api.listRequestedReviewers(
        connection,
        token,
        owner,
        repo,
        number,
        () => {
          complete = false;
        },
        signal,
      );
      signal.throwIfAborted();
      const requested = isTeam ? pending?.teams : pending?.users;
      const pendingReviewer = this.workspaceReviewerPending(requested, reviewer);
      if (!complete || pendingReviewer === null)
        throw new Error("GitHub did not return the complete reviewer requests.");
      return pendingReviewer;
    };
    const verifyTarget = async (expected = target, signal = AbortSignal.timeout(6000)) => {
      const pr = await api.getPullRequest(connection, token, owner, repo, number, signal);
      signal.throwIfAborted();
      if (
        !matchesGitHubPullRequest(pr, repository, number) ||
        pr.state !== "open" ||
        hasGitHubMergeEvidence(pr) ||
        pr.id !== expected.id ||
        (expected.nodeId !== undefined && pr.node_id !== expected.nodeId) ||
        !this.matchesWorkspaceReviewRevision(pr, expected.revision)
      ) {
        throw new Error("The pull request changed. Verify the review request again.");
      }
      const author = pr.user as { login?: unknown; id?: unknown } | undefined;
      if (!isTeam && (author?.id === reviewer.id || isGitHubPullRequestAuthor(author, reviewer.login))) {
        throw new Error("Choose a reviewer other than the pull request author.");
      }
      assertCurrent();
      return {
        ...expected,
        nodeId: typeof pr.node_id === "string" && pr.node_id ? pr.node_id : undefined,
        revision: this.workspaceReviewRevision(pr),
      };
    };
    const auditContext = { connectionId: connection.id, userInitiated: true, operationId: randomUUID() };
    await this.withReviewerRequest(
      connection,
      repository,
      number,
      reviewer,
      { nodeId: target.nodeId, restId: target.id },
      () =>
        this.requestAuditContext.run(auditContext, async () => {
          const deadline = AbortSignal.timeout(15_000);
          const alreadyPending = await observe(AbortSignal.any([deadline, AbortSignal.timeout(6000)]));
          assertCurrent();
          const pinned = await verifyTarget(target, AbortSignal.any([deadline, AbortSignal.timeout(6000)]));
          if (alreadyPending) return;
          let cause: unknown;
          let response: Record<string, unknown> | null;
          const submissionDeadline = AbortSignal.any([deadline, AbortSignal.timeout(12_000)]);
          try {
            response = await api.requestPullRequestReviewer(
              connection,
              token,
              owner,
              repo,
              number,
              reviewer.login,
              false,
              submissionDeadline,
            );
            submissionDeadline.throwIfAborted();
          } catch (error) {
            if (error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408)
              throw error;
            response = null;
            cause = error;
          }
          assertCurrent();
          if (
            matchesGitHubPullRequest(response, repository, number) &&
            response.id === pinned.id &&
            (pinned.nodeId === undefined || response.node_id === pinned.nodeId) &&
            response.state === "open" &&
            !hasGitHubMergeEvidence(response) &&
            this.matchesWorkspaceReviewRevision(response, pinned.revision) &&
            this.workspaceReviewerPending(isTeam ? response.requested_teams : response.requested_reviewers, reviewer)
          ) {
            return;
          }
          if (
            await observe().catch((error: unknown) => {
              if (error instanceof GitHubHttpError && error.status === 401) throw error;
              return false;
            })
          ) {
            assertCurrent();
            await verifyTarget(pinned);
            return;
          }
          assertCurrent();
          throw new Error("GitHub did not confirm the review request. Check the pull request before retrying.", {
            cause,
          });
        }),
    );
  }

  async verifyPullRequestRepository(
    connection: SyncConnection,
    token: string,
    owner: string,
    repo: string,
  ): Promise<string> {
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const isCurrent = this.currentConnectionFor(connection, token);
    const observeAuthentication = this.observeAuthentication(connection, token);
    const result = await this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
      observeAuthentication(() => api.getRepositoryForFork(connection, token, owner, repo)),
    );
    const id = exactGitHubRestId(result?.id);
    if (!isCurrent() || !id || result?.full_name?.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
      throw new Error("GitHub did not verify the selected repository.");
    }
    return id;
  }

  async verifyPullRequestFork(
    connection: SyncConnection,
    token: string,
    source: { owner: string; repo: string },
    target: { owner: string; repo: string },
  ): Promise<{ id: string; canPush: boolean | null; targetRepositoryId: string }> {
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const connectionRevision = this.getConnectionScopeRevision(connection.id);
    const observeAuthentication = this.observeAuthentication(connection, token);
    const readRepository = async ({ owner, repo }: { owner: string; repo: string }) => {
      const result = await observeAuthentication(() => api.getRepositoryForFork(connection, token, owner, repo));
      if (
        typeof result?.full_name !== "string" ||
        result.full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase() ||
        typeof result.id !== "number" ||
        !Number.isSafeInteger(result.id) ||
        result.id <= 0 ||
        typeof result.fork !== "boolean"
      )
        throw new Error("GitHub did not verify the selected repository.");
      const networkId = result.fork ? result.source?.id : result.id;
      if (
        typeof networkId !== "number" ||
        !Number.isSafeInteger(networkId) ||
        networkId <= 0 ||
        (result.fork && networkId === result.id)
      )
        throw new Error("GitHub did not verify the selected repository's fork network.");
      return {
        id: result.id,
        networkId,
        canPush: typeof result.permissions?.push === "boolean" ? result.permissions.push : null,
      };
    };
    const [head, base] = await this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
      Promise.all([readRepository(source), readRepository(target)]),
    );
    if (this.getConnectionScopeRevision(connection.id) !== connectionRevision) {
      throw new Error("The GitHub connection changed while verifying the selected repositories.");
    }
    if (head.id === base.id || head.networkId !== base.networkId)
      throw new Error("The selected repositories are not in the same GitHub fork network.");
    return { id: String(head.id), canPush: head.canPush, targetRepositoryId: String(base.id) };
  }

  private parseWorkspacePullRequestReceipt(
    result: Record<string, unknown> | null | undefined,
    connection: SyncConnection,
    { owner, repo, sourceBranch, sourceRepository, targetBranch, targetRepositoryId }: WorkspacePullRequestTarget,
  ) {
    const repository = `${owner}/${repo}`;
    const expectedSourceRepositoryId = sourceRepository ? sourceRepository.id : targetRepositoryId;
    const headRepository = sourceRepository ? `${sourceRepository.owner}/${sourceRepository.repo}` : repository;
    const origin = gitHubWorkItemOrigin(connection.hostUrl || "https://github.com");
    const number = result?.number;
    const url = typeof result?.html_url === "string" ? URL.parse(result.html_url) : null;
    const head = result?.head as { ref?: unknown; repo?: { full_name?: unknown; id?: unknown } } | undefined;
    const base = result?.base as { ref?: unknown } | undefined;
    if (
      typeof number !== "number" ||
      !Number.isSafeInteger(number) ||
      number < 1 ||
      typeof result?.title !== "string" ||
      !origin ||
      !url ||
      gitHubWorkItemOrigin(url.href) !== origin ||
      url.pathname.toLowerCase() !== `/${repository}/pull/${number}`.toLowerCase() ||
      !matchesGitHubPullRequest(result, repository, number) ||
      !matchesGitHubPullRequestLinks(url, result, connection, repository, number) ||
      result.state !== "open" ||
      hasGitHubMergeEvidence(result) ||
      (targetRepositoryId !== undefined && gitHubBaseRepositoryId(result) !== targetRepositoryId) ||
      head?.ref !== sourceBranch ||
      base?.ref !== targetBranch ||
      typeof head.repo?.full_name !== "string" ||
      head.repo.full_name.toLowerCase() !== headRepository.toLowerCase() ||
      (expectedSourceRepositoryId !== undefined && exactGitHubRestId(head.repo.id) !== expectedSourceRepositoryId)
    ) {
      return null;
    }
    const nodeId = result.node_id;
    const restId = result.id;
    const repositoryId = gitHubBaseRepositoryId(result);
    const sourceRepositoryId = head.repo.id;
    return {
      pullRequestNumber: number,
      url: url.href,
      title: result.title,
      ...(typeof restId === "number" && Number.isSafeInteger(restId) && restId > 0 && { restId }),
      ...(repositoryId && { repositoryId }),
      ...(typeof sourceRepositoryId === "number" &&
        Number.isSafeInteger(sourceRepositoryId) &&
        sourceRepositoryId > 0 && { sourceRepositoryId }),
      ...(typeof nodeId === "string" && nodeId.length > 0 && nodeId.length <= 500 && { nodeId }),
    };
  }

  async findOpenPullRequestForWorkspace({
    connectionId,
    owner,
    repo,
    sourceBranch,
    sourceRepository,
    targetBranch,
    targetRepositoryId,
    isDraft,
    verifiedSession,
  }: WorkspacePullRequestTarget & {
    connectionId: string;
    isDraft?: boolean;
    verifiedSession?: { connection: SyncConnection; token: string };
  }) {
    const { connection, token } = verifiedSession ?? this.resolveConnectionAndToken(connectionId);
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const currentConnection = this.currentConnectionFor(connection, token);
    const observeAuthentication = this.observeAuthentication(connection, token);
    const target = { owner, repo, sourceBranch, sourceRepository, targetBranch, targetRepositoryId };
    const readMatchingPullRequest = async () => {
      if (!currentConnection()) return null;
      const signal = AbortSignal.timeout(6000);
      const observed = await observeAuthentication(() =>
        api.listOpenPullRequestsForBranches(
          connection,
          token,
          owner,
          repo,
          sourceBranch,
          targetBranch,
          sourceRepository?.owner ?? owner,
          signal,
        ),
      );
      signal.throwIfAborted();
      if (!currentConnection() || !Array.isArray(observed) || observed.length !== 1) return null;
      const [candidate] = observed;
      if (isDraft !== undefined && candidate?.draft !== isDraft) return null;
      const pinned = this.parseWorkspacePullRequestReceipt(candidate, connection, target);
      if (!pinned || (!pinned.nodeId && pinned.restId === undefined)) return null;

      const live = await observeAuthentication(() =>
        api.getPullRequest(connection, token, owner, repo, pinned.pullRequestNumber, signal),
      );
      signal.throwIfAborted();
      if (!currentConnection() || (isDraft !== undefined && live?.draft !== isDraft)) return null;
      const verified = this.parseWorkspacePullRequestReceipt(live, connection, target);
      return verified &&
        verified.pullRequestNumber === pinned.pullRequestNumber &&
        matchesPinnedPullRequest(verified.nodeId, verified.restId, pinned) &&
        (pinned.repositoryId === undefined || verified.repositoryId === pinned.repositoryId) &&
        (pinned.sourceRepositoryId === undefined || verified.sourceRepositoryId === pinned.sourceRepositoryId)
        ? verified
        : null;
    };
    const activeAudit = this.requestAuditContext.getStore();
    return this.requestAuditContext.run(
      activeAudit?.connectionId === connectionId ? activeAudit : { connectionId, userInitiated: true },
      readMatchingPullRequest,
    );
  }

  async createPullRequestForWorkspace({
    connectionId,
    owner,
    repo,
    sourceBranch,
    sourceRepository,
    targetBranch,
    targetRepositoryId,
    title,
    description,
    isDraft = false,
    workspaceProfileId = "",
    verifiedSession,
  }: {
    connectionId: string;
    owner: string;
    repo: string;
    sourceBranch: string;
    sourceRepository?: { owner: string; repo: string; id?: string };
    targetBranch: string;
    targetRepositoryId?: string;
    title: string;
    description: string;
    isDraft?: boolean;
    /** Owner profile of the originating workspace — the connection must live in the same profile. */
    workspaceProfileId?: string;
    verifiedSession?: { connection: SyncConnection; token: string };
  }): Promise<{
    pullRequestNumber: number;
    url: string;
    title: string;
    nodeId?: string;
    restId?: number;
    repositoryId?: string;
    sourceRepositoryId?: number;
  }> {
    const { connection, token } = verifiedSession ?? this.resolveConnectionAndToken(connectionId);
    // See azure-devops-manager.createPullRequestForWorkspace — the PR is
    // owned by the workspace's profile; cross-profile connections refuse.
    const connectionProfileId = (connection as { profileId?: string }).profileId || "default";
    if (workspaceProfileId && connectionProfileId !== workspaceProfileId) {
      throw new Error(
        `Cross-profile refused: connection ${connection.id} belongs to profile ${connectionProfileId}, ` +
          `but this workspace is in profile ${workspaceProfileId}. Create the PR from a workspace in ` +
          `profile ${connectionProfileId}, or add a connection to profile ${workspaceProfileId}.`,
      );
    }
    const auditContext = { connectionId, userInitiated: true, operationId: randomUUID() };
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const currentConnection = this.currentConnectionFor(connection, token);
    const observeAuthentication = this.observeAuthentication(connection, token);
    let response: Awaited<ReturnType<typeof api.createPullRequest>> | undefined;
    try {
      const result = await this.requestAuditContext.run(auditContext, () =>
        observeAuthentication(() =>
          api.createPullRequest(connection, token, owner, repo, {
            title,
            body: description,
            head: sourceRepository ? `${sourceRepository.owner}:${sourceBranch}` : sourceBranch,
            headRepository: sourceRepository?.repo,
            base: targetBranch,
            draft: isDraft,
          }),
        ),
      );
      response = result;
      const receipt = this.parseWorkspacePullRequestReceipt(result, connection, {
        owner,
        repo,
        sourceBranch,
        sourceRepository,
        targetBranch,
        targetRepositoryId,
      });
      if (!currentConnection()) throw new Error("The GitHub connection changed while creating the pull request.");
      if (!receipt || (!receipt.nodeId && receipt.restId === undefined) || result.draft !== isDraft) {
        throw new Error("GitHub returned an unexpected pull request receipt.");
      }
      return receipt;
    } catch (error) {
      if (error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408) {
        throw error;
      }
      if (!currentConnection()) throw new GitHubPullRequestCreationUnconfirmed(null, error);
      const receipt = await this.requestAuditContext
        .run(auditContext, () =>
          this.findOpenPullRequestForWorkspace({
            connectionId,
            owner,
            repo,
            sourceBranch,
            sourceRepository,
            targetBranch,
            targetRepositoryId,
            isDraft,
            verifiedSession: { connection, token },
          }),
        )
        .catch(() => null);
      const matchesResponse =
        receipt &&
        (response?.number == null || response.number === receipt.pullRequestNumber) &&
        (response?.node_id == null || response.node_id === receipt.nodeId) &&
        (response?.id == null || response.id === receipt.restId);
      throw new GitHubPullRequestCreationUnconfirmed(currentConnection() && matchesResponse ? receipt : null, error);
    }
  }

  // ---------------------------------------------------------------------------
  // Quick Fix — new branch workflow
  // ---------------------------------------------------------------------------

  /**
   * `fresh` skips the shared ten-minute repository read; the UI picker passes it so a repository created a moment
   * ago shows up, while the agent's tools reuse the cached read.
   */
  async listQuickFixRepositories(
    connectionId: string,
    { fresh = false }: { fresh?: boolean } = {},
  ): Promise<
    Array<{
      id: unknown;
      name: string;
      fullName: string;
      owner: string;
      remoteUrl: string;
      defaultBranch: string;
    }>
  > {
    this.setAuditContext({ connectionId, userInitiated: true });
    const { connection, token } = this.resolveConnectionAndToken(connectionId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const allRepos = (await this.readUserRepositories(connection, token, fresh)) as any[];
    let repos = allRepos;
    const connRec = connection as Record<string, unknown>;
    if ((connRec.ownerFilters as string[] | undefined)?.length) {
      const owners = new Set((connRec.ownerFilters as string[]).map((o) => o.toLowerCase()));
      repos = repos.filter((r) => owners.has((r.owner?.login || "").toLowerCase()));
    }
    if ((connRec.repositoryFilters as string[] | undefined)?.length) {
      const filters = new Set((connRec.repositoryFilters as string[]).map((f) => f.toLowerCase()));
      repos = repos.filter((r) => filters.has((r.full_name || "").toLowerCase()));
    }
    return repos.map((r) => ({
      id: r.id,
      name: r.name,
      fullName: r.full_name,
      owner: r.owner?.login || "",
      remoteUrl: r.clone_url || r.html_url,
      defaultBranch: r.default_branch || "main",
    }));
  }

  /**
   * One repository of the connection by full name, for the agent's start-development. A single
   * `GET /repos/{owner}/{repo}` replaces paging the whole account listing. The listing only holds repositories the
   * account is affiliated with, so the shortcut is taken only when the account can push to the repository (which
   * implies that), and the connection's owner and repository filters apply as in the listing. Anything else, or a
   * failed read other than a rejected token, falls back to the listing, so the outcome is the same as before.
   */
  async findQuickFixRepository(connectionId: string, fullName: string) {
    const [owner = "", name = ""] = fullName.split("/");
    const { connection, token } = this.resolveConnectionAndToken(connectionId);
    const connRec = connection as Record<string, unknown>;
    const fromList = async (fresh = false) =>
      (await this.listQuickFixRepositories(connectionId, { fresh })).find(
        (item) => item.fullName.toLowerCase() === fullName.toLowerCase(),
      );
    if (!owner || !name) return fromList();
    try {
      const repo = await this.requestAuditContext.run({ connectionId, userInitiated: true }, () =>
        (this.api as ReturnType<typeof createGitHubApi>).getRepository(connection, token, owner, name),
      );
      if (!repo?.permissions?.push || (repo.full_name || "").toLowerCase() !== fullName.toLowerCase())
        return fromList();
      const ownerFilters = (connRec.ownerFilters as string[] | undefined) ?? [];
      const repositoryFilters = (connRec.repositoryFilters as string[] | undefined) ?? [];
      const login = (repo.owner?.login || "").toLowerCase();
      if (ownerFilters.length && !ownerFilters.some((entry) => entry.toLowerCase() === login)) return undefined;
      if (
        repositoryFilters.length &&
        !repositoryFilters.some((entry) => entry.toLowerCase() === (repo.full_name || "").toLowerCase())
      )
        return undefined;
      return {
        id: repo.id,
        name: repo.name || name,
        fullName: repo.full_name || fullName,
        owner: repo.owner?.login || "",
        remoteUrl: repo.clone_url || repo.html_url || "",
        defaultBranch: repo.default_branch || "main",
      };
    } catch (error) {
      if (isGitHubAuthenticationFailure(error)) throw error;
      // The single read failed (access may have been revoked), so a cached listing must not decide access.
      return fromList(true);
    }
  }

  async listQuickFixBranches(connectionId: string, owner: string, repo: string): Promise<string[]> {
    // Identical to listRemoteBranches — kept as a separate name because it's
    // called from the quick-fix workflow specifically; delegate to avoid
    // duplicating the implementation.
    return this.listRemoteBranches(connectionId, owner, repo);
  }

  private async recoverQuickFixCheckout(
    checkout: GitHubQuickFixCheckout & { expectedHeadSha?: string },
    branch: string,
    remoteUrl: string,
  ): Promise<GitHubQuickFixCheckout> {
    const { rootPath, cacheRepoPath, expectedHeadSha } = checkout;
    if (path.isAbsolute(rootPath) && path.isAbsolute(cacheRepoPath) && isFullSha(expectedHeadSha)) {
      const missing = await lstat(rootPath).then(
        () => false,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return true;
        },
      );
      if (missing) {
        const [origin, topLevel] = await Promise.all([
          this.runGit(cacheRepoPath, ["config", "--get", "remote.origin.url"]),
          this.runGit(cacheRepoPath, ["rev-parse", "--show-toplevel"]),
        ]);
        if (
          !sameRemote(origin.stdout.trim(), remoteUrl) ||
          (await realpath(cacheRepoPath)) !== (await realpath(topLevel.stdout.trim()))
        ) {
          throw new Error("The reserved GitHub checkout repository could not be verified.");
        }
        // Git refuses to overwrite an existing branch or re-use a stale worktree registration.
        await this.runGit(cacheRepoPath, ["worktree", "add", "-b", branch, rootPath, expectedHeadSha]);
      }
    }
    return this.verifyQuickFixCheckout(checkout, branch, remoteUrl);
  }

  private async verifyQuickFixCheckout(
    checkout: GitHubQuickFixCheckout & { expectedHeadSha?: string },
    branch: string,
    remoteUrl: string,
  ): Promise<GitHubQuickFixCheckout> {
    const { rootPath, cacheRepoPath, expectedHeadSha } = checkout;
    const message = "GitHub checkout could not be confirmed. Check local worktrees before starting it again.";
    if (!path.isAbsolute(rootPath) || !path.isAbsolute(cacheRepoPath)) throw new Error(message);

    try {
      const [root, cacheGit, topLevel, gitDir, commonDir, head, origin] = await Promise.all([
        realpath(rootPath),
        realpath(path.join(cacheRepoPath, ".git")),
        this.runGit(rootPath, ["rev-parse", "--show-toplevel"]),
        this.runGit(rootPath, ["rev-parse", "--absolute-git-dir"]),
        this.runGit(rootPath, ["rev-parse", "--git-common-dir"]),
        this.runGit(rootPath, ["symbolic-ref", "HEAD"]),
        this.runGit(cacheRepoPath, ["config", "--get", "remote.origin.url"]),
      ]);
      if (
        root !== (await realpath(topLevel.stdout.trim())) ||
        path.dirname(await realpath(gitDir.stdout.trim())) !== path.join(cacheGit, "worktrees") ||
        cacheGit !== (await realpath(path.resolve(rootPath, commonDir.stdout.trim()))) ||
        head.stdout.trim() !== `refs/heads/${branch}` ||
        !sameRemote(origin.stdout.trim(), remoteUrl)
      ) {
        throw new Error(message);
      }
      if (expectedHeadSha) {
        const [tip, status] = await Promise.all([
          this.runGit(rootPath, ["rev-parse", "--verify", "HEAD"]),
          this.runGit(rootPath, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"]),
        ]);
        if (tip.stdout.trim() !== expectedHeadSha || status.stdout.trim()) throw new Error(message);
      }
    } catch (error) {
      throw new Error(message, { cause: error });
    }
    return checkout;
  }

  async openQuickFixWorkspace({
    state,
    connectionId,
    owner,
    repo,
    baseBranch,
    newBranchName,
    callerProfileId = "",
    refuseExistingWorktree,
    recoverCheckout,
    reserveCheckout,
    initialCommit = false,
  }: OpenQuickFixWorkspaceOptions): Promise<{
    workspace: Record<string, unknown>;
    parentWorkspaceId: string;
  }> {
    if (!GITHUB_NAME_SEGMENT.test(owner) || !GITHUB_NAME_SEGMENT.test(repo)) {
      throw new Error(
        "Invalid repository: owner and repository names may only contain letters, digits, '-', '_' and '.'.",
      );
    }
    const remoteUrl = buildRepositoryRemoteUrl(
      (this.resolveConnectionAndToken(connectionId).connection as { hostUrl?: string }).hostUrl,
      owner,
      repo,
    );
    const result = await this.openQuickFixWorkspaceCore(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { state: state as any, connectionId, baseBranch, newBranchName, callerProfileId },
      {
        prepareQuickFixCheckout: ({ connection, token, reviewRoot }) =>
          recoverCheckout
            ? this.recoverQuickFixCheckout(recoverCheckout, newBranchName, remoteUrl)
            : this.prepareQuickFixCheckout({
                connection,
                token,
                reviewRoot,
                baseBranch,
                newBranchName,
                refuseExistingWorktree,
                reserveCheckout,
                initialCommit,
                repoPathSegment: `${owner}-${repo}`,
                remoteUrl,
                ensureCacheRepo: () => this.ensureCacheRepo({ connection, token, owner, repo, remoteUrl, reviewRoot }),
              }),
        buildQuickFixMetadata: ({ connection, checkout, parentWorkspaceId }) => {
          const connRec = connection as Record<string, unknown>;
          return {
            review: {
              provider: "github",
              prKey: "",
              connectionId,
              hostUrl: (connRec.hostUrl as string) || "",
              parentWorkspaceId,
              repository: { owner, name: repo, fullName: `${owner}/${repo}`, remoteUrl },
              pullRequest: null,
              role: "author",
              checkout: {
                mode: "managed-worktree",
                rootPath: checkout.rootPath,
                cacheRepoPath: checkout.cacheRepoPath,
              },
            },
            quickfix: {
              connectionId,
              owner,
              repo,
              remoteUrl,
              baseBranch,
              parentWorkspaceId,
              branchName: newBranchName,
              ...(initialCommit && { initialCommit: true }),
            },
          };
        },
      },
    );
    result.workspace.connectionId = connectionId;
    return result as { workspace: Record<string, unknown>; parentWorkspaceId: string };
  }
}

export {
  GITHUB_REVIEW_COLOR,
  GITHUB_REVIEW_ICON,
  getDefaultReviewRoot,
  createPullRequestKey,
  normalizeConnectionInput,
  normalizeRemoteUrl,
  normalizeReviewRoot,
  shortPathKey,
} from "./github-utils.js";
