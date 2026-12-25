/// <reference types="node" />
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileText } from "./process-utils.js";
import { assertPrKeyBelongsToProvider } from "./shared/provider-utils.js";
import { createAzureApi } from "./azure-devops-api.js";
import type {
  AzurePipelineSummary,
  AzurePipelineRun,
  AzurePipelineRunSeed,
  AzurePipelineParameterDef,
  AzurePipelineRefs,
  AzurePipelineCommit,
  AzureRunDetail,
} from "../shared/types/azure-pipelines.js";
import { BaseProviderManager, ownedReviewWorkspaceId } from "./shared/base-manager.js";
import type { CredentialStore } from "./shared/credential-store.js";
import { carryOverSourceBaseline } from "../shared/review-source-identity.js";
import type { ReviewInfo } from "../shared/types/state.js";
import type {
  ReviewPrAction,
  ReviewPrActionOptions,
  ReviewPrActionOutcome,
  ReviewPrActionSnapshot,
} from "../shared/review-pr-actions.js";
import { classifyAzureRequest, parseAzureUrl } from "./azure-audit-log-store.js";
import { buildPullRequestSummary, findWorkspaceForPullRequest } from "./azure-devops-pr-summary.js";
import type { AutomationPrReference } from "./automations/automation-pr-closure.js";
import type { AutomationEvent } from "../shared/automation-events.js";
import type { PipelineRunFacts } from "./pipeline-agent-files.js";
import { isAzureCommentByCurrentUser } from "./azure-comment-identity.js";
import { mapAzureConflicts, type ServerConflictFile } from "../shared/review-merge-check.js";
import {
  buildReviewActivityEvent,
  diffSignatureKeys,
  filterNewComments,
  parseAzureVoteSignature,
  seedNotifiedTimestamp,
  truncateBody,
} from "./shared/review-activity.js";
import {
  AZURE_REVIEW_ICON,
  AZURE_REVIEW_COLOR,
  getDefaultReviewRoot,
  clone,
  identityMatches,
  sanitizePathSegment,
  normalizeReviewRoot,
  createPullRequestKey,
  stripRefsPrefix,
  firstNonEmpty,
  parseDate,
  normalizeRemoteUrl,
  buildRepositoryRemoteUrl,
  isRemoteOnConnectionHost,
  sanitizeGitEnvironment,
  shortPathKey,
  formatReviewWorkspaceError,
  buildCheckSummary,
  createConnectionSnapshot,
  normalizeConnectionInput,
} from "./azure-devops-utils.js";
import {
  azurePullRequestConcernsMe,
  carryOverCodeSnippets,
  type AzureConnection,
  type AzureProject,
  type AzurePrSummary,
  type AzureThread,
  type AzureComment,
  type AzureCheckItem,
  type TrackedPullRequest,
  type ReviewCheckout,
  type ReviewWorkspace,
} from "./azure-devops-manager-support.js";
import * as azurePrActions from "./azure-pr-actions.js";
import * as azurePipelines from "./azure-pipelines.js";

interface AzureConnectionInput {
  id?: string;
  orgUrl?: string;
  login?: string;
  pat?: string;
  tokenRef?: string;
  enabled?: boolean;
  projectFilters?: string[];
  repositoryFilters?: string[];
  pollSeconds?: number;
  reviewRoot?: string;
  [key: string]: unknown;
}

interface AzureReviewStore {
  getState(): {
    connections?: Record<
      string,
      { status?: string; lastError?: string; lastSyncAt?: string | null; lastSuccessAt?: string | null }
    >;
    trackedPullRequests?: Record<string, TrackedPullRequest>;
  };
  getTrackedPullRequest(key: string): TrackedPullRequest | null;
  upsertTrackedPullRequest(key: string, patch: Partial<TrackedPullRequest>): Promise<void>;
  upsertConnectionState(
    connectionId: string,
    patch: { status: string; lastError?: string; lastSyncAt?: string; lastSuccessAt?: string },
  ): Promise<void>;
}

interface AzureReviewBridgeStore {
  syncPullRequest?(summary: AzurePrSummary): Promise<void>;
  markPullRequestSeen?(prKey: string, lastSeenActivityAt: string): Promise<void>;
}

interface AzureAuditLogStore {
  logEntry(entry: Record<string, unknown>): void;
}

interface AzureManagerOptions {
  credentialStore: CredentialStore;
  reviewStore: AzureReviewStore;
  reviewBridgeStore?: AzureReviewBridgeStore | null;
  auditLogStore?: AzureAuditLogStore | null;
  fetchImpl?: typeof globalThis.fetch;
  execFileTextImpl?: typeof execFileText;
  now?: () => number;
  onReviewActivity?: ConstructorParameters<typeof BaseProviderManager>[0]["onReviewActivity"];
  onAutomationChecks?: (summary: Record<string, unknown>, detectedAt: string) => void;
  wantsAutomationChecks?: (summary: Record<string, unknown>) => boolean;
  wantsAutomationClosure?: (reference: AutomationPrReference) => boolean;
  onAutomationClosure?: (event: AutomationEvent) => Promise<void>;
}

interface AuditRaw {
  method?: string;
  url?: string;
  statusCode?: number;
  success?: boolean;
  errorMessage?: string;
  durationMs?: number;
}

type AzureGroupMembershipStatus = { status: "ok"; count: number } | { status: "error"; error: string };

interface GroupMembershipCacheEntry {
  expiresAt: number;
  result?: { ids: string[]; status: AzureGroupMembershipStatus | null };
  pending?: Promise<{ ids: string[]; status: AzureGroupMembershipStatus | null }>;
}

// Typed return of createAzureApi (inferred from the factory)
type AzureApi = ReturnType<typeof createAzureApi>;

export class AzureDevOpsManager extends BaseProviderManager {
  private readonly onAutomationChecks?: AzureManagerOptions["onAutomationChecks"];
  private readonly wantsAutomationChecks: NonNullable<AzureManagerOptions["wantsAutomationChecks"]>;
  private automationCheckCursor = "";
  private readonly wantsAutomationClosure?: AzureManagerOptions["wantsAutomationClosure"];
  private readonly onAutomationClosure?: AzureManagerOptions["onAutomationClosure"];
  declare reviewStore: AzureReviewStore;
  declare reviewBridgeStore: AzureReviewBridgeStore | null;
  declare auditLogStore: AzureAuditLogStore | null;

  /** Cached pipeline parameter schemas, keyed by connection:project:pipeline:branch. */
  /** @internal */
  paramSchemaCache = new Map<string, { at: number; defs: AzurePipelineParameterDef[] }>();
  private authenticatedUserCache = new Map<
    string,
    { expiresAt: number; userId: string | null; pending?: Promise<string | null> }
  >();
  private groupMembershipCache = new Map<string, GroupMembershipCacheEntry>();
  private static readonly AUTHENTICATED_USER_FAILURE_TTL_MS = 30_000;
  private static readonly GROUP_MEMBERSHIP_TTL_MS = 30 * 60 * 1000;
  private static readonly GROUP_MEMBERSHIP_FAILURE_TTL_MS = 5 * 60 * 1000;
  // A pipeline's YAML parameters change rarely (only on a definition edit), so a
  // long TTL is fine; the cache is in-memory and cleared on restart anyway.
  /** @internal */
  static readonly PARAM_SCHEMA_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

  get limits(): typeof AzureDevOpsManager {
    return AzureDevOpsManager;
  }

  get azureApi(): AzureApi {
    return this.api as AzureApi;
  }

  findAzureConnection(connectionId: string): AzureConnection | null {
    return this.findConnection(connectionId) as AzureConnection | null;
  }

  resolveAzureConnectionAndToken(connectionId: string): { connection: AzureConnection; token: string } {
    const result = this.resolveConnectionAndToken(connectionId);
    return { connection: result.connection as AzureConnection, token: result.token };
  }

  /** @internal */
  findActionSummary(prKey: string): AzurePrSummary | null {
    return azurePrActions.findActionSummary.call(this, prKey);
  }

  getPullRequestStatus(
    connectionId: string,
    projectName: string,
    repositoryId: string,
    pullRequestId: string | number,
  ): Promise<{ status: string; lastMergeSourceCommitId: string }> {
    return azurePrActions.getPullRequestStatus.call(this, connectionId, projectName, repositoryId, pullRequestId);
  }

  getPullRequestActionSnapshot(prKey: string, _options: { fresh: true }): Promise<ReviewPrActionSnapshot> {
    return azurePrActions.getPullRequestActionSnapshot.call(this, prKey, _options);
  }

