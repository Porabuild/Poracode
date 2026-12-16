//! Once-per-owner maintenance. Neither validation, migration tools nor a
//! secondary connection may retire receipts or discard provisional imports.
use super::{OpResult, sql_failed};
use rusqlite::{Connection, Transaction};
use serde_json::{Value, json};

const DAY_MS: i64 = 86_400_000;

fn prune_images(tx: &Transaction<'_>) -> OpResult<usize> {
    tx.execute(
        "DELETE FROM runtime_inline_image_blobs WHERE blob_hash IN (
        SELECT b.blob_hash FROM runtime_inline_image_blobs b
        LEFT JOIN thread_runtime_item_image_refs r ON r.blob_hash=b.blob_hash
        WHERE r.blob_hash IS NULL LIMIT 256)",
        [],
    )
    .map_err(sql_failed)
}

pub(super) fn prepare(tx: &Transaction<'_>, now: i64) -> OpResult<()> {
    super::imports::recover(tx)?;
    super::grants::discard_pending(tx, None)?;
    let cutoff = now - 30 * DAY_MS;
    tx.execute(
        "DELETE FROM usage_events WHERE ts < ?",
        [now - 730 * DAY_MS],
    )
    .map_err(sql_failed)?;
    tx.execute(
        "DELETE FROM remote_command_receipts WHERE updated_at < ?",
        [cutoff],
    )
    .map_err(sql_failed)?;
    // The interrupted command might already have had external effects.
    tx.execute("UPDATE remote_command_receipts SET state='uncertain',updated_at=? WHERE state='in_progress'",[now]).map_err(sql_failed)?;
    tx.execute(
        "DELETE FROM checkpoint_revert_operations WHERE outcome!='running' AND updated_at < ?",
        [cutoff],
    )
    .map_err(sql_failed)?;
    prune_images(tx)?;
    Ok(())
}

// Incremental vacuum emits one row per page. Step to completion, and never
// force a blocking database rebuild on non-incremental legacy profiles.
pub(super) fn reclaim_pages(conn: &Connection) -> OpResult<i64> {
    let mut reclaimed = 0;
    if conn
        .pragma_query_value(None, "auto_vacuum", |r| r.get::<_, i64>(0))
        .map_err(sql_failed)?
        == 2
    {
        let free = || {
            conn.pragma_query_value(None, "freelist_count", |r| r.get::<_, i64>(0))
                .map_err(sql_failed)
        };
        let before = free()?;
        if before > 0 {
            let mut stmt = conn
                .prepare("PRAGMA incremental_vacuum(1024)")
                .map_err(sql_failed)?;
            let mut rows = stmt.query([]).map_err(sql_failed)?;
            while rows.next().map_err(sql_failed)?.is_some() {}
            reclaimed = (before - free()?).max(0);
        }
    }
    conn.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()))
        .map_err(sql_failed)?;
    conn.execute_batch("PRAGMA shrink_memory")
        .map_err(sql_failed)?;
    Ok(reclaimed)
}

pub(super) fn reclaim(conn: &Connection) -> OpResult<Value> {
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let deleted = prune_images(&tx)?;
    tx.commit().map_err(sql_failed)?;
    let pages = reclaim_pages(conn)?;
    Ok(json!({"deletedOrphanBlobs":deleted,"reclaimedFreelistPages":pages}))
}

#[cfg(test)]
mod tests {
    use super::super::{runtime_epoch::RuntimeEpoch, tests::thread_fixture};
    use super::*;
    fn count(conn: &Connection, sql: &str) -> Result<i64, String> {
        conn.query_row(sql, [], |r| r.get(0))
            .map_err(|e| e.to_string())
    }

