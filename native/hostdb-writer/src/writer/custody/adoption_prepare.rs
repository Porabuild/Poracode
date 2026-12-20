//! Durable preparation and dispatch admission for Windows executor re-adoption.
use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Value, json};

use super::super::{OpResult, failed, sql_failed};
use super::{MAX_SAFE_INTEGER, is_scope_quarantined, normalized_uuid, now_ms};

pub(super) fn apply(tx: &Transaction<'_>, input: &Value) -> OpResult<Value> {
    match input["action"].as_str() {
        Some("prepareReAdoption") => prepare(tx, input),
        Some("markReAdoptionDispatching") => mark_dispatching(tx, input),
        _ => Err(failed("Unsupported executor re-adoption action")),
    }
}

fn prepare(tx: &Transaction<'_>, input: &Value) -> OpResult<Value> {
    let operation_id = normalized_uuid(required_string(input, "operationId")?)?;
    let generation = normalized_uuid(required_string(input, "executionGenerationId")?)?;
    let executor_id = normalized_uuid(required_string(input, "executorInstanceId")?)?;
    let executor_store = normalized_uuid(required_string(input, "executorStoreId")?)?;
    let lease_id = normalized_uuid(required_string(input, "leaseId")?)?;
    let scope = required_string(input, "scopeKey")?;
    let launch_digest = required_string(input, "launchDigest")?;
    let digest = required_string(input, "digest")?;
    let controller_incarnation = input["controllerIncarnation"]
        .as_i64()
        .filter(|value| (1..=MAX_SAFE_INTEGER).contains(value))
        .ok_or_else(|| failed("Invalid controller incarnation"))?;
    let root_id = normalized_uuid(
        input["authority"]["rootId"]
            .as_str()
            .ok_or_else(|| failed("Execution custody authority is invalid"))?,
    )?;
    let root_epoch = input["authority"]["rootEpoch"]
        .as_i64()
        .filter(|value| (1..=MAX_SAFE_INTEGER).contains(value))
        .ok_or_else(|| failed("Execution custody authority is invalid"))?;
    if scope.is_empty()
        || scope.encode_utf16().count() > 200
        || scope.contains('\0')
        || launch_digest.len() != 64
        || !launch_digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        || digest.len() != 64
        || !digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(failed("Invalid re-adoption request"));
    }
    super::inventory_v6::require_open(
        tx,
        &input["authority"],
        &executor_id,
        Some(controller_incarnation),
    )?;

    let existing: Option<bool>=tx.query_row(
        "SELECT kind='re-adopt' AND execution_generation_id=?2 AND scope_key=?3 AND request_digest=?4
          AND lease_id IS ?5 AND controller_incarnation IS ?6 FROM execution_operations WHERE operation_id=?1",
        params![operation_id,generation,scope,digest,lease_id,controller_incarnation], |row|row.get(0)
    ).optional().map_err(sql_failed)?;
    if let Some(matches) = existing {
        if !matches {
            return Err(failed("Execution operation identity conflict"));
        }
        return Ok(json!({"scopeKey":scope}));
    }
    let valid:bool=tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM execution_claims c JOIN executor_instances e
         ON c.executor_instance_id=e.executor_instance_id AND c.root_id=e.root_id
         WHERE c.execution_generation_id=?1 AND c.root_id=?2 AND c.scope_key=?3 AND c.launch_digest=?4
         AND c.state='reconciling' AND c.desired_state='run' AND c.executor_instance_id=?5
         AND c.lease_id IS NOT NULL AND c.os_pid IS NOT NULL AND c.os_creation_time IS NOT NULL AND c.job_name IS NOT NULL
         AND e.executor_store_id=?6 AND e.pid IS NOT NULL AND e.process_creation_time IS NOT NULL
         AND e.pipe_endpoint IS NOT NULL AND e.control_key IS NOT NULL AND e.highest_minted_controller_incarnation=?7)",
        params![generation,root_id,scope,launch_digest,executor_id,executor_store,controller_incarnation],|row|row.get(0)
    ).map_err(sql_failed)?;
    if !valid {
        return Err(failed("Re-adoption does not match the reconciling claim"));
    }
    if is_scope_quarantined(tx, scope, None, true)? {
        return Err(failed("Execution scope has quarantined executor evidence"));
    }
    let lease_exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM execution_claims WHERE lease_id=?1)
             OR EXISTS(SELECT 1 FROM execution_operations WHERE lease_id=?1)",
            [&lease_id],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    if lease_exists {
        return Err(failed("Re-adoption lease is not fresh"));
    }
    let pending: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM execution_operations WHERE execution_generation_id=?1
             AND kind='re-adopt' AND state IN ('prepared','dispatching','acknowledged','ambiguous'))",
            [&generation],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    if pending {
        return Err(failed("Re-adoption already requires reconciliation"));
    }
    let now = now_ms();
    tx.execute(
        "INSERT INTO execution_operations
         (operation_id,execution_generation_id,scope_kind,scope_key,kind,request_digest,
          root_epoch,lease_id,controller_incarnation,state,created_at,updated_at)
         VALUES (?1,?2,'controlled-windows-terminal',?3,'re-adopt',?4,?5,?6,?7,'prepared',?8,?8)",
        params![
            operation_id,
            generation,
            scope,
            digest,
            root_epoch,
            lease_id,
            controller_incarnation,
            now
        ],
    )
    .map_err(sql_failed)?;
    Ok(json!({"scopeKey":scope}))
}

