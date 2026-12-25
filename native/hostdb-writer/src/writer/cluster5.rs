//! Cluster 5 write operations: checkpoint-revert journal, conversation-search
//! pending rebuild, remote-command receipts, thread fork contexts, and thread
//! workspace-grant operations.

use crate::reader::SearchDocument;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;

use super::{OpResult, failed, json_string, opt_str_value, req_str, req_value, sql_failed};

pub fn execute(conn: &Connection, op: &str, params: &Value) -> Option<OpResult<Value>> {
    match op {
        "begin_checkpoint_revert" => Some(super::checkpoint::claim(conn, params, true)),
        "read_checkpoint_revert" => Some(super::checkpoint::read(conn, params)),
        "claim_checkpoint_revert_operation" => Some(super::checkpoint::claim(conn, params, false)),
        "update_checkpoint_revert_phases" => Some(super::checkpoint::update(conn, params)),
        "advance_checkpoint_revert" => Some(super::checkpoint::advance(conn, params)),
        "finish_checkpoint_revert" => Some(super::checkpoint::finish(conn, params)),
        "index_pending_conversations" => Some(op_rebuild_search(conn)),
        "claim_remote_command" | "claim_remote_command_v2" => {
            Some(op_claim_remote(conn, params, false))
        }
        "claim_remote_checkpoint_revert" => Some(op_claim_remote(conn, params, true)),
        "complete_remote_command" => Some(op_complete_remote(conn, params)),
        "fail_remote_command" => Some(op_fail_remote(conn, params)),
        "mark_remote_command_uncertain" => Some(op_mark_remote_uncertain(conn, params)),
        "reset_remote_command" => Some(op_reset_remote(conn, params)),
        "create_thread_fork_context" => Some(op_create_fork_context(conn, params)),
        "acknowledge_thread_fork_initial_instructions" => Some(op_ack_fork_context(conn, params)),
        "read_transfer_source" => Some(read_transfer_source(conn, params)),
        "read_saved_session" => Some(read_saved_session(conn, params)),
        "read_workspace_launch" => Some(read_workspace_launch(conn, params)),
        "begin_thread_workspace_grant_operation" => Some(op_begin_grant(conn, params)),
        "mark_thread_workspace_grant_dispatched" => Some(op_mark_grant_dispatched(conn, params)),
        "commit_thread_workspace_grants" => Some(op_commit_grants(conn, params)),
        "settle_thread_workspace_grant_failure" => Some(op_settle_grant_failure(conn, params)),
        _ => None,
    }
}

