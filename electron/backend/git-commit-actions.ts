import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { rm as fsRm } from "node:fs/promises";
import { ProcessCommandError } from "./process-utils.js";
import { integrateWorktrees, resolveIntegrationTarget } from "./worktree-integration.js";
import type { GitWorktreeIntegratePayload } from "./ipc-schemas.js";
import { getLogger, redactSecrets } from "./logger.js";
import { errorMessage } from "../shared/error-message.js";
import { commonDirOf, sharedReviewGitLocks } from "./review-git/locks.js";
import {
  DEFAULT_OPERATION_STATE,
  normalizeBranchName,
  parsePorcelainV2,
  buildOperationState,
  extractErrorMessage,
  createOperationWarnings,
  findWindowsReservedPaths,
  createStructuredResult,
  inspectWorktreeDirtyState,
  joinRawOutput,
} from "./git-parsers.js";
import {
  STASH_NOT_OURS_WARNING,
  REMOTE_TAG_WRITE_TYPES,
  auditLogFailureGate,
  writeInvalidationScope,
  type WriteActionOptions,
  type LogGitAuditOptions,
  type WorkspaceRef,
} from "./git-manager-support.js";
import type { GitManager } from "./git-manager.js";

const log = getLogger("git");

/**
 * Every write action takes the checkout's worktree lock — the same one the
 * review Git engine and the agents' MCP tools take — so a click in the Git pane
 * and an agent's rebase never mutate one worktree at once. Fetch and pull also
 * touch refs the worktrees of one repository share, so they take the repository's
 * common-dir lock first (common, then worktree: the one allowed order).
 */
export async function runWriteAction(
  this: GitManager,
  workspace: WorkspaceRef,
  options: WriteActionOptions,
): Promise<Record<string, unknown>> {
  return this.mutationScope
    .run(writeInvalidationScope(options.type), () =>
      this.gitReadPriority.run("foreground", () =>
        this.refreshReason.run("", async () => {
          const cwd = await this.workingDirectory(options.rootPath || String(workspace.cwd || ""));
          if (!cwd) return this.runWriteActionUnlocked(workspace, options);
          const inWorktree = () =>
            sharedReviewGitLocks.withWorktree(cwd, () => this.runWriteActionUnlocked(workspace, options));
          if (options.type !== "fetch" && options.type !== "pull") return inWorktree();
          const commonDir = await commonDirOf(cwd);
          return sharedReviewGitLocks.withCommon(commonDir, inWorktree);
        }),
      ),
    )
    .finally(() => {
      if (REMOTE_TAG_WRITE_TYPES.has(options.type)) this.dropRemoteTagReads();
    });
}

