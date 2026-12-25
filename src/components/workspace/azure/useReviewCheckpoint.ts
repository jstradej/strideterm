import { computed, ref, watch, onMounted, onUnmounted } from "vue";
import { userFacingMessage } from "../../../lib/error-message.js";
import { rlog } from "../../../lib/renderer-log.js";
import {
  GITHUB_REVIEW_CHECKPOINT_SAVED,
  compareReviewCheckpoint,
  compareReviewCheckpointThreads,
  makeReviewCheckpoint,
  markReviewCheckpointFile,
  readReviewCheckpoint,
  reviewCheckpointStorageKey,
  reviewCheckpointThreadStamp,
  writeReviewCheckpoint,
  type ReviewCheckpoint,
  type ReviewCheckpointFile,
  type ReviewCheckpointThread,
} from "../../../lib/github-review-checkpoint.js";
import {
  gitLabCheckpointFiles,
  gitLabReviewCheckpointStorageKey,
  gitLabReviewFileFingerprint,
} from "../../../lib/gitlab-review-checkpoint.js";
import {
  gitHubReviewHistorySchema,
  type GitHubReviewHistoryResult,
} from "../../../../electron/shared/github-review-history.js";
import {
  gitLabReviewHistorySchema,
  type GitLabReviewHistoryResult,
} from "../../../../electron/shared/gitlab-review-history.js";
import { normalizeReviewPath, type ReviewBridgeDraft, type ReviewThread } from "./review-pane-shapes.js";
import type { ComputedRef, Ref } from "vue";
import type { useAppStore } from "../../../stores/app.js";
import type { useReviewComments } from "../../../composables/useReviewComments.js";
import type { useGitHubReviewContext } from "./useGitHubReviewContext.js";
import type { Loose } from "./review-pane-shapes.js";

type Deps = Pick<
  ReturnType<typeof useGitHubReviewContext>,
  "isGitHub" | "isGitLab" | "isGitea" | "gitlabReviewConnection" | "detail" | "reviewBridge" | "reviewUi"
> &
  Pick<ReturnType<typeof useReviewComments>, "allThreads" | "draftsByThread" | "allDrafts"> & {
    appStore: ReturnType<typeof useAppStore>;
    onReviewTabClick: (_id: string) => void;
    workspace: ComputedRef<Loose | undefined>;
    prKey: ComputedRef<string>;
    reviewTreeFiles: ComputedRef<Array<{ path: string }>>;
    reviewCommitFilter: Ref<string>;
  };

