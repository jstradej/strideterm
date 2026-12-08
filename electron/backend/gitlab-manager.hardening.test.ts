import { describe, expect, it, vi } from "vitest";
import {
  HEAD,
  HOST,
  TOKEN,
  createHarness,
  fixture,
  makeConnection,
  mrRoutes,
} from "../../test/helpers/gitlab-manager-harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const KEY = "c1:3:12";
const unknownCaps = {
  requestChanges: "unknown",
  autoMergeParam: "auto_merge",
  cancelAutoMerge: "legacy",
  approvalState: "unknown",
};

describe("capability probing is remembered and persisted", () => {
  const approvalState = {
    method: "GET" as const,
    match: /\/merge_requests\/12\/approval_state/,
    respond: { json: fixture("approval-state") },
  };
  const noDrafts = { method: "GET" as const, match: /\/merge_requests\/12\/draft_notes/, respond: { json: [] } };
  const bulk = { method: "POST" as const, match: /\/draft_notes\/bulk_publish$/, respond: { status: 204 } };

  it("a successful probe turns approvalState and requestChanges to yes, reports them once, and request changes then works", async () => {
    const onCapabilitiesProbed = vi.fn();
    const h = createHarness({
      connection: makeConnection({ capabilities: unknownCaps }),
      routes: [approvalState, noDrafts, bulk, ...mrRoutes()],
      onCapabilitiesProbed,
    });
    h.seedConnection();
    // Before the probe a request-changes decision is refused (plan unknown).
    await expect(
      h.manager.setReviewDecision({ prKey: KEY, decision: "request_changes", expectedSha: HEAD }),
    ).rejects.toThrow(/Premium/);

    const detail = await h.manager.ensurePullRequestDetail(KEY);
    expect(detail.capabilities).toMatchObject({ approvalState: "yes", requestChanges: "yes" });
    expect(onCapabilitiesProbed).toHaveBeenCalledTimes(1);
    expect(onCapabilitiesProbed).toHaveBeenCalledWith(
      "c1",
      expect.objectContaining({ approvalState: "yes", requestChanges: "yes" }),
    );

    await h.manager.ensurePullRequestDetail(KEY, { force: true });
    expect(onCapabilitiesProbed).toHaveBeenCalledTimes(1); // not probed again
    await h.manager.setReviewDecision({ prKey: KEY, decision: "request_changes", expectedSha: HEAD });
    expect(h.stub.callsTo(/bulk_publish$/, "POST")[0].body).toEqual({ reviewer_state: "requested_changes" });
  });

  it("a 404 on approval_state is cached as 'no' and never probed again", async () => {
    const onCapabilitiesProbed = vi.fn();
    const h = createHarness({
      connection: makeConnection({ capabilities: unknownCaps }),
      routes: [
        {
          method: "GET",
          match: /\/merge_requests\/12\/approval_state/,
          respond: { status: 404, json: { message: "404 Not Found" } },
        },
        ...mrRoutes(),
      ],
      onCapabilitiesProbed,
    });
    h.seedConnection();
    const detail = await h.manager.ensurePullRequestDetail(KEY);
    expect(detail.capabilities).toMatchObject({ approvalState: "no", requestChanges: "unknown" });
    await h.manager.ensurePullRequestDetail(KEY, { force: true });
    await h.manager.ensurePullRequestDetail(KEY, { force: true });
    expect(h.stub.callsTo(/approval_state/)).toHaveLength(1);
    expect(onCapabilitiesProbed).toHaveBeenCalledTimes(1);
  });

  it("a failing persistence callback or probe never fails the detail load", async () => {
    const h = createHarness({
      connection: makeConnection({ capabilities: unknownCaps }),
      routes: [approvalState, ...mrRoutes()],
      onCapabilitiesProbed: () => {
        throw new Error("disk full");
      },
    });
    h.seedConnection();
    await expect(h.manager.ensurePullRequestDetail(KEY)).resolves.toMatchObject({
      capabilities: { approvalState: "yes" },
    });
    const flaky = createHarness({
      connection: makeConnection({ capabilities: unknownCaps }),
      routes: [
        { method: "GET", match: /approval_state/, respond: { status: 500, json: { message: "boom" } } },
        ...mrRoutes(),
      ],
    });
    flaky.seedConnection();
    await expect(flaky.manager.ensurePullRequestDetail(KEY)).resolves.toMatchObject({
      capabilities: { approvalState: "unknown" },
    });
  });
});

