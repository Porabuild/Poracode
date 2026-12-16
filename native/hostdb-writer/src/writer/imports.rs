//! The journal and provisional row are created in the same transaction.
//! Settlement requires the original marker. Neither abort nor owner recovery
//! may delete a reused id or a conversation continued outside the import.
use super::{OpResult, failed, req_str, sql_failed};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Value, json};

const LEGACY: &str = "host-session-import-pending:v1:";
const PREFIX: &str = "host-session-import-pending:v2:";

pub(super) fn validate(tx: &Transaction<'_>, thread: &Value) -> OpResult<()> {
    let created = req_str(thread, "createdAt")?;
    let source = &thread["config"]["importedFrom"];
    let path = req_str(source, "path")?;
    let agent = req_str(thread, "agentKind")?;
    let session = req_str(&thread["sessionRef"], "providerSessionId")?;
    if source["importedAt"] != created {
        return Err(failed("Invalid import timestamp"));
    }
    if find(tx, &path, &agent, &session)?.is_some() {
        return Err(failed("Session already imported"));
    }
    Ok(())
}

pub(super) fn begin(tx: &Transaction<'_>, id: &str) -> OpResult<String> {
    tx.query_row(
        "INSERT INTO app_state(key,value)
         SELECT ?,workspace_owner_incarnation FROM threads WHERE id=? RETURNING value",
        params![format!("{PREFIX}{id}"), id],
        |row| row.get(0),
    )
    .map_err(sql_failed)
}

fn find(db: &Connection, path: &str, agent: &str, session: &str) -> OpResult<Option<Value>> {
    db.query_row(
        "SELECT id,project_id,EXISTS(SELECT 1 FROM app_state WHERE key IN (?4||threads.id,?5||threads.id))
         FROM threads WHERE
          CASE WHEN json_valid(config) THEN json_extract(config,'$.importedFrom.path') END=?1
          OR (agent_kind=?2 AND CASE WHEN json_valid(session_ref)
            THEN json_extract(session_ref,'$.providerSessionId') END=?3)
         ORDER BY sort_order,rowid LIMIT 1",
        params![path,agent,session,PREFIX,LEGACY],
        |r| Ok(json!({"id":r.get::<_,String>(0)?,"projectId":r.get::<_,String>(1)?,"pending":r.get::<_,bool>(2)?}))
    ).optional().map_err(sql_failed)
}

/// Match the source, target and journal against one committed snapshot. The
/// save transaction repeats source validation to close the preflight race.
pub(super) fn inspect(db: &Connection, input: &Value) -> OpResult<Value> {
    let tx = db.unchecked_transaction().map_err(sql_failed)?;
    let project = req_str(input, "projectId")?;
    let project_exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?)",
            [project],
            |r| r.get(0),
        )
        .map_err(sql_failed)?;
    let thread_exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?)",
            [input["threadId"].as_str()],
            |r| r.get(0),
        )
        .map_err(sql_failed)?;
    let existing = if project_exists && !thread_exists {
        find(
            &tx,
            &req_str(input, "path")?,
            &req_str(input, "agentKind")?,
            &req_str(input, "providerSessionId")?,
        )?
    } else {
        None
    };
    tx.commit().map_err(sql_failed)?;
    Ok(json!({"projectExists":project_exists,"threadExists":thread_exists,"existing":existing}))
}

fn discard(tx: &Transaction<'_>, prefix: &str, id: Option<&str>) -> OpResult<usize> {
    tx.execute(
        "DELETE FROM threads WHERE id IN (
        SELECT substr(key,length(?1)+1) FROM app_state WHERE key GLOB ?2)
        AND (?3 IS NULL OR id=?3)
        AND EXISTS (SELECT 1 FROM app_state
          WHERE key=?1 || threads.id AND value=CASE WHEN ?4 THEN threads.created_at ELSE threads.workspace_owner_incarnation END
          AND CASE WHEN json_valid(threads.config)
            THEN json_extract(threads.config,'$.importedFrom.importedAt') END=threads.created_at)
        AND NOT EXISTS(SELECT 1 FROM thread_runtime_items
          WHERE thread_id=threads.id AND item_id NOT GLOB 'import-*')",
        params![prefix, format!("{prefix}*"), id, prefix == LEGACY],
    )
    .map_err(sql_failed)
}

pub(super) fn recover(tx: &Transaction<'_>) -> OpResult<()> {
    // Old profiles contain timestamp-only markers. New imports also
    // distinguish rows restored under the same ID and creation timestamp.
    for prefix in [LEGACY, PREFIX] {
        discard(tx, prefix, None)?;
        tx.execute(
            "DELETE FROM app_state WHERE key GLOB ?",
            [format!("{prefix}*")],
        )
        .map_err(sql_failed)?;
    }
    Ok(())
}

