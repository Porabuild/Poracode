//! Claim and allocate the launch sequence in one immediate transaction.
use super::{
    MAX_SAFE_INTEGER, OpResult, failed, is_scope_quarantined, normalized_uuid, now_ms, sql_failed,
};
use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Value, json};

pub(super) fn admit(tx: &Transaction<'_>, input: &Value) -> OpResult<Value> {
    let authority = &input["authority"];
    let root = authority["rootId"]
        .as_str()
        .ok_or_else(|| failed("Missing execution root"))?;
    let epoch = authority["rootEpoch"]
        .as_i64()
        .ok_or_else(|| failed("Missing execution epoch"))?;
    let id = normalized_uuid(input["operationId"].as_str().unwrap_or_default())?;
    let scope = input["scopeKey"]
        .as_str()
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 200)
        .ok_or_else(|| failed("Invalid execution scope"))?;
    let digest = input["requestDigest"]
        .as_str()
        .filter(|d| d.len() == 64 && d.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(|| failed("Invalid launch digest"))?;
    let (kind, distro) = match (input.get("executorKind"), input.get("wslDistro")) {
        (None, None) => (None, None),
        (Some(k), Some(Value::String(d)))
            if k == "wslexec-v2"
                && !d.is_empty()
                && d.encode_utf16().count() <= 256
                && !d.contains('\0') =>
        {
            (Some("wslexec-v2"), Some(d.as_str()))
        }
        _ => return Err(failed("Invalid WSL recovery distro")),
    };
    let executor = input
        .get("executorInstanceId")
        .map(|v| normalized_uuid(v.as_str().unwrap_or_default()))
        .transpose()?;
    if kind.is_none() {
        super::inventory_v6::require_open(
            tx,
            authority,
            executor.as_deref().unwrap_or_default(),
            input["openedIncarnation"].as_i64(),
        )?;
    }
    if let Some(instance) = executor.as_deref() {
        if kind.is_some() {
            return Err(failed("Execution operation identity conflict"));
        }
        let witness = tx
            .query_row(
                "SELECT highest_admitted_operation_seq FROM executor_instances
            WHERE executor_instance_id=?1 AND root_id=?2 AND highest_accepted_epoch=?3
            AND (control_key IS NULL OR highest_minted_controller_incarnation=?4)",
                params![instance, root, epoch, input["openedIncarnation"].as_i64()],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(sql_failed)?
            .ok_or_else(|| failed("Executor has not accepted the current authority"))?;
        let highest: i64 = tx
            .query_row(
                "SELECT COALESCE((SELECT o.operation_seq FROM execution_operations o
                 JOIN execution_claims c ON c.execution_generation_id=o.execution_generation_id
                 WHERE c.executor_instance_id IS NOT NULL AND o.kind='launch' AND o.state<>'rejected'
                 ORDER BY o.operation_seq DESC LIMIT 1),0)",
                [],
                |row| row.get(0),
            )
            .map_err(sql_failed)?;
        if witness < highest {
            return Err(failed(
                "Executor store witness does not cover dispatched claims",
            ));
        }
    }
    let existing=tx.query_row("SELECT o.state,c.state,c.lease_id,
        (o.kind='launch' AND o.execution_generation_id=?1 AND c.root_id=?2 AND o.scope_key=?3 AND c.scope_key=?3
        AND o.request_digest=?4 AND c.launch_digest=?4 AND c.executor_kind IS ?5 AND c.wsl_distro IS ?6
        AND o.lease_id IS c.lease_id AND c.desired_state='run' AND o.operation_seq IS NULL)
        FROM execution_operations o JOIN execution_claims c ON c.execution_generation_id=o.execution_generation_id
        WHERE o.operation_id=?1",params![id,root,scope,digest,kind,distro],
        |r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,r.get::<_,bool>(3)?)))
        .optional().map_err(sql_failed)?;
    if is_scope_quarantined(tx, scope, None, true)? {
        return Err(failed("Execution scope has quarantined executor evidence"));
    }
    let now = now_ms();
    let lease = if let Some((operation, claim, lease, matches)) = existing {
        if operation != "prepared" || claim != "prepared" {
            return Err(failed(
                "Controlled launch was already dispatched or retired.",
            ));
        }
        if !matches {
            return Err(failed("Execution operation identity conflict"));
        }
        normalized_uuid(lease.as_deref().unwrap_or_default())?
    } else {
        if tx.query_row("SELECT EXISTS(SELECT 1 FROM execution_claims INDEXED BY execution_claims_live_scope WHERE scope_key=?1 AND state<>'retired')",[scope],|row|row.get::<_,bool>(0)).map_err(sql_failed)?{
            return Err(failed("Execution scope is already claimed"));
        }
        let lease = uuid::Uuid::new_v4().to_string();
        tx.execute("INSERT INTO execution_claims(execution_generation_id,root_id,scope_kind,scope_key,launch_digest,
        launch_schema_version,lease_id,executor_kind,wsl_distro,state,desired_state,created_at,updated_at)
        VALUES(?1,?2,'controlled-windows-terminal',?3,?4,1,?5,?6,?7,'prepared','run',?8,?8)",
        params![id,root,scope,digest,lease,kind,distro,now]).map_err(sql_failed)?;
        tx.execute("INSERT INTO execution_operations(operation_id,execution_generation_id,scope_kind,scope_key,kind,request_digest,lease_id,state,created_at,updated_at)
        VALUES(?1,?1,'controlled-windows-terminal',?2,'launch',?3,?4,'prepared',?5,?5)",
        params![id,scope,digest,lease,now]).map_err(sql_failed)?;
        lease
    };
    let seq: i64 = tx
        .query_row(
            "UPDATE execution_sequence SET highest_assigned=highest_assigned+1
        WHERE id=1 AND highest_assigned<?1 RETURNING highest_assigned",
            [MAX_SAFE_INTEGER],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_failed)?
        .ok_or_else(|| failed("Execution operation sequence exhausted"))?;
    let accepted_epoch = executor.as_ref().map(|_| epoch);
    tx.execute("UPDATE execution_operations SET state='dispatching',operation_seq=?1,root_epoch=?2,updated_at=?3 WHERE operation_id=?4",
        params![seq,accepted_epoch,now,id]).map_err(sql_failed)?;
    tx.execute("UPDATE execution_claims SET state='dispatching',root_epoch=?1,executor_instance_id=?2,updated_at=?3 WHERE execution_generation_id=?4",
        params![accepted_epoch,executor,now,id]).map_err(sql_failed)?;
    Ok(json!({"operationSeq":seq,"leaseId":lease,"executionGenerationId":id,"scopeKey":scope}))
}
