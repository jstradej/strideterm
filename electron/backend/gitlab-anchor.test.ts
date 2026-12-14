import { describe, expect, it } from "vitest";
import { loadGitLabFixture } from "../../test/helpers/provider-fetch-stub.js";
import { isGitLabDraftAnchor } from "../shared/review-draft-anchor.js";
import { gitlabSupportsInlineRanges } from "./gitlab-utils.js";
import {
  anchorMatchesDiffRefs,
  buildGitLabPosition,
  buildRangeFallbackBody,
  computeLineCode,
  diffFileFlags,
  diffRefsFromMergeRequest,
  diffRefsFromVersion,
  findDiffFile,
  hasDiffRefs,
  inlineBlockedReason,
  parseUnifiedDiff,
  resolveInlineAnchor,
  type GitLabApiDiffFile,
} from "./gitlab-anchor.js";

const files = loadGitLabFixture<GitLabApiDiffFile[]>("diffs");
const version = loadGitLabFixture<Array<Record<string, unknown>>>("versions")[0];
const refs = diffRefsFromVersion(version);
const mr = loadGitLabFixture<{ diff_refs: Record<string, unknown> }>("merge-request");

const resolve = (
  input: Parameters<typeof resolveInlineAnchor>[0]["input"],
  opts: { files?: GitLabApiDiffFile[]; refs?: typeof refs; supportsRange?: boolean } = {},
) =>
  resolveInlineAnchor({
    input,
    diffRefs: opts.refs ?? refs,
    files: opts.files ?? files,
    supportsRange: opts.supportsRange,
  });

describe("range support by version", () => {
  it("uses native ranges on the verified version and later", () => {
    expect(gitlabSupportsInlineRanges("18.11.15")).toBe(true);
    expect(gitlabSupportsInlineRanges("19.0.0-ee")).toBe(true);
    expect(gitlabSupportsInlineRanges("18.11.14")).toBe(false);
    expect(gitlabSupportsInlineRanges(undefined)).toBe(false);
  });
});

describe("parseUnifiedDiff", () => {
  it("numbers added, removed and unchanged lines on both sides", () => {
    const lines = parseUnifiedDiff("@@ -10,3 +10,4 @@ fn\n ctx\n-old\n+new\n+extra\n tail\n");
    expect(lines.map((l) => [l.kind, l.oldLine, l.newLine, l.text])).toEqual([
      ["unchanged", 10, 10, "ctx"],
      ["removed", 11, null, "old"],
      ["added", null, 11, "new"],
      ["added", null, 12, "extra"],
      ["unchanged", 12, 13, "tail"],
    ]);
  });

  it("handles several hunks, a missing count, and ignores the no-newline marker and a trailing blank", () => {
    const lines = parseUnifiedDiff(
      "@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file\n@@ -20,2 +20,2 @@\n x\n-y\n+z\n",
    );
    expect(lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([
      ["removed", 1, null],
      ["added", null, 1],
      ["unchanged", 20, 20],
      ["removed", 21, null],
      ["added", null, 21],
    ]);
  });

  it("strips the CR of CRLF files without shifting any number", () => {
    const lines = parseUnifiedDiff("@@ -1,3 +1,3 @@\n a\r\n-b\r\n+c\r\n d\r\n");
    expect(lines.map((l) => l.text)).toEqual(["a", "b", "c", "d"]);
    expect(lines[2]).toMatchObject({ kind: "added", newLine: 2, text: "c" });
    expect(lines[3]).toMatchObject({ kind: "unchanged", oldLine: 3, newLine: 3 });
  });

  it("treats content that looks like a header or file marker as content (counts decide the hunk end)", () => {
    const lines = parseUnifiedDiff("@@ -1 +1 @@\n--- not a header\n+++ not a header\n");
    expect(lines.map((l) => [l.kind, l.text])).toEqual([
      ["removed", "-- not a header"],
      ["added", "++ not a header"],
    ]);
  });

  it("reads a context line whose leading space was trimmed as an empty unchanged line", () => {
    const lines = parseUnifiedDiff("@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n");
    expect(lines[1]).toMatchObject({ kind: "unchanged", oldLine: 2, newLine: 2, text: "" });
  });

  it("returns nothing for empty / undefined input", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
    expect(parseUnifiedDiff(undefined)).toEqual([]);
  });
});

