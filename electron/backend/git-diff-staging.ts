import { createHash } from "node:crypto";
import { assertNotGitOption } from "./process-utils.js";
import {
  parseGitLog,
  extractErrorMessage,
  createStructuredResult,
  trimDiffPreview,
  renderUntrackedDiffPreview,
} from "./git-parsers.js";
import { normalizeStagePath, literalFileArgs, type WorkspaceRef } from "./git-manager-support.js";
import type { GitManager } from "./git-manager.js";

export async function diffPreview(
  this: GitManager,
  workspace: WorkspaceRef | null,
  {
    path: targetPath,
    scope = "unstaged",
    baseBranch = "",
    rootPath = "",
  }: { path?: string; scope?: string; baseBranch?: string; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const effectiveCwd = await this.workingDirectory(rootPath || workspace?.cwd || "");
  if (!effectiveCwd || !targetPath) {
    return {
      ok: false,
      scope,
      path: targetPath || "",
      diff: "",
      summary: "File path is required for diff preview.",
    };
  }

  const normalizedScope = ["staged", "unstaged", "branch", "conflict", "untracked"].includes(scope)
    ? scope
    : "unstaged";
  if (normalizedScope === "branch" && baseBranch) assertNotGitOption(baseBranch, "base branch");
  if (normalizedScope === "untracked") {
    const preview = await renderUntrackedDiffPreview(this.execGit.bind(this), effectiveCwd, targetPath);
    return {
      ok: preview.ok,
      scope: normalizedScope,
      path: targetPath,
      diff: preview.diff,
      diffToken: createHash("sha256").update(preview.diff).digest("hex"),
      summary: preview.summary || (preview.diff ? "" : "No diff output for the selected file."),
    };
  }

  const args = literalFileArgs(
    normalizedScope === "staged"
      ? ["diff", "--cached", "--", targetPath]
      : normalizedScope === "branch"
        ? ["diff", `${baseBranch || "HEAD"}...HEAD`, "--", targetPath]
        : ["diff", "--", targetPath],
    targetPath,
  );

  try {
    const result = await this.execGit(effectiveCwd, args);
    const diff = trimDiffPreview(result.stdout || result.stderr || "");
    return {
      ok: true,
      scope: normalizedScope,
      path: targetPath,
      diff,
      diffHeader: (result.stdout || "").split(/^(?=@@ )/m)[0] || "",
      diffToken: createHash("sha256")
        .update(result.stdout || "")
        .digest("hex"),
      summary: diff ? "" : "No diff output for the selected file.",
      ...(normalizedScope === "branch" ? {} : await this.readDiffPreviewSides(effectiveCwd, args)),
    };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string };
    return {
      ok: false,
      scope: normalizedScope,
      path: targetPath,
      diff: trimDiffPreview(err.stdout || err.stderr || ""),
      diffToken: createHash("sha256")
        .update(trimDiffPreview(err.stdout || err.stderr || ""))
        .digest("hex"),
      summary: extractErrorMessage(error),
    };
  }
}

/**
 * Both whole sides of a Changes diff preview, so the renderer shows the full
 * file instead of only the patch's first hunk. Rebuilt from one unlimited-
 * context diff, so git — not a disk read — decides what each side is. No
 * single text hunk (binary, mode-only, failure) returns nothing and the
 * renderer falls back to the patch.
 */
export async function readDiffPreviewSides(
  this: GitManager,
  cwd: string,
  diffArgs: string[],
): Promise<{ leftContent?: string; rightContent?: string }> {
  const separator = diffArgs.indexOf("--");
  const args = [...diffArgs.slice(0, separator), "--unified=100000000", ...diffArgs.slice(separator)];
  try {
    const { stdout } = await this.execGit(cwd, args);
    const hunks = String(stdout || "")
      .split(/(?=^@@ )/m)
      .filter((part) => part.startsWith("@@ "));
    if (hunks.length !== 1) return {};
    const left: string[] = [];
    const right: string[] = [];
    for (const line of hunks[0].split("\n").slice(1)) {
      if (line.startsWith("+")) right.push(line.slice(1));
      else if (line.startsWith("-")) left.push(line.slice(1));
      else if (line.startsWith(" ")) {
        left.push(line.slice(1));
        right.push(line.slice(1));
      }
    }
    return { leftContent: left.join("\n"), rightContent: right.join("\n") };
  } catch {
    return {};
  }
}

