import { describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { reactive } from "vue";
import type { JiraWorkspaceViewsState } from "../../../electron/shared/types/jira-workspace-views.js";
import CustomSelect from "../common/CustomSelect.vue";
import { jiraConnectionMetadataSchema } from "../../../electron/backend/ipc-schemas.js";
import JiraInboxPane from "./JiraInboxPane.vue";
import { transport, mockStoreState } from "../../../test/helpers/JiraInboxPane-mocks.js";
import {
  registerJiraInboxPaneHooks,
  answerFirstOpenSearch,
  desktopJiraFailure,
  chooseCustomSelect,
  sendComment,
  COMMENT_BOX,
  openSettingsView,
  expectEveryCallToMatch,
  customSelectProps,
  branchPanel,
  pastDelayedIndicators,
} from "../../../test/helpers/JiraInboxPane-harness.js";

vi.mock("../../stores/app.js", async () =>
  (await import("../../../test/helpers/JiraInboxPane-mocks.js")).mockAppStore(),
);

describe("JiraInboxPane", () => {
  registerJiraInboxPaneHooks();

  describe("failure reporting and stale answers", () => {
    const issueRef = (issueId: string, issueKey: string) => ({
      provider: "jira" as const,
      connectionId: "jira-1",
      issueId,
      issueKey,
    });
    function twoIssues() {
      transport.searchJiraIssues.mockResolvedValue([
        { ref: issueRef("1001", "ENG-1"), summary: "First issue" },
        { ref: issueRef("1002", "ENG-2"), summary: "Second issue" },
      ]);
      transport.getJiraIssue.mockImplementation(async ({ issueId }: { issueId: string }) => ({
        ref: issueRef(issueId, issueId === "1001" ? "ENG-1" : "ENG-2"),
        summary: issueId === "1001" ? "First issue" : "Second issue",
        status: "Open",
        description: "",
        attachments: [],
      }));
    }
    async function mountWithTwoIssues() {
      twoIssues();
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
      await flushPromises();
      await wrapper.find("form.jira-search").trigger("submit");
      await flushPromises();
      return wrapper;
    }
    async function openIssueRow(wrapper: ReturnType<typeof mount>, index: number) {
      await wrapper.findAll(".jira-issue")[index]!.trigger("click");
      await flushPromises();
    }

    test("strips the IPC wrapper and the error class from the reason and logs context and code only", async () => {
      answerFirstOpenSearch();
      const logRenderer = vi.fn();
      (window as unknown as { strideterm?: unknown }).strideterm = { logRenderer };
      try {
        transport.searchJiraIssues.mockRejectedValueOnce(
          Object.assign(new Error("Error invoking remote method 'jira:search': JiraRequestError: Query is invalid"), {
            code: "unknown",
          }),
        );
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
        await flushPromises();
        await wrapper.find("form.jira-search").trigger("submit");
        await flushPromises();
        expect(wrapper.find('[role="alert"]').text()).toContain("Jira search failed: Query is invalid");
        expect(wrapper.find('[role="alert"]').text()).not.toContain("JiraRequestError");
        expect(logRenderer).toHaveBeenCalledWith(
          "warn",
          "[jira] Jira search failed",
          expect.objectContaining({ context: "Jira search failed", code: "unknown" }),
        );
        expect(JSON.stringify(logRenderer.mock.calls)).not.toContain("Query is invalid");
      } finally {
        delete (window as unknown as { strideterm?: unknown }).strideterm;
      }
    });

    test("a new failure clears the previous Retry-After instead of attaching it to another error", async () => {
      answerFirstOpenSearch();
      transport.searchJiraIssues
        .mockRejectedValueOnce(desktopJiraFailure("Throttled.", "rate-limited", 4000))
        .mockRejectedValueOnce(new Error("Plain failure"));
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      await wrapper.find("form.jira-search").trigger("submit");
      await flushPromises();
      expect(wrapper.get(".jira-error__countdown").text()).toContain("4 s");
      await wrapper.find("form.jira-search").trigger("submit");
      await flushPromises();
      expect(wrapper.find('[role="alert"]').text()).toContain("Plain failure");
      expect(wrapper.find(".jira-error__countdown").exists()).toBe(false);
    });

    test("an access failure in the desktop shape purges the cached board and says why", async () => {
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
      await flushPromises();
      await wrapper
        .findAll(".jira-view-tab")
        .find((tab) => tab.text() === "Board")!
        .trigger("click");
      await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
      expect(wrapper.find(".jira-board-issue").exists()).toBe(true);
      transport.listJiraBoardQuickFilters.mockResolvedValue({ filters: [], hasMore: false });
      transport.getJiraBoardView.mockRejectedValueOnce(
        desktopJiraFailure("Jira says this token expired.", "auth-expired"),
      );
      await wrapper.get(".jira-head__refresh").trigger("click");
      await flushPromises();
      expect(wrapper.find(".jira-board-issue").exists()).toBe(false);
      expect(wrapper.get(".jira-sign-in-card").text()).toContain("Sign-in expired for");
      expect(wrapper.find(".jira-error").exists()).toBe(false);
      wrapper.unmount();
    });

    test("an access failure while opening an issue closes the detail and keeps the status label", async () => {
      const wrapper = await mountWithTwoIssues();
      transport.getJiraIssue.mockReset().mockRejectedValue(desktopJiraFailure("Revoked.", "permission-denied"));
      await openIssueRow(wrapper, 0);
      expect(wrapper.find(".jira-detail-header").exists()).toBe(false);
      expect(wrapper.find('[role="alert"]').text()).toContain("Could not load issue details: Revoked.");
      expect(wrapper.find('[role="alert"]').text()).toContain("Jira permission denied");
      wrapper.unmount();
    });

    test("a write that finishes after switching issues does not clear the draft of the issue on screen", async () => {
      const wrapper = await mountWithTwoIssues();
      let finishWrite!: (value: unknown) => void;
      transport.executeJiraWrite.mockImplementationOnce(() => new Promise((resolve) => (finishWrite = resolve)));
      await openIssueRow(wrapper, 0);
      await sendComment(wrapper, "Comment for the first issue");
      expect(transport.executeJiraWrite).toHaveBeenCalledWith(
        expect.objectContaining({ ref: expect.objectContaining({ issueId: "1001" }) }),
      );
      await openIssueRow(wrapper, 1);
      await wrapper.get(COMMENT_BOX).setValue("Draft for the second issue");
      finishWrite({ ok: true, data: { status: "succeeded", journalId: "write-A" } });
      await flushPromises();
      expect((wrapper.get(COMMENT_BOX).element as HTMLTextAreaElement).value).toBe("Draft for the second issue");
      expect(wrapper.text()).not.toContain("Comment added to ENG-1.");
      await openIssueRow(wrapper, 0);
      expect((wrapper.get(COMMENT_BOX).element as HTMLTextAreaElement).value).toBe("");
      wrapper.unmount();
    });

    test("a write that fails after switching issues is reported by the banner with the issue key, not in B's form", async () => {
      const wrapper = await mountWithTwoIssues();
      let failWrite!: (value: unknown) => void;
      transport.executeJiraWrite.mockImplementationOnce(() => new Promise((resolve) => (failWrite = resolve)));
      await openIssueRow(wrapper, 0);
      await sendComment(wrapper, "Comment for the first issue");
      await openIssueRow(wrapper, 1);
      failWrite({
        ok: false,
        error: {
          code: "jira-write-unknown",
          message: "Jira may have accepted this write.",
          status: "unknown",
          journalId: "journal-A",
        },
      });
      await flushPromises();
      expect(wrapper.find(".jira-comment-composer .jira-inline-error").exists()).toBe(false);
      expect(wrapper.find(".jira-write-reconcile").exists()).toBe(false);
      expect(wrapper.find('[role="alert"]').text()).toContain("ENG-1");
      expect(wrapper.find('[role="alert"]').text()).toContain("Jira may have accepted this write.");
      await openIssueRow(wrapper, 0);
      expect(wrapper.find(".jira-write-reconcile").text()).toContain("journal-A");
      expect((wrapper.get(COMMENT_BOX).element as HTMLTextAreaElement).value).toBe("Comment for the first issue");
      wrapper.unmount();
    });

    test("transitions loaded for the previous issue never reach the issue on screen", async () => {
      const wrapper = await mountWithTwoIssues();
      let finishFirst!: (value: unknown) => void;
      transport.listJiraTransitions
        .mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
        .mockResolvedValueOnce([{ id: "99", name: "Only for B", to: "Done", requiredFields: [] }]);
      await openIssueRow(wrapper, 0);
      await wrapper.get(".jira-status-menu > summary").trigger("click");
      await flushPromises();
      await openIssueRow(wrapper, 1);
      expect((wrapper.get(".jira-status-menu").element as HTMLDetailsElement).open).toBe(false);
      await wrapper.get(".jira-status-menu > summary").trigger("click");
      await flushPromises();
      finishFirst([{ id: "31", name: "Start progress", to: "In Progress", requiredFields: [] }]);
      await flushPromises();
      expect(wrapper.findAll(".jira-status-menu [role=menuitem]").map((item) => item.text())).toEqual([
        "DoneOnly for B",
      ]);
      wrapper.unmount();
    });

    test("keeps an unknown write reconcilable per issue and finds one left by an earlier session", async () => {
      const wrapper = await mountWithTwoIssues();
      transport.getJiraWriteHistory.mockImplementation(async ({ issueId }: { issueId: string }) =>
        issueId === "1001" ? [{ id: "journal-old", state: "unknown", issueId, kind: "comment" }] : [],
      );
      await openIssueRow(wrapper, 0);
      expect(transport.getJiraWriteHistory).toHaveBeenCalledWith(
        expect.objectContaining({ connectionId: "jira-1", issueId: "1001" }),
      );
      expect(wrapper.find(".jira-write-reconcile").text()).toContain("journal-old");
      await openIssueRow(wrapper, 1);
      expect(wrapper.find(".jira-write-reconcile").exists()).toBe(false);
      await openIssueRow(wrapper, 0);
      expect(wrapper.find(".jira-write-reconcile").text()).toContain("journal-old");
      wrapper.unmount();
    });

    test("write, attachment and comment errors appear next to their forms, not in the banner", async () => {
      const wrapper = await mountWithTwoIssues();
      transport.previewJiraWrite.mockRejectedValueOnce(desktopJiraFailure("Preview refused.", "validation-failed"));
      transport.listJiraComments.mockRejectedValueOnce(new Error("Comments offline"));
      await openIssueRow(wrapper, 0);
      expect(wrapper.find(".jira-comments__notice--error").text()).toContain(
        "Could not load comments: Comments offline",
      );
      expect(wrapper.find(".jira-error").exists()).toBe(false);
      await sendComment(wrapper, "Reviewed this change.");
      expect(wrapper.find(".jira-comment-composer .jira-inline-error").text()).toContain(
        "Could not preview the comment: Preview refused.",
      );
      expect(wrapper.find(".jira-error").exists()).toBe(false);
      expect((wrapper.get(COMMENT_BOX).element as HTMLTextAreaElement).value).toBe("Reviewed this change.");
      wrapper.unmount();
    });

    test("an attachment upload failure is shown beside the issue header", async () => {
      const wrapper = await mountWithTwoIssues();
      await openIssueRow(wrapper, 0);
      transport.uploadJiraIssueAttachment.mockRejectedValueOnce(new Error("Disk is read-only"));
      await wrapper
        .findAll("button")
        .find((button) => button.text() === "Add attachment")!
        .trigger("click");
      await flushPromises();
      expect(wrapper.find(".jira-detail-header .jira-inline-error").text()).toContain(
        "Could not upload the Jira attachment: Disk is read-only",
      );
      expect(wrapper.find(".jira-error").exists()).toBe(false);
      wrapper.unmount();
    });

    test("validates the write fields on the client before sending anything", async () => {
      const wrapper = await mountWithTwoIssues();
      await openIssueRow(wrapper, 0);
      await chooseCustomSelect(wrapper, ".jira-write", "remote-link");
      await wrapper.find('.jira-write input[type="url"]').setValue("not a link");
      await wrapper.find(".jira-write input:not([type])").setValue("Review PR");
      expect(wrapper.find(".jira-write .jira-field-error").text()).toContain("http:// or https://");
      const preview = wrapper.findAll(".jira-write button").find((button) => button.text().startsWith("Review"))!;
      expect(preview.attributes("disabled")).toBeDefined();
      await wrapper.find('.jira-write input[type="url"]').setValue("https://example.com/pr/1");
      expect(wrapper.find(".jira-write .jira-field-error").exists()).toBe(false);
      expect(preview.attributes("disabled")).toBeUndefined();
      await wrapper.get(".jira-write .jira-reason__edit").trigger("click");
      const reason = wrapper.get('.jira-write input[aria-label="Reason for this change"]');
      await reason.setValue("short");
      expect(wrapper.find(".jira-write .jira-field-error").text()).toContain("at least 8 characters (5/8)");
      expect(preview.attributes("disabled")).toBeDefined();
      await reason.setValue("x".repeat(501));
      expect(wrapper.find(".jira-write .jira-field-error").text()).toContain("under 500");
      wrapper.unmount();
    });

    test("saves Jira details only when they pass the schema rules, and says which field is wrong", async () => {
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      await openSettingsView(wrapper);
      await wrapper
        .findAll("button")
        .find((button) => button.text() === "Edit")!
        .trigger("click");
      await wrapper.find('[aria-label="Link issue keys to this connection"]').setValue("app, 9bad");
      await wrapper
        .findAll(".jira-connection-edit button")
        .find((button) => button.text() === "Save details")!
        .trigger("click");
      await flushPromises();
      expect(transport.updateJiraConnectionMetadata).not.toHaveBeenCalled();
      expect(wrapper.find(".jira-connection-edit .jira-field-error").text()).toContain("9BAD");
      expect(wrapper.find(".jira-connection-edit .jira-inline-error").text()).toContain("highlighted fields");
      await wrapper.find('[aria-label="Link issue keys to this connection"]').setValue("app");
      await wrapper
        .findAll(".jira-connection-edit button")
        .find((button) => button.text() === "Save details")!
        .trigger("click");
      await flushPromises();
      expect(transport.updateJiraConnectionMetadata).toHaveBeenCalledOnce();
      expectEveryCallToMatch(jiraConnectionMetadataSchema, transport.updateJiraConnectionMetadata);
    });

    test("Test connection and Save details refresh the connection list without closing the open issue or searching again", async () => {
      const wrapper = await mountWithTwoIssues();
      await openIssueRow(wrapper, 0);
      const searches = transport.searchJiraIssues.mock.calls.length;
      const issueReads = transport.getJiraIssue.mock.calls.length;
      const connectionLists = transport.listJiraConnections.mock.calls.length;
      await wrapper
        .findAll(".jira-view-tab")
        .find((tab) => tab.text() === "Settings")!
        .trigger("click");
      await wrapper
        .findAll("button")
        .find((button) => button.text() === "Test connection")!
        .trigger("click");
      await flushPromises();
      await wrapper
        .findAll("button")
        .find((button) => button.text() === "Edit")!
        .trigger("click");
      await wrapper
        .findAll(".jira-connection-edit button")
        .find((button) => button.text() === "Save details")!
        .trigger("click");
      await flushPromises();
      expect(transport.verifyJiraConnection).toHaveBeenCalledOnce();
      expect(transport.updateJiraConnectionMetadata).toHaveBeenCalledOnce();
      expect(transport.listJiraConnections.mock.calls.length).toBeGreaterThan(connectionLists);
      await wrapper
        .findAll(".jira-view-tab")
        .find((tab) => tab.text() === "Issues")!
        .trigger("click");
      await flushPromises();
      expect(transport.searchJiraIssues.mock.calls.length).toBe(searches);
      expect(transport.getJiraIssue.mock.calls.length).toBe(issueReads);
      expect(wrapper.find(".jira-detail-header h2").text()).toBe("First issue");
      wrapper.unmount();
    });

    test("the header Connection settings opens the selected connection in this pane only, even from the Board view", async () => {
      const first = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
      const second = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
      await flushPromises();
      await first
        .findAll(".jira-view-tab")
        .find((tab) => tab.text() === "Board")!
        .trigger("click");
      await first.get(".jira-head__add").trigger("click");
      await flushPromises();
      expect(first.get(".jira-inbox").classes()).toContain("jira-inbox--settings-view");
      expect(first.get(".jira-view-tab--active").text()).toBe("Settings");
      expect(first.get(".jira-connection-panel__header").attributes("aria-expanded")).toBe("true");
      expect(first.find(".jira-setup").exists()).toBe(false);
      expect(second.get(".jira-view-tab--active").text()).toBe("Issues");
      first.unmount();
      second.unmount();
    });

    test("a saved tab whose views could not be loaded offers Retry instead of saying it is gone", async () => {
      mockStoreState.transportApi = transport;
      const view = {
        viewId: "view-board",
        kind: "board",
        connectionId: "jira-1",
        boardId: 42,
        boardName: "Engineering board",
        title: "Engineering board",
        mode: "issues",
        sprintId: null,
        quickFilterIds: [],
        assignee: null,
        doneWithinDays: null,
        createdAt: 1,
        updatedAt: 1,
      };
      transport.getJiraWorkspaceViews.mockRejectedValueOnce(new Error("Registry offline")).mockResolvedValue({
        workspaceId: "jira:ws",
        profileId: "default",
        views: [{ viewId: "issues", kind: "issues", title: "Issues" }, view],
        activeViewId: "view-board",
        syncByViewId: {},
      });
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: "view-board" } });
      await flushPromises();
      expect(wrapper.find('[role="alert"]').text()).toContain("Could not load this saved Jira tab: Registry offline");
      expect(wrapper.find('[role="alert"]').text()).not.toContain("no longer available");
      await wrapper.find('[role="alert"] button').trigger("click");
      await flushPromises();
      expect(wrapper.find(".jira-error").exists()).toBe(false);
      expect(transport.getJiraWorkspaceViews).toHaveBeenCalledTimes(2);
      wrapper.unmount();
    });

    test("connections of the previous profile are not shown when the profile changed during the load", async () => {
      let finishOld!: (value: unknown) => void;
      transport.listJiraConnections
        .mockReset()
        .mockImplementationOnce(() => new Promise((resolve) => (finishOld = resolve)))
        .mockResolvedValue([
          { id: "jira-2", label: "Other profile Jira", deployment: "data-center", webUrl: "https://other.example.com" },
        ]);
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      (mockStoreState.payload as { appState: { activeProfileId: string } }).appState.activeProfileId = "other";
      await flushPromises();
      finishOld([
        { id: "jira-1", label: "Engineering", deployment: "data-center", webUrl: "https://jira.example.com" },
      ]);
      await flushPromises();
      const labels = wrapper
        .findAllComponents(CustomSelect)
        .flatMap((select) => customSelectProps(select).options.map((option) => option.label));
      expect(labels.some((label) => label.includes("Other profile Jira"))).toBe(true);
      expect(labels.some((label) => label.includes("Engineering"))).toBe(false);
      wrapper.unmount();
    });

    test("a project scope that could not be saved is rolled back and the error stays on the picker summary", async () => {
      transport.setJiraWorkspaceProjectScope.mockRejectedValueOnce(new Error("Store locked"));
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
      await flushPromises();
      await wrapper.get(".jira-primary-project-scope > summary").trigger("click");
      await flushPromises();
      await wrapper.get('.jira-project-scope-picker__project input[type="checkbox"]').setValue(true);
      await wrapper.get(".jira-project-scope-picker__apply").trigger("click");
      await flushPromises();
      expect(wrapper.get(".jira-primary-project-scope .jira-project-scope-picker__selection").text()).toBe(
        "All projects",
      );
      expect(
        wrapper.get(".jira-primary-project-scope > summary .jira-project-scope-picker__save-error").text(),
      ).toContain("Could not save the project scope; the previous scope was restored: Store locked");
      wrapper.unmount();
    });

    test("a failed assignee search says so instead of claiming there are no users", async () => {
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
      await flushPromises();
      await wrapper
        .findAll(".jira-view-tab")
        .find((tab) => tab.text() === "Board")!
        .trigger("click");
      await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
      vi.useFakeTimers();
      try {
        transport.searchJiraUsers.mockRejectedValueOnce(desktopJiraFailure("Users are hidden.", "permission-denied"));
        const input = wrapper.get("#jira-assignee-search");
        await input.setValue("ali");
        await vi.advanceTimersByTimeAsync(300);
        await flushPromises();
        expect(wrapper.text()).toContain("Could not search Jira users: Users are hidden.");
        expect(wrapper.text()).not.toContain("No Jira users found.");
      } finally {
        vi.useRealTimers();
      }
      wrapper.unmount();
    });

    test("a refresh that the runtime rejects ends in the sync line, not in an unhandled rejection", async () => {
      mockStoreState.transportApi = transport;
      const view = {
        viewId: "view-board",
        kind: "board",
        connectionId: "jira-1",
        boardId: 42,
        boardName: "Engineering board",
        title: "Engineering board",
        mode: "issues",
        sprintId: null,
        quickFilterIds: [],
        assignee: null,
        doneWithinDays: null,
        createdAt: 1,
        updatedAt: 1,
      };
      transport.getJiraWorkspaceViews.mockResolvedValue({
        workspaceId: "jira:ws",
        profileId: "default",
        views: [{ viewId: "issues", kind: "issues", title: "Issues" }, view],
        activeViewId: "view-board",
        syncByViewId: {},
      });
      transport.refreshJiraWorkspaceViews.mockRejectedValue(new Error("Sync engine stopped"));
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      try {
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: "view-board" } });
        await flushPromises();
        await wrapper.get(".jira-head__refresh").trigger("click");
        await flushPromises();
        expect(wrapper.get(".jira-head__sync").text()).toContain("Could not refresh Jira data: Sync engine stopped");
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(unhandled).not.toHaveBeenCalled();
        wrapper.unmount();
      } finally {
        process.off("unhandledRejection", unhandled);
      }
    });

    test("opens the issue the sidebar asked for in this workspace, then clears the request", async () => {
      mockStoreState.jiraIssueOpenRequest = {
        workspaceId: "jira:ws",
        ref: { connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
        sequence: 1,
      };
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      expect(transport.getJiraIssue).toHaveBeenCalledWith(
        expect.objectContaining({ connectionId: "jira-1", issueId: "1001" }),
      );
      expect(wrapper.find(".jira-detail-header h2").text()).toBe("Fix login");
      expect(mockStoreState.jiraIssueOpenRequest).toBeNull();
      wrapper.unmount();
    });

    test("runs the search the header handed over as a quick search, then clears the request", async () => {
      mockStoreState.jiraSearchRequest = { workspaceId: "jira:ws", text: "login timeout", sequence: 1 };
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      expect(transport.searchJiraIssues).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionId: "jira-1",
          jql: 'text ~ "login" AND text ~ "timeout" ORDER BY updated DESC',
        }),
      );
      expect((wrapper.find(".jira-quick-search input").element as HTMLInputElement).value).toBe("login timeout");
      expect(mockStoreState.jiraSearchRequest).toBeNull();
      wrapper.unmount();
    });

    test("ignores an issue request for another workspace and reports a connection this profile does not have", async () => {
      mockStoreState.jiraIssueOpenRequest = {
        workspaceId: "someone-else",
        ref: { connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
        sequence: 1,
      };
      const other = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      expect(transport.getJiraIssue).not.toHaveBeenCalled();
      expect(mockStoreState.jiraIssueOpenRequest).not.toBeNull();
      other.unmount();
      mockStoreState.jiraIssueOpenRequest = {
        workspaceId: "jira:ws",
        ref: { connectionId: "missing", issueId: "1", issueKey: "NOPE-1" },
        sequence: 2,
      };
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      expect(transport.getJiraIssue).not.toHaveBeenCalled();
      expect(wrapper.find('[role="alert"]').text()).toContain("Could not open NOPE-1");
      expect(mockStoreState.jiraIssueOpenRequest).toBeNull();
      wrapper.unmount();
    });

    test("a superseded view activation after saving a board tab is not an error", async () => {
      mockStoreState.transportApi = transport;
      mockStoreState.payload = reactive({
        appState: {
          activeProfileId: "default",
          workspaces: [{ id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" }],
        },
      });
      const issuesView = { viewId: "issues", kind: "issues" as const, title: "Issues" };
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
        createdAt: 1,
        updatedAt: 1,
      };
      const savedState = {
        workspaceId: "jira:ws",
        profileId: "default",
        views: [issuesView, savedView],
        activeViewId: savedView.viewId,
        syncByViewId: {},
      };
      transport.getJiraWorkspaceViews.mockResolvedValue({ ...savedState, views: [issuesView], activeViewId: "issues" });
      transport.saveJiraWorkspaceView.mockResolvedValue(savedState);
      transport.activateView.mockRejectedValueOnce(new Error("View activation was superseded"));
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
      await flushPromises();
      await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
      await flushPromises();
      expect(transport.activateView).not.toHaveBeenCalled();
      await wrapper.get(".jira-save-board-tab").trigger("click");
      await flushPromises();
      expect(transport.activateView).toHaveBeenCalledOnce();
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain("superseded");
      wrapper.unmount();
    });

    test("an error of one profile does not stay on screen after switching profile", async () => {
      answerFirstOpenSearch();
      transport.searchJiraIssues.mockRejectedValueOnce(new Error("Old profile failure"));
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      await wrapper.find("form.jira-search").trigger("submit");
      await flushPromises();
      expect(wrapper.find('[role="alert"]').text()).toContain("Old profile failure");
      (mockStoreState.payload as { appState: { activeProfileId: string } }).appState.activeProfileId = "other";
      await flushPromises();
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
      wrapper.unmount();
    });

    test("a saved repository target that cannot be read is a notice, not a failed issue", async () => {
      const wrapper = await mountWithTwoIssues();
      transport.getJiraIssue.mockImplementation(async ({ issueId }: { issueId: string }) => ({
        ref: issueRef(issueId, "ENG-1"),
        summary: "First issue",
        projectKey: "ENG",
        status: "Open",
        description: "",
        attachments: [],
      }));
      transport.getJiraRepoBindingPreference.mockRejectedValueOnce(new Error("Preferences locked"));
      await openIssueRow(wrapper, 0);
      expect(wrapper.find(".jira-detail-header h2").text()).toBe("First issue");
      expect(wrapper.find(".jira-error").exists()).toBe(false);
      await wrapper
        .get(".jira-detail-header__actions")
        .findAll("button")
        .find((button) => button.text() === "Start development")!
        .trigger("click");
      await flushPromises();
      expect(branchPanel(wrapper).text()).toContain(
        "Could not load the saved repository target for this project: Preferences locked",
      );
      wrapper.unmount();
    });

    test("switching to All connections while a load is pending does not leave the pane busy", async () => {
      transport.listJiraConnections.mockResolvedValue([
        { id: "jira-1", label: "Engineering", deployment: "cloud", webUrl: "https://one.example" },
        { id: "jira-2", label: "Operations", deployment: "cloud", webUrl: "https://two.example" },
      ]);
      let finishSearch!: (value: unknown) => void;
      transport.searchJiraIssues.mockImplementationOnce(() => new Promise((resolve) => (finishSearch = resolve)));
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      await wrapper.find("form.jira-search").trigger("submit");
      await chooseCustomSelect(wrapper, ".jira-head", "__all__");
      finishSearch([]);
      await flushPromises();
      expect(wrapper.get(".jira-head__refresh").attributes("disabled")).toBeUndefined();
      wrapper.unmount();
    });
  });
  describe("loading states and layout stability", () => {
    const issueRef = (issueId: string, issueKey: string) => ({
      provider: "jira" as const,
      connectionId: "jira-1",
      issueId,
      issueKey,
    });
    const detailOf = (issueId: string) => ({
      ref: issueRef(issueId, issueId === "1001" ? "ENG-1" : "ENG-2"),
      summary: issueId === "1001" ? "First issue" : "Second issue",
      status: "Open",
      description: "",
      attachments: [],
    });
    async function mountWithTwoIssues() {
      transport.searchJiraIssues.mockResolvedValue([
        { ref: issueRef("1001", "ENG-1"), summary: "First issue" },
        { ref: issueRef("1002", "ENG-2"), summary: "Second issue" },
      ]);
      transport.getJiraIssue.mockImplementation(async ({ issueId }: { issueId: string }) => detailOf(issueId));
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
      await flushPromises();
      await wrapper.find("form.jira-search").trigger("submit");
      await flushPromises();
      return wrapper;
    }

    test("the sync status lives in the header slot, which stays one element while idle and while loading", async () => {
      answerFirstOpenSearch();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      let finishSearch!: (value: unknown) => void;
      transport.searchJiraIssues.mockImplementationOnce(() => new Promise((resolve) => (finishSearch = resolve)));
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      const slot = wrapper.get(".jira-head__sync");
      expect(wrapper.find(".jira-status-strip").exists()).toBe(false);
      expect(slot.attributes("aria-busy")).toBeUndefined();
      expect(slot.attributes("role")).toBe("status");
      expect(slot.attributes("aria-live")).toBe("polite");

      await wrapper.find("form.jira-search").trigger("submit");
      await flushPromises();
      await pastDelayedIndicators();
      expect(wrapper.findAll(".jira-head__sync")).toHaveLength(1);
      expect(wrapper.get(".jira-head__sync").element).toBe(slot.element);
      expect(slot.attributes("aria-busy")).toBe("true");
      expect(slot.get(".jira-head__sync-status").text()).toContain("Searching Jira issues");

      finishSearch([]);
      await flushPromises();
      expect(wrapper.get(".jira-head__sync").element).toBe(slot.element);
      await pastDelayedIndicators();
      expect(slot.attributes("aria-busy")).toBeUndefined();
      expect(slot.find(".jira-head__sync-status").exists()).toBe(false);
      wrapper.unmount();
      vi.useRealTimers();
    });

    test("no empty state renders while connections or the first search are still loading", async () => {
      let resolveConnections!: (value: unknown) => void;
      const connections = [{ id: "jira-1", label: "Engineering", deployment: "cloud", webUrl: "https://one.example" }];
      transport.listJiraConnections.mockReset().mockImplementation(() => new Promise((r) => (resolveConnections = r)));
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      expect(wrapper.find(".jira-empty--search").exists()).toBe(false);
      expect(wrapper.find(".jira-skeleton").exists()).toBe(true);

      let finishSearch!: (value: unknown) => void;
      transport.searchJiraIssues.mockImplementationOnce(() => new Promise((resolve) => (finishSearch = resolve)));
      resolveConnections(connections);
      await flushPromises();
      expect(wrapper.find(".jira-empty--search").exists()).toBe(false);
      expect(wrapper.find(".jira-skeleton").exists()).toBe(true);
      finishSearch([]);
      await flushPromises();
      expect(wrapper.find(".jira-empty--search").text()).toContain("No matching Jira issues");

      transport.searchJiraIssues.mockImplementationOnce(() => new Promise((resolve) => (finishSearch = resolve)));
      await wrapper.find("form.jira-search").trigger("submit");
      await flushPromises();
      expect(wrapper.find(".jira-skeleton").exists()).toBe(true);
      finishSearch([]);
      await flushPromises();
      expect(wrapper.find(".jira-empty--search").text()).toContain("No matching Jira issues");
      wrapper.unmount();
    });

    test("a list that is being searched again keeps its rows, dimmed and marked busy", async () => {
      const wrapper = await mountWithTwoIssues();
      const rowsBefore = wrapper.findAll(".jira-issue");
      expect(rowsBefore).toHaveLength(2);
      expect(wrapper.get(".jira-results").attributes("aria-busy")).toBeUndefined();
      let finishSearch!: (value: unknown) => void;
      transport.searchJiraIssues.mockImplementationOnce(() => new Promise((resolve) => (finishSearch = resolve)));
      await wrapper.find("form.jira-search").trigger("submit");
      await flushPromises();
      expect(wrapper.get(".jira-results").attributes("aria-busy")).toBe("true");
      expect(wrapper.findAll(".jira-issue")).toHaveLength(2);
      expect(wrapper.findAll(".jira-issue")[0]!.element).toBe(rowsBefore[0]!.element);
      expect(wrapper.find(".jira-empty--search").exists()).toBe(false);
      finishSearch([]);
      await flushPromises();
      expect(wrapper.get(".jira-results").attributes("aria-busy")).toBeUndefined();
      wrapper.unmount();
    });

    test("openIssue keeps the previous issue on screen until the next one resolves", async () => {
      const wrapper = await mountWithTwoIssues();
      await wrapper.findAll(".jira-issue")[0]!.trigger("click");
      await flushPromises();
      expect(wrapper.get(".jira-detail-header h2").text()).toBe("First issue");

      let resolveSecond!: (value: unknown) => void;
      transport.getJiraIssue.mockImplementation(({ issueId }: { issueId: string }) =>
        issueId === "1002" ? new Promise((resolve) => (resolveSecond = resolve)) : Promise.resolve(detailOf(issueId)),
      );
      await wrapper.findAll(".jira-issue")[1]!.trigger("click");
      await flushPromises();
      expect(wrapper.get(".jira-detail-header h2").text()).toBe("First issue");
      expect(wrapper.get(".jira-detail").attributes("aria-busy")).toBe("true");
      expect(wrapper.get(".jira-detail").attributes("data-selected")).toBe("true");
      expect(wrapper.findAll(".jira-issue")[1]!.classes()).toContain("selected");

      resolveSecond(detailOf("1002"));
      await flushPromises();
      expect(wrapper.get(".jira-detail-header h2").text()).toBe("Second issue");
      expect(wrapper.get(".jira-detail").attributes("aria-busy")).toBeUndefined();
      wrapper.unmount();
    });

    test("sending a comment leaves the Search button and the project picker alone", async () => {
      const wrapper = await mountWithTwoIssues();
      await wrapper.findAll(".jira-issue")[0]!.trigger("click");
      await flushPromises();
      await wrapper.get(".jira-quick-search input").setValue("login");
      await wrapper.get(COMMENT_BOX).setValue("Looks good to me");
      let finishWrite!: (value: unknown) => void;
      transport.executeJiraWrite.mockImplementationOnce(() => new Promise((resolve) => (finishWrite = resolve)));
      const searchButton = wrapper.get(".jira-quick-search button");
      const labelBefore = searchButton.text();
      const sendButton = () => wrapper.get(".jira-comment-composer button[type=submit]");
      const widthBefore = sendButton().text();
      await wrapper.get(".jira-comment-composer").trigger("submit");
      await flushPromises();

      expect(searchButton.text()).toBe(labelBefore);
      expect(searchButton.attributes("disabled")).toBeUndefined();
      expect(searchButton.attributes("aria-busy")).toBeUndefined();
      expect(wrapper.getComponent({ name: "JiraProjectScopePicker" }).props("disabled")).toBeFalsy();
      expect(sendButton().attributes("aria-busy")).toBe("true");
      expect(sendButton().text()).toBe(widthBefore);
      expect(
        wrapper
          .findAll(".jira-comment-composer button")
          .find((button) => button.text() === "Discard")!
          .attributes("disabled"),
      ).toBeDefined();

      finishWrite({ ok: true, data: { status: "succeeded", journalId: "write-1" } });
      await flushPromises();
      wrapper.unmount();
    });

    test("the status menu opens at once with a loading row and then lists the transitions", async () => {
      let resolveTransitions!: (value: unknown) => void;
      transport.listJiraTransitions.mockImplementationOnce(
        () => new Promise((resolve) => (resolveTransitions = resolve)),
      );
      const wrapper = await mountWithTwoIssues();
      await wrapper.findAll(".jira-issue")[0]!.trigger("click");
      await flushPromises();
      await wrapper.get(".jira-status-menu > summary").trigger("click");
      await flushPromises();
      expect((wrapper.get(".jira-status-menu").element as HTMLDetailsElement).open).toBe(true);
      expect(wrapper.get(".jira-status-menu .jira-menu__note").text()).toContain("Loading transitions");
      expect(wrapper.findAll(".jira-status-menu [role=menuitem]")).toHaveLength(0);
      resolveTransitions([{ id: "7", name: "Finish", to: "Done", requiredFields: [] }]);
      await flushPromises();
      expect(wrapper.find(".jira-status-menu .jira-menu__note").exists()).toBe(false);
      expect(wrapper.findAll(".jira-status-menu [role=menuitem]").map((item) => item.text())).toEqual(["DoneFinish"]);
      wrapper.unmount();
    });

    test("a failed background sync shows how long ago, why, and when it retries, in the fixed sync line", async () => {
      mockStoreState.transportApi = transport;
      mockStoreState.isMobileSession = true;
      const savedView = {
        viewId: "saved-personal-failed-refresh",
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
      const failedAt = Date.now() - 2 * 60_000;
      const state: JiraWorkspaceViewsState = {
        workspaceId: "jira:ws",
        profileId: "default",
        views: [{ viewId: "issues", kind: "issues", title: "Issues" }, savedView],
        activeViewId: savedView.viewId,
        syncByViewId: {
          [savedView.viewId]: {
            state: "error",
            error: "Jira is unavailable.",
            failedAt,
            code: "rate-limited",
            retryAfterMs: 10 * 60_000,
          },
        },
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
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId } });
      await flushPromises();
      const line = wrapper.get(".jira-head__sync");
      expect(line.text()).toContain("Last refresh failed 2m ago");
      expect(line.text()).toContain("Jira rate limit reached");
      expect(line.text()).toMatch(/retrying in \d+ s/);
      wrapper.unmount();
    });
  });
});
