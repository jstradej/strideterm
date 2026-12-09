import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createGitHubIssueCache, type GitHubIssueCache } from "./github-issue-cache.js";
import { createGitHubIssueReads } from "./github-issue-reads.js";
import { GitHubHttpError } from "./github-api.js";
import { createGitHubHandlers } from "./runtime-github-handlers.js";

const roots: string[] = [];
const caches: GitHubIssueCache[] = [];
let clock = 5_000_000;

afterEach(async () => {
  for (const cache of caches.splice(0)) cache.close();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function setup(initial: { token?: string; connection?: Record<string, unknown> } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-github-issue-handlers-"));
  roots.push(root);
  const cache = createGitHubIssueCache(path.join(root, "github-issue-cache.sqlite"), { now: () => clock });
  caches.push(cache);
  const githubIssueReads = createGitHubIssueReads(cache);
  const state = {
    token: initial.token ?? "token-one",
    connection: {
      id: "gh",
      profileId: "p1",
      hostUrl: "https://github.com",
      tokenRef: "ref",
      repositoryFilters: ["acme/widgets"],
      projects: [
        {
          projectId: "project",
          viewId: "view",
          accountId: "account",
          url: "https://github.com/orgs/acme/projects/1/views/2",
        },
      ],
      ...initial.connection,
    } as Record<string, unknown>,
  };
  const issue = (title: string) => ({ id: "1", number: 42, title, repository: "acme/widgets", state: "open" });
  const searchIssues = vi.fn(async (_connection: unknown, _token: unknown, request: Record<string, unknown>) => {
    return { issues: [issue(`found ${String(request.query)}`)], exact: false, partial: false };
  });
  const updateIssue = vi.fn(async () => ({ state: "confirmed", issue: issue("edited") }));
  const createIssue = vi.fn(async () => ({ state: "confirmed", issue: issue("created") }));
  const setIssueStatus = vi.fn(async () => ({ state: "confirmed", issue: issue("status") }));
  const listIssueFilterOptions = vi.fn(async () => ({ labels: ["bug"], milestones: [], users: [] }) as object);
  const setProjectCardField = vi.fn(async () => ({ state: "confirmed", optionId: "done" }));
  const handlers = createGitHubHandlers({
    github: {
      searchIssues,
      recordAuthenticationFailure: vi.fn(async () => undefined),
      updateIssue,
      createIssue,
      setIssueStatus,
      listIssueFilterOptions,
      setProjectCardField,
    },
    githubIssueReads,
    getState: () => ({ workspaces: [], settings: { integrations: { github: { connections: [state.connection] } } } }),
    store: { mutate: async () => undefined },
    broadcastState: vi.fn(),
    getViewerProfileId: () => "p1",
    getGitHubConnections: () => [state.connection],
    credentialStore: { getSecret: () => state.token },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  return {
    handlers,
    cache,
    state,
    searchIssues,
    updateIssue,
    createIssue,
    setIssueStatus,
    listIssueFilterOptions,
  };
}

const search = { connectionId: "gh", query: "login" };
const detail = { connectionId: "gh", query: "acme/widgets#42", includeBody: true, lean: "read" as const };

describe("GitHub issue search cache", () => {
  test("serves a fresh stored page without asking GitHub and says where it came from", async () => {
    const { handlers, searchIssues } = await setup();
    const first = await handlers.searchGitHubIssues(search);
    const second = await handlers.searchGitHubIssues({ ...search });
    expect(searchIssues).toHaveBeenCalledTimes(1);
    expect(first.cache?.source).toBe("network");
    expect(second).toMatchObject({ issues: first.issues, cache: { source: "cache", stale: false } });
  });

  test("keeps pages of different requests apart and ignores field order", async () => {
    const { handlers, searchIssues } = await setup();
    await handlers.searchGitHubIssues({ ...search, state: "open" });
    await handlers.searchGitHubIssues({ ...search, state: "closed" });
    await handlers.searchGitHubIssues({ ...search, page: 2 });
    expect(searchIssues).toHaveBeenCalledTimes(3);
    await handlers.searchGitHubIssues({ state: "open", query: "login", connectionId: "gh" });
    expect(searchIssues).toHaveBeenCalledTimes(3);
  });

  test("expires a page after two minutes and the detail after one", async () => {
    const { handlers, searchIssues } = await setup();
    await handlers.searchGitHubIssues(search);
    await handlers.searchGitHubIssues(detail);
    clock += 61_000;
    await handlers.searchGitHubIssues(search);
    expect(searchIssues).toHaveBeenCalledTimes(2);
    await handlers.searchGitHubIssues(detail);
    expect(searchIssues).toHaveBeenCalledTimes(3);
    clock += 61_000;
    await handlers.searchGitHubIssues(search);
    expect(searchIssues).toHaveBeenCalledTimes(4);
  });

  test("cacheOnly answers a stale page, reports a miss without asking GitHub, and forceRefresh asks again", async () => {
    const { handlers, searchIssues } = await setup();
    expect(await handlers.searchGitHubIssues({ ...search, cacheOnly: true })).toMatchObject({
      cacheMiss: true,
      issues: [],
    });
    expect(searchIssues).not.toHaveBeenCalled();
    await handlers.searchGitHubIssues(search);
    clock += 121_000;
    expect(await handlers.searchGitHubIssues({ ...search, cacheOnly: true })).toMatchObject({
      cache: { source: "cache", stale: true },
    });
    expect(searchIssues).toHaveBeenCalledTimes(1);
    await handlers.searchGitHubIssues({ ...search, forceRefresh: true });
    expect(searchIssues).toHaveBeenCalledTimes(2);
  });

  test("a changed token or connection setting never reads another identity's entries", async () => {
    const { handlers, state, searchIssues } = await setup();
    await handlers.searchGitHubIssues(search);
    state.token = "token-two";
    await handlers.searchGitHubIssues(search);
    expect(searchIssues).toHaveBeenCalledTimes(2);
    expect(await handlers.searchGitHubIssues({ ...search, cacheOnly: true })).toMatchObject({
      cache: { source: "cache" },
    });
    state.connection.repositoryFilters = ["acme/other"];
    expect(await handlers.searchGitHubIssues({ ...search, cacheOnly: true })).toMatchObject({ cacheMiss: true });
    state.connection.repositoryFilters = ["acme/widgets"];
    state.token = "token-one";
    expect(await handlers.searchGitHubIssues({ ...search, cacheOnly: true })).toMatchObject({
      cache: { source: "cache" },
    });
  });

  test("keeps no token in the stored entries", async () => {
    const { handlers } = await setup({ token: "secret-token-value" });
    await handlers.searchGitHubIssues(search);
    await handlers.searchGitHubIssues(detail);
    // The database and its WAL sidecar both.
    const root = roots[0]!;
    const files = await fs.readdir(root);
    expect(files.length).toBeGreaterThan(0);
    for (const name of files)
      expect((await fs.readFile(path.join(root, name))).includes("secret-token-value")).toBe(false);
  });

  test("shares one request between concurrent identical reads", async () => {
    const { handlers, searchIssues } = await setup();
    await Promise.all([handlers.searchGitHubIssues(search), handlers.searchGitHubIssues(search)]);
    expect(searchIssues).toHaveBeenCalledTimes(1);
  });

  test("an agent's write-guard read is never served from or stored in the cache", async () => {
    const { handlers, searchIssues } = await setup();
    const guard = { connectionId: "gh", query: "acme/widgets#42", includeBody: true, lean: "write" as const };
    await handlers.searchGitHubIssues(guard);
    await handlers.searchGitHubIssues(guard);
    expect(searchIssues).toHaveBeenCalledTimes(2);
    expect(await handlers.searchGitHubIssues({ ...guard, lean: "read", cacheOnly: true })).toMatchObject({
      cacheMiss: true,
    });
  });
});

describe("GitHub issue results that are not kept", () => {
  const full = { connectionId: "gh", query: "acme/widgets#42", includeBody: true };

  test("a detail with a part that could not be read is answered but not stored", async () => {
    const { handlers, searchIssues } = await setup();
    searchIssues.mockImplementationOnce(async (_c, _t, request) => {
      (request.markUncacheable as () => void)();
      return { issues: [], exact: true, partial: false };
    });
    await handlers.searchGitHubIssues(full);
    expect(await handlers.searchGitHubIssues({ ...full, cacheOnly: true })).toMatchObject({ cacheMiss: true });
    await handlers.searchGitHubIssues(full);
    await handlers.searchGitHubIssues(full);
    expect(searchIssues).toHaveBeenCalledTimes(2);
  });

  test("an incomplete search page is answered but not stored", async () => {
    const { handlers, searchIssues } = await setup();
    searchIssues.mockImplementationOnce(async (_c, _t, request) => {
      (request.markUncacheable as () => void)();
      return { issues: [], exact: false, partial: true };
    });
    await handlers.searchGitHubIssues(search);
    expect(await handlers.searchGitHubIssues({ ...search, cacheOnly: true })).toMatchObject({ cacheMiss: true });
  });
});

describe("GitHub issue cache and a rejected token", () => {
  test("a 401 forgets what is stored for the connection", async () => {
    const { handlers, searchIssues, state } = await setup();
    await handlers.searchGitHubIssues(search);
    expect(await handlers.searchGitHubIssues({ ...search, cacheOnly: true })).toMatchObject({
      cache: { source: "cache" },
    });
    searchIssues.mockRejectedValueOnce(new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials"));
    await expect(handlers.searchGitHubIssues({ ...search, forceRefresh: true })).rejects.toThrow("(401)");
    expect(await handlers.searchGitHubIssues({ ...search, cacheOnly: true })).toMatchObject({ cacheMiss: true });
    expect(state.token).toBe("token-one");
  });

  test("a 403 does not", async () => {
    const { handlers, searchIssues } = await setup();
    await handlers.searchGitHubIssues(search);
    searchIssues.mockRejectedValueOnce(new GitHubHttpError(new Response(null, { status: 403 }), "Forbidden"));
    await expect(handlers.searchGitHubIssues({ ...search, forceRefresh: true })).rejects.toThrow("(403)");
    expect(await handlers.searchGitHubIssues({ ...search, cacheOnly: true })).toMatchObject({
      cache: { source: "cache" },
    });
  });
});

describe("GitHub issue writes", () => {
  const edit = {
    action: "edit",
    connectionId: "gh",
    repository: "acme/widgets",
    number: 42,
    issueId: "1",
    expectedUpdatedAt: "2026-01-01T00:00:00Z",
    title: { expected: "a", value: "b" },
  };

  test.each([
    ["update", (h: Awaited<ReturnType<typeof setup>>["handlers"]) => h.updateGitHubIssue(edit as never)],
    [
      "status",
      (h: Awaited<ReturnType<typeof setup>>["handlers"]) =>
        h.setGitHubIssueStatus({
          connectionId: "gh",
          repository: "acme/widgets",
          number: 42,
          issueId: "1",
          expectedUpdatedAt: "2026-01-01T00:00:00Z",
          statusId: "s",
        } as never),
    ],
    [
      "create",
      (h: Awaited<ReturnType<typeof setup>>["handlers"]) =>
        h.createGitHubIssue({ connectionId: "gh", repository: "acme/widgets", title: "t", body: "b" } as never),
    ],
    [
      "project card field",
      (h: Awaited<ReturnType<typeof setup>>["handlers"]) =>
        h.setGitHubProjectCardField({
          connectionId: "gh",
          projectId: "project",
          viewId: "view",
          itemId: "card",
          fieldId: "status",
          fieldName: "Status",
          expectedOptionId: "open",
          expectedOptionName: "Open",
          targetOptionId: "done",
          targetOptionName: "Done",
        }),
    ],
  ])("%s drops the stored pages and details but keeps the filter options", async (_name, write) => {
    const { handlers, searchIssues, listIssueFilterOptions } = await setup();
    await handlers.searchGitHubIssues(search);
    await handlers.searchGitHubIssues(detail);
    await handlers.githubIssueFilterOptions({ connectionId: "gh" });
    await write(handlers);
    await handlers.searchGitHubIssues(search);
    await handlers.searchGitHubIssues(detail);
    await handlers.githubIssueFilterOptions({ connectionId: "gh" });
    expect(searchIssues).toHaveBeenCalledTimes(4);
    expect(listIssueFilterOptions).toHaveBeenCalledTimes(1);
  });

  test("a failed write still drops them, because it may have been applied", async () => {
    const { handlers, searchIssues, updateIssue } = await setup();
    await handlers.searchGitHubIssues(search);
    updateIssue.mockRejectedValueOnce(new Error("timeout"));
    await expect(handlers.updateGitHubIssue(edit as never)).rejects.toThrow("timeout");
    await handlers.searchGitHubIssues(search);
    expect(searchIssues).toHaveBeenCalledTimes(2);
  });

  test("a read that began before the write cannot store its older result", async () => {
    const { handlers, searchIssues } = await setup();
    let release!: () => void;
    searchIssues.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ issues: [], exact: false, partial: false });
        }) as never,
    );
    const slow = handlers.searchGitHubIssues(search);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await handlers.updateGitHubIssue(edit as never);
    release();
    await slow;
    expect(await handlers.searchGitHubIssues({ ...search, cacheOnly: true })).toMatchObject({ cacheMiss: true });
  });
});

