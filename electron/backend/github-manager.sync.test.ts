import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFileText } from "./process-utils.js";
import { GitHubHttpError } from "./github-http-error.js";
import type { createGitHubApi } from "./github-api.js";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { GitHubManager, createPullRequestKey } from "./github-manager.js";
import {
  createManager,
  connection,
  jsonOk,
  searchItem,
  defaultPr,
  createCredentialStore,
} from "../../test/helpers/github-manager-harness.js";

test("resumes a reserved checkout before Git ran without overwriting an existing branch", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "strideterm-github-reservation-"));
  const cacheRepoPath = path.join(temp, "cache");
  const rootPath = path.join(temp, "reserved");
  const { manager } = createManager();
  manager.setSnapshot({ ...manager.getSnapshot(), connections: [connection] });
  const git = (cwd: string, args: string[]) => execFileText("git", args, { cwd });
  const runGit = vi.spyOn(manager, "runGit").mockImplementation(git);
  try {
    await mkdir(cacheRepoPath);
    await git(cacheRepoPath, ["init", "-q"]);
    await git(cacheRepoPath, ["remote", "add", "origin", "https://github.com/acme/web.git"]);
    await writeFile(path.join(cacheRepoPath, "README"), "Original\n");
    await git(cacheRepoPath, ["add", "README"]);
    await git(cacheRepoPath, ["-c", "user.name=Local", "-c", "user.email=local@example.test", "commit", "-qm", "seed"]);
    const expectedHeadSha = (await git(cacheRepoPath, ["rev-parse", "HEAD"])).stdout.trim();
    const options = {
      state: { workspaces: [] },
      connectionId: connection.id,
      owner: "acme",
      repo: "web",
      baseBranch: "main",
      newBranchName: "fix/reserved",
      recoverCheckout: { rootPath, cacheRepoPath, expectedHeadSha },
    };
    await expect(manager.openQuickFixWorkspace(options)).resolves.toMatchObject({ workspace: { cwd: rootPath } });
    expect((await readFile(path.join(rootPath, "README"), "utf8")).replace(/\r\n/g, "\n")).toBe("Original\n");
    await expect(
      manager.openQuickFixWorkspace({
        ...options,
        recoverCheckout: { ...options.recoverCheckout, rootPath: path.join(temp, "second") },
      }),
    ).rejects.toThrow("already exists");
    expect((await git(rootPath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(expectedHeadSha);
    expect(runGit.mock.calls.some(([, args]) => args.includes("fetch"))).toBe(false);
    await writeFile(path.join(rootPath, "README"), "Updated\n");
    await expect(manager.openQuickFixWorkspace(options)).rejects.toThrow("checkout could not be confirmed");
    expect(await readFile(path.join(rootPath, "README"), "utf8")).toBe("Updated\n");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

describe("GitHub fork PR review checkout", () => {
  const git = (cwd: string, args: string[]) =>
    execFileText("git", ["-c", "user.name=Review", "-c", "user.email=review@example.test", ...args], { cwd });

  async function forkFixture() {
    const temp = await mkdtemp(path.join(tmpdir(), "strideterm-github-fork-checkout-"));
    const upstream = path.join(temp, "upstream");
    const cache = path.join(temp, "cache");
    await git(temp, ["init", "-q", "-b", "main", upstream]);
    // No background maintenance: its short-lived lock file can fail a clone of this folder.
    await git(upstream, ["config", "maintenance.auto", "false"]);
    await writeFile(path.join(upstream, "file.txt"), "upstream\n");
    await git(upstream, ["add", "."]);
    await git(upstream, ["commit", "-qm", "upstream"]);
    const upstreamMain = (await git(upstream, ["rev-parse", "HEAD"])).stdout.trim();
    // The fork's `main` is a different commit; GitHub mirrors it as refs/pull/42/head.
    await git(upstream, ["checkout", "-q", "-b", "fork-main"]);
    await writeFile(path.join(upstream, "file.txt"), "fork\n");
    await git(upstream, ["commit", "-qam", "fork change"]);
    const forkHead = (await git(upstream, ["rev-parse", "HEAD"])).stdout.trim();
    await git(upstream, ["update-ref", "refs/pull/42/head", forkHead]);
    await git(upstream, ["checkout", "-q", "main"]);
    await git(upstream, ["branch", "-q", "-D", "fork-main"]);
    await git(temp, ["clone", "-q", "--no-checkout", upstream, cache]);

    const { manager } = createManager();
    vi.spyOn(manager, "runGit").mockImplementation((cwd: string, args: string[]) => git(cwd, args));
    vi.spyOn(manager, "ensureCacheRepo").mockResolvedValue(cache);
    const fork = {
      id: "900",
      fullName: "contributor/web",
      remoteUrl: "https://github.com/contributor/web.git",
      sameAsTarget: false,
      canPush: null,
    };
    const options = (headSha: string, sourceRepository: Record<string, unknown> | null = fork) => ({
      summary: {
        prKey: createPullRequestKey("gh-main", "acme", "web", 42),
        repository: { owner: "acme", name: "web", remoteUrl: upstream },
        sourceRepository,
        pullRequest: { number: 42, sourceRefName: "main", targetRefName: "main", headSha },
      },
      connection: { ...connection, reviewRoot: path.join(temp, "review-root") },
      token: "ghp-token",
      reviewRoot: path.join(temp, "review-root"),
    });
    return { temp, cache, manager, options, upstreamMain, forkHead };
  }

  test("checks out the fork's PR head, not the base repository's same-named branch", async () => {
    const { temp, cache, manager, options, upstreamMain, forkHead } = await forkFixture();
    try {
      const checkout = await manager.prepareManagedReviewCheckout(options(forkHead));
      expect((await git(checkout.rootPath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(forkHead);
      expect((await readFile(path.join(checkout.rootPath, "file.txt"), "utf8")).replace(/\r\n/g, "\n")).toBe("fork\n");
      // The target's tracking ref is untouched and the review branch has no upstream in the base repo.
      expect((await git(cache, ["rev-parse", "refs/remotes/origin/main"])).stdout.trim()).toBe(upstreamMain);
      await expect(git(checkout.rootPath, ["rev-parse", "--abbrev-ref", "@{upstream}"])).rejects.toThrow();
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test.each([
    ["was deleted", null],
    ["is not known to match the base", { id: "", fullName: "", remoteUrl: "", canPush: null }],
  ])("checks out the PR head when the head repository %s", async (_case, sourceRepository) => {
    const { temp, manager, options, forkHead } = await forkFixture();
    try {
      const checkout = await manager.prepareManagedReviewCheckout(options(forkHead, sourceRepository));
      expect((await git(checkout.rootPath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(forkHead);
      await expect(git(checkout.rootPath, ["rev-parse", "--abbrev-ref", "@{upstream}"])).rejects.toThrow();
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("refuses a fork checkout whose fetched head is not the PR head", async () => {
    const { temp, cache, manager, options, upstreamMain } = await forkFixture();
    try {
      await expect(manager.prepareManagedReviewCheckout(options(upstreamMain))).rejects.toThrow(
        "does not match the expected commit",
      );
      const worktrees = (await git(cache, ["worktree", "list", "--porcelain"])).stdout;
      expect(worktrees.match(/^worktree /gm)).toHaveLength(1);
      await expect(manager.prepareManagedReviewCheckout(options(""))).rejects.toThrow("head commit is unknown");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});

test.each([
  ["search", false],
  ["recently closed", false],
  ["search", true],
  ["recently closed", true],
] as const)("handles a 401 during %s PR reads with token replacement %s", async (kind, replaceToken) => {
  const secrets = { "cred:gh-main": "token" };
  const { manager } = createManager({ secrets });
  await manager.sync({ connections: [connection] });
  const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
  manager.api.searchPullRequestPage = vi.fn(async () => {
    if (replaceToken) secrets["cred:gh-main"] = "replacement-token";
    throw denied;
  });
  const liveConnection = manager.getSnapshot().connections[0];
  const result =
    kind === "search"
      ? manager.searchPullRequestsByTitle(liveConnection, "token", { query: "Fix" })
      : manager.listRecentlyClosedPullRequests(liveConnection, "token");
  await expect(result).rejects.toBe(denied);
  expect(Boolean(manager.getSnapshot().connections[0].accessDenied)).toBe(!replaceToken);
});

test.each(["search", "recently closed"])("rejects late %s PR results after connection invalidation", async (kind) => {
  const { manager } = createManager();
  manager.api.searchPullRequestPage = vi.fn(async () => {
    manager.invalidateConnection(connection.id, "default");
    return { items: [], total_count: 0 };
  });
  const result =
    kind === "search"
      ? manager.searchPullRequestsByTitle(connection, "token", { query: "Fix" })
      : manager.listRecentlyClosedPullRequests(connection, "token");
  await expect(result).rejects.toThrow("The GitHub connection changed while loading pull requests.");
});

test("loads one bounded page of closed PRs and rejects out-of-scope search rows", async () => {
  const row = {
    number: 42,
    state: "closed",
    title: "Merged fix",
    closed_at: "2026-03-16T10:00:00Z",
    html_url: "https://github.com/acme/web/pull/42",
    pull_request: { merged_at: "2026-03-16T10:00:00Z" },
  };
  const { manager, fetchImpl } = createManager({
    fetchOverrides: {
      searchItems: [
        {
          ...row,
          number: 43,
          title: "Closed",
          html_url: "https://github.com/acme/web/pull/43",
          pull_request: { html_url: "https://github.com/Acme/Web/pull/43" },
          closed_at: "2026-03-11T00:00:00Z",
        },
        { ...row, closed_at: "2026-03-15T10:00:00Z", title: "Older closure", pull_request: {} },
        row,
        { ...row, html_url: "https://other.example/acme/web/pull/42" },
        { ...row, html_url: "https://github.com/acme/other/pull/42" },
        {
          ...row,
          number: 44,
          html_url: "https://github.com/acme/web/pull/44",
          pull_request: { html_url: row.html_url },
        },
        { ...row, closed_at: "2026-02-01T10:00:00Z" },
        { ...row, number: 45, html_url: "https://github.com/acme/web/pull/45", closed_at: "2026-02-15T09:59:59Z" },
      ],
    },
  });
  const result = await manager.listRecentlyClosedPullRequests(
    { ...connection, repositoryFilters: ["Acme/Web"] },
    "token",
  );
  expect(result).toMatchObject({
    partial: true,
    items: [
      { number: 42, merged: true, title: "Merged fix" },
      { number: 43, merged: false, webUrl: "https://github.com/acme/web/pull/43" },
    ],
  });
  expect(fetchImpl).toHaveBeenCalledOnce();
  const search = new URL(String(fetchImpl.mock.calls[0][0]));
  expect(search.searchParams.get("per_page")).toBe("30");
  expect(search.searchParams.get("page")).toBe("1");
  expect(search.searchParams.get("q")).toBe("is:pr is:closed involves:alice closed:>=2026-02-15 repo:acme/web");
});

test("continues closed PR history only for a full provider page and within the page limit", async () => {
  const { manager, fetchImpl } = createManager();
  const items = Array.from({ length: 30 }, (_, index) => {
    const number = index + 31;
    return {
      number,
      html_url: `https://github.com/acme/web/pull/${number}`,
      title: `PR ${number}`,
      state: "closed",
      closed_at: "2026-03-16T10:00:00Z",
      pull_request: {},
    };
  });
  fetchImpl.mockResolvedValueOnce(jsonOk({ items, total_count: 155 }));
  fetchImpl.mockResolvedValueOnce(jsonOk({ items, total_count: 155 }));
  fetchImpl.mockResolvedValueOnce(jsonOk({ items: [], total_count: 155 }));
  fetchImpl.mockResolvedValueOnce(jsonOk({ items, total_count: 155, incomplete_results: true }));
  fetchImpl.mockResolvedValueOnce(jsonOk({ items }));
  fetchImpl.mockResolvedValueOnce(jsonOk({ items, total_count: 29 }));
  await expect(manager.listRecentlyClosedPullRequests(connection, "token", 2)).resolves.toMatchObject({
    nextPage: 3,
    partial: false,
  });
  const capped = await manager.listRecentlyClosedPullRequests(connection, "token", 5);
  expect(capped).toMatchObject({ partial: true, reachedResultLimit: 150 });
  expect(capped.nextPage).toBeUndefined();
  const empty = await manager.listRecentlyClosedPullRequests(connection, "token", 3);
  expect(empty).toEqual({ partial: true, items: [] });
  const incomplete = await manager.listRecentlyClosedPullRequests(connection, "token", 2);
  expect(incomplete).toMatchObject({ partial: true });
  expect(incomplete.items).toHaveLength(30);
  expect(incomplete.nextPage).toBeUndefined();
  for (const result of [
    await manager.listRecentlyClosedPullRequests(connection, "token"),
    await manager.listRecentlyClosedPullRequests(connection, "token"),
  ]) {
    expect(result.partial).toBe(true);
    expect(result.items).toHaveLength(30);
    expect(result.nextPage).toBeUndefined();
  }
  expect(incomplete.reachedResultLimit).toBeUndefined();
  expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("page"))).toEqual([
    "2",
    "5",
    "3",
    "2",
    "1",
    "1",
  ]);
});

test("revoked GitHub connections disappear immediately and a late poll cannot restore them", async () => {
  const { manager, reviewStore } = createManager();
  const other = { ...connection, id: "gh-other", profileId: "other-profile" };
  const key = createPullRequestKey(connection.id, "acme", "web", 42);
  const otherKey = createPullRequestKey(other.id, "example", "web", 43);
  const row = { prKey: key, connectionId: connection.id };
  const otherRow = { prKey: otherKey, connectionId: other.id };
  manager.setSnapshot({
    ...manager.getSnapshot(),
    connections: [connection, other],
    pullRequests: { [key]: row, [otherKey]: otherRow },
    trackedPullRequests: { [key]: row, [otherKey]: otherRow },
    inbox: { needsMyReview: [row, otherRow], myPullRequests: [row], recentlyUpdated: [], needsAttention: [] },
    reviewActivity: [row, otherRow],
  });
  let signalStarted!: () => void;
  let finishPoll!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  const release = new Promise<void>((resolve) => {
    finishPoll = resolve;
  });
  vi.spyOn(manager, "_fetchGitHubConnectionPrs").mockImplementation(async (_connection, _token, context) => {
    signalStarted();
    await release;
    context.visibleSummaries.push(row);
    context.detailMap[key] = row;
    context.trackedPullRequests[key] = row;
    return { nextIndex: 0, deferred: 0, searchPartial: false };
  });
  const poll = manager.sync({ connections: [connection, other] });
  await started;
  manager.invalidateConnection(connection.id, "default");
  expect(manager.getSnapshot()).toMatchObject({
    connections: [other],
    pullRequests: { [otherKey]: otherRow },
    inbox: { needsMyReview: [otherRow], myPullRequests: [] },
    reviewActivity: [otherRow],
  });
  finishPoll();
  await poll;
  expect(manager.getSnapshot().pullRequests).toEqual({ [otherKey]: otherRow });
  expect(manager.getSnapshot().trackedPullRequests).toEqual({ [otherKey]: otherRow });
  expect(reviewStore.getTrackedPullRequest(key)).toBeNull();
});

test("publishes the new connection revision after reconnecting with the same account metadata", async () => {
  const { manager } = createManager();
  const other = { ...connection, id: "other-account" };
  await manager.sync({ connections: [connection, other] });
  expect(manager.getSnapshot().connections).toMatchObject([
    { id: connection.id, connectionScopeRevision: 0 },
    { id: other.id, connectionScopeRevision: 0 },
  ]);
  manager.invalidateConnection(connection.id, "default");
  await manager.sync({ connections: [connection, other] });
  expect(manager.getSnapshot().connections).toMatchObject([
    { id: connection.id, connectionScopeRevision: 1 },
    { id: other.id, connectionScopeRevision: 0 },
  ]);
});

describe("automation check polling", () => {
  test("fetches checks for matching rules and reports a newly failing author PR", async () => {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const onReviewActivity = vi.fn();
    const { manager, fetchImpl, reviewStore } = createManager({
      trackedPullRequests: {
        [prKey]: { lastChecksSignature: "0:1:0", lastNotifiedActivityAt: "2026-03-17T09:00:00.000Z" },
      },
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: defaultPr("acme", "web", 42) },
        checkRunsByRef: { "sha-1": [{ id: 5, name: "CI", status: "completed", conclusion: "failure" }] },
      },
      wantsAutomationChecks: () => true,
      onReviewActivity,
    });
    await reviewStore.upsertConnectionState("gh-main", { status: "ok", lastSuccessAt: "2026-03-17T09:00:00.000Z" });
    await manager.sync({ connections: [connection] });
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes("/commits/sha-1/check-runs"))).toBe(true);
    expect(
      onReviewActivity.mock.calls.flatMap(([events]) => events).some((event) => event.kind === "pr-checks-failed"),
    ).toBe(true);
  });

  test("does not request checks without a matching rule and retains the existing baseline", async () => {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const { manager, fetchImpl, reviewStore } = createManager({
      trackedPullRequests: { [prKey]: { lastChecksSignature: "1:0:0" } },
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: defaultPr("acme", "web", 42) },
      },
    });
    await manager.sync({ connections: [connection] });
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes("/check-runs"))).toBe(false);
    expect(reviewStore.getTrackedPullRequest(prKey)?.lastChecksSignature).toBe("1:0:0");
  });

  test("passes freshly polled check details to the automation observer", async () => {
    const onAutomationChecks = vi.fn();
    const { manager } = createManager({
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: defaultPr("acme", "web", 42) },
        checkRunsByRef: { "sha-1": [{ id: 5, name: "CI", status: "in_progress" }] },
      },
      wantsAutomationChecks: () => true,
      onAutomationChecks,
    });
    await manager.sync({ connections: [connection] });
    expect(onAutomationChecks).toHaveBeenCalledWith(
      expect.objectContaining({
        checks: expect.objectContaining({ items: [expect.objectContaining({ id: "check:5", state: "pending" })] }),
      }),
      expect.any(String),
    );
  });

  test("keeps the prior check baseline when the provider request fails", async () => {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const { manager, fetchImpl, reviewStore } = createManager({
      trackedPullRequests: { [prKey]: { lastChecksSignature: "0:1:0" } },
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: defaultPr("acme", "web", 42) },
      },
      wantsAutomationChecks: () => true,
    });
    const original = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation(async (url, options) => {
      if (String(url).includes("/check-runs")) throw new Error("offline");
      return original(url, options);
    });
    await manager.sync({ connections: [connection] });
    expect(reviewStore.getTrackedPullRequest(prKey)?.lastChecksSignature).toBe("0:1:0");
  });

  test("limits additional check fetches to 20 PRs per sync", async () => {
    const numbers = Array.from({ length: 22 }, (_, index) => index + 1);
    const { manager, fetchImpl } = createManager({
      fetchOverrides: {
        searchItems: numbers.map((number) => searchItem("acme", "web", number)),
        prsByNumber: Object.fromEntries(numbers.map((number) => [number, defaultPr("acme", "web", number)])),
      },
      wantsAutomationChecks: () => true,
    });
    await manager.sync({ connections: [connection] });
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes("/check-runs"))).toHaveLength(20);
    fetchImpl.mockClear();
    await manager.sync({ connections: [connection] });
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes("/check-runs"))).toHaveLength(2);
  });
  test("continues polling unchecked PRs when the last checked PR disappears", async () => {
    const numbers = Array.from({ length: 22 }, (_, index) => index + 1);
    const searchItems = numbers.map((number) => searchItem("acme", "web", number));
    const { manager, fetchImpl } = createManager({
      fetchOverrides: {
        searchItems,
        prsByNumber: Object.fromEntries(numbers.map((number) => [number, defaultPr("acme", "web", number)])),
      },
      wantsAutomationChecks: () => true,
    });
    await manager.sync({ connections: [connection] });
    searchItems.splice(19, 1);
    fetchImpl.mockClear();
    await manager.sync({ connections: [connection] });
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes("/check-runs"))).toHaveLength(2);
  });
});

