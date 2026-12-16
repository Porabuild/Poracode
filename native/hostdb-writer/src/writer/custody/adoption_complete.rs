//! Completion and ambiguity resolution for executor-backed re-adoption.

use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Value, json};

use super::{
    MAX_SAFE_INTEGER, OpResult, failed, is_scope_quarantined, normalized_uuid, now_ms, sql_failed,
};

pub(super) fn apply(tx: &Transaction<'_>, input: &Value) -> OpResult<Value> {
    let action = input
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| failed("Unsupported re-adoption completion action"))?;
    let operation_id = normalized_uuid(required_string(input, "operationId")?)?;
    match action {
        "completeReAdoption" => settle(tx, input, &operation_id, false),
        "markReAdoptionAmbiguous" => mark_ambiguous(tx, input, &operation_id),
        "resolveAmbiguousReAdoption" => settle(tx, input, &operation_id, true),
        _ => Err(failed("Unsupported re-adoption completion action")),
    }
}

fn mark_ambiguous(tx: &Transaction<'_>, input: &Value, operation_id: &str) -> OpResult<Value> {
    let entry = load_entry(tx, input, operation_id)?;
    if entry.kind != "re-adopt" {
        return Err(failed("Expected re-adoption operation"));
    }
    if entry.operation_state == "ambiguous" {
        return Ok(json!({"scopeKey":entry.scope_key}));
    }
    if !["dispatching", "acknowledged"].contains(&entry.operation_state.as_str())
        || entry.claim_state != "reconciling"
    {
        return Err(failed("Re-adoption cannot become ambiguous"));
    }
    set_operation(tx, operation_id, "ambiguous")?;
    Ok(json!({"scopeKey":entry.scope_key}))
}

