import { gitLabIssueUploads } from "./gitlab-issue-attachments.js";
import { gitLabIssueAttachmentMaxBytes } from "../shared/gitlab-issues.js";
import { describe, expect, it } from "vitest";
import { createProviderFetchStub, loadGitLabFixture } from "../../test/helpers/provider-fetch-stub.js";
import {
  GitLabRequestError,
  classifyGitLabStatus,
  createGitLabApi,
  isUnderApiBase,
  type GitLabAuditEntry,
} from "./gitlab-api.js";

const API = "https://gitlab.example.com/api/v4";
const conn = { id: "conn-1", apiBaseUrl: API };
const TOKEN = "glpat-SECRET-TOKEN-VALUE";

function setup(opts: { maxRateLimitWaitMs?: number; defaultMaxPages?: number } = {}) {
  const stub = createProviderFetchStub();
  const audit: GitLabAuditEntry[] = [];
  const sleeps: number[] = [];
  let clock = 1_000_000;
  const api = createGitLabApi(stub.fetch, {
    auditLogger: (entry) => audit.push(entry),
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    ...opts,
  });
  return { stub, api, audit, sleeps, advance: (ms: number) => (clock += ms) };
}

const pageOf = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i }));

describe("gitlab-api transport", () => {
  it("asks GitLab for a merge base in the source project using repeated refs", async () => {
    const { stub, api } = setup();
    stub.on({ match: /repository\/merge_base/, respond: { json: { id: "a".repeat(40) } } });
    const result = await api.getRepositoryMergeBase(conn, TOKEN, 55, ["b".repeat(40), "c".repeat(40)]);
    expect(result.id).toBe("a".repeat(40));
    expect(stub.calls[0].url).toContain("/projects/55/repository/merge_base?");
    expect(new URL(stub.calls[0].url).searchParams.getAll("refs[]")).toEqual(["b".repeat(40), "c".repeat(40)]);
  });

  it("authenticates with PRIVATE-TOKEN only and builds the URL from the derived API base", async () => {
    const { stub, api } = setup();
    stub.on({ match: /\/user$/, respond: { json: loadGitLabFixture("user") } });
    const user = await api.getCurrentUser(conn, TOKEN);
    expect(user.username).toBe("jane.doe");
    expect(stub.calls[0].url).toBe(`${API}/user`);
    expect(stub.calls[0].headers["private-token"]).toBe(TOKEN);
    expect(stub.calls[0].headers.authorization).toBeUndefined();
    expect(stub.calls[0].redirect).toBe("manual");
  });

  it("keeps the relative-URL prefix and encodes a project path as one segment", async () => {
    const { stub, api } = setup();
    stub.on({ match: /.*/, respond: { json: loadGitLabFixture("project") } });
    const rel = { id: "c", apiBaseUrl: "https://host.example/gitlab/api/v4" };
    await api.getProject(rel, TOKEN, "group/sub/my.project");
    await api.getProject(rel, TOKEN, 3);
    await api.getProject(rel, TOKEN, "/group/sub/p/");
    expect(stub.calls.map((c) => c.url)).toEqual([
      "https://host.example/gitlab/api/v4/projects/group%2Fsub%2Fmy.project",
      "https://host.example/gitlab/api/v4/projects/3",
      "https://host.example/gitlab/api/v4/projects/group%2Fsub%2Fp",
    ]);
  });

  it("rejects non-numeric ids before any request (no path injection)", async () => {
    const { stub, api } = setup();
    await expect(api.getMergeRequest(conn, TOKEN, 3, "1/../../x" as unknown as number)).rejects.toThrow(TypeError);
    await expect(api.getJob(conn, TOKEN, -1, 2)).rejects.toThrow(TypeError);
    expect(stub.calls).toHaveLength(0);
  });

  it("refuses to run without a token or without an API URL", async () => {
    const { api } = setup();
    await expect(api.getCurrentUser(conn, "")).rejects.toMatchObject({ kind: "auth" });
    await expect(api.getCurrentUser({ id: "x", apiBaseUrl: "" }, TOKEN)).rejects.toThrow(/no API URL/);
  });

  it("encodes the discussion id and builds the documented list query", async () => {
    const { stub, api } = setup();
    stub.on({ match: /merge_requests\?/, respond: { json: [] } });
    stub.on({ match: /discussions\/.+/, respond: { json: {} } });
    await api.listMergeRequests(conn, TOKEN, { scope: "created_by_me" });
    await api.listMergeRequests(conn, TOKEN, { reviewerId: 42 });
    await api.setDiscussionResolved(conn, TOKEN, 3, 12, "ab/cd", true);
    const [created, reviewer, resolve] = stub.calls;
    const q = (url: string) => Object.fromEntries(new URL(url).searchParams);
    expect(q(created.url)).toEqual({
      scope: "created_by_me",
      state: "opened",
      order_by: "updated_at",
      sort: "desc",
      per_page: "100",
    });
    expect(q(reviewer.url)).toMatchObject({ scope: "all", reviewer_id: "42", state: "opened", per_page: "100" });
    expect(created.url).not.toContain("updated_after");
    expect(resolve.url).toBe(`${API}/projects/3/merge_requests/12/discussions/ab%2Fcd`);
    expect(resolve.method).toBe("PUT");
    expect(resolve.body).toEqual({ resolved: true });
  });

  it("searches merge requests with an explicit state and page size", async () => {
    const { stub, api } = setup();
    stub.on({ match: /merge_requests\?/, respond: { json: [], headers: { "x-next-page": "4" } } });
    const result = await api.listMergeRequests(conn, TOKEN, {
      scope: "all",
      state: "merged",
      search: "release candidate",
      in: "title",
      page: 3,
      perPage: 30,
      maxPages: 1,
    });
    const query = new URL(stub.calls[0].url).searchParams;
    expect(query.get("scope")).toBe("all");
    expect(query.get("state")).toBe("merged");
    expect(query.get("search")).toBe("release candidate");
    expect(query.get("in")).toBe("title");
    expect(query.get("page")).toBe("3");
    expect(query.get("per_page")).toBe("30");
    expect(result).toMatchObject({ partial: true, nextPage: 4 });
  });

  it("maps supported global MR search facets to GitLab's query parameters", async () => {
    const { stub, api } = setup();
    stub.on({ match: /merge_requests\?/, respond: { json: [] } });
    await api.listMergeRequests(conn, TOKEN, {
      scope: "all",
      state: "opened",
      search: "release",
      in: "title",
      authorUsername: "jdoe",
      labels: "needs review",
      sourceBranch: "feature/export",
      targetBranch: "main",
      wip: "no",
      maxPages: 1,
    });
    const query = new URL(stub.calls[0].url).searchParams;
    expect(query.get("author_username")).toBe("jdoe");
    expect(query.get("labels")).toBe("needs review");
    expect(query.get("source_branch")).toBe("feature/export");
    expect(query.get("target_branch")).toBe("main");
    expect(query.get("wip")).toBe("no");
  });

  it("uploads a Markdown file as multipart without overriding the generated content type", async () => {
    const { stub, api } = setup();
    stub.on({
      method: "POST",
      match: /\/projects\/55\/uploads$/,
      respond: { json: { url: "/uploads/secret/file.png" } },
    });
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    await api.uploadProjectMarkdownFile(conn, TOKEN, 55, "screen #1.png", "image/png", bytes);
    expect(stub.calls[0]).toMatchObject({
      url: `${API}/projects/55/uploads`,
      method: "POST",
      headers: { "private-token": TOKEN },
    });
    expect(stub.calls[0]!.headers["content-type"]).toBeUndefined();
  });

  it("downloads a referenced Markdown upload through the issue's own API project", async () => {
    const { stub, api } = setup();
    const secret = "a".repeat(32);
    const references = [
      `![screen](/uploads/${secret}/screen%20%231.png)`,
      `https://gitlab.example.com/-/project/55/uploads/${secret}/screen%20%231.png`,
      `https://gitlab.example.com/-/project/99/uploads/${secret}/secret.png`,
      `https://external.example/-/project/55/uploads/${secret}/secret.png`,
      `[escape](/uploads/${secret}/%2E%2E%2Fsecret)`,
    ].join("\n");
    const uploads = gitLabIssueUploads(references, "https://gitlab.example.com", 55, "acme/project");
    expect(uploads).toEqual([{ secret, fileName: "screen #1.png" }]);
    stub.on({
      match: /projects\/55\/uploads\//,
      respond: { body: "data", headers: { "content-type": "text/plain; charset=utf-8" } },
    });
    const asset = await api.downloadProjectMarkdownFile(conn, TOKEN, 55, uploads[0]);
    expect(asset).toEqual({ bytes: Buffer.from("data"), contentType: "text/plain" });
    expect(stub.calls).toMatchObject([
      {
        url: `${API}/projects/55/uploads/${secret}/screen%20%231.png`,
        redirect: "manual",
        headers: { "private-token": TOKEN },
      },
    ]);
  });

  it("refuses attachment redirects, unsafe filenames and oversized streams", async () => {
    const { stub, api } = setup();
    const secret = "a".repeat(32);
    stub.on({
      match: /\/redirect$/,
      respond: { status: 302, headers: { location: "https://external.example/attachment" } },
    });
    stub.on({
      match: /\/large$/,
      respond: { body: new Uint8Array(gitLabIssueAttachmentMaxBytes + 1) },
    });
    await expect(api.downloadProjectMarkdownFile(conn, TOKEN, 55, { secret, fileName: "redirect" })).rejects.toThrow(
      "unavailable",
    );
    await expect(api.downloadProjectMarkdownFile(conn, TOKEN, 55, { secret, fileName: "../escape" })).rejects.toThrow(
      "invalid",
    );
    await expect(api.downloadProjectMarkdownFile(conn, TOKEN, 55, { secret, fileName: "large" })).rejects.toThrow(
      "size limit",
    );
    expect(stub.calls).toHaveLength(2);
  });

  it("scopes issue reads and writes to a numeric project, encodes filters, and orders bounded notes", async () => {
    const { stub, api } = setup();
    stub.on({ match: /projects\/55\/issues\/12\/notes/, respond: { json: { id: 8, body: "note" } } });
    stub.on({ match: /projects\/55\/issues\/12$/, respond: { json: { id: 901, iid: 12, project_id: 55 } } });
    stub.on({ match: /projects\/55\/issues\?/, respond: { json: [] } });
    stub.on({ match: /projects\/55\/members\/all/, respond: { json: [] } });
    await api.listProjectIssues(conn, TOKEN, 55, {
      search: "login",
      labels: ["bug", "needs review"],
      updatedAfter: "2026-01-01T00:00:00Z",
      maxPages: 1,
    });
    await api.getProjectIssue(conn, TOKEN, 55, 12);
    await api.listIssueNotes(conn, TOKEN, 55, 12, { sort: "desc", maxPages: 1 });
    await api.createIssueNote(conn, TOKEN, 55, 12, { body: "note", internal: true });
    await api.listProjectMembers(conn, TOKEN, 55, { search: "jane", maxPages: 1 });
    const query = new URL(stub.calls[0].url).searchParams;
    expect(stub.calls[0].url).toContain("/projects/55/issues?");
    expect(query.get("labels")).toBe("bug,needs review");
    expect(query.get("labels[]")).toBeNull();
    expect(query.get("updated_after")).toBe("2026-01-01T00:00:00Z");
    expect(stub.calls[1].url).toBe(`${API}/projects/55/issues/12`);
    expect(new URL(stub.calls[2].url).searchParams.get("sort")).toBe("desc");
    expect(stub.calls[3].method).toBe("POST");
    expect(stub.calls[3].body).toEqual({ body: "note", internal: true });
    expect(stub.calls[4].url).toContain("/projects/55/members/all?");
  });
});

