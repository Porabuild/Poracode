//! Exact launch retirement evidence reads.

use rusqlite::{OptionalExtension, Transaction};
use serde_json::{Value, json};

use super::{
    EXECUTOR_RETIREMENT_OUTCOME, INVENTORY_NOT_ADMITTED_OUTCOME, INVENTORY_RETIREMENT_OUTCOME,
    LEGACY_UNVERIFIED_PREDISPATCH, NOT_ADMITTED_OUTCOME, NOT_ATTEMPTED_OUTCOME, OpResult,
    WSL_INVENTORY_RETIREMENT_OUTCOME, is_scope_quarantined, normalized_uuid, retirement,
    sql_failed,
};

/// Hold the same snapshot for process identity and any pending lease rotation.
pub(super) fn recovery_claim(tx: &Transaction<'_>, params: &Value) -> OpResult<Value> {
    let generation = normalized_uuid(params["executionGenerationId"].as_str().unwrap_or_default())?;
    tx.query_row("SELECT c.state,c.desired_state,c.executor_instance_id,c.scope_key,c.os_pid,c.os_creation_time,
        c.job_name,c.lease_id,c.launch_digest,o.operation_id,o.operation_seq,o.lease_id
        FROM execution_claims c LEFT JOIN execution_operations o ON o.operation_id=(
            SELECT operation_id FROM execution_operations WHERE execution_generation_id=c.execution_generation_id
            AND kind='re-adopt' AND state='ambiguous' ORDER BY operation_seq DESC LIMIT 1)
        WHERE c.execution_generation_id=?1", [generation], |row|{
        let ambiguous = row.get::<_,Option<String>>(9)?.map(|id| -> rusqlite::Result<Value> {
            Ok(json!({"operationId":id,"operationSeq":row.get::<_,Option<i64>>(10)?,"leaseId":row.get::<_,Option<String>>(11)?}))
        }).transpose()?;
        Ok(json!({
          "state":row.get::<_,String>(0)?,"desiredState":row.get::<_,String>(1)?,
          "executorInstanceId":row.get::<_,Option<String>>(2)?,"scopeKey":row.get::<_,String>(3)?,
          "pid":row.get::<_,Option<i64>>(4)?,"creationTicks":row.get::<_,Option<String>>(5)?,
          "jobName":row.get::<_,Option<String>>(6)?,"leaseId":row.get::<_,Option<String>>(7)?,
          "launchDigest":row.get::<_,String>(8)?,"ambiguous":ambiguous
        }))
    }).optional().map(|row|row.unwrap_or(Value::Null)).map_err(sql_failed)
}

pub(super) fn executor_witness(tx: &Transaction<'_>) -> OpResult<Value> {
    tx.query_row(
        "SELECT executor_store_id, highest_admitted_operation_seq FROM executor_instances
        ORDER BY highest_admitted_operation_seq DESC, rowid DESC LIMIT 1",
        [],
        |row| {
            Ok(json!({
                "executorStoreId": row.get::<_,String>(0)?,
                "highestAdmittedOperationSeq": row.get::<_,i64>(1)?,
            }))
        },
    )
    .optional()
    .map(|value| value.unwrap_or(Value::Null))
    .map_err(sql_failed)
}

