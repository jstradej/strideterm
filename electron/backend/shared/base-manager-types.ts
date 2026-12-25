import type { execFileText as defaultExecFileText } from "../process-utils.js";
import type { CredentialStore } from "./credential-store.js";
import type { AutomationPrReference } from "../automations/automation-pr-closure.js";
import type { ReviewInfo, ReviewSourceRepository, WorkspaceState } from "../../shared/types/state.js";
import type { ReviewGitResult } from "../review-git/types.js";

export interface PrSummaryItem {
  prKey?: string;
  lastRemoteActivityAt?: string | null;
  reviewWorkspaceId?: string;
  hasAttention?: boolean;
  attentionReason?: string;
  newCommentsCount?: number;
  [key: string]: unknown;
}

export interface SnapshotConnection {
  id: string;
  tokenRef?: string;
  login?: string;
  [key: string]: unknown;
}

/** Minimal shape the review Git operations need — both AzureDevOpsManager's
 * `ReviewWorkspace` and GitHubManager's `SyncWorkspace` satisfy this structurally. */
export interface ReviewWorkspaceRef {
  id: string;
  cwd?: string;
  profileId?: string;
  review?: {
    provider?: string;
    prKey?: string;
    connectionId?: string;
    repository?: { remoteUrl?: string } | null;
    sourceRepository?: ReviewSourceRepository | null;
    sourceBaselineSha?: string;
    pullRequest?: {
      id?: string | number;
      number?: string | number;
      sourceRefName?: string;
      targetRefName?: string;
    } | null;
    /** "author" when the user owns the PR (a promoted quickfix workspace). */
    role?: string;
    checkout?: { mode?: string; rootPath?: string; cacheRepoPath?: string } | null;
  };
  /** Set while a quickfix workspace has no pull request yet. */
  quickfix?: {
    connectionId?: string;
    repositoryId?: string;
    repositoryName?: string;
    remoteUrl?: string;
    baseBranch?: string;
    branchName?: string;
    sourceBaselineSha?: string;
  } | null;
}

/** Outcome of `syncReviewWorkspace` — the shared review Git preflight result. */
export type ReviewWorkspaceSyncResult = ReviewGitResult;
export type ReviewWorkspaceSyncStatus = ReviewGitResult["status"];

/** Persists review-metadata patches (baseline, lazily captured source identity) into app state. */
export interface ReviewWorkspaceMetadataStore {
  updateReview(
    workspaceId: string,
    patch: {
      sourceBaselineSha?: string;
      sourceRepository?: ReviewSourceRepository;
      /** The source identity the caller inspected; the write is refused when the stored review no longer matches it. */
      expectedIdentityKey?: string;
    },
  ): Promise<void>;
}

export interface ProviderSnapshot {
  connections: SnapshotConnection[];
  inbox: {
    needsMyReview: PrSummaryItem[];
    myPullRequests: PrSummaryItem[];
    recentlyUpdated: PrSummaryItem[];
    needsAttention: PrSummaryItem[];
  };
  trackedPullRequests: Record<string, Record<string, unknown>>;
  pullRequests: Record<string, PrSummaryItem>;
  reviewActivity: unknown[];
  sync: {
    running: boolean;
    lastStartedAt: string | null;
    lastCompletedAt: string | null;
  };
  [key: string]: unknown;
}

export interface ReviewStore {
  upsertTrackedPullRequest(
    prKey: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    data: any,
  ): Promise<void>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getState(): { connections?: Record<string, any>; trackedPullRequests?: Record<string, Record<string, unknown>> };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getTrackedPullRequest(prKey: string): Record<string, any> | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  upsertConnectionState(connectionId: string, data: any): Promise<unknown>;
}

export interface ReviewBridgeStore {
  markPullRequestSeen?(prKey: string, lastSeenActivityAt: string): Promise<void>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  syncPullRequest?(summary: any): Promise<void>;
}

export interface SyncConnectionRef {
  id: string;
  tokenRef?: string;
  enabled?: boolean;
  [key: string]: unknown;
}

