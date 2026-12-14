//! Authenticated executor outcomes and contradictions for controlled launches.
use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Value, json};

use super::super::{OpResult, failed, sql_failed};
use super::{MAX_SAFE_INTEGER, normalized_uuid, now_ms};

use super::{
    EXECUTOR_RETIREMENT_OUTCOME as EXECUTOR_RETIREMENT,
    INVENTORY_NOT_ADMITTED_OUTCOME as INVENTORY_NOT_ADMITTED,
    INVENTORY_RETIREMENT_OUTCOME as INVENTORY_RETIREMENT, NOT_ADMITTED_OUTCOME as NOT_ADMITTED,
    NOT_ATTEMPTED_OUTCOME as NOT_ATTEMPTED,
};

struct Launch {
    operation_id: String,
    generation: String,
    scope_key: String,
    operation_seq: i64,
    state: String,
    outcome: Option<String>,
    retired: bool,
    executor_instance_id: String,
    pid: Option<i64>,
    creation_ticks: Option<String>,
    job_name: Option<String>,
}

pub(super) fn apply(tx: &Transaction<'_>, input: &Value) -> OpResult<Value> {
    let operation_id = normalized_uuid(
        input["operationId"]
            .as_str()
            .ok_or_else(|| failed("Execution operation ID is required"))?,
    )?;
    match input["action"].as_str() {
        Some("recordExecutorNotAdmitted") => record_no_admission(tx, input, &operation_id, false),
        Some("recordSupervisorNotAttempted") => record_no_admission(tx, input, &operation_id, true),
        Some("completeExecutorRetirement") => {
            complete_executor_retirement(tx, input, &operation_id)
        }
        Some("recordExecutorOutcomeContradiction") => {
            record_outcome_contradiction(tx, input, &operation_id)
        }
        _ => Err(failed("Unsupported execution custody outcome action")),
    }
}

fn exact_executor_launch(
    tx: &Transaction<'_>,
    input: &Value,
    operation_id: &str,
    identity: &Value,
) -> OpResult<Launch> {
    let executor_id = normalized_uuid(
        identity["executorInstanceId"]
            .as_str()
            .ok_or_else(|| failed("Executor outcome identity is invalid"))?,
    )?;
    let lease_id = normalized_uuid(
        identity["leaseId"]
            .as_str()
            .ok_or_else(|| failed("Executor outcome identity is invalid"))?,
    )?;
    let sequence = identity["operationSeq"]
        .as_i64()
        .filter(|value| (1..=MAX_SAFE_INTEGER).contains(value))
        .ok_or_else(|| failed("Executor outcome identity is invalid"))?;
    let current_id = normalized_uuid(
        input["currentExecutorInstanceId"]
            .as_str()
            .ok_or_else(|| failed("Executor outcome identity is invalid"))?,
    )?;
    if current_id != executor_id {
        return Err(failed(
            "Executor outcome identity does not match the dispatched claim",
        ));
    }

    // Bind the outcome to the current executor and lease, including after
    // re-adoption where the original launch epoch can predate this controller.
    let authority = &input["authority"];
    let epoch = authority["rootEpoch"].as_i64();
    if input["currentExecutorOpenedEpoch"].as_i64() != epoch {
        return Err(failed(
            "Executor outcome identity does not match the dispatched claim",
        ));
    }
    tx.query_row("SELECT o.execution_generation_id,o.scope_key,o.state,o.outcome,
         c.os_pid,c.os_creation_time,c.job_name,c.state='retired' AND c.desired_state='retire'
         FROM execution_operations o JOIN execution_claims c USING(execution_generation_id)
         JOIN executor_instances i ON i.executor_instance_id=c.executor_instance_id AND i.root_id=c.root_id
         WHERE o.kind='launch' AND o.operation_id=?1 AND o.operation_seq=?2
         AND c.executor_instance_id=?3 AND c.lease_id=?4 AND c.root_id=?5 AND c.root_epoch IS NOT NULL
         AND i.authority_instance_id=?6 AND i.highest_accepted_epoch=?7
         AND (i.control_key IS NULL OR i.highest_minted_controller_incarnation=?8)",
        params![operation_id,sequence,executor_id,lease_id,authority["rootId"].as_str(),authority["authorityInstanceId"].as_str(),epoch,
        input["currentExecutorOpenedIncarnation"].as_i64()],|row|Ok(Launch{
            operation_id:operation_id.into(),generation:row.get(0)?,scope_key:row.get(1)?,
            operation_seq:sequence,state:row.get(2)?,outcome:row.get(3)?,executor_instance_id:executor_id.clone(),
            pid:row.get(4)?,creation_ticks:row.get(5)?,job_name:row.get(6)?,retired:row.get(7)?,
        })).optional().map_err(sql_failed)?.ok_or_else(||failed("Executor outcome identity does not match the dispatched claim"))
}

