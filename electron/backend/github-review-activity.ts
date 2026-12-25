import type { GitHubManager } from "./github-manager.js";
import {
  buildReviewActivityEvent,
  diffSignatureKeys,
  filterNewComments,
  parseGitHubReviewSignature,
  seedNotifiedTimestamp,
  truncateBody,
} from "./shared/review-activity.js";
import { parseDate } from "./github-utils.js";
import { type DetectDeltasOptions } from "./github-manager-support.js";

/**
 * Compare a PR summary against its tracked state and emit review-activity
 * events for changes caused by people other than the current user.
 *
 * Mirror of AzureDevOpsManager._detectAzureReviewActivityDeltas — same
 * contract, GitHub-specific identity and vote logic.
 */
export function _detectGitHubReviewActivityDeltas(
  this: GitHubManager,
  { tracked, summary, internals, seedingConnection, followed, followedChecks }: DetectDeltasOptions,
): {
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
      parseDate(a.comment.updated_at || a.comment.created_at) - parseDate(b.comment.updated_at || b.comment.created_at),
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
