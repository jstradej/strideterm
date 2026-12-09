import { expect, test, vi } from "vitest";
import { readGitHubViewedFiles } from "./github-viewed-files.js";

const revision = { headSha: "head", baseSha: "base" };

function page(path: string, next: string | null, base = revision.baseSha, viewerViewedState = "VIEWED") {
  return {
    data: {
      node: {
        id: "pr-node",
        headRefOid: revision.headSha,
        baseRefOid: base,
        files: {
          nodes: [{ path, viewerViewedState }],
          pageInfo: { hasNextPage: next !== null, endCursor: next },
        },
      },
    },
  };
}

test("reads viewed state with a bounded cursor and stops if the cursor repeats", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(page("src/a.ts", "next"))
    .mockResolvedValueOnce(page("src/b.ts", "next"));

  await expect(readGitHubViewedFiles(request, "pr-node", revision)).resolves.toEqual(
    new Map([
      ["src/a.ts", "VIEWED"],
      ["src/b.ts", "VIEWED"],
    ]),
  );
  expect(request.mock.calls.map(([, variables]) => variables)).toEqual([
    { id: "pr-node", cursor: null },
    { id: "pr-node", cursor: "next" },
  ]);
});

test("discards previously loaded viewed states when the base changes during pagination", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(page("src/a.ts", "next"))
    .mockResolvedValueOnce(page("src/b.ts", null, "different-base"));
  await expect(readGitHubViewedFiles(request, "pr-node", revision)).resolves.toEqual(new Map());
});

test("does not use viewed data from a GraphQL response that contains errors", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(page("src/a.ts", "next"))
    .mockResolvedValueOnce({ ...page("src/b.ts", null), errors: [{ message: "Viewer access changed" }] });

  await expect(readGitHubViewedFiles(request, "pr-node", revision)).resolves.toEqual(new Map());
});

test.each(["VIEWED", "UNVIEWED"])("handles a repeated file with state %s on a later page", async (state) => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(page("src/a.ts", "next"))
    .mockResolvedValueOnce(page("src/a.ts", null, revision.baseSha, state));
  const expected = state === "VIEWED" ? new Map([["src/a.ts", "VIEWED"]]) : new Map();
  await expect(readGitHubViewedFiles(request, "pr-node", revision)).resolves.toEqual(expected);
});

test.each([page("src/b.ts", "next"), { data: { node: null } }, {}])(
  "discards partial viewed state when verifying a write and continuation is invalid",
  async (continuation) => {
    const request = vi.fn().mockResolvedValueOnce(page("src/a.ts", "next")).mockResolvedValueOnce(continuation);

    await expect(readGitHubViewedFiles(request, "pr-node", revision, true)).resolves.toEqual(new Map());
  },
);
