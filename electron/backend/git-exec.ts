import path from "node:path";
import { reviewProviderInfo } from "../shared/review-providers.js";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { execFileText, spawnTextStreaming } from "./process-utils.js";
import { reportGitReadProgress } from "./git-read-progress.js";
import {
  authHeaderConfigKeys,
  connectionGitAuthScopes,
  fallbackGitLogin,
  encodeAuthHeader,
  gitAuthEnvironment,
  sanitizeGitEnvironment,
} from "./shared/git-auth-utils.js";
import { getLogger, redactSecrets } from "./logger.js";
import { GitCommandError, GitAuthError } from "./effect/errors/git-errors.js";
import { errorMessage } from "../shared/error-message.js";
import { type GitInvalidationScope } from "./git-checkout-watch.js";
import { extractErrorMessage } from "./git-parsers.js";
import { type GitExecResult, type GitEnv, type Connection } from "./git-manager-support.js";
import type { GitManager } from "./git-manager.js";

const log = getLogger("git");

export async function execGit(
  this: GitManager,
  cwd: string,
  args: string[],
  opts: { extraEnv?: Record<string, string>; stdin?: string; timeoutMs?: number } = {},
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
      ...(this.refreshReason.getStore() || this.gitReadPriority.getStore() === "background" ? { timeout: 15_000 } : {}),
      ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}),
      ...(opts.stdin === undefined ? {} : { input: opts.stdin }),
    });
  });
}

export function scheduleGit<T>(this: GitManager, cwd: string, args: string[], task: () => Promise<T>): Promise<T> {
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

/** One line per checkout per second at most; polls are periodic by design and not logged. */
/** @internal */
export function logInvalidation(
  this: GitManager,
  key: string,
  scope: GitInvalidationScope,
  paths: string[],
  reason: string,
): void {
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
export function scheduleMutationRefresh(this: GitManager, key: string): void {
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
export function resolveAuthCredentials(
  this: GitManager,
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

export function authLongpathsArgs(this: GitManager): string[] {
  return process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];
}

// Build the `git -c …` prefix args that inject token-based auth on the
// command line (the pre-2.31 fallback). Returns an empty prefix when there's
// no usable token.
export function buildAuthArgs(this: GitManager, connection: Connection | null): string[] {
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
export async function buildAuthInvocation(
  this: GitManager,
  connection: Connection | null,
): Promise<{ args: string[]; env?: GitEnv } | null> {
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
export async function execAuthGit(
  this: GitManager,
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
export async function execAuthGitStreaming(
  this: GitManager,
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
export function toGitError(this: GitManager, cwd: string, args: string[], e: unknown): GitCommandError | GitAuthError {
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
export function execGitEffect(
  this: GitManager,
  cwd: string,
  args: string[],
): Effect.Effect<GitExecResult, GitCommandError> {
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

// Effect-based wrapper with auth support and HTTP retry policy.
export function execAuthGitEffect(
  this: GitManager,
  cwd: string,
  args: string[],
  { connection = null }: { connection?: Connection | null } = {},
): Effect.Effect<GitExecResult, GitCommandError | GitAuthError> {
  return Effect.retry(
    Effect.tryPromise({
      try: () => this.execAuthGit(cwd, args, { connection }),
      catch: (e) => this.toGitError(cwd, args, e),
    }),
    this.limits.RETRY_TRANSIENT,
  );
}

// Streaming counterpart to execAuthGitEffect: same auth + retry semantics, but
// forwards live output chunks to `onData` while the command runs.
export function execAuthGitStreamingEffect(
  this: GitManager,
  cwd: string,
  args: string[],
  { connection = null, onData }: { connection?: Connection | null; onData?: (chunk: string) => void } = {},
): Effect.Effect<GitExecResult, GitCommandError | GitAuthError> {
  return Effect.retry(
    Effect.tryPromise({
      try: () => this.execAuthGitStreaming(cwd, args, { connection, onData }),
      catch: (e) => this.toGitError(cwd, args, e),
    }),
    this.limits.RETRY_TRANSIENT,
  );
}

export function _cacheKey(this: GitManager, workspaceId: string, rootPath: string | null): string {
  return rootPath ? `${workspaceId}:${path.resolve(rootPath)}` : workspaceId;
}
