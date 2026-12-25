/// <reference types="node" />
import path from "node:path";
import { reviewProviderInfo } from "../shared/review-providers.js";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile as fsReadFile, realpath as fsRealpath, stat as fsStat } from "node:fs/promises";
import { Effect } from "effect";
import { execFileText, ProcessCommandError, spawnTextStreaming } from "./process-utils.js";
import type { GitWorktreeIntegratePayload } from "./ipc-schemas.js";
import { reportGitReadProgress, timedGitRead } from "./git-read-progress.js";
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
import { enforceGitSnapshotBudget } from "./git-cache-budget.js";
import {
  DEFAULT_OPERATION_STATE,
  createUnavailableSnapshot,
  resolveGitPath,
  parseDiffStatLine,
  mergeDiffStats,
  summarizeNameStatusEntries,
  parseGitLog,
  parseRevListCount,
  parsePorcelainV2,
  buildOperationState,
  extractErrorMessage,
  uniqueByPath,
  mapStatusForLegacy,
} from "./git-parsers.js";
import type {
  StashEntry,
  StashFile,
  OperationProgress,
  OperationSides,
  OperationCurrentCommit,
} from "./git-parsers.js";
import {
  SHARED_REF_READ_MAX_AGE_MS,
  SHARED_REF_READ_REPOSITORIES,
  TRANSIENT_GIT_ERROR_RE,
  describeSnapshotState,
  snapshotRevision,
  type GitExecResult,
  type GitEnv,
  type Connection,
  type CheckoutIdentity,
  type WriteActionOptions,
  type LogGitAuditOptions,
  type WorkspaceRef,
  workspaceSnapshotContext,
  spellCheckoutRoot,
} from "./git-manager-support.js";
import * as gitConflicts from "./git-conflicts.js";
import * as gitDiffStaging from "./git-diff-staging.js";
import * as gitStash from "./git-stash.js";
import * as gitRefs from "./git-refs.js";
import * as gitSyncActions from "./git-sync-actions.js";
import * as gitCommitActions from "./git-commit-actions.js";
import * as gitBaseBranch from "./git-base-branch.js";
import * as gitInspect from "./git-inspect.js";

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
  private inspectFlights = new Map<string, Promise<Record<string, unknown>>>();
  private inspectGenerations = new Map<string, number>();
  private workspaceFlightKeys = new Map<string, string>();
  private workspacePhysicalKeys = new Map<string, string>();
  private physicalGenerations = new Map<string, number>();
  private physicalContentRevisions = new Map<string, number>();
  private physicalSnapshotCache = new Map<string, SnapshotCacheEntry>();
  private physicalIdentityCache = new Map<string, Promise<CheckoutIdentity>>();
  private checkoutWatch: GitCheckoutWatch | null = null;
  private interestedWorkspaces: WorkspaceRef[] = [];
  private notRepositoryKeys = new Set<string>();
  private unsubscribeGitLocks: (() => void) | null = null;
  private watchedBindings = new Map<string, Array<{ workspace: WorkspaceRef; root: string }>>();
  private knownBindings = new Map<
    string,
    Array<{
      workspace: WorkspaceRef;
      root: string;
      identity: CheckoutIdentity;
    }>
  >();
  private interestedGeneration = 0;
  private registrationGeneration = 0;
  private registeredWorkspaces = new Map<string, WorkspaceRef>();
  private registrationEnabled = false;
  private disposed = false;
  private dirtyScopes = new Map<string, "status" | "refs" | "all">();
  private statusReads = new Map<
    string,
    { at: number; generation: number; task: Promise<GitExecResult>; bytes?: number }
  >();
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
  private memoryBudget = { retainedBytes: 0, overBudget: false, evictedKeys: [] as string[] };
  private mutationRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private mutationRefreshKeys = new Set<string>();
  private configurationFiles = new Map<string, string[]>();
  private configurationFlights = new Map<string, Promise<string>>();
  private watchReasons = new Map<string, string>();
  private persistedRevisions = new Map<string, { revision: string; at: number }>();
  private persistenceWarningAt = -Infinity;
  private snapshotGenerations = new WeakMap<
    Record<string, unknown>,
    { workspace: number; physicalKey?: string; physical: number }
  >();
  /** @internal */
  mutationScope = new AsyncLocalStorage<GitInvalidationScope>();
  private commonMetadataReads = new Map<
    string,
    Map<"branches" | "worktrees" | "stash", { at: number; task: Promise<GitExecResult>; bytes?: number }>
  >();
  private rawReadBytes = 0;
  private refsGenerations = new Map<string, number>();
  private sharedRefReads = new Map<
    string,
    Map<string, { generation: number; at: number; task: Promise<GitExecResult> }>
  >();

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
  private logInvalidation(key: string, scope: GitInvalidationScope, paths: string[], reason: string): void {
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

  private scheduleMutationRefresh(key: string): void {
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
    if (!workspaceId) {
      for (const key of new Set([
        ...this.snapshotCache.keys(),
        ...this.snapshots.keys(),
        ...this.workspaceFlightKeys.keys(),
      ])) {
        this.inspectGenerations.set(key, (this.inspectGenerations.get(key) || 0) + 1);
        const physicalKey = this.workspacePhysicalKeys.get(key);
        if (physicalKey) this.mergeDirtyScope(physicalKey, scope);
        if (physicalKey)
          this.physicalGenerations.set(physicalKey, (this.physicalGenerations.get(physicalKey) || 0) + 1);
      }
      this.snapshotCache.clear();
      this.physicalSnapshotCache.clear();
      return;
    }
    if (rootPath) {
      const key = this._cacheKey(workspaceId, rootPath);
      this.inspectGenerations.set(key, (this.inspectGenerations.get(key) || 0) + 1);
      const physicalKey = this.workspacePhysicalKeys.get(key);
      if (physicalKey) this.markPhysicalDirty(physicalKey, scope);
      this.snapshotCache.delete(key);
    } else {
      // Delete all cache entries for this workspace (prefix match)
      const dirtiedPhysicalKeys = new Set<string>();
      for (const key of new Set([
        ...this.snapshotCache.keys(),
        ...this.snapshots.keys(),
        ...this.workspaceFlightKeys.keys(),
      ])) {
        if (key === workspaceId || key.startsWith(`${workspaceId}:`)) {
          this.inspectGenerations.set(key, (this.inspectGenerations.get(key) || 0) + 1);
          const physicalKey = this.workspacePhysicalKeys.get(key);
          if (physicalKey && !dirtiedPhysicalKeys.has(physicalKey)) {
            dirtiedPhysicalKeys.add(physicalKey);
            this.markPhysicalDirty(physicalKey, scope);
          }
          this.snapshotCache.delete(key);
        }
      }
      for (const key of this.snapshots.keys())
        if (key === workspaceId || key.startsWith(`${workspaceId}:`))
          this.inspectGenerations.set(key, (this.inspectGenerations.get(key) || 0) + 1);
      for (const key of this.inspectFlights.keys())
        if (key === workspaceId || key.startsWith(`${workspaceId}:`))
          this.inspectGenerations.set(key, (this.inspectGenerations.get(key) || 0) + 1);
      for (const [workspaceKey, flightKey] of this.workspaceFlightKeys)
        if (workspaceKey === workspaceId || workspaceKey.startsWith(`${workspaceId}:`))
          this.inspectGenerations.set(workspaceKey, (this.inspectGenerations.get(workspaceKey) || 0) + 1);
    }
  }

  private bumpContentRevision(workspaceId: string, rootPath: string): void {
    const physicalKey = this.workspacePhysicalKeys.get(this._cacheKey(workspaceId, rootPath));
    if (physicalKey)
      this.physicalContentRevisions.set(physicalKey, (this.physicalContentRevisions.get(physicalKey) || 0) + 1);
  }

  private invalidatePhysicalSnapshots(physicalKey: string): void {
    for (const key of this.physicalSnapshotCache.keys())
      if (key === physicalKey || key.startsWith(`${physicalKey}|`)) this.physicalSnapshotCache.delete(key);
  }

  private markPhysicalDirty(physicalKey: string, scope: "status" | "refs" | "all"): void {
    this.mergeDirtyScope(physicalKey, scope);
    this.physicalGenerations.set(physicalKey, (this.physicalGenerations.get(physicalKey) || 0) + 1);
    this.invalidatePhysicalSnapshots(physicalKey);
    for (const [workspaceKey, key] of this.workspacePhysicalKeys) {
      if (key === physicalKey) this.snapshotCache.delete(workspaceKey);
    }
  }

  private mergeDirtyScope(physicalKey: string, scope: GitInvalidationScope): void {
    const previous = this.dirtyScopes.get(physicalKey);
    this.dirtyScopes.set(physicalKey, !previous || previous === scope ? scope : "all");
    if (scope !== "status") {
      const common = this.knownBindings.get(physicalKey)?.[0]?.identity.commonDir;
      if (common) {
        this.commonMetadataReads.delete(common);
        this.refsGenerations.set(common, (this.refsGenerations.get(common) || 0) + 1);
      }
    }
  }

  private bindingIsCurrent(workspace: WorkspaceRef, root: string | null): boolean {
    if (this.disposed) return false;
    if (!this.registrationEnabled) return true;
    const registered = this.registeredWorkspaces.get(workspace.id);
    if (!registered) return false;
    if (registered !== workspace && workspaceSnapshotContext(registered) !== workspaceSnapshotContext(workspace))
      return false;
    const roots = registered.gitRoots?.length ? registered.gitRoots : [registered.cwd || null];
    return roots.includes(root || null);
  }

  /** Every write to the published `snapshots` map, logged when the state the UI shows changes. */
  private publishSnapshot(key: string, snapshot: Record<string, unknown>, source: string): void {
    const from = describeSnapshotState(this.snapshots.get(key));
    const to = describeSnapshotState(snapshot);
    this.snapshots.set(key, snapshot);
    if (from !== to)
      log.debug("git snapshot state", {
        workspaceId: snapshot.workspaceId,
        rootPath: snapshot.rootPath || snapshot.cwd || null,
        source,
        from,
        to,
        branch: snapshot.branch || "",
        dirtyCount: snapshot.dirtyCount ?? null,
      });
  }

  private snapshotFromCacheEntry(
    workspace: WorkspaceRef,
    root: string | null,
    entry: GitCacheEntry,
  ): Record<string, unknown> {
    const summary = entry.summary;
    // The disk row is shared by the checkout. Its file status is common to all
    // workspaces, while comparisons can belong to a different PR or quickfix.
    const detail = entry.detail?.workspaceContext === workspaceSnapshotContext(workspace) ? entry.detail : undefined;
    const stored =
      entry.status && typeof entry.status === "object" && !Array.isArray(entry.status)
        ? (entry.status as Record<"staged" | "unstaged" | "untracked" | "conflicts", unknown[] | undefined>)
        : null;
    const files = stored
      ? {
          staged: (stored.staged || []) as ReturnType<typeof parsePorcelainV2>["staged"],
          unstaged: (stored.unstaged || []) as ReturnType<typeof parsePorcelainV2>["unstaged"],
          untracked: (stored.untracked || []) as ReturnType<typeof parsePorcelainV2>["untracked"],
          conflicts: (stored.conflicts || []) as ReturnType<typeof parsePorcelainV2>["conflicts"],
        }
      : null;
    const snapshot: Record<string, unknown> = {
      ...detail,
      workspaceId: workspace.id,
      projectId: workspace.id,
      cwd: root,
      rootPath: root,
      available: true,
      branch: summary.branch || "",
      upstream: summary.upstream || "",
      upstreamGone: summary.upstreamGone === true,
      aheadCount: summary.ahead || 0,
      behindCount: summary.behind || 0,
      dirtyCount: summary.dirtyCount || 0,
      dirty: (summary.dirtyCount || 0) > 0,
      headOid: summary.headOid || "",
      ...(files
        ? {
            ...files,
            status: mapStatusForLegacy(files.staged, files.unstaged, files.untracked),
            ...(detail?.changes
              ? {}
              : {
                  changes: {
                    staged: { name: "Staged", files: files.staged },
                    unstaged: { name: "Unstaged", files: [...files.unstaged, ...files.conflicts] },
                    untracked: { name: "Untracked", files: files.untracked },
                  },
                }),
          }
        : {}),
      stale: true,
      verified: false,
      cached: true,
      summaryOnly: !detail,
      refreshing: false,
      error: "",
      lastUpdatedAt: new Date(entry.validatedAt).toISOString(),
    };
    snapshot.dataRevision = snapshotRevision(snapshot);
    return snapshot;
  }

  private async inspectCached(
    workspace: WorkspaceRef,
    key: string,
    root: string | null,
    now: number,
    retry = 0,
  ): Promise<Record<string, unknown>> {
    if (!this.bindingIsCurrent(workspace, root)) return createUnavailableSnapshot(workspace);
    const context = workspaceSnapshotContext(workspace);
    const cached = this.snapshotCache.get(key);
    if (
      cached &&
      cached.snapshot.workspaceContext === context &&
      !cached.snapshot.stale &&
      now - cached.at < this.snapshotCacheTtlMs
    ) {
      this.cacheMetrics.hits++;
      return cached.snapshot;
    }
    this.cacheMetrics.misses++;
    const generation = this.inspectGenerations.get(key) || 0;
    let previous = this.snapshots.get(key) || cached?.snapshot;
    if (previous?.workspaceContext !== undefined && previous.workspaceContext !== context) previous = undefined;
    if (!previous && this.bindingIsCurrent(workspace, root)) {
      const loading: Record<string, unknown> = {
        ...createUnavailableSnapshot(workspace),
        rootPath: root,
        refreshing: true,
        stale: true,
        error: "",
      };
      loading.dataRevision = snapshotRevision(loading);
      this.publishSnapshot(key, loading, "cold-refresh");
      this.emit("freshness", { workspaceId: workspace.id, rootPath: root, stale: true, refreshing: true });
    }
    let identity = null as Awaited<ReturnType<GitManager["physicalIdentity"]>> | null;
    if (root) {
      try {
        identity = await this.physicalIdentity(root);
      } catch (error) {
        const message = extractErrorMessage(error);
        if (previous) {
          this.emit("freshness", { workspaceId: workspace.id, rootPath: root, stale: true, error: message });
          return { ...previous, stale: true, refreshError: message };
        }
        log.warn("git identity resolution failed", {
          workspaceId: workspace.id,
          rootPath: root,
          err: redactSecrets(message),
        });
      }
    }
    if (!this.bindingIsCurrent(workspace, root)) return previous || createUnavailableSnapshot(workspace);
    if (identity && previous?.physicalIdentityToken && previous.physicalIdentityToken !== identity.token) {
      const oldPhysicalKey = this.workspacePhysicalKeys.get(key);
      if (oldPhysicalKey)
        this.physicalGenerations.set(oldPhysicalKey, (this.physicalGenerations.get(oldPhysicalKey) || 0) + 1);
      if (oldPhysicalKey) this.invalidatePhysicalSnapshots(oldPhysicalKey);
      this.inspectGenerations.set(key, (this.inspectGenerations.get(key) || 0) + 1);
      this.snapshotCache.delete(key);
      this.snapshots.delete(key);
      previous = undefined;
    }
    if (identity) this.workspacePhysicalKeys.set(key, identity.key);
    if (identity && this.cacheStore && (!previous || previous.verified === false)) {
      const entry = await this.cacheStore
        .read({ checkoutRoot: identity.root, gitDir: identity.gitDir, commonDir: identity.commonDir })
        .catch(() => null);
      if (entry) {
        previous = this.snapshotFromCacheEntry(workspace, root, entry);
        // The inspect usually starts before `hydrateRegisteredWorkspaces` has read the store, and
        // its placeholder then blocks the hydration: list the last-known state now instead of a
        // spinner for the whole verification.
        const published = this.snapshots.get(key);
        if (this.bindingIsCurrent(workspace, root) && (!published || (published.refreshing && !published.available))) {
          this.publishSnapshot(key, previous, "cache-restore");
          this.snapshotCache.set(key, { at: 0, snapshot: previous });
          this.emit("updated", this.getWorkspaceMap());
        }
      } else if (previous?.verified === false) {
        previous = undefined;
        this.snapshots.delete(key);
        this.snapshotCache.delete(key);
      }
    }
    const physicalGeneration = identity ? this.physicalGenerations.get(identity.key) || 0 : 0;
    if (identity && root) {
      const bindings = this.knownBindings.get(identity.key) || [];
      if (!bindings.some((binding) => binding.workspace.id === workspace.id && binding.root === root))
        bindings.push({ workspace, root, identity });
      this.knownBindings.set(identity.key, bindings);
      if (
        this.gitReadPriority.getStore() === "background" &&
        (sharedReviewGitLocks.isCommonHeld(identity.commonDir) ||
          sharedReviewGitLocks.isWorktreeHeld(identity.root) ||
          sharedReviewGitLocks.isWorktreeHeld(identity.checkoutRoot))
      ) {
        return previous
          ? { ...previous, stale: true }
          : { workspaceId: workspace.id, rootPath: root, available: false, stale: true };
      }
    }
    if (
      retry === 0 &&
      ((this.inspectGenerations.get(key) || 0) !== generation ||
        (identity && (this.physicalGenerations.get(identity.key) || 0) !== physicalGeneration))
    )
      return this.inspectCached(workspace, key, root, this.now().getTime(), 1);
    const flightKey = identity ? `${identity.key}|${context}` : key;
    this.workspaceFlightKeys.set(key, flightKey);
    const physicalCached = identity ? this.physicalSnapshotCache.get(flightKey) : null;
    if (
      physicalCached &&
      !physicalCached.snapshot.stale &&
      !physicalCached.snapshot.error &&
      !physicalCached.snapshot.refreshError &&
      now - physicalCached.at < this.snapshotCacheTtlMs
    ) {
      const snapshot = {
        ...physicalCached.snapshot,
        workspaceId: workspace.id,
        projectId: workspace.id,
        cwd: root,
        rootPath: root,
      };
      this.snapshotGenerations.set(snapshot, {
        workspace: generation,
        physicalKey: identity?.key,
        physical: physicalGeneration,
      });
      this.snapshotCache.set(key, { at: physicalCached.at, snapshot });
      if (identity) this.writePersistentSnapshot(identity, snapshot);
      return snapshot;
    }
    const flight = this.inspectFlights.get(flightKey);
    if (flight) this.cacheMetrics.joinedReads++;
    if (flight)
      return flight.then((snapshot) => {
        const currentGeneration = identity ? this.physicalGenerations.get(identity.key) || 0 : 0;
        const invalidated = Boolean(identity) && currentGeneration !== physicalGeneration;
        const projected: Record<string, unknown> = {
          ...snapshot,
          workspaceId: workspace.id,
          projectId: workspace.id,
          cwd: root,
          rootPath: root,
          ...(invalidated ? { stale: true } : {}),
        };
        this.snapshotGenerations.set(projected, {
          workspace: generation,
          physicalKey: identity?.key,
          physical: physicalGeneration,
        });
        if (this.bindingIsCurrent(workspace, root)) {
          this.snapshotCache.set(key, { at: this.now().getTime(), snapshot: projected });
          if (invalidated) {
            if (identity && this.watchedBindings.has(identity.key)) this.scheduleMutationRefresh(identity.key);
          } else if (identity && !projected.error && !projected.refreshError) {
            this.writePersistentSnapshot(identity, projected);
          }
        }
        return projected;
      });
    let consumedScope: GitInvalidationScope | undefined;
    const task = timedGitRead(async () => {
      const scope = identity ? this.dirtyScopes.get(identity.key) : undefined;
      consumedScope = scope;
      if (identity) this.dirtyScopes.delete(identity.key);
      const logMode = (mode: "metadata" | "status" | "full") =>
        log.debug("git refresh mode", {
          workspaceId: workspace.id,
          rootPath: root,
          reason: this.refreshReason.getStore() || "ensure",
          scope: scope || null,
          hasStateToken: Boolean(previous?.stateToken),
          mode,
        });
      if (root && previous?.stateToken && scope === "refs") {
        logMode("metadata");
        return this.refreshMetadata(workspace, root, previous);
      }
      const statusOnly =
        root && previous?.stateToken && !previous.error && scope !== "all"
          ? await this.refreshStatusOnly(workspace, root, previous, identity?.root || root)
          : null;
      logMode(statusOnly ? "status" : "full");
      return statusOnly || this._inspectRoot(workspace, root);
    }, "Git refresh timed out. The repository may be unavailable.")
      .then(async (snapshot) => {
        if (!this.bindingIsCurrent(workspace, root)) return snapshot;
        const invalidated =
          (this.inspectGenerations.get(key) || 0) !== generation ||
          Boolean(identity && (this.physicalGenerations.get(identity.key) || 0) !== physicalGeneration);
        if (invalidated)
          this.emit("freshness", {
            workspaceId: workspace.id,
            rootPath: root,
            stale: true,
            reason: "invalidated-during-refresh",
          });
        const previous = this.snapshots.get(key) || cached?.snapshot;
        const failed = Boolean(snapshot.error) && previous?.available === true && !previous.error;
        const result = failed ? { ...previous, refreshError: snapshot.error, stale: true } : snapshot;
        if (failed)
          this.emit("freshness", { workspaceId: workspace.id, rootPath: root, stale: true, error: snapshot.error });
        const stable: Record<string, unknown> = {
          ...result,
          ...(invalidated ? { stale: true } : {}),
          workspaceContext: context,
          physicalIdentityToken: identity?.token || result.physicalIdentityToken,
          refreshing: false,
          contentRevision: identity ? this.physicalContentRevisions.get(identity.key) || 0 : 0,
        };
        stable.dataRevision = snapshotRevision(stable);
        this.snapshotGenerations.set(stable, {
          workspace: generation,
          physicalKey: identity?.key,
          physical: physicalGeneration,
        });
        this.snapshotCache.set(key, { at: this.now().getTime(), snapshot: stable });
        if (identity && !stable.stale && !stable.error && !stable.refreshError)
          this.physicalSnapshotCache.set(flightKey, {
            at: this.now().getTime(),
            snapshot: stable,
            physicalKey: identity.key,
          });
        if (identity && snapshot.error && consumedScope) this.mergeDirtyScope(identity.key, consumedScope);
        if (identity && invalidated && this.watchedBindings.has(identity.key))
          this.scheduleMutationRefresh(identity.key);
        if (identity && !stable.error && !stable.refreshError) this.writePersistentSnapshot(identity, stable);
        return stable;
      })
      .catch((error: unknown) => {
        const message = redactSecrets(extractErrorMessage(error));
        log.warn("git refresh failed", { workspaceId: workspace.id, rootPath: root, err: message });
        if (identity && consumedScope) this.mergeDirtyScope(identity.key, consumedScope);
        return previous
          ? { ...previous, stale: true, refreshError: message }
          : createUnavailableSnapshot(workspace, message);
      })
      .finally(() => {
        if (this.inspectFlights.get(flightKey) === task) this.inspectFlights.delete(flightKey);
        if (this.workspaceFlightKeys.get(key) === flightKey) this.workspaceFlightKeys.delete(key);
      });
    this.inspectFlights.set(flightKey, task);
    return task;
  }

  private physicalIdentity(root: string): Promise<CheckoutIdentity> {
    return timedGitRead(() => this.resolvePhysicalIdentity(root), "Git checkout discovery timed out.", 15_000);
  }

  private async resolvePhysicalIdentity(root: string): Promise<CheckoutIdentity> {
    let cached = this.physicalIdentityCache.get(root);
    if (cached) {
      const identity = await cached;
      const token = await this.identityFilesystemToken(identity.root, identity.gitDir, identity.commonDir);
      if (token === identity.token && !(await this.hasCloserCheckout(root, identity.root))) return identity;
      this.physicalIdentityCache.delete(root);
    }
    cached = this.physicalIdentityCache.get(root);
    if (!cached) {
      cached = (async () => {
        const resolvedRoot = await fsRealpath(root).catch(() => path.resolve(root));
        const [topResult, gitDirResult, commonDirResult] = await Promise.all([
          this.execGit(resolvedRoot, ["rev-parse", "--show-toplevel"]),
          this.execGit(resolvedRoot, ["rev-parse", "--absolute-git-dir"]),
          this.execGit(resolvedRoot, ["rev-parse", "--git-common-dir"]),
        ]);
        if (!topResult?.stdout || !gitDirResult?.stdout || !commonDirResult?.stdout) {
          if (this.execGitImpl)
            return {
              key: resolvedRoot,
              root: resolvedRoot,
              checkoutRoot: path.resolve(root),
              gitDir: path.join(resolvedRoot, ".git"),
              commonDir: path.join(resolvedRoot, ".git"),
              token: resolvedRoot,
            };
          throw new Error("Unable to resolve Git checkout identity.");
        }
        const resolveCanonicalPath = async (value: string): Promise<string> =>
          fsRealpath(value).catch((error) => {
            if (this.execGitImpl) return path.resolve(value);
            throw error;
          });
        const realRoot = await resolveCanonicalPath(topResult.stdout.trim());
        const gitDirValue = gitDirResult?.stdout || ".git";
        const commonDirValue = commonDirResult?.stdout || ".git";
        const gitDir = await resolveCanonicalPath(resolveGitPath(realRoot, gitDirValue));
        const commonDir = await resolveCanonicalPath(resolveGitPath(resolvedRoot, commonDirValue));
        const token = await this.identityFilesystemToken(realRoot, gitDir, commonDir);
        const canonical = [realRoot, gitDir, commonDir, token].join("\0");
        const checkoutRoot = await spellCheckoutRoot(root, resolvedRoot, realRoot);
        return { key: canonical, root: realRoot, checkoutRoot, gitDir, commonDir, token };
      })();
      this.physicalIdentityCache.set(root, cached!);
      if (this.physicalIdentityCache.size > 256)
        this.physicalIdentityCache.delete(this.physicalIdentityCache.keys().next().value!);
      void cached!.catch(() => {
        if (this.physicalIdentityCache.get(root) === cached) this.physicalIdentityCache.delete(root);
      });
    }
    return cached!;
  }

  private async hasCloserCheckout(requested: string, checkout: string): Promise<boolean> {
    let current = await fsRealpath(requested).catch(() => path.resolve(requested));
    const expected = path.resolve(checkout);
    while (path.resolve(current) !== expected) {
      const relative = path.relative(expected, current);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return true;
      try {
        await fsStat(path.join(current, ".git"));
        return true;
      } catch (error) {
        if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code || "")) throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) return true;
      current = parent;
    }
    return false;
  }

  /** @internal */
  async workingDirectory(cwd: string): Promise<string> {
    if (!cwd) return cwd;
    if (this.execGitImpl && !this.physicalIdentityCache.has(cwd)) {
      const realCwd = await fsRealpath(cwd).catch(() => "");
      if (!realCwd) return cwd;
      let current = realCwd;
      while (current) {
        try {
          await fsStat(path.join(current, ".git"));
          return spellCheckoutRoot(cwd, realCwd, current);
        } catch (error) {
          if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code || "")) throw error;
        }
        const parent = path.dirname(current);
        if (parent === current) return cwd;
        current = parent;
      }
    }
    try {
      return (await this.physicalIdentity(cwd)).checkoutRoot;
    } catch (error) {
      if (this.execGitImpl) return cwd;
      throw error;
    }
  }

  private async identityFilesystemToken(root: string, gitDir: string, commonDir: string): Promise<string> {
    const stamp = async (target: string) => {
      const info = await fsStat(target);
      return `${info.dev}:${info.ino}:${info.birthtimeMs}`;
    };
    const dotGitPath = path.join(root, ".git");
    try {
      const dotGitInfo = await fsStat(dotGitPath);
      let pointer = "";
      if (dotGitInfo.isFile()) pointer = await fsReadFile(dotGitPath, "utf8");
      const [gitStamp, commonStamp] = await Promise.all([stamp(gitDir), stamp(commonDir)]);
      return createHash("sha256")
        .update(
          `${dotGitInfo.dev}:${dotGitInfo.ino}:${dotGitInfo.birthtimeMs}\0${pointer}\0${gitStamp}\0${commonStamp}`,
        )
        .digest("hex");
    } catch (error) {
      if (this.execGitImpl) return createHash("sha256").update(`${root}\0${gitDir}\0${commonDir}`).digest("hex");
      throw error;
    }
  }

  private async hydrateRegisteredWorkspaces(workspaces: WorkspaceRef[], generation: number): Promise<void> {
    if (!this.cacheStore) return;
    const pending: Promise<void>[] = [];
    let changed = false;
    for (const workspace of workspaces) {
      const roots = (workspace.gitRoots?.length ? workspace.gitRoots : [workspace.cwd]).filter(Boolean) as string[];
      for (const root of roots) {
        const key = this._cacheKey(workspace.id, root);
        if (this.snapshots.has(key)) continue;
        pending.push(
          Promise.resolve()
            .then(() => this.cacheStore!.readByRoot(path.resolve(root)))
            .then((entry) => {
              if (
                !entry ||
                generation !== this.registrationGeneration ||
                !this.bindingIsCurrent(workspace, root) ||
                this.snapshots.has(key)
              )
                return;
              const snapshot = this.snapshotFromCacheEntry(workspace, root, entry);
              this.publishSnapshot(key, snapshot, "hydrate");
              this.snapshotCache.set(key, { at: 0, snapshot });
              changed = true;
            })
            .catch(() => {}),
        );
      }
    }
    await Promise.all(pending);
    if (changed && generation === this.registrationGeneration && !this.disposed)
      this.emit("updated", this.getWorkspaceMap());
  }

  async registerWorkspaces(workspaces: WorkspaceRef[] = []): Promise<void> {
    if (this.disposed) return;
    const generation = ++this.registrationGeneration;
    this.registrationEnabled = true;
    for (const workspace of workspaces) {
      const previous = this.registeredWorkspaces.get(workspace.id);
      if (
        previous &&
        JSON.stringify([previous.cwd, previous.gitRoots, workspaceSnapshotContext(previous)]) !==
          JSON.stringify([workspace.cwd, workspace.gitRoots, workspaceSnapshotContext(workspace)])
      )
        this.invalidateSnapshotCache(workspace.id);
    }
    this.registeredWorkspaces = new Map(
      workspaces.filter((workspace) => workspace?.id).map((workspace) => [workspace.id, workspace]),
    );
    const wanted = new Set<string>();
    const wantedRoots = new Set<string>();
    for (const workspace of workspaces) {
      const roots = workspace.gitRoots?.length ? workspace.gitRoots : [workspace.cwd || null];
      for (const root of roots) {
        wanted.add(this._cacheKey(workspace.id, root));
        if (root) wantedRoots.add(root);
      }
    }
    for (const key of new Set([
      ...this.snapshots.keys(),
      ...this.snapshotCache.keys(),
      ...this.workspacePhysicalKeys.keys(),
    ])) {
      if (wanted.has(key)) continue;
      this.inspectGenerations.set(key, (this.inspectGenerations.get(key) || 0) + 1);
      this.snapshots.delete(key);
      this.snapshotCache.delete(key);
      this.workspacePhysicalKeys.delete(key);
    }
    for (const [key, bindings] of this.knownBindings) {
      const current = bindings.filter(({ workspace, root }) => wanted.has(this._cacheKey(workspace.id, root)));
      if (current.length) this.knownBindings.set(key, current);
      else {
        this.knownBindings.delete(key);
        this.invalidatePhysicalSnapshots(key);
        this.statusReads.delete(key);
      }
    }
    for (const root of this.physicalIdentityCache.keys())
      if (!wantedRoots.has(root)) this.physicalIdentityCache.delete(root);
    const configuredRoots = new Set([...wantedRoots].map((root) => path.resolve(root)));
    for (const bindings of this.knownBindings.values()) configuredRoots.add(path.resolve(bindings[0].identity.root));
    for (const root of this.configurationFiles.keys())
      if (!configuredRoots.has(root)) this.configurationFiles.delete(root);
    for (const key of this.inspectGenerations.keys())
      if (!wanted.has(key) && !this.workspaceFlightKeys.has(key)) this.inspectGenerations.delete(key);
    await this.hydrateRegisteredWorkspaces(workspaces, generation);
  }

  async setInterestedWorkspaces(workspaces: WorkspaceRef[] = []): Promise<void> {
    if (this.disposed) return;
    const generation = ++this.interestedGeneration;
    this.interestedWorkspaces = workspaces;
    if (!workspaces.length) {
      this.watchedBindings.clear();
      this.checkoutWatch?.setTargets([]);
      return;
    }
    const targets = new Map<
      string,
      { key: string; root: string; gitDir: string; commonDir: string; notRepository?: boolean }
    >();
    const watchedBindings = new Map<string, Array<{ workspace: WorkspaceRef; root: string }>>();
    for (const workspace of workspaces) {
      if (!workspace || workspace.kind === "docker") continue;
      const roots = (workspace.gitRoots?.length ? workspace.gitRoots : [workspace.cwd]).filter(Boolean) as string[];
      for (const root of roots) {
        try {
          const identity = await this.physicalIdentity(root);
          targets.set(identity.key, identity);
          const previous = this.getSnapshot(workspace.id, root);
          if (previous?.physicalIdentityToken && previous.physicalIdentityToken !== identity.token)
            this.invalidateSnapshotCache(workspace.id, root);
          const bindings = watchedBindings.get(identity.key) || [];
          bindings.push({ workspace, root });
          watchedBindings.set(identity.key, bindings);
        } catch {
          const key = `unavailable:${path.resolve(root)}`;
          const hasMetadata = await fsStat(path.join(root, ".git")).then(
            () => true,
            () => false,
          );
          targets.set(key, {
            key,
            root,
            gitDir: path.join(root, ".git"),
            commonDir: path.join(root, ".git"),
            notRepository: !hasMetadata,
          });
          watchedBindings.set(key, [{ workspace, root }]);
        }
      }
    }
    if (generation !== this.interestedGeneration || this.disposed) return;
    this.watchedBindings = watchedBindings;
    this.notRepositoryKeys = new Set(
      [...targets.values()].filter((target) => target.notRepository).map(({ key }) => key),
    );
    this.checkoutWatch ??= new GitCheckoutWatch({
      onInvalidate: (key, scope, paths, reason) => {
        this.logInvalidation(key, scope, paths, reason);
        this.watchReasons.set(key, reason);
        this.markPhysicalDirty(key, scope);
        if ((reason === "watch" || reason === "recovery") && paths.length > 0)
          this.physicalContentRevisions.set(key, (this.physicalContentRevisions.get(key) || 0) + 1);
        for (const { workspace, root } of this.watchedBindings.get(key) || []) {
          this.emit("invalidated", { workspaceId: workspace.id, rootPath: root, scope, paths, reason });
        }
      },
      onRefresh: async (key) => {
        const bindings = this.watchedBindings.get(key) || [];
        if (bindings.length) {
          await this.refreshWorkspaces(
            bindings.map(({ workspace, root }) => ({ ...workspace, cwd: root, gitRoots: [root] })),
            { reason: this.watchReasons.get(key) || "watch" },
          );
          this.watchReasons.delete(key);
          if (this.notRepositoryKeys.has(key))
            void this.setInterestedWorkspaces(this.interestedWorkspaces).catch(() => {});
          for (const { workspace, root } of bindings) {
            const snapshot = this.getSnapshot(workspace.id, root);
            if (snapshot?.refreshError || snapshot?.error)
              throw new Error(String(snapshot.refreshError || snapshot.error));
          }
        }
      },
      classifyIgnored: (target, directories) =>
        this.refreshReason.run("ignore-check", () =>
          this.gitReadPriority.run("background", () => this.ignoredDirectories(target.root, directories)),
        ),
    });
    this.checkoutWatch.setTargets([...targets.values()].map((target) => ({ ...target, key: target.key })));
  }

  private async ignoredDirectories(root: string, directories: string[]): Promise<string[]> {
    const ignored = await this.execGit(root, [
      "-c",
      "core.quotePath=false",
      "check-ignore",
      "--",
      ...directories.map((directory) => `${directory}/`),
    ]).then(
      ({ stdout }) =>
        stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((entry) => entry.replace(/\/$/, "")),
      (error: unknown) => {
        if (error instanceof ProcessCommandError && error.exitCode === 1) return [];
        throw error;
      },
    );
    if (!ignored.length) return [];
    // A force-added file inside an ignored directory is still tracked, and its edits still count.
    const { stdout } = await this.execGit(root, [
      "ls-files",
      "-z",
      "--",
      ...ignored.map((directory) => `${directory}/`),
    ]);
    const tracked = stdout.split("\0").filter(Boolean);
    return ignored.filter((directory) => !tracked.some((file) => file.startsWith(`${directory}/`)));
  }

  dispose(): void {
    this.disposed = true;
    this.interestedGeneration++;
    this.registrationGeneration++;
    if (this.mutationRefreshTimer) clearTimeout(this.mutationRefreshTimer);
    this.mutationRefreshTimer = null;
    this.mutationRefreshKeys.clear();
    this.checkoutWatch?.dispose();
    this.checkoutWatch = null;
    this.unsubscribeGitLocks?.();
    this.unsubscribeGitLocks = null;
    this.gitProcessScheduler.stopBackground();
    this.watchedBindings.clear();
    this.statusReads.clear();
    this.commonMetadataReads.clear();
    this.sharedRefReads.clear();
    this.configurationFiles.clear();
  }

  getProcessStats() {
    this.trimRawReadCaches();
    return {
      ...this.gitProcessScheduler.getStats(),
      cache: { ...this.cacheMetrics },
      memory: {
        retainedBytes: this.memoryBudget.retainedBytes,
        rawReadBytes: this.rawReadBytes,
        overBudget: this.memoryBudget.overBudget,
      },
      watches: this.checkoutWatch?.getStats() || { targets: 0, watchers: 0, refreshing: 0 },
    };
  }

  /** @internal */
  readStatus(root: string): Promise<GitExecResult> {
    const background = this.gitReadPriority.getStore() === "background";
    const physical = [...this.knownBindings.entries()].find(([, bindings]) =>
      bindings.some((binding) => path.resolve(binding.root) === path.resolve(root)),
    );
    const key = physical?.[0] || path.resolve(root);
    const generation = this.physicalGenerations.get(key) || 0;
    const cached = this.statusReads.get(key);
    if (
      background &&
      cached &&
      cached.generation === generation &&
      this.now().getTime() - cached.at < this.snapshotCacheTtlMs
    )
      return cached.task;
    const task = this.execGit(root, [
      "--no-optional-locks",
      "status",
      "--porcelain=v2",
      "--branch",
      "-z",
      "--untracked-files=all",
    ]);
    if (background) {
      const entry: { at: number; generation: number; task: Promise<GitExecResult>; bytes?: number } = {
        at: this.now().getTime(),
        generation,
        task,
      };
      this.statusReads.set(key, entry);
      void task.then(
        (result) => {
          entry.bytes = Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr);
          this.trimRawReadCaches();
        },
        () => {},
      );
      void task.catch(() => {
        if (this.statusReads.get(key) === entry) this.statusReads.delete(key);
      });
      if (this.statusReads.size > 128) this.statusReads.delete(this.statusReads.keys().next().value!);
    }
    return task;
  }

  /** @internal */
  readConfigurationToken(root: string, discover: boolean): Promise<string> {
    const key = path.resolve(root);
    const flight = this.configurationFlights.get(key);
    if (flight) return flight;
    const task = (async () => {
      let files = this.configurationFiles.get(key);
      if (!files || discover) {
        const result = await this.execGit(root, [
          "config",
          "--includes",
          "--null",
          "--show-origin",
          "--name-only",
          "--list",
        ]);
        files = [
          ...new Set(
            result.stdout
              .split("\0")
              .filter((part) => part.startsWith("file:"))
              .map((part) => path.resolve(root, part.slice(5))),
          ),
        ].sort();
        this.configurationFiles.set(key, files);
        if (this.configurationFiles.size > 256)
          this.configurationFiles.delete(this.configurationFiles.keys().next().value!);
      }
      const stamps = await Promise.all(
        files.map(async (filename) => {
          try {
            const info = await fsStat(filename);
            return [filename, info.dev, info.ino, info.size, info.mtimeMs];
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return [filename, "missing"];
            throw error;
          }
        }),
      );
      return createHash("sha256").update(JSON.stringify(stamps)).digest("hex");
    })().finally(() => {
      if (this.configurationFlights.get(key) === task) this.configurationFlights.delete(key);
    });
    this.configurationFlights.set(key, task);
    return task;
  }

  /** @internal */
  readCommonMetadata(root: string, kind: "branches" | "worktrees" | "stash", args: string[]): Promise<GitExecResult> {
    if (this.gitReadPriority.getStore() !== "background") return this.execGit(root, args);
    const binding = [...this.knownBindings.values()]
      .flat()
      .find((entry) => path.resolve(entry.root) === path.resolve(root));
    if (!binding) return this.execGit(root, args);
    const key = binding.identity.commonDir;
    let reads = this.commonMetadataReads.get(key);
    if (!reads) {
      reads = new Map();
      this.commonMetadataReads.set(key, reads);
    }
    const cached = reads.get(kind);
    if (cached && this.now().getTime() - cached.at < this.snapshotCacheTtlMs) return cached.task;
    const task = this.execGit(root, args);
    const entry: { at: number; task: Promise<GitExecResult>; bytes?: number } = { at: this.now().getTime(), task };
    reads.set(kind, entry);
    void task.then(
      (result) => {
        entry.bytes = Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr);
        this.trimRawReadCaches();
      },
      () => {},
    );
    const owner = reads;
    void task.catch(() => {
      if (owner.get(kind) === entry) owner.delete(kind);
    });
    if (this.commonMetadataReads.size > 256)
      this.commonMetadataReads.delete(this.commonMetadataReads.keys().next().value!);
    return task;
  }

  /** @internal */
  sharedCommonDir(cwd: string): Promise<string | null> {
    return this.physicalIdentity(cwd).then(
      (identity) => identity.commonDir,
      () => null,
    );
  }

  private isCommonDirWatched(commonDir: string): boolean {
    for (const key of this.watchedBindings.keys())
      if (this.knownBindings.get(key)?.[0]?.identity.commonDir === commonDir) return true;
    return false;
  }

  /**
   * Refs, tags and the worktree list live in the repository's common dir, so every worktree reads the
   * same output. Output that names the worktree the command ran in (`%(HEAD)`, `@{upstream}`) must
   * not be read through here. `worktrees` is reused for the TTL only: a sibling checkout switching
   * branch changes it without any event the watcher of another worktree reports.
   */
  /** @internal */
  readSharedRef(
    commonDir: string | null,
    kind: "heads" | "remotes" | "tags" | "worktrees" | "remote-tags",
    read: () => Promise<GitExecResult>,
    variant = "",
  ): Promise<GitExecResult> {
    if (!commonDir) return read();
    const key = variant ? `${kind}:${variant}` : kind;
    const now = this.now().getTime();
    const generation = this.refsGenerations.get(commonDir) || 0;
    let reads = this.sharedRefReads.get(commonDir);
    const cached = reads?.get(key);
    if (cached) {
      const age = now - cached.at;
      const reusable =
        kind === "remote-tags"
          ? age < SHARED_REF_READ_MAX_AGE_MS
          : cached.generation === generation &&
            (age < this.snapshotCacheTtlMs ||
              (kind !== "worktrees" && age < SHARED_REF_READ_MAX_AGE_MS && this.isCommonDirWatched(commonDir)));
      if (reusable) return cached.task;
    }
    if (!reads) {
      reads = new Map();
      this.sharedRefReads.set(commonDir, reads);
      if (this.sharedRefReads.size > SHARED_REF_READ_REPOSITORIES)
        this.sharedRefReads.delete(this.sharedRefReads.keys().next().value!);
    }
    const task = read();
    const entry = { generation, at: now, task };
    reads.set(key, entry);
    const owner = reads;
    void task.catch(() => {
      if (owner.get(key) === entry) owner.delete(key);
    });
    return task;
  }

  /** @internal */
  dropRemoteTagReads(): void {
    for (const reads of this.sharedRefReads.values())
      for (const key of reads.keys()) if (key.startsWith("remote-tags")) reads.delete(key);
  }

  private trimRawReadCaches(): void {
    const entries: Array<{ at: number; bytes: number; remove: () => void }> = [];
    for (const [key, entry] of this.statusReads)
      if (entry.bytes !== undefined)
        entries.push({ at: entry.at, bytes: entry.bytes, remove: () => this.statusReads.delete(key) });
    for (const reads of this.commonMetadataReads.values())
      for (const [kind, entry] of reads)
        if (entry.bytes !== undefined)
          entries.push({ at: entry.at, bytes: entry.bytes, remove: () => reads.delete(kind) });
    let bytes = entries.reduce((total, entry) => total + entry.bytes, 0);
    for (const entry of entries.sort((a, b) => a.at - b.at)) {
      if (bytes <= 8 * 1024 * 1024) break;
      entry.remove();
      bytes -= entry.bytes;
    }
    this.rawReadBytes = bytes;
  }

  private async refreshMetadata(
    workspace: WorkspaceRef,
    root: string,
    previous: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.cacheMetrics.metadataReads++;
    const headAndBranch = await this.execGit(root, ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"]).catch(() => ({
      stdout: "",
      stderr: "",
    }));
    const [headOid = "", branch = ""] = headAndBranch.stdout.trim().split(/\r?\n/);
    if (headOid !== String(previous.headOid || "") || branch !== String(previous.branch || "")) {
      if (branch !== String(previous.branch || "") && previous.gitCommonDir)
        this.commonMetadataReads.delete(path.resolve(String(previous.gitCommonDir)));
      return this._inspectRoot(workspace, root);
    }
    const snapshot = await this._inspectRoot(workspace, root, previous);
    if (snapshot.upstream && !snapshot.upstreamGone && snapshot.available) {
      const result = await this.execGit(root, ["rev-list", "--left-right", "--count", `HEAD...${snapshot.upstream}`]);
      const counts = parseRevListCount(result.stdout);
      snapshot.aheadCount = counts.left;
      snapshot.behindCount = counts.right;
    }
    return snapshot;
  }

  private async refreshStatusOnly(
    workspace: WorkspaceRef,
    root: string,
    previous: Record<string, unknown>,
    configurationRoot: string,
  ): Promise<Record<string, unknown> | null> {
    this.cacheMetrics.statusReads++;
    try {
      const configurationToken = await this.readConfigurationToken(
        configurationRoot,
        this.refreshReason.getStore() === "poll",
      );
      if (previous.configurationToken && previous.configurationToken !== configurationToken) return null;
      const [head, refs, statusResult, stagedDiffStat, unstagedDiffStat] = await Promise.all([
        this.execGit(root, ["rev-parse", "--verify", "HEAD"]).catch(() => ({ stdout: "", stderr: "" })),
        this.execGit(root, ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs"]).catch(() => ({
          stdout: "",
          stderr: "",
        })),
        this.readStatus(root),
        this.readDiffStat(root, ["--no-optional-locks", "diff", "--cached", "--shortstat"]),
        this.readDiffStat(root, ["--no-optional-locks", "diff", "--shortstat"]),
      ]);
      const stateToken = createHash("sha256").update(`${head.stdout.trim()}\0${refs.stdout}`).digest("hex");
      const parsed = parsePorcelainV2(statusResult.stdout);
      const currentBranch = parsed.branch === "(detached)" ? "HEAD" : parsed.branch;
      if (stateToken !== previous.stateToken || (currentBranch && currentBranch !== previous.branch)) {
        const commonDir = String(previous.gitCommonDir || "");
        if (commonDir) this.commonMetadataReads.delete(path.resolve(commonDir));
        return null;
      }
      const staged = parsed.staged;
      const unstaged = parsed.unstaged;
      const untracked = parsed.untracked;
      const conflicts = parsed.conflicts;
      const untrackedDiffStat = summarizeNameStatusEntries(untracked.map((entry) => ({ code: "?", path: entry.path })));
      const operation = await this.inspectOperationState(root, {
        gitDir: String(previous.gitDir || ""),
        gitCommonDir: String(previous.gitCommonDir || ""),
        conflicts: conflicts.map((entry) => entry.path),
      });
      const dirtyCount = uniqueByPath([...staged, ...unstaged, ...untracked, ...conflicts]).length;
      const previousChanges = (previous.changes || {}) as Record<string, Record<string, unknown>>;
      this.worktreeDirtyCache.set(path.resolve(root), {
        at: this.now().getTime(),
        value: { dirty: dirtyCount > 0, dirtyCount },
      });
      const snapshot: Record<string, unknown> = {
        ...previous,
        branch: parsed.branch && parsed.branch !== "(detached)" ? parsed.branch : previous.branch,
        upstream: parsed.upstream || "",
        upstreamGone: parsed.upstreamGone,
        aheadCount: parsed.aheadCount,
        behindCount: parsed.behindCount,
        dirty: dirtyCount > 0,
        dirtyCount,
        status: mapStatusForLegacy(staged, unstaged, untracked),
        staged,
        unstaged,
        untracked,
        conflicts,
        operationState: operation.inProgress
          ? buildOperationState(operation)
          : { ...DEFAULT_OPERATION_STATE, canSkip: false, progress: null, currentCommit: null, sides: null },
        stale: false,
        verified: true,
        cached: false,
        refreshError: "",
        changes: {
          ...previousChanges,
          staged: { ...(previousChanges.staged || {}), files: staged, diffStat: stagedDiffStat },
          unstaged: {
            ...(previousChanges.unstaged || {}),
            files: [...unstaged, ...conflicts],
            diffStat: unstagedDiffStat,
          },
          untracked: { ...(previousChanges.untracked || {}), files: untracked, diffStat: untrackedDiffStat },
        },
        diffStat: mergeDiffStats(stagedDiffStat, unstagedDiffStat, untrackedDiffStat),
        lastUpdatedAt: this.now().toISOString(),
        contentRevision: this.workspacePhysicalKeys.get(this._cacheKey(workspace.id, root))
          ? this.physicalContentRevisions.get(this.workspacePhysicalKeys.get(this._cacheKey(workspace.id, root))!) || 0
          : 0,
      };
      return snapshot;
    } catch {
      return null;
    }
  }

  private writePersistentSnapshot(
    identity: { root: string; gitDir: string; commonDir: string },
    snapshot: Record<string, unknown>,
  ): void {
    if (!this.cacheStore || snapshot.stale) return;
    const entry: GitCacheEntry = {
      checkoutRoot: identity.root,
      gitDir: identity.gitDir,
      commonDir: identity.commonDir,
      rootAliases: [path.resolve(String(snapshot.rootPath || snapshot.cwd || identity.root))],
      validatedAt: this.now().getTime(),
      revision: String(snapshot.dataRevision || ""),
      summary: {
        branch: String(snapshot.branch || ""),
        upstream: String(snapshot.upstream || ""),
        upstreamGone: snapshot.upstreamGone === true,
        ahead: Number(snapshot.aheadCount || 0),
        behind: Number(snapshot.behindCount || 0),
        dirtyCount: Number(snapshot.dirtyCount || 0),
        headOid: String(snapshot.headOid || ""),
      },
      status: {
        staged: snapshot.staged || [],
        unstaged: snapshot.unstaged || [],
        untracked: snapshot.untracked || [],
        conflicts: snapshot.conflicts || [],
      },
      detail: snapshot,
    };
    entry.revision = createHash("sha256")
      .update(
        JSON.stringify({
          summary: entry.summary,
          status: entry.status,
          stateToken: snapshot.stateToken,
          workspaceContext: snapshot.workspaceContext,
          configurationToken: snapshot.configurationToken,
        }),
      )
      .digest("hex");
    const key = JSON.stringify([identity.root, identity.gitDir, identity.commonDir, entry.rootAliases]);
    const previous = this.persistedRevisions.get(key);
    if (previous?.revision === entry.revision) {
      if (entry.validatedAt - previous.at < 60_000) return;
      delete entry.status;
      delete entry.detail;
    }
    try {
      this.cacheStore.write(entry);
      this.persistedRevisions.set(key, { revision: entry.revision, at: entry.validatedAt });
    } catch (error) {
      if (this.now().getTime() - this.persistenceWarningAt >= 60_000) {
        this.persistenceWarningAt = this.now().getTime();
        log.warn("git cache persistence failed; keeping live data", { err: redactSecrets(extractErrorMessage(error)) });
      }
    }
  }

  async refreshWorkspaces(
    workspaces: WorkspaceRef[] = [],
    options: { reason?: string; priority?: GitReadPriority } = {},
  ): Promise<Record<string, unknown>> {
    if (this.disposed) return this.getWorkspaceMap();
    return this.refreshReason.run(options.reason || "ensure", () =>
      this.gitReadPriority.run(options.priority || "background", () => this.refreshWorkspacesInternal(workspaces)),
    );
  }

  private async refreshWorkspacesInternal(workspaces: WorkspaceRef[] = []): Promise<Record<string, unknown>> {
    const now = this.now().getTime();
    const nextSnapshots = new Map<
      string,
      { workspace: WorkspaceRef; root: string | null; snapshot: Record<string, unknown> }
    >();

    await Promise.all(
      workspaces.map(async (workspace) => {
        const roots = (workspace.gitRoots?.length ? workspace.gitRoots : [workspace.cwd]).filter(Boolean) as string[];
        if (!roots.length) {
          // Docker or cwd-less workspace
          const cacheKey = workspace.id;
          const root = workspace.cwd || null;
          const snapshot = await this.inspectCached(workspace, cacheKey, root, now);
          nextSnapshots.set(cacheKey, { workspace, root, snapshot });
          return;
        }

        await Promise.all(
          roots.map(async (rootPath) => {
            const cacheKey = this._cacheKey(workspace.id, rootPath);
            const snapshot = await this.inspectCached(workspace, cacheKey, rootPath, now);
            nextSnapshots.set(cacheKey, { workspace, root: rootPath, snapshot });
          }),
        );
      }),
    );

    let changed = false;
    for (const [key, { workspace, root, snapshot: incoming }] of nextSnapshots) {
      let snapshot = incoming;
      if (this.disposed) break;
      if (!this.bindingIsCurrent(workspace, root)) continue;
      const version = this.snapshotGenerations.get(snapshot);
      if (
        version &&
        ((this.inspectGenerations.get(key) || 0) !== version.workspace ||
          (version.physicalKey && (this.physicalGenerations.get(version.physicalKey) || 0) !== version.physical))
      ) {
        const newer = this.snapshots.get(key);
        const newerVersion = newer && this.snapshotGenerations.get(newer);
        if (
          newer &&
          newerVersion &&
          !newer.stale &&
          newerVersion.workspace === (this.inspectGenerations.get(key) || 0) &&
          (!newerVersion.physicalKey ||
            newerVersion.physical === (this.physicalGenerations.get(newerVersion.physicalKey) || 0))
        )
          continue;
        snapshot = { ...snapshot, stale: true };
        if (version.physicalKey && this.watchedBindings.has(version.physicalKey))
          this.scheduleMutationRefresh(version.physicalKey);
      }
      const oldRevision = this.snapshots.get(key)?.dataRevision;
      if (oldRevision !== snapshot.dataRevision) changed = true;
      if (
        Boolean(this.snapshots.get(key)?.stale) !== Boolean(snapshot.stale) ||
        Boolean(this.snapshots.get(key)?.refreshing) !== Boolean(snapshot.refreshing) ||
        String(this.snapshots.get(key)?.refreshError || "") !== String(snapshot.refreshError || "")
      )
        changed = true;
      this.publishSnapshot(key, snapshot, this.refreshReason.getStore() || "ensure");
    }
    if (changed) {
      const protectedWorkspaceKeys = new Set(
        [...this.watchedBindings.values()].flat().map(({ workspace, root }) => this._cacheKey(workspace.id, root)),
      );
      for (const workspace of workspaces) {
        for (const root of workspace.gitRoots?.length ? workspace.gitRoots : [workspace.cwd || null])
          protectedWorkspaceKeys.add(this._cacheKey(workspace.id, root));
      }
      this.memoryBudget = enforceGitSnapshotBudget({
        snapshots: this.snapshots,
        workspaceSnapshotCache: this.snapshotCache,
        physicalSnapshotCache: this.physicalSnapshotCache,
        protectedWorkspaceKeys,
        workspacePhysicalKeys: this.workspacePhysicalKeys,
      });
      this.cacheMetrics.broadcasts++;
      this.emit("updated", this.getWorkspaceMap());
    }
    return this.getWorkspaceMap();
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