describe("gitlab-api pagination", () => {
  it("follows x-next-page until it is empty", async () => {
    const { stub, api } = setup();
    stub.on({
      match: /page=2/,
      respond: { json: pageOf(100), headers: { "x-next-page": "3" } },
    });
    stub.on({ match: /page=3/, respond: { json: pageOf(5), headers: { "x-next-page": "" } } });
    stub.on({ match: /.*/, respond: { json: pageOf(100), headers: { "x-next-page": "2" } } });
    const result = await api.requestAllPages(conn, TOKEN, "/merge_requests");
    expect(result.items).toHaveLength(205);
    expect(result).toMatchObject({ partial: false, pages: 3 });
    expect(result.nextPage).toBeUndefined();
  });

  it("falls back to Link rel=next on the same origin and prefix", async () => {
    const { stub, api } = setup();
    const next = `${API}/merge_requests?per_page=100&page=2`;
    stub.on({ match: /page=2/, respond: { json: pageOf(1) } });
    stub.on({
      match: /.*/,
      respond: { json: pageOf(2), headers: { link: `<${next}>; rel="next", <${API}/x>; rel="last"` } },
    });
    const result = await api.requestAllPages(conn, TOKEN, "/merge_requests");
    expect(result.items).toHaveLength(3);
    expect(stub.calls[1].url).toBe(next);
    expect(result.nextPage).toBeUndefined();

    const firstPage = await api.requestAllPages(conn, TOKEN, "/merge_requests", { maxPages: 1 });
    expect(firstPage).toMatchObject({ partial: true, pages: 1, nextPage: 2 });
  });

  it("stops at a Link to another origin or outside the API prefix and never requests it", async () => {
    for (const evil of [
      "https://evil.example/api/v4/merge_requests?page=2",
      "https://gitlab.example.com/other/api/v4/x?page=2",
      "https://gitlab.example.com/api/v4evil/x",
    ]) {
      const { stub, api } = setup();
      stub.on({ match: /.*/, respond: { json: pageOf(2), headers: { link: `<${evil}>; rel="next"` } } });
      const result = await api.requestAllPages(conn, TOKEN, "/merge_requests");
      expect(result).toMatchObject({ partial: true, pages: 1 });
      expect(stub.calls).toHaveLength(1);
    }
  });

  it("caps the page count and says the result is partial", async () => {
    const { stub, api } = setup();
    stub.on({
      match: /.*/,
      respond: (call) => {
        const page = Number(new URL(call.url).searchParams.get("page") || 1);
        return { json: pageOf(3), headers: { "x-next-page": String(page + 1) } };
      },
    });
    const result = await api.requestAllPages(conn, TOKEN, "/merge_requests", { maxPages: 2 });
    expect(result).toMatchObject({ partial: true, pages: 2 });
    expect(result.items).toHaveLength(6);
  });

  it("flags a repeated next page even when the response is empty", async () => {
    const { stub, api } = setup();
    stub.on({ match: /.*/, respond: { json: [], headers: { "x-next-page": "1" } } });
    const result = await api.requestAllPages(conn, TOKEN, "/merge_requests", { query: { page: 1 } });
    expect(result).toEqual({ items: [], pages: 1, partial: true });
  });
});

