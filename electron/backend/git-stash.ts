import path from "node:path";
import os from "node:os";
import { rm as fsRm } from "node:fs/promises";
import { assertNotGitOption } from "./process-utils.js";
import { getLogger } from "./logger.js";
import { errorMessage } from "../shared/error-message.js";
import { sharedReviewGitLocks } from "./review-git/locks.js";
import {
  extractErrorMessage,
  createStructuredResult,
  joinRawOutput,
  parseStashNumstat,
  parseStashNameStatus,
  parseConflictPaths,
  EMPTY_TREE_SHA,
} from "./git-parsers.js";
import type { StashEntry, StashFile } from "./git-parsers.js";
import { type WorkspaceRef } from "./git-manager-support.js";
import type { GitManager } from "./git-manager.js";

const log = getLogger("git");

export async function stash(
  this: GitManager,
  workspace: WorkspaceRef | null,
  {
    message = "",
    rootPath = "",
    includeUntracked = true,
    keepIndex = false,
    paths = [],
    allowEmptyInitialCommit = false,
  }: {
    message?: string;
    rootPath?: string;
    includeUntracked?: boolean;
    keepIndex?: boolean;
    paths?: string[];
    allowEmptyInitialCommit?: boolean;
  } = {},
): Promise<Record<string, unknown>> {
  const effectiveCwd = rootPath || workspace?.cwd;
  if (!effectiveCwd) {
    return createStructuredResult({ ok: false, summary: "Workspace has no working directory." });
  }
  return this.runAuditedGitMutation(workspace, effectiveCwd, "stash", async (effectiveCwd) => {
    try {
      // git stash needs a base commit to stash against. On an unborn HEAD (a
      // freshly `git init`'d repo with no commits yet) every variant fails with
      // the cryptic "You do not have the initial commit yet". Either signal the
      // caller to offer a one-click fix (needsInitialCommit), or — when the user
      // accepted it — create an empty root commit so the stash has a base.
      const head = await this.execGit(effectiveCwd, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => ({
        stdout: "",
        stderr: "",
      }));
      if (!String(head.stdout || "").trim()) {
        if (!allowEmptyInitialCommit) {
          return {
            ...createStructuredResult({
              ok: false,
              summary: "Cannot stash: the repository has no commits yet. Create an initial commit first.",
            }),
            needsInitialCommit: true,
          };
        }
        await this.execGit(effectiveCwd, ["commit", "--allow-empty", "-m", "Initial commit"]);
      }
      const args = ["stash", "push"];
      // Default ON to match the previous behaviour; callers may opt out.
      if (includeUntracked !== false) args.push("--include-untracked");
      if (keepIndex) args.push("--keep-index");
      if (message) args.push("-m", message);
      // Path-scoped stash: only the listed files are stashed, the rest stay in
      // the working tree. Everything after `--` is treated by git as a pathspec
      // (no option injection possible), and execGit passes args as an array so
      // there is no shell to escape. Drop empties/non-strings defensively.
      const safePaths = (Array.isArray(paths) ? paths : []).filter(
        (p): p is string => typeof p === "string" && p.length > 0,
      );
      if (safePaths.length) args.push("--", ...safePaths);
      const result = await this.execGit(effectiveCwd, args);
      const combined = joinRawOutput(result.stdout, result.stderr);
      if (/no local changes to save/i.test(combined)) {
        return createStructuredResult({
          ok: false,
          summary: "No local changes to stash.",
          rawOutput: combined,
        });
      }
      return createStructuredResult({
        ok: true,
        summary: "Changes stashed successfully.",
        rawOutput: combined,
      });
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string };
      const raw = joinRawOutput(err.stdout, err.stderr);
      return createStructuredResult({
        ok: false,
        // Surface the actual git error (e.g. "pathspec '…' did not match",
        // "You do not have the initial commit yet") instead of a generic label,
        // matching the sibling stash methods. Falls back when git wrote nothing.
        summary: raw || "Stash failed.",
        rawOutput: raw,
      });
    }
  });
}

