//! Database RPC dispatcher for the desktop IPC protocol.
//!
//! Dispatches all 28 [`BACKEND_DATABASE_WIRE_PROCEDURE_NAMES`] (27 renderer/main
//! database procedures + `dbGetTraySnapshot`) against [`EmbeddedDb`] /
//! `poracode_hostdb_writer::writer::execute_op` and publishes corresponding
//! [`EventBus`] events and `database-projection-changed` native signals
//! matching `src/host/db/databaseRpc.ts`, `src/host/db/catalogMirror.ts`, and
//! `src/backend/BackendDesktopServices.ts`.

use std::fmt;

use poracode_hostdb_writer::writer::OpError;
use serde_json::{Map, Value, json};

use crate::db::EmbeddedDb;
use crate::events::EventBus;

/// All 27 client/main database procedure names (`BACKEND_DATABASE_PROCEDURE_NAMES`).
pub const BACKEND_DATABASE_PROCEDURE_NAMES: [&str; 27] = [
    "dbGetProjects",
    "dbGetThreads",
    "dbGetState",
    "dbSetState",
    "dbUpsertProject",
    "dbUpsertThread",
    "dbDeleteThread",
    "dbDeleteProject",
    "dbSyncAll",
    "dbSyncChanges",
    "dbGetThreadRuntimeItems",
    "dbGetThreadRuntimeItemsPage",
    "dbGetThreadPromptIndex",
    "dbGetThreadsPage",
    "dbGetLatestThreadGoalItem",
    "dbTruncateThreadRuntimeAfter",
    "dbReplaceThreadRuntimeItems",
    "dbGetThreadCompletedTurns",
    "dbReplaceThreadCompletedTurns",
    "dbReplaceThreadRuntimeSnapshot",
    "dbGetThreadContextUsage",
    "dbGetThreadTokenUsage",
    "dbGetProjectNotes",
    "dbSetProjectNotes",
    "memoryCommand",
    "getScheduleRuns",
    "appendUsageEvents",
];

/// Main->host-only database procedure names (`BACKEND_DATABASE_HOST_ONLY_PROCEDURE_NAMES`).
pub const BACKEND_DATABASE_HOST_ONLY_PROCEDURE_NAMES: [&str; 1] = ["dbGetTraySnapshot"];

/// All 28 wire procedure names accepted by `call-database` (`BACKEND_DATABASE_WIRE_PROCEDURE_NAMES`).
pub const BACKEND_DATABASE_WIRE_PROCEDURE_NAMES: [&str; 28] = [
    "dbGetProjects",
    "dbGetThreads",
    "dbGetState",
    "dbSetState",
    "dbUpsertProject",
    "dbUpsertThread",
    "dbDeleteThread",
    "dbDeleteProject",
    "dbSyncAll",
    "dbSyncChanges",
    "dbGetThreadRuntimeItems",
    "dbGetThreadRuntimeItemsPage",
    "dbGetThreadPromptIndex",
    "dbGetThreadsPage",
    "dbGetLatestThreadGoalItem",
    "dbTruncateThreadRuntimeAfter",
    "dbReplaceThreadRuntimeItems",
    "dbGetThreadCompletedTurns",
    "dbReplaceThreadCompletedTurns",
    "dbReplaceThreadRuntimeSnapshot",
    "dbGetThreadContextUsage",
    "dbGetThreadTokenUsage",
    "dbGetProjectNotes",
    "dbSetProjectNotes",
    "memoryCommand",
    "getScheduleRuns",
    "appendUsageEvents",
    "dbGetTraySnapshot",
];

/// Returns `true` when `name` is one of the 28 valid `call-database` wire names.
pub fn is_backend_database_wire_procedure(name: &str) -> bool {
    BACKEND_DATABASE_WIRE_PROCEDURE_NAMES.contains(&name)
}

/// Mirrors `isDirectRendererDatabaseProcedure` in `src/shared/backendHostProtocol.ts`.
pub fn is_direct_renderer_database_procedure(name: &str) -> bool {
    BACKEND_DATABASE_PROCEDURE_NAMES.contains(&name) && name != "dbDeleteThread"
}

/// Mirrors `affectsShellProjection` in `src/backend/BackendDesktopServices.ts`.
pub fn affects_shell_projection(name: &str) -> bool {
    matches!(
        name,
        "dbUpsertProject"
            | "dbDeleteProject"
            | "dbUpsertThread"
            | "dbDeleteThread"
            | "dbSyncAll"
            | "dbSyncChanges"
    )
}

/// Optional hook for `memoryCommand` actions requiring host-level orchestration
/// (such as model-backed `dream` or external `sync-export` / `sync-merge`).
pub trait MemoryCommandHook: Send + Sync {
    fn handle_memory_command(
        &self,
        action: &str,
        payload: &Value,
    ) -> Option<Result<Value, DbRpcError>>;
}