describe("gitlab-api rate limiting", () => {
  it("records the headers per connection", async () => {
    const { stub, api, advance } = setup();
    stub.on({
      match: /.*/,
      respond: {
        json: {},
        headers: { "ratelimit-limit": "2000", "ratelimit-remaining": "1999", "ratelimit-reset": "1700000000" },
      },
    });
    advance(0);
    await api.getCurrentUser(conn, TOKEN);
    expect(api.getRateLimitState(conn)).toMatchObject({ limit: 2000, remaining: 1999, resetAt: 1_700_000_000_000 });
    expect(api.getRateLimitState({ id: "other", apiBaseUrl: API })).toBeNull();
  });

  it("waits for Retry-After on a 429 read and retries once", async () => {
    const { stub, api, sleeps } = setup();
    let n = 0;
    stub.on({
      match: /\/user$/,
      respond: () =>
        n++ === 0
          ? { status: 429, json: { message: "Retry later" }, headers: { "retry-after": "2" } }
          : { json: { id: 1 } },
    });
    await expect(api.getCurrentUser(conn, TOKEN)).resolves.toEqual({ id: 1 });
    expect(sleeps).toEqual([2000]);
    expect(stub.calls).toHaveLength(2);
  });

  it("throws a rate-limit error at once when the wait is longer than the cap", async () => {
    const { stub, api, sleeps } = setup({ maxRateLimitWaitMs: 5000 });
    stub.on({ match: /.*/, respond: { status: 429, json: {}, headers: { "retry-after": "60" } } });
    const error = (await api.getCurrentUser(conn, TOKEN).catch((e) => e)) as GitLabRequestError;
    expect(error).toBeInstanceOf(GitLabRequestError);
    expect(error).toMatchObject({ kind: "rate-limit", status: 429, retryAfterMs: 60_000 });
    expect(error.message).toMatch(/try again in 60 s/);
    expect(sleeps).toEqual([]);
    // the block is remembered: the next call does not even reach the server
    stub.calls.length = 0;
    await expect(api.getCurrentUser(conn, TOKEN)).rejects.toMatchObject({ kind: "rate-limit" });
    expect(stub.calls).toHaveLength(0);
  });

  it("never replays a write after a 429", async () => {
    const { stub, api } = setup();
    stub.on({
      match: /\/retry$/,
      respond: { status: 429, json: { message: "3 per minute" }, headers: { "retry-after": "1" } },
    });
    await expect(api.retryJob(conn, TOKEN, 3, 9)).rejects.toMatchObject({ kind: "rate-limit" });
    expect(stub.calls).toHaveLength(1);
  });

  it("paces after remaining reaches zero until the reset, per connection", async () => {
    const { stub, api, sleeps, advance } = setup();
    const resetAt = Math.floor((1_000_000 + 3000) / 1000) * 1000 + 1000; // ms, in the near future
    stub.on({
      match: /.*/,
      respond: {
        json: {},
        headers: { "ratelimit-remaining": "0", "ratelimit-resettime": new Date(resetAt).toUTCString() },
      },
    });
    await api.getCurrentUser(conn, TOKEN);
    await api.getCurrentUser(conn, TOKEN);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThan(0);
    advance(0);
    // another connection is not slowed down
    await api.getCurrentUser({ id: "other", apiBaseUrl: API }, TOKEN);
    expect(sleeps).toHaveLength(1);
  });
});

