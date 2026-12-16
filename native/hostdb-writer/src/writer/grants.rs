//! Durable exact-reference grants. A pending delivery never grants access.
//! The host validates the canonical public reference before submitting it.
use super::{OpResult, failed, req_str, sql_failed};
use rusqlite::{Connection, Transaction, TransactionBehavior, params};
use serde_json::Value;

pub(super) fn discard_pending(db: &Connection, id: Option<&str>) -> OpResult<()> {
    db.execute(
        "DELETE FROM thread_cross_host_read_grants WHERE state='pending'
       AND (?1 IS NULL OR receiving_thread_id=?1)",
        [id],
    )
    .map_err(sql_failed)?;
    Ok(())
}

pub(super) fn grants(db: &Connection, input: &Value) -> OpResult<Value> {
    let action = req_str(input, "action")?;
    if action == "reset" {
        discard_pending(db, None)?;
        return Ok(Value::Null);
    }
    let thread = req_str(input, "receivingThreadId")?;
    match action.as_str() {
        "read" => {
            return db
                .query_row(
                    "SELECT CASE MAX(state='active') WHEN 1 THEN 'active' WHEN 0 THEN 'pending'
                ELSE 'missing' END FROM thread_cross_host_read_grants
                WHERE receiving_thread_id=? AND foreign_thread_ref=?",
                    params![thread, req_str(input, "reference")?],
                    |r| r.get(0).map(Value::String),
                )
                .map_err(sql_failed);
        }
        "retire" => discard_pending(db, Some(&thread))?,
        "grant" => {
            let grant = req_str(input, "grantId")?;
            let item = req_str(input, "sourceItemId")?;
            let created = req_str(input, "createdAt")?;
            let references = input["references"]
                .as_array()
                .ok_or_else(|| failed("Invalid cross-host references"))?;
            let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)
                .map_err(sql_failed)?;
            let mut insert=tx.prepare("INSERT INTO thread_cross_host_read_grants
                (receiving_thread_id,foreign_thread_ref,source_host_id,source_thread_id,source_item_id,grant_id,state,created_at)
                SELECT ?1,?2,?3,?4,?5,?6,'pending',?7 WHERE NOT EXISTS(SELECT 1 FROM threads WHERE id=?2)
                ON CONFLICT(receiving_thread_id,foreign_thread_ref,grant_id) DO NOTHING").map_err(sql_failed)?;
            for source in references {
                insert
                    .execute(params![
                        thread,
                        req_str(source, "reference")?,
                        req_str(source, "sourceHostId")?,
                        req_str(source, "sourceThreadId")?,
                        item,
                        grant,
                        created
                    ])
                    .map_err(sql_failed)?;
            }
            drop(insert);
            tx.commit().map_err(sql_failed)?;
        }
        "activate" | "revoke" => {
            let sql = if action == "activate" {
                "UPDATE thread_cross_host_read_grants SET state='active'
                WHERE receiving_thread_id=? AND grant_id=? AND state='pending'"
            } else {
                "DELETE FROM thread_cross_host_read_grants
                WHERE receiving_thread_id=? AND grant_id=? AND state='pending'"
            };
            db.execute(sql, params![thread, req_str(input, "grantId")?])
                .map_err(sql_failed)?;
        }
        _ => return Err(failed("Unknown cross-host grant action")),
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::writer::tests::thread_fixture;
    use serde_json::json;

    #[test]
    fn cross_host_grant_batch_rolls_back_and_skips_local_ids() -> Result<(), String> {
        let db = thread_fixture()?;
        let mut input = json!({"action":"grant","receivingThreadId":"t1","sourceItemId":"i","grantId":"g","createdAt":"now",
            "references":[{"reference":"foreign","sourceHostId":"h","sourceThreadId":"t"},{}]});
        assert!(grants(&db, &input).is_err());
        let read = |reference: &str| {
            grants(
                &db,
                &json!({"action":"read","receivingThreadId":"t1","reference":reference}),
            )
            .map_err(|e| e.message)
        };
        assert_eq!(read("foreign")?, "missing");
        input["references"][1] = json!({"reference":"t1","sourceHostId":"h","sourceThreadId":"t"});
        grants(&db, &input).map_err(|e| e.message)?;
        assert_eq!(read("foreign")?, "pending");
        assert_eq!(read("t1")?, "missing");
        discard_pending(&db, None).map_err(|e| e.message)?;
        input["action"] = json!("activate");
        grants(&db, &input).map_err(|e| e.message)?;
        assert_eq!(read("foreign")?, "missing");
        Ok(())
    }
}
