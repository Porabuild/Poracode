//! Private, offline pre-migration snapshots for native upgrades.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use serde_json::json;
use sha2::{Digest, Sha256};

use crate::import_database::{
    create_private_destination, independent_file_identity, open_exclusive_query_only,
};
use crate::ownership::{DATA_DB_FILE, OWNER_DB_FILE};
use crate::sqlite_ops::backup_database;

#[cfg(not(windows))]
use crate::import_database::FileIdentity;
#[cfg(windows)]
use crate::windows_file::FileIdentity;

const DATABASE: &str = "state.sqlite";
const CUSTODY: &str = "execution-custody.sqlite";
const RECEIPT: &str = "poracode-backup.json";

fn private_directory(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    return crate::windows_file::create_owner_only_directory(path).map_err(|e| e.to_string());
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .mode(0o700)
            .create(path)
            .map_err(|e| e.to_string())
    }
    #[cfg(not(any(windows, unix)))]
    fs::create_dir(path).map_err(|e| e.to_string())
}

fn regular_directory(path: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err("Snapshot directory is a reparse point.".into());
        }
    }
    if !meta.file_type().is_dir() {
        return Err("Snapshot directory is not a regular directory.".into());
    }
    Ok(())
}

pub(crate) fn directory_identity(path: &Path) -> Result<(u64, u64), String> {
    regular_directory(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let metadata = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
        Ok((metadata.dev(), metadata.ino()))
    }
    #[cfg(windows)]
    {
        use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
        use windows::Win32::{
            Foundation::HANDLE,
            Storage::FileSystem::{
                BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT,
                FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
                GetFileInformationByHandle,
            },
        };
        let file = OpenOptions::new()
            .access_mode(0)
            .custom_flags((FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).0)
            .open(path)
            .map_err(|e| e.to_string())?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: file owns the live handle and info is writable.
        unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
            .map_err(|e| e.to_string())?;
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
            return Err("Snapshot directory is a reparse point.".into());
        }
        Ok((
            u64::from(info.dwVolumeSerialNumber),
            (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        ))
    }
    #[cfg(not(any(unix, windows)))]
    Err("Snapshot directory identity is unavailable.".into())
}

struct CaptureCleanup {
    directories: BTreeMap<PathBuf, (u64, u64)>,
    files: Vec<(PathBuf, FileIdentity)>,
    links: Vec<(PathBuf, String)>,
    armed: bool,
}

impl CaptureCleanup {
    fn new(root: &Path) -> Result<Self, String> {
        Ok(Self {
            directories: BTreeMap::from([(root.to_owned(), directory_identity(root)?)]),
            files: Vec::new(),
            links: Vec::new(),
            armed: true,
        })
    }

    fn directory(&mut self, path: &Path) -> Result<(), String> {
        self.directories
            .insert(path.to_owned(), directory_identity(path)?);
        Ok(())
    }

    fn file(&mut self, path: &Path) -> Result<(), String> {
        self.files
            .push((path.to_owned(), independent_file_identity(path, false)?));
        Ok(())
    }

    fn parents_unchanged(&self, path: &Path) -> bool {
        let ancestors: Vec<_> = path
            .ancestors()
            .filter_map(|dir| self.directories.get(dir).map(|id| (dir, id)))
            .collect();
        ancestors
            .into_iter()
            .rev()
            .all(|(dir, id)| directory_identity(dir).is_ok_and(|current| current == *id))
    }
}

impl Drop for CaptureCleanup {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        for (path, identity) in self.files.iter().rev() {
            if !self.parents_unchanged(path) {
                continue;
            }
            #[cfg(windows)]
            let _ = crate::windows_file::remove_snapshot_file(path, *identity);
            #[cfg(not(windows))]
            if independent_file_identity(path, false).is_ok_and(|current| current == *identity) {
                let _ = fs::remove_file(path);
            }
        }
        for (path, target) in &self.links {
            if self.parents_unchanged(path)
                && fs::read_link(path).is_ok_and(|current| current == Path::new(target))
            {
                let _ = fs::remove_file(path);
            }
        }
        // Reverse path order visits children before their parent.
        for path in self.directories.keys().rev() {
            if self.parents_unchanged(path) {
                let _ = fs::remove_dir(path);
            }
        }
    }
}