describe("diff_refs", () => {
  it("reads them from the MR and the newest version; empty refs mean 'pending'", () => {
    expect(diffRefsFromMergeRequest(mr)).toEqual({
      baseSha: "c".repeat(40),
      startSha: "c".repeat(40),
      headSha: "a".repeat(40),
    });
    expect(diffRefsFromVersion(version)).toEqual(diffRefsFromMergeRequest(mr));
    expect(diffRefsFromMergeRequest({ diff_refs: null })).toEqual({ baseSha: "", startSha: "", headSha: "" });
    expect(diffRefsFromMergeRequest(undefined)).toEqual({ baseSha: "", startSha: "", headSha: "" });
    expect(hasDiffRefs(refs)).toBe(true);
    expect(hasDiffRefs({ baseSha: "x", startSha: "", headSha: "y" })).toBe(false);
    expect(hasDiffRefs(null)).toBe(false);
  });
});

describe("resolveInlineAnchor", () => {
  it("added line: new_line only", () => {
    const result = resolve({ oldPath: "src/a.ts", newPath: "src/a.ts", side: "right", newLine: 2 });
    expect(result).toMatchObject({
      ok: true,
      anchor: { v: 2, provider: "gitlab", newLine: 2, side: "right", headSha: "a".repeat(40) },
    });
    if (result.ok) {
      expect("oldLine" in result.anchor).toBe(false);
      expect(isGitLabDraftAnchor(result.anchor)).toBe(true);
      expect(buildGitLabPosition(result.anchor)).toEqual({
        position_type: "text",
        base_sha: "c".repeat(40),
        start_sha: "c".repeat(40),
        head_sha: "a".repeat(40),
        old_path: "src/a.ts",
        new_path: "src/a.ts",
        new_line: 2,
      });
    }
  });

  it("removed line: old_line only", () => {
    const result = resolve({ oldPath: "src/a.ts", newPath: "src/a.ts", side: "left", oldLine: 2 });
    expect(result.ok && result.anchor).toMatchObject({ oldLine: 2, side: "left" });
    if (result.ok) expect("newLine" in result.anchor).toBe(false);
  });

  it("unchanged line: both old_line and new_line, from either side's pick", () => {
    const right = resolve({ oldPath: "src/a.ts", newPath: "src/a.ts", side: "right", newLine: 1 });
    const left = resolve({ oldPath: "src/a.ts", newPath: "src/a.ts", side: "left", oldLine: 1 });
    expect(right.ok && right.anchor).toMatchObject({ oldLine: 1, newLine: 1, side: "right" });
    expect(left.ok && left.anchor).toMatchObject({ oldLine: 1, newLine: 1, side: "left" });
    // the unchanged line after an insertion has different numbers on the two sides
    const shifted = resolve({ oldPath: "src/a.ts", newPath: "src/a.ts", side: "right", newLine: 4 });
    expect(shifted.ok && shifted.anchor).toMatchObject({ oldLine: 3, newLine: 4 });
  });

  it("rejects an other-side number that disagrees with the diff", () => {
    const result = resolve({ oldPath: "src/a.ts", newPath: "src/a.ts", side: "right", newLine: 4, oldLine: 4 });
    expect(result).toMatchObject({ ok: false, reason: "invalid-line" });
    expect(resolve({ oldPath: "src/a.ts", newPath: "src/a.ts", side: "right", newLine: 4, oldLine: 3 }).ok).toBe(true);
    // an added line has no old number to agree with
    expect(resolve({ oldPath: "src/a.ts", newPath: "src/a.ts", side: "right", newLine: 2, oldLine: 2 })).toMatchObject({
      ok: false,
      reason: "invalid-line",
    });
  });

  it("CRLF file: positions are unaffected by the carriage returns", () => {
    const result = resolve({ oldPath: "README.md", newPath: "README.md", side: "right", newLine: 2 });
    expect(result.ok && result.anchor).toMatchObject({ newLine: 2 });
    expect(parseUnifiedDiff(files[1].diff).map((l) => l.text)).toEqual(["a", "b", "c"]);
  });

  it("renamed file keeps both paths", () => {
    const result = resolve({ oldPath: "old/name.ts", newPath: "new/name.ts", side: "right", newLine: 1 });
    expect(result.ok && result.anchor).toMatchObject({ oldPath: "old/name.ts", newPath: "new/name.ts", newLine: 1 });
    // found by the new path alone too
    expect(findDiffFile(files, { oldPath: "", newPath: "new/name.ts" })?.renamed_file).toBe(true);
  });

  it("deleted file: only the old side exists", () => {
    const left = resolve({ oldPath: "gone.ts", newPath: "gone.ts", side: "left", oldLine: 2 });
    expect(left.ok && left.anchor).toMatchObject({ oldLine: 2, side: "left" });
    if (left.ok) expect("newLine" in left.anchor).toBe(false);
    expect(resolve({ oldPath: "gone.ts", newPath: "gone.ts", side: "right", newLine: 1 })).toMatchObject({
      ok: false,
      reason: "not-in-diff",
    });
    // a client that only knows the old path of a deleted file still finds it
    expect(resolve({ oldPath: "gone.ts", newPath: "other", side: "left", oldLine: 1 }).ok).toBe(true);
  });

  it("new file: only the new side exists", () => {
    expect(resolve({ oldPath: "added.ts", newPath: "added.ts", side: "right", newLine: 2 }).ok).toBe(true);
    expect(resolve({ oldPath: "added.ts", newPath: "added.ts", side: "left", oldLine: 1 })).toMatchObject({
      ok: false,
      reason: "not-in-diff",
    });
  });

  it("a line outside every hunk is refused", () => {
    expect(resolve({ oldPath: "src/a.ts", newPath: "src/a.ts", side: "right", newLine: 50 })).toMatchObject({
      ok: false,
      reason: "not-in-diff",
    });
  });

  it("works for spaces and unicode in the path", () => {
    const result = resolve({ oldPath: "my dir/ünï cödé.ts", newPath: "my dir/ünï cödé.ts", side: "right", newLine: 5 });
    expect(result.ok && result.anchor).toMatchObject({ newPath: "my dir/ünï cödé.ts", newLine: 5 });
    if (result.ok) expect(buildGitLabPosition(result.anchor).new_path).toBe("my dir/ünï cödé.ts");
  });

  it("refuses collapsed, too_large, binary and diff-less files with a stated reason", () => {
    expect(resolve({ oldPath: "big.json", newPath: "big.json", side: "right", newLine: 1 })).toMatchObject({
      ok: false,
      reason: "collapsed",
    });
    expect(resolve({ oldPath: "huge.lock", newPath: "huge.lock", side: "right", newLine: 1 })).toMatchObject({
      ok: false,
      reason: "too-large",
    });
    expect(resolve({ oldPath: "dist/gen.js", newPath: "dist/gen.js", side: "right", newLine: 1 })).toMatchObject({
      ok: false,
      reason: "no-diff",
    });
    const binaryByFlag = { ...files[0], old_path: "i.png", new_path: "i.png", binary: true };
    const binaryByText = {
      ...files[0],
      old_path: "j.png",
      new_path: "j.png",
      diff: "Binary files a/j.png and b/j.png differ\n",
    };
    expect(
      resolve({ oldPath: "i.png", newPath: "i.png", side: "right", newLine: 1 }, { files: [binaryByFlag] }),
    ).toMatchObject({ ok: false, reason: "binary" });
    expect(
      resolve({ oldPath: "j.png", newPath: "j.png", side: "right", newLine: 1 }, { files: [binaryByText] }),
    ).toMatchObject({ ok: false, reason: "binary" });
    expect(inlineBlockedReason(files[0])).toBeNull();
    for (const r of ["collapsed", "too-large", "binary", "no-diff"] as const) {
      const failure = resolve({ oldPath: "big.json", newPath: "big.json", side: "right", newLine: 1 });
      expect(failure.ok === false && failure.message.length > 10).toBe(true);
      void r;
    }
  });

  it("empty diff_refs: inline comments are not allowed yet", () => {
    const pending = diffRefsFromMergeRequest({ diff_refs: null });
    expect(
      resolve({ oldPath: "src/a.ts", newPath: "src/a.ts", side: "right", newLine: 2 }, { refs: pending }),
    ).toMatchObject({
      ok: false,
      reason: "diff-refs-pending",
    });
    const partial = { baseSha: "x", startSha: "", headSha: "y" };
    expect(
      resolve({ oldPath: "src/a.ts", newPath: "src/a.ts", side: "right", newLine: 2 }, { refs: partial }),
    ).toMatchObject({ reason: "diff-refs-pending" });
  });

  it("an unknown file and malformed input are refused", () => {
    expect(resolve({ oldPath: "nope", newPath: "nope", side: "right", newLine: 1 })).toMatchObject({
      reason: "file-not-found",
    });
    expect(resolve({ oldPath: "src/a.ts", newPath: "src/a.ts", side: "right" })).toMatchObject({
      reason: "invalid-line",
    });
    expect(resolve({ oldPath: "src/a.ts", newPath: "src/a.ts", side: "right", newLine: 0 })).toMatchObject({
      reason: "invalid-line",
    });
    expect(resolve({ oldPath: "src/a.ts", newPath: "src/a.ts", side: "up" as "left", newLine: 1 })).toMatchObject({
      reason: "invalid-line",
    });
  });
});

