import { inject, type InjectionKey } from "vue";
import type { useInboxConnectionFocus } from "../../../composables/useInboxConnectionFocus.js";
import { useInboxPaneState } from "./useInboxPaneState.js";
import { useGitLabLookup } from "./useGitLabLookup.js";
import { useGitHubLookup } from "./useGitHubLookup.js";
import { useInboxSavedSearches } from "./useInboxSavedSearches.js";
import { useInboxFilters } from "./useInboxFilters.js";
import { useInboxGrouping } from "./useInboxGrouping.js";
import { useInboxPaneActions } from "./useInboxPaneActions.js";
import type { GitHubIssue } from "../../../../electron/shared/github-issue.js";
import { type ReviewWorkspaceKind } from "../../../../electron/shared/review-providers.js";

export interface InboxShared {
  stackMergeRead: AbortController | undefined;
  stackMergeCheckGeneration: number;
  mergeRequestRead: AbortController | undefined;
  mergeRequestGeneration: number;
  lookupDiffRead: AbortController | undefined;
  lookupDiffGeneration: number;
  gitlabSearchGeneration: number;
  lookupRead: AbortController | undefined;
  lookupGeneration: number;
  closedGeneration: number;
  providerSearchGeneration: number;
  focusExpiryTimer: ReturnType<typeof setTimeout> | null;
  focusedPrTimer: ReturnType<typeof setTimeout> | null;
  resizeObserver: ResizeObserver | null;
  requestedIssue: GitHubIssue | null;
}

/** Everything the component and its parts share; the component creates it once and provides it. */
export function createInboxContext(props: {
  workspaceId: string;
  showHeader?: boolean;
  provider: ReviewWorkspaceKind;
}) {
  const shared: InboxShared = {
    stackMergeRead: undefined,
    stackMergeCheckGeneration: 0,
    mergeRequestRead: undefined,
    mergeRequestGeneration: 0,
    lookupDiffRead: undefined,
    lookupDiffGeneration: 0,
    gitlabSearchGeneration: 0,
    lookupRead: undefined,
    lookupGeneration: 0,
    closedGeneration: 0,
    providerSearchGeneration: 0,
    focusExpiryTimer: null,
    focusedPrTimer: null,
    resizeObserver: null,
    requestedIssue: null,
  };
  const state = useInboxPaneState({ props });
  const gitlab = useGitLabLookup({ shared, ...state });
  const github = useGitHubLookup({ shared, ...state, ...gitlab });
  const saved = useInboxSavedSearches({ shared, ...state, ...github });
  const filters = useInboxFilters({ props, shared, ...state });
  const grouping = useInboxGrouping({ ...state, ...filters });
  const actions = useInboxPaneActions({ props, shared, ...state, ...github, ...saved, ...filters });
  return { shared, ...state, ...gitlab, ...github, ...saved, ...filters, ...grouping, ...actions };
}

export type InboxContext = ReturnType<typeof createInboxContext> & ReturnType<typeof useInboxConnectionFocus>;

export const inboxContextKey: InjectionKey<InboxContext> = Symbol("inboxContextKey");

export function useInboxContext(): InboxContext {
  const context = inject(inboxContextKey);
  if (!context) throw new Error("useInboxContext needs the component that provides it");
  return context;
}
