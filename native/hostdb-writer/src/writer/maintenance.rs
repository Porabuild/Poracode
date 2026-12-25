//! Once-per-owner maintenance. Neither validation, migration tools nor a
//! secondary connection may retire receipts or discard provisional imports.
use super::{OpResult, sql_failed};
use rusqlite::{Connection, Transaction};
use serde_json::{Value, json};
use std::path::Path;

const DAY_MS: i64 = 86_400_000;
const COMPACT_INCREMENTAL_BATCH_PAGES: i64 = 4096;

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

fn read_pragma_i64(conn: &Connection, name: &str) -> OpResult<i64> {
    conn.pragma_query_value(None, name, |r| r.get::<_, i64>(0))
        .map_err(sql_failed)
}

fn incremental_vacuum_step(conn: &Connection, pages: i64) -> OpResult<i64> {
    let before = read_pragma_i64(conn, "freelist_count")?;
    if before <= 0 {
        return Ok(0);
    }
    // Incremental vacuum emits one row per page; drain the statement to completion.
    let mut stmt = conn
        .prepare(&format!("PRAGMA incremental_vacuum({pages})"))
        .map_err(sql_failed)?;
    let mut rows = stmt.query([]).map_err(sql_failed)?;
    while rows.next().map_err(sql_failed)?.is_some() {}
    Ok((before - read_pragma_i64(conn, "freelist_count")?).max(0))
}

