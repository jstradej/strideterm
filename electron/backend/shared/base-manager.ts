/// <reference types="node" />
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { mkdir, rm } from "node:fs/promises";
import { execFileText as defaultExecFileText } from "../process-utils.js";
import {
  clone,
  createEmptySnapshot,
  stripRefsPrefix,
  exists,
  shortPathKey,
  dedupePrSummaries,
  buildInboxViews,
  sanitizePathSegment,
  normalizeReviewRoot,
} from "./provider-utils.js";
import { appendReviewActivity, buildConnectionErrorEvent, shouldSeedConnection } from "./review-activity.js";
import {
  createGitConfigEnvProbe,
  authHeaderConfigKeys,
  connectionGitAuthScopes,
  encodeAuthHeader,
  gitAuthEnvironment,
  sanitizeGitEnvironment,
} from "./git-auth-utils.js";
import type { Logger } from "../logger.js";
import { getLogger } from "../logger.js";
import type { CredentialStore } from "./credential-store.js";
import {
  fullSourceRef,
  isFullSha,
  prePrSourceIdentityKey,
  reviewSourceIdentityKey,
  sameRemote,
  type RemoteIdentityOptions,
} from "../../shared/review-source-identity.js";
import { parseMergeTreeConflicts, type LocalMergeCheck } from "../../shared/review-merge-check.js";
import { errorMessage } from "../../shared/error-message.js";
import { cloneSandboxHostCommands } from "../../shared/sandbox.js";
import { reviewProviderInfo, type ReviewProviderId } from "../../shared/review-providers.js";
import {
  automationPrReference,
  automationPrTerminalEvent,
  parseAutomationPrReference,
  type AutomationPrReference,
} from "../automations/automation-pr-closure.js";
import type { ReviewInfo, ReviewSourceRepository, WorkspaceState } from "../../shared/types/state.js";
import { createReviewGitEngine, type ReviewGitEngine } from "../review-git/engine.js";
import { sharedReviewGitLocks, type ReviewGitLocks } from "../review-git/locks.js";
import { compareCommits } from "../review-git/inspect.js";
import type {
  ReviewGitConfirmation,
  ReviewGitRequester,
  ReviewGitResult,
  ReviewGitSubject,
} from "../review-git/types.js";

const cacheRepoInitializations = new Map<string, Promise<string>>();

/**
 * The automation event a provider's terminal PR raises, read from the registry's `terminalStates`
 * (Azure `status` completed/abandoned, GitHub and GitLab `state` merged/closed). `null` for an open,
 * unknown or locked state, so nothing unknown ever reads as terminal. GitHub reports a merge as
 * `state: "closed"` plus `mergedAt`, so a closed PR with a merge time is a merge.
 */
export function terminalPullRequestKind(
  provider: string,
  pr: { state?: string; status?: string; mergedAt?: string | null } | undefined,
): "pr-merged" | "pr-closed" | null {
  const info = reviewProviderInfo(provider);
  if (!info) return null;
  const state = String(pr?.[info.prStateField] || "").toLowerCase();
  // eslint-disable-next-line security/detect-object-injection -- keyed lookup into the registry's own table
  const kind = Object.hasOwn(info.terminalStates, state) ? info.terminalStates[state] : undefined;
  if (!kind) return null;
  return kind === "pr-closed" && pr?.mergedAt ? "pr-merged" : kind;
}

/**
 * The id of the review workspace a manager reports for a PR: the workspace the PR was synced from when that
 * workspace is a review of THIS manager's provider, otherwise the id already recorded.
 */
export function ownedReviewWorkspaceId(
  workspace: { id: string; review?: { provider?: string } | null } | null | undefined,
  provider: ReviewProviderId,
  recorded: string | undefined,
): string {
  return workspace?.review?.provider === provider ? workspace.id : recorded || "";
}

interface PrSummaryItem {
  prKey?: string;
  lastRemoteActivityAt?: string | null;
  reviewWorkspaceId?: string;
  hasAttention?: boolean;
  attentionReason?: string;
  newCommentsCount?: number;
  [key: string]: unknown;
}

interface SnapshotConnection {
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

/** Where a started review Git operation was requested from, for the audit row. */
export type { ReviewGitRequester, ReviewGitConfirmation };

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

interface ProviderSnapshot {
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

interface ReviewStore {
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

interface ReviewBridgeStore {
  markPullRequestSeen?(prKey: string, lastSeenActivityAt: string): Promise<void>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  syncPullRequest?(summary: any): Promise<void>;
}

interface SyncConnectionRef {
  id: string;
  tokenRef?: string;
  enabled?: boolean;
  [key: string]: unknown;
}

interface SyncOptions {
  connections?: SyncConnectionRef[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  workspaces?: any[];
  gitSnapshots?: Record<string, unknown>;
  activeProfileId?: string;
}

interface SyncConnectionCtx {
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

interface ConnectionSnapshotLike {
  status?: string;
  lastError?: string | null;
  lastSyncAt?: string | null;
  lastSuccessAt?: string | null;
  [key: string]: unknown;
}

interface SyncHooks {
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

interface OpenReviewWorkspaceOptions {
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

interface OpenReviewWorkspaceHooks {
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

interface OpenQuickFixWorkspaceOptions {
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

interface OpenQuickFixWorkspaceHooks {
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

interface AuditLogStore {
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

type ApiFactory = (
  fetchImpl: typeof globalThis.fetch,
  opts: { auditLogger: (raw: any) => void }, // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: audit log entry shape is open-ended
) => Record<string, unknown>;

interface BaseProviderManagerOptions {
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

interface RunGitOptions {
  login?: string;
  token?: string;
  /** Remote(s) the command talks to: the token is then sent to those origins only. */
  authUrl?: string | readonly string[];
}

interface PanelTemplate {
  id?: string;
  title?: string;
  command?: string;
  shell?: boolean;
  startup?: string;
  launch?: { file?: string; args?: string[] } | null;
}

/**
 * Shared base class for Azure DevOps and GitHub provider managers.
 * Contains identical methods that both managers share: snapshot management,
 * polling, audit context, PR seen/seed, git operations, and review workspace panels.
 *
 * Subclasses MUST implement:
 *   - `_logAudit(raw)` — provider-specific URL classification and field mapping
 *
 * Subclasses SHOULD set:
 *   - `this.providerLabel` — e.g. "azure-devops" or "github" (for log messages)
 *   - `this.defaultGitLogin` — default git auth login (e.g. "" for Azure, "x-access-token" for GitHub)
 *   - `this.reviewIcon` / `this.reviewColor` — review workspace badge (AZURE_REVIEW_ICON/COLOR, GITHUB_REVIEW_ICON/COLOR)
 *   - `this.parentWorkspaceKind` — workspace.kind that identifies "the provider's own workspace" (e.g. "azure", "github")
 *   - `this.providerDisplayName` — human-readable name for workspace notes (e.g. "Azure DevOps", "GitHub")
 *   - `this.getDefaultReviewRoot` — provider-specific default review root path function
 */
export class BaseProviderManager extends EventEmitter {
  credentialStore: CredentialStore;
  reviewStore: ReviewStore;
  reviewBridgeStore: ReviewBridgeStore | null;
  auditLogStore: AuditLogStore | null;
  fetchImpl: typeof globalThis.fetch;
  execFileText: typeof defaultExecFileText;
  // Memoized "git >= 2.31" (GIT_CONFIG_* support); see runGit.
  supportsGitConfigEnv: () => Promise<boolean>;
  now: () => number;
  onReviewActivity?: BaseProviderManagerOptions["onReviewActivity"];
  _auditConnectionId: string;
  _auditUserInitiated: boolean;
  api: Record<string, unknown>;
  snapshot: ProviderSnapshot;
  syncTimer: ReturnType<typeof setInterval> | null;
  _seededConnections: Set<string>;
  providerLabel: string;
  defaultGitLogin: string;
  connectionNotFoundMessage: string;
  syncErrorFallbackMessage: string;
  reviewIcon: string;
  reviewColor: string;
  parentWorkspaceKind: string;
  providerDisplayName: string;
  getDefaultReviewRoot: () => string;
  _log: Logger | null;
  reviewMetadataStore: ReviewWorkspaceMetadataStore | null = null;
  reviewGitLocks: ReviewGitLocks = sharedReviewGitLocks;
  reviewGitEngine: ReviewGitEngine | null = null;

