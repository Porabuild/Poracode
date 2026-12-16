//! Exact journal records for supervisor decisions that require durable history.
use super::{OpResult, failed, normalized_uuid, sql_failed};
use rusqlite::{OptionalExtension, Transaction};
use serde_json::{Value, json};

pub(super) fn read(tx: &Transaction<'_>, params: &Value) -> OpResult<Value> {
    let id = |field: &str| normalized_uuid(params[field].as_str().unwrap_or_default());
    let record = match params["query"].as_str() {
        Some("operation") => tx.query_row(
            "SELECT operation_id, execution_generation_id, scope_kind, scope_key, kind, request_digest,
                root_epoch, operation_seq, lease_id, controller_incarnation, state
             FROM execution_operations WHERE operation_id=?1",
            [id("operationId")?],
            |row| Ok(json!({
                "operationId": row.get::<_, String>(0)?,
                "executionGenerationId": row.get::<_, String>(1)?,
                "scopeKind": row.get::<_, String>(2)?,
                "scopeKey": row.get::<_, String>(3)?,
                "kind": row.get::<_, String>(4)?,
                "requestDigest": row.get::<_, String>(5)?,
                "rootEpoch": row.get::<_, Option<i64>>(6)?,
                "operationSeq": row.get::<_, Option<i64>>(7)?,
                "leaseId": row.get::<_, Option<String>>(8)?,
                "controllerIncarnation": row.get::<_, Option<i64>>(9)?,
                "state": row.get::<_, String>(10)?
            })),
        ),
        Some("claim" | "scopeClaim") => {
            let (condition,key) = if params["query"] == "claim" {
                ("execution_generation_id=?1",id("executionGenerationId")?)
            } else {
                ("scope_kind='controlled-windows-terminal' AND scope_key=?1 AND state<>'retired'",
                  params["scopeKey"].as_str().ok_or_else(||failed("Missing execution scope"))?.to_owned())
            };
            let sql = format!("SELECT execution_generation_id, root_id, scope_kind, scope_key, launch_digest, root_epoch,
              lease_id, executor_instance_id, os_pid, os_creation_time, job_name, executor_kind, wsl_distro, wsl_pid,
              wsl_process_start, wsl_daemon_instance_id, stream_generation_id, output_byte_high_water, state, desired_state
              FROM execution_claims WHERE {condition}");
            tx.query_row(&sql, [key], |row| Ok(json!({
                "executionGenerationId": row.get::<_, String>(0)?,
                "rootId": row.get::<_, String>(1)?,
                "scopeKind": row.get::<_, String>(2)?,
                "scopeKey": row.get::<_, String>(3)?,
                "launchDigest": row.get::<_, String>(4)?,
                "rootEpoch": row.get::<_, Option<i64>>(5)?,
                "leaseId": row.get::<_, Option<String>>(6)?,
                "executorInstanceId": row.get::<_, Option<String>>(7)?,
                "pid": row.get::<_, Option<i64>>(8)?,
                "creationTicks": row.get::<_, Option<String>>(9)?,
                "jobName": row.get::<_, Option<String>>(10)?,
                "executorKind": row.get::<_, Option<String>>(11)?,
                "wslDistro": row.get::<_, Option<String>>(12)?,
                "wslPid": row.get::<_, Option<i64>>(13)?,
                "wslProcessStart": row.get::<_, Option<String>>(14)?,
                "wslDaemonInstanceId": row.get::<_, Option<String>>(15)?,
                "streamGenerationId": row.get::<_, Option<String>>(16)?,
                "outputByteHighWater": row.get::<_, i64>(17)?,
                "state": row.get::<_, String>(18)?,
                "desiredState": row.get::<_, String>(19)?
            })))
        }
        _ => return Err(failed("Unknown execution record")),
    };
    Ok(record
        .optional()
        .map_err(sql_failed)?
        .unwrap_or(Value::Null))
}
