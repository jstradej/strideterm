import type { GiteaReviewRevision } from "../shared/gitea-requests.js";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { BaseProviderManager } from "./shared/base-manager.js";
import {
  createGiteaApi,
  GiteaHttpError,
  type GiteaAuditEntry,
  type GiteaRepository,
  type GiteaReviewSubmission,
} from "./gitea-api.js";
import {
  buildGiteaSummary,
  giteaChecks,
  giteaRepositoryRef,
  giteaReviewThreads,
  giteaThreadComment,
  type GiteaPrSummary,
} from "./gitea-pr-summary.js";
import {
  giteaPullRequestKey,
  giteaRepositoryFromRemote,
  giteaRepositoryInScope,
  giteaWebPath,
  parseGiteaHost,
  parseGiteaPullRequestKey,
  parseGiteaRepository,
} from "../shared/gitea-host.js";
import { REVIEW_PROVIDERS } from "../shared/review-providers.js";
import { carryOverSourceBaseline, isFullSha } from "../shared/review-source-identity.js";
import { buildReviewActivityEvent, truncateBody } from "./shared/review-activity.js";
import { connectionSecretRef } from "./shared/connection-secret.js";
import { ClientRequestError } from "./shared/client-request-error.js";
import { normalizeReviewRoot, shortPathKey, stripRefsPrefix } from "./shared/provider-utils.js";
import type { GitSnapshot } from "./shared/pr-summary-helpers.js";
import { strideDataDir } from "./default-state.js";
import type { AppState, GiteaConnection, ReviewInfo, WorkspaceState } from "../shared/types/state.js";
import type {
  ReviewPrAction,
  ReviewPrActionOptions,
  ReviewPrActionOutcome,
  ReviewPrActionSnapshot,
} from "../shared/review-pr-actions.js";
import { reviewPrActionSnapshotFingerprint } from "./shared/review-pr-action-fingerprint.js";

type ManagerOptions = ConstructorParameters<typeof BaseProviderManager>[0];
type SyncOptions = Parameters<BaseProviderManager["syncCore"]>[0];
type SyncHooks = Parameters<BaseProviderManager["syncCore"]>[1];
type SyncContext = Parameters<SyncHooks["fetchConnectionPrs"]>[2];
type Connection = GiteaConnection & Record<string, unknown>;
interface CommentCursor {
  scannedAt: string;
  count: number;
  lastId: number;
}

function readCommentCursor(value: unknown): CommentCursor | undefined {
  const cursor = value as Partial<CommentCursor> | null;
  if (
    typeof cursor?.scannedAt !== "string" ||
    !Number.isFinite(Date.parse(cursor.scannedAt)) ||
    typeof cursor.count !== "number" ||
    typeof cursor.lastId !== "number"
  )
    return undefined;
  return { scannedAt: cursor.scannedAt, count: cursor.count, lastId: cursor.lastId };
}

const provider = REVIEW_PROVIDERS.gitea;
const POLL_CONCURRENCY = 6;
const DRAFT_PREFIX = /^(?:WIP:|\[WIP\])\s*/iu;

function readyTitle(title: string): string {
  let ready = title.replace(DRAFT_PREFIX, "").trim();
  while (DRAFT_PREFIX.test(ready)) ready = ready.replace(DRAFT_PREFIX, "").trim();
  return ready;
}

export class GiteaManager extends BaseProviderManager {
  private readonly rest: ReturnType<typeof createGiteaApi>;
  private readonly options: Omit<ManagerOptions, "createApi"> & {
    connections: () => GiteaConnection[];
    wantsAutomationClosure?: SyncHooks["wantsAutomationClosure"];
    onAutomationClosure?: SyncHooks["onAutomationClosure"];
    wantsChecks?: (_summary: GiteaPrSummary) => boolean;
    onChecks?: (_summary: GiteaPrSummary, _detectedAt: string) => void;
  };
  private generation = 0;
  private readonly detailWriters = new Map<string, object>();
  /** Aggregate status baselines are process-local so a restart never replays old outcomes. */
  private readonly automationCheckStates = new Map<string, string>();
  private readonly agentGrant = new AsyncLocalStorage<() => void>();

  runAsAgent<T>(assertGrant: () => void, operation: () => Promise<T>): Promise<T> {
    assertGrant();
    return this.agentGrant.run(assertGrant, operation);
  }

  assertAgentGrant() {
    const assertGrant = this.agentGrant.getStore();
    if (!assertGrant) throw new ClientRequestError("Use the review approval flow to perform this Gitea action.", 403);
    assertGrant();
  }
  private pendingSync: { generation: number; promise: ReturnType<BaseProviderManager["syncCore"]> } | null = null;

  constructor(options: GiteaManager["options"]) {
    super({ ...options, createApi: () => ({}) });
    this.options = options;
    this.rest = createGiteaApi(this.fetchImpl, (entry) => this.recordAudit(entry));
    this.providerLabel = provider.id;
    this.parentWorkspaceKind = provider.workspaceKind;
    this.providerDisplayName = provider.label;
    this.reviewIcon = provider.icon;
    this.reviewColor = provider.color;
    this.connectionNotFoundMessage = "Gitea connection was not found or is disabled.";
    this.getDefaultReviewRoot = () => path.join(strideDataDir(), provider.reviewRootDir);
  }

  private recordAudit(entry: GiteaAuditEntry) {
    try {
      this.auditLogStore?.logEntry({
        ...entry,
        userInitiated: Boolean(this.agentGrant.getStore()) || entry.method !== "GET",
        ...(this.agentGrant.getStore() && { details: JSON.stringify({ origin: "agent" }) }),
        category: entry.method === "GET" ? "read" : "write",
        resourceType: entry.repository ? "repository" : "connection",
        summary: entry.operation,
      });
    } catch (error) {
      this.log.warn("Gitea API audit write failed", { operation: entry.operation, error });
    }
  }

  invalidateConnection(connectionId: string): void {
    this.generation++;
    this.rest.invalidateConnection(connectionId);
    for (const key of this.detailWriters.keys()) {
      if (key.startsWith(connectionId + ":")) this.detailWriters.delete(key);
    }
    this._seededConnections.delete(connectionId);
    const snapshot = this.getSnapshot();
    snapshot.connections = snapshot.connections.filter((connection) => connection.id !== connectionId);
    for (const [key, detail] of Object.entries(snapshot.pullRequests)) {
      if (detail.connectionId === connectionId) delete snapshot.pullRequests[key];
    }
    this.setSnapshot(snapshot);
  }

  override findConnection(connectionId: string): Connection | null {
    const connection = this.options.connections().find((item) => item.id === connectionId && item.enabled);
    return connection ? { ...connection, tokenRef: connectionSecretRef(connection.id) } : null;
  }

