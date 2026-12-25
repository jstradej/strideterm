import { assertNotGitOption } from "./process-utils.js";
import { getLogger } from "./logger.js";
import {
  parseRevListCount,
  parseWorktreeList,
  extractErrorMessage,
  createStructuredResult,
  joinRawOutput,
} from "./git-parsers.js";
import { type Connection, type WorkspaceRef } from "./git-manager-support.js";
import type { GitManager } from "./git-manager.js";

const log = getLogger("git");

// ─── Tag operations ───────────────────────────────────────────────

export async function listTags(
  this: GitManager,
  workspace: WorkspaceRef | null,
  { connection = null, rootPath = "" }: { connection?: Connection | null; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const effectiveCwd = rootPath || workspace?.cwd;
  if (!effectiveCwd) {
    return { ok: false, tags: [], summary: "Workspace has no working directory." };
  }
  try {
    // Format: refname, objecttype, creatordate, taggername/authorname, subject, objectname
    const fmt = [
      "%(refname:short)",
      "%(objecttype)",
      "%(creatordate:iso8601)",
      "%(if)%(taggername)%(then)%(taggername)%(else)%(authorname)%(end)",
      "%(subject)",
      "%(objectname:short)",
    ].join("%09");
    const commonDir = await this.sharedCommonDir(effectiveCwd);
    const result = await this.readSharedRef(commonDir, "tags", () =>
      this.execGit(effectiveCwd, ["for-each-ref", `--format=${fmt}`, "--sort=-creatordate", "refs/tags"]),
    );
    const lines = String(result.stdout || "")
      .split(/\r?\n/)
      .filter(Boolean);
    const tags: Array<Record<string, unknown>> = lines.map((line) => {
      const [name, type, date, author, message, hash] = line.split("\t");
      return {
        name: name || "",
        annotated: type === "tag",
        date: date || "",
        author: author || "",
        message: message || "",
        hash: hash || "",
      };
    });

    // Check which tags exist on remote
    const remoteTags = new Set<string>();
    try {
      const remoteResult = await this.readSharedRef(
        commonDir,
        "remote-tags",
        () => this.execAuthGit(effectiveCwd, ["ls-remote", "--tags", "origin"], { connection }),
        connection?.id ?? "",
      );
      const remoteLines = String(remoteResult.stdout || "")
        .split(/\r?\n/)
        .filter(Boolean);
      for (const rl of remoteLines) {
        const ref = rl.split("\t")[1] || "";
        const tagName = ref.replace(/^refs\/tags\//, "").replace(/\^\{\}$/, "");
        if (tagName) remoteTags.add(tagName);
      }
    } catch {
      // remote lookup failed — not fatal
    }

    const localTagNames = new Set(tags.map((t) => String(t.name)));
    for (const tag of tags) {
      tag.pushed = remoteTags.has(String(tag.name));
      tag.local = true;
    }

    // Add remote-only tags (exist on remote but not locally)
    for (const remoteTagName of remoteTags) {
      if (!localTagNames.has(remoteTagName)) {
        tags.push({
          name: remoteTagName,
          annotated: false,
          date: "",
          author: "",
          message: "",
          hash: "",
          pushed: true,
          local: false,
        });
      }
    }

    return { ok: true, tags, summary: `${tags.length} tag(s) found.` };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string };
    return { ok: false, tags: [], summary: joinRawOutput(err.stdout, err.stderr) || "Failed to list tags." };
  }
}

export async function createTag(
  this: GitManager,
  workspace: WorkspaceRef | null,
  {
    tagName,
    message = "",
    commit = "",
    rootPath = "",
  }: { tagName?: string; message?: string; commit?: string; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const name = String(tagName || "").trim();
  if (!name) {
    return createStructuredResult({ ok: false, summary: "Tag name is required." });
  }
  if (!workspace || !(rootPath || workspace.cwd)) {
    return createStructuredResult({ ok: false, summary: "Workspace has no working directory." });
  }
  assertNotGitOption(name, "tag name");
  if (commit) assertNotGitOption(commit, "commit");
  const args = message ? ["tag", "-a", name, "-m", message] : ["tag", name];
  if (commit) args.push(commit);
  return this.runWriteAction(workspace, {
    type: "create-tag",
    label: `Create tag ${name}`,
    allowDirty: true,
    rootPath,
    extraAudit: { tagName: name, commit: commit || "HEAD" },
    run: (cwd) => this.execGit(cwd, args),
  });
}

export async function deleteTag(
  this: GitManager,
  workspace: WorkspaceRef | null,
  { tagName, rootPath = "" }: { tagName?: string; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const name = String(tagName || "").trim();
  if (!name) {
    return createStructuredResult({ ok: false, summary: "Tag name is required." });
  }
  if (!workspace || !(rootPath || workspace.cwd)) {
    return createStructuredResult({ ok: false, summary: "Workspace has no working directory." });
  }
  assertNotGitOption(name, "tag name");
  return this.runWriteAction(workspace, {
    type: "delete-tag",
    label: `Delete tag ${name}`,
    allowDirty: true,
    rootPath,
    extraAudit: { tagName: name },
    run: (cwd) => this.execGit(cwd, ["tag", "-d", name]),
  });
}

export async function pushTag(
  this: GitManager,
  workspace: WorkspaceRef,
  {
    tagName,
    connection = null,
    rootPath = "",
  }: { tagName?: string; connection?: Connection | null; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const name = String(tagName || "").trim();
  if (!name) {
    return createStructuredResult({ ok: false, summary: "Tag name is required." });
  }
  return this.runWriteAction(workspace, {
    type: "push-tag",
    label: `Push tag ${name}`,
    allowDirty: true,
    skipPreflight: true,
    run: async (cwd) => this.execAuthGit(cwd, ["push", "origin", `refs/tags/${name}`], { connection }),
    connection,
    rootPath,
  });
}

export async function pushAllTags(
  this: GitManager,
  workspace: WorkspaceRef,
  { connection = null, rootPath = "" }: { connection?: Connection | null; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  return this.runWriteAction(workspace, {
    type: "push-all-tags",
    label: "Push all tags",
    allowDirty: true,
    skipPreflight: true,
    run: async (cwd) => this.execAuthGit(cwd, ["push", "origin", "--tags"], { connection }),
    connection,
    rootPath,
  });
}

export async function deleteRemoteTag(
  this: GitManager,
  workspace: WorkspaceRef,
  {
    tagName,
    connection = null,
    rootPath = "",
  }: { tagName?: string; connection?: Connection | null; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const name = String(tagName || "").trim();
  if (!name) {
    return createStructuredResult({ ok: false, summary: "Tag name is required." });
  }
  return this.runWriteAction(workspace, {
    type: "delete-remote-tag",
    label: `Delete remote tag ${name}`,
    allowDirty: true,
    skipPreflight: true,
    run: async (cwd) => this.execAuthGit(cwd, ["push", "origin", `:refs/tags/${name}`], { connection }),
    connection,
    rootPath,
  });
}

// ─── Branch list & graph (Branches sub-tab / commit tree visualization) ──

/**
 * Enumerate local and remote branches with last-commit metadata and
 * ahead/behind counts vs the current HEAD. Powers the JetBrains-style
 * Branches sub-tab. Single batched read per branch via for-each-ref so
 * the call is bounded by O(branches) and not O(branches × commits).
 */
export async function listBranches(
  this: GitManager,
  workspace: WorkspaceRef | null,
  { rootPath = "" }: { rootPath?: string } = {},
): Promise<{
  ok: boolean;
  current: string;
  upstream: string;
  local: Array<{
    name: string;
    isCurrent: boolean;
    upstream: string;
    ahead: number;
    behind: number;
    lastCommit: string;
    fullCommit?: string;
    lastSubject: string;
    lastAuthor: string;
    lastRelativeDate: string;
    lastCommitTimestamp: number;
    merged: boolean;
    worktreePath?: string;
  }>;
  remotes: Array<{
    name: string;
    remote: string;
    shortName: string;
    lastCommit: string;
    fullCommit?: string;
    lastSubject: string;
    lastAuthor: string;
    lastRelativeDate: string;
    lastCommitTimestamp: number;
    isDefault: boolean;
  }>;
  defaultBranch: string; // short name (no remote prefix), e.g. "master"
  defaultRemote: string; // remote that supplied the symbolic HEAD, e.g. "origin"
  error?: string;
}> {
  const cwd = rootPath || workspace?.cwd || "";
  const empty = {
    ok: false,
    current: "",
    upstream: "",
    local: [],
    remotes: [],
    defaultBranch: "",
    defaultRemote: "",
  };
  if (!cwd) return { ...empty, error: "Missing rootPath" };

  const startTime = Date.now();
  try {
    const fmt = [
      "%(refname)", // 0 full ref
      "%(refname:short)", // 1 short name
      "%(HEAD)", // 2 "*" if HEAD
      "%(upstream:short)", // 3 upstream short (locals only)
      "%(upstream:track,nobracket)", // 4 e.g. "ahead 2, behind 1" (locals)
      "%(objectname:short)", // 5 short commit hash
      "%(contents:subject)", // 6 subject
      "%(authorname)", // 7 author
      "%(committerdate:relative)", // 8 relative date
      "%(committerdate:unix)", // 9 epoch seconds (for date-range filter + sort)
      "%(objectname)", // 10 exact starting point for a new worktree
    ].join("%09");

    const commonDir = await this.sharedCommonDir(cwd);
    const [localResult, remoteResult, currentBranchResult, upstreamResult, worktreeListResult] = await Promise.all([
      this.readSharedRef(commonDir, "heads", () =>
        this.execGit(cwd, ["for-each-ref", `--format=${fmt}`, "--sort=-committerdate", "refs/heads"]),
      ).catch(() => ({ stdout: "", stderr: "" })),
      this.readSharedRef(commonDir, "remotes", () =>
        this.execGit(cwd, ["for-each-ref", `--format=${fmt}`, "--sort=-committerdate", "refs/remotes"]),
      ).catch(() => ({ stdout: "", stderr: "" })),
      this.execGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => ({ stdout: "HEAD", stderr: "" })),
      this.execGit(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]).catch(() => ({
        stdout: "",
        stderr: "",
      })),
      this.readSharedRef(commonDir, "worktrees", () => this.execGit(cwd, ["worktree", "list", "--porcelain"])).catch(
        () => ({ stdout: "", stderr: "" }),
      ),
    ]);

    // Map of branch shortname → worktree path so the UI can route "Delete
    // branch" through the worktree-aware confirm flow when a checkout exists.
    const worktreesByBranch = new Map<string, string>();
    for (const entry of parseWorktreeList(worktreeListResult.stdout)) {
      if (entry.branch && entry.path) worktreesByBranch.set(entry.branch, entry.path);
    }

    const current = currentBranchResult.stdout.trim();
    const upstream = upstreamResult.stdout.trim();

    // Parse local branches. We capture ahead/behind from upstream:track but
    // also resolve a synthetic "vs HEAD" pair so the UI can show how each
    // branch relates to the currently checked-out one (matches IDEA's
    // "compare with current" tooltip).
    const localLines = String(localResult.stdout || "")
      .split(/\r?\n/)
      .filter(Boolean);
    const local = localLines.map((line) => {
      const parts = line.split("\t");
      const fullRef = parts[0] || "";
      const shortName = parts[1] || fullRef.replace(/^refs\/heads\//, "");
      // Not the %(HEAD) column: it marks the branch of the worktree the shared read ran in.
      const isCurrent = shortName === current;
      const upstreamShort = (parts[3] || "").trim();
      const track = (parts[4] || "").trim();
      let ahead = 0;
      let behind = 0;
      // upstream:track,nobracket emits e.g. "ahead 3", "behind 1",
      // "ahead 2, behind 1", or "" / "gone".
      const aheadMatch = /ahead\s+(\d+)/.exec(track);
      const behindMatch = /behind\s+(\d+)/.exec(track);
      if (aheadMatch) ahead = parseInt(aheadMatch[1], 10) || 0;
      if (behindMatch) behind = parseInt(behindMatch[1], 10) || 0;
      const worktreePath = worktreesByBranch.get(shortName);
      return {
        name: shortName,
        isCurrent,
        upstream: upstreamShort,
        ahead,
        behind,
        lastCommit: parts[5] || "",
        ...(parts[10] ? { fullCommit: parts[10] } : {}),
        lastSubject: parts[6] || "",
        lastAuthor: parts[7] || "",
        lastRelativeDate: parts[8] || "",
        lastCommitTimestamp: parseInt(parts[9] || "", 10) || 0,
        merged: false,
        ...(worktreePath ? { worktreePath } : {}),
      };
    });

    // Per-branch ahead/behind vs HEAD (current branch). This is what
    // IDEA's "Compare with current" surfaces. Done in parallel so we
    // don't pay N round-trips serially for a 50-branch repo.
    if (current && current !== "HEAD") {
      const headCounts = await this.readAheadBehindHead(cwd, ["refs/heads"]);
      await Promise.all(
        local.map(async (entry) => {
          if (entry.isCurrent || entry.name === current) return;
          try {
            let counts = headCounts?.get(entry.name);
            if (!counts) {
              const result = await this.execGit(cwd, [
                "rev-list",
                "--left-right",
                "--count",
                `${current}...${entry.name}`,
              ]);
              // left = current ahead of entry; right = entry ahead of current
              const parsed = parseRevListCount(result.stdout);
              counts = { ahead: parsed.right, behind: parsed.left };
            }
            // We expose ahead/behind from the *entry's* perspective only
            // when we don't already have upstream tracking info.
            if (!entry.upstream) {
              entry.ahead = counts.ahead;
              entry.behind = counts.behind;
            }
            // merged: HEAD reaches entry.name with 0 remaining
            entry.merged = counts.ahead === 0;
          } catch {
            // ignore — branch refs may not be reachable
          }
        }),
      );
    }

    // Parse remote branches; skip "<remote>/HEAD" symbolic ref to avoid
    // duplicates pointing at the default branch.
    const remoteLines = String(remoteResult.stdout || "")
      .split(/\r?\n/)
      .filter(Boolean);
    const remotes = remoteLines
      .map((line) => {
        const parts = line.split("\t");
        const shortName = parts[1] || "";
        const slash = shortName.indexOf("/");
        const remote = slash >= 0 ? shortName.slice(0, slash) : "";
        const branchShort = slash >= 0 ? shortName.slice(slash + 1) : shortName;
        return {
          name: shortName,
          remote,
          shortName: branchShort,
          lastCommit: parts[5] || "",
          ...(parts[10] ? { fullCommit: parts[10] } : {}),
          lastSubject: parts[6] || "",
          lastAuthor: parts[7] || "",
          lastRelativeDate: parts[8] || "",
          lastCommitTimestamp: parseInt(parts[9] || "", 10) || 0,
          isDefault: false,
        };
      })
      .filter((entry) => entry.shortName && entry.shortName !== "HEAD");

    // Resolve the default branch per remote via `git symbolic-ref
    // refs/remotes/<remote>/HEAD --short`. Local read, one git call per
    // unique remote (typically 1–2). Falls back to "" when the symbolic
    // ref isn't set — e.g. for remotes added without `git remote set-head`.
    const uniqueRemotes = Array.from(new Set(remotes.map((r) => r.remote))).filter(Boolean);
    const defaultsByRemote = new Map<string, string>(); // remote → "<remote>/<branch>"
    await Promise.all(
      uniqueRemotes.map(async (remoteName) => {
        try {
          const result = await this.execGit(cwd, ["symbolic-ref", "--short", `refs/remotes/${remoteName}/HEAD`]);
          const value = result.stdout.trim();
          if (value) defaultsByRemote.set(remoteName, value);
        } catch {
          // No symbolic HEAD configured for this remote — skip.
        }
      }),
    );
    for (const entry of remotes) {
      if (defaultsByRemote.get(entry.remote) === entry.name) entry.isDefault = true;
    }
    // Pick a primary default. origin wins when present; otherwise pick the
    // first alphabetically. Only one is exposed at top level — multi-remote
    // setups can still see per-entry `isDefault` for each one.
    let primaryRemote = "";
    if (defaultsByRemote.has("origin")) {
      primaryRemote = "origin";
    } else {
      const sortedWithDefault = Array.from(defaultsByRemote.keys()).sort();
      if (sortedWithDefault.length) primaryRemote = sortedWithDefault[0];
    }
    const primaryDefaultFull = primaryRemote ? defaultsByRemote.get(primaryRemote) || "" : "";
    const defaultBranch = primaryDefaultFull
      ? primaryDefaultFull.slice(primaryRemote.length + 1) // strip "origin/" → "master"
      : "";

    log.debug("git list-branches", {
      cwd,
      durationMs: Date.now() - startTime,
      localCount: local.length,
      remoteCount: remotes.length,
      current,
      defaultBranch,
      defaultRemote: primaryRemote,
    });
    return {
      ok: true,
      current,
      upstream,
      local,
      remotes,
      defaultBranch,
      defaultRemote: primaryRemote,
    };
  } catch (error) {
    const message = extractErrorMessage(error);
    log.warn("git list-branches failed", { cwd, durationMs: Date.now() - startTime, err: message });
    return { ...empty, error: message };
  }
}

export async function deleteBranch(
  this: GitManager,
  workspace: WorkspaceRef,
  { branch, force = false, rootPath = "" }: { branch?: string; force?: boolean; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const name = String(branch || "").trim();
  if (!name) {
    return createStructuredResult({ ok: false, summary: "Branch name is required." });
  }
  if (name.startsWith("-")) {
    return createStructuredResult({ ok: false, summary: "Invalid branch name." });
  }
  // Preflight: refuse early if the branch is checked out in a worktree. Git
  // itself rejects this with a generic stderr; we surface a structured
  // `code` so the UI can offer the worktree-aware remove+delete flow instead.
  const effectiveCwd = rootPath || String(workspace?.cwd || "");
  if (effectiveCwd) {
    try {
      const result = await this.execGit(effectiveCwd, ["worktree", "list", "--porcelain"]);
      const match = parseWorktreeList(result.stdout).find((entry) => entry.branch === name);
      if (match && match.path) {
        return {
          ...createStructuredResult({
            ok: false,
            summary: `Branch ${name} is checked out in worktree ${match.path}. Remove the worktree first.`,
          }),
          code: "branch-in-worktree",
          branch: name,
          worktreePath: match.path,
        };
      }
    } catch {
      // Worktree probe is advisory — fall through to the real delete, which
      // will surface git's own error if it does refuse.
    }
  }
  return this.runWriteAction(workspace, {
    type: "delete-branch",
    label: `Delete branch ${name}`,
    allowDirty: true,
    skipPreflight: true,
    run: async (cwd) => this.execGit(cwd, ["branch", force ? "-D" : "-d", name]),
    rootPath,
  });
}

export async function deleteRemoteBranch(
  this: GitManager,
  workspace: WorkspaceRef,
  {
    branch,
    remote = "origin",
    connection = null,
    rootPath = "",
  }: { branch?: string; remote?: string; connection?: Connection | null; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const name = String(branch || "").trim();
  const remoteName = String(remote || "origin").trim();
  if (!name) {
    return createStructuredResult({ ok: false, summary: "Branch name is required." });
  }
  if (name.startsWith("-") || remoteName.startsWith("-")) {
    return createStructuredResult({ ok: false, summary: "Invalid branch or remote name." });
  }
  return this.runWriteAction(workspace, {
    type: "delete-remote-branch",
    label: `Delete remote branch ${remoteName}/${name}`,
    allowDirty: true,
    skipPreflight: true,
    run: async (cwd) => this.execAuthGit(cwd, ["push", remoteName, `:refs/heads/${name}`], { connection }),
    connection,
    rootPath,
  });
}

export async function renameBranch(
  this: GitManager,
  workspace: WorkspaceRef,
  { branch, newName, rootPath = "" }: { branch?: string; newName?: string; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const from = String(branch || "").trim();
  const to = String(newName || "").trim();
  if (!to) {
    return createStructuredResult({ ok: false, summary: "New branch name is required." });
  }
  if (from.startsWith("-") || to.startsWith("-")) {
    return createStructuredResult({ ok: false, summary: "Invalid branch name." });
  }
  const args = from ? ["branch", "-m", from, to] : ["branch", "-m", to];
  return this.runWriteAction(workspace, {
    type: "rename-branch",
    label: from ? `Rename branch ${from} → ${to}` : `Rename current branch → ${to}`,
    allowDirty: true,
    skipPreflight: true,
    run: async (cwd) => this.execGit(cwd, args),
    rootPath,
  });
}

export async function checkoutRemoteBranch(
  this: GitManager,
  workspace: WorkspaceRef,
  {
    remoteBranch,
    localBranch = "",
    reset = false,
    rootPath = "",
  }: { remoteBranch?: string; localBranch?: string; reset?: boolean; rootPath?: string } = {},
): Promise<Record<string, unknown>> {
  const remote = String(remoteBranch || "").trim();
  if (!remote) {
    return createStructuredResult({ ok: false, summary: "Remote branch is required." });
  }
  if (remote.startsWith("-")) {
    return createStructuredResult({ ok: false, summary: "Invalid remote branch." });
  }
  // Derive a sensible local name when caller didn't pin one: strip the
  // leading "<remote>/" segment so "origin/feat-x" → "feat-x".
  const derived = localBranch.trim() || remote.replace(/^[^/]+\//, "");
  if (!derived || derived.startsWith("-")) {
    return createStructuredResult({ ok: false, summary: "Invalid local branch name." });
  }
  if (reset) {
    return this.runWriteAction(workspace, {
      type: "checkout-remote",
      label: `Reset ${derived} to ${remote}`,
      skipPreflight: true,
      run: async (cwd) => this.execGit(cwd, ["checkout", "-B", derived, "--track", remote]),
      rootPath,
    });
  }

  const cwd = rootPath || String(workspace?.cwd || "");
  const existing = cwd ? await this.readLocalBranchUpstream(cwd, derived) : null;
  if (!existing) {
    return this.runWriteAction(workspace, {
      type: "checkout-remote",
      label: `Checkout ${remote}`,
      skipPreflight: true,
      run: async (cwd) => this.execGit(cwd, ["checkout", "-b", derived, "--track", remote]),
      rootPath,
    });
  }

  // An existing local branch of the same name is never shadowed by an
  // invented one ("origin-main"). When it already tracks this remote branch,
  // checking out the remote IS checking out the local branch, brought up to
  // date when that is a fast-forward.
  if (existing.upstream !== remote) {
    let localOnlyCommits = 0;
    try {
      const count = await this.execGit(cwd, ["rev-list", "--count", `${remote}..refs/heads/${derived}`]);
      localOnlyCommits = Number.parseInt(String(count.stdout || "").trim(), 10) || 0;
    } catch {
      // Advisory only: the confirm falls back to the milder wording.
    }
    return {
      ...createStructuredResult({
        ok: false,
        summary: existing.upstream
          ? `Local branch ${derived} already exists and tracks ${existing.upstream}, not ${remote}.`
          : `Local branch ${derived} already exists and has no upstream.`,
      }),
      code: "local-branch-exists",
      localBranch: derived,
      remoteBranch: remote,
      upstream: existing.upstream,
      localOnlyCommits,
    };
  }

  let fastForwardError = "";
  const result = await this.runWriteAction(workspace, {
    type: "checkout-remote",
    label: `Checkout ${derived}`,
    skipPreflight: true,
    run: async (cwd) => {
      const checkout = await this.execGit(cwd, ["checkout", derived]);
      try {
        const merge = await this.execGit(cwd, ["merge", "--ff-only", remote]);
        return {
          stdout: joinRawOutput(checkout.stdout, merge.stdout),
          stderr: joinRawOutput(checkout.stderr, merge.stderr),
        };
      } catch (error) {
        fastForwardError = extractErrorMessage(error);
        return checkout;
      }
    },
    rootPath,
  });
  if (!result.ok) return result;
  if (!fastForwardError) {
    return { ...result, summary: `Checked out ${derived} and brought it up to date with ${remote}.` };
  }
  return {
    ...result,
    summary: `Checked out ${derived}; it could not be fast-forwarded to ${remote}.`,
    warnings: [...((result.warnings as string[]) || []), fastForwardError],
  };
}

export async function readLocalBranchUpstream(
  this: GitManager,
  cwd: string,
  branch: string,
): Promise<{ upstream: string } | null> {
  try {
    const result = await this.execGit(cwd, [
      "for-each-ref",
      "--format=%(refname)%00%(upstream:short)",
      `refs/heads/${branch}`,
    ]);
    const line = String(result.stdout || "")
      .split("\n")
      .find((entry) => entry.startsWith(`refs/heads/${branch}\0`));
    if (!line) return null;
    return { upstream: line.slice(line.indexOf("\0") + 1).trim() };
  } catch {
    return null;
  }
}

/**
 * Topology log for the commit graph visualization. Returns commits with
 * full parents and decoration so the renderer can build the lanes itself
 * (so we can be JetBrains/Wappler-style without depending on git's own
 * --graph ASCII art). Includes all local and remote branches plus HEAD
 * by default so the picture matches IDEA's unified Log view.
 *
 * Output is deliberately compact — only the fields the SVG renderer
 * needs — and capped via `limit`. Caller decides how many commits to
 * render at once.
 */
export async function logGraph(
  this: GitManager,
  workspace: WorkspaceRef | null,
  {
    rootPath = "",
    limit = 300,
    skip = 0,
    includeRemotes = true,
    branch = "",
    sinceDate = "",
    untilDate = "",
    paths = [],
    topoOrder = false,
    author = "",
  }: {
    rootPath?: string;
    limit?: number;
    skip?: number;
    includeRemotes?: boolean;
    branch?: string;
    sinceDate?: string;
    untilDate?: string;
    paths?: string[];
    topoOrder?: boolean;
    author?: string;
  } = {},
): Promise<{
  ok: boolean;
  head: string;
  commits: Array<{
    hash: string;
    shortHash: string;
    parents: string[];
    subject: string;
    author: string;
    relativeDate: string;
    isoDate: string;
    refs: string[];
  }>;
  refs: Record<string, string>;
  error?: string;
}> {
  const cwd = rootPath || workspace?.cwd || "";
  if (!cwd) return { ok: false, head: "", commits: [], refs: {}, error: "Missing rootPath" };
  const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
  const safeSkip = Math.max(0, Math.floor(Number(skip) || 0));
  const startTime = Date.now();

  // Choose what to walk:
  //   - branch (string)            → just that ref
  //   - includeRemotes=false       → only local heads + HEAD
  //   - default                    → local heads + remote-tracking refs + tags + HEAD; git log revision-walk deduplicates reachable commits (History "All branches and tags") (IDEA "Log")
  let walkArgs: string[];
  if (branch && !branch.startsWith("-")) {
    walkArgs = [branch];
  } else if (includeRemotes) {
    walkArgs = ["--branches", "--remotes", "--tags", "HEAD"];
  } else {
    walkArgs = ["--branches", "HEAD"];
  }

  // Use a unit-separator we can split on safely (subjects often contain
  // tabs / pipes / commas). The 0x1f character is unlikely in real text.
  const SEP = "";
  const fmt = ["%H", "%h", "%P", "%s", "%an", "%cr", "%cI", "%D"].join(SEP);

  // Optional filters — keep all guarded so empty/invalid inputs don't change
  // the command. safeDateExpr/safeRepoPath already rejected '-' prefixes,
  // but we still pass these as separate argv items (never concatenated into
  // a single shell string) so a malformed date can't smuggle a flag.
  const filterArgs: string[] = [];
  if (sinceDate.trim()) filterArgs.push(`--since=${sinceDate.trim()}`);
  if (untilDate.trim()) filterArgs.push(`--until=${untilDate.trim()}`);
  // --author matches against the commit's "Author <email>" line; git treats
  // the pattern as a fixed-string substring (no need to escape regex).
  if (author.trim()) filterArgs.push(`--author=${author.trim()}`);

  // -- <paths> must come AFTER all rev-walking args; collect them separately.
  const pathArgs = (paths || []).map((p) => p.trim()).filter((p) => p && !p.startsWith("-"));

  try {
    const result = await this.execGit(cwd, [
      "log",
      `--pretty=format:${fmt}`,
      topoOrder ? "--topo-order" : "--date-order",
      "-n",
      String(safeLimit),
      ...(safeSkip > 0 ? [`--skip=${safeSkip}`] : []),
      ...filterArgs,
      ...walkArgs,
      ...(pathArgs.length ? ["--", ...pathArgs] : []),
    ]);
    const refs: Record<string, string> = {};
    const lines = String(result.stdout || "")
      .split(/\r?\n/)
      .filter(Boolean);
    const commits = lines.map((line) => {
      const [
        hash = "",
        shortHash = "",
        parentList = "",
        subject = "",
        author = "",
        relativeDate = "",
        isoDate = "",
        decoration = "",
      ] = line.split(SEP);
      const parents = parentList
        .split(/\s+/)
        .map((p) => p.trim())
        .filter(Boolean);
      // %D emits "HEAD -> main, origin/main, tag: v1" — split into clean
      // refs while remembering HEAD's resolved branch ("main" above).
      const decoTokens = decoration
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      const cleanRefs: string[] = [];
      for (const token of decoTokens) {
        if (token.startsWith("HEAD -> ")) {
          const target = token.slice(8).trim();
          cleanRefs.push("HEAD");
          cleanRefs.push(target);
          refs["HEAD"] = hash;
          refs[target] = hash;
        } else if (token === "HEAD") {
          cleanRefs.push("HEAD");
          refs["HEAD"] = hash;
        } else if (token.startsWith("tag: ")) {
          const tagName = token.slice(5).trim();
          cleanRefs.push(`tag:${tagName}`);
          refs[`tag:${tagName}`] = hash;
        } else {
          cleanRefs.push(token);
          refs[token] = hash;
        }
      }
      return {
        hash,
        shortHash,
        parents,
        subject,
        author,
        relativeDate,
        isoDate,
        refs: cleanRefs,
      };
    });
    // Resolve HEAD even when the decoration didn't include it (e.g. on
    // detached HEAD where %D only shows the surrounding branch).
    let head = refs["HEAD"] || "";
    if (!head) {
      try {
        const headResult = await this.execGit(cwd, ["rev-parse", "HEAD"]);
        head = headResult.stdout.trim();
      } catch {
        // ignore
      }
    }
    log.debug("git log-graph", {
      cwd,
      durationMs: Date.now() - startTime,
      limit: safeLimit,
      commitCount: commits.length,
      branch: branch || "",
      includeRemotes,
      topoOrder,
      sinceDate: sinceDate || "",
      untilDate: untilDate || "",
      author: author || "",
      pathCount: pathArgs.length,
    });
    return { ok: true, head, commits, refs };
  } catch (error) {
    const message = extractErrorMessage(error);
    log.warn("git log-graph failed", { cwd, durationMs: Date.now() - startTime, err: message });
    return { ok: false, head: "", commits: [], refs: {}, error: message };
  }
}

export async function restoreStridetermStash(this: GitManager, cwd: string): Promise<string> {
  try {
    const result = await this.execGit(cwd, ["stash", "list"]);
    const lines = String(result.stdout || "")
      .split(/\r?\n/)
      .filter(Boolean);
    const index = lines.findIndex((line) => line.includes("strideterm-"));
    if (index < 0) {
      return "";
    }
    const popResult = await this.execGit(cwd, ["stash", "pop", `stash@{${index}}`]);
    return joinRawOutput(popResult.stdout, popResult.stderr);
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string } | null;
    return joinRawOutput(err?.stdout, err?.stderr);
  }
}
