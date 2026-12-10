import type { GitHubReactionRequest } from "../shared/github-reaction.js";
import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { isFullSha, sameRemote } from "../shared/review-source-identity.js";
import { setTimeout as delay } from "node:timers/promises";
import {
  gitHubPullRequestSearchPageSize,
  gitHubPullRequestSearchPageLimit,
  type GitHubClosedPullRequests,
  type GitHubPullRequestLookup,
  type GitHubPullRequestSearchResult,
  type GitHubPendingStackRegistration,
} from "../shared/github-pr-lookup.js";
import type { GitHubPullRequestSearchRequest } from "./ipc-schemas.js";
import { githubWorkItemRepository, gitHubWorkItemOrigin } from "../shared/github-work-item.js";
import {
  githubCommitShaSchema,
  type GitHubReviewHistoryRequest,
  type GitHubReviewHistoryResult,
} from "../shared/github-review-history.js";
import type { SavedGitHubProject } from "../shared/github-project.js";
import type { GitHubIssueStatusOption } from "../shared/github-issue.js";
import { mergeGitHubIssueStatuses } from "./github-issue-status.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AutomationPrReference } from "./automations/automation-pr-closure.js";
import { createGitHubIssueFeed, type GitHubIssueFeed } from "./automations/github-issue-activity.js";
import type { AutomationEvent } from "../shared/automation-events.js";
import { execFileText } from "./process-utils.js";
import type { GitHubCommentReceipt } from "./github-comment-receipt.js";
import { gitHubReviewStates, type GitHubInlineReviewReceipt } from "./github-inline-review-receipt.js";
import { assertPrKeyBelongsToProvider } from "./shared/provider-utils.js";
import { createGitHubApi, GitHubHttpError } from "./github-api.js";
import type { GitHubCheckRerunReceipt } from "./azure-review-store.js";
import { GitHubGraphQLMutationError, isGitHubAuthenticationFailure } from "./github-http-error.js";
import { gitHubCheckRerunUnconfirmed } from "../shared/github-check-detail.js";
import type { GitHubThreadReply } from "./github-review-threads.js";
import {
  GitHubCommentPublishUncertainError,
  GitHubReviewPublishUncertainError,
} from "./github-comment-publish-error.js";
import {
  buildGitHubReviewAnchor,
  gitHubDiffRevision,
  gitHubBaseRepositoryId,
  normalizeGitHubPatchFile,
  rebuildGitHubReviewAnchor,
  sameGitHubDiffIdentity,
  sameGitHubDiffRevision,
  type GitHubDiffRevision,
  type GitHubDiffSnapshot,
  type GitHubReviewAnchor,
} from "./github-review-anchor.js";
import { BaseProviderManager, ownedReviewWorkspaceId } from "./shared/base-manager.js";
import { carryOverSourceBaseline } from "../shared/review-source-identity.js";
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
import { GITHUB_DRAFT_ANCHOR_HINT, GITHUB_DRAFTS_ANCHOR_HINT } from "../shared/review-draft-anchor.js";
import { classifyGitHubRequest, parseGitHubUrl } from "./github-audit-log-store.js";
import { gitHubAgentAuditDetails } from "./github-agent-audit.js";
import { agentMemoRead } from "./github-agent-read-memo.js";
import { buildCheckSummary, buildPullRequestSummary, findWorkspaceForPullRequest } from "./github-pr-summary.js";
import {
  buildReviewActivityEvent,
  diffSignatureKeys,
  filterNewComments,
  parseGitHubReviewSignature,
  seedNotifiedTimestamp,
  truncateBody,
} from "./shared/review-activity.js";
import {
  GITHUB_REVIEW_ICON,
  GITHUB_REVIEW_COLOR,
  getDefaultReviewRoot,
  clone,
  sanitizePathSegment,
  normalizeReviewRoot,
  createPullRequestKey,
  stripRefsPrefix,
  parseDate,
  shortPathKey,
  formatReviewWorkspaceError,
  normalizeConnectionInput,
  createConnectionSnapshot,
  buildRepositoryRemoteUrl,
  exactGitHubRestId,
  gitHubPullRequestLockKeys,
  sameGitHubPullRequestKey,
  matchesPinnedPullRequest,
  matchesPinnedGitHubRepositories,
} from "./github-utils.js";
import { reviewPrActionSnapshotFingerprint } from "./shared/review-pr-action-fingerprint.js";

interface SyncConnection {
  id: string;
  enabled?: boolean;
  tokenRef?: string;
  currentUserLogin?: string;
  profileId?: string;
  hostUrl?: string;
  apiBaseUrl?: string;
  authenticatedUser?: { id?: string; login?: string } | null;
  ownerFilters?: string[];
  repositoryFilters?: string[];
  projects?: SavedGitHubProject[];
  reviewRoot?: string;
  [key: string]: unknown;
}

interface SyncWorkspace {
  id: string;
  cwd?: string;
  kind?: string;
  profileId?: string;
  panels?: unknown[];
  review?: {
    provider?: string;
    prKey?: string;
    connectionId?: string;
    repository?: { id?: string; fullName?: string; owner?: string; name?: string; remoteUrl?: string };
    sourceRepository?: { id?: string } | null;
    pullRequest?: {
      number?: number;
      id?: number;
      nodeId?: string;
      restId?: number;
      sourceRefName?: string;
      targetRefName?: string;
      [key: string]: unknown;
    } | null;
    checkout?: { mode?: string; rootPath?: string; cacheRepoPath?: string };
    parentWorkspaceId?: string;
    [key: string]: unknown;
  } | null;
  [key: string]: unknown;
}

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

interface SyncOptions {
  connections?: SyncConnection[];
  workspaces?: SyncWorkspace[];
  gitSnapshots?: Record<string, unknown>;
  activeProfileId?: string;
}

interface CheckItem {
  kind?: string;
  checkSuiteId?: string | number;
  [key: string]: unknown;
}

const GITHUB_NAME_SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/u;

function matchesGitHubActionRevision(
  pr: Record<string, unknown> | null | undefined,
  snapshot: Pick<ReviewPrActionSnapshot, "source" | "target">,
): boolean {
  const head = pr?.head as { sha?: string; ref?: string; repo?: { full_name?: string; id?: number } } | undefined;
  const base = pr?.base as { sha?: string; ref?: string; repo?: { id?: number } } | undefined;
  return (
    head?.sha === snapshot.source.sha &&
    head?.ref === snapshot.source.branch &&
    typeof head?.repo?.full_name === "string" &&
    head.repo.full_name.toLowerCase() === snapshot.source.repository?.toLowerCase() &&
    base?.sha === snapshot.target.sha &&
    base?.ref === snapshot.target.branch &&
    (snapshot.source.repositoryId === undefined || head?.repo?.id === snapshot.source.repositoryId) &&
    (snapshot.target.repositoryId === undefined || base?.repo?.id === snapshot.target.repositoryId)
  );
}

function matchesGitHubSourceRepository(pr: Record<string, unknown>, expected: unknown): boolean {
  const repository = expected as { id?: string; fullName?: string } | null | undefined;
  const head = pr.head as { repo?: { id?: number | string; full_name?: string } } | undefined;
  return (
    (!repository?.id || String(head?.repo?.id) === repository.id) &&
    (!repository?.fullName || head?.repo?.full_name?.toLowerCase() === repository.fullName.toLowerCase())
  );
}

function matchesReviewBranches(pr: Record<string, unknown>, snapshot: Record<string, unknown>): boolean {
  const source = stripRefsPrefix(snapshot.sourceRefName);
  const target = stripRefsPrefix(snapshot.targetRefName);
  const head = pr.head as { ref?: unknown } | undefined;
  const base = pr.base as { ref?: unknown } | undefined;
  return (!source || head?.ref === source) && (!target || base?.ref === target);
}

interface EnsureCacheRepoOptions {
  connection: SyncConnection;
  token: string;
  owner: string;
  repo: string;
  remoteUrl: string;
  reviewRoot: string;
}

interface PrepareManagedReviewCheckoutOptions {
  summary: Record<string, unknown>;
  connection: SyncConnection;
  token: string;
  reviewRoot: string;
  isolatedId?: string;
}

interface OpenReviewWorkspaceOptions {
  state: {
    workspaces: SyncWorkspace[];
    windowSlots?: Array<{ profileId?: string }>;
    tabTemplates?: unknown[];
  };
  prKey: string;
  workspaceId?: string;
  expectedNodeId?: string;
  expectedRestId?: number;
  /** Profile of the window that initiated the action — used as defensive
   * fallback when the connection has no profileId (legacy/pre-migration). */
  callerProfileId?: string;
  /** Build a managed review checkout even when the author's own workspace
   * sits on the PR's source branch. */
  forceReview?: boolean;
  isolated?: boolean;
}

export type GitHubQuickFixCheckout = { rootPath: string; cacheRepoPath: string };
export type GitHubReservedQuickFixCheckout = GitHubQuickFixCheckout & { expectedHeadSha: string };

interface OpenQuickFixWorkspaceOptions {
  state: {
    workspaces: SyncWorkspace[];
    windowSlots?: Array<{ profileId?: string }>;
    tabTemplates?: unknown[];
  };
  connectionId: string;
  owner: string;
  repo: string;
  /** Ignored: the clone URL is derived from the connection's host, never taken from the caller. */
  remoteUrl?: string;
  baseBranch: string;
  newBranchName: string;
  /** Profile of the window that initiated the action. Refusing on mismatch
   * keeps a remote/mobile client on profile B from spawning a profile-A
   * quickfix workspace on disk. */
  callerProfileId?: string;
  refuseExistingWorktree?: boolean;
  recoverCheckout?: GitHubQuickFixCheckout & { expectedHeadSha?: string };
  reserveCheckout?: (_checkout: GitHubReservedQuickFixCheckout) => Promise<void>;
  /** Start the first commit of an empty repository (see `prepareQuickFixCheckout`). */
  initialCommit?: boolean;
}

interface DetectDeltasOptions {
  tracked: Record<string, unknown>;
  summary: Record<string, unknown>;
  internals: Record<string, unknown>;
  seedingConnection: boolean;
  followed?: boolean;
  followedChecks?: boolean;
}

interface AuthenticatedGitHubUser {
  id?: string;
  login?: string;
}

interface AuthenticatedGitHubUserCacheEntry {
  fingerprint: string;
  identity: AuthenticatedGitHubUser | null;
  retryAfter?: number;
  pending?: Promise<AuthenticatedGitHubUser | null>;
}
const inboxHydrationLimit = 30;
const inboxHydrationConcurrency = 4;
const inboxReviewPriorityLimit = 10;
const staleReviewProbeLimit = 10;
const followedCheckPollLimit = 8;

function followedCheckState(checks: ReturnType<typeof buildCheckSummary>): "failed" | "pending" | "passed" | null {
  if (checks.failedCount) return "failed";
  if (checks.pendingCount) return "pending";
  return checks.passedCount > 0 && checks.passedCount === checks.items.length ? "passed" : null;
}

function followedReviewerRequests(value: unknown): string[] | null {
  const request = value as { users?: unknown; teams?: unknown } | null;
  if (!Array.isArray(request?.users) || !Array.isArray(request.teams)) return null;
  const users = request.users.map((user) => (typeof user?.login === "string" ? user.login.trim() : ""));
  const teams = request.teams.map((team) => (typeof team?.slug === "string" ? team.slug.trim() : ""));
  if (users.includes("") || teams.includes("")) return null;
  return [
    ...new Set([
      ...users.map((login) => `@${login.toLowerCase()}`),
      ...teams.map((slug) => `team ${slug.toLowerCase()}`),
    ]),
  ];
}

interface FollowedGitHubPullRequest {
  origin: string;
  profileId: string;
  login: string;
  repository: string;
  number: number;
  nodeId?: string;
  restId?: number;
  repositoryId?: string;
  sourceRepositoryId?: string;
  generation: string;
}

interface WorkspacePullRequestTarget {
  owner: string;
  repo: string;
  sourceBranch: string;
  sourceRepository?: { owner: string; repo: string; id?: string };
  targetBranch: string;
  targetRepositoryId?: string;
}

export class GitHubPullRequestCreationUnconfirmed extends Error {
  constructor(
    readonly observed: { pullRequestNumber: number; url: string } | null,
    cause: unknown,
  ) {
    super(
      observed
        ? `GitHub did not confirm this creation request. Open PR #${observed.pullRequestNumber} already matches these branches. Check it before retrying.`
        : "GitHub did not confirm whether it created the pull request. Check the repository’s pull requests before retrying.",
      { cause },
    );
  }
}

function matchesGitHubPullRequest(
  pr: Record<string, unknown> | null,
  repository: string,
  number: number,
): pr is Record<string, unknown> & { state: "open" | "closed" } {
  const base = pr?.base as { repo?: { full_name?: unknown } } | undefined;
  const fullName = base?.repo?.full_name;
  return (
    pr?.number === number &&
    typeof fullName === "string" &&
    fullName.toLowerCase() === repository.toLowerCase() &&
    (pr.state === "open" || pr.state === "closed")
  );
}

type WorkspacePullRequestIdentity = {
  nodeId?: string;
  restId?: number;
  repository?: { id?: string };
  sourceRepository?: { id?: string } | null;
};

function matchesWorkspacePullRequestIdentity(
  summary: Record<string, unknown> | undefined,
  pinned: WorkspacePullRequestIdentity,
): boolean {
  const pull = summary?.pullRequest as { nodeId?: string; restId?: number } | undefined;
  const target = summary?.repository as { id?: unknown } | undefined;
  const source = summary?.sourceRepository as { id?: unknown } | null | undefined;
  return (
    matchesPinnedPullRequest(pull?.nodeId, pull?.restId, pinned) &&
    matchesPinnedGitHubRepositories(target?.id, source?.id, pinned)
  );
}

function matchesFollowedPullRequestSummary(
  summary: Record<string, unknown> | undefined,
  followed: FollowedGitHubPullRequest,
): boolean {
  return matchesWorkspacePullRequestIdentity(summary, {
    nodeId: followed.nodeId,
    restId: followed.restId,
    repository: { id: followed.repositoryId },
    sourceRepository: { id: followed.sourceRepositoryId },
  });
}

function getWorkspacePullRequestIdentities(workspaces: SyncWorkspace[], connection: SyncConnection) {
  const openedReviews = new Map<string, WorkspacePullRequestIdentity[]>();
  for (const workspace of workspaces) {
    const review = workspace.review;
    const repository = review?.repository?.fullName;
    const number = Number(review?.pullRequest?.number ?? review?.pullRequest?.id);
    if (
      review?.provider !== "github" ||
      !review.prKey ||
      review.connectionId !== connection.id ||
      !repository ||
      !githubWorkItemRepository.test(repository) ||
      !Number.isSafeInteger(number) ||
      number < 1 ||
      (workspace.profileId || "default") !== (connection.profileId || "default")
    )
      continue;
    const key = review.prKey.toLowerCase();
    const [owner, repo] = repository.split("/");
    if (key !== createPullRequestKey(connection.id, owner, repo, number).toLowerCase()) continue;
    const identities = openedReviews.get(key) ?? [];
    identities.push({
      ...review.pullRequest,
      repository: review.repository,
      sourceRepository: review.sourceRepository,
    });
    openedReviews.set(key, identities);
  }
  return openedReviews;
}

export function resolveGitHubPullRequestReference(connection: SyncConnection, reference: string, selectedRepo = "") {
  const host = new URL(connection.hostUrl || "https://github.com");
  const repositories = new Set((connection.repositoryFilters || []).map((filter) => filter.toLowerCase()));
  let repo = selectedRepo || (repositories.size === 1 ? [...repositories][0] : "");
  let rawNumber = reference;
  if (/^https?:/i.test(reference)) {
    const url = URL.parse(reference);
    const parts = url?.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/([^/]+)\/?$/);
    if (!url || url.origin !== host.origin || url.username || url.password || !parts) {
      throw new Error("Enter a pull request URL on the selected GitHub host.");
    }
    repo = `${parts[1]}/${parts[2]}`;
    rawNumber = parts[3];
  } else if (reference.includes("#")) {
    const parts = reference.split("#");
    if (parts.length !== 2) throw new Error("Enter a pull request number or owner/repository#number.");
    repo = parts[0] || repo;
    rawNumber = parts[1];
  }
  const parts = repo.split("/");
  const number = Number(rawNumber);
  if (
    !/^[1-9]\d{0,15}$/.test(rawNumber) ||
    !Number.isSafeInteger(number) ||
    parts.length !== 2 ||
    !parts.every((part) => GITHUB_NAME_SEGMENT.test(part))
  ) {
    throw new Error("Enter owner/repository#number or select a repository first.");
  }
  return { host, repo, number };
}

function gitHubPullRequestState(pr: { state?: unknown; merged_at?: unknown }): "open" | "closed" | "merged" {
  if (pr.state !== "closed") return "open";
  return typeof pr.merged_at === "string" && Number.isFinite(Date.parse(pr.merged_at)) ? "merged" : "closed";
}

function hasGitHubMergeEvidence(pr: Record<string, unknown>): boolean {
  return pr.merged_at != null || pr.merged === true;
}

function hasInconsistentGitHubMergeState(
  pr: Record<string, unknown>,
  state: ReturnType<typeof gitHubPullRequestState>,
): boolean {
  return (hasGitHubMergeEvidence(pr) && state !== "merged") || (pr.merged === false && state === "merged");
}

function gitHubAutoMergeState(request: unknown): boolean | null {
  if (request === null) return false;
  const enabledAt = (request as { enabledAt?: unknown } | undefined)?.enabledAt;
  return typeof enabledAt === "string" && Number.isFinite(Date.parse(enabledAt)) ? true : null;
}

function isGitHubPullRequestAuthor(user: unknown, login: unknown): boolean {
  const authorLogin = (user as { login?: unknown } | null | undefined)?.login;
  return (
    typeof authorLogin === "string" && typeof login === "string" && authorLogin.toLowerCase() === login.toLowerCase()
  );
}

function matchesFollowedGitHubScope(follow: FollowedGitHubPullRequest | undefined, connection: SyncConnection) {
  const repository = follow?.repository?.toLowerCase();
  return Boolean(
    follow &&
    repository &&
    follow.origin &&
    follow.login &&
    githubWorkItemRepository.test(repository) &&
    follow.profileId === (connection.profileId || "default") &&
    follow.origin === gitHubWorkItemOrigin(connection.hostUrl || "https://github.com") &&
    follow.login === connection.currentUserLogin?.toLowerCase() &&
    (!connection.repositoryFilters?.length ||
      connection.repositoryFilters.some((value) => value.toLowerCase() === repository)) &&
    (!connection.ownerFilters?.length ||
      connection.ownerFilters.some((value) => value.toLowerCase() === repository.split("/")[0])),
  );
}

function githubConnectionScopeFingerprint(connection: SyncConnection, token?: string): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        connection.profileId || "default",
        connection.hostUrl,
        connection.apiBaseUrl,
        connection.tokenRef,
        connection.currentUserLogin,
        connection.ownerFilters,
        connection.repositoryFilters,
        token,
      ]),
    )
    .digest("hex");
}

function matchesStoredGitHubDeniedScope(connection: SyncConnection, scope: unknown): boolean {
  return (
    typeof scope === "string" &&
    (scope === githubConnectionScopeFingerprint(connection) ||
      scope === githubConnectionScopeFingerprint(createConnectionSnapshot(connection)))
  );
}

function matchesGitHubPullRequestLinks(
  link: URL,
  pullRequest: Record<string, unknown>,
  connection: SyncConnection,
  repository: string,
  number: number,
): boolean {
  const links = [
    [pullRequest.html_url, link],
    [
      pullRequest.url,
      URL.parse(
        `${(connection.apiBaseUrl || "https://api.github.com").replace(/\/+$/, "")}/repos/${repository}/pulls/${number}`,
      ),
    ],
  ] as const;
  return links.every(([value, expected]) => {
    if (value === undefined) return true;
    const candidate = typeof value === "string" ? URL.parse(value) : null;
    return Boolean(
      candidate &&
      expected &&
      gitHubWorkItemOrigin(candidate.href) === expected.origin &&
      candidate.pathname.toLowerCase() === expected.pathname.toLowerCase(),
    );
  });
}

function gitHubPullRequestSearchPagination(
  page: number,
  count: number,
  metadata: { total_count?: number; incomplete_results?: boolean },
): Pick<GitHubPullRequestSearchResult, "partial" | "nextPage" | "reachedResultLimit"> {
  const size = gitHubPullRequestSearchPageSize;
  const total = metadata.total_count;
  const validTotal = total !== undefined && Number.isSafeInteger(total) && total >= 0;
  const end = (page - 1) * size + count;
  const more = validTotal && total > end;
  const fullPage = count === size && metadata.incomplete_results !== true;
  const nextPage = more && fullPage && page < gitHubPullRequestSearchPageLimit ? page + 1 : undefined;
  const reachedLimit = more && fullPage && page === gitHubPullRequestSearchPageLimit;
  return {
    partial:
      metadata.incomplete_results === true ||
      count > size ||
      (more && !nextPage) ||
      (total !== undefined && !validTotal) ||
      (!validTotal && count === size) ||
      (validTotal && count > 0 && total < end),
    ...(nextPage && { nextPage }),
    ...(reachedLimit && { reachedResultLimit: gitHubPullRequestSearchPageLimit * size }),
  };
}

export class GitHubManager extends BaseProviderManager {
  declare reviewStore: GitHubReviewStore;
  private readonly requestAuditContext = new AsyncLocalStorage<{
    connectionId: string;
    userInitiated: boolean;
    operationId?: string;
  }>();
  private readonly authenticatedUserCache = new Map<string, AuthenticatedGitHubUserCacheEntry>();
  private connectionScopeRevision = 0;
  private readonly connectionRevisions = new Map<string, number>();
  private readonly accessDeniedConnections = new Set<string>();
  /** The reset time last logged per connection; until it passes, a new rate limit is not logged again. */
  private readonly loggedRateLimits = new Map<string, number>();

  private logRateLimit(account: { id: string; label?: string }, error: GitHubHttpError): void {
    // retryAt is now + Retry-After per response, so it shifts by milliseconds between polls of one window.
    const logged = this.loggedRateLimits.get(account.id);
    if (logged !== undefined && Date.now() < logged) return;
    this.loggedRateLimits.set(account.id, error.retryAt);
    this.log.warn("GitHub rate limit reached; requests pause until the reset time", {
      connection: account.label || account.id,
      limit: error.cooldown,
      resource: error.rateLimitResource,
      resetAt: new Date(error.retryAt).toISOString(),
    });
  }

  /** Connections the issue poller reads through; their API sessions must survive a review sync of other profiles. */
  private issuePollConnections: Array<{ id: string; profileId?: string }> = [];
  private readonly lastInboxPolls = new Map<
    string,
    {
      fingerprint: string;
      items: Record<string, unknown>[];
      followedOnly: Map<string, string>;
      nextIndex: number;
      searchPartial: boolean;
    }
  >();
  private readonly staleReviewRounds = new Map<string, Set<string>>();
  private readonly wantsAutomationChecks: (summary: Record<string, unknown>) => boolean;
  private readonly onAutomationChecks?: (summary: Record<string, unknown>, detectedAt: string) => void;
  private readonly wantsAutomationClosure?: (reference: AutomationPrReference) => boolean;
  private readonly onAutomationClosure?: (event: AutomationEvent) => Promise<void>;
  private automationChecksVisited = new Set<string>();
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
    const slot = `${connection.profileId || "default"}\0${connection.id}`;
    const fingerprint = createHash("sha256")
      .update(`${connection.hostUrl || "https://github.com"}\0${connection.apiBaseUrl || ""}\0${token}`)
      .digest("hex");
    let entry = this.authenticatedUserCache.get(slot);
    if (entry?.fingerprint !== fingerprint) {
      entry = { fingerprint, identity: null };
      this.authenticatedUserCache.set(slot, entry);
    }
    if (entry.identity) return entry.identity;
    if (entry.pending) return entry.pending;
    if (entry.retryAfter && this.now() < entry.retryAfter) return null;