  constructor({
    credentialStore,
    reviewStore,
    reviewBridgeStore = null,
    auditLogStore = null,
    fetchImpl = globalThis.fetch,
    execFileTextImpl = defaultExecFileText,
    gitVersionImpl = async () => (await defaultExecFileText("git", ["--version"])).stdout,
    now = () => Date.now(),
    onReviewActivity,
    createApi,
  }: BaseProviderManagerOptions) {
    super();
    this.credentialStore = credentialStore;
    this.reviewStore = reviewStore;
    this.reviewBridgeStore = reviewBridgeStore;
    this.auditLogStore = auditLogStore;
    this.fetchImpl = fetchImpl;
    this.execFileText = execFileTextImpl;
    this.supportsGitConfigEnv = createGitConfigEnvProbe(gitVersionImpl);
    this.now = now;
    this.onReviewActivity = onReviewActivity;

    this._auditConnectionId = "";
    this._auditUserInitiated = false;

    this.api = createApi(fetchImpl, { auditLogger: (raw) => this._logAudit(raw) });
    this.snapshot = createEmptySnapshot() as ProviderSnapshot;
    this.syncTimer = null;

    // Connections that have completed their first sync in this process.
    // Used by review-activity delta detection to suppress notifications
    // on startup (otherwise every existing PR would be announced as "new").
    this._seededConnections = new Set();

    this.providerLabel = "provider";
    this.defaultGitLogin = "";
    this.connectionNotFoundMessage = "Connection was not found.";
    this.syncErrorFallbackMessage = "Sync failed.";
    this.reviewIcon = "";
    this.reviewColor = "";
    this.parentWorkspaceKind = "";
    this.providerDisplayName = "";
    this.getDefaultReviewRoot = () => "";
    this._log = null;
  }

  // Subclasses must override this
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  _logAudit(_raw: any): void {}

  get log(): Logger {
    if (!this._log) this._log = getLogger(this.providerLabel);
    return this._log;
  }

  setAuditContext({
    connectionId = "",
    userInitiated = false,
  }: { connectionId?: string; userInitiated?: boolean } = {}): void {
    this._auditConnectionId = connectionId;
    this._auditUserInitiated = userInitiated;
  }

  getSnapshot(): ProviderSnapshot {
    return clone(this.snapshot);
  }

  emitUpdated(): void {
    this.emit("updated", this.getSnapshot());
  }

  setSnapshot(snapshot: ProviderSnapshot): void {
    this.snapshot = clone(snapshot);
    this.emitUpdated();
  }

  /**
   * Template-method skeleton shared by AzureDevOpsManager.sync / GitHubManager.sync:
   * reset-on-connections-changed, per-connection fetch + ok/error bookkeeping,
   * stale-PR resolution for workspaces that fell out of the active poll,
   * tracked-PR persistence, cross-connection dedup, and final snapshot build.
   * Each provider supplies the 4 genuinely-divergent pieces via `hooks`
   * (connection-snapshot shape, the PR-fetch walk itself, and stale-PR
   * resolution) — everything else here is the byte-identical part both
   * managers used to carry as their own ~250-line copy.
   */
  async syncCore(
    { connections = [], workspaces = [], gitSnapshots = {}, activeProfileId = "default" }: SyncOptions = {},
    hooks: SyncHooks,
  ): Promise<ProviderSnapshot> {
    const stale = () => hooks.isCurrent?.() === false;
    const reviewState = this.reviewStore.getState();
    const startedAt = new Date(this.now()).toISOString();
    // Immediately apply the new connections list so any intermediate broadcastState
    // (triggered by emitUpdated) reflects the correct profile-filtered connections.
    const connectionsChanged =
      JSON.stringify(connections.map((c) => c.id).sort()) !==
      JSON.stringify((this.snapshot.connections || []).map((c) => c.id).sort());

    this.snapshot = {
      ...(connectionsChanged ? (createEmptySnapshot() as ProviderSnapshot) : this.snapshot),
      // Rows of the same shape as the finished sync's: raw settings rows lack the defaults and the provider's extra
      // fields, so a client comparing them saw the connection change at the start and the end of every sync.
      connections: connections.map((connection) =>
        hooks.createConnectionSnapshot(connection, reviewState.connections?.[connection.id] || {}),
      ) as unknown as ProviderSnapshot["connections"],
      sync: {
        ...this.snapshot.sync,
        running: true,
        lastStartedAt: startedAt,
      },
    };
    this.emitUpdated();

    const connectionSnapshots: ConnectionSnapshotLike[] = [];
    const visibleSummaries: PrSummaryItem[] = [];
    const detailMap: Record<string, PrSummaryItem> = { ...this.snapshot.pullRequests };
    const trackedPullRequests: Record<string, Record<string, unknown>> = {};
    const newActivityEvents: import("./review-activity.js").ReviewActivityEvent[] = [];
    const successfulConnections = new Set<string>();

    for (const connection of connections.filter((entry) => entry.enabled !== false)) {
      if (stale()) return this.getSnapshot();
      this.setAuditContext({ connectionId: connection.id, userInitiated: false });
      const persistedState = reviewState.connections?.[connection.id] || {};
      const connectionSnapshot = hooks.createConnectionSnapshot(connection, persistedState);
      connectionSnapshots.push(connectionSnapshot);
      // Seed only a connection with no successful persisted poll. The in-memory
      // Set still prevents a second seed during this process, while a restart
      // can now detect PRs that arrived while the app was offline.
      const seedingConnection =
        shouldSeedConnection(this._seededConnections, connection.id) && !persistedState.lastSuccessAt;

      try {
        const token = this.credentialStore.getSecret(connection.tokenRef || "");
        if (!token) {
          throw new Error("PAT is missing.");
        }

        const outcome = await hooks.fetchConnectionPrs(connection, token, {
          workspaces,
          gitSnapshots,
          activeProfileId,
          seedingConnection,
          visibleSummaries,
          trackedPullRequests,
          detailMap,
          newActivityEvents,
          connectionSnapshot,
        });
        if (stale()) return this.getSnapshot();
        if (outcome && outcome.skipped) continue;
        this._seededConnections.add(connection.id);

        connectionSnapshot.status = "ok";
        connectionSnapshot.lastError = "";
        connectionSnapshot.lastSyncAt = new Date(this.now()).toISOString();
        connectionSnapshot.lastSuccessAt = connectionSnapshot.lastSyncAt;
        await this.reviewStore.upsertConnectionState(connection.id, {
          status: "ok",
          lastError: "",
          lastSyncAt: connectionSnapshot.lastSyncAt,
          lastSuccessAt: connectionSnapshot.lastSuccessAt,
          ...hooks.connectionStatePatch?.(connection),
        });
        successfulConnections.add(connection.id);
      } catch (error) {
        if (stale()) return this.getSnapshot();
        connectionSnapshot.status = "error";
        connectionSnapshot.lastError = (error as Error).message || this.syncErrorFallbackMessage;
        connectionSnapshot.lastSyncAt = new Date(this.now()).toISOString();
        await this.reviewStore.upsertConnectionState(connection.id, {
          status: "error",
          lastError: connectionSnapshot.lastError,
          lastSyncAt: connectionSnapshot.lastSyncAt,
          ...hooks.connectionStatePatch?.(connection),
        });
      }

      if (stale()) return this.getSnapshot();

      // Connection-level errors are surfaced once per transition: when status
      // flips into "error" OR when the error message changes. Silent on
      // startup if the error was already persisted from the previous session.
      const connectionErrorEvent = buildConnectionErrorEvent({
        provider: this.providerLabel,
        connection,
        prevState: persistedState,
        currentStatus: connectionSnapshot.status || "",
        currentError: connectionSnapshot.lastError,
        at: connectionSnapshot.lastSyncAt || new Date(this.now()).toISOString(),
      });
      if (connectionErrorEvent) {
        newActivityEvents.push(connectionErrorEvent);
      }
    }

    // Resolve actual status for PRs with open workspaces that are no longer in the active poll.
    // Only fetches once — resolved status is persisted in detailMap so subsequent polls skip them.
    const closureProvider = reviewProviderInfo(this.providerLabel);
    if (hooks.wantsAutomationClosure && closureProvider) {
      for (const summary of visibleSummaries) {
        const reference = automationPrReference(closureProvider.id, summary);
        if (
          reference &&
          successfulConnections.has(reference.connectionId) &&
          hooks.wantsAutomationClosure(reference) &&
          trackedPullRequests[reference.prKey]
        ) {
          trackedPullRequests[reference.prKey].automationPrReference = reference;
          trackedPullRequests[reference.prKey].automationPrResolved = false;
        }
      }
    }
    const staleResults = new Map<string, PrSummaryItem | null | undefined>();
    for (const ws of workspaces) {
      if (ws.review?.provider !== this.providerLabel || !ws.review?.prKey) continue;
      const key = ws.review.prKey;
      if (trackedPullRequests[key]) continue; // still active
      const existing = detailMap[key];
      if (existing && hooks.isPrResolved(existing)) continue; // already resolved
      const conn = connections.find((c) => c.id === ws.review!.connectionId);
      const token = conn && this.credentialStore.getSecret(conn.tokenRef || "");
      if (!conn || !token) continue;
      const resolved = await hooks.resolveStalePr(ws, existing, conn, token);
      if (stale()) return this.getSnapshot();
      staleResults.set(key, resolved);
      if (resolved) detailMap[key] = resolved;
    }

    if (hooks.wantsAutomationClosure && hooks.onAutomationClosure) {
      for (const [key, tracked] of Object.entries(reviewState.trackedPullRequests || {})) {
        if (trackedPullRequests[key] || tracked.automationPrResolved === true) continue;
        const reference = parseAutomationPrReference(tracked.automationPrReference);
        if (
          !reference ||
          reference.source !== this.providerLabel ||
          reference.prKey !== key ||
          !successfulConnections.has(reference.connectionId) ||
          !hooks.wantsAutomationClosure(reference)
        )
          continue;
        const conn = connections.find((item) => item.id === reference.connectionId && item.enabled !== false);
        if (conn && String(conn.profileId || "default") !== reference.profileId) continue;
        const token = conn && this.credentialStore.getSecret(conn.tokenRef || "");
        if (!conn || !token) continue;
        let resolved: PrSummaryItem | undefined = detailMap[key];
        if (!resolved || !hooks.isPrResolved(resolved)) {
          if (staleResults.has(key)) resolved = staleResults.get(key) || undefined;
          else {
            const ws = {
              review: {
                provider: reference.source,
                prKey: key,
                connectionId: reference.connectionId,
                repository: {
                  id: reference.repositoryId,
                  name: reference.repositoryName,
                  fullName: reference.repositoryName,
                },
                project: { id: reference.projectId, name: reference.projectName },
                pullRequest: {
                  id: reference.pullRequestNumber,
                  number: reference.pullRequestNumber,
                  restId: reference.providerResourceId,
                },
                automationProbe: true,
              },
            };
            resolved = (await hooks.resolveStalePr(ws, resolved, conn, token)) || undefined;
          }
        }
        if (stale()) return this.getSnapshot();
        if (!resolved || !hooks.isPrResolved(resolved)) continue;
        if (
          reference.providerResourceId &&
          ((resolved.pullRequest as { restId?: number } | undefined)?.restId !== reference.providerResourceId ||
            String((resolved.repository as { id?: string } | undefined)?.id) !== reference.repositoryId)
        )
          continue;
        if (!hooks.wantsAutomationClosure(reference)) continue;
        const pr = resolved.pullRequest as
          | {
              state?: string;
              status?: string;
              mergedAt?: string | null;
              closedAt?: string | null;
              closedDate?: string | null;
            }
          | undefined;
        const kind = terminalPullRequestKind(reference.source, pr);
        if (!kind) continue;
        const detectedAt = new Date(this.now()).toISOString();
        try {
          await hooks.onAutomationClosure(
            automationPrTerminalEvent(
              reference,
              kind,
              detectedAt,
              pr?.mergedAt || pr?.closedAt || pr?.closedDate || "",
            ),
          );
          if (stale()) return this.getSnapshot();
          await this.reviewStore.upsertTrackedPullRequest(key, { automationPrResolved: true });
          detailMap[key] = resolved;
        } catch (error) {
          this._log?.warn("automation PR closure delivery failed", { prKey: key, err: (error as Error).message });
        }
      }
    }

    for (const [key, tracked] of Object.entries(trackedPullRequests)) {
      if (stale()) return this.getSnapshot();
      if (hooks.persistTrackedPullRequest) {
        if (!(await hooks.persistTrackedPullRequest(key, tracked))) delete trackedPullRequests[key];
      } else {
        await this.reviewStore.upsertTrackedPullRequest(key, tracked);
      }
    }

    if (stale()) return this.getSnapshot();

    // Collapse PRs that several connections fetched independently (e.g.
    // 3 connections to the same org/repo → same PR 3× otherwise). The
    // per-connection trackedPullRequests / detailMap are kept intact; dedup
    // applies only to the inbox views the user sees.
    const keepSummary = hooks.keepPullRequestSummary;
    if (hooks.keepPullRequestDetail) {
      for (const [key, detail] of Object.entries(detailMap)) {
        if (!hooks.keepPullRequestDetail(key, detail)) delete detailMap[key];
      }
    }
    const dedupedSummaries = dedupePrSummaries(
      keepSummary
        ? visibleSummaries.filter((summary) => !summary.prKey || keepSummary(summary.prKey))
        : visibleSummaries,
    );
    const keepActivity = hooks.keepReviewActivity;
    const previousActivity = keepActivity
      ? this.snapshot.reviewActivity?.filter((event) => keepActivity(event, false))
      : this.snapshot.reviewActivity;
    const activityToDeliver = keepActivity
      ? newActivityEvents.filter((event) => keepActivity(event, true))
      : newActivityEvents;
    const snapshot: ProviderSnapshot = {
      ...this.snapshot,
      connections: connectionSnapshots as unknown as ProviderSnapshot["connections"],
      inbox: buildInboxViews(dedupedSummaries),
      trackedPullRequests,
      pullRequests: detailMap,
      reviewActivity: appendReviewActivity(previousActivity, activityToDeliver),
      sync: {
        running: false,
        lastStartedAt: startedAt,
        lastCompletedAt: new Date(this.now()).toISOString(),
      },
    };
    this.setSnapshot(snapshot);
    if (activityToDeliver.length && this.onReviewActivity) {
      try {
        this.onReviewActivity(activityToDeliver, new Date(this.now()).toISOString());
      } catch (error) {
        this._log?.warn("review activity subscriber failed", { err: (error as Error).message });
      }
    }
    return this.getSnapshot();
  }

