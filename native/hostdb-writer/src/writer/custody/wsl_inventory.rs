//! Reconciles authenticated wslexec inventory with durable WSL claims.
use std::collections::{HashMap, HashSet};

use crate::migrations::transforms::sqlite_value_to_json;
use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Value, json};

use super::{OpResult, failed, normalized_uuid, now_ms, sql_failed};

const CLAIMS: &str = "SELECT c.execution_generation_id AS executionGenerationId,
 c.root_id AS rootId,c.scope_kind AS scopeKind,c.scope_key AS scopeKey,
 c.launch_digest AS launchDigest,c.root_epoch AS rootEpoch,c.lease_id AS leaseId,
 c.executor_instance_id AS executorInstanceId,c.os_pid AS pid,c.os_creation_time AS creationTicks,
 c.job_name AS jobName,c.executor_kind AS executorKind,c.wsl_distro AS wslDistro,
 c.wsl_pid AS wslPid,c.wsl_process_start AS wslProcessStart,
 c.wsl_daemon_instance_id AS wslDaemonInstanceId,c.stream_generation_id AS streamGenerationId,
 c.output_byte_high_water AS outputByteHighWater,c.state,c.desired_state AS desiredState,
 o.operation_id AS launchOperationId,o.operation_seq AS operationSeq,o.state AS launchState
 FROM execution_claims c LEFT JOIN execution_operations o
 ON o.execution_generation_id=c.execution_generation_id AND o.kind='launch'";

struct Claim {
    generation: String,
    scope: String,
    state: String,
    desired: String,
    wsl_pid: Option<i64>,
    process_start: Option<String>,
    daemon_id: Option<String>,
    launch_id: Option<String>,
    launch_state: Option<String>,
    operation_seq: Option<i64>,
    projection: Value,
}

struct Item {
    state: String,
    pid: i64,
    process_start: Option<String>,
    retired: bool,
}

