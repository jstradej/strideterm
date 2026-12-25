import { computed, reactive } from "vue";
import { formatSyncAge } from "../../../app/relative-age.js";
import { type JiraMyIssueCategory } from "../../../composables/useJiraMyIssues.js";
import type { useIssueSearchState } from "./useIssueSearchState.js";
import type { HeaderIssue } from "./useIssueSearchState.js";

export interface IssueSearchListsDeps extends Pick<
  ReturnType<typeof useIssueSearchState>,
  | "issueProvider"
  | "listMode"
  | "isMobile"
  | "text"
  | "searchedText"
  | "myIssues"
  | "results"
  | "githubConnections"
  | "clock"
  | "routes"
> {
  githubPane: boolean;
}

export function useIssueSearchLists(ctx: IssueSearchListsDeps) {
  const {
    githubPane,
    issueProvider,
    listMode,
    isMobile,
    text,
    searchedText,
    myIssues,
    results,
    githubConnections,
    clock,
    routes,
  } = ctx;

  const CATEGORY_LABEL: Record<JiraMyIssueCategory, string> = { new: "To Do", indeterminate: "In Progress" };
  /** The my-issues list on screen: the picked one, or on a phone with nothing typed the In Progress list, else To Do. */
  const showMine = computed<JiraMyIssueCategory | null>(() => {
    if (issueProvider.value !== "jira") return null;
    if (listMode.value) return listMode.value;
    if (!isMobile.value || text.value.trim() || searchedText.value) return null;
    return (["indeterminate", "new"] as const).find((category) => myIssues.issuesIn(category).length) ?? null;
  });
  const visibleRows = computed<HeaderIssue[]>(() =>
    showMine.value
      ? myIssues.issuesIn(showMine.value)
      : githubGrouped.value
        ? githubGroups.value.flatMap((group) => group.rows.map((row) => row.issue))
        : results.value,
  );
  /** The rows of the flat list; the Issues tab draws its own, in repository groups. */
  const flatRows = computed<HeaderIssue[]>(() => (githubGrouped.value ? [] : visibleRows.value));
  const githubGrouped = computed(() => githubPane && issueProvider.value === "github");
  // Collapsed repositories of the Issues tab; like the inbox's, kept in memory only.
  const collapsedRepositories = reactive(new Set<string>());
  /**
   * The results by repository, the repository of the most recently updated issue first; inside a group the order is the
   * server's. A collapsed group lists no rows, so the active row and the arrow keys only ever meet visible ones.
   */
  const githubGroups = computed(() => {
    const byRepository = new Map<string, { issues: HeaderIssue[]; newest: number }>();
    for (const issue of results.value) {
      const repository = issue.github?.repository ?? "";
      const group = byRepository.get(repository) ?? { issues: [], newest: -Infinity };
      group.issues.push(issue);
      group.newest = Math.max(group.newest, Date.parse(issue.github?.updatedAt ?? "") || 0);
      byRepository.set(repository, group);
    }
    let index = 0;
    return [...byRepository]
      .sort(([, a], [, b]) => b.newest - a.newest)
      .map(([key, group]) => {
        const collapsed = collapsedRepositories.has(key);
        const slash = key.indexOf("/");
        return {
          key,
          collapsed,
          owner: slash < 0 ? "" : key.slice(0, slash),
          name: slash < 0 ? key : key.slice(slash + 1),
          count: group.issues.length,
          rows: collapsed ? [] : group.issues.map((issue) => ({ issue, index: index++ })),
        };
      });
  });
  function toggleRepositoryGroup(repository: string): void {
    if (!collapsedRepositories.delete(repository)) collapsedRepositories.add(repository);
  }
  function isOwnGitHubIssue(issue: HeaderIssue): boolean {
    const author = issue.github?.author?.toLowerCase();
    const login = githubConnections.value.find((account) => account.id === issue.ref.connectionId)?.currentUserLogin;
    return Boolean(author && login && author === login.toLowerCase());
  }
  const ageText = computed(() => {
    const at = myIssues.fetchedAt.value;
    if (at === null) return "not loaded yet";
    return `synced ${formatSyncAge(at, clock.value)} ago`;
  });
  const syncedText = computed(() => {
    const at = myIssues.fetchedAt.value;
    if (at === null) return "";
    return `synced ${formatSyncAge(at, clock.value)} ago`;
  });
  const syncedHint = computed(() => (text.value || issueProvider.value !== "jira" ? "" : syncedText.value));
  const counters = computed(() =>
    (["new", "indeterminate"] as const).map((category) => ({
      category,
      label: CATEGORY_LABEL[category],
      count: `${myIssues.issuesIn(category).length}${myIssues.hasMore.value ? "+" : ""}`,
    })),
  );
  const mobileAgeText = computed(() => {
    if (myIssues.loading.value) return "Refreshing…";
    const base = syncedText.value || "not loaded yet";
    const failed = myIssues.failedLabels.value;
    return failed.length ? `${base} · ${failed.join(", ")} could not be refreshed` : base;
  });
  const badges = computed(() =>
    (["new", "indeterminate"] as const).flatMap((category) => {
      const count = myIssues.issuesIn(category).length;
      if (!count) return [];
      const text = `${count}${myIssues.hasMore.value ? "+" : ""}`;
      const label = `My ${CATEGORY_LABEL[category]} issues: ${text}`;
      return [{ category, text, label, title: `${label} · ${ageText.value}. Click to list them.` }];
    }),
  );
  const listTitle = computed(() => (showMine.value ? `My ${CATEGORY_LABEL[showMine.value]}` : ""));
  const listAgeText = computed(() => {
    if (myIssues.loading.value) return "Refreshing…";
    const failed = myIssues.failedLabels.value;
    return failed.length ? `${ageText.value} · ${failed.join(", ")} could not be refreshed` : ageText.value;
  });
  const listEmptyText = computed(() => {
    if (myIssues.loading.value) return "Loading your issues…";
    if (myIssues.failedLabels.value.length) return "Your Jira issues could not be loaded.";
    return "Nothing here.";
  });

  function sourceLabel(issue: HeaderIssue): string {
    if (issue.github)
      return githubConnections.value.find((account) => account.id === issue.github?.connectionId)?.label || "GitHub";
    return routes.value.find((route) => route.connectionId === issue.ref.connectionId)?.label || "";
  }

  return {
    showMine,
    visibleRows,
    flatRows,
    githubGrouped,
    collapsedRepositories,
    githubGroups,
    toggleRepositoryGroup,
    isOwnGitHubIssue,
    syncedHint,
    counters,
    mobileAgeText,
    badges,
    listTitle,
    listAgeText,
    listEmptyText,
    sourceLabel,
  };
}
