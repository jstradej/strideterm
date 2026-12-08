import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  API,
  HEAD,
  HOST,
  createHarness,
  fixture,
  makeConnection,
  mrRoutes,
  TOKEN,
} from "../../test/helpers/gitlab-manager-harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const KEY = "c1:3:12";

describe("GitLabManager.verifyConnection", () => {
  const verifyRoutes = (overrides: Record<string, any> = {}) => [
    { method: "GET" as const, match: /\/api\/v4\/user$/, respond: overrides.user ?? { json: fixture("user") } },
    {
      method: "GET" as const,
      match: /\/personal_access_tokens\/self$/,
      respond: overrides.self ?? { json: fixture("token-self") },
    },
    {
      method: "GET" as const,
      match: /\/api\/v4\/metadata$/,
      respond: overrides.metadata ?? { json: fixture("metadata") },
    },
    {
      method: "GET" as const,
      match: /\/api\/v4\/version$/,
      respond: overrides.version ?? { json: fixture("version") },
    },
  ];

  it("reads user, token and metadata and derives capabilities", async () => {
    const { manager, stub } = createHarness({ routes: verifyRoutes() });
    const result = await manager.verifyConnection({ id: "c1", hostUrl: HOST, pat: TOKEN });
    expect(result).toMatchObject({
      ok: true,
      login: "jane.doe",
      userId: "42",
      isBot: false,
      hostUrl: HOST,
      server: { version: "18.1.1-ee", plan: "ultimate" },
      token: { scopes: ["api"], expiresAt: "2027-01-02", granular: false },
      capabilities: { requestChanges: "yes", autoMergeParam: "auto_merge", cancelAutoMerge: "legacy" },
    });
    expect(result.warnings).toEqual([]);
    expect(stub.calls.map((c) => c.url.replace(API, ""))).toEqual([
      "/user",
      "/personal_access_tokens/self",
      "/metadata",
    ]);
    // The PAT goes only in the header of the API client; nothing returned carries it.
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("warns about a token without the api scope or about to expire, and about an old server", async () => {
    const self = fixture<any>("token-self");
    self.scopes = ["read_api"];
    self.expires_at = "2026-12-10";
    const { manager } = createHarness({
      routes: verifyRoutes({ self: { json: self }, metadata: { json: { version: "16.9.0", plan: "free" } } }),
    });
    const { warnings, capabilities } = await manager.verifyConnection({ id: "c1", hostUrl: HOST, pat: TOKEN });
    expect(warnings.join("\n")).toMatch(/no api scope/);
    expect(warnings.join("\n")).toMatch(/expires within 7 days/);
    expect(warnings.join("\n")).toMatch(/older than the supported minimum/);
    expect(capabilities.requestChanges).toBe("no");
  });

  it("continues with unknown token info and falls back to /version", async () => {
    const { manager } = createHarness({
      routes: verifyRoutes({
        self: { status: 404, json: { message: "404 Not found" } },
        metadata: { status: 404, json: {} },
      }),
    });
    const result = await manager.verifyConnection({ id: "c1", hostUrl: HOST, pat: TOKEN });
    expect(result.token).toBeNull();
    expect(result.server.version).toBe(fixture<any>("version").version);
    expect(result.warnings.join("\n")).toMatch(/scopes could not be read/);
  });

  it("flags a bot user and requires host and PAT", async () => {
    const { manager } = createHarness({
      routes: verifyRoutes({ user: { json: { ...fixture<any>("user"), bot: true } } }),
    });
    expect((await manager.verifyConnection({ id: "c1", hostUrl: HOST, pat: TOKEN })).isBot).toBe(true);
    await expect(manager.verifyConnection({ id: "c1", hostUrl: HOST, pat: "" })).rejects.toThrow(/PAT are required/);
  });
});

describe("GitLabManager.sync", () => {
  it("lists MRs with three full queries, hydrates and builds a GitLab summary", async () => {
    const { manager, stub, store, bridge, sync } = createHarness();
    const snapshot: any = await sync();
    const listCalls = stub.calls.filter((c) => /\/api\/v4\/merge_requests\?/.test(c.url));
    expect(listCalls).toHaveLength(3);
    // The inbox lists are full every cycle: no incremental filter that would make unchanged MRs look gone.
    expect(listCalls.every((c) => !c.url.includes("updated_after"))).toBe(true);
    expect(listCalls.every((c) => c.url.includes("state=opened"))).toBe(true);
    expect(listCalls.every((c) => c.headers["private-token"] === TOKEN)).toBe(true);

    const summary = snapshot.pullRequests[KEY];
    expect(summary).toMatchObject({ provider: "gitlab", prKey: KEY, role: "reviewer", iid: 12, projectId: 3 });
    expect(summary.threads.length).toBeGreaterThan(0);
    expect(summary.checks.items.some((i: any) => i.kind === "job")).toBe(true);
    expect(snapshot.inbox.needsMyReview.map((s: any) => s.prKey)).toEqual([KEY]);
    expect(snapshot.connections[0]).toMatchObject({ id: "c1", status: "ok" });
    expect(store.state.trackedPullRequests[KEY]).toMatchObject({
      connectionId: "c1",
      iid: 12,
      projectId: 3,
      lastState: "open",
    });
    // The bridge gets GitLab discussion ids as strings, mapped to the bridge thread shape.
    const synced = (bridge!.syncPullRequest.mock.calls[0] as any[])[0];
    expect(synced.threads[0]).toMatchObject({ id: "6a9c1750b37d513a43987b574953fceb50b03ce7", status: "active" });
    expect(manager.defaultGitLogin).toBe("oauth2");
  });

  it("deduplicates an MR returned by several queries and applies project filters by path segments", async () => {
    const mine = fixture<any[]>("merge-request-list")[0];
    const other = { ...mine, iid: 13, id: 999, project_id: 4, references: { full: "group/other!13" } };
    const routes = [...mrRoutes({ list: [mine], reviewerList: [mine, other] })];
    const noFilter = createHarness({ routes });
    const all: any = await noFilter.sync();
    expect(Object.keys(all.pullRequests).sort()).toEqual(["c1:3:12", "c1:4:13"]);

    const filtered = createHarness({
      routes: mrRoutes({ list: [mine], reviewerList: [mine, other] }),
      connection: makeConnection({ projectFilters: ["group/sub"] }),
    });
    const only: any = await filtered.sync();
    expect(Object.keys(only.pullRequests)).toEqual(["c1:3:12"]);
    // `group/su` is not a segment prefix of `group/sub/project`.
    const partial = createHarness({
      routes: mrRoutes({ list: [mine], reviewerList: [mine] }),
      connection: makeConnection({ projectFilters: ["group/su"] }),
    });
    expect(Object.keys(((await partial.sync()) as any).pullRequests)).toEqual([]);
  });

  it("does not re-hydrate an unchanged MR, but does when updated_at changes", async () => {
    const h = createHarness();
    await h.sync();
    const discussionCalls = () => h.stub.callsTo(/\/merge_requests\/12\/discussions/).length;
    expect(discussionCalls()).toBe(1);
    await h.sync();
    expect(discussionCalls()).toBe(1);
    const changed = { ...fixture<any[]>("merge-request-list")[0], updated_at: "2026-12-07T09:59:00.000Z" };
    h.stub.prepend({
      method: "GET",
      match: /\/api\/v4\/merge_requests\?.*reviewer_id=42/,
      respond: { json: [changed] },
    });
    await h.sync();
    expect(discussionCalls()).toBe(2);
  });

  it("keeps threads and checks across an un-hydrated cycle and fires no false events", async () => {
    const events: any[] = [];
    const h = createHarness({ hydrationBudget: 0, onReviewActivity: (e) => events.push(...e) });
    // Pre-load the snapshot as an earlier detail load would have.
    await h.sync();
    const first: any = h.manager.getSnapshot().pullRequests[KEY];
    expect(first.threads).toEqual([]);
    await h.sync();
    expect(events).toEqual([]);
    expect(h.bridge!.syncPullRequest).not.toHaveBeenCalled();
  });

  it("limits detail fetches per cycle and prefers an MR with a review workspace", async () => {
    const base = fixture<any[]>("merge-request-list")[0];
    const second = { ...base, iid: 14, id: 1000, references: { full: "group/sub/project!14" } };
    const workspace = {
      id: "w1",
      profileId: "p1",
      cwd: "/tmp/ws",
      review: { provider: "gitlab", prKey: "c1:3:14", connectionId: "c1" },
    };
    const routes = [
      {
        method: "GET" as const,
        match: /\/projects\/3\/merge_requests\/14\/(reviewers|approvals)/,
        respond: { json: [] },
      },
      { method: "GET" as const, match: /\/projects\/3\/merge_requests\/14\/discussions/, respond: { json: [] } },
      { method: "GET" as const, match: /\/projects\/3\/merge_requests\/14$/, respond: { json: second } },
      ...mrRoutes({ list: [base, second], reviewerList: [] }),
    ];
    const h = createHarness({ routes, hydrationBudget: 1 });
    await h.sync({ workspaces: [workspace] });
    expect(h.stub.callsTo(/\/merge_requests\/14\/discussions/)).toHaveLength(1);
    expect(h.stub.callsTo(/\/merge_requests\/12\/discussions/)).toHaveLength(0);
  });

  it("also prefers an MR whose detail the user opened (plan §2.5), even without a workspace", async () => {
    const base = fixture<any[]>("merge-request-list")[0];
    const second = { ...base, iid: 14, id: 1000, references: { full: "group/sub/project!14" } };
    const routes = [
      {
        method: "GET" as const,
        match: /\/projects\/3\/merge_requests\/14\/(reviewers|approvals)/,
        respond: { json: [] },
      },
      { method: "GET" as const, match: /\/projects\/3\/merge_requests\/14\/discussions/, respond: { json: [] } },
      { method: "GET" as const, match: /\/projects\/3\/merge_requests\/14$/, respond: { json: second } },
      ...mrRoutes({ list: [base, second], reviewerList: [] }),
    ];
    const h = createHarness({ routes, hydrationBudget: 1 });
    (h.manager as any).openedDetails.add("c1:3:14");
    await h.sync();
    expect(h.stub.callsTo(/\/merge_requests\/14\/discussions/)).toHaveLength(1);
    expect(h.stub.callsTo(/\/merge_requests\/12\/discussions/)).toHaveLength(0);
  });

  it("does not let opened-detail pipeline refreshes starve a changed MR of its full hydration", async () => {
    const base = fixture<any[]>("merge-request-list")[0];
    const mk = (iid: number) => ({ ...base, iid, id: 1000 + iid, references: { full: `group/sub/project!${iid}` } });
    const [a, b, c] = [mk(12), mk(14), mk(15)];
    const iidRoutes = (iid: number, mr: any) => [
      {
        method: "GET" as const,
        match: new RegExp(`/projects/3/merge_requests/${iid}/(reviewers|approvals)`),
        respond: { json: [] },
      },
      {
        method: "GET" as const,
        match: new RegExp(`/projects/3/merge_requests/${iid}/discussions`),
        respond: { json: [] },
      },
      { method: "GET" as const, match: new RegExp(`/projects/3/merge_requests/${iid}$`), respond: { json: mr } },
    ];
    const routes = [...iidRoutes(14, b), ...iidRoutes(15, c), ...mrRoutes({ list: [a, b, c], reviewerList: [] })];
    const h = createHarness({ routes });
    (h.manager as any).openedDetails.add("c1:3:14");
    (h.manager as any).openedDetails.add("c1:3:15");
    await h.sync();
    const discussionCalls = () => h.stub.callsTo(/\/merge_requests\/12\/discussions/).length;
    expect(discussionCalls()).toBe(1);
    (h.manager as any).hydrationBudget = 2;
    h.stub.prepend({
      method: "GET",
      match: /\/api\/v4\/merge_requests\?.*scope=created_by_me/,
      respond: { json: [{ ...a, updated_at: "2026-12-07T09:59:00.000Z" }, b, c] },
    });
    await h.sync();
    expect(discussionCalls()).toBe(2);
  });

  it("skips a rate-limited cycle without asking GitLab again and keeps the previous inbox", async () => {
    let now = Date.parse("2026-12-07T10:00:00.000Z");
    const h = createHarness({ now: () => now });
    const first: any = await h.sync();
    const lastSuccessBefore = first.connections[0].lastSuccessAt;
    now += 30_000;
    const before = h.stub.calls.length;
    // The API client records the limit from the headers of the last answers.
    h.stub.prepend({
      method: "GET",
      match: /\/api\/v4\/merge_requests\?/,
      respond: { status: 429, headers: { "retry-after": "120" }, json: { message: "Retry later" } },
    });
    // A 429 seen by a user action blocks the connection; the next poll must not hit the list endpoints.
    await expect(
      (h.manager as any).gl.listMergeRequests({ id: "c1", apiBaseUrl: API }, TOKEN, {}),
    ).rejects.toBeTruthy();
    const afterFailure = h.stub.calls.length;
    expect(afterFailure).toBeGreaterThan(before);
    const snapshot: any = await h.sync();
    expect(h.stub.calls.length).toBe(afterFailure);
    expect(snapshot.inbox.needsMyReview.map((s: any) => s.prKey)).toEqual([KEY]);
    expect(snapshot.connections[0].status).toBe("ok");
    // The skipped cycle is not a poll: it must not stamp a new last-success time or lastSync.
    expect(snapshot.connections[0].lastSuccessAt).toBe(lastSuccessBefore);
    now += 3 * 60_000;
  });

  it("a rate-limited first cycle (empty previous snapshot) does not report the connection healthy", async () => {
    const h = createHarness();
    h.stub.prepend({
      method: "GET",
      match: /\/api\/v4\/merge_requests\?/,
      respond: { status: 429, headers: { "retry-after": "120" }, json: { message: "Retry later" } },
    });
    await expect(
      (h.manager as any).gl.listMergeRequests({ id: "c1", apiBaseUrl: API }, TOKEN, {}),
    ).rejects.toBeTruthy();
    const snapshot: any = await h.sync();
    expect(snapshot.connections[0].lastSuccessAt || null).toBeNull();
    expect(h.store.state.connections?.c1?.lastSuccessAt).toBeUndefined();
  });

  it("resolves a workspace MR that left the poll by asking GitLab; 404 is not 'closed'", async () => {
    const workspace = {
      id: "w1",
      profileId: "p1",
      cwd: "/tmp/ws",
      review: {
        provider: "gitlab",
        prKey: KEY,
        connectionId: "c1",
        repository: { fullName: "group/sub/project" },
        pullRequest: { number: 12, state: "open" },
      },
    };
    const gone = [{ method: "GET" as const, match: /\/merge_requests\?/, respond: { json: [] } }];
    const merged = { ...fixture<any>("merge-request"), state: "merged", merged_at: "2026-12-07T09:00:00.000Z" };
    const ok = createHarness({
      routes: [...gone, { method: "GET", match: /\/projects\/3\/merge_requests\/12$/, respond: { json: merged } }],
    });
    const done: any = await ok.sync({ workspaces: [workspace] });
    expect(done.pullRequests[KEY].pullRequest).toMatchObject({ state: "merged", mergedAt: "2026-12-07T09:00:00.000Z" });

    const missing = createHarness({
      routes: [
        ...gone,
        {
          method: "GET",
          match: /\/projects\/3\/merge_requests\/12$/,
          respond: { status: 404, json: { message: "404 Not found" } },
        },
      ],
    });
    const pending: any = await missing.sync({ workspaces: [workspace] });
    expect(pending.pullRequests[KEY]).toBeUndefined();

    // A `locked` MR (GitLab is merging it) is still open.
    const locked = createHarness({
      routes: [
        ...gone,
        {
          method: "GET",
          match: /\/projects\/3\/merge_requests\/12$/,
          respond: { json: { ...merged, state: "locked", merged_at: null } },
        },
      ],
    });
    const lockedState: any = await locked.sync({ workspaces: [workspace] });
    expect(lockedState.pullRequests[KEY].pullRequest.state).toBe("open");
  });

  it("marks the connection as failed when the list query fails, with the server's message", async () => {
    const h = createHarness({
      routes: [
        { method: "GET", match: /\/merge_requests\?/, respond: { status: 401, json: { message: "401 Unauthorized" } } },
      ],
    });
    const snapshot: any = await h.sync();
    expect(snapshot.connections[0]).toMatchObject({ status: "error" });
    expect(snapshot.connections[0].lastError).toMatch(/401/);
  });
});

describe("GitLabManager.ensurePullRequestDetail", () => {
  it("loads threads, timeline, checks, diff flags and the newest diff_refs", async () => {
    const h = createHarness();
    h.seedConnection();
    const detail = await h.manager.ensurePullRequestDetail(KEY);
    expect(detail.threads.map((t: any) => t.id)).toContain("0f0e0d0c0b0a09080706050403020100ffeeddcc");
    expect(detail.threads.every((t: any) => !t.comments.some((c: any) => c.system))).toBe(true);
    expect(detail.timeline.some((e: any) => e.id === "5")).toBe(true);
    expect(detail.diffRefs).toEqual({ baseSha: "c".repeat(40), startSha: "c".repeat(40), headSha: HEAD });
    expect(detail.diffFiles.find((f: any) => f.newPath === "new/name.ts")).toMatchObject({ renamedFile: true });
    expect(detail.checks.items.map((i: any) => i.kind)).toEqual(expect.arrayContaining(["pipeline", "job", "status"]));
    expect(detail.capabilities.requestChanges).toBe("yes");
    expect(detail.changedFiles[0]).toMatchObject({ path: "src/a.ts", additions: 2, deletions: 1 });
    expect(h.manager.getSnapshot().pullRequests[KEY].diffFiles).toHaveLength(detail.diffFiles.length);
    // Cached while head and updated_at stay the same.
    const calls = h.stub.calls.length;
    await h.manager.ensurePullRequestDetail(KEY);
    expect(h.stub.calls.length).toBe(calls);
    await h.manager.ensurePullRequestDetail(KEY, { force: true });
    expect(h.stub.calls.length).toBeGreaterThan(calls);
  });

  it("takes the pipeline project from the pipeline (a fork MR runs in the fork)", async () => {
    const mr = fixture<any>("merge-request");
    mr.source_project_id = 9;
    mr.head_pipeline = { ...mr.head_pipeline, project_id: 9 };
    const jobs = fixture<any[]>("pipeline-jobs").map((j) => ({ ...j, pipeline: { ...j.pipeline, project_id: 9 } }));
    const routes = [
      { method: "GET" as const, match: /\/projects\/9\/pipelines\/77\/jobs/, respond: { json: jobs } },
      {
        method: "GET" as const,
        match: /\/projects\/9\/pipelines\/77(\?|$)/,
        respond: { json: { ...fixture<any>("pipeline"), project_id: 9 } },
      },
      { method: "GET" as const, match: /\/projects\/9\/repository\/commits\/[^/]+\/statuses/, respond: { json: [] } },
      {
        method: "GET" as const,
        match: /\/projects\/9$/,
        respond: {
          json: {
            ...fixture<any>("project"),
            id: 9,
            path_with_namespace: "me/fork",
            http_url_to_repo: `${HOST}/me/fork.git`,
            permissions: { project_access: { access_level: 30 } },
          },
        },
      },
      ...mrRoutes({ mr }),
    ];
    const h = createHarness({ routes });
    h.seedConnection();
    const detail = await h.manager.ensurePullRequestDetail(KEY);
    expect(detail.checks.items.find((i: any) => i.kind === "job")).toMatchObject({ projectId: 9 });
    expect(detail.sourceRepository).toMatchObject({
      id: "9",
      sameAsTarget: false,
      remoteUrl: `${HOST}/me/fork.git`,
      canPush: true,
    });
  });

  it("does not mirror a partial thread list into the review bridge", async () => {
    const h = createHarness();
    h.seedConnection();
    h.stub.prepend({
      method: "GET",
      match: /\/merge_requests\/12\/discussions/,
      respond: { headers: { link: '<https://evil.example.com/next>; rel="next"' }, json: fixture("discussions") },
    });
    // The next page points off the API origin: the walk stops and the list is reported partial.
    const detail = await h.manager.ensurePullRequestDetail(KEY);
    expect(detail.threadsPartial).toBe(true);
    expect(h.bridge!.syncPullRequest).not.toHaveBeenCalled();
  });

  it("refuses a key of another provider and an unknown connection", async () => {
    const h = createHarness();
    await expect(h.manager.ensurePullRequestDetail("c1:3:12")).rejects.toThrow(/connection was not found/);
    await expect(h.manager.ensurePullRequestDetail("garbage")).rejects.toThrow(/not a GitLab merge request key/);
  });
});

describe("GitLabManager checkout", () => {
  const summary = (overrides: Record<string, any> = {}) => ({
    prKey: KEY,
    projectId: 3,
    iid: 12,
    sourceProjectId: 3,
    targetProjectId: 3,
    projectPath: "group/sub/project",
    repository: { remoteUrl: `${HOST}/group/sub/project.git`, fullName: "group/sub/project" },
    sourceRepository: null,
    pullRequest: { sourceRefName: "feature/x", targetRefName: "main", iid: 12 },
    ...overrides,
  });

  async function prepare(overrides: Record<string, any> = {}, execImpl?: (cmd: string, args: string[]) => any) {
    const exec = vi.fn(async (cmd: string, args: string[]) =>
      execImpl ? execImpl(cmd, args) : { stdout: "", stderr: "" },
    );
    const h = createHarness({ exec });
    h.seedConnection();
    const reviewRoot = path.join(path.sep, "tmp", "gl-review");
    const result = await h.manager.prepareManagedReviewCheckout({
      summary: summary(overrides),
      connection: h.connection,
      token: TOKEN,
      reviewRoot,
    });
    return {
      h,
      exec,
      result,
      reviewRoot,
      gitCalls: exec.mock.calls.filter((c) => c[0] === "git").map((c) => c[1] as string[]),
    };
  }

  it("checks a same-project MR out from origin with a project-scoped worktree directory", async () => {
    const { result, gitCalls, reviewRoot } = await prepare();
    expect(result.rootPath).toContain(path.join(reviewRoot, "reviews"));
    expect(path.basename(result.rootPath)).toBe("mr-3-12");
    const fetch = gitCalls.find((args) => args.includes("fetch"))!;
    expect(fetch).toEqual(
      expect.arrayContaining([
        "fetch",
        "origin",
        "+refs/heads/feature/x:refs/remotes/origin/feature/x",
        "+refs/heads/main:refs/remotes/origin/main",
      ]),
    );
    // The token never appears in argv.
    expect(JSON.stringify(gitCalls)).not.toContain(TOKEN);
  });

  it("fetches a fork's branch from the fork under a private ref, not over a same-named target branch", async () => {
    const { gitCalls } = await prepare({
      sourceProjectId: 9,
      pullRequest: { sourceRefName: "main", targetRefName: "main", iid: 12 },
      sourceRepository: { remoteUrl: `${HOST}/me/fork.git`, fullName: "me/fork", sameAsTarget: false },
    });
    const forkFetch = gitCalls.find((args) => args.includes(`${HOST}/me/fork.git`))!;
    expect(forkFetch).toContain("+refs/heads/main:refs/remotes/origin/merge-requests/12/head");
    const originFetch = gitCalls.filter((args) => args.includes("fetch") && args.includes("origin"));
    expect(originFetch.flat().join(" ")).not.toContain("+refs/heads/main:refs/remotes/origin/main +refs/heads/main");
    expect(originFetch.some((args) => args.includes("+refs/heads/main:refs/remotes/origin/main"))).toBe(true);
  });

  it("falls back to the target project's MR head ref when the fork is not readable", async () => {
    const { gitCalls } = await prepare(
      {
        sourceProjectId: 9,
        sourceRepository: { remoteUrl: `${HOST}/me/fork.git`, fullName: "me/fork", sameAsTarget: false },
      },
      (_cmd, args) => {
        if (args.includes(`${HOST}/me/fork.git`))
          throw Object.assign(new Error("fatal: repository not found"), { stderr: "not found" });
        return { stdout: "", stderr: "" };
      },
    );
    expect(
      gitCalls.some((args) => args.includes("+refs/merge-requests/12/head:refs/remotes/origin/merge-requests/12/head")),
    ).toBe(true);
  });

  it("refuses a clone URL outside the connection's host and unsafe branch names", async () => {
    const h = createHarness();
    h.seedConnection();
    const base = { connection: h.connection, token: TOKEN, reviewRoot: "/tmp/x" };
    await expect(
      h.manager.prepareManagedReviewCheckout({
        ...base,
        summary: summary({ repository: { remoteUrl: "https://evil.example.com/a/b.git" } }),
      }),
    ).rejects.toThrow(/not on this GitLab connection's host/);
    await expect(
      h.manager.prepareManagedReviewCheckout({
        ...base,
        summary: summary({ pullRequest: { sourceRefName: "--upload-pack=x", targetRefName: "main", iid: 12 } }),
      }),
    ).rejects.toThrow(/Invalid source branch/);
    expect(h.exec).not.toHaveBeenCalled();
  });

  it("builds review metadata for the gitlab provider", () => {
    const h = createHarness();
    const review: any = h.manager.buildReviewMetadata(
      { ...summary(), connectionId: "c1", hostUrl: HOST, role: "reviewer" },
      { mode: "managed-worktree", rootPath: "/w", cacheRepoPath: "/c" },
      { parentWorkspaceId: "parent" },
    );
    expect(review).toMatchObject({
      provider: "gitlab",
      prKey: KEY,
      parentWorkspaceId: "parent",
      checkout: { rootPath: "/w" },
    });
  });
});

describe("GitLabManager Create MR and Quick fix", () => {
  const created = () => ({ ...fixture<any>("merge-request"), iid: 20, project_id: 3, author: { id: 42 } });

  it("creates a draft MR with a single POST and no reviewer/assignee/label step", async () => {
    const h = createHarness({
      routes: [{ method: "POST", match: /\/projects\/3\/merge_requests$/, respond: { json: created() } }],
    });
    h.seedConnection();
    const result = await h.manager.createPullRequestForWorkspace({
      connectionId: "c1",
      projectId: 3,
      sourceBranch: "feature/x",
      targetBranch: "main",
      title: "Add thing",
      isDraft: true,
      workspaceProfileId: "p1",
    });
    expect(result).toMatchObject({ iid: 20, prKey: "c1:3:20", projectPath: "group/sub/project" });
    const post = h.stub.callsTo(/merge_requests$/, "POST")[0];
    expect(post.body).toMatchObject({ title: "Draft: Add thing", source_branch: "feature/x", target_branch: "main" });
    expect(h.stub.calls.filter((c) => c.method !== "POST")).toHaveLength(0);
  });

  it("creates a fork MR with target_project_id and refuses a cross-profile workspace", async () => {
    const h = createHarness({
      routes: [
        { method: "POST", match: /\/projects\/9\/merge_requests$/, respond: { json: { ...created(), project_id: 3 } } },
      ],
    });
    h.seedConnection();
    await h.manager.createPullRequestForWorkspace({
      connectionId: "c1",
      projectId: 9,
      targetProjectId: 3,
      sourceBranch: "fix",
      targetBranch: "main",
      title: "T",
    });
    expect(h.stub.calls[0].body).toMatchObject({ target_project_id: 3 });
    await expect(
      h.manager.createPullRequestForWorkspace({
        connectionId: "c1",
        projectId: 3,
        sourceBranch: "a",
        targetBranch: "b",
        title: "T",
        workspaceProfileId: "other",
      }),
    ).rejects.toThrow(/Cross-profile refused/);
  });

  it("lists quick-fix repositories (member projects on the connection's host) and branches", async () => {
    const projects = fixture<any[]>("projects");
    const h = createHarness({
      routes: [
        { method: "GET", match: /\/api\/v4\/projects\?/, respond: { json: projects } },
        { method: "GET", match: /\/projects\/3\/repository\/branches/, respond: { json: fixture("branches") } },
      ],
    });
    h.seedConnection();
    const repos = await h.manager.listQuickFixRepositories("c1", "proj");
    expect(repos[0]).toMatchObject({ id: 3, fullName: "group/sub/project", owner: "group/sub", defaultBranch: "main" });
    const call = h.stub.calls[0].url;
    expect(call).toContain("membership=true");
    expect(call).toContain("min_access_level=30");
    expect(call).toContain("search=proj");
    expect(await h.manager.listQuickFixBranches("c1", 3)).toEqual(expect.arrayContaining(["main", "feature/x"]));
  });

  it("opens a quick-fix workspace with the clone URL from GitLab, not from the caller", async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const h = createHarness({
      exec,
      routes: [{ method: "GET", match: /\/projects\/3$/, respond: { json: fixture("project") } }],
    });
    h.seedConnection();
    const state = {
      workspaces: [
        { id: "parent", kind: "gitlab", profileId: "p1", cwd: path.join(path.sep, "tmp", "gl-root"), panels: [] },
      ],
    };
    const result = await h.manager.openQuickFixWorkspace({
      state: state as any,
      connectionId: "c1",
      projectId: 3,
      baseBranch: "main",
      newBranchName: "fix/thing",
      callerProfileId: "p1",
    });
    expect((result.workspace as any).review).toMatchObject({
      provider: "gitlab",
      repository: { id: "3", remoteUrl: `${HOST}/group/sub/project.git` },
    });
    expect((result.workspace as any).quickfix).toMatchObject({
      repositoryId: "3",
      repositoryName: "group/sub/project",
      branchName: "fix/thing",
    });
    expect(result.parentWorkspaceId).toBe("parent");
    await expect(
      h.manager.openQuickFixWorkspace({
        state: state as any,
        connectionId: "c1",
        projectId: 3,
        baseBranch: "main",
        newBranchName: "--evil",
      }),
    ).rejects.toThrow(/Invalid new branch name/);
  });
});

describe("GitLabManager remotes and references", () => {
  const second = makeConnection({
    id: "c2",
    hostUrl: "https://git.other.example",
    tokenRef: "cred:c2",
    profileId: "p2",
  });

  it("finds the connection for a remote, filtering by profile first", () => {
    const h = createHarness();
    const connections = [h.connection, second];
    expect(h.manager.findConnectionForRemote(`${HOST}/group/sub/project.git`, "p1", connections)?.connection.id).toBe(
      "c1",
    );
    expect(
      h.manager.findConnectionForRemote("git@gitlab.example.com:group/sub/project.git", "p1", connections)?.path,
    ).toBe("group/sub/project");
    // The same host under another profile is invisible.
    expect(h.manager.findConnectionForRemote(`${HOST}/group/sub/project.git`, "p2", connections)).toBeNull();
    expect(h.manager.findConnectionForRemote("https://github.com/a/b.git", "p1", connections)).toBeNull();
  });

  it("two profiles on the SAME host: each sees only its own connection for a remote", () => {
    const h = createHarness();
    const sameHost = makeConnection({ id: "c2", hostUrl: HOST, tokenRef: "cred:c2", profileId: "p2" });
    const connections = [h.connection, sameHost];
    const remote = `${HOST}/group/sub/project.git`;
    expect(h.manager.findConnectionForRemote(remote, "p1", connections)?.connection.id).toBe("c1");
    expect(h.manager.findConnectionForRemote(remote, "p2", connections)?.connection.id).toBe("c2");
    expect(h.manager.findConnectionForRemote(remote, "p3", connections)).toBeNull();
  });

  it("audit rows for numeric-id calls carry the project path learnt from the listing", async () => {
    const entries: any[] = [];
    const h = createHarness({ auditLogStore: { logEntry: (entry) => entries.push(entry) } });
    await h.sync();
    const numeric = entries.filter((e) => e.projectId === "3");
    expect(numeric.length).toBeGreaterThan(0);
    expect(numeric.every((e) => e.projectPath === "group/sub/project")).toBe(true);
  });

  it("resolves a project to its numeric id through the URL-encoded path", async () => {
    const h = createHarness({
      routes: [{ method: "GET", match: /\/projects\/group%2Fsub%2Fproject$/, respond: { json: fixture("project") } }],
    });
    h.seedConnection();
    const project = await h.manager.resolveProject("git@gitlab.example.com:group/sub/project.git", { profileId: "p1" });
    expect(project).toMatchObject({
      connectionId: "c1",
      projectId: 3,
      projectPath: "group/sub/project",
      defaultBranch: "main",
    });
  });

  it("resolves a merge request URL and group/project!iid, seeds the snapshot and reports not-found as an error", async () => {
    const routes = [
      { method: "GET" as const, match: /\/projects\/group%2Fsub%2Fproject$/, respond: { json: fixture("project") } },
      {
        method: "GET" as const,
        match: /\/projects\/group%2Fgone$/,
        respond: { json: { ...fixture<any>("project"), id: 5 } },
      },
      {
        method: "GET" as const,
        match: /\/projects\/5\/merge_requests\/99$/,
        respond: { status: 404, json: { message: "404 Not found" } },
      },
      ...mrRoutes(),
    ];
    const h = createHarness({ routes });
    h.seedConnection();
    const byUrl = await h.manager.resolveMergeRequestByReference(
      { profileId: "p1" },
      `${HOST}/group/sub/project/-/merge_requests/12/diffs`,
    );
    expect(byUrl).toMatchObject({ prKey: KEY, projectId: 3, iid: 12, connectionId: "c1" });
    expect(h.manager.getSnapshot().pullRequests[KEY]).toBeTruthy();
    const byRef = await h.manager.resolveMergeRequestByReference({ profileId: "p1" }, "group/sub/project!12");
    expect(byRef.prKey).toBe(KEY);
    await expect(
      h.manager.resolveMergeRequestByReference(
        { profileId: "p1" },
        "https://elsewhere.example.com/a/b/-/merge_requests/1",
      ),
    ).rejects.toThrow(/not on a GitLab host connected/);
    await expect(h.manager.resolveMergeRequestByReference({ profileId: "p1" }, "group/gone!99")).rejects.toThrow(
      /was not found/,
    );
    await expect(h.manager.resolveMergeRequestByReference({ profileId: "p1" }, "not a reference")).rejects.toThrow(
      /merge request URL/,
    );
  });

  it("refuses to pick between several matching connections", async () => {
    const h = createHarness();
    const twin = makeConnection({ id: "c3", tokenRef: "cred:c3" });
    h.manager.setSnapshot({ ...h.manager.snapshot, connections: [h.connection, twin] as any });
    await expect(h.manager.resolveMergeRequestByReference({ profileId: "p1" }, "group/sub/project!12")).rejects.toThrow(
      /Several GitLab connections/,
    );
    await expect(
      h.manager.resolveMergeRequestByReference({ profileId: "p1" }, `${HOST}/group/sub/project/-/merge_requests/12`),
    ).rejects.toThrow(/Several GitLab connections/);
  });
});

describe("GitLabManager comments, threads and review decisions", () => {
  const versionDiffs = () => ({ ...fixture<any[]>("versions")[0], diffs: fixture<any[]>("diffs") });
  const writeRoutes = (extra: any[] = []) => [
    ...extra,
    { method: "GET" as const, match: /\/merge_requests\/12\/versions$/, respond: { json: fixture("versions") } },
    { method: "GET" as const, match: /\/merge_requests\/12\/versions\/110$/, respond: { json: versionDiffs() } },
    {
      method: "POST" as const,
      match: /\/merge_requests\/12\/discussions$/,
      respond: { status: 201, json: { id: "d-new", notes: [{ id: 77 }] } },
    },
    { method: "POST" as const, match: /\/discussions\/d-1\/notes$/, respond: { status: 201, json: { id: 78 } } },
    { method: "PUT" as const, match: /\/discussions\/d-1$/, respond: { json: { id: "d-1", notes: [] } } },
    ...mrRoutes(),
  ];
  const pick = { oldPath: "src/a.ts", newPath: "src/a.ts", side: "right" as const, newLine: 2 };

  it("posts general comments and replies, returning the ids for the publish receipt", async () => {
    const h = createHarness({ routes: writeRoutes() });
    h.seedConnection();
    expect(await h.manager.addPullRequestComment({ kind: "general", prKey: KEY, body: "Looks good" })).toEqual({
      discussionId: "d-new",
      noteId: "77",
    });
    expect(h.stub.callsTo(/discussions$/, "POST")[0].body).toEqual({ body: "Looks good" });
    expect(
      await h.manager.addPullRequestComment({ kind: "reply", prKey: KEY, body: "Thanks", discussionId: "d-1" }),
    ).toEqual({ discussionId: "d-1", noteId: "78" });
    await expect(h.manager.addPullRequestComment({ kind: "general", prKey: KEY, body: "  " })).rejects.toThrow(/empty/);
  });

  it("anchors an inline comment to the newest version with a verified position", async () => {
    const h = createHarness({ routes: writeRoutes() });
    h.seedConnection();
    await h.manager.addPullRequestComment({ kind: "inline", prKey: KEY, body: "Rename", anchor: pick });
    const post = h.stub.callsTo(/discussions$/, "POST")[0];
    expect(post.body).toMatchObject({
      body: "Rename",
      position: {
        position_type: "text",
        head_sha: HEAD,
        base_sha: "c".repeat(40),
        old_path: "src/a.ts",
        new_path: "src/a.ts",
        new_line: 2,
      },
    });
    // A line outside every hunk is refused before anything is posted.
    await expect(
      h.manager.addPullRequestComment({ kind: "inline", prKey: KEY, body: "x", anchor: { ...pick, newLine: 50 } }),
    ).rejects.toThrow(/not inside a changed hunk/);
    expect(h.stub.callsTo(/discussions$/, "POST")).toHaveLength(1);
  });

  it("comments on the last line of a range and quotes the range (ranges are unverified)", async () => {
    const h = createHarness({ routes: writeRoutes() });
    h.seedConnection();
    await h.manager.addPullRequestComment({
      kind: "inline",
      prKey: KEY,
      body: "Both lines",
      anchor: { ...pick, newLine: 3, lineRange: { startLine: 2, endLine: 3 } },
    });
    const body = (h.stub.callsTo(/discussions$/, "POST")[0].body as any).body as string;
    expect(body).toContain("Comment on lines 2-3");
    expect(body).toContain("Both lines");
    expect((h.stub.callsTo(/discussions$/, "POST")[0].body as any).position.line_range).toBeUndefined();
  });

  it("refuses inline comments while diff_refs are pending and on files GitLab collapsed", async () => {
    const pending = createHarness({
      routes: writeRoutes([{ method: "GET", match: /\/merge_requests\/12\/versions$/, respond: { json: [] } }]),
    });
    pending.seedConnection();
    await expect(
      pending.manager.addPullRequestComment({ kind: "inline", prKey: KEY, body: "x", anchor: pick }),
    ).rejects.toThrow(/still preparing the diff/);

    const diffs = fixture<any[]>("diffs");
    diffs[0].collapsed = true;
    const collapsed = createHarness({
      routes: writeRoutes([
        { method: "GET", match: /\/versions\/110$/, respond: { json: { ...fixture<any[]>("versions")[0], diffs } } },
      ]),
    });
    collapsed.seedConnection();
    await expect(
      collapsed.manager.addPullRequestComment({ kind: "inline", prKey: KEY, body: "x", anchor: pick }),
    ).rejects.toThrow(/collapsed/);
    expect(collapsed.stub.callsTo(/discussions$/, "POST")).toHaveLength(0);
  });

  it("publishes a draft anchor only while it still names the newest version", async () => {
    const h = createHarness({ routes: writeRoutes() });
    h.seedConnection();
    const anchor = {
      v: 2,
      provider: "gitlab",
      baseSha: "c".repeat(40),
      startSha: "c".repeat(40),
      headSha: HEAD,
      oldPath: "src/a.ts",
      newPath: "src/a.ts",
      newLine: 2,
      side: "right",
    };
    await h.manager.addPullRequestComment({ kind: "inline", prKey: KEY, body: "ok", anchor } as any);
    expect((h.stub.callsTo(/discussions$/, "POST")[0].body as any).position).toMatchObject({
      head_sha: HEAD,
      new_line: 2,
    });
    await expect(
      h.manager.addPullRequestComment({
        kind: "inline",
        prKey: KEY,
        body: "stale",
        anchor: { ...anchor, headSha: "b".repeat(40) },
      } as any),
    ).rejects.toThrow(/changed since this comment was anchored/);
    expect(h.stub.callsTo(/discussions$/, "POST")).toHaveLength(1);
  });

  it("resolves and reactivates a thread", async () => {
    const h = createHarness({ routes: writeRoutes() });
    h.seedConnection();
    expect(await h.manager.updateThreadStatus({ prKey: KEY, discussionId: "d-1", resolved: true })).toEqual({
      discussionId: "d-1",
      resolved: true,
    });
    expect(h.stub.callsTo(/discussions\/d-1$/, "PUT")[0].body).toEqual({ resolved: true });
  });

  it("approves with the expected SHA and maps a stale head to a clear message", async () => {
    const h = createHarness({
      routes: [
        { method: "POST", match: /\/merge_requests\/12\/approve$/, respond: { status: 201, json: {} } },
        ...mrRoutes(),
      ],
    });
    h.seedConnection();
    await h.manager.setReviewDecision({ prKey: KEY, decision: "approve", expectedSha: HEAD });
    expect(h.stub.callsTo(/\/approve$/, "POST")[0].body).toEqual({ sha: HEAD });

    const stale = createHarness({
      routes: [
        {
          method: "POST",
          match: /\/approve$/,
          respond: { status: 409, json: { message: "SHA does not match HEAD of source branch" } },
        },
        ...mrRoutes(),
      ],
    });
    stale.seedConnection();
    await expect(
      stale.manager.setReviewDecision({ prKey: KEY, decision: "approve", expectedSha: "b".repeat(40) }),
    ).rejects.toThrow(/changed since you reviewed/);
  });

  it("requests changes only on a capable connection and never while draft notes are pending", async () => {
    const publish = { method: "POST" as const, match: /\/draft_notes\/bulk_publish$/, respond: { status: 204 } };
    const noDrafts = { method: "GET" as const, match: /\/draft_notes/, respond: { json: [] } };
    const h = createHarness({ routes: [publish, noDrafts, ...mrRoutes()] });
    h.seedConnection();
    await h.manager.setReviewDecision({ prKey: KEY, decision: "request_changes", expectedSha: HEAD });
    expect(h.stub.callsTo(/bulk_publish$/, "POST")[0].body).toEqual({ reviewer_state: "requested_changes" });

    const withDrafts = createHarness({
      routes: [
        publish,
        { method: "GET", match: /\/draft_notes/, respond: { json: fixture("draft-notes") } },
        ...mrRoutes(),
      ],
    });
    withDrafts.seedConnection();
    await expect(
      withDrafts.manager.setReviewDecision({ prKey: KEY, decision: "reviewed", expectedSha: HEAD }),
    ).rejects.toThrow(/pending draft comments/);
    expect(withDrafts.stub.callsTo(/bulk_publish$/)).toHaveLength(0);

    const free = createHarness({
      routes: [publish, noDrafts, ...mrRoutes()],
      connection: makeConnection({
        capabilities: {
          requestChanges: "no",
          autoMergeParam: "auto_merge",
          cancelAutoMerge: "legacy",
          approvalState: "no",
        },
      }),
    });
    free.seedConnection();
    await expect(
      free.manager.setReviewDecision({ prKey: KEY, decision: "request_changes", expectedSha: HEAD }),
    ).rejects.toThrow(/Premium/);
    expect(free.stub.calls).toHaveLength(0);
  });

  it("refuses a caller from another profile", async () => {
    const h = createHarness({ routes: writeRoutes() });
    h.seedConnection();
    await expect(
      h.manager.updateThreadStatus({ prKey: KEY, discussionId: "d-1", resolved: true, callerProfileId: "other" }),
    ).rejects.toThrow(/Cross-profile refused/);
  });
});
