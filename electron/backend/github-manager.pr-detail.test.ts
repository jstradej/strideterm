import { GitHubHttpError } from "./github-http-error.js";
import type { createGitHubApi } from "./github-api.js";
import { buildGitHubReviewAnchor, normalizeGitHubPatchFile, type GitHubDiffSnapshot } from "./github-review-anchor.js";
import { describe, expect, test, vi } from "vitest";
import { createPullRequestKey } from "./github-manager.js";
import {
  defaultPr,
  createManager,
  searchItem,
  connection,
  jsonOk,
  parserPatch,
} from "../../test/helpers/github-manager-harness.js";

describe("GitHubManager check-run aggregation", () => {
  test("marks a PR detail's checks incomplete when commit statuses fail", async () => {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42, { head: { sha: "sha-42", ref: "feature" } });
    const { manager } = createManager({
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    vi.spyOn(api, "getCombinedStatus").mockRejectedValue(new Error("Incomplete commit status list"));
    await expect(manager.ensurePullRequestDetail(prKey, { force: true })).resolves.toMatchObject({
      checks: { incomplete: true, items: [] },
    });
  });

  test("a detail load that finishes after mark-seen keeps the PR seen", async () => {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42, { head: { sha: "sha-42", ref: "feature" } });
    const { manager } = createManager({
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
    const synced = manager.getSnapshot();
    manager.setSnapshot({
      ...synced,
      pullRequests: {
        ...synced.pullRequests,
        [prKey]: {
          ...synced.pullRequests[prKey],
          hasAttention: true,
          attentionReason: "New comments",
          newCommentsCount: 3,
        },
      },
    } as never);
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const listCheckRuns = api.listCheckRuns.bind(api);
    vi.spyOn(api, "listCheckRuns").mockImplementation(async (...args) => {
      await held;
      return listCheckRuns(...args);
    });

    const detail = manager.ensurePullRequestDetail(prKey, { force: true });
    await vi.waitFor(() => expect(api.listCheckRuns).toHaveBeenCalled());
    await manager.markPullRequestSeen(prKey);
    release();

    await expect(detail).resolves.toMatchObject({ hasAttention: false, newCommentsCount: 0 });
    expect(manager.getSnapshot().pullRequests[prKey]).toMatchObject({
      hasAttention: false,
      newCommentsCount: 0,
      checks: expect.any(Object),
    });
  });

  test("ensurePullRequestDetail's check aggregation matches buildCheckSummary for neutral/startup_failure conclusions", async () => {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42, { head: { sha: "sha-42", ref: "feature" } });
    const { manager } = createManager({
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: pr },
        checkRunsByRef: {
          "sha-42": [
            { id: 1, name: "lint", conclusion: "neutral", check_suite: { id: 501 } },
            { id: 2, name: "build", conclusion: "startup_failure", check_suite: { id: 502 } },
          ],
        },
      },
    });

    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion cast on untyped manager result
    const detail = (await manager.ensurePullRequestDetail(prKey, { workspaces: [] })) as any;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const lintItem = detail.checks.items.find((i: any) => i.name === "lint");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const buildItem = detail.checks.items.find((i: any) => i.name === "build");

    // neutral maps to "succeeded" per buildCheckSummary/normalizeCheckState.
    expect(lintItem.state).toBe("succeeded");
    expect(lintItem.stateLabel).toBe("neutral");
    // checkSuiteId is only present on buildCheckSummary's output, not the old
    // inline copy — proves the manager now delegates instead of reimplementing.
    expect(lintItem.checkSuiteId).toBe(501);

    // startup_failure previously fell through to "unknown" in the inline
    // copy; buildCheckSummary maps it to "failed".
    expect(buildItem.state).toBe("failed");
    expect(buildItem.checkSuiteId).toBe(502);

    expect(detail.checks.failedCount).toBe(1);
    expect(detail.checks.passedCount).toBe(1);
  });
});

test.each(["detail", "checks", "history", "files", "check runs", "merge base"])(
  "clears cached review data after a 401 while reading %s",
  async (view) => {
    const request = {
      prKey: createPullRequestKey("gh-main", "acme", "web", 42),
      accountId: "7",
      repositoryId: "501",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      previousHeadSha: "c".repeat(40),
    };
    const pr = defaultPr("acme", "web", 42, { head: { sha: request.headSha, ref: "feature" } });
    pr.base.sha = request.baseSha;
    const { manager, reviewStore } = createManager({
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection] });
    const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
    if (view === "files") manager.api.listPullRequestFiles = vi.fn().mockRejectedValue(denied);
    else if (view === "check runs") manager.api.listCheckRuns = vi.fn().mockRejectedValue(denied);
    else if (view === "merge base") manager.api.getReviewHistory = vi.fn().mockRejectedValue(denied);
    else manager.api.getPullRequest = vi.fn().mockRejectedValue(denied);

    if (view === "history") {
      await expect(manager.getReviewHistory(request)).resolves.toEqual({ state: "unavailable" });
    } else {
      const read =
        view === "checks"
          ? manager.getCheckDetail(request.prKey, 13, request.headSha, true)
          : manager.ensurePullRequestDetail(request.prKey, { force: true });
      await expect(read).rejects.toBe(denied);
    }
    expect(manager.getSnapshot().pullRequests[request.prKey]).toBeUndefined();
    expect(manager.getSnapshot().connections[0]).toMatchObject({ accessDenied: true });
    expect(reviewStore.getState().connections[connection.id].githubDeniedScope).toMatch(/^[a-f0-9]{64}$/);
  },
);

test("a 401 from an earlier review request cannot revoke a replacement token", async () => {
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const secrets = { "cred:gh-main": "first-token" };
  const { manager, reviewStore } = createManager({
    secrets,
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: defaultPr("acme", "web", 42) } },
  });
  await manager.sync({ connections: [connection] });
  const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
  manager.api.getPullRequest = vi.fn(async () => {
    secrets["cred:gh-main"] = "replacement-token";
    throw denied;
  });

  await expect(manager.ensurePullRequestDetail(prKey, { force: true })).rejects.toBe(denied);
  expect(manager.getSnapshot().pullRequests[prKey]).toBeDefined();
  expect(reviewStore.getState().connections[connection.id].githubDeniedScope).toBeUndefined();
});

test("cancels the check detail request during the initial PR revision read", async () => {
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const pr = defaultPr("acme", "web", 42, { head: { sha: "sha-42", ref: "feature" } });
  const { manager } = createManager({
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
  });
  await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
  const getCheckDetail = vi.fn();
  const controller = new AbortController();
  const getPullRequest = vi.fn(async (...args: unknown[]) => {
    const signal = args[5] as AbortSignal;
    controller.abort();
    signal.throwIfAborted();
    return pr;
  });
  manager.api.getCheckDetail = getCheckDetail;
  manager.api.getPullRequest = getPullRequest;

  await expect(
    manager.getCheckDetail(prKey, 13, "sha-42", true, undefined, false, undefined, "foreign-profile"),
  ).rejects.toThrow("Cross-profile refused");
  expect(getPullRequest).not.toHaveBeenCalled();
  await expect(manager.getCheckDetail(prKey, 13, "sha-42", true, controller.signal)).rejects.toHaveProperty(
    "name",
    "AbortError",
  );
  expect(getPullRequest).toHaveBeenCalledOnce();
  expect(getCheckDetail).not.toHaveBeenCalled();
});