/**
 * Run a git command and wrap the result into a success/failure summary
 * object — the shape shared by the stash pop/apply/drop and tag
 * create/delete operations. `onFailure` is an optional hook for callers
 * that need to inspect the failure output before falling back to
 * `failSummary` (e.g. the stash methods' conflict detection): return a
 * full result object to override the default failure result, or
 * null/undefined to fall through to it.
 */
export async function execToResult(
  this: GitManager,
  cwd: string,
  args: string[],
  okSummary: string,
  failSummary: string,
  onFailure?: (combined: string) => Record<string, unknown> | null,
): Promise<Record<string, unknown>> {
  try {
    const result = await this.execGit(cwd, args);
    return createStructuredResult({
      ok: true,
      summary: okSummary,
      rawOutput: joinRawOutput(result.stdout, result.stderr),
    });
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string };
    const combined = joinRawOutput(err.stdout, err.stderr);
    const custom = onFailure?.(combined);
    if (custom) return custom;
    return createStructuredResult({ ok: false, summary: failSummary, rawOutput: combined });
  }
}

/** @internal */
export async function runAuditedGitMutation(
  this: GitManager,
  workspace: WorkspaceRef | null,
  rootPath: string,
  type:
    | "stash"
    | "stash-pop"
    | "stash-apply"
    | "stash-drop"
    | "stash-branch"
    | "stash-import"
    | "resolve-conflict"
    | "unresolve-conflict"
    | "remove-worktree"
    | "merge-into-base",
  run: (cwd: string) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const cwd = await this.workingDirectory(rootPath || String(workspace?.cwd || ""));
  if (!cwd) return createStructuredResult({ ok: false, summary: "Workspace has no working directory." });
  const targetWorkspace = workspace || { id: "unknown", cwd };
  return sharedReviewGitLocks.withWorktree(cwd, async () => {
    const startedAt = Date.now();
    const snapshot = await this._inspectRoot(targetWorkspace, cwd).catch((): Record<string, unknown> => ({}));
    let result: Record<string, unknown>;
    let errorMessage = "";
    try {
      result = await run(cwd);
    } catch (error) {
      errorMessage = extractErrorMessage(error);
      result = createStructuredResult({ ok: false, summary: errorMessage || `Git ${type} operation failed.` });
    }
    this.invalidateSnapshotCache(targetWorkspace.id, cwd);
    this._logGitAudit({
      type,
      connection: null,
      success: result.ok === true,
      durationMs: Date.now() - startedAt,
      errorMessage: errorMessage || (result.ok === false ? String(result.summary || "") : ""),
      workspaceId: targetWorkspace.id,
      remoteUrl: String(Object.values((snapshot.remotes as Record<string, unknown>) || {})[0] || ""),
      extra: { rootPath: cwd },
    });
    return result;
  });
}

export async function stashPop(
  this: GitManager,
  workspace: WorkspaceRef | null,
  { rootPath = "", ref = "" }: { rootPath?: string; ref?: string } = {},
): Promise<Record<string, unknown>> {
  const effectiveCwd = rootPath || workspace?.cwd;
  if (!effectiveCwd) {
    return createStructuredResult({ ok: false, summary: "Workspace has no working directory." });
  }
  if (ref) assertNotGitOption(ref, "stash ref");
  const args = ["stash", "pop"];
  if (ref) args.push(ref);
  return this.runAuditedGitMutation(workspace, effectiveCwd, "stash-pop", (cwd) =>
    this.execToResult(cwd, args, "Stash applied and removed.", "Stash pop failed.", (combined) => {
      // Modern git refuses to drop the entry on conflict — it stays in place.
      if (!/CONFLICT|conflict/i.test(combined)) return null;
      return createStructuredResult({
        ok: false,
        summary: "Pop produced conflicts. Stash entry kept — resolve in the Changes tab and drop it manually.",
        conflicts: parseConflictPaths(combined),
        rawOutput: combined,
      });
    }),
  );
}