export async function stageHunk(
  this: GitManager,
  workspace: WorkspaceRef,
  {
    path: filePath,
    action = "stage",
    scope = "unstaged",
    diffToken,
    hunk,
    rootPath = "",
  }: { path: string; action?: string; scope?: string; diffToken: string; hunk: string; rootPath?: string },
): Promise<Record<string, unknown>> {
  const normalized = normalizeStagePath(filePath);
  if (!normalized || !/^[a-f0-9]{64}$/.test(diffToken) || !hunk || hunk.length > 2_000_000) {
    return createStructuredResult({ ok: false, summary: "Invalid or incomplete hunk staging request." });
  }
  if (
    (action !== "stage" && action !== "unstage") ||
    (action === "stage" && scope !== "unstaged") ||
    (action === "unstage" && scope !== "staged")
  ) {
    return createStructuredResult({
      ok: false,
      summary: "Hunk stage/unstage must target the matching index or working-tree diff.",
    });
  }
  return this.runWriteAction(workspace, {
    type: action === "stage" ? "stage-hunk" : "unstage-hunk",
    label: `${action === "stage" ? "Stage" : "Unstage"} hunk in ${normalized}`,
    allowDirty: true,
    rootPath,
    extraAudit: { path: normalized, scope },
    run: async (cwd) => {
      const current = await this.execGit(
        cwd,
        scope === "staged" ? ["diff", "--cached", "--", normalized] : ["diff", "--", normalized],
      );
      if (
        createHash("sha256")
          .update(current.stdout || "")
          .digest("hex") !== diffToken
      ) {
        throw new Error("This diff changed after it was loaded. Refresh it and try again.");
      }
      // The token proves which server diff was reviewed, but it must not
      // authorize arbitrary patch text supplied alongside that token.
      const currentDiff = current.stdout || "";
      const suppliedHunks = hunk.split(/(?=^@@ )/m).filter((part) => part.startsWith("@@ "));
      const currentHunks = currentDiff.split(/(?=^@@ )/m).filter((part) => part.startsWith("@@ "));
      const currentHeader = currentDiff.split(/^(?=@@ )/m)[0] || "";
      const suppliedHeader = hunk.split(/^(?=@@ )/m)[0] || "";
      if (
        suppliedHunks.length !== 1 ||
        currentHeader !== suppliedHeader ||
        suppliedHunks.some((selected) => !currentHunks.includes(selected))
      ) {
        throw new Error("The selected hunk does not match the current diff. Refresh it and try again.");
      }
      const applyArgs = action === "unstage" ? ["apply", "--cached", "--reverse", "-"] : ["apply", "--cached", "-"];
      const { stdout } = await this.execGit(cwd, applyArgs, { stdin: hunk });
      return { stdout: stdout || `${action === "stage" ? "Staged" : "Unstaged"} hunk in ${normalized}.`, stderr: "" };
    },
  });
}

export async function stageFile(
  this: GitManager,
  workspace: WorkspaceRef,
  { path: filePath, rootPath = "" }: { path: string; rootPath?: string },
): Promise<Record<string, unknown>> {
  const normalized = normalizeStagePath(filePath);
  if (!normalized) return createStructuredResult({ ok: false, summary: "Invalid repository-relative file path." });
  return this.runWriteAction(workspace, {
    type: "stage-file",
    label: `Stage ${normalized}`,
    allowDirty: true,
    rootPath,
    extraAudit: { path: normalized },
    run: (cwd) => this.execGit(cwd, literalFileArgs(["add", "--", normalized], normalized)),
  });
}

