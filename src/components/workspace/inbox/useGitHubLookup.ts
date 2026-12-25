import { computed, ref, useId, nextTick } from "vue";
import {
  gitHubMergeRequestIdPattern,
  type GitHubClosedPullRequests,
  type GitHubMergeRequestInspection,
  type GitHubPullRequestLookup,
} from "../../../../electron/shared/github-pr-lookup.js";
import { gitHubWorkItemOrigin } from "../../../../electron/shared/github-work-item.js";
import { userFacingMessage } from "../../../lib/error-message.js";
import { readableGitHubFailure } from "../../../lib/github-failure.js";
import { rlog } from "../../../lib/renderer-log.js";
import type { useInboxPaneState } from "./useInboxPaneState.js";
import type { useGitLabLookup } from "./useGitLabLookup.js";
import type { SavedProviderSearch } from "./useInboxSavedSearches.js";
import type { InboxShared } from "./inbox-context.js";
import { canRunRepositoryActions, lostAnswerAs } from "../../../lib/repository-actions.js";

export type SavedPullRequestReference = { url: string; nodeId?: string; restId?: number };
export type PullRequestLookupPin = Pick<SavedProviderSearch, "head" | "base"> & { nodeId?: string; restId?: number };
export interface GitHubLookupDeps
  extends
    Pick<
      ReturnType<typeof useInboxPaneState>,
      | "appStore"
      | "lookupResult"
      | "lookupConnection"
      | "lookupAccount"
      | "notifications"
      | "lookupText"
      | "lookupOpen"
      | "lookupInput"
      | "connections"
      | "closeAllMenus"
      | "lookupRepository"
    >,
    Pick<ReturnType<typeof useGitLabLookup>, "lookupOrigin" | "lookupAccountScope"> {
  shared: InboxShared;
}

