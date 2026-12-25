import { runEffect } from "./effect/runtime.js";
import {
  createStructuredResult,
  resolveContinueArgs,
  resolveAbortArgs,
  resolveSkipArgs,
  joinRawOutput,
} from "./git-parsers.js";
import {
  COMMIT_HASH_RE,
  normalizeCommitHashes,
  type GitExecResult,
  type Connection,
  type WorkspaceRef,
  managedReviewSourceBranch,
  requiresGitLabReviewPush,
} from "./git-manager-support.js";
import type { GitManager } from "./git-manager.js";

export async function fetch(
  this: GitManager,
  workspace: WorkspaceRef,
  { connection = null, rootPath = "" }: { connection?: Connection | null; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  return this.runWriteAction(workspace, {
    type: "fetch",
    label: "Fetch",
    run: (cwd) =>
      runEffect(this.execAuthGitEffect(cwd, ["fetch", "--all", "--prune"], { connection }), (error) => error),
    allowDirty: true,
    connection,
    rootPath,
  });
}

export async function pull(
  this: GitManager,
  workspace: WorkspaceRef,
  {
    connection = null,
    rootPath = "",
    stashDirty = false,
  }: { connection?: Connection | null; rootPath?: string; stashDirty?: boolean } = {},
): Promise<Record<string, unknown>> {
  return this.runWriteAction(workspace, {
    type: "pull",
    label: "Pull",
    run: (cwd) => runEffect(this.execAuthGitEffect(cwd, ["pull", "--ff-only"], { connection }), (error) => error),
    allowDirty: true,
    stashDirty,
    connection,
    rootPath,
  });
}

export async function push(
  this: GitManager,
  workspace: WorkspaceRef,
  {
    connection = null,
    rootPath = "",
    onProgress,
  }: { connection?: Connection | null; rootPath?: string; onProgress?: (chunk: string) => void } = {},
): Promise<Record<string, unknown>> {
  const snapshot = await (rootPath ? this._inspectRoot(workspace, rootPath) : this.inspectWorkspace(workspace));
  if (!snapshot.available) {
    return createStructuredResult({ ok: false, summary: String(snapshot.error || "Git workspace is unavailable.") });
  }

  const branch = String(snapshot.branch || "");
  if (!branch) {
    return createStructuredResult({ ok: false, summary: "Cannot push: no branch is checked out (detached HEAD)." });
  }
  if (requiresGitLabReviewPush(workspace, branch)) {
    return createStructuredResult({
      ok: false,
      summary: "Push this merge request from its Review tab to verify the source project.",
    });
  }

  const upstream = String(snapshot.upstream || "");
  // Extract remote name from upstream (e.g. "origin/feature-1" → "origin")
  // For worktrees or repos with non-"origin" remotes, this picks the right one.
  const remoteNames = Object.keys((snapshot.remotes as Record<string, unknown>) || {}).filter((k) => !k.includes(":"));
  const remote = remoteNames.find((r) => upstream.startsWith(`${r}/`)) || remoteNames[0] || "origin";
  const upstreamBranch = upstream.startsWith(`${remote}/`) ? upstream.slice(remote.length + 1) : "";
  const upstreamMatchesBranch = upstreamBranch === branch;

  const reviewSourceBranch = managedReviewSourceBranch(workspace, branch);
  const pushToReviewSource = !!reviewSourceBranch;

  // Decide push strategy:
  // - managed pr-<id>-<source> alias: refspec to the PR source branch (pushing
  //   the alias verbatim would create a bogus remote branch)
  // - upstream tracks same branch name on remote: simple push
  // - upstream missing or tracks different branch: set-upstream to fix tracking
  //
  // Any other branch of a PR-linked workspace (say `develop`) is an ordinary
  // branch: it is never remapped onto the PR source.
  const pushArgs = pushToReviewSource
    ? ["push", "-u", remote, `HEAD:refs/heads/${reviewSourceBranch}`]
    : upstreamMatchesBranch
      ? ["push", remote, "HEAD"]
      : ["push", "--set-upstream", remote, branch];
  const target = `${remote}/${pushToReviewSource ? reviewSourceBranch : branch}`;

  return this.runWriteAction(workspace, {
    type: "push",
    label: `Push to ${target}`,
    baseBranch: " ",
    allowDirty: true,
    skipPreflight: true,
    run: (cwd) =>
      runEffect(this.execAuthGitStreamingEffect(cwd, pushArgs, { connection, onData: onProgress }), (error) => error),
    connection,
    rootPath,
    snapshot,
  });
}

export async function forcePushWithLease(
  this: GitManager,
  workspace: WorkspaceRef,
  {
    connection = null,
    rootPath = "",
    onProgress,
  }: { connection?: Connection | null; rootPath?: string; onProgress?: (chunk: string) => void } = {},
): Promise<Record<string, unknown>> {
  const snapshot = await (rootPath ? this._inspectRoot(workspace, rootPath) : this.inspectWorkspace(workspace));
  if (!snapshot.available) {
    return createStructuredResult({ ok: false, summary: String(snapshot.error || "Git workspace is unavailable.") });
  }
  const branch = String(snapshot.branch || "");
  if (!branch) {
    return createStructuredResult({
      ok: false,
      summary: "Cannot force-push: no branch is checked out (detached HEAD).",
    });
  }
  if (requiresGitLabReviewPush(workspace, branch)) {
    return createStructuredResult({
      ok: false,
      summary: "Push this merge request from its Review tab to verify the source project.",
    });
  }
  if (!(Number(snapshot.aheadCount) > 0 && Number(snapshot.behindCount) > 0)) {
    return createStructuredResult({
      ok: false,
      summary: "Force-push with lease is only available when the branch has diverged from upstream.",
    });
  }
  const remoteNames = Object.keys((snapshot.remotes as Record<string, unknown>) || {}).filter((k) => !k.includes(":"));
  const upstream = String(snapshot.upstream || "");
  const remote = remoteNames.find((r) => upstream.startsWith(`${r}/`)) || remoteNames[0] || "origin";
  const reviewSourceBranch = managedReviewSourceBranch(workspace, branch);
  const remoteBranch = reviewSourceBranch || branch;
  const target = `${remote}/${remoteBranch}`;
  const effectiveCwd = rootPath || String(workspace.cwd || "");

  // Resolve expected ref hash (current remote tracking ref = what --force-with-lease checks)
  const extraAudit: Record<string, unknown> = { expectedRef: "", previousRemoteRef: "", newRemoteRef: "" };
  if (upstream) {
    try {
      const refResult = await this.execGit(effectiveCwd, ["rev-parse", upstream]);
      extraAudit.expectedRef = refResult.stdout.trim();
      extraAudit.previousRemoteRef = refResult.stdout.trim();
    } catch {
      // Not fatal — push will still use bare --force-with-lease
    }
  }

  const leaseArg = extraAudit.expectedRef
    ? `--force-with-lease=${remoteBranch}:${extraAudit.expectedRef}`
    : "--force-with-lease";
  const pushRefspec = remoteBranch === branch ? branch : `HEAD:refs/heads/${remoteBranch}`;

  return this.runWriteAction(workspace, {
    type: "force-push",
    label: `Force push (with lease) to ${target}`,
    baseBranch: " ",
    allowDirty: true,
    skipPreflight: true,
    run: async (cwd) => {
      // A pull request's source branch is leased against the commit the server
      // has RIGHT NOW (asked for here, authenticated), never against a tracking
      // ref that may be stale or have been moved by another worktree's fetch.
      let lease = leaseArg;
      if (reviewSourceBranch) {
        const listed = await runEffect(
          this.execAuthGitStreamingEffect(cwd, ["ls-remote", remote, `refs/heads/${remoteBranch}`], { connection }),
          (error) => error,
        );
        const liveSha = String(listed.stdout || "")
          .split(/\r?\n/u)
          .map((line) => line.trim().split(/\s+/u))
          .find(([, name]) => name === `refs/heads/${remoteBranch}`)?.[0];
        if (!liveSha) {
          throw new Error(`The pull request source branch ${remoteBranch} no longer exists on ${remote}.`);
        }
        extraAudit.expectedRef = liveSha;
        extraAudit.previousRemoteRef = liveSha;
        lease = `--force-with-lease=refs/heads/${remoteBranch}:${liveSha}`;
      }
      const r = await runEffect(
        this.execAuthGitStreamingEffect(cwd, ["push", lease, remote, pushRefspec], {
          connection,
          onData: onProgress,
        }),
        (error) => error,
      );
      try {
        const headResult = await this.execGit(cwd, ["rev-parse", "HEAD"]);
        extraAudit.newRemoteRef = headResult.stdout.trim();
      } catch {
        // Non-fatal
      }
      return r;
    },
    connection,
    extraAudit,
    rootPath,
    snapshot,
  });
}

export async function checkoutBranch(
  this: GitManager,
  workspace: WorkspaceRef,
  { branch, rootPath = "" }: { branch?: string; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const targetBranch = String(branch || "").trim();
  if (!targetBranch) {
    return createStructuredResult({ ok: false, summary: "Branch name is required." });
  }
  if (targetBranch.startsWith("-")) {
    return createStructuredResult({ ok: false, summary: "Invalid branch name." });
  }

  return this.runWriteAction(workspace, {
    type: "checkout",
    label: "Checkout",
    skipPreflight: true,
    run: async (cwd) => this.execGit(cwd, ["checkout", targetBranch]),
    rootPath,
  });
}

export async function createBranch(
  this: GitManager,
  workspace: WorkspaceRef,
  { branch, startPoint = "", rootPath = "" }: { branch?: string; startPoint?: string; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const newBranch = String(branch || "").trim();
  if (!newBranch) {
    return createStructuredResult({ ok: false, summary: "Branch name is required." });
  }

  if (newBranch.startsWith("-")) {
    return createStructuredResult({ ok: false, summary: "Invalid branch name." });
  }
  const args = ["checkout", "-b", newBranch];
  if (startPoint) {
    if (String(startPoint).startsWith("-")) {
      return createStructuredResult({ ok: false, summary: "Invalid start point." });
    }
    args.push(startPoint);
  }

  return this.runWriteAction(workspace, {
    type: "create-branch",
    label: "Create branch",
    skipPreflight: true,
    run: async (cwd) => this.execGit(cwd, args),
    rootPath,
  });
}

export async function mergeIntoCurrent(
  this: GitManager,
  workspace: WorkspaceRef,
  {
    baseBranch,
    stashDirty = false,
    rootPath = "",
    connection = null,
  }: { baseBranch?: string; stashDirty?: boolean; rootPath?: string; connection?: Connection | null } = {},
): Promise<Record<string, unknown>> {
  return this.runWriteAction(workspace, {
    type: "merge",
    label: "Merge",
    baseBranch,
    stashDirty,
    // Auth matters in partial clones (--filter=blob:none): merge may lazily
    // fetch missing blobs, and that fetch inherits the auth config via -c.
    run: (cwd, resolvedBaseBranch) =>
      runEffect(
        this.execAuthGitEffect(cwd, ["merge", "--no-edit", resolvedBaseBranch], { connection }),
        (error) => error,
      ),
    connection,
    rootPath,
  });
}

export async function rebaseOnto(
  this: GitManager,
  workspace: WorkspaceRef,
  {
    baseBranch,
    stashDirty = false,
    rootPath = "",
    connection = null,
  }: { baseBranch?: string; stashDirty?: boolean; rootPath?: string; connection?: Connection | null } = {},
): Promise<Record<string, unknown>> {
  return this.runWriteAction(workspace, {
    type: "rebase",
    label: "Rebase",
    baseBranch,
    stashDirty,
    // Auth matters in partial clones (--filter=blob:none): rebase may lazily
    // fetch missing blobs, and that fetch inherits the auth config via -c.
    run: (cwd, resolvedBaseBranch) =>
      runEffect(this.execAuthGitEffect(cwd, ["rebase", resolvedBaseBranch], { connection }), (error) => error),
    connection,
    rootPath,
  });
}

// --- Cherry-pick / squash ------------------------------------------------
// Both take `hashes` in display order (newest first), matching the commit
// log the selection came from. Hashes are re-validated here so the remote
// HTTP transport gets the same guarantees as the schema-checked IPC path.

export async function cherryPick(
  this: GitManager,
  workspace: WorkspaceRef,
  {
    hashes = [],
    rootPath = "",
    connection = null,
  }: { hashes?: string[]; rootPath?: string; connection?: Connection | null } = {},
): Promise<Record<string, unknown>> {
  const list = normalizeCommitHashes(hashes);
  if (!list.length) {
    return createStructuredResult({ ok: false, summary: "No commits selected to cherry-pick." });
  }
  if (list.some((hash) => !COMMIT_HASH_RE.test(hash))) {
    return createStructuredResult({ ok: false, summary: "Invalid commit hash." });
  }
  // git applies arguments in order — replay oldest → newest.
  const ordered = [...list].reverse();
  return this.runWriteAction(workspace, {
    type: "cherry-pick",
    label: "Cherry-pick",
    run: async (cwd) => this.execGit(cwd, ["cherry-pick", ...ordered]),
    connection,
    rootPath,
    extraAudit: { commits: ordered },
  });
}

export async function squashCommits(
  this: GitManager,
  workspace: WorkspaceRef,
  {
    hashes = [],
    message = "",
    rootPath = "",
    connection = null,
  }: { hashes?: string[]; message?: string; rootPath?: string; connection?: Connection | null } = {},
): Promise<Record<string, unknown>> {
  const list = normalizeCommitHashes(hashes);
  if (list.length < 2) {
    return createStructuredResult({ ok: false, summary: "Select at least two commits to squash." });
  }
  if (list.some((hash) => !COMMIT_HASH_RE.test(hash))) {
    return createStructuredResult({ ok: false, summary: "Invalid commit hash." });
  }
  const commitMessage = String(message || "").trim();
  if (!commitMessage) {
    return createStructuredResult({ ok: false, summary: "A commit message is required to squash." });
  }
  const effectiveCwd = rootPath || String(workspace.cwd || "");
  if (!effectiveCwd) {
    return createStructuredResult({ ok: false, summary: "Workspace has no working directory." });
  }

  const newest = list[0];
  const oldest = list[list.length - 1];

  // Pre-validate "technically possible" before the audited write action so
  // impossible selections fail with a precise reason and zero mutation.
  // 1. The selection must be a contiguous linear range (rev-list of
  //    oldest^..newest yields exactly the selected commits, newest first).
  let fullHashes: string[];
  try {
    const rangeResult = await this.execGit(effectiveCwd, ["rev-list", `${oldest}^..${newest}`]);
    fullHashes = String(rangeResult.stdout || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return createStructuredResult({
      ok: false,
      summary: "Cannot squash: the oldest selected commit has no parent, or the selection is not a valid range.",
    });
  }
  const matchesSelection =
    fullHashes.length === list.length &&
    fullHashes.every((full, index) => full.toLowerCase().startsWith(list[index].toLowerCase()));
  if (!matchesSelection) {
    return createStructuredResult({
      ok: false,
      summary: "Cannot squash: the selected commits are not a contiguous range.",
    });
  }
  // 2. No merge commits between the oldest selected commit and HEAD —
  //    replaying over a merge would silently flatten it.
  try {
    const mergesResult = await this.execGit(effectiveCwd, ["rev-list", "--merges", `${oldest}^..HEAD`]);
    if (String(mergesResult.stdout || "").trim()) {
      return createStructuredResult({
        ok: false,
        summary: "Cannot squash: the range contains merge commits.",
      });
    }
  } catch {
    return createStructuredResult({ ok: false, summary: "Cannot squash: failed to inspect the commit range." });
  }
  // 3. The selection must sit on the current branch.
  try {
    await this.execGit(effectiveCwd, ["merge-base", "--is-ancestor", newest, "HEAD"]);
  } catch {
    return createStructuredResult({
      ok: false,
      summary: "Cannot squash: the selected commits are not on the current branch.",
    });
  }

  let headHash = "";
  let branch = "";
  try {
    headHash = (await this.execGit(effectiveCwd, ["rev-parse", "HEAD"])).stdout.trim();
    branch = (await this.execGit(effectiveCwd, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
  } catch {
    return createStructuredResult({ ok: false, summary: "Cannot squash: failed to resolve HEAD." });
  }
  const newestFull = fullHashes[0];
  const squashAtHead = headHash === newestFull;
  if (!squashAtHead && branch === "HEAD") {
    return createStructuredResult({
      ok: false,
      summary: "Cannot squash below a detached HEAD. Check out a branch first.",
    });
  }

  return this.runWriteAction(workspace, {
    type: "squash",
    label: "Squash",
    run: async (cwd) => {
      if (squashAtHead) {
        const resetResult = await this.execGit(cwd, ["reset", "--soft", `${oldest}^`]);
        try {
          const commitResult = await this.execGit(cwd, ["commit", "-m", commitMessage]);
          return {
            stdout: joinRawOutput(resetResult.stdout, commitResult.stdout),
            stderr: joinRawOutput(resetResult.stderr, commitResult.stderr),
          };
        } catch (error) {
          // Soft reset moved the ref but left tree+index intact — putting
          // the branch back on the old head is lossless.
          await this.execGit(cwd, ["reset", "--soft", headHash]).catch(() => {});
          throw error;
        }
      }
      // Mid-history squash: build the squashed commit on a detached HEAD,
      // then replay the newer commits on top of it.
      const stepOutputs: GitExecResult[] = [];
      try {
        stepOutputs.push(await this.execGit(cwd, ["checkout", "--detach", newestFull]));
        stepOutputs.push(await this.execGit(cwd, ["reset", "--soft", `${oldest}^`]));
        stepOutputs.push(await this.execGit(cwd, ["commit", "-m", commitMessage]));
      } catch (error) {
        // Nothing rewritten yet — go back to the original branch.
        await this.execGit(cwd, ["checkout", branch]).catch(() => {});
        throw error;
      }
      const squashed = (await this.execGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      // Replays the branch's commits above `newest` onto the squashed commit
      // and re-attaches the branch. Conflicts leave a normal
      // rebase-in-progress state the existing conflict UI can continue/abort.
      const rebaseResult = await this.execGit(cwd, ["rebase", "--onto", squashed, newestFull, branch]);
      return {
        stdout: joinRawOutput(...stepOutputs.map((r) => r.stdout), rebaseResult.stdout),
        stderr: joinRawOutput(...stepOutputs.map((r) => r.stderr), rebaseResult.stderr),
      };
    },
    connection,
    rootPath,
    extraAudit: { commits: fullHashes, count: fullHashes.length },
  });
}

export async function continueOperation(
  this: GitManager,
  workspace: WorkspaceRef,
  { rootPath = "" }: { rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const snapshot = await (rootPath ? this._inspectRoot(workspace, rootPath) : this.inspectWorkspace(workspace));
  if (!snapshot.available) {
    return createStructuredResult({
      ok: false,
      summary: String(snapshot.error || "Git workspace is unavailable."),
    });
  }

  const operationState = snapshot.operationState as { kind: string; inProgress: boolean; conflicts: string[] };
  const args = resolveContinueArgs(operationState.kind);
  if (!args) {
    return createStructuredResult({
      ok: false,
      summary: "No Git operation can be continued in this workspace.",
    });
  }

  const result = await this.runWriteAction(workspace, {
    type: operationState.kind,
    label: "Continue",
    allowDirty: true,
    skipPreflight: true,
    run: async (cwd) => this.execGit(cwd, args),
    rootPath,
    snapshot,
  });

  if (result.ok) {
    const stashRestore = await this.restoreParkedStashIfFinished(workspace, rootPath);
    if (stashRestore) {
      result.rawOutput = joinRawOutput(result.rawOutput, stashRestore);
      (result.warnings as string[]).push("Restored previously stashed local changes.");
    }
  }

  return result;
}

/**
 * When a continue/skip finishes the whole operation, bring back changes
 * that were auto-stashed when it started — the conflict-stop path keeps
 * them parked ("Stashed local changes were kept…") and only abort restored
 * them before this helper existed. No-op while the operation still runs.
 */
export async function restoreParkedStashIfFinished(
  this: GitManager,
  workspace: WorkspaceRef,
  rootPath: string,
): Promise<string> {
  // The pre-action inspect (runWriteAction) may still be cached — drop it so
  // the in-progress check sees the state the continue/skip actually left.
  this.invalidateSnapshotCache(workspace.id, rootPath || null);
  const after = await (rootPath ? this._inspectRoot(workspace, rootPath) : this.inspectWorkspace(workspace));
  const opAfter = after.operationState as { inProgress?: boolean } | undefined;
  if (opAfter?.inProgress) return "";
  const output = await this.restoreStridetermStash(rootPath || String(workspace.cwd || ""));
  if (output) this.invalidateSnapshotCache(workspace.id, rootPath || null);
  return output;
}

export async function abortOperation(
  this: GitManager,
  workspace: WorkspaceRef,
  { rootPath = "" }: { rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const snapshot = await (rootPath ? this._inspectRoot(workspace, rootPath) : this.inspectWorkspace(workspace));
  if (!snapshot.available) {
    return createStructuredResult({
      ok: false,
      summary: String(snapshot.error || "Git workspace is unavailable."),
    });
  }

  const operationState = snapshot.operationState as { kind: string; inProgress: boolean; conflicts: string[] };
  const args = resolveAbortArgs(operationState.kind);
  if (!args) {
    return createStructuredResult({
      ok: false,
      summary: "No Git operation can be aborted in this workspace.",
    });
  }

  const effectiveCwd = rootPath || String(workspace.cwd || "");
  const result = await this.runWriteAction(workspace, {
    type: operationState.kind,
    label: "Abort",
    allowDirty: true,
    skipPreflight: true,
    run: async (cwd) => this.execGit(cwd, args),
    rootPath,
    snapshot,
  });

  if (result.ok) {
    const stashRestore = await this.restoreStridetermStash(effectiveCwd);
    if (stashRestore) {
      result.rawOutput = joinRawOutput(result.rawOutput, stashRestore);
      (result.warnings as string[]).push("Restored previously stashed local changes.");
    }
  }

  return result;
}

export async function skipCommit(
  this: GitManager,
  workspace: WorkspaceRef,
  { rootPath = "" }: { rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const snapshot = await (rootPath ? this._inspectRoot(workspace, rootPath) : this.inspectWorkspace(workspace));
  if (!snapshot.available) {
    return createStructuredResult({ ok: false, summary: String(snapshot.error || "Git workspace is unavailable.") });
  }
  const operationState = snapshot.operationState as { kind: string };
  const args = resolveSkipArgs(operationState.kind);
  if (!args) {
    return createStructuredResult({ ok: false, summary: "Current operation does not support skip." });
  }
  const result = await this.runWriteAction(workspace, {
    type: operationState.kind,
    label: "Skip",
    allowDirty: true,
    skipPreflight: true,
    run: async (cwd) => this.execGit(cwd, args),
    rootPath,
    snapshot,
  });

  if (result.ok) {
    const stashRestore = await this.restoreParkedStashIfFinished(workspace, rootPath);
    if (stashRestore) {
      result.rawOutput = joinRawOutput(result.rawOutput, stashRestore);
      (result.warnings as string[]).push("Restored previously stashed local changes.");
    }
  }

  return result;
}