export interface SyncOptions {
  connections?: SyncConnectionRef[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  workspaces?: any[];
  gitSnapshots?: Record<string, unknown>;
  activeProfileId?: string;
}

export interface SyncConnectionCtx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  workspaces: any[];
  gitSnapshots: Record<string, unknown>;
  activeProfileId: string;
  seedingConnection: boolean;
  visibleSummaries: PrSummaryItem[];
  trackedPullRequests: Record<string, Record<string, unknown>>;
  detailMap: Record<string, PrSummaryItem>;
  newActivityEvents: import("./review-activity.js").ReviewActivityEvent[];
  connectionSnapshot?: ConnectionSnapshotLike;
}

export interface ConnectionSnapshotLike {
  status?: string;
  lastError?: string | null;
  lastSyncAt?: string | null;
  lastSuccessAt?: string | null;
  [key: string]: unknown;
}

export interface SyncHooks {
  isCurrent?: () => boolean;
  keepReviewActivity?: (event: unknown, fresh: boolean) => boolean;
  keepPullRequestSummary?: (key: string) => boolean;
  keepPullRequestDetail?: (key: string, detail: PrSummaryItem) => boolean;
  persistTrackedPullRequest?: (key: string, patch: Record<string, unknown>) => Promise<boolean>;
  connectionStatePatch?: (connection: SyncConnectionRef) => Record<string, unknown>;
  wantsAutomationClosure?: (reference: AutomationPrReference) => boolean;
  onAutomationClosure?: (event: import("../../shared/automation-events.js").AutomationEvent) => Promise<void>;
  /** Provider-specific connection snapshot shape (azure-devops-utils.ts /
   *  github-utils.ts each have their own createConnectionSnapshot). */
  createConnectionSnapshot(
    connection: SyncConnectionRef,
    persistedState: Record<string, unknown>,
  ): ConnectionSnapshotLike;
  /** Walk this connection's PRs (project/repo/PR nested loop for Azure, 2
   *  search queries for GitHub — the one part of sync() that's genuinely
   *  provider-specific), pushing/setting into ctx's shared accumulators. */
  /**
   * Resolves `{ skipped: true }` when the cycle deliberately did nothing (e.g. rate limited): the connection then keeps
   * its previous status, error and last-success stamp instead of being reported as a healthy poll.
   */
  fetchConnectionPrs(
    connection: SyncConnectionRef,
    token: string,
    ctx: SyncConnectionCtx,
  ): Promise<void | { skipped: true }>;
  /** True once `existing` already reflects a terminal PR state (Azure:
   *  status !== "active"; GitHub: state !== "open") — skips the re-fetch. */
  isPrResolved(existing: PrSummaryItem | undefined): boolean;
  /**
   * Given a workspace whose tracked PR fell out of the active poll, fetch its
   * current state and return the updated detailMap entry — resolved (still
   * open, new data) or terminal (confirmed gone via 404/410). Return
   * null/undefined to leave detailMap untouched: a transient fetch failure
   * that should retry on the next poll instead of mislabeling an active PR.
   * The hook owns its own try/catch and status-code parsing since the
   * terminal-state field shape and log wording differ per provider.
   */
  resolveStalePr(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ws: any,
    existing: PrSummaryItem | undefined,
    conn: SyncConnectionRef,
    token: string,
  ): Promise<PrSummaryItem | null | undefined>;
}

export interface OpenReviewWorkspaceOptions {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  state: { workspaces: any[]; windowSlots?: Array<{ profileId?: string }>; tabTemplates?: unknown[] };
  prKey: string;
  workspaceId?: string;
  /** Profile of the window that initiated the action — used as defensive
   *  fallback when the connection has no profileId (legacy/pre-migration). */
  callerProfileId?: string;
  /** Skip the author's branch-matching workspace and build a managed review
   *  checkout instead. Set by the row's separate "Review" button — see the
   *  fallback in openReviewWorkspaceCore for why it needs saying explicitly. */
  forceReview?: boolean;
  /** Always create a fresh managed checkout, never reuse/link an existing workspace. */
  isolated?: boolean;
}