test.each([{ number: 43 }, { node_id: "replacement" }])(
  "discards a GitHub check detail if the final revision read identifies another PR (%o)",
  async (identity) => {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42, { head: { sha: "sha-42", ref: "feature" } });
    const { manager } = createManager({
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
    manager.api.getCheckDetail = vi.fn().mockResolvedValue({});
    manager.api.getPullRequest = vi
      .fn()
      .mockResolvedValueOnce(pr)
      .mockResolvedValueOnce({ ...pr, ...identity });
    await expect(manager.getCheckDetail(prKey, 13, "sha-42", true)).rejects.toThrow(
      "changed while loading check details",
    );
  },
);

test("requires a fresh PR snapshot before opening checks after a base update", async () => {
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const pr = defaultPr("acme", "web", 42, { head: { sha: "sha-42", ref: "feature" } });
  const { manager } = createManager({
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
  });
  await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
  const getCheckDetail = vi.fn();
  manager.api.getCheckDetail = getCheckDetail;
  manager.api.getPullRequest = vi.fn().mockResolvedValue({ ...pr, base: { ...pr.base, sha: "other-base" } });

  await expect(manager.getCheckDetail(prKey, 13, "sha-42", true)).rejects.toThrow("The pull request base changed");
  expect(getCheckDetail).not.toHaveBeenCalled();
});

test.each([
  { side: "base", change: { sha: "other-base" } },
  { side: "base", change: { ref: "release" } },
  { side: "head", change: { ref: "different-feature" } },
  { side: "head", change: { repo: { id: 21, full_name: "fork/web" } } },
] as const)(
  "discards a GitHub check detail if the PR source or target changes during loading (%o)",
  async ({ side, change }) => {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42, { head: { sha: "sha-42", ref: "feature" } });
    const { manager } = createManager({
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
    manager.api.getCheckDetail = vi.fn().mockResolvedValue({});
    manager.api.getPullRequest = vi
      .fn()
      .mockResolvedValueOnce(pr)
      .mockResolvedValueOnce({ ...pr, [side]: { ...pr[side], ...change } });

    await expect(manager.getCheckDetail(prKey, 13, "sha-42", true)).rejects.toThrow(
      "changed while loading check details",
    );
  },
);

test("searches GitHub PR titles on demand within the connection repository scope", async () => {
  const valid = {
    number: 42,
    title: "Fix rendering",
    html_url: "https://github.com/acme/web/pull/42",
    pull_request: {},
  };
  const { manager, fetchImpl } = createManager({
    fetchOverrides: {
      searchItems: [
        { ...valid, title: "Conflicting result", pull_request: { html_url: "https://github.com/acme/web/pull/43" } },
        { ...valid, pull_request: { html_url: "https://github.com/Acme/Web/pull/42" } },
        { ...valid, html_url: "https://github.com/acme/other/pull/42" },
      ],
    },
  });
  const account = { ...connection, repositoryFilters: ["Acme/Web"] };
  const excluded = { ...account, ownerFilters: ["other"] };
  await expect(manager.searchPullRequestsByTitle(excluded, "token", { query: "Fix rendering" })).resolves.toEqual({
    partial: false,
    items: [],
  });
  await expect(
    manager.searchPullRequestsByTitle(excluded, "token", { query: "Fix rendering", repository: "acme/web" }),
  ).rejects.toThrow("outside");
  await expect(
    manager.searchPullRequestsByTitle(account, "token", { query: "Fix rendering", repository: "acme/other" }),
  ).rejects.toThrow("outside");
  expect(fetchImpl).not.toHaveBeenCalled();
  await expect(
    manager.searchPullRequestsByTitle(account, "token", { query: "Fix rendering", repository: "ACME/Web" }),
  ).resolves.toEqual({
    partial: true,
    items: [{ number: 42, title: "Fix rendering", webUrl: valid.html_url, repository: "acme/web" }],
  });
  expect(fetchImpl).toHaveBeenCalledOnce();
  const url = new URL(String(fetchImpl.mock.calls[0][0]));
  expect(url.searchParams.get("q")).toBe('"Fix" "rendering" is:pr in:title repo:acme/web');
  expect(url.searchParams.get("per_page")).toBe("30");
});

test("searches by source and target branch without requiring title keywords", async () => {
  const { manager, fetchImpl } = createManager();
  await manager.searchPullRequestsByTitle(connection, "token", {
    query: "",
    repository: "acme/web",
    head: "feature/Retry",
    base: "release/1.0",
  });
  const url = new URL(String(fetchImpl.mock.calls[0][0]));
  expect(url.searchParams.get("q")).toBe("is:pr head:feature/Retry base:release/1.0 repo:acme/web");
});

test("rejects workspace PR recovery when its REST link identifies a different pull request", async () => {
  const { manager } = createManager();
  manager.setSnapshot({ ...manager.getSnapshot(), connections: [connection] });
  const api = manager.api as ReturnType<typeof createGitHubApi>;
  const pr = defaultPr("acme", "web", 42, {
    id: 700,
    head: { ref: "feature", repo: { id: 501, full_name: "acme/web" } },
    base: { ref: "main", repo: { id: 501, full_name: "acme/web" } },
  });
  const list = vi
    .spyOn(api, "listOpenPullRequestsForBranches")
    .mockResolvedValueOnce([{ ...pr, url: "https://api.github.com/repos/acme/web/pulls/43" }])
    .mockResolvedValueOnce([{ ...pr, head: { ...pr.head, repo: { ...pr.head.repo, id: 502 } } }])
    .mockResolvedValue([pr]);
  const read = vi
    .spyOn(api, "getPullRequest")
    .mockResolvedValueOnce({ ...pr, id: 701 })
    .mockResolvedValueOnce(pr);
  const lookup = () =>
    manager.findOpenPullRequestForWorkspace({
      connectionId: connection.id,
      owner: "acme",
      repo: "web",
      sourceBranch: "feature",
      targetBranch: "main",
      targetRepositoryId: "501",
      verifiedSession: { connection, token: "ghp-token" },
    });

  await expect(lookup()).resolves.toBeNull();
  await expect(lookup()).resolves.toBeNull();
  expect(read).not.toHaveBeenCalled();
  await expect(lookup()).resolves.toBeNull();
  await expect(lookup()).resolves.toMatchObject({ pullRequestNumber: 42, restId: 700 });
  expect(list).toHaveBeenCalledTimes(4);
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[0][5]).toBe(list.mock.calls[2][7]);
});

test("excludes search results whose REST pull request link disagrees with the web result", async () => {
  const { manager } = createManager({
    fetchOverrides: {
      searchItems: [42, 43, 44].map((number) => ({
        number,
        title: "Retry rendering",
        html_url: `https://github.com/acme/web/pull/${number}`,
        pull_request: {
          url:
            number === 44
              ? "https://elsewhere.example/repos/acme/web/pulls/44"
              : "https://api.github.com/repos/acme/web/pulls/42",
        },
      })),
    },
  });
  const result = await manager.searchPullRequestsByTitle(connection, "token", { query: "Retry" });
  expect(result.partial).toBe(true);
  expect(result.items.map((item) => item.number)).toEqual([42]);
});

test("searches by a single quoted label and rejects results without that label", async () => {
  const match = {
    number: 42,
    title: "Retry rendering",
    html_url: "https://github.com/acme/web/pull/42",
    pull_request: {},
    labels: [{ name: "Needs review" }],
  };
  const { manager, fetchImpl } = createManager({
    fetchOverrides: {
      searchItems: [
        match,
        { ...match, number: 43, html_url: "https://github.com/acme/web/pull/43", labels: [{ name: "bug" }] },
      ],
    },
  });
  const result = await manager.searchPullRequestsByTitle(connection, "token", {
    query: "",
    label: "Needs Review",
    repository: "acme/web",
  });
  expect(result).toMatchObject({ partial: true, items: [{ number: 42 }] });
  expect(result.items).toHaveLength(1);
  expect(new URL(String(fetchImpl.mock.calls[0][0])).searchParams.get("q")).toBe(
    'is:pr label:"Needs Review" repo:acme/web',
  );
});

test("uses the draft qualifier and excludes pull requests with a conflicting draft state", async () => {
  const match = {
    number: 42,
    title: "Retry rendering",
    html_url: "https://github.com/acme/web/pull/42",
    pull_request: {},
    draft: true,
  };
  const { manager, fetchImpl } = createManager({
    fetchOverrides: {
      searchItems: [
        match,
        { ...match, number: 43, html_url: "https://github.com/acme/web/pull/43", draft: false },
        { ...match, number: 44, html_url: "https://github.com/acme/web/pull/44", draft: undefined },
      ],
    },
  });
  const result = await manager.searchPullRequestsByTitle(connection, "token", {
    query: "",
    draft: true,
    repository: "acme/web",
  });
  expect(result).toMatchObject({ partial: true, items: [{ number: 42, draft: true }, { number: 44 }] });
  expect(new URL(String(fetchImpl.mock.calls[0][0])).searchParams.get("q")).toBe("is:pr draft:true repo:acme/web");
});

test("returns the source repository slug when looking up a fork PR", async () => {
  const pr = defaultPr("acme", "web", 42);
  pr.head.repo = { id: 777, name: "web", full_name: "contributor/web" };
  const { manager } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const result = await manager.findPullRequestByReference(connection, "token", "acme/web#42", "", []);
  expect(result.result).toMatchObject({ repository: "acme/web", sourceRepository: "contributor/web" });
  pr.head.repo = null;
  const missing = await manager.findPullRequestByReference(connection, "token", "acme/web#42", "", []);
  expect(missing.result).not.toHaveProperty("sourceRepository");
});

test("offers manual PR search continuation within its page budget", async () => {
  const { manager, fetchImpl } = createManager();
  const baseFetch = fetchImpl.getMockImplementation()!;
  fetchImpl.mockImplementation((url, options) => {
    const target = new URL(String(url));
    if (!target.pathname.endsWith("/search/issues")) return baseFetch(url, options);
    const page = Number(target.searchParams.get("page"));
    const items = Array.from({ length: 30 }, (_, index) => {
      const number = (page - 1) * 30 + index + 1;
      return {
        number,
        title: `Fix ${number}`,
        html_url: `https://github.com/acme/web/pull/${number}`,
        pull_request: {},
      };
    });
    return Promise.resolve(jsonOk({ items, total_count: 190 }));
  });
  const result = await manager.searchPullRequestsByTitle(connection, "token", { query: "Fix", page: 2 });
  expect(result).toMatchObject({ nextPage: 3, partial: false });
  expect(result.items[0]?.number).toBe(31);
  expect(result.items).toHaveLength(30);
  const last = await manager.searchPullRequestsByTitle(connection, "token", { query: "Fix", page: 5 });
  expect(last).toMatchObject({ partial: true, reachedResultLimit: 150 });
  expect(last.nextPage).toBeUndefined();
  expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("page"))).toEqual(["2", "5"]);
});