describe("gitlab-api errors", () => {
  it.each([
    [401, "auth"],
    [403, "forbidden"],
    [404, "not-found"],
    [409, "conflict"],
    [500, "server"],
    [405, "unknown"],
    [422, "unknown"],
  ])("maps HTTP %i to kind %s with the server's message and request id", async (status, kind) => {
    const { stub, api } = setup();
    stub.on({
      match: /.*/,
      respond: { status, json: { message: "404 Project Not Found" }, headers: { "x-request-id": "req-1" } },
    });
    const error = (await api.getCurrentUser(conn, TOKEN).catch((e) => e)) as GitLabRequestError;
    expect(error).toBeInstanceOf(GitLabRequestError);
    expect(error).toMatchObject({ status, kind, requestId: "req-1", detail: "404 Project Not Found" });
    expect(error.message).toBe(`GitLab request failed (${status}): 404 Project Not Found`);
    expect(classifyGitLabStatus(status)).toBe(kind);
  });

  it("reads object, error/description and errors[] bodies", async () => {
    const { stub, api } = setup();
    const answer = (json: unknown) => stub.prepend({ match: /.*/, respond: { status: 400, json } });
    answer({ message: { title: ["is too long"], base: ["x"] } });
    await expect(api.getCurrentUser(conn, TOKEN)).rejects.toMatchObject({ detail: "title: is too long; base: x" });
    answer({ error: "insufficient_scope", error_description: "needs api" });
    await expect(api.getCurrentUser(conn, TOKEN)).rejects.toMatchObject({ detail: "insufficient_scope: needs api" });
    answer({ errors: ["a", "b"] });
    await expect(api.getCurrentUser(conn, TOKEN)).rejects.toMatchObject({ detail: "a; b" });
  });

  it("turns a failed fetch into a network error and a non-JSON 200 into an actionable one", async () => {
    const stub = createProviderFetchStub();
    const failing = createGitLabApi((async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }) as typeof fetch);
    await expect(failing.getCurrentUser(conn, TOKEN)).rejects.toMatchObject({ kind: "network", status: 0 });
    await expect(failing.getCurrentUser(conn, TOKEN)).rejects.toThrow(/ECONNREFUSED/);

    const html = createGitLabApi(stub.fetch);
    stub.on({ match: /.*/, respond: { body: "<html>Sign in</html>", headers: { "content-type": "text/html" } } });
    await expect(html.getCurrentUser(conn, TOKEN)).rejects.toThrow(/not JSON/);
  });

  it("never writes a response body, the token or a header into the audit entries", async () => {
    const { stub, api, audit } = setup();
    stub.on({
      match: /\/user$/,
      respond: { status: 403, json: { message: "BODY-SECRET-TEXT" }, headers: { "x-request-id": "r9" } },
    });
    stub.on({ match: /\/jobs\/5\/trace$/, respond: { body: "LOG-SECRET-TEXT", headers: { "x-request-id": "r10" } } });
    await api.getCurrentUser(conn, TOKEN).catch(() => {});
    await api.readJobTrace(conn, TOKEN, 3, 5);
    const dump = JSON.stringify(audit);
    expect(dump).not.toContain("BODY-SECRET-TEXT");
    expect(dump).not.toContain("LOG-SECRET-TEXT");
    expect(dump).not.toContain(TOKEN);
    expect(audit[0]).toMatchObject({
      statusCode: 403,
      success: false,
      requestId: "r9",
      errorMessage: "GitLab forbidden (HTTP 403)",
    });
    expect(audit[1]).toMatchObject({
      method: "GET",
      url: `${API}/projects/3/jobs/5/trace`,
      statusCode: 200,
      success: true,
      requestId: "r10",
    });
  });
});

