import { computed, ref, nextTick } from "vue";
import {
  gitLabMergeRequestSearchAuthorPattern,
  gitLabMergeRequestSearchBranchPattern,
  gitLabMergeRequestSearchLabelPattern,
  gitLabMergeRequestSearchStates,
  gitLabMergeRequestSearchTitlePattern,
  type GitLabMergeRequestSearchState,
} from "../../../../electron/shared/gitlab-merge-request-discovery.js";
import { gitHubWorkItemOrigin } from "../../../../electron/shared/github-work-item.js";
import { userFacingMessage } from "../../../lib/error-message.js";
import type {
  GitLabMergeRequestPreview,
  GitLabMergeRequestSearchItem,
  GitLabMergeRequestSearchResult,
} from "../../../../electron/shared/gitlab-merge-request-discovery.js";
import type { useInboxPaneState } from "./useInboxPaneState.js";
import type { InboxShared } from "./inbox-context.js";
import { lostAnswerAs } from "../../../lib/repository-actions.js";

export type SavedGitLabSearch = {
  query: string;
  state: GitLabMergeRequestSearchState;
  draft?: boolean;
  author?: string;
  label?: string;
  head?: string;
  base?: string;
};
export type SavedGitLabMergeRequest = {
  reference: string;
  projectPath: string;
  projectId: number;
  iid: number;
  title: string;
  headSha?: string;
};
export interface GitLabLookupDeps extends Pick<
  ReturnType<typeof useInboxPaneState>,
  "lookupAccount" | "appStore" | "notifications" | "lookupConnection"
> {
  shared: InboxShared;
}