test("filters manual PR title search by merged state and author", async () => {
  const valid = {
    number: 42,
    title: "Fix rendering",
    html_url: "https://github.com/acme/web/pull/42",
    state: "closed",
    user: { login: "Alice" },
    pull_request: { merged_at: "2026-03-16T10:00:00Z" },
  };
  const { manager, fetchImpl } = createManager({
    fetchOverrides: {
      searchItems: [
        valid,
        { ...valid, number: 43, html_url: "https://github.com/acme/web/pull/43", pull_request: {} },
        { ...valid, number: 44, html_url: "https://github.com/acme/web/pull/44", user: { login: "bob" } },
      ],
    },
  });
  const result = await manager.searchPullRequestsByTitle(connection, "token", {
    query: "rendering",
    state: "merged",
    author: "ALICE",
  });
  expect(result).toMatchObject({ partial: true, items: [{ number: 42 }] });
  expect(result.items).toHaveLength(1);
  expect(new URL(String(fetchImpl.mock.calls[0][0])).searchParams.get("q")).toBe(
    '"rendering" is:pr in:title is:merged author:alice',
  );
});

test("publishes incomplete inbox searches only until the next complete sync", async () => {
  const { manager, fetchImpl } = createManager();
  const baseFetch = fetchImpl.getMockImplementation()!;
  let partial = true;
  let failure = false;
  fetchImpl.mockImplementation((url, options) =>
    String(url).includes("/search/issues")
      ? Promise.resolve(
          failure
            ? { ...jsonOk({ message: "Failed" }), ok: false, status: 503 }
            : jsonOk({ items: [], incomplete_results: partial }),
        )
      : baseFetch(url, options),
  );
  const input = { connections: [connection], workspaces: [], gitSnapshots: {} };
  await manager.sync(input);
  expect(manager.getSnapshot().connections[0]).toHaveProperty("inboxSearchPartial", true);
  failure = true;
  await manager.sync(input);
  expect(manager.getSnapshot().connections[0]).toMatchObject({ inboxStale: true, inboxSearchPartial: true });
  failure = false;
  partial = false;
  await manager.sync(input);
  expect(manager.getSnapshot().connections[0]).not.toHaveProperty("inboxSearchPartial");
});

test.each([
  { repositoryFilters: ["Acme/Web"], ownerFilters: ["Other"], excluded: "acme/other" },
  { repositoryFilters: [], ownerFilters: ["Acme"], excluded: "other/web" },
])("rejects search rows outside the active inbox scope ($excluded)", async ({ excluded, ...filters }) => {
  const [outsideOwner, outsideRepo] = excluded.split("/");
  const { manager, fetchImpl } = createManager({
    fetchOverrides: {
      searchItems: [searchItem("acme", "web", 42), searchItem(outsideOwner, outsideRepo, 43)],
      prsByNumber: { 42: defaultPr("acme", "web", 42), 43: defaultPr(outsideOwner, outsideRepo, 43) },
    },
  });
  await manager.sync({ connections: [{ ...connection, ...filters }], workspaces: [], gitSnapshots: {} });
  expect(manager.getSnapshot().pullRequests["gh-main:acme/web:42"]).toBeDefined();
  expect(manager.getSnapshot().connections[0]).toHaveProperty("inboxSearchPartial", true);
  expect(fetchImpl.mock.calls.some(([url]) => String(url).endsWith("/pulls/43"))).toBe(false);
});

test("merges assignment evidence across search results and prefers verified PR detail", async () => {
  const { manager, fetchImpl } = createManager({
    fetchOverrides: {
      searchItems: [
        searchItem("acme", "web", 42),
        { ...searchItem("Acme", "Web", 42), assignees: [{ login: "ALICE" }] },
        { ...searchItem("acme", "web", 43), assignees: [{ login: "alice" }] },
        searchItem("acme", "web", 44),
      ],
      prsByNumber: {
        42: defaultPr("acme", "web", 42),
        43: defaultPr("acme", "web", 43, { assignees: [] }),
        44: defaultPr("acme", "web", 44, { assignees: [{ login: "alice" }] }),
      },
    },
  });
  await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
  const prs = manager.getSnapshot().pullRequests;
  expect(prs["gh-main:acme/web:42"]).toHaveProperty("notificationInterest", "assigned");
  expect(prs["gh-main:acme/web:43"]).toHaveProperty("notificationInterest", "inbox");
  expect(prs["gh-main:acme/web:44"]).toHaveProperty("notificationInterest", "assigned");
  const fetched = fetchImpl.mock.calls.map(([url]) => String(url)).filter((url) => /\/pulls\/42$/i.test(url));
  expect(fetched).toHaveLength(1);
});

test("hydrates only search rows with matching repository and pull routes on the GHES API base", async () => {
  const apiBase = "https://ghe.example/api/v3";
  const item = (number: number) => ({
    number,
    repository_url: `${apiBase}/repos/acme/web`,
    pull_request: { url: `${apiBase}/repos/acme/web/pulls/${number}` },
  });
  const { manager, fetchImpl } = createManager({
    fetchOverrides: {
      searchItems: [
        { ...item(40), repository_url: "https://api.github.com/repos/acme/web" },
        { ...item(41), repository_url: "https://ghe.example/repos/acme/web" },
        { ...item(42), pull_request: item(41).pull_request },
        item(43),
      ],
      prsByNumber: { 43: defaultPr("acme", "web", 43) },
    },
  });
  await manager.sync({
    connections: [{ ...connection, hostUrl: "https://ghe.example", apiBaseUrl: apiBase }],
    workspaces: [],
    gitSnapshots: {},
  });
  const requestedPrs = fetchImpl.mock.calls.map(([url]) => String(url)).filter((url) => /\/pulls\/\d+$/.test(url));
  expect(requestedPrs).toEqual([`${apiBase}/repos/acme/web/pulls/43`]);
  expect(manager.getSnapshot().connections[0]).toHaveProperty("inboxSearchPartial", true);
});