describe("automation PR closure polling", () => {
  test("finds a merged PR without a review workspace once, retaining metadata across restart", async () => {
    const searchItems = [searchItem("acme", "web", 42)];
    const prsByNumber = { 42: defaultPr("acme", "web", 42, { body: "private text" }) };
    const onAutomationClosure = vi.fn().mockResolvedValue(undefined);
    const { manager, reviewStore, fetchImpl } = createManager({
      fetchOverrides: { searchItems, prsByNumber },
      wantsAutomationClosure: () => true,
      onAutomationClosure,
    });
    await manager.sync({ connections: [connection] });
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    expect(JSON.stringify(reviewStore.getTrackedPullRequest(prKey)?.automationPrReference)).not.toContain(
      "private text",
    );
    searchItems.length = 0;
    prsByNumber[42] = defaultPr("acme", "web", 42, { state: "closed", merged_at: "2026-03-17T10:00:00Z" });
    // A fresh manager has no in-memory PR snapshot; it uses the persisted reference.
    const restarted = new GitHubManager({
      credentialStore: createCredentialStore({ "cred:gh-main": "token" }) as never,
      reviewStore: reviewStore as never,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      wantsAutomationClosure: () => true,
      onAutomationClosure,
    });
    await restarted.sync({ connections: [connection] });
    await restarted.sync({ connections: [connection] });
    expect(onAutomationClosure).toHaveBeenCalledOnce();
    expect(onAutomationClosure).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "pr-merged",
        profileId: "default",
        pr: expect.objectContaining({ pullRequestNumber: 42, headSha: "sha-1" }),
      }),
    );
  });
  test("retries a closure if durable delivery fails", async () => {
    const searchItems = [searchItem("acme", "web", 42)];
    const prsByNumber = { 42: defaultPr("acme", "web", 42) };
    const onAutomationClosure = vi
      .fn()
      .mockRejectedValueOnce(new Error("journal unavailable"))
      .mockResolvedValue(undefined);
    const { manager } = createManager({
      fetchOverrides: { searchItems, prsByNumber },
      wantsAutomationClosure: () => true,
      onAutomationClosure,
    });
    await manager.sync({ connections: [connection] });
    searchItems.length = 0;
    prsByNumber[42] = defaultPr("acme", "web", 42, { state: "closed", closed_at: "2026-03-17T10:00:00Z" });
    await manager.sync({ connections: [connection] });
    await manager.sync({ connections: [connection] });
    expect(onAutomationClosure).toHaveBeenCalledTimes(2);
    expect(onAutomationClosure.mock.calls[0]?.[0].id).toBe(onAutomationClosure.mock.calls[1]?.[0].id);
  });
  test("does not resolve a reference after its connection moves to another profile", async () => {
    const searchItems = [searchItem("acme", "web", 42)];
    const prsByNumber = { 42: defaultPr("acme", "web", 42) };
    const onAutomationClosure = vi.fn().mockResolvedValue(undefined);
    const { manager, fetchImpl } = createManager({
      fetchOverrides: { searchItems, prsByNumber },
      wantsAutomationClosure: () => true,
      onAutomationClosure,
    });
    await manager.sync({ connections: [connection] });
    searchItems.length = 0;
    fetchImpl.mockClear();
    await manager.sync({ connections: [{ ...connection, profileId: "other" }] });
    expect(onAutomationClosure).not.toHaveBeenCalled();
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes("/pulls/42"))).toBe(false);
  });
  test("does not interpret a failed inbox poll as a closed PR", async () => {
    const searchItems = [searchItem("acme", "web", 42)];
    const prsByNumber = { 42: defaultPr("acme", "web", 42) };
    const onAutomationClosure = vi.fn().mockResolvedValue(undefined);
    const { manager, fetchImpl } = createManager({
      fetchOverrides: { searchItems, prsByNumber },
      wantsAutomationClosure: () => true,
      onAutomationClosure,
    });
    await manager.sync({ connections: [connection] });
    const original = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation(async (url, options) => {
      if (String(url).includes("/search/issues")) throw new Error("offline");
      return original(url, options);
    });
    fetchImpl.mockClear();
    await manager.sync({ connections: [connection] });
    expect(onAutomationClosure).not.toHaveBeenCalled();
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes("/pulls/42"))).toBe(false);
  });
  test("discards workspace reviewer verification after connection invalidation", async () => {
    const { manager } = createManager();
    manager.api.getPullRequest = vi.fn(async () => defaultPr("acme", "web", 44));
    manager.api.getPullRequestReviewerPermission = vi.fn(async () => {
      manager.invalidateConnection(connection.id, "default");
      return { id: 8, login: "reviewer" };
    });

    await expect(
      manager.inspectWorkspaceReviewRequest(connection, "token", "acme", "web", 44, "reviewer"),
    ).rejects.toThrow("The GitHub connection changed while verifying the reviewer");
  });

  test("does not probe vanished PRs when no enabled rule needs closure events", async () => {
    const searchItems = [searchItem("acme", "web", 42)];
    const prsByNumber = { 42: defaultPr("acme", "web", 42) };
    let enabled = true;
    const onAutomationClosure = vi.fn().mockResolvedValue(undefined);
    const { manager, fetchImpl } = createManager({
      fetchOverrides: { searchItems, prsByNumber },
      wantsAutomationClosure: () => enabled,
      onAutomationClosure,
    });
    await manager.sync({ connections: [connection] });
    searchItems.length = 0;
    enabled = false;
    fetchImpl.mockClear();
    await manager.sync({ connections: [connection] });
    expect(onAutomationClosure).not.toHaveBeenCalled();
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes("/pulls/42"))).toBe(false);
  });
});

