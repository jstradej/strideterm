import type { GitHubIssueCache } from "./github-issue-cache.js";
import type { GitHubIssueCacheMetadata } from "../shared/github-issue.js";

export interface GitHubIssueReadOptions {
  /** Answer from the cache even when stale; `null` when nothing is stored. Never touches the network. */
  cacheOnly?: boolean;
  /** Skip a fresh stored answer and ask GitHub (the Refresh button). Never joins a read already in flight, which may have started without it. */
  forceRefresh?: boolean;
}

/** What a loader returns. */
export interface GitHubIssueLoaded<T> {
  value: T;
  /** Answer with it but do not store it (a partial answer is not worth keeping for the whole TTL). */
  skipStore?: boolean;
}

export interface GitHubIssueReadRequest<T> {
  connectionId: string;
  /** Identity the entry belongs to: profile, connection, token and connection settings (see the handlers). */
  scope: string;
  key: string;
  ttlMs: number;
  options?: GitHubIssueReadOptions;
  signal?: AbortSignal;
  load: () => Promise<GitHubIssueLoaded<T>>;
}

/** Search pages and issue details are dropped by a write; filter options only expire. */
const KEPT_ON_WRITE_PREFIX = "filters:";

function isAbort(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === "AbortError";
}

/**
 * Cached reads of GitHub issues on top of the persistent cache, like the Jira manager's `cachedRead`: a fresh stored
 * answer is served without a request, concurrent identical reads share one request, and a write bumps the
 * connection's epoch so a read that started before it cannot store what it found afterwards.
 *
 * A caller that passes no options gets the agent contract: a fresh stored answer or the network, never a stale one.
 * Only `cacheOnly` returns stale data, and only the UI asks for it (then asks again for a refresh).
 */
export function createGitHubIssueReads(cache: GitHubIssueCache | undefined) {
  const scopesByConnection = new Map<string, Set<string>>();
  const epochs = new Map<string, number>();
  const inflight = new Map<string, Promise<unknown>>();
  // Kept only while the latest request for a key is in flight, so completed keys do not accumulate.
  const writeOwners = new Map<string, object>();
  const epochOf = (connectionId: string) => epochs.get(connectionId) || 0;

  function safe<R>(action: () => R): R | undefined {
    try {
      return action();
    } catch {
      return undefined;
    }
  }

  async function read<T extends object>(
    request: GitHubIssueReadRequest<T>,
    shared = true,
  ): Promise<(T & { cache: GitHubIssueCacheMetadata }) | null> {
    const { connectionId, scope, key, ttlMs, options = {}, signal } = request;
    const network = (value: T, fetchedAt: number) => ({
      ...value,
      cache: { source: "network" as const, fetchedAt, stale: false },
    });
    if (!cache) {
      if (options.cacheOnly) return null;
      const loaded = await request.load();
      return network(loaded.value, Date.now());
    }
    const scopes = scopesByConnection.get(connectionId) ?? new Set<string>();
    scopes.add(scope);
    scopesByConnection.set(connectionId, scopes);
    // cacheOnly takes precedence when both options are set. A forced refresh has no use for
    // the stored JSON, so avoid reading and decoding it before going to the network.
    const stored = options.forceRefresh && !options.cacheOnly ? undefined : safe(() => cache.readAny<T>(scope, key));
    if (options.cacheOnly)
      return stored
        ? { ...stored.value, cache: { source: "cache", fetchedAt: stored.fetchedAt, stale: stored.stale } }
        : null;
    if (stored && !stored.stale && !options.forceRefresh)
      return { ...stored.value, cache: { source: "cache", fetchedAt: stored.fetchedAt, stale: false } };

    const id = `${connectionId}\n${scope}\n${key}`;
    let pending =
      shared && !options.forceRefresh
        ? (inflight.get(id) as Promise<T & { cache: GitHubIssueCacheMetadata }> | undefined)
        : undefined;
    const owner = !pending;
    if (!pending) {
      const epoch = epochOf(connectionId);
      const writeToken = {};
      writeOwners.set(id, writeToken);
      pending = (async () => {
        try {
          const loaded = await request.load();
          const fetchedAt = Date.now();
          const value = loaded.value;
          // A write or newer read since this began makes the result ineligible for storage.
          if (!loaded.skipStore && epochOf(connectionId) === epoch && writeOwners.get(id) === writeToken)
            safe(() => cache.write(scope, key, value, { connectionId, ttlMs }));
          return network(value, fetchedAt);
        } finally {
          if (writeOwners.get(id) === writeToken) writeOwners.delete(id);
        }
      })();
      if (shared) {
        const started = pending;
        inflight.set(id, started);
        void started
          .finally(() => {
            if (inflight.get(id) === started) inflight.delete(id);
          })
          .catch(() => undefined);
      }
    }
    try {
      return await pending;
    } catch (error) {
      // The read this one joined was cancelled by its own caller; this caller still wants an answer.
      if (!owner && isAbort(error) && !signal?.aborted) return read(request, false);
      throw error;
    }
  }

  /**
   * A write happened: drops the stored search pages and details of the connection (the given scope too, which a
   * restart may not have read yet) and orphans the reads still in flight.
   */
  function invalidateIssues(connectionId: string, scope?: string): void {
    epochs.set(connectionId, epochOf(connectionId) + 1);
    for (const id of inflight.keys()) if (id.startsWith(`${connectionId}\n`)) inflight.delete(id);
    for (const known of new Set([...(scopesByConnection.get(connectionId) ?? []), ...(scope ? [scope] : [])]))
      safe(() => cache?.invalidate(known, { keepKeyPrefix: KEPT_ON_WRITE_PREFIX }));
  }

  /** The connection was deleted or changed: forgets everything stored for it, whatever token it was read with. */
  function removeConnection(connectionId: string): void {
    epochs.set(connectionId, epochOf(connectionId) + 1);
    for (const id of inflight.keys()) if (id.startsWith(`${connectionId}\n`)) inflight.delete(id);
    scopesByConnection.delete(connectionId);
    safe(() => cache?.removeConnection(connectionId));
  }

  return { read, invalidateIssues, removeConnection };
}

export type GitHubIssueReads = ReturnType<typeof createGitHubIssueReads>;
