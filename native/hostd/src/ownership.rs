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
use std::sync::{Arc, RwLock, RwLockReadGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use poracode_custody::{FencingEpoch, HostRootId};
use rusqlite::{Connection, OpenFlags};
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
/// Owned-root manifest compatible with `readHostRootManifest`.
pub const HOST_ROOT_MANIFEST_FILE: &str = "host-root.json";
/// Owned-root suffix shared with the TypeScript host layout: a
/// `<namespace>.host-v1` data root pairs with the sibling TS owner lease
/// `<namespace>.host-owner.sqlite` in the same parent directory.
const HOST_V1_SUFFIX: &str = ".host-v1";

// The native CLI also accepts the already-suffixed data root as PORACODE_BASE_DIR.
fn manifest_namespace<'a>(root: &'a str, supplied: Option<&'a str>) -> &'a str {
    let derived = root.strip_suffix(HOST_V1_SUFFIX).unwrap_or(root);
    supplied
        .map(str::trim)
        .filter(|s| !s.is_empty() && Path::new(s) != Path::new(root))
        .unwrap_or(derived)
}

// Compare the launcher spelling first. Resolve only the trusted launch path,
// never a path taken from a manifest (which could point at a remote share).
fn manifest_paths_match(record: &serde_json::Value, root: &Path, supplied: Option<&str>) -> bool {
    let stored = record["profileNamespace"].as_str().map(Path::new);
    let data_root = record["dataRoot"].as_str().map(Path::new);
    let original = root.to_string_lossy();
    let namespace = manifest_namespace(&original, supplied);
    let matches = |path: &Path| {
        if data_root != Some(path) {
            return false;
        }
        let text = path.to_string_lossy();
        let derived = manifest_namespace(&text, None);
        let from_root = namespace == manifest_namespace(&original, None);
        stored == Some(Path::new(namespace))
            || (from_root && (stored == Some(path) || stored == Some(Path::new(derived))))
    };
    if matches(root) {
        return true;
    }
    let Ok(canonical) = root.canonicalize() else {
        return false;
    };
    #[cfg(windows)]
    if let Some(text) = canonical.to_str() {
        if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
            return matches(Path::new(&format!(r"\\{unc}")));
        }
        if let Some(drive) = text.strip_prefix(r"\\?\") {
            return matches(Path::new(drive));
        }
    }
    matches(&canonical)
}

/// Validate an existing manifest before opening the database. A delegated
/// desktop owner may validate the root but must not initialize it.
fn validate_host_root_manifest(
    root: &Path,
    profile_namespace: Option<&str>,
) -> std::io::Result<bool> {
    use std::io::{Error, ErrorKind, Read};

    let invalid = || {
        Error::new(
            ErrorKind::InvalidData,
            "invalid or inactive host root manifest",
        )
    };
    let file = match crate::managed_supervisor::scanner_file::open_regular_file(
        &root.join(HOST_ROOT_MANIFEST_FILE),
    ) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            // An interrupted import must never be treated as an empty root.
            for marker in [
                "host-import.json",
                "host-activation.json",
                "poracode-backup.json",
            ] {
                match std::fs::symlink_metadata(root.join(marker)) {
                    Ok(_) => return Err(invalid()),
                    Err(error) if error.kind() == ErrorKind::NotFound => {}
                    Err(error) => return Err(error),
                }
            }
            return Ok(false);
        }
        Err(error) => return Err(error),
    };
    let mut bytes = Vec::new();
    file.take(4097).read_to_end(&mut bytes)?;
    if bytes.len() > 4096 {
        return Err(invalid());
    }
    let record: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    let timestamp = |value: &serde_json::Value| {
        value
            .as_str()
            .and_then(crate::child_media::parse_iso8601_ms)
            .is_some()
    };
    let source = &record["source"];
    if !matches!(record["layoutVersion"].as_u64(), Some(1 | 2))
        || !manifest_paths_match(&record, root, profile_namespace)
        || !timestamp(&record["createdAt"])
        || source["activation"] != "ready"
    {
        return Err(invalid());
    }
    match source["kind"].as_str() {
        Some("empty") => {}
        Some("offline-backup")
            if source["activationVersion"] == 1
                && timestamp(&source["activatedAt"])
                && source["receiptSha256"].as_str().is_some_and(|s| {
                    s.len() == 64
                        && s.bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                }) => {}
        _ => return Err(invalid()),
    }
    Ok(true)
}

