export type WorktreeState = "merged" | "empty" | "integrated" | "unmerged" | "unknown";

export interface WorktreeStatus {
  path: string;
  branch: string;
  head: string;
  state: WorktreeState;
  ahead: number;
  behind: number;
  /** Time of the branch's last commit; null without a branch. */
  lastCommitAt: number | null;
  /** Uncommitted files, counted as the Git snapshot counts them; null when not read. */
  dirtyCount: number | null;
  /** Merged, and into the local target rather than only its remote-tracking branch. Absent on an older host. */
  inLocalTarget?: boolean;
  /** Unmerged and the local target is an ancestor, so the target can be fast-forwarded to it. */
  fastForward: boolean;
  /**
   * Why the state is "unknown", when that is known. "target": the worktree is on the target branch. "undone": no commit
   * made on the branch is in the target. "no-own-commits": the branch brought only commits made elsewhere.
   */
  reason?: "detached" | "no-history" | "target" | "undone" | "no-own-commits";
}

export interface WorktreeStatusReport {
  targetBranch: string;
  /** Uncommitted files in the main checkout, which has no row; null when not read. */
  mainDirtyCount: number | null;
  rows: WorktreeStatus[];
}