pub(super) fn now_ms(params: &Value) -> i64 {
    if let Some(value) = params.get("now").and_then(Value::as_i64) {
        return value;
    }
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

type TextRowTuple = (
    String,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
);

// ── Conversation search pending rebuild ──────────────────────────────

fn op_rebuild_search(conn: &Connection) -> OpResult<Value> {
    crate::migrations::sql::ensure_conversation_search_generation(conn).map_err(failed)?;
    // Project one bounded snapshot outside the write lock. A concurrent
    // stream append, replacement or deletion wins via the revision check.
    apply_search_documents(conn, crate::reader::pending_search_documents(conn)?)
}

fn apply_search_documents(conn: &Connection, documents: Vec<SearchDocument>) -> OpResult<Value> {
    if documents.is_empty() {
        return Ok(Value::Null);
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_failed)?;
    crate::migrations::sql::assert_conversation_search_ready(&tx).map_err(failed)?;
    for SearchDocument {
        thread_id,
        item_id,
        revision,
        text,
    } in documents
    {
        let current: Option<i64> = tx
            .query_row(
                "SELECT revision FROM conversation_search_pending WHERE thread_id = ? AND item_id = ?",
                params![thread_id, item_id],
                |row| row.get(0),
            )
            .optional().map_err(sql_failed)?;
        if current != Some(revision) {
            continue;
        }
        tx.execute(
            "DELETE FROM conversation_search_documents WHERE thread_id = ? AND item_id = ?",
            params![thread_id, item_id],
        )
        .map_err(sql_failed)?;
        if !crate::reader::js_trimmed(&text).is_empty() {
            tx.execute(
                "INSERT INTO conversation_search_documents(id, thread_id, item_id, text) \
                 SELECT rowid, thread_id, item_id, ? FROM thread_runtime_items \
                 WHERE thread_id = ? AND item_id = ?",
                params![text, thread_id, item_id],
            )
            .map_err(sql_failed)?;
        }
        tx.execute(
            "DELETE FROM conversation_search_pending WHERE thread_id = ? AND item_id = ?",
            params![thread_id, item_id],
        )
        .map_err(sql_failed)?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

// ── Remote command receipts ──────────────────────────────────────────

fn read_response(raw: &Option<String>) -> Value {
    match raw {
        None => Value::Null,
        Some(text) => serde_json::from_str(text).unwrap_or(Value::Null),
    }
}

fn op_claim_remote(conn: &Connection, params: &Value, checkpoint: bool) -> OpResult<Value> {
    let command_id = req_str(params, "commandId")?;
    let route = req_str(params, "route")?;
    let principal_id = opt_str_value(params.get("principalId"));
    let request_digest = opt_str_value(params.get("requestDigest"));
    let reviewed = params.get("reviewToken").and_then(Value::as_str);
    let now = now_ms(params);
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_failed)?;
    // A frozen HTTP receipt can outlive its journal. If both survive, the
    // checkpoint must match in this same snapshot, including before a retry.
    if checkpoint
        && !super::checkpoint::matches_remote_target(&tx, &command_id, &params["checkpointTarget"])?
    {
        return Ok(serde_json::json!({"state":"conflict"}));
    }
    let existing: Option<TextRowTuple> = tx
        .query_row(
            "SELECT route, state, response, principal_id, request_digest \
             FROM remote_command_receipts WHERE command_id = ?",
            [&command_id],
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
        .map_err(sql_failed)?;
    let Some((stored_route, state, response_raw, stored_principal, stored_digest)) = existing
    else {
        if reviewed.is_some() {
            return Ok(serde_json::json!({"state":"conflict"}));
        }
        tx.execute(
            "INSERT INTO remote_command_receipts \
               (command_id, route, state, response, principal_id, request_digest, created_at, updated_at) \
             VALUES (?, ?, 'in_progress', NULL, ?, ?, ?, ?)",
            params![command_id, route, principal_id, request_digest, now, now],
        )
        .map_err(sql_failed)?;
        tx.commit().map_err(sql_failed)?;
        return Ok(serde_json::json!({"state": "claimed"}));
    };
    if stored_route != route {
        return Ok(serde_json::json!({"state": "conflict"}));
    }
    let bound = stored_principal.is_some();
    if bound
        && (principal_id != stored_principal
            || request_digest.is_none()
            || request_digest != stored_digest)
    {
        return Ok(serde_json::json!({"state":"conflict"}));
    }
    let legacy = !bound && principal_id.is_some();
    // Route-specific retry/replay predicates execute outside SQLite. Recheck
    // the identity, state and exact frozen response before consuming a verdict.
    // A delayed verdict can never release a newer, different receipt.
    let mut retryable = false;
    let mut replayable = false;
    if checkpoint && state == "completed" {
        let mut response = read_response(&response_raw);
        if response["outcome"] != "failed" {
            if response.get("replayed").is_some() {
                response["replayed"] = Value::Bool(true);
            }
            return Ok(serde_json::json!({"state":"completed","response":response}));
        }
        retryable = true;
    } else if state == "completed"
        && params.get("reviewCompleted").and_then(Value::as_bool) == Some(true)
    {
        use sha2::{Digest, Sha256};
        let token = hex::encode(Sha256::digest(
            serde_json::to_vec(&(
                &command_id,
                &route,
                &stored_principal,
                &stored_digest,
                &response_raw,
            ))
            .map_err(|e| failed(e.to_string()))?,
        ));
        match reviewed {
            None => {
                return Ok(
                    serde_json::json!({"state":"review","token":token,"legacy":legacy,"response":read_response(&response_raw)}),
                );
            }
            Some(previous) if previous != token => {
                return Ok(serde_json::json!({"state":"conflict"}));
            }
            Some(_) => {
                retryable = params["isCompletedResponseRetryable"] == true;
                replayable = params["isLegacyCompletedResponseReplayable"] == true;
            }
        }
    } else if reviewed.is_some() && state != "in_progress" {
        return Ok(serde_json::json!({"state":"conflict"}));
    }
    // A released legacy operation may be resumed but stays unbound. Move it
    // to in_progress in this transaction so two concurrent callers cannot win.
    if legacy && state != "retryable" && !(state == "completed" && retryable) {
        return Ok(match state.as_str() {
            "completed" if replayable => {
                serde_json::json!({"state":"completed","response":read_response(&response_raw)})
            }
            "failed" => serde_json::json!({"state":"failed"}),
            _ => serde_json::json!({"state":"uncertain","bound":false}),
        });
    }
    match state.as_str() {
        "completed" if !retryable => {
            Ok(serde_json::json!({"state":"completed","response":read_response(&response_raw)}))
        }
        "completed" | "retryable" => {
            tx.execute("UPDATE remote_command_receipts SET state='in_progress',response=NULL,updated_at=? WHERE command_id=?",
                params![now,command_id]).map_err(sql_failed)?;
            tx.commit().map_err(sql_failed)?;
            Ok(serde_json::json!({"state":"claimed"}))
        }
        "failed" => Ok(serde_json::json!({"state": "failed"})),
        "uncertain" => Ok(serde_json::json!({
            "state": "uncertain",
            "bound": stored_principal.is_some(),
        })),
        _ => Ok(serde_json::json!({"state": "in_progress"})),
    }
}

fn remote_command_id(params: &Value) -> OpResult<String> {
    req_str(params, "commandId")
}

fn op_complete_remote(conn: &Connection, params: &Value) -> OpResult<Value> {
    let command_id = remote_command_id(params)?;
    let response = params.get("response").cloned().unwrap_or(Value::Null);
    conn.execute(
        "UPDATE remote_command_receipts \
         SET state = 'completed', response = ?, updated_at = ? WHERE command_id = ?",
        params![json_string(&response), now_ms(params), command_id],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_fail_remote(conn: &Connection, params: &Value) -> OpResult<Value> {
    let command_id = remote_command_id(params)?;
    conn.execute(
        "UPDATE remote_command_receipts \
         SET state = 'failed', updated_at = ? WHERE command_id = ?",
        params![now_ms(params), command_id],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_mark_remote_uncertain(conn: &Connection, params: &Value) -> OpResult<Value> {
    let command_id = remote_command_id(params)?;
    conn.execute(
        "UPDATE remote_command_receipts \
         SET state = 'uncertain', updated_at = ? \
         WHERE command_id = ? AND state IN ('in_progress', 'uncertain')",
        params![now_ms(params), command_id],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_reset_remote(conn: &Connection, params: &Value) -> OpResult<Value> {
    let command_id = remote_command_id(params)?;
    conn.execute(
        "UPDATE remote_command_receipts \
         SET state = 'retryable', response = NULL, updated_at = ? WHERE command_id = ?",
        params![now_ms(params), command_id],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

// ── Thread fork contexts ─────────────────────────────────────────────

fn op_create_fork_context(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let version = params.get("version").and_then(Value::as_i64).unwrap_or(1);
    let content_value = req_value(params, "content")?;
    let content = match content_value {
        Value::String(text) => text.clone(),
        other => json_string(other),
    };
    conn.execute(
        "INSERT INTO thread_fork_contexts (thread_id, version, content) VALUES (?, ?, ?)",
        params![thread_id, version, content],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_ack_fork_context(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    conn.execute(
        "UPDATE thread_fork_contexts SET delivered = 1 WHERE thread_id = ?",
        [&thread_id],
    )
    .map_err(sql_failed)?;
    Ok(Value::Null)
}

// ── Thread workspace grants ──────────────────────────────────────────

/// Pair the row with its incarnation before handing a move to the desktop.
/// The archived source must still own that same workspace after every wait.
fn read_transfer_source(conn: &Connection, params: &Value) -> OpResult<Value> {
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let thread = crate::reader::lookup::thread(&tx, params)?;
    let result = if thread.is_null() {
        Value::Null
    } else {
        let (owner, _) = read_grant_owner(&tx, &req_str(params, "id")?)?;
        serde_json::json!({"thread":thread,"owner":owner})
    };
    tx.commit().map_err(sql_failed)?;
    Ok(result)
}

/// Resume checks must see the original binding, even when the public
/// thread projection hides a newer selection format.
fn read_saved_session(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "id")?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let thread = crate::reader::lookup::thread(&tx, params)?;
    if thread.is_null() {
        return Ok(Value::Null);
    }
    let (owner, revision) = read_grant_owner(&tx, &id)?;
    let (initialized,directories,config) = tx.query_row(
      "SELECT workspace_grants_initialized,additional_directories,config FROM threads WHERE id=?1",
      [&id], |row| Ok((row.get::<_,bool>(0)?,row.get::<_,String>(1)?,row.get::<_,String>(2)?)),
    ).map_err(sql_failed)?;
    let config: Value =
        serde_json::from_str(&config).map_err(|_| failed("Invalid saved session configuration"))?;
    let unsupported = config
        .get("selectionBinding")
        .is_some_and(|binding| !crate::reader::is_recognized_selection_binding(binding));
    tx.commit().map_err(sql_failed)?;
    Ok(
        serde_json::json!({"thread":thread,"owner":owner,"revision":revision,"initialized":initialized,
        "directories":directories,"unsupported":unsupported}),
    )
}

fn read_workspace_launch(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "id")?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let (owner, revision) = read_grant_owner(&tx, &id)?;
    let (initialized,unresolved,raw)=tx.query_row(
        "SELECT workspace_grants_initialized,EXISTS(SELECT 1 FROM thread_workspace_grant_operations WHERE thread_id=?1 AND state IN ('pending','dispatched','ambiguous')),additional_directories FROM threads WHERE id=?1",
        [&id],|row|Ok((row.get::<_,bool>(0)?,row.get::<_,bool>(1)?,row.get::<_,String>(2)?))).map_err(sql_failed)?;
    let thread = crate::reader::lookup::thread(&tx, params)?;
    let project =
        crate::reader::lookup::project(&tx, &serde_json::json!({"id":thread["projectId"]}))?;
    tx.commit().map_err(sql_failed)?;
    Ok(
        serde_json::json!({"owner":owner,"revision":revision,"initialized":initialized,
        "unresolved":unresolved,"thread":thread,"project":project,"directories":raw}),
    )
}

pub(super) fn read_grant_owner(conn: &Connection, thread_id: &str) -> OpResult<(String, i64)> {
    let row: Option<(String, i64, String, i64)> = conn
        .query_row(
            "SELECT t.workspace_owner_incarnation, t.workspace_grant_revision, \
             json_array(t.id, t.created_at, t.project_id, p.created_at, \
               p.location_kind, p.location_path, p.location_distro, p.location_linux_path, \
               p.location_unc_path, t.worktree_path, t.agent_kind, t.agent_instance_id, \
               t.presentation_mode, json_extract(t.config, '$.executionEnvironment'), \
               t.workspace_owner_incarnation, t.workspace_grant_revision) AS owner, \
             t.workspace_grants_initialized, t.additional_directories \
             FROM threads t JOIN projects p ON p.id = t.project_id WHERE t.id = ?",
            [thread_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()
        .map_err(sql_failed)?;
    let Some((incarnation, revision, owner, initialized)) = row else {
        return Err(failed("Workspace grant owner does not exist"));
    };
    let valid_incarnation = incarnation.len() == 32
        && incarnation
            .chars()
            .all(|ch| ch.is_ascii_hexdigit() && !ch.is_ascii_uppercase());
    if !valid_incarnation || (initialized != 0 && initialized != 1) {
        return Err(failed("Invalid workspace grant owner metadata"));
    }
    Ok((owner, revision))
}

fn assert_grant_owner(
    conn: &Connection,
    thread_id: &str,
    owner: &str,
    revision: i64,
) -> OpResult<()> {
    let (current_owner, current_revision) = read_grant_owner(conn, thread_id)?;
    if current_owner != owner || current_revision != revision {
        return Err(failed("Workspace grant owner or revision conflict"));
    }
    Ok(())
}

struct GrantOperation {
    thread_id: String,
    operation_token: String,
    expected_revision: i64,
    owner: String,
    candidate_json: String,
    state: String,
}

fn read_grant_operation(
    conn: &Connection,
    thread_id: &str,
    token: &str,
) -> OpResult<Option<GrantOperation>> {
    let found = conn.query_row(
        "SELECT thread_id, operation_token, expected_revision, owner_json, candidate_json, state \
         FROM thread_workspace_grant_operations WHERE thread_id = ? AND operation_token = ?",
        params![thread_id, token],
        |row| {
            Ok(GrantOperation {
                thread_id: row.get(0)?,
                operation_token: row.get(1)?,
                expected_revision: row.get(2)?,
                owner: row.get(3)?,
                candidate_json: row.get(4)?,
                state: row.get(5)?,
            })
        },
    )
    .ok();
    Ok(found)
}

fn grant_operation_json(operation: &GrantOperation, candidate: Value) -> Value {
    serde_json::json!({
        "threadId": operation.thread_id,
        "operationToken": operation.operation_token,
        "expectedRevision": operation.expected_revision,
        "owner": operation.owner,
        "candidate": candidate,
        "state": operation.state,
    })
}

fn require_grant_operation(
    conn: &Connection,
    thread_id: &str,
    token: &str,
) -> OpResult<GrantOperation> {
    read_grant_operation(conn, thread_id, token)?
        .ok_or_else(|| failed("Workspace grant operation token not found"))
}

fn op_begin_grant(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let token = req_str(params, "operationToken")?;
    if token.is_empty()
        || token.chars().count() > 128
        || !token
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | ':' | '-'))
    {
        return Err(failed("Invalid workspace grant operation token."));
    }
    let expected_revision = params
        .get("expectedRevision")
        .and_then(Value::as_i64)
        .ok_or_else(|| failed("params.expectedRevision must be a number"))?;
    let owner = req_str(params, "owner")?;
    if owner.is_empty() || owner.chars().count() > 32_768 {
        return Err(failed("Invalid workspace grant owner."));
    }
    let candidate = req_value(params, "candidate")?.clone();
    if !candidate.is_array() {
        return Err(failed("params.candidate must be an array."));
    }
    let candidate_json = json_string(&candidate);
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_failed)?;
    if let Some(existing) = read_grant_operation(&tx, &thread_id, &token)? {
        if existing.owner != owner
            || existing.expected_revision != expected_revision
            || existing.candidate_json != candidate_json
        {
            return Err(failed("Workspace grant operation token conflict"));
        }
        let existing_candidate: Value =
            serde_json::from_str(&existing.candidate_json).unwrap_or(Value::Array(vec![]));
        return Ok(grant_operation_json(&existing, existing_candidate));
    }
    assert_grant_owner(&tx, &thread_id, &owner, expected_revision)?;
    tx.execute(
        "INSERT INTO thread_workspace_grant_operations \
           (thread_id, operation_token, expected_revision, owner_json, candidate_json, state) \
         VALUES (?, ?, ?, ?, ?, 'pending')",
        params![thread_id, token, expected_revision, owner, candidate_json],
    )
    .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(serde_json::json!({
        "threadId": thread_id,
        "operationToken": token,
        "expectedRevision": expected_revision,
        "owner": owner,
        "candidate": candidate,
        "state": "pending",
    }))
}

fn op_mark_grant_dispatched(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let token = req_str(params, "operationToken")?;
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_failed)?;
    let operation = require_grant_operation(&tx, &thread_id, &token)?;
    if operation.state != "pending" {
        return Err(failed("Workspace grant operation is not pending"));
    }
    assert_grant_owner(
        &tx,
        &thread_id,
        &operation.owner,
        operation.expected_revision,
    )?;
    tx.execute(
        "UPDATE thread_workspace_grant_operations SET state = 'dispatched' \
         WHERE thread_id = ? AND operation_token = ? AND state = 'pending'",
        params![thread_id, token],
    )
    .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn op_commit_grants(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let token = req_str(params, "operationToken")?;
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_failed)?;
    let operation = require_grant_operation(&tx, &thread_id, &token)?;
    if operation.state != "dispatched" {
        return Err(failed("Workspace grant operation is not dispatched"));
    }
    assert_grant_owner(
        &tx,
        &thread_id,
        &operation.owner,
        operation.expected_revision,
    )?;
    let changes = tx
        .execute(
            "UPDATE threads SET additional_directories = ?, \
             workspace_grant_revision = workspace_grant_revision + 1, \
             workspace_grants_initialized = 1 \
             WHERE id = ? AND workspace_grant_revision = ?",
            params![
                operation.candidate_json,
                thread_id,
                operation.expected_revision
            ],
        )
        .map_err(sql_failed)?;
    if changes != 1 {
        return Err(failed("Workspace grant revision conflict"));
    }
    tx.execute(
        "UPDATE thread_workspace_grant_operations SET state = 'committed' \
         WHERE thread_id = ? AND operation_token = ? AND state = 'dispatched'",
        params![thread_id, token],
    )
    .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Number((operation.expected_revision + 1).into()))
}

fn op_settle_grant_failure(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let token = req_str(params, "operationToken")?;
    let state = req_str(params, "state")?;
    if state != "ambiguous" && state != "failed" {
        return Err(failed("Invalid workspace grant failure state."));
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_failed)?;
    let operation = require_grant_operation(&tx, &thread_id, &token)?;
    if operation.state == "committed"
        || operation.state == "failed"
        || (state == "ambiguous" && operation.state != "dispatched")
    {
        return Err(failed("Invalid workspace grant failure transition"));
    }
    tx.execute(
        "UPDATE thread_workspace_grant_operations SET state = ? \
         WHERE thread_id = ? AND operation_token = ? AND state = ?",
        params![state, thread_id, token, operation.state],
    )
    .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::run_database_migrations;

    fn migrated_memory_db() -> Result<Connection, String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(|e| e.to_string())?;
        conn.execute_batch(crate::base_schema::BASE_SCHEMA_DDL)
            .map_err(|e| e.to_string())?;
        run_database_migrations(&conn, 0)?;
        Ok(conn)
    }

    fn op(conn: &Connection, name: &str, params: Value) -> Result<Value, String> {
        super::super::execute_op(conn, name, &params).map_err(|e| e.message)
    }

    #[test]
    fn search_rebuild_is_atomic_and_ignores_stale_revisions() -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        conn.execute_batch(r#"
        INSERT INTO projects(id,name,location_kind,created_at) VALUES('p','project','posix','2026-01-01');
        INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at,done) VALUES('t','p','Title','test','{}','idle','none','2026-01-01','2026-01-01',1);
        INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams)
        VALUES ('t','a',1,'assistant_message','completed','{}','{"assistant_text":"first"}'),
               ('t','b',2,'assistant_message','completed','{}','{"assistant_text":"second"}');
        CREATE TRIGGER refuse_search BEFORE INSERT ON conversation_search_documents
        WHEN (SELECT count(*) FROM conversation_search_documents)>0
        BEGIN SELECT RAISE(ABORT,'index failure'); END;
        "#).map_err(|e|e.to_string())?;
        crate::migrations::sql::ensure_conversation_search_generation(&conn)?;
        let rebuild = "index_pending_conversations";
        let counts = || {
            conn.query_row("SELECT (SELECT count(*) FROM conversation_search_documents), (SELECT count(*) FROM conversation_search_pending)", [], |r| Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?))).map_err(|e|e.to_string())
        };
        let snapshot = crate::reader::pending_search_documents(&conn).map_err(|e| e.message)?;
        assert!(op(&conn, rebuild, json!({})).is_err_and(|e| e.contains("index failure")));
        assert_eq!(counts()?, (0, 2));
        conn.execute_batch(r#"DROP TRIGGER refuse_search;
        UPDATE thread_runtime_items SET streams='{"assistant_text":"replacement"}' WHERE item_id='a';"#).map_err(|e|e.to_string())?;
        apply_search_documents(&conn, snapshot).map_err(|e| e.message)?;
        assert_eq!(counts()?, (1, 1));
        op(&conn, rebuild, json!({}))?;
        assert_eq!(counts()?, (2, 0));
        let text: String = conn
            .query_row(
                "SELECT text FROM conversation_search_documents WHERE item_id='a'",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(text, "replacement");
        Ok(())
    }

    #[test]
    fn legacy_retry_has_one_winner_and_stays_unbound() -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        let id = json!({"commandId":"pre-upgrade","route":"send"});
        op(&conn, "claim_remote_command", id.clone())?;
        op(&conn, "reset_remote_command", id)?;
        let claim = json!({"commandId":"pre-upgrade","route":"send","principalId":"alice","requestDigest":"d"});
        assert_eq!(
            op(&conn, "claim_remote_command_v2", claim.clone())?["state"],
            "claimed"
        );
        assert_eq!(
            op(&conn, "claim_remote_command_v2", claim)?,
            json!({"state":"uncertain","bound":false})
        );
        Ok(())
    }

    #[test]
    fn stale_review_cannot_release_a_different_remote_receipt() -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        let mut claim = json!({"commandId":"c","route":"send","principalId":"alice","requestDigest":"d","reviewCompleted":true});
        assert_eq!(
            op(&conn, "claim_remote_command", claim.clone())?["state"],
            "claimed"
        );
        op(
            &conn,
            "complete_remote_command",
            json!({"commandId":"c","response":"retry"}),
        )?;
        let mut other = claim.clone();
        other["principalId"] = json!("bob");
        assert_eq!(
            op(&conn, "claim_remote_command", other)?,
            json!({"state":"conflict"})
        );
        let review = op(&conn, "claim_remote_command", claim.clone())?;
        assert_eq!(review["state"], "review");
        claim["reviewToken"] = review["token"].clone();
        claim["isCompletedResponseRetryable"] = json!(true);
        assert_eq!(
            op(&conn, "claim_remote_command", claim.clone())?["state"],
            "claimed"
        );
        assert_eq!(
            op(&conn, "claim_remote_command", claim.clone())?["state"],
            "in_progress"
        );
        op(
            &conn,
            "complete_remote_command",
            json!({"commandId":"c","response":"finished"}),
        )?;
        assert_eq!(
            op(&conn, "claim_remote_command", claim)?["state"],
            "conflict"
        );
        let replay = op(
            &conn,
            "claim_remote_command",
            json!({"commandId":"c","route":"send","principalId":"alice","requestDigest":"d"}),
        )?;
        assert_eq!(replay["response"], "finished");
        Ok(())
    }

    #[test]
    fn checkpoint_finish_rolls_back_or_replays_the_exact_cut() -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        conn.execute_batch("
            INSERT INTO projects(id,name,location_kind,created_at) VALUES('p','P','posix','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at,interrupted_turn)
            VALUES('t','p','T','test','{}','idle','none','2026-01-01','2026-01-01','error');
            INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state)
            VALUES ('t','cut',0,'user_message','completed'),('t','reply',1,'assistant_message','completed');
            INSERT INTO thread_completed_turns(thread_id,idx,started_at,ended_at,anchor_item_id)
            VALUES ('t',0,'2026-01-01','2026-01-02','reply');
        ").map_err(|e|e.to_string())?;
        let begin = |key: &str, item: &str| {
            op(
                &conn,
                "begin_checkpoint_revert",
                json!({"operationKey":key,"threadId":"t","checkpointItemId":item}),
            )
        };
        let finish = |item: &str| {
            op(
                &conn,
                "finish_checkpoint_revert",
                json!({"operationKey":"key","threadId":"t","itemId":item}),
            )
        };
        assert_eq!(begin("key", "missing")?["kind"], "missing");
        assert_eq!(begin("key", "cut")?["kind"], "claimed");
        assert!(begin("key", "missing").is_err());
        assert!(finish("other").is_err());
        assert!(finish("cut").is_err());
        for update in [
            json!({"providerPhase":"unknown"}),
            json!({"removedAnchors":[42]}),
        ] {
            assert!(
                op(
                    &conn,
                    "update_checkpoint_revert_phases",
                    json!({"operationKey":"key","update":update})
                )
                .is_err()
            );
        }
        op(
            &conn,
            "update_checkpoint_revert_phases",
            json!({"operationKey":"key","update":{"providerPhase":"completed","filesPhase":"completed"}}),
        )?;
        conn.execute_batch("UPDATE threads SET status='working';")
            .map_err(|e| e.to_string())?;
        assert_eq!(finish("cut")?["activeStatus"], "working");
        conn.execute_batch("UPDATE threads SET status='idle';
            CREATE TRIGGER refuse_settlement BEFORE UPDATE OF truncate_phase ON checkpoint_revert_operations
            BEGIN SELECT RAISE(ABORT,'settlement rejected'); END;").map_err(|e|e.to_string())?;
        assert!(finish("cut").is_err_and(|e| e.contains("settlement rejected")));
        assert_eq!(begin("key", "cut")?["row"]["truncatePhase"], "pending");
        conn.execute_batch("DROP TRIGGER refuse_settlement;")
            .map_err(|e| e.to_string())?;
        let cut = finish("cut")?;
        assert!(cut.get("removedCompletedTurnAnchors").is_none());
        assert_eq!(cut["truncated"], true);
        assert_eq!(cut["clearedInterruptedTurn"], true);
        assert_eq!(cut["row"]["removedAnchors"], json!(["reply"]));
        assert_eq!(cut["row"]["outcome"], "completed");
        conn.execute_batch(
            "INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state)
            VALUES('t','new',1,'assistant_message','completed');",
        )
        .map_err(|e| e.to_string())?;
        let replay = finish("cut")?;
        assert_eq!(replay["truncated"], false);
        assert_eq!(replay["row"], cut["row"]);
        assert_eq!(begin("key", "cut")?["kind"], "replay");
        assert_eq!(begin("next", "new")?["kind"], "claimed");
        conn.execute_batch("DELETE FROM thread_runtime_items WHERE item_id='new';")
            .map_err(|e| e.to_string())?;
        assert_eq!(begin("next", "new")?["kind"], "missing");
        assert_eq!(begin("next", "new")?["row"]["truncatePhase"], "noop");
        conn.execute_batch("UPDATE checkpoint_revert_operations SET removed_anchors_json='[1]' WHERE operation_key='key';")
            .map_err(|e|e.to_string())?;
        assert!(begin("key", "cut").is_err());
        assert!(finish("cut").is_err());
        Ok(())
    }

    #[test]
    fn checkpoint_plan_resumes_only_safe_effects() -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        conn.execute_batch("
            INSERT INTO projects(id,name,location_kind,created_at) VALUES('p','P','posix','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
            VALUES('t','p','T','test','{}','idle','none','2026-01-01','2026-01-01');
            INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state)
            VALUES ('t','cut',0,'user_message','completed'),('t','reply',1,'assistant_message','completed');
        ").map_err(|e|e.to_string())?;
        let begin = |key: &str, item: &str| {
            op(
                &conn,
                "begin_checkpoint_revert",
                json!({"operationKey":key,"threadId":"t","checkpointItemId":item}),
            )
        };
        let record = |key: &str, kind: &str| {
            op(
                &conn,
                "advance_checkpoint_revert",
                json!({"operationKey":key,"threadId":"t","checkpointItemId":"cut",
            "event":{"kind":kind,"anchor":{"version":1,"data":"a"}}}),
            )
        };
        assert_eq!(begin("zero", "reply")?["step"], "files");
        assert_eq!(begin("rel", "cut")?["step"], "plan");
        assert!(record("rel", "filesCompleted").is_err());
        assert!(record("rel", "providerCompleted").is_err());
        assert_eq!(record("rel", "unsupported")?["step"], "rollback");
        assert_eq!(record("rel", "rollbackRefused")?["step"], "plan");
        assert_eq!(record("rel", "unsupported")?["step"], "rollback");
        assert_eq!(begin("rel", "cut")?["step"], "files");
        assert!(record("rel", "unsupported").is_err());
        assert_eq!(begin("abs", "cut")?["step"], "plan");
        assert_eq!(record("abs", "anchored")?["step"], "restore");
        assert!(record("abs", "anchored").is_err());
        assert_eq!(record("abs", "providerFailed")?["step"], "files");
        assert_eq!(record("abs", "filesFailed")?["step"], "failed");
        assert!(record("abs", "filesCompleted").is_err());
        let resumed = begin("abs", "cut")?;
        assert_eq!(resumed["step"], "restore");
        assert_eq!(resumed["row"]["outcome"], "running");
        assert_eq!(record("abs", "providerCompleted")?["step"], "files");
        assert!(record("abs", "providerFailed").is_err());
        assert_eq!(record("abs", "filesCompleted")?["step"], "finish");
        assert_eq!(begin("abs", "cut")?["step"], "finish");
        assert!(record("abs", "filesFailed").is_err());
        Ok(())
    }

    #[test]
    fn checkpoint_remote_replay_validates_legacy_target_before_retry() -> Result<(), String> {
        use serde_json::json;
        let conn = migrated_memory_db()?;
        let command = json!({"commandId":"checkpoint-revert:key","route":"revert"});
        op(&conn, "claim_remote_command", command.clone())?;
        op(
            &conn,
            "complete_remote_command",
            json!({"commandId":command["commandId"],"response":{"outcome":"completed","replayed":false}}),
        )?;
        let replay = |key: &str, item: &str| {
            op(
                &conn,
                "claim_remote_checkpoint_revert",
                json!({"commandId":command["commandId"],"route":"revert","principalId":"user","requestDigest":"digest",
            "checkpointTarget":{"operationKey":key,"threadId":"t","checkpointItemId":item}}),
            )
        };
        assert_eq!(replay("other", "cut")?["state"], "conflict");
        assert_eq!(replay("key", "cut")?["response"]["replayed"], true);
        op(
            &conn,
            "claim_checkpoint_revert_operation",
            json!({"threadId":"t","checkpointItemId":"cut","operationKey":"key"}),
        )?;
        assert_eq!(replay("key", "other")?["state"], "conflict");
        conn.execute(
            "UPDATE remote_command_receipts SET response = ?",
            [r#"{"outcome":"failed"}"#],
        )
        .map_err(|e| e.to_string())?;
        assert_eq!(replay("key", "other")?["state"], "conflict");
        assert_eq!(replay("key", "cut")?["state"], "claimed");
        Ok(())
    }

    #[test]
    fn checkpoint_claim_and_remote_receipt_round_trip() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        conn.execute(
            "INSERT INTO projects (id, name, location_kind, location_path, created_at) \
             VALUES ('p1', 'P', 'posix', '/tmp/p1', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) \
             VALUES ('t1', 'p1', 'T', 'claude', '{}', 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state) \
             VALUES ('t1', 'i1', 0, 'user_message', 'completed'), ('t1', 'i2', 1, 'assistant_message', 'completed')",
            [],
        )
        .map_err(|e| e.to_string())?;
        let claimed = op(
            &conn,
            "claim_checkpoint_revert_operation",
            serde_json::json!({
                "operationKey": "op-1", "threadId": "t1", "checkpointItemId": "i1",
                "projectLocationJson": null, "configJson": null, "now": 1000
            }),
        )?;
        assert_eq!(claimed.get("kind").and_then(Value::as_str), Some("claimed"));
        assert_eq!(
            claimed.pointer("/row/numTurns").and_then(Value::as_i64),
            Some(1)
        );
        op(
            &conn,
            "update_checkpoint_revert_phases",
            serde_json::json!({"operationKey": "op-1", "update": {"outcome": "completed"}, "now": 2000}),
        )?;
        let replay = op(
            &conn,
            "claim_checkpoint_revert_operation",
            serde_json::json!({
                "operationKey": "op-1", "threadId": "t1", "checkpointItemId": "i1",
                "projectLocationJson": null, "configJson": null, "now": 3000
            }),
        )?;
        assert_eq!(replay.get("kind").and_then(Value::as_str), Some("replay"));
        let claim = op(
            &conn,
            "claim_remote_command",
            serde_json::json!({
                "commandId": "c1", "route": "/r", "principalId": "p",
                "requestDigest": "d", "now": 1000
            }),
        )?;
        assert_eq!(claim.get("state").and_then(Value::as_str), Some("claimed"));
        op(
            &conn,
            "complete_remote_command",
            serde_json::json!({"commandId": "c1", "response": {"ok": true}, "now": 2000}),
        )?;
        let completed = op(
            &conn,
            "claim_remote_command",
            serde_json::json!({
                "commandId": "c1", "route": "/r", "principalId": "p",
                "requestDigest": "d", "now": 3000
            }),
        )?;
        assert_eq!(
            completed.get("state").and_then(Value::as_str),
            Some("completed")
        );
        Ok(())
    }

    #[test]
    fn claim_remote_command_waits_for_concurrent_wal_writer_via_begin_immediate()
    -> Result<(), String> {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let db_path = dir.path().join("wal-busy.sqlite");
        let conn1 = crate::migrations::open_and_migrate(&db_path)?;
        conn1
            .busy_timeout(std::time::Duration::from_millis(2_000))
            .map_err(|e| e.to_string())?;

        let conn2 = Connection::open(&db_path).map_err(|e| e.to_string())?;
        conn2
            .busy_timeout(std::time::Duration::from_millis(2_000))
            .map_err(|e| e.to_string())?;
        conn2
            .execute_batch("BEGIN IMMEDIATE;")
            .map_err(|e| e.to_string())?;

        let holder = std::thread::spawn(move || -> Result<(), String> {
            std::thread::sleep(std::time::Duration::from_millis(120));
            conn2.execute_batch("COMMIT;").map_err(|e| e.to_string())
        });

        let claim = op(
            &conn1,
            "claim_remote_command",
            serde_json::json!({
                "commandId": "c-wal-contention",
                "route": "/v3/threads/t/commands",
                "principalId": "p",
                "requestDigest": "d",
                "now": 1000
            }),
        )?;
        assert_eq!(claim.get("state").and_then(Value::as_str), Some("claimed"));

        match holder.join() {
            Ok(Ok(())) => Ok(()),
            Ok(Err(err)) => Err(err),
            Err(_) => Err("holder thread panicked".to_owned()),
        }
    }
}
