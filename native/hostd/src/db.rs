//! Embedded `state.sqlite` access for `poracode-hostd`.
//!
//! The host database is owned in-process: the connection is opened and
//! migrated through `poracode-hostdb-writer` (`migrations::open_and_migrate`),
//! writes dispatch through the writer's `execute_op`, and reads run directly
//! against the migrated schema. One `Mutex<Connection>` serializes the single
//! embedded connection (SQLite itself is the lock); [`EmbeddedDb::clean_shutdown`]
//! TRUNCATE-checkpoints the WAL — deliberately keeping WAL mode, since SQLite
//! removes the sidecars itself on the true last close — before the owner lease
//! is released, mirroring the standalone writer's clean close.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::{Connection, OptionalExtension};
use serde_json::{Map, Value, json};

use poracode_hostdb_writer::migrations::transforms::sqlite_value_to_json;
use poracode_hostdb_writer::writer::{OpError, execute_op};

use crate::events::EventBus;

/// Default row cap applied to each conversation-search query. Bounded so a
/// broad term cannot materialize the whole database per request.
pub const SEARCH_LIMIT: usize = 50;
/// Estimated read payload threshold (256 KiB) above which SQLite page cache
/// and OS heap pages are trimmed after a read completes.
const LARGE_READ_SHRINK_THRESHOLD_BYTES: usize = 256 * 1024;

/// `app_state` key holding the merged shared-settings object.
pub const SETTINGS_KEY: &str = "shared-settings";
/// `app_state` key holding the shared-settings CAS version (decimal text).
/// Hidden from the settings map; surfaced as `version`/`settingsVersion`.
pub const SETTINGS_VERSION_KEY: &str = "shared-settings-version";
/// Prompt-index bounds, mirroring `PROMPT_INDEX_MAX_PROMPTS` /
/// `PROMPT_INDEX_TEXT_LENGTH` in `src/shared/ipc/schemas.ts` (chars here;
/// the wire schema allows twice this many UTF-16 units).
pub const PROMPT_INDEX_MAX_PROMPTS: usize = 2_000;
pub const PROMPT_INDEX_TEXT_LENGTH: usize = 300;

/// Why a shared-settings update was refused.
#[derive(Debug, Clone)]
pub enum SettingsUpdateError {
    /// The caller's expected version is stale.
    Conflict { current_version: i64 },
    /// The patch (or the write itself) was invalid.
    Invalid(String),
}

/// Outcome of a compare-and-set project-notes save.
#[derive(Debug, Clone)]
pub enum ProjectNotesSave {
    ProjectMissing,
    Conflict,
    Saved(Value),
}

/// Built-in project id reserved for the host's Home scope (`src/shared/homeScope.ts`).
pub const HOME_PROJECT_ID: &str = "__lightcode_home__";

/// Outcome of an in-process thread fork operation.
#[derive(Debug, Clone)]
pub enum ForkThreadError {
    AlreadyExists,
    SourceNotFound,
    ItemNotFound,
    Invalid(String),
    Db(String),
}

/// Outcome of an atomic `projects.mcp_servers` read-modify-write operation.
#[derive(Debug, Clone)]
pub enum ProjectMcpEditError<E> {
    NotFound,
    Database(String),
    Caller(E),
}

/// Outcome of a single-history-item lookup.
#[derive(Debug, Clone)]
pub enum SingleHistoryItem {
    ThreadMissing,
    ItemMissing,
    Found(Value),
}

/// Row data needed by `acknowledge_runtime_gap`.
#[derive(Debug, Clone)]
pub struct RuntimeGapAckInputs {
    pub episode_id: String,
    pub reason: String,
    pub refused_events: i64,
    pub refused_bytes: i64,
    pub current_epoch: i64,
}

/// The embedded host database: one migrated SQLite connection behind a mutex.
pub struct EmbeddedDb {
    conn: Mutex<Connection>,
    profile: Mutex<poracode_hostdb_writer::reader::profile::Rollups>,
}

