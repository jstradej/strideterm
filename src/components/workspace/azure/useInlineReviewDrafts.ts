import { computed } from "vue";
import { gitlabFileBadges, gitlabFileFlags, gitlabInlineBlockReason } from "./gitlabReview.js";
import { normalizeReviewPath, type ReviewBridgeDraft, type ReviewThread } from "./review-pane-shapes.js";
import type { ComputedRef, Ref } from "vue";
import type { useAppStore } from "../../../stores/app.js";
import type { useNotificationStore } from "../../../stores/notifications.js";
import type { useMonacoDiffLoader } from "../../../composables/useMonacoDiffLoader.js";
import type { useReviewComments } from "../../../composables/useReviewComments.js";
import type { useGitHubReviewContext } from "./useGitHubReviewContext.js";
import type { useGitHubReviewFiles } from "./useGitHubReviewFiles.js";
import type { Loose } from "./review-pane-shapes.js";

type Deps = Pick<
  ReturnType<typeof useGitHubReviewContext>,
  "isGitHub" | "paneShape" | "gitlabTools" | "detail" | "reviewUi"
> &
  Pick<
    ReturnType<typeof useReviewComments>,
    "allThreads" | "draftComments" | "draftsByThread" | "draftsByComment" | "threadIndex" | "threadToCommentKey"
  > & {
    appStore: ReturnType<typeof useAppStore>;
    notifications: ReturnType<typeof useNotificationStore>;
    inlineCommentBusy: Ref<boolean>;
    prKey: ComputedRef<string>;
    latestReviewBridgeDraft: (_commentKey: string) => ReviewBridgeDraft | null;
    monacoDiffPayload: ReturnType<typeof useMonacoDiffLoader>["payload"];
    monacoDiffLoading: ReturnType<typeof useMonacoDiffLoader>["loading"];
    reviewCommitFilter: Ref<string>;
    selectedGitHubFile: ComputedRef<Loose | null>;
    draftToReanchor: Ref<{ prKey: string; commentKey: string; draftId: string; draftUpdatedAt: string } | null>;
    moveGitHubDraftAnchor: ReturnType<typeof useGitHubReviewFiles>["moveGitHubDraftAnchor"];
  };

