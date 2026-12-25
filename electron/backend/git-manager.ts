/// <reference types="node" />
import path from "node:path";
import { reviewProviderInfo } from "../shared/review-providers.js";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { AsyncLocalStorage } from "node:async_hooks";
import { Effect } from "effect";
import { execFileText, spawnTextStreaming } from "./process-utils.js";
import type { GitWorktreeIntegratePayload } from "./ipc-schemas.js";
import { reportGitReadProgress } from "./git-read-progress.js";
import {
  authHeaderConfigKeys,
  connectionGitAuthScopes,
  fallbackGitLogin,
  createGitConfigEnvProbe,
  encodeAuthHeader,
  gitAuthEnvironment,
  sanitizeGitEnvironment,
} from "./shared/git-auth-utils.js";
import { getLogger, redactSecrets } from "./logger.js";
import { GitCommandError, GitAuthError } from "./effect/errors/git-errors.js";
import { errorMessage } from "../shared/error-message.js";
import { httpRetry } from "./effect/schedules.js";
import { canonicalLockKey, sharedReviewGitLocks } from "./review-git/locks.js";
import { GitCheckoutWatch, type GitInvalidationScope } from "./git-checkout-watch.js";
import { GitProcessScheduler, type GitReadPriority } from "./git-process-scheduler.js";
import type { GitCacheEntry, GitCacheStore } from "./git-cache-store.js";
import { parseDiffStatLine, parseGitLog, extractErrorMessage } from "./git-parsers.js";
import type {
  StashEntry,
  StashFile,
  OperationProgress,
  OperationSides,
  OperationCurrentCommit,
} from "./git-parsers.js";
import {
  TRANSIENT_GIT_ERROR_RE,
  type GitExecResult,
  type GitEnv,
  type Connection,
  type CheckoutIdentity,
  type WriteActionOptions,
  type LogGitAuditOptions,
  type WorkspaceRef,
} from "./git-manager-support.js";
import * as gitConflicts from "./git-conflicts.js";
import * as gitDiffStaging from "./git-diff-staging.js";
import * as gitStash from "./git-stash.js";
import * as gitRefs from "./git-refs.js";
import * as gitSyncActions from "./git-sync-actions.js";
import * as gitCommitActions from "./git-commit-actions.js";
import * as gitBaseBranch from "./git-base-branch.js";
import * as gitInspect from "./git-inspect.js";
import * as gitSnapshotCache from "./git-snapshot-cache.js";

const log = getLogger("git");
const SNAPSHOT_CACHE_TTL_MS = 8000;

// `options.env` is only passed when the call carries a token via GIT_CONFIG_*
// (see GitManager.execAuthGit); plain calls keep the two-argument shape.
type ExecGitImpl = (cwd: string, args: string[], options?: { env?: GitEnv }) => Promise<GitExecResult>;

interface AuditLogStore {
  logEntry(entry: Record<string, unknown>): void;
}

interface CredentialStore {
  getSecret(ref: string): string | null | undefined;
}

interface WorktreeDirtyCacheEntry {
  at: number;
  value: { dirty: boolean; dirtyCount: number };
}

interface SnapshotCacheEntry {
  at: number;
  snapshot: Record<string, unknown>;
  physicalKey?: string;
}

interface GitManagerOptions {
  execGitImpl?: ExecGitImpl | null;
  // Returns the `git --version` text; lets tests pick the git version the auth path sees.
  gitVersionImpl?: (() => Promise<string>) | null;
  now?: (() => Date) | null;
  snapshotCacheTtlMs?: number;
  credentialStore?: CredentialStore | null;
  auditLogStore?: AuditLogStore | null;
  gitAuditLogStore?: AuditLogStore | null;
  cacheStore?: Pick<GitCacheStore, "read" | "readByRoot" | "write"> | null;
}

export class GitManager extends EventEmitter {
  snapshots: Map<string, Record<string, unknown>>;
  execGitImpl: ExecGitImpl | null;
  // Memoized "git >= 2.31" (GIT_CONFIG_* support); see execAuthGit.
  private supportsGitConfigEnv: () => Promise<boolean>;
  now: () => Date;
  worktreeDirtyCache: Map<string, WorktreeDirtyCacheEntry>;
  snapshotCache: Map<string, SnapshotCacheEntry>;
  snapshotCacheTtlMs: number;
  credentialStore: CredentialStore | null;
  auditLogStore: AuditLogStore | null;
  gitAuditLogStore: AuditLogStore | null;
  cacheStore: Pick<GitCacheStore, "read" | "readByRoot" | "write"> | null;
  // Per-repo commit serialization (keyed by working dir) — see serializeCommit.
  /** @internal */
  commitChains: Map<string, Promise<unknown>> = new Map();
  /** @internal */
  activeBaseBranchChecks = 0;
  /** @internal */
  baseBranchCheckWaiters: Array<() => void> = [];
  /** @internal */
  aheadBehindSupported = true;
  readonly gitProcessScheduler = new GitProcessScheduler(4);
  /** @internal */
  gitReadPriority = new AsyncLocalStorage<GitReadPriority>();
  /** @internal */
  inspectFlights = new Map<string, Promise<Record<string, unknown>>>();
  /** @internal */
  inspectGenerations = new Map<string, number>();
  /** @internal */
  workspaceFlightKeys = new Map<string, string>();
  /** @internal */
  workspacePhysicalKeys = new Map<string, string>();
  /** @internal */
  physicalGenerations = new Map<string, number>();
  /** @internal */
  physicalContentRevisions = new Map<string, number>();
  /** @internal */
  physicalSnapshotCache = new Map<string, SnapshotCacheEntry>();
  /** @internal */
  physicalIdentityCache = new Map<string, Promise<CheckoutIdentity>>();
  /** @internal */
  checkoutWatch: GitCheckoutWatch | null = null;
  /** @internal */
  interestedWorkspaces: WorkspaceRef[] = [];
  /** @internal */
  notRepositoryKeys = new Set<string>();
  /** @internal */
  unsubscribeGitLocks: (() => void) | null = null;
  /** @internal */
  watchedBindings = new Map<string, Array<{ workspace: WorkspaceRef; root: string }>>();
  /** @internal */
  knownBindings = new Map<
    string,
    Array<{
      workspace: WorkspaceRef;
      root: string;
      identity: CheckoutIdentity;
    }>
  >();
  /** @internal */
  interestedGeneration = 0;
  /** @internal */
  registrationGeneration = 0;
  /** @internal */
  registeredWorkspaces = new Map<string, WorkspaceRef>();
  /** @internal */
  registrationEnabled = false;
  /** @internal */
  disposed = false;
  /** @internal */
  dirtyScopes = new Map<string, "status" | "refs" | "all">();
  /** @internal */
  statusReads = new Map<string, { at: number; generation: number; task: Promise<GitExecResult>; bytes?: number }>();
  /** @internal */
  cacheMetrics = {
    hits: 0,
    misses: 0,
    joinedReads: 0,
    fullReads: 0,
    statusReads: 0,
    metadataReads: 0,
    broadcasts: 0,
  };
  /** @internal */
  refreshReason = new AsyncLocalStorage<string>();
  /** @internal */
  memoryBudget = { retainedBytes: 0, overBudget: false, evictedKeys: [] as string[] };
  /** @internal */
  mutationRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  /** @internal */
  mutationRefreshKeys = new Set<string>();
  /** @internal */
  configurationFiles = new Map<string, string[]>();
  /** @internal */
  configurationFlights = new Map<string, Promise<string>>();
  /** @internal */
  watchReasons = new Map<string, string>();
  /** @internal */
  persistedRevisions = new Map<string, { revision: string; at: number }>();
  /** @internal */
  persistenceWarningAt = -Infinity;
  /** @internal */
  snapshotGenerations = new WeakMap<
    Record<string, unknown>,
    { workspace: number; physicalKey?: string; physical: number }
  >();
  /** @internal */
  mutationScope = new AsyncLocalStorage<GitInvalidationScope>();
  /** @internal */
  commonMetadataReads = new Map<
    string,
    Map<"branches" | "worktrees" | "stash", { at: number; task: Promise<GitExecResult>; bytes?: number }>
  >();
  /** @internal */
  rawReadBytes = 0;
  /** @internal */
  refsGenerations = new Map<string, number>();
  /** @internal */
  sharedRefReads = new Map<string, Map<string, { generation: number; at: number; task: Promise<GitExecResult> }>>();

