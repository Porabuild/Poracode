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

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rusqlite::{Connection, OptionalExtension};
use serde_json::{Map, Value, json};

use poracode_hostdb_writer::migrations::transforms::sqlite_value_to_json;
use poracode_hostdb_writer::writer::{OpError, RuntimeEpoch, execute_op};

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
/// Why a shared-settings update was refused.
#[derive(Debug, Clone)]
pub enum SettingsUpdateError {
    /// The caller's expected version is stale.
    Conflict { current_version: i64 },
    /// The patch was invalid.
    Invalid(String),
    /// The settings could not be read or persisted.
    Storage,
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

pub(crate) struct RuntimeGapState {
    pub gap: Option<Value>,
    pub notice: Option<Value>,
    pub acknowledged_token: Option<String>,
}

fn runtime_episode(value: &str) -> Option<uuid::Uuid> {
    // The wire format accepts hyphenated UUIDs only, in either case.
    if value.len() != 36 {
        return None;
    }
    uuid::Uuid::parse_str(value).ok()
}

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

fn validate_runtime_numbers(values: &[i64]) -> Result<(), String> {
    if values.iter().all(|n| (0..=MAX_SAFE_INTEGER).contains(n)) {
        Ok(())
    } else {
        Err("invalid runtime notice counter or timestamp".to_owned())
    }
}

pub(crate) fn valid_runtime_notice_token(token: &str) -> bool {
    if let Some(id) = token.strip_prefix("gap2:e") {
        return runtime_episode(id).is_some();
    }
    token.strip_prefix("gap2:s").is_some_and(|epoch| {
        epoch
            .parse::<u64>()
            .is_ok_and(|value| value <= MAX_SAFE_INTEGER as u64 && value.to_string() == epoch)
    })
}

// Keep the wire vocabulary in sync with src/shared/runtimeHistoryNotice.ts.
fn runtime_notice_reason(reason: &str) -> &str {
    match reason {
        "thread-events" | "thread-bytes" | "global-events" | "global-bytes" | "oversize"
        | "age" | "degraded" | "rebase-dropped" | "shutdown" | "unclean-epoch" => reason,
        _ => "degraded",
    }
}

/// Row data needed by the runtime gap acknowledgement.
#[derive(Debug, Clone)]

pub struct RuntimeGapAckInputs {
    pub episode_id: String,
    pub reason: String,
    pub refused_events: i64,
    pub refused_bytes: i64,
    pub current_epoch: i64,
}

#[derive(Default)]
struct RuntimeEvidence {
    owner: RuntimeEpoch,
    // At most one counter pair per affected thread, never the event payloads.
    pending: HashMap<String, (usize, usize)>,
}

const DB_BUSY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

impl RuntimeEvidence {
    fn record_refusal(
        &mut self,
        conn: &Connection,
        thread_id: &str,
        events: &[Value],
    ) -> Result<(), String> {
        let (count, bytes) = self.pending.entry(thread_id.to_owned()).or_default();
        *count += events.len();
        *bytes += crate::events::serialized_json_len(events);
        self.retry_gap(conn, thread_id)
    }

    fn retry_gap(&mut self, conn: &Connection, thread_id: &str) -> Result<(), String> {
        if !self.pending.contains_key(thread_id) {
            return Ok(());
        }
        // Pending evidence already fences replay. Even the first refusal
        // must not wait a second full busy timeout after a failed write.
        // The connection mutex excludes other users until we restore the timeout.
        conn.busy_timeout(std::time::Duration::ZERO)
            .map_err(|e| e.to_string())?;
        let retry = self.persist_gap(conn, thread_id);
        conn.busy_timeout(DB_BUSY_TIMEOUT)
            .map_err(|e| e.to_string())?;
        retry
    }

    fn persist_gap(&mut self, conn: &Connection, thread_id: &str) -> Result<(), String> {
        let Some(&(count, bytes)) = self.pending.get(thread_id) else {
            return Ok(());
        };
        let RuntimeEpoch::Armed(epoch) = self.owner else {
            return Err("runtime persistence unavailable".into());
        };
        self.owner
            .record(
                conn,
                &json!({
                    "currentEpoch":epoch,"threadId":thread_id,"reason":"degraded",
                    "refusedEvents":count,"refusedBytes":bytes,
                }),
            )
            .map_err(|err| err.message)?;
        self.pending.remove(thread_id);
        Ok(())
    }
}

const STATE_BATCH_EVENTS: usize = 256;
const STATE_BATCH_BYTES: usize = 4 * 1024 * 1024;

#[derive(Default)]
struct PendingStates {
    events: Vec<Value>,
    overflow: Option<Connection>,
    purge_missing: bool,
    purge_threads: HashSet<String>,
    failed: bool,
    bytes: usize,
    worker: Option<std::thread::JoinHandle<()>>,
    closed: bool,
}

impl PendingStates {
    fn is_empty(&self) -> bool {
        self.events.is_empty() && self.overflow.is_none()
    }

