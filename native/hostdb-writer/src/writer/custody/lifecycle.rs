//! Launch outcomes and owner loss. Read and update the exact generation under
//! the same authority fence so an old exit cannot affect a successor.
use super::{OpResult, expected_job_name, failed, normalized_uuid, now_ms, retirement, sql_failed};
use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Value, json};

struct Launch {
    generation: String,
    scope: String,
    operation: String,
    state: String,
    desired: String,
}

pub(super) fn apply(tx: &Transaction<'_>, input: &Value) -> OpResult<Value> {
    let id = normalized_uuid(input["operationId"].as_str().unwrap_or_default())?;
    let claim = tx
        .query_row(
            "SELECT c.execution_generation_id,c.scope_key,o.state,c.state,c.desired_state
         FROM execution_operations o JOIN execution_claims c USING(execution_generation_id)
         WHERE o.operation_id=?1 AND o.kind='launch' AND c.root_id=?2 AND c.scope_key=o.scope_key",
            params![id, input["authority"]["rootId"].as_str()],
            |r| {
                Ok(Launch {
                    generation: r.get(0)?,
                    scope: r.get(1)?,
                    operation: r.get(2)?,
                    state: r.get(3)?,
                    desired: r.get(4)?,
                })
            },
        )
        .optional()
        .map_err(sql_failed)?
        .ok_or_else(|| failed("Unknown execution launch"))?;
    let now = now_ms();
    let mut next_operation = None;
    let mut next_state = None;
    let dispatching = matches!(claim.operation.as_str(), "dispatching" | "acknowledged");
    let mut changed = false;
    match input["action"].as_str() {
        Some("recordExecutionIdentity") => {
            record_identity(tx, &id, input, now)?;
            changed = true;
        }
        Some("completeLaunch" | "markLaunchAmbiguous") => {
            // A cancellation or an early process exit may have won since the
            // supervisor replied. Neither can be reversed by a late reply.
            if dispatching && claim.state == "dispatching" && claim.desired == "run" {
                if input["action"] == "completeLaunch" {
                    next_operation = Some("completed");
                    next_state = Some("running");
                } else {
                    next_operation = Some("ambiguous");
                    next_state = Some("reconciling");
                }
            }
        }
        Some("observeScopeExit") => {
            if input["scopeKey"] != claim.scope {
                return Err(failed("Exit scope does not match launch"));
            }
            if claim.state == "running" {
                next_state = Some("exit_observed");
            } else if claim.state == "dispatching" && dispatching {
                next_operation = Some("ambiguous");
                next_state = Some("reconciling");
            }
        }
        Some("markOwnerLost") => {
            if dispatching {
                next_operation = Some("ambiguous");
            }
            changed=tx.execute(
                "UPDATE execution_operations SET state=CASE WHEN state='prepared' THEN 'rejected' ELSE 'ambiguous' END,updated_at=?1
                 WHERE execution_generation_id=?2 AND ((kind='re-adopt' AND state IN ('prepared','dispatching','acknowledged'))
                 OR (kind='retire' AND operation_id=?3 AND state IN ('dispatching','acknowledged')))",
                params![now,claim.generation,retirement::retirement_id(&id)]
            ).map_err(sql_failed)?>0;
            if matches!(
                claim.state.as_str(),
                "dispatching" | "running" | "exit_observed" | "retiring"
            ) {
                next_state = Some("reconciling");
            }
        }
        _ => return Err(failed("Invalid execution lifecycle operation")),
    }
    if let Some(state) = next_operation {
        tx.execute(
            "UPDATE execution_operations SET state=?1,updated_at=?2 WHERE operation_id=?3",
            params![state, now, id],
        )
        .map_err(sql_failed)?;
        changed = true;
    }
    if let Some(state) = next_state {
        tx.execute(
            "UPDATE execution_claims SET state=?1,updated_at=?2 WHERE execution_generation_id=?3",
            params![state, now, claim.generation],
        )
        .map_err(sql_failed)?;
        changed = true;
    }
    Ok(json!({"scopeKey":claim.scope,"changed":changed,"retired":claim.state=="retired"}))
}

fn record_identity(tx: &Transaction<'_>, id: &str, input: &Value, now: i64) -> OpResult<()> {
    let instance = normalized_uuid(input["executorInstanceId"].as_str().unwrap_or_default())?;
    let lease = normalized_uuid(input["leaseId"].as_str().unwrap_or_default())?;
    let pid = input["pid"]
        .as_i64()
        .filter(|n| (1..=i64::from(u32::MAX)).contains(n))
        .ok_or_else(|| failed("Invalid execution process identity"))?;
    let ticks = input["creationTicks"]
        .as_str()
        .filter(|s| {
            (1..=20).contains(&s.len())
                && !s.starts_with('0')
                && s.bytes().all(|b| b.is_ascii_digit())
        })
        .ok_or_else(|| failed("Invalid execution process identity"))?;
    let job = input["jobName"]
        .as_str()
        .ok_or_else(|| failed("Invalid execution process identity"))?;
    let root = input["authority"]["rootId"].as_str().unwrap_or_default();
    if input["currentExecutorInstanceId"] != instance
        || !expected_job_name(root, id, job, Some(pid))
    {
        return Err(failed(
            "Execution identity does not match the dispatched claim",
        ));
    }
    let seq: i64 = tx
        .query_row(
            "SELECT operation_seq FROM execution_operations WHERE operation_id=?1
        AND execution_generation_id=?1 AND operation_seq IS NOT NULL",
            [id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_failed)?
        .ok_or_else(|| failed("Missing execution dispatch sequence"))?;
    let changed=tx.execute("UPDATE execution_claims SET os_pid=?1,os_creation_time=?2,job_name=?3,updated_at=?4
      WHERE execution_generation_id=?5 AND executor_instance_id=?6 AND lease_id=?7 AND state NOT IN ('prepared','retired')
      AND (os_pid IS NULL OR os_pid=?1) AND (os_creation_time IS NULL OR os_creation_time=?2) AND (job_name IS NULL OR job_name=?3)",
      params![pid,ticks,job,now,id,instance,lease]).map_err(sql_failed)?;
    if changed != 1 {
        return Err(failed("Execution process identity conflict"));
    }
    let updated=tx.execute("UPDATE executor_instances SET highest_admitted_operation_seq=MAX(highest_admitted_operation_seq,?1),updated_at=?2
      WHERE executor_instance_id=?3 AND root_id=?4 AND authority_instance_id=?5",
      params![seq,now,instance,root,input["authority"]["authorityInstanceId"].as_str()]).map_err(sql_failed)?;
    if updated != 1 {
        return Err(failed("Execution identity has no exact executor binding"));
    }
    Ok(())
}
