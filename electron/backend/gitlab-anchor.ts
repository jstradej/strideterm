/**
 * GitLab inline-comment anchoring (plan §5.9): from a diff and a line the user picked to the `position` payload
 * of `POST …/discussions` / `…/draft_notes`. Pure: the caller fetches `diff_refs` (newest MR version) and the
 * diff files of THAT version and passes them in, so the line is verified against the same version the comment
 * is anchored to.
 *
 * Rules (docs.gitlab.com/api/discussions): an added line is `new_line` only, a removed line `old_line` only, an
 * unchanged line both. On older servers a range is quoted in a comment on its last line
 * ({@link buildRangeFallbackBody}).
 */
import { createHash } from "node:crypto";
import type {
  GitLabCommentInput,
  GitLabDiffFileFlags,
  GitLabDiffRefs,
  GitLabDraftAnchor,
} from "../shared/gitlab-types.js";
import { GITLAB_ANCHOR_VERSION } from "../shared/review-draft-anchor.js";
import type { GitLabPosition } from "./gitlab-api.js";

/** One file of `GET …/merge_requests/:iid/diffs` (or of a version's `diffs`). */
export interface GitLabApiDiffFile {
  old_path: string;
  new_path: string;
  new_file?: boolean;
  renamed_file?: boolean;
  deleted_file?: boolean;
  diff?: string;
  old_mode?: string;
  new_mode?: string;
  collapsed?: boolean;
  too_large?: boolean;
  generated_file?: boolean;
  binary?: boolean;
}

export type DiffLineKind = "added" | "removed" | "unchanged";

export interface ParsedDiffLine {
  kind: DiffLineKind;
  oldLine: number | null;
  newLine: number | null;
  /** Content without the leading marker and without a trailing `\r`. */
  text: string;
  /** Line number the next line on the other side would get, for `line_code`. */
  oldCursor: number;
  newCursor: number;
}

export type InlineAnchorInput = Extract<GitLabCommentInput, { kind: "inline" }>["anchor"];

export type AnchorFailureReason =
  | "diff-refs-pending"
  | "file-not-found"
  | "binary"
  | "collapsed"
  | "too-large"
  | "no-diff"
  | "not-in-diff"
  | "invalid-line"
  | "invalid-range";

export interface RangeFallback {
  path: string;
  side: "left" | "right";
  startLine: number;
  endLine: number;
  /** The lines of the range that are visible in the diff, in order. */
  quote: string[];
}

export type ResolvedAnchor =
  | { ok: true; anchor: GitLabDraftAnchor; rangeFallback?: RangeFallback }
  | { ok: false; reason: AnchorFailureReason; message: string };

const FAILURE_MESSAGES: Record<AnchorFailureReason, string> = {
  "diff-refs-pending": "GitLab is still preparing the diff; try again in a moment.",
  "file-not-found": "That file is not part of the latest version of the merge request.",
  binary: "Binary files cannot be commented on inline.",
  collapsed: "GitLab collapsed this file's diff; open it on GitLab to comment on it.",
  "too-large": "This file's diff is too large for GitLab to show; comment on it on GitLab.",
  "no-diff": "There is no text diff for this file (rename or mode change only), so there is no line to comment on.",
  "not-in-diff": "That line is not inside a changed hunk, so GitLab cannot anchor a comment to it.",
  "invalid-line": "The line numbers do not match the diff.",
  "invalid-range": "The selected line range is not valid.",
};

const fail = (reason: AnchorFailureReason): ResolvedAnchor => ({
  ok: false,
  reason,
  message: FAILURE_MESSAGES[reason],
});

// ---------------------------------------------------------------------------
// diff_refs
// ---------------------------------------------------------------------------

/** `diff_refs` of the MR (snake_case on the wire) → our shape; all-empty while GitLab has not computed the diff. */
export function diffRefsFromMergeRequest(
  mr: { diff_refs?: Record<string, unknown> | null } | null | undefined,
): GitLabDiffRefs {
  const refs = mr?.diff_refs;
  return {
    baseSha: String(refs?.base_sha || ""),
    startSha: String(refs?.start_sha || ""),
    headSha: String(refs?.head_sha || ""),
  };
}

