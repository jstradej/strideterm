/// <reference types="node" />
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { getLogger } from "../logger.js";
import type {
  UsageHistoryPoint,
  UsageHistoryProvider,
  UsageHistoryQuery,
  UsageHistorySeries,
  UsageSample,
  UsageWindow,
} from "../../shared/agent-usage.js";

const log = getLogger("usage-history");

const RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
const MAX_SAMPLES_PER_WINDOW = 120;
const CYCLE_TOLERANCE_MS = 60_000;
const MINUTE_MS = 60_000;
const DEFAULT_EXTEND_WITHIN_MS = 30 * MINUTE_MS;

export interface UsageHistoryEntry {
  provider: UsageHistoryProvider;
  account: { key: string; label: string };
  windows: UsageWindow[];
  resetCredits?: number | null;
  checkedAt: number;
}

export interface UsageHistoryStore {
  record(entries: UsageHistoryEntry[]): void;
  listSeries(): UsageHistorySeries[];
  query(query: UsageHistoryQuery): UsageHistoryPoint[];
  samplesForWindow(provider: UsageHistoryProvider, accountKey: string, window: UsageWindow): UsageSample[];
  close(): void;
}

interface SeriesRow {
  provider: string;
  account_key: string;
  label: string | null;
  window_label: string;
  scope: string;
  duration_minutes: number | null;
  first_checked_at: number;
  last_checked_at: number;
  row_count: number;
}

interface PointRow {
  t: number;
  until: number;
  used: number;
  resets_at: number | null;
  credits: number | null;
}

/** The SQLite / OS code of a failure; never its message, which can name file paths. */
function errorFields(error: unknown): { code: string; sqliteCode?: number } {
  const e = error as { code?: unknown; errcode?: unknown } | null;
  return {
    code: typeof e?.code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(e.code) ? e.code : "UNKNOWN",
    ...(typeof e?.errcode === "number" ? { sqliteCode: e.errcode } : {}),
  };
}

// Providers report the reset instant with sub-minute jitter between reads; rounding keeps one cycle one value.
function cycleKey(resetsAt: number | undefined): number | null {
  return typeof resetsAt === "number" && Number.isFinite(resetsAt)
    ? Math.round(resetsAt / MINUTE_MS) * MINUTE_MS
    : null;
}

