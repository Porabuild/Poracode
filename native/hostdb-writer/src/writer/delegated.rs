//! Capture the retired generation once, before supervisor replacement.
//! A retry can narrow the captured IDs but can never discover newer runs.
use super::{OpResult, cluster2, failed, req_str, sql_failed};
use crate::reader::{payload_is_mcp_tool, payload_is_sub_agent_tool};
use indexmap::{IndexMap, IndexSet};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Map, Value, json};

const INVENTORY: &str = "SELECT thread_id, item_id, payload FROM thread_runtime_items
   WHERE type = 'tool_call' AND (state != 'completed' OR
   (?1 AND (instr(payload,'running') > 0 OR instr(payload,char(92)||'u') > 0)
    AND CASE WHEN json_valid(payload) THEN json_extract(payload,'$.status') END = 'running'))";

fn orphan(payload: &Map<String, Value>) -> bool {
    if matches!(
        payload.get("status").and_then(Value::as_str),
        Some("success" | "error")
    ) {
        return false;
    }
    if payload.get("isCrossagent") == Some(&Value::Bool(true)) {
        return !payload_is_mcp_tool(payload)
            && payload
                .get("crossagentStatus")
                .is_none_or(|status| status == "running");
    }
    payload_is_sub_agent_tool(payload)
}

type Inventory = IndexMap<String, IndexSet<String>>;

fn capture_if_running(ids: &mut Inventory, thread: &str, item: &str, payload: &Map<String, Value>) {
    if orphan(payload) {
        ids.entry(thread.into()).or_default().insert(item.into());
    }
}

// Keep only rows needed by pending patches. A pending terminal update does
// not remove an earlier candidate: that thread still needs a prefix flush.
pub(super) fn capture(conn: &Connection, input: &Value) -> OpResult<Value> {
    let legacy = input["includeLegacyCompleted"]
        .as_bool()
        .ok_or_else(|| failed("Missing boot mode"))?;
    let pending = input["pending"]
        .as_array()
        .ok_or_else(|| failed("Missing pending starts and updates"))?;
    let mut patches = IndexMap::new();
    for event in pending {
        let key = (req_str(event, "threadId")?, req_str(event, "itemId")?);
        patches.entry(key).or_insert_with(Vec::new).push(event);
    }
    let mut ids = Inventory::new();
    let mut statement = conn.prepare_cached(INVENTORY).map_err(sql_failed)?;
    let mut rows = statement.query([legacy]).map_err(sql_failed)?;
    while let Some(row) = rows.next().map_err(sql_failed)? {
        let key = (
            row.get::<_, String>(0).map_err(sql_failed)?,
            row.get::<_, String>(1).map_err(sql_failed)?,
        );
        let payload = row
            .get_ref(2)
            .map_err(sql_failed)?
            .as_bytes()
            .ok()
            .and_then(|raw| serde_json::from_slice::<Map<String, Value>>(raw).ok())
            .unwrap_or_default();
        capture_if_running(&mut ids, &key.0, &key.1, &payload);
        if let Some(events) = patches.swap_remove(&key) {
            overlay(&mut ids, key, Some(payload), events);
        }
    }
    for (key, events) in patches {
        overlay(&mut ids, key, None, events);
    }
    Ok(Value::Array(
        ids.into_iter()
            .map(|(thread, item_ids)| {
                json!({
                    "threadId":thread,"itemIds":item_ids.into_iter().collect::<Vec<_>>()
                })
            })
            .collect(),
    ))
}

fn overlay(
    ids: &mut Inventory,
    (thread, item): (String, String),
    mut payload: Option<Map<String, Value>>,
    events: Vec<&Value>,
) {
    for event in events {
        let patch = event["payload"].as_object();
        match event["type"].as_str() {
            Some("item.started") if event["itemType"] == "tool_call" => {
                payload = Some(patch.cloned().unwrap_or_default())
            }
            Some("item.updated") => {
                if let (Some(current), Some(patch)) = (&mut payload, patch) {
                    current.extend(patch.clone());
                }
            }
            _ => continue,
        }
        if let Some(current) = &payload {
            capture_if_running(ids, &thread, &item, current);
        }
    }
}

