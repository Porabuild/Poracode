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

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::Connection;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use poracode_hostdb_writer::migrations::transforms::sqlite_value_to_json;
use poracode_hostdb_writer::writer::{OpError, execute_op};

use crate::events::EventBus;

/// Default row cap applied to each conversation-search query. Bounded so a
/// broad term cannot materialize the whole database per request.
pub const SEARCH_LIMIT: usize = 50;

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

/// Outcome of a single-history-item lookup.
#[derive(Debug, Clone)]
pub enum SingleHistoryItem {
    ThreadMissing,
    ItemMissing,
    Found(Value),
}

/// The embedded host database: one migrated SQLite connection behind a mutex.
pub struct EmbeddedDb {
    conn: Mutex<Connection>,
}

impl EmbeddedDb {
    /// Open (creating if needed) and migrate the database at `path`.
    pub fn open(path: &Path) -> Result<Self, String> {
        let conn = poracode_hostdb_writer::migrations::open_and_migrate(path)?;
        Ok(EmbeddedDb {
            conn: Mutex::new(conn),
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

    /// Dispatch one writer op (the same surface the standalone
    /// `poracode-hostdb-writer` process exposes) against the embedded
    /// connection.
    pub fn execute_op(&self, op: &str, params: &Value) -> Result<Value, OpError> {
        let conn = self.lock();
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
        let rows = thread_items_locked(&conn, thread_id)?;
        Ok(Some(json!({ "threadId": thread_id, "items": rows })))
    }

    /// Completed turns for one thread (`thread_completed_turns`, index order).
    /// `None` when the thread row is absent (the endpoint answers 404).
    pub fn thread_turns(&self, thread_id: &str) -> Result<Option<Value>, String> {
        let conn = self.lock();
        if thread_row_locked(&conn, thread_id)?.is_none() {
            return Ok(None);
        }
        let rows = thread_turns_locked(&conn, thread_id)?;
        Ok(Some(json!({
            "threadId": thread_id,
            "turns": rows.clone(),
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
        let items = thread_items_locked(&conn, thread_id)?;
        let turns = thread_turns_locked(&conn, thread_id)?;
        Ok(Some(json!({
            "threadId": thread_id,
            "thread": thread,
            "items": items,
            "turns": turns.clone(),
            "completedTurns": turns,
        })))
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
        Ok(json!({
            "settings": Value::Object(settings.clone()),
            "appState": Value::Object(settings),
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
        let current = project_notes_locked(&conn, project_id);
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
        let notes = project_notes_locked(&conn, project_id);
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

    /// Update one thread's metadata through the writer's
    /// `update_thread_metadata` op, then publish `thread-metadata-updated`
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
        if thread_row_locked(&conn, thread_id)?.is_none() {
            return Ok(None);
        }
        execute_op(
            &conn,
            "update_thread_metadata",
            &json!({ "threadId": thread_id, "update": update }),
        )
        .map_err(|error| error.message)?;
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
        Ok(Some(project_notes_locked(&conn, project_id)))
    }

    /// Scheduled tasks (`scheduled_tasks`, id order).
    pub fn schedules(&self) -> Result<Value, String> {
        let conn = self.lock();
        let rows = query_rows_opt(&conn, "SELECT * FROM scheduled_tasks ORDER BY id ASC", &[]);
        Ok(json!({
            "schedules": rows.iter().cloned().map(with_camel_aliases).collect::<Vec<_>>(),
        }))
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
            "prWatches": rows.iter().cloned().map(with_camel_aliases).collect::<Vec<_>>(),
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
        let core = execute_op(
            &conn,
            "read_profile_core_rollup",
            &json!({ "offset": offset }),
        )
        .map_err(|error| error.message)?;
        let tokens = execute_op(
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
        let mut rows = match before_position {
            Some(before) => {
                let before_text = before.to_string();
                query_rows(
                    &conn,
                    "SELECT * FROM thread_runtime_items WHERE thread_id = ? AND position < ? \
                     ORDER BY position DESC LIMIT ?",
                    &[thread_id, before_text.as_str(), fetch_limit.as_str()],
                )?
            }
            None => query_rows(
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
        let mut rows = match before_idx {
            Some(before) => {
                let before_text = before.to_string();
                query_rows(
                    &conn,
                    "SELECT * FROM thread_completed_turns WHERE thread_id = ? AND idx < ? \
                     ORDER BY idx DESC LIMIT ?",
                    &[thread_id, before_text.as_str(), fetch_limit.as_str()],
                )?
            }
            None => query_rows(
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
        let next_cursor = if has_more {
            turns.first().and_then(|turn| turn.get("idx").cloned())
        } else {
            None
        };
        Ok(Some(json!({
            "threadId": thread_id,
            "turns": turns.clone(),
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
        for row in query_rows_opt(
            &conn,
            &format!(
                "SELECT id, title, project_id FROM threads WHERE title LIKE ? \
                 ORDER BY id ASC LIMIT {SEARCH_LIMIT}"
            ),
            &[pattern.as_str()],
        ) {
            results.push(json!({
                "type": "thread",
                "threadId": row.get("id").cloned().unwrap_or(Value::Null),
                "title": row.get("title").cloned().unwrap_or(Value::Null),
                "projectId": row.get("project_id").cloned().unwrap_or(Value::Null),
                "text": row.get("title").cloned().unwrap_or(Value::Null),
            }));
        }
        for row in query_rows_opt(
            &conn,
            &format!(
                "SELECT thread_id, item_id, type, payload FROM thread_runtime_items \
                 WHERE payload LIKE ? ORDER BY thread_id ASC, position ASC, item_id ASC \
                 LIMIT {SEARCH_LIMIT}"
            ),
            &[pattern.as_str()],
        ) {
            results.push(json!({
                "type": "runtime_item",
                "threadId": row.get("thread_id").cloned().unwrap_or(Value::Null),
                "itemId": row.get("item_id").cloned().unwrap_or(Value::Null),
                "text": row.get("payload").cloned().unwrap_or(Value::Null),
            }));
        }
        for row in query_rows_opt(
            &conn,
            &format!(
                "SELECT thread_id, item_id, text FROM conversation_search_documents \
                 WHERE text LIKE ? ORDER BY thread_id ASC, item_id ASC LIMIT {SEARCH_LIMIT}"
            ),
            &[pattern.as_str()],
        ) {
            results.push(json!({
                "type": "conversation",
                "threadId": row.get("thread_id").cloned().unwrap_or(Value::Null),
                "itemId": row.get("item_id").cloned().unwrap_or(Value::Null),
                "text": row.get("text").cloned().unwrap_or(Value::Null),
            }));
        }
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
        for row in &rows {
            let kind = row.get("kind").cloned().unwrap_or(Value::Null);
            let events = row.get("events").and_then(Value::as_i64).unwrap_or(0);
            total_events += events;
            if let Some(name) = kind.as_str() {
                by_kind.insert(name.to_owned(), json!(events));
            }
            kinds.push(json!({
                "kind": kind,
                "events": events,
                "totalValue": row.get("total_value").cloned().unwrap_or(Value::Null),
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
        Ok(json!({
            "ledger": rows.clone(),
            "entries": rows,
            "count": count,
            "totalLastCounter": total,
            "totalTokens": total,
            "schemaVersion": poracode_hostdb_writer::migrations::read_stored_schema_version(&conn),
        }))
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

/// Runtime items for one thread on the caller's locked connection.
fn thread_items_locked(conn: &Connection, thread_id: &str) -> Result<Vec<Value>, String> {
    query_rows(
        conn,
        "SELECT * FROM thread_runtime_items WHERE thread_id = ? ORDER BY position ASC",
        &[thread_id],
    )
}

/// Completed turns for one thread on the caller's locked connection.
fn thread_turns_locked(conn: &Connection, thread_id: &str) -> Result<Vec<Value>, String> {
    query_rows(
        conn,
        "SELECT * FROM thread_completed_turns WHERE thread_id = ? ORDER BY idx ASC",
        &[thread_id],
    )
}

/// Run a `SELECT` and map every row to a JSON object keyed by column name.
/// Blob values render as lowercase hex (the writer's convention).
fn query_rows(conn: &Connection, sql: &str, params: &[&str]) -> Result<Vec<Value>, String> {
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let names: Vec<String> = stmt
        .column_names()
        .iter()
        .map(|n| (*n).to_string())
        .collect();
    let mut rows = Vec::new();
    let row_iter = stmt
        .query(rusqlite::params_from_iter(params.iter()))
        .map_err(|e| e.to_string())?;
    for row in row_iter.mapped(move |row| {
        let mut map = Map::new();
        for (index, name) in names.iter().enumerate() {
            let raw: rusqlite::types::Value =
                row.get(index).unwrap_or(rusqlite::types::Value::Null);
            map.insert(name.clone(), sqlite_value_to_json(&raw));
        }
        Ok(Value::Object(map))
    }) {
        rows.push(row.map_err(|e| e.to_string())?);
    }
    Ok(rows)
}

/// [`query_rows`] that yields no rows when the query cannot run (the table or
/// column is absent on some schema vintage); search/stat reads degrade to
/// empty instead of failing the whole request.
fn query_rows_opt(conn: &Connection, sql: &str, params: &[&str]) -> Vec<Value> {
    query_rows(conn, sql, params).unwrap_or_default()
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
        .and_then(|parsed| parsed.as_object().cloned())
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

/// The stored scheduled task row (camelCase aliases), or `Null` when absent.
fn schedule_row_locked(conn: &Connection, schedule_id: &str) -> Value {
    query_rows(
        conn,
        "SELECT * FROM scheduled_tasks WHERE id = ?",
        &[schedule_id],
    )
    .ok()
    .and_then(|rows| rows.into_iter().next())
    .map(with_camel_aliases)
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

/// Notes rendering on the caller's locked connection. The revision digest
/// replicates the writer's `notes_row_revision` so a CAS `baseRevision`
/// round-trips between GET and the compare-and-set op.
fn project_notes_locked(conn: &Connection, project_id: &str) -> Value {
    let has_revision = poracode_hostdb_writer::migrations::column_names(conn, "project_notes")
        .contains("revision");
    let sql = if has_revision {
        "SELECT project_id, doc, todos, updated_at, revision FROM project_notes WHERE project_id = ?"
    } else {
        "SELECT project_id, doc, todos, updated_at FROM project_notes WHERE project_id = ?"
    };
    let row = query_rows(conn, sql, &[project_id])
        .ok()
        .and_then(|rows| rows.into_iter().next());
    let Some(row) = row else {
        return json!({
            "projectId": project_id,
            "doc": Value::Null,
            "todos": [],
            "updatedAt": "",
            "revision": Value::Null,
        });
    };
    let text = |key: &str| row.get(key).and_then(Value::as_str).map(str::to_owned);
    let doc_raw = text("doc");
    let todos_raw = text("todos").unwrap_or_else(|| "[]".to_owned());
    let updated_at = text("updated_at").unwrap_or_default();
    let stored_revision = text("revision");
    let doc = doc_raw
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .unwrap_or(Value::Null);
    let todos = serde_json::from_str::<Value>(&todos_raw)
        .ok()
        .filter(Value::is_array)
        .unwrap_or_else(|| Value::Array(vec![]));
    let payload = Value::Array(vec![
        stored_revision.clone().map_or(Value::Null, Value::String),
        Value::String(updated_at.clone()),
        doc_raw.clone().map_or(Value::Null, Value::String),
        Value::String(todos_raw),
    ]);
    let mut hasher = Sha256::new();
    hasher.update(payload.to_string().as_bytes());
    let revision = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    json!({
        "projectId": project_id,
        "doc": doc,
        "todos": todos,
        "updatedAt": updated_at,
        "revision": revision,
    })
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
fn with_camel_aliases(mut row: Value) -> Value {
    let Some(map) = row.as_object().cloned() else {
        return row;
    };
    let mut out = map.clone();
    for (key, value) in &map {
        let camel = snake_to_camel(key);
        if camel != *key {
            out.insert(camel, value.clone());
        }
    }
    if map.contains_key("location_kind") {
        let text = |key: &str| map.get(key).cloned().unwrap_or(Value::Null);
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
    row = Value::Object(out);
    row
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
}
