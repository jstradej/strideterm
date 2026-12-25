import { computed, ref, watch } from "vue";
import { userFacingMessage } from "../../../lib/error-message.js";
import { readableGitHubFailure } from "../../../lib/github-failure.js";
import { gitlabRecoverableReview, type GitLabPublishOperationView } from "./gitlabReview.js";
import { type ReviewBridgeDraft } from "./review-pane-shapes.js";
import type { ComputedRef, Ref } from "vue";
import type { useAppStore } from "../../../stores/app.js";
import type { useReviewComments } from "../../../composables/useReviewComments.js";
import type { useGitHubReviewContext } from "./useGitHubReviewContext.js";

type Deps = Pick<
  ReturnType<typeof useGitHubReviewContext>,
  "isGitHub" | "githubReviewScope" | "gitlabTools" | "detail" | "reviewBridge"
> &
  Pick<ReturnType<typeof useReviewComments>, "draftComments"> & {
    props: { readonly workspaceId: string };
    appStore: ReturnType<typeof useAppStore>;
    prKey: ComputedRef<string>;
    aheadCount: ComputedRef<number>;
    pushNeedsForce: ComputedRef<boolean>;
    syncQueue: ComputedRef<ReturnType<typeof useGitHubReviewContext>["reviewBridge"]["value"]["syncQueue"]>;
    pendingSyncCount: ComputedRef<number>;
    busyAction: Ref<string>;
    gitOperationRunning: ComputedRef<boolean>;
    toolbarError: Ref<string>;
    pushPublishSuccess: Ref<string>;
  };