export async function runWriteActionUnlocked(
  this: GitManager,
  workspace: WorkspaceRef,
  {
    type,
    label,
    baseBranch = "",
    stashDirty = false,
    allowDirty = false,
    skipPreflight = false,
    run,
    connection = null,
    extraAudit = {},
    rootPath = "",
    snapshot: precomputedSnapshot,
  }: WriteActionOptions,
): Promise<Record<string, unknown>> {
  this.invalidateSnapshotCache(workspace.id, rootPath || null, writeInvalidationScope(type));
  const snapshot =
    precomputedSnapshot ??
    (await (rootPath ? this._inspectRoot(workspace, rootPath) : this.inspectWorkspace(workspace)));
  if (!snapshot.available) {
    return createStructuredResult({
      ok: false,
      summary: String(snapshot.error || "Git workspace is unavailable."),
    });
  }

  const operationState = snapshot.operationState as {
    kind: string;
    inProgress: boolean;
    label?: string;
    conflicts: string[];
  };
  const resolvedBaseBranch = String(baseBranch || snapshot.baseBranch || snapshot.upstream || "").trim();
  const warnings = createOperationWarnings(snapshot as Parameters<typeof createOperationWarnings>[0], {
    type,
    baseBranch: resolvedBaseBranch,
    stashDirty,
  });

  if (!skipPreflight) {
    if (operationState.inProgress) {
      return createStructuredResult({
        ok: false,
        summary: `${operationState.label}. Finish or abort it before starting another Git action.`,
        warnings,
        conflicts: operationState.conflicts,
        operationState: operationState as typeof DEFAULT_OPERATION_STATE,
      });
    }

    if (!allowDirty && snapshot.dirty && !stashDirty) {
      return createStructuredResult({
        ok: false,
        summary: "Working tree is dirty. Commit or stash local changes before starting this Git action.",
        warnings,
      });
    }
  }

  if (["merge", "rebase"].includes(type) && !resolvedBaseBranch) {
    return createStructuredResult({
      ok: false,
      summary: "A base branch could not be determined for this repository.",
      warnings,
    });
  }

  if (["merge", "rebase"].includes(type) && resolvedBaseBranch.startsWith("-")) {
    return createStructuredResult({
      ok: false,
      summary: "Invalid base branch.",
      warnings,
    });
  }

  let stashLabel = "";
  let stashOutput = "";

  const effectiveCwd = await this.workingDirectory(String(rootPath || workspace.cwd || snapshot.root || ""));

  // Stashing is a separate step from the action itself: when it fails the
  // action never ran, and the result must say so instead of "<label> failed."
  if (stashDirty && snapshot.dirty) {
    if (process.platform === "win32") {
      const untrackedPaths = ((snapshot.untracked as Array<{ path?: string }>) || []).map((e) => String(e.path || ""));
      const reserved = findWindowsReservedPaths(untrackedPaths);
      if (reserved.length) {
        const example = path.win32.join(effectiveCwd, reserved[0]);
        return createStructuredResult({
          ok: false,
          summary: `${label} did not start: ${reserved.length} untracked file(s) use a name Windows reserves for devices, and Git cannot remove them when stashing.`,
          warnings,
          rawOutput: [
            ...reserved,
            "",
            "Delete them with the extended path syntax, e.g. in PowerShell:",
            `Remove-Item -LiteralPath '\\\\?\\${example}'`,
          ].join("\n"),
        });
      }
    }

    stashLabel = `strideterm-${type}-${this.now().toISOString()}`;
    try {
      const stashResult = await this.execGit(effectiveCwd, ["stash", "push", "--include-untracked", "-m", stashLabel]);
      stashOutput = stashResult.stdout || stashResult.stderr || "";
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string };
      log.warn("git stash before action failed", { type, label, err: extractErrorMessage(error) });
      // Git may have created the stash entry and still exited non-zero (e.g.
      // it could not remove an untracked file). Restore only what we created.
      const restore = await this.restoreStash(effectiveCwd, stashLabel);
      if (restore.restored) {
        (warnings as string[]).push("Local changes were restored from the stash Git had already created.");
      }
      return createStructuredResult({
        ok: false,
        summary: `${label} did not start: local changes could not be stashed.`,
        warnings,
        rawOutput: joinRawOutput(err.stdout, err.stderr, restore.output),
      });
    }
  }

  const startTime = Date.now();
  try {
    log.debug("git action starting", { type, label, cwd: effectiveCwd, baseBranch: resolvedBaseBranch });
    const actionResult = await run(effectiveCwd, resolvedBaseBranch);
    let restoreOutput = "";
    if (stashLabel) {
      const restore = await this.restoreStash(effectiveCwd, stashLabel);
      restoreOutput = restore.output;
      if (!restore.restored) (warnings as string[]).push(STASH_NOT_OURS_WARNING);
    }
    const durationMs = Date.now() - startTime;
    log.info("git action completed", { type, label, durationMs });
    const remoteUrl = String(Object.values((snapshot.remotes as Record<string, unknown>) || {})[0] || "");
    const auditExtra = { ...extraAudit, rootPath: effectiveCwd };
    this._logGitAudit({
      type,
      connection,
      success: true,
      durationMs,
      workspaceId: workspace.id,
      remoteUrl,
      extra: auditExtra,
    });
    return createStructuredResult({
      ok: true,
      summary: resolvedBaseBranch
        ? `${label} completed against ${resolvedBaseBranch}.`
        : `${label} completed successfully.`,
      warnings,
      rawOutput: joinRawOutput(stashOutput, actionResult.stdout, actionResult.stderr, restoreOutput),
    });
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string };
    log.warn("git action failed", { type, label, err: extractErrorMessage(error) });
    const remoteUrlOnError = String(Object.values((snapshot.remotes as Record<string, unknown>) || {})[0] || "");
    const auditExtraOnError = { ...extraAudit, rootPath: effectiveCwd };
    this._logGitAudit({
      type,
      connection,
      success: false,
      durationMs: Date.now() - startTime,
      errorMessage: extractErrorMessage(error),
      workspaceId: workspace.id,
      remoteUrl: remoteUrlOnError,
      extra: auditExtraOnError,
    });
    const operationSnapshot = await (rootPath
      ? this._inspectRoot(workspace, rootPath)
      : this.inspectWorkspace(workspace));
    const opState = operationSnapshot.operationState as { kind: string; inProgress: boolean; conflicts: string[] };
    let restoreOutput = "";
    if (stashLabel && !opState.inProgress) {
      const restore = await this.restoreStash(effectiveCwd, stashLabel);
      restoreOutput = restore.output;
      if (!restore.restored) (warnings as string[]).push(STASH_NOT_OURS_WARNING);
    } else if (stashLabel) {
      (warnings as string[]).push("Stashed local changes were kept because the Git operation needs manual resolution.");
    }

    const hasConflictState = opState.inProgress || opState.conflicts.length > 0;
    return createStructuredResult({
      ok: false,
      summary: hasConflictState
        ? `${label} stopped because Git reported conflicts or requires manual resolution.`
        : type.endsWith("-hunk")
          ? `${label} failed: ${extractErrorMessage(error)}`
          : `${label} failed.`,
      warnings,
      conflicts: opState.conflicts,
      rawOutput: joinRawOutput(stashOutput, err.stdout, err.stderr, restoreOutput),
      operationState: opState as typeof DEFAULT_OPERATION_STATE,
    });
  }
}

