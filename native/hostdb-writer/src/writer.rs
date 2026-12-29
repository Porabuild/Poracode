//! Cluster 1 catalog writes and terminal scrollback persistence. The
//! TypeScript scrollback and ledger writers are test-only parity references.
//!
//! RPC params are JSON objects. Thread/project payloads use the same
//! camelCase shapes as the TypeScript domain types; single-column and
//! metadata ops accept flat fields (or a nested `update`/object field).

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value};

use crate::migrations::transforms::{js_len, sha256_hex};

pub(crate) mod activity;
mod catalog_intents;
mod catalog_project;
mod catalog_thread;
mod checkpoint;
pub mod cluster2;
pub mod cluster3;
pub mod cluster4;
pub mod cluster5;
pub mod cluster6;
mod crew;
pub mod custody;
mod delegated;
mod grants;
mod history_gap;
mod housekeeping;
mod imports;
mod maintenance;
pub use maintenance::compact_database;
mod mirror;
pub(crate) mod notes;
mod profile;
mod recovery;
pub(crate) mod runtime_epoch;
pub use runtime_epoch::RuntimeEpoch;
pub mod repositories;
mod snapshot;
mod terminal_recovery;
pub(crate) mod thread_pull_requests;
mod thread_state;
pub(crate) mod usage_ledger;
pub(crate) mod usage_pricing;
mod worktrees;

pub const EXECUTION_CUSTODY_ERROR: &str =
    "Execution custody is unresolved. Retirement is not confirmed and recovery is blocked.";
const MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS: i64 = 200_000;
const TERMINAL_SCROLLBACK_CHUNK_CHARS: usize = 8_192;
const MAX_TERMINAL_COLUMN_CHANGES: usize = 2 * 1024 + 1;
const MAX_RETAINED_SPANS: usize = 1024;
const MAX_TERMINAL_GENERATION_BOUNDARIES: usize = 256;

#[derive(Debug, Clone)]
pub struct OpError {
    pub code: String,
    pub message: String,
}

impl OpError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
    pub fn err(message: impl Into<String>) -> Self {
        Self::new("error", message)
    }
}

impl std::fmt::Display for OpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

pub(crate) type OpResult<T> = Result<T, OpError>;

pub(crate) fn failed(message: impl Into<String>) -> OpError {
    OpError::err(message)
}

/// SQLite result code in the shape better-sqlite3 exposes on `err.code`.
/// better-sqlite3 uses `sqlite3_extended_errcode`, so preserve the extended
/// result (`SQLITE_CONSTRAINT_UNIQUE`, `SQLITE_IOERR_WRITE`, …) whenever SQLite
/// provides one and fall back to the primary code for unknown future variants.
fn sqlite_result_code_name(error: &rusqlite::ffi::Error) -> &'static str {
    use rusqlite::ffi;
    match error.extended_code.get() {
        ffi::SQLITE_ERROR_MISSING_COLLSEQ => "SQLITE_ERROR_MISSING_COLLSEQ",
        ffi::SQLITE_ERROR_RETRY => "SQLITE_ERROR_RETRY",
        ffi::SQLITE_ERROR_SNAPSHOT => "SQLITE_ERROR_SNAPSHOT",
        ffi::SQLITE_IOERR_READ => "SQLITE_IOERR_READ",
        ffi::SQLITE_IOERR_SHORT_READ => "SQLITE_IOERR_SHORT_READ",
        ffi::SQLITE_IOERR_WRITE => "SQLITE_IOERR_WRITE",
        ffi::SQLITE_IOERR_FSYNC => "SQLITE_IOERR_FSYNC",
        ffi::SQLITE_IOERR_DIR_FSYNC => "SQLITE_IOERR_DIR_FSYNC",
        ffi::SQLITE_IOERR_TRUNCATE => "SQLITE_IOERR_TRUNCATE",
        ffi::SQLITE_IOERR_FSTAT => "SQLITE_IOERR_FSTAT",
        ffi::SQLITE_IOERR_UNLOCK => "SQLITE_IOERR_UNLOCK",
        ffi::SQLITE_IOERR_RDLOCK => "SQLITE_IOERR_RDLOCK",
        ffi::SQLITE_IOERR_DELETE => "SQLITE_IOERR_DELETE",
        ffi::SQLITE_IOERR_BLOCKED => "SQLITE_IOERR_BLOCKED",
        ffi::SQLITE_IOERR_NOMEM => "SQLITE_IOERR_NOMEM",
        ffi::SQLITE_IOERR_ACCESS => "SQLITE_IOERR_ACCESS",
        ffi::SQLITE_IOERR_CHECKRESERVEDLOCK => "SQLITE_IOERR_CHECKRESERVEDLOCK",
        ffi::SQLITE_IOERR_LOCK => "SQLITE_IOERR_LOCK",
        ffi::SQLITE_IOERR_CLOSE => "SQLITE_IOERR_CLOSE",
        ffi::SQLITE_IOERR_DIR_CLOSE => "SQLITE_IOERR_DIR_CLOSE",
        ffi::SQLITE_IOERR_SHMOPEN => "SQLITE_IOERR_SHMOPEN",
        ffi::SQLITE_IOERR_SHMSIZE => "SQLITE_IOERR_SHMSIZE",
        ffi::SQLITE_IOERR_SHMLOCK => "SQLITE_IOERR_SHMLOCK",
        ffi::SQLITE_IOERR_SHMMAP => "SQLITE_IOERR_SHMMAP",
        ffi::SQLITE_IOERR_SEEK => "SQLITE_IOERR_SEEK",
        ffi::SQLITE_IOERR_DELETE_NOENT => "SQLITE_IOERR_DELETE_NOENT",
        ffi::SQLITE_IOERR_MMAP => "SQLITE_IOERR_MMAP",
        ffi::SQLITE_IOERR_GETTEMPPATH => "SQLITE_IOERR_GETTEMPPATH",
        ffi::SQLITE_IOERR_CONVPATH => "SQLITE_IOERR_CONVPATH",
        ffi::SQLITE_IOERR_VNODE => "SQLITE_IOERR_VNODE",
        ffi::SQLITE_IOERR_AUTH => "SQLITE_IOERR_AUTH",
        ffi::SQLITE_IOERR_BEGIN_ATOMIC => "SQLITE_IOERR_BEGIN_ATOMIC",
        ffi::SQLITE_IOERR_COMMIT_ATOMIC => "SQLITE_IOERR_COMMIT_ATOMIC",
        ffi::SQLITE_IOERR_ROLLBACK_ATOMIC => "SQLITE_IOERR_ROLLBACK_ATOMIC",
        ffi::SQLITE_IOERR_DATA => "SQLITE_IOERR_DATA",
        ffi::SQLITE_IOERR_CORRUPTFS => "SQLITE_IOERR_CORRUPTFS",
        ffi::SQLITE_IOERR_IN_PAGE => "SQLITE_IOERR_IN_PAGE",
        ffi::SQLITE_LOCKED_SHAREDCACHE => "SQLITE_LOCKED_SHAREDCACHE",
        ffi::SQLITE_LOCKED_VTAB => "SQLITE_LOCKED_VTAB",
        ffi::SQLITE_BUSY_RECOVERY => "SQLITE_BUSY_RECOVERY",
        ffi::SQLITE_BUSY_SNAPSHOT => "SQLITE_BUSY_SNAPSHOT",
        ffi::SQLITE_BUSY_TIMEOUT => "SQLITE_BUSY_TIMEOUT",
        ffi::SQLITE_CANTOPEN_NOTEMPDIR => "SQLITE_CANTOPEN_NOTEMPDIR",
        ffi::SQLITE_CANTOPEN_ISDIR => "SQLITE_CANTOPEN_ISDIR",
        ffi::SQLITE_CANTOPEN_FULLPATH => "SQLITE_CANTOPEN_FULLPATH",
        ffi::SQLITE_CANTOPEN_CONVPATH => "SQLITE_CANTOPEN_CONVPATH",
        ffi::SQLITE_CANTOPEN_DIRTYWAL => "SQLITE_CANTOPEN_DIRTYWAL",
        ffi::SQLITE_CANTOPEN_SYMLINK => "SQLITE_CANTOPEN_SYMLINK",
        ffi::SQLITE_CORRUPT_VTAB => "SQLITE_CORRUPT_VTAB",
        ffi::SQLITE_CORRUPT_SEQUENCE => "SQLITE_CORRUPT_SEQUENCE",
        ffi::SQLITE_CORRUPT_INDEX => "SQLITE_CORRUPT_INDEX",
        ffi::SQLITE_READONLY_RECOVERY => "SQLITE_READONLY_RECOVERY",
        ffi::SQLITE_READONLY_CANTLOCK => "SQLITE_READONLY_CANTLOCK",
        ffi::SQLITE_READONLY_ROLLBACK => "SQLITE_READONLY_ROLLBACK",
        ffi::SQLITE_READONLY_DBMOVED => "SQLITE_READONLY_DBMOVED",
        ffi::SQLITE_READONLY_CANTINIT => "SQLITE_READONLY_CANTINIT",
        ffi::SQLITE_READONLY_DIRECTORY => "SQLITE_READONLY_DIRECTORY",
        ffi::SQLITE_ABORT_ROLLBACK => "SQLITE_ABORT_ROLLBACK",
        ffi::SQLITE_CONSTRAINT_CHECK => "SQLITE_CONSTRAINT_CHECK",
        ffi::SQLITE_CONSTRAINT_COMMITHOOK => "SQLITE_CONSTRAINT_COMMITHOOK",
        ffi::SQLITE_CONSTRAINT_FOREIGNKEY => "SQLITE_CONSTRAINT_FOREIGNKEY",
        ffi::SQLITE_CONSTRAINT_FUNCTION => "SQLITE_CONSTRAINT_FUNCTION",
        ffi::SQLITE_CONSTRAINT_NOTNULL => "SQLITE_CONSTRAINT_NOTNULL",
        ffi::SQLITE_CONSTRAINT_PRIMARYKEY => "SQLITE_CONSTRAINT_PRIMARYKEY",
        ffi::SQLITE_CONSTRAINT_TRIGGER => "SQLITE_CONSTRAINT_TRIGGER",
        ffi::SQLITE_CONSTRAINT_UNIQUE => "SQLITE_CONSTRAINT_UNIQUE",
        ffi::SQLITE_CONSTRAINT_VTAB => "SQLITE_CONSTRAINT_VTAB",
        ffi::SQLITE_CONSTRAINT_ROWID => "SQLITE_CONSTRAINT_ROWID",
        ffi::SQLITE_CONSTRAINT_PINNED => "SQLITE_CONSTRAINT_PINNED",
        ffi::SQLITE_CONSTRAINT_DATATYPE => "SQLITE_CONSTRAINT_DATATYPE",
        ffi::SQLITE_AUTH_USER => "SQLITE_AUTH_USER",
        _ => primary_sqlite_code(error.code),
    }
}

/// Primary SQLite result code for an unknown future extended result.
fn primary_sqlite_code(code: rusqlite::ErrorCode) -> &'static str {
    use rusqlite::ErrorCode;
    match code {
        ErrorCode::InternalMalfunction => "SQLITE_INTERNAL",
        ErrorCode::PermissionDenied => "SQLITE_PERM",
        ErrorCode::OperationAborted => "SQLITE_ABORT",
        ErrorCode::DatabaseBusy => "SQLITE_BUSY",
        ErrorCode::DatabaseLocked => "SQLITE_LOCKED",
        ErrorCode::OutOfMemory => "SQLITE_NOMEM",
        ErrorCode::ReadOnly => "SQLITE_READONLY",
        ErrorCode::OperationInterrupted => "SQLITE_INTERRUPT",
        ErrorCode::SystemIoFailure => "SQLITE_IOERR",
        ErrorCode::DatabaseCorrupt => "SQLITE_CORRUPT",
        ErrorCode::NotFound => "SQLITE_NOTFOUND",
        ErrorCode::DiskFull => "SQLITE_FULL",
        ErrorCode::CannotOpen => "SQLITE_CANTOPEN",
        ErrorCode::FileLockingProtocolFailed => "SQLITE_PROTOCOL",
        ErrorCode::SchemaChanged => "SQLITE_SCHEMA",
        ErrorCode::TooBig => "SQLITE_TOOBIG",
        ErrorCode::ConstraintViolation => "SQLITE_CONSTRAINT",
        ErrorCode::TypeMismatch => "SQLITE_MISMATCH",
        ErrorCode::ApiMisuse => "SQLITE_MISUSE",
        ErrorCode::NoLargeFileSupport => "SQLITE_NOLFS",
        ErrorCode::AuthorizationForStatementDenied => "SQLITE_AUTH",
        ErrorCode::ParameterOutOfRange => "SQLITE_RANGE",
        ErrorCode::NotADatabase => "SQLITE_NOTADB",
        // `ErrorCode` is non-exhaustive; SQLITE_ERROR is the generic result.
        _ => "SQLITE_ERROR",
    }
}