/// Read one launch operation and its exact generation evidence under the
/// caller's authority-fenced transaction.
pub(super) fn launch_evidence(tx: &Transaction<'_>, params: &Value) -> OpResult<Value> {
    let operation_id = normalized_uuid(params["operationId"].as_str().unwrap_or_default())?;
    let operation = tx
        .query_row(
            "SELECT o.scope_kind,o.scope_key,o.kind,o.execution_generation_id,o.state,o.outcome,
                    o.operation_seq,c.scope_kind,c.scope_key,c.state,c.desired_state,c.executor_kind,
                    c.executor_instance_id,c.root_epoch,c.lease_id
             FROM execution_operations o
             LEFT JOIN execution_claims c ON c.execution_generation_id=o.execution_generation_id
             WHERE o.operation_id=?1",
            [&operation_id],
            |row| {
                Ok(OperationEvidence {
                    scope_kind: row.get(0)?,
                    scope_key: row.get(1)?,
                    kind: row.get(2)?,
                    generation: row.get(3)?,
                    state: row.get(4)?,
                    outcome: row.get(5)?,
                    operation_seq: row.get(6)?,
                    claim_scope_kind: row.get(7)?,
                    claim_scope_key: row.get(8)?,
                    claim_state: row.get(9)?,
                    desired_state: row.get(10)?,
                    executor_kind: row.get(11)?,
                    executor_instance_id: row.get(12)?,
                    claim_root_epoch: row.get(13)?,
                    claim_lease_id: row.get(14)?,
                })
            },
        )
        .optional()
        .map_err(sql_failed)?;
    let Some(operation) = operation else {
        return Ok(Value::Null);
    };

    let quarantined = operation
        .claim_scope_key
        .as_deref()
        .map(|scope| is_scope_quarantined(tx, scope, None, true))
        .transpose()?
        .unwrap_or(false);
    let exact_retirement = has_exact_retirement_evidence(tx, &operation_id, &operation)?;
    let outcome = if !exact_retirement {
        Value::Null
    } else if operation.state == "rejected" {
        json!(
            if operation.outcome.as_deref() == Some(NOT_ATTEMPTED_OUTCOME) {
                "not-attempted"
            } else {
                "not-admitted"
            }
        )
    } else {
        json!("retired")
    };

    let highest = if operation.claim_state.as_deref() == Some("retired") {
        executor_witness(tx)?["highestAdmittedOperationSeq"]
            .as_i64()
            .unwrap_or_default()
    } else {
        0
    };
    let sequence_witnessed = operation.operation_seq.is_some_and(|seq| highest >= seq);
    Ok(json!({
        "state":operation.state,
        "executorInstanceId":operation.executor_instance_id,
        "sequenceWitnessed":sequence_witnessed,
        "scopeKind": operation.scope_kind,
        "scopeKey": operation.scope_key,
        "kind": operation.kind,
        "executionGenerationId": operation.generation,
        "operationSeq": operation.operation_seq,
        "claimScopeKind": operation.claim_scope_kind,
        "claimScopeKey": operation.claim_scope_key,
        "claimState": operation.claim_state,
        "desiredState": operation.desired_state,
        "leaseId": operation.claim_lease_id,
        "quarantined": quarantined,
        "outcome": outcome,
    }))
}

struct OperationEvidence {
    scope_kind: String,
    scope_key: String,
    kind: String,
    generation: String,
    state: String,
    outcome: Option<String>,
    operation_seq: Option<i64>,
    claim_scope_kind: Option<String>,
    claim_scope_key: Option<String>,
    claim_state: Option<String>,
    desired_state: Option<String>,
    executor_kind: Option<String>,
    executor_instance_id: Option<String>,
    claim_root_epoch: Option<i64>,
    claim_lease_id: Option<String>,
}

