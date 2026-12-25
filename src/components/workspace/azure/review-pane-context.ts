import { inject, type ComputedRef, type InjectionKey, type Ref } from "vue";
import type { useGitUiStore } from "../../../stores/git-ui.js";
import type { useIsNarrow } from "../../../composables/useIsNarrow.js";
import type { useMonacoDiffLoader } from "../../../composables/useMonacoDiffLoader.js";
import type ReviewFileTree from "./ReviewFileTree.vue";
import type { useGitHubReviewContext } from "./useGitHubReviewContext.js";
import type { useReviewCheckpoint } from "./useReviewCheckpoint.js";
import type { useInlineReviewDrafts } from "./useInlineReviewDrafts.js";
import type { useReviewPublish } from "./useReviewPublish.js";
import type { useGitHubReviewFiles } from "./useGitHubReviewFiles.js";

export interface ReviewConflictInfo {
  hasConflicts: boolean;
  resolvedHere: boolean;
  label: string;
  localNote: string;
  files: string[];
  filesSource: string;
}

/** Values the review pane itself owns that its parts read. */
interface ReviewPaneState {
  gitUiStore: ReturnType<typeof useGitUiStore>;
  workspaceId: ComputedRef<string>;
  pendingSyncCount: ComputedRef<number>;
  busyAction: Ref<string>;
  gitOperationRunning: ComputedRef<boolean>;
  handleRefresh: () => Promise<void>;
  newCommentsCount: ComputedRef<number>;
  aheadCount: ComputedRef<number>;
  pushPublishTitle: ComputedRef<string>;
  pushNeedsForce: ComputedRef<boolean>;
  pushPublishLabel: ComputedRef<string>;
  openBrowser: () => void;
  isNarrow: ReturnType<typeof useIsNarrow>["isNarrow"];
  isPortrait: ReturnType<typeof useIsNarrow>["isPortrait"];
  reviewCommitFilter: Ref<string>;
  draftToReanchor: Ref<{ prKey: string; commentKey: string; draftId: string; draftUpdatedAt: string } | null>;
  commitFilterOptions: ComputedRef<Array<{ value: string; label: string }>>;
  inlineCommentBusy: Ref<boolean>;
  reviewCommentTarget: Ref<{ line: number | null; side: "old" | "new"; stale: boolean; annotationId: string } | null>;
  diffFileDir: ComputedRef<string>;
  diffFileName: ComputedRef<string>;
  monacoDiffPayload: ReturnType<typeof useMonacoDiffLoader>["payload"];
  monacoDiffLoading: ReturnType<typeof useMonacoDiffLoader>["loading"];
  conflictInfo: ComputedRef<ReviewConflictInfo>;
  stripRef: (_ref: unknown) => string;
  conflictTreeFiles: ComputedRef<NonNullable<InstanceType<typeof ReviewFileTree>["$props"]["files"]>>;
}

export type ReviewPaneContext = ReviewPaneState &
  Pick<
    ReturnType<typeof useGitHubReviewContext>,
    | "prNounShort"
    | "prIdPrefix"
    | "pullRequest"
    | "checks"
    | "providerLabel"
    | "gitlabTools"
    | "prNoun"
    | "changedFiles"
    | "detail"
    | "isGitHub"
    | "reviewUi"
  > &
  Pick<
    ReturnType<typeof useReviewCheckpoint>,
    | "checkpointKey"
    | "currentCheckpoint"
    | "saveReviewCheckpoint"
    | "selectedCheckpointFile"
    | "saveSelectedCheckpointFile"
    | "checkpointComparison"
    | "showCheckpointChanges"
    | "checkpointThreadChanges"
    | "openCheckpointThreads"
    | "checkpointMessage"
    | "savedCheckpoint"
    | "checkpointUnavailableMessage"
    | "checkpointHistoryHint"
    | "visibleReviewTreeFiles"
  > &
  Pick<
    ReturnType<typeof useInlineReviewDrafts>,
    | "repoChipText"
    | "createInlineReviewDraft"
    | "selectedFileBadges"
    | "inlineReviewAnnotations"
    | "inlineCommentsAllowed"
    | "selectedInlineBlockReason"
    | "gitlabRangeSupported"
  > &
  Pick<
    ReturnType<typeof useReviewPublish>,
    | "handlePushAndPublish"
    | "handlePublish"
    | "sendReviewOpen"
    | "showGitHubInlineReview"
    | "batchInlineDrafts"
    | "batchReviewOpen"
  > &
  Pick<
    ReturnType<typeof useGitHubReviewFiles>,
    | "hostedGitHubFilePath"
    | "onSelectFile"
    | "selectedGitHubFile"
    | "fileViewedBusy"
    | "toggleGitHubFileViewed"
    | "selectedGitHubFileThreads"
    | "openGitHubReviewThread"
    | "selectedGitHubFileDrafts"
    | "openReviewCommentLocation"
    | "splitGitHubDiff"
    | "hideGitHubWhitespace"
    | "wrapGitHubDiff"
  >;

export const reviewPaneContextKey: InjectionKey<ReviewPaneContext> = Symbol("review-pane");

/** The context AzureReviewPane provides to its parts. */
export function useReviewPaneContext(): ReviewPaneContext {
  return inject(reviewPaneContextKey)!;
}
