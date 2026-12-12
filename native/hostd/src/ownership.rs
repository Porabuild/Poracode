//! Exclusive host-root ownership.
//!
//! A single `poracode-hostd` process may own a host data root at a time.
//! Ownership is an SQLite database opened with `locking_mode = EXCLUSIVE`
//! and held inside `BEGIN EXCLUSIVE` for the life of the process: a second
//! owner on the same root fails closed with `SQLITE_BUSY` instead of
//! racing the first. The matching `.host-owner.json` (format v1) records
//! the owner generation for operators; the database lock, not the JSON
//! file, is the authority.
//!
//! The sibling `.host-data.sqlite` fence is a second exclusive database
//! held for the same lifetime. Shutdown releases the data fence first and
//! the owner lease last, so no new owner can take the root while data
//! access is still being torn down.
//!
//! The root itself must not be a symbolic link, and acquisition fails
//! closed while a TypeScript host still holds the sibling owner lease for
//! the same profile (`<namespace>.host-owner.sqlite` beside a
//! `<namespace>.host-v1` root), so the two implementations can never own
//! one root concurrently.

use std::fmt;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use poracode_custody::{FencingEpoch, HostRootId};
use rusqlite::Connection;
use serde_json::json;
use sha2::{Digest, Sha256};

/// Owner lease database, inside the host root.
pub const OWNER_DB_FILE: &str = ".host-owner.sqlite";
/// Owner lease metadata beside the owner database.
pub const OWNER_JSON_FILE: &str = ".host-owner.json";
/// Data fence database, beside the owner database.
pub const DATA_DB_FILE: &str = ".host-data.sqlite";
/// `.host-owner.json` format version.
pub const OWNER_JSON_FORMAT_VERSION: u64 = 1;
/// Durable fencing-epoch counter, kept across owner releases.
pub const FENCING_EPOCH_FILE: &str = ".host-fencing-epoch";
/// Owned-root suffix shared with the TypeScript host layout: a
/// `<namespace>.host-v1` data root pairs with the sibling TS owner lease
/// `<namespace>.host-owner.sqlite` in the same parent directory.
const HOST_V1_SUFFIX: &str = ".host-v1";

// SQLITE_BUSY / SQLITE_LOCKED primary result codes.
const SQLITE_BUSY: i32 = 5;
const SQLITE_LOCKED: i32 = 6;

/// The long-lived custody identity for one held host root.
///
/// The root id is a hash of the canonical root path, so every incarnation of
/// the same root observes the same identity. The fencing epoch is read from
/// and durably advanced in `.host-fencing-epoch` before serving starts;
/// skipped epochs are allowed, reuse is not.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CustodyGuard {
    root: HostRootId,
    epoch: FencingEpoch,
}

impl CustodyGuard {
    /// The stable host root identity.
    pub fn host_root_id(&self) -> HostRootId {
        self.root
    }

    /// The durable fencing epoch for this owner incarnation.
    pub fn fencing_epoch(&self) -> FencingEpoch {
        self.epoch
    }

    /// Lowercase hex encoding of the root identity for wire payloads.
    pub fn host_root_id_hex(&self) -> String {
        let mut hex = String::with_capacity(64);
        for byte in self.root.0 {
            use std::fmt::Write;
            let _ = write!(hex, "{byte:02x}");
        }
        hex
    }
}

fn host_root_id(root: &Path) -> HostRootId {
    let identity = std::fs::canonicalize(root)
        .map(std::path::PathBuf::into_os_string)
        .unwrap_or_else(|_| root.as_os_str().to_os_string());
    let digest = Sha256::digest(identity.as_encoded_bytes());
    let mut bytes = [0u8; 32];
    bytes.copy_from_slice(&digest);
    HostRootId(bytes)
}

/// Read the durable fencing-epoch counter and advance it for this owner.
///
/// A missing file (fresh root) starts at epoch 1. The counter lives outside
/// `.host-owner.json` because that metadata is removed on release; a counter
/// that exists but cannot be parsed fails closed instead of reusing epochs.
fn next_fencing_epoch(root: &Path) -> Result<FencingEpoch, OwnershipError> {
    let path = root.join(FENCING_EPOCH_FILE);
    let current = match std::fs::read_to_string(&path) {
        Ok(text) => text.trim().parse::<u64>().map_err(|_| {
            OwnershipError::Busy(format!(
                "fencing epoch counter {} is invalid; refusing an unknown epoch",
                path.display()
            ))
        })?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
        Err(error) => return Err(OwnershipError::Io(error)),
    };
    let next = FencingEpoch(current)
        .checked_next()
        .ok_or_else(|| OwnershipError::Busy("owner lease fencing epoch is exhausted".to_owned()))?;
    std::fs::write(&path, format!("{}\n", next.0))?;
    Ok(next)
}

