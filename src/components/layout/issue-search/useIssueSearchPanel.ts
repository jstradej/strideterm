import { type IssueSearch } from "../../../app/quick-open.js";
import { nextTick } from "vue";
import { jiraViewTabId } from "../../../app/jira-view-tabs.js";
import { jiraIssueUrl } from "../../../lib/jira-issue-links.js";
import { userFacingMessage } from "../../../lib/error-message.js";
import { nudgeJiraPolling } from "../../../lib/jira-activity.js";
import { type JiraMyIssueCategory } from "../../../composables/useJiraMyIssues.js";
import type { useIssueSources } from "./useIssueSources.js";
import type { useIssueSearchState } from "./useIssueSearchState.js";
import type { useGitHubIssueDetail } from "./useGitHubIssueDetail.js";
import type { useIssueSearchLists } from "./useIssueSearchLists.js";
import type { useGitHubIssueFilters } from "./useGitHubIssueFilters.js";
import type { useIssueSearch } from "./useIssueSearch.js";
import type { HeaderIssue } from "./useIssueSearchState.js";
import type { IssueSearchShared } from "./issue-search-context.js";

export interface IssueSearchPanelDeps
  extends
    Pick<ReturnType<typeof useIssueSources>, "issueSourceOptions" | "quickOpen" | "unified">,
    Pick<
      ReturnType<typeof useIssueSearchState>,
      | "issueProvider"
      | "gitlabIssuePane"
      | "issueCreation"
      | "selectedGitHubIssue"
      | "text"
      | "store"
      | "myIssues"
      | "inputRef"
      | "open"
      | "savingIssueState"
      | "panelStyle"
      | "isMobile"
      | "chipRef"
      | "clock"
      | "searchPending"
      | "busy"
      | "listMode"
      | "activeIndex"
      | "searchedText"
      | "results"
      | "error"
      | "notifications"
      | "routes"
      | "searchSources"
      | "isIssueKey"
      | "giteaSearchRef"
      | "searchedWithoutText"
    >,
    Pick<ReturnType<typeof useGitHubIssueDetail>, "ensureJiraInbox" | "loadGitHubIssueDetail">,
    Pick<ReturnType<typeof useIssueSearchLists>, "showMine" | "visibleRows">,
    Pick<ReturnType<typeof useGitHubIssueFilters>, "canSearchGitHubWithoutText">,
    Pick<ReturnType<typeof useIssueSearch>, "runSearch"> {
  githubPane: boolean;
  shared: IssueSearchShared;
}

