import { buildPullRequestSummary } from "./azure-devops-pr-summary.js";
import { isAzureCommentByCurrentUser } from "./azure-comment-identity.js";
import {
  buildReviewActivityEvent,
  diffSignatureKeys,
  filterNewComments,
  parseAzureVoteSignature,
  seedNotifiedTimestamp,
  truncateBody,
} from "./shared/review-activity.js";
import {
  identityMatches,
  createPullRequestKey,
  parseDate,
  buildCheckSummary,
  createConnectionSnapshot,
} from "./azure-devops-utils.js";
import {
  azurePullRequestConcernsMe,
  carryOverCodeSnippets,
  type AzureConnection,
  type AzureProject,
  type AzurePrSummary,
  type AzureComment,
  type TrackedPullRequest,
  type ReviewWorkspace,
} from "./azure-devops-manager-support.js";
import type { AzureDevOpsManager } from "./azure-devops-manager.js";

export async function sync(
  this: AzureDevOpsManager,
  {
    connections = [] as AzureConnection[],
    workspaces = [] as ReviewWorkspace[],
    gitSnapshots = {} as Record<string, unknown>,
    activeProfileId = "default",
  } = {},
) {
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
export async function _fetchAzureConnectionPrs(
  this: AzureDevOpsManager,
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
            this.azureApi.listPullRequestStatuses(connection, token, project.name, pr.repository.id, pr.pullRequestId),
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
export async function _resolveStaleAzurePr(
  this: AzureDevOpsManager,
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
export function _detectAzureReviewActivityDeltas(
  this: AzureDevOpsManager,
  {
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
  },
): { events: import("./shared/review-activity.js").ReviewActivityEvent[]; lastNotifiedActivityAt: string | null } {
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
