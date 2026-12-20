//! CLI SQLite utilities for `poracode-hostd`.
//!
//! Replaces direct `better-sqlite3` calls in the standalone server CLI and
//! offline profile helpers: schema version reads, online database backups,
//! snapshot checkpoint/finalization, and non-blocking owner-lease probing.

use std::fs;
use std::io;
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

use poracode_hostdb_writer::migrations::{LATEST_SCHEMA_VERSION, stored_schema_version};
use rusqlite::backup::{Backup, StepResult};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Value, json};

use crate::import_database::{
    BACKUP_PAGES_PER_STEP, BACKUP_PAUSE, create_private_destination, ensure_no_snapshot_sidecars,
    independent_file_identity, set_private_permissions,
};
use crate::ownership::{is_busy_or_locked, lease_path};

const BUSY_TIMEOUT: Duration = Duration::from_millis(5_000);

#[derive(Debug)]
pub enum ReadSchemaError {
    InvalidVersion,
    Message(String),
}

impl std::fmt::Display for ReadSchemaError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidVersion => {
                write!(
                    f,
                    "error[invalid-schema-version]: The profile database reports an invalid schema version."
                )
            }
            Self::Message(message) => write!(f, "{message}"),
        }
    }
}

/// Read `app_state['schema_version']` from `database` read-only with a 5s busy timeout.
pub fn read_schema_version(database: &Path) -> Result<u64, ReadSchemaError> {
    let conn = Connection::open_with_flags(
        database,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| ReadSchemaError::Message(error.to_string()))?;
    conn.busy_timeout(BUSY_TIMEOUT)
        .map_err(|error| ReadSchemaError::Message(error.to_string()))?;
    stored_schema_version(&conn)
        .map_err(|error| ReadSchemaError::Message(error.to_string()))?
        .map(|v| v as u64)
        .ok_or(ReadSchemaError::InvalidVersion)
}

/// Classify the existing database against this candidate before retiring its owner.
pub fn upgrade_plan(database: &Path) -> Result<Value, String> {
    use poracode_hostdb_writer::migrations::REGISTRY_MIGRATIONS;
    ensure_existing_regular_file(database, "State database")?;
    let current = read_schema_version(database).map_err(|error| error.to_string())?;
    if current > LATEST_SCHEMA_VERSION as u64 {
        return Err("The profile database is newer than this release.".into());
    }
    let mut backup_required = false;
    for &(version, _, policy) in REGISTRY_MIGRATIONS {
        if version > current as i64 {
            match policy {
                "forward-only" => backup_required = true,
                "rollback-compatible" => {}
                _ => return Err("Unknown migration policy.".into()),
            }
        }
    }
    Ok(json!({
        "schemaVersion": current,
        "latestSchemaVersion": LATEST_SCHEMA_VERSION,
        "backupRequired": backup_required,
    }))
}

struct CleanupOnError<'a> {
    path: &'a Path,
    // Keep the new inode alive so replacement cannot reuse its identity.
    file: fs::File,
    #[cfg(windows)]
    identity: crate::windows_file::FileIdentity,
    #[cfg(not(windows))]
    identity: crate::import_database::FileIdentity,
    armed: bool,
}

impl Drop for CleanupOnError<'_> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        #[cfg(windows)]
        let _ = crate::windows_file::remove_snapshot_file(self.path, self.identity);
        #[cfg(not(windows))]
        if independent_file_identity(self.path, false).is_ok_and(|id| id == self.identity) {
            let _ = fs::remove_file(self.path);
        }
    }
}

fn ensure_existing_regular_file(path: &Path, label: &str) -> Result<(), String> {
    let meta = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
    if !meta.is_file() {
        return Err(format!("{label} is not a regular file: {}", path.display()));
    }
    Ok(())
}

