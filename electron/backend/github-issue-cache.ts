/// <reference types="node" />
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getLogger } from "./logger.js";

const log = getLogger("github");

/**
 * Persistent cache of GitHub issue reads (search pages, issue details, filter options). It mirrors the Jira cache
 * (`jira/jira-cache.ts`): scoped entries, a TTL that only marks an entry stale (it stays and can be served stale to
 * the UI), and hard limits on entry count, entry size, total size and age. It holds issue data only; a token never
 * reaches a key or a value, and the scope is stored as a hash.
 */

/** The SQLite / OS code of a failure; never its message, which can name file paths. */
function sqliteFields(error: unknown): { code: string; sqliteCode?: number } {
  const e = error as { code?: unknown; errcode?: unknown } | null;
  return {
    code: typeof e?.code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(e.code) ? e.code : "UNKNOWN",
    ...(typeof e?.errcode === "number" ? { sqliteCode: e.errcode } : {}),
  };
}

function unavailable(reason: string, error?: unknown) {
  log.warn("github issue cache is unavailable; issue reads are not cached for this session", {
    reason,
    ...sqliteFields(error),
  });
  return unavailableCache();
}

const SCHEMA_VERSION = 1;
const DEFAULT_TTL_MS = 2 * 60_000;
const DEFAULT_MAX_ENTRIES = 2_000;
const DEFAULT_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_RETENTION_MS = 30 * 24 * 60 * 60_000;
const MAX_KEY_LENGTH = 16_384;
const MAX_SCOPE_LENGTH = 4_096;

export interface GitHubIssueCacheEntry<T> {
  value: T;
  fetchedAt: number;
  expiresAt: number;
  stale: boolean;
}

export interface GitHubIssueCacheOptions {
  now?: () => number;
  defaultTtlMs?: number;
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  maxRetentionMs?: number;
}

/** What an entry is stored with besides its value; the connection id lets a deleted connection take its entries along. */
export interface GitHubIssueCacheWriteMeta {
  connectionId: string;
  ttlMs?: number;
}

export type GitHubIssueCache = ReturnType<typeof createGitHubIssueCache>;