test("ignores inbox search candidates whose pull request detail belongs to another repository", async () => {
  const wrongKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const validKey = createPullRequestKey("gh-main", "acme", "web", 43);
  const { manager, fetchImpl } = createManager({
    fetchOverrides: {
      searchItems: [searchItem("acme", "web", 42), searchItem("acme", "web", 43)],
      prsByNumber: { 42: defaultPr("acme", "other", 42), 43: defaultPr("acme", "web", 43) },
    },
  });

  await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
  expect(manager.getSnapshot().pullRequests[wrongKey]).toBeUndefined();
  expect(manager.getSnapshot().pullRequests[validKey]).toBeDefined();
  const paths = fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname);
  expect(paths).toContain("/repos/acme/web/pulls/42");
  expect(paths.some((path) => /\/(?:pulls|issues)\/42\//.test(path))).toBe(false);
});

test("loads scoped PR timeline activity without repeating reviews or discussion comments", async () => {
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const pr = defaultPr("acme", "web", 42, { node_id: "PR_node_42", head: { sha: "sha-42", ref: "feature" } });
  const { manager, fetchImpl } = createManager({
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
  });
  const review = {
    id: 8,
    event: "reviewed",
    user: { login: "reviewer" },
    submitted_at: "2026-03-02T09:00:00Z",
    state: "approved",
  };
  const reference = {
    event: "cross-referenced",
    created_at: review.submitted_at,
    source: { type: "issue", issue: { html_url: "https://github.com/acme/api/issues/17" } },
  };
  const baseFetch = fetchImpl.getMockImplementation()!;
  let replaceNode = false;
  fetchImpl.mockImplementation((url, options) => {
    if (String(url) === "https://api.github.com/repos/acme/web/issues/42/timeline?per_page=30") {
      if (replaceNode) pr.node_id = "PR_replacement_42";
      return Promise.resolve(
        jsonOk([
          review,
          review,
          reference,
          {
            ...reference,
            source: { type: "issue", issue: { html_url: "https://other.example/acme/api/issues/17" } },
          },
          { id: 8, event: "merged", actor: { login: "merger" }, created_at: review.submitted_at },
          { id: 9, event: "commented", user: { login: "reviewer" }, created_at: review.submitted_at },
        ]),
      );
    }
    return baseFetch(url, options);
  });
  await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });

  const detail = await manager.ensurePullRequestDetail(prKey);

  expect(detail.githubActivityNodeId).toBe("PR_node_42");
  expect(detail.githubActivity).toMatchObject({
    state: "complete",
    events: [
      { id: "review:8", kind: "reviewed", actor: "reviewer", detail: "approved" },
      { kind: "cross-referenced", detail: "acme/api#17", url: "https://github.com/acme/api/issues/17" },
      { id: "8", kind: "merged", actor: "merger" },
    ],
  });

  replaceNode = true;
  const refreshed = await manager.ensurePullRequestDetail(prKey, { force: true });
  expect(refreshed.githubActivityNodeId).toBeUndefined();
  expect(refreshed.githubDiffRevision).toBeNull();
  expect(refreshed.githubCheckpointComplete).toBe(false);
  expect(refreshed.githubActivity).toEqual({ events: [], state: "unavailable" });
});

test("returns a GitHub approval receipt only for the submitted commit and pull request", async () => {
  const headSha = "a".repeat(40);
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const pr = defaultPr("acme", "web", 42, {
    node_id: "node-42",
    user: { login: "bob" },
    head: { sha: headSha, ref: "feature", repo: { full_name: "acme/web" } },
  });
  const { manager } = createManager({
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
  });
  await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
  const expectedSnapshot = await manager.getPullRequestActionSnapshot(prKey, { fresh: true });
  const submit = vi
    .spyOn(manager, "submitPullRequestReview")
    .mockResolvedValue({ state: "APPROVED", user: { id: 7 }, commit_id: headSha, pull_request_url: pr.url });
  await expect(manager.executePullRequestAction({ prKey, action: "approve", expectedSnapshot })).resolves.toMatchObject(
    {
      status: "completed",
      githubReviewReceipt: { accountId: "7", commitSha: headSha },
    },
  );
  expect(submit).toHaveBeenCalledExactlyOnceWith({
    prKey,
    event: "APPROVE",
    commitId: headSha,
    expectedBaseSha: expectedSnapshot.target.sha,
    expectedIdentity: {
      nodeId: "node-42",
      restId: undefined,
      revision: { source: expectedSnapshot.source, target: expectedSnapshot.target },
    },
    assertActionCurrent: expect.any(Function),
  });
  submit.mockResolvedValue({ state: "APPROVED", user: { id: 7 }, commit_id: "b".repeat(40), pull_request_url: pr.url });
  const unverified = await manager.executePullRequestAction({ prKey, action: "approve", expectedSnapshot });
  expect(unverified.status).toBe("accepted");
  expect(unverified.message).toContain("Check the pull request before retrying");
  expect(unverified).not.toHaveProperty("githubReviewReceipt");
  submit.mockResolvedValue({ state: "APPROVED" });
  const incomplete = await manager.executePullRequestAction({ prKey, action: "approve", expectedSnapshot });
  expect(incomplete.status).toBe("accepted");
  expect(incomplete.message).toContain("Check the pull request before retrying");
  submit.mockResolvedValue({
    state: "APPROVED",
    user: { id: 8, login: "other-account" },
    commit_id: headSha,
    pull_request_url: pr.url,
  });
  const foreign = await manager.executePullRequestAction({ prKey, action: "approve", expectedSnapshot });
  expect(foreign.status).toBe("accepted");
  expect(foreign).not.toHaveProperty("githubReviewReceipt");
  const original = manager.getSnapshot();
  submit.mockImplementationOnce(async () => {
    manager.setSnapshot({ ...original, connections: [{ ...connection, hostUrl: "https://ghe.example" }] });
    return { state: "APPROVED", user: { id: 7 }, commit_id: headSha, pull_request_url: pr.url };
  });
  const changedConnection = await manager.executePullRequestAction({ prKey, action: "approve", expectedSnapshot });
  expect(changedConnection.status).toBe("completed");
  expect(changedConnection).not.toHaveProperty("githubReviewReceipt");
  expect(changedConnection).not.toHaveProperty("snapshot");
});

test("checks review history only for the current PR identity and rechecks the revision after compare", async () => {
  const request = {
    prKey: createPullRequestKey("gh-main", "acme", "web", 42),
    accountId: "7",
    repositoryId: "501",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    previousHeadSha: "c".repeat(40),
  };
  const pr = defaultPr("acme", "web", 42, { head: { sha: request.headSha, ref: "feature" } });
  pr.base.sha = request.baseSha;
  const { manager, fetchImpl } = createManager({
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
  });
  const baseFetch = fetchImpl.getMockImplementation()!;
  const compareRequests: string[] = [];
  let advanceAfterCompare = false;
  let retargetAfterCompare = false;
  let replaceForkAfterCompare = false;
  fetchImpl.mockImplementation((url, options) => {
    const href = String(url);
    const match = href.match(/\/compare\/([a-f0-9]+)\.\.\.([a-f0-9]+)\?page=2&per_page=1$/);
    if (!match) return baseFetch(url, options);
    compareRequests.push(href);
    if (advanceAfterCompare) pr.head.sha = "d".repeat(40);
    if (retargetAfterCompare) pr.base.ref = "release";
    if (replaceForkAfterCompare) pr.head.repo = { full_name: "fork/web", id: 700 };
    return Promise.resolve(
      jsonOk({
        base_commit: { sha: match[1] },
        merge_base_commit: { sha: match[1] },
        status: "ahead",
      }),
    );
  });
  await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
  await expect(manager.getReviewHistory({ ...request, accountId: "99" })).resolves.toEqual({ state: "unavailable" });
  await expect(manager.getReviewHistory({ ...request, repositoryId: "99" })).resolves.toEqual({ state: "unavailable" });
  await expect(manager.getReviewHistory(request, undefined, "foreign-profile")).rejects.toThrow(
    "Cross-profile refused",
  );
  expect(compareRequests).toHaveLength(0);
  await expect(manager.getReviewHistory(request)).resolves.toEqual({
    state: "verified",
    mergeBaseSha: request.baseSha,
  });
  expect(compareRequests).toHaveLength(3);
  advanceAfterCompare = true;
  await expect(manager.getReviewHistory(request)).resolves.toEqual({ state: "unavailable" });
  pr.head.sha = request.headSha;
  advanceAfterCompare = false;
  retargetAfterCompare = true;
  await expect(manager.getReviewHistory(request)).resolves.toEqual({ state: "unavailable" });
  retargetAfterCompare = false;
  pr.base.ref = "main";
  replaceForkAfterCompare = true;
  await expect(manager.getReviewHistory(request)).resolves.toEqual({ state: "unavailable" });
  replaceForkAfterCompare = false;
  const before = compareRequests.length;
  const controller = new AbortController();
  vi.spyOn(manager, "_getAuthenticatedUserIdentity").mockImplementationOnce(async () => {
    controller.abort();
    return { id: request.accountId, login: "alice" };
  });
  await expect(manager.getReviewHistory(request, controller.signal)).resolves.toEqual({ state: "unavailable" });
  expect(compareRequests).toHaveLength(before);
});