fn exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}

// Hold the same namespace and data locks used by the host. These are separate
// SQLite lease files. The application database is never opened for writing.
fn lock_profile(root: &Path) -> Result<Vec<rusqlite::Connection>, String> {
    let mut paths = Vec::new();
    if let Some(stem) = root
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(|s| s.strip_suffix(".host-v1"))
    {
        if stem.is_empty() || matches!(stem, "." | "..") {
            return Err("Invalid profile namespace.".into());
        }
        let parent = root.parent().ok_or("Missing profile parent.")?;
        paths.push(parent.join(format!("{stem}{OWNER_DB_FILE}")));
        paths.push(parent.join(format!("{stem}{DATA_DB_FILE}")));
    } else {
        return Err("Snapshot requires a mapped .host-v1 profile.".into());
    }
    // Older TypeScript layouts also probe these sibling lease locations.
    let mut appended = root.as_os_str().to_os_string();
    appended.push(".host-owner.sqlite");
    let mut alternatives = vec![PathBuf::from(appended)];
    if let Some(parent) = root.parent() {
        alternatives.push(parent.join(OWNER_DB_FILE));
    }
    for path in alternatives {
        if exists(&path)? && !paths.contains(&path) {
            paths.push(path);
        }
    }
    paths.push(root.join(OWNER_DB_FILE));
    paths.push(root.join(DATA_DB_FILE));
    let mut locks = Vec::new();
    for path in paths {
        if !exists(&path)? {
            create_private_destination(&path)?;
        }
        independent_file_identity(&path, false)?;
        let connection = open_exclusive_query_only(&path).map_err(|_| {
            "The profile is owned or its custody lock cannot be verified.".to_owned()
        })?;
        locks.push(connection);
    }
    Ok(locks)
}

fn excluded(name: &str) -> bool {
    matches!(
        name,
        DATABASE
            | "state.sqlite-wal"
            | "state.sqlite-shm"
            | "state.sqlite-journal"
            | CUSTODY
            | "execution-custody.sqlite-wal"
            | "execution-custody.sqlite-shm"
            | "execution-custody.sqlite-journal"
            | OWNER_DB_FILE
            | DATA_DB_FILE
            | ".host-owner.sqlite-wal"
            | ".host-owner.sqlite-shm"
            | ".host-owner.sqlite-journal"
            | ".host-data.sqlite-wal"
            | ".host-data.sqlite-shm"
            | ".host-data.sqlite-journal"
            | ".host-owner.json"
            | "host-control.json"
            | "host-operations.json"
            | "host-key-adoption.json"
            | "server.lock"
            | "state.sqlite.lock"
    )
}

#[derive(serde::Serialize, Debug, PartialEq, Eq)]
struct Entry {
    path: String,
    kind: &'static str,
    bytes: u64,
    mode: u32,
    sha256: Option<String>,
    /// Where a `symlink` points. Absent otherwise, so the digests of existing
    /// receipts stay the same.
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<String>,
}

/// Checkouts under the profile's own worktree folder. Git owns them, no
/// migration touches them, and installed packages link files between them.
const WORKTREES: &str = "worktrees";