  constructor({
    execGitImpl = null,
    gitVersionImpl = null,
    now = null,
    snapshotCacheTtlMs = SNAPSHOT_CACHE_TTL_MS,
    credentialStore = null,
    auditLogStore = null,
    gitAuditLogStore = null,
    cacheStore = null,
  }: GitManagerOptions = {}) {
    super();
    this.snapshots = new Map();
    this.execGitImpl = execGitImpl ?? null;
    this.supportsGitConfigEnv = createGitConfigEnvProbe(
      gitVersionImpl ??
        (async () => (await execFileText("git", ["--version"], { env: sanitizeGitEnvironment() })).stdout),
    );
    this.now = now || (() => new Date());
    this.worktreeDirtyCache = new Map();
    this.snapshotCache = new Map();
    this.snapshotCacheTtlMs = snapshotCacheTtlMs;
    this.credentialStore = credentialStore ?? null;
    this.auditLogStore = auditLogStore ?? null;
    this.gitAuditLogStore = gitAuditLogStore ?? null;
    this.cacheStore = cacheStore ?? null;
    this.unsubscribeGitLocks = sharedReviewGitLocks.subscribe((event) => {
      for (const [physicalKey, entries] of this.knownBindings) {
        if (
          entries.some(({ identity }) =>
            event.level === "common"
              ? canonicalLockKey(identity.commonDir) === event.key
              : [identity.root, identity.checkoutRoot, identity.gitDir].some(
                  (dir) => canonicalLockKey(dir) === event.key,
                ),
          )
        ) {
          if (event.level === "common") this.markPhysicalDirty(physicalKey, "refs");
          for (const { workspace, root } of entries) {
            if (event.level === "worktree") {
              const scope = this.mutationScope.getStore() || "all";
              this.invalidateSnapshotCache(workspace.id, root, scope);
              this.markPhysicalDirty(physicalKey, scope);
            }
            if (event.level === "worktree" && !event.held && this.mutationScope.getStore() !== "refs")
              this.bumpContentRevision(workspace.id, root);
            this.emit("freshness", { workspaceId: workspace.id, rootPath: root, stale: true, reason: "git-mutation" });
          }
          if (!event.held) this.scheduleMutationRefresh(physicalKey);
        }
      }
    });
  }

  async execGit(
    cwd: string,
    args: string[],
    opts: { extraEnv?: Record<string, string>; stdin?: string } = {},
  ): Promise<GitExecResult> {
    return this.scheduleGit(cwd, args, async () => {
      if (this.execGitImpl) {
        if (opts.stdin !== undefined) throw new Error("The configured Git runner does not support standard input.");
        return this.execGitImpl(cwd, args);
      }
      const env = opts.extraEnv ? { ...sanitizeGitEnvironment(), ...opts.extraEnv } : sanitizeGitEnvironment();
      return execFileText("git", args, {
        cwd,
        env,
        ...(this.refreshReason.getStore() || this.gitReadPriority.getStore() === "background"
          ? { timeout: 15_000 }
          : {}),
        ...(opts.stdin === undefined ? {} : { input: opts.stdin }),
      });
    });
  }

  private scheduleGit<T>(cwd: string, args: string[], task: () => Promise<T>): Promise<T> {
    const priority = this.gitReadPriority.getStore() ?? "foreground";
    const area = args.includes("status")
      ? "status"
      : args.some((arg) => ["log", "rev-list"].includes(arg))
        ? "history"
        : args.includes("diff")
          ? "diff"
          : args.includes("rev-parse")
            ? "discovery"
            : "refs-or-action";
    const queuedAt = performance.now();
    const checkout = createHash("sha256").update(path.resolve(cwd)).digest("hex").slice(0, 12);
    reportGitReadProgress(1);
    return this.gitProcessScheduler.run(
      async () => {
        reportGitReadProgress(-1);
        const started = performance.now();
        let success = false;
        try {
          const result = await task();
          success = true;
          return result;
        } finally {
          reportGitReadProgress(0);
          log.debug("git command completed", {
            checkout,
            reason: this.refreshReason.getStore() || "user-action",
            area,
            priority,
            queueMs: Math.round(started - queuedAt),
            durationMs: Math.round(performance.now() - started),
            success,
          });
        }
      },
      priority,
      checkout,
    );
  }

  private invalidationLogAt = new Map<string, { at: number; suppressed: number }>();

