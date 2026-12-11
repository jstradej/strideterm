import { giteaReviewRevisionSchema, type GiteaReviewRevision } from "../shared/gitea-requests.js";
/// <reference types="node" />
import fs from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  matchesGitHubCommentReservation,
  matchesGitHubReceiptTarget,
  type GitHubCommentReceipt,
} from "./github-comment-receipt.js";
import { gitHubReviewStates, type GitHubInlineReviewReceipt } from "./github-inline-review-receipt.js";
import type { ReviewBridgePostAsGeneral, ReviewBridgeReanchor } from "./ipc-schemas.js";
import {
  GitHubCommentPublishUncertainError,
  GitHubReviewPublishUncertainError,
} from "./github-comment-publish-error.js";
import {
  buildGitHubReviewAnchor,
  sameGitHubDiffIdentity,
  sameGitHubDiffRevision,
  type GitHubDiffIdentity,
  type GitHubDiffRevision,
  type GitHubDiffSnapshot,
  type GitHubReviewAnchor,
} from "./github-review-anchor.js";
import {
  buildAgentInstructions,
  buildBriefMarkdown,
  buildDraftsMarkdown,
  buildLocalCommentSummary,
  buildLocalCommentTitle,
  buildPrExportDir,
  buildSyncStatusMarkdown,
  buildCommentStatus,
  buildCommentSummary,
  buildCommentTitle,
  buildThreadsMarkdown,
  collapseText,
  firstNonEmpty,
  isActiveThread,
  REVIEW_PROVIDER_LABELS_TEXT,
  toThreadExport,
} from "./review-bridge-format.js";
import { requireReviewProvider } from "../shared/review-providers.js";
import { isGitLabDraftAnchor } from "../shared/review-draft-anchor.js";

/**
 * A remote thread id: a number for Azure DevOps and GitHub, GitLab's opaque string discussion id
 * (40 hex characters). A numeric string is a number (callers have always been allowed to pass one);
 * a digit string too long to be a safe integer stays a string so it is never rounded.
 */
function normalizeThreadId(value: unknown): number | string | null {
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : null;
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  if (/^\d+$/u.test(text) && Number.isSafeInteger(Number(text))) return Number(text);
  return text;
}

const isThreadId = (value: unknown): boolean => normalizeThreadId(value) !== null;

// SQLite rows returned by DatabaseSync are plain objects; we cast to this
// record type throughout to avoid per-field casts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SqlRow = Record<string, any>;

interface ClaimedDraft {
  queueEntry: SqlRow;
  draftRow: SqlRow;
  commentRow: SqlRow;
}

interface InlineReviewSelection {
  draftId: string;
  draftUpdatedAt: string;
  queueUpdatedAt: string;
}

interface SyncSummary {
  prKey: string;
  provider?: string;
  connectionId?: string;
  existingWorkspaceId?: string;
  reviewWorkspaceId?: string;
  repository?: { id?: string; name?: string };
  project?: { id?: string; name?: string };
  pullRequest?: {
    id?: string | number;
    title?: string;
    sourceCommitId?: string;
    targetCommitId?: string;
    sourceRefName?: string;
    targetRefName?: string;
    status?: string;
    webUrl?: string;
    url?: string;
    mergeStatus?: string;
    creationDate?: string | null;
  };
  role?: string;
  lastRemoteActivityAt?: string | null;
  lastSeenActivityAt?: string | null;
  changedFiles?: unknown[];
  githubDiffRevision?: GitHubDiffSnapshot | null;
  giteaRevision?: GiteaReviewRevision;
  githubDiffIdentity?: GitHubDiffIdentity;
  githubReviewCommentsPartial?: boolean;
  localChangedFiles?: unknown[];
  attentionReason?: string;
  myVote?: number;
  checks?: unknown;
  author?: unknown;
  reviewerSummary?: unknown;
  threads?: Record<string, unknown>[];
  issueComments?: {
    id?: string | number;
    body?: string;
    createdAt?: string | null;
    updatedAt?: string | null;
    author?: Record<string, unknown>;
  }[];
}

interface AgentPromptInput {
  promptId?: string;
  title: string;
  description?: string;
  template: string;
  sortOrder?: number;
}

function toJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function fromJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || !value.trim()) {
    return fallback;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

/** One row of the durable publish journal; `payload` fields (items, decision, expected SHA, …) are spread over the columns. */
export interface StoredPublishOperation {
  operationId: string;
  prKey: string;
  kind: string;
  state: string;
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}

const PUBLISH_OPERATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export async function createReviewBridgeStore(rootPath: string) {
  const normalizedRoot = path.resolve(rootPath);
  await fs.mkdir(normalizedRoot, { recursive: true });
  await fs.mkdir(path.join(normalizedRoot, "exports"), { recursive: true });
  await fs.mkdir(path.join(normalizedRoot, "logs"), { recursive: true });

  const databasePath = path.join(normalizedRoot, "review-bridge.db");
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS pull_requests (
      pr_key TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      workspace_id TEXT DEFAULT '',
      review_workspace_id TEXT DEFAULT '',
      repository_id TEXT NOT NULL,
      repository_name TEXT DEFAULT '',
      project_id TEXT DEFAULT '',
      project_name TEXT DEFAULT '',
      pull_request_id INTEGER NOT NULL,
      title TEXT DEFAULT '',
      source_ref TEXT DEFAULT '',
      target_ref TEXT DEFAULT '',
      status TEXT DEFAULT '',
      role TEXT DEFAULT '',
      remote_updated_at TEXT DEFAULT NULL,
      last_seen_activity_at TEXT DEFAULT NULL,
      last_imported_at TEXT DEFAULT NULL,
      export_dir TEXT DEFAULT '',
      changed_files_json TEXT DEFAULT '[]',
      local_changed_files_json TEXT DEFAULT '[]',
      payload_json TEXT DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS review_threads (
      pr_key TEXT NOT NULL,
      remote_thread_id INTEGER NOT NULL,
      status TEXT DEFAULT '',
      is_deleted INTEGER DEFAULT 0,
      file_path TEXT DEFAULT '',
      line_start INTEGER DEFAULT NULL,
      line_end INTEGER DEFAULT NULL,
      published_at TEXT DEFAULT NULL,
      updated_at TEXT DEFAULT NULL,
      payload_json TEXT DEFAULT '{}',
      PRIMARY KEY (pr_key, remote_thread_id)
    );

    CREATE TABLE IF NOT EXISTS review_comments (
      comment_key TEXT PRIMARY KEY,
      pr_key TEXT NOT NULL,
      remote_thread_id INTEGER DEFAULT NULL,
      comment_kind TEXT DEFAULT 'answer-question',
      display_index INTEGER DEFAULT NULL,
      title TEXT DEFAULT '',
      summary TEXT DEFAULT '',
      status TEXT DEFAULT 'ready-for-agent',
      priority TEXT DEFAULT 'medium',
      assigned_agent TEXT DEFAULT '',
      last_remote_hash TEXT DEFAULT '',
      last_local_hash TEXT DEFAULT '',
      created_at TEXT DEFAULT NULL,
      updated_at TEXT DEFAULT NULL,
      payload_json TEXT DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS draft_responses (
      draft_id TEXT PRIMARY KEY,
      comment_key TEXT NOT NULL,
      pr_key TEXT NOT NULL,
      body TEXT DEFAULT '',
      status TEXT DEFAULT 'draft',
      author_agent TEXT DEFAULT '',
      confidence REAL DEFAULT NULL,
      needs_human_approval INTEGER DEFAULT 1,
      created_at TEXT DEFAULT NULL,
      updated_at TEXT DEFAULT NULL,
      payload_json TEXT DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS agent_notes (
      note_id TEXT PRIMARY KEY,
      comment_key TEXT DEFAULT '',
      pr_key TEXT NOT NULL,
      author_agent TEXT DEFAULT '',
      body TEXT DEFAULT '',
      created_at TEXT DEFAULT NULL,
      updated_at TEXT DEFAULT NULL,
      payload_json TEXT DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS agent_prompts (
      prompt_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      template TEXT NOT NULL,
      sort_order INTEGER DEFAULT 0,
      is_default INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sync_queue (
      queue_id TEXT PRIMARY KEY,
      pr_key TEXT NOT NULL,
      comment_key TEXT DEFAULT '',
      operation TEXT DEFAULT '',
      status TEXT DEFAULT 'pending',
      attempts INTEGER DEFAULT 0,
      last_error TEXT DEFAULT '',
      payload_json TEXT DEFAULT '{}',
      created_at TEXT DEFAULT NULL,
      updated_at TEXT DEFAULT NULL
    );

    -- Durable journal of provider publish operations (GitLab "Send as review" and per-item publication): the
    -- review-git operation registry keeps records for 24 h in memory only, so what a crash must not lose
    -- (ids of the draft notes we created, the chosen decision, the expected SHA) lives here. Additive: an
    -- older database gets the table on its next open and nothing existing changes.
    CREATE TABLE IF NOT EXISTS publish_operations (
      operation_id TEXT PRIMARY KEY,
      pr_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS github_comment_receipts (
      operation_id TEXT PRIMARY KEY,
      pr_key TEXT NOT NULL,
      draft_id TEXT NOT NULL,
      comment_id INTEGER NOT NULL,
      target_url TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS github_inline_review_receipts (
      pr_key TEXT NOT NULL,
      api_origin TEXT NOT NULL,
      review_id INTEGER NOT NULL,
      receipt_json TEXT NOT NULL,
      draft_ids_json TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (pr_key, api_origin, review_id)
    );
  `);

  // --- Deterministic migrations using PRAGMA user_version ---
  function tableExists(name: string): boolean {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) != null;
  }
  function columnExists(table: string, column: string): boolean {
    return db
      .prepare(`PRAGMA table_info('${table}')`)
      .all()
      .some((col) => (col as Record<string, unknown>).name === column);
  }

  const MIGRATIONS = [
    // v0 → v1: rename old review_tasks schema to review_comments
    () => {
      if (tableExists("review_tasks")) {
        if (tableExists("review_comments")) {
          db.exec("ALTER TABLE review_comments RENAME TO thread_comments");
        }
        db.exec("ALTER TABLE review_tasks RENAME TO review_comments");
      }
    },
    // v1 → v2: ensure thread_comments table exists
    () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS thread_comments (
          pr_key TEXT NOT NULL,
          remote_thread_id INTEGER NOT NULL,
          remote_comment_id INTEGER NOT NULL,
          parent_remote_comment_id INTEGER DEFAULT 0,
          author_kind TEXT DEFAULT '',
          author_label TEXT DEFAULT '',
          body_markdown TEXT DEFAULT '',
          body_plain TEXT DEFAULT '',
          direction TEXT DEFAULT 'inbound',
          created_at TEXT DEFAULT NULL,
          updated_at TEXT DEFAULT NULL,
          payload_json TEXT DEFAULT '{}',
          PRIMARY KEY (pr_key, remote_thread_id, remote_comment_id)
        )
      `);
    },
    // v2 → v3: rename task_key/task_kind columns across tables
    () => {
      if (columnExists("review_comments", "task_key")) {
        db.exec("ALTER TABLE review_comments RENAME COLUMN task_key TO comment_key");
      }
      if (columnExists("review_comments", "task_kind")) {
        db.exec("ALTER TABLE review_comments RENAME COLUMN task_kind TO comment_kind");
      }
      if (columnExists("draft_responses", "task_key")) {
        db.exec("ALTER TABLE draft_responses RENAME COLUMN task_key TO comment_key");
      }
      if (columnExists("sync_queue", "task_key")) {
        db.exec("ALTER TABLE sync_queue RENAME COLUMN task_key TO comment_key");
      }
      if (columnExists("agent_notes", "task_key")) {
        db.exec("ALTER TABLE agent_notes RENAME COLUMN task_key TO comment_key");
      }
    },
    // v3 → v4: add display_index, fix_status, fix_summary columns
    () => {
      if (!columnExists("review_comments", "display_index")) {
        db.exec("ALTER TABLE review_comments ADD COLUMN display_index INTEGER DEFAULT NULL");
      }
      if (!columnExists("review_comments", "fix_status")) {
        db.exec("ALTER TABLE review_comments ADD COLUMN fix_status TEXT DEFAULT NULL");
      }
      if (!columnExists("review_comments", "fix_summary")) {
        db.exec("ALTER TABLE review_comments ADD COLUMN fix_summary TEXT DEFAULT NULL");
      }
    },
    // Keep inline GitHub work invisible to the legacy publisher on downgrade.
    () => {
      db.exec(`
        CREATE VIEW IF NOT EXISTS github_inline_review_comments AS
          SELECT c.comment_key FROM review_comments c
          JOIN pull_requests p ON p.pr_key = c.pr_key
          WHERE p.provider = 'github' AND c.remote_thread_id IS NULL
            AND (length(json_extract(c.payload_json, '$.filePath')) > 0
              OR json_extract(c.payload_json, '$.lineNumber') IS NOT NULL);
        UPDATE sync_queue SET status = CASE status
          WHEN 'processing' THEN 'github-inline-uncertain'
          ELSE 'github-inline-' || status END
          WHERE comment_key IN (SELECT comment_key FROM github_inline_review_comments)
            AND status IN ('pending', 'failed', 'processing');
        CREATE TRIGGER IF NOT EXISTS guard_github_inline_queue_insert BEFORE INSERT ON sync_queue
          WHEN NEW.status IN ('pending', 'failed', 'processing')
            AND NEW.comment_key IN (SELECT comment_key FROM github_inline_review_comments)
          BEGIN SELECT RAISE(ABORT, 'This GitHub inline draft requires a newer runtime to publish.'); END;
        CREATE TRIGGER IF NOT EXISTS guard_github_inline_queue_update BEFORE UPDATE ON sync_queue
          WHEN NEW.status IN ('pending', 'failed', 'processing')
            AND NEW.comment_key IN (SELECT comment_key FROM github_inline_review_comments)
          BEGIN SELECT RAISE(ABORT, 'This GitHub inline draft requires a newer runtime to publish.'); END;
      `);
    },
    // v5 → v6: support per-PR comment ordering and display-index allocation.
    () => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_review_comments_pr_display_order
          ON review_comments(pr_key, display_index, created_at, comment_key)
      `);
    },
  ];

  const currentVersion = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  for (let i = currentVersion; i < MIGRATIONS.length; i++) {
    MIGRATIONS[i]();
    db.exec(`PRAGMA user_version = ${i + 1}`);
  }

  // Backfill display_index for existing rows that don't have one
  db.exec(`
    UPDATE review_comments SET display_index = (
      SELECT COUNT(*) FROM review_comments AS t2
      WHERE t2.pr_key = review_comments.pr_key
        AND t2.rowid <= review_comments.rowid
    ) WHERE display_index IS NULL
  `);

  let closed = false;
  let pending: Promise<unknown> = Promise.resolve();
  const queueScope = new AsyncLocalStorage<true>();

  const statements = {
    upsertPullRequest: db.prepare(`
      INSERT INTO pull_requests (
        pr_key, provider, connection_id, workspace_id, review_workspace_id, repository_id, repository_name,
        project_id, project_name, pull_request_id, title, source_ref, target_ref, status, role,
        remote_updated_at, last_seen_activity_at, last_imported_at, export_dir, changed_files_json,
        local_changed_files_json, payload_json
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(pr_key) DO UPDATE SET
        provider = excluded.provider,
        connection_id = excluded.connection_id,
        workspace_id = excluded.workspace_id,
        review_workspace_id = excluded.review_workspace_id,
        repository_id = excluded.repository_id,
        repository_name = excluded.repository_name,
        project_id = excluded.project_id,
        project_name = excluded.project_name,
        pull_request_id = excluded.pull_request_id,
        title = excluded.title,
        source_ref = excluded.source_ref,
        target_ref = excluded.target_ref,
        status = excluded.status,
        role = excluded.role,
        remote_updated_at = excluded.remote_updated_at,
        last_seen_activity_at = excluded.last_seen_activity_at,
        last_imported_at = excluded.last_imported_at,
        export_dir = excluded.export_dir,
        changed_files_json = excluded.changed_files_json,
        local_changed_files_json = excluded.local_changed_files_json,
        payload_json = excluded.payload_json
    `),
    deleteThreadsForPr: db.prepare("DELETE FROM review_threads WHERE pr_key = ?"),
    deleteThreadCommentsForPr: db.prepare("DELETE FROM thread_comments WHERE pr_key = ?"),
    deleteThreadById: db.prepare("DELETE FROM review_threads WHERE pr_key = ? AND remote_thread_id = ?"),
    deleteThreadCommentById: db.prepare(
      "DELETE FROM thread_comments WHERE pr_key = ? AND remote_thread_id = ? AND remote_comment_id = ?",
    ),
    insertThread: db.prepare(`
      INSERT INTO review_threads (
        pr_key, remote_thread_id, status, is_deleted, file_path, line_start, line_end, published_at, updated_at, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    insertThreadComment: db.prepare(`
      INSERT INTO thread_comments (
        pr_key, remote_thread_id, remote_comment_id, parent_remote_comment_id, author_kind, author_label,
        body_markdown, body_plain, direction, created_at, updated_at, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    selectCommentStatusesByPr: db.prepare(`
      SELECT comment_key, remote_thread_id, status FROM review_comments WHERE pr_key = ?
    `),
    selectCommentByKey: db.prepare(`
      SELECT * FROM review_comments WHERE comment_key = ?
    `),
    selectCommentByThread: db.prepare(`
      SELECT * FROM review_comments WHERE pr_key = ? AND remote_thread_id = ?
    `),
    upsertComment: db.prepare(`
      INSERT INTO review_comments (
        comment_key, pr_key, remote_thread_id, comment_kind, display_index, title, summary, status, priority, assigned_agent,
        last_remote_hash, last_local_hash, created_at, updated_at, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(comment_key) DO UPDATE SET
        pr_key = excluded.pr_key,
        remote_thread_id = excluded.remote_thread_id,
        comment_kind = excluded.comment_kind,
        title = excluded.title,
        summary = excluded.summary,
        status = excluded.status,
        priority = excluded.priority,
        assigned_agent = COALESCE(NULLIF(review_comments.assigned_agent, ''), excluded.assigned_agent),
        last_remote_hash = excluded.last_remote_hash,
        updated_at = excluded.updated_at,
        payload_json = excluded.payload_json
    `),
    dismissAllCommentsForPr: db.prepare(`
      UPDATE review_comments
      SET status = 'dismissed', updated_at = ?
      WHERE pr_key = ? AND remote_thread_id IS NOT NULL
    `),
    markSeen: db.prepare(`
      UPDATE pull_requests
      SET last_seen_activity_at = ?
      WHERE pr_key = ?
    `),
    upsertDraft: db.prepare(`
      INSERT INTO draft_responses (
        draft_id, comment_key, pr_key, body, status, author_agent, confidence, needs_human_approval,
        created_at, updated_at, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(draft_id) DO UPDATE SET
        comment_key = excluded.comment_key,
        pr_key = excluded.pr_key,
        body = excluded.body,
        status = excluded.status,
        author_agent = excluded.author_agent,
        confidence = excluded.confidence,
        needs_human_approval = excluded.needs_human_approval,
        updated_at = excluded.updated_at,
        payload_json = excluded.payload_json
    `),
    selectDraftById: db.prepare(`
      SELECT * FROM draft_responses WHERE draft_id = ?
    `),
    selectLatestDraftByComment: db.prepare(`
      SELECT * FROM draft_responses WHERE comment_key = ? ORDER BY updated_at DESC, draft_id DESC LIMIT 1
    `),
    upsertQueueItem: db.prepare(`
      INSERT INTO sync_queue (
        queue_id, pr_key, comment_key, operation, status, attempts, last_error, payload_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(queue_id) DO UPDATE SET
        pr_key = excluded.pr_key,
        comment_key = excluded.comment_key,
        operation = excluded.operation,
        status = excluded.status,
        last_error = excluded.last_error,
        payload_json = excluded.payload_json,
        updated_at = excluded.updated_at
    `),
    selectGitHubInlineComment: db.prepare(`
      SELECT comment_key FROM github_inline_review_comments WHERE comment_key = ?
    `),
    selectPendingQueueByPr: db.prepare(`
      SELECT * FROM sync_queue
      WHERE pr_key = ? AND status IN ('pending', 'failed', 'github-inline-pending', 'github-inline-failed')
      ORDER BY created_at ASC, queue_id ASC
    `),
    insertGitHubCommentReceipt: db.prepare(`
      INSERT INTO github_comment_receipts (operation_id, pr_key, draft_id, comment_id, target_url, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    insertGitHubInlineReviewReceipt: db.prepare(`
      INSERT INTO github_inline_review_receipts (pr_key, api_origin, review_id, receipt_json, draft_ids_json, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    updateQueueState: db.prepare(`
      UPDATE sync_queue
      SET status = ?, attempts = ?, last_error = ?, payload_json = ?, updated_at = ?
      WHERE queue_id = ?
    `),
    selectUncertainQueueById: db.prepare(`
      SELECT updated_at FROM sync_queue WHERE queue_id = ?
        AND status IN ('github-inline-uncertain', 'github-comment-uncertain')
    `),
    selectProcessingQueueById: db.prepare(`
      SELECT queue_id FROM sync_queue WHERE queue_id = ? AND status IN ('processing', 'github-inline-processing')
    `),
    selectProcessingQueueByComment: db.prepare(`
      SELECT queue_id FROM sync_queue WHERE comment_key = ? AND status IN ('processing', 'github-inline-processing') LIMIT 1
    `),
    selectProcessingQueue: db.prepare(`
      SELECT * FROM sync_queue WHERE status IN ('processing', 'github-inline-processing') ORDER BY created_at ASC, queue_id ASC
    `),
    updateDraftState: db.prepare(`
      UPDATE draft_responses
      SET status = ?, updated_at = ?, payload_json = ?
      WHERE draft_id = ?
    `),
    updateCommentState: db.prepare(`
      UPDATE review_comments
      SET status = ?, updated_at = ?
      WHERE comment_key = ?
    `),
    // Rewrite only what a local draft comment derives from its body. Going
    // through upsertComment would re-state status, priority and the sync
    // hashes, so an edit of a queued draft would quietly unqueue it.
    updateLocalCommentText: db.prepare(`
      UPDATE review_comments
      SET title = ?, summary = ?, payload_json = ?, updated_at = ?
      WHERE comment_key = ?
    `),
    selectLocalAnchoredComments: db.prepare(`
      SELECT comment_key, payload_json FROM review_comments
      WHERE pr_key = ? AND remote_thread_id IS NULL AND comment_kind IN ('draft', 'local-comment')
    `),
    updateCommentPayload: db.prepare(`
      UPDATE review_comments
      SET payload_json = ?, updated_at = ?
      WHERE comment_key = ?
    `),
    updateDraftBody: db.prepare(`
      UPDATE draft_responses
      SET body = ?, updated_at = ?
      WHERE draft_id = ?
    `),
    deleteDraftById: db.prepare(`
      DELETE FROM draft_responses WHERE draft_id = ?
    `),
    deleteQueueByDraft: db.prepare(`
      DELETE FROM sync_queue WHERE queue_id = ?
    `),
    deleteCommentByKey: db.prepare(`
      DELETE FROM review_comments WHERE comment_key = ?
    `),
    upsertAgentPrompt: db.prepare(`
      INSERT INTO agent_prompts (prompt_id, title, description, template, sort_order, is_default, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(prompt_id) DO UPDATE SET
        title = excluded.title,
        description = excluded.description,
        template = excluded.template,
        sort_order = excluded.sort_order,
        updated_at = excluded.updated_at
    `),
    selectAllAgentPrompts: db.prepare(`
      SELECT * FROM agent_prompts ORDER BY sort_order ASC, created_at ASC
    `),
    deleteAgentPrompt: db.prepare(`
      DELETE FROM agent_prompts WHERE prompt_id = ?
    `),
    deleteAllAgentPrompts: db.prepare(`
      DELETE FROM agent_prompts
    `),
    deleteDraftsByComment: db.prepare(`
      DELETE FROM draft_responses WHERE comment_key = ?
    `),
    deleteQueueByComment: db.prepare(`
      DELETE FROM sync_queue WHERE comment_key = ?
    `),
    updateCommentFixStatus: db.prepare(`
      UPDATE review_comments
      SET fix_status = ?, fix_summary = ?, updated_at = ?
      WHERE comment_key = ?
    `),
    selectPullRequestContext: db.prepare(`
      SELECT * FROM pull_requests WHERE pr_key = ?
    `),
    selectPrKeyByWorkspaceId: db.prepare(`
      SELECT pr_key FROM pull_requests WHERE review_workspace_id = ? ORDER BY rowid DESC LIMIT 1
    `),
    selectThreadsForPr: db.prepare(`
      SELECT * FROM review_threads WHERE pr_key = ? ORDER BY COALESCE(updated_at, published_at, '') DESC, remote_thread_id DESC
    `),
    selectThreadCommentsForPr: db.prepare(`
      SELECT * FROM thread_comments WHERE pr_key = ? ORDER BY remote_thread_id ASC, created_at ASC, remote_comment_id ASC
    `),
    selectCommentsForPr: db.prepare(`
      SELECT * FROM review_comments WHERE pr_key = ? ORDER BY display_index ASC, created_at ASC, comment_key ASC
    `),
    nextDisplayIndex: db.prepare(`
      SELECT COALESCE(MAX(display_index), 0) + 1 AS next_index FROM review_comments WHERE pr_key = ?
    `),
    upsertPublishOperation: db.prepare(`
      INSERT INTO publish_operations (operation_id, pr_key, kind, state, created_at, updated_at, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(operation_id) DO UPDATE SET
        state = excluded.state,
        updated_at = excluded.updated_at,
        payload_json = excluded.payload_json
    `),
    selectRunningPublishOperations: db.prepare(`SELECT * FROM publish_operations WHERE state = 'running'`),
    selectPublishOperationById: db.prepare(`SELECT * FROM publish_operations WHERE operation_id = ?`),
    selectPublishOperationsForPr: db.prepare(`
      SELECT * FROM publish_operations
      WHERE pr_key = ?1 AND (
        state != 'done'
        OR operation_id IN (
          SELECT operation_id FROM publish_operations
          WHERE pr_key = ?1 AND state = 'done' ORDER BY created_at DESC, rowid DESC LIMIT 20
        )
      )
      ORDER BY created_at DESC, rowid DESC
    `),
    deletePublishOperation: db.prepare(`DELETE FROM publish_operations WHERE operation_id = ?`),
    prunePublishOperations: db.prepare(`
      DELETE FROM publish_operations WHERE state = 'done' AND updated_at < ?
    `),
    selectDraftsForPr: db.prepare(`
      SELECT * FROM draft_responses WHERE pr_key = ? ORDER BY updated_at DESC, draft_id DESC
    `),
    selectQueueForPr: db.prepare(`
      SELECT * FROM sync_queue WHERE pr_key = ? ORDER BY created_at ASC, queue_id ASC
    `),
  };

  // Every operation runs alone, in call order. One that starts ANOTHER store
  // operation and awaits it would wait for itself: the inner one is queued
  // behind the outer, and every later store call queues behind both, for the
  // life of the process. That is refused here instead of hanging, so it shows
  // up as an error in the log rather than as drafts that silently never save.
  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (queueScope.getStore()) {
      return Promise.reject(
        new Error("Review bridge store operation started from inside another one; it would wait for itself forever."),
      );
    }
    const run = () => queueScope.run(true, operation);
    const next = pending.then(run, run) as Promise<T>;
    pending = next.catch(() => {});
    return next;
  }

  // A draft whose publish is in flight is what the provider is being sent.
  // Editing, re-queueing or deleting it then would either be lost when the
  // publish is recorded (the draft is removed) or publish it a second time.
  function finishClaimedPublish(
    { queueEntry, draftRow, commentRow }: ClaimedDraft,
    failure: string | null,
    uncertain: boolean,
  ): void {
    if (failure === null) {
      // The next provider sync will import the published comment.
      statements.deleteDraftById.run(draftRow.draft_id);
      statements.deleteCommentByKey.run(commentRow.comment_key);
      statements.deleteQueueByDraft.run(`sync:${draftRow.draft_id}`);
      return;
    }
    const failedAt = new Date().toISOString();
    statements.updateQueueState.run(
      String(queueEntry.status).startsWith("github-inline-")
        ? uncertain
          ? "github-inline-uncertain"
          : "github-inline-failed"
        : uncertain
          ? "github-comment-uncertain"
          : "failed",
      Number(queueEntry.attempts || 0) + 1,
      failure,
      queueEntry.payload_json || "{}",
      failedAt,
      queueEntry.queue_id,
    );
    statements.updateDraftState.run("failed", failedAt, draftRow.payload_json || "{}", draftRow.draft_id);
    statements.updateCommentState.run("conflict", failedAt, commentRow.comment_key);
  }

  function assertNotPublishing({ draftId, commentKey }: { draftId?: string; commentKey?: string }): void {
    const busy =
      (draftId && statements.selectProcessingQueueById.get(`sync:${draftId}`)) ||
      (commentKey && statements.selectProcessingQueueByComment.get(commentKey));
    if (busy) {
      throw new Error(
        "This comment is being published to the pull request right now. Try again once publishing has finished.",
      );
    }
  }

  // A publish GitHub may or may not have recorded leaves an "uncertain" queue
  // row. Only queueDraftResponse may queue that draft again, and only with the
  // user's confirmation of that exact row; every other path that would reuse,
  // edit or requeue the draft could post the reply twice.
  function assertQueueable(draftId: string, confirmedUncertainAt = ""): void {
    const uncertain = statements.selectUncertainQueueById.get(`sync:${draftId}`) as SqlRow | undefined;
    if (uncertain && !confirmedUncertainAt) {
      throw new Error("Check on GitHub that this draft was not published before queueing it again.");
    }
    if (confirmedUncertainAt && (!uncertain || uncertain.updated_at !== confirmedUncertainAt)) {
      throw new Error("This draft's publish status changed. Refresh and check its latest status on GitHub.");
    }
  }

  function isReusableDraft(draft: SqlRow | null): draft is SqlRow {
    return !!draft && draft.status === "draft" && !statements.selectUncertainQueueById.get(`sync:${draft.draft_id}`);
  }

  function ensureOpen(): void {
    if (closed) {
      throw new Error("Review bridge store is already closed.");
    }
  }

  // Wraps a synchronous mutation in a BEGIN IMMEDIATE/COMMIT transaction.
  // On any error, attempts ROLLBACK (best-effort — its own failure is
  // swallowed) and always rethrows the original error so callers see the
  // exact same failure they would have without the transaction wrapper.
  function withTransaction<T>(fn: () => T): T {
    try {
      db.exec("BEGIN IMMEDIATE TRANSACTION");
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }

  function buildDismissMissingCommentsSql(threadIds: Array<number | string>): string {
    return `
      UPDATE review_comments
      SET status = 'dismissed', updated_at = ?
      WHERE pr_key = ? AND remote_thread_id IS NOT NULL AND remote_thread_id NOT IN (${threadIds.map(() => "?").join(", ")})
    `;
  }

  function mapPublishOperationRow(row: SqlRow): StoredPublishOperation {
    const payload = fromJson<Record<string, unknown>>(row.payload_json, {});
    return {
      ...payload,
      operationId: row.operation_id as string,
      prKey: row.pr_key as string,
      kind: row.kind as string,
      state: row.state as string,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
  }

  function readContext(prKey: string) {
    const prRow = statements.selectPullRequestContext.get(prKey) as SqlRow | undefined;
    if (!prRow) {
      return null;
    }

    const threads = (statements.selectThreadsForPr.all(prKey) as SqlRow[]).map((threadRow) => ({
      id: threadRow.remote_thread_id,
      status: (threadRow.status as string) || "unknown",
      isDeleted: Boolean(threadRow.is_deleted),
      filePath: (threadRow.file_path as string) || "",
      lineStart: Number.isInteger(threadRow.line_start) ? (threadRow.line_start as number) : null,
      lineEnd: Number.isInteger(threadRow.line_end) ? (threadRow.line_end as number) : null,
      publishedDate: (threadRow.published_at as string) || null,
      lastUpdatedDate: (threadRow.updated_at as string) || null,
      comments: [] as SqlRow[],
    }));
    const threadMap = new Map(threads.map((thread) => [thread.id, thread]));
    for (const commentRow of statements.selectThreadCommentsForPr.all(prKey) as SqlRow[]) {
      const thread = threadMap.get(commentRow.remote_thread_id);
      if (!thread) {
        continue;
      }
      thread.comments.push({
        id: commentRow.remote_comment_id,
        parentCommentId: commentRow.parent_remote_comment_id ?? 0,
        content: commentRow.body_markdown || "",
        publishedDate: commentRow.created_at || null,
        lastUpdatedDate: commentRow.updated_at || null,
        commentType: "text",
        author: {
          id: "",
          displayName: commentRow.author_label || "",
          uniqueName: "",
        },
      });
    }

    // #N comes from the stored display_index, never from the row's position.
    // The column is assigned once (MAX + 1) and preserved across syncs exactly
    // so a number stays with its comment; numbering by position handed that
    // number to whoever moved up when a draft comment was deleted, and every
    // #N the agent or the user had already written down pointed at a different
    // comment. Gaps after a delete are the point, not a defect. The v4
    // migration backfills the column, so the 0 fallback is unreachable in
    // practice — and a visibly invalid 0 beats a plausible wrong number.
    const comments = (statements.selectCommentsForPr.all(prKey) as SqlRow[]).map((row) => ({
      commentKey: row.comment_key,
      prKey: row.pr_key,
      remoteThreadId: isThreadId(row.remote_thread_id) ? (row.remote_thread_id as number | string) : null,
      commentKind: (row.comment_kind as string) || "answer-question",
      displayIndex: Number.isInteger(row.display_index) ? (row.display_index as number) : 0,
      title: (row.title as string) || "",
      summary: (row.summary as string) || "",
      status: (row.status as string) || "ready-for-agent",
      priority: (row.priority as string) || "medium",
      assignedAgent: row.assigned_agent || "",
      fixStatus: row.fix_status || null,
      fixSummary: row.fix_summary || null,
      createdAt: row.created_at || null,
      updatedAt: row.updated_at || null,
      payload: fromJson(row.payload_json, {}),
    }));
    const drafts = (statements.selectDraftsForPr.all(prKey) as SqlRow[]).map((row) => ({
      draftId: row.draft_id,
      commentKey: row.comment_key,
      status: row.status || "draft",
      body: row.body || "",
      authorAgent: row.author_agent || "",
      confidence: row.confidence,
      needsHumanApproval: Boolean(row.needs_human_approval),
      createdAt: row.created_at || null,
      updatedAt: row.updated_at || null,
      payload: fromJson(row.payload_json, {}),
    }));
    const syncQueue = (statements.selectQueueForPr.all(prKey) as SqlRow[]).map((row) => ({
      queueId: row.queue_id,
      commentKey: row.comment_key,
      operation: row.operation || "",
      status:
        row.status === "github-inline-uncertain" || row.status === "github-comment-uncertain"
          ? "needs-verification"
          : String(row.status || "pending").replace(/^github-inline-/, ""),
      attempts: row.attempts || 0,
      lastError: row.last_error || "",
      createdAt: row.created_at || null,
      updatedAt: row.updated_at || null,
      payload: fromJson(row.payload_json, {}),
    }));
    const publishOperations = (statements.selectPublishOperationsForPr.all(prKey) as SqlRow[]).map(
      mapPublishOperationRow,
    );
    const exportDir =
      prRow.export_dir ||
      buildPrExportDir(normalizedRoot, {
        provider: prRow.provider,
        connectionId: prRow.connection_id,
        repository: { id: prRow.repository_id, name: prRow.repository_name },
        pullRequest: { id: prRow.pull_request_id },
      });

    const context = {
      provider: requireReviewProvider(prRow.provider).id,
      prKey,
      databasePath,
      rootPath: normalizedRoot,
      exportDir,
      briefMarkdownPath: path.join(exportDir, "agent-brief.md"),
      briefJsonPath: path.join(exportDir, "agent-brief.json"),
      threadsMarkdownPath: path.join(exportDir, "threads.md"),
      draftsMarkdownPath: path.join(exportDir, "drafts.md"),
      syncStatusMarkdownPath: path.join(exportDir, "sync-status.md"),
      connectionId: prRow.connection_id || "",
      repositoryId: prRow.repository_id || "",
      pullRequestId: prRow.pull_request_id,
      workspaceId: prRow.workspace_id || "",
      reviewWorkspaceId: prRow.review_workspace_id || "",
      project: {
        id: prRow.project_id || "",
        name: prRow.project_name || "",
      },
      repository: {
        id: prRow.repository_id || "",
        name: prRow.repository_name || "",
      },
      pullRequest: {
        id: prRow.pull_request_id,
        title: prRow.title || "",
        sourceRefName: prRow.source_ref || "",
        targetRefName: prRow.target_ref || "",
        status: prRow.status || "",
      },
      role: prRow.role || "",
      lastImportedAt: prRow.last_imported_at || null,
      lastSeenActivityAt: prRow.last_seen_activity_at || null,
      changedFiles: fromJson(prRow.changed_files_json, []),
      localChangedFiles: fromJson(prRow.local_changed_files_json, []),
      payload: fromJson(prRow.payload_json, {}),
      threads,
      comments,
      drafts,
      syncQueue,
      publishOperations,
    };
    return {
      ...context,
      agentInstructions: buildAgentInstructions(context),
    };
  }

  const signalPath = path.join(normalizedRoot, ".bridge-signal");

  async function writeExports(context: NonNullable<ReturnType<typeof readContext>>): Promise<void> {
    await fs.mkdir(context.exportDir, { recursive: true });
    const enrichedContext = {
      ...context,
      agentInstructions: buildAgentInstructions(context),
    };
    await Promise.all([
      fs.writeFile(
        path.join(context.exportDir, "meta.json"),
        JSON.stringify(
          {
            provider: context.provider,
            prKey: context.prKey,
            connectionId: context.connectionId,
            repositoryId: context.repositoryId,
            pullRequestId: context.pullRequestId,
            lastImportedAt: context.lastImportedAt,
          },
          null,
          2,
        ),
      ),
      fs.writeFile(context.briefJsonPath, JSON.stringify(enrichedContext, null, 2)),
      fs.writeFile(context.briefMarkdownPath, buildBriefMarkdown(context)),
      fs.writeFile(context.threadsMarkdownPath, buildThreadsMarkdown(context)),
      fs.writeFile(context.draftsMarkdownPath, buildDraftsMarkdown(context)),
      fs.writeFile(context.syncStatusMarkdownPath, buildSyncStatusMarkdown(context)),
    ]);
    // Signal file for instant change notification to the runtime
    await fs.writeFile(signalPath, Date.now().toString()).catch(() => {});
  }

  // Shared post-mutation epilog: re-read the persisted context for a PR and
  // refresh its on-disk exports (or no-op if the PR no longer has a context).
  async function finishAndExport(prKey: string): Promise<ReturnType<typeof readContext>> {
    const context = readContext(prKey);
    if (context) {
      await writeExports(context);
    }
    return context;
  }

  function resolveCommentRow({
    prKey,
    commentKey,
    threadId,
  }: {
    prKey?: string;
    commentKey?: string;
    threadId?: number | string | null;
  }): SqlRow | null {
    if (commentKey) {
      const row = statements.selectCommentByKey.get(commentKey) as SqlRow | undefined;
      return row && row.pr_key === prKey ? row : null;
    }
    const remoteThreadId = normalizeThreadId(threadId);
    if (prKey && remoteThreadId !== null) {
      return (statements.selectCommentByThread.get(prKey, remoteThreadId) as SqlRow) || null;
    }
    return null;
  }

  function mapAgentPromptRow(r: SqlRow) {
    return {
      promptId: r.prompt_id,
      title: r.title,
      description: r.description,
      template: r.template,
      sortOrder: r.sort_order,
      isDefault: Boolean(r.is_default),
    };
  }

  return {
    getRootPath() {
      return normalizedRoot;
    },
    getDatabasePath() {
      return databasePath;
    },
    getPullRequestContext(prKey: string) {
      if (closed || !prKey) {
        return null;
      }
      return readContext(prKey);
    },
    getPrKeyByWorkspaceId(workspaceId: string) {
      if (closed || !workspaceId) {
        return null;
      }
      const row = statements.selectPrKeyByWorkspaceId.get(workspaceId) as SqlRow | undefined;
      return row?.pr_key || null;
    },
    async syncPullRequest(summary: SyncSummary) {
      ensureOpen();
      if (!summary?.prKey) {
        throw new Error("Pull request summary with prKey is required.");
      }
      return enqueue(async () => {
        const now = new Date().toISOString();
        // Merge review comment threads and issue comments (GitHub general conversation)
        // into a unified thread list. Issue comments become virtual threads with a single comment.
        const reviewThreads = (summary.threads || []).map((thread) => toThreadExport(thread));
        const issueThreads = (summary.issueComments || []).map((comment) =>
          toThreadExport({
            id: comment.id,
            status: "active",
            filePath: "",
            lineStart: null,
            lineEnd: null,
            publishedDate: comment.createdAt || null,
            lastUpdatedDate: comment.updatedAt || comment.createdAt || null,
            comments: [
              {
                id: comment.id,
                parentCommentId: 0,
                content: comment.body || "",
                publishedDate: comment.createdAt || null,
                lastUpdatedDate: comment.updatedAt || null,
                commentType: "text",
                author: comment.author || {},
              },
            ],
          }),
        );
        const threads = [...reviewThreads, ...issueThreads];
        const exportDir = buildPrExportDir(normalizedRoot, {
          provider: requireReviewProvider(summary.provider).id,
          connectionId: summary.connectionId,
          repository: summary.repository,
          pullRequest: summary.pullRequest,
        });
        const existingCommentStatuses = new Map(
          (statements.selectCommentStatusesByPr.all(summary.prKey) as SqlRow[]).map((row) => [
            String(row.remote_thread_id),
            String(row.status || ""),
          ]),
        );

        withTransaction(() => {
          // Only GitHub contexts carry a diff revision and review-comment identity to merge with.
          let previous: SqlRow | undefined;
          if (summary.provider === "github") {
            previous = statements.selectPullRequestContext.get(summary.prKey) as SqlRow | undefined;
          }
          const previousPayload = fromJson<{
            githubDiffRevision?: GitHubDiffSnapshot;
            githubReviewCommentIdentity?: GitHubDiffIdentity;
          }>(previous?.payload_json, {});
          const previousRevision = previousPayload.githubDiffRevision;
          const commentIdentity = summary.githubDiffIdentity || summary.githubDiffRevision;
          const partialReviewComments = summary.provider === "github" && summary.githubReviewCommentsPartial === true;
          const mergePartialThreads = Boolean(
            partialReviewComments &&
            previous?.connection_id === summary.connectionId &&
            commentIdentity &&
            previousPayload.githubReviewCommentIdentity &&
            sameGitHubDiffIdentity(previousPayload.githubReviewCommentIdentity, commentIdentity),
          );
          const preserveGitHubDiff =
            summary.githubDiffRevision === undefined &&
            Boolean(
              previousRevision &&
              summary.githubDiffIdentity &&
              previous?.connection_id === summary.connectionId &&
              sameGitHubDiffIdentity(previousRevision, summary.githubDiffIdentity) &&
              previousRevision.headSha === summary.pullRequest?.sourceCommitId &&
              previousRevision.baseSha === summary.pullRequest?.targetCommitId,
            );
          statements.upsertPullRequest.run(
            summary.prKey,
            requireReviewProvider(summary.provider).id,
            summary.connectionId || "",
            summary.existingWorkspaceId || "",
            summary.reviewWorkspaceId || "",
            summary.repository?.id || "",
            summary.repository?.name || "",
            summary.project?.id || "",
            summary.project?.name || "",
            Number(summary.pullRequest?.id || 0),
            summary.pullRequest?.title || "",
            summary.pullRequest?.sourceRefName || "",
            summary.pullRequest?.targetRefName || "",
            summary.pullRequest?.status || "",
            summary.role || "",
            summary.lastRemoteActivityAt || null,
            summary.lastSeenActivityAt || null,
            now,
            exportDir,
            preserveGitHubDiff ? previous?.changed_files_json : toJson(summary.changedFiles || []),
            toJson(summary.localChangedFiles || []),
            toJson({
              githubDiffRevision: preserveGitHubDiff ? previousRevision : summary.githubDiffRevision,
              giteaRevision: summary.giteaRevision,
              ...(summary.provider === "github" && {
                githubReviewCommentIdentity: commentIdentity || undefined,
                githubReviewCommentsPartial: partialReviewComments,
              }),
              webUrl: summary.pullRequest?.webUrl || summary.pullRequest?.url || "",
              attentionReason: summary.attentionReason || "",
              myVote: summary.myVote ?? 0,
              checks: summary.checks || null,
              mergeStatus: summary.pullRequest?.mergeStatus || "",
              creationDate: summary.pullRequest?.creationDate || null,
              author: summary.author || null,
              reviewerSummary: summary.reviewerSummary || null,
            }),
          );
          if (!mergePartialThreads) {
            statements.deleteThreadCommentsForPr.run(summary.prKey);
            statements.deleteThreadsForPr.run(summary.prKey);
          }

          const activeThreadIds: Array<number | string> = [];
          for (const thread of threads) {
            if (mergePartialThreads) statements.deleteThreadById.run(summary.prKey, Number(thread.id || 0));
            statements.insertThread.run(
              summary.prKey,
              normalizeThreadId(thread.id) ?? 0,
              thread.status || "unknown",
              Number(Boolean(thread.isDeleted)),
              thread.filePath || "",
              Number.isInteger(thread.lineStart) ? thread.lineStart : null,
              Number.isInteger(thread.lineEnd) ? thread.lineEnd : null,
              thread.publishedDate || null,
              thread.lastUpdatedDate || null,
              toJson({}),
            );

            const threadId = normalizeThreadId(thread.id);
            if (threadId !== null) {
              activeThreadIds.push(threadId);
            }

            for (const comment of thread.comments || []) {
              if (mergePartialThreads) {
                statements.deleteThreadCommentById.run(summary.prKey, Number(thread.id || 0), Number(comment.id || 0));
              }
              statements.insertThreadComment.run(
                summary.prKey,
                threadId ?? 0,
                Number(comment.id || 0),
                Number(comment.parentCommentId ?? 0),
                "remote",
                firstNonEmpty(comment.author?.displayName, comment.author?.uniqueName, "Unknown author"),
                comment.content || "",
                collapseText(comment.content || ""),
                "inbound",
                comment.publishedDate || null,
                comment.lastUpdatedDate || null,
                toJson({ commentType: comment.commentType || "text" }),
              );
            }

            const commentKey = `${summary.prKey}:thread:${thread.id}`;
            const existingStatus = existingCommentStatuses.get(String(thread.id)) || "";
            const commentStatus = buildCommentStatus(thread, existingStatus);
            const commentPayload = {
              threadId: thread.id,
              filePath: thread.filePath || "",
              lineStart: Number.isInteger(thread.lineStart) ? thread.lineStart : null,
              lineEnd: Number.isInteger(thread.lineEnd) ? thread.lineEnd : null,
            };
            // Preserve existing display_index or assign next available
            const existingComment = statements.selectCommentByKey.get(commentKey) as SqlRow | undefined;
            const displayIndex =
              existingComment?.display_index ?? (statements.nextDisplayIndex.get(summary.prKey) as SqlRow).next_index;
            statements.upsertComment.run(
              commentKey,
              summary.prKey,
              threadId ?? 0,
              "answer-question",
              displayIndex,
              buildCommentTitle(thread),
              buildCommentSummary(thread),
              commentStatus,
              isActiveThread(thread) ? "high" : "low",
              "",
              `${summary.lastRemoteActivityAt || ""}:${thread.lastUpdatedDate || thread.publishedDate || ""}`,
              "",
              now,
              now,
              toJson(commentPayload),
            );
          }

          if (partialReviewComments) return;

          if (activeThreadIds.length) {
            db.prepare(buildDismissMissingCommentsSql(activeThreadIds)).run(now, summary.prKey, ...activeThreadIds);
          } else {
            statements.dismissAllCommentsForPr.run(now, summary.prKey);
          }

          // Clean up successfully published local comments and their drafts/queue entries.
          // These are now represented as remote thread_comments — keeping them would cause duplicates.
          const syncedComments = db
            .prepare(`SELECT comment_key FROM review_comments WHERE pr_key = ? AND status = 'synced'`)
            .all(summary.prKey) as SqlRow[];
          for (const row of syncedComments) {
            db.prepare(`DELETE FROM draft_responses WHERE comment_key = ?`).run(row.comment_key);
            db.prepare(`DELETE FROM sync_queue WHERE comment_key = ?`).run(row.comment_key);
            db.prepare(`DELETE FROM review_comments WHERE comment_key = ?`).run(row.comment_key);
          }
        });

        return finishAndExport(summary.prKey);
      });
    },
    async markPullRequestSeen(prKey: string, lastSeenActivityAt?: string | null) {
      ensureOpen();
      if (!prKey) {
        throw new Error("Pull request key is required.");
      }
      return enqueue(async () => {
        statements.markSeen.run(lastSeenActivityAt || new Date().toISOString(), prKey);
        return finishAndExport(prKey);
      });
    },
    async createDraftComment({
      prKey,
      body = "",
      title = "",
      filePath = "",
      lineNumber = null,
      lineSide,
      startLine,
      priority = "medium",
      authorAgent = "",
      threadId = null,
      autoQueue = false,
      anchor,
      expectedGitHubRevision,
      expectedGitHubIdentity,
      expectedGitHubMergeBaseSha,
      requireGitHubAnchor = false,
    }: {
      prKey?: string;
      body?: string;
      title?: string;
      filePath?: string;
      lineNumber?: number | null;
      lineSide?: "old" | "new";
      startLine?: number;
      priority?: string;
      authorAgent?: string;
      threadId?: number | string | null;
      autoQueue?: boolean;
      /** GitLab inline anchor pinned to a diff version (plan §5.9); anything that is not a well-formed v2 anchor is dropped. */
      anchor?: unknown;
      expectedGitHubRevision?: GitHubDiffRevision;
      expectedGitHubIdentity?: GitHubDiffIdentity;
      expectedGitHubMergeBaseSha?: string;
      /** Agent tools: refuse an inline GitHub draft that cannot be anchored to the PR diff. */
      requireGitHubAnchor?: boolean;
    } = {}) {
      ensureOpen();
      if (!prKey) {
        throw new Error("Pull request key is required.");
      }
      if (!String(body || "").trim()) {
        throw new Error("Draft comment body is required.");
      }
      return enqueue(async () => {
        const now = new Date().toISOString();
        const normalizedBody = String(body || "").trim();
        const normalizedFilePath = String(filePath || "").trim();
        const normalizedLine =
          lineNumber !== null && Number.isInteger(lineNumber) && lineNumber > 0 ? lineNumber : null;
        const resolvedThreadId = normalizeThreadId(threadId);

        // Reply to existing thread — reuse existing comment row
        if (resolvedThreadId !== null) {
          const existingComment = statements.selectCommentByThread.get(prKey, resolvedThreadId) as SqlRow | undefined;
          if (!existingComment) {
            throw new Error(`No review comment found for thread ${resolvedThreadId}.`);
          }
          const resolvedCommentKey = existingComment.comment_key as string;
          const existingDraft =
            (statements.selectLatestDraftByComment.get(resolvedCommentKey) as SqlRow | undefined) || null;
          // Reuse existing draft only if it's still in editable "draft" state;
          // otherwise create a new one so multiple replies can be queued per thread.
          const canReuse = isReusableDraft(existingDraft);
          const draftId = canReuse ? (existingDraft.draft_id as string) : `${resolvedCommentKey}:draft:${randomUUID()}`;
          const draftPayload = { threadId: resolvedThreadId, source: "draft-comment" };

          withTransaction(() => {
            statements.upsertDraft.run(
              draftId,
              resolvedCommentKey,
              prKey,
              normalizedBody,
              "draft",
              String(authorAgent || ""),
              null,
              1,
              canReuse ? existingDraft.created_at : now,
              now,
              toJson(draftPayload),
            );
            statements.updateCommentState.run("draft-ready", now, resolvedCommentKey);
            if (autoQueue) {
              assertQueueable(draftId);
              const queueId = `sync:${draftId}`;
              statements.upsertQueueItem.run(
                queueId,
                prKey,
                resolvedCommentKey,
                "publish-comment",
                "pending",
                0,
                "",
                toJson({ draftId }),
                now,
                now,
              );
              statements.updateDraftState.run("ready-to-sync", now, toJson(draftPayload), draftId);
              statements.updateCommentState.run("ready-to-sync", now, resolvedCommentKey);
            }
          });

          return finishAndExport(prKey);
        }

        // New standalone draft comment (no thread)
        const commentKey = `${prKey}:local:${randomUUID()}`;
        const context = normalizedFilePath || normalizedLine ? readContext(prKey) : null;
        const isGitHubInline = context?.provider === "github";
        const revision = (context?.payload as { githubDiffRevision?: GitHubDiffSnapshot } | undefined)
          ?.githubDiffRevision;
        const githubDiffAnchor =
          isGitHubInline && revision?.accountId && revision.repositoryId && revision.apiOrigin && normalizedLine
            ? buildGitHubReviewAnchor(
                prKey,
                revision,
                context.changedFiles as [],
                normalizedFilePath,
                normalizedLine,
                lineSide ?? "new",
                startLine,
              )
            : null;
        // GitHub accepts inline comments only on lines of the PR's patch; an
        // agent's draft anchored elsewhere would fail with 422 when published.
        // A person may keep such a draft and move it later.
        if (
          (requireGitHubAnchor || authorAgent) &&
          isGitHubInline &&
          revision?.accountId &&
          revision.repositoryId &&
          revision.apiOrigin &&
          normalizedLine &&
          !githubDiffAnchor &&
          !expectedGitHubRevision &&
          !expectedGitHubIdentity
        ) {
          throw new Error(
            `${normalizedFilePath}:${normalizedLine} is not part of this pull request's diff. GitHub accepts inline comments only on changed lines; create a general comment without a file and line instead.`,
          );
        }
        if (
          (expectedGitHubRevision &&
            (!githubDiffAnchor || !sameGitHubDiffRevision(githubDiffAnchor, expectedGitHubRevision))) ||
          (expectedGitHubIdentity &&
            (!githubDiffAnchor || !sameGitHubDiffIdentity(githubDiffAnchor, expectedGitHubIdentity))) ||
          (expectedGitHubMergeBaseSha !== undefined && githubDiffAnchor?.mergeBaseSha !== expectedGitHubMergeBaseSha)
        ) {
          throw new Error(
            "The displayed GitHub patch changed or could not be verified. Reload it before creating the draft.",
          );
        }
        const giteaRevision =
          context?.provider === "gitea"
            ? giteaReviewRevisionSchema.safeParse((context.payload as { giteaRevision?: unknown })?.giteaRevision)
            : undefined;
        if (giteaRevision && (!giteaRevision.success || !normalizedFilePath || !normalizedLine)) {
          throw new Error("Open the current Gitea diff before adding an inline draft.");
        }
        const commentPayload = {
          ...(giteaRevision?.success && { giteaRevision: giteaRevision.data }),
          ...(githubDiffAnchor && { githubDiffAnchor }),
          source: "draft-comment",
          authorAgent: String(authorAgent || ""),
          questionBody: normalizedBody,
          ...(normalizedFilePath ? { filePath: normalizedFilePath } : {}),
          ...(normalizedLine ? { lineNumber: normalizedLine } : {}),
          ...(lineSide === "old" || lineSide === "new" ? { lineSide } : {}),
          ...(isGitLabDraftAnchor(anchor) ? { anchor } : {}),
        };

        const locationPrefix = normalizedFilePath
          ? `${normalizedFilePath}${normalizedLine ? `:${normalizedLine}` : ""}`
          : "";
        const autoTitle =
          String(title || "").trim() ||
          (locationPrefix
            ? `${locationPrefix} — ${buildLocalCommentTitle(normalizedBody)}`
            : buildLocalCommentTitle(normalizedBody));

        const draftId = `${commentKey}:draft`;
        const draftPayload = { threadId: null, source: "draft-comment" };

        withTransaction(() => {
          const displayIndex = (statements.nextDisplayIndex.get(prKey) as SqlRow).next_index as number;
          statements.upsertComment.run(
            commentKey,
            prKey,
            null,
            "draft",
            displayIndex,
            autoTitle,
            buildLocalCommentSummary(normalizedBody),
            "draft-ready",
            String(priority || "medium"),
            "",
            "",
            "",
            now,
            now,
            toJson(commentPayload),
          );
          statements.upsertDraft.run(
            draftId,
            commentKey,
            prKey,
            normalizedBody,
            "draft",
            String(authorAgent || ""),
            null,
            1,
            now,
            now,
            toJson(draftPayload),
          );
          if (autoQueue) {
            assertQueueable(draftId);
            const queueId = `sync:${draftId}`;
            statements.upsertQueueItem.run(
              queueId,
              prKey,
              commentKey,
              "publish-comment",
              isGitHubInline ? "github-inline-pending" : "pending",
              0,
              "",
              toJson({ draftId }),
              now,
              now,
            );
            statements.updateDraftState.run("ready-to-sync", now, toJson(draftPayload), draftId);
            statements.updateCommentState.run("ready-to-sync", now, commentKey);
          }
        });

        return finishAndExport(prKey);
      });
    },
    async reanchorDraftComment({ prKey, reanchor }: ReviewBridgeReanchor) {
      ensureOpen();
      return enqueue(async () => {
        withTransaction(() => {
          const comment = resolveCommentRow({ prKey, commentKey: reanchor.commentKey });
          const draft = statements.selectLatestDraftByComment.get(reanchor.commentKey) as SqlRow | undefined;
          const previous = fromJson<Record<string, unknown>>(comment?.payload_json, {});
          // A queued or failed draft goes back to an unqueued draft when moved,
          // so publish errors asking to re-anchor it can be acted on. Never one
          // being published or whose publish GitHub may already have recorded.
          const queued = (statements.selectQueueForPr.all(prKey) as SqlRow[]).filter(
            (item) => item.comment_key === reanchor.commentKey,
          );
          if (
            !comment ||
            comment.remote_thread_id !== null ||
            !["draft", "local-comment"].includes(comment.comment_kind) ||
            !previous.filePath ||
            !Number.isSafeInteger(previous.lineNumber) ||
            !draft ||
            draft.draft_id !== reanchor.draftId ||
            draft.updated_at !== reanchor.draftUpdatedAt ||
            !["draft", "ready-to-sync", "failed"].includes(draft.status as string) ||
            queued.some(
              (item) => !["pending", "failed", "github-inline-pending", "github-inline-failed"].includes(item.status),
            )
          ) {
            throw new Error(
              "The selected inline draft is unavailable or has changed. Refresh review before moving it.",
            );
          }
          if (reanchor.lineSide === "old" && /^\s*`{3,}suggestion\b/m.test(String(draft.body || ""))) {
            throw new Error("Move the suggestion to the modified side of the diff.");
          }
          const context = readContext(prKey);
          const revision = (context?.payload as { githubDiffRevision?: GitHubDiffSnapshot } | undefined)
            ?.githubDiffRevision;
          if (
            context?.provider !== "github" ||
            !revision ||
            !sameGitHubDiffRevision(revision, reanchor.revision) ||
            (reanchor.revision.mergeBaseSha !== undefined &&
              revision.mergeBaseSha !== reanchor.revision.mergeBaseSha) ||
            !sameGitHubDiffIdentity(revision, reanchor.revision)
          ) {
            throw new Error(
              "The displayed GitHub patch changed or could not be verified. Reload it before moving the draft.",
            );
          }
          const anchor = buildGitHubReviewAnchor(
            prKey,
            revision,
            context.changedFiles as [],
            reanchor.filePath,
            reanchor.lineNumber,
            reanchor.lineSide,
            reanchor.startLine,
          );
          if (!anchor) throw new Error("The requested line is outside the verified GitHub patch.");
          const updated = {
            ...previous,
            anchorStale: false,
            anchorStaleReason: undefined,
            githubDiffAnchor: anchor,
            filePath: anchor.path,
            lineNumber: anchor.line,
            lineSide: anchor.side,
          };
          const prefix = `${previous.filePath}:${previous.lineNumber} — `;
          const title = String(comment.title || "");
          const nextTitle = title.startsWith(prefix)
            ? `${anchor.path}:${anchor.line} — ${title.slice(prefix.length)}`
            : title;
          const now = new Date().toISOString();
          statements.updateLocalCommentText.run(nextTitle, comment.summary, toJson(updated), now, reanchor.commentKey);
          statements.updateDraftState.run("draft", now, draft.payload_json || "{}", draft.draft_id);
          if (queued.length || draft.status !== "draft") {
            statements.deleteQueueByComment.run(reanchor.commentKey);
            statements.updateCommentState.run("draft-ready", now, reanchor.commentKey);
          }
        });
        return finishAndExport(prKey);
      });
    },
    // GitHub accepts inline comments only on lines of the PR's patch, so a
    // draft anchored to an unchanged file can never be published or moved.
    // The user may turn it into a PR conversation comment instead: the
    // location becomes a reference in the text and the draft goes back to an
    // unqueued draft for the user to review and queue.
    async postDraftAsGeneralComment({ prKey, postAsGeneral }: ReviewBridgePostAsGeneral) {
      ensureOpen();
      return enqueue(async () => {
        withTransaction(() => {
          const comment = resolveCommentRow({ prKey, commentKey: postAsGeneral.commentKey });
          const draft = statements.selectLatestDraftByComment.get(postAsGeneral.commentKey) as SqlRow | undefined;
          const previous = fromJson<Record<string, unknown>>(comment?.payload_json, {});
          // Same guard as reanchorDraftComment: never a draft being published
          // or whose publish GitHub may already have recorded.
          const queued = (statements.selectQueueForPr.all(prKey) as SqlRow[]).filter(
            (item) => item.comment_key === postAsGeneral.commentKey,
          );
          if (
            !comment ||
            comment.remote_thread_id !== null ||
            !["draft", "local-comment"].includes(comment.comment_kind) ||
            readContext(prKey)?.provider !== "github" ||
            !(previous.filePath || Number.isSafeInteger(previous.lineNumber)) ||
            !draft ||
            draft.draft_id !== postAsGeneral.draftId ||
            draft.updated_at !== postAsGeneral.draftUpdatedAt ||
            !["draft", "ready-to-sync", "failed"].includes(draft.status as string) ||
            queued.some(
              (item) => !["pending", "failed", "github-inline-pending", "github-inline-failed"].includes(item.status),
            )
          ) {
            throw new Error(
              "The selected inline draft is unavailable or has changed. Refresh review before posting it as a general comment.",
            );
          }
          const location = `${String(previous.filePath || "")}${
            Number.isSafeInteger(previous.lineNumber) ? `:${previous.lineNumber}` : ""
          }`;
          const body = `\`${location}\` — ${String(draft.body || "").trim()}`;
          const rest = { ...previous };
          for (const key of [
            "filePath",
            "lineNumber",
            "lineSide",
            "startLine",
            "githubDiffAnchor",
            "anchorStale",
            "anchorStaleReason",
          ]) {
            delete rest[key];
          }
          const now = new Date().toISOString();
          // Drop the queue rows first: the inline-queue triggers follow the
          // comment's file/line, so a leftover inline row would be orphaned.
          statements.deleteQueueByComment.run(postAsGeneral.commentKey);
          statements.updateLocalCommentText.run(
            buildLocalCommentTitle(body),
            buildLocalCommentSummary(body),
            toJson({ ...rest, questionBody: body }),
            now,
            postAsGeneral.commentKey,
          );
          statements.updateDraftBody.run(body, now, draft.draft_id);
          statements.updateDraftState.run("draft", now, draft.payload_json || "{}", draft.draft_id);
          statements.updateCommentState.run("draft-ready", now, postAsGeneral.commentKey);
        });
        return finishAndExport(prKey);
      });
    },
    // Edit a local draft comment in place. Its body lives in two rows — the
    // draft that gets published and the comment row's title/summary/
    // questionBody that every list and card is rendered from — so rewriting
    // only the draft (what saveDraftResponse does) leaves the comment
    // advertising its original text. Thread-backed comments are somebody
    // else's words: only the draft reply under them is ours to change, and
    // saveDraftResponse already does that.
    async updateDraftComment({
      prKey,
      commentKey = "",
      body = "",
      title = "",
    }: { prKey?: string; commentKey?: string; body?: string; title?: string } = {}) {
      ensureOpen();
      if (!prKey) {
        throw new Error("Pull request key is required.");
      }
      const normalizedBody = String(body || "").trim();
      if (!normalizedBody) {
        throw new Error("Comment body is required.");
      }
      return enqueue(async () => {
        const commentRow = resolveCommentRow({ prKey, commentKey });
        if (!commentRow) {
          throw new Error("Review comment was not found for this pull request.");
        }
        if (isThreadId(commentRow.remote_thread_id)) {
          throw new Error(
            "Only a local draft comment can be edited. Use saveDraftResponse to change the draft reply on a remote thread.",
          );
        }
        const now = new Date().toISOString();
        const resolvedCommentKey = commentRow.comment_key as string;
        assertNotPublishing({ commentKey: resolvedCommentKey });
        const payload = fromJson<Record<string, unknown>>(commentRow.payload_json, {});
        const filePath = String(payload.filePath || "");
        const lineNumber = Number(payload.lineNumber) || null;
        const locationPrefix = filePath ? `${filePath}${lineNumber ? `:${lineNumber}` : ""}` : "";
        const derivedTitle = buildLocalCommentTitle(normalizedBody);
        const nextTitle =
          String(title || "").trim() || (locationPrefix ? `${locationPrefix} — ${derivedTitle}` : derivedTitle);
        const existingDraft =
          (statements.selectLatestDraftByComment.get(resolvedCommentKey) as SqlRow | undefined) || null;

        withTransaction(() => {
          statements.updateLocalCommentText.run(
            nextTitle,
            buildLocalCommentSummary(normalizedBody),
            toJson({ ...payload, questionBody: normalizedBody }),
            now,
            resolvedCommentKey,
          );
          if (existingDraft) {
            statements.updateDraftBody.run(normalizedBody, now, existingDraft.draft_id);
          }
        });

        return finishAndExport(prKey);
      });
    },
    async saveDraftResponse({
      prKey,
      commentKey = "",
      threadId = null,
      body = "",
      authorAgent = "",
      confidence = null,
      needsHumanApproval = true,
    }: {
      prKey?: string;
      commentKey?: string;
      threadId?: number | string | null;
      body?: string;
      authorAgent?: string;
      confidence?: number | null;
      needsHumanApproval?: boolean;
    } = {}) {
      ensureOpen();
      if (!prKey) {
        throw new Error("Pull request key is required.");
      }
      return enqueue(async () => {
        const commentRow = resolveCommentRow({ prKey, commentKey, threadId });
        if (!commentRow) {
          throw new Error("Review comment was not found for this pull request.");
        }
        const now = new Date().toISOString();
        const resolvedCommentKey = commentRow.comment_key as string;
        const existingDraft =
          (statements.selectLatestDraftByComment.get(resolvedCommentKey) as SqlRow | undefined) || null;
        const draftId = (existingDraft?.draft_id as string | undefined) || `${resolvedCommentKey}:draft`;
        assertNotPublishing({ draftId });
        // Resetting it to "draft" would let a reply path reuse and requeue it.
        if (statements.selectUncertainQueueById.get(`sync:${draftId}`)) {
          throw new Error("Check on GitHub that this draft was not published before changing it.");
        }
        const draftPayload = {
          threadId: isThreadId(commentRow.remote_thread_id) ? commentRow.remote_thread_id : null,
          source: "local-bridge",
        };

        withTransaction(() => {
          statements.upsertDraft.run(
            draftId,
            resolvedCommentKey,
            prKey,
            String(body || ""),
            "draft",
            String(authorAgent || ""),
            confidence == null ? null : Number(confidence),
            needsHumanApproval ? 1 : 0,
            existingDraft?.created_at || now,
            now,
            toJson(draftPayload),
          );
          statements.updateCommentState.run("draft-ready", now, resolvedCommentKey);
        });

        return finishAndExport(prKey);
      });
    },
    async queueDraftResponse({
      prKey,
      draftId = "",
      commentKey = "",
      threadId = null,
      confirmedUncertainAt = "",
    }: {
      prKey?: string;
      draftId?: string;
      commentKey?: string;
      threadId?: number | string | null;
      confirmedUncertainAt?: string;
    } = {}) {
      ensureOpen();
      if (!prKey) {
        throw new Error("Pull request key is required.");
      }
      return enqueue(async () => {
        const commentRow = resolveCommentRow({ prKey, commentKey, threadId });
        const resolvedDraft = draftId
          ? (statements.selectDraftById.get(draftId) as SqlRow | undefined)
          : commentRow
            ? (statements.selectLatestDraftByComment.get(commentRow.comment_key) as SqlRow | undefined)
            : null;
        if (!resolvedDraft || resolvedDraft.pr_key !== prKey) {
          throw new Error("Draft response was not found.");
        }
        assertNotPublishing({ draftId: resolvedDraft.draft_id as string });

        const now = new Date().toISOString();
        const queueId = `sync:${resolvedDraft.draft_id as string}`;
        withTransaction(() => {
          // Confirming an uncertain publish needs the exact draft the user checked.
          assertQueueable(resolvedDraft.draft_id as string, draftId ? confirmedUncertainAt : "");
          statements.upsertQueueItem.run(
            queueId,
            prKey,
            resolvedDraft.comment_key,
            "publish-comment",
            statements.selectGitHubInlineComment.get(resolvedDraft.comment_key) ? "github-inline-pending" : "pending",
            0,
            "",
            toJson({ draftId: resolvedDraft.draft_id }),
            now,
            now,
          );
          statements.updateDraftState.run(
            "ready-to-sync",
            now,
            resolvedDraft.payload_json || "{}",
            resolvedDraft.draft_id,
          );
          statements.updateCommentState.run("ready-to-sync", now, resolvedDraft.comment_key);
        });

        return finishAndExport(prKey);
      });
    },
    async replyWithCodeChanges({
      prKey,
      commentKey = "",
      threadId = null,
      body = "",
      authorAgent = "",
      autoQueue = true,
    }: {
      prKey?: string;
      commentKey?: string;
      threadId?: number | string | null;
      body?: string;
      authorAgent?: string;
      autoQueue?: boolean;
    } = {}) {
      ensureOpen();
      if (!prKey) {
        throw new Error("Pull request key is required.");
      }
      return enqueue(async () => {
        const commentRow = resolveCommentRow({ prKey, commentKey, threadId });
        if (!commentRow) {
          throw new Error("Review comment was not found for this pull request.");
        }
        const now = new Date().toISOString();
        const resolvedCommentKey = commentRow.comment_key as string;
        const replyBody = collapseText(body) || "Done.";

        withTransaction(() => {
          statements.updateCommentFixStatus.run("has-code-changes", replyBody, now, resolvedCommentKey);
          // Create a draft reply so it gets published to the Azure thread
          const existingDraft =
            (statements.selectLatestDraftByComment.get(resolvedCommentKey) as SqlRow | undefined) || null;
          const canReuse = isReusableDraft(existingDraft);
          const draftId = canReuse
            ? (existingDraft.draft_id as string)
            : `${resolvedCommentKey}:reply-changes:${randomUUID()}`;
          const resolvedThreadId = isThreadId(commentRow.remote_thread_id) ? commentRow.remote_thread_id : null;
          const draftPayload = { threadId: resolvedThreadId, source: "reply-with-changes" };
          statements.upsertDraft.run(
            draftId,
            resolvedCommentKey,
            prKey,
            replyBody,
            "draft",
            String(authorAgent || ""),
            null,
            0,
            canReuse ? existingDraft.created_at : now,
            now,
            toJson(draftPayload),
          );
          if (autoQueue) {
            assertQueueable(draftId);
            const queueId = `sync:${draftId}`;
            statements.upsertQueueItem.run(
              queueId,
              prKey,
              resolvedCommentKey,
              "publish-comment",
              statements.selectGitHubInlineComment.get(resolvedCommentKey) ? "github-inline-pending" : "pending",
              0,
              "",
              toJson({ draftId }),
              now,
              now,
            );
            statements.updateDraftState.run("ready-to-sync", now, toJson(draftPayload), draftId);
            statements.updateCommentState.run("ready-to-sync", now, resolvedCommentKey);
          } else {
            statements.updateCommentState.run("draft-ready", now, resolvedCommentKey);
          }
        });

        return finishAndExport(prKey);
      });
    },
    async deleteComment({ prKey, commentKey }: { prKey: string; commentKey: string }) {
      ensureOpen();
      if (!prKey || !commentKey) {
        throw new Error("prKey and commentKey are required.");
      }
      return enqueue(async () => {
        const comment = statements.selectCommentByKey.get(commentKey) as SqlRow | undefined;
        if (comment && comment.pr_key !== prKey) {
          throw new Error("Review comment was not found for this pull request.");
        }
        assertNotPublishing({ commentKey });
        withTransaction(() => {
          statements.deleteDraftsByComment.run(commentKey);
          statements.deleteQueueByComment.run(commentKey);
          statements.deleteCommentByKey.run(commentKey);
        });
        return finishAndExport(prKey);
      });
    },
    async deleteDraft({ prKey, draftId }: { prKey: string; draftId: string }) {
      ensureOpen();
      if (!prKey || !draftId) {
        throw new Error("prKey and draftId are required.");
      }
      return enqueue(async () => {
        const draft = statements.selectDraftById.get(draftId) as SqlRow | undefined;
        if (draft && draft.pr_key !== prKey) {
          throw new Error("Draft response was not found for this pull request.");
        }
        assertNotPublishing({ draftId });
        withTransaction(() => {
          statements.deleteDraftById.run(draftId);
          statements.deleteQueueByDraft.run(`sync:${draftId}`);
        });
        return finishAndExport(prKey);
      });
    },
    getAgentPrompts() {
      if (closed) return [];
      let rows = statements.selectAllAgentPrompts.all() as SqlRow[];
      if (!rows.length) {
        this.seedDefaultAgentPrompts();
        rows = statements.selectAllAgentPrompts.all() as SqlRow[];
      }
      return rows.map(mapAgentPromptRow);
    },
    saveAgentPrompt({ promptId, title, description, template, sortOrder = 0 }: AgentPromptInput) {
      ensureOpen();
      const now = new Date().toISOString();
      const id = promptId || `prompt-${Date.now()}`;
      statements.upsertAgentPrompt.run(id, title, description || "", template, sortOrder, 0, now, now);
      return this.getAgentPrompts();
    },
    deleteAgentPrompt(promptId: string) {
      ensureOpen();
      statements.deleteAgentPrompt.run(promptId);
      return this.getAgentPrompts();
    },
    resetAgentPrompts() {
      ensureOpen();
      statements.deleteAllAgentPrompts.run();
      this.seedDefaultAgentPrompts();
      return this.getAgentPrompts();
    },
    seedDefaultAgentPrompts() {
      ensureOpen();
      const now = new Date().toISOString();
      const defaults = [
        {
          id: "full-review",
          title: "Full code review",
          description: "Review the PR changes (not the entire codebase)",
          sort: 0,
          template: `Review this PR as an experienced code reviewer.\n\n1. Read the review brief to understand the PR purpose and scope.\n2. Use list_review_comments to see existing threads — do not duplicate what is already flagged.\n3. Inspect ONLY the changed files and changed lines in this PR. Do NOT review unchanged code — focus on the diff.\n4. For each changed file, evaluate the CHANGES for:\n   - Correctness: bugs, logic errors, null/undefined issues, off-by-one, missing error handling\n   - Security: injection (SQL, XSS, command), auth bypass, sensitive data exposure, insecure deserialization\n   - Performance: N+1 queries, missing indexes, unnecessary allocations, resource leaks\n   - Design: does the change fit the existing architecture? any coupling or cohesion concerns?\n   - Completeness: are there missing edge cases, untested paths, or incomplete migrations?\n5. For existing comments that need a reply, use save_review_draft.\n6. For new findings, create a SEPARATE create_review_comment for EACH issue.\n\nRules:\n- ONE finding per comment. Never combine multiple issues.\n- Always provide filePath and lineNumber pointing to the specific changed line.\n- Start the body with severity: **CRITICAL:**, **MAJOR:**, or **MINOR:**\n- Explain WHY it is a problem, not just what. Show the impact.\n- Suggest a concrete fix with a code snippet when possible.\n- Use \`code\` for identifiers, \`\`\`lang for blocks.\n- Skip nitpicks and style-only issues unless they hurt readability significantly.\n\nDo NOT queue any drafts — let me review them first.`,
        },
        {
          id: "quick-summary",
          title: "Quick summary",
          description: "High-level overview of the PR changes",
          sort: 1,
          template: `Read the review brief and summarize the PR changes:\n1. What was changed, in which files, and roughly how many lines\n2. Why it was likely changed (infer from commit messages and code context)\n3. Key risks — what could break, what assumptions are made\n4. Is the change complete or are there missing pieces (e.g. no tests, partial migration)?\n5. Any existing review comments worth noting?\n\nUse list_review_comments to check what reviewers have already flagged.\nKeep it concise — 5-10 lines max. Focus on the diff, not the entire codebase.`,
        },
        {
          id: "write-comment",
          title: "Write a review comment",
          description: "Create a targeted comment about a specific concern",
          sort: 2,
          template: `Write a review comment about [DESCRIBE YOUR CONCERN].\n\nUse create_review_comment to create a new comment, or save_review_draft to reply to an existing one.\nAlways provide filePath and lineNumber so the comment is anchored to the exact code location.\n\nFormat for the pull request provider (${REVIEW_PROVIDER_LABELS_TEXT}):\n- Start with severity: **CRITICAL:**, **MAJOR:**, or **MINOR:**\n- Explain the issue clearly\n- Suggest a fix with a code snippet if applicable\n- Use \`backticks\` for code references\n\nSave it as a draft for my review.`,
        },
        {
          id: "process-comments",
          title: "Respond to review comments (as PR author)",
          description: "Read reviewer comments and draft replies — agree, push back, or propose alternatives",
          sort: 3,
          template: `You are the PR author responding to review feedback.\n\n1. Use list_review_comments to see all comment threads.\n2. For each comment with status "active" or "ready-for-agent":\n   a. Use get_review_comment to read the full thread, code context, and any existing replies.\n   b. Analyze the reviewer's concern against the actual changed code.\n   c. Decide one of:\n      - **Agree & fix**: "Good catch. I'll fix this." + explain briefly what you'll change.\n      - **Agree & defer**: "Valid point, but out of scope for this PR. I'll track it as a follow-up."\n      - **Push back**: Explain why the current implementation is correct or intentional. Cite specific code, design decisions, or constraints.\n      - **Propose alternative**: "I see the concern. Instead of X, how about Y?" + provide a concrete code suggestion.\n   d. Use save_review_draft to write the reply.\n3. Be respectful but direct. Don't blindly agree — if the reviewer is wrong, explain why with evidence from the code.\n4. Keep replies concise. Reviewers appreciate short, actionable responses.\n\nDo NOT queue any drafts — let me review them first.`,
        },
        {
          id: "security-scan",
          title: "Security & correctness scan",
          description: "Focused security and bug analysis of changed code",
          sort: 4,
          template: `Analyze ONLY the changed lines in this PR for:\n\n**Security (check every input path in the diff):**\n- SQL injection, XSS, command injection, SSRF\n- Authentication/authorization bypass or weakening\n- Sensitive data exposure (passwords, API keys, PII in logs or error messages)\n- Insecure deserialization, path traversal, open redirects\n- Hardcoded credentials or secrets\n\n**Correctness (check every logic change in the diff):**\n- Null/undefined handling, type mismatches\n- Race conditions, concurrency issues, deadlocks\n- Resource leaks (unclosed connections, streams, file handles)\n- Edge cases and boundary conditions\n- Error handling: are exceptions caught and handled, or silently swallowed?\n\nDo NOT review unchanged code. Only flag issues introduced or exposed by this PR's changes.\n\nCreate a SEPARATE create_review_comment for EACH finding. Always provide filePath and lineNumber.\nDo NOT queue any drafts — let me review them first.`,
        },
        {
          id: "suggest-improvements",
          title: "Suggest improvements",
          description: "Code quality and best practice suggestions",
          sort: 5,
          template: `Review this PR for improvement opportunities:\n- Better naming for variables, methods, classes\n- Cleaner abstractions or design patterns\n- Missing or inadequate tests\n- Documentation gaps\n- Simpler implementations\n\nCreate a SEPARATE create_review_comment for each suggestion — never combine multiple suggestions into one comment. Always provide filePath and lineNumber so the suggestion is anchored to the exact code location. Frame them constructively.\nDo NOT queue any drafts — let me review them first.`,
        },
        {
          id: "create-note",
          title: "Create a review comment",
          description: "Add a review comment with a draft",
          sort: 6,
          template: `Use create_review_comment to create a new review comment: "[YOUR QUESTION OR NOTE]"\n\nAlways provide filePath and lineNumber to anchor the comment to the code.\nA draft is auto-created so you can edit and queue it for publishing to the pull request provider (${REVIEW_PROVIDER_LABELS_TEXT}).`,
        },
      ];
      for (const d of defaults) {
        statements.upsertAgentPrompt.run(d.id, d.title, d.description, d.template, d.sort, 1, now, now);
      }
    },
    async syncPendingDrafts(prKey: string, publishDraft: (input: Record<string, unknown>) => Promise<unknown>) {
      ensureOpen();
      if (!prKey) {
        throw new Error("Pull request key is required.");
      }
      if (typeof publishDraft !== "function") {
        throw new Error("publishDraft callback is required.");
      }
      // Claim inside the queue, publish OUTSIDE it, record each outcome inside it
      // again. `publishDraft` reaches the provider manager, which writes to this
      // store itself (Azure `addPullRequestComment` -> `ensurePullRequestDetail`
      // -> `syncPullRequest`). Awaited inside the queue, that write was queued
      // behind the operation waiting for it: the publish never finished and every
      // later draft save, delete and PR refresh hung until the app restarted. A
      // slow provider must not hold every other draft hostage either. While an
      // entry is claimed ('processing') it cannot be edited, re-queued or deleted
      // (`assertNotPublishing`), so what is recorded is what was sent.
      const claimed = await enqueue(async () => {
        const entries: Array<ClaimedDraft & { input: Record<string, unknown> }> = [];
        const context = readContext(prKey);
        const pendingEntries = statements.selectPendingQueueByPr.all(prKey) as SqlRow[];
        withTransaction(() => {
          for (const queueEntry of pendingEntries) {
            const now = new Date().toISOString();
            const queuePayload = fromJson<Record<string, unknown>>(queueEntry.payload_json, {});
            const draftRow =
              (statements.selectDraftById.get((queuePayload.draftId as string) || "") as SqlRow | undefined) || null;
            const commentRow = queueEntry.comment_key
              ? (statements.selectCommentByKey.get(queueEntry.comment_key as string) as SqlRow | undefined) || null
              : null;
            if (!draftRow || !commentRow) {
              statements.updateQueueState.run(
                String(queueEntry.status).startsWith("github-inline-") ? "github-inline-failed" : "failed",
                Number(queueEntry.attempts || 0) + 1,
                "Draft or comment is missing.",
                queueEntry.payload_json || "{}",
                now,
                queueEntry.queue_id,
              );
              continue;
            }
            const thread = context?.threads.find((entry) => entry.id === commentRow.remote_thread_id) || null;
            const parentCommentId = Number((thread?.comments || []).at(-1)?.id || 0);
            // Only a GitHub publish reserves an audit operation id up front.
            let reservedOperationId: string | undefined;
            if (context?.provider === "github") reservedOperationId = randomUUID();
            const reservedQueueEntry: SqlRow = reservedOperationId
              ? { ...queueEntry, payload_json: toJson({ ...queuePayload, auditOperationId: reservedOperationId }) }
              : queueEntry;
            statements.updateQueueState.run(
              String(queueEntry.status).startsWith("github-inline-") ? "github-inline-processing" : "processing",
              Number(queueEntry.attempts || 0) + 1,
              "",
              reservedQueueEntry.payload_json || "{}",
              now,
              queueEntry.queue_id,
            );
            entries.push({
              queueEntry: reservedQueueEntry,
              draftRow,
              commentRow,
              input: {
                prKey,
                ...(reservedOperationId && { reservedOperationId }),
                queueId: queueEntry.queue_id,
                draftId: draftRow.draft_id,
                commentKey: commentRow.comment_key,
                body: (draftRow.body as string) || "",
                remoteThreadId: isThreadId(commentRow.remote_thread_id)
                  ? (commentRow.remote_thread_id as number | string)
                  : null,
                parentCommentId,
                comment: fromJson<Record<string, unknown>>(commentRow.payload_json, {}),
                draft: fromJson<Record<string, unknown>>(draftRow.payload_json, {}),
              },
            });
          }
        });
        return entries;
      });

      for (const { queueEntry, draftRow, commentRow, input } of claimed) {
        let failure: string | null = null;
        let uncertain = false;
        let receipt: GitHubCommentReceipt | undefined;
        try {
          const result = (await publishDraft(input)) as GitHubCommentReceipt | undefined;
          if (input.reservedOperationId || result?.kind === "github-comment") {
            if (!matchesGitHubCommentReservation(result, input.reservedOperationId, prKey)) {
              throw new GitHubCommentPublishUncertainError();
            }
            receipt = result;
          }
        } catch (error) {
          uncertain = error instanceof GitHubCommentPublishUncertainError;
          failure = error instanceof Error ? error.message : String(error || "Sync failed.");
        }
        await enqueue(async () =>
          withTransaction(() => {
            if (receipt) {
              statements.insertGitHubCommentReceipt.run(
                receipt.auditOperationId,
                prKey,
                draftRow.draft_id,
                receipt.commentId,
                receipt.targetUrl,
                new Date().toISOString(),
              );
            }
            finishClaimedPublish({ queueEntry, draftRow, commentRow }, failure, uncertain);
          }),
        );
      }

      return enqueue(async () => finishAndExport(prKey));
    },
    async syncGitHubInlineReview(
      prKey: string,
      selection: readonly InlineReviewSelection[],
      publish: (
        drafts: readonly { body: string; anchor: GitHubReviewAnchor }[],
        auditOperationId: string,
      ) => Promise<GitHubInlineReviewReceipt>,
      event: keyof typeof gitHubReviewStates,
    ) {
      ensureOpen();
      if (!selection.length || new Set(selection.map(({ draftId }) => draftId)).size !== selection.length) {
        throw new Error("Select at least one unique queued GitHub inline draft.");
      }

      const auditOperationId = randomUUID();
      const claimed = await enqueue(async () =>
        withTransaction(() => {
          if (readContext(prKey)?.provider !== "github") throw new Error("A GitHub pull request is required.");
          const queued = new Map(
            (statements.selectPendingQueueByPr.all(prKey) as SqlRow[]).map((row) => [row.queue_id, row]),
          );
          const entries = selection.map(({ draftId, draftUpdatedAt, queueUpdatedAt }) => {
            const queueEntry = queued.get(`sync:${draftId}`);
            const draftRow = statements.selectDraftById.get(draftId) as SqlRow | undefined;
            const commentRow = queueEntry?.comment_key
              ? (statements.selectCommentByKey.get(queueEntry.comment_key) as SqlRow | undefined)
              : undefined;
            const anchor = fromJson<{ githubDiffAnchor?: GitHubReviewAnchor }>(
              commentRow?.payload_json,
              {},
            ).githubDiffAnchor;
            if (
              (queueEntry?.status !== "github-inline-pending" && queueEntry?.status !== "github-inline-failed") ||
              queueEntry.updated_at !== queueUpdatedAt ||
              draftRow?.updated_at !== draftUpdatedAt ||
              draftRow?.pr_key !== prKey ||
              draftRow.comment_key !== queueEntry.comment_key ||
              commentRow?.pr_key !== prKey ||
              commentRow.remote_thread_id != null ||
              anchor?.version !== 1 ||
              anchor.prKey !== prKey
            ) {
              throw new Error("The selected GitHub inline drafts changed. Review the queue and confirm again.");
            }
            const payload = fromJson<Record<string, unknown>>(queueEntry.payload_json, {});
            return {
              queueEntry: { ...queueEntry, payload_json: toJson({ ...payload, auditOperationId }) } as SqlRow,
              draftRow,
              commentRow,
              body: String(draftRow.body || ""),
              anchor,
            };
          });
          const now = new Date().toISOString();
          for (const { queueEntry } of entries) {
            statements.updateQueueState.run(
              "github-inline-processing",
              Number(queueEntry.attempts || 0) + 1,
              "",
              queueEntry.payload_json || "{}",
              now,
              queueEntry.queue_id,
            );
          }
          return entries;
        }),
      );

      let receipt: GitHubInlineReviewReceipt;
      try {
        receipt = await publish(
          claimed.map(({ body, anchor }) => ({ body, anchor })),
          auditOperationId,
        );
        if (
          !Number.isSafeInteger(receipt?.reviewId) ||
          receipt.reviewId < 1 ||
          receipt.auditOperationId !== auditOperationId ||
          receipt.state !== gitHubReviewStates[event] ||
          !matchesGitHubReceiptTarget(receipt.pullRequestUrl, prKey, claimed[0].anchor.apiOrigin) ||
          claimed.some(({ anchor }) => anchor.headSha !== receipt.commitId || anchor.accountId !== receipt.accountId)
        ) {
          throw new GitHubReviewPublishUncertainError(
            new Error("The confirmed review did not match the reserved drafts."),
          );
        }
      } catch (error) {
        const failure = error instanceof Error ? error.message : String(error || "Sync failed.");
        const uncertain = error instanceof GitHubReviewPublishUncertainError;
        await enqueue(async () => {
          withTransaction(() => {
            for (const item of claimed) finishClaimedPublish(item, failure, uncertain);
          });
          await finishAndExport(prKey);
        });
        throw error;
      }

      return enqueue(async () => {
        withTransaction(() => {
          statements.insertGitHubInlineReviewReceipt.run(
            prKey,
            claimed[0].anchor.apiOrigin,
            receipt.reviewId,
            JSON.stringify(receipt),
            JSON.stringify(selection.map(({ draftId }) => draftId)),
            new Date().toISOString(),
          );
          for (const item of claimed) finishClaimedPublish(item, null, false);
        });
        return finishAndExport(prKey);
      });
    },
    /**
     * A publish whose outcome was never recorded — the app stopped (or crashed)
     * between claiming the draft and the provider's answer — stays 'processing'
     * for good: nothing picks that status up, and the draft can no longer be
     * edited, queued or deleted. Mark it failed with a reason that says the
     * comment MAY already be on the pull request, so the user checks before
     * publishing it again.
     *
     * Only the runtime publishes, so only the runtime calls this, once, before
     * anything can publish. Never from `createReviewBridgeStore`: the review
     * MCP server and the CLI open the same database in their own processes,
     * and would take a live publish of the runtime's for an interrupted one.
     */
    async recoverInterruptedPublishes(): Promise<number> {
      ensureOpen();
      return enqueue(async () => {
        const rows = statements.selectProcessingQueue.all() as SqlRow[];
        const now = new Date().toISOString();
        // The journal of provider publications: an operation still "running" was interrupted. A draft whose
        // receipt (published / draft-created) was journalled before the stop IS on the provider, so it is
        // finalised instead of being reported as "may be on the pull request".
        const receipted = new Set<string>();
        for (const row of statements.selectRunningPublishOperations.all() as SqlRow[]) {
          const record = mapPublishOperationRow(row);
          for (const item of (record.items as Array<Record<string, unknown>> | undefined) || []) {
            if (item.state === "published" || item.state === "draft-created") receipted.add(String(item.commentKey));
          }
          statements.upsertPublishOperation.run(
            row.operation_id,
            row.pr_key,
            row.kind,
            "needs-attention",
            row.created_at,
            now,
            row.payload_json || "{}",
          );
        }
        const stillUnknown: SqlRow[] = [];
        const finalised = new Set<string>();
        withTransaction(() => {
          for (const row of rows) {
            const commentKey = String(row.comment_key || "");
            const draftId = fromJson<Record<string, unknown>>(row.payload_json, {}).draftId as string | undefined;
            if (commentKey && receipted.has(commentKey) && draftId) {
              statements.deleteDraftById.run(draftId);
              statements.deleteCommentByKey.run(commentKey);
              statements.deleteQueueByDraft.run(row.queue_id);
              finalised.add(String(row.pr_key));
            } else {
              stillUnknown.push(row);
            }
          }
        });
        for (const prKey of finalised) await finishAndExport(prKey);
        if (!stillUnknown.length) return 0;
        const message =
          "Publishing was interrupted before the pull request answered (strIDEterm stopped while it ran). The comment may already be on the pull request: check there, and delete this draft if it is, before publishing again.";
        withTransaction(() => {
          for (const row of stillUnknown) {
            const draftId = fromJson<Record<string, unknown>>(row.payload_json, {}).draftId as string | undefined;
            const draftRow = draftId ? (statements.selectDraftById.get(draftId) as SqlRow | undefined) : undefined;
            const context = statements.selectPullRequestContext.get(row.pr_key) as SqlRow | undefined;
            // GitHub keeps an "uncertain" state for an interrupted publish; the other providers record a plain failure.
            let queueState = "failed";
            if (row.status === "github-inline-processing") queueState = "github-inline-uncertain";
            else if (context?.provider === "github") queueState = "github-comment-uncertain";
            statements.updateQueueState.run(
              queueState,
              Number(row.attempts || 0),
              message,
              row.payload_json || "{}",
              now,
              row.queue_id,
            );
            if (draftRow) {
              statements.updateDraftState.run("failed", now, draftRow.payload_json || "{}", draftRow.draft_id);
            }
            if (row.comment_key) statements.updateCommentState.run("conflict", now, row.comment_key);
          }
        });
        for (const prKey of new Set(stillUnknown.map((row) => String(row.pr_key)))) {
          await finishAndExport(prKey);
        }
        return stillUnknown.length;
      });
    },
    /**
     * After a local history rewrite (reset, rebase) re-check every local inline
     * comment's anchor — the file at the new HEAD must still have that line.
     * A comment whose anchor no longer holds is MARKED stale (`anchorStale`,
     * with the reason) and left exactly where it was: it is never silently moved
     * to another line, and publishing refuses it until the user repairs it. A
     * later, weaker check never lifts a mark an earlier, stricter one set.
     */
    async markStaleAnchors(
      prKey: string,
      isAnchorValid: (anchor: {
        commentKey: string;
        filePath: string;
        lineNumber: number;
        lineSide?: string;
      }) => Promise<boolean> | boolean,
    ) {
      ensureOpen();
      if (!prKey) throw new Error("Pull request key is required.");
      return enqueue(async () => {
        const rows = statements.selectLocalAnchoredComments.all(prKey) as SqlRow[];
        const stale: string[] = [];
        let checked = 0;
        for (const row of rows) {
          const payload = fromJson<Record<string, unknown>>(row.payload_json, {});
          const filePath = String(payload.filePath || "");
          const lineNumber = Number(payload.lineNumber) || 0;
          if (!filePath || !lineNumber) continue;
          checked += 1;
          const valid = await isAnchorValid({
            commentKey: String(row.comment_key),
            filePath,
            lineNumber,
            lineSide: String(payload.lineSide || ""),
          });
          if (valid || payload.anchorStale === true) continue;
          const next = {
            ...payload,
            anchorStale: true,
            anchorStaleReason: `${filePath}:${lineNumber} no longer points at the same code after the history rewrite (the line is gone or now holds different code).`,
          };
          stale.push(String(row.comment_key));
          statements.updateCommentPayload.run(JSON.stringify(next), new Date().toISOString(), row.comment_key);
        }
        await finishAndExport(prKey);
        return { checked, stale };
      });
    },
    /**
     * Insert or update one publish operation. Called after EVERY step of a publication so a crash leaves the
     * ids of everything already created on the provider. `record` is the whole operation; the columns
     * (`operationId`, `prKey`, `kind`, `state`) are indexed copies of fields in it.
     */
    async savePublishOperation(record: StoredPublishOperation): Promise<void> {
      ensureOpen();
      const { operationId, prKey, kind, state, createdAt, updatedAt, ...rest } = record;
      if (!operationId || !prKey || !kind || !state)
        throw new Error("A publish operation needs an id, key, kind and state.");
      const now = new Date().toISOString();
      await enqueue(async () => {
        statements.upsertPublishOperation.run(
          operationId,
          prKey,
          kind,
          state,
          createdAt || now,
          updatedAt || now,
          toJson(rest),
        );
        statements.prunePublishOperations.run(new Date(Date.now() - PUBLISH_OPERATION_RETENTION_MS).toISOString());
      });
    },
    getPublishOperation(operationId: string): StoredPublishOperation | null {
      if (closed) return null;
      const row = statements.selectPublishOperationById.get(operationId) as SqlRow | undefined;
      return row ? mapPublishOperationRow(row) : null;
    },
    listPublishOperations(prKey: string): StoredPublishOperation[] {
      if (closed) return [];
      return (statements.selectPublishOperationsForPr.all(prKey) as SqlRow[]).map(mapPublishOperationRow);
    },
    async deletePublishOperation(operationId: string): Promise<void> {
      ensureOpen();
      await enqueue(async () => {
        statements.deletePublishOperation.run(operationId);
      });
    },
    getSignalPath() {
      return signalPath;
    },
    getDataVersion() {
      if (closed) return 0;
      try {
        return (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
      } catch {
        return 0;
      }
    },
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      db.close();
    },
  };
}
