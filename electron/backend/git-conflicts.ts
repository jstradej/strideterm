import path from "node:path";
import { readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { errorMessage } from "../shared/error-message.js";
import { createStructuredResult, parseLsFilesUntracked } from "./git-parsers.js";
import { normalizeStagePath, type WorkspaceRef } from "./git-manager-support.js";
import type { GitManager } from "./git-manager.js";

export async function listConflicts(
  this: GitManager,
  workspace: WorkspaceRef,
  { rootPath = "" }: { rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const effectiveCwd = rootPath || workspace?.cwd || "";
  if (!effectiveCwd) return { ok: false, entries: [], summary: "No workspace directory." };
  try {
    const result = await this.execGit(effectiveCwd, ["ls-files", "-u"]);
    const entries = parseLsFilesUntracked(result.stdout);
    // Detect binary files via null-byte sniff on the worktree file
    const entriesWithBinary = await Promise.all(
      entries.map(async (entry) => {
        const absPath = path.join(effectiveCwd, entry.path);
        let binary = false;
        try {
          // Read first 8000 bytes to detect binary
          const buf = Buffer.alloc(8000);
          const fh = await import("node:fs/promises").then((m) => m.open(absPath, "r"));
          try {
            const { bytesRead } = await fh.read(buf, 0, 8000, 0);
            binary = buf.slice(0, bytesRead).includes(0);
          } finally {
            await fh.close();
          }
        } catch {
          /* use false */
        }
        return { ...entry, binary };
      }),
    );
    return { ok: true, entries: entriesWithBinary };
  } catch (err) {
    return { ok: false, entries: [], summary: errorMessage(err) };
  }
}

export async function conflictDetail(
  this: GitManager,
  workspace: WorkspaceRef,
  { filePath, rootPath = "" }: { filePath: string; rootPath?: string },
): Promise<Record<string, unknown>> {
  const effectiveCwd = rootPath || workspace?.cwd || "";
  if (!effectiveCwd || !filePath) {
    return { ok: false, summary: "File path and workspace directory are required." };
  }
  const normalized = normalizeStagePath(filePath);
  if (!normalized) return createStructuredResult({ ok: false, summary: "Invalid conflict file path." });

  const readStage = async (stage: number): Promise<string> => {
    try {
      const result = await this.execGit(effectiveCwd, ["show", `:${stage}:${normalized}`]);
      return String(result.stdout || "");
    } catch {
      return "";
    }
  };

  const [base, ours, theirs] = await Promise.all([readStage(1), readStage(2), readStage(3)]);

  let worktree = "";
  try {
    worktree = await fsReadFile(path.join(effectiveCwd, normalized), "utf-8");
  } catch {
    /* file may not exist for delete conflicts */
  }

  // Detect binary via null byte
  const binary = worktree.includes("\0") || base.includes("\0") || ours.includes("\0") || theirs.includes("\0");

  // Get labels from operationState
  let sides = { ours: "Ours", theirs: "Theirs" };
  try {
    const snap = await (rootPath ? this._inspectRoot(workspace, rootPath) : this.inspectWorkspace(workspace));
    const opSides = (snap.operationState as Record<string, unknown>)?.sides as {
      ours: string;
      theirs: string;
    } | null;
    if (opSides?.ours && opSides?.theirs) sides = opSides;
  } catch {
    /* use defaults */
  }

  // Conflict type from ls-files -u
  let conflictType = "both-modified";
  try {
    const r = await this.execGit(effectiveCwd, ["ls-files", "-u", "--", normalized]);
    const entries = parseLsFilesUntracked(r.stdout);
    if (entries[0]) conflictType = entries[0].conflictType;
  } catch {
    /* use default */
  }

  return { ok: true, filePath: normalized, base, ours, theirs, worktree, binary, conflictType, sides };
}

export async function resolveConflict(
  this: GitManager,
  workspace: WorkspaceRef,
  input: { filePath: string; mode: "ours" | "theirs" | "manual" | "delete"; content?: string; rootPath?: string },
): Promise<Record<string, unknown>> {
  const effectiveCwd = input.rootPath || workspace?.cwd || "";
  if (!effectiveCwd || !input.filePath) {
    return createStructuredResult({ ok: false, summary: "File path and workspace directory are required." });
  }
  return this.runAuditedGitMutation(workspace, effectiveCwd, "resolve-conflict", (cwd) =>
    this.resolveConflictUnlocked(workspace, { ...input, rootPath: cwd }),
  );
}

export async function resolveConflictUnlocked(
  this: GitManager,
  workspace: WorkspaceRef,
  {
    filePath,
    mode,
    content,
    rootPath = "",
  }: { filePath: string; mode: "ours" | "theirs" | "manual" | "delete"; content?: string; rootPath?: string },
): Promise<Record<string, unknown>> {
  const effectiveCwd = rootPath || workspace?.cwd || "";
  if (!effectiveCwd || !filePath) {
    return createStructuredResult({ ok: false, summary: "File path and workspace directory are required." });
  }
  const normalized = normalizeStagePath(filePath);
  if (!normalized) return createStructuredResult({ ok: false, summary: "Invalid conflict file path." });
  try {
    if (mode === "delete") {
      await this.execGit(effectiveCwd, ["rm", "-f", "--", normalized]);
      return createStructuredResult({ ok: true, summary: `Deleted ${normalized}.` });
    }
    if (mode === "ours") {
      await this.execGit(effectiveCwd, ["checkout", "--ours", "--", normalized]);
      await this.execGit(effectiveCwd, ["add", "--", normalized]);
      return createStructuredResult({ ok: true, summary: `Resolved ${normalized} using our version.` });
    }
    if (mode === "theirs") {
      await this.execGit(effectiveCwd, ["checkout", "--theirs", "--", normalized]);
      await this.execGit(effectiveCwd, ["add", "--", normalized]);
      return createStructuredResult({ ok: true, summary: `Resolved ${normalized} using their version.` });
    }
    if (mode === "manual") {
      if (content === undefined) {
        return createStructuredResult({ ok: false, summary: "Content is required for manual resolution." });
      }
      await fsWriteFile(path.join(effectiveCwd, normalized), content, "utf-8");
      await this.execGit(effectiveCwd, ["add", "--", normalized]);
      return createStructuredResult({ ok: true, summary: `Resolved ${normalized} with manual edits.` });
    }
    return createStructuredResult({ ok: false, summary: `Unknown resolution mode: ${mode}` });
  } catch (err) {
    return createStructuredResult({
      ok: false,
      summary: errorMessage(err),
    });
  }
}

export async function unresolveConflict(
  this: GitManager,
  workspace: WorkspaceRef,
  input: { filePath: string; rootPath?: string },
): Promise<Record<string, unknown>> {
  const effectiveCwd = input.rootPath || workspace?.cwd || "";
  if (!effectiveCwd || !input.filePath) {
    return createStructuredResult({ ok: false, summary: "File path and workspace directory are required." });
  }
  return this.runAuditedGitMutation(workspace, effectiveCwd, "unresolve-conflict", (cwd) =>
    this.unresolveConflictUnlocked(workspace, { ...input, rootPath: cwd }),
  );
}

export async function unresolveConflictUnlocked(
  this: GitManager,
  workspace: WorkspaceRef,
  { filePath, rootPath = "" }: { filePath: string; rootPath?: string },
): Promise<Record<string, unknown>> {
  const effectiveCwd = rootPath || workspace?.cwd || "";
  if (!effectiveCwd || !filePath) {
    return createStructuredResult({ ok: false, summary: "File path and workspace directory are required." });
  }
  const normalized = normalizeStagePath(filePath);
  if (!normalized) return createStructuredResult({ ok: false, summary: "Invalid conflict file path." });
  try {
    await this.execGit(effectiveCwd, ["checkout", "-m", "--", normalized]);
    return createStructuredResult({ ok: true, summary: `Restored conflict markers in ${normalized}.` });
  } catch (err) {
    return createStructuredResult({
      ok: false,
      summary: errorMessage(err),
    });
  }
}