export function _logGitAudit(
  this: GitManager,
  { type, connection, success, durationMs, errorMessage, workspaceId, remoteUrl, extra = {} }: LogGitAuditOptions,
): void {
  const safeRemoteUrl = redactSecrets(remoteUrl);
  const safeErrorMessage = errorMessage ? redactSecrets(errorMessage) : undefined;
  const REMOTE_OPS = new Set(["push", "pull", "fetch", "force-push", "push-tag", "push-all-tags", "delete-remote-tag"]);
  const isRemoteOp = REMOTE_OPS.has(type);
  const writeOps = new Set([
    "force-push",
    "push",
    "push-tag",
    "push-all-tags",
    "delete-remote-tag",
    "pull",
    "checkout",
    "checkout-remote",
    "create-branch",
    "rename-branch",
    "delete-branch",
    "delete-remote-branch",
    "create-tag",
    "delete-tag",
    "cherry-pick",
    "squash",
    "merge",
    "rebase",
    "stage-file",
    "unstage-file",
    "stage-hunk",
    "unstage-hunk",
    "commit-staged",
    "commit-all",
    "merge-into-base",
    "stash",
    "stash-pop",
    "stash-apply",
    "stash-drop",
    "stash-branch",
    "stash-import",
    "resolve-conflict",
    "unresolve-conflict",
    "bisect",
    "remove-worktree",
    "create-worktree",
  ]);

  try {
    if (connection?.id && this.auditLogStore) {
      const organization = String(connection.orgUrl || connection.baseUrl || connection.label || "");
      this.auditLogStore.logEntry({
        timestamp: new Date().toISOString(),
        connectionId: connection.id,
        organization,
        project: "",
        operation: `git${type.charAt(0).toUpperCase()}${type.slice(1)}`,
        category: writeOps.has(type) ? "write" : "read",
        method: "GIT",
        url: "",
        statusCode: null,
        success,
        errorMessage: safeErrorMessage || null,
        durationMs: durationMs ?? null,
        resourceType: "git",
        resourceId: workspaceId || "",
        summary: `git ${type} (${connection.provider || "unknown"})`,
        userInitiated: true,
        ...extra,
      });
    } else if (!connection?.id && this.gitAuditLogStore && (isRemoteOp || writeOps.has(type))) {
      this.gitAuditLogStore.logEntry({
        timestamp: new Date().toISOString(),
        connectionId: `system-${workspaceId || "unknown"}`,
        remoteUrl: safeRemoteUrl || "",
        operation: `git${type.charAt(0).toUpperCase()}${type.slice(1)}`,
        category: writeOps.has(type) ? "write" : "read",
        method: "GIT",
        url: "",
        statusCode: null,
        success,
        errorMessage: safeErrorMessage || null,
        durationMs: durationMs ?? null,
        resourceType: "git",
        resourceId: `${type}@${safeRemoteUrl || "unknown"}`,
        summary: `git ${type} (${isRemoteOp ? "system credentials" : "local repository"})`,
        userInitiated: true,
        ...extra,
      });
    }
  } catch (err) {
    // Never let audit logging break the main flow, but don't let a
    // permanently-failing audit DB (locked/corrupt) go completely silent.
    const gate = auditLogFailureGate.allow("git-audit-write-failed");
    if (gate.allow) {
      log.warn("git audit write failed", { err: extractErrorMessage(err), suppressed: gate.suppressed });
    }
  }
}

/**
 * Pop the stash `runWriteAction` created — and ONLY that one. `stash@{0}` is
 * not necessarily ours: `stash push` can fail before creating an entry, and
 * the action itself (a hook, `rebase.autoStash`) can push its own. Popping
 * blindly in either case hands the user someone else's stash.
 */
