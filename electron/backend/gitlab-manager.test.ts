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

describe("GitLabManager.searchMergeRequests", () => {
  it("searches the selected host, applies its project filters, and returns pinned references", async () => {
    const rows = fixture<any[]>("merge-request-list");
    rows.push({
      ...rows[0],
      iid: 18,
      project_id: 9,
      references: { full: "other/project!18" },
      web_url: "https://gitlab.example.com/other/project/-/merge_requests/18",
    });
    const { manager, stub, connection, seedConnection } = createHarness({
      connection: makeConnection({ projectFilters: ["group"] }),
      routes: [{ method: "GET", match: /\/merge_requests\?/, respond: { json: rows } }],
    });
    seedConnection();
    const result = await manager.searchMergeRequests(connection.id, "feature", "opened", "p1", 1, {
      draft: false,
      author: "jdoe",
      label: "needs review",
      head: "feature/export",
      base: "main",
    });
    expect(result.items[0]).toMatchObject({
      prKey: "c1:3:12",
      projectPath: expect.stringMatching(/^group\//),
      iid: 12,
      state: "open",
      webUrl: "https://gitlab.example.com/group/sub/project/-/merge_requests/12",
    });
    expect(result.items).toHaveLength(2);
    expect(result.items.every((item) => item.projectPath.startsWith("group/"))).toBe(true);
    expect(stub.calls[0].url).toContain("scope=all");
    expect(stub.calls[0].url).toContain("search=feature");
    expect(stub.calls[0].url).toContain("in=title");
    expect(stub.calls[0].url).toContain("per_page=30");
    expect(stub.calls[0].url).toContain("wip=no");
    expect(stub.calls[0].url).toContain("author_username=jdoe");
    expect(stub.calls[0].url).toContain("labels=needs+review");
    expect(stub.calls[0].url).toContain("source_branch=feature%2Fexport");
    expect(stub.calls[0].url).toContain("target_branch=main");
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
    expect(detail.changedFiles[0].reviewFileFingerprint).toMatch(/^[a-f0-9]{64}$/);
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

describe("GitLabManager.getReviewHistory", () => {
  const request = {
    prKey: KEY,
    connectionId: "c1",
    profileId: "p1",
    projectId: 3,
    headSha: HEAD,
    baseSha: "c".repeat(40),
    previousHeadSha: "b".repeat(40),
    previousBaseSha: "c".repeat(40),
    previousMergeBaseSha: "c".repeat(40),
  };

  it("verifies a known prior MR version through the source project for a fork fast-forward", async () => {
    const mr = { ...fixture<any>("merge-request"), source_project_id: 9 };
    const h = createHarness({
      routes: [
        ...mrRoutes({ mr }),
        { method: "GET", match: /\/projects\/9\/repository\/merge_base/, respond: { json: { id: "b".repeat(40) } } },
      ],
    });
    h.seedConnection();
    await expect(h.manager.getReviewHistory(request)).resolves.toEqual({
      state: "verified",
      mergeBaseSha: "c".repeat(40),
    });
    expect(h.stub.callsTo(/\/projects\/9\/repository\/merge_base/)).toHaveLength(1);
  });

  it("does not ask GitLab to inspect an unlisted prior head", async () => {
    const h = createHarness();
    h.seedConnection();
    const result = await h.manager.getReviewHistory({ ...request, previousHeadSha: "f".repeat(40) });
    expect(result).toEqual({ state: "unavailable" });
    expect(h.stub.callsTo(/repository\/merge_base/)).toHaveLength(0);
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

  it("keeps background issue reads and user requests in their own audit scopes across awaits", async () => {
    const entries: any[] = [];
    const h = createHarness({
      auditLogStore: { logEntry: (entry) => entries.push(entry) },
      routes: [
        {
          method: "GET",
          match: /\/projects\/(3|4|5)\/issues\/12$/,
          respond: { json: {} },
        },
      ],
    });
    const { api } = h.manager.getPublishDeps();
    h.manager.setAuditContext({ connectionId: "legacy" });
    const background = h.manager.withAuditConnection("automation", false, async () => {
      await Promise.resolve();
      await api.getProjectIssue({ id: "automation", apiBaseUrl: `${HOST}/api/v4` }, "test-pat", 3, 12);
    });
    const view = h.manager.withAuditConnection("desktop", true, async () => {
      h.manager.setAuditContext({ connectionId: "desktop", userInitiated: true });
      await api.getProjectIssue({ id: "desktop", apiBaseUrl: `${HOST}/api/v4` }, "test-pat", 4, 12);
    });
    await Promise.all([background, view]);
    await api.getProjectIssue({ id: "legacy", apiBaseUrl: `${HOST}/api/v4` }, "test-pat", 5, 12);
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          connectionId: "automation",
          projectId: "3",
          operation: "get-issue",
          userInitiated: false,
        }),
        expect.objectContaining({
          connectionId: "desktop",
          projectId: "4",
          operation: "get-issue",
          userInitiated: true,
        }),
        expect.objectContaining({
          connectionId: "legacy",
          projectId: "5",
          operation: "get-issue",
          userInitiated: false,
        }),
      ]),
    );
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
    expect(byUrl).toMatchObject({ prKey: KEY, projectId: 3, iid: 12, connectionId: "c1", followed: false });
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

  it("follows a pinned MR, polls it outside the inbox, and reports closure once", async () => {
    let currentMr = fixture<any>("merge-request");
    let reviewerList: any[] = [];
    const h = createHarness({
      routes: [
        {
          method: "GET",
          match: /\/projects\/3\/merge_requests\/12(?:\?|$)/,
          respond: () => ({ json: currentMr }),
        },
        { method: "GET", match: /\/projects\/group%2Fsub%2Fproject$/, respond: { json: fixture("project") } },
        {
          method: "GET",
          match: /\/projects\/3\/merge_requests\/12\/approvals$/,
          respond: { json: { approved: false, approved_by: [], user_has_approved: false, user_can_approve: true } },
        },
        {
          method: "GET",
          match: /\/projects\/3\/merge_requests\/12\/reviewers$/,
          respond: () => ({ json: reviewerList }),
        },
        ...mrRoutes({ list: [] }),
      ],
    });
    h.seedConnection();
    await expect(h.manager.setMergeRequestFollow(KEY, true, { callerProfileId: "p1" })).resolves.toEqual({
      followed: true,
    });
    expect(h.store.getTrackedPullRequest(KEY)?.gitlabFollow).toMatchObject({
      host: HOST,
      profileId: "p1",
      userId: "42",
      login: "jane.doe",
      projectId: 3,
      projectPath: "group/sub/project",
      iid: 12,
    });
    const resolved = await h.manager.resolveMergeRequestByReference({ profileId: "p1" }, "group/sub/project!12");
    expect(resolved.followed).toBe(true);

    await h.sync();
    expect(h.manager.snapshot.pullRequests[KEY]?.followed).toBe(true);
    expect(h.manager.snapshot.pullRequests[KEY]?.role).toBe("observer");
    expect(h.manager.snapshot.pullRequests[KEY]?.notificationInterest).toBe("followed");

    reviewerList = [
      { user: { id: 8, username: "alice", name: "Alice" }, state: "unreviewed" },
      { user: { id: 42, username: "jane.doe", name: "Jane Doe" }, state: "unreviewed" },
    ];
    await h.sync();
    expect(h.stub.callsTo(/\/projects\/3\/merge_requests\/12\/reviewers$/, "GET").length).toBeGreaterThanOrEqual(2);
    expect((h.manager.snapshot.pullRequests[KEY] as any)?.reviewerSummary.reviewers).toEqual(
      expect.arrayContaining([expect.objectContaining({ login: "alice", isRequested: true })]),
    );
    expect(h.store.getTrackedPullRequest(KEY)?.gitlabFollowReviewerRequests).toEqual(["alice", "jane.doe"]);
    const reviewerEvents = (h.manager.snapshot.reviewActivity as any[]).filter(
      (event: any) => event.prKey === KEY && event.kind === "pr-reviewer-requested",
    );
    expect(reviewerEvents).toHaveLength(1);
    expect(reviewerEvents[0].body).toContain("@alice");
    expect(reviewerEvents[0].body).not.toContain("@jane.doe");

    currentMr = {
      ...currentMr,
      state: "closed",
      closed_at: "2026-12-07T10:01:00.000Z",
      closed_by: { id: 99, username: "other" },
    };
    await h.sync();
    await h.sync();
    const events = h.manager.snapshot.reviewActivity.filter(
      (event: any) => event.prKey === KEY && event.kind === "pr-closed",
    );
    expect(events).toHaveLength(1);
    expect(h.store.getTrackedPullRequest(KEY)).toMatchObject({ gitlabFollowState: "closed" });
  });

  it("unfollows locally without fetching an MR and refuses a follow from another account", async () => {
    const h = createHarness();
    h.seedConnection();
    await h.store.upsertTrackedPullRequest(KEY, {
      connectionId: "c1",
      gitlabFollow: {
        host: HOST,
        profileId: "p1",
        userId: "42",
        login: "jane.doe",
        projectId: 3,
        projectPath: "group/sub/project",
        iid: 12,
        generation: "saved-generation",
      },
      gitlabFollowBaseline: "saved-generation",
    });
    await expect(h.manager.setMergeRequestFollow(KEY, false, { callerProfileId: "p1" })).resolves.toEqual({
      followed: false,
    });
    expect(h.stub.calls).toHaveLength(0);
    expect(h.store.getTrackedPullRequest(KEY)?.gitlabFollow).toBeNull();

    await h.store.upsertTrackedPullRequest(KEY, {
      gitlabFollow: {
        host: HOST,
        profileId: "p1",
        userId: "different-account",
        login: "jane.doe",
        projectId: 3,
        projectPath: "group/sub/project",
        iid: 12,
        generation: "stale-generation",
      },
    });
    await expect(h.manager.setMergeRequestFollow(KEY, false, { callerProfileId: "p1" })).rejects.toThrow(
      /different host, profile, account or merge request/,
    );
    expect(h.store.getTrackedPullRequest(KEY)?.gitlabFollow).toMatchObject({ generation: "stale-generation" });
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

  it("quotes the range on an older or unknown server", async () => {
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

  it("sends a native range on a server that supports it", async () => {
    const h = createHarness({ routes: writeRoutes(), connection: makeConnection({ server: { version: "18.11.15" } }) });
    h.seedConnection();
    const anchor = { ...pick, newLine: 3, lineRange: { startLine: 2, endLine: 3 } };
    const resolved = await h.manager.resolveInlineAnchor(KEY, anchor);
    expect(resolved).toMatchObject({ ok: true, anchor: { lineRange: anchor.lineRange } });
    await h.manager.addPullRequestComment({ kind: "inline", prKey: KEY, body: "Both lines", anchor });
    expect(h.stub.callsTo(/discussions$/, "POST")[0].body).toMatchObject({
      body: "Both lines",
      position: { line_range: { start: { new_line: 2 }, end: { new_line: 3 } } },
    });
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

describe("GitLabManager project issues", () => {
  const updatedAt = "2026-12-10T12:00:00.000Z";
  const issue = (overrides: Record<string, unknown> = {}) => ({
    id: 901,
    iid: 12,
    project_id: 3,
    title: "Login fails",
    description: "",
    state: "opened",
    web_url: "https://gitlab.example.com/group/sub/project/-/issues/12",
    created_at: "2026-12-09T12:00:00.000Z",
    updated_at: updatedAt,
    author: { id: 42, username: "jane.doe", name: "Jane Doe" },
    assignees: [],
    labels: ["bug"],
    confidential: false,
    lock_version: 9,
    user_permissions: { update_issue: true, create_note: true },
    ...overrides,
  });
  const projectRoutes = (project: Record<string, unknown> = fixture("project")) => [
    { method: "GET" as const, match: /\/projects\/3$/, respond: { json: project } },
  ];

  it("searches unselected projects on the connection while excluding out-of-scope issue rows", async () => {
    const h = createHarness({
      connection: makeConnection({ projectFilters: ["group/sub"] }),
      routes: [
        {
          method: "GET",
          match: /\/api\/v4\/issues\?/,
          respond: {
            json: [
              issue(),
              issue({ id: 902, project_id: 4, web_url: `${HOST}/other/project/-/issues/12` }),
              issue({ id: 903, web_url: "https://different.example/group/sub/project/-/issues/12" }),
            ],
          },
        },
      ],
    });
    h.seedConnection();
    const result = await h.manager.searchGitLabIssues({ connectionId: "c1", search: "Login", state: "all" });
    expect(result.issues).toEqual([expect.objectContaining({ id: 901, project: "group/sub/project" })]);
    const url = new URL(h.stub.calls[0]!.url);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ scope: "all", search: "Login", state: "all" });
  });

  it("resolves qualified issue references without a selected project and refuses another host", async () => {
    const h = createHarness({
      connection: makeConnection({ projectFilters: ["group/sub"] }),
      routes: [
        ...projectRoutes(),
        { method: "GET", match: /\/projects\/group%2Fsub%2Fproject$/i, respond: { json: fixture("project") } },
        { method: "GET", match: /\/projects\/3\/issues\/12$/, respond: { json: issue() } },
      ],
    });
    h.seedConnection();
    for (const ref of ["group/sub/project#12", `${HOST}/group/sub/project/-/work_items/12`]) {
      await expect(h.manager.searchGitLabIssues({ connectionId: "c1", ref })).resolves.toMatchObject({
        issues: [expect.objectContaining({ iid: 12, projectId: 3 })],
      });
    }
    const calls = h.stub.calls.length;
    await expect(
      h.manager.searchGitLabIssues({ connectionId: "c1", ref: "https://other.example/group/sub/project/-/issues/12" }),
    ).resolves.toEqual({ issues: [], partial: false });
    await expect(h.manager.searchGitLabIssues({ connectionId: "c1", ref: "#12" })).rejects.toThrow(
      /Choose a GitLab project/,
    );
    expect(h.stub.calls).toHaveLength(calls);
  });

  it("falls back to scoped project searches when GitLab.com restricts the global query", async () => {
    const project = fixture<Record<string, unknown>>("project");
    const h = createHarness({
      connection: makeConnection({ hostUrl: "https://gitlab.com", projectFilters: ["group/sub"] }),
      routes: [
        {
          method: "GET",
          match: /\/api\/v4\/issues\?/,
          respond: { status: 400, json: { message: "scope not supported" } },
        },
        {
          method: "GET",
          match: /\/api\/v4\/projects\?/,
          respond: { json: [project, { ...project, id: 4, path_with_namespace: "other/project" }] },
        },
        {
          method: "GET",
          match: /\/projects\/3\/issues\?/,
          respond: { json: [issue({ web_url: "https://gitlab.com/group/sub/project/-/work_items/12" })] },
        },
      ],
    });
    h.seedConnection();
    await expect(
      h.manager.searchGitLabIssues({ connectionId: "c1", search: "Login", labels: ["bug"] }),
    ).resolves.toMatchObject({ issues: [expect.objectContaining({ iid: 12, projectId: 3 })] });
    expect(h.stub.calls.map((call) => new URL(call.url).pathname)).toEqual([
      "/api/v4/issues",
      "/api/v4/projects",
      "/api/v4/projects/3/issues",
    ]);
  });

  it("refuses stale issue edits before writing and applies lock_version when the server provides it", async () => {
    const h = createHarness({
      routes: [
        ...projectRoutes(),
        { method: "GET", match: /\/projects\/3\/issues\/12$/, respond: { json: issue() } },
        { method: "PUT", match: /\/projects\/3\/issues\/12$/, respond: { json: issue({ title: "Updated" }) } },
      ],
    });
    h.seedConnection();
    await expect(
      h.manager.updateGitLabIssue({
        connectionId: "c1",
        projectId: 3,
        iid: 12,
        expectedUpdatedAt: "2026-12-10T11:00:00.000Z",
        title: "Updated",
      }),
    ).rejects.toThrow(/changed after you opened/);
    expect(h.stub.calls.some((call) => call.method === "PUT")).toBe(false);

    const result = await h.manager.updateGitLabIssue({
      connectionId: "c1",
      projectId: 3,
      iid: 12,
      expectedUpdatedAt: updatedAt,
      title: "Updated",
    });
    const put = h.stub.calls.find((call) => call.method === "PUT");
    expect(put?.body).toMatchObject({ title: "Updated", lock_version: 9 });
    expect(result.issue).toMatchObject({ provider: "gitlab", projectId: 3, iid: 12, title: "Updated" });
  });

  it("keeps exact issue references in the selected project and refuses project-filter escapes", async () => {
    const h = createHarness({
      connection: makeConnection({ projectFilters: ["group/sub/project"] }),
      routes: [...projectRoutes(), { method: "GET", match: /\/projects\/3\/issues\/12$/, respond: { json: issue() } }],
    });
    h.seedConnection();
    const result = await h.manager.searchGitLabIssues({
      connectionId: "c1",
      projectId: 3,
      ref: "group/sub/project#12",
    });
    expect(result.issues).toHaveLength(1);
    expect(h.stub.calls.some((call) => call.url.includes("/issues?"))).toBe(false);
    await expect(
      h.manager.searchGitLabIssues({ connectionId: "c1", projectId: 3, ref: "other/project#12" }),
    ).resolves.toMatchObject({ issues: [], partial: false });

    const outside = createHarness({
      connection: makeConnection({ projectFilters: ["other"] }),
      routes: projectRoutes(),
    });
    outside.seedConnection();
    await expect(outside.manager.getGitLabIssueDetail({ connectionId: "c1", projectId: 3, iid: 12 })).rejects.toThrow(
      /outside this connection's configured project scope/,
    );
  });

  it("parses self-managed Work Items URLs with their relative URL prefix", async () => {
    const h = createHarness({
      connection: makeConnection({ hostUrl: `${HOST}/gitlab` }),
      routes: [
        { method: "GET", match: /\/projects\/3$/, respond: { json: fixture("project") } },
        {
          method: "GET",
          match: /\/projects\/3\/issues\/12$/,
          respond: { json: issue({ web_url: `${HOST}/gitlab/group/sub/project/-/work_items/12` }) },
        },
      ],
    });
    h.seedConnection();
    const found = await h.manager.searchGitLabIssues({
      connectionId: "c1",
      projectId: 3,
      ref: `${HOST}/gitlab/group/sub/project/-/work_items/12`,
    });
    expect(found.issues).toHaveLength(1);
    await expect(
      h.manager.searchGitLabIssues({
        connectionId: "c1",
        projectId: 3,
        ref: `${HOST}/other/group/sub/project/-/work_items/12`,
      }),
    ).resolves.toMatchObject({ issues: [], partial: false });
  });

  it("allows read-only/Guest project selection and blocks archived writes", async () => {
    const project = { ...fixture<any>("project"), permissions: { project_access: { access_level: 10 } } };
    const h = createHarness({
      routes: [
        {
          method: "GET",
          match: /\/projects\?/,
          respond: {
            json: [project, { ...project, id: 4, path_with_namespace: "group/sub/archived", archived: true }],
          },
        },
        { method: "GET", match: /\/projects\/3$/, respond: { json: project } },
        {
          method: "GET",
          match: /\/projects\/4$/,
          respond: { json: { ...project, id: 4, path_with_namespace: "group/sub/archived", archived: true } },
        },
        {
          method: "POST",
          match: /\/projects\/3\/issues$/,
          respond: {
            json: issue({ iid: 13, id: 902, web_url: "https://gitlab.example.com/group/sub/project/-/issues/13" }),
          },
        },
      ],
    });
    h.seedConnection();
    const projects = await h.manager.listGitLabIssueProjects({ connectionId: "c1" });
    expect(projects.projects).toHaveLength(2);
    expect(projects.projects.map((item) => item.canWrite)).toEqual([true, false]);
    await expect(h.manager.createGitLabIssue({ connectionId: "c1", projectId: 4, title: "New" })).rejects.toThrow(
      /permission to change issues/,
    );
    await expect(
      h.manager.createGitLabIssue({ connectionId: "c1", projectId: 3, title: "New" }),
    ).resolves.toMatchObject({ issue: { iid: 13 } });
  });

  it("validates note ownership and returns a posted note without a second detail request", async () => {
    const note = {
      id: 33,
      noteable_type: "Issue",
      noteable_id: 901,
      body: "Thanks",
      created_at: updatedAt,
      author: { username: "jane.doe" },
      system: false,
      internal: false,
    };
    const h = createHarness({
      routes: [
        ...projectRoutes(),
        { method: "GET", match: /\/projects\/3\/issues\/12$/, respond: { json: issue() } },
        { method: "POST", match: /\/projects\/3\/issues\/12\/notes$/, respond: { json: note } },
      ],
    });
    h.seedConnection();
    const result = await h.manager.commentGitLabIssue({ connectionId: "c1", projectId: 3, iid: 12, body: "Thanks" });
    expect(result).toMatchObject({ issue: { iid: 12 }, note: { id: 33, body: "Thanks" } });
    expect(h.stub.calls.filter((call) => call.method === "GET" && call.url.includes("/issues/12"))).toHaveLength(1);

    const wrongNote = createHarness({
      routes: [
        ...projectRoutes(),
        { method: "GET", match: /\/projects\/3\/issues\/12$/, respond: { json: issue() } },
        {
          method: "GET",
          match: /\/projects\/3\/issues\/12\/notes/,
          respond: { json: [{ ...note, noteable_id: 902 }] },
        },
      ],
    });
    wrongNote.seedConnection();
    await expect(wrongNote.manager.getGitLabIssueDetail({ connectionId: "c1", projectId: 3, iid: 12 })).rejects.toThrow(
      /outside the selected issue/,
    );
  });

  it.each([
    ["/-/project/3", "/-/project/4"],
    ["/group/sub/project", "/group/sub/other"],
  ])("validates and encodes an attachment link for %s", async (projectRoute, otherRoute) => {
    const secret = "0123456789abcdef0123456789abcdef";
    const resultPath = `/uploads/${secret}/read%20%231%20%28x%29.txt`;
    const input = {
      connectionId: "c1",
      projectId: 3,
      iid: 12,
      expectedUpdatedAt: updatedAt,
      fileName: "read #1 (x).txt",
      mediaType: "text/plain",
      dataBase64: "QUJD",
    };
    const h = createHarness({
      routes: [
        ...projectRoutes(),
        { method: "GET", match: /\/projects\/3\/issues\/12$/, respond: { json: issue() } },
        {
          method: "POST",
          match: /\/projects\/3\/uploads$/,
          respond: {
            json: {
              url: resultPath,
              full_path: `${projectRoute}/uploads/${secret}/read #1 (x).txt`,
              markdown: "ignored server Markdown",
            },
          },
        },
      ],
    });
    h.seedConnection();
    const uploaded = await h.manager.uploadGitLabIssueAttachment(input);
    expect(uploaded.url).toBe(`${HOST}${projectRoute}/uploads/${secret}/read%20%231%20%28x%29.txt`);
    expect(uploaded.markdown).toBe(`[read #1 \\(x\\).txt](${uploaded.url})`);
    expect(h.stub.calls.at(-1)?.method).toBe("POST");

    const wrongProject = createHarness({
      routes: [
        ...projectRoutes(),
        { method: "GET", match: /\/projects\/3\/issues\/12$/, respond: { json: issue() } },
        {
          method: "POST",
          match: /\/projects\/3\/uploads$/,
          respond: {
            json: {
              url: resultPath,
              full_path: `${otherRoute}/uploads/${secret}/read #1 (x).txt`,
              markdown: "wrong-project",
            },
          },
        },
      ],
    });
    wrongProject.seedConnection();
    await expect(wrongProject.manager.uploadGitLabIssueAttachment(input)).rejects.toThrow(/may have accepted/);
  });

  it("revalidates the selected issue before quickfix checkout", async () => {
    const h = createHarness({
      routes: [
        ...projectRoutes(),
        {
          method: "GET",
          match: /\/projects\/3\/issues\/12$/,
          respond: { json: issue({ updated_at: "2026-12-10T12:01:00.000Z" }) },
        },
      ],
    });
    h.seedConnection();
    await expect(
      h.manager.openQuickFixWorkspace({
        state: { workspaces: [] },
        connectionId: "c1",
        projectId: 3,
        baseBranch: "main",
        newBranchName: "issue-12",
        callerProfileId: "p1",
        gitLabIssueRef: { connectionId: "c1", projectId: 3, iid: 12, expectedUpdatedAt: updatedAt },
      }),
    ).rejects.toThrow(/changed after you selected it/);
    expect(h.exec).not.toHaveBeenCalled();
  });
});

describe("GitLab metadata and overlapping refreshes", () => {
  it("shares project and identity reads only within one host and credential, then retries failures", async () => {
    const h = createHarness({ connection: makeConnection({ currentUserId: "", currentUserLogin: "" }) });
    const manager = h.manager as any;
    const project = vi.spyOn(manager.gl, "getProject").mockResolvedValue({ id: 3 });
    const user = vi.spyOn(manager.gl, "getCurrentUser").mockResolvedValue({ id: 42, username: "jane" });
    const read = (token: string, hostUrl = HOST) => {
      const conn = { ...h.connection, hostUrl };
      return Promise.all([manager.getProjectCached(conn, token, 3), manager.currentIdentity(conn, token)]);
    };
    await Promise.all([read(TOKEN), read(TOKEN)]);
    await read(TOKEN);
    expect(project).toHaveBeenCalledTimes(1);
    expect(user).toHaveBeenCalledTimes(1);
    await read("rotated");
    await read("rotated", "https://other.example.com");
    expect(project).toHaveBeenCalledTimes(3);
    expect(user).toHaveBeenCalledTimes(3);
    project.mockRejectedValueOnce(new Error("offline"));
    user.mockRejectedValueOnce(new Error("offline"));
    await expect(read("retry")).rejects.toThrow("offline");
    await read("retry");
    expect(project).toHaveBeenCalledTimes(5);
    expect(user).toHaveBeenCalledTimes(5);
  });

  it("only publishes the latest detail when two forced reads finish out of order", async () => {
    const h = createHarness();
    h.seedConnection();
    const api = (h.manager as any).gl;
    let release!: (_value: Record<string, unknown>) => void;
    const delayed = new Promise<Record<string, unknown>>((resolve) => (release = resolve));
    vi.spyOn(api, "getMergeRequest").mockReturnValueOnce(delayed);
    const first = h.manager.ensurePullRequestDetail(KEY, { force: true });
    const latest = await h.manager.ensurePullRequestDetail(KEY, { force: true });
    release({ ...fixture("merge-request"), title: "Outdated" });
    await first;
    expect(h.manager.getSnapshot().pullRequests[KEY]).toMatchObject({
      pullRequest: { title: latest.pullRequest.title },
    });
    expect(h.bridge?.syncPullRequest).toHaveBeenCalledTimes(1);
  });

  it("does not restore invalidated merge request data when a poll finishes late", async () => {
    const h = createHarness();
    const manager = h.manager as any;
    const original = manager.loadExtras.bind(manager);
    vi.spyOn(manager, "loadExtras").mockImplementationOnce(async (...args) => {
      const extras = await original(...args);
      manager.invalidate(KEY);
      return extras;
    });
    await h.sync();
    expect(manager.loadExtras).toHaveBeenCalled();
    expect(manager.hydration.has(KEY)).toBe(false);
    await h.sync();
    expect(manager.hydration.has(KEY)).toBe(true);
  });
});
