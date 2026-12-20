//! Native verifier and backup session for desktop offline profile imports.
//!
//! A single child process owns each import attempt. It locks and validates
//! source databases on `open`, retains those connections while SQLite's
//! online backup API snapshots them, and drops the locks when the client
//! closes stdin or sends `close`. This protocol intentionally exposes no SQL.

#[cfg(windows)]
use crate::windows_file::FileIdentity;
use std::fs;
#[cfg(not(windows))]
use std::fs::Metadata;
#[cfg(not(windows))]
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use rusqlite::backup::{Backup, StepResult};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Value, json};

const MAX_REQUEST_BYTES: usize = 64 * 1024;
pub(crate) const BACKUP_PAGES_PER_STEP: i32 = 128;
pub(crate) const BACKUP_PAUSE: Duration = Duration::from_millis(10);
const MAIN_DATABASE: &str = "state.sqlite";
const CUSTODY_DATABASE: &str = "execution-custody.sqlite";
const MAIN_SIDECARS: &[&str] = &[
    "server.lock",
    "state.sqlite-wal",
    "state.sqlite-shm",
    "state.sqlite-journal",
];
const CUSTODY_SIDECARS: &[&str] = &[
    "execution-custody.sqlite-shm",
    "execution-custody.sqlite-wal",
    "execution-custody.sqlite-journal",
];

