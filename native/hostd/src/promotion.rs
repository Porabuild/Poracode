//! Desktop root promotion operations that run under the live native owner.

use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};

const HOST_V1_SUFFIX: &str = ".host-v1";

/// Checkpoint the legacy plain namespace's database while hostd holds the
/// corresponding desktop owner lease. The source path is derived from the
/// owned sibling; callers cannot select an unrelated database.
pub fn checkpoint_plain_root_database(data_root: &Path) -> Result<(), String> {
    if !data_root.is_absolute() {
        return Err("Desktop promotion root must be absolute.".into());
    }
    let Some(file_name) = data_root.file_name().and_then(|name| name.to_str()) else {
        return Err("Desktop promotion root has an invalid name.".into());
    };
    let Some(namespace_name) = file_name.strip_suffix(HOST_V1_SUFFIX) else {
        return Err("Desktop promotion root is not a mapped .host-v1 sibling.".into());
    };
    if namespace_name.is_empty() || matches!(namespace_name, "." | "..") {
        return Err("Desktop promotion namespace name is invalid.".into());
    }
    let Some(parent) = data_root.parent() else {
        return Err("Desktop promotion root has no parent.".into());
    };
    let namespace = parent.join(namespace_name);
    match std::fs::symlink_metadata(&namespace) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
        Ok(_) => return Err("Legacy desktop namespace must be a real directory.".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("Cannot inspect legacy desktop namespace: {error}")),
    };
    let database_path = namespace.join("state.sqlite");
    match std::fs::symlink_metadata(&database_path) {
        Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {}
        Ok(_) => return Err("Legacy desktop state.sqlite must be a regular file.".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("Cannot inspect legacy desktop database: {error}")),
    }

    #[cfg(target_os = "macos")]
    let database_path =
        crate::ownership::sqlite_system_path(&database_path).map_err(|e| e.to_string())?;
    let database = Connection::open_with_flags(
        &database_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|error| format!("Cannot open legacy desktop database: {error}"))?;
    database
        .busy_timeout(Duration::ZERO)
        .map_err(|error| format!("Cannot configure legacy desktop database: {error}"))?;
    let (busy, log_frames, checkpointed_frames): (i64, i64, i64) = database
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .map_err(|error| format!("Cannot checkpoint legacy desktop database WAL: {error}"))?;
    if busy != 0 || (log_frames >= 0 && checkpointed_frames < log_frames) {
        return Err("Legacy desktop database WAL checkpoint was busy or incomplete.".into());
    }
    drop(database);
    Ok(())
}
