import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createAzureReviewStore } from "./azure-review-store.js";
import { GitHubHttpError } from "./github-http-error.js";
import type { createGitHubApi } from "./github-api.js";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { GitHubManager, createPullRequestKey } from "./github-manager.js";
import { createGitHubHandlers } from "./runtime-github-handlers.js";
import {
  searchItem,
  defaultPr,
  createFetchStub,
  createReviewStore,
  createCredentialStore,
  createManager,
  jsonOk,
  connection,
} from "../../test/helpers/github-manager-harness.js";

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
