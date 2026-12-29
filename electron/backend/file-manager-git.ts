import fs from "node:fs/promises";
import path from "node:path";
import { guessLanguageFromPath } from "../../config/language-map.js";
import { errorMessage } from "../shared/error-message.js";
import { assertRealPathInside, safePath } from "./file-manager-paths.js";
import { assertNotGitOption, execFileText } from "./process-utils.js";

const GIT_STATUS_PRIORITY: Record<string, number> = {
  conflict: 5,
  staged: 4,
  modified: 3,
  untracked: 2,
  ignored: 1,
  clean: 0,
};

interface GitStatusEntry {
  status: string;
  stagedStatus: string;
  unstagedStatus: string;
}

interface GitFileStatusResult {
  isRepo: boolean;
  root: string;
  rootRelativeToFm?: string;
  entries: Record<string, GitStatusEntry>;
  directories?: Record<string, string>;
  error?: string;
}

interface FileRevisionResult {
  ok: boolean;
  content: string;
  missing: boolean;
  error?: string;
  revision?: string | null;
}

interface GitCommit {
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  subject: string;
}

interface GitRefsResult {
  isRepo: boolean;
  branches: string[];
  tags: string[];
  commits: GitCommit[];
  currentBranch: string;
}

interface DiffResult {
  ok: boolean;
  leftContent: string;
  rightContent: string;
  leftLabel: string;
  rightLabel: string;
  leftMissing: boolean;
  rightMissing: boolean;
  leftError: string;
  rightError: string;
  language: string;
  revision: string | undefined;
  source: string;
}

interface CommitFileEntry {
  path: string;
  code: string;
  status: string;
}

interface CommitFilesResult {
  isRepo: boolean;
  hash: string;
  parentHash: string;
  files: CommitFileEntry[];
  error?: string;
}

interface PorcelainEntry {
  repoPath: string;
  status: string;
  stagedStatus?: string;
  unstagedStatus?: string;
}

/**
 * Resolve the git working directory that contains the given root path.
 * Returns the absolute path to the work tree (which equals or contains rootPath),
 * or null if rootPath is not inside a git repository.
 */
async function resolveGitToplevel(rootPath: string): Promise<string | null> {
  try {
    const result = await execFileText("git", ["rev-parse", "--show-toplevel"], {
      cwd: rootPath,
    });
    const top = (result.stdout || "").trim();
    return top ? path.resolve(top) : null;
  } catch {
    return null;
  }
}

function ensureForwardSlashes(value: unknown): string {
  return String(value || "").replace(/\\/g, "/");
}

function relativeFromRoot(rootPath: string, target: string): string {
  const rel = path.relative(rootPath, target);
  return ensureForwardSlashes(rel);
}

/**
 * Convert a path that is rooted at the git toplevel into one that is rooted
 * at our rootPath. If the file lives outside our rootPath (because rootPath
 * is a subdirectory of the repo) it will start with `../` and we drop it.
 */
function repoPathToFmRelative(rootPath: string, repoRoot: string, repoRelative: string): string | null {
  const abs = path.resolve(repoRoot, repoRelative);
  const fmRel = path.relative(rootPath, abs);
  if (!fmRel || fmRel.startsWith("..")) return null;
  return ensureForwardSlashes(fmRel);
}

/**
 * Decode git porcelain v2 path tokens — they may be quoted with C escapes
 * when they contain unusual characters.
 */
function decodeGitPath(token: string): string {
  if (!token.startsWith('"') || !token.endsWith('"')) return token;
  const inner = token.slice(1, -1);
  return inner.replace(/\\(.)/g, (_m: string, c: string) => {
    if (c === "n") return "\n";
    if (c === "t") return "\t";
    if (c === "r") return "\r";
    return c;
  });
}

/**
 * Parse a single porcelain v2 entry line (one of "1", "2", "u", "?") and
 * return a { repoPath, status } object, or null if unparseable.
 */
