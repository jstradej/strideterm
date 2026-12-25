import { computed, ref, watch } from "vue";
import { normalizeReviewPath, type ReviewThread } from "./review-pane-shapes.js";
import type { ComputedRef, Ref } from "vue";
import type { useAppStore } from "../../../stores/app.js";
import type { useGitUiStore } from "../../../stores/git-ui.js";
import type { useNotificationStore } from "../../../stores/notifications.js";
import type { useMonacoDiffLoader } from "../../../composables/useMonacoDiffLoader.js";
import type { useReviewComments } from "../../../composables/useReviewComments.js";
import type { useGitHubReviewContext } from "./useGitHubReviewContext.js";
import type { Loose } from "./review-pane-shapes.js";
import type { ReviewBridgeDraft } from "./review-pane-shapes.js";

type Deps = Pick<
  ReturnType<typeof useGitHubReviewContext>,
  "isGitHub" | "githubReviewScope" | "detail" | "pullRequest" | "reviewUi"
> &
  Pick<ReturnType<typeof useReviewComments>, "allThreads" | "draftComments"> & {
    props: { readonly workspaceId: string };
    appStore: ReturnType<typeof useAppStore>;
    gitUiStore: ReturnType<typeof useGitUiStore>;
    notifications: ReturnType<typeof useNotificationStore>;
    inlineCommentBusy: Ref<boolean>;
    workspace: ComputedRef<Loose | undefined>;
    prKey: ComputedRef<string>;
    syncQueue: ComputedRef<ReturnType<typeof useGitHubReviewContext>["reviewBridge"]["value"]["syncQueue"]>;
    latestReviewBridgeDraft: (_commentKey: string) => ReviewBridgeDraft | null;
    toolbarError: Ref<string>;
    pushPublishSuccess: Ref<string>;
    diffLoader: Pick<ReturnType<typeof useMonacoDiffLoader>, "clear">;
    reviewCommentTarget: Ref<{ line: number | null; side: "old" | "new"; stale: boolean; annotationId: string } | null>;
    reviewCommitFilter: Ref<string>;
    loadMonacoReviewDiff: (_filePath: string) => void;
    draftToReanchor: Ref<{ prKey: string; commentKey: string; draftId: string; draftUpdatedAt: string } | null>;
    stripRef: (_ref: unknown) => string;
  };