// ─── Stash detail / lifecycle operations ──────────────────────────

export async function listStashes(
  this: GitManager,
  workspace: WorkspaceRef | null,
  { rootPath = "" }: { rootPath?: string } = {},
): Promise<{ ok: boolean; stashes: StashEntry[]; summary: string }> {
  const effectiveCwd = rootPath || workspace?.cwd;
  if (!effectiveCwd) {
    return { ok: false, stashes: [], summary: "Workspace has no working directory." };
  }
  try {
    // %P (parent hashes) gets us each stash's base commit SHA for free —
    // no extra `git log <ref>^1` subprocess per stash needed.
    const result = await this.execGit(effectiveCwd, ["stash", "list", "--format=%gd%x09%ct%x09%H%x09%gs%x09%an%x09%P"]);
    const lines = String(result.stdout || "")
      .split(/\r?\n/)
      .filter(Boolean);

    // First pass: parse the reflog fields (no subprocess spawning here).
    const parsed = lines.map((line, i) => {
      const [ref, ct, hash, subject, author, parents] = line.split("\t");
      const idxMatch = /stash@\{(\d+)\}/.exec(ref || "");
      const index = idxMatch ? parseInt(idxMatch[1], 10) : i;
      const subj = subject || "";
      const m = /^(WIP on |On )([^:]+): (.*)$/.exec(subj);
      let branch = "";
      let customMessage: string;
      let isWipDefault = false;
      if (m) {
        branch = m[2];
        if (m[1] === "WIP on ") {
          customMessage = "";
          isWipDefault = true;
        } else {
          customMessage = m[3];
        }
      } else {
        customMessage = subj;
      }
      const date = ct ? new Date(parseInt(ct, 10) * 1000).toISOString() : "";
      // First parent of the stash commit = the base commit it was created on.
      const baseSha = (parents || "").trim().split(/\s+/)[0] || "";
      return {
        ref: ref || "",
        index,
        hash: hash || "",
        date,
        author: author || "",
        branch,
        baseSha,
        subj,
        customMessage,
        isWipDefault,
      };
    });

    // Second pass: one batched `git log --no-walk` across every distinct
    // base SHA (instead of one `git log` per stash), and every stash's
    // touched-file list fetched concurrently (instead of sequentially) —
    // both run in parallel since they don't depend on each other.
    const uniqueBaseShas = [...new Set(parsed.map((p) => p.baseSha).filter(Boolean))];
    const [baseInfoMap, filePathsList] = await Promise.all([
      this._resolveStashBaseCommits(effectiveCwd, uniqueBaseShas),
      Promise.all(parsed.map((p) => this.stashShowNameOnly(effectiveCwd, p.ref))),
    ]);

    const stashes: StashEntry[] = parsed.map((p, i) => {
      const baseInfo = p.baseSha ? baseInfoMap.get(p.baseSha) : undefined;
      const filePaths = filePathsList[i];
      return {
        index: p.index,
        ref: p.ref,
        hash: p.hash,
        date: p.date,
        author: p.author,
        branch: p.branch,
        baseCommit: baseInfo?.baseCommit || "",
        baseSubject: baseInfo?.baseSubject || "",
        message: p.subj,
        customMessage: p.customMessage,
        isWipDefault: p.isWipDefault,
        fileCount: filePaths.length,
        filePaths,
      };
    });
    return { ok: true, stashes, summary: `${stashes.length} stash(es) found.` };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string };
    return {
      ok: false,
      stashes: [],
      summary: joinRawOutput(err.stdout, err.stderr) || "Failed to list stashes.",
    };
  }
}

/**
 * Batch-resolve short hash + subject for a set of base commit SHAs in one
 * `git log --no-walk` call, instead of one `git log -1 <ref>^1` per stash.
 */
