//! Authenticated executor instance and epoch bookkeeping.

use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Value, json};

use super::{
    MAX_SAFE_INTEGER, OpResult, failed, normalized_uuid, now_ms, record_contradiction, sql_failed,
};

pub(super) fn apply(tx: &Transaction<'_>, input: &Value) -> OpResult<Value> {
    let authority = input
        .get("authority")
        .ok_or_else(|| failed("Execution custody authority is required"))?;
    match input.get("action").and_then(Value::as_str) {
        Some("recordExecutorInstance") => record_instance(tx, authority, input),
        Some("confirmExecutorEpochOpened") => confirm_epoch(tx, authority, input),
        Some("recordExecutorBarrierIdentityContradiction") => {
            record_barrier_contradiction(tx, authority, input)
        }
        _ => Err(failed("Unsupported executor instance action")),
    }
}

fn record_instance(tx: &Transaction<'_>, authority: &Value, input: &Value) -> OpResult<Value> {
    let authority_root = authority_uuid(authority, "rootId")?;
    let root_id = normalized_uuid(required_string(input, "rootId")?)?;
    if root_id != authority_root {
        return Err(failed("Executor root identity mismatch"));
    }
    let authority_instance = authority_uuid(authority, "authorityInstanceId")?;
    let root_epoch = required_epoch(authority, "rootEpoch")?;
    let executor_id = normalized_uuid(required_string(input, "executorInstanceId")?)?;
    let store_id = normalized_uuid(required_string(input, "executorStoreId")?)?;
    let boot_id = normalized_uuid(required_string(input, "bootId")?)?;
    let highest = required_epoch(input, "highestAcceptedEpoch")?;
    let witness = required_epoch(input, "highestAdmittedOperationSeq")?;
    let pid = input
        .get("pid")
        .and_then(Value::as_i64)
        .filter(|pid| (1..=i64::from(u32::MAX)).contains(pid))
        .ok_or_else(|| failed("Invalid executor PID"))?;
    let creation_ticks = match input.get("creationTicks") {
        None | Some(Value::Null) => None,
        Some(Value::String(value))
            if (1..=20).contains(&value.len())
                && value
                    .as_bytes()
                    .first()
                    .is_some_and(|byte| *byte != b'0' && byte.is_ascii_digit())
                && value.bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            Some(value.as_str())
        }
        _ => return Err(failed("Invalid executor creation time")),
    };
    let current_executor = input
        .get("currentExecutorInstanceId")
        .and_then(Value::as_str)
        .map(normalized_uuid)
        .transpose()?;

    let maximum: Option<i64> = tx
        .query_row(
            "SELECT MAX(highest_accepted_epoch) FROM executor_instances",
            [],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    let previous: (Option<String>, Option<i64>) = tx
        .query_row(
            "SELECT executor_store_id,MAX(highest_admitted_operation_seq) FROM executor_instances",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(sql_failed)?;
    struct Registered {
        root: String,
        authority: String,
        pid: i64,
        boot: String,
        store: String,
        ticks: Option<String>,
        provisioned: bool,
    }
    let existing = tx
        .query_row(
            "SELECT root_id,authority_instance_id,pid,boot_id,executor_store_id,
             process_creation_time,control_key IS NOT NULL
             FROM executor_instances WHERE executor_instance_id=?1",
            [&executor_id],
            |row| {
                Ok(Registered {
                    root: row.get(0)?,
                    authority: row.get(1)?,
                    pid: row.get(2)?,
                    boot: row.get(3)?,
                    store: row.get(4)?,
                    ticks: row.get(5)?,
                    provisioned: row.get(6)?,
                })
            },
        )
        .optional()
        .map_err(sql_failed)?;

    let mut reason = None;
    if current_executor
        .as_deref()
        .is_some_and(|current| current != executor_id)
    {
        reason = Some("Executor instance is already bound to this authority");
    } else if highest < maximum.unwrap_or(0) {
        reason = Some("Executor high-water rolled back");
    } else if previous
        .0
        .as_deref()
        .is_some_and(|previous_store| previous_store != store_id)
        || witness < previous.1.unwrap_or(0)
    {
        reason = Some("Executor store witness is missing or rolled back");
    } else if existing.is_some_and(|old| {
        old.root != authority_root
            || (old.authority != authority_instance
                && (!old.provisioned
                    || old.ticks.is_none()
                    || old.ticks.as_deref() != creation_ticks))
            || old.pid != pid
            || old.boot != boot_id
            || old.store != store_id
            || (old.ticks.is_some() && old.ticks.as_deref() != creation_ticks)
    }) {
        reason = Some("Executor instance identity conflict");
    }

    if let Some(reason) = reason {
        let prior_instance: Option<String> = tx
            .query_row(
                "SELECT executor_instance_id FROM executor_instances
                 ORDER BY updated_at DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_failed)?;
        if let Some(prior_instance) = prior_instance {
            let evidence = json!({
                "phase":"service-ready",
                "rootId":root_id,
                "executorInstanceId":executor_id,
                "executorStoreId":store_id,
                "highestAcceptedEpoch":highest,
                "highestAdmittedOperationSeq":witness,
                "pid":pid,
                "bootId":boot_id
            });
            record_contradiction(tx, &prior_instance, reason, &evidence, &[])?;
        }
        return Ok(json!({"contradiction":reason}));
    }

    let provision: Option<(String, String, i64)> = tx
        .query_row(
            "SELECT pipe_endpoint,control_key,highest_minted_controller_incarnation
             FROM executor_provisions WHERE executor_instance_id=?1 AND root_id=?2",
            params![executor_id, authority_root],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(sql_failed)?;
    let now = now_ms();
    tx.execute(
        "INSERT INTO executor_instances
         (executor_instance_id,root_id,authority_instance_id,root_epoch,highest_accepted_epoch,
          executor_store_id,highest_admitted_operation_seq,pid,boot_id,created_at,updated_at,
          pipe_endpoint,control_key,highest_minted_controller_incarnation,process_creation_time)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?10,?11,?12,?13,?14)
         ON CONFLICT(executor_instance_id) DO UPDATE SET
          root_epoch=excluded.root_epoch,authority_instance_id=excluded.authority_instance_id,
          highest_accepted_epoch=excluded.highest_accepted_epoch,
          highest_admitted_operation_seq=excluded.highest_admitted_operation_seq,
          updated_at=excluded.updated_at,
          process_creation_time=COALESCE(executor_instances.process_creation_time,excluded.process_creation_time)",
        params![
            executor_id,
            authority_root,
            authority_instance,
            root_epoch,
            highest,
            store_id,
            witness,
            pid,
            boot_id,
            now,
            provision.as_ref().map(|item| item.0.as_str()),
            provision.as_ref().map(|item| item.1.as_str()),
            provision.as_ref().map_or(0, |item| item.2),
            creation_ticks
        ],
    )
    .map_err(sql_failed)?;
    if provision.is_some() {
        tx.execute(
            "DELETE FROM executor_provisions WHERE executor_instance_id=?1",
            [&executor_id],
        )
        .map_err(sql_failed)?;
    }
    tx.execute(
        "INSERT INTO executor_instance_events
         (executor_instance_id,root_epoch,authority_instance_id,highest_accepted_epoch,
          executor_store_id,highest_admitted_operation_seq,created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7)",
        params![
            executor_id,
            root_epoch,
            authority_instance,
            highest,
            store_id,
            witness,
            now
        ],
    )
    .map_err(sql_failed)?;
    tx.execute(
        "UPDATE execution_sequence SET highest_assigned=MAX(highest_assigned,?1) WHERE id=1",
        [witness],
    )
    .map_err(sql_failed)?;
    Ok(json!({}))
}

fn confirm_epoch(tx: &Transaction<'_>, authority: &Value, input: &Value) -> OpResult<Value> {
    let root_id = authority_uuid(authority, "rootId")?;
    let authority_instance = authority_uuid(authority, "authorityInstanceId")?;
    let root_epoch = required_epoch(authority, "rootEpoch")?;
    let input_root = normalized_uuid(required_string(input, "rootId")?)?;
    let input_authority = normalized_uuid(required_string(input, "authorityInstanceId")?)?;
    let input_epoch = required_epoch(input, "rootEpoch")?;
    let executor_id = normalized_uuid(required_string(input, "executorInstanceId")?)?;
    let current_executor = input
        .get("currentExecutorInstanceId")
        .and_then(Value::as_str)
        .map(normalized_uuid)
        .transpose()?;
    if input_root != root_id
        || input_epoch != root_epoch
        || input_authority != authority_instance
        || current_executor.as_deref() != Some(executor_id.as_str())
    {
        return Err(failed(
            "Executor epoch acknowledgement does not match the current authority",
        ));
    }

    if let Some(value) = input.get("controllerIncarnation") {
        let incarnation = value
            .as_i64()
            .filter(|value| (1..=MAX_SAFE_INTEGER).contains(value))
            .ok_or_else(|| failed("Executor incarnation acknowledgement is stale"))?;
        let binding: Option<i64> = tx
            .query_row(
                "SELECT highest_minted_controller_incarnation FROM executor_instances
                 WHERE executor_instance_id=?1 AND root_id=?2 AND pipe_endpoint IS NOT NULL
                   AND control_key IS NOT NULL
                 UNION ALL
                 SELECT highest_minted_controller_incarnation FROM executor_provisions
                 WHERE executor_instance_id=?1 AND root_id=?2",
                params![executor_id, root_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_failed)?;
        if binding != Some(incarnation) {
            return Err(failed("Executor incarnation acknowledgement is stale"));
        }
    }

    let instance: Option<(i64, String, i64)> = tx
        .query_row(
            "SELECT highest_accepted_epoch,executor_store_id,highest_admitted_operation_seq
             FROM executor_instances WHERE executor_instance_id=?1",
            [&executor_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(sql_failed)?;
    let Some((highest, store_id, witness)) = instance else {
        return Err(failed("Executor epoch is stale"));
    };
    if highest > root_epoch {
        return Err(failed("Executor epoch is stale"));
    }
    let max_claim_seq: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(o.operation_seq),0) FROM execution_operations o
             JOIN execution_claims c ON c.execution_generation_id=o.execution_generation_id
             WHERE c.executor_instance_id IS NOT NULL AND o.kind='launch' AND o.state<>'rejected'",
            [],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    if witness < max_claim_seq {
        return Err(failed(
            "Executor store witness does not cover dispatched claims",
        ));
    }
    if input
        .get("currentExecutorInventoryRequired")
        .and_then(Value::as_bool)
        .ok_or_else(|| failed("Executor inventory state is required"))?
    {
        return Err(failed(
            "Executor inventory must be reconciled before admission",
        ));
    }

    let now = now_ms();
    tx.execute(
        "UPDATE executor_instances SET root_epoch=?1,highest_accepted_epoch=?1,updated_at=?2
         WHERE executor_instance_id=?3",
        params![root_epoch, now, executor_id],
    )
    .map_err(sql_failed)?;
    tx.execute(
        "INSERT INTO executor_instance_events
         (executor_instance_id,root_epoch,authority_instance_id,highest_accepted_epoch,
          executor_store_id,highest_admitted_operation_seq,created_at)
         VALUES (?1,?2,?3,?2,?4,?5,?6)",
        params![
            executor_id,
            root_epoch,
            authority_instance,
            store_id,
            witness,
            now
        ],
    )
    .map_err(sql_failed)?;
    Ok(json!({}))
}

fn record_barrier_contradiction(
    tx: &Transaction<'_>,
    _authority: &Value,
    input: &Value,
) -> OpResult<Value> {
    let executor_id = normalized_uuid(required_string(input, "executorInstanceId")?)?;
    let current_executor = input
        .get("currentExecutorInstanceId")
        .and_then(Value::as_str)
        .map(normalized_uuid)
        .transpose()?;
    if current_executor.as_deref() != Some(executor_id.as_str()) {
        return Err(failed("Executor instance is not bound to this authority"));
    }
    let evidence = input
        .get("evidence")
        .filter(|value| value.is_object())
        .ok_or_else(|| failed("Executor inventory identity evidence is required"))?;
    record_contradiction(
        tx,
        &executor_id,
        "Executor inventory identity differs",
        evidence,
        &[],
    )?;
    Ok(json!({"contradiction":"Executor inventory identity differs"}))
}

fn required_string<'a>(value: &'a Value, key: &str) -> OpResult<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| failed(format!("Missing {key}")))
}

fn authority_uuid(authority: &Value, key: &str) -> OpResult<String> {
    normalized_uuid(required_string(authority, key)?)
}

fn required_epoch(value: &Value, key: &str) -> OpResult<i64> {
    value
        .get(key)
        .and_then(Value::as_i64)
        .filter(|number| (0..=MAX_SAFE_INTEGER).contains(number))
        .ok_or_else(|| failed("Invalid executor epoch"))
}
