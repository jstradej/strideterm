import SearchSources from "../../common/SearchSources.vue";
import { computed, ref } from "vue";
import type { GitHubIssueSearchRequest } from "../../../../electron/backend/ipc-schemas.js";
import GitLabIssuesPane from "../../workspace/GitLabIssuesPane.vue";
import {
  type GitHubIssueCreate,
  type GitHubIssueCreateResult,
  type GitHubIssue,
} from "../../../../electron/shared/github-issue.js";
import { useJiraIssueLinkRoutes } from "../../../composables/useJiraIssueLinkRoutes.js";
import { useIsNarrow } from "../../../composables/useIsNarrow.js";
import { useAppStore } from "../../../stores/app.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { useJiraMyIssues, type JiraMyIssueCategory } from "../../../composables/useJiraMyIssues.js";

export type HeaderIssue = {
  ref: { connectionId: string; issueId: string; issueKey: string };
  summary?: string;
  status?: string;
  statusCategory?: string;
  updated?: string;
  github?: GitHubIssue;
};

export type GitHubConnectionRow = {
  id: string;
  label?: string;
  hostUrl?: string;
  apiBaseUrl?: string;
  currentUserLogin?: string;
  tokenRef?: string;
  accessDenied?: boolean;
  connectionScopeRevision?: number;
  repositoryFilters?: string[];
  ownerFilters?: string[];
  enabled?: boolean;
  profileId?: string;
};
export interface IssueSearchStateDeps {
  githubPane: boolean;
}

