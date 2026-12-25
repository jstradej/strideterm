import type { GitHubManager } from "./github-manager.js";
import { githubWorkItemRepository } from "../shared/github-work-item.js";
import { createGitHubApi, GitHubHttpError } from "./github-api.js";
import {
  gitHubDiffRevision,
  gitHubBaseRepositoryId,
  sameGitHubDiffIdentity,
  sameGitHubDiffRevision,
  type GitHubDiffSnapshot,
} from "./github-review-anchor.js";
import { buildCheckSummary, buildPullRequestSummary } from "./github-pr-summary.js";
import { buildReviewActivityEvent, truncateBody } from "./shared/review-activity.js";
import {
  createPullRequestKey,
  createConnectionSnapshot,
  exactGitHubRestId,
  matchesPinnedPullRequest,
  matchesPinnedGitHubRepositories,
} from "./github-utils.js";
import {
  type SyncConnection,
  type SyncWorkspace,
  type SyncOptions,
  GITHUB_NAME_SEGMENT,
  inboxHydrationLimit,
  inboxHydrationConcurrency,
  inboxReviewPriorityLimit,
  staleReviewProbeLimit,
  followedCheckPollLimit,
  followedCheckState,
  followedReviewerRequests,
  type FollowedGitHubPullRequest,
  matchesGitHubPullRequest,
  matchesWorkspacePullRequestIdentity,
  matchesFollowedPullRequestSummary,
  getWorkspacePullRequestIdentities,
  gitHubPullRequestState,
  matchesFollowedGitHubScope,
  githubConnectionScopeFingerprint,
  matchesStoredGitHubDeniedScope,
} from "./github-manager-support.js";

export function logRateLimit(
  this: GitHubManager,
  account: { id: string; label?: string },
  error: GitHubHttpError,
): void {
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

export async function sync(
  this: GitHubManager,
  { connections = [], workspaces = [], gitSnapshots = {}, activeProfileId = "default" }: SyncOptions = {},
): Promise<Record<string, unknown>> {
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
          if (error instanceof GitHubHttpError && (error.status === 401 || (error.status === 403 && !error.cooldown))) {
            const belongsToAccount = (entry: unknown, key?: string) => this.belongsToConnection(account.id, entry, key);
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
export async function _fetchGitHubConnectionPrs(
  this: GitHubManager,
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
        api.listReviews(connection, token, prOwner, prRepo, pullNumber).catch((error: unknown) => fallback(error, [])),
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
              .catch((error: unknown) => (error instanceof GitHubHttpError && error.status === 401 ? error : undefined))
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
export async function _resolveStaleGitHubPr(
  this: GitHubManager,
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