/** The newest entry of `…/versions` (newest first). */
export function diffRefsFromVersion(version: Record<string, unknown> | null | undefined): GitLabDiffRefs {
  return {
    baseSha: String(version?.base_commit_sha || ""),
    startSha: String(version?.start_commit_sha || ""),
    headSha: String(version?.head_commit_sha || ""),
  };
}

/** Inline comments need all three SHAs; right after MR creation they are empty. */
export function hasDiffRefs(refs: Partial<GitLabDiffRefs> | null | undefined): refs is GitLabDiffRefs {
  return Boolean(refs?.baseSha && refs.startSha && refs.headSha);
}

/** True while the anchor still names the MR's current head; otherwise the comment would sit on an older version. */
export function anchorMatchesDiffRefs(anchor: GitLabDraftAnchor, refs: GitLabDiffRefs): boolean {
  return (
    hasDiffRefs(refs) &&
    anchor.baseSha === refs.baseSha &&
    anchor.startSha === refs.startSha &&
    anchor.headSha === refs.headSha
  );
}

// ---------------------------------------------------------------------------
// Diff parsing
// ---------------------------------------------------------------------------

/**
 * Parses GitLab's per-file `diff` text (hunks only, no file headers). Hunk boundaries come from the `@@` counts,
 * not from line prefixes, so a content line such as `+++ x` or `--- x` is read as the added/removed line it is.
 * CRLF files: the `\r` stays out of `text`, line numbers are unaffected.
 */
export function parseUnifiedDiff(diff: string | null | undefined): ParsedDiffLine[] {
  const lines: ParsedDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  const rows = String(diff ?? "").split("\n");
  if (rows[rows.length - 1] === "") rows.pop(); // the newline that ends the text
  for (const raw of rows) {
    // eslint-disable-next-line security/detect-unsafe-regex -- git hunk header; every group is bounded by \d+ and a literal, no backtracking blow-up
    const header = raw.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (header) {
      oldLine = Number(header[1]);
      oldLeft = header[2] === undefined ? 1 : Number(header[2]);
      newLine = Number(header[3]);
      newLeft = header[4] === undefined ? 1 : Number(header[4]);
      continue;
    }
    if (oldLeft <= 0 && newLeft <= 0) continue;
    if (raw.startsWith("\\")) continue; // "\ No newline at end of file"
    const marker = raw[0] ?? " "; // a context line whose leading space was trimmed is an empty line
    const text = raw.slice(1).replace(/\r$/, "");
    if (marker === "+") {
      lines.push({ kind: "added", oldLine: null, newLine, text, oldCursor: oldLine, newCursor: newLine });
      newLine++;
      newLeft--;
    } else if (marker === "-") {
      lines.push({ kind: "removed", oldLine, newLine: null, text, oldCursor: oldLine, newCursor: newLine });
      oldLine++;
      oldLeft--;
    } else {
      lines.push({ kind: "unchanged", oldLine, newLine, text, oldCursor: oldLine, newCursor: newLine });
      oldLine++;
      newLine++;
      oldLeft--;
      newLeft--;
    }
  }
  return lines;
}

/** Per-file flags for the renderer (`GitLabDiffFileFlags`); `binary` also from git's "Binary files … differ" text. */
export function diffFileFlags(file: GitLabApiDiffFile): GitLabDiffFileFlags {
  return {
    newPath: file.new_path,
    oldPath: file.old_path,
    newFile: Boolean(file.new_file),
    renamedFile: Boolean(file.renamed_file),
    deletedFile: Boolean(file.deleted_file),
    binary: isBinaryDiff(file),
    collapsed: Boolean(file.collapsed),
    tooLarge: Boolean(file.too_large),
    generated: Boolean(file.generated_file),
  };
}

function isBinaryDiff(file: GitLabApiDiffFile): boolean {
  return file.binary === true || /^Binary files .* differ/m.test(file.diff ?? "");
}