/// Why an owner lease or data fence could not be acquired.
#[derive(Debug)]
pub enum OwnershipError {
    /// Filesystem failure while preparing the host root.
    Io(std::io::Error),
    /// The lease database is held by another live owner.
    Busy(String),
    /// SQLite failure other than lock contention.
    Sqlite(rusqlite::Error),
}

impl fmt::Display for OwnershipError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            OwnershipError::Io(error) => write!(f, "host root I/O error: {error}"),
            OwnershipError::Busy(message) => write!(f, "{message}"),
            OwnershipError::Sqlite(error) => write!(f, "host root database error: {error}"),
        }
    }
}

impl std::error::Error for OwnershipError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            OwnershipError::Io(error) => Some(error),
            OwnershipError::Busy(_) => None,
            OwnershipError::Sqlite(error) => Some(error),
        }
    }
}

impl From<std::io::Error> for OwnershipError {
    fn from(error: std::io::Error) -> Self {
        OwnershipError::Io(error)
    }
}

fn classify_sqlite(error: rusqlite::Error, label: &str, path: &Path) -> OwnershipError {
    match &error {
        rusqlite::Error::SqliteFailure(failure, _) => {
            let primary_code = failure.extended_code.get() & 0xff;
            if primary_code == SQLITE_BUSY || primary_code == SQLITE_LOCKED {
                OwnershipError::Busy(format!(
                    "{label} lease for {} is held by another owner",
                    path.display()
                ))
            } else {
                OwnershipError::Sqlite(error)
            }
        }
        _ => OwnershipError::Sqlite(error),
    }
}

fn open_exclusive(path: &Path, label: &str) -> Result<Connection, OwnershipError> {
    let conn = Connection::open(path).map_err(|e| classify_sqlite(e, label, path))?;
    conn.execute_batch("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE;")
        .map_err(|e| classify_sqlite(e, label, path))?;
    conn.execute_batch(
        "BEGIN EXCLUSIVE; \
         CREATE TABLE IF NOT EXISTS hostd_lease_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
    )
    .map_err(|e| classify_sqlite(e, label, path))?;
    Ok(conn)
}

fn rollback_quietly(conn: &Connection) {
    let _ = conn.execute_batch("ROLLBACK");
}

fn is_busy_or_locked(error: &rusqlite::Error) -> bool {
    match error {
        rusqlite::Error::SqliteFailure(failure, _) => {
            let primary_code = failure.extended_code.get() & 0xff;
            primary_code == SQLITE_BUSY || primary_code == SQLITE_LOCKED
        }
        _ => false,
    }
}

/// Reject a symlinked (or non-directory) host root before any file inside
/// it is created or opened. Only the root component itself is checked:
/// ancestors such as a platform temp directory may legitimately be links.
fn assert_root_usable(root: &Path) -> Result<(), OwnershipError> {
    match std::fs::symlink_metadata(root) {
        Ok(metadata) if metadata.file_type().is_symlink() => Err(OwnershipError::Busy(format!(
            "host root {} is a symbolic link; refusing to own a linked root",
            root.display()
        ))),
        Ok(metadata) if !metadata.is_dir() => Err(OwnershipError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("host root {} is not a directory", root.display()),
        ))),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(OwnershipError::Io(error)),
    }
}

/// Candidate sibling TypeScript owner-lease databases for `root`: the TS
/// layout's `<namespace>.host-owner.sqlite` for a `.host-v1` root, the
/// literal `<root>.host-owner.sqlite` append, and a plain
/// `.host-owner.sqlite` beside the root directory.
fn sibling_ts_owner_db_candidates(root: &Path) -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    let mut push = |path: PathBuf| {
        if !candidates.contains(&path) {
            candidates.push(path);
        }
    };
    if let Some(file_name) = root.file_name().and_then(|name| name.to_str())
        && let Some(stem) = file_name.strip_suffix(HOST_V1_SUFFIX)
        && let Some(parent) = root.parent()
    {
        push(parent.join(format!("{stem}{OWNER_DB_FILE}")));
    }
    push(PathBuf::from(format!(
        "{}.host-owner.sqlite",
        root.display()
    )));
    if let Some(parent) = root.parent() {
        push(parent.join(OWNER_DB_FILE));
    }
    candidates
}