describe("GitHubManager authenticated identity cache", () => {
  test("coalesces identity requests and invalidates by profile, host, and token fingerprint", async () => {
    const { manager } = createManager();
    const getAuthenticatedUser = vi.fn().mockResolvedValue({ id: 7, login: "octocat" });
    manager.api.getAuthenticatedUser = getAuthenticatedUser;
    const baseConnection = { id: "gh-main", profileId: "work", hostUrl: "https://github.com" };

    const [first, coalesced] = await Promise.all([
      manager._getAuthenticatedUserIdentity(baseConnection, "token-one"),
      manager._getAuthenticatedUserIdentity(baseConnection, "token-one"),
    ]);
    expect(first).toEqual({ id: "7", login: "octocat" });
    expect(coalesced).toEqual(first);
    expect(await manager._getAuthenticatedUserIdentity(baseConnection, "token-one")).toEqual(first);
    expect(getAuthenticatedUser).toHaveBeenCalledTimes(1);

    await manager._getAuthenticatedUserIdentity(baseConnection, "token-two");
    await manager._getAuthenticatedUserIdentity({ ...baseConnection, hostUrl: "https://ghe.example" }, "token-two");
    await manager._getAuthenticatedUserIdentity({ ...baseConnection, profileId: "other" }, "token-two");
    expect(getAuthenticatedUser).toHaveBeenCalledTimes(4);
  });

  test.each(["node-id", "0", "-8", Number.MAX_SAFE_INTEGER + 1])(
    "keeps the login but omits an invalid REST account ID (%s)",
    async (id) => {
      const { manager } = createManager();
      manager.api.getAuthenticatedUser = vi.fn().mockResolvedValue({ id, login: "octocat" });
      await expect(
        manager._getAuthenticatedUserIdentity({ id: "gh-main", profileId: "work" }, "token"),
      ).resolves.toEqual({ login: "octocat" });
    },
  );

  test("discards a late identity response for a superseded token", async () => {
    const { manager } = createManager();
    let finishOldRead!: (value: { id: number; login: string }) => void;
    const getAuthenticatedUser = vi
      .fn()
      .mockReturnValueOnce(new Promise((resolve) => (finishOldRead = resolve)))
      .mockResolvedValueOnce({ id: 8, login: "current-account" });
    manager.api.getAuthenticatedUser = getAuthenticatedUser;
    const account = { id: "gh-main", profileId: "work", hostUrl: "https://github.com" };
    const old = manager._getAuthenticatedUserIdentity(account, "old-token");
    const current = manager._getAuthenticatedUserIdentity(account, "replacement-token");
    await expect(current).resolves.toEqual({ id: "8", login: "current-account" });
    finishOldRead({ id: 7, login: "old-account" });
    await expect(old).resolves.toBeNull();
    await expect(manager._getAuthenticatedUserIdentity(account, "replacement-token")).resolves.toEqual({
      id: "8",
      login: "current-account",
    });
    expect(getAuthenticatedUser).toHaveBeenCalledTimes(2);
  });

  test("keeps lookup failures unknown briefly, then retries and caches success", async () => {
    let now = 0;
    const { manager } = createManager({ now: () => now });
    const getAuthenticatedUser = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("temporary API failure");
      })
      .mockResolvedValueOnce({ id: 7, login: "octocat" });
    manager.api.getAuthenticatedUser = getAuthenticatedUser;
    const baseConnection = { id: "gh-main", profileId: "work", hostUrl: "https://github.com" };

    expect(await manager._getAuthenticatedUserIdentity(baseConnection, "token-one")).toBeNull();
    expect(await manager._getAuthenticatedUserIdentity(baseConnection, "token-one")).toBeNull();
    expect(getAuthenticatedUser).toHaveBeenCalledTimes(1);
    now = 30_000;
    expect(await manager._getAuthenticatedUserIdentity(baseConnection, "token-one")).toEqual({
      id: "7",
      login: "octocat",
    });
    expect(await manager._getAuthenticatedUserIdentity(baseConnection, "token-one")).toEqual({
      id: "7",
      login: "octocat",
    });
    expect(getAuthenticatedUser).toHaveBeenCalledTimes(2);
  });
});

