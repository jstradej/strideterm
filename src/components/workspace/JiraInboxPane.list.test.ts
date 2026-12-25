import { describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { reactive } from "vue";
import CustomSelect from "../common/CustomSelect.vue";
import {
  jiraConnectionSaveSchema,
  jiraConnectionTestSchema,
  jiraOwnIdentitySchema,
  jiraWritePreviewSchema,
} from "../../../electron/backend/ipc-schemas.js";
import JiraInboxPane from "./JiraInboxPane.vue";
import { transport, mockStoreState } from "../../../test/helpers/JiraInboxPane-mocks.js";
import {
  registerJiraInboxPaneHooks,
  pastDelayedIndicators,
  expectEveryCallToMatch,
  answerFirstOpenSearch,
  showBoardView,
  customSelectProps,
  chooseCustomSelect,
  chooseView,
  openConnectionTab,
  openSettingsView,
  openToolbarMenuItem,
} from "../../../test/helpers/JiraInboxPane-harness.js";

vi.mock("../../stores/app.js", async () =>
  (await import("../../../test/helpers/JiraInboxPane-mocks.js")).mockAppStore(),
);

describe("JiraInboxPane", () => {
  registerJiraInboxPaneHooks();

  test("shows the default results at once, explains empty search states and keeps stale results visible while refreshing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let finishSearch!: (issues: unknown[]) => void;
    const current = [
      {
        ref: { provider: "jira", connectionId: "jira-1", issueId: "70000", issueKey: "ABC-70000" },
        summary: "Current result",
      },
    ];
    transport.searchJiraIssues
      .mockResolvedValueOnce(current)
      .mockResolvedValueOnce(current)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSearch = resolve;
          }),
      );
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    expect(wrapper.find(".jira-empty--search").exists()).toBe(false);
    expect(wrapper.find(".jira-issue").text()).toContain("ABC-70000");
    expect(transport.rememberJiraSearch).not.toHaveBeenCalled();

    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    expect(wrapper.find(".jira-issue").text()).toContain("ABC-70000");
    const localFilter = wrapper.get('input[aria-label="Filter results"]');
    await localFilter.setValue("no matching issue");
    expect(wrapper.get(".jira-list-toolbar__count").text()).toContain("Showing 0 of 1 loaded issues");
    expect(wrapper.get(".jira-list-toolbar__groups").text()).toContain("All 0");
    await localFilter.setValue("");

    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    expect(wrapper.get(".jira-head__sync").attributes("aria-busy")).toBe("true");
    await pastDelayedIndicators();
    expect(wrapper.get(".jira-head__sync-text").attributes("title")).toContain("Existing results remain visible");
    expect(wrapper.find(".jira-issue").text()).toContain("ABC-70000");
    expect(wrapper.get(".jira-results").attributes("aria-busy")).toBe("true");

    finishSearch([]);
    await flushPromises();
    expect(wrapper.find(".jira-empty--search").text()).toContain("No matching Jira issues");
  });

  test("zero results show the active project scope and query as removable chips and offer all projects", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    try {
      await flushPromises();
      await wrapper.get(".jira-primary-project-scope > summary").trigger("click");
      await flushPromises();
      await wrapper.get(".jira-project-scope-picker__search input").setValue("OPS");
      await wrapper.get('.jira-project-scope-picker__project input[type="checkbox"]').setValue(true);
      await wrapper.get(".jira-project-scope-picker__apply").trigger("click");
      await flushPromises();
      transport.searchJiraIssues.mockResolvedValue([]);
      await wrapper.get("form.jira-search").trigger("submit");
      await flushPromises();
      const empty = wrapper.get(".jira-empty--search");
      expect(empty.text()).toContain("No matching Jira issues");
      expect(empty.text()).not.toContain("Check the error above");
      const chips = empty.findAll(".jira-filter-chip").map((chip) => chip.text());
      expect(chips.some((text) => text.includes("Projects: OPS"))).toBe(true);
      expect(chips.some((text) => text.includes("Query:"))).toBe(true);

      await empty
        .findAll("button")
        .find((button) => button.text() === "Search all projects")!
        .trigger("click");
      await flushPromises();
      expect(transport.setJiraWorkspaceProjectScope).toHaveBeenLastCalledWith({
        workspaceId: "jira:ws",
        connectionId: "jira-1",
        projectKeys: [],
      });
      expect(wrapper.find(".jira-empty--search").text()).not.toContain("Projects: OPS");

      await wrapper.get('.jira-filter-chip__remove[aria-label="Remove query"]').trigger("click");
      await flushPromises();
      expect(wrapper.get(".jira-empty--search").text()).toContain("Find your Jira issues");
      expect(wrapper.find(".jira-filter-chip").exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  test("a saved query is only deleted after the confirmation is accepted", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Settings")!
      .trigger("click");
    transport.confirmInApp.mockResolvedValueOnce(false);
    await wrapper
      .findAll(".jira-saved-queries button")
      .find((button) => button.text() === "Delete")!
      .trigger("click");
    await flushPromises();
    expect(transport.confirmInApp).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Delete saved query?", confirmLabel: "Delete", danger: true }),
    );
    expect(transport.deleteJiraQuery).not.toHaveBeenCalled();
  });

  test("the worklog form takes human durations, validates inline and sends whole seconds", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    await wrapper.find(".jira-issue").trigger("click");
    await flushPromises();
    await wrapper
      .get(".jira-detail-header__actions > details:last-child")
      .findAll("[role=menuitem]")
      .find((item) => item.text() === "Log work…")!
      .trigger("click");
    await flushPromises();
    const duration = wrapper.get('.jira-write input[placeholder="1h 30m"]');
    await duration.setValue("soon");
    expect(wrapper.get(".jira-write .jira-field-error").text()).toContain("1h 30m");
    const review = () => wrapper.findAll(".jira-write button").find((button) => button.text().startsWith("Review"))!;
    expect(review().attributes("disabled")).toBeDefined();
    await duration.setValue("1.5h");
    expect(wrapper.find(".jira-write .jira-field-error").exists()).toBe(false);
    transport.previewJiraWrite.mockResolvedValueOnce({
      token: "worklog-token",
      intent: "Log work on ENG-1",
      preview: "1h 30m",
      account: { displayName: "Build Bot", purpose: "technical" },
    });
    await review().trigger("click");
    await flushPromises();
    expect(transport.previewJiraWrite).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "worklog", seconds: 5400 }),
    );
    expectEveryCallToMatch(jiraWritePreviewSchema, transport.previewJiraWrite);
  });

  test("empty state focuses the simple issue search", async () => {
    answerFirstOpenSearch();
    const wrapper = mount(JiraInboxPane, {
      props: { workspaceId: "jira:ws" },
      attachTo: document.body,
    });
    await flushPromises();

    await wrapper.get(".jira-empty--action").trigger("click");
    await flushPromises();

    expect((wrapper.get(".jira-search-details").element as HTMLDetailsElement).open).toBe(false);
    expect(document.activeElement).toBe(wrapper.get('input[aria-label="Search Jira by issue key or words"]').element);
    wrapper.unmount();
  });

  test("simple search accepts issue keys and words without requiring JQL", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    const searchInput = wrapper.get('input[aria-label="Search Jira by issue key or words"]');

    await searchInput.setValue("eng-1");
    await wrapper.get("form.jira-quick-search").trigger("submit");
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenLastCalledWith({
      connectionId: "jira-1",
      jql: 'key = "ENG-1"',
      limit: 50,
      cacheOnly: true,
    });
    await wrapper.get('input[aria-label="Filter results"]').setValue("no matching issue");

    await searchInput.setValue("login fails");
    await wrapper.get("form.jira-quick-search").trigger("submit");
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenLastCalledWith({
      connectionId: "jira-1",
      jql: 'text ~ "login" AND text ~ "fails" ORDER BY updated DESC',
      limit: 50,
      cacheOnly: true,
    });
    expect(wrapper.get('input[aria-label="Filter results"]').element).toHaveProperty("value", "");
    expect(wrapper.find(".jira-issue").text()).toContain("ENG-1");

    await searchInput.setValue('"foo" OR project = ABC \\ bar');
    await wrapper.get("form.jira-quick-search").trigger("submit");
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenLastCalledWith({
      connectionId: "jira-1",
      jql: 'text ~ "foo" AND text ~ "OR" AND text ~ "project" AND text ~ "ABC" AND text ~ "bar" ORDER BY updated DESC',
      limit: 50,
      cacheOnly: true,
    });

    const callsBeforeEmptySubmit = transport.searchJiraIssues.mock.calls.length;
    await searchInput.setValue("++||!");
    await wrapper.get("form.jira-quick-search").trigger("submit");
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenCalledTimes(callsBeforeEmptySubmit);
    expect(wrapper.get(".jira-quick-search__error").text()).toContain("at least one word");
    wrapper.unmount();
  });

  test("announces issue detail loading before rendering the fetched issue", async () => {
    let finishIssue!: (issue: unknown) => void;
    transport.getJiraIssue.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishIssue = resolve;
        }),
    );
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    await wrapper.find(".jira-issue").trigger("click");
    expect(wrapper.find(".jira-detail .jira-empty").text()).toContain("Loading issue details");
    finishIssue({
      ref: { provider: "jira", connectionId: "jira-1", issueId: "70000", issueKey: "ABC-70000" },
      summary: "Fetched issue",
      description: "A description",
    });
    await flushPromises();
    expect(wrapper.find(".jira-detail h2").text()).toBe("Fetched issue");
  });

  test("offers inline human identity setup directly from a technical account context", async () => {
    transport.listJiraConnections.mockResolvedValueOnce([
      {
        id: "jira-1",
        label: "Engineering",
        deployment: "data-center",
        webUrl: "https://jira.example.com",
        accountPurpose: "technical",
        verifiedIdentity: { displayName: "W9NIZLA" },
      },
    ]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    expect(wrapper.findAll(".jira-human-identity-setup__actions")).toHaveLength(0);
    const myIssues = wrapper
      .findAll(".jira-views-menu__panel [role=menuitem]")
      .find((item) => item.text().includes("My issues"))!;
    expect(myIssues.text()).toContain("Choose your Jira identity first");
    await myIssues.trigger("click");
    expect(wrapper.find(".jira-human-identity-setup").exists()).toBe(true);
  });

  test("searches Jira boards through server pages and appends the next page", async () => {
    const searchJiraBoards = vi
      .fn()
      .mockResolvedValueOnce({
        boards: [{ id: 42, name: "Engineering board", type: "scrum" }],
        hasMore: true,
        nextCursor: "50",
      })
      .mockResolvedValueOnce({
        boards: [{ id: 53, name: "Roadmap", type: "kanban" }],
        hasMore: true,
        nextCursor: "50",
      })
      .mockResolvedValueOnce({
        boards: [{ id: 64, name: "Roadmap archive", type: "kanban" }],
        hasMore: false,
      });
    mockStoreState.transportApi = {
      ...transport,
      getJiraWorkspaceViews: undefined,
      saveJiraWorkspaceView: undefined,
      removeJiraWorkspaceView: undefined,
      setJiraWorkspaceActiveView: undefined,
      refreshJiraWorkspaceViews: undefined,
      searchJiraBoards,
    };
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await showBoardView(wrapper);
    await wrapper.find(".jira-board-controls .custom-select__button").trigger("click");
    await flushPromises();
    const boardSelect = wrapper.find(".jira-board-controls").findComponent(CustomSelect);
    expect(customSelectProps(boardSelect).searchable).toBe(true);
    expect(customSelectProps(boardSelect).hasMore).toBe(true);

    await boardSelect.vm.$emit("search", "Roadmap");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await flushPromises();
    expect(searchJiraBoards).toHaveBeenLastCalledWith({ connectionId: "jira-1", query: "Roadmap", limit: 50 });
    expect(customSelectProps(boardSelect).options.map((option) => option.label)).toContain("Roadmap · kanban");

    await boardSelect.vm.$emit("loadMore");
    await flushPromises();
    expect(searchJiraBoards).toHaveBeenLastCalledWith({
      connectionId: "jira-1",
      query: "Roadmap",
      cursor: "50",
      limit: 50,
    });
    expect(customSelectProps(boardSelect).options.map((option) => option.label)).toContain("Roadmap archive · kanban");
    expect(customSelectProps(boardSelect).hasMore).toBe(false);
  });

  test("explains limited multi-project board discovery and the eight-project search limit", async () => {
    const searchJiraBoards = vi
      .fn()
      .mockResolvedValueOnce({ boards: [], hasMore: false, truncated: true })
      .mockRejectedValueOnce(new Error("Choose up to 8 projects to find boards, or search within one project."));
    mockStoreState.transportApi = { ...transport, searchJiraBoards };
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await showBoardView(wrapper);
    await wrapper.find(".jira-board-controls .custom-select__button").trigger("click");
    await flushPromises();
    expect(wrapper.get(".jira-board-picker-notice").text()).toContain("Showing a limited set of boards");

    const boardSelect = wrapper.find(".jira-board-controls").findComponent(CustomSelect);
    await boardSelect.vm.$emit("search", "OPS");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await flushPromises();
    expect(wrapper.get(".jira-board-picker-notice").text()).toContain("Choose up to 8 projects");
    wrapper.unmount();
  });

  test("opens a pinned board by saved connection and ID without falling back to the first board page", async () => {
    const pinned = {
      id: "board-child",
      name: "Roadmap",
      kind: "jira-board",
      profileId: "default",
      jiraBoard: { parentWorkspaceId: "jira-parent", connectionId: "jira-1", boardId: "999", boardName: "Roadmap" },
    };
    mockStoreState.payload = reactive({
      appState: {
        workspaces: [{ id: "jira-parent", name: "Jira inbox", kind: "jira", profileId: "default" }, pinned],
      },
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: pinned.id } });
    await flushPromises();
    expect(transport.getJiraBoardView).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: "jira-1", boardId: 999, mode: "issues", cacheOnly: true }),
    );
    expect(transport.getJiraBoardView).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: "jira-1", boardId: 999, mode: "issues", forceRefresh: true }),
    );
    expect(transport.listJiraBoards).toHaveBeenCalledWith("jira-1");
    expect(wrapper.get(".jira-inbox").classes()).toContain("jira-inbox--board-view");
  });

  test("does not substitute another connection when a pinned board connection is missing", async () => {
    const pinned = {
      id: "board-child",
      name: "Roadmap",
      kind: "jira-board",
      profileId: "default",
      jiraBoard: {
        parentWorkspaceId: "jira-parent",
        connectionId: "removed-jira",
        boardId: "999",
        boardName: "Roadmap",
      },
    };
    mockStoreState.payload = reactive({ appState: { workspaces: [pinned] } });
    transport.listJiraConnections.mockResolvedValueOnce([
      { id: "jira-1", label: "Engineering", deployment: "cloud", webUrl: "https://example.net" },
    ]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: pinned.id } });
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toContain("no longer available");
    expect(transport.listJiraBoards).not.toHaveBeenCalled();
    expect(transport.getJiraBoardView).not.toHaveBeenCalled();
  });

  test("Settings connection manager works without a Jira workspace and Cancel returns to an empty state", async () => {
    transport.listJiraConnections.mockResolvedValue([]);
    const wrapper = mount(JiraInboxPane, { props: { connectionsOnly: true }, attachTo: document.body });
    await flushPromises();
    expect(wrapper.text()).toContain("No Jira connections yet");
    expect(wrapper.find(".jira-head").exists()).toBe(false);
    expect(wrapper.find(".jira-setup").exists()).toBe(false);
    expect(wrapper.get(".jira-settings-manager").text()).toContain("you don’t need a Jira workspace");

    const add = wrapper.get(".jira-settings-manager__heading button");
    await add.trigger("click");
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get('input[placeholder="Engineering Jira"]').element);
    await chooseCustomSelect(wrapper, ".jira-setup", "apim");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get('input[placeholder="https://jira.example.com"]').element);

    await wrapper
      .findAll(".jira-setup__actions button")
      .find((button) => button.text() === "Back")!
      .trigger("click");
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get('input[placeholder="Engineering Jira"]').element);
    await wrapper
      .findAll(".jira-setup__actions button")
      .find((button) => button.text() === "Cancel")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-setup").exists()).toBe(false);
    expect(wrapper.get(".jira-settings-manager").text()).toContain("No Jira connections yet");
    expect(document.activeElement).toBe(wrapper.get(".jira-settings-manager__heading button").element);
    expect(transport.saveJiraConnection).not.toHaveBeenCalled();
    expect(transport.listJiraBoards).not.toHaveBeenCalled();
    expect(transport.listJiraQueries).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  test("lets a remote user choose and verify a human identity without using the API account", async () => {
    mockStoreState.transportApi = { ...transport, isRemote: true };
    transport.listJiraConnections.mockResolvedValueOnce([
      {
        id: "jira-1",
        label: "Engineering",
        deployment: "data-center",
        webUrl: "https://jira.example.com",
        accountPurpose: "technical",
        verifiedIdentity: { displayName: "W9NIZLA" },
      },
    ]);
    transport.listJiraConnections.mockResolvedValueOnce([
      {
        id: "jira-1",
        label: "Engineering",
        deployment: "data-center",
        webUrl: "https://jira.example.com",
        accountPurpose: "technical",
        verifiedIdentity: { displayName: "W9NIZLA" },
        ownIdentity: { kind: "data-center", name: "alice", displayName: "Alice Example" },
      },
    ]);
    transport.searchJiraUsers.mockResolvedValueOnce([
      { kind: "data-center", name: "alice", displayName: "Alice Example" },
      { kind: "data-center", name: "api-bot", displayName: "W9NIZLA" },
    ]);

    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await chooseView(wrapper, "My issues");
    expect(wrapper.text()).toContain("Changes in Jira are still made by the connected account.");
    expect(wrapper.find(".jira-human-identity-setup").exists()).toBe(true);
    expect(wrapper.find(".jira-identity").exists()).toBe(false);

    await wrapper.get(".jira-human-identity-setup input").setValue("Alice");
    await wrapper.get(".jira-human-identity-setup__search").trigger("submit");
    await flushPromises();
    expect(transport.searchJiraUsers).toHaveBeenCalledWith({ connectionId: "jira-1", query: "Alice", limit: 25 });
    expect(wrapper.findAll(".jira-human-identity-setup__results button")).toHaveLength(2);
    await wrapper.findAll(".jira-human-identity-setup__results button")[0].trigger("click");
    await wrapper.get(".jira-human-identity-setup__actions .button").trigger("click");
    await flushPromises();
    expect(transport.verifyJiraOwnIdentity).toHaveBeenCalledWith({ connectionId: "jira-1", userId: "alice" });
    expect(transport.setJiraOwnIdentity).toHaveBeenCalledWith({ connectionId: "jira-1", userId: "alice" });
    expectEveryCallToMatch(jiraOwnIdentitySchema, transport.setJiraOwnIdentity);
    expect(transport.buildJiraOwnIssuesQuery).toHaveBeenCalledWith({
      connectionId: "jira-1",
      baseJql: "statusCategory != Done",
    });
    expect(transport.saveJiraWorkspaceView).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  test("returns focus to the Views menu after cancelling remote identity setup", async () => {
    mockStoreState.transportApi = { ...transport, isRemote: true };
    transport.listJiraConnections.mockResolvedValueOnce([
      {
        id: "jira-1",
        label: "Engineering",
        deployment: "data-center",
        webUrl: "https://jira.example.com",
        accountPurpose: "technical",
        verifiedIdentity: { displayName: "W9NIZLA" },
      },
    ]);
    const wrapper = mount(JiraInboxPane, { attachTo: document.body, props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await chooseView(wrapper, "My issues");
    await wrapper.get(".jira-human-identity-setup__actions .button--ghost").trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-human-identity-setup").exists()).toBe(false);
    expect(document.activeElement).toBe(wrapper.get(".jira-views-menu > summary").element);
    wrapper.unmount();
  });

  test("Settings connection list shows APIM type and exposes profile-level management actions", async () => {
    const savedConnection = {
      id: "jira-apim",
      label: "Gateway Jira",
      deployment: "data-center",
      webUrl: "https://jira.example.com",
      apiBaseUrl: "https://gateway.example.com/prefix",
      auth: { kind: "dc-apim" },
      subscriptionHeaderName: "X-Key",
    };
    transport.listJiraConnections.mockReset().mockResolvedValue([savedConnection]);
    const wrapper = mount(JiraInboxPane, { props: { connectionsOnly: true }, attachTo: document.body });
    await flushPromises();
    expect(wrapper.find(".jira-head").exists()).toBe(false);
    expect(wrapper.get(".jira-settings-manager").text()).toContain("API gateway (APIM)");
    expect(transport.listJiraBoards).not.toHaveBeenCalled();
    expect(transport.listJiraQueries).toHaveBeenCalledWith("jira-apim");
    await wrapper
      .findAll(".jira-settings-manager__actions button")
      .find((button) => button.text() === "Test connection")!
      .trigger("click");
    await flushPromises();
    expect(transport.verifyJiraConnection).toHaveBeenCalledWith("jira-apim");
    expect(wrapper.get(".jira-connection-verify-result").text()).toContain("Verified as Build Bot");
    expect(
      wrapper
        .findAll(".jira-settings-manager__actions button")
        .find((button) => button.text() === "Test connection")!
        .attributes("title"),
    ).toBe("Check that Gateway Jira can still sign in and read Jira. Changes nothing.");
    expect(
      wrapper
        .findAll(".jira-settings-manager__actions button")
        .find((button) => button.text() === "Edit")!
        .attributes("title"),
    ).toContain("Change the name, defaults, address or credentials of Gateway Jira");
    expect(transport.listJiraBoards).not.toHaveBeenCalled();
    await wrapper
      .findAll(".jira-settings-manager__actions button")
      .find((button) => button.text() === "Edit")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-connection-edit").exists()).toBe(true);
    expect(wrapper.find(".jira-settings-manager__actions").exists()).toBe(false);
    await wrapper
      .findAll(".jira-connection-edit-card__tab")
      .find((tab) => tab.text() === "Connection")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.get(".jira-setup").text()).toContain("Leave a secret blank to keep the saved value");
    expect(
      wrapper
        .findAll(".jira-setup__actions button")
        .find((button) => button.text() === "Test connection")!
        .attributes("title"),
    ).toBe("Check these details against Jira without saving anything.");
    expect(
      wrapper
        .findAll(".jira-setup__actions button")
        .find((button) => button.text() === "Save connection")!
        .attributes("title"),
    ).toContain("A blank secret keeps its saved value.");
    expect(wrapper.find(".jira-connection-edit").exists()).toBe(false);
    await wrapper
      .findAll(".jira-setup__actions button")
      .find((button) => button.text() === "Cancel")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.get(".jira-settings-manager").text()).toContain("Gateway Jira");
    wrapper.unmount();
  });

  test("successful APIM credential save clears an earlier permission failure from its manager card", async () => {
    const oldConnection = {
      id: "jira-apim",
      label: "Gateway Jira",
      deployment: "data-center",
      webUrl: "https://jira.example.com",
      apiBaseUrl: "https://gateway.example.com/prefix",
      auth: { kind: "dc-apim" },
      subscriptionHeaderName: "X-Key",
      clientCertificatePath: "C:/certs/client.p12",
      verifiedIdentity: { displayName: "Old identity" },
    };
    const refreshedConnection = { ...oldConnection, verifiedIdentity: { displayName: "W9NIZLA" } };
    transport.listJiraConnections
      .mockReset()
      .mockResolvedValueOnce([oldConnection])
      .mockResolvedValueOnce([oldConnection])
      .mockResolvedValueOnce([refreshedConnection])
      .mockResolvedValue([refreshedConnection]);
    transport.verifyJiraConnection.mockResolvedValueOnce({
      ok: false,
      health: { state: "permission-denied", checkedAt: "now" },
      error: { code: "permission-denied", message: "This Jira account does not have permission for that data." },
    });
    transport.saveJiraConnection.mockResolvedValueOnce({ id: "jira-apim" });

    const wrapper = mount(JiraInboxPane, { props: { connectionsOnly: true }, attachTo: document.body });
    await flushPromises();
    const managerActions = () => wrapper.findAll(".jira-settings-manager__actions button");
    await managerActions()
      .find((button) => button.text() === "Test connection")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.get(".jira-connection-verify-result").text()).toContain(
      "This Jira account does not have permission for that data.",
    );

    await openConnectionTab(wrapper);
    await flushPromises();
    await wrapper
      .findAll(".jira-setup__actions button")
      .find((button) => button.text() === "Test connection")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.get(".jira-setup__test-result").text()).toContain("Connection test passed");
    expect(transport.testJiraConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "jira-apim",
        deployment: "data-center",
        authMode: "apim",
        webUrl: "https://jira.example.com",
        apiBaseUrl: "https://gateway.example.com/prefix",
        subscriptionKey: "",
        subscriptionHeaderName: "X-Key",
        clientCertificatePath: "C:/certs/client.p12",
        clientCertificatePassword: "",
      }),
    );
    await wrapper
      .findAll(".jira-setup__actions button")
      .find((button) => button.text() === "Cancel")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.get(".jira-connection-verify-result").text()).toContain(
      "This Jira account does not have permission for that data.",
    );

    await openConnectionTab(wrapper);
    await flushPromises();
    await wrapper
      .findAll(".jira-setup__actions button")
      .find((button) => button.text() === "Save connection")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Saved and verified as W9NIZLA");
    expect(wrapper.find(".jira-connection-edit-card").exists()).toBe(false);
    expect(transport.saveJiraConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "jira-apim",
        deployment: "data-center",
        authMode: "apim",
        webUrl: "https://jira.example.com",
        apiBaseUrl: "https://gateway.example.com/prefix",
        subscriptionKey: "",
        subscriptionHeaderName: "X-Key",
        clientCertificatePath: "C:/certs/client.p12",
        clientCertificatePassword: "",
      }),
    );
    expect(transport.saveJiraConnection).toHaveBeenCalledOnce();
    expect(transport.verifyJiraConnection).toHaveBeenCalledOnce();
    expect(wrapper.find(".jira-connection-verify-result").exists()).toBe(false);
    expect(wrapper.get(".jira-connection-panel").text()).toContain("W9NIZLA");

    transport.verifyJiraConnection.mockResolvedValueOnce({
      ok: false,
      health: { state: "permission-denied", checkedAt: "later" },
      error: { code: "permission-denied", message: "This Jira account does not have permission for that data." },
    });
    await managerActions()
      .find((button) => button.text() === "Test connection")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.get(".jira-connection-verify-result").text()).toContain(
      "This Jira account does not have permission for that data.",
    );
    expect(transport.verifyJiraConnection.mock.calls).toEqual([["jira-apim"], ["jira-apim"]]);
    expect(transport.testJiraConnection).toHaveBeenCalledOnce();
    expect(transport.listJiraBoards).not.toHaveBeenCalled();
    expect(transport.listJiraQueries).toHaveBeenCalledWith("jira-apim");
    wrapper.unmount();
  });

  test("configures Jira through an API gateway and selects a client certificate through the native picker", async () => {
    transport.listJiraConnections
      .mockReset()
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        {
          id: "jira-apim",
          label: "jira.example.com",
          deployment: "data-center",
          webUrl: "https://jira.example.com",
          apiBaseUrl: "https://gateway.example.com/prefix",
        },
      ]);
    transport.browseFile.mockResolvedValue("C:/certs/client.p12");
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-setup", "apim");
    expect(wrapper.find(".jira-setup__type").text()).toContain("API gateway");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Add your gateway details");
    expect(wrapper.get('input[placeholder="https://jira.example.com"]').element).toBe(document.activeElement);
    await wrapper.get('input[placeholder="https://jira.example.com"]').setValue("https://jira.example.com");
    await wrapper
      .get('input[placeholder="https://gateway.example.com/jira"]')
      .setValue("https://gateway.example.com/prefix");
    expect((wrapper.get('.jira-setup input[autocomplete="off"]').element as HTMLInputElement).value).toBe(
      "Ocp-Apim-Subscription-Key",
    );
    await wrapper.get('input[placeholder="https://gateway.example.com/jira"]').trigger("blur");
    await wrapper.find(".jira-setup .jira-setup__file-row button.button--ghost").trigger("click");
    await flushPromises();
    expect(transport.browseFile).toHaveBeenCalledWith({
      filters: [{ name: "PKCS#12 certificate", extensions: ["pfx", "p12"] }],
    });
    expect(
      (wrapper.get('.jira-setup input[placeholder="Optional .pfx or .p12 file"]').element as HTMLInputElement).value,
    ).toBe("C:/certs/client.p12");
    await wrapper
      .get('input[placeholder="https://gateway.example.com/jira"]')
      .setValue("https://gateway.example.com/prefix");
    const key = wrapper.findAll(".jira-setup input[type=password]")[0];
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toContain("subscription key");
    expect(document.activeElement).toBe(key.element);
    await key.setValue("gateway-secret");
    await wrapper.find(".jira-setup input[type=password]").setValue("gateway-secret");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await flushPromises();
    expect(transport.saveJiraConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        deployment: "data-center",
        authMode: "apim",
        apiBaseUrl: "https://gateway.example.com/prefix",
        subscriptionHeaderName: "Ocp-Apim-Subscription-Key",
        subscriptionKey: "gateway-secret",
        clientCertificatePath: "C:/certs/client.p12",
      }),
    );
    expectEveryCallToMatch(jiraConnectionSaveSchema, transport.saveJiraConnection);
    expect(transport.testJiraConnection).not.toHaveBeenCalled();
    expect(transport.verifyJiraConnection).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("Jira connection verified");
  });

  test("editing APIM credentials leaves saved secrets blank and submits blank values to preserve them", async () => {
    transport.listJiraConnections.mockResolvedValueOnce([
      {
        id: "jira-apim",
        label: "Gateway Jira",
        deployment: "data-center",
        webUrl: "https://jira.example.com",
        apiBaseUrl: "https://gateway.example.com/prefix",
        auth: { kind: "dc-apim" },
        subscriptionHeaderName: "X-Subscription-Key",
        clientCertificatePath: "C:/certs/client.pfx",
      },
    ]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await openSettingsView(wrapper);
    await openConnectionTab(wrapper);
    const setup = wrapper.find(".jira-setup");
    expect(setup.text()).toContain("Leave a secret blank to keep the saved value");
    expect(
      (setup.get('input[placeholder="Leave blank to keep the saved key"]').element as HTMLInputElement).value,
    ).toBe("");
    expect((setup.get('input[placeholder="Optional .pfx or .p12 file"]').element as HTMLInputElement).value).toBe(
      "C:/certs/client.pfx",
    );
    expect((setup.findAll('input[type="password"]')[0]!.element as HTMLInputElement).value).toBe("");
    await setup
      .findAll(".jira-setup__actions button")
      .find((button) => button.text() === "Test connection")!
      .trigger("click");
    await flushPromises();
    expect(transport.testJiraConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "jira-apim",
        authMode: "apim",
        subscriptionKey: "",
        clientCertificatePassword: "",
        clientCertificatePath: "C:/certs/client.pfx",
        subscriptionHeaderName: "X-Subscription-Key",
      }),
    );
    expect(transport.saveJiraConnection).not.toHaveBeenCalled();
    await setup.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await flushPromises();
    expect(transport.saveJiraConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "jira-apim",
        authMode: "apim",
        subscriptionKey: "",
        clientCertificatePassword: "",
        clientCertificatePath: "C:/certs/client.pfx",
        subscriptionHeaderName: "X-Subscription-Key",
      }),
    );
    expectEveryCallToMatch(jiraConnectionTestSchema, transport.testJiraConnection);
    expectEveryCallToMatch(jiraConnectionSaveSchema, transport.saveJiraConnection);
    expect(transport.verifyJiraConnection).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("Saved and verified");
  });

  test("keeps Test separate from Save, shows pending/success feedback, and clears results after edits", async () => {
    transport.listJiraConnections.mockReset().mockResolvedValue([]);
    let resolveTest!: (value: { ok: true; identity: { displayName: string } }) => void;
    transport.testJiraConnection.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveTest = resolve;
      }),
    );
    const wrapper = mount(JiraInboxPane, { props: { connectionsOnly: true }, attachTo: document.body });
    await flushPromises();
    await wrapper.get(".jira-settings-manager__heading button").trigger("click");
    await chooseCustomSelect(wrapper, ".jira-setup", "apim");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await wrapper.get('input[placeholder="https://jira.example.com"]').setValue("https://jira.example.com");
    await wrapper
      .get('input[placeholder="https://gateway.example.com/jira"]')
      .setValue("https://gateway.example.com/prefix");
    await wrapper.get('.jira-setup input[type="password"]').setValue("temporary-key");

    const testButton = wrapper
      .findAll(".jira-setup__actions button")
      .find((button) => button.text() === "Test connection")!;
    await testButton.trigger("click");
    expect(testButton.text()).toBe("Test connection");
    expect(testButton.attributes("aria-busy")).toBe("true");
    expect(
      wrapper
        .findAll(".jira-setup__actions button")
        .find((button) => button.text() === "Save connection")!
        .attributes("disabled"),
    ).toBeDefined();
    expect(wrapper.get(".jira-setup__test-result").text()).toContain("Testing connection without saving");
    expect(transport.saveJiraConnection).not.toHaveBeenCalled();

    resolveTest({ ok: true, identity: { displayName: "APIM User" } });
    await flushPromises();
    expect(wrapper.get(".jira-setup__test-result").text()).toContain(
      "Connection test passed · APIM User. Nothing was saved.",
    );
    await wrapper.get('.jira-setup input[type="password"]').setValue("changed-key");
    expect(wrapper.find(".jira-setup__test-result").exists()).toBe(false);
    expect(transport.saveJiraConnection).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  test("shows sanitized test failures beside actions and marks the related field", async () => {
    transport.listJiraConnections.mockReset().mockResolvedValue([]);
    transport.browseFile.mockResolvedValue("C:/certs/client.p12");
    transport.testJiraConnection.mockResolvedValueOnce({
      ok: false,
      error: { message: "Error invoking remote method 'jira:test-connection': Certificate password is invalid." },
    });
    const wrapper = mount(JiraInboxPane, { props: { connectionsOnly: true }, attachTo: document.body });
    await flushPromises();
    await wrapper.get(".jira-settings-manager__heading button").trigger("click");
    await chooseCustomSelect(wrapper, ".jira-setup", "apim");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await wrapper.get('input[placeholder="https://jira.example.com"]').setValue("https://jira.example.com");
    await wrapper
      .get('input[placeholder="https://gateway.example.com/jira"]')
      .setValue("https://gateway.example.com/prefix");
    await wrapper.get('.jira-setup input[type="password"]').setValue("temporary-key");
    await wrapper.find(".jira-setup .jira-setup__file-row button").trigger("click");
    await flushPromises();
    await wrapper.findAll('.jira-setup input[type="password"]')[1]!.setValue("wrong-password");
    await wrapper
      .findAll(".jira-setup__actions button")
      .find((button) => button.text() === "Test connection")!
      .trigger("click");
    await flushPromises();

    const result = wrapper.get(".jira-setup__test-result");
    expect(result.attributes("role")).toBe("alert");
    expect(result.text()).toContain("Certificate password is invalid.");
    expect(result.text()).not.toContain("Error invoking remote method");
    expect(wrapper.find('.jira-setup input[type="password"][aria-invalid="true"]').exists()).toBe(true);
    expect(document.activeElement).toBe(result.element);
    expect(transport.saveJiraConnection).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  test("Save has its own pending state and performs one authoritative save without a second verify call", async () => {
    transport.listJiraConnections
      .mockReset()
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        {
          id: "jira-saved",
          label: "jira.example.com",
          deployment: "data-center",
          webUrl: "https://jira.example.com",
          apiBaseUrl: "https://gateway.example.com/prefix",
          verifiedIdentity: { displayName: "APIM User" },
        },
      ]);
    let resolveSave!: (value: { id: string }) => void;
    transport.saveJiraConnection.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
    );
    const wrapper = mount(JiraInboxPane, { props: { connectionsOnly: true }, attachTo: document.body });
    await flushPromises();
    await wrapper.get(".jira-settings-manager__heading button").trigger("click");
    await chooseCustomSelect(wrapper, ".jira-setup", "apim");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await wrapper.get('input[placeholder="https://jira.example.com"]').setValue("https://jira.example.com");
    await wrapper
      .get('input[placeholder="https://gateway.example.com/jira"]')
      .setValue("https://gateway.example.com/prefix");
    await wrapper.get('.jira-setup input[type="password"]').setValue("temporary-key");

    const saveButton = wrapper
      .findAll(".jira-setup__actions button")
      .find((button) => button.text() === "Save connection")!;
    await saveButton.trigger("click");
    expect(saveButton.text()).toBe("Save connection");
    expect(saveButton.attributes("aria-busy")).toBe("true");
    expect(
      wrapper
        .findAll(".jira-setup__actions button")
        .find((button) => button.text() === "Cancel")!
        .attributes("disabled"),
    ).toBeDefined();
    expect(transport.testJiraConnection).not.toHaveBeenCalled();
    expect(transport.verifyJiraConnection).not.toHaveBeenCalled();

    resolveSave({ id: "jira-saved" });
    await flushPromises();
    expect(wrapper.get(".jira-setup").text()).toContain("Saved and verified as APIM User");
    expect(transport.saveJiraConnection).toHaveBeenCalledOnce();
    expect(transport.verifyJiraConnection).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  test("canceling a pending test and reopening ignores the late result", async () => {
    transport.listJiraConnections.mockReset().mockResolvedValue([]);
    let resolveTest!: (value: { ok: true; identity: { displayName: string } }) => void;
    transport.testJiraConnection.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveTest = resolve;
      }),
    );
    const wrapper = mount(JiraInboxPane, { props: { connectionsOnly: true }, attachTo: document.body });
    await flushPromises();
    await wrapper.get(".jira-settings-manager__heading button").trigger("click");
    await chooseCustomSelect(wrapper, ".jira-setup", "apim");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await wrapper.get('input[placeholder="https://jira.example.com"]').setValue("https://jira.example.com");
    await wrapper
      .get('input[placeholder="https://gateway.example.com/jira"]')
      .setValue("https://gateway.example.com/prefix");
    await wrapper.get('.jira-setup input[type="password"]').setValue("temporary-key");
    await wrapper
      .findAll(".jira-setup__actions button")
      .find((button) => button.text() === "Test connection")!
      .trigger("click");
    expect(wrapper.get(".jira-setup__test-result").text()).toContain("Testing connection");
    await wrapper
      .findAll(".jira-setup__actions button")
      .find((button) => button.text() === "Cancel")!
      .trigger("click");
    expect(wrapper.find(".jira-setup").exists()).toBe(false);
    await wrapper.get(".jira-settings-manager__heading button").trigger("click");
    resolveTest({ ok: true, identity: { displayName: "Old test" } });
    await flushPromises();
    expect(wrapper.find(".jira-setup__test-result").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Old test");
    expect(transport.saveJiraConnection).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  test("loads a connection, searches, and fetches selected issue details", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();

    expect(transport.listJiraConnections).toHaveBeenCalledOnce();
    expect(wrapper.find(".jira-head .custom-select__value").text()).toContain("Engineering · Jira Data Center · PAT");
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenCalledWith({
      connectionId: "jira-1",
      jql: 'assignee = "alice" ORDER BY updated DESC',
      limit: 50,
      cacheOnly: true,
    });
    expect(wrapper.text()).toContain("ENG-1");

    await wrapper.find(".jira-issue").trigger("click");
    await flushPromises();
    expect(transport.getJiraIssue).toHaveBeenCalledWith({ connectionId: "jira-1", issueId: "1001", cacheOnly: true });
    expect(wrapper.text()).toContain("Login fails on refresh");
    expect(wrapper.text()).toContain("In Progress");
    const actionDetails = wrapper.get(".jira-detail-header__actions > details:last-child");
    const actionSummary = actionDetails.get("summary");
    await actionSummary.trigger("click");
    expect((actionDetails.element as HTMLDetailsElement).open).toBe(true);
    await actionSummary.trigger("keydown", { key: "Escape" });
    expect((actionDetails.element as HTMLDetailsElement).open).toBe(false);
    expect(document.activeElement).toBe(actionSummary.element);
    expect(actionSummary.attributes("title")).toContain("Copy the key or link");
    await actionSummary.trigger("click");
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect((actionDetails.element as HTMLDetailsElement).open).toBe(false);
    expect(wrapper.text()).not.toContain("No attachments on this issue.");
    await wrapper.find(".jira-detail__back").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Select an issue to view its details.");
    expect(wrapper.find(".jira-results").exists()).toBe(true);
    expect(transport.getJiraIssue).toHaveBeenCalledTimes(1);
  });

  test.each([
    { rich: true, label: "normalized rich description" },
    { rich: false, label: "legacy cached plain description" },
  ])("renders $label without interpreting legacy text as Markdown", async ({ rich }) => {
    transport.getJiraIssue.mockResolvedValue({
      ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
      summary: "Description rendering regression",
      description: "## Literal legacy heading\nLegacy **literal stars** and https://example.com/guide",
      ...(rich
        ? {
            descriptionMarkdown:
              "## Rich heading\n\nRich **emphasis** and https://example.com/guide\n\n- First item\n- Second item",
          }
        : {}),
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    try {
      await flushPromises();
      await wrapper.get("form.jira-search").trigger("submit");
      await flushPromises();
      await wrapper.get(".jira-issue").trigger("click");
      await flushPromises();
      const description = wrapper.get(".jira-description");
      expect(description.get("a").attributes("href")).toBe("https://example.com/guide");
      if (rich) {
        expect(description.get("h2").text()).toBe("Rich heading");
        expect(description.get("strong").text()).toBe("emphasis");
        expect(description.findAll("ul > li").map((item) => item.text())).toEqual(["First item", "Second item"]);
        expect(description.text()).not.toContain("Literal legacy heading");
      } else {
        expect(description.find("h2").exists()).toBe(false);
        expect(description.find("strong").exists()).toBe(false);
        expect(description.text()).toContain("## Literal legacy heading");
        expect(description.text()).toContain("**literal stars**");
      }
    } finally {
      wrapper.unmount();
    }
  });

  test("uses native titles only on icon-only actions and keeps no custom tooltip layer", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    try {
      await flushPromises();
      await wrapper.get("form.jira-search").trigger("submit");
      await flushPromises();
      await wrapper.get(".jira-issue").trigger("click");
      await flushPromises();
      expect(wrapper.find("[data-tooltip]").exists()).toBe(false);
      const actions = wrapper.findAll(
        ".jira-detail-header__actions button, .jira-detail-header__actions a, .jira-detail-header__actions summary",
      );
      expect(actions.length).toBeGreaterThanOrEqual(2);
      for (const action of actions) {
        const title = action.attributes("title");
        if (title) expect(title).not.toBe(action.text());
      }
      await wrapper.get(".jira-detail-header__actions summary").trigger("focusin");
      await flushPromises();
      expect(document.body.querySelector(".jira-action-tooltip")).toBeNull();
    } finally {
      wrapper.unmount();
    }
  });

  test("lists issue attachments and saves a selected attachment through the native save dialog", async () => {
    transport.getJiraIssue.mockResolvedValueOnce({
      ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
      summary: "Fix login",
      attachments: [
        { id: "7", fileName: "server log.txt", mediaType: "text/plain", sizeBytes: 2048 },
        { id: "large", fileName: "archive.zip", mediaType: "application/zip", sizeBytes: 12 * 1024 * 1024 },
      ],
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    await wrapper.find(".jira-issue").trigger("click");
    await flushPromises();
    expect(wrapper.find('[aria-label="Issue attachments"]').text()).toContain("server log.txt");
    expect(wrapper.find('[aria-label="Issue attachments"]').text()).toContain("2.0 KB");
    expect(wrapper.findAll('[aria-label="Issue attachments"] li button')[1]!.attributes("disabled")).toBeDefined();
    expect(wrapper.find('[aria-label="Issue attachments"]').text()).toContain("Download limit is 10 MiB.");
    await wrapper.find('[aria-label="Issue attachments"] li button').trigger("click");
    await flushPromises();
    expect(transport.saveJiraIssueAttachment).toHaveBeenCalledWith({
      connectionId: "jira-1",
      issueId: "1001",
      attachmentId: "7",
    });
    expect(wrapper.find('[aria-label="Issue attachments"]').text()).toContain("Saved.");
  });

  test("attachment download cancellation and errors are shown without exposing renderer file paths", async () => {
    transport.getJiraIssue.mockResolvedValueOnce({
      ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
      summary: "Fix login",
      attachments: [{ id: "8", fileName: "capture.png", mediaType: "image/png", sizeBytes: 10 }],
    });
    transport.saveJiraIssueAttachment.mockResolvedValueOnce({ saved: false });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    await wrapper.find(".jira-issue").trigger("click");
    await flushPromises();
    await wrapper.find('[aria-label="Issue attachments"] li button').trigger("click");
    await flushPromises();
    expect(wrapper.find('[aria-label="Issue attachments"]').text()).toContain("Save cancelled.");
    transport.saveJiraIssueAttachment.mockRejectedValueOnce(new Error("Download failed"));
    await wrapper.find('[aria-label="Issue attachments"] li button').trigger("click");
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toContain("Download failed");
    expect(wrapper.text()).not.toContain("C:/Downloads");
  });

  test("upload is an explicit native file-picker action, refreshes metadata, and reports completion", async () => {
    transport.getJiraIssue
      .mockResolvedValueOnce({
        ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
        summary: "Fix login",
        attachments: [],
      })
      .mockResolvedValueOnce({
        ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
        summary: "Fix login",
        attachments: [{ id: "9", fileName: "new.txt", mediaType: "text/plain", sizeBytes: 120 }],
      });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    await wrapper.find(".jira-issue").trigger("click");
    await flushPromises();
    const moreActions = wrapper.get(".jira-detail-header__actions > details:last-child");
    await moreActions.get("summary").trigger("click");
    await moreActions
      .findAll("[role=menuitem]")
      .find((item) => item.text() === "Add attachment")!
      .trigger("click");
    expect((moreActions.element as HTMLDetailsElement).open).toBe(false);
    await flushPromises();
    expect(transport.uploadJiraIssueAttachment).toHaveBeenCalledWith({ connectionId: "jira-1", issueId: "1001" });
    expect(transport.getJiraIssue).toHaveBeenCalledTimes(2);
    expect(wrapper.find(".jira-detail-header .jira-upload-status").text()).toContain("Attachment uploaded");
    expect(wrapper.find('[aria-label="Issue attachments"]').exists()).toBe(true);
    await wrapper.get('[aria-label="Issue attachments"] > summary').trigger("click");
    expect(wrapper.find('[aria-label="Issue attachments"]').text()).toContain("new.txt");
  });

  test("mobile session keeps attachment metadata but does not offer desktop file-dialog actions", async () => {
    mockStoreState.isMobileSession = true;
    transport.getJiraIssue.mockResolvedValueOnce({
      ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
      summary: "Fix login",
      attachments: [{ id: "7", fileName: "server log.txt", mediaType: "text/plain", sizeBytes: 12 }],
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    await wrapper.find(".jira-issue").trigger("click");
    await flushPromises();
    await wrapper.get('[aria-label="Issue attachments"] > summary').trigger("click");
    expect(wrapper.find('[aria-label="Issue attachments"]').text()).toContain("server log.txt");
    expect(wrapper.find(".jira-detail-readonly").text()).toContain("available in the desktop app");
    expect(wrapper.find('[aria-label="Issue attachments"] button').exists()).toBe(false);
  });

  test("short wide workspace panes compact board tools and can restore search controls on demand", async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
    let coarsePointer = true;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: ((query: string) => ({
        matches: query === "(pointer: coarse)" && coarsePointer,
        addEventListener: () => {},
        removeEventListener: () => {},
      })) as unknown as typeof window.matchMedia,
    });
    let bounds = { width: 770, height: 600 };
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList?.contains("jira-inbox")) {
        return {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          width: bounds.width,
          height: bounds.height,
          right: bounds.width,
          bottom: bounds.height,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return originalRect.call(this);
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    try {
      await flushPromises();
      await wrapper
        .findAll(".jira-view-tab")
        .find((tab) => tab.text() === "Board")!
        .trigger("click");
      await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
      expect(wrapper.get(".jira-inbox").classes()).toContain("jira-inbox--compact");
      expect(wrapper.find(".jira-head__actions").text()).toContain("Connection settings");
      expect(wrapper.find(".jira-head__actions").text()).not.toContain("Open search");
      expect(wrapper.find("form.jira-search").exists()).toBe(false);
      await wrapper
        .findAll(".jira-view-tab")
        .find((tab) => tab.text() === "Issues")!
        .trigger("click");
      await wrapper.find(".jira-head__actions button").trigger("click");
      await flushPromises();
      expect(wrapper.find("form.jira-search").exists()).toBe(true);
      coarsePointer = false;
      window.dispatchEvent(new Event("resize"));
      await flushPromises();
      expect(wrapper.get(".jira-inbox").classes()).not.toContain("jira-inbox--compact");
      bounds = { width: 842, height: 328 };
      window.dispatchEvent(new Event("resize"));
      await flushPromises();
      expect(wrapper.get(".jira-inbox").classes()).toContain("jira-inbox--compact");
      bounds = { width: 842, height: 800 };
      window.dispatchEvent(new Event("resize"));
      await flushPromises();
      expect(wrapper.get(".jira-inbox").classes()).not.toContain("jira-inbox--compact");
    } finally {
      wrapper.unmount();
      rectSpy.mockRestore();
      if (originalMatchMedia) Object.defineProperty(window, "matchMedia", originalMatchMedia);
      else delete (window as Partial<Window>).matchMedia;
    }
  });

  test("agent comment draft loads the issue and prefills the guarded composer without posting", async () => {
    transport.listJiraCommentDrafts.mockResolvedValueOnce([
      {
        id: "draft-1",
        ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
        body: "Please add a regression test.",
        sourceWorkspaceId: "ws-1",
        createdAt: "today",
      },
    ]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "ws-1" }, attachTo: document.body });
    await flushPromises();
    expect(wrapper.text()).toContain("Agent comment drafts (1)");
    expect(wrapper.text()).toContain("Payments");
    await wrapper.find(".jira-mcp-drafts__actions .button--ghost").trigger("click");
    await flushPromises();
    expect(
      (wrapper.find('textarea[placeholder="Write a comment… (Ctrl+Enter to send)"]').element as HTMLTextAreaElement)
        .value,
    ).toBe("Please add a regression test.");
    expect(wrapper.get(".jira-reason__text").text()).toBe("Review agent-proposed comment");
    expect(document.activeElement).toBe(
      wrapper.find('textarea[placeholder="Write a comment… (Ctrl+Enter to send)"]').element,
    );
    expect(transport.previewJiraWrite).toHaveBeenCalledTimes(1);
    expect(transport.previewJiraWrite).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "comment", body: "Please add a regression test." }),
    );
    expect(transport.executeJiraWrite).not.toHaveBeenCalled();
    const card = wrapper.get(".jira-comment-composer .jira-confirm");
    expect(card.text()).toContain("Agent-written comment, not yet sent");
    expect(card.get("pre").text()).toContain("Reviewed this change.");
    const sendButton = wrapper
      .findAll(".jira-comment-composer button[type=submit]")
      .find((button) => button.text().includes("Comment"))!;
    expect(sendButton.attributes("disabled")).toBeDefined();
    await card.findAll("button")[0]!.trigger("click");
    await flushPromises();
    expect(transport.executeJiraWrite).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  test("cancelling the agent draft review sends nothing and removes the card", async () => {
    transport.listJiraCommentDrafts.mockResolvedValueOnce([
      {
        id: "draft-1",
        ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
        body: "Please add a regression test.",
        sourceWorkspaceId: "ws-1",
        createdAt: "today",
      },
    ]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "ws-1" }, attachTo: document.body });
    await flushPromises();
    await wrapper.find(".jira-mcp-drafts__actions .button--ghost").trigger("click");
    await flushPromises();
    await wrapper.get(".jira-comment-composer .jira-confirm").findAll("button")[1]!.trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-comment-composer .jira-confirm").exists()).toBe(false);
    expect(transport.executeJiraWrite).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  test("agent comment draft clear requires the in-app confirmation and removes only the chosen draft", async () => {
    transport.listJiraCommentDrafts.mockResolvedValueOnce([
      {
        id: "draft-1",
        ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
        body: "Proposed change.",
        sourceWorkspaceId: "ws-1",
        createdAt: "today",
      },
    ]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "ws-1" } });
    await flushPromises();
    await wrapper.findAll(".jira-mcp-drafts__actions .button--ghost")[1]!.trigger("click");
    await flushPromises();
    expect(transport.confirmInApp).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Clear agent comment draft?", danger: true }),
    );
    expect(transport.deleteJiraCommentDraft).toHaveBeenCalledWith({ sourceWorkspaceId: "ws-1", draftId: "draft-1" });
    expect(wrapper.find(".jira-mcp-drafts").exists()).toBe(false);
  });

  test("personal preset delegates identity query to runtime and leaves raw currentUser JQL unchanged", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    const rawJql = "assignee = currentUser() ORDER BY updated DESC";
    await wrapper.find(".jira-search input").setValue(rawJql);
    await chooseView(wrapper, "My issues, including done");
    expect(transport.buildJiraOwnIssuesQuery).toHaveBeenCalledWith({ connectionId: "jira-1" });
    expect(transport.searchJiraIssues).toHaveBeenCalledWith({
      connectionId: "jira-1",
      jql: 'assignee = "alice" ORDER BY updated DESC',
      limit: 50,
      cacheOnly: true,
    });
    expect((wrapper.find(".jira-search input").element as HTMLInputElement).value).toBe(rawJql);
    expect(wrapper.text()).toContain("Showing issues for Alice");
  });

  test("My open issues uses the verified personal identity and excludes Done status without changing the JQL editor", async () => {
    transport.buildJiraOwnIssuesQuery.mockResolvedValueOnce({
      jql: '(statusCategory != Done) AND assignee = "alice"',
      identityLabel: "Alice",
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    const rawJql = (wrapper.find(".jira-search input").element as HTMLInputElement).value;
    await chooseView(wrapper, "Assigned to you, not done");
    expect(transport.buildJiraOwnIssuesQuery).toHaveBeenCalledWith({
      connectionId: "jira-1",
      baseJql: "statusCategory != Done",
    });
    expect(transport.searchJiraIssues).toHaveBeenCalledWith({
      connectionId: "jira-1",
      jql: '(statusCategory != Done) AND assignee = "alice"',
      limit: 50,
      cacheOnly: true,
    });
    expect((wrapper.find(".jira-search input").element as HTMLInputElement).value).toBe(rawJql);
  });

  test("opens a board filtered by the verified human identity, not the technical API account", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Board")!
      .trigger("click");
    await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
    await openToolbarMenuItem(wrapper, "Open My issues as a tab");
    expect(transport.buildJiraOwnIssuesQuery).toHaveBeenCalledWith({ connectionId: "jira-1" });
    expect(transport.getJiraBoardView.mock.lastCall?.[0]).toMatchObject({
      connectionId: "jira-1",
      boardId: 42,
      assignee: { kind: "user", id: "alice" },
    });
    expect(wrapper.get(".jira-view-tab--active").text()).toBe("Board");
  });
});
