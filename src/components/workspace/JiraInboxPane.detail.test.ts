import { describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { reactive } from "vue";
import { jiraWriteExecuteSchema, jiraWritePreviewSchema } from "../../../electron/backend/ipc-schemas.js";
import JiraInboxPane from "./JiraInboxPane.vue";
import { mockStoreState, transport } from "../../../test/helpers/JiraInboxPane-mocks.js";
import {
  registerJiraInboxPaneHooks,
  sendComment,
  chooseCustomSelect,
  expectEveryCallToMatch,
  answerFirstOpenSearch,
  branchPanel,
  COMMENT_BOX,
} from "../../../test/helpers/JiraInboxPane-harness.js";

vi.mock("../../stores/app.js", async () =>
  (await import("../../../test/helpers/JiraInboxPane-mocks.js")).mockAppStore(),
);

describe("JiraInboxPane", () => {
  registerJiraInboxPaneHooks();

  describe("comment attribution hint", () => {
    const openIssue = async () => {
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      await wrapper.find("form.jira-search").trigger("submit");
      await flushPromises();
      await wrapper.find(".jira-issue").trigger("click");
      await flushPromises();
      return wrapper;
    };
    const setAttribution = (value: unknown) => {
      const settings = (mockStoreState.payload as { appState: { settings: { integrations: Record<string, unknown> } } })
        .appState.settings;
      settings.integrations.jira = { commentAttribution: value };
    };

    test("a technical connection shows what will be added, from the shared helper", async () => {
      const wrapper = await openIssue();
      expect(wrapper.get('[data-testid="jira-comment-attribution-hint"]').text()).toBe(
        "Adds: “On behalf of Alice” before the comment",
      );
      expect(
        wrapper
          .get(".jira-comment-composer__meta")
          .element.contains(wrapper.get('[data-testid="jira-comment-attribution-hint"]').element),
      ).toBe(true);
    });

    test("follows the configured text and position, and hides when disabled", async () => {
      setAttribution({ enabled: true, text: "Sent by {account} for {user}", position: "after" });
      let wrapper = await openIssue();
      expect(wrapper.get('[data-testid="jira-comment-attribution-hint"]').text()).toBe(
        "Adds: “Sent by Build Bot for Alice” after the comment",
      );
      wrapper.unmount();
      setAttribution({ enabled: false, text: "x", position: "before" });
      wrapper = await openIssue();
      expect(wrapper.find('[data-testid="jira-comment-attribution-hint"]').exists()).toBe(false);
    });

    test("a personal connection shows no attribution line", async () => {
      transport.listJiraConnections.mockResolvedValue([
        {
          id: "jira-1",
          label: "Engineering",
          deployment: "data-center",
          webUrl: "https://jira.example.com",
          apiBaseUrl: "https://jira.example.com/jira",
          accountPurpose: "personal",
          verifiedIdentity: { displayName: "Alice" },
          ownIdentity: { kind: "data-center", name: "alice", displayName: "Alice" },
        },
      ]);
      const wrapper = await openIssue();
      expect(wrapper.find('[data-testid="jira-comment-attribution-hint"]').exists()).toBe(false);
    });
  });

  test("offers explicit reconciliation for an unknown durable write and never resends it", async () => {
    transport.executeJiraWrite.mockResolvedValueOnce({
      ok: false,
      error: {
        code: "jira-write-unknown",
        message: "Jira may have accepted this write.",
        status: "unknown",
        journalId: "journal-1",
      },
    });
    transport.reconcileJiraWrite.mockResolvedValueOnce({
      journalId: "journal-1",
      status: "reconciled",
      outcome: "applied",
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    await wrapper.find(".jira-issue").trigger("click");
    await flushPromises();
    await sendComment(wrapper, "Reviewed this change.");
    expect(transport.executeJiraWrite).toHaveBeenCalledOnce();
    expect(wrapper.text()).toContain("Write outcome unknown; reconciliation required");
    expect(wrapper.text()).toContain("Do not submit it again");
    expect(wrapper.find(".jira-comment-composer .jira-inline-error").text()).toContain(
      "Jira may have accepted this write.",
    );
    await wrapper.find(".jira-write-reconcile button").trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-comment-composer .jira-inline-error").exists()).toBe(false);
    expect(transport.reconcileJiraWrite).toHaveBeenCalledWith("journal-1");
    expect(transport.executeJiraWrite).toHaveBeenCalledOnce();
    expect(wrapper.text()).toContain("Reconciliation completed: applied");
  });

  test("loads a mocked board and sends a Jira comment through preview, token and execute", async () => {
    mockStoreState.isMobileSession = true;
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
    expect(transport.getJiraBoardView).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: "jira-1", boardId: 42, mode: "issues", cacheOnly: true }),
    );
    expect(transport.getJiraBoardView).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: "jira-1", boardId: 42, mode: "issues", forceRefresh: true }),
    );
    await wrapper.find(".jira-board-issue").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Login fails on refresh");
    expect(wrapper.get(".jira-inbox").classes()).toContain("jira-inbox--compact-detail");
    expect((wrapper.get(".jira-detail-sidebar").element as HTMLDetailsElement).open).toBe(false);
    expect(document.activeElement).toBe(wrapper.get(".jira-detail h2").element);
    await wrapper.find(".jira-detail__back").trigger("click");
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get(".jira-board-issue").element);
    expect(wrapper.get(".jira-inbox").classes()).not.toContain("jira-inbox--compact-detail");
    expect(transport.getJiraIssue).toHaveBeenCalledTimes(1);
    await wrapper.find(".jira-board-issue").trigger("click");
    await flushPromises();
    await sendComment(wrapper, "Reviewed this change.");
    expect(transport.previewJiraWrite).toHaveBeenCalledWith(
      expect.objectContaining({ action: "comment", body: "Reviewed this change.", intent: "Comment on ENG-1" }),
    );
    expect(transport.executeJiraWrite).toHaveBeenCalledWith(
      expect.objectContaining({ action: "comment", confirmation: expect.objectContaining({ token: "confirm-1" }) }),
    );
    expectEveryCallToMatch(jiraWritePreviewSchema, transport.previewJiraWrite);
    expectEveryCallToMatch(jiraWriteExecuteSchema, transport.executeJiraWrite);
    expect(wrapper.text()).toContain("Comment added to ENG-1.");
    expect(wrapper.text()).toContain("To Do");
    expect(wrapper.text()).toContain("Open");
    expect(wrapper.find(".jira-board-column").text()).toContain("ENG-1");
    wrapper.unmount();
  });

  test("on a wide pane a board card opens as a drawer beside the columns; Escape closes it and returns to the card", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
    await flushPromises();
    const columns = wrapper.get(".jira-board-columns");
    (wrapper.get(".jira-board-column__cards").element as HTMLElement).scrollTop = 40;
    const card = wrapper.get(".jira-board-issue");
    await card.trigger("click");
    await flushPromises();
    const root = wrapper.get(".jira-inbox");
    expect(root.classes()).toContain("jira-inbox--board-drawer");
    expect(root.classes()).not.toContain("jira-inbox--board-detail");
    expect(wrapper.get(".jira-board-columns").element).toBe(columns.element);
    expect(wrapper.find(".jira-board-split .jira-board-drawer .jira-detail-header h2").text()).toBe("Fix login");
    expect(wrapper.find(".jira-detail__back").exists()).toBe(false);
    expect(wrapper.find(".jira-detail__close").exists()).toBe(true);
    expect(wrapper.find(".jira-columns").exists()).toBe(false);
    expect((wrapper.get(".jira-board-column__cards").element as HTMLElement).scrollTop).toBe(40);

    await wrapper.get(".jira-detail-header").trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(root.classes()).not.toContain("jira-inbox--board-drawer");
    expect(wrapper.find(".jira-board-drawer").exists()).toBe(false);
    expect(wrapper.get(".jira-board-columns").element).toBe(columns.element);
    expect(document.activeElement).toBe(wrapper.get(".jira-board-issue").element);

    await wrapper.get(".jira-board-issue").trigger("click");
    await flushPromises();
    await wrapper.get(".jira-detail__close").trigger("click");
    await flushPromises();
    expect(wrapper.find(".jira-board-drawer").exists()).toBe(false);
    wrapper.unmount();
  });

  test("in a compact pane opening a board card replaces the board and Back returns to the same card", async () => {
    mockStoreState.isMobileSession = true;
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Board")!
      .trigger("click");
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
    await flushPromises();
    expect((wrapper.get(".jira-board-filter-details").element as HTMLDetailsElement).open).toBe(false);

    const card = wrapper.get(".jira-board-issue");
    await card.trigger("click");
    await flushPromises();

    const root = wrapper.get(".jira-inbox");
    const columns = wrapper.get(".jira-columns");
    const back = wrapper.get(".jira-detail__back");
    expect(root.classes()).toContain("jira-inbox--board-view");
    expect(root.classes()).toContain("jira-inbox--board-detail");
    expect(getComputedStyle(columns.element).display).toBe("grid");
    expect(getComputedStyle(back.element).display).not.toBe("none");
    expect(wrapper.get(".jira-detail-header h2").text()).toBe("Fix login");

    await back.trigger("click");
    await flushPromises();
    expect(root.classes()).not.toContain("jira-inbox--board-detail");
    expect(wrapper.find(".jira-detail-header").exists()).toBe(false);
    expect(wrapper.find(".jira-board-issue").exists()).toBe(true);
    expect(document.activeElement).toBe(wrapper.get(".jira-board-issue").element);

    await wrapper.get(".jira-board-issue").trigger("click");
    await flushPromises();
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Settings")!
      .trigger("click");
    await flushPromises();
    expect(root.classes()).not.toContain("jira-inbox--board-detail");
    expect(wrapper.find(".jira-columns").exists()).toBe(false);
    expect(wrapper.find(".jira-detail-header").exists()).toBe(false);

    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Issues")!
      .trigger("click");
    await flushPromises();
    expect(root.classes()).toContain("jira-inbox--issues-view");
    expect(root.classes()).not.toContain("jira-inbox--board-detail");
    expect(wrapper.find(".jira-detail__back").text()).toContain("Back to issues");
    wrapper.unmount();
  });

  test("keeps board detail Back available while loading a cache-miss issue", async () => {
    mockStoreState.isMobileSession = true;
    let resolveIssue!: (value: unknown) => void;
    transport.getJiraIssue
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(() => new Promise((resolve) => (resolveIssue = resolve)));
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Board")!
      .trigger("click");
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
    await flushPromises();
    await wrapper.get(".jira-board-issue").trigger("click");
    await flushPromises();

    expect(wrapper.get(".jira-detail").attributes("data-selected")).toBe("true");
    expect(wrapper.findAll(".jira-detail .spinner")).toHaveLength(1);
    expect(wrapper.get(".jira-detail .jira-empty").text()).toContain("Loading issue details");
    expect(wrapper.get(".jira-detail__back").text()).toContain("Back to board");
    await wrapper.get(".jira-detail__back").trigger("click");
    resolveIssue({
      ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
      summary: "Late response",
    });
    await flushPromises();
    expect(wrapper.find(".jira-detail-header").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Late response");
    wrapper.unmount();
  });

  test("keeps multi-page board refresh atomic and refreshes only on demand", async () => {
    vi.useFakeTimers();
    transport.getJiraBoardView
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        boardId: 42,
        mode: "issues",
        issues: [
          {
            ref: { provider: "jira", connectionId: "jira-1", issueId: "old-1", issueKey: "ENG-1" },
            summary: "Old first page",
          },
        ],
        hasMore: true,
        nextCursor: "page-2",
        cache: { source: "network", fetchedAt: 100, stale: false },
      })
      .mockResolvedValueOnce({
        boardId: 42,
        mode: "issues",
        issues: [
          {
            ref: { provider: "jira", connectionId: "jira-1", issueId: "old-2", issueKey: "ENG-2" },
            summary: "Old second page",
          },
        ],
        hasMore: true,
        nextCursor: "page-3",
      })
      .mockResolvedValueOnce({
        boardId: 42,
        mode: "issues",
        issues: [
          {
            ref: { provider: "jira", connectionId: "jira-1", issueId: "new-1", issueKey: "ENG-1" },
            summary: "Fresh first page",
          },
        ],
        hasMore: true,
        nextCursor: "page-2",
        cache: { source: "network", fetchedAt: 200, stale: false },
      })
      .mockResolvedValueOnce({
        boardId: 42,
        mode: "issues",
        issues: [
          {
            ref: { provider: "jira", connectionId: "jira-1", issueId: "new-2", issueKey: "ENG-2" },
            summary: "Stale second page",
          },
        ],
        hasMore: true,
        nextCursor: "page-3",
        cache: {
          source: "cache",
          fetchedAt: 100,
          stale: true,
          refreshError: { code: "network-error", message: "Offline" },
        },
      })
      .mockResolvedValueOnce({
        boardId: 42,
        mode: "issues",
        issues: [
          {
            ref: { provider: "jira", connectionId: "jira-1", issueId: "old-3", issueKey: "ENG-3" },
            summary: "Retained cursor page",
          },
        ],
        hasMore: false,
      });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    try {
      (mockStoreState.payload as { appState: { activeWorkspaceId: string } }).appState.activeWorkspaceId = "jira:ws";
      await flushPromises();
      await wrapper
        .findAll(".jira-view-tab")
        .find((tab) => tab.text() === "Board")!
        .trigger("click");
      await flushPromises();
      await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
      await flushPromises();
      await wrapper.get(".jira-board-load-more").trigger("click");
      await flushPromises();
      expect(wrapper.text()).toContain("Old first page");
      expect(wrapper.text()).toContain("Old second page");

      await vi.advanceTimersByTimeAsync(60_000);
      await flushPromises();
      const requestsBeforeWait = transport.getJiraBoardView.mock.calls.length;
      expect(requestsBeforeWait).toBeGreaterThanOrEqual(2);
      expect(transport.getJiraBoardView).toHaveBeenCalledTimes(requestsBeforeWait);
      await wrapper.get('.jira-head__refresh[aria-label="Refresh Jira data"]').trigger("click");
      await flushPromises();
      expect(transport.getJiraBoardView).toHaveBeenNthCalledWith(
        requestsBeforeWait + 2,
        expect.objectContaining({
          connectionId: "jira-1",
          boardId: 42,
          mode: "issues",
          cursor: "page-2",
          forceRefresh: true,
        }),
      );
      expect(wrapper.text()).not.toContain("Fresh first page");
      expect(wrapper.text()).not.toContain("Stale second page");
      expect(wrapper.text()).toContain("Old first page");
      expect(wrapper.text()).toContain("Old second page");
      expect(wrapper.text()).toContain("Offline");

      await wrapper.get(".jira-board-load-more").trigger("click");
      await flushPromises();
      expect(transport.getJiraBoardView).toHaveBeenLastCalledWith(
        expect.objectContaining({ connectionId: "jira-1", boardId: 42, mode: "issues", cursor: "page-3" }),
      );
      expect(wrapper.text()).toContain("Retained cursor page");
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });

  test("filters loaded issues by status and text and re-runs the JQL with the chosen order", async () => {
    transport.searchJiraIssues.mockResolvedValue([
      {
        ref: { provider: "jira", connectionId: "jira-1", issueId: "1", issueKey: "ENG-1" },
        summary: "Fix login",
        status: "To Do",
        assignee: "Duda, Tomas",
      },
      {
        ref: { provider: "jira", connectionId: "jira-1", issueId: "2", issueKey: "ENG-2" },
        summary: "Release notes",
        status: "Closed",
      },
    ]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper.find(".jira-search input").setValue("project = ENG ORDER BY updated DESC");
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    expect(wrapper.findAll(".jira-results .jira-issue")).toHaveLength(2);

    const done = wrapper.findAll(".jira-list-toolbar__group").find((button) => button.text().startsWith("Done"))!;
    expect(done.text()).toBe("Done 1");
    await done.trigger("click");
    expect(wrapper.findAll(".jira-results .jira-issue").map((row) => row.text())).toEqual([
      expect.stringContaining("ENG-2"),
    ]);
    await wrapper.findAll(".jira-list-toolbar__group")[0]!.trigger("click");
    await wrapper.find(".jira-list-toolbar__search").setValue("duda");
    expect(wrapper.findAll(".jira-results .jira-issue").map((row) => row.text())).toEqual([
      expect.stringContaining("ENG-1"),
    ]);

    await chooseCustomSelect(wrapper, ".jira-list-toolbar", "priority");
    expect(transport.searchJiraIssues).toHaveBeenLastCalledWith({
      connectionId: "jira-1",
      jql: "project = ENG ORDER BY priority DESC, updated DESC",
      limit: 50,
      cacheOnly: true,
    });
    wrapper.unmount();
  });

  test("a compact Issues list keeps the status groups and moves narrowing and sort into the Filters sheet", async () => {
    mockStoreState.isMobileSession = true;
    transport.searchJiraIssues.mockResolvedValue([
      {
        ref: { provider: "jira", connectionId: "jira-1", issueId: "1", issueKey: "ENG-1" },
        summary: "Fix login",
        status: "To Do",
        assignee: "Duda, Tomas",
      },
      {
        ref: { provider: "jira", connectionId: "jira-1", issueId: "2", issueKey: "ENG-2" },
        summary: "Release notes",
        status: "Closed",
      },
    ]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    await wrapper.find(".jira-search input").setValue("project = ENG ORDER BY updated DESC");
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();

    expect(wrapper.get(".jira-inbox").classes()).toContain("jira-inbox--filter-sheet");
    expect(wrapper.findAll(".jira-list-toolbar__group").length).toBeGreaterThan(0);
    expect(wrapper.find(".jira-list-toolbar__search").exists()).toBe(false);
    expect(wrapper.find(".jira-list-toolbar__sort").exists()).toBe(false);
    expect(wrapper.find(".jira-list-toolbar .jira-facets").exists()).toBe(false);
    expect(wrapper.find(".jira-controls > .jira-smart-filters").exists()).toBe(false);

    const toggle = wrapper.get(".jira-filter-sheet-toggle");
    await toggle.trigger("click");
    const sheet = wrapper.get(".jira-filter-sheet");
    // Pinned inside the pane's own scroll, so it sits at the bottom of the visible list.
    expect(sheet.element.parentElement).toBe(wrapper.get(".jira-inbox").element);
    expect(sheet.find(".jira-smart-filters").exists()).toBe(true);
    await sheet.get(".jira-filter-sheet__search").setValue("duda");
    expect(wrapper.findAll(".jira-results .jira-issue").map((row) => row.text())).toEqual([
      expect.stringContaining("ENG-1"),
    ]);
    expect(toggle.text()).toBe("Filters1");

    await chooseCustomSelect(wrapper, ".jira-filter-sheet", "priority");
    expect(transport.searchJiraIssues).toHaveBeenLastCalledWith({
      connectionId: "jira-1",
      jql: "project = ENG ORDER BY priority DESC, updated DESC",
      limit: 50,
      cacheOnly: true,
    });

    await sheet
      .findAll(".jira-filter-sheet__head .button")
      .find((button) => button.text() === "Done")!
      .trigger("click");
    expect(wrapper.find(".jira-filter-sheet").exists()).toBe(false);
    wrapper.unmount();
  });

  test("hides long-completed issues on a plain board until the user asks for all of them", async () => {
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-board-controls", 42, 0);
    expect(transport.getJiraBoardView).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: "issues", doneWithinDays: 14 }),
    );
    await chooseCustomSelect(wrapper, ".jira-board-controls", "all", 2);
    expect(transport.getJiraBoardView).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ doneWithinDays: expect.anything() }),
    );
    wrapper.unmount();
  });

  test("filters every board page by Jira quick filter and stable assignee identity", async () => {
    transport.listJiraBoardQuickFilters.mockResolvedValue({
      filters: [{ id: 6, name: "My team", description: "Team issues", jql: "assignee is not EMPTY", position: 0 }],
      hasMore: false,
    });
    transport.searchJiraUsers.mockResolvedValue([
      { kind: "data-center", key: "jira-user-6", name: "alice", displayName: "Alice Smith" },
    ]);
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Board")!
      .trigger("click");
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
    await flushPromises();
    expect(wrapper.find(".jira-board-filter-chip").text()).toBe("My team");

    await wrapper.get("#jira-assignee-search").setValue("Alice");
    await new Promise((resolve) => setTimeout(resolve, 280));
    await flushPromises();
    await wrapper
      .findAll(".jira-assignee-results button")
      .find((button) => button.text().includes("Alice Smith"))!
      .trigger("click");
    await flushPromises();
    await wrapper.get(".jira-board-filter-chip").trigger("click");
    await flushPromises();
    expect(transport.searchJiraUsers).toHaveBeenCalledWith({ connectionId: "jira-1", query: "Alice", limit: 25 });
    expect(transport.getJiraBoardView).toHaveBeenLastCalledWith(
      expect.objectContaining({
        connectionId: "jira-1",
        boardId: 42,
        mode: "issues",
        quickFilterIds: [6],
        assignee: { kind: "user", id: "alice" },
        forceRefresh: true,
      }),
    );

    await wrapper
      .findAll(".jira-assignee-chip")
      .find((button) => button.text() === "All")!
      .trigger("click");
    await flushPromises();
    expect(transport.getJiraBoardView).toHaveBeenLastCalledWith(
      expect.objectContaining({ quickFilterIds: [6], forceRefresh: true }),
    );
    expect(transport.getJiraBoardView.mock.lastCall?.[0]).not.toHaveProperty("assignee");
    await wrapper.get(".jira-board-filter-chip").trigger("click");
    await flushPromises();
    expect(transport.getJiraBoardView.mock.lastCall?.[0]).not.toHaveProperty("quickFilterIds");
    wrapper.unmount();
  });

  test("Escape dismisses the applied board-filter panel and returns focus without clearing filters", async () => {
    const matchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(
        () =>
          ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList,
      ),
    });
    transport.listJiraBoardQuickFilters.mockResolvedValue({
      filters: [{ id: 6, name: "My team", jql: "assignee is not EMPTY", position: 0 }],
      hasMore: false,
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    try {
      await flushPromises();
      await wrapper
        .findAll(".jira-view-tab")
        .find((tab) => tab.text() === "Board")!
        .trigger("click");
      await flushPromises();
      await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
      await flushPromises();

      const details = wrapper.get(".jira-board-filter-details");
      const summary = details.get("summary");
      await summary.trigger("click");
      expect((details.element as HTMLDetailsElement).open).toBe(true);
      await wrapper.get(".jira-board-filter-chip").trigger("click");
      await flushPromises();
      const readsBeforeDismiss = transport.getJiraBoardView.mock.calls.length;

      const assigneeSearch = wrapper.get("#jira-assignee-search");
      (assigneeSearch.element as HTMLInputElement).focus();
      await assigneeSearch.trigger("keydown", { key: "Tab" });
      expect(document.activeElement).toBe(summary.element);
      expect((details.element as HTMLDetailsElement).open).toBe(true);

      await summary.trigger("keydown", { key: "Escape" });
      await flushPromises();

      expect((details.element as HTMLDetailsElement).open).toBe(false);
      expect(wrapper.get(".jira-board-filter-chip").attributes("aria-pressed")).toBe("true");
      expect(transport.getJiraBoardView.mock.calls).toHaveLength(readsBeforeDismiss);
      expect(document.activeElement).toBe(summary.element);
    } finally {
      wrapper.unmount();
      if (matchMedia) Object.defineProperty(window, "matchMedia", matchMedia);
      else Reflect.deleteProperty(window, "matchMedia");
    }
  });

  test("restores the selected board and quick filter per profile and workspace", async () => {
    transport.listJiraBoardQuickFilters.mockResolvedValue({
      filters: [{ id: 6, name: "My team", jql: "assignee is not EMPTY", position: 0 }],
      hasMore: false,
    });
    const first = mount(JiraInboxPane, { props: { workspaceId: "jira:prefs" } });
    await flushPromises();
    await first
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Board")!
      .trigger("click");
    await chooseCustomSelect(first, ".jira-board-controls", 42);
    await flushPromises();
    await first.get(".jira-board-filter-chip").trigger("click");
    await flushPromises();
    first.unmount();

    transport.getJiraBoardView.mockClear();
    const restored = mount(JiraInboxPane, { props: { workspaceId: "jira:prefs" } });
    await flushPromises();
    expect(transport.getJiraBoardView).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: "jira-1", boardId: 42, quickFilterIds: [6] }),
    );
    expect(restored.get(".jira-board-filter-chip").attributes("aria-pressed")).toBe("true");
    restored.unmount();

    transport.getJiraBoardView.mockClear();
    const otherWorkspace = mount(JiraInboxPane, { props: { workspaceId: "jira:other" } });
    await flushPromises();
    expect(transport.getJiraBoardView).not.toHaveBeenCalled();
    otherWorkspace.unmount();

    mockStoreState.payload = reactive({
      appState: {
        ...(mockStoreState.payload as { appState: Record<string, unknown> }).appState,
        activeProfileId: "another-profile",
      },
    });
    const otherProfile = mount(JiraInboxPane, { props: { workspaceId: "jira:prefs" } });
    await flushPromises();
    expect(transport.getJiraBoardView).not.toHaveBeenCalled();
    otherProfile.unmount();
  });

  test("hydrates and refreshes delayed issue previews, then dismisses on leave", async () => {
    const now = Date.now();
    transport.getJiraIssue
      .mockResolvedValueOnce({
        ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
        summary: "Cached summary",
        status: "In Progress",
        assignee: "Alice",
        priority: "High",
        description: "A cached preview description",
        cache: { source: "cache", fetchedAt: now - 120_000, stale: true },
      })
      .mockResolvedValueOnce({
        ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
        summary: "Fresh summary",
        status: "Done",
        assignee: "Alice",
        priority: "High",
        description: "Fresh preview description",
        cache: { source: "network", fetchedAt: now, stale: false },
      });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Board")!
      .trigger("click");
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
    await flushPromises();

    const card = wrapper.get(".jira-board-issue");
    await card.trigger("mouseenter");
    await new Promise((resolve) => setTimeout(resolve, 370));
    await flushPromises();
    expect(document.getElementById("jira-issue-preview")).not.toBeNull();
    expect(document.body.textContent).toContain("Fresh summary");
    expect(document.body.textContent).toContain("Fresh preview description");
    expect(card.attributes("aria-describedby")).toBe("jira-issue-preview");
    expect(transport.getJiraIssue).toHaveBeenNthCalledWith(1, {
      connectionId: "jira-1",
      issueId: "1001",
      cacheOnly: true,
    });
    expect(transport.getJiraIssue).toHaveBeenNthCalledWith(2, {
      connectionId: "jira-1",
      issueId: "1001",
      forceRefresh: true,
    });

    await wrapper.get(".jira-board-issue").trigger("mouseleave");
    await flushPromises();
    expect(document.getElementById("jira-issue-preview")).toBeNull();
    expect(card.attributes("aria-describedby")).toBeUndefined();
    wrapper.unmount();
  });

  test("a slower earlier issue request cannot replace the latest selection", async () => {
    answerFirstOpenSearch();
    transport.searchJiraIssues.mockResolvedValueOnce([
      { ref: { provider: "jira", connectionId: "jira-1", issueId: "first", issueKey: "ENG-1" }, summary: "First" },
      { ref: { provider: "jira", connectionId: "jira-1", issueId: "second", issueKey: "ENG-2" }, summary: "Second" },
    ]);
    let resolveFirst!: (issue: unknown) => void;
    const firstResponse = new Promise((resolve) => (resolveFirst = resolve));
    transport.getJiraIssue.mockImplementation((payload: { issueId: string; cacheOnly?: boolean }) => {
      if (payload.cacheOnly) return Promise.resolve(null);
      if (payload.issueId === "first") return firstResponse;
      return Promise.resolve({
        ref: { provider: "jira", connectionId: "jira-1", issueId: "second", issueKey: "ENG-2" },
        summary: "Latest selected issue",
      });
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    const cards = wrapper.findAll(".jira-issue");
    await cards[0]!.trigger("click");
    await cards[1]!.trigger("click");
    await flushPromises();
    expect(wrapper.get(".jira-detail-header h2").text()).toBe("Latest selected issue");
    resolveFirst({
      ref: { provider: "jira", connectionId: "jira-1", issueId: "first", issueKey: "ENG-1" },
      summary: "Old issue",
    });
    await flushPromises();
    expect(wrapper.get(".jira-detail-header h2").text()).toBe("Latest selected issue");
    wrapper.unmount();
  });

  test("a detail response from the previous profile is discarded", async () => {
    transport.searchJiraIssues.mockResolvedValueOnce([
      {
        ref: { provider: "jira", connectionId: "jira-1", issueId: "old-profile", issueKey: "ENG-1" },
        summary: "Old profile issue",
      },
    ]);
    let resolveOldProfile!: (issue: unknown) => void;
    const oldProfileResponse = new Promise((resolve) => (resolveOldProfile = resolve));
    transport.getJiraIssue.mockImplementation((payload: { cacheOnly?: boolean }) =>
      payload.cacheOnly ? Promise.resolve(null) : oldProfileResponse,
    );
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    await wrapper.get(".jira-issue").trigger("click");
    await flushPromises();

    (mockStoreState.payload as { appState: { activeProfileId: string } }).appState.activeProfileId = "other-profile";
    await flushPromises();
    resolveOldProfile({
      ref: { provider: "jira", connectionId: "jira-1", issueId: "old-profile", issueKey: "ENG-1" },
      summary: "Stale profile detail",
    });
    await flushPromises();

    expect(wrapper.find(".jira-detail-header").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Stale profile detail");
    wrapper.unmount();
  });

  test("shows board filter, owner, capabilities and bounded paging metadata", async () => {
    transport.getJiraBoardView.mockResolvedValueOnce(null).mockResolvedValueOnce({
      boardId: 42,
      mode: "issues",
      issues: [
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
          summary: "First",
          status: "Open",
        },
      ],
      columns: [{ name: "To Do", statuses: [{ id: "1", name: "Open" }] }],
      filter: { id: 3, name: "Engineering filter", jql: "project = ENG" },
      owner: { displayName: "Board owner" },
      capabilities: { issues: "available", backlog: "unknown", sprints: "unknown" },
      hasMore: true,
      nextCursor: "100",
      truncated: true,
    });
    transport.getJiraBoardView.mockResolvedValueOnce({
      boardId: 42,
      mode: "issues",
      issues: [
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "1002", issueKey: "ENG-2" },
          summary: "Second",
          status: "Open",
        },
      ],
      hasMore: false,
      truncated: false,
    });
    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
    await flushPromises();
    expect(wrapper.text()).toContain("Engineering filter");
    expect(wrapper.text()).not.toContain("Issues: available");
    expect(wrapper.text()).toContain("Showing the first page of this board");
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Board")!
      .trigger("click");
    await flushPromises();
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("Load more"))!
      .trigger("click");
    await flushPromises();
    expect(transport.getJiraBoardView).toHaveBeenLastCalledWith({
      connectionId: "jira-1",
      boardId: 42,
      mode: "issues",
      cursor: "100",
      doneWithinDays: 14,
    });
    expect(wrapper.text()).toContain("ENG-2");
    expect(wrapper.text()).not.toContain("Showing the first page of this board");
  });

  test("matches board columns by status id and keeps unmatched Jira issues accessible", async () => {
    answerFirstOpenSearch();
    transport.getJiraBoardView.mockResolvedValueOnce(null).mockResolvedValueOnce({
      boardId: 42,
      mode: "issues",
      issues: [
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "2001", issueKey: "ENG-21" },
          summary: "Mapped by status id",
          status: "Open",
          statusId: "1",
        },
        {
          ref: { provider: "jira", connectionId: "jira-1", issueId: "2002", issueKey: "ENG-22" },
          summary: "Unmapped issue remains available",
          status: "Open",
          statusId: "9",
        },
      ],
      columns: [{ name: "To Do", statuses: [{ id: "1", name: "" }] }],
      hasMore: false,
    });
    transport.getJiraIssue.mockResolvedValueOnce({
      ref: { provider: "jira", connectionId: "jira-1", issueId: "2001", issueKey: "ENG-21" },
      summary: "Mapped by status id",
      status: "Open",
      issueType: "Task",
      priority: "High",
      reporter: "Alex Reporter",
      created: "2026-01-02T10:00:00Z",
      updated: "2026-01-03T10:00:00Z",
      resolution: "Fixed",
      labels: ["regression"],
      components: ["Web"],
      versions: ["2.0"],
      issueLinks: [{ type: "blocks", direction: "outward", issueKey: "ENG-23", summary: "Follow-up", status: "Open" }],
      description:
        "A useful issue description. See https://example.com/guide?from=jira&view=full. <img src=x onerror=alert(1)>",
    });
    transport.searchJiraIssues.mockResolvedValueOnce([
      {
        ref: { provider: "jira", connectionId: "jira-1", issueId: "2001", issueKey: "ENG-21" },
        summary: "Mapped by status id",
      },
      {
        ref: { provider: "jira", connectionId: "jira-1", issueId: "2002", issueKey: "ENG-22" },
        summary: "Unmapped issue remains available",
      },
    ]);

    const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
    await flushPromises();
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Board")!
      .trigger("click");
    await flushPromises();
    await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
    await flushPromises();

    expect(wrapper.findAll(".jira-board-column .jira-board-issue").map((issue) => issue.text())).toEqual([
      expect.stringContaining("ENG-21"),
    ]);
    expect(wrapper.get(".jira-board-unmapped").text()).toContain("ENG-22");
    await wrapper
      .findAll(".jira-view-tab")
      .find((tab) => tab.text() === "Issues")!
      .trigger("click");
    await wrapper.find("form.jira-search").trigger("submit");
    await flushPromises();
    await wrapper.findAll(".jira-issue")[0]!.trigger("click");
    await flushPromises();
    expect(wrapper.get(".jira-detail-header").text()).toContain("Task");
    expect(wrapper.get(".jira-detail-meta").text()).toContain("High");
    expect(wrapper.get(".jira-detail-meta").text()).toContain("Unassigned");
    expect(wrapper.get(".jira-detail-sidebar").text()).toContain("Alex Reporter");
    expect(wrapper.get(".jira-issue-links").text()).toContain("ENG-23");
    expect(wrapper.get(".jira-detail-layout").text()).toContain("A useful issue description.");
    expect(wrapper.get(".jira-description").find("a").attributes("href")).toBe(
      "https://example.com/guide?from=jira&view=full",
    );
    expect(wrapper.get(".jira-description").find("img").exists()).toBe(false);
    expect(wrapper.get(".jira-description").text()).toContain("<img src=x onerror=alert(1)>");
    expect(branchPanel(wrapper).exists()).toBe(false);
    expect(wrapper.get(".jira-comments .jira-detail-card__title").text()).toBe("Comments 1");
    expect(wrapper.get(".jira-comment__meta").text()).toContain("Alice");
    expect(wrapper.get(".jira-comment__meta").text()).not.toContain("Example s.r.o.");
    const commentButton = wrapper
      .get(".jira-detail-header__actions")
      .findAll("button")
      .find((button) => button.text() === "Comment");
    await commentButton!.trigger("click");
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get(COMMENT_BOX).element);
    await wrapper
      .get(".jira-detail-header__actions")
      .findAll("button")
      .find((button) => button.text() === "Start development")!
      .trigger("click");
    await flushPromises();
    expect(branchPanel(wrapper).exists()).toBe(true);
    await wrapper.findAll(".jira-issue")[1]!.trigger("click");
    await flushPromises();
    expect(branchPanel(wrapper).exists()).toBe(false);
    wrapper.unmount();
  });
});
