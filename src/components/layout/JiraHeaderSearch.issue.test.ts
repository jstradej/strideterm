import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import JiraHeaderSearch from "./JiraHeaderSearch.vue";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { resetJiraNudgeThrottleForTests } from "../../lib/jira-activity.js";
import { resetJiraMyIssuesForTests } from "../../composables/useJiraMyIssues.js";
import { resetGitHubRepositoryCacheForTests } from "../common/combobox-options.js";
import {
  type AnyApi,
  mountedWrappers,
  setup,
  jiraInbox,
  type,
} from "../../../test/helpers/JiraHeaderSearch-harness.js";

describe("JiraHeaderSearch — an open GitHub issue keeps its state", () => {
  const row = {
    provider: "github",
    connectionId: "gh-detail",
    repository: "acme/widgets",
    id: "100",
    number: 42,
    title: "Add login telemetry",
    state: "open",
    updatedAt: "2026-03-03T09:00:00Z",
    url: "https://github.com/acme/widgets/issues/42",
  };
  const detail = {
    ...row,
    body: "The issue body",
    discussion: {
      total: 2,
      state: "partial",
      nextPage: 2,
      comments: [
        {
          id: "3",
          author: "octocat",
          body: "An earlier comment",
          createdAt: "2026-03-02T09:00:00Z",
          url: `${row.url}#issuecomment-3`,
        },
      ],
    },
  };
  const logRenderer = vi.fn();

  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    logRenderer.mockReset();
    (window as AnyApi).strideterm = { startupFlags: { windowId: "win-test" }, logRenderer };
    resetJiraNudgeThrottleForTests();
    resetJiraMyIssuesForTests();
  });
  afterEach(() => {
    mountedWrappers.splice(0).forEach((wrapper) => wrapper.unmount());
    document.body.innerHTML = "";
    localStorage.clear();
  });

  async function openDetail(api: AnyApi, detailExtra: AnyApi = {}) {
    const searchGitHubIssues = vi
      .fn()
      // The search the Issues tab opens with.
      .mockResolvedValueOnce({ issues: [], exact: false, partial: false })
      .mockResolvedValueOnce({ issues: [row], exact: true, partial: false })
      .mockResolvedValueOnce({ issues: [{ ...structuredClone(detail), ...detailExtra }], exact: true, partial: false });
    const mounted = setup(
      {
        listJiraConnections: vi.fn().mockResolvedValue([]),
        searchGitHubIssues,
        updateGitHubIssue: vi.fn(),
        ...api,
      },
      [jiraInbox],
      { githubPane: true },
    );
    mounted.store.payload = {
      ...mounted.store.payload,
      github: { connections: [{ id: row.connectionId, enabled: true, profileId: "default" }] },
    } as AnyApi;
    await flushPromises();
    await type(mounted.wrapper, "acme/widgets#42");
    expect(document.querySelector(".jira-header-search__github-issue h3")?.textContent).toBe(row.title);
    return { ...mounted, searchGitHubIssues };
  }
  const issueButton = (label: string) =>
    Array.from(document.querySelectorAll<HTMLButtonElement>(".jira-header-search__github-issue button")).find(
      (entry) => entry.textContent?.trim() === label,
    );
  async function startComment(text: string) {
    issueButton("Add comment")!.click();
    await flushPromises();
    const textarea = document.querySelector<HTMLTextAreaElement>(".jira-header-search__github-issue form textarea")!;
    textarea.value = text;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await flushPromises();
    return textarea;
  }

  describe("on a remote client", () => {
    async function openRemote(who: { mobile: boolean; capable: boolean }, api: AnyApi = {}) {
      if (who.mobile) vi.stubGlobal("StridetermHost", { postMessage: vi.fn() });
      const mounted = await openDetail({ isRemote: true, ...api });
      mounted.store.isRemoteTransport = true;
      mounted.store.payload = {
        ...mounted.store.payload,
        meta: { capabilities: { mobileRepositoryActions: who.capable } },
      } as AnyApi;
      await flushPromises();
      return mounted;
    }
    afterEach(() => vi.unstubAllGlobals());

    it.each([
      ["a browser session", { mobile: false, capable: true }, false],
      ["a phone on an older desktop", { mobile: true, capable: false }, false],
      ["a paired phone", { mobile: true, capable: true }, true],
    ])("offers editing and closing to %s only where the desktop answers it", async (_name, who, offered) => {
      await openRemote(who);
      expect(Boolean(issueButton("Edit issue"))).toBe(offered);
      expect(Boolean(document.querySelector(".jira-header-search__more-menu"))).toBe(offered);
    });

    it("keeps the typed edit when the phone lost the answer and says it may have been saved", async () => {
      const lost = Object.assign(new Error("Cannot reach the desktop right now."), {
        isRemoteTransport: true,
        kind: "network",
        statusCode: 0,
      });
      const updateGitHubIssue = vi.fn().mockRejectedValue(lost);
      const { searchGitHubIssues } = await openRemote({ mobile: true, capable: true }, { updateGitHubIssue });
      issueButton("Edit issue")!.click();
      await flushPromises();
      const title = () =>
        document.querySelector<HTMLInputElement>('.jira-header-search__github-issue form input[type="text"]')!;
      title().value = "A retitled issue";
      title().dispatchEvent(new Event("input", { bubbles: true }));
      await flushPromises();
      issueButton("Save issue")!.click();
      await flushPromises();
      expect(document.body.textContent).toContain(
        "The change may have reached GitHub. Refresh the issue and check it before trying again.",
      );
      searchGitHubIssues.mockResolvedValueOnce({ issues: [structuredClone(detail)], exact: true, partial: false });
      issueButton("Refresh issue details")!.click();
      await flushPromises();
      expect(title().value).toBe("A retitled issue");
      expect(updateGitHubIssue).toHaveBeenCalledOnce();
    });
  });

  describe("issue statuses", () => {
    const statusOptions = [
      { id: "S1", name: "In progress", category: "started", closes: false },
      { id: "S2", name: "Done", category: "completed", closes: true, stateReason: "completed" },
      { id: "S3", name: "Duplicate", category: "duplicate", closes: true, stateReason: "duplicate" },
    ];
    const withStatuses = {
      status: { name: "In progress", category: "started" },
      viewerCanSetStatus: true,
      statusOptions,
    };
    const menuItems = () =>
      Array.from(document.querySelectorAll<HTMLButtonElement>(".jira-header-search__more-menu-list button"));
    const menuItem = (label: string) => menuItems().find((item) => item.textContent?.replace("✓", "").trim() === label);
    const openStatusMenu = async () => {
      document.querySelector<HTMLElement>(".jira-header-search__more-menu summary")!.click();
      await flushPromises();
    };

    it("replaces Close with a status picker that skips Duplicate and marks the current status", async () => {
      await openDetail({ setGitHubIssueStatus: vi.fn() }, withStatuses);
      await openStatusMenu();
      expect(menuItems().map((item) => item.textContent?.trim())).toEqual(
        expect.arrayContaining(["✓In progress", "Done"]),
      );
      expect(menuItem("Duplicate")).toBeUndefined();
      expect(menuItem("Close issue")).toBeUndefined();
      expect(menuItem("In progress")?.getAttribute("aria-checked")).toBe("true");
    });

    it("keeps Close and Reopen without statuses, without the permission or without the write", async () => {
      await openDetail({ setGitHubIssueStatus: vi.fn() });
      await openStatusMenu();
      expect(menuItem("Close issue")).toBeDefined();
      mountedWrappers.splice(0).forEach((wrapper) => wrapper.unmount());
      document.body.innerHTML = "";
      await openDetail({ setGitHubIssueStatus: vi.fn() }, { ...withStatuses, viewerCanSetStatus: false });
      await openStatusMenu();
      expect(menuItem("Close issue")).toBeDefined();
      expect(menuItem("Done")).toBeUndefined();
      mountedWrappers.splice(0).forEach((wrapper) => wrapper.unmount());
      document.body.innerHTML = "";
      await openDetail({ setGitHubIssueStatus: undefined }, withStatuses);
      await openStatusMenu();
      expect(menuItem("Close issue")).toBeDefined();
    });

    it("changes to an open status at once and to a closing one only after a confirmation", async () => {
      const setGitHubIssueStatus = vi
        .fn()
        .mockResolvedValueOnce({
          state: "confirmed",
          issue: { ...row, updatedAt: "2026-03-04T09:00:00Z", status: { name: "Backlog", category: "backlog" } },
        })
        .mockResolvedValueOnce({
          state: "confirmed",
          issue: {
            ...row,
            state: "closed",
            updatedAt: "2026-03-05T09:00:00Z",
            status: { name: "Done", category: "completed" },
          },
        });
      await openDetail(
        { setGitHubIssueStatus },
        {
          ...withStatuses,
          statusOptions: [{ id: "S0", name: "Backlog", category: "backlog", closes: false }, ...statusOptions],
        },
      );
      await openStatusMenu();
      menuItem("Backlog")!.click();
      await flushPromises();
      expect(setGitHubIssueStatus).toHaveBeenCalledExactlyOnceWith({
        connectionId: "gh-detail",
        repository: "acme/widgets",
        number: 42,
        issueId: "100",
        expectedUpdatedAt: row.updatedAt,
        statusId: "S0",
      });
      expect(document.querySelector(".jira-header-search__notice")?.textContent).toContain(
        "Status changed to Backlog.",
      );

      await openStatusMenu();
      menuItem("Done")!.click();
      await flushPromises();
      expect(setGitHubIssueStatus).toHaveBeenCalledTimes(1);
      expect(document.querySelector(".jira-header-search__github-card")?.textContent).toContain(
        "This closes the issue",
      );
      issueButton("Cancel")!.click();
      await flushPromises();
      expect(setGitHubIssueStatus).toHaveBeenCalledTimes(1);

      await openStatusMenu();
      menuItem("Done")!.click();
      await flushPromises();
      issueButton("Set status")!.click();
      await flushPromises();
      expect(setGitHubIssueStatus).toHaveBeenCalledTimes(2);
      expect(setGitHubIssueStatus.mock.calls[1]![0]).toMatchObject({
        statusId: "S2",
        expectedUpdatedAt: "2026-03-04T09:00:00Z",
      });
      expect(document.querySelector(".jira-header-search__notice")?.textContent).toContain("Status changed to Done.");
    });

    it("shows Changing status… while the write runs and reports a failure as a toast", async () => {
      let fail: (_reason: unknown) => void = () => undefined;
      const setGitHubIssueStatus = vi.fn(() => new Promise((_resolve, reject) => (fail = reject)));
      const showError = vi.spyOn(useNotificationStore(), "showError");
      await openDetail({ setGitHubIssueStatus }, withStatuses);
      await openStatusMenu();
      // "In progress" is the current status, so another open one is not on offer; use a closing one and confirm.
      menuItem("Done")!.click();
      await flushPromises();
      issueButton("Set status")!.click();
      await flushPromises();
      await openStatusMenu();
      expect(document.querySelector(".jira-header-search__more-menu-heading")?.textContent).toContain(
        "Changing status…",
      );
      fail(new Error("GitHub request failed (403): Resource not accessible"));
      await flushPromises();
      expect(showError).toHaveBeenCalledWith(
        "Could not change the status of acme/widgets#42",
        expect.stringContaining("Resource not accessible"),
      );
    });

    it("reports a rejected change as a toast and keeps the status shown", async () => {
      const setGitHubIssueStatus = vi
        .fn()
        .mockResolvedValue({ state: "rejected", issue: row, message: "Not allowed." });
      const showError = vi.spyOn(useNotificationStore(), "showError");
      await openDetail(
        { setGitHubIssueStatus },
        {
          ...withStatuses,
          statusOptions: [{ id: "S0", name: "Backlog", category: "backlog", closes: false }, ...statusOptions],
        },
      );
      await openStatusMenu();
      menuItem("Backlog")!.click();
      await flushPromises();
      expect(showError).toHaveBeenCalledWith(
        "Could not change the status of acme/widgets#42",
        expect.stringContaining("Not allowed"),
      );
    });

    describe("status pill and edit form", () => {
      const withBacklog = {
        ...withStatuses,
        statusOptions: [{ id: "S0", name: "Backlog", category: "backlog", closes: false }, ...statusOptions],
      };
      const pillButton = () =>
        document.querySelector<HTMLButtonElement>(
          '.jira-header-search__meta--state button[aria-label="Change status"]',
        );
      const pick = async (ariaLabel: string, optionLabel: string) => {
        document.querySelector<HTMLButtonElement>(`button[aria-label="${ariaLabel}"]`)!.click();
        await flushPromises();
        const option = Array.from(document.querySelectorAll<HTMLElement>(".custom-select__option")).find(
          (item) => item.textContent?.trim() === optionLabel,
        )!;
        option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
        await flushPromises();
      };
      const optionLabels = () =>
        Array.from(document.querySelectorAll(".custom-select__option")).map((item) => item.textContent?.trim());
      const startEdit = async () => {
        issueButton("Edit issue")!.click();
        await flushPromises();
      };
      const editForm = () => document.querySelector<HTMLFormElement>(".jira-header-search__github-edit")!;
      const submitEdit = async () => {
        editForm().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        await flushPromises();
      };
      const retitle = async (title: string) => {
        const input = editForm().querySelector("input")!;
        input.value = title;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await flushPromises();
      };
      const saved = (extra: AnyApi = {}) => ({
        state: "confirmed",
        issue: { ...row, title: "New title", updatedAt: "2026-03-04T09:00:00Z", ...extra },
      });

      it("turns the pill into a picker that marks the current status and skips Duplicate", async () => {
        await openDetail({ setGitHubIssueStatus: vi.fn() }, withStatuses);
        expect(pillButton()?.textContent).toContain("In progress");
        expect(document.querySelector("strong.jira-header-search__state--detail")).toBeNull();
        pillButton()!.click();
        await flushPromises();
        expect(optionLabels()).toEqual(["In progress", "Done"]);
        expect(document.querySelector(".custom-select__option--selected")?.textContent?.trim()).toBe("In progress");
      });

      it("writes an open status at once and asks before a closing one", async () => {
        const setGitHubIssueStatus = vi.fn().mockResolvedValue({
          state: "confirmed",
          issue: { ...row, updatedAt: "2026-03-04T09:00:00Z", status: { name: "Backlog", category: "backlog" } },
        });
        await openDetail({ setGitHubIssueStatus }, withBacklog);
        await pick("Change status", "Backlog");
        expect(setGitHubIssueStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ statusId: "S0" }));
        await pick("Change status", "Done");
        expect(setGitHubIssueStatus).toHaveBeenCalledTimes(1);
        expect(document.querySelector(".jira-header-search__github-card")?.textContent).toContain(
          "This closes the issue",
        );
      });

      it("stays a read-only pill without statuses, without the permission or without the write", async () => {
        await openDetail({ setGitHubIssueStatus: vi.fn() });
        expect(pillButton()).toBeNull();
        expect(document.querySelector("strong.jira-header-search__state--detail")).not.toBeNull();
        mountedWrappers.splice(0).forEach((wrapper) => wrapper.unmount());
        document.body.innerHTML = "";
        await openDetail({ setGitHubIssueStatus: vi.fn() }, { ...withStatuses, viewerCanSetStatus: false });
        expect(pillButton()).toBeNull();
        mountedWrappers.splice(0).forEach((wrapper) => wrapper.unmount());
        document.body.innerHTML = "";
        await openDetail({ setGitHubIssueStatus: undefined }, withStatuses);
        expect(pillButton()).toBeNull();
        expect(document.querySelector("strong.jira-header-search__state--detail")).not.toBeNull();
      });

      it("is not a picker while the edit form is open", async () => {
        await openDetail({ setGitHubIssueStatus: vi.fn() }, withStatuses);
        await startEdit();
        expect(pillButton()).toBeNull();
        expect(document.querySelector("strong.jira-header-search__state--detail")).not.toBeNull();
      });

      it("saves a status-only change from the edit form with the fresh updatedAt and no confirmation", async () => {
        const setGitHubIssueStatus = vi.fn().mockResolvedValue({
          state: "confirmed",
          issue: { ...row, state: "closed", updatedAt: "2026-03-05T09:00:00Z", status: { name: "Done" } },
        });
        const updateGitHubIssue = vi.fn();
        await openDetail({ setGitHubIssueStatus, updateGitHubIssue }, withStatuses);
        await startEdit();
        const submit = editForm().querySelector<HTMLButtonElement>('[type="submit"]')!;
        expect(submit.disabled).toBe(true);
        await pick("Status", "Done");
        expect(submit.disabled).toBe(false);
        await submitEdit();
        expect(updateGitHubIssue).not.toHaveBeenCalled();
        expect(setGitHubIssueStatus).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ statusId: "S2", expectedUpdatedAt: row.updatedAt }),
        );
        expect(document.querySelector(".jira-header-search__github-edit")).toBeNull();
        expect(document.querySelector(".jira-header-search__notice")?.textContent).toContain("Status changed to Done.");
      });

      it("saves the edit first, then the status against the updated issue", async () => {
        const calls: string[] = [];
        const updateGitHubIssue = vi.fn(async () => (calls.push("update"), saved()));
        const setGitHubIssueStatus = vi.fn(async () => {
          calls.push("status");
          return { state: "confirmed", issue: { ...row, updatedAt: "2026-03-05T09:00:00Z", status: { name: "Done" } } };
        });
        await openDetail({ setGitHubIssueStatus, updateGitHubIssue }, withStatuses);
        await startEdit();
        await retitle("New title");
        await pick("Status", "Done");
        await submitEdit();
        expect(calls).toEqual(["update", "status"]);
        expect(setGitHubIssueStatus).toHaveBeenCalledWith(
          expect.objectContaining({ statusId: "S2", expectedUpdatedAt: "2026-03-04T09:00:00Z" }),
        );
      });

      it("does not write the status when the edit fails", async () => {
        const updateGitHubIssue = vi.fn().mockRejectedValue(new Error("GitHub request failed (403): Forbidden"));
        const setGitHubIssueStatus = vi.fn();
        await openDetail({ setGitHubIssueStatus, updateGitHubIssue }, withStatuses);
        await startEdit();
        await retitle("New title");
        await pick("Status", "Done");
        await submitEdit();
        expect(setGitHubIssueStatus).not.toHaveBeenCalled();
        expect(document.querySelector(".jira-header-search__notice--error")?.textContent).toContain("Forbidden");
      });

      it("keeps the saved edit and reports the error when the status write fails", async () => {
        const updateGitHubIssue = vi.fn().mockResolvedValue(saved());
        const setGitHubIssueStatus = vi.fn().mockRejectedValue(new Error("GitHub request failed (403): Denied"));
        const showError = vi.spyOn(useNotificationStore(), "showError");
        await openDetail({ setGitHubIssueStatus, updateGitHubIssue }, withStatuses);
        await startEdit();
        await retitle("New title");
        await pick("Status", "Done");
        await submitEdit();
        expect(showError).toHaveBeenCalledWith(
          "Could not change the status of acme/widgets#42",
          expect.stringContaining("Denied"),
        );
        expect(document.querySelector(".jira-header-search__github-issue h3")?.textContent).toBe("New title");
      });
    });
  });

  it("keeps loaded comments and comment posting when the next comment page fails", async () => {
    const { searchGitHubIssues } = await openDetail({});
    searchGitHubIssues.mockRejectedValueOnce(new Error("GitHub rate limit"));
    issueButton("Load more comments")!.click();
    await flushPromises();

    const issue = document.querySelector(".jira-header-search__github-issue")!;
    expect(issue.textContent).toContain("An earlier comment");
    expect(issue.textContent).toContain("More comments could not be loaded. Select Load more comments to try again.");
    expect(issue.textContent).not.toContain("Comments could not be loaded.");
    expect(issueButton("Load more comments")).toBeDefined();
    expect(issueButton("Add comment")).toBeDefined();
    expect(logRenderer).toHaveBeenCalledWith("warn", "[github-issue] could not load more comments", {
      message: "GitHub rate limit",
    });
  });

  async function submitComment() {
    document
      .querySelector(".jira-header-search__github-issue form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushPromises();
  }

  it.each([false, true])("shows the mobile comment action only if the host supports it (%s)", async (supported) => {
    vi.spyOn(useAppStore(), "isMobileSession").mockReturnValue(true);
    const comment = {
      id: "4",
      author: "octocat",
      body: "Reviewed the report.",
      createdAt: "2026-03-03T10:00:00Z",
      url: `${row.url}#issuecomment-4`,
    };
    const commentGitHubIssue = vi.fn().mockResolvedValue({ state: "posted", comment });
    const { store } = await openDetail({ updateGitHubIssue: undefined, commentGitHubIssue });
    store.payload = {
      ...store.payload,
      meta: { capabilities: supported ? { mobileGitHubIssueComments: true } : {} },
    } as AnyApi;
    await flushPromises();
    expect(issueButton("Edit issue")).toBeUndefined();
    expect(issueButton("Close issue")).toBeUndefined();
    if (supported) {
      await startComment(comment.body);
      await submitComment();
      expect(commentGitHubIssue).toHaveBeenCalledExactlyOnceWith({
        action: "comment",
        connectionId: row.connectionId,
        repository: row.repository,
        number: row.number,
        issueId: row.id,
        expectedUpdatedAt: row.updatedAt,
        expectedCommentCount: detail.discussion.total,
        body: comment.body,
      });
      expect(document.querySelector(".jira-header-search__notice")?.textContent).toContain("Comment posted.");
    } else {
      expect(issueButton("Add comment")).toBeUndefined();
      expect(commentGitHubIssue).not.toHaveBeenCalled();
    }
  });

  it("says the comment was not posted when the request failed before anything was sent", async () => {
    const updateGitHubIssue = vi
      .fn()
      .mockRejectedValue(new Error("GitHub request failed (401): The token could not be authenticated."));
    await openDetail({ updateGitHubIssue });
    await startComment("My comment");
    await submitComment();
    const notice = document.querySelector(".jira-header-search__notice--error")!;
    expect(notice.textContent).toContain("Comment not posted: The token could not be authenticated.");
    expect(notice.textContent).not.toContain("Check the discussion on GitHub");
    expect(logRenderer).toHaveBeenCalledWith(
      "warn",
      "[github-issue] issue write did not succeed",
      expect.objectContaining({ action: "comment", repository: "acme/widgets", number: 42, kind: "failed" }),
    );
  });

  it("only asks the user to check the discussion when the comment may exist, and logs it", async () => {
    const updateGitHubIssue = vi.fn().mockResolvedValue({ state: "uncertain" });
    await openDetail({ updateGitHubIssue });
    await startComment("My comment");
    await submitComment();
    expect(document.querySelector(".jira-header-search__notice--error")?.textContent).toContain(
      "The comment could not be verified. Check the discussion on GitHub before posting it again.",
    );
    expect(logRenderer).toHaveBeenCalledWith(
      "warn",
      "[github-issue] issue write did not succeed",
      expect.objectContaining({ action: "comment", kind: "uncertain" }),
    );
  });

  it("shows a rejected write as a warning notice and logs it without the comment text", async () => {
    const updateGitHubIssue = vi
      .fn()
      .mockResolvedValue({ state: "rejected", issue: row, message: "Comments are locked." });
    await openDetail({ updateGitHubIssue });
    await startComment("Secret draft text");
    await submitComment();
    expect(document.querySelector(".jira-header-search__notice--error")?.textContent).toContain("Comments are locked.");
    const logged = logRenderer.mock.calls.filter(
      ([, message]) => message === "[github-issue] issue write did not succeed",
    );
    expect(logged).toHaveLength(1);
    expect(JSON.stringify(logged[0])).not.toContain("Secret draft text");
  });

  it("ignores list navigation keys while the issue detail is open", async () => {
    const { wrapper, searchGitHubIssues } = await openDetail({});
    const textarea = await startComment("Draft reply");
    const input = wrapper.find("input");
    await input.trigger("keydown", { key: "ArrowDown" });
    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();

    expect(searchGitHubIssues).toHaveBeenCalledTimes(3);
    expect(textarea.isConnected).toBe(true);
    expect(textarea.value).toBe("Draft reply");
  });

  it("holds the view during a comment write and still reports an outcome that arrives after the view moved on", async () => {
    let finish: (_value: unknown) => void = () => undefined;
    const updateGitHubIssue = vi.fn(() => new Promise((resolve) => (finish = resolve)));
    const { wrapper } = await openDetail({ updateGitHubIssue });
    await startComment("My comment");
    document
      .querySelector(".jira-header-search__github-issue form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushPromises();
    expect(updateGitHubIssue).toHaveBeenCalledOnce();

    const input = wrapper.find("input");
    expect(input.attributes("readonly")).toBeDefined();
    expect(issueButton("Back to results")?.disabled).toBe(true);
    await input.trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(document.querySelector(".jira-header-search__github-issue")).not.toBeNull();

    // A search filter still moves the view away; the write's outcome must not vanish with it.
    document.querySelector<HTMLInputElement>(".jira-header-search__sources input[type=checkbox]")!.click();
    await flushPromises();
    expect(document.querySelector(".jira-header-search__github-issue")).toBeNull();
    finish({ state: "rejected", issue: row, message: "Comments are locked." });
    await flushPromises();

    const toast = useNotificationStore().persistentToasts.find(
      (entry) => entry.title === "Could not post the comment on acme/widgets#42",
    );
    expect(toast?.body).toBe("Comments are locked.");
    expect(logRenderer).toHaveBeenCalledWith("warn", "[toast] Could not post the comment on acme/widgets#42", {
      message: "Comments are locked.",
    });
  });

  it("reports a failed write after the tab closed without a new search", async () => {
    let fail: (_cause: unknown) => void = () => undefined;
    const updateGitHubIssue = vi.fn(() => new Promise((_resolve, reject) => (fail = reject)));
    const { wrapper } = await openDetail({ updateGitHubIssue });
    issueButton("Close issue")!.click();
    await flushPromises();
    issueButton("Close issue")!.click();
    await flushPromises();
    expect(updateGitHubIssue).toHaveBeenCalledOnce();

    // Leaving the tab unmounts it without starting anything new.
    wrapper.unmount();
    mountedWrappers.splice(mountedWrappers.indexOf(wrapper), 1);
    await flushPromises();
    expect(document.querySelector(".jira-header-search__github-issue")).toBeNull();
    fail(new Error("GitHub did not answer"));
    await flushPromises();

    const toast = useNotificationStore().persistentToasts.find(
      (entry) => entry.title === "Could not close acme/widgets#42",
    );
    expect(toast?.body).toBe("GitHub did not answer");
  });

  describe("repository combobox", () => {
    const repositories = [
      { id: 1, name: "web", fullName: "acme/web", owner: "acme", remoteUrl: "", defaultBranch: "main" },
      { id: 2, name: "api", fullName: "acme/api", owner: "acme", remoteUrl: "", defaultBranch: "main" },
    ];
    const pick = async (label: string) => {
      const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"] .combobox__label')).find(
        (element) => element.textContent === label,
      );
      expect(option).toBeDefined();
      option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await flushPromises();
    };
    beforeEach(() => {
      resetGitHubRepositoryCacheForTests();
      window.localStorage.clear();
    });

    it("suggests the account's repositories in the pane filter and saves a pick without searching", async () => {
      const githubQuickFixListRepos = vi.fn().mockResolvedValue({ repositories });
      const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: true, partial: false });
      const store = useAppStore();
      store.payload = {
        appState: {
          workspaces: [],
          activeWorkspaceId: "",
          activeProfileId: "default",
          profiles: [{ id: "default", name: "Default" }],
          windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "" }],
        },
        github: { connections: [{ id: "gh-pane", enabled: true, profileId: "default" }] },
      } as AnyApi;
      vi.spyOn(store, "getApi").mockReturnValue({ githubQuickFixListRepos, searchGitHubIssues } as AnyApi);
      const wrapper = mount(JiraHeaderSearch, { props: { githubPane: true }, attachTo: document.body });
      mountedWrappers.push(wrapper);
      await flushPromises();

      const field = document.querySelector<HTMLInputElement>('input[aria-label="GitHub search repository"]')!;
      expect(field.getAttribute("role")).toBe("combobox");
      expect(field.getAttribute("maxlength")).toBe("200");
      expect(field.hasAttribute("modelmodifiers")).toBe(false);
      expect(githubQuickFixListRepos).not.toHaveBeenCalled();
      field.dispatchEvent(new FocusEvent("focus"));
      await flushPromises();
      expect(githubQuickFixListRepos).toHaveBeenCalledExactlyOnceWith({ connectionId: "gh-pane" }, { quiet: true });
      await pick("acme/web");

      expect(field.value).toBe("acme/web");
      // Only the search the tab opened with; picking a repository does not search again.
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
      const saved = () =>
        JSON.parse(window.localStorage.getItem("strideterm.github-issue-filters.default:gh-pane") || "{}");
      expect(saved().repository).toBe("acme/web");

      // A repository the list does not show is typed; leaving the field saves it, like the old change event.
      field.focus();
      field.value = " acme/typed ";
      field.dispatchEvent(new Event("input", { bubbles: true }));
      await flushPromises();
      field.blur();
      field.dispatchEvent(new FocusEvent("blur"));
      await flushPromises();
      expect(saved().repository).toBe("acme/typed");
      // Only the search the tab opened with; picking a repository does not search again.
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
    });

    it("creates an issue in a repository picked from the list", async () => {
      const createGitHubIssue = vi.fn().mockResolvedValue({
        state: "created",
        issue: {
          provider: "github",
          connectionId: "gh-new",
          repository: "acme/api",
          id: "1",
          number: 1,
          title: "Crash",
          state: "open",
          url: "https://github.com/acme/api/issues/1",
        },
      });
      const githubQuickFixListRepos = vi.fn().mockResolvedValue({ repositories });
      const { store, wrapper } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([]),
        createGitHubIssue,
        githubQuickFixListRepos,
      });
      store.payload = {
        ...store.payload,
        github: { connections: [{ id: "gh-new", enabled: true, profileId: "default" }] },
      } as AnyApi;
      await flushPromises();
      await wrapper.find("input").trigger("focus");
      Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "New issue")
        ?.click();
      await flushPromises();
      const form = document.querySelector<HTMLFormElement>(".jira-header-search__github-issue form")!;
      const [repo, title] = Array.from(form.querySelectorAll("input"));
      expect(repo.getAttribute("role")).toBe("combobox");
      expect(repo.required).toBe(true);
      repo.dispatchEvent(new FocusEvent("focus"));
      await flushPromises();
      expect(githubQuickFixListRepos).toHaveBeenCalledWith({ connectionId: "gh-new" }, { quiet: true });
      await pick("acme/api");
      title.value = "Crash";
      title.dispatchEvent(new Event("input", { bubbles: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await flushPromises();
      expect(createGitHubIssue).toHaveBeenCalledWith({
        connectionId: "gh-new",
        repository: "acme/api",
        title: "Crash",
        body: "",
      });
    });
  });

  describe("issue attachments", () => {
    const repositories = [
      { id: 2, name: "api", fullName: "acme/api", owner: "acme", remoteUrl: "", defaultBranch: "main" },
    ];
    const pick = async (label: string) => {
      const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"] .combobox__label')).find(
        (element) => element.textContent === label,
      );
      expect(option).toBeDefined();
      option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await flushPromises();
    };
    it("creates the issue first, keeps its link when gh is unusable, and uploads nothing", async () => {
      const order: string[] = [];
      const createGitHubIssue = vi.fn().mockImplementation(async () => {
        order.push("create");
        return {
          state: "created",
          issue: {
            provider: "github",
            connectionId: "gh-new",
            repository: "acme/api",
            id: "1",
            number: 5,
            title: "Crash",
            state: "open",
            url: "https://github.com/acme/api/issues/5",
          },
        };
      });
      // The card probes as soon as the form opens and gh is fine then; it is gone by the time the issue exists.
      let probes = 0;
      const getGitHubCliStatus = vi.fn().mockImplementation(async () => {
        order.push("status");
        probes += 1;
        return probes === 1
          ? {
              ok: true,
              reason: "ok",
              platform: "linux",
              host: "github.com",
              minVersion: "2.99.0",
              version: "2.103.3",
              ghLogin: "me",
            }
          : { ok: false, reason: "missing", platform: "linux", host: "github.com", minVersion: "2.99.0" };
      });
      const addGitHubIssueAttachments = vi.fn();
      const { store, wrapper } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([]),
        createGitHubIssue,
        getGitHubCliStatus,
        addGitHubIssueAttachments,
        githubQuickFixListRepos: vi.fn().mockResolvedValue({ repositories }),
      });
      store.payload = {
        ...store.payload,
        github: { connections: [{ id: "gh-new", enabled: true, profileId: "default" }] },
      } as AnyApi;
      await flushPromises();
      await wrapper.find("input").trigger("focus");
      Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "New issue")
        ?.click();
      await flushPromises();
      // Opening the form probes gh at once, through the backend's cached answer.
      expect(getGitHubCliStatus).toHaveBeenCalledTimes(1);
      const form = document.querySelector<HTMLFormElement>(".jira-header-search__github-issue form")!;
      const [repo, title] = Array.from(form.querySelectorAll("input"));
      repo.dispatchEvent(new FocusEvent("focus"));
      await flushPromises();
      await pick("acme/api");
      title.value = "Crash";
      title.dispatchEvent(new Event("input", { bubbles: true }));
      const chooser = form.querySelector<HTMLInputElement>('input[type="file"]');
      // The card is collapsed until opened, so add the file through the open card.
      Array.from(form.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "Add files")
        ?.click();
      await flushPromises();
      const input = form.querySelector<HTMLInputElement>('input[type="file"]') ?? chooser!;
      const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])], "a.png", {
        type: "image/png",
      });
      Object.defineProperty(input, "files", { value: [png], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await flushPromises();
      // gh goes away before the issue is created; the user checks again.
      Array.from(form.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "Check again")
        ?.click();
      await flushPromises();
      order.length = 0;
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await flushPromises();
      expect(order[0]).toBe("create");
      expect(addGitHubIssueAttachments).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain("acme/api#5");
      expect(document.body.textContent).toContain("without its attachments");
    });

    it("asks before putting a text file gh can not attach into the new issue's description", async () => {
      const createGitHubIssue = vi.fn();
      const { store, wrapper } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([]),
        createGitHubIssue,
        getGitHubCliStatus: vi.fn().mockResolvedValue({
          ok: true,
          reason: "ok",
          platform: "darwin",
          host: "github.com",
          minVersion: "2.99.0",
          version: "2.103.3",
          ghLogin: "me",
        }),
        addGitHubIssueAttachments: vi.fn(),
        githubQuickFixListRepos: vi.fn().mockResolvedValue({ repositories }),
      });
      const openDialog = vi.spyOn(store, "openDialog").mockImplementation(() => undefined);
      vi.spyOn(store, "closeDialog").mockImplementation(() => undefined);
      store.payload = {
        ...store.payload,
        github: { connections: [{ id: "gh-new", enabled: true, profileId: "default" }] },
      } as AnyApi;
      await flushPromises();
      await wrapper.find("input").trigger("focus");
      Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "New issue")
        ?.click();
      await flushPromises();
      const form = document.querySelector<HTMLFormElement>(".jira-header-search__github-issue form")!;
      const description = form.querySelector<HTMLTextAreaElement>("textarea")!;
      description.value = "Steps below.";
      description.dispatchEvent(new Event("input", { bubbles: true }));
      Array.from(form.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "Add files")
        ?.click();
      await flushPromises();
      const input = form.querySelector<HTMLInputElement>('input[type="file"]')!;
      const file = new File(["# Mac setup\n\nbrew install gh\n"], "MHUB-MAC-SETUP.md");
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await flushPromises();

      expect(openDialog).toHaveBeenCalledOnce();
      const [name, props] = openDialog.mock.calls[0] as [string, AnyApi];
      expect(name).toBe("ConfirmDialog");
      expect(props.message).toContain("MHUB-MAC-SETUP.md can't be attached");
      expect(props.confirmLabel).toBe("Insert into description");
      expect(form.textContent).not.toContain("MHUB-MAC-SETUP.md");
      // Pressing the dialog's button lands outside the panel; the open dialog keeps the form from closing.
      (store as AnyApi).overlay = "ConfirmDialog";
      await flushPromises();
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await flushPromises();
      expect(document.querySelector(".jira-header-search__github-issue form")).toBe(form);
      (store as AnyApi).overlay = null;
      props.onConfirm();
      await flushPromises();
      expect(description.value).toBe(
        "Steps below.\n\n<details>\n<summary>MHUB-MAC-SETUP.md</summary>\n\n```markdown\n# Mac setup\n\nbrew install gh\n```\n\n</details>",
      );
      expect(createGitHubIssue).not.toHaveBeenCalled();
    });
    it("tells the user when the form closed before a confirmed text file could be inserted", async () => {
      const createGitHubIssue = vi.fn();
      const { store, wrapper } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([]),
        createGitHubIssue,
        getGitHubCliStatus: vi.fn().mockResolvedValue({
          ok: true,
          reason: "ok",
          platform: "darwin",
          host: "github.com",
          minVersion: "2.99.0",
          version: "2.103.3",
          ghLogin: "me",
        }),
        addGitHubIssueAttachments: vi.fn(),
        githubQuickFixListRepos: vi.fn().mockResolvedValue({ repositories }),
      });
      const openDialog = vi.spyOn(store, "openDialog").mockImplementation(() => undefined);
      vi.spyOn(store, "closeDialog").mockImplementation(() => undefined);
      store.payload = {
        ...store.payload,
        github: { connections: [{ id: "gh-new", enabled: true, profileId: "default" }] },
      } as AnyApi;
      await flushPromises();
      await wrapper.find("input").trigger("focus");
      Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "New issue")
        ?.click();
      await flushPromises();
      const form = document.querySelector<HTMLFormElement>(".jira-header-search__github-issue form")!;
      const description = form.querySelector<HTMLTextAreaElement>("textarea")!;
      description.value = "Steps below.";
      description.dispatchEvent(new Event("input", { bubbles: true }));
      Array.from(form.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "Add files")
        ?.click();
      await flushPromises();
      const input = form.querySelector<HTMLInputElement>('input[type="file"]')!;
      const file = new File(["# Mac setup\n\nbrew install gh\n"], "MHUB-MAC-SETUP.md");
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await flushPromises();

      const showError = vi.spyOn(useNotificationStore(), "showError").mockImplementation(() => undefined as never);
      const [, props] = openDialog.mock.calls[0] as [string, AnyApi];
      Array.from(form.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.textContent?.trim() === "Cancel")
        ?.click();
      await flushPromises();
      props.onConfirm();
      await flushPromises();
      expect(showError).toHaveBeenCalledWith("MHUB-MAC-SETUP.md not added", expect.any(Error));
    });
  });

  describe("Issues tab", () => {
    const githubIssue = (number: number) => ({
      provider: "github",
      connectionId: "gh-pane",
      repository: "acme/web",
      id: String(number),
      number,
      title: `Issue ${number}`,
      state: "open",
      url: `https://github.com/acme/web/issues/${number}`,
      updatedAt: "2026-03-01T00:00:00Z",
    });
    const mountPane = (searchGitHubIssues: ReturnType<typeof vi.fn>, extraApi: AnyApi = {}) => {
      const store = useAppStore();
      store.payload = {
        appState: {
          workspaces: [],
          activeWorkspaceId: "",
          activeProfileId: "default",
          profiles: [{ id: "default", name: "Default" }],
          windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "" }],
        },
        github: { connections: [{ id: "gh-pane", enabled: true, profileId: "default" }] },
      } as AnyApi;
      vi.spyOn(store, "getApi").mockReturnValue({ searchGitHubIssues, ...extraApi } as AnyApi);
      const wrapper = mount(JiraHeaderSearch, { props: { githubPane: true }, attachTo: document.body });
      mountedWrappers.push(wrapper);
      return wrapper;
    };
    const refreshButton = () => document.querySelector<HTMLButtonElement>('button[aria-label="Refresh issues"]')!;

    beforeEach(() => {
      window.localStorage.clear();
      vi.useFakeTimers({ toFake: ["Date"] });
    });
    afterEach(() => vi.useRealTimers());

    it("searches by itself on entering the tab, with open issues when nothing else narrows the search", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({
        issues: [githubIssue(1), githubIssue(2)],
        exact: false,
        partial: false,
        totalCount: 2,
      });
      mountPane(searchGitHubIssues);
      await flushPromises();

      expect(searchGitHubIssues).toHaveBeenCalledExactlyOnceWith(
        { connectionId: "gh-pane", pageSize: 50, cacheOnly: true, query: "", state: "open" },
        expect.any(AbortSignal),
      );
      expect(document.body.textContent).toContain("Issue 1");
      expect(document.body.textContent).toContain("Issue 2");
      expect(document.body.textContent).toContain("Updated just now");
      expect(document.querySelector<HTMLElement>(".jira-header-search__result-meta span:last-child")?.title).not.toBe(
        "",
      );
    });

    it("waits until typing stops and keeps the current list until the new results arrive", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce({ issues: [githubIssue(1)], exact: false, partial: false })
        .mockResolvedValueOnce({ issues: [githubIssue(2)], exact: false, partial: false });
      const wrapper = mountPane(searchGitHubIssues);
      await flushPromises();
      const input = wrapper.find("input");
      for (const value of ["te", "tes", "test"]) {
        await input.setValue(value);
        vi.advanceTimersByTime(300);
        await flushPromises();
        expect(document.body.textContent).toContain("Issue 1");
      }
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(800);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
      expect(searchGitHubIssues.mock.calls[1]![0]).toMatchObject({ query: "test" });
      expect(document.body.textContent).toContain("Issue 2");
      expect(document.body.textContent).not.toContain("Issue 1");
      // Text too short to search does not leave the old results looking like its own.
      await input.setValue("x");
      await flushPromises();
      expect(document.body.textContent).not.toContain("Issue 2");
    });

    it("keeps label, milestone and the other text filters folded until one of them is set", async () => {
      // The Issues tab keeps the field filters; quick search leaves them out (see the header test).
      const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false });
      mountPane(searchGitHubIssues);
      await flushPromises();
      const more = document.querySelector<HTMLDetailsElement>(".jira-header-search__more-filters")!;
      expect(more.open).toBe(false);
      expect(more.querySelector("summary")?.textContent?.trim()).toBe("More filters");
      const label = more.querySelector<HTMLInputElement>("input[type=text]")!;
      label.value = "bug";
      label.dispatchEvent(new Event("input"));
      label.dispatchEvent(new Event("blur"));
      await flushPromises();
      expect(more.open).toBe(true);
      expect(more.querySelector("summary")?.textContent).toContain("(1 set)");
    });

    const pickSelectOption = async (ariaLabel: string, optionLabel: string) => {
      document.querySelector<HTMLButtonElement>(`button[aria-label="${ariaLabel}"]`)!.click();
      await flushPromises();
      const option = Array.from(document.querySelectorAll<HTMLElement>(".custom-select__option")).find(
        (item) => item.textContent?.trim() === optionLabel,
      )!;
      option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      await flushPromises();
    };

    it("offers the repository's statuses under the states and sends the chosen one in place of the state", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false });
      const githubIssueFilterOptions = vi.fn().mockResolvedValue({
        labels: [],
        milestones: [],
        users: [],
        statuses: [
          { id: "S1", name: "In progress", category: "started", closes: false },
          { id: "S2", name: "Done", category: "completed", closes: true },
        ],
      });
      mountPane(searchGitHubIssues, { githubIssueFilterOptions });
      await flushPromises();
      // The statuses load when the state filter is first used, not before.
      expect(githubIssueFilterOptions).not.toHaveBeenCalled();
      const stateButton = document.querySelector<HTMLButtonElement>(
        'button[aria-label="GitHub text search issue state"]',
      )!;
      stateButton.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      stateButton.click();
      await flushPromises();
      expect(
        Array.from(document.querySelectorAll(".custom-select__option")).map((item) => item.textContent?.trim()),
      ).toEqual(["All states", "Open", "Closed", "Status", "In progress", "Done"]);
      document.querySelector<HTMLElement>('[aria-label="GitHub text search issue state"]')!.click();
      await flushPromises();

      await pickSelectOption("GitHub text search issue state", "In progress");
      refreshButton().click();
      await flushPromises();
      // The status implies the state: Open is reset to All states and the request has no state.
      expect(searchGitHubIssues).toHaveBeenLastCalledWith(
        { connectionId: "gh-pane", pageSize: 50, forceRefresh: true, query: "", status: "In progress" },
        expect.any(AbortSignal),
      );
      const saved = JSON.parse(window.localStorage.getItem("strideterm.github-issue-filters.default:gh-pane")!);
      expect(saved).toMatchObject({ state: "all", status: "In progress" });
      expect(saved.history[0]).toMatchObject({ status: "In progress" });
      expect(document.body.textContent).toContain("Clear filters");

      document.querySelector<HTMLButtonElement>('button[aria-label="Recent GitHub issue filters"]')!.click();
      await flushPromises();
      expect(
        Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).map((item) => item.textContent?.trim()),
      ).toContain("Status · In progress");
      document.querySelector<HTMLElement>("body")!.click();

      await pickSelectOption("GitHub text search issue state", "Closed");
      refreshButton().click();
      await flushPromises();
      const last = searchGitHubIssues.mock.calls.at(-1)![0];
      expect(last).toMatchObject({ state: "closed" });
      expect(last).not.toHaveProperty("status");
    });

    it("falls back to the statuses seen in the results when the repository's could not be read", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({
        issues: [{ ...githubIssue(1), status: { name: "In review", category: "started" } }, githubIssue(2)],
        exact: false,
        partial: false,
      });
      mountPane(searchGitHubIssues, { githubIssueFilterOptions: vi.fn().mockRejectedValue(new Error("nope")) });
      await flushPromises();
      document.querySelector<HTMLButtonElement>('button[aria-label="GitHub text search issue state"]')!.click();
      await flushPromises();
      expect(
        Array.from(document.querySelectorAll(".custom-select__option")).map((item) => item.textContent?.trim()),
      ).toEqual(["All states", "Open", "Closed", "Status", "In review"]);
    });

    it("sends the Updated filter only when it is set and remembers it in the recent filters", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false });
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(searchGitHubIssues.mock.calls[0]![0]).not.toHaveProperty("updatedWithin");

      await pickSelectOption("GitHub issue last updated", "Last 7 days");
      refreshButton().click();
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenLastCalledWith(
        {
          connectionId: "gh-pane",
          pageSize: 50,
          forceRefresh: true,
          query: "",
          state: "open",
          updatedWithin: "week",
        },
        expect.any(AbortSignal),
      );
      expect(JSON.parse(window.localStorage.getItem("strideterm.github-issue-filters.default:gh-pane")!)).toMatchObject(
        {
          updatedWithin: "week",
        },
      );
      expect(document.body.textContent).toContain("Clear filters");

      await pickSelectOption("GitHub issue last updated", "Any time");
      refreshButton().click();
      await flushPromises();
      expect(searchGitHubIssues.mock.calls.at(-1)![0]).not.toHaveProperty("updatedWithin");
    });

    it("suggests labels, milestones and people in More filters and still takes free text", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({
        issues: [{ ...githubIssue(1), author: "carol", assignees: ["alice"] }],
        exact: false,
        partial: false,
      });
      const githubIssueFilterOptions = vi.fn().mockResolvedValue({
        labels: ["bug", "help wanted"],
        milestones: ["v2"],
        users: ["alice", "bob"],
      });
      mountPane(searchGitHubIssues, { githubIssueFilterOptions });
      await flushPromises();
      // Suggestions load when the fields are opened, not before.
      expect(githubIssueFilterOptions).not.toHaveBeenCalled();
      const more = document.querySelector<HTMLDetailsElement>(".jira-header-search__more-filters")!;
      more.open = true;
      more.dispatchEvent(new Event("toggle"));
      await flushPromises();
      expect(githubIssueFilterOptions).toHaveBeenCalledExactlyOnceWith({ connectionId: "gh-pane" });

      const fields = Array.from(more.querySelectorAll<HTMLInputElement>("input[role=combobox]"));
      const optionsOf = async (input: HTMLInputElement) => {
        input.dispatchEvent(new Event("focus"));
        await flushPromises();
        const labels = Array.from(document.querySelectorAll(".combobox__option")).map((item) =>
          item.textContent?.trim(),
        );
        return labels;
      };
      // Author, assignee and commenter merge the repository's users with the people seen in the results.
      expect(await optionsOf(fields[2]!)).toEqual(["alice", "bob", "carol"]);
      fields[2]!.dispatchEvent(new Event("blur"));
      await flushPromises();

      expect(await optionsOf(fields[0]!)).toEqual(["bug", "help wanted"]);
      document
        .querySelectorAll<HTMLElement>(".combobox__option")[1]!
        .dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      await flushPromises();
      expect(fields[0]!.value).toBe("help wanted");
      expect(more.querySelector("summary")?.textContent).toContain("(1 set)");

      fields[3]!.value = "someone-else";
      fields[3]!.dispatchEvent(new Event("input"));
      fields[3]!.dispatchEvent(new Event("blur"));
      await flushPromises();
      refreshButton().click();
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenLastCalledWith(
        {
          connectionId: "gh-pane",
          pageSize: 50,
          forceRefresh: true,
          query: "",
          state: "open",
          label: "help wanted",
          assignee: "someone-else",
        },
        expect.any(AbortSignal),
      );
    });

    it("leaves the More filters as free text when the suggestions cannot be loaded", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false });
      const githubIssueFilterOptions = vi.fn().mockRejectedValue(new Error("offline"));
      mountPane(searchGitHubIssues, { githubIssueFilterOptions });
      await flushPromises();
      const more = document.querySelector<HTMLDetailsElement>(".jira-header-search__more-filters")!;
      more.open = true;
      more.dispatchEvent(new Event("toggle"));
      await flushPromises();
      const label = more.querySelector<HTMLInputElement>("input[role=combobox]")!;
      label.dispatchEvent(new Event("focus"));
      await flushPromises();
      expect(document.querySelectorAll(".combobox__option")).toHaveLength(0);
      label.value = "my label";
      label.dispatchEvent(new Event("input"));
      label.dispatchEvent(new Event("blur"));
      await flushPromises();
      expect(more.querySelector("summary")?.textContent).toContain("(1 set)");
    });

    it("suggests the labels seen in the results when no repository list could be read", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({
        issues: [
          { ...githubIssue(1), labels: ["Bug", "ui"] },
          { ...githubIssue(2), labels: ["bug", "area: core", 'has "quote"'] },
        ],
        exact: false,
        partial: false,
      });
      const githubIssueFilterOptions = vi.fn().mockResolvedValue({ labels: [], milestones: [], users: [] });
      mountPane(searchGitHubIssues, { githubIssueFilterOptions });
      await flushPromises();
      const more = document.querySelector<HTMLDetailsElement>(".jira-header-search__more-filters")!;
      more.open = true;
      more.dispatchEvent(new Event("toggle"));
      await flushPromises();
      const label = more.querySelector<HTMLInputElement>("input[role=combobox]")!;
      label.dispatchEvent(new Event("focus"));
      await flushPromises();
      expect(
        Array.from(document.querySelectorAll(".combobox__option")).map((item) => item.textContent?.trim()),
      ).toEqual(["area: core", "Bug", "ui"]);
    });

    it("does not reset or search again when a state update briefly carries no GitHub connections", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [githubIssue(1)], exact: false, partial: false });
      mountPane(searchGitHubIssues);
      await flushPromises();
      const store = useAppStore();
      const full = store.payload;
      store.payload = { ...full, github: undefined } as AnyApi;
      await flushPromises();
      store.payload = full;
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).toContain("Issue 1");
    });

    const stored = (issue: unknown, ageMs: number, stale: boolean) => ({
      issues: [issue],
      exact: false,
      partial: false,
      cache: { source: "cache", fetchedAt: Date.now() - ageMs, stale },
    });

    it("shows the host's stored result at once, then replaces it in place when it was stale", async () => {
      let finish!: (value: unknown) => void;
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce(stored(githubIssue(1), 5 * 60_000, true))
        .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(searchGitHubIssues.mock.calls[0]![0]).toMatchObject({ cacheOnly: true });
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
      // The refresh is a plain read: the host answers from its cache only while the result is fresh.
      expect(searchGitHubIssues.mock.calls[1]![0]).not.toHaveProperty("cacheOnly");
      expect(searchGitHubIssues.mock.calls[1]![0]).not.toHaveProperty("forceRefresh");
      expect(document.body.textContent).toContain("Issue 1");
      expect(document.body.textContent).toContain("Updated 5m ago");
      expect(refreshButton().disabled).toBe(true);

      finish({
        issues: [githubIssue(2)],
        exact: false,
        partial: false,
        cache: { source: "network", fetchedAt: Date.now(), stale: false },
      });
      await flushPromises();
      expect(document.body.textContent).toContain("Issue 2");
      expect(document.body.textContent).not.toContain("Issue 1");
      expect(document.body.textContent).toContain("Updated just now");
      expect(refreshButton().disabled).toBe(false);
    });

    it("does not search again when the stored result is fresh, and keeps its age", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue(stored(githubIssue(1), 90_000, false));
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).toContain("Issue 1");
      expect(document.body.textContent).toContain("Updated 1m ago");
    });

    it("reads normally when the host has nothing stored", async () => {
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce({ issues: [], exact: false, partial: false, cacheMiss: true })
        .mockResolvedValueOnce({
          issues: [githubIssue(1)],
          exact: false,
          partial: false,
          cache: { source: "network", fetchedAt: Date.now(), stale: false },
        });
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
      expect(searchGitHubIssues.mock.calls[1]![0]).not.toHaveProperty("cacheOnly");
      expect(document.body.textContent).toContain("Issue 1");
      expect(document.body.textContent).not.toContain("No issues");
    });

    it("keeps the stored list on screen and says why when its refresh fails", async () => {
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce(stored(githubIssue(1), 5 * 60_000, true))
        .mockRejectedValueOnce(new Error("GitHub did not answer"));
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(document.body.textContent).toContain("Issue 1");
      const toast = useNotificationStore().persistentToasts.find((entry) => entry.title === "GitHub search failed");
      expect(toast?.body).toBe("GitHub did not answer");
    });

    it("does not offer the stored result's next page when its refresh failed", async () => {
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce({ ...stored(githubIssue(1), 5 * 60_000, true), nextPage: 2 })
        .mockRejectedValueOnce(new Error("GitHub did not answer"));
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(document.body.textContent).toContain("Issue 1");
      expect(document.body.textContent).not.toContain("Retry loading issues");
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
    });

    it("a row's Start development leaves the running refresh alone", async () => {
      let finish!: (value: unknown) => void;
      let signal: AbortSignal | undefined;
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce(stored(githubIssue(1), 5 * 60_000, true))
        .mockImplementationOnce((_request: unknown, abort?: AbortSignal) => {
          signal = abort;
          return new Promise((resolve) => (finish = resolve));
        });
      mountPane(searchGitHubIssues, { githubQuickFixCreate: vi.fn() });
      await flushPromises();
      const open = vi.spyOn(useAppStore(), "openGitHubIssueDevelopment").mockImplementation(() => {});
      Array.from(document.querySelectorAll<HTMLButtonElement>(".jira-issue-row button"))
        .find((button) => button.textContent?.trim() === "Start development")!
        .click();
      await flushPromises();
      expect(open).toHaveBeenCalledOnce();
      expect(signal?.aborted).toBe(false);
      finish({
        issues: [githubIssue(2)],
        exact: false,
        partial: false,
        cache: { source: "network", fetchedAt: Date.now(), stale: false },
      });
      await flushPromises();
      expect(document.body.textContent).toContain("Issue 2");
    });

    it("Refresh asks the host to skip its stored result, and a host without the cache still works", async () => {
      // Answers carry no `cache` field, as an older host sends them.
      const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [githubIssue(1)], exact: false, partial: false });
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(document.body.textContent).toContain("Issue 1");
      expect(document.body.textContent).toContain("Updated just now");
      refreshButton().click();
      await flushPromises();
      expect(searchGitHubIssues.mock.lastCall![0]).toMatchObject({ forceRefresh: true });
    });

    it("refreshes with the Refresh button and disables it while loading", async () => {
      let finish!: (value: unknown) => void;
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce({ issues: [githubIssue(1)], exact: false, partial: false })
        .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(refreshButton().disabled).toBe(false);

      refreshButton().click();
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
      expect(searchGitHubIssues).toHaveBeenLastCalledWith(
        { connectionId: "gh-pane", pageSize: 50, forceRefresh: true, query: "", state: "open" },
        expect.any(AbortSignal),
      );
      expect(refreshButton().disabled).toBe(true);
      expect(document.body.textContent).toContain("Searching GitHub");

      finish({ issues: [githubIssue(3)], exact: false, partial: false });
      await flushPromises();
      expect(refreshButton().disabled).toBe(false);
      expect(document.body.textContent).toContain("Issue 3");
      expect(document.body.textContent).not.toContain("Issue 1");
    });

    it("exposes refresh for the inbox Refresh button", async () => {
      const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false });
      const wrapper = mountPane(searchGitHubIssues);
      await flushPromises();
      await (wrapper.vm as unknown as { refresh: () => Promise<void> }).refresh();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
    });

    it("says so when nothing matches", async () => {
      mountPane(vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false }));
      await flushPromises();
      expect(document.body.textContent).toContain("No issues match these filters");
    });

    it("shows a toast, keeps the error on the page and allows another try when a refresh fails", async () => {
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce({ issues: [githubIssue(1)], exact: false, partial: false })
        .mockRejectedValueOnce(new Error("GitHub did not answer"))
        .mockResolvedValueOnce({ issues: [githubIssue(2)], exact: false, partial: false });
      mountPane(searchGitHubIssues);
      await flushPromises();

      refreshButton().click();
      await flushPromises();
      const toast = useNotificationStore().persistentToasts.find((entry) => entry.title === "GitHub search failed");
      expect(toast?.body).toBe("GitHub did not answer");
      expect(document.querySelector('[role="alert"]')?.textContent).toContain("GitHub did not answer");
      expect(document.body.textContent).not.toContain("Updated");
      expect(refreshButton().disabled).toBe(false);

      refreshButton().click();
      await flushPromises();
      expect(document.body.textContent).toContain("Issue 2");
    });

    it("shows no refresh button and the connection hint before a connection exists", async () => {
      const store = useAppStore();
      store.payload = {
        appState: {
          workspaces: [],
          activeWorkspaceId: "",
          activeProfileId: "default",
          profiles: [{ id: "default", name: "Default" }],
          windowSlots: [{ id: "win-test", profileId: "default", activeWorkspaceId: "" }],
        },
      } as AnyApi;
      const searchGitHubIssues = vi.fn();
      vi.spyOn(store, "getApi").mockReturnValue({ searchGitHubIssues } as AnyApi);
      const wrapper = mount(JiraHeaderSearch, { props: { githubPane: true }, attachTo: document.body });
      mountedWrappers.push(wrapper);
      await flushPromises();
      expect(document.body.textContent).toContain("Enable a GitHub connection to search issues.");
      expect(refreshButton()).toBeNull();
      expect(searchGitHubIssues).not.toHaveBeenCalled();
    });

    // Last on purpose: a host that rejects the cache controls is remembered for the rest of the session.
    it("retries without the cache controls on a host whose strict schema rejects them", async () => {
      const searchGitHubIssues = vi
        .fn()
        .mockRejectedValueOnce(new Error('Unrecognized key: "cacheOnly"'))
        .mockResolvedValue({ issues: [githubIssue(1)], exact: false, partial: false });
      mountPane(searchGitHubIssues);
      await flushPromises();
      expect(searchGitHubIssues.mock.calls[0]![0]).toMatchObject({ cacheOnly: true });
      expect(searchGitHubIssues.mock.calls[1]![0]).not.toHaveProperty("cacheOnly");
      expect(document.body.textContent).toContain("Issue 1");
      expect(useNotificationStore().persistentToasts).toHaveLength(0);

      refreshButton().click();
      await flushPromises();
      expect(searchGitHubIssues.mock.lastCall![0]).not.toHaveProperty("forceRefresh");
    });
  });
});