test.each([
  ["2026-03-17T10:03:00Z", "merged", "2026-03-17T10:03:00Z", false],
  ["invalid", "closed", "2026-03-17T10:04:00Z", false],
  ["invalid", "closed", "2026-03-17T10:04:00Z", true],
  ["invalid", "closed", "2026-03-17T10:04:00Z", true, "acme/other"],
])(
  "follows a PR outside inbox search and reports %s as %s at %s (rotate again: %s, repository: %s)",
  async (mergedAt, state, at, rotateAgain, workspaceRepository = "acme/web") => {
    const secrets = { "cred:gh-main": "first-token" };
    const pr = defaultPr("acme", "web", 42, { user: { login: "bob", name: "Bob" } });
    pr.base.repo.full_name = "acme/web";
    const { manager, fetchImpl } = createManager({ secrets, fetchOverrides: { prsByNumber: { 42: pr } } });
    const target = (
      await manager.findPullRequestByReference(connection, secrets["cred:gh-main"], "acme/web#42", "", [])
    ).result;
    expect(target.followed).toBe(false);
    await manager.setPullRequestFollow(connection, target, true);
    expect(manager.isPullRequestFollowed(connection, target.prKey)).toBe(true);
    const input = { connections: [connection] };
    const first = await manager.sync(input);
    expect(first).toMatchObject({
      inbox: { recentlyUpdated: [{ prKey: target.prKey }] },
      reviewActivity: [],
    });
    pr.head.sha = "second-head";
    pr.updated_at = "2026-03-17T10:01:00Z";
    const updated = await manager.sync(input);
    expect(updated.reviewActivity).toMatchObject([{ kind: "pr-source-updated", prKey: target.prKey }]);
    expect((await manager.sync(input)).reviewActivity).toEqual(updated.reviewActivity);
    secrets["cred:gh-main"] = "replacement-token";
    pr.head.sha = "third-head";
    pr.updated_at = "2026-03-17T10:02:00Z";
    expect((await manager.sync(input)).reviewActivity).toEqual(updated.reviewActivity);
    pr.state = "closed";
    pr.merged_at = mergedAt;
    pr.closed_at = "2026-03-17T10:04:00Z";
    const merged = await manager.sync(input);
    expect(merged.inbox).toMatchObject({ recentlyUpdated: [] });
    expect(merged.reviewActivity).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "pr-merge-status-changed", title: `acme/web #42 was ${state}`, at }),
      ]),
    );
    expect((await manager.sync(input)).reviewActivity).toEqual(merged.reviewActivity);
    if (state === "closed") {
      if (rotateAgain) secrets["cred:gh-main"] = "third-token";
      pr.merged_at = pr.closed_at;
      const confirmedMerge = await manager.sync(input);
      if (rotateAgain) {
        expect(confirmedMerge.reviewActivity).toEqual(merged.reviewActivity);
      } else {
        expect(confirmedMerge.reviewActivity).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ kind: "pr-merge-status-changed", title: "acme/web #42 was merged" }),
            expect.objectContaining({ kind: "pr-merge-status-changed", title: "acme/web #42 was closed" }),
          ]),
        );
      }
      expect((await manager.sync(input)).reviewActivity).toEqual(confirmedMerge.reviewActivity);
    }
    await expect(
      manager.unfollowPullRequestByReference(connection, "https://ghe.example/acme/web/pull/42"),
    ).rejects.toThrow("selected GitHub host");
    await manager.unfollowPullRequestByReference({ ...connection, currentUserLogin: "different-user" }, "acme/web#42");
    expect(manager.isPullRequestFollowed(connection, target.prKey)).toBe(true);
    fetchImpl.mockClear();
    await manager.unfollowPullRequestByReference(
      { ...connection, repositoryFilters: ["different/repo"] },
      "ACME/Web#42",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(manager.isPullRequestFollowed(connection, target.prKey)).toBe(false);
    fetchImpl.mockClear();
    const afterUnfollow = await manager.sync({
      ...input,
      workspaces: rotateAgain
        ? [
            {
              id: "linked-review",
              review: {
                provider: "github",
                connectionId: connection.id,
                prKey: target.prKey,
                repository: { fullName: workspaceRepository },
                pullRequest: { number: 42 },
              },
            },
          ]
        : [],
    });
    if (rotateAgain && workspaceRepository === "acme/web") {
      expect(afterUnfollow.pullRequests).toHaveProperty([target.prKey]);
      expect(afterUnfollow.inbox).toMatchObject({ recentlyUpdated: [] });
    } else {
      expect(afterUnfollow.pullRequests).not.toHaveProperty([target.prKey]);
    }
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes("/pulls/42"))).toBe(false);
  },
);

describe("followed PR closure across restarts", () => {
  async function followedThenRestarted(state: "open" | "merged" | "closed") {
    const pr = defaultPr("acme", "web", 42, { user: { login: "bob", name: "Bob" } });
    const first = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
    const { result } = await first.manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", []);
    await first.manager.setPullRequestFollow(connection, result, true);
    expect((await first.manager.sync({ connections: [connection] })).reviewActivity).toEqual([]);
    expect(first.reviewStore.getTrackedPullRequest(result.prKey).githubFollowState).toBe("open");

    // The app is closed while the PR changes; a new manager has no in-memory poll.
    if (state !== "open") {
      pr.state = "closed";
      pr.closed_at = "2026-03-17T09:30:00Z";
      if (state === "merged") pr.merged_at = "2026-03-17T09:30:00Z";
      pr.updated_at = "2026-03-17T09:30:00Z";
    }
    const delivered: unknown[][] = [];
    const restarted = createManager({
      trackedPullRequests: first.reviewStore.getState().trackedPullRequests,
      fetchOverrides: { prsByNumber: { 42: pr } },
      onReviewActivity: (events) => delivered.push(events as unknown[]),
    });
    Object.assign(restarted.reviewStore.getState().connections, first.reviewStore.getState().connections);
    return { prKey: result.prKey, restarted, delivered };
  }

  test.each(["merged", "closed"] as const)("reports a PR %s while the app was closed exactly once", async (state) => {
    const { prKey, restarted, delivered } = await followedThenRestarted(state);
    const input = { connections: [connection] };
    const after = await restarted.manager.sync(input);
    expect(after.reviewActivity).toEqual([
      expect.objectContaining({ prKey, kind: "pr-merge-status-changed", title: `acme/web #42 was ${state}` }),
    ]);
    expect(restarted.reviewStore.getTrackedPullRequest(prKey).githubFollowState).toBe(state);
    expect((await restarted.manager.sync(input)).reviewActivity).toEqual(after.reviewActivity);
    expect(delivered.flat()).toHaveLength(1);
  });

  test("a restart while the followed PR stays open reports nothing", async () => {
    const { restarted, delivered } = await followedThenRestarted("open");
    expect((await restarted.manager.sync({ connections: [connection] })).reviewActivity).toEqual([]);
    expect(delivered).toEqual([]);
  });
});

test("sync keeps a mark-seen and a review-workspace release made while it was polling", async () => {
  const pr = defaultPr("acme", "web", 42);
  const { manager, reviewStore } = createManager({
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
  });
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  await reviewStore.upsertTrackedPullRequest(prKey, {
    lastSeenActivityAt: "2026-03-17T08:00:00.000Z",
    reviewWorkspaceId: "old-review",
  });
  // The bridge sync runs after the poll read the tracked record and before it is
  // persisted: the user marks the PR seen and its review workspace is detached then.
  manager.reviewBridgeStore = {
    syncPullRequest: async () => {
      await reviewStore.upsertTrackedPullRequest(prKey, {
        lastSeenActivityAt: "2026-03-17T09:59:00.000Z",
        reviewWorkspaceId: "",
      });
    },
  } as unknown as typeof manager.reviewBridgeStore;

  await manager.sync({ connections: [connection] });

  expect(reviewStore.getTrackedPullRequest(prKey)).toMatchObject({
    lastSeenActivityAt: "2026-03-17T09:59:00.000Z",
    reviewWorkspaceId: "",
    lastHeadSha: "sha-1",
  });
});

test("drops cached details when GitHub stops returning a followed PR", async () => {
  const pr = defaultPr("acme", "web", 42, { id: 700, node_id: "original-node", user: { login: "bob" } });
  const { manager } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const { result } = await manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", []);
  await manager.setPullRequestFollow(connection, result, true);
  const input = { connections: [connection] };
  expect((await manager.sync(input)).pullRequests).toHaveProperty([result.prKey]);
  pr.head.sha = "updated-head";
  pr.updated_at = "2026-03-17T10:01:00Z";
  expect((await manager.sync(input)).reviewActivity).toMatchObject([
    { prKey: result.prKey, kind: "pr-source-updated" },
  ]);
  const api = manager.api as ReturnType<typeof createGitHubApi>;
  vi.spyOn(api, "getPullRequest").mockRejectedValueOnce(
    new GitHubHttpError(new Response(null, { status: 404 }), "Not found"),
  );
  const rejected = await manager.sync(input);
  expect(rejected.pullRequests).not.toHaveProperty([result.prKey]);
  expect(rejected.reviewActivity).toEqual([]);
  expect(manager.isPullRequestFollowed(connection, result.prKey)).toBe(true);
});

test("a stale poll cannot clear the baseline of a replacement follow", async () => {
  const pr = defaultPr("acme", "web", 42, { id: 700, node_id: "original-node", user: { login: "bob" } });
  const { manager, reviewStore } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const { result } = await manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", []);
  await manager.setPullRequestFollow(connection, result, true);
  const input = { connections: [connection] };
  await manager.sync(input);
  const original = reviewStore.getTrackedPullRequest(result.prKey).githubFollow;
  const upsert = reviewStore.upsertTrackedPullRequest.bind(reviewStore);
  vi.spyOn(reviewStore, "upsertTrackedPullRequest").mockImplementation(async (key, patch, assertCurrent) => {
    if (key === result.prKey && patch.githubFollowBaseline === null) {
      await upsert(key, {
        githubFollow: { ...original, generation: "replacement" },
        githubFollowBaseline: "replacement",
      });
    }
    return upsert(key, patch, assertCurrent);
  });
  const api = manager.api as ReturnType<typeof createGitHubApi>;
  vi.spyOn(api, "getPullRequest").mockRejectedValueOnce(
    new GitHubHttpError(new Response(null, { status: 404 }), "Not found"),
  );
  expect((await manager.sync(input)).pullRequests).not.toHaveProperty([result.prKey]);
  expect(reviewStore.getTrackedPullRequest(result.prKey)).toMatchObject({ githubFollowBaseline: "replacement" });
});

test("a successful poll does not commit the baseline of a superseded follow", async () => {
  const pr = defaultPr("acme", "web", 42, { id: 700, node_id: "original-node", user: { login: "bob" } });
  const { manager, reviewStore } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const { result } = await manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", []);
  await manager.setPullRequestFollow(connection, result, true);
  const input = { connections: [connection] };
  await manager.sync(input);
  const original = reviewStore.getTrackedPullRequest(result.prKey).githubFollow;
  const upsert = reviewStore.upsertTrackedPullRequest.bind(reviewStore);
  vi.spyOn(reviewStore, "upsertTrackedPullRequest").mockImplementation(async (key, patch, assertCurrent) => {
    if (key === result.prKey && patch.githubFollowBaseline === original.generation) {
      await upsert(key, { githubFollow: { ...original, generation: "replacement" }, githubFollowBaseline: null });
    }
    return upsert(key, patch, assertCurrent);
  });
  pr.head.sha = "updated-head";
  pr.updated_at = "2026-03-17T10:01:00Z";
  const snapshot = await manager.sync(input);
  expect(snapshot.reviewActivity).toEqual([]);
  expect(snapshot.inbox).toMatchObject({ recentlyUpdated: [] });
  expect(snapshot.pullRequests).not.toHaveProperty([result.prKey]);
  expect(reviewStore.getTrackedPullRequest(result.prKey)).toMatchObject({
    githubFollow: { generation: "replacement" },
    githubFollowBaseline: null,
  });
});