pub(crate) fn sql_failed(error: rusqlite::Error) -> OpError {
    if let rusqlite::Error::SqliteFailure(inner, _) = &error {
        return OpError::new(sqlite_result_code_name(inner), error.to_string());
    }
    failed(error.to_string())
}

/// Runtime/serve error payload. SQLite failures carry the better-sqlite3
/// `code` and `name` so the host can classify retryable (BUSY/LOCKED), storage
/// (FULL/READONLY/IOERR) and fatal (CORRUPT/NOTADB) outcomes after a
/// child-process round trip.
pub fn error_json(error: &OpError) -> Value {
    let mut map = Map::new();
    map.insert("message".to_string(), Value::String(error.message.clone()));
    if !error.code.is_empty() && error.code != "error" {
        map.insert("code".to_string(), Value::String(error.code.clone()));
        if error.code.starts_with("SQLITE_") {
            map.insert("name".to_string(), Value::String("SqliteError".to_string()));
        }
    }
    Value::Object(map)
}

pub fn json_string(value: &Value) -> String {
    crate::js_json::json_string(value)
}

pub(crate) fn obj(params: &Value) -> OpResult<&Map<String, Value>> {
    params
        .as_object()
        .ok_or_else(|| failed("params must be an object"))
}

pub(crate) fn req_str(params: &Value, key: &str) -> OpResult<String> {
    obj(params)?
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| failed(format!("params.{key} must be a string")))
}

pub(crate) fn opt_str_value(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::String(s)) => Some(s.clone()),
        _ => None,
    }
}

pub(crate) fn req_value<'a>(params: &'a Value, key: &str) -> OpResult<&'a Value> {
    obj(params)?
        .get(key)
        .ok_or_else(|| failed(format!("params.{key} is required")))
}

pub(crate) fn str_field<'a>(map: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    map.get(key).and_then(Value::as_str)
}

pub(crate) fn string_array(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn params_string_array(params: &Value, key: &str) -> OpResult<Vec<String>> {
    match obj(params)?.get(key) {
        Some(value) => Ok(string_array(value)),
        None => Ok(vec![]),
    }
}

pub(crate) fn present_non_null<'a>(map: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    map.get(key).filter(|v| !v.is_null())
}

pub(crate) fn json_field(map: &Map<String, Value>, key: &str) -> Option<String> {
    present_non_null(map, key).map(json_string)
}

pub(crate) fn bool_to_int(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Bool(true)) => 1,
        Some(Value::Number(n)) if n.as_i64().is_some_and(|i| i != 0) => 1,
        _ => 0,
    }
}

