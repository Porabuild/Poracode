//! Device registration and identity updates share one profile transaction.
//! Retain other installs and unknown registry fields across upgrades.
use super::{OpResult, failed, req_str, sql_failed};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Value, json};

fn state(db: &Connection, key: &str) -> OpResult<Option<String>> {
    db.query_row("SELECT value FROM app_state WHERE key=?", [key], |r| {
        r.get(0)
    })
    .optional()
    .map_err(sql_failed)
}
fn put(db: &Connection, key: &str, value: &str) -> OpResult<()> {
    db.execute("INSERT INTO app_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![key,value]).map_err(sql_failed)?;
    Ok(())
}
pub(super) fn snapshot(db: &Connection, input: &Value) -> OpResult<Value> {
    let label = req_str(input, "label")?;
    let platform = req_str(input, "platform")?;
    let now = input["now"]
        .as_i64()
        .ok_or_else(|| failed("Missing device activity time."))?;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let id = match state(&tx, "profile.deviceId")?.filter(|v| !v.is_empty()) {
        Some(id) => id,
        None => {
            let id = req_str(input, "candidateId")?;
            if id.is_empty() {
                return Err(failed("Empty device id."));
            }
            put(&tx, "profile.deviceId", &id)?;
            id
        }
    };
    let mut registry: Value = match state(&tx, "profile.devices")? {
        None => json!({}),
        Some(raw) => {
            serde_json::from_str(&raw).map_err(|_| failed("Invalid profile device registry."))?
        }
    };
    let entries = registry
        .as_object_mut()
        .ok_or_else(|| failed("Invalid profile device registry."))?;
    if input["active"] == true || !entries.contains_key(&id) {
        let entry = entries
            .entry(id.clone())
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or_else(|| failed("Invalid profile device record."))?;
        entry.insert("id".into(), json!(id));
        entry.insert("label".into(), json!(label));
        entry.insert("platform".into(), json!(platform));
        entry.entry("firstSeenAt").or_insert(json!(now));
        entry.insert("lastActiveAt".into(), json!(now));
        put(&tx, "profile.devices", &registry.to_string())?;
    }
    let identity = if let Some(value) = input.get("identity") {
        if !value.is_object() {
            return Err(failed("Invalid profile identity."));
        }
        put(&tx, "profile.identity", &value.to_string())?;
        value.clone()
    } else {
        state(&tx, "profile.identity")?
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or(Value::Null)
    };
    let mut devices = Vec::new();
    for (key, record) in registry.as_object().into_iter().flatten() {
        if let (Some(name), Some(os), Some(at)) = (
            record["label"].as_str(),
            record["platform"].as_str(),
            record["lastActiveAt"].as_i64(),
        ) {
            devices.push(
                json!({"id":key,"label":name,"platform":os,"lastActiveAt":at,"isCurrent":key==&id}),
            );
        }
    }
    devices
        .sort_by_key(|d| std::cmp::Reverse((d["isCurrent"] == true, d["lastActiveAt"].as_i64())));
    let response = json!({"device":{"id":id,"label":label,"platform":platform},"devices":devices,"identity":identity});
    tx.commit().map_err(sql_failed)?;
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn catalog_device_registration_keeps_local_id_and_remote_history() -> Result<(), String> {
        let db = super::super::tests::thread_fixture()?;
        put(&db,"profile.devices",&json!({"other":{"label":"Other","platform":"win32","lastActiveAt":90,"extension":true}}).to_string()).map_err(|e|e.message)?;
        let mut input =
            json!({"candidateId":"local","label":"Mac","platform":"darwin","now":12,"active":true});
        snapshot(&db, &input).map_err(|e| e.message)?;
        input["now"] = json!(24);
        input["candidateId"] = json!("lost");
        input["identity"] = json!({"name":"Grace"});
        let result = snapshot(&db, &input).map_err(|e| e.message)?;
        assert_eq!(result["device"]["id"], "local");
        assert_eq!(result["devices"][0]["id"], "local");
        assert_eq!(result["devices"][1]["id"], "other");
        let registry = state(&db, "profile.devices")
            .map_err(|e| e.message)?
            .ok_or("missing registry")?;
        let parsed: Value = serde_json::from_str(&registry).map_err(|e| e.to_string())?;
        assert_eq!(parsed["local"]["firstSeenAt"], 12);
        assert_eq!(parsed["local"]["lastActiveAt"], 24);
        assert_eq!(parsed["other"]["extension"], true);
        input["identity"] = Value::Null;
        input["now"] = json!(36);
        assert!(snapshot(&db, &input).is_err());
        assert_eq!(
            state(&db, "profile.devices").map_err(|e| e.message)?,
            Some(registry)
        );
        Ok(())
    }
}
