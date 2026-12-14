import { describe, expect, it } from "vitest";
import { createProviderFetchStub, type ProviderFetchStub } from "../../../test/helpers/provider-fetch-stub.js";
import { createEtagJsonClient } from "./etag-json-client.js";
import { createGitHubApi } from "../github-api.js";
import { createAzureApi } from "../azure-devops-api.js";
import { createGitLabApi } from "../gitlab-api.js";

/**
 * The ETag cache is keyed by who asked, not only by URL: a 304 for one connection/token must never replay
 * another's cached body, and another identity must not send the first one's ETag (plan P§5.1, P§13a).
 */
function identityEchoRoute(stub: ProviderFetchStub, bodyFor: (call: { headers: Record<string, string> }) => unknown) {
  stub.on({
    match: /.*/,
    respond: (call) =>
      call.headers["if-none-match"]
        ? { status: 304 }
        : {
            json: bodyFor(call),
            headers: { etag: `"etag-${call.headers["authorization"] ?? call.headers["private-token"]}"` },
          },
  });
}

describe("etag cache scope across providers", () => {
  it("GitHub: the same URL read with another token neither sends If-None-Match nor replays the body", async () => {
    const stub = createProviderFetchStub();
    identityEchoRoute(stub, (c) => ({ who: c.headers.authorization }));
    const api = createGitHubApi(stub.fetch);
    const connection = { apiBaseUrl: "https://api.github.com" };
    // A cached read (the authenticated-user check is deliberately never conditional, so it cannot show this).
    const read = (token: string) => api.getPullRequest(connection, token, "acme", "repo", 1);
    expect(await read("tok-a")).toEqual({ who: "Bearer tok-a" });
    expect(await read("tok-a")).toEqual({ who: "Bearer tok-a" });
    expect(stub.calls[1].headers["if-none-match"]).toBe('"etag-Bearer tok-a"');
    expect(await read("tok-b")).toEqual({ who: "Bearer tok-b" });
    expect(stub.calls[2].headers["if-none-match"]).toBeUndefined();
  });

  it("Azure DevOps: the same URL read with another token neither sends If-None-Match nor replays the body", async () => {
    const stub = createProviderFetchStub();
    identityEchoRoute(stub, (c) => ({ authenticatedUser: { id: c.headers.authorization } }));
    const api = createAzureApi(stub.fetch);
    const connection = { orgUrl: "https://dev.azure.com/org" } as Parameters<typeof api.getAuthenticatedUser>[0];
    const first = await api.getAuthenticatedUser(connection, "tok-a");
    expect(await api.getAuthenticatedUser(connection, "tok-a")).toEqual(first);
    expect(stub.calls[1].headers["if-none-match"]).toBeTruthy();
    const other = await api.getAuthenticatedUser(connection, "tok-b");
    expect(other).not.toEqual(first);
    expect(stub.calls[2].headers["if-none-match"]).toBeUndefined();
  });

  it("GitLab: scoped by connection id and token", async () => {
    const stub = createProviderFetchStub();
    identityEchoRoute(stub, (c) => ({ who: c.headers["private-token"] }));
    const api = createGitLabApi(stub.fetch);
    const one = { id: "c1", apiBaseUrl: "https://gitlab.example.com/api/v4" };
    const two = { id: "c2", apiBaseUrl: "https://gitlab.example.com/api/v4" };
    await api.getCurrentUser(one, "tok-a");
    expect(await api.getCurrentUser(one, "tok-a")).toEqual({ who: "tok-a" });
    expect(stub.calls[1].headers["if-none-match"]).toBe('"etag-tok-a"');
    expect(await api.getCurrentUser(one, "tok-b")).toEqual({ who: "tok-b" });
    expect(stub.calls[2].headers["if-none-match"]).toBeUndefined();
    expect(await api.getCurrentUser(two, "tok-a")).toEqual({ who: "tok-a" });
    expect(stub.calls[3].headers["if-none-match"]).toBeUndefined();
  });
});

