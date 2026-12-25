import { computed, ref } from "vue";
import type { ComboboxOption } from "../../common/combobox-options.js";
import { parseGitHubRepositoryRemote } from "../../../../electron/shared/github-repository-remote.js";
import { type GitHubIssueStatusOption } from "../../../../electron/shared/github-issue.js";
import type { useIssueSearchState } from "./useIssueSearchState.js";

export type GitHubUpdatedWithin = "" | "day" | "week" | "month" | "quarter";
export interface GitHubIssueFiltersDeps extends Pick<
  ReturnType<typeof useIssueSearchState>,
  "githubAccountId" | "profileId" | "store" | "githubConnections" | "issueProvider" | "results"
> {
  githubPane: boolean;
}

export function useGitHubIssueFilters(ctx: GitHubIssueFiltersDeps) {
  const { githubPane, githubAccountId, profileId, store, githubConnections, issueProvider, results } = ctx;

  const limitToGitHubWorkspace = ref(!githubPane);
  const githubSearchState = ref<"all" | "open" | "closed">("all");
  const GITHUB_UPDATED_WITHIN_OPTIONS: Array<{ value: GitHubUpdatedWithin; label: string }> = [
    { value: "", label: "Any time" },
    { value: "day", label: "Today" },
    { value: "week", label: "Last 7 days" },
    { value: "month", label: "Last 30 days" },
    { value: "quarter", label: "Last 90 days" },
  ];
  const githubSearchUpdatedWithin = ref<GitHubUpdatedWithin>("");
  const githubAssignedToMe = ref(false);
  const githubCommentedByMe = ref(false);
  const githubAuthoredByMe = ref(false);
  const githubSearchLabel = ref("");
  const githubSearchAssignee = ref("");
  const githubSearchCommenter = ref("");
  const githubSearchAuthor = ref("");
  const githubSearchMilestone = ref("");
  /** An issue status ("In progress"); it implies the state, so it is set only with "All states". */
  const githubSearchStatus = ref("");
  const selectedGitHubRepository = ref("");
  const hasGitHubSearchFilters = computed(() =>
    Boolean(
      githubSearchState.value !== "all" ||
      githubSearchStatus.value ||
      githubSearchUpdatedWithin.value ||
      githubAssignedToMe.value ||
      githubCommentedByMe.value ||
      githubAuthoredByMe.value ||
      githubSearchAssignee.value ||
      githubSearchCommenter.value ||
      githubSearchAuthor.value ||
      githubSearchLabel.value ||
      githubSearchMilestone.value,
    ),
  );
  /** Label, milestone, author, assignee and commenter: kept folded away until one of them is set. */
  const githubFieldFilterCount = computed(
    () =>
      [
        githubSearchLabel.value,
        githubSearchMilestone.value,
        githubSearchAuthor.value,
        githubSearchAssignee.value,
        githubSearchCommenter.value,
      ].filter(Boolean).length,
  );
  const githubMoreFiltersOpen = ref(false);
  function onMoreFiltersToggle(event: Event): void {
    githubMoreFiltersOpen.value = (event.target as HTMLDetailsElement).open;
  }
  const githubFilterPreference = computed(() =>
    githubAccountId.value
      ? `strideterm.github-issue-filters.${encodeURIComponent(profileId.value)}:${encodeURIComponent(githubAccountId.value)}`
      : "",
  );

  const GITHUB_STATUS_OPTION_PREFIX = "status:";
  const githubStatusOptionValue = (name: string) => `${GITHUB_STATUS_OPTION_PREFIX}${name}`;

  function setGitHubSearchState(value: unknown): void {
    if (typeof value === "string" && value.startsWith(GITHUB_STATUS_OPTION_PREFIX)) {
      // A status implies the state, so choosing one resets Open / Closed to All states.
      githubSearchStatus.value = normalizeGitHubStatusName(value.slice(GITHUB_STATUS_OPTION_PREFIX.length));
      githubSearchState.value = "all";
    } else {
      githubSearchState.value = value === "open" || value === "closed" ? value : "all";
      githubSearchStatus.value = "";
    }
    saveGitHubFilters();
  }

  /** The same limits the backend applies to a status filter, so a saved or suggested name is never refused. */
  function normalizeGitHubStatusName(value: unknown): string {
    const name = typeof value === "string" ? value.trim() : "";
    return name.length <= 100 && !/["\\\p{Cc}\p{Zl}\p{Zp}]/u.test(name) ? name : "";
  }

  function setGitHubSearchUpdatedWithin(value: unknown): void {
    githubSearchUpdatedWithin.value = GITHUB_UPDATED_WITHIN_OPTIONS.some((option) => option.value === value)
      ? (value as GitHubUpdatedWithin)
      : "";
    saveGitHubFilters();
  }

  function setGitHubAssignedToMe(event: Event): void {
    githubAssignedToMe.value = (event.target as HTMLInputElement).checked;
    if (githubAssignedToMe.value) githubSearchAssignee.value = "";
    saveGitHubFilters();
  }

  function setGitHubCommentedByMe(event: Event): void {
    githubCommentedByMe.value = (event.target as HTMLInputElement).checked;
    if (githubCommentedByMe.value) githubSearchCommenter.value = "";
    saveGitHubFilters();
  }

  function setGitHubAuthoredByMe(event: Event): void {
    githubAuthoredByMe.value = (event.target as HTMLInputElement).checked;
    if (githubAuthoredByMe.value) githubSearchAuthor.value = "";
    saveGitHubFilters();
  }

  const githubFilters = computed(() => ({
    state: githubSearchState.value,
    status: githubSearchStatus.value,
    updatedWithin: githubSearchUpdatedWithin.value,
    assignedToMe: githubAssignedToMe.value,
    commentedByMe: githubCommentedByMe.value,
    authoredByMe: githubAuthoredByMe.value,
    assignee: githubSearchAssignee.value,
    commenter: githubSearchCommenter.value,
    author: githubSearchAuthor.value,
    label: githubSearchLabel.value,
    milestone: githubSearchMilestone.value,
  }));
  type GitHubIssueFilters = typeof githubFilters.value;
  type GitHubIssueFilterHistoryEntry = GitHubIssueFilters & { repository?: string };
  const githubFilterHistory = ref<GitHubIssueFilterHistoryEntry[]>([]);
  const githubFilterHistoryOptions = computed(() => [
    { value: "", label: "Recent filters" },
    ...githubFilterHistory.value.map((filters, index) => ({
      value: String(index),
      disabled: !canRestoreGitHubFilters(filters),
      label: [
        filters.repository,
        filters.state === "all" ? "" : filters.state === "open" ? "Open" : "Closed",
        filters.status && `Status · ${filters.status}`,
        GITHUB_UPDATED_WITHIN_OPTIONS.find((option) => option.value === filters.updatedWithin && option.value)?.label,
        filters.assignedToMe ? "Assigned to me" : "",
        filters.commentedByMe ? "Commented by me" : "",
        filters.authoredByMe ? "Opened by me" : "",
        filters.assignee && `Assignee · ${filters.assignee}`,
        filters.commenter && `Commenter · ${filters.commenter}`,
        filters.author && `Author · ${filters.author}`,
        filters.label && `Label · ${filters.label}`,
        filters.milestone && `Milestone · ${filters.milestone}`,
      ]
        .filter(Boolean)
        .join(" / "),
    })),
  ]);

  function normalizeGitHubFilters(value: unknown): GitHubIssueFilters {
    const saved = value as Partial<GitHubIssueFilters> | null;
    const status = normalizeGitHubStatusName(saved?.status);
    return {
      // A status implies the state: a stored pair of both is read as the status alone.
      state: !status && (saved?.state === "open" || saved?.state === "closed") ? saved.state : "all",
      status,
      updatedWithin: GITHUB_UPDATED_WITHIN_OPTIONS.some(
        (option) => option.value && option.value === saved?.updatedWithin,
      )
        ? (saved!.updatedWithin as GitHubUpdatedWithin)
        : "",
      assignedToMe: saved?.assignedToMe === true,
      commentedByMe: saved?.commentedByMe === true,
      authoredByMe: saved?.authoredByMe === true,
      assignee: !saved?.assignedToMe && typeof saved?.assignee === "string" ? saved.assignee.trim().slice(0, 100) : "",
      commenter:
        !saved?.commentedByMe && typeof saved?.commenter === "string" ? saved.commenter.trim().slice(0, 100) : "",
      author: !saved?.authoredByMe && typeof saved?.author === "string" ? saved.author.trim().slice(0, 100) : "",
      label: typeof saved?.label === "string" ? saved.label.slice(0, 100) : "",
      milestone: typeof saved?.milestone === "string" ? saved.milestone.slice(0, 100) : "",
    };
  }

  function applyGitHubFilters(filters: GitHubIssueFilters): void {
    githubSearchState.value = filters.state;
    githubSearchStatus.value = filters.status;
    githubSearchUpdatedWithin.value = filters.updatedWithin;
    githubAssignedToMe.value = filters.assignedToMe;
    githubCommentedByMe.value = filters.commentedByMe;
    githubAuthoredByMe.value = filters.authoredByMe;
    githubSearchAssignee.value = filters.assignee;
    githubSearchCommenter.value = filters.commenter;
    githubSearchAuthor.value = filters.author;
    githubSearchLabel.value = filters.label;
    githubSearchMilestone.value = filters.milestone;
  }

  function clearGitHubFilters(): void {
    applyGitHubFilters(normalizeGitHubFilters(null));
    saveGitHubFilters();
  }

  function canRestoreGitHubFilters(filters: GitHubIssueFilterHistoryEntry): boolean {
    const repository = filters.repository;
    return !repository || (!githubWorkspaceScope.value && isGitHubSearchRepository(repository));
  }

  function restoreRecentGitHubFilters(value: unknown): void {
    if (typeof value !== "string" || !/^\d+$/.test(value)) return;
    const filters = githubFilterHistory.value[Number(value)];
    if (!filters || !canRestoreGitHubFilters(filters)) return;
    applyGitHubFilters(filters);
    if (filters.repository !== undefined && !githubWorkspaceScope.value)
      selectedGitHubRepository.value = filters.repository;
    saveGitHubFilters();
  }

  function setGitHubSearchRepository(value: unknown): void {
    if (typeof value !== "string" || !githubRepositoryOptions.value.some((option) => option.value === value)) return;
    selectedGitHubRepository.value = value;
    saveGitHubFilters();
  }

  function hasSavedGitHubFilters(): boolean {
    const key = githubFilterPreference.value;
    try {
      return Boolean(key && window.localStorage.getItem(key));
    } catch {
      return false;
    }
  }

  function saveGitHubFilters(): void {
    const key = githubFilterPreference.value;
    if (!key) return;
    try {
      window.localStorage.setItem(
        key,
        JSON.stringify({
          ...githubFilters.value,
          history: githubFilterHistory.value,
          repository: githubRepositoryScope.value,
        }),
      );
    } catch {
      // The filters remain usable when browser storage is unavailable.
    }
  }

  // One shape per entry: a search without a repository (the pane's "every repository" or a workspace's own scope) is
  // stored with an empty one, so the same filters are one entry, not two that read the same in Recent filters.
  function canonicalGitHubFilterEntry(entry: unknown): Required<GitHubIssueFilterHistoryEntry> {
    const repository = (entry as Partial<GitHubIssueFilterHistoryEntry> | null)?.repository;
    return {
      ...normalizeGitHubFilters(entry),
      repository: typeof repository === "string" ? repository.slice(0, 200) : "",
    };
  }

  function uniqueGitHubFilterHistory(entries: unknown[]): GitHubIssueFilterHistoryEntry[] {
    const seen = new Set<string>();
    return entries
      .map(canonicalGitHubFilterEntry)
      .filter((entry) => {
        const key = JSON.stringify(entry);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 5);
  }

  function rememberGitHubFilters(filters: GitHubIssueFilterHistoryEntry): void {
    githubFilterHistory.value = uniqueGitHubFilterHistory([filters, ...githubFilterHistory.value]);
    saveGitHubFilters();
  }
  const activeGitHubWorkspace = computed(() =>
    (store.payload?.appState?.workspaces || []).find(
      (workspace) =>
        workspace.id === store.activeWorkspace?.id &&
        (workspace.profileId || "default") === profileId.value &&
        workspace.review?.provider === "github" &&
        workspace.review.connectionId === githubAccountId.value,
    ),
  );
  const gitHubWorkspaceRepo = computed(() => {
    const repository = activeGitHubWorkspace.value?.review?.repository;
    const connection = githubConnections.value.find((account) => account.id === githubAccountId.value);
    const remote = parseGitHubRepositoryRemote(
      repository?.remoteUrl || "",
      connection?.hostUrl || "https://github.com",
    );
    return remote ? `${remote.owner}/${remote.repo}` : repository?.fullName || "";
  });

  const githubWorkspaceScope = computed(() => (limitToGitHubWorkspace.value ? activeGitHubWorkspace.value : undefined));
  const githubRepositoryOptions = computed(() => {
    const account = githubConnections.value.find(({ id }) => id === githubAccountId.value);
    const repositories = new Set((account?.repositoryFilters || []).map((repo) => repo.toLowerCase()));
    return [
      { value: "", label: "Configured repositories" },
      ...[...repositories].map((repo) => ({ value: repo, label: repo })),
    ];
  });
  function isGitHubSearchRepository(repository: string): boolean {
    return (
      githubRepositoryOptions.value.some(({ value }) => value === repository) ||
      (githubPane &&
        githubRepositoryOptions.value.length === 1 &&
        /^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i.test(repository))
    );
  }
  const githubRepositoryScope = computed(() =>
    isGitHubSearchRepository(selectedGitHubRepository.value) ? selectedGitHubRepository.value : "",
  );
  const hasGitHubSearchScope = computed(() =>
    Boolean(hasGitHubSearchFilters.value || githubWorkspaceScope.value || githubRepositoryScope.value),
  );
  // The Issues tab can list every issue of the account's repositories ("All states" and nothing else): the backend scopes
  // such a search to them. Quick search keeps needing a filter or a scope, so an empty field there still closes it.
  const canSearchGitHubWithoutText = computed(
    () => hasGitHubSearchScope.value || (githubPane && Boolean(githubAccountId.value)),
  );
  const githubSearchScope = computed(() => {
    if (issueProvider.value !== "github") return "";
    const account = githubConnections.value.find(({ id }) => id === githubAccountId.value);
    const workspace = githubWorkspaceScope.value;
    return JSON.stringify([
      account?.id,
      account?.accessDenied,
      account?.connectionScopeRevision,
      account?.hostUrl,
      account?.apiBaseUrl,
      account?.currentUserLogin,
      account?.tokenRef,
      account?.repositoryFilters,
      account?.ownerFilters,
      githubRepositoryScope.value,
      workspace?.id,
      workspace?.review?.repository?.fullName,
      workspace?.review?.repository?.remoteUrl,
    ]);
  });

  const githubFieldFilters = {
    label: githubSearchLabel,
    milestone: githubSearchMilestone,
    author: githubSearchAuthor,
    assignee: githubSearchAssignee,
    commenter: githubSearchCommenter,
  };
  /** The More filters fields apply on commit (a pick, Enter or leaving the field), as the plain inputs did on change. */
  function commitGitHubFieldFilter(field: keyof typeof githubFieldFilters, value: string): void {
    githubFieldFilters[field].value = value.trim();
    saveGitHubFilters();
  }

  // Suggestions for the More filters fields. They only help: a failed or missing load leaves the fields as free text.
  const githubFilterOptions = ref<{
    labels: string[];
    milestones: string[];
    users: string[];
    statuses: GitHubIssueStatusOption[];
  }>({
    labels: [],
    milestones: [],
    users: [],
    statuses: [],
  });
  const githubStatusesWanted = ref(false);
  const githubFilterOptionsLoading = ref(false);
  // The same pattern the backend accepts for a user filter, so a suggestion is never refused as a filter.
  const githubUserPattern = /^[a-z\d][a-z\d_-]{0,99}$/i;
  const githubFilterSuggestions = computed(() => {
    const toOptions = (names: string[]): ComboboxOption[] => names.map((name) => ({ value: name, label: name }));
    // People seen in the loaded results suggest themselves even when the repository lists could not be read.
    const seen = results.value.flatMap(({ github }) => (github ? [github.author, ...(github.assignees || [])] : []));
    const users = new Map<string, string>();
    for (const name of [...githubFilterOptions.value.users, ...seen]) {
      if (name && githubUserPattern.test(name) && !users.has(name.toLowerCase())) users.set(name.toLowerCase(), name);
    }
    // Labels seen in the results follow the repository's own, so the field has suggestions without a repository scope.
    const loadedLabels = new Set(githubFilterOptions.value.labels.map((name) => name.toLowerCase()));
    const seenLabels = new Map<string, string>();
    for (const name of results.value.flatMap(({ github }) => github?.labels || [])) {
      const key = name.toLowerCase();
      // The backend refuses a label filter with these characters or a longer name, so such a suggestion would not work.
      if (
        name &&
        name.length <= 100 &&
        !/["\\\p{Cc}\p{Zl}\p{Zp}]/u.test(name) &&
        !loadedLabels.has(key) &&
        !seenLabels.has(key)
      )
        seenLabels.set(key, name);
    }
    return {
      labels: toOptions([
        ...githubFilterOptions.value.labels,
        ...[...seenLabels.values()].sort((left, right) =>
          left.localeCompare(right, undefined, { sensitivity: "base" }),
        ),
      ]),
      milestones: toOptions(githubFilterOptions.value.milestones),
      users: toOptions(
        [...users.values()].sort((left, right) => left.localeCompare(right, undefined, { sensitivity: "base" })),
      ),
    };
  });
  /**
   * The state filter: All states, Open, Closed, then the statuses of the repository (or, without a repository scope or
   * where the lists could not be read, the statuses seen in the results). A chosen status stays in the list.
   */
  const githubStateSelectOptions = computed(() => {
    const statuses = new Map<string, string>();
    for (const { name } of githubFilterOptions.value.statuses) statuses.set(name.toLowerCase(), name);
    if (!statuses.size) {
      for (const { github } of results.value) {
        const name = github?.status?.name;
        if (name && !statuses.has(name.toLowerCase()) && normalizeGitHubStatusName(name)) {
          statuses.set(name.toLowerCase(), name);
        }
      }
    }
    const chosen = githubSearchStatus.value;
    if (chosen && !statuses.has(chosen.toLowerCase())) statuses.set(chosen.toLowerCase(), chosen);
    return [
      { value: "all", label: "All states" },
      { value: "open", label: "Open" },
      { value: "closed", label: "Closed" },
      ...(statuses.size
        ? [
            // CustomSelect has no groups: a disabled entry names the group.
            { value: "status-heading", label: "Status", disabled: true },
            ...[...statuses.values()].map((name) => ({ value: githubStatusOptionValue(name), label: name })),
          ]
        : []),
    ];
  });

  return {
    limitToGitHubWorkspace,
    githubSearchState,
    GITHUB_UPDATED_WITHIN_OPTIONS,
    githubSearchUpdatedWithin,
    githubAssignedToMe,
    githubCommentedByMe,
    githubAuthoredByMe,
    githubSearchLabel,
    githubSearchAssignee,
    githubSearchCommenter,
    githubSearchAuthor,
    githubSearchMilestone,
    githubSearchStatus,
    selectedGitHubRepository,
    hasGitHubSearchFilters,
    githubFieldFilterCount,
    githubMoreFiltersOpen,
    onMoreFiltersToggle,
    githubFilterPreference,
    githubStatusOptionValue,
    setGitHubSearchState,
    setGitHubSearchUpdatedWithin,
    setGitHubAssignedToMe,
    setGitHubCommentedByMe,
    setGitHubAuthoredByMe,
    githubFilters,
    githubFilterHistory,
    githubFilterHistoryOptions,
    normalizeGitHubFilters,
    applyGitHubFilters,
    clearGitHubFilters,
    restoreRecentGitHubFilters,
    setGitHubSearchRepository,
    hasSavedGitHubFilters,
    saveGitHubFilters,
    uniqueGitHubFilterHistory,
    rememberGitHubFilters,
    gitHubWorkspaceRepo,
    githubWorkspaceScope,
    githubRepositoryOptions,
    githubRepositoryScope,
    hasGitHubSearchScope,
    canSearchGitHubWithoutText,
    githubSearchScope,
    commitGitHubFieldFilter,
    githubFilterOptions,
    githubStatusesWanted,
    githubFilterOptionsLoading,
    githubFilterSuggestions,
    githubStateSelectOptions,
  };
}
