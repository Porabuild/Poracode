//! Controlled execution retirement state machine.

use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{
    OpResult, RETIREMENT_OUTCOME, failed, is_scope_quarantined, normalized_uuid, now_ms, sql_failed,
};

/// Apply one retirement operation using the caller's immediate,
/// authority-fenced transaction.
pub(super) fn apply(tx: &Transaction<'_>, input: &Value) -> OpResult<Value> {
    let launch_id = normalized_uuid(input["operationId"].as_str().unwrap_or_default())?;
    let operation_id = retirement_id(&launch_id);
    match input["action"].as_str() {
        Some("dispatchRetirement") => prepare(tx, &launch_id, &operation_id),
        Some("markRetirementAmbiguous") => mark_ambiguous(tx, &operation_id),
        Some("completeRetirement") => {
            let proof = input
                .get("proof")
                .ok_or_else(|| failed("Retirement proof is required"))?;
            if !super::has_retirement_proof(proof) {
                return Err(failed("Retirement proof is required"));
            }
            let result = complete(tx, &launch_id)?;
            tx.execute(
                "UPDATE execution_operations SET outcome=?1 WHERE operation_id=?2",
                params![RETIREMENT_OUTCOME, operation_id],
            )
            .map_err(sql_failed)?;
            Ok(result)
        }
        _ => Err(failed("Unsupported execution retirement action")),
    }
}

/// Complete retirement after the executor has supplied a validated retirement
/// outcome. This is deliberately transaction-local so executor evidence and
/// claim/launch state changes can commit atomically.
pub(super) fn complete(tx: &Transaction<'_>, launch_id: &str) -> OpResult<Value> {
    let launch_id = normalized_uuid(launch_id)?;
    let operation_id = retirement_id(&launch_id);
    let entry = load_entry(tx, &operation_id)?;
    let launch = load_entry(tx, &launch_id)?;
    if entry.kind != "retire"
        || launch.kind != "launch"
        || entry.generation != launch.generation
        || entry.scope_key != launch.scope_key
    {
        return Err(failed("Expected retirement operation"));
    }
    if is_scope_quarantined(tx, &entry.scope_key, None, true)? {
        return Err(failed("Execution scope has quarantined executor evidence"));
    }
    if entry.operation_state == "completed" {
        return result(&entry, &operation_id, false);
    }
    if !["dispatching", "acknowledged", "ambiguous"].contains(&entry.operation_state.as_str())
        || !["retiring", "reconciling"].contains(&entry.claim_state.as_str())
    {
        return Err(failed("Retirement cannot be completed"));
    }
    set_operation(tx, &operation_id, "completed")?;
    set_claim(tx, &entry.generation, "retired", "retire")?;
    if launch.operation_state == "prepared" {
        set_operation(tx, &launch_id, "rejected")?;
    } else if ["dispatching", "acknowledged"].contains(&launch.operation_state.as_str()) {
        set_operation(tx, &launch_id, "ambiguous")?;
    }
    let completed = load_entry(tx, &operation_id)?;
    result(&completed, &operation_id, false)
}

