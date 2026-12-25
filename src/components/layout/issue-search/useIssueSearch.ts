import { computed, nextTick } from "vue";
import { type GitHubIssueSearchResult } from "../../../../electron/shared/github-issue.js";
import { jiraCandidates } from "../../../lib/jira-issue-links.js";
import { userFacingMessage } from "../../../lib/error-message.js";
import { readableGitHubFailure } from "../../../lib/github-failure.js";
import { nudgeJiraPolling } from "../../../lib/jira-activity.js";
import { formatSyncAge } from "../../../app/relative-age.js";
import type { useIssueSearchState } from "./useIssueSearchState.js";
import type { useIssueSources } from "./useIssueSources.js";
import type { useGitHubIssueFilters } from "./useGitHubIssueFilters.js";
import type { useIssueSearchLists } from "./useIssueSearchLists.js";
import type { HeaderIssue } from "./useIssueSearchState.js";
import type { IssueSearchShared } from "./issue-search-context.js";

/** `only` answers from the host's stored result (stale or not), `force` skips a fresh one; absent reads as before. */
export type GitHubCacheMode = "only" | "force";
export interface IssueSearchDeps
  extends
    Pick<
      ReturnType<typeof useIssueSearchState>,
      | "isMobile"
      | "issueProvider"
      | "store"
      | "myIssues"
      | "searchedText"
      | "text"
      | "issueCreation"
      | "searchPending"
      | "busy"
      | "selectedGitHubIssue"
      | "listMode"
      | "isIssueKey"
      | "searchedWithoutText"
      | "githubNextPage"
      | "githubTotalCount"
      | "githubReachedResultLimit"
      | "githubTitleScanned"
      | "results"
      | "error"
      | "activeIndex"
      | "routes"
      | "notifications"
      | "truncated"
      | "loadingMore"
      | "githubFetchedAt"
      | "githubAccountId"
      | "clock"
      | "providerLabel"
      | "moreSentinel"
    >,
    Pick<ReturnType<typeof useIssueSources>, "issueSourceOptions" | "unified">,
    Pick<
      ReturnType<typeof useGitHubIssueFilters>,
      | "canSearchGitHubWithoutText"
      | "githubWorkspaceScope"
      | "githubRepositoryOptions"
      | "selectedGitHubRepository"
      | "githubRepositoryScope"
      | "hasGitHubSearchFilters"
      | "githubFilters"
      | "githubSearchState"
      | "githubSearchStatus"
      | "githubSearchUpdatedWithin"
      | "githubAssignedToMe"
      | "githubCommentedByMe"
      | "githubAuthoredByMe"
      | "githubSearchAssignee"
      | "githubSearchCommenter"
      | "githubSearchAuthor"
      | "githubSearchLabel"
      | "githubSearchMilestone"
      | "rememberGitHubFilters"
      | "hasGitHubSearchScope"
      | "hasSavedGitHubFilters"
      | "setGitHubSearchState"
    >,
    Pick<ReturnType<typeof useIssueSearchLists>, "visibleRows" | "githubGrouped" | "githubGroups"> {
  githubPane: boolean;
  shared: IssueSearchShared;
  openPanel: () => void;
  refreshMineInBackground: (load: () => Promise<unknown>) => void;
  closePanel: () => void;
  openIssue: (issue: HeaderIssue) => Promise<void>;
}