export function useIssueSearchState(ctx: IssueSearchStateDeps) {
  const { githubPane } = ctx;

  const store = useAppStore();
  const notifications = useNotificationStore();
  const profileId = computed(() => String(store.myActiveProfileId || "default"));
  const { routes } = useJiraIssueLinkRoutes((!githubPane && store.getApi()) || {}, profileId);
  let lastGitHubConnections: GitHubConnectionRow[] = [];
  const githubConnections = computed(() => {
    const snapshot = store.payload?.github as { connections?: GitHubConnectionRow[] } | undefined;
    // A state update without GitHub data keeps the last known connections: dropping them for one update would reset
    // the chosen account and the search scope, which clears the results and searches again.
    if (Array.isArray(snapshot?.connections)) lastGitHubConnections = snapshot.connections;
    return lastGitHubConnections.filter(
      (account) => account.enabled !== false && (account.profileId || "default") === profileId.value,
    );
  });
  const giteaSearchRef = ref<{ searchNow: () => Promise<void> } | null>(null);
  const issueProvider = ref<"jira" | "github" | "gitlab" | "gitea">(githubPane ? "github" : "jira");
  const ISSUE_PROVIDER_LABELS: Record<typeof issueProvider.value, string> = {
    jira: "Jira",
    github: "GitHub",
    gitlab: "GitLab",
    gitea: "Gitea",
  };
  const gitlabIssuePane = ref<InstanceType<typeof GitLabIssuesPane>>();
  const providerLabel = computed(() => ISSUE_PROVIDER_LABELS[issueProvider.value]);
  const searchLabel = computed(() => `Search ${providerLabel.value}`);
  const githubAccountId = ref("");
  /** A GitHub search waits for the user to stop typing; it shows as searching meanwhile. */
  const searchPending = ref(false);
  const searching = computed(() => busy.value || searchPending.value);
  const selectedGitHubIssue = ref<GitHubIssue | null>(null);
  let githubIssueRead: AbortController | undefined;
  function cancelGitHubIssueRead() {
    githubIssueRead?.abort();
    githubIssueRead = undefined;
  }

  function readSelectedGitHubIssue(payload: GitHubIssueSearchRequest) {
    githubIssueRead ??= new AbortController();
    return store.getApi()?.searchGitHubIssues?.(payload, githubIssueRead.signal);
  }
  const githubLinkWorkspaceId = ref("");
  const githubLinkNotice = ref("");
  const issueCreation = ref<(GitHubIssueCreate & { account: string; host: string }) | null>(null);
  const issueCreationResult = ref<GitHubIssueCreateResult | null>(null);
  const issueCreationNotice = ref("");
  // Whether the notice reports a failure (error colours). Set right after the text; any new text clears it.
  const issueCreationNoticeIsError = ref(false);
  function failIssueCreationNotice(text: string): void {
    issueCreationNotice.value = text;
    issueCreationNoticeIsError.value = true;
  }
  const issueCommentDraft = ref<string | null>(null);
  const postedIssueComment = ref("");
  const savingIssueState = ref(false);
  const issueStateNotice = ref("");
  const issueStateNoticeIsError = ref(false);
  function failIssueStateNotice(text: string): void {
    issueStateNotice.value = text;
    issueStateNoticeIsError.value = true;
  }

  const { isMobile: isNarrow } = useIsNarrow();
  const isMobile = computed(() => !githubPane && isNarrow.value);

  const rootRef = ref<HTMLElement | null>(null);
  const chipRef = ref<HTMLButtonElement | null>(null);
  const inputRef = ref<HTMLInputElement | null>(null);
  const listRef = ref<HTMLElement | null>(null);
  const text = ref("");
  const searchedText = ref("");
  const searchedWithoutText = ref(false);
  const results = ref<HeaderIssue[]>([]);
  const truncated = ref(false);
  const githubNextPage = ref<number>();
  const githubTotalCount = ref<number>();
  const githubReachedResultLimit = ref<number>();
  /** GitHub search needs whole words, so recently updated issues were also matched by part of their title. */
  const githubTitleScanned = ref<number>();
  const githubTitleScanText = computed(() =>
    githubTitleScanned.value ? ` · titles of the last ${githubTitleScanned.value} updated issues checked too` : "",
  );
  const githubTitleScanTitle = computed(() =>
    githubTitleScanned.value
      ? "GitHub search matches whole words only, so the most recently updated issues in this repository were also matched by part of their title."
      : undefined,
  );
  const busy = ref(false);
  const error = ref("");
  const loadingMore = ref(false);
  /** When the Issues tab last got its results from GitHub; null while there are none. */
  const githubFetchedAt = ref<number | null>(null);
  const open = ref(githubPane);
  const activeIndex = ref(-1);
  const panelStyle = ref<Record<string, string>>({});

  const myIssues = useJiraMyIssues(() => store.getApi(), profileId);
  /** Which of my issue lists the panel shows; null while it shows search results. */
  const listMode = ref<JiraMyIssueCategory | null>(null);
  const clock = ref(Date.now());

  function isIssueKey(value: string): boolean {
    return /^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*$/i.test(value);
  }
  const moreSentinel = ref<HTMLElement | null>(null);
  /** The Link to workspace card, opened from the More menu of the Issues tab. */
  const githubLinkOpen = ref(false);
  const issueMoreMenu = ref<HTMLDetailsElement | null>(null);
  function closeIssueMoreMenu(): void {
    if (issueMoreMenu.value) issueMoreMenu.value.open = false;
  }

  const searchSources = ref<InstanceType<typeof SearchSources> | null>(null);

  return {
    store,
    notifications,
    profileId,
    routes,
    githubConnections,
    giteaSearchRef,
    issueProvider,
    ISSUE_PROVIDER_LABELS,
    gitlabIssuePane,
    providerLabel,
    searchLabel,
    githubAccountId,
    searchPending,
    searching,
    selectedGitHubIssue,
    cancelGitHubIssueRead,
    readSelectedGitHubIssue,
    githubLinkWorkspaceId,
    githubLinkNotice,
    issueCreation,
    issueCreationResult,
    issueCreationNotice,
    issueCreationNoticeIsError,
    failIssueCreationNotice,
    issueCommentDraft,
    postedIssueComment,
    savingIssueState,
    issueStateNotice,
    issueStateNoticeIsError,
    failIssueStateNotice,
    isMobile,
    rootRef,
    chipRef,
    inputRef,
    listRef,
    text,
    searchedText,
    searchedWithoutText,
    results,
    truncated,
    githubNextPage,
    githubTotalCount,
    githubReachedResultLimit,
    githubTitleScanned,
    githubTitleScanText,
    githubTitleScanTitle,
    busy,
    error,
    loadingMore,
    githubFetchedAt,
    open,
    activeIndex,
    panelStyle,
    myIssues,
    listMode,
    clock,
    isIssueKey,
    moreSentinel,
    githubLinkOpen,
    issueMoreMenu,
    closeIssueMoreMenu,
    searchSources,
  };
}
