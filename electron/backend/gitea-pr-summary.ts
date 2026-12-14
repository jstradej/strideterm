import type {
  GiteaComment,
  GiteaCommitStatus,
  GiteaPullRequest,
  GiteaRepository,
  GiteaReview,
  GiteaReviewComment,
} from "./gitea-api.js";
import { giteaPullRequestKey, parseGiteaRepository } from "../shared/gitea-host.js";
import type { GiteaConnection, WorkspaceState } from "../shared/types/state.js";

export function giteaRepositoryRef(hostUrl: string, repository: GiteaRepository) {
  const name = parseGiteaRepository(repository.full_name);
  if (!name || !Number.isSafeInteger(repository.id) || repository.id <= 0)
    throw new Error("Gitea returned an invalid repository.");
  return {
    id: String(repository.id),
    owner: name.owner,
    name: name.repo,
    fullName: name.fullName,
    remoteUrl: `${hostUrl}/${name.fullName}.git`,
  };
}

export function giteaChecks(statuses: GiteaCommitStatus[], incomplete = false) {
  const latest = new Map<string, GiteaCommitStatus>();
  for (const status of statuses) {
    const previous = latest.get(status.context);
    if (
      !previous ||
      String(previous.updated_at ?? "") < String(status.updated_at ?? "") ||
      (status.updated_at === previous.updated_at && (status.id ?? 0) > (previous.id ?? 0))
    )
      latest.set(status.context, status);
  }
  const items = [...latest.values()].map((status) => {
    let state: "failed" | "pending" | "succeeded" | "unknown" = "unknown";
    if (["error", "failure"].includes(status.status)) state = "failed";
    if (["pending", "waiting", "running"].includes(status.status)) state = "pending";
    if (status.status === "success") state = "succeeded";
    return {
      kind: "status",
      id: String(status.id ?? status.context),
      name: status.context,
      state,
      rawState: status.status,
      url: status.target_url,
      details: status.description,
    };
  });
  const count = (state: string) => items.filter((item) => item.state === state).length;
  const failedCount = count("failed");
  const pendingCount = count("pending");
  const passedCount = count("succeeded");
  const state = failedCount ? "failed" : pendingCount ? "pending" : passedCount ? "succeeded" : "unknown";
  return { items, failedCount, pendingCount, passedCount, state, incomplete };
}

export function giteaReviewThreads(comments: GiteaReviewComment[]) {
  const groups = new Map<string, GiteaReviewComment[]>();
  for (const comment of comments) {
    const key = JSON.stringify([comment.path, comment.commit_id, comment.position, comment.original_position]);
    const thread = groups.get(key) ?? [];
    thread.push(comment);
    groups.set(key, thread);
  }
  return [...groups.values()].map((thread) => {
    thread.sort((a, b) => a.id - b.id);
    const root = thread[0];
    const latest = thread.at(-1)!;
    const line = root.position || root.original_position || null;
    return {
      id: root.id,
      filePath: root.path,
      side: root.position ? "right" : "left",
      lineStart: line,
      lineEnd: line,
      headSha: root.commit_id,
      commentKind: "gitea-review-comment",
      status: root.resolver ? "resolved" : "active",
      publishedDate: root.created_at,
      lastUpdatedDate: latest.updated_at || latest.created_at,
      comments: thread.map((comment, index) => ({
        ...giteaThreadComment(comment),
        parentCommentId: index ? root.id : 0,
      })),
    };
  });
}

export function giteaThreadComment(comment: GiteaComment) {
  return {
    id: comment.id,
    content: comment.body,
    url: comment.html_url,
    publishedDate: comment.created_at,
    lastUpdatedDate: comment.updated_at,
    commentType: "text",
    author: {
      id: String(comment.user?.id ?? ""),
      displayName: comment.user?.full_name || comment.user?.login || "",
      uniqueName: comment.user?.login || "",
    },
  };
}

