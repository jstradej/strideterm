import { describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import CustomSelect from "../common/CustomSelect.vue";
import { jiraConnectionSaveSchema, jiraWorkspaceProjectScopeSetSchema } from "../../../electron/backend/ipc-schemas.js";
import JiraInboxPane from "./JiraInboxPane.vue";
import { transport, mockStoreState } from "../../../test/helpers/JiraInboxPane-mocks.js";
import {
  registerJiraInboxPaneHooks,
  expectEveryCallToMatch,
  chooseCustomSelect,
  customSelectProps,
  answerFirstOpenSearch,
  openSettingsView,
} from "../../../test/helpers/JiraInboxPane-harness.js";

vi.mock("../../stores/app.js", async () =>
  (await import("../../../test/helpers/JiraInboxPane-mocks.js")).mockAppStore(),
);

/** Opens Advanced JQL from the toolbar menu. */
async function openAdvancedJql(wrapper: ReturnType<typeof mount>) {
  const item = wrapper
    .findAll(".jira-toolbar-more [role=menuitem]")
    .find((candidate) => candidate.text().includes("Advanced JQL"));
  if (!item) throw new Error("The toolbar menu has no Advanced JQL item.");
  await item.trigger("click");
  await flushPromises();
}

/** Runs one JQL from the Advanced JQL panel. */
async function runJql(wrapper: ReturnType<typeof mount>) {
  await wrapper.find("form.jira-search").trigger("submit");
  await flushPromises();
}

describe("JiraInboxPane", () => {
  registerJiraInboxPaneHooks();

  test("stores the root Issues project scope per workspace and applies it to Jira search", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    expect(transport.listJiraProjects).not.toHaveBeenCalled();
    await wrapper.get(".jira-primary-project-scope > summary").trigger("click");
    await flushPromises();
    await wrapper.get(".jira-project-scope-picker__search input").setValue("OPS");
    await wrapper.get('.jira-project-scope-picker__project input[type="checkbox"]').setValue(true);
    await wrapper.get(".jira-project-scope-picker__apply").trigger("click");
    await flushPromises();
    await wrapper.get("form.jira-search").trigger("submit");
    await flushPromises();

    expect(transport.setJiraWorkspaceProjectScope).toHaveBeenCalledWith({
      workspaceId: "jira:ws",
      connectionId: "jira-1",
      projectKeys: ["OPS"],
    });
    expect(wrapper.get(".jira-primary-project-scope").text()).toContain("OPS");
    expectEveryCallToMatch(jiraWorkspaceProjectScopeSetSchema, transport.setJiraWorkspaceProjectScope);
    expect(transport.searchJiraIssues).toHaveBeenLastCalledWith(
      expect.objectContaining({
        connectionId: "jira-1",
        projectKeys: ["OPS"],
      }),
    );

    await wrapper.get(".jira-primary-project-scope > summary").trigger("click");
    await wrapper
      .findAll(".jira-project-scope-picker__modes button")
      .find((button) => button.text() === "All projects")!
      .trigger("click");
    await wrapper.get(".jira-project-scope-picker__apply").trigger("click");
    await flushPromises();
    expect(transport.setJiraWorkspaceProjectScope).toHaveBeenLastCalledWith({
      workspaceId: "jira:ws",
      connectionId: "jira-1",
      projectKeys: [],
    });

    await wrapper.get(".jira-primary-project-scope > summary").trigger("click");
    await wrapper
      .findAll(".jira-project-scope-picker__modes button")
      .find((button) => button.text() === "Use defaults")!
      .trigger("click");
    await wrapper.get(".jira-project-scope-picker__apply").trigger("click");
    await flushPromises();
    expect(transport.setJiraWorkspaceProjectScope).toHaveBeenLastCalledWith({
      workspaceId: "jira:ws",
      connectionId: "jira-1",
      projectKeys: null,
    });
    expect(transport.searchJiraIssues).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ projectKeys: expect.anything() }),
    );

    await wrapper.get(".jira-search-details > summary").trigger("click");
    await wrapper.get("form.jira-search").trigger("submit");
    await flushPromises();
    expect(wrapper.get(".jira-search-details > summary").text()).toContain("All projects");
    wrapper.unmount();
  });

  test("guides a new Jira connection through save, verification, and into issues", async () => {
    transport.listJiraConnections
      .mockReset()
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        {
          id: "jira-new",
          label: "Engineering",
          deployment: "data-center",
          webUrl: "https://jira.example.com",
          apiBaseUrl: "https://jira.example.com/jira",
        },
      ]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();

    expect(wrapper.text()).toContain("Connect your Jira site");
    expect(wrapper.get(".jira-inbox").classes()).toContain("jira-inbox--setup");
    expect(wrapper.find(".jira-setup").findAllComponents(CustomSelect)).toHaveLength(1);
    await chooseCustomSelect(wrapper, ".jira-setup", "pat");
    expect(wrapper.find(".jira-setup__type").text()).toContain("Connection type");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await flushPromises();
    const webUrlInput = wrapper.get('input[placeholder="https://jira.example.com"]');
    expect(document.activeElement).toBe(webUrlInput.element);
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    expect(wrapper.text()).toContain("Enter the Jira web URL you use in your browser.");
    expect(document.activeElement).toBe(webUrlInput.element);
    expect(transport.saveJiraConnection).not.toHaveBeenCalled();

    const formFields = wrapper.findAll(".jira-setup input");
    await formFields[0].setValue("https://jira.example.com");
    await formFields[1].setValue("https://jira.example.com/jira");
    await formFields[2].setValue("temporary-test-token");
    await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
    await flushPromises();

    expect(transport.saveJiraConnection).toHaveBeenCalledWith(
      expect.objectContaining({ label: "jira.example.com", pat: "temporary-test-token" }),
    );
    expectEveryCallToMatch(jiraConnectionSaveSchema, transport.saveJiraConnection);
    expect(transport.verifyJiraConnection).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("Jira connection verified");
    expect(wrapper.get(".jira-inbox").classes()).toContain("jira-inbox--setup");
    await wrapper.get(".jira-setup__actions button").trigger("click");
    expect(wrapper.get(".jira-inbox").classes()).not.toContain("jira-inbox--setup");
    expect(wrapper.find(".jira-controls").exists()).toBe(true);
    expect(wrapper.get(".jira-head").text()).toContain("Connection settings");
    wrapper.unmount();
  });

  test("shows the Jira connection wizard only when there are no saved connections", async () => {
    transport.listJiraConnections.mockResolvedValueOnce([]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    const connectionType = wrapper.find(".jira-setup").findComponent(CustomSelect);
    expect(customSelectProps(connectionType).options).toEqual(
      expect.arrayContaining([
        { value: "cloud", label: "Jira Cloud · API token" },
        { value: "pat", label: "Jira Data Center · Personal access token" },
        { value: "apim", label: "API gateway (APIM)" },
      ]),
    );
    expect(wrapper.text()).toContain("Self-hosted Jira Data Center");
    expect(wrapper.get(".jira-inbox").classes()).toContain("jira-inbox--setup");
  });

  test("organizes issues, board and connection settings into styled views", async () => {
    answerFirstOpenSearch();
    transport.listJiraBoards.mockResolvedValueOnce([]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    expect(wrapper.findAll(".jira-view-tab").map((tab) => tab.text())).toEqual(["Issues", "Board", "Settings"]);
    expect(wrapper.get(".jira-head h2").text()).toBe("Issues");
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Board")!
      .trigger("click");
    expect(wrapper.get(".jira-inbox").classes()).toContain("jira-inbox--board-view");
    expect(wrapper.get(".jira-head h2").text()).toBe("Board");
    expect(wrapper.get(".jira-board-empty").text()).toContain("Choose a board above");
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Settings")!
      .trigger("click");
    expect(wrapper.get(".jira-inbox").classes()).toContain("jira-inbox--settings-view");
    expect(wrapper.get(".jira-head h2").text()).toBe("Jira settings");
    expect(wrapper.find(".jira-settings-manager").exists()).toBe(true);
    expect(wrapper.get(".jira-identity").text()).toContain("person whose issues appear under My issues");
  });

  describe("Settings view", () => {
    const twoConnections = () =>
      transport.listJiraConnections.mockReset().mockResolvedValue([
        {
          id: "jira-1",
          label: "Engineering",
          deployment: "data-center",
          webUrl: "https://one.example.com",
          apiBaseUrl: "https://one.example.com/jira",
          verifiedIdentity: { displayName: "Build Bot" },
        },
        {
          id: "jira-2",
          label: "Operations",
          deployment: "cloud",
          webUrl: "https://two.example.com",
          verifiedIdentity: { displayName: "Ops Bot" },
        },
      ]);
    const headers = (wrapper: ReturnType<typeof mount>) => wrapper.findAll(".jira-connection-panel__header");

    test("has General and Connections sections, one Add connection and no topbar controls", async () => {
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      await openSettingsView(wrapper);
      const headings = wrapper
        .findAll(".jira-settings-manager > h3, .jira-settings-manager__heading h3")
        .map((heading) => heading.text());
      expect(headings).toEqual(["General", "Connections"]);
      expect(wrapper.find('[data-testid="jira-comment-attribution"]').exists()).toBe(true);
      expect(wrapper.findAll("button").filter((button) => button.text() === "Add connection")).toHaveLength(1);
      expect(wrapper.find(".jira-head__connection").exists()).toBe(false);
      expect(wrapper.find(".jira-head__sync").exists()).toBe(false);
      expect(wrapper.find(".jira-head__refresh").exists()).toBe(false);
      expect(wrapper.find(".jira-head__add").exists()).toBe(false);
      expect(wrapper.find(".jira-connection-actions").exists()).toBe(false);
      expect(wrapper.find(".jira-connection-form").exists()).toBe(false);
      wrapper.unmount();
    });

    test("the connection panel holds its actions, status, identity and saved queries", async () => {
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      await openSettingsView(wrapper);
      const header = wrapper.get(".jira-connection-panel__header");
      expect(header.attributes("aria-expanded")).toBe("true");
      const body = wrapper.get(".jira-connection-panel__body");
      expect(header.attributes("aria-controls")).toBe(body.attributes("id"));
      expect(body.findAll(".jira-settings-manager__actions button").map((button) => button.text())).toEqual([
        "Edit",
        "Test connection",
        "Disconnect",
      ]);
      expect(body.get(".jira-connection-status").text()).toContain("My issues for");
      expect(body.get(".jira-identity").attributes("style")).toContain("display: none");
      await body
        .findAll(".jira-connection-status__link")
        .find((button) => button.text() === "Change")!
        .trigger("click");
      expect(body.get(".jira-identity").attributes("style") ?? "").not.toContain("display: none");
      expect(body.get(".jira-identity").text()).toContain("Verify and save personal identity");
      expect(body.find(".jira-saved-query-details").exists()).toBe(true);
      wrapper.unmount();
    });

    test("Connection settings in the topbar opens the Settings view on the selected connection", async () => {
      twoConnections();
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      expect(wrapper.get(".jira-head__add").text()).toBe("Connection settings");
      expect(wrapper.text()).not.toContain("Add connection");
      await wrapper.get(".jira-head__add").trigger("click");
      await flushPromises();
      expect(wrapper.get(".jira-view-tab--active").text()).toBe("Settings");
      expect(headers(wrapper).map((header) => header.attributes("aria-expanded"))).toEqual(["true", "false"]);
      wrapper.unmount();
    });

    test("only one connection panel is open; opening another selects it and collapsing it closes the panel", async () => {
      twoConnections();
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      await openSettingsView(wrapper);
      await headers(wrapper)[1].trigger("click");
      await flushPromises();
      expect(headers(wrapper).map((header) => header.attributes("aria-expanded"))).toEqual(["false", "true"]);
      expect(wrapper.findAll(".jira-connection-panel__body")).toHaveLength(1);
      expect(wrapper.findAll(".jira-connection-panel")[1].find(".jira-connection-panel__body").exists()).toBe(true);
      await headers(wrapper)[1].trigger("click");
      expect(wrapper.findAll(".jira-connection-panel__body")).toHaveLength(0);
      await wrapper
        .findAll(".jira-view-tab")
        .find((tab) => tab.text() === "Issues")!
        .trigger("click");
      await openSettingsView(wrapper);
      expect(headers(wrapper).map((header) => header.attributes("aria-expanded"))).toEqual(["false", "true"]);
      wrapper.unmount();
    });

    test("the dialog embedding has Connections but no General section", async () => {
      const wrapper = mount(JiraInboxPane, { props: { connectionsOnly: true } });
      await flushPromises();
      expect(wrapper.find('[data-testid="jira-comment-attribution"]').exists()).toBe(false);
      expect(wrapper.findAll("h3").map((heading) => heading.text())).not.toContain("General");
      expect(wrapper.get(".jira-settings-manager h2").text()).toBe("Connections");
      expect(wrapper.findAll("button").filter((button) => button.text() === "Add connection")).toHaveLength(1);
      expect(wrapper.get(".jira-connection-panel__body").find(".jira-identity").exists()).toBe(true);
      wrapper.unmount();
    });

    test("a remote client sees the connections read-only", async () => {
      mockStoreState.transportApi = { ...transport, isRemote: true };
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      expect(wrapper.find(".jira-head__add").exists()).toBe(false);
      await openSettingsView(wrapper);
      expect(wrapper.find(".jira-connection-panel__header").exists()).toBe(true);
      expect(wrapper.find(".jira-settings-manager__actions").exists()).toBe(false);
      expect(wrapper.findAll("button").filter((button) => button.text() === "Add connection")).toHaveLength(0);
      expect(wrapper.find(".jira-identity").exists()).toBe(false);
      expect(wrapper.text()).toContain("Connection changes are available in the desktop app.");
      wrapper.unmount();
    });
  });
});
