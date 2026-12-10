import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createAzureReviewStore } from "./azure-review-store.js";
import { execFileText } from "./process-utils.js";
import { GitHubHttpError } from "./github-http-error.js";
import type { createGitHubApi } from "./github-api.js";
import path from "node:path";
import { buildGitHubReviewAnchor, normalizeGitHubPatchFile, type GitHubDiffSnapshot } from "./github-review-anchor.js";
import { describe, expect, test, vi } from "vitest";
import { GitHubManager, createPullRequestKey } from "./github-manager.js";
import { createGitHubHandlers } from "./runtime-github-handlers.js";

function createCredentialStore(secrets: Record<string, string> = {}) {
  return {
    getSecret(ref: string) {
      return secrets[ref] || "";
    },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createReviewStore(initial: any = {}) {
  const state = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    trackedPullRequests: initial.trackedPullRequests || ({} as Record<string, any>),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    connections: initial.connections || ({} as Record<string, any>),
  };
  return {
    getState() {
      return state;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getTrackedPullRequest(key: any) {
      return state.trackedPullRequests[key] || null;
    },
    async upsertTrackedPullRequest(
      key: string,
      patch: Record<string, unknown>,
      assertCurrent?: (current: Record<string, unknown> | undefined) => void,
    ) {
      assertCurrent?.(state.trackedPullRequests[key]);
      state.trackedPullRequests[key] = {
        ...(state.trackedPullRequests[key] || {}),
        ...patch,
      };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async upsertConnectionState(connectionId: any, patch: any) {
      state.connections[connectionId] = {
        ...(state.connections[connectionId] || {}),
        ...patch,
      };
    },
  };
}

function jsonOk(data: unknown, headers: Readonly<Record<string, string>> = {}) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name?: string) => (name ? (headers[name.toLowerCase()] ?? null) : null) },
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function searchItem(owner: string, repo: string, number: number): any {
  return {
    number,
    pull_request: { url: `https://api.github.com/repos/${owner}/${repo}/pulls/${number}` },
    repository_url: `https://api.github.com/repos/${owner}/${repo}`,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function defaultPr(owner: string, repo: string, number: number, overrides: Record<string, any> = {}): any {
  return {
    number,
    title: `PR #${number}`,
    body: "",
    state: "open",
    draft: false,
    url: `https://api.github.com/repos/${owner}/${repo}/pulls/${number}`,
    html_url: `https://github.com/${owner}/${repo}/pull/${number}`,
    created_at: "2026-03-17T08:00:00.000Z",
    updated_at: "2026-03-17T09:00:00.000Z",
    merged_at: null,
    closed_at: null,
    mergeable: true,
    mergeable_state: "clean",
    base: {
      repo: {
        id: 501,
        owner: { login: owner },
        name: repo,
        full_name: `${owner}/${repo}`,
        clone_url: `https://github.com/${owner}/${repo}.git`,
        html_url: `https://github.com/${owner}/${repo}`,
      },
      ref: "main",
      sha: "sha-base",
    },
    head: { sha: "sha-1", ref: "feature" },
    user: { login: "alice", name: "Alice", avatar_url: "" },
    ...overrides,
  };
}

const parserPatch = {
  filename: "src/parser.ts",
  patch: "@@ -12 +12 @@\n-before\n+after",
  additions: 1,
  deletions: 1,
};

function inlineAnchor(
  prKey: string,
  side: "old" | "new" = "new",
  file: Parameters<typeof normalizeGitHubPatchFile>[0] = parserPatch,
) {
  return buildGitHubReviewAnchor(
    prKey,
    {
      headSha: "sha-42",
      baseSha: "sha-base",
      accountId: "7",
      repositoryId: "501",
      profileId: "default",
      apiOrigin: "https://api.github.com",
    },
    [normalizeGitHubPatchFile(file)],
    "src/parser.ts",
    12,
    side,
  )!;
}

function createFetchStub({
  searchItems = [] as unknown[],
  prsByNumber = {} as Record<number, unknown>,
  checkRunsByRef = {} as Record<string, unknown[]>,
  combinedStatusByRef = {} as Record<string, unknown>,
  graphQLResponse = undefined as (() => unknown) | undefined,
  branches = [] as Array<{ name: string }>,
} = {}) {
  return vi.fn(async (url: unknown, options?: unknown) => {
    const href = String(url);
    if (href.endsWith("/graphql") && graphQLResponse) return jsonOk(graphQLResponse());
    if (href.endsWith("/user")) return jsonOk({ id: 7, login: connection.currentUserLogin });
    if (href.endsWith("/pulls") && (options as { method?: string } | undefined)?.method === "POST") {
      return jsonOk({
        number: 43,
        id: 743,
        html_url: "https://github.com/acme/web/pull/43",
        title: "Create PR",
        state: "open",
        draft: false,
        head: { ref: "feature/audit", repo: { full_name: "acme/web" } },
        base: { ref: "main", repo: { full_name: "acme/web" } },
      });
    }
    if (href.includes("/search/issues")) {
      return jsonOk({ items: searchItems });
    }
    if (/\/repos\/[^/]+\/[^/]+\/branches/.test(href)) {
      return jsonOk(branches);
    }
    if (href.includes("/requested_reviewers")) {
      return jsonOk({ users: [], teams: [] });
    }
    if (/\/pulls\/\d+\/reviews/.test(href)) {
      const request = options as RequestInit | undefined;
      if (request?.method === "POST") {
        const { body, commit_id, event } = JSON.parse(String(request.body));
        const states: Record<string, string> = {
          APPROVE: "APPROVED",
          COMMENT: "COMMENTED",
          REQUEST_CHANGES: "CHANGES_REQUESTED",
        };
        return jsonOk({
          id: 8,
          state: states[event],
          body,
          commit_id,
          user: { id: 7 },
          pull_request_url: href.replace(/\/reviews$/, ""),
        });
      }
      return jsonOk([]);
    }
    if (href.endsWith("/pulls/comments/777")) {
      return jsonOk({
        id: 777,
        pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
        path: "src/parser.ts",
      });
    }
    if (/\/pulls\/\d+\/comments/.test(href)) {
      const request = options as RequestInit | undefined;
      if (request?.method === "POST" && href.endsWith("/comments")) {
        return jsonOk({
          id: 501,
          user: { id: 7 },
          ...JSON.parse(String(request.body)),
          pull_request_url: href.replace(/\/comments$/, ""),
        });
      }
      return jsonOk([]);
    }
    if (/\/issues\/\d+\/comments/.test(href)) {
      const request = options as RequestInit | undefined;
      if (request?.method === "POST") {
        return jsonOk({
          id: 501,
          user: { id: 7 },
          ...JSON.parse(String(request.body)),
          issue_url: href.replace(/\/comments$/, ""),
        });
      }
      return jsonOk([]);
    }
    if (/\/pulls\/\d+\/files/.test(href)) {
      return jsonOk([parserPatch]);
    }
    const checkRunsMatch = href.match(/\/commits\/([^/]+)\/check-runs/);
    if (checkRunsMatch) {
      return jsonOk({ check_runs: checkRunsByRef[checkRunsMatch[1]] || [] });
    }
    const statusMatch = href.match(/\/commits\/([^/]+)\/status/);
    if (statusMatch) {
      return jsonOk(combinedStatusByRef[statusMatch[1]] || { statuses: [] });
    }
    const prMatch = href.match(/\/pulls\/(\d+)(?:\?|$)/);
    if (prMatch) {
      const number = Number(prMatch[1]);
      const pr = prsByNumber[number];
      if (!pr) throw new Error(`No PR mock for #${number}`);
      return jsonOk(pr);
    }
    throw new Error(`Unexpected URL: ${href}`);
  });
}

function createManager({
  secrets = { "cred:gh-main": "ghp-token" },
  trackedPullRequests = {},
  fetchOverrides = {},
  auditLogStore,
  wantsAutomationChecks,
  onReviewActivity,
  onAutomationChecks,
  wantsAutomationClosure,
  onAutomationClosure,
  now = () => new Date("2026-03-17T10:00:00.000Z").getTime(),
}: {
  secrets?: Record<string, string>;
  trackedPullRequests?: Record<string, unknown>;
  fetchOverrides?: Parameters<typeof createFetchStub>[0];
  auditLogStore?: { logEntry(entry: Record<string, unknown>): void };
  wantsAutomationChecks?: (summary: Record<string, unknown>) => boolean;
  onReviewActivity?: NonNullable<ConstructorParameters<typeof GitHubManager>[0]>["onReviewActivity"];
  onAutomationChecks?: NonNullable<ConstructorParameters<typeof GitHubManager>[0]>["onAutomationChecks"];
  wantsAutomationClosure?: NonNullable<ConstructorParameters<typeof GitHubManager>[0]>["wantsAutomationClosure"];
  onAutomationClosure?: NonNullable<ConstructorParameters<typeof GitHubManager>[0]>["onAutomationClosure"];
  now?: () => number;
} = {}) {
  const reviewStore = createReviewStore({ trackedPullRequests });
  const fetchImpl = createFetchStub(fetchOverrides);
  const manager = new GitHubManager({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    credentialStore: createCredentialStore(secrets) as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    reviewStore: reviewStore as any,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    execFileTextImpl: vi.fn().mockResolvedValue({ stdout: "", stderr: "" }),
    auditLogStore,
    wantsAutomationChecks,
    onReviewActivity,
    onAutomationChecks,
    wantsAutomationClosure,
    onAutomationClosure,
    now,
  });
  manager.supportsGitConfigEnv = async () => true;
  return { manager, fetchImpl, reviewStore };
}

const connection = {
  id: "gh-main",
  label: "Acme",
  hostUrl: "https://github.com",
  currentUserLogin: "alice",
  tokenRef: "cred:gh-main",
  enabled: true,
};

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

describe("GitHubManager createPullRequestForWorkspace audit", () => {
  test.each(["user", "team"])("recovers a lost %s review request and skips a pending request", async (kind) => {
    const auditEntries: Record<string, unknown>[] = [];
    const { manager, fetchImpl } = createManager({ auditLogStore: { logEntry: (entry) => auditEntries.push(entry) } });
    const team = kind === "team";
    const reviewer = { id: 77, login: team ? "acme/platform" : "bob" };
    const pending = (exists: boolean) =>
      team
        ? { users: [{ id: 77, login: "platform" }], teams: exists ? [{ id: 77, slug: "platform" }] : [] }
        : { users: exists ? [reviewer] : [], teams: [] };
    const head = { sha: "a".repeat(40), ref: "feature", repo: { full_name: "fork/web" } };
    const base = { sha: "b".repeat(40), ref: "main", repo: { full_name: "acme/web" } };
    const pr = defaultPr("acme", "web", 44, { id: 120, head, base });
    fetchImpl.mockResolvedValueOnce(jsonOk(pr));
    if (team) {
      await expect(
        manager.inspectWorkspaceReviewRequest(connection, "token", "acme", "web", 44, "outside/platform"),
      ).rejects.toThrow("organization that owns this repository");
      expect(fetchImpl).not.toHaveBeenCalled();
      fetchImpl
        .mockResolvedValueOnce(jsonOk({ id: 77, slug: "platform", organization: { id: 55, login: "acme" } }))
        .mockResolvedValueOnce(jsonOk({ full_name: "acme/web", permissions: { push: true } }));
    } else {
      fetchImpl.mockResolvedValueOnce(jsonOk({ permission: "write", user: reviewer }));
    }
    fetchImpl
      .mockResolvedValueOnce(jsonOk(pending(false)))
      .mockResolvedValueOnce(jsonOk(pr))
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValueOnce(jsonOk(pending(true)))
      .mockResolvedValueOnce(
        jsonOk({
          ...pr,
          base: { ...base, repo: { ...base.repo, full_name: "Acme/Web" } },
        }),
      )
      .mockResolvedValueOnce(jsonOk(pending(true)))
      .mockResolvedValueOnce(jsonOk(pr))
      .mockResolvedValueOnce(jsonOk(pending(false)))
      .mockResolvedValueOnce(jsonOk({ ...pr, head: { ...head, sha: "c".repeat(40) } }));
    const target = await manager.inspectWorkspaceReviewRequest(connection, "token", "acme", "web", 44, reviewer.login);
    const request = () =>
      manager.requestWorkspacePullRequestReview(connection, "token", "acme", "web", 44, target, () => {});
    await expect(request()).resolves.toBeUndefined();
    await expect(request()).resolves.toBeUndefined();
    await expect(request()).rejects.toThrow("The pull request changed");
    const posts = fetchImpl.mock.calls.filter(([, options]) => (options as RequestInit).method === "POST");
    expect(posts).toEqual([
      [
        "https://api.github.com/repos/acme/web/pulls/44/requested_reviewers",
        expect.objectContaining({
          body: JSON.stringify(team ? { team_reviewers: ["platform"] } : { reviewers: ["bob"] }),
        }),
      ],
    ]);
    const write = auditEntries.findIndex((entry) => entry.method === "POST");
    const auditOperation = (entry: Record<string, unknown> | undefined) =>
      (JSON.parse(String(entry?.details || "{}")) as { operationId?: string }).operationId;
    expect(auditOperation(auditEntries[write])).toBeTruthy();
    expect(auditOperation(auditEntries[write + 1])).toBe(auditOperation(auditEntries[write]));
    expect(auditOperation(auditEntries[write + 2])).toBe(auditOperation(auditEntries[write]));
    expect(auditOperation(auditEntries[write + 3])).not.toBe(auditOperation(auditEntries[write]));
  });

  test("does not request review from the PR author if the author identity changes after preview", async () => {
    const { manager, fetchImpl } = createManager();
    const reviewer = { id: 77, login: "reviewer" };
    const head = { sha: "a".repeat(40), ref: "feature", repo: { full_name: "fork/web" } };
    const base = { sha: "b".repeat(40), ref: "main", repo: { full_name: "acme/web" } };
    const pr = defaultPr("acme", "web", 44, { id: 120, head, base });
    fetchImpl
      .mockResolvedValueOnce(jsonOk(pr))
      .mockResolvedValueOnce(jsonOk({ permission: "write", user: reviewer }))
      .mockResolvedValueOnce(jsonOk({ users: [], teams: [] }))
      .mockResolvedValueOnce(jsonOk({ ...pr, user: { id: 77, login: "different-login" } }));
    const target = await manager.inspectWorkspaceReviewRequest(connection, "token", "acme", "web", 44, reviewer.login);

    await expect(
      manager.requestWorkspacePullRequestReview(connection, "token", "acme", "web", 44, target, () => {}),
    ).rejects.toThrow("Choose a reviewer other than the pull request author.");
    expect(fetchImpl.mock.calls.every(([, options]) => (options as RequestInit).method === "GET")).toBe(true);
  });

  test("does not submit a workspace review request when a pending reviewer lacks identity", async () => {
    const { manager, fetchImpl } = createManager();
    const reviewer = { id: 77, login: "bob" };
    fetchImpl.mockResolvedValueOnce(jsonOk({ users: [{ login: "other-reviewer" }], teams: [] }));
    await expect(
      manager.requestWorkspacePullRequestReview(
        connection,
        "token",
        "acme",
        "web",
        44,
        { id: 120, reviewer, revision: [] },
        () => {},
      ),
    ).rejects.toThrow("GitHub did not return the complete reviewer requests");
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      "https://api.github.com/repos/acme/web/pulls/44/requested_reviewers",
      expect.objectContaining({ method: "GET" }),
    );
  });

  test.each(["REST ID", "node ID", "target repository ID", "head revision", "base revision", "closed state"] as const)(
    "does not confirm a workspace review request when the PR identity changes after the POST (%o)",
    async (changedField) => {
      const { manager, fetchImpl } = createManager();
      const reviewer = { id: 77, login: "bob" };
      const pr = defaultPr("acme", "web", 44, {
        id: 120,
        node_id: "original",
        head: { sha: "a".repeat(40), ref: "feature", repo: { full_name: "fork/web" } },
        base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "acme/web", id: 501 } },
      });
      const change =
        changedField === "REST ID"
          ? { id: 121 }
          : changedField === "node ID"
            ? { node_id: "replacement" }
            : changedField === "target repository ID"
              ? { base: { ...pr.base, repo: { ...pr.base.repo, id: 502 } } }
              : changedField === "head revision"
                ? { head: { ...pr.head, sha: "c".repeat(40) } }
                : changedField === "base revision"
                  ? { base: { ...pr.base, sha: "d".repeat(40) } }
                  : { state: "closed" };
      const replaced = { ...pr, ...change, requested_reviewers: [reviewer] };
      fetchImpl
        .mockResolvedValueOnce(
          jsonOk({
            ...pr,
            node_id: undefined,
            base: { ...pr.base, repo: { full_name: "acme/web" } },
          }),
        )
        .mockResolvedValueOnce(jsonOk({ permission: "write", user: reviewer }))
        .mockResolvedValueOnce(jsonOk({ users: [], teams: [] }))
        .mockResolvedValueOnce(jsonOk(pr))
        .mockResolvedValueOnce(jsonOk(replaced))
        .mockResolvedValueOnce(jsonOk({ users: [reviewer], teams: [] }))
        .mockResolvedValueOnce(jsonOk(replaced));
      const target = await manager.inspectWorkspaceReviewRequest(
        connection,
        "token",
        "acme",
        "web",
        44,
        reviewer.login,
      );
      await expect(
        manager.requestWorkspacePullRequestReview(connection, "token", "acme", "web", 44, target, () => {}),
      ).rejects.toThrow("The pull request changed");
      const writes = fetchImpl.mock.calls.filter(([, options]) => (options as RequestInit).method === "POST");
      expect(writes).toHaveLength(1);
    },
  );

  test.each([true, false])("verifies GitHub actually added the assignee (%s)", async (applied) => {
    const auditEntries: Record<string, unknown>[] = [];
    const { manager, fetchImpl } = createManager({ auditLogStore: { logEntry: (entry) => auditEntries.push(entry) } });
    fetchImpl
      .mockResolvedValueOnce(jsonOk(defaultPr("acme", "web", 44, { id: 120, assignees: [{ login: "Existing" }] })))
      .mockResolvedValueOnce(jsonOk({ number: 44, assignees: [{ login: "existing" }] }))
      .mockResolvedValueOnce(
        jsonOk(
          defaultPr("acme", "web", 44, {
            id: 120,
            assignees: [{ login: "Existing" }, ...(applied ? [{ login: "Alice" }] : [])],
          }),
        ),
      );
    const assignment = manager.addPullRequestAssignees(
      connection,
      "token",
      "acme",
      "web",
      44,
      { id: 120, entries: ["Existing"] },
      ["existing", "alice"],
      () => {},
    );
    if (applied) await expect(assignment).resolves.toBeUndefined();
    else await expect(assignment).rejects.toThrow("GitHub did not confirm the change to assignees");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      "https://api.github.com/repos/acme/web/issues/44/assignees",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ assignees: ["alice"] }),
      }),
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(
      3,
      "https://api.github.com/repos/acme/web/pulls/44",
      expect.objectContaining({ method: "GET" }),
    );
    expect(auditEntries.map((entry) => entry.method)).toEqual(["GET", "POST", "GET"]);
    const operationIds = auditEntries.map(
      (entry) => (JSON.parse(String(entry.details)) as { operationId: string }).operationId,
    );
    expect(operationIds[0]).toBeTruthy();
    expect(operationIds).toEqual(Array(3).fill(operationIds[0]));
  });

  test("adds only missing PR labels and reconciles a lost response by reading that PR", async () => {
    const { manager, fetchImpl } = createManager();
    fetchImpl
      .mockResolvedValueOnce(jsonOk(defaultPr("acme", "web", 44, { id: 120, labels: [{ name: "Existing" }] })))
      .mockRejectedValueOnce(new Error("lost label response"))
      .mockResolvedValueOnce(
        jsonOk(
          defaultPr("acme", "web", 44, {
            id: 120,
            labels: [{ name: "Existing" }, { name: "Bug" }],
          }),
        ),
      );
    await expect(
      manager.addPullRequestLabels(
        connection,
        "token",
        "acme",
        "web",
        44,
        { id: 120, labels: ["Existing"] },
        ["existing", "Bug"],
        () => {},
      ),
    ).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      "https://api.github.com/repos/acme/web/issues/44/labels",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ labels: ["Bug"] }),
      }),
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(
      3,
      "https://api.github.com/repos/acme/web/pulls/44",
      expect.objectContaining({ method: "GET" }),
    );
    fetchImpl.mockClear();
    fetchImpl.mockResolvedValueOnce(jsonOk(defaultPr("acme", "web", 44, { id: 120, labels: [{ name: "Bug" }] })));
    await manager.addPullRequestLabels(
      connection,
      "token",
      "acme",
      "web",
      44,
      { id: 120, labels: [] },
      ["bug"],
      () => {},
    );
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      "https://api.github.com/repos/acme/web/pulls/44",
      expect.objectContaining({ method: "GET" }),
    );
  });

  test("guards a workspace label write through reconciliation across connections", async () => {
    const { manager, fetchImpl } = createManager();
    const pr = defaultPr("acme", "web", 44, { id: 120, labels: [{ name: "Bug" }] });
    let finishRead!: (response: ReturnType<typeof jsonOk>) => void;
    const pendingRead = new Promise<ReturnType<typeof jsonOk>>((resolve) => {
      finishRead = resolve;
    });
    fetchImpl
      .mockResolvedValueOnce(jsonOk({ ...pr, labels: [] }))
      .mockResolvedValueOnce(jsonOk([{ name: "Bug" }]))
      .mockReturnValueOnce(pendingRead);
    const addLabels = (selected: typeof connection, repo = "web") =>
      manager.addPullRequestLabels(selected, "token", "acme", repo, 44, { id: 120, labels: [] }, ["Bug"], () => {});
    const first = addLabels(connection);
    try {
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
      await expect(addLabels({ ...connection, id: "gh-other" })).rejects.toThrow("already being updated");
      await expect(addLabels({ ...connection, id: "gh-other" }, "renamed")).rejects.toThrow("already being updated");
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally {
      finishRead(jsonOk(pr));
      await first;
    }
    fetchImpl.mockResolvedValueOnce(jsonOk(pr));
    await expect(addLabels(connection)).resolves.toBeUndefined();
  });

  test("does not confirm a label write from a readback that finishes after its deadline", async () => {
    const { manager } = createManager();
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const write = vi.spyOn(api, "addPullRequestEntries").mockResolvedValue([{ name: "Bug" }]);
    const deadline = new AbortController();
    const read = vi
      .spyOn(api, "getPullRequest")
      .mockResolvedValueOnce(defaultPr("acme", "web", 44, { id: 120, labels: [] }))
      .mockImplementation(async () => {
        deadline.abort(new Error("Readback expired"));
        return defaultPr("acme", "web", 44, { id: 120, labels: [{ name: "Bug" }] });
      });
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementationOnce(() => new AbortController().signal)
      .mockImplementationOnce(() => new AbortController().signal)
      .mockReturnValueOnce(deadline.signal);
    try {
      await expect(
        manager.addPullRequestLabels(
          connection,
          "token",
          "acme",
          "web",
          44,
          { id: 120, labels: [] },
          ["Bug"],
          () => {},
        ),
      ).rejects.toThrow("GitHub did not confirm the change to labels");
      expect(write).toHaveBeenCalledOnce();
      expect(read).toHaveBeenNthCalledWith(2, connection, "token", "acme", "web", 44, deadline.signal);
      expect(timeout).toHaveBeenCalledWith(6000);
    } finally {
      timeout.mockRestore();
    }
  });

  test.each([{ id: 121 }, { node_id: "replacement" }, { base: { repo: { id: 502, full_name: "acme/web" } } }])(
    "requires the same PR identity even when the label write returns the requested labels (%o)",
    async (change) => {
      const { manager, fetchImpl } = createManager();
      fetchImpl
        .mockResolvedValueOnce(
          jsonOk(
            defaultPr("acme", "web", 44, {
              id: 120,
              node_id: "original",
              base: { repo: { id: 501, full_name: "acme/web" } },
              labels: [],
            }),
          ),
        )
        .mockResolvedValueOnce(jsonOk([{ name: "Bug" }]))
        .mockResolvedValueOnce(
          jsonOk(
            defaultPr("acme", "web", 44, {
              id: 120,
              node_id: "original",
              base: { repo: { id: 501, full_name: "acme/web" } },
              labels: [{ name: "Bug" }],
              ...change,
            }),
          ),
        );
      await expect(
        manager.addPullRequestLabels(
          connection,
          "token",
          "acme",
          "web",
          44,
          { id: 120, labels: [] },
          ["Bug"],
          () => {},
        ),
      ).rejects.toThrow("GitHub did not confirm the change to labels");
      expect(fetchImpl).toHaveBeenCalledTimes(3);

      fetchImpl.mockClear();
      fetchImpl.mockResolvedValueOnce(
        jsonOk(
          defaultPr("acme", "web", 44, {
            id: 120,
            node_id: "original",
            base: { repo: { id: 501, full_name: "acme/web" } },
            labels: [],
            ...change,
          }),
        ),
      );
      await expect(
        manager.addPullRequestLabels(
          connection,
          "token",
          "acme",
          "web",
          44,
          {
            id: 120,
            nodeId: "original",
            repositoryId: "501",
            labels: ["Bug"],
          },
          ["Bug"],
          () => {},
        ),
      ).rejects.toThrow("The pull request changed");
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
        "https://api.github.com/repos/acme/web/pulls/44",
        expect.objectContaining({ method: "GET" }),
      );
    },
  );

  test.each(["labels", "assignees"])("rejects late PR %s after connection invalidation", async (field) => {
    const { manager } = createManager();
    manager.api.getPullRequest = vi.fn(async () => {
      manager.invalidateConnection(connection.id, "default");
      return defaultPr("acme", "web", 44, { id: 120, [field]: [] });
    });
    const read =
      field === "labels"
        ? manager.inspectPullRequestLabels(connection, "token", "acme", "web", 44)
        : manager.inspectPullRequestAssignees(connection, "token", "acme", "web", 44);
    await expect(read).rejects.toThrow("The GitHub connection changed while verifying pull request metadata.");
  });

  test.each([{ merged_at: "2026-03-17T10:00:00Z" }, { labels: [{ id: 8 }] }])(
    "does not apply labels when GitHub cannot verify the open PR and its labels (%o)",
    async (change) => {
      const { manager, fetchImpl } = createManager();
      fetchImpl.mockResolvedValueOnce(
        jsonOk(
          defaultPr("acme", "web", 44, {
            id: 120,
            state: "open",
            labels: [],
            ...change,
          }),
        ),
      );

      await expect(
        manager.addPullRequestLabels(
          connection,
          "token",
          "acme",
          "web",
          44,
          { id: 120, labels: [] },
          ["Bug"],
          () => {},
        ),
      ).rejects.toThrow("GitHub did not verify the open pull request");
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
        "https://api.github.com/repos/acme/web/pulls/44",
        expect.objectContaining({ method: "GET" }),
      );
    },
  );

  test.each([true, false])("verifies the GitHub fork network before submission (related = %s)", async (related) => {
    const { manager, fetchImpl } = createManager();
    const source = { owner: "acme", repo: "web-fork" };
    const target = { owner: "acme", repo: "web" };
    fetchImpl
      .mockResolvedValueOnce(
        jsonOk({
          id: 76,
          full_name: "Acme/Web-Fork",
          fork: true,
          source: { id: related ? 5 : 6 },
          permissions: { push: true },
        }),
      )
      .mockResolvedValueOnce(jsonOk({ id: 5, full_name: "acme/web", fork: false }));
    const result = manager.verifyPullRequestFork(connection, "test-token", source, target);
    if (related) await expect(result).resolves.toEqual({ id: "76", canPush: true, targetRepositoryId: "5" });
    else await expect(result).rejects.toThrow("not in the same GitHub fork network");
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      "https://api.github.com/repos/acme/web-fork",
      "https://api.github.com/repos/acme/web",
    ]);
  });

  test("discards fork repository verification after connection invalidation", async () => {
    const { manager } = createManager();
    manager.api.getRepositoryForFork = vi
      .fn()
      .mockResolvedValueOnce({ id: 76, full_name: "acme/web-fork", fork: true, source: { id: 5 } })
      .mockImplementationOnce(async () => {
        manager.invalidateConnection(connection.id, "default");
        return { id: 5, full_name: "acme/web", fork: false };
      });

    await expect(
      manager.verifyPullRequestFork(
        connection,
        "test-token",
        { owner: "acme", repo: "web-fork" },
        { owner: "acme", repo: "web" },
      ),
    ).rejects.toThrow("The GitHub connection changed while verifying the selected repositories");
  });

  test.each(["acme", "contributor"])(
    "namespaces the %s fork head and verifies the returned source repository",
    async (headOwner) => {
      const auditEntries: Record<string, unknown>[] = [];
      const { manager, fetchImpl } = createManager({
        auditLogStore: { logEntry: (entry) => auditEntries.push(entry) },
      });
      manager.setSnapshot({
        connections: [{ ...connection, profileId: "default", tokenRef: "cred:gh-main" }],
        pullRequests: {},
        inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
      } as never);
      const receipt = {
        number: 44,
        id: 744,
        html_url: "https://github.com/acme/web/pull/44",
        title: "Fork PR",
        state: "open",
        draft: false,
        head: { ref: "remote-feature", repo: { id: 76, full_name: `${headOwner}/web-fork` } },
        base: { ref: "main", repo: { id: 5, full_name: "acme/web" } },
      };
      fetchImpl.mockResolvedValueOnce(jsonOk(receipt));
      const request = {
        connectionId: "gh-main",
        owner: "acme",
        repo: "web",
        sourceRepository: { owner: headOwner, repo: "web-fork", id: "76" },
        sourceBranch: "remote-feature",
        targetBranch: "main",
        targetRepositoryId: "5",
        title: "Fork PR",
        description: "",
        workspaceProfileId: "default",
      };
      await expect(manager.createPullRequestForWorkspace(request)).resolves.toMatchObject({ pullRequestNumber: 44 });
      expect(fetchImpl).toHaveBeenNthCalledWith(
        1,
        "https://api.github.com/repos/acme/web/pulls",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            title: "Fork PR",
            head: `${headOwner}:remote-feature`,
            head_repo: "web-fork",
            base: "main",
            draft: false,
          }),
        }),
      );

      fetchImpl
        .mockRejectedValueOnce(new Error("response lost"))
        .mockResolvedValueOnce(jsonOk([receipt]))
        .mockResolvedValueOnce(jsonOk(receipt));
      await expect(manager.createPullRequestForWorkspace(request)).rejects.toThrow("Open PR #44 already matches");
      expect(fetchImpl).toHaveBeenNthCalledWith(
        3,
        `https://api.github.com/repos/acme/web/pulls?state=open&head=${headOwner}%3Aremote-feature&base=main&per_page=2`,
        expect.objectContaining({ method: "GET" }),
      );
      const mismatched = { ...receipt, head: { ...receipt.head, repo: { ...receipt.head.repo, id: 77 } } };
      fetchImpl.mockResolvedValueOnce(jsonOk(mismatched)).mockResolvedValueOnce(jsonOk([mismatched]));
      await expect(manager.createPullRequestForWorkspace(request)).rejects.toThrow(
        "GitHub did not confirm whether it created the pull request",
      );
      const wrongTarget = { ...receipt, base: { ...receipt.base, repo: { ...receipt.base.repo, id: 6 } } };
      fetchImpl.mockResolvedValueOnce(jsonOk(wrongTarget)).mockResolvedValueOnce(jsonOk([wrongTarget]));
      await expect(manager.createPullRequestForWorkspace(request)).rejects.toThrow(
        "GitHub did not confirm whether it created the pull request",
      );
      const inconsistent = { ...receipt, merged_at: "2026-03-17T10:00:00Z" };
      fetchImpl.mockResolvedValueOnce(jsonOk(inconsistent)).mockResolvedValueOnce(jsonOk([inconsistent]));
      await expect(manager.createPullRequestForWorkspace(request)).rejects.toThrow(
        "GitHub did not confirm whether it created the pull request",
      );
      const attempts = auditEntries.map((entry) => ({
        method: entry.method,
        operationId: (JSON.parse(String(entry.details)) as { operationId: string }).operationId,
      }));
      expect(attempts.map(({ method }) => method)).toEqual([
        "POST",
        "POST",
        "GET",
        "GET",
        "POST",
        "GET",
        "POST",
        "GET",
        "POST",
        "GET",
      ]);
      expect(attempts[0]?.operationId).toBeTruthy();
      expect(attempts[1]?.operationId).toBeTruthy();
      expect(attempts[1]?.operationId).not.toBe(attempts[0]?.operationId);
      expect(attempts[2]?.operationId).toBe(attempts[1]?.operationId);
      expect(attempts[3]?.operationId).toBe(attempts[1]?.operationId);
    },
  );

  test("records one successful user-initiated PR creation", async () => {
    const entries: Record<string, unknown>[] = [];
    const { manager } = createManager({ auditLogStore: { logEntry: (entry) => entries.push(entry) } });
    manager.setSnapshot({
      connections: [{ ...connection, profileId: "default", tokenRef: "cred:gh-main" }],
      pullRequests: {},
      inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
    } as never);

    await expect(
      manager.createPullRequestForWorkspace({
        connectionId: "gh-main",
        owner: "acme",
        repo: "web",
        sourceBranch: "feature/audit",
        targetBranch: "main",
        title: "Create PR",
        description: "Audited creation",
        workspaceProfileId: "default",
      }),
    ).resolves.toEqual({
      pullRequestNumber: 43,
      url: "https://github.com/acme/web/pull/43",
      title: "Create PR",
      restId: 743,
    });

    expect(entries.filter((entry) => entry.category === "write")).toMatchObject([
      { operation: "createPullRequest", connectionId: "gh-main", success: true, userInitiated: true },
    ]);
  });

  test("accepts a draft creation receipt on the configured GitHub Enterprise host", async () => {
    const { manager, fetchImpl } = createManager();
    const hostUrl = "https://ghe.example";
    const apiBaseUrl = `${hostUrl}/api/v3`;
    const url = `${hostUrl}/acme/web/pull/43`;
    manager.setSnapshot({
      connections: [{ ...connection, hostUrl, apiBaseUrl, profileId: "default", tokenRef: "cred:gh-main" }],
      pullRequests: {},
      inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
    } as never);
    fetchImpl.mockResolvedValueOnce(
      jsonOk({
        number: 43,
        node_id: "created-pr-node",
        html_url: url,
        title: "Draft PR",
        state: "open",
        draft: true,
        head: { ref: "feature/audit", repo: { full_name: "Acme/Web" } },
        base: { ref: "main", repo: { full_name: "Acme/Web" } },
      }),
    );

    await expect(
      manager.createPullRequestForWorkspace({
        connectionId: "gh-main",
        owner: "acme",
        repo: "web",
        sourceBranch: "feature/audit",
        targetBranch: "main",
        title: "Draft PR",
        description: "",
        isDraft: true,
        workspaceProfileId: "default",
      }),
    ).resolves.toEqual({
      pullRequestNumber: 43,
      url,
      title: "Draft PR",
      nodeId: "created-pr-node",
    });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      `${apiBaseUrl}/repos/acme/web/pulls`,
      expect.objectContaining({ method: "POST", body: expect.stringContaining('"draft":true') }),
    );
  });

  test.each(["create", "recovery"])(
    "invalidates the active GitHub connection after a 401 during PR %s",
    async (step) => {
      const { manager, fetchImpl } = createManager();
      manager.setSnapshot({ ...manager.getSnapshot(), connections: [connection] });
      if (step === "recovery") fetchImpl.mockRejectedValueOnce(new Error("Response lost"));
      fetchImpl.mockResolvedValueOnce({ ...jsonOk({ message: "Bad credentials" }), ok: false, status: 401 });
      await expect(
        manager.createPullRequestForWorkspace({
          connectionId: connection.id,
          owner: "acme",
          repo: "web",
          sourceBranch: "feature/audit",
          targetBranch: "main",
          title: "Create PR",
          description: "",
        }),
      ).rejects.toThrow(step === "create" ? "(401)" : "GitHub did not confirm");
      expect(manager.getSnapshot().connections[0]).toMatchObject({ accessDenied: true });
      expect(
        fetchImpl.mock.calls.filter(([, options]) => (options as RequestInit | undefined)?.method === "POST"),
      ).toHaveLength(1);
    },
  );

  test.each([
    "lost response",
    "wrong repository",
    "wrong pull number",
    "wrong head branch",
    "wrong base branch",
    "wrong head repository",
    "wrong draft state",
    "missing identity",
    "matching PR",
    "matching PR with a next page",
    "matching branches in a draft",
    "fork PR",
    "ambiguous",
    "removed connection",
  ])("reports unconfirmed creation without repeating the POST (%s)", async (scenario) => {
    const { manager, fetchImpl } = createManager();
    manager.setSnapshot({
      connections: [{ ...connection, profileId: "default", tokenRef: "cred:gh-main" }],
      pullRequests: {},
      inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
    } as never);
    fetchImpl.mockImplementationOnce(async () => {
      if (scenario !== "missing identity" && !scenario.startsWith("wrong")) throw new Error("socket disconnected");
      const html_url =
        scenario === "wrong repository"
          ? "https://github.com/acme/other/pull/43"
          : scenario === "wrong pull number"
            ? "https://github.com/acme/web/pull/44"
            : "https://github.com/acme/web/pull/43";
      return jsonOk({
        number: 43,
        ...(scenario !== "missing identity" && { id: 743 }),
        title: "Create PR",
        html_url,
        state: "open",
        draft: scenario === "wrong draft state",
        head: {
          ref: scenario === "wrong head branch" ? "feature/other" : "feature/audit",
          repo: { full_name: scenario === "wrong head repository" ? "fork/web" : "acme/web" },
        },
        base: { ref: scenario === "wrong base branch" ? "release" : "main", repo: { full_name: "acme/web" } },
      });
    });
    const match = {
      number: 44,
      id: 744,
      title: "Existing PR",
      html_url: "https://github.com/acme/web/pull/44",
      state: "open",
      draft: scenario === "matching branches in a draft",
      head: { ref: "feature/audit", repo: { full_name: scenario === "fork PR" ? "fork/web" : "acme/web" } },
      base: { ref: "main", repo: { full_name: "acme/web" } },
    };
    fetchImpl.mockImplementationOnce(async () => {
      if (scenario === "removed connection") {
        manager.setSnapshot({
          connections: [],
          pullRequests: {},
          inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
        } as never);
      }
      if (scenario === "matching PR with a next page") {
        return jsonOk([match], { link: '<https://api.github.com/repos/acme/web/pulls?page=2>; rel="next"' });
      }
      return jsonOk(
        scenario === "ambiguous"
          ? [match, { ...match, number: 45 }]
          : ["matching PR", "matching branches in a draft", "fork PR", "removed connection"].includes(scenario)
            ? [match]
            : [],
      );
    });
    if (scenario === "matching PR") fetchImpl.mockResolvedValueOnce(jsonOk(match));
    await expect(
      manager.createPullRequestForWorkspace({
        connectionId: "gh-main",
        owner: "acme",
        repo: "web",
        sourceBranch: "feature/audit",
        targetBranch: "main",
        title: "Create PR",
        description: "",
        workspaceProfileId: "default",
      }),
    ).rejects.toThrow(
      scenario === "matching PR"
        ? "Open PR #44 already matches these branches."
        : "GitHub did not confirm whether it created the pull request.",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(scenario === "matching PR" ? 3 : 2);
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      "https://api.github.com/repos/acme/web/pulls",
      expect.objectContaining({ method: "POST", signal: expect.any(AbortSignal) }),
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      "https://api.github.com/repos/acme/web/pulls?state=open&head=acme%3Afeature%2Faudit&base=main&per_page=2",
      expect.objectContaining({ method: "GET" }),
    );
  });

  test("does not recover a different PR from a partial creation response with known IDs", async () => {
    const { manager, fetchImpl } = createManager();
    manager.setSnapshot({ ...manager.getSnapshot(), connections: [connection] });
    const recovered = defaultPr("acme", "web", 44, {
      id: 744,
      node_id: "different",
      head: { ref: "feature/audit", repo: { full_name: "acme/web" } },
    });
    fetchImpl
      .mockResolvedValueOnce(jsonOk({ number: 44, id: 743, node_id: "original" }))
      .mockResolvedValueOnce(jsonOk([recovered]))
      .mockResolvedValueOnce(jsonOk(recovered));

    await expect(
      manager.createPullRequestForWorkspace({
        connectionId: connection.id,
        owner: "acme",
        repo: "web",
        sourceBranch: "feature/audit",
        targetBranch: "main",
        title: "Create PR",
        description: "",
      }),
    ).rejects.toThrow("Check the repository’s pull requests before retrying.");
    expect(fetchImpl.mock.calls.map(([, options]) => (options as RequestInit).method)).toEqual(["POST", "GET", "GET"]);
  });

  test("skips PR creation reconciliation after the original connection is invalidated", async () => {
    const { manager, fetchImpl } = createManager();
    manager.setSnapshot({
      connections: [{ ...connection, profileId: "default", tokenRef: "cred:gh-main" }],
      pullRequests: {},
      inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
    } as never);
    fetchImpl.mockImplementationOnce(async () => {
      manager.invalidateConnection(connection.id, "default");
      throw new Error("Response lost");
    });
    await expect(
      manager.createPullRequestForWorkspace({
        connectionId: connection.id,
        owner: "acme",
        repo: "web",
        sourceBranch: "feature/audit",
        targetBranch: "main",
        title: "PR",
        description: "",
      }),
    ).rejects.toThrow("GitHub did not confirm whether it created the pull request");
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ method: "POST" });
  });

  test("records one failed user-initiated PR creation", async () => {
    const entries: Record<string, unknown>[] = [];
    const { manager, fetchImpl } = createManager({ auditLogStore: { logEntry: (entry) => entries.push(entry) } });
    manager.setSnapshot({
      connections: [{ ...connection, profileId: "default", tokenRef: "cred:gh-main" }],
      pullRequests: {},
      inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
    } as never);
    const baseFetch = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation(async (url, options) => {
      if (String(url).endsWith("/pulls") && (options as RequestInit | undefined)?.method === "POST") {
        return {
          ok: false,
          status: 403,
          headers: { get: () => null },
          json: async () => ({ message: "Write permission denied for private-draft-text" }),
          text: async () => JSON.stringify({ message: "Write permission denied for private-draft-text" }),
        };
      }
      return baseFetch!(url, options);
    });

    await expect(
      manager.createPullRequestForWorkspace({
        connectionId: "gh-main",
        owner: "acme",
        repo: "web",
        sourceBranch: "feature/audit",
        targetBranch: "main",
        title: "Create PR",
        description: "Denied creation",
        workspaceProfileId: "default",
      }),
    ).rejects.toThrow(/403/);

    expect(JSON.stringify(entries)).not.toContain("private-draft-text");
    expect(entries.filter((entry) => entry.category === "write")).toMatchObject([
      {
        operation: "createPullRequest",
        connectionId: "gh-main",
        success: false,
        errorMessage: "GitHub HTTP 403",
        userInitiated: true,
        statusCode: 403,
      },
    ]);
    expect(entries.filter((entry) => entry.category === "write")).toHaveLength(1);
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

describe("GitHubManager addPullRequestComment", () => {
  async function setup(auditLogStore?: { logEntry(entry: Record<string, unknown>): void }, restId?: number) {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42, { id: restId, head: { sha: "sha-42", ref: "feature" } });
    const { manager, fetchImpl } = createManager({
      auditLogStore,
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
    const posts = () =>
      fetchImpl.mock.calls
        .filter(([, options]) => (options as RequestInit | undefined)?.method === "POST")
        .map(([url, options]) => ({
          url: String(url),
          body: JSON.parse(String((options as RequestInit).body)) as Record<string, unknown>,
        }));
    return { prKey, pr, manager, posts, fetchImpl };
  }

  test("refuses comment and review publication through another profile's connection", async () => {
    const { prKey, manager, posts } = await setup();
    await manager.ensurePullRequestDetail(prKey);
    const requestsBefore = posts().length;
    await expect(
      manager.addPullRequestComment({ prKey, body: "comment", viewerProfileId: "foreign-profile" }),
    ).rejects.toThrow("Cross-profile refused");
    await expect(
      manager.submitPullRequestReview({ prKey, event: "APPROVE", viewerProfileId: "foreign-profile" }),
    ).rejects.toThrow("Cross-profile refused");
    await expect(
      manager.submitInlinePullRequestReview({
        prKey,
        event: "COMMENT",
        drafts: [{ body: "comment", anchor: inlineAnchor(prKey) }],
        viewerProfileId: "foreign-profile",
      }),
    ).rejects.toThrow("Cross-profile refused");
    expect(posts()).toHaveLength(requestsBefore);
  });

  test("stops a batch when its patch read times out before submitting review", async () => {
    const { prKey, manager, posts } = await setup();
    await manager.ensurePullRequestDetail(prKey);
    const failure = new DOMException("Patch verification timed out", "TimeoutError");
    const readFiles = vi.fn().mockRejectedValue(failure);
    manager.api.listPullRequestFiles = readFiles;

    await expect(
      manager.submitInlinePullRequestReview({
        prKey,
        event: "COMMENT",
        drafts: [{ body: "Inline note", anchor: inlineAnchor(prKey) }],
      }),
    ).rejects.toBe(failure);
    expect(readFiles).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: connection.id }),
      expect.any(String),
      "acme",
      "web",
      42,
      expect.any(AbortSignal),
    );
    expect(posts().filter(({ url }) => url.endsWith("/reviews"))).toEqual([]);
  });

  test.each([
    "complete",
    "incomplete",
    "readback-missing",
    "readback-denied",
    "wrong-body",
    "wrong-readback-body",
  ] as const)("submits a pinned inline review once with a %s receipt", async (confirmation) => {
    const entries: Record<string, unknown>[] = [];
    const { prKey, manager, fetchImpl, posts } = await setup({ logEntry: (entry) => entries.push(entry) });
    const file = { ...parserPatch, patch: "@@ -12 +12,2 @@\n-before\n+after\n+next", additions: 2 };
    const left = inlineAnchor(prKey, "old", file);
    const right = buildGitHubReviewAnchor(prKey, left, [normalizeGitHubPatchFile(file)], left.path, 13, "new", 12)!;
    const readFiles = vi.fn().mockResolvedValue([file]);
    manager.api.listPullRequestFiles = readFiles;
    await manager.ensurePullRequestDetail(prKey);
    readFiles.mockClear();
    const remoteReceipt = {
      id: 8,
      state: "CHANGES_REQUESTED",
      commit_id: left.headSha,
      user: { id: 7 },
      body: "Please address the inline notes.",
      pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
    };
    const originalFetch = fetchImpl.getMockImplementation()!;
    const readbackFailure = confirmation === "readback-missing" ? 404 : confirmation === "readback-denied" ? 401 : null;
    const readbackUrl = `${remoteReceipt.pull_request_url}/reviews/8`;
    const observedReceipt =
      confirmation === "wrong-readback-body" ? { ...remoteReceipt, body: "Different review." } : remoteReceipt;
    const postReceipt =
      confirmation === "complete"
        ? remoteReceipt
        : confirmation === "wrong-body"
          ? { ...remoteReceipt, body: "Different review." }
          : { id: 8 };
    fetchImpl.mockImplementation((url, options) => {
      if (String(url).endsWith("/pulls/42/reviews") && (options as RequestInit)?.method === "POST") {
        return Promise.resolve(jsonOk(postReceipt));
      }
      if (String(url) === readbackUrl) {
        return Promise.resolve(
          readbackFailure ? { ...jsonOk(null), ok: false, status: readbackFailure } : jsonOk(observedReceipt),
        );
      }
      return originalFetch(url, options);
    });

    const reservedOperationId = "ecd435f6-fbc1-4a12-93a4-6d10b641fa33";
    const result = manager.submitInlinePullRequestReview({
      reservedOperationId,
      prKey,
      event: "REQUEST_CHANGES",
      body: remoteReceipt.body,
      drafts: [
        { body: "Keep this", anchor: left },
        { body: "Simplify this range", anchor: right },
      ],
    });
    if (readbackFailure || confirmation === "wrong-body" || confirmation === "wrong-readback-body") {
      await expect(result).rejects.toThrow("GitHub did not confirm the inline review");
      expect(posts().filter(({ url }) => url.endsWith("/pulls/42/reviews"))).toHaveLength(1);
      expect(entries.filter((entry) => entry.url === readbackUrl)).toMatchObject(
        confirmation === "wrong-body"
          ? []
          : [{ method: "GET", operationId: reservedOperationId, statusCode: readbackFailure ?? 200 }],
      );
      if (readbackFailure === 401) {
        expect(manager.getSnapshot().connections[0]).toMatchObject({ accessDenied: true });
        expect(manager.getSnapshot().pullRequests[prKey]).toBeUndefined();
      }
      return;
    }
    const receipt = await result;
    expect(entries.filter((entry) => entry.url === readbackUrl)).toHaveLength(confirmation === "incomplete" ? 1 : 0);
    expect(receipt).toEqual({
      reviewId: 8,
      auditOperationId: reservedOperationId,
      state: "CHANGES_REQUESTED",
      commitId: left.headSha,
      accountId: "7",
      pullRequestUrl: "https://api.github.com/repos/acme/web/pulls/42",
    });
    expect(entries.filter((entry) => entry.category === "write")).toEqual([
      expect.objectContaining({ operation: "submitReview", operationId: receipt.auditOperationId, success: true }),
    ]);
    expect(readFiles).toHaveBeenCalledOnce();
    expect(posts().filter(({ url }) => url.endsWith("/pulls/42/reviews"))).toEqual([
      {
        url: "https://api.github.com/repos/acme/web/pulls/42/reviews",
        body: {
          body: remoteReceipt.body,
          event: "REQUEST_CHANGES",
          commit_id: left.headSha,
          comments: [
            { body: "Keep this", path: left.path, line: 12, side: "LEFT" },
            {
              body: "Simplify this range",
              path: right.path,
              line: 13,
              side: "RIGHT",
              start_line: 12,
              start_side: "RIGHT",
            },
          ],
        },
      },
    ]);
  });

  test("does not confirm a late inline review batch after the token changes", async () => {
    const secrets = { "cred:gh-main": "first-token" };
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const { manager } = createManager({
      secrets,
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: defaultPr("acme", "web", 42, { head: { sha: "sha-42", ref: "feature" } }) },
      },
    });
    await manager.sync({ connections: [connection] });
    const anchor = inlineAnchor(prKey);
    const submit = vi.fn(async () => {
      secrets["cred:gh-main"] = "replacement-token";
      return {
        id: 8,
        state: "COMMENTED",
        commit_id: anchor.headSha,
        user: { id: 7 },
        pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
      };
    });
    manager.api.submitReview = submit;
    await expect(
      manager.submitInlinePullRequestReview({ prKey, event: "COMMENT", drafts: [{ body: "Pinned note", anchor }] }),
    ).rejects.toThrow("GitHub did not confirm the inline review");
    expect(submit).toHaveBeenCalledOnce();
  });

  test.each([
    { state: "PENDING" },
    { user: { id: 8 } },
    { commit_id: "another-head" },
    { pull_request_url: "https://api.github.com/repos/acme/web/pulls/43" },
  ])("holds the batch for verification when the review receipt differs: %j", async (change) => {
    const { prKey, manager } = await setup();
    const anchor = inlineAnchor(prKey);
    const submit = vi.fn().mockResolvedValue({
      id: 8,
      state: "COMMENTED",
      commit_id: anchor.headSha,
      user: { id: 7 },
      pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
      ...change,
    });
    manager.api.submitReview = submit;
    await expect(
      manager.submitInlinePullRequestReview({ prKey, event: "COMMENT", drafts: [{ body: "Pinned note", anchor }] }),
    ).rejects.toMatchObject({ name: "GitHubReviewPublishUncertainError" });
    expect(submit).toHaveBeenCalledOnce();
  });

  test("verifies the entire inline batch before submission and never retries a lost reply", async () => {
    const { prKey, manager } = await setup();
    const anchor = inlineAnchor(prKey);
    const submit = vi.fn().mockRejectedValue(new Error("Connection reset after send"));
    manager.api.submitReview = submit;
    const draft = { body: "Pinned note", anchor };
    await expect(
      manager.submitInlinePullRequestReview({
        prKey,
        event: "COMMENT",
        drafts: [draft, { ...draft, anchor: { ...anchor, baseSha: "changed" } }],
      }),
    ).rejects.toThrow("same verified GitHub pull request and revision");
    await expect(
      manager.submitInlinePullRequestReview({
        prKey,
        event: "COMMENT",
        drafts: [draft, { ...draft, anchor: { ...anchor, patchHash: "different" } }],
      }),
    ).rejects.toThrow("patch changed or could not be verified");
    expect(submit).not.toHaveBeenCalled();

    await expect(manager.submitInlinePullRequestReview({ prKey, event: "COMMENT", drafts: [draft] })).rejects.toThrow(
      "GitHub did not confirm the inline review",
    );
    expect(submit).toHaveBeenCalledOnce();
  });

  test.each([
    ["old", "LEFT"],
    ["new", "RIGHT"],
  ] as const)("publishes a %s-side draft on the pinned head", async (lineSide, side) => {
    const { prKey, manager, posts } = await setup();

    await manager.addPullRequestComment({
      prKey,
      body: "The parser can throw here.",
      filePath: "/src\\parser.ts",
      lineNumber: 12,
      lineSide,
      diffAnchor: inlineAnchor(prKey, lineSide),
    });

    expect(posts()).toEqual([
      {
        url: "https://api.github.com/repos/acme/web/pulls/42/comments",
        body: { body: "The parser can throw here.", commit_id: "sha-42", path: "src/parser.ts", line: 12, side },
      },
    ]);
  });

  test.each([
    { commit_id: "another-head" },
    { line: 13 },
    { line: null, original_line: 13 },
    { side: "LEFT" },
    { start_line: 10 },
  ])("does not confirm a direct inline comment on a different target (%o)", async (change) => {
    const { prKey, manager } = await setup();
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const receipt = {
      id: 501,
      pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
      body: "Pinned note",
      path: "src/parser.ts",
      commit_id: "sha-42",
      ...change,
    };
    const send = vi.spyOn(api, "createReviewComment").mockResolvedValue(receipt);
    const readBack = vi.spyOn(api, "readPullRequestWriteReceipt").mockResolvedValue(receipt);
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Pinned note",
        filePath: "src/parser.ts",
        lineNumber: 12,
        diffAnchor: inlineAnchor(prKey),
      }),
    ).rejects.toThrow("GitHub did not confirm the comment");
    expect(send).toHaveBeenCalledOnce();
    expect(readBack).not.toHaveBeenCalled();
  });

  test("publishes an inline draft when the pinned blob and patch still match", async () => {
    const { prKey, manager, posts } = await setup();
    const file = { ...parserPatch, sha: "a".repeat(40), status: "modified" };
    manager.api.listPullRequestFiles = vi.fn().mockResolvedValue([file]);
    const diffAnchor = inlineAnchor(prKey, "new", file);
    expect(diffAnchor.fileFingerprint).toMatch(/^[a-f0-9]{64}$/);

    await manager.addPullRequestComment({
      prKey,
      body: "Pinned file identity.",
      filePath: "src/parser.ts",
      lineNumber: 12,
      diffAnchor,
    });
    expect(posts()).toHaveLength(1);
  });

  test.each(["changed", "missing"] as const)(
    "refuses a pinned file with a %s blob even when the patch text matches",
    async (state) => {
      const { prKey, manager, posts } = await setup();
      const file = { ...parserPatch, sha: "a".repeat(40), status: "modified" };
      manager.api.listPullRequestFiles = vi
        .fn()
        .mockResolvedValue([{ ...file, sha: state === "changed" ? "b".repeat(40) : undefined }]);

      await expect(
        manager.addPullRequestComment({
          prKey,
          body: "Pinned file identity.",
          filePath: "src/parser.ts",
          lineNumber: 12,
          diffAnchor: inlineAnchor(prKey, "new", file),
        }),
      ).rejects.toThrow("patch changed or could not be verified");
      expect(posts()).toEqual([]);
    },
  );

  test.each(["comment", "batch"])(
    "refuses a pinned inline %s after the PR is retargeted with the same SHA",
    async (kind) => {
      const { prKey, pr, manager, posts } = await setup();
      await manager.ensurePullRequestDetail(prKey);
      manager.api.getPullRequest = vi.fn().mockResolvedValue({ ...pr, base: { ...pr.base, ref: "release" } });
      const anchor = inlineAnchor(prKey);
      const send =
        kind === "batch"
          ? manager.submitInlinePullRequestReview({ prKey, event: "COMMENT", drafts: [{ body: "Pinned", anchor }] })
          : manager.addPullRequestComment({
              prKey,
              body: "Pinned",
              filePath: "src/parser.ts",
              lineNumber: 12,
              diffAnchor: anchor,
            });
      await expect(send).rejects.toThrow("Move anchor");
      expect(posts()).toEqual([]);
    },
  );

  test("waits for the known pre-push head to advance before publishing", async () => {
    const { prKey, pr, manager, posts } = await setup();
    await manager.ensurePullRequestDetail(prKey);
    const getPullRequest = vi
      .fn()
      .mockResolvedValueOnce({ ...pr, head: { ...pr.head, sha: "pre-push-head" } })
      .mockResolvedValue(pr);
    manager.api.getPullRequest = getPullRequest;

    await manager.addPullRequestComment({
      prKey,
      body: "A pinned inline note.",
      filePath: "src/parser.ts",
      lineNumber: 12,
      diffAnchor: inlineAnchor(prKey),
      previousPushedHeadSha: "pre-push-head",
    });

    expect(getPullRequest).toHaveBeenCalledTimes(3);
    expect(getPullRequest.mock.calls[0]?.[5]).toBeInstanceOf(AbortSignal);
    expect(posts()).toEqual([expect.objectContaining({ body: expect.objectContaining({ commit_id: "sha-42" }) })]);
  });

  test("fails immediately if the pre-push head is returned with a different base", async () => {
    const { prKey, pr, manager, posts } = await setup();
    await manager.ensurePullRequestDetail(prKey);
    const getPullRequest = vi.fn().mockResolvedValue({
      ...pr,
      head: { ...pr.head, sha: "pre-push-head" },
      base: { ...pr.base, sha: "other-base" },
    });
    manager.api.getPullRequest = getPullRequest;

    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "A pinned inline note.",
        filePath: "src/parser.ts",
        lineNumber: 12,
        diffAnchor: inlineAnchor(prKey),
        previousPushedHeadSha: "pre-push-head",
      }),
    ).rejects.toThrow("head or base changed");

    expect(getPullRequest).toHaveBeenCalledOnce();
    expect(posts()).toEqual([]);
  });

  test.each(["head", "base"] as const)("refuses to publish a draft after the %s changed", async (ref) => {
    const { prKey, pr, manager, posts } = await setup();
    pr[ref].sha = "changed";
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Inline note.",
        filePath: "src/parser.ts",
        lineNumber: 12,
        diffAnchor: inlineAnchor(prKey),
      }),
    ).rejects.toThrow("head or base changed");
    expect(posts()).toEqual([]);
  });

  test("requires re-anchoring after a draft's verified GitHub account changes", async () => {
    const { prKey, manager, posts } = await setup();
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Inline note.",
        filePath: "src/parser.ts",
        lineNumber: 12,
        diffAnchor: { ...inlineAnchor(prKey), accountId: "different-account" },
      }),
    ).rejects.toThrow("connection or host differs");
    expect(posts()).toEqual([]);
  });

  test("refuses an inline draft whose requested file differs from its verified anchor", async () => {
    const { prKey, manager, posts } = await setup();
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Wrong file",
        filePath: "src/other.ts",
        lineNumber: 12,
        diffAnchor: inlineAnchor(prKey),
      }),
    ).rejects.toThrow("Move anchor");
    expect(posts()).toEqual([]);
  });

  test("refuses a reply to a verified review root on a different file", async () => {
    const { prKey, manager, posts } = await setup();
    await expect(
      manager.addPullRequestComment({ prKey, body: "Wrong file", threadId: 777, filePath: "src/other.ts" }),
    ).rejects.toThrow("The GitHub review thread could not be verified");
    expect(posts()).toEqual([]);
  });

  test("requires explicit re-anchoring of legacy drafts", async () => {
    const { prKey, manager, posts } = await setup();
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Inline note.",
        filePath: "src/parser.ts",
        lineNumber: 12,
      }),
    ).rejects.toThrow("Move anchor");
    expect(posts()).toEqual([]);
  });

  test("replies inside a review-comment thread", async () => {
    const { prKey, manager, posts, fetchImpl } = await setup();
    const baseFetch = fetchImpl.getMockImplementation()!;
    const targetUrl = "https://api.github.com/repos/acme/web/pulls/42";
    fetchImpl.mockImplementation((url, options) =>
      String(url) === `${targetUrl}/comments/777/replies`
        ? Promise.resolve(
            jsonOk({
              id: 502,
              user: { id: 7 },
              body: "Fixed.",
              pull_request_url: targetUrl,
              in_reply_to_id: 777,
              path: "src/parser.ts",
            }),
          )
        : baseFetch(url, options),
    );
    await manager.addPullRequestComment({ prKey, body: "Fixed.", threadId: 777, filePath: "src/parser.ts" });
    expect(posts()).toEqual([
      { url: "https://api.github.com/repos/acme/web/pulls/42/comments/777/replies", body: { body: "Fixed." } },
    ]);
  });

  test.each([
    { id: 777, pull_request_url: "https://api.github.com/repos/acme/web/pulls/43" },
    { id: 777, pull_request_url: "https://api.github.com/repos/acme/web/pulls/42", in_reply_to_id: 776 },
  ])("rejects replies to a comment outside the target PR roots", async (comment) => {
    const { prKey, manager, posts, fetchImpl } = await setup();
    const baseFetch = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation((url, options) =>
      String(url).endsWith("/pulls/comments/777") ? Promise.resolve(jsonOk(comment)) : baseFetch(url, options),
    );
    await expect(
      manager.addPullRequestComment({ prKey, body: "Reply", threadId: 777, filePath: "src/parser.ts" }),
    ).rejects.toThrow("could not be verified");
    expect(posts()).toEqual([]);
  });

  test("reports a failed thread lookup before attempting a reply write", async () => {
    const { prKey, manager, posts } = await setup();
    manager.api.verifyReviewCommentReplyTarget = vi.fn().mockRejectedValue(new Error("Thread lookup failed"));
    await expect(
      manager.addPullRequestComment({ prKey, body: "Reply", threadId: 777, filePath: "src/parser.ts" }),
    ).rejects.toThrow("Thread lookup failed");
    expect(posts()).toEqual([]);
  });

  test.each(["comment", "reply", "review"])("records a rejected token after a %s write", async (kind) => {
    const { prKey, manager } = await setup();
    const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
    const send = vi.fn().mockRejectedValue(denied);
    if (kind === "reply") manager.api.createReviewCommentReply = send;
    else if (kind === "review") manager.api.submitReview = send;
    else manager.api.createIssueComment = send;

    const result =
      kind === "review"
        ? manager.submitPullRequestReview({ prKey, event: "APPROVE" })
        : manager.addPullRequestComment({
            prKey,
            body: "Draft",
            ...(kind === "reply" && { threadId: 777, filePath: "src/parser.ts" }),
          });
    await expect(result).rejects.toBe(denied);
    expect(send).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot().pullRequests[prKey]).toBeUndefined();
    expect(manager.getSnapshot().connections[0]).toMatchObject({ accessDenied: true });
    expect(manager.reviewStore.getState().connections?.[connection.id]?.githubDeniedScope).toMatch(/^[a-f0-9]{64}$/);
  });

  test("does not post a reply when the token changed during thread verification", async () => {
    const secrets = { "cred:gh-main": "first-token" };
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const { manager } = createManager({
      secrets,
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: defaultPr("acme", "web", 42) },
      },
    });
    await manager.sync({ connections: [connection] });
    manager.api.verifyReviewCommentReplyTarget = vi.fn(async () => {
      secrets["cred:gh-main"] = "replacement-token";
    });
    const send = vi.fn();
    manager.api.createReviewCommentReply = send;
    await expect(
      manager.addPullRequestComment({ prKey, body: "Draft", threadId: 777, filePath: "src/parser.ts" }),
    ).rejects.toThrow("The GitHub connection changed while preparing the write.");
    expect(send).not.toHaveBeenCalled();
    expect(manager.getSnapshot().pullRequests[prKey]).toBeDefined();
  });

  test("does not confirm a late comment receipt after the token changes", async () => {
    const secrets = { "cred:gh-main": "first-token" };
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const { manager } = createManager({
      secrets,
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: defaultPr("acme", "web", 42) },
      },
    });
    await manager.sync({ connections: [connection] });
    const send = vi.fn(async () => {
      secrets["cred:gh-main"] = "replacement-token";
      return {
        id: 501,
        user: { id: 7 },
        body: "Pinned note",
        issue_url: "https://api.github.com/repos/acme/web/issues/42",
      };
    });
    manager.api.createIssueComment = send;
    await expect(
      manager.addPullRequestComment({ prKey, body: "Pinned note", reservedOperationId: "note-operation" }),
    ).rejects.toThrow("GitHub did not confirm the comment");
    expect(send).toHaveBeenCalledOnce();
  });

  test.each(["conversation", "reply"])("reports an uncertain outcome after a lost %s response", async (kind) => {
    const { prKey, manager } = await setup();
    const send = vi.fn().mockRejectedValue(new Error("Connection reset after sending POST"));
    if (kind === "reply") manager.api.createReviewCommentReply = send;
    else manager.api.createIssueComment = send;
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Draft",
        ...(kind === "reply" && { threadId: 777, filePath: "src/parser.ts" }),
      }),
    ).rejects.toHaveProperty("name", "GitHubCommentPublishUncertainError");
    expect(send).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot().connections[0]).not.toHaveProperty("accessDenied");
  });

  test.for(["conversation", "reply"])(
    "shares one relay-bounded deadline across the %s comment's preflight, POST and read-back",
    async (kind, { onTestFinished }) => {
      const { prKey, manager } = await setup();
      const deadline = new AbortController();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const timeoutSpy = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementation((ms) => (ms === 25_000 ? deadline.signal : timeout(ms)));
      onTestFinished(() => timeoutSpy.mockRestore());
      const detail = vi.spyOn(manager, "ensurePullRequestDetail");
      const api = manager.api as ReturnType<typeof createGitHubApi>;
      const readBack = vi.spyOn(api, "readPullRequestWriteReceipt").mockResolvedValue({
        id: 501,
        user: { id: 7 },
        body: "Draft",
        ...(kind === "reply"
          ? {
              pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
              in_reply_to_id: 777,
              path: "src/parser.ts",
            }
          : { issue_url: "https://api.github.com/repos/acme/web/issues/42" }),
      });
      // A bare id forces the read-back.
      const send = vi.fn().mockResolvedValue({ id: 501 });
      if (kind === "reply") manager.api.createReviewCommentReply = send;
      else manager.api.createIssueComment = send;
      const comment = { prKey, body: "Draft", ...(kind === "reply" && { threadId: 777, filePath: "src/parser.ts" }) };

      await manager.addPullRequestComment(comment);
      expect(detail).toHaveBeenCalledWith(prKey, { signal: deadline.signal });
      expect(send.mock.calls[0].at(-1)).toBe(deadline.signal);
      expect(readBack.mock.calls[0].at(-1)).toBe(deadline.signal);

      // The deadline expires while the POST is in flight: the outcome is unconfirmed,
      // never a definite failure that would invite a duplicate comment.
      send.mockReset().mockImplementation(async (...args: unknown[]) => {
        deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
        (args.at(-1) as AbortSignal).throwIfAborted();
      });
      await expect(manager.addPullRequestComment(comment)).rejects.toHaveProperty(
        "name",
        "GitHubCommentPublishUncertainError",
      );
      expect(send).toHaveBeenCalledOnce();

      // Expired before the POST: a plain failure, nothing sent.
      send.mockReset();
      await expect(manager.addPullRequestComment(comment)).rejects.not.toHaveProperty(
        "name",
        "GitHubCommentPublishUncertainError",
      );
      expect(send).not.toHaveBeenCalled();
    },
  );

  test.each(["conversation", "reply"])("rejects a %s comment when GitHub returns a different PR", async (kind) => {
    const { prKey, manager } = await setup();
    await manager.ensurePullRequestDetail(prKey);
    vi.spyOn(manager.api as ReturnType<typeof createGitHubApi>, "getPullRequest").mockResolvedValue(
      defaultPr("acme", "web", 43),
    );
    const send = vi.fn();
    if (kind === "reply") manager.api.createReviewCommentReply = send;
    else manager.api.createIssueComment = send;
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Draft",
        ...(kind === "reply" && { threadId: 777, filePath: "src/parser.ts" }),
      }),
    ).rejects.toThrow("GitHub did not return the pull request selected for this comment.");
    expect(send).not.toHaveBeenCalled();
  });

  test("blocks comment publication when the PR REST ID changes", async () => {
    const { prKey, pr, manager, posts } = await setup(undefined, 700);
    await manager.ensurePullRequestDetail(prKey);
    vi.spyOn(manager.api as ReturnType<typeof createGitHubApi>, "getPullRequest").mockResolvedValue({ ...pr, id: 701 });
    await expect(manager.addPullRequestComment({ prKey, body: "Draft" })).rejects.toThrow(
      "GitHub did not return the pull request selected for this comment.",
    );
    expect(posts()).toEqual([]);
  });

  test("blocks an overlapping review write while a comment is publishing", async () => {
    const { prKey, manager } = await setup(undefined, 700);
    const renamedPrKey = createPullRequestKey("gh-main", "acme", "renamed", 42);
    const original = manager.ensurePullRequestDetail.bind(manager);
    vi.spyOn(manager, "ensurePullRequestDetail").mockImplementation(async (key, options) => {
      if (key !== renamedPrKey) return original(key, options);
      return {
        connectionId: connection.id,
        repository: { owner: "acme", name: "renamed" },
        pullRequest: { number: 42, restId: 700 },
      };
    });
    let release!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      release = resolve;
    });
    const createComment = vi.fn(async () => {
      await inFlight;
      return {
        id: 501,
        user: { id: 7 },
        body: "A comment.",
        issue_url: "https://api.github.com/repos/acme/web/issues/42",
      };
    });
    const receipt = {
      id: 8,
      state: "COMMENTED",
      body: "A review.",
      user: { id: 7 },
      commit_id: "sha-42",
      pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
    };
    const submitReview = vi.fn().mockResolvedValue(receipt);
    manager.api.createIssueComment = createComment;
    manager.api.submitReview = submitReview;

    const first = manager.addPullRequestComment({ prKey, body: "A comment." });
    try {
      await vi.waitFor(() => expect(createComment).toHaveBeenCalledTimes(1));
      await expect(manager.submitPullRequestReview({ prKey, event: "COMMENT", body: "A review." })).rejects.toThrow(
        "Another comment or review is being published",
      );
      await expect(
        manager.submitPullRequestReview({
          prKey: renamedPrKey,
          event: "COMMENT",
          body: "A review.",
        }),
      ).rejects.toThrow("Another comment or review is being published");
      expect(submitReview).not.toHaveBeenCalled();
    } finally {
      release();
      await first;
    }

    await expect(manager.submitPullRequestReview({ prKey, event: "COMMENT", body: "A review." })).resolves.toEqual(
      receipt,
    );
    expect(submitReview).toHaveBeenCalledTimes(1);
  });

  test("audits one successful provider write for a PR conversation comment", async () => {
    const entries: Record<string, unknown>[] = [];
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42);
    const { manager, fetchImpl } = createManager({
      auditLogStore: { logEntry: (entry) => entries.push(entry) },
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });

    const reservedOperationId = "ecd435f6-fbc1-4a12-93a4-6d10b641fa33";
    const targetUrl = "https://api.github.com/repos/acme/web/issues/42";
    const originalFetch = fetchImpl.getMockImplementation()!;
    const responses = [
      { id: 501, user: { id: 7 }, issue_url: targetUrl, body: "One audited comment." },
      { id: 502, issue_url: "https://api.github.com/repos/acme/web/issues/43" },
      { id: 503 },
      {},
      { id: 504, issue_url: targetUrl, body: "Different comment." },
    ];
    const readbackUrl = "https://api.github.com/repos/acme/web/issues/comments/503";
    fetchImpl.mockImplementation((url, options) => {
      if (String(url) === `${targetUrl}/comments` && (options as RequestInit)?.method === "POST") {
        return Promise.resolve(jsonOk(responses.shift()));
      }
      if (String(url) === readbackUrl) {
        return Promise.resolve(
          jsonOk({ id: 503, user: { id: 7 }, issue_url: targetUrl, body: "A recovered comment." }),
        );
      }
      if (String(url) === "https://api.github.com/repos/acme/web/issues/comments/504") {
        return Promise.resolve(jsonOk({ id: 504, issue_url: targetUrl, body: "Different comment." }));
      }
      return originalFetch(url, options);
    });
    await expect(
      manager.addPullRequestComment({ prKey, body: "One audited comment.", reservedOperationId }),
    ).resolves.toEqual({
      kind: "github-comment",
      auditOperationId: reservedOperationId,
      commentId: 501,
      targetUrl,
    });

    const writes = entries.filter((entry) => entry.category === "write");
    expect(writes).toMatchObject([
      {
        operation: "createIssueComment",
        operationId: reservedOperationId,
        connectionId: "gh-main",
        success: true,
        userInitiated: true,
      },
    ]);
    const details = JSON.parse(String(writes[0]?.details)) as { operationId?: string };
    expect(details.operationId).toBe(reservedOperationId);
    await expect(
      manager.addPullRequestComment({ prKey, body: "A second comment.", reservedOperationId: "another-operation" }),
    ).rejects.toThrow("GitHub did not confirm the comment");
    await expect(
      manager.addPullRequestComment({ prKey, body: "A recovered comment.", reservedOperationId: "recovery-operation" }),
    ).resolves.toMatchObject({ commentId: 503, auditOperationId: "recovery-operation" });
    expect(entries.filter((entry) => entry.operationId === "recovery-operation")).toMatchObject([
      { method: "GET", operation: "getPullRequest" },
      { method: "POST" },
      { method: "GET", url: readbackUrl },
    ]);
    await expect(
      manager.addPullRequestComment({ prKey, body: "No confirmed ID.", reservedOperationId: "missing-id" }),
    ).rejects.toThrow("GitHub did not confirm the comment");
    expect(entries.filter((entry) => entry.operationId === "missing-id")).toMatchObject([
      { method: "GET", operation: "getPullRequest" },
      { method: "POST" },
    ]);
    await expect(
      manager.addPullRequestComment({ prKey, body: "Verify the submitted text.", reservedOperationId: "wrong-body" }),
    ).rejects.toThrow("GitHub did not confirm the comment");
    expect(entries.filter((entry) => entry.operationId === "wrong-body")).toMatchObject([
      { method: "GET", operation: "getPullRequest" },
      { method: "POST" },
      { method: "GET" },
    ]);
  });

  test("audits inline review comments and thread replies as separate provider writes", async () => {
    const entries: Record<string, unknown>[] = [];
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42, { head: { sha: "sha-42", ref: "feature" } });
    const { manager, fetchImpl } = createManager({
      auditLogStore: { logEntry: (entry) => entries.push(entry) },
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });

    const targetUrl = "https://api.github.com/repos/acme/web/pulls/42";
    const originalFetch = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation((url, options) => {
      if ((options as RequestInit)?.method === "POST") {
        if (String(url) === `${targetUrl}/comments`) {
          return Promise.resolve(
            jsonOk({
              id: 501,
              user: { id: 7 },
              pull_request_url: targetUrl,
              body: "Inline note.",
              path: "src/parser.ts",
              commit_id: "sha-42",
            }),
          );
        }
        if (String(url) === `${targetUrl}/comments/777/replies`) {
          return Promise.resolve(
            jsonOk({
              id: 502,
              user: { id: 7 },
              pull_request_url: targetUrl,
              body: "Reply to thread.",
              in_reply_to_id: 777,
              path: "src/parser.ts",
            }),
          );
        }
      }
      return originalFetch(url, options);
    });
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Inline note.",
        filePath: "src/parser.ts",
        lineNumber: 12,
        diffAnchor: inlineAnchor(prKey),
        reservedOperationId: "inline-operation",
      }),
    ).resolves.toEqual({ kind: "github-comment", auditOperationId: "inline-operation", commentId: 501, targetUrl });
    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Reply to thread.",
        threadId: 777,
        filePath: "src/parser.ts",
        reservedOperationId: "reply-operation",
      }),
    ).resolves.toEqual({ kind: "github-comment", auditOperationId: "reply-operation", commentId: 502, targetUrl });

    expect(entries.filter((entry) => entry.category === "write")).toMatchObject([
      {
        operation: "createReviewComment",
        connectionId: "gh-main",
        success: true,
        userInitiated: true,
      },
      {
        operation: "createReviewComment",
        connectionId: "gh-main",
        success: true,
        userInitiated: true,
      },
    ]);
    expect(entries.filter((entry) => entry.category === "write")).toHaveLength(2);
  });

  test.each([undefined, "reply-operation"])(
    "does not confirm a review reply whose receipt belongs to a different file (operation %s)",
    async (reservedOperationId) => {
      const { prKey, manager } = await setup();
      const api = manager.api as ReturnType<typeof createGitHubApi>;
      const receipt = {
        id: 502,
        pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
        body: "Reply",
        in_reply_to_id: 777,
        path: "src/other.ts",
      };
      const send = vi.spyOn(api, "createReviewCommentReply").mockResolvedValue(receipt);
      const verify = vi.spyOn(api, "readPullRequestWriteReceipt").mockResolvedValue({
        ...receipt,
        user: { id: 7 },
        path: "src/parser.ts",
      });
      await expect(
        manager.addPullRequestComment({
          prKey,
          body: "Reply",
          threadId: 777,
          filePath: "src/parser.ts",
          reservedOperationId,
        }),
      ).rejects.toThrow("GitHub did not confirm the comment");
      expect(send).toHaveBeenCalledOnce();
      expect(verify).not.toHaveBeenCalled();
    },
  );

  test("records failed inline review comments and thread replies as provider writes", async () => {
    const entries: Record<string, unknown>[] = [];
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42, { head: { sha: "sha-42", ref: "feature" } });
    const { manager, fetchImpl } = createManager({
      auditLogStore: { logEntry: (entry) => entries.push(entry) },
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
    const baseFetch = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation(async (url, options) => {
      const href = String(url);
      if (
        (href.includes("/pulls/42/comments") ||
          href.includes("/issues/42/comments") ||
          href.includes("/pulls/42/reviews")) &&
        (options as RequestInit | undefined)?.method === "POST"
      ) {
        return {
          ok: false,
          status: 403,
          headers: { get: () => null },
          json: async () => ({ message: "Review permission denied" }),
          text: async () => JSON.stringify({ message: "Review permission denied" }),
        };
      }
      return baseFetch!(url, options);
    });

    await expect(
      manager.addPullRequestComment({
        prKey,
        body: "Inline note.",
        filePath: "src/parser.ts",
        lineNumber: 12,
        diffAnchor: inlineAnchor(prKey),
      }),
    ).rejects.toThrow(/403/);
    await expect(
      manager.addPullRequestComment({ prKey, body: "Thread reply.", threadId: 777, filePath: "src/parser.ts" }),
    ).rejects.toThrow(/403/);
    await expect(manager.addPullRequestComment({ prKey, body: "Conversation comment." })).rejects.toThrow(/403/);
    await expect(manager.submitPullRequestReview({ prKey, event: "APPROVE", body: "Approved." })).rejects.toThrow(
      /403/,
    );

    expect(entries.filter((entry) => entry.category === "write")).toMatchObject([
      {
        operation: "createReviewComment",
        connectionId: "gh-main",
        success: false,
        userInitiated: true,
        statusCode: 403,
      },
      {
        operation: "createReviewComment",
        connectionId: "gh-main",
        success: false,
        userInitiated: true,
        statusCode: 403,
      },
      {
        operation: "createIssueComment",
        connectionId: "gh-main",
        success: false,
        userInitiated: true,
        statusCode: 403,
      },
      {
        operation: "submitReview",
        connectionId: "gh-main",
        success: false,
        userInitiated: true,
        statusCode: 403,
      },
    ]);
    expect(entries.filter((entry) => entry.category === "write")).toHaveLength(4);
  });

  test("audits one successful submitted PR review", async () => {
    const entries: Record<string, unknown>[] = [];
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const pr = defaultPr("acme", "web", 42);
    const { manager } = createManager({
      auditLogStore: { logEntry: (entry) => entries.push(entry) },
      fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });

    await manager.submitPullRequestReview({ prKey, event: "APPROVE", body: "Looks good." });

    expect(entries.filter((entry) => entry.category === "write")).toMatchObject([
      {
        operation: "submitReview",
        connectionId: "gh-main",
        success: true,
        userInitiated: true,
      },
    ]);
  });

  test.each([
    { side: "base", change: { sha: "different-base" } },
    { side: "base", change: { ref: "release" } },
    { side: "head", change: { ref: "other-feature" } },
  ] as const)(
    "does not submit a standalone review after the selected revision changes (%o)",
    async ({ side, change }) => {
      const { prKey, manager, pr: original } = await setup();
      await manager.ensurePullRequestDetail(prKey);
      const api = manager.api as ReturnType<typeof createGitHubApi>;
      vi.spyOn(api, "getPullRequest").mockResolvedValue({
        ...original,
        [side]: { ...original[side], ...change },
      });
      const submit = vi.spyOn(api, "submitReview");
      await expect(manager.submitPullRequestReview({ prKey, event: "APPROVE" })).rejects.toThrow("revision changed");
      expect(submit).not.toHaveBeenCalled();
    },
  );

  test("checks the action's pinned identity in the final review publication read", async () => {
    const { prKey, manager, pr } = await setup();
    await manager.ensurePullRequestDetail(prKey);
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    vi.spyOn(api, "getPullRequest").mockResolvedValue(pr);
    const submit = vi.spyOn(api, "submitReview");

    await expect(
      manager.submitPullRequestReview({
        prKey,
        event: "APPROVE",
        expectedIdentity: { nodeId: "previous-pr-node" },
      }),
    ).rejects.toThrow("did not return the pull request selected for this review");
    expect(submit).not.toHaveBeenCalled();
  });

  test("blocks an action approval when the final PR author matches the authenticated account ID", async () => {
    const { prKey, manager, pr } = await setup();
    await manager.ensurePullRequestDetail(prKey);
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    vi.spyOn(api, "getPullRequest").mockResolvedValue({
      ...pr,
      node_id: "node-42",
      user: { id: 7, login: "renamed-user" },
    });
    const submit = vi.spyOn(api, "submitReview");

    await expect(
      manager.submitPullRequestReview({
        prKey,
        event: "APPROVE",
        expectedIdentity: { nodeId: "node-42" },
      }),
    ).rejects.toThrow("You cannot approve your own pull request.");
    expect(submit).not.toHaveBeenCalled();
  });

  test("does not publish the approval if the target repository ID changes at the same revision", async () => {
    const { prKey, manager, pr } = await setup();
    await manager.ensurePullRequestDetail(prKey);
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    vi.spyOn(api, "getPullRequest").mockResolvedValue({
      ...pr,
      user: { id: 8, login: "other-author" },
      head: { ...pr.head, repo: { full_name: "fork/web" } },
      base: { ...pr.base, repo: { ...pr.base.repo, id: 502 } },
    });
    const submit = vi.spyOn(api, "submitReview");

    await expect(
      manager.submitPullRequestReview({
        prKey,
        event: "APPROVE",
        expectedIdentity: {
          nodeId: pr.node_id,
          revision: {
            source: { branch: pr.head.ref, sha: pr.head.sha, repository: "fork/web" },
            target: { branch: pr.base.ref, sha: pr.base.sha, repository: "acme/web", repositoryId: 501 },
          },
        },
      }),
    ).rejects.toThrow("revision changed");
    expect(submit).not.toHaveBeenCalled();
  });

  test("reports a lost standalone review response without submitting it again", async () => {
    const { prKey, manager } = await setup();
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const submit = vi.spyOn(api, "submitReview").mockRejectedValue(new Error("Connection reset"));
    await expect(manager.submitPullRequestReview({ prKey, event: "APPROVE" })).rejects.toThrow(
      "GitHub did not confirm the review. Check the pull request before retrying.",
    );
    expect(submit).toHaveBeenCalledOnce();
  });

  test.each([
    { state: "COMMENTED" },
    { body: "Different review text" },
    { user: { id: 8 } },
    { commit_id: "different-head" },
    { pull_request_url: "https://api.github.com/repos/acme/web/pulls/43" },
  ])("rejects an approval receipt with conflicting identity (%o)", async (change) => {
    const { prKey, manager } = await setup();
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const submit = vi.spyOn(api, "submitReview").mockResolvedValue({
      id: 8,
      state: "APPROVED",
      commit_id: "sha-42",
      pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
      ...change,
    });
    const readBack = vi.spyOn(api, "readPullRequestWriteReceipt");
    await expect(manager.submitPullRequestReview({ prKey, event: "APPROVE" })).rejects.toThrow(
      "GitHub did not confirm the review",
    );
    expect(submit).toHaveBeenCalledOnce();
    expect(readBack).not.toHaveBeenCalled();
  });

  test.each(["write", "readback"] as const)(
    "keeps a review unconfirmed when the connection changes during %s",
    async (phase) => {
      const { prKey, manager } = await setup();
      const api = manager.api as ReturnType<typeof createGitHubApi>;
      const receipt = {
        id: 8,
        state: "COMMENTED",
        commit_id: "sha-42",
        pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
      };
      const submit = vi.spyOn(api, "submitReview").mockImplementation(async () => {
        if (phase === "readback") return { id: receipt.id };
        manager.invalidateConnection(connection.id, "default");
        return receipt;
      });
      const readBack = vi.spyOn(api, "readPullRequestWriteReceipt").mockImplementation(async () => {
        manager.invalidateConnection(connection.id, "default");
        return receipt;
      });

      await expect(manager.submitPullRequestReview({ prKey, event: "COMMENT" })).rejects.toThrow(
        "GitHub did not confirm the review",
      );
      expect(submit).toHaveBeenCalledOnce();
      expect(readBack).toHaveBeenCalledTimes(phase === "readback" ? 1 : 0);
    },
  );

  test("reports an incomplete review response without a usable ID as uncertain", async () => {
    const { prKey, manager } = await setup();
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const submit = vi.spyOn(api, "submitReview").mockResolvedValue({ state: "COMMENTED" });
    const readBack = vi.spyOn(api, "readPullRequestWriteReceipt");
    await expect(manager.submitPullRequestReview({ prKey, event: "COMMENT" })).rejects.toThrow(
      "GitHub did not confirm the review",
    );
    expect(submit).toHaveBeenCalledOnce();
    expect(readBack).not.toHaveBeenCalled();
  });

  test.each(["COMMENT", "REQUEST_CHANGES"])("rejects a conflicting receipt state after %s", async (event) => {
    const { prKey, manager } = await setup();
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const submit = vi.spyOn(api, "submitReview").mockResolvedValue({ id: 8, state: "APPROVED" });
    await expect(manager.submitPullRequestReview({ prKey, event })).rejects.toThrow(
      "GitHub did not confirm the review",
    );
    expect(submit).toHaveBeenCalledOnce();
  });

  test.each([
    ["APPROVE", "APPROVED"],
    ["COMMENT", "COMMENTED"],
    ["REQUEST_CHANGES", "CHANGES_REQUESTED"],
  ])("recovers a partial GitHub %s receipt only for the returned review ID", async (event, state) => {
    const { prKey, manager } = await setup();
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const submit = vi.spyOn(api, "submitReview").mockResolvedValue({ id: 8 });
    const verified = {
      id: 8,
      state,
      user: { id: 7 },
      commit_id: "sha-42",
      pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
    };
    const readBack = vi
      .spyOn(api, "readPullRequestWriteReceipt")
      .mockResolvedValueOnce(verified)
      .mockResolvedValueOnce({ ...verified, id: 9 })
      .mockResolvedValueOnce({ ...verified, user: undefined });
    await expect(manager.submitPullRequestReview({ prKey, event })).resolves.toEqual(verified);
    expect(readBack).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.any(String), "acme", "web", {
      kind: "review",
      number: 42,
      id: 8,
    });
    await expect(manager.submitPullRequestReview({ prKey, event })).rejects.toThrow(
      "GitHub did not confirm the review",
    );
    await expect(manager.submitPullRequestReview({ prKey, event })).rejects.toThrow(
      "GitHub did not confirm the review",
    );
    expect(submit).toHaveBeenCalledTimes(3);
  });

  test.each([
    [{ issue_url: "https://api.github.com/repos/acme/web/issues/43" }, 0],
    [{ user: { id: 8 } }, 0],
    [{ user: undefined }, 1],
  ])(
    "does not confirm a direct conversation comment with absent or conflicting identity (%o)",
    async (change, expectedReads) => {
      const { prKey, manager } = await setup();
      const api = manager.api as ReturnType<typeof createGitHubApi>;
      const receipt = {
        id: 501,
        user: { id: 7 },
        body: "LGTM",
        issue_url: "https://api.github.com/repos/acme/web/issues/42",
        ...change,
      };
      const send = vi.spyOn(api, "createIssueComment").mockResolvedValue(receipt);
      const readBack = vi.spyOn(api, "readPullRequestWriteReceipt").mockResolvedValue(receipt);
      await expect(manager.addPullRequestComment({ prKey, body: "LGTM" })).rejects.toThrow(
        "GitHub did not confirm the comment",
      );
      expect(send).toHaveBeenCalledOnce();
      expect(readBack).toHaveBeenCalledTimes(expectedReads);
    },
  );

  test("does not read back a conversation write receipt with an inexact REST ID", async () => {
    const { prKey, manager } = await setup();
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const send = vi.spyOn(api, "createIssueComment").mockResolvedValue({
      id: Number.MAX_SAFE_INTEGER + 1,
      body: "LGTM",
      issue_url: "https://api.github.com/repos/acme/web/issues/42",
    });
    const readBack = vi.spyOn(api, "readPullRequestWriteReceipt");
    await expect(manager.addPullRequestComment({ prKey, body: "LGTM" })).rejects.toThrow(
      "GitHub did not confirm the comment",
    );
    expect(send).toHaveBeenCalledOnce();
    expect(readBack).not.toHaveBeenCalled();
  });

  test.each([
    ["a comment with no location", {}],
    ["a reply to a conversation comment", { threadId: 555, filePath: "" }],
  ])("posts %s to the PR conversation", async (_label, extra) => {
    const { prKey, manager, posts } = await setup();
    await manager.addPullRequestComment({ prKey, body: "LGTM", ...extra });
    expect(posts()).toEqual([
      { url: "https://api.github.com/repos/acme/web/issues/42/comments", body: { body: "LGTM" } },
    ]);
  });
});