export function buildGiteaSummary(
  connection: GiteaConnection,
  pr: GiteaPullRequest,
  repository: GiteaRepository,
  options: {
    workspaces?: WorkspaceState[];
    tracked?: Record<string, unknown> | null;
    reviews?: GiteaReview[];
    checks?: ReturnType<typeof giteaChecks>;
    followed?: boolean;
  } = {},
) {
  const target = giteaRepositoryRef(connection.hostUrl, repository);
  const prKey = giteaPullRequestKey(connection.id, target.fullName, pr.number);
  const state: "open" | "closed" | "merged" = pr.merged ? "merged" : pr.state;
  const source = pr.head?.repo ? giteaRepositoryRef(connection.hostUrl, pr.head.repo) : null;
  const reviewWorkspace = options.workspaces?.find(
    (workspace) =>
      workspace.profileId === connection.profileId &&
      workspace.review?.provider === "gitea" &&
      workspace.review.prKey === prKey &&
      workspace.review.repository?.id === target.id &&
      workspace.review.pullRequest?.restId === pr.id,
  );
  const login = connection.currentUserLogin.toLowerCase();
  const requested = pr.requested_reviewers ?? [];
  const latestReviews = new Map<string, GiteaReview>();
  for (const review of options.reviews ?? []) {
    const key = review.user?.login?.toLowerCase();
    if (!key || review.dismissed || review.stale || !["APPROVED", "REQUEST_CHANGES"].includes(review.state)) continue;
    if ((latestReviews.get(key)?.id ?? 0) < review.id) latestReviews.set(key, review);
  }
  const votes = [...latestReviews.values()];
  const awaitingMyReview = requested.some((reviewer) => reviewer.login.toLowerCase() === login);
  const role =
    pr.user.login.toLowerCase() === login
      ? "author"
      : awaitingMyReview || latestReviews.has(login)
        ? "reviewer"
        : "observer";
  const webUrl = `${connection.hostUrl}/${target.fullName}/pulls/${pr.number}`;
  const lastSeenActivityAt =
    typeof options.tracked?.lastSeenActivityAt === "string" ? options.tracked.lastSeenActivityAt : null;
  const lastRemoteActivityAt = pr.updated_at || pr.created_at;
  const followed = options.followed ?? options.tracked?.followed === true;
  const commentCount = (pr.comments ?? 0) + (pr.review_comments ?? 0);
  const observedAt = options.tracked?.lastRemoteActivityAt;
  const seenCommentCount =
    typeof observedAt === "string" && lastSeenActivityAt && lastSeenActivityAt >= observedAt
      ? Number(options.tracked?.commentCount ?? commentCount)
      : Number(options.tracked?.seenCommentCount ?? commentCount);
  const hasAttention = Boolean(
    lastSeenActivityAt &&
    lastRemoteActivityAt > lastSeenActivityAt &&
    (role !== "observer" || followed || reviewWorkspace),
  );
  return {
    provider: "gitea" as const,
    prKey,
    connectionId: connection.id,
    profileId: connection.profileId,
    connectionLabel: connection.label,
    hostUrl: connection.hostUrl,
    repository: target,
    sourceRepository: source && {
      ...source,
      sameAsTarget: source.id === target.id,
      canPush: pr.head?.repo?.permissions?.push ?? null,
    },
    pullRequest: {
      id: pr.number,
      number: pr.number,
      restId: pr.id,
      title: pr.title,
      body: pr.body,
      description: pr.body,
      webUrl,
      url: webUrl,
      state,
      draft: pr.draft === true,
      headSha: pr.head?.sha || "",
      sourceCommitId: pr.head?.sha || "",
      targetCommitId: pr.base.sha || "",
      mergeBaseSha: pr.merge_base || "",
      sourceRefName: pr.head?.ref || "",
      targetRefName: pr.base.ref || "",
      createdAt: pr.created_at,
      updatedAt: lastRemoteActivityAt,
      closedAt: pr.closed_at,
      mergedAt: pr.merged_at,
      mergeable: pr.mergeable ?? null,
    },
    author: { login: pr.user.login, displayName: pr.user.full_name || pr.user.login, avatarUrl: pr.user.avatar_url },
    role,
    awaitingMyReview,
    followed,
    reviewerSummary: {
      approvedCount: votes.filter((entry) => entry.state === "APPROVED").length,
      changesRequestedCount: votes.filter((entry) => entry.state === "REQUEST_CHANGES").length,
      pendingCount: requested.length,
      requiredApprovals: null,
      reviewers: [
        ...votes.map((entry) => ({
          login: entry.user.login,
          displayName: entry.user.full_name || entry.user.login,
          state: entry.state === "APPROVED" ? "approved" : "changes_requested",
        })),
        ...requested
          .filter((entry) => !latestReviews.has(entry.login.toLowerCase()))
          .map((entry) => ({
            login: entry.login,
            displayName: entry.full_name || entry.login,
            state: "pending",
          })),
      ],
    },
    reviewWorkspaceId: reviewWorkspace?.id || "",
    existingWorkspaceId: "",
    lastSeenActivityAt,
    lastRemoteActivityAt,
    lastActivityAt: lastRemoteActivityAt,
    hasAttention,
    attentionReason: hasAttention ? "Pull request updated" : "",
    newCommentsCount: hasAttention ? Math.max(0, commentCount - seenCommentCount) : 0,
    commentCount,
    checks: options.checks ?? giteaChecks([]),
  };
}

export type GiteaPrSummary = ReturnType<typeof buildGiteaSummary>;