    fn spill(&mut self, event: &Value) -> Result<(), String> {
        // Keep the main writer independent of the temporary database. SQLite
        // removes it on close. Limit the file to 64 MiB with a 256 KiB cache.
        if self.overflow.is_none() {
            let scratch = Connection::open("").map_err(|e| e.to_string())?;
            scratch
                .execute_batch(
                    "PRAGMA page_size=4096;
                 PRAGMA max_page_count=16384;
                 PRAGMA cache_size=-256;
                 CREATE TABLE states(thread_id TEXT NOT NULL, payload BLOB NOT NULL);
                 CREATE INDEX states_thread ON states(thread_id);",
                )
                .map_err(|e| e.to_string())?;
            self.overflow = Some(scratch);
        }
        let scratch = self.overflow.as_ref().ok_or("Missing state spill")?;
        let payload = serde_json::to_vec(event).map_err(|e| e.to_string())?;
        scratch
            .execute(
                "INSERT INTO states(thread_id,payload) VALUES (?,?)",
                rusqlite::params![event["threadId"].as_str(), payload],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn purge_overflow(&mut self, conn: &Connection) -> Result<(), String> {
        let Some(scratch) = &self.overflow else {
            self.purge_missing = false;
            self.purge_threads.clear();
            return Ok(());
        };
        if !self.purge_missing && self.purge_threads.is_empty() {
            return Ok(());
        }
        let result = (|| -> rusqlite::Result<()> {
            let mut delete = scratch.prepare("DELETE FROM states WHERE thread_id=?")?;
            for id in &self.purge_threads {
                delete.execute([id])?;
            }
            if self.purge_missing {
                let mut exists = conn.prepare("SELECT 1 FROM threads WHERE id=?")?;
                let mut query = scratch.prepare(
                    "SELECT DISTINCT thread_id FROM states WHERE thread_id >= ? ORDER BY thread_id LIMIT ?",
                )?;
                let mut lower_bound = String::new();
                loop {
                    let mut ids = query
                        .query_map(
                            rusqlite::params![lower_bound, STATE_BATCH_EVENTS as i64],
                            |row| row.get::<_, String>(0),
                        )?
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    for id in &ids {
                        if exists.query_row([id], |_| Ok(())).optional()?.is_none() {
                            delete.execute([id])?;
                        }
                    }
                    if ids.len() < STATE_BATCH_EVENTS {
                        break;
                    }
                    lower_bound = ids.pop().unwrap_or_default();
                    lower_bound.push('\0');
                }
            }
            Ok(())
        })();
        if result.is_ok() {
            self.purge_missing = false;
            self.purge_threads.clear();
        }
        result.map_err(|e| e.to_string())
    }

    fn refill(&mut self) -> Result<(), String> {
        let Some(scratch) = &self.overflow else {
            return Ok(());
        };
        let mut batch = Vec::new();
        let mut size = 0;
        let mut last = 0i64;
        {
            let mut query = scratch
                .prepare("SELECT rowid, payload FROM states ORDER BY rowid LIMIT ?")
                .map_err(|e| e.to_string())?;
            let mut rows = query
                .query([STATE_BATCH_EVENTS as i64])
                .map_err(|e| e.to_string())?;
            while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                let payload = row
                    .get_ref(1)
                    .map_err(|e| e.to_string())?
                    .as_blob()
                    .map_err(|e| e.to_string())?;
                if size + payload.len() > STATE_BATCH_BYTES {
                    break;
                }
                batch.push(serde_json::from_slice(payload).map_err(|e| e.to_string())?);
                size += payload.len();
                last = row.get(0).map_err(|e| e.to_string())?;
            }
        }
        if batch.is_empty() {
            self.overflow = None;
        } else {
            scratch
                .execute("DELETE FROM states WHERE rowid <= ?", [last])
                .map_err(|e| e.to_string())?;
            self.events = batch;
            self.bytes = size;
        }
        Ok(())
    }
}

/// The embedded host database: one migrated SQLite connection behind a mutex.
pub struct EmbeddedDb {
    conn: Mutex<Connection>,
    // Always acquired after conn, so accepted states cannot overtake each other.
    pending_states: Mutex<PendingStates>,
    schedule_revision: Mutex<u64>,
    schedule_wakeup: std::sync::Condvar,
    pr_watch_wakeup: (Mutex<bool>, std::sync::Condvar),
    notice_generation: std::sync::atomic::AtomicU64,
    // Always acquired after the connection lock.
    runtime: Mutex<RuntimeEvidence>,
    profile: Mutex<poracode_hostdb_writer::reader::profile::Rollups>,
}

impl EmbeddedDb {
    /// Open (creating if needed) and migrate the database at `path`.
    pub fn open(path: &Path) -> Result<Self, String> {
        let conn = poracode_hostdb_writer::migrations::open_and_migrate(path)?;
        let _ = conn.busy_timeout(DB_BUSY_TIMEOUT);
        Ok(EmbeddedDb {
            conn: Mutex::new(conn),
            pending_states: Mutex::default(),
            schedule_revision: Mutex::default(),
            schedule_wakeup: std::sync::Condvar::new(),
            pr_watch_wakeup: Default::default(),
            notice_generation: std::sync::atomic::AtomicU64::new(0),
            runtime: Mutex::default(),
            profile: Mutex::default(),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn managed_custody_session(
        &self,
        path: &Path,
    ) -> Result<poracode_hostdb_writer::writer::custody::ManagedCustodySession, String> {
        poracode_hostdb_writer::writer::custody::ManagedCustodySession::new(&self.lock(), path)
            .map_err(|e| e.to_string())
    }

    // A later catalog mutation must never overtake a deferred state update.
    fn drain_states(&self, conn: &Connection, wait: bool) -> Result<(), String> {
        let mut pending = self
            .pending_states
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        self.flush_pending_states(conn, &mut pending, wait)?;
        if !wait || pending.is_empty() {
            Ok(())
        } else {
            Err("Thread state writer is busy.".into())
        }
    }

    pub(crate) fn schedule_revision(&self) -> u64 {
        *self
            .schedule_revision
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn wake_schedules(&self) {
        let mut revision = self
            .schedule_revision
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *revision = revision.wrapping_add(1);
        self.schedule_wakeup.notify_all();
    }

    pub(crate) fn wait_for_schedules(
        &self,
        revision: u64,
        deadline: Option<u64>,
        shutdown: &std::sync::atomic::AtomicBool,
    ) {
        let mut current = self
            .schedule_revision
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        while *current == revision && !shutdown.load(std::sync::atomic::Ordering::Acquire) {
            if let Some(deadline) = deadline {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
                if now >= deadline {
                    break;
                }
                // Recheck wall time after clock changes without rereading SQLite.
                let delay = std::time::Duration::from_millis((deadline - now).min(15_000));
                current = self
                    .schedule_wakeup
                    .wait_timeout(current, delay)
                    .unwrap_or_else(|e| e.into_inner())
                    .0;
            } else {
                current = self
                    .schedule_wakeup
                    .wait(current)
                    .unwrap_or_else(|e| e.into_inner());
            }
        }
    }

    /// Current `app_state.schema_version` (0 when unreadable).
    pub fn schema_version(&self) -> i64 {
        let conn = self.lock();
        schema_version_locked(&conn)
    }

    /// Arm the singleton `runtime_persistence_epoch` row on startup, advancing
    /// the epoch counter so live hosts and E2E gates observe `armed = 1`.
    pub fn arm_runtime_persistence_epoch(&self) -> Result<i64, String> {
        let conn = self.lock();
        poracode_hostdb_writer::migrations::validate_managed_profile(&conn)?;
        self.runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .owner
            .arm(&conn)
            .map_err(|e| e.message)?
            .as_i64()
            .ok_or_else(|| "invalid runtime epoch".into())
    }

    /// Reconcile the previous supervisor before admitting work. A direct host
    /// lacks a journal and cannot release an existing custody error.
    pub fn reconcile_startup_threads(
        &self,
        blocked: &HashSet<String>,
        managed: bool,
    ) -> Result<(), String> {
        let only = if managed {
            None
        } else {
            let conn = self.lock();
            let mut query = conn
                .prepare("SELECT id FROM threads WHERE status NOT IN ('inactive', 'error')")
                .map_err(|e| e.to_string())?;
            let ids = query
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            if ids.is_empty() {
                return Ok(());
            }
            Some(ids)
        };
        self.execute_op(
            "mark_live_threads_inactive",
            &json!({
                "onlyThreadIds": only,
                "pendingStopThreadIds": [],
                "custodyBlockedThreadIds": blocked,
            }),
        )
        .map_err(|error| error.message)?;
        Ok(())
    }

    /// Touch each durable thread before admitting its first event in this boot.
    pub(crate) fn touch_runtime_thread(&self, thread_id: &str) -> Result<(), String> {
        let conn = self.lock();
        let runtime = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        let RuntimeEpoch::Armed(epoch) = runtime.owner else {
            return Ok(());
        };
        let mut query = conn.prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM thread_runtime_epoch_touches WHERE thread_id=? AND epoch=?)"
        ).map_err(|e| e.to_string())?;
        let touched = query
            .query_row(rusqlite::params![thread_id, epoch], |row| {
                row.get::<_, bool>(0)
            })
            .map_err(|e| e.to_string())?;
        if !touched {
            let previous_busy: i64 = conn
                .pragma_query_value(None, "busy_timeout", |row| row.get(0))
                .map_err(|e| e.to_string())?;
            conn.busy_timeout(std::time::Duration::from_millis(250))
                .map_err(|e| e.to_string())?;
            let result = runtime.owner.touch(
                &conn,
                &json!({"currentEpoch":epoch, "threadIds":[thread_id]}),
            );
            conn.busy_timeout(std::time::Duration::from_millis(previous_busy.max(0) as u64))
                .map_err(|e| e.to_string())?;
            result.map_err(|e| e.message)?;
        }
        Ok(())
    }

    pub(crate) fn record_runtime_admission_failure(
        &self,
        thread_id: &str,
        events: &[Value],
        bus: &EventBus,
    ) -> Result<(), String> {
        let conn = self.lock();
        let exists = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?)",
                [thread_id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(|e| e.to_string());
        if matches!(exists, Ok(false)) {
            return Ok(());
        }
        bus.invalidate_thread_history(thread_id);
        let mut runtime = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        runtime.record_refusal(&conn, thread_id, events)?;
        exists.map(|_| ())
    }

    pub(crate) fn notice_generation(&self) -> u64 {
        self.notice_generation
            .load(std::sync::atomic::Ordering::Acquire)
    }

    pub(crate) fn lookup_notice(&self, thread_id: &str) -> (u64, Result<bool, String>) {
        let conn = self.lock();
        let found = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM thread_runtime_gap_notices WHERE thread_id=?)",
                [thread_id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(|e| e.to_string());
        (self.notice_generation(), found)
    }

    /// Dispatch one writer op (the same surface the standalone
    /// `poracode-hostdb-writer` process exposes) against the embedded
    /// connection.
    pub fn execute_op(&self, op: &str, params: &Value) -> Result<Value, OpError> {
        let conn = self.lock();
        if matches!(
            op,
            "read_profile_core_rollup"
                | "read_profile_token_rollup"
                | "read_profile_core_stats"
                | "read_profile_token_stats"
        ) {
            return self
                .profile
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .read(&conn, op, params);
        }
        if matches!(
            op,
            "sync_all"
                | "sync_changes"
                | "mark_live_threads_inactive"
                | "upsert_thread"
                | "catalog_thread_patch"
                | "set_threads_done"
                | "touch_thread_updated_at"
        ) {
            self.drain_states(&conn, true).map_err(OpError::err)?;
        } else if matches!(op, "read_thread" | "read_threads")
            // Compact file projections consult thread status to decide whether
            // the current turn's file bodies may be deferred.
            || (op == "read_bounded_history_items"
                && params.get("compactDetails") == Some(&Value::Bool(true))
                && params.get("deferFileChangeBodies") == Some(&Value::Bool(true))
                && params.get("threadTurnActive").and_then(Value::as_bool).is_none())
        {
            self.drain_states(&conn, false).map_err(OpError::err)?;
        }
        let result = execute_op(&conn, op, params);
        if result.is_ok()
            && matches!(
                op,
                "upsert_pr_watch" | "upsert_pr_watch_reviewed" | "delete_pr_watch"
            )
        {
            self.wake_pr_watches();
        }
        if result.is_ok()
            && matches!(
                op,
                "upsert_schedule"
                    | "upsert_schedule_reviewed"
                    | "change_schedule_timer"
                    | "delete_schedule"
                    | "patch_schedule_runtime"
                    | "sync_all"
                    | "sync_changes"
            )
        {
            self.wake_schedules();
        }
        let deleted = result.as_ref().is_ok_and(|receipt| {
            matches!(op, "delete_project" | "delete_thread")
                || matches!(
                    op,
                    "delete_project_reviewed"
                        | "delete_thread_reviewed"
                        | "sync_changes"
                        | "sync_all"
                ) && receipt["deletedIds"]
                    .as_array()
                    .is_some_and(|ids| !ids.is_empty())
        });
        if deleted {
            self.forget_deleted_runtime_evidence(&conn);
        }
        if deleted || (op == "acknowledge_runtime_gap" && result.is_ok()) {
            self.notice_generation
                .fetch_add(1, std::sync::atomic::Ordering::Release);
        }
        result
    }

    fn forget_deleted_runtime_evidence(&self, conn: &Connection) {
        let mut pending = self
            .pending_states
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let deleted = |id: &str| {
            matches!(
                conn.query_row("SELECT 1 FROM threads WHERE id=?", [id], |_| Ok(())),
                Err(rusqlite::Error::QueryReturnedNoRows)
            )
        };
        if pending.overflow.is_some() {
            pending.purge_missing = true;
            if pending.purge_overflow(conn).is_err() {
                eprintln!("could not purge deleted thread states from temporary storage");
            }
        }
        pending
            .events
            .retain(|event| !event["threadId"].as_str().is_some_and(deleted));
        pending.bytes = pending
            .events
            .iter()
            .map(crate::events::serialized_json_len)
            .sum();
        let mut runtime = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        // A successful delete cascades to durable evidence. Retain the
        // in-memory counters unless absence is confirmed under the same lock.
        runtime.pending.retain(|id, _| !deleted(id));
    }

    /// Clean shutdown: TRUNCATE-checkpoint the WAL so the next open sees a
    /// quiescent file. WAL mode is deliberately kept (see `migrations::
    /// clean_shutdown`); SQLite removes the sidecars on the true last close.
    pub fn clean_shutdown(&self) {
        let worker = {
            let _conn = self.lock();
            let mut pending = self
                .pending_states
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            pending.closed = true;
            pending.worker.take()
        };
        if let Some(worker) = worker {
            worker.thread().unpark();
            let _ = worker.join();
        }
        let conn = self.lock();
        if self.drain_states(&conn, true).is_err()
            || self
                .pending_states
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .failed
        {
            eprintln!("thread states could not be persisted; retaining crash evidence");
            let mut runtime = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            for id in runtime.pending.keys().cloned().collect::<Vec<_>>() {
                let _ = runtime.retry_gap(&conn, &id);
            }
            if !runtime.pending.is_empty() {
                eprintln!("runtime refusals could not be persisted");
            }
            poracode_hostdb_writer::migrations::clean_shutdown(&conn);
            return;
        }
        let mut runtime = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        if let RuntimeEpoch::Armed(epoch) = runtime.owner {
            let pending: Vec<_> = runtime.pending.iter().map(|(id, (count, bytes))| json!({
                "threadId":id, "reason":"degraded", "refusedEvents":count, "refusedBytes":bytes,
            })).collect();
            if runtime
                .owner
                .close(&conn, &json!({"currentEpoch":epoch,"pending":pending}))
                .is_err()
            {
                eprintln!("runtime evidence could not be retired; retaining crash evidence");
            } else {
                runtime.pending.clear();
            }
        }
        poracode_hostdb_writer::migrations::clean_shutdown(&conn);
    }

    /// Whether a thread row exists (history endpoints 404 without one).
    pub fn thread_exists(&self, thread_id: &str) -> bool {
        thread_exists_locked(&self.lock(), thread_id).unwrap_or(false)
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

    /// Keep both authorization reads under the same lock without materializing
    /// the thread catalog or its configs for every project procedure.
    pub(crate) fn workspace_location_rows(&self) -> Result<(Vec<Value>, Vec<Value>), String> {
        let conn = self.lock();
        let projects = query_rows(
            &conn,
            "SELECT id, location_kind, location_path, location_distro, location_linux_path, \
                    location_unc_path FROM projects ORDER BY sort_order, id",
            &[],
        )?;
        let worktrees = query_rows(
            &conn,
            "SELECT project_id AS projectId, worktree_path AS worktreePath FROM threads \
             WHERE worktree_path <> '' ORDER BY sort_order, id",
            &[],
        )?;
        drop(conn);
        Ok((
            projects.into_iter().map(with_camel_aliases).collect(),
            worktrees,
        ))
    }

    /// Threads in catalog order, optionally narrowed to one project.
    pub fn threads(&self, project_id: Option<&str>) -> Result<Value, String> {
        let conn = self.lock();
        self.drain_states(&conn, false)?;
        threads_locked(&conn, project_id)
    }

    /// Combined snapshot: `{ projects, threads, schemaVersion }`. One mutex
    /// acquisition keeps the three reads on one consistent snapshot even
    /// while another thread dispatches `execute_op`.
    pub fn snapshot(&self) -> Result<Value, String> {
        let conn = self.lock();
        self.drain_states(&conn, false)?;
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
        if !thread_exists_locked(&conn, thread_id)? {
            return Ok(None);
        }
        let (rows, bytes) = thread_items_locked(&conn, thread_id)?;
        shrink_sqlite_memory_locked(&conn, bytes);
        drop(conn);
        trim_allocator_after_large_read(bytes);
        Ok(Some(Value::Object(Map::from_iter([
            ("threadId".to_owned(), Value::from(thread_id)),
            ("items".to_owned(), Value::Array(rows)),
        ]))))
    }

    /// Completed turns for one thread (`thread_completed_turns`, index order).
    /// `None` when the thread row is absent (the endpoint answers 404).
    pub fn thread_turns(&self, thread_id: &str) -> Result<Option<Value>, String> {
        let conn = self.lock();
        if !thread_exists_locked(&conn, thread_id)? {
            return Ok(None);
        }
        let (rows, bytes) = thread_turns_locked(&conn, thread_id)?;
        shrink_sqlite_memory_locked(&conn, bytes);
        drop(conn);
        let turns = Value::Array(rows);
        trim_allocator_after_large_read(bytes);
        Ok(Some(Value::Object(Map::from_iter([
            ("threadId".to_owned(), Value::from(thread_id)),
            ("turns".to_owned(), turns.clone()),
            ("completedTurns".to_owned(), turns),
        ]))))
    }

    /// Full thread history: the thread row plus its runtime items and
    /// completed turns, all from one locked snapshot. `None` when the thread
    /// row is absent (the endpoint answers 404).
    pub fn thread_history(&self, thread_id: &str) -> Result<Option<Value>, String> {
        let conn = self.lock();
        self.drain_states(&conn, false)?;
        let Some(thread) = thread_row_locked(&conn, thread_id)? else {
            return Ok(None);
        };
        let (items, item_bytes) = thread_items_locked(&conn, thread_id)?;
        let (turns, turn_bytes) = thread_turns_locked(&conn, thread_id)?;
        let total_bytes = item_bytes.saturating_add(turn_bytes);
        shrink_sqlite_memory_locked(&conn, total_bytes);
        drop(conn);
        let turns = Value::Array(turns);
        trim_allocator_after_large_read(total_bytes);
        Ok(Some(Value::Object(Map::from_iter([
            ("threadId".to_owned(), Value::from(thread_id)),
            ("thread".to_owned(), thread),
            ("items".to_owned(), Value::Array(items)),
            ("turns".to_owned(), turns.clone()),
            ("completedTurns".to_owned(), turns),
        ]))))
    }

    pub fn read_runtime_gap_and_notice(
        &self,
        thread_id: &str,
    ) -> Result<(Option<Value>, Option<Value>), String> {
        let state = self.read_runtime_gap_state(thread_id)?;
        Ok((state.gap, state.notice))
    }

    pub(crate) fn read_runtime_gap_state(
        &self,
        thread_id: &str,
    ) -> Result<RuntimeGapState, String> {
        let conn = self.lock();
        self.runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retry_gap(&conn, thread_id)?;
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
        // A previous boot's touch alone is not proof of lost history. The
        // persisted episode UUID remains exact across owner epoch changes.
        let gap = match gap_row {
            Some((Some(episode), reason, refused_events, refused_bytes, _, created_at))
                if let Some(episode) = runtime_episode(&episode) =>
            {
                validate_runtime_numbers(&[refused_events, refused_bytes, created_at])?;
                Some(json!({
                    "token": format!("gap2:e{episode}"),
                    "source": "exact",
                    "reason": runtime_notice_reason(&reason),
                    "refusedEvents": refused_events,
                    "refusedBytes": refused_bytes,
                    "createdAt": created_at,
                }))
            }
            Some(_) => return Err("invalid runtime gap identity".to_owned()),
            None => None,
        };
        let notice_row = conn
            .query_row(
                "SELECT source, reason, refused_events, refused_bytes, acknowledged_count, \
             first_acknowledged_at, last_acknowledged_at, acknowledged_token \
             FROM thread_runtime_gap_notices WHERE thread_id = ?",
                [thread_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, i64>(5)?,
                        row.get::<_, i64>(6)?,
                        row.get::<_, String>(7)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| format!("sqlite error: {e}"))?;
        let (notice, acknowledged_token) =
            if let Some((source, reason, events, bytes, count, first, last, token)) = notice_row {
                validate_runtime_numbers(&[events, bytes, count, first, last])?;
                if count == 0 {
                    return Err("invalid runtime notice acknowledgement count".to_owned());
                }
                if !matches!(source.as_str(), "exact" | "suspect")
                    || !valid_runtime_notice_token(&token)
                {
                    return Err("invalid runtime notice identity".to_owned());
                }
                (
                    Some(json!({
                        "kind": "history-incomplete",
                        "source": source,
                        "reason": runtime_notice_reason(&reason),
                        "refusedEvents": events,
                        "refusedBytes": bytes,
                        "acknowledgedCount": count,
                        "firstAcknowledgedAt": first,
                        "lastAcknowledgedAt": last,
                    })),
                    Some(token),
                )
            } else {
                (None, None)
            };
        Ok(RuntimeGapState {
            gap,
            notice,
            acknowledged_token,
        })
    }

    /// Read raw parameters needed by `acknowledge_runtime_gap` when matching the
    /// open gap row in `thread_runtime_gaps`. Arms `runtime_persistence_epoch`
    /// if currently unarmed so durable acknowledgement can succeed.
    pub fn read_runtime_gap_ack_inputs(
        &self,
        thread_id: &str,
    ) -> Result<Option<RuntimeGapAckInputs>, String> {
        let conn = self.lock();
        self.runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retry_gap(&conn, thread_id)?;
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
        let (mut current_epoch, armed): (i64, i64) = conn
            .query_row(
                "SELECT epoch, armed FROM runtime_persistence_epoch WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| format!("sqlite error: {e}"))?
            .unwrap_or((0, 0));
        let Some((Some(episode_id), reason, refused_events, refused_bytes, gap_epoch)) = row else {
            return Ok(None);
        };
        validate_runtime_numbers(&[refused_events, refused_bytes])?;
        let episode = runtime_episode(&episode_id).ok_or("invalid runtime gap identity")?;
        if armed == 0 {
            let next_epoch = current_epoch.max(gap_epoch).max(1);
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| i64::try_from(d.as_millis()).unwrap_or(0))
                .unwrap_or(0);
            conn.execute(
                "UPDATE runtime_persistence_epoch SET epoch = ?, armed = 1, armed_at = ? WHERE id = 1",
                rusqlite::params![next_epoch, now_ms],
            ).map_err(|e|e.to_string())?;
            current_epoch = next_epoch;
        }
        Ok(Some(RuntimeGapAckInputs {
            episode_id: episode.to_string(),
            reason: runtime_notice_reason(&reason).to_owned(),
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
        self.drain_states(&conn, true)?;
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
        self.drain_states(&conn, false)?;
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

    // Take the writer reservation before reading existing configuration. A
    // different process holding SQLite's writer lock must not stall the event pump.
    fn write_states(
        &self,
        conn: &Connection,
        events: &[Value],
        wait: bool,
    ) -> Result<Option<bool>, String> {
        let result = (|| -> rusqlite::Result<bool> {
            if !wait {
                conn.busy_timeout(std::time::Duration::ZERO)?;
            }
            let transaction = rusqlite::Transaction::new_unchecked(
                conn,
                rusqlite::TransactionBehavior::Immediate,
            );
            if !wait {
                conn.busy_timeout(DB_BUSY_TIMEOUT)?;
            }
            let tx = transaction?;
            let mut applied = false;
            for event in events {
                applied |= Self::apply_thread_state(&tx, event)?;
            }
            tx.commit()?;
            Ok(applied)
        })();
        let applied = match result {
            Ok(applied) => applied,
            Err(e) if crate::ownership::is_busy_or_locked(&e) => return Ok(None),
            // SQLITE_FULL rolls back the transaction. Preserve the batch for
            // the bounded retry queue until capacity returns.
            Err(e) if e.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull) => {
                return Ok(None);
            }
            Err(e) => return Err(e.to_string()),
        };
        for event in events {
            if event["status"] == "error"
                && let Some(id) = event["threadId"].as_str()
                && self
                    .runtime
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .retry_gap(conn, id)
                    .is_err()
            {
                eprintln!("runtime gap counts remain pending");
            }
        }
        Ok(Some(applied))
    }

    fn flush_pending_states(
        &self,
        conn: &Connection,
        pending: &mut PendingStates,
        wait: bool,
    ) -> Result<(), String> {
        let mut failure = None;
        loop {
            pending.purge_overflow(conn)?;
            if pending.events.is_empty() {
                pending.refill()?;
                if pending.events.is_empty() {
                    break;
                }
            }
            if let Err(err) = self.flush_state_batch(conn, pending, wait) {
                failure.get_or_insert(err);
            }
            if !pending.events.is_empty() || pending.overflow.is_none() {
                break;
            }
        }
        failure.map_or(Ok(()), Err)
    }

    fn flush_state_batch(
        &self,
        conn: &Connection,
        pending: &mut PendingStates,
        wait: bool,
    ) -> Result<(), String> {
        match self.write_states(conn, &pending.events, wait) {
            Ok(None) => return Ok(()),
            Ok(Some(_)) => {
                pending.events.clear();
                pending.bytes = 0;
                return Ok(());
            }
            Err(_) => {}
        }

        // The batch rolled back. Isolate a failing thread so its updates
        // cannot discard other threads' states or be overtaken by its own.
        let mut events = std::mem::take(&mut pending.events).into_iter();
        let mut failed_threads = HashSet::new();
        let mut error = None;
        pending.bytes = 0;
        while let Some(event) = events.next() {
            let id = event["threadId"].as_str().unwrap_or_default();
            if failed_threads.contains(id) {
                continue;
            }
            match self.write_states(conn, std::slice::from_ref(&event), false) {
                Ok(Some(_)) => {}
                Ok(None) => {
                    pending.events.push(event);
                    pending.events.extend(events.filter(|event| {
                        !failed_threads.contains(event["threadId"].as_str().unwrap_or_default())
                    }));
                    pending.bytes = pending
                        .events
                        .iter()
                        .map(crate::events::serialized_json_len)
                        .sum();
                    break;
                }
                Err(e) => {
                    failed_threads.insert(id.to_owned());
                    error.get_or_insert(e);
                    pending.failed = true;
                }
            }
        }
        if !failed_threads.is_empty() && pending.overflow.is_some() {
            pending.purge_threads.extend(failed_threads);
        }
        error.map_or(Ok(()), Err)
    }

    /// Accept a supervisor state in publication order, deferring on writer contention or a full disk.
    pub fn persist_thread_state_event(self: &Arc<Self>, event: &Value) -> Result<bool, String> {
        if !event["threadId"].is_string()
            || !event["status"].is_string()
            || !event["attention"].is_string()
        {
            return Ok(false);
        }
        let conn = self.lock();
        let mut pending = self
            .pending_states
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if pending.closed {
            return Err("Thread state persistence is closed.".into());
        }
        if event["threadId"]
            .as_str()
            .is_some_and(|id| pending.purge_threads.contains(id))
        {
            pending.failed = true;
            return Err("Thread state persistence failed for this thread.".into());
        }
        if pending.is_empty() {
            match self.write_states(&conn, std::slice::from_ref(event), false) {
                Ok(Some(applied)) => return Ok(applied),
                Ok(None) => {}
                Err(e) => {
                    pending.failed = true;
                    return Err(e);
                }
            }
        }
        let event = Value::Object(
            [
                "threadId",
                "status",
                "attention",
                "agentKind",
                "updatedAt",
                "canResumeWithConfig",
                "config",
                "sessionRef",
                "threadStatusSource",
                "errorMessage",
            ]
            .into_iter()
            .filter_map(|key| event.get(key).map(|v| (key.to_owned(), v.clone())))
            .collect(),
        );
        let size = crate::events::serialized_json_len(&event);

        if size > STATE_BATCH_BYTES {
            pending.failed = true;
            return Err("Thread state exceeds queue byte limit.".into());
        }
        if pending.overflow.is_none()
            && (pending.events.len() >= STATE_BATCH_EVENTS
                || pending.bytes.saturating_add(size) > STATE_BATCH_BYTES)
        {
            // Collapse only consecutive equivalent states per thread. An intervening
            // transition must survive so turn start and end times are recorded.
            let mut last = HashMap::<String, usize>::new();
            for current in std::mem::take(&mut pending.events) {
                if let Some(id) = current["threadId"].as_str() {
                    if let Some(&index) = last.get(id) {
                        let previous = &mut pending.events[index];
                        if let (Some(a), Some(b)) = (previous.as_object(), current.as_object())
                            && a.iter()
                                .filter(|(k, _)| k.as_str() != "updatedAt")
                                .eq(b.iter().filter(|(k, _)| k.as_str() != "updatedAt"))
                        {
                            if current["updatedAt"].as_str() > previous["updatedAt"].as_str() {
                                previous["updatedAt"] = current["updatedAt"].clone();
                            }
                            continue;
                        }
                    }
                    last.insert(id.to_owned(), pending.events.len());
                }
                pending.events.push(current);
            }
            pending.bytes = pending
                .events
                .iter()
                .map(crate::events::serialized_json_len)
                .sum();
        }
        // Once overflow starts, later updates must not overtake older rows.
        if pending.overflow.is_some()
            || pending.events.len() >= STATE_BATCH_EVENTS
            || pending.bytes.saturating_add(size) > STATE_BATCH_BYTES
        {
            if let Err(err) = pending.spill(&event) {
                pending.failed = true;
                return Err(err);
            }
            return Ok(true);
        }
        if pending.worker.is_none() {
            let db = Arc::downgrade(self);
            let worker = std::thread::Builder::new()
                .name("hostd-state-retry".into())
                .spawn(move || {
                    // SQLite has no cross-process unlock notification. Back off only
                    // while writes are pending, and exit as soon as the queue drains.
                    let mut delay = 20;
                    loop {
                        std::thread::park_timeout(std::time::Duration::from_millis(delay));
                        let Some(db) = db.upgrade() else { return };
                        let conn = db.lock();
                        let mut pending =
                            db.pending_states.lock().unwrap_or_else(|e| e.into_inner());
                        if !pending.closed
                            && db.flush_pending_states(&conn, &mut pending, false).is_err()
                        {
                            eprintln!("could not persist queued thread states");
                        }
                        if pending.closed || pending.is_empty() {
                            pending.worker = None;
                            return;
                        }
                        delay = (delay * 2).min(500);
                    }
                })
                .map_err(|e| {
                    pending.failed = true;
                    e.to_string()
                })?;
            pending.worker = Some(worker);
        }
        pending.events.push(event);
        pending.bytes += size;
        Ok(true)
    }

    fn apply_thread_state(conn: &Connection, event: &Value) -> rusqlite::Result<bool> {
        let Some(thread_id) = event.get("threadId").and_then(Value::as_str) else {
            return Ok(false);
        };
        let Some(status) = event.get("status").and_then(Value::as_str) else {
            return Ok(false);
        };
        let Some(attention) = event.get("attention").and_then(Value::as_str) else {
            return Ok(false);
        };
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
            .optional()?;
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
        )?;
        Ok(true)
    }

    pub(crate) fn legacy_shared_settings(&self) -> rusqlite::Result<Option<String>> {
        self.lock()
            .query_row(
                "SELECT value FROM app_state WHERE key = ?",
                [SETTINGS_KEY],
                |row| row.get(0),
            )
            .optional()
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
        let tx =
            rusqlite::Transaction::new_unchecked(&conn, rusqlite::TransactionBehavior::Immediate)
                .map_err(|_| SettingsUpdateError::Storage)?;
        let read_state = |key| -> Result<Option<String>, SettingsUpdateError> {
            tx.query_row("SELECT value FROM app_state WHERE key = ?", [key], |row| {
                row.get(0)
            })
            .optional()
            .map_err(|_| SettingsUpdateError::Storage)
        };
        let current_version = read_state(SETTINGS_VERSION_KEY)?
            .map(|value| {
                value
                    .trim()
                    .parse::<i64>()
                    .map_err(|_| SettingsUpdateError::Storage)
            })
            .transpose()?
            .unwrap_or(0);
        if let Some(expected) = expected_version
            && expected != current_version
        {
            return Err(SettingsUpdateError::Conflict { current_version });
        }
        let mut merged = read_state(SETTINGS_KEY)?
            .map(|value| {
                serde_json::from_str::<Map<String, Value>>(&value)
                    .map_err(|_| SettingsUpdateError::Storage)
            })
            .transpose()?
            .unwrap_or_default();
        for (key, value) in patch_map {
            merged.insert(key.clone(), value.clone());
        }
        let merged_value = Value::Object(merged);
        let new_version = current_version
            .checked_add(1)
            .ok_or(SettingsUpdateError::Storage)?;
        execute_op(
            &tx,
            "set_state",
            &json!({
                "key": SETTINGS_KEY,
                "value": merged_value.to_string(),
            }),
        )
        .map_err(|_| SettingsUpdateError::Storage)?;
        execute_op(
            &tx,
            "set_state",
            &json!({
                "key": SETTINGS_VERSION_KEY,
                "value": new_version.to_string(),
            }),
        )
        .map_err(|_| SettingsUpdateError::Storage)?;
        tx.commit().map_err(|_| SettingsUpdateError::Storage)?;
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

    pub(crate) fn update_schedule_run_state(
        &self,
        payload: &Value,
        events: &EventBus,
    ) -> Result<Value, OpError> {
        let run = self.execute_op("update_schedule_run_state", payload)?;
        events.publish(json!({
            "type":"schedule-run-updated", "kind":"schedule-run-updated",
            "scheduleId": run["scheduleId"], "runId":run["id"], "status":run["status"]
        }));
        Ok(run)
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
        self.wake_schedules();
        let schedule = poracode_hostdb_writer::reader::read_schedule(&conn, schedule_id)
            .map_err(|error| error.message)?
            .map(normalize_schedule_for_wire)
            .unwrap_or(Value::Null);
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
            self.wake_schedules();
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
        self.wake_pr_watches();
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
            self.wake_pr_watches();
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
        self.forget_deleted_runtime_evidence(&conn);
        if existed {
            self.notice_generation
                .fetch_add(1, std::sync::atomic::Ordering::Release);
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
        self.drain_states(&conn, true)?;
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

    /// Keep other owner operations out of the provisional row until the import
    /// journal commits or rolls it back. A crash leaves the marker for recovery.
    pub(crate) fn import_thread(&self, thread: &Value, events: &[Value]) -> Result<(), String> {
        let conn = self.lock();
        let id = &thread["id"];
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(0));
        let saved = execute_op(
            &conn,
            "catalog_save_thread",
            &json!({"kind":"import","thread":thread,"expected":null,"sortOrder":-now_ms}),
        )
        .map_err(|e| e.message)?;
        let settle = |action: &str| {
            execute_op(
                &conn,
                "settle_session_import",
                &json!({
                    "threadId":id, "owner":saved["owner"], "action":action
                }),
            )
            .map_err(|e| e.message)
        };
        for chunk in events.chunks(200) {
            let result = execute_op(
                &conn,
                "apply_thread_runtime_events",
                &json!({
                    "threadId":id, "events":chunk
                }),
            );
            let failure = match result {
                Ok(value) if value["outcome"] == "committed" => continue,
                Ok(value) => value["error"]["message"]
                    .as_str()
                    .unwrap_or("Import replay failed.")
                    .to_owned(),
                Err(err) => err.message,
            };
            settle("abort")?;
            return Err(failure);
        }
        settle("complete")?;
        Ok(())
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
        self.drain_states(&conn, true)
            .map_err(ForkThreadError::Db)?;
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
        self.drain_states(&conn, true)?;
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
        self.forget_deleted_runtime_evidence(&conn);
        if existed {
            self.notice_generation
                .fetch_add(1, std::sync::atomic::Ordering::Release);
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
        let applied = (|| {
            let (exists, gap) = conn
                .prepare_cached("SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1), EXISTS(SELECT 1 FROM thread_runtime_gaps WHERE thread_id=?1)")
                .and_then(|mut q| q.query_row([thread_id], |row| Ok((row.get::<_, bool>(0)?, row.get::<_, bool>(1)?))))
                .map_err(|e| e.to_string())?;
            if !exists {
                return Ok(false);
            }
            // A pending gap already fences this batch. Persist both counts
            // together below instead of taking two write transactions.
            if gap
                || self
                    .runtime
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .pending
                    .contains_key(thread_id)
            {
                return Err("unacknowledged runtime history gap".to_owned());
            }
            let result = execute_op(
                &conn,
                "apply_thread_runtime_events",
                &json!({ "threadId": thread_id, "events": events }),
            )
            .map_err(|error| error.message)?;
            if result["outcome"] != "committed" {
                return Err(result
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .unwrap_or("runtime event batch failed")
                    .to_owned());
            }
            Ok(true)
        })();
        match applied {
            Ok(false) => return Ok(None),
            Ok(true) => {}
            Err(error) => {
                bus.invalidate_thread_history(thread_id);
                let mut runtime = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
                runtime.record_refusal(&conn, thread_id, events)?;
                return Err(error);
            }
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

    /// Legacy HTTP and app controls expose an empty document before first save.
    pub fn project_notes(&self, project_id: &str) -> Result<Option<Value>, String> {
        self.stored_project_notes(project_id).map(|notes| match notes {
            Some(Value::Null) => Some(json!({"projectId":project_id,"doc":null,"todos":[],"updatedAt":"","revision":null})),
            other => other,
        })
    }

    /// Project notes for one project: the stored row rendered like the
    /// writer's notes value, or null when none was saved yet.
    /// `None` when the project row is absent.
    pub fn stored_project_notes(&self, project_id: &str) -> Result<Option<Value>, String> {
        let conn = self.lock();
        if !project_row_exists_locked(&conn, project_id)? {
            return Ok(None);
        }
        project_notes_locked(&conn, project_id).map(Some)
    }

    pub(crate) fn schedule(&self, id: &str) -> Result<Option<Value>, String> {
        poracode_hostdb_writer::reader::read_schedule(&self.lock(), id)
            .map(|task| task.map(normalize_schedule_for_wire))
            .map_err(|error| error.message)
    }

    pub(crate) fn due_schedules(
        &self,
        due: impl Fn(&str) -> bool,
    ) -> Result<(usize, Vec<Value>), String> {
        let conn = self.lock();
        let mut query = conn
            .prepare_cached(
                "SELECT id, enabled, next_run_at FROM scheduled_tasks ORDER BY created_at, rowid",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = query.query([]).map_err(|e| e.to_string())?;
        let mut evaluated = 0;
        let mut tasks = Vec::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            evaluated += 1;
            if row.get::<_, i64>(1).map_err(|e| e.to_string())? != 1 {
                continue;
            }
            if let Some(deadline) = row.get::<_, Option<String>>(2).map_err(|e| e.to_string())?
                && due(&deadline)
            {
                let id: String = row.get(0).map_err(|e| e.to_string())?;
                if let Some(task) = poracode_hostdb_writer::reader::read_schedule(&conn, &id)
                    .map_err(|error| error.message)?
                {
                    tasks.push(task);
                }
            }
        }
        Ok((evaluated, tasks))
    }

    pub(crate) fn schedule_deadlines(&self) -> Result<Vec<Value>, String> {
        query_rows(
            &self.lock(),
            "SELECT enabled, next_run_at AS nextRunAt FROM scheduled_tasks WHERE enabled <> 0",
            &[],
        )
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

    pub(crate) fn enabled_pr_watches(&self) -> Result<Vec<Value>, String> {
        query_rows(
            &self.lock(),
            "SELECT project_id AS projectId, pr_number AS prNumber, watch_enabled AS watchEnabled,
                    last_check_key AS lastCheckKey FROM pr_watches WHERE watch_enabled <> 0
             ORDER BY project_id, pr_number",
            &[],
        )
    }

    pub(crate) fn wake_pr_watches(&self) {
        let (dirty, wake) = &self.pr_watch_wakeup;
        *dirty.lock().unwrap_or_else(|e| e.into_inner()) = true;
        wake.notify_one();
    }

    pub(crate) fn wait_for_pr_watches(
        &self,
        interval: Option<std::time::Duration>,
        shutdown: &std::sync::atomic::AtomicBool,
    ) {
        let (dirty, wake) = &self.pr_watch_wakeup;
        let guard = dirty.lock().unwrap_or_else(|e| e.into_inner());
        let unchanged =
            |pending: &mut bool| !*pending && !shutdown.load(std::sync::atomic::Ordering::Acquire);
        let mut guard = match interval {
            Some(delay) => {
                wake.wait_timeout_while(guard, delay, unchanged)
                    .unwrap_or_else(|e| e.into_inner())
                    .0
            }
            None => wake
                .wait_while(guard, unchanged)
                .unwrap_or_else(|e| e.into_inner()),
        };
        *guard = false;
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

    pub fn catalog_thread_page_with_git(
        &self,
        params: &Value,
        git_for_ids: &dyn Fn(&[&str]) -> Value,
    ) -> Result<Value, OpError> {
        let conn = self.lock();
        poracode_hostdb_writer::reader::read_catalog_thread_page_with_git(
            &conn,
            params,
            Some(git_for_ids),
        )
    }

    pub fn catalog_shell_with_git(
        &self,
        params: &Value,
        git_for_ids: poracode_hostdb_writer::reader::CatalogGitLookup<'_>,
    ) -> Result<Value, OpError> {
        let conn = self.lock();
        poracode_hostdb_writer::reader::read_catalog_shell_with_git(
            &conn,
            params,
            Some(git_for_ids),
        )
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
        if !thread_exists_locked(&conn, thread_id)? {
            return Ok(None);
        }
        let limit = limit.clamp(1, 500);
        let fetch_limit = (limit as i64 + 1).to_string();
        let (mut rows, estimated_bytes, has_more) = match before_position {
            Some(before) => {
                let before_text = before.to_string();
                query_page_with_bytes(
                    &conn,
                    "SELECT * FROM thread_runtime_items WHERE thread_id = ? AND position < ? \
                     ORDER BY position DESC LIMIT ?",
                    &[thread_id, before_text.as_str(), fetch_limit.as_str()],
                    limit,
                )?
            }
            None => query_page_with_bytes(
                &conn,
                "SELECT * FROM thread_runtime_items WHERE thread_id = ? \
                 ORDER BY position DESC LIMIT ?",
                &[thread_id, fetch_limit.as_str()],
                limit,
            )?,
        };
        rows.reverse();
        let estimated_bytes =
            estimated_bytes.saturating_add(load_item_streams(&conn, thread_id, &mut rows)?);
        let items: Vec<Value> = rows.into_iter().map(item_row_view).collect();
        shrink_sqlite_memory_locked(&conn, estimated_bytes);
        drop(conn);
        trim_allocator_after_large_read(estimated_bytes);
        let next_cursor = if has_more {
            items.first().and_then(|item| item.get("position").cloned())
        } else {
            None
        };
        Ok(Some(Value::Object(Map::from_iter([
            ("threadId".to_owned(), Value::from(thread_id)),
            ("items".to_owned(), Value::Array(items)),
            ("hasMore".to_owned(), Value::from(has_more)),
            ("nextCursor".to_owned(), next_cursor.unwrap_or(Value::Null)),
        ]))))
    }

    /// One runtime item by id. Distinguishes a missing thread from a missing
    /// item so the HTTP layer can pick the right 404 code.
    pub fn thread_history_item(
        &self,
        thread_id: &str,
        item_id: &str,
    ) -> Result<SingleHistoryItem, String> {
        let conn = self.lock();
        if !thread_exists_locked(&conn, thread_id)? {
            return Ok(SingleHistoryItem::ThreadMissing);
        }
        let mut rows = query_rows(
            &conn,
            "SELECT * FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?",
            &[thread_id, item_id],
        )?;
        load_item_streams(&conn, thread_id, &mut rows)?;
        Ok(match rows.into_iter().next() {
            Some(row) => SingleHistoryItem::Found(item_row_view(row)),
            None => SingleHistoryItem::ItemMissing,
        })
    }

    /// The thread's user-prompt index (newest prompts, transcript order),
    /// bounded like the canonical `dbGetThreadPromptIndex` read.
    pub fn thread_prompt_index(&self, thread_id: &str) -> Result<Option<Value>, String> {
        let conn = self.lock();
        if !thread_exists_locked(&conn, thread_id)? {
            return Ok(None);
        }
        let mut index = poracode_hostdb_writer::reader::op_read_prompt_index(
            &conn,
            &json!({"threadId": thread_id}),
        )
        .map_err(|error| error.to_string())?;
        index["threadId"] = json!(thread_id);
        Ok(Some(index))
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
        if !thread_exists_locked(&conn, thread_id)? {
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
        let (mut rows, estimated_bytes, has_more) = match before_idx {
            Some(before) => {
                let before_text = before.to_string();
                query_page_with_bytes(
                    &conn,
                    "SELECT * FROM thread_completed_turns WHERE thread_id = ? AND idx < ? \
                     ORDER BY idx DESC LIMIT ?",
                    &[thread_id, before_text.as_str(), fetch_limit.as_str()],
                    limit,
                )?
            }
            None => query_page_with_bytes(
                &conn,
                "SELECT * FROM thread_completed_turns WHERE thread_id = ? \
                 ORDER BY idx DESC LIMIT ?",
                &[thread_id, fetch_limit.as_str()],
                limit,
            )?,
        };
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
        let turns = Value::Array(turns);
        Ok(Some(Value::Object(Map::from_iter([
            ("threadId".to_owned(), Value::from(thread_id)),
            ("turns".to_owned(), turns.clone()),
            ("completedTurns".to_owned(), turns),
            ("hasMore".to_owned(), Value::from(has_more)),
            ("nextCursor".to_owned(), next_cursor.unwrap_or(Value::Null)),
        ]))))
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

fn thread_exists_locked(conn: &Connection, thread_id: &str) -> Result<bool, String> {
    conn.prepare_cached("SELECT 1 FROM threads WHERE id = ?")
        .and_then(|mut statement| statement.exists([thread_id]))
        .map_err(|error| error.to_string())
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
    let (mut rows, bytes) = query_rows_with_bytes(
        conn,
        "SELECT * FROM thread_runtime_items WHERE thread_id = ? ORDER BY position ASC",
        &[thread_id],
    )?;
    let extra = load_item_streams(conn, thread_id, &mut rows)?;
    Ok((rows, bytes.saturating_add(extra)))
}

// The streams column holds only the seed. Indexed heads and retained tails
// live in separate tables, including while a turn is still in progress.
fn load_item_streams(
    conn: &Connection,
    thread_id: &str,
    rows: &mut [Value],
) -> Result<usize, String> {
    let mut extra = 0usize;
    for row in rows {
        let item_id = row["item_id"].as_str().ok_or("missing runtime item id")?;
        let seed = row["streams"].as_str();
        let streams = poracode_hostdb_writer::export_session::live_streams(
            conn, thread_id, item_id, seed, true,
        )
        .map_err(|e| e.message)?;
        if let Some(streams) = streams {
            let bytes: usize = streams
                .as_object()
                .into_iter()
                .flat_map(|map| map.values())
                .filter_map(Value::as_str)
                .map(str::len)
                .sum();
            extra = extra.saturating_add(bytes.saturating_sub(seed.map_or(0, str::len)));
            row["streams"] = streams;
        }
    }
    Ok(extra)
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
    let (rows, bytes, _) = query_page_with_bytes(conn, sql, params, usize::MAX)?;
    Ok((rows, bytes))
}

fn query_page_with_bytes(
    conn: &Connection,
    sql: &str,
    params: &[&str],
    limit: usize,
) -> Result<(Vec<Value>, usize, bool), String> {
    let mut estimated_bytes = 0usize;
    let mut has_more = false;
    let rows = {
        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let names: Vec<String> = stmt.column_names().map(str::to_string).collect();
        let mut rows = Vec::new();
        let mut row_iter = stmt
            .query(rusqlite::params_from_iter(params.iter()))
            .map_err(|e| e.to_string())?;
        while let Some(row) = row_iter.next().map_err(|e| e.to_string())? {
            if rows.len() == limit {
                has_more = true;
                break;
            }
            let mut map = Map::new();
            let mut row_bytes = 0usize;
            for (index, name) in names.iter().enumerate() {
                let raw: rusqlite::types::Value =
                    row.get(index).unwrap_or(rusqlite::types::Value::Null);
                row_bytes = row_bytes.saturating_add(name.len());
                row_bytes = row_bytes.saturating_add(sqlite_value_estimated_bytes(&raw));
                map.insert(name.clone(), sqlite_value_to_json(&raw));
            }
            estimated_bytes = estimated_bytes.saturating_add(row_bytes);
            rows.push(Value::Object(map));
        }
        rows
    };
    Ok((rows, estimated_bytes, has_more))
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
    // An absent row has no revision. Keep it null so clients can perform a
    // guarded first save using a null base revision.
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
    fn profile_stats_share_incremental_rollups() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("state.sqlite");
        let db = EmbeddedDb::open(&path).expect("open database");
        let visits = Arc::new(AtomicUsize::new(0));
        {
            let conn = db.lock();
            let counter = Arc::clone(&visits);
            conn.create_scalar_function(
                "count_usage_visit",
                1,
                rusqlite::functions::FunctionFlags::SQLITE_UTF8,
                move |ctx| {
                    counter.fetch_add(1, Ordering::Relaxed);
                    ctx.get::<i64>(0)
                },
            )
            .expect("register counter");
            conn.execute_batch(
                "INSERT INTO usage_events(ts,kind,provider,value) VALUES (0,'turn','test',1),(0,'tokens','test',7);
                 CREATE TEMP VIEW usage_events AS
                 SELECT id,count_usage_visit(ts) AS ts,kind,provider,model,mode,fast,effort,name,value,cost_details
                 FROM main.usage_events;",
            )
            .expect("seed usage");
        }
        let params = json!({"offset":0,"todayIndex":0,"nowMs":1});
        for (stats, rollup) in [
            ("read_profile_core_stats", "read_profile_core_rollup"),
            ("read_profile_token_stats", "read_profile_token_rollup"),
        ] {
            db.execute_op(stats, &params).expect("cold stats");
            let count = visits.load(Ordering::Relaxed);
            db.execute_op(rollup, &params).expect("shared rollup");
            db.execute_op(stats, &params).expect("warm stats");
            assert_eq!(visits.load(Ordering::Relaxed), count);
        }
        db.lock()
            .execute(
                "INSERT INTO main.usage_events(ts,kind,provider,value) VALUES (0,'tokens','test',11)",
                [],
            )
            .expect("append");
        let before = visits.load(Ordering::Relaxed);
        let tokens = db
            .execute_op("read_profile_token_stats", &params)
            .expect("appended stats");
        assert_eq!(tokens["lifetimeTokens"], 18);
        assert!(visits.load(Ordering::Relaxed) > before);

        let external = Connection::open(&path).expect("external connection");
        external
            .execute("DELETE FROM usage_events WHERE kind='tokens'", [])
            .expect("prune");
        let tokens = db
            .execute_op("read_profile_token_stats", &params)
            .expect("pruned stats");
        assert_eq!(tokens["lifetimeTokens"], 0);
        for op in ["read_profile_core_stats", "read_profile_token_stats"] {
            let actual = db.execute_op(op, &params).expect("cached stats");
            let expected = poracode_hostdb_writer::writer::execute_op(&db.lock(), op, &params)
                .expect("fresh stats");
            assert_eq!(actual, expected);
        }
    }

    #[test]
    fn thread_prompt_index_matches_writer_and_preserves_host_shape_and_limits() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open database");
        {
            let conn = db.lock();
            conn.execute_batch(
                r#"INSERT INTO projects(id,name,location_kind,location_path,created_at)
                 VALUES ('p','test','posix','/tmp','2026-01-01');
                 INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                 VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
                 WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i < 2000)
                 INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams,parent_item_id)
                 SELECT 't','p' || i,i,'user_message','completed',
                        '{"content":[{"kind":"text","text":"hello"}]}','{}',NULL FROM n;
                 INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams,parent_item_id)
                 VALUES ('t','automatic',2001,'user_message','completed','{"automatic":true}','{}',NULL),
                        ('t','child',2002,'user_message','completed','{}','{}','p1'),
                        ('t','attachment',2003,'user_message','completed',
                         '{"content":[{"kind":"image","source":"attachment","name":"shot.png"}]}','{}',NULL);"#,
            )
            .expect("seed prompts");
        }
        assert!(
            db.thread_prompt_index("missing")
                .expect("missing thread")
                .is_none()
        );
        let index = db
            .thread_prompt_index("t")
            .expect("read index")
            .expect("thread");
        let mut writer = db
            .execute_op("read_prompt_index", &json!({"threadId": "t"}))
            .expect("writer index");
        writer["threadId"] = json!("t");
        assert_eq!(index, writer);
        assert_eq!(index["truncated"], true);
        let prompts = index["prompts"].as_array().expect("prompts");
        assert_eq!(prompts.len(), 2000);
        assert_eq!(prompts[0]["itemId"], "p2");
        assert_eq!(prompts[1999]["text"], "shot.png");
        db.clean_shutdown();
    }

    #[test]
    fn history_reads_preserve_items_and_turn_aliases() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open database");
        {
            let conn = db.lock();
            conn.execute_batch(
                r#"INSERT INTO projects(id,name,location_kind,location_path,created_at)
                   VALUES ('p','test','posix','/tmp','2026-01-01');
                   INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                   VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
                   INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams)
                   VALUES ('t','i1',1,'user_message','completed','{"text":"hello"}','{}'),
                          ('t','i2',2,'assistant_message','completed','{"text":"world"}','{}');
                   INSERT INTO thread_completed_turns(thread_id,idx,started_at,ended_at,anchor_item_id)
                   VALUES ('t',1,'a','b','i1'),('t',2,'c','d','i2');"#,
            )
            .expect("seed history");
        }
        assert!(db.thread_items("missing").expect("items lookup").is_none());
        assert!(db.thread_turns("missing").expect("turns lookup").is_none());
        assert!(
            db.thread_history_items_page("missing", 1, None)
                .expect("item page lookup")
                .is_none()
        );
        assert!(
            db.thread_history_turns_page("missing", 1, None)
                .expect("turn page lookup")
                .is_none()
        );
        assert!(
            db.thread_prompt_index("missing")
                .expect("prompt index lookup")
                .is_none()
        );
        assert!(matches!(
            db.thread_history_item("missing", "i1")
                .expect("single item lookup"),
            SingleHistoryItem::ThreadMissing
        ));
        let items = db.thread_items("t").expect("items").expect("thread");
        let turns = db.thread_turns("t").expect("turns").expect("thread");
        let history = db.thread_history("t").expect("history").expect("thread");
        let page = db
            .thread_history_items_page("t", 1, None)
            .expect("page")
            .expect("thread");
        let turn_page = db
            .thread_history_turns_page("t", 1, None)
            .expect("turn page")
            .expect("thread");
        assert_eq!(items["threadId"], "t");
        assert_eq!(items["items"].as_array().expect("items").len(), 2);
        assert_eq!(history["items"], items["items"]);
        assert_eq!(turns["turns"], turns["completedTurns"]);
        assert_eq!(history["turns"], turns["turns"]);
        assert_eq!(history["completedTurns"], turns["turns"]);
        assert_eq!(page["items"][0]["id"], "i2");
        assert_eq!(page["hasMore"], true);
        assert_eq!(page["nextCursor"], 2);
        assert_eq!(turn_page["turns"], turn_page["completedTurns"]);
        assert_eq!(turn_page["turns"][0]["turnId"], 2);
        assert_eq!(turn_page["hasMore"], true);
        assert_eq!(turn_page["nextCursor"], 2);
        db.clean_shutdown();
    }

    #[test]
    fn missing_required_trigger_refuses_runtime_epoch_without_advancing_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open database");
        db.lock()
            .execute_batch(
                "UPDATE runtime_persistence_epoch SET epoch=41, armed=0, armed_at=1 WHERE id=1;
                 DROP TRIGGER runtime_payload_origin_insert_reset;",
            )
            .expect("remove required trigger");
        assert!(db.arm_runtime_persistence_epoch().is_err());
        let state: (i64, i64, i64) = db
            .lock()
            .query_row(
                "SELECT epoch, armed, armed_at FROM runtime_persistence_epoch WHERE id=1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("epoch state");
        assert_eq!(state, (41, 0, 1));
        db.clean_shutdown();
    }

    #[test]
    fn workspace_locations_only_load_registered_paths_in_catalog_order() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open database");
        db.lock().execute_batch(
            r"INSERT INTO projects(id,name,location_kind,location_distro,location_linux_path,location_unc_path,created_at)
             VALUES ('p','P','wsl','Ubuntu','/repo','\\wsl.localhost\Ubuntu\repo','now');
             WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1000)
             INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,sort_order,worktree_path,created_at,updated_at)
             SELECT 't'||i,'p','Title','codex','{}','inactive','none',i,
                    CASE i WHEN 2 THEN '/first' WHEN 3 THEN '' WHEN 10 THEN '/second' END,'now','now' FROM n;"
        ).expect("seed catalog");
        let (projects, worktrees) = db.workspace_location_rows().expect("locations");
        assert_eq!(
            projects[0]["location"],
            json!({
                "kind": "wsl", "path": null, "distro": "Ubuntu", "linuxPath": "/repo",
                "uncPath": r"\\wsl.localhost\Ubuntu\repo"
            })
        );
        assert_eq!(
            worktrees,
            [
                json!({"projectId": "p", "worktreePath": "/first"}),
                json!({"projectId": "p", "worktreePath": "/second"}),
            ]
        );
    }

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
    fn settings_update_rolls_back_both_keys_on_storage_failure() {
        let bus = crate::events::EventBus::new();
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("state.sqlite");
        let db = EmbeddedDb::open(&path).expect("open");
        db.update_shared_settings(&json!({"theme":"light"}), Some(0), &bus)
            .expect("initial");
        let (_, events) = bus.subscribe_v3(true);
        let conn = Connection::open(path).expect("fixture connection");
        conn.execute_batch(
            "
            CREATE TRIGGER deny_settings_version BEFORE UPDATE ON app_state
            WHEN NEW.key = 'shared-settings-version'
            BEGIN SELECT RAISE(ABORT, 'private storage detail'); END;
        ",
        )
        .expect("trigger");
        assert!(matches!(
            db.update_shared_settings(&json!({"theme":"dark"}), Some(1), &bus),
            Err(SettingsUpdateError::Storage)
        ));
        let settings = db.settings().expect("settings");
        assert_eq!(settings["version"], 1);
        assert_eq!(settings["settings"]["theme"], "light");
        assert!(events.try_recv().is_err());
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
    fn new_project_notes_allow_one_guarded_first_save() {
        let bus = crate::events::EventBus::new();
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db");
        db.execute_op(
            "upsert_project",
            &json!({ "project": {"id": "p1", "name": "P", "location": {"kind": "posix", "path": "/tmp/p1"}, "createdAt": "2026-01-01T00:00:00.000Z"}, "sortOrder": 0 }),
        ).expect("create project");
        assert_eq!(
            db.stored_project_notes("p1").expect("read"),
            Some(Value::Null)
        );
        assert_eq!(
            db.project_notes("p1")
                .expect("legacy read")
                .expect("project")["todos"],
            json!([])
        );
        assert_eq!(db.project_notes("missing").expect("read missing"), None);
        let replacement = json!({"doc": {"text": "first"}, "todos": []});
        let saved = db
            .compare_and_set_project_notes(
                "p1",
                Some(Value::Null),
                &replacement,
                "2026-01-02T00:00:00.000Z",
                &bus,
            )
            .expect("first save");
        let ProjectNotesSave::Saved(notes) = saved else {
            panic!("expected first save")
        };
        assert!(
            notes["revision"]
                .as_str()
                .is_some_and(|revision| !revision.is_empty())
        );
        assert_eq!(db.project_notes("p1").expect("read saved"), Some(notes));
        assert!(matches!(
            db.compare_and_set_project_notes(
                "p1",
                Some(Value::Null),
                &replacement,
                "2026-01-03T00:00:00.000Z",
                &bus,
            )
            .expect("stale save"),
            ProjectNotesSave::Conflict
        ));
        assert_eq!(bus.current_seq(), 1);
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
    fn due_schedules_only_decode_selected_tasks_in_creation_order() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db");
        let bus = EventBus::new();
        let due = "2021-01-01T00:00:00.000Z";
        for (id, enabled, next) in [
            ("disabled", false, due),
            ("future", true, "2099-01-01T00:00:00.000Z"),
            ("z", true, due),
            ("a", true, due),
        ] {
            db.upsert_schedule(
                &json!({
                    "id": id, "name": id, "enabled": enabled, "prompt": "status",
                    "agentKind": "codex", "config": {},
                    "recurrence": {"kind": "interval", "everyMinutes": 60},
                    "nextRunAt": next, "createdAt": due, "updatedAt": due
                }),
                &bus,
            )
            .expect("upsert");
        }
        db.lock()
            .execute(
                "UPDATE scheduled_tasks SET recurrence='invalid' WHERE id IN ('disabled','future')",
                [],
            )
            .expect("unreadable sibling");
        let (evaluated, tasks) = db.due_schedules(|next| next == due).expect("due tasks");
        assert_eq!(evaluated, 4);
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[0]["id"], "z");
        assert_eq!(tasks[1]["id"], "a");
        assert_eq!(
            db.schedule("a").expect("single").expect("found")["prompt"],
            "status"
        );
        assert!(db.schedule("missing").expect("missing").is_none());
        assert!(db.schedule("future").is_err());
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
    fn pr_watch_changes_wake_idle_reconciliation_without_runtime_feedback() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db");
        let bus = EventBus::new();
        db.upsert_project(
            &json!({"id":"p","name":"Project","location":{"kind":"posix","path":"/tmp/p"},
            "createdAt":"2026-01-01T00:00:00.000Z"}),
            0,
            &bus,
        )
        .expect("project");
        let mut watch = json!({"projectId":"p","prNumber":7,"headBranch":"feat/test","agentKind":"codex","watchEnabled":false});
        db.upsert_pr_watch(&watch, &bus).expect("disabled");
        assert!(db.enabled_pr_watches().expect("disabled query").is_empty());
        let pending = || *db.pr_watch_wakeup.0.lock().expect("pending");
        let shutdown = std::sync::atomic::AtomicBool::new(false);
        assert!(pending());
        db.wait_for_pr_watches(None, &shutdown);
        assert!(!pending());
        watch["watchEnabled"] = json!(true);
        db.execute_op("upsert_pr_watch", &json!({"watch":watch}))
            .expect("enable");
        assert!(pending());
        db.wait_for_pr_watches(None, &shutdown);
        db.execute_op(
            "patch_pr_watch_runtime",
            &json!({"projectId":"p","prNumber":7,
            "patch":{"lastCheckKey":"seen"}}),
        )
        .expect("status");
        assert!(!pending());
        assert_eq!(
            db.enabled_pr_watches().expect("query"),
            vec![json!({
            "projectId":"p","prNumber":7,"watchEnabled":1,"lastCheckKey":"seen"})]
        );
        db.delete_pr_watch("p", 7, &bus).expect("delete");
        assert!(pending());
        assert!(db.enabled_pr_watches().expect("deleted query").is_empty());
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
    fn session_import_rolls_back_a_failed_suffix_and_keeps_a_completed_replay() {
        let dir = tempfile::tempdir().expect("temporary database directory");
        let path = dir.path().join("host.sqlite");
        let db = EmbeddedDb::open(&path).expect("open database");
        db.lock()
            .execute_batch(
                "INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01')",
            )
            .expect("seed project");
        let thread = json!({
            "id":"t","projectId":"p","title":"Imported","agentKind":"test",
            "config":{"model":"m","importedFrom":{"path":"source","importedAt":"now"}},
            "sessionRef":{"providerSessionId":"external","discoveredAt":"now"},
            "status":"inactive","attention":"none","createdAt":"now","updatedAt":"now"
        });
        let mut events: Vec<_> = (0..200).map(|i| json!({
            "type":"item.started","threadId":"t","itemId":format!("import-{i}"),"itemType":"assistant_message"
        })).collect();
        events.push(json!({"type":"content.delta","itemId":"import-0","stream":"assistant_text"}));
        assert!(db.import_thread(&thread, &events).is_err());
        assert!(!db.thread_exists("t"));
        events.pop();
        db.import_thread(&thread, &events)
            .expect("import transcript");
        assert!(db.import_thread(&thread, &events).is_err());
        drop(db);
        let db = EmbeddedDb::open(&path).expect("reopen database");
        assert_eq!(
            db.thread_history_items_page("t", 500, None)
                .expect("read imported history")
                .expect("imported thread")["items"]
                .as_array()
                .expect("history items")
                .len(),
            200
        );
    }

    #[test]
    fn runtime_write_failure_fences_replay_and_survives_reopen() {
        let dir = tempfile::tempdir().expect("runtime gap fixture");
        let path = dir.path().join("host.sqlite");
        let db = EmbeddedDb::open(&path).expect("runtime gap fixture");
        let bus = EventBus::new();
        db.arm_runtime_persistence_epoch()
            .expect("runtime gap fixture");
        db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
            CREATE TABLE attempts(value INTEGER);
            CREATE TRIGGER deny_gap BEFORE INSERT ON thread_runtime_gaps
              BEGIN INSERT INTO attempts VALUES (1); SELECT RAISE(ABORT, 'disk full'); END;
        ").expect("runtime gap fixture");
        db.touch_runtime_thread("t").expect("runtime gap fixture");
        let seq = bus.current_seq();
        let events = [json!({"type":"content.delta","itemId":"item","stream":"assistant_text"})];
        assert!(db.apply_thread_runtime_events("t", &events, &bus).is_err());
        assert_eq!(bus.current_seq(), seq);
        // total_changes counts trigger writes even when the transaction aborts.
        let before = db.lock().total_changes();
        for _ in 0..32 {
            assert!(db.apply_thread_runtime_events("t", &events, &bus).is_err());
        }
        assert_eq!(db.lock().total_changes() - before, 32);
        assert_eq!(bus.current_seq(), seq);
        assert!(db.read_runtime_gap_and_notice("t").is_err());
        db.lock()
            .execute_batch("DROP TRIGGER deny_gap")
            .expect("runtime gap fixture");
        let gap = db
            .read_runtime_gap_and_notice("t")
            .expect("runtime gap fixture")
            .0
            .expect("runtime gap fixture");
        assert_eq!(gap["refusedEvents"], 33);
        assert_eq!(
            gap["refusedBytes"],
            33 * serde_json::to_vec(&events).expect("json").len()
        );
        assert_eq!(gap["reason"], "degraded");
        assert_eq!(gap["source"], "exact");
        let done = [json!({"type":"turn.completed","turnId":"done"})];
        assert!(db.apply_thread_runtime_events("t", &done, &bus).is_err());
        assert_eq!(bus.current_seq(), seq);
        let updated = db
            .read_runtime_gap_and_notice("t")
            .expect("runtime gap fixture")
            .0
            .expect("runtime gap fixture");
        assert_eq!(updated["token"], gap["token"]);
        assert_eq!(updated["refusedEvents"], 34);
        db.clean_shutdown();
        drop(db);
        let reopened = EmbeddedDb::open(&path).expect("runtime gap fixture");
        reopened
            .arm_runtime_persistence_epoch()
            .expect("runtime gap fixture");
        assert_eq!(
            reopened
                .read_runtime_gap_and_notice("t")
                .expect("runtime gap fixture")
                .0
                .expect("runtime gap fixture"),
            updated
        );
        reopened
            .lock()
            .execute_batch("DELETE FROM thread_runtime_gaps")
            .expect("runtime gap fixture");
        assert!(
            reopened
                .read_runtime_gap_and_notice("t")
                .expect("runtime gap fixture")
                .0
                .is_none()
        );
        reopened
            .touch_runtime_thread("t")
            .expect("runtime gap fixture");
        drop(reopened);
        let crashed = EmbeddedDb::open(&path).expect("runtime gap fixture");
        crashed
            .arm_runtime_persistence_epoch()
            .expect("runtime gap fixture");
        assert!(
            crashed
                .read_runtime_gap_and_notice("t")
                .expect("runtime gap fixture")
                .0
                .is_none()
        );
        assert!(
            crashed
                .read_runtime_gap_ack_inputs("t")
                .expect("runtime gap fixture")
                .is_none()
        );
        crashed
            .lock()
            .execute_batch(
                "
            CREATE TRIGGER deny_gap BEFORE INSERT ON thread_runtime_gaps
              BEGIN SELECT RAISE(ABORT, 'disk full'); END;
        ",
            )
            .expect("gap failure");
        assert!(
            crashed
                .apply_thread_runtime_events("t", &events, &bus)
                .is_err()
        );
        assert!(
            crashed
                .runtime
                .lock()
                .expect("runtime")
                .pending
                .contains_key("t")
        );
        assert!(crashed.delete_thread("t", &bus).expect("delete thread"));
        assert!(crashed.runtime.lock().expect("runtime").pending.is_empty());
        crashed.clean_shutdown();
    }

    #[test]
    fn runtime_notice_reads_normalize_reasons_and_refuse_invalid_identities() {
        let dir = tempfile::tempdir().expect("fixture");
        let db = EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open");
        db.arm_runtime_persistence_epoch().expect("arm");
        db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
            INSERT INTO thread_runtime_gaps(thread_id,episode_id,reason,refused_events,refused_bytes,epoch,created_at)
              VALUES ('t','766DA4AB-0B20-4456-9CF0-7EE037449218','future',2,42,1,7);
            INSERT INTO thread_runtime_gap_notices VALUES('t','gap2:s5','suspect','other',1,8,1,50,50);
        ").expect("seed");
        let state = db.read_runtime_gap_state("t").expect("state");
        let gap = state.gap.expect("gap");
        assert_eq!(gap["token"], "gap2:e766da4ab-0b20-4456-9cf0-7ee037449218");
        assert_eq!(gap["reason"], "degraded");
        assert_eq!(state.notice.expect("notice")["reason"], "degraded");
        assert_eq!(state.acknowledged_token.as_deref(), Some("gap2:s5"));
        let inputs = db
            .read_runtime_gap_ack_inputs("t")
            .expect("read")
            .expect("inputs");
        assert_eq!(inputs.episode_id, "766da4ab-0b20-4456-9cf0-7ee037449218");
        assert_eq!(inputs.reason, "degraded");
        db.lock()
            .execute_batch("UPDATE thread_runtime_gaps SET refused_bytes=-1")
            .expect("negative bytes");
        assert!(db.read_runtime_gap_state("t").is_err());
        assert!(db.read_runtime_gap_ack_inputs("t").is_err());
        db.lock().execute_batch("UPDATE thread_runtime_gaps SET refused_bytes=42; UPDATE thread_runtime_gap_notices SET acknowledged_count=0").expect("zero count");
        assert!(db.read_runtime_gap_state("t").is_err());
        db.lock().execute_batch("UPDATE thread_runtime_gap_notices SET acknowledged_count=1, last_acknowledged_at=9007199254740992").expect("unsafe timestamp");
        assert!(db.read_runtime_gap_state("t").is_err());
        db.lock()
            .execute_batch("UPDATE thread_runtime_gap_notices SET last_acknowledged_at=50")
            .expect("restore notice");
        db.read_runtime_gap_state("t").expect("valid notice");
        for token in [
            "gap2:s05",
            "gap2:s9007199254740992",
            "gap2:s+1",
            "gap2:e766da4ab0b2044569cf07ee037449218",
        ] {
            db.lock()
                .execute(
                    "UPDATE thread_runtime_gap_notices SET acknowledged_token=?",
                    [token],
                )
                .expect("corrupt token");
            assert!(db.read_runtime_gap_and_notice("t").is_err());
        }
        db.lock().execute_batch("UPDATE thread_runtime_gap_notices SET acknowledged_token='gap2:s5', source='other'").expect("corrupt source");
        assert!(db.read_runtime_gap_and_notice("t").is_err());
        db.lock().execute_batch("DELETE FROM thread_runtime_gap_notices; UPDATE thread_runtime_gaps SET episode_id='766da4ab0b2044569cf07ee037449218'").expect("corrupt episode");
        assert!(db.read_runtime_gap_and_notice("t").is_err());
        assert!(db.read_runtime_gap_ack_inputs("t").is_err());
    }

    #[test]
    fn uncommitted_refusal_after_process_exit_does_not_infer_a_gap() {
        const CHILD_PATH: &str = "PORACODE_TEST_DB_CRASH_CHILD_PATH";
        if let Some(path) = std::env::var_os(CHILD_PATH) {
            let path = PathBuf::from(path);
            let db = EmbeddedDb::open(&path).expect("open fixture");
            db.arm_runtime_persistence_epoch().expect("arm");
            db.lock().execute_batch("
                INSERT INTO projects(id,name,location_kind,location_path,created_at)
                  VALUES ('p','test','posix','/tmp','2026-01-01');
                INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                  VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
            ").expect("seed");
            db.touch_runtime_thread("t").expect("touch");
            let external = Connection::open(&path).expect("external");
            external.execute_batch("BEGIN IMMEDIATE").expect("lock");
            let bus = EventBus::new();
            let events =
                [json!({"type":"content.delta","itemId":"item","stream":"assistant_text"})];
            assert!(db.apply_thread_runtime_events("t", &events, &bus).is_err());
            assert!(
                db.runtime
                    .lock()
                    .expect("runtime")
                    .pending
                    .contains_key("t")
            );
            assert!(db.read_runtime_gap_and_notice("t").is_err());
            println!("REFUSAL_PENDING");
            std::io::Write::flush(&mut std::io::stdout()).expect("flush marker");
            // Exit without running clean_shutdown or destructors, while the writer is locked.
            std::process::exit(0);
        }

        let dir = tempfile::tempdir().expect("crash fixture");
        let path = dir.path().join("host.sqlite");
        let output = std::process::Command::new(std::env::current_exe().expect("test executable"))
            .args([
                "--exact",
                "db::tests::uncommitted_refusal_after_process_exit_does_not_infer_a_gap",
                "--nocapture",
            ])
            .env(CHILD_PATH, &path)
            .output()
            .expect("run crash fixture");
        assert!(
            output.status.success()
                && String::from_utf8_lossy(&output.stdout).contains("REFUSAL_PENDING"),
            "crash fixture failed: {} {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let reopened = EmbeddedDb::open(&path).expect("reopen");
        reopened
            .arm_runtime_persistence_epoch()
            .expect("arm next epoch");
        // A surviving touch does not establish a committed history gap.
        assert!(
            reopened
                .read_runtime_gap_and_notice("t")
                .expect("read gap")
                .0
                .is_none()
        );
        let touches: i64 = reopened
            .lock()
            .query_row(
                "SELECT count(*) FROM thread_runtime_epoch_touches WHERE thread_id='t'",
                [],
                |row| row.get(0),
            )
            .expect("read touches");
        assert_eq!(touches, 1);
        reopened.clean_shutdown();
    }
    #[test]
    fn error_status_survives_transient_external_lock() {
        let dir = tempfile::tempdir().expect("lock fixture");
        let path = dir.path().join("host.sqlite");
        let db = Arc::new(EmbeddedDb::open(&path).expect("open"));
        db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
        let external = Connection::open(&path).expect("external");
        external.execute_batch("BEGIN IMMEDIATE").expect("lock");
        let event =
            json!({"threadId":"t","status":"error","attention":"error","updatedAt":"2040-01-01"});
        let unlock = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(400));
            external.execute_batch("ROLLBACK").expect("unlock");
        });
        assert!(
            db.persist_thread_state_event(&event)
                .expect("persist status")
        );
        db.update_thread_metadata("t", &json!({"updatedAt":"2030-01-01"}), &EventBus::new())
            .expect("metadata");
        unlock.join().expect("unlock thread");
        let updated: String = db
            .lock()
            .query_row("SELECT updated_at FROM threads WHERE id='t'", [], |row| {
                row.get(0)
            })
            .expect("timestamp");
        assert_eq!(updated, "2030-01-01");
        let status: String = db
            .lock()
            .query_row("SELECT status FROM threads WHERE id='t'", [], |row| {
                row.get(0)
            })
            .expect("stored status");
        assert_eq!(status, "error");

        let external = Connection::open(&path).expect("external");
        external.execute_batch("BEGIN IMMEDIATE").expect("lock");
        db.persist_thread_state_event(
            &json!({"threadId":"t","status":"inactive","attention":"none","launchConfig":"unused"}),
        )
        .expect("defer");
        {
            let pending = db.pending_states.lock().expect("queue");
            assert!(pending.events[0].get("launchConfig").is_none());
        }
        external.execute_batch("ROLLBACK").expect("release");
        db.clean_shutdown();
        assert!(db.pending_states.lock().expect("queue").worker.is_none());
        let final_status: String = external
            .query_row("SELECT status FROM threads WHERE id='t'", [], |row| {
                row.get(0)
            })
            .expect("persisted");
        assert_eq!(final_status, "inactive");
    }

    #[test]
    fn failed_state_shutdown_preserves_pending_refusal_without_disarming() {
        let dir = tempfile::tempdir().expect("fixture");
        let path = dir.path().join("host.sqlite");
        let db = Arc::new(EmbeddedDb::open(&path).expect("open"));
        let epoch = db.arm_runtime_persistence_epoch().expect("arm");
        db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('a','p','a','test','{}','inactive','none','2026-01-01','2026-01-01'),
                     ('b','p','b','test','{}','inactive','none','2026-01-01','2026-01-01');
            CREATE TEMP TRIGGER reject_a_error BEFORE UPDATE ON threads
              WHEN NEW.id='a' AND NEW.status='error'
              BEGIN SELECT RAISE(ABORT, 'rejected'); END;
        ").expect("seed");
        assert!(db.persist_thread_state_event(&json!({"threadId":"a","status":"error","attention":"error","updatedAt":"2040-01-01"})).is_err());
        let external = rusqlite::Connection::open(&path).expect("external");
        external.execute_batch("BEGIN IMMEDIATE").expect("lock");
        let events = [json!({"type":"content.delta","itemId":"item","stream":"assistant_text"})];
        assert!(
            db.record_runtime_admission_failure("b", &events, &EventBus::new())
                .is_err()
        );
        external.execute_batch("ROLLBACK").expect("release");
        drop(external);
        db.clean_shutdown();
        drop(db);
        let reopened = EmbeddedDb::open(&path).expect("reopen");
        let conn = reopened.lock();
        let state: (i64, i64) = conn
            .query_row(
                "SELECT epoch, armed FROM runtime_persistence_epoch WHERE id=1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("epoch");
        assert_eq!(state, (epoch, 1));
        let counts: (i64, i64) = conn
            .query_row(
                "SELECT refused_events, refused_bytes FROM thread_runtime_gaps WHERE thread_id='b'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("refusal");
        assert_eq!(
            counts,
            (1, crate::events::serialized_json_len(&events) as i64)
        );
    }

    #[test]
    fn status_queue_isolates_failed_thread_updates() {
        let dir = tempfile::tempdir().expect("trigger fixture");
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open"));
        let conn = db.lock();
        conn.execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('a','p','a','test','{}','inactive','none','2026-01-01','2026-01-01'),
                     ('b','p','b','test','{}','inactive','none','2026-01-01','2026-01-01');
            CREATE TRIGGER reject_a_error BEFORE UPDATE ON threads
              WHEN NEW.id='a' AND NEW.status='error'
              BEGIN SELECT RAISE(ABORT, 'rejected'); END;
        ").expect("seed");
        {
            let mut pending = db.pending_states.lock().expect("queue");
            pending.events = vec![
                json!({"threadId":"a","status":"working","attention":"none"}),
                json!({"threadId":"a","status":"error","attention":"error"}),
                json!({"threadId":"b","status":"error","attention":"error"}),
                json!({"threadId":"a","status":"inactive","attention":"none"}),
            ];
            pending
                .spill(&json!({"threadId":"a","status":"inactive","attention":"none"}))
                .expect("spill failed thread");
            pending
                .spill(&json!({"threadId":"b","status":"working","attention":"none"}))
                .expect("spill unrelated thread");
            assert!(db.flush_pending_states(&conn, &mut pending, false).is_err());
            assert!(pending.failed);
            assert!(pending.events.is_empty());
        }
        let statuses: Vec<(String, String)> = conn
            .prepare("SELECT id,status FROM threads ORDER BY id")
            .expect("query")
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .expect("query rows")
            .collect::<Result<_, _>>()
            .expect("read states");
        assert_eq!(
            statuses,
            vec![
                ("a".into(), "working".into()),
                ("b".into(), "working".into())
            ]
        );
        drop(conn);
        db.clean_shutdown();
    }

    #[test]
    fn status_queue_retries_after_sqlite_full() {
        let dir = tempfile::tempdir().expect("disk fixture");
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open"));
        let limit: i64 = {
            let conn = db.lock();
            conn.execute_batch("
                INSERT INTO projects(id,name,location_kind,location_path,created_at)
                  VALUES ('p','test','posix','/tmp','2026-01-01');
                INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                  VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
            ").expect("seed");
            let limit = conn
                .query_row("PRAGMA max_page_count", [], |row| row.get(0))
                .expect("limit");
            let pages: i64 = conn
                .query_row("PRAGMA page_count", [], |row| row.get(0))
                .expect("size");
            conn.pragma_update(None, "max_page_count", pages)
                .expect("cap database");
            limit
        };
        db.persist_thread_state_event(&json!({
            "threadId":"t","status":"working","attention":"none","config":{"test":"x".repeat(1_000_000)}
        })).expect("queue on full disk");
        db.persist_thread_state_event(&json!({
            "threadId":"t","status":"error","attention":"error"
        }))
        .expect("queue terminal state");
        {
            let conn = db.lock();
            db.drain_states(&conn, false).expect("retry while full");
            assert_eq!(db.pending_states.lock().expect("queue").events.len(), 2);
            conn.pragma_update(None, "max_page_count", limit)
                .expect("restore capacity");
            db.drain_states(&conn, true).expect("retry after recovery");
            let result: (String, i64) = conn
                .query_row(
                    "SELECT status, length(config) FROM threads WHERE id='t'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .expect("read recovered state");
            assert_eq!(result.0, "error");
            assert!(result.1 > 1_000_000);
        }
        db.clean_shutdown();
    }

    #[test]
    fn status_queue_drains_distinct_transitions_in_order_after_overflow() {
        let dir = tempfile::tempdir().expect("lock fixture");
        let path = dir.path().join("host.sqlite");
        let db = Arc::new(EmbeddedDb::open(&path).expect("open"));
        db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
            CREATE TABLE observed(seq INTEGER);
            CREATE TRIGGER record_state AFTER UPDATE ON threads
              BEGIN INSERT INTO observed VALUES(json_extract(NEW.config,'$.seq')); END;
        ").expect("seed");
        let writer = Connection::open(&path).expect("external");
        writer.execute_batch("BEGIN IMMEDIATE").expect("lock");
        for seq in 0..600 {
            db.persist_thread_state_event(&json!({
                "threadId":"t","status":if seq % 2 == 0 {"working"} else {"inactive"},
                "attention":"none","config":{"seq":seq}
            }))
            .expect("queue distinct state");
        }
        {
            let pending = db.pending_states.lock().expect("queue");
            assert_eq!(pending.events.len(), STATE_BATCH_EVENTS);
            assert!(pending.overflow.is_some());
        }
        let conn = db.lock();
        writer.execute_batch("COMMIT").expect("unlock");
        db.drain_states(&conn, false)
            .expect("drain available batches");
        assert!(db.pending_states.lock().expect("queue").is_empty());
        assert_eq!(
            conn.query_row("SELECT MAX(seq) FROM observed", [], |row| row
                .get::<_, i64>(0))
                .expect("latest state"),
            599
        );
        drop(conn);
        db.persist_thread_state_event(&json!({
            "threadId":"t","status":"error","attention":"error","config":{"seq":600}
        }))
        .expect("enqueue after drain");
        db.clean_shutdown();
        assert!(db.pending_states.lock().expect("queue").is_empty());
        let seq = writer
            .prepare("SELECT seq FROM observed ORDER BY rowid")
            .expect("audit")
            .query_map([], |row| row.get::<_, i32>(0))
            .expect("query")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows");
        assert_eq!(seq, (0..=600).collect::<Vec<_>>());
        let status: String = writer
            .query_row("SELECT status FROM threads WHERE id='t'", [], |row| {
                row.get(0)
            })
            .expect("status");
        assert_eq!(status, "error");
    }

    #[test]
    fn status_queue_preserves_accepted_states_after_spill_refusal() {
        let dir = tempfile::tempdir().expect("lock fixture");
        let path = dir.path().join("host.sqlite");
        let db = Arc::new(EmbeddedDb::open(&path).expect("open"));
        db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
            CREATE TABLE observed(seq INTEGER);
            CREATE TRIGGER record_state AFTER UPDATE ON threads
              BEGIN INSERT INTO observed VALUES(json_extract(NEW.config,'$.seq')); END;
        ").expect("seed");
        let writer = Connection::open(&path).expect("external");
        writer.execute_batch("BEGIN IMMEDIATE").expect("lock");
        for seq in 0..=STATE_BATCH_EVENTS {
            db.persist_thread_state_event(&json!({
                "threadId":"t","status":if seq % 2 == 0 {"working"} else {"inactive"},
                "attention":"none","config":{"seq":seq}
            }))
            .expect("queue state");
        }
        {
            let pending = db.pending_states.lock().expect("queue");
            pending
                .overflow
                .as_ref()
                .expect("scratch")
                .execute_batch(
                    "
                CREATE TRIGGER reject_insert BEFORE INSERT ON states
                  BEGIN SELECT RAISE(ABORT, 'scratch unavailable'); END;
            ",
                )
                .expect("reject spill");
        }
        let refused = STATE_BATCH_EVENTS + 1;
        assert!(
            db.persist_thread_state_event(&json!({
                "threadId":"t","status":"error","attention":"error","config":{"seq":refused}
            }))
            .is_err()
        );
        {
            let pending = db.pending_states.lock().expect("queue");
            pending
                .overflow
                .as_ref()
                .expect("scratch retained")
                .execute_batch("DROP TRIGGER reject_insert")
                .expect("restore scratch");
        }
        db.persist_thread_state_event(&json!({
            "threadId":"t","status":"error","attention":"error","config":{"seq":refused + 1}
        }))
        .expect("queue after refusal");
        {
            let conn = db.lock();
            writer.execute_batch("COMMIT").expect("unlock");
            db.drain_states(&conn, true).expect("drain after recovery");
        }
        db.clean_shutdown();
        let seq = writer
            .prepare("SELECT seq FROM observed ORDER BY rowid")
            .expect("audit")
            .query_map([], |row| row.get::<_, i64>(0))
            .expect("query")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows");
        let expected = (0..refused)
            .chain(std::iter::once(refused + 1))
            .map(|n| n as i64)
            .collect::<Vec<_>>();
        assert_eq!(seq, expected);
    }

    #[test]
    fn status_queue_limits_spill_and_refill_bytes_without_truncating_accepted_rows() {
        let mut pending = PendingStates::default();
        for seq in 0..2 {
            pending
                .spill(&json!({
                    "threadId":"t","status":"working","attention":"none",
                    "config":{"seq":seq,"data":"x".repeat(STATE_BATCH_BYTES / 2)}
                }))
                .expect("spill");
        }
        let scratch = pending.overflow.as_ref().expect("scratch");
        let pages: i64 = scratch
            .query_row("PRAGMA page_count", [], |row| row.get(0))
            .expect("size");
        let limit: i64 = scratch
            .query_row("PRAGMA max_page_count", [], |row| row.get(0))
            .expect("cap");
        assert_eq!(limit, 16384);
        scratch
            .pragma_update(None, "max_page_count", pages)
            .expect("simulate capacity limit");
        assert!(
            pending
                .spill(&json!({"threadId":"t","config":{"data":"x".repeat(1_000_000)}}))
                .is_err()
        );
        for seq in 0..2 {
            pending.refill().expect("refill");
            assert_eq!(pending.events.len(), 1);
            assert!(pending.bytes <= STATE_BATCH_BYTES);
            assert_eq!(pending.events[0]["config"]["seq"], seq);
            pending.events.clear();
            pending.bytes = 0;
        }
        pending.refill().expect("release empty scratch");
        assert!(pending.is_empty());
    }

    #[test]
    fn status_queue_preserves_other_threads_when_scratch_purge_fails() {
        let dir = tempfile::tempdir().expect("fixture");
        let db = EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open");
        let conn = db.lock();
        conn.execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('a','p','a','test','{}','inactive','none','2026-01-01','2026-01-01'),
                     ('b','p','b','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
        {
            let mut pending = db.pending_states.lock().expect("queue");
            for index in 0..=STATE_BATCH_EVENTS {
                pending.spill(&json!({"threadId":format!("absent-{index}"),"status":"working","attention":"none"}))
                    .expect("spill missing thread");
            }
            for id in ["a", "b"] {
                pending
                    .spill(&json!({"threadId":id,"status":"working","attention":"none"}))
                    .expect("spill");
            }
            pending
                .overflow
                .as_ref()
                .expect("scratch")
                .execute_batch(
                    "
                CREATE TRIGGER reject_purge BEFORE DELETE ON states
                  BEGIN SELECT RAISE(ABORT, 'scratch unavailable'); END;
            ",
                )
                .expect("reject purge");
        }
        conn.execute("DELETE FROM threads WHERE id='a'", [])
            .expect("delete");
        db.forget_deleted_runtime_evidence(&conn);
        assert!(db.drain_states(&conn, false).is_err());
        db.pending_states
            .lock()
            .expect("queue")
            .overflow
            .as_ref()
            .expect("scratch retained")
            .execute_batch("DROP TRIGGER reject_purge")
            .expect("restore scratch");
        db.drain_states(&conn, true).expect("retry purge and drain");
        let status: String = conn
            .query_row("SELECT status FROM threads WHERE id='b'", [], |row| {
                row.get(0)
            })
            .expect("status");
        assert_eq!(status, "working");
        drop(conn);
        db.clean_shutdown();
    }

    #[test]
    fn startup_recovery_projects_scoped_errors_and_preserves_stop_intent() {
        let dir = tempfile::tempdir().expect("fixture");
        let db = EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open");
        db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at,interrupted_turn)
              VALUES ('active','p','test','test','{}','working','working','2026-01-01','2026-01-01',NULL),
                     ('blocked','p','test','test','{}','working','working','2026-01-01','2026-01-01',NULL),
                     ('stopped','p','test','test','{}','working','working','2026-01-01','2026-01-01','stopped'),
                     ('failed','p','test','test','{}','error','error','2026-01-01','2026-01-01',NULL);
        ").expect("seed");
        db.reconcile_startup_threads(
            &HashSet::from(["blocked".to_owned(), "stopped".to_owned()]),
            true,
        )
        .expect("reconcile");
        let read = |id| {
            db.execute_op("read_thread", &json!({"id":id}))
                .expect("read")
        };
        let active = read("active");
        assert_eq!(active["status"], "inactive");
        assert_eq!(active["attention"], "none");
        assert_eq!(active["interruptedTurn"], "restart");
        assert_eq!(active["updatedAt"], "2026-01-01");
        let blocked = read("blocked");
        assert_eq!(blocked["status"], "error");
        assert_eq!(blocked["attention"], "error");
        assert_eq!(
            blocked["errorMessage"],
            poracode_hostdb_writer::writer::EXECUTION_CUSTODY_ERROR
        );
        assert_eq!(blocked["interruptedTurn"], "restart");
        assert!(read("stopped")["interruptedTurn"].is_null());
        let intent: String = db
            .lock()
            .query_row(
                "SELECT interrupted_turn FROM threads WHERE id='stopped'",
                [],
                |row| row.get(0),
            )
            .expect("private stop intent");
        assert_eq!(intent, "stopped");
        db.reconcile_startup_threads(&HashSet::new(), false)
            .expect("direct");
        assert_eq!(read("blocked")["status"], "error");
        db.reconcile_startup_threads(&HashSet::new(), true)
            .expect("released");
        assert_eq!(read("blocked")["status"], "inactive");
        assert_eq!(read("blocked")["interruptedTurn"], "restart");
        assert_eq!(read("failed")["status"], "error");
        let stopped = read("stopped");
        assert_eq!(stopped["status"], "inactive");
        assert!(stopped["interruptedTurn"].is_null());
    }

    #[test]
    fn bounded_history_flushes_pending_thread_status() {
        let dir = tempfile::tempdir().expect("fixture");
        let db = EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open");
        db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
        db.pending_states
            .lock()
            .expect("queue")
            .spill(&json!({"threadId":"t","status":"working","attention":"none"}))
            .expect("spill");
        db.execute_op("read_bounded_history_items", &json!({
            "input": {"threadId":"t","limit":10},
            "compactDetails": true, "deferFileChangeBodies": true,
            "caps": {"maxWireBytes": 33554432, "maxDecodeBytes": 67108864, "softPackWireBytes": 524288}
        })).expect("bounded history");
        let status: String = db
            .lock()
            .query_row("SELECT status FROM threads WHERE id='t'", [], |row| {
                row.get(0)
            })
            .expect("status");
        assert_eq!(status, "working");
        db.clean_shutdown();
    }

    #[test]
    fn fork_uses_pending_source_configuration() {
        let dir = tempfile::tempdir().expect("fixture");
        let db = EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open");
        db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('source','p','source','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
        db.pending_states.lock().expect("queue")
            .spill(&json!({"threadId":"source","status":"working","attention":"none","config":{"model":"new"}}))
            .expect("spill");
        let fork = db
            .fork_thread("fork", "source", "fork", None, 1, &EventBus::new())
            .expect("fork");
        assert_eq!(fork["config"]["model"], "new");
        db.clean_shutdown();
    }

    #[test]
    fn status_queue_does_not_replay_deleted_thread_on_recreation() {
        let dir = tempfile::tempdir().expect("fixture");
        let db = EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open");
        let conn = db.lock();
        conn.execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('b','p','b','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
        {
            let mut pending = db.pending_states.lock().expect("queue");
            for id in ["a", "b"] {
                pending
                    .spill(&json!({"threadId":id,"status":"working","attention":"none"}))
                    .expect("spill");
            }
        }
        db.forget_deleted_runtime_evidence(&conn);
        conn.execute_batch("
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('a','p','new','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("recreate");
        db.drain_states(&conn, false)
            .expect("recover remaining states");
        let active: String = conn
            .query_row(
                "SELECT group_concat(id) FROM threads WHERE status='working'",
                [],
                |row| row.get(0),
            )
            .expect("active");
        assert_eq!(active, "b");
        drop(conn);
        db.clean_shutdown();
    }

    #[test]
    fn status_queue_preserves_final_state_when_full() {
        let dir = tempfile::tempdir().expect("lock fixture");
        let path = dir.path().join("host.sqlite");
        let db = Arc::new(EmbeddedDb::open(&path).expect("open"));
        db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
        let external = Connection::open(&path).expect("external");
        external.execute_batch("BEGIN IMMEDIATE").expect("lock");
        for i in 0..256 {
            db.persist_thread_state_event(&json!({
                "threadId":"t", "status":"working", "attention":"none",
                "updatedAt":format!("2040-01-01T00:00:00.{i:03}Z")
            }))
            .expect("enqueue");
        }
        db.persist_thread_state_event(&json!({
            "threadId":"t", "status":"error", "attention":"error", "errorMessage":"failed"
        }))
        .expect("enqueue final status");
        external.execute_batch("COMMIT").expect("release lock");
        db.clean_shutdown();
        drop(db);
        let reopened = EmbeddedDb::open(&path).expect("reopen");
        let state: (String, String, Option<String>, Option<String>) = reopened.lock().query_row(
            "SELECT status, attention, error_message, last_turn_ended_at FROM threads WHERE id='t'",
            [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        ).expect("read state");
        assert_eq!(
            (state.0.as_str(), state.1.as_str(), state.2.as_deref()),
            ("error", "error", Some("failed"))
        );
        assert!(state.3.is_some());
        reopened.clean_shutdown();
    }

    #[test]
    fn status_queue_preserves_order_across_a_long_writer_lock() {
        let dir = tempfile::tempdir().expect("lock fixture");
        let path = dir.path().join("host.sqlite");
        let db = Arc::new(EmbeddedDb::open(&path).expect("open"));
        db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
        let external = Connection::open(&path).expect("external");
        external.execute_batch("BEGIN IMMEDIATE").expect("lock");
        let start = std::time::Instant::now();
        for status in ["working", "error"] {
            assert!(
                db.persist_thread_state_event(&json!({
                    "threadId":"t","status":status,"attention":"none","errorMessage":"failed"
                }))
                .expect("enqueue")
            );
        }
        assert!(db.thread_exists("t"));
        assert!(start.elapsed() < std::time::Duration::from_secs(1));
        std::thread::sleep(DB_BUSY_TIMEOUT + std::time::Duration::from_millis(100));
        external.execute_batch("COMMIT").expect("release lock");
        // Use the independent connection so this read cannot trigger a retry.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            let restored: bool = external.query_row(
                "SELECT status='error' AND error_message='failed' AND last_turn_ended_at IS NOT NULL FROM threads WHERE id='t'",
                [], |row| row.get(0)
            ).expect("read");
            if restored {
                break;
            }
            assert!(std::time::Instant::now() < deadline);
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        db.clean_shutdown();
    }

    #[test]
    fn initial_runtime_touch_under_external_lock_is_bounded() {
        let dir = tempfile::tempdir().expect("lock fixture");
        let path = dir.path().join("host.sqlite");
        let db = EmbeddedDb::open(&path).expect("open");
        db.arm_runtime_persistence_epoch().expect("arm");
        db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
        let external = Connection::open(&path).expect("external");
        external.execute_batch("BEGIN IMMEDIATE").expect("lock");
        let start = std::time::Instant::now();
        assert!(db.touch_runtime_thread("t").is_err());
        assert!(start.elapsed() < std::time::Duration::from_secs(3));
        assert_eq!(
            db.lock()
                .pragma_query_value(None, "busy_timeout", |row| row.get::<_, i64>(0))
                .expect("timeout"),
            5000
        );
        external.execute_batch("ROLLBACK").expect("unlock");
        db.touch_runtime_thread("t").expect("retry touch");
        assert_eq!(
            db.lock()
                .pragma_query_value(None, "busy_timeout", |row| row.get::<_, i64>(0))
                .expect("timeout"),
            5000
        );
    }
    #[test]
    fn initial_runtime_write_under_external_lock_is_bounded() {
        let dir = tempfile::tempdir().expect("lock fixture");
        let path = dir.path().join("host.sqlite");
        let db = EmbeddedDb::open(&path).expect("open");
        let bus = EventBus::new();
        db.arm_runtime_persistence_epoch().expect("arm");
        db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
        db.touch_runtime_thread("t").expect("touch");
        let external = Connection::open(&path).expect("external");
        external.execute_batch("BEGIN IMMEDIATE").expect("lock");
        let events = [json!({"type":"content.delta","itemId":"item","stream":"assistant_text"})];
        let start = std::time::Instant::now();
        assert!(db.apply_thread_runtime_events("t", &events, &bus).is_err());
        assert!(start.elapsed() < std::time::Duration::from_secs(3));
        assert_eq!(
            db.lock()
                .pragma_query_value(None, "busy_timeout", |row| row.get::<_, i64>(0))
                .expect("timeout"),
            5000
        );
        external.execute_batch("ROLLBACK").expect("unlock");
        assert!(db.apply_thread_runtime_events("t", &events, &bus).is_err());
        let gap = db
            .read_runtime_gap_and_notice("t")
            .expect("read gap")
            .0
            .expect("gap");
        assert_eq!(gap["refusedEvents"], 2);
    }

    #[test]
    fn external_writer_lock_preserves_parallel_refusal_counts_and_deletion() {
        let dir = tempfile::tempdir().expect("lock fixture");
        let path = dir.path().join("host.sqlite");
        let db = std::sync::Arc::new(EmbeddedDb::open(&path).expect("open"));
        let bus = std::sync::Arc::new(EventBus::new());
        db.arm_runtime_persistence_epoch().expect("arm");
        {
            let conn = db.lock();
            conn.execute_batch(
                "INSERT INTO projects(id,name,location_kind,location_path,created_at)
                VALUES ('p','test','posix','/tmp','2026-01-01');",
            )
            .expect("project");
            for i in 0..32 {
                conn.execute("INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                    VALUES (?1,'p','test','test','{}','inactive','none','2026-01-01','2026-01-01')",
                    [format!("t{i}")]).expect("thread");
            }
        }
        let external = rusqlite::Connection::open(&path).expect("external connection");
        external
            .execute_batch("BEGIN IMMEDIATE")
            .expect("lock writer");
        let events = [json!({"type":"content.delta","itemId":"item","stream":"assistant_text"})];
        let start = std::time::Instant::now();
        for i in 0..32 {
            assert!(
                db.record_runtime_admission_failure(&format!("t{i}"), &events, &bus)
                    .is_err()
            );
            if i == 0 {
                eprintln!(
                    "first refusal under external writer lock: {:?}",
                    start.elapsed()
                );
            }
            assert!(start.elapsed() < std::time::Duration::from_secs(1));
        }
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(32));
        std::thread::scope(|scope| {
            for i in 0..32 {
                let db = &db;
                let bus = &bus;
                let barrier = &barrier;
                let events = &events;
                scope.spawn(move || {
                    let id = format!("t{i}");
                    barrier.wait();
                    for _ in 0..3 {
                        assert!(db.apply_thread_runtime_events(&id, events, bus).is_err());
                    }
                    assert!(
                        db.record_runtime_admission_failure(&id, events, bus)
                            .is_err()
                    );
                });
            }
        });
        assert_eq!(bus.current_seq(), 0);
        assert_eq!(db.runtime.lock().expect("runtime").pending.len(), 32);
        let start = std::time::Instant::now();
        assert!(db.read_runtime_gap_and_notice("t1").is_err());
        assert!(db.read_runtime_gap_ack_inputs("t2").is_err());
        assert!(start.elapsed() < DB_BUSY_TIMEOUT);
        let timeout: i64 = db
            .lock()
            .pragma_query_value(None, "busy_timeout", |row| row.get(0))
            .expect("busy timeout");
        assert_eq!(timeout, 5000);
        external.execute_batch("ROLLBACK").expect("release writer");
        assert!(
            db.persist_thread_state_event(&json!({
                "threadId":"t1","status":"error","attention":"error"
            }))
            .expect("persist failure state")
        );
        // Check the durable row independently, before a history read can retry it.
        let refused: i64 = external
            .query_row(
                "SELECT refused_events FROM thread_runtime_gaps WHERE thread_id=?",
                ["t1"],
                |row| row.get(0),
            )
            .expect("persisted on error transition");
        assert_eq!(refused, 5);
        assert!(db.delete_thread("t0", &bus).expect("delete"));
        let bytes = 5 * serde_json::to_vec(&events).expect("json").len();
        for i in 1..32 {
            let gap = db
                .read_runtime_gap_and_notice(&format!("t{i}"))
                .expect("recover")
                .0
                .expect("gap");
            assert_eq!(gap["refusedEvents"], 5);
            assert_eq!(gap["refusedBytes"], bytes);
        }
        assert!(db.runtime.lock().expect("runtime").pending.is_empty());
        assert!(
            db.read_runtime_gap_and_notice("t0")
                .expect("deleted")
                .0
                .is_none()
        );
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
        let first = db
            .thread_history_items_page("t-large", 1, None)
            .expect("first page")
            .expect("present");
        assert_eq!(first["items"].as_array().map(Vec::len), Some(1));
        assert_eq!(first["hasMore"], true);
        let before = first["nextCursor"].as_i64().expect("cursor");
        let second = db
            .thread_history_items_page("t-large", 1, Some(before))
            .expect("second page")
            .expect("present");
        assert_eq!(second["items"].as_array().map(Vec::len), Some(1));
        assert_eq!(second["hasMore"], false);
        assert_eq!(second["nextCursor"], Value::Null);
        db.clean_shutdown();
    }

    #[test]
    fn history_page_does_not_materialize_the_extra_row() {
        let conn = Connection::open_in_memory().expect("connection");
        let (rows, bytes, has_more) = query_page_with_bytes(
            &conn,
            "SELECT 'small' AS payload UNION ALL SELECT zeroblob(1000000)",
            &[],
            1,
        )
        .expect("page");
        assert_eq!(rows, vec![json!({"payload": "small"})]);
        assert_eq!(bytes, "payload".len() + "small".len());
        assert!(has_more);
    }
}