impl EmbeddedDb {
    /// Open (creating if needed) and migrate the database at `path`.
    pub fn open(path: &Path) -> Result<Self, String> {
        let conn = poracode_hostdb_writer::migrations::open_and_migrate(path)?;
        let _ = conn.busy_timeout(std::time::Duration::from_millis(5000));
        Ok(EmbeddedDb {
            conn: Mutex::new(conn),
            profile: Mutex::default(),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Current `app_state.schema_version` (0 when unreadable).
    pub fn schema_version(&self) -> i64 {
        let conn = self.lock();
        schema_version_locked(&conn)
    }

    /// Arm the singleton `runtime_persistence_epoch` row on startup, advancing
    /// the epoch counter so live hosts and E2E gates observe `armed = 1`.
    pub fn arm_runtime_persistence_epoch(&self) -> Result<i64, String> {
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;
        let conn = self.lock();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let epoch: i64 = tx
            .query_row(
                "INSERT INTO runtime_persistence_epoch(id, epoch, armed, armed_at) \
                 VALUES (1, 1, 1, ?1) \
                 ON CONFLICT(id) DO UPDATE SET \
                 epoch = epoch + 1, armed = 1, armed_at = excluded.armed_at \
                 RETURNING epoch",
                [now_ms],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(epoch)
    }

    /// Dispatch one writer op (the same surface the standalone
    /// `poracode-hostdb-writer` process exposes) against the embedded
    /// connection.
    pub fn execute_op(&self, op: &str, params: &Value) -> Result<Value, OpError> {
        let conn = self.lock();
        if matches!(op, "read_profile_core_rollup" | "read_profile_token_rollup") {
            return self
                .profile
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .read(&conn, op, params);
        }
        execute_op(&conn, op, params)
    }

    /// Clean shutdown: TRUNCATE-checkpoint the WAL so the next open sees a
    /// quiescent file. WAL mode is deliberately kept (see `migrations::
    /// clean_shutdown`); SQLite removes the sidecars on the true last close.
    pub fn clean_shutdown(&self) {
        let conn = self.lock();
        poracode_hostdb_writer::migrations::clean_shutdown(&conn);
    }

    /// Whether a thread row exists (history endpoints 404 without one).
    pub fn thread_exists(&self, thread_id: &str) -> bool {
        let conn = self.lock();
        conn.query_row("SELECT 1 FROM threads WHERE id = ?", [thread_id], |row| {
            row.get::<_, i64>(0)
        })
        .is_ok()
    }

    /// All projects, in catalog order, with camelCase aliases and a
    /// structured `location` object added to the raw columns.
    pub fn projects(&self) -> Result<Value, String> {
        let conn = self.lock();
        projects_locked(&conn)
    }

    /// Canonical filesystem paths of every registered project.
    ///
    /// The skills endpoint authorizes an explicit `?root=` against these: only
    /// the host's `<base_dir>/skills` tree and a registered project's own tree
    /// are scannable. A stored path that no longer resolves cannot match a
    /// canonicalized request root, so it is skipped.
    pub fn canonical_project_paths(&self) -> Result<Vec<PathBuf>, String> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT location_path FROM projects \
                 WHERE location_path IS NOT NULL AND location_path <> ''",
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?;
        let mut paths = Vec::new();
        for row in rows {
            let raw = row.map_err(|error| error.to_string())?;
            let path = Path::new(&raw);
            if !path.is_absolute() {
                continue;
            }
            if let Ok(path) = std::fs::canonicalize(path) {
                paths.push(path);
            }
        }
        Ok(paths)
    }

    /// Threads in catalog order, optionally narrowed to one project.
    pub fn threads(&self, project_id: Option<&str>) -> Result<Value, String> {
        let conn = self.lock();
        threads_locked(&conn, project_id)
    }

    /// Combined snapshot: `{ projects, threads, schemaVersion }`. One mutex
    /// acquisition keeps the three reads on one consistent snapshot even
    /// while another thread dispatches `execute_op`.
    pub fn snapshot(&self) -> Result<Value, String> {
        let conn = self.lock();
        let projects = projects_locked(&conn)?;
        let threads = threads_locked(&conn, None)?;
        Ok(json!({
            "projects": projects,
            "threads": threads,
            "schemaVersion": schema_version_locked(&conn),
        }))
    }

    /// Runtime items for one thread (`thread_runtime_items`, position order).
    /// `None` when the thread row is absent (the endpoint answers 404).
    pub fn thread_items(&self, thread_id: &str) -> Result<Option<Value>, String> {
        let conn = self.lock();
        if thread_row_locked(&conn, thread_id)?.is_none() {
            return Ok(None);
        }
        let (rows, bytes) = thread_items_locked(&conn, thread_id)?;
        shrink_sqlite_memory_locked(&conn, bytes);
        drop(conn);
        trim_allocator_after_large_read(bytes);
        Ok(Some(json!({ "threadId": thread_id, "items": rows })))
    }

    /// Completed turns for one thread (`thread_completed_turns`, index order).
    /// `None` when the thread row is absent (the endpoint answers 404).
    pub fn thread_turns(&self, thread_id: &str) -> Result<Option<Value>, String> {
        let conn = self.lock();
        if thread_row_locked(&conn, thread_id)?.is_none() {
            return Ok(None);
        }
        let (rows, bytes) = thread_turns_locked(&conn, thread_id)?;
        shrink_sqlite_memory_locked(&conn, bytes);
        drop(conn);
        let turns_copy = rows.clone();
        trim_allocator_after_large_read(bytes);
        Ok(Some(json!({
            "threadId": thread_id,
            "turns": turns_copy,
            "completedTurns": rows,
        })))
    }

    /// Full thread history: the thread row plus its runtime items and
    /// completed turns, all from one locked snapshot. `None` when the thread
    /// row is absent (the endpoint answers 404).
    pub fn thread_history(&self, thread_id: &str) -> Result<Option<Value>, String> {
        let conn = self.lock();
        let Some(thread) = thread_row_locked(&conn, thread_id)? else {
            return Ok(None);
        };
        let (items, item_bytes) = thread_items_locked(&conn, thread_id)?;
        let (turns, turn_bytes) = thread_turns_locked(&conn, thread_id)?;
        let total_bytes = item_bytes.saturating_add(turn_bytes);
        shrink_sqlite_memory_locked(&conn, total_bytes);
        drop(conn);
        let turns_copy = turns.clone();
        trim_allocator_after_large_read(total_bytes);
        Ok(Some(json!({
            "threadId": thread_id,
            "thread": thread,
            "items": items,
            "turns": turns_copy,
            "completedTurns": turns,
        })))
    }

    /// Read current unacknowledged gap descriptor and acknowledged notice for a
    /// thread from `thread_runtime_gaps` / `thread_runtime_gap_notices`, along
    /// with raw ack inputs (`episode_id`, `reason`, `refused_events`,
    /// `refused_bytes`, `current_epoch`).
    pub fn read_runtime_gap_and_notice(
        &self,
        thread_id: &str,
    ) -> Result<(Option<Value>, Option<Value>), String> {
        let conn = self.lock();
        let current_epoch: i64 = conn
            .query_row(
                "SELECT epoch FROM runtime_persistence_epoch WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("sqlite error: {e}"))?
            .unwrap_or(0);
        let gap_row: Option<(Option<String>, String, i64, i64, i64, i64)> = conn
            .query_row(
                "SELECT episode_id, reason, refused_events, refused_bytes, epoch, created_at \
                 FROM thread_runtime_gaps WHERE thread_id = ?",
                [thread_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| format!("sqlite error: {e}"))?;
        let gap = gap_row.map(
            |(episode_id, reason, refused_events, refused_bytes, epoch, created_at)| {
                let is_exact = episode_id.is_some() && epoch == current_epoch;
                let token = match episode_id {
                    Some(ep) => format!("gap2:e{ep}"),
                    None => format!("gap2:s{epoch}"),
                };
                json!({
                    "token": token,
                    "source": if is_exact { "exact" } else { "suspect" },
                    "reason": reason,
                    "refusedEvents": refused_events,
                    "refusedBytes": refused_bytes,
                    "createdAt": created_at,
                })
            },
        );
        let notice_row: Option<(String, String, i64, i64, i64, i64, i64)> = conn
            .query_row(
                "SELECT source, reason, refused_events, refused_bytes, acknowledged_count, \
                        first_acknowledged_at, last_acknowledged_at \
                 FROM thread_runtime_gap_notices WHERE thread_id = ?",
                [thread_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| format!("sqlite error: {e}"))?;
        let notice = notice_row.map(
            |(source, reason, refused_events, refused_bytes, ack_count, first_at, last_at)| {
                json!({
                    "kind": "history-incomplete",
                    "source": source,
                    "reason": reason,
                    "refusedEvents": refused_events,
                    "refusedBytes": refused_bytes,
                    "acknowledgedCount": ack_count,
                    "firstAcknowledgedAt": first_at,
                    "lastAcknowledgedAt": last_at,
                })
            },
        );
        Ok((gap, notice))
    }

    /// Read raw parameters needed by `acknowledge_runtime_gap` when matching the
    /// open gap row in `thread_runtime_gaps`. Arms `runtime_persistence_epoch`
    /// if currently unarmed so durable acknowledgement can succeed.
    pub fn read_runtime_gap_ack_inputs(
        &self,
        thread_id: &str,
    ) -> Result<Option<RuntimeGapAckInputs>, String> {
        let conn = self.lock();
        let row: Option<(Option<String>, String, i64, i64, i64)> = conn
            .query_row(
                "SELECT episode_id, reason, refused_events, refused_bytes, epoch \
                 FROM thread_runtime_gaps WHERE thread_id = ?",
                [thread_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| format!("sqlite error: {e}"))?;
        let Some((Some(episode_id), reason, refused_events, refused_bytes, gap_epoch)) = row else {
            return Ok(None);
        };
        let (mut current_epoch, armed): (i64, i64) = conn
            .query_row(
                "SELECT epoch, armed FROM runtime_persistence_epoch WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| format!("sqlite error: {e}"))?
            .unwrap_or((0, 0));
        if armed == 0 {
            let next_epoch = current_epoch.max(gap_epoch).max(1);
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| i64::try_from(d.as_millis()).unwrap_or(0))
                .unwrap_or(0);
            let _ = conn.execute(
                "UPDATE runtime_persistence_epoch SET epoch = ?, armed = 1, armed_at = ? WHERE id = 1",
                rusqlite::params![next_epoch, now_ms],
            );
            current_epoch = next_epoch;
        }
        Ok(Some(RuntimeGapAckInputs {
            episode_id,
            reason,
            refused_events,
            refused_bytes,
            current_epoch,
        }))
    }

    /// Update `group_id` / `group_name` on one or more threads.
    pub fn set_thread_group(
        &self,
        thread_ids: &[String],
        group_id: Option<&str>,
        group_name: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.lock();
        for id in thread_ids {
            conn.execute(
                "UPDATE threads SET group_id = ?, group_name = ? WHERE id = ?",
                rusqlite::params![group_id, group_name, id],
            )
            .map_err(|e| format!("sqlite error: {e}"))?;
        }
        Ok(())
    }

    /// Update `worktree_path` / `worktree_branch` on one thread.
    pub fn set_thread_worktree(
        &self,
        thread_id: &str,
        worktree_path: Option<&str>,
        worktree_branch: Option<&str>,
    ) -> Result<bool, String> {
        let conn = self.lock();
        let affected = conn
            .execute(
                "UPDATE threads SET worktree_path = ?, worktree_branch = ? WHERE id = ?",
                rusqlite::params![worktree_path, worktree_branch, thread_id],
            )
            .map_err(|e| format!("sqlite error: {e}"))?;
        Ok(affected > 0)
    }

    /// Return `(id, worktree_branch)` for every thread linked to `(project_id, worktree_path)`.
    pub fn worktree_group_threads(
        &self,
        project_id: &str,
        worktree_path: &str,
    ) -> Result<Vec<(String, Option<String>)>, String> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare("SELECT id, worktree_branch FROM threads WHERE project_id = ? AND worktree_path = ?")
            .map_err(|e| format!("sqlite error: {e}"))?;
        let rows = stmt
            .query_map(rusqlite::params![project_id, worktree_path], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })
            .map_err(|e| format!("sqlite error: {e}"))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| format!("sqlite error: {e}"))?);
        }
        Ok(out)
    }

    /// Return `(project_id, worktree_path, worktree_branch)` for one thread if present.
    #[allow(clippy::type_complexity)]
    pub fn thread_worktree_info(
        &self,
        thread_id: &str,
    ) -> Result<Option<(String, Option<String>, Option<String>)>, String> {
        let conn = self.lock();
        conn.query_row(
            "SELECT project_id, worktree_path, worktree_branch FROM threads WHERE id = ?",
            [thread_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("sqlite error: {e}"))
    }

    /// Sync optional metadata fields (`presentationMode`, `threadStatusSource`, `groupId`, etc.)
    /// onto a thread row created by an external supervisor fixture.
    pub fn sync_created_thread_fields(&self, thread_id: &str, body: &Value) -> Result<(), String> {
        let conn = self.lock();
        let mode = body
            .get("presentationMode")
            .and_then(Value::as_str)
            .unwrap_or("terminal");
        let status_source = if mode != "terminal" {
            Some("server")
        } else {
            None
        };
        let forked_from_json: Option<String> = match body.get("forkedFrom") {
            Some(Value::String(text)) => Some(text.clone()),
            Some(other) if !other.is_null() => serde_json::to_string(other).ok(),
            _ => None,
        };
        conn.execute(
            "UPDATE threads SET presentation_mode = ?, \
             thread_status_source = COALESCE(?, thread_status_source), \
             group_id = COALESCE(?, group_id), \
             group_name = COALESCE(?, group_name), \
             parent_thread_id = COALESCE(?, parent_thread_id), \
             forked_from = COALESCE(?, forked_from) \
             WHERE id = ?",
            rusqlite::params![
                mode,
                status_source,
                body.get("groupId").and_then(Value::as_str),
                body.get("groupName").and_then(Value::as_str),
                body.get("parentThreadId").and_then(Value::as_str),
                forked_from_json,
                thread_id,
            ],
        )
        .map_err(|e| format!("sqlite error: {e}"))?;
        Ok(())
    }

    /// Thread-scoped stamp combining rowid and history revision (`rowid:inc.rev`),
    /// changing whenever durable history mutates or the thread row is recreated.
    pub fn thread_history_replay_stamp(&self, thread_id: &str) -> Result<Option<String>, String> {
        let conn = self.lock();
        conn.query_row(
            "SELECT CAST(t.rowid AS TEXT) || ':' || COALESCE(r.incarnation || '.' || r.revision, '') \
             FROM threads t LEFT JOIN thread_history_revisions r ON r.thread_id = t.id WHERE t.id = ?",
            [thread_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| format!("sqlite error: {e}"))
    }

    /// Read thread row, completed turns slice (`idx` descending -> returns ascending turns + `more` + `oldestIdx`), and contextUsage for bounded history replay.
    pub fn thread_history_resume_data(
        &self,
        thread_id: &str,
        completed_turns_limit: i64,
    ) -> Result<Option<Value>, String> {
        let conn = self.lock();
        let thread = execute_op(&conn, "read_thread", &json!({ "id": thread_id }))
            .map_err(|error| error.message)?;
        if thread.is_null() {
            return Ok(None);
        }
        let limit = completed_turns_limit.clamp(1, 500);
        let mut stmt = conn
            .prepare(
                "SELECT idx, started_at, ended_at, anchor_item_id \
                 FROM thread_completed_turns WHERE thread_id = ? \
                 ORDER BY idx DESC LIMIT ?",
            )
            .map_err(|e| format!("sqlite error: {e}"))?;
        let mut desc_rows: Vec<(i64, String, String, Option<String>)> = Vec::new();
        let mapped = stmt
            .query_map(rusqlite::params![thread_id, limit + 1], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    row.get::<_, Option<String>>(3)?,
                ))
            })
            .map_err(|e| format!("sqlite error: {e}"))?;
        for r in mapped {
            desc_rows.push(r.map_err(|e| format!("sqlite error: {e}"))?);
        }
        let more = i64::try_from(desc_rows.len()).unwrap_or(0) > limit;
        desc_rows.truncate(usize::try_from(limit).unwrap_or(500));
        let oldest_idx = desc_rows.last().map(|r| r.0);
        let turns: Vec<Value> = desc_rows
            .into_iter()
            .rev()
            .map(|(_, started_at, ended_at, anchor_item_id)| {
                json!({
                    "startedAt": started_at,
                    "endedAt": ended_at,
                    "anchorItemId": anchor_item_id,
                })
            })
            .collect();
        let context_usage = execute_op(
            &conn,
            "read_context_usage",
            &json!({ "threadId": thread_id }),
        )
        .unwrap_or(Value::Null);
        Ok(Some(json!({
            "thread": thread,
            "turns": turns,
            "more": more,
            "oldestIdx": oldest_idx,
            "contextUsage": context_usage,
        })))
    }

    /// Persist a supervisor `thread-state` event into the durable `threads` row.
    pub fn persist_thread_state_event(&self, event: &Value) -> Result<bool, String> {
        let Some(thread_id) = event.get("threadId").and_then(Value::as_str) else {
            return Ok(false);
        };
        let Some(status) = event.get("status").and_then(Value::as_str) else {
            return Ok(false);
        };
        let Some(attention) = event.get("attention").and_then(Value::as_str) else {
            return Ok(false);
        };
        let conn = self.lock();
        struct ExistingThreadStateRow {
            agent_kind: String,
            status: String,
            updated_at: String,
            can_resume: i64,
            config: String,
            session_ref: Option<String>,
            status_source: Option<String>,
            error_message: Option<String>,
            active_turn_started_at: Option<String>,
            last_turn_started_at: Option<String>,
            last_turn_ended_at: Option<String>,
        }
        let existing = conn
            .query_row(
                "SELECT agent_kind, status, updated_at, can_resume_with_config, config, session_ref, \
                 thread_status_source, error_message, active_turn_started_at, last_turn_started_at, last_turn_ended_at \
                 FROM threads WHERE id = ?",
                [thread_id],
                |row| {
                    Ok(ExistingThreadStateRow {
                        agent_kind: row.get(0)?,
                        status: row.get(1)?,
                        updated_at: row.get(2)?,
                        can_resume: row.get(3)?,
                        config: row.get(4)?,
                        session_ref: row.get(5)?,
                        status_source: row.get(6)?,
                        error_message: row.get(7)?,
                        active_turn_started_at: row.get(8)?,
                        last_turn_started_at: row.get(9)?,
                        last_turn_ended_at: row.get(10)?,
                    })
                },
            )
            .optional()
            .map_err(|e| format!("sqlite error: {e}"))?;
        let Some(ExistingThreadStateRow {
            agent_kind: existing_agent,
            status: existing_status,
            updated_at: existing_updated_at,
            can_resume: existing_resume,
            config: existing_config,
            session_ref: existing_session_ref,
            status_source: existing_source,
            error_message: existing_error,
            active_turn_started_at: existing_active_start,
            last_turn_started_at: existing_last_start,
            last_turn_ended_at: existing_last_end,
        }) = existing
        else {
            return Ok(false);
        };
        if let Some(event_agent) = event.get("agentKind").and_then(Value::as_str)
            && event_agent != existing_agent
        {
            return Ok(false);
        }
        let now = poracode_hostdb_writer::writer::now_iso();
        let next_updated_at = match event.get("updatedAt").and_then(Value::as_str) {
            Some(ts) if ts > existing_updated_at.as_str() => ts.to_owned(),
            _ if status == "working"
                && existing_status != "working"
                && now.as_str() > existing_updated_at.as_str() =>
            {
                now.clone()
            }
            _ => existing_updated_at,
        };
        let next_resume = match event.get("canResumeWithConfig").and_then(Value::as_bool) {
            Some(true) => 1i64,
            Some(false) => 0i64,
            None => existing_resume,
        };
        let next_config = match event.get("config").filter(|v| v.is_object()) {
            Some(cfg) => serde_json::to_string(cfg).unwrap_or(existing_config),
            None => existing_config,
        };
        let next_session_ref = match event.get("sessionRef").filter(|v| v.is_object()) {
            Some(sr) => Some(serde_json::to_string(sr).unwrap_or_default()),
            None => existing_session_ref,
        };
        let next_source = match event.get("threadStatusSource") {
            Some(Value::String(s)) => Some(s.clone()),
            Some(Value::Null) => None,
            _ => existing_source,
        };
        let next_error = match event.get("errorMessage") {
            Some(Value::String(s)) => Some(s.clone()),
            Some(Value::Null) => None,
            _ if status != "error" => None,
            _ => existing_error,
        };
        let is_active = matches!(status, "launching" | "working");
        let (next_active_start, next_last_start, next_last_end) = if is_active {
            if existing_active_start.is_none() {
                (Some(now.clone()), Some(now.clone()), existing_last_end)
            } else {
                (
                    existing_active_start,
                    existing_last_start,
                    existing_last_end,
                )
            }
        } else if existing_active_start.is_some() {
            (None, existing_last_start, Some(now.clone()))
        } else {
            (
                existing_active_start,
                existing_last_start,
                existing_last_end,
            )
        };
        conn.execute(
            "UPDATE threads SET status = ?, attention = ?, can_resume_with_config = ?, updated_at = ?, \
             config = ?, session_ref = ?, thread_status_source = ?, error_message = ?, \
             active_turn_started_at = ?, last_turn_started_at = ?, last_turn_ended_at = ? \
             WHERE id = ?",
            rusqlite::params![
                status,
                attention,
                next_resume,
                next_updated_at,
                next_config,
                next_session_ref,
                next_source,
                next_error,
                next_active_start,
                next_last_start,
                next_last_end,
                thread_id,
            ],
        )
        .map_err(|e| format!("sqlite error: {e}"))?;
        Ok(true)
    }

    /// Shared settings read from `app_state`: every key maps to its parsed
    /// JSON value when the stored text parses, else the raw string. The
    /// internal settings-version CAS key is hidden from the map and reported
    /// as the top-level `version`/`settingsVersion` fields instead.
    pub fn settings(&self) -> Result<Value, String> {
        let conn = self.lock();
        let rows = query_rows(
            &conn,
            "SELECT key, value FROM app_state ORDER BY key ASC",
            &[],
        )?;
        let mut settings = Map::new();
        let mut version: i64 = 0;
        for row in rows {
            let Some(key) = row.get("key").and_then(Value::as_str).map(str::to_owned) else {
                continue;
            };
            let value = match row.get("value") {
                Some(Value::String(text)) => serde_json::from_str::<Value>(text)
                    .unwrap_or_else(|_| Value::String(text.clone())),
                Some(other) => other.clone(),
                None => Value::Null,
            };
            if key == SETTINGS_VERSION_KEY {
                if let Value::String(text) = &value {
                    version = text.trim().parse().unwrap_or(0);
                } else if let Value::Number(number) = &value {
                    version = number.as_i64().unwrap_or(0);
                }
                continue;
            }
            settings.insert(key, value);
        }
        let app_state = settings.clone();
        if let Some(shared) = app_state.get(SETTINGS_KEY).and_then(Value::as_object) {
            for (k, v) in shared {
                if k != SETTINGS_KEY && k != SETTINGS_VERSION_KEY {
                    settings.entry(k.clone()).or_insert_with(|| v.clone());
                }
            }
        }
        Ok(json!({
            "settings": Value::Object(settings),
            "appState": Value::Object(app_state),
            "version": version,
            "settingsVersion": version,
            "schemaVersion": poracode_hostdb_writer::migrations::read_stored_schema_version(&conn),
        }))
    }

    /// Current shared-settings CAS version (0 when never written via PUT).
    pub fn settings_version(&self) -> i64 {
        let conn = self.lock();
        settings_version_locked(&conn)
    }

    /// Merge a settings patch into `shared-settings` under an optional
    /// expected-version CAS check, persisting through the writer's
    /// `set_state` op on the locked connection. The `settings-updated`
    /// event is published to `events` while the connection lock is still
    /// held, so concurrent writers can never publish out of commit order.
    /// Returns the merged settings object and the new version on success.
    pub fn update_shared_settings(
        &self,
        patch: &Value,
        expected_version: Option<i64>,
        events: &EventBus,
    ) -> Result<(Value, i64), SettingsUpdateError> {
        let Some(patch_map) = patch.as_object() else {
            return Err(SettingsUpdateError::Invalid(
                "settings patch must be a JSON object".to_owned(),
            ));
        };
        let conn = self.lock();
        let current_version = settings_version_locked(&conn);
        if let Some(expected) = expected_version
            && expected != current_version
        {
            return Err(SettingsUpdateError::Conflict { current_version });
        }
        let mut merged = settings_object_locked(&conn);
        for (key, value) in patch_map {
            merged.insert(key.clone(), value.clone());
        }
        let merged_value = Value::Object(merged);
        let new_version = current_version + 1;
        execute_op(
            &conn,
            "set_state",
            &json!({
                "key": SETTINGS_KEY,
                "value": merged_value.to_string(),
            }),
        )
        .map_err(|error| SettingsUpdateError::Invalid(error.message))?;
        execute_op(
            &conn,
            "set_state",
            &json!({
                "key": SETTINGS_VERSION_KEY,
                "value": new_version.to_string(),
            }),
        )
        .map_err(|error| SettingsUpdateError::Invalid(error.message))?;
        // Publish under the connection lock: the event seq order is the
        // commit order even when two PUTs race.
        events.publish(json!({
            "type": "settings-updated",
            "kind": "settings-updated",
            "version": new_version,
            "settings": merged_value.clone(),
        }));
        Ok((merged_value, new_version))
    }

    /// Compare-and-set project notes under one lock acquisition: read the
    /// current revision, check the caller's base revision (when supplied),
    /// dispatch the writer's `compare_and_set_project_notes` op, and publish
    /// `project-notes-updated` — all before releasing the lock, so the
    /// published event order is the commit order. `caller_base: None` is
    /// last-writer-wins against the just-read revision.
    pub fn compare_and_set_project_notes(
        &self,
        project_id: &str,
        caller_base: Option<Value>,
        replacement: &Value,
        updated_at: &str,
        events: &EventBus,
    ) -> Result<ProjectNotesSave, String> {
        let conn = self.lock();
        if !project_row_exists_locked(&conn, project_id)? {
            return Ok(ProjectNotesSave::ProjectMissing);
        }
        let current = project_notes_locked(&conn, project_id)?;
        let current_revision = current.get("revision").cloned().unwrap_or(Value::Null);
        if let Some(base) = &caller_base
            && *base != current_revision
        {
            return Ok(ProjectNotesSave::Conflict);
        }
        let effective_base = caller_base.unwrap_or_else(|| current_revision.clone());
        let saved = execute_op(
            &conn,
            "compare_and_set_project_notes",
            &json!({
                "projectId": project_id,
                "baseRevision": effective_base,
                "replacement": replacement,
                "updatedAt": updated_at,
            }),
        )
        .map_err(|error| error.message)?;
        if saved.get("status").and_then(Value::as_str) == Some("conflict") {
            return Ok(ProjectNotesSave::Conflict);
        }
        let notes = saved.get("notes").cloned().unwrap_or(Value::Null);
        events.publish(json!({
            "type": "project-notes-updated",
            "kind": "project-notes-updated",
            "projectId": project_id,
            "notes": notes.clone(),
        }));
        Ok(ProjectNotesSave::Saved(notes))
    }

    /// Save project notes through the writer's legacy `set_project_notes` op
    /// under the same lock as the event publish. This is the one-shot save
    /// path; the writer refuses only when a previously saved row already
    /// carries a revision (a guarded write) and differs.
    pub fn set_project_notes(
        &self,
        project_id: &str,
        replacement: &Value,
        updated_at: &str,
        events: &EventBus,
    ) -> Result<ProjectNotesSave, String> {
        let conn = self.lock();
        if !project_row_exists_locked(&conn, project_id)? {
            return Ok(ProjectNotesSave::ProjectMissing);
        }
        let result = execute_op(
            &conn,
            "set_project_notes",
            &json!({
                "notes": {
                    "projectId": project_id,
                    "doc": replacement.get("doc").cloned().unwrap_or(Value::Null),
                    "todos": replacement.get("todos").cloned().unwrap_or_else(|| json!([])),
                    "updatedAt": updated_at,
                }
            }),
        );
        match result {
            Ok(_) => {}
            Err(error) if error.code == "project_notes_conflict" => {
                return Ok(ProjectNotesSave::Conflict);
            }
            Err(error) => return Err(error.message),
        }
        let notes = project_notes_locked(&conn, project_id)?;
        events.publish(json!({
            "type": "project-notes-updated",
            "kind": "project-notes-updated",
            "projectId": project_id,
            "notes": notes.clone(),
        }));
        Ok(ProjectNotesSave::Saved(notes))
    }

    /// Upsert one scheduled task through the writer's `upsert_schedule` op,
    /// then publish `schedule-upserted` with the stored row under the same
    /// lock (commit order = event order).
    pub fn upsert_schedule(&self, task: &Value, events: &EventBus) -> Result<Value, String> {
        let schedule_id = task
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| "schedule id must be a non-empty string".to_owned())?;
        let conn = self.lock();
        execute_op(&conn, "upsert_schedule", &json!({ "task": task }))
            .map_err(|error| error.message)?;
        let schedule = schedule_row_locked(&conn, schedule_id);
        events.publish(json!({
            "type": "schedule-upserted",
            "kind": "schedule-upserted",
            "schedule": schedule,
        }));
        Ok(schedule)
    }