describe("GitHubManager inbox dedup", () => {
  test("collapses the same PR reachable via two GitHub connections into one inbox entry", async () => {
    const searchItems = [searchItem("acme", "web", 42)];
    const pr = defaultPr("acme", "web", 42);
    const fetchImpl = createFetchStub({ searchItems, prsByNumber: { 42: pr } });
    const reviewStore = createReviewStore();
    const manager = new GitHubManager({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      credentialStore: createCredentialStore({ "cred:gh-a": "token-a", "cred:gh-b": "token-b" }) as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      reviewStore: reviewStore as any,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      execFileTextImpl: vi.fn().mockResolvedValue({ stdout: "", stderr: "" }),
      now: () => new Date("2026-03-17T10:00:00.000Z").getTime(),
    });

    const connectionA = {
      id: "gh-a",
      label: "Acme A",
      hostUrl: "https://github.com",
      currentUserLogin: "alice",
      tokenRef: "cred:gh-a",
      enabled: true,
    };
    const connectionB = {
      id: "gh-b",
      label: "Acme B",
      hostUrl: "https://github.com",
      currentUserLogin: "alice",
      tokenRef: "cred:gh-b",
      enabled: true,
    };

    const snapshot = (await manager.sync({
      connections: [connectionA, connectionB],
      workspaces: [],
      gitSnapshots: {},
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion cast on untyped manager result
    })) as any;

    // Both connections fetched the same repo/PR independently — trackedPullRequests
    // is keyed per-connection so both entries survive there...
    expect(Object.keys(snapshot.trackedPullRequests).sort()).toEqual([
      createPullRequestKey("gh-a", "acme", "web", 42),
      createPullRequestKey("gh-b", "acme", "web", 42),
    ]);

    // ...but the inbox views the user sees must show the PR only once.
    expect(snapshot.inbox.recentlyUpdated).toHaveLength(1);
    const combinedRoleBuckets = [...snapshot.inbox.needsMyReview, ...snapshot.inbox.myPullRequests];
    expect(combinedRoleBuckets).toHaveLength(1);
  });
});

