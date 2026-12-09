#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use poracode_hostdb_shadow::probe::{
    PINNED_REGISTRY_DIGEST, ProbeCode, ProbeOptions, REGISTRY_MIGRATIONS, registry_digest,
    registry_text, run_probe,
};
use rusqlite::{Connection, params};
use std::fs;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

const SCHEMA: &str = r#"
CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE threads (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, agent_kind TEXT NOT NULL,
  config TEXT NOT NULL, status TEXT NOT NULL, attention TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE thread_runtime_items (
  thread_id TEXT NOT NULL, item_id TEXT NOT NULL, position INTEGER NOT NULL, type TEXT NOT NULL,
  state TEXT NOT NULL, payload TEXT, streams TEXT, PRIMARY KEY (thread_id, item_id)
);
CREATE TABLE thread_terminal_scrollback (thread_id TEXT PRIMARY KEY, transcript TEXT NOT NULL, output_length INTEGER NOT NULL);
CREATE TABLE thread_runtime_item_stream_chunks (thread_id TEXT NOT NULL, item_id TEXT NOT NULL, stream TEXT NOT NULL, seq INTEGER NOT NULL, chars INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (thread_id, item_id, stream, seq));
CREATE TABLE thread_runtime_item_stream_state (thread_id TEXT NOT NULL, item_id TEXT NOT NULL, stream TEXT NOT NULL, next_seq INTEGER NOT NULL, tail_chars INTEGER NOT NULL, elided_chars INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (thread_id, item_id, stream));
CREATE TABLE thread_completed_turns (thread_id TEXT NOT NULL, idx INTEGER NOT NULL, started_at TEXT NOT NULL, ended_at TEXT NOT NULL, anchor_item_id TEXT, PRIMARY KEY (thread_id, idx));
CREATE TABLE thread_context_usage (thread_id TEXT PRIMARY KEY, usage TEXT NOT NULL);
CREATE TABLE main_created_threads (thread_id TEXT PRIMARY KEY);
CREATE TABLE project_notes (project_id TEXT PRIMARY KEY, doc TEXT, todos TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL, revision TEXT);
CREATE TABLE usage_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL, provider TEXT, model TEXT, mode TEXT, fast INTEGER NOT NULL DEFAULT 0, effort TEXT, name TEXT, value INTEGER NOT NULL DEFAULT 1);
CREATE TABLE usage_token_ledger (provider TEXT NOT NULL, scope_id TEXT NOT NULL, epoch INTEGER NOT NULL, last_counter INTEGER NOT NULL, PRIMARY KEY (provider, scope_id, epoch));
CREATE TABLE usage_token_samples (sample_id TEXT PRIMARY KEY, ts INTEGER NOT NULL);
CREATE TABLE scheduled_tasks (id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL, agent_kind TEXT NOT NULL, config TEXT NOT NULL, recurrence TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, project_id TEXT, next_run_at TEXT, last_run_at TEXT, last_completed_at TEXT, last_status TEXT NOT NULL DEFAULT 'never', last_result TEXT, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE scheduled_task_runs (id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, thread_id TEXT NOT NULL, started_at TEXT NOT NULL, completed_at TEXT, status TEXT NOT NULL, summary TEXT, error TEXT);
CREATE TABLE pr_watches (project_id TEXT NOT NULL, pr_number INTEGER NOT NULL, head_branch TEXT NOT NULL, worktree_path TEXT, watch_enabled INTEGER NOT NULL DEFAULT 1, auto_merge INTEGER NOT NULL DEFAULT 0, agent_kind TEXT, config TEXT, last_comment_cursor TEXT, last_review_comment_cursor TEXT, last_review_cursor TEXT, last_check_key TEXT, active_thread_id TEXT, last_error TEXT, blocked_reason TEXT, PRIMARY KEY (project_id, pr_number));
CREATE TABLE remote_command_receipts (command_id TEXT PRIMARY KEY, route TEXT NOT NULL, state TEXT NOT NULL, response TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE conversation_search_meta (id INTEGER PRIMARY KEY, generation TEXT NOT NULL);
CREATE TABLE conversation_search_documents (id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, item_id TEXT NOT NULL, text TEXT NOT NULL);
CREATE TABLE conversation_search_pending (thread_id TEXT NOT NULL, item_id TEXT NOT NULL, revision INTEGER PRIMARY KEY AUTOINCREMENT);
CREATE TABLE conversation_search_fts (text TEXT);
CREATE TABLE thread_history_revisions (thread_id TEXT PRIMARY KEY, incarnation TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
CREATE TABLE thread_fork_contexts (thread_id TEXT PRIMARY KEY, version INTEGER NOT NULL, content TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0);
CREATE TABLE thread_token_usage (thread_id TEXT NOT NULL, member TEXT NOT NULL, provider TEXT NOT NULL, model TEXT, input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, total INTEGER NOT NULL, cost_usd REAL NOT NULL, priced_total INTEGER NOT NULL, PRIMARY KEY (thread_id, member, provider, model));
CREATE TABLE memory_entries (id TEXT PRIMARY KEY, scope TEXT NOT NULL, repo_key TEXT, summary TEXT NOT NULL, confidence REAL NOT NULL, locked_by_user INTEGER NOT NULL, archived INTEGER NOT NULL);
CREATE TABLE memory_candidates (id TEXT PRIMARY KEY, status TEXT NOT NULL);
CREATE TABLE memory_capture_spool (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, text TEXT NOT NULL);
CREATE TABLE memory_thread_state (thread_id TEXT PRIMARY KEY, mode TEXT NOT NULL, last_item_position INTEGER NOT NULL);
CREATE TABLE memory_dream_runs (id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, report_json TEXT NOT NULL, undo_json TEXT, undone INTEGER NOT NULL);
CREATE TABLE memory_skill_suggestions (id TEXT PRIMARY KEY);
CREATE TABLE memory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE memory_tombstones (id TEXT PRIMARY KEY, scope TEXT NOT NULL, deleted_at TEXT NOT NULL);
CREATE TABLE thread_terminal_stream_ledger (
  execution_generation_id TEXT NOT NULL, stream_generation_id TEXT NOT NULL, scope_key TEXT NOT NULL,
  root_id TEXT NOT NULL, committed_high_water_byte INTEGER NOT NULL, commit_seq INTEGER NOT NULL,
  committed_at TEXT NOT NULL, PRIMARY KEY (execution_generation_id, stream_generation_id)
);
CREATE TABLE checkpoint_revert_operations (operation_key TEXT PRIMARY KEY, outcome TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE runtime_persistence_epoch (id INTEGER PRIMARY KEY, epoch INTEGER NOT NULL, armed INTEGER NOT NULL, armed_at TEXT);
CREATE TABLE thread_runtime_gaps (thread_id TEXT NOT NULL, reason TEXT NOT NULL, refused_events INTEGER NOT NULL, refused_bytes INTEGER NOT NULL, epoch INTEGER NOT NULL, created_at TEXT NOT NULL, episode_id TEXT NOT NULL);
CREATE TABLE thread_runtime_epoch_touches (thread_id TEXT NOT NULL, epoch INTEGER NOT NULL, touched_at TEXT NOT NULL);
CREATE TABLE thread_runtime_gap_notices (thread_id TEXT PRIMARY KEY, acknowledged_token TEXT NOT NULL, source TEXT NOT NULL, reason TEXT NOT NULL, refused_events INTEGER NOT NULL, refused_bytes INTEGER NOT NULL, acknowledged_count INTEGER NOT NULL, first_acknowledged_at TEXT NOT NULL, last_acknowledged_at TEXT NOT NULL);
CREATE TABLE runtime_inline_image_blobs (blob_hash TEXT PRIMARY KEY, encoding TEXT NOT NULL, header TEXT, mime TEXT, raw_bytes INTEGER NOT NULL, inline_utf8_bytes INTEGER NOT NULL, width INTEGER, height INTEGER);
CREATE TABLE thread_runtime_item_image_refs (thread_id TEXT NOT NULL, item_id TEXT NOT NULL, path_json TEXT NOT NULL, blob_hash TEXT NOT NULL);
CREATE TABLE thread_runtime_item_payload_origins (thread_id TEXT NOT NULL, item_id TEXT NOT NULL, format_owner_key TEXT NOT NULL, origin_format_version INTEGER NOT NULL);
CREATE TABLE thread_runtime_item_stream_heads (head_id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, item_id TEXT NOT NULL, stream_key TEXT NOT NULL);
CREATE TABLE thread_runtime_item_stream_head_blocks (head_id INTEGER NOT NULL, seq INTEGER NOT NULL, chars INTEGER NOT NULL, data BLOB NOT NULL);
CREATE TABLE thread_terminal_scrollback_chunks (thread_id TEXT NOT NULL, seq INTEGER NOT NULL, chars INTEGER NOT NULL, data BLOB NOT NULL);
CREATE TABLE thread_workspace_grant_operations (thread_id TEXT NOT NULL, operation_token TEXT NOT NULL, expected_revision INTEGER NOT NULL, owner_json TEXT NOT NULL, candidate_json TEXT NOT NULL, state TEXT NOT NULL);
"#;

struct Fixture {
    dir: TempDir,
}

impl Fixture {
    fn new(schema_version: i64) -> Self {
        let fixture = Self {
            dir: TempDir::new().unwrap(),
        };
        let db = Connection::open(fixture.database()).unwrap();
        db.execute_batch(SCHEMA).unwrap();
        db.execute(
            "INSERT INTO app_state (key, value) VALUES ('schema_version', ?1)",
            params![schema_version.to_string()],
        )
        .unwrap();
        db.close().unwrap();
        fixture
    }

    fn database(&self) -> PathBuf {
        self.dir.path().join("state.sqlite")
    }

    fn fence(&self) -> PathBuf {
        self.dir.path().join("state.host-data.sqlite")
    }

    fn options(&self, schema_version: i64) -> ProbeOptions {
        ProbeOptions {
            database: self.database(),
            fence: self.fence(),
            expected_schema_version: schema_version,
            expected_registry_digest: PINNED_REGISTRY_DIGEST.to_owned(),
        }
    }
}

fn digest(path: &Path) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(fs::read(path).unwrap());
    format!("{:x}", hasher.finalize())
}

#[test]
fn registry_text_and_digest_are_pinned() {
    assert_eq!(REGISTRY_MIGRATIONS.len(), 81);
    assert_eq!(registry_digest(), PINNED_REGISTRY_DIGEST);
    let text = registry_text();
    assert!(text.starts_with(
        "poracode-database-registry/v1\nformatVersion\t1\nbaseDdlSha256\t978587803f0d615678ed5448c72585e7f74fa9d13e9f49f76e8ec1100fee0ffe\nlatestSchemaVersion\t84\nmigrations\t81\n"
    ));
}

#[test]
fn accepts_a_complete_v84_copy_without_mutating_it() {
    let fixture = Fixture::new(84);
    let before = digest(&fixture.database());
    let report = run_probe(&fixture.options(84)).unwrap();
    assert_eq!(report.schema_version, 84);
    assert_eq!(report.registry_digest, PINNED_REGISTRY_DIGEST);
    assert_eq!(report.quick_check, "ok");
    assert_eq!(digest(&fixture.database()), before);
    for suffix in ["-wal", "-shm", "-journal"] {
        assert!(!PathBuf::from(format!("{}{suffix}", fixture.database().display())).exists());
    }
}

#[test]
fn refuses_future_schema_before_object_validation() {
    let fixture = Fixture::new(85);
    let error = run_probe(&fixture.options(84)).unwrap_err();
    assert_eq!(error.code, ProbeCode::FutureSchema);
}

#[test]
fn refuses_older_schema() {
    for version in [42, 83] {
        let fixture = Fixture::new(version);
        let error = run_probe(&fixture.options(84)).unwrap_err();
        assert_eq!(error.code, ProbeCode::SchemaVersionMismatch);
    }
}

#[test]
fn refuses_missing_required_object() {
    let fixture = Fixture::new(84);
    Connection::open(fixture.database())
        .unwrap()
        .execute_batch("DROP TABLE memory_tombstones")
        .unwrap();
    let error = run_probe(&fixture.options(84)).unwrap_err();
    assert_eq!(error.code, ProbeCode::RequiredObjectMissing);
}

#[test]
fn refuses_registry_digest_mismatch() {
    let fixture = Fixture::new(84);
    let mut options = fixture.options(84);
    options.expected_registry_digest = "0".repeat(64);
    let error = run_probe(&options).unwrap_err();
    assert_eq!(error.code, ProbeCode::RegistryDigestMismatch);
}

#[test]
fn refuses_when_another_owner_holds_the_fence() {
    let fixture = Fixture::new(84);
    let fence = Connection::open(fixture.fence()).unwrap();
    fence.execute_batch("BEGIN EXCLUSIVE").unwrap();
    let error = run_probe(&fixture.options(84)).unwrap_err();
    assert_eq!(error.code, ProbeCode::FenceHeld);
}

#[test]
fn refuses_a_database_that_sits_in_an_owned_host_root() {
    let fixture = Fixture::new(84);
    std::fs::write(fixture.dir.path().join("host-root.json"), "{}\n").unwrap();
    let error = run_probe(&fixture.options(84)).unwrap_err();
    assert_eq!(error.code, ProbeCode::CopyRequired);
}

#[test]
fn refuses_a_fence_that_sits_in_an_owned_host_root() {
    let fixture = Fixture::new(84);
    let host_root = TempDir::new().unwrap();
    std::fs::write(host_root.path().join("host-root.json"), "{}\n").unwrap();
    let mut options = fixture.options(84);
    options.fence = host_root.path().join("state.host-data.sqlite");
    let error = run_probe(&options).unwrap_err();
    assert_eq!(error.code, ProbeCode::CopyRequired);
    assert!(!options.fence.exists());
}

#[test]
fn refuses_bad_header() {
    let fixture = Fixture::new(84);
    let mut bytes = fs::read(fixture.database()).unwrap();
    bytes[0] = b'X';
    fs::write(fixture.database(), bytes).unwrap();
    let error = run_probe(&fixture.options(84)).unwrap_err();
    assert_eq!(error.code, ProbeCode::HeaderInvalid);
}