    /// Delete one scheduled task and publish `schedule-deleted` when a row was
    /// actually removed. Returns whether the task existed.
    pub fn delete_schedule(&self, schedule_id: &str, events: &EventBus) -> Result<bool, String> {
        let conn = self.lock();
        let existed = schedule_exists_locked(&conn, schedule_id)?;
        execute_op(&conn, "delete_schedule", &json!({ "id": schedule_id }))
            .map_err(|error| error.message)?;
        if existed {
            events.publish(json!({
                "type": "schedule-deleted",
                "kind": "schedule-deleted",
                "scheduleId": schedule_id,
            }));
        }
        Ok(existed)
    }

    /// Upsert one PR watch through the writer's `upsert_pr_watch` op, then
    /// publish `pr-watch-upserted` with the stored row.
    pub fn upsert_pr_watch(&self, watch: &Value, events: &EventBus) -> Result<Value, String> {
        let project_id = watch
            .get("projectId")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| "pr watch projectId must be a non-empty string".to_owned())?;
        let pr_number = watch
            .get("prNumber")
            .and_then(Value::as_i64)
            .filter(|number| *number > 0)
            .ok_or_else(|| "pr watch prNumber must be a positive integer".to_owned())?;
        let conn = self.lock();
        execute_op(&conn, "upsert_pr_watch", &json!({ "watch": watch }))
            .map_err(|error| error.message)?;
        let stored = pr_watch_row_locked(&conn, project_id, pr_number);
        events.publish(json!({
            "type": "pr-watch-upserted",
            "kind": "pr-watch-upserted",
            "watch": stored,
        }));
        Ok(stored)
    }

    /// Delete one PR watch and publish `pr-watch-deleted` when a row was
    /// actually removed. Returns whether the watch existed.
    pub fn delete_pr_watch(
        &self,
        project_id: &str,
        pr_number: i64,
        events: &EventBus,
    ) -> Result<bool, String> {
        if project_id.trim().is_empty() || pr_number <= 0 {
            return Err("pr watch requires a project id and a positive prNumber".to_owned());
        }
        let conn = self.lock();
        let existed = pr_watch_exists_locked(&conn, project_id, pr_number)?;
        execute_op(
            &conn,
            "delete_pr_watch",
            &json!({ "projectId": project_id, "prNumber": pr_number }),
        )
        .map_err(|error| error.message)?;
        if existed {
            events.publish(json!({
                "type": "pr-watch-deleted",
                "kind": "pr-watch-deleted",
                "projectId": project_id,
                "prNumber": pr_number,
            }));
        }
        Ok(existed)
    }

    /// Update `agent_kind` and `config` across every PR watch belonging to
    /// `project_id`, publishing `pr-watch-upserted` for each modified row.
    pub fn sync_pr_watch_agent(
        &self,
        project_id: &str,
        agent_kind: &str,
        config: &Value,
        events: &EventBus,
    ) -> Result<usize, String> {
        let project_id = project_id.trim();
        let agent_kind = agent_kind.trim();
        if project_id.is_empty() || agent_kind.is_empty() {
            return Err("pr watch agent sync requires projectId and agentKind".to_owned());
        }
        if !config.is_object() {
            return Err("pr watch agent sync config must be an object".to_owned());
        }
        let config_json = serde_json::to_string(config)
            .map_err(|error| format!("failed to serialize pr watch config: {error}"))?;
        let conn = self.lock();
        let changed = conn
            .execute(
                "UPDATE pr_watches SET agent_kind = ?1, config = ?2 WHERE project_id = ?3",
                rusqlite::params![agent_kind, config_json, project_id],
            )
            .map_err(|error| format!("failed to update pr watch agent config: {error}"))?;
        if changed > 0 {
            let mut stmt = conn
                .prepare(
                    "SELECT pr_number FROM pr_watches WHERE project_id = ?1 ORDER BY pr_number ASC",
                )
                .map_err(|error| format!("failed to query updated pr watches: {error}"))?;
            let pr_numbers: Vec<i64> = stmt
                .query_map(rusqlite::params![project_id], |row| row.get(0))
                .map_err(|error| format!("failed to read updated pr watches: {error}"))?
                .collect::<Result<Vec<i64>, _>>()
                .map_err(|error| format!("failed to collect updated pr watches: {error}"))?;
            for pr_number in pr_numbers {
                let stored = pr_watch_row_locked(&conn, project_id, pr_number);
                events.publish(json!({
                    "type": "pr-watch-upserted",
                    "kind": "pr-watch-upserted",
                    "watch": stored,
                }));
            }
        }
        Ok(changed)
    }

    /// Upsert one project through the writer's `upsert_project` op, then
    /// publish `project-upserted` with the stored row under the same lock
    /// (commit order = event order).
    pub fn upsert_project(
        &self,
        project: &Value,
        sort_order: i64,
        events: &EventBus,
    ) -> Result<Value, String> {
        let project_id = project
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| "project id must be a non-empty string".to_owned())?;
        let conn = self.lock();
        execute_op(
            &conn,
            "upsert_project",
            &json!({ "project": project, "sortOrder": sort_order }),
        )
        .map_err(|error| error.message)?;
        let stored = project_row_locked(&conn, project_id);
        events.publish(json!({
            "type": "project-upserted",
            "kind": "project-upserted",
            "project": stored,
        }));
        Ok(stored)
    }

    /// Ensure the built-in Home project (`__lightcode_home__`) exists without
    /// overwriting user-saved metadata or re-ordering user projects ahead of it.
    pub fn ensure_home_project(&self, events: &EventBus) -> Result<Value, String> {
        {
            let conn = self.lock();
            if let Ok(existing) =
                execute_op(&conn, "read_project", &json!({ "id": HOME_PROJECT_ID }))
                && !existing.is_null()
            {
                return Ok(existing);
            }
        }
        let home_dir = resolve_home_dir().ok_or_else(|| {
            "cannot determine user home directory from HOME/USERPROFILE".to_owned()
        })?;
        let kind = if cfg!(windows) { "windows" } else { "posix" };
        let now = poracode_hostdb_writer::writer::now_iso();
        let project = json!({
            "id": HOME_PROJECT_ID,
            "name": "Home",
            "location": { "kind": kind, "path": home_dir },
            "disabled": true,
            "createdAt": now,
        });
        self.upsert_project(&project, i64::from(i32::MAX), events)?;
        let conn = self.lock();
        execute_op(&conn, "read_project", &json!({ "id": HOME_PROJECT_ID }))
            .map_err(|error| error.message)
    }

    /// Delete one project and publish `project-deleted` when a row was
    /// actually removed. Returns whether the project existed.
    pub fn delete_project(&self, project_id: &str, events: &EventBus) -> Result<bool, String> {
        if project_id.trim().is_empty() {
            return Err("project id must be a non-empty string".to_owned());
        }
        let conn = self.lock();
        let existed = project_row_exists_locked(&conn, project_id)?;
        execute_op(&conn, "delete_project", &json!({ "projectId": project_id }))
            .map_err(|error| error.message)?;
        if existed {
            events.publish(json!({
                "type": "project-deleted",
                "kind": "project-deleted",
                "projectId": project_id,
            }));
        }
        Ok(existed)
    }

    /// Upsert one thread through the writer's `upsert_thread` op, then publish
    /// `thread-upserted` with the stored row.
    pub fn upsert_thread(
        &self,
        thread: &Value,
        sort_order: i64,
        events: &EventBus,
    ) -> Result<Value, String> {
        let thread_id = thread
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| "thread id must be a non-empty string".to_owned())?;
        let conn = self.lock();
        execute_op(
            &conn,
            "upsert_thread",
            &json!({ "thread": thread, "sortOrder": sort_order }),
        )
        .map_err(|error| error.message)?;
        let stored = thread_row_locked(&conn, thread_id)?.unwrap_or(Value::Null);
        events.publish(json!({
            "type": "thread-upserted",
            "kind": "thread-upserted",
            "thread": stored,
        }));
        Ok(stored)
    }

    /// Fork an existing thread's metadata, runtime items (optionally truncated
    /// inclusively at `through_item_id`), completed turns, and fork context into
    /// a new inactive thread row, returning the stored `read_thread` record.
    pub fn fork_thread(
        &self,
        thread_id: &str,
        source_thread_id: &str,
        title: &str,
        through_item_id: Option<&str>,
        sort_order: i64,
        events: &EventBus,
    ) -> Result<Value, ForkThreadError> {
        if thread_id.trim().is_empty()
            || source_thread_id.trim().is_empty()
            || title.trim().is_empty()
        {
            return Err(ForkThreadError::Invalid(
                "threadId, sourceThreadId, and title must be non-empty strings".to_owned(),
            ));
        }
        let conn = self.lock();
        if thread_row_locked(&conn, thread_id)
            .map_err(ForkThreadError::Db)?
            .is_some()
        {
            return Err(ForkThreadError::AlreadyExists);
        }
        let source = execute_op(&conn, "read_thread", &json!({ "id": source_thread_id }))
            .map_err(|e| ForkThreadError::Db(e.message))?;
        if source.is_null() {
            return Err(ForkThreadError::SourceNotFound);
        }
        let source_items_val = execute_op(
            &conn,
            "read_thread_runtime_items",
            &json!({ "threadId": source_thread_id }),
        )
        .map_err(|e| ForkThreadError::Db(e.message))?;
        let mut kept_items = match source_items_val {
            Value::Array(items) => items,
            _ => Vec::new(),
        };
        if let Some(target_id) = through_item_id {
            let Some(pos) = kept_items
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(target_id))
            else {
                return Err(ForkThreadError::ItemNotFound);
            };
            kept_items.truncate(pos + 1);
        }
        for item in &mut kept_items {
            if let Some(obj) = item.as_object_mut() {
                obj.insert("state".to_owned(), json!("completed"));
            }
        }
        let kept_ids: HashSet<String> = kept_items
            .iter()
            .filter_map(|item| item.get("id").and_then(Value::as_str).map(str::to_owned))
            .collect();

        let source_turns_val = execute_op(
            &conn,
            "read_completed_turns",
            &json!({ "threadId": source_thread_id }),
        )
        .map_err(|e| ForkThreadError::Db(e.message))?;
        let mut kept_turns = match source_turns_val {
            Value::Array(turns) => turns,
            _ => Vec::new(),
        };
        if through_item_id.is_some() {
            kept_turns.retain(|turn| {
                turn.get("anchorItemId")
                    .and_then(Value::as_str)
                    .is_some_and(|anchor| kept_ids.contains(anchor))
            });
        }

        let now = poracode_hostdb_writer::writer::now_iso();
        let source_title = source
            .get("title")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("Untitled");
        let resolved_through_item_id = through_item_id
            .map(str::to_owned)
            .or_else(|| {
                kept_items
                    .last()
                    .and_then(|item| item.get("id").and_then(Value::as_str))
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| source_thread_id.to_owned());
        let inherited_turn_count = i64::try_from(kept_turns.len()).unwrap_or(1).max(1);
        let forked_from = json!({
            "version": 1,
            "threadId": source_thread_id,
            "title": source_title,
            "throughItemId": resolved_through_item_id,
            "inheritedTurnCount": inherited_turn_count,
            "contextStrategy": "transcript",
            "forkedAt": now,
        });

        let presentation_mode = source
            .get("presentationMode")
            .and_then(Value::as_str)
            .unwrap_or("gui");
        let mut thread_obj = Map::new();
        thread_obj.insert("id".to_owned(), json!(thread_id));
        thread_obj.insert(
            "projectId".to_owned(),
            source.get("projectId").cloned().unwrap_or(Value::Null),
        );
        thread_obj.insert("title".to_owned(), json!(title));
        thread_obj.insert(
            "agentKind".to_owned(),
            source
                .get("agentKind")
                .cloned()
                .unwrap_or_else(|| json!("claude")),
        );
        thread_obj.insert(
            "config".to_owned(),
            source.get("config").cloned().unwrap_or_else(|| json!({})),
        );
        thread_obj.insert("status".to_owned(), json!("inactive"));
        thread_obj.insert("attention".to_owned(), json!("none"));
        thread_obj.insert("canResumeWithConfig".to_owned(), json!(true));
        thread_obj.insert("archived".to_owned(), json!(false));
        thread_obj.insert("done".to_owned(), json!(false));
        thread_obj.insert("starred".to_owned(), json!(false));
        thread_obj.insert("presentationMode".to_owned(), json!(presentation_mode));
        if presentation_mode != "terminal" {
            thread_obj.insert("threadStatusSource".to_owned(), json!("server"));
        }
        for key in [
            "agentInstanceId",
            "workspaceId",
            "worktreePath",
            "worktreeBranch",
        ] {
            if let Some(val) = source.get(key).filter(|v| !v.is_null()) {
                thread_obj.insert(key.to_owned(), val.clone());
            }
        }
        thread_obj.insert("createdAt".to_owned(), json!(now));
        thread_obj.insert("updatedAt".to_owned(), json!(now));
        thread_obj.insert("forkedFrom".to_owned(), forked_from);

        execute_op(
            &conn,
            "upsert_thread",
            &json!({ "thread": Value::Object(thread_obj), "sortOrder": sort_order }),
        )
        .map_err(|e| ForkThreadError::Invalid(e.message))?;

        let persist_children = || -> Result<(), ForkThreadError> {
            execute_op(
                &conn,
                "replace_thread_runtime_items",
                &json!({ "threadId": thread_id, "items": kept_items }),
            )
            .map_err(|e| ForkThreadError::Db(e.message))?;
            execute_op(
                &conn,
                "replace_thread_completed_turns",
                &json!({ "threadId": thread_id, "turns": kept_turns }),
            )
            .map_err(|e| ForkThreadError::Db(e.message))?;
            execute_op(
                &conn,
                "create_thread_fork_context",
                &json!({ "threadId": thread_id, "version": 1, "content": kept_items }),
            )
            .map_err(|e| ForkThreadError::Db(e.message))?;
            Ok(())
        };
        if let Err(err) = persist_children() {
            let _ = execute_op(&conn, "delete_thread", &json!({ "threadId": thread_id }));
            return Err(err);
        }

        let stored = execute_op(&conn, "read_thread", &json!({ "id": thread_id }))
            .map_err(|e| ForkThreadError::Db(e.message))?;
        let row_for_event = thread_row_locked(&conn, thread_id)
            .map_err(ForkThreadError::Db)?
            .unwrap_or_else(|| stored.clone());
        events.publish(json!({
            "type": "thread-upserted",
            "kind": "thread-upserted",
            "thread": row_for_event,
        }));
        Ok(stored)
    }

    /// Update one thread's metadata through the writer's
    /// `catalog_thread_patch` op, then publish `thread-metadata-updated`
    /// with the stored row. `None` when the thread row is absent.
    pub fn update_thread_metadata(
        &self,
        thread_id: &str,
        update: &Value,
        events: &EventBus,
    ) -> Result<Option<Value>, String> {
        if thread_id.trim().is_empty() {
            return Err("thread id must be a non-empty string".to_owned());
        }
        let conn = self.lock();
        let changed = execute_op(
            &conn,
            "catalog_thread_patch",
            &json!({ "threadId": thread_id, "update": update }),
        )
        .map_err(|error| error.message)?;
        if changed == false {
            return Ok(None);
        }
        let stored = thread_row_locked(&conn, thread_id)?;
        if let Some(row) = &stored {
            events.publish(json!({
                "type": "thread-metadata-updated",
                "kind": "thread-metadata-updated",
                "threadId": thread_id,
                "thread": row,
            }));
        }
        Ok(stored)
    }

    /// Delete one thread and publish `thread-deleted` when a row was actually
    /// removed. Returns whether the thread existed.
    pub fn delete_thread(&self, thread_id: &str, events: &EventBus) -> Result<bool, String> {
        if thread_id.trim().is_empty() {
            return Err("thread id must be a non-empty string".to_owned());
        }
        let conn = self.lock();
        let existed = thread_row_locked(&conn, thread_id)?.is_some();
        execute_op(&conn, "delete_thread", &json!({ "threadId": thread_id }))
            .map_err(|error| error.message)?;
        if existed {
            events.publish(json!({
                "type": "thread-deleted",
                "kind": "thread-deleted",
                "threadId": thread_id,
            }));
        }
        Ok(existed)
    }

    /// Apply one thread's runtime events through the writer's
    /// `apply_thread_runtime_events` op, then publish `thread-runtime-events`
    /// with the accepted batch under the same lock (commit order = event
    /// order). `Ok(None)` when the thread row is absent (nothing is applied or
    /// published); `Ok(Some(count))` carries the applied event count.
    pub fn apply_thread_runtime_events(
        &self,
        thread_id: &str,
        events: &[Value],
        bus: &EventBus,
    ) -> Result<Option<usize>, String> {
        if thread_id.trim().is_empty() {
            return Err("thread id must be a non-empty string".to_owned());
        }
        let conn = self.lock();
        if thread_row_locked(&conn, thread_id)?.is_none() {
            return Ok(None);
        }
        let result = execute_op(
            &conn,
            "apply_thread_runtime_events",
            &json!({ "threadId": thread_id, "events": events }),
        )
        .map_err(|error| error.message)?;
        if result.get("outcome").and_then(Value::as_str) != Some("committed") {
            return Err(result
                .pointer("/error/message")
                .and_then(Value::as_str)
                .unwrap_or("runtime event batch failed")
                .to_owned());
        }
        if !events.is_empty() {
            bus.publish(json!({
                "type": "thread-runtime-events",
                "kind": "thread-runtime-events",
                "threadId": thread_id,
                "events": events,
            }));
        }
        Ok(Some(events.len()))
    }

    /// Whether a project row exists.
    pub fn project_exists(&self, project_id: &str) -> bool {
        let conn = self.lock();
        conn.query_row("SELECT 1 FROM projects WHERE id = ?", [project_id], |row| {
            row.get::<_, i64>(0)
        })
        .is_ok()
    }

    /// Project notes for one project: the stored row rendered like the
    /// writer's notes value, or an empty document when none was saved yet.
    /// `None` when the project row is absent.
    pub fn project_notes(&self, project_id: &str) -> Result<Option<Value>, String> {
        let conn = self.lock();
        if !project_row_exists_locked(&conn, project_id)? {
            return Ok(None);
        }
        project_notes_locked(&conn, project_id).map(Some)
    }

    /// Scheduled tasks (`scheduled_tasks`, canonical `hostdb-writer` `read_schedules` shape).
    pub fn schedules(&self) -> Result<Value, String> {
        let conn = self.lock();
        let rows =
            execute_op(&conn, "read_schedules", &json!({})).map_err(|error| error.message)?;
        let normalized = match rows {
            Value::Array(items) => {
                Value::Array(items.into_iter().map(normalize_schedule_for_wire).collect())
            }
            other => other,
        };
        Ok(json!({ "schedules": normalized }))
    }

    /// Atomically read-modify-write `projects.mcp_servers` under the DB mutex
    /// without mutating ordering, draft config, or unrelated columns.
    pub fn edit_project_mcp_servers<E, F>(
        &self,
        project_id: &str,
        edit: F,
    ) -> Result<bool, ProjectMcpEditError<E>>
    where
        F: FnOnce(&[Value]) -> Result<Vec<Value>, E>,
    {
        let conn = self.lock();
        let existing_raw: Option<Option<String>> = conn
            .query_row(
                "SELECT mcp_servers FROM projects WHERE id = ?",
                [project_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()
            .map_err(|e| ProjectMcpEditError::Database(e.to_string()))?;
        let Some(col_raw) = existing_raw else {
            return Err(ProjectMcpEditError::NotFound);
        };
        let had_array = col_raw.is_some();
        let before: Vec<Value> = match col_raw.as_deref() {
            Some(raw) if !raw.trim().is_empty() => serde_json::from_str::<Vec<Value>>(raw)
                .map_err(|e| ProjectMcpEditError::Database(e.to_string()))?,
            _ => Vec::new(),
        };
        let next = edit(&before).map_err(ProjectMcpEditError::Caller)?;
        if next == before && had_array {
            return Ok(false);
        }
        let encoded = serde_json::to_string(&next)
            .map_err(|e| ProjectMcpEditError::Database(e.to_string()))?;
        conn.execute(
            "UPDATE projects SET mcp_servers = ? WHERE id = ?",
            rusqlite::params![encoded, project_id],
        )
        .map_err(|e| ProjectMcpEditError::Database(e.to_string()))?;
        Ok(true)
    }

    /// PR watches (`pr_watches`, project/pr order).
    pub fn pr_watches(&self) -> Result<Value, String> {
        let conn = self.lock();
        let rows = query_rows_opt(
            &conn,
            "SELECT * FROM pr_watches ORDER BY project_id ASC, pr_number ASC",
            &[],
        );
        Ok(json!({
            "prWatches": rows.into_iter().map(with_camel_aliases).collect::<Vec<_>>(),
        }))
    }

    /// Memory entries (`memory_entries`, newest `updated_at` first with a
    /// stable id tie-break).
    pub fn memory_entries(&self) -> Result<Value, String> {
        let conn = self.lock();
        let rows = memory_entries_locked(&conn)?;
        Ok(json!({ "entries": rows, "count": rows.len() }))
    }

    /// Upsert one memory entry through the writer's `upsert_memory_entry` op,
    /// then publish `memory-entry-upserted` with the stored row under the same
    /// lock (commit order = event order).
    pub fn upsert_memory_entry(&self, entry: &Value, events: &EventBus) -> Result<Value, String> {
        let entry_id = entry
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| "memory entry id must be a non-empty string".to_owned())?;
        let conn = self.lock();
        execute_op(&conn, "upsert_memory_entry", &json!({ "entry": entry }))
            .map_err(|error| error.message)?;
        let stored = memory_entry_row_locked(&conn, entry_id);
        events.publish(json!({
            "type": "memory-entry-upserted",
            "kind": "memory-entry-upserted",
            "entry": stored,
        }));
        Ok(stored)
    }

    /// Delete one memory entry (the writer records a tombstone) and publish
    /// `memory-entry-deleted` when a row was actually removed. Returns whether
    /// the entry existed.
    pub fn delete_memory_entry(&self, entry_id: &str, events: &EventBus) -> Result<bool, String> {
        if entry_id.trim().is_empty() {
            return Err("memory entry id must be a non-empty string".to_owned());
        }
        let conn = self.lock();
        let existed = memory_entry_exists_locked(&conn, entry_id)?;
        execute_op(&conn, "delete_memory_entry", &json!({ "id": entry_id }))
            .map_err(|error| error.message)?;
        if existed {
            events.publish(json!({
                "type": "memory-entry-deleted",
                "kind": "memory-entry-deleted",
                "entryId": entry_id,
            }));
        }
        Ok(existed)
    }

    /// Usage summary: the profile core and token rollups rebuilt from the
    /// durable usage log under one lock acquisition so both reads see the same
    /// committed rows.
    pub fn usage_summary(&self, offset: i64, today_index: i64) -> Result<Value, String> {
        let conn = self.lock();
        let mut profile = self
            .profile
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let core = profile
            .read(
                &conn,
                "read_profile_core_rollup",
                &json!({ "offset": offset }),
            )
            .map_err(|error| error.message)?;
        let tokens = profile
            .read(
                &conn,
                "read_profile_token_rollup",
                &json!({ "offset": offset, "todayIndex": today_index }),
            )
            .map_err(|error| error.message)?;
        Ok(json!({
            "offset": offset,
            "todayIndex": today_index,
            "coreRollup": core,
            "tokenRollup": tokens,
        }))
    }

    /// Append durable usage events through the writer's `append_usage_events`
    /// op, then publish `usage-events-appended` with the accepted count under
    /// the same lock. Returns the number of events submitted.
    pub fn append_usage_events(&self, payload: &Value, events: &EventBus) -> Result<usize, String> {
        let items = payload
            .get("events")
            .and_then(Value::as_array)
            .ok_or_else(|| "usage events payload requires an events array".to_owned())?;
        let count = items.len();
        let conn = self.lock();
        execute_op(&conn, "append_usage_events", payload).map_err(|error| error.message)?;
        events.publish(json!({
            "type": "usage-events-appended",
            "kind": "usage-events-appended",
            "count": count,
        }));
        Ok(count)
    }

    /// One page of runtime items ending before `before_position` (newest
    /// page when `None`), in ascending position order. `nextCursor` is the
    /// first item's position when older items remain, else `null`. Each
    /// item carries a `seq` alias of its canonical `position`.
    pub fn thread_history_items_page(
        &self,
        thread_id: &str,
        limit: usize,
        before_position: Option<i64>,
    ) -> Result<Option<Value>, String> {
        let conn = self.lock();
        if thread_row_locked(&conn, thread_id)?.is_none() {
            return Ok(None);
        }
        let limit = limit.clamp(1, 500);
        let fetch_limit = (limit as i64 + 1).to_string();
        let (mut rows, estimated_bytes) = match before_position {
            Some(before) => {
                let before_text = before.to_string();
                query_rows_with_bytes(
                    &conn,
                    "SELECT * FROM thread_runtime_items WHERE thread_id = ? AND position < ? \
                     ORDER BY position DESC LIMIT ?",
                    &[thread_id, before_text.as_str(), fetch_limit.as_str()],
                )?
            }
            None => query_rows_with_bytes(
                &conn,
                "SELECT * FROM thread_runtime_items WHERE thread_id = ? \
                 ORDER BY position DESC LIMIT ?",
                &[thread_id, fetch_limit.as_str()],
            )?,
        };
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        rows.reverse();
        let items: Vec<Value> = rows.into_iter().map(item_row_view).collect();
        shrink_sqlite_memory_locked(&conn, estimated_bytes);
        drop(conn);
        trim_allocator_after_large_read(estimated_bytes);
        let next_cursor = if has_more {
            items.first().and_then(|item| item.get("position").cloned())
        } else {
            None
        };
        Ok(Some(json!({
            "threadId": thread_id,
            "items": items,
            "hasMore": has_more,
            "nextCursor": next_cursor.unwrap_or(Value::Null),
        })))
    }

    /// One runtime item by id. Distinguishes a missing thread from a missing
    /// item so the HTTP layer can pick the right 404 code.
    pub fn thread_history_item(
        &self,
        thread_id: &str,
        item_id: &str,
    ) -> Result<SingleHistoryItem, String> {
        let conn = self.lock();
        if thread_row_locked(&conn, thread_id)?.is_none() {
            return Ok(SingleHistoryItem::ThreadMissing);
        }
        let rows = query_rows(
            &conn,
            "SELECT * FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
            &[thread_id, item_id],
        )?;
        Ok(match rows.into_iter().next() {
            Some(row) => SingleHistoryItem::Found(item_row_view(row)),
            None => SingleHistoryItem::ItemMissing,
        })
    }

    /// The thread's user-prompt index (newest prompts, transcript order),
    /// bounded like the canonical `dbGetThreadPromptIndex` read.
    pub fn thread_prompt_index(&self, thread_id: &str) -> Result<Option<Value>, String> {
        let conn = self.lock();
        if thread_row_locked(&conn, thread_id)?.is_none() {
            return Ok(None);
        }
        // One extra row detects truncation; SQL caps the block scan loosely
        // and Rust keeps the newest window and per-prompt cap.
        let fetch_limit = (PROMPT_INDEX_MAX_PROMPTS + 1).to_string();
        let rows = query_rows(
            &conn,
            "SELECT item_id, position, type, payload FROM thread_runtime_items \
             WHERE thread_id = ? AND type = 'user_message' ORDER BY position DESC LIMIT ?",
            &[thread_id, fetch_limit.as_str()],
        )?;
        let truncated = rows.len() > PROMPT_INDEX_MAX_PROMPTS;
        let mut prompts: Vec<Value> = Vec::new();
        for row in rows.iter().take(PROMPT_INDEX_MAX_PROMPTS) {
            let item_id = row
                .get("item_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            if item_id.is_empty() {
                continue;
            }
            let position = row.get("position").and_then(Value::as_i64).unwrap_or(0);
            let text = prompt_text_from_payload(row.get("payload"));
            prompts.push(json!({
                "itemId": item_id,
                "position": position,
                "text": cap_prompt_text(&text),
            }));
        }
        prompts.reverse();
        Ok(Some(json!({
            "threadId": thread_id,
            "prompts": prompts,
            "truncated": truncated,
        })))
    }

    /// One page of completed turns ending before `before_turn_id` (the
    /// newest page when `None`), ascending. The cursor is a turn `idx`
    /// (numeric) or an `anchor_item_id`; `nextCursor` is the first turn's
    /// `idx` when older turns remain.
    pub fn thread_history_turns_page(
        &self,
        thread_id: &str,
        limit: usize,
        before_turn_id: Option<&str>,
    ) -> Result<Option<Value>, String> {
        let conn = self.lock();
        if thread_row_locked(&conn, thread_id)?.is_none() {
            return Ok(None);
        }
        let limit = limit.clamp(1, 500);
        let before_idx: Option<i64> = match before_turn_id {
            None => None,
            Some(raw) => match raw.trim().parse::<i64>() {
                Ok(idx) => Some(idx),
                Err(_) => {
                    let rows = query_rows(
                        &conn,
                        "SELECT idx FROM thread_completed_turns \
                         WHERE thread_id = ? AND anchor_item_id = ? ORDER BY idx ASC LIMIT 1",
                        &[thread_id, raw],
                    )?;
                    Some(
                        rows.first()
                            .and_then(|row| row.get("idx"))
                            .and_then(Value::as_i64)
                            .unwrap_or(0),
                    )
                }
            },
        };
        let fetch_limit = (limit as i64 + 1).to_string();
        let (mut rows, estimated_bytes) = match before_idx {
            Some(before) => {
                let before_text = before.to_string();
                query_rows_with_bytes(
                    &conn,
                    "SELECT * FROM thread_completed_turns WHERE thread_id = ? AND idx < ? \
                     ORDER BY idx DESC LIMIT ?",
                    &[thread_id, before_text.as_str(), fetch_limit.as_str()],
                )?
            }
            None => query_rows_with_bytes(
                &conn,
                "SELECT * FROM thread_completed_turns WHERE thread_id = ? \
                 ORDER BY idx DESC LIMIT ?",
                &[thread_id, fetch_limit.as_str()],
            )?,
        };
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        rows.reverse();
        let turns: Vec<Value> = rows.into_iter().map(turn_row_view).collect();
        shrink_sqlite_memory_locked(&conn, estimated_bytes);
        drop(conn);
        trim_allocator_after_large_read(estimated_bytes);
        let next_cursor = if has_more {
            turns.first().and_then(|turn| turn.get("idx").cloned())
        } else {
            None
        };
        let turns_copy = turns.clone();
        Ok(Some(json!({
            "threadId": thread_id,
            "turns": turns_copy,
            "completedTurns": turns,
            "hasMore": has_more,
            "nextCursor": next_cursor.unwrap_or(Value::Null),
        })))
    }

    /// Conversation search: thread titles, runtime item payloads, and the
    /// FTS-backed conversation documents when that schema is present. An empty
    /// query is refused (it would match every row); each source is capped at
    /// [`SEARCH_LIMIT`] with deterministic ordering.
    pub fn search_conversations(&self, query: &str) -> Result<Value, String> {
        let query = query.trim();
        if query.is_empty() {
            return Err("conversation search requires a non-empty query".to_owned());
        }
        let conn = self.lock();
        let pattern = format!("%{query}%");
        let mut results: Vec<Value> = Vec::new();
        let mut total_bytes = 0usize;
        {
            let (rows, bytes) = query_rows_opt_with_bytes(
                &conn,
                &format!(
                    "SELECT id, title, project_id FROM threads WHERE title LIKE ? \
                     ORDER BY id ASC LIMIT {SEARCH_LIMIT}"
                ),
                &[pattern.as_str()],
            );
            total_bytes = total_bytes.saturating_add(bytes);
            for mut row in rows {
                let map = row.as_object_mut();
                let (thread_id_val, title_val, project_id_val) = match map {
                    Some(m) => (
                        m.remove("id").unwrap_or(Value::Null),
                        m.remove("title").unwrap_or(Value::Null),
                        m.remove("project_id").unwrap_or(Value::Null),
                    ),
                    None => (Value::Null, Value::Null, Value::Null),
                };
                results.push(json!({
                    "type": "thread",
                    "threadId": thread_id_val,
                    "title": title_val.clone(),
                    "projectId": project_id_val,
                    "text": title_val,
                }));
            }
        }
        {
            let (rows, bytes) = query_rows_opt_with_bytes(
                &conn,
                &format!(
                    "SELECT thread_id, item_id, type, payload FROM thread_runtime_items \
                     WHERE payload LIKE ? ORDER BY thread_id ASC, position ASC, item_id ASC \
                     LIMIT {SEARCH_LIMIT}"
                ),
                &[pattern.as_str()],
            );
            total_bytes = total_bytes.saturating_add(bytes);
            for mut row in rows {
                let (thread_id_val, item_id_val, payload_val) = match row.as_object_mut() {
                    Some(m) => (
                        m.remove("thread_id").unwrap_or(Value::Null),
                        m.remove("item_id").unwrap_or(Value::Null),
                        m.remove("payload").unwrap_or(Value::Null),
                    ),
                    None => (Value::Null, Value::Null, Value::Null),
                };
                results.push(json!({
                    "type": "runtime_item",
                    "threadId": thread_id_val,
                    "itemId": item_id_val,
                    "text": payload_val,
                }));
            }
        }
        {
            let (rows, bytes) = query_rows_opt_with_bytes(
                &conn,
                &format!(
                    "SELECT thread_id, item_id, text FROM conversation_search_documents \
                     WHERE text LIKE ? ORDER BY thread_id ASC, item_id ASC LIMIT {SEARCH_LIMIT}"
                ),
                &[pattern.as_str()],
            );
            total_bytes = total_bytes.saturating_add(bytes);
            for mut row in rows {
                let (thread_id_val, item_id_val, text_val) = match row.as_object_mut() {
                    Some(m) => (
                        m.remove("thread_id").unwrap_or(Value::Null),
                        m.remove("item_id").unwrap_or(Value::Null),
                        m.remove("text").unwrap_or(Value::Null),
                    ),
                    None => (Value::Null, Value::Null, Value::Null),
                };
                results.push(json!({
                    "type": "conversation",
                    "threadId": thread_id_val,
                    "itemId": item_id_val,
                    "text": text_val,
                }));
            }
        }
        drop(conn);
        trim_allocator_after_large_read(total_bytes);
        let count = results.len();
        Ok(json!({ "query": query, "results": results, "count": count }))
    }

    /// Core usage aggregates from `usage_events`.
    pub fn core_stats(&self) -> Result<Value, String> {
        let conn = self.lock();
        let with_value = query_rows(
            &conn,
            "SELECT kind, COUNT(*) AS events, COALESCE(SUM(value), 0) AS total_value \
             FROM usage_events GROUP BY kind ORDER BY kind ASC",
            &[],
        );
        let rows = match with_value {
            Ok(rows) => rows,
            Err(_) => query_rows(
                &conn,
                "SELECT kind, COUNT(*) AS events, 0 AS total_value \
                 FROM usage_events GROUP BY kind ORDER BY kind ASC",
                &[],
            )?,
        };
        let mut by_kind = Map::new();
        let mut kinds = Vec::new();
        let mut total_events: i64 = 0;
        for mut row in rows {
            let (kind, events, total_value) = match row.as_object_mut() {
                Some(m) => (
                    m.remove("kind").unwrap_or(Value::Null),
                    m.get("events").and_then(Value::as_i64).unwrap_or(0),
                    m.remove("total_value").unwrap_or(Value::Null),
                ),
                None => (Value::Null, 0, Value::Null),
            };
            total_events += events;
            if let Some(name) = kind.as_str() {
                by_kind.insert(name.to_owned(), json!(events));
            }
            kinds.push(json!({
                "kind": kind,
                "events": events,
                "totalValue": total_value,
            }));
        }
        Ok(json!({
            "totalEvents": total_events,
            "byKind": Value::Object(by_kind),
            "kinds": kinds,
            "schemaVersion": poracode_hostdb_writer::migrations::read_stored_schema_version(&conn),
        }))
    }

    /// Token ledger read from `usage_token_ledger`.
    pub fn token_stats(&self) -> Result<Value, String> {
        let conn = self.lock();
        let rows = query_rows_opt(
            &conn,
            "SELECT * FROM usage_token_ledger ORDER BY provider ASC, scope_id ASC, epoch ASC",
            &[],
        );
        let mut total: i64 = 0;
        for row in &rows {
            total += row.get("last_counter").and_then(Value::as_i64).unwrap_or(0);
        }
        let count = rows.len();
        let ledger_copy = rows.clone();
        Ok(json!({
            "ledger": ledger_copy,
            "entries": rows,
            "count": count,
            "totalLastCounter": total,
            "totalTokens": total,
            "schemaVersion": poracode_hostdb_writer::migrations::read_stored_schema_version(&conn),
        }))
    }
}

