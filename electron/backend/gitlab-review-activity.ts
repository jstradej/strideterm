import {
  buildReviewActivityEvent,
  diffSignatureKeys,
  parseGitHubReviewSignature,
  seedNotifiedTimestamp,
  truncateBody,
} from "./shared/review-activity.js";
import { parseDate } from "./gitlab-utils.js";
import { type ActivityNote, type DetectDeltasOptions } from "./gitlab-manager-support.js";
import type { GitLabManager } from "./gitlab-manager.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- GitLab responses are open-ended JSON decoded by the summary builders */

/**
 * Compares a summary with its tracked state and emits events for changes made by other people (plan §5.5):
 * a new non-system note, a new head SHA, approve/unapprove or reviewer-state changes, a failing pipeline,
 * merge status, ready-from-draft and merged/closed. The first poll of a connection baselines silently.
 * Comment events are deduplicated by note id, never by timestamp alone.
 */
export function _detectGitLabReviewActivityDeltas(
  this: GitLabManager,
  { tracked, summary, internals, seedingConnection }: DetectDeltasOptions,
): {
  events: import("./shared/review-activity.js").ReviewActivityEvent[];
  lastNotifiedActivityAt: string;
} {
  const nowIso = new Date(this.now()).toISOString();
  const events: import("./shared/review-activity.js").ReviewActivityEvent[] = [];
  const myLogin = String(internals.myLogin || "").toLowerCase();
  const asSummary = summary as unknown as Parameters<typeof buildReviewActivityEvent>[0]["summary"];
  const prNumber = summary.pullRequest?.number;
  const repoName = summary.repository?.fullName;
  const label = `${repoName} !${prNumber}`;
  const seed = () => seedNotifiedTimestamp(asSummary as any, nowIso) || nowIso;

  if (seedingConnection) return { events, lastNotifiedActivityAt: seed() };

  const prevNotifiedAt = String(tracked.lastNotifiedActivityAt || "");
  const author = summary.author || {};

  if (!prevNotifiedAt) {
    if (summary.role === "reviewer" || summary.notificationInterest === "assigned") {
      const title =
        summary.pullRequest?.draft === true
          ? `New draft merge request: ${label}`
          : summary.role === "reviewer"
            ? `Review requested: ${label}`
            : `Merge request assigned to you: ${label}`;
      events.push(
        buildReviewActivityEvent({
          provider: "gitlab",
          summary: asSummary,
          kind: "pr-new",
          at: (summary.lastRemoteActivityAt as string) || nowIso,
          title,
          body: truncateBody(`${author.displayName}: ${summary.pullRequest?.title}`),
          actor: { login: author.login, displayName: author.displayName },
        }),
      );
    }
    return { events, lastNotifiedActivityAt: seed() };
  }

  // An MR that was already tracked (as author, assignee or observer) and is now one the user must review: added as
  // a reviewer later, or re-requested after the user had reviewed it. The user's own review-state change is
  // otherwise filtered out of the "review updated" event below, so this is the only place it can be noticed.
  const reviewRequested = this._reviewRequestedLater(tracked, summary, internals, myLogin);

  // Merged / closed: nothing else matters once the MR is gone.
  const state = String(summary.pullRequest?.state || "");
  if ((state === "merged" || state === "closed") && tracked.lastState === "open") {
    // The user's own merge / close is not news to them (the automation closure path is separate).
    if (internals.closedByMe !== true) {
      events.push(
        buildReviewActivityEvent({
          provider: "gitlab",
          summary: asSummary,
          kind: state === "merged" ? "pr-merged" : "pr-closed",
          at: (summary.pullRequest?.mergedAt || summary.pullRequest?.closedAt || nowIso) as string,
          title: `${state === "merged" ? "Merged" : "Closed"}: ${label}`,
          body: truncateBody(String(summary.pullRequest?.title || "")),
        }),
      );
    }
    return { events, lastNotifiedActivityAt: nowIso };
  }

  if (reviewRequested) {
    events.push(
      buildReviewActivityEvent({
        provider: "gitlab",
        summary: asSummary,
        kind: "pr-new",
        at: nowIso,
        title: `Review requested: ${label}`,
        body: truncateBody(`${author.displayName}: ${summary.pullRequest?.title}`),
        actor: { login: author.login, displayName: author.displayName },
      }),
    );
  }

  // Only a reviewer waits for "ready"; the author made the MR ready themselves.
  if (summary.role === "reviewer" && tracked.lastDraftState === "draft" && summary.draft !== true) {
    events.push(
      buildReviewActivityEvent({
        provider: "gitlab",
        summary: asSummary,
        kind: "pr-ready",
        at: nowIso,
        title: `Ready for review: ${label}`,
        body: truncateBody(String(summary.pullRequest?.title || "")),
      }),
    );
  }

  if (internals.hydrated !== false) {
    // 1) New notes from other users (system notes are excluded when the notes are collected).
    const known = new Set<string>((tracked.knownNoteIds as string[] | undefined) || []);
    const since = parseDate(prevNotifiedAt);
    const fresh = ((internals.activityNotes as ActivityNote[]) || [])
      .filter((note) => !known.has(note.id) && parseDate(note.at) > since)
      .sort((a, b) => parseDate(a.at) - parseDate(b.at));
    if (fresh.length > 0) {
      const latest = fresh[fresh.length - 1];
      events.push(
        buildReviewActivityEvent({
          provider: "gitlab",
          summary: asSummary,
          kind: "pr-new-comment",
          at: latest.at || nowIso,
          title: fresh.length > 1 ? `${fresh.length} new comments on ${label}` : `New comment on ${label}`,
          body: truncateBody(`${latest.authorName}: ${latest.body}`),
          actor: { login: latest.authorLogin, displayName: latest.authorName },
          commentTarget: {
            kind: latest.overview ? "gitlab-overview-note" : "gitlab-discussion-note",
            discussionId: latest.discussionId,
            noteId: latest.id,
          },
        }),
      );
    }

    // 2) Approve / unapprove / reviewer state by somebody else.
    if (tracked.lastReviewStateSignature && tracked.lastReviewStateSignature !== internals.reviewStateSignature) {
      const prev = parseGitHubReviewSignature(tracked.lastReviewStateSignature as string);
      const curr = parseGitHubReviewSignature(internals.reviewStateSignature as string);
      const reviewerMap = internals.reviewerMap as Map<string, any>;
      const changed = diffSignatureKeys(prev, curr, myLogin)
        .map((login) => reviewerMap.get(login))
        .filter((reviewer) => reviewer && String(reviewer.login).toLowerCase() !== myLogin);
      if (changed.length > 0) {
        const reviewer = changed[0];
        const verb =
          reviewer.state === "approved"
            ? "approved"
            : reviewer.state === "changes_requested"
              ? "requested changes"
              : reviewer.state === "commented"
                ? "reviewed"
                : "updated their review";
        events.push(
          buildReviewActivityEvent({
            provider: "gitlab",
            summary: asSummary,
            kind: "pr-vote-changed",
            at: nowIso,
            title: `Review updated on ${label}`,
            body: truncateBody(`${reviewer.displayName} ${verb}.`),
            actor: { login: reviewer.login, displayName: reviewer.displayName },
            urgency: reviewer.state === "changes_requested" ? "urgent" : "normal",
          }),
        );
      }
    }

    // 4) Pipeline newly failing: the author has to fix it.
    if (
      summary.role === "author" &&
      tracked.lastChecksSignature &&
      tracked.lastChecksSignature !== internals.checksSignature &&
      (internals.checksFailedCount as number) > 0
    ) {
      events.push(
        buildReviewActivityEvent({
          provider: "gitlab",
          summary: asSummary,
          kind: "pr-checks-failed",
          at: nowIso,
          title: `Pipeline failing on ${label}`,
          body: truncateBody(`${internals.checksFailedCount} check(s) failed.`),
          urgency: "urgent",
        }),
      );
    }
  }

  // 3) New head SHA, unless the user pushed it. The pusher is the author of GitLab's "added N commits" system
  // note; when it is not known (not hydrated, no such note) the author is assumed to have pushed themselves.
  const lastPush = internals.lastPush as
    { login: string; displayName: string; mine: boolean; at: number } | null | undefined;
  // An older push note belongs to an earlier head, not to this one.
  const push = lastPush && lastPush.at > parseDate(tracked.lastRemoteActivityAt) ? lastPush : null;
  if (
    tracked.lastHeadSha &&
    internals.headSha &&
    tracked.lastHeadSha !== internals.headSha &&
    (push ? !push.mine : summary.role !== "author")
  ) {
    events.push(
      buildReviewActivityEvent({
        provider: "gitlab",
        summary: asSummary,
        kind: "pr-source-updated",
        at: (summary.pullRequest?.updatedAt as string) || nowIso,
        title: `${label} has new commits`,
        body: push?.displayName ? `${push.displayName} pushed updates.` : "The source branch was updated.",
        actor: push ? { login: push.login, displayName: push.displayName } : null,
      }),
    );
  }

  // 5) Merge status turned bad (conflict): urgent for the author.
  if (
    summary.role === "author" &&
    tracked.lastMergeStatus &&
    tracked.lastMergeStatus !== internals.mergeStatus &&
    (internals.mergeStatus === "conflict" || summary.hasConflicts === true)
  ) {
    events.push(
      buildReviewActivityEvent({
        provider: "gitlab",
        summary: asSummary,
        kind: "pr-merge-status-changed",
        at: nowIso,
        title: `${label} needs attention`,
        body: truncateBody(`Merge status: ${internals.mergeStatus}`),
        urgency: "urgent",
      }),
    );
  }

  return { events, lastNotifiedActivityAt: events.length > 0 ? nowIso : prevNotifiedAt };
}