test.each(["unfollowed", "repository mismatch"])(
  "does not restore a followed PR from the transient inbox fallback (%s)",
  async (change) => {
    const pr = defaultPr("acme", "web", 42, { id: 700, node_id: "original-node", user: { login: "bob" } });
    const { manager, reviewStore } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
    const { result } = await manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", []);
    await manager.setPullRequestFollow(connection, result, true);
    const input = { connections: [connection] };
    expect((await manager.sync(input)).pullRequests).toHaveProperty([result.prKey]);
    if (change === "unfollowed") {
      await manager.unfollowPullRequestByReference(connection, "acme/web#42");
    } else {
      const followed = reviewStore.getTrackedPullRequest(result.prKey)?.githubFollow;
      await reviewStore.upsertTrackedPullRequest(result.prKey, {
        githubFollow: { ...followed, repositoryId: "999" },
      });
    }
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    vi.spyOn(api, "searchPullRequests").mockRejectedValue(
      new GitHubHttpError(new Response(null, { status: 503 }), "Unavailable"),
    );
    const snapshot = await manager.sync(input);
    expect(snapshot.pullRequests).not.toHaveProperty([result.prKey]);
    expect(snapshot.inbox).toMatchObject({ recentlyUpdated: [] });
  },
);

test("does not restore an unavailable followed PR after a later PR fails to load", async () => {
  const first = defaultPr("acme", "web", 42, { id: 700, node_id: "original-node", user: { login: "bob" } });
  const { manager } = createManager({
    fetchOverrides: {
      searchItems: [searchItem("acme", "web", 42), searchItem("acme", "web", 43)],
      prsByNumber: { 42: first, 43: defaultPr("acme", "web", 43, { user: { login: "bob" } }) },
    },
  });
  const { result } = await manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", []);
  await manager.setPullRequestFollow(connection, result, true);
  const input = { connections: [connection] };
  expect((await manager.sync(input)).pullRequests).toHaveProperty([result.prKey]);
  const api = manager.api as ReturnType<typeof createGitHubApi>;
  const getPullRequest = vi
    .spyOn(api, "getPullRequest")
    .mockRejectedValueOnce(new GitHubHttpError(new Response(null, { status: 404 }), "Not found"))
    .mockRejectedValueOnce(new GitHubHttpError(new Response(null, { status: 503 }), "Unavailable"));
  const snapshot = await manager.sync(input);
  expect(getPullRequest.mock.calls.map((call) => call[4])).toEqual([42, 43]);
  expect(snapshot.pullRequests).not.toHaveProperty([result.prKey]);
  expect(snapshot.inbox).toMatchObject({ recentlyUpdated: [{ prKey: "gh-main:acme/web:43" }] });
});

test("polling rejects a replacement repository for an open GitHub review", async () => {
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const pr = defaultPr("acme", "web", 42, { id: 700, node_id: "pr-node" });
  const { manager } = createManager({
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
  });
  const workspaces = [
    {
      id: "review",
      cwd: "/review",
      profileId: "default",
      review: {
        provider: "github",
        prKey,
        connectionId: connection.id,
        repository: { fullName: "acme/web", id: String(pr.base.repo.id) },
        pullRequest: { number: 42, nodeId: "pr-node", restId: 700 },
      },
    },
  ];
  await manager.sync({ connections: [connection], workspaces });
  expect(manager.getSnapshot().pullRequests[prKey]).toBeDefined();
  pr.base.repo.id += 1;
  await manager.sync({ connections: [connection], workspaces });
  expect(manager.getSnapshot().pullRequests[prKey]).toBeUndefined();
});