/// Probe a sibling TS owner lease without mutating it: a read-only
/// connection that can take `BEGIN EXCLUSIVE` proves the lease is free
/// (the TS host stopped or crashed, so takeover is legitimate); busy,
/// unreadable, or non-regular candidates fail closed.
fn sibling_ts_lease_held(path: &Path) -> Result<bool, OwnershipError> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(OwnershipError::Io(error)),
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(OwnershipError::Busy(format!(
            "sibling TypeScript host owner lease {} is not a regular file; refusing to start a second owner",
            path.display()
        )));
    }
    let conn = Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| {
        OwnershipError::Busy(format!(
            "sibling TypeScript host owner lease {} could not be verified ({error}); refusing to start a second owner",
            path.display()
        ))
    })?;
    match conn.execute_batch(
        "PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; \
         BEGIN EXCLUSIVE; SELECT count(*) FROM sqlite_master;",
    ) {
        Ok(()) => {
            rollback_quietly(&conn);
            Ok(false)
        }
        Err(error) if is_busy_or_locked(&error) => Ok(true),
        Err(error) => Err(OwnershipError::Busy(format!(
            "sibling TypeScript host owner lease {} could not be verified ({error}); refusing to start a second owner",
            path.display()
        ))),
    }
}

fn assert_no_active_ts_sibling_lease(root: &Path) -> Result<(), OwnershipError> {
    for candidate in sibling_ts_owner_db_candidates(root) {
        if sibling_ts_lease_held(&candidate)? {
            return Err(OwnershipError::Busy(format!(
                "sibling TypeScript host owner lease {} is held by a running TS host; refusing concurrent ownership of {}",
                candidate.display(),
                root.display()
            )));
        }
    }
    Ok(())
}

/// Prepare `root` for lease files: refuse symlinks and an active sibling
/// TS lease first, create the directory, then re-check the root component
/// in case it was swapped while creating.
fn prepare_host_root(root: &Path) -> Result<(), OwnershipError> {
    assert_root_usable(root)?;
    assert_no_active_ts_sibling_lease(root)?;
    std::fs::create_dir_all(root)?;
    assert_root_usable(root)
}

/// The exclusive owner lease for one host root. Released (owner JSON
/// removed, transaction rolled back, database closed) on drop or via
/// [`OwnerLease::release`]; release is idempotent.
pub struct OwnerLease {
    conn: Connection,
    root: PathBuf,
    generation: String,
    custody: CustodyGuard,
    released: bool,
}

impl OwnerLease {
    /// Acquire the owner lease for `root`, creating the root if needed.
    /// Fails closed when another owner already holds the lease.
    pub fn acquire(root: &Path) -> Result<Self, OwnershipError> {
        prepare_host_root(root)?;
        let db_path = root.join(OWNER_DB_FILE);
        let conn = open_exclusive(&db_path, "owner")?;
        let custody = match next_fencing_epoch(root) {
            Ok(epoch) => CustodyGuard {
                root: host_root_id(root),
                epoch,
            },
            Err(error) => {
                rollback_quietly(&conn);
                return Err(error);
            }
        };
        let generation = uuid::Uuid::new_v4().to_string();
        let started_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
            .unwrap_or(0);
        let metadata = json!({
            "formatVersion": OWNER_JSON_FORMAT_VERSION,
            "ownerGeneration": generation,
            "fencingEpoch": custody.fencing_epoch().0,
            "pid": std::process::id(),
            "startedAtMs": started_at_ms,
        });
        let json_path = root.join(OWNER_JSON_FILE);
        if let Err(error) = std::fs::write(&json_path, format!("{metadata}\n")) {
            rollback_quietly(&conn);
            return Err(OwnershipError::Io(error));
        }
        Ok(OwnerLease {
            conn,
            root: root.to_path_buf(),
            generation,
            custody,
            released: false,
        })
    }

    /// The owner generation minted for this lease.
    pub fn generation(&self) -> &str {
        &self.generation
    }

    /// The root identity and fencing epoch held for this lease.
    pub fn custody(&self) -> CustodyGuard {
        self.custody
    }