test("invalidates hydrated GitHub review details when a poll finds a new account or revision", async () => {
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const pr = defaultPr("acme", "web", 42, { changed_files: 1 });
  const { manager } = createManager({
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
  });
  const identity = vi.spyOn(manager, "_getAuthenticatedUserIdentity").mockResolvedValue({ id: "7", login: "alice" });
  const sync = () => manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
  await sync();
  const original = await manager.ensurePullRequestDetail(prKey);
  expect(original.githubDiffRevision).toMatchObject({ accountId: "7", headSha: "sha-1" });

  await sync();
  expect(manager.getSnapshot().pullRequests[prKey]).toHaveProperty("githubDiffRevision", original.githubDiffRevision);

  identity.mockResolvedValue({ id: "8", login: "alice" });
  await sync();
  expect(manager.getSnapshot().pullRequests[prKey]).not.toHaveProperty("changedFiles");
  expect(await manager.ensurePullRequestDetail(prKey)).toMatchObject({ githubDiffRevision: { accountId: "8" } });

  pr.head.sha = "new-head";
  await sync();
  expect(manager.getSnapshot().pullRequests[prKey]).not.toHaveProperty("githubDiffRevision");
  expect(await manager.ensurePullRequestDetail(prKey)).toMatchObject({ githubDiffRevision: { headSha: "new-head" } });
});

test("loads just the requested PR timeline page and discards it if the revision or PR identity changes", async () => {
  const pr = defaultPr("acme", "web", 42, { node_id: "PR_node_42", id: 700 });
  const { manager, fetchImpl } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const baseFetch = fetchImpl.getMockImplementation()!;
  const timeline = "/repos/acme/web/issues/42/timeline?per_page=30&page=3";
  let advanceHead = false;
  let replaceNode = false;
  let renameBranch = false;
  fetchImpl.mockImplementation((url, options) => {
    if (String(url).endsWith(timeline)) {
      if (advanceHead) pr.head.sha = "new-head";
      if (replaceNode) pr.node_id = "PR_replacement_42";
      if (renameBranch) pr.base.ref = "release";
      return Promise.resolve(jsonOk([{ id: 501, event: "merged", created_at: "2026-03-16T00:00:00Z" }]));
    }
    return baseFetch(url, options);
  });
  const request = (expectedActivityNodeId = "PR_node_42", expectedActivityRestId = 700) =>
    manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", [], {
      activityPage: 3,
      expectedActivityNodeId,
      expectedActivityRestId,
      expectedHeadSha: "sha-1",
      expectedBaseSha: "sha-base",
    });
  await expect(request()).resolves.toMatchObject({
    result: { headSha: "sha-1", activity: { events: [{ id: "501", kind: "merged" }], state: "complete" } },
  });
  expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    "/repos/acme/web/pulls/42",
    "/repos/acme/web/issues/42/timeline",
    "/repos/acme/web/pulls/42",
  ]);
  fetchImpl.mockClear();
  await expect(request("PR_other_42")).rejects.toThrow("identity changed");
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  fetchImpl.mockClear();
  await expect(request("PR_node_42", 701)).rejects.toThrow("identity changed");
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  advanceHead = true;
  await expect(request()).rejects.toThrow("revision changed");
  advanceHead = false;
  pr.head.sha = "sha-1";
  replaceNode = true;
  await expect(request()).rejects.toThrow("revision changed");
  replaceNode = false;
  pr.node_id = "PR_node_42";
  renameBranch = true;
  await expect(request()).rejects.toThrow("revision changed");
});

test("looks up one patch without loading unrelated pull request activity", async () => {
  const pr = defaultPr("acme", "web", 42, { node_id: "verified-pr-node", id: 700 });
  const { manager, fetchImpl } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const baseFetch = fetchImpl.getMockImplementation()!;
  fetchImpl.mockImplementation((url, options) =>
    String(url).includes("/pulls/42/files") ? Promise.resolve(jsonOk([parserPatch])) : baseFetch(url, options),
  );
  const { result, summary } = await manager.findPullRequestByReference(connection, "pat", "acme/web#42", "", [], {
    filePath: "src/parser.ts",
    expectedDiffNodeId: "verified-pr-node",
    expectedDiffRestId: 700,
  });
  expect(result).toMatchObject({
    patch: parserPatch.patch,
    pullRequestNodeId: "verified-pr-node",
    pullRequestRestId: 700,
  });
  expect(summary).toEqual({});
  expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    "/repos/acme/web/pulls/42",
    "/repos/acme/web/pulls/42/files",
    "/repos/acme/web/pulls/42",
  ]);
  fetchImpl.mockClear();
  await expect(
    manager.findPullRequestByReference(connection, "pat", "acme/web#42", "", [], {
      filePath: "src/parser.ts",
      expectedDiffRestId: 701,
    }),
  ).rejects.toThrow("pull request identity changed");
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

test("creates review checkpoints from a complete, verified GitHub file list", async () => {
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const pr = defaultPr("acme", "web", 42, { changed_files: 1, node_id: "pr-node" });
  const { manager, fetchImpl } = createManager({
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
  });
  const baseFetch = fetchImpl.getMockImplementation()!;
  let replaceFork = false;
  fetchImpl.mockImplementation((url, options) => {
    if (String(url).endsWith("/pulls/42")) return Promise.resolve(jsonOk(structuredClone(pr)));
    if (!String(url).includes("/pulls/42/files")) return baseFetch(url, options);
    if (replaceFork) pr.head.repo = { full_name: "fork/web", id: 700 };
    return Promise.resolve(jsonOk([{ ...parserPatch, status: "modified", sha: "a".repeat(40) }]));
  });
  await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
  await expect(manager.ensurePullRequestDetail(prKey)).resolves.toMatchObject({
    githubCheckpointComplete: true,
    githubDiffRevision: { accountId: "7", repositoryId: "501" },
    changedFiles: [{ path: "src/parser.ts", reviewFileFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) }],
  });
  pr.changed_files = 2;
  const partial = await manager.ensurePullRequestDetail(prKey, { force: true });
  expect(partial.githubCheckpointComplete).toBe(false);
  expect(partial.githubFileListPartial).toBe(true);
  expect(partial.changedFiles).toMatchObject([
    { path: "src/parser.ts", reviewFileFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) },
  ]);
  pr.changed_files = 1;
  replaceFork = true;
  await expect(manager.ensurePullRequestDetail(prKey, { force: true })).resolves.toMatchObject({
    githubCheckpointComplete: false,
    githubDiffRevision: null,
    changedFiles: [],
  });
  replaceFork = false;
  const api = manager.api as ReturnType<typeof createGitHubApi>;
  vi.spyOn(api, "getViewedFiles").mockImplementationOnce(async () => {
    pr.head.sha = "new-head";
    return new Map([["src/parser.ts", "VIEWED" as const]]);
  });
  await expect(manager.ensurePullRequestDetail(prKey, { force: true })).resolves.toMatchObject({
    githubCheckpointComplete: false,
    githubDiffRevision: null,
    changedFiles: [],
  });
});

test("keeps a newer polling snapshot when GitHub review detail hydration completes late", async () => {
  const prKey = createPullRequestKey(connection.id, "acme", "web", 42);
  const pr = defaultPr("acme", "web", 42);
  const { manager } = createManager({
    fetchOverrides: {
      searchItems: [searchItem("acme", "web", 42)],
      prsByNumber: { 42: pr },
    },
  });
  await manager.sync({ connections: [connection] });
  const snapshot = manager.getSnapshot();
  const summary = snapshot.pullRequests[prKey];
  const api = manager.api as ReturnType<typeof createGitHubApi>;
  vi.spyOn(api, "listPullRequestFiles").mockImplementationOnce(async () => {
    const pull = summary.pullRequest as Record<string, unknown>;
    const newer = { ...summary, pullRequest: { ...pull, headSha: "newer-head" } };
    manager.setSnapshot({ ...snapshot, pullRequests: { ...snapshot.pullRequests, [prKey]: newer } });
    return [];
  });
  await expect(manager.ensurePullRequestDetail(prKey)).rejects.toThrow("pull request changed while loading");
  expect(manager.getSnapshot().pullRequests[prKey]).toMatchObject({ pullRequest: { headSha: "newer-head" } });
});

test.each(["deadline expires", "token changes"])(
  "stops enriching the GitHub review detail when the %s",
  async (scenario) => {
    const pr = defaultPr("acme", "web", 42);
    const secrets = { "cred:gh-main": "first-token" };
    const { manager } = createManager({
      secrets,
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: pr },
      },
    });
    await manager.sync({ connections: [connection] });
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const getPullRequest = vi.spyOn(api, "getPullRequest");
    const deadline = new AbortController();
    const reason = new Error("Review detail timed out");
    vi.spyOn(api, "listPullRequestFiles").mockImplementationOnce(async () => {
      if (scenario === "deadline expires") deadline.abort(reason);
      else secrets["cred:gh-main"] = "replacement-token";
      return [];
    });
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    try {
      await expect(
        manager.ensurePullRequestDetail(createPullRequestKey(connection.id, "acme", "web", 42)),
      ).rejects.toThrow(scenario === "deadline expires" ? reason.message : "The GitHub connection changed");
      expect(getPullRequest).toHaveBeenCalledOnce();
    } finally {
      timeout.mockRestore();
    }
  },
);