  stopPolling(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  configurePolling(intervalMs: number, callback: () => Promise<void>): void {
    this.stopPolling();
    if (intervalMs > 0 && typeof callback === "function") {
      this.syncTimer = setInterval(() => {
        callback().catch(() => {});
      }, intervalMs);
    }
  }

  findSummary(prKey: string): PrSummaryItem | null {
    const all = [
      ...this.snapshot.inbox.needsMyReview,
      ...this.snapshot.inbox.myPullRequests,
      ...this.snapshot.inbox.recentlyUpdated,
      ...this.snapshot.inbox.needsAttention,
    ];
    return all.find((item) => item.prKey === prKey) || null;
  }

  findConnection(connectionId: string): SnapshotConnection | null {
    return this.snapshot.connections.find((connection) => connection.id === connectionId) || null;
  }

  resolveConnectionAndToken(connectionId: string): { connection: SnapshotConnection; token: string } {
    const connection = this.findConnection(connectionId);
    if (!connection) throw new Error(`${this.providerLabel} connection was not found.`);
    const token = this.credentialStore.getSecret(connection.tokenRef || "");
    if (!token) throw new Error("PAT is missing.");
    return { connection, token };
  }

  async markPullRequestSeen(prKey: string): Promise<ProviderSnapshot | undefined> {
    const summary = this.findSummary(prKey) || this.snapshot.pullRequests[prKey];
    if (!summary) {
      this.log.warn("markPullRequestSeen: PR not in snapshot, skipping", { prKey });
      return;
    }
    const lastSeenActivityAt = summary.lastRemoteActivityAt || new Date(this.now()).toISOString();
    await this.reviewStore.upsertTrackedPullRequest(prKey, {
      lastSeenActivityAt,
      reviewWorkspaceId: summary.reviewWorkspaceId || "",
    });
    if (this.reviewBridgeStore?.markPullRequestSeen) {
      try {
        await this.reviewBridgeStore.markPullRequestSeen(prKey, lastSeenActivityAt);
      } catch (error) {
        this.log.warn("review bridge mark-seen failed", { prKey, err: (error as Error).message || String(error) });
      }
    }

    // Providers that derive attention from state (Azure) list reasons; only the activity-based ones
    // are acknowledged by opening the PR. Without a list everything is cleared.
    const reasons = Array.isArray(summary.attentionReasons)
      ? (summary.attentionReasons as Array<{ label?: string; ackOnSeen?: boolean }>).filter(
          (reason) => !reason.ackOnSeen,
        )
      : null;
    const attention = reasons
      ? { attentionReasons: reasons, hasAttention: reasons.length > 0, attentionReason: reasons[0]?.label ?? "" }
      : { hasAttention: false, attentionReason: "" };

    const nextPullRequest = {
      ...(this.snapshot.pullRequests[prKey] || summary),
      lastSeenActivityAt,
      ...attention,
      newCommentsCount: 0,
    };

    const updateSummaryList = (items: PrSummaryItem[]): PrSummaryItem[] =>
      items.map((item) =>
        item.prKey === prKey ? { ...item, lastSeenActivityAt, ...attention, newCommentsCount: 0 } : item,
      );

    this.setSnapshot({
      ...this.snapshot,
      pullRequests: { ...this.snapshot.pullRequests, [prKey]: nextPullRequest },
      inbox: {
        needsMyReview: updateSummaryList(this.snapshot.inbox.needsMyReview),
        myPullRequests: updateSummaryList(this.snapshot.inbox.myPullRequests),
        recentlyUpdated: updateSummaryList(this.snapshot.inbox.recentlyUpdated),
        needsAttention: attention.hasAttention
          ? updateSummaryList(this.snapshot.inbox.needsAttention)
          : this.snapshot.inbox.needsAttention.filter((item) => item.prKey !== prKey),
      },
      trackedPullRequests: {
        ...this.snapshot.trackedPullRequests,
        [prKey]: { ...(this.snapshot.trackedPullRequests[prKey] || {}), lastSeenActivityAt },
      },
    });
    return this.getSnapshot();
  }

  seedPullRequestSummary(prKey: string, summary: PrSummaryItem): void {
    if (this.snapshot.pullRequests[prKey] || this.findSummary(prKey)) return;
    this.setSnapshot({
      ...this.snapshot,
      pullRequests: { ...this.snapshot.pullRequests, [prKey]: summary },
    });
  }

  async listLocalChangedFiles(cwd: string, targetRefName: string): Promise<{ changeType: string; path: string }[]> {
    const targetBranch = stripRefsPrefix(targetRefName);
    const result = await this.execFileText("git", ["diff", "--name-status", `origin/${targetBranch}...HEAD`], { cwd });
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [changeType = "", ...rest] = line.split(/\s+/);
        return { changeType, path: rest.join(" ") };
      });
  }

