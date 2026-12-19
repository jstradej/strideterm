import { describe, expect, it } from "vitest";
import { createFileRanker } from "../../electron/shared/file-search.js";
import { parseFileQuery } from "./quick-open.js";

function createFileSearch(paths: string[]) {
  return (query: string, recent: string[] = []) => {
    const ranker = createFileRanker(query, recent);
    paths.forEach(ranker.add);
    return ranker.result();
  };
}

describe("Quick Open", () => {
  const files = [
    "test/QuickOpenDialog.test.ts",
    "src/ui/QuickOpenDialog.vue",
    "lib/Dialog.vue",
    "docs/open.md",
    "src/demo/Dialog.vue",
    "README.md",
  ];
  const search = createFileSearch(files);
  it("ranks exact and stem matches ahead of longer substrings and folders", () => {
    expect(search("dialog").matches[0].path).toBe("lib/Dialog.vue");
    expect(search("src/demo/Dialog.vue").matches[0].path).toBe("src/demo/Dialog.vue");
    expect(search("readme").matches[0].path).toBe("README.md");
  });
  it("matches initials, multiple path fragments in either order and highlights actual characters", () => {
    const match = search("qod ui").matches[0];
    expect(match.path).toBe("src/ui/QuickOpenDialog.vue");
    expect(
      match.hits
        .sort((a, b) => a - b)
        .map((i) => match.path[i])
        .join(""),
    ).toBe("uiQOD");
    expect(search("demo dialog").count).toBe(1);
    expect(search("unknown").matches).toEqual([]);
  });
  it("keeps an exact path with spaces ahead of recent shorter word matches", () => {
    const exact = "my file.ts";
    const search = createFileSearch(["my/file.ts", "my-file.ts", exact]);
    expect(search(exact, ["my/file.ts"]).matches[0].path).toBe(exact);
  });
  it("accepts pasted Windows separators, line/column and names with colons", () => {
    expect(parseFileQuery(" .\\src\\demo\\Dialog.vue:31:5 ")).toEqual({
      query: "src/demo/Dialog.vue",
      line: 31,
      column: 5,
    });
    expect(parseFileQuery("src/my:file.ts:24")).toMatchObject({ query: "src/my:file.ts", line: 24 });
    expect(parseFileQuery("file:0").line).toBe(1);
  });
  it("keeps recent matches first on open and scans past the display limit", () => {
    expect(search("", ["src/demo/Dialog.vue"]).matches[0].path).toBe("src/demo/Dialog.vue");
    const large = createFileSearch(Array.from({ length: 10000 }, (_, i) => `pkg/${i}/index.ts`));
    expect(large("index").matches).toHaveLength(60);
    expect(large("index").count).toBe(10000);
    expect(large("9999/index").matches[0].path).toBe("pkg/9999/index.ts");
  });
});