export async function restoreStash(
  this: GitManager,
  cwd: string,
  stashLabel: string,
): Promise<{ output: string; restored: boolean }> {
  try {
    const head = await this.execGit(cwd, ["stash", "list", "-1", "--format=%gs"]);
    if (!String(head.stdout || "").includes(stashLabel)) {
      return { output: "", restored: false };
    }
  } catch {
    return { output: "", restored: false };
  }
  try {
    const result = await this.execGit(cwd, ["stash", "pop"]);
    return { output: joinRawOutput(result.stdout, result.stderr), restored: true };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string };
    // Pop applied (possibly with conflicts) but git exited non-zero — the
    // entry may or may not be gone; report the output and let the user look.
    return { output: joinRawOutput(err.stdout, err.stderr), restored: true };
  }
}

export async function runWorktreeCleanup(
  this: GitManager,
  workspace: WorkspaceRef,
  sourcePath: string,
  remove: () => Promise<void>,
) {
  return this.runAuditedGitMutation(workspace, sourcePath, "remove-worktree", async () => {
    await remove();
    this.invalidateSnapshotCache(workspace.id, workspace.cwd || "");
    return { ok: true };
  });
}

export async function integrateBranches(
  this: GitManager,
  workspace: WorkspaceRef,
  request: GitWorktreeIntegratePayload,
) {
  const root = request.rootPath || workspace.cwd;
  if (!root) throw new Error("Missing workspace directory.");
  const target = await resolveIntegrationTarget(this, root, request);
  return this.runAuditedGitMutation(workspace, target.path, "merge-into-base", async () => {
    const { merged, error } = await integrateWorktrees(this, root, target, request);
    const summary = merged.length
      ? `Fast-forwarded ${target.branch} through ${merged.join(" → ")}.`
      : "No branches merged.";
    return { ok: !error, summary: error ? `${summary} Stopped at ${error}` : summary };
  });
}

export async function mergeCurrentIntoBase(
  this: GitManager,
  workspace: WorkspaceRef,
  { baseBranch, rootPath = "" }: { baseBranch?: string; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const snapshot = await (rootPath ? this._inspectRoot(workspace, rootPath) : this.inspectWorkspace(workspace));
  if (!snapshot.available) {
    return createStructuredResult({ ok: false, summary: String(snapshot.error || "Git workspace is unavailable.") });
  }

  const resolvedBase = baseBranch || String(snapshot.baseBranch || "");
  if (!resolvedBase) {
    return createStructuredResult({ ok: false, summary: "Base branch could not be determined." });
  }

  if (normalizeBranchName(resolvedBase) === normalizeBranchName(String(snapshot.branch || ""))) {
    return createStructuredResult({ ok: false, summary: "Current branch is already the base branch." });
  }

  const siblingWorktrees =
    (snapshot.siblingWorktrees as Array<{
      branch: string;
      path: string;
      isMainWorktree: boolean;
      isCurrent: boolean;
    }>) || [];
  const mainWorktree = siblingWorktrees.find(
    (entry) => entry.branch === resolvedBase || (entry.isMainWorktree && !entry.isCurrent),
  );
  const targetCwd = mainWorktree?.path || String(snapshot.mainWorktreePath || "");
  if (!targetCwd) {
    return createStructuredResult({
      ok: false,
      summary: `No worktree found for ${resolvedBase}. Switch to it manually.`,
    });
  }

  const sourceBranch = String(snapshot.branch || "");
  return this.runAuditedGitMutation(workspace, targetCwd, "merge-into-base", async (cwd) => {
    const dirtyState = await inspectWorktreeDirtyState(this.execGit.bind(this), cwd);
    if (dirtyState.dirty) {
      return createStructuredResult({
        ok: false,
        summary: `The ${resolvedBase} worktree has uncommitted changes. Commit or stash them first.`,
      });
    }

    try {
      const result = await this.execGit(cwd, ["merge", "--no-edit", sourceBranch]);
      return createStructuredResult({
        ok: true,
        summary: `Merged ${sourceBranch} into ${resolvedBase}.`,
        rawOutput: joinRawOutput(result.stdout, result.stderr),
      });
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string };
      const postSnapshot = await this.inspectOperationState(cwd, {
        gitDir: path.join(cwd, ".git"),
        gitCommonDir: String(snapshot.gitCommonDir || path.join(cwd, ".git")),
      });
      return createStructuredResult({
        ok: false,
        summary: postSnapshot.inProgress
          ? `Merge stopped due to conflicts in the ${resolvedBase} worktree. Resolve them there.`
          : `Merge of ${sourceBranch} into ${resolvedBase} failed.`,
        conflicts: postSnapshot.conflicts,
        rawOutput: joinRawOutput(err.stdout, err.stderr),
        operationState: postSnapshot.inProgress ? buildOperationState(postSnapshot) : undefined,
      });
    }
  });
}

