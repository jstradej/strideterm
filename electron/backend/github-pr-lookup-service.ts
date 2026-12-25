import type { GitHubManager } from "./github-manager.js";
import {
  gitHubPullRequestSearchPageSize,
  type GitHubClosedPullRequests,
  type GitHubPullRequestLookup,
  type GitHubPullRequestSearchResult,
  type GitHubPendingStackRegistration,
} from "../shared/github-pr-lookup.js";
import type { GitHubPullRequestSearchRequest } from "./ipc-schemas.js";
import { githubWorkItemRepository, gitHubWorkItemOrigin } from "../shared/github-work-item.js";
import { randomUUID } from "node:crypto";
import { createGitHubApi, GitHubHttpError } from "./github-api.js";
import { gitHubBaseRepositoryId } from "./github-review-anchor.js";
import { agentMemoRead } from "./github-agent-read-memo.js";
import { buildCheckSummary, buildPullRequestSummary } from "./github-pr-summary.js";
import {
  createPullRequestKey,
  exactGitHubRestId,
  sameGitHubPullRequestKey,
  matchesPinnedPullRequest,
} from "./github-utils.js";
import {
  type SyncConnection,
  type SyncWorkspace,
  type FollowedGitHubPullRequest,
  matchesGitHubPullRequest,
  resolveGitHubPullRequestReference,
  gitHubPullRequestState,
  hasInconsistentGitHubMergeState,
  matchesFollowedGitHubScope,
  matchesGitHubPullRequestLinks,
  gitHubPullRequestSearchPagination,
} from "./github-manager-support.js";

export async function searchPullRequestsByTitle(
  this: GitHubManager,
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

export async function listRecentlyClosedPullRequests(
  this: GitHubManager,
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

export function matchingFollowEntries(this: GitHubManager, connection: SyncConnection, prKey: string) {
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

export function isPullRequestFollowed(
  this: GitHubManager,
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

export async function unfollowPullRequestByReference(
  this: GitHubManager,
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

export async function setPullRequestFollow(
  this: GitHubManager,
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

export function previewPullRequestStackBase(
  this: GitHubManager,
  connection: SyncConnection,
  token: string,
  owner: string,
  repo: string,
  branch: string,
) {
  const api = this.api as ReturnType<typeof createGitHubApi>;
  return this.requestAuditContext.run({ connectionId: connection.id, userInitiated: true }, () =>
    api.previewPullRequestStackBase(connection, token, owner, repo, branch),
  );
}

export function registerPullRequestInStack(
  this: GitHubManager,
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

export async function verifyClosedPullRequestForCleanup(
  this: GitHubManager,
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

export async function inspectWorkspacePullRequest(
  this: GitHubManager,
  connection: SyncConnection,
  token: string,
  reference: string,
) {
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
      const pr = await observeAuthentication(() => api.getPullRequest(connection, token, owner, name, number, signal));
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

export async function findPullRequestByReference(
  this: GitHubManager,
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
      const pr = await observeAuthentication(() => api.getPullRequest(connection, token, owner, name, number, signal));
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
                api.listIssueComments(connection, token, owner, name, number, markIssueCommentsPartial, requestSignal),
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
    const file = options?.filePath && files?.find((item: { filename?: string }) => item.filename === options.filePath);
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
        ...(typeof restId === "number" && Number.isSafeInteger(restId) && restId > 0 && { pullRequestRestId: restId }),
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