export function createUsageHistoryStore(
  databasePath: string,
  options: { now?: () => number; extendWithinMs?: () => number } = {},
): UsageHistoryStore {
  const now = options.now ?? Date.now;
  const extendWithinMs = options.extendWithinMs ?? (() => DEFAULT_EXTEND_WITHIN_MS);
  let db: DatabaseSync | undefined;
  let disabled = false;
  let lastPruneAt = 0;
  let statements:
    | {
        latest: StatementSync;
        insert: StatementSync;
        extend: StatementSync;
        upsertAccount: StatementSync;
        prune: StatementSync;
        pruneAccounts: StatementSync;
        series: StatementSync;
        count: StatementSync;
      }
    | undefined;

  function disable(error: unknown): void {
    if (!disabled) log.warn("usage history is unavailable; recording is off for this session", errorFields(error));
    disabled = true;
    try {
      db?.close();
    } catch {
      // Already unusable; nothing more to release.
    }
    db = undefined;
    statements = undefined;
  }

  function prune(): void {
    const cutoff = now() - RETENTION_MS;
    statements!.prune.run(cutoff);
    statements!.pruneAccounts.run(cutoff);
    lastPruneAt = now();
  }

  function open(createIfMissing: boolean): boolean {
    if (disabled) return false;
    if (db) return true;
    if (!createIfMissing && !existsSync(databasePath)) return false;
    try {
      mkdirSync(dirname(databasePath), { recursive: true });
      db = new DatabaseSync(databasePath);
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 5000;

        CREATE TABLE IF NOT EXISTS usage_samples (
          id INTEGER PRIMARY KEY,
          checked_at INTEGER NOT NULL,
          last_checked_at INTEGER NOT NULL,
          provider TEXT NOT NULL,
          account_key TEXT NOT NULL,
          window_label TEXT NOT NULL,
          scope TEXT NOT NULL DEFAULT '',
          duration_minutes INTEGER,
          used_percent REAL NOT NULL,
          resets_at INTEGER,
          reset_credits INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_usage_samples_series
          ON usage_samples(provider, account_key, window_label, scope, checked_at);
        CREATE INDEX IF NOT EXISTS idx_usage_samples_checked ON usage_samples(checked_at);

        CREATE TABLE IF NOT EXISTS usage_accounts (
          provider TEXT NOT NULL,
          account_key TEXT NOT NULL,
          label TEXT NOT NULL,
          last_seen_at INTEGER NOT NULL,
          PRIMARY KEY (provider, account_key)
        );
      `);
      statements = {
        latest: db.prepare(`
          SELECT id, used_percent, resets_at, reset_credits, last_checked_at FROM usage_samples
          WHERE provider = ? AND account_key = ? AND window_label = ? AND scope = ?
          ORDER BY checked_at DESC, id DESC LIMIT 1
        `),
        insert: db.prepare(`
          INSERT INTO usage_samples (checked_at, last_checked_at, provider, account_key, window_label, scope,
            duration_minutes, used_percent, resets_at, reset_credits)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `),
        extend: db.prepare(`UPDATE usage_samples SET last_checked_at = ?, duration_minutes = ? WHERE id = ?`),
        upsertAccount: db.prepare(`
          INSERT INTO usage_accounts (provider, account_key, label, last_seen_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(provider, account_key) DO UPDATE SET label = excluded.label, last_seen_at = excluded.last_seen_at
        `),
        prune: db.prepare(`DELETE FROM usage_samples WHERE last_checked_at < ?`),
        pruneAccounts: db.prepare(`DELETE FROM usage_accounts WHERE last_seen_at < ?`),
        series: db.prepare(`
          SELECT s.provider AS provider, s.account_key AS account_key, a.label AS label,
            s.window_label AS window_label, s.scope AS scope, MAX(s.duration_minutes) AS duration_minutes,
            MIN(s.checked_at) AS first_checked_at, MAX(s.last_checked_at) AS last_checked_at, COUNT(*) AS row_count
          FROM usage_samples s
          LEFT JOIN usage_accounts a ON a.provider = s.provider AND a.account_key = s.account_key
          GROUP BY s.provider, s.account_key, s.window_label, s.scope
          ORDER BY s.provider, a.label, s.account_key, s.window_label, s.scope
        `),
        count: db.prepare(`
          SELECT COUNT(*) AS n FROM usage_samples
          WHERE provider = ? AND account_key = ? AND window_label = ? AND scope = ?
            AND last_checked_at >= ? AND checked_at <= ?
            AND (? IS NULL OR resets_at BETWEEN ? AND ?)
        `),
      };
      if (now() - lastPruneAt >= PRUNE_EVERY_MS) prune();
      return true;
    } catch (error) {
      disable(error);
      return false;
    }
  }

  function guarded<T>(createIfMissing: boolean, fallback: T, work: () => T): T {
    if (!open(createIfMissing)) return fallback;
    try {
      return work();
    } catch (error) {
      disable(error);
      return fallback;
    }
  }

  function transaction(work: () => void): void {
    db!.exec("BEGIN IMMEDIATE");
    try {
      work();
      db!.exec("COMMIT");
    } catch (error) {
      try {
        db!.exec("ROLLBACK");
      } catch {
        // The original failure is the one to report.
      }
      throw error;
    }
  }

  /**
   * Rows of one series in [from, to], bucketed on time. Rows with different reset instants never share a
   * bucket, so a cycle boundary survives any amount of downsampling.
   */
  function selectPoints(
    base: { provider: string; accountKey: string; windowLabel: string; scope: string },
    from: number,
    to: number,
    maxPoints: number,
    resetsRange?: { min: number; max: number },
  ): PointRow[] {
    const rangeArgs = resetsRange ? [resetsRange.min, resetsRange.min, resetsRange.max] : [null, 0, 0];
    const total = (
      statements!.count.get(base.provider, base.accountKey, base.windowLabel, base.scope, from, to, ...rangeArgs) as {
        n: number;
      }
    ).n;
    const span = Math.max(1, to - from);
    const query = (bucketMs: number, keepCycles: boolean): PointRow[] => {
      // A bucket stands at its last check: usage only rises within a cycle, so that is when its maximum was read.
      const sql = bucketMs
        ? `SELECT MAX(checked_at) AS t, MAX(last_checked_at) AS until, MAX(used_percent) AS used,
             MAX(resets_at) AS resets_at, MAX(reset_credits) AS credits
           FROM usage_samples
           WHERE provider = ? AND account_key = ? AND window_label = ? AND scope = ?
             AND last_checked_at >= ? AND checked_at <= ? AND (? IS NULL OR resets_at BETWEEN ? AND ?)
           GROUP BY ${keepCycles ? "resets_at, " : ""}CAST((MAX(checked_at, ?) - ?) / ? AS INTEGER)
           ORDER BY t`
        : `SELECT checked_at AS t, last_checked_at AS until, used_percent AS used, resets_at,
             reset_credits AS credits
           FROM usage_samples
           WHERE provider = ? AND account_key = ? AND window_label = ? AND scope = ?
             AND last_checked_at >= ? AND checked_at <= ? AND (? IS NULL OR resets_at BETWEEN ? AND ?)
           ORDER BY t, id`;
      const args: Array<string | number | null> = [
        base.provider,
        base.accountKey,
        base.windowLabel,
        base.scope,
        from,
        to,
        ...rangeArgs,
        ...(bucketMs ? [from, from, bucketMs] : []),
      ];
      return db!.prepare(sql).all(...args) as unknown as PointRow[];
    };
    // Widen the buckets until the cycle splits fit the budget. Far more cycles than points (months of a 5-hour
    // window in a narrow chart) cannot keep every reset, so the last resort merges cycles and keeps the newest.
    let bucketMs = total <= maxPoints ? 0 : Math.ceil(span / Math.max(1, Math.floor(maxPoints * 0.75)));
    for (let attempt = 0; attempt < 12; attempt++) {
      const rows = query(bucketMs, true);
      if (rows.length <= maxPoints) return rows;
      bucketMs = Math.max(bucketMs * 2, Math.ceil(span / maxPoints));
    }
    return query(Math.ceil(span / Math.max(1, maxPoints - 1)), false).slice(-maxPoints);
  }

  return {
    record(entries) {
      guarded(true, undefined, () => {
        const writes: Array<() => void> = [];
        for (const entry of entries) {
          const checkedAt = Math.round(entry.checkedAt);
          if (!entry.account.key || !Number.isFinite(checkedAt)) continue;
          writes.push(() =>
            statements!.upsertAccount.run(entry.provider, entry.account.key, entry.account.label, checkedAt),
          );
          for (const window of entry.windows) {
            if (!Number.isFinite(window.usedPercent)) continue;
            const used = Math.max(0, Math.min(100, window.usedPercent));
            const scope = window.scope ?? "";
            const resetsAt = cycleKey(window.resetsAt);
            const credits = typeof entry.resetCredits === "number" ? entry.resetCredits : null;
            const duration =
              typeof window.durationMinutes === "number" && Number.isSafeInteger(window.durationMinutes)
                ? window.durationMinutes
                : null;
            writes.push(() => {
              const latest = statements!.latest.get(entry.provider, entry.account.key, window.label, scope) as
                | {
                    id: number;
                    used_percent: number;
                    resets_at: number | null;
                    reset_credits: number | null;
                    last_checked_at: number;
                  }
                | undefined;
              if (
                latest &&
                checkedAt - latest.last_checked_at <= extendWithinMs() &&
                latest.used_percent === used &&
                latest.resets_at === resetsAt &&
                latest.reset_credits === credits
              ) {
                statements!.extend.run(Math.max(latest.last_checked_at, checkedAt), duration, latest.id);
                return;
              }
              statements!.insert.run(
                checkedAt,
                checkedAt,
                entry.provider,
                entry.account.key,
                window.label,
                scope,
                duration,
                used,
                resetsAt,
                credits,
              );
            });
          }
        }
        if (!writes.length) return;
        transaction(() => {
          for (const write of writes) write();
        });
        if (now() - lastPruneAt >= PRUNE_EVERY_MS) prune();
      });
    },

    listSeries() {
      return guarded(false, [] as UsageHistorySeries[], () =>
        (statements!.series.all() as unknown as SeriesRow[]).map((row) => ({
          provider: row.provider as UsageHistoryProvider,
          accountKey: row.account_key,
          accountLabel: row.label ?? row.account_key,
          windowLabel: row.window_label,
          scope: row.scope,
          ...(row.duration_minutes ? { durationMinutes: row.duration_minutes } : {}),
          firstCheckedAt: row.first_checked_at,
          lastCheckedAt: row.last_checked_at,
          count: row.row_count,
        })),
      );
    },

    query(query) {
      return guarded(false, [] as UsageHistoryPoint[], () =>
        selectPoints(
          {
            provider: query.provider,
            accountKey: query.accountKey,
            windowLabel: query.windowLabel,
            scope: query.scope,
          },
          query.from,
          query.to,
          query.maxPoints,
        ).map((row) => ({
          t: row.t,
          until: row.until,
          used: row.used,
          resetsAt: row.resets_at,
          credits: row.credits,
        })),
      );
    },

    samplesForWindow(provider, accountKey, window) {
      const resetsAt = cycleKey(window.resetsAt);
      const duration = window.durationMinutes;
      if (resetsAt === null || !duration || duration <= 0) return [];
      return guarded(false, [] as UsageSample[], () => {
        const rows = selectPoints(
          { provider, accountKey, windowLabel: window.label, scope: window.scope ?? "" },
          resetsAt - duration * MINUTE_MS,
          now(),
          MAX_SAMPLES_PER_WINDOW / 2,
          { min: resetsAt - CYCLE_TOLERANCE_MS, max: resetsAt + CYCLE_TOLERANCE_MS },
        );
        const samples: UsageSample[] = [];
        for (const row of rows) {
          samples.push({ t: row.t, used: row.used });
          if (row.until - row.t >= 1000) samples.push({ t: row.until, used: row.used });
        }
        return samples.slice(-MAX_SAMPLES_PER_WINDOW);
      });
    },

    close() {
      disabled = true;
      try {
        db?.close();
      } catch {
        // Closing is best effort at shutdown.
      }
      db = undefined;
      statements = undefined;
    },
  };
}