fn mark_dispatching(tx: &Transaction<'_>, input: &Value) -> OpResult<Value> {
    let operation_id = normalized_uuid(required_string(input, "operationId")?)?;
    let current_executor = normalized_uuid(
        input["currentExecutorInstanceId"]
            .as_str()
            .ok_or_else(|| failed("Re-adoption cannot be dispatched"))?,
    )?;
    let authority = &input["authority"];
    let root_id = normalized_uuid(
        authority["rootId"]
            .as_str()
            .ok_or_else(|| failed("Re-adoption cannot be dispatched"))?,
    )?;
    let root_epoch = authority["rootEpoch"]
        .as_i64()
        .filter(|value| (1..=MAX_SAFE_INTEGER).contains(value))
        .ok_or_else(|| failed("Re-adoption cannot be dispatched"))?;
    let opened_epoch = input["currentExecutorOpenedEpoch"].as_i64();
    let opened_incarnation = input["currentExecutorOpenedIncarnation"].as_i64();
    let inventory_required = input["currentExecutorInventoryRequired"]
        .as_bool()
        .unwrap_or(true);
    let scope:String=tx.query_row(
        "SELECT c.scope_key FROM execution_operations o JOIN execution_claims c
          ON o.execution_generation_id=c.execution_generation_id AND o.scope_key=c.scope_key
         JOIN executor_instances e ON c.executor_instance_id=e.executor_instance_id AND c.root_id=e.root_id
         WHERE o.operation_id=?1 AND o.kind='re-adopt' AND o.state='prepared' AND o.root_epoch=?2
          AND c.root_id=?3 AND c.state='reconciling' AND c.desired_state='run' AND c.executor_instance_id=?4
          AND e.pipe_endpoint IS NOT NULL AND e.control_key IS NOT NULL
          AND e.highest_minted_controller_incarnation=o.controller_incarnation AND o.controller_incarnation=?5",
        params![operation_id,root_epoch,root_id,current_executor,opened_incarnation],|row|row.get(0)
    ).optional().map_err(sql_failed)?.ok_or_else(||failed("Re-adoption cannot be dispatched"))?;
    if opened_epoch != Some(root_epoch)
        || inventory_required
        || is_scope_quarantined(tx, &scope, None, true)?
    {
        return Err(failed("Re-adoption cannot be dispatched"));
    }
    super::inventory_v6::require_open(tx, authority, &current_executor, opened_incarnation)?;
    let current: i64 = tx
        .query_row(
            "SELECT highest_assigned FROM execution_sequence WHERE id=1",
            [],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    let operation_seq = current
        .checked_add(1)
        .filter(|value| *value <= MAX_SAFE_INTEGER)
        .ok_or_else(|| failed("Execution operation sequence exhausted"))?;
    tx.execute(
        "UPDATE execution_sequence SET highest_assigned=?1 WHERE id=1",
        [operation_seq],
    )
    .map_err(sql_failed)?;
    tx.execute(
        "UPDATE execution_operations SET operation_seq=?1,state='dispatching',updated_at=?2
         WHERE operation_id=?3 AND state='prepared'",
        params![operation_seq, now_ms(), operation_id],
    )
    .map_err(sql_failed)?;
    Ok(json!({"scopeKey":scope,"operationSeq":operation_seq}))
}

fn required_string<'a>(input: &'a Value, key: &str) -> OpResult<&'a str> {
    input
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| failed(format!("Missing {key}")))
}
