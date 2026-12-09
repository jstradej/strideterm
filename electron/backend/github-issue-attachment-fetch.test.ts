import { describe, expect, test, vi } from "vitest";
import { GitHubHttpError } from "./github-http-error.js";
import {
  ATTACHMENT_CACHE_ENTRIES,
  AttachmentFetchInputError,
  createGitHubIssueAttachmentReader,
  isAllowedAssetRedirectHost,
  type AttachmentFetchContext,
} from "./github-issue-attachment-fetch.js";

const uuid = "0a1b2c3d-1111-4222-8333-444455556666";
const asset = (id = uuid) => `https://github.com/user-attachments/assets/${id}`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const SIGNED =
  "https://github-production-user-asset-6210df.s3.amazonaws.com/1/x?X-Amz-Signature=SECRET&X-Amz-Expires=300";
const request = { connectionId: "gh", repository: "Acme/Widgets", issueNumber: 7, assetUrl: asset() };

function response(status: number, init: { headers?: Record<string, string>; body?: Uint8Array | string } = {}) {
  return new Response((init.body ?? null) as BodyInit | null, { status, headers: init.headers });
}

function setup(
  options: {
    body?: string;
    comments?: string[][];
    fetchImpl?: typeof fetch;
  } = {},
) {
  const readJson = vi.fn(async (path: string) => {
    if (path.includes("/comments")) {
      const page = Number(/[?&]page=(\d+)/.exec(path)![1]);
      return (options.comments?.[page - 1] ?? []).map((body) => ({ body }));
    }
    return { body: options.body ?? `![shot](${asset()})` };
  });
  const fetchImpl =
    options.fetchImpl ??
    (vi.fn(async (url: string) =>
      url.startsWith("https://github.com/")
        ? response(302, { headers: { location: SIGNED } })
        : response(200, { headers: { "content-type": "image/png" }, body: new Uint8Array(PNG) }),
    ) as unknown as typeof fetch);
  const context: AttachmentFetchContext = { webHost: "github.com", token: "TOKEN-123", fetchImpl, readJson };
  return {
    context,
    fetchImpl: fetchImpl as unknown as ReturnType<typeof vi.fn>,
    readJson,
    read: createGitHubIssueAttachmentReader(),
  };
}

