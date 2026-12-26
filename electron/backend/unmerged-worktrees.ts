import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isProviderInboxKind } from "../shared/review-providers.js";
import type { AppState, WorkspaceState } from "../shared/types/state.js";
import type { UnmergedWorktree, UnmergedWorktreesResult, WorktreeBranchStatus } from "../shared/unmerged-worktrees.js";
import { errorMessage } from "../shared/error-message.js";
import type { GitManager } from "./git-manager.js";
import { checkouts, repository, type Checkout } from "./worktree-integration.js";
import { cleanupPathKey } from "./worktree-cleanup.js";
import { containedState, findIntegration, NO_FETCH, pickTarget, readRefs } from "./worktree-status.js";
import { getLogger } from "./logger.js";

const log = getLogger("git");

/** Shorter than the mobile relay's 30 s response limit; a slower check answers `pending`. */
const WAIT_MS = 6_000;
const REUSE_MS = 30_000;
const CONCURRENCY = 4;
const LATEST_COMMITS = 5;
const SUBJECT_LIMIT = 200;

interface Dependencies {
  git: Pick<GitManager, "execGit" | "getWorktreeLastActivity" | "gitReadPriority">;
  getState: () => AppState;
  resolveProfileId: (_windowId: string | undefined) => string | null;
  now?: () => number;
  waitMs?: number;
  reuseMs?: number;
}

interface Found {
  row: UnmergedWorktree;
  /** Every workspace that could open the row, best first: one may be gone by the time the row is returned. */
  owners: string[];
  own: string[];
  /** Workspaces whose directory is in this checkout, which the row's status describes. */
  inside: string[];
  status: Omit<WorktreeBranchStatus, "workspaceId">;
}
interface Snapshot {
  found: Found[];
  failed: number;
  checkedAt: number;
}
interface Placed {
  workspace: WorkspaceState;
  /** Checkout the directory lies in, and whether it is that checkout's root. */
  key: string;
  atRoot: boolean;
}
interface Repo {
  common: string;
  dir: string;
  sources: Placed[];
}
interface Candidate {
  repo: Repo;
  targets: string[];
  targetRefs: string[];
  baseBranch: string;
  entry: Checkout;
  own: string[];
  inside: string[];
  owners: string[];
}

const profileOf = (workspace: WorkspaceState) => workspace.profileId || "default";
/** Kinds with no checkout of their own to open. */
const openable = (workspace: WorkspaceState) =>
  workspace.kind !== "group" && workspace.kind !== "automation" && !isProviderInboxKind(workspace.kind);

async function mapLimit<T>(items: T[], task: (_item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (next < items.length) await task(items[next++]);
    }),
  );
}

/** The nearest directory holding `.git`, which is where Git would place `dir`; null outside a checkout. */
async function toplevelOf(dir: string): Promise<string | null> {
  for (let current = dir; ; current = path.dirname(current)) {
    if (
      await stat(path.join(current, ".git")).then(
        () => true,
        () => false,
      )
    )
      return current;
    if (path.dirname(current) === current) return null;
  }
}

async function pathKey(dir: string): Promise<string> {
  return cleanupPathKey(await realpath(dir).catch(() => dir));
}

function countStatus(status: string): number {
  const fields = status.split("\0");
  let count = 0;
  for (let index = 0; index < fields.length; index++) {
    if (!fields[index]) continue;
    count++;
    // With -z a rename or copy carries its source path as one more field.
    if (/[RC]/u.test(fields[index].slice(0, 2))) index++;
  }
  return count;
}

