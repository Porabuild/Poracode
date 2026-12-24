//! Startup against a database another connection is writing to. In WAL mode a
//! transaction that reads before its first write fails at once with
//! `SQLITE_BUSY_SNAPSHOT` if a commit lands in between; the busy timeout does
//! not apply. The statement trace places a competing commit in those gaps.

use super::{
    LATEST_SCHEMA_VERSION, configure_connection, migrate_on_connection_with_wal,
    read_stored_schema_version, sql, tests::database_at, write_schema_version,
};
use rusqlite::Connection;
use rusqlite::trace::{TraceEvent, TraceEventCodes};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

type TestResult = Result<(), Box<dyn std::error::Error>>;

#[derive(Default)]
struct Competitor {
    committed: AtomicUsize,
    refused: AtomicUsize,
}

/// Attempt `write` from a second connection just before each statement of
/// `conn` that `when` accepts. The competitor never waits, so it is refused
/// while `conn` holds the write lock and commits whenever it does not.
fn compete(
    conn: &mut Connection,
    path: &Path,
    write: &'static str,
    when: fn(&str) -> bool,
) -> Result<Arc<Competitor>, Box<dyn std::error::Error>> {
    let outcome = Arc::new(Competitor::default());
    let seen = Arc::clone(&outcome);
    let other = Connection::open(path)?;
    other.busy_timeout(Duration::ZERO)?;
    conn.trace_v2(
        TraceEventCodes::SQLITE_TRACE_STMT,
        Some(move |event: TraceEvent<'_>| {
            if let TraceEvent::Stmt(_, text) = event
                && when(text)
            {
                let count = match other.execute_batch(write) {
                    Ok(()) => &seen.committed,
                    Err(_) => &seen.refused,
                };
                count.fetch_add(1, Ordering::Relaxed);
            }
        }),
    )?;
    Ok(outcome)
}

const COMMIT_ROW: &str = "INSERT INTO app_state(key, value) VALUES ('competitor', '1')
    ON CONFLICT(key) DO UPDATE SET value = value + 1";

fn assert_starts_under_contention(path: &Path) -> TestResult {
    let mut conn = Connection::open(path)?;
    let competitor = compete(&mut conn, path, COMMIT_ROW, |_| true)?;
    assert_eq!(
        migrate_on_connection_with_wal(&conn, true)?,
        LATEST_SCHEMA_VERSION
    );
    sql::assert_conversation_search_ready(&conn)?;
    // Both outcomes prove the competitor ran outside and inside the
    // startup transactions.
    assert!(competitor.committed.load(Ordering::Relaxed) > 0);
    assert!(competitor.refused.load(Ordering::Relaxed) > 0);
    Ok(())
}

#[test]
fn reopening_a_current_database_survives_concurrent_commits() -> TestResult {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("state.sqlite");
    super::migrate_database(&path)?;
    assert_starts_under_contention(&path)
}

#[test]
fn upgrading_an_older_database_survives_concurrent_commits() -> TestResult {
    for stored in [68, 79, 84] {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("state.sqlite");
        let mut conn = database_at(&path, stored)?;
        configure_connection(&conn, true)?;
        let competitor = compete(&mut conn, &path, COMMIT_ROW, |_| true)?;
        super::run_database_migrations(&conn, stored)
            .map_err(|error| format!("from schema {stored}: {error}"))?;
        assert_eq!(read_stored_schema_version(&conn), LATEST_SCHEMA_VERSION);
        assert!(competitor.committed.load(Ordering::Relaxed) > 0);
    }
    Ok(())
}

#[test]
fn rebuilding_the_search_generation_survives_concurrent_commits() -> TestResult {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("state.sqlite");
    super::migrate_database(&path)?;
    let mut conn = Connection::open(&path)?;
    configure_connection(&conn, true)?;
    conn.execute(
        "UPDATE conversation_search_meta SET generation = '3.visual2' WHERE id = 1",
        [],
    )?;
    let competitor = compete(&mut conn, &path, COMMIT_ROW, |_| true)?;
    sql::ensure_conversation_search_generation(&conn)?;
    sql::assert_conversation_search_ready(&conn)?;
    assert!(competitor.committed.load(Ordering::Relaxed) > 0);
    Ok(())
}

#[test]
fn creating_a_database_survives_a_concurrent_commit() -> TestResult {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("state.sqlite");
    let mut conn = Connection::open(&path)?;
    let competitor = compete(
        &mut conn,
        &path,
        "CREATE TABLE IF NOT EXISTS competitor(id INTEGER)",
        // The first schema statement after the emptiness check.
        |text| text.contains("CREATE TABLE IF NOT EXISTS projects"),
    )?;
    assert_eq!(
        migrate_on_connection_with_wal(&conn, true)?,
        LATEST_SCHEMA_VERSION
    );
    assert_eq!(competitor.committed.load(Ordering::Relaxed), 0);
    assert_eq!(competitor.refused.load(Ordering::Relaxed), 1);
    Ok(())
}

#[test]
fn does_not_replay_migrations_another_connection_finished() -> TestResult {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("state.sqlite");
    super::migrate_database(&path)?;
    let conn = Connection::open(&path)?;
    conn.execute_batch(
        "CREATE TEMP TRIGGER fail_replay BEFORE UPDATE OF value ON app_state
           WHEN NEW.key = 'schema_version' BEGIN SELECT RAISE(ABORT, 'replayed'); END;",
    )?;
    // The version read before waiting for the lock is stale by now.
    super::run_database_migrations(&conn, 79)?;
    assert_eq!(read_stored_schema_version(&conn), LATEST_SCHEMA_VERSION);

    // A newer app may have been the one that finished.
    conn.execute_batch("DROP TRIGGER fail_replay")?;
    write_schema_version(&conn, LATEST_SCHEMA_VERSION + 1)?;
    let result = super::run_database_migrations(&conn, 79);
    assert!(
        matches!(&result, Err(error) if error.contains("newer than supported")),
        "{result:?}"
    );
    Ok(())
}

#[test]
fn migrating_a_current_database_leaves_the_file_unchanged() -> TestResult {
    for journal_mode in ["DELETE", "WAL"] {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("state.sqlite");
        super::migrate_database(&path)?;
        let db = Connection::open(&path)?;
        db.pragma_update(None, "journal_mode", journal_mode)?;
        drop(db);
        let before = std::fs::read(&path)?;
        super::migrate_database(&path)?;
        assert!(std::fs::read(&path)? == before, "{journal_mode}");
    }
    Ok(())
}
