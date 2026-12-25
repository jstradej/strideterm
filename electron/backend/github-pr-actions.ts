import type { GitHubManager } from "./github-manager.js";
import { gitHubWorkItemOrigin } from "../shared/github-work-item.js";
import { assertPrKeyBelongsToProvider } from "./shared/provider-utils.js";
import { createGitHubApi, GitHubHttpError } from "./github-api.js";
import { GitHubGraphQLMutationError } from "./github-http-error.js";
import { gitHubBaseRepositoryId } from "./github-review-anchor.js";
import {
  reviewPrMergeMethodSchema,
  selectReviewPrMergeMethod,
  type ReviewPrAction,
  type ReviewPrActionOptions,
  type ReviewPrActionOutcome,
  type ReviewPrActionSnapshot,
  type ReviewPrCheck,
} from "../shared/review-pr-actions.js";
import { agentMemoRead } from "./github-agent-read-memo.js";
import { matchesPinnedPullRequest } from "./github-utils.js";
import { reviewPrActionSnapshotFingerprint } from "./shared/review-pr-action-fingerprint.js";
import {
  matchesGitHubActionRevision,
  matchesGitHubSourceRepository,
  matchesGitHubPullRequest,
  gitHubPullRequestState,
  hasGitHubMergeEvidence,
  hasInconsistentGitHubMergeState,
  gitHubAutoMergeState,
  isGitHubPullRequestAuthor,
} from "./github-manager-support.js";

export async function readPullRequestActionSnapshot(
  this: GitHubManager,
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

export async function validatePullRequestReviewer(
  this: GitHubManager,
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

export async function executePullRequestAction(
  this: GitHubManager,
  {
    prKey,
    action,
    options = {},
    expectedSnapshot,
  }: {
    prKey: string;
    action: ReviewPrAction;
    options?: ReviewPrActionOptions;
    expectedSnapshot: ReviewPrActionSnapshot;
  },
): Promise<ReviewPrActionOutcome> {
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
    if (!currentConnection()) throw new Error("The GitHub connection changed while preparing the pull request action.");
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
  const readConfirmedMergeTarget = async (enqueue: boolean, deadline = AbortSignal.timeout(6000)): Promise<string> => {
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
      typeof review?.pull_request_url === "string" && review.pull_request_url.toLowerCase() === prApiUrl.toLowerCase();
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
      api.mergePullRequest(connection, token, owner, repo, number, expectedSnapshot.source.sha, mergeMethod, deadline),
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
              this.workspaceReviewerPending(isTeam ? response.requested_teams : response.requested_reviewers, reviewer)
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