/**
 * Serialize commits for one working dir. A scoped commit builds its tree in a
 * temp index snapshotted from HEAD; if another commit advances HEAD in between,
 * `git commit` parents our now-stale tree on the new HEAD and silently reverts
 * the other commit's files. Chaining per-key (both transports share this one
 * GitManager) removes that interleaving. Predecessor errors are swallowed so a
 * failed commit can't poison the queue.
 */
export function serializeCommit<T>(this: GitManager, key: string, fn: () => Promise<T>): Promise<T> {
  const prev = this.commitChains.get(key) ?? Promise.resolve();
  const run = prev.then(fn);
  this.commitChains.set(
    key,
    run.catch(() => {}),
  );
  return run;
}

export async function commitAll(
  this: GitManager,
  workspace: WorkspaceRef | null,
  {
    message,
    rootPath = "",
    paths,
    previousPaths = [],
  }: { message?: string; rootPath?: string; paths?: string[]; previousPaths?: string[] } = {},
): Promise<Record<string, unknown>> {
  const commitMessage = String(message || "").trim();
  if (!commitMessage) {
    return createStructuredResult({ ok: false, summary: "Commit message is required." });
  }

  const effectiveCwd = await this.workingDirectory(rootPath || workspace?.cwd || "");
  if (!effectiveCwd) {
    return createStructuredResult({ ok: false, summary: "Workspace has no working directory." });
  }

  const clean = (list: unknown) =>
    (Array.isArray(list) ? list : []).filter((p): p is string => typeof p === "string" && p.length > 0);
  // `paths` present (even []) means the caller explicitly asked to scope the
  // commit. Distinguish that from `paths` omitted (commit the whole tree) so an
  // explicitly-scoped request with no valid paths errors instead of silently
  // committing everything.
  const scoped = paths !== undefined;
  const safePaths = clean(paths);
  const safePrev = clean(previousPaths);

  const startedAt = Date.now();
  const result = await sharedReviewGitLocks.withWorktree(effectiveCwd, () =>
    this.serializeCommit(effectiveCwd, async () => {
      try {
        if (scoped) {
          if (!safePaths.length) {
            return createStructuredResult({
              ok: false,
              summary: "No valid files were selected to commit.",
            });
          }
          return await this.commitScopedPaths(effectiveCwd, commitMessage, safePaths, safePrev);
        }
        await this.execGit(effectiveCwd, ["add", "-A"]);
        const result = await this.execGit(effectiveCwd, ["commit", "-m", commitMessage]);
        return createStructuredResult({
          ok: true,
          summary: "Changes committed successfully.",
          rawOutput: joinRawOutput(result.stdout, result.stderr),
        });
      } catch (error) {
        const err = error as { stdout?: string; stderr?: string };
        return createStructuredResult({
          ok: false,
          summary: "Commit failed.",
          rawOutput: joinRawOutput(err.stdout, err.stderr),
        });
      }
    }),
  );
  this._logGitAudit({
    type: "commit-all",
    connection: null,
    success: result.ok === true,
    durationMs: Date.now() - startedAt,
    errorMessage: result.ok === true ? undefined : String(result.summary || "Commit failed."),
    workspaceId: workspace?.id || "",
    remoteUrl: "",
    extra: { rootPath: effectiveCwd, ...(scoped ? { paths: safePaths } : {}) },
  });
  return result;
}

/**
 * Commit exactly the selected paths (plus the old names of selected staged
 * renames) without disturbing anything else — even a pre-existing staged
 * index or a recreated rename old-name.
 *
 * `git commit -- <paths>` (`--only`) can't do this: it always takes the paths'
 * WORKING-TREE content, so a staged rename whose old name was recreated commits
 * as a copy (and leaves the staged delete dangling). Instead we build the tree
 * in a TEMPORARY index seeded from HEAD, apply only the selected changes there,
 * `git commit` that temp index (hooks/message/signing all run normally), then
 * reconcile the real index for the touched paths so status is correct. Verified
 * against a real repo for modify / staged+unstaged delete / rename / untracked /
 * recreated-old-name / unselected-staged-leftover.
 *
 * `--literal-pathspecs` throughout: `--` stops option parsing but NOT pathspec
 * magic, so a legal filename like `:(glob)*.ts` would otherwise match as a glob.
 */
/**
 * A scoped commit is UNSAFE while the repo is mid-operation or has conflicts.
 * We build the tree in a temp index seeded purely from HEAD, so `git commit`
 * here never sees the real index's unmerged entries: during a merge / rebase /
 * cherry-pick / revert it would finalize the operation (clearing MERGE_HEAD
 * etc.) with ONLY the selected paths, silently discarding every other change
 * the operation staged. It must also refuse plain unmerged entries with no
 * operation in progress — e.g. conflicts left by `git stash apply`.
 *
 * Returns a user-facing reason to refuse, or "" when a scoped commit is safe.
 * A FAILING check is itself a refusal: if we can't confirm the index is free of
 * conflicts / the repo isn't mid-operation, we must not proceed as if it were
 * safe — the temp-index commit would otherwise bypass an unresolved index.
 */