  /**
   * Merge HEAD into the PR target in memory (`git merge-tree`, git >= 2.38; the
   * worktree and index are not touched). Anything but a clean or a conflicted
   * merge — an older git, a target that was never fetched — is `unknown`.
   */
  async checkLocalMerge(cwd: string, targetRefName: string): Promise<LocalMergeCheck> {
    const targetRef = `origin/${stripRefsPrefix(targetRefName)}`;
    let headSha = "";
    try {
      headSha = (await this.execFileText("git", ["rev-parse", "HEAD"], { cwd })).stdout.trim();
      await this.execFileText(
        "git",
        ["-c", "core.quotePath=false", "merge-tree", "--write-tree", "--name-only", "--no-messages", targetRef, "HEAD"],
        { cwd },
      );
      return { state: "clean", paths: [], headSha, targetRef };
    } catch (error) {
      const failed = error as { exitCode?: number | null; stdout?: string };
      if (headSha && failed.exitCode === 1 && typeof failed.stdout === "string") {
        const paths = parseMergeTreeConflicts(failed.stdout);
        if (paths.length) return { state: "conflicts", paths, headSha, targetRef };
      }
      return { state: "unknown", paths: [], headSha, targetRef };
    }
  }

  async runGit(
    cwd: string,
    args: string[],
    { login, token, authUrl }: RunGitOptions = {},
  ): Promise<{ stdout: string; stderr: string }> {
    const extraArgs: string[] = [];
    if (process.platform === "win32") {
      extraArgs.push("-c", "core.longpaths=true");
    }
    const effectiveLogin = login ?? this.defaultGitLogin;
    let env = sanitizeGitEnvironment();
    if (token) {
      // A token without a scope would go to whatever URL the repository config names (a rewritten origin, an
      // `insteadOf`), so it is never sent unscoped.
      if (!authUrl?.length)
        throw new Error("Refusing to attach credentials: the repository URL to scope them to is unknown.");
      // git >= 2.31 takes the header from the environment, keeping the token off the
      // command line; older (or unidentifiable) gits get `-c http.extraheader=…`.
      if (await this.supportsGitConfigEnv()) {
        env = gitAuthEnvironment(effectiveLogin, token, env, authUrl);
      } else {
        for (const key of authHeaderConfigKeys(authUrl))
          extraArgs.push("-c", `${key}=${encodeAuthHeader(effectiveLogin, token)}`);
      }
    }
    // Log only user-visible args (the argv fallback's extraArgs contain credentials)
    this.log.debug(`git ${args.join(" ")}`, { cwd });
    try {
      return await this.execFileText("git", [...extraArgs, ...args], {
        cwd,
        env,
      });
    } catch (error) {
      // Sanitize credentials from error output before re-throwing
      const sanitize = (text: string | undefined): string | undefined => {
        if (!text) return text;
        return String(text).replace(/Basic\s+[A-Za-z0-9+/=]+/g, "Basic ***");
      };
      const err = error as { stderr?: string; stdout?: string };
      const stderr = sanitize(err.stderr);
      const innerMsg = sanitize(errorMessage(error));
      const msg = stderr || innerMsg || "Git command failed";
      this.log.warn(`git ${args[0]} failed`, { cwd, msg });
      const wrapped = new Error(msg) as Error & { stdout?: string; stderr?: string };
      wrapped.stdout = sanitize(err.stdout);
      wrapped.stderr = stderr;
      throw wrapped;
    }
  }

  /**
   * Ensure a bare-ish cache clone of a repository exists under
   * `<reviewRoot>/repos/<connection>/<repository>`, cloning it if not.
   *
   * Shared body of AzureDevOpsManager.ensureCacheRepo / GitHubManager.ensureCacheRepo
   * — those methods differ only in how they derive `repoIdentifier` (Azure:
   * repository.id||name; GitHub: `${owner}/${repo}`), `repoLabel` (used only in
   * the fallback warn log), and `login` (Azure passes connection.login; GitHub
   * omits it and relies on runGit's defaultGitLogin="x-access-token"). Each
   * manager's own `ensureCacheRepo` keeps its existing public signature and
   * delegates here.
   *
   * `reviewRoot` must already be normalized by the caller (each provider's
   * `normalizeReviewRoot` bakes in a different default root — azure-pr vs
   * github-pr — so that fallback can't live in this shared, provider-agnostic
   * method).
   *
   * Partial clone (`--filter=blob:none`) keeps the first checkout fast on
   * large repos — blobs are fetched lazily. Older/self-hosted servers may not
   * support promisor filters, so fall back to a full clone if the filtered
   * one fails.
   */
  async ensureCacheRepoAt({
    connectionId,
    repoIdentifier,
    repoLabel,
    remoteUrl,
    reviewRoot,
    token,
    login,
    filterBlobs = true,
  }: {
    connectionId: string;
    repoIdentifier: string;
    repoLabel: string;
    remoteUrl: string;
    reviewRoot: string;
    token: string;
    login?: string;
    /** Disable partial clones when local readers need historical blobs without a credential. */
    filterBlobs?: boolean;
  }): Promise<string> {
    const repositoryRoot = path.join(
      reviewRoot,
      "repos",
      shortPathKey(connectionId, "connection"),
      shortPathKey(repoIdentifier, "repository"),
    );
    const lockKey = path.resolve(repositoryRoot);
    const existingInitialization = cacheRepoInitializations.get(lockKey);
    if (existingInitialization) return existingInitialization;

    const initialization = (async () => {
      const auth = { login, token, authUrl: remoteUrl };
      const repositoryExists = await exists(path.join(repositoryRoot, ".git"));
      await mkdir(path.dirname(repositoryRoot), { recursive: true });
      if (repositoryExists) {
        // Review worktrees share this config, so anything running in one can repoint origin.
        const origin = await this.runGit(repositoryRoot, ["config", "--get", "remote.origin.url"]).then(
          (result) => result.stdout.trim(),
          () => "",
        );
        if (!sameRemote(origin, remoteUrl)) {
          this.log.warn("cache repository origin differs from the provider's; restoring it", { repository: repoLabel });
          await this.runGit(repositoryRoot, ["remote", "set-url", "origin", remoteUrl]);
        }
        if (!filterBlobs) {
          const filter = await this.runGit(repositoryRoot, [
            "config",
            "--get",
            "remote.origin.partialclonefilter",
          ]).then(
            (result) => result.stdout.trim(),
            () => "",
          );
          if (filter) {
            // Refill the existing object store. Review branches and linked worktrees share it.
            await this.runGit(repositoryRoot, ["fetch", "--refetch", "--no-filter", "origin"], auth);
            await this.runGit(repositoryRoot, ["config", "--unset-all", "remote.origin.partialclonefilter"]);
          }
        }
      } else if (!filterBlobs) {
        await this.runGit(process.cwd(), ["clone", "--no-checkout", remoteUrl, repositoryRoot], auth);
      } else {
        try {
          await this.runGit(
            process.cwd(),
            ["clone", "--no-checkout", "--filter=blob:none", remoteUrl, repositoryRoot],
            auth,
          );
        } catch (error) {
          this.log.warn("partial clone failed, retrying with full clone", {
            repository: repoLabel,
            err: (error as Error)?.message || String(error),
          });
          await rm(repositoryRoot, { recursive: true, force: true }).catch(() => {});
          await this.runGit(process.cwd(), ["clone", "--no-checkout", remoteUrl, repositoryRoot], auth);
        }
      }
      return repositoryRoot;
    })();
    cacheRepoInitializations.set(lockKey, initialization);
    try {
      return await initialization;
    } finally {
      if (cacheRepoInitializations.get(lockKey) === initialization) cacheRepoInitializations.delete(lockKey);
    }
  }

