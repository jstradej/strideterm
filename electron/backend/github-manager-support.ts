import {
  gitHubPullRequestSearchPageSize,
  gitHubPullRequestSearchPageLimit,
  type GitHubPullRequestSearchResult,
} from "../shared/github-pr-lookup.js";
import { githubWorkItemRepository, gitHubWorkItemOrigin } from "../shared/github-work-item.js";
import type { SavedGitHubProject } from "../shared/github-project.js";
import { createHash } from "node:crypto";
import { type ReviewPrActionSnapshot } from "../shared/review-pr-actions.js";
import { buildCheckSummary } from "./github-pr-summary.js";
import {
  createPullRequestKey,
  stripRefsPrefix,
  createConnectionSnapshot,
  matchesPinnedPullRequest,
  matchesPinnedGitHubRepositories,
} from "./github-utils.js";

export interface SyncConnection {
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

export interface SyncWorkspace {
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

export interface SyncOptions {
  connections?: SyncConnection[];
  workspaces?: SyncWorkspace[];
  gitSnapshots?: Record<string, unknown>;
  activeProfileId?: string;
}

export interface CheckItem {
  kind?: string;
  checkSuiteId?: string | number;
  [key: string]: unknown;
}

export const GITHUB_NAME_SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/u;

export function matchesGitHubActionRevision(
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

export function matchesGitHubSourceRepository(pr: Record<string, unknown>, expected: unknown): boolean {
  const repository = expected as { id?: string; fullName?: string } | null | undefined;
  const head = pr.head as { repo?: { id?: number | string; full_name?: string } } | undefined;
  return (
    (!repository?.id || String(head?.repo?.id) === repository.id) &&
    (!repository?.fullName || head?.repo?.full_name?.toLowerCase() === repository.fullName.toLowerCase())
  );
}

export function matchesReviewBranches(pr: Record<string, unknown>, snapshot: Record<string, unknown>): boolean {
  const source = stripRefsPrefix(snapshot.sourceRefName);
  const target = stripRefsPrefix(snapshot.targetRefName);
  const head = pr.head as { ref?: unknown } | undefined;
  const base = pr.base as { ref?: unknown } | undefined;
  return (!source || head?.ref === source) && (!target || base?.ref === target);
}

export interface EnsureCacheRepoOptions {
  connection: SyncConnection;
  token: string;
  owner: string;
  repo: string;
  remoteUrl: string;
  reviewRoot: string;
}

export interface PrepareManagedReviewCheckoutOptions {
  summary: Record<string, unknown>;
  connection: SyncConnection;
  token: string;
  reviewRoot: string;
  isolatedId?: string;
}

export interface OpenReviewWorkspaceOptions {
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

export interface OpenQuickFixWorkspaceOptions {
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
  assertCurrent?: () => void;
  refuseExistingWorktree?: boolean;
  recoverCheckout?: GitHubQuickFixCheckout & { expectedHeadSha?: string };
  reserveCheckout?: (_checkout: GitHubReservedQuickFixCheckout) => Promise<void>;
  /** Start the first commit of an empty repository (see `prepareQuickFixCheckout`). */
  initialCommit?: boolean;
}

export interface DetectDeltasOptions {
  tracked: Record<string, unknown>;
  summary: Record<string, unknown>;
  internals: Record<string, unknown>;
  seedingConnection: boolean;
  followed?: boolean;
  followedChecks?: boolean;
}

export interface AuthenticatedGitHubUser {
  id?: string;
  login?: string;
}

export const inboxHydrationLimit = 30;

export const inboxHydrationConcurrency = 4;

export const inboxReviewPriorityLimit = 10;

export const staleReviewProbeLimit = 10;

export const followedCheckPollLimit = 8;

export function followedCheckState(
  checks: ReturnType<typeof buildCheckSummary>,
): "failed" | "pending" | "passed" | null {
  if (checks.failedCount) return "failed";
  if (checks.pendingCount) return "pending";
  return checks.passedCount > 0 && checks.passedCount === checks.items.length ? "passed" : null;
}

export function followedReviewerRequests(value: unknown): string[] | null {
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

export interface FollowedGitHubPullRequest {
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

export interface WorkspacePullRequestTarget {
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

export function matchesGitHubPullRequest(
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

export type WorkspacePullRequestIdentity = {
  nodeId?: string;
  restId?: number;
  repository?: { id?: string };
  sourceRepository?: { id?: string } | null;
};

export function matchesWorkspacePullRequestIdentity(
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

export function matchesFollowedPullRequestSummary(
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

export function getWorkspacePullRequestIdentities(workspaces: SyncWorkspace[], connection: SyncConnection) {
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

export function gitHubPullRequestState(pr: { state?: unknown; merged_at?: unknown }): "open" | "closed" | "merged" {
  if (pr.state !== "closed") return "open";
  return typeof pr.merged_at === "string" && Number.isFinite(Date.parse(pr.merged_at)) ? "merged" : "closed";
}

export function hasGitHubMergeEvidence(pr: Record<string, unknown>): boolean {
  return pr.merged_at != null || pr.merged === true;
}

export function hasInconsistentGitHubMergeState(
  pr: Record<string, unknown>,
  state: ReturnType<typeof gitHubPullRequestState>,
): boolean {
  return (hasGitHubMergeEvidence(pr) && state !== "merged") || (pr.merged === false && state === "merged");
}

export function gitHubAutoMergeState(request: unknown): boolean | null {
  if (request === null) return false;
  const enabledAt = (request as { enabledAt?: unknown } | undefined)?.enabledAt;
  return typeof enabledAt === "string" && Number.isFinite(Date.parse(enabledAt)) ? true : null;
}

export function isGitHubPullRequestAuthor(user: unknown, login: unknown): boolean {
  const authorLogin = (user as { login?: unknown } | null | undefined)?.login;
  return (
    typeof authorLogin === "string" && typeof login === "string" && authorLogin.toLowerCase() === login.toLowerCase()
  );
}

export function matchesFollowedGitHubScope(follow: FollowedGitHubPullRequest | undefined, connection: SyncConnection) {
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

export function githubConnectionScopeFingerprint(connection: SyncConnection, token?: string): string {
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

export function matchesStoredGitHubDeniedScope(connection: SyncConnection, scope: unknown): boolean {
  return (
    typeof scope === "string" &&
    (scope === githubConnectionScopeFingerprint(connection) ||
      scope === githubConnectionScopeFingerprint(createConnectionSnapshot(connection)))
  );
}

export function matchesGitHubPullRequestLinks(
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

export function gitHubPullRequestSearchPagination(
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
