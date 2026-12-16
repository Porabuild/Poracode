//! Atomic executor provisioning and controller-incarnation bookkeeping.

use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Value, json};

use super::super::{OpResult, failed, sql_failed};

use super::{MAX_SAFE_INTEGER, normalized_uuid};

/// Apply one provisioning/epoch operation inside the caller's immediate,
/// authority-fenced transaction.
pub(super) fn apply(tx: &Transaction<'_>, authority: &Value, params: &Value) -> OpResult<Value> {
    match params.get("action").and_then(Value::as_str) {
        Some("provision") => provision_and_mint(tx, authority, params),
        Some("reserveEpoch") => reserve_epoch(tx, authority, params),
        _ => Err(failed("Unsupported execution custody provision action")),
    }
}

fn provision_and_mint(tx: &Transaction<'_>, authority: &Value, params: &Value) -> OpResult<Value> {
    let root_id = authority_uuid(authority, "rootId")?;
    let executor_id = normalized_uuid(required_string(params, "executorInstanceId")?)?;
    let pipe_endpoint = required_string(params, "pipeEndpoint")?;
    let control_key = required_string(params, "controlKey")?;
    let expected_pipe = format!(r"\\.\pipe\poracode-execd-{root_id}-{executor_id}");
    if !valid_executor_endpoint(pipe_endpoint, &expected_pipe) || !is_lower_hex_digest(control_key)
    {
        return Err(failed("Invalid executor provisioning"));
    }

    let instance = tx
        .query_row(
            "SELECT root_id,pipe_endpoint,control_key FROM executor_instances
             WHERE executor_instance_id=?1",
            [&executor_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()
        .map_err(sql_failed)?;
    let provision = if instance.is_none() {
        tx.query_row(
            "SELECT root_id,pipe_endpoint,control_key FROM executor_provisions
             WHERE executor_instance_id=?1",
            [&executor_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()
        .map_err(sql_failed)?
    } else {
        None
    };

    let existing = instance
        .as_ref()
        .map(|(root, endpoint, key)| (root.as_str(), endpoint.as_deref(), key.as_deref()))
        .or_else(|| {
            provision.as_ref().map(|(root, endpoint, key)| {
                (root.as_str(), Some(endpoint.as_str()), Some(key.as_str()))
            })
        });
    if existing.is_some_and(|(root, endpoint, key)| {
        root != root_id
            || endpoint.is_some_and(|value| value != pipe_endpoint)
            || key.is_some_and(|value| value != control_key)
    }) {
        return Err(failed("Executor provisioning identity conflict"));
    }
    if instance.as_ref().is_some_and(|(_, _, key)| key.is_none()) {
        return Err(failed("Executor was not provisioned before startup"));
    }

    let now = super::now_ms();
    if instance.is_some() {
        tx.execute(
            "UPDATE executor_instances SET pipe_endpoint=?1,control_key=?2,updated_at=?3
             WHERE executor_instance_id=?4 AND root_id=?5",
            params![pipe_endpoint, control_key, now, executor_id, root_id],
        )
        .map_err(sql_failed)?;
    } else if provision.is_none() {
        tx.execute(
            "INSERT INTO executor_provisions
             (executor_instance_id,root_id,pipe_endpoint,control_key) VALUES (?1,?2,?3,?4)",
            params![executor_id, root_id, pipe_endpoint, control_key],
        )
        .map_err(sql_failed)?;
    }

    let sql = if instance.is_some() {
        "UPDATE executor_instances SET highest_minted_controller_incarnation=highest_minted_controller_incarnation+1
         WHERE executor_instance_id=?1 AND root_id=?2 AND highest_minted_controller_incarnation < ?3
         RETURNING highest_minted_controller_incarnation"
    } else {
        "UPDATE executor_provisions SET highest_minted_controller_incarnation=highest_minted_controller_incarnation+1
         WHERE executor_instance_id=?1 AND root_id=?2 AND highest_minted_controller_incarnation < ?3
         RETURNING highest_minted_controller_incarnation"
    };
    let next: i64 = tx
        .query_row(sql, params![executor_id, root_id, MAX_SAFE_INTEGER], |r| {
            r.get(0)
        })
        .optional()
        .map_err(sql_failed)?
        .ok_or_else(|| failed("Controller incarnation exhausted"))?;
    Ok(json!(next))
}

fn reserve_epoch(tx: &Transaction<'_>, authority: &Value, params: &Value) -> OpResult<Value> {
    let root_id = authority_uuid(authority, "rootId")?;
    let authority_instance_id = authority_uuid(authority, "authorityInstanceId")?;
    let owner_generation = authority_uuid(authority, "ownerGeneration")?;
    let writer_generation = authority_uuid(authority, "writerGeneration")?;
    let current_epoch = required_safe_integer(authority, "rootEpoch")?;
    let highest_accepted = required_safe_integer(params, "highestAcceptedEpoch")?;
    if current_epoch < 1 {
        return Err(failed("Invalid executor epoch"));
    }
    let next = current_epoch
        .max(highest_accepted)
        .checked_add(1)
        .filter(|value| *value <= MAX_SAFE_INTEGER)
        .ok_or_else(|| failed("Execution custody epoch exhausted"))?;
    let now = super::now_ms();
    let changed = tx
        .execute(
            "UPDATE execution_authority SET root_epoch=?1,updated_at=?2
              WHERE id=1 AND root_id=?3 AND root_epoch=?4 AND authority_instance_id=?5
                AND owner_generation=?6 AND writer_generation=?7",
            params![
                next,
                now,
                root_id,
                current_epoch,
                authority_instance_id,
                owner_generation,
                writer_generation
            ],
        )
        .map_err(sql_failed)?;
    if changed != 1 {
        return Err(failed("Execution custody authority has been superseded"));
    }
    tx.execute(
        "INSERT INTO execution_epochs
         (root_epoch,root_id,authority_instance_id,owner_generation,writer_generation,created_at)
         VALUES (?1,?2,?3,?4,?5,?6)",
        params![
            next,
            root_id,
            authority_instance_id,
            owner_generation,
            writer_generation,
            now
        ],
    )
    .map_err(sql_failed)?;
    Ok(json!(next))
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

fn required_safe_integer(value: &Value, key: &str) -> OpResult<i64> {
    value
        .get(key)
        .and_then(Value::as_i64)
        .filter(|number| (0..=MAX_SAFE_INTEGER).contains(number))
        .ok_or_else(|| failed("Invalid executor epoch"))
}

fn valid_executor_endpoint(endpoint: &str, expected_windows_endpoint: &str) -> bool {
    endpoint == expected_windows_endpoint
        || (endpoint.starts_with('/')
            && endpoint.ends_with(".sock")
            && endpoint.len() <= 100
            && !endpoint.contains('\0'))
}

fn is_lower_hex_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use uuid::Uuid;

    #[test]
    fn credentials_are_immutable_and_epoch_fences_old_controllers()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("execution-custody.sqlite");
        let owner = Connection::open(dir.path().join("state.sqlite"))?;
        let mut input = json!({"path":path,"ownerGeneration":Uuid::new_v4().to_string(),"writerGeneration":Uuid::new_v4().to_string()});
        let authority = super::super::open(&owner, &input).map_err(|e| e.message)?;
        let id = Uuid::new_v4().to_string();
        let root = authority["rootId"].as_str().ok_or("missing root")?;
        let pipe = format!(r"\\.\pipe\poracode-execd-{root}-{id}");
        input = json!({"path":path,"authority":authority,"action":"provision","executorInstanceId":id,"pipeEndpoint":pipe,"controlKey":"a".repeat(64)});
        let apply = |params: &Value| {
            super::super::commit(&owner, params)
                .map(|result| result["receipt"].clone())
                .map_err(|e| e.message)
        };
        assert_eq!(apply(&input)?, 1);
        let mut conflict = input.clone();
        conflict["pipeEndpoint"] = json!("/tmp/other.sock");
        assert!(apply(&conflict).is_err());
        assert_eq!(apply(&input)?, 2);
        let mut epoch = json!({"path":path,"authority":authority,"action":"reserveEpoch","highestAcceptedEpoch":MAX_SAFE_INTEGER});
        assert!(apply(&epoch).is_err());
        epoch["highestAcceptedEpoch"] = json!(8);
        assert_eq!(apply(&epoch)?, 9);
        assert!(apply(&input).is_err());
        Ok(())
    }
}