fn resolve_home_dir() -> Option<String> {
    resolve_home_dir_from(|key| std::env::var(key).ok())
}

fn resolve_home_dir_from<F>(get_env: F) -> Option<String>
where
    F: Fn(&str) -> Option<String>,
{
    let non_empty = |key: &str| get_env(key).filter(|val| !val.trim().is_empty());
    if cfg!(windows) {
        non_empty("USERPROFILE").or_else(|| non_empty("HOME"))
    } else {
        non_empty("HOME").or_else(|| non_empty("USERPROFILE"))
    }
}

/// `app_state.schema_version` read on the caller's locked connection.
fn schema_version_locked(conn: &Connection) -> i64 {
    poracode_hostdb_writer::migrations::read_stored_schema_version(conn)
}

/// All project rows on the caller's locked connection.
fn projects_locked(conn: &Connection) -> Result<Value, String> {
    let rows = query_rows(
        conn,
        "SELECT * FROM projects ORDER BY sort_order ASC, id ASC",
        &[],
    )?;
    Ok(Value::Array(
        rows.into_iter().map(with_camel_aliases).collect(),
    ))
}

/// Thread rows on the caller's locked connection (optionally one project).
fn threads_locked(conn: &Connection, project_id: Option<&str>) -> Result<Value, String> {
    let rows = match project_id {
        Some(project_id) => query_rows(
            conn,
            "SELECT * FROM threads WHERE project_id = ? \
             ORDER BY sort_order ASC, id ASC",
            &[project_id],
        )?,
        None => query_rows(
            conn,
            "SELECT * FROM threads ORDER BY sort_order ASC, id ASC",
            &[],
        )?,
    };
    Ok(Value::Array(
        rows.into_iter().map(with_camel_aliases).collect(),
    ))
}