export async function unstageFile(
  this: GitManager,
  workspace: WorkspaceRef,
  { path: filePath, rootPath = "" }: { path: string; rootPath?: string },
): Promise<Record<string, unknown>> {
  const normalized = normalizeStagePath(filePath);
  if (!normalized) return createStructuredResult({ ok: false, summary: "Invalid repository-relative file path." });
  return this.runWriteAction(workspace, {
    type: "unstage-file",
    label: `Unstage ${normalized}`,
    allowDirty: true,
    rootPath,
    extraAudit: { path: normalized },
    run: async (cwd) => {
      try {
        await this.execGit(cwd, literalFileArgs(["restore", "--staged", "--", normalized], normalized));
      } catch {
        // Initial commits have no HEAD; reset the path from the empty tree via rm --cached.
        await this.execGit(cwd, literalFileArgs(["rm", "--cached", "--ignore-unmatch", "--", normalized], normalized));
      }
      return { stdout: `Unstaged ${normalized}.`, stderr: "" };
    },
  });
}

export async function commitStaged(
  this: GitManager,
  workspace: WorkspaceRef,
  { message, rootPath = "" }: { message: string; rootPath?: string },
): Promise<Record<string, unknown>> {
  const commitMessage = String(message || "").trim();
  const cwd = rootPath || workspace.cwd || "";
  if (!commitMessage) return createStructuredResult({ ok: false, summary: "Commit message is required." });
  if (!cwd) return createStructuredResult({ ok: false, summary: "Workspace has no working directory." });
  return this.runWriteAction(workspace, {
    type: "commit-staged",
    label: "Commit staged changes",
    allowDirty: true,
    rootPath,
    extraAudit: { stagedOnly: true },
    run: async (effectiveCwd) => {
      try {
        await this.execGit(effectiveCwd, ["diff", "--cached", "--quiet"]);
        throw new Error("There are no staged changes to commit.");
      } catch (error) {
        if (error instanceof Error && error.message === "There are no staged changes to commit.") throw error;
        if ((error as { exitCode?: number }).exitCode !== 1) throw error;
      }
      const result = await this.execGit(effectiveCwd, ["commit", "-m", commitMessage]);
      return result;
    },
  });
}

export async function logPage(
  this: GitManager,
  workspace: WorkspaceRef | null,
  {
    rootPath = "",
    baseBranch = "",
    skip = 0,
    limit = 100,
  }: { rootPath?: string; baseBranch?: string; skip?: number; limit?: number } = {},
): Promise<{ ok: boolean; commits: ReturnType<typeof parseGitLog>; hasMore: boolean; error?: string }> {
  const cwd = rootPath || workspace?.cwd || "";
  if (!cwd) return { ok: false, commits: [], hasMore: false, error: "Missing rootPath" };
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const safeSkip = Math.max(0, Math.floor(skip));
  if (baseBranch) assertNotGitOption(baseBranch, "base branch");
  const range = baseBranch ? `${baseBranch}..HEAD` : "HEAD";
  try {
    // Fetch one extra to detect if more remain.
    const result = await this.execGit(cwd, [
      "log",
      "--date=relative",
      "--pretty=format:%h%x09%ad%x09%an%x09%d%x09%s",
      "--skip",
      String(safeSkip),
      "-n",
      String(safeLimit + 1),
      range,
    ]);
    const all = parseGitLog(result.stdout || "");
    const hasMore = all.length > safeLimit;
    return { ok: true, commits: all.slice(0, safeLimit), hasMore };
  } catch (error) {
    return { ok: false, commits: [], hasMore: false, error: extractErrorMessage(error) };
  }
}

/**
 * Fetch full metadata for a single commit (used by the GitHistoryTab info
 * dialog so the user can read a long commit message in a real scrollable
 * pane and copy the full hash / body without the tooltip-truncates-long-
 * text problem).
 *
 * Returns a flat record with the full hash, abbreviated hash, author /
 * committer identities, ISO/relative dates, refs (decoration), subject,
 * full body, and the diff stat one-line shortlog. Using `-z` separators
 * keeps multi-line bodies intact.
 */
