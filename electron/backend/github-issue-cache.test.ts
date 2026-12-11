import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureExecutedSql, explainCapturedSql } from "../../test/helpers/sqlite-test-utils.js";
import { createGitHubIssueCache } from "./github-issue-cache.js";

const logCalls = vi.hoisted(() => [] as Array<{ level: string; message: string; meta?: Record<string, unknown> }>);
vi.mock("./logger.js", () => {
  const record = (level: string) => (message: string, meta?: Record<string, unknown>) => {
    logCalls.push({ level, message, meta });
  };
  return {
    getLogger: () => ({
      error: record("error"),
      warn: record("warn"),
      info: record("info"),
      debug: record("debug"),
      trace: record("trace"),
    }),
    redactSecrets: (value: string) => value,
  };
});

const roots: string[] = [];
async function tempDb(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-github-issue-cache-"));
  roots.push(root);
  return path.join(root, "github-issue-cache.sqlite");
}

afterEach(async () => {
  logCalls.length = 0;
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

const meta = (connectionId = "gh", extra: { ttlMs?: number } = {}) => ({ connectionId, ...extra });

describe("GitHub issue cache", () => {
  it("marks an entry stale at its TTL without deleting it", async () => {
    let now = 100;
    const cache = createGitHubIssueCache(await tempDb(), { now: () => now });
    expect(cache.write("scope", "detail:1", { title: "Open" }, meta("gh", { ttlMs: 25 }))).toBe(true);
    now = 126;
    expect(cache.read("scope", "detail:1")).toBeUndefined();
    expect(cache.readAny("scope", "detail:1")).toEqual({
      value: { title: "Open" },
      fetchedAt: 100,
      expiresAt: 125,
      stale: true,
    });
    cache.close();
  });

  it("serves a stale entry until the retention limit and then drops it", async () => {
    let now = 100;
    const cache = createGitHubIssueCache(await tempDb(), { now: () => now, maxRetentionMs: 30 });
    cache.write("scope", "old", { n: 1 }, meta("gh", { ttlMs: 5 }));
    now = 120;
    expect(cache.readAny("scope", "old")?.stale).toBe(true);
    now = 131;
    expect(cache.readAny("scope", "old")).toBeUndefined();
    cache.close();
  });

  it("persists entries across a restart", async () => {
    const dbPath = await tempDb();
    let now = 10_000;
    const first = createGitHubIssueCache(dbPath, { now: () => now });
    first.write("scope", "search:v1:x", { issues: [1] }, meta());
    first.close();
    now += 50;
    const second = createGitHubIssueCache(dbPath, { now: () => now });
    expect(second.read("scope", "search:v1:x")).toMatchObject({ value: { issues: [1] }, fetchedAt: 10_000 });
    second.close();
  });

  it("enforces the entry-count, per-entry and total byte limits, oldest first", async () => {
    let now = 1;
    const cache = createGitHubIssueCache(await tempDb(), {
      now: () => now,
      maxEntries: 2,
      maxEntryBytes: 32,
      maxTotalBytes: 15,
    });
    expect(cache.write("s", "too-big", { text: "x".repeat(100) }, meta())).toBe(false);
    expect(cache.write("s", "a", { v: "a" }, meta())).toBe(true);
    now += 1;
    cache.write("s", "b", { v: "b" }, meta());
    expect(cache.readAny("s", "a")).toBeUndefined();
    expect(cache.readAny("s", "b")).toBeDefined();
    cache.close();

    const counted = createGitHubIssueCache(await tempDb(), { now: () => now, maxEntries: 2 });
    for (const key of ["a", "b", "c"]) {
      now += 1;
      counted.write("s", key, { key }, meta());
    }
    expect(counted.readAny("s", "a")).toBeUndefined();
    expect(counted.readAny("s", "b")).toBeDefined();
    expect(counted.readAny("s", "c")).toBeDefined();
    counted.close();
  });

  it("prunes entries older than the retention limit", async () => {
    let now = 1;
    const cache = createGitHubIssueCache(await tempDb(), { now: () => now, maxRetentionMs: 10 });
    cache.write("s", "a", { v: 1 }, meta());
    now += 11;
    expect(cache.prune()).toBe(1);
    cache.close();
  });

  it("replaces the old maintenance index on an existing database and uses the covering index", async () => {
    const dbPath = await tempDb();
    const seeded = createGitHubIssueCache(dbPath, { now: () => 5 });
    expect(seeded.write("scope", "old", { value: "preserved" }, meta())).toBe(true);
    seeded.close();
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`DROP INDEX idx_github_issue_cache_fetched_size;
      CREATE INDEX idx_github_issue_cache_lru ON github_issue_cache_entries(fetched_at);`);
    legacy.close();

    const cache = createGitHubIssueCache(dbPath, { now: () => 10, maxRetentionMs: 20 });
    expect(cache.readAny("scope", "old")?.value).toEqual({ value: "preserved" });
    cache.close();
    const db = new DatabaseSync(dbPath);
    expect(db.prepare("PRAGMA index_info(idx_github_issue_cache_fetched_size)").all()).toMatchObject([
      { seqno: 0, name: "fetched_at" },
      { seqno: 1, name: "size_bytes" },
    ]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='idx_github_issue_cache_lru'").get()).toBeUndefined();
    db.close();
  });

  it("executes retention and byte aggregation through the maintenance index", async () => {
    const dbPath = await tempDb();
    const { sql } = await captureExecutedSql(() => {
      const cache = createGitHubIssueCache(dbPath, { now: () => 10_000, maxRetentionMs: 100 });
      cache.prune();
      cache.close();
    });
    const retentionSql = sql.find((statement) =>
      statement.includes("DELETE FROM github_issue_cache_entries WHERE fetched_at"),
    );
    const byteSumSql = sql.find(
      (statement) => statement.includes("COUNT(*) AS count") && statement.includes("SUM(size_bytes)"),
    );
    expect(retentionSql).toContain("fetched_at <= ?");
    expect(retentionSql).not.toContain("fetched_at +");
    expect(byteSumSql).toContain("SUM(size_bytes)");

    const db = new DatabaseSync(dbPath);
    expect(
      explainCapturedSql(db, retentionSql!)
        .map(({ detail }) => detail)
        .join(" "),
    ).toContain("idx_github_issue_cache_fetched_size");
    expect(
      explainCapturedSql(db, byteSumSql!)
        .map(({ detail }) => detail)
        .join(" "),
    ).toContain("COVERING INDEX idx_github_issue_cache_fetched_size");
    db.close();
  });

  it("prunes entries exactly at the retention cutoff and enforces byte limits on replacement", async () => {
    let now = 100;
    const dbPath = await tempDb();
    const cache = createGitHubIssueCache(dbPath, { now: () => now, maxRetentionMs: 10, maxTotalBytes: 20 });
    cache.write("s", "cutoff", { x: 1 }, meta());
    now = 110;
    expect(cache.prune()).toBe(1);
    expect(cache.readAny("s", "cutoff")).toBeUndefined();
    now = 111;
    cache.write("s", "replace", "a", meta());
    now = 112;
    cache.write("s", "other", "1234567890", meta());
    now = 113;
    expect(cache.write("s", "replace", "x".repeat(15), meta())).toBe(true);
    expect(cache.readAny("s", "other")).toBeUndefined();
    expect(cache.readAny("s", "replace")?.value).toBe("x".repeat(15));
    cache.close();
  });

  it("keeps insertion order for same-time entries when enforcing the count limit", async () => {
    const cache = createGitHubIssueCache(await tempDb(), { now: () => 100, maxEntries: 1 });
    cache.write("s", "first", { n: "older larger item" }, meta());
    cache.write("s", "second", { n: 2 }, meta());
    expect(cache.readAny("s", "first")).toBeUndefined();
    expect(cache.readAny("s", "second")?.value).toEqual({ n: 2 });
    cache.close();
  });

  it("isolates scopes (token, profile, connection settings) and hashes them at rest", async () => {
    const dbPath = await tempDb();
    const cache = createGitHubIssueCache(dbPath);
    cache.write("scope-token-a", "detail:1", { title: "private" }, meta());
    cache.write("scope-token-b", "detail:1", { title: "other" }, meta());
    expect(cache.read("scope-token-a", "detail:1")?.value).toEqual({ title: "private" });
    expect(cache.read("scope-token-c", "detail:1")).toBeUndefined();
    expect(cache.invalidate("scope-token-a")).toBe(1);
    expect(cache.read("scope-token-b", "detail:1")?.value).toEqual({ title: "other" });
    cache.close();

    const db = new DatabaseSync(dbPath);
    const rows = db.prepare("SELECT scope_hash FROM github_issue_cache_entries").all() as Array<{ scope_hash: string }>;
    db.close();
    expect(rows).toHaveLength(1);
    expect(rows[0].scope_hash).not.toContain("scope-token");
  });

  it("invalidates a scope except the kept key prefix, and removes one key", async () => {
    const cache = createGitHubIssueCache(await tempDb());
    for (const key of ["filters:v1:a", "search:v1:a", "detail:v1:a"]) cache.write("scope", key, { key }, meta());
    expect(cache.remove("scope", "detail:v1:a")).toBe(true);
    expect(cache.invalidate("scope", { keepKeyPrefix: "filters:" })).toBe(1);
    expect(cache.read("scope", "filters:v1:a")).toBeDefined();
    expect(cache.read("scope", "search:v1:a")).toBeUndefined();
    cache.close();
  });

  it("removes every entry of a connection, whatever scope it was read with", async () => {
    const cache = createGitHubIssueCache(await tempDb());
    cache.write("old-token", "search:1", { n: 1 }, meta("gh-1"));
    cache.write("new-token", "search:1", { n: 2 }, meta("gh-1"));
    cache.write("other", "search:1", { n: 3 }, meta("gh-2"));
    expect(cache.removeConnection("gh-1")).toBe(2);
    expect(cache.readAny("old-token", "search:1")).toBeUndefined();
    expect(cache.readAny("new-token", "search:1")).toBeUndefined();
    expect(cache.readAny("other", "search:1")?.value).toEqual({ n: 3 });
    cache.close();
  });

  it("drops a malformed entry without breaking other reads", async () => {
    const dbPath = await tempDb();
    const cache = createGitHubIssueCache(dbPath);
    cache.write("s", "valid", { ok: true }, meta());
    cache.write("s", "other", { ok: true }, meta());
    cache.close();
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE github_issue_cache_entries SET value_json = '{bad json' WHERE cache_key = 'valid'").run();
    db.close();
    const reopened = createGitHubIssueCache(dbPath);
    expect(reopened.readAny("s", "valid")).toBeUndefined();
    expect(reopened.readAny("s", "other")).toBeDefined();
    reopened.close();
  });

  it("rebuilds a corrupt database, logging the code only", async () => {
    const dbPath = await tempDb();
    await fs.writeFile(dbPath, "this is definitely not a sqlite database, just text ".repeat(40));
    const cache = createGitHubIssueCache(dbPath);
    expect(cache.write("s", "k", { recovered: true }, meta())).toBe(true);
    expect(cache.read("s", "k")?.value).toEqual({ recovered: true });
    cache.close();
    const warning = logCalls.find((call) => /corrupt/.test(call.message));
    expect(warning?.meta).toEqual({ code: expect.any(String), sqliteCode: expect.any(Number) });
    expect(JSON.stringify(logCalls)).not.toContain(dbPath);
  });

  it("does not delete a database with a newer schema and is unavailable instead", async () => {
    const dbPath = await tempDb();
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE github_issue_cache_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.exec("INSERT INTO github_issue_cache_metadata VALUES ('schema_version', '99')");
    db.close();
    const cache = createGitHubIssueCache(dbPath);
    expect(cache.write("s", "k", { a: 1 }, meta())).toBe(false);
    cache.close();
    const kept = new DatabaseSync(dbPath);
    expect(kept.prepare("SELECT value FROM github_issue_cache_metadata").get()).toEqual({ value: "99" });
    kept.close();
  });

  it("degrades to a no-op cache when storage cannot be opened, logging the reason only", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-github-issue-cache-unavailable-"));
    roots.push(root);
    const blocker = path.join(root, "not-a-directory");
    await fs.writeFile(blocker, "occupied");
    const cache = createGitHubIssueCache(path.join(blocker, "github-issue-cache.sqlite"));
    expect(cache.read("s", "k")).toBeUndefined();
    expect(cache.readAny("s", "k")).toBeUndefined();
    expect(cache.write("s", "k", { ok: true }, meta())).toBe(false);
    expect(cache.invalidate("s")).toBe(0);
    expect(cache.removeConnection("gh")).toBe(0);
    cache.close();
    const warning = logCalls.find((call) => /unavailable/.test(call.message));
    expect(warning?.meta).toMatchObject({ reason: "directory" });
    expect(JSON.stringify(logCalls)).not.toContain(root);
  });

  it("fails closed after a runtime database error", async () => {
    const dbPath = await tempDb();
    const cache = createGitHubIssueCache(dbPath);
    cache.write("scope", "issue", { summary: "before" }, meta());
    const db = new DatabaseSync(dbPath);
    db.exec("DROP TABLE github_issue_cache_entries");
    db.close();
    expect(cache.invalidate("scope")).toBe(0);
    expect(cache.readAny("scope", "issue")).toBeUndefined();
    expect(cache.write("scope", "issue", { summary: "after" }, meta())).toBe(false);
    cache.close();
  });
});