/// The thread row (camelCase aliases) on the caller's locked connection.
fn thread_row_locked(conn: &Connection, thread_id: &str) -> Result<Option<Value>, String> {
    Ok(
        query_rows(conn, "SELECT * FROM threads WHERE id = ?", &[thread_id])?
            .into_iter()
            .next()
            .map(with_camel_aliases),
    )
}

/// The project row (camelCase aliases) on the caller's locked connection, or
/// `Null` when absent.
fn project_row_locked(conn: &Connection, project_id: &str) -> Value {
    query_rows(conn, "SELECT * FROM projects WHERE id = ?", &[project_id])
        .ok()
        .and_then(|rows| rows.into_iter().next())
        .map(with_camel_aliases)
        .unwrap_or(Value::Null)
}

/// Runtime items and estimated byte size for one thread on the caller's locked connection.
fn thread_items_locked(conn: &Connection, thread_id: &str) -> Result<(Vec<Value>, usize), String> {
    query_rows_with_bytes(
        conn,
        "SELECT * FROM thread_runtime_items WHERE thread_id = ? ORDER BY position ASC",
        &[thread_id],
    )
}

/// Completed turns and estimated byte size for one thread on the caller's locked connection.
fn thread_turns_locked(conn: &Connection, thread_id: &str) -> Result<(Vec<Value>, usize), String> {
    query_rows_with_bytes(
        conn,
        "SELECT * FROM thread_completed_turns WHERE thread_id = ? ORDER BY idx ASC",
        &[thread_id],
    )
}

