import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import JiraHeaderSearch from "./JiraHeaderSearch.vue";
import { formatExactTime } from "../../app/relative-age.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { isMobileViewport } from "../../composables/useIsNarrow.js";
import {
  registerJiraHeaderSearchSuiteHooks,
  setup,
  jiraInbox,
  type AnyApi,
  type,
  connection,
} from "../../../test/helpers/JiraHeaderSearch-harness.js";

const issue = (connectionId: string, issueId: string, issueKey: string, summary: string, updated: string) => ({
  ref: { provider: "jira", connectionId, issueId, issueKey },
  summary,
  status: "In Progress",
  statusCategory: "indeterminate",
  updated,
});

describe("JiraHeaderSearch", () => {
  registerJiraHeaderSearchSuiteHooks();

  describe("infinite scrolling of GitHub issues", () => {
    const observers: Array<{
      callback: IntersectionObserverCallback;
      options?: IntersectionObserverInit;
      target?: Element;
      observe: ReturnType<typeof vi.fn>;
      unobserve: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    }> = [];
    beforeEach(() => {
      observers.length = 0;
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          observe = vi.fn((target: Element) => {
            this.entry.target = target;
          });
          unobserve = vi.fn();
          disconnect = vi.fn();
          entry: (typeof observers)[number];
          constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
            this.entry = {
              callback,
              options,
              observe: this.observe,
              unobserve: this.unobserve,
              disconnect: this.disconnect,
            };
            observers.push(this.entry);
          }
        },
      );
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const issueRow = (number: number) => ({
      provider: "github",
      connectionId: "gh-scroll",
      repository: "acme/widgets",
      id: String(1000 + number),
      number,
      title: `Issue ${number}`,
      state: "open",
      url: `https://github.com/acme/widgets/issues/${number}`,
    });
    const live = () => observers.filter((entry) => entry.disconnect.mock.calls.length === 0).at(-1)!;
    const intersect = (entry: (typeof observers)[number]) =>
      entry.callback([{ isIntersecting: true, target: entry.target } as IntersectionObserverEntry], {} as never);
    const rowTitles = () =>
      Array.from(document.querySelectorAll(".jira-header-search__result, .jira-issue-row__main")).map((row) =>
        row.getAttribute("title"),
      );
    const buttonText = (text: string) =>
      Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.trim() === text);

    async function openList(pane: boolean, searchGitHubIssues: ReturnType<typeof vi.fn>) {
      const { store, wrapper } = setup(
        { listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues },
        [jiraInbox],
        pane ? { githubPane: true } : {},
      );
      store.payload = {
        ...store.payload,
        github: { connections: [{ id: "gh-scroll", enabled: true, profileId: "default" }] },
      } as AnyApi;
      await flushPromises();
      if (!pane) await type(wrapper, "login");
      return wrapper;
    }

    it.each([
      ["Issues tab", true],
      ["quick-search popover", false],
    ])("loads the next page once when the end of the list scrolls into view (%s)", async (_name, pane) => {
      let finishSecond: (value: unknown) => void = () => {};
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce({ issues: [issueRow(1)], exact: false, partial: true, nextPage: 2, totalCount: 3 })
        .mockImplementationOnce(() => new Promise((resolve) => (finishSecond = resolve)))
        .mockResolvedValueOnce({ issues: [issueRow(3)], exact: false, partial: false, totalCount: 3 });
      await openList(pane, searchGitHubIssues);
      expect(buttonText("Load more issues")).toBeUndefined();
      const sentinel = document.querySelector(".jira-header-search__sentinel");
      expect(sentinel).not.toBeNull();
      const observer = live();
      expect(observer.target).toBe(sentinel);
      expect(observer.options?.root).toBe(document.querySelector(".jira-header-search__results"));
      const calls = searchGitHubIssues.mock.calls.length;

      intersect(observer);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(calls + 1);
      expect(searchGitHubIssues.mock.lastCall![0]).toMatchObject({ page: 2, pageSize: 50 });
      expect(document.body.textContent).toContain("Loading more issues…");
      // Not again while that page is loading.
      intersect(observer);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(calls + 1);

      finishSecond({ issues: [issueRow(1), issueRow(2)], exact: false, partial: true, nextPage: 3, totalCount: 3 });
      await flushPromises();
      expect(rowTitles()).toEqual(["Issue 1", "Issue 2"]);
      expect(document.body.textContent).not.toContain("Loading more issues…");
      // The sentinel is observed again, so a list that is still short goes on loading.
      expect(observer.unobserve).toHaveBeenCalled();
      intersect(observer);
      await flushPromises();
      expect(searchGitHubIssues.mock.lastCall![0]).toMatchObject({ page: 3 });
      expect(rowTitles()).toEqual(["Issue 1", "Issue 2", "Issue 3"]);
      // No next page, no sentinel and no request.
      expect(document.querySelector(".jira-header-search__sentinel")).toBeNull();
      const done = searchGitHubIssues.mock.calls.length;
      intersect(observer);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(done);
    });

    it("stops after a failed page and offers Retry instead of loading again", async () => {
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce({ issues: [issueRow(1)], exact: false, partial: true, nextPage: 2, totalCount: 2 })
        .mockRejectedValueOnce(new Error("Page temporarily unavailable"))
        .mockResolvedValueOnce({ issues: [issueRow(2)], exact: false, partial: false, totalCount: 2 });
      await openList(true, searchGitHubIssues);
      const observer = live();
      intersect(observer);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
      expect(document.body.textContent).toContain("Page temporarily unavailable");
      expect(document.querySelector(".jira-header-search__sentinel")).toBeNull();
      expect(rowTitles()).toEqual(["Issue 1"]);
      // A late event of the old observer does nothing while the error stands.
      intersect(observer);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
      buttonText("Retry loading issues")!.click();
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(3);
      expect(searchGitHubIssues.mock.lastCall![0]).toMatchObject({ page: 2 });
      expect(rowTitles()).toEqual(["Issue 1", "Issue 2"]);
      expect(buttonText("Retry loading issues")).toBeUndefined();
    });

    it("disconnects the observer when the list goes away", async () => {
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValue({ issues: [issueRow(1)], exact: false, partial: true, nextPage: 2, totalCount: 2 });
      const wrapper = await openList(true, searchGitHubIssues);
      const observer = live();
      wrapper.unmount();
      expect(observer.disconnect).toHaveBeenCalled();
    });
  });

  describe("Issues tab list", () => {
    const row = (number: number, repository: string, updatedAt: string, extra: AnyApi = {}) => ({
      provider: "github",
      connectionId: "gh-cols",
      repository,
      id: String(700 + number),
      number,
      title: `Issue ${number}`,
      state: "open",
      url: `https://github.com/${repository}/issues/${number}`,
      updatedAt,
      ...extra,
    });
    async function mountPane(issues: AnyApi[], extraApi: AnyApi = {}, pages: AnyApi[][] = []) {
      const searchGitHubIssues = vi.fn().mockResolvedValueOnce({
        issues,
        exact: false,
        partial: false,
        ...(pages.length && { nextPage: 2 }),
      });
      pages.forEach((page, at) =>
        searchGitHubIssues.mockResolvedValueOnce({
          issues: page,
          exact: false,
          partial: false,
          ...(at < pages.length - 1 && { nextPage: at + 3 }),
        }),
      );
      const { store, wrapper } = setup(
        { listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues, ...extraApi },
        [jiraInbox],
        { githubPane: true },
      );
      store.payload = {
        ...store.payload,
        github: { connections: [{ id: "gh-cols", enabled: true, profileId: "default", currentUserLogin: "me" }] },
      } as AnyApi;
      await flushPromises();
      return { store, wrapper, searchGitHubIssues };
    }
    const headings = () =>
      Array.from(document.querySelectorAll(".azure-repo-group__header")).map(
        (el) =>
          `${el.querySelector(".azure-repo-group__title")?.textContent?.replace(/\s+/g, " ").trim()} ${
            el.querySelector(".azure-repo-group__count")?.textContent
          }`,
      );
    const rowsOf = (group: number) =>
      Array.from(document.querySelectorAll(".azure-repo-group")[group]!.querySelectorAll(".jira-issue-row__main")).map(
        (el) => el.getAttribute("title"),
      );

    it("lays out a row like a pull request row: number, title with labels, status, author, age, actions", async () => {
      await mountPane([
        row(7, "acme/widgets", "2026-05-01T10:00:00Z", {
          title: "Columns issue",
          author: "octocat",
          labels: ["bug", "ui", "a", "b", "c", "d"],
          status: { name: "In progress", category: "started" },
        }),
      ]);
      const el = document.querySelector<HTMLElement>(".jira-issue-row")!;
      const text = (selector: string) => el.querySelector<HTMLElement>(selector)?.textContent?.trim();
      expect(text(".azure-pr-row__id")).toBe("#7");
      expect(text(".azure-pr-row__name")).toBe("Columns issue");
      expect(
        Array.from(el.querySelectorAll(".jira-header-search__label")).map((label) => label.textContent?.trim()),
      ).toEqual(["bug", "ui", "a", "b", "c", "+1"]);
      expect(text(".jira-header-search__state")).toBe("In progress");
      expect(text(".azure-pr-row__author")).toBe("octocat");
      expect(el.querySelector(".azure-pr-row__age")?.getAttribute("title")).toBe(
        `Updated ${formatExactTime("2026-05-01T10:00:00Z")}`,
      );
      // The repository is the group's, not a column.
      expect(el.textContent).not.toContain("widgets");
      expect(headings()).toEqual(["acme /widgets 1"]);
      // Nothing is nested in the button that opens the issue.
      expect(el.querySelector(".jira-issue-row__main button, .jira-issue-row__main a")).toBeNull();
    });

    it("shows the user's own issues as You", async () => {
      await mountPane([row(1, "acme/widgets", "2026-05-01T10:00:00Z", { author: "Me" })]);
      expect(document.querySelector(".azure-pr-row__author")?.textContent).toBe("You");
    });

    it("groups by repository, the most recently updated first, and keeps the server order inside a group", async () => {
      await mountPane([
        row(1, "acme/old", "2026-05-01T00:00:00Z"),
        row(2, "acme/new", "2026-05-03T00:00:00Z"),
        row(3, "acme/old", "2026-05-02T00:00:00Z"),
        row(4, "acme/new", "2026-05-01T00:00:00Z"),
      ]);
      expect(headings()).toEqual(["acme /new 2", "acme /old 2"]);
      expect(rowsOf(0)).toEqual(["Issue 2", "Issue 4"]);
      expect(rowsOf(1)).toEqual(["Issue 1", "Issue 3"]);
    });

    it("appends the next page to its repository group, or opens a new group", async () => {
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          constructor(public callback: IntersectionObserverCallback) {
            observed.push(this);
          }
          observe = vi.fn();
          unobserve = vi.fn();
          disconnect = vi.fn();
        },
      );
      const observed: Array<{ callback: IntersectionObserverCallback }> = [];
      const { searchGitHubIssues } = await mountPane(
        [row(1, "acme/a", "2026-05-03T00:00:00Z"), row(2, "acme/b", "2026-05-02T00:00:00Z")],
        {},
        [[row(3, "acme/b", "2026-05-01T00:00:00Z"), row(4, "acme/c", "2026-04-01T00:00:00Z")]],
      );
      observed.at(-1)!.callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as never);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(2);
      expect(headings()).toEqual(["acme /a 1", "acme /b 2", "acme /c 1"]);
      expect(rowsOf(1)).toEqual(["Issue 2", "Issue 3"]);
      vi.unstubAllGlobals();
    });

    it("collapses and expands a group, and arrow keys skip the rows of a collapsed one", async () => {
      const { wrapper } = await mountPane([
        row(1, "acme/a", "2026-05-03T00:00:00Z"),
        row(2, "acme/b", "2026-05-02T00:00:00Z"),
      ]);
      const header = (at: number) => document.querySelectorAll<HTMLButtonElement>(".azure-repo-group__header")[at]!;
      header(0).click();
      await flushPromises();
      expect(header(0).getAttribute("aria-expanded")).toBe("false");
      expect(rowsOf(0)).toEqual([]);
      expect(headings()[0]).toContain("1");
      await wrapper.find("input").trigger("keydown", { key: "ArrowDown" });
      expect(document.querySelectorAll(".jira-issue-row--active")).toHaveLength(1);
      expect(document.querySelector(".jira-issue-row--active")?.textContent).toContain("Issue 2");
      header(0).click();
      await flushPromises();
      expect(rowsOf(0)).toEqual(["Issue 1"]);
    });

    it("opens the issue from the row", async () => {
      const { wrapper, searchGitHubIssues } = await mountPane([row(1, "acme/a", "2026-05-03T00:00:00Z")]);
      searchGitHubIssues.mockResolvedValue({ issues: [row(1, "acme/a", "2026-05-03T00:00:00Z")], exact: true });
      document.querySelector<HTMLButtonElement>(".jira-issue-row__main")!.click();
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: "acme/a#1", includeBody: true }),
        expect.anything(),
      );
      expect(wrapper.text()).toContain("Back to results");
    });

    it("Start development calls the store without opening the detail", async () => {
      const issue = row(1, "acme/a", "2026-05-03T00:00:00Z");
      const { store, searchGitHubIssues } = await mountPane([issue], { githubQuickFixCreate: vi.fn() });
      const open = vi.spyOn(store, "openGitHubIssueDevelopment").mockImplementation(() => {});
      Array.from(document.querySelectorAll<HTMLButtonElement>(".jira-issue-row button"))
        .find((button) => button.textContent?.trim() === "Start development")!
        .click();
      await flushPromises();
      expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ number: 1, repository: "acme/a" }));
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).not.toContain("Back to results");
    });

    it("has no Start development on a remote client", async () => {
      await mountPane([row(1, "acme/a", "2026-05-03T00:00:00Z")], { githubQuickFixCreate: vi.fn(), isRemote: true });
      expect(document.querySelector(".jira-issue-row")).not.toBeNull();
      expect(document.querySelector(".jira-issue-row")!.textContent).not.toContain("Start development");
    });

    it("links the browser button to the issue without opening the detail", async () => {
      const { searchGitHubIssues } = await mountPane([row(5, "acme/a", "2026-05-03T00:00:00Z")]);
      const link = document.querySelector<HTMLAnchorElement>(".jira-issue-row a")!;
      expect(link.getAttribute("href")).toBe("https://github.com/acme/a/issues/5");
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toContain("noopener");
      link.addEventListener("click", (event) => event.preventDefault());
      link.click();
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
    });

    it("has a Refresh button but no Search button, which only the quick search keeps", async () => {
      await mountPane([row(1, "acme/a", "2026-05-03T00:00:00Z")]);
      const labels = () => Array.from(document.querySelectorAll("button")).map((button) => button.textContent?.trim());
      expect(document.querySelector('button[aria-label="Refresh issues"]')).not.toBeNull();
      expect(labels()).not.toContain("Search");
      expect(labels().filter((label) => /^Search/.test(label ?? ""))).toEqual([]);
    });

    it("searches at once on Enter, without waiting for the debounce", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const { wrapper, searchGitHubIssues } = await mountPane([row(1, "acme/a", "2026-05-03T00:00:00Z")]);
      searchGitHubIssues.mockClear();
      await wrapper.find("input").setValue("crash");
      expect(searchGitHubIssues).not.toHaveBeenCalled();
      await wrapper.find("input").trigger("keydown", { key: "Enter" });
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
      expect(searchGitHubIssues.mock.calls[0]![0]).toMatchObject({ query: "crash" });
      // The pending debounce was cancelled, not run a second time.
      vi.advanceTimersByTime(2000);
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });
  });

  it.each([{ id: "101" }, { url: "https://github.example/acme/widgets/issues/42" }])(
    "keeps the selected GitHub issue summary if the detail response refers to a different issue (%o)",
    async (change) => {
      const row = {
        provider: "github",
        connectionId: "gh",
        repository: "acme/widgets",
        id: "100",
        number: 42,
        title: "Selected issue",
        state: "open",
        url: "https://github.com/acme/widgets/issues/42",
      };
      const searchGitHubIssues = vi
        .fn()
        .mockResolvedValueOnce({ issues: [row], exact: true, partial: false })
        .mockResolvedValueOnce({
          issues: [{ ...row, ...change, body: "Wrong issue body" }],
          exact: true,
          partial: false,
        })
        .mockResolvedValueOnce({ issues: [{ ...row, body: "Verified issue body" }], exact: true, partial: false });
      const { store, wrapper } = setup({ listJiraConnections: vi.fn().mockResolvedValue([]), searchGitHubIssues });
      store.payload = {
        ...store.payload,
        github: { connections: [{ id: "gh", enabled: true, profileId: "default" }] },
      } as AnyApi;
      await flushPromises();

      await type(wrapper, "acme/widgets#42");
      expect(document.querySelector(".jira-header-search__github-issue h3")?.textContent).toBe("Selected issue");
      expect(document.querySelector('[role="alert"]')?.textContent).toContain("different issue");
      expect(document.body.textContent).not.toContain("Wrong issue body");
      const retry = Array.from(document.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Retry issue details",
      );
      expect(retry).toBeDefined();
      retry?.click();
      await flushPromises();
      expect(searchGitHubIssues).toHaveBeenLastCalledWith(
        {
          connectionId: "gh",
          query: "acme/widgets#42",
          expectedIssueId: row.id,
          includeBody: true,
        },
        expect.any(AbortSignal),
      );
      expect(document.body.textContent).toContain("Verified issue body");
      expect(document.body.textContent).not.toContain("Retry issue details");
    },
  );

  it("stays hidden without an enabled Jira connection in the profile", async () => {
    const { wrapper } = setup({
      listJiraConnections: vi.fn().mockResolvedValue([{ ...connection("c1", "Jira"), enabled: false }]),
    });
    await flushPromises();
    expect(wrapper.find("input").exists()).toBe(false);
  });

  it("focusing the field or coming back to the window asks the runtime to check alert queries, at most every 2 minutes", async () => {
    const nudgeJiraPolling = vi.fn().mockResolvedValue({ nudged: 1 });
    const { wrapper } = setup({
      listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
      nudgeJiraPolling,
    });
    await flushPromises();
    await wrapper.find("input").trigger("focus");
    window.dispatchEvent(new Event("focus"));
    expect(nudgeJiraPolling).toHaveBeenCalledTimes(1);

    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 2 * 60_000);
    window.dispatchEvent(new Event("focus"));
    expect(nudgeJiraPolling).toHaveBeenCalledTimes(2);
    clock.mockRestore();
  });

  it("opens a typed issue key straight in the Jira inbox, asking only the connection that owns the prefix", async () => {
    const getJiraIssue = vi.fn(async ({ connectionId }: { connectionId: string }) =>
      issue(connectionId, "4211", "MSP-4211", "Login timeout", "2026-11-01T00:00:00Z"),
    );
    const { store, wrapper, activateWorkspace } = setup({
      listJiraConnections: vi
        .fn()
        .mockResolvedValue([connection("c1", "Work", ["MSP"]), connection("c2", "Other", ["OPS"])]),
      getJiraIssue,
    });
    await flushPromises();

    await type(wrapper, "msp-4211");

    expect(getJiraIssue).toHaveBeenCalledTimes(1);
    expect(getJiraIssue).toHaveBeenCalledWith({ connectionId: "c1", issueId: "MSP-4211" });
    expect(store.jiraIssueOpenRequest).toMatchObject({
      workspaceId: "jira-inbox",
      ref: { connectionId: "c1", issueId: "4211", issueKey: "MSP-4211" },
    });
    expect(activateWorkspace).toHaveBeenCalledWith("jira-inbox");
  });

  it("searches text across every connection, newest first, and hands the full search to the inbox", async () => {
    const searchJiraIssues = vi.fn(async ({ connectionId, jql }: { connectionId: string; jql: string }) => {
      expect(jql).toBe('text ~ "login" AND text ~ "timeout" ORDER BY updated DESC');
      return connectionId === "c1"
        ? { issues: [issue("c1", "1", "MSP-1", "Older", "2026-10-01T00:00:00Z")], hasMore: true }
        : { issues: [issue("c2", "2", "OPS-2", "Newer", "2026-11-01T00:00:00Z")] };
    });
    const { store, wrapper, activateWorkspace, activateView } = setup({
      listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work"), connection("c2", "Other")]),
      searchJiraIssues,
    });
    await flushPromises();

    await type(wrapper, "login timeout");

    const rows = document.body.querySelectorAll(".jira-header-search__result");
    expect([...rows].map((row) => row.querySelector(".jira-header-search__key")?.textContent)).toEqual([
      "OPS-2",
      "MSP-1",
    ]);
    expect(document.body.querySelector(".jira-header-search__more")?.textContent).toContain("more than 2");

    (document.body.querySelector(".jira-header-search__all") as HTMLButtonElement).click();
    await flushPromises();

    expect(store.jiraSearchRequest).toMatchObject({ workspaceId: "jira-inbox", text: "login timeout" });
    expect(activateWorkspace).toHaveBeenCalledWith("jira-inbox");
    expect(activateView).toHaveBeenCalledWith("jira:jira-inbox");
  });

  it("searches a key-like word that names no issue as text", async () => {
    const searchJiraIssues = vi.fn().mockResolvedValue({ issues: [] });
    const { wrapper } = setup({
      listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
      getJiraIssue: vi.fn().mockRejectedValue(new Error("Issue does not exist")),
      searchJiraIssues,
    });
    await flushPromises();

    await type(wrapper, "UTF-8");

    expect(searchJiraIssues).toHaveBeenCalledWith(
      expect.objectContaining({ jql: 'text ~ "UTF" AND text ~ "8" ORDER BY updated DESC' }),
    );
    expect(document.body.querySelector(".jira-header-search__status")?.textContent).toContain("No issues found");
  });

  it("shows a failed search in the panel and as an error toast", async () => {
    const { wrapper } = setup({
      listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
      searchJiraIssues: vi.fn().mockRejectedValue(new Error("Jira sign-in expired")),
    });
    const showError = vi.spyOn(useNotificationStore(), "showError");
    await flushPromises();

    await type(wrapper, "deploy");

    expect(document.body.querySelector(".jira-header-search__status--error")?.textContent).toContain(
      "Jira sign-in expired",
    );
    expect(showError).toHaveBeenCalledWith("Jira search failed", expect.stringContaining("Jira sign-in expired"));
  });

  it.each([false, true])(
    "opens a phone's Jira issue in its inbox when the host supports creation (%s)",
    async (supported) => {
      const openExternal = vi.fn().mockResolvedValue(undefined);
      const ensureJiraWorkspace = vi.fn().mockResolvedValue({ workspaceId: "new-jira-inbox" });
      const { store, wrapper, activateWorkspace } = setup(
        {
          listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work", ["MSP"])]),
          getJiraIssue: vi.fn().mockResolvedValue(issue("c1", "7", "MSP-7", "Fix", "2026-11-01T00:00:00Z")),
          openExternal,
          ensureJiraWorkspace,
        },
        [],
      );
      vi.spyOn(store, "isMobileSession").mockReturnValue(true);
      if (supported) {
        store.payload = {
          ...store.payload,
          meta: { capabilities: { mobileJiraInboxCreation: true } },
        } as AnyApi;
      }
      await flushPromises();

      await type(wrapper, "MSP-7");

      if (supported) {
        expect(ensureJiraWorkspace).toHaveBeenCalledExactlyOnceWith();
        expect(activateWorkspace).toHaveBeenCalledExactlyOnceWith("new-jira-inbox");
        expect(store.jiraIssueOpenRequest).toMatchObject({ workspaceId: "new-jira-inbox" });
        expect(openExternal).not.toHaveBeenCalled();
      } else {
        expect(ensureJiraWorkspace).not.toHaveBeenCalled();
        expect(openExternal).toHaveBeenCalledWith("https://c1.example/browse/MSP-7");
        expect(store.jiraIssueOpenRequest).toBeNull();
      }
    },
  );

  describe("my issues badges", () => {
    const mine = (issueId: string, key: string, category: string, updated: string) => ({
      ...issue("c1", issueId, key, `Summary ${key}`, updated),
      status: category === "new" ? "To Do" : "In Progress",
      statusCategory: category,
    });
    const answer = (issues: unknown[], extra: Record<string, unknown> = {}) => ({
      connections: [
        {
          connectionId: "c1",
          label: "Work",
          issues,
          hasMore: false,
          cache: { source: "cache", fetchedAt: Date.now() - 60_000, stale: false },
          ...extra,
        },
      ],
    });
    const cached = answer([
      mine("1", "MSP-1", "new", "2026-11-01T00:00:00Z"),
      mine("2", "MSP-2", "new", "2026-11-03T00:00:00Z"),
      mine("3", "MSP-3", "indeterminate", "2026-11-02T00:00:00Z"),
    ]);

    it("paint from the cache without asking Jira, one request for two mounted headers", async () => {
      const getJiraMyIssues = vi.fn().mockResolvedValue(cached);
      const api = { listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]), getJiraMyIssues };
      const { wrapper } = setup(api);
      const second = mount(JiraHeaderSearch, { attachTo: document.body });
      await flushPromises();

      expect(getJiraMyIssues).toHaveBeenCalledTimes(1);
      expect(getJiraMyIssues).toHaveBeenCalledWith({ refresh: "cache-only" });
      const badges = wrapper.findAll(".jira-header-search__badge");
      expect(badges.map((badge) => [badge.attributes("data-category"), badge.text()])).toEqual([
        ["new", "2"],
        ["indeterminate", "1"],
      ]);
      expect(badges[0].attributes("title")).toContain("synced 1m ago");
      expect(second.findAll(".jira-header-search__badge")).toHaveLength(2);
      second.unmount();
    });

    it("asks Jira once when nothing is cached yet, shows 50+ when there are more, and hides an empty category", async () => {
      const getJiraMyIssues = vi
        .fn()
        .mockResolvedValueOnce(answer([], { cache: null }))
        .mockResolvedValueOnce(
          answer([mine("3", "MSP-3", "indeterminate", "2026-11-02T00:00:00Z")], { hasMore: true }),
        );
      const { wrapper } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
        getJiraMyIssues,
      });
      await flushPromises();

      expect(getJiraMyIssues.mock.calls.map((call) => call[0])).toEqual([
        { refresh: "cache-only" },
        { refresh: "if-stale" },
      ]);
      const badges = wrapper.findAll(".jira-header-search__badge");
      expect(badges.map((badge) => badge.text())).toEqual(["1+"]);
      expect(badges[0].attributes("data-category")).toBe("indeterminate");
    });

    it("shows how long ago the issues were synced inside an empty input, and hides it once typing starts", async () => {
      const getJiraMyIssues = vi.fn().mockResolvedValue(cached);
      const { wrapper } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
        getJiraMyIssues,
      });
      await flushPromises();

      expect(wrapper.find(".jira-header-search__synced").text()).toBe("synced 1m ago");
      await wrapper.find("input").setValue("lo");
      expect(wrapper.find(".jira-header-search__synced").exists()).toBe(false);
    });

    it("focusing the field refreshes my issues only when they are older than 5 minutes", async () => {
      const getJiraMyIssues = vi.fn().mockResolvedValue(cached);
      const { wrapper } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
        getJiraMyIssues,
      });
      await flushPromises();
      getJiraMyIssues.mockClear();

      await wrapper.find("input").trigger("focus");
      await flushPromises();
      expect(getJiraMyIssues).not.toHaveBeenCalled();
    });

    it("a badge lists that category newest first without waiting, and opens an issue from it", async () => {
      const getJiraMyIssues = vi.fn().mockResolvedValue(cached);
      const { wrapper, store } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
        getJiraMyIssues,
      });
      await flushPromises();

      await wrapper.findAll(".jira-header-search__badge")[0].trigger("click");
      const panel = document.querySelector(".jira-header-search__panel")!;
      expect(panel.querySelector(".jira-header-search__mine-title")?.textContent).toBe("My To Do");
      expect([...panel.querySelectorAll(".jira-header-search__key")].map((node) => node.textContent)).toEqual([
        "MSP-2",
        "MSP-1",
      ]);
      expect(getJiraMyIssues).toHaveBeenLastCalledWith({ refresh: "if-stale" });

      (panel.querySelectorAll(".jira-header-search__result")[0] as HTMLButtonElement).click();
      await flushPromises();
      expect(store.jiraIssueOpenRequest).toMatchObject({ ref: { issueKey: "MSP-2" } });
    });

    describe("panel placement", () => {
      const originalWidth = window.innerWidth;
      afterEach(() => {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
        vi.restoreAllMocks();
      });

      async function openBadgePanel(viewport: number, inputRect: { left: number; width: number }) {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: viewport });
        const getJiraMyIssues = vi.fn().mockResolvedValue(cached);
        const { wrapper } = setup({
          listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
          getJiraMyIssues,
        });
        await flushPromises();
        vi.spyOn(wrapper.find("input").element, "getBoundingClientRect").mockReturnValue({
          ...inputRect,
          right: inputRect.left + inputRect.width,
          top: 4,
          bottom: 28,
          height: 24,
          x: inputRect.left,
          y: 4,
          toJSON: () => ({}),
        } as DOMRect);
        await wrapper.findAll(".jira-header-search__badge")[0].trigger("click");
        return document.querySelector<HTMLElement>(".jira-header-search__panel")!;
      }

      it("spans the viewport minus an 8px margin on a screen narrower than the panel", async () => {
        const panel = await openBadgePanel(390, { left: 56, width: 235 });
        expect(panel.style.left).toBe("8px");
        expect(panel.style.width).toBe("374px");
      });

      it("keeps the desktop placement when there is room", async () => {
        const panel = await openBadgePanel(1280, { left: 200, width: 300 });
        expect(panel.style.left).toBe("200px");
        expect(panel.style.width).toBe("420px");
      });
    });

    it("Refresh always asks Jira and reports a failure as a toast", async () => {
      const getJiraMyIssues = vi
        .fn()
        .mockResolvedValueOnce(cached)
        .mockResolvedValueOnce(cached)
        .mockRejectedValueOnce(new Error("Jira is down"));
      const showError = vi.spyOn(useNotificationStore(), "showError");
      const { wrapper } = setup({
        listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
        getJiraMyIssues,
      });
      await flushPromises();
      await wrapper.findAll(".jira-header-search__badge")[1].trigger("click");
      await flushPromises();

      (document.querySelector(".jira-header-search__mine-refresh") as HTMLButtonElement).click();
      await flushPromises();
      expect(getJiraMyIssues).toHaveBeenLastCalledWith({ refresh: "force" });
      expect(showError).toHaveBeenCalledWith(
        "Could not refresh your Jira issues",
        expect.stringContaining("Jira is down"),
      );
    });
  });

  describe("mobile layout", () => {
    const mine = (issueId: string, key: string, category: string, updated: string) => ({
      ...issue("c1", issueId, key, `Summary ${key}`, updated),
      status: category === "new" ? "To Do" : "In Progress",
      statusCategory: category,
    });
    const cached = {
      connections: [
        {
          connectionId: "c1",
          label: "Work",
          issues: [
            mine("1", "MSP-1", "new", "2026-11-01T00:00:00Z"),
            mine("2", "MSP-2", "new", "2026-11-03T00:00:00Z"),
            mine("3", "MSP-3", "indeterminate", "2026-11-02T00:00:00Z"),
          ],
          hasMore: false,
          cache: { source: "cache", fetchedAt: Date.now() - 60_000, stale: false },
        },
      ],
    };
    const panel = () => document.querySelector<HTMLElement>(".jira-header-search__panel");
    const keys = () => [...document.querySelectorAll(".jira-header-search__key")].map((node) => node.textContent);
    const counterTexts = () =>
      [...panel()!.querySelectorAll<HTMLButtonElement>(".jira-header-search__counter")].map((counter) =>
        counter.textContent?.replace(/\s+/g, " ").trim(),
      );
    const counter = (category: string) =>
      panel()!.querySelector<HTMLButtonElement>(`.jira-header-search__counter[data-category="${category}"]`)!;

    const originalMatchMedia = window.matchMedia;
    beforeEach(() => {
      window.matchMedia = ((query: string) => ({
        matches: true,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
        onchange: null,
      })) as unknown as typeof window.matchMedia;
      isMobileViewport.value = true;
    });
    afterEach(() => {
      window.matchMedia = originalMatchMedia;
    });

    async function mobileSetup(api: AnyApi = {}) {
      const getJiraMyIssues = vi.fn().mockResolvedValue(cached);
      const result = setup({
        listJiraConnections: vi.fn().mockResolvedValue([connection("c1", "Work")]),
        getJiraMyIssues,
        ...api,
      });
      await flushPromises();
      return { ...result, getJiraMyIssues };
    }

    it("shows only a Jira button in the header row", async () => {
      const { wrapper } = await mobileSetup();

      expect(wrapper.find("input").exists()).toBe(false);
      expect(wrapper.findAll(".jira-header-search__badge")).toHaveLength(0);
      const chip = wrapper.get("button.jira-header-search__chip");
      expect(chip.text()).toBe("Jira");
      expect(chip.attributes("aria-haspopup")).toBe("dialog");
      expect(chip.attributes("aria-expanded")).toBe("false");
      expect(panel()).toBeNull();
    });

    it("switches between Jira and GitHub inside the narrow panel while keeping one header button", async () => {
      const storageKey = "strideterm.issue-search-provider.default";
      const previousSource = window.localStorage.getItem(storageKey);
      window.localStorage.removeItem(storageKey);
      const originalWidth = window.innerWidth;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
      try {
        const searchGitHubIssues = vi.fn().mockResolvedValue({ issues: [], exact: false, partial: false });
        let finishJiraSearch!: (result: { issues: ReturnType<typeof issue>[] }) => void;
        const searchJiraIssues = vi.fn(
          () =>
            new Promise((resolve) => {
              finishJiraSearch = resolve;
            }),
        );
        const { store, wrapper } = await mobileSetup({ searchGitHubIssues, searchJiraIssues });
        store.payload = {
          ...store.payload,
          github: {
            connections: [
              { id: "gh-one", label: "GitHub one", enabled: true, profileId: "default" },
              { id: "gh-two", label: "GitHub two", enabled: true, profileId: "default" },
            ],
          },
        } as AnyApi;
        await flushPromises();

        const chip = wrapper.get("button.jira-header-search__chip");
        expect(chip.text()).toBe("Jira");
        expect(wrapper.find("input").exists()).toBe(false);
        expect(panel()).toBeNull();
        await chip.trigger("click");
        await flushPromises();
        expect(counterTexts()).toEqual(["To Do 2", "In Progress 1"]);

        const selectOption = async (label: string, value: string) => {
          const trigger = panel()?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
          expect(trigger).not.toBeNull();
          trigger?.click();
          await flushPromises();
          const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
            (element) => element.textContent?.trim() === value,
          );
          expect(option).toBeDefined();
          option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
          await flushPromises();
        };

        const jiraInput = panel()?.querySelector<HTMLInputElement>('input[type="search"]');
        if (!jiraInput) throw new Error("Missing Jira search field");
        jiraInput.value = "login";
        jiraInput.dispatchEvent(new Event("input", { bubbles: true }));
        await flushPromises();
        jiraInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await flushPromises();
        expect(searchJiraIssues).toHaveBeenCalledOnce();

        await selectOption("Issue source", "GitHub");
        expect(chip.text()).toBe("GitHub");
        expect(wrapper.find("input").exists()).toBe(false);
        expect(panel()?.style.width).toBe("374px");
        expect(counterTexts()).toEqual([]);
        await selectOption("GitHub connection", "GitHub two");

        const input = panel()?.querySelector<HTMLInputElement>('input[type="search"]');
        expect(input?.placeholder).toBe("Search GitHub…");
        if (!input) throw new Error("Missing GitHub search field");
        input.value = "#42";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await flushPromises();
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await flushPromises();
        expect(searchGitHubIssues).toHaveBeenCalledExactlyOnceWith(
          { connectionId: "gh-two", pageSize: 50, query: "#42" },
          expect.any(AbortSignal),
        );

        finishJiraSearch({ issues: [issue("c1", "99", "LATE-99", "Late Jira response", "2026-11-02T00:00:00Z")] });
        await flushPromises();
        expect(panel()?.textContent).not.toContain("Late Jira response");
        expect(panel()?.textContent).toContain("No issues found.");

        const source = panel()?.querySelector<HTMLButtonElement>('button[aria-label="Issue source"]');
        expect(source).not.toBeNull();
        source?.focus();
        for (const key of ["ArrowUp", "ArrowUp", "Enter"]) {
          source?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
          await flushPromises();
        }
        expect(chip.text()).toBe("Jira");
        expect(counterTexts()).toEqual(["To Do 2", "In Progress 1"]);
      } finally {
        if (previousSource === null) window.localStorage.removeItem(storageKey);
        else window.localStorage.setItem(storageKey, previousSource);
        Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
      }
    });

    it("opens a panel with the input, both labelled counters and the In Progress list, and closes on a second tap", async () => {
      const { wrapper, getJiraMyIssues } = await mobileSetup();
      getJiraMyIssues.mockClear();

      await wrapper.get("button.jira-header-search__chip").trigger("click");
      await flushPromises();

      expect(wrapper.get("button.jira-header-search__chip").attributes("aria-expanded")).toBe("true");
      expect(panel()!.querySelector("input")).not.toBeNull();
      expect(counterTexts()).toEqual(["To Do 2", "In Progress 1"]);
      expect(counter("new").getAttribute("aria-pressed")).toBe("false");
      expect(counter("indeterminate").getAttribute("aria-pressed")).toBe("true");
      expect(keys()).toEqual(["MSP-3"]);
      expect(panel()!.querySelector(".jira-header-search__mobile-age")?.textContent).toBe("synced 1m ago");
      expect(getJiraMyIssues).not.toHaveBeenCalled();

      await wrapper.get("button.jira-header-search__chip").trigger("click");
      expect(panel()).toBeNull();
    });

    it("lists the tapped counter instead of the default", async () => {
      const { wrapper } = await mobileSetup();
      await wrapper.get("button.jira-header-search__chip").trigger("click");
      await flushPromises();

      counter("new").click();
      await flushPromises();

      expect(keys()).toEqual(["MSP-2", "MSP-1"]);
      expect(counter("new").getAttribute("aria-pressed")).toBe("true");
    });

    it("shows a zero count, defaults to To Do when nothing is in progress and says so for an empty list", async () => {
      const { wrapper } = await mobileSetup({
        getJiraMyIssues: vi.fn().mockResolvedValue({
          connections: [{ ...cached.connections[0], issues: [mine("1", "MSP-1", "new", "2026-11-01T00:00:00Z")] }],
        }),
      });
      await wrapper.get("button.jira-header-search__chip").trigger("click");
      await flushPromises();

      expect(counterTexts()).toEqual(["To Do 1", "In Progress 0"]);
      expect(counter("new").getAttribute("aria-pressed")).toBe("true");
      expect(keys()).toEqual(["MSP-1"]);

      counter("indeterminate").click();
      await flushPromises();
      expect(counter("indeterminate").getAttribute("aria-pressed")).toBe("true");
      expect(keys()).toEqual([]);
      expect(panel()!.querySelector(".jira-header-search__status")?.textContent).toContain("Nothing here");
    });

    it("typing runs a search and shows its results in the panel; clearing returns to the list", async () => {
      const searchJiraIssues = vi.fn().mockResolvedValue({
        issues: [issue("c1", "9", "MSP-9", "Login timeout", "2026-11-05T00:00:00Z")],
      });
      const { wrapper } = await mobileSetup({ searchJiraIssues });
      await wrapper.get("button.jira-header-search__chip").trigger("click");
      await flushPromises();

      const input = panel()!.querySelector("input")!;
      input.value = "login timeout";
      input.dispatchEvent(new Event("input"));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      await flushPromises();

      expect(searchJiraIssues).toHaveBeenCalledTimes(1);
      expect(keys()).toEqual(["MSP-9"]);
      expect(panel()!.querySelector(".jira-header-search__all")?.textContent).toContain("Show all results");

      input.value = "";
      input.dispatchEvent(new Event("input"));
      await flushPromises();
      expect(panel()).not.toBeNull();
      expect(keys()).toEqual(["MSP-3"]);
    });

    it("Refresh asks Jira, opening an issue closes the panel, and so does Escape", async () => {
      const { wrapper, getJiraMyIssues, store } = await mobileSetup();
      await wrapper.get("button.jira-header-search__chip").trigger("click");
      await flushPromises();

      panel()!.querySelector<HTMLButtonElement>(".jira-header-search__mine-refresh")!.click();
      await flushPromises();
      expect(getJiraMyIssues).toHaveBeenLastCalledWith({ refresh: "force" });

      panel()!.querySelector<HTMLButtonElement>(".jira-header-search__result")!.click();
      await flushPromises();
      expect(store.jiraIssueOpenRequest).toMatchObject({ ref: { issueKey: "MSP-3" } });
      expect(panel()).toBeNull();

      await wrapper.get("button.jira-header-search__chip").trigger("click");
      await flushPromises();
      panel()!
        .querySelector("input")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      await flushPromises();
      expect(panel()).toBeNull();
      expect(document.activeElement).toBe(wrapper.get("button.jira-header-search__chip").element);
    });

    it("spans the viewport minus the margin and stays within the visible height", async () => {
      const originalWidth = window.innerWidth;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
      try {
        const { wrapper } = await mobileSetup();
        await wrapper.get("button.jira-header-search__chip").trigger("click");
        await flushPromises();

        expect(panel()!.style.left).toBe("8px");
        expect(panel()!.style.width).toBe("374px");
        expect(panel()!.getAttribute("style")).toContain("--strideterm-visible-height");
      } finally {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
      }
    });
  });
});