export interface OpenReviewWorkspaceHooks {
  /** Fetch (and cache) the full PR detail summary for `prKey`. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ensurePullRequestDetail(prKey: string, opts: { workspaces: any[] }): Promise<any>;
  /** Create (or reuse) the managed-worktree checkout for a brand-new review workspace. */
  prepareManagedReviewCheckout(opts: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    summary: any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    connection: any;
    token: string;
    reviewRoot: string;
    isolatedId?: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }): Promise<{ mode: string; rootPath: string; cacheRepoPath: string; [key: string]: any }>;
  /** Provider-specific `review` metadata shape (Azure: project/orgUrl; GitHub: hostUrl). */
  buildReviewMetadata(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    summary: any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    checkout: any,
    extra: { parentWorkspaceId?: string; previousReview?: Partial<ReviewInfo> | null },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): any;
  /** "<repo> PR #<id>" — used for both the workspace name and its notes string. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  formatPrLabel(summary: any): string;
  /** Provider-specific lookup: find the workspace already tracking this PR, if any. */
  findWorkspaceForPullRequest(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    workspaces: any[],
    prKey: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): any;
}

export interface OpenQuickFixWorkspaceOptions {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  state: { workspaces: any[]; tabTemplates?: unknown[] };
  connectionId: string;
  baseBranch: string;
  newBranchName: string;
  /** Profile of the window that initiated the action. Refusing on mismatch
   *  keeps a remote/mobile client on profile B from spawning a profile-A
   *  quickfix workspace on disk. */
  callerProfileId?: string;
  /** Provider-specific extra identity fields (Azure: projectName/repositoryId/
   *  repositoryName; GitHub: owner/repo) — opaque to the shared skeleton,
   *  threaded through to the hooks below. */
  [key: string]: unknown;
}

export interface OpenQuickFixWorkspaceHooks {
  /** Create (or reuse) the quickfix worktree checkout on disk. */
  prepareQuickFixCheckout(opts: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    connection: any;
    token: string;
    reviewRoot: string;
    baseBranch: string;
    newBranchName: string;
    options: OpenQuickFixWorkspaceOptions;
  }): Promise<{ rootPath: string; cacheRepoPath: string }>;
  /** Provider-specific `review` + `quickfix` metadata objects for the new workspace. */
  buildQuickFixMetadata(opts: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    connection: any;
    checkout: { rootPath: string; cacheRepoPath: string };
    parentWorkspaceId: string;
    options: OpenQuickFixWorkspaceOptions;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }): { review: Record<string, any>; quickfix: Record<string, any>; giteaIssue?: WorkspaceState["giteaIssue"] };
}

export interface AuditLogStore {
  logEntry(entry: Record<string, unknown>): void | boolean;
  /** Intent-first rows for review Git mutations; a store without them cannot audit those. */
  insertEntry?(entry: Record<string, unknown>): number | null;
  finishEntry?(
    id: number,
    outcome: {
      success: boolean;
      errorMessage?: string | null;
      durationMs?: number | null;
      summary?: string;
      details?: Record<string, unknown>;
    },
  ): boolean;
}

export type ApiFactory = (
  fetchImpl: typeof globalThis.fetch,
  opts: { auditLogger: (raw: any) => void }, // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: audit log entry shape is open-ended
) => Record<string, unknown>;

export interface BaseProviderManagerOptions {
  credentialStore: CredentialStore;
  reviewStore: ReviewStore;
  reviewBridgeStore?: ReviewBridgeStore | null;
  auditLogStore?: AuditLogStore | null;
  fetchImpl?: typeof globalThis.fetch;
  execFileTextImpl?: typeof defaultExecFileText;
  // Returns the `git --version` text; separate from execFileTextImpl so probing the version
  // does not show up as one of the git calls a test is counting.
  gitVersionImpl?: () => Promise<string>;
  now?: () => number;
  onReviewActivity?: (
    events: readonly import("./review-activity.js").ReviewActivityEvent[],
    detectedAt: string,
  ) => void;
  createApi: ApiFactory;
}

export interface RunGitOptions {
  login?: string;
  token?: string;
  /** Remote(s) the command talks to: the token is then sent to those origins only. */
  authUrl?: string | readonly string[];
}

export interface PanelTemplate {
  id?: string;
  title?: string;
  command?: string;
  shell?: boolean;
  startup?: string;
  launch?: { file?: string; args?: string[] } | null;
}
