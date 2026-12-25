import type { GitHubManager } from "./github-manager.js";
import {
  githubCommitShaSchema,
  type GitHubReviewHistoryRequest,
  type GitHubReviewHistoryResult,
} from "../shared/github-review-history.js";
import { assertPrKeyBelongsToProvider } from "./shared/provider-utils.js";
import { createGitHubApi, GitHubHttpError } from "./github-api.js";
import type { GitHubThreadReply } from "./github-review-threads.js";
import {
  gitHubDiffRevision,
  gitHubBaseRepositoryId,
  normalizeGitHubPatchFile,
  sameGitHubDiffRevision,
  type GitHubDiffRevision,
} from "./github-review-anchor.js";
import { ownedReviewWorkspaceId } from "./shared/base-manager.js";
import { agentMemoRead } from "./github-agent-read-memo.js";
import { buildCheckSummary, findWorkspaceForPullRequest } from "./github-pr-summary.js";
import {
  stripRefsPrefix,
  sameGitHubPullRequestKey,
  matchesPinnedPullRequest,
  matchesPinnedGitHubRepositories,
} from "./github-utils.js";
import {
  type SyncWorkspace,
  matchesGitHubSourceRepository,
  matchesReviewBranches,
  matchesGitHubPullRequest,
} from "./github-manager-support.js";

// ---------------------------------------------------------------------------
// Mark PR as seen
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// PR detail enrichment (checks, files)
// ---------------------------------------------------------------------------

export async function readReviewMergeBase(
  this: GitHubManager,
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

export async function ensurePullRequestDetail(
  this: GitHubManager,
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
      current && typeof beforePr?.node_id === "string" && Array.isArray(currentRec.threads) && currentRec.threads.length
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

export async function getReviewHistory(
  this: GitHubManager,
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

export async function getCheckDetail(
  this: GitHubManager,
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
        sourceRepositoryName: typeof head?.repo?.full_name === "string" ? head.repo.full_name.toLowerCase() : undefined,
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