test("retains the last complete GitHub inbox only for transient failures on the same connection scope", async () => {
  const secrets = { "cred:gh-main": "ghp-original" };
  const { manager, fetchImpl } = createManager({
    secrets,
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: defaultPr("acme", "web", 42) } },
  });
  const initialFetch = fetchImpl.getMockImplementation()!;
  let failure = 0;
  fetchImpl.mockImplementation((url, options) => {
    if (failure && String(url).includes("/search/issues")) {
      return Promise.resolve({ ...jsonOk({ message: "Failed" }), ok: false, status: failure });
    }
    return initialFetch(url, options);
  });
  const input = { connections: [connection] };
  const cached = { inbox: { recentlyUpdated: [{ prKey: "gh-main:acme/web:42" }] } };
  await expect(manager.sync(input)).resolves.toMatchObject(cached);
  failure = 503;
  await expect(manager.sync(input)).resolves.toMatchObject({
    ...cached,
    connections: [{ status: "error", inboxStale: true }],
  });
  const prKey = "gh-main:acme/web:42";
  const conflictingWorkspace = {
    id: "linked-review",
    review: {
      prKey,
      provider: "github",
      connectionId: connection.id,
      repository: { fullName: "acme/web" },
      pullRequest: { number: 42, restId: 700 },
    },
  };
  const afterConflict = await manager.sync({ ...input, workspaces: [conflictingWorkspace] });
  expect(afterConflict).toMatchObject({ inbox: { recentlyUpdated: [] } });
  expect(afterConflict.pullRequests).not.toHaveProperty([prKey]);
  secrets["cred:gh-main"] = "ghp-replacement";
  await expect(manager.sync(input)).resolves.toMatchObject({ inbox: { recentlyUpdated: [] } });
  failure = 0;
  await expect(manager.sync(input)).resolves.toMatchObject(cached);
  failure = 401;
  await expect(manager.sync(input)).resolves.toMatchObject({ inbox: { recentlyUpdated: [] } });
  failure = 503;
  await expect(manager.sync(input)).resolves.toMatchObject({ inbox: { recentlyUpdated: [] } });
  failure = 0;
  await expect(manager.sync(input)).resolves.toMatchObject(cached);
  failure = 429;
  await expect(manager.sync(input)).resolves.toMatchObject({
    ...cached,
    connections: [{ status: "error", inboxStale: true, lastError: expect.stringContaining("Rate limited") }],
  });
});