/// The target of a relative link that stays inside the profile. Any other link
/// could make the copy refer to something it does not own. `..` may only come
/// first, since a folder named before it could itself be a link.
#[cfg(unix)]
fn contained_link(path: &Path, relative: &Path) -> Option<String> {
    use std::path::Component;
    let target = fs::read_link(path).ok()?;
    let mut depth = relative.components().count().checked_sub(1)?;
    let mut named = false;
    for part in target.components() {
        match part {
            Component::Normal(_) => named = true,
            Component::ParentDir if !named => depth = depth.checked_sub(1)?,
            Component::CurDir => {}
            _ => return None,
        }
    }
    target
        .to_str()
        .filter(|target| !target.is_empty() && !target.contains('\\'))
        .map(str::to_owned)
}

#[cfg(not(unix))]
fn contained_link(_path: &Path, _relative: &Path) -> Option<String> {
    None
}

#[cfg(unix)]
fn is_socket(meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::FileTypeExt;
    meta.file_type().is_socket()
}

#[cfg(not(unix))]
fn is_socket(_meta: &fs::Metadata) -> bool {
    false
}

fn checked_file(path: &Path) -> Result<File, String> {
    let identity = independent_file_identity(path, false)?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000);
    }
    let file = options.open(path).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = file.metadata().map_err(|e| e.to_string())?;
        if !meta.is_file() || meta.nlink() != 1 {
            return Err("Snapshot source is not an independent regular file.".into());
        }
        let current = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
        if meta.dev() != current.dev() || meta.ino() != current.ino() {
            return Err("Snapshot source changed while opening.".into());
        }
    }
    #[cfg(windows)]
    if crate::windows_file::from_file(&file).map_err(|e| e.to_string())? != identity {
        return Err("Snapshot source changed while opening.".into());
    }
    #[cfg(not(windows))]
    let _ = identity;
    Ok(file)
}

fn stream_hash(mut file: File, mut output: Option<&mut File>) -> Result<(u64, String), String> {
    let mut digest = Sha256::new();
    let mut size = 0u64;
    let mut buffer = vec![0u8; 128 * 1024];
    loop {
        let n = file.read(&mut buffer).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        digest.update(&buffer[..n]);
        if let Some(out) = output.as_mut() {
            out.write_all(&buffer[..n]).map_err(|e| e.to_string())?;
        }
        size = size
            .checked_add(n as u64)
            .ok_or("Snapshot file size overflow.")?;
    }
    Ok((
        size,
        digest
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect(),
    ))
}

