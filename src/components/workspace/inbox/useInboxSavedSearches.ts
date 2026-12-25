import { computed, ref, nextTick } from "vue";
import {
  gitHubPullRequestTitleQueryPattern,
  gitHubPullRequestSearchStates,
  gitHubPullRequestSearchAuthorPattern,
  gitHubPullRequestSearchLabelPattern,
  gitHubPullRequestSearchBranchPattern,
  type GitHubPullRequestSearchResult,
  type GitHubPullRequestSearchState,
} from "../../../../electron/shared/github-pr-lookup.js";
import { userFacingMessage } from "../../../lib/error-message.js";
import { readableGitHubFailure } from "../../../lib/github-failure.js";
import type { useGitHubLookup } from "./useGitHubLookup.js";
import type { useInboxPaneState } from "./useInboxPaneState.js";
import type { InboxShared } from "./inbox-context.js";

export type SavedProviderSearch = {
  query: string;
  state: GitHubPullRequestSearchState;
  draft?: boolean;
  author?: string;
  label?: string;
  head?: string;
  base?: string;
};
export interface InboxSavedSearchesDeps
  extends
    Pick<ReturnType<typeof useGitHubLookup>, "savedLookupKey" | "savedLookupLimit">,
    Pick<
      ReturnType<typeof useInboxPaneState>,
      "lookupRepository" | "notifications" | "appStore" | "lookupAccount" | "lookupConnection"
    > {
  shared: InboxShared;
}

