//! Validate historical custody records before migrations can reinterpret them.
use rusqlite::Connection;
use serde_json::Value;

use super::{MAX_SAFE_INTEGER, OpResult, failed, inventory_input, normalized_uuid, sql_failed};

pub(super) fn records(db: &Connection, version: i64) -> OpResult<()> {
    if version == 0 {
        return Ok(());
    }
    let exists = |sql: &str| {
        db.prepare(sql)
            .and_then(|mut stmt| stmt.exists([]))
            .map_err(sql_failed)
    };
    if !exists("SELECT 1 FROM execution_authority a JOIN execution_epochs e
      ON e.root_epoch=a.root_epoch AND e.root_id=a.root_id AND e.authority_instance_id=a.authority_instance_id
      AND e.owner_generation=a.owner_generation AND e.writer_generation=a.writer_generation
      WHERE a.id=1 AND a.root_epoch=(SELECT MAX(root_epoch) FROM execution_epochs)")? {
        return Err(failed("Invalid execution custody authority journal"));
    }
    if exists("SELECT 1 FROM execution_operations o JOIN execution_claims c USING(execution_generation_id)
        WHERE o.scope_kind<>c.scope_kind OR o.scope_key<>c.scope_key OR (o.kind='launch' AND o.request_digest<>c.launch_digest)")? {
        return Err(failed("Inconsistent execution custody records"));
    }
    if version >= 2 {
        if exists("SELECT 1 FROM execution_operations o JOIN execution_claims c USING(execution_generation_id)
             WHERE o.kind='launch' AND o.root_epoch IS NOT c.root_epoch")? {
            return Err(failed("Inconsistent execution custody dispatch epoch"));
        }
        if !exists(
            "SELECT 1 FROM execution_sequence WHERE id=1 AND highest_assigned>=COALESCE((SELECT MAX(operation_seq) FROM execution_operations),0)",
        )? {
            return Err(failed("Invalid execution custody operation sequence"));
        }
    }
    if version >= 3 && !contradictions(db, version).map_err(sql_failed)? {
        return Err(failed("Invalid execution custody contradiction evidence"));
    }
    Ok(())
}

fn canonical(id: &str) -> bool {
    normalized_uuid(id).is_ok_and(|uuid| uuid == id)
}

fn contradictions(db: &Connection, version: i64) -> rusqlite::Result<bool> {
    let mut stmt = db.prepare(
        "SELECT c.id,c.global,c.reason,c.evidence,c.root_epoch,
        e.root_id,e.authority_instance_id,i.root_id,i.executor_store_id
        FROM executor_contradictions c JOIN execution_epochs e ON e.root_epoch=c.root_epoch
        JOIN executor_instances i ON i.executor_instance_id=c.executor_instance_id",
    )?;
    let mut rows = stmt.query([])?;
    let mut constraints = if version >= 4 {
        Some(db.prepare("SELECT scope_key,execution_generation_id FROM executor_rejected_constraints WHERE contradiction_id=?1")?)
    } else {
        None
    };
    let mut claims = db.prepare("SELECT c.execution_generation_id,c.os_creation_time FROM execution_claims c
        JOIN execution_operations o USING(execution_generation_id) WHERE o.kind='launch' AND c.scope_key=?1 AND c.os_pid=?2")?;
    while let Some(row) = rows.next()? {
        let Ok(value) = serde_json::from_str::<Value>(&row.get::<_, String>(3)?) else {
            return Ok(false);
        };
        if !value.is_object() {
            return Ok(false);
        }
        let mut rejected = constraints
            .as_mut()
            .map(|stmt| stmt.query([row.get::<_, i64>(0)?]))
            .transpose()?;
        let Some(items) = value.get("items") else {
            let reason = row.get::<_, String>(2)?;
            if (reason.starts_with("Executor inventory ")
                && reason != "Executor inventory identity differs")
                || (value["phase"] != "service-ready"
                    && matches!(
                        reason.as_str(),
                        "Executor high-water rolled back"
                            | "Executor store witness is missing or rolled back"
                    ))
                || rejected
                    .as_mut()
                    .map(|rows| rows.next())
                    .transpose()?
                    .flatten()
                    .is_some()
            {
                return Ok(false);
            }
            continue;
        };
        let epoch = row.get::<_, i64>(4)?;
        let root = row.get::<_, String>(5)?;
        let Some(store) = row.get::<_, Option<String>>(8)? else {
            return Ok(false);
        };
        let Some(items) = items.as_array() else {
            return Ok(false);
        };
        let Some(witness) = value["highestAdmittedOperationSeq"].as_i64() else {
            return Ok(false);
        };
        if value["rootId"] != root
            || row.get::<_, String>(7)? != root
            || value["rootEpoch"] != epoch
            || value["authorityInstanceId"] != row.get::<_, String>(6)?
            || value["executorStoreId"] != store
            || !canonical(&store)
            || !value["highestAcceptedEpoch"]
                .as_i64()
                .is_some_and(|n| (0..=epoch.min(MAX_SAFE_INTEGER)).contains(&n))
            || !(0..=MAX_SAFE_INTEGER).contains(&witness)
            || items.len() > 4096
        {
            return Ok(false);
        }
        for item in items {
            if inventory_input::normalize_item(item, witness).is_err()
                || (version < 5 && item["state"] == "orphaned")
                || ["executionGenerationId", "operationId", "leaseId"]
                    .iter()
                    .any(|key| !item[*key].as_str().is_some_and(canonical))
            {
                return Ok(false);
            }
        }
        let Some(mut rejected) = rejected else {
            continue;
        };
        while let Some(constraint) = rejected.next()? {
            let scope = constraint.get::<_, String>(0)?;
            let generation = constraint.get::<_, String>(1)?;
            if row.get::<_, i64>(1)? != 0
                || !canonical(&generation)
                || scope.is_empty()
                || scope.encode_utf16().count() > 200
                || scope.contains('\0')
            {
                return Ok(false);
            }
            let mut related = false;
            for item in items.iter().filter(|i| {
                i["executionGenerationId"] == generation && i["state"] != "not-admitted"
            }) {
                if item["scopeKey"] == scope {
                    related = true;
                    break;
                }
                let Some(pid) = item["pid"].as_i64() else {
                    continue;
                };
                let mut matches = claims.query(rusqlite::params![scope, pid])?;
                while let Some(claim) = matches.next()? {
                    let ticks = claim.get::<_, Option<String>>(1)?;
                    if canonical(&claim.get::<_, String>(0)?)
                        && ticks.as_ref().is_none_or(|ticks| {
                            (1..=20).contains(&ticks.len())
                                && !ticks.starts_with('0')
                                && ticks.bytes().all(|b| b.is_ascii_digit())
                                && (item["creationTicks"].is_null()
                                    || item["creationTicks"] == *ticks)
                        })
                    {
                        related = true;
                        break;
                    }
                }
                if related {
                    break;
                }
            }
            if !related {
                return Ok(false);
            }
        }
    }
    Ok(true)
}