function parsePorcelainEntry(line: string): PorcelainEntry | null {
  if (!line) return null;
  if (line.startsWith("? ")) {
    return { repoPath: decodeGitPath(line.slice(2).trim()), status: "untracked" };
  }
  if (line.startsWith("! ")) {
    return { repoPath: decodeGitPath(line.slice(2).trim()), status: "ignored" };
  }
  const prefix = line[0];
  if (!["1", "2", "u"].includes(prefix)) return null;
  const pieces = line.split(" ");
  const xy = pieces[1] || "..";
  const stagedStatus = xy[0];
  const unstagedStatus = xy[1];
  const pathOffset = prefix === "2" ? 9 : prefix === "u" ? 10 : 8;
  const rest = pieces.slice(pathOffset).join(" ");
  const [pathPart] = rest.split("\t");
  const repoPath = decodeGitPath(pathPart || "");
  if (!repoPath) return null;
  let status: string;
  if (prefix === "u") status = "conflict";
  else if (stagedStatus !== "." && unstagedStatus !== ".")
    status = "staged"; // both — treat as staged with extra
  else if (stagedStatus !== ".") status = "staged";
  else if (unstagedStatus !== ".") status = "modified";
  else status = "modified";
  return { repoPath, status, stagedStatus, unstagedStatus };
}

/**
 * Returns a Map<relativePath, statusInfo> for the entire repo (relative to
 * our rootPath). statusInfo = { status, stagedStatus, unstagedStatus }.
 * Includes ignored entries when includeIgnored is true.
 */
export async function getGitFileStatus(
  rootPath: string,
  { includeIgnored = false }: { includeIgnored?: boolean } = {},
): Promise<GitFileStatusResult> {
  const root = path.resolve(rootPath);
  const top = await resolveGitToplevel(root);
  if (!top) {
    return { isRepo: false, root: "", entries: {} };
  }
  // Run git from the toplevel so paths in the porcelain output are always
  // relative to the repo root — easier to reason about for the FM relative
  // path mapping below.
  const args = ["-c", "status.relativePaths=false", "status", "--porcelain=v2", "--branch"];
  if (includeIgnored) args.push("--ignored");
  let stdout: string;
  try {
    const result = await execFileText("git", args, { cwd: top });
    stdout = result.stdout || "";
  } catch (err) {
    return { isRepo: true, root: top, entries: {}, error: errorMessage(err, "git status failed") };
  }
  const entries: Record<string, GitStatusEntry> = {};
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    if (line.startsWith("# ")) continue;
    const parsed = parsePorcelainEntry(line);
    if (!parsed) continue;
    const fmRel = repoPathToFmRelative(root, top, parsed.repoPath);
    if (!fmRel) continue;
    entries[fmRel] = {
      status: parsed.status,
      stagedStatus: parsed.stagedStatus || "",
      unstagedStatus: parsed.unstagedStatus || "",
    };
  }

  // Derive directory rollups — a directory inherits the highest-priority
  // status of any descendant. This lets the tree show a marker on parent
  // folders even when only deep children are dirty.
  const directoryRollup: Record<string, string> = {};
  for (const [filePath, info] of Object.entries(entries)) {
    const parts = filePath.split("/");
    parts.pop();
    let acc = "";
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      const current = directoryRollup[acc];
      if (!current || GIT_STATUS_PRIORITY[info.status] > GIT_STATUS_PRIORITY[current]) {
        directoryRollup[acc] = info.status;
      }
    }
  }

  return {
    isRepo: true,
    root: top,
    rootRelativeToFm: relativeFromRoot(root, top),
    entries,
    directories: directoryRollup,
  };
}

/**
 * Read raw file content at a specific git revision. revision may be:
 *   - "HEAD"
 *   - any commit hash
 *   - a branch name (local or remote like "origin/main")
 *   - "" for the index ("staged")
 * Returns { ok, content, missing, encoding }.
 */
export async function readFileAtRevision(
  rootPath: string,
  relativePath: string,
  revision: string | null | undefined,
): Promise<FileRevisionResult> {
  // "" and null stand for the index.
  if (revision) assertNotGitOption(revision, "revision");
  const absFile = safePath(rootPath, relativePath);
  await assertRealPathInside(rootPath, absFile);
  const top = await resolveGitToplevel(path.resolve(rootPath));
  if (!top) {
    return { ok: false, content: "", missing: true, error: "Not a git repository", revision };
  }
  const repoRel = ensureForwardSlashes(path.relative(top, absFile));
  if (!repoRel || repoRel.startsWith("..")) {
    return { ok: false, content: "", missing: true, error: "Path outside git repo", revision };
  }
  const target = revision === "" || revision == null ? `:0:${repoRel}` : `${revision}:${repoRel}`;
  try {
    const result = await execFileText("git", ["show", target], { cwd: top, encoding: "utf-8" });
    return { ok: true, content: result.stdout || "", missing: false, revision };
  } catch (err) {
    const error = err as { stderr?: string };
    const stderr = (error?.stderr || "").trim();
    const missing = /fatal: path .* (?:exists on disk, but not in|does not exist in)/i.test(stderr);
    return { ok: missing, content: "", missing, ...(missing ? {} : { error: stderr || "git show failed" }), revision };
  }
}