describe("gitlab-api redirects and cache scope", () => {
  it("follows a same-origin GET redirect but refuses another host (the token never leaves)", async () => {
    const { stub, api } = setup();
    stub.on({ match: /\/projects\/old$/, respond: { status: 301, headers: { location: `${API}/projects/3` } } });
    stub.on({ match: /\/projects\/3$/, respond: { json: { id: 3 } } });
    await expect(api.getProject(conn, TOKEN, "old")).resolves.toEqual({ id: 3 });

    stub.prepend({
      match: /\/projects\/moved$/,
      respond: { status: 302, headers: { location: "https://evil.example/steal" } },
    });
    await expect(api.getProject(conn, TOKEN, "moved")).rejects.toThrow(/another host/);
    expect(stub.calls.some((c) => c.url.startsWith("https://evil.example"))).toBe(false);
  });

  it("refuses a same-origin redirect that leaves a relative-URL install's prefix", async () => {
    const { stub, api } = setup();
    const prefixed = { ...conn, apiBaseUrl: "https://gitlab.example.com/gitlab/api/v4" };
    stub.on({
      match: /\/projects\/leave$/,
      respond: { status: 302, headers: { location: "https://gitlab.example.com/other/api/v4/projects/1" } },
    });
    await expect(api.getProject(prefixed, TOKEN, "leave")).rejects.toThrow(/installation path/);
    expect(stub.calls).toHaveLength(1);
  });

  it("does not follow a redirect of a write", async () => {
    const { stub, api } = setup();
    stub.on({ match: /\/approve$/, respond: { status: 307, headers: { location: `${API}/elsewhere` } } });
    await expect(api.approveMergeRequest(conn, TOKEN, 3, 12)).rejects.toThrow(/redirected/);
    expect(stub.calls).toHaveLength(1);
  });

  it("does not replay one connection's cached body to another connection or token", async () => {
    const { stub, api } = setup();
    stub.on({
      match: /\/user$/,
      respond: (call) => {
        if (call.headers["if-none-match"]) return { status: 304 };
        return { json: { who: call.headers["private-token"] }, headers: { etag: '"v1"' } };
      },
    });
    expect(await api.getCurrentUser(conn, "token-a")).toEqual({ who: "token-a" });
    expect(await api.getCurrentUser(conn, "token-a")).toEqual({ who: "token-a" });
    expect(stub.calls[1].headers["if-none-match"]).toBe('"v1"');
    expect(await api.getCurrentUser(conn, "token-b")).toEqual({ who: "token-b" });
    expect(stub.calls[2].headers["if-none-match"]).toBeUndefined();
    expect(await api.getCurrentUser({ id: "conn-2", apiBaseUrl: API }, "token-a")).toEqual({ who: "token-a" });
    expect(stub.calls[3].headers["if-none-match"]).toBeUndefined();
  });

  it("isUnderApiBase compares origin and path prefix", () => {
    expect(isUnderApiBase(`${API}/x?y=1`, API)).toBe(true);
    expect(isUnderApiBase(API, API)).toBe(true);
    expect(isUnderApiBase("http://gitlab.example.com/api/v4/x", API)).toBe(false);
    expect(isUnderApiBase("https://gitlab.example.com/api/v40/x", API)).toBe(false);
    expect(isUnderApiBase("not a url", API)).toBe(false);
  });
});

