import { describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { reactive } from "vue";
import { readJiraViewPreferences } from "./jira/jira-view-preferences.js";
import {
  jiraOwnIssuesQuerySchema,
  jiraWriteExecuteSchema,
  jiraWritePreviewSchema,
} from "../../../electron/backend/ipc-schemas.js";
import JiraInboxPane from "./JiraInboxPane.vue";
import { transport, mockStoreState } from "../../../test/helpers/JiraInboxPane-mocks.js";
import {
  registerJiraInboxPaneHooks,
  expectEveryCallToMatch,
  COMMENT_BOX,
  chooseCustomSelect,
  answerFirstOpenSearch,
  desktopJiraFailure,
  openSettingsView,
  branchPanel,
  sendComment,
  showBoardView,
} from "../../../test/helpers/JiraInboxPane-harness.js";

vi.mock("../../stores/app.js", async () =>
  (await import("../../../test/helpers/JiraInboxPane-mocks.js")).mockAppStore(),
);

/** Opens the status menu of the open issue and picks the transition that leads to `target`. */
async function pickStatus(wrapper: ReturnType<typeof mount>, target: string) {
  await wrapper.get(".jira-status-menu > summary").trigger("click");
  await flushPromises();
  const item = wrapper
    .findAll(".jira-status-menu [role=menuitem]")
    .find((candidate) => candidate.text().includes(target));
  if (!item) throw new Error(`The status menu has no transition to ${target}.`);
  await item.trigger("click");
  await flushPromises();
}

describe("JiraInboxPane", () => {
  registerJiraInboxPaneHooks();

  describe("daily-use flows", () => {
    const issueRef = (issueId: string, issueKey: string) => ({
      provider: "jira" as const,
      connectionId: "jira-1",
      issueId,
      issueKey,
    });
    function twoIssues() {
      transport.searchJiraIssues.mockResolvedValue([
        { ref: issueRef("1001", "ENG-1"), summary: "First issue", status: "Open" },
        { ref: issueRef("1002", "ENG-2"), summary: "Second issue", status: "Open" },
      ]);
      transport.getJiraIssue.mockImplementation(async ({ issueId }: { issueId: string }) => ({
        ref: issueRef(issueId, issueId === "1001" ? "ENG-1" : "ENG-2"),
        summary: issueId === "1001" ? "First issue" : "Second issue",
        status: "Open",
        description: "",
        attachments: [],
        url: `https://jira.example.com/browse/${issueId === "1001" ? "ENG-1" : "ENG-2"}`,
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
    const assignMenuItem = (wrapper: ReturnType<typeof mount>, label: string) =>
      wrapper.findAll(".jira-assign-menu [role=menuitem]").find((item) => item.text().includes(label))!;
    async function key(target: { trigger: (event: string, init?: object) => Promise<unknown> }, name: string) {
      await target.trigger("keydown", { key: name });
      await flushPromises();
    }

    describe("assigning", () => {
      test("Assign to me previews and executes the me assignee after one Confirm", async () => {
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        await wrapper.get(".jira-assign-menu > summary").trigger("click");
        await assignMenuItem(wrapper, "Assign to me").trigger("click");
        await flushPromises();
        const card = wrapper.get(".jira-write-card");
        expect(card.get(".jira-write-card__question").text()).toBe("Assign ENG-1 to me (Alice)?");
        expect(card.get(".jira-reason__summary").text()).toContain("Assign ENG-1 to me");
        await card.get("button.jira-write-card__confirm").trigger("click");
        await flushPromises();
        expect(transport.previewJiraWrite).toHaveBeenCalledWith({
          action: "assign",
          ref: expect.objectContaining({ issueId: "1001" }),
          assignee: { kind: "me" },
          intent: "Assign ENG-1 to me",
        });
        expect(transport.executeJiraWrite).toHaveBeenCalledWith(
          expect.objectContaining({ action: "assign", assignee: { kind: "me" } }),
        );
        expectEveryCallToMatch(jiraWritePreviewSchema, transport.previewJiraWrite);
        expectEveryCallToMatch(jiraWriteExecuteSchema, transport.executeJiraWrite);
        expect(wrapper.find(".jira-write-card").exists()).toBe(false);
        expect(wrapper.get(".jira-write-feedback").text()).toContain("Assigned ENG-1 to me.");
        expect(document.activeElement).toBe(wrapper.get(".jira-assign-menu > summary").element);
        wrapper.unmount();
      });

      test("Unassign sends the unassigned assignee", async () => {
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        await wrapper.get(".jira-assign-menu > summary").trigger("click");
        await assignMenuItem(wrapper, "Unassign").trigger("click");
        await flushPromises();
        expect(wrapper.get(".jira-write-card__question").text()).toBe("Unassign ENG-1?");
        await wrapper.get("button.jira-write-card__confirm").trigger("click");
        await flushPromises();
        expect(transport.previewJiraWrite).toHaveBeenCalledWith(
          expect.objectContaining({ action: "assign", assignee: { kind: "unassigned" }, intent: "Unassign ENG-1" }),
        );
        expectEveryCallToMatch(jiraWritePreviewSchema, transport.previewJiraWrite);
        expectEveryCallToMatch(jiraWriteExecuteSchema, transport.executeJiraWrite);
        wrapper.unmount();
      });

      test("a user found by search is assigned by id", async () => {
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        transport.searchJiraUsers.mockResolvedValueOnce([
          { kind: "data-center", name: "bob", displayName: "Bob Builder" },
        ]);
        await wrapper.get(".jira-assign-menu > summary").trigger("click");
        await flushPromises();
        await wrapper.get(".jira-assign-search input").setValue("bob");
        await new Promise((resolve) => setTimeout(resolve, 320));
        await flushPromises();
        expect(transport.searchJiraUsers).toHaveBeenCalledWith({ connectionId: "jira-1", query: "bob", limit: 25 });
        await assignMenuItem(wrapper, "Bob Builder").trigger("click");
        await flushPromises();
        expect(wrapper.get(".jira-write-card__question").text()).toBe("Assign ENG-1 to Bob Builder?");
        await wrapper.get("button.jira-write-card__confirm").trigger("click");
        await flushPromises();
        expect(transport.previewJiraWrite).toHaveBeenCalledWith(
          expect.objectContaining({
            action: "assign",
            assignee: { kind: "user", id: "bob", displayName: "Bob Builder" },
            intent: "Assign ENG-1 to Bob Builder",
          }),
        );
        expectEveryCallToMatch(jiraWritePreviewSchema, transport.previewJiraWrite);
        expectEveryCallToMatch(jiraWriteExecuteSchema, transport.executeJiraWrite);
        wrapper.unmount();
      });

      test("a failed user search says so instead of showing an empty list", async () => {
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        transport.searchJiraUsers.mockRejectedValueOnce(new Error("Directory offline"));
        await wrapper.get(".jira-assign-menu > summary").trigger("click");
        await flushPromises();
        await wrapper.get(".jira-assign-search input").setValue("bob");
        await new Promise((resolve) => setTimeout(resolve, 320));
        await flushPromises();
        expect(wrapper.get(".jira-assign-menu [role=alert]").text()).toContain("Directory offline");
        expect(wrapper.get(".jira-assign-menu").text()).not.toContain("No Jira users found.");
        wrapper.unmount();
      });

      test("without a chosen Jira identity, Assign to me asks for it instead of previewing", async () => {
        transport.listJiraConnections.mockResolvedValue([
          {
            id: "jira-1",
            label: "Engineering",
            deployment: "data-center",
            webUrl: "https://jira.example.com",
            accountPurpose: "technical",
            verifiedIdentity: { displayName: "Build Bot" },
          },
        ]);
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        const item = assignMenuItem(wrapper, "Assign to me");
        expect(item.text()).toContain("Choose your Jira identity first");
        await wrapper.get(".jira-assign-menu > summary").trigger("click");
        await item.trigger("click");
        await flushPromises();
        expect(wrapper.find(".jira-write-card").exists()).toBe(false);
        expect(wrapper.find(".jira-human-identity-setup").exists()).toBe(true);
        expect(transport.previewJiraWrite).not.toHaveBeenCalled();
        wrapper.unmount();
      });
    });

    describe("drafts and the reason", () => {
      test("a comment draft and its edited reason survive switching issues", async () => {
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        await wrapper.get(COMMENT_BOX).setValue("Half-written thought about the first issue");
        await wrapper.get(".jira-comment-composer .jira-reason__edit").trigger("click");
        await wrapper
          .get('.jira-comment-composer input[aria-label="Reason for this change"]')
          .setValue("Thinking aloud");
        await openIssueRow(wrapper, 1);
        expect((wrapper.get(COMMENT_BOX).element as HTMLTextAreaElement).value).toBe("");
        await wrapper.get(COMMENT_BOX).setValue("Different words for the second");
        expect(wrapper.get(".jira-comment-composer .jira-reason__text").text()).toBe("Comment on ENG-2");
        await openIssueRow(wrapper, 0);
        expect((wrapper.get(COMMENT_BOX).element as HTMLTextAreaElement).value).toBe(
          "Half-written thought about the first issue",
        );
        expect(wrapper.get(".jira-comment-composer .jira-reason__text").text()).toBe("Thinking aloud");
        await openIssueRow(wrapper, 1);
        expect((wrapper.get(COMMENT_BOX).element as HTMLTextAreaElement).value).toBe("Different words for the second");
        wrapper.unmount();
      });

      test("closing the detail with Escape keeps the draft for the next time", async () => {
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        await wrapper.get(COMMENT_BOX).setValue("Do not lose me");
        await key(wrapper.get(".jira-detail-header"), "Escape");
        expect(wrapper.find(".jira-detail-header").exists()).toBe(false);
        await openIssueRow(wrapper, 0);
        expect((wrapper.get(COMMENT_BOX).element as HTMLTextAreaElement).value).toBe("Do not lose me");
        wrapper.unmount();
      });

      test("discarding a draft asks first and only clears it after the answer is yes", async () => {
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        await wrapper.get(COMMENT_BOX).setValue("Maybe delete this");
        const discard = () =>
          wrapper.findAll(".jira-comment-composer button").find((button) => button.text() === "Discard")!;
        transport.confirmInApp.mockResolvedValueOnce(false);
        await discard().trigger("click");
        await flushPromises();
        expect(transport.confirmInApp).toHaveBeenCalledWith(
          expect.objectContaining({ title: "Discard this comment?", danger: true }),
        );
        expect((wrapper.get(COMMENT_BOX).element as HTMLTextAreaElement).value).toBe("Maybe delete this");
        await discard().trigger("click");
        await flushPromises();
        expect((wrapper.get(COMMENT_BOX).element as HTMLTextAreaElement).value).toBe("");
        expect(document.activeElement).toBe(wrapper.get(COMMENT_BOX).element);
        wrapper.unmount();
      });

      test("a reason under 8 characters is explained with a counter and blocks sending", async () => {
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        await wrapper.get(COMMENT_BOX).setValue("A real comment");
        expect(wrapper.get(".jira-comment-composer .jira-reason__summary").text()).toContain("Comment on ENG-1");
        const send = () => wrapper.get(".jira-comment-composer button[type=submit]");
        expect(send().attributes("disabled")).toBeUndefined();
        await wrapper.get(".jira-comment-composer .jira-reason__edit").trigger("click");
        await wrapper.get('.jira-comment-composer input[aria-label="Reason for this change"]').setValue("short");
        expect(wrapper.get(".jira-comment-composer .jira-field-error").text()).toContain("at least 8 characters (5/8)");
        expect(wrapper.get(".jira-comment-composer .jira-reason__counter").text()).toBe("5 / 8+");
        expect(send().attributes("disabled")).toBeDefined();
        await wrapper.get(".jira-comment-composer").trigger("submit");
        await flushPromises();
        expect(transport.previewJiraWrite).not.toHaveBeenCalled();
        await wrapper
          .get('.jira-comment-composer input[aria-label="Reason for this change"]')
          .setValue("Agreed in the standup");
        expect(send().attributes("disabled")).toBeUndefined();
        await wrapper.get(".jira-comment-composer").trigger("submit");
        await flushPromises();
        expect(transport.previewJiraWrite).toHaveBeenCalledWith(
          expect.objectContaining({ action: "comment", intent: "Agreed in the standup" }),
        );
        wrapper.unmount();
      });

      test("Ctrl+Enter sends the comment and focus moves to the new comment", async () => {
        const wrapper = await mountWithTwoIssues();
        transport.listJiraComments.mockResolvedValue([
          { id: "c1", author: "Alice", body: "Earlier", created: "2026-10-01T10:00:00Z" },
        ]);
        await openIssueRow(wrapper, 0);
        transport.listJiraComments.mockResolvedValue([
          { id: "c1", author: "Alice", body: "Earlier", created: "2026-10-01T10:00:00Z" },
          { id: "c2", author: "Build Bot", body: "Ship it", created: "2026-11-01T10:00:00Z" },
        ]);
        await wrapper.get(COMMENT_BOX).setValue("Ship it");
        await wrapper.get(COMMENT_BOX).trigger("keydown", { key: "Enter", ctrlKey: true });
        await flushPromises();
        expect(transport.executeJiraWrite).toHaveBeenCalledWith(expect.objectContaining({ action: "comment" }));
        expect((wrapper.get(COMMENT_BOX).element as HTMLTextAreaElement).value).toBe("");
        const comments = wrapper.findAll(".jira-comment");
        expect(comments).toHaveLength(2);
        expect(document.activeElement).toBe(comments[1]!.element);
        wrapper.unmount();
      });

      test("copying the key or the link confirms briefly without moving the layout", async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        const more = wrapper.get(".jira-detail-header__actions > details:last-child");
        await more
          .findAll("[role=menuitem]")
          .find((item) => item.text() === "Copy key")!
          .trigger("click");
        await flushPromises();
        expect(writeText).toHaveBeenLastCalledWith("ENG-1");
        expect(wrapper.get(".jira-write-feedback").text()).toContain("Copied ENG-1");
        await more
          .findAll("[role=menuitem]")
          .find((item) => item.text() === "Copy link")!
          .trigger("click");
        await flushPromises();
        expect(writeText).toHaveBeenLastCalledWith("https://jira.example.com/browse/ENG-1");
        writeText.mockRejectedValueOnce(new Error("Clipboard blocked"));
        await more
          .findAll("[role=menuitem]")
          .find((item) => item.text() === "Copy key")!
          .trigger("click");
        await flushPromises();
        expect(wrapper.get(".jira-detail-header .jira-inline-error").text()).toContain("Clipboard blocked");
        wrapper.unmount();
      });

      test("Cancel closes the status confirmation and returns focus to the status pill", async () => {
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        await pickStatus(wrapper, "In Progress");
        expect(wrapper.find(".jira-write-card").exists()).toBe(true);
        await wrapper
          .get(".jira-write-card")
          .findAll("button")
          .find((button) => button.text() === "Cancel")!
          .trigger("click");
        await flushPromises();
        expect(wrapper.find(".jira-write-card").exists()).toBe(false);
        expect(document.activeElement).toBe(wrapper.get(".jira-status-menu > summary").element);
        expect(transport.previewJiraWrite).not.toHaveBeenCalled();
        wrapper.unmount();
      });
    });

    describe("keyboard", () => {
      test("the list is one Tab stop; j/k and the arrows move focus, Enter opens, Escape closes and returns", async () => {
        const wrapper = await mountWithTwoIssues();
        const rows = () => wrapper.findAll(".jira-issue");
        expect(rows().filter((row) => row.attributes("tabindex") === "0")).toHaveLength(1);
        expect(rows()[0]!.attributes("tabindex")).toBe("0");
        expect(rows()[1]!.attributes("tabindex")).toBe("-1");
        (rows()[0]!.element as HTMLElement).focus();
        await key(rows()[0]!, "j");
        expect(document.activeElement).toBe(rows()[1]!.element);
        expect(rows()[1]!.attributes("tabindex")).toBe("0");
        expect(rows()[0]!.attributes("tabindex")).toBe("-1");
        await key(rows()[1]!, "ArrowUp");
        expect(document.activeElement).toBe(rows()[0]!.element);
        await key(rows()[0]!, "k");
        expect(document.activeElement).toBe(rows()[0]!.element);
        await key(rows()[0]!, "ArrowDown");
        expect(document.activeElement).toBe(rows()[1]!.element);
        expect(wrapper.find(".jira-detail-header").exists()).toBe(false);

        await key(rows()[1]!, "Enter");
        expect(wrapper.get(".jira-detail-header h2").text()).toBe("Second issue");
        expect(document.activeElement).toBe(rows()[1]!.element);
        await key(rows()[1]!, "k");
        expect(document.activeElement).toBe(rows()[0]!.element);
        expect(wrapper.get(".jira-detail-header h2").text()).toBe("First issue");

        await wrapper.get(".jira-detail-header h2").trigger("keydown", { key: "Escape" });
        await flushPromises();
        expect(wrapper.find(".jira-detail-header").exists()).toBe(false);
        expect(document.activeElement).toBe(rows()[0]!.element);
        wrapper.unmount();
      });

      test("keys are ignored while typing in a field, and Escape still closes the detail", async () => {
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        const search = wrapper.get('input[aria-label="Search Jira by issue key or words"]');
        (search.element as HTMLInputElement).focus();
        const typed = new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true });
        search.element.dispatchEvent(typed);
        const slash = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
        search.element.dispatchEvent(slash);
        expect(typed.defaultPrevented).toBe(false);
        expect(slash.defaultPrevented).toBe(false);
        expect(document.activeElement).toBe(search.element);
        const comment = wrapper.get(COMMENT_BOX);
        const inComposer = new KeyboardEvent("keydown", { key: "k", bubbles: true, cancelable: true });
        comment.element.dispatchEvent(inComposer);
        expect(inComposer.defaultPrevented).toBe(false);
        expect(wrapper.get(".jira-detail-header h2").text()).toBe("First issue");
        await key(comment, "Escape");
        expect(wrapper.find(".jira-detail-header").exists()).toBe(true);
        await key(search, "Escape");
        expect(wrapper.find(".jira-detail-header").exists()).toBe(true);
        await key(wrapper.get(".jira-detail-header"), "Escape");
        expect(wrapper.find(".jira-detail-header").exists()).toBe(false);
        wrapper.unmount();
      });

      test("Escape during an IME composition never closes the detail", async () => {
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        await wrapper.get(".jira-detail-header").trigger("keydown", { key: "Escape", isComposing: true });
        await flushPromises();
        expect(wrapper.find(".jira-detail-header").exists()).toBe(true);
        wrapper.unmount();
      });

      test("a slash focuses the quick search from the list but never takes the key outside the pane", async () => {
        const wrapper = await mountWithTwoIssues();
        const row = wrapper.findAll(".jira-issue")[0]!;
        (row.element as HTMLElement).focus();
        const inside = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
        row.element.dispatchEvent(inside);
        await flushPromises();
        expect(inside.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(
          wrapper.get('input[aria-label="Search Jira by issue key or words"]').element,
        );

        const outside = document.createElement("div");
        outside.tabIndex = 0;
        document.body.appendChild(outside);
        outside.focus();
        const away = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
        outside.dispatchEvent(away);
        const arrow = new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true });
        outside.dispatchEvent(arrow);
        const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        outside.dispatchEvent(escape);
        expect(away.defaultPrevented).toBe(false);
        expect(arrow.defaultPrevented).toBe(false);
        expect(escape.defaultPrevented).toBe(false);
        expect(document.activeElement).toBe(outside);
        outside.remove();
        wrapper.unmount();
      });

      test("Escape on an action button closes the issue", async () => {
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        const comment = wrapper.get(".jira-detail-header__actions a");
        await comment.trigger("focusin");
        await key(comment, "Escape");
        expect(wrapper.find(".jira-detail-header").exists()).toBe(false);
        wrapper.unmount();
      });

      test("on a board, arrows move within a column and between columns, and j/k step the open drawer", async () => {
        const card = (issueId: string, key: string, status: string, statusId: string) => ({
          ref: issueRef(issueId, key),
          summary: `Card ${key}`,
          status,
          statusId,
        });
        transport.getJiraBoardView.mockResolvedValue({
          boardId: 42,
          mode: "issues",
          columns: [
            { name: "To Do", statuses: [{ id: "1", name: "Open" }] },
            { name: "Doing", statuses: [{ id: "2", name: "In Progress" }] },
          ],
          issues: [
            card("1", "ENG-1", "Open", "1"),
            card("2", "ENG-2", "Open", "1"),
            card("3", "ENG-3", "In Progress", "2"),
            card("4", "ENG-4", "In Progress", "2"),
          ],
          hasMore: false,
        });
        transport.getJiraIssue.mockImplementation(async ({ issueId }: { issueId: string }) => ({
          ref: issueRef(issueId, `ENG-${issueId}`),
          summary: `Card ENG-${issueId}`,
          status: "Open",
        }));
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
        await flushPromises();
        await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
        const cards = () => wrapper.findAll(".jira-board-issue");
        expect(cards().filter((item) => item.attributes("tabindex") === "0")).toHaveLength(1);
        (cards()[0]!.element as HTMLElement).focus();
        await key(cards()[0]!, "ArrowDown");
        expect(document.activeElement).toBe(cards()[1]!.element);
        await key(cards()[1]!, "ArrowRight");
        expect(document.activeElement).toBe(cards()[3]!.element);
        await key(cards()[3]!, "ArrowLeft");
        expect(document.activeElement).toBe(cards()[1]!.element);
        await key(cards()[1]!, "ArrowDown");
        expect(document.activeElement).toBe(cards()[1]!.element);
        await key(cards()[1]!, "ArrowRight");
        await key(cards()[3]!, "k");
        expect(document.activeElement).toBe(cards()[2]!.element);

        await key(cards()[2]!, "Enter");
        expect(wrapper.get(".jira-inbox").classes()).toContain("jira-inbox--board-drawer");
        expect(wrapper.get(".jira-board-drawer h2").text()).toBe("Card ENG-3");
        await key(cards()[2]!, "j");
        expect(wrapper.get(".jira-board-drawer h2").text()).toBe("Card ENG-4");
        expect(document.activeElement).toBe(cards()[3]!.element);
        await key(cards()[3]!, "Escape");
        expect(wrapper.find(".jira-board-drawer").exists()).toBe(false);
        expect(wrapper.findAll(".jira-board-column")).toHaveLength(2);
        expect(document.activeElement).toBe(cards()[3]!.element);
        wrapper.unmount();
      });
    });

    describe("expired sign-in and rate limits", () => {
      const cloudConnection = {
        id: "cloud-1",
        label: "Cloud site",
        deployment: "cloud",
        webUrl: "https://example.atlassian.net",
        auth: { kind: "cloud-api-token", email: "me@example.com" },
        status: "needs-login",
        verifiedIdentity: { displayName: "Alice" },
      };

      test("a connection that needs login shows one card and Sign in again opens its credentials form with the token focused", async () => {
        transport.listJiraConnections.mockResolvedValue([cloudConnection]);
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
        await flushPromises();
        const card = wrapper.get(".jira-sign-in-card");
        expect(card.get("h3").text()).toBe("Sign-in expired for Cloud site");
        expect(wrapper.get(".jira-inbox").classes()).toContain("jira-inbox--sign-in");
        expect(card.findAll("button").map((button) => button.text())).toEqual(["Sign in again", "Open Jira settings"]);
        await card.get(".jira-sign-in-card__primary").trigger("click");
        await flushPromises();
        expect(wrapper.get(".jira-inbox").classes()).toContain("jira-inbox--settings-view");
        expect(wrapper.find(".jira-sign-in-card").exists()).toBe(false);
        expect(wrapper.get(".jira-connection-edit-card__tab--active").text()).toBe("Connection");
        expect((wrapper.get(".jira-setup input[type=email]").element as HTMLInputElement).value).toBe("me@example.com");
        expect(document.activeElement).toBe(wrapper.get(".jira-setup input[type=password]").element);
        wrapper.unmount();
      });

      test("the sign-in failure is shown once, on the card, not as a second banner", async () => {
        answerFirstOpenSearch();
        transport.searchJiraIssues.mockRejectedValueOnce(desktopJiraFailure("Sign-in expired.", "auth-expired"));
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
        await flushPromises();
        await wrapper.find("form.jira-search").trigger("submit");
        await flushPromises();
        expect(wrapper.find(".jira-sign-in-card").exists()).toBe(true);
        expect(wrapper.find(".jira-error").exists()).toBe(false);
        wrapper.unmount();
      });

      test("Data Center sign-in again opens the credentials form with the token field focused", async () => {
        transport.listJiraConnections.mockResolvedValue([
          {
            id: "dc-1",
            label: "Jira DC",
            deployment: "data-center",
            webUrl: "https://jira.example.com",
            apiBaseUrl: "https://jira.example.com/jira",
            auth: { kind: "dc-pat" },
            status: "needs-login",
          },
        ]);
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
        await flushPromises();
        expect(wrapper.get(".jira-sign-in-card h3").text()).toBe("Sign-in expired for Jira DC");
        await wrapper.get(".jira-sign-in-card__primary").trigger("click");
        await flushPromises();
        expect(wrapper.get(".jira-inbox").classes()).toContain("jira-inbox--settings-view");
        expect(wrapper.find(".jira-sign-in-card").exists()).toBe(false);
        expect(wrapper.get(".jira-connection-edit-card__tab--active").text()).toBe("Connection");
        expect(document.activeElement).toBe(wrapper.get(".jira-setup input[type=password]").element);
        wrapper.unmount();
      });

      test("Open Jira settings goes to the pane's Settings view", async () => {
        transport.listJiraConnections.mockResolvedValue([cloudConnection]);
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
        await flushPromises();
        await wrapper.get(".jira-sign-in-card__settings").trigger("click");
        await flushPromises();
        expect(wrapper.get(".jira-view-tab--active").text()).toBe("Settings");
        expect(wrapper.find(".jira-sign-in-card").exists()).toBe(false);
        wrapper.unmount();
      });

      test("an auth-expired answer to a search turns into the same card", async () => {
        answerFirstOpenSearch();
        transport.searchJiraIssues.mockRejectedValueOnce(desktopJiraFailure("Token expired.", "auth-expired"));
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
        await flushPromises();
        expect(wrapper.find(".jira-sign-in-card").exists()).toBe(false);
        await wrapper.find("form.jira-search").trigger("submit");
        await flushPromises();
        expect(wrapper.get(".jira-sign-in-card h3").text()).toBe("Sign-in expired for Engineering");
        wrapper.unmount();
      });

      test("a rate limit counts down and retries once by itself, then waits for the user", async () => {
        answerFirstOpenSearch();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
        transport.searchJiraIssues
          .mockRejectedValueOnce(desktopJiraFailure("Jira throttled this request.", "rate-limited", 2000))
          .mockRejectedValueOnce(desktopJiraFailure("Jira throttled this request.", "rate-limited", 2000));
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
        await flushPromises();
        await wrapper.find("form.jira-search").trigger("submit");
        await flushPromises();
        expect(wrapper.get(".jira-error__countdown").text()).toContain("Retrying automatically in 2 s");
        const callsAfterFailure = transport.searchJiraIssues.mock.calls.length;
        await vi.advanceTimersByTimeAsync(1000);
        expect(wrapper.get(".jira-error__countdown").text()).toMatch(/Retrying automatically in [12] s/);
        expect(transport.searchJiraIssues).toHaveBeenCalledTimes(callsAfterFailure);
        await vi.advanceTimersByTimeAsync(1500);
        await flushPromises();
        expect(transport.searchJiraIssues.mock.calls.length).toBe(callsAfterFailure + 1);
        expect(wrapper.get(".jira-error__countdown").text()).toContain("You can try again in");
        const callsAfterRetry = transport.searchJiraIssues.mock.calls.length;
        await vi.advanceTimersByTimeAsync(5000);
        await flushPromises();
        expect(transport.searchJiraIssues.mock.calls.length).toBe(callsAfterRetry);
        await wrapper
          .findAll(".jira-error button")
          .find((button) => button.text() === "Retry now")!
          .trigger("click");
        await flushPromises();
        expect(transport.searchJiraIssues.mock.calls.length).toBe(callsAfterRetry + 1);
        expect(wrapper.find(".jira-error").exists()).toBe(false);
        wrapper.unmount();
      });
    });

    describe("disconnecting", () => {
      test("the confirmation names what else goes and counts the pinned board workspaces that close", async () => {
        const board = (id: string, connectionId: string, profileId = "default") => ({
          id,
          name: id,
          kind: "jira-board",
          profileId,
          jiraBoard: { parentWorkspaceId: "jira:ws", connectionId, boardId: "1", boardName: id },
        });
        mockStoreState.payload = reactive({
          appState: {
            activeProfileId: "default",
            workspaces: [
              { id: "jira:ws", name: "Jira inbox", kind: "jira", profileId: "default" },
              board("board-a", "jira-1"),
              board("board-b", "jira-1"),
              board("board-other-connection", "jira-2"),
              board("board-other-profile", "jira-1", "other"),
            ],
          },
        });
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
        await flushPromises();
        await wrapper
          .findAll(".jira-view-tab")
          .find((tab) => tab.text() === "Settings")!
          .trigger("click");
        await wrapper
          .findAll("button")
          .find((button) => button.text() === "Disconnect")!
          .trigger("click");
        await flushPromises();
        const confirmation = transport.confirmInApp.mock.calls.at(-1)![0] as { message: string; confirmLabel: string };
        expect(confirmation.confirmLabel).toBe("Disconnect");
        expect(confirmation.message).toContain("Engineering");
        expect(confirmation.message).toContain("saved views, polling watches and saved repository targets");
        expect(confirmation.message).toContain("2 pinned board workspaces will close");
        expect(confirmation.message).toContain("Nothing in Jira itself is deleted");
        expect(transport.deleteJiraConnection).toHaveBeenCalledWith("jira-1");
        wrapper.unmount();
      });

      test("with no pinned boards the confirmation says so, and Cancel deletes nothing", async () => {
        transport.confirmInApp.mockResolvedValueOnce(false);
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
        await flushPromises();
        await wrapper
          .findAll(".jira-view-tab")
          .find((tab) => tab.text() === "Settings")!
          .trigger("click");
        await wrapper
          .findAll("button")
          .find((button) => button.text() === "Disconnect")!
          .trigger("click");
        await flushPromises();
        const confirmation = transport.confirmInApp.mock.calls.at(-1)![0] as { message: string };
        expect(confirmation.message).toContain("No pinned board workspaces are open for it");
        expect(transport.deleteJiraConnection).not.toHaveBeenCalled();
        wrapper.unmount();
      });
    });
  });

  describe("review follow-ups", () => {
    const issueRef = (issueId: string, issueKey: string) => ({
      provider: "jira" as const,
      connectionId: "jira-1",
      issueId,
      issueKey,
    });
    function twoIssues() {
      transport.searchJiraIssues.mockResolvedValue([
        { ref: issueRef("1001", "ENG-1"), summary: "First issue", status: "Open" },
        { ref: issueRef("1002", "ENG-2"), summary: "Second issue", status: "Open" },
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

    test("Load more is usable again when a new search starts while it was loading", async () => {
      answerFirstOpenSearch();
      const first = {
        issues: [{ ref: issueRef("1", "ENG-1"), summary: "First" }],
        hasMore: true,
        nextCursor: "cursor-1",
      };
      transport.searchJiraIssues.mockResolvedValueOnce(first);
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      await wrapper.find("form.jira-search").trigger("submit");
      await flushPromises();
      let finishMore!: (value: unknown) => void;
      transport.searchJiraIssues.mockImplementationOnce(() => new Promise((resolve) => (finishMore = resolve)));
      const loadMoreButton = () =>
        wrapper.findAll(".jira-results button").find((button) => button.text().includes("Load more"))!;
      await loadMoreButton().trigger("click");
      expect(loadMoreButton().attributes("aria-busy")).toBe("true");
      transport.searchJiraIssues.mockResolvedValueOnce({ ...first, nextCursor: "cursor-2" });
      await wrapper.find("form.jira-search").trigger("submit");
      await flushPromises();
      finishMore({ issues: [], hasMore: false });
      await flushPromises();
      expect(loadMoreButton().attributes("aria-busy")).toBeUndefined();
      expect(wrapper.text()).not.toContain("Searching Jira issues");
      transport.searchJiraIssues.mockResolvedValueOnce({ issues: [], hasMore: false });
      await loadMoreButton().trigger("click");
      await flushPromises();
      expect(transport.searchJiraIssues).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: "cursor-2" }));
    });

    test("a double submit of the connection setup saves one connection", async () => {
      let finishSave!: (value: unknown) => void;
      transport.saveJiraConnection.mockImplementationOnce(() => new Promise((resolve) => (finishSave = resolve)));
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
      await flushPromises();
      await openSettingsView(wrapper);
      await wrapper.get(".jira-settings-manager__heading button").trigger("click");
      await flushPromises();
      await chooseCustomSelect(wrapper, ".jira-setup", "pat");
      await wrapper.get(".jira-setup__actions button:not(.button--ghost)").trigger("click");
      await flushPromises();
      const formFields = wrapper.findAll(".jira-setup input");
      await formFields[0].setValue("https://new.example");
      await formFields[1].setValue("https://new.example/jira");
      await formFields[2].setValue("pat");
      const save = wrapper.get(".jira-setup__actions button:not(.button--ghost)");
      await save.trigger("click");
      await save.trigger("click");
      expect(transport.saveJiraConnection).toHaveBeenCalledTimes(1);
      finishSave({ id: "jira-new" });
      await flushPromises();
      wrapper.unmount();
    });

    test("an unsent comment survives a search that clears the open issue", async () => {
      const wrapper = await mountWithTwoIssues();
      await openIssueRow(wrapper, 0);
      await wrapper.get(COMMENT_BOX).setValue("Do not lose me");
      await wrapper.find("form.jira-search").trigger("submit");
      await flushPromises();
      await openIssueRow(wrapper, 0);
      expect((wrapper.get(COMMENT_BOX).element as HTMLTextAreaElement).value).toBe("Do not lose me");
    });

    test("the comment composer names the account the comment posts as", async () => {
      const wrapper = await mountWithTwoIssues();
      await openIssueRow(wrapper, 0);
      await wrapper.get(COMMENT_BOX).setValue("Hello");
      expect(wrapper.get(".jira-comment-composer .jira-help").text()).toContain("Build Bot");
    });

    test("a failing favorite filter launched from Views reports in the pane banner, not inside the menu", async () => {
      transport.listJiraFavoriteFilters.mockResolvedValue([{ id: "f1", name: "Mine" }]);
      transport.getJiraSavedFilter.mockRejectedValue(new Error("Jira is down"));
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
      await flushPromises();
      await wrapper.get(".jira-views-menu > summary").trigger("click");
      await wrapper
        .findAll(".jira-views-menu [role=menuitem]")
        .find((item) => item.text().includes("Mine"))!
        .trigger("click");
      await flushPromises();
      expect(wrapper.get(".jira-error-banner, [role=alert]").text()).toContain("favorite filter");
      expect(wrapper.find(".jira-views-menu .jira-inline-error").exists()).toBe(false);
    });

    test("the worklog form starts at the local time of day, not UTC", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-03-01T23:30:00Z"));
      vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(-120);
      try {
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        const details = wrapper.get(".jira-write-details");
        (details.element as HTMLDetailsElement).open = true;
        await wrapper
          .findAll(".jira-extra-actions [role=menuitem]")
          .find((item) => item.text() === "Log work…")
          ?.trigger("click");
        await flushPromises();
        const started = wrapper.get('.jira-write input[type="datetime-local"]');
        expect((started.element as HTMLInputElement).value).toBe("2026-03-02T01:30");
      } finally {
        vi.restoreAllMocks();
      }
    });

    test("the sidebar can open an issue in a saved board tab of this workspace", async () => {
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
      transport.refreshJiraWorkspaceViews.mockResolvedValue(state);
      transport.getJiraBoardView.mockResolvedValue({
        issues: [{ ref: issueRef("1001", "ENG-1"), summary: "Cached issue", status: "Open", statusId: "1" }],
        columns: [{ name: "To Do", statuses: [{ id: "1", name: "Open" }] }],
        cache: { source: "cache", fetchedAt: Date.now(), stale: false },
      });
      mockStoreState.jiraIssueOpenRequest = {
        workspaceId: "jira:ws",
        ref: { connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
        sequence: 1,
      };
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: savedView.viewId } });
      await flushPromises();
      expect(transport.getJiraIssue).toHaveBeenCalledWith(
        expect.objectContaining({ connectionId: "jira-1", issueId: "1001" }),
      );
      expect(mockStoreState.jiraIssueOpenRequest).toBeNull();
    });

    test("Start development reopened on another issue gets that issue's branch, and never keeps the previous one", async () => {
      const wrapper = await mountWithTwoIssues();
      const openTaskDetails = async () => {
        await wrapper
          .get(".jira-detail-header__actions")
          .findAll("button")
          .find((button) => button.text() === "Start development")!
          .trigger("click");
        await flushPromises();
      };
      const branch = () => (branchPanel(wrapper).get(".jira-branch-name input").element as HTMLInputElement).value;
      await openIssueRow(wrapper, 0);
      await openTaskDetails();
      expect(branch()).toContain("ENG-1");
      await openIssueRow(wrapper, 1);
      await openTaskDetails();
      expect(branch()).toContain("ENG-2");
      expect(branch()).not.toContain("ENG-1");
    });

    test("the identity form for Assign to me is shown at the pane level, wherever the issue is open", async () => {
      transport.listJiraConnections.mockResolvedValue([
        {
          id: "jira-1",
          label: "Engineering",
          deployment: "data-center",
          webUrl: "https://jira.example.com",
          apiBaseUrl: "https://jira.example.com/jira",
          accountPurpose: "technical",
          verifiedIdentity: { displayName: "Build Bot" },
        },
      ]);
      const wrapper = await mountWithTwoIssues();
      await openIssueRow(wrapper, 0);
      await wrapper.get(".jira-assign-menu > summary").trigger("click");
      await wrapper
        .findAll(".jira-assign-menu [role=menuitem]")
        .find((item) => item.text().includes("Assign to me"))!
        .trigger("click");
      await flushPromises();
      expect(wrapper.find(".jira-inbox > .jira-human-identity-setup").exists()).toBe(true);
    });
  });

  describe("final review fixes", () => {
    const issueRef = (issueId: string, issueKey: string) => ({
      provider: "jira" as const,
      connectionId: "jira-1",
      issueId,
      issueKey,
    });
    const issueDetail = (issueId: string) => ({
      ref: issueRef(issueId, issueId === "1001" ? "ENG-1" : "ENG-2"),
      summary: issueId === "1001" ? "First issue" : "Second issue",
      status: "Open",
      description: "",
      attachments: [],
    });
    function twoIssues() {
      transport.searchJiraIssues.mockResolvedValue([
        { ref: issueRef("1001", "ENG-1"), summary: "First issue", status: "Open" },
        { ref: issueRef("1002", "ENG-2"), summary: "Second issue", status: "Open" },
      ]);
      transport.getJiraIssue.mockImplementation(async ({ issueId }: { issueId: string }) => issueDetail(issueId));
    }
    async function mountWithTwoIssues(workspaceId = "jira:ws") {
      twoIssues();
      const wrapper = mount(JiraInboxPane, { props: { workspaceId }, attachTo: document.body });
      await flushPromises();
      await wrapper.find("form.jira-search").trigger("submit");
      await flushPromises();
      return wrapper;
    }
    async function openIssueRow(wrapper: ReturnType<typeof mount>, index: number) {
      await wrapper.findAll(".jira-issue")[index]!.trigger("click");
      await flushPromises();
    }
    const commentValue = (wrapper: ReturnType<typeof mount>) =>
      (wrapper.get(COMMENT_BOX).element as HTMLTextAreaElement).value;
    const sentOk = { ok: true, data: { status: "succeeded", journalId: "write-1" } };
    const agentDraft = (issueKey = "ENG-1", issueId = "1001", connectionId = "jira-1") => ({
      id: "draft-1",
      ref: { provider: "jira", connectionId, issueId, issueKey },
      body: "Please add a regression test.",
      sourceWorkspaceId: "ws-1",
      createdAt: "today",
    });
    const useDraftButton = (wrapper: ReturnType<typeof mount>) =>
      wrapper.get(".jira-mcp-drafts__actions .button--ghost");
    const twoConnections = () => [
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
      {
        id: "jira-2",
        label: "Operations",
        deployment: "data-center",
        webUrl: "https://ops.example.com",
        apiBaseUrl: "https://ops.example.com/jira",
        accountPurpose: "technical",
        verifiedIdentity: { displayName: "Build Bot" },
      },
    ];

    test("a comment that succeeds while the next issue is still loading clears the composer of the issue on screen", async () => {
      const wrapper = await mountWithTwoIssues();
      let finishWrite!: (value: unknown) => void;
      transport.executeJiraWrite.mockImplementationOnce(() => new Promise((resolve) => (finishWrite = resolve)));
      await openIssueRow(wrapper, 0);
      await sendComment(wrapper, "Posted text");
      let releaseSecond!: (value: unknown) => void;
      const secondIssue = new Promise((resolve) => (releaseSecond = resolve));
      transport.getJiraIssue.mockImplementation(
        async ({ issueId, cacheOnly }: { issueId: string; cacheOnly?: boolean }) => {
          if (issueId !== "1002") return issueDetail(issueId);
          return cacheOnly ? null : secondIssue;
        },
      );
      await openIssueRow(wrapper, 1);
      finishWrite(sentOk);
      await flushPromises();
      expect(commentValue(wrapper)).toBe("");
      expect(wrapper.get(".jira-comment-composer__done").text()).toContain("Comment added to ENG-1.");
      releaseSecond(issueDetail("1002"));
      await flushPromises();
      await openIssueRow(wrapper, 0);
      expect(commentValue(wrapper)).toBe("");
    });

    test("a comment that succeeds after its own issue was opened again is not left as an unsent draft", async () => {
      const wrapper = await mountWithTwoIssues();
      let finishWrite!: (value: unknown) => void;
      transport.executeJiraWrite.mockImplementationOnce(() => new Promise((resolve) => (finishWrite = resolve)));
      await openIssueRow(wrapper, 0);
      await sendComment(wrapper, "Posted text");
      await openIssueRow(wrapper, 0);
      finishWrite(sentOk);
      await flushPromises();
      expect(commentValue(wrapper)).toBe("");
      expect(wrapper.get(".jira-comment-composer__done").text()).toContain("Comment added to ENG-1.");
    });

    test("a comment that succeeds after another issue was opened drops the draft saved for it", async () => {
      const wrapper = await mountWithTwoIssues();
      let finishWrite!: (value: unknown) => void;
      transport.executeJiraWrite.mockImplementationOnce(() => new Promise((resolve) => (finishWrite = resolve)));
      await openIssueRow(wrapper, 0);
      await sendComment(wrapper, "Posted text");
      await openIssueRow(wrapper, 1);
      finishWrite(sentOk);
      await flushPromises();
      await openIssueRow(wrapper, 0);
      expect(commentValue(wrapper)).toBe("");
    });

    test("scrolling inside an open menu keeps it open, scrolling the page closes it", async () => {
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
      await flushPromises();
      await wrapper.get(".jira-views-menu > summary").trigger("click");
      const menu = wrapper.get(".jira-views-menu").element as HTMLDetailsElement;
      expect(menu.open).toBe(true);
      wrapper.get(".jira-views-menu__panel").element.dispatchEvent(new Event("scroll"));
      expect(menu.open).toBe(true);
      document.dispatchEvent(new Event("scroll"));
      expect(menu.open).toBe(false);
    });

    test("a write started before a connection switch keeps blocking a second one", async () => {
      transport.listJiraConnections.mockResolvedValue(twoConnections());
      const wrapper = await mountWithTwoIssues();
      let finishWrite!: (value: unknown) => void;
      transport.executeJiraWrite.mockImplementationOnce(() => new Promise((resolve) => (finishWrite = resolve)));
      await openIssueRow(wrapper, 0);
      await sendComment(wrapper, "First comment");
      await chooseCustomSelect(wrapper, ".jira-head__connection", "jira-2");
      await chooseCustomSelect(wrapper, ".jira-head__connection", "jira-1");
      await wrapper.find("form.jira-search").trigger("submit");
      await flushPromises();
      await openIssueRow(wrapper, 0);
      await sendComment(wrapper, "Second comment");
      expect(transport.executeJiraWrite).toHaveBeenCalledTimes(1);
      finishWrite(sentOk);
      await flushPromises();
    });

    test("Use draft for an issue of another connection switches the pane to that connection first", async () => {
      transport.listJiraConnections.mockResolvedValue(twoConnections());
      transport.listJiraCommentDrafts.mockResolvedValueOnce([agentDraft("OPS-5", "5001", "jira-2")]);
      transport.getJiraIssue.mockImplementation(async ({ issueId }: { issueId: string }) => ({
        ref: { provider: "jira", connectionId: "jira-2", issueId, issueKey: "OPS-5" },
        summary: "Ops issue",
        status: "Open",
        attachments: [],
      }));
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "ws-1" }, attachTo: document.body });
      await flushPromises();
      transport.searchJiraIssues.mockClear();
      await useDraftButton(wrapper).trigger("click");
      await flushPromises();
      expect(transport.searchJiraIssues).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "jira-2" }));
      expect(commentValue(wrapper)).toBe("Please add a regression test.");
    });

    describe("agent drafts", () => {
      test("a sent agent draft is removed from the list of drafts that were not sent", async () => {
        transport.listJiraCommentDrafts.mockResolvedValueOnce([agentDraft()]);
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "ws-1" }, attachTo: document.body });
        await flushPromises();
        await useDraftButton(wrapper).trigger("click");
        await flushPromises();
        await wrapper.get(".jira-comment-composer .jira-confirm").findAll("button")[0]!.trigger("click");
        await flushPromises();
        expect(transport.executeJiraWrite).toHaveBeenCalledOnce();
        expect(transport.deleteJiraCommentDraft).toHaveBeenCalledWith({
          sourceWorkspaceId: "ws-1",
          draftId: "draft-1",
        });
        expect(wrapper.text()).not.toContain("Agent comment drafts");
      });

      test("Ctrl+Enter during the draft review does not skip Confirm and send", async () => {
        transport.listJiraCommentDrafts.mockResolvedValueOnce([agentDraft()]);
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "ws-1" }, attachTo: document.body });
        await flushPromises();
        await useDraftButton(wrapper).trigger("click");
        await flushPromises();
        expect(wrapper.find(".jira-comment-composer .jira-confirm").exists()).toBe(true);
        await wrapper.get(".jira-comment-composer").trigger("submit");
        await flushPromises();
        expect(transport.previewJiraWrite).toHaveBeenCalledTimes(1);
        expect(transport.executeJiraWrite).not.toHaveBeenCalled();
      });

      test("Use draft asks before it replaces the comment the user has typed", async () => {
        transport.listJiraCommentDrafts.mockResolvedValueOnce([agentDraft()]);
        const wrapper = await mountWithTwoIssues("ws-1");
        await openIssueRow(wrapper, 0);
        await wrapper.get(COMMENT_BOX).setValue("My own words");
        transport.confirmInApp.mockResolvedValueOnce(false);
        await useDraftButton(wrapper).trigger("click");
        await flushPromises();
        expect(transport.confirmInApp).toHaveBeenCalledWith(
          expect.objectContaining({ title: "Replace your unsent comment?" }),
        );
        expect(commentValue(wrapper)).toBe("My own words");
        expect(transport.previewJiraWrite).not.toHaveBeenCalled();
        transport.confirmInApp.mockResolvedValueOnce(true);
        await useDraftButton(wrapper).trigger("click");
        await flushPromises();
        expect(commentValue(wrapper)).toBe("Please add a regression test.");
      });
    });

    describe("a previewed write is sent as previewed", () => {
      async function openWorklogForm(wrapper: ReturnType<typeof mount>) {
        await wrapper
          .get(".jira-detail-header__actions > details:last-child")
          .findAll("[role=menuitem]")
          .find((item) => item.text() === "Log work…")!
          .trigger("click");
        await flushPromises();
      }
      const review = (wrapper: ReturnType<typeof mount>) =>
        wrapper.findAll(".jira-write button").find((button) => button.text().startsWith("Review"))!;

      test("editing a previewed field goes back to Review and sends nothing", async () => {
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        await openWorklogForm(wrapper);
        await wrapper.get('.jira-write input[placeholder="1h 30m"]').setValue("30m");
        await review(wrapper).trigger("click");
        await flushPromises();
        expect(wrapper.find(".jira-write .jira-confirm").exists()).toBe(true);
        await wrapper.get('.jira-write input[placeholder="1h 30m"]').setValue("2h");
        await flushPromises();
        expect(wrapper.find(".jira-write .jira-confirm").exists()).toBe(false);
        expect(transport.executeJiraWrite).not.toHaveBeenCalled();
        await review(wrapper).trigger("click");
        await flushPromises();
        await wrapper.get(".jira-write .jira-confirm button").trigger("click");
        await flushPromises();
        expect(transport.previewJiraWrite).toHaveBeenLastCalledWith(
          expect.objectContaining({ action: "worklog", seconds: 7200 }),
        );
        expect(transport.executeJiraWrite).toHaveBeenCalledOnce();
        expect(transport.executeJiraWrite).toHaveBeenCalledWith(
          expect.objectContaining({ action: "worklog", seconds: 7200 }),
        );
        expectEveryCallToMatch(jiraWriteExecuteSchema, transport.executeJiraWrite);
      });
    });

    test("a card opened and replaced by a board filter does not leave Loading issue details running", async () => {
      transport.listJiraBoardQuickFilters.mockResolvedValue({
        filters: [{ id: 6, name: "My team", description: "", jql: "assignee is not EMPTY", position: 0 }],
        hasMore: false,
      });
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
      await flushPromises();
      await showBoardView(wrapper);
      await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
      await flushPromises();
      transport.getJiraIssue.mockImplementationOnce(() => new Promise(() => {}));
      await wrapper.get(".jira-board-issue").trigger("click");
      await flushPromises();
      await wrapper.get(".jira-board-filter-chip").trigger("click");
      await flushPromises();
      expect(wrapper.get(".jira-head__refresh").attributes("aria-busy")).toBeUndefined();
      expect(wrapper.text()).not.toContain("Loading issue details");
    });

    test("a refresh the runtime rejects is also shown in the status strip", async () => {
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
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: "view-board" } });
      await flushPromises();
      await wrapper.get(".jira-head__refresh").trigger("click");
      await flushPromises();
      const failure = wrapper.get(".jira-head__sync .jira-head__sync-status");
      expect(failure.attributes("role")).toBe("alert");
      expect(failure.text()).toContain("Sync engine stopped");
      expect(failure.get("button").text()).toBe("Retry");
      expect(wrapper.get(".jira-head__sync").classes()).toContain("jira-head__sync--error");
      expect(wrapper.find(".jira-status-strip").exists()).toBe(false);
      transport.refreshJiraWorkspaceViews.mockClear();
      await failure.get("button").trigger("click");
      await flushPromises();
      expect(transport.refreshJiraWorkspaceViews).toHaveBeenCalled();
    });

    describe("refreshing my issues for the header", () => {
      async function mountBoardView() {
        mockStoreState.transportApi = transport;
        transport.getJiraWorkspaceViews.mockResolvedValue({
          workspaceId: "jira:ws",
          profileId: "default",
          views: [
            { viewId: "issues", kind: "issues", title: "Issues" },
            {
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
            },
          ],
          activeViewId: "view-board",
          syncByViewId: {},
        });
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws", jiraViewId: "view-board" } });
        await flushPromises();
        return wrapper;
      }

      test("the Refresh button also force-refreshes my issues once", async () => {
        transport.refreshJiraWorkspaceViews.mockResolvedValue({
          workspaceId: "jira:ws",
          profileId: "default",
          views: [{ viewId: "issues", kind: "issues", title: "Issues" }],
          activeViewId: "view-board",
          syncByViewId: {},
        });
        const wrapper = await mountBoardView();
        expect(transport.getJiraMyIssues).not.toHaveBeenCalled();
        await wrapper.get(".jira-head__refresh").trigger("click");
        await flushPromises();
        expect(transport.refreshJiraWorkspaceViews).toHaveBeenCalledTimes(1);
        expect(transport.getJiraMyIssues).toHaveBeenCalledTimes(1);
        expect(transport.getJiraMyIssues).toHaveBeenCalledWith({ refresh: "force" });
      });

      test("a failing my-issues refresh does not fail the view refresh", async () => {
        transport.getJiraMyIssues.mockRejectedValue(new Error("my issues down"));
        transport.refreshJiraWorkspaceViews.mockResolvedValue({
          workspaceId: "jira:ws",
          profileId: "default",
          views: [{ viewId: "issues", kind: "issues", title: "Issues" }],
          activeViewId: "view-board",
          syncByViewId: {},
        });
        const wrapper = await mountBoardView();
        await wrapper.get(".jira-head__refresh").trigger("click");
        await flushPromises();
        expect(transport.getJiraMyIssues).toHaveBeenCalledTimes(1);
        expect(wrapper.find(".jira-head__sync--error").exists()).toBe(false);
        expect(wrapper.text()).not.toContain("my issues down");
      });
    });

    describe("uploading an attachment", () => {
      async function openAndUpload(wrapper: ReturnType<typeof mount>) {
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
        await flushPromises();
      }

      test("an upload whose outcome is unknown offers Reconcile and says not to upload again", async () => {
        transport.uploadJiraIssueAttachment.mockResolvedValueOnce({
          ok: false,
          error: {
            code: "jira-write-unknown",
            message: "Jira may have accepted this file.",
            status: "unknown",
            journalId: "journal-up",
          },
        });
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
        await flushPromises();
        await openAndUpload(wrapper);
        expect(wrapper.get(".jira-write-reconcile").text()).toContain("journal-up");
        expect(wrapper.find('[aria-label="Reconcile Jira write outcome"] button').exists()).toBe(true);
        expect(wrapper.get(".jira-detail .jira-inline-error").text()).toContain("Jira may have accepted this file.");
      });

      test("an accepted upload with an unknown status also offers Reconcile", async () => {
        transport.uploadJiraIssueAttachment.mockResolvedValueOnce({
          ok: true,
          data: { status: "unknown", journalId: "journal-up2" },
        });
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
        await flushPromises();
        await openAndUpload(wrapper);
        expect(wrapper.get(".jira-write-reconcile").text()).toContain("journal-up2");
        expect(wrapper.find(".jira-upload-status").exists()).toBe(false);
      });

      test("cancelling the file dialog reports nothing", async () => {
        transport.uploadJiraIssueAttachment.mockResolvedValueOnce({ ok: true, cancelled: true });
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
        await flushPromises();
        await openAndUpload(wrapper);
        expect(wrapper.find(".jira-upload-status").exists()).toBe(false);
        expect(wrapper.find(".jira-detail .jira-inline-error").exists()).toBe(false);
        expect(wrapper.find(".jira-write-reconcile").exists()).toBe(false);
      });
    });

    describe("the error banner", () => {
      test("Retry now keeps the focus in the pane and the countdown stays outside the alert", async () => {
        answerFirstOpenSearch();
        transport.searchJiraIssues.mockRejectedValueOnce(desktopJiraFailure("Throttled.", "rate-limited", 30_000));
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
        await flushPromises();
        await wrapper.find("form.jira-search").trigger("submit");
        await flushPromises();
        expect(wrapper.find('[role="alert"] .jira-error__countdown').exists()).toBe(false);
        expect(wrapper.get(".jira-error__countdown").attributes("aria-live")).toBe("off");
        expect(wrapper.get('[role="alert"]').text()).not.toContain("Retry after");
        const retry = wrapper.findAll(".jira-error button").find((button) => button.text() === "Retry now")!;
        (retry.element as HTMLElement).focus();
        await retry.trigger("click");
        await flushPromises();
        expect(wrapper.find(".jira-error").exists()).toBe(false);
        expect(wrapper.element.contains(document.activeElement)).toBe(true);
      });

      test("the banner takes no room in the page flow and can be dismissed", async () => {
        answerFirstOpenSearch();
        transport.searchJiraIssues.mockRejectedValueOnce(new Error("Plain failure"));
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
        await flushPromises();
        await wrapper.find("form.jira-search").trigger("submit");
        await flushPromises();
        expect(wrapper.find(".jira-error > .jira-error__panel").exists()).toBe(true);
        await wrapper
          .findAll(".jira-error button")
          .find((button) => button.text() === "Dismiss")!
          .trigger("click");
        await flushPromises();
        expect(wrapper.find(".jira-error").exists()).toBe(false);
        expect(wrapper.element.contains(document.activeElement)).toBe(true);
      });
    });

    describe("layout that stays put", () => {
      test("the reason and the posting identity are in the DOM before the first keystroke, only inert", async () => {
        const wrapper = await mountWithTwoIssues();
        await openIssueRow(wrapper, 0);
        const meta = wrapper.get(".jira-comment-composer__meta");
        expect(meta.find(".jira-reason").exists()).toBe(true);
        expect(meta.find(".jira-help").exists()).toBe(true);
        expect(meta.attributes("inert")).toBeDefined();
        await wrapper.get(COMMENT_BOX).setValue("Typing now");
        expect(wrapper.get(".jira-comment-composer__meta").attributes("inert")).toBeUndefined();
      });

      test("the result columns keep their grid while the first search is loading", async () => {
        let finishSearch!: (issues: unknown[]) => void;
        transport.searchJiraIssues.mockImplementationOnce(() => new Promise((resolve) => (finishSearch = resolve)));
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
        await flushPromises();
        expect(wrapper.get(".jira-columns").classes()).not.toContain("jira-columns--empty");
        finishSearch([{ ref: issueRef("1001", "ENG-1"), summary: "First issue" }]);
        await flushPromises();
        expect(wrapper.get(".jira-columns").classes()).not.toContain("jira-columns--empty");
      });

      test("a quick-search error is rendered with its own class", async () => {
        const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
        await flushPromises();
        await wrapper.get('input[aria-label="Search Jira by issue key or words"]').setValue("!!!");
        await wrapper.get("form.jira-quick-search").trigger("submit");
        await flushPromises();
        expect(wrapper.get(".jira-quick-search__error").text()).toContain("at least one word");
      });
    });

    test("Refresh re-runs the active search under its own kind and label without recording a recent search", async () => {
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
      await flushPromises();
      await wrapper.get('input[aria-label="Search Jira by issue key or words"]').setValue("login flow");
      await wrapper.get("form.jira-quick-search").trigger("submit");
      await flushPromises();
      expect(transport.rememberJiraSearch).toHaveBeenCalledTimes(1);
      await wrapper.get(".jira-head__refresh").trigger("click");
      await flushPromises();
      expect(transport.rememberJiraSearch).toHaveBeenCalledTimes(1);
      const saved = readJiraViewPreferences("default", "jira:ws", localStorage).lastSearch;
      expect(saved?.kind).toBe("quick-search");
      expect(saved?.label).toBe("login flow");
    });

    test("people filter the board from its toolbar, one click to narrow and one to reset", async () => {
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" }, attachTo: document.body });
      await flushPromises();
      await showBoardView(wrapper);
      await chooseCustomSelect(wrapper, ".jira-board-controls", 42);
      await flushPromises();
      expect(wrapper.find(".jira-board-filter-details .jira-project-scope-picker").exists()).toBe(false);
      const unassigned = () => wrapper.get(".jira-board-people [aria-label='Unassigned']");
      expect(unassigned().attributes("title")).toBe("Show only issues with no assignee.");
      await unassigned().trigger("click");
      await flushPromises();
      expect(unassigned().attributes("aria-pressed")).toBe("true");
      expect(transport.getJiraBoardView).toHaveBeenLastCalledWith(
        expect.objectContaining({ boardId: 42, assignee: { kind: "unassigned" } }),
      );
      await unassigned().trigger("click");
      await flushPromises();
      expect(unassigned().attributes("aria-pressed")).toBe("false");
      expect(transport.getJiraBoardView.mock.lastCall?.[0]).not.toHaveProperty("assignee");
      expect((wrapper.get(".jira-board-filter-details").element as HTMLDetailsElement).open).toBe(false);
      wrapper.unmount();
    });
  });
  describe("Issues smart filters and result facets", () => {
    const chip = (wrapper: ReturnType<typeof mount>, label: string) =>
      wrapper.findAll(".jira-smart-chip").find((candidate) => candidate.text() === label)!;
    const pressed = (wrapper: ReturnType<typeof mount>) =>
      wrapper
        .findAll(".jira-smart-chip")
        .filter((candidate) => candidate.attributes("aria-pressed") === "true")
        .map((candidate) => candidate.text());
    const lastBuild = () => transport.buildJiraOwnIssuesQuery.mock.lastCall?.[0];
    function smartQueries() {
      transport.buildJiraOwnIssuesQuery.mockImplementation(async (payload: { smartFilters?: string[] }) => ({
        jql: payload.smartFilters ? `smart(${payload.smartFilters.join(",")})` : 'assignee = "alice"',
        identityLabel: "Alice",
      }));
    }

    test("opening the pane runs the default search at once and does not record it as a recent search", async () => {
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      expect(transport.buildJiraOwnIssuesQuery).toHaveBeenCalledWith({
        connectionId: "jira-1",
        baseJql: "statusCategory != Done",
      });
      expect(transport.searchJiraIssues).toHaveBeenCalledWith(
        expect.objectContaining({ jql: 'assignee = "alice" ORDER BY updated DESC' }),
      );
      expect(wrapper.find(".jira-issue").text()).toContain("ENG-1");
      expect(transport.rememberJiraSearch).not.toHaveBeenCalled();
      expect(pressed(wrapper)).toEqual([]);
    });

    test("chips combine across groups, replace within a group and clear on a second click", async () => {
      smartQueries();
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      await chip(wrapper, "Assigned to me").trigger("click");
      await flushPromises();
      expect(lastBuild()).toEqual({ connectionId: "jira-1", smartFilters: ["assigned-to-me"] });
      expect(jiraOwnIssuesQuerySchema.safeParse(lastBuild()).success).toBe(true);
      expect(transport.searchJiraIssues).toHaveBeenLastCalledWith(
        expect.objectContaining({ jql: "smart(assigned-to-me)" }),
      );
      expect(transport.rememberJiraSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({ jql: "smart(assigned-to-me)", label: "Assigned to me" }),
      );
      expect(pressed(wrapper)).toEqual(["Assigned to me"]);

      await chip(wrapper, "Open").trigger("click");
      await flushPromises();
      expect(lastBuild()?.smartFilters).toEqual(["assigned-to-me", "open"]);
      expect(pressed(wrapper)).toEqual(["Assigned to me", "Open"]);

      await chip(wrapper, "Reported by me").trigger("click");
      await flushPromises();
      expect(lastBuild()?.smartFilters).toEqual(["reported-by-me", "open"]);
      expect(pressed(wrapper)).toEqual(["Reported by me", "Open"]);

      await chip(wrapper, "Open").trigger("click");
      await flushPromises();
      expect(lastBuild()?.smartFilters).toEqual(["reported-by-me"]);
      await chip(wrapper, "Reported by me").trigger("click");
      await flushPromises();
      expect(lastBuild()).toEqual({ connectionId: "jira-1", baseJql: "statusCategory != Done" });
      expect(pressed(wrapper)).toEqual([]);
      expectEveryCallToMatch(jiraOwnIssuesQuerySchema, transport.buildJiraOwnIssuesQuery);
    });

    test("the chips survive a restart with the search they produced", async () => {
      smartQueries();
      const first = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      await chip(first, "Watching").trigger("click");
      await flushPromises();
      await chip(first, "Current sprint").trigger("click");
      await flushPromises();
      expect(readJiraViewPreferences("default", "jira:ws", localStorage).smartFilters).toEqual([
        "watching",
        "current-sprint",
      ]);
      first.unmount();
      transport.searchJiraIssues.mockClear();
      const second = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      expect(pressed(second)).toEqual(["Watching", "Current sprint"]);
      expect(transport.searchJiraIssues).toHaveBeenCalledWith(
        expect.objectContaining({ jql: "smart(watching,current-sprint)" }),
      );
    });

    test("a failed chip search keeps the previous chips", async () => {
      smartQueries();
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      await chip(wrapper, "Open").trigger("click");
      await flushPromises();
      transport.searchJiraIssues.mockRejectedValueOnce(new Error("JQL rejected"));
      await chip(wrapper, "Unassigned").trigger("click");
      await flushPromises();
      expect(pressed(wrapper)).toEqual(["Open"]);
      expect(wrapper.find(".jira-error__message").text()).toContain("JQL rejected");
    });

    test("without a verified identity the Who chips are disabled and lead to the identity setup", async () => {
      transport.listJiraConnections.mockResolvedValue([
        { id: "jira-1", label: "Engineering", deployment: "cloud", webUrl: "https://one.example" },
      ]);
      smartQueries();
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      for (const label of ["Assigned to me", "Reported by me", "Watching"]) {
        expect(chip(wrapper, label).attributes("aria-disabled")).toBe("true");
        expect(chip(wrapper, label).attributes("title")).toContain("Jira identity");
      }
      for (const label of ["Unassigned", "Open", "Current sprint"])
        expect(chip(wrapper, label).attributes("aria-disabled")).toBeUndefined();
      transport.buildJiraOwnIssuesQuery.mockClear();
      await chip(wrapper, "Watching").trigger("click");
      await flushPromises();
      expect(transport.buildJiraOwnIssuesQuery).not.toHaveBeenCalled();
      expect(wrapper.find(".jira-human-identity-setup").exists()).toBe(true);
      expect(pressed(wrapper)).toEqual([]);
    });

    test("facets count the loaded issues, narrow them without asking Jira and can be cleared", async () => {
      const row = (id: string, status: string, issueType: string, priority: string, assignee?: string) => ({
        ref: { provider: "jira", connectionId: "jira-1", issueId: id, issueKey: `ENG-${id}` },
        summary: `Issue ${id}`,
        status,
        issueType,
        priority,
        ...(assignee ? { assignee } : {}),
      });
      transport.searchJiraIssues.mockResolvedValue([
        row("1", "Open", "Bug", "High", "Alice"),
        row("2", "In Progress", "Bug", "Low", "Bob"),
        row("3", "In Progress", "Task", "High", "Alice"),
      ]);
      const wrapper = mount(JiraInboxPane, { props: { workspaceId: "jira:ws" } });
      await flushPromises();
      const facet = (text: string) =>
        wrapper.findAll(".jira-facet").find((candidate) => candidate.text().startsWith(text))!;
      expect(facet("Bug").text()).toBe("Bug 2");
      expect(facet("Task").text()).toBe("Task 1");
      expect(facet("In Progress").text()).toBe("In Progress 2");
      expect(wrapper.findAll(".jira-facet--person")).toHaveLength(2);
      const searches = transport.searchJiraIssues.mock.calls.length;

      await facet("Bug").trigger("click");
      expect(wrapper.findAll(".jira-issue")).toHaveLength(2);
      expect(wrapper.get(".jira-list-toolbar__count").text()).toContain("Showing 2 of 3 loaded issues");
      expect(facet("In Progress").text()).toBe("In Progress 1");
      await facet("In Progress").trigger("click");
      expect(wrapper.findAll(".jira-issue").map((issue) => issue.text())).toEqual([expect.stringContaining("ENG-2")]);
      expect(wrapper.get(".jira-list-toolbar__count").text()).toContain("Showing 1 of 3 loaded issues");
      expect(transport.searchJiraIssues.mock.calls.length).toBe(searches);

      await wrapper.get(".jira-list-toolbar__count").get("button").trigger("click");
      expect(wrapper.findAll(".jira-issue")).toHaveLength(3);
      expect(wrapper.find(".jira-list-toolbar__count button").exists()).toBe(false);
    });
  });
});