describe("createEtagJsonClient options", () => {
  const build = (stub: ProviderFetchStub, extra: Record<string, unknown> = {}) =>
    createEtagJsonClient<{ token?: string; scope?: string; method?: string }>(stub.fetch, {
      buildJsonHeaders: ({ token }) => ({ "X-Token": String(token) }),
      errorPrefix: "Widget",
      extractErrorMessage: (parsed, fallback) => (parsed as { m?: string })?.m || fallback,
      ...extra,
    });

  it("without Authorization and without cacheScope the cache stays keyed by URL (old behaviour)", async () => {
    const stub = createProviderFetchStub();
    identityEchoRoute(stub, (c) => ({ who: c.headers["x-token"] }));
    const client = build(stub);
    await client.requestJson("https://w/x", { token: "a" });
    await client.requestJson("https://w/x", { token: "b" });
    expect(stub.calls[1].headers["if-none-match"]).toBeTruthy();
  });

  it("an explicit cacheScope separates entries and the scope is not part of the request", async () => {
    const stub = createProviderFetchStub();
    identityEchoRoute(stub, () => ({ ok: true }));
    const client = build(stub, { cacheScope: (o: { scope?: string }) => o.scope });
    await client.requestJson("https://w/x", { token: "a", scope: "one" });
    await client.requestJson("https://w/x", { token: "a", scope: "two" });
    await client.requestJson("https://w/x", { token: "a", scope: "one" });
    expect(stub.calls.map((c) => c.headers["if-none-match"] !== undefined)).toEqual([false, false, true]);
    expect(stub.calls.every((c) => c.url === "https://w/x")).toBe(true);
  });

  it("requestJsonWithMeta returns status and headers, also for a 304 replay; hooks see every response", async () => {
    const stub = createProviderFetchStub();
    stub.on({
      match: /.*/,
      respond: (call) =>
        call.headers["if-none-match"]
          ? { status: 304 }
          : { json: [1], headers: { etag: '"e"', "x-next-page": "2", "x-request-id": "rid" } },
    });
    const seen: number[] = [];
    const audit: Array<{ requestId?: string }> = [];
    const client = build(stub, {
      onResponse: (info: { status: number }) => seen.push(info.status),
      requestIdHeader: "x-request-id",
      auditLogger: (entry: { requestId?: string }) => audit.push(entry),
    });
    const first = await client.requestJsonWithMeta("https://w/x", { token: "a" });
    const replay = await client.requestJsonWithMeta("https://w/x", { token: "a" });
    expect(first.headers.get("x-next-page")).toBe("2");
    expect(replay).toMatchObject({ data: [1], status: 304 });
    expect(replay.headers.get("x-next-page")).toBe("2");
    expect(seen).toEqual([200, 304]);
    expect(audit[0].requestId).toBe("rid");
  });

  it("createError replaces the thrown error and a throwing onResponse is ignored", async () => {
    const stub = createProviderFetchStub();
    stub.on({ match: /.*/, respond: { status: 418, json: { m: "teapot" } } });
    const client = build(stub, {
      onResponse: () => {
        throw new Error("hook failure");
      },
      createError: ({ status, message }: { status: number; message: string }) => new RangeError(`${status}:${message}`),
    });
    await expect(client.requestJson("https://w/x", { token: "a" })).rejects.toThrow(new RangeError("418:teapot"));
  });
});

describe("overlapping conditional reads", () => {
  it("refreshing an existing entry at capacity keeps the other cached response", async () => {
    const tags: (string | null)[] = [];
    const client = createEtagJsonClient(
      async (_, init) => {
        tags.push(new Headers(init?.headers).get("If-None-Match"));
        return Response.json({}, { headers: { etag: '"v1"' } });
      },
      {
        buildJsonHeaders: () => ({}),
        errorPrefix: "Test",
        extractErrorMessage: (_, fallback) => fallback,
        maxCacheSize: 2,
      },
    );
    for (const id of ["a", "b", "b", "a"]) await client.requestJson("https://example.test/" + id);
    expect(tags).toEqual([null, null, '"v1"', '"v1"']);
  });

  it.each(["late response", "late error", "cleared connection", "late 304"])(
    "preserves the current validator after a %s",
    async (scenario) => {
      let release!: (_value: Response) => void;
      const delayed = new Promise<Response>((resolve) => (release = resolve));
      const tags: (string | null)[] = [];
      const client = createEtagJsonClient<{ cacheScope: string }>(
        async (_, init) => {
          tags.push(new Headers(init?.headers).get("If-None-Match"));
          if (tags.length === 1) return delayed;
          return Response.json({ version: tags.length }, { headers: { etag: '"v' + tags.length + '"' } });
        },
        { buildJsonHeaders: () => ({}), errorPrefix: "Test", extractErrorMessage: (_, fallback) => fallback },
      );
      const read = () => client.requestJson("https://example.test/data", { cacheScope: "c1" });
      const old = read();
      if (scenario === "cleared connection") client.clearCacheScope("c1");
      else await read();
      if (scenario === "late error") {
        release(new Response(null, { status: 404 }));
        await expect(old).rejects.toThrow();
      } else {
        release(
          scenario === "late 304"
            ? new Response(null, { status: 304 })
            : Response.json({ version: 1 }, { headers: { etag: '"v1"' } }),
        );
        await old;
      }
      await read();
      expect(tags.at(-1)).toBe(scenario === "cleared connection" ? null : '"v2"');
    },
  );
});