test("keeps the last inbox through a network failure and logs a rate limit once per cooldown window", async () => {
  const { manager, fetchImpl } = createManager({
    secrets: { "cred:gh-main": "ghp-original" },
    fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: defaultPr("acme", "web", 42) } },
  });
  const initialFetch = fetchImpl.getMockImplementation()!;
  const warn = vi.fn();
  (manager as unknown as { _log: unknown })._log = { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() };
  let failure: "none" | "network" | "limited" = "none";
  fetchImpl.mockImplementation((url, options) => {
    if (failure === "network" && String(url).includes("/search/issues"))
      return Promise.reject(new TypeError("fetch failed"));
    if (failure === "limited" && String(url).includes("/search/issues")) {
      return Promise.resolve({
        ...jsonOk({ message: "You have exceeded a secondary rate limit." }),
        ok: false,
        status: 403,
        headers: { get: (name?: string) => (name?.toLowerCase() === "retry-after" ? "120" : null) },
      });
    }
    return initialFetch(url, options);
  });
  const input = { connections: [connection] };
  const cached = { inbox: { recentlyUpdated: [{ prKey: "gh-main:acme/web:42" }] } };
  await expect(manager.sync(input)).resolves.toMatchObject(cached);
  failure = "network";
  await expect(manager.sync(input)).resolves.toMatchObject({
    ...cached,
    connections: [{ status: "error", inboxStale: true }],
  });
  failure = "limited";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // Each response's reset time is now + Retry-After, so polls a few ms apart must still log the window once.
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await expect(manager.sync(input)).resolves.toMatchObject({
      ...cached,
      connections: [{ status: "error", inboxStale: true, lastError: expect.stringContaining("(secondary limit)") }],
    });
  }
  const limitLogs = warn.mock.calls.filter(([message]) => String(message).includes("rate limit"));
  expect(limitLogs).toHaveLength(1);
  expect(JSON.stringify(limitLogs[0])).not.toContain("ghp-");
  expect(limitLogs[0]![1]).toMatchObject({
    connection: expect.any(String),
    limit: "secondary",
    resetAt: expect.any(String),
  });
});