export async function _resolveStashBaseCommits(
  this: GitManager,
  cwd: string,
  baseShas: string[],
): Promise<Map<string, { baseCommit: string; baseSubject: string }>> {
  const map = new Map<string, { baseCommit: string; baseSubject: string }>();
  if (!baseShas.length) return map;
  try {
    const result = await this.execGit(cwd, ["log", "--no-walk", "--format=%H%x09%h%x09%s", ...baseShas]);
    for (const line of String(result.stdout || "")
      .split(/\r?\n/)
      .filter(Boolean)) {
      const [full, short, ...subjectParts] = line.split("\t");
      if (full) map.set(full, { baseCommit: short || "", baseSubject: subjectParts.join("\t") });
    }
  } catch {
    // Detached or unborn base — leave every entry blank (same fallback the
    // old per-stash `git log -1 <ref>^1` catch produced).
  }
  return map;
}

export async function stashShowNameOnly(this: GitManager, cwd: string, ref: string): Promise<string[]> {
  try {
    const res = await this.execGit(cwd, ["stash", "show", "--include-untracked", "--name-only", ref]);
    return String(res.stdout || "")
      .split(/\r?\n/)
      .filter(Boolean);
  } catch {
    try {
      const res = await this.execGit(cwd, ["stash", "show", "--name-only", ref]);
      return String(res.stdout || "")
        .split(/\r?\n/)
        .filter(Boolean);
    } catch {
      return [];
    }
  }
}

export async function stashFiles(
  this: GitManager,
  workspace: WorkspaceRef | null,
  { rootPath = "", ref = "" }: { rootPath?: string; ref?: string } = {},
): Promise<{ ok: boolean; files: StashFile[]; baseCommit: string; summary: string }> {
  const effectiveCwd = rootPath || workspace?.cwd;
  if (!effectiveCwd) {
    return { ok: false, files: [], baseCommit: "", summary: "Workspace has no working directory." };
  }
  if (!ref) {
    return { ok: false, files: [], baseCommit: "", summary: "Stash ref is required." };
  }
  try {
    let baseCommit = "";
    try {
      const baseRes = await this.execGit(effectiveCwd, ["rev-parse", "--short", `${ref}^1`]);
      baseCommit = String(baseRes.stdout || "").trim();
    } catch {
      // ignore
    }

    // Tracked changes: name-status (codes + rename/copy paths).
    const nameStatusRes = await this.execGit(effectiveCwd, ["stash", "show", "--name-status", ref]).catch(() => ({
      stdout: "",
      stderr: "",
    }));
    // Numbers per file: numstat ("-\t-" ⇒ binary).
    const numstatRes = await this.execGit(effectiveCwd, ["stash", "show", "--numstat", ref]).catch(() => ({
      stdout: "",
      stderr: "",
    }));

    const numstat = parseStashNumstat(String(numstatRes.stdout || ""));
    const files: StashFile[] = parseStashNameStatus(String(nameStatusRes.stdout || ""), numstat);

    // Untracked files (only present when the stash was made with -u) live in
    // the third parent. List them and diff against the empty tree for counts.
    const hasUntracked = await this.refExists(effectiveCwd, `${ref}^3`);
    if (hasUntracked) {
      const untrackedNumstat = await this.execGit(effectiveCwd, [
        "diff",
        "--numstat",
        EMPTY_TREE_SHA,
        `${ref}^3`,
      ]).catch(() => ({ stdout: "", stderr: "" }));
      const counts = parseStashNumstat(String(untrackedNumstat.stdout || ""));
      const seen = new Set(files.map((f) => f.path));
      for (const [p, c] of counts) {
        if (seen.has(p)) continue;
        files.push({
          path: p,
          code: "?",
          status: "untracked",
          additions: c.binary ? 0 : c.additions,
          deletions: 0,
          isBinary: c.binary,
        });
      }
    }

    return { ok: true, files, baseCommit, summary: `${files.length} file(s) in ${ref}.` };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string };
    return {
      ok: false,
      files: [],
      baseCommit: "",
      summary: joinRawOutput(err.stdout, err.stderr) || "Failed to read stash files.",
    };
  }
}

