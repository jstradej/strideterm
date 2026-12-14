import {
  reviewBridgePostAsGeneralSchema,
  reviewBridgeReanchorSchema,
  type GitHubInlineReviewSync,
} from "./ipc-schemas.js";
import type { GitHubManager } from "./github-manager.js";
import { GitHubReviewPublishUncertainError } from "./github-comment-publish-error.js";
import type { AppState } from "../shared/types/state.js";
import { staleAnchorError } from "../shared/review-draft-anchor.js";
import { requireReviewProvider, reviewProviderInfo, type ReviewProviderId } from "../shared/review-providers.js";
import { reviewCommentPayload } from "./review-git/comment-payload.js";
import { anchorMatchesDiffRefs, buildRangeFallbackBody } from "./gitlab-anchor.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyManager = any;

interface ReviewBridgeHandlerCtx {
  getState: () => AppState;
  azure: AnyManager;
  github: AnyManager;
  /** Required to publish drafts of a GitLab merge request. */
  gitlab?: AnyManager;
  gitea?: AnyManager;
  git: AnyManager;
  reviewBridgeStore: AnyManager;
  getPayload: () => unknown;
  broadcastState: () => void;
  refreshAzure: () => Promise<unknown>;
  refreshGitHub: () => Promise<unknown>;
  refreshGitLab?: () => Promise<unknown>;
  refreshGitea?: () => Promise<unknown>;
  refreshGit: (workspaceId?: string | null) => Promise<void>;
  /** Throws when the workspace lives in a profile other than the caller
   * window's bound slot. No-op when windowId is missing (legacy / tests). */
  assertWorkspaceInViewerProfile: (workspaceId: string, windowId: string | undefined) => void;
  /** Throws when the PR (by key, either provider) is not in the caller viewer's
   * profile. No-op when windowId is missing (desktop IPC / tests). */
  assertPrInViewerProfile: (prKey: string, windowId: string | undefined) => void;
  getViewerProfileId?: (windowId?: string) => string | null;
}

/**
 * Factory for Review Bridge API handlers (shared between Azure DevOps + GitHub).
 * Extracted from runtime-provider-handlers.js for modularity.
 */