export async function scopedCommitBlocker(this: GitManager, cwd: string): Promise<string> {
  let unmerged: string;
  try {
    unmerged = String((await this.execGit(cwd, ["ls-files", "--unmerged"])).stdout || "").trim();
  } catch {
    return "Couldn't check the index for merge conflicts; commit aborted.";
  }
  if (unmerged) {
    return "Can't commit selected files while the working tree has merge conflicts. Resolve them first.";
  }
  let gitDir: string;
  try {
    gitDir = String((await this.execGit(cwd, ["rev-parse", "--git-dir"])).stdout || "").trim();
  } catch {
    return "Couldn't locate the git directory; commit aborted.";
  }
  if (gitDir) {
    const base = path.isAbsolute(gitDir) ? gitDir : path.join(cwd, gitDir);
    const markers = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"];
    if (markers.some((m) => existsSync(path.join(base, m)))) {
      return "Can't commit selected files while a merge, rebase, or cherry-pick is in progress. Finish or abort it first.";
    }
  }
  return "";
}

/**
 * old-name → new-name for every rename Git currently reports (staged side or
 * working tree). Used to validate the caller's `previousPaths`: only a genuine
 * rename old-name may be removed from the commit. Throws if `git status` fails
 * — the caller must abort rather than treat "no output" as "no renames" (which
 * would silently downgrade a selected rename to a copy with a dangling delete).
 */
export async function currentRenameMap(this: GitManager, cwd: string): Promise<Map<string, string>> {
  const res = await this.execGit(cwd, ["status", "--porcelain=v2"]);
  const parsed = parsePorcelainV2(String(res.stdout || ""));
  const map = new Map<string, string>();
  for (const entry of [...parsed.staged, ...parsed.unstaged]) {
    if (entry.previousPath && (entry.stagedStatus === "R" || entry.unstagedStatus === "R")) {
      map.set(entry.previousPath, entry.path);
    }
  }
  return map;
}

/**
 * What HEAD points at, for two jobs: choosing the temp-index base AND detecting
 * concurrent HEAD moves. `sha` is the resolved commit ("" when unborn/unresolved);
 * `ref` is the symbolic ref ("" when detached/unreadable).
 *
 * `status` is the safety-critical field:
 *  - "born":   HEAD resolves to a commit → seed the temp index from HEAD.
 *  - "unborn": HEAD is a valid symbolic ref whose branch has no commit yet
 *              (fresh repo or `checkout --orphan`) → seed from the empty tree.
 *  - "error":  HEAD could not be classified — git failed operationally. NEVER
 *              treat as unborn: an empty base tree would commit only the selected
 *              paths and silently drop every other tracked file.
 *
 * The unborn signal must be POSITIVE. An empty `sha` alone is not enough: on a
 * normal populated branch an operational `rev-parse` failure ALSO yields no sha
 * while `symbolic-ref` still succeeds — which would misread a real branch as
 * unborn and wipe the tree. So we only call it unborn when `rev-parse --verify
 * --quiet` rejected CLEANLY (process exited non-zero with nothing on stderr —
 * exactly what `--quiet` emits for an unresolved ref) AND HEAD is a real branch
 * ref. A `fatal:` on stderr, or a spawn error (non-numeric `code`, e.g. ENOENT),
 * is operational → "error".
 */
