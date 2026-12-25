import { inject, type InjectionKey } from "vue";
import { useIssueSearchState } from "./useIssueSearchState.js";
import { useIssueSources } from "./useIssueSources.js";
import { useGitHubIssueFilters } from "./useGitHubIssueFilters.js";
import { useIssueSearchLists } from "./useIssueSearchLists.js";
import { useGitHubIssueEdit } from "./useGitHubIssueEdit.js";
import { useGitHubIssueAttachments } from "./useGitHubIssueAttachments.js";
import { useGitHubIssueCreate } from "./useGitHubIssueCreate.js";
import { useGitHubIssueDetail } from "./useGitHubIssueDetail.js";
import { useIssueSearch } from "./useIssueSearch.js";
import { useIssueSearchPanel } from "./useIssueSearchPanel.js";

export interface IssueSearchShared {
  debounceTimer: ReturnType<typeof setTimeout> | undefined;
  githubSearchRead: AbortController | undefined;
  generation: number;
  moreObserver: IntersectionObserver | undefined;
  // Visible rows when the last page was asked for. A page that adds none (its issues all went into collapsed groups)
  // leaves the sentinel in view; observing it again would load page after page nobody sees.
  visibleRowsBeforePage: number;
  // The search the tab opens with; an issue handed over from quick search waits for it, as a new search drops a
  // detail that is still loading.
  enterSearch: Promise<void>;
}

/** Everything the component and its parts share; the component creates it once and provides it. */
export function createIssueSearchContext(githubPane: boolean) {
  const shared: IssueSearchShared = {
    debounceTimer: undefined,
    githubSearchRead: undefined,
    generation: 0,
    moreObserver: undefined,
    visibleRowsBeforePage: -1,
    enterSearch: Promise.resolve(),
  };
  const state = useIssueSearchState({ githubPane });
  const sources = useIssueSources({ githubPane, ...state });
  const filters = useGitHubIssueFilters({ githubPane, ...state });
  const lists = useIssueSearchLists({ githubPane, ...state });
  const edit = useGitHubIssueEdit({
    shared,
    ...state,
    matchesGitHubIssue: (...args) => detail.matchesGitHubIssue(...args),
  });
  const attachments = useGitHubIssueAttachments({ ...state, ...edit });
  const create = useGitHubIssueCreate({
    shared,
    ...state,
    ...filters,
    ...attachments,
    loadGitHubIssueDetail: (...args) => detail.loadGitHubIssueDetail(...args),
  });
  const detail = useGitHubIssueDetail({
    githubPane,
    shared,
    ...state,
    ...sources,
    ...edit,
    closeSearchFromButton: (...args) => panel.closeSearchFromButton(...args),
    dismissSearch: (...args) => panel.dismissSearch(...args),
  });
  const search = useIssueSearch({
    githubPane,
    shared,
    ...state,
    ...sources,
    ...filters,
    ...lists,
    openPanel: (...args) => panel.openPanel(...args),
    refreshMineInBackground: (...args) => panel.refreshMineInBackground(...args),
    closePanel: (...args) => panel.closePanel(...args),
    openIssue: (...args) => panel.openIssue(...args),
  });
  const panel = useIssueSearchPanel({
    githubPane,
    shared,
    ...state,
    ...sources,
    ...filters,
    ...lists,
    ...detail,
    ...search,
  });
  return {
    githubPane,
    shared,
    ...state,
    ...sources,
    ...filters,
    ...lists,
    ...edit,
    ...attachments,
    ...create,
    ...detail,
    ...search,
    ...panel,
  };
}

export type IssueSearchContext = ReturnType<typeof createIssueSearchContext>;

export const issueSearchContextKey: InjectionKey<IssueSearchContext> = Symbol("issueSearchContextKey");

export function useIssueSearchContext(): IssueSearchContext {
  const context = inject(issueSearchContextKey);
  if (!context) throw new Error("useIssueSearchContext needs the component that provides it");
  return context;
}
