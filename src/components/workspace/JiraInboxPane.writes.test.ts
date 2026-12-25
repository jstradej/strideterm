import { describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createRemoteTransport } from "../../transport.js";
import CustomSelect from "../common/CustomSelect.vue";
import {
  jiraConnectionMetadataSchema,
  jiraConnectionSaveSchema,
  jiraConnectionTestSchema,
  jiraWorkspaceIssueLinkSchema,
  jiraWriteExecuteSchema,
  jiraWritePreviewSchema,
} from "../../../electron/backend/ipc-schemas.js";
import JiraInboxPane from "./JiraInboxPane.vue";
import { transport, mockStoreState } from "../../../test/helpers/JiraInboxPane-mocks.js";
import {
  registerJiraInboxPaneHooks,
  showBoardView,
  branchPanel,
  chooseCustomSelect,
  customSelectProps,
  sendComment,
  COMMENT_BOX,
  expectEveryCallToMatch,
  openConnectionTab,
  openSettingsView,
  chooseView,
} from "../../../test/helpers/JiraInboxPane-harness.js";

vi.mock("../../stores/app.js", async () =>
  (await import("../../../test/helpers/JiraInboxPane-mocks.js")).mockAppStore(),
);

describe("JiraInboxPane", () => {
  registerJiraInboxPaneHooks();

  test("remote read-only transport keeps issue reads available and hides desktop mutations", async () => {
    const remoteApi = createRemoteTransport() as unknown as Record<string, unknown>;
    Object.assign(remoteApi, {
      listJiraConnections: transport.listJiraConnections,
      searchJiraBoards: vi
        .fn()
        .mockResolvedValue({ boards: [{ id: 42, name: "Engineering board", type: "scrum" }], hasMore: false }),
      listJiraQueries: transport.listJiraQueries,
      searchJiraIssues: transport.searchJiraIssues,
      getJiraIssue: transport.getJiraIssue,
      listJiraComments: transport.listJiraComments,
    });
    for (const method of ["previewJiraWrite", "executeJiraWrite", "listJiraTransitions"]) delete remoteApi[method];
    mockStoreState.transportApi = remoteApi;
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    mockStoreState.transportApi = null;
    await flushPromises();
    await showBoardView(wrapper);
    await wrapper.find(".jira-board-controls > label").trigger("click");
    await flushPromises();
    expect(transport.listJiraConnections).toHaveBeenCalledOnce();
    expect(remoteApi.searchJiraBoards).toHaveBeenCalledWith({ connectionId: "jira-1", limit: 50 });
    expect(transport.listJiraQueries).toHaveBeenCalledWith("jira-1");
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Issues")!
      .trigger("click");

    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenCalled();
    await wrapper.find(".jira-issue").trigger("click");
    await flushPromises();
    expect(transport.getJiraIssue).toHaveBeenCalled();
    expect(transport.listJiraComments).toHaveBeenCalled();

    expect(wrapper.find(".jira-connection-form").exists()).toBe(false);
    expect(wrapper.find(".jira-write").exists()).toBe(false);
    expect(wrapper.find(".jira-comment-composer").exists()).toBe(false);
    expect(wrapper.find(".jira-status-menu").exists()).toBe(false);
    expect(wrapper.find(".jira-assign-menu").exists()).toBe(false);
    expect(branchPanel(wrapper).exists()).toBe(false);
    expect(wrapper.findAll(".jira-detail-readonly")).toHaveLength(1);
    expect(wrapper.text()).toContain("Read-only here.");
    expect(wrapper.text()).toContain("Start development");
    expect(wrapper.text()).not.toContain("Starting development from Jira is available in the desktop app.");
    expect(
      wrapper.findAll(".jira-views-menu__panel [role=menuitem]").some((item) => item.text().startsWith("My issues")),
    ).toBe(true);
    expect(wrapper.find('input[inputmode="numeric"]').exists()).toBe(false);
    expect(remoteApi.executeJiraWrite).toBeUndefined();
    expect(remoteApi.saveJiraConnection).toBeUndefined();
    expect(remoteApi.getJiraSavedFilter).toBeUndefined();
    expect(remoteApi.listJiraFavoriteFilters).toBeUndefined();
    expect(remoteApi.getJiraRepoBindingPreference).toBeUndefined();
  });

  test("remote transport with write methods offers issue writes and keeps attachments desktop-only", async () => {
    const remoteApi = createRemoteTransport() as unknown as Record<string, unknown>;
    Object.assign(remoteApi, {
      listJiraConnections: transport.listJiraConnections,
      searchJiraBoards: vi
        .fn()
        .mockResolvedValue({ boards: [{ id: 42, name: "Engineering board", type: "scrum" }], hasMore: false }),
      listJiraQueries: transport.listJiraQueries,
      searchJiraIssues: transport.searchJiraIssues,
      getJiraIssue: transport.getJiraIssue,
      listJiraComments: transport.listJiraComments,
      listJiraTransitions: vi.fn().mockResolvedValue([]),
      previewJiraWrite: vi.fn(),
      executeJiraWrite: vi.fn(),
    });
    mockStoreState.transportApi = remoteApi;
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    mockStoreState.transportApi = null;
    await flushPromises();
    await showBoardView(wrapper);
    await wrapper.find(".jira-board-controls > label").trigger("click");
    await flushPromises();
    expect(transport.listJiraConnections).toHaveBeenCalledOnce();
    expect(remoteApi.searchJiraBoards).toHaveBeenCalledWith({ connectionId: "jira-1", limit: 50 });
    expect(transport.listJiraQueries).toHaveBeenCalledWith("jira-1");
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Issues")!
      .trigger("click");

    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenCalled();
    await wrapper.find(".jira-issue").trigger("click");
    await flushPromises();
    expect(transport.getJiraIssue).toHaveBeenCalled();
    expect(transport.listJiraComments).toHaveBeenCalled();

    expect(wrapper.find(".jira-connection-form").exists()).toBe(false);
    expect(wrapper.find(".jira-status-menu").exists()).toBe(true);
    expect(wrapper.find(".jira-assign-menu").exists()).toBe(true);
    expect(wrapper.find(".jira-write-details").exists()).toBe(true);
    expect(wrapper.text()).toContain("Comment");
    expect(wrapper.text()).not.toContain("Add attachment");
    expect(wrapper.text()).toContain("Attachments are available in the desktop app.");
    expect(wrapper.text()).not.toContain("Read-only here.");
    expect(remoteApi.uploadJiraIssueAttachment).toBeUndefined();
    expect(remoteApi.saveJiraIssueAttachment).toBeUndefined();
    expect(remoteApi.saveJiraConnection).toBeUndefined();
  });

  test("pages sprint metadata separately and loads paged issues for the selected sprint", async () => {
    transport.listJiraBoards.mockResolvedValue([{ id: 42, name: "Engineering board", type: "scrum" }]);
    transport.getJiraBoardView
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        boardId: 42,
        mode: "issues",
        issues: [],
      })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        boardId: 42,
        mode: "sprints",
        issues: [],
        sprints: [{ id: 10, name: "Sprint 10", state: "closed" }],
        sprintsHasMore: true,
        sprintsNextCursor: "sprint-page-2",
        capabilities: { configuration: "available", issues: "available", backlog: "unknown", sprints: "available" },
      })
      .mockResolvedValueOnce({
        boardId: 42,
        mode: "sprints",
        sprintId: 10,
        columns: [{ name: "Active", statuses: [{ id: "open", name: "Open" }] }],
        issues: [
          {
            ref: { provider: "jira", connectionId: "jira-1", issueId: "1010", issueKey: "ENG-10" },
            summary: "First sprint issue",
            status: "Open",
          },
        ],
        hasMore: true,
        nextCursor: "issue-page-2",
        truncated: true,
        capabilities: { configuration: "available", issues: "available", backlog: "unknown", sprints: "available" },
      })
      .mockResolvedValueOnce({
        boardId: 42,
        mode: "sprints",
        sprints: [{ id: 9, name: "Sprint 9", state: "closed" }],
        sprintsHasMore: false,
      })
      .mockResolvedValueOnce({
        boardId: 42,
        mode: "sprints",
        sprintId: 10,
        cursor: "issue-page-2",
        issues: [
          {
            ref: { provider: "jira", connectionId: "jira-1", issueId: "1011", issueKey: "ENG-11" },
            summary: "Second sprint issue",
            status: "Done",
          },
        ],
        hasMore: false,
        truncated: false,
      });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Board")!
      .trigger("click");
    await chooseCustomSelect(wrapper, ".jira-board-controls", 42, 0);
    await chooseCustomSelect(wrapper, ".jira-board-controls", "sprints", 1);
    expect(wrapper.text()).toContain("No active sprint is available on this board.");
    await chooseCustomSelect(wrapper, ".jira-board-controls", 10, 2);
    await flushPromises();

    expect(transport.getJiraBoardView).toHaveBeenLastCalledWith({
      connectionId: "jira-1",
      boardId: 42,
      mode: "sprints",
      sprintId: 10,
    });
    expect(wrapper.text()).toContain("First sprint issue");
    expect(
      wrapper.findAll(".jira-board-column .jira-board-issue").some((button) => button.text().includes("ENG-10")),
    ).toBe(true);
    expect(wrapper.text()).not.toContain("Configuration: available");
    expect(wrapper.text()).toContain("Showing the first page of this sprint");

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Load more")!
      .trigger("click");
    await flushPromises();
    expect(transport.getJiraBoardView).toHaveBeenLastCalledWith({
      connectionId: "jira-1",
      boardId: 42,
      mode: "sprints",
      cursor: "sprint-page-2",
    });
    expect(
      customSelectProps(wrapper.get(".jira-board-options").findAllComponents(CustomSelect)[1]!).options.map(
        (option) => option.label,
      ),
    ).toContain("Sprint 9 · closed");

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Load more sprint issues")!
      .trigger("click");
    await flushPromises();
    expect(transport.getJiraBoardView).toHaveBeenLastCalledWith({
      connectionId: "jira-1",
      boardId: 42,
      mode: "sprints",
      sprintId: 10,
      cursor: "issue-page-2",
    });
    expect(wrapper.text()).toContain("Second sprint issue");
    expect(wrapper.text()).not.toContain("Showing the first page of this sprint");
  });

  test("shows permission-denied sprint capability and surfaces sprint issue errors", async () => {
    transport.listJiraBoards.mockResolvedValue([{ id: 42, name: "Engineering board", type: "scrum" }]);
    transport.getJiraBoardView
      .mockResolvedValueOnce({
        boardId: 42,
        mode: "sprints",
        issues: [],
        sprints: [{ id: 10, name: "Sprint 10", state: "active" }],
      })
      .mockResolvedValueOnce({
        boardId: 42,
        mode: "sprints",
        issues: [],
        sprints: [{ id: 10, name: "Sprint 10", state: "active" }],
        capabilities: {
          configuration: "permission-denied",
          issues: "permission-denied",
          backlog: "unknown",
          sprints: "permission-denied",
        },
      })
      .mockRejectedValueOnce(new Error("Jira denied access to sprint issues"));
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Board")!
      .trigger("click");
    await chooseCustomSelect(wrapper, ".jira-board-controls", 42, 0);
    await flushPromises();
    // A scrum board opens on its active sprint without choosing the view or the sprint first.
    expect(transport.getJiraBoardView).toHaveBeenNthCalledWith(1, expect.objectContaining({ mode: "sprints" }));
    expect(transport.getJiraBoardView).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: "sprints", sprintId: 10 }),
    );
    expect(wrapper.text()).toContain("did not allow this account to read the board’s configuration, issues, sprints");
    expect(wrapper.text()).not.toContain("Sprints: permission-denied");
    expect(wrapper.text()).toContain("Jira denied access to sprint issues");
  });

  test("loads saved queries and comments and shows a refused comment beside the composer without losing it", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    expect(transport.listJiraQueries).toHaveBeenCalledWith("jira-1");
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    await wrapper.find(".jira-issue").trigger("click");
    await flushPromises();
    expect(transport.listJiraComments).toHaveBeenCalledOnce();
    expect(wrapper.text()).toContain("Reviewed");
    await wrapper
      .findAll(".jira-comments button")
      .find((button) => button.text() === "Refresh comments")!
      .trigger("click");
    await flushPromises();
    expect(transport.listJiraComments).toHaveBeenCalledTimes(2);
    transport.previewJiraWrite.mockResolvedValueOnce({
      token: "stale",
      intent: "Share reviewed findings",
      preview: "Exact preview",
      account: { displayName: "Build Bot", purpose: "technical" },
    });
    transport.executeJiraWrite.mockResolvedValueOnce({
      ok: false,
      error: { code: "unknown", message: "Preparation expired; preview the action again.", status: "failed" },
    });
    await sendComment(wrapper, "Reviewed this change.");
    expect(wrapper.get(".jira-comment-composer [role=alert]").text()).toContain("Preparation expired");
    expect(wrapper.get(COMMENT_BOX).element).toHaveProperty("value", "Reviewed this change.");
  });

  test("supports multi-issue workspace links and the same issue in multiple profile workspaces", async () => {
    const ref = { provider: "jira" as const, connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" };
    const state = mockStoreState.payload as { appState: { workspaces: Array<Record<string, unknown>> } };
    state.appState.workspaces.splice(
      0,
      1,
      {
        id: "ws-1",
        name: "Payments",
        profileId: "default",
        workItems: [
          { ref, summary: "Fix login", status: "Open" },
          {
            ref: { provider: "jira", connectionId: "deleted-connection", issueId: "2002", issueKey: "ENG-2" },
            summary: "Historical",
            status: "Closed",
          },
        ],
      },
      { id: "ws-2", name: "Platform", profileId: "default", workItems: [] },
      { id: "ws-foreign", name: "Other profile", profileId: "other", workItems: [] },
    );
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
      .find((item) => item.text() === "Link workspace…")!
      .trigger("click");
    expect(customSelectProps(wrapper.find(".jira-workspace-links").findComponent(CustomSelect)).options).toEqual([
      { value: "ws-2", label: "Platform" },
    ]);
    expect(wrapper.findAll(".jira-workspace-links > p").map((node) => node.text())).toContain("Payments Unlink");
    await chooseCustomSelect(wrapper, ".jira-workspace-links", "ws-2");
    await wrapper
      .findAll(".jira-workspace-links button")
      .find((button) => button.text() === "Link issue")!
      .trigger("click");
    await flushPromises();
    const targetWorkspace = state.appState.workspaces.find((workspace) => workspace.id === "ws-2")!;
    targetWorkspace.workItems = [{ ref, summary: "Fix login", status: "Open" }];
    await flushPromises();
    expect(wrapper.findAll(".jira-workspace-links > p")).toHaveLength(2);
    expect(transport.attachJiraIssueToWorkspace).toHaveBeenCalledWith({
      workspaceId: "ws-2",
      ref: expect.objectContaining({ connectionId: "jira-1", issueId: "1001" }),
    });
    await wrapper
      .findAll(".jira-workspace-links button")
      .find((button) => button.text() === "Unlink")!
      .trigger("click");
    await flushPromises();
    expect(transport.detachJiraIssueFromWorkspace).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      ref: expect.objectContaining({ connectionId: "jira-1", issueId: "1001" }),
    });
    expectEveryCallToMatch(jiraWorkspaceIssueLinkSchema, transport.attachJiraIssueToWorkspace);
    expectEveryCallToMatch(jiraWorkspaceIssueLinkSchema, transport.detachJiraIssueFromWorkspace);
  });

  test("Cloud onboarding asks for the site, email and an API token and saves exactly that", async () => {
    transport.listJiraConnections.mockResolvedValueOnce([]);
    transport.saveJiraConnection.mockResolvedValueOnce({ ok: true, connection: { id: "cloud-1" } });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-setup", "cloud");
    expect(wrapper.text()).toContain("API token you create yourself");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await flushPromises();
    const site = wrapper.get('input[placeholder="https://your-site.atlassian.net"]');
    expect(document.activeElement).toBe(site.element);
    expect(wrapper.find("input[type=email]").attributes("placeholder")).toBe("me@example.com");
    expect(wrapper.findAll(".jira-setup input[type=password]")).toHaveLength(1);
    expect(wrapper.text()).not.toContain("Continue with Atlassian");

    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    expect(wrapper.text()).toContain("Enter your Jira site address");
    expect(transport.saveJiraConnection).not.toHaveBeenCalled();

    await site.setValue("https://example.atlassian.net");
    await wrapper.get(".jira-setup input[type=email]").setValue("not-an-email");
    await wrapper.get(".jira-setup input[type=password]").setValue("api-token-value");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    expect(wrapper.text()).toContain("Enter the email address of your Atlassian account.");
    expect(transport.saveJiraConnection).not.toHaveBeenCalled();

    await wrapper.get(".jira-setup input[type=email]").setValue("me@example.com");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await flushPromises();
    expect(transport.saveJiraConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        label: "example.atlassian.net",
        deployment: "cloud",
        webUrl: "https://example.atlassian.net",
        apiBaseUrl: "https://example.atlassian.net",
        email: "me@example.com",
        apiToken: "api-token-value",
      }),
    );
    expect(jiraConnectionSaveSchema.safeParse(transport.saveJiraConnection.mock.calls[0]?.[0]).success).toBe(true);
    expect(wrapper.text()).toContain("Jira connection verified");
  });

  test("Cloud setup tests the draft with the real schema and links to the API token page", async () => {
    transport.listJiraConnections.mockResolvedValueOnce([]);
    transport.testJiraConnection.mockResolvedValueOnce({ ok: true, identity: { displayName: "Me" } });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-setup", "cloud");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await flushPromises();
    await wrapper.get('input[placeholder="https://your-site.atlassian.net"]').setValue("https://example.atlassian.net");
    await wrapper.get(".jira-setup input[type=email]").setValue("me@example.com");
    await wrapper.get(".jira-setup input[type=password]").setValue("api-token-value");
    await wrapper.get(".jira-setup__actions button.button--ghost").trigger("click");
    await flushPromises();
    expect(wrapper.get(".jira-setup__test-result").text()).toContain("Connection test passed");
    expect(transport.testJiraConnection).toHaveBeenCalledWith(
      expect.objectContaining({ deployment: "cloud", email: "me@example.com", apiToken: "api-token-value" }),
    );
    expect(jiraConnectionTestSchema.safeParse(transport.testJiraConnection.mock.calls[0]?.[0]).success).toBe(true);
    expect(transport.saveJiraConnection).not.toHaveBeenCalled();

    await wrapper
      .findAll(".jira-setup a")
      .find((link) => link.text() === "Create an API token")!
      .trigger("click");
    expect(transport.openExternal).toHaveBeenCalledWith("https://id.atlassian.com/manage-profile/security/api-tokens");
  });

  test("a Cloud connection is edited through the same form, keeping the saved token when left blank", async () => {
    transport.listJiraConnections.mockResolvedValue([
      {
        id: "cloud-1",
        label: "Cloud site",
        deployment: "cloud",
        webUrl: "https://example.atlassian.net",
        apiBaseUrl: "https://example.atlassian.net",
        auth: { kind: "cloud-api-token", email: "me@example.com" },
        verifiedIdentity: { displayName: "Me" },
      },
    ]);
    transport.saveJiraConnection.mockResolvedValueOnce({ ok: true, connection: { id: "cloud-1" } });
    const wrapper = mount(JiraInboxPane, { props: { connectionsOnly: true }, attachTo: document.body });
    await flushPromises();
    expect(wrapper.get(".jira-settings-manager").text()).toContain("Jira Cloud · API token");
    await openConnectionTab(wrapper);
    await flushPromises();
    expect(wrapper.get(".jira-connection-edit-card__tab--active").text()).toBe("Connection");
    expect((wrapper.get(".jira-setup input[type=email]").element as HTMLInputElement).value).toBe("me@example.com");
    expect(wrapper.get(".jira-setup input[type=password]").attributes("placeholder")).toBe(
      "Leave blank to keep the saved token",
    );
    await wrapper
      .findAll(".jira-setup__actions button")
      .find((button) => button.text() === "Save connection")!
      .trigger("click");
    await flushPromises();
    expect(transport.saveJiraConnection).toHaveBeenCalledWith(
      expect.objectContaining({ id: "cloud-1", deployment: "cloud", email: "me@example.com", apiToken: "" }),
    );
    expect(jiraConnectionSaveSchema.safeParse(transport.saveJiraConnection.mock.calls[0]?.[0]).success).toBe(true);
  });

  test("a failed Cloud save is shown in the form and keeps the typed details", async () => {
    transport.listJiraConnections.mockResolvedValueOnce([]);
    transport.saveJiraConnection.mockRejectedValueOnce(new Error("Jira rejected the email or API token."));
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-setup", "cloud");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await flushPromises();
    await wrapper.get('input[placeholder="https://your-site.atlassian.net"]').setValue("https://example.atlassian.net");
    await wrapper.get(".jira-setup input[type=email]").setValue("me@example.com");
    await wrapper.get(".jira-setup input[type=password]").setValue("api-token-value");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await flushPromises();
    expect(wrapper.get(".jira-setup__test-result").text()).toContain("Jira rejected the email or API token.");
    expect((wrapper.get(".jira-setup input[type=email]").element as HTMLInputElement).value).toBe("me@example.com");
  });

  test("a credential shortcut opens the selected connection on its credentials tab", async () => {
    const wrapper = mount(JiraInboxPane, { props: { connectionsOnly: true, editConnectionId: "jira-1" } });
    await flushPromises();
    expect(wrapper.get(".jira-connection-edit-card__tab--active").text()).toBe("Connection");
    expect(wrapper.get(".jira-connection-edit-card").text()).toContain("Save connection");
    expect(transport.saveJiraConnection).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  test("switching Jira editors protects the current draft and shows only one save action", async () => {
    const wrapper = mount(JiraInboxPane, { props: { connectionsOnly: true } });
    await flushPromises();
    await wrapper.get(".jira-connection-status__link").trigger("click");
    await wrapper.get(".jira-settings-manager__actions button").trigger("click");
    expect(wrapper.find(".jira-identity").exists()).toBe(false);
    const label = wrapper.get(".jira-connection-edit input");
    await label.setValue("Unsaved Jira");
    const credentials = wrapper.findAll(".jira-connection-edit-card__tab").find((tab) => tab.text() === "Connection")!;
    transport.confirmInApp.mockResolvedValueOnce(false);
    await credentials.trigger("click");
    await flushPromises();
    expect((wrapper.get(".jira-connection-edit input").element as HTMLInputElement).value).toBe("Unsaved Jira");
    await credentials.trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-connection-edit").exists()).toBe(false);
    expect(wrapper.get(".jira-connection-edit-card").text()).toContain("Save connection");
    expect(transport.updateJiraConnectionMetadata).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  test("edits Jira metadata without asking for or changing the credential", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await openSettingsView(wrapper);
    const dispatch = vi.spyOn(window, "dispatchEvent");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Edit")!
      .trigger("click");
    await wrapper.find(".jira-connection-edit input").setValue("Build Jira");
    await chooseCustomSelect(wrapper, ".jira-connection-edit", "technical");
    await wrapper.find('[aria-label="Link issue keys to this connection"]').setValue("app, OPS, app");
    await wrapper
      .findAll(".jira-connection-edit button")
      .find((button) => button.text() === "Save details")!
      .trigger("click");
    await flushPromises();
    expect(transport.updateJiraConnectionMetadata).toHaveBeenCalledWith({
      connectionId: "jira-1",
      label: "Build Jira",
      accountPurpose: "technical",
      issueKeyPrefixes: ["APP", "OPS"],
      defaultJql: "",
      projectKeys: [],
      // A connection saved before the 15-minute floor is offered at the floor, never sent below it.
      pollSeconds: 900,
    });
    expectEveryCallToMatch(jiraConnectionMetadataSchema, transport.updateJiraConnectionMetadata);
    expect(transport.saveJiraConnection).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "strideterm:jira-link-routes-changed" }));
  });

  test("connection create and delete invalidate mounted Jira link routes", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    await openSettingsView(wrapper);
    const dispatch = vi.spyOn(window, "dispatchEvent");
    await wrapper.get(".jira-settings-manager__heading button").trigger("click");
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-setup", "pat");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await flushPromises();
    const formFields = wrapper.findAll(".jira-setup input");
    await formFields[0].setValue("https://new.example");
    await formFields[1].setValue("https://new.example/jira");
    await formFields[2].setValue("pat");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await flushPromises();
    expect(transport.saveJiraConnection).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "strideterm:jira-link-routes-changed" }));
    dispatch.mockClear();
    await wrapper.get(".jira-setup__actions button").trigger("click");
    await flushPromises();
    await wrapper
      .findAll(".jira-settings-manager__actions button")
      .find((button) => button.text() === "Disconnect")!
      .trigger("click");
    await flushPromises();
    expect(transport.deleteJiraConnection).toHaveBeenCalledWith("jira-1");
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "strideterm:jira-link-routes-changed" }));
    expect(transport.confirmInApp).toHaveBeenCalledWith(
      expect.objectContaining({ confirmLabel: "Disconnect", danger: true }),
    );
    wrapper.unmount();
  });

  test("all connections performs only text search and labels the source connection", async () => {
    transport.listJiraConnections.mockResolvedValue([
      { id: "jira-1", label: "Engineering", deployment: "cloud", webUrl: "https://one.example" },
      { id: "jira-2", label: "Operations", deployment: "cloud", webUrl: "https://two.example" },
    ]);
    transport.searchJiraIssues.mockImplementation(async ({ connectionId }: { connectionId: string }) => [
      {
        ref: { provider: "jira", connectionId, issueId: "100", issueKey: "OPS-1" },
        summary: "Shared phrase",
      },
    ]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    transport.searchJiraIssues.mockClear();
    await chooseCustomSelect(wrapper, ".jira-head", "__all__");
    await wrapper.find('input[placeholder="Search issue text"]').setValue('release "candidate"');
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenCalledTimes(2);
    expect(transport.searchJiraIssues).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "jira-1",
        jql: 'text ~ "release" AND text ~ "candidate" ORDER BY updated DESC',
      }),
    );
    expect(wrapper.text()).toContain("Source: Engineering");
    expect(wrapper.text()).toContain("Source: Operations");
    expect(wrapper.findAll(".jira-issue")).toHaveLength(2);
    expect(wrapper.find("input[placeholder*='currentUser']").exists()).toBe(false);
    await wrapper.findAll(".jira-issue")[1].trigger("click");
    await flushPromises();
    expect(transport.getJiraIssue).toHaveBeenCalledWith({ connectionId: "jira-2", issueId: "100", cacheOnly: true });
  });

  test("all connections My issues builds a separate verified identity query per connection", async () => {
    transport.listJiraConnections.mockResolvedValue([
      {
        id: "jira-1",
        label: "Engineering",
        deployment: "cloud",
        webUrl: "https://one.example",
        ownIdentity: { displayName: "Alice" },
      },
      {
        id: "jira-2",
        label: "Operations",
        deployment: "cloud",
        webUrl: "https://two.example",
        ownIdentity: { displayName: "Bob" },
      },
    ]);
    transport.buildJiraOwnIssuesQuery.mockImplementation(async ({ connectionId }: { connectionId: string }) => ({
      jql: `assignee = "${connectionId}"`,
      identityLabel: connectionId,
    }));
    transport.searchJiraIssues.mockImplementation(async ({ connectionId }: { connectionId: string }) => [
      {
        ref: { provider: "jira", connectionId, issueId: connectionId, issueKey: `${connectionId}-1` },
        summary: "Assigned issue",
      },
    ]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    transport.searchJiraIssues.mockClear();
    transport.buildJiraOwnIssuesQuery.mockClear();
    await chooseCustomSelect(wrapper, ".jira-head", "__all__");
    await chooseView(wrapper, "My issues, including done");
    expect(transport.buildJiraOwnIssuesQuery).toHaveBeenCalledTimes(2);
    expect(transport.searchJiraIssues).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain("Source: Engineering · jira-1");
    expect(wrapper.text()).toContain("Source: Operations · jira-2");
  });

  test("aggregated My open issues pages each connection independently", async () => {
    transport.listJiraConnections.mockResolvedValue([
      {
        id: "jira-1",
        label: "Engineering",
        deployment: "cloud",
        webUrl: "https://one.example",
        ownIdentity: { displayName: "Alice" },
      },
      {
        id: "jira-2",
        label: "Operations",
        deployment: "cloud",
        webUrl: "https://two.example",
        ownIdentity: { displayName: "Bob" },
      },
    ]);
    transport.buildJiraOwnIssuesQuery.mockImplementation(
      async ({ connectionId, baseJql }: { connectionId: string; baseJql?: string }) => ({
        jql: `(${baseJql}) AND assignee = "${connectionId}"`,
        identityLabel: connectionId,
      }),
    );
    transport.searchJiraIssues.mockImplementation(
      async ({ connectionId, cursor }: { connectionId: string; cursor?: string }) => {
        if (!cursor)
          return {
            issues: [
              {
                ref: { provider: "jira", connectionId, issueId: `${connectionId}-1`, issueKey: `${connectionId}-1` },
                summary: "First",
              },
            ],
            hasMore: true,
            nextCursor: `${connectionId}-next`,
          };
        return {
          issues: [
            {
              ref: { provider: "jira", connectionId, issueId: `${connectionId}-2`, issueKey: `${connectionId}-2` },
              summary: "Second",
            },
          ],
          hasMore: false,
        };
      },
    );
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-head", "__all__");
    await chooseView(wrapper, "Assigned to you, not done");
    expect(transport.buildJiraOwnIssuesQuery).toHaveBeenCalledWith({
      connectionId: "jira-1",
      baseJql: "statusCategory != Done",
    });
    expect(wrapper.text()).toContain("Showing up to 50 issues per connection. Load more results to continue.");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Load more results")!
      .trigger("click");
    await flushPromises();
    expect(transport.searchJiraIssues).toHaveBeenCalledWith({
      connectionId: "jira-1",
      jql: '(statusCategory != Done) AND assignee = "jira-1"',
      limit: 50,
      cursor: "jira-1-next",
    });
    expect(wrapper.text()).toContain("jira-1-2");
    expect(wrapper.text()).toContain("jira-2-2");
    expect(wrapper.text()).not.toContain("Showing up to 50 issues per connection");
  });

  test("all connections reports the failing source by name and keeps successful source results", async () => {
    transport.listJiraConnections.mockResolvedValue([
      { id: "jira-1", label: "Engineering", deployment: "cloud", webUrl: "https://one.example" },
      { id: "jira-2", label: "Operations", deployment: "cloud", webUrl: "https://two.example" },
    ]);
    transport.searchJiraIssues.mockImplementation(async ({ connectionId }: { connectionId: string }) => {
      if (connectionId === "jira-2") throw new Error("offline");
      return [{ ref: { provider: "jira", connectionId, issueId: "100", issueKey: "OPS-1" }, summary: "Available" }];
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-head", "__all__");
    await wrapper.find('input[placeholder="Search issue text"]').setValue("deploy");
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    expect(wrapper.text()).toContain("Could not search Operations (offline)");
    expect(wrapper.text()).toContain("Source: Engineering");
    expect(wrapper.findAll(".jira-issue")).toHaveLength(1);
  });

  test("all connections bounds parallel Jira queries", async () => {
    transport.listJiraConnections.mockResolvedValue(
      Array.from({ length: 10 }, (_, index) => ({
        id: `jira-${index}`,
        label: `Connection ${index}`,
        deployment: "cloud",
        webUrl: `https://${index}.example`,
      })),
    );
    let active = 0;
    let maxActive = 0;
    // Only the all-connections search is bounded; the mount's own cached "My issues" read can still be in
    // flight on a slow machine and must not count towards the limit.
    transport.searchJiraIssues.mockImplementation(
      async ({ connectionId, jql }: { connectionId: string; jql: string }) => {
        const counted = jql.includes('"parallel"');
        if (counted) {
          active++;
          maxActive = Math.max(maxActive, active);
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (counted) active--;
        return [{ ref: { provider: "jira", connectionId, issueId: connectionId, issueKey: "OPS-1" }, summary: "Row" }];
      },
    );
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    transport.searchJiraIssues.mockClear();
    await chooseCustomSelect(wrapper, ".jira-head", "__all__");
    await wrapper.find('input[placeholder="Search issue text"]').setValue("parallel");
    await wrapper.find("form.jira-search").trigger("submit");
    await vi.waitFor(() => expect(transport.searchJiraIssues).toHaveBeenCalledTimes(10));
    expect(transport.searchJiraIssues).toHaveBeenCalledTimes(10);
    expect(maxActive).toBeLessThanOrEqual(4);
  });

  test("executes the selected Jira-owned favorite filter without rewriting its currentUser JQL", async () => {
    transport.getJiraSavedFilter.mockResolvedValue({
      id: "20",
      name: "Assigned to me",
      jql: "assignee = currentUser() ORDER BY updated DESC",
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await chooseView(wrapper, "Assigned to me");
    expect(transport.getJiraSavedFilter).toHaveBeenCalledWith({ connectionId: "jira-1", filterId: "20" });
    expect(transport.searchJiraIssues).toHaveBeenCalledWith({
      connectionId: "jira-1",
      jql: "assignee = currentUser() ORDER BY updated DESC",
      limit: 50,
      cacheOnly: true,
    });
    expect(wrapper.text()).toContain("These results are for the shared API account, not for you.");
  });

  test("loads a non-favorite saved filter by validated ID on the selected Jira connection", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper.find('input[inputmode="numeric"]').setValue("99");
    await wrapper.get("form.jira-filter-by-id").trigger("submit");
    await flushPromises();
    expect(transport.getJiraSavedFilter).toHaveBeenCalledWith({ connectionId: "jira-1", filterId: "99" });
    expect(transport.searchJiraIssues).toHaveBeenCalledWith({
      connectionId: "jira-1",
      jql: "project = APP AND assignee = currentUser()",
      limit: 50,
      cacheOnly: true,
    });
  });

  test("the status pill is a menu of transitions; one inline Confirm sends the transition with its required fields", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    await wrapper.find(".jira-issue").trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-write-card").exists()).toBe(false);
    expect(wrapper.get(".jira-status-menu > summary").text()).toBe("In Progress");
    await wrapper.get(".jira-status-menu > summary").trigger("click");
    await flushPromises();
    expect(transport.listJiraTransitions).toHaveBeenCalledWith({ ref: expect.objectContaining({ issueKey: "ENG-1" }) });
    await wrapper
      .findAll(".jira-status-menu [role=menuitem]")
      .find((item) => item.text().includes("In Progress"))!
      .trigger("click");
    await flushPromises();
    const card = wrapper.get(".jira-write-card");
    expect(card.get(".jira-write-card__question").text()).toBe("ENG-1 → In Progress?");
    expect(card.get(".jira-reason__summary").text()).toContain("Move ENG-1 to In Progress");
    expect(card.find(".jira-reason__editor").exists()).toBe(false);
    expect(card.text()).toContain("Sent to Jira as Build Bot (technical account)");
    expect(card.get("button.jira-write-card__confirm").attributes("disabled")).toBeDefined();
    expect(document.activeElement).toBe(card.get("input").element);
    await card.get("input[required]").setValue("Validated acceptance criteria");
    expect(card.get("button.jira-write-card__confirm").attributes("disabled")).toBeUndefined();
    transport.previewJiraWrite.mockResolvedValueOnce({
      token: "transition-token",
      intent: "Move ENG-1 to In Progress",
      preview: "In Progress with required fields",
      account: { displayName: "Build Bot", purpose: "technical" },
    });
    await card.get("button.jira-write-card__confirm").trigger("click");
    await flushPromises();
    expect(transport.previewJiraWrite).toHaveBeenCalledWith(
      expect.objectContaining({ action: "transition", transitionId: "31", intent: "Move ENG-1 to In Progress" }),
    );
    expect(transport.executeJiraWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "transition",
        transitionId: "31",
        fields: { resolution: "Validated acceptance criteria" },
        confirmation: expect.objectContaining({ token: "transition-token" }),
      }),
    );
    expectEveryCallToMatch(jiraWritePreviewSchema, transport.previewJiraWrite);
    expectEveryCallToMatch(jiraWriteExecuteSchema, transport.executeJiraWrite);
    expect(wrapper.find(".jira-write-card").exists()).toBe(false);
    expect(wrapper.get(".jira-write-feedback").text()).toContain("Moved ENG-1 to In Progress.");
    expect(document.activeElement).toBe(wrapper.get(".jira-status-menu > summary").element);
    wrapper.unmount();
  });
});