  executePullRequestAction(options: {
    prKey: string;
    action: ReviewPrAction;
    options?: ReviewPrActionOptions;
    expectedSnapshot: ReviewPrActionSnapshot;
  }): Promise<ReviewPrActionOutcome> {
    return azurePrActions.executePullRequestAction.call(this, options);
  }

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
      onAutomationChecks,
      wantsAutomationChecks = () => false,
      wantsAutomationClosure,
      onAutomationClosure,
    }: AzureManagerOptions = {} as AzureManagerOptions,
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
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      createApi: createAzureApi as any,
    });
    this.providerLabel = "azure-devops";
    this.onAutomationChecks = onAutomationChecks;
    this.wantsAutomationChecks = wantsAutomationChecks;
    this.wantsAutomationClosure = wantsAutomationClosure;
    this.onAutomationClosure = onAutomationClosure;
    this.defaultGitLogin = "";
    this.connectionNotFoundMessage = "Azure DevOps connection was not found.";
    this.syncErrorFallbackMessage = "Azure sync failed.";
    this.reviewIcon = AZURE_REVIEW_ICON;
    this.reviewColor = AZURE_REVIEW_COLOR;
    this.parentWorkspaceKind = "azure";
    this.providerDisplayName = "Azure DevOps";
    this.getDefaultReviewRoot = getDefaultReviewRoot;
  }

  /**
   * Log an Azure DevOps API call to the audit store.
   * Enriches raw request data with current audit context and URL classification.
   */
  override _logAudit(raw: AuditRaw): void {
    if (!this.auditLogStore) return;
    const classification = classifyAzureRequest(raw.method, raw.url);
    const urlInfo = parseAzureUrl(raw.url);
    this.auditLogStore.logEntry({
      ...classification,
      timestamp: new Date().toISOString(),
      connectionId: this._auditConnectionId,
      organization: urlInfo.organization,
      project: urlInfo.project,
      method: raw.method || "GET",
      url: raw.url || "",
      statusCode: raw.statusCode,
      success: raw.success !== false,
      errorMessage: raw.errorMessage || null,
      durationMs: raw.durationMs ?? null,
      userInitiated: this._auditUserInitiated,
    });
  }

  private identityCacheKey(connection: AzureConnection, token: string): string {
    const fingerprint = createHash("sha256").update(token).digest("hex");
    return [connection.profileId || "default", connection.id, connection.orgUrl, connection.login, fingerprint].join(
      "\0",
    );
  }

  private async getMyGroupIds(
    connection: AzureConnection,
    token: string,
    currentUserId: string | null,
  ): Promise<{ ids: string[]; status: AzureGroupMembershipStatus | null }> {
    if (!currentUserId) return { ids: [], status: null };
    const key = `${this.identityCacheKey(connection, token)}\0${currentUserId}`;
    const cached = this.groupMembershipCache.get(key);
    if (cached && cached.expiresAt > this.now()) return cached.pending || cached.result!;
    const pending = Promise.resolve()
      .then(() => this.azureApi.getUserGroupIds(connection, token, currentUserId))
      .then((ids): { ids: string[]; status: AzureGroupMembershipStatus } => ({
        ids,
        status: { status: "ok", count: ids.length },
      }))
      .catch((error): { ids: string[]; status: AzureGroupMembershipStatus } => {
        const message = (error as Error).message || String(error);
        const denied = /request failed \((401|403)\)/.test(message);
        const detail = denied ? `${message} (the PAT needs the "Identity (Read)" scope for group reviewers)` : message;
        this.log.warn("Azure group membership lookup failed; group review requests are not recognised", {
          connectionId: connection.id,
          err: detail,
        });
        return { ids: [], status: { status: "error", error: detail } };
      });
    const entry: GroupMembershipCacheEntry = {
      expiresAt: Number.POSITIVE_INFINITY,
      pending,
    };
    this.groupMembershipCache.set(key, entry);
    if (this.groupMembershipCache.size > 100) {
      for (const [cacheKey, value] of this.groupMembershipCache) {
        if (!value.pending && value.expiresAt <= this.now()) this.groupMembershipCache.delete(cacheKey);
      }
      while (this.groupMembershipCache.size > 100) {
        this.groupMembershipCache.delete(this.groupMembershipCache.keys().next().value!);
      }
    }
    const result = await pending;
    entry.result = result;
    entry.pending = undefined;
    entry.expiresAt =
      this.now() +
      (result.status?.status === "ok"
        ? AzureDevOpsManager.GROUP_MEMBERSHIP_TTL_MS
        : AzureDevOpsManager.GROUP_MEMBERSHIP_FAILURE_TTL_MS);
    return result;
  }

  /** @internal */
  async getAuthenticatedUserId(connection: AzureConnection, token: string): Promise<string | null> {
    const key = this.identityCacheKey(connection, token);
    const cached = this.authenticatedUserCache.get(key);
    if (cached && cached.expiresAt > this.now()) {
      if (cached.pending) return cached.pending;
      return cached.userId;
    }
    const pending = Promise.resolve()
      .then(() => this.azureApi.getAuthenticatedUser(connection, token))
      .then((user) => (typeof user?.id === "string" ? user.id.trim() || null : null))
      .catch((error) => {
        this.log.warn("Azure authenticated-user lookup failed; comment alerts are not filtered", {
          connectionId: connection.id,
          err: (error as Error).message || String(error),
        });
        return null;
      });
    const entry: { expiresAt: number; userId: string | null; pending?: Promise<string | null> } = {
      expiresAt: Number.POSITIVE_INFINITY,
      userId: null,
      pending,
    };
    this.authenticatedUserCache.set(key, entry);
    if (this.authenticatedUserCache.size > 100) {
      for (const [cacheKey, value] of this.authenticatedUserCache) {
        if (!value.pending && value.expiresAt <= this.now()) this.authenticatedUserCache.delete(cacheKey);
      }
      while (this.authenticatedUserCache.size > 100) {
        this.authenticatedUserCache.delete(this.authenticatedUserCache.keys().next().value!);
      }
    }
    const userId = await pending;
    entry.userId = userId;
    entry.pending = undefined;
    entry.expiresAt = userId
      ? Number.POSITIVE_INFINITY
      : this.now() + AzureDevOpsManager.AUTHENTICATED_USER_FAILURE_TTL_MS;
    return userId;
  }

  async verifyConnection(
    connectionInput: AzureConnectionInput,
  ): Promise<{ ok: boolean; organization: string; projectCount: number; projects: AzureProject[] }> {
    this.setAuditContext({ connectionId: connectionInput.id || "", userInitiated: true });
    const connection = normalizeConnectionInput(connectionInput);
    const token = String(connectionInput.pat || "").trim();
    if (!connection.orgUrl || !connection.login || !token) {
      throw new Error("Organization URL, login, and PAT are required.");
    }

    const projects = await this.azureApi.listProjects(connection, token);
    return {
      ok: true,
      organization: connection.orgUrl,
      projectCount: projects.length,
      projects: (projects as AzureProject[]).map((project) => ({
        id: project.id,
        name: project.name,
        description: project.description || "",
        state: project.state || "",
      })),
    };
  }

  // --- Pipelines tab (Build definitions + Pipelines run API) ---

  /** List pipelines (build definitions) with their latest run, honoring projectFilters. */
  listPipelines(options: { connectionId: string }): Promise<AzurePipelineSummary[]> {
    return azurePipelines.listPipelines.call(this, options);
  }

  /**
   * Recent runs for a single pipeline (for the expand view). Sourced from the
   * Build API so each run carries who/branch/commit/timing — `state` is filled
   * from the build `status` to keep the status-icon logic unchanged.
   */
  listPipelineRuns(options: {
    connectionId: string;
    projectName: string;
    pipelineId: number | string;
  }): Promise<AzurePipelineRun[]> {
    return azurePipelines.listPipelineRuns.call(this, options);
  }

  /**
   * On-demand detail for one run: its stages and surfaced errors, derived from a
   * single build-timeline fetch. Best-effort — returns empties if the timeline
   * is unavailable. buildId == run id.
   */
  getPipelineRunDetail(options: {
    connectionId: string;
    projectName: string;
    buildId: number | string;
  }): Promise<AzureRunDetail> {
    return azurePipelines.getPipelineRunDetail.call(this, options);
  }

  /** Seed the re-run dialog from a specific past run's branch, parameters and variables. */
  getPipelineRunSeed(options: {
    connectionId: string;
    projectName: string;
    pipelineId: number | string;
    runId: number | string;
  }): Promise<AzurePipelineRunSeed> {
    return azurePipelines.getPipelineRunSeed.call(this, options);
  }

  /**
   * Runtime parameter schema for a pipeline (name/type/default/allowed values),
   * used to render typed controls in the re-run dialog. Cached per
   * connection:project:pipeline:branch with a short TTL so opening the dialog
   * repeatedly doesn't re-hit Azure; a pipeline's YAML rarely changes mid-edit.
   * Best-effort: returns [] (rather than throwing) when the schema can't be read.
   */
  getPipelineRunParameterSchema(options: {
    connectionId: string;
    projectName: string;
    pipelineId: number | string;
    branch?: string;
  }): Promise<AzurePipelineParameterDef[]> {
    return azurePipelines.getPipelineRunParameterSchema.call(this, options);
  }

  /**
   * Branch + tag refs of a pipeline's repository, for the re-run dialog's branch
   * picker. Best-effort: returns empty lists (the field stays free-text) when the
   * definition can't be read or the repo isn't Azure Repos Git (e.g. GitHub),
   * which the git refs API can't enumerate.
   */
  listPipelineRefs(options: {
    connectionId: string;
    projectName: string;
    pipelineId: number | string;
  }): Promise<AzurePipelineRefs> {
    return azurePipelines.listPipelineRefs.call(this, options);
  }

  /**
   * Recent commits on a repo (Commits tab of the re-run branch picker). Takes
   * the repositoryId from {@link listPipelineRefs}. Best-effort: returns [] when
   * the repo id is missing or the request fails.
   */
  listPipelineCommits(options: {
    connectionId: string;
    projectName: string;
    repositoryId: string;
    top?: number;
  }): Promise<AzurePipelineCommit[]> {
    return azurePipelines.listPipelineCommits.call(this, options);
  }

  /** Lightweight status poll of a single run (for completion watching). */
  getPipelineRunStatus(options: {
    connectionId: string;
    projectName: string;
    pipelineId: number | string;
    runId: number | string;
  }): Promise<{ id: number; state: string; result?: string; webUrl: string }> {
    return azurePipelines.getPipelineRunStatus.call(this, options);
  }

  /** Cancel an in-progress build/run (buildId == run id). Throws on 401/403 — surfaced to the UI. */
  cancelBuild(options: {
    connectionId: string;
    projectName: string;
    buildId: number | string;
  }): Promise<{ id: number; status: string }> {
    return azurePipelines.cancelBuild.call(this, options);
  }

  /**
   * Everything an agent needs about one finished run: the build (branch, commit, the repository it built) and the
   * timeline records with their log ids and error messages. Throws when the build cannot be read — unlike
   * getPipelineRunDetail, an agent started on a run it cannot see is useless.
   */
  getPipelineRunForAgent(options: { connectionId: string; projectName: string; buildId: number }): Promise<{
    facts: PipelineRunFacts;
    status: string;
    repository: { id: string; name: string; type: string; url: string } | null;
  }> {
    return azurePipelines.getPipelineRunForAgent.call(this, options);
  }

  /** Raw text of one step log of a build. */
  getBuildStepLog(options: {
    connectionId: string;
    projectName: string;
    buildId: number;
    logId: number;
  }): Promise<string> {
    return azurePipelines.getBuildStepLog.call(this, options);
  }

  /** Concatenate a build's step/job logs into one raw text document for download. */
  getBuildLogText(options: { connectionId: string; projectName: string; buildId: number | string }): Promise<string> {
    return azurePipelines.getBuildLogText.call(this, options);
  }

  /** Queue a new run. Throws on 401/403 (PAT lacks Build read & execute) — surfaced to the UI. */
  runPipeline(options: {
    connectionId: string;
    projectName: string;
    pipelineId: number | string;
    branch?: string;
    parameters?: Record<string, string>;
    variables?: Array<{ name: string; value: string; isSecret?: boolean }>;
  }): Promise<{ id: number; state: string; result?: string; webUrl: string }> {
    return azurePipelines.runPipeline.call(this, options);
  }

  async sync({
    connections = [] as AzureConnection[],
    workspaces = [] as ReviewWorkspace[],
    gitSnapshots = {} as Record<string, unknown>,
    activeProfileId = "default",
  } = {}) {
    let remainingAutomationCheckFetches = 20;
    let skipThroughCursor = Boolean(this.automationCheckCursor);
    let lastCheckedKey = "";
    const snapshot = await this.syncCore(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { connections: connections as any, workspaces, gitSnapshots, activeProfileId },
      {
        wantsAutomationClosure: this.wantsAutomationClosure,
        onAutomationClosure: this.onAutomationClosure,
        createConnectionSnapshot: (connection, persistedState) =>
          createConnectionSnapshot(connection as unknown as AzureConnection, persistedState),
        fetchConnectionPrs: (connection, token, ctx) =>
          this._fetchAzureConnectionPrs(connection as unknown as AzureConnection, token, {
            ...ctx,
            takeAutomationChecks: (summary: Record<string, unknown>) => {
              if (!this.wantsAutomationChecks(summary)) return false;
              const key = String(summary.prKey || "");
              if (skipThroughCursor) {
                if (key === this.automationCheckCursor) skipThroughCursor = false;
                return false;
              }
              if (remainingAutomationCheckFetches <= 0) return false;
              remainingAutomationCheckFetches -= 1;
              lastCheckedKey = key;
              return true;
            },
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any),
        isPrResolved: (existing) => (existing as AzurePrSummary | undefined)?.pullRequest?.status !== "active",
        resolveStalePr: (ws, existing, conn, token) =>
          this._resolveStaleAzurePr(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            ws as any,
            existing as AzurePrSummary | undefined,
            conn as unknown as AzureConnection,
            token,
          ),
      },
    );
    this.automationCheckCursor = remainingAutomationCheckFetches === 0 ? lastCheckedKey : "";
    return snapshot;
  }

  /**
   * Azure-specific per-connection PR walk: project → repository → PR, fetching
   * each PR's threads to compute vote/comment state. This is the one part of
   * sync() that's genuinely provider-specific (GitHub's equivalent runs 2
   * search queries with dedup instead) — everything else lives in
   * BaseProviderManager.syncCore.
   */
  async _fetchAzureConnectionPrs(
    connection: AzureConnection,
    token: string,
    ctx: {
      workspaces: ReviewWorkspace[];
      gitSnapshots: Record<string, unknown>;
      activeProfileId: string;
      seedingConnection: boolean;
      visibleSummaries: AzurePrSummary[];
      trackedPullRequests: Record<string, TrackedPullRequest>;
      detailMap: Record<string, AzurePrSummary>;
      newActivityEvents: unknown[];
      connectionSnapshot?: Record<string, unknown>;
      takeAutomationChecks?: (summary: Record<string, unknown>) => boolean;
    },
  ): Promise<void> {
    const {
      workspaces,
      gitSnapshots,
      activeProfileId,
      seedingConnection,
      visibleSummaries,
      trackedPullRequests,
      detailMap,
      newActivityEvents,
    } = ctx;

    const currentUserId = await this.getAuthenticatedUserId(connection, token);
    const membership = await this.getMyGroupIds(connection, token, currentUserId);
    if (membership.status && ctx.connectionSnapshot) ctx.connectionSnapshot.groupMembership = membership.status;
    const myGroupIds = new Set(membership.ids);

    const projects = (await this.azureApi.listProjects(connection, token)) as AzureProject[];
    const filteredProjects = connection.projectFilters?.length
      ? projects.filter(
          (project) =>
            connection.projectFilters!.includes(project.name) || connection.projectFilters!.includes(project.id),
        )
      : projects;

    for (const project of filteredProjects) {
      const pullRequests = (await this.azureApi.listPullRequestsByProject(connection, token, project.name)) as Array<{
        pullRequestId: string | number;
        repository: { id: string; name: string };
        [key: string]: unknown;
      }>;
      for (const pr of pullRequests) {
        if (connection.repositoryFilters?.length) {
          const matchesRepository =
            connection.repositoryFilters.includes(pr.repository?.id) ||
            connection.repositoryFilters.includes(pr.repository?.name);
          if (!matchesRepository) {
            continue;
          }
        }

        const threads = (await this.azureApi.listThreads(
          connection,
          token,
          project.name,
          pr.repository.id,
          pr.pullRequestId,
        )) as Array<Record<string, unknown>>;
        const prKey = createPullRequestKey(connection.id, pr.repository.id, pr.pullRequestId);
        const tracked = this.reviewStore.getTrackedPullRequest(prKey) || {};
        const { summary, internals } = buildPullRequestSummary({
          connection,
          pr: pr as Record<string, unknown>,
          projectName: project.name,
          threads,
          tracked,
          workspaces: workspaces as Array<{ id: string; profileId?: string; [key: string]: unknown }>,
          gitSnapshots,
          activeProfileId,
          currentUserId,
          myGroupIds,
          now: this.now,
        });
        const typedSummary = summary as AzurePrSummary;
        if (ctx.takeAutomationChecks?.(typedSummary as unknown as Record<string, unknown>)) {
          try {
            const [statuses, policyEvaluations] = await Promise.all([
              this.azureApi.listPullRequestStatuses(
                connection,
                token,
                project.name,
                pr.repository.id,
                pr.pullRequestId,
              ),
              this.azureApi.listPolicyEvaluations(connection, token, project.name, project.id, pr.pullRequestId),
            ]);
            typedSummary.checks = buildCheckSummary({
              statuses: statuses as NonNullable<Parameters<typeof buildCheckSummary>[0]>["statuses"],
              policyEvaluations: policyEvaluations as NonNullable<
                Parameters<typeof buildCheckSummary>[0]
              >["policyEvaluations"],
            }) as AzurePrSummary["checks"];
            this.onAutomationChecks?.(
              typedSummary as unknown as Record<string, unknown>,
              new Date(this.now()).toISOString(),
            );
          } catch (error) {
            this.log.warn("automation check polling failed", { prKey, err: (error as Error).message || String(error) });
          }
        }
        const typedInternals = internals as Record<string, unknown>;
        visibleSummaries.push(typedSummary);

        const { events, lastNotifiedActivityAt } = this._detectAzureReviewActivityDeltas({
          connection,
          tracked,
          summary: typedSummary,
          internals: typedInternals,
          currentUserId,
          seedingConnection,
        });
        newActivityEvents.push(...events);

        if (this.reviewBridgeStore?.syncPullRequest) {
          try {
            await this.reviewBridgeStore.syncPullRequest(typedSummary);
          } catch (error) {
            this.log.warn("review bridge sync failed", { prKey, err: (error as Error).message || String(error) });
          }
        }
        trackedPullRequests[prKey] = {
          ...(tracked || {}),
          key: prKey,
          connectionId: connection.id,
          pullRequestId: pr.pullRequestId,
          repositoryId: pr.repository.id,
          projectName: project.name,
          repositoryName: pr.repository.name,
          reviewWorkspaceId: typedSummary.reviewWorkspaceId || tracked.reviewWorkspaceId || "",
          lastRemoteActivityAt: typedSummary.lastRemoteActivityAt,
          lastVoteSignature: typedInternals.voteSignature as string | null,
          reviewerVotes: typedInternals.reviewerVotes as Record<string, { vote: number; commitId: string }>,
          lastMergeStatus: typedSummary.pullRequest?.mergeStatus,
          lastSourceCommitId: typedSummary.pullRequest?.sourceCommitId,
          lastDraftState: typedSummary.pullRequest?.isDraft === true ? "draft" : "ready",
          lastConcernsMe: azurePullRequestConcernsMe(typedSummary),
          lastSeenActivityAt: tracked.lastSeenActivityAt || null,
          lastNotifiedActivityAt: lastNotifiedActivityAt as string | null,
        };
        detailMap[prKey] = {
          ...(detailMap[prKey] || {}),
          ...typedSummary,
          threads: carryOverCodeSnippets(detailMap[prKey]?.threads, typedSummary.threads),
        };
      }
    }
  }

  /**
   * Fetch a single stale/inactive PR by id and return either its updated
   * state or (on a confirmed 404/410) a terminal "completed" summary. Returns
   * null on any other failure so BaseProviderManager.syncCore leaves the
   * existing detailMap entry untouched and retries on the next poll instead
   * of mislabeling a still-active PR.
   */
  async _resolveStaleAzurePr(
    ws: ReviewWorkspace,
    existing: AzurePrSummary | undefined,
    conn: AzureConnection,
    token: string,
  ): Promise<AzurePrSummary | null> {
    const key = ws.review!.prKey!;
    try {
      const pr = (await this.azureApi.getPullRequestById(
        conn,
        token,
        ws.review!.project?.name || "",
        ws.review!.repository?.id || "",
        ws.review!.pullRequest?.id || "",
      )) as { status?: string; closedDate?: string | null };
      return {
        ...(existing || {}),
        connectionId: ws.review!.connectionId || "",
        project: ws.review!.project as AzurePrSummary["project"],
        repository: ws.review!.repository as AzurePrSummary["repository"],
        prKey: key,
        pullRequest: {
          ...((existing?.pullRequest || ws.review!.pullRequest || {}) as AzurePrSummary["pullRequest"]),
          // Truthiness, not ??: a previous pass in this session may have left an
          // empty id on the snapshot, and "" would satisfy ?? and stay stuck.
          id: existing?.pullRequest?.id || ws.review!.pullRequest?.id || "",
          status: pr.status || "completed",
          closedDate: pr.closedDate ?? undefined,
        },
      };
    } catch (error) {
      // Azure's requestJson embeds the HTTP status in the thrown message, e.g.
      // "Azure DevOps request failed (404): ...". Only a 404/410 means the PR
      // is genuinely gone — any other failure (network blip, 500, timeout,
      // unparseable status) is transient, so leave detailMap[key] untouched
      // and let the next poll cycle retry the check instead of permanently
      // mislabeling a still-active PR as completed.
      const message = (error as Error).message || String(error);
      const statusMatch = message.match(/request failed \((\d+)\)/);
      const statusCode = statusMatch ? Number(statusMatch[1]) : undefined;
      if (statusCode !== 404 && statusCode !== 410) {
        this.log.warn("stale PR check failed, will retry next poll", { prKey: key, statusCode, err: message });
        return null;
      }
      this.log.warn("stale PR confirmed gone, marking completed", { prKey: key, statusCode, err: message });
      return {
        ...(existing || {}),
        connectionId: ws.review!.connectionId || "",
        project: ws.review!.project as AzurePrSummary["project"],
        repository: ws.review!.repository as AzurePrSummary["repository"],
        prKey: key,
        pullRequest: {
          ...((existing?.pullRequest || ws.review!.pullRequest || {}) as AzurePrSummary["pullRequest"]),
          id: existing?.pullRequest?.id || ws.review!.pullRequest?.id || "",
          status: (ws.review as { automationProbe?: boolean }).automationProbe ? "abandoned" : "completed",
        },
      };
    }
  }

  /**
   * Compare a PR summary against its tracked state and emit review-activity
   * events for changes caused by people other than the current user.
   *
   * Returns `{ events, lastNotifiedActivityAt }`. The caller persists the new
   * marker in the tracked store so the next poll starts from here.
   *
   * On the connection's first sync (seedingConnection=true) we silently seed
   * every PR's marker to avoid a flood of "new" events at app startup.
   */
  _detectAzureReviewActivityDeltas({
    connection,
    tracked,
    summary: summaryIn,
    internals,
    currentUserId,
    seedingConnection,
  }: {
    connection: AzureConnection;
    tracked: TrackedPullRequest;
    summary: AzurePrSummary;
    internals: Record<string, unknown>;
    currentUserId: string | null;
    seedingConnection: boolean;
  }): { events: import("./shared/review-activity.js").ReviewActivityEvent[]; lastNotifiedActivityAt: string | null } {
    // Cast to the ReviewSummaryRef shape expected by buildReviewActivityEvent
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const summary = summaryIn as any;
    const nowIso = new Date(this.now()).toISOString();
    const events: import("./shared/review-activity.js").ReviewActivityEvent[] = [];

    if (seedingConnection) {
      return {
        events,
        lastNotifiedActivityAt: seedNotifiedTimestamp(summary, nowIso),
      };
    }

    const prevNotifiedAt = tracked.lastNotifiedActivityAt || "";

    // A PR that is not mine to review or author stays silent, but its cursor
    // keeps moving so becoming a reviewer later does not replay its history.
    if (!azurePullRequestConcernsMe(summaryIn)) {
      return {
        events,
        lastNotifiedActivityAt: seedNotifiedTimestamp(summary, nowIso),
      };
    }

    const isReviewer = summary.role === "reviewer";
    const becameMine = Boolean(prevNotifiedAt) && tracked.lastConcernsMe === false;
    if (!prevNotifiedAt || becameMine) {
      if (isReviewer) {
        const author = summary.author.displayName || summary.author.uniqueName || "Unknown author";
        const prLabel = `${summary.project.name} / ${summary.repository.name} — ${summary.pullRequest.title}`;
        events.push(
          buildReviewActivityEvent({
            provider: "azure-devops",
            summary,
            kind: "pr-new",
            at: (becameMine ? nowIso : summary.lastRemoteActivityAt) || nowIso,
            title: becameMine ? `Review requested: ${prLabel}` : `New pull request: ${prLabel}`,
            body: `#${summary.pullRequest.id} by ${author}`,
            actor: { login: summary.author.uniqueName, displayName: author },
          }),
        );
      }
      return {
        events,
        lastNotifiedActivityAt: seedNotifiedTimestamp(summary, nowIso),
      };
    }

    const wasDraft = tracked.lastDraftState === "draft";
    if (isReviewer && wasDraft && summary.pullRequest.isDraft !== true) {
      events.push(
        buildReviewActivityEvent({
          provider: "azure-devops",
          summary,
          kind: "pr-ready",
          at: nowIso,
          title: `Ready for review: ${summary.repository.name} #${summary.pullRequest.id}`,
          body: truncateBody(summary.pullRequest.title),
        }),
      );
    }

    // 1) New comments from other people.
    const newComments = filterNewComments({
      comments: internals.commentsByOthers as AzureComment[],
      sinceIsoString: prevNotifiedAt,
      isSelf: (author) => isAzureCommentByCurrentUser(author as { id?: string } | null | undefined, currentUserId),
      getTimestamp: (comment) => comment.lastUpdatedDate || comment.publishedDate,
      getAuthor: (comment) => comment.author,
    });
    if (newComments.length > 0) {
      const latest = [...newComments].sort(
        (a, b) => parseDate(a.lastUpdatedDate || a.publishedDate) - parseDate(b.lastUpdatedDate || b.publishedDate),
      )[newComments.length - 1];
      const actor = {
        login: latest.author?.uniqueName || "",
        displayName: latest.author?.displayName || latest.author?.uniqueName || "Someone",
      };
      const commentTarget =
        latest.id != null && latest.threadId != null
          ? { kind: "azure-thread-comment" as const, threadId: String(latest.threadId), commentId: String(latest.id) }
          : undefined;
      const title =
        newComments.length > 1
          ? `${newComments.length} new comments on ${summary.repository.name} #${summary.pullRequest.id}`
          : `New comment on ${summary.repository.name} #${summary.pullRequest.id}`;
      events.push(
        buildReviewActivityEvent({
          provider: "azure-devops",
          summary,
          kind: "pr-new-comment",
          at: latest.lastUpdatedDate || latest.publishedDate || nowIso,
          title,
          body: truncateBody(`${actor.displayName}: ${latest.content || ""}`),
          actor,
          commentTarget,
        }),
      );
    }

    // 2) Vote change by a reviewer other than the current user.
    if (tracked.lastVoteSignature && tracked.lastVoteSignature !== (internals.voteSignature as string | undefined)) {
      const prevMap = parseAzureVoteSignature(tracked.lastVoteSignature);
      const currMap = parseAzureVoteSignature(internals.voteSignature as string | undefined);
      const changedIds = diffSignatureKeys(prevMap, currMap, internals.myReviewerId as string | undefined);
      const reviewerMap = internals.reviewerMap as Map<
        string,
        {
          id: string;
          displayName: string;
          uniqueName: string;
          vote: number;
          isRequired: boolean;
          hasDeclined: boolean;
          isContainer: boolean;
        }
      >;
      const changedReviewers = changedIds
        .map((id) => reviewerMap.get(id))
        .filter((reviewer) => reviewer && !identityMatches(connection.login, reviewer));
      if (changedReviewers.length > 0) {
        const reviewer = changedReviewers[0]!;
        const voteLabel =
          reviewer.vote >= 10
            ? "approved"
            : reviewer.vote === 5
              ? "approved with suggestions"
              : reviewer.vote === -5
                ? "is waiting for the author"
                : reviewer.vote <= -10
                  ? "rejected the changes"
                  : "reset their vote";
        events.push(
          buildReviewActivityEvent({
            provider: "azure-devops",
            summary,
            kind: "pr-vote-changed",
            at: nowIso,
            title: `Review updated on ${summary.repository.name} #${summary.pullRequest.id}`,
            body: truncateBody(`${reviewer.displayName} ${voteLabel}.`),
            actor: { login: reviewer.uniqueName, displayName: reviewer.displayName },
            urgency: reviewer.vote <= -10 ? "urgent" : "normal",
          }),
        );
      }
    }

    // 3) Source branch updated — only notify when the pusher is someone else.
    if (
      tracked.lastSourceCommitId &&
      tracked.lastSourceCommitId !== (internals.sourceCommitId as string | undefined) &&
      internals.sourceCommitId
    ) {
      type GitIdentity = {
        name?: string;
        email?: string;
        mailAddress?: string;
        uniqueName?: string;
        displayName?: string;
      };
      const pusher = (internals.sourceCommitter || internals.sourceCommitAuthor || null) as GitIdentity | null;
      // Azure git-commit identity uses `{ name, email }` while user identity
      // uses `{ uniqueName, mailAddress, displayName }` — normalize before
      // comparing so a push by the current user is correctly self-filtered.
      const pusherIdentity = pusher
        ? {
            ...pusher,
            mailAddress: pusher.email || pusher.mailAddress || "",
            uniqueName: pusher.email || pusher.uniqueName || "",
            displayName: pusher.name || pusher.displayName || "",
          }
        : null;
      if (!identityMatches(connection.login, pusherIdentity)) {
        events.push(
          buildReviewActivityEvent({
            provider: "azure-devops",
            summary,
            kind: "pr-source-updated",
            at: (internals.latestCommitAt as string | undefined) || nowIso,
            title: `${summary.repository.name} #${summary.pullRequest.id} has new commits`,
            body: truncateBody(pusher?.name ? `${pusher.name} pushed updates.` : "New commits were pushed."),
            actor: pusher ? { login: pusher.email || "", displayName: pusher.name || "" } : null,
          }),
        );
      }
    }

    // 4) Merge status turned bad (conflicts, policy rejection) — urgent for the author.
    if (
      summary.role === "author" &&
      tracked.lastMergeStatus &&
      tracked.lastMergeStatus !== (internals.mergeStatus as string | undefined)
    ) {
      const normalized = String(internals.mergeStatus || "").toLowerCase();
      const isBad =
        normalized.includes("conflict") ||
        normalized.includes("fail") ||
        normalized.includes("reject") ||
        normalized === "rejectedbypolicy";
      if (isBad) {
        events.push(
          buildReviewActivityEvent({
            provider: "azure-devops",
            summary,
            kind: "pr-merge-status-changed",
            at: nowIso,
            title: `${summary.repository.name} #${summary.pullRequest.id} needs attention`,
            body: truncateBody(`Merge status: ${internals.mergeStatus}`),
            urgency: "urgent",
          }),
        );
      }
    }

    return {
      events,
      lastNotifiedActivityAt: events.length > 0 ? nowIso : prevNotifiedAt,
    };
  }

  async ensurePullRequestDetail(
    prKey: string,
    { workspaces = [] as ReviewWorkspace[], force = false } = {},
  ): Promise<AzurePrSummary> {
    assertPrKeyBelongsToProvider("azure-devops", prKey);
    const current = (this.snapshot.pullRequests[prKey] || this.findSummary(prKey)) as AzurePrSummary | null;
    if (!current) {
      throw new Error("Pull request is not available in the current Azure snapshot.");
    }
    if (!force && Array.isArray(current.changedFiles) && current.checks?.items) {
      return current;
    }

    this.setAuditContext({ connectionId: current.connectionId || "", userInitiated: true });
    const connection = this.findConnection(current.connectionId) as AzureConnection | null;
    if (!connection) {
      throw new Error("Azure DevOps connection was not found.");
    }
    const token = this.credentialStore.getSecret(connection.tokenRef);
    if (!token) {
      throw new Error("PAT is missing.");
    }

    const workspace: ReviewWorkspace | undefined =
      (findWorkspaceForPullRequest(workspaces as Array<{ id: string; [key: string]: unknown }>, prKey) as
        ReviewWorkspace | undefined) ||
      (current.existingWorkspaceId
        ? (workspaces as ReviewWorkspace[]).find((entry) => entry.id === current.existingWorkspaceId)
        : undefined);
    // Local git reads (read-only: merge-tree leaves the worktree and index alone) do not depend on the remote
    // reads, so they run alongside them. checkLocalMerge never rejects and the other read is caught, so an early
    // remote failure leaves nothing unhandled.
    const localReads = Promise.all([
      workspace?.cwd
        ? this.listLocalChangedFiles(workspace.cwd, current.pullRequest!.targetRefName || "").catch(() => [])
        : [],
      workspace?.cwd ? this.checkLocalMerge(workspace.cwd, current.pullRequest!.targetRefName || "") : null,
    ]);

    const [changes, pullRequestStatuses, policyEvaluations, serverConflicts] = await Promise.all([
      this.azureApi
        .listIterationChanges(connection, token, current.project!.name, current.repository!.id, current.pullRequest!.id)
        .catch(() => []),
      this.azureApi
        .listPullRequestStatuses(
          connection,
          token,
          current.project!.name,
          current.repository!.id,
          current.pullRequest!.id,
        )
        .catch(() => []),
      this.azureApi
        .listPolicyEvaluations(connection, token, current.project!.name, current.project!.id, current.pullRequest!.id)
        .catch(() => []),
      current.pullRequest?.mergeStatus === "conflicts"
        ? this.azureApi
            .listPullRequestConflicts(
              connection,
              token,
              current.project!.name,
              current.repository!.id,
              current.pullRequest!.id,
            )
            .then(mapAzureConflicts)
            .catch((): ServerConflictFile[] | null => null)
        : ([] as ServerConflictFile[]),
    ]);
    const [localChanges, localMergeCheck] = await localReads;

    const enrichedThreads = workspace?.cwd
      ? await this.readThreadCodeSnippets(
          workspace.cwd,
          current.threads || [],
          current.pullRequest!.targetRefName || "",
        ).catch(() => current.threads || [])
      : current.threads || [];

    // Fetch build details for timestamps (for all checks with buildId)
    type PolicyEval = { context?: { buildId?: string | number | null } };
    const buildIds = [
      ...new Set((policyEvaluations as PolicyEval[]).map((e) => e?.context?.buildId).filter(Boolean)),
    ] as Array<string | number>;
    const buildDetails: Record<string, unknown> = {};
    if (buildIds.length) {
      const details = await Promise.all(
        buildIds.map((id) =>
          this.azureApi.fetchBuildDetail(connection, token, current.project!.name, id).catch(() => null),
        ),
      );
      for (const detail of details as Array<{ id?: string | number } | null>) {
        if (detail?.id) buildDetails[String(detail.id)] = detail;
      }
    }

    const checksResult = buildCheckSummary({
      policyEvaluations: policyEvaluations as any, // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: runtime policy evaluation shape is open-ended ADO API JSON
      statuses: pullRequestStatuses as any, // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: runtime status shape is open-ended ADO API JSON
      buildDetails: buildDetails as any, // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: runtime build detail shape is open-ended ADO API JSON
    });

    // Fetch build timeline errors for failed checks that have a buildId
    type CheckItem = {
      id?: string;
      state?: string;
      buildId?: string | number | null;
      errorMessage?: string;
      [key: string]: unknown;
    };
    const failedWithBuild = ((checksResult.items as CheckItem[]) || []).filter(
      (item) => item.state === "failed" && item.buildId && !item.errorMessage,
    );
    if (failedWithBuild.length) {
      const errorResults = await Promise.all(
        failedWithBuild.map((item) =>
          this.azureApi
            .fetchBuildErrors(connection, token, current.project!.name, item.buildId)
            .then((msg) => ({ id: item.id, errorMessage: msg as string })),
        ),
      );
      const errorMap = new Map(errorResults.filter((e) => e.errorMessage).map((e) => [e.id, e.errorMessage]));
      if (errorMap.size) {
        checksResult.items = (checksResult.items as CheckItem[]).map((item) =>
          errorMap.has(item.id) ? { ...item, errorMessage: errorMap.get(item.id) } : item,
        );
      }
    }

    const next: AzurePrSummary = {
      ...current,
      changedFiles: changes,
      localChangedFiles: localChanges,
      serverConflicts,
      localMergeCheck,
      threads: enrichedThreads as AzureThread[],
      checks: checksResult as AzurePrSummary["checks"],
      existingWorkspaceId: workspace?.id || current.existingWorkspaceId || "",
      reviewWorkspaceId: ownedReviewWorkspaceId(
        workspace as ReviewWorkspace | undefined,
        "azure-devops",
        current.reviewWorkspaceId,
      ),
    };

    this.onAutomationChecks?.(next as unknown as Record<string, unknown>, new Date(this.now()).toISOString());

    this.setSnapshot({
      ...this.snapshot,
      pullRequests: {
        ...this.snapshot.pullRequests,
        [prKey]: next as unknown as (typeof this.snapshot.pullRequests)[string],
      },
    });
    if (this.reviewBridgeStore?.syncPullRequest) {
      try {
        await this.reviewBridgeStore.syncPullRequest(next);
      } catch (error) {
        this.log.warn("review bridge detail sync failed", { prKey, err: (error as Error).message || String(error) });
      }
    }
    return next;
  }

  async rerunCheck(prKey: string, checkItem: AzureCheckItem): Promise<AzurePrSummary> {
    assertPrKeyBelongsToProvider("azure-devops", prKey);
    const current = this.snapshot.pullRequests?.[prKey] as AzurePrSummary | undefined;
    if (!current) throw new Error(`PR ${prKey} not found in snapshot`);
    const connection = this.findConnection(current.connectionId) as AzureConnection | null;
    if (!connection) throw new Error(`Connection not found for PR ${prKey}`);
    const token = this.credentialStore.getSecret(connection.tokenRef);
    if (!token) throw new Error(`No credentials found for connection "${connection.label || connection.id}"`);
    this.setAuditContext({ connectionId: connection.id, userInitiated: true });

    if (checkItem.kind === "policy" && checkItem.evaluationId) {
      this.log.info("re-evaluating policy", { evaluationId: checkItem.evaluationId, prKey });
      await this.azureApi.reEvaluatePolicy(
        connection,
        token,
        current.project!.name,
        current.project!.id,
        checkItem.evaluationId,
      );
    } else {
      throw new Error(
        `Cannot re-run check "${checkItem.name || checkItem.id}": kind=${checkItem.kind}, evaluationId=${checkItem.evaluationId || "missing"}`,
      );
    }

    // Refresh checks after re-run
    return this.ensurePullRequestDetail(prKey, { force: true });
  }

  async readThreadCodeSnippets(cwd: string, threads: AzureThread[] = [], targetRefName = ""): Promise<AzureThread[]> {
    if (!cwd || !threads.length) return threads;
    const targetBranch = stripRefsPrefix(targetRefName);
    const filesNeeded = new Map<string, AzureThread[]>();
    for (const thread of threads) {
      if (thread.filePath && thread.lineStart) {
        const key = thread.filePath;
        if (!filesNeeded.has(key)) {
          filesNeeded.set(key, []);
        }
        filesNeeded.get(key)!.push(thread);
      }
    }
    if (!filesNeeded.size) return threads;

    const snippetMap = new Map<string, string>();
    for (const [filePath] of filesNeeded) {
      try {
        const normalizedPath = filePath.startsWith("/") ? filePath.slice(1) : filePath;
        const result = await this.execFileText(
          "git",
          ["diff", `origin/${targetBranch}...HEAD`, "--unified=4", "--", normalizedPath],
          { cwd, env: sanitizeGitEnvironment() },
        );
        if (result.stdout) {
          snippetMap.set(filePath, result.stdout);
        }
      } catch {
        // file may not exist in diff
      }
    }

    return threads.map((thread) => {
      if (!thread.filePath || !thread.lineStart) return thread;
      const fullDiff = snippetMap.get(thread.filePath);
      if (!fullDiff) return thread;

      // Extract the relevant hunk around the comment lines
      const lines = fullDiff.split(/\r?\n/);
      const contextLines: string[] = [];
      let inRelevantHunk = false;
      let currentNewLine = 0;
      const targetStart = Math.max(1, thread.lineStart - 2);
      const targetEnd = (thread.lineEnd || thread.lineStart) + 2;

      for (const line of lines) {
        // eslint-disable-next-line security/detect-unsafe-regex -- git diff hunk header; bounded by \d+ quantifiers, no exponential backtracking path
        const hunkMatch = line.match(/^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
        if (hunkMatch) {
          currentNewLine = Number.parseInt(hunkMatch[1], 10);
          inRelevantHunk = currentNewLine <= targetEnd + 10;
          if (inRelevantHunk) contextLines.push(line);
          continue;
        }
        if (!inRelevantHunk) continue;

        if (line.startsWith("-")) {
          if (currentNewLine >= targetStart && currentNewLine <= targetEnd + 5) {
            contextLines.push(line);
          }
        } else {
          if (line.startsWith("+")) {
            if (currentNewLine >= targetStart && currentNewLine <= targetEnd) {
              contextLines.push(`${String(currentNewLine).padStart(4)} ${line}`);
            }
            currentNewLine++;
          } else {
            if (currentNewLine >= targetStart && currentNewLine <= targetEnd) {
              contextLines.push(`${String(currentNewLine).padStart(4)} ${line}`);
            }
            currentNewLine++;
          }
        }
        if (currentNewLine > targetEnd + 5) {
          inRelevantHunk = false;
        }
      }

      return {
        ...thread,
        codeSnippet: contextLines.length > 0 ? contextLines.join("\n") : "",
      };
    });
  }

  async ensureCacheRepo({
    connection,
    token,
    repository,
    reviewRoot,
  }: {
    connection: AzureConnection;
    token: string;
    repository: { id?: string; name: string; remoteUrl?: string };
    reviewRoot: string;
  }): Promise<string> {
    return this.ensureCacheRepoAt({
      connectionId: connection.id,
      repoIdentifier: repository.id || repository.name,
      repoLabel: repository.name,
      remoteUrl: repository.remoteUrl!,
      reviewRoot: normalizeReviewRoot(reviewRoot),
      token,
      login: connection.login,
    });
  }

  async prepareManagedReviewCheckout({
    summary,
    connection,
    token,
    reviewRoot,
    isolatedId,
  }: {
    summary: AzurePrSummary;
    connection: AzureConnection;
    token: string;
    reviewRoot: string;
    isolatedId?: string;
  }): Promise<{ mode: string; rootPath: string; cacheRepoPath: string; sourceBranch: string; targetBranch: string }> {
    try {
      const remoteUrl = firstNonEmpty(
        summary.repository?.remoteUrl,
        buildRepositoryRemoteUrl(
          connection,
          summary.project?.name || "",
          summary.repository?.name || summary.repository?.id || "",
        ),
      );
      if (!remoteUrl) {
        throw new Error("Pull request repository clone URL is missing.");
      }

      const sourceBranch = stripRefsPrefix(summary.pullRequest!.sourceRefName || "");
      if (!sourceBranch) {
        throw new Error("Pull request source branch is missing.");
      }

      const targetBranch = stripRefsPrefix(summary.pullRequest!.targetRefName || "");
      if (!targetBranch) {
        throw new Error("Pull request target branch is missing.");
      }

      const repository: { id?: string; name: string; remoteUrl?: string } = {
        ...summary.repository,
        name: summary.repository?.name || summary.repository?.id || "",
        remoteUrl,
      };
      const cacheRepoPath = await this.ensureCacheRepo({ connection, token, repository, reviewRoot });
      const worktreePath = path.join(
        normalizeReviewRoot(reviewRoot),
        "reviews",
        shortPathKey(connection.id, "connection"),
        `pr-${summary.pullRequest!.id}${isolatedId ? `-review-${isolatedId}` : ""}`,
      );
      const localBranch = `pr-${summary.pullRequest!.id}-${sanitizePathSegment(sourceBranch)}${isolatedId ? `-review-${isolatedId}` : ""}`;

      await this.ensureManagedWorktree({
        cacheRepoPath,
        worktreePath,
        localBranch,
        sourceBranch,
        // Azure fetches the PR's raw source/target ref names as-is (Azure's
        // API can return refs in shapes other than refs/heads/*).
        fetchRefspecs: [
          `+${summary.pullRequest!.sourceRefName}:refs/remotes/origin/${sourceBranch}`,
          `+${summary.pullRequest!.targetRefName}:refs/remotes/origin/${targetBranch}`,
        ],
        remoteUrl,
        login: connection.login,
        token,
      });

      return {
        mode: "managed-worktree",
        rootPath: worktreePath,
        cacheRepoPath,
        sourceBranch,
        targetBranch,
      };
    } catch (error) {
      const friendlyMessage = formatReviewWorkspaceError(error, reviewRoot);
      if (friendlyMessage) {
        throw new Error(friendlyMessage, { cause: error });
      }
      throw error;
    }
  }

  buildReviewMetadata(
    summary: AzurePrSummary,
    checkout: ReviewCheckout,
    extra: { parentWorkspaceId?: string; previousReview?: Partial<ReviewInfo> | null } = {},
  ) {
    const review = {
      provider: "azure-devops",
      prKey: summary.prKey,
      connectionId: summary.connectionId,
      orgUrl: summary.orgUrl,
      parentWorkspaceId: extra.parentWorkspaceId || "",
      project: clone(summary.project),
      repository: clone(summary.repository),
      sourceRepository: summary.sourceRepository ? clone(summary.sourceRepository) : null,
      pullRequest: clone(summary.pullRequest),
      role: summary.role,
      checkout: {
        mode: checkout.mode,
        rootPath: checkout.rootPath,
        cacheRepoPath: checkout.cacheRepoPath || "",
      },
    };
    const sourceBaselineSha = carryOverSourceBaseline(extra.previousReview, review as unknown as Partial<ReviewInfo>);
    return sourceBaselineSha ? { ...review, sourceBaselineSha } : review;
  }

  buildManagedReviewPaths(
    summary: AzurePrSummary | null | undefined,
    { profileId = "default", workspaces = [] as ReviewWorkspace[] } = {},
  ) {
    const connection = this.findConnection(summary?.connectionId || "") as AzureConnection | null;
    if (!connection || !summary?.pullRequest?.id) {
      return null;
    }

    const parentAzureWorkspace =
      (workspaces || []).find(
        (workspace) => workspace.kind === "azure" && (workspace.profileId || "default") === (profileId || "default"),
      ) || null;
    const reviewRoot = parentAzureWorkspace?.cwd || connection.reviewRoot || getDefaultReviewRoot();

    return {
      parentWorkspaceId: parentAzureWorkspace?.id || "",
      reviewRoot: normalizeReviewRoot(reviewRoot),
      cacheRepoPath: path.join(
        normalizeReviewRoot(reviewRoot),
        "repos",
        shortPathKey(connection.id, "connection"),
        shortPathKey(summary.repository?.id || summary.repository?.name, "repository"),
      ),
      rootPath: path.join(
        normalizeReviewRoot(reviewRoot),
        "reviews",
        shortPathKey(connection.id, "connection"),
        `pr-${summary.pullRequest.id}`,
      ),
    };
  }

  async openReviewWorkspace({
    state,
    prKey,
    workspaceId = "",
    callerProfileId = "",
    forceReview = false,
    isolated = false,
  }: {
    state: { workspaces: ReviewWorkspace[]; windowSlots?: Array<{ profileId?: string }>; tabTemplates?: unknown[] };
    prKey: string;
    workspaceId?: string;
    /** Profile of the window that initiated the action — used as defensive
     * fallback when the connection has no profileId (legacy/pre-migration). */
    callerProfileId?: string;
    /** Build a managed review checkout even when the author's own workspace
     * sits on the PR's source branch. */
    forceReview?: boolean;
    isolated?: boolean;
  }) {
    assertPrKeyBelongsToProvider("azure-devops", prKey);
    return this.openReviewWorkspaceCore(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { state: state as any, prKey, workspaceId, callerProfileId, forceReview, isolated },
      {
        ensurePullRequestDetail: (key, opts) => this.ensurePullRequestDetail(key, opts),
        prepareManagedReviewCheckout: (opts) =>
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          this.prepareManagedReviewCheckout(opts as any),
        buildReviewMetadata: (summary, checkout, extra) =>
          this.buildReviewMetadata(summary as AzurePrSummary, checkout as ReviewCheckout, extra),
        formatPrLabel: (summary) => `${summary.repository?.name} PR #${summary.pullRequest?.id}`,
        findWorkspaceForPullRequest: (workspaces, key) =>
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          findWorkspaceForPullRequest(workspaces as any, key),
      },
    );
  }

  async addPullRequestComment({
    prKey,
    content,
    threadId = null as string | number | null,
    parentCommentId = 0,
    filePath,
    lineNumber,
    lineSide = "new",
  }: {
    prKey: string;
    content: string;
    threadId?: string | number | null;
    parentCommentId?: number;
    filePath?: string;
    lineNumber?: number;
    lineSide?: "old" | "new";
  }): Promise<void> {
    assertPrKeyBelongsToProvider("azure-devops", prKey);
    const summary = await this.ensurePullRequestDetail(prKey);
    this.setAuditContext({ connectionId: summary.connectionId || "", userInitiated: true });
    const connection = this.findAzureConnection(summary.connectionId);
    if (!connection) {
      throw new Error("Azure DevOps connection was not found.");
    }
    const token = this.credentialStore.getSecret(connection.tokenRef);
    if (!token) {
      throw new Error("PAT is missing.");
    }
    const payload = threadId
      ? {
          content,
          parentCommentId,
          commentType: 1,
        }
      : {
          comments: [
            {
              parentCommentId: 0,
              content,
              commentType: 1,
            },
          ],
          status: "active",
          ...(filePath && Number.isInteger(lineNumber) && Number(lineNumber) > 0
            ? {
                threadContext: {
                  // ADO anchors a thread only to a repo-rooted path ("/src/a.ts"); a relative
                  // one is accepted but shown as "file no longer exists in the latest changes".
                  filePath: `/${filePath.replace(/\\/g, "/").replace(/^\/+/, "")}`,
                  ...(lineSide === "old"
                    ? {
                        leftFileStart: { line: lineNumber, offset: 1 },
                        leftFileEnd: { line: lineNumber, offset: 1 },
                      }
                    : {
                        rightFileStart: { line: lineNumber, offset: 1 },
                        rightFileEnd: { line: lineNumber, offset: 1 },
                      }),
                },
              }
            : {}),
        };
    const url = threadId
      ? this.azureApi.buildCreateCommentUrl(
          connection,
          summary.project!.name,
          summary.repository!.id,
          summary.pullRequest!.id,
          threadId,
        )
      : this.azureApi.buildCreateThreadUrl(
          connection,
          summary.project!.name,
          summary.repository!.id,
          summary.pullRequest!.id,
        );
    await this.azureApi.requestJson(url, {
      login: connection.login,
      token,
      method: "POST",
      body: payload,
    });
  }

  async updateThreadStatus({
    prKey,
    threadId,
    status,
  }: {
    prKey: string;
    threadId: string | number;
    status: string;
  }): Promise<void> {
    assertPrKeyBelongsToProvider("azure-devops", prKey);
    const summary = await this.ensurePullRequestDetail(prKey);
    this.setAuditContext({ connectionId: summary.connectionId || "", userInitiated: true });
    const connection = this.findAzureConnection(summary.connectionId);
    if (!connection) {
      throw new Error("Azure DevOps connection was not found.");
    }
    const token = this.credentialStore.getSecret(connection.tokenRef);
    if (!token) {
      throw new Error("PAT is missing.");
    }
    await this.azureApi.requestJson(
      this.azureApi.buildUpdateThreadUrl(
        connection,
        summary.project!.name,
        summary.repository!.id,
        summary.pullRequest!.id,
        threadId,
      ),
      {
        login: connection.login,
        token,
        method: "PATCH",
        body: { status },
      },
    );
  }

  async setPullRequestVote({ prKey, vote }: { prKey: string; vote: number }): Promise<void> {
    assertPrKeyBelongsToProvider("azure-devops", prKey);
    const summary = await this.ensurePullRequestDetail(prKey);
    this.setAuditContext({ connectionId: summary.connectionId || "", userInitiated: true });
    const connection = this.findAzureConnection(summary.connectionId);
    if (!connection) {
      throw new Error("Azure DevOps connection was not found.");
    }
    const viaGroup = Array.isArray(summary.reviewerVia) && summary.reviewerVia.length > 0;
    if (!summary.myReviewerId && !viaGroup) {
      throw new Error("Current user is not an active reviewer on this pull request.");
    }
    const token = this.credentialStore.getSecret(connection.tokenRef);
    if (!token) {
      throw new Error("PAT is missing.");
    }
    // A member of a requested group is not in the reviewer list yet: voting as themselves adds them,
    // and Azure counts the vote for the group (votedFor).
    const reviewerId = summary.myReviewerId || (await this.getAuthenticatedUserId(connection, token));
    if (!reviewerId) {
      throw new Error("Could not resolve the current Azure DevOps user identity.");
    }
    await this.azureApi.requestJson(
      this.azureApi.buildReviewerUrl(
        connection,
        summary.project!.name,
        summary.repository!.id,
        summary.pullRequest!.id,
        reviewerId,
      ),
      {
        login: connection.login,
        token,
        method: "PUT",
        body: {
          id: reviewerId,
          vote,
        },
      },
    );
  }

  findConnectionForRemote(remoteUrl: string): AzureConnection | null {
    const normalized = normalizeRemoteUrl(remoteUrl);
    if (!normalized) return null;
    for (const connection of this.snapshot.connections as AzureConnection[]) {
      if (!connection.enabled) continue;
      const orgNorm = normalizeRemoteUrl(connection.orgUrl);
      if (orgNorm && normalized.startsWith(orgNorm)) {
        return connection;
      }
    }
    return null;
  }

  async resolveRepository(
    connectionId: string,
    remoteUrl: string,
  ): Promise<{
    connection: AzureConnection;
    token: string;
    projectName: string;
    repository: { id: string; name: string; remoteUrl?: string };
  }> {
    const connection = this.findAzureConnection(connectionId);
    if (!connection) throw new Error("Azure DevOps connection not found.");
    const token = this.credentialStore.getSecret(connection.tokenRef);
    if (!token) throw new Error("PAT is missing.");

    const normalized = normalizeRemoteUrl(remoteUrl);
    const projects = (await this.azureApi.listProjects(connection, token)) as Array<{ id: string; name: string }>;
    const filteredProjects = connection.projectFilters?.length
      ? projects.filter((p) => connection.projectFilters!.includes(p.name) || connection.projectFilters!.includes(p.id))
      : projects;

    for (const project of filteredProjects) {
      const repos = (await this.azureApi.listRepositories(connection, token, project.name)) as Array<{
        id: string;
        name: string;
        remoteUrl?: string;
      }>;
      for (const repo of repos) {
        if (normalizeRemoteUrl(repo.remoteUrl || "") === normalized) {
          return { connection, token, projectName: project.name, repository: repo };
        }
      }
    }
    throw new Error("Could not find a matching Azure DevOps repository for this workspace.");
  }

  async listRemoteBranches(connectionId: string, remoteUrl: string): Promise<string[]> {
    this.setAuditContext({ connectionId, userInitiated: true });
    const { connection, token, projectName, repository } = await this.resolveRepository(connectionId, remoteUrl);
    const refs = (await this.azureApi.listRepositoryRefs(
      connection,
      token,
      projectName,
      repository.id,
      "heads",
    )) as Array<{ name?: string }>;
    return refs.map((ref) => stripRefsPrefix(ref.name || ""));
  }

  async createPullRequestForWorkspace({
    remoteUrl,
    sourceBranch,
    targetBranch,
    title,
    description,
    isDraft = false,
    connectionId = "",
    workspaceProfileId = "",
  }: {
    remoteUrl: string;
    sourceBranch: string;
    targetBranch: string;
    title: string;
    description?: string;
    isDraft?: boolean;
    connectionId?: string;
    /** Owner profile of the originating workspace — the connection must live in the same profile. */
    workspaceProfileId?: string;
  }): Promise<{ pullRequestId: unknown; url: string; title: unknown }> {
    const connection =
      (connectionId && this.findAzureConnection(connectionId)) || this.findConnectionForRemote(remoteUrl);
    if (!connection) throw new Error("No Azure DevOps connection found for this repository.");
    // The PR is owned by the workspace's profile; publishing through another
    // profile's connection would use bindings the caller's profile doesn't
    // own. Refuse with a pointer to the right profile.
    const connectionProfileId = (connection as { profileId?: string }).profileId || "default";
    if (workspaceProfileId && connectionProfileId !== workspaceProfileId) {
      throw new Error(
        `Cross-profile refused: connection ${connection.id} belongs to profile ${connectionProfileId}, ` +
          `but this workspace is in profile ${workspaceProfileId}. Create the PR from a workspace in ` +
          `profile ${connectionProfileId}, or add a connection to profile ${workspaceProfileId}.`,
      );
    }
    this.setAuditContext({ connectionId: connection.id, userInitiated: true });
    const { token, projectName, repository } = await this.resolveRepository(connection.id, remoteUrl);
    const result = (await this.azureApi.createPullRequest(connection, token, projectName, repository.id, {
      title,
      description,
      sourceBranch,
      targetBranch,
      isDraft,
    })) as { pullRequestId?: unknown; _links?: { web?: { href?: string } }; title?: unknown };
    return {
      pullRequestId: result.pullRequestId,
      url: result._links?.web?.href || "",
      title: result.title,
    };
  }

  // ---------------------------------------------------------------------------
  // Quick Fix — forward flow: pick repo/branch → checkout → workspace → PR
  // ---------------------------------------------------------------------------

  buildPrKey(connectionId: string, repositoryId: string, pullRequestId: string | number): string {
    return createPullRequestKey(connectionId, repositoryId, pullRequestId);
  }

  async listQuickFixProjects(connectionId: string): Promise<Array<{ id: string; name: string }>> {
    this.setAuditContext({ connectionId, userInitiated: true });
    const { connection, token } = this.resolveAzureConnectionAndToken(connectionId);
    const projects = (await this.azureApi.listProjects(connection, token)) as Array<{ id: string; name: string }>;
    const filtered = connection.projectFilters?.length
      ? projects.filter((p) => connection.projectFilters!.includes(p.name) || connection.projectFilters!.includes(p.id))
      : projects;
    return filtered.map((p) => ({ id: p.id, name: p.name }));
  }

  async listQuickFixRepositories(
    connectionId: string,
    projectName: string,
  ): Promise<Array<{ id: string; name: string; remoteUrl?: string }>> {
    this.setAuditContext({ connectionId, userInitiated: true });
    const { connection, token } = this.resolveAzureConnectionAndToken(connectionId);
    const repos = (await this.azureApi.listRepositories(connection, token, projectName)) as Array<{
      id: string;
      name: string;
      remoteUrl?: string;
    }>;
    const filtered = connection.repositoryFilters?.length
      ? repos.filter(
          (r) => connection.repositoryFilters!.includes(r.id) || connection.repositoryFilters!.includes(r.name),
        )
      : repos;
    return filtered.map((r) => ({ id: r.id, name: r.name, remoteUrl: r.remoteUrl }));
  }

  async listQuickFixBranches(connectionId: string, projectName: string, repositoryId: string): Promise<string[]> {
    this.setAuditContext({ connectionId, userInitiated: true });
    const { connection, token } = this.resolveAzureConnectionAndToken(connectionId);
    const refs = (await this.azureApi.listRepositoryRefs(
      connection,
      token,
      projectName,
      repositoryId,
      "heads",
    )) as Array<{ name?: string }>;
    return refs.map((ref) => stripRefsPrefix(ref.name || ""));
  }

  async openQuickFixWorkspace({
    state,
    connectionId,
    projectName,
    repositoryId,
    repositoryName: requestedRepositoryName,
    baseBranch,
    newBranchName,
    callerProfileId = "",
    initialCommit = false,
  }: {
    state: { workspaces: ReviewWorkspace[]; windowSlots?: Array<{ profileId?: string }>; tabTemplates?: unknown[] };
    connectionId: string;
    projectName: string;
    repositoryId: string;
    repositoryName: string;
    /** Ignored: the clone URL comes from the connection's own repository listing, never from the caller. */
    remoteUrl?: string;
    baseBranch: string;
    newBranchName: string;
    /** Profile of the window that initiated the action. Refusing on
     * mismatch keeps a remote/mobile client on profile B from spawning
     * a profile-A quickfix workspace on disk. */
    callerProfileId?: string;
    /** Start the first commit of an empty repository (see `prepareQuickFixCheckout`). */
    initialCommit?: boolean;
  }): Promise<{ workspace: ReviewWorkspace; parentWorkspaceId: string }> {
    const listed = (await this.listQuickFixRepositories(connectionId, projectName)).find((r) => r.id === repositoryId);
    const remoteUrl = listed?.remoteUrl || "";
    if (!listed || !remoteUrl) {
      throw new Error(`Repository ${requestedRepositoryName || repositoryId} was not found in project ${projectName}.`);
    }
    const repositoryName = listed.name;
    const connectionForHost = this.resolveAzureConnectionAndToken(connectionId).connection;
    if (!isRemoteOnConnectionHost(connectionForHost, remoteUrl)) {
      throw new Error("Refusing to clone: the repository URL is not on the connection's Azure DevOps host.");
    }
    const repository = { id: repositoryId, name: repositoryName, remoteUrl };

    const result = await this.openQuickFixWorkspaceCore(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { state: state as any, connectionId, baseBranch, newBranchName, callerProfileId },
      {
        prepareQuickFixCheckout: ({ connection, token, reviewRoot }) =>
          this.prepareQuickFixCheckout({
            connection,
            token,
            reviewRoot,
            baseBranch,
            newBranchName,
            initialCommit,
            repoPathSegment: repositoryName,
            remoteUrl,
            login: (connection as AzureConnection).login,
            ensureCacheRepo: () =>
              this.ensureCacheRepo({ connection: connection as AzureConnection, token, repository, reviewRoot }),
          }),
        buildQuickFixMetadata: ({ connection, checkout, parentWorkspaceId }) => ({
          review: {
            provider: "azure-devops",
            prKey: "",
            connectionId,
            orgUrl: (connection as AzureConnection).orgUrl || "",
            parentWorkspaceId,
            project: undefined,
            repository: { id: repositoryId, name: repositoryName, remoteUrl },
            pullRequest: undefined,
            role: "author",
            checkout: {
              mode: "managed-worktree",
              rootPath: checkout.rootPath,
              cacheRepoPath: checkout.cacheRepoPath || "",
            },
          },
          quickfix: {
            connectionId,
            projectName,
            repositoryId,
            repositoryName,
            remoteUrl,
            baseBranch,
            parentWorkspaceId,
            branchName: newBranchName,
            ...(initialCommit && { initialCommit: true as const }),
          },
        }),
      },
    );
    return result as unknown as { workspace: ReviewWorkspace; parentWorkspaceId: string };
  }
}

export { carryOverCodeSnippets };

export {
  AZURE_REVIEW_COLOR,
  AZURE_REVIEW_ICON,
  getDefaultReviewRoot,
  createPullRequestKey,
  normalizeConnectionInput,
  normalizeRemoteUrl,
  normalizeReviewRoot,
  shortPathKey,
  stripRefsPrefix,
} from "./azure-devops-utils.js";
