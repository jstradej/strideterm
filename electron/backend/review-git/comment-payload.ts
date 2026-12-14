import { assertNever, type ReviewProviderId } from "../../shared/review-providers.js";
import { isGitLabDraftAnchor } from "../../shared/review-draft-anchor.js";

/**
 * The argument a provider manager's `addPullRequestComment` takes for one queued review-bridge draft
 * (the entry `reviewBridgeStore.syncPendingDrafts` hands to its publish callback). One place, so the
 * Review Git service and the legacy bridge sync publish identically.
 */
export function reviewCommentPayload(
  provider: ReviewProviderId,
  prKey: string,
  entry: Record<string, unknown>,
): Record<string, unknown> {
  const comment = (entry.comment || {}) as {
    filePath?: string;
    lineNumber?: number;
    lineSide?: string;
    anchor?: unknown;
    giteaRevision?: unknown;
  };
  switch (provider) {
    case "gitea":
      return {
        prKey,
        body: entry.body,
        threadId: entry.remoteThreadId,
        filePath: comment.filePath,
        lineNumber: comment.lineNumber,
        lineSide: comment.lineSide,
        revision: comment.giteaRevision,
      };
    case "github":
      return {
        prKey,
        body: entry.body,
        threadId: entry.remoteThreadId,
        filePath: comment.filePath,
        lineNumber: comment.lineNumber,
        lineSide: comment.lineSide,
      };
    case "azure-devops":
      return {
        prKey,
        content: entry.body,
        threadId: entry.remoteThreadId,
        parentCommentId: entry.parentCommentId || 0,
        filePath: comment.filePath,
        lineNumber: comment.lineNumber,
        lineSide: comment.lineSide,
      };
    case "gitlab": {
      // A GitLab discussion id is a string; a draft with one is a reply, one with a file is inline.
      const discussionId = entry.remoteThreadId == null ? "" : String(entry.remoteThreadId);
      const kind = discussionId ? "reply" : comment.filePath ? "inline" : "general";
      // An inline draft is pinned to a diff version when it is created; without that anchor the position
      // cannot be proven to match the current diff, so it is not sent (it would land on a guessed line).
      if (kind === "inline" && !isGitLabDraftAnchor(comment.anchor)) {
        throw new Error(
          `The inline comment on ${comment.filePath}${comment.lineNumber ? `:${comment.lineNumber}` : ""} has no valid GitLab anchor yet (it needs to be anchored to the current diff). Re-add it on the current diff, then publish.`,
        );
      }
      return {
        prKey,
        kind,
        body: entry.body,
        ...(kind === "inline" && comment.anchor ? { anchor: comment.anchor } : {}),
        ...(discussionId ? { discussionId } : {}),
      };
    }
    default:
      return assertNever(provider);
  }
}