/// Configuration for [`dispatch_db_rpc`].
#[derive(Clone, Debug, Default)]
pub struct DbRpcOptions {
    /// Whether bare wholesale runtime replace RPCs (`dbReplaceThreadRuntimeItems`,
    /// `dbReplaceThreadCompletedTurns`, `dbReplaceThreadRuntimeSnapshot`) are
    /// executed directly instead of refused by the backend mutation-owner policy.
    ///
    /// Production desktop IPC keeps this `false`, matching `src/backend/index.ts`.
    pub allow_wholesale_runtime_replace: bool,
    /// Optional ISO timestamp passed as `memorySpoolAt` for reviewed deletes/syncs.
    pub memory_spool_at: Option<String>,
}

/// Result of a database RPC dispatch, plus whether main should receive a
/// `database-projection-changed` native event.
#[derive(Clone, Debug, PartialEq)]
pub struct DbRpcOutcome {
    pub result: Value,
    pub emit_projection_changed: bool,
}

/// Errors produced by [`dispatch_db_rpc`].
#[derive(Clone, Debug)]
pub enum DbRpcError {
    UnknownProcedure(String),
    InvalidPayload(String),
    Refused(String),
    BlockedByCheckpointRevert {
        blocked_ids: Vec<String>,
        operation_keys: Vec<String>,
    },
    Db(OpError),
}

impl fmt::Display for DbRpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownProcedure(name) => write!(f, "Unknown database procedure: {name}"),
            Self::InvalidPayload(detail) => write!(f, "Invalid database RPC payload: {detail}"),
            Self::Refused(reason) => write!(f, "{reason}"),
            Self::BlockedByCheckpointRevert {
                blocked_ids,
                operation_keys,
            } => write!(
                f,
                "Complete the running checkpoint revert before deleting (threads={blocked_ids:?}, operations={operation_keys:?})."
            ),
            Self::Db(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for DbRpcError {}

impl From<OpError> for DbRpcError {
    fn from(error: OpError) -> Self {
        Self::Db(error)
    }
}

fn ok(result: Value) -> DbRpcOutcome {
    DbRpcOutcome {
        result,
        emit_projection_changed: false,
    }
}

fn ok_with_projection(result: Value, emit_projection_changed: bool) -> DbRpcOutcome {
    DbRpcOutcome {
        result,
        emit_projection_changed,
    }
}

fn require_str<'a>(payload: &'a Value, key: &str) -> Result<&'a str, DbRpcError> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            DbRpcError::InvalidPayload(format!("payload.{key} must be a non-empty string"))
        })
}

fn check_blocked_receipt(receipt: &Value) -> Result<(), DbRpcError> {
    if let Some(blocked) = receipt.get("blockedIds").and_then(Value::as_array) {
        let blocked_ids = blocked
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let operation_keys = receipt
            .get("operationKeys")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        return Err(DbRpcError::BlockedByCheckpointRevert {
            blocked_ids,
            operation_keys,
        });
    }
    Ok(())
}

fn with_memory_spool_at(payload: &Value, spool_at: Option<&str>) -> Value {
    let mut map = payload.as_object().cloned().unwrap_or_default();
    if let Some(ts) = spool_at {
        map.entry("memorySpoolAt".to_owned())
            .or_insert_with(|| Value::String(ts.to_owned()));
    }
    Value::Object(map)
}

fn sync_changes_affects_projection(payload: &Value) -> (bool, bool, bool) {
    let non_empty_array = |key: &str| {
        payload
            .get(key)
            .and_then(Value::as_array)
            .is_some_and(|arr| !arr.is_empty())
    };
    let projects_changed = non_empty_array("projects") || non_empty_array("deletedProjectIds");
    let threads_changed = non_empty_array("threads") || non_empty_array("deletedThreadIds");
    let order_changed = payload.get("projectOrder").is_some_and(|v| !v.is_null())
        || payload.get("threadOrder").is_some_and(|v| !v.is_null());
    (
        projects_changed,
        threads_changed,
        projects_changed || threads_changed || order_changed,
    )
}

fn wholesale_replace_refusal(name: &str) -> DbRpcError {
    DbRpcError::Refused(format!(
        "Database RPC '{name}' is not served: the backend host owns thread runtime mutations. \
         Roll back through the checkpoint revert operation; runtime state arrives through \
         runtime events, not wholesale client replaces."
    ))
}

fn now_iso_utc() -> String {
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0);
    poracode_hostdb_writer::writer::format_iso8601(millis)
}