  override resolveConnectionAndToken(connectionId: string) {
    const connection = this.findConnection(connectionId);
    if (!connection) throw new ClientRequestError(this.connectionNotFoundMessage);
    const token = this.credentialStore.getSecret(connection.tokenRef);
    if (!token) throw new ClientRequestError("The Gitea access token is missing.");
    return { connection, token };
  }

  session(connectionId: string, profileId?: string) {
    const assertGrant = this.agentGrant.getStore();
    assertGrant?.();
    const { connection, token } = this.resolveConnectionAndToken(connectionId);
    if (profileId && connection.profileId !== profileId) {
      throw new ClientRequestError("This Gitea connection belongs to another profile.");
    }
    const api = this.rest.session(connection, token);
    const assertCurrent = () => {
      assertGrant?.();
      const current = this.findConnection(connection.id);
      if (
        JSON.stringify(connection) !== JSON.stringify(current) ||
        this.credentialStore.getSecret(connection.tokenRef) !== token
      ) {
        throw new ClientRequestError("The Gitea connection changed. Refresh and try again.");
      }
    };
    const repository = (name: string) => {
      if (!giteaRepositoryInScope(name, connection.repositoryFilters)) {
        throw new ClientRequestError("This repository is outside the Gitea connection's filters.");
      }
      assertCurrent();
      return api.repo(name);
    };
    return { connection, token, api, repository, assertCurrent };
  }

  async verifyConnection(hostUrl: string, token: string) {
    const api = this.rest.session({ hostUrl }, token);
    const [user, server] = await Promise.all([api.user(), api.version()]);
    if (!Number.isSafeInteger(user.id) || user.id <= 0 || !user.login || typeof server.version !== "string") {
      throw new Error("The instance did not return a valid Gitea user and server version.");
    }
    return {
      ok: true as const,
      hostUrl: api.host.hostUrl,
      userId: String(user.id),
      login: user.login,
      name: user.full_name || user.login,
      avatarUrl: user.avatar_url,
      version: server.version,
    };
  }

  resolvePull(prKey: string, profileId?: string) {
    const parsed = parseGiteaPullRequestKey(prKey);
    if (!parsed) throw new ClientRequestError("Invalid Gitea pull request key.");
    const session = this.session(parsed.connectionId, profileId);
    return { ...session, ...parsed, repo: session.repository(parsed.repository) };
  }

