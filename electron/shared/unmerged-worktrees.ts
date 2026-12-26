import type { WorktreeState } from "./worktree-status.js";

/** One checkout whose work is not in the repository's default branch yet. */
export interface UnmergedWorktree {
  /** Stable across reads, so a list can key on it. Not a path. */
  id: string;
  /** The profile's workspace opened in this checkout; empty when the checkout has none. */
  workspaceId: string;
  /** The profile's workspace the repository was found through: what a row without its own workspace opens. */
  ownerWorkspaceId: string;
  /** Folder name of the repository's main checkout. */
  repository: string;
  branch: string;
  /** The default branch the work is compared with, without a remote prefix. */
  baseBranch: string;
  /** Commits in neither the local nor the remote default branch; 0 when only uncommitted changes remain. */
  commits: number;
  dirtyCount: number;
  lastActivityMs: number | null;
  /** Subjects of at most 5 of the commits counted in `commits`, newest first. Absent on an older host. */
  latestCommits?: string[];
}

/** Where the branch checked out in a workspace's directory stands, merged ones included. */
export interface WorktreeBranchStatus {
  workspaceId: string;
  branch: string;
  baseBranch: string;
  /** As in Git > Worktrees. */
  state: WorktreeState;
  /** As `UnmergedWorktree.commits`; 0 once the work is in the default branch. */
  commits: number;
  dirtyCount: number;
  /** A linked worktree, not the repository's main checkout. */
  linked: boolean;
}

export interface UnmergedWorktreesResult {
  rows: UnmergedWorktree[];
  /** One per workspace whose checkout was read; absent until a check has finished and on an older host. */
  statuses?: WorktreeBranchStatus[];
  /** When `rows` were read; null when no check has finished yet. */
  checkedAt: number | null;
  /** A check is still running: `rows` are the previous result, ask again shortly. */
  pending: boolean;
  /** Checkouts and repositories that could not be read, so an empty list is not mistaken for "all merged". */
  failed: number;
}