describe("ranges", () => {
  const range = {
    oldPath: "src/a.ts",
    newPath: "src/a.ts",
    side: "right" as const,
    newLine: 4,
    lineRange: { startLine: 2, endLine: 4 },
  };

  it("without range support the comment goes on the last line and carries the quote", () => {
    const result = resolve(range);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.anchor).toMatchObject({ newLine: 4, oldLine: 3 });
    expect(result.anchor.lineRange).toBeUndefined();
    expect(result.rangeFallback).toEqual({
      path: "src/a.ts",
      side: "right",
      startLine: 2,
      endLine: 4,
      quote: ["new2", "added3", "line3"],
    });
    expect(buildGitLabPosition(result.anchor).line_range).toBeUndefined();
    const body = buildRangeFallbackBody("please fix", result.rangeFallback!);
    expect(body).toContain("lines 2-4 (new side) of `src/a.ts`");
    expect(body).toContain("```\nnew2\nadded3\nline3\n```");
    expect(body.endsWith("\n\nplease fix")).toBe(true);
  });

  it("with range support the anchor carries the range and the position gets line_range endpoints", () => {
    const result = resolve(range, { supportsRange: true });
    expect(result.ok && result.anchor.lineRange).toEqual({ startLine: 2, endLine: 4 });
    if (!result.ok) return;
    expect(result.rangeFallback).toBeUndefined();
    expect(isGitLabDraftAnchor(result.anchor)).toBe(true);
    const diffLines = parseUnifiedDiff(files[0].diff);
    const sent = buildGitLabPosition(result.anchor, { supportsRange: true, diffLines });
    expect(sent.line_range).toMatchObject({
      start: { type: "new", old_line: null, new_line: 2 },
      end: { old_line: 3, new_line: 4 },
    });
    expect((sent.line_range as { end: { type?: string } }).end.type).toBeUndefined(); // unchanged: no type
    expect((sent.line_range as { start: { line_code: string } }).start.line_code).toMatch(/^[0-9a-f]{40}_\d+_\d+$/);
    // asked for a range but did not hand over the diff: falls back to the single line
    expect(buildGitLabPosition(result.anchor, { supportsRange: true }).line_range).toBeUndefined();
  });

  it("a one-line 'range' is a plain anchor; invalid or off-diff ranges are refused", () => {
    const single = resolve({ ...range, newLine: 2, lineRange: { startLine: 2, endLine: 2 } });
    expect(single.ok && single.rangeFallback).toBeUndefined();
    expect(resolve({ ...range, lineRange: { startLine: 4, endLine: 2 } })).toMatchObject({ reason: "invalid-range" });
    expect(resolve({ ...range, newLine: 3 })).toMatchObject({ reason: "invalid-range" });
    expect(resolve({ ...range, lineRange: { startLine: 0, endLine: 4 } })).toMatchObject({ reason: "invalid-range" });
    expect(resolve({ ...range, lineRange: { startLine: 2, endLine: 99 }, newLine: 99 })).toMatchObject({
      reason: "not-in-diff",
    });
  });

  it("the fallback body fences a quote that itself contains backticks and caps its length", () => {
    const body = buildRangeFallbackBody("note", {
      path: "a`b.md",
      side: "left",
      startLine: 1,
      endLine: 30,
      quote: ["```js", ...Array.from({ length: 29 }, (_, i) => `l${i}`)],
    });
    expect(body).toContain("````\n```js");
    expect(body).toContain("… 10 more lines");
    expect(body).toContain("(old side) of `a'b.md`");
  });

  it("computeLineCode is sha1(path)_old_new", () => {
    expect(computeLineCode("README.md", 5, 7)).toMatch(/^[0-9a-f]{40}_5_7$/);
    expect(computeLineCode("a", 1, 1)).toBe("86f7e437faa5a7fce15d1ddcb9eaeaea377667b8_1_1");
  });
});