test.each(["/search/issues", "/pulls/42", "/issues/42/comments"])(
  "a token refused at %s during polling loses cached details while a second account still refreshes",
  async (path) => {
    const { manager, fetchImpl, reviewStore } = createManager({
      secrets: { "cred:gh-main": "ghp-original", "cred:gh-other": "ghp-other" },
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: defaultPr("acme", "web", 42) },
      },
    });
    const other = { ...connection, id: "gh-other", tokenRef: "cred:gh-other", profileId: "other-profile" };
    const mainKey = createPullRequestKey(connection.id, "acme", "web", 42);
    const otherKey = createPullRequestKey(other.id, "acme", "web", 42);
    const input = { connections: [connection, other] };
    await manager.sync(input);
    const staleDetail = manager.getSnapshot().pullRequests[mainKey];
    expect(staleDetail).toBeDefined();
    const { result } = await manager.findPullRequestByReference(connection, "ghp-original", "acme/web#42", "", []);
    await manager.setPullRequestFollow(connection, result, true);
    const initialFetch = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation((url, options) => {
      const headers = new Headers((options as RequestInit | undefined)?.headers);
      if (headers.get("Authorization") === "Bearer ghp-original" && new URL(String(url)).pathname.endsWith(path)) {
        return Promise.resolve({ ...jsonOk({ message: "Bad credentials" }), ok: false, status: 401 });
      }
      return initialFetch(url, options);
    });
    await manager.sync(input);
    const revoked = manager.getSnapshot();
    expect(revoked.connections).toEqual([
      expect.objectContaining({ id: connection.id, status: "error", accessDenied: true }),
      expect.objectContaining({ id: other.id, status: "ok" }),
    ]);
    expect(revoked.pullRequests[mainKey]).toBeUndefined();
    expect(revoked.trackedPullRequests[mainKey]).toBeUndefined();
    expect(revoked.pullRequests[otherKey]).toBeDefined();
    expect(revoked.inbox.recentlyUpdated).toEqual([expect.objectContaining({ prKey: otherKey })]);
    expect(reviewStore.getTrackedPullRequest(mainKey)).toBeTruthy();
    manager.seedPullRequestSummary(mainKey, staleDetail);
    await expect(manager.ensurePullRequestDetail(mainKey)).rejects.toThrow("not available");
    expect(manager.getSnapshot().pullRequests[mainKey]).toBeUndefined();

    fetchImpl.mockImplementation(initialFetch);
    await manager.sync(input);
    expect(manager.getSnapshot().connections[0]).not.toHaveProperty("accessDenied");
    expect(manager.getSnapshot().pullRequests[mainKey]).toBeDefined();
  },
);

