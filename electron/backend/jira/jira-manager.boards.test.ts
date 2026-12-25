import { describe, expect, it, vi } from "vitest";
import { JiraManager, JiraRequestError, withinJiraCallBudget, type JiraConnection } from "./jira-manager.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createJiraCache } from "./jira-cache.js";
import { credentials, dc } from "../../../test/helpers/jira-manager-harness.js";

describe("JiraManager", () => {
  it("preserves status IDs when board configuration omits status names", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/board/9/configuration"))
        return new Response(
          JSON.stringify({
            columnConfig: {
              columns: [{ name: "To Do", statuses: [{ id: "10001", self: "https://jira.example.com/status/10001" }] }],
            },
          }),
        );
      return new Response(
        JSON.stringify({
          issues: [
            {
              id: "1",
              key: "OPS-1",
              fields: {
                summary: "One",
                status: { id: "10001", name: "Open" },
                issuetype: { name: "Task" },
                project: { key: "OPS" },
              },
            },
          ],
          total: 1,
          isLast: true,
        }),
      );
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);

    await expect(manager.boardView(dc, 9, "issues")).resolves.toMatchObject({
      issues: [{ ref: { issueKey: "OPS-1" }, statusId: "10001", status: "Open" }],
      columns: [{ name: "To Do", statuses: [{ id: "10001", name: "" }] }],
    });
  });

  it("names nameless board column statuses from Jira's status list, once per connection", async () => {
    let statusResponse = () =>
      new Response(
        JSON.stringify([
          { id: "10001", name: "Open" },
          { id: "10002", name: "Closed" },
        ]),
      );
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/configuration"))
        return new Response(
          JSON.stringify({
            columnConfig: {
              columns: [
                { name: "To Do", statuses: [{ id: "10001" }] },
                { name: "Done", statuses: [{ id: "10002" }] },
              ],
            },
          }),
        );
      if (url.pathname.endsWith("/rest/api/2/status")) return statusResponse();
      return new Response(JSON.stringify({ issues: [], total: 0, isLast: true }));
    });
    const statusRequests = () =>
      fetchImpl.mock.calls.filter(([input]) => new URL(String(input)).pathname.endsWith("/rest/api/2/status")).length;

    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(
      manager.boardView(dc, 9, "issues", undefined, undefined, { forceRefresh: true }),
    ).resolves.toMatchObject({
      columns: [
        { name: "To Do", statuses: [{ id: "10001", name: "Open" }] },
        { name: "Done", statuses: [{ id: "10002", name: "Closed" }] },
      ],
    });
    await manager.boardView(dc, 9, "issues", undefined, undefined, { forceRefresh: true });
    expect(statusRequests()).toBe(1);

    statusResponse = () => new Response("{}", { status: 500 });
    const failing = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(
      failing.boardView(dc, 9, "issues", undefined, undefined, { forceRefresh: true }),
    ).resolves.toMatchObject({
      columns: [
        { name: "To Do", statuses: [{ id: "10001", name: "" }] },
        { name: "Done", statuses: [{ id: "10002", name: "" }] },
      ],
    });
  });

  it("imports quick filters and applies selected quick-filter JQL plus stable assignee ids on the board request", async () => {
    const requests: URL[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requests.push(url);
      if (url.pathname.endsWith("/board/9/configuration"))
        return new Response(
          JSON.stringify({
            columnConfig: { columns: [] },
            filter: { id: 3, name: "Engineering filter", jql: "project = OPS" },
            owner: { displayName: "Board Owner", accountId: "owner-account" },
          }),
        );
      if (url.pathname.endsWith("/board/9/quickfilter"))
        return new Response(
          JSON.stringify({
            values: [{ id: 7, name: "Mine", jql: 'assignee = "my-account"', position: 0 }],
            total: 1,
            isLast: true,
          }),
        );
      if (url.pathname.endsWith("/board/9/issue"))
        return new Response(
          JSON.stringify({
            issues: [
              {
                id: "4",
                key: "OPS-4",
                fields: {
                  summary: "Card",
                  status: { name: "Open" },
                  issuetype: { name: "Task" },
                  project: { key: "OPS" },
                  assignee: { name: "alice", key: "alice-key", displayName: "Alice", accountId: "cloud-alice" },
                },
              },
            ],
            total: 1,
            isLast: true,
          }),
        );
      throw new Error(`Unexpected Jira URL: ${url}`);
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const filters = await manager.boardQuickFilters(dc, 9);
    expect(filters).toMatchObject({
      filters: [{ id: 7, name: "Mine", jql: 'assignee = "my-account"' }],
      capability: "available",
    });
    const result = await manager.boardView(dc, 9, "issues", undefined, undefined, {
      quickFilterIds: [7],
      assignee: { kind: "user", id: "alice-key" },
    });
    const boardRequest = requests.find((url) => url.pathname.endsWith("/board/9/issue"));
    expect(boardRequest?.searchParams.get("jql")).toBe('(assignee = "my-account") AND assignee = "alice-key"');
    expect(boardRequest?.searchParams.get("fields")).toContain("assignee");
    expect(result.issues[0]?.assigneeRef).toEqual({
      kind: "data-center",
      key: "alice-key",
      name: "alice",
      displayName: "Alice",
    });
    expect(result).toMatchObject({
      filter: { id: 3, name: "Engineering filter", jql: "project = OPS" },
      owner: { displayName: "Board Owner", accountId: "owner-account" },
    });
    await manager.boardView(dc, 9, "issues", undefined, undefined, {
      assignee: { kind: "user", id: 'ali" OR project = OPS' },
    });
    const escapedRequest = [...requests].reverse().find((url) => url.pathname.endsWith("/board/9/issue"));
    expect(escapedRequest?.searchParams.get("jql")).toContain('assignee = "ali\\" OR project = OPS"');
    await manager.boardView(dc, 9, "issues", undefined, undefined, { doneWithinDays: 14 });
    const recentRequest = [...requests].reverse().find((url) => url.pathname.endsWith("/board/9/issue"));
    expect(recentRequest?.searchParams.get("jql")).toBe("(statusCategory != Done OR updated >= -14d)");
    await expect(
      manager.boardView(dc, 9, "issues", undefined, undefined, { doneWithinDays: 3, forceRefresh: true }),
    ).rejects.toThrow("Invalid Jira completed-issue window.");
  });

  it("returns no quick filters with a permission capability when Jira hides filter configuration", async () => {
    const fetchImpl = vi.fn(async () => new Response('{"errorMessages":["denied"]}', { status: 403 }));
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.boardQuickFilters(dc, 9)).resolves.toMatchObject({
      filters: [],
      capability: "permission-denied",
      hasMore: false,
    });
  });

  it("searches assignees by deployment-specific stable identifiers", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      return new Response(
        JSON.stringify(
          url.pathname.includes("/api/3/")
            ? [{ accountId: "cloud-id", displayName: "Alice" }]
            : [{ key: "dc-key", name: "alice", displayName: "Alice" }],
        ),
      );
    });
    const cloud = {
      ...dc,
      deployment: "cloud" as const,
      cloudId: "cloud-site",
      apiBaseUrl: "https://api.atlassian.com/ex/jira/cloud-site",
      auth: { kind: "cloud-api-token" as const, secretRef: "jira:cloud:token", email: "me@example.com" },
    };
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.searchUsers(dc, "ali")).resolves.toEqual([
      { kind: "data-center", key: "dc-key", name: "alice", displayName: "Alice" },
    ]);
    await expect(manager.searchUsers(cloud, "ali")).resolves.toEqual([
      { kind: "cloud", accountId: "cloud-id", displayName: "Alice" },
    ]);
  });

  it("serves cached detail immediately, returns stale detail with safe refresh metadata, and drops pre-invalidation results", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "jira-manager-cache-"));
    const persistentCache = createJiraCache(path.join(directory, "cache.sqlite"));
    let fail = false;
    let holdResponse = false;
    let signalRequestStarted!: () => void;
    const requestStarted = new Promise<void>((resolve) => (signalRequestStarted = resolve));
    let releaseResponse: (() => void) | undefined;
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (fail) {
        if (holdResponse) {
          signalRequestStarted();
          await responseGate;
        }
        return new Response("{}", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          id: "1",
          key: "OPS-1",
          fields: {
            summary: "Cached title",
            status: { name: "Open" },
            issuetype: { name: "Task" },
            project: { key: "OPS" },
            assignee: { key: "dc-a", name: "alice", displayName: "Alice" },
          },
        }),
      );
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch, persistentCache);
    try {
      const fresh = await manager.issue(dc, "OPS-1");
      expect(fresh.cache).toMatchObject({ source: "network", stale: false });
      expect(await manager.issue(dc, "OPS-1", { cacheOnly: true })).toMatchObject({
        summary: "Cached title",
        cache: { source: "cache", stale: false },
      });
      fail = true;
      const stale = await manager.issue(dc, "OPS-1", { forceRefresh: true });
      expect(stale).toMatchObject({
        summary: "Cached title",
        cache: {
          source: "cache",
          stale: true,
          refreshError: { code: "network", message: "Jira could not be reached while refreshing this data." },
        },
      });

      fail = false;
      await manager.issue(dc, "OPS-1", { forceRefresh: true });
      fail = true;
      holdResponse = true;
      const pending = manager.issue(dc, "OPS-1", { forceRefresh: true });
      await requestStarted;
      manager.invalidate(dc.id);
      releaseResponse?.();
      await expect(pending).rejects.toBeInstanceOf(JiraRequestError);
      expect(await manager.issue(dc, "OPS-1", { cacheOnly: true })).toBeNull();
    } finally {
      persistentCache.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("returns cached detail before a deduplicated background refresh and persists bounded profile history", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "jira-manager-background-cache-"));
    let cacheNow = Date.now();
    const persistentCache = createJiraCache(path.join(directory, "cache.sqlite"), { now: () => cacheNow });
    let releaseRefresh!: () => void;
    let refreshStarted!: () => void;
    const gate = new Promise<void>((resolve) => (releaseRefresh = resolve));
    const started = new Promise<void>((resolve) => (refreshStarted = resolve));
    let shouldHold = false;
    const fetchImpl = vi.fn(async () => {
      if (shouldHold) {
        refreshStarted();
        await gate;
      }
      return new Response(
        JSON.stringify({
          id: "1",
          key: "OPS-1",
          fields: {
            summary: "Cached title",
            status: { name: "Open" },
            issuetype: { name: "Task" },
            project: { key: "OPS" },
          },
        }),
      );
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch, persistentCache);
    try {
      const issue = await manager.issue(dc, "OPS-1");
      manager.rememberViewedIssue(dc, issue!.ref);
      for (let index = 0; index < 35; index++) manager.rememberSearch(dc, { jql: `project = P${index}` });
      expect(manager.getRecentSearches(dc)).toHaveLength(10);
      expect(manager.getRecentSearches({ ...dc, profileId: "other-profile" })).toEqual([]);
      expect(manager.getRecentIssues(dc)).toMatchObject([
        { summary: "Cached title", status: "Open", ref: { issueId: "1" } },
      ]);

      await manager.issue(dc, "OPS-1", { refreshInBackground: true });
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      cacheNow += 61_000;
      shouldHold = true;
      const result = await manager.issue(dc, "OPS-1", { refreshInBackground: true });
      expect(result).toMatchObject({ summary: "Cached title", cache: { source: "cache" } });
      const duplicate = await manager.issue(dc, "OPS-1", { refreshInBackground: true });
      expect(duplicate).toMatchObject({ summary: "Cached title", cache: { source: "cache", stale: true } });
      await started;
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      releaseRefresh();
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      persistentCache.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("returns a stale board before its background refresh completes", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "jira-manager-board-background-"));
    let cacheNow = Date.now();
    const persistentCache = createJiraCache(path.join(directory, "cache.sqlite"), { now: () => cacheNow });
    let releaseRefresh!: () => void;
    let refreshStarted!: () => void;
    const gate = new Promise<void>((resolve) => (releaseRefresh = resolve));
    const started = new Promise<void>((resolve) => (refreshStarted = resolve));
    let holdRefresh = false;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (holdRefresh) {
        refreshStarted();
        await gate;
      }
      if (url.pathname.endsWith("/configuration"))
        return new Response(
          JSON.stringify({ columnConfig: { columns: [{ name: "To Do", statuses: [{ id: "1", name: "Open" }] }] } }),
        );
      return new Response(
        JSON.stringify({
          issues: [
            {
              id: "1",
              key: "OPS-1",
              fields: {
                summary: "Board issue",
                status: { name: "Open", id: "1" },
                issuetype: { name: "Task" },
                project: { key: "OPS" },
              },
            },
          ],
          total: 1,
          isLast: true,
        }),
      );
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch, persistentCache);
    try {
      const first = await manager.boardView(dc, 3);
      expect(first?.issues).toHaveLength(1);
      const initialRequests = fetchImpl.mock.calls.length;
      cacheNow += 31_000;
      holdRefresh = true;
      const refreshing = manager.boardView(dc, 3, "issues", undefined, undefined, { refreshInBackground: true });
      const stale = await Promise.race([
        refreshing,
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error("Background board refresh blocked the caller.")), 100),
        ),
      ]);
      expect(stale?.cache).toMatchObject({ source: "cache", stale: true });
      await started;
      expect(fetchImpl.mock.calls.length).toBeGreaterThan(initialRequests);
    } finally {
      releaseRefresh();
      persistentCache.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("drops an in-flight first read on global cache invalidation", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "jira-manager-cache-race-"));
    const persistentCache = createJiraCache(path.join(directory, "cache.sqlite"));
    let markStarted!: () => void;
    let releaseResponse!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    const fetchImpl = vi.fn(async () => {
      markStarted();
      await responseGate;
      return new Response(
        JSON.stringify({
          id: "1",
          key: "OPS-1",
          fields: {
            summary: "Old response",
            status: { name: "Open" },
            issuetype: { name: "Task" },
            project: { key: "OPS" },
          },
        }),
      );
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch, persistentCache);
    try {
      const pending = manager.issue(dc, "OPS-1", { forceRefresh: true });
      await started;
      manager.invalidate();
      releaseResponse();
      await expect(pending).rejects.toBeInstanceOf(JiraRequestError);
      expect(await manager.issue(dc, "OPS-1", { cacheOnly: true })).toBeNull();
    } finally {
      persistentCache.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("normalizes standard issue details and links from the lazy detail response", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      expect(url.searchParams.get("fields")).toContain("issuelinks");
      return new Response(
        JSON.stringify({
          id: "1",
          key: "OPS-1",
          fields: {
            summary: "Details",
            status: { id: "10001", name: "Open" },
            issuetype: { name: "Task" },
            project: { key: "OPS" },
            created: "2026-10-01T00:00:00.000Z",
            updated: "2026-10-02T00:00:00.000Z",
            assignee: { displayName: "Assigned" },
            reporter: { displayName: "Reported" },
            priority: { name: "High" },
            resolution: { name: "Fixed" },
            labels: ["customer", "urgent"],
            components: [{ name: "Desktop" }],
            fixVersions: [{ name: "1.2.0" }],
            issuelinks: [
              {
                type: { name: "Blocks" },
                outwardIssue: { key: "OPS-2", fields: { summary: "Blocked issue", status: { name: "Open" } } },
              },
              { type: { name: "Relates" }, inwardIssue: { key: "OPS-3" } },
            ],
          },
        }),
      );
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);

    await expect(manager.issue(dc, "OPS-1")).resolves.toMatchObject({
      statusId: "10001",
      priority: "High",
      reporter: "Reported",
      created: "2026-10-01T00:00:00.000Z",
      resolution: "Fixed",
      labels: ["customer", "urgent"],
      components: ["Desktop"],
      versions: ["1.2.0"],
      issueLinks: [
        { type: "Blocks", direction: "outward", issueKey: "OPS-2", summary: "Blocked issue", status: "Open" },
        { type: "Relates", direction: "inward", issueKey: "OPS-3" },
      ],
    });
  });

  it("accepts enriched issue fields through the IPC DTO schema", async () => {
    const { jiraIssueDtoSchema } = await import("../ipc-schemas.js");
    const issue = {
      ref: { provider: "jira", connectionId: "jira-a", issueId: "1", issueKey: "OPS-1" },
      summary: "Details",
      status: "Open",
      statusId: "10001",
      issueType: "Task",
      projectKey: "OPS",
      updated: "",
      url: "https://jira.example.com/browse/OPS-1",
      priority: "High",
      reporter: "Reported",
      created: "2026-10-01",
      resolution: "Fixed",
      labels: ["urgent"],
      components: ["Desktop"],
      versions: ["1.2"],
      issueLinks: [{ type: "Blocks", direction: "outward", issueKey: "OPS-2", summary: "Other", status: "Open" }],
    };
    expect(jiraIssueDtoSchema.parse(issue)).toMatchObject(issue);
  });

  it("searches boards server-side with one bounded page and an explicit continuation cursor", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/jira/rest/agile/1.0/board");
      expect(url.searchParams.get("name")).toBe("Engineering & Platform");
      expect(url.searchParams.get("maxResults")).toBe("2");
      if (url.searchParams.get("startAt") === "0")
        return new Response(
          JSON.stringify({
            startAt: 0,
            total: 3,
            values: [
              { id: 11, name: "Engineering board", type: "scrum" },
              { id: 12, name: "Platform board", type: "kanban" },
            ],
          }),
        );
      expect(url.searchParams.get("startAt")).toBe("2");
      return new Response(
        JSON.stringify({
          startAt: 2,
          total: 3,
          isLast: true,
          values: [{ id: 13, name: "Engineering platform", type: "scrum" }],
        }),
      );
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);

    const firstPage = await manager.searchBoards(dc, { query: "Engineering & Platform", limit: 2 });
    expect(firstPage).toMatchObject({
      boards: [{ id: 11 }, { id: 12 }],
      hasMore: true,
      nextCursor: "2",
      truncated: true,
    });
    const secondPage = await manager.searchBoards(dc, {
      query: "Engineering & Platform",
      limit: 2,
      cursor: firstPage.nextCursor,
    });
    expect(secondPage).toMatchObject({ boards: [{ id: 13 }], hasMore: false, truncated: false });
    expect(secondPage).not.toHaveProperty("nextCursor");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("reports another board page when Jira omits total and returns a full page", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ startAt: 0, values: [{ id: 7, name: "Board", type: "scrum" }] })),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.searchBoards(dc, { limit: 1 })).resolves.toMatchObject({
      hasMore: true,
      nextCursor: "1",
      truncated: true,
    });
  });

  it("persists paged board catalog reads by query, cursor, and limit across manager restarts", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "jira-manager-board-search-cache-"));
    const cachePath = path.join(directory, "cache.sqlite");
    let persistentCache = createJiraCache(cachePath);
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const query = url.searchParams.get("name") || "All boards";
      const startAt = Number(url.searchParams.get("startAt") || 0);
      const maximum = Number(url.searchParams.get("maxResults") || 50);
      return new Response(
        JSON.stringify({
          startAt,
          total: query === "All boards" ? 1 : 2,
          isLast: query === "All boards" || startAt > 0 || maximum > 1,
          values: [{ id: startAt > 0 ? 42 : 41, name: `${query} ${startAt}`.trim(), type: "kanban" }],
        }),
      );
    });
    try {
      const firstManager = new JiraManager(credentials, fetchImpl as typeof fetch, persistentCache);
      const first = await firstManager.searchBoards(dc, { query: "Alpha", limit: 1 });
      expect(first.boards).toMatchObject([{ id: 41, name: "Alpha 0" }]);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await firstManager.searchBoards(dc, { query: "Alpha", limit: 1 });
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      persistentCache.close();
      persistentCache = createJiraCache(cachePath);
      const restartedManager = new JiraManager(credentials, fetchImpl as typeof fetch, persistentCache);
      await restartedManager.searchBoards(dc, { query: "Alpha", limit: 1 });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await restartedManager.searchBoards(dc, { query: "Beta", limit: 1 });
      await restartedManager.searchBoards(dc, { query: "Beta", limit: 1, cursor: "1" });
      await restartedManager.searchBoards(dc, { query: "Beta", limit: 2 });
      expect(fetchImpl).toHaveBeenCalledTimes(4);

      await restartedManager.boards(dc);
      expect(fetchImpl).toHaveBeenCalledTimes(5);
      await restartedManager.searchBoards(dc, { limit: 50 });
      expect(fetchImpl).toHaveBeenCalledTimes(5);
    } finally {
      persistentCache.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reports board configuration and backlog permission/capability failures without discarding the page", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/configuration")) return new Response("{}", { status: 403 });
      return new Response("{}", { status: 404 });
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.boardView(dc, 9, "backlog")).resolves.toMatchObject({
      issues: [],
      hasMore: false,
      truncated: false,
      capabilities: { configuration: "permission-denied", backlog: "unsupported" },
    });
  });

  it("marks a successfully loaded Scrum backlog capability available", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/configuration")) return new Response("{}");
      return new Response(JSON.stringify({ issues: [], total: 0, isLast: true }));
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.boardView(dc, 9, "backlog")).resolves.toMatchObject({
      capabilities: { backlog: "available" },
    });
  });

  it("maps Jira's recognized Kanban backlog and unsupported sprint errors to capability states", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/configuration")) return new Response("{}");
      if (url.pathname.endsWith("/backlog"))
        return new Response(JSON.stringify({ errorMessages: ["The backlog is not available on Kanban boards"] }), {
          status: 400,
        });
      return new Response(JSON.stringify({ errorMessages: ["The board doesn't support sprints."] }), { status: 400 });
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.boardView(dc, 9, "backlog")).resolves.toMatchObject({
      capabilities: { backlog: "unsupported" },
    });
    await expect(manager.boardView(dc, 9, "sprints")).resolves.toMatchObject({
      capabilities: { sprints: "unsupported" },
    });
  });

  it("does not hide unrelated Jira 400 errors as unsupported capabilities", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/configuration")) return new Response("{}");
      return new Response(JSON.stringify({ errorMessages: ["The request is malformed"] }), { status: 400 });
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.boardView(dc, 9, "backlog")).rejects.toMatchObject({ code: "unknown", statusCode: 400 });
  });

  it("loads bounded issues for a selected sprint after checking the sprint belongs to the board", async () => {
    const issue = {
      id: "11",
      key: "OPS-11",
      fields: {
        summary: "Sprint item",
        status: { name: "In Progress" },
        issuetype: { name: "Task" },
        project: { key: "OPS" },
        updated: "2026-10-23T00:00:00Z",
      },
    };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/board/9/configuration"))
        return new Response(JSON.stringify({ columnConfig: { columns: [] } }));
      if (url.pathname.endsWith("/board/9/sprint/42/issue")) {
        const startAt = Number(url.searchParams.get("startAt"));
        return new Response(JSON.stringify({ issues: [issue], total: 101, startAt }));
      }
      if (url.pathname.endsWith("/board/9/sprint"))
        return new Response(
          JSON.stringify({ values: [{ id: 42, name: "Sprint 42", state: "active" }], total: 1, isLast: true }),
        );
      throw new Error(`Unexpected Jira URL: ${url}`);
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const first = await manager.boardView(dc, 9, "sprints", undefined, 42);
    expect(first).toMatchObject({
      mode: "sprints",
      selectedSprintId: 42,
      issues: [{ ref: { issueId: "11" } }],
      hasMore: true,
      nextCursor: "1",
      truncated: true,
      sprints: [{ id: "42", state: "active" }],
      capabilities: { issues: "available", sprints: "available" },
    });
    await manager.boardView(dc, 9, "sprints", first.nextCursor, 42);
    expect(
      fetchImpl.mock.calls.some(([input]) => {
        const url = new URL(String(input));
        return url.pathname.endsWith("/sprint/42/issue") && url.searchParams.get("startAt") === "1";
      }),
    ).toBe(true);
  });

  it("names the selected sprint even when it is not on the first page of the board's sprints", async () => {
    const closedSprints = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      name: `Closed ${index + 1}`,
      state: "closed",
    }));
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/board/9/configuration"))
        return new Response(JSON.stringify({ columnConfig: { columns: [] } }));
      if (url.pathname.endsWith("/board/9/sprint/4242/issue"))
        return new Response(JSON.stringify({ issues: [], total: 0, startAt: 0 }));
      if (url.pathname.endsWith("/board/9/sprint"))
        return new Response(JSON.stringify({ values: closedSprints, total: 180, isLast: false }));
      if (url.pathname.endsWith("/sprint/4242"))
        return new Response(
          JSON.stringify({
            id: 4242,
            name: "Orders in progress 26/22",
            state: "active",
            startDate: "2026-10-26T08:00:00Z",
            endDate: "2026-11-09T16:00:00Z",
          }),
        );
      throw new Error(`Unexpected Jira URL: ${url}`);
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const view = await manager.boardView(dc, 9, "sprints", undefined, 4242);
    expect(view.sprints?.[0]).toEqual({
      id: "4242",
      name: "Orders in progress 26/22",
      state: "active",
      startDate: "2026-10-26T08:00:00Z",
      endDate: "2026-11-09T16:00:00Z",
    });
    expect(view.sprints).toHaveLength(101);
  });

  it("finds an active sprint beyond the first page before choosing a default sprint", async () => {
    const closedSprints = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      name: `Closed ${index + 1}`,
      state: "closed",
    }));
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/board/9/configuration")) return new Response("{}");
      if (url.pathname.endsWith("/board/9/sprint")) {
        if (url.searchParams.get("state") === "active,future")
          return new Response(JSON.stringify({ values: [{ id: 501, name: "Current sprint", state: "active" }] }));
        return new Response(JSON.stringify({ values: closedSprints, total: 101, isLast: false }));
      }
      throw new Error(`Unexpected Jira URL: ${url}`);
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const result = await manager.boardView(dc, 9, "sprints");
    expect(result.sprints?.[0]).toMatchObject({ id: "501", state: "active" });
    expect(result.sprintsHasMore).toBe(true);
    expect(
      fetchImpl.mock.calls.some(([input]) => new URL(String(input)).searchParams.get("state") === "active,future"),
    ).toBe(true);
  });

  it("rewinds the next sprint cursor when adding an active sprint displaced the last page entry", async () => {
    const firstPageSprints = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      name: `Closed ${index + 1}`,
      state: "closed",
    }));
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/board/9/configuration")) return new Response("{}");
      if (url.pathname.endsWith("/board/9/sprint")) {
        if (url.searchParams.get("state") === "active,future")
          return new Response(JSON.stringify({ values: [{ id: 501, name: "Current sprint", state: "active" }] }));
        const startAt = Number(url.searchParams.get("startAt"));
        const values =
          startAt === 0
            ? firstPageSprints
            : [
                { id: 100, name: "Closed 100", state: "closed" },
                { id: 101, name: "Closed 101", state: "closed" },
              ];
        return new Response(JSON.stringify({ values, total: 101, isLast: startAt > 0 }));
      }
      throw new Error(`Unexpected Jira URL: ${url}`);
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const firstPage = await manager.boardView(dc, 9, "sprints");
    expect(firstPage.sprints).toHaveLength(100);
    expect(firstPage.sprintsNextCursor).toBe("99");
    const secondPage = await manager.boardView(dc, 9, "sprints", firstPage.sprintsNextCursor);
    expect(secondPage.sprints?.map((sprint) => sprint.id)).toEqual(["100", "101"]);
  });

  it("lists every parallel open sprint first, also beside a selected sprint, and never repeats them later", async () => {
    const history = [
      { id: 1, name: "Old 1", state: "closed" },
      { id: 7, name: "Kanban Devops 26/22", state: "active" },
      { id: 2, name: "Old 2", state: "closed" },
    ];
    const open = [
      { id: 9, name: "Planned 26/24", state: "future" },
      { id: 7, name: "Kanban Devops 26/22", state: "active" },
      { id: 8, name: "Messagehub in progress 26/23", state: "active" },
    ];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/board/9/configuration")) return new Response("{}");
      if (url.pathname.endsWith("/board/9/sprint/7/issue"))
        return new Response(JSON.stringify({ issues: [], total: 0, startAt: 0 }));
      if (url.pathname.endsWith("/board/9/sprint")) {
        if (url.searchParams.get("state") === "active,future") return new Response(JSON.stringify({ values: open }));
        const startAt = Number(url.searchParams.get("startAt"));
        if (startAt === 0) return new Response(JSON.stringify({ values: history, total: 5, isLast: false }));
        return new Response(
          JSON.stringify({
            values: [
              { id: 8, name: "Messagehub in progress 26/23", state: "active" },
              { id: 3, name: "Old 3", state: "closed" },
            ],
            total: 5,
            isLast: true,
          }),
        );
      }
      throw new Error(`Unexpected Jira URL: ${url}`);
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const firstPage = await manager.boardView(dc, 9, "sprints");
    expect(firstPage.sprints?.map((sprint) => sprint.id)).toEqual(["7", "8", "9", "1", "2"]);
    expect(firstPage.sprintsNextCursor).toBe("3");
    const secondPage = await manager.boardView(dc, 9, "sprints", firstPage.sprintsNextCursor);
    expect(secondPage.sprints?.map((sprint) => sprint.id)).toEqual(["3"]);
    const selected = await manager.boardView(dc, 9, "sprints", undefined, 7);
    expect(selected.sprints?.map((sprint) => sprint.id)).toEqual(["7", "8", "9", "1", "2"]);
  });

  it("reports a board-scoped sprint issue endpoint as unsupported without falling back to unscoped issue data", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/board/9/configuration")) return new Response("{}");
      if (url.pathname.endsWith("/board/9/sprint/42/issue")) return new Response("{}", { status: 404 });
      if (url.pathname.endsWith("/board/9/sprint"))
        return new Response(JSON.stringify({ values: [], total: 0, isLast: true }));
      throw new Error(`Unexpected Jira URL: ${url}`);
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.boardView(dc, 9, "sprints", undefined, 42)).resolves.toMatchObject({
      issues: [],
      selectedSprintId: 42,
      capabilities: { issues: "unsupported" },
    });
    expect(
      fetchImpl.mock.calls.some(([input]) =>
        new URL(String(input)).pathname.endsWith("/rest/agile/1.0/sprint/42/issue"),
      ),
    ).toBe(false);
  });

  it("retries bounded Jira reads using Retry-After and reports machine-readable terminal errors", async () => {
    const issue = {
      id: "1",
      key: "OPS-1",
      fields: {
        summary: "One",
        status: { name: "Open" },
        issuetype: { name: "Task" },
        project: { key: "OPS" },
        updated: "2026-10-23T00:00:00Z",
      },
    };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response("{}", { status: 429, headers: { "Retry-After": "0" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ issues: [issue], total: 1, startAt: 0 })));
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.searchPage(dc, "project = OPS", 10)).resolves.toMatchObject({
      issues: [{ ref: { issueKey: "OPS-1" } }],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const limited = new JiraManager(
      credentials,
      vi.fn(async () => new Response("{}", { status: 429, headers: { "Retry-After": "0" } })) as typeof fetch,
    );
    await expect(limited.issue(dc, "OPS-1")).rejects.toMatchObject({
      code: "rate-limited",
      statusCode: 429,
      retryAfterMs: 0,
    });
    expect(() => {
      throw new JiraRequestError("permission-denied", "no", undefined, 403);
    }).toThrow();
  });

  it("keeps recent history after a write and drops only the failing key on a 404", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "jira-manager-invalidate-"));
    const cache = createJiraCache(path.join(directory, "cache.sqlite"));
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (init?.method === "POST") return new Response("{}", { status: 201 });
      if (url.searchParams.get("jql") === "missing") return new Response("{}", { status: 404 });
      return new Response(JSON.stringify({ issues: [], total: 0, startAt: 0 }));
    });
    try {
      const manager = new JiraManager(credentials, fetchImpl as typeof fetch, cache);
      manager.rememberSearch(dc, { jql: "project = OPS" });
      await manager.searchPage(dc, "project = OPS", 10);
      await manager.searchPage(dc, "project = APP", 10);
      const reads = fetchImpl.mock.calls.length;
      await manager.addComment(dc, "OPS-1", "hello");
      expect(manager.getRecentSearches(dc)).toHaveLength(1);
      await manager.searchPage(dc, "project = OPS", 10);
      expect(fetchImpl.mock.calls.length).toBe(reads + 2);

      await manager.searchPage(dc, "project = OPS", 10);
      const afterRefill = fetchImpl.mock.calls.length;
      await expect(manager.searchPage(dc, "missing", 10)).rejects.toMatchObject({ code: "not-found" });
      expect(manager.getRecentSearches(dc)).toHaveLength(1);
      await manager.searchPage(dc, "project = OPS", 10);
      expect(fetchImpl.mock.calls.length).toBe(afterRefill + 1);
    } finally {
      cache.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reports a 429 whose Retry-After no longer fits the deadline as rate-limited with its wait", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 429, headers: { "Retry-After": "5" } }));
    const manager = new JiraManager(credentials, fetchImpl as unknown as typeof fetch);
    await expect(manager.boards(dc, undefined, { maxDurationMs: 200 })).rejects.toMatchObject({
      code: "rate-limited",
      statusCode: 429,
      retryAfterMs: 5000,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([429, 500])("does not retry mutating Jira POST after HTTP %i", async (status) => {
    const fetchImpl = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => new Response("{}", { status, headers: { "Retry-After": "0" } }),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.addComment(dc, "OPS-1", "comment body")).rejects.toBeInstanceOf(JiraRequestError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe("POST");
  });

  it("bounds a caller's requests by one budget and never sends a write the caller can no longer hear back", async () => {
    const fetchImpl = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => new Response("{}", { status: 201 }),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);

    // Less than the write's minimum window left: the write does not leave, and says so.
    await expect(
      withinJiraCallBudget(4_000, () => manager.addComment(dc, "OPS-1", "comment body")),
    ).rejects.toMatchObject({ code: "network", notSent: true });
    // A request that would start after the budget ran out is not sent either.
    await expect(
      withinJiraCallBudget(20, async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return manager.boards(dc);
      }),
    ).rejects.toMatchObject({ notSent: true });
    expect(fetchImpl).not.toHaveBeenCalled();

    // Once the budgeted call is over, nothing it started is cut by it.
    let late: Promise<unknown> | undefined;
    await withinJiraCallBudget(10, async () => {
      late = new Promise((resolve) => setTimeout(resolve, 30)).then(() =>
        manager.addComment(dc, "OPS-1", "comment body"),
      );
    });
    await late;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not retry a timed-out mutating Jira POST", async () => {
    const fetchImpl = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () => {
      throw new DOMException("Timed out", "TimeoutError");
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.addComment(dc, "OPS-1", "comment body")).rejects.toMatchObject({ code: "network" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps Retry-After and response body reads inside one 25 second deadline", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async () => new Response("{}", { status: 429, headers: { "Retry-After": "30" } }));
      const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
      const request = manager.searchPage(dc, "project = OPS");
      const rejected = expect(request).rejects.toMatchObject({ code: "rate-limited", retryAfterMs: 30_000 });
      await vi.advanceTimersByTimeAsync(25_000);
      await rejected;
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      const bodyFetch = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ pull() {} })));
      const bodyManager = new JiraManager(credentials, bodyFetch as typeof fetch);
      const bodyRequest = bodyManager.searchPage(dc, "project = OPS");
      const bodyRejected = expect(bodyRequest).rejects.toMatchObject({ code: "network" });
      await vi.advanceTimersByTimeAsync(25_000);
      await bodyRejected;
      expect(bodyFetch).toHaveBeenCalledTimes(1);
      bodyFetch.mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              issues: [
                {
                  id: "1",
                  key: "OPS-1",
                  fields: {
                    summary: "One",
                    status: { name: "Open" },
                    issuetype: { name: "Task" },
                    project: { key: "OPS" },
                    updated: "2026-10-23T00:00:00Z",
                  },
                },
              ],
              total: 1,
            }),
          ),
      );
      await expect(bodyManager.searchPage(dc, "project = OPS")).resolves.toMatchObject({
        issues: [{ ref: { issueKey: "OPS-1" } }],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reset a board operation deadline between configuration and issue requests", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/board/9/configuration")) return new Response(JSON.stringify({}));
        return new Response(new ReadableStream<Uint8Array>({ pull() {} }));
      });
      const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
      const request = manager.boardView(dc, 9, "issues");
      const rejected = expect(request).rejects.toMatchObject({ code: "network" });
      await vi.advanceTimersByTimeAsync(24_900);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(100);
      await rejected;
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares global and per-connection read limits across JiraManager instances", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
              once: true,
            });
          }),
      );
      const firstManager = new JiraManager(credentials, fetchImpl as typeof fetch);
      const secondManager = new JiraManager(credentials, fetchImpl as typeof fetch);
      const jiraA = { ...dc, id: "shared-a" };
      const jiraB = { ...dc, id: "shared-b" };
      const requests = [
        ...Array.from({ length: 4 }, () => firstManager.searchPage(jiraA, "project = OPS").catch(() => undefined)),
        secondManager.searchPage(jiraA, "project = OPS").catch(() => undefined),
      ];
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchImpl).toHaveBeenCalledTimes(4);
      requests.push(
        ...Array.from({ length: 4 }, () => secondManager.searchPage(jiraB, "project = OPS").catch(() => undefined)),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchImpl).toHaveBeenCalledTimes(8);
      requests.push(secondManager.searchPage({ ...dc, id: "shared-c" }, "project = OPS").catch(() => undefined));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchImpl).toHaveBeenCalledTimes(8);
      await vi.advanceTimersByTimeAsync(25_000);
      await Promise.all(requests);
    } finally {
      vi.useRealTimers();
    }
  });

  it("streams attachments and cancels at the configured byte cap even without Content-Length", async () => {
    let canceled = false;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/issue/100") && url.searchParams.get("fields") === "attachment") {
        return new Response(
          JSON.stringify({
            fields: {
              attachment: [
                {
                  id: "5",
                  filename: "a.txt",
                  mimeType: "text/plain",
                  content: "https://jira.example.com/jira/secure/attachment/5/a.txt",
                },
              ],
            },
          }),
        );
      }
      expect(url.pathname).toBe("/jira/secure/attachment/5/a.txt");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret-pat");
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2]));
            controller.enqueue(new Uint8Array([3, 4]));
          },
          cancel() {
            canceled = true;
          },
        }),
      );
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.attachmentBytes(dc, "100", "5", { maxBytes: 3 })).rejects.toThrow("configured size limit");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(canceled).toBe(true);
  });

  it("downloads Cloud attachment content by ID through the pinned API path", async () => {
    const cloud: JiraConnection = {
      ...dc,
      deployment: "cloud",
      webUrl: "https://team.atlassian.net",
      apiBaseUrl: "",
      cloudId: "tenant-42",
      auth: { kind: "cloud-api-token", secretRef: "jira:cloud:token", email: "me@example.com" },
    };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/issue/100"))
        return new Response(
          JSON.stringify({
            fields: { attachment: [{ id: "5", filename: "a.txt", content: "https://untrusted.invalid/a.txt" }] },
          }),
        );
      expect(url.origin).toBe("https://api.atlassian.com");
      expect(url.pathname).toBe("/ex/jira/tenant-42/rest/api/3/attachment/content/5");
      expect(url.searchParams.get("redirect")).toBe("false");
      return new Response(new Uint8Array([1, 2, 3]));
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.attachmentBytes(cloud, "100", "5")).resolves.toMatchObject({
      fileName: "a.txt",
      bytes: new Uint8Array([1, 2, 3]),
    });
  });

  it("rejects Data Center attachment metadata that points outside its host/context before fetching it", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            fields: {
              attachment: [
                { id: "5", filename: "a.txt", content: "https://attacker.invalid/jira/secure/attachment/5/a.txt" },
              ],
            },
          }),
        ),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.attachmentBytes(dc, "100", "5")).rejects.toThrow(
      "outside the configured host and context path",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("gives quick-filter resolution and the board fetch one shared 25 s deadline", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/board/7/quickfilter")) {
          await new Promise((resolve) => setTimeout(resolve, 9000));
          return new Response(
            JSON.stringify({ values: [{ id: 1, name: "Mine", jql: "assignee = currentUser()" }], isLast: true }),
          );
        }
        return new Promise<Response>(() => undefined);
      });
      const manager = new JiraManager(credentials, fetchImpl as unknown as typeof fetch);
      let settled: unknown = "pending";
      const view = manager.boardView(dc, 7, "issues", undefined, undefined, { quickFilterIds: [1] }).then(
        (value) => (settled = value),
        (error: unknown) => (settled = error),
      );
      await vi.advanceTimersByTimeAsync(24_000);
      expect(settled).toBe("pending");
      await vi.advanceTimersByTimeAsync(1_500);
      await view;
      expect(settled).toBeInstanceOf(JiraRequestError);
      expect((settled as JiraRequestError).code).toBe("network");
    } finally {
      vi.useRealTimers();
    }
  });
});