test("pins the verified merge base and rechecks it before publishing an inline comment", async () => {
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const pr = defaultPr("acme", "web", 42, { changed_files: 1 });
  pr.head.sha = "a".repeat(40);
  pr.base.sha = "b".repeat(40);
  const pinnedBase = "c".repeat(40);
  let mergeBase: string | null = pinnedBase;
  const { manager, fetchImpl } = createManager({
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
  });
  const baseFetch = fetchImpl.getMockImplementation()!;
  fetchImpl.mockImplementation((url, options) => {
    if (String(url).includes(`/compare/${pr.base.sha}...${pr.head.sha}?page=2&per_page=1`)) {
      return Promise.resolve(
        jsonOk(
          mergeBase
            ? {
                base_commit: { sha: pr.base.sha },
                merge_base_commit: { sha: mergeBase },
                status: "diverged",
              }
            : {},
        ),
      );
    }
    return baseFetch(url, options);
  });
  await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
  const detail = await manager.ensurePullRequestDetail(prKey);
  const revision = detail.githubDiffRevision as GitHubDiffSnapshot;
  expect(revision.mergeBaseSha).toBe(pinnedBase);
  const diffAnchor = buildGitHubReviewAnchor(
    prKey,
    revision,
    [normalizeGitHubPatchFile(parserPatch)],
    "src/parser.ts",
    12,
    "new",
  )!;
  expect(diffAnchor.mergeBaseSha).toBe(pinnedBase);
  const publish = () =>
    manager.addPullRequestComment({
      prKey,
      body: "Same line, same merge base.",
      filePath: "src/parser.ts",
      lineNumber: 12,
      diffAnchor,
    });
  const posts = () => fetchImpl.mock.calls.filter(([, options]) => (options as RequestInit)?.method === "POST");
  for (const invalid of ["d".repeat(40), null]) {
    mergeBase = invalid;
    await expect(publish()).rejects.toThrow("patch changed or could not be verified");
    expect(posts()).toHaveLength(0);
  }
  mergeBase = pinnedBase;
  await publish();
  expect(posts()).toHaveLength(1);
});

test("flags incomplete review metadata when a REST thread has no matching GraphQL root", async () => {
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const pr = defaultPr("acme", "web", 42, { node_id: "pr-node", head: { sha: "sha-42", ref: "feature" } });
  const { manager } = createManager({
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
  });
  await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
  const snapshot = manager.getSnapshot();
  manager.setSnapshot({
    ...snapshot,
    pullRequests: {
      ...snapshot.pullRequests,
      [prKey]: {
        ...snapshot.pullRequests[prKey],
        threads: [
          {
            id: 777,
            status: "active",
            githubThreadId: "previous-node",
            viewerCanResolve: true,
            viewerCanUnresolve: true,
          },
        ],
      },
    },
  });
  const metadata = vi.fn().mockResolvedValue({ metadata: new Map(), partial: false });
  manager.api.getReviewThreadMetadata = metadata;

  const detail = await manager.ensurePullRequestDetail(prKey);
  expect(metadata).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: connection.id }),
    expect.any(String),
    "pr-node",
    { headSha: "sha-42", baseSha: "sha-base" },
    expect.any(AbortSignal),
  );
  expect(detail).toMatchObject({
    githubThreadsPartial: true,
    threads: [{ id: 777, status: "unknown", githubThreadId: null, viewerCanResolve: null, viewerCanUnresolve: null }],
  });
});

test("retains GitHub conversation comments when a later page fails", async () => {
  const { manager, fetchImpl } = createManager({
    fetchOverrides: { prsByNumber: { 42: defaultPr("acme", "web", 42) } },
  });
  const baseFetch = fetchImpl.getMockImplementation()!;
  const commentsUrl = "https://api.github.com/repos/acme/web/issues/42/comments";
  fetchImpl.mockImplementation((url, options) => {
    const target = new URL(String(url));
    if (target.origin + target.pathname !== commentsUrl) return baseFetch(url, options);
    if (target.searchParams.get("page") === "1") {
      return Promise.resolve(
        jsonOk([{ id: 501, body: "Available conversation comment" }], {
          link: `<${commentsUrl}?page=2>; rel="next"`,
        }),
      );
    }
    return Promise.resolve({ ...jsonOk(null), ok: false, status: 503 });
  });

  const { summary } = await manager.findPullRequestByReference(connection, "pat", "acme/web#42", "", []);
  expect(summary).toMatchObject({
    githubIssueCommentsPartial: true,
    issueComments: [{ id: 501, body: "Available conversation comment" }],
  });
  expect(summary.githubThreadsPartial).toBeUndefined();
});

test.each([true, false])(
  "fills a partial thread identified by its verified count (REST partial: %s)",
  async (restPartial) => {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42, { node_id: "pr-node", head: { sha: "sha-42", ref: "feature" } });
    const { manager } = createManager({
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
    const snapshot = manager.getSnapshot();
    manager.setSnapshot({
      ...snapshot,
      pullRequests: {
        ...snapshot.pullRequests,
        [prKey]: {
          ...snapshot.pullRequests[prKey],
          githubReviewCommentsPartial: restPartial,
          threads: [
            { id: 777, comments: [{ id: 777, body: "REST root" }] },
            { id: 778, comments: [{ id: 778, body: "Complete thread" }] },
            { id: 779, comments: [{ id: 779, body: "Another partial thread" }] },
          ],
        },
      },
    });
    manager.api.getReviewThreadMetadata = vi.fn().mockResolvedValue({
      metadata: new Map([
        [777, { id: "incomplete", comments: { totalCount: 2 } }],
        [778, { id: "complete", comments: { totalCount: 1 } }],
        [779, { id: "still-incomplete", comments: { totalCount: 3 } }],
      ]),
    });
    const getReplies = vi
      .fn()
      .mockResolvedValueOnce([
        { id: 777, body: "Overlapping GraphQL root" },
        { id: 780, body: "Recovered reply" },
      ])
      .mockResolvedValueOnce([]);
    manager.api.getReviewThreadReplies = getReplies;
    await expect(manager.ensurePullRequestDetail(prKey)).resolves.toMatchObject({
      githubThreadsPartial: restPartial,
      threads: [
        {
          id: 777,
          githubRepliesPartial: false,
          comments: [
            { id: 777, body: "REST root" },
            { id: 780, body: "Recovered reply" },
          ],
        },
        { id: 778, githubRepliesPartial: false, comments: [{ id: 778, body: "Complete thread" }] },
        { id: 779, githubRepliesPartial: true, comments: [{ id: 779, body: "Another partial thread" }] },
      ],
    });
    expect(getReplies).toHaveBeenCalledTimes(2);
    expect(getReplies).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: connection.id }),
      expect.any(String),
      "pr-node",
      "incomplete",
      777,
      expect.objectContaining({ headSha: "sha-42", baseSha: "sha-base" }),
      3,
      expect.any(AbortSignal),
    );
  },
);

test.each(["viewed state", "thread resolution", "reaction"])(
  "invalidates GitHub review data when a %s update rejects the current token",
  async (kind) => {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42, { node_id: "pr-node", head: { sha: "sha-42", ref: "feature" } });
    const { manager } = createManager({
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection] });

    const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
    const write = vi.fn().mockRejectedValue(denied);
    const revision = { headSha: "sha-42", baseSha: "sha-base" };
    const reaction = {
      prKey,
      commentId: 777,
      commentKind: "github-review-comment",
      reaction: "+1",
      present: true,
    } as const;
    await expect(manager.setFileViewed(prKey, "src/parser.ts", revision, true, "foreign-profile")).rejects.toThrow(
      "Cross-profile refused",
    );
    await expect(manager.setReviewThreadResolved(prKey, 777, true, "foreign-profile")).rejects.toThrow(
      "Cross-profile refused",
    );
    await expect(manager.setCommentReaction(reaction, "foreign-profile")).rejects.toThrow("Cross-profile refused");
    let operation: Promise<void>;
    if (kind === "viewed state") {
      manager.api.getViewedFiles = vi.fn().mockResolvedValue(new Map([["src/parser.ts", "UNVIEWED"]]));
      manager.api.setFileViewed = write;
      operation = manager.setFileViewed(prKey, "src/parser.ts", revision, true);
    } else if (kind === "thread resolution") {
      manager.api.getReviewThreadMetadata = vi.fn().mockResolvedValue({
        metadata: new Map([[777, { id: "thread-node", isResolved: false, viewerCanResolve: true }]]),
      });
      manager.api.setReviewThreadResolved = write;
      operation = manager.setReviewThreadResolved(prKey, 777, true);
    } else {
      vi.spyOn(manager, "_getAuthenticatedUserIdentity").mockResolvedValue({ id: "1" });
      manager.api.setPullRequestCommentReaction = write;
      operation = manager.setCommentReaction(reaction);
    }

    await expect(operation).rejects.toBe(denied);
    expect(write).toHaveBeenCalledOnce();
    expect(manager.getSnapshot().pullRequests[prKey]).toBeUndefined();
    expect(manager.getSnapshot().connections[0]).toMatchObject({ accessDenied: true });
    expect(manager.reviewStore.getState().connections?.[connection.id]?.githubDeniedScope).toMatch(/^[a-f0-9]{64}$/);
  },
);

