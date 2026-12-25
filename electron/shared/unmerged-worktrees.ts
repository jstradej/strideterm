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
}

export interface UnmergedWorktreesResult {
  rows: UnmergedWorktree[];
  /** When `rows` were read; null when no check has finished yet. */
  checkedAt: number | null;
  /** A check is still running: `rows` are the previous result, ask again shortly. */
  pending: boolean;
  /** Checkouts and repositories that could not be read, so an empty list is not mistaken for "all merged". */
  failed: number;
}