describe("gitlab-api endpoints", () => {
  it("getTokenSelf answers null on 404/403 and getMetadata falls back to /version", async () => {
    const { stub, api } = setup();
    stub.on({ match: /personal_access_tokens\/self$/, respond: { status: 404, json: { message: "404" } } });
    expect(await api.getTokenSelf(conn, TOKEN)).toBeNull();
    stub.prepend({ match: /personal_access_tokens\/self$/, respond: { status: 401, json: { message: "401" } } });
    await expect(api.getTokenSelf(conn, TOKEN)).rejects.toMatchObject({ kind: "auth" });

    stub.on({ match: /\/metadata$/, respond: { status: 403, json: { message: "403" } } });
    stub.on({ match: /\/version$/, respond: { json: loadGitLabFixture("version") } });
    expect(await api.getMetadata(conn, TOKEN)).toEqual({ version: "17.9.2", revision: "1a2b3c4d", source: "version" });
    stub.prepend({ match: /\/metadata$/, respond: { json: loadGitLabFixture("metadata") } });
    expect(await api.getMetadata(conn, TOKEN)).toMatchObject({
      version: "18.1.1-ee",
      plan: "ultimate",
      enterprise: true,
      source: "metadata",
    });
  });

  it("probeApprovalState maps 200 to yes and 403/404 to no, anything else throws", async () => {
    const { stub, api } = setup();
    stub.on({ match: /approval_state$/, respond: { json: loadGitLabFixture("approval-state") } });
    expect((await api.probeApprovalState(conn, TOKEN, 3, 12)).state).toBe("yes");
    stub.prepend({ match: /approval_state$/, respond: { status: 404, json: {} } });
    expect(await api.probeApprovalState(conn, TOKEN, 3, 12)).toEqual({ state: "no", data: null });
    stub.prepend({ match: /approval_state$/, respond: { status: 500, json: {} } });
    await expect(api.probeApprovalState(conn, TOKEN, 3, 12)).rejects.toMatchObject({ kind: "server" });
  });

  it("merge picks the auto-merge parameter given by the capability and sends the sha", async () => {
    const { stub, api } = setup();
    stub.on({ match: /merge$/, respond: { json: {} } });
    await api.mergeMergeRequest(conn, TOKEN, 3, 12, {
      sha: "abc",
      squash: true,
      shouldRemoveSourceBranch: true,
      autoMerge: true,
      autoMergeParam: "auto_merge",
    });
    await api.mergeMergeRequest(conn, TOKEN, 3, 12, { sha: "abc", autoMerge: true });
    await api.mergeMergeRequest(conn, TOKEN, 3, 12, { sha: "abc" });
    expect(stub.calls[0].method).toBe("PUT");
    expect(stub.calls[0].body).toEqual({
      sha: "abc",
      squash: true,
      should_remove_source_branch: true,
      auto_merge: true,
    });
    expect(stub.calls[1].body).toEqual({ sha: "abc", merge_when_pipeline_succeeds: true });
    expect(stub.calls[2].body).toEqual({ sha: "abc" });
  });

  it("cancels auto-merge through the endpoint of the given variant", async () => {
    const { stub, api } = setup();
    stub.on({ match: /.*/, respond: { json: {} } });
    await api.cancelAutoMerge(conn, TOKEN, 3, 12, "cancel_auto_merge");
    await api.cancelAutoMerge(conn, TOKEN, 3, 12, "legacy");
    expect(stub.calls.map((c) => c.url.replace(API, ""))).toEqual([
      "/projects/3/merge_requests/12/cancel_auto_merge",
      "/projects/3/merge_requests/12/cancel_merge_when_pipeline_succeeds",
    ]);
    expect(stub.calls.every((c) => c.method === "POST")).toBe(true);
  });

  it("builds inline discussion, draft note and bulk-publish bodies", async () => {
    const { stub, api } = setup();
    stub.on({ match: /.*/, respond: { json: {} } });
    const position = {
      position_type: "text" as const,
      base_sha: "b",
      start_sha: "s",
      head_sha: "h",
      old_path: "a",
      new_path: "a",
      new_line: 2,
    };
    await api.createDiscussion(conn, TOKEN, 3, 12, { body: "hi", position });
    await api.createDiscussion(conn, TOKEN, 3, 12, { body: "general" });
    await api.createDraftNote(conn, TOKEN, 3, 12, { note: "n", position, resolveDiscussion: false });
    await api.bulkPublishDraftNotes(conn, TOKEN, 3, 12, { ids: [5, 6], reviewerState: "reviewed" });
    await api.bulkPublishDraftNotes(conn, TOKEN, 3, 12, { note: "summary" });
    await api.createDraftNote(conn, TOKEN, 3, 12, { note: "inline", position, commitId: "h" });
    expect(stub.calls[5].body).toEqual({ note: "inline", position, commit_id: "h" });
    expect(stub.calls[0].body).toEqual({ body: "hi", position });
    expect(stub.calls[1].body).toEqual({ body: "general" });
    expect(stub.calls[2].url).toBe(`${API}/projects/3/merge_requests/12/draft_notes`);
    expect(stub.calls[2].body).toEqual({ note: "n", position, resolve_discussion: false });
    expect(stub.calls[3].body).toEqual({ ids: [5, 6], reviewer_state: "reviewed" });
    expect(stub.calls[4].body).toEqual({ note: "summary" });
  });

  it("cancels a pipeline and updates reviewers / assignees / labels through typed methods", async () => {
    const { stub, api, audit } = setup();
    stub.on({ match: /.*/, respond: { json: {} } });
    await api.cancelPipeline(conn, TOKEN, 3, 77);
    await api.updateMergeRequest(conn, TOKEN, 3, 12, { reviewerIds: [1, 2], assigneeIds: [3], labels: ["a", "b"] });
    expect(stub.calls[0]).toMatchObject({ method: "POST", url: `${API}/projects/3/pipelines/77/cancel` });
    expect(stub.calls[1]).toMatchObject({ method: "PUT", url: `${API}/projects/3/merge_requests/12` });
    expect(stub.calls[1].body).toEqual({ reviewer_ids: [1, 2], assignee_ids: [3], labels: "a,b" });
    expect(audit).toHaveLength(2);
  });

  it("returns null for a 204 (delete) and creates an MR with only the given fields", async () => {
    const { stub, api } = setup();
    stub.on({ match: /draft_notes\/5$/, method: "DELETE", respond: { status: 204 } });
    stub.on({ match: /\/projects\/3\/merge_requests$/, method: "POST", respond: { status: 201, json: { iid: 1 } } });
    expect(await api.deleteDraftNote(conn, TOKEN, 3, 12, 5)).toBeNull();
    await api.createMergeRequest(conn, TOKEN, 3, {
      sourceBranch: "f",
      targetBranch: "main",
      title: "Draft: t",
      reviewerIds: [1],
      labels: ["a", "b"],
      assigneeIds: [],
    });
    expect(stub.calls[1].body).toEqual({
      source_branch: "f",
      target_branch: "main",
      title: "Draft: t",
      reviewer_ids: [1],
      labels: "a,b",
    });
  });

  it("lists pipeline jobs with retried jobs included and projects without simple", async () => {
    const { stub, api } = setup();
    stub.on({ match: /jobs\?/, respond: { json: loadGitLabFixture("pipeline-jobs") } });
    stub.on({ match: /\/projects\?/, respond: { json: loadGitLabFixture("projects") } });
    const jobs = await api.listPipelineJobs(conn, TOKEN, 3, 77);
    expect(jobs.items).toHaveLength(5);
    expect(new URL(stub.calls[0].url).searchParams.get("include_retried")).toBe("true");
    await api.listProjects(conn, TOKEN, { search: "my proj" });
    const params = new URL(stub.calls[1].url).searchParams;
    expect(Object.fromEntries(params)).toEqual({
      membership: "true",
      min_access_level: "30",
      search: "my proj",
      order_by: "last_activity_at",
      per_page: "100",
    });
  });
});