/** The local "what have I reviewed" checkpoint of a review. */
export function useReviewCheckpoint(deps: Deps) {
  const {
    appStore,
    onReviewTabClick,
    workspace,
    prKey,
    isGitHub,
    isGitLab,
    isGitea,
    gitlabReviewConnection,
    detail,
    reviewBridge,
    reviewUi,
    reviewTreeFiles,
    allThreads,
    draftsByThread,
    allDrafts,
    reviewCommitFilter,
  } = deps;
  const checkpointKey = computed(() => {
    if (isGitea.value) {
      const identity = detail.value?.giteaRevision;
      const connectionId = detail.value?.connectionId;
      const repositoryId = detail.value?.repository?.id;
      const profileId = workspace.value?.profileId || "default";
      if (!identity || !connectionId || !repositoryId || detail.value?.profileId !== profileId) return undefined;
      return `strideterm-gitea-review-checkpoint-v1:${JSON.stringify([
        profileId,
        detail.value.hostUrl,
        connectionId,
        repositoryId,
        identity.pullRequestId,
      ])}`;
    }
    const connectionId = String(detail.value?.connectionId || workspace.value?.review?.connectionId || "");
    const profileId = String(workspace.value?.profileId || "default");
    if (isGitHub.value) {
      return reviewCheckpointStorageKey(prKey.value, connectionId, profileId, detail.value?.githubDiffRevision);
    }
    if (isGitLab.value) {
      const connection = gitlabReviewConnection.value;
      return gitLabReviewCheckpointStorageKey(
        prKey.value,
        connectionId,
        profileId,
        connection?.apiBaseUrl || connection?.hostUrl || "",
        String(connection?.currentUserId || ""),
        detail.value?.projectId,
      );
    }
    return undefined;
  });
  const legacyCheckpointKey = computed(() =>
    reviewCheckpointStorageKey(
      prKey.value,
      String(detail.value?.connectionId || ""),
      String(workspace.value?.profileId || "default"),
      detail.value?.githubDiffRevision,
      { legacy: true },
    ),
  );
  const savedCheckpoint = ref<ReviewCheckpoint>();
  const showCheckpointChanges = ref(false);
  const showCheckpointThreadChanges = ref(false);
  const checkpointMessage = ref("");
  watch(
    checkpointKey,
    (key) => {
      savedCheckpoint.value = key ? readReviewCheckpoint(localStorage, key, legacyCheckpointKey.value) : undefined;
      showCheckpointChanges.value = false;
      showCheckpointThreadChanges.value = false;
      checkpointMessage.value = "";
    },
    { immediate: true },
  );

  function openCheckpointThreads() {
    showCheckpointThreadChanges.value = true;
    onReviewTabClick("comments");
  }

  function onCheckpointSaved(event: Event) {
    const key = checkpointKey.value;
    if (!key || (event as CustomEvent<unknown>).detail !== key) return;
    savedCheckpoint.value = readReviewCheckpoint(localStorage, key);
    checkpointMessage.value = "Local review checkpoint saved.";
  }
  onMounted(() => window.addEventListener(GITHUB_REVIEW_CHECKPOINT_SAVED, onCheckpointSaved));
  onUnmounted(() => window.removeEventListener(GITHUB_REVIEW_CHECKPOINT_SAVED, onCheckpointSaved));

  const checkpointThreads = computed(() =>
    (allThreads.value as ReviewThread[])
      .filter((thread) => thread.filePath)
      .map((thread) => ({
        id: checkpointThreadId(thread.id),
        path: normalizeReviewPath(thread.filePath),
        active: thread.status !== "resolved" || Boolean(draftsByThread(thread)?.length),
        stamp: reviewCheckpointThreadStamp(thread),
      })),
  );
  function checkpointThreadId(id: number | string): number | string {
    if (isGitLab.value) return String(id);
    return Number(id);
  }

  const gitlabFingerprintInput = computed(() => {
    if (!isGitLab.value || !checkpointKey.value) return "";
    return JSON.stringify([
      detail.value?.diffRefs,
      detail.value?.diffPartial,
      gitlabReviewConnection.value?.apiBaseUrl || gitlabReviewConnection.value?.hostUrl,
      gitlabReviewConnection.value?.currentUserId,
      (detail.value?.changedFiles || []).map((file: Record<string, unknown>) => [
        file.path,
        file.oldPath,
        file.changeType,
        file.additions,
        file.deletions,
        file.oldMode,
        file.newMode,
        file.patch,
        file.reviewFileFingerprint,
        file.collapsed,
        file.tooLarge,
        file.binary,
      ]),
    ]);
  });
  const gitlabFingerprints = ref<{ key: string; values: Map<string, string> }>();
  watch(
    gitlabFingerprintInput,
    async (input, _previous, onCleanup) => {
      if (!input) return;
      let active = true;
      onCleanup(() => (active = false));
      try {
        const files = (detail.value?.changedFiles || []) as Array<Record<string, unknown>>;
        const entries = await Promise.all(
          files.map(async (file) => {
            const path = normalizeReviewPath(String(file.path || ""));
            const fingerprint = await gitLabReviewFileFingerprint(file);
            return fingerprint ? ([path, fingerprint] as const) : undefined;
          }),
        );
        if (active) {
          gitlabFingerprints.value = {
            key: input,
            values: new Map(entries.filter((entry): entry is readonly [string, string] => !!entry)),
          };
        }
      } catch {
        if (active) gitlabFingerprints.value = { key: input, values: new Map() };
      }
    },
    { immediate: true },
  );

  const currentCheckpoint = computed(() => {
    if (isGitHub.value || isGitea.value) {
      const current = detail.value;
      if (!checkpointKey.value || !current) return undefined;
      const revision = isGitea.value
        ? current.giteaCheckpointComplete &&
          current.giteaRevision && {
            ...current.giteaRevision,
            mergeBaseSha: current.pullRequest?.mergeBaseSha,
          }
        : current.githubCheckpointComplete && current.githubDiffRevision;
      if (!revision) return undefined;
      return makeReviewCheckpoint(
        revision,
        current.changedFiles as ReviewCheckpointFile[],
        checkpointThreads.value.map(({ id, stamp }) => ({ id, stamp })),
      );
    }
    if (!checkpointKey.value) return undefined;
    const refs = detail.value?.diffRefs;
    if (
      !isGitLab.value ||
      detail.value?.diffPartial === true ||
      !refs?.headSha ||
      !refs.startSha ||
      !/^[a-f0-9]{40}$/i.test(refs.headSha) ||
      !/^[a-f0-9]{40}$/i.test(refs.startSha) ||
      gitlabFingerprints.value?.key !== gitlabFingerprintInput.value
    ) {
      return undefined;
    }
    const files = (detail.value?.changedFiles || []) as Array<Record<string, unknown>>;
    const checkpointFiles = gitLabCheckpointFiles(files, gitlabFingerprints.value.values);
    if (!checkpointFiles.length || checkpointFiles.some((file) => !file.path)) return undefined;
    return makeReviewCheckpoint(
      { headSha: refs.headSha, baseSha: refs.startSha, mergeBaseSha: refs.baseSha },
      checkpointFiles,
      checkpointThreads.value
        .filter(({ id }) => (typeof id === "string" ? !!id : Number.isSafeInteger(id) && id > 0))
        .map(({ id, stamp }) => ({ id, stamp })),
    );
  });

  const selectedCheckpointFile = computed(() => {
    const path = normalizeReviewPath(reviewUi.value?.reviewSelectedFile);
    return currentCheckpoint.value?.files.find((file) => file.path === path && file.reviewFileFingerprint);
  });

  function saveSelectedCheckpointFile() {
    const key = checkpointKey.value;
    const current = currentCheckpoint.value;
    const file = selectedCheckpointFile.value;
    if (!key || !current || !file || reviewCommitFilter.value) return;
    const threadIds = new Set(
      checkpointThreads.value
        .filter(({ path }) => path === file.path || path === file.previousPath)
        .map(({ id }) => id),
    );
    const history = checkpointHistory.value;
    const verifiedHistory =
      history?.state === "verified" &&
      history.key === checkpointHistoryKey.value &&
      checkpointHistoryState.value === "verified";
    const revision = verifiedHistory ? { ...current, mergeBaseSha: history.mergeBaseSha } : current;
    const saved = markReviewCheckpointFile(savedCheckpoint.value, revision, file.path, threadIds, verifiedHistory);
    if (!saved) return;
    try {
      writeReviewCheckpoint(key, { ...saved, savedAt: Date.now() });
    } catch (error) {
      checkpointMessage.value = "Could not save your local review checkpoint.";
      rlog("warn", "[review] could not save the local review checkpoint", { message: userFacingMessage(error, "") });
    }
  }

  const checkpointHistoryRequest = computed(() => {
    if (isGitea.value) return undefined;
    const saved = savedCheckpoint.value;
    const current = currentCheckpoint.value;
    if (!saved || !current || saved.headSha === current.headSha || saved.baseSha !== current.baseSha) return undefined;
    if (isGitLab.value) {
      const connection = gitlabReviewConnection.value;
      const request = gitLabReviewHistorySchema.safeParse({
        prKey: prKey.value,
        connectionId: workspace.value?.review?.connectionId,
        profileId: workspace.value?.profileId || "default",
        projectId: detail.value?.projectId,
        headSha: current.headSha,
        baseSha: current.baseSha,
        previousHeadSha: saved.headSha,
        previousBaseSha: saved.baseSha,
        previousMergeBaseSha: saved.mergeBaseSha,
      });
      return connection && request.success ? request.data : undefined;
    }
    const revision = detail.value?.githubDiffRevision;
    const parsed = gitHubReviewHistorySchema.safeParse({
      prKey: prKey.value,
      accountId: revision?.accountId,
      repositoryId: revision?.repositoryId,
      headSha: current.headSha,
      baseSha: current.baseSha,
      previousHeadSha: saved.headSha,
    });
    return parsed.success ? parsed.data : undefined;
  });
  const checkpointHistoryKey = computed(() => {
    const request = checkpointHistoryRequest.value;
    return request && JSON.stringify([checkpointKey.value, request]);
  });
  const checkpointHistory = ref<
    { key: string } & (GitHubReviewHistoryResult | GitLabReviewHistoryResult | { state: "checking" })
  >();
  watch([checkpointHistoryKey, showCheckpointChanges], async ([key, show], _previous, onCleanup) => {
    const api = appStore.getApi();
    const request = checkpointHistoryRequest.value;
    if (!key || !show || !request) return;
    if (checkpointHistory.value?.key === key && !["checking", "unavailable"].includes(checkpointHistory.value.state))
      return;
    if (!api || (isGitLab.value && !api.getGitLabReviewHistory) || (!isGitLab.value && !api.getGitHubReviewHistory)) {
      checkpointHistory.value = { key, state: "unavailable" };
      return;
    }
    const controller = new AbortController();
    let requestId: string | undefined;
    if (!isGitLab.value && api.cancelGitHubCheckDetail) requestId = crypto.randomUUID();
    onCleanup(() => {
      controller.abort();
      if (requestId) void api.cancelGitHubCheckDetail?.(requestId).catch(() => undefined);
    });
    checkpointHistory.value = { key, state: "checking" };
    try {
      let result: GitHubReviewHistoryResult | GitLabReviewHistoryResult;
      if (isGitLab.value) {
        result = await api.getGitLabReviewHistory!(gitLabReviewHistorySchema.parse(request), controller.signal);
      } else {
        result = await api.getGitHubReviewHistory!(
          { ...gitHubReviewHistorySchema.parse(request), ...(requestId && { requestId }) },
          controller.signal,
        );
      }
      if (!controller.signal.aborted) checkpointHistory.value = { key, ...result };
    } catch {
      if (!controller.signal.aborted) checkpointHistory.value = { key, state: "unavailable" };
    }
  });
  const checkpointHistoryState = computed(() => {
    const saved = savedCheckpoint.value;
    const current = currentCheckpoint.value;
    if (!saved || !current) return "unavailable";
    if (isGitLab.value) {
      if (saved.baseSha !== current.baseSha) return "base-changed";
      if (saved.headSha === current.headSha) {
        return !saved.mergeBaseSha || saved.mergeBaseSha === current.mergeBaseSha ? "verified" : "merge-base-changed";
      }
      const history = checkpointHistory.value;
      if (!history || history.key !== checkpointHistoryKey.value) return "unavailable";
      if (history.state === "verified" && saved.mergeBaseSha && history.mergeBaseSha !== saved.mergeBaseSha) {
        return "merge-base-changed";
      }
      return history.state;
    }
    if (saved.baseSha !== current.baseSha) return "base-changed";
    if (saved.mergeBaseSha && current.mergeBaseSha && saved.mergeBaseSha !== current.mergeBaseSha) {
      return "merge-base-changed";
    }
    if (saved.headSha === current.headSha) return "verified";
    if (isGitea.value) {
      // The pinned current PR's commit list can prove ancestry if it still contains the reviewed head.
      return detail.value?.commits?.some((commit: { id: string }) => commit.id === saved.headSha)
        ? "verified"
        : "unavailable";
    }
    const history = checkpointHistory.value;
    if (!history || history.key !== checkpointHistoryKey.value) return "unavailable";
    if (history.state === "verified" && saved.mergeBaseSha && history.mergeBaseSha !== saved.mergeBaseSha) {
      return "merge-base-changed";
    }
    return history.state;
  });
  const checkpointHistoryHint = computed(
    () =>
      ({
        checking: checkpointHistoryCheckingText(),
        rewritten: "The current revision does not build on the one you marked reviewed. All files are visible.",
        "merge-base-changed": "The merge base changed since my review. All files are visible.",
        "base-changed": "The base revision changed since my review. All files are visible.",
        unavailable: checkpointHistoryUnavailableText(),
        verified: "",
      })[checkpointHistoryState.value],
  );

  function checkpointHistoryCheckingText(): string {
    if (isGitLab.value) return "Verifying GitLab revision history…";
    return "Verifying GitHub revision history…";
  }

  function checkpointHistoryUnavailableText(): string {
    if (isGitea.value) return "Gitea revision history could not be verified. All files are visible.";
    if (isGitLab.value) return "GitLab revision continuity could not be verified. All files are visible.";
    return "GitHub revision history could not be verified. All files are visible.";
  }

  const checkpointThreadChanges = computed(() => {
    if (!savedCheckpoint.value || !checkpointKey.value) return undefined;
    const saved = savedCheckpoint.value;
    const threads = allThreads.value as ReviewCheckpointThread[];
    const paths = new Set(saved.files.flatMap((file) => [file.path, file.previousPath].filter(Boolean)));
    return compareReviewCheckpointThreads(
      saved,
      saved.scope === "selected-files"
        ? threads.filter((thread) => paths.has(normalizeReviewPath(thread.filePath)))
        : threads,
    );
  });

  const checkpointComparison = computed(() => {
    if (!savedCheckpoint.value || !currentCheckpoint.value) return undefined;
    const previousThreads = new Map(savedCheckpoint.value.threads.map((thread) => [thread.id, thread.stamp]));
    const attention = new Set(
      checkpointThreads.value
        .filter((thread) => thread.active || previousThreads.get(thread.id) !== thread.stamp)
        .map((thread) => thread.path),
    );
    for (const draft of allDrafts.value as ReviewBridgeDraft[]) {
      if (draft.filePath) attention.add(normalizeReviewPath(draft.filePath));
    }
    // An active thread anchored to a previous path still belongs to the renamed file.
    for (const file of (detail.value?.changedFiles ?? []) as ReviewCheckpointFile[]) {
      if (file.previousPath && attention.has(file.previousPath)) attention.add(file.path);
    }
    if (
      detail.value?.githubThreadsPartial === true ||
      ((isGitLab.value || isGitea.value) && detail.value?.threadsPartial === true)
    ) {
      for (const file of currentCheckpoint.value.files) attention.add(file.path);
    }
    return compareReviewCheckpoint(
      savedCheckpoint.value,
      currentCheckpoint.value,
      attention,
      checkpointHistoryState.value === "verified",
    );
  });

  const checkpointUnavailableMessage = computed(() => {
    if (!isGitLab.value) {
      return "The current GitHub file list could not be verified against the revision you marked reviewed.";
    }
    if (detail.value?.diffPartial === true) return "GitLab returned an incomplete diff. All files remain visible.";
    if (!detail.value?.diffRefs?.headSha || !detail.value?.diffRefs?.startSha) {
      return "GitLab has not prepared revision refs for this merge request. All files remain visible.";
    }
    return "GitLab did not return a complete file diff for this revision. All files remain visible.";
  });

  const visibleReviewTreeFiles = computed(() => {
    const comparison = showCheckpointChanges.value && !reviewCommitFilter.value && checkpointComparison.value;
    return comparison
      ? reviewTreeFiles.value.filter((file: { path: string }) => comparison.visible.has(file.path))
      : reviewTreeFiles.value;
  });

  function saveReviewCheckpoint() {
    const key = checkpointKey.value;
    const checkpoint = currentCheckpoint.value;
    if (!key || !checkpoint || reviewCommitFilter.value) return;
    const history = checkpointHistory.value;
    const saved =
      history?.state === "verified" && history.key === checkpointHistoryKey.value
        ? { ...checkpoint, mergeBaseSha: history.mergeBaseSha }
        : checkpoint;
    try {
      writeReviewCheckpoint(key, { ...saved, savedAt: Date.now() });
    } catch (error) {
      checkpointMessage.value = "Could not save your local review checkpoint.";
      rlog("warn", "[review] could not save the local review checkpoint", { message: userFacingMessage(error, "") });
    }
  }

  function latestReviewBridgeDraft(commentKey: string): ReviewBridgeDraft | null {
    return (
      ((reviewBridge.value.drafts || []) as ReviewBridgeDraft[]).find((draft) => draft.commentKey === commentKey) ||
      null
    );
  }

  return {
    checkpointKey,
    savedCheckpoint,
    showCheckpointChanges,
    showCheckpointThreadChanges,
    checkpointMessage,
    openCheckpointThreads,
    currentCheckpoint,
    selectedCheckpointFile,
    saveSelectedCheckpointFile,
    checkpointHistoryHint,
    checkpointThreadChanges,
    checkpointComparison,
    checkpointUnavailableMessage,
    visibleReviewTreeFiles,
    saveReviewCheckpoint,
    latestReviewBridgeDraft,
  };
}
