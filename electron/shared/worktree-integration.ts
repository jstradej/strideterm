export interface WorktreeRow {
  branch: string;
  head: string;
  path: string;
  files: string[];
  overlap: string[];
  ahead: number;
  behind: number;
  blocked: string;
  merged: boolean;
}

export interface WorktreePlan {
  targetBranch: string;
  targetHead: string;
  targetPath: string;
  targetBlocked: string;
  rows: WorktreeRow[];
}

export interface TaskGitResult {
  baselineHead: string;
  verifiedHead: string;
  currentHead: string;
  dirty: boolean;
  files: { path: string; status: string }[];
  diff: string;
  truncated: boolean;
  error?: string;
}
