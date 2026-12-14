//! WSL re-adoption journal state transitions.

use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Value, json};

use super::super::{OpResult, failed, sql_failed};

use super::is_scope_quarantined;
use super::{MAX_SAFE_INTEGER, normalized_uuid, now_ms};

/// Apply one WSL re-adoption transition inside the caller's immediate write
/// transaction. The caller commits only after this function succeeds.
pub(super) fn apply(tx: &Transaction<'_>, input: &Value) -> OpResult<Value> {
    let authority = input
        .get("authority")
        .ok_or_else(|| failed("Execution custody authority is required"))?;
    match input.get("action").and_then(Value::as_str) {
        Some("prepareWslReAdoption") => prepare(tx, authority, input),
        Some("markWslReAdoptionDispatching") => mark_dispatching(tx, authority, input),
        Some("completeWslReAdoption") => complete(tx, authority, input),
        Some("markWslReAdoptionAmbiguous") => mark_ambiguous(tx, authority, input),
        Some("rejectWslReAdoption") => reject(tx, authority, input),
        _ => Err(failed("Unsupported WSL re-adoption action")),
    }
}

fn prepare(tx: &Transaction<'_>, authority: &Value, input: &Value) -> OpResult<Value> {
    let generation = normalized_uuid(required_string(input, "executionGenerationId")?)?;
    let operation_id = normalized_uuid(required_string(input, "operationId")?)?;
    let distro = required_string(input, "distro")?;
    let daemon_instance_id = required_string(input, "daemonInstanceId")?;
    let high_water = required_safe_integer(input, "highWater", "Invalid WSL re-adoption request")?;
    let stream_generation_id = normalized_uuid(required_string(input, "streamGenerationId")?)?;
    if distro.is_empty() || daemon_instance_id.is_empty() {
        return Err(failed("Invalid WSL re-adoption request"));
    }
    let root_id = authority_uuid(authority, "rootId")?;
    let root_epoch = required_safe_integer(
        authority,
        "rootEpoch",
        "Execution custody authority is invalid",
    )?;
    let (scope_key, launch_digest, lease_id, claim_state): (
        String,
        String,
        Option<String>,
        String,
    ) = tx
        .query_row(
            "SELECT scope_key,launch_digest,lease_id,state FROM execution_claims
             WHERE execution_generation_id=?1 AND root_id=?2 AND executor_kind='wslexec-v2'
               AND wsl_distro=?3 AND desired_state='run'",
            params![generation, root_id, distro],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(sql_failed)?
        .ok_or_else(|| failed("WSL re-adoption does not match a recoverable claim"))?;
    if !["reconciling", "dispatching"].contains(&claim_state.as_str())
        || lease_id.is_none()
        || is_scope_quarantined(tx, &scope_key, None, true)?
    {
        return Err(failed("WSL re-adoption does not match a recoverable claim"));
    }
    let digest_input = json!({
        "kind":"re-adopt",
        "executorKind":"wslexec-v2",
        "rootId":root_id,
        "executionGenerationId":generation,
        "scopeKey":scope_key,
        "launchDigest":launch_digest,
        "distro":distro,
        "daemonInstanceId":daemon_instance_id,
        "highWater":high_water,
        "streamGenerationId":stream_generation_id
    });
    let digest = super::sha256_canonical(&digest_input)?;
    let now = now_ms();
    tx.execute(
        "INSERT INTO execution_operations
         (operation_id,execution_generation_id,scope_kind,scope_key,kind,request_digest,
          root_epoch,lease_id,controller_incarnation,state,created_at,updated_at)
         VALUES (?1,?2,'controlled-windows-terminal',?3,'re-adopt',?4,?5,?6,NULL,'prepared',?7,?7)",
        params![
            operation_id,
            generation,
            scope_key,
            digest,
            root_epoch,
            lease_id,
            now
        ],
    )
    .map_err(sql_failed)?;
    result(tx, &operation_id, &scope_key)
}

fn mark_dispatching(tx: &Transaction<'_>, authority: &Value, input: &Value) -> OpResult<Value> {
    let operation_id = normalized_uuid(required_string(input, "operationId")?)?;
    let entry = load_entry(tx, authority, &operation_id)?;
    if entry.kind != "re-adopt"
        || entry.operation_state != "prepared"
        || entry.executor_kind.as_deref() != Some("wslexec-v2")
        || entry.desired_state != "run"
        || !["reconciling", "dispatching"].contains(&entry.claim_state.as_str())
        || is_scope_quarantined(tx, &entry.scope_key, None, true)?
    {
        return Err(failed("WSL re-adoption cannot be dispatched"));
    }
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
         WHERE operation_id=?3",
        params![operation_seq, now_ms(), operation_id],
    )
    .map_err(sql_failed)?;
    if entry.claim_state == "dispatching" {
        tx.execute(
            "UPDATE execution_claims SET state='reconciling',desired_state='run',updated_at=?1
             WHERE execution_generation_id=?2",
            params![now_ms(), entry.generation],
        )
        .map_err(sql_failed)?;
    }
    result(tx, &operation_id, &entry.scope_key)
}

