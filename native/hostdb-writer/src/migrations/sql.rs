//! Pure-SQL migrations and schema-creation helpers ported from
//! `src/host/db/migrations.ts` and its schema helper modules.

use rusqlite::Connection;

use super::{add_column_if_missing, column_names, create_runtime_item_parent_index};

pub const HEAD_CHARS: i64 = 256_000;
pub const RUNTIME_STREAM_HEAD_BLOCK_CHARS: i64 = 8_192;
/// `ceil((HEAD_CHARS + 1) / RUNTIME_STREAM_HEAD_BLOCK_CHARS)`
pub const RUNTIME_STREAM_HEAD_MAX_BLOCKS: i64 = 32;

fn exec(conn: &Connection, sql: &str) -> Result<(), String> {
    conn.execute_batch(sql).map_err(|e| e.to_string())
}

/// Apply a migration whose body is only DDL/DML SQL. Returns `Ok(true)` when
/// the version was handled here.
pub fn apply_pure_sql(conn: &Connection, version: i64) -> Result<bool, String> {
    match version {
        2 => add_column_if_missing(conn, "threads", "done", "INTEGER NOT NULL DEFAULT 0")?,
        3 => add_column_if_missing(conn, "threads", "group_id", "TEXT")?,
        4 => add_column_if_missing(conn, "threads", "group_name", "TEXT")?,
        5 => add_column_if_missing(conn, "projects", "search_settings", "TEXT")?,
        6 => add_column_if_missing(conn, "threads", "starred", "INTEGER NOT NULL DEFAULT 0")?,
        8 => {
            add_column_if_missing(
                conn,
                "threads",
                "presentation_mode",
                "TEXT NOT NULL DEFAULT 'terminal'",
            )?;
            add_column_if_missing(conn, "threads", "agent_instance_id", "TEXT")?;
        }
        9 => exec(
            conn,
            "
        CREATE TABLE IF NOT EXISTS thread_runtime_items (
          thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          item_id TEXT NOT NULL,
          position INTEGER NOT NULL,
          type TEXT NOT NULL,
          state TEXT NOT NULL,
          payload TEXT,
          streams TEXT,
          PRIMARY KEY (thread_id, item_id)
        );
        CREATE INDEX IF NOT EXISTS idx_runtime_items_thread_pos
          ON thread_runtime_items (thread_id, position);
      ",
        )?,
        10 => add_column_if_missing(conn, "thread_runtime_items", "parent_item_id", "TEXT")?,
        11 => {
            add_column_if_missing(conn, "threads", "active_turn_started_at", "TEXT")?;
            add_column_if_missing(conn, "threads", "last_turn_started_at", "TEXT")?;
            add_column_if_missing(conn, "threads", "last_turn_ended_at", "TEXT")?;
        }
        12 => exec(
            conn,
            "
        CREATE TABLE IF NOT EXISTS thread_completed_turns (
          thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          idx INTEGER NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT NOT NULL,
          anchor_item_id TEXT,
          PRIMARY KEY (thread_id, idx)
        );
      ",
        )?,
        13 => add_column_if_missing(conn, "projects", "disabled", "INTEGER NOT NULL DEFAULT 0")?,
        14 => add_column_if_missing(conn, "threads", "done_at", "TEXT")?,
        15 => exec(
            conn,
            "
        CREATE TABLE IF NOT EXISTS thread_context_usage (
          thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
          usage TEXT NOT NULL
        );
      ",
        )?,
        16 => exec(
            conn,
            "
        CREATE TABLE IF NOT EXISTS project_notes (
          project_id TEXT PRIMARY KEY,
          doc TEXT,
          todos TEXT NOT NULL DEFAULT '[]',
          updated_at TEXT NOT NULL
        );
      ",
        )?,
        19 => exec(
            conn,
            "
        CREATE TABLE IF NOT EXISTS usage_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          kind TEXT NOT NULL,
          provider TEXT,
          model TEXT,
          mode TEXT,
          fast INTEGER NOT NULL DEFAULT 0,
          effort TEXT,
          name TEXT,
          value INTEGER NOT NULL DEFAULT 1
        );
        CREATE INDEX IF NOT EXISTS idx_usage_events_kind ON usage_events (kind);
      ",
        )?,
        20 => add_column_if_missing(conn, "threads", "thread_status_source", "TEXT")?,
        21 => exec(
            conn,
            "
        CREATE TABLE IF NOT EXISTS scheduled_tasks (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          prompt TEXT NOT NULL,
          agent_kind TEXT NOT NULL,
          config TEXT NOT NULL,
          recurrence TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          next_run_at TEXT,
          last_run_at TEXT,
          last_completed_at TEXT,
          last_status TEXT NOT NULL DEFAULT 'never',
          last_result TEXT,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_next_run
          ON scheduled_tasks (enabled, next_run_at);
      ",
        )?,
        22 => exec(
            conn,
            "
        CREATE TABLE IF NOT EXISTS scheduled_task_runs (
          id TEXT PRIMARY KEY,
          schedule_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
          thread_id TEXT NOT NULL,
          started_at TEXT NOT NULL,
          completed_at TEXT,
          status TEXT NOT NULL,
          summary TEXT,
          error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_schedule
          ON scheduled_task_runs (schedule_id, started_at DESC);
      ",
        )?,
        23 => add_column_if_missing(conn, "scheduled_tasks", "project_id", "TEXT")?,
        24 => add_column_if_missing(conn, "projects", "mcp_servers", "TEXT")?,
        25 => exec(
            conn,
            "
        CREATE TABLE IF NOT EXISTS remote_command_receipts (
          command_id TEXT PRIMARY KEY,
          route TEXT NOT NULL,
          state TEXT NOT NULL,
          response TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_remote_command_receipts_updated
          ON remote_command_receipts (updated_at);
      ",
        )?,
        26 => add_column_if_missing(conn, "threads", "parent_thread_id", "TEXT")?,
        27 => exec(
            conn,
            "
        CREATE TABLE IF NOT EXISTS usage_token_ledger (
          provider TEXT NOT NULL,
          scope_id TEXT NOT NULL,
          epoch INTEGER NOT NULL,
          last_counter INTEGER NOT NULL,
          PRIMARY KEY (provider, scope_id, epoch)
        );
        CREATE TABLE IF NOT EXISTS usage_token_samples (
          sample_id TEXT PRIMARY KEY,
          ts INTEGER NOT NULL
        );
      ",
        )?,
        28 => exec(
            conn,
            "
        CREATE TABLE IF NOT EXISTS pr_watches (
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          pr_number INTEGER NOT NULL,
          head_branch TEXT NOT NULL,
          worktree_path TEXT,
          watch_enabled INTEGER NOT NULL DEFAULT 1,
          auto_merge INTEGER NOT NULL DEFAULT 0,
          agent_kind TEXT,
          config TEXT,
          last_comment_cursor TEXT,
          last_review_comment_cursor TEXT,
          last_review_cursor TEXT,
          last_check_key TEXT,
          active_thread_id TEXT,
          last_error TEXT,
          PRIMARY KEY (project_id, pr_number)
        );
      ",
        )?,
        29 => add_column_if_missing(conn, "projects", "workspace_id", "TEXT")?,
        31 => add_column_if_missing(conn, "projects", "worktree_location", "TEXT")?,
        32 => add_column_if_missing(conn, "pr_watches", "blocked_reason", "TEXT")?,
        33 => add_column_if_missing(conn, "projects", "gh_account", "TEXT")?,
        34 => add_column_if_missing(conn, "projects", "icon", "TEXT")?,
        35 => {
            add_column_if_missing(conn, "threads", "archived_at", "TEXT")?;
            exec(
                conn,
                "UPDATE threads SET archived_at = updated_at WHERE archived = 1 AND archived_at IS NULL",
            )?;
        }
        37 => add_column_if_missing(conn, "threads", "workspace_id", "TEXT")?,
        38 => create_runtime_item_parent_index(conn)?,
        42 => exec(
            conn,
            "
        CREATE TABLE IF NOT EXISTS main_created_threads (
          thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE
        );
      ",
        )?,
        43 => exec(
            conn,
            "
        CREATE TABLE IF NOT EXISTS thread_terminal_scrollback (
          thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
          transcript TEXT NOT NULL,
          output_length INTEGER NOT NULL
        );
      ",
        )?,
        44 => {
            add_column_if_missing(conn, "pr_watches", "blocked_reason", "TEXT")?;
            add_column_if_missing(conn, "projects", "gh_account", "TEXT")?;
        }
        45 => exec(
            conn,
            "
        CREATE TABLE IF NOT EXISTS checkpoint_revert_operations (
          operation_key TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          checkpoint_item_id TEXT NOT NULL,
          num_turns INTEGER NOT NULL,
          project_location_json TEXT,
          config_json TEXT,
          provider_phase TEXT NOT NULL,
          files_phase TEXT NOT NULL,
          truncate_phase TEXT NOT NULL,
          removed_anchors_json TEXT,
          outcome TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_checkpoint_revert_ops_thread
          ON checkpoint_revert_operations (thread_id, updated_at);
      ",
        )?,
        46 => add_column_if_missing(
            conn,
            "checkpoint_revert_operations",
            "provider_anchor_json",
            "TEXT",
        )?,
        47 => {
            add_column_if_missing(conn, "remote_command_receipts", "principal_id", "TEXT")?;
            add_column_if_missing(conn, "remote_command_receipts", "request_digest", "TEXT")?;
            exec(
                conn,
                "
        CREATE INDEX IF NOT EXISTS idx_remote_command_receipts_principal
          ON remote_command_receipts (principal_id, updated_at);
        UPDATE remote_command_receipts SET state = 'uncertain' WHERE state = 'in_progress';
      ",
            )?;
        }
        48 => exec(
            conn,
            "
        CREATE TABLE IF NOT EXISTS runtime_persistence_epoch (
          id        INTEGER PRIMARY KEY CHECK (id = 1),
          epoch     INTEGER NOT NULL DEFAULT 0,
          armed     INTEGER NOT NULL DEFAULT 0,
          armed_at  INTEGER
        );
        INSERT OR IGNORE INTO runtime_persistence_epoch (id, epoch, armed) VALUES (1, 0, 0);
        CREATE TABLE IF NOT EXISTS thread_runtime_gaps (
          thread_id       TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
          reason          TEXT NOT NULL,
          refused_events  INTEGER NOT NULL DEFAULT 0,
          refused_bytes   INTEGER NOT NULL DEFAULT 0,
          epoch           INTEGER NOT NULL,
          created_at      INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS thread_runtime_epoch_touches (
          thread_id   TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          epoch       INTEGER NOT NULL,
          touched_at  INTEGER NOT NULL,
          PRIMARY KEY (thread_id, epoch)
        );
      ",
        )?,
        51 => exec(
            conn,
            "
        UPDATE checkpoint_revert_operations
        SET provider_phase = 'ambiguous'
        WHERE outcome IN ('running', 'failed')
          AND provider_phase = 'pending'
          AND provider_anchor_json IS NULL
          AND num_turns > 0;
      ",
        )?,
        53 => create_runtime_stream_head_schema(conn)?,
        54 => create_runtime_payload_origin_schema(conn)?,
        55 => create_thread_workspace_grants_schema55(conn)?,
        58 => exec(
            conn,
            "CREATE INDEX IF NOT EXISTS idx_runtime_items_thread_goal \
               ON thread_runtime_items (thread_id, position) WHERE type = 'goal'",
        )?,
        60 => exec(
            conn,
            "DELETE FROM thread_runtime_gap_notices \
        WHERE source = 'suspect' AND reason = 'unclean-epoch' \
          AND refused_events = 0 AND refused_bytes = 0",
        )?,
        61 => exec(
            conn,
            "UPDATE thread_runtime_items AS thought
         SET state = 'completed'
         FROM (
           SELECT turn.thread_id, MAX(anchor.position) AS position
           FROM thread_completed_turns AS turn
           JOIN thread_runtime_items AS anchor
             ON anchor.thread_id = turn.thread_id AND anchor.item_id = turn.anchor_item_id
           GROUP BY turn.thread_id
         ) AS settled
         WHERE thought.type = 'reasoning' AND thought.state != 'completed'
           AND thought.parent_item_id IS NULL
           AND thought.thread_id = settled.thread_id
           AND thought.position <= settled.position",
        )?,
        62 => {
            exec(
                conn,
                "ALTER TABLE usage_events ADD COLUMN cost_details TEXT",
            )?;
            exec(
                conn,
                "ALTER TABLE usage_token_ledger ADD COLUMN cost_details TEXT",
            )?;
            exec(
                conn,
                "CREATE INDEX idx_usage_token_ledger_scope ON usage_token_ledger (scope_id, epoch)",
            )?;
        }
        63 => create_conversation_search_schema(conn)?,
        64 => {
            add_column_if_missing(conn, "threads", "forked_from", "TEXT")?;
            exec(
                conn,
                "CREATE TABLE IF NOT EXISTS thread_fork_contexts (
         thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
         version INTEGER NOT NULL CHECK(version = 1),
         content TEXT NOT NULL,
         delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0, 1))
       )",
            )?;
        }
        65 => add_column_if_missing(conn, "pr_watches", "review_scope", "TEXT")?,
        66 => exec(
            conn,
            "
         CREATE INDEX IF NOT EXISTS idx_threads_catalog_manual ON threads(sort_order, id);
         CREATE INDEX IF NOT EXISTS idx_projects_catalog_manual ON projects(sort_order, id);
       ",
        )?,
        67 => exec(
            conn,
            "CREATE TABLE IF NOT EXISTS thread_token_usage (
         thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
         member TEXT NOT NULL,
         provider TEXT NOT NULL,
         model TEXT NOT NULL DEFAULT '',
         input INTEGER NOT NULL DEFAULT 0,
         output INTEGER NOT NULL DEFAULT 0,
         cache_read INTEGER NOT NULL DEFAULT 0,
         cache_write INTEGER NOT NULL DEFAULT 0,
         total INTEGER NOT NULL DEFAULT 0,
         cost_usd REAL NOT NULL DEFAULT 0,
         priced_total INTEGER NOT NULL DEFAULT 0,
         updated_at INTEGER NOT NULL,
         PRIMARY KEY (thread_id, member, provider, model)
       )",
        )?,
        68 => {
            add_column_if_missing(conn, "usage_token_samples", "counted", "INTEGER")?;
            add_column_if_missing(conn, "usage_token_samples", "counted_tokens", "TEXT")?;
        }
        69 => {
            add_column_if_missing(conn, "projects", "worktree_base_branch", "TEXT")?;
            add_column_if_missing(conn, "projects", "pinned_branches", "TEXT")?;
        }
        70 => {
            add_column_if_missing(conn, "threads", "interrupted_turn", "TEXT")?;
            add_column_if_missing(conn, "projects", "worktree_base_branch", "TEXT")?;
            add_column_if_missing(conn, "projects", "pinned_branches", "TEXT")?;
            exec(
                conn,
                "
         CREATE INDEX IF NOT EXISTS idx_threads_catalog_manual ON threads(sort_order, id);
         CREATE INDEX IF NOT EXISTS idx_projects_catalog_manual ON projects(sort_order, id);
       ",
            )?;
        }
        71 => add_column_if_missing(conn, "projects", "plugin_overrides", "TEXT")?,
        73 => create_history_cache_revision_schema(conn)?,
        74 => add_column_if_missing(conn, "threads", "error_message", "TEXT")?,
        76 => exec(
            conn,
            "
         CREATE TABLE IF NOT EXISTS memory_entries (
           id TEXT PRIMARY KEY,
           scope TEXT NOT NULL,
           project_id TEXT,
           category TEXT NOT NULL,
           summary TEXT NOT NULL,
           body TEXT NOT NULL,
           confidence REAL NOT NULL,
           polarity TEXT NOT NULL,
           quote TEXT,
           locked_by_user INTEGER NOT NULL DEFAULT 0,
           pinned INTEGER NOT NULL DEFAULT 0,
           archived INTEGER NOT NULL DEFAULT 0,
           usage_count INTEGER NOT NULL DEFAULT 0,
           last_used_at TEXT,
           created_at TEXT NOT NULL,
           updated_at TEXT NOT NULL,
           source TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_memory_entries_scope
           ON memory_entries (scope, project_id, archived);
         CREATE TABLE IF NOT EXISTS memory_candidates (
           id TEXT PRIMARY KEY,
           thread_id TEXT,
           project_id TEXT,
           scope TEXT NOT NULL,
           category TEXT NOT NULL,
           statement TEXT NOT NULL,
           quote TEXT,
           polarity TEXT NOT NULL,
           confidence REAL NOT NULL,
           explicit INTEGER NOT NULL DEFAULT 0,
           status TEXT NOT NULL,
           created_at TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS memory_capture_spool (
           id TEXT PRIMARY KEY,
           thread_id TEXT NOT NULL,
           project_id TEXT,
           text TEXT NOT NULL,
           created_at TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS memory_thread_state (
           thread_id TEXT PRIMARY KEY,
           mode TEXT NOT NULL DEFAULT 'learn',
           last_item_position INTEGER NOT NULL DEFAULT -1,
           next_attempt_at TEXT,
           updated_at TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS memory_dream_runs (
           id TEXT PRIMARY KEY,
           scope_key TEXT NOT NULL,
           started_at TEXT NOT NULL,
           finished_at TEXT,
           report_json TEXT NOT NULL,
           undo_json TEXT,
           undone INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS memory_skill_suggestions (
           id TEXT PRIMARY KEY,
           project_id TEXT,
           name TEXT NOT NULL,
           description TEXT NOT NULL,
           body TEXT NOT NULL,
           scope TEXT NOT NULL,
           availability TEXT NOT NULL,
           why TEXT NOT NULL,
           status TEXT NOT NULL,
           created_at TEXT NOT NULL,
           updated_at TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS memory_meta (
           key TEXT PRIMARY KEY,
           value TEXT NOT NULL
         );
       ",
        )?,
        77 => {
            add_column_if_missing(conn, "memory_entries", "repo_key", "TEXT")?;
            exec(
                conn,
                "
         CREATE INDEX IF NOT EXISTS idx_memory_entries_repo
           ON memory_entries (scope, repo_key, archived);
         CREATE TABLE IF NOT EXISTS memory_tombstones (
           id TEXT PRIMARY KEY,
           scope TEXT NOT NULL,
           project_id TEXT,
           repo_key TEXT,
           deleted_at TEXT NOT NULL
         );
       ",
            )?;
        }
        78 => add_column_if_missing(conn, "project_notes", "revision", "TEXT")?,
        80 => add_column_if_missing(conn, "thread_terminal_scrollback", "column_changes", "TEXT")?,
        82 => exec(
            conn,
            "
         CREATE TABLE IF NOT EXISTS thread_cross_host_read_grants (
           receiving_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
           foreign_thread_ref TEXT NOT NULL,
           source_host_id TEXT NOT NULL,
           source_thread_id TEXT NOT NULL,
           source_item_id TEXT NOT NULL,
           grant_id TEXT NOT NULL,
           state TEXT NOT NULL CHECK (state IN ('pending', 'active')),
           created_at TEXT NOT NULL,
           PRIMARY KEY (receiving_thread_id, foreign_thread_ref, grant_id)
         )
       ",
        )?,
        83 => add_column_if_missing(
            conn,
            "thread_terminal_scrollback",
            "generation_boundaries",
            "TEXT",
        )?,
        84 => exec(
            conn,
            "
         CREATE TABLE IF NOT EXISTS thread_terminal_stream_ledger (
           execution_generation_id TEXT NOT NULL,
           stream_generation_id TEXT NOT NULL,
           scope_key TEXT NOT NULL,
           root_id TEXT NOT NULL,
           committed_high_water_byte INTEGER NOT NULL CHECK(committed_high_water_byte >= 0),
           commit_seq INTEGER NOT NULL CHECK(commit_seq > 0),
           committed_at TEXT NOT NULL,
           PRIMARY KEY (execution_generation_id, stream_generation_id)
         );
         CREATE INDEX IF NOT EXISTS idx_stream_ledger_scope
           ON thread_terminal_stream_ledger (scope_key);
       ",
        )?,
        85 => exec(
            conn,
            "
         CREATE TABLE IF NOT EXISTS thread_pull_requests (
           thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
           project_id TEXT NOT NULL,
           repository TEXT NOT NULL,
           pr_number INTEGER NOT NULL CHECK(pr_number > 0),
           url TEXT NOT NULL,
           source TEXT NOT NULL,
           head_branch TEXT,
           base_branch TEXT,
           title TEXT,
           state TEXT,
           is_draft INTEGER NOT NULL DEFAULT 0,
           is_in_merge_queue INTEGER NOT NULL DEFAULT 0,
           merge_queue_json TEXT,
           additions INTEGER,
           deletions INTEGER,
           checks_status TEXT,
           review_decision TEXT,
           mergeable TEXT,
           merge_state_status TEXT,
           stack_json TEXT,
           dismissed INTEGER NOT NULL DEFAULT 0,
           linked_at TEXT NOT NULL,
           updated_at TEXT NOT NULL,
           PRIMARY KEY (thread_id, project_id, repository, pr_number)
         );
         CREATE INDEX IF NOT EXISTS idx_thread_pull_requests_thread
           ON thread_pull_requests (thread_id, dismissed);
         CREATE INDEX IF NOT EXISTS idx_thread_pull_requests_project_pr
           ON thread_pull_requests (project_id, pr_number);
       ",
        )?,
        86 => create_repository_schema(conn)?,
        _ => return Ok(false),
    }
    Ok(true)
}

pub fn create_runtime_stream_head_schema(conn: &Connection) -> Result<(), String> {
    let sql = format!(
        "
    CREATE TABLE IF NOT EXISTS thread_runtime_item_stream_heads (
      head_id INTEGER PRIMARY KEY,
      thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      stream_key TEXT NOT NULL,
      stream_order INTEGER NOT NULL CHECK(stream_order >= 0),
      seed_chars INTEGER NOT NULL CHECK(seed_chars >= 0),
      head_chars INTEGER NOT NULL CHECK(head_chars BETWEEN 0 AND {} AND head_chars >= seed_chars),
      next_seq INTEGER NOT NULL CHECK(next_seq BETWEEN 0 AND {}),
      open_seq INTEGER,
      open_chars INTEGER NOT NULL CHECK(open_chars BETWEEN 0 AND {}),
      head_wire_bytes INTEGER NOT NULL CHECK(head_wire_bytes BETWEEN 0 AND head_chars * 6),
      head_json_units INTEGER NOT NULL CHECK(head_json_units BETWEEN 0 AND head_chars * 6),
      head_has_content INTEGER NOT NULL CHECK(head_has_content IN (0,1)),
      head_last_unit INTEGER NOT NULL CHECK(
        (head_chars = 0 AND head_last_unit = -1) OR
        (head_chars > 0 AND head_last_unit BETWEEN 0 AND 65535)
      ),
      CHECK(
        (open_seq IS NULL AND open_chars = 0) OR
        (open_seq IS NOT NULL AND open_seq >= 0 AND open_seq = next_seq - 1 AND open_chars > 0)
      ),
      UNIQUE(thread_id, item_id, stream_key),
      UNIQUE(thread_id, item_id, stream_order),
      FOREIGN KEY(thread_id, item_id)
        REFERENCES thread_runtime_items(thread_id, item_id) ON DELETE CASCADE ON UPDATE CASCADE
    );
    CREATE TABLE IF NOT EXISTS thread_runtime_item_stream_head_blocks (
      head_id INTEGER NOT NULL
        REFERENCES thread_runtime_item_stream_heads(head_id) ON DELETE CASCADE ON UPDATE CASCADE,
      seq INTEGER NOT NULL CHECK(seq BETWEEN 0 AND {}),
      chars INTEGER NOT NULL CHECK(chars BETWEEN 1 AND {}),
      data BLOB NOT NULL CHECK(typeof(data) = 'blob' AND length(data) = chars * 2),
      PRIMARY KEY(head_id, seq)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS runtime_stream_head_seed_reset
    BEFORE UPDATE OF streams ON thread_runtime_items BEGIN
      DELETE FROM thread_runtime_item_stream_heads
      WHERE thread_id = OLD.thread_id AND item_id = OLD.item_id;
    END;
  ",
        HEAD_CHARS + 1,
        RUNTIME_STREAM_HEAD_MAX_BLOCKS,
        RUNTIME_STREAM_HEAD_BLOCK_CHARS - 1,
        RUNTIME_STREAM_HEAD_MAX_BLOCKS - 1,
        RUNTIME_STREAM_HEAD_BLOCK_CHARS
    );
    exec(conn, &sql)
}

pub fn create_runtime_payload_origin_schema(conn: &Connection) -> Result<(), String> {
    exec(
        conn,
        "
    CREATE TABLE IF NOT EXISTS thread_runtime_item_payload_origins (
      thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      format_owner_key TEXT NOT NULL CHECK(
        typeof(format_owner_key) = 'text'
        AND length(CAST(format_owner_key AS BLOB)) BETWEEN 1 AND 128
        AND instr(format_owner_key, char(0)) = 0
        AND substr(format_owner_key, 1, 1) GLOB '[a-z0-9]'
        AND format_owner_key NOT GLOB '*[^a-z0-9._/-]*'
      ),
      origin_format_version INTEGER NOT NULL CHECK(
        typeof(origin_format_version) = 'integer'
        AND origin_format_version = 1
      ),
      PRIMARY KEY(thread_id, item_id),
      FOREIGN KEY(thread_id, item_id)
        REFERENCES thread_runtime_items(thread_id, item_id) ON DELETE CASCADE ON UPDATE CASCADE
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS runtime_payload_origin_insert_reset
      AFTER INSERT ON thread_runtime_items BEGIN
        DELETE FROM thread_runtime_item_payload_origins
          WHERE thread_id = NEW.thread_id AND item_id = NEW.item_id;
      END;
    CREATE TRIGGER IF NOT EXISTS runtime_payload_origin_update_reset
      AFTER UPDATE OF payload, type, thread_id, item_id ON thread_runtime_items BEGIN
        DELETE FROM thread_runtime_item_payload_origins
          WHERE thread_id = OLD.thread_id AND item_id = OLD.item_id;
        DELETE FROM thread_runtime_item_payload_origins
          WHERE thread_id = NEW.thread_id AND item_id = NEW.item_id;
      END;
  ",
    )
}

const WORKSPACE_UNRESOLVED: &str = "state IN ('pending', 'dispatched', 'ambiguous')";

/// Schema-55 workspace-grant custody entries: `(name, type, sql)`.
pub fn workspace_grants_schema55_entries() -> Vec<(&'static str, &'static str, String)> {
    let protected_thread = format!(
        "(OLD.additional_directories != '[]' OR EXISTS (\n  SELECT 1 FROM thread_workspace_grant_operations WHERE thread_id = OLD.id AND {WORKSPACE_UNRESOLVED}\n))"
    );
    let project_has_custody = format!(
        "EXISTS (SELECT 1 FROM threads t WHERE t.project_id = OLD.id AND (\n  t.additional_directories != '[]' OR EXISTS (SELECT 1 FROM thread_workspace_grant_operations o\n    WHERE o.thread_id = t.id AND {WORKSPACE_UNRESOLVED})))"
    );
    vec![
        (
            "thread_workspace_grant_operations",
            "table",
            "CREATE TABLE IF NOT EXISTS thread_workspace_grant_operations (\n      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE RESTRICT ON UPDATE RESTRICT,\n      operation_token TEXT NOT NULL CHECK(length(operation_token) BETWEEN 1 AND 128 AND instr(operation_token, char(0)) = 0),\n      expected_revision INTEGER NOT NULL CHECK(typeof(expected_revision) = 'integer' AND expected_revision BETWEEN 0 AND 9007199254740990),\n      owner_json TEXT NOT NULL CHECK(length(owner_json) BETWEEN 1 AND 32768 AND json_valid(owner_json)),\n      candidate_json TEXT NOT NULL CHECK(length(candidate_json) <= 32768 AND json_valid(candidate_json) AND json_type(candidate_json) = 'array'),\n      state TEXT NOT NULL CHECK(state IN ('pending', 'dispatched', 'committed', 'ambiguous', 'failed')),\n      PRIMARY KEY(thread_id, operation_token)\n    ) WITHOUT ROWID;".to_string(),
        ),
        (
            "workspace_grant_one_unresolved",
            "index",
            format!(
                "CREATE UNIQUE INDEX IF NOT EXISTS workspace_grant_one_unresolved\n      ON thread_workspace_grant_operations(thread_id) WHERE {WORKSPACE_UNRESOLVED};"
            ),
        ),
        (
            "workspace_grant_journal_bound",
            "trigger",
            "CREATE TRIGGER IF NOT EXISTS workspace_grant_journal_bound\n      BEFORE INSERT ON thread_workspace_grant_operations\n      WHEN (SELECT count(*) FROM thread_workspace_grant_operations WHERE thread_id = NEW.thread_id) >= 32\n      BEGIN SELECT RAISE(ABORT, 'Workspace grant journal is full'); END;".to_string(),
        ),
        (
            "workspace_grant_thread_delete",
            "trigger",
            format!(
                "CREATE TRIGGER IF NOT EXISTS workspace_grant_thread_delete BEFORE DELETE ON threads\n      WHEN {protected_thread}\n      BEGIN SELECT RAISE(ABORT, 'Workspace grant custody prevents thread deletion'); END;"
            ),
        ),
        (
            "workspace_grant_thread_retarget",
            "trigger",
            format!(
                "CREATE TRIGGER IF NOT EXISTS workspace_grant_thread_retarget BEFORE UPDATE ON threads\n      WHEN {protected_thread} AND (\n        NEW.id IS NOT OLD.id OR NEW.project_id IS NOT OLD.project_id OR NEW.created_at IS NOT OLD.created_at\n        OR NEW.worktree_path IS NOT OLD.worktree_path OR NEW.agent_kind IS NOT OLD.agent_kind\n        OR NEW.agent_instance_id IS NOT OLD.agent_instance_id OR NEW.presentation_mode IS NOT OLD.presentation_mode\n        OR json_extract(NEW.config, '$.executionEnvironment') IS NOT json_extract(OLD.config, '$.executionEnvironment'))\n      BEGIN SELECT RAISE(ABORT, 'Workspace grant custody prevents thread retarget'); END;"
            ),
        ),
        (
            "workspace_grant_project_delete",
            "trigger",
            format!(
                "CREATE TRIGGER IF NOT EXISTS workspace_grant_project_delete BEFORE DELETE ON projects\n      WHEN {project_has_custody}\n      BEGIN SELECT RAISE(ABORT, 'Workspace grant custody prevents project deletion'); END;"
            ),
        ),
        (
            "workspace_grant_project_retarget",
            "trigger",
            format!(
                "CREATE TRIGGER IF NOT EXISTS workspace_grant_project_retarget BEFORE UPDATE ON projects\n      WHEN {project_has_custody} AND (\n        NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at OR NEW.location_kind IS NOT OLD.location_kind\n        OR NEW.location_path IS NOT OLD.location_path OR NEW.location_distro IS NOT OLD.location_distro\n        OR NEW.location_linux_path IS NOT OLD.location_linux_path OR NEW.location_unc_path IS NOT OLD.location_unc_path)\n      BEGIN SELECT RAISE(ABORT, 'Workspace grant custody prevents project retarget'); END;"
            ),
        ),
    ]
}

pub fn create_thread_workspace_grants_schema55(conn: &Connection) -> Result<(), String> {
    let columns = column_names(conn, "threads");
    if !columns.contains("additional_directories") {
        exec(
            conn,
            "ALTER TABLE threads ADD COLUMN additional_directories TEXT NOT NULL DEFAULT '[]'",
        )?;
    }
    if !columns.contains("workspace_grant_revision") {
        exec(
            conn,
            "ALTER TABLE threads ADD COLUMN workspace_grant_revision INTEGER NOT NULL DEFAULT 0",
        )?;
    }
    for (_name, _type, sql) in workspace_grants_schema55_entries() {
        exec(conn, &sql)?;
    }
    Ok(())
}

const THREAD_OWNER_CHANGED: &str = "NEW.id IS NOT OLD.id OR NEW.project_id IS NOT OLD.project_id\n  OR NEW.created_at IS NOT OLD.created_at OR NEW.worktree_path IS NOT OLD.worktree_path\n  OR NEW.agent_kind IS NOT OLD.agent_kind OR NEW.agent_instance_id IS NOT OLD.agent_instance_id\n  OR NEW.presentation_mode IS NOT OLD.presentation_mode\n  OR json_extract(NEW.config, '$.executionEnvironment') IS NOT json_extract(OLD.config, '$.executionEnvironment')";
const PROJECT_OWNER_CHANGED: &str = "NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at\n  OR NEW.location_kind IS NOT OLD.location_kind OR NEW.location_path IS NOT OLD.location_path\n  OR NEW.location_distro IS NOT OLD.location_distro OR NEW.location_linux_path IS NOT OLD.location_linux_path\n  OR NEW.location_unc_path IS NOT OLD.location_unc_path";

fn valid_revision(row: &str) -> String {
    format!(
        "typeof({row}.workspace_grant_revision) = 'integer' AND {row}.workspace_grant_revision BETWEEN 0 AND 9007199254740991"
    )
}

/// Schema-56 triggers: `(name, body)`; stored SQL is `CREATE TRIGGER <name> <body>`.
pub fn workspace_grants_schema56_triggers() -> Vec<(&'static str, String)> {
    vec![
        (
            "workspace_grant_owner_insert",
            "AFTER INSERT ON threads BEGIN\n    UPDATE threads SET workspace_owner_incarnation = lower(hex(randomblob(16))) WHERE id = NEW.id;\n  END".to_string(),
        ),
        (
            "workspace_grant_owner_immutable",
            "BEFORE UPDATE OF workspace_owner_incarnation ON threads\n    WHEN OLD.workspace_owner_incarnation != '' AND NEW.workspace_owner_incarnation IS NOT OLD.workspace_owner_incarnation\n    BEGIN SELECT RAISE(ABORT, 'Workspace owner incarnation is immutable'); END".to_string(),
        ),
        (
            "workspace_grant_metadata_insert",
            "BEFORE INSERT ON threads\n    WHEN NEW.workspace_owner_incarnation != '' OR NEW.workspace_grants_initialized != 0\n      OR NEW.workspace_grant_revision != 0 OR NEW.additional_directories != '[]'\n    BEGIN SELECT RAISE(ABORT, 'Workspace grant metadata must be host minted'); END".to_string(),
        ),
        (
            "workspace_grant_metadata_update",
            format!(
                "BEFORE UPDATE OF workspace_grant_revision, workspace_grants_initialized ON threads\n    WHEN NOT ({}) OR NEW.workspace_grant_revision < OLD.workspace_grant_revision\n      OR typeof(NEW.workspace_grants_initialized) != 'integer' OR NEW.workspace_grants_initialized NOT IN (0, 1)\n      OR NEW.workspace_grants_initialized < OLD.workspace_grants_initialized\n      OR (NEW.workspace_grants_initialized = 1 AND NEW.workspace_grant_revision = 0)\n    BEGIN SELECT RAISE(ABORT, 'Invalid workspace grant metadata'); END",
                valid_revision("NEW")
            ),
        ),
        (
            "workspace_grant_thread_owner_advance",
            format!(
                "AFTER UPDATE ON threads WHEN {THREAD_OWNER_CHANGED}\n    BEGIN\n      SELECT CASE WHEN NOT ({}) OR OLD.workspace_grant_revision >= 9007199254740991\n        THEN RAISE(ABORT, 'Workspace grant revision exhausted or invalid') END;\n      UPDATE threads SET workspace_grant_revision = OLD.workspace_grant_revision + 1 WHERE id = NEW.id;\n    END",
                valid_revision("OLD")
            ),
        ),
        (
            "workspace_grant_project_owner_advance",
            format!(
                "AFTER UPDATE ON projects WHEN {PROJECT_OWNER_CHANGED}\n    BEGIN\n      SELECT CASE WHEN EXISTS (SELECT 1 FROM threads t WHERE t.project_id IN (OLD.id, NEW.id)\n        AND (NOT ({}) OR t.workspace_grant_revision >= 9007199254740991))\n        THEN RAISE(ABORT, 'Workspace grant revision exhausted or invalid') END;\n      UPDATE threads SET workspace_grant_revision = workspace_grant_revision + 1 WHERE project_id IN (OLD.id, NEW.id);\n    END",
                valid_revision("t")
            ),
        ),
    ]
}

pub(super) fn normalize_schema_sql(sql: &str) -> String {
    let without_if_not_exists = regex_replace_if_not_exists(sql);
    let collapsed = without_if_not_exists
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = collapsed.trim_end_matches(';').trim();
    trimmed.to_string()
}

fn regex_replace_if_not_exists(sql: &str) -> String {
    // Case-insensitive `\bIF NOT EXISTS\b` removal without a regex dependency.
    let upper = sql.to_ascii_uppercase();
    let mut out = String::with_capacity(sql.len());
    let bytes = sql.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if upper[index..].starts_with("IF NOT EXISTS")
            && (index == 0 || !bytes[index - 1].is_ascii_alphanumeric() && bytes[index - 1] != b'_')
        {
            let after = index + "IF NOT EXISTS".len();
            if after >= bytes.len() || !bytes[after].is_ascii_alphanumeric() && bytes[after] != b'_'
            {
                index = after;
                continue;
            }
        }
        // Copy one UTF-8 char.
        let ch_len = utf8_len(bytes[index]);
        let end = (index + ch_len).min(bytes.len());
        out.push_str(&sql[index..end]);
        index = end;
    }
    out
}

fn utf8_len(byte: u8) -> usize {
    if byte < 0x80 {
        1
    } else if byte >= 0xF0 {
        4
    } else if byte >= 0xE0 {
        3
    } else if byte >= 0xC0 {
        2
    } else {
        1
    }
}

const SCHEMA55_TRIGGER_NAMES: &[&str] = &[
    "workspace_grant_journal_bound",
    "workspace_grant_thread_delete",
    "workspace_grant_thread_retarget",
    "workspace_grant_project_delete",
    "workspace_grant_project_retarget",
];

fn assert_persistent_trigger_inventory(conn: &Connection, version: i64) -> Result<(), String> {
    let mut expected: Vec<String> = SCHEMA55_TRIGGER_NAMES
        .iter()
        .map(|s| (*s).to_string())
        .collect();
    if version == 56 {
        for (name, _body) in workspace_grants_schema56_triggers() {
            expected.push(name.to_string());
        }
    }
    let mut stmt = conn
        .prepare(
            "SELECT name FROM main.sqlite_master WHERE type = 'trigger' \
             AND tbl_name COLLATE NOCASE IN ('threads', 'projects', 'thread_workspace_grant_operations')",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    for row in rows {
        let name = row.map_err(|e| e.to_string())?;
        if !expected.contains(&name) {
            return Err(format!(
                "Database workspace grant custody schema has unexpected trigger: {name}"
            ));
        }
    }
    Ok(())
}

fn schema_object(
    conn: &Connection,
    name: &str,
) -> Result<Option<(String, Option<String>)>, String> {
    let mut stmt = conn
        .prepare("SELECT type, sql FROM sqlite_master WHERE name = ?")
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query([name]).map_err(|e| e.to_string())?;
    match rows.next().map_err(|e| e.to_string())? {
        Some(row) => Ok(Some((
            row.get(0).map_err(|e| e.to_string())?,
            row.get(1).map_err(|e| e.to_string())?,
        ))),
        None => Ok(None),
    }
}

pub fn assert_thread_workspace_grants_schema55(conn: &Connection) -> Result<(), String> {
    for (name, ty, sql) in workspace_grants_schema55_entries() {
        match schema_object(conn, name)? {
            Some((actual_type, Some(actual_sql)))
                if actual_type == ty
                    && normalize_schema_sql(&actual_sql) == normalize_schema_sql(&sql) => {}
            _ => {
                return Err(format!(
                    "Database workspace grant custody schema is incomplete or invalid: {name}"
                ));
            }
        }
    }
    // Column shape checks (type/notnull/default) via PRAGMA table_xinfo.
    for (col_name, expected_type, expected_default) in [
        ("additional_directories", "TEXT", "[]"),
        ("workspace_grant_revision", "INTEGER", "0"),
    ] {
        assert_thread_column(conn, col_name, expected_type, expected_default)?;
    }
    Ok(())
}

fn assert_thread_column(
    conn: &Connection,
    col_name: &str,
    expected_type: &str,
    expected_default_literal: &str,
) -> Result<(), String> {
    // expected_default_literal: "[]" means SQL default `'[]'`; "0" means `0`; "''" means `''`.
    let expected_default = if expected_default_literal == "[]" {
        "'[]'"
    } else {
        expected_default_literal
    };
    let mut stmt = conn
        .prepare("PRAGMA table_xinfo(threads)")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (name, ty, notnull, dflt) = row.map_err(|e| e.to_string())?;
        if name == col_name {
            if ty == expected_type && notnull == 1 && dflt.as_deref() == Some(expected_default) {
                return Ok(());
            }
            break;
        }
    }
    Err(format!("Invalid workspace grant column: {col_name}"))
}

pub fn assert_thread_workspace_grants_schema56(conn: &Connection) -> Result<(), String> {
    assert_thread_workspace_grants_schema55(conn)?;
    assert_thread_column(conn, "workspace_owner_incarnation", "TEXT", "''")?;
    assert_thread_column(conn, "workspace_grants_initialized", "INTEGER", "0")?;
    for (name, body) in workspace_grants_schema56_triggers() {
        let expected = format!("CREATE TRIGGER {name} {body}");
        match schema_object(conn, name)? {
            Some((actual_type, Some(actual_sql)))
                if actual_type == "trigger"
                    && normalize_schema_sql(&actual_sql) == normalize_schema_sql(&expected) => {}
            _ => {
                return Err(format!(
                    "Database workspace grant custody schema is incomplete or invalid: {name}"
                ));
            }
        }
    }
    assert_persistent_trigger_inventory(conn, 56)
}

/// `Ok(55)`, `Ok(56)` or `Ok(None)` mirroring `assertThreadWorkspaceGrantsPreflight`.
pub fn workspace_grants_preflight(conn: &Connection) -> Result<Option<i64>, String> {
    let columns: Vec<String> = column_names(conn, "threads")
        .iter()
        .map(|c| c.to_ascii_lowercase())
        .collect();
    let has_app_state = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_state'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .is_ok();
    let version: i64 = if has_app_state {
        conn.query_row(
            "SELECT value FROM app_state WHERE key = 'schema_version'",
            [],
            |row| row.get::<_, String>(0),
        )
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(0)
    } else {
        0
    };
    let mut object_names: Vec<String> = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT name FROM main.sqlite_master")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            object_names.push(row.map_err(|e| e.to_string())?.to_ascii_lowercase());
        }
    }
    let current = version >= 56
        || columns.iter().any(|c| c == "workspace_owner_incarnation")
        || columns.iter().any(|c| c == "workspace_grants_initialized")
        || workspace_grants_schema56_triggers()
            .iter()
            .any(|(name, _)| object_names.iter().any(|o| o == &name.to_ascii_lowercase()));
    if current {
        assert_thread_workspace_grants_schema56(conn)?;
        return Ok(Some(56));
    }
    let legacy = version >= 55
        || columns.iter().any(|c| c == "additional_directories")
        || columns.iter().any(|c| c == "workspace_grant_revision")
        || object_names
            .iter()
            .any(|o| o == "thread_workspace_grant_operations" || o.starts_with("workspace_grant_"));
    if legacy {
        assert_thread_workspace_grants_schema55(conn)?;
        assert_persistent_trigger_inventory(conn, 55)?;
        return Ok(Some(55));
    }
    Ok(None)
}

/// Schema-56 owner-fencing creation (migration 56 body after drift repair).
pub fn create_thread_workspace_grants_schema56(conn: &Connection) -> Result<(), String> {
    let boundary = workspace_grants_preflight(conn)?;
    if boundary == Some(56) {
        return Ok(());
    }
    if boundary.is_none() {
        assert_thread_workspace_grants_schema55(conn)?;
    }
    let invalid: Option<i64> = conn
        .query_row(
            &format!(
                "SELECT id FROM threads t WHERE NOT ({}) LIMIT 1",
                valid_revision("t")
            ),
            [],
            |row| row.get(0),
        )
        .ok();
    // `id` is TEXT; the query above with i64 mapping fails for text ids, so
    // re-probe with a count query instead.
    let invalid_count: i64 = conn
        .query_row(
            &format!(
                "SELECT count(*) FROM threads t WHERE NOT ({})",
                valid_revision("t")
            ),
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let _ = invalid;
    if invalid_count > 0 {
        return Err("Invalid workspace grant revision before migration56".to_string());
    }
    exec(
        conn,
        "ALTER TABLE threads ADD COLUMN workspace_owner_incarnation TEXT NOT NULL DEFAULT '';\n    ALTER TABLE threads ADD COLUMN workspace_grants_initialized INTEGER NOT NULL DEFAULT 0;\n    UPDATE threads SET workspace_owner_incarnation = lower(hex(randomblob(16))),\n      workspace_grants_initialized = CASE WHEN workspace_grant_revision > 0 OR json_array_length(additional_directories) > 0 THEN 1 ELSE 0 END;",
    )?;
    for (name, body) in workspace_grants_schema56_triggers() {
        exec(conn, &format!("CREATE TRIGGER {name} {body}"))?;
    }
    Ok(())
}

fn search_dirty(thread: &str, item: &str) -> String {
    format!(
        "
    DELETE FROM conversation_search_documents WHERE thread_id = {thread} AND item_id = {item};
    INSERT INTO conversation_search_pending(thread_id, item_id)
      SELECT thread_id, item_id FROM thread_runtime_items
      WHERE thread_id = {thread} AND item_id = {item}
        AND parent_item_id IS NULL AND type IN ('user_message', 'assistant_message')
      ON CONFLICT(thread_id, item_id) DO UPDATE SET revision = excluded.revision;"
    )
}

const SEARCH_KEY_MOVE_TRIGGERS: &[&str] = &[
    "search_runtime_item_key_move",
    "search_thread_runtime_item_stream_chunks_owner_move",
    "search_thread_runtime_item_stream_heads_owner_move",
    "search_head_block_owner_move",
];

fn install_key_move_triggers(conn: &Connection) -> Result<(), String> {
    exec(conn, "CREATE TRIGGER IF NOT EXISTS search_runtime_item_key_move
    BEFORE UPDATE OF thread_id, item_id ON thread_runtime_items
    WHEN OLD.thread_id != NEW.thread_id OR OLD.item_id != NEW.item_id BEGIN
      DELETE FROM conversation_search_documents WHERE thread_id = OLD.thread_id AND item_id = OLD.item_id;
      DELETE FROM conversation_search_pending WHERE thread_id = OLD.thread_id AND item_id = OLD.item_id;
    END;")?;
    for table in [
        "thread_runtime_item_stream_chunks",
        "thread_runtime_item_stream_heads",
    ] {
        exec(
            conn,
            &format!(
                "CREATE TRIGGER IF NOT EXISTS search_{table}_owner_move
      BEFORE UPDATE OF thread_id, item_id ON {table}
      WHEN OLD.thread_id != NEW.thread_id OR OLD.item_id != NEW.item_id BEGIN
        {} END;",
                search_dirty("OLD.thread_id", "OLD.item_id")
            ),
        )?;
    }
    let owner_thread =
        "(SELECT thread_id FROM thread_runtime_item_stream_heads WHERE head_id = OLD.head_id)";
    let owner_item =
        "(SELECT item_id FROM thread_runtime_item_stream_heads WHERE head_id = OLD.head_id)";
    exec(
        conn,
        &format!(
            "CREATE TRIGGER IF NOT EXISTS search_head_block_owner_move
    BEFORE UPDATE OF head_id ON thread_runtime_item_stream_head_blocks
    WHEN OLD.head_id != NEW.head_id BEGIN
      {} END;",
            search_dirty(owner_thread, owner_item)
        ),
    )?;
    Ok(())
}

pub fn create_conversation_search_schema(conn: &Connection) -> Result<(), String> {
    exec(
        conn,
        "
    CREATE TABLE conversation_search_meta (id INTEGER PRIMARY KEY CHECK(id = 1), generation TEXT NOT NULL);
    INSERT INTO conversation_search_meta VALUES (1, '');
    CREATE TABLE conversation_search_documents (
      id INTEGER PRIMARY KEY,
      thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      text TEXT NOT NULL,
      UNIQUE(thread_id, item_id),
      FOREIGN KEY(thread_id, item_id) REFERENCES thread_runtime_items(thread_id, item_id) ON DELETE CASCADE
    );
    CREATE VIRTUAL TABLE conversation_search_fts USING fts5(
      text, content='conversation_search_documents', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER conversation_search_insert AFTER INSERT ON conversation_search_documents BEGIN
      INSERT INTO conversation_search_fts(rowid, text) VALUES (NEW.id, NEW.text);
    END;
    CREATE TRIGGER conversation_search_delete AFTER DELETE ON conversation_search_documents BEGIN
      INSERT INTO conversation_search_fts(conversation_search_fts, rowid, text) VALUES ('delete', OLD.id, OLD.text);
    END;
    CREATE TABLE conversation_search_pending (
      thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      revision INTEGER PRIMARY KEY AUTOINCREMENT,
      UNIQUE(thread_id, item_id),
      FOREIGN KEY(thread_id, item_id) REFERENCES thread_runtime_items(thread_id, item_id) ON DELETE CASCADE
    );
  ",
    )?;
    for table in [
        "thread_runtime_items",
        "thread_runtime_item_stream_chunks",
        "thread_runtime_item_stream_heads",
    ] {
        for action in ["INSERT", "UPDATE", "DELETE"] {
            let row = if action == "DELETE" { "OLD" } else { "NEW" };
            exec(
                conn,
                &format!(
                    "CREATE TRIGGER search_{table}_{action} AFTER {action} ON {table} BEGIN\n        {} END;",
                    search_dirty(&format!("{row}.thread_id"), &format!("{row}.item_id"))
                ),
            )?;
        }
    }
    for action in ["INSERT", "UPDATE", "DELETE"] {
        let row = if action == "DELETE" { "OLD" } else { "NEW" };
        let owner_thread = format!(
            "(SELECT thread_id FROM thread_runtime_item_stream_heads WHERE head_id = {row}.head_id)"
        );
        let owner_item = format!(
            "(SELECT item_id FROM thread_runtime_item_stream_heads WHERE head_id = {row}.head_id)"
        );
        exec(
            conn,
            &format!(
                "CREATE TRIGGER search_head_block_{action}\n      AFTER {action} ON thread_runtime_item_stream_head_blocks BEGIN\n      {} END;",
                search_dirty(&owner_thread, &owner_item)
            ),
        )?;
    }
    install_key_move_triggers(conn)
}

pub const CONVERSATION_SEARCH_GENERATION: &str = "4.visual2";

fn conversation_search_generation(conn: &Connection) -> Result<Option<String>, String> {
    let has_table = conn
        .query_row(
            "SELECT type FROM sqlite_master WHERE name = 'conversation_search_meta'",
            [],
            |row| row.get::<_, String>(0),
        )
        .ok();
    let Some(table_type) = has_table else {
        let has_state = conn
            .query_row(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_state'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .is_ok();
        let stored: Option<String> = if has_state {
            conn.query_row(
                "SELECT value FROM app_state WHERE key='schema_version'",
                [],
                |row| row.get::<_, String>(0),
            )
            .ok()
        } else {
            None
        };
        if let Some(value) = stored
            && value.parse::<i64>().unwrap_or(0) >= 63
        {
            return Err("Conversation search index metadata is missing.".to_string());
        }
        return Ok(None);
    };
    if table_type != "table" {
        return Err("Conversation search index metadata is incomplete or malformed.".to_string());
    }
    let generation: Option<String> = conn
        .query_row(
            "SELECT generation FROM conversation_search_meta WHERE id = 1",
            [],
            |row| row.get::<_, Option<String>>(0),
        )
        .ok()
        .flatten();
    let Some(generation) = generation else {
        return Err("Conversation search index metadata is incomplete or malformed.".to_string());
    };
    if !generation.is_empty() {
        // `^([1-9]\d*)\.visual([1-9]\d*)$` with policy 4 / visual 2 ceilings.
        let valid = parse_search_generation(&generation)
            .is_some_and(|(policy, visual)| policy <= 4 && visual <= 2);
        if !valid {
            return Err("Conversation search index has a newer or unknown generation.".to_string());
        }
    }
    Ok(Some(generation))
}

fn parse_search_generation(generation: &str) -> Option<(i64, i64)> {
    let (policy, visual) = generation.split_once(".visual")?;
    if policy.is_empty()
        || !policy.bytes().all(|b| b.is_ascii_digit())
        || policy.starts_with('0')
        || visual.is_empty()
        || !visual.bytes().all(|b| b.is_ascii_digit())
        || visual.starts_with('0')
    {
        return None;
    }
    Some((policy.parse().ok()?, visual.parse().ok()?))
}

pub fn assert_conversation_search_ready(conn: &Connection) -> Result<(), String> {
    if conversation_search_generation(conn)? != Some(CONVERSATION_SEARCH_GENERATION.to_string()) {
        return Err(
            "Conversation search projection requires an owning startup upgrade.".to_string(),
        );
    }
    for name in SEARCH_KEY_MOVE_TRIGGERS {
        let exists: i64 = conn
            .query_row(
                "SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?",
                [name],
                |row| row.get(0),
            )
            .unwrap_or(0);
        if exists == 0 {
            return Err(format!("Conversation search projection is missing {name}."));
        }
    }
    Ok(())
}

/// Mirror of `ensureConversationSearchGeneration` (startup step in `connection.ts`).
pub fn ensure_conversation_search_generation(conn: &Connection) -> Result<(), String> {
    let generation = conversation_search_generation(conn)?;
    let Some(generation) = generation else {
        return Err("Conversation search index metadata is missing.".to_string());
    };
    if generation == CONVERSATION_SEARCH_GENERATION {
        return assert_conversation_search_ready(conn);
    }
    let tx = super::write_transaction(conn)?;
    let current = conversation_search_generation(&tx)?;
    let Some(current) = current else {
        return Err("Conversation search index metadata is missing.".to_string());
    };
    if current == CONVERSATION_SEARCH_GENERATION {
        // Validate triggers before committing the (no-op) transaction.
        drop(tx);
        return assert_conversation_search_ready(conn);
    }
    rebuild_conversation_search(&tx)?;
    tx.commit().map_err(|e| e.to_string())
}

pub(super) fn rebuild_conversation_search(tx: &rusqlite::Transaction<'_>) -> Result<(), String> {
    install_key_move_triggers(tx)?;
    exec(
        tx,
        "DELETE FROM conversation_search_documents; DELETE FROM conversation_search_pending;",
    )?;
    exec(
        tx,
        "INSERT INTO conversation_search_pending(thread_id, item_id)
      SELECT thread_id, item_id FROM thread_runtime_items
      WHERE parent_item_id IS NULL AND type IN ('user_message', 'assistant_message') ORDER BY rowid ASC",
    )?;
    tx.execute(
        "UPDATE conversation_search_meta SET generation = ? WHERE id = 1",
        [CONVERSATION_SEARCH_GENERATION],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Repositories of a project, of a thread folder and of a checkpoint.
///
/// `worktree_repositories` has no foreign key on purpose: a row records a
/// checkout on disk, so it outlives its project until cleanup removes both. It
/// keeps the source checkout that cleanup then needs.
/// Discovery results are never stored, only choices and what we created.
fn create_repository_schema(conn: &Connection) -> Result<(), String> {
    exec(
        conn,
        "
    CREATE TABLE IF NOT EXISTS project_repositories (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE ON UPDATE CASCADE,
      repository_id TEXT NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('root', 'found', 'added')),
      path TEXT NOT NULL,
      description TEXT,
      base_branch TEXT,
      hidden INTEGER NOT NULL DEFAULT 0 CHECK(hidden IN (0, 1)),
      setup_script TEXT,
      copy_patterns_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, repository_id)
    );
    CREATE TABLE IF NOT EXISTS project_repository_selections (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE ON UPDATE CASCADE,
      repository_ids_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS worktree_repositories (
      worktree_path TEXT NOT NULL,
      repository_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      location_kind TEXT NOT NULL CHECK(location_kind IN ('posix', 'windows', 'wsl')),
      location_distro TEXT,
      source_path TEXT NOT NULL,
      checkout_path TEXT NOT NULL,
      branch TEXT NOT NULL,
      base_ref TEXT,
      base_commit TEXT,
      created_by_us INTEGER NOT NULL CHECK(created_by_us IN (0, 1)),
      state TEXT NOT NULL CHECK(state IN ('creating', 'ready', 'removing')),
      operation_key TEXT,
      copied_files_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (worktree_path, repository_id),
      CHECK((location_kind = 'wsl') = (location_distro IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS idx_worktree_repositories_project
      ON worktree_repositories (project_id);
    CREATE TABLE IF NOT EXISTS checkpoint_repositories (
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE ON UPDATE CASCADE,
      checkpoint_item_id TEXT NOT NULL,
      repository_id TEXT NOT NULL,
      location_kind TEXT NOT NULL CHECK(location_kind IN ('posix', 'windows', 'wsl')),
      location_distro TEXT,
      checkout_path TEXT NOT NULL,
      git_dir TEXT NOT NULL,
      head_commit TEXT,
      snapshot_ref TEXT,
      snapshot_commit TEXT,
      captured_at TEXT NOT NULL,
      base_item_id TEXT,
      changed_files_json TEXT,
      safety_snapshot_ref TEXT,
      restore_phase TEXT NOT NULL DEFAULT 'none'
        CHECK(restore_phase IN ('none', 'prepared', 'restoring', 'restored', 'rolling_back')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, checkpoint_item_id, repository_id),
      CHECK((location_kind = 'wsl') = (location_distro IS NOT NULL))
    );
    CREATE TABLE IF NOT EXISTS checkpoint_ref_cleanup (
      location_kind TEXT NOT NULL,
      location_distro TEXT NOT NULL,
      git_dir TEXT NOT NULL,
      ref_name TEXT NOT NULL,
      PRIMARY KEY (location_distro, git_dir, ref_name)
    );
    CREATE TRIGGER IF NOT EXISTS checkpoint_repositories_queue_ref_cleanup
      AFTER DELETE ON checkpoint_repositories BEGIN
        INSERT OR IGNORE INTO checkpoint_ref_cleanup(location_kind, location_distro, git_dir, ref_name)
          SELECT OLD.location_kind, COALESCE(OLD.location_distro, ''), OLD.git_dir, value
          FROM (SELECT OLD.snapshot_ref AS value UNION ALL SELECT OLD.safety_snapshot_ref)
          WHERE value LIKE 'refs/%';
      END;
  ",
    )?;
    add_column_if_missing(conn, "scheduled_tasks", "repositories", "TEXT")
}

pub fn create_runtime_inline_image_schema(conn: &Connection) -> Result<(), String> {
    exec(
        conn,
        "
    CREATE TABLE IF NOT EXISTS runtime_inline_image_blobs (
      blob_hash TEXT PRIMARY KEY CHECK(
        typeof(blob_hash) = 'text'
        AND length(blob_hash) = 64
        AND blob_hash NOT GLOB '*[^0-9a-f]*'
      ),
      encoding TEXT NOT NULL CHECK(encoding IN ('data_url', 'raw_base64', 'raw_svg')),
      header TEXT NOT NULL DEFAULT '',
      mime TEXT NOT NULL CHECK(typeof(mime) = 'text' AND length(mime) > 0),
      raw_bytes BLOB NOT NULL CHECK(typeof(raw_bytes) = 'blob' AND length(raw_bytes) > 0),
      inline_utf8_bytes INTEGER NOT NULL CHECK(
        typeof(inline_utf8_bytes) = 'integer'
        AND inline_utf8_bytes > 0
      ),
      width INTEGER CHECK(width IS NULL OR (typeof(width) = 'integer' AND width > 0)),
      height INTEGER CHECK(height IS NULL OR (typeof(height) = 'integer' AND height > 0))
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS thread_runtime_item_image_refs (
      thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      path_json TEXT NOT NULL CHECK(typeof(path_json) = 'text' AND length(path_json) >= 3),
      blob_hash TEXT NOT NULL REFERENCES runtime_inline_image_blobs(blob_hash),
      PRIMARY KEY (thread_id, item_id, path_json),
      FOREIGN KEY (thread_id, item_id)
        REFERENCES thread_runtime_items(thread_id, item_id) ON DELETE CASCADE ON UPDATE CASCADE
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_runtime_item_image_refs_blob
      ON thread_runtime_item_image_refs (blob_hash);
  ",
    )
}

const HISTORY_REVISION_TABLES: &[&str] = &[
    "thread_runtime_items",
    "thread_runtime_item_stream_chunks",
    "thread_runtime_item_stream_state",
    "thread_runtime_item_stream_heads",
    "thread_runtime_item_payload_origins",
    "thread_runtime_item_image_refs",
    "thread_completed_turns",
    "thread_context_usage",
];

pub fn history_revision_trigger_sql() -> Vec<(String, String)> {
    let mut tables: Vec<&str> = HISTORY_REVISION_TABLES.to_vec();
    tables.push("thread_runtime_item_stream_head_blocks");
    let mut out = Vec::new();
    for table in tables {
        for operation in ["INSERT", "UPDATE", "DELETE"] {
            let rows: Vec<String> = if operation == "UPDATE" {
                vec!["OLD".to_string(), "NEW".to_string()]
            } else if operation == "DELETE" {
                vec!["OLD".to_string()]
            } else {
                vec!["NEW".to_string()]
            };
            let ids: Vec<String> = rows
                .iter()
                .map(|row| {
                    if table == "thread_runtime_item_stream_head_blocks" {
                        format!("SELECT thread_id FROM thread_runtime_item_stream_heads WHERE head_id = {row}.head_id")
                    } else {
                        format!("SELECT {row}.thread_id")
                    }
                })
                .collect();
            let name = format!("history_revision_{table}_{}", operation.to_lowercase());
            let when = if operation == "DELETE" {
                "BEFORE"
            } else {
                "AFTER"
            };
            let sql = format!(
                "CREATE TRIGGER IF NOT EXISTS {name} {when} {operation} ON {table} BEGIN\n          INSERT INTO thread_history_revisions(thread_id)\n          SELECT id FROM threads WHERE id IN ({})\n          ON CONFLICT(thread_id) DO UPDATE SET revision = revision + 1;\n        END;",
                ids.join(" UNION ")
            );
            out.push((name, sql));
        }
    }
    out
}

pub fn create_history_cache_revision_schema(conn: &Connection) -> Result<(), String> {
    exec(
        conn,
        "
    CREATE TABLE IF NOT EXISTS thread_history_revisions (
      thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE ON UPDATE CASCADE,
      incarnation TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
      revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0)
    );
    INSERT OR IGNORE INTO thread_history_revisions(thread_id) SELECT id FROM threads;
  ",
    )?;
    for (_name, sql) in history_revision_trigger_sql() {
        exec(conn, &sql)?;
    }
    Ok(())
}

pub fn create_terminal_scrollback_chunks_schema(conn: &Connection) -> Result<(), String> {
    let columns = column_names(conn, "thread_terminal_scrollback");
    for column in ["chunked", "stored_chars", "next_seq"] {
        if !columns.contains(column) {
            exec(
                conn,
                &format!(
                    "ALTER TABLE thread_terminal_scrollback ADD COLUMN {column} INTEGER NOT NULL DEFAULT 0"
                ),
            )?;
        }
    }
    exec(
        conn,
        "
    CREATE TABLE IF NOT EXISTS thread_terminal_scrollback_chunks (
      thread_id TEXT NOT NULL REFERENCES thread_terminal_scrollback(thread_id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      chars INTEGER NOT NULL CHECK(chars > 0 AND chars <= 8192),
      data BLOB NOT NULL CHECK(length(data) = chars * 2),
      PRIMARY KEY(thread_id, seq)
    ) WITHOUT ROWID;
  ",
    )
}
