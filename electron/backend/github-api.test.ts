import { describe, expect, test, vi } from "vitest";
import { createGitHubApi } from "./github-api.js";
import { createMockFetch } from "../../test/helpers/github-api-harness.js";

test("rejects a repository response that arrives after the fork verification deadline", async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  try {
    const api = createGitHubApi(async () => {
      deadline.abort(new Error("Fork verification expired"));
      return Response.json({ id: 501, full_name: "acme/widgets" });
    });
    await expect(api.getRepositoryForFork({}, "pat", "acme", "widgets")).rejects.toThrow("Fork verification expired");
  } finally {
    timeout.mockRestore();
  }
});

describe("GitHub pull request template", () => {
  test.each([200, 404])("rejects a template response past the deadline (HTTP %s)", async (status) => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const fetchImpl = vi.fn(async () => {
      deadline.abort(new Error("Template lookup expired"));
      return Response.json(
        {
          path: ".github/pull_request_template.md",
          type: "file",
          encoding: "base64",
          size: 1,
          content: "eA==",
        },
        { status },
      );
    });
    try {
      const api = createGitHubApi(fetchImpl);
      await expect(api.getPullRequestTemplate({}, "token", "acme", "web")).rejects.toThrow("Template lookup expired");
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally {
      timeout.mockRestore();
    }
  });

  test("finds the default-branch template on GHES and decodes UTF-8 text", async () => {
    const body = "## Změny\n";
    const path = ".github/PULL_REQUEST_TEMPLATE.md";
    const fetchImpl = createMockFetch([
      { status: 404, body: {} },
      {
        status: 200,
        body: {
          path,
          type: "file",
          encoding: "base64",
          size: Buffer.byteLength(body),
          content: Buffer.from(body).toString("base64"),
        },
      },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    await expect(
      api.getPullRequestTemplate({ apiBaseUrl: "https://ghe.example/api/v3" }, "token", "acme", "web"),
    ).resolves.toEqual({ path, body });
    // The first path is probed alone; as it is empty, the other five follow together.
    expect(fetchImpl.mock.calls.map(([url]) => url).slice(0, 2)).toEqual([
      "https://ghe.example/api/v3/repos/acme/web/contents/.github/pull_request_template.md",
      "https://ghe.example/api/v3/repos/acme/web/contents/.github/PULL_REQUEST_TEMPLATE.md",
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  test("probes the template paths concurrently and keeps path order for the winner and for errors", async () => {
    const file = (path: string) => ({
      path,
      type: "file",
      encoding: "base64",
      size: 1,
      content: "eA==",
    });
    const pending: Array<(response: Response) => void> = [];
    const fetchImpl = vi.fn(() => new Promise<Response>((resolve) => pending.push(resolve)));
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    const lookup = api.getPullRequestTemplate({}, "token", "acme", "web");
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    pending[0](Response.json({}, { status: 404 }));
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(6));
    // Later paths answer first, with a match and a failure; the earlier match must still win.
    pending[5](Response.json({ message: "boom" }, { status: 500 }));
    pending[3](Response.json(file("pull_request_template.md")));
    pending[2](Response.json(file("pull_request_template.md")));
    for (const index of [1, 4]) pending[index](Response.json({}, { status: 404 }));
    await expect(lookup).resolves.toEqual({ path: "pull_request_template.md", body: "x" });
  });

  test.each([403, 200])("stops on access or malformed response (%s)", async (status) => {
    const fetchImpl = createMockFetch([{ status, body: { path: "unrelated.md", type: "symlink" } }]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    await expect(api.getPullRequestTemplate({}, "token", "acme", "web")).rejects.toThrow();
    // The first path's outcome decides; nothing else is probed.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("probes only the first path when it holds the template", async () => {
    const path = ".github/pull_request_template.md";
    const fetchImpl = createMockFetch([
      { status: 200, body: { path, type: "file", encoding: "base64", size: 1, content: "eA==" } },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    await expect(api.getPullRequestTemplate({}, "token", "acme", "web")).resolves.toEqual({ path, body: "x" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("returns an empty result after checking the conventional template paths", async () => {
    const fetchImpl = createMockFetch(Array.from({ length: 6 }, () => ({ status: 404, body: {} })));
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    await expect(api.getPullRequestTemplate({}, "token", "acme", "web")).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  test("lists only named Markdown files in supported folders and reads one selected path", async () => {
    const path = ".github/PULL_REQUEST_TEMPLATE/Bug # report.md";
    const body = "## Report";
    const fetchImpl = createMockFetch([
      {
        status: 200,
        body: [
          { type: "file", path },
          { type: "symlink", path: ".github/PULL_REQUEST_TEMPLATE/link.md" },
          { type: "file", path: ".github/PULL_REQUEST_TEMPLATE/sub/nested.md" },
          { type: "file", path: ".github/PULL_REQUEST_TEMPLATE/plain.txt" },
          { type: "file", path: "PULL_REQUEST_TEMPLATE/wrong-folder.md" },
        ],
      },
      { status: 404, body: {} },
      { status: 200, body: [{ type: "file", path: "docs/PULL_REQUEST_TEMPLATE/feature.MD" }] },
      {
        status: 200,
        body: {
          path,
          type: "file",
          encoding: "base64",
          size: Buffer.byteLength(body),
          content: Buffer.from(body).toString("base64"),
        },
      },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    await expect(api.listPullRequestTemplates({}, "token", "acme", "web")).resolves.toEqual({
      paths: [path, "docs/PULL_REQUEST_TEMPLATE/feature.MD"],
      partial: false,
    });
    await expect(api.getPullRequestTemplate({}, "token", "acme", "web", path)).resolves.toEqual({ path, body });
    expect(fetchImpl.mock.calls[3][0]).toBe(
      "https://api.github.com/repos/acme/web/contents/.github/PULL_REQUEST_TEMPLATE/Bug%20%23%20report.md",
    );
    await expect(
      api.getPullRequestTemplate({}, "token", "acme", "web", ".github/PULL_REQUEST_TEMPLATE/../private.md"),
    ).rejects.toThrow("Choose a Markdown file");
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  test("marks the template list partial when it exceeds the visible limit", async () => {
    const paths = Array.from({ length: 41 }, (_, index) => ({
      type: "file",
      path: `.github/PULL_REQUEST_TEMPLATE/${index}.md`,
    }));
    const fetchImpl = createMockFetch([
      { status: 200, body: paths },
      { status: 404, body: {} },
      { status: 404, body: {} },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    const listing = await api.listPullRequestTemplates({}, "token", "acme", "web");
    expect(listing.partial).toBe(true);
    expect(listing.paths).toHaveLength(40);
  });
});

test.each(["offline", "different PR"] as const)(
  "retains verified review comments when a later page is %s",
  async (failure) => {
    const path = "https://api.github.com/repos/acme/widgets/pulls";
    const next = `${path}/${failure === "offline" ? 42 : 43}/comments?page=2`;
    const comments = [{ id: 8, body: "First page" }];
    const fetchImpl = createMockFetch([
      { status: 200, body: comments, headers: { link: `<${next}>; rel="next"` } },
      { status: 500, body: { message: "Later page failed" } },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    const markPartial = vi.fn();

    await expect(api.listReviewComments({}, "pat", "acme", "widgets", 42, markPartial)).resolves.toEqual(comments);
    expect(markPartial).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledTimes(failure === "offline" ? 2 : 1);
  },
);

test("follows a review comment repository-ID page using the original repository route", async () => {
  const fetchImpl = createMockFetch([
    {
      status: 200,
      body: [{ id: 8 }],
      headers: {
        link: '<https://api.github.com/repositories/501/pulls/42/comments?page=2>; rel="next"',
      },
    },
    { status: 200, body: [{ id: 9 }] },
  ]);
  const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
  const markPartial = vi.fn();
  await expect(api.listReviewComments({}, "pat", "Acme", "widgets", 42, markPartial)).resolves.toEqual([
    { id: 8 },
    { id: 9 },
  ]);
  expect(markPartial).not.toHaveBeenCalled();
  expect(fetchImpl.mock.calls[1][0]).toBe(
    "https://api.github.com/repos/Acme/widgets/pulls/42/comments?per_page=100&sort=created&direction=asc&page=2",
  );
});

test.each([
  "/repos/acme/other/pulls/42/comments?page=2",
  "/repos/acme/widgets/pulls/42/comments?page=3",
  "/repos/acme/widgets/pulls/42/comments?page=2&direction=desc",
  "/repos/acme/widgets/pulls/42/comments?page=2&sort=updated",
])("keeps verified review comments when a continuation leaves their scope: %s", async (path) => {
  const comment = { id: 8, body: "First page" };
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
    Response.json([comment], {
      headers: { link: `<https://api.github.com${path}>; rel="next"` },
    }),
  );
  const api = createGitHubApi(fetchImpl);
  const markPartial = vi.fn();

  await expect(api.listReviewComments({}, "pat", "acme", "widgets", 42, markPartial)).resolves.toEqual([comment]);
  expect(markPartial).toHaveBeenCalledOnce();
  expect(fetchImpl).toHaveBeenCalledOnce();
});

test.each([
  ["listReviews", "/repos/acme/widgets/pulls/43/reviews?page=2"],
  ["listIssueComments", "/repos/acme/widgets/issues/43/comments?page=2"],
] as const)("refuses a different PR when continuing %s", async (list, path) => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
    Response.json([{ id: 8 }], {
      headers: { link: `<https://api.github.com${path}>; rel="next"` },
    }),
  );
  const api = createGitHubApi(fetchImpl);

  await expect(api[list]({}, "pat", "acme", "widgets", 42)).rejects.toThrow("original pull request");
  expect(fetchImpl).toHaveBeenCalledOnce();
});

test("deduplicates GitHub conversation pages and drops comments scoped to a different PR", async () => {
  const issueUrl = "https://api.github.com/repos/acme/widgets/issues/42";
  const first = { id: 8, issue_url: issueUrl, body: "old", updated_at: "2026-03-01T10:00:00Z" };
  const newer = { ...first, body: "new", updated_at: "2026-03-02T10:00:00Z" };
  const final = { id: 10, body: "another comment" };
  const stable = { id: 11, created_at: "2026-03-02T10:00:00Z" };
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json([first, stable], {
        headers: { link: `<${issueUrl}/comments?page=2>; rel="next"` },
      }),
    )
    .mockResolvedValueOnce(
      Response.json([
        newer,
        { id: 9, issue_url: "https://api.github.com/repos/acme/widgets/issues/43" },
        { ...stable, created_at: "2026-03-03T10:00:00Z" },
        final,
        { id: 0 },
      ]),
    );
  const api = createGitHubApi(fetchImpl);
  const markPartial = vi.fn();

  await expect(api.listIssueComments({}, "pat", "acme", "widgets", 42, markPartial)).resolves.toEqual([newer, final]);
  expect(markPartial).toHaveBeenCalledOnce();
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

test("deduplicates review comments without trusting conflicting parent IDs", async () => {
  const fetchImpl = createMockFetch([
    {
      status: 200,
      body: [
        { id: 8, body: "before", updated_at: "2026-01-02T00:00:00Z" },
        { id: 12, created_at: "2026-01-01T00:00:00Z" },
        { id: 9, in_reply_to_id: 8 },
      ],
      headers: { link: '<https://api.github.com/repos/acme/widgets/pulls/42/comments?page=2>; rel="next"' },
    },
    {
      status: 200,
      body: [
        { id: 8, body: "after", updated_at: "2026-01-03T00:00:00Z" },
        { id: 9, in_reply_to_id: 10 },
        { id: 10, body: "Another root", pull_request_url: "https://api.github.com/repos/acme/widgets/pulls/42" },
        { id: 11, pull_request_url: "https://api.github.com/repos/acme/widgets/pulls/43" },
        { id: 12, created_at: "2026-01-02T00:00:00Z" },
        { id: 13, pull_request_url: "https://github.acme.example/api/v3/repos/acme/widgets/pulls/42" },
        { id: 0 },
      ],
    },
  ]);
  const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
  const markPartial = vi.fn();
  await expect(api.listReviewComments({}, "pat", "acme", "widgets", 42, markPartial)).resolves.toMatchObject([
    { id: 8, body: "after" },
    { id: 10, body: "Another root" },
  ]);
  expect(markPartial).toHaveBeenCalledOnce();
});

describe("GitHub API - paginate helper", () => {
  test("aggregates every page and stops once a short page signals the end", async () => {
    const fetchImpl = createMockFetch([
      { status: 200, body: [{ id: 1 }, { id: 2 }] },
      { status: 200, body: [{ id: 3 }, { id: 4 }] },
      { status: 200, body: [{ id: 5 }] }, // short page (< perPage) => last page
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);

    const urls: string[] = [];
    const result = await api.paginate(
      (page) => {
        const url = `https://api.github.com/things?page=${page}`;
        urls.push(url);
        return url;
      },
      "pat",
      2,
    );

    expect(result).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(urls).toEqual([
      "https://api.github.com/things?page=1",
      "https://api.github.com/things?page=2",
      "https://api.github.com/things?page=3",
    ]);
  });

  test("stops immediately when the first page is empty", async () => {
    const fetchImpl = createMockFetch([{ status: 200, body: [] }]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);

    const result = await api.paginate((page) => `https://api.github.com/things?page=${page}`, "pat", 100);

    expect(result).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("stops when a page is exactly perPage-full followed by an empty page", async () => {
    // A full page never triggers the short-page early exit, so paginate must
    // fetch the next page and stop there once it comes back empty.
    const fetchImpl = createMockFetch([
      { status: 200, body: [{ id: 1 }, { id: 2 }] },
      { status: 200, body: [] },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);

    const result = await api.paginate((page) => `https://api.github.com/things?page=${page}`, "pat", 2);

    expect(result).toEqual([{ id: 1 }, { id: 2 }]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("GitHub API - paginated call sites use the shared paginate helper", () => {
  test("returns the fetched files and reports when a bounded review read reaches its page budget", async () => {
    const page = Array.from({ length: 100 }, (_, index) => ({ filename: `file-${index}.ts` }));
    const fetchImpl = createMockFetch([{ status: 200, body: page }]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    const onExhausted = vi.fn();
    await expect(
      api.listPullRequestFiles({}, "pat", "acme", "widgets", 42, undefined, { startPage: 4, pages: 1, onExhausted }),
    ).resolves.toEqual(page);
    expect(onExhausted).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(new URL(String(fetchImpl.mock.calls[0][0])).searchParams.get("page")).toBe("4");
  });

  test("stops a targeted file read as soon as the exact path is found", async () => {
    const first = Array.from({ length: 100 }, (_, index) => ({ filename: `file-${index}.ts` }));
    const wanted = { filename: "src/target.ts", patch: "@@ -1 +1 @@\n-before\n+after" };
    const second = [wanted, ...first.slice(1)];
    const fetchImpl = createMockFetch([
      { status: 200, body: first },
      { status: 200, body: second },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    const files = await api.listPullRequestFiles(
      {},
      "pat",
      "acme",
      "widgets",
      42,
      undefined,
      undefined,
      wanted.filename,
    );
    expect(files).toContainEqual(wanted);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test("listPullRequestFiles aggregates multi-page file lists identically to before", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ filename: `file-${i}.ts` }));
    const page2 = [{ filename: "last-file.ts" }];
    const fetchImpl = createMockFetch([
      { status: 200, body: page1 },
      { status: 200, body: page2 },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);

    const files = await api.listPullRequestFiles({}, "pat", "acme", "widgets", 42);

    expect(files).toHaveLength(101);
    expect(files[0]).toEqual({ filename: "file-0.ts" });
    expect(files[100]).toEqual({ filename: "last-file.ts" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion on mock call args
    const firstUrl = (fetchImpl.mock.calls[0][0] as any).toString();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion on mock call args
    const secondUrl = (fetchImpl.mock.calls[1][0] as any).toString();
    expect(firstUrl).toBe("https://api.github.com/repos/acme/widgets/pulls/42/files?per_page=100&page=1");
    expect(secondUrl).toBe("https://api.github.com/repos/acme/widgets/pulls/42/files?per_page=100&page=2");
  });

  test("reads a linked GitHub patch page through the original GHES repository", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json([{ filename: "first.ts" }], {
          headers: { link: '<https://github.acme.example/api/v3/repositories/123/pulls/42/files?page=2>; rel="next"' },
        }),
      )
      .mockResolvedValueOnce(Response.json([{ filename: "second.ts" }]));
    const api = createGitHubApi(fetchImpl);

    await expect(
      api.listPullRequestFiles({ apiBaseUrl: "https://github.acme.example/api/v3" }, "pat", "acme", "widgets", 42),
    ).resolves.toEqual([{ filename: "first.ts" }, { filename: "second.ts" }]);
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      "https://github.acme.example/api/v3/repos/acme/widgets/pulls/42/files?per_page=100&page=2",
      expect.objectContaining({ method: "GET" }),
    );
  });

  test.each([
    "/repos/acme/other/pulls/42/files?page=2",
    "/repositories/123/pulls/43/files?page=2",
    "/repos/acme/widgets/pulls/42/files?page=3",
    "/repos/acme/widgets/pulls/42/files?page=2&per_page=1",
    "/repos/acme/widgets/pulls/42/files?page=2&page=3",
    "/repos/acme/widgets/pulls/42/files?page=2&ref=another-head",
  ])("rejects a patch continuation outside the original request scope: %s", async (path) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json([{ filename: "first.ts" }], {
        headers: { link: `<https://api.github.com${path}>; rel="next"` },
      }),
    );
    const api = createGitHubApi(fetchImpl);

    await expect(api.listPullRequestFiles({}, "pat", "acme", "widgets", 42)).rejects.toThrow("original pull request");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  test("aborts a paginated pull request file read without returning a partial patch", async () => {
    const controller = new AbortController();
    const timeout = new DOMException("Patch verification timed out", "TimeoutError");
    const page = Array.from({ length: 100 }, (_, index) => ({ filename: `file-${index}.ts` }));
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(page))
      .mockImplementationOnce(
        async (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
          }),
      );
    const api = createGitHubApi(fetchImpl);

    const files = api.listPullRequestFiles({ id: "gh" }, "pat", "acme", "widgets", 42, controller.signal);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    controller.abort(timeout);
    await expect(files).rejects.toBe(timeout);
    const signals = fetchImpl.mock.calls.map(([, options]) => options?.signal);
    expect(signals[0]).toBeDefined();
    expect(signals[1]).toBe(signals[0]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test("branch pagination rejects a link for a different repository", async () => {
    const fetchImpl = createMockFetch([
      {
        status: 200,
        body: [{ name: "main" }],
        headers: { link: '<https://api.github.com/repos/acme/other/branches?page=2>; rel="next"' },
      },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);

    await expect(api.listBranches({}, "pat", "acme", "widgets")).rejects.toThrow("original branch list");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  test("branch listing rejects a response that arrives after its deadline", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    try {
      const api = createGitHubApi(async () => {
        deadline.abort(new Error("Branch listing expired"));
        return Response.json([{ name: "main" }]);
      });

      await expect(api.listBranches({}, "pat", "acme", "widgets")).rejects.toThrow("Branch listing expired");
    } finally {
      timeout.mockRestore();
    }
  });

  test("listBranches aggregates multi-page branch lists identically to before", async () => {
    const fetchImpl = createMockFetch([
      { status: 200, body: [{ name: "main" }, { name: "dev" }] },
      { status: 200, body: [{ name: "feature/x" }] },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);

    const branches = await api.listBranches({}, "pat", "acme", "widgets", { perPage: 2 });

    expect(branches).toEqual([{ name: "main" }, { name: "dev" }, { name: "feature/x" }]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion on mock call args
    const firstUrl = (fetchImpl.mock.calls[0][0] as any).toString();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion on mock call args
    const secondUrl = (fetchImpl.mock.calls[1][0] as any).toString();
    expect(firstUrl).toBe("https://api.github.com/repos/acme/widgets/branches?per_page=2&page=1");
    expect(secondUrl).toBe("https://api.github.com/repos/acme/widgets/branches?per_page=2&page=2");
  });
});

describe("GitHub API - 304 with evicted cache entry", () => {
  test("re-issues the request without If-None-Match when a 304 arrives with no cached entry", async () => {
    // Simulates the LRU-eviction race: a 304 comes back for a URL the cache
    // has no entry for (rather than actually triggering eviction under
    // concurrency, we just never populate the cache for this URL).
    const fetchImpl = createMockFetch([
      { status: 304, body: null },
      { status: 200, body: { id: 99 }, headers: { etag: '"fresh"' } },
    ]);

    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    const url = "https://api.github.com/repos/acme/widgets/pulls/1";

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion on untyped API response
    const result = (await api.requestJson(url, { token: "pat" })) as any;

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.id).toBe(99);
    // Neither call carries If-None-Match since nothing was ever cached for this URL
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion on mock call args
    expect((fetchImpl.mock.calls[0][1] as any).headers["If-None-Match"]).toBeUndefined();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test assertion on mock call args
    expect((fetchImpl.mock.calls[1][1] as any).headers["If-None-Match"]).toBeUndefined();
  });
});

test("refuses a review reply target ID that cannot be represented exactly in REST responses", async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  const api = createGitHubApi(fetchImpl);
  await expect(
    api.verifyReviewCommentReplyTarget({}, "pat", "acme", "widgets", 42, "9007199254740993"),
  ).rejects.toThrow("review thread could not be verified");
  expect(fetchImpl).not.toHaveBeenCalled();
});

test("rejects inexact GitHub receipt identities before making a request", async () => {
  const fetchImpl = createMockFetch([]);
  const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
  for (const receipt of [
    { kind: "issues", id: Number.MAX_SAFE_INTEGER + 1 },
    { kind: "pulls", id: 0 },
    { kind: "review", number: 42.5, id: 18 },
  ] as const) {
    await expect(api.readPullRequestWriteReceipt({}, "pat", "acme", "widgets", receipt)).rejects.toThrow(
      "Invalid GitHub write receipt identity",
    );
  }
  expect(fetchImpl).not.toHaveBeenCalled();
});

test("adds a reaction only after verifying the comment on the selected PR", async () => {
  const comment = { id: 8, pull_request_url: "https://api.github.com/repos/acme/widgets/pulls/42" };
  const fetchImpl = createMockFetch([
    { status: 200, body: comment },
    { status: 201, body: { id: 11, content: "heart", user: { id: 7 } } },
    { status: 200, body: { ...comment, pull_request_url: comment.pull_request_url.replace("/42", "/43") } },
  ]);
  const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
  const scope = vi.fn();
  const request = { commentId: 8, commentKind: "github-review-comment", reaction: "heart", present: true } as const;

  await api.setPullRequestCommentReaction({}, "pat", "acme", "widgets", 42, "7", request, scope);
  expect(fetchImpl.mock.calls[1]).toEqual([
    "https://api.github.com/repos/acme/widgets/pulls/comments/8/reactions",
    expect.objectContaining({ method: "POST", body: '{"content":"heart"}' }),
  ]);
  expect(scope).toHaveBeenCalledTimes(2);
  await expect(
    api.setPullRequestCommentReaction({}, "pat", "acme", "widgets", 42, "7", request, scope),
  ).rejects.toThrow("could not verify");
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  expect(scope).toHaveBeenCalledTimes(2);
});

test.each([201, 502])("reconciles an unconfirmed reaction using one read (HTTP %s)", async (status) => {
  const fetchImpl = createMockFetch([
    { status: 200, body: { id: 8, issue_url: "https://api.github.com/repos/acme/widgets/issues/42" } },
    { status, body: {} },
    { status: 200, body: [{ id: 14, content: "+1", user: { id: 7 } }] },
  ]);
  const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
  await api.setPullRequestCommentReaction(
    {},
    "pat",
    "acme",
    "widgets",
    42,
    "7",
    { commentId: 8, commentKind: "github-issue-comment", reaction: "+1", present: true },
    vi.fn(),
  );
  expect(fetchImpl.mock.calls.map(([, options]) => (options as RequestInit).method)).toEqual(["GET", "POST", "GET"]);
});

test.each([
  { status: 204, stillPresent: false },
  { status: 204, stillPresent: true },
  { status: 502, stillPresent: false },
  { status: 502, stillPresent: true },
])("verifies reaction removal after HTTP $status (still present: $stillPresent)", async ({ status, stillPresent }) => {
  const accountReaction = { id: 14, content: "+1", user: { id: 7 } };
  const fetchImpl = createMockFetch([
    { status: 200, body: { id: 8, issue_url: "https://api.github.com/repos/acme/widgets/issues/42" } },
    { status: 200, body: [accountReaction] },
    { status, body: status === 204 ? null : {} },
    { status: 200, body: stillPresent ? [accountReaction] : [] },
  ]);
  const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
  const removal = api.setPullRequestCommentReaction(
    {},
    "pat",
    "acme",
    "widgets",
    42,
    "7",
    { commentId: 8, commentKind: "github-issue-comment", reaction: "+1", present: false },
    vi.fn(),
  );
  if (stillPresent) {
    await expect(removal).rejects.toThrow("GitHub did not confirm the requested reaction");
  } else {
    await expect(removal).resolves.toBeUndefined();
  }
  expect(fetchImpl.mock.calls.map(([, options]) => (options as RequestInit).method)).toEqual([
    "GET",
    "GET",
    "DELETE",
    "GET",
  ]);
});

test("rechecks the connection before accepting an already-absent comment reaction", async () => {
  const fetchImpl = createMockFetch([
    { status: 200, body: { id: 8, issue_url: "https://api.github.com/repos/acme/widgets/issues/42" } },
    { status: 200, body: [] },
  ]);
  const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
  const changed = new Error("The GitHub connection changed");
  await expect(
    api.setPullRequestCommentReaction(
      {},
      "pat",
      "acme",
      "widgets",
      42,
      "1",
      { commentId: 8, commentKind: "github-issue-comment", reaction: "+1", present: false },
      () => {
        throw changed;
      },
    ),
  ).rejects.toBe(changed);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

test.each([true, false])("rechecks the connection after a successful reaction write (present: %s)", async (present) => {
  const reaction = { id: 14, content: "+1", user: { id: 7 } };
  const fetchImpl = createMockFetch([
    { status: 200, body: { id: 8, issue_url: "https://api.github.com/repos/acme/widgets/issues/42" } },
    ...(present
      ? [{ status: 201, body: reaction }]
      : [
          { status: 200, body: [reaction] },
          { status: 204, body: null },
        ]),
  ]);
  const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
  const changed = new Error("The GitHub connection changed");
  const scope = vi
    .fn()
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {
      throw changed;
    });
  await expect(
    api.setPullRequestCommentReaction(
      {},
      "pat",
      "acme",
      "widgets",
      42,
      "7",
      { commentId: 8, commentKind: "github-issue-comment", reaction: "+1", present },
      scope,
    ),
  ).rejects.toBe(changed);
  expect(fetchImpl).toHaveBeenCalledTimes(present ? 2 : 3);
});

test.each([false, true])(
  "removes only an unambiguous authenticated account reaction (conflict: %s)",
  async (conflict) => {
    const fetchImpl = createMockFetch([
      { status: 200, body: { id: 8, issue_url: "https://api.github.com/repos/acme/widgets/issues/42" } },
      {
        status: 200,
        body: [
          { id: conflict ? 14 : 13, content: "+1", user: { id: 9 } },
          { id: 14, content: "+1", user: { id: 7 } },
        ],
      },
      { status: 204, body: null },
      { status: 200, body: [{ id: 13, content: "+1", user: { id: 9 } }] },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    const scope = vi.fn();
    const removal = api.setPullRequestCommentReaction(
      {},
      "pat",
      "acme",
      "widgets",
      42,
      "7",
      { commentId: 8, commentKind: "github-issue-comment", reaction: "+1", present: false },
      scope,
    );
    if (conflict) {
      await expect(removal).rejects.toThrow("could not verify your reaction");
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(scope).not.toHaveBeenCalled();
      return;
    }
    await removal;
    expect(fetchImpl.mock.calls[2]).toEqual([
      "https://api.github.com/repos/acme/widgets/issues/comments/8/reactions/14",
      expect.objectContaining({ method: "DELETE" }),
    ]);
    expect(scope).toHaveBeenCalledTimes(3);
  },
);

describe("GitHub pull request actions", () => {
  test("reads all check runs from the paginated check-runs response envelope", async () => {
    const fetchImpl = createMockFetch([
      { status: 200, body: { total_count: 101, check_runs: Array.from({ length: 100 }, (_, id) => ({ id })) } },
      { status: 200, body: { total_count: 101, check_runs: [{ id: 100 }] } },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);

    const checks = await api.listCheckRuns({}, "pat", "acme", "widgets", "head-sha");

    expect(checks).toHaveLength(101);
    expect(checks.at(-1)).toEqual({ id: 100 });
    expect(fetchImpl.mock.calls[0][0] as string).toContain("/commits/head-sha/check-runs?per_page=100&page=1");
    expect(fetchImpl.mock.calls[1][0] as string).toContain("/commits/head-sha/check-runs?per_page=100&page=2");
  });

  test("binds an approval review to the expected commit", async () => {
    const fetchImpl = createMockFetch([{ status: 200, body: { state: "APPROVED" } }]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);

    await api.submitReview({}, "pat", "acme", "widgets", 42, {
      event: "APPROVE",
      commitId: "expected-head",
    });

    const [, options] = fetchImpl.mock.calls[0] as unknown as [string, { body: string }];
    expect(JSON.parse(options.body)).toEqual({ event: "APPROVE", commit_id: "expected-head" });
  });

  test("sends left-side and range comments in one review pinned to the expected commit", async () => {
    const fetchImpl = createMockFetch([{ status: 200, body: { id: 80, state: "CHANGES_REQUESTED" } }]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);

    await expect(
      api.submitReview({}, "pat", "acme", "widgets", 42, {
        event: "REQUEST_CHANGES",
        body: "Please review these two changes.",
        commitId: "expected-head",
        comments: [
          { body: "Keep this line", path: "removed.txt", side: "LEFT", line: 7 },
          { body: "Simplify this block", path: "new-name.txt", side: "RIGHT", startLine: 10, line: 12 },
        ],
      }),
    ).resolves.toEqual({ id: 80, state: "CHANGES_REQUESTED" });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, options] = fetchImpl.mock.calls[0] as unknown as [string, { method: string; body: string }];
    expect(url).toBe("https://api.github.com/repos/acme/widgets/pulls/42/reviews");
    expect(options.method).toBe("POST");
    expect(JSON.parse(options.body)).toEqual({
      event: "REQUEST_CHANGES",
      body: "Please review these two changes.",
      commit_id: "expected-head",
      comments: [
        { body: "Keep this line", path: "removed.txt", side: "LEFT", line: 7 },
        {
          body: "Simplify this block",
          path: "new-name.txt",
          side: "RIGHT",
          start_line: 10,
          start_side: "RIGHT",
          line: 12,
        },
      ],
    });
  });

  test("propagates a pending-review conflict without sending separate comments", async () => {
    const message = "A pending review already exists";
    const fetchImpl = createMockFetch([{ status: 422, body: { message } }]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);

    await expect(
      api.submitReview({}, "pat", "acme", "widgets", 42, {
        event: "APPROVE",
        commitId: "expected-head",
        comments: [{ body: "Worth keeping", path: "file.ts", side: "RIGHT", line: 7 }],
      }),
    ).rejects.toMatchObject({ status: 422 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test.each(["deadline", "revocation"] as const)(
    "interrupts an inline review on %s and does not retry the POST",
    async (interruption) => {
      const controller = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(controller.signal);
      const timeoutError = new DOMException("Review request timed out", "TimeoutError");
      const fetchImpl = vi.fn<typeof fetch>(
        async (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (!signal) {
              reject(new Error("Missing GitHub review abort signal"));
              return;
            }
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      );
      const api = createGitHubApi(fetchImpl);
      const connection = { id: "gh", profileId: "work" };
      try {
        const pending = api.submitReview(connection, "pat", "acme", "widgets", 42, {
          event: "COMMENT",
          body: "Review notes",
          commitId: "expected-head",
          comments: [{ body: "Worth keeping", path: "file.ts", side: "RIGHT", line: 7 }],
        });
        expect(timeout).toHaveBeenCalledExactlyOnceWith(15_000);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        if (interruption === "deadline") {
          controller.abort(timeoutError);
          await expect(pending).rejects.toBe(timeoutError);
        } else {
          api.forgetConnectionSession(connection.id, connection.profileId);
          await expect(pending).rejects.toMatchObject({ name: "AbortError" });
        }
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ method: "POST" });
      } finally {
        timeout.mockRestore();
      }
    },
  );

  test.each(["merge", "close", "draft"] as const)(
    "cancels the %s request when its GitHub connection is removed",
    async (action) => {
      const timeout = vi.spyOn(AbortSignal, "timeout");
      const fetchImpl = vi.fn<typeof fetch>(
        async (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (!signal) {
              reject(new Error("Missing GitHub action abort signal"));
              return;
            }
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      );
      const api = createGitHubApi(fetchImpl);
      const connection = { id: "gh", profileId: "work" };
      try {
        const run = {
          merge: () => api.mergePullRequest(connection, "pat", "acme", "widgets", 42, "head-sha"),
          close: () => api.updatePullRequestState(connection, "pat", "acme", "widgets", 42, "closed"),
          draft: () => api.setPullRequestDraft(connection, "pat", "node-id", true),
        }[action];
        const pending = run();
        expect(timeout).toHaveBeenCalledWith(15_000);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        api.forgetConnectionSession(connection.id, connection.profileId);
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
        expect(fetchImpl).toHaveBeenCalledTimes(1);
      } finally {
        timeout.mockRestore();
      }
    },
  );

  test.each([
    { repository: { full_name: "Acme/Widgets", permissions: { push: true } }, access: "confirmed" },
    { repository: { full_name: "acme/widgets", permissions: { push: false } }, access: "denied" },
    { repository: { full_name: "another/widgets", permissions: { push: true } }, access: "unknown" },
    { repository: { full_name: "acme/widgets" }, access: "unknown" },
  ])("returns $access Actions repository write access with the catalog", async ({ repository, access }) => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) =>
      Response.json(String(url).includes("/actions/workflows") ? { workflows: [], total_count: 0 } : repository),
    );
    const api = createGitHubApi(fetchImpl);
    const result = await api.getActionsCatalog({ id: "gh" }, "pat", {
      kind: "workflows",
      connectionId: "gh",
      repository: "acme/widgets",
    });
    expect(result).toMatchObject({ kind: "workflows", items: [], repositoryWriteAccess: access });
  });

  test("skips the repository read for write access when the caller does not return it", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) =>
      Response.json(
        String(url).includes("/actions/workflows")
          ? { workflows: [], total_count: 0 }
          : { full_name: "acme/widgets", permissions: { push: true } },
      ),
    );
    const api = createGitHubApi(fetchImpl);
    const request = { kind: "workflows", connectionId: "gh", repository: "acme/widgets" } as const;
    await api.getActionsCatalog({ id: "gh" }, "pat", request);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    fetchImpl.mockClear();
    const result = await api.getActionsCatalog({ id: "gh" }, "pat", { ...request, skipWriteAccess: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0][0])).toContain("/actions/workflows");
    expect(result).toMatchObject({ kind: "workflows", items: [], repositoryWriteAccess: "unknown" });
  });

  test("merges only when the expected head SHA matches", async () => {
    const fetchImpl = createMockFetch([{ status: 200, body: { merged: true } }]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);

    await api.mergePullRequest({}, "pat", "acme", "widgets", 42, "head-sha");

    const [url, options] = fetchImpl.mock.calls[0] as unknown as [string, { method: string; body: string }];
    expect(url).toBe("https://api.github.com/repos/acme/widgets/pulls/42/merge");
    expect(options.method).toBe("PUT");
    expect(JSON.parse(options.body)).toEqual({ sha: "head-sha", merge_method: "merge" });
  });

  test("uses GraphQL for draft and auto-merge mutations on GitHub Enterprise", async () => {
    const fetchImpl = createMockFetch([
      { status: 200, body: { data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } } } },
      {
        status: 200,
        body: { data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: "now" } } } } },
      },
      { status: 200, body: { data: { node: { id: "node-id" } } } },
    ]);
    const auditLogger = vi.fn();
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch, { auditLogger });
    const connection = { apiBaseUrl: "https://github.example/api/v3" };

    await api.setPullRequestDraft(connection, "pat", "node-id", true);
    await api.setPullRequestAutoMerge(connection, "pat", "node-id", true, "squash", "expected-head");

    await api.getPullRequestActionDetails(connection, "pat", "private-node-id");

    const [draftUrl, draftOptions] = fetchImpl.mock.calls[0] as unknown as [string, { method: string; body: string }];
    const [autoMergeUrl, autoMergeOptions] = fetchImpl.mock.calls[1] as unknown as [
      string,
      { method: string; body: string },
    ];
    expect(draftUrl).toBe("https://github.example/api/graphql");
    expect(autoMergeUrl).toBe(draftUrl);
    expect(draftOptions.method).toBe("POST");
    expect(JSON.parse(draftOptions.body).variables).toEqual({ input: { pullRequestId: "node-id" } });
    expect(JSON.parse(autoMergeOptions.body).query).toContain("enablePullRequestAutoMerge");
    expect(JSON.parse(autoMergeOptions.body).variables).toEqual({
      input: { pullRequestId: "node-id", mergeMethod: "SQUASH", expectedHeadOid: "expected-head" },
    });
    const audit = auditLogger.mock.calls.map(([entry]) => entry);
    expect(audit.map(({ classification }) => classification)).toEqual([
      { operation: "ConvertPullRequestToDraft", category: "write", resourceType: "graphql" },
      { operation: "EnablePullRequestAutoMerge", category: "write", resourceType: "graphql" },
      { operation: "PullRequestActionDetails", category: "read", resourceType: "graphql" },
    ]);
    expect(JSON.stringify(audit)).not.toMatch(/private-node-id|expected-head|variables|\$input/);
  });

  test.each([
    [true, "resolveReviewThread"],
    [false, "unresolveReviewThread"],
  ] as const)(
    "confirms the thread identity and result of a GitHub GraphQL mutation (%s)",
    async (resolved, mutation) => {
      const fetchImpl = createMockFetch([
        { status: 200, body: { data: { [mutation]: { thread: { id: "thread-id", isResolved: resolved } } } } },
        { status: 200, body: { data: { [mutation]: { thread: { id: "other-thread", isResolved: resolved } } } } },
      ]);
      const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
      await api.setReviewThreadResolved({}, "pat", "thread-id", resolved);
      await expect(api.setReviewThreadResolved({}, "pat", "thread-id", resolved)).rejects.toThrow("did not confirm");
      const [, options] = fetchImpl.mock.calls[0] as unknown as [string, { body: string }];
      const body = JSON.parse(options.body);
      expect(body.query).toContain(`${mutation}(input: {threadId: $id})`);
      expect(body.variables).toEqual({ id: "thread-id" });
    },
  );

  test.each([
    [true, "markFileAsViewed"],
    [false, "unmarkFileAsViewed"],
  ] as const)("sends the confirmed PR node and file path for viewed state %s", async (viewed, mutation) => {
    const fetchImpl = createMockFetch([
      { status: 200, body: { data: { [mutation]: { pullRequest: { id: "pr-node" } } } } },
      { status: 200, body: { data: { [mutation]: { pullRequest: { id: "other-node" } } } } },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    await api.setFileViewed({}, "pat", "pr-node", "src/file.ts", viewed);
    await expect(api.setFileViewed({}, "pat", "pr-node", "src/file.ts", viewed)).rejects.toThrow("did not confirm");
    const [, options] = fetchImpl.mock.calls[0] as unknown as [string, { body: string }];
    const body = JSON.parse(options.body);
    expect(body.query).toContain(`${mutation}(input:`);
    expect(body.variables).toEqual({ id: "pr-node", path: "src/file.ts" });
  });

  test.each([
    ["viewed state", (api) => api.setFileViewed({}, "pat", "pr-node", "src/file.ts", true)],
    ["review thread", (api) => api.setReviewThreadResolved({}, "pat", "thread-node", true)],
    [
      "merge queue enrollment",
      (api) =>
        api.enqueuePullRequest({}, "pat", {
          nodeId: "pr-node",
          headSha: "expected-head",
          baseSha: "base",
          baseBranch: "main",
        }),
    ],
    ["closing a PR", (api) => api.updatePullRequestState({}, "pat", "acme", "repo", 42, "closed")],
    ["merging a PR", (api) => api.mergePullRequest({}, "pat", "acme", "repo", 42, "head")],
    ["marking a PR ready", (api) => api.setPullRequestDraft({}, "pat", "pr-node", false)],
    ["enabling auto-merge", (api) => api.setPullRequestAutoMerge({}, "pat", "pr-node", true, "merge", "head")],
    [
      "requesting a reviewer",
      (api) => api.requestPullRequestReviewer({}, "pat", "acme", "repo", 42, "reviewer", false),
    ],
    [
      "rerequesting a reviewer",
      (api) => api.requestPullRequestReviewer({}, "pat", "acme", "repo", 42, "reviewer", true),
    ],
    ["rerunning a check suite", (api) => api.rerunCheckSuite({}, "pat", "acme", "repo", 42)],
  ] satisfies Array<[string, (api: ReturnType<typeof createGitHubApi>) => Promise<unknown>]>)(
    "uses the shared write deadline for %s",
    async (_action, write) => {
      const deadline = AbortSignal.abort(new DOMException("Write timed out", "TimeoutError"));
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline);
      const fetchImpl = vi.fn<typeof fetch>();
      const api = createGitHubApi(fetchImpl);
      try {
        await expect(write(api)).rejects.toBe(deadline.reason);
        expect(timeout).toHaveBeenCalledExactlyOnceWith(15_000);
        expect(fetchImpl).not.toHaveBeenCalled();
      } finally {
        timeout.mockRestore();
      }
    },
  );

  test.each([
    [
      "viewed state",
      (api) => api.setFileViewed({}, "pat", "pr-node", "src/file.ts", true),
      { data: { markFileAsViewed: { pullRequest: { id: "pr-node" } } } },
    ],
    ["closing a PR", (api) => api.updatePullRequestState({}, "pat", "acme", "repo", 42, "closed"), { state: "closed" }],
    ["merging a PR", (api) => api.mergePullRequest({}, "pat", "acme", "repo", 42, "head"), { merged: true }],
    [
      "enrolling a PR",
      (api) =>
        api.enqueuePullRequest({}, "pat", { nodeId: "pr-node", headSha: "head", baseSha: "base", baseBranch: "main" }),
      {
        data: {
          enqueuePullRequest: { mergeQueueEntry: { id: "entry", pullRequest: { id: "pr-node", headRefOid: "head" } } },
        },
      },
    ],
    [
      "publishing a PR comment",
      (api) => api.createIssueComment({}, "pat", "acme", "repo", 42, "Comment"),
      { id: 700, body: "Comment" },
    ],
    [
      "publishing a PR review",
      (api) => api.submitReview({}, "pat", "acme", "repo", 42, { event: "APPROVE" }),
      { id: 701, state: "APPROVED" },
    ],
    [
      "requesting a reviewer",
      (api) => api.requestPullRequestReviewer({}, "pat", "acme", "repo", 42, "reviewer", false),
      { number: 42, requested_reviewers: [{ id: 702, login: "reviewer" }] },
    ],
    [
      "adding a label",
      (api) => api.addPullRequestEntries({}, "pat", "acme", "repo", 42, "labels", ["Bug"]),
      [{ name: "Bug" }],
    ],
    ["rerequesting a check suite", (api) => api.rerunCheckSuite({}, "pat", "acme", "repo", 98), {}],
    [
      "creating a PR",
      (api) =>
        api.createPullRequest({}, "pat", "acme", "repo", {
          title: "PR",
          head: "feature",
          base: "main",
        }),
      { number: 42, html_url: "https://github.com/acme/repo/pull/42" },
    ],
  ] satisfies Array<[string, (api: ReturnType<typeof createGitHubApi>) => Promise<unknown>, unknown]>)(
    "leaves %s unconfirmed when the receipt arrives after its deadline",
    async (_action, write, receipt) => {
      const controller = new AbortController();
      const reason = new Error("PR write expired");
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(controller.signal);
      const fetchImpl = vi.fn(async () => {
        controller.abort(reason);
        return Response.json(receipt);
      });
      try {
        const api = createGitHubApi(fetchImpl);
        await expect(write(api)).rejects.toBe(reason);
        expect(fetchImpl).toHaveBeenCalledOnce();
      } finally {
        timeout.mockRestore();
      }
    },
  );

  test("surfaces GraphQL mutation errors returned with HTTP 200", async () => {
    const fetchImpl = createMockFetch([{ status: 200, body: { errors: [{ message: "Auto-merge is unavailable" }] } }]);
    const auditLogger = vi.fn();
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch, { auditLogger });

    await expect(api.setPullRequestAutoMerge({}, "pat", "node-id", true)).rejects.toThrow("Auto-merge is unavailable");
    expect(auditLogger).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        statusCode: 200,
        success: false,
        classification: { operation: "EnablePullRequestAutoMerge", category: "write", resourceType: "graphql" },
      }),
    );
    expect(JSON.stringify(auditLogger.mock.calls)).not.toContain("Auto-merge is unavailable");
  });
});

describe("GitHub API conditional requests", () => {
  test("partitions validators by connection, profile, credentials, and representation", async () => {
    const fetchImpl = createMockFetch([
      { status: 200, body: { id: 1 }, headers: { etag: '"first"' } },
      { status: 200, body: { id: 2 } },
      { status: 200, body: { id: 3 } },
      { status: 200, body: { id: 4 } },
      { status: 200, body: { id: 5 } },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    const connection = { id: "first", profileId: "work" };
    const getPr = (conn: typeof connection, token = "shared-token") =>
      api.getPullRequest(conn, token, "acme", "widgets", 42);

    await expect(getPr(connection)).resolves.toEqual({ id: 1 });
    await expect(getPr({ ...connection, id: "second" })).resolves.toEqual({ id: 2 });
    await expect(getPr({ ...connection, profileId: "personal" })).resolves.toEqual({ id: 3 });
    await expect(getPr(connection, "rotated-token")).resolves.toEqual({ id: 4 });
    await expect(getPr(connection)).resolves.toEqual({ id: 5 });

    const validators = fetchImpl.mock.calls.map(
      ([, options]) =>
        (options as RequestInit).headers && new Headers((options as RequestInit).headers).get("If-None-Match"),
    );
    expect(validators).toEqual([null, null, null, null, null]);

    const url = "https://api.github.com/repos/acme/widgets/pulls/42";
    const representations = createMockFetch([
      { status: 200, body: { id: 1 }, headers: { etag: '"json"' } },
      { status: 200, body: "rendered" },
    ]);
    const rest = createGitHubApi(representations as unknown as typeof fetch);
    await rest.requestJson(url, { token: "shared-token" });
    await rest.requestJson(url, { token: "shared-token", accept: "application/vnd.github.html+json" });
    expect(new Headers((representations.mock.calls[1][1] as RequestInit).headers).has("If-None-Match")).toBe(false);
  });

  test("does not cache a response that arrives after its request was cancelled", async () => {
    const controller = new AbortController();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => {
        controller.abort();
        return Response.json({ id: 1 }, { headers: { etag: '"cancelled"' } });
      })
      .mockResolvedValueOnce(Response.json({ id: 2 }));
    const api = createGitHubApi(fetchImpl);
    const url = "https://api.github.com/user";

    await expect(api.requestJson(url, { signal: controller.signal })).rejects.toHaveProperty("name", "AbortError");
    await expect(api.requestJson(url)).resolves.toEqual({ id: 2 });
    expect(new Headers(fetchImpl.mock.calls[1][1]?.headers).has("If-None-Match")).toBe(false);
  });

  test("preserves rate-limit metadata while keeping SSO authorization URLs out of error fields", async () => {
    const fetchImpl = createMockFetch([
      {
        status: 403,
        body: { message: "Restricted" },
        headers: {
          "x-github-request-id": "request-1",
          "x-github-sso": "required; url=https://github.com/orgs/acme/sso",
          "retry-after": "120",
          "x-ratelimit-resource": "search",
        },
      },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    await expect(api.getAuthenticatedUser({ apiBaseUrl: "https://ghe.example/api/v3" }, "pat")).rejects.toMatchObject({
      name: "GitHubHttpError",
      status: 403,
      requestId: "request-1",
      requiresSso: true,
      rateLimitResource: "search",
      retryAfter: "120",
    });
    const options = fetchImpl.mock.calls[0][1] as RequestInit;
    expect(options.redirect).toBe("error");
    expect(new Headers(options.headers).has("X-GitHub-Api-Version")).toBe(false);
  });
});

describe("GitHub API Link pagination", () => {
  const searchUrl = "https://api.github.com/search/issues?q=is%3Apr&per_page=100&sort=updated&order=desc";

  test("keeps the first copy of overlapping inbox results and marks the search incomplete", async () => {
    const fetchImpl = createMockFetch([
      {
        status: 200,
        body: { items: [{ id: 1 }, { id: 2, title: "First page" }] },
        headers: { link: `<${searchUrl}&page=2>; rel="next"` },
      },
      { status: 200, body: { items: [{ id: 2, title: "Second page" }, { id: 3 }] } },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    const onPartial = vi.fn();
    await expect(api.searchPullRequests({ id: "inbox" }, "pat", "is:pr", onPartial)).resolves.toEqual([
      { id: 1 },
      { id: 2, title: "First page" },
      { id: 3 },
    ]);
    expect(onPartial).toHaveBeenCalledOnce();
  });

  test("rejects a malformed first inbox search page", async () => {
    const fetchImpl = createMockFetch([{ status: 200, body: { items: null } }]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    await expect(api.searchPullRequests({ id: "inbox" }, "pat", "is:pr")).rejects.toThrow(
      "invalid pull request search page",
    );
  });

  test("reads at most two inbox search pages with the original query and sort", async () => {
    const fetchImpl = createMockFetch([
      {
        status: 200,
        body: { items: [{ id: 1 }] },
        headers: {
          link: '<https://api.github.com/search/issues?page=2&order=desc&sort=updated&q=is:pr&per_page=100>; rel="next"',
        },
      },
      { status: 200, body: { items: [{ id: 2 }] }, headers: { link: `<${searchUrl}&page=3>; rel="next"` } },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    const onPartial = vi.fn();
    await expect(api.searchPullRequests({ id: "inbox" }, "pat", "is:pr", onPartial)).resolves.toEqual([
      { id: 1 },
      { id: 2 },
    ]);
    expect(onPartial).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([searchUrl, `${searchUrl}&page=2`]);
  });

  test("keeps the first page when GitHub reports incomplete search results", async () => {
    const fetchImpl = createMockFetch([
      {
        status: 200,
        body: { items: [{ id: 1 }], incomplete_results: true },
        headers: { link: `<${searchUrl}&page=2>; rel="next"` },
      },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    const onPartial = vi.fn();
    await expect(api.searchPullRequests({ id: "inbox" }, "pat", "is:pr", onPartial)).resolves.toEqual([{ id: 1 }]);
    expect(onPartial).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("rejects a search link with a changed query before sending a request", async () => {
    const fetchImpl = createMockFetch([
      {
        status: 200,
        body: { items: [] },
        headers: { link: `<${searchUrl.replace("is%3Apr", "is%3Aissue")}&page=2>; rel="next"` },
      },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    await expect(api.searchPullRequests({ id: "inbox" }, "pat", "is:pr")).rejects.toThrow(
      "changed the pull request search",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("reuses cached next links on a 304 and follows them even on short pages", async () => {
    const first = "https://api.github.com/things?page=1";
    const next = "https://api.github.com/things?cursor=next";
    const fetchImpl = createMockFetch([
      { status: 200, body: [1], headers: { link: `<${next}>; rel="next"`, etag: '"first"' } },
      { status: 200, body: [2] },
      { status: 304, body: null },
      { status: 200, body: [2] },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    for (let i = 0; i < 2; i++) {
      await expect(api.paginate(() => first, "pat", 100)).resolves.toEqual([1, 2]);
    }
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([first, next, first, next]);
  });

  test("rejects a next page on another origin before sending a request", async () => {
    const fetchImpl = createMockFetch([
      { status: 200, body: [1], headers: { link: '<https://other.example/items>; rel="next"' } },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    await expect(api.paginate(() => "https://api.github.com/items", "pat", 100)).rejects.toThrow("different origin");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

test("rotating a GitHub connection invalidates its in-flight conditional read", async () => {
  let finishOldRead!: (value: Response) => void;
  const oldRead = new Promise<Response>((resolve) => {
    finishOldRead = resolve;
  });
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ id: 1 }, { headers: { etag: '"old"' } }))
    .mockReturnValueOnce(oldRead)
    .mockResolvedValueOnce(Response.json({ id: 2 }));
  const api = createGitHubApi(fetchImpl);
  const connection = { id: "rotation", profileId: "work" };
  const getPr = (token: string) => api.getPullRequest(connection, token, "acme", "repo", 7);
  await getPr("old");
  const pending = getPr("old");
  const rejected = expect(pending).rejects.toHaveProperty("name", "AbortError");

  await expect(getPr("new")).resolves.toEqual({ id: 2 });
  finishOldRead(new Response(null, { status: 304 }));
  await rejected;
  expect(new Headers(fetchImpl.mock.calls[1][1]?.headers).get("If-None-Match")).toBe('"old"');
  expect(new Headers(fetchImpl.mock.calls[2][1]?.headers).has("If-None-Match")).toBe(false);
});

test("cancels a late identity read when its GitHub connection is forgotten", async () => {
  let finish!: (response: Response) => void;
  const fetchImpl = vi.fn<typeof fetch>().mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  const api = createGitHubApi(fetchImpl);
  const connection = { id: "gh", profileId: "work" };
  const result = expect(api.getAuthenticatedUser(connection, "token")).rejects.toHaveProperty("name", "AbortError");
  api.forgetConnectionSession(connection.id, connection.profileId);
  expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true);
  finish(Response.json({ id: 7, login: "old-account" }));
  await result;
});

test("forgetting a GitHub connection aborts only that profile session and drops its validator", async () => {
  let finishWork!: (response: Response) => void;
  let finishPersonal!: (response: Response) => void;
  const waitingWork = new Promise<Response>((resolve) => {
    finishWork = resolve;
  });
  const waitingPersonal = new Promise<Response>((resolve) => {
    finishPersonal = resolve;
  });
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ id: 1 }, { headers: { etag: '"work"' } }))
    .mockResolvedValueOnce(Response.json({ id: 2 }, { headers: { etag: '"personal"' } }))
    .mockReturnValueOnce(waitingWork)
    .mockReturnValueOnce(waitingPersonal)
    .mockResolvedValueOnce(Response.json({ id: 3 }));
  const api = createGitHubApi(fetchImpl);
  const target = { id: "shared", profileId: "work" };
  const read = (profileId: string) => api.getPullRequest({ ...target, profileId }, "token", "acme", "repo", 7);
  await read("work");
  await read("personal");
  const pendingWork = expect(read("work")).rejects.toHaveProperty("name", "AbortError");
  const pendingPersonal = expect(read("personal")).resolves.toEqual({ id: 2 });

  api.forgetConnectionSession(target.id, "work");
  expect(fetchImpl.mock.calls[2][1]?.signal?.aborted).toBe(true);
  expect(fetchImpl.mock.calls[3][1]?.signal?.aborted).toBe(false);
  finishWork(new Response(null, { status: 304 }));
  finishPersonal(new Response(null, { status: 304 }));
  await Promise.all([pendingWork, pendingPersonal]);
  await expect(read("work")).resolves.toEqual({ id: 3 });
  expect(new Headers(fetchImpl.mock.calls[4][1]?.headers).has("If-None-Match")).toBe(false);
});

test("throttles only the affected resource for a primary limit and the whole session for a secondary limit", async () => {
  const fetchImpl = createMockFetch([
    {
      status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-resource": "search", "retry-after": "120" },
      body: { message: "rate limited" },
    },
    { status: 200, body: { id: 1 } },
    { status: 429, headers: { "retry-after": "120" }, body: { message: "secondary limit" } },
    { status: 200, body: { id: 2 } },
  ]);
  const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
  const primary = { id: "primary" };
  const secondary = { id: "secondary" };
  await expect(api.searchPullRequests(primary, "token", "is:pr")).rejects.toMatchObject({ cooldown: "primary" });
  await expect(api.searchPullRequests(primary, "token", "is:pr")).rejects.toMatchObject({ cooldown: "primary" });
  await expect(api.getPullRequest(primary, "token", "acme", "repo", 1)).resolves.toEqual({ id: 1 });
  await expect(api.getPullRequest(secondary, "token", "acme", "repo", 1)).rejects.toMatchObject({
    cooldown: "secondary",
  });
  await expect(api.searchPullRequests(secondary, "token", "is:pr")).rejects.toMatchObject({ cooldown: "secondary" });
  await expect(api.getPullRequest(secondary, "rotated-token", "acme", "repo", 1)).resolves.toEqual({ id: 2 });
  expect(fetchImpl).toHaveBeenCalledTimes(4);
});

describe("GraphQL rate limit reported as HTTP 200", () => {
  const revision = { headSha: "head", baseSha: "base" };
  const threadsPage = {
    data: {
      node: {
        id: "pr-node",
        headRefOid: "head",
        baseRefOid: "base",
        reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      },
    },
  };

  test("starts the GraphQL cooldown and fails locally until the reset", async () => {
    const start = Date.parse("2026-12-09T10:00:00Z");
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const fetchImpl = createMockFetch([
        {
          status: 200,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-resource": "graphql",
            "x-ratelimit-reset": String(start / 1000 + 600),
          },
          body: { data: null, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] },
        },
        { status: 200, body: { id: 1 } },
        { status: 200, body: threadsPage },
      ]);
      const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
      const connection = { id: "work" };
      const read = () => api.getReviewThreadMetadata(connection, "token", "pr-node", revision);
      const limited = await read().catch((error: unknown) => error);
      expect(limited).toMatchObject({ status: 200, cooldown: "primary", retryAt: start + 600_000 });
      await expect(read()).rejects.toBe(limited);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await expect(api.getPullRequest(connection, "token", "acme", "repo", 1)).resolves.toEqual({ id: 1 });
      now.mockReturnValue(start + 600_001);
      await expect(read()).resolves.toEqual({ metadata: new Map(), partial: false });
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally {
      now.mockRestore();
    }
  });

  test("leaves other GraphQL errors to the caller without a cooldown", async () => {
    const fetchImpl = createMockFetch([
      {
        status: 200,
        headers: { "x-ratelimit-remaining": "4999", "x-ratelimit-resource": "graphql" },
        body: { ...threadsPage, errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }] },
      },
      { status: 200, body: threadsPage },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    const read = () => api.getReviewThreadMetadata({ id: "work" }, "token", "pr-node", revision);
    await expect(read()).resolves.toEqual({ metadata: new Map(), partial: true });
    await expect(read()).resolves.toEqual({ metadata: new Map(), partial: false });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test("does not turn an executed mutation's unrelated error on the last point into a rate limit", async () => {
    const fetchImpl = createMockFetch([
      {
        status: 200,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-resource": "graphql" },
        body: {
          data: { resolveReviewThread: { thread: { id: "thread", isResolved: true } } },
          errors: [{ type: "FORBIDDEN", path: ["resolveReviewThread", "thread", "isResolved"] }],
        },
      },
      {
        status: 200,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-resource": "graphql" },
        body: { data: null, errors: [{ type: "FORBIDDEN", path: ["resolveReviewThread"] }] },
      },
      { status: 200, body: { data: { resolveReviewThread: { thread: { id: "thread", isResolved: true } } } } },
    ]);
    const api = createGitHubApi(fetchImpl as unknown as typeof fetch);
    const resolve = () => api.setReviewThreadResolved({ id: "work" }, "token", "thread", true);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failure = await resolve().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toHaveProperty("cooldown");
    }
    await expect(resolve()).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});