test.each(["PR", "repository"])("does not poll a replacement %s as the same followed GitHub PR", async (changed) => {
  const pr = defaultPr("acme", "web", 42, { id: 700, node_id: "original-node", user: { login: "bob" } });
  const { manager } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const lookup = async () =>
    (await manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", [])).result;
  const original = await lookup();
  await manager.setPullRequestFollow(connection, original, true, undefined, { repositoryId: String(pr.base.repo.id) });
  expect(original.pullRequestRestId).toBe(700);
  await expect(
    manager.unfollowPullRequestByReference(connection, "acme/web#42", "original-node", undefined, 701),
  ).rejects.toThrow("The followed GitHub pull request changed");
  await expect(manager.sync({ connections: [connection] })).resolves.toMatchObject({
    inbox: { recentlyUpdated: [{ prKey: original.prKey }] },
  });
  if (changed === "PR") pr.id = 701;
  else pr.base.repo.id += 1;
  await expect(manager.sync({ connections: [connection] })).resolves.toMatchObject({
    inbox: { recentlyUpdated: [] },
    reviewActivity: [],
  });
  await expect(lookup()).resolves.toMatchObject({ pullRequestRestId: pr.id, followed: false });
});

test("uses one follow record after a GitHub repository case change", async () => {
  const pr = defaultPr("acme", "web", 42, { id: 700, node_id: "original-node" });
  const { manager, reviewStore } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const { result } = await manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", []);
  await manager.setPullRequestFollow(connection, result, true);
  const alias = createPullRequestKey(connection.id, "Acme", "Web", 42);
  await manager.setPullRequestFollow(connection, { ...result, repository: "Acme/Web", prKey: alias }, true, undefined, {
    repositoryId: String(pr.base.repo.id),
  });
  expect(manager.isPullRequestFollowed(connection, alias, result.pullRequestNodeId, result.pullRequestRestId)).toBe(
    true,
  );
  expect(reviewStore.getTrackedPullRequest(alias)?.githubFollow).toBeUndefined();
  expect(reviewStore.getTrackedPullRequest(result.prKey)?.githubFollow).toMatchObject({
    repositoryId: String(pr.base.repo.id),
  });
});

test("does not partially remove an ambiguous GitHub follow across repository aliases", async () => {
  const pr = defaultPr("acme", "web", 42, { id: 700, node_id: "original-node" });
  const { manager, reviewStore } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const { result } = await manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", []);
  await manager.setPullRequestFollow(connection, result, true);
  const original = reviewStore.getTrackedPullRequest(result.prKey)?.githubFollow;
  const alias = createPullRequestKey(connection.id, "Acme", "Web", 42);
  await reviewStore.upsertTrackedPullRequest(alias, {
    connectionId: connection.id,
    githubFollow: { ...original, repository: "Acme/Web", restId: 701 },
  });

  await expect(
    manager.unfollowPullRequestByReference(connection, "acme/web#42", "original-node", undefined, 700),
  ).rejects.toThrow("More than one followed GitHub pull request matches this address");
  expect(reviewStore.getTrackedPullRequest(result.prKey)?.githubFollow).toEqual(original);
  expect(reviewStore.getTrackedPullRequest(alias)?.githubFollow).toMatchObject({ restId: 701 });
  const snapshot = await manager.sync({ connections: [connection] });
  expect(snapshot.inbox).toMatchObject({ recentlyUpdated: [] });
  expect(snapshot.pullRequests).not.toHaveProperty([result.prKey]);
  expect(snapshot.pullRequests).not.toHaveProperty([alias]);
});

test("does not apply an existing follow to a different GitHub pull request node", async () => {
  const pr = defaultPr("acme", "web", 42, { node_id: "original-node", user: { login: "bob" } });
  const { manager, reviewStore } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const lookup = async () =>
    (await manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", [])).result;
  const original = await lookup();
  await manager.setPullRequestFollow(connection, original, true);
  const input = { connections: [connection] };
  await expect(manager.sync(input)).resolves.toMatchObject({ inbox: { recentlyUpdated: [{ prKey: original.prKey }] } });

  pr.node_id = "replacement-node";
  pr.head.sha = "new-head";
  await expect(manager.sync(input)).resolves.toMatchObject({ inbox: { recentlyUpdated: [] }, reviewActivity: [] });
  const replacement = await lookup();
  expect(replacement.followed).toBe(false);
  await manager.setPullRequestFollow(connection, replacement, true);
  await expect(
    manager.unfollowPullRequestByReference(connection, "acme/web#42", original.pullRequestNodeId),
  ).rejects.toThrow("followed GitHub pull request changed");
  const write = reviewStore.upsertTrackedPullRequest;
  const tracked = reviewStore.getTrackedPullRequest(replacement.prKey);
  vi.spyOn(reviewStore, "upsertTrackedPullRequest").mockImplementationOnce(async (key, patch, assertCurrent) => {
    await write(key, { githubFollow: { ...tracked.githubFollow, generation: "new-generation" } });
    await write(key, patch, assertCurrent);
  });
  await expect(
    manager.unfollowPullRequestByReference(connection, "acme/web#42", replacement.pullRequestNodeId),
  ).rejects.toThrow("followed GitHub pull request changed");
  expect(reviewStore.getTrackedPullRequest(replacement.prKey).githubFollow).toMatchObject({
    generation: "new-generation",
  });
  await expect(manager.sync(input)).resolves.toMatchObject({
    inbox: { recentlyUpdated: [{ prKey: replacement.prKey }] },
    reviewActivity: [],
  });
});

test("notifies verified merge queue entries and keeps the baseline across incomplete reads", async () => {
  const secrets = { "cred:gh-main": "first-token" };
  const pr = defaultPr("acme", "web", 42, { node_id: "pull-node", user: { login: "bob", name: "Bob" } });
  pr.base.repo.full_name = "acme/web";
  const entry = { id: "queue-one", enqueuedAt: "2026-03-17T10:01:00Z" };
  const node = {
    id: "pull-node",
    headRefOid: pr.head.sha,
    baseRefOid: pr.base.sha,
    baseRefName: pr.base.ref,
    state: "OPEN",
    mergeQueueEntry: null as typeof entry | null,
  };
  let graphQLResponse: unknown = { data: { node } };
  const { manager, fetchImpl } = createManager({
    secrets,
    fetchOverrides: { prsByNumber: { 42: pr }, graphQLResponse: () => graphQLResponse },
  });
  const target = (await manager.findPullRequestByReference(connection, secrets["cred:gh-main"], "acme/web#42", "", []))
    .result;
  await manager.setPullRequestFollow(connection, target, true);
  const input = { connections: [connection] };
  expect((await manager.sync(input)).reviewActivity).toEqual([]);

  graphQLResponse = { data: { node: { ...node, headRefOid: "another-head", mergeQueueEntry: entry } } };
  expect((await manager.sync(input)).reviewActivity).toEqual([]);
  graphQLResponse = { data: { node: { ...node, baseRefName: "release", mergeQueueEntry: entry } } };
  expect((await manager.sync(input)).reviewActivity).toEqual([]);
  graphQLResponse = { data: { node: { ...node, mergeQueueEntry: entry } }, errors: [{ message: "partial" }] };
  expect((await manager.sync(input)).reviewActivity).toEqual([]);

  node.mergeQueueEntry = entry;
  graphQLResponse = { data: { node } };
  const queued = (await manager.sync(input)).reviewActivity;
  expect(queued).toMatchObject([{ kind: "pr-merge-queued", at: "2026-03-17T10:01:00.000Z", prKey: target.prKey }]);
  expect(
    JSON.parse(
      String((fetchImpl.mock.calls.find(([url]) => String(url).endsWith("/graphql"))?.[1] as { body?: string })?.body),
    ).variables,
  ).toEqual({ id: "pull-node" });
  expect((await manager.sync(input)).reviewActivity).toEqual(queued);

  secrets["cred:gh-main"] = "replacement-token";
  node.mergeQueueEntry = { id: "queue-two", enqueuedAt: "2026-03-17T10:02:00Z" };
  expect((await manager.sync(input)).reviewActivity).toEqual(queued);
  node.mergeQueueEntry = null;
  expect((await manager.sync(input)).reviewActivity).toEqual(queued);
  node.mergeQueueEntry = { id: "queue-three", enqueuedAt: "2026-03-17T10:03:00Z" };
  expect((await manager.sync(input)).reviewActivity).toMatchObject([
    { kind: "pr-merge-queued", at: "2026-03-17T10:03:00.000Z" },
    { kind: "pr-merge-queued", at: "2026-03-17T10:01:00.000Z" },
  ]);

  const beforeUnfollow = (await manager.sync(input)).reviewActivity;
  manager.api.getFollowedMergeQueueEntry = vi.fn(async () => {
    await manager.unfollowPullRequestByReference(connection, "acme/web#42", "pull-node");
    return { id: "late-queue-entry", enqueuedAt: "2026-03-17T10:04:00Z" };
  });
  expect(await manager.sync(input)).toMatchObject({
    reviewActivity: beforeUnfollow,
    inbox: { recentlyUpdated: [] },
  });
});

test("notifies once when reviewers are added to a followed GitHub PR", async () => {
  const secrets = { "cred:gh-main": "first-token" };
  const pr = defaultPr("acme", "web", 42, { user: { login: "bob", name: "Bob" } });
  pr.base.repo.full_name = "acme/web";
  const { manager } = createManager({ secrets, fetchOverrides: { prsByNumber: { 42: pr } } });
  const target = (await manager.findPullRequestByReference(connection, secrets["cred:gh-main"], "acme/web#42", "", []))
    .result;
  await manager.setPullRequestFollow(connection, target, true);
  const requested = vi.fn().mockResolvedValue({ users: [{ login: "Alice" }], teams: [] });
  manager.api.listRequestedReviewers = requested;
  const input = { connections: [connection] };
  expect((await manager.sync(input)).reviewActivity).toEqual([]);

  requested.mockRejectedValueOnce(new Error("Temporary request failure"));
  expect((await manager.sync(input)).reviewActivity).toEqual([]);
  requested.mockImplementationOnce(async (_connection, _token, _owner, _repo, _number, onIncomplete) => {
    onIncomplete?.();
    return { users: [], teams: [] };
  });
  expect((await manager.sync(input)).reviewActivity).toEqual([]);
  requested.mockResolvedValue({ users: [{ login: "alice" }, { login: "Bob" }], teams: [{ slug: "release" }] });
  const added = (await manager.sync(input)).reviewActivity;
  expect(added).toMatchObject([{ kind: "pr-reviewer-requested", body: "@bob, team release", prKey: target.prKey }]);
  expect((await manager.sync(input)).reviewActivity).toEqual(added);

  secrets["cred:gh-main"] = "replacement-token";
  requested.mockResolvedValue({ users: [{ login: "new-reviewer" }], teams: [] });
  expect((await manager.sync(input)).reviewActivity).toEqual(added);
});

test("notifies followed GitHub PR check transitions on the same head and ignores incomplete results", async () => {
  const pr = defaultPr("acme", "web", 42, { user: { login: "bob", name: "Bob" } });
  pr.base.repo.full_name = "acme/web";
  const { manager, fetchImpl } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const original = fetchImpl.getMockImplementation()!;
  let conclusion = "pending";
  let partial = false;
  fetchImpl.mockImplementation((url, options) => {
    if (String(url).includes("/check-runs")) {
      return Promise.resolve(jsonOk({ total_count: partial ? 2 : 1, check_runs: [{ id: 1, conclusion }] }));
    }
    if (String(url).includes("/status?")) return Promise.resolve(jsonOk({ total_count: 0, statuses: [] }));
    return original(url, options);
  });
  const target = (await manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", [])).result;
  await manager.setPullRequestFollow(connection, target, true);
  const input = { connections: [connection] };
  expect((await manager.sync(input)).reviewActivity).toEqual([]);
  conclusion = "failure";
  const failure = (await manager.sync(input)).reviewActivity;
  expect(failure).toMatchObject([{ kind: "pr-checks-failed", prKey: target.prKey }]);
  expect((await manager.sync(input)).reviewActivity).toEqual(failure);
  conclusion = "success";
  partial = true;
  const incomplete = await manager.sync(input);
  expect(incomplete.reviewActivity).toEqual(failure);
  expect(incomplete.pullRequests).toHaveProperty([target.prKey, "checks", "incomplete"], true);
  partial = false;
  const passed = (await manager.sync(input)).reviewActivity;
  expect(passed).toMatchObject([{ kind: "pr-checks-passed" }, { kind: "pr-checks-failed" }]);
  expect((await manager.sync(input)).reviewActivity).toEqual(passed);
  pr.head.sha = "new-head";
  conclusion = "failure";
  const next = (await manager.sync(input)).reviewActivity as Array<{ kind: string }>;
  expect(next.map(({ kind }) => kind)).toEqual(["pr-source-updated", "pr-checks-passed", "pr-checks-failed"]);
});

test("limits CI and merge queue probes for followed PRs and rotates the remainder", async () => {
  let now = Date.parse("2026-03-17T10:00:00Z");
  const prsByNumber = Object.fromEntries(
    Array.from({ length: 10 }, (_, index) => {
      const number = index + 1;
      return [
        number,
        defaultPr("acme", "web", number, {
          node_id: `pr-node-${number}`,
          user: { login: "bob" },
          base: {
            repo: { id: 501, owner: { login: "acme" }, name: "web", full_name: "acme/web" },
            ref: "main",
            sha: "sha-base",
          },
          head: { sha: `head-${number}`, ref: `branch-${number}` },
        }),
      ];
    }),
  );
  const { manager, fetchImpl } = createManager({ now: () => now, fetchOverrides: { prsByNumber } });
  const original = fetchImpl.getMockImplementation()!;
  fetchImpl.mockImplementation((url, options) => {
    if (String(url).includes("/check-runs")) return Promise.resolve(jsonOk({ total_count: 0, check_runs: [] }));
    if (String(url).includes("/status?")) return Promise.resolve(jsonOk({ total_count: 0, statuses: [] }));
    return original(url, options);
  });
  for (let number = 1; number <= 10; number++) {
    const { result } = await manager.findPullRequestByReference(connection, "ghp-token", `acme/web#${number}`, "", []);
    await manager.setPullRequestFollow(connection, result, true);
  }
  const checked = new Set<number>();
  const queueChecked = new Set<string>();
  for (let poll = 0; poll < 2; poll++) {
    fetchImpl.mockClear();
    now += 60_000;
    await manager.sync({ connections: [connection] });
    const checkRequests = fetchImpl.mock.calls.flatMap(([value]) => {
      const match = new URL(String(value)).pathname.match(/\/commits\/head-(\d+)\/check-runs$/);
      return match ? [Number(match[1])] : [];
    });
    expect(checkRequests).toHaveLength(8);
    const queueRequests = fetchImpl.mock.calls
      .filter(([url]) => String(url).endsWith("/graphql"))
      .map(([, options]) => JSON.parse(String((options as { body?: string })?.body)).variables.id as string);
    expect(queueRequests).toEqual(checkRequests.map((number) => `pr-node-${number}`));
    for (const id of queueRequests) queueChecked.add(id);
    for (const number of checkRequests) checked.add(number);
  }
  expect(checked.size).toBe(10);
  expect(queueChecked.size).toBe(10);
});

test("verifies the GitHub cleanup status with a direct read of the linked repository and revision", async () => {
  const sha = "a".repeat(40);
  const pr = defaultPr("acme", "web", 42, {
    head: { sha, ref: "feature/fix" },
    state: "closed",
    id: 700,
    node_id: "pr-node",
  });
  const { manager, fetchImpl } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const read = (repoId = "", sourceBranch?: string, nodeId?: string, restId?: number) =>
    manager.verifyClosedPullRequestForCleanup(
      connection,
      "ghp-token",
      "acme/web",
      42,
      repoId,
      sourceBranch,
      nodeId,
      restId,
    );

  await expect(read()).resolves.toMatchObject({ headSha: sha, nodeId: "pr-node", repositoryId: "501", restId: 700 });
  expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(["/repos/acme/web/pulls/42"]);
  await expect(read("501", "feature/fix")).resolves.toMatchObject({
    headSha: sha,
    nodeId: "pr-node",
    repositoryId: "501",
  });
  await expect(read("501", "feature/different")).rejects.toThrow("source branch");
  await expect(read("different-id")).rejects.toThrow("did not confirm");
  await expect(read("501", "feature/fix", "pr-node")).resolves.toMatchObject({
    headSha: sha,
    nodeId: "pr-node",
    repositoryId: "501",
  });
  await expect(read("501", "feature/fix", "different-node")).rejects.toThrow("did not confirm");
  await expect(read("501", "feature/fix", "pr-node", 701)).rejects.toThrow("did not confirm");
  pr.state = "open";
  await expect(read("501")).rejects.toThrow("still open");
  pr.state = "closed";
  pr.head.sha = "unverified";
  await expect(read("501")).rejects.toThrow("source commit");
});

test("inbox polling keeps pending stack registration private and does not overwrite it", async () => {
  const prKey = createPullRequestKey(connection.id, "acme", "web", 42);
  const registration = { accountId: "16" };
  const { manager, reviewStore } = createManager({
    trackedPullRequests: { [prKey]: { githubPendingStackRegistration: registration } },
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: defaultPr("acme", "web", 42) } },
  });
  const result = await manager.sync({ connections: [connection] });
  expect(result.trackedPullRequests).toHaveProperty([prKey]);
  expect(result.trackedPullRequests).not.toHaveProperty([prKey, "githubPendingStackRegistration"]);
  expect(reviewStore.getTrackedPullRequest(prKey)?.githubPendingStackRegistration).toEqual(registration);
});

test("preserves verified live PR status when the asynchronous merge receipt is unavailable", async () => {
  const pr = defaultPr("acme", "web", 42, { node_id: "node-42" });
  const { manager } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const receipt = vi.fn().mockResolvedValue({ status: "not-found" });
  const queue = vi.fn().mockResolvedValue({ id: "queue-42", enqueuedAt: "2026-03-17T10:00:00Z" });
  const discussion = vi.fn().mockResolvedValue([]);
  manager.api.listIssueComments = discussion;
  manager.api.getAsyncMergeRequestResult = receipt;
  manager.api.getFollowedMergeQueueEntry = queue;
  const mergeRequestId = "630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42";
  const lookup = () =>
    manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", [], { mergeRequestId });
  await expect(lookup()).resolves.toMatchObject({
    result: { mergeRequest: { request: { status: "not-found" }, pullRequestState: "open", queue: "enqueued" } },
  });
  expect(receipt).toHaveBeenLastCalledWith(
    connection,
    "ghp-token",
    "acme",
    "web",
    42,
    mergeRequestId,
    expect.any(AbortSignal),
  );
  expect(queue).toHaveBeenLastCalledWith(
    connection,
    "ghp-token",
    { nodeId: "node-42", headSha: pr.head.sha, baseSha: pr.base.sha, baseBranch: pr.base.ref },
    expect.any(AbortSignal),
  );
  expect(discussion).not.toHaveBeenCalled();

  manager.api.getPullRequestStack = vi.fn().mockResolvedValue(undefined);
  const preview = await manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", [], {
    includeStack: true,
  });
  expect(preview?.result).toMatchObject({ mergeQueue: "enqueued" });
  expect(preview?.result).not.toHaveProperty("mergeRequest");
  expect(receipt).toHaveBeenCalledTimes(1);

  receipt.mockImplementationOnce(async () => {
    await Promise.resolve();
    pr.state = "closed";
    pr.merged_at = "2026-03-17T10:01:00Z";
    return { status: "not-found" };
  });
  await expect(lookup()).resolves.toMatchObject({
    result: { mergeRequest: { request: { status: "not-found" }, pullRequestState: "merged", queue: "unknown" } },
  });
  expect(queue).toHaveBeenCalledTimes(3);
  pr.merged_at = "invalid";
  await expect(lookup()).resolves.toMatchObject({
    result: { state: "closed", mergeRequest: { pullRequestState: "closed", queue: "unknown" } },
  });
  pr.state = "open";
  pr.merged_at = null;
  receipt.mockImplementationOnce(async () => {
    await Promise.resolve();
    pr.id = 701;
    return { status: "not-found" };
  });
  await expect(lookup()).rejects.toThrow("The pull request revision changed");
  receipt.mockImplementationOnce(async () => {
    await Promise.resolve();
    pr.base = { ...pr.base, ref: "release" };
    return { status: "not-found" };
  });
  await expect(lookup()).rejects.toThrow("The pull request revision changed");
  receipt.mockImplementationOnce(async () => {
    await Promise.resolve();
    pr.head = { ...pr.head, ref: "replacement-branch" };
    return { status: "not-found" };
  });
  await expect(lookup()).rejects.toThrow("The pull request revision changed");
});