export function useInboxSavedSearches(ctx: InboxSavedSearchesDeps) {
  const {
    shared,
    savedLookupKey,
    lookupRepository,
    savedLookupLimit,
    notifications,
    appStore,
    lookupAccount,
    lookupConnection,
  } = ctx;

  const providerSearchQuery = ref("");
  const providerSearchState = ref<GitHubPullRequestSearchState>("all");
  const providerSearchDraft = ref<boolean>();
  const providerSearchDraftOptions = [
    { value: "all", label: "Any draft status" },
    { value: "true", label: "Draft" },
    { value: "false", label: "Ready for review" },
  ];
  const providerSearchAuthor = ref("");
  const providerSearchLabel = ref("");
  const providerSearchHead = ref("");
  const providerSearchBase = ref("");
  const providerSearchStateLabels: Record<GitHubPullRequestSearchState, string> = {
    all: "Any state",
    open: "Open",
    closed: "Closed",
    merged: "Merged",
  };
  const providerSearchStateOptions = gitHubPullRequestSearchStates.map((value) => ({
    value,
    label: providerSearchStateLabels[value],
  }));
  const currentProviderSearch = computed<SavedProviderSearch>(() => ({
    query: providerSearchQuery.value,
    state: providerSearchState.value,
    ...(providerSearchDraft.value !== undefined && { draft: providerSearchDraft.value }),
    ...(providerSearchAuthor.value && { author: providerSearchAuthor.value.toLowerCase() }),
    ...(providerSearchLabel.value && { label: providerSearchLabel.value }),
    ...(providerSearchHead.value && { head: providerSearchHead.value }),
    ...(providerSearchBase.value && { base: providerSearchBase.value }),
  }));
  function providerSearchKeyOf(search: SavedProviderSearch): string {
    return JSON.stringify([
      search.query,
      search.state,
      search.author,
      search.head,
      search.base,
      search.label?.toLowerCase(),
      search.draft,
    ]);
  }

  function savedProviderSearchLabel(search: SavedProviderSearch): string {
    return [
      search.query,
      ...(search.state !== "all" ? [providerSearchStateLabels[search.state]] : []),
      ...(search.draft === undefined ? [] : [search.draft ? "Draft" : "Ready for review"]),
      ...(search.author ? [`@${search.author}`] : []),
      ...(search.label ? [search.label] : []),
      ...(search.head ? [`From ${search.head}`] : []),
      ...(search.base ? [`Into ${search.base}`] : []),
    ]
      .filter(Boolean)
      .join(" · ");
  }
  const savedProviderSearchKey = computed(() =>
    savedLookupKey.value
      ? `strideterm.github-title-searches.${encodeURIComponent(JSON.stringify([savedLookupKey.value, lookupRepository.value.toLowerCase()]))}`
      : "",
  );
  const savedProviderSearches = ref<SavedProviderSearch[]>([]);
  function isValidProviderSearch(value: unknown): value is SavedProviderSearch {
    if (!value || typeof value !== "object") return false;
    const { query, state, author, head, base, label, draft } = value as Partial<SavedProviderSearch>;
    const validBranch = (branch: unknown) =>
      branch === undefined || (typeof branch === "string" && gitHubPullRequestSearchBranchPattern.test(branch));
    return (
      typeof query === "string" &&
      query.length <= 120 &&
      query === query.trim() &&
      ((query.length >= 2 && gitHubPullRequestTitleQueryPattern.test(query)) ||
        (query === "" && Boolean(head || base || author || label || draft !== undefined))) &&
      state !== undefined &&
      gitHubPullRequestSearchStates.includes(state) &&
      (draft === undefined || typeof draft === "boolean") &&
      (author === undefined || (typeof author === "string" && gitHubPullRequestSearchAuthorPattern.test(author))) &&
      (label === undefined ||
        (typeof label === "string" && label === label.trim() && gitHubPullRequestSearchLabelPattern.test(label))) &&
      validBranch(head) &&
      validBranch(base)
    );
  }
  const validProviderSearch = computed(() => isValidProviderSearch(currentProviderSearch.value));
  function readSavedProviderSearches(key: string): SavedProviderSearch[] {
    if (!key) return [];
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(key) || "[]");
      if (!Array.isArray(stored)) return [];
      const searches = new Map<string, SavedProviderSearch>();
      for (const entry of stored.slice(0, savedLookupLimit)) {
        const search = typeof entry === "string" ? { query: entry, state: "all" as const } : entry;
        if (!isValidProviderSearch(search)) continue;
        const normalized: SavedProviderSearch = {
          query: search.query,
          state: search.state,
          ...(search.draft !== undefined && { draft: search.draft }),
          ...(search.author && { author: search.author.toLowerCase() }),
          ...(search.label && { label: search.label }),
          ...(search.head && { head: search.head }),
          ...(search.base && { base: search.base }),
        };
        searches.set(providerSearchKeyOf(normalized), normalized);
      }
      return [...searches.values()];
    } catch {
      // An unavailable saved list leaves manual search usable.
    }
    return [];
  }

  const canSaveProviderSearch = computed(
    () =>
      Boolean(savedProviderSearchKey.value) &&
      validProviderSearch.value &&
      savedProviderSearches.value.length < savedLookupLimit &&
      !savedProviderSearches.value.some(
        (search) => providerSearchKeyOf(search) === providerSearchKeyOf(currentProviderSearch.value),
      ),
  );

  function updateSavedProviderSearch(search: SavedProviderSearch, save: boolean) {
    const key = savedProviderSearchKey.value;
    if (!key || !isValidProviderSearch(search)) return;
    const stored = readSavedProviderSearches(key);
    const remaining = stored.filter((entry) => providerSearchKeyOf(entry) !== providerSearchKeyOf(search));
    const next = save ? [search, ...remaining] : remaining;
    if (next.length > savedLookupLimit) return;
    try {
      if (next.length) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
      savedProviderSearches.value = next;
    } catch (error) {
      notifications.showError("Could not update saved GitHub searches", error);
    }
  }

  async function runSavedProviderSearch(search: SavedProviderSearch) {
    const key = savedProviderSearchKey.value;
    providerSearchQuery.value = search.query;
    providerSearchState.value = search.state;
    providerSearchDraft.value = search.draft;
    providerSearchAuthor.value = search.author || "";
    providerSearchLabel.value = search.label || "";
    providerSearchHead.value = search.head || "";
    providerSearchBase.value = search.base || "";
    await nextTick();
    if (
      key === savedProviderSearchKey.value &&
      providerSearchKeyOf(currentProviderSearch.value) === providerSearchKeyOf(search)
    ) {
      await searchGitHubByTitle();
    }
  }

  const providerSearchResult = ref<GitHubPullRequestSearchResult | null>(null);
  const providerSearchBusy = ref(false);
  /** Which button the running search belongs to: only that one says it is working. */
  const providerSearchLoadingMore = ref(false);
  const providerSearchError = ref("");

  async function searchGitHubByTitle(page?: number) {
    const api = appStore.getApi();
    const query = providerSearchQuery.value;
    if (
      !api?.searchGitHubPullRequests ||
      !lookupAccount.value ||
      lookupAccount.value.enabled === false ||
      !validProviderSearch.value ||
      providerSearchBusy.value
    )
      return;
    const previous = page ? providerSearchResult.value : null;
    if (page && previous?.nextPage !== page) return;
    const generation = ++shared.providerSearchGeneration;
    providerSearchBusy.value = true;
    providerSearchLoadingMore.value = Boolean(page);
    if (!previous) providerSearchResult.value = null;
    providerSearchError.value = "";
    try {
      const result = await api.searchGitHubPullRequests({
        connectionId: lookupConnection.value,
        ...(page && { page }),
        query,
        ...(providerSearchState.value !== "all" && { state: providerSearchState.value }),
        ...(providerSearchDraft.value !== undefined && { draft: providerSearchDraft.value }),
        ...(currentProviderSearch.value.author && { author: currentProviderSearch.value.author }),
        ...(providerSearchLabel.value && { label: providerSearchLabel.value }),
        ...(providerSearchHead.value && { head: providerSearchHead.value }),
        ...(providerSearchBase.value && { base: providerSearchBase.value }),
        ...(lookupRepository.value && { repository: lookupRepository.value }),
      });
      if (generation !== shared.providerSearchGeneration) return;
      if (!previous) {
        providerSearchResult.value = result;
        return;
      }
      const items = new Map(previous.items.map((item) => [item.webUrl.toLowerCase(), item]));
      for (const item of result.items) {
        const key = item.webUrl.toLowerCase();
        if (!items.has(key)) items.set(key, item);
      }
      providerSearchResult.value = {
        ...result,
        items: [...items.values()],
        partial: previous.partial || result.partial || items.size < previous.items.length + result.items.length,
      };
    } catch (error) {
      if (generation === shared.providerSearchGeneration) {
        providerSearchError.value = readableGitHubFailure(
          userFacingMessage(error, "GitHub pull request search failed."),
        );
      }
    } finally {
      if (generation === shared.providerSearchGeneration) {
        providerSearchBusy.value = false;
        providerSearchLoadingMore.value = false;
      }
    }
  }

  return {
    providerSearchQuery,
    providerSearchState,
    providerSearchDraft,
    providerSearchDraftOptions,
    providerSearchAuthor,
    providerSearchLabel,
    providerSearchHead,
    providerSearchBase,
    providerSearchStateOptions,
    currentProviderSearch,
    providerSearchKeyOf,
    savedProviderSearchLabel,
    savedProviderSearchKey,
    savedProviderSearches,
    validProviderSearch,
    readSavedProviderSearches,
    canSaveProviderSearch,
    updateSavedProviderSearch,
    runSavedProviderSearch,
    providerSearchResult,
    providerSearchBusy,
    providerSearchLoadingMore,
    providerSearchError,
    searchGitHubByTitle,
  };
}