fn sqlite_value_estimated_bytes(raw: &rusqlite::types::Value) -> usize {
    match raw {
        rusqlite::types::Value::Null => 0,
        rusqlite::types::Value::Integer(_) | rusqlite::types::Value::Real(_) => 8,
        rusqlite::types::Value::Text(text) => text.len(),
        rusqlite::types::Value::Blob(bytes) => bytes.len().saturating_mul(2),
    }
}

fn shrink_sqlite_memory_locked(conn: &Connection, estimated_bytes: usize) {
    if estimated_bytes > LARGE_READ_SHRINK_THRESHOLD_BYTES {
        let _ = conn.execute_batch("PRAGMA shrink_memory;");
    }
}

fn trim_allocator_after_large_read(estimated_bytes: usize) {
    if estimated_bytes > LARGE_READ_SHRINK_THRESHOLD_BYTES {
        crate::allocator::trim_memory();
    }
}

/// Run a `SELECT` and map every row to a JSON object keyed by column name,
/// returning both the rows and an estimated payload byte size.
fn query_rows_with_bytes(
    conn: &Connection,
    sql: &str,
    params: &[&str],
) -> Result<(Vec<Value>, usize), String> {
    let mut estimated_bytes = 0usize;
    let rows = {
        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let names: Vec<String> = stmt.column_names().map(str::to_string).collect();
        let mut rows = Vec::new();
        let row_iter = stmt
            .query(rusqlite::params_from_iter(params.iter()))
            .map_err(|e| e.to_string())?;
        let mut mapped = row_iter.mapped(|row| {
            let mut map = Map::new();
            let mut row_bytes = 0usize;
            for (index, name) in names.iter().enumerate() {
                let raw: rusqlite::types::Value =
                    row.get(index).unwrap_or(rusqlite::types::Value::Null);
                row_bytes = row_bytes.saturating_add(name.len());
                row_bytes = row_bytes.saturating_add(sqlite_value_estimated_bytes(&raw));
                map.insert(name.clone(), sqlite_value_to_json(&raw));
            }
            Ok((Value::Object(map), row_bytes))
        });
        for item in &mut mapped {
            let (val, row_bytes) = item.map_err(|e| e.to_string())?;
            estimated_bytes = estimated_bytes.saturating_add(row_bytes);
            rows.push(val);
        }
        rows
    };
    Ok((rows, estimated_bytes))
}

/// Run a `SELECT` and map every row to a JSON object keyed by column name.
/// Blob values render as lowercase hex (the writer's convention).
fn query_rows(conn: &Connection, sql: &str, params: &[&str]) -> Result<Vec<Value>, String> {
    let (rows, estimated_bytes) = query_rows_with_bytes(conn, sql, params)?;
    shrink_sqlite_memory_locked(conn, estimated_bytes);
    Ok(rows)
}

/// [`query_rows`] that yields no rows when the query cannot run (the table or
/// column is absent on some schema vintage); search/stat reads degrade to
/// empty instead of failing the whole request.
fn query_rows_opt(conn: &Connection, sql: &str, params: &[&str]) -> Vec<Value> {
    query_rows(conn, sql, params).unwrap_or_default()
}

fn query_rows_opt_with_bytes(conn: &Connection, sql: &str, params: &[&str]) -> (Vec<Value>, usize) {
    match query_rows_with_bytes(conn, sql, params) {
        Ok((rows, estimated_bytes)) => {
            shrink_sqlite_memory_locked(conn, estimated_bytes);
            (rows, estimated_bytes)
        }
        Err(_) => (Vec::new(), 0),
    }
}

/// `app_state` settings-version read on the caller's locked connection.
fn settings_version_locked(conn: &Connection) -> i64 {
    let value: Option<String> = conn
        .query_row(
            "SELECT value FROM app_state WHERE key = ?",
            [SETTINGS_VERSION_KEY],
            |row| row.get(0),
        )
        .ok();
    value
        .and_then(|text| text.trim().parse::<i64>().ok())
        .unwrap_or(0)
}

