import { DatabaseSync } from "node:sqlite";

/** Opens the review bridge database: creates its tables, runs the migrations and prepares the statements. */
export function openReviewBridgeDatabase(databasePath: string) {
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

  return { db, statements };
}