// Keep online arm/reclaim non-blocking: never force a full VACUUM on legacy
// `auto_vacuum = NONE` profiles while holding the host DB lock. Legacy profiles
// are upgraded explicitly through `poracode-hostdb-writer --compact`.
pub(super) fn reclaim_pages(conn: &Connection) -> OpResult<i64> {
    let reclaimed = if read_pragma_i64(conn, "auto_vacuum")? == 2 {
        incremental_vacuum_step(conn, 1024)?
    } else {
        0
    };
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

/// Offline compaction entry point (`poracode-hostdb-writer --compact --database <path>`).
/// Fails closed if `db_path` does not exist, refuses newer/invalid schema versions
/// without writing, drains all orphan inline image blobs, upgrades legacy
/// `auto_vacuum = NONE` profiles to `INCREMENTAL` via a one-time `VACUUM` (or drains
/// incremental freelist pages), restores the original `journal_mode`, and performs
/// a single `TRUNCATE` WAL checkpoint whose `busy` status is reported.
pub fn compact_database(db_path: &Path) -> Result<Value, String> {
    if !db_path.is_file() {
        return Err(format!("database file not found: {}", db_path.display()));
    }
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    let original_mode: String = conn
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .unwrap_or_else(|_| "delete".to_string());
    let result = (|| -> OpResult<Value> {
        crate::migrations::migrate_on_connection(&conn)
            .map_err(|message| super::failed(&message))?;
        let page_size = read_pragma_i64(&conn, "page_size")?;
        let before_pages = read_pragma_i64(&conn, "page_count")?;
        let before_auto_vacuum = read_pragma_i64(&conn, "auto_vacuum")?;

        let mut deleted = 0usize;
        loop {
            let tx = conn.unchecked_transaction().map_err(sql_failed)?;
            let batch = prune_images(&tx)?;
            tx.commit().map_err(sql_failed)?;
            if batch == 0 {
                break;
            }
            deleted += batch;
        }

        let mut reclaimed = 0;
        if before_auto_vacuum == 0 {
            // Setting auto_vacuum = INCREMENTAL only takes effect on the next VACUUM.
            conn.execute_batch("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;")
                .map_err(sql_failed)?;
            let after_vacuum_pages = read_pragma_i64(&conn, "page_count")?;
            reclaimed = (before_pages - after_vacuum_pages).max(0);
        } else if before_auto_vacuum == 2 {
            let max_steps = (before_pages / COMPACT_INCREMENTAL_BATCH_PAGES).saturating_add(4);
            for _ in 0..max_steps {
                let step = incremental_vacuum_step(&conn, COMPACT_INCREMENTAL_BATCH_PAGES)?;
                if step == 0 {
                    break;
                }
                reclaimed += step;
            }
        }

        let after_pages = read_pragma_i64(&conn, "page_count")?;
        let after_auto_vacuum = read_pragma_i64(&conn, "auto_vacuum")?;
        let checkpoint_busy: i64 = conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
            .map_err(sql_failed)?;
        if !original_mode.eq_ignore_ascii_case("wal") {
            let _ = conn.pragma_update(None, "journal_mode", &original_mode);
        }
        let _ = conn.execute_batch("PRAGMA shrink_memory;");
        Ok(json!({
            "beforeBytes": before_pages.saturating_mul(page_size),
            "afterBytes": after_pages.saturating_mul(page_size),
            "reclaimedPages": reclaimed,
            "autoVacuum": after_auto_vacuum,
            "deletedOrphanBlobs": deleted,
            "checkpointBusy": checkpoint_busy != 0,
        }))
    })();
    drop(conn);
    result.map_err(|e| e.message)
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

    fn seed_legacy_bloated_db(path: &Path) -> Result<(), String> {
        let conn = Connection::open(path).map_err(|e| e.to_string())?;
        // Materialize page 1 with auto_vacuum = NONE (like legacy better-sqlite3 profiles)
        // before running migrate_on_connection, which only sets INCREMENTAL on page_count == 0.
        conn.execute_batch(
            "PRAGMA auto_vacuum = NONE;
             CREATE TABLE _legacy_seed(id INTEGER);
             DROP TABLE _legacy_seed;",
        )
        .map_err(|e| e.to_string())?;
        crate::migrations::migrate_on_connection(&conn)?;
        conn.execute_batch(
            "INSERT INTO usage_events(ts,kind,value)
             WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<=2000)
             SELECT i, 'tokens_v2', i FROM n;
             INSERT INTO app_state(key,value) VALUES ('keep_key','keep_value')
             ON CONFLICT(key) DO UPDATE SET value='keep_value';
             DELETE FROM usage_events;",
        )
        .map_err(|e| e.to_string())?;
        assert_eq!(
            read_pragma_i64(&conn, "auto_vacuum").map_err(|e| e.message)?,
            0
        );
        let free = read_pragma_i64(&conn, "freelist_count").map_err(|e| e.message)?;
        assert!(
            free > 0,
            "expected freelist pages after deleting usage_events"
        );
        drop(conn);
        Ok(())
    }

    #[test]
    fn online_reclaim_stays_non_blocking_on_legacy_non_incremental_db() -> Result<(), String> {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let path = dir.path().join("legacy-online.sqlite");
        seed_legacy_bloated_db(&path)?;
        let conn = crate::migrations::open_and_migrate(&path)?;
        let reclaimed = reclaim_pages(&conn).map_err(|e| e.message)?;
        assert_eq!(reclaimed, 0);
        assert_eq!(
            read_pragma_i64(&conn, "auto_vacuum").map_err(|e| e.message)?,
            0
        );
        Ok(())
    }

    #[test]
    fn compact_database_upgrades_legacy_db_preserves_pragmas_and_is_idempotent()
    -> Result<(), String> {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let path = dir.path().join("compact-legacy.sqlite");
        seed_legacy_bloated_db(&path)?;
        let report = compact_database(&path)?;
        assert_eq!(report["autoVacuum"], 2);
        assert_eq!(report["checkpointBusy"], false);
        assert!(report["reclaimedPages"].as_i64().unwrap_or(0) > 0);
        assert!(
            report["afterBytes"].as_i64().unwrap_or(i64::MAX)
                < report["beforeBytes"].as_i64().unwrap_or(0)
        );
        let conn = Connection::open(&path).map_err(|e| e.to_string())?;
        assert_eq!(
            read_pragma_i64(&conn, "auto_vacuum").map_err(|e| e.message)?,
            2
        );
        assert_eq!(
            read_pragma_i64(&conn, "freelist_count").map_err(|e| e.message)?,
            0
        );
        let mode: String = conn
            .pragma_query_value(None, "journal_mode", |r| r.get(0))
            .map_err(|e| e.to_string())?;
        assert_eq!(mode, "delete");
        let kept: String = conn
            .query_row(
                "SELECT value FROM app_state WHERE key='keep_key'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(kept, "keep_value");
        drop(conn);
        // Second compact runs the incremental path cleanly with 0 reclaimed pages.
        let second = compact_database(&path)?;
        assert_eq!(second["autoVacuum"], 2);
        assert_eq!(second["reclaimedPages"], 0);
        Ok(())
    }

    #[test]
    fn compact_database_drains_all_orphan_blobs_and_incremental_freelist() -> Result<(), String> {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let path = dir.path().join("compact-incremental.sqlite");
        let conn = crate::migrations::open_and_migrate(&path)?;
        conn.execute_batch(
            "INSERT INTO projects(id,name,location_kind,created_at) VALUES ('p1','test','local','t');
             INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
               VALUES ('t1','p1','t','cursor','{}','idle','none','t','t');
             WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<301)
             INSERT INTO runtime_inline_image_blobs(blob_hash,encoding,mime,raw_bytes,inline_utf8_bytes)
               SELECT printf('%064d',i),'raw_base64','image/png',zeroblob(4096),4096 FROM n;
             INSERT INTO thread_runtime_items(thread_id,item_id,type,position,state)
               VALUES('t1','one','tool_call',1,'completed');
             INSERT INTO thread_runtime_item_image_refs(thread_id,item_id,path_json,blob_hash)
               VALUES('t1','one','[1]',printf('%064d',1));",
        )
        .map_err(|e| e.to_string())?;
        drop(conn);

        let report = compact_database(&path)?;
        assert_eq!(report["autoVacuum"], 2);
        assert_eq!(report["deletedOrphanBlobs"], 300);
        assert!(report["reclaimedPages"].as_i64().unwrap_or(0) > 0);
        let conn = Connection::open(&path).map_err(|e| e.to_string())?;
        assert_eq!(
            count(&conn, "SELECT count(*) FROM runtime_inline_image_blobs")?,
            1
        );
        assert_eq!(
            read_pragma_i64(&conn, "freelist_count").map_err(|e| e.message)?,
            0
        );
        let mode: String = conn
            .pragma_query_value(None, "journal_mode", |r| r.get(0))
            .map_err(|e| e.to_string())?;
        assert_eq!(mode, "wal");
        Ok(())
    }

    #[test]
    fn compact_database_fails_closed_on_missing_path_and_newer_schema() -> Result<(), String> {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let missing_parent = dir.path().join("nope");
        let missing = missing_parent.join("state.sqlite");
        assert!(compact_database(&missing).is_err());
        assert!(!missing.exists());
        assert!(!missing_parent.exists());

        let future = dir.path().join("future.sqlite");
        let conn = Connection::open(&future).map_err(|e| e.to_string())?;
        conn.execute_batch(
            "CREATE TABLE app_state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO app_state VALUES ('schema_version','9999');",
        )
        .map_err(|e| e.to_string())?;
        drop(conn);
        let before = std::fs::read(&future).map_err(|e| e.to_string())?;
        assert!(compact_database(&future).is_err());
        assert_eq!(std::fs::read(&future).map_err(|e| e.to_string())?, before);
        Ok(())
    }

    #[test]
    fn compact_database_reports_checkpoint_busy_with_active_reader() -> Result<(), String> {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let path = dir.path().join("busy.sqlite");
        let writer = crate::migrations::open_and_migrate(&path)?;
        writer
            .execute_batch(
                "INSERT INTO usage_events(ts,kind,value)
                 WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<=500)
                 SELECT i, 'tokens_v2', i FROM n;",
            )
            .map_err(|e| e.to_string())?;
        let reader = Connection::open(&path).map_err(|e| e.to_string())?;
        reader
            .execute_batch("BEGIN; SELECT count(*) FROM usage_events;")
            .map_err(|e| e.to_string())?;
        writer
            .execute_batch("DELETE FROM usage_events;")
            .map_err(|e| e.to_string())?;
        drop(writer);

        let report = compact_database(&path)?;
        assert_eq!(report["checkpointBusy"], true);
        drop(reader);
        Ok(())
    }
}