describe("flags, stale detection and the stored anchor", () => {
  it("diffFileFlags exposes every flag for the renderer", () => {
    const flags = files.map(diffFileFlags);
    expect(flags[2]).toMatchObject({ renamedFile: true, oldPath: "old/name.ts", newPath: "new/name.ts" });
    expect(flags[3].deletedFile).toBe(true);
    expect(flags[4].newFile).toBe(true);
    expect(flags[5].collapsed).toBe(true);
    expect(flags[6].tooLarge).toBe(true);
    expect(flags[7].generated).toBe(true);
    expect(flags[0]).toMatchObject({ binary: false, collapsed: false, tooLarge: false, generated: false });
  });

  it("anchorMatchesDiffRefs notices a newer version", () => {
    const result = resolve({ oldPath: "src/a.ts", newPath: "src/a.ts", side: "right", newLine: 2 });
    if (!result.ok) throw new Error("unreachable");
    expect(anchorMatchesDiffRefs(result.anchor, refs)).toBe(true);
    expect(anchorMatchesDiffRefs(result.anchor, { ...refs, headSha: "f".repeat(40) })).toBe(false);
    expect(anchorMatchesDiffRefs(result.anchor, diffRefsFromMergeRequest(undefined))).toBe(false);
  });

  it("isGitLabDraftAnchor rejects legacy, half-filled and inconsistent anchors", () => {
    const good = {
      v: 2,
      provider: "gitlab",
      baseSha: "b",
      startSha: "s",
      headSha: "h",
      oldPath: "a",
      newPath: "a",
      newLine: 3,
      side: "right",
    };
    expect(isGitLabDraftAnchor(good)).toBe(true);
    expect(isGitLabDraftAnchor({ ...good, lineRange: { startLine: 1, endLine: 3 } })).toBe(true);
    for (const bad of [
      null,
      "x",
      {},
      { ...good, v: 1 },
      { ...good, provider: "github" },
      { ...good, headSha: "" },
      { ...good, oldPath: undefined },
      { ...good, side: "left" }, // left needs oldLine
      { ...good, newLine: 0 },
      { ...good, newLine: undefined },
      { ...good, lineRange: { startLine: 4, endLine: 3 } },
      { ...good, lineRange: null },
    ]) {
      expect(isGitLabDraftAnchor(bad)).toBe(false);
    }
  });
});