test.each(["polling", "manual read", "review detail"])(
  "restores a denied scope from disk after %s until a successful GitHub poll",
  async (source) => {
    const directory = await mkdtemp(path.join(tmpdir(), "strideterm-github-denial-"));
    const file = path.join(directory, "review.json");
    try {
      let store = await createAzureReviewStore(file);
      const makeManager = (diskStore: typeof store, fetchImpl: typeof fetch) =>
        new GitHubManager({
          credentialStore: createCredentialStore({ "cred:gh-main": "ghp-example-token" }) as never,
          reviewStore: {
            ...diskStore,
            async upsertTrackedPullRequest(key, patch) {
              await diskStore.upsertTrackedPullRequest(key, patch);
            },
            async upsertConnectionState(id, patch) {
              await diskStore.upsertConnectionState(id, patch);
            },
          },
          fetchImpl,
        });
      let failure = 401;
      const providerFetch = createFetchStub({
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: defaultPr("acme", "web", 42) },
      });
      const fetchImpl = vi.fn<typeof fetch>();
      const failSearch = async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
        if (failure && String(url).includes("/search/issues")) {
          return Response.json({ message: "Failed" }, { status: failure });
        }
        const response = await providerFetch(url, options);
        return Response.json(await response.json(), { status: response.status });
      };
      fetchImpl.mockImplementation(failSearch);
      const initial = makeManager(store, fetchImpl);
      const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
      if (source === "polling") {
        await initial.sync({ connections: [connection] });
      } else if (source === "manual read") {
        await initial.recordAuthenticationFailure(connection, denied);
      } else {
        failure = 0;
        await initial.sync({ connections: [connection] });
        initial.api.getPullRequest = vi.fn().mockRejectedValue(denied);
        const prKey = createPullRequestKey(connection.id, "acme", "web", 42);
        await expect(initial.ensurePullRequestDetail(prKey, { force: true })).rejects.toBe(denied);
      }
      const firstScope = store.getState().connections[connection.id].githubDeniedScope;
      expect(firstScope).toMatch(/^[a-f0-9]{64}$/);
      expect(await readFile(file, "utf8")).not.toContain("ghp-example-token");

      store = await createAzureReviewStore(file);
      const restarted = makeManager(store, fetchImpl);
      const duringSearch: unknown[] = [];
      fetchImpl.mockImplementation((url, options) => {
        if (String(url).includes("/search/issues")) {
          duringSearch.push(restarted.getSnapshot().connections[0].accessDenied);
        }
        return failSearch(url, options);
      });
      failure = 503;
      await restarted.sync({ connections: [connection] });
      // The inbox queries run together, so each one is issued while the stored denial is still in effect.
      expect(duringSearch.length).toBeGreaterThan(0);
      expect(duringSearch.every((denied) => denied === true)).toBe(true);
      expect(restarted.getSnapshot().connections[0].accessDenied).toBe(true);
      expect(store.getState().connections[connection.id].githubDeniedScope).toBe(firstScope);

      const otherScope = makeManager(store, fetchImpl);
      await otherScope.sync({ connections: [{ ...connection, profileId: "another-profile" }] });
      expect(otherScope.getSnapshot().connections[0]).not.toHaveProperty("accessDenied");
      expect(store.getState().connections[connection.id].githubDeniedScope).toBe(firstScope);

      failure = 0;
      await restarted.sync({ connections: [connection] });
      expect(restarted.getSnapshot().connections[0]).not.toHaveProperty("accessDenied");
      expect(store.getState().connections[connection.id].githubDeniedScope).toBeNull();
      expect(
        restarted.getSnapshot().pullRequests[createPullRequestKey(connection.id, "acme", "web", 42)],
      ).toBeDefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("bounds GitHub inbox hydration, prioritizes open reviews, and rotates the rest without losing rows", async () => {
  const searchItems = Array.from({ length: 100 }, (_, index) => searchItem("acme", `repo-${index % 3}`, index + 1));
  const prsByNumber = Object.fromEntries(
    searchItems.map((item, index) => [item.number, defaultPr("acme", `repo-${index % 3}`, item.number)]),
  );
  const { manager, fetchImpl } = createManager({ fetchOverrides: { searchItems, prsByNumber } });
  const priorityKey = "gh-main:acme/repo-0:100";
  const workspaces = [
    {
      id: "ws-review",
      review: {
        provider: "github",
        connectionId: connection.id,
        prKey: priorityKey,
        repository: { fullName: "acme/repo-0" },
        pullRequest: { number: 100 },
      },
    },
  ];
  const hydrated = new Set<number>();
  const input = { connections: [connection], workspaces };
  for (let poll = 0; poll < 4; poll++) {
    fetchImpl.mockClear();
    const snapshot = await manager.sync(input);
    const details = fetchImpl.mock.calls.flatMap(([value]) => {
      const match = new URL(String(value)).pathname.match(/\/pulls\/(\d+)$/);
      return match ? [Number(match[1])] : [];
    });
    expect(details).toHaveLength(30);
    expect(details[0]).toBe(100);
    for (const number of details) hydrated.add(number);
    expect(snapshot).toMatchObject({
      connections: [{ status: "ok", inboxDeferred: 70 }],
      inbox: { recentlyUpdated: expect.arrayContaining([expect.objectContaining({ prKey: priorityKey })]) },
    });
    expect((snapshot.inbox as { recentlyUpdated: unknown[] }).recentlyUpdated).toHaveLength(hydrated.size);
  }
  expect(hydrated.size).toBe(100);
});

// openReviewWorkspace was hoisted onto BaseProviderManager.openReviewWorkspaceCore
// (shared with AzureDevOpsManager) and had zero dedicated GitHub-side test
// coverage beforehand — these mirror the equivalent AzureDevOpsManager tests.
describe("GitHubManager openReviewWorkspace", () => {
  test("finds the author's fork checkout from a tracked branch in the polling snapshot", async () => {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const { manager } = createManager({
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: {
          42: defaultPr("acme", "web", 42, {
            user: { login: "alice" },
            head: {
              ref: "feature",
              sha: "sha-42",
              repo: { id: 700, full_name: "contributor/web", clone_url: "https://github.com/contributor/web.git" },
            },
          }),
        },
      },
    });
    await manager.sync({
      connections: [connection],
      workspaces: [{ id: "fork", cwd: "/checkout", profileId: "default" }],
      gitSnapshots: {
        fork: {
          branch: "feature",
          upstream: "fork/feature",
          remotes: { origin: "https://github.com/acme/web.git", fork: "git@github.com:contributor/web.git" },
        },
      },
    });
    expect(manager.getSnapshot().pullRequests[prKey]?.existingWorkspaceId).toBe("fork");
  });

  test("creates a managed review workspace when none exists", async () => {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const { manager } = createManager({
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: {
          // Same-repository head: a PR whose head repository is unknown is checked out as a fork.
          42: defaultPr("acme", "web", 42, {
            head: { sha: "sha-1", ref: "feature", repo: { id: 501, full_name: "acme/web" } },
          }),
        },
      },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });

    const result = (await manager.openReviewWorkspace({
      state: {
        tabTemplates: [],
        workspaces: [
          {
            id: "github-root",
            kind: "github",
            profileId: "default",
            cwd: "C:/reviews",
            panels: [{ id: "shell-template", title: "Shell", command: "" }],
          },
        ],
      },
      prKey,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion cast on untyped manager result
    })) as any;

    expect(result.created).toBe(true);
    expect(result.workspace.review.provider).toBe("github");
    expect(result.workspace.review.parentWorkspaceId).toBe("github-root");
    expect(result.workspace.cwd).toContain(path.join("reviews", "gh-main"));
    expect(result.workspace.name).toBe("acme/web PR #42");
    expect(result.workspace.notes).toBe("GitHub review workspace for acme/web PR #42");
    expect(result.workspace.panels).toHaveLength(1);
  });

  test.each([
    ["review", "pull request"],
    ["", "pull request"],
    ["review", "repository"],
  ])("rejects reusing a review checkout (workspace=%s, changed %s)", async (workspaceId, changed) => {
    const { manager } = createManager();
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const summary = {
      prKey,
      connectionId: "gh-main",
      repository: { id: "501", owner: "acme", name: "web" },
      pullRequest: {
        id: 42,
        number: 42,
        nodeId: "replacement-node",
        restId: 723,
        title: "PR #42",
        status: "open",
        mergeStatus: "",
        url: "",
        webUrl: "",
        sourceRefName: "feature",
        targetRefName: "main",
      },
    };
    await manager.sync({ connections: [connection] });
    vi.spyOn(manager, "ensurePullRequestDetail").mockResolvedValue(summary);
    await expect(
      manager.openReviewWorkspace({
        prKey,
        workspaceId,
        state: {
          workspaces: [
            {
              id: "review",
              cwd: "/checkout",
              review: {
                provider: "github",
                prKey: prKey.replace("acme/web", "Acme/Web"),
                connectionId: "gh-main",
                repository: { id: changed === "repository" ? "502" : "501" },
                pullRequest: {
                  ...summary.pullRequest,
                  nodeId: changed === "pull request" ? "original-node" : summary.pullRequest.nodeId,
                },
              },
            },
          ],
        },
      }),
    ).rejects.toThrow(`The existing workspace belongs to a different GitHub ${changed} identity`);
  });

  test.each(["node ID", "source branch", "target branch", "merge state"] as const)(
    "rejects opening a pinned GitHub PR after its %s changes",
    async (changed) => {
      const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
      const pr = defaultPr("acme", "web", 42, { id: 700, node_id: "original" });
      const { manager } = createManager({
        fetchOverrides: { searchItems: [searchItem("acme", "web", 42)], prsByNumber: { 42: pr } },
      });
      await manager.sync({ connections: [connection] });
      const summary = manager.getSnapshot().pullRequests[prKey];
      vi.spyOn(manager, "ensurePullRequestDetail").mockResolvedValue(summary);
      const live = { ...pr };
      if (changed === "node ID") live.node_id = "replacement";
      if (changed === "source branch") live.head = { ...pr.head, ref: "replacement-source" };
      if (changed === "target branch") live.base = { ...pr.base, ref: "replacement-target" };
      if (changed === "merge state") Object.assign(live, { merged: true });
      vi.spyOn(manager.api as ReturnType<typeof createGitHubApi>, "getPullRequest").mockResolvedValue(live);
      const checkout = vi.spyOn(manager, "prepareManagedReviewCheckout");

      await expect(
        manager.openReviewWorkspace({
          state: { workspaces: [] },
          prKey,
          expectedNodeId: "original",
          expectedRestId: 700,
        }),
      ).rejects.toThrow("The GitHub pull request identity changed");
      expect(checkout).not.toHaveBeenCalled();
    },
  );

  test("fails clearly when a matched workspace has no cwd", async () => {
    const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
    const { manager } = createManager();
    manager.setSnapshot({
      connections: [connection],
      inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
      trackedPullRequests: {},
      pullRequests: {
        [prKey]: {
          prKey,
          connectionId: "gh-main",
          repository: { owner: "acme", name: "web", fullName: "acme/web" },
          pullRequest: { number: 42, sourceRefName: "refs/heads/feature", targetRefName: "refs/heads/main" },
          role: "author",
          existingWorkspaceId: "workspace-bad",
        },
      },
      sync: { running: false, lastStartedAt: null, lastCompletedAt: null },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);

    await expect(
      manager.openReviewWorkspace({
        state: { tabTemplates: [], workspaces: [{ id: "workspace-bad", name: "Broken workspace", cwd: "" }] },
        prKey,
      }),
    ).rejects.toThrow('Matched workspace "Broken workspace" does not have a working directory.');
  });

  test("lands the new review on the connection's profile, not windowSlots[0]", async () => {
    const profileBConnection = { ...connection, id: "gh-b", profileId: "profile-b", tokenRef: "cred:gh-b" };
    const prKey = createPullRequestKey("gh-b", "acme", "web", 42);
    const { manager } = createManager({
      secrets: { "cred:gh-b": "ghp-b" } as unknown as Record<string, string>,
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: {
          // Same-repository head: a PR whose head repository is unknown is checked out as a fork.
          42: defaultPr("acme", "web", 42, {
            head: { sha: "sha-1", ref: "feature", repo: { id: 501, full_name: "acme/web" } },
          }),
        },
      },
    });
    await manager.sync({ connections: [profileBConnection], workspaces: [], gitSnapshots: {} });

    const result = (await manager.openReviewWorkspace({
      state: {
        tabTemplates: [],
        windowSlots: [{ profileId: "default" }, { profileId: "profile-b" }],
        workspaces: [{ id: "github-root-b", kind: "github", profileId: "profile-b", cwd: "C:/reviews-b", panels: [] }],
      },
      prKey,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion cast on untyped manager result
    })) as any;

    expect(result.workspace.profileId).toBe("profile-b");
    expect(result.workspace.review.parentWorkspaceId).toBe("github-root-b");
  });
});

