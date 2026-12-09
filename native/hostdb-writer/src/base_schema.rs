//! Schema-1 base DDL, embedded verbatim from `src/host/db/baseSchema.ts`.

/// Exact `BASE_SCHEMA_DDL` content (outer whitespace trimmed, matching the
/// canonical hash input in `src/host/db/migrations.test.ts`).
pub const BASE_SCHEMA_DDL: &str = r####"CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      location_kind TEXT NOT NULL,
      location_path TEXT,
      location_distro TEXT,
      location_linux_path TEXT,
      location_unc_path TEXT,
      last_draft_config TEXT,
      scripts TEXT,
      worktree_location TEXT,
      workspace_id TEXT,
      mcp_servers TEXT,
      disabled INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      agent_kind TEXT NOT NULL,
      config TEXT NOT NULL,
      status TEXT NOT NULL,
      attention TEXT NOT NULL,
      can_resume_with_config INTEGER NOT NULL DEFAULT 0,
      session_ref TEXT,
      terminal_prompt TEXT,
      worktree_path TEXT,
      worktree_branch TEXT,
      pr_number INTEGER,
      archived INTEGER NOT NULL DEFAULT 0,
      archived_at TEXT,
      done INTEGER NOT NULL DEFAULT 0,
      done_at TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      active_turn_started_at TEXT,
      last_turn_started_at TEXT,
      last_turn_ended_at TEXT
    );
    CREATE TABLE IF NOT EXISTS app_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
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
    CREATE TABLE IF NOT EXISTS thread_terminal_scrollback (
      thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
      transcript TEXT NOT NULL,
      output_length INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS thread_runtime_item_stream_chunks (
      thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      stream TEXT NOT NULL,
      seq INTEGER NOT NULL,
      chars INTEGER NOT NULL,
      text TEXT NOT NULL,
      PRIMARY KEY (thread_id, item_id, stream, seq),
      FOREIGN KEY (thread_id, item_id)
        REFERENCES thread_runtime_items (thread_id, item_id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS thread_runtime_item_stream_state (
      thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      stream TEXT NOT NULL,
      next_seq INTEGER NOT NULL,
      tail_chars INTEGER NOT NULL,
      elided_chars INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (thread_id, item_id, stream),
      FOREIGN KEY (thread_id, item_id)
        REFERENCES thread_runtime_items (thread_id, item_id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS thread_completed_turns (
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      idx INTEGER NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL,
      anchor_item_id TEXT,
      PRIMARY KEY (thread_id, idx)
    );
    CREATE TABLE IF NOT EXISTS thread_context_usage (
      thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
      usage TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS main_created_threads (
      thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS project_notes (
      project_id TEXT PRIMARY KEY,
      doc TEXT,
      todos TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL,
      revision TEXT
    );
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
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      agent_kind TEXT NOT NULL,
      config TEXT NOT NULL,
      recurrence TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      project_id TEXT,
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
      blocked_reason TEXT,
      PRIMARY KEY (project_id, pr_number)
    );
    CREATE TABLE IF NOT EXISTS remote_command_receipts (
      command_id TEXT PRIMARY KEY,
      route TEXT NOT NULL,
      state TEXT NOT NULL,
      response TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_remote_command_receipts_updated
      ON remote_command_receipts (updated_at);"####;

pub const BASE_SCHEMA_DDL_SHA256: &str =
    "978587803f0d615678ed5448c72585e7f74fa9d13e9f49f76e8ec1100fee0ffe";

#[cfg(test)]
mod tests {
    use sha2::{Digest, Sha256};

    use super::{BASE_SCHEMA_DDL, BASE_SCHEMA_DDL_SHA256};

    #[test]
    fn base_schema_ddl_sha256_matches_pinned_digest() {
        let mut hasher = Sha256::new();
        hasher.update(BASE_SCHEMA_DDL.as_bytes());
        let digest = format!("{:x}", hasher.finalize());
        assert_eq!(digest, BASE_SCHEMA_DDL_SHA256);
        assert_eq!(
            digest,
            "978587803f0d615678ed5448c72585e7f74fa9d13e9f49f76e8ec1100fee0ffe"
        );
    }
}