test("bounds the entire PR lookup and skips the final read after the deadline", async () => {
  const pr = defaultPr("acme", "web", 42, { node_id: "node-42" });
  const { manager } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const api = manager.api as ReturnType<typeof createGitHubApi>;
  const read = vi.spyOn(api, "getPullRequest");
  const deadline = new AbortController();
  const expired = new DOMException("PR lookup expired", "TimeoutError");
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  vi.spyOn(api, "getPullRequestStack").mockImplementation(async () => {
    deadline.abort(expired);
    return { status: "none" };
  });
  try {
    await expect(
      manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", [], {
        includeStack: true,
      }),
    ).rejects.toBe(expired);
    expect(timeout).toHaveBeenNthCalledWith(1, 20_000);
    expect(read).toHaveBeenCalledOnce();
  } finally {
    timeout.mockRestore();
  }
});

test("rejects a pinned PR lookup when identity changes while loading its discussion", async () => {
  const pr = defaultPr("acme", "web", 42, { id: 700, node_id: "original" });
  const { manager } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const api = manager.api as ReturnType<typeof createGitHubApi>;
  vi.spyOn(api, "listReviews").mockImplementation(async () => {
    pr.node_id = "replacement";
    return [];
  });

  await expect(
    manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", [], {
      expectedDiffNodeId: "original",
      expectedDiffRestId: 700,
    }),
  ).rejects.toThrow("The pull request revision changed");
});

test("rejects replaced PR identity before looking up stack or merge request data", async () => {
  const pr = defaultPr("acme", "web", 42, { id: 700, node_id: "replacement" });
  const { manager } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const api = manager.api as ReturnType<typeof createGitHubApi>;
  const stack = vi.spyOn(api, "getPullRequestStack");
  const receipt = vi.spyOn(api, "getAsyncMergeRequestResult");

  await expect(
    manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", [], {
      includeStack: true,
      mergeRequestId: "630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42",
      expectedDiffNodeId: "original",
      expectedDiffRestId: 700,
    }),
  ).rejects.toThrow("Reload the preview before continuing.");
  expect(stack).not.toHaveBeenCalled();
  expect(receipt).not.toHaveBeenCalled();
});

test("discards stack lookup results after the GitHub connection generation changes", async () => {
  const pr = defaultPr("acme", "web", 42, { node_id: "node-42" });
  const { manager } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const api = manager.api as ReturnType<typeof createGitHubApi>;
  const read = vi.spyOn(api, "getPullRequest");
  vi.spyOn(api, "getPullRequestStack").mockImplementation(async () => {
    manager.invalidateConnection(connection.id, "default");
    return { status: "none" };
  });
  await expect(
    manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", [], {
      includeStack: true,
    }),
  ).rejects.toThrow("The GitHub connection changed while looking up the pull request");
  expect(read).toHaveBeenCalledOnce();
});

test.each([
  ["open", "closed"],
  ["closed", "open"],
] as const)("updates the stack layer from %s to %s during lookup", async (initialState, latestState) => {
  const pr = defaultPr("acme", "web", 42, { node_id: "node-42" });
  const { manager } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  manager.api.getPullRequestStack = vi.fn().mockImplementation(async () => {
    pr.state = latestState;
    return {
      status: "member",
      layers: [{ number: 42, state: initialState }],
      mergeScope: { target: 42, layers: [{ number: 42, nodeId: "node-42" }] },
    };
  });
  const preview = await manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", [], {
    includeStack: true,
  });
  expect(preview?.result.stack).toMatchObject({ status: "member", layers: [{ number: 42, state: latestState }] });
  expect(preview?.result.stack).toHaveProperty("mergeScope", undefined);
});

test("discards stack scope if the final PR read reports conflicting merge state", async () => {
  const pr = defaultPr("acme", "web", 42, { node_id: "node-42", merged_at: null });
  const { manager } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  manager.api.getPullRequestStack = vi.fn().mockImplementation(async () => {
    Object.assign(pr, { merged_at: "2026-03-17T09:00:00Z" });
    return { status: "member", layers: [{ number: 42, state: "open" }] };
  });

  const preview = await manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", [], {
    includeStack: true,
  });
  expect(preview?.result.stack).toEqual({ status: "unknown" });
});

test.each([
  [{ nodeId: "replacement" }, "unknown"],
  [{ baseSha: "other-base" }, "member"],
  [{ headSha: "other-head" }, "member"],
  [{ number: 43 }, "member"],
  [{ targetBranch: "release" }, "member"],
  [{ targetRepositoryId: 502 }, "member"],
] as const)("rejects an inconsistent stack scope for the selected PR (%o)", async (layer, status) => {
  const pr = defaultPr("acme", "web", 42, { node_id: "node-42" });
  const { manager } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  manager.api.getPullRequestStack = vi.fn().mockResolvedValue({
    status: "member",
    layers: [{ number: 42, state: "open" }],
    mergeScope: { target: 42, layers: [Object.assign({ number: 42 }, layer)] },
  });
  const preview = await manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", [], {
    includeStack: true,
  });
  expect(preview?.result.stack).toMatchObject({ status });
  expect(preview?.result.stack).not.toHaveProperty("mergeScope", expect.anything());
});

test.each(["listIssueComments", "getFollowedMergeQueueEntry", "getAsyncMergeRequestResult"] as const)(
  "invalidates the active GitHub account when %s rejects a PR lookup",
  async (operation) => {
    const pr = defaultPr("acme", "web", 42, { node_id: "node-42" });
    const { manager } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
    manager.setSnapshot({ ...manager.getSnapshot(), connections: [connection] });
    const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
    manager.api.getAsyncMergeRequestResult = vi.fn().mockResolvedValue({ status: "not-found" });
    manager.api[operation] = vi.fn().mockRejectedValue(denied);
    await expect(
      manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", [], {
        ...(operation === "listIssueComments"
          ? { includeStack: true }
          : { mergeRequestId: "630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42" }),
      }),
    ).rejects.toBe(denied);
    expect(manager.getSnapshot().connections[0]).toMatchObject({ accessDenied: true });
  },
);