export async function commitInfo(
  this: GitManager,
  workspace: WorkspaceRef | null,
  { hash, rootPath = "" }: { hash?: string; rootPath?: string } = {},
): Promise<{
  ok: boolean;
  hash: string;
  shortHash?: string;
  parents?: string;
  author?: string;
  authorEmail?: string;
  committer?: string;
  committerEmail?: string;
  authorDate?: string;
  committerDate?: string;
  relativeDate?: string;
  refs?: string;
  subject?: string;
  body?: string;
  stat?: string;
  error?: string;
}> {
  const effectiveCwd = rootPath || workspace?.cwd || "";
  if (!effectiveCwd || !hash) {
    return { ok: false, hash: hash || "", error: "Workspace cwd and commit hash are required." };
  }

  assertNotGitOption(hash, "commit hash");

  // %x1f is unit-separator (rare in commit messages); we use it as a hard
  // delimiter so we don't have to deal with tab/newline collisions inside
  // the body. The trailing %B (full message) is kept last so anything goes.
  const SEP = "";
  const fmt = [
    "%H", // 0 full hash
    "%h", // 1 short hash
    "%P", // 2 parent hashes (space-separated)
    "%an", // 3 author name
    "%ae", // 4 author email
    "%aI", // 5 author date ISO
    "%cn", // 6 committer name
    "%ce", // 7 committer email
    "%cI", // 8 committer date ISO
    "%ar", // 9 author date relative
    "%d", // 10 ref names (decoration)
    "%s", // 11 subject
    "%B", // 12 full body (last so any newlines/separators don't break parsing)
  ].join(SEP);

  try {
    // Two purpose-built calls instead of one combined --shortstat +
    // --format=<fields>%B call: the old approach had to pop/regex-strip a
    // trailing shortstat line off the end of the raw %B body, which is
    // fragile if the commit message itself ever contains a line that looks
    // like a shortstat summary. Nothing follows %B in the metadata format
    // string, so there's no ambiguity about where the body ends; the stat
    // line comes from its own `--format=` (empty) call that prints nothing
    // else.
    const [metaResult, statResult] = await Promise.all([
      this.execGit(effectiveCwd, ["show", "--no-patch", `--format=${fmt}`, hash]),
      this.execGit(effectiveCwd, ["show", "--no-patch", "--shortstat", "--format=", hash]),
    ]);
    const raw = String(metaResult.stdout || "").replace(/\r\n/g, "\n");
    const parts = raw.split(SEP);
    if (parts.length < 13) {
      return { ok: false, hash, error: "Could not parse git show output." };
    }
    // The 12th field is %B (full body); re-join indices ≥12 in case anyone
    // ever sneaks SEP into a commit message.
    const body = parts.slice(12).join(SEP).trim();
    const stat = String(statResult.stdout || "")
      .replace(/\r\n/g, "\n")
      .trim();
    return {
      ok: true,
      hash: parts[0] || hash,
      shortHash: parts[1] || "",
      parents: parts[2] || "",
      author: parts[3] || "",
      authorEmail: parts[4] || "",
      authorDate: parts[5] || "",
      committer: parts[6] || "",
      committerEmail: parts[7] || "",
      committerDate: parts[8] || "",
      relativeDate: parts[9] || "",
      refs: (parts[10] || "").trim().replace(/^\(/, "").replace(/\)$/, ""),
      subject: parts[11] || "",
      body,
      stat,
    };
  } catch (error) {
    return { ok: false, hash, error: extractErrorMessage(error) };
  }
}

export async function commitDiff(
  this: GitManager,
  workspace: WorkspaceRef | null,
  { hash, rootPath = "" }: { hash?: string; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const effectiveCwd = rootPath || workspace?.cwd;
  if (!effectiveCwd || !hash) {
    return { ok: false, hash: hash || "", diff: "", summary: "Workspace cwd and commit hash are required." };
  }
  assertNotGitOption(hash, "commit hash");

  try {
    const result = await this.execGit(effectiveCwd, ["show", "--stat", "--patch", hash]);
    return {
      ok: true,
      hash,
      diff: trimDiffPreview(result.stdout || "", 600),
      summary: "",
    };
  } catch (error) {
    return {
      ok: false,
      hash,
      diff: "",
      summary: extractErrorMessage(error),
    };
  }
}