describe("GitHubManager openQuickFixWorkspace", () => {
  test("derives the clone URL from the connection host and scopes the token to it, ignoring the caller's URL", async () => {
    const execFileTextImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const { manager } = createManager({ secrets: { "cred:gh-main": "ghp-token" } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).execFileText = execFileTextImpl;
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });

    const result = (await manager.openQuickFixWorkspace({
      state: { tabTemplates: [{ id: "shell", title: "Shell", command: "" }], workspaces: [] },
      connectionId: "gh-main",
      owner: "acme",
      repo: "web",
      remoteUrl: "https://attacker.invalid/x.git",
      baseBranch: "main",
      newBranchName: "fix-attacker",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    })) as any;

    const clone = execFileTextImpl.mock.calls.find((call) => call[1].includes("clone"));
    expect(clone?.[1]).toContain("https://github.com/acme/web");
    expect(JSON.stringify(execFileTextImpl.mock.calls)).not.toContain("attacker.invalid");
    expect(result.workspace.quickfix.remoteUrl).toBe("https://github.com/acme/web");
    const carriers = [...(clone?.[1] ?? []), ...Object.entries(clone?.[2]?.env ?? {}).flat()].map(String);
    expect(carriers.some((item) => item.startsWith("http.https://github.com/.extraheader"))).toBe(true);
    expect(carriers).not.toContain("http.extraheader");
  });

  test.each([
    ["a", "ui"],
    ["go", "x"],
  ])("accepts the short owner/repo names %j/%j", async (owner, repo) => {
    const execFileTextImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const { manager } = createManager({ secrets: { "cred:gh-main": "ghp-token" } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).execFileText = execFileTextImpl;
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
    await manager.openQuickFixWorkspace({
      state: { tabTemplates: [{ id: "shell", title: "Shell", command: "" }], workspaces: [] },
      connectionId: "gh-main",
      owner,
      repo,
      baseBranch: "main",
      newBranchName: "fix-short",
    });
    const clone = execFileTextImpl.mock.calls.find((call) => call[1].includes("clone"));
    expect(clone?.[1]).toContain(`https://github.com/${owner}/${repo}`);
  });

  test.each(["../evil", "a/b", "", ".", ".."])("refuses the owner/repo name %j without running git", async (name) => {
    const execFileTextImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const { manager } = createManager({ secrets: { "cred:gh-main": "ghp-token" } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).execFileText = execFileTextImpl;
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });
    await expect(
      manager.openQuickFixWorkspace({
        state: { tabTemplates: [], workspaces: [] },
        connectionId: "gh-main",
        owner: "acme",
        repo: name,
        baseBranch: "main",
        newBranchName: "fix-1",
      }),
    ).rejects.toThrow(/Invalid repository/);
    expect(execFileTextImpl).not.toHaveBeenCalled();
  });

  test.each([true, false])("creates a quickfix workspace using the parent opt-in default (%s)", async (parentOptIn) => {
    const execFileTextImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const { manager } = createManager({ secrets: { "cred:gh-main": "ghp-token" } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).execFileText = execFileTextImpl;
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });

    const result = (await manager.openQuickFixWorkspace({
      state: {
        tabTemplates: [{ id: "shell", title: "Shell", command: "" }],
        workspaces: [
          {
            id: "github-root",
            kind: "github",
            profileId: "default",
            cwd: "C:/reviews",
            internalMcpEnabled: parentOptIn,
            panels: [{ id: "shell-template", title: "Shell", command: "" }],
          },
        ],
      },
      connectionId: "gh-main",
      owner: "acme",
      repo: "web",
      remoteUrl: "https://github.com/acme/web.git",
      baseBranch: "main",
      newBranchName: "fix-123",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion cast on untyped manager result
    })) as any;

    expect(result.parentWorkspaceId).toBe("github-root");
    expect(result.workspace.name).toBe("fix-123");
    expect(result.workspace.profileId).toBe("default");
    expect(result.workspace.internalMcpEnabled).toBe(parentOptIn);
    expect(result.workspace.cwd).toContain(path.join("quickfix", "gh-main"));
    expect(result.workspace.review).toMatchObject({
      provider: "github",
      prKey: "",
      connectionId: "gh-main",
      role: "author",
      checkout: { mode: "managed-worktree" },
    });
    expect(result.workspace.quickfix).toMatchObject({
      connectionId: "gh-main",
      owner: "acme",
      repo: "web",
      baseBranch: "main",
      parentWorkspaceId: "github-root",
    });
  });

  test("refuses when the caller's profile doesn't match the connection's profile", async () => {
    const profileBConnection = { ...connection, id: "gh-b", profileId: "profile-b", tokenRef: "cred:gh-b" };
    const { manager } = createManager({ secrets: { "cred:gh-b": "ghp-b" } });
    await manager.sync({ connections: [profileBConnection], workspaces: [], gitSnapshots: {} });

    await expect(
      manager.openQuickFixWorkspace({
        state: { tabTemplates: [], workspaces: [] },
        connectionId: "gh-b",
        owner: "acme",
        repo: "web",
        remoteUrl: "https://github.com/acme/web.git",
        baseBranch: "main",
        newBranchName: "fix-123",
        callerProfileId: "default",
      }),
    ).rejects.toThrow(/Cross-profile refused.*profile-b.*default/s);
  });

  test("surfaces a clear error when the branch already exists", async () => {
    const execFileTextImpl = vi
      .fn()
      .mockResolvedValueOnce({ stdout: "", stderr: "" }) // clone
      .mockResolvedValueOnce({ stdout: "", stderr: "" }) // fetch
      .mockRejectedValueOnce({ stderr: "fatal: a branch named 'fix-123' already exists" }); // worktree add
    const { manager } = createManager({ secrets: { "cred:gh-main": "ghp-token" } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).execFileText = execFileTextImpl;
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });

    await expect(
      manager.openQuickFixWorkspace({
        state: { tabTemplates: [], workspaces: [] },
        connectionId: "gh-main",
        owner: "acme",
        repo: "web",
        remoteUrl: "https://github.com/acme/web.git",
        baseBranch: "main",
        newBranchName: "fix-123",
      }),
    ).rejects.toThrow('Branch "fix-123" already exists. Choose a different name.');
  });
});

// fetchReviewWorkspace/rebaseReviewWorkspace/pushReviewWorkspace were hoisted onto
// BaseProviderManager and previously had test coverage only through a bare
// BaseProviderManager test double (base-manager.test.ts), never through a real
// GitHubManager instance — these confirm the real subclass wiring works, including
// that GitHub connections (which carry no `login`, unlike Azure) fall back cleanly
// to defaultGitLogin ("x-access-token").
describe("GitHubManager fetchReviewWorkspace / rebaseReviewWorkspace / pushReviewWorkspace", () => {
  test("fetchReviewWorkspace resolves the connection and falls back to defaultGitLogin since GitHub connections carry no login", async () => {
    const execFileTextImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const { manager } = createManager();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).execFileText = execFileTextImpl;
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });

    await manager.fetchReviewWorkspace({
      workspace: { id: "review-ws-1", cwd: "/repo", review: { connectionId: "gh-main" } },
    });

    const fetchCall = execFileTextImpl.mock.calls.find(
      (call) => call[0] === "git" && call[1].includes("fetch") && call[1].includes("origin"),
    );
    expect(fetchCall).toBeDefined();
    expect(fetchCall![2]).toMatchObject({ cwd: "/repo" });
    // git >= 2.31: the header is in the child's environment, not on its command line.
    expect(fetchCall![1].some((a: string) => a.includes("http.extraheader"))).toBe(false);
    const header = fetchCall![2].env.GIT_CONFIG_VALUE_0;
    const decoded = Buffer.from(header.replace("AUTHORIZATION: Basic ", ""), "base64").toString("utf8");
    expect(decoded).toBe("x-access-token:ghp-token");
  });

  test("push and rebase go through the shared review Git engine and refuse an unverifiable source", async () => {
    const execFileTextImpl = vi.fn(async (_bin: string, args: string[]) => {
      if (args.includes("symbolic-ref")) return { stdout: "pr-123-feature", stderr: "" };
      if (args.includes("rev-parse") && args.includes("HEAD"))
        return { stdout: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", stderr: "" };
      if (args.includes("rev-parse")) return { stdout: ".git", stderr: "" };
      return { stdout: "", stderr: "" };
    });
    const { manager } = createManager();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (manager as any).execFileText = execFileTextImpl;
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });

    const workspace = {
      id: "review-ws-1",
      cwd: "/repo",
      review: {
        connectionId: "gh-main",
        pullRequest: { id: 123, sourceRefName: "refs/heads/feature", targetRefName: "refs/heads/main" },
      },
    };

    // No source repository was ever captured for this review, so a push cannot be
    // verified against anything — it must stop before any git write.
    const pushed = await manager.pushReviewWorkspace({ workspace, force: true });
    expect(pushed).toMatchObject({ status: "blocked", code: "source-unverified" });
    expect(execFileTextImpl.mock.calls.some((call) => call[1].includes("push"))).toBe(false);
  });
});

test("discards a PR template after the GitHub connection changes", async () => {
  const { manager } = createManager();
  manager.api.getPullRequestTemplate = vi.fn(async () => {
    manager.invalidateConnection(connection.id, "default");
    return { path: "pull_request_template.md", body: "Old account template" };
  });
  await expect(manager.getPullRequestTemplate(connection, "token", "acme", "web")).rejects.toThrow(
    "The GitHub connection changed while loading pull request templates.",
  );
});

describe("GitHubManager listRemoteBranches / listQuickFixBranches", () => {
  test("discards a branch list after the GitHub connection changes", async () => {
    const { manager } = createManager();
    await manager.sync({ connections: [connection] });
    manager.api.listBranches = vi.fn(async () => {
      manager.invalidateConnection(connection.id, "default");
      return [{ name: "main" }];
    });
    await expect(manager.listRemoteBranches(connection.id, "acme", "web")).rejects.toThrow(
      "The GitHub connection changed while loading branches.",
    );
  });

  test("listQuickFixBranches delegates to listRemoteBranches and returns the same branch names", async () => {
    const { manager } = createManager({
      fetchOverrides: { branches: [{ name: "main" }, { name: "feature/x" }] },
    });
    await manager.sync({ connections: [connection], workspaces: [], gitSnapshots: {} });

    const viaRemote = await manager.listRemoteBranches("gh-main", "acme", "web");
    const viaQuickFix = await manager.listQuickFixBranches("gh-main", "acme", "web");

    expect(viaRemote).toEqual(["main", "feature/x"]);
    expect(viaQuickFix).toEqual(viaRemote);
  });
});

describe("GitHubManager buildReviewMetadata — source baseline and identity", () => {
  const SHA = "a".repeat(40);
  const summary = (overrides: Record<string, unknown> = {}) => ({
    prKey: "gh-main:acme/web-app:123",
    connectionId: "gh-main",
    hostUrl: "https://github.com",
    repository: {
      owner: "acme",
      name: "web-app",
      fullName: "acme/web-app",
      remoteUrl: "https://example.com/acme/web-app.git",
    },
    sourceRepository: {
      id: "100",
      name: "web-app",
      fullName: "acme/web-app",
      remoteUrl: "https://example.com/acme/web-app.git",
      sameAsTarget: true,
      canPush: null,
    },
    pullRequest: { id: 123, sourceRefName: "refs/heads/feature/x", targetRefName: "refs/heads/main" },
    role: "reviewer",
    ...overrides,
  });
  const checkout = { mode: "managed-worktree", rootPath: "/r/pr-123", cacheRepoPath: "/r/cache" };
  const previousReview = (overrides: Record<string, unknown> = {}) => ({
    provider: "github",
    prKey: "gh-main:acme/web-app:123",
    connectionId: "gh-main",
    sourceRepository: summary().sourceRepository,
    pullRequest: { sourceRefName: "refs/heads/feature/x", targetRefName: "refs/heads/main" },
    sourceBaselineSha: SHA,
    ...overrides,
  });
  const build = (s: Record<string, unknown>, previous: Record<string, unknown> | null) =>
    createManager().manager.buildReviewMetadata(s as never, checkout as never, {
      previousReview: previous as never,
    }) as unknown as Record<string, unknown>;

  test("carries the source repository, never the retired writable flag, and starts with no baseline", () => {
    const review = build(summary(), null);
    expect(review.sourceRepository).toMatchObject({ id: "100", fullName: "acme/web-app", sameAsTarget: true });
    expect(review).not.toHaveProperty("writable");
    expect(review).not.toHaveProperty("sourceBaselineSha");
  });

  test("a rebuild keeps the baseline while the source identity is unchanged", () => {
    expect(build(summary(), previousReview()).sourceBaselineSha).toBe(SHA);
  });

  test("a rebuild keeps the baseline when only the TARGET moved", () => {
    const retargeted = summary({
      pullRequest: { id: 123, sourceRefName: "refs/heads/feature/x", targetRefName: "refs/heads/release" },
    });
    expect(build(retargeted, previousReview()).sourceBaselineSha).toBe(SHA);
  });

  test("a rebuild drops the baseline when the source ref changes", () => {
    const moved = summary({
      pullRequest: { id: 123, sourceRefName: "refs/heads/feature/y", targetRefName: "refs/heads/main" },
    });
    expect(build(moved, previousReview())).not.toHaveProperty("sourceBaselineSha");
  });

  test("a rebuild drops the baseline when the source repository changes", () => {
    const forked = summary({
      sourceRepository: {
        id: "200",
        name: "web-app",
        fullName: "fork/web-app",
        remoteUrl: "https://example.com/fork/web-app.git",
        sameAsTarget: false,
        canPush: null,
      },
    });
    expect(build(forked, previousReview())).not.toHaveProperty("sourceBaselineSha");
  });

  test("a rebuild never invents a baseline from the provider's activity cursors", () => {
    const review = build(
      summary({
        lastHeadSha: SHA,
        pullRequest: {
          id: 123,
          sourceRefName: "refs/heads/feature/x",
          targetRefName: "refs/heads/main",
          sourceCommitId: SHA,
          headSha: SHA,
        },
      }),
      null,
    );
    expect(review).not.toHaveProperty("sourceBaselineSha");
  });
});

describe("GitHubManager issue filter options", () => {
  const optionsFor = (repository: string) => ({
    labels: [{ name: repository.endsWith("web") ? "bug" : "Bug" }, { name: "docs" }],
    milestones: [{ title: "v2" }],
    assignees: [{ login: repository.endsWith("web") ? "zoe" : "alice" }],
  });

  function createOptionsManager(failing: string[] = []) {
    const fetchImpl = vi.fn(async (url: string | URL) => {
      const { pathname } = new URL(String(url));
      const [, , owner, repo, kind] = pathname.split("/");
      if (failing.includes(`${owner}/${repo}`)) {
        return { ...jsonOk({ message: "Not Found" }), ok: false, status: 404 };
      }
      return jsonOk(optionsFor(`${owner}/${repo}`)[kind as "labels" | "milestones" | "assignees"]);
    });
    const secrets: Record<string, string> = { "cred:gh-main": "token-one" };
    const manager = new GitHubManager({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      credentialStore: createCredentialStore(secrets) as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      reviewStore: createReviewStore() as any,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      execFileTextImpl: vi.fn().mockResolvedValue({ stdout: "", stderr: "" }),
    });
    return { manager, fetchImpl };
  }

  test("merges repositories case-insensitively and sorted", async () => {
    const { manager, fetchImpl } = createOptionsManager();
    const repositories = ["acme/web", "acme/api"];
    const first = await manager.listIssueFilterOptions(connection, "token-one", repositories);
    expect(first).toEqual({ labels: ["bug", "docs"], milestones: ["v2"], users: ["alice", "zoe"] });
    // Three REST lists and one GraphQL status read per repository.
    expect(fetchImpl).toHaveBeenCalledTimes(8);
  });

  test("merges the statuses of the repositories by name and leaves them out where GitHub has none", async () => {
    const { manager } = createOptionsManager();
    const none = await manager.listIssueFilterOptions(connection, "token-one", ["acme/web"]);
    expect(none).not.toHaveProperty("statuses");
    const node = (id: string, name: string) => ({ id, name, category: { key: "started", state: "OPEN" } });
    const withStatuses = vi.fn(async (url: string | URL, init?: { body?: string }) => {
      const { pathname } = new URL(String(url));
      if (pathname.endsWith("/graphql")) {
        const { name } = JSON.parse(String(init?.body)).variables;
        const nodes =
          name === "web"
            ? [node("1", "Todo"), node("2", "In progress")]
            : [node("9", "in progress"), node("3", "Review")];
        return jsonOk({ data: { repository: { planningStatuses: { nodes } } } });
      }
      return jsonOk([]);
    });
    const next = new GitHubManager({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      credentialStore: createCredentialStore({ "cred:gh-main": "token-one" }) as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      reviewStore: createReviewStore() as any,
      fetchImpl: withStatuses as unknown as typeof fetch,
      execFileTextImpl: vi.fn().mockResolvedValue({ stdout: "", stderr: "" }),
    });
    const result = await next.listIssueFilterOptions(connection, "token-one", ["acme/web", "acme/api"]);
    expect(result.statuses?.map((status) => status.name)).toEqual(["Todo", "In progress", "Review"]);
  });

  test("reports partial when the status read failed, not when GitHub has no statuses", async () => {
    const run = async (graphql: () => unknown) => {
      const fetchImpl = vi.fn(async (url: string | URL) => {
        const { pathname } = new URL(String(url));
        if (pathname.endsWith("/graphql")) return graphql();
        const [, , , , kind] = pathname.split("/");
        return jsonOk(optionsFor("acme/web")[kind as "labels" | "milestones" | "assignees"]);
      });
      const manager = new GitHubManager({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        credentialStore: createCredentialStore({ "cred:gh-main": "token-one" }) as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        reviewStore: createReviewStore() as any,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        execFileTextImpl: vi.fn().mockResolvedValue({ stdout: "", stderr: "" }),
      });
      return manager.listIssueFilterOptions(connection, "token-one", ["acme/web"]);
    };
    const failed = await run(() => ({ ...jsonOk({ message: "Bad gateway" }), ok: false, status: 502 }));
    expect(failed).toMatchObject({ labels: ["bug", "docs"], partial: true });
    expect(failed).not.toHaveProperty("statusesFailed");
    const noField = await run(() => jsonOk({ errors: [{ message: "Field 'planningStatuses' doesn't exist" }] }));
    expect(noField).not.toHaveProperty("partial");
  });

  test("skips a repository that cannot be read and reports partial", async () => {
    const failing = ["acme/web"];
    const { manager, fetchImpl } = createOptionsManager(failing);
    const result = await manager.listIssueFilterOptions(connection, "token-one", ["acme/web", "acme/api"]);
    expect(result).toEqual({ labels: ["Bug", "docs"], milestones: ["v2"], users: ["alice"], partial: true });
    const calls = fetchImpl.mock.calls.length;
    failing.length = 0;
    const retried = await manager.listIssueFilterOptions(connection, "token-one", ["acme/web", "acme/api"]);
    expect(retried.partial).toBeUndefined();
    expect(fetchImpl.mock.calls.length).toBeGreaterThan(calls);
  });
});