describe("GitHubManager stale PR resolution", () => {
  test("rotates stale review probes per account and gives a healthy account its own budget", async () => {
    const other = { ...connection, id: "gh-other", tokenRef: "cred:gh-other" };
    const accounts = [connection, other];
    const workspaces = [
      ...Array.from({ length: 12 }, (_, index) => ({ account: connection, number: index + 1 })),
      { account: other, number: 100 },
    ].map(({ account, number }) => ({
      id: `review-${number}`,
      review: {
        provider: "github",
        connectionId: account.id,
        prKey: createPullRequestKey(account.id, "acme", "web", number),
        repository: { fullName: "acme/web" },
        pullRequest: { number },
      },
    }));
    const { manager, fetchImpl } = createManager({
      secrets: { "cred:gh-main": "first", "cred:gh-other": "second" },
      fetchOverrides: {
        prsByNumber: Object.fromEntries(
          workspaces.map(({ review }) => [
            review.pullRequest.number,
            defaultPr("acme", "web", review.pullRequest.number),
          ]),
        ),
      },
    });
    const originalFetch = fetchImpl.getMockImplementation()!;
    let rateLimited = false;
    fetchImpl.mockImplementation((url, options) => {
      const headers = (options as RequestInit | undefined)?.headers;
      if (
        rateLimited &&
        String(url).includes("/search/issues") &&
        new Headers(headers).get("authorization") === "Bearer first"
      ) {
        return Promise.resolve({ ...jsonOk({ message: "Rate limited" }), ok: false, status: 429 });
      }
      return originalFetch(url, options);
    });
    async function probeNumbers() {
      fetchImpl.mockClear();
      await manager.sync({ connections: accounts, workspaces });
      return fetchImpl.mock.calls.flatMap(([value]) => {
        const match = new URL(String(value)).pathname.match(/\/pulls\/(\d+)$/);
        return match ? [Number(match[1])] : [];
      });
    }

    expect(await probeNumbers()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 100]);
    expect(await probeNumbers()).toEqual([11, 12, 100]);
    rateLimited = true;
    expect(await probeNumbers()).toEqual([100]);
  });

  test("accepts a closed state only after verifying the linked repository and PR number", async () => {
    const number = 42;
    const prKey = createPullRequestKey(connection.id, "acme", "web", number);
    const pr = defaultPr("acme", "web", number, {
      state: "closed",
      closed_at: "2026-03-17T10:00:00Z",
    });
    pr.base.repo.full_name = "acme/other";
    const { manager, fetchImpl } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
    const workspace = {
      id: "linked-review",
      review: {
        provider: "github",
        connectionId: connection.id,
        repository: { fullName: "acme/web" },
        pullRequest: { number, nodeId: "linked-node", restId: 700 },
        prKey,
      },
    };
    const sync = () => manager.sync({ connections: [connection], workspaces: [workspace] });
    expect((await sync()).pullRequests).not.toHaveProperty([prKey]);

    pr.base.repo.full_name = "ACME/Web";
    pr.number = 43;
    expect((await sync()).pullRequests).not.toHaveProperty([prKey]);

    pr.number = number;
    pr.node_id = "replacement";
    expect((await sync()).pullRequests).not.toHaveProperty([prKey]);
    pr.node_id = "linked-node";
    pr.id = 701;
    expect(
      await manager._resolveStaleGitHubPr(
        workspace,
        { pullRequest: { number, nodeId: "linked-node", restId: 701 } },
        connection,
        "token",
      ),
    ).toBeNull();
    expect((await sync()).pullRequests).not.toHaveProperty([prKey]);
    pr.id = 700;
    pr.merged_at = "invalid";
    expect((await sync()).pullRequests).toMatchObject({
      [prKey]: { pullRequest: { state: "closed", closedAt: "2026-03-17T10:00:00Z", mergedAt: null } },
    });

    fetchImpl.mockClear();
    const wrongWorkspace = { ...workspace, review: { ...workspace.review, prKey: "gh-main:acme/other:42" } };
    const wrong = await manager.sync({ connections: [connection], workspaces: [wrongWorkspace] });
    expect(wrong.pullRequests).not.toHaveProperty([wrongWorkspace.review.prKey]);
    expect(fetchImpl.mock.calls.some(([url]) => String(url).endsWith("/pulls/42"))).toBe(false);
  });

  test("does not hydrate a search result that conflicts with the workspace PR identity", async () => {
    const number = 42;
    const prKey = createPullRequestKey(connection.id, "acme", "web", number);
    const { manager } = createManager({
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", number)],
        prsByNumber: { [number]: defaultPr("acme", "web", number, { id: 701, node_id: "linked-node" }) },
      },
    });
    const workspace = {
      id: "linked-review",
      review: {
        provider: "github",
        connectionId: connection.id,
        repository: { fullName: "acme/web" },
        prKey,
        pullRequest: { number, nodeId: "linked-node", restId: 700 },
      },
    };
    const snapshot = await manager.sync({ connections: [connection], workspaces: [workspace] });
    expect(snapshot.pullRequests).not.toHaveProperty([prKey]);
  });

  test("invalidates the GitHub account when a linked PR probe returns 401", async () => {
    const active = createPullRequestKey(connection.id, "acme", "web", 42);
    const { manager, fetchImpl, reviewStore } = createManager({
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: defaultPr("acme", "web", 42) },
      },
    });
    expect((await manager.sync({ connections: [connection] })).pullRequests).toHaveProperty([active]);
    const fetch = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation((url, options) =>
      String(url).endsWith("/pulls/43")
        ? Promise.resolve({ ...jsonOk({ message: "Bad credentials" }), ok: false, status: 401 })
        : fetch(url, options),
    );
    const refreshed = await manager.sync({
      connections: [connection],
      workspaces: [
        {
          id: "linked-review",
          review: {
            provider: "github",
            connectionId: connection.id,
            repository: { fullName: "acme/web" },
            pullRequest: { number: 43 },
            prKey: createPullRequestKey(connection.id, "acme", "web", 43),
          },
        },
      ],
    });
    expect(refreshed.pullRequests).not.toHaveProperty([active]);
    expect(refreshed.connections).toMatchObject([{ id: connection.id, accessDenied: true }]);
    expect(reviewStore.getState().connections[connection.id].githubDeniedScope).toBeTruthy();
  });

  test("rechecks a linked pull request when its cached GitHub state is missing", async () => {
    const prKey = createPullRequestKey(connection.id, "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42, { state: "closed" });
    const { manager } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
    manager.seedPullRequestSummary(prKey, { connectionId: connection.id, pullRequest: { number: 42 } });
    const result = await manager.sync({
      connections: [connection],
      workspaces: [
        {
          id: "linked-review",
          review: {
            provider: "github",
            connectionId: connection.id,
            repository: { fullName: "acme/web" },
            pullRequest: { number: 42 },
            prKey,
          },
        },
      ],
    });
    expect(result.pullRequests).toMatchObject({ [prKey]: { pullRequest: { state: "closed" } } });
  });

  test("ignores linked PR state returned for a replaced token", async () => {
    const secrets = { "cred:gh-main": "first-token" };
    const { manager } = createManager({ secrets });
    const prKey = createPullRequestKey(connection.id, "acme", "web", 42);
    manager.api.getPullRequest = vi.fn(async () => {
      secrets["cred:gh-main"] = "replacement-token";
      return defaultPr("acme", "web", 42, { state: "closed" });
    });
    const result = await manager.sync({
      connections: [connection],
      workspaces: [
        {
          id: "linked-review",
          review: {
            provider: "github",
            connectionId: connection.id,
            repository: { fullName: "acme/web" },
            pullRequest: { number: 42, state: "open" },
            prKey,
          },
        },
      ],
    });
    expect(result.pullRequests).not.toHaveProperty([prKey]);
  });

  test.each([403, 404, 410])("leaves a PR unresolved when the detail check returns %i", async (status) => {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 999);
    const { manager, fetchImpl } = createManager();
    const baseImpl = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation(async (url, options) => {
      if (String(url).includes("/repos/acme/web/pulls/999")) {
        return { ...jsonOk({ message: "PR unavailable" }), ok: false, status };
      }
      return baseImpl(url, options);
    });

    const snapshot = (await manager.sync({
      connections: [connection],
      workspaces: [
        {
          id: "workspace-stale-404",
          cwd: "/repo",
          review: {
            provider: "github",
            connectionId: "gh-main",
            repository: { fullName: "acme/web", owner: "acme", name: "web" },
            pullRequest: { number: 999, state: "open" },
            prKey,
          },
        },
      ],
      gitSnapshots: {},
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion cast on untyped manager result
    })) as any;

    expect(snapshot.pullRequests[prKey]).toBeUndefined();
  });

  test("leaves a PR unresolved and logs when the detail check fails transiently", async () => {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 999);
    const { manager, fetchImpl } = createManager();
    const baseImpl = fetchImpl.getMockImplementation()!;
    const warnSpy = vi.spyOn(manager.log, "warn").mockImplementation(() => {});
    fetchImpl.mockImplementation(async (url, options) => {
      if (String(url).includes("/repos/acme/web/pulls/999")) {
        throw new Error("network error: ECONNRESET");
      }
      return baseImpl(url, options);
    });

    const workspaces = [
      {
        id: "workspace-stale-transient",
        cwd: "/repo",
        review: {
          provider: "github",
          connectionId: "gh-main",
          repository: { fullName: "acme/web", owner: "acme", name: "web" },
          pullRequest: { number: 999, state: "open" },
          prKey,
        },
      },
    ];

    const snapshot = (await manager.sync({
      connections: [connection],
      workspaces,
      gitSnapshots: {},
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion cast on untyped manager result
    })) as any;

    // No detail was ever resolved for this PR, so it must not be marked closed.
    expect(snapshot.pullRequests[prKey]).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      "stale PR check failed, will retry next poll",
      expect.objectContaining({ prKey, err: expect.stringContaining("ECONNRESET") }),
    );

    const detailCallsFor999 = () =>
      fetchImpl.mock.calls.filter(([url]) => String(url).includes("/repos/acme/web/pulls/999")).length;
    expect(detailCallsFor999()).toBe(1);

    // A second sync retries the check instead of staying permanently unresolved.
    const secondSnapshot = (await manager.sync({
      connections: [connection],
      workspaces,
      gitSnapshots: {},
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion cast on untyped manager result
    })) as any;

    expect(detailCallsFor999()).toBe(2);
    expect(secondSnapshot.pullRequests[prKey]).toBeUndefined();
  });
});