export function createUnmergedWorktrees({
  git,
  getState,
  resolveProfileId,
  now = Date.now,
  waitMs = WAIT_MS,
  reuseMs = REUSE_MS,
}: Dependencies) {
  const profiles = new Map<string, { last?: Snapshot; running?: Promise<Snapshot> }>();
  const run = async (cwd: string, ...args: string[]) => (await git.execGit(cwd, args)).stdout;
  async function place(workspaces: WorkspaceState[]): Promise<Array<Placed & { dir: string; inCheckout: boolean }>> {
    const placed: Array<Placed & { dir: string; inCheckout: boolean }> = [];
    for (const workspace of workspaces) {
      for (const dir of new Set([workspace.cwd, ...(workspace.gitRoots || [])].filter(Boolean))) {
        try {
          const real = await realpath(dir);
          const top = await toplevelOf(real);
          const key = cleanupPathKey(top || real);
          placed.push({ workspace, dir, key, atRoot: key === cleanupPathKey(real), inCheckout: !!top });
        } catch {
          // A missing directory is in no checkout.
        }
      }
    }
    return placed;
  }

  /** Commit subjects are the user's own text: they never reach a log, an error included. */
  async function subjects(cwd: string, range: string[], repository: string): Promise<string[] | undefined> {
    try {
      const { stdout } = await git.execGit(
        cwd,
        ["log", "--no-merges", "--no-show-signature", `--max-count=${LATEST_COMMITS}`, "--format=%s", ...range, "--"],
        NO_FETCH,
      );
      const found = stdout.split(/\r?\n/).filter(Boolean);
      return found.length ? found.map((subject) => subject.slice(0, SUBJECT_LIMIT)) : undefined;
    } catch {
      // A failed Git error carries its output, so it is not logged either.
      log.debug("Unmerged worktree commit subjects unavailable", { repository });
      return undefined;
    }
  }

  async function check(profileId: string): Promise<Snapshot> {
    let failed = 0;
    const fail = (repo: string, error: unknown) => {
      failed++;
      log.warn("Unmerged worktree check failed", { repository: repo, err: errorMessage(error) });
    };
    const placed = await place([...getState().workspaces]);

    const repos = new Map<string, Repo>();
    const seen = new Map<string, Repo | null>();
    for (const item of placed) {
      const { workspace, dir } = item;
      if (profileOf(workspace) !== profileId || !openable(workspace) || workspace.review?.pullRequest) continue;
      let repo = seen.get(dir);
      if (repo === undefined) {
        repo = null;
        try {
          const common = await repository(git, dir);
          const id = cleanupPathKey(common);
          repo = repos.get(id) || { common, dir, sources: [] };
          repos.set(id, repo);
        } catch (error) {
          if (item.inCheckout) fail(path.basename(dir), error);
          else log.debug("Unmerged worktree check skipped a folder outside Git", { folder: path.basename(dir) });
        }
        seen.set(dir, repo);
      }
      repo?.sources.push(item);
    }

    const candidates: Candidate[] = [];
    await mapLimit([...repos.values()], async (repo) => {
      try {
        const entries = await checkouts(git, repo.dir, true);
        if (!entries.length) return;
        const mainKey = await pathKey(path.basename(repo.common) === ".git" ? path.dirname(repo.common) : repo.common);
        let mainBranch = "";
        for (const entry of entries) if ((await pathKey(entry.path)) === mainKey) mainBranch = entry.branch;
        const base = await pickTarget(git, repo.dir, await readRefs(git, repo.dir), mainBranch);
        if (!base.name) return;
        const reachedByNonReview = repo.sources.some((source) => !source.workspace.review);
        const rank = (source: Placed) => (source.workspace.review ? 2 : 0) + (source.key === mainKey ? 0 : 1);
        const owners = [...new Set([...repo.sources].sort((a, b) => rank(a) - rank(b)).map((s) => s.workspace.id))];
        for (const entry of entries) {
          if (entry.branch === base.name) continue;
          const key = await pathKey(entry.path);
          const here = placed.filter((item) => item.key === key);
          const mine = here.filter((item) => profileOf(item.workspace) === profileId);
          if (here.length ? !mine.length : !reachedByNonReview) continue;
          if (mine.some((item) => item.workspace.review?.pullRequest)) continue;
          const own = mine
            .filter((item) => openable(item.workspace))
            .sort((a, b) => Number(b.atRoot) - Number(a.atRoot))
            .map((item) => item.workspace.id);
          const inside = mine
            .filter((item) => openable(item.workspace) && item.dir === item.workspace.cwd)
            .map((item) => item.workspace.id);
          candidates.push({
            repo,
            targets: base.oids,
            targetRefs: base.refs,
            baseBranch: base.name,
            entry,
            owners,
            own: [...new Set(own)],
            inside,
          });
        }
      } catch (error) {
        fail(path.basename(repo.dir), error);
      }
    });

    const read: Found[] = [];
    await mapLimit(candidates, async ({ repo, targets, targetRefs, baseBranch, entry, owners, own, inside }) => {
      const { common } = repo;
      const name =
        path.basename(common) === ".git"
          ? path.basename(path.dirname(common))
          : path.basename(common).replace(/\.git$/u, "");
      try {
        let commits = Number((await run(entry.path, "rev-list", "--count", entry.head, "--not", ...targets)).trim());
        let state: WorktreeBranchStatus["state"];
        // The revisions whose commits `commits` counts.
        let range = [entry.head, "--not", ...targets];
        if (!commits && !entry.branch) {
          state = "unknown";
        } else if (!commits) {
          state = await containedState(
            git,
            entry.path,
            `refs/heads/${entry.branch}`,
            entry.head,
            targets,
            targetRefs,
          ).then(
            (found) => found.state,
            () => "unknown" as const,
          );
        } else {
          try {
            const found = await findIntegration(git, entry.path, targets, entry.head);
            state = "index" in found ? "integrated" : "unmerged";
            // As Git > Worktrees counts them: without merge commits and patches a target already has.
            if ("index" in found) commits = 0;
            else {
              const fewest = Math.min(...found.missing.filter(Boolean));
              if (fewest <= commits) {
                commits = fewest;
                const target = targets[found.missing.indexOf(fewest)];
                range = ["--cherry-pick", "--right-only", `${target}...${entry.head}`];
              }
            }
          } catch {
            state = "unknown";
          }
        }
        const dirtyCount = countStatus(
          await run(entry.path, "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=normal"),
        );
        const isMain = (await pathKey(path.join(entry.path, ".git"))) === cleanupPathKey(common);
        const lastActivityMs = (await git.getWorktreeLastActivity(entry.path, common, isMain)) || null;
        const id = createHash("sha256")
          .update(`${cleanupPathKey(common)}\0${entry.branch || cleanupPathKey(entry.path)}`)
          .digest("hex")
          .slice(0, 16);
        const latestCommits = commits ? await subjects(entry.path, range, name) : undefined;
        read.push({
          owners,
          own,
          // The sidebar describes a branch, and there is none here.
          inside: entry.branch ? inside : [],
          status: { branch: entry.branch, baseBranch, state, commits, dirtyCount, linked: !isMain },
          row: {
            id,
            workspaceId: own[0] || "",
            ownerWorkspaceId: owners[0],
            repository: name,
            branch: entry.branch || `detached ${entry.head.slice(0, 7)}`,
            baseBranch,
            commits,
            dirtyCount,
            lastActivityMs,
            ...(latestCommits ? { latestCommits } : {}),
          },
        });
      } catch (error) {
        fail(name, error);
      }
    });

    const found = read.sort(
      (a, b) =>
        (b.row.lastActivityMs ?? -1) - (a.row.lastActivityMs ?? -1) ||
        a.row.repository.localeCompare(b.row.repository) ||
        a.row.branch.localeCompare(b.row.branch),
    );
    return { found, failed, checkedAt: now() };
  }

  /** Rows were read a while ago: name only workspaces the profile still has. */
  function current(profileId: string, found: Found[]) {
    const owner = new Map(getState().workspaces.map((ws) => [ws.id, profileOf(ws)]));
    const mine = (id: string) => owner.get(id) === profileId;
    const statuses: WorktreeBranchStatus[] = found.flatMap(({ inside, status }) =>
      inside.filter(mine).map((workspaceId) => ({ workspaceId, ...status })),
    );
    const rows: UnmergedWorktree[] = found.flatMap(({ row, owners, own }) => {
      if (!row.commits && !row.dirtyCount) return [];
      const ownerWorkspaceId = owners.find(mine);
      const workspaceId = own.find(mine) || "";
      // A checkout whose workspace moved to another profile is that profile's now.
      if (!ownerWorkspaceId || (!workspaceId && own.some((id) => owner.has(id)))) return [];
      return [{ ...row, workspaceId, ownerWorkspaceId }];
    });
    return { rows, statuses };
  }

  async function read(windowId?: string): Promise<UnmergedWorktreesResult> {
    const profileId = resolveProfileId(windowId);
    if (!profileId) throw new Error("Missing workspace window.");
    const slot = profiles.get(profileId) || {};
    profiles.set(profileId, slot);
    let pending = false;
    if (slot.running || !slot.last || now() - slot.last.checkedAt >= reuseMs) {
      if (!slot.running) {
        // Background priority also bounds each Git process, so a hung one cannot keep the check pending forever.
        slot.running = git.gitReadPriority
          .run("background", () => check(profileId))
          .then((snapshot) => (slot.last = snapshot))
          .finally(() => (slot.running = undefined));
        slot.running.catch((error: unknown) => {
          log.warn("Unmerged worktree check failed", { err: errorMessage(error) });
        });
      }
      let timer: NodeJS.Timeout | undefined;
      pending = await Promise.race([
        slot.running.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), waitMs);
          timer.unref();
        }),
      ]).finally(() => clearTimeout(timer));
      if (resolveProfileId(windowId) !== profileId) throw new Error("The calling profile changed.");
    }
    const { rows, statuses } = current(profileId, slot.last?.found || []);
    return {
      rows,
      ...(slot.last ? { statuses } : {}),
      checkedAt: slot.last?.checkedAt ?? null,
      pending,
      failed: slot.last?.failed || 0,
    };
  }

  return { read };
}
