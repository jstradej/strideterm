import { markRaw } from "vue";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type GitSnapshot = Record<string, any>;

export const newGitIdempotencyKey = (): string => crypto.randomUUID();

export interface PendingGitAction {
  type: string;
  baseBranch: string;
  stashDirty?: boolean;
  /** Fetch the remote before running the action so the base ref is current. */
  fetchFirst?: boolean;
  message?: string;
  severity?: string;
  isDestructive?: boolean;
  snapshotHash?: string;
  // Destructive action fields
  action?: string;
  title?: string;
  body?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload?: Record<string, any>;
}

export interface ConflictFileEntry {
  path: string;
  conflictType: string;
  stages: number[];
  binary: boolean;
  resolved: boolean;
}

export interface ConflictDialogState {
  open: boolean;
  workspaceId: string;
  rootPath: string;
  /** All files (pending + resolved) — merged across loads so resolved files stay visible */
  conflicts: ConflictFileEntry[];
  loading: boolean;
  error: string;
}

export interface GitUiState {
  busyAction?: string;
  historyRefreshToken?: number;
  /** Human-readable label for the action currently running (e.g. "Fetching origin/develop…").
   *  Drives the spinner banner; updated mid-run for multi-phase actions like fetch→rebase. */
  busyPhase?: string;
  /** Live git output streamed while a push/force-push runs (incl. pre-push hook).
   *  Shown under the spinner so a slow/blocking hook isn't an opaque wait. Reset
   *  at the start of each push; the completed output ends up in lastResult.rawOutput. */
  pushProgress?: string;
  lastResult?: {
    ok: boolean;
    summary: string;
    warnings: unknown[];
    conflicts: unknown[];
    rawOutput: string;
    operationState: unknown;
    classification?: "blocked" | "cancelled" | "partial" | "failed" | "interrupted";
    at: string;
  } | null;
  /** A synchronous index/commit request lost its response; refresh this root before retrying it. */
  uncertainWrites?: Record<string, { rootPath: string; action: string }>;
  conflictDialog?: ConflictDialogState | null;
  selectedDiff?: { path: string; scope: string } | null;
  diffPreview?: unknown;
  pendingAction?: PendingGitAction | null;
  snapshotHash?: string;
  activeRootPath?: string;
  selectedCommit?: string;
  commitDiffPreview?: unknown;
  activeTab?: string;
  /** New Git layout selection, deliberately separate from legacy tab ids. */
  activeGitView?: "history" | "changes" | "review";
  /** Reuse an accepted-operation key if its start response was lost; keyed by action inputs and root. */
  pendingLongOperationKeys?: Record<string, string>;
  stagedCommitMessages?: Record<string, string>;
  classicCommitMessages?: Record<string, string>;
  classicSelectedPaths?: Record<string, string[]>;
  tags?: unknown[];
  tagsLoading?: boolean;
  tagsError?: string;
  remoteBranches?: unknown[];
  /** GitLab: the projects a merge request can target (this project and, for a fork, its upstream). */
  remoteTargetProjects?: { id: string; label: string }[];
  remoteBranchesLoading?: boolean;
  remoteBranchesError?: string;
  branchesLoading?: boolean;
  branchesError?: string;
  branchList?: {
    current: string;
    upstream: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    local: any[];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    remotes: any[];
    defaultBranch: string;
    defaultRemote: string;
  };
  graphLoading?: boolean;
  graphLoadingMore?: boolean;
  graphInflightKey?: string;
  graphRequestId?: number;
  graphError?: string;
  graph?: {
    head: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    commits: any[];
    refs: Record<string, string>;
  };
  overrideBaseBranch?: string;
  baseComparison?: {
    baseBranch: string;
    aheadCount: number;
    behindCount: number;
    ok: boolean;
    error?: string;
  } | null;
  baseComparisonLoading?: boolean;
  activeReviewTab?: string;
  commentFilter?: string;
  commentSort?: string;
  commentSortDir?: string;
  commentSearch?: string;
  agentSubTab?: string;
  reviewSelectedFile?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  reviewFileDiffPreview?: Record<string, any>;
  [key: string]: unknown;
}