describe("input validation", () => {
  test.each([
    ["a non-asset path", "https://github.com/user-attachments/files/1/a.png"],
    ["a foreign host", `https://evil.example/user-attachments/assets/${uuid}`],
    ["a look-alike host", `https://github.com.evil.example/user-attachments/assets/${uuid}`],
    ["http", `http://github.com/user-attachments/assets/${uuid}`],
    ["a query", `${asset()}?x=1`],
    ["credentials", `https://u:p@github.com/user-attachments/assets/${uuid}`],
    ["text", "not a url"],
  ])("rejects %s before anything is fetched", async (_label, assetUrl) => {
    const { context, read, fetchImpl, readJson } = setup();
    await expect(read(context, { ...request, assetUrl })).rejects.toBeInstanceOf(AttachmentFetchInputError);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(readJson).not.toHaveBeenCalled();
  });

  test("an asset the issue does not reference is not a proxy target", async () => {
    const { context, read, fetchImpl } = setup({ body: "nothing here", comments: [["a comment"]] });
    expect(await read(context, request)).toMatchObject({ state: "error", code: "not-referenced" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("references in comments (also on later pages) count; the answer is re-read from GitHub and kept for a minute", async () => {
    let now = 1000;
    const first = Array.from({ length: 100 }, () => "filler");
    const { context, read, readJson } = setup({ body: "none", comments: [first, [`see ${asset()}`]] });
    context.now = () => now;
    expect(await read(context, request)).toMatchObject({ state: "ok" });
    const reads = readJson.mock.calls.length;
    await read(context, request);
    expect(readJson.mock.calls.length).toBe(reads);
    now += 61_000;
    await read(context, request);
    expect(readJson.mock.calls.length).toBeGreaterThan(reads);
  });

  test("a failing re-read is a typed error, not a throw", async () => {
    const { context, read } = setup();
    context.readJson = async () => {
      throw new Error("down");
    };
    expect(await read(context, request)).toMatchObject({ state: "error", code: "unavailable" });
  });
});

describe("failures that must reach the caller", () => {
  test("a 401 or a cooldown from the issue read is rethrown, not swallowed", async () => {
    const { context, read } = setup();
    const limited = new GitHubHttpError(new Response(null, { status: 429, headers: { "retry-after": "30" } }), "");
    context.readJson = async () => {
      throw limited;
    };
    await expect(read(context, request)).rejects.toBe(limited);
    const { context: second, read: readSecond } = setup();
    const denied = new GitHubHttpError(new Response(null, { status: 401 }), "");
    second.readJson = async () => {
      throw denied;
    };
    await expect(readSecond(second, request)).rejects.toBe(denied);
  });

  test("passes one combined signal to every read", async () => {
    const { context, read, readJson } = setup();
    await read(context, request);
    for (const call of readJson.mock.calls) expect((call as unknown[])[1]).toBeInstanceOf(AbortSignal);
  });
});

describe("redirects and credentials", () => {
  test("sends the token to the asset host only, follows the signed URL without it, and never returns that URL", async () => {
    const { context, read, fetchImpl } = setup();
    const result = await read(context, request);
    expect(result).toEqual({ state: "ok", contentType: "image/png", size: PNG.length, data: PNG.toString("base64") });
    expect(JSON.stringify(result)).not.toContain("X-Amz");
    const [[firstUrl, firstInit], [secondUrl, secondInit]] = fetchImpl.mock.calls as Array<[string, RequestInit]>;
    expect(firstUrl).toBe(asset());
    expect(firstInit.redirect).toBe("manual");
    expect((firstInit.headers as Record<string, string>).Authorization).toBe("Bearer TOKEN-123");
    expect(secondUrl).toBe(SIGNED);
    expect(JSON.stringify(secondInit.headers)).not.toContain("TOKEN-123");
    expect((secondInit.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  test.each([
    ["http", "http://github-production-user-asset-1.s3.amazonaws.com/x"],
    ["a foreign host", "https://evil.example/x.png"],
    ["a look-alike bucket", "https://github-production-user-asset-1.s3.amazonaws.com.evil.example/x"],
    ["another bucket", "https://other-bucket.s3.amazonaws.com/x"],
    ["credentials", "https://u:p@objects.githubusercontent.com/x"],
    ["a relative loop on github.com", "/user-attachments/assets/loop"],
  ])("refuses a redirect to %s without following it", async (_label, location) => {
    const fetchImpl = vi.fn(async () => response(302, { headers: { location } })) as unknown as typeof fetch;
    const { context, read } = setup({ fetchImpl });
    const result = await read(context, request);
    expect(result).toMatchObject({ state: "error", code: "unavailable" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("allows GitHub's own asset hosts", () => {
    for (const host of [
      "private-user-images.githubusercontent.com",
      "objects.githubusercontent.com",
      "github-production-user-asset-6210df.s3.amazonaws.com",
    ])
      expect(isAllowedAssetRedirectHost(host)).toBe(true);
    for (const host of ["githubusercontent.com", "evil.com", "github.com", "s3.amazonaws.com"])
      expect(isAllowedAssetRedirectHost(host)).toBe(false);
  });

  test("gives up after a few redirects", async () => {
    const fetchImpl = vi.fn(async () => response(302, { headers: { location: SIGNED } })) as unknown as typeof fetch;
    const { context, read } = setup({ fetchImpl });
    expect(await read(context, request)).toMatchObject({ state: "error", code: "unavailable" });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
});

describe("what comes back", () => {
  const withAnswer = (answer: Response) =>
    setup({
      fetchImpl: vi.fn(async (url: string) =>
        url.startsWith("https://github.com/") ? response(302, { headers: { location: SIGNED } }) : answer,
      ) as unknown as typeof fetch,
    });

  test("404 and 403 are typed so the UI can offer 'open on GitHub'", async () => {
    for (const [status, code] of [
      [404, "not-found"],
      [403, "forbidden"],
      [401, "forbidden"],
      [500, "unavailable"],
    ] as const) {
      const { context, read } = withAnswer(response(status));
      expect(await read(context, request)).toMatchObject({ state: "error", code });
    }
  });

  test("only images, and the bytes must agree with the content type", async () => {
    let { context, read } = withAnswer(response(200, { headers: { "content-type": "video/mp4" }, body: "xx" }));
    expect(await read(context, request)).toMatchObject({ code: "not-image" });
    ({ context, read } = withAnswer(
      response(200, { headers: { "content-type": "image/png" }, body: "<html>not a png</html>" }),
    ));
    expect(await read(context, request)).toMatchObject({ code: "not-image" });
  });

  test("an image over 10 MB is refused by its declared size and while streaming", async () => {
    let { context, read } = withAnswer(
      response(200, {
        headers: { "content-type": "image/png", "content-length": String(11 * 1024 * 1024) },
        body: PNG,
      }),
    );
    expect(await read(context, request)).toMatchObject({ code: "too-large" });
    const big = new Uint8Array(11 * 1024 * 1024);
    big.set(PNG);
    ({ context, read } = withAnswer(response(200, { headers: { "content-type": "image/png" }, body: big })));
    expect(await read(context, request)).toMatchObject({ code: "too-large" });
  });

  test("a timeout or network failure is typed", async () => {
    const fetchImpl = vi.fn(async () => {
      throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
    }) as unknown as typeof fetch;
    const { context, read } = setup({ fetchImpl });
    expect(await read(context, request)).toMatchObject({ code: "unavailable" });
  });
});

describe("cache", () => {
  test("a repeated request is served from memory and the cache is bounded", async () => {
    const ids = Array.from(
      { length: ATTACHMENT_CACHE_ENTRIES + 2 },
      (_, index) => `0a1b2c3d-1111-4222-8333-${String(index).padStart(12, "0")}`,
    );
    const { context, read, fetchImpl } = setup({ body: ids.map((id) => `![](${asset(id)})`).join("\n") });
    await read(context, { ...request, assetUrl: asset(ids[0]) });
    await read(context, { ...request, assetUrl: asset(ids[0]) });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (const id of ids.slice(1)) await read(context, { ...request, assetUrl: asset(id) });
    const before = fetchImpl.mock.calls.length;
    await read(context, { ...request, assetUrl: asset(ids[0]) });
    expect(fetchImpl.mock.calls.length).toBeGreaterThan(before);
  });
});