  resolveReference(connectionId: string, reference: string, selectedRepo?: string, profileId?: string) {
    const { api, repository } = this.session(connectionId, profileId);
    const text = reference.trim();
    const webPath = giteaWebPath(api.host, text);
    const full =
      /^(?<repository>[^/]+\/[^/]+)\/pulls\/(?<number>[1-9]\d*)$/u.exec(webPath ?? "")?.groups ??
      /^(?<repository>[^/#]+\/[^/#]+)#(?<number>[1-9]\d*)$/u.exec(text)?.groups;
    const repo = full?.repository || selectedRepo || "";
    const number = Number(full?.number ?? /^#?([1-9]\d*)$/u.exec(text)?.[1]);
    if (!parseGiteaRepository(repo) || !Number.isSafeInteger(number) || number < 1) {
      throw new ClientRequestError(
        "Enter a Gitea pull request URL, owner/repository#number, or a number with a selected repository.",
      );
    }
    repository(repo);
    return giteaPullRequestKey(connectionId, repo, number);
  }

  findConnectionForRemote(remoteUrl: string, profileId: string, connections = this.options.connections()) {
    let match: { connection: GiteaConnection; repository: string } | null = null;
    for (const connection of connections) {
      if (!connection.enabled || connection.profileId !== profileId) continue;
      const host = parseGiteaHost(connection.hostUrl);
      const repo = host && giteaRepositoryFromRemote(host, remoteUrl);
      if (!repo || !giteaRepositoryInScope(repo.fullName, connection.repositoryFilters)) continue;
      // The same SSH hostname can serve separate HTTP origins or reverse-proxy instances.
      if (match && match.connection.hostUrl !== connection.hostUrl) return null;
      match ??= { connection, repository: repo.fullName };
    }
    return match;
  }

  private matchesAuthorCheckout(summary: GiteaPrSummary, workspace: WorkspaceState, git?: GitSnapshot) {
    if (
      !git?.branch ||
      !git.remotes?.origin ||
      workspace.profileId !== summary.profileId ||
      workspace.kind !== "terminal" ||
      !workspace.cwd ||
      workspace.review?.prKey ||
      summary.role !== "author" ||
      summary.pullRequest.state !== "open" ||
      stripRefsPrefix(summary.pullRequest.sourceRefName) !== stripRefsPrefix(git.branch)
    )
      return false;
    const remote = this.findConnectionForRemote(git.remotes.origin, summary.profileId);
    return Boolean(
      remote?.connection.hostUrl === summary.hostUrl &&
      remote.repository.toLowerCase() === summary.sourceRepository?.fullName.toLowerCase(),
    );
  }

  async sync(options: SyncOptions = {}) {
    const generation = this.generation;
    if (this.pendingSync?.generation === generation) return this.pendingSync.promise;
    const connections = this.options.connections().filter((connection) => connection.enabled);
    const current = () => generation === this.generation;
    const inScope = (prKey: string) => {
      const parsed = parseGiteaPullRequestKey(prKey);
      const connection = parsed && connections.find((item) => item.id === parsed.connectionId);
      return Boolean(connection && parsed && giteaRepositoryInScope(parsed.repository, connection.repositoryFilters));
    };
    const promise = this.syncCore(
      { ...options, connections: connections.map((connection) => ({ ...connection })) },
      {
        isCurrent: current,
        keepPullRequestSummary: inScope,
        keepPullRequestDetail: (key) => inScope(key),
        wantsAutomationClosure: this.options.wantsAutomationClosure,
        onAutomationClosure: this.options.onAutomationClosure,
        createConnectionSnapshot: (connection, persisted) => ({ ...connection, ...persisted }),
        fetchConnectionPrs: (connection, _token, context) => this.pollConnection(connection.id, context, current),
        isPrResolved: (summary) => {
          const state = (summary?.pullRequest as { state?: string } | undefined)?.state;
          return state === "merged" || state === "closed";
        },
        resolveStalePr: async (workspace) => {
          const key = String(workspace.review?.prKey || "");
          if (!inScope(key)) return null;
          try {
            const summary = await this.readSummary(key, workspace.profileId, options.workspaces);
            if (
              String(workspace.review?.repository?.id || "") !== summary.repository.id ||
              workspace.review?.pullRequest?.restId !== summary.pullRequest.restId
            )
              return null;
            return summary;
          } catch (error) {
            this.log.debug("Gitea pull request status could not be refreshed", { prKey: key, error });
            return null;
          }
        },
      },
    );
    this.pendingSync = { generation, promise };
    try {
      return await promise;
    } finally {
      if (this.pendingSync?.promise === promise) this.pendingSync = null;
    }
  }

  private async pollConnection(connectionId: string, context: SyncContext, current: () => boolean) {
    const { connection, api, assertCurrent } = this.session(connectionId);
    const { items, partial } = await api.searchIssues({ state: "open", type: "pulls" });
    if (partial) this.log.warn("Gitea returned a partial pull request list", { connectionId });
    // A PR can move between pages while the inbox is being fetched.
    const keys = new Set<string>();
    for (const item of items) {
      const repo = item.repository?.full_name;
      if (repo && giteaRepositoryInScope(repo, connection.repositoryFilters))
        keys.add(giteaPullRequestKey(connection.id, repo, item.number));
    }
    const candidates = [...keys];
    const persisted = this.reviewStore.getState().trackedPullRequests ?? {};
    for (let start = 0; start < candidates.length && current(); start += POLL_CONCURRENCY) {
      assertCurrent();
      const summaries = await Promise.all(
        candidates.slice(start, start + POLL_CONCURRENCY).map(async (key) => {
          try {
            return await this.readSummary(key, connection.profileId, context.workspaces);
          } catch (error) {
            if (error instanceof GiteaHttpError && error.status === 404) return null;
            throw error;
          }
        }),
      );
      if (!current()) return;
      for (const summary of summaries) {
        if (!summary || summary.pullRequest.state !== "open") continue;
        if (!summary.reviewWorkspaceId && summary.role === "author") {
          summary.existingWorkspaceId =
            context.workspaces.find((workspace: WorkspaceState) =>
              this.matchesAuthorCheckout(summary, workspace, context.gitSnapshots[workspace.id] as GitSnapshot),
            )?.id || "";
        }
        const key = summary.prKey;
        const tracked = persisted[key];
        const previous =
          tracked?.pullRequestId === summary.pullRequest.restId && tracked.repositoryId === summary.repository.id
            ? tracked
            : undefined;
        const seeded = context.seedingConnection || !previous?.lastRemoteActivityAt;
        if (seeded && !previous?.lastSeenActivityAt) {
          summary.lastSeenActivityAt = summary.lastRemoteActivityAt;
          summary.hasAttention = false;
          summary.attentionReason = "";
          summary.newCommentsCount = 0;
        }
        if (!context.seedingConnection && previous?.awaitingMyReview !== true && summary.awaitingMyReview) {
          context.newActivityEvents.push(
            buildReviewActivityEvent({
              provider: "gitea",
              summary,
              kind: "pr-new",
              at: summary.lastRemoteActivityAt,
              title: "Gitea review requested",
              body: summary.pullRequest.title,
            }),
          );
        }
        if (
          !seeded &&
          previous?.headSha &&
          previous.headSha !== summary.pullRequest.headSha &&
          (summary.role === "reviewer" || (summary.role !== "author" && summary.followed))
        ) {
          context.newActivityEvents.push(
            buildReviewActivityEvent({
              provider: "gitea",
              summary,
              kind: "pr-source-updated",
              at: summary.lastRemoteActivityAt,
              title: "Gitea pull request updated",
              body: summary.pullRequest.title,
            }),
          );
        }
        const signature = JSON.stringify(
          summary.reviewerSummary.reviewers
            .filter(
              (reviewer) =>
                reviewer.login.toLowerCase() !== connection.currentUserLogin.toLowerCase() &&
                reviewer.state !== "pending",
            )
            .map(({ login, state }) => [login.toLowerCase(), state])
            .sort(),
        );
        const target = this.resolvePull(key, connection.profileId);
        const interested = summary.role !== "observer" || summary.followed || Boolean(summary.reviewWorkspaceId);
        if (!seeded && previous && interested) {
          const add = (kind: string, title: string, body: string, at = summary.lastRemoteActivityAt) => {
            context.newActivityEvents.push(
              buildReviewActivityEvent({
                provider: "gitea",
                summary,
                kind,
                at,
                title,
                body,
              }),
            );
          };
          if (previous.draft === true && !summary.pullRequest.draft)
            add("pr-ready", "Gitea pull request ready", summary.pullRequest.title);
          if (typeof previous.voteSignature === "string" && previous.voteSignature !== signature)
            add("pr-vote-changed", "Gitea review vote changed", summary.pullRequest.title);
        }
        let commentCursor = readCommentCursor(previous?.commentCursor);
        if (
          interested &&
          (commentCursor?.scannedAt !== summary.lastRemoteActivityAt || commentCursor.count !== summary.commentCount)
        ) {
          try {
            commentCursor = await this.observePullComments(
              target,
              summary,
              seeded ? undefined : commentCursor,
              context,
            );
          } catch (error) {
            target.assertCurrent();
            this.log.debug("Gitea comments could not be refreshed", { prKey: key, error });
          }
        }
        const watchingChecks = this.options.wantsChecks?.(summary);
        if ((watchingChecks || summary.reviewWorkspaceId) && isFullSha(summary.pullRequest.headSha)) {
          try {
            const statuses = await target.repo.statuses(summary.pullRequest.headSha);
            target.assertCurrent();
            summary.checks = giteaChecks(statuses.items, statuses.partial);
            this.options.onChecks?.(summary, new Date(this.now()).toISOString());
            // A partial status read cannot establish or advance an aggregate baseline. The process-local map
            // intentionally starts empty after app restart, so existing terminal results are baselined silently.
            if (watchingChecks && !summary.checks.incomplete) {
              const state = summary.checks.state;
              const checkKey = JSON.stringify([
                key,
                summary.repository.id,
                summary.pullRequest.restId,
                summary.pullRequest.headSha,
              ]);
              const previousState = this.automationCheckStates.get(checkKey);
              this.automationCheckStates.delete(checkKey);
              this.automationCheckStates.set(checkKey, state);
              while (this.automationCheckStates.size > 2000)
                this.automationCheckStates.delete(this.automationCheckStates.keys().next().value!);

              const terminal = state === "failed" || state === "succeeded";
              const transitioned =
                previousState !== undefined && previousState !== "unknown" && previousState !== state && terminal;
              const interested = summary.followed || (state === "failed" && summary.role === "author");
              if (!seeded && transitioned && interested) {
                const kind = state === "failed" ? "pr-checks-failed" : "pr-checks-passed";
                context.newActivityEvents.push(
                  buildReviewActivityEvent({
                    provider: "gitea",
                    summary,
                    kind,
                    at: new Date(this.now()).toISOString(),
                    title: `Checks ${state} on ${summary.repository.fullName} #${summary.pullRequest.number}`,
                    body: truncateBody(
                      `${summary.checks.failedCount} check(s) failed; ${summary.checks.passedCount} passed.`,
                    ),
                    urgency: state === "failed" ? "urgent" : "normal",
                  }),
                );
              }
            }
          } catch (error) {
            target.assertCurrent();
            this.log.debug("Gitea checks could not be refreshed", { prKey: key, error });
          }
        }
        context.visibleSummaries.push(summary);
        const detail = context.detailMap[key];
        const detailPr = detail?.pullRequest as Partial<GiteaPrSummary["pullRequest"]> | undefined;
        // Timestamps have second precision. A push or retarget may change the revision within the same second.
        context.detailMap[key] =
          detail?.lastRemoteActivityAt === summary.lastRemoteActivityAt &&
          detailPr?.restId === summary.pullRequest.restId &&
          detailPr?.headSha === summary.pullRequest.headSha &&
          detailPr?.targetCommitId === summary.pullRequest.targetCommitId
            ? {
                ...detail,
                ...summary,
                checks: summary.checks.items.length ? summary.checks : detail.checks,
              }
            : summary;
        context.trackedPullRequests[key] = {
          ...previous,
          pullRequestId: summary.pullRequest.restId,
          repositoryId: summary.repository.id,
          commentCursor,
          draft: summary.pullRequest.draft,
          followed: summary.followed,
          awaitingMyReview: summary.awaitingMyReview,
          voteSignature: signature,
          commentCount: summary.commentCount,
          seenCommentCount: summary.commentCount - summary.newCommentsCount,
          lastSeenActivityAt: summary.lastSeenActivityAt,
          lastRemoteActivityAt: summary.lastRemoteActivityAt,
          headSha: summary.pullRequest.headSha,
          reviewWorkspaceId: summary.reviewWorkspaceId,
        };
      }
    }
  }

  private async observePullComments(
    target: ReturnType<GiteaManager["resolvePull"]>,
    summary: GiteaPrSummary,
    previous: CommentCursor | undefined,
    context: SyncContext,
  ): Promise<CommentCursor> {
    const scannedAt = summary.lastRemoteActivityAt;
    const since = new Date(Date.parse(previous?.scannedAt ?? scannedAt) - 1000).toISOString();
    const timeline = await target.repo.timeline(target.number, since);
    if (timeline.partial) throw new Error("Gitea returned a partial pull request timeline.");
    target.assertCurrent();
    let lastId = previous?.lastId ?? 0;
    for (const comment of timeline.items) {
      lastId = Math.max(lastId, comment.id);
      if (
        !previous ||
        comment.id <= previous.lastId ||
        !["comment", "code", "review"].includes(comment.type) ||
        comment.user?.login?.toLowerCase() === target.connection.currentUserLogin.toLowerCase() ||
        !comment.body?.trim()
      )
        continue;
      const event = buildReviewActivityEvent({
        provider: "gitea",
        summary,
        kind: "pr-new-comment",
        at: comment.created_at,
        title: "New Gitea review comment",
        body: truncateBody(comment.body),
        // A review summary has its own review id. Its timeline entry id cannot locate the summary.
        ...(Number.isSafeInteger(comment.id) &&
        comment.id > 0 &&
        (comment.type === "comment" || comment.type === "code")
          ? {
              commentTarget: {
                kind: comment.type === "code" ? "gitea-review-comment" : "gitea-issue-comment",
                commentId: String(comment.id),
              },
            }
          : {}),
      });
      context.newActivityEvents.push({ ...event, id: `${summary.prKey}:pr-new-comment:${comment.id}` });
    }
    return { scannedAt, count: summary.commentCount, lastId };
  }

  private async pullData(prKey: string, profileId?: string) {
    return this.readPull(this.resolvePull(prKey, profileId));
  }

  private async readPull(target: ReturnType<GiteaManager["resolvePull"]>) {
    const pr = await target.repo.pull(target.number);
    const repository = pr.base?.repo;
    if (
      !repository ||
      pr.number !== target.number ||
      repository.full_name.toLowerCase() !== target.repository.toLowerCase()
    ) {
      throw new ClientRequestError("Gitea returned a different pull request repository or number.");
    }
    target.assertCurrent();
    return { ...target, pr, targetRepository: repository };
  }

  private async readSummary(prKey: string, profileId?: string, workspaces?: WorkspaceState[]) {
    const target = await this.pullData(prKey, profileId);
    const { repo, number, connection, pr, targetRepository } = target;
    const [reviews, followed] = await Promise.all([repo.reviews(number), repo.followed(number)]);
    target.assertCurrent();
    const tracked = this.reviewStore.getTrackedPullRequest(prKey);
    return buildGiteaSummary(connection, pr, targetRepository, {
      workspaces,
      tracked:
        tracked?.pullRequestId === pr.id && tracked.repositoryId === String(targetRepository.id) ? tracked : null,
      reviews: reviews.items,
      followed,
    });
  }

  async ensurePullRequestDetail(prKey: string, options: { workspaces?: WorkspaceState[]; profileId?: string } = {}) {
    const request = this.resolvePull(prKey, options.profileId);
    const key = giteaPullRequestKey(request.connection.id, request.repository, request.number);
    const owner = {};
    this.detailWriters.set(key, owner);
    try {
      return await this.loadPullRequestDetail(request, options.workspaces, key, owner);
    } finally {
      if (this.detailWriters.get(key) === owner) this.detailWriters.delete(key);
    }
  }

  private async loadPullRequestDetail(
    request: ReturnType<GiteaManager["resolvePull"]>,
    workspaces: WorkspaceState[] | undefined,
    prKey: string,
    owner: object,
  ) {
    const target = await this.readPull(request);
    const { connection, pr, targetRepository, repo, number } = target;
    const [reviews, comments, files, commits, statuses, followed] = await Promise.all([
      repo.reviews(number),
      repo.comments(number),
      repo.files(number),
      repo.commits(number),
      isFullSha(pr.head?.sha) ? repo.statuses(pr.head.sha) : { items: [], partial: false },
      repo.followed(number),
    ]);
    const inline = [];
    for (const review of reviews.items) {
      if (review.comments_count > 0) inline.push(...(await repo.reviewComments(number, review.id)));
    }
    const tracked = this.reviewStore.getTrackedPullRequest(prKey);
    const summary = buildGiteaSummary(connection, pr, targetRepository, {
      workspaces,
      tracked:
        tracked?.pullRequestId === pr.id && tracked.repositoryId === String(targetRepository.id) ? tracked : null,
      reviews: reviews.items,
      checks: giteaChecks(statuses.items, statuses.partial),
      followed,
    });
    const workspace = workspaces?.find((item) => item.id === summary.reviewWorkspaceId);
    const checkpoint =
      !files.partial && files.items.length <= 500 && isFullSha(pr.base.sha)
        ? await this.reviewFingerprints(workspace, pr.merge_base, pr.head?.sha)
        : undefined;
    const stable = await repo.pull(number);
    if (
      stable.id !== pr.id ||
      stable.head?.sha !== pr.head?.sha ||
      stable.base.sha !== pr.base.sha ||
      stable.merge_base !== pr.merge_base ||
      stable.updated_at !== pr.updated_at
    ) {
      throw new ClientRequestError("The pull request changed while details loaded. Refresh and try again.");
    }
    target.assertCurrent();
    const commentThreads = comments.items.map((item) => ({
      id: `issue-${item.id}`,
      status: "unknown",
      commentKind: "gitea-issue-comment",
      publishedDate: item.created_at,
      lastUpdatedDate: item.updated_at,
      comments: [giteaThreadComment(item)],
    }));
    const reviewNotes = reviews.items
      .filter((review) => review.body)
      .map((review) => ({
        id: `review-${review.id}`,
        status: "unknown",
        commentKind: "gitea-review-summary",
        publishedDate: review.submitted_at,
        lastUpdatedDate: review.submitted_at,
        comments: [giteaThreadComment({ ...review, created_at: review.submitted_at, updated_at: review.submitted_at })],
      }));
    const changedFiles = files.items.map((file) => ({
      path: file.filename,
      originalPath: file.previous_filename,
      previousPath: file.previous_filename || undefined,
      reviewFileFingerprint: checkpoint?.get(file.filename),
      changeType: file.status,
      additions: file.additions,
      deletions: file.deletions,
    }));
    const detail = {
      ...summary,
      contentVersion: pr.content_version,
      giteaCheckpointComplete:
        Boolean(checkpoint) &&
        changedFiles.every((file) => file.reviewFileFingerprint) &&
        new Set(changedFiles.map((file) => file.path)).size === changedFiles.length &&
        pr.changed_files === changedFiles.length &&
        checkpoint?.size === changedFiles.length,
      giteaRevision:
        isFullSha(pr.head?.sha) && isFullSha(pr.base.sha)
          ? {
              headSha: pr.head.sha,
              baseSha: pr.base.sha,
              pullRequestId: pr.id,
            }
          : undefined,
      changedFiles,
      threads: [...giteaReviewThreads(inline), ...commentThreads, ...reviewNotes],
      threadsPartial: reviews.partial || comments.partial,
      diffPartial: files.partial,
      commits: commits.items.map((commit) => ({
        id: commit.sha,
        sha: commit.sha,
        message: commit.commit.message,
        author: commit.commit.author.name,
        date: commit.commit.author.date,
        url: commit.html_url,
      })),
    };
    if (this.detailWriters.get(prKey) !== owner) return detail;
    if (!detail.threadsPartial && !detail.diffPartial) await this.reviewBridgeStore?.syncPullRequest?.(detail);
    target.assertCurrent();
    if (this.detailWriters.get(prKey) !== owner) return detail;
    this.snapshot.pullRequests[detail.prKey] = detail;
    this.emitUpdated();
    return detail;
  }

  private async reviewFingerprints(workspace?: WorkspaceState, mergeBase?: string, head?: string) {
    const root = workspace?.review?.checkout?.rootPath || workspace?.cwd;
    if (!root || !isFullSha(mergeBase) || !isFullSha(head)) return undefined;
    const names = new Map<string, string>();
    try {
      const { stdout } = await this.runGit(root, [
        "diff",
        "--raw",
        "--no-abbrev",
        "--find-renames",
        "-z",
        mergeBase,
        head,
        "--",
      ]);
      const records = stdout.split("\0");
      for (let index = 0; index < records.length - 1; index++) {
        const metadata = records[index];
        const previousPath = records[++index];
        const renamed = / [RC]\d+$/u.test(metadata);
        const filePath = renamed ? records[++index] : previousPath;
        if (!metadata?.startsWith(":") || !previousPath || !filePath || names.has(filePath)) return undefined;
        names.set(
          filePath,
          createHash("sha256")
            .update(JSON.stringify([metadata, previousPath, filePath]))
            .digest("hex"),
        );
      }
      return names;
    } catch {
      // The local worktree can lag the remote. Leave checkpoints unavailable until both revisions are present.
      return undefined;
    }
  }

  async getPullRequestStatus(
    prKey: string,
    options: { callerProfileId?: string; repositoryId?: string; pullRequestId?: string } = {},
  ) {
    const { pr, targetRepository } = await this.pullData(prKey, options.callerProfileId);
    if (
      (options.repositoryId && options.repositoryId !== String(targetRepository.id)) ||
      (options.pullRequestId && options.pullRequestId !== String(pr.id))
    ) {
      throw new ClientRequestError("The Gitea pull request or repository was replaced.");
    }
    return {
      status: pr.merged ? "merged" : pr.state === "open" ? "active" : pr.state,
      lastMergeSourceCommitId: pr.head?.sha || "",
    };
  }

  async listRepositories(connectionId: string, profileId: string, search = "") {
    const target = this.session(connectionId, profileId);
    const { items, partial } = await target.api.repositories();
    target.assertCurrent();
    const query = search.trim().toLowerCase();
    return {
      partial,
      repositories: items
        .filter(
          (repo) =>
            giteaRepositoryInScope(repo.full_name, target.connection.repositoryFilters) &&
            (!query || repo.full_name.toLowerCase().includes(query)),
        )
        .map((repo) => ({
          ...giteaRepositoryRef(target.connection.hostUrl, repo),
          defaultBranch: repo.default_branch,
          empty: repo.empty === true,
          canPush: repo.permissions?.push ?? null,
          hasActions: repo.has_actions === true,
          hasIssues: repo.has_issues === true,
          hasProjects: repo.has_projects === true,
          webUrl: `${target.connection.hostUrl}/${repo.full_name}`,
        })),
    };
  }

  async openQuickFix(options: {
    state: AppState;
    connectionId: string;
    repository: string;
    baseBranch: string;
    newBranchName: string;
    callerProfileId: string;
    initialCommit?: boolean;
    issueNumber?: number;
    assertCurrent?: () => void;
  }) {
    const target = this.session(options.connectionId, options.callerProfileId);
    const repo = target.repository(options.repository);
    const repository = await repo.get();
    if (
      repository.full_name.toLowerCase() !== options.repository.toLowerCase() ||
      repository.permissions?.push !== true
    ) {
      throw new ClientRequestError("Choose a Gitea repository you can push to.");
    }
    const issue = options.issueNumber && (await repo.issue(options.issueNumber));
    if (issue && (issue.pull_request || issue.number !== options.issueNumber)) {
      throw new ClientRequestError("Choose a Gitea issue to develop.");
    }
    const ref = giteaRepositoryRef(target.connection.hostUrl, repository);
    return this.openQuickFixWorkspaceCore(options, {
      prepareQuickFixCheckout: async ({ connection, token, reviewRoot, baseBranch, newBranchName }) => {
        target.assertCurrent();
        options.assertCurrent?.();
        await this.runGit(process.cwd(), ["check-ref-format", `refs/heads/${baseBranch}`]);
        await this.runGit(process.cwd(), ["check-ref-format", "--branch", newBranchName]);
        const login = target.connection.currentUserLogin;
        return this.prepareQuickFixCheckout({
          connection,
          token,
          login,
          reviewRoot,
          baseBranch,
          newBranchName,
          repoPathSegment: shortPathKey(ref.fullName, "repository"),
          remoteUrl: ref.remoteUrl,
          refuseExistingWorktree: true,
          initialCommit: options.initialCommit,
          ensureCacheRepo: () =>
            this.ensureCacheRepoAt({
              filterBlobs: false,
              connectionId: connection.id,
              repoIdentifier: `${target.connection.hostUrl}/${ref.id}`,
              repoLabel: ref.fullName,
              remoteUrl: ref.remoteUrl,
              reviewRoot,
              token,
              login,
            }),
        });
      },
      buildQuickFixMetadata: ({ checkout, parentWorkspaceId }) => ({
        review: {
          provider: "gitea",
          prKey: "",
          connectionId: options.connectionId,
          hostUrl: target.connection.hostUrl,
          parentWorkspaceId,
          repository: ref,
          pullRequest: null,
          role: "author",
          checkout: { ...checkout, mode: "managed-worktree" },
        },
        ...(issue && {
          giteaIssue: {
            connectionId: options.connectionId,
            repository: ref.fullName,
            number: issue.number,
            title: issue.title,
            url: `${target.connection.hostUrl}/${ref.fullName}/issues/${issue.number}`,
          },
        }),
        quickfix: {
          provider: "gitea",
          connectionId: options.connectionId,
          parentWorkspaceId,
          repositoryId: ref.id,
          repositoryName: ref.fullName,
          remoteUrl: ref.remoteUrl,
          baseBranch: options.baseBranch,
          branchName: options.newBranchName,
          initialCommit: options.initialCommit === true,
        },
      }),
    });
  }

  async createPullForBranch(input: {
    connectionId: string;
    repository: string;
    profileId: string;
    sourceBranch: string;
    targetBranch: string;
    title: string;
    body: string;
    draft?: boolean;
  }) {
    const target = this.session(input.connectionId, input.profileId);
    const repo = target.repository(input.repository);
    const preexisting = (await repo.pulls()).items.find(
      (pull) =>
        pull.head?.ref === input.sourceBranch &&
        pull.base.ref === input.targetBranch &&
        pull.head.repo_id === pull.base.repo_id,
    );
    target.assertCurrent();
    const title = input.draft && !DRAFT_PREFIX.test(input.title) ? `WIP: ${input.title}` : input.title;
    if (!preexisting && title.length > 255) {
      throw new ClientRequestError("Shorten the pull request title to leave room for the Gitea draft prefix.");
    }
    const pr =
      preexisting ??
      (await repo.createPull({
        head: input.sourceBranch,
        base: input.targetBranch,
        title,
        body: input.body,
      }));
    const repository: GiteaRepository | null = pr.base?.repo;
    if (
      !repository ||
      pr.head?.ref !== input.sourceBranch ||
      pr.base.ref !== input.targetBranch ||
      pr.head.repo_id !== pr.base.repo_id ||
      repository.full_name.toLowerCase() !== input.repository.toLowerCase()
    ) {
      throw new Error("Gitea returned an unexpected pull request. Open the repository to verify the result.");
    }
    target.assertCurrent();
    return buildGiteaSummary(target.connection, pr, repository);
  }

  async openReviewWorkspace(options: {
    state: AppState;
    prKey: string;
    workspaceId?: string;
    callerProfileId?: string;
    isolated?: boolean;
    forceReview?: boolean;
  }) {
    const target = this.resolvePull(options.prKey, options.callerProfileId);
    const selected = options.workspaceId
      ? options.state.workspaces.find(
          (workspace) => workspace.id === options.workspaceId && workspace.profileId === target.connection.profileId,
        )
      : undefined;
    if (options.workspaceId && (!selected || (selected.review?.prKey && selected.review.prKey !== options.prKey)))
      throw new ClientRequestError("Choose a workspace in this profile for the Gitea pull request.");
    if (options.workspaceId && options.isolated)
      throw new ClientRequestError("An isolated Gitea review must use a new workspace.");
    return this.openReviewWorkspaceCore(options, {
      ensurePullRequestDetail: async (key, context) => {
        const detail = await this.ensurePullRequestDetail(key, { ...context, profileId: options.callerProfileId });
        const linked = context.workspaces.filter(
          (workspace: WorkspaceState) =>
            workspace.profileId === target.connection.profileId &&
            workspace.review?.prKey === key &&
            (options.workspaceId ? workspace.id === options.workspaceId : !options.isolated),
        );
        if (
          linked.some(
            (workspace: WorkspaceState) =>
              String(workspace.review?.repository?.id) !== detail.repository.id ||
              workspace.review?.pullRequest?.restId !== detail.pullRequest.restId,
          )
        ) {
          throw new ClientRequestError("A workspace references an earlier Gitea pull request with this number.");
        }
        if (selected && !selected.review?.prKey) {
          const invalidCheckout = () =>
            new ClientRequestError(
              "The chosen workspace no longer checks out the source branch of this Gitea pull request.",
            );
          if (selected.kind !== "terminal" || !selected.cwd || options.forceReview) throw invalidCheckout();
          const git = await Promise.all([
            this.runGit(selected.cwd, ["symbolic-ref", "--short", "HEAD"]),
            this.runGit(selected.cwd, ["remote", "get-url", "origin"]),
          ]).catch(() => {
            throw invalidCheckout();
          });
          if (
            !this.matchesAuthorCheckout(detail, selected, {
              branch: git[0].stdout.trim(),
              remotes: { origin: git[1].stdout.trim() },
            })
          )
            throw invalidCheckout();
          target.assertCurrent();
        }
        return detail;
      },
      prepareManagedReviewCheckout: async ({ summary, connection, token, reviewRoot, isolatedId }) => {
        target.assertCurrent();
        return this.checkout(summary as GiteaPrSummary, connection as Connection, token, reviewRoot, isolatedId);
      },
      buildReviewMetadata: (summary: GiteaPrSummary, checkout, extra) => this.reviewMetadata(summary, checkout, extra),
      formatPrLabel: (summary: GiteaPrSummary) => `${summary.repository.fullName} #${summary.pullRequest.number}`,
      findWorkspaceForPullRequest: (workspaces, key) =>
        workspaces.find(
          (workspace: WorkspaceState) => workspace.review?.provider === "gitea" && workspace.review.prKey === key,
        ),
    });
  }

  reviewMetadata(
    summary: GiteaPrSummary,
    checkout: ReviewInfo["checkout"],
    extra: {
      parentWorkspaceId?: string;
      previousReview?: Partial<ReviewInfo> | null;
    },
  ) {
    const review = {
      provider: "gitea" as const,
      prKey: summary.prKey,
      connectionId: summary.connectionId,
      hostUrl: summary.hostUrl,
      parentWorkspaceId: extra.parentWorkspaceId || "",
      repository: summary.repository,
      sourceRepository: summary.sourceRepository,
      pullRequest: summary.pullRequest,
      role: summary.role,
      checkout,
    };
    const baseline = carryOverSourceBaseline(extra.previousReview, review as unknown as Partial<ReviewInfo>);
    return baseline ? { ...review, sourceBaselineSha: baseline } : review;
  }

  private async checkout(
    summary: GiteaPrSummary,
    connection: Connection,
    token: string,
    root: string,
    isolatedId?: string,
  ) {
    const reviewRoot = normalizeReviewRoot(root, this.getDefaultReviewRoot());
    const { number, targetRefName, headSha } = summary.pullRequest;
    if (!isFullSha(headSha)) throw new Error("Gitea did not report a pull request head to check out.");
    const suffix = isolatedId ? `-${isolatedId}` : "";
    const login = connection.currentUserLogin;
    const remoteUrl = summary.repository.remoteUrl;
    const cacheRepoPath = await this.ensureCacheRepoAt({
      filterBlobs: false,
      connectionId: connection.id,
      repoIdentifier: `${connection.hostUrl}/${summary.repository.id}`,
      repoLabel: summary.repository.fullName,
      reviewRoot,
      remoteUrl,
      token,
      login,
    });
    await this.runGit(cacheRepoPath, ["check-ref-format", `refs/heads/${targetRefName}`]);
    const rootPath = path.join(
      reviewRoot,
      "reviews",
      shortPathKey(connection.id, "connection"),
      `pr-${summary.repository.id}-${number}${suffix}`,
    );
    const sourceRef = `refs/remotes/origin/pull/${number}/head`;
    await this.ensureManagedWorktree({
      cacheRepoPath,
      worktreePath: rootPath,
      localBranch: `pr-${number}${suffix}`,
      sourceBranch: summary.pullRequest.sourceRefName,
      sourceRef,
      expectedSourceSha: headSha,
      fetchRefspecs: [
        `+refs/pull/${number}/head:${sourceRef}`,
        `+refs/heads/${targetRefName}:refs/remotes/origin/${targetRefName}`,
      ],
      remoteUrl,
      login,
      token,
    });
    return { mode: "managed-worktree", rootPath, cacheRepoPath };
  }

  async addPullRequestComment(input: {
    prKey: string;
    body: string;
    threadId?: string | number | null;
    filePath?: string;
    lineNumber?: number;
    lineSide?: string;
    revision?: GiteaReviewRevision;
    callerProfileId?: string;
  }) {
    const target = await this.pullData(input.prKey, input.callerProfileId);
    const { pr, repo, number } = target;
    const body = input.body.trim();
    if (!body) throw new ClientRequestError("Write a comment before posting it.");
    let file = input.filePath;
    let line = input.lineNumber;
    let side = input.lineSide;
    let verifiedInlineThread = false;
    if (input.threadId != null && /^\d+$/u.test(String(input.threadId))) {
      const review = (
        await this.ensurePullRequestDetail(input.prKey, { profileId: input.callerProfileId })
      ).threads.find((entry) => entry.id === Number(input.threadId));
      if (!review || !("filePath" in review) || review.headSha !== pr.head?.sha) {
        throw new ClientRequestError("This inline thread is outside the current Gitea revision.");
      }
      file = review.filePath;
      line = review.lineStart ?? undefined;
      side = review.side;
      verifiedInlineThread = true;
    }
    target.assertCurrent();
    if (!file && line == null) return repo.comment(number, body);
    if (
      !file ||
      !line ||
      !Number.isSafeInteger(line) ||
      line < 1 ||
      !isFullSha(pr.head?.sha) ||
      (!verifiedInlineThread &&
        (!input.revision ||
          input.revision.headSha !== pr.head.sha ||
          input.revision.baseSha !== pr.base.sha ||
          input.revision.pullRequestId !== pr.id))
    ) {
      throw new ClientRequestError("Choose a line on the current Gitea diff before posting this comment.");
    }
    const old = side === "left" || side === "old";
    return repo.review(number, {
      event: "COMMENT",
      body: "",
      commit_id: pr.head.sha,
      comments: [{ path: file, body, old_position: old ? line : 0, new_position: old ? 0 : line }],
    });
  }

  async editPullRequest(input: {
    prKey: string;
    revision: GiteaReviewRevision;
    contentVersion: number;
    expectedTitle?: string;
    title?: string;
    body?: string;
    callerProfileId?: string;
  }) {
    const { pr, repo, number, assertCurrent } = await this.pullData(input.prKey, input.callerProfileId);
    if (
      pr.id !== input.revision.pullRequestId ||
      pr.head?.sha !== input.revision.headSha ||
      pr.base.sha !== input.revision.baseSha ||
      (input.expectedTitle !== undefined && input.expectedTitle !== pr.title) ||
      pr.content_version !== input.contentVersion
    ) {
      throw new ClientRequestError("The Gitea pull request changed. Read it again before editing.");
    }
    if (pr.merged) throw new ClientRequestError("Gitea already merged this pull request.");
    assertCurrent();
    const result = await repo.editPull(number, {
      title: input.title,
      body: input.body,
      content_version: input.contentVersion,
    });
    assertCurrent();
    return { title: result.title, body: result.body, contentVersion: result.content_version };
  }

  async submitReview(input: {
    prKey: string;
    event: GiteaReviewSubmission["event"];
    body: string;
    headSha: string;
    callerProfileId?: string;
  }) {
    const { repo, pr, number, assertCurrent } = await this.pullData(input.prKey, input.callerProfileId);
    if (pr.state !== "open" || !isFullSha(input.headSha) || pr.head?.sha !== input.headSha) {
      throw new ClientRequestError("The Gitea pull request changed. Review the current revision before submitting.");
    }
    assertCurrent();
    return repo.review(number, { event: input.event, body: input.body, commit_id: input.headSha });
  }

  async getPullRequestActionSnapshot(
    prKey: string,
    _options: { fresh: true },
    viewer: { callerProfileId?: string } = {},
  ): Promise<ReviewPrActionSnapshot> {
    const { connection, pr, targetRepository, repo, number, assertCurrent } = await this.pullData(
      prKey,
      viewer.callerProfileId,
    );
    const [reviews, statuses] = await Promise.all([
      repo.reviews(number),
      isFullSha(pr.head?.sha) ? repo.statuses(pr.head.sha) : { items: [] },
    ]);
    assertCurrent();
    const summary = buildGiteaSummary(connection, pr, targetRepository, {
      reviews: reviews.items,
      checks: giteaChecks(statuses.items),
    });
    const { pullRequest, sourceRepository, checks } = summary;
    const allowed: ReviewPrActionOptions["mergeMethod"][] = [];
    if (targetRepository.allow_merge_commits) allowed.push("merge");
    if (targetRepository.allow_squash_merge) allowed.push("squash");
    if (targetRepository.allow_rebase) allowed.push("rebase");
    const methods = allowed.filter((method): method is NonNullable<typeof method> => Boolean(method));
    const supportedActions: ReviewPrAction[] = [];
    const writable = targetRepository.permissions?.push === true;
    const isAuthor = summary.role === "author";
    if (pullRequest.state === "open") {
      if (writable || isAuthor) {
        supportedActions.push("close");
        if (pr.draft && DRAFT_PREFIX.test(pr.title) && readyTitle(pr.title)) supportedActions.push("set_ready");
        if (!pr.draft && pr.title.length <= 250 && !DRAFT_PREFIX.test(pr.title)) supportedActions.push("set_draft");
      }
      if (!isAuthor && writable) supportedActions.push("approve");
      if (writable && methods.length) supportedActions.push("merge");
    }
    if (pullRequest.state === "closed" && (writable || isAuthor)) supportedActions.push("reopen");
    return {
      provider: "gitea",
      prKey,
      connectionId: connection.id,
      repository: summary.repository.fullName,
      number,
      providerResourceId: String(pr.id),
      url: pullRequest.webUrl,
      title: pr.title,
      state: pullRequest.state,
      isDraft: pullRequest.draft,
      autoMerge: null,
      source: {
        repository: sourceRepository?.fullName ?? "",
        repositoryId: pr.head?.repo_id,
        branch: pullRequest.sourceRefName,
        sha: pullRequest.headSha,
      },
      target: {
        repository: summary.repository.fullName,
        repositoryId: targetRepository.id,
        branch: pullRequest.targetRefName,
        sha: pullRequest.targetCommitId,
      },
      checks: {
        state: checks.failedCount
          ? "failure"
          : checks.pendingCount
            ? "pending"
            : checks.passedCount
              ? "success"
              : "unknown",
        total: checks.items.length,
        successful: checks.passedCount,
        failed: checks.failedCount,
        pending: checks.pendingCount,
        items: checks.items.map((item) => ({
          name: item.name,
          state: item.state === "failed" ? "failure" : item.state === "succeeded" ? "success" : item.state,
          kind: item.kind,
          url: item.url,
          details: item.details,
        })),
      },
      mergeReadiness: { state: pr.draft || pr.mergeable === false ? "blocked" : pr.mergeable ? "ready" : "unknown" },
      mergeMethods: { allowed: methods, viewerDefault: methods[0] },
      review: {
        approvals: summary.reviewerSummary.approvedCount,
        changesRequested: summary.reviewerSummary.changesRequestedCount,
        requiredApprovals: null,
      },
      supportedActions,
    };
  }

  async executePullRequestAction(input: {
    prKey: string;
    action: ReviewPrAction;
    options?: ReviewPrActionOptions;
    expectedSnapshot: ReviewPrActionSnapshot;
    callerProfileId?: string;
  }): Promise<ReviewPrActionOutcome> {
    const target = this.resolvePull(input.prKey, input.callerProfileId);
    const snapshot = await this.getPullRequestActionSnapshot(input.prKey, { fresh: true }, input);
    if (reviewPrActionSnapshotFingerprint(snapshot) !== reviewPrActionSnapshotFingerprint(input.expectedSnapshot)) {
      throw new ClientRequestError("The Gitea pull request changed. Refresh and prepare a new action.");
    }
    if (!snapshot.supportedActions.includes(input.action))
      throw new ClientRequestError("Gitea does not offer that pull request action.");
    target.assertCurrent();
    const { repo, number } = target;
    if (input.action === "merge") {
      const method = input.options?.mergeMethod ?? snapshot.mergeMethods?.viewerDefault;
      if (
        !method ||
        !snapshot.mergeMethods?.allowed.includes(method) ||
        snapshot.mergeReadiness.state !== "ready" ||
        !isFullSha(snapshot.source.sha)
      )
        throw new ClientRequestError("Gitea has not confirmed that this revision is ready to merge.");
      await repo.merge(number, method, snapshot.source.sha);
      if (!(await repo.pull(number)).merged) throw new Error("Gitea did not confirm the merge.");
    } else if (input.action === "approve") {
      await this.submitReview({ ...input, event: "APPROVED", body: "", headSha: snapshot.source.sha });
    } else if (input.action === "set_draft" || input.action === "set_ready") {
      const draft = input.action === "set_draft";
      const result = await repo.editPull(number, {
        title: draft ? `WIP: ${snapshot.title}` : readyTitle(snapshot.title),
      });
      if ((result.draft === true) !== draft) {
        return {
          provider: "gitea",
          prKey: input.prKey,
          action: input.action,
          status: "failed",
          message: "Gitea updated the title but kept the draft state. Check the instance’s draft title prefixes.",
        };
      }
    } else if (input.action === "close" || input.action === "reopen") {
      await repo.editPull(number, { state: input.action === "reopen" ? "open" : "closed" });
    } else {
      throw new ClientRequestError("Gitea does not offer that pull request action.");
    }
    return {
      provider: "gitea",
      prKey: input.prKey,
      action: input.action,
      status: "completed",
      message: "Gitea applied the pull request action.",
    };
  }
}