fn complete(tx: &Transaction<'_>, authority: &Value, input: &Value) -> OpResult<Value> {
    let operation_id = normalized_uuid(required_string(input, "operationId")?)?;
    let evidence = input
        .get("evidence")
        .filter(|value| value.is_object())
        .ok_or_else(|| failed("Invalid WSL re-adoption evidence"))?;
    let daemon_instance_id = required_string(evidence, "daemonInstanceId")?;
    let pid = required_safe_integer(evidence, "pid", "Invalid WSL re-adoption evidence")?;
    let high_water =
        required_safe_integer(evidence, "highWater", "Invalid WSL re-adoption evidence")?;
    let stream_generation_id = normalized_uuid(required_string(evidence, "streamGenerationId")?)?;
    let process_start = evidence
        .get("processStart")
        .map(|v| {
            v.as_str()
                .ok_or_else(|| failed("Invalid WSL process start"))
        })
        .transpose()?;
    let verdict = required_string(evidence, "verdict")?;
    if daemon_instance_id.is_empty()
        || !(1..=u32::MAX as i64).contains(&pid)
        || process_start.is_some_and(|value| {
            value.is_empty() || value.len() > 20 || !value.bytes().all(|byte| byte.is_ascii_digit())
        })
        || !["preserved", "replaced"].contains(&verdict)
    {
        return Err(failed("Invalid WSL re-adoption evidence"));
    }
    let entry = load_entry(tx, authority, &operation_id)?;
    if entry.kind != "re-adopt"
        || !["dispatching", "acknowledged", "ambiguous"].contains(&entry.operation_state.as_str())
        || entry.executor_kind.as_deref() != Some("wslexec-v2")
        || !["reconciling", "dispatching"].contains(&entry.claim_state.as_str())
        || entry.wsl_distro.is_none()
        || is_scope_quarantined(tx, &entry.scope_key, None, true)?
    {
        return Err(failed(
            "WSL re-adoption outcome does not match the dispatched claim",
        ));
    }
    let changed = tx
        .execute(
            "UPDATE execution_claims SET state='running',desired_state='run',wsl_pid=?1,
         wsl_process_start=COALESCE(?2,wsl_process_start),wsl_daemon_instance_id=?3,
         stream_generation_id=?4,output_byte_high_water=?5,updated_at=?6
         WHERE execution_generation_id=?7 AND desired_state='run'
         AND (wsl_pid IS NULL OR wsl_pid=?1)
         AND (wsl_process_start IS NULL OR ?2 IS NULL OR wsl_process_start=?2)
         AND (wsl_daemon_instance_id IS NULL OR wsl_daemon_instance_id=?3)",
            params![
                pid,
                process_start,
                daemon_instance_id,
                stream_generation_id,
                high_water,
                now_ms(),
                entry.generation
            ],
        )
        .map_err(sql_failed)?;
    if changed != 1 {
        return Err(failed("WSL re-adoption identity differs from inventory"));
    }
    set_operation(tx, &operation_id, "completed")?;
    result(tx, &operation_id, &entry.scope_key)
}

