import type { GitHubReactionRequest } from "../shared/github-reaction.js";
import path from "node:path";
import {
  type GitHubClosedPullRequests,
  type GitHubPullRequestLookup,
  type GitHubPullRequestSearchResult,
  type GitHubPendingStackRegistration,
} from "../shared/github-pr-lookup.js";
import type { GitHubPullRequestSearchRequest } from "./ipc-schemas.js";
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
import { createGitHubApi, GitHubHttpError } from "./github-api.js";
import type { GitHubCheckRerunReceipt } from "./azure-review-store.js";
import { type GitHubDiffRevision, type GitHubReviewAnchor } from "./github-review-anchor.js";
import { BaseProviderManager } from "./shared/base-manager.js";
import type { ReviewInfo } from "../shared/types/state.js";
import {
  type ReviewPrAction,
  type ReviewPrActionOptions,
  type ReviewPrActionOutcome,
  type ReviewPrActionSnapshot,
} from "../shared/review-pr-actions.js";
import { classifyGitHubRequest, parseGitHubUrl } from "./github-audit-log-store.js";
import { gitHubAgentAuditDetails } from "./github-agent-audit.js";
import { GITHUB_REVIEW_ICON, GITHUB_REVIEW_COLOR, getDefaultReviewRoot } from "./github-utils.js";
import {
  type SyncConnection,
  type SyncWorkspace,
  type SyncOptions,
  type CheckItem,
  type EnsureCacheRepoOptions,
  type PrepareManagedReviewCheckoutOptions,
  type OpenReviewWorkspaceOptions,
  type GitHubQuickFixCheckout,
  type OpenQuickFixWorkspaceOptions,
  type DetectDeltasOptions,
  type AuthenticatedGitHubUser,
  type WorkspacePullRequestTarget,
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
import * as githubPrActions from "./github-pr-actions.js";
import * as githubPrEntries from "./github-pr-entries.js";
import * as githubPrCreate from "./github-pr-create.js";
import * as githubQuickfix from "./github-quickfix.js";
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
    return githubPrActions.readPullRequestActionSnapshot.call(this, prKey, pinnedNodeId, pinnedRestId);
  }

  async validatePullRequestReviewer(
    snapshot: ReviewPrActionSnapshot,
    login: string,
    repeat: boolean,
    signal = AbortSignal.timeout(15_000),
  ): Promise<{ login: string; id: number }> {
    return githubPrActions.validatePullRequestReviewer.call(this, snapshot, login, repeat, signal);
  }

  async executePullRequestAction(options: {
    prKey: string;
    action: ReviewPrAction;
    options?: ReviewPrActionOptions;
    expectedSnapshot: ReviewPrActionSnapshot;
  }): Promise<ReviewPrActionOutcome> {
    return githubPrActions.executePullRequestAction.call(this, options);
  }

  async listRemoteBranches(
    connectionId: string,
    owner: string,
    repo: string,
    verifiedSession?: { connection: SyncConnection; token: string },
  ): Promise<string[]> {
    return githubPrEntries.listRemoteBranches.call(this, connectionId, owner, repo, verifiedSession);
  }

  async getPullRequestTemplate(
    connection: SyncConnection,
    token: string,
    owner: string,
    repo: string,
    templatePath?: string,
  ) {
    return githubPrEntries.getPullRequestTemplate.call(this, connection, token, owner, repo, templatePath);
  }

  async listPullRequestTemplates(connection: SyncConnection, token: string, owner: string, repo: string) {
    return githubPrEntries.listPullRequestTemplates.call(this, connection, token, owner, repo);
  }

  /** @internal */
  async readPullRequestTemplateData<T>(connection: SyncConnection, token: string, read: () => Promise<T>) {
    return (githubPrEntries.readPullRequestTemplateData<T>).call(this, connection, token, read);
  }

  async inspectPullRequestLabels(
    connection: SyncConnection,
    token: string,
    owner: string,
    repo: string,
    number: number,
  ) {
    return githubPrEntries.inspectPullRequestLabels.call(this, connection, token, owner, repo, number);
  }

  inspectPullRequestAssignees(connection: SyncConnection, token: string, owner: string, repo: string, number: number) {
    return githubPrEntries.inspectPullRequestAssignees.call(this, connection, token, owner, repo, number);
  }

  /** @internal */
  async inspectPullRequestEntries(
    connection: SyncConnection,
    token: string,
    owner: string,
    repo: string,
    number: number,
    field: "labels" | "assignees",
    signal = AbortSignal.timeout(6000),
  ) {
    return githubPrEntries.inspectPullRequestEntries.call(this, connection, token, owner, repo, number, field, signal);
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
    return githubPrEntries.addPullRequestLabels.call(
      this,
      connection,
      token,
      owner,
      repo,
      number,
      target,
      labels,
      assertCurrent,
    );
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
    return githubPrEntries.addPullRequestAssignees.call(
      this,
      connection,
      token,
      owner,
      repo,
      number,
      target,
      assignees,
      assertCurrent,
    );
  }

  /** @internal */
  readonly pendingPullRequestEntryWrites = new Set<string>();

  /** @internal */
  async addPullRequestEntries(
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
    return githubPrEntries.addPullRequestEntries.call(
      this,
      connection,
      token,
      owner,
      repo,
      number,
      field,
      target,
      entries,
      assertCurrent,
    );
  }

  /** @internal */
  readonly pendingReviewerRequests = new Set<string>();

  /** @internal */
  async withReviewerRequest<T>(
    connection: SyncConnection,
    repository: string,
    number: number,
    reviewer: { login: string; id: number },
    identity: { nodeId?: string; restId?: number },
    request: () => Promise<T>,
  ): Promise<T> {
    return (githubPrEntries.withReviewerRequest<T>).call(
      this,
      connection,
      repository,
      number,
      reviewer,
      identity,
      request,
    );
  }

  /** @internal */
  validRequestedReviewers(
    requested: unknown,
    isTeam: boolean,
  ): requested is Array<{ id: number; login?: string; slug?: string }> {
    return githubPrEntries.validRequestedReviewers.call(this, requested, isTeam);
  }

  /** @internal */
  workspaceReviewerPending(requested: unknown, reviewer: { login: string; id: number }): boolean | null {
    return githubPrEntries.workspaceReviewerPending.call(this, requested, reviewer);
  }

  async inspectWorkspaceReviewRequest(
    connection: SyncConnection,
    token: string,
    owner: string,
    repo: string,
    number: number,
    login: string,
  ) {
    return githubPrEntries.inspectWorkspaceReviewRequest.call(this, connection, token, owner, repo, number, login);
  }

  /** @internal */
  workspaceReviewRevision(pr: Record<string, unknown>): Array<[string, string, string, number?]> {
    return githubPrEntries.workspaceReviewRevision.call(this, pr);
  }

  /** @internal */
  matchesWorkspaceReviewRevision(
    pr: Record<string, unknown>,
    revision: Array<[string, string, string, number?]>,
  ): boolean {
    return githubPrEntries.matchesWorkspaceReviewRevision.call(this, pr, revision);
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
    return githubPrEntries.requestWorkspacePullRequestReview.call(
      this,
      connection,
      token,
      owner,
      repo,
      number,
      target,
      assertCurrent,
    );
  }

  async verifyPullRequestRepository(
    connection: SyncConnection,
    token: string,
    owner: string,
    repo: string,
  ): Promise<string> {
    return githubPrCreate.verifyPullRequestRepository.call(this, connection, token, owner, repo);
  }

  async verifyPullRequestFork(
    connection: SyncConnection,
    token: string,
    source: { owner: string; repo: string },
    target: { owner: string; repo: string },
  ): Promise<{ id: string; canPush: boolean | null; targetRepositoryId: string }> {
    return githubPrCreate.verifyPullRequestFork.call(this, connection, token, source, target);
  }

  /** @internal */
  parseWorkspacePullRequestReceipt(
    result: Record<string, unknown> | null | undefined,
    connection: SyncConnection,
    options: WorkspacePullRequestTarget,
  ) {
    return githubPrCreate.parseWorkspacePullRequestReceipt.call(this, result, connection, options);
  }

  async findOpenPullRequestForWorkspace(
    options: WorkspacePullRequestTarget & {
      connectionId: string;
      isDraft?: boolean;
      verifiedSession?: { connection: SyncConnection; token: string };
    },
  ) {
    return githubPrCreate.findOpenPullRequestForWorkspace.call(this, options);
  }

  async createPullRequestForWorkspace(options: {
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
    return githubPrCreate.createPullRequestForWorkspace.call(this, options);
  }

  async listQuickFixRepositories(
    connectionId: string,
    options: { fresh?: boolean } = {},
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
    return githubQuickfix.listQuickFixRepositories.call(this, connectionId, options);
  }

  async findQuickFixRepository(connectionId: string, fullName: string) {
    return githubQuickfix.findQuickFixRepository.call(this, connectionId, fullName);
  }

  async listQuickFixBranches(connectionId: string, owner: string, repo: string): Promise<string[]> {
    return githubQuickfix.listQuickFixBranches.call(this, connectionId, owner, repo);
  }

  /** @internal */
  async recoverQuickFixCheckout(
    checkout: GitHubQuickFixCheckout & { expectedHeadSha?: string },
    branch: string,
    remoteUrl: string,
  ): Promise<GitHubQuickFixCheckout> {
    return githubQuickfix.recoverQuickFixCheckout.call(this, checkout, branch, remoteUrl);
  }

  /** @internal */
  async verifyQuickFixCheckout(
    checkout: GitHubQuickFixCheckout & { expectedHeadSha?: string },
    branch: string,
    remoteUrl: string,
  ): Promise<GitHubQuickFixCheckout> {
    return githubQuickfix.verifyQuickFixCheckout.call(this, checkout, branch, remoteUrl);
  }

  async openQuickFixWorkspace(options: OpenQuickFixWorkspaceOptions): Promise<{
    workspace: Record<string, unknown>;
    parentWorkspaceId: string;
  }> {
    return githubQuickfix.openQuickFixWorkspace.call(this, options);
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