export interface ConfirmParams {
  action: string;
  severity?: string;
  title: string;
  body?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload?: Record<string, any>;
}

export function buildConfirmMessage({
  type,
  snapshot,
  baseBranch,
  fetchFirst,
}: {
  type: string;
  snapshot: GitSnapshot | null;
  baseBranch?: string;
  fetchFirst?: boolean;
}): string {
  const target = baseBranch || snapshot?.baseBranch || "base";
  const branch = snapshot?.branch || "current branch";

  // The FIRST line becomes the dialog <h2> title — keep it short so it renders
  // as a normal heading, not a giant wall of text. Everything after explains,
  // in plain language, exactly what the action will do (the body renders at
  // normal size). GitPane splits line[0] as the title and the rest as the body.
  // Branch/ref names are wrapped in `backticks` — ConfirmDialog renders those
  // spans as monospace chips so the refs stand out from the prose.
  let title = "";
  const body: string[] = [];

  if (type === "merge") {
    title = `Merge \`${target}\` into your branch?`;
    body.push(
      `Brings new commits from \`${target}\` into \`${branch}\` and adds a merge commit. Your existing commit history is kept.`,
    );
  } else if (type === "rebase") {
    title = `Rebase onto \`${target}\`?`;
    body.push(
      `Re-applies your \`${branch}\` commits on top of the latest \`${target}\`. The file contents are preserved, but commit hashes change — if you already pushed, the next push needs a force-push.`,
    );
  } else if (type === "merge-into-base") {
    title = `Merge \`${branch}\` into \`${target}\`?`;
    body.push(`Runs git merge in the \`${target}\` worktree, bringing your \`${branch}\` commits into \`${target}\`.`);
  } else if (type === "abort") {
    title = "Abort the current Git operation?";
    body.push("Stops the in-progress operation and restores the working tree to the state before it started.");
  }

  if (fetchFirst && (type === "merge" || type === "rebase")) {
    body.push(
      `First fetches the latest \`${target}\` from the remote, so you integrate current work and not a stale copy.`,
    );
  }
  if (snapshot?.dirty && type !== "abort") {
    body.push("You have uncommitted changes — they will be stashed before the action and restored afterwards.");
  }
  if (snapshot?.upstream && type !== "abort") {
    body.push(`Upstream: \`${snapshot.upstream}\`.`);
  }

  return [title, ...body].join("\n");
}

// Backstop so a git IPC that never settles (hung `git fetch` waiting on a
// credential prompt, dead/wedged backend) can't pin `busyAction` forever and
// permanently disable the git controls. On timeout the action rejects, the
// banner explains it, and `finally` clears the busy flag so the UI recovers on
// its own. Refresh is still the instant manual escape hatch.
export const GIT_ACTION_TIMEOUT_MS = 120_000;

// Cap on retained live push output (chars). Keeps the tail — where a failing
// pre-push hook's error summary lands — and prevents a chatty hook from growing
// the per-workspace buffer without bound.
export const PUSH_PROGRESS_MAX = 100_000;

// A review Git step includes the user's decision in the proposal dialog and a
// push that may run for minutes; the runtime's operation and the operation wait
// own their own limits, so the generic backstop must not cut either short.
export const REVIEW_GIT_STEP_OPTS = { timeoutMs: 0, requireRefreshBeforeRetry: true };

// Fetch-first merge/rebase waits for the generic operation to finish, so the
// short renderer IPC backstop must not discard that accepted operation.
export const GIT_OPERATION_WAIT_OPTS = { timeoutMs: 0 };

