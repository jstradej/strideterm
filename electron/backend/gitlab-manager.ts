/**
 * GitLab provider manager (plan §5.5–§5.11): inbox polling, MR detail, checks, comments, review decisions,
 * PR actions, checkout and Create MR / Quick fix. Mirrors `GitHubManager`'s structure and constructor; the
 * thread operations are Azure-like (a GitLab discussion is a resolvable thread).
 *
 * Every public method that takes a `prKey` goes through {@link GitLabManager.resolveMr}: the key carries the
 * connection, numeric project id and iid, so no method needs the MR to be in the snapshot (open-by-reference
 * depends on that). The connection handed to the API always has a backend-derived `apiBaseUrl`.
 *
 * Secrets: the token is read from the credential store per call and never stored, logged or returned. Job log
 * text and comment bodies never reach the logger, the snapshot or an error message (see
 * `gitlab-logging-source-shape.test.ts`).
 */
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { AutomationPrReference } from "./automations/automation-pr-closure.js";
import type { GitLabMergeRequestSearchRequest } from "../shared/gitlab-merge-request-discovery.js";
import { type GitLabIssueCursor, type GitLabIssuePollTarget } from "./automations/gitlab-issue-polling.js";
import type { AutomationEvent } from "../shared/automation-events.js";
import { execFileText } from "./process-utils.js";
import { assertPrKeyBelongsToProvider } from "./shared/provider-utils.js";
import { createGitLabApi, isGitLabRequestError, type GitLabApi } from "./gitlab-api.js";
import { type GitLabPublishResult, type PublishReviewDraftsInput } from "./gitlab-publish.js";
import { BaseProviderManager } from "./shared/base-manager.js";
import type {
  GitLabConnection,
  GitLabConnectionCapabilities,
  GitLabIssueWorkspaceSource,
  ReviewInfo,
} from "../shared/types/state.js";
import type {
  ReviewPrAction,
  ReviewPrActionOptions,
  ReviewPrActionOutcome,
  ReviewPrActionSnapshot,
} from "../shared/review-pr-actions.js";
import type {
  GitLabCheckItem,
  GitLabCommentInput,
  GitLabJobLogResult,
  GitLabProjectJobLogResult,
  GitLabReviewDecision,
} from "../shared/gitlab-types.js";
import { GITLAB_JOB_LOG_DEFAULT_MAX_BYTES } from "../shared/gitlab-types.js";
import { type GitLabReviewHistoryRequest } from "../shared/gitlab-review-history.js";
import type {
  GitLabIssue,
  GitLabIssueAttachmentUpload,
  GitLabIssueAttachmentUploadResult,
  GitLabIssueComment,
  GitLabIssueCreate,
  GitLabIssueDetail,
  GitLabIssueProjects,
  GitLabIssueAssignees,
  GitLabIssueRef,
  GitLabIssueSearch,
  GitLabIssueSearchResult,
  GitLabIssueStatus,
  GitLabIssueUpdate,
  GitLabIssueWorkspaceLinkRequest,
} from "../shared/gitlab-issues.js";
import { parseGitLabIssueReference } from "../shared/gitlab-issues.js";
import { matchesGitLabProjectFilters as matchesProjectFilters, parseGitLabHostUrl } from "../shared/gitlab-host.js";
import { connectionGitAuthScopes, GITLAB_GIT_LOGIN } from "./shared/git-auth-utils.js";
import { toGitLabAuditEntry } from "./gitlab-audit-log-store.js";
import { buildPullRequestSummary } from "./gitlab-pr-summary.js";
import { type InlineAnchorInput, type ResolvedAnchor } from "./gitlab-anchor.js";
import {
  GITLAB_REVIEW_ICON,
  GITLAB_REVIEW_COLOR,
  GITLAB_DEFAULT_HOST_URL,
  getDefaultReviewRoot,
  createPullRequestKey,
  parseGitLabPrKey,
  parseGitLabRemote,
  buildRepositoryRemoteUrl,
} from "./gitlab-utils.js";
import {
  errorText,
  projectPathOf,
  matchesFollowedGitLabScope,
  mrStateToPrState,
  JOB_LOG_DEADLINE_MS,
  assertSafeBranchName,
  DRAFT_PREFIX,
  type GitLabManagerConnection,
  type Raw,
  type SyncWorkspace,
  type GitLabMetadata,
  type GitLabVerifyResult,
  type SyncOptions,
  type FollowedGitLabMergeRequest,
  type MrExtras,
  type ActivityNote,
  type DetectDeltasOptions,
  type OpenReviewWorkspaceOptions,
  type GitLabCommentResult,
  type OpenQuickFixWorkspaceOptions,
} from "./gitlab-manager-support.js";
import * as gitlabConnections from "./gitlab-connections.js";
import * as gitlabSync from "./gitlab-sync.js";
import * as gitlabReviewActivity from "./gitlab-review-activity.js";
import * as gitlabPrDetail from "./gitlab-pr-detail.js";
import * as gitlabReviewWorkspace from "./gitlab-review-workspace.js";
import * as gitlabPrActions from "./gitlab-pr-actions.js";
import * as gitlabIssueService from "./gitlab-issue-service.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- GitLab responses are open-ended JSON decoded by the summary builders */

export type { GitLabManagerConnection, GitLabVerifyResult, GitLabCommentResult };

interface GitLabReviewStore {
  getState(): {
    connections?: Record<
      string,
      { status?: string; lastError?: string; lastSyncAt?: string | null; lastSuccessAt?: string | null }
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
    patch: { status: string; lastError?: string; lastSyncAt?: string; lastSuccessAt?: string },
  ): Promise<void>;
}

const MERGE_REQUEST_HYDRATION_BUDGET = 10;

export { matchesProjectFilters };