test("refuses a GitHub comment reaction when the selected PR node ID changes", async () => {
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const pr = defaultPr("acme", "web", 42, { node_id: "original-node" });
  const { manager } = createManager({
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
  });
  await manager.sync({ connections: [connection] });
  vi.spyOn(manager, "_getAuthenticatedUserIdentity").mockResolvedValue({ id: "1" });
  const api = manager.api as ReturnType<typeof createGitHubApi>;
  vi.spyOn(api, "getPullRequest").mockResolvedValue({ ...pr, node_id: "replacement-node" });
  const write = vi.spyOn(api, "setPullRequestCommentReaction");
  await expect(
    manager.setCommentReaction({
      prKey,
      commentId: 777,
      commentKind: "github-review-comment",
      reaction: "+1",
      present: true,
    }),
  ).rejects.toThrow("GitHub did not confirm the pull request for this reaction");
  expect(write).not.toHaveBeenCalled();
});

test("refuses overlapping changes to the same GitHub comment reaction", async () => {
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const { manager } = createManager({
    fetchOverrides: {
      searchItems: [searchItem("acme", "web", 42)],
      prsByNumber: { 42: defaultPr("acme", "web", 42, { id: 700 }) },
    },
  });
  await manager.sync({ connections: [connection] });
  const renamedPrKey = createPullRequestKey("gh-main", "acme", "renamed", 42);
  manager.seedPullRequestSummary(renamedPrKey, {
    connectionId: connection.id,
    repository: { owner: "acme", name: "renamed" },
    pullRequest: { number: 42, restId: 700 },
  });
  vi.spyOn(manager, "_getAuthenticatedUserIdentity").mockResolvedValue({ id: "1" });
  let release!: () => void;
  const write = vi
    .fn()
    .mockReturnValueOnce(new Promise<void>((resolve) => (release = resolve)))
    .mockResolvedValue(undefined);
  manager.api.setPullRequestCommentReaction = write;
  const request = {
    prKey,
    commentId: 777,
    commentKind: "github-review-comment",
    reaction: "+1",
    present: true,
  } as const;
  const first = manager.setCommentReaction(request);
  try {
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    await expect(manager.setCommentReaction({ ...request, present: false })).rejects.toThrow(
      "reaction is already changing",
    );
    await expect(manager.setCommentReaction({ ...request, prKey: renamedPrKey, present: false })).rejects.toThrow(
      "reaction is already changing",
    );
    expect(write).toHaveBeenCalledOnce();
  } finally {
    release();
    await first;
  }
  await manager.setCommentReaction({ ...request, present: false });
  expect(write).toHaveBeenCalledTimes(2);
});

test.each([
  ["file", false],
  ["thread", false],
  ["file", true],
  ["thread", true],
] as const)(
  "guards overlapping GitHub review changes for the same %s (first write rejected: %s)",
  async (kind, rejected) => {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42, { node_id: "pr-node", head: { sha: "sha-42", ref: "feature" } });
    const { manager } = createManager({
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    const alternate = { ...connection, id: "gh-alternate" };
    const alternatePrKey = createPullRequestKey(alternate.id, "acme", "web", 42);
    await manager.sync({ connections: [connection, alternate] });
    const renamedPrKey = createPullRequestKey(alternate.id, "acme", "renamed", 42);
    manager.seedPullRequestSummary(renamedPrKey, {
      connectionId: alternate.id,
      repository: { owner: "acme", name: "renamed" },
      pullRequest: { number: 42, nodeId: "pr-node" },
    });
    vi.spyOn(manager, "ensurePullRequestDetail").mockResolvedValue({});
    const unviewedFiles = new Map([["src/parser.ts", "UNVIEWED"]]);
    const viewedFiles = new Map([["src/parser.ts", "VIEWED"]]);
    const getViewedFiles = vi.fn().mockResolvedValue(viewedFiles).mockResolvedValueOnce(unviewedFiles);
    if (!rejected) getViewedFiles.mockResolvedValueOnce(viewedFiles);
    getViewedFiles.mockResolvedValueOnce(unviewedFiles);
    manager.api.getViewedFiles = getViewedFiles;
    manager.api.getReviewThreadMetadata = vi.fn().mockResolvedValue({
      metadata: new Map([[777, { id: "thread-node", isResolved: false, viewerCanResolve: true }]]),
    });
    const refusal = new GitHubHttpError(new Response(null, { status: 422 }), "Rejected review change");
    let release!: () => void;
    const firstWrite = new Promise<void>((resolve, reject) => {
      release = () => {
        if (rejected) reject(refusal);
        else resolve();
      };
    });
    const write = vi.fn().mockReturnValueOnce(firstWrite).mockResolvedValue(undefined);
    manager.api.setFileViewed = write;
    manager.api.setReviewThreadResolved = write;
    const change = (key = prKey) =>
      kind === "file"
        ? manager.setFileViewed(key, "src/parser.ts", { headSha: "sha-42", baseSha: "sha-base" }, true)
        : manager.setReviewThreadResolved(key, 777, true);
    const first = change();
    try {
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
      await expect(change()).rejects.toThrow("review item is already being updated");
      await expect(change(alternatePrKey)).rejects.toThrow("review item is already being updated");
      await expect(change(renamedPrKey)).rejects.toThrow("review item is already being updated");
    } finally {
      release();
      if (rejected) await expect(first).rejects.toBe(refusal);
      else await first;
    }
    await change();
    expect(write).toHaveBeenCalledTimes(2);
  },
);

test.each(["file", "thread"])("does not confirm a %s write after the connection changes", async (kind) => {
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const pr = defaultPr("acme", "web", 42, { node_id: "pr-node", head: { sha: "sha-42", ref: "feature" } });
  const { manager } = createManager({
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
  });
  await manager.sync({ connections: [connection] });
  const refresh = vi.spyOn(manager, "ensurePullRequestDetail").mockResolvedValue({});
  manager.api.getViewedFiles = vi.fn().mockResolvedValue(new Map([["src/parser.ts", "UNVIEWED"]]));
  manager.api.getReviewThreadMetadata = vi.fn().mockResolvedValue({
    metadata: new Map([[777, { id: "thread-node", isResolved: false, viewerCanResolve: true }]]),
  });
  const write = vi.fn(async () => {
    manager.invalidateConnection(connection.id, "default");
  });
  manager.api.setFileViewed = write;
  manager.api.setReviewThreadResolved = write;
  const change =
    kind === "file"
      ? manager.setFileViewed(prKey, "src/parser.ts", { headSha: "sha-42", baseSha: "sha-base" }, true)
      : manager.setReviewThreadResolved(prKey, 777, true);
  await expect(change).rejects.toThrow("The GitHub connection changed");
  expect(write).toHaveBeenCalledOnce();
  expect(refresh).not.toHaveBeenCalled();
});

test("updates viewed state only for a file on the selected GitHub revision", async () => {
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const pr = defaultPr("acme", "web", 42, { node_id: "pr-node", head: { sha: "sha-42", ref: "feature" } });
  const { manager } = createManager({
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
  });
  await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
  const viewedFiles = new Map([["src/parser.ts", "UNVIEWED"]]);
  const getViewedFiles = vi.fn().mockResolvedValue(viewedFiles);
  manager.api.getViewedFiles = getViewedFiles;
  const write = vi.fn().mockResolvedValue(undefined);
  manager.api.setFileViewed = write;
  const refresh = vi.spyOn(manager, "ensurePullRequestDetail").mockResolvedValue({});

  const revision = { headSha: "sha-42", baseSha: "sha-base" };
  const getPullRequest = manager.api.getPullRequest;
  for (const [repo, nodeId] of [
    ["other", "pr-node"],
    ["web", "unrelated-pr"],
  ]) {
    manager.api.getPullRequest = vi
      .fn()
      .mockResolvedValue(
        defaultPr("acme", repo, 42, { node_id: nodeId, head: { sha: revision.headSha, ref: "feature" } }),
      );
    await expect(manager.setFileViewed(prKey, "src/parser.ts", revision, true)).rejects.toThrow(
      "did not confirm the pull request",
    );
  }
  expect(getViewedFiles).not.toHaveBeenCalled();
  manager.api.getPullRequest = getPullRequest;
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  try {
    getViewedFiles.mockImplementationOnce(async () => {
      deadline.abort(new Error("Preflight expired"));
      return viewedFiles;
    });
    await expect(manager.setFileViewed(prKey, "src/parser.ts", revision, true)).rejects.toThrow("Preflight expired");
    expect(getViewedFiles).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.any(String),
      "pr-node",
      revision,
      deadline.signal,
      true,
    );
    expect(write).not.toHaveBeenCalled();
  } finally {
    timeout.mockRestore();
  }
  await expect(manager.setFileViewed(prKey, "outside.ts", revision, true)).rejects.toThrow("could not verify");
  await expect(manager.setFileViewed(prKey, "src/parser.ts", { ...revision, baseSha: "old" }, true)).rejects.toThrow(
    "revision changed",
  );
  expect(write).not.toHaveBeenCalled();
  await expect(manager.setFileViewed(prKey, "src/parser.ts", revision, true)).rejects.toThrow("did not confirm");
  expect(refresh).not.toHaveBeenCalled();
  write.mockClear();
  getViewedFiles.mockResolvedValueOnce(viewedFiles).mockResolvedValueOnce(new Map([["src/parser.ts", "VIEWED"]]));
  await manager.setFileViewed(prKey, "src/parser.ts", revision, true);
  viewedFiles.set("src/parser.ts", "VIEWED");
  getViewedFiles.mockResolvedValueOnce(viewedFiles).mockResolvedValueOnce(new Map([["src/parser.ts", "UNVIEWED"]]));
  await manager.setFileViewed(prKey, "src/parser.ts", revision, false);
  expect(write.mock.calls.map((call) => call.slice(2))).toEqual([
    ["pr-node", "src/parser.ts", true, getViewedFiles.mock.calls.at(-4)?.[4]],
    ["pr-node", "src/parser.ts", false, getViewedFiles.mock.calls.at(-2)?.[4]],
  ]);
  write.mockRejectedValueOnce(new Error("Response lost"));
  getViewedFiles
    .mockResolvedValueOnce(new Map([["src/parser.ts", "UNVIEWED"]]))
    .mockResolvedValueOnce(new Map([["src/parser.ts", "VIEWED"]]));
  await expect(manager.setFileViewed(prKey, "src/parser.ts", revision, true)).resolves.toBeUndefined();
  expect(write).toHaveBeenCalledTimes(3);

  write.mockRejectedValueOnce(new Error("Response lost"));
  getViewedFiles
    .mockResolvedValueOnce(new Map([["src/parser.ts", "UNVIEWED"]]))
    .mockResolvedValueOnce(new Map([["another.ts", "VIEWED"]]));
  await expect(manager.setFileViewed(prKey, "src/parser.ts", revision, true)).rejects.toThrow("did not confirm");
  expect(write).toHaveBeenCalledTimes(4);
  refresh.mockClear();
  getViewedFiles.mockResolvedValueOnce(new Map([["src/parser.ts", "UNVIEWED"]]));
  write.mockImplementationOnce(async () => {
    manager.invalidateConnection(connection.id, "default");
  });
  await expect(manager.setFileViewed(prKey, "src/parser.ts", revision, true)).rejects.toThrow(
    "The GitHub connection changed",
  );
  expect(write).toHaveBeenCalledTimes(5);
  expect(refresh).not.toHaveBeenCalled();
});