/**
 * Read current working file content for diff. Returns { ok, content, missing }.
 */
export async function readWorkingFile(
  rootPath: string,
  relativePath: string,
): Promise<{ ok: boolean; content: string; missing: boolean; error?: string }> {
  try {
    const absFile = safePath(rootPath, relativePath);
    await assertRealPathInside(rootPath, absFile);
    const stat = await fs.stat(absFile);
    if (!stat.isFile()) {
      return { ok: false, content: "", missing: true, error: "Not a regular file" };
    }
    const content = await fs.readFile(absFile, "utf-8");
    return { ok: true, content, missing: false };
  } catch (err) {
    const error = err as Error;
    return { ok: false, content: "", missing: true, error: error.message };
  }
}

/**
 * Get all available diff targets for a file. Returns:
 *   - branches:  string[] (local + recent remote refs)
 *   - tags:      string[]
 *   - commits:   { hash, shortHash, subject, author, date }[] (recent log of file)
 *   - currentBranch: string
 */
export async function getGitRefs(rootPath: string, relativePath?: string): Promise<GitRefsResult> {
  const root = path.resolve(rootPath);
  const top = await resolveGitToplevel(root);
  if (!top) {
    return { isRepo: false, branches: [], tags: [], commits: [], currentBranch: "" };
  }

  // Run all queries in parallel; tolerate failures individually.
  const [branchResult, tagResult, headResult, logResult] = await Promise.all([
    execFileText("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes"], {
      cwd: top,
    }).catch(() => ({ stdout: "" })),
    execFileText("git", ["tag", "--list", "--sort=-creatordate"], { cwd: top }).catch(() => ({ stdout: "" })),
    execFileText("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: top }).catch(() => ({ stdout: "" })),
    relativePath
      ? execFileText(
          "git",
          ["log", "-n", "50", "--pretty=format:%H%x09%h%x09%an%x09%ad%x09%s", "--date=iso-strict", "--", relativePath],
          { cwd: top },
        ).catch(() => ({ stdout: "" }))
      : Promise.resolve({ stdout: "" }),
  ]);

  const branches = (branchResult.stdout || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const tags = (tagResult.stdout || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 100);

  const currentBranch = (headResult.stdout || "").trim();

  const commits = (logResult.stdout || "")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((row) => {
      const [hash, shortHash, author, date, ...rest] = row.split("\t");
      return {
        hash,
        shortHash,
        author,
        date,
        subject: rest.join("\t"),
      };
    });

  return { isRepo: true, branches, tags, commits, currentBranch };
}

/**
 * Compute a diff payload for a file vs a chosen revision/source.
 *
 * source ∈ { "head" | "staged" | "commit" | "branch" | "tag" }
 *   - "head"   → compare working tree to HEAD
 *   - "staged" → compare index (staged) to HEAD
 *   - "commit" → compare working tree to a commit hash (revisionRef required)
 *   - "branch" → compare working tree to a branch (revisionRef required)
 *   - "tag"    → compare working tree to a tag
 *
 * Returns:
 *   { ok, leftContent, rightContent, leftLabel, rightLabel,
 *     leftMissing, rightMissing, language, revision, source }
 */
export async function computeFileDiff(
  rootPath: string,
  relativePath: string,
  {
    source = "head",
    revisionRef = "",
    baseRef = "",
    targetRef = "",
    basePath = relativePath,
  }: { source?: string; revisionRef?: string; baseRef?: string; targetRef?: string; basePath?: string } = {},
): Promise<DiffResult> {
  const language = guessLanguageFromPath(relativePath);

  if (source === "range") {
    if (!baseRef || !targetRef || baseRef.startsWith("-") || targetRef.startsWith("-")) {
      return errorDiff("Both safe base and target revisions are required", source);
    }
    const [left, right] = await Promise.all([
      readFileAtRevision(rootPath, basePath, baseRef),
      readFileAtRevision(rootPath, relativePath, targetRef),
    ]);
    return {
      ok: left.ok && right.ok,
      leftContent: left.content || "",
      rightContent: right.content || "",
      leftLabel: `base ${baseRef}`,
      rightLabel: `target ${targetRef}`,
      leftMissing: !!left.missing,
      rightMissing: !!right.missing,
      leftError: left.error || "",
      rightError: right.error || "",
      language,
      revision: targetRef,
      source,
    };
  }

  // Right side is always the on-disk working copy (or staged file for "staged" source).
  let right: { ok: boolean; content: string; missing: boolean; error?: string; revision?: string | null };
  let rightLabel: string;
  if (source === "staged") {
    right = await readFileAtRevision(rootPath, relativePath, ""); // index
    rightLabel = "staged";
  } else {
    right = await readWorkingFile(rootPath, relativePath);
    rightLabel = "working tree";
  }

  // Left side is whatever the user picked.
  let left: { ok: boolean; content: string; missing: boolean; revision?: string | null; error?: string };
  let leftLabel: string;
  let revisionUsed: string | undefined;
  if (source === "head" || source === "staged") {
    left = await readFileAtRevision(rootPath, relativePath, "HEAD");
    leftLabel = "HEAD";
    revisionUsed = "HEAD";
  } else if (source === "commit") {
    if (!revisionRef) {
      return errorDiff("Commit hash is required", source);
    }
    left = await readFileAtRevision(rootPath, relativePath, revisionRef);
    leftLabel = `commit ${revisionRef.slice(0, 8)}`;
    revisionUsed = revisionRef;
  } else if (source === "branch") {
    if (!revisionRef) {
      return errorDiff("Branch name is required", source);
    }
    left = await readFileAtRevision(rootPath, relativePath, revisionRef);
    leftLabel = `branch ${revisionRef}`;
    revisionUsed = revisionRef;
  } else if (source === "tag") {
    if (!revisionRef) {
      return errorDiff("Tag name is required", source);
    }
    left = await readFileAtRevision(rootPath, relativePath, revisionRef);
    leftLabel = `tag ${revisionRef}`;
    revisionUsed = revisionRef;
  } else {
    return errorDiff(`Unknown diff source: ${source}`, source);
  }

  return {
    ok: !!(left && right),
    leftContent: left.content || "",
    rightContent: right.content || "",
    leftLabel,
    rightLabel,
    leftMissing: !!left.missing,
    rightMissing: !!right.missing,
    leftError: left.error || "",
    rightError: right.error || "",
    language,
    revision: revisionUsed,
    source,
  };
}

function errorDiff(message: string, source: string): DiffResult {
  return {
    ok: false,
    leftContent: "",
    rightContent: "",
    leftLabel: "",
    rightLabel: "",
    leftMissing: true,
    rightMissing: true,
    leftError: message,
    rightError: "",
    language: "plaintext",
    revision: "",
    source,
  };
}

const COMMIT_STATUS_MAP: Record<string, string> = {
  A: "staged",
  M: "modified",
  D: "modified",
  R: "modified",
  C: "modified",
  T: "modified",
  U: "conflict",
};

/**
 * Return the list of files changed in a single commit (vs its first parent).
 * Returns: { isRepo, hash, parentHash, files: [{ path, code, status }] }
 */
export async function getCommitFiles(rootPath: string, hash: string): Promise<CommitFilesResult> {
  if (hash) assertNotGitOption(hash, "commit hash");
  const root = path.resolve(rootPath);
  const top = await resolveGitToplevel(root);
  if (!top) return { isRepo: false, hash, parentHash: "", files: [] };
  if (!hash) return { isRepo: true, hash: "", parentHash: "", files: [] };

  // Detect parent (handles initial commit by leaving parentHash empty).
  let parentHash: string;
  try {
    const parentResult = await execFileText("git", ["rev-parse", `${hash}^`], { cwd: top });
    parentHash = (parentResult.stdout || "").trim();
  } catch {
    parentHash = "";
  }

  let lines: string[];
  try {
    // --root makes the initial commit (no parent) report its files as adds
    // instead of returning an empty diff.
    const args = ["diff-tree", "--no-commit-id", "--name-status", "-r", "-M", "-C", "--root", hash];
    const result = await execFileText("git", args, { cwd: top });
    lines = (result.stdout || "").split(/\r?\n/).filter(Boolean);
  } catch (err) {
    return { isRepo: true, hash, parentHash, files: [], error: errorMessage(err, "git diff-tree failed") };
  }

  const files: CommitFileEntry[] = [];
  for (const line of lines) {
    const parts = line.split("\t");
    const code = (parts[0] || "").trim();
    // For renames/copies, parts = [R100, oldPath, newPath]; we want newPath.
    const repoRel = parts[parts.length - 1];
    if (!repoRel) continue;
    const fmRel = repoPathToFmRelative(root, top, repoRel);
    if (!fmRel) continue;
    files.push({
      path: fmRel,
      code: code[0] || "M",
      status: COMMIT_STATUS_MAP[code[0]] || "modified",
    });
  }
  return { isRepo: true, hash, parentHash, files };
}

/**
 * Diff a file between a commit and its parent (or against an empty file when
 * the commit has no parent / introduces a new file).
 * Returns the same shape as computeFileDiff.
 */
export async function computeCommitFileDiff(rootPath: string, relativePath: string, hash: string): Promise<DiffResult> {
  const language = guessLanguageFromPath(relativePath);
  const root = path.resolve(rootPath);
  const top = await resolveGitToplevel(root);
  if (!top || !hash) {
    return errorDiff("Not a git repository or missing commit hash", "commitRange");
  }

  const right = await readFileAtRevision(rootPath, relativePath, hash);
  let left: { ok: boolean; content: string; missing: boolean; revision?: string | null; error?: string };
  let leftLabel: string;
  try {
    const parentResult = await execFileText("git", ["rev-parse", `${hash}^`], { cwd: top });
    const parent = (parentResult.stdout || "").trim();
    if (parent) {
      left = await readFileAtRevision(rootPath, relativePath, parent);
      leftLabel = `commit ${parent.slice(0, 8)}`;
    } else {
      left = { ok: true, content: "", missing: true, revision: "" };
      leftLabel = "(no parent)";
    }
  } catch {
    left = { ok: true, content: "", missing: true, revision: "" };
    leftLabel = "(no parent)";
  }

  return {
    ok: !!(left && right),
    leftContent: left.content || "",
    rightContent: right.content || "",
    leftLabel,
    rightLabel: `commit ${hash.slice(0, 8)}`,
    leftMissing: !!left.missing,
    rightMissing: !!right.missing,
    leftError: left.error || "",
    rightError: right.error || "",
    language,
    revision: hash,
    source: "commitRange",
  };
}

/**
 * Diff a single file inside a stash against the commit the stash was based on.
 *
 * A stash is a commit with up to three parents:
 *   - `<ref>^1` = base commit (left side of the diff)
 *   - `<ref>`   = working-tree/index snapshot (right side)
 *   - `<ref>^3` = untracked-files snapshot (only present when stashed with -u)
 *
 * Handles modified (both present), added (left missing), deleted (right
 * missing), and untracked (content lives in `<ref>^3`, left is empty) files.
 */
export async function computeStashFileDiff(rootPath: string, ref: string, relativePath: string): Promise<DiffResult> {
  const language = guessLanguageFromPath(relativePath);
  const top = await resolveGitToplevel(path.resolve(rootPath));
  if (!top || !ref) {
    return errorDiff("Not a git repository or missing stash ref", "stash");
  }

  const base = `${ref}^1`;
  let left = await readFileAtRevision(rootPath, relativePath, base);
  let right = await readFileAtRevision(rootPath, relativePath, ref);

  // Untracked files are not part of the stash's primary tree — they live in
  // the third parent. When the file is absent from `<ref>` but present in
  // `<ref>^3`, treat it as a from-empty addition. Guard on `<ref>^3` actually
  // existing: a deleted tracked file is also absent from `<ref>`, but the stash
  // may have no untracked snapshot at all (stashed without -u).
  if (right.missing) {
    const hasUntrackedParent = await execFileText("git", ["rev-parse", "--verify", "--quiet", `${ref}^3`], {
      cwd: top,
    })
      .then(() => true)
      .catch(() => false);
    if (hasUntrackedParent) {
      const untracked = await readFileAtRevision(rootPath, relativePath, `${ref}^3`);
      if (untracked.ok && !untracked.missing) {
        right = untracked;
        left = { ok: true, content: "", missing: true, revision: "" };
      }
    }
  }

  return {
    ok: !!(left && right),
    leftContent: left.content || "",
    rightContent: right.content || "",
    leftLabel: `base ${ref}^`,
    rightLabel: ref,
    leftMissing: !!left.missing,
    rightMissing: !!right.missing,
    leftError: left.error || "",
    rightError: right.error || "",
    language,
    revision: ref,
    source: "stash",
  };
}