pub fn require_host_root_manifest(
    root: &Path,
    profile_namespace: Option<&str>,
) -> std::io::Result<()> {
    if !validate_host_root_manifest(root, profile_namespace)? {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "missing host root manifest",
        ));
    }
    Ok(())
}

/// Publish `host-root.json` on an owned data root when no manifest exists yet.
/// Existing manifests (including activated offline-backup receipts) are left untouched.
pub fn ensure_host_root_manifest(
    root: &Path,
    profile_namespace: Option<&str>,
) -> std::io::Result<()> {
    let path = root.join(HOST_ROOT_MANIFEST_FILE);
    if validate_host_root_manifest(root, profile_namespace)? {
        return Ok(());
    }
    let root_str = root.to_string_lossy();
    let namespace = manifest_namespace(&root_str, profile_namespace);
    let payload = json!({
        "layoutVersion": 1,
        "profileNamespace": namespace,
        "dataRoot": root_str.as_ref(),
        "createdAt": poracode_hostdb_writer::writer::now_iso(),
        "source": {
            "kind": "empty",
            "activation": "ready",
        },
    });
    let serialized = serde_json::to_string_pretty(&payload)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    crate::private_file::replace(&path, &format!("{serialized}\n"))
}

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
    if path.symlink_metadata().is_ok_and(|meta| !meta.is_file()) {
        return Err(OwnershipError::Busy(
            "invalid fencing epoch file".to_owned(),
        ));
    }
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
    crate::private_file::replace(&path, &format!("{}\n", next.0))?;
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

// Resolve only macOS system aliases. SQLite NOFOLLOW must still reject any
// symlink below them, including the profile, executor state and database.
#[cfg(target_os = "macos")]
pub fn sqlite_system_path(path: &Path) -> std::io::Result<PathBuf> {
    for prefix in [Path::new("/var"), Path::new("/tmp")] {
        if let Ok(tail) = path.strip_prefix(prefix) {
            return Ok(prefix.canonicalize()?.join(tail));
        }
    }
    Ok(path.to_owned())
}

// SQLite NOFOLLOW rejects even system aliases such as /var on macOS.
// Resolve ancestors only. Never resolve the lease itself or the owned root.
pub(crate) fn lease_path(path: &Path, inside_root: bool) -> std::io::Result<PathBuf> {
    #[cfg(unix)]
    {
        let parent = if inside_root {
            path.parent().and_then(Path::parent)
        } else {
            path.parent()
        };
        if let Some(dir) = parent.filter(|p| !p.as_os_str().is_empty())
            && let Ok(tail) = path.strip_prefix(dir)
        {
            return Ok(dir.canonicalize()?.join(tail));
        }
    }
    #[cfg(not(unix))]
    let _ = inside_root;
    Ok(path.to_owned())
}