describe("GitHubManager shared repository read", () => {
  const repo = (full: string, extra: Record<string, unknown> = {}) => {
    const [owner, name] = full.split("/");
    return {
      id: 1,
      name,
      full_name: full,
      owner: { login: owner, type: "Organization" },
      clone_url: `https://github.com/${full}.git`,
      default_branch: "develop",
      ...extra,
    };
  };
  const setup = (connectionExtra: Record<string, unknown> = {}) => {
    const { manager } = createManager();
    manager.setSnapshot({ ...manager.getSnapshot(), connections: [{ ...connection, ...connectionExtra }] });
    const listUserRepos = vi.fn(async () => [repo("acme/web"), repo("other/api")]);
    manager.api.listUserRepos = listUserRepos;
    return { manager, listUserRepos };
  };

  test("the owner list and the agent's repository list read /user/repos once and apply their own filters", async () => {
    vi.useFakeTimers();
    try {
      const { manager, listUserRepos } = setup({ ownerFilters: ["acme"] });
      const owners = await manager.listAccountRepositoryOwners(connection, "ghp-token");
      const repositories = await manager.listQuickFixRepositories(connection.id);
      expect(owners).toEqual([
        { login: "acme", organization: true },
        { login: "other", organization: true },
      ]);
      // The connection's owner filter narrows the repository list only, exactly as before the cache.
      expect(repositories.map((item) => item.fullName)).toEqual(["acme/web"]);
      expect(repositories[0]).toMatchObject({ remoteUrl: "https://github.com/acme/web.git", defaultBranch: "develop" });
      expect(listUserRepos).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(9 * 60_000);
      await manager.listQuickFixRepositories(connection.id);
      expect(listUserRepos).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await manager.listQuickFixRepositories(connection.id);
      expect(listUserRepos).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a fresh read, a new token and connection invalidation each read the repositories again", async () => {
    const { manager, listUserRepos } = setup();
    await manager.listQuickFixRepositories(connection.id);
    await manager.listQuickFixRepositories(connection.id, { fresh: true });
    expect(listUserRepos).toHaveBeenCalledTimes(2);
    await manager.listQuickFixRepositories(connection.id);
    expect(listUserRepos).toHaveBeenCalledTimes(2);
    manager.invalidateConnection(connection.id, "default");
    manager.setSnapshot({ ...manager.getSnapshot(), connections: [connection] });
    await manager.listQuickFixRepositories(connection.id);
    expect(listUserRepos).toHaveBeenCalledTimes(3);
    await manager.listAccountRepositoryOwners(connection, "another-token");
    expect(listUserRepos).toHaveBeenCalledTimes(4);
  });

  test("findQuickFixRepository reads one repository instead of the listing when the account can push", async () => {
    const { manager, listUserRepos } = setup({ repositoryFilters: ["acme/web"] });
    const getRepository = vi.fn(async () => repo("acme/web", { permissions: { push: true } }));
    manager.api.getRepository = getRepository;
    await expect(manager.findQuickFixRepository(connection.id, "Acme/Web")).resolves.toMatchObject({
      owner: "acme",
      name: "web",
      fullName: "acme/web",
      remoteUrl: "https://github.com/acme/web.git",
      defaultBranch: "develop",
    });
    expect(getRepository).toHaveBeenCalledTimes(1);
    expect(listUserRepos).not.toHaveBeenCalled();
  });

  test("findQuickFixRepository applies the connection filters and falls back to the listing otherwise", async () => {
    const filtered = setup({ repositoryFilters: ["acme/other"] });
    filtered.manager.api.getRepository = vi.fn(async () => repo("acme/web", { permissions: { push: true } }));
    await expect(filtered.manager.findQuickFixRepository(connection.id, "acme/web")).resolves.toBeUndefined();
    expect(filtered.listUserRepos).not.toHaveBeenCalled();

    const readOnly = setup();
    readOnly.manager.api.getRepository = vi.fn(async () => repo("acme/web", { permissions: { push: false } }));
    await expect(readOnly.manager.findQuickFixRepository(connection.id, "acme/web")).resolves.toMatchObject({
      fullName: "acme/web",
    });
    expect(readOnly.listUserRepos).toHaveBeenCalledTimes(1);

    const missing = setup();
    missing.manager.api.getRepository = vi.fn(async () => {
      throw new GitHubHttpError(new Response(null, { status: 404 }), "Not found");
    });
    await expect(missing.manager.findQuickFixRepository(connection.id, "nobody/none")).resolves.toBeUndefined();
    expect(missing.listUserRepos).toHaveBeenCalledTimes(1);
  });

  test("findQuickFixRepository reads a live listing when the single read fails, not the cached one", async () => {
    const { manager, listUserRepos } = setup();
    await manager.listQuickFixRepositories(connection.id);
    expect(listUserRepos).toHaveBeenCalledTimes(1);
    manager.api.getRepository = vi.fn(async () => {
      throw new GitHubHttpError(new Response(null, { status: 403 }), "Forbidden");
    });
    await manager.findQuickFixRepository(connection.id, "acme/web");
    // The cached listing from above would have answered without a second request.
    expect(listUserRepos).toHaveBeenCalledTimes(2);
  });
});

test("an identity-only lookup reads the pull request once, without its reviews and comments", async () => {
  const pr = defaultPr("acme", "web", 42, { id: 700, node_id: "node-42", user: { login: "bob" } });
  const { manager, fetchImpl } = createManager({ fetchOverrides: { prsByNumber: { 42: pr } } });
  const paths = () => fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname);

  const full = await manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", []);
  const fullPaths = paths();
  expect(fullPaths.some((path) => path.endsWith("/reviews"))).toBe(true);
  fetchImpl.mockClear();

  const light = await manager.findPullRequestByReference(connection, "ghp-token", "acme/web#42", "", [], {
    identityOnly: true,
  });
  expect(paths()).toEqual(["/repos/acme/web/pulls/42"]);
  expect(light.summary).toEqual({});
  // The identity a write is pinned to is the same one the full lookup reports.
  expect(light.result).toMatchObject({
    prKey: full.result.prKey,
    webUrl: full.result.webUrl,
    pullRequestNodeId: "node-42",
    pullRequestRestId: 700,
    headSha: full.result.headSha,
    state: full.result.state,
  });
});

test("review detail starts the local git reads before the remote reads finish", async () => {
  const prKey = createPullRequestKey("gh-main", "acme", "web", 42);
  const pr = defaultPr("acme", "web", 42, { id: 700, node_id: "pr-node" });
  const { manager, fetchImpl } = createManager({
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
  const gates: Array<() => void> = [];
  const started: string[] = [];
  vi.spyOn(manager, "listLocalChangedFiles").mockImplementation(async () => {
    started.push("files");
    await new Promise<void>((resolve) => gates.push(resolve));
    return [{ changeType: "M", path: "src/parser.ts" }];
  });
  vi.spyOn(manager, "checkLocalMerge").mockImplementation(async () => {
    started.push("merge");
    await new Promise<void>((resolve) => gates.push(resolve));
    return { state: "clean", paths: [], headSha: "head", targetRef: "origin/main" };
  });
  fetchImpl.mockClear();
  const detail = manager.ensurePullRequestDetail(prKey, { workspaces, force: true });
  // Both local reads are pending while the remote reads still run.
  await vi.waitFor(() => expect(started).toEqual(["files", "merge"]));
  await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
  for (const gate of gates) gate();
  await expect(detail).resolves.toMatchObject({
    localChangedFiles: [{ path: "src/parser.ts" }],
    localMergeCheck: { state: "clean" },
  });
});

describe("inbox hydration overlap", () => {
  const numbers = [42, 43, 44, 45, 46, 47];
  const setup = () => {
    const { manager, fetchImpl } = createManager({
      fetchOverrides: {
        searchItems: numbers.map((number) => searchItem("acme", "web", number)),
        prsByNumber: Object.fromEntries(numbers.map((number) => [number, defaultPr("acme", "web", number)])),
      },
    });
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const original = api.getPullRequest.bind(api);
    const started: number[] = [];
    const release = new Map<number, (outcome?: unknown) => void>();
    vi.spyOn(api, "getPullRequest").mockImplementation(async (conn, token, owner, repo, number) => {
      started.push(Number(number));
      const outcome = await new Promise<unknown>((resolve) => release.set(Number(number), resolve));
      if (outcome instanceof Error) throw outcome;
      return original(conn, token, owner, repo, number);
    });
    return { manager, fetchImpl, started, release };
  };

  test("reads pull requests four at a time, and keeps the result order whatever order they finish in", async () => {
    const forward = setup();
    const forwardSync = forward.manager.sync({ connections: [connection] });
    await vi.waitFor(() => expect(forward.started).toHaveLength(4));
    // Bounded: the fifth read waits for a slot, so no more than four run at once.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(forward.started).toHaveLength(4);
    for (let index = 0; index < numbers.length; index++) {
      await vi.waitFor(() => expect(forward.release.has(numbers[index])).toBe(true));
      forward.release.get(numbers[index])!();
    }
    const expected = (await forwardSync) as { pullRequests: Record<string, unknown> };

    const reverse = setup();
    const reverseSync = reverse.manager.sync({ connections: [connection] });
    await vi.waitFor(() => expect(reverse.started).toHaveLength(4));
    // Always finish the most recently started read first; the loop still consumes them in selection order.
    const finished = new Set<number>();
    while (finished.size < numbers.length) {
      await vi.waitFor(() => expect(reverse.started.some((number) => !finished.has(number))).toBe(true));
      const next = [...reverse.started].reverse().find((number) => !finished.has(number))!;
      finished.add(next);
      reverse.release.get(next)!();
    }
    const actual = (await reverseSync) as { pullRequests: Record<string, unknown> };
    expect(Object.keys(actual.pullRequests)).toEqual(Object.keys(expected.pullRequests));
    expect(Object.keys(actual.pullRequests)).toHaveLength(numbers.length);
    expect(reverse.started.slice(0, 4)).toEqual(forward.started.slice(0, 4));
  });

  test("rethrows the first failing read in order and leaves later rejections unobserved without a crash", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { manager, started, release } = setup();
      const syncing = manager.sync({ connections: [connection] });
      await vi.waitFor(() => expect(started).toHaveLength(4));
      const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
      // A later read fails first; the loop must still surface the failure of the first one it reaches.
      release.get(started[2])!(new GitHubHttpError(new Response(null, { status: 500 }), "Boom"));
      release.get(started[0])!(denied);
      release.get(started[1])!(new Error("never reached"));
      release.get(started[3])!(new Error("never reached"));
      await syncing.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(Boolean(manager.getSnapshot().connections[0].accessDenied)).toBe(true);
      // A halted poll starts no further reads.
      expect(started).toHaveLength(4);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("does not read the lists of a pull request that is rejected as another repository", async () => {
    const { manager, fetchImpl } = createManager({
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42), searchItem("acme", "web", 43)],
        prsByNumber: { 42: defaultPr("acme", "other", 42), 43: defaultPr("acme", "web", 43) },
      },
    });
    await manager.sync({ connections: [connection] });
    const paths = fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname);
    expect(paths.some((path) => /\/(?:pulls|issues)\/42\//.test(path))).toBe(false);
    expect(paths.some((path) => /\/(?:pulls|issues)\/43\//.test(path))).toBe(true);
  });

  test("runs the inbox search queries together and keeps first-seen candidate order", async () => {
    const { manager, fetchImpl } = createManager({
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: defaultPr("acme", "web", 42) },
      },
    });
    const gates: Array<() => void> = [];
    const queries: string[] = [];
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const original = api.searchPullRequests.bind(api);
    vi.spyOn(api, "searchPullRequests").mockImplementation(async (conn, token, query, ...rest) => {
      queries.push(String(query));
      await new Promise<void>((resolve) => gates.push(resolve));
      return original(conn, token, query, ...rest);
    });
    const syncing = manager.sync({ connections: [connection] });
    // The second query starts before the first one has answered.
    await vi.waitFor(() => expect(queries.length).toBeGreaterThanOrEqual(3));
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes("/search/issues"))).toHaveLength(0);
    for (const gate of gates) gate();
    await syncing;
    expect(Object.keys(manager.getSnapshot().pullRequests)).toEqual(["gh-main:acme/web:42"]);
  });
});

describe("agent pull request tools: duplicate reads within one call", () => {
  const profileId = "p1";
  const agentConnection = { ...connection, profileId };

  async function setup(prOverrides: Record<string, unknown> = {}) {
    const pr = defaultPr("acme", "web", 42, {
      id: 4242,
      node_id: "PR_node",
      head: { sha: "sha-42", ref: "feature" },
      changed_files: 1,
      ...prOverrides,
    });
    const created = createManager({
      fetchOverrides: {
        searchItems: [searchItem("acme", "web", 42)],
        prsByNumber: { 42: pr },
        graphQLResponse: () => ({ data: {} }),
      },
    });
    created.manager.setSnapshot({ ...created.manager.getSnapshot(), connections: [agentConnection] } as never);
    const handlers = createGitHubHandlers({
      github: created.manager,
      credentialStore: { getSecret: () => "ghp-token" },
      getGitHubConnections: () => [agentConnection],
      getState: () => ({ workspaces: [] }),
      getViewerProfileId: (viewer?: string) => (viewer === "agent:s1" ? profileId : null),
      getViewerActiveWorkspaceId: () => "",
      refreshGitHub: vi.fn(async () => {}),
      broadcastState: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return { ...created, handlers, pr };
  }
  const request = { connectionId: "gh-main", repository: "acme/web", number: 42 };
  const urlsOf = (fetchImpl: { mock: { calls: unknown[][] } }, method = "GET") =>
    fetchImpl.mock.calls
      .filter(([, options]) => ((options as { method?: string } | undefined)?.method ?? "GET") === method)
      .map(([url]) => String(url).replace("https://api.github.com/repos/acme/web", ""));
  const count = (urls: string[], pattern: RegExp) => urls.filter((url) => pattern.test(url)).length;

  test("github_get_pull_request reads the pull request, reviews and checks once, and keeps the guard re-read live", async () => {
    const { handlers, fetchImpl } = await setup();
    const result = await handlers.agentGetPullRequest(request, "agent:s1");
    expect(result.snapshot).not.toBeNull();
    expect(result.detail).not.toBeNull();
    const urls = urlsOf(fetchImpl);
    // Before the shared read these were 5 PR reads and 2 review reads. The 3 PR reads left are the shared first read
    // and the two guard re-reads after the files (detect a push in between). Check runs and statuses are read by two
    // layers that start together, so they are not shared (one abort signal must not reach the other layer).
    expect((result.detail as { githubDiffRevision: unknown }).githubDiffRevision).not.toBeNull();
    expect(count(urls, /\/pulls\/42(\?|$)/)).toBe(3);
    expect(count(urls, /\/pulls\/42\/reviews/)).toBe(1);
    expect(count(urls, /\/check-runs/)).toBe(2);
    expect(count(urls, /\/status/)).toBe(2);
  });

  test("the unshared sequence (UI paths, other tools) still reads everything separately", async () => {
    const { manager, fetchImpl } = await setup();
    const { result, summary } = await manager.findPullRequestByReference(
      agentConnection,
      "ghp-token",
      "acme/web#42",
      "acme/web",
      [],
    );
    manager.seedPullRequestSummary(result.prKey, summary);
    await Promise.all([
      manager.getPullRequestActionSnapshot(result.prKey, { fresh: true }),
      manager.ensurePullRequestDetail(result.prKey, { workspaces: [], force: true }),
    ]);
    const urls = urlsOf(fetchImpl);
    expect(count(urls, /\/pulls\/42(\?|$)/)).toBe(5);
    expect(count(urls, /\/pulls\/42\/reviews/)).toBe(2);
    expect(count(urls, /\/check-runs/)).toBe(2);
  });

  test("a head change between the first read and the detail guard is still detected", async () => {
    const { handlers, manager, fetchImpl, pr } = await setup();
    // The pull request moves once the files have been listed, i.e. between the shared baseline and the guard.
    const moved = { ...pr, head: { sha: "sha-moved", ref: "feature" } };
    const original = fetchImpl.getMockImplementation()!;
    let filesRead = false;
    fetchImpl.mockImplementation(async (url: unknown, options?: unknown) => {
      const href = String(url);
      if (/\/pulls\/42(\?|$)/.test(href) && filesRead) return jsonOk(moved);
      const response = await original(url, options);
      if (/\/pulls\/42\/files/.test(href)) filesRead = true;
      return response;
    });
    const result = await handlers.agentGetPullRequest(request, "agent:s1");
    const detail = result.detail as { githubDiffRevision: unknown; githubCheckpointComplete: unknown } | null;
    // The live guard saw the new head, so the diff revision of the files it read is not vouched for.
    expect(detail?.githubDiffRevision).toBeNull();
    expect(detail?.githubCheckpointComplete).toBe(false);
    expect(manager.getSnapshot().pullRequests[createPullRequestKey("gh-main", "acme", "web", 42)]).toBeDefined();
  });

  test("a failed shared read is retried instead of replayed", async () => {
    const { withAgentReadMemo, agentMemoRead } = await import("./github-agent-read-memo.js");
    let calls = 0;
    const read = async () => {
      calls += 1;
      if (calls === 1) throw new Error("boom");
      return { ok: calls };
    };
    await withAgentReadMemo(async () => {
      await expect(agentMemoRead(["k"], read)).rejects.toThrow("boom");
      await expect(agentMemoRead(["k"], read)).resolves.toEqual({ ok: 2 });
      await expect(agentMemoRead(["k"], read)).resolves.toEqual({ ok: 2 });
    });
    expect(calls).toBe(2);
    // Outside a scope nothing is shared.
    await agentMemoRead(["k"], read);
    await agentMemoRead(["k"], read);
    expect(calls).toBe(4);
  });

  test("github_comment_pull_request validates identity with one pull request read, not a detail load", async () => {
    const { handlers, fetchImpl } = await setup();
    const receipt = await handlers.agentCommentPullRequest({ ...request, body: "Looks good" }, "agent:s1");
    expect(receipt.receipt).toBeDefined();
    const urls = urlsOf(fetchImpl);
    // Lookup read, then the pre-publish guard read against the pinned identity. No reviews, comments, files, checks.
    expect(count(urls, /\/pulls\/42(\?|$)/)).toBe(2);
    expect(urls.filter((url) => !/\/pulls\/42(\?|$)/.test(url) && !url.endsWith("/user"))).toEqual([]);
    expect(urlsOf(fetchImpl, "POST")).toHaveLength(1);
  });

  test("a comment without the validated identity (summary seeded by a full lookup) loads the whole detail first", async () => {
    const { manager, fetchImpl } = await setup();
    const { result, summary } = await manager.findPullRequestByReference(
      agentConnection,
      "ghp-token",
      "acme/web#42",
      "acme/web",
      [],
    );
    manager.seedPullRequestSummary(result.prKey, summary);
    await manager.addPullRequestComment({ prKey: result.prKey, body: "Looks good", viewerProfileId: profileId });
    const urls = urlsOf(fetchImpl);
    expect(urls.length).toBeGreaterThan(10);
  });

  test("a comment is refused when the pull request identity differs from the validated one", async () => {
    const { manager, fetchImpl } = await setup();
    await expect(
      manager.addPullRequestComment({
        prKey: createPullRequestKey("gh-main", "acme", "web", 42),
        body: "x",
        viewerProfileId: profileId,
        validatedIdentity: {
          connectionId: "gh-main",
          owner: "acme",
          repo: "web",
          number: 42,
          repositoryId: "501",
          nodeId: "OTHER_node",
        },
      }),
    ).rejects.toThrow(/did not return the pull request selected/);
    expect(urlsOf(fetchImpl, "POST")).toHaveLength(0);
    // The base repository id read at lookup time is pinned: a pull request now on another repository id is refused.
    await expect(
      manager.addPullRequestComment({
        prKey: createPullRequestKey("gh-main", "acme", "web", 42),
        body: "x",
        viewerProfileId: profileId,
        validatedIdentity: { connectionId: "gh-main", owner: "acme", repo: "web", number: 42, repositoryId: "999" },
      }),
    ).rejects.toThrow(/did not return the pull request selected/);
    // A lookup that carried no repository id is refused, not skipped.
    await expect(
      manager.addPullRequestComment({
        prKey: createPullRequestKey("gh-main", "acme", "web", 42),
        body: "x",
        viewerProfileId: profileId,
        validatedIdentity: { connectionId: "gh-main", owner: "acme", repo: "web", number: 42, repositoryId: "" },
      }),
    ).rejects.toThrow(/needs the repository id/);
    expect(urlsOf(fetchImpl, "POST")).toHaveLength(0);
    await expect(
      manager.addPullRequestComment({
        prKey: createPullRequestKey("gh-main", "acme", "web", 42),
        body: "x",
        threadId: 5,
        filePath: "a.ts",
        viewerProfileId: profileId,
        validatedIdentity: { connectionId: "gh-main", owner: "acme", repo: "web", number: 42, repositoryId: "501" },
      }),
    ).rejects.toThrow(/only a general comment/);
  });
});
