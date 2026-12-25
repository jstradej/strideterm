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
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { AutomationPrReference } from "./automations/automation-pr-closure.js";
import type { GitLabMergeRequestSearchRequest } from "../shared/gitlab-merge-request-discovery.js";
import { type GitLabIssueCursor, type GitLabIssuePollTarget } from "./automations/gitlab-issue-polling.js";
import type { AutomationEvent } from "../shared/automation-events.js";
import { execFileText } from "./process-utils.js";
import { assertPrKeyBelongsToProvider } from "./shared/provider-utils.js";
import { createGitLabApi, isGitLabRequestError, type GitLabApi } from "./gitlab-api.js";
import {
  isAmbiguousSendError,
  publishReviewDrafts,
  type GitLabPublishResult,
  type PublishReviewDraftsInput,
} from "./gitlab-publish.js";
import { BaseProviderManager } from "./shared/base-manager.js";
import { carryOverSourceBaseline, managedReviewBranchAlias } from "../shared/review-source-identity.js";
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
  ReviewPrCheck,
} from "../shared/review-pr-actions.js";
import type {
  GitLabCheckItem,
  GitLabCommentInput,
  GitLabDraftAnchor,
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
  GitLabIssueNote,
  GitLabIssueProject,
  GitLabIssueProjects,
  GitLabIssueAssignees,
  GitLabIssueRef,
  GitLabIssueSearch,
  GitLabIssueSearchResult,
  GitLabIssueStatus,
  GitLabIssueUpdate,
  GitLabIssueWorkspaceLinkRequest,
} from "../shared/gitlab-issues.js";
import { gitLabIssueAttachmentMaxBytes } from "../shared/gitlab-issues.js";
import { parseGitLabIssueReference, parseGitLabIssueTarget } from "../shared/gitlab-issues.js";
import { isGitLabDraftAnchor } from "../shared/review-draft-anchor.js";
import { matchesGitLabProjectFilters as matchesProjectFilters, parseGitLabHostUrl } from "../shared/gitlab-host.js";
import { connectionGitAuthScopes, GITLAB_GIT_LOGIN } from "./shared/git-auth-utils.js";
import { toGitLabAuditEntry } from "./gitlab-audit-log-store.js";
import {
  buildCheckItems,
  buildCheckSummary,
  buildPullRequestSummary,
  findWorkspaceForPullRequest,
} from "./gitlab-pr-summary.js";
import {
  anchorMatchesDiffRefs,
  buildRangeFallbackBody,
  diffRefsFromVersion,
  hasDiffRefs,
  positionForGitLabAnchor,
  resolveInlineAnchor,
  type GitLabApiDiffFile,
  type InlineAnchorInput,
  type ResolvedAnchor,
} from "./gitlab-anchor.js";
import {
  GITLAB_REVIEW_ICON,
  GITLAB_REVIEW_COLOR,
  GITLAB_DEFAULT_HOST_URL,
  getDefaultReviewRoot,
  clone,
  normalizeReviewRoot,
  createPullRequestKey,
  parseGitLabPrKey,
  parseGitLabRemote,
  gitlabSupportsInlineRanges,
  normalizeMergeReadiness,
  buildRepositoryRemoteUrl,
  formatReviewWorkspaceError,
  shortPathKey,
} from "./gitlab-utils.js";
import { reviewPrActionSnapshotFingerprint } from "./shared/review-pr-action-fingerprint.js";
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

  async ensureCacheRepo({
    connection,
    token,
    projectId,
    projectPath,
    remoteUrl,
    reviewRoot,
  }: {
    connection: { id: string; [key: string]: unknown };
    token: string;
    projectId: number | string;
    projectPath?: string;
    remoteUrl: string;
    reviewRoot: string;
  }): Promise<string> {
    return this.ensureCacheRepoAt({
      connectionId: connection.id,
      repoIdentifier: String(projectId),
      repoLabel: projectPath || String(projectId),
      remoteUrl,
      reviewRoot: normalizeReviewRoot(reviewRoot),
      token,
      filterBlobs: false,
    });
  }

  async prepareManagedReviewCheckout({
    summary,
    connection: rawConnection,
    token,
    reviewRoot,
    isolatedId,
  }: {
    summary: Record<string, any>;
    connection: Raw;
    token: string;
    reviewRoot: string;
    isolatedId?: string;
  }): Promise<{ mode: string; rootPath: string; cacheRepoPath: string; sourceBranch: string; targetBranch: string }> {
    try {
      const connection = this.apiConnection(rawConnection);
      const projectId = Number(summary.projectId ?? summary.repository?.projectId);
      const iid = Number(summary.iid ?? summary.pullRequest?.iid);
      if (!projectId || !iid) throw new Error("Merge request identity is incomplete.");
      const remoteUrl =
        (summary.repository?.remoteUrl as string) ||
        buildRepositoryRemoteUrl({ path_with_namespace: summary.projectPath }, connection.hostUrl);
      if (!remoteUrl) throw new Error("Merge request project clone URL is missing.");
      this.assertCloneUrlInScope(remoteUrl, connection);
      const sourceBranch = String(summary.pullRequest?.sourceRefName || "");
      const targetBranch = String(summary.pullRequest?.targetRefName || "");
      if (!sourceBranch) throw new Error("Merge request source branch is missing.");
      if (!targetBranch) throw new Error("Merge request target branch is missing.");
      assertSafeBranchName(sourceBranch, "source branch");
      assertSafeBranchName(targetBranch, "target branch");

      const cacheRepoPath = await this.ensureCacheRepo({
        connection,
        token,
        projectId,
        projectPath: summary.projectPath,
        remoteUrl,
        reviewRoot,
      });
      // An iid is per project, so the project id is part of the directory.
      const suffix = isolatedId ? `-review-${isolatedId}` : "";
      const worktreePath = path.join(
        normalizeReviewRoot(reviewRoot),
        "reviews",
        shortPathKey(connection.id, "connection"),
        `mr-${projectId}-${iid}${suffix}`,
      );
      const localBranch = `${managedReviewBranchAlias(iid, sourceBranch, "gitlab")}${suffix}`;
      const isFork = Number(summary.sourceProjectId) !== Number(summary.targetProjectId);
      const auth = { token, authUrl: remoteUrl };

      let worktreeSource = sourceBranch;
      const refspecs = [`+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`];
      if (!isFork) {
        refspecs.unshift(`+refs/heads/${sourceBranch}:refs/remotes/origin/${sourceBranch}`);
      } else {
        // A fork's branch may share a name with a target branch, so it lands under a private ref name. The fork's own
        // URL is the primary source; the target project's MR head ref is the fallback when the fork is not readable.
        worktreeSource = `merge-requests/${iid}/head`;
        const privateRef = `refs/remotes/origin/${worktreeSource}`;
        const sourceUrl = String(summary.sourceRepository?.remoteUrl || "");
        await this.reviewGitLocks.withCommon(path.join(cacheRepoPath, ".git"), async () => {
          let fetched = false;
          if (sourceUrl) {
            try {
              this.assertCloneUrlInScope(sourceUrl, connection);
              await this.runGit(cacheRepoPath, ["fetch", sourceUrl, `+refs/heads/${sourceBranch}:${privateRef}`], {
                token,
                authUrl: sourceUrl,
              });
              fetched = true;
            } catch (error) {
              this.log.warn("fork source fetch failed; falling back to the merge request head ref", {
                prKey: summary.prKey,
                err: errorText(error),
              });
            }
          }
          if (!fetched) {
            await this.runGit(
              cacheRepoPath,
              ["fetch", "origin", `+refs/merge-requests/${iid}/head:${privateRef}`],
              auth,
            );
          }
        });
      }

      await this.ensureManagedWorktree({
        cacheRepoPath,
        worktreePath,
        localBranch,
        sourceBranch: worktreeSource,
        expectedSourceSha: summary.headSha || summary.pullRequest?.headSha,
        fetchRefspecs: refspecs,
        remoteUrl,
        token,
      });
      return { mode: "managed-worktree", rootPath: worktreePath, cacheRepoPath, sourceBranch, targetBranch };
    } catch (error) {
      const friendlyMessage = formatReviewWorkspaceError(error, reviewRoot);
      if (friendlyMessage) throw new Error(friendlyMessage, { cause: error });
      throw error;
    }
  }

  buildReviewMetadata(
    summary: Record<string, unknown>,
    checkout: Record<string, unknown>,
    extra: { parentWorkspaceId?: string; previousReview?: Partial<ReviewInfo> | null } = {},
  ): Record<string, unknown> {
    const review = {
      provider: "gitlab",
      prKey: summary.prKey,
      connectionId: summary.connectionId,
      hostUrl: summary.hostUrl,
      parentWorkspaceId: extra.parentWorkspaceId || "",
      repository: clone(summary.repository as Record<string, unknown>),
      sourceRepository: summary.sourceRepository ? clone(summary.sourceRepository as Record<string, unknown>) : null,
      pullRequest: clone(summary.pullRequest as Record<string, unknown>),
      role: summary.role,
      checkout: {
        mode: checkout.mode || "managed-worktree",
        rootPath: checkout.rootPath,
        cacheRepoPath: checkout.cacheRepoPath || "",
      },
    };
    const sourceBaselineSha = carryOverSourceBaseline(extra.previousReview, review as unknown as Partial<ReviewInfo>);
    return sourceBaselineSha ? { ...review, sourceBaselineSha } : review;
  }

  async openReviewWorkspace({
    state,
    prKey,
    workspaceId = "",
    callerProfileId = "",
    forceReview = false,
    isolated = false,
  }: OpenReviewWorkspaceOptions): Promise<{
    workspace: Record<string, unknown>;
    created: boolean;
    attached: boolean;
  }> {
    assertPrKeyBelongsToProvider("gitlab", prKey);
    // The key names its connection: refuse a caller of another profile before the detail load spends API calls and
    // writes the snapshot and bridge for it.
    this.resolveMr(prKey, { callerProfileId });
    return this.openReviewWorkspaceCore(
      { state: state as any, prKey, workspaceId, callerProfileId, forceReview, isolated },
      {
        ensurePullRequestDetail: (key, opts) => this.ensurePullRequestDetail(key, opts),
        prepareManagedReviewCheckout: (opts) => this.prepareManagedReviewCheckout(opts as any),
        buildReviewMetadata: (summary, checkout, extra) =>
          this.buildReviewMetadata(summary as Record<string, unknown>, checkout as Record<string, unknown>, extra),
        formatPrLabel: (summary) => `${summary.repository.fullName} !${summary.pullRequest.iid}`,
        findWorkspaceForPullRequest: (workspaces, key) => findWorkspaceForPullRequest(workspaces as any, key),
      },
    ) as any;
  }

  // ---------------------------------------------------------------------------
  // Write actions
  // ---------------------------------------------------------------------------

  /**
   * The newest diff version. After a push GitLab computes versions asynchronously, so `versions[0]` can still be the
   * old one while the MR already points at a new head: `behind` is then true and no anchor may be made or accepted.
   */
  private async newestVersion(connection: GitLabManagerConnection, token: string, projectId: number, iid: number) {
    const [mr, versions] = await Promise.all([
      this.gl.getMergeRequest(connection, token, projectId, iid),
      this.gl.listVersions(connection, token, projectId, iid),
    ]);
    const newest = versions[0] as Raw | undefined;
    const refs = diffRefsFromVersion(newest);
    const behind = Boolean(mr?.sha) && hasDiffRefs(refs) && refs.headSha !== String(mr.sha);
    return { newest, refs, behind };
  }

  /** Verifies an inline pick against the newest version's diff and returns the anchor the bridge stores (the backend supplies the SHAs). */
  async resolveInlineAnchor(
    prKey: string,
    input: InlineAnchorInput,
    opts: { callerProfileId?: string } = {},
  ): Promise<ResolvedAnchor> {
    const { connection, token, projectId, iid } = this.resolveMr(prKey, opts);
    const { newest, refs, behind } = await this.newestVersion(connection, token, projectId, iid);
    if (!newest || !hasDiffRefs(refs) || behind) return resolveInlineAnchor({ input, diffRefs: null, files: [] });
    const version = await this.gl.getVersion(connection, token, projectId, iid, newest.id);
    return resolveInlineAnchor({
      input,
      diffRefs: refs,
      files: (version?.diffs || []) as GitLabApiDiffFile[],
      supportsRange: gitlabSupportsInlineRanges(connection.server?.version),
    });
  }

  /**
   * Pins an agent's `filePath:lineNumber` (new side) to the newest diff version, for a draft the review bridge
   * creates for a GitLab merge request (the renderer's own pick goes through `resolveInlineAnchor`).
   */
  async resolveAgentDraftAnchor(
    prKey: string,
    input: { filePath: string; lineNumber: number },
    opts: { callerProfileId?: string } = {},
  ): Promise<ResolvedAnchor> {
    return this.resolveInlineAnchor(
      prKey,
      { oldPath: input.filePath, newPath: input.filePath, side: "right", newLine: input.lineNumber },
      opts,
    );
  }

  async addPullRequestComment(
    input: GitLabCommentInput & { callerProfileId?: string; anchor?: unknown },
  ): Promise<GitLabCommentResult> {
    const { prKey } = input;
    const text = String(input.body ?? "");
    if (!text.trim()) throw new Error("The comment is empty.");
    const ref = this.resolveMr(prKey, input);
    const { connection, token, projectId, iid } = ref;

    let result: Raw;
    if (input.kind === "reply") {
      if (!input.discussionId) throw new Error("A reply needs the discussion it belongs to.");
      result = await this.gl.replyToDiscussion(connection, token, projectId, iid, input.discussionId, text);
      this.invalidate(prKey);
      return { discussionId: String(input.discussionId), noteId: String(result?.id ?? "") };
    }
    if (input.kind === "general") {
      result = await this.gl.createDiscussion(connection, token, projectId, iid, { body: text });
    } else if (input.kind === "inline") {
      const { newest, refs, behind } = await this.newestVersion(connection, token, projectId, iid);
      if (!newest || !hasDiffRefs(refs) || behind) {
        throw new Error("GitLab is still preparing the diff; try again in a moment.");
      }
      let body = text;
      let anchor: GitLabDraftAnchor;
      let files: GitLabApiDiffFile[] = [];
      if (isGitLabDraftAnchor(input.anchor)) {
        // A draft anchor names the version it was made on; a newer version means the line may have moved.
        if (!anchorMatchesDiffRefs(input.anchor, refs)) {
          throw new Error(
            "The merge request changed since this comment was anchored (new commits). Re-add it on the current diff, then publish.",
          );
        }
        anchor = input.anchor;
        if (anchor.lineRange) {
          const version = await this.gl.getVersion(connection, token, projectId, iid, newest.id);
          files = version?.diffs || [];
        }
      } else {
        const version = await this.gl.getVersion(connection, token, projectId, iid, newest.id);
        files = version?.diffs || [];
        const resolved = resolveInlineAnchor({
          input: input.anchor as InlineAnchorInput,
          diffRefs: refs,
          files,
          supportsRange: gitlabSupportsInlineRanges(connection.server?.version),
        });
        if (!resolved.ok) throw new Error(resolved.message);
        anchor = resolved.anchor;
        if (resolved.rangeFallback) body = buildRangeFallbackBody(body, resolved.rangeFallback);
      }
      result = await this.gl.createDiscussion(connection, token, projectId, iid, {
        body,
        position: positionForGitLabAnchor(anchor, files),
      });
    } else {
      throw new Error("Unknown comment kind.");
    }
    this.invalidate(prKey);
    return { discussionId: String(result?.id ?? ""), noteId: String(result?.notes?.[0]?.id ?? "") };
  }

  async updateThreadStatus({
    prKey,
    discussionId,
    resolved,
    callerProfileId,
  }: {
    prKey: string;
    discussionId: string;
    resolved: boolean;
    callerProfileId?: string;
  }): Promise<{ discussionId: string; resolved: boolean }> {
    const { connection, token, projectId, iid } = this.resolveMr(prKey, { callerProfileId });
    await this.gl.setDiscussionResolved(connection, token, projectId, iid, String(discussionId), resolved === true);
    this.invalidate(prKey);
    return { discussionId: String(discussionId), resolved: resolved === true };
  }

  /** Publish queued drafts per item, or "Send as review" and its recovery (plan §5.8): see `gitlab-publish.ts`. */
  async publishReviewDrafts(input: PublishReviewDraftsInput): Promise<GitLabPublishResult> {
    try {
      return await publishReviewDrafts(this.getPublishDeps(), this.reviewBridgeStore as never, input);
    } finally {
      this.invalidate(input.prKey);
    }
  }

  async setReviewDecision({
    prKey,
    decision,
    expectedSha,
    callerProfileId,
  }: {
    prKey: string;
    decision: GitLabReviewDecision;
    expectedSha: string;
    callerProfileId?: string;
  }): Promise<{ decision: GitLabReviewDecision; ok: true }> {
    const { connection, token, projectId, iid } = this.resolveMr(prKey, { callerProfileId });
    if (!expectedSha) throw new Error("The merge request head SHA is required.");
    if (decision === "approve") {
      try {
        await this.gl.approveMergeRequest(connection, token, projectId, iid, { sha: expectedSha });
      } catch (error) {
        throw this.explain(error, {
          409: "The merge request changed since you reviewed it (new commits). Refresh and approve the current version.",
          401: "GitLab answered 401 to the approval: the token may be invalid or expired, or GitLab does not allow you to approve this merge request (for example you are its author or have already approved).",
          403: "GitLab refused the approval: the token or your role is not allowed to approve this merge request.",
        });
      }
    } else if (decision === "unapprove") {
      await this.gl.unapproveMergeRequest(connection, token, projectId, iid);
    } else if (decision === "request_changes" || decision === "reviewed") {
      if (connection.capabilities?.requestChanges !== "yes") {
        throw new Error("This GitLab connection does not support requesting changes (it needs a Premium plan).");
      }
      const mr = await this.gl.getMergeRequest(connection, token, projectId, iid);
      if (String(mr.sha) !== expectedSha) {
        throw new Error("The merge request changed since you reviewed it (new commits). Refresh and try again.");
      }
      // `bulk_publish` without `ids` publishes every pending draft note of the user: refuse when there are any.
      const drafts = await this.gl.listDraftNotes(connection, token, projectId, iid);
      if (drafts.items.length > 0) {
        throw new Error(
          "You have pending draft comments on this merge request in GitLab. Publish or delete them there first, or use Send as review.",
        );
      }
      await this.gl.bulkPublishDraftNotes(connection, token, projectId, iid, {
        reviewerState: decision === "request_changes" ? "requested_changes" : "reviewed",
      });
    } else {
      throw new Error("Unknown review decision.");
    }
    this.invalidate(prKey);
    return { decision, ok: true };
  }

  async editMergeRequest(
    prKey: string,
    fields: { title?: string; description?: string; reviewerIds?: number[]; assigneeIds?: number[] },
    opts: { callerProfileId: string; assertCurrent: () => Promise<void> },
  ) {
    const ref = this.resolveMr(prKey, opts);
    let title: string | undefined;
    if (fields.title !== undefined) {
      const mr = await this.gl.getMergeRequest(ref.connection, ref.token, ref.projectId, ref.iid);
      const subject = fields.title.replace(DRAFT_PREFIX, "").trim();
      if (!subject || DRAFT_PREFIX.test(subject)) throw new Error("Use a merge request title without a draft prefix.");
      title = mr.draft === true || mr.work_in_progress === true ? `Draft: ${subject}` : subject;
    }
    await opts.assertCurrent();
    const updated = await this.gl.updateMergeRequest(ref.connection, ref.token, ref.projectId, ref.iid, {
      ...fields,
      title,
    });
    this.invalidate(prKey);
    return updated;
  }

  /** A GitLab error with a friendlier text for the statuses named in `byStatus`; any other error is returned unchanged. */
  private explain(error: unknown, byStatus: Record<number, string>): Error {
    if (isGitLabRequestError(error)) {
      const text = byStatus[error.status];
      if (text) return new Error(`${text} (GitLab: ${error.detail})`, { cause: error });
    }
    return error instanceof Error ? error : new Error(String(error));
  }

  // ---------------------------------------------------------------------------
  // PR actions (plan §5.8)
  // ---------------------------------------------------------------------------

  async getPullRequestActionSnapshot(
    prKey: string,
    _options: { fresh: true },
    opts: { callerProfileId?: string } = {},
  ): Promise<ReviewPrActionSnapshot> {
    const { connection, token, projectId, iid, connectionId } = this.resolveMr(prKey, opts);
    const mr = await this.gl.getMergeRequest(connection, token, projectId, iid);
    const prState = mrStateToPrState(mr?.state);
    if (!prState)
      throw new Error(`GitLab returned an unsupported merge request state: ${String(mr?.state) || "missing"}.`);
    const locked = String(mr.state) === "locked";
    const [pipelinePart, approvals, reviewers, approvalState] = await Promise.all([
      this.loadPipelinePart(connection, token, mr),
      this.softly(this.gl.getApprovals(connection, token, projectId, iid), null),
      this.softly(this.gl.listReviewers(connection, token, projectId, iid), [] as Raw[]),
      this.loadApprovalState(connection, token, projectId, iid),
    ]);
    const items = buildCheckItems({
      pipeline: pipelinePart.headPipeline,
      jobs: pipelinePart.pipelineJobs,
      statuses: pipelinePart.commitStatuses,
      statusProjectId: projectId,
    });
    const summary = buildCheckSummary(items);
    const hasJobs = items.some((i) => i.kind === "job");
    const counted = items.filter((i) => (i.kind === "pipeline" ? !hasJobs : !i.retried));
    const checkRows: ReviewPrCheck[] = counted.map((item) => ({
      name: item.name,
      state: item.state,
      kind: item.kind,
      ...(item.url ? { url: item.url } : {}),
      ...(item.details ? { details: item.details } : {}),
    }));

    const isDraft = mr.draft === true || mr.work_in_progress === true;
    const autoMerge = mr.merge_when_pipeline_succeeds === true;
    let mergeReadiness: ReviewPrActionSnapshot["mergeReadiness"];
    if (locked) mergeReadiness = { state: "pending", reason: "GitLab is merging this merge request right now." };
    else if (prState !== "open") mergeReadiness = { state: "blocked", reason: "Merge request is not open." };
    else mergeReadiness = normalizeMergeReadiness(mr.detailed_merge_status, mr.merge_status);

    const me = await this.currentIdentity(connection, token).catch(() => null);
    const isAuthor = Boolean(me?.id) && String(mr.author?.id) === me?.id;
    const iApproved = (approvals?.approved_by || []).some((entry: Raw) => String((entry.user ?? entry)?.id) === me?.id);
    const supportedActions: ReviewPrAction[] = locked
      ? []
      : prState === "open"
        ? [
            ...(!isAuthor && !iApproved ? (["approve"] as ReviewPrAction[]) : []),
            ...(mergeReadiness.state === "ready" ? (["merge"] as ReviewPrAction[]) : []),
            ...(!autoMerge && !isDraft ? (["enable_auto_merge"] as ReviewPrAction[]) : []),
            ...(autoMerge ? (["disable_auto_merge"] as ReviewPrAction[]) : []),
            ...(isDraft ? (["set_ready"] as ReviewPrAction[]) : (["set_draft"] as ReviewPrAction[])),
            "close",
          ]
        : prState === "closed"
          ? ["reopen"]
          : [];

    const targetPath = projectPathOf(mr) || String(projectId);
    let sourcePath = targetPath;
    if (Number(mr.source_project_id) !== Number(mr.target_project_id)) {
      const source = await this.getProjectCached(connection, token, Number(mr.source_project_id)).catch(() => null);
      sourcePath = String(source?.path_with_namespace || "");
    }
    const requiredApprovals =
      approvalState && Array.isArray(approvalState.rules)
        ? approvalState.rules.reduce((sum: number, rule: Raw) => sum + (Number(rule?.approvals_required) || 0), 0)
        : null;
    return {
      provider: "gitlab",
      prKey,
      connectionId,
      repository: targetPath,
      number: iid,
      ...(mr.web_url ? { url: String(mr.web_url) } : {}),
      title: String(mr.title || ""),
      state: prState,
      isDraft,
      autoMerge,
      source: { repository: sourcePath, branch: String(mr.source_branch || ""), sha: String(mr.sha || "") },
      target: {
        repository: targetPath,
        branch: String(mr.target_branch || ""),
        // The newest diff's start commit: the target tip the MR was compared against.
        sha: String(mr.diff_refs?.start_sha || mr.diff_refs?.base_sha || ""),
      },
      checks: {
        state: summary.state,
        total: counted.length,
        successful: summary.passedCount,
        failed: summary.failedCount,
        pending: summary.pendingCount,
        items: checkRows,
      },
      mergeReadiness,
      review: {
        approvals: (approvals?.approved_by || []).length,
        changesRequested: (reviewers || []).filter((r: Raw) => r?.state === "requested_changes").length,
        requiredApprovals,
      },
      supportedActions,
    };
  }

  async executePullRequestAction({
    prKey,
    action,
    options = {},
    expectedSnapshot,
    callerProfileId,
    assertCurrent,
  }: {
    prKey: string;
    action: ReviewPrAction;
    options?: ReviewPrActionOptions;
    expectedSnapshot: ReviewPrActionSnapshot;
    callerProfileId?: string;
    assertCurrent?: () => void | Promise<void>;
  }): Promise<ReviewPrActionOutcome> {
    if (options.mergeMethod === "rebase") {
      throw new Error(
        "GitLab decides how a merge request is merged (merge commit, semi-linear, fast-forward) in the project's settings; choose merge or squash.",
      );
    }
    const { connection, token, projectId, iid } = this.resolveMr(prKey, { callerProfileId });
    const snapshot = await this.getPullRequestActionSnapshot(prKey, { fresh: true }, { callerProfileId });
    if (reviewPrActionSnapshotFingerprint(snapshot) !== reviewPrActionSnapshotFingerprint(expectedSnapshot)) {
      throw new Error("Merge request changed since the action was proposed. Refresh and propose it again.");
    }
    if (!snapshot.source.sha || !snapshot.source.branch || !snapshot.target.branch) {
      throw new Error("Cannot act on a merge request without complete source and target identity and commit SHAs.");
    }
    if (!snapshot.supportedActions.includes(action)) throw new Error(`GitLab does not support the ${action} action.`);
    if (action === "merge" && snapshot.mergeReadiness.state !== "ready") {
      throw new Error(
        snapshot.mergeReadiness.reason || "GitLab has not confirmed that this merge request is ready to merge.",
      );
    }
    const sha = expectedSnapshot.source.sha;
    const squash = options.mergeMethod === "squash" ? true : options.mergeMethod === "merge" ? false : undefined;
    const caps = connection.capabilities;
    let message = "GitLab accepted the merge request action.";
    let confirmed = false;
    if (assertCurrent && action !== "set_draft" && action !== "set_ready") await assertCurrent();
    try {
      if (action === "approve") {
        await this.gl.approveMergeRequest(connection, token, projectId, iid, { sha });
      } else if (action === "merge") {
        const result = await this.gl.mergeMergeRequest(connection, token, projectId, iid, { sha, squash });
        confirmed = result?.state === "merged";
        message = confirmed ? "GitLab merged the merge request." : message;
      } else if (action === "enable_auto_merge") {
        const result = await this.gl.mergeMergeRequest(connection, token, projectId, iid, {
          sha,
          squash,
          autoMerge: true,
          autoMergeParam: caps?.autoMergeParam ?? "merge_when_pipeline_succeeds",
        });
        confirmed = result?.merge_when_pipeline_succeeds === true || result?.state === "merged";
      } else if (action === "disable_auto_merge") {
        await this.gl.cancelAutoMerge(connection, token, projectId, iid, caps?.cancelAutoMerge ?? "legacy");
      } else if (action === "close" || action === "reopen") {
        const result = await this.gl.updateMergeRequest(connection, token, projectId, iid, {
          stateEvent: action === "close" ? "close" : "reopen",
        });
        confirmed = mrStateToPrState(result?.state) === (action === "close" ? "closed" : "open");
      } else if (action === "set_draft" || action === "set_ready") {
        // The title switch is unverified as an API toggle: re-read right before the write, refuse when the title
        // or draft flag moved since the preview, and confirm by reading `draft` back.
        const fresh = await this.gl.getMergeRequest(connection, token, projectId, iid);
        if (
          String(fresh.title || "") !== expectedSnapshot.title ||
          (fresh.draft === true) !== expectedSnapshot.isDraft
        ) {
          throw new Error(
            "The merge request title or draft state changed since the action was proposed. Refresh and propose it again.",
          );
        }
        const wantDraft = action === "set_draft";
        const stripped = String(fresh.title || "").replace(DRAFT_PREFIX, "");
        const title = wantDraft ? `Draft: ${stripped}` : stripped;
        if (assertCurrent) await assertCurrent();
        const result = await this.gl.updateMergeRequest(connection, token, projectId, iid, { title });
        confirmed = (result?.draft === true) === wantDraft && result?.draft !== undefined;
      } else {
        throw new Error(`GitLab does not support the ${action} action.`);
      }
    } catch (error) {
      throw this.explain(error, {
        405: "GitLab refused to merge directly (merge trains or merge-when-pipeline-succeeds are enforced). Use auto-merge instead.",
        409: "The merge request changed since the action was proposed (its head moved). Refresh and propose it again.",
        422: "GitLab cannot perform this action on the merge request in its current state.",
      });
    }
    this.invalidate(prKey);
    let refreshed: ReviewPrActionSnapshot | undefined;
    let refreshWarning = "";
    try {
      refreshed = await this.getPullRequestActionSnapshot(prKey, { fresh: true }, { callerProfileId });
    } catch (error) {
      refreshWarning = "GitLab accepted the action, but the follow-up refresh failed.";
      this.log.warn("GitLab action succeeded but follow-up refresh failed", { prKey, action, err: errorText(error) });
    }
    if (!confirmed && refreshed) {
      confirmed =
        (action === "approve" && refreshed.review.approvals > snapshot.review.approvals) ||
        (action === "set_draft" && refreshed.isDraft) ||
        (action === "set_ready" && !refreshed.isDraft) ||
        (action === "enable_auto_merge" && refreshed.autoMerge === true) ||
        (action === "disable_auto_merge" && refreshed.autoMerge === false) ||
        (action === "close" && refreshed.state === "closed") ||
        (action === "reopen" && refreshed.state === "open") ||
        (action === "merge" && refreshed.state === "merged");
    }
    if (!confirmed) message = "GitLab accepted the action, but the resulting state is not confirmed.";
    return {
      provider: "gitlab",
      prKey,
      action,
      status: confirmed ? "completed" : "accepted",
      message: refreshWarning ? `${message} ${refreshWarning}` : message,
      ...(refreshWarning ? { warning: refreshWarning } : {}),
      ...(refreshed ? { snapshot: refreshed } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Workspace git operations: branches, Create MR
  // ---------------------------------------------------------------------------

  async listRemoteBranches(connectionId: string, projectId: number | string, search?: string): Promise<string[]> {
    this.setAuditContext({ connectionId, userInitiated: true });
    const { connection, token } = this.resolveGl(connectionId);
    const result = await this.gl.listBranches(connection, token, Number(projectId), { search });
    return (result.items as Raw[]).map((branch) => String(branch.name));
  }

  private async resolveProjectPipelineScope(
    connectionId: string,
    projectId: number,
    callerProfileId?: string,
  ): Promise<{ connection: GitLabManagerConnection; token: string; project: Raw }> {
    if (!Number.isSafeInteger(projectId) || projectId <= 0) throw new Error("A valid GitLab project id is required.");
    this.setAuditContext({ connectionId, userInitiated: true });
    const { connection, token } = this.resolveGl(connectionId);
    this.assertCallerProfile(connection, callerProfileId);
    // Permission and path checks are security decisions; do not make them from the UI cache.
    const project = await this.gl.getProject(connection, token, projectId);
    if (Number(project.id) !== projectId)
      throw new Error("GitLab returned a different project than the selected project.");
    const path = String(project.path_with_namespace || "");
    if (!path || !matchesProjectFilters(path, connection.projectFilters)) {
      throw new Error("That GitLab project is outside this connection's configured project scope.");
    }
    return { connection, token, project };
  }

  private assertProjectPipelineScopeUnchanged(
    connectionId: string,
    original: GitLabManagerConnection,
    originalToken: string,
    projectPath: string,
  ): void {
    const latest = this.resolveGl(connectionId);
    if (
      latest.connection.id !== original.id ||
      latest.connection.profileId !== original.profileId ||
      latest.connection.hostUrl !== original.hostUrl ||
      latest.connection.tokenRef !== original.tokenRef ||
      latest.token !== originalToken ||
      JSON.stringify(latest.connection.projectFilters || []) !== JSON.stringify(original.projectFilters || []) ||
      !matchesProjectFilters(projectPath, latest.connection.projectFilters)
    ) {
      throw new Error("This GitLab connection changed while the pipeline action was being prepared; retry it.");
    }
  }

  private assertCanWriteProjectPipelines(project: Raw): void {
    const permissions = project.permissions || {};
    const access = Math.max(
      Number(permissions.project_access?.access_level || 0),
      Number(permissions.group_access?.access_level || 0),
    );
    if (project.archived === true || access < 30) {
      throw new Error("This GitLab account does not have permission to change pipelines in that project.");
    }
  }

  private async resolveProjectIssueScope(
    connectionId: string,
    projectId: number,
    callerProfileId?: string,
  ): Promise<{ connection: GitLabManagerConnection; token: string; project: Raw }> {
    if (!Number.isSafeInteger(projectId) || projectId <= 0) throw new Error("A valid GitLab project id is required.");
    this.setAuditContext({ connectionId, userInitiated: true });
    const { connection, token } = this.resolveGl(connectionId);
    this.assertCallerProfile(connection, callerProfileId);
    const project = await this.gl.getProject(connection, token, projectId);
    if (Number(project.id) !== projectId)
      throw new Error("GitLab returned a different project than the selected project.");
    const path = String(project.path_with_namespace || "");
    if (!path || !matchesProjectFilters(path, connection.projectFilters)) {
      throw new Error("That GitLab project is outside this connection's configured project scope.");
    }
    return { connection, token, project };
  }

  private assertProjectIssueScopeUnchanged(
    connectionId: string,
    original: GitLabManagerConnection,
    originalToken: string,
    projectPath: string,
  ): void {
    const latest = this.resolveGl(connectionId);
    if (
      latest.connection.id !== original.id ||
      latest.connection.profileId !== original.profileId ||
      latest.connection.hostUrl !== original.hostUrl ||
      latest.connection.tokenRef !== original.tokenRef ||
      latest.token !== originalToken ||
      JSON.stringify(latest.connection.projectFilters || []) !== JSON.stringify(original.projectFilters || []) ||
      !matchesProjectFilters(projectPath, latest.connection.projectFilters)
    ) {
      throw new Error("This GitLab connection changed while the issue action was being prepared; retry it.");
    }
  }

  private gitLabIssue(raw: Raw, connectionId: string, project: Raw): GitLabIssue {
    if (
      Number(raw.project_id) !== Number(project.id) ||
      !Number.isSafeInteger(Number(raw.iid)) ||
      !Number.isSafeInteger(Number(raw.id)) ||
      !["opened", "closed"].includes(String(raw.state))
    ) {
      throw new Error("GitLab returned an issue outside the selected project.");
    }
    const access = Math.max(
      Number(project.permissions?.project_access?.access_level || 0),
      Number(project.permissions?.group_access?.access_level || 0),
    );
    const userPermissions = raw.user_permissions || {};
    const storedConnection = this.findConnection(connectionId);
    const projectPath = String(project.path_with_namespace || "");
    if (
      !storedConnection?.hostUrl ||
      parseGitLabIssueReference(String(raw.web_url || ""), String(storedConnection.hostUrl), projectPath) !==
        Number(raw.iid)
    ) {
      throw new Error("GitLab returned an issue URL outside the selected project.");
    }
    const authored = String(raw.author?.id || "") === String(storedConnection?.currentUserId || "");
    const tokenScopes = (storedConnection as Raw | null)?.token?.scopes;
    const hasWriteScope = !Array.isArray(tokenScopes) || tokenScopes.includes("api");
    const guest = access >= 10;
    const planner = access >= 15;
    const reporter = access >= 20;
    const activeProject = project.archived !== true;
    return {
      provider: "gitlab",
      connectionId,
      projectId: Number(project.id),
      project: String(project.path_with_namespace || ""),
      id: Number(raw.id),
      iid: Number(raw.iid),
      title: String(raw.title || ""),
      description: String(raw.description || ""),
      state: raw.state === "closed" ? "closed" : "opened",
      webUrl: String(raw.web_url || ""),
      createdAt: String(raw.created_at || ""),
      updatedAt: String(raw.updated_at || ""),
      ...(raw.closed_at ? { closedAt: String(raw.closed_at) } : {}),
      ...(raw.author?.username ? { author: String(raw.author.username) } : {}),
      assignees: (Array.isArray(raw.assignees) ? raw.assignees : raw.assignee ? [raw.assignee] : [])
        .filter((user: Raw) => Number.isSafeInteger(Number(user.id)) && Number(user.id) > 0)
        .map((user: Raw) => ({
          id: Number(user.id),
          username: String(user.username || ""),
          name: String(user.name || user.username || ""),
        })),
      labels: Array.isArray(raw.labels) ? raw.labels.map(String) : [],
      confidential: raw.confidential === true,
      permissions: {
        edit:
          activeProject &&
          hasWriteScope &&
          (typeof userPermissions.update_issue === "boolean"
            ? userPermissions.update_issue
            : reporter || (guest && authored)),
        comment:
          activeProject &&
          hasWriteScope &&
          (typeof userPermissions.create_note === "boolean" ? userPermissions.create_note : guest),
        internalNote: activeProject && hasWriteScope && planner,
        assign: activeProject && hasWriteScope && reporter,
        label: activeProject && hasWriteScope && reporter,
        close: activeProject && hasWriteScope && reporter,
        reopen: activeProject && hasWriteScope && reporter,
      },
    };
  }

  private assertCanWriteProjectIssues(project: Raw, connection: GitLabManagerConnection): void {
    const access = Math.max(
      Number(project.permissions?.project_access?.access_level || 0),
      Number(project.permissions?.group_access?.access_level || 0),
    );
    const tokenScopes = (connection as Raw).token?.scopes;
    if (project.archived === true || access < 10 || (Array.isArray(tokenScopes) && !tokenScopes.includes("api"))) {
      throw new Error("This GitLab account does not have permission to change issues in that project.");
    }
  }

  private assertIssueNoteTarget(note: Raw, issue: GitLabIssue): void {
    if (
      (note.noteable_type !== undefined && note.noteable_type !== "Issue") ||
      (note.noteable_id !== undefined && Number(note.noteable_id) !== issue.id) ||
      (note.issue_iid !== undefined && Number(note.issue_iid) !== issue.iid) ||
      !Number.isSafeInteger(Number(note.id)) ||
      Number(note.id) <= 0
    ) {
      throw new Error("GitLab returned a note outside the selected issue.");
    }
  }

  private async buildGitLabIssueWorkspaceSource(
    connection: GitLabManagerConnection,
    token: string,
    issue: GitLabIssue,
  ): Promise<GitLabIssueWorkspaceSource> {
    const hostUrl = new URL(connection.hostUrl);
    const origin = `${hostUrl.origin}${hostUrl.pathname.replace(/\/+$/u, "")}`;
    const identity = await this.currentIdentity(connection, token);
    const accountIdentity = identity.id.trim()
      ? `id:${identity.id.trim()}`
      : `login:${identity.login.trim().toLowerCase()}`;
    return {
      connectionId: connection.id,
      projectId: issue.projectId,
      projectPath: issue.project,
      iid: issue.iid,
      origin,
      accountIdentity,
      accountFingerprint: createHash("sha256").update(`${origin}|${accountIdentity}`).digest("hex"),
      webUrl: issue.webUrl,
      title: issue.title,
    };
  }

  async resolveGitLabIssueWorkspaceSource(
    input: GitLabIssueWorkspaceLinkRequest,
    opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
  ): Promise<GitLabIssueWorkspaceSource> {
    const { connection, token, project } = await this.resolveProjectIssueScope(
      input.connectionId,
      input.projectId,
      opts.callerProfileId,
    );
    const raw = await this.gl.getProjectIssue(connection, token, input.projectId, input.iid);
    if (Number(raw.iid) !== input.iid) throw new Error("GitLab returned a different issue than the selected issue.");
    const issue = this.gitLabIssue(raw, connection.id, project);
    if (issue.updatedAt !== input.expectedUpdatedAt) {
      throw new Error("This GitLab issue changed while it was being linked. Reload it before trying again.");
    }
    this.assertProjectIssueScopeUnchanged(input.connectionId, connection, token, String(project.path_with_namespace));
    const source = await this.buildGitLabIssueWorkspaceSource(connection, token, issue);
    this.assertProjectIssueScopeUnchanged(input.connectionId, connection, token, String(project.path_with_namespace));
    await opts.assertCurrent?.();
    return source;
  }

  private async performGitLabIssueWrite<T>(action: string, send: () => Promise<T>): Promise<T> {
    try {
      return await send();
    } catch (error) {
      if (isAmbiguousSendError(error)) {
        throw new Error(`GitLab may have accepted the ${action}. Reload the issue and verify before retrying.`, {
          cause: error,
        });
      }
      throw error;
    }
  }

  private issueAssigneeWarning(issue: GitLabIssue, requested: number[] | undefined): string | undefined {
    if (requested === undefined) return undefined;
    const expected = [...new Set(requested)].sort((a, b) => a - b);
    const actual = issue.assignees.map((assignee) => assignee.id).sort((a, b) => a - b);
    if (expected.length !== actual.length || expected.some((id, index) => id !== actual[index])) {
      return "GitLab saved the issue, but did not apply every selected assignee. Reopen the issue to verify.";
    }
    return undefined;
  }

  async listGitLabIssueProjects(input: GitLabIssueProjects, opts: { callerProfileId?: string } = {}) {
    this.setAuditContext({ connectionId: input.connectionId, userInitiated: true });
    const { connection, token } = this.resolveGl(input.connectionId);
    this.assertCallerProfile(connection, opts.callerProfileId);
    const page = await this.gl.listProjects(connection, token, {
      search: input.search?.trim() || undefined,
      minAccessLevel: 10,
    });
    const projects = (page.items as Raw[])
      .filter((project) => matchesProjectFilters(String(project.path_with_namespace || ""), connection.projectFilters))
      .map((project): GitLabIssueProject | null => {
        const path = String(project.path_with_namespace || "");
        const access = Math.max(
          Number(project.permissions?.project_access?.access_level || 0),
          Number(project.permissions?.group_access?.access_level || 0),
        );
        if (!Number.isSafeInteger(Number(project.id)) || !path) return null;
        return {
          id: Number(project.id),
          name: String(project.name || project.path || ""),
          fullName: path,
          webUrl: String(project.web_url || ""),
          ...(project.default_branch ? { defaultBranch: String(project.default_branch) } : {}),
          canWrite:
            access >= 10 &&
            project.archived !== true &&
            (!(connection as Raw).token?.scopes || (connection as Raw).token.scopes.includes("api")),
        };
      })
      .filter((project): project is GitLabIssueProject => Boolean(project));
    return { projects, partial: page.partial };
  }

  async listGitLabIssueAssignees(input: GitLabIssueAssignees, opts: { callerProfileId?: string } = {}) {
    const { connection, token } = await this.resolveProjectIssueScope(
      input.connectionId,
      input.projectId,
      opts.callerProfileId,
    );
    const page = await this.gl.listProjectMembers(connection, token, input.projectId, {
      search: input.search?.trim() || undefined,
    });
    const assignees = (page.items as Raw[])
      .filter(
        (member) => Number.isSafeInteger(Number(member.id)) && Number(member.id) > 0 && member.state !== "blocked",
      )
      .map((member) => ({
        id: Number(member.id),
        username: String(member.username || ""),
        name: String(member.name || member.username || ""),
      }));
    return { assignees, partial: page.partial };
  }

  async searchGitLabIssues(
    input: GitLabIssueSearch,
    opts: { callerProfileId?: string } = {},
  ): Promise<GitLabIssueSearchResult> {
    if (input.projectId === undefined) return this.searchGitLabIssuesAcrossProjects(input, opts.callerProfileId);
    const projectId = input.projectId;
    const { connection, token, project } = await this.resolveProjectIssueScope(
      input.connectionId,
      projectId,
      opts.callerProfileId,
    );
    const ref = input.ref?.trim();
    if (ref) {
      const iid = parseGitLabIssueReference(ref, connection.hostUrl, String(project.path_with_namespace || ""));
      if (iid !== null && Number.isSafeInteger(iid) && iid > 0) {
        const raw = await this.gl.getProjectIssue(connection, token, projectId, iid);
        if (Number(raw.iid) !== iid) throw new Error("GitLab returned a different issue than the requested reference.");
        const issue = this.gitLabIssue(raw, connection.id, project);
        if (input.state && input.state !== "all" && issue.state !== input.state) return { issues: [], partial: false };
        if (input.confidential !== undefined && issue.confidential !== input.confidential)
          return { issues: [], partial: false };
        if (input.labels?.some((label) => !issue.labels.includes(label))) return { issues: [], partial: false };
        if (input.assigneeId && !issue.assignees.some((assignee) => assignee.id === input.assigneeId))
          return { issues: [], partial: false };
        return { issues: [issue], partial: false };
      }
      if (/^(?:#?\d+|.+#\d+|https?:\/\/)/iu.test(ref)) return { issues: [], partial: false };
    }
    const pageNumber = input.page ?? 1;
    const page = await this.gl.listProjectIssues(connection, token, projectId, {
      search: input.search?.trim() || input.ref?.trim() || undefined,
      state: input.state,
      labels: input.labels,
      assigneeId: input.assigneeId,
      confidential: input.confidential,
      page: pageNumber,
      maxPages: 1,
    });
    const issues = (page.items as Raw[]).map((raw) => this.gitLabIssue(raw, connection.id, project));
    return { issues, partial: page.partial, ...(page.nextPage ? { nextPage: page.nextPage } : {}) };
  }

  private async searchGitLabIssuesAcrossProjects(
    input: GitLabIssueSearch,
    callerProfileId?: string,
  ): Promise<GitLabIssueSearchResult> {
    const { connection, token } = this.resolveGl(input.connectionId);
    this.assertCallerProfile(connection, callerProfileId);
    this.setAuditContext({ connectionId: connection.id, userInitiated: true });
    if (input.ref) {
      if (/^#?\d+$/u.test(input.ref)) throw new Error("Choose a GitLab project to look up an issue by number.");
      const target = parseGitLabIssueTarget(input.ref, connection.hostUrl);
      if (!target || !matchesProjectFilters(target.projectPath, connection.projectFilters)) {
        return { issues: [], partial: false };
      }
      const project = await this.gl.getProject(connection, token, target.projectPath);
      if (String(project.path_with_namespace).toLowerCase() !== target.projectPath.toLowerCase()) {
        throw new Error("GitLab returned a different project than the issue reference.");
      }
      return this.searchGitLabIssues({ ...input, projectId: Number(project.id) }, { callerProfileId });
    }

    const search = input.search?.trim();
    if (!search || search.length < 2) throw new Error("Enter at least two characters to search for GitLab issues.");
    const filters = {
      search,
      state: input.state,
      labels: input.labels,
      assigneeId: input.assigneeId,
      confidential: input.confidential,
      maxPages: 1,
    };
    try {
      const page = await this.gl.listProjectIssues(connection, token, undefined, { ...filters, page: input.page ?? 1 });
      const issues = page.items.flatMap((raw: Raw) => {
        const target = parseGitLabIssueTarget(String(raw.web_url || ""), connection.hostUrl);
        if (
          !target ||
          Number(raw.iid) !== target.iid ||
          !Number.isSafeInteger(Number(raw.project_id)) ||
          Number(raw.project_id) < 1 ||
          !matchesProjectFilters(target.projectPath, connection.projectFilters)
        )
          return [];
        return [this.gitLabIssue(raw, connection.id, { id: raw.project_id, path_with_namespace: target.projectPath })];
      });
      return { issues, partial: page.partial, ...(page.nextPage ? { nextPage: page.nextPage } : {}) };
    } catch (error) {
      if (
        !isGitLabRequestError(error) ||
        error.status !== 400 ||
        new URL(connection.hostUrl).hostname !== "gitlab.com"
      ) {
        throw error;
      }
      // GitLab.com can disable instance-wide searching. Search a bounded set of projects in the connection's scope.
      const page = await this.gl.listProjects(connection, token, { minAccessLevel: 10, maxPages: 2 });
      const projects = page.items.filter(
        (project: Raw) =>
          Number.isSafeInteger(Number(project.id)) &&
          Number(project.id) > 0 &&
          Boolean(project.path_with_namespace) &&
          matchesProjectFilters(String(project.path_with_namespace), connection.projectFilters),
      );
      const limit = 10;
      const results = await Promise.all(
        projects.slice(0, limit).map(async (project: Raw) => {
          try {
            const result = await this.gl.listProjectIssues(connection, token, Number(project.id), filters);
            return {
              issues: result.items.map((row: Raw) => this.gitLabIssue(row, connection.id, project)),
              partial: result.partial,
            };
          } catch (cause) {
            if (!isGitLabRequestError(cause) || !["forbidden", "not-found"].includes(cause.kind)) throw cause;
            return { issues: [], partial: true };
          }
        }),
      );
      const issues = results.flatMap((result) => result.issues).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return {
        issues: issues.slice(0, 100),
        partial:
          page.partial || projects.length > limit || results.some((result) => result.partial) || issues.length > 100,
      };
    }
  }

  async getGitLabIssueDetail(
    input: GitLabIssueRef,
    opts: { callerProfileId?: string } = {},
  ): Promise<GitLabIssueDetail> {
    const { connection, token, project } = await this.resolveProjectIssueScope(
      input.connectionId,
      input.projectId,
      opts.callerProfileId,
    );
    const raw = await this.gl.getProjectIssue(connection, token, input.projectId, input.iid);
    if (Number(raw.iid) !== input.iid) throw new Error("GitLab returned a different issue than the selected issue.");
    const issue = this.gitLabIssue(raw, connection.id, project);
    const notes = await this.gl.listIssueNotes(connection, token, input.projectId, input.iid, { maxPages: 5 });
    const mapped: GitLabIssueNote[] = (notes.items as Raw[])
      .map((note) => {
        this.assertIssueNoteTarget(note, issue);
        return note;
      })
      .filter((note) => note.system !== true)
      .map((note) => ({
        id: Number(note.id),
        author: String(note.author?.username || "Unknown"),
        body: String(note.body || ""),
        createdAt: String(note.created_at || ""),
        ...(note.updated_at ? { updatedAt: String(note.updated_at) } : {}),
        system: note.system === true,
        internal: note.internal === true,
      }));
    return { issue, notes: mapped, notesPartial: notes.partial };
  }

  async createGitLabIssue(
    input: GitLabIssueCreate,
    opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
  ) {
    const { connection, token, project } = await this.resolveProjectIssueScope(
      input.connectionId,
      input.projectId,
      opts.callerProfileId,
    );
    this.assertCanWriteProjectIssues(project, connection);
    this.assertProjectIssueScopeUnchanged(input.connectionId, connection, token, String(project.path_with_namespace));
    await opts.assertCurrent?.();
    const raw = await this.performGitLabIssueWrite("issue creation", () =>
      this.gl.createProjectIssue(connection, token, input.projectId, input),
    );
    const issue = this.gitLabIssue(raw, connection.id, project);
    const warning = this.issueAssigneeWarning(issue, input.assigneeIds);
    return { issue, ...(warning ? { warning } : {}) };
  }

  async updateGitLabIssue(
    input: GitLabIssueUpdate,
    opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
  ) {
    const { connection, token, project } = await this.resolveProjectIssueScope(
      input.connectionId,
      input.projectId,
      opts.callerProfileId,
    );
    this.assertCanWriteProjectIssues(project, connection);
    const current = await this.gl.getProjectIssue(connection, token, input.projectId, input.iid);
    if (Number(current.iid) !== input.iid)
      throw new Error("GitLab returned a different issue than the selected issue.");
    const issue = this.gitLabIssue(current, connection.id, project);
    if (issue.updatedAt !== input.expectedUpdatedAt)
      throw new Error("This GitLab issue changed after you opened it. Reload it before saving.");
    if (input.title !== undefined && !issue.permissions.edit)
      throw new Error("This GitLab account cannot edit this issue title.");
    if (input.description !== undefined && !issue.permissions.edit)
      throw new Error("This GitLab account cannot edit this issue description.");
    if (input.labels !== undefined && !issue.permissions.label)
      throw new Error("This GitLab account cannot change issue labels.");
    if (input.assigneeIds !== undefined && !issue.permissions.assign)
      throw new Error("This GitLab account cannot change issue assignees.");
    if (input.confidential !== undefined && !issue.permissions.edit)
      throw new Error("This GitLab account cannot change issue confidentiality.");
    this.assertProjectIssueScopeUnchanged(input.connectionId, connection, token, String(project.path_with_namespace));
    await opts.assertCurrent?.();
    const {
      connectionId: _connectionId,
      projectId: _projectId,
      iid: _iid,
      expectedUpdatedAt: _expectedUpdatedAt,
      ...changes
    } = input;
    const raw = await this.performGitLabIssueWrite("issue update", () =>
      this.gl.updateProjectIssue(connection, token, input.projectId, input.iid, {
        ...changes,
        ...(current.lock_version !== undefined &&
        current.lock_version !== null &&
        Number.isSafeInteger(Number(current.lock_version)) &&
        Number(current.lock_version) >= 0
          ? { lockVersion: Number(current.lock_version) }
          : {}),
      }),
    );
    if (Number(raw.iid) !== input.iid || Number(raw.id) !== issue.id || Number(raw.project_id) !== input.projectId) {
      throw new Error("GitLab returned a different issue than the one updated.");
    }
    const updated = this.gitLabIssue(raw, connection.id, project);
    const warning = this.issueAssigneeWarning(updated, input.assigneeIds);
    return { issue: updated, ...(warning ? { warning } : {}) };
  }

  async commentGitLabIssue(
    input: GitLabIssueComment,
    opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
  ) {
    const { connection, token, project } = await this.resolveProjectIssueScope(
      input.connectionId,
      input.projectId,
      opts.callerProfileId,
    );
    this.assertCanWriteProjectIssues(project, connection);
    const current = await this.gl.getProjectIssue(connection, token, input.projectId, input.iid);
    if (Number(current.iid) !== input.iid)
      throw new Error("GitLab returned a different issue than the selected issue.");
    const issue = this.gitLabIssue(current, connection.id, project);
    if (!issue.permissions.comment) throw new Error("This GitLab account cannot comment on this issue.");
    if (input.internal && !issue.permissions.internalNote)
      throw new Error("This GitLab account cannot post an internal issue note.");
    this.assertProjectIssueScopeUnchanged(input.connectionId, connection, token, String(project.path_with_namespace));
    await opts.assertCurrent?.();
    const note = await this.performGitLabIssueWrite("issue comment", () =>
      this.gl.createIssueNote(connection, token, input.projectId, input.iid, input),
    );
    try {
      this.assertIssueNoteTarget(note, issue);
    } catch (error) {
      throw new Error(
        "GitLab may have accepted the note, but did not confirm which issue it belongs to. Verify the issue before retrying.",
        {
          cause: error,
        },
      );
    }
    return {
      issue,
      note: {
        id: Number(note.id),
        author: String(note.author?.username || "Unknown"),
        body: String(note.body || ""),
        createdAt: String(note.created_at || ""),
        system: note.system === true,
        internal: note.internal === true,
      },
    };
  }

  async uploadGitLabIssueAttachment(
    input: GitLabIssueAttachmentUpload,
    opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
  ): Promise<GitLabIssueAttachmentUploadResult> {
    if (/[\\/\u0000-\u001f\u007f]/u.test(input.fileName) || input.fileName === "." || input.fileName === "..") {
      throw new Error("Choose an attachment file name without path separators or control characters.");
    }
    const { connection, token, project } = await this.resolveProjectIssueScope(
      input.connectionId,
      input.projectId,
      opts.callerProfileId,
    );
    this.assertCanWriteProjectIssues(project, connection);
    const currentRawIssue = await this.gl.getProjectIssue(connection, token, input.projectId, input.iid);
    if (Number(currentRawIssue.iid) !== input.iid || Number(currentRawIssue.project_id) !== input.projectId) {
      throw new Error("GitLab returned a different issue than the selected attachment target.");
    }
    const issue = this.gitLabIssue(currentRawIssue, connection.id, project);
    if (issue.updatedAt !== input.expectedUpdatedAt) {
      throw new Error("This GitLab issue changed after you opened it. Reload it before uploading an attachment.");
    }
    if (!issue.permissions.comment) throw new Error("This GitLab account cannot add attachments to this issue.");

    const bytes = Buffer.from(input.dataBase64, "base64");
    if (
      !bytes.byteLength ||
      bytes.byteLength > gitLabIssueAttachmentMaxBytes ||
      bytes.toString("base64") !== input.dataBase64
    ) {
      throw new Error("Choose an attachment between 1 byte and 10 MiB.");
    }
    const mimeType =
      input.mediaType && /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/iu.test(input.mediaType)
        ? input.mediaType
        : "application/octet-stream";
    const projectPath = String(project.path_with_namespace || "");
    this.assertProjectIssueScopeUnchanged(input.connectionId, connection, token, projectPath);
    await opts.assertCurrent?.();
    const raw = await this.performGitLabIssueWrite("attachment upload", () =>
      this.gl.uploadProjectMarkdownFile(connection, token, input.projectId, input.fileName, mimeType, bytes),
    );
    try {
      const configuredHost = new URL(connection.hostUrl);
      const prefix = configuredHost.pathname.replace(/\/+$/u, "");
      const decodedPrefix = decodeURIComponent(prefix);
      const responseUrl = new URL(String(raw.url || ""), configuredHost.origin);
      if (
        responseUrl.origin !== configuredHost.origin ||
        responseUrl.username ||
        responseUrl.password ||
        responseUrl.search ||
        responseUrl.hash
      ) {
        throw new Error("GitLab returned an attachment URL outside the configured instance.");
      }
      const decodedUploadPath = decodeURIComponent(responseUrl.pathname);
      const uploadPath =
        decodedPrefix && decodedUploadPath.startsWith(`${decodedPrefix}/`)
          ? decodedUploadPath.slice(decodedPrefix.length)
          : decodedUploadPath;
      const uploadMatch = uploadPath.match(/^\/uploads\/([a-f0-9]{32})\/([^/]+)$/iu);
      if (!uploadMatch) throw new Error("GitLab returned a non-canonical project attachment URL.");
      const secret = uploadMatch[1]!.toLowerCase();
      const savedFileName = uploadMatch[2]!;
      if (savedFileName === "." || savedFileName === ".." || /[\\/\u0000-\u001f\u007f]/u.test(savedFileName)) {
        throw new Error("GitLab returned an unsafe attachment file name.");
      }
      const encodedFileName = encodeURIComponent(savedFileName).replace(
        /[!'()*]/gu,
        (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      const uploadSuffix = `/uploads/${secret}/${savedFileName}`;
      let projectRoute = `/-/project/${input.projectId}`;
      if (raw.full_path !== undefined) {
        const fullPath = decodeURIComponent(String(raw.full_path));
        const matchesProjectRoute = (route: string) =>
          fullPath === `${route}${uploadSuffix}` || fullPath === `${decodedPrefix}${route}${uploadSuffix}`;
        // GitLab 17.0 returns the full project path, while newer servers return the numeric project route.
        if (matchesProjectRoute(`/${projectPath}`)) {
          projectRoute = `/${projectPath.split("/").map(encodeURIComponent).join("/")}`;
        } else if (!matchesProjectRoute(projectRoute)) {
          throw new Error("GitLab returned an attachment path for a different project.");
        }
      }
      const canonicalPath = `${prefix}${projectRoute}/uploads/${secret}/${encodedFileName}`;
      const canonicalUrl = `${configuredHost.origin}${canonicalPath}`;
      const finalUrl = new URL(canonicalUrl);
      if (finalUrl.origin !== configuredHost.origin || finalUrl.pathname !== canonicalPath) {
        throw new Error("GitLab returned an attachment path outside the selected project.");
      }
      const safeAlt = input.fileName
        .replaceAll("\\", "\\\\")
        .replaceAll("[", "\\[")
        .replaceAll("]", "\\]")
        .replaceAll("(", "\\(")
        .replaceAll(")", "\\)");
      const markdown = ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mimeType.toLowerCase())
        ? `![${safeAlt}](${canonicalUrl})`
        : `[${safeAlt}](${canonicalUrl})`;
      return { markdown, url: canonicalUrl, fileName: savedFileName };
    } catch (error) {
      throw new Error(
        "GitLab may have accepted the attachment upload but did not confirm a canonical project file. Check the project before retrying.",
        { cause: error },
      );
    }
  }

  async setGitLabIssueStatus(
    input: GitLabIssueStatus,
    opts: { callerProfileId?: string; assertCurrent?: () => void | Promise<void> } = {},
  ) {
    const { connection, token, project } = await this.resolveProjectIssueScope(
      input.connectionId,
      input.projectId,
      opts.callerProfileId,
    );
    this.assertCanWriteProjectIssues(project, connection);
    const current = await this.gl.getProjectIssue(connection, token, input.projectId, input.iid);
    if (Number(current.iid) !== input.iid)
      throw new Error("GitLab returned a different issue than the selected issue.");
    const issue = this.gitLabIssue(current, connection.id, project);
    if (issue.updatedAt !== input.expectedUpdatedAt)
      throw new Error("This GitLab issue changed after you opened it. Reload it before changing its status.");
    if (input.action === "close" ? !issue.permissions.close : !issue.permissions.reopen)
      throw new Error("This GitLab account cannot change this issue's status.");
    this.assertProjectIssueScopeUnchanged(input.connectionId, connection, token, String(project.path_with_namespace));
    await opts.assertCurrent?.();
    const raw = await this.performGitLabIssueWrite("issue status change", () =>
      this.gl.updateProjectIssue(connection, token, input.projectId, input.iid, {
        stateEvent: input.action === "close" ? "close" : "reopen",
        ...(current.lock_version !== undefined &&
        current.lock_version !== null &&
        Number.isSafeInteger(Number(current.lock_version)) &&
        Number(current.lock_version) >= 0
          ? { lockVersion: Number(current.lock_version) }
          : {}),
      }),
    );
    if (Number(raw.iid) !== input.iid || Number(raw.id) !== issue.id || Number(raw.project_id) !== input.projectId) {
      throw new Error("GitLab returned a different issue than the one updated.");
    }
    if (raw.state !== (input.action === "close" ? "closed" : "opened")) {
      throw new Error("GitLab did not confirm the requested issue status. Reload the issue before retrying.");
    }
    return { issue: this.gitLabIssue(raw, connection.id, project) };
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
