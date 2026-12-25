import type { GitHubManager } from "./github-manager.js";
import type { GitHubReactionRequest } from "../shared/github-reaction.js";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gitHubWorkItemOrigin } from "../shared/github-work-item.js";
import { randomUUID } from "node:crypto";
import type { GitHubCommentReceipt } from "./github-comment-receipt.js";
import { gitHubReviewStates, type GitHubInlineReviewReceipt } from "./github-inline-review-receipt.js";
import { assertPrKeyBelongsToProvider } from "./shared/provider-utils.js";
import { createGitHubApi, GitHubHttpError } from "./github-api.js";
import {
  GitHubCommentPublishUncertainError,
  GitHubReviewPublishUncertainError,
} from "./github-comment-publish-error.js";
import {
  gitHubDiffRevision,
  gitHubBaseRepositoryId,
  normalizeGitHubPatchFile,
  rebuildGitHubReviewAnchor,
  sameGitHubDiffIdentity,
  sameGitHubDiffRevision,
  type GitHubReviewAnchor,
} from "./github-review-anchor.js";
import { type ReviewPrActionSnapshot } from "../shared/review-pr-actions.js";
import { GITHUB_DRAFT_ANCHOR_HINT, GITHUB_DRAFTS_ANCHOR_HINT } from "../shared/review-draft-anchor.js";
import { gitHubPullRequestLockKeys } from "./github-utils.js";
import {
  type SyncConnection,
  matchesGitHubActionRevision,
  matchesGitHubSourceRepository,
  matchesReviewBranches,
  matchesGitHubPullRequest,
  hasGitHubMergeEvidence,
  isGitHubPullRequestAuthor,
} from "./github-manager-support.js";

export async function withReviewStateWrite(
  this: GitHubManager,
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

export async function setFileViewed(
  this: GitHubManager,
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

export async function setCommentReaction(
  this: GitHubManager,
  request: GitHubReactionRequest,
  viewerProfileId?: string | null,
): Promise<void> {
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

export async function setReviewThreadResolved(
  this: GitHubManager,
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

export function resolveViewerConnection(this: GitHubManager, connectionId: string, viewerProfileId?: string | null) {
  const session = this.resolveConnectionAndToken(connectionId);
  if (viewerProfileId && (session.connection.profileId || "default") !== viewerProfileId) {
    throw new Error("Cross-profile refused: the GitHub connection belongs to another profile.");
  }
  return session;
}

export function withAuthenticatedWrite<T>(
  this: GitHubManager,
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

export async function publishOnPullRequest<T>(
  this: GitHubManager,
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

export async function publishComment(
  this: GitHubManager,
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

export async function addPullRequestComment(
  this: GitHubManager,
  {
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
  },
): Promise<GitHubCommentReceipt | undefined> {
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
        files.filter((file: { filename?: string }) => file.filename === diffAnchor.path).map(normalizeGitHubPatchFile),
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
export async function submitInlinePullRequestReview(
  this: GitHubManager,
  {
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
  },
): Promise<GitHubInlineReviewReceipt> {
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
      new GitHubReviewPublishUncertainError(new Error("The GitHub review receipt did not match the confirmed review."));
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

export async function submitPullRequestReview(
  this: GitHubManager,
  {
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
  },
): Promise<unknown> {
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

export async function getPullRequestActionSnapshot(
  this: GitHubManager,
  prKey: string,
  _options: { fresh: true },
): Promise<ReviewPrActionSnapshot> {
  assertPrKeyBelongsToProvider("github", prKey);
  return this.readPullRequestActionSnapshot(prKey);
}