export async function refExists(this: GitManager, cwd: string, ref: string): Promise<boolean> {
  try {
    await this.execGit(cwd, ["rev-parse", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

export async function stashApply(
  this: GitManager,
  workspace: WorkspaceRef | null,
  { rootPath = "", ref = "" }: { rootPath?: string; ref?: string } = {},
): Promise<Record<string, unknown>> {
  const effectiveCwd = rootPath || workspace?.cwd;
  if (!effectiveCwd) {
    return createStructuredResult({ ok: false, summary: "Workspace has no working directory." });
  }
  const args = ["stash", "apply"];
  if (ref) args.push(ref);
  return this.runAuditedGitMutation(workspace, effectiveCwd, "stash-apply", (cwd) =>
    this.execToResult(cwd, args, "Stash applied. The stash entry was kept.", "Stash apply failed.", (combined) => {
      // `git stash apply` exits non-zero on conflicts but still writes the
      // changes (with conflict markers) into the working tree.
      if (!/CONFLICT|conflict/i.test(combined)) return null;
      return createStructuredResult({
        ok: true,
        summary: "Stash applied with conflicts. Resolve them in the Changes tab.",
        warnings: ["Stash applied with conflicts. Resolve them in the Changes tab."],
        conflicts: parseConflictPaths(combined),
        rawOutput: combined,
      });
    }),
  );
}

export async function stashDrop(
  this: GitManager,
  workspace: WorkspaceRef | null,
  { rootPath = "", ref = "" }: { rootPath?: string; ref?: string } = {},
): Promise<Record<string, unknown>> {
  const effectiveCwd = rootPath || workspace?.cwd;
  if (!effectiveCwd) {
    return createStructuredResult({ ok: false, summary: "Workspace has no working directory." });
  }
  const args = ["stash", "drop"];
  if (ref) args.push(ref);
  return this.runAuditedGitMutation(workspace, effectiveCwd, "stash-drop", (cwd) =>
    this.execToResult(cwd, args, "Stash dropped.", "Stash drop failed."),
  );
}

export async function stashBranch(
  this: GitManager,
  workspace: WorkspaceRef | null,
  {
    rootPath = "",
    ref = "",
    branchName = "",
    switchImmediately = true,
  }: { rootPath?: string; ref?: string; branchName?: string; switchImmediately?: boolean } = {},
): Promise<Record<string, unknown>> {
  const effectiveCwd = rootPath || workspace?.cwd;
  if (!effectiveCwd) {
    return createStructuredResult({ ok: false, summary: "Workspace has no working directory." });
  }
  const name = String(branchName || "").trim();
  if (!name || name.startsWith("-") || !/^[A-Za-z0-9._/-]+$/.test(name)) {
    return createStructuredResult({ ok: false, summary: "Invalid branch name." });
  }
  return this.runAuditedGitMutation(workspace, effectiveCwd, "stash-branch", async (effectiveCwd) => {
    try {
      if (switchImmediately) {
        // Native path: create branch from the stash base, check it out, apply
        // the stash, and drop the entry. Requires a clean working tree.
        const status = await this.execGit(effectiveCwd, ["status", "--porcelain"]).catch(() => ({
          stdout: "",
          stderr: "",
        }));
        if (String(status.stdout || "").trim()) {
          return createStructuredResult({
            ok: false,
            summary:
              "Working tree has uncommitted changes. Commit or stash them first, or uncheck 'Switch immediately'.",
          });
        }
        const result = await this.execGit(effectiveCwd, ["stash", "branch", name, ref]);
        return createStructuredResult({
          ok: true,
          summary: `Created and switched to '${name}' from the stash.`,
          rawOutput: joinRawOutput(result.stdout, result.stderr),
        });
      }
      // Non-switching path: just create the branch ref at the stash base. The
      // stash is kept intact and the current branch/working tree are untouched.
      const result = await this.execGit(effectiveCwd, ["branch", name, `${ref}^1`]);
      return createStructuredResult({
        ok: true,
        summary: `Created branch '${name}' from the stash base. The stash was kept.`,
        rawOutput: joinRawOutput(result.stdout, result.stderr),
      });
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string };
      return createStructuredResult({
        ok: false,
        summary: "Branch from stash failed.",
        rawOutput: joinRawOutput(err.stdout, err.stderr),
      });
    }
  });
}

export async function stashFileDiff(
  this: GitManager,
  workspace: WorkspaceRef | null,
  { rootPath = "", ref = "", relativePath = "" }: { rootPath?: string; ref?: string; relativePath?: string } = {},
): Promise<unknown> {
  const effectiveCwd = rootPath || workspace?.cwd;
  const { computeStashFileDiff } = await import("./file-manager.js");
  return computeStashFileDiff(effectiveCwd || "", ref, relativePath);
}

export async function stashExportPatch(
  this: GitManager,
  workspace: WorkspaceRef | null,
  { rootPath = "", ref = "" }: { rootPath?: string; ref?: string } = {},
): Promise<{ ok: boolean; patch: string; suggestedFilename: string; summary: string }> {
  const effectiveCwd = rootPath || workspace?.cwd;
  if (!effectiveCwd) {
    return { ok: false, patch: "", suggestedFilename: "", summary: "Workspace has no working directory." };
  }
  if (!ref) {
    return { ok: false, patch: "", suggestedFilename: "", summary: "Stash ref is required." };
  }
  try {
    const { composeStashPatch, suggestStashFilename } = await import("./git-stash-patch.js");
    const listed = await this.listStashes(workspace, { rootPath });
    const entry = listed.stashes.find((s) => s.ref === ref);

    // Tracked + staged changes as a binary-safe unified diff.
    const trackedRes = await this.execGit(effectiveCwd, ["stash", "show", "--binary", "--no-color", "-p", ref]);
    let body = String(trackedRes.stdout || "");

    // Untracked files (stash^3) — append a from-empty diff per file.
    const includesUntracked = await this.refExists(effectiveCwd, `${ref}^3`);
    if (includesUntracked) {
      const untrackedRes = await this.execGit(effectiveCwd, [
        "diff",
        "--binary",
        "--no-color",
        EMPTY_TREE_SHA,
        `${ref}^3`,
      ]).catch(() => ({ stdout: "", stderr: "" }));
      const untrackedBody = String(untrackedRes.stdout || "");
      if (untrackedBody.trim()) {
        body = body.trim() ? `${body.replace(/\s*$/, "")}\n${untrackedBody}` : untrackedBody;
      }
    }

    const meta = {
      baseCommit: entry?.baseCommit || "",
      branch: entry?.branch || "",
      message: entry?.customMessage || (entry?.isWipDefault ? "WIP" : ""),
      includesUntracked,
    };
    const patch = composeStashPatch(meta, body);
    const suggestedFilename = suggestStashFilename({
      index: entry?.index ?? 0,
      branch: entry?.branch || "",
      customMessage: entry?.customMessage || "",
      date: entry?.date || "",
    });
    return { ok: true, patch, suggestedFilename, summary: "Patch composed." };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string };
    return {
      ok: false,
      patch: "",
      suggestedFilename: "",
      summary: joinRawOutput(err.stdout, err.stderr) || "Failed to export stash patch.",
    };
  }
}

export async function stashImportPatch(
  this: GitManager,
  workspace: WorkspaceRef | null,
  { rootPath = "", patch = "", message = "" }: { rootPath?: string; patch?: string; message?: string } = {},
): Promise<Record<string, unknown>> {
  const effectiveCwd = rootPath || workspace?.cwd;
  if (!effectiveCwd) {
    return createStructuredResult({ ok: false, summary: "Workspace has no working directory." });
  }
  return this.runAuditedGitMutation(workspace, effectiveCwd, "stash-import", (cwd) =>
    this.stashImportPatchUnlocked(workspace, { rootPath: cwd, patch, message }),
  );
}

export async function stashImportPatchUnlocked(
  this: GitManager,
  workspace: WorkspaceRef | null,
  { rootPath = "", patch = "", message = "" }: { rootPath?: string; patch?: string; message?: string },
): Promise<Record<string, unknown>> {
  const effectiveCwd = rootPath || workspace?.cwd;
  if (!effectiveCwd) {
    return createStructuredResult({ ok: false, summary: "Workspace has no working directory." });
  }
  if (!patch || !patch.trim()) {
    return createStructuredResult({ ok: false, summary: "Patch is empty." });
  }

  const { parseStashPatch, validatePatchPaths } = await import("./git-stash-patch.js");
  const safety = validatePatchPaths(patch, effectiveCwd);
  if (!safety.ok) {
    return createStructuredResult({
      ok: false,
      summary: `Patch references a path outside the repository (${safety.badPath}). Import refused.`,
    });
  }

  const parsed = parseStashPatch(patch);
  const importMessage = (message || parsed.message || "Imported stash").trim();

  const os = await import("node:os");
  const fs = await import("node:fs/promises");
  const crypto = await import("node:crypto");
  const tmpFile = path.join(os.tmpdir(), `strideterm-stash-import-${crypto.randomUUID()}.patch`);

  let autoStashed = false;
  const warnings: string[] = [];

  try {
    await fs.writeFile(tmpFile, patch, "utf8");

    // If the tree is dirty, set the user's current changes aside FIRST so the
    // patch is checked and applied against a clean tree. Checking before the
    // auto-stash would test the patch against the dirty tree it will never be
    // applied to — an overlapping local edit could fail `--check` even when
    // the patch applies fine once those edits are stashed away.
    const status = await this.execGit(effectiveCwd, ["status", "--porcelain"]).catch(() => ({
      stdout: "",
      stderr: "",
    }));
    if (String(status.stdout || "").trim()) {
      await this.execGit(effectiveCwd, [
        "stash",
        "push",
        "--include-untracked",
        "-m",
        "strideterm: changes set aside before patch import",
      ]);
      autoStashed = true;
      warnings.push("Your existing changes were stashed before importing.");
    }

    // Never write changes if the patch doesn't apply cleanly. If we already
    // set the user's changes aside, restore them before bailing so a rejected
    // import is a no-op from their point of view.
    try {
      await this.execGit(effectiveCwd, ["apply", "--check", tmpFile]);
    } catch (checkErr) {
      const err = checkErr as { stdout?: string; stderr?: string };
      if (autoStashed) {
        await this.execGit(effectiveCwd, ["stash", "pop"]).catch(() => {});
      }
      return createStructuredResult({
        ok: false,
        summary: "Patch does not apply cleanly to this branch.",
        rawOutput: joinRawOutput(err.stdout, err.stderr),
      });
    }

    await this.execGit(effectiveCwd, ["apply", tmpFile]);
    const pushArgs = ["stash", "push", "--include-untracked", "-m", importMessage];
    const result = await this.execGit(effectiveCwd, pushArgs);

    return createStructuredResult({
      ok: true,
      summary: `Imported patch as a new stash: "${importMessage}".`,
      warnings,
      rawOutput: joinRawOutput(result.stdout, result.stderr),
    });
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string };
    // The apply (or the final stash push) failed after we already set the
    // user's changes aside. Restore them best-effort so a failed import
    // doesn't look like it wiped local work — a pop failure here must not
    // mask the real error, so just log it.
    if (autoStashed) {
      await this.execGit(effectiveCwd, ["stash", "pop"]).catch((popErr) => {
        log.warn("stashImportPatch: failed to restore auto-stash after import failure", {
          cwd: effectiveCwd,
          err: extractErrorMessage(popErr),
        });
      });
    }
    return createStructuredResult({
      ok: false,
      summary: "Failed to import patch.",
      warnings,
      rawOutput: joinRawOutput(err.stdout, err.stderr),
    });
  } finally {
    await fsRm(tmpFile, { force: true }).catch(() => {});
  }
}