// Reconciliation may cross an epoch. It records whether the lease rotated,
// without treating a historical receipt as a live session attachment.
fn settle(
    tx: &Transaction<'_>,
    input: &Value,
    operation_id: &str,
    recovering: bool,
) -> OpResult<Value> {
    let evidence = object_field(input, "evidence")?;
    let executor_id = normalized_uuid(required_string(evidence, "executorInstanceId")?)?;
    let binding = executor_binding(tx, input, &executor_id)?;
    let entry = load_entry(tx, input, operation_id)?;
    if entry.kind != "re-adopt" {
        return Err(failed("Expected re-adoption operation"));
    }
    if !recovering && entry.operation_state == "completed" {
        return Ok(json!({"scopeKey":entry.scope_key,"running":entry.claim_state=="running"}));
    }
    let authority = object_field(input, "authority")?;
    let root_id = authority_uuid(authority, "rootId")?;
    let authority_instance = authority_uuid(authority, "authorityInstanceId")?;
    let root_epoch = required_epoch(authority, "rootEpoch")?;
    let evidence_root = normalized_uuid(required_string(evidence, "rootId")?)?;
    let evidence_authority = normalized_uuid(required_string(evidence, "authorityInstanceId")?)?;
    let evidence_epoch = required_epoch(evidence, "rootEpoch")?;
    let evidence_store = normalized_uuid(required_string(evidence, "executorStoreId")?)?;
    let evidence_generation = normalized_uuid(required_string(evidence, "executionGenerationId")?)?;
    let evidence_lease = normalized_uuid(required_string(evidence, "leaseId")?)?;
    let controller_incarnation = required_positive_safe_integer(evidence, "controllerIncarnation")?;
    let pid = required_positive_pid(evidence, "pid")?;
    let creation_ticks = required_string(evidence, "creationTicks")?;
    let job_name = required_string(evidence, "jobName")?;
    let operation_seq = required_positive_safe_integer(evidence, "operationSeq")?;
    let executor_confirmed =
        evidence.get("executorConfirmed").and_then(Value::as_bool) == Some(true);
    let rotation_applied = if recovering {
        evidence["rotationApplied"].as_bool().ok_or_else(|| {
            failed("Re-adoption reconciliation does not match the dispatched claim")
        })?
    } else {
        true
    };
    let eligible = if recovering {
        entry.operation_state == "ambiguous"
            && (entry.claim_state == "reconciling"
                || (entry.claim_state == "retiring" && entry.desired_state == "retire"))
    } else {
        matches!(
            entry.operation_state.as_str(),
            "dispatching" | "acknowledged" | "ambiguous"
        ) && entry.claim_state == "reconciling"
            && entry.desired_state == "run"
            && evidence["wasOrphaned"] == true
            && evidence["leaseUnexpiredAtCommit"] == true
            && entry.controller_incarnation == Some(controller_incarnation)
            && entry.operation_root_epoch == Some(root_epoch)
    };
    if !eligible
        || is_scope_quarantined(tx, &entry.scope_key, None, true)?
        || !executor_confirmed
        || evidence_root != root_id
        || evidence_epoch != root_epoch
        || evidence_authority != authority_instance
        || input_uuid(input, "currentExecutorInstanceId")?.as_deref() != Some(executor_id.as_str())
        || entry.executor_instance_id.as_deref() != Some(executor_id.as_str())
        || binding.as_ref().is_none_or(|binding| {
            binding.store_id != evidence_store || binding.incarnation != controller_incarnation
        })
        || input_epoch(input, "currentExecutorOpenedEpoch")? != Some(root_epoch)
        || input_epoch(input, "currentExecutorOpenedIncarnation")? != Some(controller_incarnation)
        || input_bool(input, "currentExecutorInventoryRequired")?
        || entry.operation_seq != Some(operation_seq)
        || entry.lease_id.as_deref() != Some(evidence_lease.as_str())
        || entry.generation != evidence_generation
        || entry.pid != Some(pid)
        || entry.creation_ticks.as_deref() != Some(creation_ticks)
        || entry.job_name.as_deref() != Some(job_name)
    {
        return Err(failed(if recovering {
            "Re-adoption reconciliation does not match the dispatched claim"
        } else {
            "Re-adoption outcome does not match the dispatched claim"
        }));
    }
    if rotation_applied {
        let now = now_ms();
        tx.execute(
            "UPDATE execution_claims SET lease_id=?1,updated_at=?2,state=CASE WHEN ?4 THEN state ELSE 'running' END WHERE execution_generation_id=?3",
            params![entry.lease_id, now, entry.generation,recovering],
        )
        .map_err(sql_failed)?;
        tx.execute(
            "UPDATE executor_instances SET highest_admitted_operation_seq=MAX(highest_admitted_operation_seq,?1),
             updated_at=?2 WHERE executor_instance_id=?3",
            params![operation_seq, now, executor_id],
        )
        .map_err(sql_failed)?;
    }
    set_operation(
        tx,
        operation_id,
        if rotation_applied {
            "completed"
        } else {
            "failed"
        },
    )?;
    Ok(json!({"scopeKey":entry.scope_key,"running":!recovering}))
}

struct Entry {
    generation: String,
    scope_key: String,
    kind: String,
    operation_state: String,
    claim_state: String,
    desired_state: String,
    executor_instance_id: Option<String>,
    pid: Option<i64>,
    creation_ticks: Option<String>,
    job_name: Option<String>,
    lease_id: Option<String>,
    controller_incarnation: Option<i64>,
    operation_root_epoch: Option<i64>,
    operation_seq: Option<i64>,
}

struct Binding {
    store_id: String,
    incarnation: i64,
}

fn load_entry(tx: &Transaction<'_>, input: &Value, operation_id: &str) -> OpResult<Entry> {
    let root_id = authority_uuid(object_field(input, "authority")?, "rootId")?;
    tx.query_row(
        "SELECT o.execution_generation_id,o.scope_key,o.kind,o.state,c.state,c.desired_state,
         c.executor_instance_id,c.os_pid,c.os_creation_time,c.job_name,o.lease_id,
         o.controller_incarnation,o.root_epoch,o.operation_seq
         FROM execution_operations o JOIN execution_claims c
           ON c.execution_generation_id=o.execution_generation_id AND c.root_id=?2
         WHERE o.operation_id=?1",
        params![operation_id, root_id],
        |row| {
            Ok(Entry {
                generation: row.get(0)?,
                scope_key: row.get(1)?,
                kind: row.get(2)?,
                operation_state: row.get(3)?,
                claim_state: row.get(4)?,
                desired_state: row.get(5)?,
                executor_instance_id: row.get(6)?,
                pid: row.get(7)?,
                creation_ticks: row.get(8)?,
                job_name: row.get(9)?,
                lease_id: row.get(10)?,
                controller_incarnation: row.get(11)?,
                operation_root_epoch: row.get(12)?,
                operation_seq: row.get(13)?,
            })
        },
    )
    .optional()
    .map_err(sql_failed)?
    .ok_or_else(|| failed("Unknown execution operation"))
}