fn interrupt(payload: &mut Map<String, Value>, message: &str) {
    let cross = payload.get("isCrossagent") == Some(&Value::Bool(true));
    payload.insert("status".into(), json!("error"));
    if matches!(
        payload.get("subAgentStatus").and_then(Value::as_str),
        Some("running" | "paused")
    ) {
        payload.insert("subAgentStatus".into(), json!("failed"));
    }
    if cross {
        payload.insert("crossagentStatus".into(), json!("failed"));
    }
    payload.entry("result").or_insert_with(|| {
        if cross {
            json!(message)
        } else {
            json!({"error":message})
        }
    });
}

pub(super) fn settle(conn: &Connection, input: &Value) -> OpResult<Value> {
    let thread = req_str(input, "threadId")?;
    let message = req_str(input, "message")?;
    let ids = input["itemIds"]
        .as_array()
        .ok_or_else(|| failed("Missing delegated item ids"))?;
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    match input.get("currentEpoch") {
        Some(Value::Null) => {
            // A direct file fixture may run before any runtime has armed.
            let armed: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM runtime_persistence_epoch WHERE id=1 AND armed=1)",
                    [],
                    |r| r.get(0),
                )
                .map_err(sql_failed)?;
            if armed {
                return Err(failed("Cannot settle another runtime's delegated runs"));
            }
        }
        Some(value) => super::runtime_epoch::check_owner(
            &tx,
            value
                .as_i64()
                .ok_or_else(|| failed("Invalid runtime epoch"))?,
        )?,
        None => return Err(failed("Missing runtime epoch")),
    }
    let mut events = Vec::new();
    let mut budget = crate::reader::INLINE_IMAGE_RESPONSE_BUDGET;
    {
        let mut query = tx
            .prepare_cached(
                "SELECT state,payload FROM thread_runtime_items
            WHERE thread_id=? AND item_id=? AND type='tool_call'",
            )
            .map_err(sql_failed)?;
        let mut seen = std::collections::HashSet::new();
        for id in ids {
            let id = id
                .as_str()
                .ok_or_else(|| failed("Invalid delegated item id"))?;
            if !seen.insert(id) {
                continue;
            }
            let Some((state, Some(raw))) = query
                .query_row(params![thread, id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
                })
                .optional()
                .map_err(sql_failed)?
            else {
                continue;
            };
            let Ok(mut payload) = serde_json::from_str::<Map<String, Value>>(&raw) else {
                continue;
            };
            if (state == "completed" && payload.get("status").is_none_or(|s| s != "running"))
                || !orphan(&payload)
            {
                continue;
            }
            interrupt(&mut payload, &message);
            let mut payload = Value::Object(payload);
            if raw.contains(crate::reader::INLINE_IMAGE_STUB_MARKER)
                && crate::reader::inline_images::rehydrate(
                    &tx,
                    &thread,
                    id,
                    &mut payload,
                    &mut budget,
                )?
                .is_none()
            {
                return Err(failed(
                    "Delegated recovery exceeded the image response budget",
                ));
            }
            events.push(
                json!({"type":"item.completed","threadId":thread,"itemId":id,"payload":payload}),
            );
        }
    }
    // Use the standard writer for payload origins, image references and ledger.
    if !events.is_empty() {
        cluster2::apply_unattributed_events(&tx, &thread, &events)?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Array(events))
}

#[cfg(test)]
mod tests {
    use super::super::tests::thread_fixture;
    use super::*;