pub(super) fn settle(db: &Connection, input: &Value) -> OpResult<Value> {
    let id = req_str(input, "threadId")?;
    let key = format!("{PREFIX}{id}");
    let owner = req_str(input, "owner")?;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let deleted = match req_str(input, "action")?.as_str() {
        "abort" => discard(&tx, PREFIX, Some(&id))? == 1,
        "complete" => {
            let owned=tx.query_row("SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1 AND workspace_owner_incarnation=?2
                AND CASE WHEN json_valid(config) THEN json_extract(config,'$.importedFrom.importedAt') END=created_at)",
                params![id, owner],|r|r.get::<_,bool>(0)).map_err(sql_failed)?;
            if !owned {
                return Err(failed("Import target changed"));
            }
            false
        }
        _ => return Err(failed("Unknown import action")),
    };
    if tx
        .execute(
            "DELETE FROM app_state WHERE key=? AND value=?",
            params![key, owner],
        )
        .map_err(sql_failed)?
        != 1
    {
        return Err(failed("Session import marker changed"));
    }
    tx.commit().map_err(sql_failed)?;
    Ok(json!({"deleted":deleted}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::writer::{save_host_thread, tests::thread_fixture};

    fn start(db: &Connection, id: &str) -> OpResult<Value> {
        save_host_thread(
            db,
            &json!({"kind":"import","expected":null,"sortOrder":-1,
            "thread":{"id":id,"projectId":"p1","title":"Imported","agentKind":"claude",
            "config":{"model":"m","importedFrom":{"path":"source","importedAt":"now"}},
            "sessionRef":{"providerSessionId":"external","discoveredAt":"now"},
            "status":"inactive","attention":"none","createdAt":"now","updatedAt":"now"}}),
        )
    }

    #[test]
    fn import_collision_and_late_abort_preserve_the_first_owner() -> Result<(), String> {
        let db = thread_fixture()?;
        let saved = start(&db, "first").map_err(|e| e.message)?;
        assert!(start(&db, "second").is_err());
        let mut input = json!({"threadId":"first","owner":"wrong","action":"abort"});
        assert!(settle(&db, &input).is_err());
        let source = json!({"projectId":"p1","path":"source","agentKind":"claude","providerSessionId":"external"});
        let state = inspect(&db, &source).map_err(|e| e.message)?;
        assert_eq!(
            state["existing"],
            json!({"id":"first","projectId":"p1","pending":true})
        );
        input["owner"] = saved["owner"].clone();
        input["action"] = json!("complete");
        settle(&db, &input).map_err(|e| e.message)?;
        input["action"] = json!("abort");
        assert!(settle(&db, &input).is_err());
        db.query_row("SELECT 1 FROM threads WHERE id='first'", [], |_| Ok(()))
            .map_err(|e| e.to_string())
    }

    #[test]
    fn replacement_with_same_timestamp_survives_recovery() -> Result<(), String> {
        let mut db = thread_fixture()?;
        let saved = start(&db, "first").map_err(|e| e.message)?;
        db.execute_batch("CREATE TEMP TABLE prior AS SELECT * FROM threads WHERE id='first';
            DELETE FROM threads WHERE id='first';
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
            SELECT id,project_id,title,agent_kind,config,status,attention,created_at,updated_at FROM prior;")
            .map_err(|e|e.to_string())?;
        assert!(
            settle(
                &db,
                &json!({"threadId":"first","owner":saved["owner"],"action":"complete"})
            )
            .is_err()
        );
        let tx = db.transaction().map_err(|e| e.to_string())?;
        recover(&tx).map_err(|e| e.message)?;
        tx.query_row("SELECT 1 FROM threads WHERE id='first'", [], |_| Ok(()))
            .map_err(|e| e.to_string())
    }

    #[test]
    fn import_row_failure_rolls_back_the_marker() -> Result<(), String> {
        let db = thread_fixture()?;
        db.execute_batch(
            "CREATE TRIGGER deny BEFORE INSERT ON threads BEGIN SELECT RAISE(ABORT,'fail'); END;",
        )
        .map_err(|e| e.to_string())?;
        assert!(start(&db, "new").is_err());
        let markers: i64 = db
            .query_row(
                "SELECT count(*) FROM app_state WHERE key=?",
                [format!("{PREFIX}new")],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(markers, 0);
        Ok(())
    }
}