  /**
   * Fetch the PR's source/target refs into the cache repo and ensure a
   * worktree checked out to `localBranch` exists at `worktreePath`.
   *
   * Shared body of AzureDevOpsManager.prepareManagedReviewCheckout /
   * GitHubManager.prepareManagedReviewCheckout's worktree-ensure step — those
   * methods differ only in how they derive `fetchRefspecs` (Azure fetches the
   * PR's raw sourceRefName/targetRefName as-is; GitHub reconstructs
   * `refs/heads/<branch>`) and `login` (Azure passes connection.login; GitHub
   * relies on runGit's defaultGitLogin).
   *
   * A reused local branch is only ever moved when no commit can be lost: it is
   * fast-forwarded when it is behind the remote. A branch that is ahead of, or
   * diverged from, the remote is left exactly as it is — there is no persisted
   * baseline yet at this point (the workspace is being created), so nothing
   * proves those commits are orphans, and role does not either. The user's
   * first Refresh then shows the commits and asks before discarding any.
   *
   * `sourceRef` overrides the local ref the worktree starts from (default
   * `refs/remotes/origin/<sourceBranch>`); `expectedSourceSha`, when given, must
   * equal that ref right after the fetch or nothing is checked out.
   */
  async ensureManagedWorktree({
    cacheRepoPath,
    worktreePath,
    localBranch,
    sourceBranch,
    sourceRef,
    expectedSourceSha,
    fetchRefspecs,
    remoteUrl,
    login,
    token,
  }: {
    cacheRepoPath: string;
    worktreePath: string;
    localBranch: string;
    sourceBranch: string;
    sourceRef?: string;
    expectedSourceSha?: string;
    fetchRefspecs: string[];
    /** The provider's clone URL of the cache repository; the token is scoped to it. */
    remoteUrl: string;
    login?: string;
    token: string;
  }): Promise<void> {
    // The cache repo is a regular clone, so its common dir is `<cache>/.git` —
    // the same canonical key the review Git engine locks on from a worktree.
    await this.reviewGitLocks.withCommon(path.join(cacheRepoPath, ".git"), async () => {
      const auth = { login, token, authUrl: remoteUrl };
      await this.runGit(cacheRepoPath, ["fetch", "origin", ...fetchRefspecs], auth);
      const remoteRef = sourceRef || `refs/remotes/origin/${sourceBranch}`;
      if (expectedSourceSha) {
        const fetched = (
          await this.runGit(cacheRepoPath, ["rev-parse", "--verify", "-q", `${remoteRef}^{commit}`]).catch(() => ({
            stdout: "",
          }))
        ).stdout.trim();
        if (fetched.toLowerCase() !== expectedSourceSha.toLowerCase()) {
          throw new Error(
            `The fetched pull request head (${fetched.slice(0, 8) || "missing"}) does not match the expected commit ${expectedSourceSha.slice(0, 8)}. Refresh the pull request and try again.`,
          );
        }
      }

      await mkdir(path.dirname(worktreePath), { recursive: true });
      await this.runGit(cacheRepoPath, ["worktree", "prune"]).catch(() => {});
      const worktreeExists = await exists(path.join(worktreePath, ".git"));
      const branchExists = await this.runGit(cacheRepoPath, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${localBranch}`,
      ]).then(
        () => true,
        () => false,
      );

      // A partial clone may fetch missing blobs while materializing a checkout.
      if (!worktreeExists) {
        if (branchExists) {
          await this.runGit(cacheRepoPath, ["worktree", "add", "--force", worktreePath, localBranch], auth);
        } else {
          await this.runGit(
            cacheRepoPath,
            ["worktree", "add", "--force", "-b", localBranch, worktreePath, remoteRef],
            auth,
          );
        }
      } else if (branchExists) {
        await this.runGit(worktreePath, ["checkout", localBranch], auth);
      } else {
        await this.runGit(worktreePath, ["checkout", "-b", localBranch, remoteRef], auth);
      }
      if (branchExists) await this.fastForwardReusedBranch(worktreePath, remoteRef, localBranch, auth);
    });
  }

  private async fastForwardReusedBranch(
    worktreePath: string,
    remoteRef: string,
    localBranch: string,
    auth: RunGitOptions,
  ): Promise<void> {
    const status = await this.runGit(worktreePath, ["status", "--porcelain"]);
    // Edits in progress are never something to move HEAD under.
    if (status.stdout.trim()) return;
    const head = (await this.runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
    const remote = (await this.runGit(worktreePath, ["rev-parse", remoteRef])).stdout.trim();
    const relation = await compareCommits(
      (cwd, args, auth) => this.runGit(cwd, args, auth),
      worktreePath,
      head,
      remote,
    );
    if (relation === "behind") {
      await this.runGit(worktreePath, ["merge", "--ff-only", remote], auth);
    } else if (relation === "ahead" || relation === "diverged") {
      this.log.info("reused review branch has local commits; leaving it for Refresh to ask about", {
        localBranch,
        relation,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Review Git operations — one state-based flow for the UI and the MCP broker
  // ---------------------------------------------------------------------------

  setReviewWorkspaceMetadataStore(store: ReviewWorkspaceMetadataStore | null): void {
    this.reviewMetadataStore = store;
  }

  setReviewGitLocks(locks: ReviewGitLocks): void {
    this.reviewGitLocks = locks;
    this.reviewGitEngine = null;
  }

  getReviewGitEngine(): ReviewGitEngine {
    if (!this.reviewGitEngine) {
      this.reviewGitEngine = createReviewGitEngine({
        git: (cwd, args, auth) => this.runGit(cwd, args, auth),
        locks: this.reviewGitLocks,
        audit: this.createReviewGitAudit(),
        persistBaseline: async (subject, sha) => {
          if (!this.reviewMetadataStore) throw new Error("No review metadata store is configured.");
          if (subject.prePr) {
            await this.reviewMetadataStore.updateReview(subject.workspaceId, {
              sourceBaselineSha: sha,
              expectedIdentityKey: subject.identityKey || "",
            });
            return;
          }
          await this.reviewMetadataStore.updateReview(subject.workspaceId, {
            sourceBaselineSha: sha,
            ...(subject.sourceRepository ? { sourceRepository: subject.sourceRepository } : {}),
            expectedIdentityKey: reviewSourceIdentityKey({
              provider: subject.provider,
              connectionId: subject.connectionId,
              prKey: subject.prKey,
              pullRequest: { sourceRefName: subject.sourceRefName } as ReviewInfo["pullRequest"],
              sourceRepository: subject.sourceRepository,
            }),
          });
        },
        log: this.log,
        now: this.now,
      });
    }
    return this.reviewGitEngine;
  }

  private createReviewGitAudit() {
    const writeKinds = new Set([
      "push",
      "force-push",
      "sync-reset",
      "sync-merge",
      "rebase",
      "commit",
      "stage",
      "unstage",
      "continue",
      "skip",
      "abort",
    ]);
    return {
      begin: (entry: {
        operationId: string;
        kind: string;
        subject: ReviewGitSubject;
        requester: ReviewGitRequester;
        refs: Record<string, string>;
      }): unknown | null => {
        const store = this.auditLogStore;
        if (!store?.insertEntry) return null;
        const { subject, requester } = entry;
        const connection = this.findConnection(subject.connectionId) as
          (SnapshotConnection & { orgUrl?: string; hostUrl?: string; baseUrl?: string; label?: string }) | null;
        const id = store.insertEntry({
          timestamp: new Date(this.now()).toISOString(),
          connectionId: subject.connectionId,
          organization: String(
            connection?.orgUrl || connection?.hostUrl || connection?.baseUrl || connection?.label || "",
          ),
          project: "",
          operation: `git${entry.kind.charAt(0).toUpperCase()}${entry.kind.slice(1)}`,
          category: writeKinds.has(entry.kind) ? "write" : "read",
          method: "GIT",
          url: "",
          statusCode: null,
          success: false,
          errorMessage: "started; outcome not yet recorded",
          durationMs: null,
          resourceType: "git",
          resourceId: subject.workspaceId,
          summary: `git ${entry.kind} (${subject.prePr ? "quickfix branch" : "review workspace"})`,
          userInitiated: requester.source === "ui",
          operationId: entry.operationId,
          details: JSON.stringify({
            workspaceId: subject.workspaceId,
            profileId: subject.profileId,
            provider: subject.provider,
            prKey: subject.prKey,
            connectionId: subject.connectionId,
            sourceRef: subject.sourceRefName,
            sourceRepository: subject.sourceRepository?.fullName || subject.sourceRepository?.remoteUrl || "",
            requester: {
              source: requester.source,
              agent: requester.agent || "",
              panelId: requester.panelId || "",
              reportedConsent: requester.consent || "",
            },
            refs: entry.refs,
            outcome: "started",
          }),
        });
        return id === null || id === undefined ? null : { id, startedAt: this.now() };
      },
      finish: (
        handle: unknown,
        outcome: { success: boolean; outcome: string; errorMessage?: string; refs?: Record<string, string> },
      ) => {
        const store = this.auditLogStore;
        const { id, startedAt } = handle as { id: number; startedAt: number };
        if (!store?.finishEntry) return false;
        return store.finishEntry(id, {
          success: outcome.success,
          errorMessage: outcome.errorMessage || null,
          durationMs: this.now() - startedAt,
          details: { outcome: outcome.outcome, ...(outcome.refs ? { resultRefs: outcome.refs } : {}) },
        });
      },
    };
  }

  /** Build the engine's view of one PR-linked checkout from persisted state plus the live provider snapshot. */
  /** GitLab remotes fold onto one identity only with the connection's host (relative-URL prefix, SSH host). */
  private remoteIdentityFor(connection: object): RemoteIdentityOptions | undefined {
    if (this.providerLabel !== "gitlab") return undefined;
    const { hostUrl, sshHost } = connection as { hostUrl?: string; sshHost?: string };
    return hostUrl ? { gitlabHosts: [{ hostUrl, ...(sshHost ? { sshHost } : {}) }] } : undefined;
  }

  private reviewSubjectBasics(workspace: ReviewWorkspaceRef, connectionId: string) {
    const connection = this.findConnection(connectionId);
    if (!connection) throw new Error(this.connectionNotFoundMessage);
    // Profile-aware: a workspace never borrows the credentials of another profile's connection.
    const connectionProfile = (connection as { profileId?: string }).profileId;
    const workspaceProfile = workspace.profileId || "default";
    if (connectionProfile && connectionProfile !== workspaceProfile) {
      throw new Error(
        `Cross-profile refused: connection ${connection.id} is in profile ${connectionProfile}, the workspace is in ${workspaceProfile}.`,
      );
    }
    const token = this.credentialStore.getSecret(connection.tokenRef || "");
    if (!token) throw new Error("PAT is missing.");
    const cwd = workspace.cwd || "";
    if (!cwd) throw new Error("Review workspace has no working directory.");
    return {
      cwd,
      // The token's scope comes from the stored connection, never from the review's repository URLs: those are
      // workspace metadata, and a URL on another host must get no credentials.
      auth: {
        login: connection.login,
        token,
        authUrl: connectionGitAuthScopes(connection as { orgUrl?: string }, this.providerLabel),
      },
      remoteIdentity: this.remoteIdentityFor(connection),
    };
  }

  /**
   * The engine's view of a quickfix branch that has no pull request yet, from the
   * quickfix record alone: the branch name recorded at creation (never the live
   * checkout's), the repository as both source and target, the base branch as
   * target. A quickfix that predates the recorded branch name has no subject.
   */
  private buildPrePrSubject(workspace: ReviewWorkspaceRef): ReviewGitSubject {
    const quickfix = workspace.quickfix;
    const identityKey = prePrSourceIdentityKey(workspace);
    if (!quickfix || !identityKey) {
      throw new Error(
        "This quickfix workspace has no recorded branch (it was created before that was kept), so its Git tools are unavailable.",
      );
    }
    const baseBranch = String(quickfix.baseBranch || "").trim();
    if (!baseBranch) throw new Error("This quickfix workspace has no recorded base branch.");
    const { cwd, auth, remoteIdentity } = this.reviewSubjectBasics(workspace, quickfix.connectionId || "");
    const remoteUrl = String(quickfix.remoteUrl || "");
    return {
      workspaceId: workspace.id,
      profileId: workspace.profileId || "default",
      cwd,
      provider: workspace.review?.provider || this.providerLabel,
      connectionId: quickfix.connectionId || "",
      prKey: "",
      prePr: true,
      identityKey,
      prId: "",
      role: "author",
      sourceRefName: fullSourceRef(quickfix.branchName),
      targetRefName: fullSourceRef(baseBranch),
      sourceRepository: {
        id: String(quickfix.repositoryId || ""),
        name: String(quickfix.repositoryName || ""),
        fullName: String(quickfix.repositoryName || remoteUrl),
        remoteUrl,
        sameAsTarget: true,
        canPush: null,
      },
      targetRemoteUrl: remoteUrl,
      baselineSha: quickfix.sourceBaselineSha || "",
      checkout: (workspace.review?.checkout as ReviewGitSubject["checkout"]) || null,
      auth,
      ...(remoteIdentity ? { remoteIdentity } : {}),
    };
  }

  buildReviewSubject(workspace: ReviewWorkspaceRef): ReviewGitSubject {
    const review = workspace.review;
    if (!review) throw new Error("This workspace is not linked to a pull request.");
    if (!review.prKey && workspace.quickfix) return this.buildPrePrSubject(workspace);
    const { cwd, auth, remoteIdentity } = this.reviewSubjectBasics(workspace, review.connectionId || "");
    const summary = (
      review.prKey ? this.findSummary(review.prKey) || this.snapshot.pullRequests[review.prKey] : null
    ) as {
      sourceRepository?: ReviewSourceRepository | null;
    } | null;
    // The live provider snapshot knows better than the persisted copy whether the PR is still open.
    const prInfo = ((summary as { pullRequest?: Record<string, unknown> } | null)?.pullRequest ||
      review.pullRequest ||
      {}) as {
      status?: string;
      state?: string;
      mergedAt?: string | null;
      closedAt?: string | null;
      targetRefName?: string | null;
    };
    const prStatus = String(prInfo.status || prInfo.state || "").toLowerCase();
    const pullRequestClosed = prInfo.mergedAt
      ? "merged"
      : ["abandoned", "completed", "closed", "merged"].includes(prStatus)
        ? prStatus
        : prInfo.closedAt
          ? "closed"
          : "";
    const persistedKey = reviewSourceIdentityKey(review as Partial<ReviewInfo>);
    const liveKey = summary
      ? reviewSourceIdentityKey({
          provider: review.provider,
          connectionId: review.connectionId,
          prKey: review.prKey,
          pullRequest: (summary as { pullRequest?: ReviewInfo["pullRequest"] }).pullRequest ?? null,
          sourceRepository: summary.sourceRepository,
        })
      : "";
    return {
      workspaceId: workspace.id,
      profileId: workspace.profileId || "default",
      cwd,
      provider: review.provider || this.providerLabel,
      connectionId: review.connectionId || "",
      prKey: review.prKey || "",
      prId: review.pullRequest?.id ?? review.pullRequest?.number ?? "",
      role: review.role || "",
      sourceRefName: review.pullRequest?.sourceRefName || "",
      // The live target wins: a provider-side retarget must be seen by the next
      // proposal (and invalidate one still open), not wait for the PR to be reopened.
      targetRefName: prInfo.targetRefName || review.pullRequest?.targetRefName || "",
      sourceRepository: review.sourceRepository || summary?.sourceRepository || null,
      targetRemoteUrl: review.repository?.remoteUrl || "",
      baselineSha: review.sourceBaselineSha || "",
      ...(pullRequestClosed ? { pullRequestClosed } : {}),
      ...(persistedKey && liveKey && persistedKey !== liveKey
        ? {
            identityConflict: `${review.sourceRepository?.fullName || "recorded source"} → ${(summary as { sourceRepository?: ReviewSourceRepository | null }).sourceRepository?.fullName || "current source"}`,
          }
        : {}),
      checkout: (review.checkout as ReviewGitSubject["checkout"]) || null,
      auth,
      ...(remoteIdentity ? { remoteIdentity } : {}),
    };
  }

  /**
   * Initialize a missing baseline for a workspace that is about to be saved
   * (a new managed checkout, or "Work here" onto an existing one) — only when
   * Git and the provider prove the live source tip is incorporated. A failure
   * to prove leaves the baseline unknown; it never blocks opening the review.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async withProvenBaseline(workspace: any): Promise<any> {
    const review = workspace?.review;
    if (!review || review.sourceBaselineSha) return workspace;
    try {
      const sha = await this.getReviewGitEngine().proveBaseline(this.buildReviewSubject(workspace));
      if (sha) return { ...workspace, review: { ...review, sourceBaselineSha: sha } };
    } catch (error) {
      this.log.warn("source baseline could not be proven; leaving it unknown", {
        workspaceId: workspace.id,
        err: (error as Error)?.message || String(error),
      });
    }
    return workspace;
  }

  private reviewRequester(requester?: ReviewGitRequester): ReviewGitRequester {
    return requester || { source: "ui" };
  }

  /** Shared body of AzureDevOpsManager.fetchReviewWorkspace / GitHubManager.fetchReviewWorkspace. */
  async fetchReviewWorkspace({
    workspace,
    requester,
  }: {
    workspace: ReviewWorkspaceRef;
    requester?: ReviewGitRequester;
  }): Promise<ReviewGitResult> {
    this.log.info("fetch review workspace", { workspaceId: workspace.id });
    return this.getReviewGitEngine().fetch(this.buildReviewSubject(workspace), this.reviewRequester(requester));
  }

  /** Rebase onto the PR TARGET branch. Asks for confirmation first; never touches the source baseline. */
  async rebaseReviewWorkspace({
    workspace,
    requester,
    confirmation,
    askFirst,
  }: {
    workspace: ReviewWorkspaceRef;
    requester?: ReviewGitRequester;
    confirmation?: ReviewGitConfirmation;
    askFirst?: boolean;
  }): Promise<ReviewGitResult> {
    this.log.info("rebase review workspace", { workspaceId: workspace.id });
    return this.getReviewGitEngine().rebase(
      this.buildReviewSubject(workspace),
      this.reviewRequester(requester),
      confirmation,
      { askFirst },
    );
  }

  /**
   * Push HEAD to the PR SOURCE ref in the verified source repository — never
   * to `origin` by assumption, never to the local branch alias. Regular push
   * needs a fast-forward; force push is explicit and leases the exact live SHA.
   */
  async pushReviewWorkspace({
    workspace,
    force = false,
    requester,
    confirmation,
    requireProposal = false,
  }: {
    workspace: ReviewWorkspaceRef;
    force?: boolean;
    requester?: ReviewGitRequester;
    confirmation?: ReviewGitConfirmation;
    /** Describe the push first and only run it when the continuation names that proposal. */
    requireProposal?: boolean;
  }): Promise<ReviewGitResult> {
    this.log.info("push review workspace", { workspaceId: workspace.id, force });
    return this.getReviewGitEngine().push(this.buildReviewSubject(workspace), this.reviewRequester(requester), {
      force,
      confirmation,
      requireProposal,
    });
  }

  /**
   * Bring a review checkout up to the PR's latest source commit — the Refresh
   * button's git-mutating half. The exact live source SHA is pinned, then:
   * equal → nothing; fast-forwardable → fast-forward; HEAD exactly equal to the
   * persisted baseline (nothing local on top of the last integrated source
   * state) → reset after a recovery ref; anything else that would discard
   * commits → a confirmation proposal. Dirty trees and active operations block.
   * The same flow serves the UI and the MCP broker; role never decides it.
   */
  async syncReviewWorkspace({
    workspace,
    requester,
    confirmation,
  }: {
    workspace: ReviewWorkspaceRef;
    requester?: ReviewGitRequester;
    confirmation?: ReviewGitConfirmation;
  }): Promise<ReviewWorkspaceSyncResult> {
    this.log.info("sync review workspace", { workspaceId: workspace.id });
    return this.getReviewGitEngine().refresh(
      this.buildReviewSubject(workspace),
      this.reviewRequester(requester),
      confirmation,
    );
  }

  /**
   * Shared body of AzureDevOpsManager.openReviewWorkspace / GitHubManager.openReviewWorkspace:
   * resolve the connection + cross-profile guard, find (or create) the review
   * workspace, and track it as the PR's seen workspace. Providers supply the
   * 3 genuinely-divergent pieces via `hooks` (PR-detail fetch, checkout
   * creation, and the `review` metadata shape) — everything else here is the
   * line-for-line identical construction both managers used to carry as
   * their own copy.
   */
  async openReviewWorkspaceCore(
    {
      state,
      prKey,
      workspaceId = "",
      callerProfileId = "",
      forceReview = false,
      isolated = false,
    }: OpenReviewWorkspaceOptions,
    hooks: OpenReviewWorkspaceHooks,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<{ workspace: any; created: boolean; attached: boolean }> {
    // Refuse upfront when the caller's window is bound to a different
    // profile than the connection. Previously we just suppressed the slot
    // mirror, but the PR review checkout (cloned repo on disk) still
    // happened in the foreign profile.
    const refuseForeignProfile = (candidate: SnapshotConnection) => {
      const owner = (candidate as { profileId?: string }).profileId || "";
      if (callerProfileId && owner && callerProfileId !== owner) {
        throw new Error(
          `Cross-profile refused: connection ${candidate.id} is in profile ${owner}, caller window is bound to ${callerProfileId}.`,
        );
      }
    };
    // Before anything is fetched (the detail load costs API calls and writes the snapshot and bridge), refuse a PR of
    // a connection already known from the snapshot. The check below stays the authority.
    const knownConnectionId = String(this.findSummary(prKey)?.connectionId || "");
    const knownConnection = knownConnectionId ? this.findConnection(knownConnectionId) : null;
    if (knownConnection) refuseForeignProfile(knownConnection);

    const summary = await hooks.ensurePullRequestDetail(prKey, { workspaces: state.workspaces });
    const connection = this.findConnection(summary.connectionId);
    if (!connection) throw new Error(this.connectionNotFoundMessage);
    const token = this.credentialStore.getSecret(connection.tokenRef || "");
    if (!token) throw new Error("PAT is missing.");

    // The review workspace belongs to the same profile as its connection.
    // Using windowSlots[0]?.profileId as "active" silently lands the review
    // on the wrong profile when the user clicked from a non-primary window.
    const connectionProfileId = (connection as { profileId?: string }).profileId || "";
    refuseForeignProfile(connection);
    const activeProfile = connectionProfileId || callerProfileId || "default";
    const profileWorkspaces = state.workspaces.filter((ws) => (ws.profileId || "default") === activeProfile);
    // An author whose checkout already sits on the PR's source branch is
    // offered that workspace as the attach target — but only when the caller
    // did not explicitly ask for a review checkout. Without the forceReview
    // gate the row's "Review" button would silently attach instead, since
    // "no workspaceId" is exactly what the Attach button sends too.
    const existingWorkspace = isolated
      ? null
      : (workspaceId
          ? profileWorkspaces.find((workspace) => workspace.id === workspaceId)
          : hooks.findWorkspaceForPullRequest(profileWorkspaces, prKey) ||
            (!forceReview && summary.role === "author" && summary.existingWorkspaceId
              ? profileWorkspaces.find((workspace) => workspace.id === summary.existingWorkspaceId)
              : null)) || null;

    const reviewProfileId = existingWorkspace?.profileId || activeProfile;
    const parentWorkspace =
      state.workspaces.find(
        (workspace) =>
          workspace.kind === this.parentWorkspaceKind && (workspace.profileId || "default") === reviewProfileId,
      ) || null;
    const parentWorkspaceId = parentWorkspace?.id || existingWorkspace?.review?.parentWorkspaceId || "";

    if (existingWorkspace) {
      if (!String(existingWorkspace.cwd || "").trim()) {
        throw new Error(
          `Matched workspace "${existingWorkspace.name || existingWorkspace.id}" does not have a working directory.`,
        );
      }
      const checkout = existingWorkspace.review?.checkout || {
        mode:
          existingWorkspace.review?.provider === this.providerLabel ? "managed-worktree" : "linked-existing-workspace",
        rootPath: existingWorkspace.cwd || "",
        cacheRepoPath: "",
      };
      const workspace = {
        ...existingWorkspace,
        review: hooks.buildReviewMetadata(summary, checkout, {
          parentWorkspaceId: checkout.mode === "managed-worktree" ? parentWorkspaceId : "",
          previousReview: existingWorkspace.review,
        }),
      };
      await this.reviewStore.upsertTrackedPullRequest(prKey, {
        reviewWorkspaceId: workspace.id,
        lastSeenActivityAt: summary.lastRemoteActivityAt || new Date(this.now()).toISOString(),
      });
      return {
        workspace: await this.withProvenBaseline(workspace),
        created: false,
        attached: checkout.mode === "linked-existing-workspace",
      };
    }

    const checkout = await hooks.prepareManagedReviewCheckout({
      summary,
      connection,
      token,
      reviewRoot:
        parentWorkspace?.cwd || (connection as { reviewRoot?: string }).reviewRoot || this.getDefaultReviewRoot(),
      ...(isolated ? { isolatedId: randomUUID() } : {}),
    });
    const panels = createReviewWorkspacePanels(
      (parentWorkspace?.panels || []) as PanelTemplate[],
      (state.tabTemplates || []) as PanelTemplate[],
    );
    const label = hooks.formatPrLabel(summary);
    const workspace = {
      id: `workspace-${randomUUID()}`,
      name: label,
      icon: this.reviewIcon,
      color: this.reviewColor,
      kind: "terminal",
      source: "manual",
      pluginId: "",
      cwd: checkout.rootPath,
      notes: `${this.providerDisplayName} review workspace for ${label}`,
      // Land the review workspace on the same profile as its provider parent /
      // its connection (already resolved as reviewProfileId above) — using
      // state.activeProfileId here puts the review on whatever profile the
      // user happens to be looking at, hiding it on the profile that owns
      // the connection.
      profileId: reviewProfileId,
      activePanelId: panels[0]?.id || "",
      panels,
      internalMcpEnabled: !isolated && parentWorkspace?.internalMcpEnabled === true,
      sshMcpEnabled: !isolated && parentWorkspace?.sshMcpEnabled === true,
      // Isolation only narrows what an agent can do, so even the one-shot review inherits it.
      sandboxEnabled: parentWorkspace?.sandboxEnabled === true,
      sandboxAllowedDomains: parentWorkspace?.sandboxAllowedDomains ?? [],
      sandboxBlockedDomains: parentWorkspace?.sandboxBlockedDomains ?? [],
      sandboxKeychainRead: parentWorkspace?.sandboxKeychainRead === true,
      sandboxHostCommands: cloneSandboxHostCommands(parentWorkspace?.sandboxHostCommands),
      review: hooks.buildReviewMetadata(summary, checkout, { parentWorkspaceId: parentWorkspaceId || "" }),
    };
    await this.reviewStore.upsertTrackedPullRequest(prKey, {
      reviewWorkspaceId: workspace.id,
      lastSeenActivityAt: summary.lastRemoteActivityAt || new Date(this.now()).toISOString(),
    });
    return {
      workspace: await this.withProvenBaseline(workspace),
      created: true,
      attached: false,
    };
  }

  /**
   * Shared git/worktree mechanics of AzureDevOpsManager.prepareQuickFixCheckout
   * and GitHubManager's equivalent inline logic: fetch the base branch into
   * the cache repo, then create (or reuse) a worktree checked out to a new
   * branch off it. `ensureCacheRepo` is provided by the caller since each
   * provider's own `ensureCacheRepo` wrapper needs different identity fields
   * (Azure: repository object; GitHub: owner/repo).
   */
  async prepareQuickFixCheckout({
    connection,
    token,
    reviewRoot,
    baseBranch,
    newBranchName,
    repoPathSegment,
    remoteUrl,
    login,
    ensureCacheRepo,
    refuseExistingWorktree = false,
    reserveCheckout,
    initialCommit = false,
  }: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    connection: any;
    token: string;
    reviewRoot: string;
    baseBranch: string;
    newBranchName: string;
    repoPathSegment: string;
    /** The provider's clone URL of the cache repository; the token is scoped to it. */
    remoteUrl: string;
    login?: string;
    ensureCacheRepo: () => Promise<string>;
    refuseExistingWorktree?: boolean;
    /** The reserved start point; empty for an initial commit, whose branch has no commit yet. */
    reserveCheckout?: (_checkout: {
      rootPath: string;
      cacheRepoPath: string;
      expectedHeadSha: string;
    }) => Promise<void>;
    /**
     * Start the first commit of an empty repository on `newBranchName` (equal to `baseBranch`): the worktree begins
     * with no history, and publishing it creates that branch on the remote.
     */
    initialCommit?: boolean;
  }): Promise<{ rootPath: string; cacheRepoPath: string }> {
    if (initialCommit && baseBranch !== newBranchName) {
      throw new Error("The first commit of an empty repository goes on the branch it creates.");
    }
    const cacheRepoPath = await ensureCacheRepo();
    const auth = { login, token, authUrl: remoteUrl };

    if (initialCommit) {
      // The dialog's empty branch list is only a hint (a scoped token sees no branches either): ask the remote.
      const { stdout } = await this.runGit(cacheRepoPath, ["ls-remote", "--heads", "origin"], auth);
      if (stdout.trim()) {
        throw new Error("The repository is no longer empty. Reload its branches and choose one to start from.");
      }
    } else {
      await this.runGit(
        cacheRepoPath,
        ["fetch", "origin", `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`],
        auth,
      );
    }

    const normalPath = path.join(
      normalizeReviewRoot(reviewRoot, this.getDefaultReviewRoot()),
      "quickfix",
      shortPathKey(connection.id, "connection"),
      sanitizePathSegment(repoPathSegment),
      sanitizePathSegment(newBranchName),
    );
    const worktreeExists = await exists(path.join(normalPath, ".git"));
    if (worktreeExists && (refuseExistingWorktree || reserveCheckout)) {
      throw new Error(
        `A worktree already exists at the checkout path for "${newBranchName}". Choose another branch name.`,
      );
    }
    // A reserved path cannot match a pre-existing checkout chosen by branch name.
    const worktreePath = reserveCheckout ? path.join(path.dirname(normalPath), `checkout-${randomUUID()}`) : normalPath;
    await mkdir(path.dirname(worktreePath), { recursive: true });
    if (!worktreeExists && initialCommit) {
      if (reserveCheckout) await reserveCheckout({ rootPath: worktreePath, cacheRepoPath, expectedHeadSha: "" });
      try {
        await this.runGit(cacheRepoPath, ["worktree", "add", "--force", "--orphan", "-b", newBranchName, worktreePath]);
      } catch (err) {
        const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err);
        if (msg.includes("already exists")) {
          throw new Error(`Branch "${newBranchName}" already exists in the local copy. Choose a different name.`, {
            cause: err,
          });
        }
        if (/unknown option/i.test(msg)) {
          throw new Error("Starting in an empty repository needs Git 2.42 or newer. Update Git and try again.", {
            cause: err,
          });
        }
        throw err;
      }
      // Cloning an empty repository records tracking for its future default branch (branch.<name>.remote/merge).
      // The config is shared with this worktree, so the new branch would claim an upstream that does not exist yet
      // ("[gone]"). Publishing sets it again with --set-upstream.
      for (const key of ["remote", "merge"]) {
        await this.runGit(cacheRepoPath, ["config", "--unset-all", `branch.${newBranchName}.${key}`]).catch(() => {});
      }
    } else if (!worktreeExists) {
      let startPoint = `refs/remotes/origin/${baseBranch}`;
      if (reserveCheckout) {
        const { stdout } = await this.runGit(cacheRepoPath, ["rev-parse", "--verify", `${startPoint}^{commit}`]);
        startPoint = stdout.trim();
        if (!isFullSha(startPoint)) throw new Error("Git could not resolve the starting commit.");
        await reserveCheckout({ rootPath: worktreePath, cacheRepoPath, expectedHeadSha: startPoint });
      }
      try {
        await this.runGit(
          cacheRepoPath,
          ["worktree", "add", "--force", "-b", newBranchName, worktreePath, startPoint],
          auth,
        );
      } catch (err) {
        const e = err as { stderr?: string; message?: string };
        const msg = String(e?.stderr || e?.message || err);
        if (msg.includes("already exists")) {
          throw new Error(`Branch "${newBranchName}" already exists. Choose a different name.`, { cause: err });
        }
        throw err;
      }
    }

    return { rootPath: worktreePath, cacheRepoPath };
  }

  /**
   * Shared skeleton of AzureDevOpsManager.openQuickFixWorkspace /
   * GitHubManager.openQuickFixWorkspace: cross-profile guard, parent-workspace
   * resolution, and the common workspace envelope. Providers supply checkout
   * creation and the `review`/`quickfix` metadata shape via hooks — Azure's
   * 3-level project/repository/branch hierarchy and GitHub's 2-level
   * owner/repo hierarchy produce genuinely different metadata, so those stay
   * per-provider rather than being forced into one shape.
   */
  async openQuickFixWorkspaceCore(
    options: OpenQuickFixWorkspaceOptions,
    hooks: OpenQuickFixWorkspaceHooks,
  ): Promise<{ workspace: Record<string, unknown>; parentWorkspaceId: string }> {
    const { state, connectionId, baseBranch, newBranchName, callerProfileId = "" } = options;
    const { connection, token } = this.resolveConnectionAndToken(connectionId);

    // Pin quickfix to the profile that owns the connection — falling back to
    // active profile breaks when the user triggers quickfix from a different
    // profile than the one the connection lives on (the workspace lands on
    // the wrong profile and goes invisible).
    const connectionProfileId = (connection as { profileId?: string }).profileId || "";
    if (callerProfileId && connectionProfileId && callerProfileId !== connectionProfileId) {
      throw new Error(
        `Cross-profile refused: connection ${connection.id} is in profile ${connectionProfileId}, caller window is bound to ${callerProfileId}.`,
      );
    }
    const activeProfile = connectionProfileId || callerProfileId || "default";
    const parentWorkspace =
      state.workspaces.find(
        (ws) => ws.kind === this.parentWorkspaceKind && (ws.profileId || "default") === activeProfile,
      ) || null;
    const reviewRoot =
      parentWorkspace?.cwd || (connection as { reviewRoot?: string }).reviewRoot || this.getDefaultReviewRoot();

    const checkout = await hooks.prepareQuickFixCheckout({
      connection,
      token,
      reviewRoot,
      baseBranch,
      newBranchName,
      options,
    });

    const panels = createReviewWorkspacePanels(
      (parentWorkspace?.panels || []) as PanelTemplate[],
      (state.tabTemplates || []) as PanelTemplate[],
    );

    const { review, quickfix, giteaIssue } = hooks.buildQuickFixMetadata({
      connection,
      checkout,
      parentWorkspaceId: parentWorkspace?.id || "",
      options,
    });

    const workspace: Record<string, unknown> = {
      id: `workspace-${randomUUID()}`,
      name: newBranchName,
      icon: this.reviewIcon,
      color: this.reviewColor,
      kind: "terminal",
      source: "manual",
      pluginId: "",
      cwd: checkout.rootPath,
      notes: "",
      profileId: activeProfile,
      activePanelId: panels[0]?.id || "",
      panels,
      internalMcpEnabled: parentWorkspace?.internalMcpEnabled === true,
      sshMcpEnabled: parentWorkspace?.sshMcpEnabled === true,
      sandboxEnabled: parentWorkspace?.sandboxEnabled === true,
      sandboxAllowedDomains: parentWorkspace?.sandboxAllowedDomains ?? [],
      sandboxBlockedDomains: parentWorkspace?.sandboxBlockedDomains ?? [],
      sandboxKeychainRead: parentWorkspace?.sandboxKeychainRead === true,
      sandboxHostCommands: cloneSandboxHostCommands(parentWorkspace?.sandboxHostCommands),
      review,
      quickfix,
      ...(giteaIssue && { giteaIssue }),
    };

    return { workspace, parentWorkspaceId: parentWorkspace?.id || "" };
  }
}

/**
 * Build initial panel list for a review workspace from parent panels or tab templates.
 */
export function createReviewWorkspacePanels(
  panelTemplates: PanelTemplate[] = [],
  tabTemplates: PanelTemplate[] = [],
): Array<{
  id: string;
  title: string;
  command: string;
  launch: { file: string; args: string[] } | null;
  shell: boolean;
  startup: string;
}> {
  const selected: PanelTemplate[] = [];

  if (Array.isArray(panelTemplates) && panelTemplates.length) {
    selected.push(...panelTemplates);
  } else {
    const preferredTemplates = ["shell", "claude", "codex"];
    for (const templateId of preferredTemplates) {
      const template = tabTemplates.find((entry) => entry.id === templateId);
      if (template) selected.push(template);
    }

    if (!selected.length) selected.push(...tabTemplates.slice(0, 3));

    if (!selected.length) {
      selected.push(
        { title: "Shell", command: "" },
        { title: "Claude Code", command: "claude" },
        { title: "Codex", command: "codex" },
      );
    }
  }

  return selected.map((template, index) => ({
    id: `panel-${randomUUID()}`,
    title: template.title || (index === 0 ? "Shell" : `Panel ${index + 1}`),
    command: template.command || "",
    launch: template.launch ? { file: template.launch.file || "", args: [...(template.launch.args || [])] } : null,
    shell: template.shell !== false,
    startup: template.startup || (index === 0 ? "default" : "manual"),
  }));
}