/// The parsed `shared-settings` object (empty when absent or not an object).
fn settings_object_locked(conn: &Connection) -> Map<String, Value> {
    let value: Option<String> = conn
        .query_row(
            "SELECT value FROM app_state WHERE key = ?",
            [SETTINGS_KEY],
            |row| row.get(0),
        )
        .ok();
    value
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|parsed| match parsed {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default()
}

fn project_row_exists_locked(conn: &Connection, project_id: &str) -> Result<bool, String> {
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM projects WHERE id = ?",
            [project_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(count > 0)
}

/// Whether one scheduled task exists on the caller's locked connection.
fn schedule_exists_locked(conn: &Connection, schedule_id: &str) -> Result<bool, String> {
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM scheduled_tasks WHERE id = ?",
            [schedule_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(count > 0)
}

/// Omit optional `"projectId": null` when normalizing a schedule row for wire responses,
/// keeping project-scoped string IDs intact.
pub(crate) fn normalize_schedule_for_wire(mut row: Value) -> Value {
    if let Some(obj) = row.as_object_mut()
        && obj.get("projectId").is_some_and(Value::is_null)
    {
        obj.remove("projectId");
    }
    row
}

/// The stored scheduled task row (canonical `hostdb-writer` `read_schedules` shape),
/// or `Null` when absent.
fn schedule_row_locked(conn: &Connection, schedule_id: &str) -> Value {
    execute_op(conn, "read_schedules", &json!({}))
        .ok()
        .and_then(|rows| {
            rows.as_array().and_then(|items| {
                items
                    .iter()
                    .find(|item| item.get("id").and_then(Value::as_str) == Some(schedule_id))
                    .cloned()
                    .map(normalize_schedule_for_wire)
            })
        })
        .unwrap_or(Value::Null)
}

/// Whether one PR watch exists on the caller's locked connection.
fn pr_watch_exists_locked(
    conn: &Connection,
    project_id: &str,
    pr_number: i64,
) -> Result<bool, String> {
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM pr_watches WHERE project_id = ? AND pr_number = ?",
            rusqlite::params![project_id, pr_number],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(count > 0)
}

/// The stored PR watch row (camelCase aliases), or `Null` when absent.
fn pr_watch_row_locked(conn: &Connection, project_id: &str, pr_number: i64) -> Value {
    let number = pr_number.to_string();
    query_rows(
        conn,
        "SELECT * FROM pr_watches WHERE project_id = ? AND pr_number = ?",
        &[project_id, &number],
    )
    .ok()
    .and_then(|rows| rows.into_iter().next())
    .map(with_camel_aliases)
    .unwrap_or(Value::Null)
}

/// Memory entry rows (camelCase aliases) on the caller's locked connection,
/// ordered by `updated_at DESC, id ASC`.
fn memory_entries_locked(conn: &Connection) -> Result<Vec<Value>, String> {
    let rows = query_rows(
        conn,
        "SELECT * FROM memory_entries ORDER BY updated_at DESC, id ASC",
        &[],
    )?;
    Ok(rows.into_iter().map(with_camel_aliases).collect())
}

/// Whether one memory entry exists on the caller's locked connection.
fn memory_entry_exists_locked(conn: &Connection, entry_id: &str) -> Result<bool, String> {
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM memory_entries WHERE id = ?",
            [entry_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(count > 0)
}

/// The stored memory entry row (camelCase aliases), or `Null` when absent.
fn memory_entry_row_locked(conn: &Connection, entry_id: &str) -> Value {
    query_rows(
        conn,
        "SELECT * FROM memory_entries WHERE id = ?",
        &[entry_id],
    )
    .ok()
    .and_then(|rows| rows.into_iter().next())
    .map(with_camel_aliases)
    .unwrap_or(Value::Null)
}

/// Retain the standalone endpoint's empty document for an existing
/// project. Stored revisions and decoding belong to the shared writer.
fn project_notes_locked(conn: &Connection, project_id: &str) -> Result<Value, String> {
    let notes = execute_op(conn, "read_project_notes", &json!({"projectId":project_id}))
        .map_err(|error| error.message)?;
    if notes.is_null() {
        return Ok(
            json!({"projectId":project_id,"doc":null,"todos":[],"updatedAt":"","revision":null}),
        );
    }
    Ok(notes)
}

/// Runtime-item row view: camelCase aliases plus `id` (= `item_id`) and
/// `seq` (= canonical `position`) aliases for page cursors.
fn item_row_view(row: Value) -> Value {
    let mut view = with_camel_aliases(row);
    if let Some(map) = view.as_object_mut() {
        if let Some(item_id) = map.get("item_id").cloned() {
            map.insert("id".to_owned(), item_id);
        }
        if let Some(position) = map.get("position").cloned() {
            map.insert("seq".to_owned(), position);
        }
        if let Some(parsed) = map
            .get("payload")
            .or_else(|| map.get("payload_json"))
            .and_then(Value::as_str)
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        {
            map.insert("payload".to_owned(), parsed);
        }
        if let Some(parsed) = map
            .get("streams")
            .or_else(|| map.get("streams_json"))
            .and_then(Value::as_str)
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        {
            map.insert("streams".to_owned(), parsed);
        }
    }
    view
}

/// Completed-turn row view: camelCase aliases plus numeric `turnId`/`id`.
fn turn_row_view(row: Value) -> Value {
    let mut view = with_camel_aliases(row);
    if let Some(map) = view.as_object_mut()
        && let Some(idx) = map.get("idx").cloned()
    {
        map.insert("turnId".to_owned(), idx.clone());
        map.insert("id".to_owned(), idx);
    }
    view
}

/// Extract a user prompt's preview text from a stored payload column (JSON
/// text). Mirrors the canonical index: `content` blocks contribute their
/// text (chips contribute `@name`), falling back to a plain `text` field.
fn prompt_text_from_payload(payload: Option<&Value>) -> String {
    let Some(Value::String(raw)) = payload else {
        return payload
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_default();
    };
    let parsed: Value = match serde_json::from_str(raw) {
        Ok(value) => value,
        Err(_) => return raw.clone(),
    };
    if let Some(content) = parsed.get("content") {
        if let Some(text) = content.as_str() {
            return text.to_owned();
        }
        if let Some(blocks) = content.as_array() {
            let mut text = String::new();
            for block in blocks {
                match block.get("kind").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(part) = block.get("text").and_then(Value::as_str) {
                            text.push_str(part);
                        }
                    }
                    Some("skill") => {
                        let name = block
                            .get("pluginName")
                            .and_then(Value::as_str)
                            .filter(|value| !value.is_empty())
                            .or_else(|| block.get("invocation").and_then(Value::as_str))
                            .unwrap_or("");
                        text.push('@');
                        text.push_str(name);
                    }
                    Some("mcp") => {
                        text.push('@');
                        text.push_str(block.get("name").and_then(Value::as_str).unwrap_or(""));
                    }
                    Some("thread") => {
                        let name = block
                            .get("title")
                            .and_then(Value::as_str)
                            .filter(|value| !value.is_empty())
                            .or_else(|| block.get("threadId").and_then(Value::as_str))
                            .unwrap_or("");
                        text.push('@');
                        text.push_str(name);
                    }
                    _ => {
                        if let Some(part) = block.get("text").and_then(Value::as_str) {
                            text.push_str(part);
                        }
                    }
                }
            }
            if !text.trim().is_empty() {
                return text;
            }
        }
    }
    parsed
        .get("text")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_default()
}

fn cap_prompt_text(text: &str) -> String {
    text.chars().take(PROMPT_INDEX_TEXT_LENGTH * 2).collect()
}

/// Recursively find the first forbidden secret-bearing settings key, if any.
/// Keys are compared normalized (lowercase, `-`/`_` removed) so spellings
/// like `api-key` and `apiKey` are both caught; `providerConfigs` (raw
/// provider secrets, never part of remote settings) is always forbidden.
pub fn find_forbidden_setting_key(value: &Value) -> Option<String> {
    match value {
        Value::Object(map) => {
            for (key, nested) in map {
                if is_forbidden_setting_key(key) {
                    return Some(key.clone());
                }
                if let Some(found) = find_forbidden_setting_key(nested) {
                    return Some(found);
                }
            }
            None
        }
        Value::Array(items) => items.iter().find_map(find_forbidden_setting_key),
        _ => None,
    }
}

fn is_forbidden_setting_key(key: &str) -> bool {
    let normalized: String = key
        .chars()
        .filter(|ch| *ch != '-' && *ch != '_')
        .flat_map(char::to_lowercase)
        .collect();
    normalized == "providerconfigs"
        || normalized == "privacy"
        || normalized == "sdkapikey"
        || normalized == "secret"
        || normalized == "secrets"
        || normalized == "password"
        || normalized == "passwd"
        || normalized == "credential"
        || normalized == "credentials"
        || normalized == "privatekey"
        || normalized == "accesstoken"
        || normalized == "refreshtoken"
        || normalized == "authtoken"
        || normalized.ends_with("apikey")
        || normalized.contains("secret")
        || normalized.contains("password")
        || normalized.contains("credential")
        || normalized.contains("privatekey")
}

/// Add camelCase aliases for snake_case keys (`project_id` -> `projectId`)
/// and, for project rows, a structured `location` object. Raw columns are
/// kept verbatim so no stored field is hidden.
fn with_camel_aliases(row: Value) -> Value {
    let Value::Object(mut out) = row else {
        return row;
    };
    let aliases: Vec<(String, Value)> = out
        .iter()
        .filter_map(|(key, value)| {
            let camel = snake_to_camel(key);
            (camel != *key).then(|| (camel, value.clone()))
        })
        .collect();
    if out.contains_key("location_kind") {
        let text = |key: &str| out.get(key).cloned().unwrap_or(Value::Null);
        out.insert(
            "location".to_owned(),
            json!({
                "kind": text("location_kind"),
                "path": text("location_path"),
                "distro": text("location_distro"),
                "linuxPath": text("location_linux_path"),
                "uncPath": text("location_unc_path"),
            }),
        );
    }
    for (camel, value) in aliases {
        out.insert(camel, value);
    }
    Value::Object(out)
}

fn snake_to_camel(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    let mut upper_next = false;
    for ch in key.chars() {
        if ch == '_' {
            upper_next = true;
        } else if upper_next {
            out.extend(ch.to_uppercase());
            upper_next = false;
        } else {
            out.push(ch);
        }
    }
    out
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn embedded_round_trip_through_writer_ops() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");
        assert_eq!(db.schema_version(), 84);
        db.execute_op(
            "upsert_project",
            &json!({ "project": {"id": "p1", "name": "P", "location": {"kind": "posix", "path": "/tmp/p1"}, "createdAt": "2026-01-01T00:00:00.000Z"}, "sortOrder": 0 }),
        )
        .expect("upsert project");
        db.execute_op(
            "upsert_thread",
            &json!({ "thread": {"id": "t1", "projectId": "p1", "title": "Needle thread", "agentKind": "claude", "config": {"model": "m"}, "status": "inactive", "attention": "none", "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z"}, "sortOrder": 0 }),
        )
        .expect("upsert thread");
        let snapshot = db.snapshot().expect("snapshot");
        assert_eq!(snapshot["projects"][0]["name"], "P");
        assert_eq!(snapshot["threads"][0]["title"], "Needle thread");
        assert_eq!(snapshot["threads"][0]["projectId"], "p1");
        let found = db.search_conversations("Needle").expect("search");
        assert_eq!(found["count"], 1);
        assert!(db.thread_exists("t1"));
        let history = db
            .thread_history("t1")
            .expect("history")
            .expect("thread row");
        assert_eq!(history["thread"]["title"], "Needle thread");
        assert!(
            db.thread_history("missing")
                .expect("missing history")
                .is_none()
        );
        db.clean_shutdown();
    }

    #[test]
    fn search_requires_a_query_and_applies_a_bounded_limit() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");
        db.execute_op(
            "upsert_project",
            &json!({ "project": {"id": "p1", "name": "P", "location": {"kind": "posix", "path": "/tmp/p1"}, "createdAt": "2026-01-01T00:00:00.000Z"}, "sortOrder": 0 }),
        )
        .expect("upsert project");
        for index in 0..55 {
            db.execute_op(
                "upsert_thread",
                &json!({
                    "thread": {
                        "id": format!("t{index:03}"),
                        "projectId": "p1",
                        "title": format!("Needle {index}"),
                        "agentKind": "claude",
                        "config": {"model": "m"},
                        "status": "inactive",
                        "attention": "none",
                        "createdAt": "2026-01-01T00:00:00.000Z",
                        "updatedAt": "2026-01-01T00:00:00.000Z",
                    },
                    "sortOrder": index,
                }),
            )
            .expect("upsert thread");
        }
        // Empty and whitespace-only queries never dump the database.
        assert!(db.search_conversations("").is_err());
        assert!(db.search_conversations("   ").is_err());
        let found = db.search_conversations("Needle").expect("search");
        let results = found["results"].as_array().expect("results");
        assert_eq!(results.len(), SEARCH_LIMIT);
        assert_eq!(found["count"], SEARCH_LIMIT);
        let ids: Vec<&str> = results
            .iter()
            .map(|hit| hit["threadId"].as_str().expect("thread id"))
            .collect();
        assert_eq!(ids.first().copied(), Some("t000"));
        assert_eq!(ids.last().copied(), Some("t049"));
        assert!(ids.windows(2).all(|pair| pair[0] < pair[1]), "{ids:?}");
        db.clean_shutdown();
    }

    #[test]
    fn settings_update_merges_under_version_cas_and_rejects_stale_version() {
        let bus = crate::events::EventBus::new();
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");
        let (merged, version) = db
            .update_shared_settings(&json!({ "theme": "light" }), Some(0), &bus)
            .expect("first settings update");
        assert_eq!(version, 1);
        assert_eq!(merged["theme"], "light");
        let (merged, version) = db
            .update_shared_settings(&json!({ "fontSize": 14 }), Some(1), &bus)
            .expect("cas settings update");
        assert_eq!(version, 2);
        assert_eq!(merged["theme"], "light");
        assert_eq!(merged["fontSize"], 14);
        match db.update_shared_settings(&json!({ "theme": "dark" }), Some(1), &bus) {
            Err(SettingsUpdateError::Conflict { current_version }) => {
                assert_eq!(current_version, 2);
            }
            other => panic!("stale version must conflict, got {other:?}"),
        }
        // The version key never leaks into the settings map.
        let settings = db.settings().expect("settings read");
        assert_eq!(settings["version"], 2);
        assert!(
            settings["settings"]
                .get("shared-settings-version")
                .is_none()
        );
        db.clean_shutdown();
    }

    #[test]
    fn legacy_notes_write_publishes_and_conflicts_with_a_guarded_revision() {
        let bus = crate::events::EventBus::new();
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");
        db.execute_op(
            "upsert_project",
            &json!({ "project": {"id": "p1", "name": "P", "location": {"kind": "posix", "path": "/tmp/p1"}, "createdAt": "2026-01-01T00:00:00.000Z"}, "sortOrder": 0 }),
        )
        .expect("upsert project");
        match db
            .set_project_notes(
                "p1",
                &json!({"doc": {"text": "legacy"}, "todos": []}),
                "2026-01-02T00:00:00.000Z",
                &bus,
            )
            .expect("legacy save")
        {
            ProjectNotesSave::Saved(notes) => {
                assert_eq!(notes["doc"]["text"], json!("legacy"));
            }
            other => panic!("expected a saved notes document, got {other:?}"),
        }
        assert_eq!(bus.current_seq(), 1);
        match db
            .set_project_notes(
                "missing",
                &json!({"doc": Value::Null, "todos": []}),
                "2026-01-02T00:00:00.000Z",
                &bus,
            )
            .expect("missing project")
        {
            ProjectNotesSave::ProjectMissing => {}
            other => panic!("expected a missing project, got {other:?}"),
        }
        assert_eq!(bus.current_seq(), 1);

        // A guarded write stamps a revision; the legacy op then refuses a
        // differing document instead of overwriting it.
        match db
            .compare_and_set_project_notes(
                "p1",
                None,
                &json!({"doc": {"text": "guarded"}, "todos": []}),
                "2026-01-03T00:00:00.000Z",
                &bus,
            )
            .expect("guarded save")
        {
            ProjectNotesSave::Saved(_) => {}
            other => panic!("expected a saved guarded document, got {other:?}"),
        }
        assert_eq!(bus.current_seq(), 2);
        match db.set_project_notes(
            "p1",
            &json!({"doc": {"text": "different"}, "todos": []}),
            "2026-01-04T00:00:00.000Z",
            &bus,
        ) {
            Ok(ProjectNotesSave::Conflict) => {}
            other => panic!("expected a notes conflict, got {other:?}"),
        }
        assert_eq!(bus.current_seq(), 2);
        db.clean_shutdown();
    }

    #[test]
    fn forbidden_setting_keys_are_found_recursively() {
        assert_eq!(
            find_forbidden_setting_key(&json!({ "providerConfigs": {} })).as_deref(),
            Some("providerConfigs")
        );
        assert_eq!(
            find_forbidden_setting_key(
                &json!({ "agentSettings": { "grok": { "sdkApiKey": "x" } } })
            )
            .as_deref(),
            Some("sdkApiKey")
        );
        assert!(
            find_forbidden_setting_key(&json!({ "theme": "dark", " nested": [{ "fontSize": 1 }] }))
                .is_none()
        );
    }

    #[test]
    fn ensure_home_project_creates_once_and_preserves_existing_row() {
        let bus = crate::events::EventBus::new();
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");

        let created = db.ensure_home_project(&bus).expect("ensure home project");
        assert_eq!(created["id"], json!(HOME_PROJECT_ID));
        assert_eq!(created["name"], json!("Home"));
        assert_eq!(created["disabled"], json!(true));
        assert!(
            created["location"]["path"]
                .as_str()
                .is_some_and(|p| !p.is_empty())
        );

        // Existing row is preserved across subsequent calls and stays ordered after user projects.
        db.upsert_project(
            &json!({
                "id": "p-user",
                "name": "User Project",
                "location": { "kind": "posix", "path": "/tmp/user-proj" },
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &bus,
        )
        .expect("upsert user project");
        let again = db.ensure_home_project(&bus).expect("ensure home again");
        assert_eq!(again["id"], json!(HOME_PROJECT_ID));
        assert_eq!(again["location"], created["location"]);

        let projects = db
            .execute_op("read_projects", &json!({}))
            .expect("read_projects");
        let arr = projects.as_array().expect("projects array");
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["id"], json!("p-user"));
        assert_eq!(arr[1]["id"], json!(HOME_PROJECT_ID));
        assert_eq!(arr[1]["disabled"], json!(true));
        db.clean_shutdown();
    }

    #[test]
    fn device_schedule_omits_null_project_id_and_project_schedule_keeps_it() {
        let bus = crate::events::EventBus::new();
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");
        db.upsert_project(
            &json!({
                "id": "p1",
                "name": "Project 1",
                "location": { "kind": "posix", "path": "/tmp/p1" },
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &bus,
        )
        .expect("upsert project");

        let device_sched = db
            .upsert_schedule(
                &json!({
                    "id": "sched-device",
                    "name": "Device schedule",
                    "prompt": "Check status",
                    "agentKind": "codex",
                    "config": { "model": "gpt-5" },
                    "recurrence": { "kind": "once", "runAt": "2026-02-01T00:00:00.000Z" },
                    "enabled": true,
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-01T00:00:00.000Z"
                }),
                &bus,
            )
            .expect("upsert device schedule");
        assert!(
            !device_sched
                .as_object()
                .expect("obj")
                .contains_key("projectId")
        );

        let proj_sched = db
            .upsert_schedule(
                &json!({
                    "id": "sched-proj",
                    "name": "Project schedule",
                    "prompt": "Check repo",
                    "agentKind": "codex",
                    "config": { "model": "gpt-5" },
                    "recurrence": { "kind": "once", "runAt": "2026-02-01T00:00:00.000Z" },
                    "enabled": true,
                    "projectId": "p1",
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-01T00:00:00.000Z"
                }),
                &bus,
            )
            .expect("upsert project schedule");
        assert_eq!(proj_sched["projectId"], json!("p1"));

        let listed = db.schedules().expect("list schedules");
        let arr = listed["schedules"].as_array().expect("schedules array");
        let dev_listed = arr
            .iter()
            .find(|s| s["id"] == "sched-device")
            .expect("device row");
        assert!(
            !dev_listed
                .as_object()
                .expect("obj")
                .contains_key("projectId")
        );
        let proj_listed = arr
            .iter()
            .find(|s| s["id"] == "sched-proj")
            .expect("proj row");
        assert_eq!(proj_listed["projectId"], json!("p1"));
        db.clean_shutdown();
    }

    #[test]
    fn sync_pr_watch_agent_updates_project_watches_and_allows_zero_matches() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db");
        let bus = EventBus::new();
        let (_, rx) = bus.subscribe_v3(true);

        db.upsert_project(
            &json!({
                "id": "p1",
                "name": "Proj 1",
                "location": { "kind": "posix", "path": "/tmp/p1" },
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &bus,
        )
        .expect("project");

        let zero = db
            .sync_pr_watch_agent("p1", "claude", &json!({ "model": "claude-sonnet" }), &bus)
            .expect("sync with zero watches succeeds");
        assert_eq!(zero, 0);

        db.upsert_pr_watch(
            &json!({
                "projectId": "p1",
                "prNumber": 7,
                "headBranch": "feat/test",
                "watchEnabled": true,
                "autoMerge": false,
                "agentKind": "codex",
                "config": { "model": "gpt-5" }
            }),
            &bus,
        )
        .expect("upsert pr watch");

        let updated = db
            .sync_pr_watch_agent(
                "p1",
                "claude",
                &json!({ "model": "claude-sonnet", "reasoningEffort": "high" }),
                &bus,
            )
            .expect("sync existing watch");
        assert_eq!(updated, 1);

        let watches = db.pr_watches().expect("pr_watches");
        let row = &watches["prWatches"][0];
        assert_eq!(row["agentKind"], json!("claude"));
        assert!(
            row["config"] == json!({ "model": "claude-sonnet", "reasoningEffort": "high" })
                || row["config"]
                    .as_str()
                    .and_then(|s| serde_json::from_str::<Value>(s).ok())
                    == Some(json!({ "model": "claude-sonnet", "reasoningEffort": "high" }))
        );

        let mut saw_upserted = false;
        while let Ok(msg) = rx.try_recv() {
            if let crate::events::BusMessage::Shared(_, ev) = msg
                && ev["type"] == "pr-watch-upserted"
                && ev["watch"]["agentKind"] == "claude"
            {
                saw_upserted = true;
            }
        }
        assert!(saw_upserted);
        db.clean_shutdown();
    }

    #[test]
    fn item_row_view_populates_parsed_payload_and_streams() {
        let legacy_view = item_row_view(json!({
            "item_id": "item-1",
            "position": 4,
            "payload_json": r#"{"title":"hi"}"#,
            "streams_json": r#"{"text":"streamed body"}"#,
        }));
        assert_eq!(legacy_view["id"], json!("item-1"));
        assert_eq!(legacy_view["seq"], json!(4));
        assert_eq!(legacy_view["payloadJson"], json!(r#"{"title":"hi"}"#));
        assert_eq!(
            legacy_view["streamsJson"],
            json!(r#"{"text":"streamed body"}"#)
        );
        assert_eq!(legacy_view["payload"], json!({ "title": "hi" }));
        assert_eq!(legacy_view["streams"], json!({ "text": "streamed body" }));

        let column_view = item_row_view(json!({
            "item_id": "item-2",
            "position": 5,
            "payload": r#"{"title":"from column"}"#,
            "streams": r#"{"text":"column stream"}"#,
        }));
        assert_eq!(column_view["id"], json!("item-2"));
        assert_eq!(column_view["seq"], json!(5));
        assert_eq!(column_view["payload"], json!({ "title": "from column" }));
        assert_eq!(column_view["streams"], json!({ "text": "column stream" }));
    }

    #[test]
    fn embedded_db_configures_bounded_cache_and_disables_mmap() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");
        {
            let conn = db.lock();
            let cache_size: i64 = conn
                .pragma_query_value(None, "cache_size", |row| row.get(0))
                .expect("cache_size");
            let mmap_size: i64 = conn
                .pragma_query_value(None, "mmap_size", |row| row.get(0))
                .expect("mmap_size");
            let journal_mode: String = conn
                .pragma_query_value(None, "journal_mode", |row| row.get(0))
                .expect("journal_mode");
            assert_eq!(cache_size, -2048);
            assert_eq!(mmap_size, 0);
            assert_eq!(journal_mode, "wal");
        }
        db.clean_shutdown();
    }

    #[test]
    fn large_read_shrinks_sqlite_memory_without_error() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");
        let bus = EventBus::new();
        db.upsert_project(
            &json!({
                "id": "p-large",
                "name": "Large",
                "location": { "kind": "posix", "path": "/tmp/p-large" },
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &bus,
        )
        .expect("project");
        db.upsert_thread(
            &json!({
                "id": "t-large",
                "projectId": "p-large",
                "title": "Large thread",
                "agentKind": "claude",
                "config": { "model": "m" },
                "status": "inactive",
                "attention": "none",
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &bus,
        )
        .expect("thread");

        let large_text = "a".repeat(160_000);
        let events = vec![
            json!({
                "type": "item.started",
                "itemId": "item-1",
                "itemType": "assistant_message",
                "payload": { "text": &large_text }
            }),
            json!({
                "type": "item.completed",
                "itemId": "item-1",
                "itemType": "assistant_message",
                "payload": { "text": &large_text }
            }),
            json!({
                "type": "item.started",
                "itemId": "item-2",
                "itemType": "assistant_message",
                "payload": { "text": &large_text }
            }),
            json!({
                "type": "item.completed",
                "itemId": "item-2",
                "itemType": "assistant_message",
                "payload": { "text": &large_text }
            }),
        ];
        db.apply_thread_runtime_events("t-large", &events, &bus)
            .expect("apply large events");

        let history = db
            .thread_history("t-large")
            .expect("history")
            .expect("present");
        assert_eq!(history["items"].as_array().map(Vec::len), Some(2));
        let page = db
            .thread_history_items_page("t-large", 10, None)
            .expect("page")
            .expect("present");
        assert_eq!(page["items"].as_array().map(Vec::len), Some(2));
        db.clean_shutdown();
    }
}