fn executor_binding(
    tx: &Transaction<'_>,
    input: &Value,
    executor_id: &str,
) -> OpResult<Option<Binding>> {
    let root_id = authority_uuid(object_field(input, "authority")?, "rootId")?;
    tx.query_row(
        "SELECT executor_store_id,highest_minted_controller_incarnation FROM executor_instances
         WHERE executor_instance_id=?1 AND root_id=?2 AND pipe_endpoint IS NOT NULL AND control_key IS NOT NULL",
        params![executor_id, root_id],
        |row| {
            Ok(Binding {
                store_id: row.get(0)?,
                incarnation: row.get(1)?,
            })
        },
    )
    .optional()
    .map_err(sql_failed)
}

fn set_operation(tx: &Transaction<'_>, operation_id: &str, state: &str) -> OpResult<()> {
    tx.execute(
        "UPDATE execution_operations SET state=?1,updated_at=?2 WHERE operation_id=?3",
        params![state, now_ms(), operation_id],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn required_string<'a>(value: &'a Value, key: &str) -> OpResult<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| failed(format!("Missing {key}")))
}

fn object_field<'a>(value: &'a Value, key: &str) -> OpResult<&'a Value> {
    value
        .get(key)
        .filter(|value| value.is_object())
        .ok_or_else(|| failed(format!("Missing {key}")))
}

fn authority_uuid(authority: &Value, key: &str) -> OpResult<String> {
    normalized_uuid(required_string(authority, key)?)
}

fn input_uuid(input: &Value, key: &str) -> OpResult<Option<String>> {
    input
        .get(key)
        .filter(|value| !value.is_null())
        .map(|value| {
            value
                .as_str()
                .ok_or_else(|| failed("Re-adoption outcome does not match the dispatched claim"))
                .and_then(normalized_uuid)
        })
        .transpose()
}

fn required_epoch(value: &Value, key: &str) -> OpResult<i64> {
    value
        .get(key)
        .and_then(Value::as_i64)
        .filter(|value| (0..=MAX_SAFE_INTEGER).contains(value))
        .ok_or_else(|| failed("Re-adoption outcome does not match the dispatched claim"))
}

fn input_epoch(input: &Value, key: &str) -> OpResult<Option<i64>> {
    input
        .get(key)
        .filter(|value| !value.is_null())
        .map(|value| {
            value
                .as_i64()
                .filter(|number| (0..=MAX_SAFE_INTEGER).contains(number))
                .ok_or_else(|| failed("Re-adoption outcome does not match the dispatched claim"))
        })
        .transpose()
}

fn input_bool(input: &Value, key: &str) -> OpResult<bool> {
    input
        .get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| failed("Re-adoption outcome does not match the dispatched claim"))
}

fn required_positive_safe_integer(value: &Value, key: &str) -> OpResult<i64> {
    value
        .get(key)
        .and_then(Value::as_i64)
        .filter(|number| (1..=MAX_SAFE_INTEGER).contains(number))
        .ok_or_else(|| failed("Re-adoption outcome does not match the dispatched claim"))
}

fn required_positive_pid(value: &Value, key: &str) -> OpResult<i64> {
    value
        .get(key)
        .and_then(Value::as_i64)
        .filter(|number| (1..=i64::from(u32::MAX)).contains(number))
        .ok_or_else(|| failed("Re-adoption outcome does not match the dispatched claim"))
}