/** Inline annotations and the draft comments behind them. */
export function useInlineReviewDrafts(deps: Deps) {
  const {
    appStore,
    notifications,
    inlineCommentBusy,
    prKey,
    isGitHub,
    paneShape,
    gitlabTools,
    detail,
    reviewUi,
    allThreads,
    draftComments,
    draftsByThread,
    draftsByComment,
    threadIndex,
    threadToCommentKey,
    latestReviewBridgeDraft,
    monacoDiffPayload,
    monacoDiffLoading,
    reviewCommitFilter,
    selectedGitHubFile,
    draftToReanchor,
    moveGitHubDraftAnchor,
  } = deps;
  const inlineReviewAnnotations = computed(() => {
    const selectedPath = normalizeReviewPath(reviewUi.value?.reviewSelectedFile);
    if (!selectedPath) return { lines: [], fileLevel: [] };
    const annotations: Array<{
      id: string;
      line: number | null;
      side: "old" | "new";
      title: string;
      stale: boolean;
      fallbackLabel?: string;
      actions?: Array<{
        label: string;
        title: string;
        disabled?: boolean;
        placement?: "entry";
        destructive?: boolean;
        run: () => void | Promise<void>;
      }>;
      entries: Array<{
        author: string;
        body: string;
        draft?: boolean;
        status?: string;
        actions?: Array<{ label: string; title: string; disabled?: boolean; run: () => void | Promise<void> }>;
      }>;
    }> = [];
    const diffPath = normalizeReviewPath(reviewUi.value?.reviewFileDiffPreview?.path);
    const payload = diffPath === selectedPath && !monacoDiffLoading.value ? monacoDiffPayload.value : null;

    for (const thread of (allThreads.value || []) as ReviewThread[]) {
      if (normalizeReviewPath(thread.filePath) !== selectedPath) continue;
      const line = thread.lineStart == null ? null : Number(thread.lineStart);
      const side = thread.lineSide === "old" || thread.side === "LEFT" ? "old" : "new";
      const entries: Array<{
        author: string;
        body: string;
        draft?: boolean;
        status?: string;
        actions?: Array<{ label: string; title: string; run: () => void | Promise<void> }>;
      }> = (thread.comments || []).map((comment) => ({
        author: String(comment.author?.displayName || comment.author?.login || "Unknown author"),
        body: String(comment.content || comment.body || ""),
      }));
      const threadDrafts = draftsByThread(thread) || [];
      const threadCommentKey = threadToCommentKey.value.get(String(thread.id)) || "";
      const latestThreadDraft = latestReviewBridgeDraft(threadCommentKey);
      const editableThreadDraft =
        threadDrafts[0] && threadDrafts[0].draftId === latestThreadDraft?.draftId ? threadDrafts[0] : null;
      for (const draft of threadDrafts) {
        const actions: Array<{ label: string; title: string; disabled?: boolean; run: () => void | Promise<void> }> =
          [];
        if (draft === editableThreadDraft && draft.status !== "synced") {
          actions.push({
            label: "Edit",
            title: "Edit this draft reply",
            disabled: inlineCommentBusy.value,
            run: () => editReviewDraft(threadCommentKey, editableThreadDraft, "Edit draft reply"),
          });
        }
        actions.push({
          label: "Delete",
          title: "Permanently delete this draft reply",
          disabled: inlineCommentBusy.value,
          run: () => deleteReviewDraft(String(draft.draftId || "")),
        });
        entries.push({
          author: String(draft.authorAgent || ""),
          body: String(draft.body || ""),
          draft: true,
          status: String(draft.status || "Draft"),
          actions,
        });
      }
      if (!entries.length) continue;
      const lineCountText = side === "old" ? payload?.leftContent : payload?.rightContent;
      const lineCount = typeof lineCountText === "string" ? lineCountText.split(/\r?\n/).length : null;
      const outOfRange = line != null && lineCount != null && line > lineCount;
      const stale = !!thread.lineIsStale || outOfRange;
      const index = threadIndex(thread);
      annotations.push({
        id: `thread:${thread.id}`,
        line: Number.isInteger(line) && line! >= 0 ? line : null,
        side,
        title: `${index ? `#${index}` : `Thread #${thread.id}`} · ${String(thread.status || "comment")}`,
        stale,
        actions: [
          {
            label: "Reply",
            title: "Write a reply saved as a local draft",
            disabled: inlineCommentBusy.value,
            run: () => openReviewReply(thread),
          },
        ],
        entries,
      });
    }

    for (const comment of draftComments.value || []) {
      const payloadData = comment.payload || {};
      if (normalizeReviewPath(payloadData.filePath) !== selectedPath || comment.remoteThreadId != null) continue;
      const line = payloadData.lineNumber == null ? null : Number(payloadData.lineNumber);
      const drafts = draftsByComment(comment) || [];
      const latestLocalDraft = latestReviewBridgeDraft(comment.commentKey);
      const editableLocalDraft = drafts[0] && drafts[0].draftId === latestLocalDraft?.draftId ? drafts[0] : null;
      const entries: Array<{
        author: string;
        body: string;
        draft?: boolean;
        status?: string;
        actions?: Array<{ label: string; title: string; disabled?: boolean; run: () => void | Promise<void> }>;
      }> = drafts.map((draft: ReviewBridgeDraft) => ({
        author: String(draft.authorAgent || comment.authorAgent || "Unknown author"),
        body: String(draft.body || ""),
        draft: true,
        status: String(draft.status || comment.status || "Draft"),
        actions: [
          ...(draft === editableLocalDraft && draft.status !== "synced"
            ? [
                {
                  label: "Edit",
                  title: "Edit this draft",
                  disabled: inlineCommentBusy.value,
                  run: () => editReviewDraft(comment.commentKey, editableLocalDraft, "Edit draft"),
                },
              ]
            : []),
        ],
      }));
      if (!entries.length && comment.summary) {
        entries.push({
          author: String(comment.authorAgent || "Unknown author"),
          body: String(comment.summary),
          actions: latestLocalDraft
            ? []
            : [
                {
                  label: "Add draft",
                  title: "Write a draft reply",
                  disabled: inlineCommentBusy.value,
                  run: () => editReviewDraft(comment.commentKey, null, "Add draft"),
                },
              ],
        });
      }
      if (!entries.length) continue;
      annotations.push({
        id: `draft:${comment.commentKey}`,
        line: Number.isInteger(line) && line! >= 0 ? line : null,
        side: payloadData.lineSide === "old" ? "old" : "new",
        title: `#${comment.displayIndex || "Draft"} · ${String(comment.status || "draft")}`,
        stale: false,
        actions: [
          {
            label: "Delete comment",
            title: "Permanently delete this comment and its drafts",
            disabled: inlineCommentBusy.value,
            placement: "entry",
            destructive: true,
            run: () => deleteReviewComment(comment.commentKey),
          },
        ],
        entries,
      });
    }

    return {
      lines: annotations.filter((annotation) => annotation.line != null && !annotation.stale),
      fileLevel: annotations.filter((annotation) => annotation.line == null || annotation.stale),
    };
  });

  function editReviewDraft(commentKey: string, draft: ReviewBridgeDraft | null, title: string) {
    appStore.openDialog("TextAreaDialog", {
      eyebrow: "Review Bridge",
      title,
      label: "Draft reply",
      value: draft?.body || "",
      placeholder: "Write the draft...",
      submitLabel: draft ? "Save draft" : "Create draft",
      onCancel: () => appStore.closeDialog(),
      onSubmit: async (content: string) => {
        const saved = await notifications.runWithToast("Save draft failed", async () => {
          await appStore.saveReviewBridgeDraft({
            prKey: prKey.value,
            commentKey,
            body: content,
            authorAgent: "human",
          });
          await appStore.queueReviewBridgeDraft(prKey.value, undefined, commentKey);
        });
        if (saved) appStore.closeDialog();
      },
    });
  }

  // Inline comments: Azure anchors on either side; GitHub has no native inline drafts here; GitLab needs the diff refs
  // of the newest version and a file GitLab actually shows (not too large / collapsed).
  const gitlabRangeSupported = computed(() => detail.value?.inlineRangeSupported === true);
  const gitlabDiffRefs = computed(() => (gitlabTools.value ? detail.value?.diffRefs : null));
  const selectedReviewPath = computed(() => normalizeReviewPath(reviewUi.value?.reviewSelectedFile));
  const selectedInlineBlockReason = computed(() =>
    gitlabTools.value
      ? reviewCommitFilter.value
        ? "Switch to the full merge request diff to add an inline comment."
        : gitlabInlineBlockReason(detail.value, selectedReviewPath.value)
      : "",
  );
  const selectedFileBadges = computed(() =>
    gitlabTools.value ? gitlabFileBadges(gitlabFileFlags(detail.value, selectedReviewPath.value)) : [],
  );
  // Read defensively: `diffPartial` / `threadsPartial` are set by the GitLab detail only.
  const gitlabPartialNotice = computed(() => {
    const parts: string[] = [];
    if (detail.value?.diffPartial === true) parts.push("the list of changed files");
    if (detail.value?.threadsPartial === true) parts.push("the discussions");
    return parts.length
      ? `Incomplete: ${parts.join(" and ")} could not be read in full from GitLab, so something may be missing. Open the merge request on GitLab for the full picture.`
      : "";
  });
  const inlineCommentsAllowed = computed(() => {
    const mode = paneShape.value?.inlineComments;
    if (mode === "unless-blocked") return !selectedInlineBlockReason.value;
    return mode === "always";
  });

  const repoChipText = computed(() => {
    const d = detail.value;
    if (!paneShape.value) return "";
    if (paneShape.value.repoFullName) return String(d?.repository?.fullName || "");
    return `${d?.project?.name} / ${d?.repository?.name}`;
  });

  function createInlineReviewDraft(location: { line: number; side: "old" | "new"; startLine?: number }) {
    if (inlineCommentBusy.value || !Number.isInteger(location.line) || location.line < 1) return;
    // GitHub drafts come from its own patch view; the other providers use the Monaco diff and their own rules.
    if (!isGitHub.value && !inlineCommentsAllowed.value) {
      if (gitlabTools.value && selectedInlineBlockReason.value) {
        notifications.showError("Cannot comment on this file", selectedInlineBlockReason.value);
      }
      return;
    }
    const targetPrKey = prKey.value;
    let revision = null as NonNullable<typeof detail.value>["githubDiffRevision"] | null;
    if (isGitHub.value) revision = detail.value?.githubDiffRevision;
    let filePath = normalizeReviewPath(reviewUi.value?.reviewSelectedFile);
    if (isGitHub.value) {
      if (draftToReanchor.value && !revision) {
        // Move mode must never stay armed while clicks do nothing.
        draftToReanchor.value = null;
        notifications.showError("Could not move the draft anchor", "Refresh the review, then move the draft again.");
        return;
      }
      if (!selectedGitHubFile.value || !revision || reviewCommitFilter.value) return;
      filePath = selectedGitHubFile.value.path;
    } else {
      const payload = monacoDiffPayload.value;
      if (
        !filePath ||
        monacoDiffLoading.value ||
        !payload ||
        normalizeReviewPath(reviewUi.value?.reviewFileDiffPreview?.path) !== filePath
      )
        return;
      const content = location.side === "old" ? payload.leftContent : payload.rightContent;
      if (typeof content !== "string" || location.line > content.split(/\r?\n/).length) return;
    }
    const expectedGitLabDiffRefs = gitlabDiffRefs.value;
    const gitlabFile = expectedGitLabDiffRefs ? gitlabFileFlags(detail.value, filePath) : null;
    const multiLine = location.startLine != null && location.startLine < location.line;
    const useRangeFallback = Boolean(expectedGitLabDiffRefs && multiLine && !gitlabRangeSupported.value);
    const rangeNote = useRangeFallback
      ? ` GitLab posts this on line ${location.line} and quotes lines ${location.startLine}–${location.line} in the text.`
      : "";
    if (revision && draftToReanchor.value) {
      void moveGitHubDraftAnchor(filePath, location, revision);
      return;
    }
    const { accountId, profileId, repositoryId, apiOrigin } = revision || {};
    const identity =
      accountId && profileId && repositoryId && apiOrigin
        ? { accountId, profileId, repositoryId, apiOrigin }
        : undefined;
    const saveDraft = async (body: string) => {
      if (inlineCommentBusy.value) return;
      inlineCommentBusy.value = true;
      try {
        const result = await notifications.runWithToast("Create draft failed", () =>
          appStore.createReviewBridgeDraftComment({
            prKey: targetPrKey,
            body,
            filePath,
            lineNumber: location.line,
            lineSide: location.side,
            authorAgent: "human",
            autoQueue: !revision,
            ...(expectedGitLabDiffRefs && {
              expectedGitLabDiffRefs,
              anchor: {
                oldPath: gitlabFile?.oldPath || filePath,
                newPath: gitlabFile?.newPath || filePath,
                ...(location.side === "old"
                  ? { side: "left" as const, oldLine: location.line }
                  : { side: "right" as const, newLine: location.line }),
                ...(multiLine && { lineRange: { startLine: location.startLine!, endLine: location.line } }),
              },
            }),
            ...(revision && {
              expectedGitHubRevision: { headSha: revision.headSha, baseSha: revision.baseSha },
              ...(identity && { expectedGitHubIdentity: identity }),
              ...(revision.mergeBaseSha && { expectedGitHubMergeBaseSha: revision.mergeBaseSha }),
              startLine: location.startLine,
            }),
          }),
        );
        if (result) appStore.closeDialog();
      } finally {
        inlineCommentBusy.value = false;
      }
    };
    const canSuggest = !!revision && location.side === "new";
    const lineText =
      multiLine && !useRangeFallback ? `lines ${location.startLine}–${location.line}` : `line ${location.line}`;
    appStore.openDialog("TextAreaDialog", {
      eyebrow: "Review Bridge",
      title: "Add draft comment",
      label: `Comment on ${filePath} · ${lineText} (${location.side === "old" ? "original" : "modified"})${rangeNote}`,
      placeholder: canSuggest
        ? "Write a comment or enter replacement code for a suggestion..."
        : "Write your review comment...",
      submitLabel: "Create draft",
      onCancel: () => appStore.closeDialog(),
      onSubmit: saveDraft,
      ...(canSuggest && {
        secondarySubmitLabel: "Create suggestion draft",
        preserveSecondaryWhitespace: true,
        onSecondarySubmit: (replacement: string) => {
          const fenceLength = (replacement.match(/`+/g) || []).reduce(
            (length, run) => Math.max(length, run.length + 1),
            3,
          );
          const fence = "`".repeat(fenceLength);
          return saveDraft(`${fence}suggestion\n${replacement}\n${fence}`);
        },
      }),
    });
  }

  function openReviewReply(thread: ReviewThread) {
    appStore.openDialog("TextAreaDialog", {
      eyebrow: "Review Bridge",
      title: "Reply to thread",
      label: "Reply",
      placeholder: "Write your reply...",
      submitLabel: "Create & queue",
      onCancel: () => appStore.closeDialog(),
      onSubmit: async (content: string) => {
        if (inlineCommentBusy.value) return;
        inlineCommentBusy.value = true;
        try {
          const result = await notifications.runWithToast("Create draft failed", () =>
            appStore.createReviewBridgeDraftComment({
              prKey: prKey.value,
              body: content,
              threadId: thread.id,
              authorAgent: "human",
              autoQueue: true,
            }),
          );
          if (result) appStore.closeDialog();
        } finally {
          inlineCommentBusy.value = false;
        }
      },
    });
  }

  async function deleteReviewDraft(draftId: string) {
    if (!draftId) return;
    if (inlineCommentBusy.value) return;
    inlineCommentBusy.value = true;
    try {
      await notifications.runWithToast("Delete draft failed", () =>
        appStore.deleteReviewBridgeDraft(prKey.value, draftId),
      );
    } finally {
      inlineCommentBusy.value = false;
    }
  }

  async function deleteReviewComment(commentKey: string) {
    if (inlineCommentBusy.value) return;
    inlineCommentBusy.value = true;
    try {
      await notifications.runWithToast("Delete comment failed", () =>
        appStore.deleteReviewBridgeComment(prKey.value, commentKey),
      );
    } finally {
      inlineCommentBusy.value = false;
    }
  }

  return {
    inlineReviewAnnotations,
    gitlabRangeSupported,
    gitlabDiffRefs,
    selectedReviewPath,
    selectedInlineBlockReason,
    selectedFileBadges,
    gitlabPartialNotice,
    inlineCommentsAllowed,
    repoChipText,
    createInlineReviewDraft,
  };
}