export function useIssueSearchPanel(ctx: IssueSearchPanelDeps) {
  const {
    githubPane,
    shared,
    issueSourceOptions,
    issueProvider,
    gitlabIssuePane,
    issueCreation,
    selectedGitHubIssue,
    text,
    store,
    myIssues,
    inputRef,
    open,
    savingIssueState,
    quickOpen,
    unified,
    panelStyle,
    isMobile,
    chipRef,
    clock,
    searchPending,
    busy,
    listMode,
    activeIndex,
    searchedText,
    results,
    error,
    notifications,
    ensureJiraInbox,
    loadGitHubIssueDetail,
    routes,
    searchSources,
    showMine,
    isIssueKey,
    visibleRows,
    giteaSearchRef,
    canSearchGitHubWithoutText,
    searchedWithoutText,
    runSearch,
  } = ctx;

  const PANEL_MARGIN = 8;
  const issueSearch: IssueSearch = {
    get sources() {
      return issueSourceOptions.value;
    },
    open(source = issueProvider.value) {
      if (!issueSourceOptions.value.some((option) => option.value === source) || gitlabIssuePane.value?.busy) return;
      if (!issueCreation.value && !selectedGitHubIssue.value) {
        if (source !== issueProvider.value) text.value = "";
        selectIssueSource(source);
      }
      openPanel();
      if (issueProvider.value === "jira") {
        nudgeJiraPolling(store.getApi());
        refreshMineInBackground(() => myIssues.refreshIfOld());
      }
      void nextTick(() => {
        inputRef.value?.focus();
        inputRef.value?.select();
      });
    },
    leave() {
      if (!open.value) return true;
      if (savingIssueState.value || issueCreation.value || selectedGitHubIssue.value || gitlabIssuePane.value?.busy)
        return false;
      closeSearchFromButton();
      return true;
    },
  };
  function chooseSource(source: string) {
    if (source === "files" || source === "sessions") quickOpen?.(source);
    else issueSearch.open(source);
  }
  function selectIssueSource(value: string | number) {
    if (gitlabIssuePane.value?.busy) return;
    const option = issueSourceOptions.value.find((source) => source.value === value);
    if (option) issueProvider.value = option.value;
  }

  function positionPanel(): void {
    if (githubPane) return;
    if (unified.value) {
      panelStyle.value = {};
      return;
    }
    const rect = (isMobile.value ? chipRef.value : inputRef.value)?.getBoundingClientRect();
    if (!rect) return;
    if (isMobile.value) {
      const top = rect.bottom + 4;
      panelStyle.value = {
        top: `${top}px`,
        left: `${PANEL_MARGIN}px`,
        width: `${Math.max(0, window.innerWidth - 2 * PANEL_MARGIN)}px`,
        maxHeight: `calc(var(--strideterm-visible-height) - ${top}px - ${PANEL_MARGIN}px)`,
      };
      return;
    }
    const width = Math.min(Math.max(rect.width, 420), Math.max(0, window.innerWidth - 2 * PANEL_MARGIN));
    const left = Math.max(PANEL_MARGIN, Math.min(rect.left, window.innerWidth - width - PANEL_MARGIN));
    panelStyle.value = { top: `${rect.bottom + 4}px`, left: `${left}px`, width: `${width}px` };
  }

  function openPanel(): void {
    positionPanel();
    clock.value = Date.now();
    open.value = true;
  }

  function closePanel(): void {
    if (gitlabIssuePane.value?.busy) return;
    if (shared.debounceTimer) clearTimeout(shared.debounceTimer);
    searchPending.value = false;
    if (shared.githubSearchRead) {
      shared.githubSearchRead.abort();
      shared.githubSearchRead = undefined;
      busy.value = false;
    }
    open.value = githubPane;
    selectedGitHubIssue.value = null;
    listMode.value = null;
    activeIndex.value = -1;
  }

  // Background refreshes: the runtime logs a failing request and the list shows its age, there is no action to report.
  function refreshMineInBackground(load: () => Promise<unknown>): void {
    void load()
      .catch(() => undefined)
      .finally(() => {
        clock.value = Date.now();
      });
  }

  function toggleList(category: JiraMyIssueCategory): void {
    if (gitlabIssuePane.value?.busy) return;
    if (unified.value && issueProvider.value !== "jira") text.value = "";
    issueProvider.value = "jira";
    if (open.value && listMode.value === category) {
      closePanel();
      return;
    }
    listMode.value = category;
    activeIndex.value = -1;
    openPanel();
    refreshMineInBackground(() => myIssues.load("if-stale"));
  }

  function toggleMobilePanel(): void {
    if (open.value) {
      closePanel();
      return;
    }
    openPanel();
    if (issueProvider.value === "jira") {
      nudgeJiraPolling(store.getApi());
      refreshMineInBackground(() => myIssues.refreshIfOld());
    }
    void nextTick(() => inputRef.value?.focus());
  }

  function selectMobileList(category: JiraMyIssueCategory): void {
    shared.generation++;
    if (shared.debounceTimer) clearTimeout(shared.debounceTimer);
    busy.value = false;
    text.value = "";
    searchedText.value = "";
    results.value = [];
    error.value = "";
    listMode.value = category;
    activeIndex.value = -1;
  }

  async function refreshMine(): Promise<void> {
    try {
      const rows = await myIssues.load("force");
      const failed = (rows || []).filter((row) => row.error).map((row) => row.label);
      if (failed.length) notifications.showError("Some Jira connections could not be refreshed", failed.join(", "));
    } catch (cause) {
      notifications.showError("Could not refresh your Jira issues", userFacingMessage(cause, "Jira did not answer."));
    } finally {
      clock.value = Date.now();
    }
  }

  async function openInboxIssues(): Promise<void> {
    closePanel();
    try {
      const workspaceId = await ensureJiraInbox();
      if (!workspaceId)
        throw new Error("The Jira inbox does not exist in this profile yet. Create it on the desktop first.");
      await store.activateWorkspace(workspaceId);
      await store.activateView(jiraViewTabId(workspaceId, "issues"));
    } catch (cause) {
      notifications.showError("Could not open the Jira inbox", userFacingMessage(cause, "Could not open Jira."));
    }
  }

  async function openIssue(issue: HeaderIssue): Promise<void> {
    if (issue.github) {
      await loadGitHubIssueDetail(issue.github);
      return;
    }
    closePanel();
    try {
      const workspaceId = await ensureJiraInbox();
      if (workspaceId) {
        store.requestJiraIssueOpen(workspaceId, issue.ref);
        await store.activateWorkspace(workspaceId);
        return;
      }
      const route = routes.value.find((item) => item.connectionId === issue.ref.connectionId);
      const url = route ? jiraIssueUrl(route, issue.ref.issueKey) : null;
      const api = store.getApi();
      if (!url || !api?.openExternal) throw new Error("There is no Jira inbox in this profile to open the issue in.");
      await api.openExternal(url);
    } catch (cause) {
      notifications.showError(
        `Could not open ${issue.ref.issueKey}`,
        userFacingMessage(cause, "Could not open the issue."),
      );
    }
  }

  async function showAllInInbox(): Promise<void> {
    const value = searchedText.value;
    closePanel();
    try {
      const workspaceId = await ensureJiraInbox();
      if (!workspaceId)
        throw new Error("The Jira inbox does not exist in this profile yet. Create it on the desktop first.");
      store.requestJiraSearch(workspaceId, value);
      await store.activateWorkspace(workspaceId);
      await store.activateView(jiraViewTabId(workspaceId, "issues"));
    } catch (cause) {
      notifications.showError("Could not show the Jira results", userFacingMessage(cause, "Could not open Jira."));
    }
  }

  /** The close button: like Esc, but focus is not sent back to the input, whose focus would reopen the panel. */
  function closeSearchFromButton(): void {
    if (savingIssueState.value) return;
    shared.generation++;
    busy.value = false;
    issueCreation.value = null;
    closePanel();
  }

  function dismissSearch(): void {
    if (savingIssueState.value || gitlabIssuePane.value?.busy) return;
    shared.generation++;
    busy.value = false;
    issueCreation.value = null;
    if (unified.value || isMobile.value) chipRef.value?.focus();
    else inputRef.value?.focus();
    closePanel();
  }
  function onKeydown(event: KeyboardEvent): void {
    if (searchSources.value?.cycle(event)) return;
    if (issueCreation.value && event.key !== "Escape") return;
    const footer =
      issueProvider.value === "jira" && (showMine.value || (searchedText.value && !isIssueKey(searchedText.value)))
        ? 1
        : 0;
    const optionCount = visibleRows.value.length + footer;
    if (event.key === "Escape") {
      event.stopPropagation();
      if (issueProvider.value === "gitlab") event.preventDefault();
      if (open.value) dismissSearch();
      else inputRef.value?.blur();
      return;
    }
    if (issueProvider.value === "gitlab") {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        openPanel();
        void nextTick(() => gitlabIssuePane.value?.searchFromHeader());
      }
      return;
    }
    // The result list is hidden behind an open issue detail; selecting from it would replace the issue and its drafts.
    if (selectedGitHubIssue.value) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!open.value || !optionCount) return;
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      activeIndex.value = (activeIndex.value + step + optionCount) % optionCount;
      return;
    }
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (issueProvider.value === "gitea") {
      void giteaSearchRef.value?.searchNow();
      return;
    }
    if (open.value && showMine.value) {
      if (activeIndex.value >= 0 && activeIndex.value < visibleRows.value.length)
        void openIssue(visibleRows.value[activeIndex.value]);
      else if (activeIndex.value === visibleRows.value.length) void openInboxIssues();
      return;
    }
    const value = text.value.trim();
    if (!value && (issueProvider.value !== "github" || !canSearchGitHubWithoutText.value || busy.value)) return;
    const settled = open.value && !busy.value && (value ? value === searchedText.value : searchedWithoutText.value);
    if (settled && activeIndex.value >= 0 && activeIndex.value < visibleRows.value.length) {
      void openIssue(visibleRows.value[activeIndex.value]);
      return;
    }
    if (settled && activeIndex.value === results.value.length && optionCount > results.value.length) {
      void showAllInInbox();
      return;
    }
    void runSearch(value, true);
  }

  function onWindowChange(): void {
    if (open.value) void nextTick(positionPanel);
  }
  function onWindowFocus(): void {
    if (!routes.value.length) return;
    nudgeJiraPolling(store.getApi());
    refreshMineInBackground(() => myIssues.refreshIfOld());
  }

  return {
    issueSearch,
    chooseSource,
    selectIssueSource,
    openPanel,
    closePanel,
    refreshMineInBackground,
    toggleList,
    toggleMobilePanel,
    selectMobileList,
    refreshMine,
    openInboxIssues,
    openIssue,
    showAllInInbox,
    closeSearchFromButton,
    dismissSearch,
    onKeydown,
    onWindowChange,
    onWindowFocus,
  };
}