    /// Release the lease now rather than at drop. Safe to call twice.
    pub fn release(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        let _ = std::fs::remove_file(self.root.join(OWNER_JSON_FILE));
        rollback_quietly(&self.conn);
    }
}

impl Drop for OwnerLease {
    fn drop(&mut self) {
        self.release();
    }
}

/// The sibling data fence: a second exclusive SQLite lease over
/// `.host-data.sqlite`, held for the same lifetime as the owner lease and
/// released before it.
pub struct DataFence {
    conn: Connection,
    released: bool,
}

impl DataFence {
    /// Acquire the data fence for `root`. Fails closed when another
    /// process already holds it.
    pub fn acquire(root: &Path) -> Result<Self, OwnershipError> {
        prepare_host_root(root)?;
        let conn = open_exclusive(&root.join(DATA_DB_FILE), "data fence")?;
        Ok(DataFence {
            conn,
            released: false,
        })
    }

    /// Release the fence now rather than at drop. Safe to call twice.
    pub fn release(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        rollback_quietly(&self.conn);
    }
}

impl Drop for DataFence {
    fn drop(&mut self) {
        self.release();
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_root() {
        let dir = tempfile::tempdir().expect("tempdir");
        let real = dir.path().join("real-root");
        std::fs::create_dir_all(&real).expect("real root");
        let link = dir.path().join("linked-root");
        std::os::unix::fs::symlink(&real, &link).expect("symlink root");

        let lease_err = OwnerLease::acquire(&link);
        let lease_message = match &lease_err {
            Err(OwnershipError::Busy(message)) => message.clone(),
            Err(error) => error.to_string(),
            Ok(_) => String::new(),
        };
        assert!(
            lease_message.contains("symbolic link"),
            "unexpected lease result: {lease_message}"
        );
        drop(lease_err);
        let fence_err = DataFence::acquire(&link);
        let fence_message = match &fence_err {
            Err(OwnershipError::Busy(message)) => message.clone(),
            Err(error) => error.to_string(),
            Ok(_) => String::new(),
        };
        assert!(
            fence_message.contains("symbolic link"),
            "unexpected fence result: {fence_message}"
        );
        drop(fence_err);
        assert!(!real.join(OWNER_DB_FILE).exists());
    }

    #[test]
    fn refuses_active_sibling_ts_lease_and_allows_takeover_after_release() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("profile.host-v1");
        std::fs::create_dir_all(&root).expect("root");
        let sibling = dir.path().join("profile.host-owner.sqlite");
        let holder = Connection::open(&sibling).expect("sibling lease db");
        holder
            .execute_batch(
                "PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; \
                 CREATE TABLE IF NOT EXISTS owner_epoch (generation TEXT NOT NULL);",
            )
            .expect("hold sibling lease");

        let err = OwnerLease::acquire(&root);
        let message = match &err {
            Err(OwnershipError::Busy(message)) => message.clone(),
            Err(error) => error.to_string(),
            Ok(_) => String::new(),
        };
        assert!(
            message.contains("TypeScript host"),
            "unexpected acquire result: {message}"
        );
        drop(err);
        assert!(!root.join(OWNER_DB_FILE).exists());

        rollback_quietly(&holder);
        drop(holder);
        let mut lease = OwnerLease::acquire(&root).expect("takeover after TS release");
        lease.release();
    }

    #[test]
    fn custody_root_is_stable_and_fencing_epochs_advance_monotonically() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("host-root");

        let mut first = OwnerLease::acquire(&root).expect("first lease");
        let first_custody = first.custody();
        assert_eq!(first_custody.fencing_epoch(), FencingEpoch(1));
        assert_eq!(first_custody.host_root_id_hex().len(), 64);
        first.release();
        drop(first);

        let mut second = OwnerLease::acquire(&root).expect("second lease");
        let second_custody = second.custody();
        assert_eq!(second_custody.fencing_epoch(), FencingEpoch(2));
        assert_eq!(second_custody.host_root_id(), first_custody.host_root_id());
        second.release();
    }

    #[test]
    fn allows_unlocked_preexisting_sibling_lease_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("host-root");
        let sibling = PathBuf::from(format!("{}.host-owner.sqlite", root.display()));
        {
            let conn = Connection::open(&sibling).expect("sibling lease db");
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS owner_epoch (generation TEXT NOT NULL);",
            )
            .expect("init sibling lease db");
        }

        let mut lease = OwnerLease::acquire(&root).expect("unlocked sibling does not block");
        lease.release();
    }
}