/// The files a snapshot holds. Reading a live profile skips its worktrees; a
/// snapshot is read whole, since older ones may contain them.
fn inventory(root: &Path, live: bool) -> Result<Vec<Entry>, String> {
    fn visit(
        root: &Path,
        relative: &Path,
        live: bool,
        entries: &mut Vec<Entry>,
    ) -> Result<(), String> {
        let directory = root.join(relative);
        regular_directory(&directory)?;
        if fs::canonicalize(&directory).map_err(|e| e.to_string())? != directory {
            return Err("Snapshot source directory is aliased.".into());
        }
        let mut names = fs::read_dir(&directory)
            .map_err(|e| e.to_string())?
            .map(|entry| entry.map(|e| e.file_name()).map_err(|e| e.to_string()))
            .collect::<Result<Vec<_>, _>>()?;
        names.sort_by(|a, b| {
            a.to_string_lossy()
                .encode_utf16()
                .cmp(b.to_string_lossy().encode_utf16())
        });
        for name in names {
            let text = name
                .to_str()
                .ok_or("Snapshot source has a non-Unicode name.")?;
            if relative.as_os_str().is_empty() && (excluded(text) || (live && text == WORKTREES)) {
                continue;
            }
            let rel = relative.join(&name);
            let path = root.join(&rel);
            let portable = rel
                .components()
                .map(|p| p.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
            if meta.file_type().is_dir() {
                regular_directory(&path)?;
                entries.push(Entry {
                    path: portable,
                    kind: "directory",
                    bytes: 0,
                    mode: 0o700,
                    sha256: None,
                    target: None,
                });
                visit(root, &rel, live, entries)?;
            } else if meta.file_type().is_file() {
                if fs::canonicalize(&path).map_err(|e| e.to_string())? != path {
                    return Err("Snapshot source file is aliased.".into());
                }
                let (bytes, hash) = stream_hash(checked_file(&path)?, None)?;
                if bytes != meta.len() {
                    return Err("Snapshot source changed during inventory.".into());
                }
                #[cfg(unix)]
                let mode = {
                    use std::os::unix::fs::PermissionsExt;
                    meta.permissions().mode() & 0o700
                };
                #[cfg(not(unix))]
                let mode = if meta.permissions().readonly() {
                    0o400
                } else {
                    0o600
                };
                entries.push(Entry {
                    path: portable,
                    kind: "file",
                    bytes,
                    mode,
                    sha256: Some(hash),
                    target: None,
                });
            } else if meta.file_type().is_symlink()
                && let Some(target) = contained_link(&path, &rel)
            {
                entries.push(Entry {
                    path: portable,
                    kind: "symlink",
                    bytes: 0,
                    mode: 0o700,
                    sha256: None,
                    target: Some(target),
                });
            } else if live && is_socket(&meta) {
                // The executor leaves its sockets behind. They hold no data, and
                // nothing listens on them while this process has the profile.
            } else {
                return Err("Snapshot source contains a link or special file.".into());
            }
        }
        Ok(())
    }
    let mut entries = Vec::new();
    visit(root, Path::new(""), live, &mut entries)?;
    Ok(entries)
}

fn inventory_digest(entries: &[Entry]) -> Result<String, String> {
    // Match JSON.stringify(entries) from the Node backup contract without
    // retaining a second serialized copy of the profile inventory.
    let mut digest = Sha256::new();
    digest.update(b"[");
    for (index, entry) in entries.iter().enumerate() {
        if index != 0 {
            digest.update(b",");
        }
        digest.update(serde_json::to_vec(entry).map_err(|error| error.to_string())?);
    }
    digest.update(b"]");
    Ok(digest
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

fn credential_mode(root: &Path, entries: &[Entry]) -> &'static str {
    let mut keys = entries
        .iter()
        .map(|e| e.path.as_str())
        .filter(|p| p.starts_with("secret-key.") && !p.contains('/'));
    let metadata = |name: &str, limit| {
        let path = root.join(name);
        let mut contents = Vec::new();
        checked_file(&path)
            .ok()?
            .take(limit + 1)
            .read_to_end(&mut contents)
            .ok()?;
        (contents.len() as u64 <= limit)
            .then(|| serde_json::from_slice::<serde_json::Value>(&contents).ok())
            .flatten()
    };
    match (keys.next(), keys.next()) {
        (Some("secret-key.safe"), None) => "os-sealed-unverified",
        (Some("secret-key.headless"), None) => "headless-file-unverified",
        (None, None)
            if metadata("host-root.json", 4096).is_some_and(|v| v["layoutVersion"] == 2)
                && (matches!(exists(&root.join("credential-migration.json")), Ok(false))
                    || metadata("credential-migration.json", 8192)
                        .is_some_and(|v| v["phase"] == "native-only")) =>
        {
            "os-native-unverified"
        }
        _ => "unknown",
    }
}

/// Recheck the original snapshot before continuing an interrupted upgrade.
pub fn verify(destination: &Path) -> Result<(), String> {
    regular_directory(destination)?;
    let destination = fs::canonicalize(destination).map_err(|e| e.to_string())?;
    let invalid = "Invalid or changed pre-migration snapshot.";
    let mut bytes = Vec::new();
    checked_file(&destination.join(RECEIPT))?
        .take(65537)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > 65536 {
        return Err(invalid.into());
    }
    let record: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| invalid)?;
    for entry in fs::read_dir(&destination).map_err(|error| error.to_string())? {
        let name = entry.map_err(|error| error.to_string())?.file_name();
        let name = name.to_str().ok_or(invalid)?;
        if excluded(name) && !matches!(name, DATABASE | CUSTODY) {
            return Err(invalid.into());
        }
    }
    let custody = exists(&destination.join(CUSTODY))?;
    if record["formatVersion"] != (if custody { 2 } else { 1 }) {
        return Err(invalid.into());
    }
    for (name, field) in [
        (DATABASE, "databaseSha256"),
        (CUSTODY, "executionCustodySha256"),
    ] {
        let path = destination.join(name);
        crate::import_database::ensure_no_snapshot_sidecars(&path)?;
        if (name == DATABASE || custody)
            && record[field] != stream_hash(checked_file(&path)?, None)?.1
        {
            return Err(invalid.into());
        }
    }
    let mut entries = inventory(&destination, false)?;
    entries.retain(|entry| entry.path != RECEIPT);
    if record["fileInventorySha256"] != inventory_digest(&entries)? {
        return Err(invalid.into());
    }
    Ok(())
}

/// Capture a complete private profile snapshot outside the owned root.
/// The destination must not exist and its parent must already exist.
pub fn capture(root: &Path, destination: &Path) -> Result<i64, String> {
    if !root.is_absolute() || !destination.is_absolute() {
        return Err("Snapshot paths must be absolute.".into());
    }
    regular_directory(root)?;
    let root = fs::canonicalize(root).map_err(|e| e.to_string())?;
    let parent = destination
        .parent()
        .ok_or("Snapshot destination has no parent.")?;
    let name = destination
        .file_name()
        .ok_or("Snapshot destination has no name.")?;
    let parent = fs::canonicalize(parent).map_err(|e| e.to_string())?;
    let destination = parent.join(name);
    if destination.starts_with(&root) || root.starts_with(&destination) || exists(&destination)? {
        return Err("Snapshot destination must be new and outside the profile.".into());
    }
    let database = root.join(DATABASE);
    let database_identity = independent_file_identity(&database, true)?;
    let _locks = lock_profile(&root)?;
    let custody = root.join(CUSTODY);
    let has_custody = exists(&custody)?;
    let custody_identity = has_custody
        .then(|| independent_file_identity(&custody, true))
        .transpose()?;
    if !has_custody {
        for suffix in ["-wal", "-shm", "-journal"] {
            if exists(&root.join(format!("{CUSTODY}{suffix}")))? {
                return Err("Execution custody sidecars exist without their database.".into());
            }
        }
    }
    let entries = inventory(&root, true)?;
    private_directory(&destination)?;
    let mut cleanup = CaptureCleanup::new(&destination)?;
    let schema = backup_database(&database, &destination.join(DATABASE), false)?;
    cleanup.file(&destination.join(DATABASE))?;
    if has_custody {
        backup_database(&custody, &destination.join(CUSTODY), true)?;
        cleanup.file(&destination.join(CUSTODY))?;
    }
    let mut excluded = vec![
        DATABASE,
        "state.sqlite-shm",
        "state.sqlite-wal",
        "state.sqlite-journal",
        "host-control.json",
        WORKTREES,
    ];
    if has_custody {
        excluded.extend([
            CUSTODY,
            "execution-custody.sqlite-shm",
            "execution-custody.sqlite-wal",
            "execution-custody.sqlite-journal",
        ]);
    }

    for entry in &entries {
        let source = root.join(&entry.path);
        let target = destination.join(&entry.path);
        if entry.kind == "directory" {
            private_directory(&target)?;
            cleanup.directory(&target)?;
        } else if let Some(link) = &entry.target {
            #[cfg(unix)]
            std::os::unix::fs::symlink(link, &target).map_err(|e| e.to_string())?;
            cleanup.links.push((target, link.clone()));
        } else {
            create_private_destination(&target)?;
            cleanup.file(&target)?;
            let mut out = OpenOptions::new()
                .write(true)
                .open(&target)
                .map_err(|e| e.to_string())?;
            let (size, hash) = stream_hash(checked_file(&source)?, Some(&mut out))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                out.set_permissions(fs::Permissions::from_mode(entry.mode))
                    .map_err(|e| e.to_string())?;
            }
            #[cfg(windows)]
            if entry.mode == 0o400 {
                let mut permissions = out.metadata().map_err(|e| e.to_string())?.permissions();
                permissions.set_readonly(true);
                out.set_permissions(permissions)
                    .map_err(|e| e.to_string())?;
            }
            out.sync_all().map_err(|e| e.to_string())?;
            if size != entry.bytes || Some(&hash) != entry.sha256.as_ref() {
                return Err("Snapshot source changed during copy.".into());
            }
        }
    }

    if inventory(&root, true)? != entries
        || exists(&custody)? != has_custody
        || independent_file_identity(&database, true)? != database_identity
        || (has_custody && Some(independent_file_identity(&custody, true)?) != custody_identity)
    {
        return Err("Snapshot source changed during capture.".into());
    }
    for name in if has_custody {
        vec![DATABASE, CUSTODY]
    } else {
        vec![DATABASE]
    } {
        let path = destination.join(name);
        let connection = rusqlite::Connection::open_with_flags(
            &path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .map_err(|e| e.to_string())?;
        let check: String = connection
            .pragma_query_value(None, "quick_check", |row| row.get(0))
            .map_err(|e| e.to_string())?;
        if check != "ok" {
            return Err("Snapshot database failed SQLite integrity verification.".into());
        }
    }
    if inventory(&destination, false)? != entries {
        return Err("Snapshot copy failed verification.".into());
    }
    let source = root.to_str().ok_or("Non-Unicode profile path.")?;
    #[cfg(windows)]
    let source = source.strip_prefix(r"\\?\").unwrap_or(source);
    let mut receipt = json!({
        "formatVersion": if has_custody { 2 } else { 1 },
        "createdAt": crate::auth::iso(crate::auth::now_ms()),
        "sourceProfileNamespace": source.strip_suffix(".host-v1").ok_or("Missing profile namespace.")?,
        "sourceDataRoot": source,
        "ownerGeneration": null, "ownerKind": null, "ownerPhase": null,
        "credentialMode": credential_mode(&root, &entries),
        "databaseSchemaVersion": schema,
        "databaseSha256": stream_hash(checked_file(&destination.join(DATABASE))?, None)?.1,
        "fileInventorySha256": inventory_digest(&entries)?,
        "files": entries.iter().filter(|entry| entry.kind == "file").count(),
        "fileBytes": entries.iter().map(|entry| entry.bytes).sum::<u64>(),
        "databaseSource": "sqlite-backup-api-online-snapshot",
        "excludedFromInventory": excluded,
    });
    if has_custody {
        receipt["executionCustodySha256"] =
            json!(stream_hash(checked_file(&destination.join(CUSTODY))?, None)?.1);
    }

    let receipt_path = destination.join(RECEIPT);
    if exists(&receipt_path)? {
        return Err("Snapshot receipt name conflicts with profile data.".into());
    }
    create_private_destination(&receipt_path)?;
    cleanup.file(&receipt_path)?;
    let mut file = OpenOptions::new()
        .write(true)
        .open(&receipt_path)
        .map_err(|e| e.to_string())?;
    let bytes = serde_json::to_vec_pretty(&receipt).map_err(|e| e.to_string())?;

    file.write_all(&bytes)
        .and_then(|()| file.write_all(b"\n"))
        .and_then(|()| file.sync_all())
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    File::open(&destination)
        .and_then(|f| f.sync_all())
        .map_err(|e| e.to_string())?;
    cleanup.armed = false;
    Ok(schema)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn profile(parent: &Path) -> PathBuf {
        let root = parent.join("fixture.host-v1");
        fs::create_dir(&root).unwrap();
        let db = Connection::open(root.join(DATABASE)).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE app_state(key TEXT PRIMARY KEY, value TEXT); INSERT INTO app_state VALUES ('schema_version','84');").unwrap();
        drop(db);
        root
    }

    #[test]
    fn captures_database_and_private_files_without_owner_controls() {
        let dir = tempfile::tempdir().unwrap();
        let root = profile(dir.path());
        fs::create_dir(root.join("assets")).unwrap();
        fs::write(root.join("assets").join("example"), b"content").unwrap();
        fs::write(root.join("host-control.json"), b"private").unwrap();
        let dest = dir.path().join("snapshot");
        assert_eq!(capture(&root, &dest).unwrap(), 84);
        assert_eq!(fs::read(dest.join("assets/example")).unwrap(), b"content");
        assert!(!dest.join("host-control.json").exists());
        let receipt: serde_json::Value =
            serde_json::from_slice(&fs::read(dest.join(RECEIPT)).unwrap()).unwrap();
        assert_eq!(receipt["files"], 1);
        assert_eq!(receipt["fileBytes"], 7);
        assert_eq!(receipt["databaseSchemaVersion"], 84);
        assert_eq!(
            receipt["fileInventorySha256"],
            inventory_digest(&inventory(&fs::canonicalize(&root).unwrap(), true).unwrap()).unwrap()
        );
        assert!(capture(&root, &dest).is_err());
        assert!(capture(&root, &root.join("snapshot")).is_err());
        verify(&dest).unwrap();
        fs::write(dest.join("host-control.json"), b"unexpected").unwrap();
        assert!(verify(&dest).is_err());
        fs::remove_file(dest.join("host-control.json")).unwrap();
        fs::write(dest.join("assets/example"), b"changed").unwrap();
        assert!(verify(&dest).is_err());
        fs::write(dest.join("assets/example"), b"content").unwrap();
        fs::write(dest.join(DATABASE), b"changed").unwrap();
        assert!(verify(&dest).is_err());
    }

    #[test]
    #[cfg(unix)]
    fn a_socket_of_the_executor_does_not_stop_the_snapshot() {
        // A socket path is limited to about 100 bytes.
        let dir = tempfile::tempdir_in("/tmp").unwrap();
        let root = profile(dir.path());
        fs::create_dir(root.join("execd-state")).unwrap();
        let socket = root.join("execd-state/execd-1.sock");
        drop(std::os::unix::net::UnixListener::bind(&socket).unwrap());
        assert!(fs::symlink_metadata(&socket).is_ok());
        let dest = dir.path().join("snapshot");
        assert_eq!(capture(&root, &dest).unwrap(), 84);
        assert!(!dest.join("execd-state/execd-1.sock").exists());
        verify(&dest).unwrap();
        // The snapshot itself never contains one.
        drop(std::os::unix::net::UnixListener::bind(dest.join("execd-state/x.sock")).unwrap());
        assert!(verify(&dest).is_err());
    }

    #[test]
    fn failed_capture_removes_only_its_partial_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let root = profile(dir.path());
        fs::write(root.join(RECEIPT), b"source receipt").unwrap();
        fs::create_dir(root.join("assets")).unwrap();
        fs::write(root.join("assets/example"), b"content").unwrap();
        let dest = dir.path().join("snapshot");
        let error = capture(&root, &dest).unwrap_err();
        assert!(error.contains("receipt name conflicts"), "{error}");
        assert!(!dest.exists());
        assert_eq!(fs::read(root.join(RECEIPT)).unwrap(), b"source receipt");
        assert_eq!(fs::read(root.join("assets/example")).unwrap(), b"content");
    }

    #[test]
    fn cleanup_preserves_untracked_and_replaced_files() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("snapshot");
        private_directory(&dest).unwrap();
        let mut cleanup = CaptureCleanup::new(&dest).unwrap();
        let tracked = dest.join("tracked");
        create_private_destination(&tracked).unwrap();
        cleanup.file(&tracked).unwrap();
        let replaced = dest.join("replaced");
        create_private_destination(&replaced).unwrap();
        cleanup.file(&replaced).unwrap();
        fs::rename(&replaced, dir.path().join("original")).unwrap();
        fs::write(&replaced, b"replacement").unwrap();
        fs::write(dest.join("unexpected"), b"keep").unwrap();
        #[cfg(windows)]
        {
            let mut permissions = fs::metadata(&tracked).unwrap().permissions();
            permissions.set_readonly(true);
            fs::set_permissions(&tracked, permissions).unwrap();
        }
        drop(cleanup);
        assert!(!tracked.exists());
        assert_eq!(fs::read(replaced).unwrap(), b"replacement");
        assert_eq!(fs::read(dest.join("unexpected")).unwrap(), b"keep");
    }

    #[test]
    fn refuses_held_owner_and_leaves_no_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let root = profile(dir.path());
        let _owner = crate::ownership::OwnerLease::acquire(&root).unwrap();
        let dest = dir.path().join("snapshot");
        assert!(capture(&root, &dest).is_err());
        assert!(!dest.exists());
    }

    #[test]
    fn worktrees_stay_out_of_the_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let root = profile(dir.path());
        fs::create_dir(root.join(WORKTREES)).unwrap();
        fs::write(root.join("worktrees/package"), b"x").unwrap();
        // Package managers link installed files between checkouts.
        fs::hard_link(root.join("worktrees/package"), dir.path().join("store")).unwrap();
        let dest = dir.path().join("snapshot");
        capture(&root, &dest).unwrap();
        assert!(!dest.join(WORKTREES).exists());
        verify(&dest).unwrap();
        let receipt = fs::read_to_string(dest.join(RECEIPT)).unwrap();
        assert!(receipt.contains("\"worktrees\""));
    }

    #[cfg(unix)]
    #[test]
    fn keeps_relative_links_that_stay_inside_the_profile() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let root = profile(dir.path());
        fs::create_dir_all(root.join("runtime/bin")).unwrap();
        fs::write(root.join("runtime/npm.js"), b"npm").unwrap();
        symlink("../npm.js", root.join("runtime/bin/npm")).unwrap();
        let dest = dir.path().join("snapshot");
        capture(&root, &dest).unwrap();
        let link = dest.join("runtime/bin/npm");
        assert_eq!(fs::read_link(&link).unwrap(), Path::new("../npm.js"));
        verify(&dest).unwrap();
        fs::remove_file(&link).unwrap();
        symlink("../../runtime/npm.js", &link).unwrap();
        assert!(verify(&dest).is_err());

        symlink("../..", root.join("runtime/bin/up")).unwrap();
        for escape in ["../../../outside", "up/..", "/etc"] {
            symlink(escape, root.join("runtime/bin/escape")).unwrap();
            let refused = dir.path().join("refused");
            assert!(capture(&root, &refused).is_err(), "{escape}");
            assert!(!refused.exists());
            fs::remove_file(root.join("runtime/bin/escape")).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_capture_removes_the_links_it_made() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let root = profile(dir.path());
        fs::write(root.join(RECEIPT), b"source receipt").unwrap();
        symlink("missing", root.join("alias")).unwrap();
        let dest = dir.path().join("snapshot");
        capture(&root, &dest).unwrap_err();
        assert!(!dest.exists());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_links_and_hardlinks() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let root = profile(dir.path());
        let outside = dir.path().join("outside");
        fs::write(&outside, b"secret").unwrap();
        symlink(&outside, root.join("alias")).unwrap();
        assert!(capture(&root, &dir.path().join("snapshot")).is_err());
        fs::remove_file(root.join("alias")).unwrap();
        fs::hard_link(&outside, root.join("alias")).unwrap();
        assert!(capture(&root, &dir.path().join("snapshot")).is_err());
    }
}