export function createGitHubIssueCache(databasePath: string, options: GitHubIssueCacheOptions = {}) {
  try {
    mkdirSync(dirname(databasePath), { recursive: true });
  } catch (error) {
    return unavailable("directory", error);
  }
  const now = options.now ?? Date.now;
  const defaultTtlMs = positive(options.defaultTtlMs, DEFAULT_TTL_MS);
  const maxEntries = positiveInt(options.maxEntries, DEFAULT_MAX_ENTRIES);
  const maxTotalBytes = positiveInt(options.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES);
  const maxEntryBytes = Math.min(positiveInt(options.maxEntryBytes, DEFAULT_MAX_ENTRY_BYTES), maxTotalBytes);
  const maxRetentionMs = positiveInt(options.maxRetentionMs, DEFAULT_MAX_RETENTION_MS);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(databasePath);
  } catch (error) {
    return unavailable("open", error);
  }

  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    initializeSchema(db);
  } catch (error) {
    try {
      db.close();
    } catch {}
    if (/unsupported github issue cache schema/i.test(String(error))) return unavailable("newer-schema", error);
    if (!isCorruptCacheError(error)) return unavailable("initialize", error);
    // Nothing here is durable, so a corrupt database is deleted and rebuilt instead of being kept for recovery.
    try {
      for (const suffix of ["", "-wal", "-shm"]) rmSync(databasePath + suffix, { force: true });
      db = new DatabaseSync(databasePath);
      db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
      initializeSchema(db);
    } catch (rebuildError) {
      try {
        db!.close();
      } catch {}
      return unavailable("rebuild-after-corruption", rebuildError);
    }
    log.warn("github issue cache database was corrupt and has been rebuilt", sqliteFields(error));
  }

  try {
    chmodSync(databasePath, 0o600);
  } catch {}

  const getStmt = db.prepare(
    "SELECT value_json, fetched_at, expires_at FROM github_issue_cache_entries WHERE scope_hash = ? AND cache_key = ?",
  );
  const putStmt = db.prepare(`
    INSERT INTO github_issue_cache_entries(scope_hash, cache_key, connection_id, value_json, fetched_at, expires_at, size_bytes)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope_hash, cache_key) DO UPDATE SET
      connection_id = excluded.connection_id, value_json = excluded.value_json,
      fetched_at = excluded.fetched_at, expires_at = excluded.expires_at, size_bytes = excluded.size_bytes
  `);
  let closed = false;
  let disabled = false;

  function disable(error?: unknown): void {
    if (closed || disabled) return;
    disabled = true;
    log.warn("github issue cache was switched off for this session after a database error", sqliteFields(error));
    try {
      db.close();
    } catch {}
  }

  function deleteRow(scope: string, key: string): void {
    db.prepare("DELETE FROM github_issue_cache_entries WHERE scope_hash = ? AND cache_key = ?").run(
      hashScope(scope),
      key,
    );
  }

  /** The entry whether or not it is stale; only an entry older than the retention limit is gone. */
  function readAny<T>(scope: string, key: string): GitHubIssueCacheEntry<T> | undefined {
    validate(scope, key);
    try {
      if (closed || disabled) return undefined;
      const row = getStmt.get(hashScope(scope), key) as
        { value_json: string; fetched_at: number; expires_at: number } | undefined;
      if (!row) return undefined;
      if (Number(row.fetched_at) + maxRetentionMs <= now()) {
        deleteRow(scope, key);
        return undefined;
      }
      let value: T;
      try {
        value = JSON.parse(row.value_json) as T;
      } catch {
        deleteRow(scope, key);
        return undefined;
      }
      return {
        value,
        fetchedAt: Number(row.fetched_at),
        expiresAt: Number(row.expires_at),
        stale: Number(row.expires_at) <= now(),
      };
    } catch (error) {
      disable(error);
      return undefined;
    }
  }

  function read<T>(scope: string, key: string): GitHubIssueCacheEntry<T> | undefined {
    const entry = readAny<T>(scope, key);
    return entry && !entry.stale ? entry : undefined;
  }

  function write<T>(scope: string, key: string, value: T, meta: GitHubIssueCacheWriteMeta): boolean {
    validate(scope, key);
    try {
      if (closed || disabled) return false;
      const encoded = JSON.stringify(value);
      if (typeof encoded !== "string") return false;
      const size = Buffer.byteLength(encoded, "utf8");
      if (size > maxEntryBytes) return false;
      const at = now();
      putStmt.run(hashScope(scope), key, meta.connectionId, encoded, at, at + positive(meta.ttlMs, defaultTtlMs), size);
      prune();
      return true;
    } catch (error) {
      disable(error);
      return false;
    }
  }

  /** Deletes the entries of one scope, except those whose key starts with `keepKeyPrefix`. */
  function invalidate(scope: string, invalidateOptions: { keepKeyPrefix?: string } = {}): number {
    if (!scope || scope.length > MAX_SCOPE_LENGTH) return 0;
    try {
      if (closed || disabled) return 0;
      const keep = invalidateOptions.keepKeyPrefix;
      const result = keep
        ? db
            .prepare("DELETE FROM github_issue_cache_entries WHERE scope_hash = ? AND substr(cache_key, 1, ?) <> ?")
            .run(hashScope(scope), keep.length, keep)
        : db.prepare("DELETE FROM github_issue_cache_entries WHERE scope_hash = ?").run(hashScope(scope));
      return Number(result.changes) || 0;
    } catch (error) {
      disable(error);
      return 0;
    }
  }

  function remove(scope: string, key: string): boolean {
    validate(scope, key);
    try {
      if (closed || disabled) return false;
      const result = db
        .prepare("DELETE FROM github_issue_cache_entries WHERE scope_hash = ? AND cache_key = ?")
        .run(hashScope(scope), key);
      return Number(result.changes) > 0;
    } catch (error) {
      disable(error);
      return false;
    }
  }

  /** Deletes every entry of a connection, whatever token or settings it was read with. */
  function removeConnection(connectionId: string): number {
    try {
      if (closed || disabled || !connectionId) return 0;
      const result = db.prepare("DELETE FROM github_issue_cache_entries WHERE connection_id = ?").run(connectionId);
      return Number(result.changes) || 0;
    } catch (error) {
      disable(error);
      return 0;
    }
  }

  function prune(): number {
    try {
      if (closed || disabled) return 0;
      const expired = db
        .prepare("DELETE FROM github_issue_cache_entries WHERE fetched_at <= ?")
        .run(now() - maxRetentionMs);
      let removed = Number(expired.changes) || 0;
      const count = db
        .prepare("SELECT COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS bytes FROM github_issue_cache_entries")
        .get() as { count: number; bytes: number };
      let excessCount = Math.max(0, Number(count.count) - maxEntries);
      let excessBytes = Math.max(0, Number(count.bytes) - maxTotalBytes);
      while (excessCount > 0 || excessBytes > 0) {
        const row = db
          .prepare(
            "SELECT scope_hash, cache_key, size_bytes FROM github_issue_cache_entries ORDER BY fetched_at ASC, rowid ASC LIMIT 1",
          )
          .get() as { scope_hash: string; cache_key: string; size_bytes: number } | undefined;
        if (!row) break;
        db.prepare("DELETE FROM github_issue_cache_entries WHERE scope_hash = ? AND cache_key = ?").run(
          row.scope_hash,
          row.cache_key,
        );
        excessCount -= 1;
        excessBytes -= Number(row.size_bytes) || 0;
        removed += 1;
      }
      return removed;
    } catch (error) {
      disable(error);
      return 0;
    }
  }

  function close(): void {
    if (closed) return;
    closed = true;
    try {
      db.close();
    } catch {}
  }

  return { read, readAny, write, invalidate, remove, removeConnection, prune, close };
}

