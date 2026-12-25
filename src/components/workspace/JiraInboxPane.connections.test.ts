import { describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { reactive } from "vue";
import type { JiraWorkspaceViewsState } from "../../../electron/shared/types/jira-workspace-views.js";
import { writeLastJiraSearch } from "./jira/jira-view-preferences.js";
import { jiraQuerySaveSchema } from "../../../electron/backend/ipc-schemas.js";
import JiraInboxPane from "./JiraInboxPane.vue";
import { mockStoreState, transport } from "../../../test/helpers/JiraInboxPane-mocks.js";
import {
  registerJiraInboxPaneHooks,
  chooseCustomSelect,
  answerFirstOpenSearch,
  openToolbarMenuItem,
  chooseView,
  expectEveryCallToMatch,
  desktopJiraFailure,
  openSettingsView,
} from "../../../test/helpers/JiraInboxPane-harness.js";

vi.mock("../../stores/app.js", async () =>
  (await import("../../../test/helpers/JiraInboxPane-mocks.js")).mockAppStore(),
);

describe("JiraInboxPane", () => {
  registerJiraInboxPaneHooks();

  test("personal view defaults to Open and can restore All from its synchronized cache", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.isMobileSession = true;
    const savedView = {
      viewId: "saved-personal-scope",
      kind: "personal" as const,
      connectionId: "jira-1",
      boardId: null,
      boardName: "My issues",
      title: "My issues",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const state: JiraWorkspaceViewsState = {
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: { [savedView.viewId]: { state: "syncing", startedAt: Date.now() } },
    };
    const payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
      jiraWorkspaceViews: { "jira:ws": state },
    });
    mockStoreState.payload = payload;
    transport.getJiraWorkspaceViews.mockResolvedValue(state);
    transport.buildJiraOwnIssuesQuery.mockImplementation(async ({ personalScope }) => ({
      jql:
        personalScope === "all"
          ? 'assignee = "alice" ORDER BY updated DESC'
          : 'assignee = "alice" AND statusCategory != Done ORDER BY updated DESC',
      identityLabel: "Alice",
    }));
    const openIssue = {
      ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
      summary: "Open ticket",
      status: "In Progress",
      statusCategory: "indeterminate" as const,
    };
    const doneIssue = {
      ref: { provider: "jira", connectionId: "jira-1", issueId: "1002", issueKey: "ENG-2" },
      summary: "Recently closed ticket",
      status: "Closed",
      statusCategory: "done" as const,
    };
    transport.searchJiraIssues.mockResolvedValueOnce({
      issues: [openIssue],
      hasMore: false,
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });

    const wrapper = mount(JiraInboxPane, {
      props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId },
    });
    await flushPromises();
    expect(transport.buildJiraOwnIssuesQuery).toHaveBeenCalledWith({ connectionId: "jira-1", personalScope: "open" });
    expect(transport.searchJiraIssues).toHaveBeenCalledWith(
      expect.objectContaining({
        jql: 'assignee = "alice" AND statusCategory != Done ORDER BY updated DESC',
        cacheOnly: true,
      }),
    );
    expect(wrapper.text()).toContain("Open only");
    expect(wrapper.text()).not.toContain("Recently closed ticket");

    const allState: JiraWorkspaceViewsState = {
      ...state,
      views: [state.views[0]!, { ...savedView, personalScope: "all" }],
      syncByViewId: { [savedView.viewId]: { state: "syncing", startedAt: Date.now() } },
    };
    transport.saveJiraWorkspaceView.mockResolvedValue(allState);
    await wrapper.get(".jira-personal-scope > summary").trigger("click");
    await chooseCustomSelect(wrapper, ".jira-personal-scope", "all");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await flushPromises();
    expect(transport.saveJiraWorkspaceView).toHaveBeenLastCalledWith({
      workspaceId: "jira:ws",
      view: expect.objectContaining({ kind: "personal", personalScope: "all" }),
    });

    transport.searchJiraIssues.mockResolvedValueOnce({
      issues: [openIssue, doneIssue],
      hasMore: false,
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });
    payload.jiraWorkspaceViews["jira:ws"] = {
      ...allState,
      syncByViewId: { [savedView.viewId]: { state: "idle", syncedAt: Date.now() } },
    };
    await flushPromises();
    expect(transport.buildJiraOwnIssuesQuery).toHaveBeenLastCalledWith({
      connectionId: "jira-1",
      personalScope: "all",
    });
    expect(transport.searchJiraIssues).toHaveBeenLastCalledWith(
      expect.objectContaining({ jql: 'assignee = "alice" ORDER BY updated DESC', cacheOnly: true }),
    );
    expect(wrapper.text()).toContain("Recently closed ticket");
    expect(wrapper.text()).toContain("All issues");
    expect(transport.searchJiraIssues).not.toHaveBeenCalledWith(expect.objectContaining({ forceRefresh: true }));
    wrapper.unmount();
  });

  test("persists the project scope on a native My issues view and applies it to the personal query and result read", async () => {
    mockStoreState.transportApi = transport;
    const savedView = {
      viewId: "personal-scope-project-test",
      kind: "personal" as const,
      connectionId: "jira-1",
      boardId: null,
      boardName: "My issues",
      title: "My issues",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const state: JiraWorkspaceViewsState = {
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: { [savedView.viewId]: { state: "syncing", startedAt: Date.now() } },
    };
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
      jiraWorkspaceViews: { "jira:ws": state },
    });
    transport.getJiraWorkspaceViews.mockResolvedValue(state);
    transport.saveJiraWorkspaceView.mockResolvedValue(state);
    transport.searchJiraIssues.mockResolvedValue({
      issues: [
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "1", issueKey: "OPS-1" },
          summary: "Operations issue",
        },
      ],
      hasMore: false,
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });

    const wrapper = mount(JiraInboxPane, {
      props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId },
    });
    await flushPromises();
    expect(transport.listJiraProjects).not.toHaveBeenCalled();
    await wrapper.get(".jira-project-scope-picker > summary").trigger("click");
    await flushPromises();
    await wrapper.get(".jira-project-scope-picker__search input").setValue("OPS");
    await wrapper.get('.jira-project-scope-picker__project input[type="checkbox"]').setValue(true);
    await wrapper.get(".jira-project-scope-picker__apply").trigger("click");
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await flushPromises();
    expect(wrapper.get(".jira-personal-scope > summary").text()).toContain("OPS");

    expect(transport.buildJiraOwnIssuesQuery).toHaveBeenLastCalledWith({
      connectionId: "jira-1",
      personalScope: "open",
      projectKeys: ["OPS"],
    });
    expect(transport.searchJiraIssues).toHaveBeenLastCalledWith(
      expect.objectContaining({
        connectionId: "jira-1",
        cacheOnly: true,
        projectKeys: ["OPS"],
      }),
    );
    expect(transport.saveJiraWorkspaceView).toHaveBeenLastCalledWith({
      workspaceId: "jira:ws",
      view: expect.objectContaining({ kind: "personal", projectKeys: ["OPS"] }),
    });
    wrapper.unmount();
  });

  test("persists Use defaults as a null project override on a native My issues view", async () => {
    mockStoreState.transportApi = transport;
    const savedView = {
      viewId: "personal-scope-clear-test",
      kind: "personal" as const,
      connectionId: "jira-1",
      boardId: null,
      boardName: "My issues",
      title: "My issues",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: null,
      projectKeys: ["PLAT"],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const state: JiraWorkspaceViewsState = {
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: { [savedView.viewId]: { state: "idle", syncedAt: Date.now() } },
    };
    const storePayload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
      jiraWorkspaceViews: { "jira:ws": state },
    });
    mockStoreState.payload = storePayload;
    transport.getJiraWorkspaceViews.mockResolvedValue(state);
    transport.buildJiraOwnIssuesQuery.mockResolvedValue({
      jql: 'assignee = "alice" AND statusCategory != Done ORDER BY updated DESC',
      identityLabel: "Alice",
    });
    transport.searchJiraIssues.mockResolvedValue({
      issues: [],
      hasMore: false,
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });
    transport.saveJiraWorkspaceView.mockImplementation(async ({ view }) => {
      const nextViews = state.views.map((item) => {
        if (item.viewId !== savedView.viewId) return item;
        const { projectKeys, ...input } = view;
        return {
          ...savedView,
          ...input,
          ...(projectKeys === null
            ? { projectKeys: undefined }
            : projectKeys === undefined
              ? {}
              : { projectKeys: [...projectKeys] }),
        };
      });
      state.views = nextViews;
      const nextState = { ...state, views: nextViews };
      storePayload.jiraWorkspaceViews["jira:ws"] = nextState;
      return nextState;
    });

    const wrapper = mount(JiraInboxPane, {
      props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId },
    });
    await flushPromises();
    await wrapper.get(".jira-personal-scope > summary").trigger("click");
    await wrapper.get(".jira-project-scope-picker > summary").trigger("click");
    await wrapper
      .findAll(".jira-project-scope-picker__modes button")
      .find((button) => button.text() === "Use defaults")!
      .trigger("click");
    await wrapper.get(".jira-project-scope-picker__apply").trigger("click");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await flushPromises();
    expect(transport.saveJiraWorkspaceView).toHaveBeenLastCalledWith({
      workspaceId: "jira:ws",
      view: expect.objectContaining({ kind: "personal", projectKeys: null }),
    });

    await wrapper.get(".jira-project-scope-picker > summary").trigger("click");
    await wrapper
      .findAll(".jira-project-scope-picker__modes button")
      .find((button) => button.text() === "All projects")!
      .trigger("click");
    await wrapper.get(".jira-project-scope-picker__apply").trigger("click");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await flushPromises();
    expect(transport.saveJiraWorkspaceView).toHaveBeenLastCalledWith({
      workspaceId: "jira:ws",
      view: expect.objectContaining({ kind: "personal", projectKeys: [] }),
    });

    await wrapper.get(".jira-project-scope-picker > summary").trigger("click");
    await wrapper
      .findAll(".jira-project-scope-picker__modes button")
      .find((button) => button.text() === "Use defaults")!
      .trigger("click");
    await wrapper.get(".jira-project-scope-picker__apply").trigger("click");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await flushPromises();
    expect(transport.saveJiraWorkspaceView).toHaveBeenLastCalledWith({
      workspaceId: "jira:ws",
      view: expect.objectContaining({ kind: "personal", projectKeys: null }),
    });
    wrapper.unmount();
  });

  test("shows a loading state instead of an empty message while the first personal sync is running", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.isMobileSession = true;
    const savedView = {
      viewId: "saved-personal-first-sync",
      kind: "personal" as const,
      connectionId: "jira-1",
      boardId: null,
      boardName: "My issues",
      title: "My issues",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const state: JiraWorkspaceViewsState = {
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: { [savedView.viewId]: { state: "syncing", startedAt: Date.now() } },
    };
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
      jiraWorkspaceViews: { "jira:ws": state },
    });
    transport.getJiraWorkspaceViews.mockResolvedValue(state);
    transport.searchJiraIssues.mockResolvedValueOnce(null);

    const wrapper = mount(JiraInboxPane, {
      props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId },
    });
    await flushPromises();
    expect(wrapper.find(".jira-native-issue-list").text()).toContain("Loading issues from Jira");
    expect(wrapper.find(".jira-native-issue-list").text()).not.toContain("No issues in this view.");
    wrapper.unmount();
  });

  test("shows a retry error instead of an empty message after an initial sync failure", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.isMobileSession = true;
    const savedView = {
      viewId: "saved-personal-sync-error",
      kind: "personal" as const,
      connectionId: "jira-1",
      boardId: null,
      boardName: "My issues",
      title: "My issues",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const state: JiraWorkspaceViewsState = {
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: { [savedView.viewId]: { state: "error", error: "Jira is unavailable." } },
    };
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
      jiraWorkspaceViews: { "jira:ws": state },
    });
    transport.getJiraWorkspaceViews.mockResolvedValue(state);
    transport.searchJiraIssues.mockResolvedValueOnce(null);
    transport.refreshJiraWorkspaceViews.mockResolvedValue({
      ...state,
      syncByViewId: { [savedView.viewId]: { state: "syncing", startedAt: Date.now() } },
    });

    const wrapper = mount(JiraInboxPane, {
      props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId },
    });
    await flushPromises();
    expect(wrapper.find(".jira-native-view-sync-error").text()).toContain("Jira is unavailable.");
    expect(wrapper.find(".jira-native-issue-list").text()).not.toContain("No issues in this view.");
    await wrapper.get(".jira-native-view-sync-error button").trigger("click");
    await flushPromises();
    expect(transport.refreshJiraWorkspaceViews).toHaveBeenCalledWith({
      workspaceId: "jira:ws",
      viewId: savedView.viewId,
    });
    wrapper.unmount();
  });

  test("keeps cached mobile issues visible and exposes retry when the saved view sync fails", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.isMobileSession = true;
    const savedView = {
      viewId: "saved-personal-cached-sync-error",
      kind: "personal" as const,
      connectionId: "jira-1",
      boardId: null,
      boardName: "My issues",
      title: "My issues",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const state: JiraWorkspaceViewsState = {
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: { [savedView.viewId]: { state: "error", error: "Jira returned HTTP 503." } },
    };
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
      jiraWorkspaceViews: { "jira:ws": state },
    });
    transport.getJiraWorkspaceViews.mockResolvedValue(state);
    transport.searchJiraIssues.mockResolvedValueOnce({
      issues: [
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
          summary: "Cached issue stays available",
          status: "In Progress",
          statusId: "3",
          statusCategory: "indeterminate",
        },
      ],
      hasMore: false,
      cache: { source: "cache", fetchedAt: Date.now(), stale: true },
    });
    transport.refreshJiraWorkspaceViews.mockResolvedValue({
      ...state,
      syncByViewId: { [savedView.viewId]: { state: "syncing", startedAt: Date.now() } },
    });

    const wrapper = mount(JiraInboxPane, {
      props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId },
    });
    await flushPromises();
    expect(wrapper.text()).toContain("Cached issue stays available");
    expect(wrapper.find(".jira-native-view-sync-error").text()).toContain("Jira returned HTTP 503.");
    expect(wrapper.find(".jira-native-view-sync-error button").text()).toContain("Retry");
    await wrapper
      .findAll(".jira-native-view-toolbar__mode")
      .find((button) => button.text() === "Board")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-native-view-sync-error").exists()).toBe(true);
    expect(wrapper.find(".jira-board-issue").text()).toContain("Cached issue stays available");
    await wrapper.find(".jira-native-view-sync-error button").trigger("click");
    await flushPromises();
    expect(transport.refreshJiraWorkspaceViews).toHaveBeenCalledWith({
      workspaceId: "jira:ws",
      viewId: savedView.viewId,
    });
    expect(wrapper.text()).toContain("Cached issue stays available");
    wrapper.unmount();
  });

  test("opens My issues as a status board without selecting a Jira board", async () => {
    answerFirstOpenSearch();
    transport.listJiraBoards.mockResolvedValueOnce([]);
    transport.searchJiraIssues.mockResolvedValueOnce({
      issues: [
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "2001", issueKey: "ENG-2" },
          summary: "A personal issue",
          status: "In Progress",
          statusId: "3",
          statusCategory: "indeterminate",
        },
      ],
      hasMore: false,
      cache: { source: "network", fetchedAt: Date.now(), stale: false },
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Board")!
      .trigger("click");
    await flushPromises();
    await openToolbarMenuItem(wrapper, "Open My issues as a tab");
    expect(transport.buildJiraOwnIssuesQuery).toHaveBeenCalledWith({ connectionId: "jira-1" });
    expect(transport.getJiraBoardView).not.toHaveBeenCalled();
    expect(transport.searchJiraIssues).toHaveBeenCalledWith({
      connectionId: "jira-1",
      jql: 'assignee = "alice" ORDER BY updated DESC',
      limit: 50,
      cacheOnly: true,
    });
    expect(wrapper.find(".jira-board-columns").exists()).toBe(true);
    expect(wrapper.findAll(".jira-board-column__header").map((header) => header.text())).toContain("In progress1");
    expect(wrapper.text()).not.toContain("Select a board to start viewing issues.");

    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Issues")!
      .trigger("click");
    await wrapper.get(".jira-search-details > summary").trigger("click");
    transport.searchJiraIssues.mockResolvedValueOnce({
      issues: [
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "3001", issueKey: "OPS-1" },
          summary: "New",
          status: "Open",
          statusId: "1",
          statusCategory: "new",
        },
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "3002", issueKey: "OPS-2" },
          summary: "Working",
          status: "In Progress",
          statusId: "2",
          statusCategory: "indeterminate",
        },
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "3003", issueKey: "OPS-3" },
          summary: "Review",
          status: "Reviewing",
          statusId: "3",
          statusCategory: "indeterminate",
        },
      ],
      hasMore: false,
      cache: { source: "network", fetchedAt: Date.now(), stale: false },
    });
    await wrapper.get(".jira-search input").setValue("project = OPS ORDER BY updated DESC");
    await wrapper.get(".jira-search").trigger("submit");
    await flushPromises();
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Board")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-board-toolbar").text()).toContain("Search results");
    expect(wrapper.find(".jira-board-columns").text()).toContain("OPS-3");
    expect(wrapper.find('[aria-label="Issues without a matching board column"]').exists()).toBe(false);
    expect(wrapper.find(".jira-board-empty").exists()).toBe(false);
  });

  test("keeps compact synthetic boards in compact layout and makes each column keyboard scrollable", async () => {
    mockStoreState.isMobileSession = true;
    transport.listJiraBoards.mockResolvedValueOnce([]);
    transport.searchJiraIssues.mockResolvedValueOnce({
      issues: [
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "2001", issueKey: "ENG-2" },
          summary: "A personal issue",
          status: "In Progress",
          statusId: "3",
          statusCategory: "indeterminate",
        },
      ],
      hasMore: false,
      cache: { source: "network", fetchedAt: Date.now(), stale: false },
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:compact-board" } });
    await flushPromises();
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Board")!
      .trigger("click");
    await flushPromises();
    await openToolbarMenuItem(wrapper, "Open My issues as a tab");
    expect(wrapper.get(".jira-inbox").classes()).toContain("jira-inbox--compact-board");
    const emptyDoneColumn = wrapper.get('[aria-label="Done issues"]');
    expect(emptyDoneColumn.attributes("tabindex")).toBe("0");
    expect(emptyDoneColumn.element.tagName).toBe("DIV");
    wrapper.unmount();
  });

  test("shows actual linked development as recent activity and opens its workspace", async () => {
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [
          {
            id: "task-recent",
            name: "Implement ENG-7",
            kind: "task",
            profileId: "default",
            lastWorkedAt: "2026-10-27T15:30:00.000Z",
            task: {
              state: "running",
              startedAt: "2026-10-26T09:00:00.000Z",
              jiraIssueRefs: [{ provider: "jira", connectionId: "jira-1", issueId: "7001", issueKey: "ENG-7" }],
              jiraIssueSnapshots: [],
            },
          },
          {
            id: "task-prepared",
            name: "Prepared ENG-8",
            kind: "task",
            profileId: "default",
            task: {
              state: "idle",
              jiraIssueRefs: [{ provider: "jira", connectionId: "jira-1", issueId: "8001", issueKey: "ENG-8" }],
            },
          },
        ],
      },
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    const panel = wrapper.get(".jira-views-menu__panel");
    expect(panel.text()).toContain("ENG-7");
    expect(panel.text()).toContain("Development");
    expect(panel.text()).not.toContain("ENG-8");
    await panel
      .findAll("[role=menuitem]")
      .find((item) => item.text().includes("ENG-7"))!
      .trigger("click");
    expect(transport.activateWorkspace).toHaveBeenCalledWith("task-recent");
  });

  test("shows only explicitly viewed Jira issues as recently viewed and opens the cached detail flow", async () => {
    transport.getJiraIssue.mockResolvedValueOnce({
      ref: { provider: "jira", connectionId: "jira-1", issueId: "2001", issueKey: "ENG-2" },
      summary: "Recent issue",
      status: "Open",
      description: "Recent description",
    });
    transport.getJiraRecentIssues.mockResolvedValueOnce([
      {
        ref: { provider: "jira", connectionId: "jira-1", issueId: "2001", issueKey: "ENG-2" },
        summary: "Recent issue",
        status: "Open",
        viewedAt: Date.now(),
      },
    ]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    const recent = wrapper.get(".jira-views-menu__panel");
    expect(recent.text()).toContain("Recent");
    expect(recent.text()).toContain("ENG-2");
    await chooseView(wrapper, "ENG-2");
    expect(transport.getJiraIssue).toHaveBeenCalledWith({ connectionId: "jira-1", issueId: "2001", cacheOnly: true });
    expect(transport.rememberJiraIssueViewed).toHaveBeenCalledWith({
      ref: { provider: "jira", connectionId: "jira-1", issueId: "2001", issueKey: "ENG-2" },
    });
    wrapper.unmount();
  });

  test("keeps recent Jira issue and development cards inside the selected project scope", async () => {
    transport.listJiraConnections.mockResolvedValueOnce([
      {
        id: "jira-1",
        label: "Engineering",
        deployment: "data-center",
        webUrl: "https://jira.example.com",
        accountPurpose: "technical",
        verifiedIdentity: { displayName: "Build Bot" },
        ownIdentity: { kind: "data-center", name: "alice", displayName: "Alice" },
        projectKeys: ["OPS"],
      },
    ]);
    transport.getJiraRecentSearches.mockResolvedValueOnce([{ jql: "project = ENG", usedAt: Date.now() }]);
    transport.getJiraRecentIssues.mockResolvedValueOnce([
      {
        ref: { provider: "jira", connectionId: "jira-1", issueId: "ops-1", issueKey: "OPS-1" },
        summary: "Operations ticket",
        status: "Open",
        viewedAt: Date.now(),
      },
      {
        ref: { provider: "jira", connectionId: "jira-1", issueId: "eng-1", issueKey: "ENG-1" },
        summary: "Engineering ticket",
        status: "Open",
        viewedAt: Date.now(),
      },
    ]);
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [
          {
            id: "task-ops",
            name: "Operations task",
            kind: "task",
            profileId: "default",
            lastWorkedAt: "2026-10-27T15:30:00.000Z",
            task: {
              state: "running",
              jiraIssueRefs: [{ provider: "jira", connectionId: "jira-1", issueId: "ops-2", issueKey: "OPS-2" }],
            },
          },
          {
            id: "task-eng",
            name: "Engineering task",
            kind: "task",
            profileId: "default",
            lastWorkedAt: "2026-10-27T16:30:00.000Z",
            task: {
              state: "running",
              jiraIssueRefs: [{ provider: "jira", connectionId: "jira-1", issueId: "eng-2", issueKey: "ENG-2" }],
            },
          },
        ],
      },
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    const recents = wrapper.get(".jira-views-menu__panel");
    expect(recents.text()).toContain("OPS-2");
    expect(recents.text()).not.toContain("ENG-2");
    expect(recents.text()).toContain("OPS-1");
    expect(recents.text()).not.toContain("ENG-1");
    expect(recents.text()).toContain("project = ENG");
    wrapper.unmount();
  });

  test("restores the last successful query from SQLite cache first and refreshes stale results in the background", async () => {
    writeLastJiraSearch(
      "default",
      "jira:search-prefs",
      { connectionId: "jira-1", jql: "project = PAY", kind: "jql", label: "Payments", filterId: null },
      localStorage,
    );
    const cachedIssue = {
      ref: { provider: "jira" as const, connectionId: "jira-1", issueId: "cache-1", issueKey: "PAY-1" },
      summary: "Cached result",
    };
    const freshIssue = {
      ref: { provider: "jira" as const, connectionId: "jira-1", issueId: "fresh-1", issueKey: "PAY-2" },
      summary: "Fresh result",
    };
    transport.searchJiraIssues
      .mockResolvedValueOnce({
        issues: [cachedIssue],
        cache: { source: "cache", fetchedAt: Date.now() - 60_000, stale: true },
      })
      .mockResolvedValueOnce({
        issues: [freshIssue],
        cache: { source: "network", fetchedAt: Date.now(), stale: false },
      });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:search-prefs" } });
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenNthCalledWith(1, {
      connectionId: "jira-1",
      jql: "project = PAY",
      limit: 50,
      cacheOnly: true,
    });
    expect(transport.searchJiraIssues).toHaveBeenNthCalledWith(2, {
      connectionId: "jira-1",
      jql: "project = PAY",
      limit: 50,
      forceRefresh: true,
    });
    expect(wrapper.text()).toContain("Fresh result");
    expect(wrapper.find(".jira-cache-status").exists()).toBe(false);
    expect(wrapper.get(".jira-head__sync").text()).toContain("Synced");
    expect((wrapper.find(".jira-search input").element as HTMLInputElement).value).toBe("project = PAY");
    wrapper.unmount();
  });

  test("nothing refreshes on a timer; returning to the window refreshes only data older than 5 minutes, once", async () => {
    writeLastJiraSearch(
      "default",
      "jira:search-return",
      { connectionId: "jira-1", jql: "project = PAY", kind: "jql", label: "Payments", filterId: null },
      localStorage,
    );
    const issue = {
      ref: { provider: "jira" as const, connectionId: "jira-1", issueId: "pay-1", issueKey: "PAY-1" },
      summary: "Result",
    };
    const start = Date.now();
    let now = start;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const rects = vi
      .spyOn(Element.prototype, "getClientRects")
      .mockReturnValue([{ width: 1, height: 1 }] as unknown as DOMRectList);
    // Like the runtime cache: a read past its 5-minute TTL comes back stale.
    transport.searchJiraIssues.mockImplementation(async (payload: { cacheOnly?: boolean }) => ({
      issues: [issue],
      cache: payload.cacheOnly
        ? { source: "cache", fetchedAt: start, stale: now - start >= 5 * 60_000 }
        : { source: "network", fetchedAt: now, stale: false },
    }));
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:search-return" }, attachTo: document.body });
    await flushPromises();
    const callsAfterMount = transport.searchJiraIssues.mock.calls.length;

    window.dispatchEvent(new Event("focus"));
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenCalledTimes(callsAfterMount);

    // Six minutes later the cached read is stale: one cache read, then one Jira request.
    now = start + 6 * 60_000;
    window.dispatchEvent(new Event("focus"));
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenCalledTimes(callsAfterMount + 2);
    expect(transport.searchJiraIssues).toHaveBeenLastCalledWith(expect.objectContaining({ forceRefresh: true }));

    window.dispatchEvent(new Event("focus"));
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenCalledTimes(callsAfterMount + 2);
    expect(transport.getJiraMyIssues).not.toHaveBeenCalled();
    wrapper.unmount();
    rects.mockRestore();
    clock.mockRestore();
  });

  test("keeps the selected issue open when a passive background search refresh finishes", async () => {
    writeLastJiraSearch(
      "default",
      "jira:search-selection",
      { connectionId: "jira-1", jql: "project = PAY", kind: "jql", label: "Payments", filterId: null },
      localStorage,
    );
    const cachedIssue = {
      ref: { provider: "jira" as const, connectionId: "jira-1", issueId: "cache-1", issueKey: "PAY-1" },
      summary: "Cached result",
    };
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [
          { id: "jira:search-selection", name: "Jira inbox", kind: "jira", profileId: "default" },
          {
            id: "task-pay-1",
            name: "Implement PAY-1",
            kind: "task",
            profileId: "default",
            task: {
              state: "running",
              startedAt: "2026-10-27T15:00:00.000Z",
              jiraIssueRefs: [cachedIssue.ref],
              jiraIssueSnapshots: [],
            },
          },
        ],
      },
    });
    let finishRefresh!: (value: unknown) => void;
    transport.searchJiraIssues
      .mockResolvedValueOnce({
        issues: [cachedIssue],
        cache: { source: "cache", fetchedAt: Date.now() - 60_000, stale: true },
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRefresh = resolve;
          }),
      );
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:search-selection" } });
    await flushPromises();
    await wrapper.get(".jira-issue").trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-detail h2").text()).toBe("Fix login");
    finishRefresh({
      issues: [
        {
          ...cachedIssue,
          summary: "Fresh result",
        },
      ],
      cache: { source: "network", fetchedAt: Date.now(), stale: false },
    });
    await flushPromises();
    expect(wrapper.find(".jira-detail h2").text()).toBe("Fix login");
    wrapper.unmount();
  });

  test("does not fall back to UI-built personal JQL when runtime rejects identity policy", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    transport.searchJiraIssues.mockClear();
    transport.buildJiraOwnIssuesQuery.mockRejectedValueOnce(new Error("Personal Jira identity is not verified."));
    await chooseView(wrapper, "My issues, including done");
    expect(wrapper.find('[role="alert"]').text()).toContain("not verified");
    expect(transport.searchJiraIssues).not.toHaveBeenCalled();
  });

  test("Cloud personal preset uses the runtime-owned accountId, not an interpolated renderer identity", async () => {
    transport.listJiraConnections.mockResolvedValueOnce([
      {
        id: "cloud-1",
        label: "Cloud",
        deployment: "cloud",
        webUrl: "https://example.atlassian.net",
        accountPurpose: "technical",
        verifiedIdentity: { displayName: "Build Bot" },
        ownIdentity: { kind: "cloud", accountId: "acc-123", displayName: "Alice" },
      },
    ]);
    transport.buildJiraOwnIssuesQuery.mockResolvedValueOnce({
      jql: 'assignee = "acc-123" ORDER BY updated DESC',
      identityLabel: "Alice",
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await chooseView(wrapper, "My issues, including done");
    expect(transport.buildJiraOwnIssuesQuery).toHaveBeenCalledWith({ connectionId: "cloud-1" });
    expect(transport.searchJiraIssues).toHaveBeenCalledWith({
      connectionId: "cloud-1",
      jql: 'assignee = "acc-123" ORDER BY updated DESC',
      limit: 50,
      cacheOnly: true,
    });
    expect(wrapper.text()).toContain("Showing issues for Alice");
  });

  test("shows bounded search pagination and appends the next page", async () => {
    answerFirstOpenSearch();
    transport.searchJiraIssues.mockResolvedValueOnce({
      issues: [
        { ref: { provider: "jira", connectionId: "jira-1", issueId: "1", issueKey: "ENG-1" }, summary: "First" },
      ],
      hasMore: true,
      nextCursor: "cursor-1",
      truncated: true,
    });
    transport.searchJiraIssues.mockResolvedValueOnce({
      issues: [
        { ref: { provider: "jira", connectionId: "jira-1", issueId: "2", issueKey: "ENG-2" }, summary: "Second" },
      ],
      hasMore: false,
      truncated: false,
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    expect(wrapper.text()).toContain("Jira limited this result set");
    await wrapper
      .findAll(".jira-results button")
      .find((button) => button.text().includes("Load more"))!
      .trigger("click");
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenLastCalledWith({
      connectionId: "jira-1",
      jql: 'assignee = "alice" ORDER BY updated DESC',
      limit: 50,
      cursor: "cursor-1",
    });
    expect(wrapper.text()).toContain("ENG-2");
    expect(wrapper.text()).not.toContain("Jira limited this result set");
  });

  test("saved-query polling is explicitly opted in from Settings and can be disabled", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Settings")!
      .trigger("click");
    const notificationToggle = wrapper.find('.jira-saved-queries input[type="checkbox"]');
    expect((notificationToggle.element as HTMLInputElement).checked).toBe(false);
    expect(wrapper.text()).toContain("do not capture the full Jira notification stream");
    transport.listJiraQueries.mockResolvedValueOnce([
      {
        id: "query-1",
        connectionId: "jira-1",
        name: "My issues",
        jql: "assignee = currentUser()",
        notificationsEnabled: true,
      },
    ]);
    await notificationToggle.setValue(true);
    await flushPromises();
    expect(transport.saveJiraQuery).toHaveBeenCalledWith({
      id: "query-1",
      connectionId: "jira-1",
      name: "My issues",
      jql: "assignee = currentUser()",
      notificationsEnabled: true,
    });
    expectEveryCallToMatch(jiraQuerySaveSchema, transport.saveJiraQuery);
    expect((wrapper.find('.jira-saved-queries input[type="checkbox"]').element as HTMLInputElement).checked).toBe(true);
    await wrapper.find('.jira-saved-queries input[type="checkbox"]').setValue(false);
    await flushPromises();
    expect(transport.saveJiraQuery).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "query-1", notificationsEnabled: false }),
    );
    expectEveryCallToMatch(jiraQuerySaveSchema, transport.saveJiraQuery);
  });

  test("Settings renames and deletes a saved query after confirmation and keeps nothing else", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Settings")!
      .trigger("click");
    expect(wrapper.find(".jira-saved-queries select, .jira-saved-queries .custom-select").exists()).toBe(false);
    const nameInput = wrapper.get('.jira-saved-queries input[aria-label^="Name of saved query"]');
    await nameInput.setValue("Open work");
    await nameInput.trigger("change");
    await flushPromises();
    expect(transport.saveJiraQuery).toHaveBeenCalledWith(expect.objectContaining({ id: "query-1", name: "Open work" }));
    expectEveryCallToMatch(jiraQuerySaveSchema, transport.saveJiraQuery);
    await wrapper
      .findAll(".jira-saved-queries button")
      .find((button) => button.text() === "Delete")!
      .trigger("click");
    await flushPromises();
    expect(transport.confirmInApp).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Delete saved query?", danger: true }),
    );
    expect(transport.deleteJiraQuery).toHaveBeenCalledWith("query-1");
  });

  test("a saved query picked in Views runs at once and switches to the Issues view", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Board")!
      .trigger("click");
    expect(wrapper.get(".jira-view-tab--active").text()).toBe("Board");
    await chooseView(wrapper, "My issues");
    expect(wrapper.get(".jira-view-tab--active").text()).toBe("Issues");
    transport.searchJiraIssues.mockClear();
    await wrapper
      .findAll(".jira-views-menu__panel [role=menuitem]")
      .find((item) => item.attributes("title") === "assignee = currentUser()")!
      .trigger("click");
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: "jira-1", jql: "assignee = currentUser()" }),
    );
    expect(wrapper.get(".jira-view-tab--active").text()).toBe("Issues");
    expect(wrapper.find(".jira-issue").exists()).toBe(true);
  });

  test("a Jira favorite picked in Views runs its own JQL unchanged", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    transport.getJiraSavedFilter.mockResolvedValueOnce({
      id: "20",
      name: "Assigned to me",
      jql: "assignee = currentUser() ORDER BY updated DESC",
    });
    await chooseView(wrapper, "Assigned to me");
    expect(transport.getJiraSavedFilter).toHaveBeenCalledWith({ connectionId: "jira-1", filterId: "20" });
    expect(transport.searchJiraIssues).toHaveBeenCalledWith(
      expect.objectContaining({ jql: "assignee = currentUser() ORDER BY updated DESC" }),
    );
  });

  test("surfaces search and issue-detail failures", async () => {
    answerFirstOpenSearch();
    transport.searchJiraIssues.mockRejectedValueOnce(new Error("JQL rejected"));
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    expect(wrapper.find(".jira-error__message").text()).toBe("Jira search failed: JQL rejected");

    transport.searchJiraIssues.mockResolvedValueOnce([
      { ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" }, summary: "Fix login" },
    ]);
    transport.getJiraIssue.mockRejectedValueOnce(new Error("Issue unavailable"));
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    await wrapper.find(".jira-issue").trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-error__message").text()).toBe("Could not load issue details: Issue unavailable");
  });

  test("renders machine-readable Jira rate-limit status and Retry-After", async () => {
    answerFirstOpenSearch();
    transport.searchJiraIssues.mockRejectedValueOnce(
      desktopJiraFailure("Jira throttled this request.", "rate-limited", 2500),
    );
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toContain("Jira throttled this request.");
    expect(wrapper.find('[role="alert"]').text()).toContain("Jira rate limit reached");
    expect(wrapper.find('[role="alert"]').text()).not.toContain("Retry after");
    expect(wrapper.get(".jira-error__countdown").text()).toContain("3 s");
    expect(wrapper.find('[role="alert"] .jira-error__countdown').exists()).toBe(false);
  });

  test("renders persisted connection health and unwraps clone-safe verification errors", async () => {
    const connection = {
      id: "jira-1",
      label: "Engineering",
      deployment: "data-center",
      webUrl: "https://jira.example.com",
      apiBaseUrl: "https://jira.example.com/jira",
      accountPurpose: "technical",
      verifiedIdentity: { displayName: "Build Bot" },
    };
    transport.listJiraConnections.mockReset();
    transport.listJiraConnections.mockResolvedValueOnce([
      { ...connection, health: { state: "auth-expired", checkedAt: "2026-10-23T12:00:00Z" } },
    ]);
    transport.listJiraConnections.mockResolvedValueOnce([
      { ...connection, health: { state: "permission-denied", checkedAt: "2026-10-23T12:01:00Z" } },
    ]);
    transport.verifyJiraConnection.mockResolvedValueOnce({
      ok: false,
      health: { state: "permission-denied", checkedAt: "2026-10-23T12:01:00Z" },
      error: { code: "permission-denied", message: "Jira permission denied", retryAfterMs: 0 },
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await openSettingsView(wrapper);
    expect(wrapper.find('[aria-label="Jira connection health"]').text()).toContain("Authentication expired");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Test connection")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-connection-verify-result").text()).toContain("Jira permission denied");
    expect(wrapper.find('[aria-label="Jira connection health"]').text()).toContain("Jira permission denied");
  });

  test.each([
    ["permission-denied", "Jira permission denied", undefined, "connected"],
    ["unsupported", "Jira capability unsupported", undefined, "connected"],
    ["rate-limited", "Jira rate limit reached", 2500, "connected"],
    ["network", "Jira network error", undefined, "unavailable"],
  ] as const)("shows persisted %s health and availability", async (state, label, retryAfterMs, availability) => {
    transport.listJiraConnections.mockResolvedValueOnce([
      {
        id: "jira-1",
        label: "Engineering",
        deployment: "data-center",
        webUrl: "https://jira.example.com",
        apiBaseUrl: "https://jira.example.com/jira",
        health: { state, checkedAt: "2026-10-23T12:00:00Z", ...(retryAfterMs ? { retryAfterMs } : {}) },
        status: availability,
      },
    ]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await openSettingsView(wrapper);
    expect(wrapper.find('[aria-label="Jira connection health"]').text()).toContain(label);
    if (retryAfterMs)
      expect(wrapper.find('[aria-label="Jira connection health"]').text()).toContain("Retry after 3 seconds");
    if (availability === "unavailable") expect(wrapper.text()).toContain("Unavailable / offline");
  });
});