fn open_exclusive(path: &Path, label: &str) -> Result<Connection, OwnershipError> {
    let conn = Connection::open_with_flags(
        lease_path(path, true)?,
        OpenFlags::default() | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|e| classify_sqlite(e, label, path))?;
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

pub(crate) fn is_busy_or_locked(error: &rusqlite::Error) -> bool {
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
        lease_path(path,false)?,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX | OpenFlags::SQLITE_OPEN_NOFOLLOW,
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

/// Hold the same namespace lock as desktop and headless, including while
/// creating the data directory. A successful probe alone cannot prevent a
/// competing import from replacing the directory after startup.
fn namespace_file(root: &Path, suffix: &str) -> Result<Option<PathBuf>, OwnershipError> {
    let Some(stem) = root
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(|name| name.strip_suffix(HOST_V1_SUFFIX))
    else {
        return Ok(None);
    };
    if stem.is_empty() || matches!(stem, "." | "..") {
        return Err(OwnershipError::Busy("invalid profile namespace".into()));
    }
    Ok(Some(root.with_file_name(format!("{stem}{suffix}"))))
}

fn lock_namespace(root: &Path, suffix: &str) -> Result<Option<Connection>, OwnershipError> {
    let Some(path) = namespace_file(root, suffix)? else {
        return Ok(None);
    };
    match std::fs::symlink_metadata(&path) {
        Ok(meta) if !meta.is_file() => {
            return Err(OwnershipError::Busy(format!(
                "invalid profile lock {}",
                path.display()
            )));
        }
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
        _ => {}
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Never open and close an existing SQLite file outside SQLite:
        // that could release process-wide advisory locks.
        match std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&path)
        {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.into()),
        }
    }
    let classify = |error| classify_sqlite(error, "namespace", &path);
    let conn = Connection::open_with_flags(
        lease_path(&path, false)?,
        OpenFlags::default() | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(classify)?;
    conn.execute_batch("PRAGMA busy_timeout = 250; BEGIN EXCLUSIVE;")
        .map_err(classify)?;
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(classify)?;
    if !matches!(version, 0 | 1) {
        return Err(OwnershipError::Busy(
            "unsupported namespace lease version".into(),
        ));
    }
    Ok(Some(conn))
}

/// Both profile locks use the launcher's v1 epoch schema. Retain exclusive
/// custody across the durable epoch commit, including while stdin drains.
fn publish_epoch(
    conn: Option<Connection>,
    table: &'static str,
    generation: &str,
) -> Result<Option<Connection>, OwnershipError> {
    let Some(conn) = conn else { return Ok(None) };
    conn.execute_batch(&format!(
        "PRAGMA locking_mode = EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS {table} (generation TEXT NOT NULL);
        PRAGMA user_version = 1;
        DELETE FROM {table};"
    ))
    .map_err(OwnershipError::Sqlite)?;
    conn.execute(
        &format!("INSERT INTO {table}(generation) VALUES (?)"),
        [generation],
    )
    .map_err(OwnershipError::Sqlite)?;
    conn.execute_batch("COMMIT")
        .map_err(OwnershipError::Sqlite)?;
    Ok(Some(conn))
}

/// The outer locks must precede profile initialization. No file inside the
/// owned directory may be created before the launcher checks import policy.
pub struct ProfileAdmission {
    namespace: Connection,
    writer: Connection,
    root: PathBuf,
    generation: String,
}

impl ProfileAdmission {
    pub fn acquire(root: &Path) -> Result<Self, OwnershipError> {
        if !root.is_absolute() {
            return Err(OwnershipError::Busy(
                "expected absolute profile path".into(),
            ));
        }
        assert_root_usable(root)?;
        let invalid = || OwnershipError::Busy("expected a mapped host profile".into());
        let namespace = lock_namespace(root, OWNER_DB_FILE)?.ok_or_else(invalid)?;
        let mut attempts = 0;
        let writer = loop {
            match lock_namespace(root, DATA_DB_FILE) {
                Err(OwnershipError::Busy(message)) if message.contains("held by another owner") => {
                    attempts += 1;
                    if attempts == 3 {
                        return Err(OwnershipError::Busy(
                            "data custody held by another owner".into(),
                        ));
                    }
                    std::thread::sleep(std::time::Duration::from_millis(500));
                }
                result => break result?.ok_or_else(invalid)?,
            }
        };
        let generation = uuid::Uuid::new_v4().to_string();
        let namespace =
            publish_epoch(Some(namespace), "owner_epoch", &generation)?.ok_or_else(invalid)?;
        let writer =
            publish_epoch(Some(writer), "fence_epoch", &generation)?.ok_or_else(invalid)?;
        Ok(Self {
            namespace,
            writer,
            root: root.to_owned(),
            generation,
        })
    }

    pub fn generation(&self) -> &str {
        &self.generation
    }

    /// The shell owns the namespace across backend restarts. Its backend
    /// takes the writer fence independently, so orphaned writes still block
    /// a new owner even after the shell's private pipe closes.
    pub fn into_desktop_namespace(self) -> Connection {
        self.namespace
    }

    pub fn open(self) -> Result<(OwnerLease, DataFence), OwnershipError> {
        let root = &self.root;
        assert_root_usable(root)?;
        if !root.is_dir() {
            return Err(OwnershipError::Busy(
                "host root has not been prepared".into(),
            ));
        }
        let mut lease = OwnerLease::lock(root)?;
        lease.namespace = Some(self.namespace);
        lease.writer_fence = Some(self.writer);
        let fence = lease.acquire_data_fence()?;
        Ok((lease, fence))
    }
}

/// The exclusive owner lease for one host root. Released (owner JSON
/// removed, transaction rolled back, database closed) on drop or via
/// [`OwnerLease::release`]; release is idempotent.
pub struct OwnerLease {
    conn: Option<Connection>,
    namespace: Option<Connection>,
    writer_fence: Option<Connection>,
    root: PathBuf,
    generation: String,
    started_at: Option<String>,
    custody: CustodyGuard,
}

fn sibling_owner_record_path(root: &Path) -> Result<Option<(PathBuf, String)>, OwnershipError> {
    let Some(path) = namespace_file(root, OWNER_JSON_FILE)? else {
        return Ok(None);
    };
    let Some(ns) = root
        .to_str()
        .and_then(|s| s.strip_suffix(HOST_V1_SUFFIX))
        .map(str::to_owned)
    else {
        return Ok(None);
    };
    Ok(Some((path, ns)))
}

fn write_sibling_owner_record(
    root: &Path,
    generation: &str,
    started_at: &str,
    phase: &str,
) -> Result<(), OwnershipError> {
    let Some((record_path, profile_namespace)) = sibling_owner_record_path(root)? else {
        return Ok(());
    };
    let Some(data_root) = root.to_str() else {
        return Ok(());
    };
    let payload = json!({
        "formatVersion": OWNER_JSON_FORMAT_VERSION,
        "profileNamespace": profile_namespace,
        "dataRoot": data_root,
        "generation": generation,
        "pid": std::process::id(),
        "kind": "headless",
        "phase": phase,
        "startedAt": started_at,
        "managedHostProtocol": 1,
    });
    crate::private_file::replace(
        &record_path,
        &format!(
            "{}\n",
            serde_json::to_string_pretty(&payload).unwrap_or_else(|_| payload.to_string())
        ),
    )
    .map_err(OwnershipError::Io)
}

impl OwnerLease {
    /// Acquire the owner lease for `root`, creating the root if needed.
    /// Fails closed when another owner already holds the lease.
    pub fn acquire(root: &Path) -> Result<Self, OwnershipError> {
        assert_root_usable(root)?;
        assert_no_active_ts_sibling_lease(root)?;
        let namespace = lock_namespace(root, OWNER_DB_FILE)?;
        let writer_fence = lock_namespace(root, DATA_DB_FILE)?;
        std::fs::create_dir_all(root)?;
        assert_root_usable(root)?;
        let mut lease = Self::lock(root)?;
        lease.writer_fence = publish_epoch(writer_fence, "fence_epoch", &lease.generation)?;
        lease.namespace = publish_epoch(namespace, "owner_epoch", &lease.generation)?;
        let started_at = poracode_hostdb_writer::writer::now_iso();
        if let Err(err) = write_sibling_owner_record(root, &lease.generation, &started_at, "ready")
        {
            lease.release();
            return Err(err);
        }
        lease.started_at = Some(started_at);
        Ok(lease)
    }

    /// Our namespace lock would look like a competing launcher to a fresh probe.
    pub fn acquire_data_fence(&self) -> Result<DataFence, OwnershipError> {
        if self.conn.is_none() {
            return Err(OwnershipError::Busy("owner already released".into()));
        }
        assert_root_usable(&self.root)?;
        DataFence::lock(&self.root)
    }

    fn lock(root: &Path) -> Result<Self, OwnershipError> {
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
        if let Err(error) = crate::private_file::replace(&json_path, &format!("{metadata}\n")) {
            rollback_quietly(&conn);
            return Err(OwnershipError::Io(error));
        }
        Ok(OwnerLease {
            conn: Some(conn),
            namespace: None,
            writer_fence: None,
            root: root.to_path_buf(),
            generation,
            started_at: None,
            custody,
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
        if let Some(conn) = self.conn.take() {
            if let Some(started_at) = self.started_at.take() {
                let _ = write_sibling_owner_record(
                    &self.root,
                    &self.generation,
                    &started_at,
                    "stopped",
                );
            }
            let _ = std::fs::remove_file(self.root.join(OWNER_JSON_FILE));
            rollback_quietly(&conn);
            drop(conn);
            self.writer_fence.take();
            self.namespace.take();
        }
    }
}

impl Drop for OwnerLease {
    fn drop(&mut self) {
        self.release();
    }
}

/// A root-bound permit revoked before the data fence is released.
#[derive(Clone)]
pub struct EnvironmentWritePermit {
    root: PathBuf,
    live: Arc<RwLock<bool>>,
}

impl EnvironmentWritePermit {
    /// Hold the permit throughout a root-local environment store transaction.
    pub fn acquire(&self, root: &Path) -> Option<RwLockReadGuard<'_, bool>> {
        if std::fs::canonicalize(root).ok().as_ref() != Some(&self.root) {
            return None;
        }
        let guard = self.live.read().unwrap_or_else(|e| e.into_inner());
        if !*guard {
            return None;
        }
        Some(guard)
    }
}

/// The sibling data fence: a second exclusive SQLite lease over
/// `.host-data.sqlite`, held for the same lifetime as the owner lease and
/// released before it.
pub struct DataFence {
    conn: Connection,
    released: bool,
    environment_permit: EnvironmentWritePermit,
}

impl DataFence {
    /// Acquire the data fence for `root`. Fails closed when another
    /// process already holds it.
    pub fn acquire(root: &Path) -> Result<Self, OwnershipError> {
        prepare_host_root(root)?;
        Self::lock(root)
    }

    fn lock(root: &Path) -> Result<Self, OwnershipError> {
        let conn = open_exclusive(&root.join(DATA_DB_FILE), "data fence")?;
        let environment_permit = EnvironmentWritePermit {
            root: std::fs::canonicalize(root)?,
            live: Arc::new(RwLock::new(true)),
        };
        Ok(DataFence {
            conn,
            released: false,
            environment_permit,
        })
    }

    pub fn environment_write_permit(&self) -> EnvironmentWritePermit {
        self.environment_permit.clone()
    }

    /// Release the fence now rather than at drop. Safe to call twice.
    pub fn release(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        *self
            .environment_permit
            .live
            .write()
            .unwrap_or_else(|e| e.into_inner()) = false;
        rollback_quietly(&self.conn);
    }
}

impl Drop for DataFence {
    fn drop(&mut self) {
        self.release();
    }
}

/// Delegated data custody for Electron desktop mode, where the Electron shell
/// retains the outer `.host-owner.sqlite` / `.host-owner.json` lease and
/// delegates only the exclusive data fence and generation to `poracode-hostd`.
pub struct DelegatedCustody {
    outer_fence: Option<Connection>,
    inner_fence: Option<DataFence>,
    generation: String,
    custody: CustodyGuard,
}

impl DelegatedCustody {
    /// Acquire the delegated data fence (optional explicit `--data-fence` path
    /// plus `root/.host-data.sqlite`) and advance `.host-fencing-epoch` without
    /// modifying or colliding with the caller's outer `.host-owner` lease.
    pub fn acquire(
        root: &Path,
        data_fence_path: Option<&Path>,
        owner_generation: Option<&str>,
    ) -> Result<Self, OwnershipError> {
        assert_root_usable(root)?;
        std::fs::create_dir_all(root)?;
        assert_root_usable(root)?;
        let outer_fence = match data_fence_path {
            Some(path) if path != root.join(DATA_DB_FILE) => {
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                Some(open_exclusive(path, "delegated data fence")?)
            }
            _ => None,
        };
        let inner_fence = DataFence::lock(root)?;
        let epoch = next_fencing_epoch(root)?;
        let custody = CustodyGuard {
            root: host_root_id(root),
            epoch,
        };
        let generation = owner_generation
            .filter(|g| !g.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        Ok(Self {
            outer_fence,
            inner_fence: Some(inner_fence),
            generation,
            custody,
        })
    }

    pub fn generation(&self) -> &str {
        &self.generation
    }

    pub fn custody(&self) -> CustodyGuard {
        self.custody
    }

    pub fn environment_write_permit(&self) -> Option<EnvironmentWritePermit> {
        self.inner_fence
            .as_ref()
            .map(DataFence::environment_write_permit)
    }

    pub fn release(&mut self) {
        if let Some(mut fence) = self.inner_fence.take() {
            fence.release();
        }
        if let Some(conn) = self.outer_fence.take() {
            rollback_quietly(&conn);
        }
    }
}

impl Drop for DelegatedCustody {
    fn drop(&mut self) {
        self.release();
    }
}

/// A managed host owns the inner data root. Its launcher retains the outer
/// namespace lock, shared with older installs, for import and client discovery.
/// Never relax standalone acquisition: only the declared live generation can
/// delegate, and both paths must hold exactly the same inner locks.
pub fn managed_custody(
    root: &Path,
    generation: &str,
    desktop_writer: bool,
) -> Result<(OwnerLease, DataFence), OwnershipError> {
    assert_root_usable(root)?;
    let refused =
        || OwnershipError::Busy("managed host requires an active matching namespace lease".into());
    let namespace = root
        .to_str()
        .and_then(|s| s.strip_suffix(HOST_V1_SUFFIX))
        .ok_or_else(refused)?;
    if !root.is_absolute() || !root.is_dir() || generation.is_empty() {
        return Err(refused());
    }
    let outer = PathBuf::from(format!("{namespace}{OWNER_DB_FILE}"));
    let record = PathBuf::from(format!("{namespace}{OWNER_JSON_FILE}"));
    let verify = || -> Result<(), OwnershipError> {
        let meta = std::fs::symlink_metadata(&record)?;
        if !meta.is_file() || meta.len() > 16384 || !sibling_ts_lease_held(&outer)? {
            return Err(refused());
        }
        let value: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&record)?).map_err(|_| refused())?;
        if value["formatVersion"] != 1
            || value["managedHostProtocol"] != 1
            || (desktop_writer && value["kind"] != "desktop")
            || value["generation"] != generation
            || value["profileNamespace"] != namespace
            || value["dataRoot"].as_str() != root.to_str()
            || !matches!(value["phase"].as_str(), Some("preparing" | "ready"))
        {
            return Err(refused());
        }
        Ok(())
    };
    verify()?;
    for sibling in sibling_ts_owner_db_candidates(root) {
        if sibling != outer && sibling_ts_lease_held(&sibling)? {
            return Err(refused());
        }
    }
    let writer_fence = lock_namespace(root, DATA_DB_FILE)?;
    let mut lease = OwnerLease::lock(root)?;
    lease.writer_fence = publish_epoch(writer_fence, "fence_epoch", &lease.generation)?;
    let fence = DataFence::lock(root)?;
    verify()?;
    Ok((lease, fence))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn publication_never_writes_through_metadata_links() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let target = root.join("unrelated");
        std::fs::write(&target, "42").unwrap();
        symlink(&target, root.join(OWNER_JSON_FILE)).unwrap();
        let lease = OwnerLease::acquire(root).unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "42");
        assert_eq!(
            root.join(OWNER_JSON_FILE)
                .metadata()
                .unwrap()
                .permissions()
                .mode()
                & 0o077,
            0
        );
        drop(lease);
        std::fs::remove_file(root.join(FENCING_EPOCH_FILE)).unwrap();
        symlink(&target, root.join(FENCING_EPOCH_FILE)).unwrap();
        assert!(OwnerLease::acquire(root).is_err());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "42");
    }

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
    fn environment_write_permit_is_root_bound_and_revoked_on_release() {
        let root = tempfile::tempdir().expect("root");
        let other = tempfile::tempdir().expect("other root");
        let mut fence = DataFence::acquire(root.path()).expect("data fence");
        let permit = fence.environment_write_permit();
        assert!(permit.acquire(other.path()).is_none());
        assert!(permit.acquire(root.path()).is_some());
        fence.release();
        assert!(permit.acquire(root.path()).is_none());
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
    fn mapped_owner_retains_namespace_until_explicit_release() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("QA profile.host-v1");
        let outer = dir.path().join("QA profile.host-owner.sqlite");
        let mut owner = OwnerLease::acquire(&root).unwrap();
        let fence = owner.acquire_data_fence().unwrap();
        assert!(sibling_ts_lease_held(&outer).unwrap());
        drop(fence);
        assert!(sibling_ts_lease_held(&outer).unwrap());
        owner.release();
        assert!(owner.acquire_data_fence().is_err());
        let launcher = Connection::open(outer).unwrap();
        launcher.execute_batch("BEGIN EXCLUSIVE").unwrap();
        let generation: String = launcher
            .query_row("SELECT generation FROM owner_epoch", [], |r| r.get(0))
            .unwrap();
        assert_eq!(generation, owner.generation());
    }

    #[test]
    fn orphaned_backend_prevents_native_owner_from_touching_the_profile() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("p.host-v1");
        let fence_path = dir.path().join("p.host-data.sqlite");
        let backend = Connection::open(&fence_path).unwrap();
        backend.execute_batch("BEGIN EXCLUSIVE").unwrap();
        assert!(matches!(
            OwnerLease::acquire(&root),
            Err(OwnershipError::Busy(_))
        ));
        assert!(!root.exists());
        drop(backend);
        let owner = OwnerLease::acquire(&root).unwrap();
        assert!(sibling_ts_lease_held(&fence_path).unwrap());
        drop(owner);
        assert!(!sibling_ts_lease_held(&fence_path).unwrap());
    }

    #[test]
    fn unknown_namespace_format_is_preserved_before_root_creation() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("p.host-v1");
        let outer = dir.path().join("p.host-owner.sqlite");
        let launcher = Connection::open(outer).unwrap();
        launcher.execute_batch("PRAGMA user_version = 42").unwrap();
        assert!(OwnerLease::acquire(&root).is_err());
        assert!(!root.exists());
        assert_eq!(
            launcher
                .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            42
        );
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

    #[test]
    fn acquire_and_release_publish_sibling_host_owner_record() {
        let dir = tempfile::tempdir().expect("tempdir");
        let ns = dir.path().join("demo");
        let root = dir.path().join("demo.host-v1");
        let record_path = dir.path().join("demo.host-owner.json");
        let mut lease = OwnerLease::acquire(&root).expect("acquire");
        let ready: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&record_path).expect("read owner record"))
                .expect("json");
        assert_eq!(ready["formatVersion"], 1);
        assert_eq!(ready["profileNamespace"], ns.to_string_lossy().as_ref());
        assert_eq!(ready["dataRoot"], root.to_string_lossy().as_ref());
        assert_eq!(ready["generation"], lease.generation());
        assert_eq!(ready["kind"], "headless");
        assert_eq!(ready["phase"], "ready");

        lease.release();
        let stopped: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&record_path).expect("read stopped record"))
                .expect("json");
        assert_eq!(stopped["phase"], "stopped");
        assert_eq!(stopped["generation"], lease.generation());
    }

    #[test]
    fn native_root_alias_reopens_the_same_namespace_only() {
        let dir = tempfile::tempdir().unwrap();
        let canonical_dir = dir.path().canonicalize().unwrap();
        #[cfg(windows)]
        let canonical_dir = {
            let text = canonical_dir.to_str().unwrap();
            if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
                PathBuf::from(format!(r"\\{unc}"))
            } else if let Some(drive) = text.strip_prefix(r"\\?\") {
                PathBuf::from(drive)
            } else {
                canonical_dir
            }
        };
        let root = canonical_dir.join("demo.host-v1");
        std::fs::create_dir(&root).unwrap();
        ensure_host_root_manifest(&root, root.to_str()).unwrap();
        let path = root.join(HOST_ROOT_MANIFEST_FILE);
        let mut record: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            record["profileNamespace"],
            json!(canonical_dir.join("demo"))
        );
        ensure_host_root_manifest(&root, None).unwrap();
        let alias = canonical_dir.join("child");
        std::fs::create_dir(&alias).unwrap();
        ensure_host_root_manifest(&alias.join("../demo.host-v1"), None).unwrap();
        record["profileNamespace"] = json!(root);
        std::fs::write(&path, record.to_string()).unwrap();
        ensure_host_root_manifest(&root, None).unwrap();
        assert!(ensure_host_root_manifest(&root, Some("another")).is_err());
    }

    #[test]
    fn manifest_requires_activation_and_rejects_orphaned_receipts() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        let path = root.join(HOST_ROOT_MANIFEST_FILE);
        let receipt = root.join("host-import.json");
        std::fs::write(&receipt, "{}").unwrap();
        assert!(ensure_host_root_manifest(root, None).is_err());
        assert!(!path.exists());
        let mut record = json!({
            "profileNamespace":root,"dataRoot":root,"layoutVersion":2,
            "createdAt":"2026-03-01T10:00:00.000Z",
            "source":{"kind":"offline-backup","activation":"ready",
                "activationVersion":1,"activatedAt":"2026-03-01T11:00:00.000Z",
                "receiptSha256":"a".repeat(64)}
        });
        let write = |record: &serde_json::Value| std::fs::write(&path, record.to_string()).unwrap();
        write(&record);
        ensure_host_root_manifest(root, None).expect("activated v2 profile");
        record["source"]["activationVersion"] = json!(2);
        write(&record);
        assert!(ensure_host_root_manifest(root, None).is_err());
        record["source"]["activationVersion"] = json!(1);
        record["layoutVersion"] = json!(3);
        write(&record);
        assert!(ensure_host_root_manifest(root, None).is_err());
        record["layoutVersion"] = json!(1);
        record["extra"] = json!("x".repeat(4096));
        write(&record);
        assert!(ensure_host_root_manifest(root, None).is_err());
    }

    #[test]
    fn ensure_host_root_manifest_writes_once_and_preserves_existing() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("demo.host-v1");
        std::fs::create_dir_all(&root).expect("create root");
        ensure_host_root_manifest(&root, Some("/custom/ns")).expect("create manifest");

        let manifest_path = root.join(HOST_ROOT_MANIFEST_FILE);
        let parsed: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&manifest_path).expect("read manifest"))
                .expect("json");
        assert_eq!(parsed["layoutVersion"], 1);
        assert_eq!(parsed["profileNamespace"], "/custom/ns");
        assert_eq!(parsed["dataRoot"], root.to_string_lossy().as_ref());
        assert_eq!(parsed["source"]["kind"], "empty");
        assert_eq!(parsed["source"]["activation"], "ready");
        ensure_host_root_manifest(&root, Some("/custom/ns")).expect("reopen");
        assert!(ensure_host_root_manifest(&root, Some("/other/ns")).is_err());

        std::fs::write(&manifest_path, "{\"keep\":true}\n").expect("custom manifest");
        assert!(ensure_host_root_manifest(&root, Some("/other/ns")).is_err());
        assert_eq!(
            std::fs::read_to_string(&manifest_path).expect("read preserved"),
            "{\"keep\":true}\n"
        );
    }
}