export function useGitHubLookup(ctx: GitHubLookupDeps) {
  const {
    shared,
    appStore,
    lookupResult,
    lookupConnection,
    lookupAccount,
    lookupOrigin,
    notifications,
    lookupAccountScope,
    lookupText,
    lookupOpen,
    lookupInput,
    connections,
    closeAllMenus,
    lookupRepository,
  } = ctx;

  const stackMergeCheckBusy = ref(false);
  const stackMergeHandoffUrl = ref("");
  const stackMergeCheckMessage = ref("");
  const mergeRequestId = ref("");
  const mergeRequestHintId = useId();
  const validMergeRequestId = computed(() => gitHubMergeRequestIdPattern.test(mergeRequestId.value));
  const mergeRequestInspection = ref<
    GitHubMergeRequestInspection & { currentHeadSha?: string; pendingForCurrentHead: boolean }
  >();
  const mergeRequestError = ref("");
  const mergeRequestBusy = ref(false);
  const mergeRequestStatusLabels = {
    pending: "Pending",
    merged: "Merged",
    enqueued: "Added to merge queue",
    failed: "Failed",
    "not-found": "Result not found or expired",
    unavailable: "Result unavailable",
  };
  const mergeActionLabels = { default: "Repository default", direct_merge: "Direct merge", merge_queue: "Merge queue" };
  const mergeQueueStatusLabels = {
    enqueued: "In merge queue",
    "not-enqueued": "Outside merge queue",
    unknown: "Unknown",
  };
  const stackRetryBusy = ref(false);
  const stackRetryMessage = ref("");

  const lookupError = ref("");
  const lookupUnfollowed = ref(false);
  const lookupBusy = ref(false);
  const followLookupBusy = ref(false);
  const canFollowLookup = computed(
    () => canRunRepositoryActions() && Boolean(appStore.getApi()?.setGitHubPullRequestFollow),
  );
  const lookupLinkCopied = ref(false);
  const lookupFiles = ref<GitHubPullRequestLookup["files"]>();
  const lookupFilesOpen = ref(false);
  const lookupFilesTruncated = ref(false);
  const lookupFilesNextPage = ref<number>();
  const lookupFile = ref("");
  const lookupPatch = ref<{ path: string; patch: string; additions?: number; deletions?: number }>();
  const lookupSplit = ref(false);
  const lookupHideWhitespace = ref(false);
  const lookupWrap = ref<boolean>();
  const lookupDiffError = ref("");
  const lookupDiffLoading = ref(false);

  function onLookupFilesToggle(event: Event) {
    lookupFilesOpen.value = (event.currentTarget as HTMLDetailsElement).open;
    if (lookupFilesOpen.value && !lookupFiles.value && !lookupDiffLoading.value) {
      void loadLookupDiff();
    }
  }
  function openLookupPatch(path: string) {
    lookupFile.value = path;
    lookupPatch.value = undefined;
    if (path) return loadLookupDiff(path);
  }
  async function loadLookupDiff(filePath?: string, fileListPage?: number) {
    const api = appStore.getApi();
    const result = lookupResult.value;
    if (!api?.lookupGitHubPullRequest || !result) return;
    shared.lookupDiffRead?.abort();
    const controller = new AbortController();
    shared.lookupDiffRead = controller;
    const request = ++shared.lookupDiffGeneration;
    lookupDiffError.value = "";
    lookupDiffLoading.value = true;
    try {
      const diff = await api.lookupGitHubPullRequest(
        {
          connectionId: lookupConnection.value,
          reference: result.webUrl,
          ...(result.headSha && { expectedHeadSha: result.headSha }),
          ...(result.baseSha && { expectedBaseSha: result.baseSha }),
          ...(result.pullRequestNodeId && { expectedDiffNodeId: result.pullRequestNodeId }),
          ...(result.pullRequestRestId !== undefined && { expectedDiffRestId: result.pullRequestRestId }),
          ...(filePath ? { filePath } : { includeFiles: true }),
          ...(fileListPage && { fileListPage }),
        },
        controller.signal,
      );
      if (controller.signal.aborted || request !== shared.lookupDiffGeneration) return;
      if (
        diff.prKey.toLowerCase() !== result.prKey.toLowerCase() ||
        (result.pullRequestNodeId && result.pullRequestNodeId !== diff.pullRequestNodeId) ||
        (result.pullRequestRestId !== undefined && result.pullRequestRestId !== diff.pullRequestRestId) ||
        (result.headSha && result.headSha !== diff.headSha) ||
        (result.baseSha && result.baseSha !== diff.baseSha)
      ) {
        throw new Error("The pull request revision changed. Refresh the PR preview before viewing its diff.");
      }
      if (filePath) {
        lookupPatch.value = diff.patch
          ? { path: filePath, patch: diff.patch, additions: diff.patchAdditions, deletions: diff.patchDeletions }
          : undefined;
      } else {
        const files = new Map((fileListPage ? lookupFiles.value || [] : []).map((file) => [file.path, file]));
        for (const file of diff.files || []) files.set(file.path, file);
        lookupFiles.value = [...files.values()];
        lookupFilesNextPage.value =
          diff.filesNextPage && diff.filesNextPage > (fileListPage ?? 1) ? diff.filesNextPage : undefined;
        lookupFilesTruncated.value = Boolean(diff.filesTruncated);
      }
    } catch (error) {
      if (controller.signal.aborted || request !== shared.lookupDiffGeneration) return;
      lookupDiffError.value = readableGitHubFailure(userFacingMessage(error, "GitHub could not load the diff."));
    } finally {
      if (shared.lookupDiffRead === controller) shared.lookupDiffRead = undefined;
      if (request === shared.lookupDiffGeneration) lookupDiffLoading.value = false;
    }
  }
  const savedLookupKey = computed(() => {
    const account = lookupAccount.value;
    return account?.enabled !== false && account?.id && account.currentUserLogin && lookupOrigin.value
      ? `strideterm.github-saved-prs.${encodeURIComponent(
          JSON.stringify([
            appStore.myActiveProfileId || "default",
            account.id,
            account.currentUserLogin,
            lookupOrigin.value,
          ]),
        )}`
      : "";
  });
  const savedLookupLimit = 20;
  const savedLookupReferences = ref<SavedPullRequestReference[]>([]);
  function savedLookupLabel(value: string) {
    return new URL(value).pathname.slice(1).replace("/pull/", "#");
  }
  function isSavedLookupReference(value: unknown): value is string {
    if (
      !lookupOrigin.value ||
      typeof value !== "string" ||
      value.length > 512 ||
      gitHubWorkItemOrigin(value) !== lookupOrigin.value
    )
      return false;
    return /^\/[a-z\d-]+\/[a-z\d_.-]+\/pull\/[1-9]\d{0,15}$/i.test(new URL(value).pathname);
  }
  function savedLookupIdentityKey(key: string) {
    return `${key}.identity`;
  }
  function readSavedLookupReferences(key: string): SavedPullRequestReference[] {
    if (!key) return [];
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(key) || "[]");
      if (!Array.isArray(stored)) return [];
      const identities = new Map<string, { nodeId?: unknown; restId?: unknown }>();
      try {
        const pairs: unknown = JSON.parse(localStorage.getItem(savedLookupIdentityKey(key)) || "[]");
        if (Array.isArray(pairs)) {
          for (const pair of pairs as unknown[]) {
            if (!Array.isArray(pair)) continue;
            const [url, identity] = pair as unknown[];
            if (!isSavedLookupReference(url) || !identity || typeof identity !== "object") continue;
            identities.set(url.toLowerCase(), identity);
          }
        }
      } catch {
        // Keep reading saved URLs if the optional identity data cannot be read.
      }
      const references = new Map<string, SavedPullRequestReference>();
      for (const value of stored as unknown[]) {
        const entry = typeof value === "string" ? { url: value } : value;
        if (
          !entry ||
          typeof entry !== "object" ||
          !("url" in entry) ||
          !isSavedLookupReference(entry.url) ||
          references.has(entry.url.toLowerCase())
        )
          continue;
        const { url } = entry;
        const identity = identities.get(url.toLowerCase());
        const nodeId = "nodeId" in entry ? entry.nodeId : identity?.nodeId;
        const restId = "restId" in entry ? entry.restId : identity?.restId;
        references.set(url.toLowerCase(), {
          url,
          ...(typeof nodeId === "string" && nodeId.length > 0 && nodeId.length <= 500 && { nodeId }),
          ...(typeof restId === "number" && Number.isSafeInteger(restId) && restId > 0 && { restId }),
        });
        if (references.size >= savedLookupLimit) break;
      }
      return [...references.values()];
    } catch {
      // A corrupt or inaccessible local list does not block pull request lookup.
    }
    return [];
  }
  const canSaveLookup = computed(
    () =>
      Boolean(savedLookupKey.value) &&
      isSavedLookupReference(lookupResult.value?.webUrl) &&
      savedLookupReferences.value.length < savedLookupLimit,
  );
  const lookupAlreadySaved = computed(() =>
    savedLookupReferences.value.some(
      (reference) => reference.url.toLowerCase() === lookupResult.value?.webUrl.toLowerCase(),
    ),
  );
  function updateSavedLookupReference(reference: string, save: boolean) {
    const key = savedLookupKey.value;
    if (!key || !isSavedLookupReference(reference)) return;
    const stored = readSavedLookupReferences(key);
    const remaining = stored.filter((entry) => entry.url.toLowerCase() !== reference.toLowerCase());
    const result = lookupResult.value;
    if (save && result?.webUrl !== reference) return;
    const references =
      save && result
        ? [
            {
              url: reference,
              ...(result.pullRequestNodeId && { nodeId: result.pullRequestNodeId }),
              ...(result.pullRequestRestId !== undefined && { restId: result.pullRequestRestId }),
            },
            ...remaining,
          ]
        : remaining;
    if (references.length > savedLookupLimit) {
      savedLookupReferences.value = stored;
      return;
    }
    try {
      const identityKey = savedLookupIdentityKey(key);
      const identities = references
        .filter(({ nodeId, restId }) => nodeId || restId !== undefined)
        .map(({ url, nodeId, restId }) => [url, { nodeId, restId }]);
      if (identities.length) localStorage.setItem(identityKey, JSON.stringify(identities));
      else localStorage.removeItem(identityKey);
      if (references.length) localStorage.setItem(key, JSON.stringify(references.map((entry) => entry.url)));
      else localStorage.removeItem(key);
      savedLookupReferences.value = references;
    } catch (error) {
      notifications.showError("Could not update saved pull requests", error);
    }
  }

  async function lookupFromLink(reference: string, pin?: PullRequestLookupPin) {
    const scope = lookupAccountScope.value;
    const profile = appStore.myActiveProfileId;
    lookupText.value = reference;
    await nextTick();
    if (
      scope === lookupAccountScope.value &&
      profile === appStore.myActiveProfileId &&
      lookupText.value === reference
    ) {
      await findPullRequest(pin);
    }
  }

  function invalidatePrLookup(): void {
    shared.lookupRead?.abort();
    shared.lookupDiffRead?.abort();
    shared.lookupGeneration++;
    lookupResult.value = null;
    lookupError.value = "";
    lookupUnfollowed.value = false;
    lookupBusy.value = false;
  }

  const closedPullRequests = ref<GitHubClosedPullRequests | null>(null);
  const closedBusy = ref(false);
  /** Which button the running load belongs to: only that one says it is working. */
  const closedLoadingMore = ref(false);
  const closedError = ref("");
  async function findClosedPullRequests(page?: number) {
    const api = appStore.getApi();
    if (
      !api?.listGitHubClosedPullRequests ||
      !lookupAccount.value ||
      lookupAccount.value.enabled === false ||
      closedBusy.value
    )
      return;
    const previous = page ? closedPullRequests.value : null;
    if (page && previous?.nextPage !== page) return;
    const generation = ++shared.closedGeneration;
    closedBusy.value = true;
    closedLoadingMore.value = Boolean(page);
    closedError.value = "";
    try {
      const result = await api.listGitHubClosedPullRequests({
        connectionId: lookupConnection.value,
        ...(page && { page }),
      });
      if (generation !== shared.closedGeneration) return;
      if (!previous) {
        closedPullRequests.value = result;
        return;
      }
      const items = new Map(previous.items.map((item) => [item.webUrl.toLowerCase(), item]));
      for (const item of result.items) {
        const key = item.webUrl.toLowerCase();
        const existing = items.get(key);
        if (!existing || Date.parse(item.closedAt) > Date.parse(existing.closedAt)) items.set(key, item);
      }
      closedPullRequests.value = {
        ...result,
        items: [...items.values()].sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt)),
        partial: previous.partial || result.partial || items.size < previous.items.length + result.items.length,
      };
    } catch (error) {
      if (generation === shared.closedGeneration)
        closedError.value = userFacingMessage(error, "Could not load closed pull requests.");
    } finally {
      if (generation === shared.closedGeneration) {
        closedBusy.value = false;
        closedLoadingMore.value = false;
      }
    }
  }
  async function previewClosedPullRequest(url: string) {
    lookupOpen.value = true;
    await lookupFromLink(url);
    lookupInput.value?.focus();
  }

  function ensureLookupAccount() {
    if (!connections.value.some((item) => item.id === lookupConnection.value && item.enabled !== false)) {
      lookupConnection.value = connections.value.find((item) => item.enabled !== false)?.id || "";
    }
  }
  function togglePrLookup() {
    lookupOpen.value = !lookupOpen.value;
    closeAllMenus();
    if (lookupOpen.value) {
      ensureLookupAccount();
      void nextTick(() => lookupInput.value?.focus());
    } else {
      shared.lookupRead?.abort();
      shared.lookupDiffRead?.abort();
      shared.stackMergeRead?.abort();
      shared.mergeRequestRead?.abort();
      lookupBusy.value = false;
      lookupDiffLoading.value = false;
      shared.mergeRequestGeneration++;
      mergeRequestBusy.value = false;
      shared.stackMergeCheckGeneration++;
      stackMergeCheckBusy.value = false;
      stackMergeHandoffUrl.value = "";
      stackMergeCheckMessage.value = "";
    }
  }
  async function copyLookupLink(): Promise<void> {
    const result = lookupResult.value;
    if (!result) return;
    lookupLinkCopied.value = false;
    const copied = await notifications.runWithToast("Could not copy the pull request link", () =>
      navigator.clipboard.writeText(result.webUrl),
    );
    if (copied && lookupResult.value === result) lookupLinkCopied.value = true;
  }
  async function checkStackMergeScope(): Promise<void> {
    const result = lookupResult.value;
    const api = appStore.getApi();
    if (
      !result ||
      result.stack?.status !== "member" ||
      !result.stack.mergeScope ||
      !api?.lookupGitHubPullRequest ||
      stackMergeCheckBusy.value ||
      mergeRequestBusy.value ||
      mergeRequestInspection.value?.pendingForCurrentHead
    )
      return;
    const { stack } = result;
    const previous = stack.mergeScope;
    const generation = ++shared.stackMergeCheckGeneration;
    const controller = new AbortController();
    shared.stackMergeRead = controller;
    stackMergeCheckBusy.value = true;
    stackMergeHandoffUrl.value = "";
    stackMergeCheckMessage.value = "";
    try {
      const fresh = await api.lookupGitHubPullRequest(
        {
          connectionId: lookupConnection.value,
          reference: result.webUrl,
          includeStack: true,
          ...(result.pullRequestNodeId && { expectedDiffNodeId: result.pullRequestNodeId }),
          ...(result.pullRequestRestId !== undefined && { expectedDiffRestId: result.pullRequestRestId }),
        },
        controller.signal,
      );
      if (generation !== shared.stackMergeCheckGeneration || lookupResult.value !== result) return;
      if (
        fresh.prKey !== result.prKey ||
        fresh.webUrl !== result.webUrl ||
        (result.pullRequestNodeId && fresh.pullRequestNodeId !== result.pullRequestNodeId) ||
        (result.pullRequestRestId !== undefined && fresh.pullRequestRestId !== result.pullRequestRestId)
      ) {
        throw new Error("GitHub did not confirm the selected pull request.");
      }
      if (fresh.mergeQueue === "enqueued") {
        lookupResult.value = fresh;
        return;
      }
      const current = fresh.stack?.status === "member" ? fresh.stack.mergeScope : undefined;
      const sameScope =
        fresh.state === "open" &&
        !fresh.draft &&
        fresh.stack?.status === "member" &&
        fresh.stack.number === stack.number &&
        fresh.stack.trunk === stack.trunk &&
        current &&
        previous &&
        current.stackId === previous.stackId &&
        current.target === previous.target &&
        fresh.pullRequestNodeId === result.pullRequestNodeId &&
        fresh.sourceRepository === result.sourceRepository &&
        fresh.sourceBranch === result.sourceBranch &&
        fresh.targetBranch === result.targetBranch &&
        fresh.baseSha &&
        fresh.headSha &&
        fresh.baseSha === result.baseSha &&
        fresh.headSha === result.headSha &&
        current.layers.length === previous.layers.length &&
        current.layers.every((layer, index) => {
          const expected = previous.layers[index];
          return (
            layer.number === expected.number &&
            layer.nodeId === expected.nodeId &&
            layer.restId === expected.restId &&
            layer.headSha === expected.headSha &&
            layer.baseSha === expected.baseSha &&
            layer.sourceBranch === expected.sourceBranch &&
            layer.targetBranch === expected.targetBranch &&
            layer.sourceRepositoryId === expected.sourceRepositoryId &&
            layer.targetRepositoryId === expected.targetRepositoryId &&
            layer.draft === expected.draft
          );
        });
      if (sameScope) {
        stackMergeHandoffUrl.value = fresh.webUrl;
      } else {
        lookupResult.value = fresh;
        stackMergeCheckMessage.value = "Merge scope changed or could not be verified. Review the current pull request.";
      }
    } catch (error) {
      if (generation === shared.stackMergeCheckGeneration && lookupResult.value === result) {
        stackMergeCheckMessage.value = readableGitHubFailure(
          userFacingMessage(error, "Could not recheck the merge scope."),
        );
      }
    } finally {
      if (shared.stackMergeRead === controller) shared.stackMergeRead = undefined;
      if (generation === shared.stackMergeCheckGeneration && lookupResult.value === result)
        stackMergeCheckBusy.value = false;
    }
  }

  async function inspectLookupMergeRequest(): Promise<void> {
    const result = lookupResult.value;
    const api = appStore.getApi();
    if (!result || !validMergeRequestId.value || !api?.lookupGitHubPullRequest || mergeRequestBusy.value) return;
    const generation = ++shared.mergeRequestGeneration;
    const controller = new AbortController();
    shared.mergeRequestRead = controller;
    mergeRequestBusy.value = true;
    mergeRequestError.value = "";
    try {
      const inspected = await api.lookupGitHubPullRequest(
        {
          connectionId: lookupConnection.value,
          reference: result.webUrl,
          mergeRequestId: mergeRequestId.value,
          ...(result.pullRequestNodeId && { expectedDiffNodeId: result.pullRequestNodeId }),
          ...(result.pullRequestRestId !== undefined && { expectedDiffRestId: result.pullRequestRestId }),
        },
        controller.signal,
      );
      if (generation !== shared.mergeRequestGeneration || lookupResult.value !== result) return;
      if (
        inspected.prKey !== result.prKey ||
        inspected.webUrl !== result.webUrl ||
        (result.pullRequestNodeId && inspected.pullRequestNodeId !== result.pullRequestNodeId) ||
        (result.pullRequestRestId !== undefined && inspected.pullRequestRestId !== result.pullRequestRestId) ||
        !inspected.mergeRequest
      ) {
        throw new Error("Merge request status is unavailable for the selected pull request.");
      }
      const { request } = inspected.mergeRequest;
      const pendingForCurrentHead =
        request.status === "pending" && inspected.headSha?.toLowerCase() === request.expectedHeadSha.toLowerCase();
      if (
        result.stack?.status === "member" &&
        (pendingForCurrentHead ||
          inspected.mergeRequest.pullRequestState !== "open" ||
          inspected.mergeRequest.queue === "enqueued" ||
          inspected.draft ||
          inspected.headSha !== result.headSha ||
          inspected.sourceRepository !== result.sourceRepository ||
          inspected.sourceBranch !== result.sourceBranch ||
          inspected.baseSha !== result.baseSha ||
          inspected.targetBranch !== result.targetBranch)
      ) {
        shared.stackMergeRead?.abort();
        shared.stackMergeCheckGeneration++;
        stackMergeCheckBusy.value = false;
        stackMergeHandoffUrl.value = "";
        stackMergeCheckMessage.value = pendingForCurrentHead
          ? "A merge request is pending for this revision."
          : "Pull request state changed. Recheck the merge scope.";
      }
      const currentHeadSha =
        request.status === "pending" && inspected.headSha?.toLowerCase() !== request.expectedHeadSha.toLowerCase()
          ? inspected.headSha
          : undefined;
      mergeRequestInspection.value = { ...inspected.mergeRequest, currentHeadSha, pendingForCurrentHead };
    } catch (error) {
      if (generation === shared.mergeRequestGeneration) {
        mergeRequestError.value = readableGitHubFailure(
          userFacingMessage(error, "Could not check merge request status."),
        );
      }
    } finally {
      if (shared.mergeRequestRead === controller) shared.mergeRequestRead = undefined;
      if (generation === shared.mergeRequestGeneration) mergeRequestBusy.value = false;
    }
  }

  async function retryStackRegistration(): Promise<void> {
    const result = lookupResult.value;
    const api = appStore.getApi();
    if (!result?.stackRegistrationPending || !api?.retryGitHubStackRegistration || stackRetryBusy.value) return;
    const connectionId = lookupConnection.value;
    stackRetryBusy.value = true;
    try {
      const retry = await api.retryGitHubStackRegistration({
        connectionId,
        reference: result.webUrl,
        ...(result.pullRequestNodeId && { expectedNodeId: result.pullRequestNodeId }),
        ...(result.pullRequestRestId !== undefined && { expectedRestId: result.pullRequestRestId }),
      });
      if (lookupResult.value !== result) return;
      if (retry.status === "registered") {
        result.stackRegistrationPending = false;
        result.stack = undefined;
        const message = `Registered in stack #${retry.stackNumber}.`;
        stackRetryMessage.value = message;
        const refreshed = await api
          .lookupGitHubPullRequest?.({
            connectionId,
            reference: result.webUrl,
            includeStack: true,
          })
          .catch(() => undefined);
        if (
          lookupResult.value === result &&
          refreshed?.prKey === result.prKey &&
          refreshed.webUrl === result.webUrl &&
          (!result.pullRequestNodeId || refreshed.pullRequestNodeId === result.pullRequestNodeId) &&
          (result.pullRequestRestId === undefined || refreshed.pullRequestRestId === result.pullRequestRestId) &&
          refreshed.stack?.status === "member" &&
          refreshed.stack.number === retry.stackNumber
        ) {
          lookupResult.value = { ...refreshed, stackRegistrationPending: false };
          stackRetryMessage.value = message;
        }
      } else {
        stackRetryMessage.value = "Stack registration is still pending.";
      }
    } catch (error) {
      if (lookupResult.value === result) notifications.showError("Could not register the GitHub stack", error);
    } finally {
      stackRetryBusy.value = false;
    }
  }

  async function toggleLookupFollow(): Promise<void> {
    const result = lookupResult.value;
    const api = appStore.getApi();
    if (!result || !api?.setGitHubPullRequestFollow || followLookupBusy.value) return;
    followLookupBusy.value = true;
    try {
      const updated = await api
        .setGitHubPullRequestFollow({
          connectionId: lookupConnection.value,
          reference: result.webUrl,
          follow: !result.followed,
          ...(result.pullRequestNodeId && { expectedNodeId: result.pullRequestNodeId }),
          ...(result.pullRequestRestId !== undefined && { expectedRestId: result.pullRequestRestId }),
        })
        .catch(lostAnswerAs("The change may have been saved. Find the pull request again and check it."));
      if (lookupResult.value === result) result.followed = updated.followed;
    } catch (error) {
      if (lookupResult.value === result) notifications.showError("Could not update pull request following", error);
    } finally {
      followLookupBusy.value = false;
    }
  }

  async function unfollowFailedLookup(): Promise<void> {
    const api = appStore.getApi();
    if (!lookupError.value || !api?.setGitHubPullRequestFollow || followLookupBusy.value) return;
    const generation = shared.lookupGeneration;
    const reference =
      lookupRepository.value && /^#?\d+$/.test(lookupText.value)
        ? `${lookupRepository.value}#${lookupText.value.replace(/^#/, "")}`
        : lookupText.value;
    followLookupBusy.value = true;
    try {
      await api
        .setGitHubPullRequestFollow({ connectionId: lookupConnection.value, reference, follow: false })
        .catch(lostAnswerAs("The change may have been saved. Find the pull request again and check it."));
      if (generation === shared.lookupGeneration) lookupUnfollowed.value = true;
    } catch (error) {
      if (generation === shared.lookupGeneration)
        notifications.showError("Could not stop following the pull request", error);
    } finally {
      followLookupBusy.value = false;
    }
  }

  async function findPullRequest(pin?: PullRequestLookupPin) {
    shared.lookupRead?.abort();
    const controller = new AbortController();
    shared.lookupRead = controller;
    const request = ++shared.lookupGeneration;
    lookupBusy.value = true;
    lookupError.value = "";
    lookupUnfollowed.value = false;
    lookupResult.value = null;
    try {
      const api = appStore.getApi();
      if (!api?.lookupGitHubPullRequest) throw new Error("Pull request lookup is unavailable in this client.");
      const result = await api.lookupGitHubPullRequest(
        {
          connectionId: lookupConnection.value,
          reference: lookupText.value,
          includeStack: true,
          ...(pin?.nodeId && { expectedDiffNodeId: pin.nodeId }),
          ...(pin?.restId !== undefined && { expectedDiffRestId: pin.restId }),
          ...(lookupRepository.value && { repository: lookupRepository.value }),
        },
        controller.signal,
      );
      if (controller.signal.aborted || request !== shared.lookupGeneration) return;
      if (
        (pin?.nodeId && pin.nodeId !== result.pullRequestNodeId) ||
        (pin?.restId !== undefined && pin.restId !== result.pullRequestRestId)
      ) {
        rlog("warn", "[github-pr] lookup result did not match the pinned pull request", { reason: "identity" });
        throw new Error("The pull request identity changed. Reload the stack before continuing.");
      }
      if ((pin?.head && pin.head !== result.sourceBranch) || (pin?.base && pin.base !== result.targetBranch)) {
        rlog("warn", "[github-pr] lookup result did not match the pinned pull request", { reason: "branches" });
        throw new Error("The pull request no longer matches the selected branches.");
      }
      lookupResult.value = result;
    } catch (error) {
      if (!controller.signal.aborted && request === shared.lookupGeneration) {
        // One surface: the lookup panel shows the error inline (a toast would repeat it). A failing request is
        // already logged by its IPC handler; the checks below are local, so they log themselves.
        lookupError.value = readableGitHubFailure(userFacingMessage(error, "GitHub could not find this pull request."));
      }
    } finally {
      if (shared.lookupRead === controller) shared.lookupRead = undefined;
      if (request === shared.lookupGeneration) lookupBusy.value = false;
    }
  }

  return {
    stackMergeCheckBusy,
    stackMergeHandoffUrl,
    stackMergeCheckMessage,
    mergeRequestId,
    mergeRequestHintId,
    validMergeRequestId,
    mergeRequestInspection,
    mergeRequestError,
    mergeRequestBusy,
    mergeRequestStatusLabels,
    mergeActionLabels,
    mergeQueueStatusLabels,
    stackRetryBusy,
    stackRetryMessage,
    lookupError,
    lookupUnfollowed,
    lookupBusy,
    followLookupBusy,
    canFollowLookup,
    lookupLinkCopied,
    lookupFiles,
    lookupFilesOpen,
    lookupFilesTruncated,
    lookupFilesNextPage,
    lookupFile,
    lookupPatch,
    lookupSplit,
    lookupHideWhitespace,
    lookupWrap,
    lookupDiffError,
    lookupDiffLoading,
    onLookupFilesToggle,
    openLookupPatch,
    loadLookupDiff,
    savedLookupKey,
    savedLookupLimit,
    savedLookupReferences,
    savedLookupLabel,
    savedLookupIdentityKey,
    readSavedLookupReferences,
    canSaveLookup,
    lookupAlreadySaved,
    updateSavedLookupReference,
    lookupFromLink,
    invalidatePrLookup,
    closedPullRequests,
    closedBusy,
    closedLoadingMore,
    closedError,
    findClosedPullRequests,
    previewClosedPullRequest,
    ensureLookupAccount,
    togglePrLookup,
    copyLookupLink,
    checkStackMergeScope,
    inspectLookupMergeRequest,
    retryStackRegistration,
    toggleLookupFollow,
    unfollowFailedLookup,
    findPullRequest,
  };
}