/// Dispatch one of the 28 `BACKEND_DATABASE_WIRE_PROCEDURE_NAMES` to `db`,
/// publishing matching [`EventBus`] events and flagging `emit_projection_changed`
/// when `database-projection-changed` should be sent to Electron main.
pub fn dispatch_db_rpc(
    db: &EmbeddedDb,
    events: &EventBus,
    name: &str,
    payload: &Value,
    options: &DbRpcOptions,
    memory_hook: Option<&dyn MemoryCommandHook>,
) -> Result<DbRpcOutcome, DbRpcError> {
    match name {
        "dbGetProjects" => {
            let params = match payload.get("limit") {
                Some(limit) if !limit.is_null() => json!({ "limit": limit }),
                _ => json!({}),
            };
            Ok(ok(db.execute_op("read_projects", &params)?))
        }
        "dbGetThreads" => Ok(ok(db.execute_op("read_threads", &json!({}))?)),
        "dbGetTraySnapshot" => Ok(ok(db.execute_op("read_tray_snapshot", &json!({}))?)),
        "dbGetState" => {
            let key = match payload {
                Value::String(key) => key.as_str(),
                Value::Object(map) => map.get("key").and_then(Value::as_str).ok_or_else(|| {
                    DbRpcError::InvalidPayload("dbGetState requires a string key".into())
                })?,
                _ => {
                    return Err(DbRpcError::InvalidPayload(
                        "dbGetState requires a string key".into(),
                    ));
                }
            };
            let result = db.execute_op("read_state_keys", &json!({ "keys": [key] }))?;
            let value = result.get(key).cloned().unwrap_or(Value::Null);
            Ok(ok(value))
        }
        "dbSetState" => {
            let key = require_str(payload, "key")?;
            let value = payload
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    DbRpcError::InvalidPayload("dbSetState payload.value must be a string".into())
                })?;
            db.execute_op("set_state", &json!({ "key": key, "value": value }))?;
            Ok(ok(Value::Null))
        }
        "dbUpsertProject" => {
            let _ = require_str(payload, "id")?;
            db.execute_op(
                "upsert_project",
                &json!({ "project": payload, "sortOrder": 0 }),
            )?;
            events.publish(json!({
                "type": "remote-projects-changed",
                "kind": "remote-projects-changed",
            }));
            Ok(ok_with_projection(Value::Null, true))
        }
        "dbUpsertThread" => {
            let _ = require_str(payload, "id")?;
            db.execute_op(
                "upsert_thread",
                &json!({ "thread": payload, "sortOrder": 0, "replica": true }),
            )?;
            events.publish(json!({
                "type": "remote-threads-changed",
                "kind": "remote-threads-changed",
            }));
            Ok(ok_with_projection(Value::Null, true))
        }
        "dbDeleteThread" => {
            let thread_id = require_str(payload, "threadId")?;
            let mut params = json!({ "threadId": thread_id });
            if let Some(spool) = options.memory_spool_at.as_deref() {
                params["memorySpoolAt"] = Value::String(spool.to_owned());
            }
            let receipt = db.execute_op("delete_thread_reviewed", &params)?;
            check_blocked_receipt(&receipt)?;
            events.publish(json!({
                "type": "remote-threads-changed",
                "kind": "remote-threads-changed",
            }));
            Ok(ok_with_projection(Value::Null, true))
        }
        "dbDeleteProject" => {
            let project_id = require_str(payload, "projectId")?;
            let mut params = json!({ "projectId": project_id });
            if let Some(spool) = options.memory_spool_at.as_deref() {
                params["memorySpoolAt"] = Value::String(spool.to_owned());
            }
            let receipt = db.execute_op("delete_project_reviewed", &params)?;
            check_blocked_receipt(&receipt)?;
            events.publish(json!({
                "type": "remote-projects-changed",
                "kind": "remote-projects-changed",
            }));
            Ok(ok_with_projection(Value::Null, true))
        }
        "dbSyncAll" => {
            let params = with_memory_spool_at(payload, options.memory_spool_at.as_deref());
            let receipt = db.execute_op("sync_all", &params)?;
            check_blocked_receipt(&receipt)?;
            events.publish(json!({
                "type": "remote-projects-changed",
                "kind": "remote-projects-changed",
            }));
            events.publish(json!({
                "type": "remote-threads-changed",
                "kind": "remote-threads-changed",
            }));
            let repaired = receipt.get("repaired").cloned().unwrap_or(Value::Null);
            Ok(ok_with_projection(repaired, true))
        }
        "dbSyncChanges" => {
            let params = with_memory_spool_at(payload, options.memory_spool_at.as_deref());
            let receipt = db.execute_op("sync_changes", &params)?;
            check_blocked_receipt(&receipt)?;
            let (projects_changed, threads_changed, any_changed) =
                sync_changes_affects_projection(payload);
            if projects_changed {
                events.publish(json!({
                    "type": "remote-projects-changed",
                    "kind": "remote-projects-changed",
                }));
            }
            if threads_changed {
                events.publish(json!({
                    "type": "remote-threads-changed",
                    "kind": "remote-threads-changed",
                }));
            }
            Ok(ok_with_projection(Value::Null, any_changed))
        }
        "dbGetThreadRuntimeItems" => {
            let _ = require_str(payload, "threadId")?;
            Ok(ok(db.execute_op("read_thread_runtime_items", payload)?))
        }
        "dbGetThreadRuntimeItemsPage" => {
            let _ = require_str(payload, "threadId")?;
            Ok(ok(db.execute_op("read_thread_runtime_page", payload)?))
        }
        "dbGetThreadPromptIndex" => {
            let _ = require_str(payload, "threadId")?;
            Ok(ok(db.execute_op("read_prompt_index", payload)?))
        }
        "dbGetThreadsPage" => {
            if !payload.is_object() {
                return Err(DbRpcError::InvalidPayload(
                    "dbGetThreadsPage payload must be an object".into(),
                ));
            }
            Ok(ok(db.execute_op(
                "read_threads_page",
                &json!({ "query": payload }),
            )?))
        }
        "dbGetLatestThreadGoalItem" => {
            let _ = require_str(payload, "threadId")?;
            Ok(ok(db.execute_op("read_latest_thread_goal", payload)?))
        }
        "dbTruncateThreadRuntimeAfter" => {
            let thread_id = require_str(payload, "threadId")?;
            let item_id = require_str(payload, "itemId")?;
            let receipt = db.execute_op("truncate_thread_runtime_after", payload)?;
            if receipt.get("activeStatus").is_some() {
                return Err(DbRpcError::Refused(format!(
                    "Thread \"{thread_id}\" cannot be truncated while a turn is active."
                )));
            }
            events.publish(json!({
                "type": "thread-runtime-event",
                "kind": "thread-runtime-event",
                "threadId": thread_id,
                "event": {
                    "type": "runtime.truncated",
                    "threadId": thread_id,
                    "itemId": item_id,
                    "removedCompletedTurnAnchors": receipt
                        .get("removedCompletedTurnAnchors")
                        .cloned()
                        .unwrap_or_else(|| json!([])),
                },
            }));
            Ok(ok(Value::Null))
        }
        "dbReplaceThreadRuntimeItems" => {
            if !options.allow_wholesale_runtime_replace {
                return Err(wholesale_replace_refusal(name));
            }
            let _ = require_str(payload, "threadId")?;
            db.execute_op("replace_thread_runtime_items", payload)?;
            Ok(ok(Value::Null))
        }
        "dbGetThreadCompletedTurns" => {
            let _ = require_str(payload, "threadId")?;
            Ok(ok(db.execute_op("read_completed_turns", payload)?))
        }
        "dbReplaceThreadCompletedTurns" => {
            if !options.allow_wholesale_runtime_replace {
                return Err(wholesale_replace_refusal(name));
            }
            let _ = require_str(payload, "threadId")?;
            db.execute_op("replace_thread_completed_turns", payload)?;
            Ok(ok(Value::Null))
        }
        "dbReplaceThreadRuntimeSnapshot" => {
            if !options.allow_wholesale_runtime_replace {
                return Err(wholesale_replace_refusal(name));
            }
            let _ = require_str(payload, "threadId")?;
            db.execute_op("replace_thread_runtime_snapshot", payload)?;
            Ok(ok(Value::Null))
        }
        "dbGetThreadContextUsage" => {
            let _ = require_str(payload, "threadId")?;
            Ok(ok(db.execute_op("read_context_usage", payload)?))
        }
        "dbGetThreadTokenUsage" => {
            let _ = require_str(payload, "threadId")?;
            Ok(ok(db.execute_op("read_token_usage", payload)?))
        }
        "dbGetProjectNotes" => {
            let project_id = require_str(payload, "projectId")?;
            Ok(ok(db.execute_op(
                "read_project_notes",
                &json!({ "projectId": project_id, "requireProject": false }),
            )?))
        }
        "dbSetProjectNotes" => {
            let project_id = require_str(payload, "projectId")?;
            if payload.get("replacement").is_some() {
                let saved = db.execute_op("compare_and_set_project_notes", payload)?;
                if saved.get("status").and_then(Value::as_str) != Some("conflict")
                    && let Some(notes) = saved.get("notes")
                {
                    events.publish(json!({
                        "type": "project-notes-updated",
                        "kind": "project-notes-updated",
                        "projectId": project_id,
                        "notes": notes.clone(),
                    }));
                }
                Ok(ok(saved))
            } else {
                db.execute_op("set_project_notes", &json!({ "notes": payload }))?;
                let notes = db.execute_op(
                    "read_project_notes",
                    &json!({ "projectId": project_id, "requireProject": false }),
                )?;
                events.publish(json!({
                    "type": "project-notes-updated",
                    "kind": "project-notes-updated",
                    "projectId": project_id,
                    "notes": notes,
                }));
                Ok(ok(Value::Null))
            }
        }
        "memoryCommand" => dispatch_memory_command(db, events, payload, memory_hook),
        "getScheduleRuns" => {
            let id = require_str(payload, "id")?;
            let mut params = Map::new();
            params.insert("scheduleId".to_owned(), Value::String(id.to_owned()));
            if let Some(limit) = payload.get("limit").filter(|v| !v.is_null()) {
                params.insert("limit".to_owned(), limit.clone());
            }
            Ok(ok(db.execute_op(
                "read_schedule_runs",
                &Value::Object(params),
            )?))
        }
        "appendUsageEvents" => {
            let count = payload
                .get("events")
                .and_then(Value::as_array)
                .map(Vec::len)
                .ok_or_else(|| {
                    DbRpcError::InvalidPayload(
                        "appendUsageEvents payload.events must be an array".into(),
                    )
                })?;
            db.execute_op("append_usage_events", payload)?;
            events.publish(json!({
                "type": "usage-events-appended",
                "kind": "usage-events-appended",
                "count": count,
            }));
            Ok(ok(Value::Null))
        }
        other => Err(DbRpcError::UnknownProcedure(other.to_owned())),
    }
}