describe("gitlab-api readJobTrace", () => {
  const encoder = new TextEncoder();
  const streamOf = (chunks: string[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
  const TRACE = /\/projects\/3\/jobs\/5\/trace$/;

  it("keeps only the tail, reports the real size and strips terminal sequences", async () => {
    const { stub, api } = setup();
    const lines = Array.from({ length: 400 }, (_, i) => `\u001b[32mline ${i}\u001b[0m`);
    const chunks: string[] = [];
    for (let i = 0; i < lines.length; i += 40) chunks.push(lines.slice(i, i + 40).join("\n") + "\n");
    const whole = chunks.join("");
    stub.on({ match: TRACE, respond: { body: streamOf(chunks) } });
    const result = await api.readJobTrace(conn, TOKEN, 3, 5, { maxBytes: 2048 });
    expect(result.truncated).toBe(true);
    expect(result.totalBytes).toBe(encoder.encode(whole).byteLength);
    expect(result.text).not.toContain("\u001b");
    expect(result.text.endsWith("line 399\n")).toBe(true);
    expect(result.text.startsWith("line ")).toBe(true); // the partial first line was dropped
    expect(result.text.length).toBeLessThan(2048);
  });

  it("returns a short log whole and not truncated", async () => {
    const { stub, api } = setup();
    stub.on({ match: TRACE, respond: { body: "hello\r\nworld\n" } });
    expect(await api.readJobTrace(conn, TOKEN, 3, 5)).toEqual({
      text: "hello\nworld\n",
      truncated: false,
      totalBytes: 13,
    });
  });

  it("reports an erased log (404) as expired", async () => {
    const { stub, api } = setup();
    stub.on({ match: TRACE, respond: { status: 404, json: { message: "404 Not Found" } } });
    expect(await api.readJobTrace(conn, TOKEN, 3, 5)).toMatchObject({ expired: true, text: "" });
  });

  it("follows a redirect to object storage without the token", async () => {
    const { stub, api } = setup();
    stub.on({
      match: TRACE,
      respond: { status: 302, headers: { location: "https://objects.example.net/signed?sig=1" } },
    });
    stub.on({ match: /objects\.example\.net/, respond: { body: "from storage" } });
    const result = await api.readJobTrace(conn, TOKEN, 3, 5);
    expect(result.text).toBe("from storage");
    expect(stub.calls[0].headers["private-token"]).toBe(TOKEN);
    expect(stub.calls[1].headers["private-token"]).toBeUndefined();
    expect(stub.calls[1].headers.authorization).toBeUndefined();
  });

  it("refuses a redirect that downgrades to http", async () => {
    const { stub, api } = setup();
    stub.on({ match: TRACE, respond: { status: 302, headers: { location: "http://objects.example.net/x" } } });
    await expect(api.readJobTrace(conn, TOKEN, 3, 5)).rejects.toThrow(/downgrades/);
    expect(stub.calls).toHaveLength(1);
  });

  it("aborts on the caller's signal, mid-stream, and on a timeout", async () => {
    const { stub, api } = setup();
    const hang = (call: { signal?: AbortSignal | null }) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("first\n"));
        },
        pull: () =>
          new Promise((_, reject) =>
            call.signal?.addEventListener("abort", () => reject(call.signal?.reason), { once: true }),
          ),
      });
    stub.on({ match: TRACE, respond: (call) => ({ body: hang(call) }) });

    const controller = new AbortController();
    const pending = api.readJobTrace(conn, TOKEN, 3, 5, { signal: controller.signal });
    setTimeout(() => controller.abort(new Error("user cancelled")), 10);
    await expect(pending).rejects.toThrow("user cancelled");

    await expect(api.readJobTrace(conn, TOKEN, 3, 5, { timeoutMs: 20 })).rejects.toMatchObject({ name: "AbortError" });

    const pre = new AbortController();
    pre.abort(new Error("already"));
    stub.calls.length = 0;
    await expect(api.readJobTrace(conn, TOKEN, 3, 5, { signal: pre.signal })).rejects.toThrow("already");
    expect(stub.calls).toHaveLength(0);
  });

  it("maps a failing trace request to a structured error", async () => {
    const { stub, api } = setup();
    stub.on({
      match: TRACE,
      respond: { status: 403, json: { message: "403 Forbidden" }, headers: { "x-request-id": "q1" } },
    });
    await expect(api.readJobTrace(conn, TOKEN, 3, 5)).rejects.toMatchObject({ kind: "forbidden", requestId: "q1" });
  });
});
