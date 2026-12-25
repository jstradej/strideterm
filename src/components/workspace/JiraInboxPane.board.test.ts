import { describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h, reactive } from "vue";
import type { JiraWorkspaceViewsState } from "../../../electron/shared/types/jira-workspace-views.js";
import CustomSelect from "../common/CustomSelect.vue";
import { writeJiraViewPreferences, writeLastJiraSearch } from "./jira/jira-view-preferences.js";
import JiraInboxPane from "./JiraInboxPane.vue";
import { mockStoreState, transport } from "../../../test/helpers/JiraInboxPane-mocks.js";
import {
  registerJiraInboxPaneHooks,
  chooseCustomSelect,
  customSelectProps,
} from "../../../test/helpers/JiraInboxPane-harness.js";

vi.mock("../../stores/app.js", async () =>
  (await import("../../../test/helpers/JiraInboxPane-mocks.js")).mockAppStore(),
);

describe("JiraInboxPane", () => {
  registerJiraInboxPaneHooks();

  test("choosing a board only shows it; Save as tab is the one action that creates a saved tab", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
    });
    const issuesView = { viewId: "issues", kind: "issues" as const, title: "Issues" };
    transport.getJiraWorkspaceViews.mockImplementation(async ({ workspaceId }: { workspaceId: string }) => ({
      workspaceId,
      profileId: "default",
      views: [issuesView],
      activeViewId: "issues",
      syncByViewId: {},
    }));
    const savedView = {
      viewId: "saved-board-42",
      kind: "board" as const,
      connectionId: "jira-1",
      boardId: 42,
      boardName: "Engineering board",
      title: "Engineering board",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: 14 as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const savedState = {
      workspaceId: "jira:ws",
      profileId: "default",
      views: [issuesView, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: {},
    };
    transport.saveJiraWorkspaceView.mockResolvedValue(savedState);
    transport.setJiraWorkspaceActiveView.mockResolvedValue(savedState);
    const wrapper = mount(JiraInboxPane, {
      props: { workspaceId: "jira:ws", jiraViewId: "issues" },
      attachTo: document.body,
    });
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
    await flushPromises();
    expect(transport.saveJiraWorkspaceView).not.toHaveBeenCalled();
    expect(transport.activateView).not.toHaveBeenCalled();
    expect(wrapper.get(".jira-view-tab--active").text()).toBe("Board");
    expect(wrapper.get(".jira-save-board-tab").text()).toBe("Save as tab");
    await wrapper.get(".jira-save-board-tab").trigger("click");
    await flushPromises();
    expect(transport.saveJiraWorkspaceView).toHaveBeenCalledWith({
      workspaceId: "jira:ws",
      view: expect.objectContaining({
        kind: "board",
        connectionId: "jira-1",
        boardId: 42,
        boardName: "Engineering board",
      }),
    });
    expect(transport.activateView).toHaveBeenCalledWith("jira:jira:ws:view:saved-board-42");
  });

  test("opens the board chooser after the Issues connection and board load finishes", async () => {
    let resolveConnections!: (connections: unknown[]) => void;
    transport.listJiraConnections.mockReturnValue(
      new Promise((resolve) => {
        resolveConnections = resolve;
      }),
    );
    mockStoreState.jiraBoardChooserRequest = { workspaceId: "jira:ws", sequence: 4 };
    const wrapper = mount(JiraInboxPane, {
      props: { workspaceId: "jira:ws", jiraViewId: "issues" },
      attachTo: document.body,
    });
    await flushPromises();
    expect(wrapper.find(".jira-board-controls").exists()).toBe(false);
    resolveConnections([
      {
        id: "jira-1",
        label: "Engineering",
        deployment: "data-center",
        webUrl: "https://jira.example.com",
        apiBaseUrl: "https://jira.example.com/jira",
        accountPurpose: "technical",
        verifiedIdentity: { displayName: "Build Bot" },
        ownIdentity: { kind: "data-center", name: "alice", displayName: "Alice" },
      },
    ]);
    await flushPromises();
    expect(wrapper.get(".jira-view-tab--active").text()).toBe("Board");
    expect(wrapper.get(".jira-board-controls .custom-select__button").attributes("aria-expanded")).toBe("true");
    expect(document.activeElement).toBeInstanceOf(HTMLInputElement);
    expect((document.activeElement as HTMLElement).classList.contains("custom-select__search")).toBe(true);
    expect(mockStoreState.jiraBoardChooserRequest).toBeNull();
    wrapper.unmount();
  });

  test("loads native saved board tabs from SQLite config and cached Jira issues", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
    });
    const savedView = {
      viewId: "saved-board-42",
      kind: "board" as const,
      connectionId: "jira-1",
      boardId: 42,
      boardName: "Engineering board",
      title: "Engineering board",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: 14 as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    transport.getJiraWorkspaceViews.mockResolvedValue({
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: { [savedView.viewId]: { state: "syncing", startedAt: Date.now() } },
    });
    transport.setJiraWorkspaceActiveView.mockResolvedValue({
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: { [savedView.viewId]: { state: "syncing", startedAt: Date.now() } },
    });
    transport.getJiraBoardView.mockResolvedValueOnce({
      issues: [
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
          summary: "Cached issue",
          status: "Open",
          statusId: "1",
        },
      ],
      columns: [{ name: "To Do", statuses: [{ id: "1", name: "Open" }] }],
      cache: { source: "cache", fetchedAt: Date.now() - 30_000, stale: true },
    });
    transport.refreshJiraWorkspaceViews.mockResolvedValue({
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: { [savedView.viewId]: { state: "syncing", startedAt: Date.now() } },
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId } });
    await flushPromises();
    expect(wrapper.find(".jira-view-tab").exists()).toBe(false);
    expect(wrapper.text()).toContain("Cached issue");
    expect(transport.getJiraBoardView).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: "jira-1", boardId: 42, mode: "issues", cacheOnly: true }),
    );
    expect(transport.getJiraBoardView).not.toHaveBeenCalledWith(expect.objectContaining({ forceRefresh: true }));
    wrapper.unmount();
  });

  test("a saved board tab leaves the header's search to the Issues tab", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
    });
    const savedView = {
      viewId: "saved-board-42",
      kind: "board" as const,
      connectionId: "jira-1",
      boardId: 42,
      boardName: "Engineering board",
      title: "Engineering board",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: 14 as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const state = {
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: {},
    };
    transport.getJiraWorkspaceViews.mockResolvedValue(state);
    transport.setJiraWorkspaceActiveView.mockResolvedValue(state);
    transport.getJiraBoardView.mockResolvedValue({
      issues: [],
      columns: [{ name: "To Do", statuses: [{ id: "1", name: "Open" }] }],
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });
    const JiraPaneHost = defineComponent({
      props: {
        workspaceId: { type: String, required: true },
        jiraViewId: { type: String, required: true },
      },
      setup(props) {
        return () => h(JiraInboxPane, { workspaceId: props.workspaceId, jiraViewId: props.jiraViewId });
      },
    });
    // The Issues tab last showed its board, after a search of its own.
    writeJiraViewPreferences("default", "jira:ws", { activeView: "board" }, localStorage);
    writeLastJiraSearch(
      "default",
      "jira:ws",
      { connectionId: "jira-1", jql: "project = ENG", kind: "jql", label: null, filterId: null },
      localStorage,
    );
    const watcherIssue = {
      ref: { provider: "jira" as const, connectionId: "jira-1", issueId: "77", issueKey: "ENG-77" },
      summary: "Watcher alerts are late",
    };
    transport.searchJiraIssues.mockImplementation(async ({ jql }: { jql: string }) => ({
      issues: jql === 'text ~ "watcher" ORDER BY updated DESC' ? [watcherIssue] : [],
      cache: { source: "network", fetchedAt: Date.now(), stale: false },
    }));
    // The header asks while a saved board tab is the one on screen.
    mockStoreState.jiraSearchRequest = { workspaceId: "jira:ws", text: "watcher", sequence: 1 };
    const wrapper = mount(JiraPaneHost, { props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId } });
    await flushPromises();
    const searchedWatcher = () =>
      transport.searchJiraIssues.mock.calls.some(
        ([request]) => (request as { jql?: string } | undefined)?.jql === 'text ~ "watcher" ORDER BY updated DESC',
      );
    expect(searchedWatcher()).toBe(false);
    expect(mockStoreState.jiraSearchRequest).not.toBeNull();

    await wrapper.setProps({ jiraViewId: "issues" });
    await flushPromises();
    expect(searchedWatcher()).toBe(true);
    expect((wrapper.find(".jira-quick-search input").element as HTMLInputElement).value).toBe("watcher");
    expect(wrapper.text()).toContain("Watcher alerts are late");
    expect(mockStoreState.jiraSearchRequest).toBeNull();
    wrapper.unmount();
  });

  test("the Issues view shows its results while the Board tab has a sprint picked", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
    });
    writeJiraViewPreferences(
      "default",
      "jira:ws",
      {
        connectionId: "jira-1",
        boardId: "42",
        boardName: "Engineering board",
        boardType: "scrum",
        boardMode: "sprints",
        selectedSprintId: "7",
        activeView: "issues",
      },
      localStorage,
    );
    transport.listJiraBoards.mockResolvedValue([{ id: 42, name: "Engineering board", type: "scrum" }]);
    transport.searchJiraIssues.mockImplementation(async ({ jql }: { jql: string }) => ({
      issues:
        jql === 'text ~ "watcher" ORDER BY updated DESC'
          ? [
              {
                ref: { provider: "jira" as const, connectionId: "jira-1", issueId: "77", issueKey: "ENG-77" },
                summary: "Watcher alerts are late",
              },
            ]
          : [],
      cache: { source: "network", fetchedAt: Date.now(), stale: false },
    }));
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: "issues" } });
    await flushPromises();

    await wrapper.find(".jira-quick-search input").setValue("watcher");
    await wrapper.find(".jira-quick-search").trigger("submit");
    await flushPromises();

    expect(wrapper.find(".jira-results").exists()).toBe(true);
    expect(wrapper.text()).toContain("Watcher alerts are late");
    wrapper.unmount();
  });

  test("with several connections the header's search runs across all of them in the Issues tab", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
    });
    transport.listJiraConnections.mockResolvedValue([
      { id: "jira-1", label: "Engineering", deployment: "cloud", webUrl: "https://one.example" },
      { id: "jira-2", label: "Operations", deployment: "cloud", webUrl: "https://two.example" },
    ]);
    writeJiraViewPreferences("default", "jira:ws", { activeView: "board", connectionId: "jira-1" }, localStorage);
    transport.searchJiraIssues.mockImplementation(
      async ({ connectionId, jql }: { connectionId: string; jql: string }) => ({
        issues:
          jql === 'text ~ "watcher" ORDER BY updated DESC'
            ? [
                {
                  ref: { provider: "jira" as const, connectionId, issueId: `${connectionId}-7`, issueKey: "OPS-7" },
                  summary: `Watcher on ${connectionId}`,
                },
              ]
            : [],
        cache: { source: "network", fetchedAt: Date.now(), stale: false },
      }),
    );
    mockStoreState.jiraSearchRequest = { workspaceId: "jira:ws", text: "watcher", sequence: 1 };
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: "issues" } });
    await flushPromises();

    expect(wrapper.text()).toContain("Watcher on jira-1");
    expect(wrapper.text()).toContain("Watcher on jira-2");
    expect(mockStoreState.jiraSearchRequest).toBeNull();
    wrapper.unmount();
  });

  test("restores a saved assignee chip without loading an unfiltered board from Jira", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
    });
    const savedView = {
      viewId: "saved-board-42",
      kind: "board" as const,
      connectionId: "jira-1",
      boardId: 42,
      boardName: "Engineering board",
      title: "Engineering board",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: { kind: "user" as const, id: "alice", label: "Alice" },
      doneWithinDays: 14 as const,
      projectKeys: ["OPS"],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const state = {
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: {},
    };
    transport.getJiraWorkspaceViews.mockResolvedValue(state);
    transport.setJiraWorkspaceActiveView.mockResolvedValue(state);
    transport.getJiraBoardView.mockResolvedValueOnce(null).mockResolvedValueOnce({
      issues: [
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "OPS-1" },
          summary: "Alice's issue",
          status: "Open",
          statusId: "1",
        },
      ],
      columns: [{ name: "To Do", statuses: [{ id: "1", name: "Open" }] }],
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });

    const JiraPaneHost = defineComponent({
      props: {
        workspaceId: { type: String, required: true },
        jiraViewId: { type: String, required: true },
      },
      setup(props) {
        return () => h(JiraInboxPane, { workspaceId: props.workspaceId, jiraViewId: props.jiraViewId });
      },
    });
    const wrapper = mount(JiraPaneHost, {
      props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId },
    });
    await flushPromises();

    const aliceChip = wrapper
      .findAll(".jira-assignee-chip")
      .find((button) => button.attributes("aria-label") === "Alice");
    expect(aliceChip?.attributes("aria-pressed")).toBe("true");
    expect(wrapper.text()).toContain("Alice's issue");
    expect(transport.getJiraBoardView).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ connectionId: "jira-1", boardId: 42, cacheOnly: true }),
    );
    // The board's own Jira filter decides its projects; the saved project scope does not narrow it.
    for (const [payload] of transport.getJiraBoardView.mock.calls) expect(payload).not.toHaveProperty("projectKeys");
    expect(transport.getJiraBoardView).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        connectionId: "jira-1",
        boardId: 42,
        assignee: { kind: "user", id: "alice" },
        cacheOnly: true,
      }),
    );
    expect(transport.getJiraBoardView).not.toHaveBeenCalledWith(expect.objectContaining({ forceRefresh: true }));
    wrapper.unmount();
  });

  test("saves an assignee chip picked on a board tab as a plain, cloneable object", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
    });
    const savedView = {
      viewId: "saved-board-42",
      kind: "board" as const,
      connectionId: "jira-1",
      boardId: 42,
      boardName: "Engineering board",
      title: "Engineering board",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const state = {
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: {},
    };
    transport.getJiraWorkspaceViews.mockResolvedValue(state);
    transport.setJiraWorkspaceActiveView.mockResolvedValue(state);
    transport.saveJiraWorkspaceView.mockResolvedValue(state);
    transport.getJiraBoardView.mockResolvedValue({
      boardId: 42,
      mode: "issues",
      columns: [{ name: "To Do", statuses: [{ id: "1", name: "Open" }] }],
      issues: [
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
          summary: "Bob's task",
          status: "Open",
          statusId: "1",
          assignee: "Bob Builder",
          assigneeRef: { kind: "data-center", key: "jira-user-7", name: "bob", displayName: "Bob Builder" },
        },
      ],
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId } });
    await flushPromises();

    await wrapper
      .findAll(".jira-assignee-chip")
      .find((button) => button.attributes("aria-label") === "Bob Builder")!
      .trigger("click");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await flushPromises();

    const saved = transport.saveJiraWorkspaceView.mock.lastCall?.[0];
    expect(saved?.view.assignee).toEqual({ kind: "user", id: "bob", label: "Bob Builder" });
    // Electron IPC structured-clones the payload; a Vue reactive proxy fails with "An object could not be cloned".
    expect(() => structuredClone(saved)).not.toThrow();
    wrapper.unmount();
  });

  test("offers only the board statuses that loaded issues are in, plus a chosen one that has none", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
    });
    const savedView = {
      viewId: "saved-board-42",
      kind: "board" as const,
      connectionId: "jira-1",
      boardId: 42,
      boardName: "Engineering board",
      title: "Engineering board",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: { kind: "user" as const, id: "bob", label: "Bob Builder" },
      doneWithinDays: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const state = {
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: {},
    };
    transport.getJiraWorkspaceViews.mockResolvedValue(state);
    transport.setJiraWorkspaceActiveView.mockResolvedValue(state);
    transport.getJiraBoardView.mockResolvedValue({
      boardId: 42,
      mode: "issues",
      columns: [
        { name: "To Do", statuses: [{ id: "1", name: "Open" }] },
        { name: "In Progress", statuses: [{ id: "2", name: "Doing" }] },
        { name: "Done", statuses: [{ id: "3", name: "Closed" }] },
      ],
      issues: [
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "1002", issueKey: "ENG-2" },
          summary: "Bob's task",
          status: "Doing",
          statusId: "2",
          assignee: "Bob Builder",
        },
      ],
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId } });
    await flushPromises();

    const chipTexts = () =>
      wrapper.findAll(".jira-native-view-toolbar__status").map((chip) => chip.text().replace(/\s+/g, " "));
    expect(chipTexts()).toEqual(["All 1", "Doing 1"]);

    await wrapper
      .findAll(".jira-native-view-toolbar__status")
      .find((chip) => chip.text().startsWith("Doing"))!
      .trigger("click");
    transport.getJiraBoardView.mockResolvedValue({
      boardId: 42,
      mode: "issues",
      columns: [
        { name: "To Do", statuses: [{ id: "1", name: "Open" }] },
        { name: "In Progress", statuses: [{ id: "2", name: "Doing" }] },
        { name: "Done", statuses: [{ id: "3", name: "Closed" }] },
      ],
      issues: [],
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });
    await wrapper
      .findAll(".jira-assignee-chip")
      .find((chip) => chip.text() === "All")!
      .trigger("click");
    await flushPromises();
    expect(chipTexts()).toEqual(["All 0", "Doing 0"]);
    wrapper.unmount();
  });

  test("shows a Data Center person once when a board tab reopens with them chosen", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
    });
    const savedView = {
      viewId: "saved-board-42",
      kind: "board" as const,
      connectionId: "jira-1",
      boardId: 42,
      boardName: "Engineering board",
      title: "Engineering board",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: { kind: "user" as const, id: "bob", label: "Bob Builder" },
      doneWithinDays: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const state = {
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: {},
    };
    transport.getJiraWorkspaceViews.mockResolvedValue(state);
    transport.setJiraWorkspaceActiveView.mockResolvedValue(state);
    const bob = {
      ref: { provider: "jira", connectionId: "jira-1", issueId: "1", issueKey: "ENG-1" },
      summary: "Bob's task",
      status: "Open",
      statusId: "1",
      assignee: "Bob Builder",
      assigneeRef: { kind: "data-center", key: "JIRAUSER7", name: "bob", displayName: "Bob Builder" },
    };
    transport.getJiraBoardView.mockResolvedValue({
      boardId: 42,
      mode: "issues",
      columns: [{ name: "To Do", statuses: [{ id: "1", name: "Open" }] }],
      issues: [bob],
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId } });
    await flushPromises();

    expect(
      wrapper
        .findAll(".jira-board-people .jira-assignee-chip")
        .filter((chip) => chip.attributes("aria-label") === "Bob Builder"),
    ).toHaveLength(1);
    wrapper.unmount();
  });

  test("shows a person once, narrows the loaded issues to them at once and keeps the status chips", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
    });
    const savedView = {
      viewId: "saved-board-42",
      kind: "board" as const,
      connectionId: "jira-1",
      boardId: 42,
      boardName: "Engineering board",
      title: "Engineering board",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const state = {
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: {},
    };
    transport.getJiraWorkspaceViews.mockResolvedValue(state);
    transport.setJiraWorkspaceActiveView.mockResolvedValue(state);
    transport.saveJiraWorkspaceView.mockResolvedValue(state);
    const issue = (
      id: string,
      summary: string,
      name: string,
      displayName: string,
      status = "Open",
      statusId = "1",
    ) => ({
      ref: { provider: "jira", connectionId: "jira-1", issueId: id, issueKey: `ENG-${id}` },
      summary,
      status,
      statusId,
      assignee: displayName,
      assigneeRef: { kind: "data-center", key: `JIRAUSER${id}`, name, displayName },
    });
    // No snapshot of the filtered board is cached yet: a saved tab waits for its background sync to fetch one.
    transport.getJiraBoardView.mockImplementation(async (input: { assignee?: unknown }) =>
      input.assignee
        ? null
        : {
            boardId: 42,
            mode: "issues",
            columns: [
              { name: "To Do", statuses: [{ id: "1", name: "Open" }] },
              { name: "In Progress", statuses: [{ id: "2", name: "Doing" }] },
            ],
            issues: [
              issue("1", "Bob's task", "bob", "Bob Builder"),
              issue("2", "Alice's task", "alice", "Alice", "Doing", "2"),
            ],
            cache: { source: "cache", fetchedAt: Date.now(), stale: false },
          },
    );
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId } });
    await flushPromises();
    const people = () =>
      wrapper.findAll(".jira-board-people .jira-assignee-chip").map((chip) => chip.attributes("aria-label"));
    expect(people().filter((label) => label === "Bob Builder")).toHaveLength(1);
    const statusChips = () =>
      wrapper.findAll(".jira-native-view-toolbar__status").map((chip) => chip.text().replace(/\s+/g, " "));
    expect(statusChips()).toEqual(["All 2", "Open 1", "Doing 1"]);

    await wrapper
      .findAll(".jira-assignee-chip")
      .find((chip) => chip.attributes("aria-label") === "Bob Builder")!
      .trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("Bob's task");
    expect(wrapper.text()).not.toContain("Alice's task");
    const chosen = wrapper.find('.jira-board-people .jira-assignee-chip[aria-pressed="true"]');
    expect(chosen.attributes("aria-label")).toBe("Bob Builder");
    expect(chosen.text()).toContain("Builder");
    expect(people().filter((label) => label === "Bob Builder")).toHaveLength(1);
    // Alice's status stays as a chip, so the row does not change width and move the people chips after it.
    expect(statusChips()).toEqual(["All 1", "Open 1", "Doing 0"]);
    wrapper.unmount();
  });

  test("does not continue a saved board load after its cached roster rejects on a tab switch", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.payload = reactive({
      appState: {
        activeProfileId: "default",
        workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
      },
    });
    const savedView = {
      viewId: "saved-board-42",
      kind: "board" as const,
      connectionId: "jira-1",
      boardId: 42,
      boardName: "Engineering board",
      title: "Engineering board",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: { kind: "user" as const, id: "alice", label: "Alice" },
      doneWithinDays: 14 as const,
      projectKeys: ["OPS"],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const state = {
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: {},
    };
    transport.getJiraWorkspaceViews.mockResolvedValue(state);
    transport.setJiraWorkspaceActiveView.mockResolvedValue(state);
    let rejectRoster!: (reason: Error) => void;
    transport.getJiraBoardView.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectRoster = reject;
      }),
    );

    const JiraPaneHost = defineComponent({
      props: {
        workspaceId: { type: String, required: true },
        jiraViewId: { type: String, required: true },
      },
      setup(props) {
        return () => h(JiraInboxPane, { workspaceId: props.workspaceId, jiraViewId: props.jiraViewId });
      },
    });
    const wrapper = mount(JiraPaneHost, {
      props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId },
    });
    await vi.waitFor(() => expect(transport.getJiraBoardView).toHaveBeenCalledTimes(1));
    await wrapper.setProps({ jiraViewId: "issues" });
    await flushPromises();
    rejectRoster(new Error("Cached roster unavailable"));
    await flushPromises();

    expect(transport.getJiraBoardView).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  test("keeps native saved board date filters isolated from Issues preferences and exposes native board options", async () => {
    mockStoreState.transportApi = transport;
    transport.listJiraBoards.mockResolvedValue([{ id: 42, name: "Engineering board", type: "scrum" }]);
    writeJiraViewPreferences("default", "jira:ws", { doneWithinDays: 90 });
    const savedView = {
      viewId: "saved-board-42",
      kind: "board" as const,
      connectionId: "jira-1",
      boardId: 42,
      boardName: "Engineering board",
      title: "Engineering board",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: 7 as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    transport.getJiraWorkspaceViews.mockResolvedValue({
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: {},
    });
    transport.saveJiraWorkspaceView.mockResolvedValue({
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: {},
    });
    transport.getJiraBoardView.mockResolvedValue({
      boardId: 42,
      mode: "issues",
      columns: [{ name: "Open", statuses: [{ id: "1", name: "Open" }] }],
      issues: [],
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });

    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId } });
    await flushPromises();

    expect(transport.getJiraBoardView).toHaveBeenCalledWith(
      expect.objectContaining({ boardId: 42, doneWithinDays: 7, cacheOnly: true }),
    );
    expect(wrapper.find(".jira-board-options").exists()).toBe(true);
    expect(wrapper.find(".jira-head h2").text()).toBe("Engineering board");
    await chooseCustomSelect(wrapper, ".jira-board-options", "backlog");
    expect(transport.getJiraBoardView).toHaveBeenLastCalledWith(
      expect.objectContaining({ boardId: 42, mode: "backlog" }),
    );
    wrapper.unmount();
    await flushPromises();
    expect(transport.saveJiraWorkspaceView).toHaveBeenCalledWith({
      workspaceId: "jira:ws",
      view: expect.objectContaining({ viewId: savedView.viewId, boardId: 42, mode: "backlog" }),
    });
    expect(transport.activateView).not.toHaveBeenCalled();
  });

  test("restores a saved all-time board without injecting the default completion window", async () => {
    mockStoreState.transportApi = transport;
    const savedView = {
      viewId: "saved-board-all-time",
      kind: "board" as const,
      connectionId: "jira-1",
      boardId: 42,
      boardName: "Engineering board",
      title: "Engineering board",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    transport.getJiraWorkspaceViews.mockResolvedValue({
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: {},
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId } });
    await flushPromises();
    expect(transport.getJiraBoardView).toHaveBeenCalledWith(
      expect.not.objectContaining({ doneWithinDays: expect.anything() }),
    );
    wrapper.unmount();
  });

  test("restores a saved backlog mode before board metadata arrives", async () => {
    mockStoreState.transportApi = transport;
    transport.listJiraBoards.mockResolvedValue([{ id: 42, name: "Engineering board", type: "scrum" }]);
    const savedView = {
      viewId: "saved-board-backlog",
      kind: "board" as const,
      connectionId: "jira-1",
      boardId: 42,
      boardName: "Engineering board",
      title: "Engineering board",
      mode: "backlog" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    transport.getJiraWorkspaceViews.mockResolvedValue({
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: {},
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId } });
    await flushPromises();
    expect(transport.getJiraBoardView).toHaveBeenCalledWith(
      expect.objectContaining({ boardId: 42, mode: "backlog", cacheOnly: true }),
    );
    wrapper.unmount();
  });

  test("native mobile presentation filters locally, keeps detail open and persists per-view choices without Jira refresh", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.isMobileSession = true;
    transport.listJiraBoards.mockResolvedValue([{ id: 42, name: "Engineering board", type: "kanban" }]);
    const savedView = {
      viewId: "saved-mobile-board",
      kind: "board" as const,
      connectionId: "jira-1",
      boardId: 42,
      boardName: "Engineering board",
      title: "Custom Ops view",
      mode: "issues" as const,
      sprintId: null,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: 14 as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const state = {
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: {},
    };
    transport.getJiraWorkspaceViews.mockResolvedValue(state);
    transport.saveJiraWorkspaceView.mockResolvedValue({
      ...state,
      views: [state.views[0]!, { ...savedView, presentation: "board", statusFilter: "id:3" }],
    });
    transport.getJiraBoardView.mockResolvedValue({
      boardId: 42,
      mode: "issues",
      columns: [
        { name: "To Do", statuses: [{ id: "1", name: "Open" }] },
        { name: "In Progress", statuses: [{ id: "2", name: "Doing" }] },
        { name: "Done", statuses: [{ id: "3", name: "Done" }] },
      ],
      issues: [
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
          summary: "Open task",
          status: "Open",
          statusId: "1",
        },
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "1002", issueKey: "ENG-2" },
          summary: "Active task",
          status: "Doing",
          statusId: "2",
        },
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "1003", issueKey: "ENG-3" },
          summary: "Finished task",
          status: "Done",
          statusId: "3",
        },
      ],
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });
    const wrapper = mount(JiraInboxPane, {
      props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId },
      attachTo: document.body,
    });
    await flushPromises();

    expect(wrapper.get(".jira-inbox").classes()).toContain("jira-inbox--native-list");
    const mobileStatusPicker = wrapper.find(".jira-native-view-toolbar__status-picker").findComponent(CustomSelect);
    expect(customSelectProps(mobileStatusPicker).options.map((option) => option.label)).toEqual([
      "All · 3",
      "Open · 1",
      "Doing · 1",
      "Done · 1",
    ]);
    const initialBoardReadCount = transport.getJiraBoardView.mock.calls.length;
    await chooseCustomSelect(wrapper, ".jira-native-view-toolbar__status-picker", "id:1");
    expect(wrapper.findAll(".jira-native-issue-list__item").map((button) => button.text())).toHaveLength(1);
    expect(wrapper.text()).toContain("Open task");
    expect(wrapper.text()).not.toContain("Active task");
    const activeStatusPicker = wrapper.find(".jira-native-view-toolbar__status-select");
    (activeStatusPicker.element as HTMLButtonElement).focus();
    expect(document.activeElement).toBe(activeStatusPicker.element);
    await chooseCustomSelect(wrapper, ".jira-native-view-toolbar__status-picker", "__all__");
    expect(wrapper.findAll(".jira-native-issue-list__item")).toHaveLength(3);
    await wrapper.get(".jira-native-issue-list__toolbar input").setValue("Open task");
    expect(wrapper.findAll(".jira-native-issue-list__item")).toHaveLength(1);

    await wrapper.get(".jira-native-issue-list__item").trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-detail").exists()).toBe(true);
    expect(wrapper.find(".jira-detail").text()).toContain("ENG-1");
    await wrapper
      .findAll(".jira-native-view-toolbar__mode")
      .find((button) => button.text() === "Board")!
      .trigger("click");
    expect(wrapper.find(".jira-detail").exists()).toBe(true);
    expect(wrapper.find(".jira-inbox--native-list").exists()).toBe(false);
    expect(wrapper.find(".jira-board-column__header strong").text()).toContain("Open");
    expect(wrapper.find(".jira-board-column__count").text()).toBe("1");
    expect(wrapper.findAll(".jira-board-column .jira-board-issue")).toHaveLength(1);
    expect(wrapper.text()).toContain("Open task");
    expect(wrapper.find(".jira-native-board-filter-indicator").exists()).toBe(true);
    await wrapper.get(".jira-native-board-filter-indicator button").trigger("click");
    expect(wrapper.find(".jira-native-board-filter-indicator").exists()).toBe(false);
    expect(wrapper.findAll(".jira-board-column .jira-board-issue")).toHaveLength(3);
    await chooseCustomSelect(wrapper, ".jira-native-view-toolbar__status-picker", "id:3");
    expect(wrapper.find(".jira-detail").exists()).toBe(true);
    expect(wrapper.find(".jira-board-column__header strong").text()).toContain("Done");
    await wrapper
      .findAll(".jira-native-view-toolbar__mode")
      .find((button) => button.text() === "List")!
      .trigger("click");
    await chooseCustomSelect(wrapper, ".jira-native-view-toolbar__status-picker", "__all__");
    expect(
      customSelectProps(wrapper.find(".jira-native-view-toolbar__status-picker").findComponent(CustomSelect)).options[0]
        ?.label,
    ).toBe("All · 3");
    expect(transport.getJiraBoardView).toHaveBeenCalledTimes(initialBoardReadCount);
    expect(transport.searchJiraIssues).not.toHaveBeenCalledWith(expect.objectContaining({ forceRefresh: true }));

    await new Promise((resolve) => setTimeout(resolve, 300));
    await flushPromises();
    expect(transport.saveJiraWorkspaceView).toHaveBeenLastCalledWith({
      workspaceId: "jira:ws",
      view: expect.objectContaining({
        viewId: savedView.viewId,
        title: "Custom Ops view",
        presentation: "list",
        statusFilter: null,
      }),
    });
    wrapper.unmount();
  });

  test("restores native mobile List scroll and issue focus after Back and keeps Board scroll separately", async () => {
    mockStoreState.transportApi = transport;
    mockStoreState.isMobileSession = true;
    const savedView = {
      viewId: "saved-mobile-scroll",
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
    mockStoreState.transportApi = transport;
    transport.getJiraWorkspaceViews.mockResolvedValue(state);
    transport.searchJiraIssues.mockResolvedValueOnce({
      issues: [
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "4006", issueKey: "OPS-406" },
          summary: "First open ticket",
          status: "Open",
          statusId: "1",
          statusCategory: "new",
        },
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "4007", issueKey: "OPS-407" },
          summary: "Another open ticket",
          status: "Open",
          statusId: "1",
          statusCategory: "new",
        },
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "4008", issueKey: "OPS-408" },
          summary: "Selected open ticket",
          status: "Open",
          statusId: "1",
          statusCategory: "new",
        },
      ],
      hasMore: false,
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });
    transport.getJiraIssue.mockResolvedValue({
      ref: { provider: "jira", connectionId: "jira-1", issueId: "4008", issueKey: "OPS-408" },
      summary: "Selected open ticket",
      status: "Open",
    });

    const wrapper = mount(JiraInboxPane, {
      attachTo: document.body,
      props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId },
    });
    await flushPromises();
    const initialList = wrapper.get(".jira-native-issue-list");
    (initialList.element as HTMLElement).scrollTop = 900;
    initialList.element.dispatchEvent(new Event("scroll"));
    const clickedIssue = wrapper.get('[data-issue-id="4008"]');
    await clickedIssue.trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-detail").exists()).toBe(true);
    await wrapper.get(".jira-detail__back").trigger("click");
    await flushPromises();
    const restoredList = wrapper.get(".jira-native-issue-list");
    expect((restoredList.element as HTMLElement).scrollTop).toBe(900);
    const restoredIssue = restoredList.get('[data-issue-id="4008"]');
    expect(document.activeElement).toBe(restoredIssue.element);

    mockStoreState.isMobileSession = false;
    window.dispatchEvent(new Event("resize"));
    await flushPromises();
    expect(wrapper.find(".jira-native-issue-list").exists()).toBe(false);
    const boardCards = wrapper.get(".jira-board-column__cards");
    (boardCards.element as HTMLElement).scrollTop = 420;
    boardCards.element.dispatchEvent(new Event("scroll"));
    mockStoreState.isMobileSession = true;
    window.dispatchEvent(new Event("resize"));
    await flushPromises();
    expect((wrapper.get(".jira-native-issue-list").element as HTMLElement).scrollTop).toBe(900);
    mockStoreState.isMobileSession = false;
    window.dispatchEvent(new Event("resize"));
    await flushPromises();
    expect((wrapper.get(".jira-board-column__cards").element as HTMLElement).scrollTop).toBe(420);
    wrapper.unmount();
  });

  test("switching a saved sprint tab to Backlog clears sprint scope before a quick leave", async () => {
    mockStoreState.transportApi = transport;
    transport.listJiraBoards.mockResolvedValue([{ id: 42, name: "Engineering board", type: "scrum" }]);
    const savedView = {
      viewId: "saved-board-sprint-to-backlog",
      kind: "board" as const,
      connectionId: "jira-1",
      boardId: 42,
      boardName: "Engineering board",
      title: "Engineering board",
      mode: "sprints" as const,
      sprintId: 51,
      quickFilterIds: [],
      assignee: null,
      doneWithinDays: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const initialState = {
      workspaceId: "jira:ws",
      profileId: "default",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
      activeViewId: savedView.viewId,
      syncByViewId: {},
    };
    const updatedView = { ...savedView, mode: "backlog" as const, sprintId: null };
    const updatedState = { ...initialState, views: [initialState.views[0]!, updatedView] };
    transport.getJiraWorkspaceViews.mockResolvedValueOnce(initialState).mockResolvedValue(updatedState);
    transport.saveJiraWorkspaceView.mockResolvedValue(updatedState);
    transport.getJiraBoardView.mockResolvedValueOnce({
      boardId: 42,
      mode: "sprints",
      sprintId: 51,
      sprints: [{ id: 51, name: "Sprint 51", state: "active" }],
      issues: [],
      columns: [],
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });

    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId } });
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-board-options", "backlog");
    expect(transport.getJiraBoardView).toHaveBeenLastCalledWith(
      expect.objectContaining({ boardId: 42, mode: "backlog", cacheOnly: true }),
    );
    expect(transport.getJiraBoardView).not.toHaveBeenLastCalledWith(expect.objectContaining({ sprintId: 51 }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await flushPromises();
    expect(transport.saveJiraWorkspaceView).toHaveBeenLastCalledWith({
      workspaceId: "jira:ws",
      view: expect.objectContaining({ viewId: savedView.viewId, mode: "backlog", sprintId: null }),
    });
    wrapper.unmount();

    const reopened = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId } });
    await flushPromises();
    expect(transport.getJiraBoardView).toHaveBeenLastCalledWith(
      expect.objectContaining({ boardId: 42, mode: "backlog", cacheOnly: true }),
    );
    expect(transport.getJiraBoardView).not.toHaveBeenLastCalledWith(expect.objectContaining({ sprintId: 51 }));
    reopened.unmount();
  });

  test("renders and cache-refreshes a saved sprint while keeping its issue detail open", async () => {
    mockStoreState.transportApi = transport;
    transport.listJiraBoards.mockResolvedValue([{ id: 42, name: "Engineering board", type: "scrum" }]);
    const savedView = {
      viewId: "saved-board-sprint",
      kind: "board" as const,
      connectionId: "jira-1",
      boardId: 42,
      boardName: "Engineering board",
      title: "Engineering board",
      mode: "sprints" as const,
      sprintId: 51,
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
      syncByViewId: { [savedView.viewId]: { state: "syncing" as const, startedAt: Date.now() } },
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
    const issue = {
      ref: { provider: "jira", connectionId: "jira-1", issueId: "5101", issueKey: "ENG-51" },
      summary: "Cached sprint issue",
      status: "In Progress",
      statusId: "2",
    };
    transport.getJiraBoardView.mockResolvedValueOnce({
      boardId: 42,
      mode: "sprints",
      sprintId: 51,
      sprints: [{ id: 51, name: "Sprint 51", state: "active" }],
      issues: [issue],
      columns: [],
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId } });
    await flushPromises();
    expect(transport.getJiraBoardView).toHaveBeenCalledWith(
      expect.objectContaining({ boardId: 42, mode: "sprints", sprintId: 51, cacheOnly: true }),
    );
    expect(wrapper.text()).toContain("Cached sprint issue");
    expect(wrapper.find(".jira-sprint-bar").text()).toContain("Sprint 51");
    expect(wrapper.find(".jira-sprint-bar").text()).not.toContain("unknown state");
    await wrapper.get(".jira-sprints .jira-issue").trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-detail").exists()).toBe(true);
    transport.getJiraBoardView.mockResolvedValueOnce({
      boardId: 42,
      mode: "sprints",
      sprintId: 51,
      sprints: [],
      issues: [{ ...issue, summary: "Updated sprint issue" }],
      columns: [],
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });
    payload.jiraWorkspaceViews["jira:ws"] = {
      ...state,
      syncByViewId: { [savedView.viewId]: { state: "idle", syncedAt: Date.now() } },
    };
    await flushPromises();
    expect(wrapper.text()).toContain("Updated sprint issue");
    expect(wrapper.find(".jira-sprint-bar").text()).toContain("Selected sprint");
    expect(wrapper.find(".jira-sprint-bar").text()).not.toContain("unknown state");
    expect(wrapper.find(".jira-detail").exists()).toBe(true);
    wrapper.unmount();
  });

  test("refreshes a native My issues tab from cache after sync and keeps its selected detail open", async () => {
    mockStoreState.transportApi = transport;
    const savedView = {
      viewId: "saved-personal",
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
      syncByViewId: { [savedView.viewId]: { state: "idle" as const, syncedAt: Date.now() } },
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
    transport.refreshJiraWorkspaceViews.mockResolvedValue(state);
    const originalIssue = {
      ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
      summary: "Cached summary",
      status: "Open",
      statusId: "1",
      statusCategory: "new" as const,
    };
    transport.searchJiraIssues.mockResolvedValueOnce({
      issues: [originalIssue],
      hasMore: false,
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId } });
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenCalledWith(
      expect.objectContaining({ jql: 'assignee = "alice" ORDER BY updated DESC', cacheOnly: true }),
    );
    expect(transport.searchJiraIssues).not.toHaveBeenCalledWith(expect.objectContaining({ forceRefresh: true }));

    await wrapper.get(".jira-board-issue").trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-detail").exists()).toBe(true);
    const detailReadsBeforeRefresh = transport.getJiraIssue.mock.calls.length;
    await wrapper.get(".jira-head__refresh").trigger("click");
    await flushPromises();
    expect(transport.getJiraIssue.mock.calls.length).toBeGreaterThan(detailReadsBeforeRefresh);
    const refreshedIssue = { ...originalIssue, summary: "Updated after sync" };
    transport.searchJiraIssues.mockResolvedValueOnce({
      issues: [refreshedIssue],
      hasMore: false,
      cache: { source: "cache", fetchedAt: Date.now(), stale: false },
    });
    payload.jiraWorkspaceViews["jira:ws"] = {
      ...state,
      syncByViewId: { [savedView.viewId]: { state: "idle", syncedAt: Date.now() } },
    };
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenLastCalledWith(
      expect.objectContaining({ jql: 'assignee = "alice" ORDER BY updated DESC', cacheOnly: true }),
    );
    expect(wrapper.find(".jira-detail").exists()).toBe(true);
    expect(wrapper.find(".jira-detail").text()).toContain("ENG-1");
    expect(wrapper.text()).toContain("Updated after sync");
    wrapper.unmount();
  });
});
