//! The host validates the complete experiment schema. Compare its revision
//! again under the writer lock, including after memory capture on purge.
use super::{EXPERIMENT_STORE_KEY, OpResult, experiment_revision, failed, req_str, sql_failed};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(super) fn experiments(conn: &Connection) -> OpResult<Option<String>> {
    conn.query_row(
        "SELECT value FROM app_state WHERE key=?",
        [EXPERIMENT_STORE_KEY],
        |row| row.get(0),
    )
    .optional()
    .map_err(sql_failed)
}

fn eligible(conn: &Connection, id: &str, cutoff: &str) -> OpResult<Option<String>> {
    conn.query_row(
        "SELECT json_array(created_at, workspace_owner_incarnation) FROM threads
         WHERE id=? AND archived=1 AND COALESCE(archived_at,updated_at)<=?",
        params![id, cutoff],
        |r| r.get(0),
    )
    .optional()
    .map_err(sql_failed)
}

pub(super) fn inspect(conn: &Connection, input: &Value) -> OpResult<Value> {
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let identity = if input.get("threadId").is_some() {
        eligible(
            &tx,
            &req_str(input, "threadId")?,
            &req_str(input, "cutoff")?,
        )?
    } else {
        None
    };
    let raw = experiments(&tx)?;
    tx.commit().map_err(sql_failed)?;
    let protected = super::experiment::protected_ids(raw.as_deref())?;
    Ok(
        json!({"revision":experiment_revision(raw.as_deref()),"protectedThreadIds":protected,"identity":identity}),
    )
}

fn protected_ids(tx: &Transaction<'_>, input: &Value) -> OpResult<HashSet<String>> {
    let revision = req_str(input, "revision")?;
    let raw = experiments(tx)?;
    if experiment_revision(raw.as_deref()) != revision {
        return Err(failed("Experiment ownership changed during housekeeping"));
    }
    super::experiment::protected_ids(raw.as_deref())
}

pub(super) fn check_purge(tx: &Transaction<'_>, id: &str, input: &Value) -> OpResult<()> {
    let epoch = input["currentEpoch"]
        .as_i64()
        .ok_or_else(|| failed("Missing purge owner"))?;
    super::runtime_epoch::check_owner(tx, epoch)?;
    if protected_ids(tx, input)?.contains(id) {
        return Err(failed("Experiment owns this thread"));
    }
    if eligible(tx, id, &req_str(input, "cutoff")?)? != Some(req_str(input, "identity")?) {
        return Err(failed("Thread no longer eligible for purge"));
    }
    Ok(())
}

pub(super) fn archive(conn: &Connection, input: &Value) -> OpResult<Value> {
    let now = req_str(input, "now")?;
    let cutoff = req_str(input, "cutoff")?;
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let epoch = input["currentEpoch"]
        .as_i64()
        .ok_or_else(|| failed("Missing archive owner"))?;
    super::runtime_epoch::check_owner(&tx, epoch)?;
    let excluded = protected_ids(&tx, input)?;
    // RETURNING reports exactly the changed rows. A single JSON parameter
    // keeps large catalogs below SQLite's variable limit.
    let mut ids = tx
        .prepare_cached(
            "UPDATE threads SET archived=1,archived_at=?1
        WHERE done=1 AND archived=0 AND starred=0 AND COALESCE(done_at,updated_at)<=?2
        AND id NOT IN (SELECT value FROM json_each(?3)) RETURNING id",
        )
        .map_err(sql_failed)?
        .query_map(
            params![
                now,
                cutoff,
                serde_json::to_string(&excluded).map_err(|e| failed(e.to_string()))?
            ],
            |row| row.get::<_, String>(0),
        )
        .map_err(sql_failed)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    ids.sort_unstable();
    Ok(json!(ids))
}

#[cfg(test)]
mod tests {
    use super::super::{execute_op, tests::thread_fixture};
    use super::*;
    #[test]
    fn never_purges_a_changed_incarnation_or_after_ownership_changes() -> Result<(), String> {
        let db = thread_fixture()?;
        db.execute_batch(
            "UPDATE runtime_persistence_epoch SET epoch=3,armed=1;
            UPDATE threads SET done=1,done_at='2025',starred=0,archived=0;",
        )
        .map_err(|e| e.to_string())?;
        let mut request = json!({"threadId":"t1","currentEpoch":3,"cutoff":"2027","now":"2026"});
        assert!(archive(&db, &request).is_err());
        let raw = json!({"version":1,"state":{"experiments":{"e":{"id":"e","projectId":"p1","candidates":[
            {"threadId":"t1","agentKind":"codex","worktreeBranch":"a","worktreeOwnerToken":"a"},
            {"threadId":"t2","agentKind":"codex","worktreeBranch":"b","worktreeOwnerToken":"b"}
        ]}}}}).to_string();
        db.execute(
            "INSERT INTO app_state(key,value) VALUES(?,?)",
            params![EXPERIMENT_STORE_KEY, raw],
        )
        .map_err(|e| e.to_string())?;
        request["revision"] = json!(experiment_revision(Some(&raw)));
        assert_eq!(archive(&db, &request).map_err(|e| e.message)?, json!([]));
        db.execute("DELETE FROM app_state WHERE key=?", [EXPERIMENT_STORE_KEY])
            .map_err(|e| e.to_string())?;
        request["revision"] = json!(experiment_revision(None));
        assert_eq!(
            archive(&db, &request).map_err(|e| e.message)?,
            json!(["t1"])
        );
        let state = inspect(&db, &request).map_err(|e| e.message)?;
        request["identity"] = state["identity"].clone();
        let purge = |input: &Value| execute_op(&db, "delete_thread_reviewed", input);
        let mut input = json!({"threadId":"t1","housekeeping":request});
        db.execute(
            "INSERT INTO app_state(key,value) VALUES (?,'changed')",
            [EXPERIMENT_STORE_KEY],
        )
        .map_err(|e| e.to_string())?;
        assert!(purge(&input).is_err());
        assert!(archive(&db, &request).is_err());
        db.execute("DELETE FROM app_state WHERE key=?", [EXPERIMENT_STORE_KEY])
            .map_err(|e| e.to_string())?;
        db.execute_batch("UPDATE threads SET archived=0;")
            .map_err(|e| e.to_string())?;
        assert!(purge(&input).is_err());
        db.execute_batch("UPDATE threads SET archived=1,created_at='new';")
            .map_err(|e| e.to_string())?;
        assert!(purge(&input).is_err());
        input["housekeeping"]["identity"] =
            inspect(&db, &request).map_err(|e| e.message)?["identity"].clone();
        assert_eq!(
            purge(&input).map_err(|e| e.message)?,
            json!({"deletedIds":["t1"]})
        );
        Ok(())
    }
}