export async function readHeadState(
  this: GitManager,
  cwd: string,
): Promise<{ sha: string; ref: string; status: "born" | "unborn" | "error" }> {
  let sha = "";
  let cleanlyUnresolved = false;
  try {
    sha = String((await this.execGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"])).stdout || "").trim();
  } catch (e) {
    const r = e as { stderr?: string; exitCode?: number | null };
    // Numeric exit code + empty stderr == git ran and reported "no such ref"
    // (what --quiet does for an unborn/unknown HEAD). A message on stderr, or a
    // non-numeric spawn code, is an operational failure and is NOT "unborn".
    cleanlyUnresolved = e instanceof ProcessCommandError && String(r.stderr || "").trim() === "" && r.exitCode === 1;
  }
  const ref = await this.execGit(cwd, ["symbolic-ref", "--quiet", "HEAD"])
    .then((r) => String(r.stdout || "").trim())
    .catch(() => "");

  let status: "born" | "unborn" | "error";
  if (sha) status = "born";
  else if (cleanlyUnresolved && ref) status = "unborn";
  else status = "error";
  return { sha, ref, status };
}

/**
 * Paths the tip commit actually changed (diffed against its parent, or the empty
 * tree for a root commit via `--root`). `-z` keeps pathological filenames intact.
 * Used to reconcile the real index after a scoped commit: a pre-commit hook runs
 * against the temp index and can `git add` further files that then land in the
 * commit, so the real index must be squared with the new HEAD for those too —
 * otherwise `git status` shows a phantom reverse-staged change for each.
 */
export async function commitChangedPaths(this: GitManager, cwd: string): Promise<string[]> {
  const r = await this.execGit(cwd, ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", "-z", "HEAD"]);
  return String(r.stdout || "")
    .split("\0")
    .filter((p) => p.length > 0);
}

/**
 * Post-commit safety check for the microsecond window the pre-commit re-check
 * can't cover: `git commit` parents the new commit on HEAD as read AT COMMIT
 * TIME, which an external git process (a terminal `git pull`, another agent)
 * could have advanced after our re-check. If the new commit ended up parented
 * off our base, it may have reverted concurrent changes in unselected files.
 *
 * We deliberately do NOT rewrite history to "fix" this. Reliably identifying the
 * exact commit we made is impossible via `git commit`: any post-hoc read of HEAD
 * can already be a foreign commit, and tree/message heuristics collide (an empty
 * foreign commit even shares our tree), so any auto-rollback risks clobbering
 * someone else's commit. Instead we SURFACE it so the user can review and reset —
 * always safe (nothing is destroyed), and scoped commits are infrequent.
 *
 * Returns a user-facing warning result when the new commit looks off-base, or
 * null when it's parented exactly where we based it (the common case).
 */
export async function detectHeadRace(
  this: GitManager,
  cwd: string,
  head: { sha: string; ref: string; status: "born" | "unborn" | "error" },
): Promise<Record<string, unknown> | null> {
  const tip = await this.execGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"])
    .then((r) => String(r.stdout || "").trim())
    .catch(() => "");
  if (!tip) {
    // Couldn't read HEAD to verify — don't guess. The pre-commit re-check passed
    // moments ago, so the commit is almost certainly sound.
    log.warn("scoped commit: couldn't read HEAD after commit to verify its base", { cwd });
    return null;
  }
  const tipParent = await this.execGit(cwd, ["rev-parse", "--verify", "--quiet", `${tip}^`])
    .then((r) => String(r.stdout || "").trim())
    .catch(() => "");
  // A sound commit is parented on our snapshot (born) or is a root commit
  // (unborn → no parent). Warn only on a POSITIVE contradiction: a parent we
  // actually read that differs. An unreadable parent (empty) is not proof of a
  // race — don't warn on a guess (the pre-commit re-check passed moments ago).
  const expectedParent = head.status === "born" ? head.sha : "";
  if (!tipParent || tipParent === expectedParent) {
    return null;
  }
  log.warn("scoped commit: HEAD moved during commit — the new commit is parented off its base", {
    cwd,
    expectedParent,
    tipParent,
    tip,
  });
  return createStructuredResult({
    ok: false,
    summary:
      "The commit was created, but HEAD moved during the operation (another git process ran at the same moment), so it may have reverted concurrent changes. Review the latest commit (git show HEAD) and reset it if needed.",
  });
}

export async function commitScopedPaths(
  this: GitManager,
  cwd: string,
  message: string,
  selected: string[],
  previous: string[],
): Promise<Record<string, unknown>> {
  const blocker = await this.scopedCommitBlocker(cwd);
  if (blocker) {
    return createStructuredResult({ ok: false, summary: blocker });
  }

  const selectedSet = new Set(selected);
  // `previous` (rename old-names to remove) arrives from the client and we
  // delete each one from the commit — so a stale snapshot or a crafted IPC /
  // remote request could smuggle an arbitrary tracked file in and have it
  // committed as a deletion. Trust only paths Git STILL reports as the old side
  // of a rename whose new side is one of the selected paths.
  let safePrevious = previous;
  if (previous.length) {
    let renames: Map<string, string>;
    try {
      renames = await this.currentRenameMap(cwd);
    } catch {
      return createStructuredResult({
        ok: false,
        summary: "Couldn't read rename status; commit aborted so a rename isn't miscommitted as a copy.",
      });
    }
    safePrevious = previous.filter((p) => {
      const newName = renames.get(p);
      return newName !== undefined && selectedSet.has(newName);
    });
  }

  // `lstat`, not `existsSync`: existsSync follows the link, so a dangling
  // symlink (target missing) reads as absent and would be committed as a
  // deletion. We care whether the directory ENTRY exists, not its target.
  const onDisk = (p: string) => {
    try {
      lstatSync(path.join(cwd, p));
      return true;
    } catch {
      return false;
    }
  };
  const existing = selected.filter(onDisk); // stage worktree content of these
  // Deletions to record in the temp index: selected paths gone from the working
  // tree, plus every selected rename's old name (the delete side of the rename).
  // A recreated old name that the user ALSO selected must be committed with its
  // new content, not removed — so drop selected paths from the removal set.
  const toRemove = [
    ...new Set([...selected.filter((p) => !onDisk(p)), ...safePrevious.filter((p) => !selectedSet.has(p))]),
  ];

  // Snapshot what HEAD points at; re-checked right before committing.
  const head = await this.readHeadState(cwd);
  // `--empty` (build from no base tree) is ONLY for a genuinely unborn branch.
  // A transient/operational failure to resolve HEAD must NOT be read as "empty
  // repo" — that would commit only the selected paths and drop every other
  // tracked file. readHeadState returns "unborn" only on a POSITIVE signal
  // (rev-parse cleanly reported no ref AND HEAD is a real branch); anything
  // ambiguous is "error" and aborts here.
  if (head.status === "error") {
    return createStructuredResult({
      ok: false,
      summary: "Couldn't resolve HEAD; commit aborted to avoid dropping tracked files.",
    });
  }
  const hasHead = head.status === "born";

  const tmpIndex = path.join(os.tmpdir(), `strideterm-scoped-index-${process.pid}-${randomUUID()}`);
  const env = { GIT_INDEX_FILE: tmpIndex };
  try {
    await this.execGit(cwd, ["read-tree", hasHead ? "HEAD" : "--empty"], { extraEnv: env });
    if (existing.length) {
      await this.execGit(cwd, ["--literal-pathspecs", "add", "--", ...existing], { extraEnv: env });
    }
    if (toRemove.length) {
      await this.execGit(cwd, ["--literal-pathspecs", "rm", "-q", "--cached", "--ignore-unmatch", "--", ...toRemove], {
        extraEnv: env,
      });
    }
    // Concurrency guard: if HEAD moved since we snapshotted it (another op ran
    // despite our per-repo commit lock — e.g. a `pull --ff-only` from a
    // terminal), our temp tree is stale. Abort rather than commit it onto the
    // new HEAD and silently revert whatever that operation brought in.
    const nowHead = await this.readHeadState(cwd);
    if (nowHead.sha !== head.sha || nowHead.ref !== head.ref) {
      return createStructuredResult({
        ok: false,
        summary:
          "HEAD changed during the commit (another git operation ran); nothing was committed. Refresh and try again.",
      });
    }
    const result = await this.execGit(cwd, ["commit", "-m", message], { extraEnv: env });
    // Post-commit safety check for the microsecond window the pre-commit re-check
    // can't cover (an external op moving HEAD before `git commit` reads it). If
    // the new commit looks off-base, surface it for review instead of reconciling
    // — we never rewrite history here (see detectHeadRace).
    const raced = await this.detectHeadRace(cwd, head);
    if (raced) {
      return raced;
    }
    // Reconcile the REAL index for every path the commit touched so `git status`
    // reflects the commit (touched paths become clean; unselected staged changes
    // and the working tree are left untouched). Our intended set is selected ∪
    // safePrevious, but a pre-commit hook can `git add` further files into the
    // temp index (it inherits GIT_INDEX_FILE) that also get committed — reconcile
    // those too, via the commit's actual diff, or they linger as phantom
    // reverse-staged changes. Best-effort — the commit already landed and the
    // working tree is intact — but a locked index would leave stale staged
    // entries behind, so surface that as a warning rather than an unqualified OK.
    let reconcileSet = [...new Set([...selected, ...safePrevious])];
    try {
      const committed = await this.commitChangedPaths(cwd);
      if (committed.length) reconcileSet = [...new Set([...reconcileSet, ...committed])];
    } catch {
      // Couldn't read the commit's diff; fall back to the intended set.
    }
    const reconciled = await this.execGit(cwd, ["--literal-pathspecs", "reset", "-q", "--", ...reconcileSet])
      .then(() => true)
      .catch(() => false);
    return createStructuredResult({
      ok: true,
      summary: "Selected changes committed successfully.",
      warnings: reconciled
        ? []
        : [
            "Commit succeeded, but the staging area couldn't be refreshed (the index may be locked). Refresh Git to clear any stale staged entries.",
          ],
      rawOutput: joinRawOutput(result.stdout, result.stderr),
    });
  } finally {
    await fsRm(tmpIndex, { force: true }).catch(() => {});
  }
}