/// Serve one line-delimited request stream. The first command must open a
/// source directory; all later backup and identity checks use its retained
/// SQLite connections until the session closes or the parent kills this
/// helper after losing its ownership lease.
pub fn serve() -> Result<(), String> {
    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    let stdout = io::stdout();
    let mut writer = BufWriter::new(stdout.lock());

    let Some(first) = read_request(&mut reader).map_err(|error| error.to_string())? else {
        return Ok(());
    };
    let id = first.get("id").cloned().unwrap_or(Value::Null);
    if first["op"] != "open" {
        write_error(
            &mut writer,
            id,
            "The first offline import operation must open a source.",
        )
        .map_err(|error| error.to_string())?;
        return Ok(());
    }
    let source = match first["source"].as_str() {
        Some(source) => PathBuf::from(source),
        None => {
            write_error(
                &mut writer,
                id,
                "An offline import source path is required.",
            )
            .map_err(|error| error.to_string())?;
            return Ok(());
        }
    };
    let session = match ImportSession::open(source) {
        Ok(session) => session,
        Err(message) => {
            write_error(&mut writer, id, &message).map_err(|error| error.to_string())?;
            return Ok(());
        }
    };
    write_ok(
        &mut writer,
        id,
        json!({
            "schemaVersion": session.schema_version,
            "hasExecutionCustody": session.custody.is_some(),
        }),
    )
    .map_err(|error| error.to_string())?;

    while let Some(request) = read_request(&mut reader).map_err(|error| error.to_string())? {
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let result = match request["op"].as_str() {
            Some("backupState") => request["destination"]
                .as_str()
                .ok_or_else(|| "A state snapshot destination is required.".to_owned())
                .and_then(|destination| {
                    session.backup(
                        &session.database,
                        Path::new(destination),
                        id.clone(),
                        false,
                        &mut writer,
                    )
                }),
            Some("backupExecutionCustody") => {
                let Some(destination) = request["destination"].as_str() else {
                    write_error(
                        &mut writer,
                        id,
                        "An execution custody snapshot destination is required.",
                    )
                    .map_err(|error| error.to_string())?;
                    continue;
                };
                match session.custody.as_ref() {
                    Some(custody) => session.backup(
                        custody,
                        Path::new(destination),
                        id.clone(),
                        true,
                        &mut writer,
                    ),
                    None => Err("Offline backup has no execution custody database.".to_owned()),
                }
            }
            Some("assertUnchanged") => session.assert_unchanged().map(|()| json!({})),
            Some("close") => {
                drop(session);
                write_ok(&mut writer, id, json!({})).map_err(|error| error.to_string())?;
                return Ok(());
            }
            _ => Err("Unknown offline import operation.".to_owned()),
        };
        match result {
            Ok(value) => write_ok(&mut writer, id, value),
            Err(message) => write_error(&mut writer, id, &message),
        }
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

struct ImportSession {
    source: PathBuf,
    database: Connection,
    custody: Option<Connection>,
    schema_version: u32,
    database_identity: FileIdentity,
    custody_identity: Option<FileIdentity>,
}

impl ImportSession {
    fn open(source: PathBuf) -> Result<Self, String> {
        if !source.is_absolute() {
            return Err("Offline import source path must be absolute.".to_owned());
        }
        let source_metadata = fs::symlink_metadata(&source).map_err(|error| error.to_string())?;
        if !source_metadata.is_dir() {
            return Err("Offline backup must be a directory.".to_owned());
        }
        for name in MAIN_SIDECARS {
            ensure_absent(
                &source.join(name),
                &format!("Offline backup still contains {name}"),
            )?;
        }
        for name in CUSTODY_SIDECARS {
            ensure_absent(
                &source.join(name),
                &format!("Offline backup still contains {name}"),
            )?;
        }
        let database_path = source.join(MAIN_DATABASE);
        let database_identity = independent_file_identity(&database_path, false)?;
        let database = open_exclusive_query_only(&database_path)?;
        let integrity: String = database
            .pragma_query_value(None, "quick_check", |row| row.get(0))
            .map_err(|error| error.to_string())?;
        if integrity != "ok" {
            return Err("Offline backup database failed SQLite integrity verification.".to_owned());
        }
        let stored_schema_version: Option<String> = database
            .query_row(
                "SELECT value FROM app_state WHERE key = 'schema_version'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let schema_version = parse_schema_version(stored_schema_version.as_deref())?;
        let latest_schema = poracode_hostdb_writer::migrations::LATEST_SCHEMA_VERSION;
        if i64::from(schema_version) > latest_schema {
            return Err("Offline backup database uses an unsupported schema version.".to_owned());
        }

        let custody_path = source.join(CUSTODY_DATABASE);
        let custody_identity = match fs::symlink_metadata(&custody_path) {
            Ok(_) => Some(independent_file_identity(&custody_path, true)?),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.to_string()),
        };
        let custody = if custody_identity.is_some() {
            let database = open_exclusive_query_only(&custody_path)?;
            let version =
                poracode_hostdb_writer::writer::custody::validate_offline_snapshot(&database)?;
            if version == 0 {
                return Err(
                    "Execution custody database uses an unsupported schema version.".to_owned(),
                );
            }
            Some(database)
        } else {
            None
        };

        Ok(Self {
            source,
            database,
            custody,
            schema_version,
            database_identity,
            custody_identity,
        })
    }

    fn backup(
        &self,
        source: &Connection,
        destination: &Path,
        id: Value,
        validate_custody: bool,
        writer: &mut impl Write,
    ) -> Result<Value, String> {
        if !destination.is_absolute() {
            return Err("Offline import destination path must be absolute.".to_owned());
        }
        create_private_destination(destination)?;
        let mut destination_db = Connection::open_with_flags(
            destination,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|error| error.to_string())?;
        {
            let backup =
                Backup::new(source, &mut destination_db).map_err(|error| error.to_string())?;
            let mut last_progress = Instant::now();
            loop {
                let step = match backup.step(BACKUP_PAGES_PER_STEP) {
                    Ok(step) => step,
                    Err(error) => {
                        let progress = backup.progress();
                        write_progress(writer, id.clone(), progress.remaining, progress.pagecount)
                            .map_err(|write_error| write_error.to_string())?;
                        return Err(error.to_string());
                    }
                };
                let progress = backup.progress();
                write_progress(writer, id.clone(), progress.remaining, progress.pagecount)
                    .map_err(|error| error.to_string())?;
                match step {
                    StepResult::Done => break,
                    // This helper owns the source exclusively. A successful step
                    // needs no courtesy delay for other SQLite connections.
                    StepResult::More => last_progress = Instant::now(),
                    StepResult::Busy | StepResult::Locked => {
                        if last_progress.elapsed() >= Duration::from_secs(5) {
                            return Err(
                                "SQLite import could not advance while the database was busy."
                                    .to_owned(),
                            );
                        }
                        thread::sleep(BACKUP_PAUSE);
                    }
                    _ => return Err("SQLite backup returned an unknown step state.".to_owned()),
                }
            }
        }
        if validate_custody {
            let version = poracode_hostdb_writer::writer::custody::validate_offline_snapshot(
                &destination_db,
            )?;
            if version == 0 {
                return Err(
                    "Execution custody database uses an unsupported schema version.".to_owned(),
                );
            }
        }
        let journal_mode: String = destination_db
            .query_row("PRAGMA journal_mode = DELETE", [], |row| row.get(0))
            .map_err(|error| error.to_string())?;
        if !journal_mode.eq_ignore_ascii_case("delete") {
            return Err("SQLite snapshot could not be checkpointed.".to_owned());
        }
        destination_db
            .close()
            .map_err(|(_, error)| error.to_string())?;
        ensure_no_snapshot_sidecars(destination)?;
        set_private_permissions(destination)?;
        Ok(json!({ "destination": destination }))
    }

    fn assert_unchanged(&self) -> Result<(), String> {
        if independent_file_identity(&self.source.join(MAIN_DATABASE), false)?
            != self.database_identity
        {
            return Err("Offline backup database changed during import.".to_owned());
        }
        let path = self.source.join(CUSTODY_DATABASE);
        let present = match fs::symlink_metadata(&path) {
            Ok(_) => Some(independent_file_identity(&path, true)?),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.to_string()),
        };
        if present != self.custody_identity {
            return Err(
                "Offline backup execution custody database changed during import.".to_owned(),
            );
        }
        if self.custody_identity.is_none() {
            for name in CUSTODY_SIDECARS {
                ensure_absent(
                    &self.source.join(name),
                    &format!("Offline backup still contains {name}"),
                )?;
            }
        }
        Ok(())
    }
}

pub(crate) fn open_exclusive_query_only(path: &Path) -> Result<Connection, String> {
    // Resolve /var without following the backup directory or the database itself.
    #[cfg(target_os = "macos")]
    let path = crate::ownership::sqlite_system_path(path).map_err(|error| error.to_string())?;
    let database = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|error| error.to_string())?;
    database
        .busy_timeout(Duration::ZERO)
        .map_err(|error| error.to_string())?;
    database
        .pragma_update(None, "locking_mode", "EXCLUSIVE")
        .map_err(|error| error.to_string())?;
    database
        .execute_batch("BEGIN EXCLUSIVE; COMMIT;")
        .map_err(|error| error.to_string())?;
    database
        .pragma_update(None, "query_only", "ON")
        .map_err(|error| error.to_string())?;
    Ok(database)
}