    #[test]
    fn owner_preparation_is_atomic_and_idempotent() -> Result<(), String> {
        let db = thread_fixture()?;
        db.execute_batch("INSERT INTO usage_events(ts,kind,value) VALUES (1,'tokens_v2',1);
        INSERT INTO remote_command_receipts(command_id,route,state,created_at,updated_at) VALUES
          ('expired','r','completed',1,1),('live','r','in_progress',1,unixepoch()*1000);
        INSERT INTO checkpoint_revert_operations(operation_key,thread_id,checkpoint_item_id,num_turns,provider_phase,files_phase,truncate_phase,outcome,created_at,updated_at)
          VALUES ('running','t1','item',1,'pending','pending','pending','running',1,1),
          ('finished','t1','item',1,'failed','failed','pending','failed',1,1);
        CREATE TRIGGER fail_epoch BEFORE UPDATE ON runtime_persistence_epoch BEGIN SELECT RAISE(ABORT,'denied'); END;
        ").map_err(|e|e.to_string())?;
        let mut owner = RuntimeEpoch::default();
        assert!(owner.arm(&db).is_err());
        assert_eq!(count(&db, "SELECT count(*) FROM usage_events")?, 1);
        assert_eq!(
            count(&db, "SELECT count(*) FROM remote_command_receipts")?,
            2
        );
        assert_eq!(
            count(&db, "SELECT count(*) FROM checkpoint_revert_operations")?,
            2
        );
        db.execute_batch("DROP TRIGGER fail_epoch")
            .map_err(|e| e.to_string())?;
        owner.arm(&db).map_err(|e| e.message)?;
        assert_eq!(count(&db, "SELECT count(*) FROM usage_events")?, 0);
        assert_eq!(
            count(&db, "SELECT count(*) FROM remote_command_receipts")?,
            1
        );
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM remote_command_receipts WHERE command_id='live' AND state='uncertain'"
            )?,
            1
        );
        assert_eq!(
            count(&db, "SELECT count(*) FROM checkpoint_revert_operations")?,
            1
        );
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM checkpoint_revert_operations WHERE outcome='running'"
            )?,
            1
        );
        db.execute_batch("UPDATE remote_command_receipts SET state='in_progress'")
            .map_err(|e| e.to_string())?;
        owner.arm(&db).map_err(|e| e.message)?;
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM remote_command_receipts WHERE state='in_progress'"
            )?,
            1
        );
        Ok(())
    }

    #[test]
    fn import_recovery_protects_reused_ids_and_continued_threads() -> Result<(), String> {
        for (marker, config, item, expected) in [
            (
                "today",
                r#"{"importedFrom":{"importedAt":"today"}}"#,
                "import-a",
                0,
            ),
            (
                "today",
                r#"{"importedFrom":{"importedAt":"today"}}"#,
                "actual-user",
                1,
            ),
            (
                "old",
                r#"{"importedFrom":{"importedAt":"today"}}"#,
                "import-a",
                1,
            ),
            (
                "today",
                r#"{"importedFrom":{"importedAt":"old"}}"#,
                "import-a",
                1,
            ),
            ("today", "{}", "import-a", 1),
        ] {
            let db = thread_fixture()?;
            db.execute("UPDATE threads SET created_at='today', config=?", [config])
                .map_err(|e| e.to_string())?;
            db.execute("INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state) VALUES('t1',?,0,'user_message','completed')",[item]).map_err(|e|e.to_string())?;
            db.execute(
                "INSERT INTO app_state(key,value) VALUES('host-session-import-pending:v1:t1',?)",
                [marker],
            )
            .map_err(|e| e.to_string())?;
            RuntimeEpoch::default().arm(&db).map_err(|e| e.message)?;
            assert_eq!(count(&db, "SELECT count(*) FROM threads")?, expected);
            assert_eq!(
                count(
                    &db,
                    "SELECT count(*) FROM app_state WHERE key GLOB 'host-session-import-pending:v1:*'"
                )?,
                0
            );
        }
        Ok(())
    }

    #[test]
    fn reclamation_is_bounded_and_keeps_referenced_images() -> Result<(), String> {
        let db = thread_fixture()?;
        db.execute_batch("
          WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<258)
          INSERT INTO runtime_inline_image_blobs(blob_hash,encoding,mime,raw_bytes,inline_utf8_bytes)
            SELECT printf('%064d',i),'raw_base64','image/png',x'01',4 FROM n;
          INSERT INTO thread_runtime_items(thread_id,item_id,type,position,state)
            VALUES('t1','one','tool_call',1,'completed');
          INSERT INTO thread_runtime_item_image_refs(thread_id,item_id,path_json,blob_hash)
            VALUES('t1','one','[1]',printf('%064d',1));
        ").map_err(|e|e.to_string())?;
        let first = reclaim(&db).map_err(|e| e.message)?;
        assert_eq!(first["deletedOrphanBlobs"], 256);
        assert_eq!(
            reclaim(&db).map_err(|e| e.message)?["deletedOrphanBlobs"],
            1
        );
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM runtime_inline_image_blobs WHERE blob_hash=printf('%064d',1)"
            )?,
            1
        );
        Ok(())
    }
}