  /** One line per checkout per second at most; polls are periodic by design and not logged. */
  /** @internal */
  logInvalidation(key: string, scope: GitInvalidationScope, paths: string[], reason: string): void {
    if (reason === "poll") return;
    const now = this.now().getTime();
    const last = this.invalidationLogAt.get(key);
    if (last && now - last.at < 1000) {
      last.suppressed++;
      return;
    }
    if (this.invalidationLogAt.size > 256) this.invalidationLogAt.clear();
    this.invalidationLogAt.set(key, { at: now, suppressed: 0 });
    log.debug("git checkout invalidated", {
      rootPath: this.watchedBindings.get(key)?.[0]?.root || null,
      scope,
      reason,
      paths: paths.slice(0, 3),
      suppressed: last?.suppressed || 0,
    });
  }

  /** @internal */
  scheduleMutationRefresh(key: string): void {
    if (this.disposed) return;
    this.mutationRefreshKeys.add(key);
    if (this.mutationRefreshTimer) return;
    this.mutationRefreshTimer = setTimeout(() => {
      this.mutationRefreshTimer = null;
      const workspaces = [...this.mutationRefreshKeys]
        .flatMap((physicalKey) => this.watchedBindings.get(physicalKey) || [])
        .map(({ workspace, root }) => ({ ...workspace, cwd: root, gitRoots: [root] }));
      this.mutationRefreshKeys.clear();
      if (workspaces.length && !this.disposed)
        void this.refreshWorkspaces(workspaces, { reason: "mutation" }).catch((error: unknown) => {
          log.warn("git refresh after mutation failed", { err: redactSecrets(extractErrorMessage(error)) });
        });
    }, 250);
    this.mutationRefreshTimer.unref();
  }

  // Login + token for a connection, or null when there is no usable token and
  // callers fall back to plain (unauthenticated) git. `scopes` are the connection's
  // own Git hosts: `fetch --all`, a repointed origin or an added remote elsewhere
  // gets no token.
  private resolveAuthCredentials(
    connection: Connection | null,
  ): { login: string; token: string; scopes: string[] } | null {
    if (!connection?.tokenRef || !this.credentialStore) return null;
    const token = this.credentialStore.getSecret(connection.tokenRef);
    if (!token) return null;
    const scopes = connectionGitAuthScopes(connection);
    if (!scopes.length) return null;
    // Per provider (registry): GitLab takes any non-empty user, so its fallback is `oauth2`, never GitHub's
    // `x-access-token` or the web username. A connection without a provider is a legacy GitHub / Azure one.
    const providerInfo = reviewProviderInfo(connection.provider);
    const fromCurrentUser = providerInfo?.gitLoginFromCurrentUser ?? true;
    const login = String(
      connection.login || (fromCurrentUser ? connection.currentUserLogin : "") || fallbackGitLogin(connection.provider),
    );
    return { login, token, scopes };
  }