fn has_exact_retirement_evidence(
    tx: &Transaction<'_>,
    operation_id: &str,
    operation: &OperationEvidence,
) -> OpResult<bool> {
    if operation.kind != "launch"
        || operation.claim_state.as_deref() != Some("retired")
        || operation.desired_state.as_deref() != Some("retire")
    {
        return Ok(false);
    }
    if operation.executor_kind.as_deref() == Some("wslexec-v2") {
        return Ok(operation.state == "completed"
            && operation.outcome.as_deref() == Some(WSL_INVENTORY_RETIREMENT_OUTCOME));
    }
    if operation.state == "rejected"
        && operation.operation_seq.is_none()
        && operation.executor_instance_id.is_none()
    {
        return Ok(operation.outcome.as_deref() != Some(LEGACY_UNVERIFIED_PREDISPATCH));
    }
    if operation.executor_instance_id.is_some()
        && (operation.operation_seq.is_none()
            || operation.claim_lease_id.is_none()
            || operation.claim_root_epoch.is_none())
    {
        return Ok(false);
    }

    let retirement_id = retirement::retirement_id(operation_id);
    let retirement: Option<(String, Option<String>)> = tx
        .query_row(
            "SELECT state,outcome FROM execution_operations WHERE operation_id=?1",
            [&retirement_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(sql_failed)?;
    let retirement_completed = retirement
        .as_ref()
        .is_some_and(|(state, _)| state == "completed");
    let retirement_outcome = retirement
        .as_ref()
        .and_then(|(_, outcome)| outcome.as_deref());

    Ok((operation.state == "rejected"
        && operation.executor_instance_id.is_some()
        && (((matches!(
            operation.outcome.as_deref(),
            Some(NOT_ADMITTED_OUTCOME | NOT_ATTEMPTED_OUTCOME)
        )) && retirement_completed)
            || operation.outcome.as_deref() == Some(INVENTORY_NOT_ADMITTED_OUTCOME)))
        || (operation.state == "completed"
            && operation.executor_instance_id.is_some()
            && operation.outcome.as_deref() == Some(INVENTORY_RETIREMENT_OUTCOME))
        || (operation.state != "rejected"
            && retirement_completed
            && retirement_outcome
                == Some(if operation.executor_instance_id.is_none() {
                    super::RETIREMENT_OUTCOME
                } else {
                    EXECUTOR_RETIREMENT_OUTCOME
                })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::{Connection, params};
    use serde_json::json;
    use uuid::Uuid;

    fn open_journal()
    -> Result<(tempfile::TempDir, Connection, Value, String), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("execution-custody.sqlite");
        let owner = Connection::open(dir.path().join("state.sqlite"))?;
        let request = json!({
            "path": path,
            "ownerGeneration": Uuid::new_v4().to_string(),
            "writerGeneration": Uuid::new_v4().to_string(),
        });
        let authority = super::super::open(&owner, &request).map_err(|error| error.message)?;
        Ok((dir, owner, authority, path.to_string_lossy().into_owned()))
    }

    fn insert_retired_launch(
        path: &str,
        authority: &Value,
        operation_id: &str,
        generation: &str,
        launch_outcome: &str,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let db = Connection::open(path)?;
        db.execute(
            "INSERT INTO execution_claims
             (execution_generation_id,root_id,scope_kind,scope_key,launch_digest,launch_schema_version,
              root_epoch,state,desired_state,created_at,updated_at)
             VALUES(?1,?2,'controlled-windows-terminal','scope-test',?3,1,?4,'retired','retire',1,1)",
            params![
                generation,
                authority["rootId"].as_str(),
                "a".repeat(64),
                authority["rootEpoch"].as_i64()
            ],
        )?;
        db.execute(
            "INSERT INTO execution_operations
             (operation_id,execution_generation_id,scope_kind,scope_key,kind,request_digest,
              root_epoch,state,outcome,created_at,updated_at)
             VALUES(?1,?2,'controlled-windows-terminal','scope-test','launch',?3,?4,'rejected',?5,1,1)",
            params![
                operation_id,
                generation,
                "b".repeat(64),
                authority["rootEpoch"].as_i64(),
                launch_outcome
            ],
        )?;
        Ok(())
    }

    fn read_evidence(
        owner: &Connection,
        path: &str,
        authority: &Value,
        operation_id: &str,
    ) -> Result<Value, Box<dyn std::error::Error>> {
        super::super::read(
            owner,
            &json!({
                "path": path,
                "authority": authority,
                "query": "launchEvidence",
                "operationId": operation_id,
            }),
        )
        .map_err(|error| error.message.into())
    }

    #[test]
    fn returns_null_for_missing_operation_and_exact_not_admitted_evidence()
    -> Result<(), Box<dyn std::error::Error>> {
        let (_dir, owner, authority, path) = open_journal()?;
        let missing = Uuid::new_v4().to_string();
        assert!(read_evidence(&owner, &path, &authority, &missing)?.is_null());

        let operation = Uuid::new_v4().to_string();
        let generation = Uuid::new_v4().to_string();
        insert_retired_launch(
            &path,
            &authority,
            &operation,
            &generation,
            NOT_ADMITTED_OUTCOME,
        )?;
        let result = read_evidence(&owner, &path, &authority, &operation)?;
        assert_eq!(result["scopeKey"], "scope-test");
        assert_eq!(result["scopeKind"], "controlled-windows-terminal");
        assert_eq!(result["kind"], "launch");
        assert_eq!(result["executionGenerationId"], generation);
        assert_eq!(result["claimScopeKey"], "scope-test");
        assert_eq!(result["claimScopeKind"], "controlled-windows-terminal");
        assert_eq!(result["claimState"], "retired");
        assert_eq!(result["desiredState"], "retire");
        assert!(result["operationSeq"].is_null());
        assert!(result["leaseId"].is_null());
        assert_eq!(result["quarantined"], false);
        assert_eq!(result["outcome"], "not-admitted");
        Ok(())
    }

    #[test]
    fn legacy_unverified_retirement_is_reported_as_quarantined_without_outcome()
    -> Result<(), Box<dyn std::error::Error>> {
        let (_dir, owner, authority, path) = open_journal()?;
        let operation = Uuid::new_v4().to_string();
        let generation = Uuid::new_v4().to_string();
        insert_retired_launch(
            &path,
            &authority,
            &operation,
            &generation,
            LEGACY_UNVERIFIED_PREDISPATCH,
        )?;
        let result = read_evidence(&owner, &path, &authority, &operation)?;
        assert_eq!(result["outcome"], Value::Null);
        assert_eq!(result["quarantined"], true);
        Ok(())
    }
}