describe("verifyConnection: classic token on a recent server", () => {
  const routes = (version: string, granular: boolean) => [
    { method: "GET" as const, match: /\/api\/v4\/user$/, respond: { json: fixture("user") } },
    {
      method: "GET" as const,
      match: /\/personal_access_tokens\/self$/,
      respond: { json: { ...fixture<any>("token-self"), granular } },
    },
    {
      method: "GET" as const,
      match: /\/api\/v4\/metadata$/,
      respond: { json: { ...fixture<any>("metadata"), version } },
    },
  ];
  const verify = (version: string, granular: boolean) =>
    createHarness({ routes: routes(version, granular) }).manager.verifyConnection({
      id: "c1",
      hostUrl: HOST,
      pat: TOKEN,
    });

  it("warns softly on a recent server and stays quiet otherwise", async () => {
    expect((await verify("19.2.0-ee", false)).warnings.join(" ")).toMatch(/fine-grained/);
    expect((await verify("19.2.0-ee", true)).warnings).toEqual([]);
    expect((await verify("18.1.1-ee", false)).warnings).toEqual([]);
  });
});

describe("approve wording and the not-yet-computed version", () => {
  const approve = (status: number) => ({
    method: "POST" as const,
    match: /\/merge_requests\/12\/approve$/,
    respond: { status, json: { message: `${status}` } },
  });

  it("does not claim 'you are the author' for a rejected token", async () => {
    const h = createHarness({ routes: [approve(401), ...mrRoutes()] });
    h.seedConnection();
    const error = await h.manager
      .setReviewDecision({ prKey: KEY, decision: "approve", expectedSha: HEAD })
      .catch((e) => e);
    expect(error.message).toMatch(/token may be invalid or expired, or GitLab does not allow/);
    const forbidden = createHarness({ routes: [approve(403), ...mrRoutes()] });
    forbidden.seedConnection();
    const denied = await forbidden.manager
      .setReviewDecision({ prKey: KEY, decision: "approve", expectedSha: HEAD })
      .catch((e) => e);
    expect(denied.message).toMatch(/not allowed to approve/);
    expect(denied.message).not.toMatch(/author/);
  });

  const behind = () => ({ ...fixture<any>("merge-request"), sha: "f".repeat(40) }); // versions[0] is still HEAD
  const pick = { oldPath: "src/a.ts", newPath: "src/a.ts", side: "right" as const, newLine: 2 };
  const versionRoutes = [
    {
      method: "GET" as const,
      match: /\/merge_requests\/12\/versions\/110$/,
      respond: { json: { ...fixture<any[]>("versions")[0], diffs: fixture("diffs") } },
    },
  ];

  it("refuses to anchor while versions[0] is older than the MR's head", async () => {
    const h = createHarness({
      routes: [
        ...versionRoutes,
        { method: "GET", match: /\/merge_requests\/12(\?|$)/, respond: { json: behind() } },
        ...mrRoutes(),
      ],
    });
    h.seedConnection();
    expect(await h.manager.resolveInlineAnchor(KEY, pick)).toMatchObject({ ok: false });
    await expect(
      h.manager.addPullRequestComment({ kind: "inline", prKey: KEY, body: "x", anchor: pick }),
    ).rejects.toThrow(/still preparing the diff/);
    expect(h.stub.callsTo(/discussions$/, "POST")).toHaveLength(0);
  });

  it("anchors an agent's filePath:lineNumber to the newest version once the version caught up", async () => {
    const h = createHarness({ routes: [...versionRoutes, ...mrRoutes()] });
    h.seedConnection();
    const result: any = await h.manager.resolveAgentDraftAnchor(KEY, { filePath: "src/a.ts", lineNumber: 2 });
    expect(result).toMatchObject({
      ok: true,
      anchor: { provider: "gitlab", headSha: HEAD, newPath: "src/a.ts", newLine: 2, side: "right" },
    });
    expect(await h.manager.resolveAgentDraftAnchor(KEY, { filePath: "src/a.ts", lineNumber: 500 })).toMatchObject({
      ok: false,
    });
  });
});

describe("a cut inbox list is surfaced on the connection snapshot", () => {
  it("sets partial / partialReason when a list stops at the page cap and clears them on the next full poll", async () => {
    const h = createHarness();
    h.stub.prepend({
      method: "GET",
      match: /\/merge_requests\?.*scope=created_by_me/,
      respond: {
        headers: { link: '<https://evil.example.com/next>; rel="next"' },
        json: [fixture<any[]>("merge-request-list")[0]],
      },
    });
    const cut: any = await h.sync();
    expect(cut.connections[0]).toMatchObject({ partial: true });
    expect(cut.connections[0].partialReason).toMatch(/created by you/);
    const full = createHarness();
    const ok: any = await full.sync();
    expect(ok.connections[0]).toMatchObject({ partial: false, partialReason: "" });
  });
});