pub(super) fn apply(tx: &Transaction<'_>, input: &Value) -> OpResult<Value> {
    let authority_root = input["authority"]["rootId"]
        .as_str()
        .ok_or_else(|| failed("Missing execution root"))?;
    let root = normalized_uuid(
        input["rootId"]
            .as_str()
            .ok_or_else(|| failed("Missing execution root"))?,
    )?;
    if root != authority_root {
        return Err(failed("WSL inventory does not match the current authority"));
    }
    let distro = input["distro"]
        .as_str()
        .filter(|value| {
            !value.is_empty() && value.encode_utf16().count() <= 256 && !value.contains('\0')
        })
        .ok_or_else(|| failed("Invalid WSL recovery inventory identity"))?;
    let daemon_id = input["daemonInstanceId"]
        .as_str()
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 256)
        .ok_or_else(|| failed("Invalid WSL recovery inventory identity"))?;
    let items = input["items"]
        .as_array()
        .ok_or_else(|| failed("Invalid WSL recovery inventory items"))?;
    let mut by_execution = HashMap::<String, Item>::with_capacity(items.len());
    for value in items {
        let generation = normalized_uuid(
            value["executionId"]
                .as_str()
                .ok_or_else(|| failed("Invalid WSL recovery inventory item"))?,
        )?;
        let state = value["state"]
            .as_str()
            .filter(|state| matches!(*state, "running" | "exited" | "retired" | "unresolved"))
            .ok_or_else(|| failed("Invalid WSL recovery inventory item"))?;
        let pid = value["pid"]
            .as_i64()
            .filter(|pid| (1..=i64::from(u32::MAX)).contains(pid))
            .ok_or_else(|| failed("Invalid WSL recovery inventory item"))?;
        let max_safe = 9_007_199_254_740_991_i64;
        let retained_from = value["retainedFrom"]
            .as_i64()
            .filter(|number| (0..=max_safe).contains(number))
            .ok_or_else(|| failed("Invalid WSL recovery inventory item"))?;
        value["retainedTo"]
            .as_i64()
            .filter(|number| (*number >= retained_from) && (*number <= max_safe))
            .ok_or_else(|| failed("Invalid WSL recovery inventory item"))?;
        let process_start = match value.get("processStart") {
            None | Some(Value::Null) => None,
            Some(Value::String(text))
                if (1..=20).contains(&text.len())
                    && text.bytes().all(|byte| byte.is_ascii_digit()) =>
            {
                Some(text.clone())
            }
            _ => return Err(failed("Invalid WSL recovery inventory item")),
        };
        let retired = value["retired"].as_bool().unwrap_or(false);
        if by_execution
            .insert(
                generation,
                Item {
                    state: state.to_owned(),
                    pid,
                    process_start,
                    retired,
                },
            )
            .is_some()
        {
            return Err(failed("Duplicate WSL execution identity"));
        }
    }

    let stored_daemon: Option<Option<String>> = tx
        .query_row(
            "SELECT daemon_instance_id FROM wsl_recovery_distros WHERE root_id=?1 AND distro=?2",
            params![root, distro],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_failed)?;
    let claims = {
        let mut statement = tx
            .prepare(&format!(
                "{CLAIMS} WHERE c.root_id=?1 AND c.state IN
                 ('dispatching','running','exit_observed','reconciling','retiring','retired')
                 AND c.executor_kind='wslexec-v2' AND c.wsl_distro=?2
                 ORDER BY c.created_at,c.rowid"
            ))
            .map_err(sql_failed)?;
        statement
            .query_map(params![root, distro], |row| {
                let generation: String = row.get("executionGenerationId")?;
                Ok(Claim {
                    generation,
                    scope: row.get("scopeKey")?,
                    state: row.get("state")?,
                    desired: row.get("desiredState")?,
                    wsl_pid: row.get("wslPid")?,
                    process_start: row.get("wslProcessStart")?,
                    daemon_id: row.get("wslDaemonInstanceId")?,
                    launch_id: row.get("launchOperationId")?,
                    launch_state: row.get("launchState")?,
                    operation_seq: row.get("operationSeq")?,
                    projection: {
                        let mut object = serde_json::Map::new();
                        for (index, key) in row.as_ref().column_names().enumerate() {
                            if key == "launchOperationId" {
                                break;
                            }
                            object.insert(key.to_owned(), sqlite_value_to_json(&row.get(index)?));
                        }
                        Value::Object(object)
                    },
                })
            })
            .map_err(sql_failed)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(sql_failed)?
    };

    let now = now_ms();
    tx.execute(
        "INSERT INTO wsl_recovery_distros(root_id,distro,daemon_instance_id,updated_at)
         VALUES(?1,?2,?3,?4) ON CONFLICT(root_id,distro) DO UPDATE SET
         daemon_instance_id=excluded.daemon_instance_id,updated_at=excluded.updated_at",
        params![root, distro, daemon_id, now],
    )
    .map_err(sql_failed)?;

    let mut changed = HashSet::<String>::new();
    let mut blocked = HashSet::<String>::new();
    let mut clear_candidates = HashSet::<String>::new();
    let mut live = Vec::new();
    let mut finals = Vec::new();

    if stored_daemon
        .as_ref()
        .and_then(Option::as_deref)
        .is_some_and(|stored| stored != daemon_id)
    {
        for claim in claims.iter().filter(|claim| claim.state != "retired") {
            set_unresolved(tx, claim, now)?;
            blocked.insert(claim.scope.clone());
            changed.insert(claim.scope.clone());
        }
    } else {
        for claim in claims {
            let Some(item) = by_execution.get(&claim.generation) else {
                if claim.state != "retired" && claim.desired == "run" {
                    set_unresolved(tx, &claim, now)?;
                    blocked.insert(claim.scope.clone());
                    changed.insert(claim.scope.clone());
                }
                continue;
            };
            let retired_claim = claim.state == "retired";
            let settles_final =
                item.state == "retired" || item.state == "unresolved" || item.retired;
            if !retired_claim && !settles_final && item.process_start.is_none() {
                set_unresolved(tx, &claim, now)?;
                blocked.insert(claim.scope.clone());
                changed.insert(claim.scope.clone());
                continue;
            }
            if !retired_claim
                && ((claim.wsl_pid.is_some_and(|pid| pid != item.pid))
                    || (claim.process_start.as_ref().is_some_and(|start| {
                        item.process_start
                            .as_ref()
                            .is_some_and(|current| current != start)
                    }))
                    || claim
                        .daemon_id
                        .as_deref()
                        .is_some_and(|current| current != daemon_id))
            {
                set_unresolved(tx, &claim, now)?;
                blocked.insert(claim.scope.clone());
                changed.insert(claim.scope.clone());
                continue;
            }

            let updated = tx
                .execute(
                    "UPDATE execution_claims SET wsl_pid=?1,wsl_process_start=COALESCE(?2,wsl_process_start),
                     wsl_daemon_instance_id=?3,updated_at=?4 WHERE execution_generation_id=?5",
                    params![item.pid, item.process_start, daemon_id, now, claim.generation],
                )
                .map_err(sql_failed)?;
            if updated > 0 {
                changed.insert(claim.scope.clone());
            }
            let mut recovery_claim = claim.projection.clone();
            recovery_claim["wslPid"] = json!(item.pid);
            if let Some(process_start) = &item.process_start {
                recovery_claim["wslProcessStart"] = json!(process_start);
            }
            recovery_claim["wslDaemonInstanceId"] = json!(daemon_id);
            let launch_id = claim.launch_id.as_deref().unwrap_or(&claim.generation);
            let response = json!({
                "claim": recovery_claim,
                "launchOperationId": launch_id,
                "operationSeq": claim.operation_seq
            });

            if item.state == "retired" || item.retired {
                if !retired_claim {
                    if claim.launch_id.is_none()
                        || claim.launch_state.as_deref() == Some("rejected")
                    {
                        set_unresolved(tx, &claim, now)?;
                        blocked.insert(claim.scope.clone());
                        changed.insert(claim.scope.clone());
                        continue;
                    }
                    tx.execute(
                        "UPDATE execution_claims SET state='retired',desired_state='retire',updated_at=?1
                         WHERE execution_generation_id=?2",
                        params![now, claim.generation],
                    )
                    .map_err(sql_failed)?;
                    tx.execute(
                        "UPDATE execution_operations SET state='completed',outcome='wslexec-inventory-retired-v1',updated_at=?1
                         WHERE operation_id=?2 AND kind='launch'",
                        params![now, claim.launch_id],
                    )
                    .map_err(sql_failed)?;
                    changed.insert(claim.scope.clone());
                }
                clear_candidates.insert(claim.scope.clone());
                finals.push(response);
                continue;
            }
            if item.state == "unresolved" {
                if !retired_claim {
                    set_unresolved(tx, &claim, now)?;
                    blocked.insert(claim.scope.clone());
                    changed.insert(claim.scope.clone());
                }
                finals.push(response);
                continue;
            }
            if !retired_claim {
                live.push(response);
            }
        }
    }

    let mut cleared = Vec::new();
    for scope in clear_candidates {
        let other_live: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM execution_claims WHERE root_id=?1 AND scope_key=?2 AND state<>'retired')",
                params![root, scope],
                |row| row.get(0),
            )
            .map_err(sql_failed)?;
        if !other_live && !blocked.contains(&scope) {
            cleared.push(scope);
        }
    }
    let mut changed: Vec<_> = changed.into_iter().collect();
    let mut blocked: Vec<_> = blocked.into_iter().collect();
    cleared.sort();
    changed.sort();
    blocked.sort();
    Ok(json!({"live":live,"finals":finals,"changed":changed,"blocked":blocked,"cleared":cleared}))
}

fn set_unresolved(tx: &Transaction<'_>, claim: &Claim, now: i64) -> OpResult<()> {
    tx.execute(
        "UPDATE execution_claims SET state='unresolved',desired_state='run',updated_at=?1
         WHERE execution_generation_id=?2 AND (state<>'unresolved' OR desired_state<>'run')",
        params![now, claim.generation],
    )
    .map_err(sql_failed)?;
    Ok(())
}