export function useIssueSearch(ctx: IssueSearchDeps) {
  const {
    githubPane,
    shared,
    isMobile,
    issueProvider,
    issueSourceOptions,
    openPanel,
    store,
    refreshMineInBackground,
    myIssues,
    searchedText,
    text,
    issueCreation,
    searchPending,
    busy,
    selectedGitHubIssue,
    listMode,
    isIssueKey,
    searchedWithoutText,
    githubNextPage,
    githubTotalCount,
    githubReachedResultLimit,
    githubTitleScanned,
    results,
    error,
    unified,
    canSearchGitHubWithoutText,
    activeIndex,
    closePanel,
    routes,
    notifications,
    truncated,
    githubWorkspaceScope,
    githubRepositoryOptions,
    selectedGitHubRepository,
    githubRepositoryScope,
    loadingMore,
    githubFetchedAt,
    githubAccountId,
    hasGitHubSearchFilters,
    githubFilters,
    githubSearchState,
    githubSearchStatus,
    githubSearchUpdatedWithin,
    githubAssignedToMe,
    githubCommentedByMe,
    githubAuthoredByMe,
    githubSearchAssignee,
    githubSearchCommenter,
    githubSearchAuthor,
    githubSearchLabel,
    githubSearchMilestone,
    clock,
    rememberGitHubFilters,
    openIssue,
    visibleRows,
    providerLabel,
    githubGrouped,
    githubGroups,
    moreSentinel,
    hasGitHubSearchScope,
    hasSavedGitHubFilters,
    setGitHubSearchState,
  } = ctx;

  const RESULT_LIMIT = 10;
  const DEBOUNCE_MS = 450;
  /** GitHub's search is slower and rate limited, so it waits until the user has stopped typing. */
  const GITHUB_DEBOUNCE_MS = 800;

  function textSearchJql(value: string): string {
    const words = value.match(/[\p{L}\p{N}_]+/gu) || [];
    return words.length ? `${words.map((word) => `text ~ "${word}"`).join(" AND ")} ORDER BY updated DESC` : "";
  }

  function isHeaderIssue(value: unknown): value is HeaderIssue {
    const ref = (value as HeaderIssue | null)?.ref;
    return !!ref && typeof ref.connectionId === "string" && typeof ref.issueId === "string" && !!ref.issueKey;
  }

  function failureText(failures: Array<{ label: string; cause: unknown }>): string {
    return failures.map(({ label, cause }) => `${label}: ${userFacingMessage(cause, "request failed")}`).join("; ");
  }

  function onFocus(): void {
    if (isMobile.value) return;
    if (issueProvider.value !== "jira" || issueSourceOptions.value.length > 1) openPanel();
    if (issueProvider.value !== "jira") return;
    // Warms the connection and my issues while the user is still deciding what to type.
    nudgeJiraPolling(store.getApi());
    refreshMineInBackground(() => myIssues.refreshIfOld());
    if (searchedText.value && searchedText.value === text.value.trim()) openPanel();
  }

  function onInput(): void {
    if (issueCreation.value) return;
    if (issueProvider.value === "gitlab") {
      openPanel();
      return;
    }
    searchPending.value = false;
    if (issueProvider.value === "github") {
      // The list stays until the new search answers, so it does not flicker while the user types.
      shared.githubSearchRead?.abort();
      shared.generation++;
      busy.value = false;
    }
    selectedGitHubIssue.value = null;
    listMode.value = null;
    if (shared.debounceTimer) clearTimeout(shared.debounceTimer);
    if (issueProvider.value === "gitea") {
      if (text.value.trim()) openPanel();
      return;
    }
    const value = text.value.trim();
    if (value.length < 2 || (issueProvider.value === "jira" && isIssueKey(value))) {
      // On GitHub the list is kept while typing, so a text too short to search clears it instead of leaving stale
      // results. The panel stays open while there is text: closing it would make it vanish and come back as one types.
      if (!value || issueProvider.value === "github") {
        shared.generation++;
        busy.value = false;
        searchedText.value = "";
        searchedWithoutText.value = false;
        githubNextPage.value = undefined;
        githubTotalCount.value = undefined;
        githubReachedResultLimit.value = undefined;
        githubTitleScanned.value = undefined;
        results.value = [];
        error.value = "";
        if (
          value ||
          unified.value ||
          isMobile.value ||
          (issueProvider.value === "github" && canSearchGitHubWithoutText.value)
        )
          activeIndex.value = -1;
        else closePanel();
      }
      return;
    }
    const debounceMs = { jira: DEBOUNCE_MS, github: GITHUB_DEBOUNCE_MS }[issueProvider.value];
    // Waiting for the user to stop typing already shows as searching, so the panel does not look idle meanwhile.
    searchPending.value = issueProvider.value === "github";
    if (searchPending.value) openPanel();
    shared.debounceTimer = setTimeout(() => void runSearch(value, false), debounceMs);
  }

  async function lookupKey(key: string, current: number): Promise<HeaderIssue[] | null> {
    const api = store.getApi();
    if (!api?.getJiraIssue) throw new Error("Jira is unavailable in this client.");
    const candidates = jiraCandidates(key, routes.value);
    const targets = candidates.length ? candidates : routes.value;
    const settled = await Promise.allSettled(
      targets.map((route) => api.getJiraIssue!({ connectionId: route.connectionId, issueId: key.toUpperCase() })),
    );
    if (current !== shared.generation) return null;
    const found = settled.flatMap((entry) =>
      entry.status === "fulfilled" && isHeaderIssue(entry.value) ? [entry.value] : [],
    );
    if (!found.length && candidates.length) {
      const failures = settled.flatMap((entry, index) =>
        entry.status === "rejected" ? [{ label: targets[index].label, cause: entry.reason }] : [],
      );
      if (failures.length) throw new Error(failureText(failures));
    }
    return found;
  }

  async function textSearch(value: string, current: number): Promise<HeaderIssue[] | null> {
    const api = store.getApi();
    if (!api?.searchJiraIssues) throw new Error("Jira search is unavailable in this client.");
    const jql = textSearchJql(value);
    if (!jql) throw new Error("Enter an issue key or at least one word to search.");
    const targets = routes.value;
    const settled = await Promise.allSettled(
      targets.map((route) => api.searchJiraIssues!({ connectionId: route.connectionId, jql, limit: RESULT_LIMIT })),
    );
    if (current !== shared.generation) return null;
    let more = false;
    const rows = settled.flatMap((entry) => {
      if (entry.status !== "fulfilled") return [];
      const result = entry.value as HeaderIssue[] | { issues?: unknown[]; hasMore?: boolean; truncated?: boolean };
      const list = Array.isArray(result) ? result : result?.issues || [];
      if (!Array.isArray(result) && (result?.hasMore === true || result?.truncated === true)) more = true;
      return list.filter(isHeaderIssue);
    });
    const failures = settled.flatMap((entry, index) =>
      entry.status === "rejected" ? [{ label: targets[index].label, cause: entry.reason }] : [],
    );
    if (failures.length && !rows.length) throw new Error(failureText(failures));
    if (failures.length)
      notifications.showError("Some Jira connections could not be searched", new Error(failureText(failures)));
    rows.sort((left, right) => Date.parse(right.updated || "") - Date.parse(left.updated || ""));
    truncated.value = more || rows.length > RESULT_LIMIT;
    return rows.slice(0, RESULT_LIMIT);
  }

  // A host that predates `pageSize` or the cache controls rejects the field in its strict schema; the list then reads
  // without it (such a host has no issue cache, and keeps its own page size).
  let githubPageSizeUnsupported = false;
  let githubCacheUnsupported = false;
  const GITHUB_UI_PAGE_SIZE = 50;

  async function searchGitHubPage(
    api: NonNullable<ReturnType<typeof store.getApi>>,
    request: Parameters<NonNullable<typeof api.searchGitHubIssues>>[0],
    signal: AbortSignal | undefined,
    cacheMode?: GitHubCacheMode,
  ) {
    const send = () =>
      api.searchGitHubIssues!(
        {
          ...request,
          ...(!githubPageSizeUnsupported && { pageSize: GITHUB_UI_PAGE_SIZE }),
          ...(cacheMode &&
            !githubCacheUnsupported &&
            (cacheMode === "only" ? { cacheOnly: true } : { forceRefresh: true })),
        },
        signal,
      );
    try {
      return await send();
    } catch (cause) {
      const message = String((cause as Error)?.message ?? cause);
      const pageSize = !githubPageSizeUnsupported && /pageSize/i.test(message);
      const cache = !githubCacheUnsupported && /cacheOnly|forceRefresh/i.test(message);
      if (signal?.aborted || (!pageSize && !cache)) throw cause;
      if (pageSize) githubPageSizeUnsupported = true;
      if (cache) githubCacheUnsupported = true;
      return send();
    }
  }

  async function runSearch(value: string, openSingleKey: boolean, page?: number, forceRefresh = false): Promise<void> {
    if (issueCreation.value) return;
    if (
      githubPane &&
      !githubWorkspaceScope.value &&
      githubRepositoryOptions.value.length === 1 &&
      selectedGitHubRepository.value &&
      !githubRepositoryScope.value
    ) {
      error.value = "Enter a repository as owner/repo.";
      return;
    }
    if (shared.debounceTimer) clearTimeout(shared.debounceTimer);
    searchPending.value = false;
    const current = ++shared.generation;
    shared.githubSearchRead?.abort();
    // Only the GitHub search is cancellable.
    let controller: AbortController | undefined;
    if (issueProvider.value === "github") controller = new AbortController();
    shared.githubSearchRead = controller;
    busy.value = true;
    loadingMore.value = Boolean(page);
    error.value = "";
    // A new GitHub search keeps the current list until its answer replaces it; a failure clears it below.
    if (!page && issueProvider.value !== "github") results.value = [];
    if (!page) {
      truncated.value = false;
      githubNextPage.value = undefined;
      githubTotalCount.value = undefined;
      githubReachedResultLimit.value = undefined;
      githubTitleScanned.value = undefined;
      githubFetchedAt.value = null;
      activeIndex.value = -1;
    }
    searchedText.value = value;
    searchedWithoutText.value = !value;
    openPanel();
    // Whether the list on screen came from the host's stored result and is being refreshed.
    let shownFromCache = false;
    try {
      let found: HeaderIssue[] | null = null;
      if (issueProvider.value === "github") {
        const api = store.getApi();
        const connectionId = githubAccountId.value;
        if (!api?.searchGitHubIssues || !connectionId) throw new Error("Select a GitHub connection to search.");
        const repository = githubWorkspaceScope.value ? "" : githubRepositoryScope.value;
        const filters =
          hasGitHubSearchFilters.value || repository
            ? { ...githubFilters.value, ...(!githubWorkspaceScope.value && { repository }) }
            : undefined;
        const request = {
          connectionId,
          query: value,
          ...(page && { page }),
          ...(githubSearchState.value !== "all" && { state: githubSearchState.value }),
          // Only when set: an older paired host's strict schema rejects a field it does not know, so such a host
          // fails only a search that actually filters by status.
          ...(githubSearchStatus.value && { status: githubSearchStatus.value }),
          // Only when set: an older paired host's strict schema rejects a field it does not know.
          ...(githubSearchUpdatedWithin.value && { updatedWithin: githubSearchUpdatedWithin.value }),
          ...(githubAssignedToMe.value && { assignedToMe: true }),
          ...(githubCommentedByMe.value && { commentedByMe: true }),
          ...(githubAuthoredByMe.value && { authoredByMe: true }),
          ...(githubSearchAssignee.value && { assignee: githubSearchAssignee.value }),
          ...(githubSearchCommenter.value && { commenter: githubSearchCommenter.value }),
          ...(githubSearchAuthor.value && { author: githubSearchAuthor.value }),
          ...(githubSearchLabel.value && { label: githubSearchLabel.value }),
          ...(githubSearchMilestone.value && { milestone: githubSearchMilestone.value }),
          ...(githubWorkspaceScope.value
            ? { workspaceId: githubWorkspaceScope.value.id }
            : repository && { repository }),
        };
        const toRows = (data: GitHubIssueSearchResult): HeaderIssue[] => {
          if (data.issues.some((issue) => issue.connectionId !== connectionId)) {
            throw new Error("GitHub returned search results for a different connection.");
          }
          githubNextPage.value = data.nextPage;
          githubTotalCount.value = data.totalCount;
          githubReachedResultLimit.value = data.reachedResultLimit;
          githubTitleScanned.value = data.titleScanned;
          truncated.value = data.partial;
          return data.issues.map((issue) => ({
            ref: {
              connectionId: issue.connectionId,
              issueId: issue.id,
              issueKey: `${issue.repository}#${issue.number}`,
            },
            summary: issue.title,
            status: issue.state,
            updated: issue.updatedAt,
            github: issue,
          }));
        };
        let result: GitHubIssueSearchResult | undefined;
        // What the host stored shows at once; a stale result is then replaced by a fresh read, a fresh one stands.
        // Typed searches that open a single issue, the next pages and Refresh read as usual.
        if (!page && !openSingleKey && !forceRefresh && !githubCacheUnsupported) {
          const stored = await searchGitHubPage(api, request, controller?.signal, "only");
          if (controller?.signal.aborted || current !== shared.generation) return;
          if (!stored.cacheMiss) {
            // A host without the issue cache ignores `cacheOnly`: what it sent is already the answer.
            if (!stored.cache || !stored.cache.stale) result = stored;
            else {
              const rows = toRows(stored);
              results.value = rows;
              activeIndex.value = rows.length ? 0 : -1;
              githubFetchedAt.value = stored.cache.fetchedAt;
              clock.value = Date.now();
              shownFromCache = true;
            }
          }
        }
        result ??= await searchGitHubPage(api, request, controller?.signal, forceRefresh ? "force" : undefined);
        if (controller?.signal.aborted || current !== shared.generation) return;
        if (!page && !result.exact && filters) rememberGitHubFilters(filters);
        found = toRows(result);
        if (!page && result.cache) githubFetchedAt.value = result.cache.fetchedAt;
        if (found.length === 1 && result.exact && openSingleKey) {
          await openIssue(found[0]);
          return;
        }
      } else if (isIssueKey(value)) {
        found = await lookupKey(value, current);
        if (found === null) return;
        if (found.length === 1 && openSingleKey) {
          busy.value = false;
          await openIssue(found[0]);
          return;
        }
        // Something like "UTF-8" looks like a key but names no issue: search it as text instead.
        if (!found.length) {
          searchedText.value = value.replace(/-/g, " ");
          found = await textSearch(searchedText.value, current);
        }
      } else {
        found = await textSearch(value, current);
      }
      if (found === null) return;
      if (page) {
        const known = new Map(results.value.map((row) => [row.ref.issueId, row]));
        for (const row of found) {
          if (!known.has(row.ref.issueId)) known.set(row.ref.issueId, row);
        }
        results.value = [...known.values()];
      } else {
        // A list that was refreshed in place keeps the issue the user is on, while that issue is still there.
        const activeId = shownFromCache ? visibleRows.value[activeIndex.value]?.ref.issueId : undefined;
        results.value = found;
        const kept = activeId ? visibleRows.value.findIndex((row) => row.ref.issueId === activeId) : -1;
        activeIndex.value = kept >= 0 ? kept : visibleRows.value.length ? 0 : -1;
        if (issueProvider.value === "github") {
          // A host without the issue cache sends no age: its answer was read just now.
          githubFetchedAt.value ??= Date.now();
          clock.value = Date.now();
        }
      }
    } catch (cause) {
      if (controller?.signal.aborted || current !== shared.generation) return;
      const title = page ? "Could not load more GitHub issues" : `${providerLabel.value} search failed`;
      const message = readableGitHubFailure(userFacingMessage(cause, `${title}.`));
      error.value = message;
      // A list that came from the stored result stays on screen when its refresh fails.
      if (!page && issueProvider.value === "github" && !shownFromCache) results.value = [];
      // Its next page belongs to the stored result: Retry must not append it to a list whose refresh failed (Refresh
      // retries the first page).
      if (!page && shownFromCache) githubNextPage.value = undefined;
      notifications.showError(title, message);
    } finally {
      if (shared.githubSearchRead === controller) shared.githubSearchRead = undefined;
      if (current === shared.generation) {
        busy.value = false;
        loadingMore.value = false;
      }
    }
  }

  // Infinite scroll: the next page loads when the sentinel at the end of the results scrolls into view. Never while a
  // search runs and never after a failure (the list then offers Retry), so a failing page is not hammered.
  const hasIntersectionObserver = typeof IntersectionObserver !== "undefined";

  function loadNextGitHubPage(): void {
    if (busy.value || error.value || !githubNextPage.value || issueProvider.value !== "github") return;
    // With every group collapsed the sentinel never leaves the view: it would load page after page nobody sees.
    if (githubGrouped.value && githubGroups.value.length && githubGroups.value.every((group) => group.collapsed))
      return;
    shared.visibleRowsBeforePage = visibleRows.value.length;
    void runSearch(searchedText.value, false, githubNextPage.value);
  }

  function observeSentinelAgain(): void {
    const element = moreSentinel.value;
    if (!element || !shared.moreObserver) return;
    shared.moreObserver.unobserve(element);
    shared.moreObserver.observe(element);
  }

  const githubUpdatedText = computed(() => {
    const at = githubFetchedAt.value;
    if (at === null) return "";
    const age = formatSyncAge(at, clock.value);
    return age === "<1m" ? "just now" : `${age} ago`;
  });
  const githubFetchedAtTitle = computed(() =>
    githubFetchedAt.value === null ? "" : new Date(githubFetchedAt.value).toLocaleString(),
  );

  /** The search the Issues tab opens with: the current filters, no text, within the account's repositories. */
  async function runDefaultGitHubSearch(forceRefresh = false): Promise<void> {
    if (!githubAccountId.value) return;
    // With nothing set and nothing saved yet, the tab starts at open issues, as GitHub does, in the state filter where
    // the user can see and change it. Saved filters, "All states" included, are kept.
    if (!hasGitHubSearchScope.value && !hasSavedGitHubFilters()) {
      setGitHubSearchState("open");
      // The filter watcher clears the results of the change; the search starts after it.
      await nextTick();
    }
    await runSearch("", false, undefined, forceRefresh);
  }

  function loadGitHubIssuesOnEnter(): Promise<void> {
    if (issueCreation.value || issueProvider.value !== "github" || text.value.trim()) return Promise.resolve();
    // The host's stored result shows at once (see runSearch), so leaving and re-entering the tab costs no request
    // while the result is fresh.
    return runDefaultGitHubSearch();
  }

  /** Searches GitHub again. runSearch reports a failure itself, as a toast that is also logged. */
  async function refreshGitHubIssues(): Promise<void> {
    if (busy.value || issueCreation.value) return;
    const value = text.value.trim();
    if (value) await runSearch(value, false, undefined, true);
    else await runDefaultGitHubSearch(true);
  }

  return {
    GITHUB_DEBOUNCE_MS,
    onFocus,
    onInput,
    runSearch,
    hasIntersectionObserver,
    loadNextGitHubPage,
    observeSentinelAgain,
    githubUpdatedText,
    githubFetchedAtTitle,
    loadGitHubIssuesOnEnter,
    refreshGitHubIssues,
  };
}