describe("getPullRequestStatus (closed-MR cleanup)", () => {
  it("reads only the merge request itself, maps opened to active, and has no detail side effects", async () => {
    const h = createHarness();
    h.seedConnection();
    const status = await h.manager.getPullRequestStatus(KEY);
    expect(status).toEqual({ status: "active", lastMergeSourceCommitId: HEAD });
    expect(h.stub.calls.map((c) => `${c.method} ${c.url.replace(/^.*\/api\/v4/, "")}`)).toEqual([
      "GET /projects/3/merge_requests/12",
    ]);
    expect((h.manager as any).openedDetails.size).toBe(0);
  });

  it("reports merged, maps 404 to not-found, rethrows other errors, and refuses another profile", async () => {
    const merged = createHarness({
      routes: [
        {
          method: "GET",
          match: /\/projects\/3\/merge_requests\/12$/,
          respond: { json: { ...fixture<any>("merge-request"), state: "merged" } },
        },
      ],
    });
    merged.seedConnection();
    await expect(merged.manager.getPullRequestStatus(KEY)).resolves.toMatchObject({ status: "merged" });
    await expect(merged.manager.getPullRequestStatus(KEY, { callerProfileId: "other" })).rejects.toThrow();

    const gone = createHarness({
      routes: [{ method: "GET", match: /\/projects\/3\/merge_requests\/12$/, respond: { status: 404, json: {} } }],
    });
    gone.seedConnection();
    await expect(gone.manager.getPullRequestStatus(KEY)).resolves.toMatchObject({ status: "not-found" });

    const broken = createHarness({
      routes: [{ method: "GET", match: /\/projects\/3\/merge_requests\/12$/, respond: { status: 500, json: {} } }],
    });
    broken.seedConnection();
    await expect(broken.manager.getPullRequestStatus(KEY)).rejects.toBeTruthy();
  });
});

describe("listing projects for Quick Fix and Jira preview", () => {
  const project = (extra: Record<string, unknown> = {}) => ({
    ...fixture<any>("project"),
    permissions: { project_access: { access_level: 40 } },
    ...extra,
  });

  it("a search by full path asks for namespace matching and resolves the project directly", async () => {
    const h = createHarness({
      routes: [
        { method: "GET", match: /\/api\/v4\/projects\/group%2Fsub%2Fproject$/, respond: { json: project() } },
        { method: "GET", match: /\/api\/v4\/projects\?/, respond: { json: [] } },
      ],
    });
    h.seedConnection();
    const page = await h.manager.listQuickFixRepositoryPage("c1", "group/sub/project");
    expect(h.stub.callsTo(/\/api\/v4\/projects\?/)[0].url).toContain("search_namespaces=true");
    expect(page.repositories.map((r) => r.fullName)).toEqual(["group/sub/project"]);
    expect(page.partial).toBe(false);
    // A plain name search does not use either.
    h.stub.calls.length = 0;
    await h.manager.listQuickFixRepositoryPage("c1", "proj");
    expect(h.stub.callsTo(/\/api\/v4\/projects\?/)[0].url).not.toContain("search_namespaces");
    expect(h.stub.callsTo(/\/api\/v4\/projects\/group/)).toHaveLength(0);
  });

  it("a directly resolved project the user cannot push to is not offered", async () => {
    const h = createHarness({
      routes: [
        {
          method: "GET",
          match: /\/api\/v4\/projects\/group%2Fsub%2Fproject$/,
          respond: { json: project({ permissions: { project_access: { access_level: 20 } } }) },
        },
        { method: "GET", match: /\/api\/v4\/projects\?/, respond: { json: [] } },
      ],
    });
    h.seedConnection();
    expect((await h.manager.listQuickFixRepositoryPage("c1", "group/sub/project")).repositories).toEqual([]);
  });

  it("reports a cut list as partial instead of dropping the fact", async () => {
    const h = createHarness({
      routes: [
        {
          method: "GET",
          match: /\/api\/v4\/projects\?/,
          respond: (call: any) => {
            const page = Number(new URL(call.url).searchParams.get("page") || 1);
            return { json: [project({ id: 100 + page })], headers: { "x-next-page": String(page + 1) } };
          },
        },
      ],
    });
    h.seedConnection();
    const page = await h.manager.listQuickFixRepositoryPage("c1", "");
    expect(page.partial).toBe(true);
    expect(page.repositories.length).toBeGreaterThan(0);
  });
});

describe("openReviewWorkspace refuses another profile before fetching anything", () => {
  it("makes no request for a caller outside the connection's profile", async () => {
    const h = createHarness();
    h.seedConnection();
    await expect(
      h.manager.openReviewWorkspace({ state: { workspaces: [] } as never, prKey: KEY, callerProfileId: "other" }),
    ).rejects.toThrow(/Cross-profile refused/);
    expect(h.stub.calls).toHaveLength(0);
  });
});