    fn insert(db: &Connection, id: &str, state: &str, payload: &Value) -> Result<(), String> {
        db.execute("INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams)
            VALUES('t1',?,0,'tool_call',?,?,'{}')",params![id,state,payload.to_string()]).map_err(|e|e.to_string())?;
        Ok(())
    }
    fn scan(db: &Connection, legacy: bool, pending: Value) -> Result<Value, String> {
        capture(
            db,
            &json!({"includeLegacyCompleted":legacy,"pending":pending}),
        )
        .map_err(|e| e.message)
    }
    #[test]
    fn indexed_inventory_overlays_retired_events_and_ignores_raw_mcp() -> Result<(), String> {
        let db = thread_fixture()?;
        db.execute_batch("CREATE INDEX IF NOT EXISTS idx_runtime_items_tool_calls ON thread_runtime_items(thread_id) WHERE type='tool_call';").map_err(|e|e.to_string())?;
        let plan: String = db
            .query_row(&format!("EXPLAIN QUERY PLAN {INVENTORY}"), [true], |r| {
                r.get(3)
            })
            .map_err(|e| e.to_string())?;
        assert!(
            plan.contains("USING INDEX idx_runtime_items_tool_calls"),
            "{plan}"
        );
        for (id, payload) in [
            ("raw", json!({"name":"mcp__tools__Agent","isSubAgent":true})),
            (
                "custom",
                json!({"name":"tools-mcp-server-Agent","isCrossagent":true}),
            ),
            ("opaque", json!({"serverId":"tools","isSubAgent":true})),
            (
                "underscore",
                json!({"name":"mcp____tools__Agent","isCrossagent":true}),
            ),
            (
                "done",
                json!({"name":"Agent","isCrossagent":true,"crossagentStatus":"cancelled"}),
            ),
            ("late", json!({"name":"Agent","status":"running"})),
        ] {
            insert(&db, id, "started", &payload)?;
        }
        insert(
            &db,
            "legacy",
            "completed",
            &json!({"name":"Workflow","status":"running"}),
        )?;
        assert_eq!(scan(&db, false, json!([]))?, json!([]));
        assert_eq!(
            scan(&db, true, json!([]))?,
            json!([{"threadId":"t1","itemIds":["legacy"]}])
        );
        let pending = json!([
            {"threadId":"t1","itemId":"late","type":"item.updated","payload":{"args":{"agent_type":"worker"}}},
            {"threadId":"t1","itemId":"new","type":"item.started","itemType":"tool_call","payload":{"name":"Agent"}},
            {"threadId":"t1","itemId":"new","type":"item.updated","payload":{"isSubAgent":true}},
            {"threadId":"t1","itemId":"new","type":"item.updated","payload":{"status":"success"}},
            {"threadId":"t1","itemId":"absent","type":"item.updated","payload":{"isSubAgent":true}}
        ]);
        assert_eq!(
            scan(&db, false, pending)?,
            json!([{"threadId":"t1","itemIds":["late","new"]}])
        );
        Ok(())
    }

    #[test]
    fn settlement_rechecks_ids_and_rolls_back_the_entire_thread() -> Result<(), String> {
        let db = thread_fixture()?;
        for id in ["old", "other", "new"] {
            insert(
                &db,
                id,
                "started",
                &json!({"name":"Delegate","status":"running","isSubAgent":true,"result":null}),
            )?;
        }
        insert(
            &db,
            "ended",
            "completed",
            &json!({"name":"Workflow","status":"success"}),
        )?;
        db.execute_batch("UPDATE runtime_persistence_epoch SET epoch=4,armed=1;
        CREATE TRIGGER fail_late BEFORE UPDATE ON thread_runtime_items WHEN NEW.item_id='other' BEGIN SELECT RAISE(ABORT,'late'); END;").map_err(|e|e.to_string())?;
        let mut input = json!({"threadId":"t1","currentEpoch":4,"message":"stopped","itemIds":["old","other","ended","old","missing"]});
        assert!(settle(&db, &input).is_err());
        db.execute_batch("DROP TRIGGER fail_late;")
            .map_err(|e| e.to_string())?;
        input["currentEpoch"] = json!(3);
        assert!(settle(&db, &input).is_err());
        input["currentEpoch"] = Value::Null;
        assert!(settle(&db, &input).is_err());
        input["currentEpoch"] = json!(4);
        let events = settle(&db, &input).map_err(|e| e.message)?;
        assert_eq!(events.as_array().map(Vec::len), Some(2));
        assert_eq!(events[0]["itemId"], "old");
        assert_eq!(events[0]["payload"].get("result"), Some(&Value::Null));
        assert_eq!(events[1]["itemId"], "other");
        assert_eq!(settle(&db, &input).map_err(|e| e.message)?, json!([]));
        assert_eq!(
            scan(&db, true, json!([]))?,
            json!([{"threadId":"t1","itemIds":["new"]}])
        );
        Ok(())
    }
}
