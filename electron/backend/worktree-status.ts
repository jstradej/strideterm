import { errorMessage } from "../shared/error-message.js";
import type { GitManager } from "./git-manager.js";
import { parsePorcelainV2, parseWorktreeList, uniqueByPath } from "./git-parsers.js";
import type { WorktreeState, WorktreeStatus, WorktreeStatusReport } from "../shared/worktree-status.js";
import { getLogger } from "./logger.js";

const log = getLogger("git");

type Runner = Pick<GitManager, "execGit">;
type Counts = { ahead: number; behind: number };
type Cherry = { plus: number; applied: boolean };
type Ref = { oid: string; symref: string; upstream: string; committedAt: number | null };
type Contained = { state: WorktreeState; reason?: WorktreeStatus["reason"] };

const CACHE_LIMIT = 500;
// Never let a partial clone fetch blobs from the network for this.
export const NO_FETCH = { extraEnv: { GIT_NO_LAZY_FETCH: "1" } };
const ROW_CONCURRENCY = 2;
const STATUS_TIMEOUT_MS = 15_000;
// Reflog subjects of commits made on the branch itself; merges that fast-forward and resets are not.
const OWN_WORK = /^(commit|cherry-pick|am|revert)( \(|:)/;
// The last step of `git rebase` and `git pull --rebase` (also without the flag, under `pull.rebase`).
const REBASED = /^(?:rebase|pull)\b.* \(finish\): .* onto ([\da-f]+)$/;
/** Newest own commits looked up at once; keeps the command line short on every platform. */
const OWN_LIMIT = 200;
const FALLBACK_BRANCHES = ["main", "master", "develop"];
// A (target oid, branch oid) pair always gives the same answer.
const cherryCaches = new WeakMap<Runner, Map<string, Cherry>>();
const contentCaches = new WeakMap<Runner, Map<string, boolean>>();

const lines = async (git: Runner, cwd: string, ...args: string[]) =>
  (await git.execGit(cwd, args)).stdout.split(/\r?\n/).filter(Boolean);

/** A bounded, least recently used cache per runner. A rejected `read` is not cached. */
async function cached<T>(
  caches: WeakMap<Runner, Map<string, T>>,
  git: Runner,
  key: string,
  read: () => Promise<T>,
): Promise<T> {
  const cache = caches.get(git) ?? new Map<string, T>();
  caches.set(git, cache);
  let result = cache.get(key);
  if (result !== undefined) cache.delete(key);
  else result = await read();
  cache.set(key, result);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  return result;
}

/** Whether every merge commit ahead is a plain two-parent merge that added nothing of its own (Git 2.35+). */
async function mergesAddNothing(git: Runner, root: string, range: string): Promise<boolean> {
  const { stdout } = await git.execGit(
    root,
    // `--remerge-diff` shows nothing for an octopus merge, hence the parents.
    [
      "log",
      "--merges",
      "--remerge-diff",
      "--no-show-signature",
      "--ignore-submodules=none",
      "--no-relative",
      "--name-only",
      "--format=%x00%P",
      range,
      "--",
    ],
    NO_FETCH,
  );
  return stdout
    .split("\0")
    .slice(1)
    .every((record) => {
      const [parents, ...files] = record.split(/\r?\n/).filter(Boolean);
      return !files.length && parents.split(" ").length === 2;
    });
}

const cherry = (git: Runner, root: string, target: string, head: string) =>
  cached(cherryCaches, git, `${target} ${head}`, async () => {
    const { stdout } = await git.execGit(root, ["cherry", target, head], NO_FETCH);
    const marks = stdout.split(/\r?\n/);
    const plus = marks.filter((line) => line.startsWith("+")).length;
    const minus = marks.filter((line) => line.startsWith("-")).length;
    // Cherry does not compare merge commits, and with no output at all only those are ahead.
    const applied = !plus && minus > 0 && (await mergesAddNothing(git, root, `${target}..${head}`));
    return { plus, applied };
  });

/** A squash (or rebase) merge leaves the commits behind but nothing for a merge to add. */
async function contentMerged(git: Runner, root: string, target: string, head: string): Promise<boolean> {
  try {
    return await cached(contentCaches, git, `${target} ${head}`, async () => {
      const [tree] = await lines(git, root, "rev-parse", `${target}^{tree}`);
      try {
        const { stdout } = await git.execGit(root, ["merge-tree", "--write-tree", target, head], NO_FETCH);
        return stdout.split("\n")[0] === tree;
      } catch (error) {
        // Exit 1 is a conflict and stays one; anything else (old Git, timeout) is worth another try.
        if ((error as { exitCode?: number }).exitCode === 1) return false;
        throw error;
      }
    });
  } catch (error) {
    log.debug("Worktree content check unavailable", { err: errorMessage(error) });
    return false;
  }
}

/** Whether `head` is a commit the first-parent history of `target` passes through. */
async function onFirstParent(git: Runner, root: string, target: string, head: string): Promise<boolean> {
  if (target === head) return true;
  const parents = await lines(
    git,
    root,
    "log",
    "--first-parent",
    "--no-show-signature",
    "--format=%P",
    target,
    `^${head}`,
    "--",
  );
  return parents.at(-1)?.split(" ")[0] === head;
}

/**
 * The state of a branch a target already reaches. "merged" lets the worktree be cleaned up, so it needs a commit made
 * on the branch to be in a target; wherever the evidence is missing the answer is "unknown".
 */
export async function containedState(
  git: Runner,
  root: string,
  ref: string,
  head: string,
  targets: string[],
  targetRefs: string[],
): Promise<Contained> {
  const reflog = await lines(git, root, "reflog", "show", "--no-show-signature", "--format=%H %gs", ref, "--");
  if (!reflog.length) return { state: "unknown", reason: "no-history" };
  const own = reflog.flatMap((line) => {
    const oid = line.slice(0, line.indexOf(" "));
    const subject = line.slice(oid.length + 1);
    const onto = REBASED.exec(subject)?.[1];
    // A rebase of a branch with nothing of its own ends on the commit it was rebased onto.
    return OWN_WORK.test(subject) || (onto && onto !== oid) ? [oid] : [];
  });
  if (own.length) {
    const newest = [...new Set(own)].slice(0, OWN_LIMIT);
    const outside = new Set(await lines(git, root, "rev-list", ...newest, "--not", ...targets, "--"));
    return newest.some((oid) => !outside.has(oid)) ? { state: "merged" } : { state: "unknown", reason: "undone" };
  }
  if (!reflog.at(-1)!.includes(" branch: Created from")) return { state: "unknown", reason: "no-history" };
  for (const target of targets) {
    if (await onFirstParent(git, root, target, head)) return { state: "empty" };
  }
  // Fast-forwarding the target to a branch that had merged it moves its old tips off the first-parent line.
  for (const target of targetRefs) {
    const tips = await lines(git, root, "reflog", "show", "--no-show-signature", "--format=%H", target, "--");
    if (tips.includes(head)) return { state: "empty" };
  }
  return { state: "unknown", reason: "no-own-commits" };
}

/**
 * The first target that already has the work of `head`, by patch (`git cherry`) or else by content. Otherwise how
 * many patches each target lacks. A squash merge whose lines the target changed afterwards is found by neither.
 */
export async function findIntegration(
  git: Runner,
  root: string,
  targets: string[],
  head: string,
): Promise<{ index: number } | { missing: number[] }> {
  const missing: number[] = [];
  let failure: unknown;
  for (const [index, target] of targets.entries()) {
    try {
      const { plus, applied } = await cherry(git, root, target, head);
      if (applied) return { index };
      missing[index] = plus;
    } catch (error) {
      failure = error;
    }
  }
  for (const [index, target] of targets.entries()) {
    if (await contentMerged(git, root, target, head)) return { index };
  }
  if (failure) throw failure;
  return { missing };
}

/** Every local branch against every target in one process (Git 2.41+); empty on older Git. */
async function batchCounts(git: Runner, root: string, targets: string[]): Promise<Map<string, Counts[]>> {
  const format = ["%(refname)", ...targets.map((oid) => `%(ahead-behind:${oid})`)].join("%00");
  const output = await lines(git, root, "for-each-ref", `--format=${format}`, "refs/heads").catch(() => []);
  return new Map(
    output.map((line) => {
      const [ref, ...pairs] = line.split("\0");
      return [ref, pairs.map((pair) => pair.split(" ").map(Number)).map(([ahead, behind]) => ({ ahead, behind }))];
    }),
  );
}

async function revListCounts(git: Runner, root: string, target: string, head: string): Promise<Counts> {
  const [line] = await lines(git, root, "rev-list", "--left-right", "--count", `${target}...${head}`);
  const [behind, ahead] = line.split(/\s+/).map(Number);
  return { ahead, behind };
}

/** The snapshot's own status command and count, so the two numbers agree. Null when it fails or times out. */
async function readDirtyCount(git: Runner, cwd: string): Promise<number | null> {
  try {
    const { stdout } = await git.execGit(
      cwd,
      ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"],
      { timeoutMs: STATUS_TIMEOUT_MS },
    );
    const { staged, unstaged, untracked, conflicts } = parsePorcelainV2(stdout);
    return uniqueByPath([...staged, ...unstaged, ...untracked, ...conflicts]).length;
  } catch {
    return null;
  }
}

async function classify(
  git: Runner,
  root: string,
  ref: string,
  head: string,
  targets: string[],
  targetRefs: string[],
  counts: Counts[],
  local: boolean,
): Promise<Pick<WorktreeStatus, "state" | "ahead" | "behind" | "reason" | "fastForward" | "inLocalTarget">> {
  const contained = counts.find((count) => count.ahead === 0);
  if (contained) {
    const found = await containedState(git, root, ref, head, targets, targetRefs);
    return {
      ...found,
      ahead: 0,
      behind: contained.behind,
      fastForward: false,
      // With a local target `targets[0]` is it, the only one a cleanup compares with.
      ...(found.state === "merged" ? { inLocalTarget: local && counts[0].ahead === 0 } : {}),
    };
  }
  const found = await findIntegration(git, root, targets, head);
  if ("index" in found) return { state: "integrated", ...counts[found.index], fastForward: false };
  let best: Counts | undefined;
  for (const [index, plus] of found.missing.entries()) {
    const ahead = plus || counts[index].ahead;
    if (!best || ahead < best.ahead) best = { ahead, behind: counts[index].behind };
  }
  // With a local target `targets[0]` is it, the one Integrate fast-forwards.
  return { state: "unmerged", ...best!, fastForward: local && counts[0].behind === 0 };
}

export async function readRefs(git: Runner, cwd: string): Promise<Map<string, Ref>> {
  const output = await lines(
    git,
    cwd,
    "for-each-ref",
    "--format=%(refname)%00%(objectname)%00%(symref)%00%(upstream)%00%(committerdate:unix)",
    "refs/heads",
    "refs/remotes",
  );
  return new Map(
    output.map((line) => {
      const [ref, oid, symref, upstream, committed] = line.split("\0");
      return [ref, { oid, symref, upstream, committedAt: Number(committed) * 1000 || null }];
    }),
  );
}

/**
 * The branch worktrees are compared with, for Git > Worktrees and the sidebar alike: the remote's default branch, else
 * main, master or develop, else the main checkout's branch. `refs` are the local branch and its remote-tracking ref,
 * whichever exist, the local one first; `oids` their distinct commits.
 */
export async function pickTarget(git: Runner, cwd: string, refs: Map<string, Ref>, mainBranch: string) {
  // Origin first, then alphabetically, as readSymbolicDefaultRemoteBranch does.
  const rank = (ref: string) => (ref === "refs/remotes/origin/HEAD" ? "" : ref);
  const remoteHead = [...refs.keys()]
    .filter((ref) => ref.startsWith("refs/remotes/") && ref.endsWith("/HEAD") && refs.get(ref)!.symref)
    .sort((a, b) => rank(a).localeCompare(rank(b)))[0];
  let prefix: string | undefined = remoteHead?.slice(0, -"HEAD".length);
  let name = remoteHead ? refs.get(remoteHead)!.symref.slice(prefix!.length) : "";
  if (!name || !(refs.has(`refs/heads/${name}`) || refs.has(prefix + name))) {
    prefix = undefined;
    name = FALLBACK_BRANCHES.find((branch) => refs.has(`refs/heads/${branch}`)) ?? mainBranch;
  }
  const local = refs.get(`refs/heads/${name}`);
  let tracking = local?.upstream.startsWith("refs/remotes/") ? local.upstream : prefix && prefix + name;
  if (!tracking) {
    const remotes = await lines(git, cwd, "remote");
    tracking = `refs/remotes/${remotes.includes("origin") ? "origin" : remotes[0]}/${name}`;
  }
  const existing = [`refs/heads/${name}`, tracking].filter((ref) => refs.has(ref));
  const oids = [...new Set(existing.map((ref) => refs.get(ref)!.oid))];
  return { name: oids.length ? name : "", oids, refs: existing, local: !!local };
}

/**
 * Whether each linked worktree's branch is merged into the target or its remote-tracking branch, and how many
 * uncommitted files the worktree has.
 */
export async function readWorktreeStatuses(git: Runner, root: string): Promise<WorktreeStatusReport> {
  const [main, ...linked] = parseWorktreeList((await git.execGit(root, ["worktree", "list", "--porcelain"])).stdout);
  const refs = await readRefs(git, root);
  const target = await pickTarget(git, root, refs, main?.branch ?? "");
  const { name: targetBranch, oids: targets, refs: targetRefs, local: hasLocal } = target;
  const batch = targets.length ? await batchCounts(git, root, targets) : new Map<string, Counts[]>();

  const rows: WorktreeStatus[] = [];
  let next = 0;
  const worker = async () => {
    while (next < linked.length) {
      const index = next++;
      const { path, branch, head, bare, prunable } = linked[index];
      const ref = `refs/heads/${branch}`;
      const local = branch ? refs.get(ref) : undefined;
      const oid = local?.oid;
      const onTarget = !!targetBranch && branch === targetBranch;
      const row: WorktreeStatus = {
        path,
        branch,
        head: oid ?? head,
        state: "unknown",
        ahead: 0,
        behind: 0,
        lastCommitAt: local?.committedAt ?? null,
        dirtyCount: null,
        fastForward: false,
        ...(onTarget ? { reason: "target" } : branch ? {} : { reason: "detached" }),
      };
      rows[index] = row;
      if (oid && targets.length && !onTarget) {
        try {
          const counts =
            batch.get(ref) ?? (await Promise.all(targets.map((target) => revListCounts(git, root, target, oid))));
          Object.assign(row, await classify(git, root, ref, oid, targets, targetRefs, counts, hasLocal));
        } catch {
          // The row stays "unknown"; execGit has logged the failed command.
        }
      }
      if (!bare && !prunable) row.dirtyCount = await readDirtyCount(git, path);
    }
  };
  const [mainDirtyCount] = await Promise.all([
    main && !main.bare ? readDirtyCount(git, main.path) : null,
    ...Array.from({ length: ROW_CONCURRENCY }, worker),
  ]);
  return { targetBranch, mainDirtyCount, rows };
}
