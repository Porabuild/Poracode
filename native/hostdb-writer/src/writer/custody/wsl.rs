//! The inventory pass needs only routing data. Never expose credentials or
//! read a separate operation row for every active terminal.
use super::{OpResult, failed, normalized_uuid, now_ms, sql_failed};
use rusqlite::{Transaction, params};
use serde_json::{Value, json};

const RECOVERABLE:&str="desired_state='run' AND state IN ('dispatching','running','exit_observed','reconciling')
    AND (executor_kind IS NULL OR executor_kind='wslexec-v2')
    AND EXISTS (SELECT 1 FROM execution_operations o WHERE o.execution_generation_id=execution_claims.execution_generation_id AND o.kind='launch')";

pub(super) fn snapshot(tx: &Transaction<'_>, root_id: &str) -> OpResult<Value> {
    let mut query = tx
        .prepare(&format!(
            "SELECT execution_generation_id, scope_key, wsl_distro FROM execution_claims
        WHERE root_id=?1 AND {RECOVERABLE} ORDER BY created_at,rowid"
        ))
        .map_err(sql_failed)?;
    let claims = query
        .query_map([root_id], |row| {
            Ok(json!({
                "executionGenerationId":row.get::<_,String>(0)?,
                "scopeKey":row.get::<_,String>(1)?,
                "wslDistro":row.get::<_,Option<String>>(2)?
            }))
        })
        .map_err(sql_failed)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql_failed)?;
    let distros = tx
        .prepare("SELECT distro FROM wsl_recovery_distros WHERE root_id=?1 ORDER BY distro")
        .map_err(sql_failed)?
        .query_map([root_id], |row| row.get::<_, String>(0))
        .map_err(sql_failed)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql_failed)?;
    Ok(json!({"claims":claims,"distros":distros}))
}

pub(super) fn update(tx: &Transaction<'_>, input: &Value) -> OpResult<Value> {
    let distro = || {
        input["distro"]
            .as_str()
            .filter(|d| !d.is_empty() && d.encode_utf16().count() <= 256 && !d.contains('\0'))
            .ok_or_else(|| failed("Invalid WSL recovery distro"))
    };
    let root = input["authority"]["rootId"]
        .as_str()
        .ok_or_else(|| failed("Missing execution root"))?;
    let now = now_ms();
    if input["action"] == "fenceWslDistro" {
        let mut statement = tx
            .prepare(&format!(
                "UPDATE execution_claims SET state='unresolved',updated_at=?1
          WHERE root_id=?2 AND executor_kind='wslexec-v2' AND wsl_distro=?3 AND {RECOVERABLE}
          RETURNING scope_key"
            ))
            .map_err(sql_failed)?;
        let scopes = statement
            .query_map(params![now, root, distro()?], |row| row.get::<_, String>(0))
            .map_err(sql_failed)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(sql_failed)?;
        return Ok(json!(scopes));
    }
    let id = normalized_uuid(input["executionGenerationId"].as_str().unwrap_or_default())?;
    let result = if input["action"] == "classifyWsl" {
        tx.query_row("UPDATE execution_claims SET executor_kind='wslexec-v2', wsl_distro=?1, updated_at=?2
          WHERE execution_generation_id=?3 AND root_id=?4 AND state <> 'retired' AND desired_state='run'
          AND (executor_kind IS NULL OR executor_kind='wslexec-v2') AND (wsl_distro IS NULL OR wsl_distro=?1)
          RETURNING scope_key",params![distro()?,now,id,root],|row|row.get::<_,String>(0))
    } else {
        tx.query_row("UPDATE execution_claims SET state='unresolved',updated_at=?1 WHERE execution_generation_id=?2
          AND root_id=?3 AND executor_kind='wslexec-v2' AND state <> 'retired' AND desired_state='run' RETURNING scope_key",
          params![now,id,root],|row|row.get::<_,String>(0))
    };
    match result {
        Ok(scope) => Ok(json!([scope])),
        Err(rusqlite::Error::QueryReturnedNoRows) => Err(failed(
            "WSL recovery claim is unavailable or contradicts the recorded claim",
        )),
        Err(error) => Err(sql_failed(error)),
    }
}