describe("GitHub issue filter options cache", () => {
  test("keeps the options for five minutes per repository set (case-insensitively) and does not keep a partial answer", async () => {
    const { handlers, listIssueFilterOptions } = await setup();
    await handlers.githubIssueFilterOptions({ connectionId: "gh" });
    await handlers.githubIssueFilterOptions({ connectionId: "gh" });
    expect(listIssueFilterOptions).toHaveBeenCalledTimes(1);
    // The configured repository is the same set as naming it.
    await handlers.githubIssueFilterOptions({ connectionId: "gh", repository: "Acme/Widgets" });
    expect(listIssueFilterOptions).toHaveBeenCalledTimes(1);
    clock += 301_000;
    await handlers.githubIssueFilterOptions({ connectionId: "gh" });
    expect(listIssueFilterOptions).toHaveBeenCalledTimes(2);

    listIssueFilterOptions.mockResolvedValueOnce({ labels: [], milestones: [], users: [], partial: true });
    clock += 301_000;
    expect(await handlers.githubIssueFilterOptions({ connectionId: "gh" })).toMatchObject({ partial: true });
    expect(await handlers.githubIssueFilterOptions({ connectionId: "gh" })).not.toHaveProperty("partial");
    expect(listIssueFilterOptions).toHaveBeenCalledTimes(4);
  });
});