/// Stable UUID for the retirement operation belonging to a launch operation.
pub(super) fn retirement_id(launch_id: &str) -> String {
    let digest = Sha256::digest(format!("execution-custody:v1:retire:{launch_id}").as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    uuid::Uuid::from_bytes(bytes).to_string()
}

fn prepare(tx: &Transaction<'_>, launch_id: &str, operation_id: &str) -> OpResult<Value> {
    let launch = load_entry(tx, launch_id)?;
    if launch.kind != "launch" {
        return Err(failed("Expected launch operation"));
    }
    if let Some(existing) = load_entry_optional(tx, operation_id)? {
        if existing.kind != "retire" || existing.generation != launch.generation {
            return Err(failed("Retirement operation identity conflict"));
        }
        if existing.operation_state != "prepared"
            || existing.claim_state != "retiring"
            || existing.desired_state != "retire"
        {
            return Err(failed("Retirement cannot be dispatched again"));
        }
        set_operation(tx, operation_id, "dispatching")?;
        return result(&existing, operation_id, false);
    }
    if ["retired", "unresolved"].contains(&launch.claim_state.as_str()) {
        return Err(failed("Execution cannot be retired automatically"));
    }
    let was_reconciling = launch.claim_state == "reconciling";
    let digest_input = json!({
        "kind":"retire",
        "launchId":launch_id,
        "executionGenerationId":launch.generation,
        "scopeKey":launch.scope_key
    });
    let digest = super::sha256_canonical(&digest_input)?;
    let now = now_ms();
    tx.execute(
        "UPDATE execution_operations SET state=CASE WHEN state='prepared' THEN 'rejected' ELSE 'ambiguous' END,
         updated_at=?1 WHERE execution_generation_id=?2 AND kind='re-adopt'
           AND state IN ('prepared','dispatching','acknowledged')",
        params![now, launch.generation],
    )
    .map_err(sql_failed)?;
    tx.execute(
        "INSERT INTO execution_operations
         (operation_id,execution_generation_id,scope_kind,scope_key,kind,request_digest,state,created_at,updated_at)
         VALUES (?1,?2,'controlled-windows-terminal',?3,'retire',?4,'dispatching',?5,?5)",
        params![operation_id, launch.generation, launch.scope_key, digest, now],
    )
    .map_err(sql_failed)?;
    set_claim(tx, &launch.generation, "retiring", "retire")?;
    result(&launch, operation_id, was_reconciling)
}

fn mark_ambiguous(tx: &Transaction<'_>, operation_id: &str) -> OpResult<Value> {
    let entry = load_entry(tx, operation_id)?;
    if entry.kind != "retire" {
        return Err(failed("Expected retirement operation"));
    }
    if entry.operation_state == "ambiguous" {
        return result(&entry, operation_id, false);
    }
    if !["dispatching", "acknowledged"].contains(&entry.operation_state.as_str())
        || entry.claim_state != "retiring"
    {
        return Err(failed("Retirement cannot become ambiguous"));
    }
    set_operation(tx, operation_id, "ambiguous")?;
    set_claim(tx, &entry.generation, "reconciling", "retire")?;
    result(&load_entry(tx, operation_id)?, operation_id, false)
}

struct Entry {
    generation: String,
    scope_key: String,
    kind: String,
    operation_state: String,
    claim_state: String,
    desired_state: String,
}

fn load_entry(tx: &Transaction<'_>, operation_id: &str) -> OpResult<Entry> {
    load_entry_optional(tx, operation_id)?.ok_or_else(|| failed("Unknown execution operation"))
}

fn load_entry_optional(tx: &Transaction<'_>, operation_id: &str) -> OpResult<Option<Entry>> {
    tx.query_row(
        "SELECT o.execution_generation_id,o.scope_key,o.kind,o.state,c.state,c.desired_state
         FROM execution_operations o JOIN execution_claims c
           ON c.execution_generation_id=o.execution_generation_id
         JOIN execution_authority a ON a.id=1 AND a.root_id=c.root_id WHERE o.operation_id=?1 AND o.scope_key=c.scope_key",
        [operation_id],
        |row| {
            Ok(Entry {
                generation: row.get(0)?,
                scope_key: row.get(1)?,
                kind: row.get(2)?,
                operation_state: row.get(3)?,
                claim_state: row.get(4)?,
                desired_state: row.get(5)?,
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

fn set_claim(
    tx: &Transaction<'_>,
    generation: &str,
    state: &str,
    desired_state: &str,
) -> OpResult<()> {
    tx.execute(
        "UPDATE execution_claims SET state=?1,desired_state=?2,updated_at=?3
         WHERE execution_generation_id=?4",
        params![state, desired_state, now_ms(), generation],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn result(entry: &Entry, operation_id: &str, was_reconciling: bool) -> OpResult<Value> {
    let mut result = json!({
        "operationId":operation_id,
        "scopeKey":entry.scope_key,
        "retired":entry.claim_state=="retired"
    });
    if was_reconciling {
        result["wasReconciling"] = json!(true);
    }
    Ok(result)
}