/// Online snapshot of `database` into a new private `destination` file,
/// checkpointed in rollback-journal (`DELETE`) mode with `0o600` permissions.
pub fn backup_database(database: &Path, destination: &Path, custody: bool) -> Result<i64, String> {
    let source = Connection::open_with_flags(
        database,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| error.to_string())?;
    source
        .busy_timeout(BUSY_TIMEOUT)
        .map_err(|error| error.to_string())?;

    // Resolve /var without following the snapshot directory or the database itself.
    #[cfg(target_os = "macos")]
    let destination =
        &crate::ownership::sqlite_system_path(destination).map_err(|error| error.to_string())?;
    ensure_no_snapshot_sidecars(destination)?;
    create_private_destination(destination)?;
    let mut cleanup = CleanupOnError {
        path: destination,
        file: fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(destination)
            .map_err(|error| error.to_string())?,
        identity: independent_file_identity(destination, false)?,
        armed: true,
    };

    let mut dest_db = Connection::open_with_flags(
        destination,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|error| error.to_string())?;

    // The destination is newly created and has no pages to roll back. Avoid
    // stranding a disk journal on ENOSPC. The source remains read-only.
    let mode: String = dest_db
        .query_row("PRAGMA journal_mode = MEMORY", [], |row| row.get(0))
        .map_err(|error| error.to_string())?;
    if !mode.eq_ignore_ascii_case("memory") {
        return Err("Cannot initialize the private SQLite snapshot.".to_owned());
    }
    {
        let backup = Backup::new(&source, &mut dest_db).map_err(|error| error.to_string())?;
        let mut last_progress = Instant::now();
        loop {
            match backup.step(BACKUP_PAGES_PER_STEP) {
                Ok(StepResult::Done) => break,
                Ok(StepResult::More) => last_progress = Instant::now(),
                Ok(StepResult::Busy | StepResult::Locked) => {
                    if last_progress.elapsed() >= BUSY_TIMEOUT {
                        return Err(
                            "SQLite backup could not advance while the database was busy."
                                .to_owned(),
                        );
                    }
                    thread::sleep(BACKUP_PAUSE);
                }
                Ok(_) => return Err("SQLite backup returned an unknown step state.".to_owned()),
                Err(error) => return Err(error.to_string()),
            }
        }
    }

    let schema_version: i64 = if custody {
        let version = poracode_hostdb_writer::writer::custody::validate_offline_snapshot(&dest_db)?;
        if version == 0 {
            return Err(
                "Execution custody database uses an unsupported schema version.".to_owned(),
            );
        }
        version
    } else {
        stored_schema_version(&dest_db)
            .map_err(|error| error.to_string())?
            .filter(|&v| v <= LATEST_SCHEMA_VERSION)
            .ok_or_else(|| {
                "The captured database snapshot uses an unsupported schema version.".to_owned()
            })?
    };

    let journal_mode: String = dest_db
        .query_row("PRAGMA journal_mode = DELETE", [], |row| row.get(0))
        .map_err(|error| error.to_string())?;
    if !journal_mode.eq_ignore_ascii_case("delete") {
        return Err("SQLite snapshot could not be checkpointed.".to_owned());
    }
    dest_db.close().map_err(|(_, error)| error.to_string())?;
    drop(source);

    ensure_no_snapshot_sidecars(destination)?;
    if independent_file_identity(destination, true)? != cleanup.identity
        || cleanup
            .file
            .metadata()
            .map_err(|error| error.to_string())?
            .len()
            == 0
    {
        return Err("The captured database snapshot is not a plausible SQLite file.".to_owned());
    }
    set_private_permissions(destination)?;
    cleanup.file.sync_all().map_err(|error| error.to_string())?;
    cleanup.armed = false;
    Ok(schema_version)
}

/// Checkpoint a delivered snapshot in rollback-journal (`DELETE`) mode.
pub fn checkpoint_snapshot(database: &Path) -> Result<(), String> {
    ensure_existing_regular_file(database, "SQLite snapshot")?;
    let conn = Connection::open_with_flags(
        database,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| error.to_string())?;
    conn.busy_timeout(BUSY_TIMEOUT)
        .map_err(|error| error.to_string())?;
    let journal_mode: String = conn
        .query_row("PRAGMA journal_mode = DELETE", [], |row| row.get(0))
        .map_err(|error| error.to_string())?;
    if !journal_mode.eq_ignore_ascii_case("delete") {
        return Err("SQLite snapshot could not be checkpointed.".to_owned());
    }
    conn.close().map_err(|(_, error)| error.to_string())?;
    Ok(())
}

/// Validate an execution-custody snapshot, checkpoint it in `DELETE` mode, and
/// restrict its permissions to `0o600`.
pub fn finalize_custody_snapshot(database: &Path) -> Result<i64, String> {
    ensure_existing_regular_file(database, "Execution custody snapshot")?;
    let conn = Connection::open_with_flags(
        database,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| error.to_string())?;
    conn.busy_timeout(BUSY_TIMEOUT)
        .map_err(|error| error.to_string())?;
    let version = poracode_hostdb_writer::writer::custody::validate_offline_snapshot(&conn)?;
    if version == 0 {
        return Err("Execution custody database uses an unsupported schema version.".to_owned());
    }
    let journal_mode: String = conn
        .query_row("PRAGMA journal_mode = DELETE", [], |row| row.get(0))
        .map_err(|error| error.to_string())?;
    if !journal_mode.eq_ignore_ascii_case("delete") {
        return Err("Execution custody snapshot could not be checkpointed.".to_owned());
    }
    conn.close().map_err(|(_, error)| error.to_string())?;
    set_private_permissions(database)?;
    Ok(version)
}