test("updates only a verified GitHub review thread with confirmed viewer permission", async () => {
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const fork = { id: 503, full_name: "fork/web" };
  const pr = defaultPr("acme", "web", 42, {
    node_id: "pr-node",
    head: { sha: "sha-42", ref: "feature", repo: fork },
  });
  const { manager } = createManager({
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
  });
  await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
  const thread = { id: "thread-node", isResolved: false, viewerCanResolve: false, viewerCanUnresolve: false };
  const metadata = vi.fn().mockResolvedValue({ metadata: new Map([[777, thread]]) });
  manager.api.getReviewThreadMetadata = metadata;
  const write = vi.fn().mockResolvedValue(undefined);
  manager.api.setReviewThreadResolved = write;
  const refresh = vi.spyOn(manager, "ensurePullRequestDetail").mockResolvedValue({});

  const getPullRequest = manager.api.getPullRequest;
  manager.api.getPullRequest = vi
    .fn()
    .mockResolvedValue(
      defaultPr("acme", "other", 42, { node_id: "unrelated-pr", head: { sha: "sha-42", ref: "feature" } }),
    );
  await expect(manager.setReviewThreadResolved(prKey, 777, true)).rejects.toThrow("did not confirm the pull request");
  manager.api.getPullRequest = vi.fn().mockResolvedValue({ ...pr, node_id: "unrelated-pr" });
  await expect(manager.setReviewThreadResolved(prKey, 777, true)).rejects.toThrow("did not confirm the pull request");
  manager.api.getPullRequest = vi.fn().mockResolvedValue({
    ...pr,
    base: { ...pr.base, repo: { ...pr.base.repo, id: 502 } },
  });
  await expect(manager.setReviewThreadResolved(prKey, 777, true)).rejects.toThrow("did not confirm the pull request");
  manager.api.getPullRequest = vi.fn().mockResolvedValue({
    ...pr,
    head: { ...pr.head, repo: { ...fork, id: 504 } },
  });
  await expect(manager.setReviewThreadResolved(prKey, 777, true)).rejects.toThrow("did not confirm the pull request");
  expect(metadata).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  manager.api.getPullRequest = getPullRequest;

  await expect(manager.setReviewThreadResolved(prKey, 999, true)).rejects.toThrow("could not verify");
  await expect(manager.setReviewThreadResolved(prKey, 777, true)).rejects.toThrow("did not confirm permission");
  expect(write).not.toHaveBeenCalled();

  thread.viewerCanResolve = true;
  await manager.setReviewThreadResolved(prKey, 777, true);
  expect(write).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: connection.id }),
    expect.any(String),
    "thread-node",
    true,
    expect.any(AbortSignal),
  );

  thread.isResolved = true;
  thread.viewerCanUnresolve = true;
  await manager.setReviewThreadResolved(prKey, 777, false);
  expect(write).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: connection.id }),
    expect.any(String),
    "thread-node",
    false,
    expect.any(AbortSignal),
  );
  await manager.setReviewThreadResolved(prKey, 777, true);
  expect(write).toHaveBeenCalledTimes(2);
  expect(metadata).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: connection.id }),
    expect.any(String),
    "pr-node",
    { headSha: "sha-42", baseSha: "sha-base" },
    expect.any(AbortSignal),
    true,
  );
  expect(refresh).toHaveBeenCalledWith(prKey, { force: true });
  thread.isResolved = false;
  write.mockRejectedValueOnce(new Error("Response lost"));
  metadata
    .mockResolvedValueOnce({ metadata: new Map([[777, thread]]) })
    .mockResolvedValueOnce({ metadata: new Map([[777, { ...thread, isResolved: true }]]) });
  await expect(manager.setReviewThreadResolved(prKey, 777, true)).resolves.toBeUndefined();
  expect(write).toHaveBeenCalledTimes(3);

  write.mockRejectedValueOnce(new Error("Response lost"));
  metadata
    .mockResolvedValueOnce({ metadata: new Map([[777, thread]]) })
    .mockResolvedValueOnce({ metadata: new Map([[777, { ...thread, id: "different-thread", isResolved: true }]]) });
  await expect(manager.setReviewThreadResolved(prKey, 777, true)).rejects.toThrow("did not confirm");
  expect(write).toHaveBeenCalledTimes(4);
  refresh.mockClear();
  metadata.mockImplementationOnce(async () => {
    manager.invalidateConnection(connection.id, "default");
    return { metadata: new Map([[777, { ...thread, isResolved: true }]]) };
  });
  await expect(manager.setReviewThreadResolved(prKey, 777, true)).rejects.toThrow("connection changed");
  expect(write).toHaveBeenCalledTimes(4);
  expect(refresh).not.toHaveBeenCalled();
});