  private authLongpathsArgs(): string[] {
    return process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];
  }

  // Build the `git -c …` prefix args that inject token-based auth on the
  // command line (the pre-2.31 fallback). Returns an empty prefix when there's
  // no usable token.
  buildAuthArgs(connection: Connection | null): string[] {
    const credentials = this.resolveAuthCredentials(connection);
    if (!credentials) return [];
    return [
      ...this.authLongpathsArgs(),
      ...authHeaderConfigKeys(credentials.scopes).flatMap((key) => [
        "-c",
        `${key}=${encodeAuthHeader(credentials.login, credentials.token)}`,
      ]),
    ];
  }

  // The argv prefix and (git >= 2.31) env that carry the token, or null for
  // plain git. Shared by execAuthGit and execAuthGitStreaming.
  private async buildAuthInvocation(connection: Connection | null): Promise<{ args: string[]; env?: GitEnv } | null> {
    const credentials = this.resolveAuthCredentials(connection);
    if (!credentials) return null;
    if (!(await this.supportsGitConfigEnv())) return { args: this.buildAuthArgs(connection) };
    return {
      args: this.authLongpathsArgs(),
      env: gitAuthEnvironment(credentials.login, credentials.token, sanitizeGitEnvironment(), credentials.scopes),
    };
  }

  /**
   * Run a git command with optional token-based authentication.
   * When a connection provides login + tokenRef, the PAT is injected as
   * `http.extraheader` so the operation is audited under the correct Azure
   * DevOps / provider identity. On git >= 2.31 the header travels in the child's
   * environment (GIT_CONFIG_*), not on its command line where process listings
   * would show it; older or unidentifiable gits keep `-c http.extraheader=…`.
   */
  async execAuthGit(
    cwd: string,
    args: string[],
    { connection = null }: { connection?: Connection | null } = {},
  ): Promise<GitExecResult> {
    const auth = await this.buildAuthInvocation(connection);
    if (!auth) {
      return this.execGit(cwd, args);
    }

    const fullArgs = [...auth.args, ...args];
    return this.scheduleGit(cwd, args, () =>
      this.execGitImpl
        ? auth.env
          ? this.execGitImpl(cwd, fullArgs, { env: auth.env })
          : this.execGitImpl(cwd, fullArgs)
        : execFileText("git", fullArgs, { cwd, env: auth.env ?? sanitizeGitEnvironment() }),
    );
  }

  /**
   * Streaming counterpart to execAuthGit: forwards each output chunk to `onData`
   * as it arrives (so a slow pre-push hook's output shows live) while still
   * resolving/rejecting with the full buffers at the end. Honours the
   * execGitImpl test seam — under test there is no real subprocess, so the
   * mocked output is emitted once via `onData`.
   */
  async execAuthGitStreaming(
    cwd: string,
    args: string[],
    { connection = null, onData }: { connection?: Connection | null; onData?: (chunk: string) => void } = {},
  ): Promise<GitExecResult> {
    const auth = await this.buildAuthInvocation(connection);
    const fullArgs = [...(auth?.args ?? []), ...args];
    return this.scheduleGit(cwd, args, async () => {
      if (this.execGitImpl) {
        try {
          const result = auth?.env
            ? await this.execGitImpl(cwd, fullArgs, { env: auth.env })
            : await this.execGitImpl(cwd, fullArgs);
          if (result?.stdout) onData?.(result.stdout);
          if (result?.stderr) onData?.(result.stderr);
          return result;
        } catch (e) {
          const err = e as { stdout?: string; stderr?: string };
          if (err?.stdout) onData?.(err.stdout);
          if (err?.stderr) onData?.(err.stderr);
          throw e;
        }
      }
      return spawnTextStreaming("git", fullArgs, { cwd, env: auth?.env ?? sanitizeGitEnvironment(), onData });
    });
  }

  // Map a rejected git-exec promise into a tagged error. Preserves BOTH stdout
  // and stderr — a failing hook (e.g. pre-push `npm run check`) writes its real
  // diagnostics to stdout, so dropping it hid the reason a push failed.
  private toGitError(cwd: string, args: string[], e: unknown): GitCommandError | GitAuthError {
    const err = e !== null && typeof e === "object" ? (e as Record<string, unknown>) : {};
    const stdout = typeof err.stdout === "string" ? err.stdout : "";
    const stderr = typeof err.stderr === "string" ? err.stderr : errorMessage(e, "Git command failed.");
    if (/authentication failed|401|403|invalid credentials/i.test(stderr)) {
      return new GitAuthError({ cwd, remote: cwd, cause: e });
    }
    return new GitCommandError({
      cwd,
      cmd: "git",
      args,
      stdout,
      stderr,
      exitCode: typeof err.exitCode === "number" ? err.exitCode : 1,
      cause: e,
    });
  }

  // Effect-based wrapper for git subprocess calls with tagged error typing.
  execGitEffect(cwd: string, args: string[]): Effect.Effect<GitExecResult, GitCommandError> {
    return Effect.tryPromise({
      try: () => this.execGit(cwd, args),
      catch: (e) => {
        const err = e !== null && typeof e === "object" ? (e as Record<string, unknown>) : {};
        return new GitCommandError({
          cwd,
          cmd: "git",
          args,
          stdout: typeof err.stdout === "string" ? err.stdout : "",
          stderr: typeof err.stderr === "string" ? err.stderr : errorMessage(e, "Git command failed."),
          exitCode: typeof err.exitCode === "number" ? err.exitCode : 1,
          cause: e,
        });
      },
    });
  }

  // Only retry transient/network-shaped failures. Deterministic failures
  // (merge/rebase conflicts, bad refs, etc.) never succeed on retry — and for
  // merge/rebase specifically, retrying re-runs the command against an
  // already-started operation, turning a clear conflict message into a confusing
  // "MERGE_HEAD exists" error after a pointless backoff delay.
  private static readonly RETRY_TRANSIENT = {
    schedule: httpRetry,
    while: (error: GitCommandError | GitAuthError) =>
      error._tag === "GitCommandError" && TRANSIENT_GIT_ERROR_RE.test(error.stderr),
  };

  // Effect-based wrapper with auth support and HTTP retry policy.
  execAuthGitEffect(
    cwd: string,
    args: string[],
    { connection = null }: { connection?: Connection | null } = {},
  ): Effect.Effect<GitExecResult, GitCommandError | GitAuthError> {
    return Effect.retry(
      Effect.tryPromise({
        try: () => this.execAuthGit(cwd, args, { connection }),
        catch: (e) => this.toGitError(cwd, args, e),
      }),
      GitManager.RETRY_TRANSIENT,
    );
  }

  // Streaming counterpart to execAuthGitEffect: same auth + retry semantics, but
  // forwards live output chunks to `onData` while the command runs.
  execAuthGitStreamingEffect(
    cwd: string,
    args: string[],
    { connection = null, onData }: { connection?: Connection | null; onData?: (chunk: string) => void } = {},
  ): Effect.Effect<GitExecResult, GitCommandError | GitAuthError> {
    return Effect.retry(
      Effect.tryPromise({
        try: () => this.execAuthGitStreaming(cwd, args, { connection, onData }),
        catch: (e) => this.toGitError(cwd, args, e),
      }),
      GitManager.RETRY_TRANSIENT,
    );
  }

  _cacheKey(workspaceId: string, rootPath: string | null): string {
    return rootPath ? `${workspaceId}:${path.resolve(rootPath)}` : workspaceId;
  }

  getWorkspaceMap(): Record<string, unknown> {
    return gitInspect.getWorkspaceMap.call(this);
  }

  getProjectMap(): Record<string, unknown> {
    return gitInspect.getProjectMap.call(this);
  }

  getSnapshot(workspaceId: string, rootPath: string | null = null): Record<string, unknown> | null {
    return gitInspect.getSnapshot.call(this, workspaceId, rootPath);
  }

  getSnapshots(workspaceId: string): Array<Record<string, unknown>> {
    return gitInspect.getSnapshots.call(this, workspaceId);
  }

  getCachedWorktreeDirtyState(
    worktreePath: string,
    fallbackDirty = false,
  ): Promise<{ dirty: boolean; dirtyCount: number }> {
    return gitInspect.getCachedWorktreeDirtyState.call(this, worktreePath, fallbackDirty);
  }

  getWorktreeLastActivity(worktreePath: string, gitCommonDir: string, isMain: boolean): Promise<number> {
    return gitInspect.getWorktreeLastActivity.call(this, worktreePath, gitCommonDir, isMain);
  }

  computeLastChangeAt(root: string, baseMs: number, dirtyEntries: Array<{ path?: string }>): Promise<string | null> {
    return gitInspect.computeLastChangeAt.call(this, root, baseMs, dirtyEntries);
  }

  detectLazygit(workspace: WorkspaceRef, rootPath: string | null = null): Promise<Record<string, unknown>> {
    return gitInspect.detectLazygit.call(this, workspace, rootPath);
  }

  resolveLazygitBinary(): string {
    return gitInspect.resolveLazygitBinary.call(this);
  }

  _inspectRoot(
    workspace: WorkspaceRef,
    rootPath: string | null,
    reuseStatus?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return gitInspect._inspectRoot.call(this, workspace, rootPath, reuseStatus);
  }

  inspectWorkspaceRoots(
    workspace: WorkspaceRef,
  ): Promise<{ roots: Array<Record<string, unknown>>; primaryRoot: string }> {
    return gitInspect.inspectWorkspaceRoots.call(this, workspace);
  }

  inspectWorkspace(workspace: WorkspaceRef): Promise<Record<string, unknown>> {
    return gitInspect.inspectWorkspace.call(this, workspace);
  }

  readUpstream(cwd: string): Promise<string> {
    return gitInspect.readUpstream.call(this, cwd);
  }

  readDiffStat(cwd: string, args: string[]): Promise<ReturnType<typeof parseDiffStatLine>> {
    return gitInspect.readDiffStat.call(this, cwd, args);
  }

  compareWithBranch(
    workspace: WorkspaceRef | null,
    options: { baseBranch?: string; rootPath?: string } = {},
  ): Promise<{ ok: boolean; baseBranch: string; aheadCount: number; behindCount: number; error?: string }> {
    return gitInspect.compareWithBranch.call(this, workspace, options);
  }

  readBaseComparison(cwd: string, baseBranch: string, currentBranch: string): Promise<Record<string, unknown>> {
    return gitInspect.readBaseComparison.call(this, cwd, baseBranch, currentBranch);
  }

  inspectOperationState(
    cwd: string,
    options: { gitDir: string; gitCommonDir: string; conflicts?: string[] },
  ): Promise<{
    kind: string;
    inProgress: boolean;
    conflicts: string[];
    progress: OperationProgress | null;
    currentCommit: OperationCurrentCommit | null;
    sides: OperationSides | null;
  }> {
    return gitInspect.inspectOperationState.call(this, cwd, options);
  }

  readConflicts(cwd: string): Promise<string[]> {
    return gitInspect.readConflicts.call(this, cwd);
  }

  invalidateSnapshotCache(
    workspaceId: string | null = null,
    rootPath: string | null = null,
    scope: GitInvalidationScope = "all",
  ): void {
    return gitSnapshotCache.invalidateSnapshotCache.call(this, workspaceId, rootPath, scope);
  }

  private bumpContentRevision(workspaceId: string, rootPath: string): void {
    return gitSnapshotCache.bumpContentRevision.call(this, workspaceId, rootPath);
  }

  /** @internal */
  invalidatePhysicalSnapshots(physicalKey: string): void {
    return gitSnapshotCache.invalidatePhysicalSnapshots.call(this, physicalKey);
  }

  /** @internal */
  markPhysicalDirty(physicalKey: string, scope: "status" | "refs" | "all"): void {
    return gitSnapshotCache.markPhysicalDirty.call(this, physicalKey, scope);
  }

  /** @internal */
  mergeDirtyScope(physicalKey: string, scope: GitInvalidationScope): void {
    return gitSnapshotCache.mergeDirtyScope.call(this, physicalKey, scope);
  }

  /** @internal */
  bindingIsCurrent(workspace: WorkspaceRef, root: string | null): boolean {
    return gitSnapshotCache.bindingIsCurrent.call(this, workspace, root);
  }

  /** @internal */
  publishSnapshot(key: string, snapshot: Record<string, unknown>, source: string): void {
    return gitSnapshotCache.publishSnapshot.call(this, key, snapshot, source);
  }

  /** @internal */
  snapshotFromCacheEntry(workspace: WorkspaceRef, root: string | null, entry: GitCacheEntry): Record<string, unknown> {
    return gitSnapshotCache.snapshotFromCacheEntry.call(this, workspace, root, entry);
  }

  /** @internal */
  inspectCached(
    workspace: WorkspaceRef,
    key: string,
    root: string | null,
    now: number,
    retry = 0,
  ): Promise<Record<string, unknown>> {
    return gitSnapshotCache.inspectCached.call(this, workspace, key, root, now, retry);
  }

  /** @internal */
  physicalIdentity(root: string): Promise<CheckoutIdentity> {
    return gitSnapshotCache.physicalIdentity.call(this, root);
  }

  /** @internal */
  resolvePhysicalIdentity(root: string): Promise<CheckoutIdentity> {
    return gitSnapshotCache.resolvePhysicalIdentity.call(this, root);
  }

  /** @internal */
  hasCloserCheckout(requested: string, checkout: string): Promise<boolean> {
    return gitSnapshotCache.hasCloserCheckout.call(this, requested, checkout);
  }

  workingDirectory(cwd: string): Promise<string> {
    return gitSnapshotCache.workingDirectory.call(this, cwd);
  }

  /** @internal */
  identityFilesystemToken(root: string, gitDir: string, commonDir: string): Promise<string> {
    return gitSnapshotCache.identityFilesystemToken.call(this, root, gitDir, commonDir);
  }

  /** @internal */
  hydrateRegisteredWorkspaces(workspaces: WorkspaceRef[], generation: number): Promise<void> {
    return gitSnapshotCache.hydrateRegisteredWorkspaces.call(this, workspaces, generation);
  }

  registerWorkspaces(workspaces: WorkspaceRef[] = []): Promise<void> {
    return gitSnapshotCache.registerWorkspaces.call(this, workspaces);
  }

  setInterestedWorkspaces(workspaces: WorkspaceRef[] = []): Promise<void> {
    return gitSnapshotCache.setInterestedWorkspaces.call(this, workspaces);
  }

  /** @internal */
  ignoredDirectories(root: string, directories: string[]): Promise<string[]> {
    return gitSnapshotCache.ignoredDirectories.call(this, root, directories);
  }

  dispose(): void {
    return gitSnapshotCache.dispose.call(this);
  }

  getProcessStats() {
    return gitSnapshotCache.getProcessStats.call(this);
  }

  readStatus(root: string): Promise<GitExecResult> {
    return gitSnapshotCache.readStatus.call(this, root);
  }

  readConfigurationToken(root: string, discover: boolean): Promise<string> {
    return gitSnapshotCache.readConfigurationToken.call(this, root, discover);
  }

  readCommonMetadata(root: string, kind: "branches" | "worktrees" | "stash", args: string[]): Promise<GitExecResult> {
    return gitSnapshotCache.readCommonMetadata.call(this, root, kind, args);
  }

  sharedCommonDir(cwd: string): Promise<string | null> {
    return gitSnapshotCache.sharedCommonDir.call(this, cwd);
  }

  /** @internal */
  isCommonDirWatched(commonDir: string): boolean {
    return gitSnapshotCache.isCommonDirWatched.call(this, commonDir);
  }

  readSharedRef(
    commonDir: string | null,
    kind: "heads" | "remotes" | "tags" | "worktrees" | "remote-tags",
    read: () => Promise<GitExecResult>,
    variant = "",
  ): Promise<GitExecResult> {
    return gitSnapshotCache.readSharedRef.call(this, commonDir, kind, read, variant);
  }

  dropRemoteTagReads(): void {
    return gitSnapshotCache.dropRemoteTagReads.call(this);
  }

  /** @internal */
  trimRawReadCaches(): void {
    return gitSnapshotCache.trimRawReadCaches.call(this);
  }

  /** @internal */
  refreshMetadata(
    workspace: WorkspaceRef,
    root: string,
    previous: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return gitSnapshotCache.refreshMetadata.call(this, workspace, root, previous);
  }

  /** @internal */
  refreshStatusOnly(
    workspace: WorkspaceRef,
    root: string,
    previous: Record<string, unknown>,
    configurationRoot: string,
  ): Promise<Record<string, unknown> | null> {
    return gitSnapshotCache.refreshStatusOnly.call(this, workspace, root, previous, configurationRoot);
  }

  /** @internal */
  writePersistentSnapshot(
    identity: { root: string; gitDir: string; commonDir: string },
    snapshot: Record<string, unknown>,
  ): void {
    return gitSnapshotCache.writePersistentSnapshot.call(this, identity, snapshot);
  }

  refreshWorkspaces(
    workspaces: WorkspaceRef[] = [],
    options: { reason?: string; priority?: GitReadPriority } = {},
  ): Promise<Record<string, unknown>> {
    return gitSnapshotCache.refreshWorkspaces.call(this, workspaces, options);
  }

  /** @internal */
  refreshWorkspacesInternal(workspaces: WorkspaceRef[] = []): Promise<Record<string, unknown>> {
    return gitSnapshotCache.refreshWorkspacesInternal.call(this, workspaces);
  }

  createLazygitLaunch(workspaceId: string, rootPath: string | null = null): { file: string; args: string[] } | null {
    return gitInspect.createLazygitLaunch.call(this, workspaceId, rootPath);
  }

  fetch(
    workspace: WorkspaceRef,
    options: { connection?: Connection | null; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitSyncActions.fetch.call(this, workspace, options);
  }

  pull(
    workspace: WorkspaceRef,
    options: { connection?: Connection | null; rootPath?: string; stashDirty?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    return gitSyncActions.pull.call(this, workspace, options);
  }

  push(
    workspace: WorkspaceRef,
    options: { connection?: Connection | null; rootPath?: string; onProgress?: (chunk: string) => void } = {},
  ): Promise<Record<string, unknown>> {
    return gitSyncActions.push.call(this, workspace, options);
  }

  forcePushWithLease(
    workspace: WorkspaceRef,
    options: { connection?: Connection | null; rootPath?: string; onProgress?: (chunk: string) => void } = {},
  ): Promise<Record<string, unknown>> {
    return gitSyncActions.forcePushWithLease.call(this, workspace, options);
  }

  checkoutBranch(
    workspace: WorkspaceRef,
    options: { branch?: string; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitSyncActions.checkoutBranch.call(this, workspace, options);
  }

  createBranch(
    workspace: WorkspaceRef,
    options: { branch?: string; startPoint?: string; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitSyncActions.createBranch.call(this, workspace, options);
  }

  mergeIntoCurrent(
    workspace: WorkspaceRef,
    options: { baseBranch?: string; stashDirty?: boolean; rootPath?: string; connection?: Connection | null } = {},
  ): Promise<Record<string, unknown>> {
    return gitSyncActions.mergeIntoCurrent.call(this, workspace, options);
  }

  rebaseOnto(
    workspace: WorkspaceRef,
    options: { baseBranch?: string; stashDirty?: boolean; rootPath?: string; connection?: Connection | null } = {},
  ): Promise<Record<string, unknown>> {
    return gitSyncActions.rebaseOnto.call(this, workspace, options);
  }

  cherryPick(
    workspace: WorkspaceRef,
    options: { hashes?: string[]; rootPath?: string; connection?: Connection | null } = {},
  ): Promise<Record<string, unknown>> {
    return gitSyncActions.cherryPick.call(this, workspace, options);
  }

  squashCommits(
    workspace: WorkspaceRef,
    options: { hashes?: string[]; message?: string; rootPath?: string; connection?: Connection | null } = {},
  ): Promise<Record<string, unknown>> {
    return gitSyncActions.squashCommits.call(this, workspace, options);
  }

  continueOperation(workspace: WorkspaceRef, options: { rootPath?: string } = {}): Promise<Record<string, unknown>> {
    return gitSyncActions.continueOperation.call(this, workspace, options);
  }

  /** @internal */
  restoreParkedStashIfFinished(workspace: WorkspaceRef, rootPath: string): Promise<string> {
    return gitSyncActions.restoreParkedStashIfFinished.call(this, workspace, rootPath);
  }

  abortOperation(workspace: WorkspaceRef, options: { rootPath?: string } = {}): Promise<Record<string, unknown>> {
    return gitSyncActions.abortOperation.call(this, workspace, options);
  }

  skipCommit(workspace: WorkspaceRef, options: { rootPath?: string } = {}): Promise<Record<string, unknown>> {
    return gitSyncActions.skipCommit.call(this, workspace, options);
  }

  listConflicts(workspace: WorkspaceRef, options: { rootPath?: string } = {}): Promise<Record<string, unknown>> {
    return gitConflicts.listConflicts.call(this, workspace, options);
  }

  conflictDetail(
    workspace: WorkspaceRef,
    options: { filePath: string; rootPath?: string },
  ): Promise<Record<string, unknown>> {
    return gitConflicts.conflictDetail.call(this, workspace, options);
  }

  resolveConflict(
    workspace: WorkspaceRef,
    input: { filePath: string; mode: "ours" | "theirs" | "manual" | "delete"; content?: string; rootPath?: string },
  ): Promise<Record<string, unknown>> {
    return gitConflicts.resolveConflict.call(this, workspace, input);
  }

  /** @internal */
  resolveConflictUnlocked(
    workspace: WorkspaceRef,
    options: { filePath: string; mode: "ours" | "theirs" | "manual" | "delete"; content?: string; rootPath?: string },
  ): Promise<Record<string, unknown>> {
    return gitConflicts.resolveConflictUnlocked.call(this, workspace, options);
  }

  unresolveConflict(
    workspace: WorkspaceRef,
    input: { filePath: string; rootPath?: string },
  ): Promise<Record<string, unknown>> {
    return gitConflicts.unresolveConflict.call(this, workspace, input);
  }

  /** @internal */
  unresolveConflictUnlocked(
    workspace: WorkspaceRef,
    options: { filePath: string; rootPath?: string },
  ): Promise<Record<string, unknown>> {
    return gitConflicts.unresolveConflictUnlocked.call(this, workspace, options);
  }

  diffPreview(
    workspace: WorkspaceRef | null,
    options: { path?: string; scope?: string; baseBranch?: string; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitDiffStaging.diffPreview.call(this, workspace, options);
  }

  /** @internal */
  readDiffPreviewSides(cwd: string, diffArgs: string[]): Promise<{ leftContent?: string; rightContent?: string }> {
    return gitDiffStaging.readDiffPreviewSides.call(this, cwd, diffArgs);
  }

  stageHunk(
    workspace: WorkspaceRef,
    options: { path: string; action?: string; scope?: string; diffToken: string; hunk: string; rootPath?: string },
  ): Promise<Record<string, unknown>> {
    return gitDiffStaging.stageHunk.call(this, workspace, options);
  }

  stageFile(workspace: WorkspaceRef, options: { path: string; rootPath?: string }): Promise<Record<string, unknown>> {
    return gitDiffStaging.stageFile.call(this, workspace, options);
  }

  unstageFile(workspace: WorkspaceRef, options: { path: string; rootPath?: string }): Promise<Record<string, unknown>> {
    return gitDiffStaging.unstageFile.call(this, workspace, options);
  }

  commitStaged(
    workspace: WorkspaceRef,
    options: { message: string; rootPath?: string },
  ): Promise<Record<string, unknown>> {
    return gitDiffStaging.commitStaged.call(this, workspace, options);
  }

  logPage(
    workspace: WorkspaceRef | null,
    options: { rootPath?: string; baseBranch?: string; skip?: number; limit?: number } = {},
  ): Promise<{ ok: boolean; commits: ReturnType<typeof parseGitLog>; hasMore: boolean; error?: string }> {
    return gitDiffStaging.logPage.call(this, workspace, options);
  }

  commitInfo(
    workspace: WorkspaceRef | null,
    options: { hash?: string; rootPath?: string } = {},
  ): Promise<{
    ok: boolean;
    hash: string;
    shortHash?: string;
    parents?: string;
    author?: string;
    authorEmail?: string;
    committer?: string;
    committerEmail?: string;
    authorDate?: string;
    committerDate?: string;
    relativeDate?: string;
    refs?: string;
    subject?: string;
    body?: string;
    stat?: string;
    error?: string;
  }> {
    return gitDiffStaging.commitInfo.call(this, workspace, options);
  }

  commitDiff(
    workspace: WorkspaceRef | null,
    options: { hash?: string; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitDiffStaging.commitDiff.call(this, workspace, options);
  }

  runWriteAction(workspace: WorkspaceRef, options: WriteActionOptions): Promise<Record<string, unknown>> {
    return gitCommitActions.runWriteAction.call(this, workspace, options);
  }

  runWriteActionUnlocked(workspace: WorkspaceRef, options: WriteActionOptions): Promise<Record<string, unknown>> {
    return gitCommitActions.runWriteActionUnlocked.call(this, workspace, options);
  }

  _logGitAudit(options: LogGitAuditOptions): void {
    return gitCommitActions._logGitAudit.call(this, options);
  }

  restoreStash(cwd: string, stashLabel: string): Promise<{ output: string; restored: boolean }> {
    return gitCommitActions.restoreStash.call(this, cwd, stashLabel);
  }

  runWorktreeCleanup(workspace: WorkspaceRef, sourcePath: string, remove: () => Promise<void>) {
    return gitCommitActions.runWorktreeCleanup.call(this, workspace, sourcePath, remove);
  }

  integrateBranches(workspace: WorkspaceRef, request: GitWorktreeIntegratePayload) {
    return gitCommitActions.integrateBranches.call(this, workspace, request);
  }

  mergeCurrentIntoBase(
    workspace: WorkspaceRef,
    options: { baseBranch?: string; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitCommitActions.mergeCurrentIntoBase.call(this, workspace, options);
  }

  /** @internal */
  serializeCommit<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return (gitCommitActions.serializeCommit<T>).call(this, key, fn);
  }

  commitAll(
    workspace: WorkspaceRef | null,
    options: { message?: string; rootPath?: string; paths?: string[]; previousPaths?: string[] } = {},
  ): Promise<Record<string, unknown>> {
    return gitCommitActions.commitAll.call(this, workspace, options);
  }

  /** @internal */
  scopedCommitBlocker(cwd: string): Promise<string> {
    return gitCommitActions.scopedCommitBlocker.call(this, cwd);
  }

  /** @internal */
  currentRenameMap(cwd: string): Promise<Map<string, string>> {
    return gitCommitActions.currentRenameMap.call(this, cwd);
  }

  /** @internal */
  readHeadState(cwd: string): Promise<{ sha: string; ref: string; status: "born" | "unborn" | "error" }> {
    return gitCommitActions.readHeadState.call(this, cwd);
  }

  /** @internal */
  commitChangedPaths(cwd: string): Promise<string[]> {
    return gitCommitActions.commitChangedPaths.call(this, cwd);
  }

  /** @internal */
  detectHeadRace(
    cwd: string,
    head: { sha: string; ref: string; status: "born" | "unborn" | "error" },
  ): Promise<Record<string, unknown> | null> {
    return gitCommitActions.detectHeadRace.call(this, cwd, head);
  }

  /** @internal */
  commitScopedPaths(
    cwd: string,
    message: string,
    selected: string[],
    previous: string[],
  ): Promise<Record<string, unknown>> {
    return gitCommitActions.commitScopedPaths.call(this, cwd, message, selected, previous);
  }

  removeWorktree(
    workspace: WorkspaceRef | null,
    options: { worktreePath?: string; deleteBranch?: boolean; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitBaseBranch.removeWorktree.call(this, workspace, options);
  }

  readSymbolicDefaultRemoteBranch(cwd: string, remotes: Record<string, string> = {}): Promise<string> {
    return gitBaseBranch.readSymbolicDefaultRemoteBranch.call(this, cwd, remotes);
  }

  detectBestBaseBranch(
    cwd: string,
    currentBranch: string,
    upstream: string,
    branchNames: string[] = [],
    remotes: Record<string, string> = {},
    precomputedSymbolicDefault?: string,
  ): Promise<string> {
    return gitBaseBranch.detectBestBaseBranch.call(
      this,
      cwd,
      currentBranch,
      upstream,
      branchNames,
      remotes,
      precomputedSymbolicDefault,
    );
  }

  /** @internal */
  readBaseBranchDistances(
    cwd: string,
    candidates: string[],
  ): Promise<Array<{ candidate: string; distance: number }> | null> {
    return gitBaseBranch.readBaseBranchDistances.call(this, cwd, candidates);
  }

  readAheadBehindHead(cwd: string, patterns: string[]): Promise<Map<string, { ahead: number; behind: number }> | null> {
    return gitBaseBranch.readAheadBehindHead.call(this, cwd, patterns);
  }

  /** @internal */
  withBaseBranchCheck<T>(operation: () => Promise<T>): Promise<T> {
    return (gitBaseBranch.withBaseBranchCheck<T>).call(this, operation);
  }

  buildExpandedBaseBranchCandidates(
    cwd: string,
    currentBranch: string,
    upstream: string,
    branchNames: string[],
  ): Promise<string[]> {
    return gitBaseBranch.buildExpandedBaseBranchCandidates.call(this, cwd, currentBranch, upstream, branchNames);
  }

  getStashCount(cwd: string): Promise<number> {
    return gitBaseBranch.getStashCount.call(this, cwd);
  }

  stash(
    workspace: WorkspaceRef | null,
    options: {
      message?: string;
      rootPath?: string;
      includeUntracked?: boolean;
      keepIndex?: boolean;
      paths?: string[];
      allowEmptyInitialCommit?: boolean;
    } = {},
  ): Promise<Record<string, unknown>> {
    return gitStash.stash.call(this, workspace, options);
  }

  /** @internal */
  execToResult(
    cwd: string,
    args: string[],
    okSummary: string,
    failSummary: string,
    onFailure?: (combined: string) => Record<string, unknown> | null,
  ): Promise<Record<string, unknown>> {
    return gitStash.execToResult.call(this, cwd, args, okSummary, failSummary, onFailure);
  }

  runAuditedGitMutation(
    workspace: WorkspaceRef | null,
    rootPath: string,
    type:
      | "stash"
      | "stash-pop"
      | "stash-apply"
      | "stash-drop"
      | "stash-branch"
      | "stash-import"
      | "resolve-conflict"
      | "unresolve-conflict"
      | "remove-worktree"
      | "merge-into-base",
    run: (cwd: string) => Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    return gitStash.runAuditedGitMutation.call(this, workspace, rootPath, type, run);
  }

  stashPop(
    workspace: WorkspaceRef | null,
    options: { rootPath?: string; ref?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitStash.stashPop.call(this, workspace, options);
  }

  listStashes(
    workspace: WorkspaceRef | null,
    options: { rootPath?: string } = {},
  ): Promise<{ ok: boolean; stashes: StashEntry[]; summary: string }> {
    return gitStash.listStashes.call(this, workspace, options);
  }

  /** @internal */
  _resolveStashBaseCommits(
    cwd: string,
    baseShas: string[],
  ): Promise<Map<string, { baseCommit: string; baseSubject: string }>> {
    return gitStash._resolveStashBaseCommits.call(this, cwd, baseShas);
  }

  /** @internal */
  stashShowNameOnly(cwd: string, ref: string): Promise<string[]> {
    return gitStash.stashShowNameOnly.call(this, cwd, ref);
  }

  stashFiles(
    workspace: WorkspaceRef | null,
    options: { rootPath?: string; ref?: string } = {},
  ): Promise<{ ok: boolean; files: StashFile[]; baseCommit: string; summary: string }> {
    return gitStash.stashFiles.call(this, workspace, options);
  }

  /** @internal */
  refExists(cwd: string, ref: string): Promise<boolean> {
    return gitStash.refExists.call(this, cwd, ref);
  }

  stashApply(
    workspace: WorkspaceRef | null,
    options: { rootPath?: string; ref?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitStash.stashApply.call(this, workspace, options);
  }

  stashDrop(
    workspace: WorkspaceRef | null,
    options: { rootPath?: string; ref?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitStash.stashDrop.call(this, workspace, options);
  }

  stashBranch(
    workspace: WorkspaceRef | null,
    options: { rootPath?: string; ref?: string; branchName?: string; switchImmediately?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    return gitStash.stashBranch.call(this, workspace, options);
  }

  stashFileDiff(
    workspace: WorkspaceRef | null,
    options: { rootPath?: string; ref?: string; relativePath?: string } = {},
  ): Promise<unknown> {
    return gitStash.stashFileDiff.call(this, workspace, options);
  }

  stashExportPatch(
    workspace: WorkspaceRef | null,
    options: { rootPath?: string; ref?: string } = {},
  ): Promise<{ ok: boolean; patch: string; suggestedFilename: string; summary: string }> {
    return gitStash.stashExportPatch.call(this, workspace, options);
  }

  stashImportPatch(
    workspace: WorkspaceRef | null,
    options: { rootPath?: string; patch?: string; message?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitStash.stashImportPatch.call(this, workspace, options);
  }

  /** @internal */
  stashImportPatchUnlocked(
    workspace: WorkspaceRef | null,
    options: { rootPath?: string; patch?: string; message?: string },
  ): Promise<Record<string, unknown>> {
    return gitStash.stashImportPatchUnlocked.call(this, workspace, options);
  }

  listTags(
    workspace: WorkspaceRef | null,
    options: { connection?: Connection | null; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitRefs.listTags.call(this, workspace, options);
  }

  createTag(
    workspace: WorkspaceRef | null,
    options: { tagName?: string; message?: string; commit?: string; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitRefs.createTag.call(this, workspace, options);
  }

  deleteTag(
    workspace: WorkspaceRef | null,
    options: { tagName?: string; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitRefs.deleteTag.call(this, workspace, options);
  }

  pushTag(
    workspace: WorkspaceRef,
    options: { tagName?: string; connection?: Connection | null; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitRefs.pushTag.call(this, workspace, options);
  }

  pushAllTags(
    workspace: WorkspaceRef,
    options: { connection?: Connection | null; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitRefs.pushAllTags.call(this, workspace, options);
  }

  deleteRemoteTag(
    workspace: WorkspaceRef,
    options: { tagName?: string; connection?: Connection | null; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitRefs.deleteRemoteTag.call(this, workspace, options);
  }

  listBranches(
    workspace: WorkspaceRef | null,
    options: { rootPath?: string } = {},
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
    return gitRefs.listBranches.call(this, workspace, options);
  }

  deleteBranch(
    workspace: WorkspaceRef,
    options: { branch?: string; force?: boolean; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitRefs.deleteBranch.call(this, workspace, options);
  }

  deleteRemoteBranch(
    workspace: WorkspaceRef,
    options: { branch?: string; remote?: string; connection?: Connection | null; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitRefs.deleteRemoteBranch.call(this, workspace, options);
  }

  renameBranch(
    workspace: WorkspaceRef,
    options: { branch?: string; newName?: string; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitRefs.renameBranch.call(this, workspace, options);
  }

  checkoutRemoteBranch(
    workspace: WorkspaceRef,
    options: { remoteBranch?: string; localBranch?: string; reset?: boolean; rootPath?: string } = {},
  ): Promise<Record<string, unknown>> {
    return gitRefs.checkoutRemoteBranch.call(this, workspace, options);
  }

  /** @internal */
  readLocalBranchUpstream(cwd: string, branch: string): Promise<{ upstream: string } | null> {
    return gitRefs.readLocalBranchUpstream.call(this, cwd, branch);
  }

  logGraph(
    workspace: WorkspaceRef | null,
    options: {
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
    return gitRefs.logGraph.call(this, workspace, options);
  }

  restoreStridetermStash(cwd: string): Promise<string> {
    return gitRefs.restoreStridetermStash.call(this, cwd);
  }
}