/** Why inline comments are not offered on this file, or `null` when they are. */
export function inlineBlockedReason(file: GitLabApiDiffFile): AnchorFailureReason | null {
  if (isBinaryDiff(file)) return "binary";
  if (file.too_large) return "too-large";
  if (file.collapsed) return "collapsed";
  if (parseUnifiedDiff(file.diff).length === 0) return "no-diff";
  return null;
}

/** The diff entry for a path pair; a deleted file is found by its old path. */
export function findDiffFile(
  files: GitLabApiDiffFile[],
  paths: { oldPath: string; newPath: string },
): GitLabApiDiffFile | null {
  return (
    files.find((f) => f.new_path === paths.newPath && f.old_path === paths.oldPath) ??
    files.find((f) => f.new_path === paths.newPath) ??
    files.find((f) => f.deleted_file && f.old_path === paths.oldPath) ??
    null
  );
}

// ---------------------------------------------------------------------------
// Resolving a user's pick into an anchor
// ---------------------------------------------------------------------------

const isLine = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

function lineOnSide(lines: ParsedDiffLine[], side: "left" | "right", number: number): ParsedDiffLine | undefined {
  return lines.find((l) => (side === "left" ? l.oldLine : l.newLine) === number);
}

/**
 * Verifies the picked line against the diff of the version `diffRefs` names and produces the versioned anchor the
 * review bridge stores. The backend, not the client, supplies the three SHAs.
 */
export function resolveInlineAnchor(params: {
  input: InlineAnchorInput;
  diffRefs: GitLabDiffRefs | null | undefined;
  files: GitLabApiDiffFile[];
  supportsRange?: boolean;
}): ResolvedAnchor {
  const { input, diffRefs, files, supportsRange = false } = params;
  if (!hasDiffRefs(diffRefs)) return fail("diff-refs-pending");
  const file = findDiffFile(files, { oldPath: input.oldPath, newPath: input.newPath });
  if (!file) return fail("file-not-found");
  const blocked = inlineBlockedReason(file);
  if (blocked) return fail(blocked);

  const side = input.side;
  if (side !== "left" && side !== "right") return fail("invalid-line");
  const picked = side === "left" ? input.oldLine : input.newLine;
  if (!isLine(picked)) return fail("invalid-line");

  const range = input.lineRange;
  if (range && (!isLine(range.startLine) || !isLine(range.endLine) || range.startLine > range.endLine)) {
    return fail("invalid-range");
  }
  // A range is anchored on its last line.
  const anchorLine = range ? range.endLine : picked;
  if (range && picked !== range.endLine && picked !== range.startLine) return fail("invalid-range");

  const lines = parseUnifiedDiff(file.diff);
  const target = lineOnSide(lines, side, anchorLine);
  if (!target) return fail("not-in-diff");

  // The client may send the other side's number too (it does for an unchanged line): it has to agree.
  const other = side === "left" ? input.newLine : input.oldLine;
  if (other !== undefined && other !== null) {
    const expected = side === "left" ? target.newLine : target.oldLine;
    if (expected === null || expected !== other) return fail("invalid-line");
  }

  const anchor: GitLabDraftAnchor = {
    v: GITLAB_ANCHOR_VERSION,
    provider: "gitlab",
    baseSha: diffRefs.baseSha,
    startSha: diffRefs.startSha,
    headSha: diffRefs.headSha,
    oldPath: file.old_path,
    newPath: file.new_path,
    side,
    // added → new only, removed → old only, unchanged → both
    ...(target.oldLine !== null ? { oldLine: target.oldLine } : {}),
    ...(target.newLine !== null ? { newLine: target.newLine } : {}),
  };
  if (!range || range.startLine === range.endLine) return { ok: true, anchor };
  const selected = lines.filter((line) => {
    const number = side === "left" ? line.oldLine : line.newLine;
    return number !== null && number >= range.startLine && number <= range.endLine;
  });
  if (selected.length !== range.endLine - range.startLine + 1) return fail("not-in-diff");
  if (supportsRange) {
    return { ok: true, anchor: { ...anchor, lineRange: { startLine: range.startLine, endLine: range.endLine } } };
  }
  return {
    ok: true,
    anchor,
    rangeFallback: {
      path: side === "left" ? file.old_path : file.new_path,
      side,
      startLine: range.startLine,
      endLine: range.endLine,
      quote: selected.map((line) => line.text),
    },
  };
}