/// Non-blocking read-only probe of `<lease_path>` matching `probeLeaseKernelLock`.
pub fn probe_lease(path: &Path) -> Value {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => {}
        Ok(_) => {
            return json!({
                "state": "unavailable",
                "detail": "Lease path is not a regular file.",
            });
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return json!({
                "state": "free",
                "detail": "Lease file absent; no owner ever acquired.",
            });
        }
        Err(error) => {
            return json!({
                "state": "unavailable",
                "detail": error.to_string(),
            });
        }
    }
    let resolved = match lease_path(path, false) {
        Ok(resolved) => resolved,
        Err(error) => {
            return json!({
                "state": "unavailable",
                "detail": error.to_string(),
            });
        }
    };
    let conn = match Connection::open_with_flags(
        resolved,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    ) {
        Ok(conn) => conn,
        Err(error) if is_busy_or_locked(&error) => {
            return json!({
                "state": "locked",
                "detail": "A live owner retains the kernel lock.",
            });
        }
        Err(error) => {
            return json!({
                "state": "unavailable",
                "detail": error.to_string(),
            });
        }
    };
    if let Err(error) = conn.busy_timeout(Duration::ZERO) {
        return json!({
            "state": "unavailable",
            "detail": error.to_string(),
        });
    }
    match conn
        .query_row("SELECT generation FROM owner_epoch", [], |row| {
            row.get::<_, String>(0)
        })
        .optional()
    {
        Ok(Some(generation)) => json!({
            "state": "free",
            "detail": format!("Kernel lock free; last recorded generation {generation}."),
        }),
        Ok(None) => json!({
            "state": "free",
            "detail": "Kernel lock free.",
        }),
        Err(error) if is_busy_or_locked(&error) => json!({
            "state": "locked",
            "detail": "A live owner retains the kernel lock.",
        }),
        Err(error) => json!({
            "state": "unavailable",
            "detail": error.to_string(),
        }),
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn upgrade_plan_distinguishes_forward_only_compatible_and_newer_schemas() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("state.sqlite");
        assert!(upgrade_plan(&db_path).is_err());
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch("CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT)")
            .unwrap();
        for (version, backup) in [(80, true), (81, false), (LATEST_SCHEMA_VERSION, false)] {
            conn.execute(
                "INSERT OR REPLACE INTO app_state VALUES ('schema_version', ?1)",
                [version],
            )
            .unwrap();
            let plan = upgrade_plan(&db_path).unwrap();
            assert_eq!(plan["schemaVersion"], version);
            assert_eq!(plan["backupRequired"], backup);
        }
        conn.execute(
            "UPDATE app_state SET value = ?1",
            [LATEST_SCHEMA_VERSION + 1],
        )
        .unwrap();
        assert!(upgrade_plan(&db_path).is_err());
    }

    #[test]
    fn read_schema_version_handles_present_missing_and_invalid_values() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("state.sqlite");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch("CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT)")
            .unwrap();
        drop(conn);
        assert_eq!(read_schema_version(&db_path).unwrap(), 0);
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch("CREATE TABLE runtime_persistence_epoch(id INTEGER)")
            .unwrap();
        drop(conn);
        assert!(matches!(
            read_schema_version(&db_path),
            Err(ReadSchemaError::InvalidVersion)
        ));

        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "INSERT INTO app_state (key, value) VALUES ('schema_version', '84')",
            [],
        )
        .unwrap();
        drop(conn);
        assert_eq!(read_schema_version(&db_path).unwrap(), 84);

        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "UPDATE app_state SET value = 'not-a-number' WHERE key = 'schema_version'",
            [],
        )
        .unwrap();
        drop(conn);
        assert!(matches!(
            read_schema_version(&db_path),
            Err(ReadSchemaError::InvalidVersion)
        ));

        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "UPDATE app_state SET value = '-1' WHERE key = 'schema_version'",
            [],
        )
        .unwrap();
        drop(conn);
        assert!(matches!(
            read_schema_version(&db_path),
            Err(ReadSchemaError::InvalidVersion)
        ));
    }

    #[test]
    fn backup_database_snapshots_wal_state_and_checkpoints_in_delete_mode() {
        let dir = tempfile::tempdir().unwrap();
        let source_path = dir.path().join("state.sqlite");
        let dest_path = dir.path().join("backup-state.sqlite");

        let writer = Connection::open(&source_path).unwrap();
        writer
            .execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT);
                 INSERT INTO app_state (key, value) VALUES ('schema_version', '84');
                 CREATE TABLE demo (id INTEGER PRIMARY KEY, note TEXT);
                 INSERT INTO demo (note) VALUES ('row-1'), ('row-2');",
            )
            .unwrap();

        let version = backup_database(&source_path, &dest_path, false).unwrap();
        assert_eq!(version, 84);
        assert!(!dir.path().join("backup-state.sqlite-wal").exists());
        assert!(!dir.path().join("backup-state.sqlite-shm").exists());
        assert!(!dir.path().join("backup-state.sqlite-journal").exists());

        let snapshot = Connection::open(&dest_path).unwrap();
        let mode: String = snapshot
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .unwrap();
        assert_eq!(mode.to_lowercase(), "delete");
        let count: i64 = snapshot
            .query_row("SELECT COUNT(*) FROM demo", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 2);
        drop(snapshot);
        drop(writer);
    }

    #[test]
    fn failed_backup_preserves_a_replaced_destination() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("snapshot");
        create_private_destination(&path).unwrap();
        let cleanup = CleanupOnError {
            path: &path,
            file: fs::File::open(&path).unwrap(),
            identity: independent_file_identity(&path, false).unwrap(),
            armed: true,
        };
        fs::rename(&path, dir.path().join("original")).unwrap();
        fs::write(&path, b"replacement").unwrap();
        drop(cleanup);
        assert_eq!(fs::read(path).unwrap(), b"replacement");
    }

    #[test]
    fn backup_refuses_existing_destination_and_sidecars_without_mutating_them() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.sqlite");
        Connection::open(&source)
            .unwrap()
            .execute_batch("CREATE TABLE unexpected (x)")
            .unwrap();
        let dest = dir.path().join("snapshot");
        for name in [
            "snapshot",
            "snapshot-wal",
            "snapshot-shm",
            "snapshot-journal",
        ] {
            let existing = dir.path().join(name);
            fs::write(&existing, b"preserve").unwrap();
            assert!(backup_database(&source, &dest, true).is_err());
            assert_eq!(fs::read(&existing).unwrap(), b"preserve");
            fs::remove_file(existing).unwrap();
            assert!(!dest.exists());
        }
    }

    #[test]
    fn backup_database_validates_custody_and_cleans_up_on_refusal() {
        let dir = tempfile::tempdir().unwrap();
        let source_path = dir.path().join("execution-custody.sqlite");
        let dest_path = dir.path().join("backup-custody.sqlite");

        let bad = Connection::open(&source_path).unwrap();
        bad.execute_batch("CREATE TABLE wrong (value TEXT); PRAGMA user_version = 1;")
            .unwrap();
        drop(bad);

        let err = backup_database(&source_path, &dest_path, true).unwrap_err();
        assert!(err.contains("Invalid execution custody schema"), "{err}");
        assert!(!dest_path.exists());
    }

    #[test]
    fn checkpoint_and_finalize_custody_snapshot_behave_as_expected() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("snapshot.sqlite");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE t (x INTEGER);")
            .unwrap();
        drop(conn);

        checkpoint_snapshot(&db_path).unwrap();
        let conn = Connection::open(&db_path).unwrap();
        let mode: String = conn
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .unwrap();
        assert_eq!(mode.to_lowercase(), "delete");
        drop(conn);

        let custody_path = dir.path().join("execution-custody.sqlite");
        let custody_init = Connection::open(&custody_path).unwrap();
        let root_id = uuid::Uuid::new_v4().to_string();
        let authority_id = uuid::Uuid::new_v4().to_string();
        let owner_gen = uuid::Uuid::new_v4().to_string();
        let writer_gen = uuid::Uuid::new_v4().to_string();
        custody_init
            .execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE execution_authority (
                   id INTEGER PRIMARY KEY CHECK (id = 1), root_id TEXT NOT NULL UNIQUE,
                   root_epoch INTEGER NOT NULL CHECK (root_epoch > 0), authority_instance_id TEXT NOT NULL,
                   owner_generation TEXT NOT NULL, writer_generation TEXT NOT NULL,
                   created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
                 CREATE TABLE execution_epochs (
                   root_epoch INTEGER PRIMARY KEY CHECK (root_epoch > 0),
                   root_id TEXT NOT NULL REFERENCES execution_authority(root_id), authority_instance_id TEXT NOT NULL,
                   owner_generation TEXT NOT NULL, writer_generation TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
                 CREATE TRIGGER execution_epochs_no_update BEFORE UPDATE ON execution_epochs
                   BEGIN SELECT RAISE(ABORT, 'epochs are append-only'); END;
                 CREATE TRIGGER execution_epochs_no_delete BEFORE DELETE ON execution_epochs
                   BEGIN SELECT RAISE(ABORT, 'epochs are append-only'); END;
                 CREATE TABLE execution_claims (
                   execution_generation_id TEXT PRIMARY KEY NOT NULL,
                   root_id TEXT NOT NULL REFERENCES execution_authority(root_id),
                   scope_kind TEXT NOT NULL CHECK (scope_kind = 'controlled-windows-terminal'),
                   scope_key TEXT NOT NULL, launch_digest TEXT NOT NULL CHECK (length(launch_digest) = 64),
                   launch_schema_version INTEGER NOT NULL CHECK (launch_schema_version = 1), lease_id TEXT,
                   executor_instance_id TEXT, os_pid INTEGER, os_creation_time TEXT,
                   state TEXT NOT NULL CHECK (state IN ('prepared', 'dispatching', 'running', 'exit_observed', 'retiring', 'retired', 'reconciling', 'unresolved')),
                   desired_state TEXT NOT NULL CHECK (desired_state IN ('run', 'retire')),
                   stream_generation_id TEXT, output_byte_high_water INTEGER NOT NULL DEFAULT 0 CHECK (output_byte_high_water >= 0),
                   created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
                 CREATE UNIQUE INDEX execution_claims_live_scope ON execution_claims(scope_kind, scope_key) WHERE state <> 'retired';
                 CREATE TABLE execution_operations (
                   operation_id TEXT PRIMARY KEY NOT NULL,
                   execution_generation_id TEXT NOT NULL REFERENCES execution_claims(execution_generation_id),
                   scope_kind TEXT NOT NULL CHECK (scope_kind = 'controlled-windows-terminal'), scope_key TEXT NOT NULL,
                   kind TEXT NOT NULL CHECK (kind IN ('launch', 'cancel', 'retire', 're-adopt')),
                   request_digest TEXT NOT NULL CHECK (length(request_digest) = 64),
                   state TEXT NOT NULL CHECK (state IN ('prepared', 'dispatching', 'acknowledged', 'ambiguous', 'completed', 'failed', 'rejected')),
                   outcome TEXT CHECK (outcome IS NULL OR length(outcome) <= 256), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
                 CREATE UNIQUE INDEX execution_operations_launch ON execution_operations(execution_generation_id) WHERE kind = 'launch';
                 PRAGMA user_version = 1;",
            )
            .unwrap();
        custody_init
            .execute(
                "INSERT INTO execution_authority VALUES (1, ?1, 1, ?2, ?3, ?4, 1, 1)",
                rusqlite::params![root_id, authority_id, owner_gen, writer_gen],
            )
            .unwrap();
        custody_init
            .execute(
                "INSERT INTO execution_epochs VALUES (1, ?1, ?2, ?3, ?4, 1)",
                rusqlite::params![root_id, authority_id, owner_gen, writer_gen],
            )
            .unwrap();
        drop(custody_init);
        let version = finalize_custody_snapshot(&custody_path).unwrap();
        assert_eq!(version, 1);
        let custody = Connection::open(&custody_path).unwrap();
        let mode: String = custody
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .unwrap();
        assert_eq!(mode.to_lowercase(), "delete");
    }

    #[test]
    fn probe_lease_distinguishes_absent_free_and_locked() {
        let dir = tempfile::tempdir().unwrap();
        let lease_path = dir.path().join("profile.host-owner.sqlite");

        assert_eq!(probe_lease(&lease_path)["state"], "free");

        let conn = Connection::open(&lease_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE owner_epoch (generation TEXT NOT NULL);
             INSERT INTO owner_epoch VALUES ('gen-123');",
        )
        .unwrap();
        drop(conn);

        let free = probe_lease(&lease_path);
        assert_eq!(free["state"], "free");
        assert!(free["detail"].as_str().unwrap().contains("gen-123"));

        let holder = Connection::open(&lease_path).unwrap();
        holder
            .execute_batch("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;")
            .unwrap();
        let locked = probe_lease(&lease_path);
        assert_eq!(locked["state"], "locked");
        holder.execute_batch("ROLLBACK").unwrap();
    }
}