export function useGitLabLookup(ctx: GitLabLookupDeps) {
  const { shared, lookupAccount, appStore, notifications, lookupConnection } = ctx;

  const gitlabSearchConnectionScope = computed(() => {
    const account = lookupAccount.value;
    return account?.enabled !== false && account?.id && account.hostUrl
      ? JSON.stringify([
          account.id,
          account.currentUserId || account.userId || "",
          account.currentUserLogin || account.login || "",
          account.hostUrl,
          account.apiBaseUrl,
          account.tokenRef,
          account.connectionScopeRevision,
          account.projectFilters,
        ])
      : "";
  });
  const gitlabSavedSearchKey = computed(() =>
    gitlabSearchConnectionScope.value
      ? `strideterm.gitlab-title-searches.${encodeURIComponent(
          JSON.stringify([appStore.myActiveProfileId || "default", gitlabSearchConnectionScope.value]),
        )}`
      : "",
  );
  const gitlabSearchQuery = ref("");
  const gitlabPreviewReference = ref("");
  const gitlabSearchState = ref<GitLabMergeRequestSearchState>("all");
  const gitlabSearchStateOptions = [
    { value: "all", label: "Any state" },
    { value: "opened", label: "Open" },
    { value: "closed", label: "Closed" },
    { value: "merged", label: "Merged" },
  ];
  const gitlabSearchDraft = ref<boolean>();
  const gitlabSearchDraftOptions = [
    { value: "all", label: "Any draft status" },
    { value: "true", label: "Draft" },
    { value: "false", label: "Ready for review" },
  ];
  const gitlabSearchAuthor = ref("");
  const gitlabSearchLabel = ref("");
  const gitlabSearchHead = ref("");
  const gitlabSearchBase = ref("");
  const gitlabSearchResult = ref<GitLabMergeRequestSearchResult | null>(null);
  const gitlabSearchBusy = ref(false);
  const gitlabSearchError = ref("");
  const gitlabSearchStateLabels: Record<GitLabMergeRequestSearchState, string> = {
    all: "Any state",
    opened: "Open",
    closed: "Closed",
    merged: "Merged",
  };
  const currentGitLabSearch = computed<SavedGitLabSearch>(() => ({
    query: gitlabSearchQuery.value,
    state: gitlabSearchState.value,
    ...(gitlabSearchDraft.value !== undefined && { draft: gitlabSearchDraft.value }),
    ...(gitlabSearchAuthor.value && { author: gitlabSearchAuthor.value.toLowerCase() }),
    ...(gitlabSearchLabel.value && { label: gitlabSearchLabel.value }),
    ...(gitlabSearchHead.value && { head: gitlabSearchHead.value }),
    ...(gitlabSearchBase.value && { base: gitlabSearchBase.value }),
  }));
  const gitlabSavedSearchLimit = 20;
  const gitlabSavedSearches = ref<SavedGitLabSearch[]>([]);
  function gitlabSearchKeyOf(search: SavedGitLabSearch): string {
    return JSON.stringify([
      search.query,
      search.state,
      search.draft,
      search.author?.toLowerCase(),
      search.label?.toLowerCase(),
      search.head,
      search.base,
    ]);
  }
  function savedGitLabSearchLabel(search: SavedGitLabSearch): string {
    return [
      search.query,
      ...(search.state !== "all" ? [gitlabSearchStateLabels[search.state]] : []),
      ...(search.draft === undefined ? [] : [search.draft ? "Draft" : "Ready for review"]),
      ...(search.author ? [`@${search.author}`] : []),
      ...(search.label ? [search.label] : []),
      ...(search.head ? [`From ${search.head}`] : []),
      ...(search.base ? [`Into ${search.base}`] : []),
    ]
      .filter(Boolean)
      .join(" · ");
  }
  function isValidGitLabSearch(value: unknown): value is SavedGitLabSearch {
    if (!value || typeof value !== "object") return false;
    const { query, state, author, head, base, label, draft } = value as Partial<SavedGitLabSearch>;
    const validBranch = (branch: unknown) =>
      branch === undefined || (typeof branch === "string" && gitLabMergeRequestSearchBranchPattern.test(branch));
    return (
      typeof query === "string" &&
      query.length <= 120 &&
      query === query.trim() &&
      ((query.length >= 2 && gitLabMergeRequestSearchTitlePattern.test(query)) ||
        (query === "" && Boolean(head || base || author || label || draft !== undefined))) &&
      state !== undefined &&
      gitLabMergeRequestSearchStates.includes(state) &&
      (draft === undefined || typeof draft === "boolean") &&
      (author === undefined || (typeof author === "string" && gitLabMergeRequestSearchAuthorPattern.test(author))) &&
      (label === undefined ||
        (typeof label === "string" && label === label.trim() && gitLabMergeRequestSearchLabelPattern.test(label))) &&
      validBranch(head) &&
      validBranch(base)
    );
  }
  const validGitLabSearch = computed(() => isValidGitLabSearch(currentGitLabSearch.value));
  function readGitLabSavedSearches(key: string): SavedGitLabSearch[] {
    if (!key) return [];
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(key) || "[]");
      if (!Array.isArray(stored)) return [];
      const searches = new Map<string, SavedGitLabSearch>();
      for (const search of stored.slice(0, gitlabSavedSearchLimit)) {
        if (!isValidGitLabSearch(search)) continue;
        const normalized: SavedGitLabSearch = {
          query: search.query,
          state: search.state,
          ...(search.draft !== undefined && { draft: search.draft }),
          ...(search.author && { author: search.author.toLowerCase() }),
          ...(search.label && { label: search.label }),
          ...(search.head && { head: search.head }),
          ...(search.base && { base: search.base }),
        };
        searches.set(gitlabSearchKeyOf(normalized), normalized);
      }
      return [...searches.values()];
    } catch {
      return [];
    }
  }
  const canSaveGitLabSearch = computed(
    () =>
      Boolean(gitlabSavedSearchKey.value) &&
      validGitLabSearch.value &&
      gitlabSavedSearches.value.length < gitlabSavedSearchLimit &&
      !gitlabSavedSearches.value.some(
        (search) => gitlabSearchKeyOf(search) === gitlabSearchKeyOf(currentGitLabSearch.value),
      ),
  );
  function updateSavedGitLabSearch(search: SavedGitLabSearch, save: boolean) {
    const key = gitlabSavedSearchKey.value;
    if (!key || !isValidGitLabSearch(search)) return;
    const stored = readGitLabSavedSearches(key);
    const remaining = stored.filter((entry) => gitlabSearchKeyOf(entry) !== gitlabSearchKeyOf(search));
    const next = save ? [search, ...remaining] : remaining;
    if (next.length > gitlabSavedSearchLimit) return;
    try {
      if (next.length) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
      gitlabSavedSearches.value = next;
    } catch (error) {
      notifications.showError("Could not update saved GitLab searches", error);
    }
  }
  async function runSavedGitLabSearch(search: SavedGitLabSearch) {
    const key = gitlabSavedSearchKey.value;
    gitlabSearchQuery.value = search.query;
    gitlabSearchState.value = search.state;
    gitlabSearchDraft.value = search.draft;
    gitlabSearchAuthor.value = search.author || "";
    gitlabSearchLabel.value = search.label || "";
    gitlabSearchHead.value = search.head || "";
    gitlabSearchBase.value = search.base || "";
    await nextTick();
    if (
      key === gitlabSavedSearchKey.value &&
      gitlabSearchKeyOf(currentGitLabSearch.value) === gitlabSearchKeyOf(search)
    ) {
      await searchGitLabByTitle();
    }
  }
  const gitlabPreview = ref<GitLabMergeRequestPreview | null>(null);
  const gitlabPreviewBusy = ref(false);
  const gitlabPreviewError = ref("");
  const gitlabPreviewFile = ref("");
  const gitlabPreviewSelectedFile = computed(() =>
    gitlabPreview.value?.files.find((file) => file.path === gitlabPreviewFile.value),
  );
  const gitlabFollowBusy = ref(false);
  const gitlabSavedKey = computed(() => {
    const account = lookupAccount.value;
    return account?.enabled !== false && account?.id && account.hostUrl
      ? `strideterm.gitlab-saved-mrs.${encodeURIComponent(
          JSON.stringify([
            appStore.myActiveProfileId || "default",
            account.id,
            account.currentUserId || account.userId || "",
            account.currentUserLogin || account.login || "",
            account.hostUrl,
          ]),
        )}`
      : "";
  });
  const gitlabSavedReferences = ref<SavedGitLabMergeRequest[]>([]);
  function isGitLabSavedReference(value: unknown): value is SavedGitLabMergeRequest {
    if (!value || typeof value !== "object") return false;
    const entry = value as Partial<SavedGitLabMergeRequest>;
    if (
      typeof entry.reference !== "string" ||
      entry.reference.length > 2048 ||
      !Number.isSafeInteger(entry.projectId) ||
      !Number.isSafeInteger(entry.iid) ||
      Number(entry.projectId) < 1 ||
      Number(entry.iid) < 1 ||
      typeof entry.projectPath !== "string" ||
      !entry.projectPath ||
      typeof entry.title !== "string"
    )
      return false;
    try {
      const url = new URL(entry.reference);
      const hostUrl = new URL(String(lookupAccount.value?.hostUrl || ""));
      const prefix = hostUrl.pathname.replace(/\/+$/, "");
      return (
        (url.protocol === "https:" || url.protocol === "http:") &&
        url.origin === hostUrl.origin &&
        (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) &&
        url.pathname.endsWith(`/-/merge_requests/${entry.iid}`)
      );
    } catch {
      return false;
    }
  }
  function readGitLabSavedReferences(key: string): SavedGitLabMergeRequest[] {
    if (!key) return [];
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(key) || "[]");
      if (!Array.isArray(stored)) return [];
      const rows = new Map<string, SavedGitLabMergeRequest>();
      for (const item of stored) {
        if (isGitLabSavedReference(item) && !rows.has(item.reference.toLowerCase()))
          rows.set(item.reference.toLowerCase(), item);
        if (rows.size >= 20) break;
      }
      return [...rows.values()];
    } catch {
      return [];
    }
  }
  let gitlabPreviewGeneration = 0;
  async function searchGitLabByTitle(page?: number) {
    const api = appStore.getApi();
    const connectionId = lookupConnection.value;
    const query = gitlabSearchQuery.value;
    const connectionScope = gitlabSearchConnectionScope.value;
    if (
      !api?.searchGitLabMergeRequests ||
      !connectionId ||
      !connectionScope ||
      lookupAccount.value?.enabled === false ||
      !validGitLabSearch.value ||
      gitlabSearchBusy.value
    )
      return;
    const previous = page ? gitlabSearchResult.value : null;
    if (page && previous?.nextPage !== page) return;
    const generation = ++shared.gitlabSearchGeneration;
    const profile = appStore.myActiveProfileId;
    gitlabSearchBusy.value = true;
    gitlabSearchError.value = "";
    if (!previous) gitlabSearchResult.value = null;
    try {
      const result = await api.searchGitLabMergeRequests({
        connectionId,
        query,
        ...(gitlabSearchState.value !== "all" && { state: gitlabSearchState.value }),
        ...(gitlabSearchDraft.value !== undefined && { draft: gitlabSearchDraft.value }),
        ...(currentGitLabSearch.value.author && { author: currentGitLabSearch.value.author }),
        ...(gitlabSearchLabel.value && { label: gitlabSearchLabel.value }),
        ...(gitlabSearchHead.value && { head: gitlabSearchHead.value }),
        ...(gitlabSearchBase.value && { base: gitlabSearchBase.value }),
        ...(page && { page }),
      });
      if (
        generation !== shared.gitlabSearchGeneration ||
        profile !== appStore.myActiveProfileId ||
        connectionId !== lookupConnection.value ||
        connectionScope !== gitlabSearchConnectionScope.value
      )
        return;
      if (!previous) gitlabSearchResult.value = result;
      else {
        const items = new Map(previous.items.map((item) => [item.prKey, item]));
        for (const item of result.items) if (!items.has(item.prKey)) items.set(item.prKey, item);
        gitlabSearchResult.value = {
          ...result,
          items: [...items.values()],
          partial: previous.partial || result.partial,
        };
      }
    } catch (error) {
      if (generation === shared.gitlabSearchGeneration)
        gitlabSearchError.value = userFacingMessage(error, "GitLab merge request search failed.");
    } finally {
      if (generation === shared.gitlabSearchGeneration) gitlabSearchBusy.value = false;
    }
  }
  async function previewGitLabMergeRequest(
    reference: string,
    pin?: Partial<GitLabMergeRequestSearchItem> | SavedGitLabMergeRequest,
  ) {
    const api = appStore.getApi();
    const connectionId = lookupConnection.value;
    if (!api?.lookupGitLabMergeRequest || !connectionId || gitlabPreviewBusy.value) return;
    const generation = ++gitlabPreviewGeneration;
    const profile = appStore.myActiveProfileId;
    gitlabPreviewBusy.value = true;
    gitlabPreviewError.value = "";
    gitlabPreview.value = null;
    try {
      const result = await api.lookupGitLabMergeRequest({
        connectionId,
        reference,
        ...(pin?.projectId !== undefined && { expectedProjectId: pin.projectId }),
        ...(pin?.iid !== undefined && { expectedIid: pin.iid }),
        ...(pin?.headSha && { expectedHeadSha: pin.headSha }),
      });
      if (
        generation !== gitlabPreviewGeneration ||
        profile !== appStore.myActiveProfileId ||
        connectionId !== lookupConnection.value
      )
        return;
      if (
        result.connectionId !== connectionId ||
        (pin && /^https?:\/\//i.test(reference) && result.webUrl.toLowerCase() !== reference.toLowerCase()) ||
        (pin?.projectId !== undefined && result.projectId !== pin.projectId) ||
        (pin?.iid !== undefined && result.iid !== pin.iid) ||
        (pin?.headSha && result.headSha.toLowerCase() !== pin.headSha.toLowerCase())
      )
        throw new Error("GitLab returned a different merge request or revision. Search again to refresh it.");
      gitlabPreview.value = result;
    } catch (error) {
      if (generation === gitlabPreviewGeneration)
        gitlabPreviewError.value = userFacingMessage(error, "Could not load the GitLab merge request preview.");
    } finally {
      if (generation === gitlabPreviewGeneration) gitlabPreviewBusy.value = false;
    }
  }
  function saveGitLabPreview() {
    const preview = gitlabPreview.value;
    const key = gitlabSavedKey.value;
    if (!preview || !key || gitlabSavedReferences.value.some((entry) => entry.reference === preview.webUrl)) return;
    const saved = [
      {
        reference: preview.webUrl,
        projectPath: preview.projectPath,
        projectId: preview.projectId,
        iid: preview.iid,
        title: preview.title,
        ...(preview.headSha && { headSha: preview.headSha }),
      },
      ...gitlabSavedReferences.value,
    ].slice(0, 20);
    try {
      localStorage.setItem(key, JSON.stringify(saved));
      gitlabSavedReferences.value = saved;
    } catch (error) {
      notifications.showError("Could not save merge request", error);
    }
  }
  function removeGitLabSavedReference(saved: SavedGitLabMergeRequest) {
    const key = gitlabSavedKey.value;
    if (!key) return;
    const next = gitlabSavedReferences.value.filter((entry) => entry.reference !== saved.reference);
    try {
      if (next.length) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
      gitlabSavedReferences.value = next;
    } catch (error) {
      notifications.showError("Could not remove saved merge request", error);
    }
  }
  async function toggleGitLabPreviewFollow() {
    const preview = gitlabPreview.value;
    const api = appStore.getApi();
    if (!preview || !api?.setGitLabMergeRequestFollow || gitlabFollowBusy.value) return;
    gitlabFollowBusy.value = true;
    try {
      const result = await api
        .setGitLabMergeRequestFollow({
          connectionId: preview.connectionId,
          reference: preview.webUrl,
          prKey: preview.prKey,
          expectedProjectId: preview.projectId,
          expectedIid: preview.iid,
          follow: !preview.followed,
        })
        .catch(lostAnswerAs("The change may have been saved. Find the merge request again and check it."));
      if (gitlabPreview.value === preview) gitlabPreview.value = { ...preview, followed: result.followed };
    } catch (error) {
      if (gitlabPreview.value === preview) notifications.showError("Could not update merge request following", error);
    } finally {
      gitlabFollowBusy.value = false;
    }
  }
  const lookupAccountScope = computed(() => {
    const account = lookupAccount.value;
    return JSON.stringify([
      account?.id,
      account?.enabled,
      account?.accessDenied,
      account?.connectionScopeRevision,
      account?.hostUrl,
      account?.apiBaseUrl,
      account?.currentUserLogin,
      account?.tokenRef,
      account?.repositoryFilters,
      account?.ownerFilters,
    ]);
  });
  const lookupOrigin = computed(() => gitHubWorkItemOrigin(lookupAccount.value?.hostUrl || "https://github.com"));

  return {
    gitlabSearchConnectionScope,
    gitlabSavedSearchKey,
    gitlabSearchQuery,
    gitlabPreviewReference,
    gitlabSearchState,
    gitlabSearchStateOptions,
    gitlabSearchDraft,
    gitlabSearchDraftOptions,
    gitlabSearchAuthor,
    gitlabSearchLabel,
    gitlabSearchHead,
    gitlabSearchBase,
    gitlabSearchResult,
    gitlabSearchBusy,
    gitlabSearchError,
    currentGitLabSearch,
    gitlabSavedSearches,
    gitlabSearchKeyOf,
    savedGitLabSearchLabel,
    validGitLabSearch,
    readGitLabSavedSearches,
    canSaveGitLabSearch,
    updateSavedGitLabSearch,
    runSavedGitLabSearch,
    gitlabPreview,
    gitlabPreviewBusy,
    gitlabPreviewError,
    gitlabPreviewFile,
    gitlabPreviewSelectedFile,
    gitlabFollowBusy,
    gitlabSavedKey,
    gitlabSavedReferences,
    readGitLabSavedReferences,
    searchGitLabByTitle,
    previewGitLabMergeRequest,
    saveGitLabPreview,
    removeGitLabSavedReference,
    toggleGitLabPreviewFollow,
    lookupAccountScope,
    lookupOrigin,
  };
}