function unavailableCache() {
  return {
    read: <T>(_scope: string, _key: string): GitHubIssueCacheEntry<T> | undefined => undefined,
    readAny: <T>(_scope: string, _key: string): GitHubIssueCacheEntry<T> | undefined => undefined,
    write: <T>(_scope: string, _key: string, _value: T, _meta: GitHubIssueCacheWriteMeta): boolean => false,
    invalidate: (_scope: string, _options?: { keepKeyPrefix?: string }): number => 0,
    remove: (_scope: string, _key: string): boolean => false,
    removeConnection: (_connectionId: string): number => 0,
    prune: (): number => 0,
    close: (): void => undefined,
  };
}

function isCorruptCacheError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return /not a database|malformed|corrupt|file is encrypted/.test(message);
}

function initializeSchema(db: DatabaseSync): void {
  const metadataExists = db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='github_issue_cache_metadata'")
    .get();
  const existing = metadataExists
    ? (db.prepare("SELECT value FROM github_issue_cache_metadata WHERE key = 'schema_version'").get() as
        { value: string } | undefined)
    : undefined;
  if (existing && Number(existing.value) > SCHEMA_VERSION) throw new Error("Unsupported GitHub issue cache schema.");
  db.exec(`
    CREATE TABLE IF NOT EXISTS github_issue_cache_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS github_issue_cache_entries (
      scope_hash TEXT NOT NULL,
      cache_key TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      value_json TEXT NOT NULL,
      fetched_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      size_bytes INTEGER NOT NULL,
      PRIMARY KEY(scope_hash, cache_key)
    );
    CREATE INDEX IF NOT EXISTS idx_github_issue_cache_connection ON github_issue_cache_entries(connection_id);
    CREATE INDEX IF NOT EXISTS idx_github_issue_cache_fetched_size ON github_issue_cache_entries(fetched_at, size_bytes);
    DROP INDEX IF EXISTS idx_github_issue_cache_lru;
  `);
  db.prepare("INSERT OR REPLACE INTO github_issue_cache_metadata(key, value) VALUES ('schema_version', ?)").run(
    String(SCHEMA_VERSION),
  );
}

function hashScope(scope: string): string {
  return createHash("sha256").update(scope, "utf8").digest("hex");
}

function validate(scope: string, key: string): void {
  if (typeof scope !== "string" || !scope || scope.length > MAX_SCOPE_LENGTH)
    throw new Error("GitHub issue cache scope is invalid.");
  if (typeof key !== "string" || !key || key.length > MAX_KEY_LENGTH)
    throw new Error("GitHub issue cache key is invalid.");
}

function positive(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && Number(value) > 0 ? Number(value) : fallback;
}

function positiveInt(value: number | undefined, fallback: number): number {
  return Math.max(1, Math.floor(positive(value, fallback)));
}