fn parse_schema_version(value: Option<&str>) -> Result<u32, String> {
    let value = value.unwrap_or("0").trim();
    let parsed = if value.is_empty() {
        Some(0.0)
    } else {
        value.parse::<f64>().ok()
    };
    let Some(parsed) = parsed.filter(|value| value.is_finite() && value.fract() == 0.0) else {
        return Err("Offline backup database uses an unsupported schema version.".to_owned());
    };
    if !(0.0..=f64::from(u32::MAX)).contains(&parsed) {
        return Err("Offline backup database uses an unsupported schema version.".to_owned());
    }
    Ok(parsed as u32)
}

fn ensure_absent(path: &Path, message: &str) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Err(format!(
            "{message}; stop its owner and create a consistent backup."
        )),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

pub(crate) fn independent_file_identity(
    path: &Path,
    require_nonempty: bool,
) -> Result<FileIdentity, String> {
    let metadata = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
    #[cfg(windows)]
    let identity = crate::windows_file::at_path(path);
    #[cfg(windows)]
    let independent = identity.is_ok();
    #[cfg(not(windows))]
    let independent = metadata_links(&metadata) == 1;
    if !metadata.file_type().is_file() || !independent || (require_nonempty && metadata.len() == 0)
    {
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("database");
        return Err(format!(
            "{name} must be a regular, independently copied file."
        ));
    }
    #[cfg(windows)]
    return identity.map_err(|err| err.to_string());
    #[cfg(not(windows))]
    Ok(FileIdentity::from_metadata(&metadata))
}

#[cfg(not(windows))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FileIdentity {
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
    #[cfg(not(any(unix, windows)))]
    size: u64,
}

#[cfg(not(windows))]
impl FileIdentity {
    #[cfg(unix)]
    fn from_metadata(metadata: &Metadata) -> Self {
        use std::os::unix::fs::MetadataExt;
        Self {
            device: metadata.dev(),
            inode: metadata.ino(),
        }
    }