// ---------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------

/**
 * GitLab's `line_code`: `<sha1(path)>_<old>_<new>`.
 */
export function computeLineCode(path: string, oldLine: number, newLine: number): string {
  return `${createHash("sha1").update(path).digest("hex")}_${oldLine}_${newLine}`;
}

function rangeEnd(path: string, line: ParsedDiffLine) {
  const old = line.kind === "added" ? line.oldCursor : (line.oldLine as number);
  const next = line.kind === "removed" ? line.newCursor : (line.newLine as number);
  return {
    line_code: computeLineCode(path, old, next),
    ...(line.kind === "unchanged" ? {} : { type: line.kind === "added" ? "new" : "old" }),
    old_line: line.oldLine,
    new_line: line.newLine,
  };
}

/**
 * The `position` object of the API (snake_case). A `lineRange` is sent only with `supportsRange` AND the diff lines
 * to build the endpoints from; otherwise the anchor's own line (the range's last line) is used.
 */
export function buildGitLabPosition(
  anchor: GitLabDraftAnchor,
  opts: { supportsRange?: boolean; diffLines?: ParsedDiffLine[] } = {},
): GitLabPosition {
  const position: GitLabPosition = {
    position_type: "text",
    base_sha: anchor.baseSha,
    start_sha: anchor.startSha,
    head_sha: anchor.headSha,
    old_path: anchor.oldPath,
    new_path: anchor.newPath,
    ...(anchor.oldLine !== undefined ? { old_line: anchor.oldLine } : {}),
    ...(anchor.newLine !== undefined ? { new_line: anchor.newLine } : {}),
  };
  const range = anchor.lineRange;
  if (opts.supportsRange && range && opts.diffLines) {
    const start = lineOnSide(opts.diffLines, anchor.side, range.startLine);
    const end = lineOnSide(opts.diffLines, anchor.side, range.endLine);
    const path = anchor.side === "left" ? anchor.oldPath : anchor.newPath;
    if (start && end) position.line_range = { start: rangeEnd(path, start), end: rangeEnd(path, end) };
  }
  return position;
}

/** Rebuild a stored range from its pinned diff. A missing range must not become a single-line write. */
export function positionForGitLabAnchor(anchor: GitLabDraftAnchor, files: GitLabApiDiffFile[] = []): GitLabPosition {
  if (!anchor.lineRange) return buildGitLabPosition(anchor);
  const file = files.find((file) => file.old_path === anchor.oldPath && file.new_path === anchor.newPath);
  if (!file || inlineBlockedReason(file)) throw new Error("GitLab no longer shows the diff for the selected range.");
  const position = buildGitLabPosition(anchor, { supportsRange: true, diffLines: parseUnifiedDiff(file.diff) });
  if (!position.line_range) throw new Error("GitLab no longer shows all lines in the selected range.");
  return position;
}

const MAX_QUOTED_LINES = 20;

/** Body for the "comment on the last line, quote the range" fallback. The quote is fenced so it cannot render as markup. */
export function buildRangeFallbackBody(body: string, range: RangeFallback): string {
  const shown = range.quote.slice(0, MAX_QUOTED_LINES);
  const omitted = range.quote.length - shown.length;
  const longestRun = Math.max(0, ...(shown.join("\n").match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const side = range.side === "left" ? "old" : "new";
  const heading = `Comment on lines ${range.startLine}-${range.endLine} (${side} side) of \`${range.path.replace(/`/g, "'")}\`:`;
  const quoted = [...shown, ...(omitted > 0 ? [`… ${omitted} more line${omitted === 1 ? "" : "s"}`] : [])].join("\n");
  return `${heading}\n\n${fence}\n${quoted}\n${fence}\n\n${body}`;
}