export class GitLabManager extends BaseProviderManager {
  declare reviewStore: GitLabReviewStore;
  /** @internal */
  readonly wantsAutomationChecks: (summary: Record<string, unknown>) => boolean;
  /** @internal */
  readonly onAutomationChecks?: (summary: Record<string, unknown>, detectedAt: string) => void;
  /** @internal */
  readonly wantsAutomationClosure?: (reference: AutomationPrReference) => boolean;
  /** @internal */
  readonly onAutomationClosure?: (event: AutomationEvent) => Promise<void>;
  /** @internal */
  readonly hydrationBudget: number;
  /** @internal */
  readonly hydration = new Map<string, MrExtras>();
  /**
   * MRs whose detail a user opened (most recent last). Their data is refreshed ahead of the others in the budgeted
   * hydration of a cycle (plan §2.5), like a workspace's MR. Bounded; runtime-only.
   */
  /** @internal */
  readonly openedDetails = new Set<string>();
  /** Per connection: where the next cycle's round-robin of pipeline-only refreshes starts. */
  /** @internal */
  readonly pipelineCursor = new Map<string, number>();
  /** Per connection: where the next cycle's check of vanished MRs starts. */
  /** @internal */
  readonly vanishedCursor = new Map<string, number>();
  /** @internal */
  readonly followedCursor = new Map<string, number>();
  /** @internal */
  readonly metadata = new Map<string, GitLabMetadata>();
  /** @internal */
  readonly pollWriters = new Map<string, object>();
  /** @internal */
  readonly detailWriters = new Map<string, object>();
  /** Capabilities learnt by probing `approval_state`, per connection; valid while the stored ones are what they were derived from. */
  /** @internal */
  readonly probedCapabilities = new Map<string, { base: string; capabilities: GitLabConnectionCapabilities }>();
  /** @internal */
  readonly onCapabilitiesProbed?: (
    connectionId: string,
    capabilities: GitLabConnectionCapabilities,
  ) => void | Promise<void>;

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
      hydrationBudget = MERGE_REQUEST_HYDRATION_BUDGET,
      onCapabilitiesProbed,
    }: {
      credentialStore: ConstructorParameters<typeof BaseProviderManager>[0]["credentialStore"];
      reviewStore: GitLabReviewStore;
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
      /** Most merge requests whose detail is fetched in one poll cycle (default 10). */
      hydrationBudget?: number;
      /** Called when probing the MR approval state changed what the connection can do; the owner persists it. */
      onCapabilitiesProbed?: (connectionId: string, capabilities: GitLabConnectionCapabilities) => void | Promise<void>;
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
      createApi: createGitLabApi,
    });
    this.providerLabel = "gitlab";
    this.wantsAutomationChecks = wantsAutomationChecks;
    this.onAutomationChecks = onAutomationChecks;
    this.wantsAutomationClosure = wantsAutomationClosure;
    this.onAutomationClosure = onAutomationClosure;
    this.hydrationBudget = hydrationBudget;
    this.onCapabilitiesProbed = onCapabilitiesProbed;
    this.defaultGitLogin = GITLAB_GIT_LOGIN;
    this.connectionNotFoundMessage = "GitLab connection was not found.";
    this.syncErrorFallbackMessage = "GitLab sync failed.";
    this.reviewIcon = GITLAB_REVIEW_ICON;
    this.reviewColor = GITLAB_REVIEW_COLOR;
    this.parentWorkspaceKind = "gitlab";
    this.providerDisplayName = "GitLab";
    this.getDefaultReviewRoot = getDefaultReviewRoot;
  }

  // ---------------------------------------------------------------------------
  // Plumbing
  // ---------------------------------------------------------------------------

  /** The typed API client (the base class holds it as an open record). */
  /** @internal */
  get gl(): GitLabApi {
    return this.api as unknown as GitLabApi;
  }

  /**
   * `connectionId:projectId` → `path_with_namespace`, learnt from responses the manager already had. Most calls
   * address a project by numeric id, which would leave the audit row's `project_path` empty and unsearchable.
   */
  /** @internal */
  readonly projectPaths = new Map<string, string>();

  /** @internal */
  rememberProjectPath(connectionId: string, projectId: unknown, path: unknown): void {
    return gitlabConnections.rememberProjectPath.call(this, connectionId, projectId, path);
  }

  /** @internal */
  readonly auditContext = new AsyncLocalStorage<{
    sessionId?: string;
    connectionId: string;
    userInitiated: boolean;
  }>();

  runAsAgent<T>(sessionId: string, connectionId: string, request: () => T): T {
    return gitlabConnections.runAsAgent.call(this, sessionId, connectionId, request) as T;
  }

  withAuditConnection<T>(connectionId: string, userInitiated: boolean, request: () => T): T {
    return gitlabConnections.withAuditConnection.call(this, connectionId, userInitiated, request) as T;
  }

  override setAuditContext(context?: Parameters<BaseProviderManager["setAuditContext"]>[0]): void {
    if (!this.auditContext.getStore()) super.setAuditContext(context);
  }

  pollIssueActivity(
    connection: GitLabConnection,
    token: string,
    target: GitLabIssuePollTarget,
    cursor: GitLabIssueCursor | undefined,
    now: Date,
  ) {
    return gitlabConnections.pollIssueActivity.call(this, connection, token, target, cursor, now);
  }

  override _logAudit(raw: any): void {
    if (!this.auditLogStore) return;
    const audit = this.auditContext.getStore();
    const entry = toGitLabAuditEntry(raw, {
      connectionId: audit?.connectionId ?? this._auditConnectionId,
      userInitiated: audit?.userInitiated ?? this._auditUserInitiated,
    });
    if (entry.projectId && !entry.projectPath) {
      entry.projectPath = this.projectPaths.get(`${entry.connectionId}:${entry.projectId}`) ?? "";
    }
    this.auditLogStore.logEntry(
      audit?.sessionId
        ? {
            ...entry,
            details: JSON.stringify({ origin: "agent", sessionId: audit.sessionId }),
          }
        : entry,
    );
  }

  getPublishDeps(): {
    api: GitLabApi;
    resolveConnectionAndToken: (connectionId: string) => { connection: GitLabManagerConnection; token: string };
    now: () => number;
  } {
    return gitlabConnections.getPublishDeps.call(this);
  }

  /** @internal */
  apiConnection(raw: Raw): GitLabManagerConnection {
    return gitlabConnections.apiConnection.call(this, raw);
  }

  /** @internal */
  currentCapabilities(raw: Raw): GitLabConnectionCapabilities | null {
    return gitlabConnections.currentCapabilities.call(this, raw);
  }

  /** @internal */
  async loadApprovalState(
    connection: GitLabManagerConnection,
    token: string,
    projectId: number,
    iid: number,
  ): Promise<Raw | null> {
    return gitlabConnections.loadApprovalState.call(this, connection, token, projectId, iid);
  }

  /** @internal */
  resolveGl(connectionId: string): { connection: GitLabManagerConnection; token: string } {
    return gitlabConnections.resolveGl.call(this, connectionId);
  }

  override resolveConnectionAndToken(
    connectionId: string,
  ): ReturnType<BaseProviderManager["resolveConnectionAndToken"]> {
    return this.resolveGl(connectionId) as unknown as ReturnType<BaseProviderManager["resolveConnectionAndToken"]>;
  }

  /** @internal */
  assertCallerProfile(connection: GitLabManagerConnection, callerProfileId?: string): void {
    return gitlabConnections.assertCallerProfile.call(this, connection, callerProfileId);
  }

  /** @internal */
  resolveMr(prKey: string, opts: { callerProfileId?: string } = {}) {
    return gitlabConnections.resolveMr.call(this, prKey, opts);
  }

  /** @internal */
  findActionSummary(prKey: string): Raw | null {
    return gitlabConnections.findActionSummary.call(this, prKey);
  }

  /** @internal */
  invalidate(prKey: string): void {
    return gitlabConnections.invalidate.call(this, prKey);
  }

  /** @internal */
  profileWorkspaces(workspaces: SyncWorkspace[], connection: GitLabManagerConnection, fallback = "default") {
    return gitlabConnections.profileWorkspaces.call(this, workspaces, connection, fallback);
  }

  /** @internal */
  metadataFor(connection: GitLabManagerConnection, token: string): GitLabMetadata {
    return gitlabConnections.metadataFor.call(this, connection, token);
  }

  /** @internal */
  async getProjectCached(connection: GitLabManagerConnection, token: string, projectId: number): Promise<Raw> {
    return gitlabConnections.getProjectCached.call(this, connection, token, projectId);
  }

  /** @internal */
  async currentIdentity(connection: GitLabManagerConnection, token: string): Promise<{ id: string; login: string }> {
    return gitlabConnections.currentIdentity.call(this, connection, token);
  }

  /** @internal */
  async softly<T>(promise: Promise<T>, fallback: T): Promise<T> {
    return gitlabConnections.softly.call(this, promise, fallback) as Promise<T>;
  }

  async verifyConnection(connectionInput: Record<string, unknown>): Promise<GitLabVerifyResult> {
    return gitlabConnections.verifyConnection.call(this, connectionInput);
  }

  async sync(options: SyncOptions = {}): Promise<Record<string, unknown>> {
    return gitlabSync.sync.call(this, options);
  }

  /** @internal */
  rateLimitedUntil(connection: GitLabManagerConnection): number | null {
    return gitlabSync.rateLimitedUntil.call(this, connection);
  }

  /** @internal */
  reemitPrevious(connection: GitLabManagerConnection, ctx: Raw): void {
    return gitlabSync.reemitPrevious.call(this, connection, ctx);
  }

  async _fetchGitLabConnectionPrs(
    rawConnection: Raw,
    token: string,
    ctx: {
      workspaces: SyncWorkspace[];
      gitSnapshots: Record<string, unknown>;
      activeProfileId: string;
      seedingConnection: boolean;
      visibleSummaries: Raw[];
      trackedPullRequests: Record<string, Record<string, unknown>>;
      detailMap: Record<string, Raw>;
      newActivityEvents: unknown[];
      /** The connection's entry of the snapshot being built; `partial` / `partialReason` are set on it. */
      connectionSnapshot?: Raw;
    },
  ): Promise<void | { skipped: true }> {
    return gitlabSync._fetchGitLabConnectionPrs.call(this, rawConnection, token, ctx);
  }

  /** @internal */
  hasWorkspaceFor(prKey: string, workspaces: SyncWorkspace[]): boolean {
    return gitlabSync.hasWorkspaceFor.call(this, prKey, workspaces);
  }

  /** @internal */
  async syncBridge(summary: Raw): Promise<void> {
    return gitlabSync.syncBridge.call(this, summary);
  }

  /** @internal */
  collectActivityNotes(discussions: Raw[], me: { currentUserId?: string; currentUserLogin?: string }): ActivityNote[] {
    return gitlabSync.collectActivityNotes.call(this, discussions, me);
  }

  /** @internal */
  nextKnownNoteIds(tracked: Raw, notes: ActivityNote[]): string[] {
    return gitlabSync.nextKnownNoteIds.call(this, tracked, notes);
  }

  /** @internal */
  async confirmVanished(
    connection: GitLabManagerConnection,
    token: string,
    ctx: Raw,
    seenKeys: Set<string>,
    summaryConnection: Raw,
  ): Promise<void> {
    return gitlabSync.confirmVanished.call(this, connection, token, ctx, seenKeys, summaryConnection);
  }

  async _resolveStaleGitLabPr(
    ws: SyncWorkspace,
    existing: Record<string, unknown> | undefined,
    conn: Raw,
    token: string,
  ): Promise<Record<string, unknown> | null> {
    return gitlabSync._resolveStaleGitLabPr.call(this, ws, existing, conn, token);
  }

  /** @internal */
  _reviewRequestedLater(tracked: Raw, summary: Raw, internals: Raw, myLogin: string): boolean {
    return gitlabSync._reviewRequestedLater.call(this, tracked, summary, internals, myLogin);
  }

  _detectGitLabReviewActivityDeltas(options: DetectDeltasOptions): {
    events: import("./shared/review-activity.js").ReviewActivityEvent[];
    lastNotifiedActivityAt: string;
  } {
    return gitlabReviewActivity._detectGitLabReviewActivityDeltas.call(this, options);
  }

  /** @internal */
  async loadPipelinePart(
    connection: GitLabManagerConnection,
    token: string,
    mr: Raw,
  ): Promise<Pick<MrExtras, "headPipeline" | "pipelineJobs" | "commitStatuses" | "checksIncomplete">> {
    return gitlabPrDetail.loadPipelinePart.call(this, connection, token, mr);
  }

  /** @internal */
  async loadExtras(
    connection: GitLabManagerConnection,
    token: string,
    listMr: Raw,
    opts: { discussions: boolean },
  ): Promise<MrExtras> {
    return gitlabPrDetail.loadExtras.call(this, connection, token, listMr, opts);
  }

  /** @internal */
  async refreshPipeline(
    connection: GitLabManagerConnection,
    token: string,
    listMr: Raw,
    cached: MrExtras,
    opts: { reviewers?: boolean } = {},
  ): Promise<MrExtras> {
    return gitlabPrDetail.refreshPipeline.call(this, connection, token, listMr, cached, opts);
  }

  async getPullRequestStatus(
    prKey: string,
    opts: { callerProfileId?: string } = {},
  ): Promise<{ status: string; lastMergeSourceCommitId: string }> {
    return gitlabPrDetail.getPullRequestStatus.call(this, prKey, opts);
  }

  async ensurePullRequestDetail(
    prKey: string,
    options: { workspaces?: SyncWorkspace[]; force?: boolean } = {},
  ): Promise<Record<string, any>> {
    return gitlabPrDetail.ensurePullRequestDetail.call(this, prKey, options);
  }

  /** @internal */
  async loadPullRequestDetail(
    prKey: string,
    ref: ReturnType<GitLabManager["resolveMr"]>,
    workspaces: SyncWorkspace[],
    owner: object,
    current: Raw | null,
  ) {
    return gitlabPrDetail.loadPullRequestDetail.call(this, prKey, ref, workspaces, owner, current);
  }

  async getReviewHistory(input: GitLabReviewHistoryRequest) {
    return gitlabPrDetail.getReviewHistory.call(this, input);
  }

  /** @internal */
  async verifyCheckTarget(
    ref: ReturnType<GitLabManager["resolveMr"]>,
    item: { kind?: string; jobId?: number; pipelineId?: number; projectId?: number },
    opts: { requireCurrent: boolean; expectedHeadSha?: string },
  ): Promise<{ kind: "job" | "pipeline"; projectId: number; jobId?: number; pipelineId: number; job?: Raw }> {
    return gitlabPrDetail.verifyCheckTarget.call(this, ref, item, opts);
  }

  async rerunCheck(
    prKey: string,
    checkItem: Partial<GitLabCheckItem> & { id?: string },
    opts: { callerProfileId?: string; expectedHeadSha?: string; assertCurrent?: () => void | Promise<void> } = {},
  ): Promise<Record<string, any>> {
    return gitlabPrDetail.rerunCheck.call(this, prKey, checkItem, opts);
  }

  async cancelCheck(
    prKey: string,
    checkItem: Partial<GitLabCheckItem> & { id?: string },
    opts: { callerProfileId?: string; expectedHeadSha?: string; assertCurrent?: () => void | Promise<void> } = {},
  ): Promise<Record<string, any>> {
    return gitlabPrDetail.cancelCheck.call(this, prKey, checkItem, opts);
  }

  async readMergeRequestPipeline(
    prKey: string,
    item: { pipelineId: number; projectId?: number },
    opts: { callerProfileId: string },
  ) {
    return gitlabPrDetail.readMergeRequestPipeline.call(this, prKey, item, opts);
  }

  async readJobLog(
    prKey: string,
    jobRef: { jobId: number; projectId?: number },
    opts: { maxBytes?: number; signal?: AbortSignal; callerProfileId?: string } = {},
  ): Promise<GitLabJobLogResult> {
    return gitlabPrDetail.readJobLog.call(this, prKey, jobRef, opts);
  }

  /** @internal */
  assertCloneUrlInScope(remoteUrl: string, connection: GitLabManagerConnection): void {
    return gitlabPrDetail.assertCloneUrlInScope.call(this, remoteUrl, connection);
  }

  async ensureCacheRepo(options: {
    connection: { id: string; [key: string]: unknown };
    token: string;
    projectId: number | string;
    projectPath?: string;
    remoteUrl: string;
    reviewRoot: string;
  }): Promise<string> {
    return gitlabReviewWorkspace.ensureCacheRepo.call(this, options);
  }

  async prepareManagedReviewCheckout(options: {
    summary: Record<string, any>;
    connection: Raw;
    token: string;
    reviewRoot: string;
    isolatedId?: string;
  }): Promise<{ mode: string; rootPath: string; cacheRepoPath: string; sourceBranch: string; targetBranch: string }> {
    return gitlabReviewWorkspace.prepareManagedReviewCheckout.call(this, options);
  }

  buildReviewMetadata(
    summary: Record<string, unknown>,
    checkout: Record<string, unknown>,
    extra: { parentWorkspaceId?: string; previousReview?: Partial<ReviewInfo> | null } = {},
  ): Record<string, unknown> {
    return gitlabReviewWorkspace.buildReviewMetadata.call(this, summary, checkout, extra);
  }

  async openReviewWorkspace(options: OpenReviewWorkspaceOptions): Promise<{
    workspace: Record<string, unknown>;
    created: boolean;
    attached: boolean;
  }> {
    return gitlabReviewWorkspace.openReviewWorkspace.call(this, options);
  }

  /** @internal */
  async newestVersion(connection: GitLabManagerConnection, token: string, projectId: number, iid: number) {
    return gitlabReviewWorkspace.newestVersion.call(this, connection, token, projectId, iid);
  }

  async resolveInlineAnchor(
    prKey: string,
    input: InlineAnchorInput,
    opts: { callerProfileId?: string } = {},
  ): Promise<ResolvedAnchor> {
    return gitlabReviewWorkspace.resolveInlineAnchor.call(this, prKey, input, opts);
  }

  async resolveAgentDraftAnchor(
    prKey: string,
    input: { filePath: string; lineNumber: number },
    opts: { callerProfileId?: string } = {},
  ): Promise<ResolvedAnchor> {
    return gitlabReviewWorkspace.resolveAgentDraftAnchor.call(this, prKey, input, opts);
  }

  async addPullRequestComment(
    input: GitLabCommentInput & { callerProfileId?: string; anchor?: unknown },
  ): Promise<GitLabCommentResult> {
    return gitlabPrActions.addPullRequestComment.call(this, input);
  }

  async updateThreadStatus(options: {
    prKey: string;
    discussionId: string;
    resolved: boolean;
    callerProfileId?: string;
  }): Promise<{ discussionId: string; resolved: boolean }> {
    return gitlabPrActions.updateThreadStatus.call(this, options);
  }

  async publishReviewDrafts(input: PublishReviewDraftsInput): Promise<GitLabPublishResult> {
    return gitlabPrActions.publishReviewDrafts.call(this, input);
  }

  async setReviewDecision(options: {
    prKey: string;
    decision: GitLabReviewDecision;
    expectedSha: string;
    callerProfileId?: string;
  }): Promise<{ decision: GitLabReviewDecision; ok: true }> {
    return gitlabPrActions.setReviewDecision.call(this, options);
  }

  async editMergeRequest(
    prKey: string,
    fields: { title?: string; description?: string; reviewerIds?: number[]; assigneeIds?: number[] },
    opts: { callerProfileId: string; assertCurrent: () => Promise<void> },
  ) {
    return gitlabPrActions.editMergeRequest.call(this, prKey, fields, opts);
  }

  /** @internal */
  explain(error: unknown, byStatus: Record<number, string>): Error {
    return gitlabPrActions.explain.call(this, error, byStatus);
  }

  async getPullRequestActionSnapshot(
    prKey: string,
    _options: { fresh: true },
    opts: { callerProfileId?: string } = {},
  ): Promise<ReviewPrActionSnapshot> {
    return gitlabPrActions.getPullRequestActionSnapshot.call(this, prKey, _options, opts);
  }

  async executePullRequestAction(options: {
    prKey: string;
    action: ReviewPrAction;
    options?: ReviewPrActionOptions;
    expectedSnapshot: ReviewPrActionSnapshot;
    callerProfileId?: string;
    assertCurrent?: () => void | Promise<void>;
  }): Promise<ReviewPrActionOutcome> {
    return gitlabPrActions.executePullRequestAction.call(this, options);
  }

  async listRemoteBranches(connectionId: string, projectId: number | string, search?: string): Promise<string[]> {
    return gitlabPrActions.listRemoteBranches.call(this, connectionId, projectId, search);
  }

  /** @internal */
  async resolveProjectPipelineScope(
    connectionId: string,
    projectId: number,
    callerProfileId?: string,
  ): Promise<{ connection: GitLabManagerConnection; token: string; project: Raw }> {
    return gitlabPrActions.resolveProjectPipelineScope.call(this, connectionId, projectId, callerProfileId);
  }

  /** @internal */
  assertProjectPipelineScopeUnchanged(
    connectionId: string,
    original: GitLabManagerConnection,
    originalToken: string,
    projectPath: string,
  ): void {
    return gitlabPrActions.assertProjectPipelineScopeUnchanged.call(
      this,
      connectionId,
      original,
      originalToken,
      projectPath,
    );
  }

  /** @internal */
  assertCanWriteProjectPipelines(project: Raw): void {
    return gitlabPrActions.assertCanWriteProjectPipelines.call(this, project);
  }

  /** @internal */
  async resolveProjectIssueScope(
    connectionId: string,
    projectId: number,
    callerProfileId?: string,
  ): Promise<{ connection: GitLabManagerConnection; token: string; project: Raw }> {
    return gitlabPrActions.resolveProjectIssueScope.call(this, connectionId, projectId, callerProfileId);
  }

  /** @internal */
  assertProjectIssueScopeUnchanged(
    connectionId: string,
    original: GitLabManagerConnection,
    originalToken: string,
    projectPath: string,
  ): void {
    return gitlabPrActions.assertProjectIssueScopeUnchanged.call(
      this,
      connectionId,
      original,
      originalToken,
      projectPath,
    );
  }

  /** @internal */
  gitLabIssue(raw: Raw, connectionId: string, project: Raw): GitLabIssue {
    return gitlabIssueService.gitLabIssue.call(this, raw, connectionId, project);
  }

  /** @internal */
  assertCanWriteProjectIssues(project: Raw, connection: GitLabManagerConnection): void {
    return gitlabIssueService.assertCanWriteProjectIssues.call(this, project, connection);
  }

  /** @internal */
  assertIssueNoteTarget(note: Raw, issue: GitLabIssue): void {
    return gitlabIssueService.assertIssueNoteTarget.call(this, note, issue);
  }

  /** @internal */
  async buildGitLabIssueWorkspaceSource(
    connection: GitLabManagerConnection,
    token: string,
    issue: GitLabIssue,
  ): Promise<GitLabIssueWorkspaceSource> {
    return gitlabIssueService.buildGitLabIssueWorkspaceSource.call(this, connection, token, issue);
  }

  async resolveGitLabIssueWorkspaceSource(
    input: GitLabIssueWorkspaceLinkRequest,
    opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
  ): Promise<GitLabIssueWorkspaceSource> {
    return gitlabIssueService.resolveGitLabIssueWorkspaceSource.call(this, input, opts);
  }

  /** @internal */
  async performGitLabIssueWrite<T>(action: string, send: () => Promise<T>): Promise<T> {
    return gitlabIssueService.performGitLabIssueWrite.call(this, action, send) as Promise<T>;
  }

  /** @internal */
  issueAssigneeWarning(issue: GitLabIssue, requested: number[] | undefined): string | undefined {
    return gitlabIssueService.issueAssigneeWarning.call(this, issue, requested);
  }

  async listGitLabIssueProjects(input: GitLabIssueProjects, opts: { callerProfileId?: string } = {}) {
    return gitlabIssueService.listGitLabIssueProjects.call(this, input, opts);
  }

  async listGitLabIssueAssignees(input: GitLabIssueAssignees, opts: { callerProfileId?: string } = {}) {
    return gitlabIssueService.listGitLabIssueAssignees.call(this, input, opts);
  }

  async searchGitLabIssues(
    input: GitLabIssueSearch,
    opts: { callerProfileId?: string } = {},
  ): Promise<GitLabIssueSearchResult> {
    return gitlabIssueService.searchGitLabIssues.call(this, input, opts);
  }

  /** @internal */
  async searchGitLabIssuesAcrossProjects(
    input: GitLabIssueSearch,
    callerProfileId?: string,
  ): Promise<GitLabIssueSearchResult> {
    return gitlabIssueService.searchGitLabIssuesAcrossProjects.call(this, input, callerProfileId);
  }

  async getGitLabIssueDetail(
    input: GitLabIssueRef,
    opts: { callerProfileId?: string } = {},
  ): Promise<GitLabIssueDetail> {
    return gitlabIssueService.getGitLabIssueDetail.call(this, input, opts);
  }

  async createGitLabIssue(
    input: GitLabIssueCreate,
    opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
  ) {
    return gitlabIssueService.createGitLabIssue.call(this, input, opts);
  }

  async updateGitLabIssue(
    input: GitLabIssueUpdate,
    opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
  ) {
    return gitlabIssueService.updateGitLabIssue.call(this, input, opts);
  }

  async commentGitLabIssue(
    input: GitLabIssueComment,
    opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
  ) {
    return gitlabIssueService.commentGitLabIssue.call(this, input, opts);
  }

  async uploadGitLabIssueAttachment(
    input: GitLabIssueAttachmentUpload,
    opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
  ): Promise<GitLabIssueAttachmentUploadResult> {
    return gitlabIssueService.uploadGitLabIssueAttachment.call(this, input, opts);
  }

  async setGitLabIssueStatus(
    input: GitLabIssueStatus,
    opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
  ) {
    return gitlabIssueService.setGitLabIssueStatus.call(this, input, opts);
  }

  async listProjectPipelineProjects(
    input: { connectionId: string; search?: string },
    opts: { callerProfileId?: string } = {},
  ) {
    this.setAuditContext({ connectionId: input.connectionId, userInitiated: true });
    const { connection, token } = this.resolveGl(input.connectionId);
    this.assertCallerProfile(connection, opts.callerProfileId);
    const page = await this.gl.listProjects(connection, token, { search: input.search?.trim() || undefined });
    const projects = (page.items as Raw[])
      .filter((project) => project.archived !== true)
      .filter((project) => matchesProjectFilters(String(project.path_with_namespace || ""), connection.projectFilters))
      .map((project) => {
        const permissions = project.permissions || {};
        const access = Math.max(
          Number(permissions.project_access?.access_level || 0),
          Number(permissions.group_access?.access_level || 0),
        );
        return {
          id: Number(project.id),
          name: String(project.name || project.path || ""),
          fullName: String(project.path_with_namespace || ""),
          webUrl: String(project.web_url || ""),
          defaultBranch: String(project.default_branch || ""),
          canWrite: access >= 30,
        };
      })
      .filter((project) => Number.isSafeInteger(project.id) && project.id > 0 && project.fullName);
    return { projects, partial: page.partial };
  }

  async listProjectPipelines(
    input: {
      connectionId: string;
      projectId: number;
      ref?: string;
      status?: string;
      updatedAfter?: string;
      updatedBefore?: string;
    },
    opts: { callerProfileId?: string } = {},
  ) {
    const { connection, token, project } = await this.resolveProjectPipelineScope(
      input.connectionId,
      input.projectId,
      opts.callerProfileId,
    );
    const page = await this.gl.listProjectPipelines(connection, token, input.projectId, {
      ref: input.ref,
      status: input.status,
      updatedAfter: input.updatedAfter,
      updatedBefore: input.updatedBefore,
    });
    return { project: { id: input.projectId, path: String(project.path_with_namespace || "") }, ...page };
  }

  async getProjectPipeline(
    input: { connectionId: string; projectId: number; pipelineId: number },
    opts: { callerProfileId?: string } = {},
  ) {
    const { connection, token } = await this.resolveProjectPipelineScope(
      input.connectionId,
      input.projectId,
      opts.callerProfileId,
    );
    const [pipeline, jobs] = await Promise.all([
      this.gl.getPipeline(connection, token, input.projectId, input.pipelineId),
      this.gl.listPipelineJobs(connection, token, input.projectId, input.pipelineId, { maxPages: 2 }),
    ]);
    if (Number(pipeline.project_id) !== input.projectId || Number(pipeline.id) !== input.pipelineId) {
      throw new Error("GitLab returned a different pipeline than the selected pipeline.");
    }
    return { pipeline, jobs };
  }

  async listProjectPipelineRefs(
    input: { connectionId: string; projectId: number },
    opts: { callerProfileId?: string } = {},
  ) {
    const { connection, token } = await this.resolveProjectPipelineScope(
      input.connectionId,
      input.projectId,
      opts.callerProfileId,
    );
    const [branches, tags] = await Promise.all([
      this.gl.listBranches(connection, token, input.projectId, { maxPages: 2 }),
      this.gl.listTags(connection, token, input.projectId, { maxPages: 2 }),
    ]);
    return {
      refs: [
        ...branches.items.map((row: Raw) => ({
          kind: "branch",
          name: String(row.name || ""),
          sha: String(row.commit?.id || ""),
        })),
        ...tags.items.map((row: Raw) => ({
          kind: "tag",
          name: String(row.name || ""),
          sha: String(row.commit?.id || ""),
        })),
      ].filter((ref) => ref.name && ref.sha),
      partial: branches.partial || tags.partial,
    };
  }

  async readProjectJobLog(
    input: { connectionId: string; projectId: number; pipelineId: number; jobId: number; maxBytes?: number },
    opts: { callerProfileId?: string; signal?: AbortSignal } = {},
  ): Promise<GitLabProjectJobLogResult> {
    const { connection, token } = await this.resolveProjectPipelineScope(
      input.connectionId,
      input.projectId,
      opts.callerProfileId,
    );
    const [pipeline, job] = await Promise.all([
      this.gl.getPipeline(connection, token, input.projectId, input.pipelineId),
      this.gl.getJob(connection, token, input.projectId, input.jobId),
    ]);
    if (
      Number(pipeline.project_id) !== input.projectId ||
      Number(pipeline.id) !== input.pipelineId ||
      Number(job.pipeline?.id) !== input.pipelineId
    ) {
      throw new Error("That job does not belong to the selected GitLab project pipeline.");
    }
    const trace = await this.gl.readJobTrace(connection, token, input.projectId, input.jobId, {
      maxBytes: input.maxBytes ?? GITLAB_JOB_LOG_DEFAULT_MAX_BYTES,
      signal: opts.signal,
      timeoutMs: JOB_LOG_DEADLINE_MS,
      partialOnTimeout: true,
    });
    return {
      text: trace.text,
      truncated: trace.truncated,
      totalBytes: trace.totalBytes,
      jobId: input.jobId,
      projectId: input.projectId,
      pipelineId: input.pipelineId,
      timedOut: trace.timedOut,
    };
  }

  async runProjectPipeline(
    input: { connectionId: string; projectId: number; ref: string; refKind: "branch" | "tag"; expectedSha: string },
    opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
  ) {
    const { connection, token, project } = await this.resolveProjectPipelineScope(
      input.connectionId,
      input.projectId,
      opts.callerProfileId,
    );
    this.assertCanWriteProjectPipelines(project);
    const ref =
      input.refKind === "branch"
        ? await this.gl.getBranch(connection, token, input.projectId, input.ref)
        : await this.gl.getTag(connection, token, input.projectId, input.ref);
    if (String(ref.commit?.id || "").toLowerCase() !== input.expectedSha.toLowerCase())
      throw new Error("The selected branch or tag moved; refresh before starting a pipeline.");
    let opposite: Raw | null = null;
    try {
      opposite =
        input.refKind === "branch"
          ? await this.gl.getTag(connection, token, input.projectId, input.ref)
          : await this.gl.getBranch(connection, token, input.projectId, input.ref);
    } catch (error) {
      if (!isGitLabRequestError(error) || error.status !== 404) throw error;
    }
    if (opposite && String(opposite.commit?.id || "").toLowerCase() !== input.expectedSha.toLowerCase()) {
      throw new Error(
        "A branch and tag share this ref name but point to different commits; GitLab cannot select between them safely.",
      );
    }
    this.assertProjectPipelineScopeUnchanged(
      input.connectionId,
      connection,
      token,
      String(project.path_with_namespace || ""),
    );
    if (opts.assertCurrent) await opts.assertCurrent();
    let pipeline: Raw;
    try {
      pipeline = await this.gl.createProjectPipeline(connection, token, input.projectId, input.ref);
    } catch (error) {
      if (isGitLabRequestError(error) && ["server", "network"].includes(error.kind)) {
        throw new Error(
          "GitLab did not confirm this pipeline start. Inspect the project's pipelines before trying again.",
          { cause: error },
        );
      }
      throw error;
    }
    return { pipeline, confirmedSha: String(pipeline.sha || "").toLowerCase() === input.expectedSha.toLowerCase() };
  }

  async retryProjectPipeline(
    input: { connectionId: string; projectId: number; pipelineId: number; expectedRef: string; expectedSha: string },
    opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
  ) {
    const { connection, token, project } = await this.resolveProjectPipelineScope(
      input.connectionId,
      input.projectId,
      opts.callerProfileId,
    );
    this.assertCanWriteProjectPipelines(project);
    const current = await this.gl.getPipeline(connection, token, input.projectId, input.pipelineId);
    if (Number(current.project_id) !== input.projectId || Number(current.id) !== input.pipelineId) {
      throw new Error("GitLab returned a different pipeline than the selected pipeline.");
    }
    if (String(current.ref || "") !== input.expectedRef)
      throw new Error("The pipeline ref changed; refresh before retrying.");
    if (String(current.sha || "").toLowerCase() !== input.expectedSha.toLowerCase())
      throw new Error("The pipeline commit changed; refresh before retrying.");
    if (!["failed", "canceled"].includes(String(current.status)))
      throw new Error("Only failed or canceled pipelines can be retried.");
    this.assertProjectPipelineScopeUnchanged(
      input.connectionId,
      connection,
      token,
      String(project.path_with_namespace || ""),
    );
    if (opts.assertCurrent) await opts.assertCurrent();
    let result: Raw;
    try {
      result = await this.gl.retryPipeline(connection, token, input.projectId, input.pipelineId);
    } catch (error) {
      if (isGitLabRequestError(error) && ["server", "network"].includes(error.kind)) {
        throw new Error(
          "GitLab did not confirm this pipeline retry. Inspect the project's pipelines before trying again.",
          { cause: error },
        );
      }
      throw error;
    }
    return { pipeline: result };
  }

  async cancelProjectPipeline(
    input: { connectionId: string; projectId: number; pipelineId: number; expectedRef: string; expectedSha: string },
    opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
  ) {
    const { connection, token, project } = await this.resolveProjectPipelineScope(
      input.connectionId,
      input.projectId,
      opts.callerProfileId,
    );
    this.assertCanWriteProjectPipelines(project);
    const current = await this.gl.getPipeline(connection, token, input.projectId, input.pipelineId);
    if (Number(current.project_id) !== input.projectId || Number(current.id) !== input.pipelineId) {
      throw new Error("GitLab returned a different pipeline than the selected pipeline.");
    }
    if (String(current.ref || "") !== input.expectedRef)
      throw new Error("The pipeline ref changed; refresh before canceling.");
    if (String(current.sha || "").toLowerCase() !== input.expectedSha.toLowerCase())
      throw new Error("The pipeline commit changed; refresh before canceling.");
    if (
      !["created", "waiting_for_resource", "preparing", "pending", "running", "scheduled"].includes(
        String(current.status),
      )
    ) {
      throw new Error("That GitLab pipeline is no longer running.");
    }
    this.assertProjectPipelineScopeUnchanged(
      input.connectionId,
      connection,
      token,
      String(project.path_with_namespace || ""),
    );
    if (opts.assertCurrent) await opts.assertCurrent();
    let result: Raw;
    try {
      result = await this.gl.cancelPipeline(connection, token, input.projectId, input.pipelineId);
    } catch (error) {
      if (isGitLabRequestError(error) && ["server", "network"].includes(error.kind)) {
        throw new Error(
          "GitLab did not confirm this pipeline cancellation. Inspect the project's pipelines before trying again.",
          { cause: error },
        );
      }
      throw error;
    }
    return { pipeline: result };
  }

  /**
   * Creates the MR. Reviewers, assignees and labels are not set here: no client (Create MR dialog, Quick Fix, Jira,
   * mobile) offers them, as with GitHub and Azure DevOps, so the MR is created with GitLab's defaults.
   */
  async createPullRequestForWorkspace(input: {
    connectionId: string;
    /** The project that holds the source branch (a fork's own id for a fork MR). */
    projectId: number | string;
    /** The upstream project when the MR crosses projects. */
    targetProjectId?: number | string;
    sourceBranch: string;
    targetBranch: string;
    title: string;
    description?: string;
    isDraft?: boolean;
    removeSourceBranch?: boolean;
    /** Owner profile of the originating workspace — the connection must live in the same profile. */
    workspaceProfileId?: string;
  }): Promise<{
    pullRequestNumber: number;
    iid: number;
    projectId: number;
    /** Path of the project the MR lives in (the target project of a fork MR), from `references.full`; "" when absent. */
    projectPath: string;
    prKey: string;
    url: string;
    title: string;
  }> {
    const { connection, token } = this.resolveGl(input.connectionId);
    this.assertCallerProfile(connection, input.workspaceProfileId);
    this.setAuditContext({ connectionId: input.connectionId, userInitiated: true });
    assertSafeBranchName(input.sourceBranch, "source branch");
    assertSafeBranchName(input.targetBranch, "target branch");
    const title = input.isDraft && !DRAFT_PREFIX.test(input.title) ? `Draft: ${input.title}` : input.title;
    const created: Raw = await this.gl.createMergeRequest(connection, token, Number(input.projectId), {
      sourceBranch: input.sourceBranch,
      targetBranch: input.targetBranch,
      title,
      description: input.description,
      ...(input.targetProjectId && Number(input.targetProjectId) !== Number(input.projectId)
        ? { targetProjectId: Number(input.targetProjectId) }
        : {}),
      removeSourceBranch: input.removeSourceBranch,
    });
    const mrProject = Number(created.project_id);
    const mrIid = Number(created.iid);
    return {
      pullRequestNumber: mrIid,
      iid: mrIid,
      projectId: mrProject,
      projectPath: String(created.references?.full || "").replace(/!\d+$/u, ""),
      prKey: createPullRequestKey(connection.id, mrProject, mrIid),
      url: String(created.web_url || ""),
      title: String(created.title || input.title),
    };
  }

  // ---------------------------------------------------------------------------
  // Quick Fix — new branch workflow
  // ---------------------------------------------------------------------------

  async listQuickFixRepositories(connectionId: string, search = "") {
    return (await this.listQuickFixRepositoryPage(connectionId, search)).repositories;
  }

  /**
   * Like {@link listQuickFixRepositories}, plus `partial`: GitLab had more projects than were read, so the list is
   * cut (the caller says so and offers a narrower search).
   */
  async listQuickFixRepositoryPage(
    connectionId: string,
    search = "",
  ): Promise<{
    repositories: Array<{
      id: number;
      projectId: number;
      name: string;
      fullName: string;
      owner: string;
      remoteUrl: string;
      defaultBranch: string;
    }>;
    partial: boolean;
  }> {
    this.setAuditContext({ connectionId, userInitiated: true });
    const { connection, token } = this.resolveGl(connectionId);
    const term = search.trim();
    const [result, direct] = await Promise.all([
      this.gl.listProjects(connection, token, { search: term || undefined }),
      // A full path names exactly one project: resolve it directly (a path search alone can miss it).
      term.split("/").length > 1 && term.split("/").every((part) => /^[\w.-]+$/u.test(part))
        ? this.gl.getProject(connection, token, term).catch((error) => {
            // Best effort on top of the list request, which reports real failures itself.
            this.log.debug("direct project lookup by path failed", { err: errorText(error) });
            return null;
          })
        : Promise.resolve(null),
    ]);
    const items = result.items as Raw[];
    const canPush = (project: Raw) => {
      const levels = [
        project.permissions?.project_access?.access_level,
        project.permissions?.group_access?.access_level,
      ];
      return levels.some((level) => Number(level) >= 30);
    };
    if (direct && canPush(direct) && !items.some((project) => Number(project.id) === Number(direct.id))) {
      items.unshift(direct);
    }
    const scopes = connectionGitAuthScopes(connection, "gitlab");
    const repositories = items
      .filter((project) => matchesProjectFilters(String(project.path_with_namespace || ""), connection.projectFilters))
      .filter((project) => project.archived !== true)
      .map((project) => {
        const fullName = String(project.path_with_namespace || "");
        const remoteUrl = buildRepositoryRemoteUrl(project, connection.hostUrl);
        return {
          id: Number(project.id),
          projectId: Number(project.id),
          name: String(project.name || project.path || ""),
          fullName,
          owner: fullName.includes("/") ? fullName.slice(0, fullName.lastIndexOf("/")) : "",
          remoteUrl,
          defaultBranch: String(project.default_branch || "main"),
        };
      })
      .filter((repo) => {
        try {
          return Boolean(repo.remoteUrl) && scopes.includes(new URL(repo.remoteUrl).origin);
        } catch {
          return false;
        }
      });
    return { repositories, partial: result.partial === true };
  }

  async listQuickFixBranches(connectionId: string, projectId: number | string): Promise<string[]> {
    return this.listRemoteBranches(connectionId, projectId);
  }

  async openQuickFixWorkspace({
    state,
    connectionId,
    projectId,
    baseBranch,
    newBranchName,
    callerProfileId = "",
    initialCommit = false,
    gitLabIssueRef,
    assertIssueCurrent,
  }: OpenQuickFixWorkspaceOptions): Promise<{
    workspace: Record<string, unknown>;
    parentWorkspaceId: string;
  }> {
    assertSafeBranchName(baseBranch, "base branch");
    assertSafeBranchName(newBranchName, "new branch name");
    const { connection, token } = this.resolveGl(connectionId);
    this.assertCallerProfile(connection, callerProfileId);
    this.setAuditContext({ connectionId, userInitiated: true });
    // The clone URL comes from GitLab, never from the caller.
    const project = await this.gl.getProject(connection, token, Number(projectId));
    const remoteUrl = buildRepositoryRemoteUrl(project, connection.hostUrl);
    this.assertCloneUrlInScope(remoteUrl, connection);
    const numericId = Number(project.id);
    const fullName = String(project.path_with_namespace || "");
    let issueSource: GitLabIssueWorkspaceSource | undefined;
    if (gitLabIssueRef) {
      if (gitLabIssueRef.connectionId !== connectionId || Number(gitLabIssueRef.projectId) !== numericId) {
        throw new Error("The GitLab issue reference must match the selected connection and project.");
      }
      if (!matchesProjectFilters(fullName, connection.projectFilters)) {
        throw new Error("That GitLab project is outside this connection's configured project scope.");
      }
      const rawIssue = await this.gl.getProjectIssue(connection, token, numericId, gitLabIssueRef.iid);
      const linkedIssue = this.gitLabIssue(rawIssue, connectionId, project);
      if (linkedIssue.iid !== gitLabIssueRef.iid || linkedIssue.updatedAt !== gitLabIssueRef.expectedUpdatedAt) {
        throw new Error(
          "This GitLab issue changed after you selected it. Reload the issue before starting development.",
        );
      }
      if (parseGitLabIssueReference(linkedIssue.webUrl, connection.hostUrl, fullName) !== gitLabIssueRef.iid) {
        throw new Error("GitLab returned an issue URL outside the selected project.");
      }
      issueSource = await this.buildGitLabIssueWorkspaceSource(connection, token, linkedIssue);
      this.assertProjectIssueScopeUnchanged(connectionId, connection, token, fullName);
      await assertIssueCurrent?.();
    }
    const owner = fullName.includes("/") ? fullName.slice(0, fullName.lastIndexOf("/")) : "";
    const result = await this.openQuickFixWorkspaceCore(
      { state: state as any, connectionId, baseBranch, newBranchName, callerProfileId },
      {
        prepareQuickFixCheckout: async ({ connection: conn, token: tok, reviewRoot }) => {
          if (gitLabIssueRef) {
            const latestRawIssue = await this.gl.getProjectIssue(conn, tok, numericId, gitLabIssueRef.iid);
            const latestIssue = this.gitLabIssue(latestRawIssue, connectionId, project);
            if (
              latestIssue.iid !== gitLabIssueRef.iid ||
              latestIssue.updatedAt !== gitLabIssueRef.expectedUpdatedAt ||
              latestIssue.webUrl !== issueSource?.webUrl
            ) {
              throw new Error(
                "This GitLab issue changed while development was being prepared. Reload it before continuing.",
              );
            }
            this.assertProjectIssueScopeUnchanged(connectionId, connection, token, fullName);
            await assertIssueCurrent?.();
          }
          return this.prepareQuickFixCheckout({
            connection: conn,
            token: tok,
            reviewRoot,
            baseBranch,
            newBranchName,
            initialCommit,
            repoPathSegment: `${numericId}-${String(project.path || "project")}`,
            remoteUrl,
            ensureCacheRepo: () =>
              this.ensureCacheRepo({
                connection: conn,
                token: tok,
                projectId: numericId,
                projectPath: fullName,
                remoteUrl,
                reviewRoot,
              }),
          });
        },
        buildQuickFixMetadata: ({ checkout, parentWorkspaceId }) => ({
          review: {
            provider: "gitlab",
            prKey: "",
            connectionId,
            hostUrl: connection.hostUrl,
            parentWorkspaceId,
            repository: {
              id: String(numericId),
              owner,
              name: String(project.path || ""),
              fullName,
              remoteUrl,
              projectId: numericId,
            },
            pullRequest: null,
            role: "author",
            checkout: { mode: "managed-worktree", rootPath: checkout.rootPath, cacheRepoPath: checkout.cacheRepoPath },
          },
          quickfix: {
            connectionId,
            projectName: owner,
            repositoryId: String(numericId),
            repositoryName: fullName,
            remoteUrl,
            baseBranch,
            parentWorkspaceId,
            branchName: newBranchName,
            ...(initialCommit && { initialCommit: true }),
            ...(issueSource ? { gitlabIssueSource: issueSource } : {}),
          },
        }),
      },
    );
    result.workspace.connectionId = connectionId;
    return result as { workspace: Record<string, unknown>; parentWorkspaceId: string };
  }

  // ---------------------------------------------------------------------------
  // Remote → connection / project / MR reference
  // ---------------------------------------------------------------------------

  /** Enabled connections of the profile (profile filter FIRST), from the given list or the last sync's snapshot. */
  private connectionsForProfile(profileId: string | undefined, connections?: Raw[]): GitLabManagerConnection[] {
    const source = (connections || (this.snapshot.connections as unknown as Raw[]) || []) as Raw[];
    return source
      .filter((c) => c.enabled !== false && (c.profileId || "default") === (profileId || "default"))
      .map((c) => this.apiConnection(c));
  }

  /** The profile's connection whose host (and relative-URL prefix) the remote belongs to, or null. */
  findConnectionForRemote(
    remoteUrl: string,
    profileId: string,
    connections?: Raw[],
  ): { connection: GitLabManagerConnection; path: string } | null {
    const matches: Array<{ connection: GitLabManagerConnection; path: string }> = [];
    for (const connection of this.connectionsForProfile(profileId, connections)) {
      const remote = parseGitLabRemote(remoteUrl, connection);
      if (remote) matches.push({ connection, path: remote.path });
    }
    if (matches.length <= 1) return matches[0] ?? null;
    // Several connections on one host: prefer the one whose filters cover the project, else the first by id.
    return (
      matches.find(
        (m) => matchesProjectFilters(m.path, m.connection.projectFilters) && m.connection.projectFilters?.length,
      ) ?? [...matches].sort((a, b) => a.connection.id.localeCompare(b.connection.id))[0]
    );
  }

  /** Remote URL → numeric project id (`GET /projects/:encodedPath`). */
  async resolveProject(
    remoteUrl: string,
    scope: { connectionId?: string; profileId?: string; connections?: Raw[] } = {},
  ): Promise<{
    connectionId: string;
    projectId: number;
    projectPath: string;
    defaultBranch: string;
    webUrl: string;
    remoteUrl: string;
  }> {
    let connection: GitLabManagerConnection;
    let projectPath: string;
    if (scope.connectionId) {
      const resolved = this.resolveGl(scope.connectionId);
      this.assertCallerProfile(resolved.connection, scope.profileId);
      const remote = parseGitLabRemote(remoteUrl, resolved.connection);
      if (!remote) throw new Error("That remote does not belong to this GitLab connection.");
      connection = resolved.connection;
      projectPath = remote.path;
    } else {
      const found = this.findConnectionForRemote(remoteUrl, scope.profileId || "default", scope.connections);
      if (!found) throw new Error("No GitLab connection in this profile matches that remote.");
      connection = found.connection;
      projectPath = found.path;
    }
    const { token } = this.resolveGl(connection.id);
    this.setAuditContext({ connectionId: connection.id, userInitiated: true });
    const project = await this.gl.getProject(connection, token, projectPath);
    this.rememberProjectPath(connection.id, project.id, project.path_with_namespace || projectPath);
    return {
      connectionId: connection.id,
      projectId: Number(project.id),
      projectPath: String(project.path_with_namespace || projectPath),
      defaultBranch: String(project.default_branch || ""),
      webUrl: String(project.web_url || ""),
      remoteUrl: buildRepositoryRemoteUrl(project, connection.hostUrl),
    };
  }

  /**
   * Resolves `https://host/group/project/-/merge_requests/12` or `group/project!12` to a prKey. The host of a URL is
   * checked against the profile's connections; with several candidates and no `connectionId` it is an error, not a
   * guess. An MR that does not exist (or that the token cannot see) is an error. The found MR is seeded into the
   * snapshot so the detail can be opened.
   */
  async resolveMergeRequestByReference(
    scope: { connectionId?: string; profileId?: string; connections?: Raw[] },
    reference: string,
  ): Promise<{
    prKey: string;
    connectionId: string;
    projectId: number;
    iid: number;
    webUrl: string;
    followed: boolean;
  }> {
    const text = String(reference || "").trim();
    let candidates: GitLabManagerConnection[];
    if (scope.connectionId) {
      const { connection } = this.resolveGl(scope.connectionId);
      this.assertCallerProfile(connection, scope.profileId);
      candidates = [connection];
    } else {
      candidates = this.connectionsForProfile(scope.profileId, scope.connections);
    }

    let projectPath: string;
    let iid: number;
    const bang = /^([^\s!]+\/[^\s!]+)!(\d+)$/.exec(text);
    if (bang) {
      projectPath = bang[1].replace(/^\/+|\/+$/g, "");
      iid = Number(bang[2]);
    } else {
      let url: URL;
      try {
        url = new URL(text);
      } catch {
        throw new Error('Enter a merge request URL or a reference like "group/project!12".');
      }
      const matched = candidates.filter((connection) => {
        const host = parseGitLabHostUrl(connection.hostUrl);
        return (
          Boolean(host) &&
          url.origin === host!.origin &&
          (url.pathname === host!.pathPrefix || url.pathname.startsWith(`${host!.pathPrefix}/`))
        );
      });
      if (matched.length === 0)
        throw new Error("That merge request is not on a GitLab host connected in this profile.");
      candidates = matched;
      const host = parseGitLabHostUrl(matched[0].hostUrl)!;
      const rest = url.pathname.slice(host.pathPrefix.length);
      const marker = rest.indexOf("/-/merge_requests/");
      const tail = marker >= 0 ? /^(\d+)(?:\/|$)/.exec(rest.slice(marker + "/-/merge_requests/".length)) : null;
      if (!tail) throw new Error("That URL is not a GitLab merge request URL.");
      const rawPath = rest.slice(0, marker);
      try {
        projectPath = decodeURIComponent(rawPath).replace(/^\/+|\/+$/g, "");
      } catch {
        projectPath = rawPath.replace(/^\/+|\/+$/g, "");
      }
      iid = Number(tail[1]);
    }
    if (!projectPath || !Number.isSafeInteger(iid) || iid < 1)
      throw new Error("That is not a valid merge request reference.");
    if (candidates.length === 0) throw new Error("No GitLab connection is available in this profile.");
    if (candidates.length > 1)
      throw new Error("Several GitLab connections match this reference; choose the connection first.");

    const connection = candidates[0];
    const { token } = this.resolveGl(connection.id);
    this.setAuditContext({ connectionId: connection.id, userInitiated: true });
    let project: Raw;
    let mr: Raw;
    try {
      project = await this.gl.getProject(connection, token, projectPath);
      this.rememberProjectPath(connection.id, project.id, project.path_with_namespace || projectPath);
      mr = await this.gl.getMergeRequest(connection, token, Number(project.id), iid);
    } catch (error) {
      if (isGitLabRequestError(error) && error.kind === "not-found") {
        throw new Error(`Merge request ${projectPath}!${iid} was not found (or this token cannot see it).`, {
          cause: error,
        });
      }
      throw error;
    }
    const identity = await this.currentIdentity(connection, token).catch(() => null);
    const { summary } = buildPullRequestSummary(
      {
        ...connection,
        currentUserId: connection.currentUserId || identity?.id,
        currentUserLogin: connection.currentUserLogin || identity?.login,
      },
      mr,
      { project },
    );
    this.seedPullRequestSummary(summary.prKey, summary as any);
    return {
      prKey: summary.prKey,
      connectionId: connection.id,
      projectId: Number(project.id),
      iid,
      webUrl: String(mr.web_url || ""),
      followed: Boolean(identity && this.isMergeRequestFollowed(connection, summary.prKey, identity)),
    };
  }

  /** Search the caller's connected GitLab host, honoring its project filters before returning rows. */
  async searchMergeRequests(
    connectionId: string,
    query: string,
    state: "all" | "opened" | "closed" | "merged" = "all",
    callerProfileId = "default",
    page = 1,
    filters: Pick<GitLabMergeRequestSearchRequest, "draft" | "author" | "label" | "head" | "base"> = {},
  ) {
    const { connection, token } = this.resolveGl(connectionId);
    this.assertCallerProfile(connection, callerProfileId);
    this.setAuditContext({ connectionId, userInitiated: true });
    const result = await this.gl.listMergeRequests(connection, token, {
      scope: "all",
      state,
      search: query,
      in: "title",
      ...(filters.author && { authorUsername: filters.author }),
      ...(filters.label && { labels: filters.label }),
      ...(filters.head && { sourceBranch: filters.head }),
      ...(filters.base && { targetBranch: filters.base }),
      ...(filters.draft !== undefined && { wip: filters.draft ? "yes" : "no" }),
      maxPages: 1,
      page,
      perPage: 30,
    });
    const items = (result.items as Raw[]).flatMap((mr) => {
      const projectId = Number(mr.project_id);
      const iid = Number(mr.iid);
      const projectPath = projectPathOf(mr);
      const mappedState = mrStateToPrState(mr.state);
      if (
        !Number.isSafeInteger(projectId) ||
        projectId < 1 ||
        !Number.isSafeInteger(iid) ||
        iid < 1 ||
        !projectPath ||
        !matchesProjectFilters(projectPath, connection.projectFilters) ||
        !mappedState
      ) {
        return [];
      }
      const webUrl = String(mr.web_url || "");
      if (!webUrl) return [];
      return [
        {
          prKey: createPullRequestKey(connection.id, projectId, iid),
          projectId,
          projectPath,
          iid,
          title: String(mr.title || `MR !${iid}`),
          state: mappedState,
          draft: mr.draft === true || mr.work_in_progress === true,
          webUrl,
          ...(typeof mr.sha === "string" && { headSha: mr.sha }),
          ...(typeof mr.updated_at === "string" && { updatedAt: mr.updated_at }),
        },
      ];
    });
    return { items, partial: result.partial, ...(result.nextPage && { nextPage: result.nextPage }) };
  }

  private isMergeRequestFollowed(
    connection: GitLabManagerConnection,
    prKey: string,
    identity: { id: string; login: string },
  ): boolean {
    const parsed = parseGitLabPrKey(prKey);
    const tracked = this.reviewStore.getTrackedPullRequest(prKey);
    const followed = tracked?.gitlabFollow as FollowedGitLabMergeRequest | undefined;
    return Boolean(
      parsed &&
      parsed.connectionId === connection.id &&
      tracked?.connectionId === connection.id &&
      followed?.projectId === parsed.projectId &&
      followed?.iid === parsed.iid &&
      matchesFollowedGitLabScope(followed, connection, identity),
    );
  }

  async setMergeRequestFollow(
    prKey: string,
    follow: boolean,
    opts: { callerProfileId: string; assertCurrent?: () => void },
  ): Promise<{ followed: boolean }> {
    if (!follow) {
      opts.assertCurrent?.();
      assertPrKeyBelongsToProvider("gitlab", prKey);
      const parsed = parseGitLabPrKey(prKey);
      if (!parsed) throw new Error(`"${prKey}" is not a GitLab merge request key.`);
      const found = this.findConnection(parsed.connectionId);
      if (!found) throw new Error(this.connectionNotFoundMessage);
      const connection = this.apiConnection(found);
      this.assertCallerProfile(connection, opts.callerProfileId);
      const host = parseGitLabHostUrl(connection.hostUrl || GITLAB_DEFAULT_HOST_URL);
      const followed = this.reviewStore.getTrackedPullRequest(prKey)?.gitlabFollow as
        FollowedGitLabMergeRequest | undefined;
      if (!followed) return { followed: false };
      const configuredUserId = String(found.userId || found.currentUserId || "");
      if (
        !host ||
        followed.host !== host.hostUrl ||
        followed.profileId !== (connection.profileId || "default") ||
        followed.projectId !== parsed.projectId ||
        followed.iid !== parsed.iid ||
        !configuredUserId ||
        followed.userId !== configuredUserId ||
        !matchesProjectFilters(followed.projectPath, connection.projectFilters)
      ) {
        throw new Error("The saved GitLab follow belongs to a different host, profile, account or merge request.");
      }
      await this.reviewStore.upsertTrackedPullRequest(
        prKey,
        { gitlabFollow: null, gitlabFollowBaseline: null, gitlabFollowState: null },
        (current) => {
          opts.assertCurrent?.();
          if (current?.gitlabFollow !== followed) {
            throw new Error("The followed GitLab merge request changed. Open the merge request again.");
          }
        },
      );
      return { followed: false };
    }
    const ref = this.resolveMr(prKey, opts);
    const [mr, identity] = await Promise.all([
      this.gl.getMergeRequest(ref.connection, ref.token, ref.projectId, ref.iid),
      this.currentIdentity(ref.connection, ref.token),
    ]);
    opts.assertCurrent?.();
    if (
      Number(mr.project_id) !== ref.projectId ||
      Number(mr.iid) !== ref.iid ||
      !matchesProjectFilters(projectPathOf(mr), ref.connection.projectFilters)
    ) {
      throw new Error("The merge request is outside the configured GitLab scope.");
    }
    const current = this.reviewStore.getTrackedPullRequest(prKey);
    const existing = current?.gitlabFollow as FollowedGitLabMergeRequest | undefined;
    const existingMatches = this.isMergeRequestFollowed(ref.connection, prKey, identity);
    if (mr.state !== "opened") throw new Error("Only open GitLab merge requests can be followed.");
    if (existingMatches) return { followed: true };
    const host = parseGitLabHostUrl(ref.connection.hostUrl || GITLAB_DEFAULT_HOST_URL);
    if (!host || !identity.id || !identity.login) throw new Error("GitLab did not confirm the account identity.");
    const next: FollowedGitLabMergeRequest = {
      host: host.hostUrl,
      profileId: ref.connection.profileId || "default",
      userId: String(identity.id),
      login: String(identity.login).toLowerCase(),
      projectId: ref.projectId,
      projectPath: projectPathOf(mr),
      iid: ref.iid,
      generation: randomUUID(),
    };
    if (!matchesFollowedGitLabScope(next, ref.connection, identity)) {
      throw new Error("The merge request is outside the configured GitLab account scope.");
    }
    await this.reviewStore.upsertTrackedPullRequest(
      prKey,
      { connectionId: ref.connection.id, gitlabFollow: next, gitlabFollowBaseline: null, gitlabFollowState: null },
      (latest) => {
        opts.assertCurrent?.();
        if (latest?.gitlabFollow !== existing) {
          throw new Error("The followed GitLab merge request changed. Open the merge request again.");
        }
      },
    );
    return { followed: true };
  }
}

export {
  GITLAB_REVIEW_COLOR,
  GITLAB_REVIEW_ICON,
  getDefaultReviewRoot,
  createPullRequestKey,
  normalizeConnectionInput,
  normalizeRemoteUrl,
  normalizeReviewRoot,
  shortPathKey,
} from "./gitlab-utils.js";