/// Current time as an ISO-8601 UTC string with millisecond precision.
pub fn now_iso() -> String {
    format_iso8601(now_ms())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn format_iso8601(epoch_ms: i64) -> String {
    let seconds = epoch_ms.div_euclid(1000);
    let millis = epoch_ms.rem_euclid(1000);
    let days = seconds.div_euclid(86_400);
    let day_seconds = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = day_seconds / 3600;
    let minute = (day_seconds % 3600) / 60;
    let second = day_seconds % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn civil_from_days(days_since_epoch: i64) -> (i64, i64, i64) {
    // Howard Hinnant's civil_from_days.
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (if month <= 2 { y + 1 } else { y }, month, day)
}

// ── Project upsert (upsertStatements.ts) ─────────────────────────────

struct ProjectMutable {
    name: String,
    icon: Option<String>,
    location_kind: String,
    location_path: Option<String>,
    location_distro: Option<String>,
    location_linux_path: Option<String>,
    location_unc_path: Option<String>,
    last_draft_config: Option<String>,
    scripts: Option<String>,
    search_settings: Option<String>,
    worktree_location: Option<String>,
    mcp_servers: Option<String>,
    gh_account: Option<String>,
    worktree_base_branch: Option<String>,
    pinned_branches: Option<String>,
    plugin_overrides: Option<String>,
    workspace_id: Option<String>,
    disabled: i64,
}

fn project_mutable(project: &Value) -> OpResult<ProjectMutable> {
    let map = project
        .as_object()
        .ok_or_else(|| failed("project must be an object"))?;
    let location = map
        .get("location")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let kind = str_field(&location, "kind").unwrap_or("").to_string();
    let is_wsl = kind == "wsl";
    let pinned = map
        .get("pinnedBranches")
        .and_then(Value::as_array)
        .is_some_and(|items| !items.is_empty());
    let plugin_overrides = present_non_null(map, "pluginOverrides")
        .filter(|value| value.as_object().is_some_and(|o| !o.is_empty()))
        .map(json_string);
    Ok(ProjectMutable {
        name: str_field(map, "name").unwrap_or("").to_string(),
        icon: opt_str_value(map.get("icon")),
        location_kind: kind.clone(),
        location_path: if is_wsl {
            None
        } else {
            opt_str_value(location.get("path"))
        },
        location_distro: if is_wsl {
            opt_str_value(location.get("distro"))
        } else {
            None
        },
        location_linux_path: if is_wsl {
            opt_str_value(location.get("linuxPath"))
        } else {
            None
        },
        location_unc_path: if is_wsl {
            opt_str_value(location.get("uncPath"))
        } else {
            None
        },
        last_draft_config: present_non_null(map, "lastDraftConfig").map(|config| {
            let mut pinned = config.clone();
            crew::pin_config(&mut pinned);
            json_string(&pinned)
        }),
        scripts: json_field(map, "scripts"),
        search_settings: json_field(map, "searchSettings"),
        worktree_location: json_field(map, "worktreeLocation"),
        mcp_servers: json_field(map, "mcpServers"),
        gh_account: json_field(map, "ghAccount"),
        worktree_base_branch: opt_str_value(map.get("worktreeBaseBranch")),
        pinned_branches: if pinned {
            json_field(map, "pinnedBranches")
        } else {
            None
        },
        plugin_overrides,
        workspace_id: opt_str_value(map.get("workspaceId")),
        disabled: bool_to_int(map.get("disabled")),
    })
}

pub fn run_project_upsert(conn: &Connection, project: &Value, sort_order: i64) -> OpResult<()> {
    let map = project
        .as_object()
        .ok_or_else(|| failed("project must be an object"))?;
    mirror::guard_incoming(project.get("lastDraftConfig"))?;
    let mutable = project_mutable(project)?;
    let id = str_field(map, "id").unwrap_or("");
    let created_at = str_field(map, "createdAt").unwrap_or("");
    conn.execute(
        "INSERT INTO projects (
       id, name, icon, location_kind, location_path, location_distro, location_linux_path,
       location_unc_path, last_draft_config, scripts, search_settings, worktree_location,
       mcp_servers, gh_account, worktree_base_branch, pinned_branches, plugin_overrides,
       workspace_id, disabled, sort_order, created_at
     ) VALUES (
       ?, ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?, ?,
       ?, ?, ?, ?, ?,
       ?, ?, ?, ?
     )
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       icon = excluded.icon,
       location_kind = excluded.location_kind,
       location_path = excluded.location_path,
       location_distro = excluded.location_distro,
       location_linux_path = excluded.location_linux_path,
       location_unc_path = excluded.location_unc_path,
       last_draft_config = excluded.last_draft_config,
       scripts = excluded.scripts,
       search_settings = excluded.search_settings,
       worktree_location = excluded.worktree_location,
       mcp_servers = excluded.mcp_servers,
       gh_account = excluded.gh_account,
       worktree_base_branch = excluded.worktree_base_branch,
       pinned_branches = excluded.pinned_branches,
       plugin_overrides = excluded.plugin_overrides,
       workspace_id = excluded.workspace_id,
       disabled = excluded.disabled,
       sort_order = excluded.sort_order",
        params![
            id,
            mutable.name,
            mutable.icon,
            mutable.location_kind,
            mutable.location_path,
            mutable.location_distro,
            mutable.location_linux_path,
            mutable.location_unc_path,
            mutable.last_draft_config,
            mutable.scripts,
            mutable.search_settings,
            mutable.worktree_location,
            mutable.mcp_servers,
            mutable.gh_account,
            mutable.worktree_base_branch,
            mutable.pinned_branches,
            mutable.plugin_overrides,
            mutable.workspace_id,
            mutable.disabled,
            sort_order,
            created_at
        ],
    )
    .map_err(sql_failed)?;
    Ok(())
}

/// A single fixed row is shared with the renderer, schedules and app controls.
/// Keep the user's saved location and metadata even across concurrent launches.
fn ensure_home_project(conn: &Connection, params: &Value) -> OpResult<Value> {
    use rusqlite::{Transaction, TransactionBehavior};
    use serde_json::json;
    const HOME: &str = "__lightcode_home__";
    let path = req_str(params, "path")?;
    let kind = req_str(params, "kind")?;
    if path.is_empty() || !matches!(kind.as_str(), "posix" | "windows") {
        return Err(failed("Invalid Home project location"));
    }
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let existing = crate::reader::catalog_projects_by_ids(&tx, &[HOME.to_owned()])?.pop();
    let created = existing.is_none();
    let project = if let Some(project) = existing {
        project
    } else {
        let project = json!({
            "id":HOME, "name":"Home", "location":{"kind":kind, "path":path},
            "disabled":true, "createdAt":now_iso()
        });
        run_project_upsert(&tx, &project, 0)?;
        project
    };
    tx.commit().map_err(sql_failed)?;
    Ok(json!({"project":project, "created":created}))
}

fn op_upsert_project(conn: &Connection, params: &Value) -> OpResult<Value> {
    let project = req_value(params, "project")?;
    let sort_order = obj(params)?
        .get("sortOrder")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_failed)?;
    mirror::guard_selection(
        &tx,
        "SELECT last_draft_config FROM projects WHERE id = ?",
        &req_str(project, "id")?,
    )?;
    run_project_upsert(&tx, project, sort_order)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

// ── Thread upsert (upsertStatements.ts + projectsThreads.ts) ─────────

struct StoredThread {
    agent_kind: String,
    agent_instance_id: Option<String>,
    config: String,
    can_resume_with_config: i64,
    session_ref: Option<String>,
    presentation_mode: String,
}

fn read_stored_thread(conn: &Connection, thread_id: &str) -> OpResult<Option<StoredThread>> {
    conn.query_row(
        "SELECT agent_kind, agent_instance_id, config, can_resume_with_config, session_ref, presentation_mode FROM threads WHERE id = ?",
        [thread_id],
        |row| {
            Ok(StoredThread {
                agent_kind: row.get(0)?,
                agent_instance_id: row.get(1)?,
                config: row.get(2)?,
                can_resume_with_config: row.get(3)?,
                session_ref: row.get(4)?,
                presentation_mode: row.get(5)?,
            })
        },
    )
    .optional().map_err(sql_failed)
}

fn grok_saved_refusal(agent_kind: &str, config: &Value) -> bool {
    if !(agent_kind == "grok" || agent_kind.starts_with("grok:")) {
        return false;
    }
    matches!(
        config.get("runtimeVariant").and_then(Value::as_str),
        Some("history-without-session" | "retired")
    )
}

/// `normalizeProviderRuntimeSelection` (Grok policy only, the sole registered
/// policy in `providerRuntimeSelection.ts`).
pub fn normalize_thread_selection(thread: &Value) -> Value {
    normalize_selection(thread, false)
}

fn normalize_selection(thread: &Value, migration_only: bool) -> Value {
    let Some(map) = thread.as_object() else {
        return thread.clone();
    };
    let mut selection = thread.clone();
    let agent_kind = str_field(map, "agentKind").unwrap_or("").to_string();
    if migration_only && legacy_grok_target(&agent_kind).is_none() {
        return selection;
    }
    let config_obj = map
        .get("config")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let session_ref = map
        .get("sessionRef")
        .filter(|s| migration_only || !s.is_null());
    let provider_session_id = session_ref
        .as_ref()
        .and_then(|s| s.get("providerSessionId"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let session_present = session_ref.is_some();
    if let Some((new_kind, new_config)) = migrate_grok_selection_value(
        &agent_kind,
        config_obj,
        session_present,
        provider_session_id.clone(),
        false,
    ) {
        selection["agentKind"] = Value::String(new_kind);
        selection["config"] = Value::Object(new_config);
    }
    // normalizeGrokRuntimeSelection second phase.
    let is_grok = str_field(selection.as_object().unwrap_or(&Map::new()), "agentKind")
        .is_some_and(|kind| kind == "grok" || kind.starts_with("grok:"));
    if !is_grok {
        return selection;
    }
    let selected_variant = selection["config"]
        .get("runtimeVariant")
        .and_then(Value::as_str)
        .map(str::to_string);
    if grok_saved_refusal(
        str_field(selection.as_object().unwrap_or(&Map::new()), "agentKind").unwrap_or(""),
        &selection["config"],
    ) {
        return selection;
    }
    let presentation_mode = selection
        .as_object()
        .and_then(|m| m.get("presentationMode"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let runtime_variant: Option<String> = match provider_session_id.as_deref() {
        Some(id) if !id.is_empty() => {
            if id.starts_with("sdk:") {
                Some("sdk".to_string())
            } else if presentation_mode.as_deref() == Some("terminal") {
                Some("cli".to_string())
            } else {
                Some("acp".to_string())
            }
        }
        _ => selected_variant.clone(),
    };
    let next_presentation: Option<String> = match presentation_mode.clone() {
        Some(existing) => Some(existing),
        None => match runtime_variant.as_deref() {
            Some("sdk" | "acp") => Some("gui".to_string()),
            _ => None,
        },
    };
    if runtime_variant == selected_variant && next_presentation == presentation_mode {
        return selection;
    }
    if let Some(sel) = selection.as_object_mut() {
        if let Some(variant) = runtime_variant.clone()
            && let Some(config) = sel.get_mut("config").and_then(Value::as_object_mut)
        {
            config.insert("runtimeVariant".to_string(), Value::String(variant));
        }
        if let Some(pm) = next_presentation {
            sel.insert("presentationMode".to_string(), Value::String(pm));
        }
    }
    selection
}

fn legacy_grok_target(kind: &str) -> Option<String> {
    if kind == "cursor" || kind.starts_with("cursor:") {
        Some(format!("grok{}", &kind["cursor".len()..]))
    } else {
        None
    }
}

fn migrate_grok_selection_value(
    agent_kind: &str,
    config: Map<String, Value>,
    session_present: bool,
    session_provider_id: Option<String>,
    has_saved_history: bool,
) -> Option<(String, Map<String, Value>)> {
    let target = legacy_grok_target(agent_kind)?;
    let runtime_variant = if session_present {
        if session_provider_id
            .as_deref()
            .is_some_and(|id| id.starts_with("sdk:"))
        {
            "sdk"
        } else {
            "retired"
        }
    } else if has_saved_history {
        "history-without-session"
    } else {
        "sdk"
    };
    let mut next_config = config;
    next_config.insert(
        "runtimeVariant".to_string(),
        Value::String(runtime_variant.to_string()),
    );
    let binding_matches = next_config
        .get("selectionBinding")
        .and_then(Value::as_object)
        .is_some_and(|binding| {
            binding.get("version").and_then(Value::as_i64) == Some(1)
                && binding
                    .get("owner")
                    .and_then(Value::as_object)
                    .and_then(|owner| owner.get("agentKind"))
                    .and_then(Value::as_str)
                    == Some(agent_kind)
        });
    if binding_matches
        && let Some(binding) = next_config
            .get_mut("selectionBinding")
            .and_then(Value::as_object_mut)
        && let Some(owner) = binding.get_mut("owner").and_then(Value::as_object_mut)
    {
        owner.insert("agentKind".to_string(), Value::String(target.clone()));
    }
    Some((target, next_config))
}

fn blocked_stored_thread_runtime(stored: Option<&StoredThread>) -> Option<StoredThread> {
    let stored = stored?;
    let config = serde_json::from_str::<Value>(&stored.config).unwrap_or(Value::Null);
    // savedProviderRuntimeRefusal normalizes first; approximate with the
    // stored config's runtimeVariant after Grok normalization.
    let normalized_kind =
        legacy_grok_target(&stored.agent_kind).unwrap_or_else(|| stored.agent_kind.clone());
    let mut normalized_config = config.clone();
    if let (Some(_), Some(obj)) = (
        legacy_grok_target(&stored.agent_kind),
        normalized_config.as_object_mut(),
    ) {
        // migrateLegacy would stamp a variant; mirror via helper on a clone.
        if let Some((_k, migrated)) = migrate_grok_selection_value(
            &stored.agent_kind,
            obj.clone(),
            stored.session_ref.is_some(),
            stored
                .session_ref
                .as_deref()
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                .and_then(|v| {
                    v.get("providerSessionId")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                }),
            false,
        ) {
            normalized_config = Value::Object(migrated);
        }
    }
    if grok_saved_refusal(&normalized_kind, &normalized_config) {
        // Clone fields out of `stored` (owned copy).
        Some(StoredThread {
            agent_kind: stored.agent_kind.clone(),
            agent_instance_id: stored.agent_instance_id.clone(),
            config: stored.config.clone(),
            can_resume_with_config: stored.can_resume_with_config,
            session_ref: stored.session_ref.clone(),
            presentation_mode: stored.presentation_mode.clone(),
        })
    } else {
        None
    }
}

pub(crate) struct ThreadUpsertOptions {
    pub(crate) runtime_owner: Option<String>,
    pub(crate) write_thread_status_source: bool,
    pub(crate) write_error_message: bool,
}

pub(crate) fn run_thread_upsert(
    conn: &Connection,
    thread_in: &Value,
    sort_order: impl rusqlite::ToSql,
    options: &ThreadUpsertOptions,
) -> OpResult<Value> {
    let mut thread = normalize_selection(thread_in, true);
    crew::pin(&mut thread);
    mirror::guard_incoming(thread.get("config"))?;
    let map = thread
        .as_object()
        .cloned()
        .ok_or_else(|| failed("thread must be an object"))?;
    let thread_id = str_field(&map, "id").unwrap_or("").to_string();
    let stored = read_stored_thread(conn, &thread_id)?;
    if let Some(stored) = &stored {
        mirror::guard_json(&stored.config)?;
    }
    let owner: Option<StoredThread> = if options.runtime_owner.as_deref() == Some("replica") {
        stored
    } else if options.runtime_owner.as_deref() == Some("retarget") {
        None
    } else {
        blocked_stored_thread_runtime(stored.as_ref())
    };
    let status = str_field(&map, "status").unwrap_or("").to_string();
    let error_message: Option<String> = if options.write_error_message && status == "error" {
        opt_str_value(map.get("errorMessage"))
    } else {
        None
    };
    let thread_status_source: Option<String> = if options.write_thread_status_source {
        opt_str_value(map.get("threadStatusSource"))
    } else {
        None
    };
    let config_json = map
        .get("config")
        .map(json_string)
        .unwrap_or_else(|| "{}".to_string());
    let session_ref_json = present_non_null(&map, "sessionRef").map(json_string);
    let forked_from_json = present_non_null(&map, "forkedFrom").map(json_string);
    let status_source_update = if options.write_thread_status_source {
        "thread_status_source = excluded.thread_status_source,"
    } else {
        ""
    };
    let error_update = if options.write_error_message {
        "error_message = excluded.error_message,"
    } else {
        ""
    };
    let sql = format!(
        "INSERT INTO threads (
      id, project_id, workspace_id, title, agent_kind, agent_instance_id, config, status,
      attention, error_message, thread_status_source, can_resume_with_config, session_ref, terminal_prompt, worktree_path,
      worktree_branch, pr_number, group_id, group_name, parent_thread_id, forked_from, archived, archived_at, done, done_at,
      starred, presentation_mode, sort_order, created_at, updated_at,
      active_turn_started_at, last_turn_started_at, last_turn_ended_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, NULL, ?,
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?
    )
    ON CONFLICT(id) DO UPDATE SET
      workspace_id = excluded.workspace_id,
      title = excluded.title,
      agent_kind = excluded.agent_kind,
      agent_instance_id = excluded.agent_instance_id,
      config = excluded.config,
      status = excluded.status,
      attention = excluded.attention,
      {error_update}
      {status_source_update}
      can_resume_with_config = excluded.can_resume_with_config,
      session_ref = excluded.session_ref,
      terminal_prompt = excluded.terminal_prompt,
      worktree_path = excluded.worktree_path,
      worktree_branch = excluded.worktree_branch,
      pr_number = excluded.pr_number,
      group_id = excluded.group_id,
      group_name = excluded.group_name,
      parent_thread_id = excluded.parent_thread_id,
      forked_from = excluded.forked_from,
      archived = excluded.archived,
      archived_at = excluded.archived_at,
      done = excluded.done,
      done_at = excluded.done_at,
      starred = excluded.starred,
      presentation_mode = excluded.presentation_mode,
      sort_order = excluded.sort_order,
      updated_at = excluded.updated_at,
      active_turn_started_at = excluded.active_turn_started_at,
      last_turn_started_at = excluded.last_turn_started_at,
      last_turn_ended_at = excluded.last_turn_ended_at"
    );
    let pr_number: Option<i64> = map.get("prNumber").and_then(Value::as_i64);
    conn.execute(
        &sql,
        params![
            thread_id,
            str_field(&map, "projectId").unwrap_or(""),
            opt_str_value(map.get("workspaceId")),
            str_field(&map, "title").unwrap_or(""),
            owner
                .as_ref()
                .map(|o| o.agent_kind.clone())
                .unwrap_or_else(|| str_field(&map, "agentKind").unwrap_or("").to_string()),
            owner
                .as_ref()
                .and_then(|o| o.agent_instance_id.clone())
                .or_else(|| {
                    if owner.is_some() {
                        None
                    } else {
                        opt_str_value(map.get("agentInstanceId"))
                    }
                }),
            owner
                .as_ref()
                .map(|o| o.config.clone())
                .unwrap_or(config_json),
            status,
            str_field(&map, "attention").unwrap_or(""),
            error_message,
            thread_status_source,
            owner
                .as_ref()
                .map(|o| o.can_resume_with_config)
                .unwrap_or_else(|| bool_to_int(map.get("canResumeWithConfig"))),
            owner
                .as_ref()
                .and_then(|o| o.session_ref.clone())
                .or_else(|| {
                    if owner.is_some() {
                        None
                    } else {
                        session_ref_json
                    }
                }),
            opt_str_value(map.get("worktreePath")),
            opt_str_value(map.get("worktreeBranch")),
            pr_number,
            opt_str_value(map.get("groupId")),
            opt_str_value(map.get("groupName")),
            opt_str_value(map.get("parentThreadId")),
            forked_from_json,
            bool_to_int(map.get("archived")),
            opt_str_value(map.get("archivedAt")),
            bool_to_int(map.get("done")),
            opt_str_value(map.get("doneAt")),
            bool_to_int(map.get("starred")),
            owner
                .as_ref()
                .map(|o| o.presentation_mode.clone())
                .unwrap_or_else(|| str_field(&map, "presentationMode")
                    .unwrap_or("terminal")
                    .to_string()),
            sort_order,
            str_field(&map, "createdAt").unwrap_or(""),
            str_field(&map, "updatedAt").unwrap_or(""),
            opt_str_value(map.get("activeTurnStartedAt")),
            opt_str_value(map.get("lastTurnStartedAt")),
            opt_str_value(map.get("lastTurnEndedAt"))
        ],
    )
    .map_err(sql_failed)?;
    Ok(thread)
}

fn update_thread_interrupted_turn(
    conn: &Connection,
    thread_id: &str,
    value: Option<&Value>,
) -> OpResult<()> {
    let stored: Option<String> = match value {
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Null) | None => None,
        Some(other) => Some(json_string(other)),
    };
    conn.execute(
        "UPDATE threads SET interrupted_turn = ? WHERE id = ? AND interrupted_turn IS NOT ?",
        params![stored, thread_id, stored],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn op_upsert_thread(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread = req_value(params, "thread")?.clone();
    let sort_order = obj(params)?
        .get("sortOrder")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let replica = obj(params)?
        .get("replica")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let interrupted_present = obj(params)?.contains_key("interruptedTurn");
    let interrupted_value = obj(params)?.get("interruptedTurn").cloned();
    let thread_id = thread
        .as_object()
        .and_then(|m| m.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_failed)?;
    let is_new = thread_slot(&tx, &thread_id)?.is_none();
    let options = ThreadUpsertOptions {
        runtime_owner: replica.then(|| "replica".to_string()),
        write_thread_status_source: !replica,
        write_error_message: !replica,
    };
    run_thread_upsert(&tx, &thread, sort_order, &options)?;
    if is_new {
        tx.execute(
            "INSERT OR IGNORE INTO main_created_threads (thread_id) VALUES (?)",
            [&thread_id],
        )
        .map_err(sql_failed)?;
    }
    if interrupted_present {
        update_thread_interrupted_turn(&tx, &thread_id, interrupted_value.as_ref())?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn thread_slot(conn: &Connection, id: &str) -> OpResult<Option<rusqlite::types::Value>> {
    conn.query_row("SELECT sort_order FROM threads WHERE id=?", [id], |row| {
        row.get(0)
    })
    .optional()
    .map_err(sql_failed)
}

/// A null expectation is insert-only. A launch or switch that read an
/// existing row must still own exactly that projection when it commits.
/// Ordering is independent of the projection and can be fractional.
fn save_host_thread(conn: &Connection, input: &Value) -> OpResult<Value> {
    let thread = req_value(input, "thread")?;
    let id = req_str(thread, "id")?;
    let expected = req_value(input, "expected")?;
    let kind = req_str(input, "kind")?;
    let retarget = match kind.as_str() {
        "retarget" => true,
        "launch" | "import" => false,
        _ => return Err(failed("Unknown thread write.")),
    };
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_failed)?;
    let slot = thread_slot(&tx, &id)?;
    let fresh = slot.is_none();
    if kind == "import" {
        if !fresh || !expected.is_null() {
            return Err(failed("Import target already exists"));
        }
        imports::validate(&tx, thread)?;
    }
    let order = match slot {
        None if expected.is_null() && !retarget => rusqlite::types::Value::Integer(
            input["sortOrder"]
                .as_i64()
                .ok_or_else(|| failed("Missing thread order."))?,
        ),
        Some(slot)
            if !expected.is_null()
                && expected["projectId"] == thread["projectId"]
                && (!retarget || expected["createdAt"] == thread["createdAt"])
                && crate::reader::edited_thread(&tx, &id)? == *expected =>
        {
            slot
        }
        _ => {
            return Err(failed(
                "The thread changed before the write. Refresh and retry.",
            ));
        }
    };
    let options = ThreadUpsertOptions {
        runtime_owner: retarget.then(|| "retarget".to_string()),
        write_thread_status_source: true,
        write_error_message: true,
    };
    run_thread_upsert(&tx, thread, order, &options)?;
    if fresh {
        tx.execute(
            "INSERT INTO main_created_threads (thread_id) VALUES (?)",
            [&id],
        )
        .map_err(sql_failed)?;
    }
    if retarget {
        update_thread_interrupted_turn(&tx, &id, Some(&Value::Null))?;
    }
    let result = crate::reader::edited_thread(&tx, &id)?;
    let result = if kind == "import" {
        serde_json::json!({"thread":result,"owner":imports::begin(&tx, &id)?})
    } else {
        result
    };
    tx.commit().map_err(sql_failed)?;
    Ok(result)
}

fn op_set_threads_done(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_ids = params_string_array(params, "threadIds")?;
    if thread_ids.is_empty() {
        return Ok(Value::from(0));
    }
    let done_at = req_str(params, "doneAt")?;
    let placeholders = thread_ids
        .iter()
        .map(|_| "?")
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "UPDATE threads
        SET done = 1, done_at = ?, starred = 0, updated_at = ?
        WHERE done = 0 AND id IN ({placeholders})"
    );
    let mut bind: Vec<Value> = vec![Value::String(done_at.clone()), Value::String(done_at)];
    bind.extend(thread_ids.iter().map(|id| Value::String(id.clone())));
    let changes = conn
        .execute(
            &sql,
            rusqlite::params_from_iter(bind.iter().map(|v| v.as_str().unwrap_or(""))),
        )
        .map_err(sql_failed)?;
    Ok(Value::from(changes as i64))
}

fn op_touch_thread_updated_at(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let updated_at = req_str(params, "updatedAt")?;
    let changes = conn
        .execute(
            "UPDATE threads SET updated_at = ? WHERE id = ? AND updated_at < ?",
            params![updated_at, thread_id, updated_at],
        )
        .map_err(sql_failed)?;
    Ok(Value::Bool(changes > 0))
}

fn op_set_thread_group(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let group_id = req_str(params, "groupId")?;
    let group_name = req_str(params, "groupName")?;
    conn.execute(
        "UPDATE threads SET group_id = ?, group_name = ? WHERE id = ?",
        params![group_id, group_name, thread_id],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_set_state(conn: &Connection, params: &Value) -> OpResult<Value> {
    let key = req_str(params, "key")?;
    let value = req_str(params, "value")?;
    conn.execute_cached(
        "INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

// ── Thread housekeeping ──────────────────────────────────────────────

// ── Experiment store (app_state splice writer) ───────────────────────

const EXPERIMENT_STORE_KEY: &str = "poracode-experiments-v1";
const MAX_EXPERIMENT_STATE_BYTES: usize = 16 * 1024 * 1024;

fn experiment_revision(raw: Option<&str>) -> String {
    format!("xh1:{}", sha256_hex(raw.unwrap_or("").as_bytes()))
}

mod experiment;

// ── Terminal scrollback store port ───────────────────────────────────

#[derive(Clone, Debug)]
struct ColumnChange {
    from_cursor: i64,
    columns: Option<i64>,
}

fn known_terminal_columns(value: Option<i64>) -> Option<i64> {
    value.filter(|columns| (20..=400).contains(columns))
}

fn safe_int(value: &Value) -> Option<i64> {
    let n = value.as_i64()?;
    if n.unsigned_abs() <= 9_007_199_254_740_991 {
        Some(n)
    } else {
        None
    }
}

fn sanitize_column_changes(raw: Option<&Value>) -> Vec<ColumnChange> {
    let Some(items) = raw.and_then(Value::as_array) else {
        return vec![];
    };
    if items.is_empty() {
        return vec![];
    }
    let mut result: Vec<ColumnChange> = Vec::new();
    for entry in items {
        let Some(entry_map) = entry.as_object() else {
            continue;
        };
        let Some(from_cursor_value) = entry_map.get("fromCursor") else {
            continue;
        };
        let Some(from_cursor) = safe_int(from_cursor_value).filter(|n| *n >= 0) else {
            continue;
        };
        let columns = entry_map
            .get("columns")
            .and_then(Value::as_i64)
            .and_then(|n| known_terminal_columns(Some(n)));
        result.push(ColumnChange {
            from_cursor,
            columns,
        });
    }
    result.sort_by_key(|change| change.from_cursor);
    if result.len() > MAX_TERMINAL_COLUMN_CHANGES {
        result.split_off(result.len() - MAX_TERMINAL_COLUMN_CHANGES)
    } else {
        result
    }
}

fn read_column_changes(value: Option<&str>, output_length: i64) -> Vec<ColumnChange> {
    let Some(raw) = value else { return vec![] };
    let Some(parsed) = serde_json::from_str::<Value>(raw).ok() else {
        return vec![];
    };
    let Some(map) = parsed.as_object() else {
        return vec![];
    };
    if map.get("toCursor").and_then(Value::as_i64) != Some(output_length) {
        return vec![];
    }
    let Some(changes) = map.get("changes").and_then(Value::as_array) else {
        return vec![];
    };
    if changes.len() > MAX_TERMINAL_COLUMN_CHANGES {
        return vec![];
    }
    let mut result: Vec<ColumnChange> = Vec::new();
    let mut previous_cursor: i64 = -1;
    for entry in changes {
        let Some(entry_map) = entry.as_object() else {
            return vec![];
        };
        let Some(from_cursor) = entry_map.get("fromCursor").and_then(safe_int) else {
            return vec![];
        };
        if from_cursor < 0 || from_cursor > output_length || from_cursor < previous_cursor {
            return vec![];
        }
        let columns_value = entry_map.get("columns").cloned().unwrap_or(Value::Null);
        let columns: Option<i64> = match columns_value {
            Value::Null => None,
            Value::Number(_) => {
                let Some(n) = columns_value.as_i64() else {
                    return vec![];
                };
                let Some(known) = known_terminal_columns(Some(n)) else {
                    return vec![];
                };
                Some(known)
            }
            _ => return vec![],
        };
        previous_cursor = from_cursor;
        result.push(ColumnChange {
            from_cursor,
            columns,
        });
    }
    result
}

fn column_changes_to_json(changes: &[ColumnChange]) -> Value {
    Value::Array(
        changes
            .iter()
            .map(|change| {
                serde_json::json!({
                    "fromCursor": change.from_cursor,
                    "columns": change.columns,
                })
            })
            .collect(),
    )
}

struct ColumnSpan {
    from_cursor: i64,
    to_cursor: i64,
    columns: Option<i64>,
}

struct TerminalColumnHistory {
    spans: Vec<ColumnSpan>,
}

impl TerminalColumnHistory {
    fn new() -> Self {
        Self { spans: Vec::new() }
    }

    fn record(&mut self, from_cursor: i64, to_cursor: i64, columns: Option<i64>) {
        if from_cursor < 0 || to_cursor < 0 || to_cursor <= from_cursor {
            return;
        }
        if let Some(previous) = self.spans.last_mut() {
            if from_cursor < previous.to_cursor {
                return;
            }
            if previous.to_cursor == from_cursor && previous.columns == columns {
                previous.to_cursor = to_cursor;
                return;
            }
        }
        self.spans.push(ColumnSpan {
            from_cursor,
            to_cursor,
            columns,
        });
        if self.spans.len() > MAX_RETAINED_SPANS {
            self.spans.remove(0);
        }
    }

    fn record_changes(&mut self, from_cursor: i64, to_cursor: i64, changes: &[ColumnChange]) {
        if from_cursor < 0
            || to_cursor < from_cursor
            || to_cursor == from_cursor
            || changes.is_empty()
        {
            return;
        }
        // Validate ordering/columns first (malformed input records nothing).
        let mut previous_cursor: i64 = -1;
        for change in changes {
            if change.from_cursor < 0
                || change.from_cursor < previous_cursor
                || (change.columns.is_some() && known_terminal_columns(change.columns).is_none())
            {
                return;
            }
            previous_cursor = change.from_cursor;
        }
        let mut index = 0usize;
        let mut columns: Option<i64> = None;
        while index < changes.len() && changes[index].from_cursor <= from_cursor {
            columns = changes[index].columns;
            index += 1;
        }
        let mut span_start = from_cursor;
        while index < changes.len() {
            let marker = &changes[index];
            if marker.from_cursor >= to_cursor {
                break;
            }
            if columns.is_some() && marker.from_cursor > span_start {
                self.record(span_start, marker.from_cursor, columns);
            }
            span_start = marker.from_cursor;
            columns = marker.columns;
            index += 1;
        }
        if columns.is_some() && to_cursor > span_start {
            self.record(span_start, to_cursor, columns);
        }
    }

    fn snapshot(&self, from_cursor: i64, to_cursor: i64) -> Vec<ColumnChange> {
        if from_cursor < 0 || to_cursor < from_cursor || to_cursor == from_cursor {
            return vec![];
        }
        let mut changes: Vec<ColumnChange> = Vec::new();
        let mut covered_through = from_cursor;
        let push = |changes: &mut Vec<ColumnChange>, cursor: i64, columns: Option<i64>| {
            if changes.last().is_none_or(|last| last.columns != columns) {
                changes.push(ColumnChange {
                    from_cursor: cursor,
                    columns,
                });
            }
        };
        for span in &self.spans {
            if span.to_cursor <= from_cursor {
                continue;
            }
            if span.from_cursor >= to_cursor {
                break;
            }
            let start = span.from_cursor.max(from_cursor);
            if start > covered_through {
                push(&mut changes, covered_through, None);
            }
            push(&mut changes, start, span.columns);
            covered_through = span.to_cursor.min(to_cursor);
        }
        if covered_through < to_cursor {
            push(&mut changes, covered_through, None);
        }
        changes
    }
}

fn validate_generation_boundary(value: &Value) -> Option<Map<String, Value>> {
    let map = value.as_object()?;
    let from_cursor = map.get("fromCursor").and_then(safe_int)?;
    if from_cursor < 0 {
        return None;
    }
    let generation = map.get("generation").and_then(Value::as_str)?;
    if generation.is_empty() {
        return None;
    }
    let mut out = Map::new();
    out.insert("fromCursor".to_string(), Value::from(from_cursor));
    out.insert(
        "generation".to_string(),
        Value::String(generation.to_string()),
    );
    if let Some(count_value) = map.get("count") {
        let count = count_value.as_i64()?;
        if !(1..=256).contains(&count) {
            return None;
        }
        out.insert("count".to_string(), Value::from(count));
    }
    Some(out)
}

fn read_generation_boundaries(value: Option<&str>) -> Vec<Map<String, Value>> {
    let Some(raw) = value else { return vec![] };
    let Some(parsed) = serde_json::from_str::<Value>(raw).ok() else {
        return vec![];
    };
    let Some(items) = parsed.as_array() else {
        return vec![];
    };
    if items.len() > MAX_TERMINAL_GENERATION_BOUNDARIES {
        return vec![];
    }
    let mut boundaries: Vec<Map<String, Value>> = Vec::new();
    for entry in items {
        let Some(validated) = validate_generation_boundary(entry) else {
            return vec![];
        };
        let cursor = validated
            .get("fromCursor")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let previous_cursor = boundaries
            .last()
            .and_then(|last| last.get("fromCursor"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        if cursor < previous_cursor {
            return vec![];
        }
        boundaries.push(validated);
    }
    boundaries
}

fn append_generation_boundary(
    previous: Vec<Map<String, Value>>,
    boundary: &Value,
) -> Vec<Map<String, Value>> {
    let boundary_map = boundary.as_object().cloned().unwrap_or_default();
    if let Some(last) = previous.last() {
        let last_cursor = last.get("fromCursor").and_then(Value::as_i64);
        let boundary_cursor = boundary_map.get("fromCursor").and_then(Value::as_i64);
        if last_cursor.is_some() && last_cursor == boundary_cursor {
            let mut merged_boundary = boundary_map.clone();
            let last_count = last.get("count").and_then(Value::as_i64).unwrap_or(1);
            let boundary_count = boundary_map
                .get("count")
                .and_then(Value::as_i64)
                .unwrap_or(1);
            let combined = (last_count + boundary_count).min(256);
            merged_boundary.insert("count".to_string(), Value::from(combined));
            let mut next = previous[..previous.len() - 1].to_vec();
            next.push(merged_boundary);
            return next;
        }
    }
    let mut next = previous;
    next.push(boundary_map);
    if next.len() > MAX_TERMINAL_GENERATION_BOUNDARIES {
        next.split_off(next.len() - MAX_TERMINAL_GENERATION_BOUNDARIES)
    } else {
        next
    }
}

struct ScrollbackRow {
    transcript: String,
    output_length: i64,
    chunked: i64,
    stored_chars: i64,
    next_seq: i64,
    column_changes: Option<String>,
    generation_boundaries: Option<String>,
}

fn read_scrollback_row(conn: &Connection, thread_id: &str) -> OpResult<Option<ScrollbackRow>> {
    conn.query_row(
        "SELECT transcript, output_length, chunked, stored_chars, next_seq, column_changes, generation_boundaries FROM thread_terminal_scrollback WHERE thread_id = ?",
        [thread_id],
        |row| {
            Ok(ScrollbackRow {
                transcript: row.get(0)?,
                output_length: row.get(1)?,
                chunked: row.get(2)?,
                stored_chars: row.get(3)?,
                next_seq: row.get(4)?,
                column_changes: row.get(5)?,
                generation_boundaries: row.get(6)?,
            })
        },
    )
    .optional().map_err(sql_failed)
}

/// Runs statements that repeat for every event or call without compiling them again.
///
/// Write a `LIMIT` and a flag into the SQL. SQLite plans with their values, so
/// it compiles a cached statement again each time one of them is bound.
pub(crate) trait Cached {
    fn execute_cached(&self, sql: &str, params: impl rusqlite::Params) -> rusqlite::Result<usize>;
    fn query_row_cached<T>(
        &self,
        sql: &str,
        params: impl rusqlite::Params,
        read: impl FnOnce(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
    ) -> rusqlite::Result<T>;
}

impl Cached for Connection {
    fn execute_cached(&self, sql: &str, params: impl rusqlite::Params) -> rusqlite::Result<usize> {
        self.prepare_cached(sql)?.execute(params)
    }

    fn query_row_cached<T>(
        &self,
        sql: &str,
        params: impl rusqlite::Params,
        read: impl FnOnce(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
    ) -> rusqlite::Result<T> {
        self.prepare_cached(sql)?.query_row(params, read)
    }
}

fn thread_exists(conn: &Connection, thread_id: &str) -> OpResult<bool> {
    conn.query_row("SELECT 1 FROM threads WHERE id = ?", [thread_id], |row| {
        row.get::<_, i64>(0)
    })
    .optional()
    .map(|row| row.is_some())
    .map_err(sql_failed)
}

fn utf16le_bytes(units: &[u16]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(units.len() * 2);
    for unit in units {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

fn units_from_utf16le(data: &[u8]) -> Vec<u16> {
    data.as_chunks::<2>()
        .0
        .iter()
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect()
}

fn ledger_commit_high_water(
    conn: &Connection,
    execution_generation_id: &str,
    stream_generation_id: &str,
    scope_key: &str,
    root_id: &str,
    committed_high_water_byte: i64,
    committed_at: &str,
) -> OpResult<()> {
    if committed_high_water_byte < 0 {
        return Err(failed(
            "Stream ledger high-water must be a non-negative safe integer.",
        ));
    }
    let existing: Option<(String, String, i64)> = conn
        .query_row(
            "SELECT scope_key, root_id, committed_high_water_byte FROM thread_terminal_stream_ledger WHERE execution_generation_id = ? AND stream_generation_id = ?",
            params![execution_generation_id, stream_generation_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional().map_err(sql_failed)?;
    match existing {
        None => {
            conn.execute(
                "INSERT INTO thread_terminal_stream_ledger (
           execution_generation_id, stream_generation_id, scope_key, root_id,
           committed_high_water_byte, commit_seq, committed_at
         ) VALUES (?, ?, ?, ?, ?, 1, ?)",
                params![
                    execution_generation_id,
                    stream_generation_id,
                    scope_key,
                    root_id,
                    committed_high_water_byte,
                    committed_at
                ],
            )
            .map_err(sql_failed)?;
        }
        Some((existing_scope, existing_root, existing_high_water)) => {
            if existing_scope != scope_key || existing_root != root_id {
                return Err(failed(
                    "Stream ledger identity mismatch for an existing generation.",
                ));
            }
            if committed_high_water_byte < existing_high_water {
                return Err(failed(format!(
                    "Stream ledger high-water regression refused: {committed_high_water_byte} < {existing_high_water}."
                )));
            }
            if committed_high_water_byte > existing_high_water {
                let changes = conn
                    .execute(
                        "UPDATE thread_terminal_stream_ledger
             SET committed_high_water_byte = ?, commit_seq = commit_seq + 1, committed_at = ?
             WHERE execution_generation_id = ? AND stream_generation_id = ?
               AND committed_high_water_byte <= ?",
                        params![
                            committed_high_water_byte,
                            committed_at,
                            execution_generation_id,
                            stream_generation_id,
                            committed_high_water_byte
                        ],
                    )
                    .map_err(sql_failed)?;
                if changes != 1 {
                    return Err(failed(
                        "Stream ledger high-water advance lost a concurrent update.",
                    ));
                }
            }
        }
    }
    conn.execute(
        "DELETE FROM thread_terminal_stream_ledger
     WHERE execution_generation_id = ? AND stream_generation_id != ?",
        params![execution_generation_id, stream_generation_id],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn append_terminal_output(
    conn: &Connection,
    thread_id: &str,
    data: &str,
    output_length: i64,
    incoming_columns: &[ColumnChange],
    stream_commit: Option<&Map<String, Value>>,
) -> OpResult<bool> {
    let previous = read_scrollback_row(conn, thread_id)?;
    if previous.is_none() && !thread_exists(conn, thread_id)? {
        return Ok(false);
    }
    if previous.is_none() {
        conn.execute(
            "INSERT INTO thread_terminal_scrollback
    (thread_id, transcript, output_length, chunked, stored_chars, next_seq) VALUES (?, '', 0, 1, 0, 0)",
            [thread_id],
        )
        .map_err(sql_failed)?;
    }
    let data_units: Vec<u16> = data.encode_utf16().collect();
    let contiguous = previous
        .as_ref()
        .is_some_and(|row| row.output_length == output_length - data_units.len() as i64);
    let mut stored_chars: i64 = if contiguous && previous.as_ref().is_some_and(|r| r.chunked != 0) {
        previous.as_ref().map(|r| r.stored_chars).unwrap_or(0)
    } else {
        0
    };
    let mut next_seq: i64 = if contiguous && previous.as_ref().is_some_and(|r| r.chunked != 0) {
        previous.as_ref().map(|r| r.next_seq).unwrap_or(0)
    } else {
        0
    };
    let mut incoming: Vec<u16> = data_units.clone();
    if !contiguous
        || !previous.as_ref().is_some_and(|r| r.chunked != 0)
        || (data_units.len() as i64) >= MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS
    {
        conn.execute(
            "DELETE FROM thread_terminal_scrollback_chunks WHERE thread_id = ?",
            [thread_id],
        )
        .map_err(sql_failed)?;
        stored_chars = 0;
        next_seq = 0;
        let mut combined: Vec<u16> = Vec::new();
        if contiguous
            && let Some(prev) = previous.as_ref()
            && prev.chunked == 0
        {
            combined = prev.transcript.encode_utf16().collect();
        }
        combined.extend_from_slice(&data_units);
        let skip = combined
            .len()
            .saturating_sub(MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS as usize);
        incoming = combined[skip..].to_vec();
    }
    let mut offset = 0usize;
    let last_chunk: Option<(i64, i64, Vec<u8>)> = conn
        .query_row(
            "SELECT seq, chars, data FROM thread_terminal_scrollback_chunks
    WHERE thread_id = ? ORDER BY seq DESC LIMIT 1",
            [thread_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(sql_failed)?;
    if let Some((seq, chars, data)) = &last_chunk {
        if seq.checked_add(1) != Some(next_seq) {
            return Err(failed("Terminal scrollback tail sequence mismatch."));
        }
        if usize::try_from(*chars).ok().and_then(|n| n.checked_mul(2)) != Some(data.len()) {
            return Err(failed("Terminal scrollback tail length mismatch."));
        }
    } else if stored_chars != 0 {
        return Err(failed("Terminal scrollback tail is missing."));
    }
    if let Some((last_seq, last_chars, last_data)) = last_chunk
        && (last_chars as usize) < TERMINAL_SCROLLBACK_CHUNK_CHARS
    {
        let room = TERMINAL_SCROLLBACK_CHUNK_CHARS - last_chars as usize;
        let addition_len = room.min(incoming.len());
        let mut text_units = units_from_utf16le(&last_data);
        text_units.extend_from_slice(&incoming[..addition_len]);
        conn.execute(
            "UPDATE thread_terminal_scrollback_chunks SET chars = ?, data = ?
    WHERE thread_id = ? AND seq = ?",
            params![
                text_units.len() as i64,
                utf16le_bytes(&text_units),
                thread_id,
                last_seq
            ],
        )
        .map_err(sql_failed)?;
        stored_chars += addition_len as i64;
        offset += addition_len;
    }
    while offset < incoming.len() {
        let end = (offset + TERMINAL_SCROLLBACK_CHUNK_CHARS).min(incoming.len());
        let text_units = &incoming[offset..end];
        conn.execute(
            "INSERT INTO thread_terminal_scrollback_chunks
    (thread_id, seq, chars, data) VALUES (?, ?, ?, ?)",
            params![
                thread_id,
                next_seq,
                text_units.len() as i64,
                utf16le_bytes(text_units)
            ],
        )
        .map_err(sql_failed)?;
        next_seq += 1;
        stored_chars += text_units.len() as i64;
        offset = end;
    }
    let mut prune_through: Option<i64> = None;
    if stored_chars > MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS {
        let candidates: Vec<(i64, i64)> = {
            let mut stmt = conn
                .prepare(
                    "SELECT seq, chars FROM thread_terminal_scrollback_chunks
    WHERE thread_id = ? ORDER BY seq",
                )
                .map_err(sql_failed)?;
            let mapped = stmt
                .query_map([thread_id], |row| {
                    Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
                })
                .map_err(sql_failed)?;
            let mut collected = Vec::new();
            for row in mapped {
                collected.push(row.map_err(sql_failed)?);
            }
            collected
        };
        for (seq, chars) in candidates {
            if stored_chars - chars < MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS {
                break;
            }
            stored_chars -= chars;
            prune_through = Some(seq);
        }
    }
    if let Some(prune_through) = prune_through {
        conn.execute(
            "DELETE FROM thread_terminal_scrollback_chunks WHERE thread_id = ? AND seq <= ?",
            params![thread_id, prune_through],
        )
        .map_err(sql_failed)?;
    }
    let mut stored_geometry: Option<String> = None;
    let input_from = output_length - data_units.len() as i64;
    if output_length >= 0 && input_from >= 0 && input_from <= output_length {
        let previous_changes: Vec<ColumnChange> = if contiguous {
            match previous.as_ref() {
                Some(prev) => read_column_changes(prev.column_changes.as_deref(), input_from),
                None => vec![],
            }
        } else {
            vec![]
        };
        let incoming_changes =
            sanitize_column_changes(Some(&column_changes_to_json(incoming_columns)));
        if !previous_changes.is_empty() || !incoming_changes.is_empty() {
            let mut geometry = TerminalColumnHistory::new();
            if let Some(prev) = previous.as_ref()
                && !previous_changes.is_empty()
            {
                let previous_units = if prev.chunked != 0 {
                    prev.stored_chars
                } else {
                    js_len(&prev.transcript) as i64
                };
                geometry.record_changes(
                    (input_from - previous_units).max(0),
                    input_from,
                    &previous_changes,
                );
            }
            geometry.record_changes(input_from, output_length, &incoming_changes);
            let retained_from =
                (output_length - stored_chars.min(MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS)).max(0);
            if retained_from <= output_length {
                let changes = geometry.snapshot(retained_from, output_length);
                if changes.iter().any(|change| change.columns.is_some()) {
                    let mut geometry_map = Map::new();
                    geometry_map.insert("toCursor".to_string(), Value::from(output_length));
                    geometry_map.insert("changes".to_string(), column_changes_to_json(&changes));
                    stored_geometry = Some(json_string(&Value::Object(geometry_map)));
                }
            }
        }
    }
    let retained_from =
        (output_length - stored_chars.min(MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS)).max(0);
    let boundaries: Vec<Map<String, Value>> = match previous.as_ref() {
        Some(prev) => read_generation_boundaries(prev.generation_boundaries.as_deref())
            .into_iter()
            .filter(|boundary| {
                let cursor = boundary
                    .get("fromCursor")
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                cursor >= retained_from && cursor <= output_length
            })
            .collect(),
        None => vec![],
    };
    let boundaries_json: Option<String> = if boundaries.is_empty() {
        None
    } else {
        Some(json_string(&Value::Array(
            boundaries.into_iter().map(Value::Object).collect(),
        )))
    };
    conn.execute(
        "UPDATE thread_terminal_scrollback SET transcript = '',
    output_length = ?, chunked = 1, stored_chars = ?, next_seq = ?, column_changes = ?, generation_boundaries = ? WHERE thread_id = ?",
        params![
            output_length,
            stored_chars,
            next_seq,
            stored_geometry,
            boundaries_json,
            thread_id
        ],
    )
    .map_err(sql_failed)?;
    if let Some(commit) = stream_commit {
        let high_water_value = commit.get("highWaterByte").cloned().unwrap_or(Value::Null);
        let Some(high_water) = safe_int(&high_water_value).filter(|n| *n >= 0) else {
            return Err(failed(
                "Stream ledger high-water must be a non-negative safe integer.",
            ));
        };
        let committed_at = opt_str_value(commit.get("committedAt")).unwrap_or_else(now_iso);
        ledger_commit_high_water(
            conn,
            str_field(commit, "executionGenerationId").unwrap_or(""),
            str_field(commit, "streamGenerationId").unwrap_or(""),
            str_field(commit, "scopeKey").unwrap_or(""),
            str_field(commit, "rootId").unwrap_or(""),
            high_water,
            &committed_at,
        )?;
    }
    Ok(true)
}

fn op_append_terminal_output(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let data = req_str(params, "data")?;
    if data.is_empty() {
        return Ok(Value::Bool(false));
    }
    let output_length = obj(params)?
        .get("outputLength")
        .and_then(Value::as_i64)
        .ok_or_else(|| failed("params.outputLength must be an integer"))?;
    let column_changes = sanitize_column_changes(obj(params)?.get("columnChanges"));
    let stream_commit = obj(params)?.get("streamCommit").map(obj).transpose()?;
    if let Some(commit) = stream_commit {
        for key in [
            "executionGenerationId",
            "streamGenerationId",
            "scopeKey",
            "rootId",
        ] {
            if str_field(commit, key).is_none_or(str::is_empty) {
                return Err(failed(format!("Invalid terminal stream {key}.")));
            }
        }
    }
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let committed = append_terminal_output(
        &tx,
        &thread_id,
        &data,
        output_length,
        &column_changes,
        stream_commit,
    )?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Bool(committed))
}

fn op_mark_thread_terminal_generation(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let boundary = req_value(params, "boundary")?.clone();
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let mut row = read_scrollback_row(&tx, &thread_id)?;
    if row.is_none() && !thread_exists(&tx, &thread_id)? {
        return Ok(Value::Null);
    }
    if row.is_none() {
        tx.execute(
            "INSERT INTO thread_terminal_scrollback
    (thread_id, transcript, output_length, chunked, stored_chars, next_seq) VALUES (?, '', 0, 1, 0, 0)",
            [&thread_id],
        )
        .map_err(sql_failed)?;
        row = read_scrollback_row(&tx, &thread_id)?;
    }
    let existing = row.as_ref().and_then(|r| r.generation_boundaries.clone());
    let boundaries =
        append_generation_boundary(read_generation_boundaries(existing.as_deref()), &boundary);
    tx.execute(
        "UPDATE thread_terminal_scrollback SET generation_boundaries = ? WHERE thread_id = ?",
        params![
            json_string(&Value::Array(
                boundaries.into_iter().map(Value::Object).collect()
            )),
            thread_id
        ],
    )
    .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_clear_thread_terminal_scrollback(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    // A replacement PTY may use the same thread and cursor as the old
    // one. Retained byte offsets must never outlive their transcript.
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    tx.execute(
        "DELETE FROM thread_terminal_scrollback WHERE thread_id = ?",
        [&thread_id],
    )
    .map_err(sql_failed)?;
    tx.execute(
        "DELETE FROM thread_terminal_stream_ledger WHERE scope_key = ?",
        [&thread_id],
    )
    .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Bool(true))
}

fn op_integrity_check(conn: &Connection, pragma: &str) -> OpResult<Value> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA {pragma}"))
        .map_err(sql_failed)?;
    let mapped = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(sql_failed)?;
    let mut rows = Vec::new();
    for row in mapped {
        rows.push(row.map_err(sql_failed)?);
    }
    let ok = !rows.is_empty() && rows.iter().all(|row| row == "ok");
    Ok(serde_json::json!({
        "ok": ok,
        "status": if ok { "ok" } else { "failed" },
        "rows": rows,
    }))
}

fn op_get_state(conn: &Connection, params: &Value) -> OpResult<Value> {
    let key = req_str(params, "key")?;
    let value: Option<String> = conn
        .query_row("SELECT value FROM app_state WHERE key = ?", [&key], |row| {
            row.get(0)
        })
        // Null means that nothing is stored. A caller that took a failed read
        // for that would replace the state with an older copy.
        .optional()
        .map_err(sql_failed)?;
    Ok(match value {
        Some(value) => serde_json::json!({"key": key, "value": value}),
        None => Value::Null,
    })
}

/// Execute one Cluster 1 / terminal-scrollback op, then dispatch to the
/// Slice 5c cluster modules (2-6) in order.
pub fn execute_op(conn: &Connection, op: &str, params: &Value) -> OpResult<Value> {
    match op {
        "ping" => Ok(serde_json::json!({"pong": true})),
        "integrity_check" => op_integrity_check(conn, "integrity_check"),
        "quick_check" => op_integrity_check(conn, "quick_check"),
        "get_state" => op_get_state(conn, params),
        "read_handoff_transcript" => crate::reader::handoff::read(conn, params),
        "read_notification_info" => crate::reader::lookup::notification_info(conn, params),
        "read_project_thread_ids" => crate::reader::lookup::project_thread_ids(conn, params),
        "read_project_by_location" => catalog_project::by_location(conn, params),
        "read_location_registry" => crate::reader::lookup::location_registry(conn, params),
        "read_thread_context" => crate::reader::lookup::thread_context(conn, params),
        "read_worktree_threads" => crate::reader::lookup::worktrees(conn, params),
        "read_catalog_membership" => crate::reader::lookup::membership(conn, params),
        "read_thread" => crate::reader::lookup::thread(conn, params),
        "read_project" => crate::reader::lookup::project(conn, params),
        "read_history_revision" => crate::reader::lookup::history_revision(conn, params),
        "read_wsl_distros" => crate::reader::lookup::wsl_distros(conn),
        "read_projects" => crate::reader::op_read_projects(conn, params),
        "read_threads" => crate::reader::op_read_threads(conn, params),
        "read_threads_page" => crate::reader::op_read_threads_page(conn, params),
        "read_tray_snapshot" => crate::reader::op_read_tray_snapshot(conn, params),
        "read_state_keys" => crate::reader::op_read_state_keys(conn, params),
        "read_schedules" => crate::reader::op_read_schedules(conn, params),
        "read_thread_runtime_cursor" => crate::reader::op_read_thread_runtime_cursor(conn, params),
        "read_completed_turns" => crate::reader::op_read_completed_turns(conn, params),
        "read_context_usage" => crate::reader::op_read_context_usage(conn, params),
        "read_token_usage" => crate::reader::op_read_token_usage(conn, params),
        "read_project_notes" => crate::reader::op_read_project_notes(conn, params),
        "read_prompt_index" => crate::reader::op_read_prompt_index(conn, params),
        "read_schedule_run_result_items" => {
            crate::reader::schedule_runs::read_result_items(conn, params)
        }
        "read_schedule_runs" => crate::reader::op_read_schedule_runs(conn, params),
        "read_thread_open_request_items" => {
            crate::reader::op_read_thread_open_request_items(conn, params)
        }
        "read_thread_runtime_items" => crate::reader::op_read_thread_runtime_items(conn, params),
        "read_thread_runtime_items_after" => {
            crate::reader::op_read_thread_runtime_items_after(conn, params)
        }
        "read_thread_runtime_item" => crate::reader::op_read_thread_runtime_item(conn, params),
        "read_latest_thread_goal" => crate::reader::op_read_latest_thread_goal(conn, params),
        "read_thread_conversation_page" => {
            crate::reader::op_read_thread_conversation_page(conn, params)
        }
        "read_legacy_thread_catalog" => crate::reader::op_read_legacy_thread_catalog(conn, params),
        "read_thread_runtime_page" => crate::reader::op_read_thread_runtime_page(conn, params),
        "read_committed_runtime_snapshot" => {
            crate::reader::op_read_committed_runtime_snapshot(conn, params)
        }
        "read_conversation_search" => crate::reader::op_read_conversation_search(conn, params),
        "read_profile_core_stats" | "read_profile_token_stats" => {
            crate::reader::profile::Rollups::default().read(conn, op, params)
        }
        "execution_custody_open" => custody::open(conn, params),
        "execution_custody_read" => custody::read(conn, params),
        "execution_custody_commit" => custody::commit(conn, params),
        "read_legacy_shell_catalog" => crate::reader::op_read_legacy_shell_catalog(conn, params),
        "read_catalog_thread_page" => crate::reader::op_read_catalog_thread_page(conn, params),
        "read_catalog_project_page" => crate::reader::op_read_catalog_project_page(conn, params),
        "read_catalog_project_phase1" => {
            crate::reader::op_read_catalog_project_phase1(conn, params)
        }
        "read_catalog_project_summaries" => {
            crate::reader::op_read_catalog_project_summaries(conn, params)
        }
        "read_catalog_shell" => crate::reader::op_read_catalog_shell(conn, params),
        "read_image_reference" => crate::reader::op_read_image_reference(conn, params),
        "read_history_detail" => crate::reader::history::detail(conn, params),
        "read_history_resume" => crate::reader::op_read_history_resume(conn, params),
        "read_presentation_sources" => crate::reader::lookup::presentations(conn, params),
        "read_bounded_snapshot" => crate::reader::op_read_bounded_snapshot(conn, params),
        "read_bounded_history_items" => crate::reader::op_read_bounded_history_items(conn, params),
        "read_completed_turn_page" => crate::reader::op_read_completed_turn_page(conn, params),
        "sync_changes" => mirror::sync(conn, params, false),
        "sync_all" => mirror::sync(conn, params, true),
        "profile_snapshot" => profile::snapshot(conn, params),
        "set_state" => op_set_state(conn, params),
        "ensure_home_project" => ensure_home_project(conn, params),
        "upsert_project" => op_upsert_project(conn, params),
        "register_project" => catalog_project::register(conn, params),
        "patch_project" => catalog_project::patch(conn, params),
        "repair_project_paths" => catalog_project::repair_verbatim_paths(conn),
        "delete_project" | "delete_project_reviewed" => mirror::delete(
            conn,
            params,
            mirror::Target::Project(req_str(params, "projectId")?),
            op == "delete_project_reviewed",
        ),
        "persist_thread_state" => thread_state::persist(conn, params),
        "upsert_thread" => op_upsert_thread(conn, params),
        "catalog_thread_edit" => catalog_thread::edit(conn, params),
        "catalog_thread_patch" => catalog_thread::patch(conn, params),
        "catalog_archive_threads" => catalog_thread::archive(conn, params),
        "catalog_save_thread" => save_host_thread(conn, params),
        "set_threads_done" => op_set_threads_done(conn, params),
        "touch_thread_updated_at" => op_touch_thread_updated_at(conn, params),
        "set_thread_group" => op_set_thread_group(conn, params),
        "replace_thread_runtime_snapshot" => snapshot::replace(conn, params, false),
        "acknowledge_runtime_gap" => history_gap::acknowledge(conn, params),
        "read_thread_launch" => crate::reader::fork::context(conn, params, true),
        "read_checkpoint_context" => crate::reader::fork::context(conn, params, false),
        "read_mutation_admission" => mirror::admission(conn, params),
        "plan_thread_fork" => crate::reader::fork::prepare(conn, params),
        "fork_thread_snapshot" => snapshot::replace(conn, params, true),
        "inspect_session_import" => imports::inspect(conn, params),
        "settle_session_import" => imports::settle(conn, params),
        "cross_host_grants" => grants::grants(conn, params),
        "reconcile_worktree_links" => worktrees::reconcile(conn, params),
        "reclaim_database_space" => maintenance::reclaim(conn),
        "capture_delegated_runs" => delegated::capture(conn, params),
        "settle_delegated_runs" => delegated::settle(conn, params),
        "mark_live_threads_inactive" => recovery::mark_inactive(conn, params),
        "delete_thread" | "delete_thread_reviewed" => mirror::delete(
            conn,
            params,
            mirror::Target::Thread(req_str(params, "threadId")?),
            op == "delete_thread_reviewed",
        ),
        "set_project_notes" => notes::set(conn, params),
        "compare_and_set_project_notes" => notes::compare_and_set(conn, params),
        "catalog_intent_v2" => catalog_intents::apply(conn, params),
        "archive_done_threads" => housekeeping::archive(conn, params),
        "inspect_thread_housekeeping" => housekeeping::inspect(conn, params),
        "mark_thread_terminal_generation" => op_mark_thread_terminal_generation(conn, params),
        "read_terminal_baseline" => terminal_recovery::baseline(conn, params),
        "read_terminal_recovery" => terminal_recovery::read(conn, params),
        "append_thread_terminal_output_v2" => op_append_terminal_output(conn, params),
        "clear_thread_terminal_scrollback_v2" => op_clear_thread_terminal_scrollback(conn, params),
        "read_experiment_authority" => experiment::authority(conn, params),
        "experiment_snapshot" => experiment::snapshot(conn, params),
        "experiment_intent" => experiment::intent(conn, params),
        "select_purge_candidate_thread_ids" => {
            let cutoff = req_str(params, "cutoff")?;
            let mut stmt = conn
                .prepare(
                    "SELECT id FROM threads WHERE archived = 1 AND COALESCE(archived_at, updated_at) <= ? ORDER BY id ASC",
                )
                .map_err(sql_failed)?;
            let mapped = stmt
                .query_map([cutoff], |row| row.get::<_, String>(0))
                .map_err(sql_failed)?;
            let mut ids = Vec::new();
            for row in mapped {
                ids.push(Value::String(row.map_err(sql_failed)?));
            }
            Ok(Value::Array(ids))
        }
        other => {
            if let Some(result) = cluster2::execute(conn, other, params) {
                return result;
            }
            if let Some(result) = cluster3::execute(conn, other, params) {
                return result;
            }
            if let Some(result) = cluster4::execute(conn, other, params) {
                return result;
            }
            if let Some(result) = cluster5::execute(conn, other, params) {
                return result;
            }
            if let Some(result) = cluster6::execute(conn, other, params) {
                return result;
            }
            if let Some(result) = thread_pull_requests::execute(conn, other, params) {
                return result;
            }
            if let Some(result) = repositories::execute(conn, other, params) {
                return result;
            }
            Err(OpError::new("unknown-op", format!("unknown op: {other}")))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::run_database_migrations;

    #[test]
    fn reopen_normalizes_legacy_and_saved_session_owners_without_rewriting_modern_rows() {
        let legacy = serde_json::json!({"agentKind":"cursor:team","config":{},"sessionRef":{"providerSessionId":"sdk:123"}});
        let saved = serde_json::json!({"agentKind":"grok:team","config":{"runtimeVariant":"acp"},"sessionRef":{"providerSessionId":"sdk:123"}});
        assert_eq!(
            normalize_thread_selection(&legacy),
            normalize_thread_selection(&saved)
        );
        assert_eq!(
            normalize_thread_selection(&saved)["config"]["runtimeVariant"],
            "sdk"
        );
        assert_eq!(normalize_selection(&saved, true), saved);
        let retired = serde_json::json!({"agentKind":"cursor","config":{},"sessionRef":{"providerSessionId":"old"}});
        assert_eq!(
            normalize_thread_selection(&retired)["config"]["runtimeVariant"],
            "retired"
        );
    }

    fn migrated_memory_db() -> Result<Connection, String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(|e| e.to_string())?;
        conn.execute_batch(crate::base_schema::BASE_SCHEMA_DDL)
            .map_err(|e| e.to_string())?;
        run_database_migrations(&conn, 0)?;
        Ok(conn)
    }

    #[test]
    fn get_state_reports_a_failed_read() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        conn.execute("INSERT INTO app_state(key,value) VALUES('k',x'00ff')", [])
            .map_err(|e| e.to_string())?;
        assert!(op(&conn, "get_state", serde_json::json!({"key": "k"})).is_err());
        assert_eq!(
            op(&conn, "get_state", serde_json::json!({"key": "other"}))?,
            Value::Null
        );
        Ok(())
    }

    fn op(conn: &Connection, name: &str, params: Value) -> Result<Value, String> {
        execute_op(conn, name, &params).map_err(|e| e.message)
    }

    pub(super) fn thread_fixture() -> Result<Connection, String> {
        let conn = migrated_memory_db()?;
        op(
            &conn,
            "upsert_project",
            serde_json::json!({
                "project": {"id": "p1", "name": "P", "location": {"kind": "posix", "path": "/tmp/p1"}, "createdAt": "2026-01-01T00:00:00.000Z"},
                "sortOrder": 0
            }),
        )?;
        op(
            &conn,
            "upsert_thread",
            serde_json::json!({
                "thread": {"id": "t1", "projectId": "p1", "title": "T", "agentKind": "claude", "config": {"model": "m"}, "status": "inactive", "attention": "none", "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z"},
                "sortOrder": 0
            }),
        )?;
        Ok(conn)
    }

    #[test]
    fn catalog_launch_and_switch_guard_identity_and_fractional_order() -> Result<(), String> {
        use serde_json::json;
        let db = thread_fixture()?;
        let prior = crate::reader::edited_thread(&db, "t1").map_err(|e| e.message)?;
        let mut next = prior.clone();
        next["agentKind"] = json!("codex");
        let save = |input| op(&db, "catalog_save_thread", input);
        assert!(
            save(json!({"kind":"launch","expected":null,"thread":next,"sortOrder":1})).is_err()
        );
        let switch = json!({"kind":"retarget","expected":prior,"thread":next});
        db.execute_batch("UPDATE threads SET sort_order=0.125")
            .map_err(|e| e.to_string())?;
        assert_eq!(save(switch.clone())?["agentKind"], "codex");
        assert!(save(switch).is_err());
        let order: f64 = db
            .query_row("SELECT sort_order FROM threads WHERE id='t1'", [], |r| {
                r.get(0)
            })
            .map_err(|e| e.to_string())?;
        assert_eq!(order, 0.125);
        next["id"] = json!("t2");
        assert!(save(json!({"kind":"retarget","expected":prior,"thread":next})).is_err());
        let launch = json!({"kind":"launch","expected":null,"thread":next,"sortOrder":1});
        db.execute_batch("CREATE TRIGGER refuse_guard BEFORE INSERT ON main_created_threads BEGIN SELECT RAISE(ABORT,'blocked'); END;").map_err(|e|e.to_string())?;
        assert!(save(launch.clone()).is_err());
        assert!(thread_slot(&db, "t2").map_err(|e| e.message)?.is_none());
        db.execute_batch("DROP TRIGGER refuse_guard")
            .map_err(|e| e.to_string())?;
        assert_eq!(save(launch)?["id"], "t2");
        Ok(())
    }

    fn gap_fixture() -> Result<(Connection, Value), String> {
        let db = thread_fixture()?;
        db.execute_batch("
            UPDATE runtime_persistence_epoch SET armed=1,epoch=7;
            INSERT INTO thread_runtime_epoch_touches VALUES('t1',5,40),('t1',7,60);
            INSERT INTO thread_runtime_gaps(thread_id,episode_id,refused_events,refused_bytes,reason,epoch,created_at)
              VALUES('t1','AAAABBBB-1111-4444-8888-111111111111',2,10,'age',7,70);
            INSERT INTO thread_runtime_gap_notices VALUES('t1','gap2:s5','suspect','age',1,8,1,50,50);
        ").map_err(|e|e.to_string())?;
        Ok((
            db,
            serde_json::json!({"threadId":"t1","episodeId":"aaaabbbb-1111-4444-8888-111111111111","currentEpoch":7,"reason":"age","refusedEvents":2,"refusedBytes":10,"extraEvents":4,"extraBytes":22,"now":77}),
        ))
    }

    #[test]
    fn checks_boot_and_exact_counts_before_accumulating_once() -> Result<(), String> {
        use serde_json::json;
        let (db, ack) = gap_fixture()?;
        let send = |params| op(&db, "acknowledge_runtime_gap", params);
        let mut stale = ack.clone();
        stale["currentEpoch"] = json!(6);
        assert!(send(stale).is_err());
        for key in ["refusedEvents", "refusedBytes", "episodeId"] {
            let mut stale = ack.clone();
            stale[key] = if key == "episodeId" {
                json!("aaaabbbb-1111-4444-8888-111111111112")
            } else {
                json!(0)
            };
            assert_eq!(send(stale)?, Value::Null);
        }
        assert_eq!(
            send(ack.clone())?,
            json!({"refusedEvents":7,"refusedBytes":40,"acknowledgedCount":2,"firstAcknowledgedAt":50})
        );
        assert_eq!(send(ack)?, Value::Null);
        assert_eq!(
            db.query_row(
                "SELECT group_concat(epoch) FROM thread_runtime_epoch_touches",
                [],
                |r| r.get::<_, String>(0)
            )
            .map_err(|e| e.to_string())?,
            "7"
        );
        Ok(())
    }

    #[test]
    fn failed_notice_restores_gap_and_old_touch() -> Result<(), String> {
        let (db, ack) = gap_fixture()?;
        db.execute_batch("CREATE TRIGGER deny BEFORE UPDATE ON thread_runtime_gap_notices BEGIN SELECT RAISE(ABORT,'refused'); END;").map_err(|e|e.to_string())?;
        assert!(op(&db, "acknowledge_runtime_gap", ack).is_err());
        let evidence=db.query_row("SELECT (SELECT count(*) FROM thread_runtime_gaps),count(*) FROM thread_runtime_epoch_touches",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?))).map_err(|e|e.to_string())?;
        assert_eq!(evidence, (1, 2));
        Ok(())
    }

    #[test]
    fn project_thread_notes_round_trip() -> Result<(), String> {
        let conn = thread_fixture()?;
        let marker: i64 = conn
            .query_row(
                "SELECT count(*) FROM main_created_threads WHERE thread_id = 't1'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        // Fresh insert mints a main-created marker (the new-row path).
        assert_eq!(marker, 1);
        op(
            &conn,
            "set_project_notes",
            serde_json::json!({"notes": {"projectId": "p1", "doc": null, "todos": [], "updatedAt": "2026-01-02T00:00:00.000Z"}}),
        )?;
        let saved = op(
            &conn,
            "compare_and_set_project_notes",
            serde_json::json!({
                "projectId": "p1",
                "baseRevision": null,
                "replacement": {"doc": null, "todos": [{"id": "a"}]},
                "updatedAt": "2026-01-03T00:00:00.000Z",
                "revision": "rev-1"
            }),
        )?;
        // Base revision from the unguarded row is its content hash, not null,
        // so this CAS conflicts - the status records that faithfully.
        assert!(saved.get("status").and_then(Value::as_str).is_some());
        Ok(())
    }

    #[test]
    fn terminal_read_failure_is_not_an_absent_thread() -> Result<(), String> {
        let conn = thread_fixture()?;
        conn.execute("ALTER TABLE threads RENAME TO unavailable_threads", [])
            .map_err(|e| e.to_string())?;
        let params = serde_json::json!({"threadId":"t1","data":"hello","outputLength":5});
        assert!(op(&conn, "append_thread_terminal_output_v2", params).is_err());
        Ok(())
    }

    #[test]
    fn terminal_append_and_ledger_commit() -> Result<(), String> {
        let conn = thread_fixture()?;
        let mut request = serde_json::json!({
            "threadId": "missing", "data": "hello", "outputLength": 5,
            "streamCommit": {"executionGenerationId": "e1", "streamGenerationId": "s1", "scopeKey": "t1", "rootId": "r", "highWaterByte": 10, "committedAt": "2026-01-01T00:00:00.000Z"}
        });
        const APPEND: &str = "append_thread_terminal_output_v2";
        assert_eq!(op(&conn, APPEND, request.clone())?, false);
        let count = |table: &str| {
            conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| {
                r.get::<_, i64>(0)
            })
            .map_err(|e| e.to_string())
        };
        assert_eq!(count("thread_terminal_stream_ledger")?, 0);
        request["threadId"] = Value::from("t1");
        let mut invalid = request.clone();
        invalid["streamCommit"] = Value::Null;
        assert!(op(&conn, APPEND, invalid).is_err());
        assert_eq!(count("thread_terminal_scrollback")?, 0);
        assert_eq!(op(&conn, APPEND, request.clone())?, true);
        conn.execute(
            "DELETE FROM thread_terminal_scrollback_chunks WHERE thread_id='t1'",
            [],
        )
        .map_err(|e| e.to_string())?;
        request["outputLength"] = Value::from(10);
        request["streamCommit"]["highWaterByte"] = Value::from(15);
        assert!(
            matches!(op(&conn, APPEND, request), Err(error) if error.contains("tail is missing"))
        );
        let ledger_seq: i64 = conn
            .query_row(
                "SELECT commit_seq FROM thread_terminal_stream_ledger WHERE execution_generation_id = 'e1'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(ledger_seq, 1);

        Ok(())
    }

    #[test]
    fn upsert_project_sqlite_failure_serializes_like_better_sqlite3() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        conn.execute_batch(
            "CREATE TRIGGER fail_project_insert BEFORE INSERT ON projects \
             BEGIN SELECT RAISE(ABORT, 'forced project constraint'); END;",
        )
        .map_err(|e| e.to_string())?;
        let error = execute_op(
            &conn,
            "upsert_project",
            &serde_json::json!({
                "project": {"id": "p1", "name": "P", "location": {"kind": "posix", "path": "/tmp/p1"}, "createdAt": "2026-01-01T00:00:00.000Z"},
                "sortOrder": 0
            }),
        )
        .err()
        .ok_or_else(|| "trigger must fail the project upsert".to_string())?;
        assert_eq!(error.code, "SQLITE_CONSTRAINT_TRIGGER");
        let payload = error_json(&error);
        assert_eq!(
            payload.get("code").and_then(Value::as_str),
            Some("SQLITE_CONSTRAINT_TRIGGER")
        );
        assert_eq!(
            payload.get("name").and_then(Value::as_str),
            Some("SqliteError")
        );
        Ok(())
    }

    #[test]
    fn home_project_reuses_the_existing_id_and_user_metadata() -> Result<(), String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.execute_batch(crate::base_schema::BASE_SCHEMA_DDL)
            .map_err(|e| e.to_string())?;
        crate::migrations::run_database_migrations(&conn, 0)?;
        let ensure = |kind, path| {
            ensure_home_project(&conn, &serde_json::json!({"kind":kind,"path":path}))
                .map_err(|e| format!("{e:?}"))
        };
        assert!(ensure("unsupported", "/tmp").is_err());
        let created = ensure("windows", r"C:\Users\Tester")?;
        assert_eq!(created["created"], true);
        assert_eq!(created["project"]["disabled"], true);
        conn.execute(
            "UPDATE projects SET name='Saved name',sort_order=42 WHERE id='__lightcode_home__'",
            [],
        )
        .map_err(|e| e.to_string())?;
        let saved = ensure("posix", "/home/test")?;
        assert_eq!(saved["created"], false);
        assert_eq!(saved["project"]["id"], "__lightcode_home__");
        assert_eq!(saved["project"]["name"], "Saved name");
        assert_eq!(saved["project"]["location"], created["project"]["location"]);
        assert_eq!(
            saved["project"]["createdAt"],
            created["project"]["createdAt"]
        );
        let values = conn
            .query_row("SELECT count(*),sum(sort_order) FROM projects", [], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
            })
            .map_err(|e| e.to_string())?;
        assert_eq!(values, (1, 42));
        Ok(())
    }

    #[test]
    fn sqlite_failure_codes_serialize_like_better_sqlite3() {
        use rusqlite::ErrorCode;

        for (code, expected) in [
            (ErrorCode::DatabaseBusy, "SQLITE_BUSY"),
            (ErrorCode::DatabaseLocked, "SQLITE_LOCKED"),
            (ErrorCode::DiskFull, "SQLITE_FULL"),
            (ErrorCode::ReadOnly, "SQLITE_READONLY"),
            (ErrorCode::CannotOpen, "SQLITE_CANTOPEN"),
            (ErrorCode::SystemIoFailure, "SQLITE_IOERR"),
            (ErrorCode::DatabaseCorrupt, "SQLITE_CORRUPT"),
            (ErrorCode::NotADatabase, "SQLITE_NOTADB"),
            (ErrorCode::ConstraintViolation, "SQLITE_CONSTRAINT"),
        ] {
            assert_eq!(primary_sqlite_code(code), expected);
        }

        let sqlite = error_json(&OpError::new(
            primary_sqlite_code(ErrorCode::DatabaseCorrupt),
            "database disk image is malformed",
        ));
        assert_eq!(
            sqlite.get("code").and_then(Value::as_str),
            Some("SQLITE_CORRUPT")
        );
        assert_eq!(
            sqlite.get("name").and_then(Value::as_str),
            Some("SqliteError")
        );

        let busy = sql_failed(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY),
            Some("database is locked".to_string()),
        ));
        assert_eq!(busy.code, "SQLITE_BUSY");
        assert_eq!(
            error_json(&busy).get("name").and_then(Value::as_str),
            Some("SqliteError")
        );

        let trigger = sql_failed(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CONSTRAINT_TRIGGER),
            Some("forced runtime constraint".to_string()),
        ));
        assert_eq!(trigger.code, "SQLITE_CONSTRAINT_TRIGGER");

        let unknown_extended = sql_failed(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CONSTRAINT | (99 << 8)),
            Some("future constraint".to_string()),
        ));
        assert_eq!(unknown_extended.code, "SQLITE_CONSTRAINT");

        let app = error_json(&OpError::new("project_notes_conflict", "conflict"));
        assert_eq!(
            app.get("code").and_then(Value::as_str),
            Some("project_notes_conflict")
        );
        assert!(app.get("name").is_none());
    }
}