fn mark_ambiguous(tx: &Transaction<'_>, authority: &Value, input: &Value) -> OpResult<Value> {
    let operation_id = normalized_uuid(required_string(input, "operationId")?)?;
    let entry = load_entry(tx, authority, &operation_id)?;
    if entry.kind != "re-adopt"
        || !["dispatching", "acknowledged"].contains(&entry.operation_state.as_str())
        || entry.executor_kind.as_deref() != Some("wslexec-v2")
        || !["reconciling", "dispatching"].contains(&entry.claim_state.as_str())
    {
        return Err(failed("WSL re-adoption cannot become ambiguous"));
    }
    set_operation(tx, &operation_id, "ambiguous")?;
    result(tx, &operation_id, &entry.scope_key)
}

fn reject(tx: &Transaction<'_>, authority: &Value, input: &Value) -> OpResult<Value> {
    let operation_id = normalized_uuid(required_string(input, "operationId")?)?;
    let entry = load_entry(tx, authority, &operation_id)?;
    if entry.kind != "re-adopt" {
        return Err(failed("Expected re-adoption operation"));
    }
    if entry.operation_state == "rejected" {
        return result(tx, &operation_id, &entry.scope_key);
    }
    if !["prepared", "dispatching"].contains(&entry.operation_state.as_str()) {
        return Err(failed("WSL re-adoption may already have taken effect"));
    }
    set_operation(tx, &operation_id, "rejected")?;
    result(tx, &operation_id, &entry.scope_key)
}

struct Entry {
    generation: String,
    scope_key: String,
    kind: String,
    operation_state: String,
    claim_state: String,
    desired_state: String,
    executor_kind: Option<String>,
    wsl_distro: Option<String>,
}

fn load_entry(tx: &Transaction<'_>, authority: &Value, operation_id: &str) -> OpResult<Entry> {
    let root_id = authority_uuid(authority, "rootId")?;
    tx.query_row(
        "SELECT o.execution_generation_id,o.scope_key,o.kind,o.state,c.state,c.desired_state,
         c.executor_kind,c.wsl_distro FROM execution_operations o JOIN execution_claims c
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
                executor_kind: row.get(6)?,
                wsl_distro: row.get(7)?,
            })
        },
    )
    .optional()
    .map_err(sql_failed)?
    .ok_or_else(|| failed("Unknown execution operation"))
}

fn set_operation(tx: &Transaction<'_>, operation_id: &str, state: &str) -> OpResult<()> {
    tx.execute(
        "UPDATE execution_operations SET state=?1,updated_at=?2 WHERE operation_id=?3",
        params![state, now_ms(), operation_id],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn result(tx: &Transaction<'_>, operation_id: &str, scope_key: &str) -> OpResult<Value> {
    Ok(json!({
        "operationId":operation_id,
        "scopeKey":scope_key,
        "blocked":is_scope_quarantined(tx,scope_key,None,true)?
    }))
}

fn required_string<'a>(value: &'a Value, key: &str) -> OpResult<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| failed(format!("Missing {key}")))
}

fn required_safe_integer(value: &Value, key: &str, error: &str) -> OpResult<i64> {
    value
        .get(key)
        .and_then(Value::as_i64)
        .filter(|number| (0..=MAX_SAFE_INTEGER).contains(number))
        .ok_or_else(|| failed(error))
}

fn authority_uuid(authority: &Value, key: &str) -> OpResult<String> {
    normalized_uuid(required_string(authority, key)?)
}