/** The Files tab: diff preferences, the selected file, draft anchors and file selection. */
export function useGitHubReviewFiles(deps: Deps) {
  const {
    props,
    appStore,
    gitUiStore,
    notifications,
    inlineCommentBusy,
    workspace,
    prKey,
    isGitHub,
    githubReviewScope,
    detail,
    pullRequest,
    reviewUi,
    syncQueue,
    allThreads,
    draftComments,
    latestReviewBridgeDraft,
    toolbarError,
    pushPublishSuccess,
    diffLoader,
    reviewCommentTarget,
    reviewCommitFilter,
    loadMonacoReviewDiff,
    draftToReanchor,
    stripRef,
  } = deps;
  const gitHubDiffPreferencesKey = "strideterm-github-review-diff-v1";
  function loadGitHubDiffPreferences() {
    try {
      const saved = JSON.parse(localStorage.getItem(gitHubDiffPreferencesKey) || "{}");
      return {
        split: saved?.split === true,
        hideWhitespace: saved?.hideWhitespace === true,
        wrap: typeof saved?.wrap === "boolean" ? saved.wrap : undefined,
      };
    } catch {
      return { split: false, hideWhitespace: false, wrap: undefined };
    }
  }
  const gitHubDiffPreferences = loadGitHubDiffPreferences();
  const splitGitHubDiff = ref(gitHubDiffPreferences.split);
  const hideGitHubWhitespace = ref(gitHubDiffPreferences.hideWhitespace);
  const wrapGitHubDiff = ref(gitHubDiffPreferences.wrap);
  watch([splitGitHubDiff, hideGitHubWhitespace, wrapGitHubDiff], ([split, hideWhitespace, wrap]) => {
    try {
      localStorage.setItem(gitHubDiffPreferencesKey, JSON.stringify({ split, hideWhitespace, wrap }));
    } catch {
      // The preference still applies in this pane if storage is unavailable.
    }
  });
  const hostedGitHubFilePath = ref("");
  const selectedGitHubFile = computed(() => {
    if (!isGitHub.value || !detail.value?.githubDiffRevision || !hostedGitHubFilePath.value) return null;
    return (
      detail.value.changedFiles?.find((file: { path: string }) => file.path === hostedGitHubFilePath.value) || null
    );
  });
  const fileViewedBusy = ref(false);
  async function toggleGitHubFileViewed() {
    const file = selectedGitHubFile.value;
    const revision = detail.value?.githubDiffRevision;
    if (fileViewedBusy.value || !file?.viewerViewedState || !revision || reviewCommitFilter.value) return;
    fileViewedBusy.value = true;
    try {
      await notifications.runWithToast("Update GitHub file viewed state failed", () =>
        appStore.setGitHubFileViewed({
          prKey: prKey.value,
          path: file.path,
          headSha: revision.headSha,
          baseSha: revision.baseSha,
          viewed: file.viewerViewedState !== "VIEWED",
        }),
      );
    } finally {
      fileViewedBusy.value = false;
    }
  }

  const selectedGitHubFileThreads = computed(() => {
    const file = selectedGitHubFile.value;
    if (!file) return [];
    return (allThreads.value as ReviewThread[])
      .filter((thread) => thread.filePath === file.path)
      .map((thread) => {
        const root = thread.comments?.find((comment) => comment.id === thread.id) || thread.comments?.[0];
        const side = thread.lineSide === "old" || thread.side === "LEFT" ? "Original" : "Modified";
        const location = thread.lineStart == null ? "File comment" : `${side} line ${thread.lineStart}`;
        return {
          id: thread.id,
          location: thread.lineIsStale ? `${location} · older context` : location,
          preview: (root?.content || root?.body || "").trim().split(/\r?\n/, 1)[0].slice(0, 100),
        };
      });
  });

  function startGitHubDraftAnchorMove(commentKey: string, draftId: string, draftUpdatedAt: string) {
    if (!isGitHub.value || inlineCommentBusy.value || !commentKey || !draftId) return;
    if (!draftUpdatedAt) {
      notifications.showError("Could not move the draft anchor", "Refresh the review, then move the draft again.");
      return;
    }
    draftToReanchor.value = { prKey: prKey.value, commentKey, draftId, draftUpdatedAt };
    reviewCommitFilter.value = "";
    gitUiStore.reviewSwitchTab(props.workspaceId, "files");
  }

  const selectedGitHubFileDrafts = computed(() => {
    const file = selectedGitHubFile.value;
    const revision = detail.value?.githubDiffRevision;
    if (!file || !revision) return [];

    return draftComments.value.flatMap((comment) => {
      const payload = comment.payload;
      const path = normalizeReviewPath(payload?.filePath);
      if (!path || comment.remoteThreadId != null || (path !== file.path && path !== file.previousPath)) return [];
      const draft = latestReviewBridgeDraft(comment.commentKey);
      if (!draft || draft.status === "synced") return [];

      const anchor = payload.githubDiffAnchor;
      const line = Number(payload.lineNumber);
      const side: "old" | "new" = payload.lineSide === "old" ? "old" : "new";
      const lineLabel = side === "old" ? "Original" : "Modified";
      const hasLine = Number.isSafeInteger(line) && line > 0;
      const matchesRevision =
        payload.anchorStale !== true &&
        anchor?.version === 1 &&
        anchor.prKey === prKey.value &&
        anchor.path === file.path &&
        (anchor.fileFingerprint === undefined || anchor.fileFingerprint === file.reviewFileFingerprint) &&
        anchor.line === line &&
        anchor.side === side &&
        !!revision.headSha &&
        anchor.headSha === revision.headSha &&
        !!revision.baseSha &&
        anchor.baseSha === revision.baseSha &&
        (anchor.mergeBaseSha === undefined || anchor.mergeBaseSha === revision.mergeBaseSha) &&
        !!revision.accountId &&
        anchor.accountId === revision.accountId &&
        !!revision.profileId &&
        anchor.profileId === revision.profileId &&
        !!revision.repositoryId &&
        anchor.repositoryId === revision.repositoryId &&
        !!revision.apiOrigin &&
        anchor.apiOrigin === revision.apiOrigin;

      return [
        {
          commentKey: comment.commentKey,
          body: draft.body,
          location: hasLine ? `${lineLabel} line ${line}` : "File draft",
          hasLine,
          move:
            hasLine &&
            ["draft", "ready-to-sync", "failed"].includes(draft.status ?? "") &&
            !(syncQueue.value as Array<{ commentKey?: string; status: string }>).some(
              (item) => item.commentKey === comment.commentKey && !["pending", "failed"].includes(item.status),
            ) &&
            typeof draft.draftId === "string" &&
            typeof draft.updatedAt === "string"
              ? {
                  prKey: prKey.value,
                  commentKey: String(comment.commentKey),
                  draftId: draft.draftId,
                  draftUpdatedAt: draft.updatedAt,
                }
              : null,

          target:
            hasLine && matchesRevision
              ? { filePath: file.path, line, side, stale: false, annotationId: `draft:${comment.commentKey}` }
              : null,
        },
      ];
    });
  });

  async function moveGitHubDraftAnchor(
    filePath: string,
    location: { line: number; side: "old" | "new"; startLine?: number },
    revision: {
      headSha: string;
      baseSha: string;
      mergeBaseSha?: string;
      accountId?: string;
      profileId?: string;
      repositoryId?: string;
      apiOrigin?: string;
    },
  ) {
    const draft = draftToReanchor.value;
    const { headSha, baseSha, mergeBaseSha, accountId, profileId, repositoryId, apiOrigin } = revision;
    if (
      !draft ||
      draft.prKey !== prKey.value ||
      !headSha ||
      !baseSha ||
      !accountId ||
      !profileId ||
      !repositoryId ||
      !apiOrigin
    ) {
      // Move mode must never stay armed while clicks do nothing.
      if (draft && draft.prKey === prKey.value) {
        draftToReanchor.value = null;
        notifications.showError("Could not move the draft anchor", "Refresh the review, then move the draft again.");
      }
      return;
    }

    inlineCommentBusy.value = true;
    try {
      const lines = location.startLine ? `lines ${location.startLine}–${location.line}` : `line ${location.line}`;
      const confirmed = await appStore.confirmInApp({
        title: "Move GitHub draft anchor?",
        message: `${filePath} · ${lines} (${location.side === "old" ? "original" : "modified"})`,
        confirmLabel: "Move anchor",
      });
      if (!confirmed || draftToReanchor.value !== draft || prKey.value !== draft.prKey) return;
      const saved = await notifications.runWithToast("Move draft anchor failed", async () => {
        await appStore.createReviewBridgeDraftComment({
          prKey: draft.prKey,
          reanchor: {
            commentKey: draft.commentKey,
            draftId: draft.draftId,
            draftUpdatedAt: draft.draftUpdatedAt,
            filePath,
            lineNumber: location.line,
            lineSide: location.side,
            startLine: location.startLine,
            revision: {
              headSha,
              baseSha,
              accountId,
              profileId,
              repositoryId,
              apiOrigin,
              ...(mergeBaseSha && { mergeBaseSha }),
            },
          },
        });
        return true;
      });
      if (saved) draftToReanchor.value = null;
    } finally {
      inlineCommentBusy.value = false;
    }
  }

  watch(selectedGitHubFileDrafts, (drafts) => {
    const target = reviewCommentTarget.value;
    if (
      isGitHub.value &&
      target?.annotationId.startsWith("draft:") &&
      !drafts.some((draft) => draft.target?.annotationId === target.annotationId)
    ) {
      reviewCommentTarget.value = null;
    }
  });

  function openGitHubReviewThread(threadId: number) {
    const review = workspace.value?.review;
    if (!review?.connectionId || review.provider !== "github") return;
    appStore.requestReviewCommentFocus({
      workspaceId: props.workspaceId,
      profileId: String(workspace.value?.profileId || "default"),
      provider: "github",
      connectionId: review.connectionId,
      prKey: prKey.value,
      target: { kind: "github-review-comment", commentId: String(threadId) },
    });
  }

  watch(prKey, () => {
    draftToReanchor.value = null;
    hostedGitHubFilePath.value = "";
    reviewCommitFilter.value = "";
  });

  watch(githubReviewScope, () => {
    diffLoader.clear();
    gitUiStore.reviewClearFileDiff(props.workspaceId);
    reviewCommentTarget.value = null;
    hostedGitHubFilePath.value = "";
    draftToReanchor.value = null;
    reviewCommitFilter.value = "";
    pushPublishSuccess.value = "";
    toolbarError.value = "";
  });

  function onSelectFile(filePath: string) {
    reviewCommentTarget.value = null;
    // Strip leading / for git operations
    const normalized = String(filePath || "").replace(/^\//, "");
    hostedGitHubFilePath.value = "";
    if (isGitHub.value) hostedGitHubFilePath.value = normalized;
    if (selectedGitHubFile.value && !reviewCommitFilter.value) return;
    // Pass the PR target branch so the legacy unified-diff fallback uses the
    // correct base.
    const targetBranch = stripRef(pullRequest.value.targetRefName || "");
    gitUiStore.reviewSelectFileDiff(props.workspaceId, normalized, targetBranch);
    loadMonacoReviewDiff(normalized);
  }

  function openReviewCommentLocation(location: {
    filePath: string;
    line: number | null;
    side: "old" | "new";
    stale: boolean;
    annotationId: string;
  }) {
    gitUiStore.reviewSwitchTab(props.workspaceId, "files");
    if (isGitHub.value) reviewCommitFilter.value = "";
    onSelectFile(location.filePath);
    if (isGitHub.value && location.annotationId.startsWith("draft:")) {
      const draft = selectedGitHubFileDrafts.value.find((item) => `draft:${item.commentKey}` === location.annotationId);
      reviewCommentTarget.value = draft?.target ?? { ...location, line: null, stale: true };
      return;
    }
    reviewCommentTarget.value = {
      line: location.line != null && Number.isInteger(location.line) && location.line >= 0 ? location.line : null,
      side: location.side === "old" ? "old" : "new",
      stale: location.stale,
      annotationId: location.annotationId,
    };
  }

  watch(reviewCommitFilter, () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sel = hostedGitHubFilePath.value || (reviewUi.value as any)?.reviewSelectedFile;
    if (sel && (reviewCommitFilter.value || !selectedGitHubFile.value)) onSelectFile(String(sel));
  });

  return {
    splitGitHubDiff,
    hideGitHubWhitespace,
    wrapGitHubDiff,
    hostedGitHubFilePath,
    selectedGitHubFile,
    fileViewedBusy,
    toggleGitHubFileViewed,
    selectedGitHubFileThreads,
    startGitHubDraftAnchorMove,
    selectedGitHubFileDrafts,
    moveGitHubDraftAnchor,
    openGitHubReviewThread,
    onSelectFile,
    openReviewCommentLocation,
  };
}