fn record_no_admission(
    tx: &Transaction<'_>,
    input: &Value,
    operation_id: &str,
    supervisor: bool,
) -> OpResult<Value> {
    let evidence = &input["evidence"];
    if evidence["launchEffectsFenced"] != true {
        return Err(failed("Launch effects must be fenced"));
    }
    let launch = exact_executor_launch(tx, input, operation_id, evidence)?;
    if !matches!(
        launch.state.as_str(),
        "dispatching" | "acknowledged" | "ambiguous" | "rejected"
    ) || launch.pid.is_some()
        || launch.creation_ticks.is_some()
        || launch.job_name.is_some()
    {
        return Err(failed(if supervisor {
            "Supervisor no-attempt evidence conflicts with the launch"
        } else {
            "Executor no-admission evidence conflicts with the launch"
        }));
    }
    let expected = if supervisor {
        NOT_ATTEMPTED
    } else {
        NOT_ADMITTED
    };
    if launch.state == "rejected" && !has_exact_executor_outcome(tx, &launch, expected)? {
        return Err(failed(if supervisor {
            "Supervisor no-attempt evidence conflicts with the launch"
        } else {
            "Executor no-admission evidence conflicts with the launch"
        }));
    }
    let retirement = super::retirement::complete(tx, operation_id)?;
    tx.execute(
        "UPDATE execution_operations SET state='rejected',outcome=?1,updated_at=?2
         WHERE operation_id=?3 AND kind='launch'",
        params![expected, now_ms(), launch.operation_id],
    )
    .map_err(sql_failed)?;
    if !supervisor {
        update_executor_witness(tx, &launch)?;
    }
    Ok(retirement)
}

fn complete_executor_retirement(
    tx: &Transaction<'_>,
    input: &Value,
    operation_id: &str,
) -> OpResult<Value> {
    let proof = &input["evidence"];
    if !super::has_retirement_proof(proof) {
        return Err(failed("Retirement proof is required"));
    }
    let launch = exact_executor_launch(tx, input, operation_id, proof)?;
    if !matches!(
        launch.state.as_str(),
        "dispatching" | "acknowledged" | "ambiguous" | "completed"
    ) {
        return Err(failed(
            "Executor retirement evidence conflicts with the launch",
        ));
    }
    let retirement = super::retirement::complete(tx, operation_id)?;
    tx.execute(
        "UPDATE execution_operations SET outcome=?1,updated_at=?2 WHERE operation_id=?3",
        params![
            EXECUTOR_RETIREMENT,
            now_ms(),
            retirement["operationId"].as_str()
        ],
    )
    .map_err(sql_failed)?;
    update_executor_witness(tx, &launch)?;
    tx.execute(
        "UPDATE execution_operations SET state='completed',updated_at=?1 WHERE operation_id=?2 AND kind='launch'",
        params![now_ms(), launch.operation_id],
    )
    .map_err(sql_failed)?;
    Ok(retirement)
}

fn record_outcome_contradiction(
    tx: &Transaction<'_>,
    input: &Value,
    operation_id: &str,
) -> OpResult<Value> {
    let identity = &input["identity"];
    let launch = exact_executor_launch(tx, input, operation_id, identity)?;
    let reported = input["reported"]
        .as_str()
        .filter(|value| {
            matches!(
                *value,
                "started" | "retired" | "not-admitted" | "not-attempted"
            )
        })
        .ok_or_else(|| failed("Executor outcome is not a proven contradiction"))?;
    let expected = if launch.state == "rejected" {
        if launch.outcome.as_deref() == Some(NOT_ATTEMPTED) {
            "not-attempted"
        } else {
            "not-admitted"
        }
    } else {
        "retired"
    };
    if !has_exact_retirement_evidence(tx, &launch)?
        || reported == expected
        || (reported == "started" && expected == "retired")
    {
        return Err(failed("Executor outcome is not a proven contradiction"));
    }
    let evidence = json!({
        "operationId": launch.operation_id,
        "identity": identity,
        "reported": reported,
        "evidence": input["evidence"]
    });
    super::record_contradiction(
        tx,
        &launch.executor_instance_id,
        "Executor outcome contradicts a proven retirement",
        &evidence,
        &[(launch.scope_key.clone(), launch.generation)],
    )?;
    Ok(json!({"scopeKey":launch.scope_key,"retired":false}))
}

fn has_exact_executor_outcome(
    tx: &Transaction<'_>,
    launch: &Launch,
    outcome: &str,
) -> OpResult<bool> {
    if launch.state != "rejected" || !has_exact_retirement_evidence(tx, launch)? {
        return Ok(false);
    }
    Ok(launch.outcome.as_deref() == Some(outcome))
}

fn has_exact_retirement_evidence(tx: &Transaction<'_>, launch: &Launch) -> OpResult<bool> {
    if !launch.retired {
        return Ok(false);
    }
    let id = super::retirement::retirement_id(&launch.operation_id);
    let proof:Option<Option<String>>=tx.query_row("SELECT outcome FROM execution_operations
       WHERE operation_id=?1 AND execution_generation_id=?2 AND kind='retire' AND state='completed'",
       params![id,launch.generation],|row|row.get(0)).optional().map_err(sql_failed)?;
    let outcome = launch.outcome.as_deref();
    Ok(match launch.state.as_str() {
        "rejected" => {
            outcome == Some(INVENTORY_NOT_ADMITTED)
                || (matches!(outcome, Some(NOT_ADMITTED | NOT_ATTEMPTED)) && proof.is_some())
        }
        "completed" if outcome == Some(INVENTORY_RETIREMENT) => true,
        _ => proof.flatten().as_deref() == Some(EXECUTOR_RETIREMENT),
    })
}

fn update_executor_witness(tx: &Transaction<'_>, launch: &Launch) -> OpResult<()> {
    // exact_executor_launch verified the unique instance in this transaction.
    let updated=tx.execute("UPDATE executor_instances SET highest_admitted_operation_seq=MAX(highest_admitted_operation_seq,?1),
        updated_at=?2 WHERE executor_instance_id=?3",params![launch.operation_seq,now_ms(),launch.executor_instance_id]).map_err(sql_failed)?;
    if updated != 1 {
        return Err(failed("Executor outcome has no exact executor binding"));
    }
    Ok(())
}