export function withGitTimeout<T>(promise: Promise<T>, ms: number, action: string): Promise<T> {
  if (!ms || ms <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `Git "${action}" did not respond within ${Math.round(ms / 1000)}s. ` +
            `It may be waiting on credentials or a stalled network. Press Refresh to recover.`,
        ),
      );
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// Human label shown in the spinner banner while an action runs. Multi-phase
// actions (rebase/merge with fetch-first) override this via setBusyPhase.
export function defaultBusyLabel(action: string): string {
  const map: Record<string, string> = {
    fetch: "Fetching from remote…",
    pull: "Pulling…",
    push: "Pushing…",
    "force-push": "Force-pushing…",
    rebase: "Rebasing…",
    merge: "Merging…",
    "merge-into-base": "Merging into base…",
    refresh: "Refreshing…",
    checkout: "Switching branch…",
    "create-branch": "Creating branch…",
    "cherry-pick": "Cherry-picking…",
    squash: "Squashing commits…",
    commit: "Committing…",
    "stash-pop": "Restoring stash…",
    abort: "Aborting operation…",
    "remove-worktree": "Removing worktree…",
  };
  return map[action] || "Working…";
}

// Identity hash for the auto-dismiss-stale-confirm guard (UC-12). Only include
// fields whose change actually invalidates a queued rebase/merge/abort confirm:
// an operation now in progress (can't start another) or a changed dirty state
// (alters stash behaviour). The ahead/behind and compareWithBase counts are
// deliberately EXCLUDED — they flap on every background fetch and every time
// base auto-detection re-resolves, and dismissStalePending runs on every
// snapshot poll. Hashing them meant a poll landing right after the click wiped
// the just-opened confirm, so the dialog never appeared ("press button, nothing
// happens"). Those counts changing never makes the action unsafe (at worst it's
// a no-op the backend handles), so they don't belong in the staleness check.
export function computeSnapshotHash(snapshot: GitSnapshot | null): string {
  if (!snapshot) return "";
  return [snapshot.operationState?.kind, snapshot.dirtyCount].join("|");
}

// Shared by gitSelectCommit/gitSelectDiff/reviewSelectFileDiff: show an
// optimistic "Loading…" placeholder immediately, then replace it with either
// the real result or an error-shaped fallback carrying the same identity
// fields (hash / path / scope) so the viewer can keep rendering something
// sensible while (or if) the fetch fails.
export async function loadDiffPreview(
  ui: GitUiState,
  requestId: number,
  field: "diffPreview" | "commitDiffPreview" | "reviewFileDiffPreview",
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  identity: Record<string, any>,
  loadingSummary: string,
  errorFallback: string,
  isCurrent: () => boolean,
  fetch: () => Promise<unknown>,
): Promise<void> {
  ui[field] = markGitReadPayload({ ok: true, ...identity, diff: "", summary: loadingSummary });
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = (await fetch()) as any;
    if (isCurrent()) ui[field] = markGitReadPayload(result);
  } catch (error) {
    if (isCurrent())
      ui[field] = markGitReadPayload({
        ok: false,
        ...identity,
        diff: "",
        summary: (error as Error)?.message || errorFallback,
      });
  }
}

// Large Git read payloads are immutable and replaced as a whole, so keep them
// out of Vue's deep proxy conversion while the containing UI state stays reactive.
export function markGitReadPayload<T>(value: T): T {
  return value && typeof value === "object" ? (markRaw(value as object) as T) : value;
}

export function buildDestructiveConfirm({
  action,
  severity,
  title,
  body,
  confirmLabel,
  cancelLabel,
  payload,
}: ConfirmParams): PendingGitAction {
  return {
    action,
    severity: severity || "info",
    title,
    body: body || "",
    confirmLabel: confirmLabel || "Confirm",
    cancelLabel: cancelLabel || "Cancel",
    payload: payload || {},
    isDestructive: true,
    type: "",
    baseBranch: "",
  };
}

// --- Branch list & graph (Branches sub-tab) ---

// Skip a refetch when the same workspace+rootPath was hit recently and the
// caller didn't explicitly ask for fresh data. Mutations (checkout, merge,
// etc.) pass force=true so they always re-read.
export const FRESH_TTL_MS = 15_000;