    #[cfg(not(any(unix, windows)))]
    fn from_metadata(metadata: &Metadata) -> Self {
        Self {
            size: metadata.len(),
        }
    }
}

#[cfg(unix)]
fn metadata_links(metadata: &Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    metadata.nlink()
}

#[cfg(not(any(unix, windows)))]
fn metadata_links(_: &Metadata) -> u64 {
    1
}

#[cfg(windows)]
pub(crate) fn create_private_destination(path: &Path) -> Result<(), String> {
    crate::windows_file::create_owner_only_file(path).map_err(|error| error.to_string())
}

#[cfg(not(windows))]
pub(crate) fn create_private_destination(path: &Path) -> Result<(), String> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file: File = options.open(path).map_err(|error| {
        if error.kind() == io::ErrorKind::AlreadyExists {
            format!(
                "SQLite snapshot destination already exists: {}",
                path.display()
            )
        } else {
            error.to_string()
        }
    })?;
    drop(file);
    Ok(())
}

pub(crate) fn set_private_permissions(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|error| error.to_string())?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

pub(crate) fn ensure_no_snapshot_sidecars(path: &Path) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or("SQLite snapshot has no parent directory.")?;
    let filename = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("Invalid SQLite snapshot path.")?;
    for suffix in ["-wal", "-shm", "-journal"] {
        ensure_absent(
            &parent.join(format!("{filename}{suffix}")),
            &format!("SQLite snapshot still contains {suffix} bookkeeping"),
        )?;
    }
    Ok(())
}

fn read_request(reader: &mut impl BufRead) -> io::Result<Option<Value>> {
    let mut line = String::new();
    let read = reader
        .take((MAX_REQUEST_BYTES + 1) as u64)
        .read_line(&mut line)?;
    if read == 0 {
        return Ok(None);
    }
    if line.len() > MAX_REQUEST_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "offline import request too large",
        ));
    }
    serde_json::from_str(&line)
        .map(Some)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

fn write_ok(writer: &mut impl Write, id: Value, result: Value) -> io::Result<()> {
    serde_json::to_writer(
        &mut *writer,
        &json!({ "id": id, "ok": true, "result": result }),
    )?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn write_error(writer: &mut impl Write, id: Value, message: &str) -> io::Result<()> {
    serde_json::to_writer(
        &mut *writer,
        &json!({ "id": id, "ok": false, "error": message }),
    )?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn write_progress(
    writer: &mut impl Write,
    id: Value,
    remaining: i32,
    total: i32,
) -> io::Result<()> {
    serde_json::to_writer(
        &mut *writer,
        &json!({ "event": "progress", "id": id, "remaining": remaining, "total": total }),
    )?;
    writer.write_all(b"\n")?;
    writer.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imports_writer_validated_current_custody_schema() -> Result<(), String> {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let root = dir.path();
        let db = crate::db::EmbeddedDb::open(&root.join(MAIN_DATABASE))?;
        let path = root.join(CUSTODY_DATABASE);
        db.execute_op(
            "execution_custody_open",
            &json!({
                "path": path,
                "ownerGeneration": uuid::Uuid::new_v4().to_string(),
                "writerGeneration": uuid::Uuid::new_v4().to_string()
            }),
        )
        .map_err(|e| e.to_string())?;
        db.clean_shutdown();
        drop(db);
        crate::sqlite_ops::finalize_custody_snapshot(&path)?;
        let session = ImportSession::open(root.to_owned())?;
        assert!(session.custody.is_some());
        Ok(())
    }

    #[test]
    fn rejects_foreign_custody_with_supported_version() -> Result<(), String> {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let root = dir.path();
        let db = crate::db::EmbeddedDb::open(&root.join(MAIN_DATABASE))?;
        db.clean_shutdown();
        drop(db);
        let path = root.join(CUSTODY_DATABASE);
        let foreign = Connection::open(&path).map_err(|e| e.to_string())?;
        foreign
            .execute_batch("CREATE TABLE unrelated(value TEXT); PRAGMA user_version=7;")
            .map_err(|e| e.to_string())?;
        drop(foreign);
        assert!(ImportSession::open(root.to_owned()).is_err());
        Ok(())
    }
}