fn dispatch_memory_command(
    db: &EmbeddedDb,
    events: &EventBus,
    payload: &Value,
    memory_hook: Option<&dyn MemoryCommandHook>,
) -> Result<DbRpcOutcome, DbRpcError> {
    let action = require_str(payload, "action")?;
    if let Some(hook) = memory_hook
        && let Some(result) = hook.handle_memory_command(action, payload)
    {
        return result.map(ok);
    }
    let now = now_iso_utc();
    match action {
        "status" => {
            let result = db.execute_op("read_memory_status", payload)?;
            Ok(ok(result))
        }
        "list" => {
            let result = db.execute_op("read_memory_entries", payload)?;
            Ok(ok(result))
        }
        "save" => {
            let entry = payload
                .get("entry")
                .and_then(Value::as_object)
                .ok_or_else(|| {
                    DbRpcError::InvalidPayload("memoryCommand save requires entry object".into())
                })?;
            let mut params = entry.clone();
            params
                .entry("now".to_owned())
                .or_insert_with(|| Value::String(now));
            let saved = db.execute_op("save_user_memory", &Value::Object(params))?;
            events.publish(json!({
                "type": "memory-entry-upserted",
                "kind": "memory-entry-upserted",
                "entry": saved.clone(),
            }));
            Ok(ok(saved))
        }
        "delete" => {
            let id = require_str(payload, "id")?;
            db.execute_op(
                "delete_memory_entry",
                &json!({ "id": id, "deletedAt": now, "recordTombstone": true }),
            )?;
            events.publish(json!({
                "type": "memory-entry-deleted",
                "kind": "memory-entry-deleted",
                "entryId": id,
            }));
            Ok(ok(json!({ "ok": true })))
        }
        "thread-mode" => {
            let thread_id = require_str(payload, "threadId")?;
            let mode = require_str(payload, "mode")?;
            db.execute_op(
                "set_memory_thread_state",
                &json!({ "threadId": thread_id, "mode": mode, "updatedAt": now }),
            )?;
            Ok(ok(json!({ "mode": mode })))
        }
        "suggestions" => Ok(ok(db.execute_op("read_memory_suggestions", payload)?)),
        "suggestion" => {
            let id = require_str(payload, "id")?;
            let decision = require_str(payload, "decision")?;
            if decision == "dismiss" {
                db.execute_op("delete_memory_suggestion", &json!({ "id": id }))?;
                Ok(ok(json!({ "ok": true })))
            } else if decision == "approve" {
                let existing = db
                    .execute_op("read_memory_suggestions", &json!({ "id": id }))?
                    .as_array()
                    .and_then(|arr| arr.first())
                    .and_then(Value::as_object)
                    .cloned()
                    .ok_or_else(|| {
                        DbRpcError::InvalidPayload(format!(
                            "Memory skill suggestion not found: {id}"
                        ))
                    })?;
                let mut suggestion = existing;
                for field in [
                    "name",
                    "description",
                    "body",
                    "scope",
                    "availability",
                    "projectId",
                ] {
                    if let Some(val) = payload.get(field) {
                        suggestion.insert(field.to_owned(), val.clone());
                    }
                }
                suggestion.insert("status".to_owned(), json!("approved"));
                suggestion.insert("updatedAt".to_owned(), json!(now));
                db.execute_op(
                    "upsert_memory_suggestion",
                    &json!({ "suggestion": Value::Object(suggestion.clone()) }),
                )?;
                Ok(ok(
                    json!({ "ok": true, "suggestion": Value::Object(suggestion) }),
                ))
            } else {
                Err(DbRpcError::InvalidPayload(format!(
                    "unsupported memory suggestion decision: {decision}"
                )))
            }
        }
        "undo" => {
            let id = payload
                .get("id")
                .or_else(|| payload.get("runId"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    DbRpcError::InvalidPayload("memoryCommand undo requires id or runId".into())
                })?;
            let now_val = payload
                .get("now")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(&now);
            Ok(ok(db.execute_op(
                "undo_memory_dream",
                &json!({ "id": id, "now": now_val }),
            )?))
        }
        "dream" => {
            let mut params = payload.as_object().cloned().unwrap_or_default();
            params
                .entry("runId".to_owned())
                .or_insert_with(|| json!(uuid::Uuid::new_v4().to_string()));
            params.entry("now".to_owned()).or_insert_with(|| json!(now));
            params
                .entry("projectRepoKeys".to_owned())
                .or_insert_with(|| json!({}));
            params
                .entry("consolidated".to_owned())
                .or_insert_with(|| json!([]));
            params
                .entry("retireIds".to_owned())
                .or_insert_with(|| json!([]));
            params
                .entry("reviewedCandidateIds".to_owned())
                .or_insert_with(|| json!([]));
            params
                .entry("suggestSkills".to_owned())
                .or_insert_with(|| json!(true));
            params
                .entry("skillThreshold".to_owned())
                .or_insert_with(|| json!(3));
            params
                .entry("archiveUnusedDays".to_owned())
                .or_insert_with(|| json!(90));
            Ok(ok(db.execute_op(
                "consolidate_memory",
                &Value::Object(params),
            )?))
        }
        "sync-export" => {
            let repo_keys = payload
                .get("projectRepoKeys")
                .filter(|v| v.is_object())
                .cloned()
                .unwrap_or_else(|| json!({}));
            let res = db.execute_op(
                "sync_memory",
                &json!({ "projectRepoKeys": repo_keys, "state": Value::Null }),
            )?;
            let state = res.get("state").cloned().unwrap_or(res);
            Ok(ok(state))
        }
        "sync-merge" => {
            let mut params = payload.as_object().cloned().unwrap_or_default();
            params
                .entry("projectRepoKeys".to_owned())
                .or_insert_with(|| json!({}));
            let res = db.execute_op("sync_memory", &Value::Object(params))?;
            Ok(ok(res))
        }
        other => Err(DbRpcError::InvalidPayload(format!(
            "unsupported memoryCommand action: {other}"
        ))),
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn test_db() -> (tempfile::TempDir, EmbeddedDb, EventBus) {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db");
        let events = EventBus::new();
        (dir, db, events)
    }

    fn seed_project_and_thread(db: &EmbeddedDb, events: &EventBus) {
        let opts = DbRpcOptions::default();
        dispatch_db_rpc(
            db,
            events,
            "dbUpsertProject",
            &json!({
                "id": "p1",
                "name": "Project 1",
                "location": { "kind": "posix", "path": "/tmp/p1" },
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            &opts,
            None,
        )
        .expect("upsert project");
        dispatch_db_rpc(
            db,
            events,
            "dbUpsertThread",
            &json!({
                "id": "t1",
                "projectId": "p1",
                "title": "Thread 1",
                "agentKind": "claude",
                "config": { "model": "claude-sonnet" },
                "status": "idle",
                "attention": "none",
                "presentationMode": "gui",
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": "2026-01-01T00:00:00.000Z"
            }),
            &opts,
            None,
        )
        .expect("upsert thread");
    }

    #[test]
    fn procedure_lists_are_exact_and_unique() {
        assert_eq!(BACKEND_DATABASE_PROCEDURE_NAMES.len(), 27);
        assert_eq!(BACKEND_DATABASE_HOST_ONLY_PROCEDURE_NAMES.len(), 1);
        assert_eq!(BACKEND_DATABASE_WIRE_PROCEDURE_NAMES.len(), 28);
        let unique: HashSet<&str> = BACKEND_DATABASE_WIRE_PROCEDURE_NAMES
            .iter()
            .copied()
            .collect();
        assert_eq!(unique.len(), 28);
        assert!(is_backend_database_wire_procedure("dbGetTraySnapshot"));
        assert!(!is_direct_renderer_database_procedure("dbGetTraySnapshot"));
        assert!(!is_direct_renderer_database_procedure("dbDeleteThread"));
        assert!(is_direct_renderer_database_procedure("dbGetProjects"));
    }

    #[test]
    fn dispatches_all_28_db_rpcs_and_publishes_events() {
        let (_dir, db, events) = test_db();
        let mut opts = DbRpcOptions::default();

        // 1 & 2: dbUpsertProject, dbUpsertThread (via seed)
        seed_project_and_thread(&db, &events);
        assert_eq!(events.current_seq(), 2);

        // 3: dbGetProjects
        let projects = dispatch_db_rpc(&db, &events, "dbGetProjects", &json!({}), &opts, None)
            .expect("dbGetProjects");
        assert!(!projects.emit_projection_changed);
        assert_eq!(projects.result.as_array().expect("arr").len(), 1);

        // 4: dbGetThreads
        let threads = dispatch_db_rpc(&db, &events, "dbGetThreads", &json!({}), &opts, None)
            .expect("dbGetThreads");
        assert_eq!(threads.result.as_array().expect("arr").len(), 1);

        // 5: dbGetTraySnapshot
        let tray = dispatch_db_rpc(&db, &events, "dbGetTraySnapshot", &json!({}), &opts, None)
            .expect("dbGetTraySnapshot");
        assert!(tray.result.is_object());

        // 6 & 7: dbSetState & dbGetState
        dispatch_db_rpc(
            &db,
            &events,
            "dbSetState",
            &json!({ "key": "ui_flag", "value": "enabled" }),
            &opts,
            None,
        )
        .expect("dbSetState");
        let state = dispatch_db_rpc(&db, &events, "dbGetState", &json!("ui_flag"), &opts, None)
            .expect("dbGetState");
        assert_eq!(state.result, json!("enabled"));
        let missing_state = dispatch_db_rpc(
            &db,
            &events,
            "dbGetState",
            &json!("missing_key"),
            &opts,
            None,
        )
        .expect("dbGetState missing");
        assert_eq!(missing_state.result, Value::Null);

        // 8: dbGetThreadsPage
        let page = dispatch_db_rpc(
            &db,
            &events,
            "dbGetThreadsPage",
            &json!({ "limit": 10 }),
            &opts,
            None,
        )
        .expect("dbGetThreadsPage");
        assert_eq!(page.result["threads"].as_array().expect("threads").len(), 1);

        // 9-11: Wholesale runtime replace RPCs are refused by default, allowed when opted in.
        for name in [
            "dbReplaceThreadRuntimeItems",
            "dbReplaceThreadCompletedTurns",
            "dbReplaceThreadRuntimeSnapshot",
        ] {
            let err = dispatch_db_rpc(
                &db,
                &events,
                name,
                &json!({ "threadId": "t1" }),
                &opts,
                None,
            )
            .expect_err("must refuse wholesale replace by default");
            assert!(matches!(err, DbRpcError::Refused(_)));
        }
        opts.allow_wholesale_runtime_replace = true;
        dispatch_db_rpc(
            &db,
            &events,
            "dbReplaceThreadRuntimeSnapshot",
            &json!({
                "threadId": "t1",
                "items": [{
                    "id": "i1",
                    "type": "user_message",
                    "state": "completed",
                    "payload": { "content": [{ "kind": "text", "text": "hello" }] },
                    "streams": {}
                }, {
                    "id": "i2",
                    "type": "goal",
                    "state": "completed",
                    "payload": { "text": "ship it" },
                    "streams": {}
                }],
                "turns": [{
                    "startedAt": "2026-01-01T00:00:00.000Z",
                    "endedAt": "2026-01-01T00:00:05.000Z",
                    "anchorItemId": "i1"
                }],
                "currentEpoch": Value::Null,
                "gap": Value::Null
            }),
            &opts,
            None,
        )
        .expect("dbReplaceThreadRuntimeSnapshot");
        dispatch_db_rpc(
            &db,
            &events,
            "dbReplaceThreadRuntimeItems",
            &json!({
                "threadId": "t1",
                "items": [{
                    "id": "i1",
                    "type": "user_message",
                    "state": "completed",
                    "payload": { "content": [{ "kind": "text", "text": "hello" }] },
                    "streams": {}
                }, {
                    "id": "i2",
                    "type": "goal",
                    "state": "completed",
                    "payload": { "text": "ship it" },
                    "streams": {}
                }]
            }),
            &opts,
            None,
        )
        .expect("dbReplaceThreadRuntimeItems");
        dispatch_db_rpc(
            &db,
            &events,
            "dbReplaceThreadCompletedTurns",
            &json!({
                "threadId": "t1",
                "turns": [{
                    "startedAt": "2026-01-01T00:00:00.000Z",
                    "endedAt": "2026-01-01T00:00:05.000Z",
                    "anchorItemId": "i1"
                }]
            }),
            &opts,
            None,
        )
        .expect("dbReplaceThreadCompletedTurns");

        // 12-17: Runtime reads
        let items = dispatch_db_rpc(
            &db,
            &events,
            "dbGetThreadRuntimeItems",
            &json!({ "threadId": "t1" }),
            &opts,
            None,
        )
        .expect("dbGetThreadRuntimeItems");
        assert_eq!(items.result.as_array().expect("items").len(), 2);

        let rpage = dispatch_db_rpc(
            &db,
            &events,
            "dbGetThreadRuntimeItemsPage",
            &json!({ "threadId": "t1", "limit": 10 }),
            &opts,
            None,
        )
        .expect("dbGetThreadRuntimeItemsPage");
        assert_eq!(
            rpage.result["items"].as_array().expect("page items").len(),
            2
        );

        let prompt_idx = dispatch_db_rpc(
            &db,
            &events,
            "dbGetThreadPromptIndex",
            &json!({ "threadId": "t1" }),
            &opts,
            None,
        )
        .expect("dbGetThreadPromptIndex");
        assert_eq!(
            prompt_idx.result["prompts"]
                .as_array()
                .expect("prompts")
                .len(),
            1
        );

        let goal = dispatch_db_rpc(
            &db,
            &events,
            "dbGetLatestThreadGoalItem",
            &json!({ "threadId": "t1" }),
            &opts,
            None,
        )
        .expect("dbGetLatestThreadGoalItem");
        assert_eq!(goal.result["id"], "i2");

        let turns = dispatch_db_rpc(
            &db,
            &events,
            "dbGetThreadCompletedTurns",
            &json!({ "threadId": "t1" }),
            &opts,
            None,
        )
        .expect("dbGetThreadCompletedTurns");
        assert_eq!(turns.result.as_array().expect("turns").len(), 1);

        // 18 & 19: Context & Token usage
        let ctx = dispatch_db_rpc(
            &db,
            &events,
            "dbGetThreadContextUsage",
            &json!({ "threadId": "t1" }),
            &opts,
            None,
        )
        .expect("dbGetThreadContextUsage");
        assert!(ctx.result.is_null());
        let tok = dispatch_db_rpc(
            &db,
            &events,
            "dbGetThreadTokenUsage",
            &json!({ "threadId": "t1" }),
            &opts,
            None,
        )
        .expect("dbGetThreadTokenUsage");
        assert!(tok.result.is_null());

        // 20: dbTruncateThreadRuntimeAfter
        let seq_before = events.current_seq();
        dispatch_db_rpc(
            &db,
            &events,
            "dbTruncateThreadRuntimeAfter",
            &json!({ "threadId": "t1", "itemId": "i1" }),
            &opts,
            None,
        )
        .expect("dbTruncateThreadRuntimeAfter");
        assert!(events.current_seq() > seq_before);

        // 21 & 22: dbSetProjectNotes & dbGetProjectNotes
        dispatch_db_rpc(
            &db,
            &events,
            "dbSetProjectNotes",
            &json!({
                "projectId": "p1",
                "doc": { "text": "notes" },
                "todos": [],
                "updatedAt": "2026-01-01T00:00:00.000Z"
            }),
            &opts,
            None,
        )
        .expect("dbSetProjectNotes");
        let notes = dispatch_db_rpc(
            &db,
            &events,
            "dbGetProjectNotes",
            &json!({ "projectId": "p1" }),
            &opts,
            None,
        )
        .expect("dbGetProjectNotes");
        assert_eq!(notes.result["doc"]["text"], "notes");

        // 23: memoryCommand
        let saved_mem = dispatch_db_rpc(
            &db,
            &events,
            "memoryCommand",
            &json!({
                "action": "save",
                "entry": {
                    "scope": "global",
                    "category": "user",
                    "summary": "Prefers concise answers",
                    "body": "",
                    "polarity": "positive",
                    "pinned": false
                }
            }),
            &opts,
            None,
        )
        .expect("memoryCommand save");
        let mem_id = saved_mem.result["id"].as_str().expect("mem id").to_owned();
        let mem_list = dispatch_db_rpc(
            &db,
            &events,
            "memoryCommand",
            &json!({ "action": "list" }),
            &opts,
            None,
        )
        .expect("memoryCommand list");
        assert_eq!(mem_list.result.as_array().expect("entries").len(), 1);
        let mem_del = dispatch_db_rpc(
            &db,
            &events,
            "memoryCommand",
            &json!({ "action": "delete", "id": mem_id }),
            &opts,
            None,
        )
        .expect("memoryCommand delete");
        assert_eq!(mem_del.result["ok"], true);

        // 24: getScheduleRuns
        let runs = dispatch_db_rpc(
            &db,
            &events,
            "getScheduleRuns",
            &json!({ "id": "00000000-0000-4000-8000-000000000001" }),
            &opts,
            None,
        )
        .expect("getScheduleRuns");
        assert_eq!(runs.result, json!([]));

        // 25: appendUsageEvents
        dispatch_db_rpc(
            &db,
            &events,
            "appendUsageEvents",
            &json!({
                "events": [{
                    "ts": 1_700_000_000_000i64,
                    "kind": "turn",
                    "provider": "claude",
                    "value": 1.0
                }]
            }),
            &opts,
            None,
        )
        .expect("appendUsageEvents");

        // 26: dbSyncChanges (empty view-only sync emits no projection change)
        let empty_sync = dispatch_db_rpc(
            &db,
            &events,
            "dbSyncChanges",
            &json!({
                "projects": [],
                "threads": [],
                "deletedProjectIds": [],
                "deletedThreadIds": [],
                "viewJson": "{}"
            }),
            &opts,
            None,
        )
        .expect("dbSyncChanges empty");
        assert!(!empty_sync.emit_projection_changed);

        // 27: dbSyncAll
        let sync_all = dispatch_db_rpc(
            &db,
            &events,
            "dbSyncAll",
            &json!({
                "projects": [{
                    "id": "p1",
                    "name": "Project 1",
                    "location": { "kind": "posix", "path": "/tmp/p1" },
                    "createdAt": "2026-01-01T00:00:00.000Z"
                }],
                "threads": [{
                    "id": "t1",
                    "projectId": "p1",
                    "title": "Thread 1",
                    "agentKind": "claude",
                    "config": { "model": "claude-sonnet" },
                    "status": "idle",
                    "attention": "none",
                    "presentationMode": "gui",
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-01T00:00:00.000Z"
                }],
                "viewJson": "{}"
            }),
            &opts,
            None,
        )
        .expect("dbSyncAll");
        assert!(sync_all.emit_projection_changed);

        // 28: dbDeleteThread & dbDeleteProject
        let del_t = dispatch_db_rpc(
            &db,
            &events,
            "dbDeleteThread",
            &json!({ "threadId": "t1" }),
            &opts,
            None,
        )
        .expect("dbDeleteThread");
        assert!(del_t.emit_projection_changed);
        let del_p = dispatch_db_rpc(
            &db,
            &events,
            "dbDeleteProject",
            &json!({ "projectId": "p1" }),
            &opts,
            None,
        )
        .expect("dbDeleteProject");
        assert!(del_p.emit_projection_changed);
    }
}