/** Publishing queued drafts, with or without a push. */
export function useReviewPublish(deps: Deps) {
  const {
    props,
    appStore,
    prKey,
    isGitHub,
    githubReviewScope,
    gitlabTools,
    detail,
    reviewBridge,
    aheadCount,
    pushNeedsForce,
    syncQueue,
    pendingSyncCount,
    draftComments,
    busyAction,
    gitOperationRunning,
    toolbarError,
    pushPublishSuccess,
  } = deps;
  // GitLab: "Send as review" form and the per-step result of the last publish. The steps are the backend's own journal
  // of the operation (`publishOperations` of the review bridge), so a partial failure stays visible after a reload and a
  // retry never re-reports a comment that already went out.
  const sendReviewOpen = ref(false);
  const publishResultOpen = ref(false);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const publishOperations = computed<any[]>(() =>
    gitlabTools.value ? reviewBridge.value.publishOperations || [] : [],
  );
  const recoverableReview = computed(() => gitlabRecoverableReview(publishOperations.value));
  const shownPublishOperation = computed(() =>
    publishResultOpen.value ? (publishOperations.value[0] ?? null) : recoverableReview.value,
  );
  const gitlabApprovedByMe = computed(() => detail.value?.reviewerSummary?.myState === "approved");
  function closePublishPanel() {
    if (sendReviewOpen.value) sendReviewOpen.value = false;
    else publishResultOpen.value = false;
  }
  /** "Send as review": one backend operation; resolves with its per-step result and rejects when it could not run. */
  async function submitGitLabReview(input: {
    decision: "none" | "approve" | "request_changes";
    expectedSha: string;
  }): Promise<{ review?: GitLabPublishOperationView }> {
    publishResultOpen.value = true;
    return appStore.gitlabSubmitReview(props.workspaceId, input);
  }
  async function recoverGitLabReview(
    action: "finish" | "discard",
    operationId: string,
  ): Promise<{ review?: GitLabPublishOperationView }> {
    publishResultOpen.value = true;
    return action === "finish"
      ? appStore.gitlabFinishReview(props.workspaceId, operationId)
      : appStore.gitlabDiscardReview(props.workspaceId, operationId);
  }

  const queuedGitHubInlineLocations = computed(() => {
    if (!isGitHub.value) return [];
    const queuedCommentKeys = new Set(
      (syncQueue.value as Array<{ status: string; commentKey?: string }>)
        .filter((entry) => entry.status === "pending" || entry.status === "failed")
        .map((entry) => entry.commentKey),
    );
    return draftComments.value.flatMap((comment) => {
      const path = comment.payload?.filePath;
      const line = comment.payload?.lineNumber;
      if (!queuedCommentKeys.has(comment.commentKey) || comment.remoteThreadId != null || (!path && line == null)) {
        return [];
      }
      return [path ? `${path}${line == null ? "" : `:${line}`}` : `Line ${line}`];
    });
  });

  async function handlePushAndPublish() {
    const scope = githubReviewScope.value;
    busyAction.value = "pushPublish";
    toolbarError.value = "";
    pushPublishSuccess.value = "";
    try {
      const inlineLocations = queuedGitHubInlineLocations.value;
      if (aheadCount.value > 0 && inlineLocations.length) {
        const shown = inlineLocations.slice(0, 5);
        const remaining = inlineLocations.length - shown.length;
        const confirmed = await appStore.confirmInApp({
          title: "Push with queued GitHub inline drafts?",
          message: [
            "Pushing changes the pull request revision. The following drafts may need a new anchor. Use Move anchor on them before publishing:",
            ...shown,
            ...(remaining > 0 ? [`And ${remaining} more.`] : []),
          ].join("\n"),
          confirmLabel: "Push & publish",
        });
        if (!confirmed || scope !== githubReviewScope.value) return;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const outcome: any = await appStore.pushAndPublishReview(props.workspaceId, { force: pushNeedsForce.value });
      if (scope !== githubReviewScope.value) return;
      if (gitlabTools.value) publishResultOpen.value = true;
      if (outcome?.status === "cancelled") {
        pushPublishSuccess.value = String(outcome.message || "Cancelled — nothing was pushed.");
        return;
      }
      const push = outcome?.push;
      if (!push || push.status === "blocked" || push.status === "confirm-required") {
        // Nothing was pushed and nothing was published: say why, with the way out.
        const publishHint =
          pendingSyncCount.value > 0
            ? `No comments were published. To publish the ${pendingSyncCount.value} queued comment${pendingSyncCount.value !== 1 ? "s" : ""} without pushing, use Publish only.`
            : "";
        toolbarError.value =
          [push?.message, push?.guidance, publishHint].filter(Boolean).join(" ") || "Push was not performed.";
        return;
      }
      const publish = outcome.publish || { attempted: false, published: [], failed: [] };
      const parts = [];
      if (push.status === "pushed") parts.push(String(push.message || "Pushed"));
      else parts.push("Push completed (no new commits)");
      const published = publish.published?.length || 0;
      if (published > 0) parts.push(`${published} comment${published !== 1 ? "s" : ""} published`);
      pushPublishSuccess.value =
        parts.join(", ").replace(/\.$/, "") +
        "." +
        (push.baselineWarning ? ` Warning: ${push.baselineWarning}` : "") +
        (outcome.refreshWarning ? ` ${outcome.refreshWarning}` : "");
      const failed = publish.failed || [];
      if (failed.length) {
        // The push (and any comment already posted) stands: never repeat them.
        // Each failed comment stays queued and is reported on its own.
        toolbarError.value = `Push succeeded, but ${failed.length} comment${failed.length !== 1 ? "s" : ""} could not be published: ${failed
          .map((entry: { error: string }) => readableGitHubFailure(entry.error))
          .join("; ")}`;
      }
    } catch (error) {
      // Push itself failed (before any publishing)
      if (scope === githubReviewScope.value)
        toolbarError.value = readableGitHubFailure(userFacingMessage(error, "Push failed."));
    } finally {
      busyAction.value = "";
    }
  }

  const showGitHubInlineReview = computed(
    () => isGitHub.value && typeof appStore.getApi()?.syncGitHubInlineReview === "function",
  );
  const batchReviewOpen = ref(false);
  const batchSelectedDraftIds = ref<string[]>([]);
  const batchReviewEvent = ref<"COMMENT" | "APPROVE" | "REQUEST_CHANGES">("COMMENT");
  const batchReviewBody = ref("");
  const batchReviewOptions = [
    { value: "COMMENT", label: "Comment" },
    { value: "APPROVE", label: "Approve" },
    { value: "REQUEST_CHANGES", label: "Request changes" },
  ];

  watch(prKey, () => {
    batchReviewOpen.value = false;
    batchSelectedDraftIds.value = [];
    batchReviewEvent.value = "COMMENT";
    batchReviewBody.value = "";
  });

  watch(githubReviewScope, () => {
    batchReviewOpen.value = false;
    batchSelectedDraftIds.value = [];
  });

  const batchInlineDrafts = computed(() => {
    if (!showGitHubInlineReview.value) return [];
    const comments = new Map(draftComments.value.map((comment) => [comment.commentKey, comment]));
    const drafts = new Map(
      ((reviewBridge.value.drafts || []) as ReviewBridgeDraft[]).map((draft) => [draft.draftId, draft]),
    );
    const queue = syncQueue.value as Array<{
      status: string;
      commentKey?: string;
      updatedAt?: string;
      payload?: { draftId?: string };
    }>;
    return queue.flatMap((entry) => {
      if ((entry.status !== "pending" && entry.status !== "failed") || !entry.commentKey || !entry.updatedAt) return [];
      const comment = comments.get(entry.commentKey);
      const anchor = comment?.payload?.githubDiffAnchor;
      const draft = drafts.get(entry.payload?.draftId);
      if (
        !draft?.draftId ||
        !draft.updatedAt ||
        !draft.body?.trim() ||
        anchor?.version !== 1 ||
        comment?.remoteThreadId != null ||
        comment?.payload?.anchorStale
      )
        return [];
      return [
        {
          selection: { draftId: draft.draftId, draftUpdatedAt: draft.updatedAt, queueUpdatedAt: entry.updatedAt },
          body: draft.body,
          location: `${anchor.path}:${anchor.startLine == null ? "" : `${anchor.startLine}–`}${anchor.line} (${anchor.side === "old" ? "original" : "modified"})`,
        },
      ];
    });
  });

  const batchSelectedDrafts = computed(() => {
    const selectedIds = new Set(batchSelectedDraftIds.value);
    return batchInlineDrafts.value.filter(({ selection }) => selectedIds.has(selection.draftId));
  });

  async function submitGitHubInlineReview() {
    const key = prKey.value;
    const scope = githubReviewScope.value;
    const event = batchReviewEvent.value;
    const body = batchReviewBody.value;
    const drafts = batchSelectedDrafts.value;
    if (
      !showGitHubInlineReview.value ||
      busyAction.value ||
      gitOperationRunning.value ||
      !drafts.length ||
      (event === "REQUEST_CHANGES" && !body)
    )
      return;

    busyAction.value = "batchReview";
    toolbarError.value = "";
    pushPublishSuccess.value = "";
    try {
      const decision = batchReviewOptions.find(({ value }) => value === event)?.label ?? event;
      const confirmed = await appStore.confirmInApp({
        title: `Submit GitHub review · ${decision}?`,
        message: [body, ...drafts.map((draft) => [draft.location, draft.body].join("\n"))].filter(Boolean).join("\n\n"),
        confirmLabel: "Submit review",
      });
      if (!confirmed || scope !== githubReviewScope.value || !showGitHubInlineReview.value) return;
      await appStore.syncGitHubInlineReview({
        prKey: key,
        event,
        body: body || undefined,
        selection: drafts.map(({ selection }) => selection),
      });
      if (scope !== githubReviewScope.value) return;
      batchReviewOpen.value = false;
      batchSelectedDraftIds.value = [];
      batchReviewEvent.value = "COMMENT";
      batchReviewBody.value = "";
      pushPublishSuccess.value = "GitHub review submitted.";
    } catch (error) {
      if (scope === githubReviewScope.value)
        toolbarError.value = readableGitHubFailure(userFacingMessage(error, "Could not submit GitHub review."));
    } finally {
      busyAction.value = "";
    }
  }

  async function handlePublish() {
    busyAction.value = "publish";
    toolbarError.value = "";
    pushPublishSuccess.value = "";
    try {
      if (gitlabTools.value) publishResultOpen.value = true;
      await appStore.syncReviewBridgePullRequest(prKey.value);
    } catch (error) {
      toolbarError.value = readableGitHubFailure(userFacingMessage(error, "Publish failed."));
    } finally {
      busyAction.value = "";
    }
  }

  return {
    sendReviewOpen,
    recoverableReview,
    shownPublishOperation,
    gitlabApprovedByMe,
    closePublishPanel,
    submitGitLabReview,
    recoverGitLabReview,
    handlePushAndPublish,
    showGitHubInlineReview,
    batchReviewOpen,
    batchSelectedDraftIds,
    batchReviewEvent,
    batchReviewBody,
    batchReviewOptions,
    batchInlineDrafts,
    batchSelectedDrafts,
    submitGitHubInlineReview,
    handlePublish,
  };
}