    const currentEntry = entry;
    const observeAuthentication = this.observeAuthentication(connection, token);
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const pending = Promise.resolve().then(async () => {
      try {
        const user = await observeAuthentication(() => api.getAuthenticatedUser(connection, token));
        if (this.authenticatedUserCache.get(slot) !== currentEntry) return null;
        const rawId = user?.id;
        const id =
          typeof rawId === "string" && /^[1-9]\d*$/.test(rawId.trim())
            ? rawId.trim()
            : typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0
              ? String(rawId)
              : "";
        const login = typeof user?.login === "string" ? user.login.trim() : "";
        if (!id && !login) throw new Error("GitHub returned no authenticated user identity.");
        currentEntry.identity = { ...(id ? { id } : {}), ...(login ? { login } : {}) };
        return currentEntry.identity;
      } catch (error) {
        currentEntry.retryAfter = this.now() + 30_000;
        this.log.warn("GitHub authenticated user lookup failed; comment author identity is unknown", {
          connectionId: connection.id,
          err: (error as Error).message || String(error),
        });
        return null;
      } finally {
        currentEntry.pending = undefined;
      }
    });
    currentEntry.pending = pending;
    return pending;
  }

  override seedPullRequestSummary(
    prKey: string,
    summary: Parameters<BaseProviderManager["seedPullRequestSummary"]>[1],
  ): void {
    if (!this.accessDeniedConnections.has(String(summary.connectionId || ""))) {
      super.seedPullRequestSummary(prKey, summary);
    }
  }

  private findActionSummary(prKey: string): Record<string, unknown> | null {
    const current = this.snapshot.pullRequests[prKey] || this.findSummary(prKey);
    if (current) {
      return this.accessDeniedConnections.has(String(current.connectionId || ""))
        ? null
        : (current as Record<string, unknown>);
    }
    const tracked = this.reviewStore.getTrackedPullRequest(prKey);
    if (
      typeof tracked?.connectionId !== "string" ||
      !tracked.connectionId ||
      this.accessDeniedConnections.has(tracked.connectionId) ||
      !tracked.owner ||
      !tracked.repo ||
      !tracked.pullRequestNumber
    )
      return null;
    return {
      prKey,
      connectionId: tracked.connectionId,
      repository: { owner: tracked.owner, name: tracked.repo },
      pullRequest: { number: tracked.pullRequestNumber },
    };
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

  // ---------------------------------------------------------------------------
  // Connection verification
  // ---------------------------------------------------------------------------

  async verifyConnection(connectionInput: Record<string, unknown>): Promise<{
    ok: boolean;
    login: string;
    name: string;
    avatarUrl: string;
    hostUrl: string;
  }> {
    this.setAuditContext({ connectionId: String(connectionInput.id || ""), userInitiated: true });
    const connection = normalizeConnectionInput(connectionInput as Parameters<typeof normalizeConnectionInput>[0]);
    const token = String(connectionInput.pat || "").trim();
    if (!connection.hostUrl || !token) {
      throw new Error("Host URL and PAT are required.");
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const api = this.api as any;
    const user = await api.getAuthenticatedUser(connection, token);
    return {
      ok: true,
      login: user.login,
      name: user.name || user.login,
      avatarUrl: user.avatar_url || "",
      hostUrl: connection.hostUrl,
    };
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Sync (inbox polling)
  // ---------------------------------------------------------------------------

  private belongsToConnection(connectionId: string, entry: unknown, key?: string): boolean {
    const row = entry as { connectionId?: string; prKey?: string } | null;
    if (row?.connectionId) return row.connectionId === connectionId;
    return (key || row?.prKey || "").replace(/:[^:]+:\d+$/, "") === connectionId;
  }

  getConnectionScopeRevision(connectionId: string): number {
    return this.connectionRevisions.get(connectionId) ?? 0;
  }

  invalidateConnection(connectionId: string, profileId: string, denied?: GitHubHttpError): void {
    if (denied) this.accessDeniedConnections.add(connectionId);
    else this.accessDeniedConnections.delete(connectionId);
    this.connectionScopeRevision += 1;
    this.connectionRevisions.set(connectionId, this.connectionScopeRevision);
    (this.api as ReturnType<typeof createGitHubApi>).forgetConnectionSession(connectionId, profileId);
    this.authenticatedUserCache.delete(`${profileId}\0${connectionId}`);
    this.userRepositoryCache.delete(connectionId);
    this.lastInboxPolls.delete(connectionId);
    this.staleReviewRounds.delete(connectionId);
    const snapshot = this.snapshot;
    const belongsToConnection = (entry: unknown, key?: string) => this.belongsToConnection(connectionId, entry, key);
    this.setSnapshot({
      ...snapshot,
      connections: denied
        ? snapshot.connections.map((connection) =>
            connection.id === connectionId
              ? {
                  ...connection,
                  connectionScopeRevision: this.getConnectionScopeRevision(connectionId),
                  accessDenied: true,
                  status: "error",
                  lastError: denied.message,
                }
              : connection,
          )
        : snapshot.connections.filter((connection) => connection.id !== connectionId),
      pullRequests: Object.fromEntries(
        Object.entries(snapshot.pullRequests).filter(([key, row]) => !belongsToConnection(row, key)),
      ),
      trackedPullRequests: Object.fromEntries(
        Object.entries(snapshot.trackedPullRequests).filter(([key, row]) => !belongsToConnection(row, key)),
      ),
      inbox: {
        needsMyReview: snapshot.inbox.needsMyReview.filter((row) => !belongsToConnection(row)),
        myPullRequests: snapshot.inbox.myPullRequests.filter((row) => !belongsToConnection(row)),
        recentlyUpdated: snapshot.inbox.recentlyUpdated.filter((row) => !belongsToConnection(row)),
        needsAttention: snapshot.inbox.needsAttention.filter((row) => !belongsToConnection(row)),
      },
      reviewActivity: snapshot.reviewActivity?.filter((row) => !belongsToConnection(row)) || [],
      sync: denied ? snapshot.sync : { ...snapshot.sync, running: false },
    });
  }

  async recordAuthenticationFailure(connection: SyncConnection, error: GitHubHttpError): Promise<void> {
    this.invalidateConnection(connection.id, connection.profileId || "default", error);
    await this.reviewStore.upsertConnectionState(connection.id, {
      status: "error",
      lastError: error.message,
      lastSyncAt: new Date(this.now()).toISOString(),
      githubDeniedScope: githubConnectionScopeFingerprint(connection),
    });
  }

  private currentConnectionFor(connection: SyncConnection, token: string) {
    const { id } = connection;
    const revision = this.getConnectionScopeRevision(id);
    const scope = githubConnectionScopeFingerprint(connection, token);
    return () => {
      if (this.getConnectionScopeRevision(id) !== revision || this.accessDeniedConnections.has(id)) return null;
      const live = this.findConnection(id);
      const liveToken = live && this.credentialStore.getSecret(live.tokenRef || "");
      return live && live.enabled !== false && liveToken && githubConnectionScopeFingerprint(live, liveToken) === scope
        ? live
        : null;
    };
  }

  private observeAuthentication(connection: SyncConnection, token: string) {
    const currentConnection = this.currentConnectionFor(connection, token);
    return async <T>(run: () => T): Promise<Awaited<T>> => {
      try {
        return await run();
      } catch (error) {
        if (error instanceof GitHubHttpError && error.status === 401) {
          const live = currentConnection();
          if (live) {
            try {
              await this.recordAuthenticationFailure(live, error);
            } catch (persistError) {
              this.log.warn("Could not save GitHub authentication failure", {
                connectionId: connection.id,
                error: (persistError as Error).message,
              });
            }
          }
        }
        throw error;
      }
    };
  }

  async sync({
    connections = [],
    workspaces = [],
    gitSnapshots = {},
    activeProfileId = "default",
  }: SyncOptions = {}): Promise<Record<string, unknown>> {
    let scopeRevision = this.connectionScopeRevision;
    const isCurrent = () => scopeRevision === this.connectionScopeRevision;
    const storedConnections = this.reviewStore.getState().connections;
    for (const connection of connections) {
      if (matchesStoredGitHubDeniedScope(connection, storedConnections?.[connection.id]?.githubDeniedScope)) {
        this.accessDeniedConnections.add(connection.id);
      }
    }
    let remainingAutomationCheckFetches = 20;
    const seenAutomationCheckKeys = new Set<string>();
    const deferredInboxKeys = new Set<string>();
    const failedInboxAccounts = new Set<string>();
    const rejectedActivityKeys = new Set<string>();
    const replacedFollowKeys = new Set<string>();
    const followedOnly = new Map<string, string>();
    const workspaceIdentities = new Map(
      connections.flatMap((connection) => [...getWorkspacePullRequestIdentities(workspaces, connection)]),
    );
    const hasMatchingWorkspace = (key: string, detail?: Record<string, unknown>) => {
      const identities = workspaceIdentities.get(key.toLowerCase());
      const pull = detail?.pullRequest as { number?: number; nodeId?: string; restId?: number } | undefined;
      const repository = detail?.repository as { owner?: string; name?: string } | undefined;
      if (typeof detail?.connectionId !== "string" || !repository?.owner || !repository.name || !pull?.number) {
        return false;
      }
      const detailKey = createPullRequestKey(detail.connectionId, repository.owner, repository.name, pull.number);
      return (
        detailKey.toLowerCase() === key.toLowerCase() &&
        Boolean(identities?.every((pinned) => matchesWorkspacePullRequestIdentity(detail, pinned)))
      );
    };
    const keepPullRequestSummary = (key: string) => {
      const normalized = key.toLowerCase();
      const generation = followedOnly.get(normalized);
      if (generation === undefined) return true;
      const live = this.reviewStore.getTrackedPullRequest(key)?.githubFollow as FollowedGitHubPullRequest | undefined;
      return live?.generation === generation && !replacedFollowKeys.has(normalized);
    };
    const staleReviewCycles = new Map<string, { seen: Set<string>; count: number }>();
    (this.api as ReturnType<typeof createGitHubApi>).forgetInactiveSessions([
      ...connections.filter((connection) => connection.enabled !== false),
      ...this.issuePollConnections,
    ]);
    const activeIdentityCacheSlots = new Set(
      connections.map((connection) => `${connection.profileId || "default"}\0${connection.id}`),
    );
    for (const slot of this.authenticatedUserCache.keys()) {
      if (!activeIdentityCacheSlots.has(slot)) this.authenticatedUserCache.delete(slot);
    }
    const enabledIds = new Set(connections.filter((connection) => connection.enabled !== false).map(({ id }) => id));
    for (const id of this.lastInboxPolls.keys()) {
      if (!enabledIds.has(id)) this.lastInboxPolls.delete(id);
    }
    for (const id of this.staleReviewRounds.keys()) {
      if (!enabledIds.has(id)) this.staleReviewRounds.delete(id);
    }
    const snapshot = await this.syncCore(
      {
        connections: connections.map((connection) =>
          this.accessDeniedConnections.has(connection.id) ? { ...connection, accessDenied: true } : connection,
        ),
        workspaces,
        gitSnapshots,
        activeProfileId,
      },
      {
        isCurrent,
        keepPullRequestSummary,
        keepPullRequestDetail: (key, detail) => keepPullRequestSummary(key) || hasMatchingWorkspace(key, detail),
        keepReviewActivity: (event, fresh) => {
          const key = (event as { prKey?: unknown } | null)?.prKey;
          if (typeof key !== "string") return true;
          const normalized = key.toLowerCase();
          return !rejectedActivityKeys.has(normalized) && (!fresh || !replacedFollowKeys.has(normalized));
        },
        persistTrackedPullRequest: async (key, patch) => {
          const replaced = Symbol();
          // The record was read before the poll's awaits. Fields the user owns
          // (mark-seen, review workspace link/release) are written elsewhere and
          // must keep their live value, which the store merges in for omitted keys.
          const { lastSeenActivityAt: _seen, reviewWorkspaceId: _reviewWorkspace, ...syncOwned } = patch;
          try {
            await this.reviewStore.upsertTrackedPullRequest(key, syncOwned, (current) => {
              const followed = current?.githubFollow as FollowedGitHubPullRequest | undefined;
              if (!isCurrent() || (followed?.generation ?? null) !== patch.githubFollowBaseline) throw replaced;
            });
            return true;
          } catch (error) {
            if (error !== replaced) throw error;
            replacedFollowKeys.add(key.toLowerCase());
            return false;
          }
        },
        wantsAutomationClosure: this.wantsAutomationClosure,
        onAutomationClosure: this.onAutomationClosure,
        createConnectionSnapshot: (connection, persistedState) => ({
          ...createConnectionSnapshot(connection as unknown as SyncConnection, persistedState),
          connectionScopeRevision: this.getConnectionScopeRevision(connection.id),
          ...(this.accessDeniedConnections.has(connection.id) ? { accessDenied: true } : {}),
        }),
        connectionStatePatch: (connection) => {
          const denied = this.accessDeniedConnections.has(connection.id);
          const alreadyStored = matchesStoredGitHubDeniedScope(
            connection,
            storedConnections?.[connection.id]?.githubDeniedScope,
          );
          if (denied === alreadyStored) return {};
          return { githubDeniedScope: denied ? githubConnectionScopeFingerprint(connection) : null };
        },
        fetchConnectionPrs: async (connection, token, ctx) => {
          const account = connection as SyncConnection;
          const fingerprint = githubConnectionScopeFingerprint(account, token);
          const previous = this.lastInboxPolls.get(account.id);
          if (previous?.fingerprint !== fingerprint) this.staleReviewRounds.delete(account.id);
          const startIndex = ctx.visibleSummaries.length;
          const rejectedPullRequests = new Set<string>();
          try {
            const previousPoll = previous?.fingerprint === fingerprint ? previous : undefined;
            for (const [key, generation] of previousPoll?.followedOnly ?? []) {
              followedOnly.set(key.toLowerCase(), generation);
            }
            const { nextIndex, deferred, searchPartial } = await this._fetchGitHubConnectionPrs(account, token, {
              ...ctx,
              previousPoll,
              isCurrent,
              deferredInboxKeys,
              followedOnly,
              rejectedPullRequests,
              takeAutomationChecks: (summary: Record<string, unknown>) => {
                if (!this.wantsAutomationChecks(summary)) return false;
                const key = String(summary.prKey || "");
                seenAutomationCheckKeys.add(key);
                if (this.automationChecksVisited.has(key)) return false;
                if (remainingAutomationCheckFetches <= 0) return false;
                remainingAutomationCheckFetches -= 1;
                this.automationChecksVisited.add(key);
                return true;
              },
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
            } as any);
            if (!isCurrent()) return;
            this.accessDeniedConnections.delete(account.id);
            if (ctx.connectionSnapshot) delete ctx.connectionSnapshot.accessDenied;
            const items = ctx.visibleSummaries.slice(startIndex);
            const prefix = `${account.id.toLowerCase()}:`;
            const followGenerations = new Map([...followedOnly].filter(([key]) => key.startsWith(prefix)));
            this.lastInboxPolls.set(account.id, {
              fingerprint,
              items,
              followedOnly: followGenerations,
              nextIndex,
              searchPartial,
            });
            if (ctx.connectionSnapshot && deferred) ctx.connectionSnapshot.inboxDeferred = deferred;
            if (ctx.connectionSnapshot && searchPartial) ctx.connectionSnapshot.inboxSearchPartial = true;
          } catch (error) {
            if (!isCurrent()) throw error;
            failedInboxAccounts.add(account.id);
            ctx.visibleSummaries.length = startIndex;
            if (
              error instanceof GitHubHttpError &&
              (error.status === 401 || (error.status === 403 && !error.cooldown))
            ) {
              const belongsToAccount = (entry: unknown, key?: string) =>
                this.belongsToConnection(account.id, entry, key);
              for (const [key, row] of Object.entries(ctx.detailMap)) {
                if (belongsToAccount(row, key)) delete ctx.detailMap[key];
              }
              for (const [key, row] of Object.entries(ctx.trackedPullRequests)) {
                if (belongsToAccount(row, key)) delete ctx.trackedPullRequests[key];
              }
              for (let index = ctx.newActivityEvents.length - 1; index >= 0; index -= 1) {
                if (belongsToAccount(ctx.newActivityEvents[index])) ctx.newActivityEvents.splice(index, 1);
              }
              if (ctx.connectionSnapshot) ctx.connectionSnapshot.accessDenied = true;
              this.invalidateConnection(account.id, account.profileId || "default", error);
              // This poll observed the authorization error. It can still finish
              // polling the other accounts; earlier polls must stop.
              scopeRevision = this.connectionScopeRevision;
              throw error;
            }
            if (error instanceof GitHubHttpError && error.cooldown) this.logRateLimit(account, error);
            // A transient failure (rate limit, 5xx, network) keeps the last list instead of showing an empty inbox.
            if (
              previous?.fingerprint === fingerprint &&
              (!(error instanceof GitHubHttpError) || error.cooldown || error.status >= 500)
            ) {
              const linkedIdentities = getWorkspacePullRequestIdentities(workspaces, account);
              const items = previous.items.filter((item) => {
                if (typeof item.prKey !== "string" || rejectedPullRequests.has(item.prKey.toLowerCase())) return false;
                const generation = previous.followedOnly.get(item.prKey.toLowerCase());
                if (generation !== undefined) {
                  const live = this.reviewStore.getTrackedPullRequest(item.prKey)?.githubFollow as
                    FollowedGitHubPullRequest | undefined;
                  if (
                    live?.generation !== generation ||
                    this.matchingFollowEntries(account, item.prKey).length !== 1 ||
                    !matchesFollowedPullRequestSummary(item, live)
                  ) {
                    if (!hasMatchingWorkspace(item.prKey, ctx.detailMap[item.prKey])) delete ctx.detailMap[item.prKey];
                    return false;
                  }
                  followedOnly.set(item.prKey.toLowerCase(), generation);
                }
                const conflict = linkedIdentities
                  .get(item.prKey.toLowerCase())
                  ?.some((pinned) => !matchesWorkspacePullRequestIdentity(item, pinned));
                if (conflict) {
                  delete ctx.detailMap[item.prKey];
                  rejectedPullRequests.add(item.prKey.toLowerCase());
                }
                return !conflict;
              });
              ctx.visibleSummaries.push(...items);
              const searchPartial = previous.searchPartial || items.length !== previous.items.length;
              if (items.length !== previous.items.length) {
                this.lastInboxPolls.set(account.id, { ...previous, items, searchPartial });
              }
              if (ctx.connectionSnapshot) {
                ctx.connectionSnapshot.inboxStale = true;
                if (searchPartial || rejectedPullRequests.size) ctx.connectionSnapshot.inboxSearchPartial = true;
              }
            } else {
              this.lastInboxPolls.delete(account.id);
            }
            throw error;
          } finally {
            for (const key of rejectedPullRequests) rejectedActivityKeys.add(key);
          }
        },
        isPrResolved: (existing) => {
          const state = (existing?.pullRequest as Record<string, unknown> | undefined)?.state;
          return state === "closed" || state === "merged";
        },
        resolveStalePr: async (ws: SyncWorkspace, existing, conn, token) => {
          const key = ws.review?.prKey;
          if (
            !key ||
            conn.enabled === false ||
            failedInboxAccounts.has(conn.id) ||
            deferredInboxKeys.has(key) ||
            (ws.review?.automationProbe !== true && (ws.profileId || "default") !== (conn.profileId || "default"))
          ) {
            return null;
          }
          const cycle = staleReviewCycles.get(conn.id) || { seen: new Set<string>(), count: 0 };
          staleReviewCycles.set(conn.id, cycle);
          cycle.seen.add(key);
          const round = this.staleReviewRounds.get(conn.id) || new Set<string>();
          if (cycle.count >= staleReviewProbeLimit || round.has(key)) return null;
          cycle.count++;
          round.add(key);
          this.staleReviewRounds.set(conn.id, round);
          const account = conn as SyncConnection;
          try {
            const resolved = await this._resolveStaleGitHubPr(ws, existing, account, token);
            return isCurrent() && this.credentialStore.getSecret(account.tokenRef || "") === token ? resolved : null;
          } catch (error) {
            if (!(error instanceof GitHubHttpError) || error.status !== 401) throw error;
            if (isCurrent() && this.credentialStore.getSecret(account.tokenRef || "") === token) {
              await this.recordAuthenticationFailure(account, error).catch((persistError: unknown) => {
                this.log.warn("Could not save GitHub authentication failure", {
                  connectionId: account.id,
                  error: (persistError as Error).message,
                });
              });
            }
            return null;
          }
        },
      },
    );
    if (!isCurrent()) return snapshot as unknown as Record<string, unknown>;
    const retainedDetailKeys = new Set(Object.keys(snapshot.pullRequests).map((key) => key.toLowerCase()));
    for (const account of snapshot.connections) {
      if (account.status === "error" && !account.inboxStale) this.lastInboxPolls.delete(account.id);
      const poll = this.lastInboxPolls.get(account.id);
      if (poll) {
        const items = poll.items.filter((item) => typeof item.prKey === "string" && keepPullRequestSummary(item.prKey));
        for (const key of poll.followedOnly.keys()) {
          if (!retainedDetailKeys.has(key)) poll.followedOnly.delete(key);
        }
        if (items.length !== poll.items.length) this.lastInboxPolls.set(account.id, { ...poll, items });
      }
    }
    for (const [id, round] of this.staleReviewRounds) {
      if (failedInboxAccounts.has(id)) continue;
      const seen = staleReviewCycles.get(id)?.seen;
      if (!seen || [...seen].every((key) => round.has(key))) {
        this.staleReviewRounds.delete(id);
      } else {
        for (const key of round) if (!seen.has(key)) round.delete(key);
      }
    }
    if (remainingAutomationCheckFetches > 0) this.automationChecksVisited.clear();
    else
      for (const key of this.automationChecksVisited)
        if (!seenAutomationCheckKeys.has(key)) this.automationChecksVisited.delete(key);
    return snapshot as unknown as Record<string, unknown>;
  }

  /**
   * Combine the account's search results before spending its hydration budget
   * so one query or an active checkout cannot displace every other candidate.
   */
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
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const api = this.api as any;

    const assertCurrent = () => {
      if (ctx.isCurrent?.() === false) throw new Error("The GitHub connection changed while syncing pull requests.");
    };
    const authenticatedUser = await this._getAuthenticatedUserIdentity(connection, token);
    assertCurrent();
    const login = authenticatedUser?.login || connection.currentUserLogin;
    if (!login) throw new Error("GitHub login is not configured. Re-verify the connection.");
    const summaryConnection: SyncConnection = {
      ...connection,
      currentUserLogin: authenticatedUser?.login || connection.currentUserLogin,
      authenticatedUser,
    };

    // Build search queries for inbox
    const owners = new Set((connection.ownerFilters || []).map((owner) => owner.toLowerCase()));
    const repositories = new Set((connection.repositoryFilters || []).map((repo) => repo.toLowerCase()));
    const ownerScope = [...owners].map((owner) => `org:${owner}`).join(" ");
    const repoScope = [...repositories].map((repo) => `repo:${repo}`).join(" ");

    const scope = repoScope || ownerScope;

    const queries = [
      `is:pr is:open archived:false review-requested:${login} ${scope}`.trim(),
      `is:pr is:open archived:false author:${login} ${scope}`.trim(),
      // Draft PRs cannot carry review requests on GitHub. Assigned drafts are
      // still personal inbox items. Explicit repository filters opt into a
      // bounded watch of all open PRs there so draft→ready remains observable.
      `is:pr is:open archived:false assignee:${login} ${scope}`.trim(),
      ...(repoScope ? [`is:pr is:open archived:false ${repoScope}`.trim()] : []),
    ];

    const candidates = new Map<
      string,
      {
        prOwner: string;
        prRepo: string;
        pullNumber: number;
        assignedToMe: boolean;
        followed?: FollowedGitHubPullRequest;
      }
    >();

    let searchPartial = false;
    const markSearchPartial = () => {
      searchPartial = true;
    };
    const apiBase = new URL(connection.apiBaseUrl || "https://api.github.com");
    const repositoryPrefix = `${apiBase.pathname.replace(/\/$/, "")}/repos/`;
    const searchKeys = new Map<string, string>();
    const normalizedLogin = login.toLowerCase();
    const isAssignedToViewer = (assignees: unknown): boolean =>
      Array.isArray(assignees) &&
      assignees.some(
        (assignee: { login?: unknown } | null) =>
          typeof assignee?.login === "string" && assignee.login.toLowerCase() === normalizedLogin,
      );
    assertCurrent();
    // The (at most four) queries are independent reads; the results are still processed in query order below,
    // so the first-seen candidate order is unchanged.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const searchResultsByQuery: any[][] = await Promise.all(
      queries.map((query) => api.searchPullRequests(connection, token, query, markSearchPartial)),
    );
    assertCurrent();
    for (const searchResults of searchResultsByQuery) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const item of searchResults as any[]) {
        const repositoryUrl = typeof item?.repository_url === "string" ? URL.parse(item.repository_url) : null;
        const pullUrl = typeof item?.pull_request?.url === "string" ? URL.parse(item.pull_request.url) : null;
        const repoFullName = repositoryUrl?.pathname.startsWith(repositoryPrefix)
          ? repositoryUrl.pathname.slice(repositoryPrefix.length)
          : "";
        const pullNumber = item?.number;
        if (
          !repositoryUrl ||
          !pullUrl ||
          repositoryUrl.origin !== apiBase.origin ||
          pullUrl.origin !== apiBase.origin ||
          repositoryUrl.username ||
          repositoryUrl.password ||
          repositoryUrl.search ||
          repositoryUrl.hash ||
          pullUrl.username ||
          pullUrl.password ||
          pullUrl.search ||
          pullUrl.hash ||
          !githubWorkItemRepository.test(repoFullName) ||
          !Number.isSafeInteger(pullNumber) ||
          pullNumber < 1 ||
          pullUrl.pathname.toLowerCase() !== `${repositoryUrl.pathname}/pulls/${pullNumber}`.toLowerCase()
        ) {
          markSearchPartial();
          continue;
        }
        const [prOwner, prRepo] = repoFullName.split("/");
        if (
          repositories.size
            ? !repositories.has(repoFullName.toLowerCase())
            : owners.size && !owners.has(prOwner.toLowerCase())
        ) {
          markSearchPartial();
          continue;
        }
        const prKey = createPullRequestKey(connection.id, prOwner, prRepo, pullNumber);
        const searchKey = prKey.toLowerCase();
        ctx.followedOnly.delete(searchKey);
        const previousKey = searchKeys.get(searchKey);
        const existing = previousKey && candidates.get(previousKey);
        const assignedToMe = isAssignedToViewer(item.assignees);
        if (existing) {
          existing.assignedToMe ||= assignedToMe;
          continue;
        }
        searchKeys.set(searchKey, prKey);
        candidates.set(prKey, { prOwner, prRepo, pullNumber, assignedToMe });
      }
    }

    const followsByAddress = new Map<string, { key: string; followed: FollowedGitHubPullRequest } | null>();
    for (const [key, tracked] of Object.entries(this.reviewStore.getState().trackedPullRequests || {})) {
      if (tracked.connectionId !== connection.id) continue;
      const followed = tracked.githubFollow as FollowedGitHubPullRequest | undefined;
      if (
        !followed ||
        !matchesFollowedGitHubScope(followed, summaryConnection) ||
        !Number.isSafeInteger(followed.number) ||
        followed.number < 1
      )
        continue;
      const [prOwner, prRepo] = followed.repository.split("/");
      if (key !== createPullRequestKey(connection.id, prOwner, prRepo, followed.number)) continue;
      const address = key.toLowerCase();
      followsByAddress.set(address, followsByAddress.has(address) ? null : { key, followed });
    }
    for (const entry of followsByAddress.values()) {
      if (!entry) continue;
      const { key, followed } = entry;
      const [prOwner, prRepo] = followed.repository.split("/");
      const searchKey = searchKeys.get(key.toLowerCase());
      if (!searchKey) ctx.followedOnly.set(key.toLowerCase(), followed.generation);
      const existing = candidates.get(searchKey || key);
      if (searchKey && searchKey !== key) candidates.delete(searchKey);
      candidates.set(key, {
        prOwner,
        prRepo,
        pullNumber: followed.number,
        assignedToMe: existing?.assignedToMe || false,
        followed,
      });
    }

    const openedReviews = getWorkspacePullRequestIdentities(workspaces, connection);
    const candidateKeys = [...candidates.keys()];
    const selected = new Set(
      candidateKeys.length <= inboxHydrationLimit
        ? candidateKeys
        : candidateKeys.filter((key) => openedReviews.has(key.toLowerCase())).slice(0, inboxReviewPriorityLimit),
    );
    const rotating = candidateKeys.filter((key) => !selected.has(key)).sort();
    const count = Math.min(inboxHydrationLimit - selected.size, rotating.length);
    const from = rotating.length ? (ctx.previousPoll?.nextIndex || 0) % rotating.length : 0;
    for (let index = 0; index < count; index++) selected.add(rotating[(from + index) % rotating.length]);
    const followedProbes = new Set(
      [...selected]
        .filter((key) => candidates.get(key)?.followed)
        .map((key) => ({
          key,
          lastAttempt: Number(this.reviewStore.getTrackedPullRequest(key)?.githubFollowCheckAttemptAt) || 0,
        }))
        .sort((a, b) => a.lastAttempt - b.lastAttempt)
        .slice(0, followedCheckPollLimit)
        .map(({ key }) => key),
    );
    const cached = new Map((ctx.previousPoll?.items || []).map((item) => [item.prKey, item]));
    for (const key of candidateKeys) {
      if (selected.has(key)) continue;
      ctx.deferredInboxKeys.add(key);
      const previous = cached.get(key);
      const previousGeneration = ctx.previousPoll?.followedOnly.get(key.toLowerCase());
      const followed = candidates.get(key)?.followed;
      if (
        (previousGeneration !== undefined && followed?.generation !== previousGeneration) ||
        (followed && previous && !matchesFollowedPullRequestSummary(previous, followed))
      ) {
        delete detailMap[key];
        continue;
      }
      if (
        openedReviews.get(key.toLowerCase())?.some((pinned) => !matchesWorkspacePullRequestIdentity(previous, pinned))
      ) {
        ctx.rejectedPullRequests.add(key.toLowerCase());
        delete detailMap[key];
        continue;
      }
      if (previous) visibleSummaries.push(previous);
    }

    // Only the pure reads (PR detail and its four list reads) are prefetched, through a small pool: GitHub's
    // secondary rate limits make wide fan-out risky. Everything stateful (budgets, events, follow
    // re-validation, check reads) still runs in the loop below, in the original order. Every prefetch promise
    // resolves (errors are captured as values), so a result the loop never reaches cannot become an unhandled
    // rejection, and results of an aborted loop are simply never read.
    type HydrationReads = {
      /** Set when the PR detail read failed in a way the loop must rethrow. */
      error?: unknown;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pr: any;
      lists?: {
        /** A 401 from a list read; rethrown only once the PR passes validation, as before. */
        error?: unknown;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        reviews: any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        reviewComments: any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        issueComments: any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        requestedReviewers: any;
        reviewCommentsPartial: boolean;
        issueCommentsPartial: boolean;
        reviewerRequestsComplete: boolean;
      };
    };
    // Pure identity checks (no state is touched), shared by the prefetch, which skips the list reads of a pull
    // request that is going to be rejected, and by the loop, which applies the rejection.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rejectsHydratedPullRequest = (prKey: string, pr: any): boolean => {
      const { prOwner, prRepo, pullNumber, followed } = candidates.get(prKey)!;
      return Boolean(
        !matchesGitHubPullRequest(pr, `${prOwner}/${prRepo}`, pullNumber) ||
        !matchesPinnedPullRequest(pr.node_id, pr.id, followed) ||
        (followed?.repositoryId && gitHubBaseRepositoryId(pr) !== followed.repositoryId) ||
        (followed?.sourceRepositoryId &&
          exactGitHubRestId((pr.head as { repo?: { id?: unknown } } | undefined)?.repo?.id) !==
            followed.sourceRepositoryId) ||
        openedReviews.get(prKey.toLowerCase())?.some((pinned) => {
          const head = pr.head as { repo?: { id?: unknown } } | undefined;
          return (
            !matchesPinnedPullRequest(pr.node_id, pr.id, pinned) ||
            !matchesPinnedGitHubRepositories(gitHubBaseRepositoryId(pr), head?.repo?.id, pinned)
          );
        }),
      );
    };
    const hydrationReads = new Map<string, Promise<HydrationReads>>();
    const settleHydration = new Map<string, (reads: HydrationReads) => void>();
    const hydrationQueue = [...selected];
    let hydrationHalted: unknown;
    const prefetchHydration = async (prKey: string): Promise<HydrationReads> => {
      const { prOwner, prRepo, pullNumber, followed } = candidates.get(prKey)!;
      let pr;
      try {
        pr = await api.getPullRequest(connection, token, prOwner, prRepo, pullNumber);
      } catch (error) {
        if (followed && error instanceof GitHubHttpError && [403, 404, 410].includes(error.status) && !error.cooldown) {
          return { pr: null };
        }
        return { pr: null, error };
      }
      if (rejectsHydratedPullRequest(prKey, pr)) return { pr };
      let reviewerRequestsComplete = true;
      let issueCommentsPartial = false;
      const markIssueCommentsPartial = () => {
        issueCommentsPartial = true;
      };
      let reviewCommentsPartial = false;
      const markReviewCommentsPartial = () => {
        reviewCommentsPartial = true;
      };
      const fallback = <T>(error: unknown, value: T, markIncomplete?: () => void): T => {
        if (error instanceof GitHubHttpError && error.status === 401) throw error;
        markIncomplete?.();
        return value;
      };
      try {
        const [reviews, reviewComments, issueComments, requestedReviewers] = await Promise.all([
          api
            .listReviews(connection, token, prOwner, prRepo, pullNumber)
            .catch((error: unknown) => fallback(error, [])),
          api
            .listReviewComments(connection, token, prOwner, prRepo, pullNumber, markReviewCommentsPartial)
            .catch((error: unknown) => fallback(error, [], markReviewCommentsPartial)),
          api
            .listIssueComments(connection, token, prOwner, prRepo, pullNumber, markIssueCommentsPartial)
            .catch((error: unknown) => fallback(error, [], markIssueCommentsPartial)),
          api
            .listRequestedReviewers(connection, token, prOwner, prRepo, pullNumber, () => {
              reviewerRequestsComplete = false;
            })
            .catch((error: unknown) =>
              fallback(error, {}, () => {
                reviewerRequestsComplete = false;
              }),
            ),
        ]);
        return {
          pr,
          lists: {
            reviews,
            reviewComments,
            issueComments,
            requestedReviewers,
            reviewCommentsPartial,
            issueCommentsPartial,
            reviewerRequestsComplete,
          },
        };
      } catch (error) {
        return { pr, lists: { error } as NonNullable<HydrationReads["lists"]> };
      }
    };
    for (const key of selected) {
      let settle!: (reads: HydrationReads) => void;
      hydrationReads.set(key, new Promise<HydrationReads>((resolve) => (settle = resolve)));
      settleHydration.set(key, settle);
    }
    const hydrationWorker = async () => {
      for (let key = hydrationQueue.shift(); key !== undefined; key = hydrationQueue.shift()) {
        const settle = settleHydration.get(key)!;
        if (hydrationHalted === undefined && ctx.isCurrent?.() === false) {
          hydrationHalted = new Error("The GitHub connection changed while syncing pull requests.");
        }
        if (hydrationHalted !== undefined) {
          settle({ pr: null, error: hydrationHalted });
          continue;
        }
        const reads = await prefetchHydration(key);
        // The loop rethrows this error at this key, which precedes every key not started yet, so the poll is
        // going to abort: do not start more reads for it.
        if (reads.error !== undefined) hydrationHalted = reads.error;
        settle(reads);
      }
    };
    for (let worker = 0; worker < Math.min(inboxHydrationConcurrency, selected.size); worker++) void hydrationWorker();

    try {
      for (const prKey of selected) {
        assertCurrent();
        const { prOwner, prRepo, pullNumber, assignedToMe, followed } = candidates.get(prKey)!;
        const prefetched = await hydrationReads.get(prKey)!;
        if (prefetched.error !== undefined) throw prefetched.error;
        const pr = prefetched.pr;
        assertCurrent();
        if (rejectsHydratedPullRequest(prKey, pr)) {
          markSearchPartial();
          ctx.rejectedPullRequests.add(prKey.toLowerCase());
          delete detailMap[prKey];
          if (followed) {
            const replaced = Symbol();
            await this.reviewStore
              .upsertTrackedPullRequest(prKey, { githubFollowBaseline: null }, (current) => {
                assertCurrent();
                if (current?.githubFollow !== followed) throw replaced;
              })
              .catch((error: unknown) => {
                if (error !== replaced) throw error;
              });
          }
          continue;
        }

        const lists = prefetched.lists!;
        if (lists.error !== undefined) throw lists.error;
        const { reviews, reviewComments, requestedReviewers, reviewCommentsPartial, issueCommentsPartial } = lists;
        const issueCommentsList = lists.issueComments;
        const reviewerRequestsComplete = lists.reviewerRequestsComplete;

        const {
          githubFollow: _follow,
          githubPendingStackRegistration: _pendingStackRegistration,
          ...tracked
        } = this.reviewStore.getTrackedPullRequest(prKey) || {};
        const isStillFollowed = () =>
          followed &&
          (this.reviewStore.getTrackedPullRequest(prKey)?.githubFollow as FollowedGitHubPullRequest | undefined)
            ?.generation === followed.generation;
        const summaryInput = {
          connection: summaryConnection,
          pr,
          reviews,
          reviewComments,
          issueComments: issueCommentsList,
          requestedReviewers,
          tracked,
          workspaces,
          gitSnapshots,
          activeProfileId,
          now: this.now,
        };
        let { summary, internals } = buildPullRequestSummary(summaryInput);
        let checksLoaded = false;
        const headSha = String((pr.head as { sha?: unknown } | undefined)?.sha || "");
        const base = pr.base as { sha?: unknown; ref?: unknown } | undefined;
        const baseSha = base?.sha;
        const baseBranch = base?.ref;
        const automationChecks = Boolean(headSha && ctx.takeAutomationChecks?.(summary));
        const probeFollow = Boolean(headSha && isStillFollowed() && pr.state === "open" && followedProbes.has(prKey));
        const probeDeadline = automationChecks || probeFollow ? AbortSignal.timeout(8000) : undefined;
        const mergeQueueRead =
          probeFollow &&
          typeof pr.node_id === "string" &&
          pr.node_id &&
          typeof baseSha === "string" &&
          baseSha &&
          typeof baseBranch === "string" &&
          baseBranch
            ? api
                .getFollowedMergeQueueEntry(
                  connection,
                  token,
                  { nodeId: pr.node_id, headSha, baseSha, baseBranch },
                  probeDeadline,
                )
                .catch((error: unknown) =>
                  error instanceof GitHubHttpError && error.status === 401 ? error : undefined,
                )
            : undefined;
        let nextFollowCheckState: ReturnType<typeof followedCheckState> = null;
        if (automationChecks || probeFollow) {
          try {
            let inputs: Parameters<typeof buildPullRequestSummary>[0] | null;
            if (automationChecks) {
              const [checkRuns, combinedStatus] = await Promise.all([
                api.listCheckRuns(connection, token, prOwner, prRepo, headSha, probeDeadline),
                api.getCombinedStatus(connection, token, prOwner, prRepo, headSha, probeDeadline),
              ]);
              inputs = { ...summaryInput, checkRuns, combinedStatus };
            } else {
              const fetched = await api.getFollowedCheckInputs(
                connection,
                token,
                prOwner,
                prRepo,
                headSha,
                probeDeadline,
              );
              inputs = fetched ? { ...summaryInput, ...fetched } : null;
            }
            probeDeadline?.throwIfAborted();
            if (inputs) {
              ({ summary, internals } = buildPullRequestSummary(inputs));
              checksLoaded = true;
              if (automationChecks && ctx.isCurrent?.() !== false)
                this.onAutomationChecks?.(summary, new Date(this.now()).toISOString());
              if (probeFollow)
                nextFollowCheckState = followedCheckState(buildCheckSummary(inputs.checkRuns, inputs.combinedStatus));
            }
          } catch (error) {
            if (error instanceof GitHubHttpError && error.status === 401) throw error;
            this.log.warn("GitHub check polling failed", { prKey, err: (error as Error).message || String(error) });
          }
          if (!checksLoaded) {
            const checks = summary.checks as ReturnType<typeof buildCheckSummary>;
            summary = { ...summary, checks: { ...checks, incomplete: true } };
          }
        }
        const mergeQueueEntry = await mergeQueueRead;
        if (mergeQueueEntry instanceof GitHubHttpError) throw mergeQueueEntry;
        assertCurrent();
        const stillFollowed = isStillFollowed();
        if (followed && !stillFollowed && !searchKeys.has(prKey.toLowerCase())) continue;
        const checkFollow = Boolean(stillFollowed && probeFollow);
        const followCheckAttemptAt = checkFollow ? this.now() : tracked.githubFollowCheckAttemptAt;
        const followBaseline = stillFollowed && followed ? followed.generation : null;
        const seedFollow = Boolean(
          followBaseline &&
          (tracked.githubFollowBaseline !== followBaseline ||
            !ctx.previousPoll?.items.some((item) => item.prKey === prKey)),
        );
        // A PR outside this poll's budget, or a failed API request, must not replace
        // a real check baseline with the empty placeholder from the summary.
        if (!checksLoaded && tracked.lastChecksSignature) internals.checksSignature = tracked.lastChecksSignature;
        const assigned = Array.isArray(pr.assignees) ? isAssignedToViewer(pr.assignees) : assignedToMe;
        (summary as Record<string, unknown>).notificationInterest = assigned
          ? "assigned"
          : repoScope
            ? "watched-repository"
            : "inbox";
        if (pr.state === "open" || !followed) visibleSummaries.push(summary);

        const { events, lastNotifiedActivityAt } = this._detectGitHubReviewActivityDeltas({
          tracked,
          summary,
          internals,
          seedingConnection: seedingConnection || seedFollow,
          followed: Boolean(stillFollowed),
          followedChecks: checkFollow,
        });
        const previousFollowCheckState =
          !seedFollow && tracked.githubFollowCheckHead === headSha ? tracked.githubFollowCheckState : null;
        if (
          previousFollowCheckState &&
          nextFollowCheckState &&
          nextFollowCheckState !== "pending" &&
          previousFollowCheckState !== nextFollowCheckState
        ) {
          events.push(
            buildReviewActivityEvent({
              provider: "github",
              summary: summary as unknown as Parameters<typeof buildReviewActivityEvent>[0]["summary"],
              kind: nextFollowCheckState === "failed" ? "pr-checks-failed" : "pr-checks-passed",
              at: new Date(this.now()).toISOString(),
              title: `Checks ${nextFollowCheckState} on ${prOwner}/${prRepo} #${pullNumber}`,
              body: truncateBody(String(pr.title || "")),
              urgency: nextFollowCheckState === "failed" ? "urgent" : "normal",
            }),
          );
        }
        const nextReviewerRequests =
          stillFollowed && pr.state === "open" && reviewerRequestsComplete
            ? followedReviewerRequests(requestedReviewers)
            : null;
        const previousReviewerRequests =
          !seedFollow && Array.isArray(tracked.githubFollowReviewerRequests)
            ? tracked.githubFollowReviewerRequests
            : null;
        if (previousReviewerRequests && nextReviewerRequests) {
          const previous = new Set(previousReviewerRequests);
          const added = nextReviewerRequests.filter((reviewer) => !previous.has(reviewer));
          if (added.length) {
            events.push(
              buildReviewActivityEvent({
                provider: "github",
                summary: summary as unknown as Parameters<typeof buildReviewActivityEvent>[0]["summary"],
                kind: "pr-reviewer-requested",
                at: new Date(this.now()).toISOString(),
                title: `Review requested on ${prOwner}/${prRepo} #${pullNumber}`,
                body: truncateBody(added.join(", ")),
              }),
            );
          }
        }
        const previousQueueEntryId =
          stillFollowed && !seedFollow && tracked.githubFollowState === "open"
            ? tracked.githubFollowQueueEntryId
            : undefined;
        if (mergeQueueEntry && previousQueueEntryId !== undefined && previousQueueEntryId !== mergeQueueEntry.id) {
          events.push(
            buildReviewActivityEvent({
              provider: "github",
              summary: summary as unknown as Parameters<typeof buildReviewActivityEvent>[0]["summary"],
              kind: "pr-merge-queued",
              at: mergeQueueEntry.enqueuedAt,
              title: `${prOwner}/${prRepo} #${pullNumber} entered the merge queue`,
              body: truncateBody(String(pr.title || "")),
            }),
          );
        }
        const followState = gitHubPullRequestState(pr);
        const delayedMerge =
          ctx.previousPoll !== undefined &&
          tracked.githubFollowBaseline === followBaseline &&
          tracked.githubFollowState === "closed" &&
          followState === "merged";
        // Closure is judged against the persisted state of THIS follow, not the
        // in-memory poll: a restart, a token or scope change, or a failed poll
        // drops the poll, and a PR closed in that gap must still notify. The
        // persisted state becomes closed/merged with this event, so it fires once.
        const observedClosure =
          (followBaseline !== null &&
            tracked.githubFollowBaseline === followBaseline &&
            tracked.githubFollowState === "open" &&
            followState !== "open") ||
          delayedMerge;
        if (followBaseline && observedClosure) {
          const closedAt = followState === "merged" ? pr.merged_at : pr.closed_at;
          const eventTime =
            typeof closedAt === "string" && Number.isFinite(Date.parse(closedAt))
              ? closedAt
              : new Date(this.now()).toISOString();
          const event = buildReviewActivityEvent({
            provider: "github",
            summary: summary as unknown as Parameters<typeof buildReviewActivityEvent>[0]["summary"],
            kind: "pr-merge-status-changed",
            at: eventTime,
            title: `${prOwner}/${prRepo} #${pullNumber} was ${followState}`,
            body: truncateBody(String(pr.title || "")),
          });
          events.push(delayedMerge ? { ...event, id: `${event.id}:merged` } : event);
        }
        newActivityEvents.push(...events);

        summary.githubReviewCommentsPartial = reviewCommentsPartial;
        summary.githubIssueCommentsPartial = issueCommentsPartial;
        const repositoryId = gitHubBaseRepositoryId(pr);
        const githubDiffIdentity =
          authenticatedUser?.id && repositoryId
            ? {
                repositoryId,
                accountId: authenticatedUser.id,
                profileId: connection.profileId || activeProfileId,
                apiOrigin: new URL(connection.apiBaseUrl || "https://api.github.com").origin,
              }
            : undefined;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const bridgeStore = this.reviewBridgeStore as any;
        if (bridgeStore?.syncPullRequest) {
          try {
            await bridgeStore.syncPullRequest({ ...summary, githubDiffIdentity });
          } catch (error) {
            this.log.warn("review bridge sync failed", { prKey, err: (error as Error).message || String(error) });
          }
        }

        trackedPullRequests[prKey] = {
          ...(tracked || {}),
          key: prKey,
          connectionId: connection.id,
          pullRequestNumber: pullNumber,
          owner: prOwner,
          repo: prRepo,
          reviewWorkspaceId: summary.reviewWorkspaceId || tracked.reviewWorkspaceId || "",
          lastRemoteActivityAt: summary.lastRemoteActivityAt,
          lastReviewStateSignature: internals.reviewStateSignature,
          lastHeadSha: internals.headSha,
          lastDraftState:
            (summary.pullRequest as Record<string, unknown> | undefined)?.draft === true ? "draft" : "ready",
          lastChecksSignature: checksLoaded ? internals.checksSignature : tracked.lastChecksSignature,
          lastSeenActivityAt: tracked.lastSeenActivityAt || null,
          lastNotifiedActivityAt,
          githubFollowBaseline: followBaseline,
          githubFollowState: followBaseline ? followState : null,
          githubFollowQueueEntryId:
            followBaseline && followState === "open"
              ? mergeQueueEntry === undefined
                ? previousQueueEntryId
                : (mergeQueueEntry?.id ?? null)
              : undefined,
          githubFollowReviewerRequests: followBaseline ? (nextReviewerRequests ?? previousReviewerRequests) : null,
          githubFollowCheckAttemptAt: followBaseline ? followCheckAttemptAt : null,
          githubFollowCheckHead: followBaseline ? headSha : null,
          githubFollowCheckState: followBaseline ? nextFollowCheckState || previousFollowCheckState : null,
        };
        const previousDetail = detailMap[prKey];
        const previousRevision = previousDetail?.githubDiffRevision as GitHubDiffSnapshot | null | undefined;
        const keepDetail =
          previousRevision &&
          githubDiffIdentity &&
          sameGitHubDiffRevision(previousRevision, gitHubDiffRevision(pr)) &&
          sameGitHubDiffIdentity(previousRevision, githubDiffIdentity);
        detailMap[prKey] = keepDetail
          ? {
              ...previousDetail,
              ...summary,
              githubThreadsPartial: reviewCommentsPartial || previousDetail.githubThreadMetadataPartial === true,
            }
          : { ...summary, githubThreadsPartial: reviewCommentsPartial };
      }
    } finally {
      // However the loop ends (a rethrown read error, a failed store write, a scope change), the prefetch stops
      // starting reads for keys nobody will consume.
      hydrationHalted ??= new Error("The GitHub pull request sync stopped.");
    }
    return {
      nextIndex: rotating.length ? (from + count) % rotating.length : 0,
      deferred: candidates.size - selected.size,
      searchPartial,
    };
  }

  /** Refresh a workspace-linked PR whose state could not be determined from search. */
  async _resolveStaleGitHubPr(
    ws: SyncWorkspace,
    existing: Record<string, unknown> | undefined,
    conn: SyncConnection,
    token: string,
  ): Promise<Record<string, unknown> | null> {
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const review = ws.review;
    const repository = review?.repository?.fullName || "";
    const rawNumber = String(review?.pullRequest?.number || review?.pullRequest?.id || "");
    const pullNumber = Number(rawNumber);
    const [owner, repo, extra] = repository.split("/");
    if (
      !review ||
      !review.prKey ||
      review.connectionId !== conn.id ||
      !GITHUB_NAME_SEGMENT.test(owner || "") ||
      !GITHUB_NAME_SEGMENT.test(repo || "") ||
      extra !== undefined ||
      !/^[1-9]\d{0,15}$/.test(rawNumber) ||
      !Number.isSafeInteger(pullNumber) ||
      pullNumber < 1 ||
      review.prKey.toLowerCase() !== createPullRequestKey(conn.id, owner, repo, pullNumber).toLowerCase()
    )
      return null;
    const key = review.prKey;
    const storedPullRequest = existing?.pullRequest as { nodeId?: string; restId?: number } | undefined;
    const linkedPullRequest = review.pullRequest;
    const pinnedIdentities = [linkedPullRequest, storedPullRequest];
    try {
      const signal = AbortSignal.timeout(8000);
      const pr = await api.getPullRequest(conn, token, owner, repo, pullNumber, signal);
      signal.throwIfAborted();
      const head = pr?.head as { repo?: { id?: unknown } } | undefined;
      if (
        !matchesGitHubPullRequest(pr, repository, pullNumber) ||
        !matchesPinnedGitHubRepositories(gitHubBaseRepositoryId(pr), head?.repo?.id, review) ||
        pinnedIdentities.some((identity) => !matchesPinnedPullRequest(pr.node_id, pr.id, identity))
      )
        return null;
      return {
        ...(existing || {}),
        connectionId: review.connectionId,
        repository: review.repository,
        pullRequest: {
          ...((existing?.pullRequest as Record<string, unknown>) || review.pullRequest || {}),
          ...(typeof pr.id === "number" && Number.isSafeInteger(pr.id) && pr.id > 0 && { restId: pr.id }),
          state: pr.state,
          mergedAt: gitHubPullRequestState(pr) === "merged" ? pr.merged_at : null,
          closedAt: typeof pr.closed_at === "string" && Number.isFinite(Date.parse(pr.closed_at)) ? pr.closed_at : null,
        },
      };
    } catch (error) {
      const statusCode = error instanceof GitHubHttpError ? error.status : undefined;
      if (statusCode === 401) throw error;
      // GitHub can hide private resources behind a 404 after access changes.
      this.log.warn("stale PR check failed, will retry next poll", {
        prKey: key,
        statusCode,
        err: statusCode ? `GitHub returned HTTP ${statusCode}` : (error as Error).message,
      });
      return null;
    }
  }

  /**
   * Compare a PR summary against its tracked state and emit review-activity
   * events for changes caused by people other than the current user.
   *
   * Mirror of AzureDevOpsManager._detectAzureReviewActivityDeltas — same
   * contract, GitHub-specific identity and vote logic.
   */
  _detectGitHubReviewActivityDeltas({
    tracked,
    summary,
    internals,
    seedingConnection,
    followed,
    followedChecks,
  }: DetectDeltasOptions): {
    events: import("./shared/review-activity.js").ReviewActivityEvent[];
    lastNotifiedActivityAt: string;
  } {
    const nowIso = new Date(this.now()).toISOString();
    const events: import("./shared/review-activity.js").ReviewActivityEvent[] = [];
    const myLogin = String(internals.myLogin || "").toLowerCase();
    const isSelfLogin = (login: unknown): boolean => Boolean(myLogin) && String(login || "").toLowerCase() === myLogin;

    if (seedingConnection) {
      return {
        events,
        lastNotifiedActivityAt:
          seedNotifiedTimestamp(summary as unknown as Parameters<typeof seedNotifiedTimestamp>[0], nowIso) || nowIso,
      };
    }

    const prevNotifiedAt = (tracked.lastNotifiedActivityAt as string) || "";
    const summaryRepo = summary.repository as Record<string, unknown>;
    const summaryPr = summary.pullRequest as Record<string, unknown>;
    const summaryAuthor = summary.author as Record<string, unknown>;

    if (!prevNotifiedAt) {
      const notificationInterest = String(summary.notificationInterest || "");
      const isSelfAuthor = String(summaryAuthor.login || "").toLowerCase() === myLogin;
      if (
        summary.role === "reviewer" ||
        notificationInterest === "assigned" ||
        (notificationInterest === "watched-repository" && !isSelfAuthor)
      ) {
        const title =
          summaryPr.draft === true
            ? `New draft pull request: ${summaryRepo.fullName} #${summaryPr.number}`
            : summary.role === "reviewer"
              ? `Review requested: ${summaryRepo.fullName} #${summaryPr.number}`
              : notificationInterest === "assigned"
                ? `Pull request assigned to you: ${summaryRepo.fullName} #${summaryPr.number}`
                : `New pull request: ${summaryRepo.fullName} #${summaryPr.number}`;
        events.push(
          buildReviewActivityEvent({
            provider: "github",
            summary: summary as unknown as Parameters<typeof buildReviewActivityEvent>[0]["summary"],
            kind: "pr-new",
            at: (summary.lastRemoteActivityAt as string) || nowIso,
            title,
            body: truncateBody(`${summaryAuthor.displayName}: ${summaryPr.title}`),
            actor: { login: summaryAuthor.login as string, displayName: summaryAuthor.displayName as string },
          }),
        );
      }
      return {
        events,
        lastNotifiedActivityAt:
          seedNotifiedTimestamp(summary as unknown as Parameters<typeof seedNotifiedTimestamp>[0], nowIso) || nowIso,
      };
    }

    const wasDraft = tracked.lastDraftState === "draft";
    const isDraft = summaryPr.draft === true;
    if (wasDraft && !isDraft) {
      events.push(
        buildReviewActivityEvent({
          provider: "github",
          summary: summary as unknown as Parameters<typeof buildReviewActivityEvent>[0]["summary"],
          kind: "pr-ready",
          at: nowIso,
          title: `Ready for review: ${summaryRepo.fullName} #${summaryPr.number}`,
          body: truncateBody(String(summaryPr.title || "")),
        }),
      );
    }

    // 1) New issue + review comments from other users.
    const newIssue = filterNewComments({
      comments: internals.otherIssueComments as unknown[],
      sinceIsoString: prevNotifiedAt,
      isSelf: () => false,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getTimestamp: (comment: any) => comment.updated_at || comment.created_at,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getAuthor: (comment: any) => comment.user || {},
    });
    const newReview = filterNewComments({
      comments: internals.otherReviewComments as unknown[],
      sinceIsoString: prevNotifiedAt,
      isSelf: () => false,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getTimestamp: (comment: any) => comment.updated_at || comment.created_at,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getAuthor: (comment: any) => comment.user || {},
    });
    const newComments = [
      ...(newIssue as Array<Record<string, unknown>>).map((comment) => ({
        comment,
        kind: "github-issue-comment" as const,
      })),
      ...(newReview as Array<Record<string, unknown>>).map((comment) => ({
        comment,
        kind: "github-review-comment" as const,
      })),
    ].sort(
      (a, b) =>
        parseDate(a.comment.updated_at || a.comment.created_at) -
        parseDate(b.comment.updated_at || b.comment.created_at),
    );
    if (newComments.length > 0) {
      const latest = newComments[newComments.length - 1].comment;
      const latestUser = latest.user as { login?: string; name?: string } | null | undefined;
      const targetKind = newComments[newComments.length - 1].kind;
      const actor = {
        login: latestUser?.login || "",
        displayName: latestUser?.name || latestUser?.login || "Someone",
      };
      const commentId = typeof latest.id === "string" || typeof latest.id === "number" ? String(latest.id) : "";
      const rootCommentId =
        typeof latest.in_reply_to_id === "string" || typeof latest.in_reply_to_id === "number"
          ? String(latest.in_reply_to_id)
          : commentId;
      const commentAt =
        (typeof latest.updated_at === "string" && latest.updated_at) ||
        (typeof latest.created_at === "string" && latest.created_at) ||
        nowIso;
      const title =
        newComments.length > 1
          ? `${newComments.length} new comments on ${summaryRepo.fullName} #${summaryPr.number}`
          : `New comment on ${summaryRepo.fullName} #${summaryPr.number}`;
      events.push(
        buildReviewActivityEvent({
          provider: "github",
          summary: summary as unknown as Parameters<typeof buildReviewActivityEvent>[0]["summary"],
          kind: "pr-new-comment",
          at: commentAt,
          title,
          body: truncateBody(`${actor.displayName}: ${typeof latest.body === "string" ? latest.body : ""}`),
          actor,
          commentTarget: commentId
            ? {
                kind: targetKind,
                commentId,
                ...(targetKind === "github-review-comment" && rootCommentId ? { threadId: rootCommentId } : {}),
              }
            : undefined,
        }),
      );
    }

    // 2) Review state change by somebody other than me.
    if (tracked.lastReviewStateSignature && tracked.lastReviewStateSignature !== internals.reviewStateSignature) {
      const prevMap = parseGitHubReviewSignature(tracked.lastReviewStateSignature as string);
      const currMap = parseGitHubReviewSignature(internals.reviewStateSignature as string);
      const changedLogins = diffSignatureKeys(prevMap, currMap, myLogin);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const reviewerMap = internals.reviewerMap as Map<string, any>;
      const changedReviewers = changedLogins
        .map((login) => reviewerMap.get(login))
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((reviewer: any) => reviewer && !isSelfLogin(reviewer.login));
      if (changedReviewers.length > 0) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const reviewer: any = changedReviewers[0];
        const verb =
          reviewer.state === "approved"
            ? "approved"
            : reviewer.state === "changes_requested"
              ? "requested changes"
              : reviewer.state === "dismissed"
                ? "dismissed their review"
                : "updated their review";
        events.push(
          buildReviewActivityEvent({
            provider: "github",
            summary: summary as unknown as Parameters<typeof buildReviewActivityEvent>[0]["summary"],
            kind: "pr-vote-changed",
            at: nowIso,
            title: `Review updated on ${summaryRepo.fullName} #${summaryPr.number}`,
            body: truncateBody(`${reviewer.displayName} ${verb}.`),
            actor: { login: reviewer.login, displayName: reviewer.displayName },
            urgency: reviewer.state === "changes_requested" ? "urgent" : "normal",
          }),
        );
      }
    }

    // 3) Source HEAD updated — GitHub doesn't tell us the pusher cheaply, so
    // only notify reviewers (the author almost always pushed themselves).
    if (tracked.lastHeadSha && tracked.lastHeadSha !== internals.headSha && (summary.role === "reviewer" || followed)) {
      events.push(
        buildReviewActivityEvent({
          provider: "github",
          summary: summary as unknown as Parameters<typeof buildReviewActivityEvent>[0]["summary"],
          kind: "pr-source-updated",
          at: (summaryPr.updatedAt as string) || nowIso,
          title: `${summaryRepo.fullName} #${summaryPr.number} has new commits`,
          body: "The source branch was updated.",
        }),
      );
    }

    // 4) Checks newly failing — relevant to the author (they need to fix).
    if (
      summary.role === "author" &&
      !followedChecks &&
      tracked.lastChecksSignature &&
      tracked.lastChecksSignature !== internals.checksSignature &&
      (internals.checksFailedCount as number) > 0
    ) {
      events.push(
        buildReviewActivityEvent({
          provider: "github",
          summary: summary as unknown as Parameters<typeof buildReviewActivityEvent>[0]["summary"],
          kind: "pr-checks-failed",
          at: nowIso,
          title: `Checks failing on ${summaryRepo.fullName} #${summaryPr.number}`,
          body: truncateBody(`${internals.checksFailedCount} check(s) failed.`),
          urgency: "urgent",
        }),
      );
    }

    return {
      events,
      lastNotifiedActivityAt: events.length > 0 ? nowIso : prevNotifiedAt,
    };
  }

  // ---------------------------------------------------------------------------
  // Mark PR as seen
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // PR detail enrichment (checks, files)
  // ---------------------------------------------------------------------------

  private async readReviewMergeBase(
    connection: ReturnType<GitHubManager["resolveConnectionAndToken"]>["connection"],
    token: string,
    owner: string,
    repo: string,
    revision: GitHubDiffRevision,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (
      !githubCommitShaSchema.safeParse(revision.baseSha).success ||
      !githubCommitShaSchema.safeParse(revision.headSha).success
    ) {
      return undefined;
    }
    const timeout = AbortSignal.timeout(4_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const result = await (this.api as ReturnType<typeof createGitHubApi>).getReviewHistory(
        connection,
        token,
        owner,
        repo,
        { baseSha: revision.baseSha, headSha: revision.headSha, previousHeadSha: revision.headSha },
        requestSignal,
      );
      return result.state === "verified" ? result.mergeBaseSha : undefined;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof GitHubHttpError && error.status === 401) throw error;
      return undefined;
    }
  }

  async ensurePullRequestDetail(
    prKey: string,
    {
      workspaces = [],
      force = false,
      signal,
    }: { workspaces?: SyncWorkspace[]; force?: boolean; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    assertPrKeyBelongsToProvider("github", prKey);
    const current = this.findActionSummary(prKey);
    if (!current) throw new Error("Pull request is not available in the current GitHub snapshot.");
    const currentRec = current as Record<string, unknown>;
    if (
      !force &&
      Array.isArray(currentRec.changedFiles) &&
      (currentRec.checks as Record<string, unknown> | undefined)?.items
    )
      return {
        ...currentRec,
      };

    this.setAuditContext({ connectionId: (currentRec.connectionId as string) || "", userInitiated: true });
    const connection = this.findConnection(currentRec.connectionId as string);
    if (!connection) throw new Error("GitHub connection was not found.");
    const token = this.credentialStore.getSecret(connection.tokenRef || "");
    if (!token) throw new Error("PAT is missing.");

    const repository = currentRec.repository as Record<string, unknown>;
    const pullRequest = currentRec.pullRequest as Record<string, unknown>;
    const owner = repository.owner as string;
    const repo = repository.name as string;
    const pullNumber = pullRequest.number as number;
    const headSha = pullRequest.headSha as string | undefined;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const api = this.api as any;

    const observeAuthentication = this.observeAuthentication(connection, token);
    const currentConnection = this.currentConnectionFor(connection, token);
    const assertConnectionCurrent = () => {
      if (!currentConnection()) throw new Error("The GitHub connection changed while loading the pull request.");
    };
    const sourceRepository = currentRec.sourceRepository as { id?: string; fullName?: string } | null | undefined;
    const assertSnapshotCurrent = () => {
      assertConnectionCurrent();
      const latest = this.findActionSummary(prKey);
      const latestPull = latest?.pullRequest as Record<string, unknown> | undefined;
      const latestRepository = latest?.repository as Record<string, unknown> | undefined;
      const latestSourceRepository = latest?.sourceRepository as typeof sourceRepository;
      const identityFields = [
        "number",
        "restId",
        "nodeId",
        "headSha",
        "targetCommitId",
        "sourceRefName",
        "targetRefName",
        "state",
        "updatedAt",
      ];
      if (
        latest?.connectionId !== currentRec.connectionId ||
        latestRepository?.fullName !== repository.fullName ||
        latestRepository?.id !== repository.id ||
        latestSourceRepository?.id !== sourceRepository?.id ||
        latestSourceRepository?.fullName?.toLowerCase() !== sourceRepository?.fullName?.toLowerCase() ||
        !latestPull ||
        identityFields.some((field) => latestPull[field] !== pullRequest[field])
      ) {
        throw new Error("The GitHub pull request changed while loading its review detail.");
      }
    };
    // Request handlers await this load and may follow it with local git work, so it
    // must leave room under the relay's 30 s response limit.
    const detailTimeout = AbortSignal.timeout(20_000);
    const detailDeadline = signal ? AbortSignal.any([signal, detailTimeout]) : detailTimeout;
    const readOr = async <T, F>(read: () => T, fallback: F): Promise<Awaited<T> | F> => {
      detailDeadline.throwIfAborted();
      if (!currentConnection()) return fallback;
      try {
        const result = await observeAuthentication(read);
        detailDeadline.throwIfAborted();
        return currentConnection() ? result : fallback;
      } catch (error) {
        if (error instanceof GitHubHttpError && error.status === 401) throw error;
        detailDeadline.throwIfAborted();
        return fallback;
      }
    };
    // `shared` is for the baseline read only. The reads after the files re-read the pull request to detect a push
    // in between, so they stay live: a shared copy would make that comparison meaningless.
    const getRemotePr = (shared = false) =>
      readOr(() => {
        const read = () =>
          api.getPullRequest(
            connection,
            token,
            owner,
            repo,
            pullNumber,
            AbortSignal.any([detailDeadline, AbortSignal.timeout(8000)]),
          );
        return shared ? agentMemoRead(["pr", connection.id, owner, repo, pullNumber], read) : read();
      }, null);
    const readFiles = async () => {
      const beforePr = await getRemotePr(true);
      const expectedRepository = `${owner}/${repo}`;
      const initialNodeId = typeof beforePr?.node_id === "string" ? beforePr.node_id : "";
      const repositoryId = gitHubBaseRepositoryId(beforePr);
      const before =
        matchesGitHubPullRequest(beforePr, expectedRepository, pullNumber) &&
        (!repository.id || repositoryId === repository.id) &&
        matchesGitHubSourceRepository(beforePr, currentRec.sourceRepository) &&
        (!pullRequest.nodeId || pullRequest.nodeId === initialNodeId) &&
        (pullRequest.restId === undefined || pullRequest.restId === beforePr.id) &&
        matchesReviewBranches(beforePr, pullRequest)
          ? gitHubDiffRevision(beforePr)
          : null;
      const unavailableActivity = { events: [], state: "unavailable" as const };
      const [files, mergeBaseSha, activity] = await Promise.all([
        before
          ? readOr(() => api.listPullRequestFiles(connection, token, owner, repo, pullNumber, detailDeadline), [])
          : [],
        before && before.headSha === headSha && before.baseSha === pullRequest.targetCommitId
          ? readOr(() => this.readReviewMergeBase(connection, token, owner, repo, before, detailDeadline), undefined)
          : undefined,
        before
          ? readOr(
              () =>
                (this.api as ReturnType<typeof createGitHubApi>).getPullRequestActivity(
                  connection,
                  token,
                  owner,
                  repo,
                  pullNumber,
                  1,
                  detailDeadline,
                ),
              unavailableActivity,
            )
          : unavailableActivity,
      ]);
      const afterPr = before ? await getRemotePr() : null;
      const sameRefIdentity = (first: unknown, last: unknown): boolean => {
        type Ref = { ref?: string; repo?: { id?: number; full_name?: string } } | undefined;
        const a = first as Ref;
        const b = last as Ref;
        return (
          a?.ref === b?.ref &&
          a?.repo?.id === b?.repo?.id &&
          a?.repo?.full_name?.toLowerCase() === b?.repo?.full_name?.toLowerCase()
        );
      };
      const matchesInitialPullRequest = (candidate: Record<string, unknown> | null) =>
        matchesGitHubPullRequest(candidate, expectedRepository, pullNumber) &&
        initialNodeId === (candidate.node_id || "") &&
        beforePr?.id === candidate.id &&
        repositoryId === gitHubBaseRepositoryId(candidate) &&
        sameRefIdentity(beforePr?.head, candidate.head) &&
        sameRefIdentity(beforePr?.base, candidate.base);
      const samePullRequest = matchesInitialPullRequest(afterPr);
      const after = samePullRequest ? gitHubDiffRevision(afterPr) : null;
      const account =
        before &&
        sameGitHubDiffRevision(before, after) &&
        before.headSha === headSha &&
        before.baseSha === pullRequest.targetCommitId &&
        repositoryId
          ? await readOr(() => this._getAuthenticatedUserIdentity(connection, token), null)
          : null;
      const revision =
        before && account?.id
          ? {
              ...before,
              ...(mergeBaseSha && { mergeBaseSha }),
              repositoryId,
              ...(initialNodeId && initialNodeId.length <= 500 && { pullRequestNodeId: initialNodeId }),
              accountId: account.id,
              profileId: connection.profileId || String(currentRec.profileId || "default"),
              apiOrigin: new URL(String(connection.apiBaseUrl || "https://api.github.com")).origin,
            }
          : null;
      const current =
        before &&
        after &&
        sameGitHubDiffRevision(before, after) &&
        before.headSha === headSha &&
        before.baseSha === pullRequest.targetCommitId;
      const threads =
        current &&
        typeof beforePr?.node_id === "string" &&
        Array.isArray(currentRec.threads) &&
        currentRec.threads.length
          ? readOr(
              () =>
                this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
                  (this.api as ReturnType<typeof createGitHubApi>).getReviewThreadMetadata(
                    connection,
                    token,
                    beforePr.node_id,
                    before,
                    detailDeadline,
                  ),
                ),
              null,
            )
          : null;
      const viewed =
        current && revision && typeof beforePr?.node_id === "string" && files.length
          ? readOr(
              () =>
                this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
                  (this.api as ReturnType<typeof createGitHubApi>).getViewedFiles(
                    connection,
                    token,
                    beforePr.node_id,
                    revision,
                    detailDeadline,
                  ),
                ),
              null,
            )
          : null;
      const [threadsResult, viewedStates] = await Promise.all([threads, viewed]);
      const recoveredReplies = new Map<number, GitHubThreadReply[]>();
      if (revision && threadsResult && typeof beforePr?.node_id === "string" && Array.isArray(currentRec.threads)) {
        const candidates = (currentRec.threads as Array<{ id: number; comments?: Array<{ id?: number }> }>)
          .filter((item) => {
            const count = threadsResult.metadata.get(item.id)?.comments.totalCount;
            const loaded = new Set((item.comments || []).map(({ id }) => id).filter(Number.isSafeInteger));
            return typeof count === "number" && count > loaded.size;
          })
          .slice(0, 2);
        await Promise.all(
          candidates.map(async (item) => {
            const target = threadsResult.metadata.get(item.id);
            if (!target) return;
            const replies = await readOr(
              () =>
                this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
                  (this.api as ReturnType<typeof createGitHubApi>).getReviewThreadReplies(
                    connection,
                    token,
                    beforePr.node_id,
                    target.id,
                    item.id,
                    revision,
                    3,
                    detailDeadline,
                  ),
                ),
              [],
            );
            if (replies.length) recoveredReplies.set(item.id, replies);
          }),
        );
      }
      if (recoveredReplies.size) {
        const latest = this.findConnection(connection.id);
        if (
          !latest ||
          latest.profileId !== connection.profileId ||
          latest.apiBaseUrl !== connection.apiBaseUrl ||
          latest.hostUrl !== connection.hostUrl ||
          this.credentialStore.getSecret(latest.tokenRef || "") !== token
        )
          recoveredReplies.clear();
      }
      if (revision && (threads || viewed)) {
        const latestPr = await getRemotePr();
        if (!matchesInitialPullRequest(latestPr) || !sameGitHubDiffRevision(before, gitHubDiffRevision(latestPr))) {
          return {
            files: [],
            revision: null,
            threadsResult: null,
            viewedStates: null,
            checkpointComplete: false,
            fileListPartial: false,
            recoveredReplies: new Map<number, GitHubThreadReply[]>(),
            activity: unavailableActivity,
            activityNodeId: undefined,
          };
        }
      }
      const fileNames = files.map((file: { filename?: string }) => file.filename);
      const checkpointComplete = Boolean(
        revision &&
        files.length <= 500 &&
        beforePr?.changed_files === files.length &&
        afterPr?.changed_files === files.length &&
        fileNames.every((name: string | undefined) => typeof name === "string" && name.length > 0) &&
        new Set(fileNames).size === files.length,
      );
      const activityNodeId = revision && initialNodeId === afterPr?.node_id ? initialNodeId || undefined : undefined;
      return {
        files: samePullRequest ? files : [],
        revision,
        threadsResult,
        viewedStates,
        checkpointComplete,
        fileListPartial:
          samePullRequest && typeof afterPr?.changed_files === "number" && afterPr.changed_files > files.length,
        recoveredReplies,
        activity: samePullRequest ? activity : unavailableActivity,
        activityNodeId,
      };
    };
    const profileId = connection.profileId || "default";
    const eligibleWorkspaces = workspaces.filter((candidate) => {
      if ((candidate.profileId || "default") !== profileId) return false;
      const review = candidate.review;
      return (
        !review?.prKey ||
        (review.provider === "github" &&
          sameGitHubPullRequestKey(review.prKey, prKey) &&
          review.connectionId === connection.id &&
          matchesPinnedGitHubRepositories(
            repository.id,
            (currentRec.sourceRepository as { id?: unknown } | null)?.id,
            review,
          ) &&
          matchesPinnedPullRequest(pullRequest.nodeId, pullRequest.restId, review.pullRequest))
      );
    });
    const workspace =
      findWorkspaceForPullRequest(eligibleWorkspaces, prKey) ||
      eligibleWorkspaces.find((candidate) => candidate.id === currentRec.existingWorkspaceId);
    const workspaceCwd = (workspace as SyncWorkspace | undefined)?.cwd;
    // Local git reads (read-only: merge-tree does not touch the worktree or index) depend only on the pinned
    // summary, so they overlap the remote reads below instead of following them. checkLocalMerge never rejects
    // and the other read is caught, so an early failure of the remote reads leaves nothing unhandled.
    const localReads = Promise.all([
      workspaceCwd
        ? this.listLocalChangedFiles(workspaceCwd, stripRefsPrefix(pullRequest.targetRefName as string)).catch(() => [])
        : [],
      workspaceCwd ? this.checkLocalMerge(workspaceCwd, stripRefsPrefix(pullRequest.targetRefName as string)) : null,
    ]);

    const [
      {
        files,
        revision,
        threadsResult,
        viewedStates,
        checkpointComplete,
        fileListPartial,
        recoveredReplies,
        activity,
        activityNodeId,
      },
      checkRuns,
      combinedStatus,
    ] = await Promise.all([
      readFiles(),
      headSha
        ? // Not memoised: this read starts concurrently with the action snapshot's, and a shared read would carry
          // the first caller's abort signal into the other layer.
          readOr(() => api.listCheckRuns(connection, token, owner, repo, headSha, detailDeadline), undefined)
        : [],
      headSha
        ? readOr(() => api.getCombinedStatus(connection, token, owner, repo, headSha, detailDeadline), undefined)
        : null,
    ]);
    detailDeadline.throwIfAborted();
    assertConnectionCurrent();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const changedFiles = (files as any[]).map((f: any) => ({
      ...normalizeGitHubPatchFile(f),
      path: f.filename || "",
      changeType: f.status || "modified",
      additions: f.additions || 0,
      deletions: f.deletions || 0,
      patch: f.patch || "",
      ...(viewedStates?.has(f.filename) && { viewerViewedState: viewedStates.get(f.filename) }),
    }));

    // Shared with github-pr-summary.ts's ensurePullRequestSummary path so a check's
    // aggregated state (failed/pending/succeeded) can't drift between the inbox
    // summary and this detail view.
    const checks = {
      ...buildCheckSummary(checkRuns ?? [], combinedStatus ?? null),
      ...(headSha && (checkRuns === undefined || combinedStatus === undefined) && { incomplete: true }),
    };

    const [localChanges, localMergeCheck] = await localReads;

    // Merge onto the latest summary, not the one read before the awaits above, so a
    // concurrent local change (mark-seen, attention) is not reverted by this write.
    // Its identity is validated by assertSnapshotCurrent below, with no await between.
    const latestRec = this.findActionSummary(prKey) ?? currentRec;
    const threads = Array.isArray(latestRec.threads)
      ? latestRec.threads.map((item: Record<string, unknown>) => {
          const metadata = threadsResult?.metadata.get(Number(item.id));
          if (!metadata) {
            return {
              ...item,
              status: "unknown",
              githubThreadId: null,
              githubRepliesPartial: false,
              githubReplyTotal: undefined,
              viewerCanResolve: null,
              viewerCanUnresolve: null,
            };
          }
          const replies = recoveredReplies.get(Number(item.id));
          const comments = Array.isArray(item.comments) ? item.comments : [];
          const knownIds = new Set(comments.map((comment: { id?: number }) => comment.id).filter(Number.isSafeInteger));
          const additionalReplies = replies?.filter((comment) => !knownIds.has(comment.id)) || [];
          const reportedCount = metadata.comments.totalCount;
          const displayedCount = knownIds.size + additionalReplies.length;
          return {
            ...item,
            githubRepliesPartial: typeof reportedCount === "number" && reportedCount > displayedCount,
            githubReplyTotal: reportedCount,
            ...(additionalReplies.length && {
              comments: [...comments, ...additionalReplies].sort(
                (a, b) => Date.parse(a.createdAt || "") - Date.parse(b.createdAt || ""),
              ),
            }),
            githubThreadId: metadata.id,
            viewerCanResolve: metadata.viewerCanResolve ?? null,
            viewerCanUnresolve: metadata.viewerCanUnresolve ?? null,
            status: metadata.isResolved ? "resolved" : "active",
            lineIsStale: metadata.isOutdated,
            lineStart:
              (metadata.isOutdated ? metadata.originalStartLine : metadata.startLine) ??
              (metadata.isOutdated ? metadata.originalLine : metadata.line),
            lineEnd: metadata.isOutdated ? metadata.originalLine : metadata.line,
            lineSide: metadata.diffSide === "LEFT" ? "old" : "new",
          };
        })
      : [];
    const githubThreadMetadataPartial =
      Boolean(threadsResult?.partial) || threads.some((item) => item.status === "unknown");
    const next: Record<string, unknown> = {
      ...latestRec,
      changedFiles,
      githubDiffRevision: revision,
      githubCheckpointComplete: checkpointComplete,
      githubFileListPartial: fileListPartial,
      githubActivity: activity,
      githubActivityNodeId: activityNodeId,
      threads,
      githubThreadMetadataPartial,
      githubThreadsPartial: latestRec.githubReviewCommentsPartial === true || githubThreadMetadataPartial,
      localChangedFiles: localChanges,
      localMergeCheck,
      checks,
      existingWorkspaceId: workspace?.id || (!workspaces.length ? latestRec.existingWorkspaceId : "") || "",
      reviewWorkspaceId: ownedReviewWorkspaceId(
        workspace as SyncWorkspace | undefined,
        "github",
        !workspaces.length ? (latestRec.reviewWorkspaceId as string | undefined) : undefined,
      ),
    };

    assertSnapshotCurrent();
    this.onAutomationChecks?.(next, new Date(this.now()).toISOString());

    this.setSnapshot({
      ...this.snapshot,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pullRequests: { ...this.snapshot.pullRequests, [prKey]: next as any },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const bridgeStore = this.reviewBridgeStore as any;
    if (bridgeStore?.syncPullRequest) {
      try {
        await bridgeStore.syncPullRequest(next);
      } catch (error) {
        this.log.warn("review bridge detail sync failed", { prKey, err: (error as Error).message || String(error) });
      }
    }
    assertSnapshotCurrent();
    return next;
  }

  async searchPullRequestsByTitle(
    connection: SyncConnection,
    token: string,
    {
      query,
      repository,
      state = "all",
      draft,
      author,
      label,
      head,
      base,
      page = 1,
    }: Omit<GitHubPullRequestSearchRequest, "connectionId">,
  ): Promise<GitHubPullRequestSearchResult> {
    const origin = gitHubWorkItemOrigin(connection.hostUrl || "https://github.com");
    const repos = (connection.repositoryFilters || []).map((value) => value.toLowerCase());
    const owners = (connection.ownerFilters || []).map((value) => value.toLowerCase());
    if (
      !origin ||
      !repos.every((repo) => githubWorkItemRepository.test(repo)) ||
      !owners.every((owner) => /^[a-z\d-]+$/i.test(owner))
    ) {
      throw new Error("The GitHub connection or its repository filters are invalid.");
    }
    const selected = repository?.toLowerCase();
    const inScope = (slug: string) =>
      (!selected || slug === selected) &&
      (!repos.length || repos.includes(slug)) &&
      (!owners.length || owners.includes(slug.split("/")[0]));
    if (selected && !inScope(selected)) {
      throw new Error("The repository is outside this GitHub connection's search scope.");
    }
    const scopedRepos = repos.filter(inScope);
    if (repos.length && !scopedRepos.length) return { items: [], partial: false };
    const scope = selected
      ? [`repo:${selected}`]
      : repos.length
        ? scopedRepos.map((repo) => `repo:${repo}`)
        : owners.map((owner) => `user:${owner}`);
    const words = query ? query.split(/ +/).map((word) => `"${word}"`) : [];
    const authorLogin = author?.toLowerCase();
    const labelName = label?.toLowerCase();
    const search = [
      ...words,
      "is:pr",
      ...(query ? ["in:title"] : []),
      ...(head ? [`head:${head}`] : []),
      ...(base ? [`base:${base}`] : []),
      ...(state !== "all" ? [`is:${state}`] : []),
      ...(draft === undefined ? [] : [`draft:${draft}`]),
      ...(authorLogin ? [`author:${authorLogin}`] : []),
      ...(labelName && label ? [`label:"${label}"`] : []),
      ...scope,
    ].join(" ");
    const observeAuthentication = this.observeAuthentication(connection, token);
    const connectionRevision = this.getConnectionScopeRevision(connection.id);
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const result = (await this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
      observeAuthentication(() => api.searchPullRequestPage(connection, token, search, page)),
    )) as { items?: unknown[]; total_count?: number; incomplete_results?: boolean } | null;
    if (this.getConnectionScopeRevision(connection.id) !== connectionRevision) {
      throw new Error("The GitHub connection changed while loading pull requests.");
    }
    if (!Array.isArray(result?.items)) throw new Error("GitHub did not return pull requests.");
    const pagination = gitHubPullRequestSearchPagination(page, result.items.length, result);
    let partial = pagination.partial;
    const items = new Map<string, GitHubPullRequestSearchResult["items"][number]>();
    for (const row of result.items.slice(0, gitHubPullRequestSearchPageSize)) {
      const item = row as {
        html_url?: unknown;
        title?: unknown;
        number?: unknown;
        state?: unknown;
        draft?: unknown;
        user?: { login?: unknown };
        labels?: Array<{ name?: unknown } | null>;
        pull_request?: { merged_at?: unknown; html_url?: unknown; url?: unknown };
      } | null;
      const link = typeof item?.html_url === "string" ? URL.parse(item.html_url) : null;
      const match = link?.pathname.match(/^\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)$/);
      const repo = match?.[1] || "";
      const number = Number(match?.[2]);
      const mergedAt = item?.pull_request?.merged_at;
      const matchesState =
        state === "all" ||
        (state === "merged"
          ? item?.state === "closed" && typeof mergedAt === "string" && Number.isFinite(Date.parse(mergedAt))
          : item?.state === state);
      if (
        !link ||
        gitHubWorkItemOrigin(link.href) !== origin ||
        !item?.pull_request ||
        !matchesGitHubPullRequestLinks(link, item.pull_request, connection, repo, number) ||
        !matchesState ||
        (draft !== undefined && typeof item.draft === "boolean" && item.draft !== draft) ||
        (authorLogin && (typeof item.user?.login !== "string" || item.user.login.toLowerCase() !== authorLogin)) ||
        (labelName &&
          (!Array.isArray(item.labels) ||
            !item.labels.some((entry) => typeof entry?.name === "string" && entry.name.toLowerCase() === labelName))) ||
        !Number.isSafeInteger(number) ||
        item.number !== number ||
        typeof item.title !== "string" ||
        !githubWorkItemRepository.test(repo) ||
        !inScope(repo.toLowerCase())
      ) {
        partial = true;
        continue;
      }
      const webUrl = new URL(`/${repo}/pull/${number}`, origin).href;
      const key = `${repo.toLowerCase()}#${number}`;
      if (items.has(key)) {
        partial = true;
        continue;
      }
      items.set(key, {
        repository: repo,
        number,
        webUrl,
        title: item.title.slice(0, 500),
        ...(typeof item.draft === "boolean" && { draft: item.draft }),
      });
    }
    return { ...pagination, items: [...items.values()], partial };
  }

  async listRecentlyClosedPullRequests(
    connection: SyncConnection,
    token: string,
    page = 1,
  ): Promise<GitHubClosedPullRequests> {
    const origin = gitHubWorkItemOrigin(connection.hostUrl || "https://github.com");
    const login = connection.currentUserLogin;
    if (!origin || !login || !/^[a-z\d][a-z\d_-]*$/i.test(login)) {
      throw new Error("Verify the GitHub connection before loading closed pull requests.");
    }
    const repos = (connection.repositoryFilters || []).map((value) => value.toLowerCase());
    const owners = (connection.ownerFilters || []).map((value) => value.toLowerCase());
    if (
      !repos.every((value) => githubWorkItemRepository.test(value)) ||
      !owners.every((value) => /^[a-z\d-]+$/i.test(value))
    ) {
      throw new Error("The GitHub repository filters are invalid.");
    }
    const scopedRepos = owners.length ? repos.filter((repo) => owners.includes(repo.split("/")[0])) : repos;
    if (repos.length && !scopedRepos.length) return { items: [], partial: false };
    const scope = repos.length ? scopedRepos.map((repo) => `repo:${repo}`) : owners.map((owner) => `user:${owner}`);
    const now = this.now();
    const cutoff = now - 30 * 86_400_000;
    const since = new Date(cutoff).toISOString().slice(0, 10);
    const searchStart = Date.parse(since);
    const query = [`is:pr is:closed involves:${login} closed:>=${since}`, ...scope].join(" ");
    const observeAuthentication = this.observeAuthentication(connection, token);
    const connectionRevision = this.getConnectionScopeRevision(connection.id);
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const result = (await this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
      observeAuthentication(() => api.searchPullRequestPage(connection, token, query, page)),
    )) as { items?: unknown[]; total_count?: number; incomplete_results?: boolean } | null;
    if (this.getConnectionScopeRevision(connection.id) !== connectionRevision) {
      throw new Error("The GitHub connection changed while loading pull requests.");
    }
    if (!Array.isArray(result?.items)) throw new Error("GitHub did not return closed pull requests.");
    const items = new Map<string, GitHubClosedPullRequests["items"][number]>();
    const pagination = gitHubPullRequestSearchPagination(page, result.items.length, result);
    let partial = pagination.partial;
    for (const entry of result.items.slice(0, gitHubPullRequestSearchPageSize)) {
      const item = entry as {
        html_url?: string;
        title?: string;
        number?: number;
        state?: string;
        closed_at?: string;
        pull_request?: { merged_at?: string; html_url?: unknown; url?: unknown };
      } | null;
      const url = typeof item?.html_url === "string" ? URL.parse(item.html_url) : null;
      const match = url?.pathname.match(/^\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)$/);
      const repository = match?.[1] || "";
      const slug = repository.toLowerCase();
      const closedAt = typeof item?.closed_at === "string" ? Date.parse(item.closed_at) : NaN;
      if (
        !item?.pull_request ||
        item.state !== "closed" ||
        typeof item.title !== "string" ||
        !Number.isSafeInteger(item.number) ||
        String(item.number) !== match?.[2] ||
        !githubWorkItemRepository.test(repository) ||
        !url ||
        gitHubWorkItemOrigin(url.href) !== origin ||
        !matchesGitHubPullRequestLinks(url, item.pull_request, connection, repository, Number(item.number)) ||
        typeof item.closed_at !== "string" ||
        !Number.isFinite(closedAt)
      ) {
        partial = true;
        continue;
      }
      if (
        closedAt < searchStart ||
        closedAt > now ||
        (repos.length && !repos.includes(slug)) ||
        (owners.length && !owners.includes(slug.split("/")[0]))
      ) {
        partial = true;
        continue;
      }
      if (closedAt < cutoff) continue;
      const number = Number(item.number);
      const key = `${slug}#${number}`;
      const previous = items.get(key);
      if (previous) {
        partial = true;
        if (Date.parse(previous.closedAt) >= closedAt) continue;
      }
      items.set(key, {
        repository,
        number,
        webUrl: url.href,
        title: item.title.slice(0, 500),
        closedAt: item.closed_at,
        merged:
          typeof item.pull_request.merged_at === "string" && Number.isFinite(Date.parse(item.pull_request.merged_at)),
      });
    }
    return {
      ...pagination,
      items: [...items.values()].sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt)),
      partial,
    };
  }

  private matchingFollowEntries(connection: SyncConnection, prKey: string) {
    return Object.entries(this.reviewStore.getState().trackedPullRequests || {}).flatMap(([key, tracked]) => {
      const followed = tracked.githubFollow as FollowedGitHubPullRequest | undefined;
      return tracked.connectionId === connection.id &&
        followed &&
        sameGitHubPullRequestKey(key, prKey) &&
        matchesFollowedGitHubScope(followed, connection)
        ? [{ key, followed }]
        : [];
    });
  }

  isPullRequestFollowed(
    connection: SyncConnection,
    prKey: string,
    nodeId?: string | null,
    restId?: number | null,
    repositoryIds?: { repositoryId?: string; sourceRepositoryId?: string },
  ): boolean {
    const matches = this.matchingFollowEntries(connection, prKey);
    if (matches.length !== 1) return false;
    const [{ followed }] = matches;
    return (
      matchesFollowedGitHubScope(followed, connection) &&
      (nodeId === undefined || !followed?.nodeId || followed.nodeId === nodeId) &&
      (restId === undefined || followed?.restId === undefined || followed.restId === restId) &&
      (!repositoryIds || !followed?.repositoryId || followed.repositoryId === repositoryIds.repositoryId) &&
      (!repositoryIds ||
        !followed?.sourceRepositoryId ||
        followed.sourceRepositoryId === repositoryIds.sourceRepositoryId)
    );
  }

  async unfollowPullRequestByReference(
    connection: SyncConnection,
    reference: string,
    expectedNodeId?: string,
    assertCurrent?: () => void,
    expectedRestId?: number,
  ): Promise<void> {
    assertCurrent?.();
    const { repo, number } = resolveGitHubPullRequestReference(connection, reference);
    const accountScope = { ...connection, repositoryFilters: [], ownerFilters: [] };
    const matches = Object.entries(this.reviewStore.getState().trackedPullRequests || {}).flatMap(([key, tracked]) => {
      const followed = tracked.githubFollow as FollowedGitHubPullRequest | undefined;
      if (
        tracked.connectionId !== connection.id ||
        followed?.number !== number ||
        followed.repository?.toLowerCase() !== repo.toLowerCase() ||
        !matchesFollowedGitHubScope(followed, accountScope)
      )
        return [];
      const [owner, name] = followed.repository.split("/");
      return key === createPullRequestKey(connection.id, owner, name, number) ? [{ key, followed }] : [];
    });
    if (matches.length > 1) {
      throw new Error("More than one followed GitHub pull request matches this address. Open the pull request again.");
    }
    const [match] = matches;
    if (!match) return;
    const { key, followed } = match;
    if (
      (expectedNodeId && followed.nodeId && followed.nodeId !== expectedNodeId) ||
      (expectedRestId !== undefined && followed.restId !== undefined && followed.restId !== expectedRestId)
    ) {
      throw new Error("The followed GitHub pull request changed. Open the pull request again.");
    }
    await this.reviewStore.upsertTrackedPullRequest(
      key,
      { githubFollow: null, githubFollowBaseline: null },
      (current) => {
        assertCurrent?.();
        if (current?.githubFollow !== followed) {
          throw new Error("The followed GitHub pull request changed. Open the pull request again.");
        }
      },
    );
  }

  async setPullRequestFollow(
    connection: SyncConnection,
    target: GitHubPullRequestLookup,
    follow: boolean,
    assertCurrent?: () => void,
    repositoryIds?: { repositoryId?: string; sourceRepositoryId?: string },
  ): Promise<void> {
    assertCurrent?.();
    const matches = this.matchingFollowEntries(connection, target.prKey);
    if (matches.length > 1) {
      throw new Error("More than one followed GitHub pull request matches this address. Open the pull request again.");
    }
    const [match] = matches;
    const key = match?.key ?? target.prKey;
    if (!follow) {
      const existing = this.reviewStore.getTrackedPullRequest(key)?.githubFollow;
      if (this.isPullRequestFollowed(connection, target.prKey)) {
        await this.reviewStore.upsertTrackedPullRequest(
          key,
          {
            githubFollow: null,
            githubFollowBaseline: null,
          },
          (current) => {
            assertCurrent?.();
            if (current?.githubFollow !== existing) {
              throw new Error("The followed GitHub pull request changed. Open the pull request again.");
            }
          },
        );
      }
      return;
    }
    if (target.state !== "open") throw new Error("Only open GitHub pull requests can be followed.");
    const nodeId = target.pullRequestNodeId;
    const restId = target.pullRequestRestId;
    const existing = this.reviewStore.getTrackedPullRequest(key)?.githubFollow as FollowedGitHubPullRequest | undefined;
    if (
      matchesFollowedGitHubScope(existing, connection) &&
      ((existing?.repositoryId && !repositoryIds?.repositoryId) ||
        (existing?.sourceRepositoryId && !repositoryIds?.sourceRepositoryId))
    ) {
      throw new Error("GitHub did not confirm the repository identity.");
    }
    if (this.isPullRequestFollowed(connection, target.prKey, nodeId ?? null, restId ?? null)) {
      if (
        (!nodeId || existing?.nodeId === nodeId) &&
        (restId === undefined || existing?.restId === restId) &&
        (!repositoryIds?.repositoryId || existing?.repositoryId === repositoryIds.repositoryId) &&
        (!repositoryIds?.sourceRepositoryId || existing?.sourceRepositoryId === repositoryIds.sourceRepositoryId)
      )
        return;
    } else if (
      ((existing?.nodeId && !nodeId) || (existing?.restId !== undefined && restId === undefined)) &&
      matchesFollowedGitHubScope(existing, connection)
    ) {
      throw new Error("GitHub did not confirm the pull request identity.");
    }
    const prefix = `${connection.id}:`;
    const suffix = `:${target.number}`;
    if (!target.prKey.startsWith(prefix) || !target.prKey.endsWith(suffix)) {
      throw new Error("GitHub did not return this pull request.");
    }
    const repository = key.slice(prefix.length, -suffix.length);
    const githubFollow: FollowedGitHubPullRequest = {
      origin: gitHubWorkItemOrigin(target.webUrl) || "",
      profileId: connection.profileId || "default",
      login: connection.currentUserLogin?.toLowerCase() || "",
      repository,
      number: target.number,
      ...(nodeId && { nodeId }),
      ...(restId !== undefined && { restId }),
      ...(repositoryIds?.repositoryId && { repositoryId: repositoryIds.repositoryId }),
      ...(repositoryIds?.sourceRepositoryId && { sourceRepositoryId: repositoryIds.sourceRepositoryId }),
      generation: randomUUID(),
    };
    if (
      !matchesFollowedGitHubScope(githubFollow, connection) ||
      repository.toLowerCase() !== target.repository.toLowerCase()
    ) {
      throw new Error("The pull request is outside the configured GitHub scope.");
    }
    await this.reviewStore.upsertTrackedPullRequest(
      key,
      { connectionId: connection.id, githubFollow, githubFollowBaseline: null },
      (current) => {
        assertCurrent?.();
        const currentMatches = this.matchingFollowEntries(connection, target.prKey);
        if (current?.githubFollow !== existing || currentMatches.some((entry) => entry.key !== key)) {
          throw new Error("The followed GitHub pull request changed. Open the pull request again.");
        }
      },
    );
  }

  previewPullRequestStackBase(connection: SyncConnection, token: string, owner: string, repo: string, branch: string) {
    const api = this.api as ReturnType<typeof createGitHubApi>;
    return this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
      api.previewPullRequestStackBase(connection, token, owner, repo, branch),
    );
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
    const api = this.api as ReturnType<typeof createGitHubApi>;
    return this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
      api.registerPullRequestInStack(connection, token, owner, repo, number, registration, assertCurrent),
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
    const { repo } = resolveGitHubPullRequestReference(connection, `${repository}#${number}`);
    const [owner, name] = repo.split("/");
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const signal = AbortSignal.timeout(8000);
    const pr = await this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
      this.observeAuthentication(
        connection,
        token,
      )(() => api.getPullRequest(connection, token, owner, name, number, signal)),
    );
    signal.throwIfAborted();
    const actualRepositoryId = gitHubBaseRepositoryId(pr);
    if (
      !matchesGitHubPullRequest(pr, repository, number) ||
      (repositoryId && actualRepositoryId !== repositoryId) ||
      !matchesPinnedPullRequest(pr.node_id, pr.id, { nodeId: expectedNodeId, restId: expectedRestId })
    ) {
      throw new Error("GitHub did not confirm the linked repository and pull request.");
    }
    if (pr.state !== "closed") throw new Error("The GitHub pull request is still open.");
    const head = pr.head as { sha?: unknown; ref?: unknown } | undefined;
    if (expectedSourceBranch && head?.ref !== expectedSourceBranch) {
      throw new Error("GitHub did not confirm the Quick Fix pull request's source branch.");
    }
    if (typeof head?.sha !== "string" || !/^[0-9a-f]{40}$/i.test(head.sha)) {
      throw new Error("GitHub did not confirm the closed pull request's source commit.");
    }
    return {
      headSha: head.sha,
      ...(typeof pr.id === "number" && Number.isSafeInteger(pr.id) && pr.id > 0 && { restId: pr.id }),
      repositoryId: actualRepositoryId,
      nodeId: typeof pr.node_id === "string" ? pr.node_id : "",
      closedAt: typeof pr.closed_at === "string" ? pr.closed_at : "",
      mergedAt: typeof pr.merged_at === "string" ? pr.merged_at : "",
    };
  }

  async inspectWorkspacePullRequest(connection: SyncConnection, token: string, reference: string) {
    const { host, repo, number } = resolveGitHubPullRequestReference(connection, reference);
    const [owner, name] = repo.split("/");
    const api = this.api as ReturnType<typeof createGitHubApi>;
    return this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, async () => {
      const signal = AbortSignal.timeout(8000);
      const observeAuthentication = this.observeAuthentication(connection, token);
      const scopeRevision = this.getConnectionScopeRevision(connection.id);
      const assertCurrent = () => {
        signal.throwIfAborted();
        if (this.getConnectionScopeRevision(connection.id) !== scopeRevision) {
          throw new Error("The GitHub connection changed while verifying the linked pull request.");
        }
      };
      const readPr = async () => {
        assertCurrent();
        const pr = await observeAuthentication(() =>
          api.getPullRequest(connection, token, owner, name, number, signal),
        );
        assertCurrent();
        return pr;
      };
      let pr = await readPr();
      if (!matchesGitHubPullRequest(pr, repo, number)) throw new Error("GitHub did not return this pull request.");
      const head = pr.head as { sha?: string; ref?: string; repo?: { full_name?: string; id?: number } } | undefined;
      const base = pr.base as { sha?: string; ref?: string } | undefined;
      const headSha = head?.sha;
      let checks;
      if (typeof headSha === "string" && /^[0-9a-f]{40}$/i.test(headSha)) {
        const nodeId = pr.node_id;
        const restId = pr.id;
        const repositoryId = gitHubBaseRepositoryId(pr);
        const inputs = await observeAuthentication(() =>
          api.getFollowedCheckInputs(connection, token, owner, name, headSha, signal),
        ).catch((error: unknown) => {
          if (error instanceof GitHubHttpError && error.status === 401) throw error;
          signal.throwIfAborted();
          return null;
        });
        const latest = await readPr();
        const latestHead = latest?.head as typeof head;
        const latestBase = latest?.base as typeof base;
        if (
          !matchesGitHubPullRequest(latest, repo, number) ||
          latest.node_id !== nodeId ||
          latest.id !== restId ||
          gitHubBaseRepositoryId(latest) !== repositoryId ||
          latestHead?.sha !== headSha ||
          latestHead?.ref !== head?.ref ||
          latestHead?.repo?.id !== head?.repo?.id ||
          latestHead?.repo?.full_name?.toLowerCase() !== head?.repo?.full_name?.toLowerCase() ||
          latestBase?.sha !== base?.sha ||
          latestBase?.ref !== base?.ref
        ) {
          throw new Error("The GitHub pull request changed while loading its checks.");
        }
        pr = latest;
        const summary = buildCheckSummary(inputs?.checkRuns, inputs?.combinedStatus);
        checks = {
          passed: summary.passedCount,
          failed: summary.failedCount,
          pending: summary.pendingCount,
          incomplete:
            !inputs || summary.items.length !== summary.passedCount + summary.failedCount + summary.pendingCount,
        };
      }
      const restId = pr.id;
      const repositoryId = gitHubBaseRepositoryId(pr);
      return {
        ...(typeof restId === "number" && Number.isSafeInteger(restId) && restId > 0 && { restId }),
        ...(repositoryId && { repositoryId }),
        repository: repo,
        number,
        ...(typeof pr.node_id === "string" &&
          pr.node_id.length > 0 &&
          pr.node_id.length <= 500 && { nodeId: pr.node_id }),
        webUrl: new URL(`/${repo}/pull/${number}`, host).href,
        sourceRepository: head?.repo?.full_name,
        sourceBranch: head?.ref,
        targetBranch: base?.ref,
        draft: pr.draft === true,
        state: gitHubPullRequestState(pr),
        checks,
      };
    });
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
    const { host, repo, number } = resolveGitHubPullRequestReference(connection, reference, selectedRepo);
    const [owner, name] = repo.split("/");
    const api = this.api as ReturnType<typeof createGitHubApi>;
    return this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, async () => {
      const observeAuthentication = this.observeAuthentication(connection, token);
      const deadline = AbortSignal.timeout(20_000);
      const requestSignal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
      const scopeRevision = this.getConnectionScopeRevision(connection.id);
      const assertCurrent = () => {
        requestSignal?.throwIfAborted();
        if (this.getConnectionScopeRevision(connection.id) !== scopeRevision) {
          throw new Error("The GitHub connection changed while looking up the pull request.");
        }
      };
      const readDeadline = () => AbortSignal.any([requestSignal, AbortSignal.timeout(8000)]);
      const readPr = async () => {
        assertCurrent();
        const signal = readDeadline();
        const pr = await observeAuthentication(() =>
          api.getPullRequest(connection, token, owner, name, number, signal),
        );
        signal.throwIfAborted();
        assertCurrent();
        return pr;
      };
      const readOr = async <T, F>(read: () => T, fallback: F, onFallback?: () => void): Promise<Awaited<T> | F> => {
        try {
          return await observeAuthentication(read);
        } catch (error) {
          requestSignal?.throwIfAborted();
          if (error instanceof GitHubHttpError && error.status === 401) throw error;
          onFallback?.();
          return fallback;
        }
      };
      // Only this first read is shared within an agent call; readMatchingPr re-reads the same pull request as a
      // guard against a change in between, so it always stays live.
      let pr = await agentMemoRead(["pr", connection.id, owner, name, number], readPr);
      const base = pr?.base as { sha?: string; ref?: string; repo?: { full_name?: string; id?: number } } | undefined;
      if (!matchesGitHubPullRequest(pr, repo, number)) throw new Error("GitHub did not return this pull request.");
      const restId = pr.id;
      const head = pr.head as typeof base;
      const headSha = head?.sha;
      const sourceBranch = head?.ref;
      const sourceRepositoryName = head?.repo?.full_name;
      const baseSha = base?.sha;
      const targetBranch = base?.ref;
      const revisionChanged =
        "The pull request revision changed. Look up the pull request again before viewing its diff.";
      const initialRepositoryId = gitHubBaseRepositoryId(pr);
      const initialNodeId = pr.node_id;
      const initialSourceRepositoryId = head?.repo?.id;
      if (
        !matchesPinnedPullRequest(initialNodeId, restId, {
          nodeId: options?.expectedDiffNodeId,
          restId: options?.expectedDiffRestId,
        })
      ) {
        throw new Error(
          options?.includeStack || options?.mergeRequestId
            ? "The pull request identity changed. Reload the preview before continuing."
            : "The pull request identity changed. Reload the preview before viewing its diff.",
        );
      }
      const readMatchingPr = async () => {
        const latest = await readPr();
        const latestHead = latest?.head as typeof head;
        const latestBase = latest?.base as typeof base;
        if (
          !matchesGitHubPullRequest(latest, repo, number) ||
          latest.id !== restId ||
          gitHubBaseRepositoryId(latest) !== initialRepositoryId ||
          latest.node_id !== initialNodeId ||
          latestHead?.sha !== headSha ||
          latestHead?.ref !== sourceBranch ||
          latestHead?.repo?.id !== initialSourceRepositoryId ||
          latestHead?.repo?.full_name?.toLowerCase() !== sourceRepositoryName?.toLowerCase() ||
          latestBase?.sha !== baseSha ||
          latestBase?.ref !== targetBranch
        )
          throw new Error(revisionChanged);
        return latest;
      };
      if (
        (options?.expectedHeadSha && options.expectedHeadSha !== headSha) ||
        (options?.expectedBaseSha && options.expectedBaseSha !== baseSha)
      )
        throw new Error(revisionChanged);
      const webUrl = new URL(`/${owner}/${name}/pull/${number}`, host).href;
      const key = createPullRequestKey(connection.id, owner, name, number);
      if (options?.identityOnly) {
        return {
          summary: {},
          result: {
            prKey: key,
            repository: repo,
            number,
            webUrl,
            title: String(pr.title || `PR #${number}`),
            body: "",
            draft: pr.draft === true,
            state: gitHubPullRequestState(pr),
            sourceBranch: String(sourceBranch || ""),
            targetBranch: String(targetBranch || ""),
            ...(headSha && { headSha }),
            ...(baseSha && { baseSha }),
            ...(typeof initialNodeId === "string" &&
              initialNodeId.length > 0 &&
              initialNodeId.length <= 500 && { pullRequestNodeId: initialNodeId }),
            ...(typeof restId === "number" &&
              Number.isSafeInteger(restId) &&
              restId > 0 && { pullRequestRestId: restId }),
            ...(gitHubBaseRepositoryId(pr) && { repositoryId: gitHubBaseRepositoryId(pr) }),
          },
        };
      }
      if (options?.activityPage !== undefined || options?.reviewThread) {
        const repositoryId = gitHubBaseRepositoryId(pr);
        const nodeId = pr.node_id;
        if (
          !headSha ||
          !baseSha ||
          !repositoryId ||
          typeof nodeId !== "string" ||
          !nodeId ||
          !options.expectedHeadSha ||
          !options.expectedBaseSha ||
          (options.activityPage !== undefined &&
            (!Number.isInteger(options.activityPage) || options.activityPage < 2 || options.activityPage > 10))
        ) {
          throw new Error("Invalid GitHub pull request discussion lookup.");
        }
        if (
          (options.expectedActivityNodeId && options.expectedActivityNodeId !== nodeId) ||
          (options.expectedActivityRestId !== undefined && options.expectedActivityRestId !== restId)
        ) {
          throw new Error("The pull request identity changed. Reload the discussion before continuing.");
        }
        const discussion = options.reviewThread
          ? {
              reviewThread: {
                threadId: options.reviewThread.threadId,
                rootId: options.reviewThread.rootId,
                ...(await api.getReviewThreadReplyPages(
                  connection,
                  token,
                  nodeId,
                  options.reviewThread.threadId,
                  options.reviewThread.rootId,
                  { headSha, baseSha },
                  options.reviewThread.continuation,
                  requestSignal,
                )),
              },
            }
          : {
              activity: await api.getPullRequestActivity(
                connection,
                token,
                owner,
                name,
                number,
                options.activityPage,
                requestSignal,
              ),
            };
        await readMatchingPr();
        return {
          summary: {},
          result: {
            prKey: key,
            repository: repo,
            number,
            webUrl,
            title: String(pr.title || `PR #${number}`),
            body: "",
            draft: pr.draft === true,
            state: gitHubPullRequestState(pr),
            sourceBranch: String((pr.head as { ref?: string }).ref || ""),
            targetBranch: String((pr.base as { ref?: string }).ref || ""),
            headSha,
            baseSha,
            ...(nodeId.length <= 500 && { pullRequestNodeId: nodeId }),
            ...(typeof restId === "number" &&
              Number.isSafeInteger(restId) &&
              restId > 0 && { pullRequestRestId: restId }),
            ...discussion,
          },
        };
      }
      if ((options?.includeFiles || options?.filePath) && !options.includeStack && !options.mergeRequestId) {
        if (!headSha || !baseSha) throw new Error(revisionChanged);
        const nodeId = typeof pr.node_id === "string" ? pr.node_id : undefined;
        const startPage = options.fileListPage || 1;
        let truncated = false;
        const files = await api.listPullRequestFiles(
          connection,
          token,
          owner,
          name,
          number,
          requestSignal,
          options.filePath
            ? undefined
            : {
                startPage,
                pages: 3,
                onExhausted: () => {
                  truncated = true;
                },
              },
          options.includeFiles ? undefined : options.filePath,
        );
        await readMatchingPr();
        const file =
          options.filePath && files.find((item: { filename?: string } | null) => item?.filename === options.filePath);
        const remainingFiles =
          typeof pr.changed_files !== "number" || pr.changed_files > (startPage - 1) * 100 + files.length;
        const filesNextPage = truncated && remainingFiles && startPage + 3 <= 100 ? startPage + 3 : undefined;
        return {
          summary: {},
          result: {
            prKey: key,
            repository: repo,
            number,
            webUrl,
            title: String(pr.title || `PR #${number}`),
            body: "",
            draft: pr.draft === true,
            state: gitHubPullRequestState(pr),
            sourceBranch: String((pr.head as { ref?: string }).ref || ""),
            targetBranch: String((pr.base as { ref?: string }).ref || ""),
            headSha,
            baseSha,
            ...(nodeId && nodeId.length <= 500 && { pullRequestNodeId: nodeId }),
            ...(typeof restId === "number" &&
              Number.isSafeInteger(restId) &&
              restId > 0 && { pullRequestRestId: restId }),
            ...(options.includeFiles && {
              files: files
                .slice(0, 300)
                .flatMap((item: { filename?: unknown; status?: unknown }) =>
                  typeof item?.filename === "string" && item.filename
                    ? [{ path: item.filename, status: String(item.status || "") }]
                    : [],
                ),
              filesTruncated: Boolean(filesNextPage) || (typeof pr.changed_files === "number" && remainingFiles),
              ...(filesNextPage && { filesNextPage }),
            }),
            ...(file && {
              patch: String(file.patch || ""),
              patchAdditions: typeof file.additions === "number" ? file.additions : undefined,
              patchDeletions: typeof file.deletions === "number" ? file.deletions : undefined,
            }),
          },
        };
      }
      let issueCommentsPartial = false;
      let fileListLimitReached = false;
      const markIssueCommentsPartial = () => {
        issueCommentsPartial = true;
      };
      let reviewCommentsPartial = false;
      const markReviewCommentsPartial = () => {
        reviewCommentsPartial = true;
      };
      const nodeId = typeof pr.node_id === "string" ? pr.node_id : "";
      const mergeRequestId = options?.mergeRequestId;
      const [discussion, files, stack, mergeResult, queueEntry] = await Promise.all([
        mergeRequestId
          ? undefined
          : Promise.all([
              readOr(
                () =>
                  agentMemoRead(["reviews", connection.id, owner, name, number], () =>
                    api.listReviews(connection, token, owner, name, number, requestSignal),
                  ),
                [],
              ),
              readOr(
                () =>
                  api.listReviewComments(
                    connection,
                    token,
                    owner,
                    name,
                    number,
                    markReviewCommentsPartial,
                    requestSignal,
                  ),
                [],
                markReviewCommentsPartial,
              ),
              readOr(
                () =>
                  api.listIssueComments(
                    connection,
                    token,
                    owner,
                    name,
                    number,
                    markIssueCommentsPartial,
                    requestSignal,
                  ),
                [],
                markIssueCommentsPartial,
              ),
              readOr(
                () => api.listRequestedReviewers(connection, token, owner, name, number, undefined, requestSignal),
                {},
              ),
            ]),
        options?.includeFiles || options?.filePath
          ? api.listPullRequestFiles(
              connection,
              token,
              owner,
              name,
              number,
              requestSignal,
              !options.filePath
                ? {
                    pages: 3,
                    onExhausted: () => {
                      fileListLimitReached = true;
                    },
                  }
                : undefined,
            )
          : undefined,
        options?.includeStack
          ? observeAuthentication(() =>
              api.getPullRequestStack(connection, token, owner, name, number, headSha, readDeadline(), {
                restId,
                nodeId,
                baseSha,
                repositoryId: base?.repo?.id,
                sourceBranch,
                targetBranch,
                sourceRepositoryId: initialSourceRepositoryId,
                draft: typeof pr?.draft === "boolean" ? pr.draft : undefined,
              }),
            )
          : undefined,
        mergeRequestId
          ? observeAuthentication(() =>
              api.getAsyncMergeRequestResult(connection, token, owner, name, number, mergeRequestId, requestSignal),
            )
          : undefined,
        (options?.includeStack || options?.mergeRequestId) &&
        pr.state === "open" &&
        headSha &&
        nodeId &&
        baseSha &&
        targetBranch
          ? readOr(
              () =>
                api.getFollowedMergeQueueEntry(
                  connection,
                  token,
                  { nodeId, headSha, baseSha, baseBranch: targetBranch },
                  readDeadline(),
                ),
              undefined,
            )
          : undefined,
      ]);
      assertCurrent();
      if (
        (files && headSha && baseSha) ||
        options?.includeStack ||
        options?.mergeRequestId ||
        options?.expectedDiffNodeId ||
        options?.expectedDiffRestId !== undefined
      ) {
        pr = await readMatchingPr();
      }
      const currentQueueEntry = pr.state === "open" ? queueEntry : undefined;
      const [reviews, reviewComments, issueComments, requestedReviewers] = discussion ?? [];
      const pullRequestState = gitHubPullRequestState(pr);
      const currentLayerState = pullRequestState === "open" && pr.draft ? "draft" : pullRequestState;
      let currentStack = stack;
      if (stack?.status === "member" && hasInconsistentGitHubMergeState(pr, pullRequestState)) {
        currentStack = { status: "unknown" };
      } else if (stack?.status === "member") {
        const scope = stack.mergeScope;
        const selectedLayer = scope?.layers.find((layer) => layer.number === number);
        const selectedLayerChanged =
          scope !== undefined &&
          (scope.target !== number ||
            !selectedLayer ||
            selectedLayer.headSha !== headSha ||
            selectedLayer.baseSha !== baseSha ||
            selectedLayer.sourceBranch !== sourceBranch ||
            selectedLayer.targetBranch !== targetBranch ||
            selectedLayer.sourceRepositoryId !== head?.repo?.id ||
            selectedLayer.targetRepositoryId !== base?.repo?.id ||
            selectedLayer.nodeId !== nodeId ||
            selectedLayer.draft !== (pr.draft === true));
        if (
          (selectedLayer?.nodeId && nodeId && selectedLayer.nodeId !== nodeId) ||
          (selectedLayer?.restId !== undefined && restId !== undefined && selectedLayer.restId !== restId)
        ) {
          currentStack = { status: "unknown" };
        } else if (
          selectedLayerChanged ||
          currentLayerState !== "open" ||
          stack.layers.some((layer) => layer.number === number && layer.state !== currentLayerState)
        ) {
          currentStack = {
            ...stack,
            mergeScope: undefined,
            layers: stack.layers.map((layer) =>
              layer.number === number ? { ...layer, state: currentLayerState } : layer,
            ),
          };
        }
      }
      const { summary } = buildPullRequestSummary({
        connection,
        pr: { ...pr, html_url: webUrl },
        reviews,
        reviewComments,
        issueComments,
        requestedReviewers,
        tracked: this.reviewStore.getTrackedPullRequest(key) || {},
        workspaces,
        activeProfileId: connection.profileId || "default",
        now: this.now,
      });
      if (issueCommentsPartial) summary.githubIssueCommentsPartial = true;
      if (reviewCommentsPartial) {
        summary.githubReviewCommentsPartial = true;
        summary.githubThreadsPartial = true;
      }
      const refs = summary.pullRequest as { sourceRefName: string; targetRefName: string };
      const sourceRepository = (summary.sourceRepository as { fullName?: string } | null)?.fullName;
      const file =
        options?.filePath && files?.find((item: { filename?: string }) => item.filename === options.filePath);
      return {
        summary,
        result: {
          prKey: String(summary.prKey),
          repository: repo,
          number,
          ...(typeof pr.node_id === "string" &&
            pr.node_id.length > 0 &&
            pr.node_id.length <= 500 && {
              pullRequestNodeId: pr.node_id,
            }),
          webUrl,
          title: String(pr.title || `PR #${number}`),
          body: String(pr.body || "").slice(0, 40_000),
          draft: pr.draft === true,
          state: pullRequestState,
          sourceBranch: refs.sourceRefName,
          ...(sourceRepository && githubWorkItemRepository.test(sourceRepository) && { sourceRepository }),
          headSha,
          baseSha,
          targetBranch: refs.targetRefName,
          ...(currentStack && { stack: currentStack }),
          ...(currentQueueEntry && { mergeQueue: "enqueued" as const }),
          ...(mergeResult && {
            mergeRequest: {
              request: mergeResult,
              pullRequestState,
              queue: currentQueueEntry ? "enqueued" : currentQueueEntry === null ? "not-enqueued" : "unknown",
            },
          }),
          ...(typeof restId === "number" &&
            Number.isSafeInteger(restId) &&
            restId > 0 && { pullRequestRestId: restId }),
          followed: this.isPullRequestFollowed(
            connection,
            String(summary.prKey),
            typeof pr.node_id === "string" ? pr.node_id : null,
            typeof restId === "number" ? restId : null,
            {
              repositoryId: gitHubBaseRepositoryId(pr) || undefined,
              sourceRepositoryId: exactGitHubRestId((pr.head as { repo?: { id?: unknown } } | undefined)?.repo?.id),
            },
          ),
          ...(options?.includeFiles &&
            files && {
              files: files
                .slice(0, 300)
                .map((item: { filename?: string; status?: string }) => ({
                  path: String(item.filename || ""),
                  status: String(item.status || ""),
                }))
                .filter((item) => item.path),
              filesTruncated:
                fileListLimitReached ||
                files.length > 300 ||
                (typeof pr.changed_files === "number" && pr.changed_files > files.length),
            }),
          ...(file && {
            patch: String(file.patch || ""),
            patchAdditions: typeof file.additions === "number" ? file.additions : undefined,
            patchDeletions: typeof file.deletions === "number" ? file.deletions : undefined,
          }),
        },
      };
    });
  }

  updateProjectAttachments(connectionId: string, projects: SavedGitHubProject[]): void {
    this.setSnapshot({
      ...this.snapshot,
      connections: this.snapshot.connections.map((item) => (item.id === connectionId ? { ...item, projects } : item)),
    });
  }

  attachProject(...args: Parameters<ReturnType<typeof createGitHubApi>["attachProject"]>) {
    return this.requestAuditContext.run({ connectionId: args[0].id || "", userInitiated: true }, () =>
      (this.api as ReturnType<typeof createGitHubApi>).attachProject(...args),
    );
  }

  getActionsCatalog(...args: Parameters<ReturnType<typeof createGitHubApi>["getActionsCatalog"]>) {
    return this.requestAuditContext.run({ connectionId: args[0].id || "", userInitiated: true }, () =>
      (this.api as ReturnType<typeof createGitHubApi>).getActionsCatalog(...args),
    );
  }

  async prepareActionsCommand(...args: Parameters<ReturnType<typeof createGitHubApi>["prepareActionsCommand"]>) {
    const auditContext = { connectionId: args[0].id || "", userInitiated: true, operationId: randomUUID() };
    const plan = await this.requestAuditContext.run(auditContext, () =>
      (this.api as ReturnType<typeof createGitHubApi>).prepareActionsCommand(...args),
    );
    return {
      ...plan,
      submit: (assertCurrent?: () => void, onAuthenticationFailure?: (error: GitHubHttpError) => Promise<void>) =>
        this.requestAuditContext.run(auditContext, () => plan.submit(assertCurrent, onAuthenticationFailure)),
    };
  }

  getActionsJobLog(...args: Parameters<ReturnType<typeof createGitHubApi>["getActionsJobLog"]>) {
    return this.requestAuditContext.run({ connectionId: args[0].id || "", userInitiated: true }, () =>
      (this.api as ReturnType<typeof createGitHubApi>).getActionsJobLog(...args),
    );
  }

  getProjectBoard(...args: Parameters<ReturnType<typeof createGitHubApi>["getProjectBoard"]>) {
    return this.requestAuditContext.run({ connectionId: args[0].id || "", userInitiated: true }, () =>
      (this.api as ReturnType<typeof createGitHubApi>).getProjectBoard(...args),
    );
  }

  verifyProjectDraftCard(...args: Parameters<ReturnType<typeof createGitHubApi>["verifyProjectDraftCard"]>) {
    return this.requestAuditContext.run({ connectionId: args[0].id || "", userInitiated: true }, () =>
      (this.api as ReturnType<typeof createGitHubApi>).verifyProjectDraftCard(...args),
    );
  }

  setProjectCardField(...args: Parameters<ReturnType<typeof createGitHubApi>["setProjectCardField"]>) {
    return this.requestAuditContext.run(
      { connectionId: args[0].id || "", userInitiated: true, operationId: randomUUID() },
      () => (this.api as ReturnType<typeof createGitHubApi>).setProjectCardField(...args),
    );
  }

  createIssue(...args: Parameters<ReturnType<typeof createGitHubApi>["createIssue"]>) {
    return this.requestAuditContext.run(
      { connectionId: args[0].id || "", userInitiated: true, operationId: randomUUID() },
      () => (this.api as ReturnType<typeof createGitHubApi>).createIssue(...args),
    );
  }

  updateIssue(...args: Parameters<ReturnType<typeof createGitHubApi>["updateIssue"]>) {
    return this.requestAuditContext.run(
      { connectionId: args[0].id || "", userInitiated: true, operationId: randomUUID() },
      () => (this.api as ReturnType<typeof createGitHubApi>).updateIssue(...args),
    );
  }

  setIssueStatus(...args: Parameters<ReturnType<typeof createGitHubApi>["setIssueStatus"]>) {
    return this.requestAuditContext.run(
      { connectionId: args[0].id || "", userInitiated: true, operationId: randomUUID() },
      () => (this.api as ReturnType<typeof createGitHubApi>).setIssueStatus(...args),
    );
  }

  fetchIssueAttachment(...args: Parameters<ReturnType<typeof createGitHubApi>["fetchIssueAttachment"]>) {
    return this.requestAuditContext.run({ connectionId: args[0].id || "", userInitiated: true }, () =>
      (this.api as ReturnType<typeof createGitHubApi>).fetchIssueAttachment(...args),
    );
  }

  private userRepositoryCache = new Map<string, { readAt: number; tokenHash: string; repositories: unknown[] }>();

  /**
   * The repositories the account can reach (`GET /user/repos`, up to 100 pages), cached for ten minutes per
   * connection and token. The owner list and the agent's repository list read the same endpoint, so they share
   * this one read; callers filter the result and must not mutate it.
   */
  private async readUserRepositories(
    connection: Parameters<ReturnType<typeof createGitHubApi>["listUserRepos"]>[0],
    token: string,
    fresh = false,
  ): Promise<unknown[]> {
    const key = connection.id || "";
    // A digest, so the cache keeps no second copy of the token; a new token reads the repositories again.
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const cached = this.userRepositoryCache.get(key);
    if (!fresh && cached && cached.tokenHash === tokenHash && Date.now() - cached.readAt < 10 * 60_000)
      return cached.repositories;
    const repositories = await this.requestAuditContext.run({ connectionId: key, userInitiated: true }, () =>
      (this.api as ReturnType<typeof createGitHubApi>).listUserRepos(connection, token),
    );
    this.userRepositoryCache.set(key, { readAt: Date.now(), tokenHash, repositories });
    return repositories;
  }

  /**
   * The owners of the repositories the account can reach, most recently pushed first, so an unscoped issue search
   * stays within them instead of all of GitHub.
   */
  async listAccountRepositoryOwners(
    connection: Parameters<ReturnType<typeof createGitHubApi>["listUserRepos"]>[0],
    token: string,
  ): Promise<Array<{ login: string; organization: boolean }>> {
    const repos = (await this.readUserRepositories(connection, token)) as Array<{
      owner?: { login?: string; type?: string };
    }>;
    const owners = new Map<string, { login: string; organization: boolean }>();
    for (const repo of repos) {
      const login = repo.owner?.login || "";
      if (login && !owners.has(login.toLowerCase())) {
        owners.set(login.toLowerCase(), { login, organization: repo.owner?.type === "Organization" });
      }
    }
    // A search URL with hundreds of qualifiers is refused; the most recently pushed owners matter most.
    return [...owners.values()].slice(0, 30);
  }

  /**
   * Label, milestone and user suggestions for the issue filters, merged over the given repositories. A repository
   * that cannot be read is skipped and reported as `partial`. Not cached here: the handler keeps the answer in the
   * persistent issue cache.
   */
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
    const connectionId = connection.id || "";
    const results = await Promise.all(
      repositories.map(async (repository) => {
        const [owner = "", name = ""] = repository.split("/");
        try {
          return await this.requestAuditContext.run({ connectionId, userInitiated: true }, () =>
            (this.api as ReturnType<typeof createGitHubApi>).listIssueFilterOptions(connection, token, owner, name),
          );
        } catch (error) {
          // The caller reports a rejected token; any other failure only thins the suggestions out.
          if (isGitHubAuthenticationFailure(error)) throw error;
          return undefined;
        }
      }),
    );
    const merged = {
      labels: new Map<string, string>(),
      milestones: new Map<string, string>(),
      users: new Map<string, string>(),
    };
    for (const options of results) {
      for (const kind of ["labels", "milestones", "users"] as const) {
        for (const value of options?.[kind] ?? []) {
          if (!merged[kind].has(value.toLowerCase())) merged[kind].set(value.toLowerCase(), value);
        }
      }
    }
    const sorted = (values: Map<string, string>) =>
      [...values.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
    // Deduplicated by name over the repositories read, in GitHub's own order.
    const statuses = mergeGitHubIssueStatuses(results.map((options) => options?.statuses ?? []));
    return {
      labels: sorted(merged.labels),
      milestones: sorted(merged.milestones),
      users: sorted(merged.users),
      ...(statuses.length && { statuses }),
      ...((results.includes(undefined) || results.some((options) => options?.statusesFailed)) && {
        partial: true as const,
      }),
    };
  }

  searchIssues(...args: Parameters<ReturnType<typeof createGitHubApi>["searchIssues"]>) {
    return this.requestAuditContext.run({ connectionId: args[0].id || "", userInitiated: true }, () =>
      (this.api as ReturnType<typeof createGitHubApi>).searchIssues(...args),
    );
  }

  setIssuePollConnections(connections: Array<{ id: string; profileId?: string }>): void {
    this.issuePollConnections = connections;
  }

  /**
   * Read-only issue activity of one repository for automation triggers. This is background polling, not a
   * user action, and only metadata leaves the API layer. The caller supplies the connection and token because
   * the manager's own snapshot only holds connections of profiles that are open in a window, while automations
   * keep running for the others.
   */
  issueActivityFeed(
    connection: { id: string; profileId?: string; apiBaseUrl?: string; hostUrl?: string },
    token: string,
    owner: string,
    repo: string,
  ): GitHubIssueFeed {
    const api = this.api as ReturnType<typeof createGitHubApi>;
    return createGitHubIssueFeed(api, connection, token, owner, repo, (operation) =>
      this.requestAuditContext.run({ connectionId: connection.id, userInitiated: false }, operation),
    );
  }

  async getReviewHistory(
    request: GitHubReviewHistoryRequest,
    signal?: AbortSignal,
    viewerProfileId?: string | null,
  ): Promise<GitHubReviewHistoryResult> {
    const summary = this.findActionSummary(request.prKey);
    const pr = summary?.pullRequest as
      { headSha?: string; targetCommitId?: string; number?: number; nodeId?: string; restId?: number } | undefined;
    const repo = summary?.repository as { owner?: string; name?: string; id?: string } | undefined;
    if (
      !summary?.connectionId ||
      !repo?.owner ||
      !repo.name ||
      !pr?.number ||
      pr.headSha !== request.headSha ||
      pr.targetCommitId !== request.baseSha ||
      (repo.id && repo.id !== request.repositoryId)
    )
      return { state: "unavailable" };

    const { owner, name } = repo;
    const { number } = pr;
    const { connection, token } = this.resolveViewerConnection(String(summary.connectionId), viewerProfileId);
    const currentConnection = this.currentConnectionFor(connection, token);
    const observeAuthentication = this.observeAuthentication(connection, token);
    const timeout = AbortSignal.timeout(15_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    return this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, async () => {
      const api = this.api as ReturnType<typeof createGitHubApi>;
      let expectedNodeId = pr.nodeId;
      let expectedRestId: unknown = pr.restId;
      let verifiedRefs:
        { source?: string; target?: string; sourceRepository?: string; sourceRepositoryId?: number } | undefined;
      const confirmRevision = async () => {
        requestSignal.throwIfAborted();
        if (!currentConnection()) return false;
        const response = await observeAuthentication(() =>
          api.getPullRequest(connection, token, owner, name, number, requestSignal),
        );
        requestSignal.throwIfAborted();
        if (!currentConnection()) return false;
        const revision = gitHubDiffRevision(response);
        if (
          !matchesGitHubPullRequest(response, `${owner}/${name}`, number) ||
          !matchesGitHubSourceRepository(response, summary.sourceRepository)
        )
          return false;
        const nodeId = typeof response.node_id === "string" ? response.node_id : undefined;
        if (expectedNodeId && nodeId !== expectedNodeId) return false;
        if (expectedRestId !== undefined && response.id !== expectedRestId) return false;
        expectedRestId = response.id;
        expectedNodeId = nodeId;
        const head = response.head as { ref?: string; repo?: { full_name?: string; id?: number } } | undefined;
        const refs = {
          source: head?.ref,
          target: (response.base as { ref?: string } | undefined)?.ref,
          sourceRepository: head?.repo?.full_name?.toLowerCase(),
          sourceRepositoryId: head?.repo?.id,
        };
        if (
          verifiedRefs &&
          (refs.source !== verifiedRefs.source ||
            refs.target !== verifiedRefs.target ||
            refs.sourceRepository !== verifiedRefs.sourceRepository ||
            refs.sourceRepositoryId !== verifiedRefs.sourceRepositoryId)
        )
          return false;
        verifiedRefs = refs;
        return (
          gitHubBaseRepositoryId(response) === request.repositoryId &&
          revision?.headSha === request.headSha &&
          revision.baseSha === request.baseSha
        );
      };
      try {
        if (!(await confirmRevision())) return { state: "unavailable" };
        const account = await this._getAuthenticatedUserIdentity(connection, token);
        requestSignal.throwIfAborted();
        if (account?.id !== request.accountId || !currentConnection()) return { state: "unavailable" };
        const history = await observeAuthentication(() =>
          api.getReviewHistory(connection, token, owner, name, request, requestSignal),
        );
        if (!(await confirmRevision())) return { state: "unavailable" };
        requestSignal.throwIfAborted();
        return currentConnection() ? history : { state: "unavailable" };
      } catch {
        return { state: "unavailable" };
      }
    });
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
    const summary = this.findActionSummary(prKey);
    const pr = summary?.pullRequest as
      { headSha?: string; targetCommitId?: string; number?: number; nodeId?: string; restId?: number } | undefined;
    const repo = summary?.repository as { owner?: string; name?: string; id?: string } | undefined;
    if (!summary?.connectionId || !repo?.owner || !repo?.name || !pr?.number || pr.headSha !== expectedHeadSha) {
      throw new Error("Refresh the GitHub pull request before opening its check details.");
    }
    const { owner, name } = repo;
    const { number } = pr;
    const { connection, token } = this.resolveViewerConnection(String(summary.connectionId), viewerProfileId);
    const currentConnection = this.currentConnectionFor(connection, token);
    const observeAuthentication = this.observeAuthentication(connection, token);
    return this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, async () => {
      const api = this.api as ReturnType<typeof createGitHubApi>;
      const timeout = AbortSignal.timeout(20_000);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const getRevision = async () => {
        requestSignal.throwIfAborted();
        const response = await observeAuthentication(() =>
          api.getPullRequest(connection, token, owner, name, number, requestSignal),
        );
        requestSignal.throwIfAborted();
        if (
          !currentConnection() ||
          !matchesGitHubPullRequest(response, `${owner}/${name}`, number) ||
          !matchesGitHubSourceRepository(response, summary.sourceRepository) ||
          (repo.id && gitHubBaseRepositoryId(response) !== repo.id) ||
          (pr.nodeId && response.node_id !== pr.nodeId) ||
          (pr.restId !== undefined && response.id !== pr.restId)
        )
          throw new Error("The pull request or GitHub connection changed while loading check details.");
        const head = response.head as { ref?: string; repo?: { id?: number; full_name?: string } } | undefined;
        return {
          revision: gitHubDiffRevision(response),
          sourceBranch: head?.ref,
          sourceRepositoryId: head?.repo?.id,
          sourceRepositoryName:
            typeof head?.repo?.full_name === "string" ? head.repo.full_name.toLowerCase() : undefined,
          targetBranch: (response.base as { ref?: string } | undefined)?.ref,
          nodeId: response.node_id,
          restId: response.id,
          repositoryId: gitHubBaseRepositoryId(response),
        };
      };
      const initial = await getRevision();
      if (initial.revision?.headSha !== expectedHeadSha)
        throw new Error("The pull request head changed. Refresh Checks.");
      if (pr.targetCommitId && initial.revision.baseSha !== pr.targetCommitId)
        throw new Error("The pull request base changed. Refresh Checks.");
      const detail = await observeAuthentication(() =>
        api.getCheckDetail(
          connection,
          token,
          {
            owner,
            repo: name,
            pullNumber: number,
            headSha: expectedHeadSha,
            checkRunId,
            includeLog,
            comparePrevious,
            ...(annotationPage && { annotationPage }),
          },
          requestSignal,
        ),
      );
      const latest = await getRevision();
      if (
        latest.revision?.headSha !== expectedHeadSha ||
        latest.revision?.baseSha !== initial.revision.baseSha ||
        latest.sourceBranch !== initial.sourceBranch ||
        latest.sourceRepositoryId !== initial.sourceRepositoryId ||
        latest.sourceRepositoryName !== initial.sourceRepositoryName ||
        latest.targetBranch !== initial.targetBranch ||
        latest.nodeId !== initial.nodeId ||
        latest.restId !== initial.restId ||
        latest.repositoryId !== initial.repositoryId ||
        !currentConnection()
      ) {
        throw new Error("The pull request or GitHub connection changed while loading check details.");
      }
      return detail;
    });
  }

  private readonly rerunningCheckSuites = new Set<string>();

  async rerunCheck(
    prKey: string,
    checkItem: CheckItem,
    viewerProfileId?: string | null,
  ): Promise<Record<string, unknown>> {
    assertPrKeyBelongsToProvider("github", prKey);
    const current = this.findActionSummary(prKey);
    const pr = current?.pullRequest as
      | {
          headSha?: string;
          targetCommitId?: string;
          number?: number;
          nodeId?: string;
          restId?: number;
          sourceRefName?: string;
          targetRefName?: string;
        }
      | undefined;
    const repo = current?.repository as { owner?: string; name?: string; id?: string | number } | undefined;
    const checkId = exactGitHubRestId(String(checkItem.id || "").match(/^check:(\d+)$/)?.[1]);
    const requestedSuiteId = exactGitHubRestId(checkItem.checkSuiteId);
    if (
      !current?.connectionId ||
      !repo?.owner ||
      !repo?.name ||
      !pr?.headSha ||
      !pr.number ||
      !checkId ||
      checkItem.kind !== "check" ||
      !requestedSuiteId
    ) {
      throw new Error("Refresh the GitHub pull request before requesting a check rerun.");
    }
    const { owner, name } = repo;
    const { number, headSha } = pr;
    if (
      (checkItem.expectedPullRequestNodeId !== undefined && checkItem.expectedPullRequestNodeId !== pr.nodeId) ||
      (checkItem.expectedPullRequestRestId !== undefined && checkItem.expectedPullRequestRestId !== pr.restId)
    ) {
      throw new Error("The confirmed pull request identity changed. Refresh Checks before requesting a rerun.");
    }
    if (checkItem.expectedHeadSha !== undefined && checkItem.expectedHeadSha !== headSha) {
      throw new Error("The confirmed revision changed. Refresh Checks before requesting a rerun.");
    }
    if (checkItem.expectedBaseSha !== undefined && checkItem.expectedBaseSha !== pr.targetCommitId) {
      throw new Error("The confirmed base revision changed. Refresh Checks before requesting a rerun.");
    }
    if (
      (checkItem.expectedConnectionId !== undefined && checkItem.expectedConnectionId !== current.connectionId) ||
      (checkItem.expectedConnectionRevision !== undefined &&
        checkItem.expectedConnectionRevision !== this.getConnectionScopeRevision(String(current.connectionId)))
    ) {
      throw new Error("The GitHub connection changed. Refresh Checks before requesting a rerun.");
    }
    const { connection, token } = this.resolveViewerConnection(String(current.connectionId), viewerProfileId);
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const suppliedId = checkItem.requestId ?? randomUUID();
    const parsedRequestId = z.uuid().safeParse(suppliedId);
    if (!parsedRequestId.success) {
      throw new Error("Invalid GitHub check rerun request ID.");
    }
    const requestId = parsedRequestId.data.toLowerCase();
    const target = createHash("sha256")
      .update(
        JSON.stringify([
          connection.id,
          githubConnectionScopeFingerprint(connection),
          prKey,
          headSha,
          checkId,
          requestedSuiteId,
          ...(checkItem.expectedBaseSha === undefined ? [] : [checkItem.expectedBaseSha]),
        ]),
      )
      .digest("hex");
    const unconfirmed = gitHubCheckRerunUnconfirmed;
    const currentConnection = this.currentConnectionFor(connection, token);
    const origin = new URL(String(connection.apiBaseUrl || "https://api.github.com")).origin;
    const key = JSON.stringify([origin, owner.toLowerCase(), name.toLowerCase(), requestedSuiteId]);
    const suite = createHash("sha256").update(key).digest("hex");
    const prLockKeys = gitHubPullRequestLockKeys([origin, requestedSuiteId], `${owner}/${name}`, number, pr);
    const suiteIdentities = [pr.nodeId && ["node", pr.nodeId], pr.restId !== undefined && ["rest", pr.restId]].flatMap(
      (identity) =>
        identity
          ? [
              createHash("sha256")
                .update(JSON.stringify([origin, requestedSuiteId, identity]))
                .digest("hex"),
            ]
          : [],
    );
    const receiptIdentity = { target, suite, ...(suiteIdentities.length && { suiteIdentities }) };
    const lockKeys = [key, requestId, ...prLockKeys];
    if (lockKeys.some((lockKey) => this.rerunningCheckSuites.has(lockKey))) {
      throw new Error("A rerun request for this GitHub check suite is already in progress.");
    }
    for (const lockKey of lockKeys) this.rerunningCheckSuites.add(lockKey);
    try {
      return await this.withAuthenticatedWrite(connection, token, async (assertCurrent) => {
        const matchesSuiteIdentity = (entry: GitHubCheckRerunReceipt) =>
          suiteIdentities.some(
            (identity) => entry.suiteIdentity === identity || entry.suiteIdentities?.includes(identity),
          );
        const receipt = this.reviewStore.getGitHubCheckRerun(requestId);
        if (receipt) {
          if (
            receipt.target !== target ||
            ((receipt.suiteIdentity || receipt.suiteIdentities?.length) && !matchesSuiteIdentity(receipt)) ||
            (receipt.suiteIdentities?.length === 2 &&
              suiteIdentities.length === 2 &&
              !suiteIdentities.every((identity) => receipt.suiteIdentities?.includes(identity)))
          ) {
            throw new Error("The GitHub check rerun request ID has a different target.");
          }
          if (receipt.status === "accepted") return current;
          if (receipt.status === "rejected") throw new Error("GitHub already rejected this check rerun request.");
          throw new Error(unconfirmed);
        }
        const previous = Object.values(this.reviewStore.getState().githubCheckReruns ?? {}).findLast(
          (entry) =>
            entry &&
            entry.status !== "rejected" &&
            (entry.suite === suite || entry.target === target || matchesSuiteIdentity(entry)),
        );
        if (previous?.status === "pending" && checkItem.verifiedPriorRerun !== true) {
          throw new Error(unconfirmed);
        }
        const preflight = AbortSignal.timeout(15_000);
        const readRevision = async () => {
          const result = await api.getPullRequest(connection, token, owner, name, number, preflight);
          preflight.throwIfAborted();
          if (
            !matchesGitHubPullRequest(result, `${owner}/${name}`, number) ||
            (pr.nodeId && result.node_id !== pr.nodeId) ||
            (pr.restId !== undefined && result.id !== pr.restId)
          ) {
            throw new Error("GitHub did not return this pull request.");
          }
          const head = result.head as { ref?: string; repo?: { id?: number; full_name?: string } } | undefined;
          const sourceRepositoryName = head?.repo?.full_name;
          return {
            revision: gitHubDiffRevision(result),
            sourceBranch: head?.ref,
            matchesSourceRepository: matchesGitHubSourceRepository(result, current.sourceRepository),
            sourceRepositoryId: head?.repo?.id,
            sourceRepositoryName:
              typeof sourceRepositoryName === "string" ? sourceRepositoryName.toLowerCase() : undefined,
            targetBranch: (result.base as { ref?: string } | undefined)?.ref,
            repositoryId: gitHubBaseRepositoryId(result),
            nodeId: result.node_id,
            restId: result.id,
          };
        };
        const confirmed = await readRevision();
        if (repo.id && confirmed.repositoryId !== String(repo.id)) {
          throw new Error("The confirmed GitHub repository changed. Refresh Checks before requesting a rerun.");
        }
        if (confirmed.revision?.headSha !== headSha) throw new Error("The pull request head changed. Refresh Checks.");
        if (pr.targetCommitId && confirmed.revision.baseSha !== pr.targetCommitId)
          throw new Error("The pull request base changed. Refresh Checks.");
        if (
          (pr.sourceRefName && confirmed.sourceBranch !== stripRefsPrefix(pr.sourceRefName)) ||
          !confirmed.matchesSourceRepository
        ) {
          throw new Error("The pull request source changed. Refresh Checks.");
        }
        if (pr.targetRefName && confirmed.targetBranch !== stripRefsPrefix(pr.targetRefName)) {
          throw new Error("The pull request base changed. Refresh Checks.");
        }
        const verifySuite = async () => {
          const runs = await api.listCheckRuns(connection, token, owner, name, headSha, preflight);
          preflight.throwIfAborted();
          const selected = runs.filter((run: { id?: unknown } | null) => exactGitHubRestId(run?.id) === checkId);
          const [run] = selected;
          if (
            selected.length !== 1 ||
            run.head_sha !== headSha ||
            exactGitHubRestId(run.check_suite?.id) !== requestedSuiteId ||
            (run.check_suite?.head_sha != null && run.check_suite.head_sha !== headSha)
          ) {
            throw new Error("This check suite could not be verified for the current pull request revision.");
          }
        };
        await verifySuite();
        const recordRejected = () =>
          this.reviewStore.recordGitHubCheckRerun(requestId, { ...receiptIdentity, status: "rejected" }).catch(() => {
            this.log.warn("Could not save rejected GitHub check rerun receipt", { requestId });
          });
        assertCurrent();
        await this.reviewStore.recordGitHubCheckRerun(requestId, { ...receiptIdentity, status: "pending" });
        try {
          assertCurrent();
          await verifySuite();
          const latest = await readRevision();
          const latestSummary = this.findActionSummary(prKey);
          const latestPull = latestSummary?.pullRequest as typeof pr;
          const latestSource = latestSummary?.sourceRepository as { id?: string; fullName?: string } | null | undefined;
          const latestRepo = latestSummary?.repository as typeof repo;
          if (
            latestSummary?.connectionId !== current.connectionId ||
            latestPull?.number !== number ||
            latestRepo?.owner !== owner ||
            latestRepo?.name !== name ||
            (latestRepo.id && String(latestRepo.id) !== latest.repositoryId) ||
            !matchesPinnedPullRequest(latest.nodeId, latest.restId, latestPull)
          ) {
            throw new Error("The GitHub pull request identity changed. Refresh Checks.");
          }
          if (
            latest.nodeId !== confirmed.nodeId ||
            latest.restId !== confirmed.restId ||
            latest.repositoryId !== confirmed.repositoryId
          ) {
            throw new Error("The GitHub pull request identity changed. Refresh Checks.");
          }
          if (latest.revision?.headSha !== headSha || latestPull.headSha !== headSha) {
            throw new Error("The pull request head changed. Refresh Checks.");
          }
          if (
            latest.sourceBranch !== confirmed.sourceBranch ||
            latest.sourceRepositoryId !== confirmed.sourceRepositoryId ||
            latest.sourceRepositoryName !== confirmed.sourceRepositoryName ||
            (latestPull.sourceRefName && stripRefsPrefix(latestPull.sourceRefName) !== latest.sourceBranch) ||
            (latestSource?.id && latestSource.id !== String(latest.sourceRepositoryId)) ||
            (latestSource?.fullName && latestSource.fullName.toLowerCase() !== latest.sourceRepositoryName)
          ) {
            throw new Error("The pull request source changed. Refresh Checks.");
          }
          if (
            latest.revision.baseSha !== confirmed.revision.baseSha ||
            latest.targetBranch !== confirmed.targetBranch ||
            (latestPull.targetCommitId && latestPull.targetCommitId !== latest.revision.baseSha) ||
            (latestPull.targetRefName && stripRefsPrefix(latestPull.targetRefName) !== latest.targetBranch)
          ) {
            throw new Error("The pull request base changed. Refresh Checks.");
          }
          preflight.throwIfAborted();
          assertCurrent();
        } catch (error) {
          await recordRejected();
          throw error;
        }
        try {
          await api.rerunCheckSuite(connection, token, owner, name, requestedSuiteId, preflight);
          await this.reviewStore.recordGitHubCheckRerun(requestId, { ...receiptIdentity, status: "accepted" });
        } catch (error) {
          if (error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408) {
            await recordRejected();
            throw error;
          }
          throw new Error(unconfirmed, { cause: error });
        }
        // The rerun is accepted; the refresh is background work so a relay caller is not
        // held past its 30 s limit. Its snapshot update reaches clients through the
        // "updated" broadcast.
        if (currentConnection()) {
          this.ensurePullRequestDetail(prKey, { force: true }).catch((error: unknown) => {
            this.log.warn("GitHub accepted the check rerun but the follow-up refresh failed", {
              prKey,
              err: error instanceof Error ? error.message : String(error),
            });
          });
          return current;
        }
        return { prKey };
      });
    } finally {
      for (const lockKey of lockKeys) this.rerunningCheckSuites.delete(lockKey);
    }
  }

  // ---------------------------------------------------------------------------
  // Managed checkout (cache repo + worktree)
  // ---------------------------------------------------------------------------

  async ensureCacheRepo({
    connection,
    token,
    owner,
    repo,
    remoteUrl,
    reviewRoot,
  }: EnsureCacheRepoOptions): Promise<string> {
    return this.ensureCacheRepoAt({
      connectionId: connection.id,
      repoIdentifier: `${owner}/${repo}`,
      repoLabel: `${owner}/${repo}`,
      remoteUrl,
      reviewRoot: normalizeReviewRoot(reviewRoot),
      token,
    });
  }

  async prepareManagedReviewCheckout({
    summary,
    connection,
    token,
    reviewRoot,
    isolatedId,
  }: PrepareManagedReviewCheckoutOptions): Promise<{
    mode: string;
    rootPath: string;
    cacheRepoPath: string;
    sourceBranch: string;
    targetBranch: string;
  }> {
    try {
      const repository = summary.repository as Record<string, unknown>;
      const pullRequest = summary.pullRequest as Record<string, unknown>;
      const owner = repository.owner as string;
      const repo = repository.name as string;
      const remoteUrl = (repository.remoteUrl as string) || buildRepositoryRemoteUrl(connection.hostUrl, owner, repo);
      if (!remoteUrl) throw new Error("Pull request repository clone URL is missing.");

      const sourceBranch = stripRefsPrefix(pullRequest.sourceRefName as string);
      if (!sourceBranch) throw new Error("Pull request source branch is missing.");
      const targetBranch = stripRefsPrefix(pullRequest.targetRefName as string);
      if (!targetBranch) throw new Error("Pull request target branch is missing.");

      // A fork PR's branch lives in another repository; the base repository's
      // same-named branch (often `main`) is unrelated code. GitHub mirrors the
      // PR head as refs/pull/<n>/head in the base repository, so fetch that into
      // a private ref — not refs/remotes/origin/*, which would collide with the
      // target branch and give the local branch an upstream in the base repo —
      // and refuse unless it is exactly the PR head the summary showed. Unless
      // GitHub positively reported the same repository, treat it as a fork: a
      // deleted fork has no head repository at all.
      const crossRepository =
        (summary.sourceRepository as { sameAsTarget?: unknown } | null | undefined)?.sameAsTarget !== true;
      const pullNumber = Number(pullRequest.number);
      const headSha = String(pullRequest.headSha || pullRequest.sourceCommitId || "");
      if (crossRepository && (!Number.isSafeInteger(pullNumber) || pullNumber <= 0)) {
        throw new Error("Pull request number is missing.");
      }
      if (crossRepository && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(headSha)) {
        throw new Error("The fork pull request's head commit is unknown. Refresh the pull request and try again.");
      }
      const forkHeadRef = `refs/strideterm/pull/${pullNumber}/head`;

      const cacheRepoPath = await this.ensureCacheRepo({ connection, token, owner, repo, remoteUrl, reviewRoot });
      const worktreePath = path.join(
        normalizeReviewRoot(reviewRoot),
        "reviews",
        shortPathKey(connection.id, "connection"),
        `pr-${pullRequest.number}${isolatedId ? `-review-${isolatedId}` : ""}`,
      );
      const localBranch = `pr-${pullRequest.number}-${sanitizePathSegment(sourceBranch)}${isolatedId ? `-review-${isolatedId}` : ""}`;

      await this.ensureManagedWorktree({
        cacheRepoPath,
        worktreePath,
        localBranch,
        sourceBranch,
        ...(crossRepository && { sourceRef: forkHeadRef, expectedSourceSha: headSha }),
        // GitHub's PR source/target refs are always refs/heads/* — reconstruct
        // rather than relying on a raw ref-name field like Azure does.
        fetchRefspecs: [
          crossRepository
            ? `+refs/pull/${pullNumber}/head:${forkHeadRef}`
            : `+refs/heads/${sourceBranch}:refs/remotes/origin/${sourceBranch}`,
          `+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`,
        ],
        remoteUrl,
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
      provider: "github",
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
    const previous = extra.previousReview;
    if (
      previous?.provider === "github" &&
      typeof previous.prKey === "string" &&
      typeof review.prKey === "string" &&
      sameGitHubPullRequestKey(previous.prKey, review.prKey) &&
      (previous.connectionId !== review.connectionId ||
        !matchesPinnedPullRequest(review.pullRequest.nodeId, review.pullRequest.restId, previous.pullRequest))
    ) {
      throw new Error("The existing workspace belongs to a different GitHub pull request identity.");
    }
    const sourceBaselineSha = carryOverSourceBaseline(extra.previousReview, review as unknown as Partial<ReviewInfo>);
    return sourceBaselineSha ? { ...review, sourceBaselineSha } : review;
  }

  // ---------------------------------------------------------------------------
  // Open review workspace
  // ---------------------------------------------------------------------------

  async openReviewWorkspace({
    state,
    prKey,
    workspaceId = "",
    expectedNodeId,
    expectedRestId,
    callerProfileId = "",
    forceReview = false,
    isolated = false,
  }: OpenReviewWorkspaceOptions): Promise<{
    workspace: Record<string, unknown>;
    created: boolean;
    attached: boolean;
  }> {
    assertPrKeyBelongsToProvider("github", prKey);
    return this.openReviewWorkspaceCore(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { state: state as any, prKey, workspaceId, callerProfileId, forceReview, isolated },
      {
        ensurePullRequestDetail: async (key, opts) => {
          const summary = await this.ensurePullRequestDetail(key, opts);
          if (!expectedNodeId && expectedRestId === undefined) return summary;
          const repo = summary.repository as { owner: string; name: string; id?: string };
          const pull = summary.pullRequest as {
            number: number;
            nodeId?: string;
            restId?: number;
            sourceRefName?: string;
            targetRefName?: string;
          };
          const pinned = { nodeId: expectedNodeId, restId: expectedRestId };
          const { connection, token } = this.resolveViewerConnection(String(summary.connectionId), callerProfileId);
          const isCurrent = this.currentConnectionFor(connection, token);
          const observeAuthentication = this.observeAuthentication(connection, token);
          const api = this.api as ReturnType<typeof createGitHubApi>;
          const signal = AbortSignal.timeout(8000);
          const live = await observeAuthentication(() =>
            api.getPullRequest(connection, token, repo.owner, repo.name, pull.number, signal),
          );
          signal.throwIfAborted();
          if (
            !isCurrent() ||
            !matchesPinnedPullRequest(pull.nodeId, pull.restId, pinned) ||
            !matchesGitHubPullRequest(live, `${repo.owner}/${repo.name}`, pull.number) ||
            !matchesPinnedPullRequest(live.node_id, live.id, pinned) ||
            !matchesPinnedPullRequest(live.node_id, live.id, pull) ||
            (pull.sourceRefName &&
              stripRefsPrefix(pull.sourceRefName) !== (live.head as { ref?: unknown } | undefined)?.ref) ||
            (pull.targetRefName &&
              stripRefsPrefix(pull.targetRefName) !== (live.base as { ref?: unknown } | undefined)?.ref) ||
            live.state !== "open" ||
            hasGitHubMergeEvidence(live) ||
            (repo.id && gitHubBaseRepositoryId(live) !== repo.id) ||
            !matchesGitHubSourceRepository(live, summary.sourceRepository)
          ) {
            throw new Error("The GitHub pull request identity changed. Open the pull request again.");
          }
          return summary;
        },
        prepareManagedReviewCheckout: (opts) =>
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          this.prepareManagedReviewCheckout(opts as any),
        buildReviewMetadata: (summary, checkout, extra) => {
          const previous = extra.previousReview;
          if (
            previous?.provider === "github" &&
            typeof previous.prKey === "string" &&
            sameGitHubPullRequestKey(previous.prKey, prKey) &&
            !matchesPinnedGitHubRepositories(summary.repository?.id, summary.sourceRepository?.id, previous)
          ) {
            throw new Error("The existing workspace belongs to a different GitHub repository identity.");
          }
          return this.buildReviewMetadata(
            summary as Record<string, unknown>,
            checkout as Record<string, unknown>,
            extra,
          );
        },
        formatPrLabel: (summary) => {
          const repo = summary.repository as Record<string, unknown>;
          const pr = summary.pullRequest as Record<string, unknown>;
          return `${repo.fullName} PR #${pr.number}`;
        },
        findWorkspaceForPullRequest: (workspaces, key) =>
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          findWorkspaceForPullRequest(workspaces as any, key),
      },
    ) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
  }

  // ---------------------------------------------------------------------------
  // Write actions
  // ---------------------------------------------------------------------------

  private readonly changingReviewStates = new Set<string>();

  private async withReviewStateWrite(
    keys: string[],
    connection: SyncConnection,
    token: string,
    write: (assertCurrent: () => void) => Promise<void>,
  ): Promise<void> {
    if (keys.some((key) => this.changingReviewStates.has(key))) {
      throw new Error("This GitHub review item is already being updated.");
    }
    for (const key of keys) this.changingReviewStates.add(key);
    try {
      await this.withAuthenticatedWrite(connection, token, write);
    } finally {
      for (const key of keys) this.changingReviewStates.delete(key);
    }
  }

  async setFileViewed(
    prKey: string,
    path: string,
    expected: { headSha: string; baseSha: string },
    viewed: boolean,
    viewerProfileId?: string | null,
  ): Promise<void> {
    const summary = this.findActionSummary(prKey);
    const repository = summary?.repository as { owner?: string; name?: string; id?: string } | undefined;
    const pull = summary?.pullRequest as { number?: number; nodeId?: string; restId?: number } | undefined;
    if (!summary?.connectionId || !repository?.owner || !repository.name || !pull?.number) {
      throw new Error("Refresh the GitHub pull request before updating a file.");
    }
    const { owner, name } = repository;
    const { number } = pull;
    const { connection, token } = this.resolveViewerConnection(String(summary.connectionId), viewerProfileId);
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const keys = gitHubPullRequestLockKeys(
      ["file", gitHubWorkItemOrigin(connection.hostUrl || "https://github.com"), path],
      `${owner}/${name}`,
      number,
      pull,
    );
    await this.withReviewStateWrite(keys, connection, token, async (assertCurrent) => {
      const preflight = AbortSignal.timeout(15_000);
      const pr = await api.getPullRequest(connection, token, owner, name, number, preflight);
      if (
        typeof pr?.node_id !== "string" ||
        !matchesGitHubPullRequest(pr, `${owner}/${name}`, number) ||
        (repository.id && gitHubBaseRepositoryId(pr) !== repository.id) ||
        !matchesGitHubSourceRepository(pr, summary.sourceRepository) ||
        (pull.nodeId && pr.node_id !== pull.nodeId) ||
        (pull.restId !== undefined && pr.id !== pull.restId)
      ) {
        throw new Error("GitHub did not confirm the pull request for this file.");
      }
      const revision = gitHubDiffRevision(pr);
      if (!sameGitHubDiffRevision(revision, expected)) {
        throw new Error("The GitHub pull request revision changed. Refresh its diff.");
      }
      const states = await api.getViewedFiles(connection, token, pr.node_id, expected, preflight, true);
      const state = states.get(path);
      if (!state) throw new Error("GitHub could not verify this file on the selected pull request.");
      preflight.throwIfAborted();
      assertCurrent();
      const desiredState = viewed ? "VIEWED" : "UNVIEWED";
      if (state !== desiredState) {
        let submissionError: unknown;
        try {
          await api.setFileViewed(connection, token, pr.node_id, path, viewed, preflight);
        } catch (error) {
          if (error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408) {
            throw error;
          }
          submissionError = error;
        }
        assertCurrent();
        const verificationDeadline = AbortSignal.timeout(15_000);
        const verification = await api.getViewedFiles(
          connection,
          token,
          pr.node_id,
          expected,
          verificationDeadline,
          true,
        );
        verificationDeadline.throwIfAborted();
        assertCurrent();
        if (verification.get(path) !== desiredState) {
          throw new Error("GitHub did not confirm the requested file viewed state.", { cause: submissionError });
        }
      }
      assertCurrent();
      try {
        await this.ensurePullRequestDetail(prKey, { force: true });
      } catch {
        this.log.warn("GitHub file viewed state confirmed but follow-up refresh failed", { prKey });
      }
    });
  }

  private readonly changingCommentReactions = new Set<string>();

  async setCommentReaction(request: GitHubReactionRequest, viewerProfileId?: string | null): Promise<void> {
    const current = this.findActionSummary(request.prKey);
    const repository = current?.repository as { owner?: string; name?: string; id?: string } | undefined;
    const pr = current?.pullRequest as { number?: number; nodeId?: string; restId?: number } | undefined;
    if (!current?.connectionId || !repository?.owner || !repository.name || !pr?.number) {
      throw new Error("Refresh the GitHub pull request before reacting to a comment.");
    }
    const { owner, name } = repository;
    const { number } = pr;
    const { connection, token } = this.resolveViewerConnection(String(current.connectionId), viewerProfileId);
    await this.withAuthenticatedWrite(connection, token, async (assertCurrent) => {
      const deadline = AbortSignal.timeout(15_000);
      const account = await this._getAuthenticatedUserIdentity(connection, token);
      if (!account?.id) throw new Error("GitHub could not verify the current account.");
      assertCurrent();
      const keys = gitHubPullRequestLockKeys(
        [
          gitHubWorkItemOrigin(connection.hostUrl || "https://github.com"),
          account.id,
          request.commentKind,
          request.commentId,
          request.reaction,
        ],
        `${owner}/${name}`,
        number,
        pr,
      );
      if (keys.some((key) => this.changingCommentReactions.has(key))) {
        throw new Error("This GitHub comment reaction is already changing.");
      }
      for (const key of keys) this.changingCommentReactions.add(key);
      try {
        const api = this.api as ReturnType<typeof createGitHubApi>;
        const preflight = AbortSignal.any([deadline, AbortSignal.timeout(6000)]);
        preflight.throwIfAborted();
        const live = await api.getPullRequest(connection, token, owner, name, number, preflight);
        if (
          !matchesGitHubPullRequest(live, `${owner}/${name}`, number) ||
          (repository.id && gitHubBaseRepositoryId(live) !== repository.id) ||
          (pr.nodeId && live.node_id !== pr.nodeId) ||
          (pr.restId !== undefined && live.id !== pr.restId)
        ) {
          throw new Error("GitHub did not confirm the pull request for this reaction.");
        }
        preflight.throwIfAborted();
        assertCurrent();
        await api.setPullRequestCommentReaction(
          connection,
          token,
          owner,
          name,
          number,
          account.id,
          request,
          assertCurrent,
          deadline,
        );
      } finally {
        for (const key of keys) this.changingCommentReactions.delete(key);
      }
    });
  }

  async setReviewThreadResolved(
    prKey: string,
    rootCommentId: number,
    resolved: boolean,
    viewerProfileId?: string | null,
  ): Promise<void> {
    const current = this.findActionSummary(prKey);
    const repository = current?.repository as { owner?: string; name?: string; id?: string } | undefined;
    const pullRequest = current?.pullRequest as { number?: number; nodeId?: string; restId?: number } | undefined;
    if (!current?.connectionId || !repository?.owner || !repository.name || !pullRequest?.number) {
      throw new Error("Refresh the GitHub pull request before updating a review thread.");
    }
    const { owner, name } = repository;
    const { number } = pullRequest;
    const { connection, token } = this.resolveViewerConnection(String(current.connectionId), viewerProfileId);
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const keys = gitHubPullRequestLockKeys(
      ["thread", gitHubWorkItemOrigin(connection.hostUrl || "https://github.com"), rootCommentId],
      `${owner}/${name}`,
      number,
      pullRequest,
    );
    await this.withReviewStateWrite(keys, connection, token, async (assertCurrent) => {
      const preflight = AbortSignal.timeout(15_000);
      const pr = await api.getPullRequest(connection, token, owner, name, number, preflight);
      const revision = gitHubDiffRevision(pr);
      if (
        !revision ||
        typeof pr?.node_id !== "string" ||
        !matchesGitHubPullRequest(pr, `${owner}/${name}`, number) ||
        (repository.id && gitHubBaseRepositoryId(pr) !== repository.id) ||
        !matchesGitHubSourceRepository(pr, current.sourceRepository) ||
        (pullRequest.nodeId && pr.node_id !== pullRequest.nodeId) ||
        (pullRequest.restId !== undefined && pr.id !== pullRequest.restId)
      ) {
        throw new Error("GitHub did not confirm the pull request for this review thread.");
      }
      const { metadata } = await api.getReviewThreadMetadata(connection, token, pr.node_id, revision, preflight, true);
      const thread = metadata.get(rootCommentId);
      if (!thread) throw new Error("GitHub could not verify this review thread on the selected pull request.");

      preflight.throwIfAborted();
      assertCurrent();
      if (thread.isResolved !== resolved) {
        if ((resolved ? thread.viewerCanResolve : thread.viewerCanUnresolve) !== true) {
          throw new Error("GitHub did not confirm permission to change this review thread.");
        }
        try {
          await api.setReviewThreadResolved(connection, token, thread.id, resolved, preflight);
        } catch (error) {
          if (error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408) {
            throw error;
          }
          assertCurrent();
          const verificationDeadline = AbortSignal.timeout(15_000);
          const verification = await api.getReviewThreadMetadata(
            connection,
            token,
            pr.node_id,
            revision,
            verificationDeadline,
            true,
          );
          verificationDeadline.throwIfAborted();
          assertCurrent();
          const currentThread = verification.metadata.get(rootCommentId);
          if (currentThread?.id !== thread.id || currentThread.isResolved !== resolved) {
            throw new Error("GitHub did not confirm the requested review thread status.", { cause: error });
          }
        }
      }
      assertCurrent();
      try {
        await this.ensurePullRequestDetail(prKey, { force: true });
      } catch {
        this.log.warn("GitHub review thread status confirmed but follow-up refresh failed", { prKey });
      }
    });
  }

  private resolveViewerConnection(connectionId: string, viewerProfileId?: string | null) {
    const session = this.resolveConnectionAndToken(connectionId);
    if (viewerProfileId && (session.connection.profileId || "default") !== viewerProfileId) {
      throw new Error("Cross-profile refused: the GitHub connection belongs to another profile.");
    }
    return session;
  }

  private withAuthenticatedWrite<T>(
    connection: SyncConnection,
    token: string,
    write: (assertCurrent: () => void, auditOperationId: string) => Promise<T>,
    auditOperationId: string = randomUUID(),
  ): Promise<T> {
    const currentConnection = this.currentConnectionFor(connection, token);
    const assertCurrent = () => {
      if (!currentConnection()) throw new Error("The GitHub connection changed while preparing the write.");
    };
    return this.requestAuditContext.run(
      { connectionId: connection.id, userInitiated: true, operationId: auditOperationId },
      () =>
        this.observeAuthentication(
          connection,
          token,
        )(() => {
          assertCurrent();
          return write(assertCurrent, auditOperationId);
        }),
    );
  }

  private readonly publishingPullRequests = new Set<string>();

  private async publishOnPullRequest<T>(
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
    const { connection, token } = target;
    const origin = new URL(connection.apiBaseUrl || "https://api.github.com").origin;
    // Reject overlapping writes to one PR across connections with different credentials.
    const keys = gitHubPullRequestLockKeys(
      [origin],
      `${target.owner}/${target.repo}`,
      target.pullNumber,
      target.identity,
    );
    if (keys.some((key) => this.publishingPullRequests.has(key))) {
      throw new Error(
        "Another comment or review is being published to this GitHub pull request. Try again when it finishes.",
      );
    }
    for (const key of keys) this.publishingPullRequests.add(key);
    try {
      return await this.withAuthenticatedWrite(
        connection,
        token,
        (assertCurrent, auditOperationId) =>
          publish(() => {
            assertCurrent();
          }, auditOperationId),
        target.reservedOperationId,
      );
    } finally {
      for (const key of keys) this.publishingPullRequests.delete(key);
    }
  }

  private async publishComment(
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
    type Response = {
      id?: number;
      body?: string;
      issue_url?: string;
      pull_request_url?: string;
      in_reply_to_id?: number;
      path?: string;
      commit_id?: string;
      line?: number | null;
      original_line?: number | null;
      start_line?: number | null;
      original_start_line?: number | null;
      side?: string | null;
      user?: { id?: number | string };
    };
    let result: Response | null | undefined;
    try {
      result = (await send()) as Response | null | undefined;
    } catch (error) {
      if (error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408) {
        throw error;
      }
      throw new GitHubCommentPublishUncertainError();
    }
    if (!expected.connectionIsCurrent()) throw new GitHubCommentPublishUncertainError();
    const commentId = result?.id;
    if (typeof commentId !== "number" || !Number.isSafeInteger(commentId) || commentId < 1) {
      throw new GitHubCommentPublishUncertainError();
    }

    const isReviewComment = expected.rootId !== undefined || expected.path !== undefined;
    const positionMatches = (response: Response | null | undefined) => {
      if (!expected.position) return true;
      const line = response?.line ?? response?.original_line;
      const startLine = response?.start_line ?? response?.original_start_line;
      return (
        (line == null || line === expected.position.line) &&
        (startLine == null || startLine === expected.position.startLine) &&
        (response?.side == null || response.side === expected.position.side)
      );
    };
    const matches = (response: Response | null | undefined) => {
      const targetUrl = isReviewComment ? response?.pull_request_url : response?.issue_url;
      return (
        response?.id === commentId &&
        response.body === expected.body &&
        String(response.user?.id) === expected.accountId &&
        typeof targetUrl === "string" &&
        targetUrl.toLowerCase() === expected.targetUrl.toLowerCase() &&
        (!isReviewComment || (response.in_reply_to_id ?? undefined) === expected.rootId) &&
        (expected.path === undefined || response.path === expected.path) &&
        (expected.commitId === undefined || response.commit_id === expected.commitId) &&
        positionMatches(response)
      );
    };
    if (!matches(result)) {
      const reportedTarget = isReviewComment ? result?.pull_request_url : result?.issue_url;
      if (
        (result?.user?.id != null && String(result.user.id) !== expected.accountId) ||
        (isReviewComment && result?.in_reply_to_id != null && result.in_reply_to_id !== expected.rootId) ||
        (expected.path !== undefined && result?.path != null && result.path !== expected.path) ||
        (expected.commitId !== undefined && result?.commit_id != null && result.commit_id !== expected.commitId) ||
        !positionMatches(result) ||
        (reportedTarget != null &&
          (typeof reportedTarget !== "string" || reportedTarget.toLowerCase() !== expected.targetUrl.toLowerCase()))
      ) {
        throw new GitHubCommentPublishUncertainError();
      }
      try {
        result = (await expected.readBack(commentId)) as Response | null | undefined;
      } catch {
        throw new GitHubCommentPublishUncertainError();
      }
      if (!matches(result)) throw new GitHubCommentPublishUncertainError();
    }
    if (!expected.auditOperationId) return;
    return {
      kind: "github-comment",
      auditOperationId: expected.auditOperationId,
      commentId,
      targetUrl: expected.targetUrl,
    };
  }

  async addPullRequestComment({
    prKey,
    body,
    threadId = null,
    filePath,
    lineNumber,
    lineSide = "new",
    diffAnchor,
    previousPushedHeadSha,
    reservedOperationId,
    viewerProfileId,
    validatedIdentity,
  }: {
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
    assertPrKeyBelongsToProvider("github", prKey);
    if (validatedIdentity && !validatedIdentity.repositoryId)
      throw new Error("A validated pull request identity needs the repository id.");
    if (validatedIdentity && (threadId || filePath || lineNumber != null)) {
      throw new Error("A validated pull request identity supports only a general comment.");
    }
    // One deadline covers the detail load, preflight, the POST and its read-back, so a
    // relay caller gets an answer within 30 s. A deadline hit once the POST is sent
    // surfaces as an unconfirmed publish, never as a failure that invites a retry.
    const deadline = AbortSignal.timeout(25_000);
    const summary: Record<string, unknown> = validatedIdentity
      ? {
          connectionId: validatedIdentity.connectionId,
          repository: {
            id: validatedIdentity.repositoryId,
            owner: validatedIdentity.owner,
            name: validatedIdentity.repo,
          },
          pullRequest: {
            number: validatedIdentity.number,
            ...(validatedIdentity.nodeId && { nodeId: validatedIdentity.nodeId }),
            ...(validatedIdentity.restId !== undefined && { restId: validatedIdentity.restId }),
          },
        }
      : await this.ensurePullRequestDetail(prKey, { signal: deadline });
    const { connection, token } = this.resolveViewerConnection(String(summary.connectionId), viewerProfileId);
    const connectionIsCurrent = this.currentConnectionFor(connection, token);

    const api = this.api as ReturnType<typeof createGitHubApi>;
    const repository = summary.repository as Record<string, unknown>;
    const pullRequest = summary.pullRequest as Record<string, unknown> & { nodeId?: string; restId?: number };
    const owner = repository.owner as string;
    const repo = repository.name as string;
    const pullNumber = pullRequest.number as number;

    const target = { connection, token, owner, repo, pullNumber, reservedOperationId, identity: pullRequest };
    const repositoryUrl = `${String(connection.apiBaseUrl || "https://api.github.com").replace(/\/+$/, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const reviewUrl = `${repositoryUrl}/pulls/${pullNumber}`;
    return this.publishOnPullRequest(target, async (assertCurrent) => {
      const preflight = deadline;
      preflight.throwIfAborted();
      assertCurrent();
      const account = await this._getAuthenticatedUserIdentity(connection, token);
      if (!account?.id) throw new Error("GitHub could not verify the current account.");
      const accountId = account.id;
      preflight.throwIfAborted();
      assertCurrent();
      const observeAuthentication = this.observeAuthentication(connection, token);
      const verifyCommentPullRequest = async () => {
        assertCurrent();
        const pr = await api.getPullRequest(connection, token, owner, repo, pullNumber, preflight);
        if (
          !matchesGitHubPullRequest(pr, `${owner}/${repo}`, pullNumber) ||
          (repository.id && gitHubBaseRepositoryId(pr) !== repository.id) ||
          (pullRequest.nodeId && pr.node_id !== pullRequest.nodeId) ||
          (pullRequest.restId !== undefined && pr.id !== pullRequest.restId)
        ) {
          throw new Error("GitHub did not return the pull request selected for this comment.");
        }
        preflight.throwIfAborted();
        assertCurrent();
      };
      const readBack = (type: "issues" | "pulls") => async (id: number) => {
        assertCurrent();
        const response = await observeAuthentication(() =>
          api.readPullRequestWriteReceipt(connection, token, owner, repo, { kind: type, id }, deadline),
        );
        assertCurrent();
        return response;
      };
      // A thread with a file is a review-comment thread keyed by its root comment;
      // one without is an issue comment, which GitHub has no replies for.
      if (threadId && filePath) {
        const replyPath = filePath.replaceAll("\\", "/").replace(/^\/+/, "");
        await api.verifyReviewCommentReplyTarget(
          connection,
          token,
          owner,
          repo,
          pullNumber,
          threadId,
          preflight,
          replyPath,
        );
        await verifyCommentPullRequest();
        return this.publishComment(
          () => api.createReviewCommentReply(connection, token, owner, repo, pullNumber, threadId, body, deadline),
          {
            auditOperationId: reservedOperationId,
            connectionIsCurrent,
            accountId,
            targetUrl: reviewUrl,
            rootId: Number(threadId),
            path: replyPath,
            body,
            readBack: readBack("pulls"),
          },
        );
      }
      if (!threadId && (filePath || lineNumber != null)) {
        if (
          diffAnchor?.version !== 1 ||
          diffAnchor.prKey !== prKey ||
          diffAnchor.path !== filePath?.replaceAll("\\", "/").replace(/^\/+/, "") ||
          diffAnchor.line !== Number(lineNumber) ||
          diffAnchor.side !== lineSide
        ) {
          throw new Error(
            `This inline draft is not anchored to the current pull request diff. ${GITHUB_DRAFT_ANCHOR_HINT}`,
          );
        }
        if (
          accountId !== diffAnchor.accountId ||
          (connection.profileId || "default") !== diffAnchor.profileId ||
          new URL(String(connection.apiBaseUrl || "https://api.github.com")).origin !== diffAnchor.apiOrigin
        ) {
          throw new Error(`The GitHub connection or host differs from the original draft. ${GITHUB_DRAFT_ANCHOR_HINT}`);
        }
        const getRevision = async (signal = preflight) => {
          const pr = await api.getPullRequest(connection, token, owner, repo, pullNumber, signal);
          return matchesGitHubPullRequest(pr, `${owner}/${repo}`, pullNumber) &&
            (!pullRequest.nodeId || pr.node_id === pullRequest.nodeId) &&
            (pullRequest.restId === undefined || pr.id === pullRequest.restId) &&
            matchesReviewBranches(pr, pullRequest) &&
            matchesGitHubSourceRepository(pr, summary.sourceRepository) &&
            gitHubBaseRepositoryId(pr) === diffAnchor.repositoryId
            ? gitHubDiffRevision(pr)
            : null;
        };
        const propagationDeadline = previousPushedHeadSha
          ? AbortSignal.any([preflight, AbortSignal.timeout(6000)])
          : undefined;
        let revision = await getRevision(propagationDeadline);
        if (previousPushedHeadSha && previousPushedHeadSha !== diffAnchor.headSha) {
          for (const pause of [250, 500, 1000, 2000]) {
            if (revision?.headSha !== previousPushedHeadSha || revision.baseSha !== diffAnchor.baseSha) break;
            await delay(pause, undefined, { signal: propagationDeadline });
            revision = await getRevision(propagationDeadline);
          }
          if (revision?.headSha === previousPushedHeadSha && revision.baseSha === diffAnchor.baseSha) {
            throw new Error("GitHub still shows the pre-push revision. Refresh the pull request before publishing.");
          }
        }
        if (!sameGitHubDiffRevision(revision, diffAnchor)) {
          throw new Error(`The pull request head or base changed. ${GITHUB_DRAFT_ANCHOR_HINT}`);
        }
        const [files, mergeBaseSha] = await Promise.all([
          api.listPullRequestFiles(connection, token, owner, repo, pullNumber, preflight),
          diffAnchor.mergeBaseSha
            ? this.readReviewMergeBase(connection, token, owner, repo, diffAnchor, preflight)
            : undefined,
        ]);
        const anchor = rebuildGitHubReviewAnchor(
          diffAnchor,
          files
            .filter((file: { filename?: string }) => file.filename === diffAnchor.path)
            .map(normalizeGitHubPatchFile),
          mergeBaseSha,
        );
        if (!anchor || !sameGitHubDiffRevision(await getRevision(), diffAnchor)) {
          throw new Error(`The pull request patch changed or could not be verified. ${GITHUB_DRAFT_ANCHOR_HINT}`);
        }
        preflight.throwIfAborted();
        assertCurrent();
        return this.publishComment(
          () =>
            api.createReviewComment(
              connection,
              token,
              owner,
              repo,
              pullNumber,
              {
                body,
                commitId: anchor.headSha,
                path: anchor.path,
                line: anchor.line,
                startLine: anchor.startLine,
                side: anchor.side === "old" ? "LEFT" : "RIGHT",
              },
              deadline,
            ),
          {
            auditOperationId: reservedOperationId,
            connectionIsCurrent,
            accountId,
            targetUrl: reviewUrl,
            path: anchor.path,
            commitId: anchor.headSha,
            position: {
              line: anchor.line,
              startLine: anchor.startLine,
              side: anchor.side === "old" ? "LEFT" : "RIGHT",
            },
            body,
            readBack: readBack("pulls"),
          },
        );
      }
      await verifyCommentPullRequest();
      return this.publishComment(
        () => api.createIssueComment(connection, token, owner, repo, pullNumber, body, deadline),
        {
          auditOperationId: reservedOperationId,
          connectionIsCurrent,
          accountId,
          targetUrl: `${repositoryUrl}/issues/${pullNumber}`,
          body,
          readBack: readBack("issues"),
        },
      );
    });
  }

  // Reserved for the batch review flow once the provider contract is verified.
  // Existing publication routes continue to submit their individual drafts.
  async submitInlinePullRequestReview({
    prKey,
    event,
    body,
    drafts,
    reservedOperationId,
    viewerProfileId,
  }: {
    prKey: string;
    event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
    body?: string;
    reservedOperationId?: string;
    viewerProfileId?: string | null;
    drafts: readonly { body: string; anchor: GitHubReviewAnchor }[];
  }): Promise<GitHubInlineReviewReceipt> {
    const [first] = drafts;
    if (!first || drafts.some((draft) => !draft.body.trim())) {
      throw new Error("An inline review requires at least one non-empty draft.");
    }
    const pinned = first.anchor;
    if (
      drafts.some(
        ({ anchor }) =>
          anchor.version !== 1 ||
          anchor.prKey !== prKey ||
          !sameGitHubDiffIdentity(anchor, pinned) ||
          !sameGitHubDiffRevision(anchor, pinned) ||
          anchor.mergeBaseSha !== pinned.mergeBaseSha,
      )
    ) {
      throw new Error("All inline drafts must match the same verified GitHub pull request and revision.");
    }

    const summary = await this.ensurePullRequestDetail(prKey);
    const { connection, token } = this.resolveViewerConnection(String(summary.connectionId), viewerProfileId);
    const { owner, name: repo } = summary.repository as { owner: string; name: string };
    const pullRequest = summary.pullRequest as {
      number: number;
      nodeId?: string;
      restId?: number;
      sourceRefName?: string;
      targetRefName?: string;
    };
    const { number: pullNumber, nodeId } = pullRequest;
    const api = this.api as ReturnType<typeof createGitHubApi>;
    const currentConnection = this.currentConnectionFor(connection, token);
    const target = { connection, token, owner, repo, pullNumber, reservedOperationId, identity: pullRequest };
    return this.publishOnPullRequest(target, async (assertCurrent, auditOperationId) => {
      const preflight = AbortSignal.timeout(15_000);
      const account = await this._getAuthenticatedUserIdentity(connection, token);
      if (
        account?.id !== pinned.accountId ||
        (connection.profileId || "default") !== pinned.profileId ||
        new URL(String(connection.apiBaseUrl || "https://api.github.com")).origin !== pinned.apiOrigin
      ) {
        throw new Error("The GitHub account or host differs from the original drafts.");
      }
      const verifyRevision = async () => {
        const pr = await api.getPullRequest(connection, token, owner, repo, pullNumber, preflight);
        if (
          !matchesGitHubPullRequest(pr, `${owner}/${repo}`, pullNumber) ||
          (nodeId && pr.node_id !== nodeId) ||
          (pullRequest.restId !== undefined && pr.id !== pullRequest.restId) ||
          !matchesReviewBranches(pr, pullRequest) ||
          !matchesGitHubSourceRepository(pr, summary.sourceRepository) ||
          gitHubBaseRepositoryId(pr) !== pinned.repositoryId ||
          !sameGitHubDiffRevision(gitHubDiffRevision(pr), pinned)
        ) {
          throw new Error(`The pull request head or base changed. ${GITHUB_DRAFTS_ANCHOR_HINT}`);
        }
      };
      await verifyRevision();
      const [files, mergeBaseSha] = await Promise.all([
        api.listPullRequestFiles(connection, token, owner, repo, pullNumber, preflight),
        pinned.mergeBaseSha ? this.readReviewMergeBase(connection, token, owner, repo, pinned, preflight) : undefined,
      ]);
      const normalized = files.map(normalizeGitHubPatchFile);
      const [firstComment, ...otherComments] = drafts.map((draft) => {
        const anchor = rebuildGitHubReviewAnchor(draft.anchor, normalized, mergeBaseSha);
        if (!anchor)
          throw new Error(`A pull request patch changed or could not be verified. ${GITHUB_DRAFTS_ANCHOR_HINT}`);
        return {
          body: draft.body,
          path: anchor.path,
          line: anchor.line,
          startLine: anchor.startLine,
          side: anchor.side === "old" ? ("LEFT" as const) : ("RIGHT" as const),
        };
      });
      if (!firstComment) throw new Error("An inline review requires at least one non-empty draft.");
      await verifyRevision();
      preflight.throwIfAborted();
      assertCurrent();
      type ReviewResponse = {
        id?: number;
        state?: string;
        commit_id?: string;
        user?: { id?: number | string };
        pull_request_url?: string;
        body?: string | null;
      };
      let receipt: ReviewResponse | null | undefined;
      try {
        receipt = await api.submitReview(connection, token, owner, repo, pullNumber, {
          event,
          body,
          commitId: pinned.headSha,
          comments: [firstComment, ...otherComments],
        });
      } catch (error) {
        if (error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408) {
          throw error;
        }
        throw new GitHubReviewPublishUncertainError(error);
      }

      const pullRequestUrl = `${String(connection.apiBaseUrl || "https://api.github.com").replace(/\/+$/, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}`;
      const reviewId = receipt?.id;
      const matches = (response: ReviewResponse | null | undefined) =>
        response?.id === reviewId &&
        response?.state === gitHubReviewStates[event] &&
        (response.body ?? "") === (body ?? "") &&
        response.commit_id === pinned.headSha &&
        String(response.user?.id) === pinned.accountId &&
        typeof response.pull_request_url === "string" &&
        response.pull_request_url.toLowerCase() === pullRequestUrl.toLowerCase();
      const mismatch = () =>
        new GitHubReviewPublishUncertainError(
          new Error("The GitHub review receipt did not match the confirmed review."),
        );
      if (typeof reviewId !== "number" || !Number.isSafeInteger(reviewId) || reviewId < 1) throw mismatch();

      if (!matches(receipt)) {
        const suppliedFieldsConflict =
          (receipt?.body !== undefined && (receipt.body ?? "") !== (body ?? "")) ||
          (receipt?.state != null && receipt.state !== gitHubReviewStates[event]) ||
          (receipt?.commit_id != null && receipt.commit_id !== pinned.headSha) ||
          (receipt?.user?.id != null && String(receipt.user.id) !== pinned.accountId) ||
          (receipt?.pull_request_url != null &&
            (typeof receipt.pull_request_url !== "string" ||
              receipt.pull_request_url.toLowerCase() !== pullRequestUrl.toLowerCase()));
        if (suppliedFieldsConflict) throw mismatch();

        try {
          assertCurrent();
          receipt = await this.observeAuthentication(
            connection,
            token,
          )(() =>
            api.readPullRequestWriteReceipt(connection, token, owner, repo, {
              kind: "review",
              number: pullNumber,
              id: reviewId,
            }),
          );
          assertCurrent();
        } catch (error) {
          throw new GitHubReviewPublishUncertainError(error);
        }
        if (!matches(receipt)) throw mismatch();
      }

      if (!currentConnection()) {
        throw new GitHubReviewPublishUncertainError(new Error("The GitHub connection changed after submitting."));
      }
      return {
        reviewId,
        auditOperationId,
        state: gitHubReviewStates[event],
        commitId: pinned.headSha,
        accountId: pinned.accountId,
        pullRequestUrl,
      };
    });
  }

  async submitPullRequestReview({
    prKey,
    event,
    body = "",
    commitId,
    expectedBaseSha,
    expectedIdentity,
    assertActionCurrent,
    viewerProfileId,
  }: {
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
    assertPrKeyBelongsToProvider("github", prKey);
    const summary = await this.ensurePullRequestDetail(prKey);
    const { connection, token } = this.resolveViewerConnection(String(summary.connectionId), viewerProfileId);

    const api = this.api as ReturnType<typeof createGitHubApi>;
    const repository = summary.repository as Record<string, unknown>;
    const pullRequest = summary.pullRequest as Record<string, unknown> & { nodeId?: string; restId?: number };
    const owner = repository.owner as string;
    const repo = repository.name as string;
    const pullNumber = pullRequest.number as number;
    const expectedHead = commitId || pullRequest.headSha;
    const expectedBase = expectedBaseSha || pullRequest.targetCommitId;
    const target = { connection, token, owner, repo, pullNumber, identity: expectedIdentity ?? pullRequest };
    return this.publishOnPullRequest(target, async (assertCurrent) => {
      const preflight = AbortSignal.timeout(15_000);
      assertCurrent();
      assertActionCurrent?.();
      const account = await this._getAuthenticatedUserIdentity(connection, token);
      if (!account?.id) throw new Error("GitHub could not verify the current account.");
      preflight.throwIfAborted();
      assertCurrent();
      const pr = await api.getPullRequest(connection, token, owner, repo, pullNumber, preflight);
      if (
        !matchesGitHubPullRequest(pr, `${owner}/${repo}`, pullNumber) ||
        (pullRequest.nodeId && pr.node_id !== pullRequest.nodeId) ||
        (pullRequest.restId !== undefined && pr.id !== pullRequest.restId) ||
        (expectedIdentity !== undefined &&
          (pr.node_id !== expectedIdentity.nodeId ||
            (expectedIdentity.restId !== undefined && pr.id !== expectedIdentity.restId) ||
            pr.state !== "open" ||
            hasGitHubMergeEvidence(pr)))
      ) {
        throw new Error("GitHub did not return the pull request selected for this review.");
      }
      if (event === "APPROVE" && expectedIdentity) {
        const author = pr.user as { id?: unknown } | null | undefined;
        if (String(author?.id) === account.id || isGitHubPullRequestAuthor(pr.user, account.login)) {
          throw new Error("You cannot approve your own pull request.");
        }
      }
      const revision = gitHubDiffRevision(pr);
      if (
        !revision ||
        (repository.id && gitHubBaseRepositoryId(pr) !== repository.id) ||
        (expectedHead && revision.headSha !== expectedHead) ||
        (expectedBase && revision.baseSha !== expectedBase) ||
        !matchesReviewBranches(pr, pullRequest) ||
        !matchesGitHubSourceRepository(pr, summary.sourceRepository) ||
        (expectedIdentity?.revision && !matchesGitHubActionRevision(pr, expectedIdentity.revision))
      ) {
        throw new Error("The pull request revision changed. Refresh it before submitting a review.");
      }
      const assertReceiptCurrent = () => {
        try {
          assertCurrent();
        } catch (error) {
          throw new GitHubReviewPublishUncertainError(error, "review");
        }
      };
      preflight.throwIfAborted();
      assertCurrent();
      assertActionCurrent?.();
      let receipt;
      try {
        receipt = await api.submitReview(connection, token, owner, repo, pullNumber, {
          event,
          body,
          commitId: revision.headSha,
        });
      } catch (error) {
        if (error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408) {
          throw error;
        }
        throw new GitHubReviewPublishUncertainError(error, "review");
      }
      assertReceiptCurrent();
      const reviewId = receipt?.id;
      const expectedState = Object.hasOwn(gitHubReviewStates, event)
        ? gitHubReviewStates[event as keyof typeof gitHubReviewStates]
        : undefined;
      const expectedUrl = `${String(connection.apiBaseUrl || "https://api.github.com").replace(/\/+$/, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}`;
      if (
        (expectedState && receipt?.state != null && receipt.state !== expectedState) ||
        (receipt?.body != null && receipt.body !== body) ||
        (receipt?.user?.id != null && String(receipt.user.id) !== account.id) ||
        (receipt?.commit_id != null && receipt.commit_id !== revision.headSha) ||
        (receipt?.pull_request_url != null &&
          (typeof receipt.pull_request_url !== "string" ||
            receipt.pull_request_url.toLowerCase() !== expectedUrl.toLowerCase()))
      ) {
        throw new GitHubReviewPublishUncertainError(new Error("GitHub returned a different review target."), "review");
      }
      if (!Number.isSafeInteger(reviewId) || reviewId < 1) {
        throw new GitHubReviewPublishUncertainError(new Error("GitHub did not return a review ID."), "review");
      }
      if (
        !expectedState ||
        (receipt.state &&
          receipt.commit_id &&
          receipt.pull_request_url &&
          String(receipt.user?.id) === account.id &&
          (receipt.body ?? "") === body)
      ) {
        return receipt;
      }
      let verified;
      let verificationError: unknown;
      try {
        verified = await api.readPullRequestWriteReceipt(connection, token, owner, repo, {
          kind: "review",
          number: pullNumber,
          id: reviewId,
        });
      } catch (error) {
        if (error instanceof GitHubHttpError && error.status === 401) throw error;
        verificationError = error;
      }
      assertReceiptCurrent();
      if (
        verified?.id === reviewId &&
        verified.state === expectedState &&
        (verified.body ?? "") === body &&
        String(verified.user?.id) === account.id &&
        verified.commit_id === revision.headSha &&
        typeof verified.pull_request_url === "string" &&
        verified.pull_request_url.toLowerCase() === expectedUrl.toLowerCase()
      ) {
        return verified;
      }
      throw new GitHubReviewPublishUncertainError(
        verificationError ?? new Error("GitHub did not return the submitted review."),
        "review",
      );
    });
  }

  async getPullRequestActionSnapshot(prKey: string, _options: { fresh: true }): Promise<ReviewPrActionSnapshot> {
    assertPrKeyBelongsToProvider("github", prKey);
    return this.readPullRequestActionSnapshot(prKey);
  }

  private async readPullRequestActionSnapshot(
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