export function createReviewBridgeHandlers(ctx: ReviewBridgeHandlerCtx) {
  const {
    getState,
    azure,
    github,
    gitlab,
    gitea,
    git,
    reviewBridgeStore,
    getPayload,
    broadcastState,
    refreshAzure,
    refreshGitHub,
    refreshGitLab,
    refreshGitea,
    refreshGit,
    assertWorkspaceInViewerProfile,
    assertPrInViewerProfile,
  } = ctx;

  const managers: Record<ReviewProviderId, AnyManager | undefined> = {
    "azure-devops": azure,
    github,
    gitlab,
    gitea,
  };
  const refreshers: Record<ReviewProviderId, (() => Promise<unknown>) | undefined> = {
    "azure-devops": refreshAzure,
    github: refreshGitHub,
    gitlab: refreshGitLab,
    gitea: refreshGitea,
  };

  /**
   * The provider that owns a PR key: the bridge store's recorded provider, else whichever manager
   * knows the PR. An unknown PR is an error; it is never assumed to be Azure DevOps.
   */
  function providerForPullRequest(prKey: string, recorded: unknown): ReviewProviderId {
    const known = reviewProviderInfo(recorded);
    if (known) return known.id;
    if (recorded) throw new Error(`Unknown review provider: ${String(recorded)}`);
    for (const [id, manager] of Object.entries(managers) as Array<[ReviewProviderId, AnyManager | undefined]>) {
      if (manager?.findSummary?.(prKey)) return id;
    }
    throw new Error(`Pull request ${prKey} is not known to any connected provider.`);
  }

  /**
   * A GitLab inline draft is pinned to a diff version (plan §5.9). The client names only the line; the SHAs
   * come from the backend's own read of the newest version, so a client-supplied SHA is never trusted. A
   * multi-line pick the API cannot anchor yet is sent as a comment on its last line with the range quoted.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function withResolvedAnchor(payload: any, windowId: string | undefined): Promise<any> {
    if (!payload?.anchor) return payload;
    const prKey = String(payload.prKey || "");
    assertPrInViewerProfile(prKey, windowId);
    const provider = providerForPullRequest(prKey, reviewBridgeStore.getPullRequestContext?.(prKey)?.provider);
    if (provider !== "gitlab") throw new Error("Only a GitLab comment carries a diff anchor.");
    if (!gitlab?.resolveInlineAnchor) throw new Error("GitLab is not available in this installation.");
    const { oldPath, newPath, side, oldLine, newLine, lineRange } = payload.anchor;
    const resolved = await gitlab.resolveInlineAnchor(prKey, { oldPath, newPath, side, oldLine, newLine, lineRange });
    if (!resolved.ok) throw new Error(resolved.message);
    if (payload.expectedGitLabDiffRefs && !anchorMatchesDiffRefs(resolved.anchor, payload.expectedGitLabDiffRefs)) {
      throw new Error("The GitLab diff changed. Refresh the merge request and select the line on the current diff.");
    }
    return {
      ...payload,
      anchor: resolved.anchor,
      ...(resolved.rangeFallback
        ? { body: buildRangeFallbackBody(String(payload.body || ""), resolved.rangeFallback) }
        : {}),
    };
  }

  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async createReviewBridgeDraftComment(payload: any, windowId?: string) {
      if (payload?.workspaceId) assertWorkspaceInViewerProfile(String(payload.workspaceId), windowId);
      assertPrInViewerProfile(String(payload?.prKey || ""), windowId);
      if (payload?.reanchor !== undefined) {
        const request = reviewBridgeReanchorSchema.parse(payload);
        await reviewBridgeStore.reanchorDraftComment(request);
      } else if (payload?.postAsGeneral !== undefined) {
        await reviewBridgeStore.postDraftAsGeneralComment(reviewBridgePostAsGeneralSchema.parse(payload));
      } else {
        await reviewBridgeStore.createDraftComment(await withResolvedAnchor(payload, windowId));
      }
      broadcastState();
      return getPayload();
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async saveReviewBridgeDraft(payload: any, windowId?: string) {
      if (payload?.workspaceId) assertWorkspaceInViewerProfile(String(payload.workspaceId), windowId);
      assertPrInViewerProfile(String(payload?.prKey || ""), windowId);
      await reviewBridgeStore.saveDraftResponse(payload);
      broadcastState();
      return getPayload();
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async queueReviewBridgeDraft(payload: any, windowId?: string) {
      if (payload?.workspaceId) assertWorkspaceInViewerProfile(String(payload.workspaceId), windowId);
      assertPrInViewerProfile(String(payload?.prKey || ""), windowId);
      await reviewBridgeStore.queueDraftResponse(payload);
      broadcastState();
      return getPayload();
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async saveAgentPrompt(payload: any) {
      reviewBridgeStore.saveAgentPrompt(payload);
      broadcastState();
      return getPayload();
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async deleteAgentPrompt(payload: any) {
      reviewBridgeStore.deleteAgentPrompt(payload.promptId);
      broadcastState();
      return getPayload();
    },
    async resetAgentPrompts() {
      reviewBridgeStore.resetAgentPrompts();
      broadcastState();
      return getPayload();
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async replyWithCodeChanges(payload: any, windowId?: string) {
      if (payload?.workspaceId) assertWorkspaceInViewerProfile(String(payload.workspaceId), windowId);
      assertPrInViewerProfile(String(payload?.prKey || ""), windowId);
      await reviewBridgeStore.replyWithCodeChanges(payload);
      broadcastState();
      return getPayload();
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async deleteReviewBridgeComment(payload: any, windowId?: string) {
      if (payload?.workspaceId) assertWorkspaceInViewerProfile(String(payload.workspaceId), windowId);
      assertPrInViewerProfile(String(payload?.prKey || ""), windowId);
      await reviewBridgeStore.deleteComment(payload);
      broadcastState();
      return getPayload();
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async deleteReviewBridgeDraft(payload: any, windowId?: string) {
      if (payload?.workspaceId) assertWorkspaceInViewerProfile(String(payload.workspaceId), windowId);
      assertPrInViewerProfile(String(payload?.prKey || ""), windowId);
      await reviewBridgeStore.deleteDraft(payload);
      broadcastState();
      return getPayload();
    },
    async syncGitHubInlineReview({ prKey, event, body, selection }: GitHubInlineReviewSync, windowId?: string) {
      assertPrInViewerProfile(prKey, windowId);
      try {
        await reviewBridgeStore.syncGitHubInlineReview(
          prKey,
          selection,
          (
            drafts: Parameters<GitHubManager["submitInlinePullRequestReview"]>[0]["drafts"],
            reservedOperationId: string,
          ) => {
            assertPrInViewerProfile(prKey, windowId);
            const viewerProfileId = ctx.getViewerProfileId?.(windowId);
            return github.submitInlinePullRequestReview({
              prKey,
              event,
              body,
              drafts,
              reservedOperationId,
              ...(viewerProfileId && { viewerProfileId }),
            });
          },
          event,
        );
        await refreshGitHub();
      } catch (error) {
        if (error instanceof GitHubReviewPublishUncertainError) {
          // Read the current review threads while retaining the reserved drafts for manual verification.
          try {
            assertPrInViewerProfile(prKey, windowId);
            await refreshGitHub();
          } catch {
            // Readback can fail independently of the already uncertain write.
          }
        }
        throw error;
      } finally {
        broadcastState();
      }
      return getPayload();
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async syncReviewBridgePullRequest(payload: any, windowId?: string) {
      const prKey = String(payload?.prKey || "").trim();
      if (!prKey) {
        throw new Error("Pull request key is required.");
      }
      // Publishing queued drafts posts comments to the PR provider — refuse a
      // prKey outside the caller viewer's profile.
      assertPrInViewerProfile(prKey, windowId);
      const prData = reviewBridgeStore.getPullRequestContext?.(prKey);
      const provider = providerForPullRequest(prKey, prData?.provider);
      const info = requireReviewProvider(provider);
      const manager = managers[provider];
      const refresh = refreshers[provider];
      if (!manager || !refresh) throw new Error(`${info.label} is not available in this installation.`);
      if (provider === "gitlab") {
        // Per-item receipts and states live in the publish journal; a failed item stays queued with its reason.
        await manager.publishReviewDrafts({ action: "queued", prKey });
        await refresh();
        broadcastState();
        return getPayload();
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await reviewBridgeStore.syncPendingDrafts(prKey, async (entry: any) => {
        const stale = staleAnchorError(entry.comment);
        if (stale) throw new Error(stale);
        const commentPayload = reviewCommentPayload(provider, prKey, entry);
        if (provider === "github") {
          assertPrInViewerProfile(prKey, windowId);
          const viewerProfileId = ctx.getViewerProfileId?.(windowId);
          return manager.addPullRequestComment({
            ...commentPayload,
            diffAnchor: entry.comment?.githubDiffAnchor,
            ...(viewerProfileId && { viewerProfileId }),
            ...(typeof entry.reservedOperationId === "string" && { reservedOperationId: entry.reservedOperationId }),
          });
        }
        await manager.addPullRequestComment(commentPayload);
        return {
          publishedAt: new Date().toISOString(),
          threadId: entry.remoteThreadId,
        };
      });
      await refresh();
      broadcastState();
      return getPayload();
    },
  };
}
