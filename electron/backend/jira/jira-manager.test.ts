import { describe, expect, it, vi } from "vitest";
import {
  applyJiraProjectScope,
  JiraManager,
  jiraWriteTextFingerprint,
  normalizeJiraProjectKeys,
  type JiraConnection,
} from "./jira-manager.js";
import type { CredentialStore } from "../shared/credential-store.js";
import { Agent, FormData } from "undici";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createJiraCache } from "./jira-cache.js";
import { credentials, dc } from "../../../test/helpers/jira-manager-harness.js";

const basicAuth = (email: string, token: string) => `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;

describe("JiraManager", () => {
  it("adds validated project scope before only a top-level ORDER BY", () => {
    expect(normalizeJiraProjectKeys([" ops ", "APP", "ops"])).toEqual(["APP", "OPS"]);
    expect(applyJiraProjectScope('summary ~ "ORDER BY" AND (project = OLD)', ["Ops"])).toBe(
      '(summary ~ "ORDER BY" AND (project = OLD)) AND project IN ("OPS")',
    );
    expect(
      applyJiraProjectScope(
        "project = OPS OR (assignee = currentUser() OR reporter = currentUser()) ORDER BY updated DESC",
        ["OPS"],
      ),
    ).toBe(
      '(project = OPS OR (assignee = currentUser() OR reporter = currentUser())) AND project IN ("OPS") ORDER BY updated DESC',
    );
    expect(applyJiraProjectScope('assignee = "a\\"ORDER BY x" ORDER BY updated DESC', ["A"])).toBe(
      '(assignee = "a\\"ORDER BY x") AND project IN ("A") ORDER BY updated DESC',
    );
    expect(applyJiraProjectScope("ORDER BY updated DESC", ["A"])).toBe('project IN ("A") ORDER BY updated DESC');
    const scoped = applyJiraProjectScope("assignee = currentUser()", ["OPS"]);
    expect(applyJiraProjectScope(scoped, ["OPS"])).toBe(scoped);
    const quoted = applyJiraProjectScope('summary ~ "(a) OR (b)"', ["OPS"]);
    expect(applyJiraProjectScope(quoted, ["OPS"])).toBe(quoted);
    expect(applyJiraProjectScope('assignee = alice OR assignee = bob AND project IN ("OPS")', ["OPS"])).toBe(
      '(assignee = alice OR assignee = bob AND project IN ("OPS")) AND project IN ("OPS")',
    );
    expect(applyJiraProjectScope('(assignee = alice) OR (assignee = bob AND project IN ("OPS"))', ["OPS"])).toBe(
      '((assignee = alice) OR (assignee = bob AND project IN ("OPS"))) AND project IN ("OPS")',
    );
    expect(() => normalizeJiraProjectKeys(["OPS; DELETE"])).toThrow(/invalid/i);
    expect(() => applyJiraProjectScope("x".repeat(1990), ["OPS"])).toThrow(/2000/);
  });

  it("bounds and persists the project catalog in SQLite", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "jira-manager-project-catalog-"));
    const cachePath = path.join(directory, "cache.sqlite");
    let persistentCache = createJiraCache(cachePath);
    const rows = Array.from({ length: 600 }, (_, index) => ({
      id: String(index + 1),
      key: `P${index + 1}`,
      name: `Project ${index + 1}`,
    }));
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL) => new Response(JSON.stringify(rows)));
    try {
      const first = new JiraManager(credentials, fetchImpl as typeof fetch, persistentCache);
      expect((await first.projects(dc)).length).toBe(500);
      expect(new URL(String(fetchImpl.mock.calls[0]?.[0])).searchParams.get("maxResults")).toBe("500");
      await first.projects(dc);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      persistentCache.close();
      persistentCache = createJiraCache(cachePath);
      const restarted = new JiraManager(credentials, fetchImpl as typeof fetch, persistentCache);
      expect((await restarted.projects(dc)).length).toBe(500);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      persistentCache.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("uses the server-side project catalog search endpoint for Jira Cloud", async () => {
    const cloud: JiraConnection = {
      ...dc,
      deployment: "cloud",
      cloudId: "cloud-1",
      apiBaseUrl: "https://api.atlassian.com/ex/jira/cloud-1/rest/api/3",
      webUrl: "https://example.atlassian.net",
      auth: { kind: "cloud-api-token", secretRef: "jira:cloud:token", email: "me@example.com" },
    };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      expect(new URL(String(input)).pathname).toBe("/ex/jira/cloud-1/rest/api/3/project/search");
      return new Response(JSON.stringify({ values: [{ id: "1", key: "OPS", name: "Operations" }], total: 1 }));
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.projects(cloud)).resolves.toEqual([{ id: "1", key: "OPS", name: "Operations" }]);
  });

  it("scopes issue search upstream and distinguishes inherited, selected, and all-project cache keys", async () => {
    const connection: JiraConnection = { ...dc, projectKeys: ["OPS"] };
    const fetchImpl = vi.fn(
      async (_input: RequestInfo | URL) => new Response(JSON.stringify({ issues: [], total: 0, startAt: 0 })),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await manager.searchPage(connection, "assignee = currentUser() ORDER BY updated DESC", 10);
    expect(new URL(String(fetchImpl.mock.calls[0]?.[0])).searchParams.get("jql")).toBe(
      '(assignee = currentUser()) AND project IN ("OPS") ORDER BY updated DESC',
    );
    await manager.searchPage(connection, "assignee = currentUser() ORDER BY updated DESC", 10, undefined, {
      projectKeys: ["APP"],
    });
    expect(new URL(String(fetchImpl.mock.calls[1]?.[0])).searchParams.get("jql")).toBe(
      '(assignee = currentUser()) AND project IN ("APP") ORDER BY updated DESC',
    );
    await manager.searchPage(connection, "assignee = currentUser() ORDER BY updated DESC", 10, undefined, {
      projectKeys: [],
    });
    expect(new URL(String(fetchImpl.mock.calls[2]?.[0])).searchParams.get("jql")).toBe(
      "assignee = currentUser() ORDER BY updated DESC",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("polls with only the updated field, the scoped JQL, and no cache read or write", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "jira-manager-poll-page-"));
    const cache = createJiraCache(path.join(directory, "cache.sqlite"));
    const fetchImpl = vi.fn(
      async (_input: RequestInfo | URL) =>
        new Response(
          JSON.stringify({
            issues: [{ id: "10001", key: "OPS-1", fields: { updated: "2026-01-01T00:00:00.000+0000" } }],
            total: 3,
            startAt: 0,
          }),
        ),
    );
    try {
      const connection: JiraConnection = { ...dc, projectKeys: ["OPS"] };
      const manager = new JiraManager(credentials, fetchImpl as typeof fetch, cache);
      const page = await manager.pollSearchPage(connection, "assignee = currentUser()", 1);
      expect(page).toEqual({
        issues: [
          expect.objectContaining({
            ref: expect.objectContaining({ issueId: "10001", issueKey: "OPS-1" }),
            updated: "2026-01-01T00:00:00.000+0000",
          }),
        ],
        hasMore: true,
        nextCursor: "1",
      });
      const url = new URL(String(fetchImpl.mock.calls[0]?.[0]));
      expect(url.searchParams.get("fields")).toBe("updated");
      expect(url.searchParams.get("jql")).toBe('(assignee = currentUser()) AND project IN ("OPS")');
      await manager.pollSearchPage(connection, "assignee = currentUser()", 1);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      await expect(
        manager.searchPage(connection, "assignee = currentUser()", 1, undefined, { cacheOnly: true }),
      ).resolves.toBeNull();
    } finally {
      cache.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does not share a completed native board page between different project scopes", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "jira-manager-board-project-scope-"));
    const cache = createJiraCache(path.join(directory, "cache.sqlite"));
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/configuration")) return new Response("{}");
      return new Response(JSON.stringify({ issues: [], total: 0, isLast: true }));
    });
    try {
      const manager = new JiraManager(credentials, fetchImpl as typeof fetch, cache);
      await manager.boardView(dc, 17, "issues", undefined, undefined, { projectKeys: ["OPS"] });
      await manager.boardView(dc, 17, "issues", undefined, undefined, { projectKeys: ["APP"] });
      const afterTwoScopes = fetchImpl.mock.calls.length;
      expect(afterTwoScopes).toBe(4);
      const issueQueries = fetchImpl.mock.calls
        .map(([input]) => new URL(String(input)))
        .filter((url) => url.pathname.endsWith("/issue"));
      expect(issueQueries.map((url) => url.searchParams.get("jql"))).toEqual([
        'project IN ("OPS")',
        'project IN ("APP")',
      ]);
      await manager.boardView(dc, 17, "issues", undefined, undefined, { projectKeys: ["OPS"] });
      expect(fetchImpl).toHaveBeenCalledTimes(afterTwoScopes);
    } finally {
      cache.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("canonicalizes project order and duplicate keys for issue cache identity", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "jira-manager-search-project-scope-"));
    const cache = createJiraCache(path.join(directory, "cache.sqlite"));
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ issues: [], total: 0, startAt: 0 })));
    try {
      const manager = new JiraManager(credentials, fetchImpl as typeof fetch, cache);
      await manager.searchPage(dc, "ORDER BY updated DESC", 10, undefined, { projectKeys: ["OPS", "APP"] });
      await manager.searchPage(dc, "ORDER BY updated DESC", 10, undefined, { projectKeys: [" app ", "OPS", "ops"] });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      cache.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps an in-flight broad issue search separate from a narrowed scope", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "jira-manager-search-flight-scope-"));
    const cache = createJiraCache(path.join(directory, "cache.sqlite"));
    const resolvers: Array<(response: Response) => void> = [];
    const fetchImpl = vi.fn(
      async (_input: RequestInfo | URL) =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    try {
      const manager = new JiraManager(credentials, fetchImpl as typeof fetch, cache);
      const broadPending = manager.searchPage(dc, "ORDER BY updated DESC", 10);
      const scopedPending = manager.searchPage(dc, "ORDER BY updated DESC", 10, undefined, { projectKeys: ["OPS"] });
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
      expect(new URL(String(fetchImpl.mock.calls[0]?.[0])).searchParams.get("jql")).toBe("ORDER BY updated DESC");
      expect(new URL(String(fetchImpl.mock.calls[1]?.[0])).searchParams.get("jql")).toBe(
        'project IN ("OPS") ORDER BY updated DESC',
      );
      const makeResponse = (id: string, key: string) =>
        new Response(
          JSON.stringify({
            issues: [
              {
                id,
                key,
                fields: {
                  summary: key,
                  status: { name: "Open" },
                  issuetype: { name: "Task" },
                  project: { key: "OPS" },
                  updated: "2026-10-28T00:00:00Z",
                },
              },
            ],
            total: 1,
            startAt: 0,
          }),
        );
      resolvers[0]?.(makeResponse("1", "BROAD-1"));
      resolvers[1]?.(makeResponse("2", "OPS-2"));
      const [broad, scoped] = await Promise.all([broadPending, scopedPending]);
      expect(broad?.issues.map((issue) => issue.ref.issueKey)).toEqual(["BROAD-1"]);
      expect(scoped?.issues.map((issue) => issue.ref.issueKey)).toEqual(["OPS-2"]);
    } finally {
      cache.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("scopes board discovery upstream and retains project-associated boards independent of location", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const projectKey = url.searchParams.get("projectKeyOrId");
      return new Response(
        JSON.stringify({
          total: 2,
          isLast: true,
          values:
            projectKey === "OTHER"
              ? [{ id: 2, name: "Ops-located", type: "scrum", location: { projectKey: "OPS" } }]
              : [
                  { id: 1, name: "App-located", type: "kanban", location: { projectKey: "APP" } },
                  { id: 3, name: "Shared", type: "kanban" },
                ],
        }),
      );
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const one = await manager.searchBoards(dc, { projectKeys: ["OPS"] });
    expect(new URL(String(fetchImpl.mock.calls[0]?.[0])).searchParams.get("projectKeyOrId")).toBe("OPS");
    expect(one.boards.map((board) => board.id)).toEqual([1, 3]);
    const many = await manager.searchBoards(dc, { projectKeys: ["OPS", "OTHER"] });
    expect(many.boards.map((board) => board.id)).toEqual([1, 2, 3]);
    expect(
      fetchImpl.mock.calls.slice(1).map(([input]) => new URL(String(input)).searchParams.get("projectKeyOrId")),
    ).toEqual(["OPS", "OTHER"]);
  });

  it("bounds multi-project board discovery to eight projects and surfaces truncated one-page results", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      return new Response(
        JSON.stringify({
          total: 100,
          isLast: false,
          values: [{ id: url.searchParams.get("projectKeyOrId") === "OPS" ? 1 : 2, name: "Board", type: "kanban" }],
        }),
      );
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const page = await manager.searchBoards(dc, { projectKeys: ["OPS", "APP"] });
    expect(page).toMatchObject({ boards: [{ id: 1 }, { id: 2 }], hasMore: false, truncated: true });
    expect(page.nextCursor).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await expect(
      manager.searchBoards(dc, { projectKeys: Array.from({ length: 9 }, (_, index) => `P${index}`) }),
    ).rejects.toThrow(/up to 8 projects/i);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("reads one board's metadata through its scoped cached endpoint", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "jira-manager-board-metadata-"));
    const persistentCache = createJiraCache(path.join(directory, "cache.sqlite"));
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/jira/rest/agile/1.0/board/42");
      return new Response(
        JSON.stringify({ id: 42, name: "Platform", type: "scrum", location: { projectKey: "PLAT" } }),
      );
    });
    try {
      const manager = new JiraManager(credentials, fetchImpl as typeof fetch, persistentCache);

      await expect(manager.boardMetadata(dc, 42)).resolves.toEqual({
        id: 42,
        name: "Platform",
        type: "scrum",
        location: { projectKey: "PLAT" },
      });
      await manager.boardMetadata(dc, 42);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      persistentCache.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("loads bounded continuation pages for multi-project board catalogs and deduplicates boards", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const projectKey = url.searchParams.get("projectKeyOrId");
      const startAt = Number(url.searchParams.get("startAt") || 0);
      const total = projectKey === "OPS" ? 120 : 100;
      const values = Array.from({ length: Math.min(100, total - startAt) }, (_, index) => {
        const offset = startAt + index;
        return {
          id: projectKey === "OPS" ? offset + 1 : offset + 101,
          name: `${projectKey} board ${offset}`,
          type: "kanban",
        };
      });
      return new Response(JSON.stringify({ total, startAt, isLast: startAt + values.length >= total, values }));
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);

    const boards = await manager.boards(dc, ["OPS", "APP"]);

    expect(boards).toHaveLength(200);
    expect(boards.map((board) => board.id)).toEqual(
      [...new Set(boards.map((board) => board.id))].sort((a, b) => a - b),
    );
    expect(boards.some((board) => board.id === 120)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(
      fetchImpl.mock.calls
        .map(([input]) => {
          const url = new URL(String(input));
          return [url.searchParams.get("projectKeyOrId"), url.searchParams.get("startAt")];
        })
        .sort((left, right) => `${left[0]}:${left[1]}`.localeCompare(`${right[0]}:${right[1]}`)),
    ).toEqual([
      ["APP", "0"],
      ["OPS", "0"],
      ["OPS", "100"],
    ]);
  });

  it("bounds aggregate multi-project board catalog reads by one shared deadline", async () => {
    const fetchImpl = vi.fn(async () => new Promise<Response>(() => undefined));
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);

    await expect(manager.boards(dc, ["OPS", "APP"], { maxDurationMs: 5 })).rejects.toMatchObject({ code: "network" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("bounds single-project legacy board catalog reads by one shared deadline", async () => {
    const fetchImpl = vi.fn(async () => new Promise<Response>(() => undefined));
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);

    await expect(manager.boards(dc, ["OPS"], { maxDurationMs: 5 })).rejects.toMatchObject({ code: "network" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("supports key-only API gateways without creating a client-certificate dispatcher", async () => {
    const connection: JiraConnection = {
      ...dc,
      apiBaseUrl: "https://gateway.example.test/jira-prefix",
      subscriptionHeaderName: "Ocp-Apim-Subscription-Key",
      auth: { kind: "dc-apim", secretRef: "jira:key" },
    };
    const store = { getSecret: () => "test-only-subscription-key" } as unknown as CredentialStore;
    const fetchImpl = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ name: "user" })),
    );
    const manager = new JiraManager(store, fetchImpl as typeof fetch);
    await manager.verify(connection);
    const init = fetchImpl.mock.calls[0]?.[1] as RequestInit & { dispatcher?: unknown };
    expect(init.dispatcher).toBeUndefined();
    expect(new Headers(init.headers).get("Ocp-Apim-Subscription-Key")).toBe("test-only-subscription-key");
  });

  it("reports missing saved certificate metadata before a passworded APIM request reaches the gateway", async () => {
    const connection: JiraConnection = {
      ...dc,
      apiBaseUrl: "https://gateway.example.test/jira-prefix",
      subscriptionHeaderName: "Ocp-Apim-Subscription-Key",
      auth: { kind: "dc-apim", secretRef: "jira:key", passphraseRef: "jira:passphrase" },
    };
    const fetchImpl = vi.fn(async () => new Response("", { status: 403 }));
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);

    await expect(manager.verify(connection)).rejects.toMatchObject({
      code: "configuration-incomplete",
      message: expect.stringContaining("client certificate file is missing"),
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses the gateway prefix, subscription header, and client certificate for reads and writes", async () => {
    const key = "test-only-subscription-key";
    const pfxPath = fileURLToPath(new URL("./__fixtures__/jira-test-client.pfx", import.meta.url));
    const connection: JiraConnection = {
      ...dc,
      apiBaseUrl: "https://gateway.example.test/it/operation/jira-5/v1",
      clientCertificatePath: pfxPath,
      subscriptionHeaderName: "Ocp-Apim-Subscription-Key",
      auth: { kind: "dc-apim", secretRef: "jira:test:key", passphraseRef: "jira:test:pass" },
    };
    const secretStore = {
      getSecret: (ref: string) => (ref.endsWith(":key") ? key : "test-only-passphrase"),
    } as unknown as CredentialStore;
    const fetchImpl = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ name: "Test user", displayName: "Test user" })),
    );
    const manager = new JiraManager(secretStore, fetchImpl as typeof fetch);
    const closeAgent = vi.spyOn(Agent.prototype, "close");
    const destroyAgent = vi.spyOn(Agent.prototype, "destroy");

    try {
      await manager.verify(connection);
      const readInit = fetchImpl.mock.calls[0]?.[1] as RequestInit & { dispatcher?: unknown };
      expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
        "https://gateway.example.test/it/operation/jira-5/v1/rest/api/latest/myself",
      );
      expect(new Headers(readInit.headers).get("Ocp-Apim-Subscription-Key")).toBe(key);
      expect(new Headers(readInit.headers).has("Authorization")).toBe(false);
      expect(readInit.dispatcher).toBeInstanceOf(Agent);

      fetchImpl.mockClear();
      fetchImpl
        .mockImplementationOnce(async () => new Response("", { status: 429, headers: { "retry-after": "0" } }))
        .mockImplementationOnce(async () => new Response(JSON.stringify({ name: "Test user" })));
      await manager.verify(connection);
      const firstRetryDispatcher = (fetchImpl.mock.calls[0]?.[1] as RequestInit & { dispatcher?: unknown }).dispatcher;
      const secondRetryDispatcher = (fetchImpl.mock.calls[1]?.[1] as RequestInit & { dispatcher?: unknown }).dispatcher;
      expect(firstRetryDispatcher).toBe(secondRetryDispatcher);

      fetchImpl.mockClear();
      await manager.addComment(connection, "100", "test comment");
      const writeInit = fetchImpl.mock.calls[0]?.[1] as RequestInit & { dispatcher?: unknown };
      expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
        "https://gateway.example.test/it/operation/jira-5/v1/rest/api/latest/issue/100/comment",
      );
      expect(new Headers(writeInit.headers).get("Ocp-Apim-Subscription-Key")).toBe(key);
      expect(writeInit.dispatcher).toBeInstanceOf(Agent);
      expect(closeAgent.mock.calls.length).toBeGreaterThanOrEqual(2);

      fetchImpl.mockRejectedValueOnce(new Error("local simulated transport failure"));
      await expect(manager.verify(connection)).rejects.toMatchObject({ code: "network" });
      expect(destroyAgent).toHaveBeenCalled();
    } finally {
      closeAgent.mockRestore();
      destroyAgent.mockRestore();
    }
  });

  it("maps Jira-host attachment metadata onto the configured APIM gateway for mTLS downloads", async () => {
    const key = "attachment-test-key";
    const pfxPath = fileURLToPath(new URL("./__fixtures__/jira-test-client.pfx", import.meta.url));
    const connection: JiraConnection = {
      ...dc,
      apiBaseUrl: "https://gateway.example.test/it/operation/jira-5/v1",
      clientCertificatePath: pfxPath,
      subscriptionHeaderName: "Ocp-Apim-Subscription-Key",
      auth: { kind: "dc-apim", secretRef: "jira:attachment:key", passphraseRef: "jira:attachment:pass" },
    };
    const secretStore = {
      getSecret: (ref: string) => (ref.endsWith(":key") ? key : "test-only-passphrase"),
    } as unknown as CredentialStore;
    let contentInit: RequestInit | undefined;
    let contentUrl: URL | undefined;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/issue/100"))
        return new Response(
          JSON.stringify({
            fields: {
              attachment: [
                {
                  id: "5",
                  filename: "a.txt",
                  size: 3,
                  mimeType: "text/plain",
                  content: "https://jira.example.com/jira/secure/attachment/5/a.txt",
                },
              ],
            },
          }),
        );
      contentUrl = url;
      contentInit = init;
      return new Response(new Uint8Array([1, 2, 3]));
    });
    const manager = new JiraManager(secretStore, fetchImpl as typeof fetch);
    const downloaded = await manager.attachmentBytes(connection, "100", "5");
    expect(fetchImpl.mock.calls.map(([input]) => String(input))).toEqual([
      "https://gateway.example.test/it/operation/jira-5/v1/rest/api/latest/issue/100?fields=attachment",
      "https://gateway.example.test/it/operation/jira-5/v1/secure/attachment/5/a.txt",
    ]);
    expect(contentUrl?.origin).toBe("https://gateway.example.test");
    expect(contentUrl?.pathname).toBe("/it/operation/jira-5/v1/secure/attachment/5/a.txt");
    expect(contentInit?.redirect).toBe("error");
    expect(new Headers(contentInit?.headers).get("Ocp-Apim-Subscription-Key")).toBe(key);
    expect((contentInit as RequestInit & { dispatcher?: unknown }).dispatcher).toBeInstanceOf(Agent);
    expect(downloaded).toMatchObject({
      fileName: "a.txt",
      mediaType: "text/plain",
      bytes: new Uint8Array([1, 2, 3]),
    });
  });

  it("uploads bounded Jira attachments using the gateway path, subscription key, and client certificate", async () => {
    const key = "upload-test-key";
    const pfxPath = fileURLToPath(new URL("./__fixtures__/jira-test-client.pfx", import.meta.url));
    const connection: JiraConnection = {
      ...dc,
      apiBaseUrl: "https://gateway.example.test/it/operation/jira-5/v1",
      clientCertificatePath: pfxPath,
      subscriptionHeaderName: "Ocp-Apim-Subscription-Key",
      auth: { kind: "dc-apim", secretRef: "jira:upload:key", passphraseRef: "jira:upload:pass" },
    };
    const secretStore = {
      getSecret: (ref: string) => (ref.endsWith(":key") ? key : "test-only-passphrase"),
    } as unknown as CredentialStore;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/it/operation/jira-5/v1/rest/api/latest/issue/ABC-1/attachments");
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("Ocp-Apim-Subscription-Key")).toBe(key);
      expect(new Headers(init?.headers).get("X-Atlassian-Token")).toBe("no-check");
      expect((init as RequestInit & { dispatcher?: unknown }).dispatcher).toBeInstanceOf(Agent);
      expect(init?.body).toBeInstanceOf(FormData);
      const file = (init?.body as unknown as FormData).get("file") as File;
      expect(file.name).toBe("report.txt");
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
      return new Response("[]");
    });
    const manager = new JiraManager(secretStore, fetchImpl as typeof fetch);
    await manager.uploadAttachment(connection, "ABC-1", "report.txt", "text/plain", new Uint8Array([1, 2, 3]));
    await expect(
      manager.uploadAttachment(connection, "ABC-1", "report.txt", "text/plain", new Uint8Array()),
    ).rejects.toThrow("between 1 byte and 10 MiB");
  });

  it("loads bounded Jira-owned favorite filters on the selected instance", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/filter/favourite"))
        return new Response(
          JSON.stringify([
            { id: "42", name: "My work" },
            { id: "../../bad", name: "bad" },
          ]),
        );
      throw new Error(`Unexpected eager filter lookup: ${url.pathname}`);
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.favoriteFilters(dc)).resolves.toEqual([{ id: "42", name: "My work" }]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it("normalizes bounded attachment metadata on issue details without forwarding content URLs", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "100",
            key: "ABC-1",
            fields: {
              summary: "Issue",
              attachment: [
                {
                  id: "5",
                  filename: "report.pdf",
                  mimeType: "application/pdf",
                  size: 321,
                  content: "https://jira.example.com/jira/secure/attachment/5/report.pdf",
                },
                { id: "../bad", filename: "ignored", size: 2 },
              ],
            },
          }),
        ),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const result = await manager.issue(dc, "ABC-1");
    expect(result.attachments).toEqual([
      { id: "5", fileName: "report.pdf", mediaType: "application/pdf", sizeBytes: 321 },
    ]);
    expect(JSON.stringify(result)).not.toContain("secure/attachment");
  });
  it("reads a warm issue once and skips the cache lookup on a forced refresh", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "jira-manager-warm-issue-read-"));
    const cache = createJiraCache(path.join(directory, "cache.sqlite"));
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ id: "100", key: "ABC-1", fields: { summary: "Issue" } })),
    );
    try {
      const readAny = vi.spyOn(cache, "readAny");
      const read = vi.spyOn(cache, "read");
      const manager = new JiraManager(credentials, fetchImpl as typeof fetch, cache);
      await manager.issue(dc, "ABC-1");
      readAny.mockClear();
      read.mockClear();
      fetchImpl.mockClear();
      await manager.issue(dc, "ABC-1");
      expect(readAny).toHaveBeenCalledTimes(1);
      expect(read).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();

      readAny.mockClear();
      await manager.issue(dc, "ABC-1", { forceRefresh: true });
      expect(readAny).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      cache.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("looks up the fallback after a failed refresh and sees an update made through the issue ID", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "jira-manager-refresh-fallback-"));
    const cache = createJiraCache(path.join(directory, "cache.sqlite"));
    let startRequest!: () => void;
    let failRequest!: (response: Response) => void;
    const started = new Promise<void>((resolve) => (startRequest = resolve));
    const pendingResponse = new Promise<Response>((resolve) => (failRequest = resolve));
    const issueResponse = (summary: string) => Response.json({ id: "100", key: "ABC-1", fields: { summary } });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(issueResponse("Original"))
      .mockImplementationOnce(() => {
        startRequest();
        return pendingResponse;
      })
      .mockResolvedValueOnce(issueResponse("Updated"));
    const manager = new JiraManager(credentials, fetchImpl, cache);
    try {
      await manager.issue(dc, "ABC-1");
      const readAny = vi.spyOn(cache, "readAny");
      const refreshByKey = manager.issue(dc, "ABC-1", { forceRefresh: true });
      await started;
      const readsWhilePending = readAny.mock.calls.length;
      await expect(manager.issue(dc, "100", { forceRefresh: true })).resolves.toMatchObject({ summary: "Updated" });
      failRequest(new Response(null, { status: 503 }));
      await expect(refreshByKey).resolves.toMatchObject({
        summary: "Updated",
        cache: { source: "cache", stale: true, refreshError: { code: "network" } },
      });
      expect(readsWhilePending).toBe(0);
      expect(readAny).toHaveBeenCalledTimes(1);
    } finally {
      cache.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reconciles a timed-out comment by bounded paginated body hash and actual author", async () => {
    const first = Array.from({ length: 100 }, (_, index) => ({
      id: String(index),
      created: "2026-10-23T11:00:00.000Z",
      author: { name: "alice" },
      body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "other" }] }] },
    }));
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/jira/rest/api/2/issue/100/comment");
      if (url.searchParams.get("startAt") === "0")
        return new Response(JSON.stringify({ startAt: 0, total: 101, comments: first }));
      return new Response(
        JSON.stringify({
          startAt: 100,
          total: 101,
          comments: [
            {
              id: "101",
              created: "2026-10-23T11:01:00.000Z",
              author: { name: "alice" },
              body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Posted" }] }] },
            },
          ],
        }),
      );
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(
      manager.reconcileCommentWrite(dc, "100", {
        fingerprint: jiraWriteTextFingerprint("Posted"),
        actor: { kind: "data-center", name: "alice" },
        submittedAt: Date.parse("2026-10-23T11:00:30.000Z"),
      }),
    ).resolves.toBe("applied");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not report comment absence when bounded reconciliation pages are incomplete", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ total: 1000, comments: Array.from({ length: 100 }, (_, id) => ({ id, body: "no match" })) }),
        ),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(
      manager.reconcileCommentWrite(dc, "100", {
        fingerprint: jiraWriteTextFingerprint("not present"),
        submittedAt: Date.now(),
      }),
    ).resolves.toBe("unknown");
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it("reconciles worklogs by exact fingerprint and returns exact remote-link globalId presence", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/worklog"))
        return new Response(
          JSON.stringify({
            total: 1,
            startAt: 0,
            worklogs: [
              {
                created: "2026-10-23T11:00:00.000Z",
                started: "2026-10-23T10:00:00.000Z",
                timeSpentSeconds: 600,
                author: { name: "alice" },
                comment: "Checked the deployment",
              },
            ],
          }),
        );
      expect(url.searchParams.get("globalId")).toBe("https://github.com/org/repo/pull/1");
      return new Response(JSON.stringify([{ id: "8", globalId: "https://github.com/org/repo/pull/1" }]));
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const submittedAt = Date.parse("2026-10-23T11:00:30.000Z");
    await expect(
      manager.reconcileWorklogWrite(dc, "100", {
        fingerprint: "worklog-fingerprint",
        submittedAt,
        actor: { kind: "data-center", name: "alice" },
        seconds: 600,
        started: "2026-10-23T10:00:00.000Z",
        commentHash: jiraWriteTextFingerprint("Checked the deployment"),
      }),
    ).resolves.toBe("applied");
    await expect(manager.hasRemoteLink(dc, "100", "https://github.com/org/repo/pull/1")).resolves.toBe(true);
  });

  it("uses the DC context path, bearer PAT, and normalizes stable issue identity", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(new URL(String(input)).pathname).toBe("/jira/rest/api/2/issue/10001");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret-pat");
      return new Response(
        JSON.stringify({
          id: "10001",
          key: "OPS-2",
          fields: {
            summary: "Fix",
            status: { name: "Open" },
            issuetype: { name: "Task" },
            project: { key: "OPS" },
            updated: "2026-10-23T00:00:00.000Z",
          },
        }),
      );
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const issue = await manager.issue(dc, "10001");
    expect(issue.ref).toEqual({ provider: "jira", connectionId: "jira-a", issueId: "10001", issueKey: "OPS-2" });
    expect(issue.url).toBe("https://jira.example.com/browse/OPS-2");
  });

  it("preserves the Data Center context path in the browser issue URL", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ id: "1", key: "OPS-1", fields: {} })));
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const issue = await manager.issue({ ...dc, webUrl: "https://jira.example.com/jira" }, "1");
    expect(issue.url).toBe("https://jira.example.com/jira/browse/OPS-1");
  });

  it("normalizes ADF and Data Center wiki descriptions to bounded plain text", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "1",
            key: "OPS-1",
            fields: {
              summary: "Safe",
              status: { name: "Open" },
              issuetype: { name: "Task" },
              project: { key: "OPS" },
              updated: "2026-10-23T00:00:00Z",
              description: {
                type: "doc",
                content: [
                  { type: "heading", content: [{ type: "text", text: "Title" }] },
                  { type: "paragraph", content: [{ type: "text", text: "ADF body" }] },
                  {
                    type: "paragraph",
                    content: [
                      { type: "text", text: `h2. Wiki\n*bold* [link|https://example.invalid]\n${"x".repeat(40_000)}` },
                    ],
                  },
                ],
              },
            },
          }),
        ),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const issue = await manager.issue(dc, "1");
    expect(issue.description).toContain("Title");
    expect(issue.description).toContain("ADF body");
    expect(issue.description).toContain("Wiki");
    expect(issue.description).toContain("bold link");
    expect(issue.description!.length).toBeLessThanOrEqual(32_000);
    expect(issue.description).not.toContain("*bold*");
    expect(issue.description).not.toContain("https://example.invalid");
    expect(issue.descriptionMarkdown).toContain("# Title");
    expect(issue.descriptionMarkdown).toContain("\\*bold\\*");
    expect(issue.descriptionMarkdown).toContain("\\[link\\|https://example\\.invalid\\]");
  });

  it("asks Jira for rendered HTML and bounds it", async () => {
    const urls: string[] = [];
    const big = `<p>${"x".repeat(200_001)}</p>`;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      urls.push(`${url.pathname}${url.search}`);
      if (url.pathname.endsWith("/comment"))
        return new Response(
          JSON.stringify({
            comments: [
              { id: "1", author: { displayName: "A" }, body: "raw", renderedBody: "<p><b>raw</b></p>" },
              { id: "2", author: { displayName: "B" }, body: "raw2", renderedBody: big },
            ],
          }),
        );
      return new Response(
        JSON.stringify({
          id: "1",
          key: "OPS-1",
          fields: { description: "*d*" },
          renderedFields: { description: "<p><b>d</b></p>" },
        }),
      );
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const issue = await manager.issue(dc, "1");
    expect(urls[0]).toContain("expand=renderedFields");
    expect(issue.descriptionHtml).toBe("<p><b>d</b></p>");
    expect(issue.description).toBe("d");
    const comments = await manager.comments(dc, "1");
    expect(urls[1]).toContain("expand=renderedBody");
    expect(comments[0]?.bodyHtml).toBe("<p><b>raw</b></p>");
    expect(comments[1]?.bodyHtml).toBeUndefined();
    expect(comments[1]?.body).toBe("raw2");
  });

  it("pages through every comment and keeps the newest ones of a thread longer than the cap", async () => {
    const urls: string[] = [];
    const makeFetch = (total: number) =>
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        urls.push(`${url.pathname}${url.search}`);
        const startAt = Number(url.searchParams.get("startAt") || 0);
        const maxResults = Number(url.searchParams.get("maxResults") || 0);
        const comments = Array.from({ length: Math.max(0, Math.min(maxResults, total - startAt)) }, (_, index) => ({
          id: String(startAt + index + 1),
          author: { displayName: "A" },
          body: `c${startAt + index + 1}`,
        }));
        return new Response(JSON.stringify({ comments, total, startAt, maxResults }));
      });

    const small = new JiraManager(credentials, makeFetch(250) as typeof fetch);
    const all = await small.commentsWithTotal(dc, "1");
    expect(all.comments).toHaveLength(250);
    expect(all.comments[0]?.id).toBe("1");
    expect(all.comments[249]?.id).toBe("250");
    expect(all).toMatchObject({ total: 250, truncated: false });

    urls.length = 0;
    const large = new JiraManager(credentials, makeFetch(1234) as typeof fetch);
    const cut = await large.commentsWithTotal(dc, "1");
    expect(cut.comments).toHaveLength(1000);
    expect(cut.comments[0]?.id).toBe("235");
    expect(cut.comments[999]?.id).toBe("1234");
    expect(cut).toMatchObject({ total: 1234, truncated: true });
    expect(urls.length).toBeLessThanOrEqual(12);
    expect((await large.comments(dc, "1"))[0]?.id).toBe("235");
  });

  it("refuses non-image attachments when only images are wanted", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            fields: {
              attachment: [{ id: "5", filename: "a.txt", size: 3, mimeType: "text/plain", content: "" }],
            },
          }),
        ),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.attachmentBytes(dc, "100", "5", { imageOnly: true })).rejects.toThrow("not an image");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(manager.attachmentBytes(dc, "100", "6", { imageOnly: true })).rejects.toThrow("not found");
  });

  it("keeps wiki emphasis characters inside links and words of the plain-text description", async () => {
    const url = "https://app.example.test/search?ftq=primary_user_set&ft=SYSTEM_CALL_REQUEST&q=a+b+c&r=x~y~z";
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "1",
            key: "OPS-1",
            fields: { description: `Link: ${url} and snake_case_name, but *bold* and _italic_ lose their marks.` },
          }),
        ),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const issue = await manager.issue(dc, "1");
    expect(issue.description).toContain(url);
    expect(issue.description).toContain("snake_case_name");
    expect(issue.description).toContain("but bold and italic lose");
  });

  it("preserves ADF semantic blocks as bounded safe Markdown", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "1",
            key: "OPS-1",
            fields: {
              summary: "Safe",
              description: {
                type: "doc",
                content: [
                  { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Plan" }] },
                  {
                    type: "bulletList",
                    content: [
                      {
                        type: "listItem",
                        content: [
                          {
                            type: "paragraph",
                            content: [{ type: "text", text: "first", marks: [{ type: "strong" }] }],
                          },
                        ],
                      },
                    ],
                  },
                  { type: "blockquote", content: [{ type: "paragraph", content: [{ type: "text", text: "quoted" }] }] },
                  { type: "codeBlock", content: [{ type: "text", text: "const x = 1" }] },
                  {
                    type: "table",
                    content: [
                      {
                        type: "tableRow",
                        content: [
                          { type: "tableHeader", content: [{ type: "text", text: "Name" }] },
                          { type: "tableCell", content: [{ type: "text", text: "Value" }] },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          }),
        ),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const issue = await manager.issue(dc, "1");
    expect(issue.descriptionMarkdown).toContain("## Plan");
    expect(issue.descriptionMarkdown).toContain("- **first**");
    expect(issue.descriptionMarkdown).toContain("> quoted");
    expect(issue.descriptionMarkdown).toContain("```\nconst x = 1\n```");
    expect(issue.descriptionMarkdown).toContain("| Name | Value |");
    expect(issue.descriptionMarkdown).toContain("| --- | --- |");
  });

  it("does not interpret HTML, image syntax, or unsafe ADF links as active Markdown", async () => {
    const html = "<p>literal <strong>content</strong></p> ![remote](https://tracker.invalid/pixel.png)";
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ id: "1", key: "OPS-1", fields: { description: html } })),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const issue = await manager.issue(dc, "1");
    expect(issue.descriptionMarkdown).toBeUndefined();
    expect(issue.description).toContain("literal content");
  });

  it("retains ADF attributes-only descriptions without requiring plain text content", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "1",
            key: "OPS-1",
            fields: {
              description: {
                type: "doc",
                content: [
                  {
                    type: "paragraph",
                    content: [
                      { type: "mention", attrs: { text: "@Alice" } },
                      { type: "inlineCard", attrs: { url: "https://example.com/runbook" } },
                    ],
                  },
                  { type: "mediaSingle", content: [{ type: "media" }] },
                ],
              },
            },
          }),
        ),
    );
    const issue = await new JiraManager(credentials, fetchImpl as typeof fetch).issue(dc, "1");
    expect(issue.descriptionMarkdown).toContain("@Alice");
    expect(issue.descriptionMarkdown).toContain("https://example.com/runbook");
    expect(issue.descriptionMarkdown).toContain("\\[Attachment\\]");
  });

  it("renders wiki panels, mentions, code macros, and links as readable text", async () => {
    const description =
      "{panel:title=Status note|borderColor=#9eb6d4}Posted by the Acme technical account on behalf of [~JDOE1]{panel}\n" +
      '{code:java}\n  const token_value = { foo: "<T>", star: "*" };  \n{code}\n' +
      "{noformat}\n  literal {x}_y <tag> *bold*\n{noformat}\n" +
      "See [the runbook|https://docs.example.invalid/runbook].";
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "91868",
            key: "ABC-91868",
            fields: { summary: "Readable macros", status: { name: "Open" }, description },
          }),
        ),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);

    const issue = await manager.issue(dc, "ABC-91868");

    expect(issue.description).toContain("Status note");
    expect(issue.description).toContain("Posted by the Acme technical account on behalf of @JDOE1");
    expect(issue.description).toContain('  const token_value = { foo: "<T>", star: "*" };  ');
    expect(issue.description).toContain("  literal {x}_y <tag> *bold*");
    expect(issue.description).not.toContain("```");
    expect(issue.description).toContain("the runbook");
    expect(issue.description).not.toMatch(/panel(?::|\})|\{code(?::|\})/i);
  });

  it("preserves ADF codeBlock text through plain-text normalization", async () => {
    const code = "  if (has_value) {\n  const x: Box<T> = left * right * scale;\n}  ";
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "91869",
            key: "ABC-91869",
            fields: {
              summary: "ADF code block",
              description: { type: "doc", content: [{ type: "codeBlock", content: [{ type: "text", text: code }] }] },
            },
          }),
        ),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);

    const issue = await manager.issue(dc, "ABC-91869");

    expect(issue.description).toContain(code);
  });

  it("preserves edge spaces in a root-level wiki code macro", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "91871",
            key: "ABC-91871",
            fields: { summary: "Wiki code edges", description: "{code}  x  {code}" },
          }),
        ),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);

    const issue = await manager.issue(dc, "ABC-91871");

    expect(issue.description).toBe("  x  ");
  });

  it("keeps surrounding prose when malformed or unmatched wiki code macros occur", async () => {
    const description = "keep before {codec} keep after {code}  x  {code} tail {code}unterminated";
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "91872",
            key: "ABC-91872",
            fields: { summary: "Malformed wiki code", description },
          }),
        ),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);

    const issue = await manager.issue(dc, "ABC-91872");

    expect(issue.description).toContain("keep before codec keep after");
    expect(issue.description).toContain("  x  ");
    expect(issue.description).toContain("tail codeunterminated");
  });

  it("keeps ADF codeBlock output within the description character budget", async () => {
    const code = "x".repeat(32_000);
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "91870",
            key: "ABC-91870",
            fields: {
              summary: "Bounded ADF code block",
              description: { type: "doc", content: [{ type: "codeBlock", content: [{ type: "text", text: code }] }] },
            },
          }),
        ),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);

    const issue = await manager.issue(dc, "ABC-91870");

    expect(issue.description).toHaveLength(32_000);
  });

  it("decodes Jira HTML entities and preserves compact paragraph, link, and list structure", async () => {
    const html =
      '<p>Powerpass&nbsp;request:&nbsp;<a href="https://jira.example.com/browse/OPS-4">OPS-4</a>&nbsp;</p>' +
      "<p>&nbsp;</p><p>Second&#32;paragraph &#x2014; readable &amp; safe.</p>" +
      "<ul><li>First item</li><li>Second item</li></ul>" +
      "<p>&lt;script&gt;not executable&lt;/script&gt;</p>";
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "1",
            key: "OPS-1",
            fields: {
              summary: "Safe",
              status: { name: "Open" },
              issuetype: { name: "Task" },
              project: { key: "OPS" },
              description: html,
            },
          }),
        ),
    );
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const issue = await manager.issue(dc, "1");

    expect(issue.description).toBe(
      "Powerpass request: OPS-4 (https://jira.example.com/browse/OPS-4)\n\n" +
        "Second paragraph — readable & safe.\n- First item\n- Second item\n\n" +
        "<script>not executable</script>",
    );
  });

  it("pins Cloud paths to the validated cloudId prefix", async () => {
    const cloud = {
      ...dc,
      deployment: "cloud" as const,
      webUrl: "https://team.atlassian.net",
      apiBaseUrl: "",
      cloudId: "tenant-42",
      auth: { kind: "cloud-api-token" as const, secretRef: "jira:cloud:token", email: "me@example.com" },
    };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://api.atlassian.com");
      expect(url.pathname).toBe("/ex/jira/tenant-42/rest/api/3/myself");
      expect(new Headers(init?.headers).get("authorization")).toBe(basicAuth("me@example.com", "secret-pat"));
      return new Response(JSON.stringify({ accountId: "acct", displayName: "Alex" }));
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    await expect(manager.verify(cloud)).resolves.toMatchObject({ identity: { kind: "cloud", accountId: "acct" } });
  });

  it("rejects redirects and insecure remote API roots", async () => {
    const manager = new JiraManager(credentials, vi.fn() as typeof fetch);
    await expect(manager.issue({ ...dc, apiBaseUrl: "http://jira.example.com" }, "OPS-2")).rejects.toThrow("HTTPS");
  });

  it("returns bounded Cloud nextPageToken and Data Center startAt cursors with truncation flags", async () => {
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
    const cloud: JiraConnection = {
      ...dc,
      deployment: "cloud",
      webUrl: "https://team.atlassian.net",
      apiBaseUrl: "",
      cloudId: "tenant-42",
      auth: { kind: "cloud-api-token", secretRef: "jira:cloud:token", email: "me@example.com" },
    };
    const cloudFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/ex/jira/tenant-42/rest/api/3/search/jql");
      if (url.searchParams.has("nextPageToken")) expect(url.searchParams.get("nextPageToken")).toBe("opaque-next");
      return new Response(JSON.stringify({ issues: [issue], nextPageToken: "opaque-next", isLast: false }));
    });
    const cloudManager = new JiraManager(credentials, cloudFetch as typeof fetch);
    const first = await cloudManager.searchPage(cloud, "project = OPS", 1);
    expect(first).toMatchObject({ hasMore: true, truncated: true, nextCursor: "opaque-next" });
    await cloudManager.searchPage(cloud, "project = OPS", 1, first.nextCursor);

    const dcFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/jira/rest/api/2/search");
      expect(url.searchParams.get("startAt")).toBe("1");
      return new Response(JSON.stringify({ startAt: 1, total: 4, issues: [issue] }));
    });
    const dcManager = new JiraManager(credentials, dcFetch as typeof fetch);
    await expect(dcManager.searchPage(dc, "project = OPS", 1, "1")).resolves.toMatchObject({
      hasMore: true,
      truncated: true,
      nextCursor: "2",
    });
  });

  it("paginates board issue pages and emits typed columns and capabilities", async () => {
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
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/board/9/configuration"))
        return new Response(
          JSON.stringify({ columnConfig: { columns: [{ name: "To Do", statuses: [{ id: "1", name: "Open" }] }] } }),
        );
      expect(["0", "1"]).toContain(url.searchParams.get("startAt"));
      const startAt = Number(url.searchParams.get("startAt"));
      return new Response(JSON.stringify({ issues: [issue], total: 18, startAt }));
    });
    const manager = new JiraManager(credentials, fetchImpl as typeof fetch);
    const first = await manager.boardView(dc, 9, "issues");
    expect(first).toMatchObject({
      hasMore: true,
      nextCursor: "1",
      truncated: true,
      capabilities: { issues: "available" },
      columns: [{ name: "To Do", statuses: [{ id: "1", name: "Open" }] }],
    });
    await manager.boardView(dc, 9, "issues", first.nextCursor);
    expect(fetchImpl.mock.calls.some(([input]) => new URL(String(input)).searchParams.get("startAt") === "1")).toBe(
      true,
    );
  });
});
